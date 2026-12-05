/**
 * Service xử lý nghiệp vụ Thanh toán Tự động (Payment Service).
 *
 * Tiêu chuẩn an toàn cốt lõi:
 * - Kiến trúc Adapter đa nhà cung cấp (SePay, PayOS, MoMo, Manual).
 * - Xác minh chữ ký số/token cho 100% Webhook đến.
 * - Chống tấn công Replay Attack và Duplicate Webhook bằng payment_events + CAS lease nguyên tử (bao gồm cả nạp ví ZXT-).
 * - Kiểm tra số tiền nghiêm ngặt (Amount Verification) ở tầng server; không bao giờ tin dữ liệu client.
 * - Tự động đối soát và phát hiện bất thường (Underpaid, Overpaid, Cancelled Order, Unknown Order).
 * - Cập nhật trạng thái thanh toán nguyên tử (Atomic D1 Batch) kèm snapshot bàn giao, tiến trình đơn dịch vụ và nhật ký kiểm toán.
 */

import { PaymentsRepository } from "../db/payments.repository.js";
import { PaymentEventsRepository } from "../db/payment-events.repository.js";
import { FulfillmentJobsRepository } from "../db/fulfillment-jobs.repository.js";
import { FulfillmentQueueService } from "./fulfillment-queue.service.js";
import { PaymentFactory } from "../payments/payment.factory.js";
import { sha256, generateId, timingSafeEqual } from "../lib/crypto.js";
import { WalletService } from "./wallet.service.js";
import { buildAdminAuditStatement } from "../lib/audit.js";
import { sanitizeSameOriginUrl } from "../lib/http.js";
import {
  ValidationError,
  NotFoundError,
  ConflictError,
  UnauthorizedError,
  ServiceUnavailableError,
  mapDatabaseFailure,
} from "../lib/errors.js";
import { sanitizeString } from "../lib/validation.js";
import { OrderExpiryService } from "./order-expiry.service.js";

const STUCK_EVENT_TIMEOUT_MS = 120000;

/**
 * Resolve the only trusted public origin used for provider redirects and IPN callbacks.
 * Prefer an explicitly configured canonical origin; otherwise use the origin of the
 * current same-origin API request. Production always requires HTTPS.
 */
export function resolvePaymentPublicOrigin(env, requestOrigin) {
  const configuredOrigin = String(env?.PUBLIC_ORIGIN || requestOrigin || "").trim();
  if (!configuredOrigin) {
    throw new ServiceUnavailableError(
      "Chưa xác định được tên miền HTTPS của cửa hàng. Vui lòng cấu hình PUBLIC_ORIGIN.",
      "PUBLIC_ORIGIN_NOT_CONFIGURED"
    );
  }

  let parsed;
  try {
    parsed = new URL(configuredOrigin);
  } catch {
    throw new ValidationError("PUBLIC_ORIGIN không phải URL hợp lệ.");
  }

  const localHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);
  const isLocalDevelopment = String(env?.APP_ENV || "").toLowerCase() !== "production" &&
    localHosts.has(parsed.hostname);
  if (
    parsed.username ||
    parsed.password ||
    parsed.pathname !== "/" ||
    parsed.search ||
    parsed.hash ||
    (parsed.protocol !== "https:" && !(isLocalDevelopment && parsed.protocol === "http:"))
  ) {
    throw new ValidationError("PUBLIC_ORIGIN phải là HTTPS origin hợp lệ của cửa hàng.");
  }

  return parsed.origin;
}

export class PaymentService {
  /**
   * Tạo phiên thanh toán cho đơn hàng.
   *
   * @param {D1Database} db
   * @param {Record<string, any>} env
   * @param {Object} input
   * @returns {Promise<Object>}
   */
  static async createPaymentSession(db, env, {
    orderCode,
    providerCode,
    returnUrl,
    cancelUrl,
    currentUser,
    accessToken,
    requestOrigin,
  }) {
    const cleanCode = sanitizeString(orderCode)?.toUpperCase();
    if (!cleanCode) {
      throw new ValidationError("Mã đơn hàng không được để trống.", { field: "orderCode" });
    }

    // Lazy sweep: giải phóng các đơn pending quá hạn (tránh kho bị khóa vĩnh viễn bởi đơn zombie).
    // Fail-open: lỗi quét dọn không bao giờ chặn luồng thanh toán chính.
    await OrderExpiryService.expireStaleOrders(db, { olderThanMinutes: 60, limit: 10 }).catch(() => {});

    const order = await db.prepare("SELECT * FROM orders WHERE order_code = ?;").bind(cleanCode).first();
    if (!order) {
      throw new NotFoundError(`Không tìm thấy đơn hàng ${cleanCode}.`);
    }

    // Kiểm tra quyền sở hữu đơn hàng (Chống IDOR khi có ngữ cảnh xác thực)
    if (currentUser !== undefined || accessToken !== undefined) {
      let isAuthorized = false;
      if (currentUser && (currentUser.role === "admin" || currentUser.role === "super_admin")) {
        isAuthorized = true;
      }
      if (!isAuthorized && currentUser && order.user_id && currentUser.id === order.user_id) {
        isAuthorized = true;
      }
      if (!isAuthorized && accessToken && order.access_token_hash) {
        const candidateHash = await sha256(accessToken);
        if (timingSafeEqual(candidateHash, order.access_token_hash)) {
          isAuthorized = true;
        }
      }
      if (order.user_id && !isAuthorized) {
        throw new UnauthorizedError("Bạn không có quyền khởi tạo phiên thanh toán cho đơn hàng này.");
      }
      if (!order.user_id && order.access_token_hash && !isAuthorized) {
        throw new UnauthorizedError("Vui lòng cung cấp mã token đơn hàng hợp lệ (X-Order-Token).");
      }
    }

    if (order.payment_status === "paid") {
      throw new ConflictError("Đơn hàng này đã được thanh toán thành công trước đó.");
    }

    if (order.order_status === "cancelled") {
      throw new ValidationError("Không thể tạo phiên thanh toán cho đơn hàng đã bị hủy.");
    }

    if (order.order_status === "refunded" || order.payment_status === "refunded") {
      throw new ValidationError("Đơn hàng đã được hoàn tiền, không thể tiếp tục thanh toán.");
    }

    const requestedCode = String(providerCode || "").trim().toLowerCase();
    let provider;
    if (!requestedCode || requestedCode === "wallet" || requestedCode === "manual" || requestedCode === "bank_transfer") {
      provider = PaymentFactory.getActiveProvider(env);
    } else {
      provider = PaymentFactory.getProvider(requestedCode);
    }

    if (!provider.isConfigured(env)) {
      throw new ServiceUnavailableError(
        "Phương thức thanh toán đã chọn chưa được cấu hình hợp lệ. Vui lòng chọn phương thức khác.",
        "PAYMENT_PROVIDER_NOT_CONFIGURED"
      );
    }

    const buildSession = (transaction) => {
      let metadata = {};
      try {
        metadata = transaction.raw_metadata ? JSON.parse(transaction.raw_metadata) : {};
      } catch {
        metadata = {};
      }
      if (!transaction.qr_code_url && !transaction.payment_url && !metadata.bankAccount) {
        throw new ConflictError(
          "Phiên thanh toán cho đơn hàng đang được khởi tạo. Vui lòng không nhấn tạo QR liên tục; hãy tải lại sau ít giây."
        );
      }
      return {
        transactionId: transaction.id,
        orderCode: order.order_code,
        amount: transaction.amount,
        currency: transaction.currency || "VND",
        provider: transaction.provider,
        providerName: PaymentFactory.getProvider(transaction.provider).name,
        paymentUrl: transaction.payment_url || null,
        qrCodeUrl: transaction.qr_code_url || null,
        instructions: metadata.instructions || null,
        bankAccount: metadata.bankAccount || null,
        status: transaction.status,
      };
    };

    // Chặn thử lại liên tục sau một lần provider trả lỗi rõ ràng.
    const latestAttempt = await PaymentsRepository.findLatestForOrder(db, order.id);
    if (latestAttempt?.status === "failed") {
      const failedAt = Date.parse(latestAttempt.updated_at || latestAttempt.created_at || "");
      if (Number.isFinite(failedAt) && Date.now() - failedAt < 30000) {
        throw new ConflictError(
          "Lần khởi tạo thanh toán gần nhất chưa thành công. Vui lòng đợi 30 giây trước khi thử lại để tránh tạo giao dịch trùng."
        );
      }
    }

    // Tái sử dụng phiên pending thay vì gọi cổng thanh toán mỗi lần tải lại trang.
    const existingPending = await PaymentsRepository.findPendingForOrder(db, order.id);
    if (existingPending) {
      let metadata = {};
      try {
        metadata = existingPending.raw_metadata ? JSON.parse(existingPending.raw_metadata) : {};
      } catch {
        metadata = {};
      }
      const hasDetails = Boolean(existingPending.qr_code_url || existingPending.payment_url || metadata.bankAccount);

      if (!hasDetails) {
        const createdAt = Date.parse(existingPending.created_at || "");
        const ageMs = Number.isFinite(createdAt) ? Date.now() - createdAt : Infinity;
        if (ageMs < 30000) {
          throw new ConflictError(
            "Phiên thanh toán cho đơn hàng đang được khởi tạo. Vui lòng không nhấn tạo QR liên tục; hãy tải lại sau ít giây."
          );
        }
        await PaymentsRepository.updateTransactionStatus(db, existingPending.id, {
          status: "failed",
          failedReason: "Phiên thanh toán quá thời gian chờ (gateway timeout) khi khởi tạo.",
        });
      } else {
        if (existingPending.provider !== provider.code ||
            Number(existingPending.amount) !== Number(order.total_amount)) {
          throw new ConflictError(
            "Đơn hàng đã có một phiên thanh toán đang chờ bằng phương thức khác. Vui lòng dùng phiên hiện tại hoặc liên hệ hỗ trợ trước khi đổi phương thức."
          );
        }
        return buildSession(existingPending);
      }
    }

    // Resolve the return origin only after all current-order and pending-session
    // checks. Existing sessions are returned above without needing a new redirect
    // origin, and attempts to switch provider remain a 409 even when misconfigured.
    // SePay/manual bank transfer does not redirect to the storefront.
    const needsPublicOrigin = ["payos", "momo"].includes(provider.code);
    const allowedOrigin = needsPublicOrigin
      ? resolvePaymentPublicOrigin(env, requestOrigin)
      : null;
    const safeReturnUrl = needsPublicOrigin
      ? sanitizeSameOriginUrl(returnUrl, allowedOrigin, null)
      : null;
    const safeCancelUrl = needsPublicOrigin
      ? sanitizeSameOriginUrl(cancelUrl, allowedOrigin, null)
      : null;

    // Reserve trước khi gọi gateway; unique partial index chặn request đồng thời.
    let reservation;
    try {
      reservation = await PaymentsRepository.createTransaction(db, {
        orderId: order.id,
        provider: provider.code,
        amount: order.total_amount,
        currency: "VND",
        paymentReference: order.order_code,
      });
    } catch (error) {
      const concurrentPending = await PaymentsRepository.findPendingForOrder(db, order.id);
      if (concurrentPending) {
        if (concurrentPending.provider !== provider.code ||
            Number(concurrentPending.amount) !== Number(order.total_amount)) {
          throw new ConflictError("Đơn hàng đang có phiên thanh toán khác. Vui lòng không tạo thêm QR.");
        }
        return buildSession(concurrentPending);
      }
      throw mapDatabaseFailure(error, "Không thể tạo phiên thanh toán do lỗi cơ sở dữ liệu.");
    }

    let transaction;
    try {
      const paymentInfo = await provider.createPayment({
        order,
        returnUrl: safeReturnUrl,
        cancelUrl: safeCancelUrl,
        publicOrigin: allowedOrigin,
        env,
      });
      if (!paymentInfo?.qrCodeUrl && !paymentInfo?.paymentUrl && !paymentInfo?.bankAccount) {
        throw new ServiceUnavailableError(
          "Cổng thanh toán không trả về QR hoặc liên kết hợp lệ. Vui lòng thử lại sau.",
          "EMPTY_PAYMENT_SESSION"
        );
      }

      const metadata = {
        ...(paymentInfo.metadata && typeof paymentInfo.metadata === "object" ? paymentInfo.metadata : {}),
        instructions: paymentInfo.instructions || null,
        bankAccount: paymentInfo.bankAccount || null,
      };
      transaction = await PaymentsRepository.updatePaymentDetails(db, reservation.id, {
        providerOrderCode: paymentInfo.providerOrderCode || null,
        paymentUrl: paymentInfo.paymentUrl || null,
        qrCodeUrl: paymentInfo.qrCodeUrl || null,
        metadata,
      });
      if (!transaction) {
        throw new ConflictError("Phiên thanh toán đã thay đổi trạng thái. Vui lòng tải lại đơn hàng.");
      }
    } catch (error) {
      const outcomeUnknown = [
        "PAYOS_OUTCOME_UNKNOWN",
        "MOMO_OUTCOME_UNKNOWN",
      ].includes(error?.code);

      if (!outcomeUnknown) {
        try {
          await PaymentsRepository.updateTransactionStatus(db, reservation.id, {
            status: "failed",
            failedReason: String(error?.message || "Payment provider error").slice(0, 500),
          });
        } catch {
          // Giữ nguyên lỗi gốc để không che mất thông tin chẩn đoán.
        }
      }
      throw error;
    }

    if (order.payment_method !== provider.code) {
      const now = new Date().toISOString();
      await db.prepare("UPDATE orders SET payment_method = ?, updated_at = ? WHERE id = ?;")
        .bind(provider.code, now, order.id).run();
    }

    return buildSession(transaction);
  }

  /**
   * Xử lý Webhook thanh toán gửi đến từ nhà cung cấp (SePay, PayOS, MoMo).
   *
   * @param {D1Database} db
   * @param {Record<string, any>} env
   * @param {string} providerCode 'sepay' | 'payos' | 'momo'
   * @param {Object} requestData
   * @param {Headers} requestData.headers
   * @param {string} requestData.rawBody
   * @returns {Promise<Object>}
   */
  static async processWebhook(db, env, providerCode, { headers, rawBody }) {
    const provider = PaymentFactory.getProvider(providerCode);

    // 1. Tính toán mã băm SHA-256 của raw payload để nhận diện lặp sự kiện
    const payloadHash = await sha256(rawBody || "");

    // 2. Parse dữ liệu JSON
    let parsedBody = {};
    try {
      parsedBody = rawBody ? JSON.parse(rawBody) : {};
      if (!parsedBody || typeof parsedBody !== "object") {
        throw new ValidationError("Webhook payload không phải là đối tượng JSON hợp lệ.");
      }
    } catch (err) {
      if (err instanceof ValidationError) throw err;
      throw new ValidationError("Webhook payload không phải là JSON hợp lệ.");
    }

    // 3. Xác minh chữ ký số / Token bí mật từ nhà cung cấp
    const verifyResult = await provider.verifyWebhook({
      headers,
      rawBody,
      parsedBody,
      env,
    });

    if (!verifyResult.isValid) {
      throw new UnauthorizedError(verifyResult.error || "Chữ ký số hoặc mã xác thực Webhook không hợp lệ.");
    }

    // 4. Chuẩn hóa dữ liệu sự kiện từ payload
    const eventData = provider.parseWebhookPayload(parsedBody, headers, env);

    // Fail-closed guard: Nếu không phải giao dịch thành công (ví dụ transferType !== 'in', amount <= 0, mã đơn không hợp lệ, sai tài khoản)
    if (!eventData.isSuccess || !Number.isSafeInteger(eventData.amount) || eventData.amount <= 0 || !eventData.orderCode) {
      let issueType = "amount_mismatch";
      if (!eventData.orderCode || eventData.referenceType === "unknown") {
        issueType = "unknown_order";
      } else if (eventData.currencyMismatch) {
        issueType = "currency_mismatch";
      } else if (eventData.amountInvalid || (eventData.transferType !== "in" && eventData.transferType !== "incoming")) {
        issueType = "amount_mismatch";
      }

      await PaymentEventsRepository.logReconciliation(db, {
        provider: provider.code,
        issueType,
        receivedAmount: Number.isSafeInteger(eventData.amount) ? eventData.amount : 0,
        details: {
          rawEventId: eventData.providerEventId,
          transferType: eventData.transferType || "unknown",
          orderCode: eventData.orderCode || null,
          metadata: eventData.rawMetadata,
        },
      });

      return {
        success: false,
        reconciliationLogged: true,
        error: "Giao dịch không hợp lệ (chiều giao dịch, số tiền, tài khoản hoặc mã đối soát không đáp ứng điều kiện).",
      };
    }

    // 5. Chống Replay Attack & Duplicate Webhook Đa Lớp với CAS Lease thống nhất (cho cả Order & Wallet Topup!)
    let existingEvent = await PaymentEventsRepository.findEvent(db, provider.code, eventData.providerEventId);
    if (!existingEvent && payloadHash) {
      existingEvent = await PaymentEventsRepository.findEventByPayloadHash(db, payloadHash);
    }

    let eventRecord = null;
    if (existingEvent) {
      if (existingEvent.processing_status === "completed") {
        return {
          success: true,
          alreadyProcessed: true,
          message: "Sự kiện thanh toán này đã được ghi nhận thành công trước đó (Idempotent).",
          orderCode: eventData.orderCode,
        };
      }

      if (existingEvent.processing_status === "processing") {
        const receivedAt = Date.parse(existingEvent.received_at || "");
        const isStuck = Number.isFinite(receivedAt) && Date.now() - receivedAt > STUCK_EVENT_TIMEOUT_MS;
        if (!isStuck) {
          return {
            success: true,
            processing: true,
            message: "Sự kiện đang trong tiến trình xử lý.",
          };
        }

        const staleBeforeIso = new Date(Date.now() - STUCK_EVENT_TIMEOUT_MS).toISOString();
        eventRecord = await PaymentEventsRepository.claimEventLease(db, existingEvent.id, {
          previousStatus: "processing",
          staleBeforeIso,
        });
      } else {
        // previousStatus === 'failed' -> cấp quyền retry nguyên tử cho đúng 1 worker
        eventRecord = await PaymentEventsRepository.claimEventLease(db, existingEvent.id, {
          previousStatus: existingEvent.processing_status,
        });
      }

      if (!eventRecord) {
        const refreshed = await PaymentEventsRepository.findEvent(db, provider.code, eventData.providerEventId);
        if (refreshed?.processing_status === "completed") {
          return {
            success: true,
            alreadyProcessed: true,
            message: "Sự kiện thanh toán này đã được ghi nhận thành công trước đó (Idempotent).",
            orderCode: eventData.orderCode,
          };
        }
        return {
          success: true,
          processing: true,
          message: "Sự kiện đã được tiến trình khác tiếp nhận xử lý.",
        };
      }
    } else {
      try {
        eventRecord = await PaymentEventsRepository.createEvent(db, {
          provider: provider.code,
          providerEventId: eventData.providerEventId,
          eventType: eventData.eventType,
          payloadHash,
        });
      } catch (err) {
        const msg = String(err?.message || "");
        if (msg.includes("UNIQUE constraint failed") || msg.includes("uq_payment_event") || msg.includes("SQLITE_CONSTRAINT")) {
          const concurrent =
            (await PaymentEventsRepository.findEvent(db, provider.code, eventData.providerEventId)) ||
            (payloadHash ? await PaymentEventsRepository.findEventByPayloadHash(db, payloadHash) : null);
          if (concurrent?.processing_status === "completed") {
            return {
              success: true,
              alreadyProcessed: true,
              message: "Sự kiện đồng thời đã được xử lý hoàn tất.",
              orderCode: eventData.orderCode,
            };
          }
          return {
            success: true,
            processing: true,
            message: "Sự kiện đồng thời đang được xử lý.",
          };
        }
        throw mapDatabaseFailure(err, "Không thể ghi nhận sự kiện thanh toán vào cơ sở dữ liệu.");
      }
    }

    try {
      // Nếu đây là giao dịch nạp ví (mã ZXT- hoặc referenceType === 'wallet_topup')
      if (eventData.referenceType === "wallet_topup" || eventData.orderCode?.startsWith("ZXT-")) {
        const topupResult = await WalletService.processTopupWebhook(db, env, provider.code, eventData);
        await PaymentEventsRepository.updateEventStatus(db, eventRecord.id, {
          processingStatus: topupResult.success ? "completed" : "failed",
          errorMessage: topupResult.success ? null : (topupResult.error || "Xử lý nạp ví không thành công."),
        });
        return topupResult;
      }

      // 6. Tìm kiếm đơn hàng trong D1 theo mã đối soát / mã đơn hàng (hỗ trợ cả mã có/không có dấu gạch ngang)
      const cleanSearchCode = (eventData.orderCode || "").replace(/-/g, "");
      const order = await db.prepare(
        "SELECT * FROM orders WHERE order_code = ? OR payment_reference = ? OR REPLACE(order_code, '-', '') = ?;"
      ).bind(eventData.orderCode, eventData.orderCode, cleanSearchCode).first();

      if (!order) {
        await PaymentEventsRepository.logReconciliation(db, {
          provider: provider.code,
          issueType: "unknown_order",
          receivedAmount: eventData.amount,
          details: {
            rawEventId: eventData.providerEventId,
            orderCode: eventData.orderCode,
            metadata: eventData.rawMetadata,
          },
        });

        await PaymentEventsRepository.updateEventStatus(db, eventRecord.id, {
          processingStatus: "failed",
          errorMessage: `Không tìm thấy đơn hàng tương ứng với mã "${eventData.orderCode}".`,
        });

        return {
          success: false,
          reconciliationLogged: true,
          error: `Không tìm thấy đơn hàng "${eventData.orderCode}". Đã ghi nhận vào hệ thống đối soát.`,
        };
      }

      // 7. Kiểm tra trạng thái đơn hàng hiện tại (chặn cả cancelled và refunded)
      if (order.order_status === "cancelled" || order.order_status === "refunded" || order.payment_status === "refunded") {
        await PaymentEventsRepository.logReconciliation(db, {
          orderId: order.id,
          provider: provider.code,
          issueType: "cancelled_order",
          expectedAmount: order.total_amount,
          receivedAmount: eventData.amount,
          details: {
            note: `Nhận tiền cho đơn hàng đã ở trạng thái ${order.order_status}.`,
            rawEventId: eventData.providerEventId,
          },
        });

        await PaymentEventsRepository.updateEventStatus(db, eventRecord.id, {
          processingStatus: "failed",
          orderId: order.id,
          errorMessage: `Đơn hàng đã ở trạng thái ${order.order_status}.`,
        });

        return {
          success: false,
          reconciliationLogged: true,
          error: `Đơn hàng đã ở trạng thái ${order.order_status}. Đã chuyển sang hàng đợi kiểm tra đối soát của Quản trị viên.`,
        };
      }

      // 8. Kiểm tra số tiền nhận được (Server-side Amount Verification)
      if (eventData.amount < order.total_amount) {
        await PaymentEventsRepository.logReconciliation(db, {
          orderId: order.id,
          provider: provider.code,
          issueType: "underpaid",
          expectedAmount: order.total_amount,
          receivedAmount: eventData.amount,
          details: {
            shortage: order.total_amount - eventData.amount,
            rawEventId: eventData.providerEventId,
          },
        });

        await PaymentEventsRepository.updateEventStatus(db, eventRecord.id, {
          processingStatus: "failed",
          orderId: order.id,
          errorMessage: `Số tiền thanh toán (${eventData.amount} VND) nhỏ hơn tổng đơn hàng (${order.total_amount} VND).`,
        });

        return {
          success: false,
          reconciliationLogged: true,
          error: "Số tiền chuyển khoản không đủ. Đã đưa vào danh sách đối soát thủ công.",
        };
      }

      // 8.1 Ngăn chặn một mã giao dịch ngân hàng thanh toán cho 2 đơn hàng hoặc vừa nạp ví vừa thanh toán đơn hàng
      if (eventData.providerTransactionId) {
        const existingPaidTx = await db.prepare(
          "SELECT order_id FROM payment_transactions WHERE provider = ? AND provider_transaction_id = ? AND status IN ('paid', 'refunded') AND order_id != ?;"
        ).bind(provider.code, eventData.providerTransactionId, order.id).first();

        const existingPaidOrder = await db.prepare(
          "SELECT id FROM orders WHERE payment_reference = ? AND payment_status IN ('paid', 'refunded') AND id != ?;"
        ).bind(eventData.providerTransactionId, order.id).first();

        const existingTopup = await db.prepare(
          "SELECT topup_code FROM wallet_topups WHERE provider = ? AND provider_transaction_id = ? AND status = 'completed';"
        ).bind(provider.code, eventData.providerTransactionId).first();

        if (existingPaidTx || existingPaidOrder || existingTopup) {
          await PaymentEventsRepository.logReconciliation(db, {
            orderId: order.id,
            provider: provider.code,
            issueType: "duplicate_webhook",
            expectedAmount: order.total_amount,
            receivedAmount: eventData.amount,
            details: {
              note: `Mã giao dịch ngân hàng ${eventData.providerTransactionId} đã được sử dụng trước đó.`,
              existingOrderId: existingPaidTx?.order_id || existingPaidOrder?.id || null,
              existingTopupCode: existingTopup?.topup_code || null,
              attemptedOrderCode: order.order_code,
              rawEventId: eventData.providerEventId,
            },
          });

          await PaymentEventsRepository.updateEventStatus(db, eventRecord.id, {
            processingStatus: "failed",
            orderId: order.id,
            errorMessage: `Mã giao dịch ${eventData.providerTransactionId} đã được sử dụng trước đó.`,
          });

          return {
            success: false,
            reconciliationLogged: true,
            error: "Mã giao dịch ngân hàng này đã được sử dụng cho một đơn hàng hoặc lượt nạp ví khác trước đó.",
          };
        }
      }

      // 9. Nếu đơn hàng đã được đánh dấu thanh toán trước đó
      if (order.payment_status === "paid") {
        if (order.payment_reference !== eventData.providerTransactionId) {
          await PaymentEventsRepository.logReconciliation(db, {
            orderId: order.id,
            provider: provider.code,
            issueType: "overpaid",
            expectedAmount: order.total_amount,
            receivedAmount: eventData.amount,
            details: {
              note: "Đơn hàng đã được thanh toán trước đó. Giao dịch ngân hàng mới được ghi nhận để kiểm tra hoàn tiền.",
              rawEventId: eventData.providerEventId,
              providerTransactionId: eventData.providerTransactionId,
            },
          });
        }

        await PaymentEventsRepository.updateEventStatus(db, eventRecord.id, {
          processingStatus: "completed",
          orderId: order.id,
        });

        if (order.order_status !== "cancelled" && order.order_status !== "refunded") {
          await FulfillmentQueueService.processOrderJobs(db, order.id, {
            env,
            owner: "webhook_replay_reconcile",
          }).catch((qErr) => {
            console.error("Webhook replay fulfillment check error:", qErr?.message || qErr);
          });
        }

        return {
          success: true,
          alreadyPaid: true,
          message: "Đơn hàng đã được thanh toán trước đó.",
          orderCode: order.order_code,
        };
      }

      // Nếu thừa tiền, ghi nhận đối soát để hoàn trả phần thừa, nhưng vẫn xử lý thanh toán đơn hàng thành công
      if (eventData.amount > order.total_amount) {
        await PaymentEventsRepository.logReconciliation(db, {
          orderId: order.id,
          provider: provider.code,
          issueType: "overpaid",
          expectedAmount: order.total_amount,
          receivedAmount: eventData.amount,
          details: {
            overage: eventData.amount - order.total_amount,
            rawEventId: eventData.providerEventId,
          },
        });
      }

      // 10. Tìm giao dịch pending hiện có của đơn hàng (kể cả khi khách tạo phiên ở cổng khác rồi chuyển khoản SePay)
      let transaction = await PaymentsRepository.findByReference(db, provider.code, order.order_code);
      if (!transaction) {
        transaction = await PaymentsRepository.findPendingForOrder(db, order.id);
      }
      if (!transaction) {
        try {
          transaction = await PaymentsRepository.createTransaction(db, {
            orderId: order.id,
            provider: provider.code,
            amount: eventData.amount,
            paymentReference: order.order_code,
            providerTransactionId: eventData.providerTransactionId,
          });
        } catch (txErr) {
          transaction = await PaymentsRepository.findPendingForOrder(db, order.id);
          if (!transaction) throw txErr;
        }
      }

      // 11. Thực thi cập nhật nguyên tử vào Cloudflare D1
      const now = new Date().toISOString();
      const historyId = generateId("osh_");
      const newOrderStatus = order.order_status === "pending" ? "processing" : order.order_status;

      const orderItems = await db.prepare("SELECT product_id, quantity FROM order_items WHERE order_id = ?;").bind(order.id).all();
      const extraStatements = [];
      if (order.order_channel !== "wholesale") {
        for (const it of (orderItems?.results || [])) {
          if (it.product_id && it.quantity > 0) {
            extraStatements.push(
              db.prepare("UPDATE products SET sold_count = sold_count + ? WHERE id = ?;").bind(it.quantity, it.product_id)
            );
          }
        }
      }

      // Snapshot nội dung sản phẩm số tại thời điểm thanh toán thành công
      extraStatements.push(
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
        `).bind(order.id)
      );

      // Chuyển đơn dịch vụ liên kết từ awaiting_payment sang queued
      const serviceJobs = await db
        .prepare("SELECT id FROM service_orders WHERE order_id = ? AND fulfillment_status = 'awaiting_payment';")
        .bind(order.id)
        .all();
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
            VALUES (?, ?, 'awaiting_payment', 'queued', NULL, ?, 'Đã xác nhận thanh toán tự động, chuyển vào hàng đợi xử lý.', 1, ?);
          `).bind(generateId("sjh_"), job.id, `Hệ thống (${provider.name})`, now)
        );
      }

      const builtAudit = buildAdminAuditStatement(db, {
        adminUserId: null,
        action: "payment.webhook_verified",
        resourceType: "order",
        resourceId: order.id,
        details: {
          provider: provider.code,
          order_code: order.order_code,
          amount: eventData.amount,
          transaction_id: eventData.providerTransactionId,
        },
      });
      if (builtAudit?.statement) {
        extraStatements.push(builtAudit.statement);
      }

      // Tạo các fulfillment jobs trong CÙNG D1 batch với xác nhận thanh toán ('pending', attempts = 0)
      const fulfillmentJobStatements = await FulfillmentJobsRepository.buildEnqueueStatementsForOrder(
        db,
        order.id,
        { now }
      );

      try {
        await db.batch([
          // A. Cập nhật transaction sang paid (ràng buộc chưa paid/refunded để chống ghi trùng)
          db.prepare(`
            UPDATE payment_transactions
            SET provider = ?,
                status = CASE WHEN status IN ('pending', 'failed') THEN 'paid' ELSE NULL END,
                amount = ?,
                provider_transaction_id = ?,
                paid_at = ?,
                updated_at = ?
            WHERE id = ?;
          `).bind(provider.code, eventData.amount, eventData.providerTransactionId || null, now, now, transaction.id),

          // B. Cập nhật order sang paid nguyên tử (chỉ thành công khi đơn đang unpaid và chưa hủy/hoàn tiền)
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
          `).bind(provider.code, eventData.providerTransactionId || order.order_code, now, now, order.id),

          // Tự động bàn giao các Key và Link Túi Mù đang giữ cho đơn hàng
          db.prepare(`
            UPDATE product_key_inventory
            SET status = 'delivered',
                delivered_at = ?
            WHERE order_id = ? AND status = 'reserved';
          `).bind(now, order.id),
          db.prepare(`
            UPDATE product_blindbox_items
            SET status = 'delivered',
                delivered_at = ?
            WHERE order_id = ? AND status = 'reserved';
          `).bind(now, order.id),

          ...extraStatements,

          // C. Ghi nhận lịch sử trạng thái đơn hàng
          db.prepare(`
            INSERT INTO order_status_history (id, order_id, old_status, new_status, changed_by, note, created_at)
            VALUES (?, ?, ?, ?, NULL, ?, ?);
          `).bind(
            historyId,
            order.id,
            order.order_status,
            newOrderStatus,
            `Xác nhận thanh toán tự động qua ${provider.name} (GD: ${eventData.providerTransactionId || "N/A"})`,
            now
          ),

          ...fulfillmentJobStatements,

          // D. Cập nhật payment_events sang completed (chỉ đánh dấu webhook đã nhận & enqueue, chưa phải fulfillment completed)
          db.prepare(`
            UPDATE payment_events
            SET processing_status = 'completed',
                transaction_id = ?,
                order_id = ?,
                error_message = NULL,
                processed_at = ?
            WHERE id = ?;
          `).bind(transaction.id, order.id, now, eventRecord.id),
        ]);

        // E. Thực thi hàng đợi bàn giao ngay (best-effort inline; nếu crash/lỗi đã có durable jobs + cron phục hồi)
        await FulfillmentQueueService.processOrderJobs(db, order.id, {
          env,
          owner: "webhook_inline",
        }).catch((qErr) => {
          console.error("Webhook fulfillment inline error:", qErr?.message || qErr);
        });
      } catch (batchErr) {
        const msg = String(batchErr?.message || "");
        if (msg.includes("uq_payment_tx_provider_txid_paid")) {
          await PaymentEventsRepository.logReconciliation(db, {
            orderId: order.id,
            provider: provider.code,
            issueType: "duplicate_webhook",
            expectedAmount: order.total_amount,
            receivedAmount: eventData.amount,
            details: {
              providerTransactionId: eventData.providerTransactionId,
              rawEventId: eventData.providerEventId,
            },
          });
          await PaymentEventsRepository.updateEventStatus(db, eventRecord.id, {
            processingStatus: "failed",
            orderId: order.id,
            errorMessage: "Trùng mã giao dịch nhà cung cấp khi ghi nhận nguyên tử.",
          });
          return {
            success: false,
            reconciliationLogged: true,
            error: "Mã giao dịch ngân hàng này đã được sử dụng trước đó.",
          };
        }

        if (msg.includes("NOT NULL constraint failed")) {
          const latestOrder = await db.prepare("SELECT * FROM orders WHERE id = ?;").bind(order.id).first();
          if (latestOrder?.payment_status === "paid") {
            if (latestOrder.payment_reference !== eventData.providerTransactionId) {
              await PaymentEventsRepository.logReconciliation(db, {
                orderId: order.id,
                provider: provider.code,
                issueType: "overpaid",
                expectedAmount: order.total_amount,
                receivedAmount: eventData.amount,
                details: {
                  note: "Đơn hàng vừa được thanh toán đồng thời qua kênh khác (ví hoặc giao dịch khác).",
                  rawEventId: eventData.providerEventId,
                  providerTransactionId: eventData.providerTransactionId,
                },
              });
            }
            await PaymentEventsRepository.updateEventStatus(db, eventRecord.id, {
              processingStatus: "completed",
              orderId: order.id,
            });
            return {
              success: true,
              alreadyPaid: true,
              message: "Đơn hàng đã được thanh toán đồng thời.",
              orderCode: order.order_code,
            };
          }

          if (latestOrder?.order_status === "cancelled" || latestOrder?.order_status === "refunded") {
            await PaymentEventsRepository.logReconciliation(db, {
              orderId: order.id,
              provider: provider.code,
              issueType: "cancelled_order",
              expectedAmount: order.total_amount,
              receivedAmount: eventData.amount,
              details: {
                note: `Đơn hàng chuyển sang trạng thái ${latestOrder.order_status} ngay khi nhận webhook.`,
                rawEventId: eventData.providerEventId,
              },
            });
            await PaymentEventsRepository.updateEventStatus(db, eventRecord.id, {
              processingStatus: "failed",
              orderId: order.id,
              errorMessage: `Đơn hàng đã ở trạng thái ${latestOrder.order_status}.`,
            });
            return {
              success: false,
              reconciliationLogged: true,
              error: `Đơn hàng đã ở trạng thái ${latestOrder.order_status}. Đã chuyển đối soát.`,
            };
          }
        }

        throw batchErr;
      }

      return {
        success: true,
        orderCode: order.order_code,
        paymentStatus: "paid",
        orderStatus: newOrderStatus,
        provider: provider.code,
        amount: eventData.amount,
      };
    } catch (err) {
      if (eventRecord?.id) {
        await PaymentEventsRepository.updateEventStatus(db, eventRecord.id, {
          processingStatus: "failed",
          errorMessage: String(err?.message || "Webhook processing failure").slice(0, 500),
        }).catch(() => {});
      }
      throw mapDatabaseFailure(err, "Tạm thời không thể xử lý Webhook do lỗi cơ sở dữ liệu.");
    }
  }
}
