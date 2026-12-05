/**
 * Service Xử lý Động cơ Túi Mù & Nhóm Phần Thưởng (Blind Box Random Engine).
 *
 * Tiêu chuẩn an toàn thương mại cao cấp:
 * 1. Chạy 100% tại SERVER bằng Web Crypto API (crypto.getRandomValues).
 *    Tuyệt đối không dùng Math.random(), không chạy logic random ở client.
 * 2. Khử hoàn toàn sai lệch xác suất (Modulo Bias Elimination via Rejection Sampling).
 * 3. Idempotency tuyệt đối: Mỗi đơn túi mù đã thanh toán chỉ được quay và nhận thưởng ĐÚNG 1 LẦN.
 *    Refresh trang, quay lại trang, gọi lại API hoặc webhook trùng lặp đều trả về kết quả cũ.
 * 4. Không bao giờ random trước khi thanh toán thành công (Chỉ mở quà sau khi payment_status = 'paid').
 * 5. Chống cướp hàng đồng thời (Strict CAS retry loop): Phần thưởng hữu hạn kiểm tra tồn kho bằng UPDATE WHERE stock_quantity > 0.
 * 6. Tồn kho sản phẩm và tồn kho phần thưởng độc lập hoàn toàn.
 */

import { RewardPoolRepository } from "../db/reward-pool.repository.js";
import { ProductsRepository } from "../db/products.repository.js";
import { generateId } from "../lib/crypto.js";
import { ValidationError, NotFoundError, ConflictError, mapDatabaseFailure } from "../lib/errors.js";

/**
 * Sinh số nguyên ngẫu nhiên bảo mật trong khoảng [0, max - 1] bằng Web Crypto.
 * Sử dụng Rejection Sampling để loại bỏ hoàn toàn sai lệch modulo (modulo bias).
 *
 * @param {number} max Số nguyên dương > 0
 * @returns {number} Số nguyên trong khoảng [0, max - 1]
 */
export function getSecureRandomInt(max) {
  if (!Number.isSafeInteger(max) || max <= 0) {
    throw new Error("Tham số max phải là số nguyên dương hợp lệ.");
  }
  if (max === 1) return 0;

  const uint32Max = 0xffffffff;
  const limit = Math.floor(uint32Max / max) * max;
  const buffer = new Uint32Array(1);

  let val;
  do {
    crypto.getRandomValues(buffer);
    val = buffer[0];
  } while (val >= limit);

  return val % max;
}

export class BlindBoxEngineService {
  /**
   * Lấy danh sách pool ID liên kết với một sản phẩm túi mù.
   */
  static async resolvePoolIdsForProduct(db, product) {
    const poolIds = new Set();
    if (product.reward_pool_id) {
      poolIds.add(product.reward_pool_id);
    }
    const linkedPools = await RewardPoolRepository.getProductPools(db, product.id);
    for (const p of linkedPools) {
      if (p.status === "active") {
        poolIds.add(p.id);
      }
    }
    return Array.from(poolIds);
  }

  /**
   * Kiểm tra xem sản phẩm túi mù có phần thưởng khả dụng hay không.
   * Dùng để chặn tạo đơn khi toàn bộ phần thưởng trong pool đã hết hoặc bị vô hiệu hóa.
   */
  static async validateBlindBoxAvailability(db, product) {
    const poolIds = await this.resolvePoolIdsForProduct(db, product);
    if (poolIds.length === 0) {
      return { available: false, reason: "Sản phẩm túi mù chưa được liên kết với nhóm phần thưởng nào." };
    }

    const availableItems = await RewardPoolRepository.getAvailablePoolItems(db, poolIds);
    if (!availableItems || availableItems.length === 0) {
      return { available: false, reason: "Kho phần thưởng của túi mù này hiện đã hết hàng hoặc đang bảo trì." };
    }

    const totalWeight = availableItems.reduce((acc, it) => acc + (it.weight || 1), 0);
    return {
      available: true,
      poolIds,
      itemCount: availableItems.length,
      totalWeight,
    };
  }

  /**
   * Chọn ngẫu nhiên có trọng số một phần thưởng từ danh sách ứng viên (thuần túy, không ghi DB).
   * Sử dụng Web Crypto với Rejection Sampling khử modulo bias.
   */
  static pickWeightedCandidate(candidates) {
    if (!candidates || candidates.length === 0) {
      throw new ConflictError("Toàn bộ phần thưởng trong kho túi mù hiện đã được trao hết. Vui lòng liên hệ hỗ trợ.");
    }
    const totalWeight = candidates.reduce((sum, it) => sum + Math.max(1, it.weight || 1), 0);
    const ticket = getSecureRandomInt(totalWeight);

    let cumulative = 0;
    let selectedItem = candidates[0];
    for (const item of candidates) {
      cumulative += Math.max(1, item.weight || 1);
      if (ticket < cumulative) {
        selectedItem = item;
        break;
      }
    }
    return selectedItem;
  }

  /**
   * Chọn ngẫu nhiên có trọng số một phần thưởng từ danh sách ứng viên và thực thi trừ kho CAS nguyên tử.
   * Thử lại tối đa 5 lần nếu xảy ra tranh chấp đồng thời đối với phần thưởng hữu hạn cuối cùng.
   */
  static async selectAndDeductReward(db, poolIds) {
    const maxAttempts = 5;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const candidates = await RewardPoolRepository.getAvailablePoolItems(db, poolIds);
      const selectedItem = this.pickWeightedCandidate(candidates);

      const now = new Date().toISOString();

      if (selectedItem.is_unlimited === 1) {
        // Phần thưởng vô hạn: chỉ tăng distributed_count
        const updateRes = await db.prepare(`
          UPDATE reward_pool_items
          SET distributed_count = distributed_count + 1,
              updated_at = ?
          WHERE id = ? AND status = 'active';
        `).bind(now, selectedItem.id).run();

        if (updateRes?.meta?.changes > 0) {
          return selectedItem;
        }
      } else {
        // Phần thưởng hữu hạn: CAS kiểm tra stock_quantity > 0 và trừ 1
        const updateRes = await db.prepare(`
          UPDATE reward_pool_items
          SET stock_quantity = stock_quantity - 1,
              distributed_count = distributed_count + 1,
              updated_at = ?
          WHERE id = ? AND stock_quantity > 0 AND status = 'active';
        `).bind(now, selectedItem.id).run();

        if (updateRes?.meta?.changes > 0) {
          return selectedItem;
        }
      }
      // Nếu 0 rows affected -> có request khác vừa lấy mất phần thưởng này, lặp lại vòng thử
    }

    throw new ConflictError("Xảy ra tranh chấp đồng thời khi phân phối phần thưởng túi mù. Vui lòng thử lại sau ít giây.");
  }

  /**
   * Trao phần thưởng túi mù một cách NGUYÊN TỬ cho một order_item:
   * trừ kho (CAS NULL-poisoning) + ghi nhận quà (UNIQUE order_item_id) + cập nhật snapshot
   * nằm trong MỘT batch D1. Nếu hai luồng mở túi mù song song, luồng thua sẽ bị rollback toàn bộ
   * (không rò rỉ stock) và nhận kết quả của luồng thắng.
   */
  static async atomicAwardReward(db, { orderId, orderItemId, productId, userId = null, poolIds }) {
    const maxAttempts = 5;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const candidates = await RewardPoolRepository.getAvailablePoolItems(db, poolIds);
      const selectedItem = this.pickWeightedCandidate(candidates);

      // Chuẩn hóa nội dung snapshot bàn giao (chỉ đọc, trước khi ghi)
      let contentSnapshot = selectedItem.content || "";
      if (selectedItem.reward_type === "product" && selectedItem.ref_product_id) {
        const refProd = await db.prepare("SELECT * FROM products WHERE id = ?;").bind(selectedItem.ref_product_id).first();
        const refDelivery = await ProductsRepository.getDeliveryContent(db, selectedItem.ref_product_id);
        contentSnapshot = refDelivery || (refProd ? `Sản phẩm: ${refProd.name} (SKU: ${refProd.sku})` : "Sản phẩm hệ thống");
      }

      const now = new Date().toISOString();

      // Trừ kho CAS: phần thưởng hết hàng hoặc ngừng kích hoạt giữa chừng → NULL (NOT NULL) → rollback toàn batch
      const deductStmt = selectedItem.is_unlimited === 1
        ? db.prepare(`
            UPDATE reward_pool_items
            SET status = CASE WHEN status = 'active' THEN 'active' ELSE NULL END,
                distributed_count = distributed_count + 1,
                updated_at = ?
            WHERE id = ?;
          `).bind(now, selectedItem.id)
        : db.prepare(`
            UPDATE reward_pool_items
            SET stock_quantity = CASE
                  WHEN stock_quantity > 0 AND status = 'active' THEN stock_quantity - 1
                  ELSE NULL
                END,
                distributed_count = distributed_count + 1,
                updated_at = ?
            WHERE id = ?;
          `).bind(now, selectedItem.id);

      const insertStmt = db.prepare(`
        INSERT INTO order_blindbox_rewards (
          id, order_id, order_item_id, product_id, user_id, pool_id,
          reward_item_id, reward_title_snapshot, reward_type_snapshot,
          reward_content_snapshot, weight_snapshot, awarded_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
      `).bind(
        generateId("obbr_"),
        orderId,
        orderItemId,
        productId,
        userId || null,
        selectedItem.pool_id,
        selectedItem.id,
        selectedItem.title,
        selectedItem.reward_type,
        contentSnapshot,
        selectedItem.weight || 1,
        now
      );

      const snapshotStmt = db.prepare(`
        UPDATE order_items
        SET delivery_content_snapshot = ?
        WHERE id = ?;
      `).bind(contentSnapshot, orderItemId);

      try {
        await db.batch([deductStmt, insertStmt, snapshotStmt]);
      } catch (err) {
        const msg = String(err?.message || err?.errstr || "");
        if (msg.includes("UNIQUE constraint") && msg.includes("order_blindbox_rewards")) {
          // Luồng song song đã trao quà cho order_item này — batch đã rollback (không rò rỉ kho)
          const existing = await RewardPoolRepository.getUnboxedRewardByOrderItemId(db, orderItemId);
          if (existing) {
            return { duplicate: true, existing };
          }
          continue; // Hiếm: chưa đọc thấy — thử vòng mới
        }
        if (msg.includes("NOT NULL constraint failed") && msg.includes("reward_pool_items")) {
          continue; // Ứng viên vừa hết hàng — chọn lại từ danh sách mới
        }
        throw mapDatabaseFailure(err, "Không thể ghi nhận kết quả mở túi mù.");
      }

      const recorded = await RewardPoolRepository.getUnboxedRewardByOrderItemId(db, orderItemId);
      return { duplicate: false, recorded };
    }

    throw new ConflictError("Xảy ra tranh chấp đồng thời khi phân phối phần thưởng túi mù. Vui lòng thử lại sau ít giây.");
  }

  /**
   * Xử lý mở và giao thưởng Túi Mù cho toàn bộ các mục túi mù trong đơn hàng ĐÃ THANH TOÁN.
   *
   * @param {D1Database} db
   * @param {string} orderId
   * @param {Object} [options]
   * @returns {Promise<Array<Object>>} Danh sách kết quả mở túi mù
   */
  static async fulfillOrderBlindBoxes(db, orderId, { env = null, userId = null } = {}) {
    const order = await db.prepare("SELECT * FROM orders WHERE id = ?;").bind(orderId).first();
    if (!order) {
      throw new NotFoundError(`Không tìm thấy đơn hàng ${orderId}.`);
    }

    // Bảo mật tuyệt đối: Chỉ mở quà khi đơn hàng đã thanh toán thành công và không bị hủy/hoàn tiền
    if (order.payment_status !== "paid" || order.order_status === "cancelled" || order.order_status === "refunded") {
      return [];
    }

    const orderItems = await db.prepare(
      "SELECT * FROM order_items WHERE order_id = ? ORDER BY created_at ASC, id ASC;"
    ).bind(orderId).all();

    const results = [];

    for (const item of (orderItems?.results || [])) {
      if (!item.product_id) continue;

      const product = await db.prepare("SELECT * FROM products WHERE id = ?;").bind(item.product_id).first();
      if (!product) continue;

      const isBlindBoxProduct = product.product_type === "blind_box" || product.delivery_mode === "blindbox_pool";
      if (!isBlindBoxProduct) continue;

      // 1. Kiểm tra Idempotency: Đã có phần thưởng được ghi nhận cho order_item này chưa?
      const existingReward = await RewardPoolRepository.getUnboxedRewardByOrderItemId(db, item.id);
      if (existingReward) {
        if (!item.delivery_content_snapshot && existingReward.reward_content_snapshot) {
          await db.prepare(`
            UPDATE order_items
            SET delivery_content_snapshot = ?
            WHERE id = ? AND delivery_content_snapshot IS NULL;
          `).bind(existingReward.reward_content_snapshot, item.id).run();
        }
        results.push(existingReward);
        continue;
      }

      // 2. Xác định các nhóm phần thưởng liên kết
      const poolIds = await this.resolvePoolIdsForProduct(db, product);
      if (poolIds.length === 0) {
        continue;
      }

      // 3. Trao thưởng NGUYÊN TỬ trong một D1 batch (trừ kho CAS NULL-poisoning + UNIQUE order_item_id + snapshot)
      const awardResult = await this.atomicAwardReward(db, {
        orderId,
        orderItemId: item.id,
        productId: product.id,
        userId: order.user_id || userId || null,
        poolIds,
      });

      const recorded = awardResult?.existing || awardResult?.recorded;
      if (recorded) {
        results.push(recorded);
      }
    }

    return results;
  }

  /**
   * Lấy danh sách phần thưởng túi mù đã mở để đính kèm vào chi tiết đơn hàng hiển thị cho khách hàng.
   * CHỈ TRẢ VỀ KHI ĐƠN HÀNG ĐÃ THANH TOÁN VÀ ĐƯỢC XÁC THỰC QUYỀN SỞ HỮU.
   */
  static async attachUnboxedRewardsToOrder(db, order, { isAuthorized = false, isPaid = false } = {}) {
    if (!order || !Array.isArray(order.items)) return order;

    if (!isAuthorized || !isPaid) {
      for (const item of order.items) {
        delete item.unboxed_reward;
        delete item.unboxed_rewards;
      }
      return order;
    }

    const unboxedList = await RewardPoolRepository.getUnboxedRewardsByOrderId(db, order.id);
    const unboxedByItem = new Map();
    for (const ub of unboxedList) {
      unboxedByItem.set(ub.order_item_id, ub);
    }

    for (const item of order.items) {
      const ub = unboxedByItem.get(item.id);
      if (ub) {
        let domain = "";
        if (ub.reward_type_snapshot === "url" && ub.reward_content_snapshot) {
          try {
            domain = new URL(ub.reward_content_snapshot).hostname;
          } catch {}
        }
        item.unboxed_reward = {
          id: ub.id,
          title: ub.reward_title_snapshot,
          type: ub.reward_type_snapshot,
          content: ub.reward_content_snapshot,
          domain,
          awarded_at: ub.awarded_at,
        };
        if (!item.delivery_content) {
          item.delivery_content = ub.reward_content_snapshot;
        }
      }
    }

    return order;
  }
}
