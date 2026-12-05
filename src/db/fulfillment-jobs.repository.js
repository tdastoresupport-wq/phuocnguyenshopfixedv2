/**
 * Repository thao tác bảng `order_fulfillment_jobs` trong Cloudflare D1.
 *
 * Bảo đảm:
 * - 100% Prepared Statements (`.prepare().bind(...)`), chống SQL Injection.
 * - Compare-And-Set (CAS) khi claim lease và khi hoàn tất/thất bại để tránh split-brain.
 * - So sánh mốc thời gian qua `julianday(...)` tương thích cả ISO-8601 lẫn SQLite `datetime('now')`.
 * - Không bao giờ trả secrets, token hoặc thông tin tài khoản game trong các truy vấn Admin.
 */

import { generateId } from "../lib/crypto.js";
import { mapDatabaseFailure } from "../lib/errors.js";

export const FULFILLMENT_JOB_TYPES = Object.freeze({
  STANDARD_DELIVERY: "standard_delivery",
  BLINDBOX_REWARD: "blindbox_reward",
  FF_BLINDBOX_DELIVERY: "ff_blindbox_delivery",
  ORDER_FULFILLMENT: "order_fulfillment",
});

export const FULFILLMENT_JOB_STATUSES = Object.freeze([
  "pending",
  "processing",
  "retry",
  "completed",
  "dead",
]);

const DEFAULT_MAX_ATTEMPTS = 5;

export class FulfillmentJobsRepository {
  /**
   * Xác định danh sách `job_type` cần thực thi cho một đơn hàng dựa trên cấu hình sản phẩm.
   *
   * @param {D1Database} db
   * @param {string} orderId
   * @returns {Promise<string[]>}
   */
  static async determineJobTypesForOrder(db, orderId) {
    const rowsRes = await db
      .prepare(
        `SELECT
           oi.id AS order_item_id,
           oi.product_id,
           oi.quantity,
           p.product_type,
           p.delivery_mode,
           p.reward_pool_id,
           (SELECT COUNT(*) FROM product_reward_pools prp WHERE prp.product_id = p.id) AS linked_pools_count,
           COALESCE(fbp.enabled, 0) AS ff_enabled
         FROM order_items oi
         LEFT JOIN products p ON p.id = oi.product_id
         LEFT JOIN ff_blindbox_products fbp ON fbp.product_id = oi.product_id
         WHERE oi.order_id = ?
         ORDER BY oi.created_at ASC, oi.id ASC;`
      )
      .bind(orderId)
      .all();

    const items = rowsRes?.results || [];
    const jobTypes = new Set();

    for (const row of items) {
      if (Number(row.ff_enabled) === 1) {
        jobTypes.add(FULFILLMENT_JOB_TYPES.FF_BLINDBOX_DELIVERY);
        continue;
      }

      const isBlindboxCandidate =
        row.product_type === "blind_box" || row.delivery_mode === "blindbox_pool";
      const hasRewardPool =
        Boolean(row.reward_pool_id) || Number(row.linked_pools_count || 0) > 0;

      if (isBlindboxCandidate && (row.product_type === "blind_box" || hasRewardPool)) {
        jobTypes.add(FULFILLMENT_JOB_TYPES.BLINDBOX_REWARD);
        continue;
      }

      jobTypes.add(FULFILLMENT_JOB_TYPES.STANDARD_DELIVERY);
    }

    if (jobTypes.size === 0) {
      jobTypes.add(FULFILLMENT_JOB_TYPES.STANDARD_DELIVERY);
    }

    return Array.from(jobTypes);
  }

  /**
   * Tạo mảng prepared statements chèn fulfillment jobs để nhúng vào cùng `db.batch()` thanh toán.
   * Job luôn khởi tạo ở trạng thái `'pending'` (`attempts = 0`), tuyệt đối KHÔNG đánh dấu `'completed'`.
   *
   * @param {D1Database} db
   * @param {string} orderId
   * @param {Object} [options]
   * @returns {Promise<Array<any>>}
   */
  static async buildEnqueueStatementsForOrder(
    db,
    orderId,
    {
      now = new Date().toISOString(),
      availableAt = now,
      maxAttempts = DEFAULT_MAX_ATTEMPTS,
      ignoreDuplicates = false,
      jobTypes = null,
    } = {}
  ) {
    const resolvedTypes =
      Array.isArray(jobTypes) && jobTypes.length > 0
        ? Array.from(new Set(jobTypes))
        : await this.determineJobTypesForOrder(db, orderId);

    const safeMaxAttempts = Math.max(1, Number(maxAttempts) || DEFAULT_MAX_ATTEMPTS);
    const insertKeyword = ignoreDuplicates ? "INSERT OR IGNORE" : "INSERT";

    return resolvedTypes.map((jobType) =>
      db
        .prepare(
          `${insertKeyword} INTO order_fulfillment_jobs (
             id, order_id, job_type, status, attempts, max_attempts,
             available_at, lease_owner, lease_expires_at, last_attempt_at,
             last_error, result_summary_json, created_at, updated_at, completed_at
           ) VALUES (?, ?, ?, 'pending', 0, ?, ?, NULL, NULL, NULL, NULL, NULL, ?, ?, NULL);`
        )
        .bind(generateId("ofj_"), orderId, jobType, safeMaxAttempts, availableAt, now, now)
    );
  }

  /**
   * Đảm bảo các job bàn giao cho đơn hàng tồn tại (idempotent via INSERT OR IGNORE).
   */
  static async ensureJobsForOrder(db, orderId, options = {}) {
    const statements = await this.buildEnqueueStatementsForOrder(db, orderId, {
      ...options,
      ignoreDuplicates: true,
    });
    if (statements.length > 0) {
      await db.batch(statements);
    }
    return this.listByOrderId(db, orderId);
  }

  /**
   * Tạo prepared statement đóng vĩnh viễn (`dead`) các job chưa hoàn thành khi đơn hàng bị hủy hoặc hoàn tiền.
   */
  static buildDeadLetterOpenJobsStatement(
    db,
    orderId,
    reason,
    { now = new Date().toISOString() } = {}
  ) {
    const cleanReason = String(reason || "ORDER_TERMINATED: Đơn hàng đã hủy hoặc hoàn tiền.")
      .slice(0, 300);
    return db
      .prepare(
        `UPDATE order_fulfillment_jobs
         SET status = 'dead',
             lease_owner = NULL,
             lease_expires_at = NULL,
             last_error = ?,
             updated_at = ?
         WHERE order_id = ?
           AND status IN ('pending', 'retry', 'processing');`
      )
      .bind(cleanReason, now, orderId);
  }

  /**
   * Đóng vĩnh viễn các job chưa hoàn tất của đơn hàng đã hủy/hoàn tiền.
   */
  static async deadLetterOpenJobsForOrder(db, orderId, reason, options = {}) {
    const res = await this.buildDeadLetterOpenJobsStatement(db, orderId, reason, options).run();
    return Number(res?.meta?.changes || 0);
  }

  /**
   * Lấy toàn bộ jobs của một đơn hàng (projection an toàn).
   */
  static async listByOrderId(db, orderId) {
    const res = await db
      .prepare(
        `SELECT id, order_id, job_type, status, attempts, max_attempts,
                available_at, lease_owner, lease_expires_at, last_attempt_at,
                last_error, result_summary_json, created_at, updated_at, completed_at
         FROM order_fulfillment_jobs
         WHERE order_id = ?
         ORDER BY created_at ASC, id ASC;`
      )
      .bind(orderId)
      .all();
    return res?.results || [];
  }

  /**
   * Lấy một job theo ID (projection an toàn).
   */
  static async findById(db, jobId) {
    return await db
      .prepare(
        `SELECT j.id, j.order_id, j.job_type, j.status, j.attempts, j.max_attempts,
                j.available_at, j.lease_owner, j.lease_expires_at, j.last_attempt_at,
                j.last_error, j.result_summary_json, j.created_at, j.updated_at, j.completed_at,
                o.order_code, o.payment_status, o.order_status, o.payment_method, o.total_amount, o.paid_at
         FROM order_fulfillment_jobs j
         LEFT JOIN orders o ON o.id = j.order_id
         WHERE j.id = ?;`
      )
      .bind(jobId)
      .first();
  }

  /**
   * Chuyển các job `'processing'` đã hết hạn lease VÀ đã hết `max_attempts` sang `'dead'` theo CAS.
   */
  static async deadLetterExpiredMaxAttemptJobs(db, { now = new Date().toISOString() } = {}) {
    const res = await db
      .prepare(
        `UPDATE order_fulfillment_jobs
         SET status = 'dead',
             lease_owner = NULL,
             lease_expires_at = NULL,
             last_error = CASE
               WHEN last_error IS NOT NULL AND last_error != '' THEN last_error
               ELSE 'LEASE_TIMEOUT: Đạt giới hạn số lần thử sau khi worker xử lý bị gián đoạn.'
             END,
             updated_at = ?
         WHERE status = 'processing'
           AND attempts >= max_attempts
           AND lease_expires_at IS NOT NULL
           AND julianday(lease_expires_at) <= julianday(?);`
      )
      .bind(now, now)
      .run();
    return Number(res?.meta?.changes || 0);
  }

  /**
   * Tìm danh sách ID job đến hạn (bao gồm `pending`/`retry` đến giờ chạy và `processing` hết lease).
   */
  static async findDueCandidateIds(
    db,
    { now = new Date().toISOString(), orderId = null, jobTypes = null, limit = 25 } = {}
  ) {
    const safeLimit = Math.min(100, Math.max(1, Number(limit) || 25));
    const where = [
      `attempts < max_attempts`,
      `(
        (status IN ('pending', 'retry') AND julianday(available_at) <= julianday(?))
        OR
        (status = 'processing' AND lease_expires_at IS NOT NULL AND julianday(lease_expires_at) <= julianday(?))
      )`,
    ];
    const params = [now, now];

    if (orderId) {
      where.push("order_id = ?");
      params.push(orderId);
    }

    if (Array.isArray(jobTypes) && jobTypes.length > 0) {
      const cleanTypes = jobTypes.filter(Boolean);
      if (cleanTypes.length > 0) {
        where.push(`job_type IN (${cleanTypes.map(() => "?").join(", ")})`);
        params.push(...cleanTypes);
      }
    }

    const sql = `
      SELECT id
      FROM order_fulfillment_jobs
      WHERE ${where.join(" AND ")}
      ORDER BY julianday(available_at) ASC, created_at ASC, id ASC
      LIMIT ?;
    `;
    const res = await db.prepare(sql).bind(...params, safeLimit).all();
    return (res?.results || []).map((r) => r.id);
  }

  /**
   * Claim một job theo Compare-And-Set (CAS) nguyên tử.
   * Chỉ 1 worker có thể giành được quyền sở hữu lease và tăng `attempts`.
   */
  static async claimJobById(
    db,
    jobId,
    { leaseOwner, leaseExpiresAt, now = new Date().toISOString() }
  ) {
    return await db
      .prepare(
        `UPDATE order_fulfillment_jobs
         SET status = 'processing',
             attempts = attempts + 1,
             lease_owner = ?,
             lease_expires_at = ?,
             last_attempt_at = ?,
             updated_at = ?
         WHERE id = ?
           AND attempts < max_attempts
           AND (
             (status IN ('pending', 'retry') AND julianday(available_at) <= julianday(?))
             OR
             (status = 'processing' AND lease_expires_at IS NOT NULL AND julianday(lease_expires_at) <= julianday(?))
           )
         RETURNING *;`
      )
      .bind(leaseOwner, leaseExpiresAt, now, now, jobId, now, now)
      .first();
  }

  /**
   * Đánh dấu job hoàn tất, chỉ thành công nếu caller vẫn đang giữ `lease_owner` hợp lệ.
   */
  static async markCompleted(
    db,
    jobId,
    { leaseOwner, resultSummary = null, now = new Date().toISOString() }
  ) {
    const summaryJson = resultSummary ? JSON.stringify(resultSummary) : null;
    return await db
      .prepare(
        `UPDATE order_fulfillment_jobs
         SET status = 'completed',
             lease_owner = NULL,
             lease_expires_at = NULL,
             last_error = NULL,
             result_summary_json = ?,
             completed_at = ?,
             updated_at = ?
         WHERE id = ?
           AND status = 'processing'
           AND lease_owner = ?
         RETURNING *;`
      )
      .bind(summaryJson, now, now, jobId, leaseOwner)
      .first();
  }

  /**
   * Chuyển job sang `retry` (kèm backoff) hoặc `dead` (hết lượt / lỗi vĩnh viễn), bảo vệ CAS qua `lease_owner`.
   */
  static async markFailed(
    db,
    jobId,
    {
      leaseOwner,
      nextStatus,
      nextAvailableAt,
      sanitizedError,
      now = new Date().toISOString(),
    }
  ) {
    const finalStatus = nextStatus === "dead" ? "dead" : "retry";
    return await db
      .prepare(
        `UPDATE order_fulfillment_jobs
         SET status = ?,
             available_at = ?,
             lease_owner = NULL,
             lease_expires_at = NULL,
             last_error = ?,
             updated_at = ?
         WHERE id = ?
           AND status = 'processing'
           AND lease_owner = ?
         RETURNING *;`
      )
      .bind(finalStatus, nextAvailableAt || now, sanitizedError, now, jobId, leaseOwner)
      .first();
  }

  /**
   * Tìm tối đa `limit` đơn hàng đã thanh toán nhưng chưa có bản ghi nào trong `order_fulfillment_jobs`.
   */
  static async findPaidOrdersMissingJobs(db, { limit = 25 } = {}) {
    const safeLimit = Math.min(100, Math.max(1, Number(limit) || 25));
    const res = await db
      .prepare(
        `SELECT o.id, o.order_code, o.user_id
         FROM orders o
         WHERE o.payment_status = 'paid'
           AND o.order_status NOT IN ('cancelled', 'refunded')
           AND NOT EXISTS (
             SELECT 1 FROM order_fulfillment_jobs j WHERE j.order_id = o.id
           )
         ORDER BY COALESCE(o.paid_at, o.updated_at, o.created_at) DESC, o.id DESC
         LIMIT ?;`
      )
      .bind(safeLimit)
      .all();
    return res?.results || [];
  }

  /**
   * Admin manual retry cho job `dead`, `retry`, `pending` hoặc `processing` đã hết hạn lease.
   */
  static async resetJobForManualRetry(db, jobId, { now = new Date().toISOString() } = {}) {
    return await db
      .prepare(
        `UPDATE order_fulfillment_jobs
         SET status = 'pending',
             available_at = ?,
             lease_owner = NULL,
             lease_expires_at = NULL,
             max_attempts = CASE
               WHEN attempts >= max_attempts THEN attempts + 3
               ELSE max_attempts
             END,
             updated_at = ?
         WHERE id = ?
           AND (
             status IN ('dead', 'retry', 'pending')
             OR (status = 'processing' AND lease_expires_at IS NOT NULL AND julianday(lease_expires_at) <= julianday(?))
           )
         RETURNING *;`
      )
      .bind(now, now, jobId, now)
      .first();
  }

  /**
   * Thống kê tổng quan các trạng thái job phục vụ Admin Observability.
   */
  static async getQueueSummary(db, { now = new Date().toISOString() } = {}) {
    try {
      const [countsRow, missingRow] = await Promise.all([
        db
          .prepare(
            `SELECT
               COUNT(*) AS total,
               COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS pending_count,
               COALESCE(SUM(CASE WHEN status = 'processing' THEN 1 ELSE 0 END), 0) AS processing_count,
               COALESCE(SUM(CASE WHEN status = 'retry' THEN 1 ELSE 0 END), 0) AS retry_count,
               COALESCE(SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END), 0) AS completed_count,
               COALESCE(SUM(CASE WHEN status = 'dead' THEN 1 ELSE 0 END), 0) AS dead_count,
               COALESCE(SUM(CASE WHEN status = 'processing' AND lease_expires_at IS NOT NULL AND julianday(lease_expires_at) <= julianday(?) THEN 1 ELSE 0 END), 0) AS stuck_processing_count
             FROM order_fulfillment_jobs;`
          )
          .bind(now)
          .first(),
        db
          .prepare(
            `SELECT COUNT(*) AS cnt
             FROM orders o
             WHERE o.payment_status = 'paid'
               AND o.order_status NOT IN ('cancelled', 'refunded')
               AND NOT EXISTS (
                 SELECT 1 FROM order_fulfillment_jobs j WHERE j.order_id = o.id
               );`
          )
          .first(),
      ]);

      return {
        total: Number(countsRow?.total || 0),
        pending: Number(countsRow?.pending_count || 0),
        processing: Number(countsRow?.processing_count || 0),
        retry: Number(countsRow?.retry_count || 0),
        completed: Number(countsRow?.completed_count || 0),
        dead: Number(countsRow?.dead_count || 0),
        stuckProcessing: Number(countsRow?.stuck_processing_count || 0),
        paidOrdersMissingJobs: Number(missingRow?.cnt || 0),
      };
    } catch (err) {
      throw mapDatabaseFailure(err, "Không thể tải thống kê hàng đợi bàn giao.");
    }
  }

  /**
   * Danh sách job có phân trang, lọc và projection an toàn (không chứa credential) cho Admin.
   */
  static async listJobs(db, options = {}) {
    const page = Math.max(1, parseInt(options.page || "1", 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(options.limit || "20", 10) || 20));
    const offset = (page - 1) * limit;

    const where = [];
    const params = [];

    if (options.status && options.status !== "all") {
      where.push("j.status = ?");
      params.push(String(options.status).trim().toLowerCase());
    }

    if (options.jobType && options.jobType !== "all") {
      where.push("j.job_type = ?");
      params.push(String(options.jobType).trim().toLowerCase());
    }

    if (options.orderId) {
      where.push("j.order_id = ?");
      params.push(String(options.orderId).trim());
    }

    if (options.search) {
      const term = `%${String(options.search).trim().toLowerCase()}%`;
      where.push("(LOWER(o.order_code) LIKE ? OR LOWER(j.id) LIKE ? OR LOWER(j.order_id) LIKE ?)");
      params.push(term, term, term);
    }

    const whereClause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";

    try {
      const countSql = `
        SELECT COUNT(*) AS total
        FROM order_fulfillment_jobs j
        LEFT JOIN orders o ON o.id = j.order_id
        ${whereClause};
      `;
      const countRow = await db.prepare(countSql).bind(...params).first();
      const total = Number(countRow?.total || 0);
      const totalPages = Math.max(1, Math.ceil(total / limit));

      const selectSql = `
        SELECT
          j.id,
          j.order_id,
          o.order_code,
          o.payment_status,
          o.order_status,
          o.payment_method,
          o.total_amount,
          o.paid_at,
          j.job_type,
          j.status,
          j.attempts,
          j.max_attempts,
          j.available_at,
          j.lease_owner,
          j.lease_expires_at,
          j.last_attempt_at,
          j.last_error,
          j.result_summary_json,
          j.created_at,
          j.updated_at,
          j.completed_at
        FROM order_fulfillment_jobs j
        LEFT JOIN orders o ON o.id = j.order_id
        ${whereClause}
        ORDER BY j.created_at DESC, j.id DESC
        LIMIT ? OFFSET ?;
      `;

      const res = await db.prepare(selectSql).bind(...params, limit, offset).all();
      return {
        items: res?.results || [],
        total,
        page,
        limit,
        totalPages,
      };
    } catch (err) {
      throw mapDatabaseFailure(err, "Không thể tải danh sách tác vụ bàn giao.");
    }
  }
}
