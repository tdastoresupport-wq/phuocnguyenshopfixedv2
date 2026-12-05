/**
 * Service tự động hết hạn đơn hàng chờ thanh toán (Order Expiry Service).
 *
 * Vấn đề kiến trúc khắc phục:
 * - Tồn kho (products.stock_quantity) và license keys (product_key_inventory reserved)
 *   bị trừ/giữ chỗ NGAY LÚC tạo đơn. Nếu khách không bao giờ thanh toán, kho bị khóa vĩnh viễn
 *   cho đến khi admin hủy thủ công → kẻ xấu có thể tạo hàng loạt đơn pending để làm cạn kho (DoS doanh thu).
 *
 * Cơ chế:
 * - Quét các đơn `order_status = 'pending'` quá hạn (mặc định 60 phút) chưa thanh toán.
 * - Hủy bằng CAS nguyên tử (NULL-poisoning) — nếu webhook xác nhận thanh toán chen ngang,
 *   toàn bộ batch bị rollback và đơn được bỏ qua an toàn.
 * - Hoàn kho đúng một lần nhờ guard UNIQUE(order_id) tại order_inventory_restorations (migration 0017).
 * - Được gọi từ: cron trigger `scheduled()` của Worker và lazy sweep trước khi tạo phiên thanh toán.
 */

import { generateId } from "../lib/crypto.js";
import { mapDatabaseFailure } from "../lib/errors.js";
import { KeyInventoryRepository } from "../db/key-inventory.repository.js";

const DEFAULT_EXPIRY_MINUTES = 60;
const DEFAULT_BATCH_LIMIT = 50;

export class OrderExpiryService {
  /**
   * Quét và hủy các đơn pending quá hạn, hoàn lại tồn kho đã giữ.
   *
   * @param {D1Database} db
   * @param {{ olderThanMinutes?: number, limit?: number }} options
   * @returns {Promise<{ expiredCount: number, expiredOrderCodes: string[] }>}
   */
  static async expireStaleOrders(db, { olderThanMinutes = DEFAULT_EXPIRY_MINUTES, limit = DEFAULT_BATCH_LIMIT } = {}) {
    const safeMinutes = Number.isFinite(olderThanMinutes) && olderThanMinutes > 0 ? Math.floor(olderThanMinutes) : DEFAULT_EXPIRY_MINUTES;
    const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : DEFAULT_BATCH_LIMIT;

    const cutoffIso = new Date(Date.now() - safeMinutes * 60_000).toISOString();

    // julianday() hiểu cả 'YYYY-MM-DD HH:MM:SS' (SQLite default) lẫn ISO-8601 (do app ghi).
    // Dòng created_at hỏng định dạng → NULL → bị loại khỏi tập quét (fail-safe: không hủy nhầm).
    const candidates = await db
      .prepare(`
        SELECT id, order_code
        FROM orders
        WHERE order_status = 'pending'
          AND payment_status IN ('unpaid', 'pending', 'failed')
          AND julianday(created_at) IS NOT NULL
          AND julianday(created_at) < julianday(?)
        ORDER BY created_at ASC
        LIMIT ?;
      `)
      .bind(cutoffIso, safeLimit)
      .all();

    const rows = candidates?.results || [];
    const expiredOrderCodes = [];

    for (const row of rows) {
      const expired = await this.expireSingleOrder(db, row.id).catch(() => false);
      if (expired) {
        expiredOrderCodes.push(row.order_code);
      }
    }

    return { expiredCount: expiredOrderCodes.length, expiredOrderCodes };
  }

  /**
   * Hủy một đơn pending quá hạn một cách nguyên tử (mô phỏng luồng hủy của Admin OrdersService).
   * Trả về true nếu đơn được hủy thành công; false nếu đơn đã chuyển trạng thái (paid/cancelled) do race.
   */
  static async expireSingleOrder(db, orderId) {
    const now = new Date().toISOString();
    const orderRow = await db.prepare("SELECT order_channel FROM orders WHERE id = ?;").bind(orderId).first();
    const isWholesale = orderRow?.order_channel === "wholesale";

    const items = await db
      .prepare(`
        SELECT oi.product_id, oi.quantity, p.delivery_mode, p.is_unlimited
        FROM order_items oi
        JOIN products p ON p.id = oi.product_id
        WHERE oi.order_id = ?;
      `)
      .bind(orderId)
      .all();

    const validItems = (items?.results || []).filter((i) => i.product_id && i.quantity > 0);
    const totalItemsCount = validItems.reduce((acc, i) => acc + i.quantity, 0);

    // Gộp số lượng theo product_id chỉ cho các sản phẩm tĩnh hữu hạn
    // (không cộng trả stock_quantity cho sản phẩm unlimited hoặc key_pool vì key_pool sync trực tiếp từ kho key)
    const mergedQuantities = new Map();
    const wholesaleSoldRevertQuantities = new Map();
    for (const item of validItems) {
      if (!item.is_unlimited && isWholesale) {
        wholesaleSoldRevertQuantities.set(item.product_id, (wholesaleSoldRevertQuantities.get(item.product_id) || 0) + item.quantity);
      }
      if (!item.is_unlimited && item.delivery_mode !== "key_pool") {
        mergedQuantities.set(item.product_id, (mergedQuantities.get(item.product_id) || 0) + item.quantity);
      }
    }

    const activeServiceJobsRes = await db
      .prepare(`
        SELECT id, service_id, fulfillment_status
        FROM service_orders
        WHERE order_id = ?
          AND fulfillment_status NOT IN ('completed', 'cancelled');
      `)
      .bind(orderId)
      .all();
    const activeServiceJobs = activeServiceJobsRes?.results || [];

    const statements = [
      // 1. CAS: chỉ hủy khi đơn vẫn pending và chưa paid. Nếu webhook xác nhận thanh toán chen ngang,
      //    order_status = NULL vi phạm NOT NULL → rollback toàn batch → đơn không bị hủy oan.
      db.prepare(`
        UPDATE orders
        SET order_status = CASE
              WHEN order_status = 'pending' AND payment_status != 'paid' THEN 'cancelled'
              ELSE NULL
            END,
            updated_at = ?
        WHERE id = ?;
      `).bind(now, orderId),

      // 2. Đóng phiên thanh toán đang chờ (nếu có)
      db.prepare(`
        UPDATE payment_transactions
        SET status = 'failed',
            failed_reason = 'Đơn hàng quá hạn thanh toán, đã bị tự động hủy.',
            updated_at = ?
        WHERE order_id = ? AND status = 'pending';
      `).bind(now, orderId),

      // 3. Giải phóng license keys đang giữ chỗ
      db.prepare(`
        UPDATE product_key_inventory
        SET status = 'available',
            order_id = NULL,
            order_item_id = NULL,
            reserved_at = NULL,
            updated_at = ?
        WHERE order_id = ? AND status = 'reserved';
      `).bind(now, orderId),

      // 4. Giải phóng túi mù đang giữ chỗ (nếu có)
      db.prepare(`
        UPDATE product_blindbox_items
        SET status = 'available',
            order_id = NULL,
            order_item_id = NULL,
            reserved_at = NULL
        WHERE order_id = ? AND status = 'reserved';
      `).bind(orderId),

      // 4b. Giải phóng hold Túi Mù Acc Free Fire (nếu có)
      db.prepare(`
        UPDATE ff_blindbox_account_holds
        SET status = 'released',
            released_at = ?,
            updated_at = ?
        WHERE order_id = ? AND status = 'active';
      `).bind(now, now, orderId),

      // 5. Durable restoration guard: UNIQUE(order_id) chặn hoàn kho lần thứ hai
      db.prepare(`
        INSERT INTO order_inventory_restorations (id, order_id, restored_at, restored_by, items_count, restoration_details, created_at)
        VALUES (?, ?, ?, NULL, ?, ?, ?);
      `).bind(generateId("oir_"), orderId, now, totalItemsCount, JSON.stringify({ reason: "auto_expiry" }), now),

      // 6. Lịch sử trạng thái (hệ thống tự động — changed_by NULL)
      db.prepare(`
        INSERT INTO order_status_history (id, order_id, old_status, new_status, changed_by, note, created_at)
        VALUES (?, ?, 'pending', 'cancelled', NULL, 'Tự động hủy do quá hạn thanh toán (hệ thống).', ?);
      `).bind(generateId("osh_"), orderId, now),
    ];

      // 7. Hoàn tồn kho cho sản phẩm tĩnh hữu hạn (không phải unlimited / key_pool)
    for (const [productId, qty] of mergedQuantities.entries()) {
      statements.push(
        db.prepare(`
          UPDATE products
          SET stock_quantity = stock_quantity + ?,
              status = CASE
                WHEN status = 'out_of_stock' AND (stock_quantity + ?) > 0 THEN 'active'
                ELSE status
              END,
              updated_at = ?
          WHERE id = ?;
        `).bind(qty, qty, now, productId)
      );
    }

    // 7a. Hạ sold_count cho đơn sỉ hữu hạn quá hạn bị tự động hủy
    for (const [productId, qty] of wholesaleSoldRevertQuantities.entries()) {
      statements.push(
        db.prepare(`
          UPDATE products
          SET sold_count = CASE WHEN sold_count >= ? THEN sold_count - ? ELSE 0 END,
              updated_at = ?
          WHERE id = ?;
        `).bind(qty, qty, now, productId)
      );
    }

    // 7b. Hủy đơn dịch vụ cày thuê liên kết (nếu có) & hoàn lại suất hàng đợi services.current_queue
    for (const job of activeServiceJobs) {
      statements.push(
        db.prepare(`
          UPDATE service_orders
          SET fulfillment_status = 'cancelled',
              updated_at = ?
          WHERE id = ? AND fulfillment_status NOT IN ('completed', 'cancelled');
        `).bind(now, job.id),
        db.prepare(`
          INSERT INTO service_job_history (id, job_id, previous_status, new_status, changed_by, changed_by_name, note, is_public, created_at)
          VALUES (?, ?, ?, 'cancelled', NULL, 'Hệ thống (Hết hạn thanh toán)', 'Tự động hủy do quá hạn thanh toán.', 1, ?);
        `).bind(generateId("sjh_"), job.id, job.fulfillment_status, now)
      );
      if (job.service_id) {
        statements.push(
          db.prepare(`
            UPDATE services
            SET current_queue = CASE WHEN current_queue > 0 THEN current_queue - 1 ELSE 0 END,
                updated_at = ?
            WHERE id = ?;
          `).bind(now, job.service_id)
        );
      }
    }

    try {
      await db.batch(statements);
    } catch (err) {
      const msg = String(err?.message || err?.errstr || "");
      const isRaceOrDuplicate =
        msg.includes("UNIQUE constraint") ||
        msg.includes("order_inventory_restorations") ||
        (msg.includes("NOT NULL constraint failed") && msg.includes("orders.order_status")) ||
        err?.errcode === 19 ||
        err?.errcode === 2067;
      if (isRaceOrDuplicate) {
        return false; // Đơn vừa được thanh toán/hủy bởi luồng khác — bỏ qua an toàn
      }
      throw mapDatabaseFailure(err, "Không thể tự động hủy đơn hàng quá hạn.");
    }

    // 8. Kho key tự động: tồn kho suy ra từ số key available sau khi giải phóng
    for (const item of validItems) {
      if (item.delivery_mode === "key_pool") {
        await KeyInventoryRepository.syncProductStock(db, item.product_id).catch(() => {});
      }
    }

    return true;
  }
}
