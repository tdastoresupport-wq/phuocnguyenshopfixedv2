/**
 * Service quản lý Bậc giá sỉ theo số lượng (Wholesale Pricing Tiers Service).
 *
 * Tiêu chuẩn:
 * - Kiểm tra nghiêm ngặt không có khoảng số lượng chồng lấn (No overlapping ranges).
 * - Kiểm tra tính liên tục, không cho phép khoảng giá bị hở ngoài ý muốn (Contiguous tiers).
 * - Đơn giá phải là số nguyên dương (> 0).
 * - Tối đa 1 bậc giá mở (max_quantity = null) và bậc đó bắt buộc phải nằm ở cuối cùng (từ X trở lên).
 * - Tính toán và xác thực giá hoàn toàn tại Worker, tuyệt đối không tin giá gửi từ client.
 */

import { generateId } from "../../lib/crypto.js";
import { logAdminAction } from "../../lib/audit.js";
import {
  ValidationError,
  NotFoundError,
  mapDatabaseFailure,
} from "../../lib/errors.js";

export class PricingTiersService {
  /**
   * Xác thực danh sách các bậc giá trước khi lưu vào D1.
   *
   * @param {Array<{ min_quantity: number, max_quantity?: number|null, unit_price: number, status?: string }>} rawTiers
   * @returns {Array<Object>} Danh sách các bậc giá hợp lệ đã sắp xếp
   */
  static validateTiers(rawTiers) {
    if (!Array.isArray(rawTiers)) {
      throw new ValidationError("Danh sách bậc giá phải là một mảng.", { field: "tiers" });
    }

    if (rawTiers.length === 0) {
      return [];
    }

    const cleanTiers = [];

    for (let i = 0; i < rawTiers.length; i++) {
      const t = rawTiers[i];
      const minQty = parseInt(t.min_quantity ?? t.minQuantity, 10);
      const rawMaxQty = t.max_quantity !== undefined ? t.max_quantity : t.maxQuantity;
      const maxQty = rawMaxQty === null || rawMaxQty === "" || rawMaxQty === undefined ? null : parseInt(rawMaxQty, 10);
      const unitPrice = parseInt(t.unit_price ?? t.unitPrice, 10);
      const status = t.status === "inactive" ? "inactive" : "active";

      if (!Number.isSafeInteger(minQty) || minQty < 1) {
        throw new ValidationError(`Bậc giá số ${i + 1}: Số lượng tối thiểu (min_quantity) phải là số nguyên từ 1 trở lên.`, {
          field: "min_quantity",
          index: i,
        });
      }

      if (maxQty !== null) {
        if (!Number.isSafeInteger(maxQty) || maxQty < minQty) {
          throw new ValidationError(
            `Bậc giá số ${i + 1}: Số lượng tối đa (${maxQty}) phải lớn hơn hoặc bằng số lượng tối thiểu (${minQty}).`,
            { field: "max_quantity", index: i }
          );
        }
      }

      if (!Number.isSafeInteger(unitPrice) || unitPrice <= 0) {
        throw new ValidationError(`Bậc giá số ${i + 1}: Đơn giá sỉ (${unitPrice}) phải là số nguyên dương lớn hơn 0.`, {
          field: "unit_price",
          index: i,
        });
      }

      cleanTiers.push({
        min_quantity: minQty,
        max_quantity: maxQty,
        unit_price: unitPrice,
        status,
      });
    }

    // Sắp xếp theo min_quantity tăng dần
    cleanTiers.sort((a, b) => a.min_quantity - b.min_quantity);

    // Kiểm tra không chồng lấn và liên tục
    for (let i = 0; i < cleanTiers.length; i++) {
      const current = cleanTiers[i];

      // Nếu bậc hiện tại có max_quantity là null mà không phải bậc cuối cùng -> lỗi
      if (current.max_quantity === null && i < cleanTiers.length - 1) {
        throw new ValidationError(
          `Bậc giá không giới hạn số lượng tối đa (${current.min_quantity}+) phải là bậc cuối cùng.`,
          { field: "tiers" }
        );
      }

      if (i > 0) {
        const prev = cleanTiers[i - 1];
        if (prev.max_quantity === null) {
          throw new ValidationError(`Bậc giá trước đó không giới hạn tối đa, không thể có bậc tiếp theo.`, {
            field: "tiers",
          });
        }

        // Chống chồng lấn
        if (current.min_quantity <= prev.max_quantity) {
          throw new ValidationError(
            `Khoảng số lượng bị chồng lấn giữa bậc (${prev.min_quantity}–${prev.max_quantity}) và bậc (${current.min_quantity}–${current.max_quantity || "∞"}).`,
            { field: "tiers" }
          );
        }

        // Chống hở khoảng số lượng (Gaps) nếu nghiệp vụ yêu cầu liên tục
        if (current.min_quantity > prev.max_quantity + 1) {
          throw new ValidationError(
            `Khoảng số lượng bị ngắt quãng giữa ${prev.max_quantity} và ${current.min_quantity}. Bậc tiếp theo phải bắt đầu từ ${prev.max_quantity + 1}.`,
            { field: "tiers" }
          );
        }
      }
    }

    return cleanTiers;
  }

  /**
   * Lấy danh sách bậc giá của một sản phẩm.
   */
  static async getProductTiers(db, productId) {
    const rows = await db.prepare(`
      SELECT id, product_id, min_quantity, max_quantity, unit_price, status, created_at, updated_at
      FROM product_price_tiers
      WHERE product_id = ?
      ORDER BY min_quantity ASC;
    `).bind(productId).all();

    return rows?.results || [];
  }

  /**
   * Cập nhật toàn bộ bậc giá cho một sản phẩm (Atomic Replacement trong D1 batch).
   */
  static async setProductTiers(db, productId, rawTiers, adminUserId) {
    const product = await db.prepare("SELECT id, name, sku, channel, price, wholesale_price FROM products WHERE id = ?;")
      .bind(productId).first();
    if (!product) {
      throw new NotFoundError("Không tìm thấy sản phẩm yêu cầu.");
    }

    const validatedTiers = this.validateTiers(rawTiers);
    const now = new Date().toISOString();

    const statements = [
      // Xóa các bậc giá cũ của sản phẩm
      db.prepare("DELETE FROM product_price_tiers WHERE product_id = ?;").bind(productId),
    ];

    for (const tier of validatedTiers) {
      const tierId = generateId("tier_");
      statements.push(
        db.prepare(`
          INSERT INTO product_price_tiers (id, product_id, min_quantity, max_quantity, unit_price, status, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?);
        `).bind(
          tierId,
          productId,
          tier.min_quantity,
          tier.max_quantity,
          tier.unit_price,
          tier.status,
          now,
          now
        )
      );
    }

    await db.batch(statements);

    if (adminUserId) {
      await logAdminAction(db, {
        adminUserId,
        action: "wholesale.pricing_tiers_update",
        resourceType: "product",
        resourceId: productId,
        details: {
          product_name: product.name,
          sku: product.sku,
          tier_count: validatedTiers.length,
          tiers: validatedTiers,
        },
      });
    }

    return await this.getProductTiers(db, productId);
  }

  /**
   * Tính toán đơn giá sỉ và tổng tiền chính xác tại Worker theo số lượng mua.
   *
   * @param {D1Database} db
   * @param {Object} product
   * @param {number} quantity
   * @returns {Promise<{ unitPrice: number, totalPrice: number, matchedTier: Object|null }>}
   */
  static async calculatePrice(db, product, quantity) {
    if (!Number.isSafeInteger(quantity) || quantity < 1) {
      throw new ValidationError("Số lượng mua sỉ không hợp lệ.", { field: "quantity" });
    }

    // 1. Kiểm tra giới hạn min/max/step của sản phẩm sỉ
    const minQty = product.min_order_qty || 1;
    if (quantity < minQty) {
      throw new ValidationError(`Số lượng mua tối thiểu cho sản phẩm '${product.name}' là ${minQty}.`, {
        field: "quantity",
      });
    }

    if (product.max_order_qty && quantity > product.max_order_qty) {
      throw new ValidationError(`Số lượng mua tối đa cho mỗi đơn là ${product.max_order_qty}.`, {
        field: "quantity",
      });
    }

    const qtyStep = product.qty_step || 1;
    if (qtyStep > 1 && (quantity - minQty) % qtyStep !== 0) {
      throw new ValidationError(`Số lượng mua phải theo bước nhảy ${qtyStep} (Bắt đầu từ ${minQty}).`, {
        field: "quantity",
      });
    }

    // 2. Tra cứu bậc giá khớp với số lượng
    const tiers = await this.getProductTiers(db, product.id);
    const activeTiers = tiers.filter((t) => t.status === "active");

    let matchedTier = null;
    for (const t of activeTiers) {
      if (quantity >= t.min_quantity && (t.max_quantity === null || quantity <= t.max_quantity)) {
        matchedTier = t;
        break;
      }
    }

    let unitPrice;
    if (matchedTier) {
      unitPrice = matchedTier.unit_price;
    } else if (product.wholesale_price && product.wholesale_price > 0) {
      unitPrice = product.wholesale_price;
    } else {
      unitPrice = product.price;
    }

    const totalPrice = unitPrice * quantity;

    return {
      unitPrice,
      totalPrice,
      matchedTier,
    };
  }
}
