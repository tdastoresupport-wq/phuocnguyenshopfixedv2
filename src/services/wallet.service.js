/**
 * Service xử lý Ví khách hàng và Nạp tiền tự động (Wallet Service).
 *
 * Tiêu chuẩn bảo mật:
 * - Không cho phép số dư âm; mọi kiểm tra được thực thi nguyên tử trong SQLite.
 * - Mọi biến động số dư đi kèm một bản ghi sổ cái (wallet_ledger_entries) bất biến.
 * - Mã nạp tiền định dạng riêng biệt `ZXT-YYMM-XXXXXX` (khác mã đơn hàng `ZX-YYMM-XXXXXX`).
 * - Không bao giờ tin số dư từ client; không chấp nhận số thực (float) VND.
 * - Idempotency tuyệt đối trên Webhook sự kiện ngân hàng và đối soát rõ ràng khi hết hạn đồng thời.
 */

import { WalletRepository } from "../db/wallet.repository.js";
import { PaymentEventsRepository } from "../db/payment-events.repository.js";
import { FulfillmentJobsRepository } from "../db/fulfillment-jobs.repository.js";
import { FulfillmentQueueService } from "./fulfillment-queue.service.js";
import { buildAdminAuditStatement } from "../lib/audit.js";
import { generateId, generateRandomToken } from "../lib/crypto.js";
import {
  ValidationError,
  NotFoundError,
  ConflictError,
  UnauthorizedError,
  mapDatabaseFailure,
} from "../lib/errors.js";
import { sanitizeString } from "../lib/validation.js";

function parseStrictVndAmount(rawValue) {
  if (typeof rawValue === "boolean" || rawValue === null || rawValue === undefined) {
    return NaN;
  }
  if (typeof rawValue === "string") {
    const trimmed = rawValue.trim();
    if (!/^-?\d+$/.test(trimmed)) return NaN;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) ? parsed : NaN;
  }
  if (typeof rawValue === "number" && Number.isSafeInteger(rawValue)) {
    return rawValue;
  }
  return NaN;
}

export class WalletService {
  /**
   * Sinh mã nạp tiền duy nhất dạng ZXT-YYMM-XXXXXX.
   *
   * @returns {string}
   */
  static generateTopupCode() {
    const now = new Date();
    const yy = String(now.getUTCFullYear()).slice(-2);
    const mm = String(now.getUTCMonth() + 1).padStart(2, "0");
    const rand = generateRandomToken(4).toUpperCase();
    return `ZXT-${yy}${mm}-${rand}`;
  }

  /**
   * Lấy thông tin ví và lịch sử biến động số dư của người dùng.
   *
   * @param {D1Database} db
   * @param {string} userId
   * @param {Object} [options]
   * @returns {Promise<Object>}
   */
  static async getWallet(db, userId, options = {}) {
    if (!userId) {
      throw new UnauthorizedError("Vui lòng đăng nhập để xem thông tin ví.");
    }

    try {
      const wallet = await WalletRepository.findOrCreateWallet(db, userId);
      const history = await WalletRepository.getLedgerHistory(db, userId, options);

      // Kiểm tra xem có phiên nạp tiền nào đang pending và còn hạn hay không để phục hồi khi reload
      const pendingTopup = await db.prepare(`
        SELECT * FROM wallet_topups
        WHERE user_id = ? AND status = 'pending'
        ORDER BY created_at DESC, id DESC
        LIMIT 1;
      `).bind(userId).first();

      let activeTopup = null;
      if (pendingTopup) {
        const expiry = Date.parse(pendingTopup.expires_at || "");
        const stillActive = !Number.isFinite(expiry) || expiry > Date.now();
        if (stillActive) {
          let metadata = {};
          try {
            metadata = pendingTopup.metadata ? JSON.parse(pendingTopup.metadata) : {};
          } catch {
            metadata = {};
          }
          activeTopup = {
            topupCode: pendingTopup.topup_code,
            amount: pendingTopup.requested_amount,
            currency: pendingTopup.currency || "VND",
            qrCodeUrl: pendingTopup.qr_code_url,
            instructions: pendingTopup.instructions,
            expiresAt: pendingTopup.expires_at,
            bankAccount: {
              bankName: metadata.bankCode || "",
              accountNumber: metadata.accountNumber || "",
              accountName: metadata.accountName || "",
              amount: pendingTopup.requested_amount,
              memo: pendingTopup.payment_reference || pendingTopup.topup_code,
            },
          };
        } else {
          await db.prepare(
            "UPDATE wallet_topups SET status = 'expired' WHERE id = ? AND status = 'pending';"
          ).bind(pendingTopup.id).run();
        }
      }

      return {
        wallet: {
          id: wallet.id,
          balance: wallet.balance,
          currency: wallet.currency,
          status: wallet.status,
          updatedAt: wallet.updated_at,
        },
        ledger: history,
        activeTopup,
      };
    } catch (err) {
      throw mapDatabaseFailure(err, "Không thể tải thông tin ví do lỗi cơ sở dữ liệu.");
    }
  }

  /**
   * Tạo phiên nạp tiền vào ví.
   *
   * @param {D1Database} db
   * @param {Record<string, any>} env
   * @param {Object} input
   * @param {string} input.userId
   * @param {number} input.amount
   * @param {string} [input.providerCode]
   * @returns {Promise<Object>}
   */
  static async createTopupSession(db, env, { userId, amount, providerCode = "sepay" }) {
    if (!userId) {
      throw new UnauthorizedError("Vui lòng đăng nhập để nạp tiền.");
    }

    const intAmount = parseStrictVndAmount(amount);
    if (!Number.isSafeInteger(intAmount)) {
      throw new ValidationError("Số tiền nạp phải là số nguyên VND hợp lệ.", { field: "amount" });
    }

    let minAmount = 10000;
    let maxAmount = 50000000;
    const settingRows = await db.prepare(
      "SELECT setting_key, setting_value FROM site_settings WHERE setting_key IN ('min_topup_amount', 'max_topup_amount');"
    ).all();
    for (const row of (settingRows?.results || [])) {
      const parsed = parseStrictVndAmount(row.setting_value);
      if (row.setting_key === "min_topup_amount" && Number.isSafeInteger(parsed) && parsed > 0) {
        minAmount = parsed;
      }
      if (row.setting_key === "max_topup_amount" && Number.isSafeInteger(parsed) && parsed >= minAmount) {
        maxAmount = parsed;
      }
    }

    if (intAmount < minAmount) {
      throw new ValidationError(`Số tiền nạp tối thiểu là ${minAmount.toLocaleString("vi-VN")} VND.`, { field: "amount" });
    }
    if (intAmount > maxAmount) {
      throw new ValidationError(`Số tiền nạp tối đa mỗi lần là ${maxAmount.toLocaleString("vi-VN")} VND.`, { field: "amount" });
    }

    const wallet = await WalletRepository.findOrCreateWallet(db, userId);
    if (wallet.status !== "active") {
      throw new ConflictError("Ví của bạn hiện đang bị tạm khóa hoặc không hoạt động.");
    }

    // Chuẩn hóa phản hồi để cả retry và request đồng thời dùng chung đúng một QR.
    const buildTopupSession = (pendingTopup) => {
      let metadata = {};
      try {
        metadata = pendingTopup.metadata ? JSON.parse(pendingTopup.metadata) : {};
      } catch {
        metadata = {};
      }
      return {
        topupCode: pendingTopup.topup_code,
        amount: pendingTopup.requested_amount,
        currency: pendingTopup.currency || "VND",
        qrCodeUrl: pendingTopup.qr_code_url,
        instructions: pendingTopup.instructions,
        expiresAt: pendingTopup.expires_at,
        bankAccount: {
          bankName: metadata.bankCode || env?.SEPAY_BANK_CODE || "",
          accountNumber: metadata.accountNumber || env?.SEPAY_BANK_ACCOUNT || "",
          accountName: metadata.accountName || env?.SEPAY_BANK_ACCOUNT_NAME || "",
          amount: pendingTopup.requested_amount,
          memo: pendingTopup.payment_reference || pendingTopup.topup_code,
        },
        reused: true,
      };
    };

    // Một tài khoản chỉ được có tối đa một QR nạp tiền đang chờ.
    const pendingTopup = await db.prepare(`
      SELECT * FROM wallet_topups
      WHERE user_id = ? AND status = 'pending'
      ORDER BY created_at DESC, id DESC
      LIMIT 1;
    `).bind(userId).first();

    if (pendingTopup) {
      const expiry = Date.parse(pendingTopup.expires_at || "");
      const stillActive = !Number.isFinite(expiry) || expiry > Date.now();

      if (stillActive) {
        if (Number(pendingTopup.requested_amount) !== intAmount) {
          throw new ConflictError(
            `Bạn đang có phiên nạp tiền ${pendingTopup.topup_code} chờ thanh toán. Hãy hoàn tất phiên hiện tại hoặc đợi hết hạn trước khi tạo QR mới.`
          );
        }
        return buildTopupSession(pendingTopup);
      }

      await db.prepare(
        "UPDATE wallet_topups SET status = 'expired' WHERE id = ? AND status = 'pending';"
      ).bind(pendingTopup.id).run();
    }

    // Kiểm tra cấu hình ngân hàng thụ hưởng (Fail-closed)
    const bankCode = env?.SEPAY_BANK_CODE;
    const accountNumber = env?.SEPAY_BANK_ACCOUNT;
    const accountName = env?.SEPAY_BANK_ACCOUNT_NAME;

    if (!bankCode || !accountNumber || !accountName) {
      throw new ValidationError(
        "Cổng nạp tiền tự động qua VietQR chưa được kích hoạt thông tin thụ hưởng.",
        { code: "GATEWAY_UNAVAILABLE" }
      );
    }

    const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();

    let topup = null;
    let qrCodeUrl = "";
    let memo = "";

    for (let attempt = 0; attempt < 3; attempt++) {
      const topupCode = this.generateTopupCode();
      memo = topupCode;
      qrCodeUrl = `https://img.vietqr.io/image/${bankCode}-${accountNumber}-compact2.png?amount=${intAmount}&addInfo=${encodeURIComponent(memo)}&accountName=${encodeURIComponent(accountName)}`;

      try {
        topup = await WalletRepository.createTopup(db, {
          topupCode,
          userId,
          requestedAmount: intAmount,
          provider: providerCode === "manual" ? "manual" : "sepay",
          paymentReference: memo,
          qrCodeUrl,
          instructions: `Quét mã VietQR hoặc chuyển khoản đúng ${intAmount.toLocaleString("vi-VN")} VND tới STK ${accountNumber} (${bankCode} - ${accountName}) với nội dung: ${memo}. Số dư ví sẽ được cộng tự động trong 30 giây - 2 phút.`,
          expiresAt,
          metadata: {
            bankCode,
            accountNumber,
            accountName,
          },
        });
        break;
      } catch (error) {
        const concurrentPending = await db.prepare(`
          SELECT * FROM wallet_topups
          WHERE user_id = ? AND status = 'pending'
          ORDER BY created_at DESC, id DESC
          LIMIT 1;
        `).bind(userId).first();

        if (concurrentPending) {
          if (Number(concurrentPending.requested_amount) !== intAmount) {
            throw new ConflictError(
              `Bạn đang có phiên nạp tiền ${concurrentPending.topup_code} chờ thanh toán. Hãy dùng phiên hiện tại hoặc đợi hết hạn.`
            );
          }
          return buildTopupSession(concurrentPending);
        }

        const msg = String(error?.message || "");
        if (attempt < 2 && msg.includes("UNIQUE") && msg.includes("topup_code")) {
          continue;
        }
        throw mapDatabaseFailure(error, "Không thể khởi tạo phiên nạp tiền ví.");
      }
    }

    return {
      topupCode: topup.topup_code,
      amount: topup.requested_amount,
      currency: "VND",
      qrCodeUrl,
      instructions: topup.instructions,
      expiresAt: topup.expires_at,
      bankAccount: {
        bankName: bankCode,
        accountNumber,
        accountName,
        amount: intAmount,
        memo,
      },
    };
  }

  /**
   * Xử lý Webhook nạp tiền vào ví từ ngân hàng (SePay / PayOS / MoMo).
   *
   * @param {D1Database} db
   * @param {Record<string, any>} env
   * @param {string} providerCode
   * @param {Object} eventData
   * @returns {Promise<Object>}
   */
  /**
   * Hủy phiên nạp tiền đang chờ (chuyển sang 'expired') để người dùng có thể tạo phiên mới.
   *
   * @param {D1Database} db
   * @param {string} userId
   * @param {string} [topupCode]
   * @returns {Promise<Object>}
   */
  static async cancelTopupSession(db, userId, topupCode = null) {
    if (!userId) {
      throw new UnauthorizedError("Vui lòng đăng nhập để hủy phiên nạp tiền.");
    }

    let query = "UPDATE wallet_topups SET status = 'expired' WHERE user_id = ? AND status = 'pending'";
    const params = [userId];

    if (topupCode) {
      query += " AND topup_code = ?";
      params.push(topupCode);
    }
    query += ";";

    const res = await db.prepare(query).bind(...params).run();

    return {
      success: true,
      cancelled: (res?.meta?.changes || 0) > 0,
      message: "Đã hủy phiên nạp tiền đang chờ thành công.",
    };
  }

  static async processTopupWebhook(db, env, providerCode, eventData) {
    const incomingAmount = parseStrictVndAmount(eventData?.amount);
    if (!Number.isSafeInteger(incomingAmount) || incomingAmount <= 0) {
      await PaymentEventsRepository.logReconciliation(db, {
        provider: providerCode,
        issueType: "amount_mismatch",
        receivedAmount: Number.isFinite(Number(eventData?.amount)) ? Math.trunc(Number(eventData.amount)) : 0,
        details: {
          rawEventId: eventData?.providerEventId || null,
          reference: eventData?.orderCode || null,
          reason: "Số tiền nạp ví không phải là số nguyên dương VND hợp lệ.",
        },
      });
      return {
        success: false,
        reconciliationLogged: true,
        error: "Số tiền nạp ví không hợp lệ.",
      };
    }

    const topup = await WalletRepository.findTopupByCode(db, eventData.orderCode);
    if (!topup) {
      await PaymentEventsRepository.logReconciliation(db, {
        provider: providerCode,
        issueType: "unknown_order",
        receivedAmount: incomingAmount,
        details: {
          rawEventId: eventData.providerEventId,
          reference: eventData.orderCode,
          metadata: eventData.rawMetadata,
        },
      });

      return {
        success: false,
        reconciliationLogged: true,
        error: `Không tìm thấy phiên nạp tiền cho mã "${eventData.orderCode}".`,
      };
    }

    if (topup.status === "completed") {
      // Tiền thật vẫn có thể về thêm lần nữa cho cùng memo (chuyển trùng/QR cũ). Phải kiểm tra
      // trùng lặp + ghi đối soát trước khi trả về, tuyệt đối không nuật im lặng tiền khách hàng.
      if (eventData.providerTransactionId) {
        const reusedTopupTx = await db.prepare(
          "SELECT id, topup_code FROM wallet_topups WHERE provider = ? AND provider_transaction_id = ? AND status = 'completed' AND id != ?;"
        ).bind(providerCode, eventData.providerTransactionId, topup.id).first();
        const reusedPaidTx = await db.prepare(
          "SELECT order_id FROM payment_transactions WHERE provider = ? AND provider_transaction_id = ? AND status IN ('paid', 'refunded');"
        ).bind(providerCode, eventData.providerTransactionId).first();
        const reusedPaidOrder = await db.prepare(
          "SELECT id, order_code FROM orders WHERE payment_reference = ? AND payment_status IN ('paid', 'refunded');"
        ).bind(eventData.providerTransactionId).first();

        if (reusedTopupTx || reusedPaidTx || reusedPaidOrder) {
          await PaymentEventsRepository.logReconciliation(db, {
            provider: providerCode,
            issueType: "duplicate_webhook",
            expectedAmount: topup.requested_amount,
            receivedAmount: incomingAmount,
            details: {
              note: `Giao dịch ${eventData.providerTransactionId} đến cho phiên nạp đã hoàn tất, nhưng mã GD đã bị dùng trước đó.`,
              completedTopupCode: topup.topup_code,
              existingTopupCode: reusedTopupTx?.topup_code || null,
              existingOrderId: reusedPaidTx?.order_id || reusedPaidOrder?.id || null,
              rawEventId: eventData.providerEventId,
            },
          });

          return {
            success: false,
            reconciliationLogged: true,
            error: "Mã giao dịch ngân hàng này đã được sử dụng cho một lượt nạp khác trước đó. Đã chuyển đối soát.",
          };
        }
      }

      await PaymentEventsRepository.logReconciliation(db, {
        provider: providerCode,
        issueType: incomingAmount > topup.requested_amount ? "overpaid" : "duplicate_webhook",
        expectedAmount: topup.requested_amount,
        receivedAmount: incomingAmount,
        details: {
          note: "Nhận thêm giao dịch cho phiên nạp tiền đã hoàn tất trước đó — cần hoàn tiền/điều chỉnh thủ công.",
          completedTopupCode: topup.topup_code,
          overage: incomingAmount > topup.requested_amount ? incomingAmount - topup.requested_amount : 0,
          providerTransactionId: eventData.providerTransactionId || null,
          rawEventId: eventData.providerEventId,
        },
      });

      // Idempotent replay: sự kiện lặp trên phiên đã hoàn tất là xử lý THÀNH CÔNG (no-op),
      // tiền không được ghi có lần hai nhưng đã được ghi vết đối soát ở trên.
      return {
        success: true,
        reconciliationLogged: true,
        alreadyProcessed: true,
        message: "Phiên nạp tiền này đã được ghi nhận trước đó. Giao dịch mới đã được chuyển sang đối soát.",
      };
    }

    if (topup.status === "failed" || topup.status === "expired") {
      await PaymentEventsRepository.logReconciliation(db, {
        provider: providerCode,
        issueType: "cancelled_order",
        expectedAmount: topup.requested_amount,
        receivedAmount: incomingAmount,
        details: {
          topupCode: topup.topup_code,
          status: topup.status,
          rawEventId: eventData.providerEventId,
        },
      });

      return {
        success: false,
        reconciliationLogged: true,
        error: `Phiên nạp tiền ${topup.topup_code} đã hết hạn hoặc bị hủy. Đã chuyển đối soát.`,
      };
    }

    // Ngăn chặn mã giao dịch ngân hàng đã được sử dụng cho một lượt nạp ví hoặc đơn hàng khác trước đó
    if (eventData.providerTransactionId) {
      const existingTopupTx = await db.prepare(
        "SELECT id, topup_code FROM wallet_topups WHERE provider = ? AND provider_transaction_id = ? AND status = 'completed' AND id != ?;"
      ).bind(providerCode, eventData.providerTransactionId, topup.id).first();

      const existingPaidTx = await db.prepare(
        "SELECT order_id FROM payment_transactions WHERE provider = ? AND provider_transaction_id = ? AND status IN ('paid', 'refunded');"
      ).bind(providerCode, eventData.providerTransactionId).first();

      const existingPaidOrder = await db.prepare(
        "SELECT id, order_code FROM orders WHERE payment_reference = ? AND payment_status IN ('paid', 'refunded');"
      ).bind(eventData.providerTransactionId).first();

      if (existingTopupTx || existingPaidTx || existingPaidOrder) {
        await PaymentEventsRepository.logReconciliation(db, {
          provider: providerCode,
          issueType: "duplicate_webhook",
          expectedAmount: topup.requested_amount,
          receivedAmount: incomingAmount,
          details: {
            note: `Mã giao dịch ngân hàng ${eventData.providerTransactionId} đã được sử dụng trước đó.`,
            existingTopupCode: existingTopupTx?.topup_code || null,
            existingOrderId: existingPaidTx?.order_id || existingPaidOrder?.id || null,
            existingOrderCode: existingPaidOrder?.order_code || null,
            attemptedTopupCode: topup.topup_code,
            rawEventId: eventData.providerEventId,
          },
        });

        return {
          success: false,
          reconciliationLogged: true,
          error: "Mã giao dịch ngân hàng này đã được sử dụng cho một đơn hàng hoặc lượt nạp ví khác trước đó.",
        };
      }
    }

    // Kiểm tra số tiền chuyển
    if (incomingAmount < topup.requested_amount) {
      await PaymentEventsRepository.logReconciliation(db, {
        provider: providerCode,
        issueType: "underpaid",
        expectedAmount: topup.requested_amount,
        receivedAmount: incomingAmount,
        details: {
          topupCode: topup.topup_code,
          shortage: topup.requested_amount - incomingAmount,
          rawEventId: eventData.providerEventId,
        },
      });

      return {
        success: false,
        reconciliationLogged: true,
        error: "Số tiền nạp ít hơn số tiền yêu cầu. Đã chuyển đối soát.",
      };
    }

    if (incomingAmount > topup.requested_amount) {
      await PaymentEventsRepository.logReconciliation(db, {
        provider: providerCode,
        issueType: "overpaid",
        expectedAmount: topup.requested_amount,
        receivedAmount: incomingAmount,
        details: {
          topupCode: topup.topup_code,
          overage: incomingAmount - topup.requested_amount,
          note: "Chỉ ghi có đúng số tiền đã yêu cầu; phần chênh lệch cần hoàn tiền thủ công qua đối soát.",
          rawEventId: eventData.providerEventId,
        },
      });
    }

    // Ghi có CHỈ đúng số tiền đã yêu cầu (requested_amount đã được validate min/max khi tạo phiên).
    // Không ghi có toàn bộ incomingAmount — tránh né giới hạn max_topup_amount bằng chuyển vượt số tiền.
    const creditAmount = topup.requested_amount;

    // Kiểm tra ví khách hàng trước khi ghi sổ cái
    const wallet = await WalletRepository.findOrCreateWallet(db, topup.user_id);
    if (wallet.status !== "active") {
      await PaymentEventsRepository.logReconciliation(db, {
        provider: providerCode,
        issueType: "cancelled_order",
        expectedAmount: topup.requested_amount,
        receivedAmount: incomingAmount,
        details: {
          topupCode: topup.topup_code,
          walletStatus: wallet.status,
          note: "Nhận tiền nạp cho tài khoản ví đang bị khóa.",
          rawEventId: eventData.providerEventId,
        },
      });

      return {
        success: false,
        reconciliationLogged: true,
        error: `Ví người dùng hiện đang ở trạng thái ${wallet.status}. Đã chuyển đối soát.`,
      };
    }

    const now = new Date().toISOString();
    const idempotencyKey = `topup_${topup.id}`;

    // Cập nhật trạng thái topup với ràng buộc điều kiện (nếu không còn ở pending, SET NULL sẽ gây lỗi constraint để rollback)
    const updateTopupStmt = db.prepare(`
      UPDATE wallet_topups
      SET status = CASE WHEN status = 'pending' THEN 'completed' ELSE NULL END,
          received_amount = ?,
          provider_transaction_id = ?,
          paid_at = ?
      WHERE id = ?;
    `).bind(incomingAmount, eventData.providerTransactionId || null, now, topup.id);

    const builtAudit = buildAdminAuditStatement(db, {
      adminUserId: null,
      action: "wallet.topup_success",
      resourceType: "wallet",
      resourceId: wallet.id,
      details: {
        topup_code: topup.topup_code,
        user_id: topup.user_id,
        amount: incomingAmount,
        provider: providerCode,
        provider_transaction_id: eventData.providerTransactionId || null,
      },
    });

    const extraStmts = [updateTopupStmt];
    if (builtAudit?.statement) {
      extraStmts.push(builtAudit.statement);
    }

    let ledgerEntry;
    try {
      ledgerEntry = await WalletRepository.recordLedgerMutation(db, {
        walletId: wallet.id,
        userId: topup.user_id,
        entryType: "topup",
        amount: creditAmount,
        referenceType: "topup",
        referenceId: topup.topup_code,
        idempotencyKey,
        actorId: null,
        reason: `Nạp tiền tự động qua ${providerCode.toUpperCase()} (GD: ${eventData.providerTransactionId || "N/A"})`,
        metadata: {
          provider: providerCode,
          providerEventId: eventData.providerEventId,
          providerTransactionId: eventData.providerTransactionId || null,
        },
      }, extraStmts);
    } catch (err) {
      const msg = String(err?.message || "");
      if (
        err?.code === "DUPLICATE_LEDGER_IDEMPOTENCY_KEY" ||
        msg.includes("wallet_ledger_entries.idempotency_key")
      ) {
        return {
          success: true,
          alreadyProcessed: true,
          message: "Phiên nạp tiền này đã được ghi nhận trước đó.",
        };
      }

      if (msg.includes("uq_wallet_topups_provider_txid_completed")) {
        await PaymentEventsRepository.logReconciliation(db, {
          provider: providerCode,
          issueType: "duplicate_webhook",
          expectedAmount: topup.requested_amount,
          receivedAmount: incomingAmount,
          details: {
            topupCode: topup.topup_code,
            providerTransactionId: eventData.providerTransactionId,
            rawEventId: eventData.providerEventId,
          },
        });
        return {
          success: false,
          reconciliationLogged: true,
          error: "Mã giao dịch ngân hàng này đã được sử dụng cho một lượt nạp ví khác.",
        };
      }

      if (msg.includes("NOT NULL constraint failed") && msg.includes("wallet_topups.status")) {
        const latestTopup = await db.prepare("SELECT status FROM wallet_topups WHERE id = ?;").bind(topup.id).first();
        if (latestTopup?.status === "completed") {
          return {
            success: true,
            alreadyProcessed: true,
            message: "Phiên nạp tiền này đã được ghi nhận trước đó.",
          };
        }

        await PaymentEventsRepository.logReconciliation(db, {
          provider: providerCode,
          issueType: "cancelled_order",
          expectedAmount: topup.requested_amount,
          receivedAmount: incomingAmount,
          details: {
            topupCode: topup.topup_code,
            status: latestTopup?.status || "unknown",
            rawEventId: eventData.providerEventId,
            note: "Phiên nạp tiền hết hạn hoặc bị hủy đồng thời khi nhận webhook.",
          },
        });

        return {
          success: false,
          reconciliationLogged: true,
          error: `Phiên nạp tiền ${topup.topup_code} đã thay đổi trạng thái (${latestTopup?.status || "expired"}). Đã chuyển đối soát.`,
        };
      }

      throw mapDatabaseFailure(err, "Không thể ghi nhận nạp tiền ví do lỗi cơ sở dữ liệu.");
    }

    return {
      success: true,
      message: `Nạp thành công ${creditAmount.toLocaleString("vi-VN")} VND vào ví.`,
      topupCode: topup.topup_code,
      newBalance: ledgerEntry.balance_after,
    };
  }

  /**
   * Thanh toán đơn hàng trực tiếp bằng số dư ví.
   *
   * @param {D1Database} db
   * @param {Object} input
   * @param {string} input.userId
   * @param {string} input.orderCode
   * @returns {Promise<Object>}
   */
  static async payOrderWithWallet(db, maybeOptionsOrUserId, maybeOrderIdOrCode, maybeEnv = null) {
    let userId;
    let orderCode;
    let orderId;
    let env = maybeEnv;

    if (maybeOptionsOrUserId && typeof maybeOptionsOrUserId === "object") {
      userId = maybeOptionsOrUserId.userId;
      orderCode = maybeOptionsOrUserId.orderCode;
      orderId = maybeOptionsOrUserId.orderId || maybeOptionsOrUserId.id;
      env = maybeOptionsOrUserId.env || env;
    } else {
      userId = maybeOptionsOrUserId;
      if (typeof maybeOrderIdOrCode === "string") {
        if (maybeOrderIdOrCode.startsWith("ORD-") || maybeOrderIdOrCode.startsWith("ZEV-")) {
          orderCode = maybeOrderIdOrCode;
        } else {
          orderId = maybeOrderIdOrCode;
        }
      }
    }

    if (!userId) {
      throw new UnauthorizedError("Vui lòng đăng nhập để thanh toán bằng ví.");
    }

    let order = null;
    if (orderCode) {
      const cleanCode = sanitizeString(orderCode)?.toUpperCase();
      if (!cleanCode) {
        throw new ValidationError("Mã đơn hàng không hợp lệ.", { field: "orderCode" });
      }
      order = await db.prepare("SELECT * FROM orders WHERE order_code = ?;").bind(cleanCode).first();
    } else if (orderId) {
      order = await db.prepare("SELECT * FROM orders WHERE id = ?;").bind(orderId).first();
    } else {
      throw new ValidationError("Mã đơn hàng không hợp lệ.", { field: "orderCode" });
    }

    if (!order) {
      throw new NotFoundError("Không tìm thấy đơn hàng.");
    }

    // Bắt buộc đơn hàng thuộc đúng chủ sở hữu tài khoản ví (chặn thanh toán hộ đơn khách vãng lai hoặc đơn người khác)
    if (!order.user_id || order.user_id !== userId) {
      throw new UnauthorizedError("Bạn không có quyền thanh toán cho đơn hàng này.");
    }

    if (order.payment_status === "paid") {
      throw new ConflictError("Đơn hàng này đã được thanh toán trước đó.");
    }

    if (order.order_status === "cancelled" || order.order_status === "refunded" || order.payment_status === "refunded") {
      throw new ValidationError("Không thể thanh toán đơn hàng đã hủy hoặc hoàn tiền.");
    }

    if (!Number.isSafeInteger(order.total_amount) || order.total_amount <= 0) {
      throw new ValidationError("Tổng giá trị đơn hàng không hợp lệ để thanh toán bằng ví.");
    }

    const wallet = await WalletRepository.findOrCreateWallet(db, userId);
    if (wallet.status !== "active") {
      throw new ValidationError("Ví của bạn hiện đang bị tạm khóa.");
    }

    if (wallet.balance < order.total_amount) {
      throw new ValidationError(
        `Số dư ví (${wallet.balance.toLocaleString("vi-VN")} VND) không đủ để thanh toán đơn hàng (${order.total_amount.toLocaleString("vi-VN")} VND). Vui lòng nạp thêm tiền vào ví.`,
        { code: "INSUFFICIENT_BALANCE" }
      );
    }

    const now = new Date().toISOString();
    const idempotencyKey = `wallet_pay_order_${order.id}`;
    const newOrderStatus = order.order_status === "pending" ? "processing" : order.order_status;
    const paymentRef = `WALLET_${wallet.id}_${order.id}`;

    // Cập nhật đơn hàng sang paid nguyên tử: kiểm tra cả payment_status = 'unpaid' VÀ order_status NOT IN ('cancelled', 'refunded')
    const updateOrderStmt = db.prepare(`
      UPDATE orders
      SET payment_status = CASE
            WHEN payment_status = 'unpaid' AND order_status NOT IN ('cancelled', 'refunded') THEN 'paid'
            ELSE NULL
          END,
          payment_method = 'wallet',
          payment_reference = ?,
          paid_at = ?,
          order_status = CASE WHEN order_status = 'pending' THEN 'processing' ELSE order_status END,
          updated_at = ?
      WHERE id = ?;
    `).bind(paymentRef, now, now, order.id);

    const closePendingTxStmt = db.prepare(`
      UPDATE payment_transactions
      SET status = 'failed',
          failed_reason = 'Đơn hàng đã được thanh toán bằng số dư ví.',
          updated_at = ?
      WHERE order_id = ? AND status = 'pending';
    `).bind(now, order.id);

    const snapshotDeliveryStmt = db.prepare(`
      UPDATE order_items
      SET delivery_content_snapshot = (
        SELECT pd.delivery_content
        FROM product_deliveries pd
        WHERE pd.product_id = order_items.product_id
      )
      WHERE order_id = ?
        AND delivery_content_snapshot IS NULL
        AND product_id IS NOT NULL;
    `).bind(order.id);

    const deliverKeysStmt = db.prepare(`
      UPDATE product_key_inventory
      SET status = 'delivered',
          delivered_at = ?
      WHERE order_id = ? AND status = 'reserved';
    `).bind(now, order.id);

    const deliverBlindboxStmt = db.prepare(`
      UPDATE product_blindbox_items
      SET status = 'delivered',
          delivered_at = ?
      WHERE order_id = ? AND status = 'reserved';
    `).bind(now, order.id);

    const historyStmt = db.prepare(`
      INSERT INTO order_status_history (id, order_id, old_status, new_status, changed_by, note, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?);
    `).bind(
      generateId("osh_"),
      order.id,
      order.order_status,
      newOrderStatus,
      userId,
      "Thanh toán đơn hàng thành công bằng số dư ví ZevX.",
      now
    );

    const extraStmts = [updateOrderStmt, closePendingTxStmt, snapshotDeliveryStmt, deliverKeysStmt, deliverBlindboxStmt, historyStmt];

    const items = await db.prepare("SELECT product_id, quantity FROM order_items WHERE order_id = ?;").bind(order.id).all();
    if (order.order_channel !== "wholesale") {
      for (const it of (items?.results || [])) {
        if (it.product_id && it.quantity > 0) {
          extraStmts.push(
            db.prepare("UPDATE products SET sold_count = sold_count + ? WHERE id = ?;").bind(it.quantity, it.product_id)
          );
        }
      }
    }

    // Đồng bộ trạng thái đơn dịch vụ liên kết từ awaiting_payment -> queued
    const serviceJobs = await db
      .prepare("SELECT id FROM service_orders WHERE order_id = ? AND fulfillment_status = 'awaiting_payment';")
      .bind(order.id)
      .all();
    for (const job of (serviceJobs?.results || [])) {
      extraStmts.push(
        db.prepare(`
          UPDATE service_orders
          SET fulfillment_status = 'queued',
              updated_at = ?
          WHERE id = ? AND fulfillment_status = 'awaiting_payment';
        `).bind(now, job.id),
        db.prepare(`
          INSERT INTO service_job_history (id, job_id, previous_status, new_status, changed_by, changed_by_name, note, is_public, created_at)
          VALUES (?, ?, 'awaiting_payment', 'queued', ?, 'Hệ thống (Ví ZevX)', 'Đã thanh toán bằng số dư ví, chuyển vào hàng đợi xử lý.', 1, ?);
        `).bind(generateId("sjh_"), job.id, userId, now)
      );
    }

    const builtAudit = buildAdminAuditStatement(db, {
      adminUserId: null,
      action: "wallet.order_payment",
      resourceType: "order",
      resourceId: order.id,
      details: {
        order_code: order.order_code,
        wallet_id: wallet.id,
        user_id: userId,
        amount: order.total_amount,
      },
    });
    if (builtAudit?.statement) {
      extraStmts.push(builtAudit.statement);
    }

    // Tạo fulfillment jobs nguyên tử trong cùng transaction ví -> đơn paid
    const fulfillmentJobStmts = await FulfillmentJobsRepository.buildEnqueueStatementsForOrder(
      db,
      order.id,
      { now }
    );
    extraStmts.push(...fulfillmentJobStmts);

    let ledgerEntry;
    try {
      ledgerEntry = await WalletRepository.recordLedgerMutation(db, {
        walletId: wallet.id,
        userId,
        entryType: "order_payment",
        amount: -order.total_amount,
        referenceType: "order",
        referenceId: order.order_code,
        idempotencyKey,
        actorId: userId,
        reason: `Thanh toán đơn hàng ${order.order_code}`,
        metadata: {
          orderId: order.id,
          orderCode: order.order_code,
        },
      }, extraStmts);
    } catch (err) {
      const msg = String(err?.message || "");
      if (
        err?.code === "DUPLICATE_LEDGER_IDEMPOTENCY_KEY" ||
        (msg.includes("NOT NULL constraint failed") && msg.includes("orders.payment_status"))
      ) {
        throw new ConflictError("Đơn hàng này đã được thanh toán hoặc không ở trạng thái hợp lệ để thanh toán.");
      }
      if (err instanceof ValidationError || err instanceof ConflictError) {
        throw err;
      }
      throw mapDatabaseFailure(err, "Không thể xử lý thanh toán bằng ví do lỗi cơ sở dữ liệu.");
    }

    // Kích hoạt xử lý hàng đợi bàn giao ngay (best-effort inline; job bền vững đã nằm trong D1)
    await FulfillmentQueueService.processOrderJobs(db, order.id, {
      env,
      owner: "wallet_inline",
    }).catch((qErr) => {
      console.error("Wallet fulfillment inline error:", qErr?.message || qErr);
    });

    return {
      success: true,
      orderCode: order.order_code,
      paymentStatus: "paid",
      orderStatus: newOrderStatus,
      newWalletBalance: ledgerEntry.balance_after,
      message: "Thanh toán đơn hàng bằng ví thành công.",
    };
  }
}
