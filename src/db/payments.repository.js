/**
 * Repository thao tác với bảng payment_transactions trong Cloudflare D1.
 *
 * Quản lý vòng đời của từng phiên/giao dịch thanh toán (Payment Attempt),
 * sử dụng prepared statements 100% an toàn chống SQL Injection.
 */

import { generateId } from "../lib/crypto.js";
import { ConflictError } from "../lib/errors.js";

export class PaymentsRepository {
  /**
   * Tạo bản ghi giao dịch thanh toán mới.
   */
  static async createTransaction(db, {
    orderId,
    provider,
    amount,
    currency = "VND",
    paymentReference,
    providerTransactionId = null,
    providerOrderCode = null,
    paymentUrl = null,
    qrCodeUrl = null,
    metadata = null,
    status = "pending",
  }) {
    if (providerTransactionId) {
      const existingTx = await db
        .prepare("SELECT order_id FROM payment_transactions WHERE provider = ? AND provider_transaction_id = ? AND status IN ('paid', 'refunded') LIMIT 1;")
        .bind(provider, providerTransactionId)
        .first();
      if (existingTx) {
        throw new ConflictError(`Provider transaction ID ${providerTransactionId} đã được sử dụng cho đơn hàng ${existingTx.order_id}.`);
      }
      const existingTopup = await db
        .prepare("SELECT topup_code FROM wallet_topups WHERE provider = ? AND provider_transaction_id = ? AND status = 'completed' LIMIT 1;")
        .bind(provider, providerTransactionId)
        .first();
      if (existingTopup) {
        throw new ConflictError(`Provider transaction ID ${providerTransactionId} đã được sử dụng cho nạp ví ${existingTopup.topup_code}.`);
      }
    }

    const id = generateId("pt_");
    const now = new Date().toISOString();
    const rawMetadata = metadata ? JSON.stringify(metadata) : null;

    const sql = `
      INSERT INTO payment_transactions (
        id, order_id, provider, provider_transaction_id, provider_order_code, payment_reference,
        amount, currency, status, payment_url, qr_code_url,
        raw_metadata, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      RETURNING *;
    `;

    return await db
      .prepare(sql)
      .bind(
        id,
        orderId,
        provider,
        providerTransactionId,
        providerOrderCode,
        paymentReference,
        amount,
        currency,
        status,
        paymentUrl,
        qrCodeUrl,
        rawMetadata,
        now,
        now
      )
      .first();
  }

  /**
   * Lấy phiên pending duy nhất cho một đơn hàng.
   */
  static async findPendingForOrder(db, orderId) {
    return await db
      .prepare("SELECT * FROM payment_transactions WHERE order_id = ? AND status = 'pending' LIMIT 1;")
      .bind(orderId)
      .first();
  }

  /**
   * Hoàn tất thông tin của phiên pending đã được reserve trước khi gọi gateway.
   */
  static async updatePaymentDetails(db, id, {
    providerOrderCode = null,
    paymentUrl = null,
    qrCodeUrl = null,
    metadata = null,
  }) {
    const now = new Date().toISOString();
    const rawMetadata = metadata ? JSON.stringify(metadata) : null;
    return await db
      .prepare(
        `UPDATE payment_transactions
         SET provider_order_code = ?,
             payment_url = ?,
             qr_code_url = ?,
             raw_metadata = ?,
             updated_at = ?
         WHERE id = ? AND status = 'pending'
         RETURNING *;`
      )
      .bind(providerOrderCode, paymentUrl, qrCodeUrl, rawMetadata, now, id)
      .first();
  }

  /**
   * Cập nhật trạng thái giao dịch thanh toán (bảo vệ không ghi lùi giao dịch đã paid/refunded).
   */
  static async updateTransactionStatus(db, id, {
    status,
    providerTransactionId = null,
    failedReason = null,
    paidAt = null,
  }) {
    const now = new Date().toISOString();
    const resolvedPaidAt = status === "paid" ? (paidAt || now) : null;

    // Chỉ cho phép chuyển sang failed nếu đang pending; chỉ chuyển sang refunded nếu đang paid
    let allowedWhere = "WHERE id = ?";
    if (status === "failed") {
      allowedWhere = "WHERE id = ? AND status = 'pending'";
    } else if (status === "paid") {
      allowedWhere = "WHERE id = ? AND status = 'pending'";
    } else if (status === "refunded") {
      allowedWhere = "WHERE id = ? AND status = 'paid'";
    }

    const sql = `
      UPDATE payment_transactions
      SET status = ?,
          provider_transaction_id = COALESCE(?, provider_transaction_id),
          failed_reason = ?,
          paid_at = COALESCE(?, paid_at),
          updated_at = ?
      ${allowedWhere}
      RETURNING *;
    `;

    return await db
      .prepare(sql)
      .bind(status, providerTransactionId, failedReason, resolvedPaidAt, now, id)
      .first();
  }

  /**
   * Đóng các phiên pending của một đơn hàng khi khách chuyển phương thức hoặc hủy đơn.
   */
  static async cancelPendingForOrder(db, orderId, reason = "Đóng phiên thanh toán chờ cũ.") {
    const now = new Date().toISOString();
    return await db
      .prepare(
        `UPDATE payment_transactions
         SET status = 'failed',
             failed_reason = ?,
             updated_at = ?
         WHERE order_id = ? AND status = 'pending';`
      )
      .bind(reason, now, orderId)
      .run();
  }

  /**
   * Tìm giao dịch thanh toán theo ID.
   */
  static async findById(db, id) {
    return await db.prepare("SELECT * FROM payment_transactions WHERE id = ?;").bind(id).first();
  }

  /**
   * Tìm giao dịch theo Provider và Payment Reference.
   */
  static async findByReference(db, provider, reference) {
    const sql = `
      SELECT * FROM payment_transactions 
      WHERE provider = ? AND payment_reference = ?
      ORDER BY created_at DESC, id DESC
      LIMIT 1;
    `;
    return await db.prepare(sql).bind(provider, reference).first();
  }

  /**
   * Lấy giao dịch thanh toán mới nhất của một đơn hàng.
   */
  static async findLatestForOrder(db, orderId) {
    const sql = `
      SELECT * FROM payment_transactions 
      WHERE order_id = ? 
      ORDER BY created_at DESC, id DESC
      LIMIT 1;
    `;
    return await db.prepare(sql).bind(orderId).first();
  }

  /**
   * Lấy danh sách giao dịch có phân trang, bộ lọc cho Admin.
   */
  static async listTransactions(db, options = {}) {
    const page = Math.max(1, parseInt(options.page || "1", 10));
    const limit = Math.min(100, Math.max(1, parseInt(options.limit || "20", 10)));
    const offset = (page - 1) * limit;

    const where = [];
    const params = [];

    if (options.provider && options.provider !== "all") {
      where.push("pt.provider = ?");
      params.push(options.provider);
    }

    if (options.status && options.status !== "all") {
      where.push("pt.status = ?");
      params.push(options.status);
    }

    if (options.search) {
      const term = `%${options.search.trim().toLowerCase()}%`;
      where.push("(LOWER(pt.payment_reference) LIKE ? OR LOWER(o.order_code) LIKE ? OR LOWER(pt.provider_transaction_id) LIKE ?)");
      params.push(term, term, term);
    }

    const whereClause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";

    const countSql = `
      SELECT COUNT(*) AS total 
      FROM payment_transactions pt
      JOIN orders o ON pt.order_id = o.id
      ${whereClause};
    `;
    const countRow = await db.prepare(countSql).bind(...params).first();
    const total = Number(countRow?.total || 0);
    const totalPages = Math.max(1, Math.ceil(total / limit));

    const selectSql = `
      SELECT 
        pt.*,
        o.order_code,
        o.customer_name,
        o.customer_email
      FROM payment_transactions pt
      JOIN orders o ON pt.order_id = o.id
      ${whereClause}
      ORDER BY pt.created_at DESC, pt.id DESC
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
}
