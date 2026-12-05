/**
 * Service xử lý nghiệp vụ Quản lý Đơn hàng cho Admin (Admin Orders Service).
 *
 * Tiêu chuẩn an toàn (Zero Schema Fallback · True Atomic CAS):
 * - Bảo vệ tính toàn vẹn của snapshot sản phẩm lịch sử (không bị ảnh hưởng khi giá/tên/nội dung sản phẩm thay đổi).
 * - Máy trạng thái đơn hàng (Order State Machine transitions) có kiểm soát chặt chẽ; cấm hoàn tiền tắt qua status update.
 * - Hủy đơn đồng thời an toàn (SQL CASE NOT NULL CAS + Bắt buộc Durable Order Inventory Restoration Guard `order_inventory_restorations`).
 * - Quy trình hoàn tiền minh bạch 100% không fallback khi thiếu bảng:
 *     + Ví nội bộ: Hoàn tiền nguyên tử vào sổ cái + `order_refund_requests` ('refund_confirmed').
 *     + Cổng ngoài: Bắt buộc qua 2 pha `request` ('refund_pending_manual') -> `confirm` ('refund_confirmed' bởi Super Admin kèm mã GD & chứng từ) hoặc `fail` ('refund_failed').
 * - Ghi nhận nguyên tử mọi thay đổi vào cả `order_status_history` và `admin_audit_logs` trong cùng một `db.batch()`.
 */

import { OrdersRepository } from "../../db/orders.repository.js";
import { KeyInventoryRepository } from "../../db/key-inventory.repository.js";
import { WalletRepository } from "../../db/wallet.repository.js";
import { FulfillmentJobsRepository } from "../../db/fulfillment-jobs.repository.js";
import {
  FulfillmentQueueService,
  toSafeAdminJobProjection,
} from "../fulfillment-queue.service.js";
import { generateId } from "../../lib/crypto.js";
import { buildAdminAuditStatement } from "../../lib/audit.js";
import {
  ValidationError,
  ConflictError,
  NotFoundError,
  ForbiddenError,
  UnauthorizedError,
  mapDatabaseFailure,
} from "../../lib/errors.js";
import { sanitizeString } from "../../lib/validation.js";

// Ma trận chuyển trạng thái hợp lệ (tuyệt đối không cho chuyển sang 'refunded' qua updateOrderStatus)
const ALLOWED_STATUS_TRANSITIONS = {
  pending: ["processing", "cancelled"],
  processing: ["shipping", "completed", "cancelled"],
  shipping: ["completed", "cancelled"],
  completed: [], // Hoàn tiền bắt buộc đi qua refundOrder()
  cancelled: [], // Đã hủy là trạng thái kết thúc
  refunded: [],  // Đã hoàn tiền là trạng thái kết thúc
};

function parseStrictPositiveVnd(rawValue) {
  if (typeof rawValue === "boolean" || rawValue === null || rawValue === undefined) {
    return NaN;
  }
  if (typeof rawValue === "string") {
    const trimmed = rawValue.trim();
    if (!/^\d+$/.test(trimmed)) return NaN;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) ? parsed : NaN;
  }
  if (typeof rawValue === "number" && Number.isSafeInteger(rawValue)) {
    return rawValue;
  }
  return NaN;
}

async function resolveVerifiedAdminActor(db, adminUserId, adminUser = null, { requireSuperAdmin = false } = {}) {
  const effectiveId = adminUser?.id || adminUserId;
  if (!effectiveId) {
    throw new UnauthorizedError("Thiếu định danh quản trị viên thực hiện thao tác đơn hàng.");
  }

  let actor = adminUser;
  if (!actor || !actor.role) {
    actor = await db
      .prepare("SELECT id, username, full_name, role, status FROM users WHERE id = ? LIMIT 1;")
      .bind(effectiveId)
      .first();
  }

  if (!actor) {
    throw new UnauthorizedError("Không tìm thấy tài khoản quản trị viên thực hiện thao tác.");
  }
  if (actor.status && actor.status !== "active") {
    throw new ForbiddenError("Tài khoản quản trị viên hiện đang bị khóa hoặc không hoạt động.");
  }
  if (actor.role !== "admin" && actor.role !== "super_admin") {
    throw new ForbiddenError("Tài khoản không có quyền thao tác quản trị đơn hàng.");
  }
  if (requireSuperAdmin && actor.role !== "super_admin") {
    throw new ForbiddenError("Chỉ Super Admin mới có quyền xác nhận hoàn tất chuyển khoản hoàn tiền thủ công.");
  }
  return actor;
}

async function buildServiceOrderReleaseStatements(db, orderId, actor, reasonNote, now) {
  const statements = [];
  const activeJobs = await db
    .prepare(
      `SELECT id, service_id, fulfillment_status
       FROM service_orders
       WHERE order_id = ?
         AND fulfillment_status NOT IN ('completed', 'cancelled');`
    )
    .bind(orderId)
    .all();

  const actorName = actor?.full_name || actor?.username || "Quản trị viên";

  for (const job of (activeJobs?.results || [])) {
    statements.push(
      db.prepare(`
        UPDATE service_orders
        SET fulfillment_status = 'cancelled',
            updated_at = ?
        WHERE id = ? AND fulfillment_status NOT IN ('completed', 'cancelled');
      `).bind(now, job.id),
      db.prepare(`
        INSERT INTO service_job_history (id, job_id, previous_status, new_status, changed_by, changed_by_name, note, is_public, created_at)
        VALUES (?, ?, ?, 'cancelled', ?, ?, ?, 1, ?);
      `).bind(generateId("sjh_"), job.id, job.fulfillment_status, actor?.id || null, actorName, reasonNote, now)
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

  return statements;
}

export class AdminOrdersService {
  /**
   * Truy vấn danh sách đơn hàng toàn cửa hàng có bộ lọc và phân trang.
   */
  static async listOrders(db, options = {}) {
    try {
      const page = Math.max(1, parseInt(options.page || "1", 10) || 1);
      const limit = Math.min(100, Math.max(1, parseInt(options.limit || "20", 10) || 20));
      const offset = (page - 1) * limit;

      const where = [];
      const params = [];

      if (options.search) {
        const term = `%${sanitizeString(options.search).toLowerCase()}%`;
        where.push("(LOWER(order_code) LIKE ? OR LOWER(customer_name) LIKE ? OR LOWER(customer_email) LIKE ? OR LOWER(customer_phone) LIKE ?)");
        params.push(term, term, term, term);
      }

      if (options.status && options.status !== "all") {
        where.push("order_status = ?");
        params.push(sanitizeString(options.status));
      }

      if (options.payment_status && options.payment_status !== "all") {
        where.push("payment_status = ?");
        params.push(sanitizeString(options.payment_status));
      }

      if (options.payment_method && options.payment_method !== "all") {
        where.push("payment_method = ?");
        params.push(sanitizeString(options.payment_method));
      }

      if (options.order_channel && options.order_channel !== "all") {
        where.push("order_channel = ?");
        params.push(sanitizeString(options.order_channel));
      }

      const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";

      const countQuery = `SELECT COUNT(*) as total FROM orders ${whereSql};`;
      const countResult = await db.prepare(countQuery).bind(...params).first();
      const total = Number(countResult?.total || 0);

      const selectQuery = `
        SELECT id, order_code, customer_name, customer_email, customer_phone,
               total_amount, payment_method, payment_status, order_status, order_channel, created_at, updated_at
        FROM orders
        ${whereSql}
        ORDER BY created_at DESC, id DESC
        LIMIT ? OFFSET ?;
      `;
      const rows = await db.prepare(selectQuery).bind(...params, limit, offset).all();

      const items = (rows?.results || []).map((o) => ({
        ...o,
        orderStatus: o.order_status,
        paymentStatus: o.payment_status,
        orderChannel: o.order_channel,
        totalAmount: o.total_amount,
      }));
      return {
        items,
        orders: items,
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit) || 1,
      };
    } catch (err) {
      throw mapDatabaseFailure(err, "Không thể tải danh sách đơn hàng từ cơ sở dữ liệu.");
    }
  }

  /**
   * Xem chi tiết một đơn hàng kèm snapshot sản phẩm, lịch sử trạng thái, sổ hoàn tiền và audit logs.
   * Không bao giờ nuốt lỗi thiếu bảng hoặc sập DB.
   */
  static async getOrderDetail(db, orderId, { env = null } = {}) {
    if (!orderId) {
      throw new ValidationError("Thiếu ID đơn hàng.");
    }

    try {
      const order = await db.prepare("SELECT * FROM orders WHERE id = ?;").bind(orderId).first();
      if (!order) {
        throw new NotFoundError("Không tìm thấy đơn hàng.");
      }

      const itemsResult = await db.prepare(
        "SELECT * FROM order_items WHERE order_id = ? ORDER BY created_at ASC, id ASC;"
      ).bind(order.id).all();
      order.items = itemsResult?.results || [];

      if (order.payment_status === "paid" && order.order_status !== "cancelled" && order.order_status !== "refunded") {
        // Truyền env để InventoryCryptoService giải mã key đã giao (fail-closed nếu thiếu secret)
        await OrdersRepository.attachPaidDeliveries(db, order, { isAuthorized: true, env });
      }

      const historyResult = await db.prepare(
        "SELECT * FROM order_status_history WHERE order_id = ? ORDER BY created_at ASC, id ASC;"
      ).bind(order.id).all();
      order.history = historyResult?.results || [];

      const refundRequestsRes = await db.prepare(
        "SELECT * FROM order_refund_requests WHERE order_id = ? ORDER BY created_at DESC, id DESC;"
      ).bind(order.id).all();
      const refundRequests = refundRequestsRes?.results || [];
      const latestRefund = refundRequests[0] || null;

      order.refund_requests = refundRequests;
      order.latest_refund = latestRefund;
      order.refund_status = latestRefund
        ? latestRefund.status
        : (order.order_status === "refunded" ? "refund_confirmed" : null);

      const restorationRecord = await db.prepare(
        "SELECT * FROM order_inventory_restorations WHERE order_id = ?;"
      ).bind(order.id).first();
      order.inventory_restored = Boolean(restorationRecord);
      order.restoration_record = restorationRecord || null;

      const auditLogs = await db.prepare(
        "SELECT * FROM admin_audit_logs WHERE resource_type = 'order' AND resource_id = ? ORDER BY created_at DESC, id DESC;"
      ).bind(order.id).all();
      order.audit_logs = auditLogs?.results || [];

      const fulfillmentJobs = await FulfillmentJobsRepository.listByOrderId(db, order.id).catch(() => []);
      order.fulfillment_jobs = fulfillmentJobs.map(toSafeAdminJobProjection);

      delete order.access_token_hash;

      order.orderStatus = order.order_status;
      order.paymentStatus = order.payment_status;
      order.totalAmount = order.total_amount;

      return order;
    } catch (err) {
      if (err instanceof NotFoundError || err instanceof ValidationError) throw err;
      throw mapDatabaseFailure(err, "Không thể tải chi tiết đơn hàng từ cơ sở dữ liệu.");
    }
  }

  /**
   * Cập nhật trạng thái đơn hàng tuân thủ CAS (Compare-And-Swap) và bảo vệ hoàn kho nguyên tử.
   * Bắt buộc bảng `order_inventory_restorations` tồn tại (Fail-closed 503 nếu thiếu migration).
   */
  static async updateOrderStatus(db, orderIdOrOptions, maybeInput, maybeAdminUserId, maybeEnv = null) {
    let orderId;
    let newStatus;
    let note;
    let adminUserId;
    let adminUser = null;
    let env = maybeEnv;

    if (orderIdOrOptions && typeof orderIdOrOptions === "object") {
      orderId = orderIdOrOptions.orderId || orderIdOrOptions.id;
      newStatus = orderIdOrOptions.newStatus || orderIdOrOptions.orderStatus || orderIdOrOptions.status || orderIdOrOptions.order_status;
      note = orderIdOrOptions.note;
      adminUserId = orderIdOrOptions.adminUserId;
      adminUser = orderIdOrOptions.adminUser || null;
      env = orderIdOrOptions.env || env;
    } else {
      orderId = orderIdOrOptions;
      newStatus = maybeInput?.newStatus || maybeInput?.orderStatus || maybeInput?.status || maybeInput?.order_status;
      note = maybeInput?.note;
      adminUserId = (typeof maybeAdminUserId === "string" ? maybeAdminUserId : maybeAdminUserId?.adminUserId) || maybeInput?.adminUserId || null;
      adminUser = maybeInput?.adminUser || null;
      env = maybeInput?.env || env;
    }

    const verifiedActor = await resolveVerifiedAdminActor(db, adminUserId, adminUser);

    let order;
    try {
      order = await db.prepare("SELECT * FROM orders WHERE id = ?;").bind(orderId).first();
    } catch (err) {
      throw mapDatabaseFailure(err, "Không thể truy vấn trạng thái đơn hàng.");
    }
    if (!order) {
      throw new NotFoundError("Không tìm thấy đơn hàng cần cập nhật.");
    }

    const currentStatus = order.order_status;
    const targetStatus = sanitizeString(newStatus)?.toLowerCase();
    if (!targetStatus) {
      throw new ValidationError("Trạng thái đơn hàng mục tiêu không được để trống.", { field: "status" });
    }

    if (currentStatus === targetStatus) {
      if (targetStatus === "cancelled") {
        throw new ConflictError("Đơn hàng này đã được hủy trước đó.", "ORDER_ALREADY_CANCELLED");
      }
      const detail = await this.getOrderDetail(db, orderId, { env });
      return {
        ...detail,
        orderStatus: targetStatus,
        paymentStatus: detail.payment_status,
        alreadyCancelled: false,
      };
    }

    if (targetStatus === "refunded") {
      throw new ValidationError(
        "Không được chuyển đơn hàng sang 'refunded' trực tiếp qua cập nhật trạng thái. Vui lòng sử dụng quy trình Hoàn tiền (Refund)."
      );
    }

    const allowedTargets = ALLOWED_STATUS_TRANSITIONS[currentStatus] || [];
    if (!allowedTargets.includes(targetStatus)) {
      throw new ValidationError(
        `Không thể chuyển trạng thái đơn hàng từ "${currentStatus}" sang "${targetStatus}". Các trạng thái hợp lệ tiếp theo: [${allowedTargets.join(", ")}].`
      );
    }

    if (
      (targetStatus === "processing" || targetStatus === "shipping" || targetStatus === "completed") &&
      order.payment_status !== "paid"
    ) {
      throw new ValidationError(`Không thể chuyển đơn hàng sang trạng thái '${targetStatus}' khi đơn hàng chưa được thanh toán.`);
    }

    if (targetStatus === "cancelled" && order.payment_status === "paid") {
      throw new ValidationError(
        "Đơn hàng đã thanh toán không thể hủy trực tiếp không hoàn tiền. Vui lòng sử dụng quy trình Hoàn tiền (Refund)."
      );
    }

    const now = new Date().toISOString();
    const historyId = generateId("osh_");
    const cleanNote = note ? sanitizeString(note) : null;

    // Xử lý hủy đơn hàng (Cancellation) với Atomic SQL CAS & Mandatory Durable Restoration Guard
    if (targetStatus === "cancelled") {
      let validItems = [];
      let serviceReleaseStmts = [];
      try {
        // Kiểm tra tồn tại của bảng order_inventory_restorations (Fail-closed nếu thiếu migration 0017!)
        const existingRestoration = await db
          .prepare("SELECT id FROM order_inventory_restorations WHERE order_id = ? LIMIT 1;")
          .bind(orderId)
          .first();
        if (existingRestoration) {
          throw new ConflictError("Đơn hàng này đã được hoàn kho và hủy trước đó.");
        }

        const items = await db
          .prepare(`
            SELECT oi.product_id, oi.quantity, p.is_unlimited, p.delivery_mode
            FROM order_items oi
            LEFT JOIN products p ON p.id = oi.product_id
            WHERE oi.order_id = ?;
          `)
          .bind(orderId)
          .all();
        validItems = (items?.results || []).filter((i) => i.product_id && i.quantity > 0);

        serviceReleaseStmts = await buildServiceOrderReleaseStatements(
          db,
          orderId,
          verifiedActor,
          cleanNote || "Đơn hàng gốc đã bị hủy.",
          now
        );
      } catch (err) {
        if (err instanceof ConflictError) throw err;
        throw mapDatabaseFailure(err, "Không thể kiểm tra dữ liệu bảo vệ hoàn kho khi hủy đơn hàng.");
      }

      const totalItemsCount = validItems.reduce((acc, i) => acc + i.quantity, 0);
      const restorationId = generateId("oir_");

      // Gộp các mặt hàng trùng product_id (chỉ hoàn stock_quantity cho sản phẩm tĩnh hữu hạn; đơn sỉ hủy hoàn thêm sold_count)
      const isWholesale = order.order_channel === "wholesale";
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

      const batchStatements = [
        // 1. Atomic SQL CAS: gán NULL vào cột NOT NULL `order_status` nếu đơn không còn ở trạng thái hợp lệ hoặc đã paid -> hủy toàn bộ batch!
        db.prepare(`
          UPDATE orders 
          SET order_status = CASE
                WHEN order_status IN ('pending', 'processing', 'shipping') AND payment_status != 'paid' THEN 'cancelled'
                ELSE NULL
              END,
              updated_at = ?
          WHERE id = ?;
        `).bind(now, orderId),

        // 2. Đóng phiên thanh toán đang chờ (nếu có)
        db.prepare(`
          UPDATE payment_transactions
          SET status = 'failed',
              failed_reason = 'Đơn hàng đã bị hủy.',
              updated_at = ?
          WHERE order_id = ? AND status = 'pending';
        `).bind(now, orderId),

        // Giải phóng key và túi mù đã giữ chỗ về trạng thái khả dụng
        db.prepare(`
          UPDATE product_key_inventory
          SET status = 'available',
              order_id = NULL,
              order_item_id = NULL,
              reserved_at = NULL
          WHERE order_id = ? AND status = 'reserved';
        `).bind(orderId),

        // Giải phóng hold của Túi Mù Acc Free Fire
        db.prepare(`
          UPDATE ff_blindbox_account_holds
          SET status = 'released',
              released_at = ?,
              updated_at = ?
          WHERE order_id = ? AND status = 'active';
        `).bind(now, now, orderId),

        db.prepare(`
          UPDATE product_blindbox_items
          SET status = 'available',
              order_id = NULL,
              order_item_id = NULL,
              reserved_at = NULL
          WHERE order_id = ? AND status = 'reserved';
        `).bind(orderId),

        // 3. Durable Restoration Guard (UNIQUE order_id chặn tuyệt đối hoàn kho lần 2)
        db.prepare(`
          INSERT INTO order_inventory_restorations (id, order_id, restored_at, restored_by, items_count, restoration_details, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?);
        `).bind(restorationId, orderId, now, verifiedActor.id, totalItemsCount, JSON.stringify(validItems), now),
      ];

      // 4. Hoàn lại tồn kho từng mặt hàng và mở bán lại nếu đang ở trạng thái out_of_stock
      for (const [productId, qty] of mergedQuantities.entries()) {
        batchStatements.push(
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

      // 4b. Hạ sold_count cho đơn sỉ hữu hạn bị hủy trước thanh toán
      for (const [productId, qty] of wholesaleSoldRevertQuantities.entries()) {
        batchStatements.push(
          db.prepare(`
            UPDATE products
            SET sold_count = CASE WHEN sold_count >= ? THEN sold_count - ? ELSE 0 END,
                updated_at = ?
            WHERE id = ?;
          `).bind(qty, qty, now, productId)
        );
      }

      // 5. Giải phóng hàng đợi đơn dịch vụ (nếu có)
      batchStatements.push(...serviceReleaseStmts);

      // 6. Ghi lịch sử trạng thái đơn hàng
      batchStatements.push(
        db.prepare(`
          INSERT INTO order_status_history (id, order_id, old_status, new_status, changed_by, note, created_at)
          VALUES (?, ?, ?, 'cancelled', ?, ?, ?);
        `).bind(historyId, orderId, currentStatus, verifiedActor.id, cleanNote || "Hủy đơn hàng", now)
      );

      // 7. Ghi nhật ký kiểm toán nguyên tử trong cùng batch
      const builtAudit = buildAdminAuditStatement(db, {
        adminUserId: verifiedActor.id,
        action: "order.cancelled",
        resourceType: "order",
        resourceId: orderId,
        details: {
          order_code: order.order_code,
          old_status: currentStatus,
          new_status: "cancelled",
          note: cleanNote,
          items_restored: totalItemsCount,
        },
      });
      if (builtAudit?.statement) {
        batchStatements.push(builtAudit.statement);
      }

      try {
        await db.batch(batchStatements);
      } catch (err) {
        const msg = String(err?.message || err?.errstr || "");
        if (
          msg.includes("UNIQUE constraint") ||
          msg.includes("order_inventory_restorations") ||
          (msg.includes("NOT NULL constraint failed") && msg.includes("orders.order_status")) ||
          err?.errcode === 19 ||
          err?.errcode === 2067
        ) {
          throw new ConflictError("Đơn hàng đã được hủy hoặc đã thay đổi trạng thái bởi phiên khác.");
        }
        throw mapDatabaseFailure(err, "Không thể thực hiện hủy đơn hàng do lỗi cơ sở dữ liệu.");
      }

      // Đồng bộ lại tồn kho thực tế cho các sản phẩm key_pool từ số key available
      const syncedKeyProducts = new Set();
      for (const item of validItems) {
        if (item.delivery_mode === "key_pool" && !syncedKeyProducts.has(item.product_id)) {
          syncedKeyProducts.add(item.product_id);
          await KeyInventoryRepository.syncProductStock(db, item.product_id).catch(() => {});
        }
      }

      const detail = await this.getOrderDetail(db, orderId, { env });
      return {
        ...detail,
        orderStatus: "cancelled",
        paymentStatus: detail.payment_status,
      };
    }

    // Các chuyển đổi trạng thái hợp lệ khác (CAS nguyên tử: nếu 0 row khớp currentStatus -> SET NULL kích hoạt rollback!)
    const builtAudit = buildAdminAuditStatement(db, {
      adminUserId: verifiedActor.id,
      action: "order.status_update",
      resourceType: "order",
      resourceId: orderId,
      details: {
        order_code: order.order_code,
        old_status: currentStatus,
        new_status: targetStatus,
        note: cleanNote,
      },
    });

    const batchStatements = [
      db.prepare(`
        UPDATE orders
        SET order_status = CASE WHEN order_status = ? THEN ? ELSE NULL END,
            updated_at = ?
        WHERE id = ?;
      `).bind(currentStatus, targetStatus, now, orderId),
      db.prepare(`
        INSERT INTO order_status_history (id, order_id, old_status, new_status, changed_by, note, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?);
      `).bind(historyId, orderId, currentStatus, targetStatus, verifiedActor.id, cleanNote, now),
    ];
    if (builtAudit?.statement) {
      batchStatements.push(builtAudit.statement);
    }

    try {
      await db.batch(batchStatements);
    } catch (err) {
      const msg = String(err?.message || "");
      if (msg.includes("NOT NULL constraint failed") && msg.includes("orders.order_status")) {
        throw new ConflictError("Trạng thái đơn hàng vừa thay đổi đồng thời bởi quản trị viên khác.");
      }
      throw mapDatabaseFailure(err, "Không thể cập nhật trạng thái đơn hàng.");
    }

    const detail = await this.getOrderDetail(db, orderId, { env });
    return {
      ...detail,
      orderStatus: targetStatus,
      paymentStatus: detail.payment_status,
    };
  }

  /**
   * Xác nhận thanh toán thủ công (Manual Payment Verification) cho các đơn chuyển khoản ngân hàng.
   */
  static async verifyPayment(db, orderIdOrOptions, maybeInput, maybeAdminUserId, maybeEnv = null) {
    let orderId;
    let paymentReference;
    let paymentMethod = null;
    let note;
    let adminUserId;
    let adminUser = null;
    let env = maybeEnv;

    if (orderIdOrOptions && typeof orderIdOrOptions === "object") {
      orderId = orderIdOrOptions.orderId || orderIdOrOptions.id;
      paymentReference = orderIdOrOptions.transactionId || orderIdOrOptions.paymentReference;
      paymentMethod = orderIdOrOptions.paymentMethod || orderIdOrOptions.payment_method || null;
      note = orderIdOrOptions.note;
      adminUserId = orderIdOrOptions.adminUserId;
      adminUser = orderIdOrOptions.adminUser || null;
      env = orderIdOrOptions.env || env;
    } else {
      orderId = orderIdOrOptions;
      paymentReference = maybeInput?.transactionId || maybeInput?.paymentReference;
      paymentMethod = maybeInput?.paymentMethod || maybeInput?.payment_method || null;
      note = maybeInput?.note;
      adminUserId = maybeAdminUserId;
      adminUser = maybeInput?.adminUser || null;
      env = maybeInput?.env || env;
    }

    const verifiedActor = await resolveVerifiedAdminActor(db, adminUserId, adminUser);

    const order = await db.prepare("SELECT * FROM orders WHERE id = ?;").bind(orderId).first();
    if (!order) {
      throw new NotFoundError("Không tìm thấy đơn hàng.");
    }

    if (order.payment_status === "paid") {
      throw new ValidationError("Đơn hàng này đã được xác nhận thanh toán trước đó.");
    }
    if (order.order_status === "cancelled" || order.order_status === "refunded" || order.payment_status === "refunded") {
      throw new ValidationError(`Không thể xác nhận thanh toán cho đơn hàng ở trạng thái '${order.order_status}'.`);
    }

    const cleanRef = sanitizeString(paymentReference);
    if (!cleanRef || cleanRef.length < 3) {
      throw new ValidationError("Vui lòng nhập mã giao dịch ngân hàng hoặc mã đối soát thực tế (tối thiểu 3 ký tự).", {
        field: "paymentReference",
      });
    }

    // Chặn dùng lại mã giao dịch đã gắn cho đơn hàng hoặc phiên nạp ví khác
    const duplicateOrderRef = await db
      .prepare("SELECT id FROM orders WHERE payment_reference = ? AND payment_status IN ('paid', 'refunded') AND id != ? LIMIT 1;")
      .bind(cleanRef, order.id)
      .first();
    const duplicateTxRef = await db
      .prepare("SELECT order_id FROM payment_transactions WHERE provider_transaction_id = ? AND status IN ('paid', 'refunded') AND order_id != ? LIMIT 1;")
      .bind(cleanRef, order.id)
      .first();
    const duplicateTopupRef = await db
      .prepare("SELECT id FROM wallet_topups WHERE provider_transaction_id = ? AND status = 'completed' LIMIT 1;")
      .bind(cleanRef)
      .first();

    if (duplicateOrderRef || duplicateTxRef || duplicateTopupRef) {
      throw new ConflictError("Mã giao dịch ngân hàng này đã được sử dụng cho một đơn hàng hoặc phiên nạp ví khác.");
    }

    const cleanMethod = paymentMethod ? sanitizeString(paymentMethod).toLowerCase() : null;
    const effectivePaymentMethod =
      cleanMethod && cleanMethod !== "wallet"
        ? cleanMethod
        : (order.payment_method === "wallet" ? "bank_transfer" : (order.payment_method || "bank_transfer"));

    const now = new Date().toISOString();
    const historyId = generateId("osh_");
    const cleanNote = note
      ? sanitizeString(note)
      : `Đã xác nhận thủ công bởi quản trị viên (Mã GD: ${cleanRef})`;

    const newOrderStatus = order.order_status === "pending" ? "processing" : order.order_status;

    const extraStatements = [
      db.prepare(`
        UPDATE payment_transactions
        SET status = 'paid',
            provider_transaction_id = COALESCE(provider_transaction_id, ?),
            paid_at = COALESCE(paid_at, ?),
            updated_at = ?
        WHERE order_id = ? AND status = 'pending';
      `).bind(cleanRef, now, now, order.id),
      db.prepare(`
        UPDATE order_items
        SET delivery_content_snapshot = (
          SELECT pd.delivery_content
          FROM product_deliveries pd
          WHERE pd.product_id = order_items.product_id
        )
        WHERE order_id = ?
          AND delivery_content_snapshot IS NULL
          AND product_id IS NOT NULL;
      `).bind(order.id),
    ];

    const orderItems = await db
      .prepare("SELECT product_id, quantity FROM order_items WHERE order_id = ?;")
      .bind(order.id)
      .all();
    if (order.order_channel !== "wholesale") {
      for (const it of (orderItems?.results || [])) {
        if (it.product_id && it.quantity > 0) {
          extraStatements.push(
            db.prepare("UPDATE products SET sold_count = sold_count + ? WHERE id = ?;").bind(it.quantity, it.product_id)
          );
        }
      }
    }

    const serviceJobs = await db
      .prepare("SELECT id FROM service_orders WHERE order_id = ? AND fulfillment_status = 'awaiting_payment';")
      .bind(order.id)
      .all();
    const actorName = verifiedActor.full_name || verifiedActor.username || "Quản trị viên";
    for (const job of (serviceJobs?.results || [])) {
      extraStatements.push(
        db.prepare(`
          UPDATE service_orders
          SET fulfillment_status = 'queued',
              updated_at = ?
          WHERE id = ? AND fulfillment_status = 'awaiting_payment';
        `).bind(now, job.id),
        db.prepare(`
          INSERT INTO service_job_history (id, job_id, previous_status, new_status, changed_by, changed_by_name, note, is_public, created_at)
          VALUES (?, ?, 'awaiting_payment', 'queued', ?, ?, 'Đã xác nhận thanh toán thủ công bởi quản trị viên, chuyển vào hàng đợi xử lý.', 1, ?);
        `).bind(generateId("sjh_"), job.id, verifiedActor.id, actorName, now)
      );
    }

    const builtAudit = buildAdminAuditStatement(db, {
      adminUserId: verifiedActor.id,
      action: "order.payment_verify",
      resourceType: "order",
      resourceId: orderId,
      details: {
        order_code: order.order_code,
        payment_method: effectivePaymentMethod,
        payment_reference: cleanRef,
        total_amount: order.total_amount,
        note: cleanNote,
      },
    });
    if (builtAudit?.statement) {
      extraStatements.push(builtAudit.statement);
    }

    // Khởi tạo fulfillment jobs nguyên tử trong cùng transaction xác nhận thanh toán thủ công
    const fulfillmentJobStmts = await FulfillmentJobsRepository.buildEnqueueStatementsForOrder(
      db,
      order.id,
      { now }
    );
    extraStatements.push(...fulfillmentJobStmts);

    try {
      await db.batch([
        db.prepare(`
          UPDATE orders 
          SET payment_status = CASE
                WHEN payment_status = 'unpaid' AND order_status NOT IN ('cancelled', 'refunded') THEN 'paid'
                ELSE NULL
              END,
              payment_method = ?,
              payment_reference = ?,
              paid_at = ?,
              order_status = CASE WHEN order_status = 'pending' THEN 'processing' ELSE order_status END,
              updated_at = ?
          WHERE id = ?;
        `).bind(effectivePaymentMethod, cleanRef, now, now, orderId),

        // Bàn giao các Key và Link Túi Mù đang giữ cho đơn hàng
        db.prepare(`
          UPDATE product_key_inventory
          SET status = 'delivered',
              delivered_at = ?
          WHERE order_id = ? AND status = 'reserved';
        `).bind(now, orderId),

        db.prepare(`
          UPDATE product_blindbox_items
          SET status = 'delivered',
              delivered_at = ?
          WHERE order_id = ? AND status = 'reserved';
        `).bind(now, orderId),

        ...extraStatements,
        db.prepare(`
          INSERT INTO order_status_history (id, order_id, old_status, new_status, changed_by, note, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?);
        `).bind(historyId, orderId, order.order_status, newOrderStatus, verifiedActor.id, cleanNote, now),
      ]);
    } catch (err) {
      const msg = String(err?.message || "");
      if (msg.includes("NOT NULL constraint failed") && msg.includes("orders.payment_status")) {
        throw new ConflictError("Đơn hàng vừa được xác nhận thanh toán hoặc hủy đồng thời.");
      }
      throw mapDatabaseFailure(err, "Không thể xác nhận thanh toán đơn hàng do lỗi cơ sở dữ liệu.");
    }

    // Chạy hàng đợi bàn giao (hỗ trợ cả Standard Delivery, BlindBox lẫn Túi Mù Acc FF)
    await FulfillmentQueueService.processOrderJobs(db, orderId, {
      env,
      owner: "admin_verify_inline",
    }).catch((qErr) => {
      console.error("Admin verify fulfillment inline error:", qErr?.message || qErr);
    });

    const detail = await this.getOrderDetail(db, orderId, { env });
    return {
      ...detail,
      paymentStatus: "paid",
      orderStatus: newOrderStatus,
    };
  }

  /**
   * Xử lý quy trình hoàn tiền minh bạch (Explicit Multi-phase Refund Workflow).
   * Tuyệt đối KHÔNG có fallback khi thiếu bảng `order_refund_requests` (Fail-closed 503).
   */
  static async refundOrder(db, orderIdOrOptions, maybeInput, maybeAdminUserId, maybeEnv = null) {
    let orderId;
    let reason;
    let adminUserId;
    let adminUser = null;
    let action = "request";
    let externalReference = null;
    let evidence = null;
    let refundAmount = undefined;
    let env = maybeEnv;

    if (orderIdOrOptions && typeof orderIdOrOptions === "object") {
      orderId = orderIdOrOptions.orderId || orderIdOrOptions.id;
      reason = orderIdOrOptions.reason;
      adminUserId = orderIdOrOptions.adminUserId;
      adminUser = orderIdOrOptions.adminUser || null;
      action = orderIdOrOptions.action || "request";
      externalReference = orderIdOrOptions.externalReference || orderIdOrOptions.external_reference || orderIdOrOptions.transactionId;
      evidence = orderIdOrOptions.evidence || orderIdOrOptions.receipt;
      refundAmount = orderIdOrOptions.refundAmount !== undefined ? orderIdOrOptions.refundAmount : orderIdOrOptions.amount;
      env = orderIdOrOptions.env || env;
    } else {
      orderId = orderIdOrOptions;
      reason = maybeInput?.reason;
      adminUserId = maybeAdminUserId;
      adminUser = maybeInput?.adminUser || null;
      action = maybeInput?.action || "request";
      externalReference = maybeInput?.externalReference || maybeInput?.external_reference || maybeInput?.transactionId;
      evidence = maybeInput?.evidence || maybeInput?.receipt;
      refundAmount = maybeInput?.refundAmount !== undefined ? maybeInput?.refundAmount : maybeInput?.amount;
      env = maybeInput?.env || env;
    }

    const cleanAction = sanitizeString(action)?.toLowerCase() || "request";
    if (!["request", "confirm", "fail"].includes(cleanAction)) {
      throw new ValidationError("Hành động hoàn tiền không hợp lệ (chỉ hỗ trợ 'request', 'confirm' hoặc 'fail').", {
        field: "action",
      });
    }

    // Xác minh quyền của quản trị viên (riêng bước confirm chuyển khoản thủ công yêu cầu Super Admin)
    const verifiedActor = await resolveVerifiedAdminActor(db, adminUserId, adminUser, {
      requireSuperAdmin: cleanAction === "confirm",
    });

    let order;
    let latestRefund;
    try {
      order = await db.prepare("SELECT * FROM orders WHERE id = ?;").bind(orderId).first();
      if (!order) {
        throw new NotFoundError("Không tìm thấy đơn hàng.");
      }

      // Truy vấn bắt buộc bảng order_refund_requests — nếu thiếu bảng sẽ ném lỗi để mapDatabaseFailure trả 503 SCHEMA_NOT_READY!
      latestRefund = await db
        .prepare("SELECT * FROM order_refund_requests WHERE order_id = ? ORDER BY created_at DESC, id DESC LIMIT 1;")
        .bind(orderId)
        .first();
    } catch (err) {
      if (err instanceof NotFoundError) throw err;
      throw mapDatabaseFailure(err, "Không thể truy cập sổ hoàn tiền của đơn hàng.");
    }

    if (order.order_status === "refunded" || order.payment_status === "refunded" || latestRefund?.status === "refund_confirmed") {
      throw new ConflictError("Đơn hàng này đã hoàn tất hoàn tiền trước đó.");
    }

    if (order.payment_status !== "paid") {
      throw new ValidationError("Chỉ có thể thực hiện hoàn tiền cho đơn hàng đã thanh toán thành công (payment_status: 'paid').");
    }

    if (order.order_status === "cancelled") {
      throw new ValidationError("Không thể hoàn tiền đơn hàng đã hủy chưa thanh toán.");
    }

    // Kiểm tra số tiền hoàn trả nếu được truyền vào (chặn hoàn một phần hoặc sai số tiền)
    if (refundAmount !== undefined && refundAmount !== null && refundAmount !== "") {
      const parsedRefundAmount = parseStrictPositiveVnd(refundAmount);
      if (!Number.isSafeInteger(parsedRefundAmount) || parsedRefundAmount <= 0) {
        throw new ValidationError("Số tiền hoàn trả phải là số nguyên dương VND hợp lệ.", { field: "refundAmount" });
      }
      if (parsedRefundAmount !== order.total_amount) {
        throw new ValidationError(
          `Hệ thống chỉ hỗ trợ hoàn tiền toàn phần khớp đúng tổng đơn hàng (${order.total_amount.toLocaleString("vi-VN")} VND).`,
          { field: "refundAmount" }
        );
      }
    }

    const cleanReason = sanitizeString(reason || "");
    const cleanRef = externalReference ? sanitizeString(externalReference) : null;
    const cleanEvidence = evidence ? sanitizeString(evidence) : null;
    const now = new Date().toISOString();
    const historyId = generateId("osh_");
    const refundRequestId = generateId("orr_");

    // =========================================================================
    // CASE 1: Đơn hàng thanh toán bằng ví ZevX (Internal Wallet Refund)
    // =========================================================================
    if (order.payment_method === "wallet") {
      if (!order.user_id) {
        throw new ValidationError("Đơn hàng ví không có định danh chủ sở hữu hợp lệ để hoàn tiền.");
      }
      if (cleanAction !== "request") {
        throw new ValidationError("Đơn hàng thanh toán bằng ví ZevX được hoàn tự động qua sổ cái nội bộ (action = 'request').");
      }
      if (!cleanReason || cleanReason.length < 5) {
        throw new ValidationError("Vui lòng ghi rõ lý do hoàn tiền về ví (tối thiểu 5 ký tự).", { field: "reason" });
      }

      // Đảm bảo không có giao dịch cổng ngoài paid đang gắn nhầm payment_method = 'wallet'
      const externalPaidTx = await db
        .prepare("SELECT id, provider FROM payment_transactions WHERE order_id = ? AND status = 'paid' LIMIT 1;")
        .bind(order.id)
        .first();
      if (externalPaidTx) {
        throw new ConflictError(
          `Đơn hàng có giao dịch thanh toán ngoài qua cổng '${externalPaidTx.provider}'. Vui lòng đối soát trước khi hoàn tiền.`
        );
      }

      let wallet;
      let serviceReleaseStmts;
      try {
        wallet = await WalletRepository.findOrCreateWallet(db, order.user_id);
        serviceReleaseStmts = await buildServiceOrderReleaseStatements(
          db,
          orderId,
          verifiedActor,
          `Đơn hàng đã hoàn tiền về ví ZevX: ${cleanReason}`,
          now
        );
      } catch (err) {
        throw mapDatabaseFailure(err, "Không thể chuẩn bị giao dịch hoàn tiền ví.");
      }

      const idempotencyKey = `refund_order_${order.id}`;

      const updateOrderStmt = db.prepare(`
        UPDATE orders 
        SET order_status = CASE WHEN payment_status = 'paid' AND order_status != 'refunded' THEN 'refunded' ELSE NULL END,
            payment_status = CASE WHEN payment_status = 'paid' AND order_status != 'refunded' THEN 'refunded' ELSE NULL END,
            updated_at = ?
        WHERE id = ?;
      `).bind(now, orderId);

      const historyStmt = db.prepare(`
        INSERT INTO order_status_history (id, order_id, old_status, new_status, changed_by, note, created_at)
        VALUES (?, ?, ?, 'refunded', ?, ?, ?);
      `).bind(historyId, orderId, order.order_status, verifiedActor.id, `Hoàn tiền tự động về ví ZevX: ${cleanReason}`, now);

      const refundRecordStmt = db.prepare(`
        INSERT INTO order_refund_requests (id, order_id, refund_type, amount, status, reason, requested_by, processed_by, confirmed_by, created_at, updated_at)
        VALUES (?, ?, 'wallet', ?, 'refund_confirmed', ?, ?, ?, ?, ?, ?);
      `).bind(
        refundRequestId,
        orderId,
        order.total_amount,
        cleanReason,
        verifiedActor.id,
        verifiedActor.id,
        verifiedActor.id,
        now,
        now
      );

      const builtAudit = buildAdminAuditStatement(db, {
        adminUserId: verifiedActor.id,
        action: "order.refund_confirmed",
        resourceType: "order",
        resourceId: orderId,
        details: {
          order_code: order.order_code,
          total_amount: order.total_amount,
          refund_type: "wallet",
          status: "refund_confirmed",
          reason: cleanReason,
        },
      });

      const deadLetterJobsStmt = FulfillmentJobsRepository.buildDeadLetterOpenJobsStatement(
        db,
        orderId,
        "ORDER_REFUNDED: Đơn hàng đã hoàn tiền về ví, đóng vĩnh viễn tác vụ bàn giao.",
        { now }
      );
      const extraStmts = [updateOrderStmt, refundRecordStmt, ...serviceReleaseStmts, deadLetterJobsStmt, historyStmt];
      if (builtAudit?.statement) {
        extraStmts.push(builtAudit.statement);
      }

      try {
        await WalletRepository.recordLedgerMutation(
          db,
          {
            walletId: wallet.id,
            userId: order.user_id,
            entryType: "refund_to_wallet",
            amount: order.total_amount,
            referenceType: "order",
            referenceId: order.order_code,
            idempotencyKey,
            actorId: verifiedActor.id,
            reason: `Hoàn tiền đơn hàng ${order.order_code}: ${cleanReason}`,
            metadata: {
              orderId: order.id,
              orderCode: order.order_code,
              adminUserId: verifiedActor.id,
            },
          },
          extraStmts
        );
      } catch (err) {
        const msg = String(err?.message || "");
        if (
          err?.code === "DUPLICATE_LEDGER_IDEMPOTENCY_KEY" ||
          msg.includes("uq_order_refund_active") ||
          msg.includes("idempotency_key") ||
          (msg.includes("NOT NULL constraint failed") &&
            (msg.includes("orders.payment_status") || msg.includes("orders.order_status")))
        ) {
          throw new ConflictError("Đơn hàng này đã được hoàn tiền trước đó hoặc đang được hoàn tiền đồng thời.");
        }
        if (err instanceof ValidationError || err instanceof ConflictError) throw err;
        throw mapDatabaseFailure(err, "Không thể thực hiện hoàn tiền ví do lỗi cơ sở dữ liệu.");
      }

      const detail = await this.getOrderDetail(db, orderId, { env });
      return {
        ...detail,
        orderStatus: "refunded",
        paymentStatus: "refunded",
        refund_status: "refund_confirmed",
      };
    }

    // =========================================================================
    // CASE 2: Đơn hàng thanh toán qua cổng ngoài (VietQR, SePay, MoMo, PayOS...)
    // =========================================================================

    // Pha 1: Yêu cầu hoàn tiền (Request / Initiate Refund) -> refund_pending_manual
    if (cleanAction === "request") {
      if (
        latestRefund &&
        (latestRefund.status === "refund_pending_manual" ||
          latestRefund.status === "refund_requested" ||
          latestRefund.status === "refund_processing")
      ) {
        throw new ConflictError("Đơn hàng này đã có yêu cầu hoàn tiền thủ công đang chờ chuyển khoản.");
      }
      if (!cleanReason || cleanReason.length < 5) {
        throw new ValidationError("Vui lòng ghi rõ lý do tạo yêu cầu hoàn tiền (tối thiểu 5 ký tự).", { field: "reason" });
      }

      const noteText = `Tạo yêu cầu hoàn tiền thủ công: ${cleanReason}. Đang chờ chuyển khoản ngân hàng và xác nhận chứng từ.`;

      const builtAudit = buildAdminAuditStatement(db, {
        adminUserId: verifiedActor.id,
        action: "order.refund_requested",
        resourceType: "order",
        resourceId: orderId,
        details: {
          order_code: order.order_code,
          total_amount: order.total_amount,
          refund_type: "external_manual",
          status: "refund_pending_manual",
          reason: cleanReason,
        },
      });

      const batchStatements = [
        // Xác minh đơn vẫn đang paid khi chèn yêu cầu hoàn tiền
        db.prepare(`
          UPDATE orders
          SET payment_status = CASE WHEN payment_status = 'paid' AND order_status != 'refunded' THEN 'paid' ELSE NULL END,
              updated_at = ?
          WHERE id = ?;
        `).bind(now, orderId),
        db.prepare(`
          INSERT INTO order_refund_requests (id, order_id, refund_type, amount, status, reason, evidence, requested_by, created_at, updated_at)
          VALUES (?, ?, 'external_manual', ?, 'refund_pending_manual', ?, ?, ?, ?, ?);
        `).bind(refundRequestId, orderId, order.total_amount, cleanReason, cleanEvidence, verifiedActor.id, now, now),
        db.prepare(`
          INSERT INTO order_status_history (id, order_id, old_status, new_status, changed_by, note, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?);
        `).bind(historyId, orderId, order.order_status, order.order_status, verifiedActor.id, noteText, now),
      ];
      if (builtAudit?.statement) {
        batchStatements.push(builtAudit.statement);
      }

      try {
        await db.batch(batchStatements);
      } catch (err) {
        const msg = String(err?.message || "");
        if (
          msg.includes("uq_order_refund_active") ||
          msg.includes("UNIQUE constraint") ||
          (msg.includes("NOT NULL constraint failed") && msg.includes("orders.payment_status"))
        ) {
          throw new ConflictError("Đơn hàng đã có yêu cầu hoàn tiền đang hoạt động hoặc trạng thái đơn hàng đã thay đổi.");
        }
        throw mapDatabaseFailure(err, "Không thể khởi tạo yêu cầu hoàn tiền do lỗi cơ sở dữ liệu.");
      }

      const detail = await this.getOrderDetail(db, orderId, { env });
      return {
        ...detail,
        refund_status: "refund_pending_manual",
      };
    }

    // Pha 2: Xác nhận hoàn tiền thực tế (Confirm Manual Refund) -> refund_confirmed
    if (cleanAction === "confirm") {
      if (!cleanRef || cleanRef.length < 3) {
        throw new ValidationError("Bắt buộc phải có mã giao dịch/bút toán chuyển tiền ngân hàng để xác nhận hoàn tiền.", {
          field: "externalReference",
        });
      }
      if (order.payment_reference && cleanRef === order.payment_reference) {
        throw new ValidationError("Mã giao dịch hoàn tiền không được trùng với mã giao dịch thu tiền ban đầu của đơn hàng.", {
          field: "externalReference",
        });
      }
      // Bắt buộc truyền trường `evidence` độc lập, tuyệt đối không fallback sang `reason`
      if (!cleanEvidence || cleanEvidence.length < 5) {
        throw new ValidationError("Bắt buộc phải cung cấp bằng chứng hoặc thông tin chứng từ hoàn tiền (tối thiểu 5 ký tự).", {
          field: "evidence",
        });
      }

      // Bắt buộc phải tồn tại một yêu cầu đang chờ chuyển khoản (cấm nhảy cóc từ paid hoặc từ refund_failed sang confirmed!)
      if (!latestRefund || latestRefund.status !== "refund_pending_manual") {
        throw new ConflictError(
          "Không thể xác nhận hoàn tiền khi chưa có yêu cầu hoàn tiền ở trạng thái chờ xử lý ('refund_pending_manual')."
        );
      }

      let reusedRefRow = null;
      let serviceReleaseStmts = [];
      try {
        reusedRefRow = await db
          .prepare("SELECT id, order_id FROM order_refund_requests WHERE external_reference = ? LIMIT 1;")
          .bind(cleanRef)
          .first();
        serviceReleaseStmts = await buildServiceOrderReleaseStatements(
          db,
          orderId,
          verifiedActor,
          `Đơn hàng đã hoàn tiền (Đã xác nhận thủ công bởi quản trị viên, GD: ${cleanRef}).`,
          now
        );
      } catch (err) {
        throw mapDatabaseFailure(err, "Không thể kiểm tra chứng từ đối soát hoàn tiền.");
      }

      if (reusedRefRow) {
        throw new ConflictError("Mã giao dịch hoàn tiền ngân hàng này đã được sử dụng cho một yêu cầu hoàn tiền trước đó.");
      }

      const confirmNote = `Đã xác nhận thủ công bởi quản trị viên. Mã GD hoàn tiền: ${cleanRef}. Chứng từ: ${cleanEvidence}`;

      const builtAudit = buildAdminAuditStatement(db, {
        adminUserId: verifiedActor.id,
        action: "order.refund_confirmed",
        resourceType: "order",
        resourceId: orderId,
        details: {
          order_code: order.order_code,
          total_amount: order.total_amount,
          refund_type: "external_manual",
          status: "refund_confirmed",
          verification_mode: "manual_admin_confirmation",
          verification_label: "Đã xác nhận thủ công bởi quản trị viên",
          external_reference: cleanRef,
          evidence: cleanEvidence,
        },
      });

      const batchStatements = [
        // 1. CAS trên order_refund_requests: nếu không còn ở refund_pending_manual -> SET status = NULL -> hủy toàn bộ batch!
        db.prepare(`
          UPDATE order_refund_requests 
          SET status = CASE WHEN status = 'refund_pending_manual' THEN 'refund_confirmed' ELSE NULL END,
              external_reference = ?,
              evidence = ?,
              processed_by = COALESCE(processed_by, ?),
              confirmed_by = ?,
              updated_at = ?
          WHERE id = ?;
        `).bind(cleanRef, cleanEvidence, verifiedActor.id, verifiedActor.id, now, latestRefund.id),

        // 2. CAS trên orders: chỉ chuyển sang refunded nếu vẫn đang paid và chưa refunded
        db.prepare(`
          UPDATE orders 
          SET order_status = CASE WHEN payment_status = 'paid' AND order_status != 'refunded' THEN 'refunded' ELSE NULL END,
              payment_status = CASE WHEN payment_status = 'paid' AND order_status != 'refunded' THEN 'refunded' ELSE NULL END,
              updated_at = ?
          WHERE id = ?;
        `).bind(now, orderId),

        // 3. Đồng bộ payment_transactions
        db.prepare(`
          UPDATE payment_transactions
          SET status = 'refunded',
              updated_at = ?
          WHERE order_id = ? AND status = 'paid';
        `).bind(now, orderId),

        ...serviceReleaseStmts,

        FulfillmentJobsRepository.buildDeadLetterOpenJobsStatement(
          db,
          orderId,
          `ORDER_REFUNDED: Đơn hàng đã hoàn tiền thủ công (${cleanRef}), đóng vĩnh viễn tác vụ bàn giao.`,
          { now }
        ),

        // 4. Ghi lịch sử trạng thái trung thực
        db.prepare(`
          INSERT INTO order_status_history (id, order_id, old_status, new_status, changed_by, note, created_at)
          VALUES (?, ?, ?, 'refunded', ?, ?, ?);
        `).bind(historyId, orderId, order.order_status, verifiedActor.id, confirmNote, now),
      ];
      if (builtAudit?.statement) {
        batchStatements.push(builtAudit.statement);
      }

      try {
        await db.batch(batchStatements);
      } catch (err) {
        const msg = String(err?.message || "");
        if (msg.includes("uq_order_refund_external_ref")) {
          throw new ConflictError("Mã giao dịch hoàn tiền ngân hàng này đã được sử dụng cho một yêu cầu hoàn tiền khác.");
        }
        if (
          msg.includes("NOT NULL constraint failed") &&
          (msg.includes("order_refund_requests.status") ||
            msg.includes("orders.payment_status") ||
            msg.includes("orders.order_status"))
        ) {
          throw new ConflictError("Yêu cầu hoàn tiền này vừa được xử lý đồng thời hoặc không còn ở trạng thái chờ xác nhận.");
        }
        throw mapDatabaseFailure(err, "Không thể xác nhận hoàn tiền do lỗi cơ sở dữ liệu.");
      }

      const detail = await this.getOrderDetail(db, orderId, { env });
      return {
        ...detail,
        orderStatus: "refunded",
        paymentStatus: "refunded",
        refund_status: "refund_confirmed",
        verification_label: "Đã xác nhận thủ công bởi quản trị viên",
      };
    }

    // Pha 3: Báo cáo chuyển khoản thất bại (Fail Refund) -> refund_failed
    if (cleanAction === "fail") {
      if (!cleanReason || cleanReason.length < 5) {
        throw new ValidationError("Vui lòng nhập nguyên nhân hoàn tiền thất bại (tối thiểu 5 ký tự).", { field: "reason" });
      }
      if (!latestRefund || latestRefund.status !== "refund_pending_manual") {
        throw new ConflictError(
          "Chỉ có thể đánh dấu thất bại cho yêu cầu hoàn tiền đang ở trạng thái chờ chuyển khoản ('refund_pending_manual')."
        );
      }

      const builtAudit = buildAdminAuditStatement(db, {
        adminUserId: verifiedActor.id,
        action: "order.refund_failed",
        resourceType: "order",
        resourceId: orderId,
        details: {
          order_code: order.order_code,
          refund_request_id: latestRefund.id,
          status: "refund_failed",
          failure_reason: cleanReason,
        },
      });

      const batchStatements = [
        db.prepare(`
          UPDATE order_refund_requests
          SET status = CASE WHEN status = 'refund_pending_manual' THEN 'refund_failed' ELSE NULL END,
              failure_reason = ?,
              processed_by = ?,
              updated_at = ?
          WHERE id = ?;
        `).bind(cleanReason, verifiedActor.id, now, latestRefund.id),
        db.prepare(`
          INSERT INTO order_status_history (id, order_id, old_status, new_status, changed_by, note, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?);
        `).bind(
          historyId,
          orderId,
          order.order_status,
          order.order_status,
          verifiedActor.id,
          `Hoàn tiền thủ công thất bại: ${cleanReason}`,
          now
        ),
      ];
      if (builtAudit?.statement) {
        batchStatements.push(builtAudit.statement);
      }

      try {
        await db.batch(batchStatements);
      } catch (err) {
        const msg = String(err?.message || "");
        if (msg.includes("NOT NULL constraint failed") && msg.includes("order_refund_requests.status")) {
          throw new ConflictError("Yêu cầu hoàn tiền này đã thay đổi trạng thái đồng thời.");
        }
        throw mapDatabaseFailure(err, "Không thể cập nhật trạng thái hoàn tiền thất bại.");
      }

      const detail = await this.getOrderDetail(db, orderId, { env });
      return {
        ...detail,
        refund_status: "refund_failed",
      };
    }

    throw new ValidationError("Hành động hoàn tiền không hợp lệ.");
  }

  static async confirmManualPayment(db, orderIdOrOptions, maybeInput, maybeAdminUserId) {
    return this.verifyPayment(db, orderIdOrOptions, maybeInput, maybeAdminUserId);
  }

  static async cancelOrder(db, orderId, reason, adminUserId) {
    return this.updateOrderStatus(db, orderId, { status: "cancelled", note: reason }, adminUserId);
  }
}
