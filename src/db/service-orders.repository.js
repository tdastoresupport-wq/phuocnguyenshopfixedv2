/**
 * Repository thao tác với bảng service_orders và service_job_history trong Cloudflare D1.
 *
 * Quản lý vòng đời đơn cày thuê/dịch vụ:
 * - Trạng thái thanh toán (Payment Status) và trạng thái dịch vụ (Fulfillment Status) tách biệt độc lập.
 * - Mọi chuyển dịch trạng thái được ghi nhận lịch sử vào `service_job_history`.
 * - Bảo toàn snapshot giá, gói, add-ons và dữ liệu form tại thời điểm đặt.
 */

import { generateId } from "../lib/crypto.js";
import { InventoryCryptoService } from "../services/inventory-crypto.service.js";

export const VALID_FULFILLMENT_STATUSES = [
  "awaiting_payment",
  "queued",
  "assigned",
  "in_progress",
  "waiting_customer",
  "on_hold",
  "completed",
  "cancelled",
];

function safeParseJson(raw, fallback) {
  if (!raw) return fallback;
  if (typeof raw === "object") return raw;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : fallback;
  } catch {
    return fallback;
  }
}

async function hydrateJobRow(row, env = null) {
  if (!row) return null;
  const hydrated = {
    ...row,
    addons_snapshot: safeParseJson(row.addons_snapshot_json, []),
    form_data: await InventoryCryptoService.decryptFormDataJson(row.form_data_json, env),
  };
  delete hydrated.addons_snapshot_json;
  delete hydrated.form_data_json;
  return hydrated;
}

export class ServiceOrdersRepository {
  /**
   * Lọc thông tin nhạy cảm của Service Job trước khi trả về cho người xem.
   */
  static sanitizeJobForViewer(job, { isAuthorized = false, isAdmin = false } = {}) {
    if (!job) return null;
    const clone = { ...job };
    delete clone.addons_snapshot_json;
    delete clone.form_data_json;

    if (isAdmin) {
      return clone;
    }

    const publicHistory = Array.isArray(clone.history)
      ? clone.history.filter((h) => Number(h.is_public) === 1)
      : [];

    if (!isAuthorized) {
      return {
        ...clone,
        customer_name: "Khách hàng",
        customer_email: "Đã ẩn",
        customer_phone: null,
        customer_notes: null,
        form_data: {},
        internal_notes: null,
        completion_proof_url: null,
        assigned_to_user_id: null,
        assigned_to_name: null,
        history: publicHistory,
      };
    }

    // Khách hàng sở hữu đơn hoặc có accessToken hợp lệ: che mật khẩu/OTP/mã dự phòng nhạy cảm
    return {
      ...clone,
      form_data: InventoryCryptoService.maskSensitiveFormFields(clone.form_data),
      internal_notes: null,
      assigned_to_user_id: null,
      history: publicHistory,
    };
  }

  /**
   * Tạo một bản ghi công việc dịch vụ (Service Job) gắn với Order.
   */
  static async createServiceJob(db, {
    id: explicitId = null,
    order_id,
    service_id,
    service_name_snapshot,
    package_id,
    package_name_snapshot,
    package_price_snapshot = 0,
    addons_snapshot = [],
    form_data = {},
    total_price,
    fulfillment_status = "awaiting_payment",
    customer_notes = null,
    env = null,
  }) {
    const id = explicitId || generateId("sjob_");
    const addonsJson = JSON.stringify(addons_snapshot);
    const formDataJson = await InventoryCryptoService.encryptFormDataJson(form_data, env);

    const sql = `
      INSERT INTO service_orders (
        id, order_id, service_id, service_name_snapshot,
        package_id, package_name_snapshot, package_price_snapshot,
        addons_snapshot_json, form_data_json, total_price,
        fulfillment_status, customer_notes,
        created_at, updated_at
      ) VALUES (
        ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?,
        ?, ?,
        datetime('now'), datetime('now')
      )
    `;

    await db.prepare(sql).bind(
      id,
      order_id,
      service_id || null,
      service_name_snapshot,
      package_id || null,
      package_name_snapshot || null,
      package_price_snapshot,
      addonsJson,
      formDataJson,
      total_price,
      fulfillment_status,
      customer_notes
    ).run();

    await this.addHistory(db, {
      job_id: id,
      previous_status: null,
      new_status: fulfillment_status,
      changed_by: null,
      changed_by_name: "Hệ thống (Đặt đơn)",
      note: "Đơn dịch vụ được tạo trên hệ thống.",
      is_public: 1,
    });

    return await this.findById(db, id, env);
  }

  static async findById(db, id, env = null) {
    const sql = `
      SELECT 
        so.*,
        o.order_code,
        o.user_id,
        o.customer_name,
        o.customer_email,
        o.customer_phone,
        o.payment_status,
        o.order_status,
        o.payment_method,
        o.created_at AS order_created_at
      FROM service_orders so
      JOIN orders o ON so.order_id = o.id
      WHERE so.id = ?
    `;
    const jobRow = await db.prepare(sql).bind(id).first();
    if (!jobRow) return null;

    const history = await db.prepare(`
      SELECT * FROM service_job_history 
      WHERE job_id = ? 
      ORDER BY created_at ASC, id ASC
    `).bind(id).all();

    const hydrated = await hydrateJobRow(jobRow, env);
    return {
      ...hydrated,
      history: history?.results || [],
    };
  }

  static async findByOrderId(db, orderId, env = null) {
    const sql = `
      SELECT so.*, o.order_code, o.payment_status, o.order_status
      FROM service_orders so
      JOIN orders o ON so.order_id = o.id
      WHERE so.order_id = ?
      ORDER BY so.created_at ASC
    `;
    const rows = await db.prepare(sql).bind(orderId).all();
    const rawJobs = rows?.results || [];
    const jobs = [];

    for (const raw of rawJobs) {
      const job = await hydrateJobRow(raw, env);
      const history = await db.prepare(`
        SELECT * FROM service_job_history 
        WHERE job_id = ? AND is_public = 1
        ORDER BY created_at ASC, id ASC
      `).bind(job.id).all();
      job.history = history?.results || [];
      jobs.push(job);
    }

    return jobs;
  }

  static async findMany(db, options = {}, env = null) {
    const page = Math.max(1, parseInt(options.page || "1", 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(options.limit || "20", 10) || 20));
    const offset = (page - 1) * limit;

    const whereClauses = [];
    const params = [];

    if (options.fulfillment_status) {
      whereClauses.push("so.fulfillment_status = ?");
      params.push(options.fulfillment_status);
    }

    if (options.payment_status) {
      whereClauses.push("o.payment_status = ?");
      params.push(options.payment_status);
    }

    if (options.service_id) {
      whereClauses.push("so.service_id = ?");
      params.push(options.service_id);
    }

    if (options.assigned_to) {
      whereClauses.push("so.assigned_to_user_id = ?");
      params.push(options.assigned_to);
    }

    if (options.search && typeof options.search === "string" && options.search.trim()) {
      whereClauses.push("(o.order_code LIKE ? OR o.customer_name LIKE ? OR o.customer_email LIKE ? OR so.service_name_snapshot LIKE ?)");
      const term = `%${options.search.trim()}%`;
      params.push(term, term, term, term);
    }

    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";

    const countSql = `
      SELECT COUNT(*) as total 
      FROM service_orders so
      JOIN orders o ON so.order_id = o.id
      ${whereSql}
    `;
    const countRow = await db.prepare(countSql).bind(...params).first();
    const total = countRow ? Number(countRow.total) : 0;

    const querySql = `
      SELECT 
        so.*,
        o.order_code,
        o.customer_name,
        o.customer_email,
        o.customer_phone,
        o.payment_status,
        o.order_status,
        o.payment_method,
        o.created_at AS order_created_at
      FROM service_orders so
      JOIN orders o ON so.order_id = o.id
      ${whereSql}
      ORDER BY so.created_at DESC, so.id DESC
      LIMIT ? OFFSET ?
    `;
    const queryParams = [...params, limit, offset];
    const rows = await db.prepare(querySql).bind(...queryParams).all();

    const resolvedEnv = env || options?.env || null;
    const items = await Promise.all((rows?.results || []).map((j) => hydrateJobRow(j, resolvedEnv)));

    return {
      items,
      total,
      page,
      limit,
      totalPages: total > 0 ? Math.ceil(total / limit) : 0,
    };
  }

  static async updateFulfillmentStatus(db, {
    jobId,
    newStatus,
    changedBy = null,
    changedByName = "Quản trị viên",
    note = "",
    isPublic = 1,
    env = null,
  }) {
    if (!VALID_FULFILLMENT_STATUSES.includes(newStatus)) {
      throw new Error(`Trạng thái dịch vụ không hợp lệ: ${newStatus}`);
    }

    const current = await db
      .prepare("SELECT fulfillment_status, service_id FROM service_orders WHERE id = ?")
      .bind(jobId)
      .first();
    if (!current) {
      throw new Error("Không tìm thấy đơn dịch vụ.");
    }

    const previousStatus = current.fulfillment_status;
    const isMovingToTerminal =
      !["completed", "cancelled"].includes(previousStatus) &&
      ["completed", "cancelled"].includes(newStatus);

    const historyId = generateId("sjh_");
    const statements = [
      db.prepare(`
        UPDATE service_orders
        SET fulfillment_status = CASE WHEN fulfillment_status = ? THEN ? ELSE NULL END,
            updated_at = datetime('now')
        WHERE id = ?
      `).bind(previousStatus, newStatus, jobId),
      db.prepare(`
        INSERT INTO service_job_history (
          id, job_id, previous_status, new_status, changed_by, changed_by_name, note, is_public, created_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?, ?, datetime('now')
        )
      `).bind(
        historyId,
        jobId,
        previousStatus || null,
        newStatus,
        changedBy || null,
        changedByName || null,
        note || null,
        isPublic ? 1 : 0
      ),
    ];

    if (isMovingToTerminal && current.service_id) {
      statements.push(
        db.prepare(`
          UPDATE services
          SET current_queue = CASE WHEN current_queue > 0 THEN current_queue - 1 ELSE 0 END,
              updated_at = datetime('now')
          WHERE id = ?
        `).bind(current.service_id)
      );
    }

    await db.batch(statements);
    return await this.findById(db, jobId, env);
  }

  static async assignJob(db, { jobId, userId, userName, adminUserId, adminUserName = "Quản trị viên", env = null }) {
    const historyId = generateId("sjh_");
    await db.batch([
      db.prepare(`
        UPDATE service_orders
        SET assigned_to_user_id = ?,
            assigned_to_name = ?,
            updated_at = datetime('now')
        WHERE id = ?
      `).bind(userId, userName, jobId),
      db.prepare(`
        INSERT INTO service_job_history (
          id, job_id, previous_status, new_status, changed_by, changed_by_name, note, is_public, created_at
        ) VALUES (
          ?, ?, NULL, 'assigned', ?, ?, ?, 0, datetime('now')
        )
      `).bind(
        historyId,
        jobId,
        adminUserId || null,
        adminUserName,
        userId ? `Phân công thực hiện cho nhân sự: ${userName}` : "Đã gỡ phân công nhân sự."
      ),
    ]);

    return await this.findById(db, jobId, env);
  }

  static async updateNotes(db, { jobId, internalNotes, publicNotes, completionProofUrl, estimatedCompletionTime, env = null }) {
    const fields = [];
    const params = [];

    if (internalNotes !== undefined) {
      fields.push("internal_notes = ?");
      params.push(internalNotes === "" ? null : internalNotes);
    }
    if (publicNotes !== undefined) {
      fields.push("public_notes = ?");
      params.push(publicNotes === "" ? null : publicNotes);
    }
    if (completionProofUrl !== undefined) {
      fields.push("completion_proof_url = ?");
      params.push(completionProofUrl === "" ? null : completionProofUrl);
    }
    if (estimatedCompletionTime !== undefined) {
      fields.push("estimated_completion_time = ?");
      params.push(estimatedCompletionTime === "" ? null : estimatedCompletionTime);
    }

    if (fields.length > 0) {
      fields.push("updated_at = datetime('now')");
      params.push(jobId);
      await db.prepare(`UPDATE service_orders SET ${fields.join(", ")} WHERE id = ?`).bind(...params).run();
    }

    return await this.findById(db, jobId, env);
  }

  static async addHistory(db, { job_id, previous_status, new_status, changed_by, changed_by_name, note, is_public = 1 }) {
    const id = generateId("sjh_");
    const sql = `
      INSERT INTO service_job_history (
        id, job_id, previous_status, new_status, changed_by, changed_by_name, note, is_public, created_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, datetime('now')
      )
    `;
    await db.prepare(sql).bind(
      id, job_id, previous_status || null, new_status, changed_by || null, changed_by_name || null, note || null, is_public ? 1 : 0
    ).run();
    return { id, job_id, previous_status, new_status, note, is_public };
  }

  static async getStats(db) {
    const rows = await db.prepare(`
      SELECT 
        COUNT(*) as total_jobs,
        SUM(CASE WHEN so.fulfillment_status = 'awaiting_payment' THEN 1 ELSE 0 END) as awaiting_payment,
        SUM(CASE WHEN so.fulfillment_status = 'queued' THEN 1 ELSE 0 END) as queued,
        SUM(CASE WHEN so.fulfillment_status = 'assigned' THEN 1 ELSE 0 END) as assigned,
        SUM(CASE WHEN so.fulfillment_status = 'in_progress' THEN 1 ELSE 0 END) as in_progress,
        SUM(CASE WHEN so.fulfillment_status = 'waiting_customer' THEN 1 ELSE 0 END) as waiting_customer,
        SUM(CASE WHEN so.fulfillment_status = 'on_hold' THEN 1 ELSE 0 END) as on_hold,
        SUM(CASE WHEN so.fulfillment_status = 'completed' THEN 1 ELSE 0 END) as completed,
        SUM(CASE WHEN so.fulfillment_status = 'cancelled' THEN 1 ELSE 0 END) as cancelled,
        SUM(CASE WHEN o.payment_status = 'paid' AND o.order_status NOT IN ('cancelled', 'refunded') AND so.fulfillment_status != 'cancelled' THEN so.total_price ELSE 0 END) as paid_revenue
      FROM service_orders so
      JOIN orders o ON so.order_id = o.id
    `).first();

    return {
      total_jobs: Number(rows?.total_jobs || 0),
      awaiting_payment: Number(rows?.awaiting_payment || 0),
      queued: Number(rows?.queued || 0),
      assigned: Number(rows?.assigned || 0),
      in_progress: Number(rows?.in_progress || 0),
      waiting_customer: Number(rows?.waiting_customer || 0),
      on_hold: Number(rows?.on_hold || 0),
      completed: Number(rows?.completed || 0),
      cancelled: Number(rows?.cancelled || 0),
      paid_revenue: Number(rows?.paid_revenue || 0),
    };
  }
}
