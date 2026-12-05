/**
 * Repository quản lý bảng payment_events và payment_reconciliation_logs trong Cloudflare D1.
 *
 * Đảm bảo:
 * - Chống lặp sự kiện webhook từ nhà cung cấp bằng khóa duy nhất + cơ chế CAS lease nguyên tử.
 * - Ghi nhận lịch sử bất đồng bộ đối soát tài chính (Discrepancy Logging).
 */

import { generateId } from "../lib/crypto.js";

export class PaymentEventsRepository {
  /**
   * Tạo bản ghi sự kiện webhook mới với trạng thái ban đầu là 'processing'.
   */
  static async createEvent(db, {
    provider,
    providerEventId,
    eventType,
    payloadHash,
    transactionId = null,
    orderId = null,
  }) {
    const id = generateId("pe_");
    const now = new Date().toISOString();

    const sql = `
      INSERT INTO payment_events (
        id, provider, provider_event_id, event_type, payload_hash,
        processing_status, transaction_id, order_id, received_at
      )
      VALUES (?, ?, ?, ?, ?, 'processing', ?, ?, ?)
      RETURNING *;
    `;

    return await db
      .prepare(sql)
      .bind(id, provider, providerEventId, eventType, payloadHash, transactionId, orderId, now)
      .first();
  }

  /**
   * Chiếm quyền xử lý lại (Atomic CAS Lease Renewal) cho sự kiện từng failed hoặc bị treo quá hạn.
   * Đảm bảo chỉ đúng 1 worker giành được quyền retry.
   */
  static async claimEventLease(db, id, { previousStatus, staleBeforeIso = null }) {
    const now = new Date().toISOString();
    if (previousStatus === "processing" && staleBeforeIso) {
      return await db
        .prepare(
          `UPDATE payment_events
           SET processing_status = 'processing',
               received_at = ?,
               error_message = NULL
           WHERE id = ?
             AND processing_status = 'processing'
             AND julianday(received_at) <= julianday(?)
           RETURNING *;`
        )
        .bind(now, id, staleBeforeIso)
        .first();
    }

    return await db
      .prepare(
        `UPDATE payment_events
         SET processing_status = 'processing',
             received_at = ?,
             error_message = NULL
         WHERE id = ?
           AND processing_status = ?
         RETURNING *;`
      )
      .bind(now, id, previousStatus)
      .first();
  }

  /**
   * Cập nhật trạng thái xử lý của sự kiện webhook.
   */
  static async updateEventStatus(db, id, {
    processingStatus,
    errorMessage = null,
    transactionId = null,
    orderId = null,
  }) {
    const now = new Date().toISOString();
    const sql = `
      UPDATE payment_events
      SET processing_status = ?,
          error_message = ?,
          transaction_id = COALESCE(?, transaction_id),
          order_id = COALESCE(?, order_id),
          processed_at = ?
      WHERE id = ?
      RETURNING *;
    `;

    return await db
      .prepare(sql)
      .bind(processingStatus, errorMessage, transactionId, orderId, now, id)
      .first();
  }

  /**
   * Tìm sự kiện đã ghi nhận theo Provider và Provider Event ID.
   */
  static async findEvent(db, provider, providerEventId) {
    return await db
      .prepare("SELECT * FROM payment_events WHERE provider = ? AND provider_event_id = ? LIMIT 1;")
      .bind(provider, providerEventId)
      .first();
  }

  /**
   * Tìm sự kiện đã ghi nhận theo chuỗi băm nội dung SHA-256 (Payload Hash).
   */
  static async findEventByPayloadHash(db, payloadHash) {
    return await db
      .prepare("SELECT * FROM payment_events WHERE payload_hash = ? LIMIT 1;")
      .bind(payloadHash)
      .first();
  }

  /**
   * Ghi nhận một sự cố / bất đồng bộ đối soát tài chính (Reconciliation Log).
   */
  static async logReconciliation(db, {
    orderId = null,
    paymentTransactionId = null,
    provider,
    issueType,
    expectedAmount = null,
    receivedAmount = null,
    details = null,
  }) {
    const id = generateId("prl_");
    const now = new Date().toISOString();
    const detailsJson = details ? JSON.stringify(details) : null;

    const sql = `
      INSERT INTO payment_reconciliation_logs (
        id, order_id, payment_transaction_id, provider, issue_type,
        expected_amount, received_amount, details_json, status, created_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
      RETURNING *;
    `;

    return await db
      .prepare(sql)
      .bind(id, orderId, paymentTransactionId, provider, issueType, expectedAmount, receivedAmount, detailsJson, now)
      .first();
  }

  /**
   * Lấy danh sách nhật ký đối soát cho Quản trị viên (Reconciliation Monitoring).
   */
  static async listReconciliationLogs(db, options = {}) {
    const page = Math.max(1, parseInt(options.page || "1", 10));
    const limit = Math.min(100, Math.max(1, parseInt(options.limit || "20", 10)));
    const offset = (page - 1) * limit;

    const where = [];
    const params = [];

    if (options.status && options.status !== "all") {
      where.push("prl.status = ?");
      params.push(options.status);
    }

    if (options.provider && options.provider !== "all") {
      where.push("prl.provider = ?");
      params.push(options.provider);
    }

    const whereClause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";

    const countSql = `SELECT COUNT(*) AS total FROM payment_reconciliation_logs prl ${whereClause};`;
    const countRow = await db.prepare(countSql).bind(...params).first();
    const total = Number(countRow?.total || 0);
    const totalPages = Math.max(1, Math.ceil(total / limit));

    const selectSql = `
      SELECT 
        prl.*,
        o.order_code,
        o.customer_name
      FROM payment_reconciliation_logs prl
      LEFT JOIN orders o ON prl.order_id = o.id
      ${whereClause}
      ORDER BY prl.created_at DESC, prl.id DESC
      LIMIT ? OFFSET ?;
    `;

    const rows = await db.prepare(selectSql).bind(...params, limit, offset).all();

    return {
      items: rows?.results || [],
      total,
      page,
      limit,
      totalPages,
    };
  }

  /**
   * Xử lý giải quyết một mục đối soát nguyên tử (chỉ cho phép khi đang ở trạng thái pending).
   */
  static async resolveReconciliationLog(db, id, {
    resolvedBy,
    resolutionNote,
    status = "resolved",
  }) {
    const now = new Date().toISOString();
    const sql = `
      UPDATE payment_reconciliation_logs
      SET status = ?,
          resolved_by = ?,
          resolution_note = ?,
          resolved_at = ?
      WHERE id = ? AND status = 'pending'
      RETURNING *;
    `;

    return await db.prepare(sql).bind(status, resolvedBy, resolutionNote, now, id).first();
  }
}
