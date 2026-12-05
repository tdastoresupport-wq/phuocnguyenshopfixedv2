/**
 * Service Quản trị Ví khách hàng & Điều chỉnh số dư thủ công (Admin Wallet Service).
 *
 * Tiêu chuẩn tài chính:
 * - Không cho phép sửa trực tiếp số dư (UPDATE balance) mà không qua Sổ cái.
 * - Mọi thao tác cộng/trừ tiền tạo ra một bản ghi ledger bất biến (Append-only) cùng nhật ký kiểm toán nguyên tử.
 * - Tuyệt đối không tạo ví ảo trên đường đọc (GET).
 * - Bắt buộc xác minh quản trị viên thực hiện đang active; chặn tự điều chỉnh ví của chính mình nếu không phải super_admin.
 * - Hỗ trợ khóa chống trùng lặp (Idempotency-Key) trên điều chỉnh thủ công.
 */

import { WalletRepository } from "../../db/wallet.repository.js";
import { buildAdminAuditStatement, logAdminAction } from "../../lib/audit.js";
import { generateId } from "../../lib/crypto.js";
import {
  ValidationError,
  NotFoundError,
  ConflictError,
  ForbiddenError,
  UnauthorizedError,
  mapDatabaseFailure,
} from "../../lib/errors.js";
import { sanitizeString } from "../../lib/validation.js";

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

async function resolveVerifiedAdminActor(db, adminUserId, adminUser = null) {
  if (!adminUserId) {
    throw new UnauthorizedError("Thiếu định danh quản trị viên thực hiện thao tác ví.");
  }
  if (adminUser) {
    if (adminUser.status && adminUser.status !== "active") {
      throw new ForbiddenError("Tài khoản quản trị viên hiện không hoạt động.");
    }
    if (adminUser.role !== "admin" && adminUser.role !== "super_admin") {
      throw new ForbiddenError("Tài khoản không có quyền thao tác quản trị ví.");
    }
    return adminUser;
  }

  const actorRow = await db
    .prepare("SELECT id, username, role, status FROM users WHERE id = ? LIMIT 1;")
    .bind(adminUserId)
    .first();
  if (!actorRow) {
    throw new UnauthorizedError("Không tìm thấy tài khoản quản trị viên thực hiện thao tác.");
  }
  if (actorRow.status !== "active") {
    throw new ForbiddenError("Tài khoản quản trị viên đang bị khóa hoặc không hoạt động.");
  }
  if (actorRow.role !== "admin" && actorRow.role !== "super_admin") {
    throw new ForbiddenError("Tài khoản không đủ quyền thực hiện điều chỉnh ví.");
  }
  return actorRow;
}

export class AdminWalletService {
  /**
   * Danh sách ví người dùng kèm số dư và phân trang (Read-only tuyệt đối, không sinh ví ảo).
   *
   * @param {D1Database} db
   * @param {Object} [options]
   * @returns {Promise<Object>}
   */
  static async listWallets(db, { search, page = 1, limit = 20 } = {}) {
    try {
      const safePage = Math.max(1, parseInt(String(page || "1"), 10) || 1);
      const safeLimit = Math.min(100, Math.max(1, parseInt(String(limit || "20"), 10) || 20));
      const offset = (safePage - 1) * safeLimit;
      const where = [];
      const params = [];

      if (search) {
        const cleanSearch = `%${sanitizeString(search)}%`;
        where.push("(u.username LIKE ? OR u.email LIKE ? OR u.full_name LIKE ? OR w.id LIKE ? OR u.id LIKE ?)");
        params.push(cleanSearch, cleanSearch, cleanSearch, cleanSearch, cleanSearch);
      }

      const whereClause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";

      const countSql = `
        SELECT COUNT(*) AS total 
        FROM users u
        LEFT JOIN wallet_accounts w ON u.id = w.user_id
        ${whereClause};
      `;
      const countRes = await db.prepare(countSql).bind(...params).first();
      const total = Number(countRes?.total || 0);

      const selectSql = `
        SELECT 
          w.id AS id,
          u.id AS user_id,
          COALESCE(w.balance, 0) AS balance,
          COALESCE(w.currency, 'VND') AS currency,
          w.status AS status,
          CASE WHEN w.id IS NOT NULL THEN 1 ELSE 0 END AS wallet_exists,
          COALESCE(w.created_at, u.created_at) AS created_at,
          COALESCE(w.updated_at, u.updated_at) AS updated_at,
          u.username,
          u.email,
          u.full_name
        FROM users u
        LEFT JOIN wallet_accounts w ON u.id = w.user_id
        ${whereClause}
        ORDER BY COALESCE(w.updated_at, u.updated_at) DESC, u.id DESC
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
    } catch (err) {
      throw mapDatabaseFailure(err, "Không thể tải danh sách ví từ cơ sở dữ liệu.");
    }
  }

  /**
   * Xem chi tiết ví và lịch sử sổ cái (100% Read-only, không bao giờ INSERT ví mới).
   *
   * @param {D1Database} db
   * @param {string} walletId
   * @returns {Promise<Object>}
   */
  static async getWalletDetails(db, walletId) {
    const cleanId = sanitizeString(walletId);
    if (!cleanId) {
      throw new ValidationError("Mã ví hoặc mã người dùng không hợp lệ.");
    }

    try {
      const wallet = await db.prepare(`
        SELECT 
          w.*,
          u.username,
          u.email,
          u.full_name,
          u.role
        FROM wallet_accounts w
        JOIN users u ON w.user_id = u.id
        WHERE w.id = ? OR w.user_id = ?;
      `).bind(cleanId, cleanId).first();

      if (!wallet) {
        const user = await db.prepare(
          "SELECT id, username, email, full_name, role FROM users WHERE id = ?;"
        ).bind(cleanId).first();

        if (user) {
          return {
            exists: false,
            wallet_exists: false,
            wallet: null,
            user: {
              id: user.id,
              username: user.username,
              email: user.email,
              full_name: user.full_name,
              role: user.role,
            },
            ledger: [],
            topups: [],
            message: "Người dùng chưa khởi tạo tài khoản ví.",
          };
        }

        throw new NotFoundError("Không tìm thấy ví hoặc người dùng yêu cầu.");
      }

      const ledger = await WalletRepository.getLedgerHistory(db, wallet.user_id, { limit: 50 });
      const topups = await db.prepare(
        "SELECT * FROM wallet_topups WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT 20;"
      ).bind(wallet.user_id).all();

      return {
        exists: true,
        wallet_exists: true,
        wallet,
        ledger: ledger.items || [],
        topups: topups?.results || [],
      };
    } catch (err) {
      if (err instanceof NotFoundError || err instanceof ValidationError) throw err;
      throw mapDatabaseFailure(err, "Không thể tải chi tiết ví từ cơ sở dữ liệu.");
    }
  }

  /**
   * Tạo ví mới cho người dùng một cách minh bạch (Admin Explicit Wallet Creation).
   */
  static async createWallet(db, { userId, adminUserId, adminUser = null, reason = "" }) {
    await resolveVerifiedAdminActor(db, adminUserId, adminUser);

    const cleanUserId = sanitizeString(userId);
    if (!cleanUserId) {
      throw new ValidationError("Vui lòng cung cấp userId hợp lệ để khởi tạo ví.", { field: "userId" });
    }

    try {
      const user = await db.prepare(
        "SELECT id, username, email, full_name, role FROM users WHERE id = ?;"
      ).bind(cleanUserId).first();

      if (!user) {
        throw new NotFoundError("Không tìm thấy tài khoản người dùng để khởi tạo ví.");
      }

      const existingWallet = await WalletRepository.getWalletByUserId(db, user.id);
      if (existingWallet) {
        return {
          success: true,
          alreadyExists: true,
          wallet: existingWallet,
          message: "Người dùng đã có tài khoản ví trên hệ thống.",
        };
      }

      const newWallet = await WalletRepository.findOrCreateWallet(db, user.id);
      await logAdminAction(db, {
        adminUserId,
        action: "wallet.create",
        resourceType: "wallet",
        resourceId: newWallet.id,
        details: {
          user_id: user.id,
          username: user.username,
          reason: sanitizeString(reason) || "Quản trị viên chủ động khởi tạo ví cho khách hàng.",
        },
      });

      return {
        success: true,
        alreadyExists: false,
        wallet: newWallet,
        message: "Khởi tạo ví cho người dùng thành công.",
      };
    } catch (err) {
      if (err instanceof NotFoundError || err instanceof ValidationError) throw err;
      throw mapDatabaseFailure(err, "Không thể khởi tạo ví do lỗi cơ sở dữ liệu.");
    }
  }

  /**
   * Điều chỉnh số dư ví thủ công (Cộng tiền hoặc Trừ tiền).
   *
   * @param {D1Database} db
   * @param {Object} input
   * @returns {Promise<Object>}
   */
  static async adjustBalance(db, {
    walletId,
    action,
    amount,
    reason,
    externalRef,
    idempotencyKey,
    adminUserId,
    adminUser = null,
  }) {
    const verifiedActor = await resolveVerifiedAdminActor(db, adminUserId, adminUser);

    if (verifiedActor.role !== "super_admin") {
      throw new ForbiddenError(
        "Chỉ Super Admin mới được phép điều chỉnh số dư ví thủ công."
      );
    }

    const cleanWalletId = sanitizeString(walletId);
    if (!cleanWalletId) {
      throw new ValidationError("Mã ví hoặc người dùng không được để trống.", { field: "walletId" });
    }

    const cleanAction = sanitizeString(action)?.toLowerCase();
    if (cleanAction !== "credit" && cleanAction !== "debit") {
      throw new ValidationError("Hành động điều chỉnh không hợp lệ (chỉ hỗ trợ 'credit' hoặc 'debit').", { field: "action" });
    }

    const intAmount = parseStrictPositiveVnd(amount);
    if (!Number.isSafeInteger(intAmount) || intAmount <= 0 || intAmount > 1_000_000_000) {
      throw new ValidationError("Số tiền điều chỉnh phải là số nguyên dương hợp lệ (tối đa 1.000.000.000 VND).", { field: "amount" });
    }

    const cleanReason = sanitizeString(reason);
    if (!cleanReason || cleanReason.length < 5) {
      throw new ValidationError("Vui lòng nhập lý do điều chỉnh rõ ràng (tối thiểu 5 ký tự).", { field: "reason" });
    }

    const cleanRef = externalRef ? sanitizeString(externalRef) : null;
    const cleanIdemKey = idempotencyKey ? sanitizeString(idempotencyKey) : null;

    let wallet = await WalletRepository.getWalletById(db, cleanWalletId);
    if (!wallet) {
      wallet = await WalletRepository.getWalletByUserId(db, cleanWalletId);
    }
    if (!wallet) {
      const user = await db.prepare("SELECT id FROM users WHERE id = ?;").bind(cleanWalletId).first();
      if (!user) {
        throw new NotFoundError("Không tìm thấy ví người dùng để thực hiện điều chỉnh số dư.");
      }
      if (cleanAction === "debit") {
        throw new ValidationError("Người dùng chưa khởi tạo ví nên không thể thực hiện trừ tiền.", { field: "walletId" });
      }
      // Ngăn chặn tự khởi tạo và tự cộng tiền ví cá nhân qua API HTTP đối với Admin thường
      if (adminUser && verifiedActor.role !== "super_admin" && user.id === verifiedActor.id) {
        throw new ForbiddenError("Quản trị viên không được tự điều chỉnh số dư ví cá nhân (yêu cầu Super Admin).");
      }
      wallet = await WalletRepository.findOrCreateWallet(db, user.id);
    }

    if (adminUser && verifiedActor.role !== "super_admin" && wallet.user_id === verifiedActor.id) {
      throw new ForbiddenError("Quản trị viên không được tự điều chỉnh số dư ví cá nhân (yêu cầu Super Admin).");
    }

    const entryType = cleanAction === "credit" ? "manual_credit" : "manual_debit";
    const deltaAmount = cleanAction === "credit" ? intAmount : -intAmount;

    // Kiểm tra Idempotency-Key nếu được cung cấp
    if (cleanIdemKey) {
      const scopedIdemKey = `admin_adj_${cleanIdemKey}`;
      const existingEntry = await WalletRepository.findLedgerByIdempotencyKey(db, scopedIdemKey);
      if (existingEntry) {
        if (
          existingEntry.wallet_id === wallet.id &&
          existingEntry.entry_type === entryType &&
          existingEntry.amount === deltaAmount
        ) {
          return {
            success: true,
            idempotentReplay: true,
            walletId: wallet.id,
            oldBalance: existingEntry.balance_after - deltaAmount,
            newBalance: existingEntry.balance_after,
            deltaAmount,
            action: cleanAction,
            transactionId: existingEntry.id,
            message: `Giao dịch điều chỉnh đã được thực hiện trước đó (Idempotent).`,
          };
        }
        throw new ConflictError("Khóa Idempotency-Key này đã được sử dụng cho một giao dịch điều chỉnh khác.");
      }
    }

    if (wallet.status !== "active") {
      throw new ValidationError(`Ví đang ở trạng thái "${wallet.status}", không thể thực hiện giao dịch điều chỉnh.`, { field: "status" });
    }

    if (cleanAction === "debit" && wallet.balance < intAmount) {
      throw new ValidationError(
        `Không thể trừ tiền: Số dư hiện tại (${wallet.balance.toLocaleString("vi-VN")} VND) nhỏ hơn số tiền yêu cầu trừ (${intAmount.toLocaleString("vi-VN")} VND).`,
        { field: "amount" }
      );
    }

    const effectiveIdempotencyKey = cleanIdemKey ? `admin_adj_${cleanIdemKey}` : generateId("adj_");

    const builtAudit = buildAdminAuditStatement(db, {
      adminUserId: verifiedActor.id,
      action: `wallet.${cleanAction}`,
      resourceType: "wallet",
      resourceId: wallet.id,
      details: {
        wallet_id: wallet.id,
        user_id: wallet.user_id,
        action: cleanAction,
        amount: intAmount,
        delta_amount: deltaAmount,
        reason: cleanReason,
        external_ref: cleanRef,
        idempotency_key: effectiveIdempotencyKey,
      },
    });

    const extraStmts = builtAudit?.statement ? [builtAudit.statement] : [];

    let ledgerEntry;
    try {
      ledgerEntry = await WalletRepository.recordLedgerMutation(db, {
        walletId: wallet.id,
        userId: wallet.user_id,
        entryType,
        amount: deltaAmount,
        referenceType: "manual",
        referenceId: cleanRef,
        idempotencyKey: effectiveIdempotencyKey,
        actorId: verifiedActor.id,
        reason: cleanReason,
        metadata: {
          adminUserId: verifiedActor.id,
          action: cleanAction,
          externalRef: cleanRef,
        },
      }, extraStmts);
    } catch (err) {
      if (err?.code === "DUPLICATE_LEDGER_IDEMPOTENCY_KEY" && cleanIdemKey) {
        const existingEntry = await WalletRepository.findLedgerByIdempotencyKey(db, effectiveIdempotencyKey);
        if (existingEntry && existingEntry.wallet_id === wallet.id && existingEntry.amount === deltaAmount) {
          return {
            success: true,
            idempotentReplay: true,
            walletId: wallet.id,
            oldBalance: existingEntry.balance_after - deltaAmount,
            newBalance: existingEntry.balance_after,
            deltaAmount,
            action: cleanAction,
            transactionId: existingEntry.id,
            message: "Giao dịch điều chỉnh đã được thực hiện trước đó (Idempotent).",
          };
        }
        throw new ConflictError("Khóa Idempotency-Key này đã được sử dụng cho một giao dịch điều chỉnh khác.");
      }
      if (err instanceof ValidationError || err instanceof ConflictError || err instanceof ForbiddenError) {
        throw err;
      }
      throw mapDatabaseFailure(err, "Không thể điều chỉnh số dư ví do lỗi cơ sở dữ liệu.");
    }

    const actualNewBalance = ledgerEntry.balance_after;
    const actualOldBalance = actualNewBalance - deltaAmount;

    return {
      success: true,
      walletId: wallet.id,
      oldBalance: actualOldBalance,
      newBalance: actualNewBalance,
      deltaAmount,
      action: cleanAction,
      transactionId: ledgerEntry.id,
      message: `Đã ${cleanAction === "credit" ? "cộng" : "trừ"} thành công ${intAmount.toLocaleString("vi-VN")} VND vào ví.`,
    };
  }

  /**
   * Đối soát toàn vẹn số dư ví với sổ cái (Non-destructive).
   */
  static async reconcileWallets(db) {
    return WalletRepository.reconcileWalletBalances(db);
  }
}
