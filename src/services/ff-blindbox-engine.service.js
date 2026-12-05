/**
 * Service Động Cơ Túi Mù Tài Khoản Free Fire (ZevX FF Blind Box Random Engine).
 *
 * Tiêu chuẩn an toàn thương mại cao cấp:
 * 1. Chạy 100% tại SERVER bằng Web Crypto API (crypto.getRandomValues).
 *    Tuyệt đối không dùng Math.random(), không chạy logic random ở client.
 * 2. Khử hoàn toàn sai lệch xác suất (Modulo Bias Elimination via Rejection Sampling).
 * 3. Idempotency tuyệt đối: Mỗi đơn túi mù đã thanh toán chỉ được quay và nhận thưởng ĐÚNG 1 LẦN.
 *    Refresh trang, quay lại trang, gọi lại API hoặc webhook trùng lặp đều trả về kết quả cũ.
 * 4. Không bao giờ random trước khi thanh toán thành công (Chỉ mở quà sau khi payment_status = 'paid').
 * 5. Chống cướp hàng đồng thời (Strict CAS retry loop): Chọn tài khoản khả dụng và cập nhật atomically.
 * 6. Tách biệt hoàn toàn kho FF với kho generic key và reward pools.
 */

import { FFBlindboxRepository } from "../db/ff-blindbox.repository.js";
import { InventoryCryptoService } from "./inventory-crypto.service.js";
import { generateId } from "../lib/crypto.js";
import {
  ValidationError,
  NotFoundError,
  ConflictError,
  ForbiddenError,
  mapDatabaseFailure,
} from "../lib/errors.js";

/**
 * Sinh số nguyên ngẫu nhiên bảo mật trong khoảng [0, max - 1] bằng Web Crypto.
 * Sử dụng Rejection Sampling để loại bỏ hoàn toàn sai lệch modulo (modulo bias).
 *
 * @param {number} max Số nguyên dương > 0
 * @returns {number}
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

export class FFBlindBoxEngineService {
  /**
   * Tính toán tỷ lệ xác suất thực tế theo trọng số cho từng phẩm cấp (Rarity Tier).
   *
   * @param {D1Database} db
   * @param {string} poolId
   * @returns {Promise<Object>}
   */
  static async calculateLiveOdds(db, poolId) {
    const stats = await FFBlindboxRepository.getPoolStats(db, poolId);
    return {
      poolId,
      totalAvailable: stats.available_accounts,
      netAvailable: stats.net_available_accounts,
      activeHolds: stats.active_holds_quantity,
      totalWeight: stats.total_available_weight,
      odds: stats.odds_by_tier,
    };
  }

  /**
   * Xác thực điều kiện mua hàng & kiểm tra Feature Gate / Compliance Gate.
   *
   * @param {D1Database} db
   * @param {string} productId
   * @param {number} requestedQuantity
   * @returns {Promise<{ pool: Object, config: Object, availableStock: number }>}
   */
  static async validateProductEligibility(db, productId, requestedQuantity = 1) {
    const config = await FFBlindboxRepository.getProductConfig(db, productId);
    if (!config) {
      throw new ValidationError("Sản phẩm chưa được liên kết với nhóm kho Free Fire Vault.", {
        code: "FF_NOT_CONFIGURED",
      });
    }

    if (config.enabled !== 1) {
      throw new ValidationError("Tính năng Túi Mù Acc Free Fire cho sản phẩm này hiện đang tạm dừng kinh doanh.", {
        code: "FEATURE_DISABLED",
      });
    }

    const pool = await FFBlindboxRepository.getPoolById(db, config.pool_id);
    if (!pool || pool.status !== "active") {
      throw new ValidationError("Nhóm kho tài khoản Free Fire hiện không hoạt động hoặc đang bảo trì.", {
        code: "POOL_INACTIVE",
      });
    }

    // Feature Compliance Gate: Bắt buộc đã được Super Admin phê duyệt tuân thủ
    if (pool.compliance_status !== "approved") {
      throw new ValidationError(
        "Sản phẩm Túi Mù Acc Free Fire chưa đủ điều kiện mở bán thương mại theo chính sách tuân thủ (Compliance basis unverified).",
        { code: "COMPLIANCE_GATE_LOCKED" }
      );
    }

    // Kiểm tra tồn kho thực tế trừ đi các hold đang giữ
    const stats = await FFBlindboxRepository.getPoolStats(db, pool.id);
    if (stats.net_available_accounts < requestedQuantity) {
      throw new ValidationError(
        `Số lượng tài khoản khả dụng trong kho không đủ (Còn khả dụng: ${stats.net_available_accounts}, Yêu cầu: ${requestedQuantity}).`,
        { code: "OUT_OF_STOCK" }
      );
    }

    return {
      pool,
      config,
      availableStock: stats.net_available_accounts,
    };
  }

  /**
   * Tạo bản ghi giữ kho (Inventory Hold) cho đơn hàng chưa thanh toán.
   *
   * @param {D1Database} db
   * @param {Object} params
   * @returns {Promise<string>} holdId
   */
  static async createInventoryHold(db, { poolId, orderId, orderItemId, userId, quantity, holdDurationMinutes = 30 }) {
    const expiresAt = new Date(Date.now() + holdDurationMinutes * 60 * 1000).toISOString();

    const holdId = await FFBlindboxRepository.createHold(db, {
      poolId,
      orderId,
      orderItemId,
      userId: userId || null,
      quantity,
      expiresAt,
    });

    return holdId;
  }

  /**
   * Giải phóng hold khi đơn hàng bị hủy hoặc hết hạn.
   *
   * @param {D1Database} db
   * @param {string} orderId
   * @returns {Promise<void>}
   */
  static async releaseInventoryHold(db, orderId) {
    await FFBlindboxRepository.releaseHold(db, orderId);
  }

  /**
   * Bốc thăm ngẫu nhiên một tài khoản có trọng số từ danh sách ứng viên khả dụng.
   * Loại trừ các tài khoản đã được chọn trong cùng một đơn hàng.
   *
   * @param {Array<Object>} candidates
   * @param {Set<string>} chosenIds
   * @returns {Object}
   */
  static drawOneAccount(candidates, chosenIds) {
    const pool = candidates.filter((c) => !chosenIds.has(c.id));
    if (pool.length === 0) {
      throw new ConflictError("Không còn đủ tài khoản khả dụng khác nhau trong nhóm để phân bổ cho đơn hàng.");
    }

    const totalWeight = pool.reduce((sum, acc) => sum + Math.max(1, Number(acc.weight) || 1), 0);
    const ticket = getSecureRandomInt(totalWeight);

    let cumulative = 0;
    for (const item of pool) {
      cumulative += Math.max(1, Number(item.weight) || 1);
      if (ticket < cumulative) {
        return item;
      }
    }

    return pool[pool.length - 1];
  }

  /**
   * Xử lý mở quà và giao tài khoản Túi Mù Free Fire cho đơn hàng ĐÃ THANH TOÁN.
   * Hỗ trợ số lượng nhiều đơn vị (multi-quantity, vd quantity = 3).
   * Đảm bảo tính Idempotent tuyệt đối: Webhook gọi lại hay reload trang đều trả về kết quả cũ.
   *
   * @param {D1Database} db
   * @param {string} orderId
   * @param {Object} [options]
   * @returns {Promise<Array<Object>>}
   */
  static async fulfillOrder(db, orderId, { env = null, userId = null } = {}) {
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

    const finalDeliveries = [];
    const maxRetryAttempts = 5;

    for (const item of (orderItems?.results || [])) {
      if (!item.product_id) continue;

      // 1. Kiểm tra xem sản phẩm có cấu hình FF Vault không
      const config = await FFBlindboxRepository.getProductConfig(db, item.product_id);
      if (!config || config.enabled !== 1) continue;

      // 2. Idempotency Check: Đã có delivery ghi nhận cho order_item này chưa?
      const existingDeliveries = await FFBlindboxRepository.getDeliveriesByOrderItemId(db, item.id);
      if (existingDeliveries && existingDeliveries.length >= item.quantity) {
        finalDeliveries.push(...existingDeliveries);
        continue;
      }

      const existingUnitIndexes = new Set(
        (existingDeliveries || []).map((row) => Number(row.unit_index))
      );
      const missingUnitIndices = [];
      for (let idx = 0; idx < item.quantity; idx += 1) {
        if (!existingUnitIndexes.has(idx)) {
          missingUnitIndices.push(idx);
        }
      }
      if (missingUnitIndices.length === 0) {
        finalDeliveries.push(...(existingDeliveries || []));
        continue;
      }

      const existingAccountIds = new Set(
        (existingDeliveries || []).map((row) => row.inventory_id).filter(Boolean)
      );
      const poolId = config.pool_id;
      const quantityToFulfill = missingUnitIndices.length;
      let fulfillSuccess = false;

      for (let attempt = 0; attempt < maxRetryAttempts; attempt++) {
        // Lấy danh sách tài khoản available thực tế (loại trừ account đã giao cho unit khác của item)
        const rawCandidates = await FFBlindboxRepository.getAvailableAccountsForDraw(db, poolId);
        const candidates = (rawCandidates || []).filter(
          (candidate) => !existingAccountIds.has(candidate.id)
        );
        if (candidates.length < quantityToFulfill) {
          throw new ConflictError(
            `Kho tài khoản không còn đủ ${quantityToFulfill} tài khoản khả dụng để bàn giao cho đơn hàng ${order.order_code}.`
          );
        }

        // Chọn tài khoản KHÁC NHAU cho từng unit_index còn thiếu bằng Weighted Random
        const chosenAccounts = [];
        const chosenIds = new Set(existingAccountIds);
        for (const unitIdx of missingUnitIndices) {
          const account = this.drawOneAccount(candidates, chosenIds);
          chosenAccounts.push({
            account,
            unitIndex: unitIdx,
          });
          chosenIds.add(account.id);
        }

        const now = new Date().toISOString();
        const batchStatements = [];

        // Atomic CAS UPDATE với NULL-poisoning: nếu bất kỳ account nào không còn 'available'
        // hoặc không thuộc pool_id mục tiêu, toàn bộ D1 batch sẽ rollback ngay lập tức.
        for (const { account, unitIndex } of chosenAccounts) {
          batchStatements.push(
            db.prepare(`
              UPDATE ff_blindbox_accounts
              SET status = CASE
                    WHEN status = 'available' AND pool_id = ? THEN 'delivered'
                    ELSE NULL
                  END,
                  order_id = CASE
                    WHEN status = 'available' AND pool_id = ? THEN ?
                    ELSE order_id
                  END,
                  order_item_id = CASE
                    WHEN status = 'available' AND pool_id = ? THEN ?
                    ELSE order_item_id
                  END,
                  unit_index = CASE
                    WHEN status = 'available' AND pool_id = ? THEN ?
                    ELSE unit_index
                  END,
                  delivered_at = CASE
                    WHEN status = 'available' AND pool_id = ? THEN ?
                    ELSE delivered_at
                  END,
                  updated_at = ?
              WHERE id = ?;
            `).bind(
              poolId,
              poolId, order.id,
              poolId, item.id,
              poolId, unitIndex,
              poolId, now,
              now,
              account.id
            )
          );
        }

        // Ghi nhận Delivery Ledger chỉ khi account đã thực sự chuyển sang 'delivered' đúng đơn & item
        for (const { account, unitIndex } of chosenAccounts) {
          const deliveryId = generateId("ffd_");
          batchStatements.push(
            db.prepare(`
              INSERT INTO ff_blindbox_account_deliveries (
                id, inventory_id, order_id, order_item_id, user_id, product_id, pool_id, unit_index,
                rarity_snapshot, weight_snapshot, public_metadata_snapshot, delivered_at
              ) VALUES (
                ?,
                CASE
                  WHEN EXISTS (
                    SELECT 1 FROM ff_blindbox_accounts
                    WHERE id = ?
                      AND pool_id = ?
                      AND status = 'delivered'
                      AND order_id = ?
                      AND order_item_id = ?
                      AND unit_index = ?
                  ) THEN ?
                  ELSE NULL
                END,
                ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
              );
            `).bind(
              deliveryId,
              account.id,
              poolId,
              order.id,
              item.id,
              unitIndex,
              account.id,
              order.id,
              item.id,
              order.user_id || userId || null,
              item.product_id,
              poolId,
              unitIndex,
              account.rarity_tier,
              account.weight,
              account.public_metadata_json || null,
              now
            )
          );
        }

        // Tiêu thụ Hold tương ứng
        batchStatements.push(
          db.prepare(`
            UPDATE ff_blindbox_account_holds
            SET status = 'consumed',
                remaining_quantity = 0,
                updated_at = ?
            WHERE order_item_id = ? AND status = 'active';
          `).bind(now, item.id)
        );

        try {
          const results = await db.batch(batchStatements);

          // Kiểm tra tất cả UPDATE + INSERT statements đã affect đúng 1 row
          let allCasPassed = Array.isArray(results) && results.length === batchStatements.length;
          if (allCasPassed) {
            const verifyCount = chosenAccounts.length * 2;
            for (let i = 0; i < verifyCount; i++) {
              const res = results[i];
              if (!res?.meta?.changes || res.meta.changes < 1) {
                allCasPassed = false;
                break;
              }
            }
          }

          if (allCasPassed) {
            fulfillSuccess = true;
            break;
          }
        } catch (batchErr) {
          const msg = String(batchErr?.message || "");
          if (msg.includes("UNIQUE") || msg.includes("SQLITE_CONSTRAINT")) {
            // Có tranh chấp đồng thời hoặc idempotency đã insert xong bởi worker song song
            const recheck = await FFBlindboxRepository.getDeliveriesByOrderItemId(db, item.id);
            if (recheck && recheck.length >= item.quantity) {
              finalDeliveries.push(...recheck);
              fulfillSuccess = true;
              break;
            }
          }
          // Retry ở vòng kế tiếp nếu còn lượt
        }
      }

      if (!fulfillSuccess) {
        // Kiểm tra lần cuối xem request khác đã hoàn thành chưa
        const finalCheck = await FFBlindboxRepository.getDeliveriesByOrderItemId(db, item.id);
        if (finalCheck && finalCheck.length >= item.quantity) {
          finalDeliveries.push(...finalCheck);
        } else {
          throw new ConflictError(
            `Xảy ra tranh chấp đồng thời khi phân phối tài khoản Túi Mù cho đơn hàng ${order.order_code}. Vui lòng thử lại sau ít giây.`
          );
        }
      } else {
        const recorded = await FFBlindboxRepository.getDeliveriesByOrderItemId(db, item.id);
        finalDeliveries.push(...recorded);
      }
    }

    return finalDeliveries;
  }

  /**
   * Lấy kết quả bàn giao tài khoản Free Fire đã giải mã cho người mua hợp lệ.
   * CHỈ TRẢ VỀ KHI ĐƠN HÀNG ĐÃ THANH TOÁN VÀ ĐÃ XÁC THỰC QUYỀN SỞ HỮU.
   *
   * @param {D1Database} db
   * @param {Object} order
   * @param {Object} options
   * @returns {Promise<Array<Object>>}
   */
  static async getDecryptedBuyerDeliveries(db, order, { env = null, isAuthorized = false } = {}) {
    if (!order || !isAuthorized || order.payment_status !== "paid") {
      return [];
    }

    const rawDeliveries = await FFBlindboxRepository.getDeliveriesByOrderId(db, order.id);
    if (!rawDeliveries || rawDeliveries.length === 0) {
      return [];
    }

    const safeDeliveries = [];
    for (const d of rawDeliveries) {
      let credentials = null;
      try {
        if (d.payload_ciphertext && d.payload_iv) {
          const decryptedJsonStr = await InventoryCryptoService.decrypt(env, d.payload_ciphertext, d.payload_iv);
          credentials = JSON.parse(decryptedJsonStr);
        }
      } catch {
        credentials = {
          account_id: "[Tài khoản đã được bảo vệ]",
          account_key: "[Vui lòng liên hệ hỗ trợ]",
        };
      }

      let metadata = {};
      try {
        metadata = d.public_metadata_snapshot ? JSON.parse(d.public_metadata_snapshot) : {};
      } catch {
        metadata = {};
      }

      safeDeliveries.push({
        id: d.id,
        order_item_id: d.order_item_id,
        unit_index: d.unit_index,
        rarity_tier: d.rarity_snapshot,
        weight: d.weight_snapshot,
        metadata,
        credentials, // Chỉ chứa các trường được phép (UID, game key, ingame name, server)
        delivered_at: d.delivered_at,
      });
    }

    return safeDeliveries;
  }
}
