/**
 * Repository: Quản lý ví người dùng, sổ cái giao dịch và phiên nạp tiền (Cloudflare D1).
 *
 * Tiêu chuẩn an toàn tài chính:
 * - Số tiền lưu trữ là số nguyên VND (Integer only, no float).
 * - Sổ cái (wallet_ledger_entries) là bảng ghi bất biến (Append-only, bảo vệ bằng SQLite triggers).
 * - Không bao giờ cập nhật số dư mà không có bản ghi sổ cái tương ứng (Atomic D1 Batch).
 * - Chống ghi nhận trùng lặp bằng idempotency_key UNIQUE.
 * - Số dư ví luôn >= 0 và ví phải ở trạng thái active (ràng buộc nguyên tử trực tiếp trong SQL CASE).
 */

import { generateId } from "../lib/crypto.js";
import { ValidationError, ConflictError, mapDatabaseFailure } from "../lib/errors.js";

export class WalletRepository {
  /**
   * Tìm hoặc tạo tài khoản ví cho người dùng một cách an toàn trước truy cập đồng thời (INSERT OR IGNORE).
   *
   * @param {D1Database} db
   * @param {string} userId
   * @returns {Promise<Object>}
   */
  static async findOrCreateWallet(db, userId) {
    let wallet = await db.prepare("SELECT * FROM wallet_accounts WHERE user_id = ?;").bind(userId).first();
    if (!wallet) {
      const id = generateId("wal_");
      const now = new Date().toISOString();
      await db
        .prepare(
          `INSERT OR IGNORE INTO wallet_accounts (id, user_id, balance, currency, status, created_at, updated_at)
           VALUES (?, ?, 0, 'VND', 'active', ?, ?);`
        )
        .bind(id, userId, now, now)
        .run();

      wallet = await db.prepare("SELECT * FROM wallet_accounts WHERE user_id = ?;").bind(userId).first();
    }
    return wallet;
  }

  /**
   * Lấy thông tin ví theo userId (Read-only tuyệt đối).
   *
   * @param {D1Database} db
   * @param {string} userId
   * @returns {Promise<Object|null>}
   */
  static async getWalletByUserId(db, userId) {
    return db.prepare("SELECT * FROM wallet_accounts WHERE user_id = ?;").bind(userId).first();
  }

  /**
   * Lấy thông tin ví theo walletId (Read-only tuyệt đối).
   *
   * @param {D1Database} db
   * @param {string} walletId
   * @returns {Promise<Object|null>}
   */
  static async getWalletById(db, walletId) {
    return db.prepare("SELECT * FROM wallet_accounts WHERE id = ?;").bind(walletId).first();
  }

  /**
   * Tìm bản ghi sổ cái theo khóa chống trùng lặp (idempotency_key).
   *
   * @param {D1Database} db
   * @param {string} idempotencyKey
   * @returns {Promise<Object|null>}
   */
  static async findLedgerByIdempotencyKey(db, idempotencyKey) {
    if (!idempotencyKey) return null;
    return db
      .prepare("SELECT * FROM wallet_ledger_entries WHERE idempotency_key = ? LIMIT 1;")
      .bind(idempotencyKey)
      .first();
  }

  /**
   * Tạo phiên nạp tiền vào ví.
   *
   * @param {D1Database} db
   * @param {Object} data
   * @returns {Promise<Object>}
   */
  static async createTopup(db, data) {
    const id = generateId("top_");
    const now = new Date().toISOString();

    await db
      .prepare(
        `INSERT INTO wallet_topups (
          id, topup_code, user_id, requested_amount, received_amount, currency,
          provider, status, payment_reference, qr_code_url, instructions,
          expires_at, created_at, metadata
        ) VALUES (?, ?, ?, ?, 0, 'VND', ?, 'pending', ?, ?, ?, ?, ?, ?);`
      )
      .bind(
        id,
        data.topupCode,
        data.userId,
        data.requestedAmount,
        data.provider,
        data.paymentReference,
        data.qrCodeUrl || null,
        data.instructions || null,
        data.expiresAt,
        now,
        data.metadata ? JSON.stringify(data.metadata) : null
      )
      .run();

    return db.prepare("SELECT * FROM wallet_topups WHERE id = ?;").bind(id).first();
  }

  /**
   * Tìm phiên nạp tiền theo topupCode (hỗ trợ cả mã chuẩn có dấu gạch ngang và mã ngân hàng tước dấu gạch ngang).
   *
   * @param {D1Database} db
   * @param {string} topupCode
   * @returns {Promise<Object|null>}
   */
  static async findTopupByCode(db, topupCode) {
    if (!topupCode) return null;
    const raw = String(topupCode).trim().toUpperCase();
    const compact = raw.replace(/-/g, "");
    return db
      .prepare(
        `SELECT * FROM wallet_topups
         WHERE topup_code = ?
            OR payment_reference = ?
            OR REPLACE(topup_code, '-', '') = ?
         LIMIT 1;`
      )
      .bind(raw, raw, compact)
      .first();
  }

  /**
   * Lấy lịch sử biến động số dư (sổ cái) của người dùng.
   *
   * @param {D1Database} db
   * @param {string} userId
   * @param {Object} [options]
   * @returns {Promise<{items: Array, total: number, page: number, limit: number, totalPages: number}>}
   */
  static async getLedgerHistory(db, userId, { page = 1, limit = 20, entryType } = {}) {
    const safePage = Math.max(1, parseInt(String(page || "1"), 10) || 1);
    const safeLimit = Math.min(100, Math.max(1, parseInt(String(limit || "20"), 10) || 20));
    const offset = (safePage - 1) * safeLimit;
    const where = ["user_id = ?"];
    const params = [userId];

    if (entryType) {
      where.push("entry_type = ?");
      params.push(entryType);
    }

    const whereClause = `WHERE ${where.join(" AND ")}`;
    const countSql = `SELECT COUNT(*) AS total FROM wallet_ledger_entries ${whereClause};`;
    const countRes = await db.prepare(countSql).bind(...params).first();
    const total = Number(countRes?.total || 0);

    const selectSql = `
      SELECT * FROM wallet_ledger_entries 
      ${whereClause} 
      ORDER BY created_at DESC, id DESC
      LIMIT ? OFFSET ?;
    `;
    const rows = await db.prepare(selectSql).bind(...params, safeLimit, offset).all();

    return {
      items: rows?.results || [],
      total,
      page: safePage,
      limit: safeLimit,
      totalPages: Math.max(1, Math.ceil(total / safeLimit)),
    };
  }

  /**
   * Ghi nhận giao dịch số dư và cập nhật số dư ví nguyên tử (Atomic D1 Batch).
   *
   * @param {D1Database} db
   * @param {Object} params
   * @param {Array<D1PreparedStatement>} [extraStatements]
   * @returns {Promise<Object>} Bản ghi ledger vừa tạo
   */
  static async recordLedgerMutation(db, params, extraStatements = []) {
    if (!Number.isSafeInteger(params.amount) || params.amount === 0) {
      throw new ValidationError("Số tiền biến động sổ cái phải là số nguyên VND khác 0.");
    }
    if (!params.idempotencyKey || typeof params.idempotencyKey !== "string") {
      throw new ValidationError("Thiếu khóa chống trùng lặp (idempotency_key) cho giao dịch sổ cái.");
    }

    const entryId = generateId("wle_");
    const now = new Date().toISOString();
    const requireActive = params.requireActive !== false;

    // Cập nhật số dư nguyên tử có điều kiện trực tiếp trong SQL:
    // Nếu ví không active (khi requireActive = true) hoặc số dư sau giao dịch < 0 -> gán NULL vào cột NOT NULL `balance` để hủy toàn bộ batch!
    const updateWalletStmt = db
      .prepare(
        `UPDATE wallet_accounts
         SET balance = CASE
               WHEN (? = 0 OR status = 'active') AND (balance + ?) >= 0 THEN balance + ?
               ELSE NULL
             END,
             updated_at = ?
         WHERE id = ?;`
      )
      .bind(requireActive ? 1 : 0, params.amount, params.amount, now, params.walletId);

    // Đọc trực tiếp số dư sau khi UPDATE từ bảng wallet_accounts (không bao giờ dùng giá trị tính sẵn ở JS)
    const ledgerStmt = db
      .prepare(
        `INSERT INTO wallet_ledger_entries (
          id, wallet_id, user_id, entry_type, amount, balance_after,
          currency, reference_type, reference_id, idempotency_key,
          actor_id, reason, metadata, created_at
        ) VALUES (
          ?, ?, ?, ?, ?,
          (SELECT CASE WHEN (? = 0 OR status = 'active') THEN balance ELSE NULL END FROM wallet_accounts WHERE id = ?),
          'VND', ?, ?, ?, ?, ?, ?, ?
        );`
      )
      .bind(
        entryId,
        params.walletId,
        params.userId,
        params.entryType,
        params.amount,
        requireActive ? 1 : 0,
        params.walletId,
        params.referenceType || null,
        params.referenceId || null,
        params.idempotencyKey,
        params.actorId || null,
        params.reason,
        params.metadata ? JSON.stringify(params.metadata) : null,
        now
      );

    const statements = [updateWalletStmt, ledgerStmt, ...extraStatements];
    try {
      await db.batch(statements);
    } catch (err) {
      const msg = String(err?.message || "");
      if (msg.includes("UNIQUE constraint failed") && msg.includes("wallet_ledger_entries.idempotency_key")) {
        throw new ConflictError("Giao dịch ví này đã được xử lý trước đó.", "DUPLICATE_LEDGER_IDEMPOTENCY_KEY");
      }
      if (
        msg.includes("CHECK constraint failed") ||
        (msg.includes("NOT NULL constraint failed") &&
          (msg.includes("wallet_accounts.balance") || msg.includes("wallet_ledger_entries.balance_after")))
      ) {
        const currentWallet = await db
          .prepare("SELECT status, balance FROM wallet_accounts WHERE id = ?;")
          .bind(params.walletId)
          .first()
          .catch(() => null);
        if (!currentWallet) {
          throw new ValidationError("Không tìm thấy tài khoản ví hợp lệ.");
        }
        if (requireActive && currentWallet.status !== "active") {
          throw new ValidationError(`Ví hiện đang ở trạng thái "${currentWallet.status}", không thể thực hiện giao dịch.`);
        }
        throw new ValidationError("Số dư ví không đủ để thực hiện giao dịch này.", { code: "INSUFFICIENT_BALANCE" });
      }
      throw err;
    }

    return db.prepare("SELECT * FROM wallet_ledger_entries WHERE id = ?;").bind(entryId).first();
  }

  /**
   * Đối soát toàn vẹn số dư ví với tổng biến động trên sổ cái bất biến (Non-destructive Reconciliation Report).
   * Tuyệt đối KHÔNG tự động sửa đổi số dư khi phát hiện sai lệch.
   *
   * @param {D1Database} db
   * @returns {Promise<Object>}
   */
  static async reconcileWalletBalances(db) {
    try {
      const totalRow = await db.prepare("SELECT COUNT(*) AS cnt FROM wallet_accounts;").first();
      const totalWallets = Number(totalRow?.cnt || 0);

      const mismatchRows = await db
        .prepare(
          `SELECT
             wa.id AS wallet_id,
             wa.user_id,
             u.username,
             u.email,
             wa.status,
             wa.balance AS account_balance,
             COALESCE(SUM(wle.amount), 0) AS ledger_sum,
             (wa.balance - COALESCE(SUM(wle.amount), 0)) AS delta,
             COUNT(wle.id) AS ledger_entries_count
           FROM wallet_accounts wa
           LEFT JOIN users u ON u.id = wa.user_id
           LEFT JOIN wallet_ledger_entries wle ON wle.wallet_id = wa.id
           GROUP BY wa.id
           HAVING wa.balance != ledger_sum OR wa.balance < 0
           ORDER BY ABS(wa.balance - COALESCE(SUM(wle.amount), 0)) DESC;`
        )
        .all();

      const discrepancies = mismatchRows?.results || [];
      return {
        checkedAt: new Date().toISOString(),
        healthy: discrepancies.length === 0,
        totalWallets,
        matchedCount: Math.max(0, totalWallets - discrepancies.length),
        discrepancyCount: discrepancies.length,
        discrepancies,
      };
    } catch (err) {
      throw mapDatabaseFailure(err, "Không thể thực hiện đối soát sổ cái ví do lỗi cơ sở dữ liệu.");
    }
  }
}
