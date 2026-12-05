/**
 * Service quản lý Giỏ hàng Bán sỉ cho Seller (Seller Cart Service).
 *
 * Cách ly 100% khỏi giỏ hàng bán lẻ:
 * - Lưu trữ trong bảng seller_carts và seller_cart_items.
 * - Chỉ chấp nhận sản phẩm thuộc kênh Bán sỉ (channel = 'wholesale' hoặc 'both') hoặc danh mục sỉ.
 * - Kiểm tra nghiêm ngặt số lượng mua tối thiểu (min_order_qty), tối đa (max_order_qty) và bước nhảy (qty_step).
 * - Tự động tính toán đơn giá theo bậc số lượng (Volume Tier Pricing) hoàn toàn tại server.
 */

import { generateId } from "../../lib/crypto.js";
import {
  ValidationError,
  NotFoundError,
  mapDatabaseFailure,
} from "../../lib/errors.js";
import { PricingTiersService } from "../admin/pricing-tiers.service.js";

export class SellerCartService {
  /**
   * Tìm hoặc khởi tạo giỏ hàng sỉ đang hoạt động của Seller.
   */
  static async getOrCreateCart(db, userId) {
    let cart = await db.prepare(
      "SELECT id, user_id, status, created_at, updated_at FROM seller_carts WHERE user_id = ? AND status = 'active';"
    ).bind(userId).first();

    if (!cart) {
      const cartId = generateId("scart_");
      const now = new Date().toISOString();
      await db.prepare(
        "INSERT INTO seller_carts (id, user_id, status, created_at, updated_at) VALUES (?, ?, 'active', ?, ?);"
      ).bind(cartId, userId, now, now).run();

      cart = { id: cartId, user_id: userId, status: "active", created_at: now, updated_at: now };
    }

    return cart;
  }

  /**
   * Lấy chi tiết giỏ hàng sỉ kèm tính toán đơn giá theo bậc số lượng thực tế.
   */
  static async getCart(db, userId) {
    try {
      const cart = await this.getOrCreateCart(db, userId);

      const itemsRows = await db.prepare(`
        SELECT 
          sci.id AS cart_item_id,
          p.id AS id,
          sci.product_id,
          sci.quantity,
          sci.updated_at,
          p.name,
          p.sku,
          p.slug,
          p.thumbnail_url,
          p.price AS retail_price,
          p.wholesale_price,
          p.channel,
          p.status,
          p.stock_quantity,
          p.is_unlimited,
          p.min_order_qty,
          p.max_order_qty,
          p.qty_step,
          c.name AS category_name,
          c.access_scope AS category_scope
        FROM seller_cart_items sci
        JOIN products p ON sci.product_id = p.id
        LEFT JOIN categories c ON p.category_id = c.id
        WHERE sci.cart_id = ?
        ORDER BY sci.created_at ASC;
      `).bind(cart.id).all();

      const rawItems = itemsRows?.results || [];
      const computedItems = [];
      let subtotal = 0;
      let totalItems = 0;

      for (const item of rawItems) {
        // Tính giá động theo bậc số lượng tại Worker
        const priceCalc = await PricingTiersService.calculatePrice(db, { ...item, id: item.product_id }, item.quantity);

        computedItems.push({
          id: item.cart_item_id,
          product_id: item.product_id,
          name: item.name,
          sku: item.sku,
          slug: item.slug,
          thumbnail_url: item.thumbnail_url,
          retail_price: item.retail_price,
          unit_price: priceCalc.unitPrice,
          total_price: priceCalc.totalPrice,
          quantity: item.quantity,
          matched_tier: priceCalc.matchedTier,
          stock_quantity: item.stock_quantity,
          is_unlimited: Boolean(item.is_unlimited),
          min_order_qty: item.min_order_qty || 1,
          max_order_qty: item.max_order_qty,
          qty_step: item.qty_step || 1,
          is_available: item.status === "active" && (item.is_unlimited || item.stock_quantity >= item.quantity),
          channel: item.channel,
        });

        subtotal += priceCalc.totalPrice;
        totalItems += item.quantity;
      }

      return {
        id: cart.id,
        items: computedItems,
        subtotal,
        total_amount: subtotal,
        total_items: totalItems,
        item_count: computedItems.length,
      };
    } catch (err) {
      throw mapDatabaseFailure(err, "Tải giỏ hàng sỉ");
    }
  }

  /**
   * Thêm sản phẩm vào giỏ hàng sỉ với số lượng chỉ định.
   */
  static async addItem(db, { userId, productId, quantity = 1 }) {
    const qty = parseInt(quantity, 10);
    if (!Number.isSafeInteger(qty) || qty < 1) {
      throw new ValidationError("Số lượng sản phẩm phải là số nguyên từ 1 trở lên.", { field: "quantity" });
    }

    const product = await db.prepare(`
      SELECT p.*, c.access_scope AS category_scope
      FROM products p
      LEFT JOIN categories c ON p.category_id = c.id
      WHERE p.id = ?;
    `).bind(productId).first();

    if (!product || product.status !== "active") {
      throw new NotFoundError("Sản phẩm không tồn tại hoặc đã ngừng kinh doanh.");
    }

    // Kiểm tra sản phẩm có thuộc kênh sỉ hoặc danh mục sỉ không
    const isWholesaleChannel = product.channel === "wholesale" || product.channel === "both";
    const isSellerCategory = product.category_scope === "seller_only";
    if (!isWholesaleChannel && !isSellerCategory) {
      throw new ValidationError("Sản phẩm này không thuộc kênh phân phối sỉ.", { field: "productId" });
    }

    const cart = await this.getOrCreateCart(db, userId);

    // Kiểm tra xem sản phẩm đã có trong giỏ chưa
    const existingItem = await db.prepare(
      "SELECT id, quantity FROM seller_cart_items WHERE cart_id = ? AND product_id = ?;"
    ).bind(cart.id, productId).first();

    const targetQty = existingItem ? existingItem.quantity + qty : qty;

    // Kiểm tra min/max/step & tồn kho
    const minQty = product.min_order_qty || 1;
    if (targetQty < minQty) {
      throw new ValidationError(`Số lượng mua tối thiểu cho sản phẩm này là ${minQty}.`, { field: "quantity" });
    }

    if (product.max_order_qty && targetQty > product.max_order_qty) {
      throw new ValidationError(`Số lượng vượt quá giới hạn tối đa mỗi đơn (${product.max_order_qty}).`, {
        field: "quantity",
      });
    }

    const qtyStep = product.qty_step || 1;
    if (qtyStep > 1 && (targetQty - minQty) % qtyStep !== 0) {
      throw new ValidationError(`Số lượng phải theo bước nhảy ${qtyStep} (Bắt đầu từ ${minQty}).`, {
        field: "quantity",
      });
    }

    if (!product.is_unlimited && product.stock_quantity < targetQty) {
      throw new ValidationError(
        `Kho hàng không đủ số lượng yêu cầu (Tồn kho: ${product.stock_quantity}, Đã có trong giỏ + thêm mới: ${targetQty}).`,
        { code: "OUT_OF_STOCK", field: "quantity" }
      );
    }

    const now = new Date().toISOString();

    if (existingItem) {
      await db.prepare(
        "UPDATE seller_cart_items SET quantity = ?, updated_at = ? WHERE id = ?;"
      ).bind(targetQty, now, existingItem.id).run();
    } else {
      const itemId = generateId("scitem_");
      await db.prepare(
        "INSERT INTO seller_cart_items (id, cart_id, product_id, quantity, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?);"
      ).bind(itemId, cart.id, productId, targetQty, now, now).run();
    }

    return await this.getCart(db, userId);
  }

  /**
   * Cập nhật số lượng của một mục trong giỏ hàng sỉ.
   */
  static async updateItemQuantity(db, { userId, cartItemId, quantity }) {
    const qty = parseInt(quantity, 10);
    if (!Number.isSafeInteger(qty) || qty < 1) {
      throw new ValidationError("Số lượng sản phẩm phải là số nguyên từ 1 trở lên.", { field: "quantity" });
    }

    const cart = await this.getOrCreateCart(db, userId);

    const itemRow = await db.prepare(`
      SELECT sci.id, sci.product_id, p.min_order_qty, p.max_order_qty, p.qty_step, p.stock_quantity, p.is_unlimited
      FROM seller_cart_items sci
      JOIN products p ON sci.product_id = p.id
      WHERE sci.id = ? AND sci.cart_id = ?;
    `).bind(cartItemId, cart.id).first();

    if (!itemRow) {
      throw new NotFoundError("Mục giỏ hàng không tồn tại.");
    }

    const minQty = itemRow.min_order_qty || 1;
    if (qty < minQty) {
      throw new ValidationError(`Số lượng mua tối thiểu là ${minQty}.`, { field: "quantity" });
    }

    if (itemRow.max_order_qty && qty > itemRow.max_order_qty) {
      throw new ValidationError(`Số lượng mua tối đa là ${itemRow.max_order_qty}.`, { field: "quantity" });
    }

    const qtyStep = itemRow.qty_step || 1;
    if (qtyStep > 1 && (qty - minQty) % qtyStep !== 0) {
      throw new ValidationError(`Số lượng phải theo bước nhảy ${qtyStep}.`, { field: "quantity" });
    }

    if (!itemRow.is_unlimited && itemRow.stock_quantity < qty) {
      throw new ValidationError(`Kho chỉ còn ${itemRow.stock_quantity} sản phẩm khả dụng.`, {
        code: "OUT_OF_STOCK",
        field: "quantity",
      });
    }

    const now = new Date().toISOString();
    await db.prepare(
      "UPDATE seller_cart_items SET quantity = ?, updated_at = ? WHERE id = ?;"
    ).bind(qty, now, cartItemId).run();

    return await this.getCart(db, userId);
  }

  /**
   * Xóa một mục khỏi giỏ hàng sỉ.
   */
  static async removeItem(db, { userId, cartItemId }) {
    const cart = await this.getOrCreateCart(db, userId);
    await db.prepare("DELETE FROM seller_cart_items WHERE id = ? AND cart_id = ?;").bind(cartItemId, cart.id).run();
    return await this.getCart(db, userId);
  }

  /**
   * Làm trống giỏ hàng sỉ.
   */
  static async clearCart(db, userId) {
    const cart = await this.getOrCreateCart(db, userId);
    await db.prepare("DELETE FROM seller_cart_items WHERE cart_id = ?;").bind(cart.id).run();
    return await this.getCart(db, userId);
  }
}
