/**
 * Router xử lý các Webhook thông báo giao dịch từ Payment Providers:
 * - POST /api/webhooks/sepay (hoặc /api/v1/webhooks/sepay)
 * - POST /api/webhooks/payos (hoặc /api/v1/webhooks/payos)
 * - POST /api/webhooks/momo  (hoặc /api/v1/webhooks/momo)
 *
 * Tiêu chuẩn an toàn:
 * - Đọc Raw Request Body có giới hạn dung lượng để bảo toàn nguyên trạng byte chữ ký HMAC và chống DoS.
 * - Tuyệt đối không áp dụng CSRF Middleware cho server-to-server Webhooks.
 * - Trả đúng HTTP status cho cổng thanh toán:
 *   + 200 OK cho thành công hoặc trùng sự kiện đã hoàn tất (idempotent)
 *   + 409 Conflict khi sự kiện đang được worker khác xử lý dở dang (để cổng thanh toán retry an toàn nếu worker đó lỗi)
 *   + 401/400/422 cho chữ ký sai hoặc payload lỗi định dạng (không retry vô ích)
 *   + 503 Service Unavailable khi D1 gặp sự cố (để cổng thanh toán retry lại, tuyệt đối không lộ SQL nội bộ)
 */

import { PaymentService } from "../../services/payment.service.js";
import { jsonResponse, readRequestTextWithLimit } from "../../lib/http.js";
import { AppError } from "../../lib/errors.js";
import { checkRateLimit, getClientIp } from "../../lib/rate-limit.js";
import { safeError } from "../../lib/logger.js";
import { writeSecurityEvent } from "../../lib/security-defense.js";

/**
 * @param {Request} request
 * @param {Record<string, any>} env
 * @param {URL} url
 * @param {any} [ctx]
 * @returns {Promise<Response>}
 */
export async function handleWebhooksApi(request, env, url, ctx = null) {
  const pathname = url.pathname.replace(/\/$/, "");
  const method = request.method;

  if (method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405, { Allow: "POST" }, request);
  }

  // Trích xuất provider từ URL: /api/webhooks/:provider hoặc /api/v1/webhooks/:provider
  let providerCode = "";
  if (pathname.startsWith("/api/v1/webhooks/")) {
    providerCode = pathname.slice("/api/v1/webhooks/".length);
  } else if (pathname.startsWith("/api/webhooks/")) {
    providerCode = pathname.slice("/api/webhooks/".length);
  }

  if (!providerCode || !["sepay", "payos", "momo"].includes(providerCode)) {
    return jsonResponse({ error: "Unsupported webhook provider" }, 404, {}, request);
  }

  try {
    // Rate limit hào phóng theo IP để chống flood webhook giả mạo mà không chặn burst hợp lệ của cổng thanh toán
    await checkRateLimit(env.DB, {
      key: getClientIp(request, env),
      action: `webhook_${providerCode}`,
      maxRequests: 120,
      windowSeconds: 60,
    });

    // Đọc raw text body có giới hạn 256KB để bảo toàn byte chữ ký số và chặn payload khổng lồ
    const rawBody = await readRequestTextWithLimit(request, 262144);

    const result = await PaymentService.processWebhook(env.DB, env, providerCode, {
      headers: request.headers,
      rawBody,
    });

    if (result?.alreadyProcessed || result?.duplicate) {
      await writeSecurityEvent(env, ctx, request, {
        eventType: "payment_replay_attempt",
        severity: "low",
        details: {
          provider: providerCode,
          duplicate: true,
        },
      });
    }

    // Nếu sự kiện đang xử lý dở ở một worker khác (chưa completed), trả 409 để provider retry sau vài giây
    if (result?.processing && !result?.alreadyProcessed) {
      return jsonResponse(
        {
          success: false,
          retryable: true,
          error: {
            code: "EVENT_IN_PROGRESS",
            message: result.message || "Sự kiện đang được xử lý, vui lòng thử lại sau ít giây.",
          },
        },
        409,
        { "Retry-After": "5" },
        request
      );
    }

    if (providerCode === "payos") {
      return jsonResponse(
        {
          code: "00",
          desc: "success",
          data: result,
        },
        200,
        {},
        request
      );
    }

    if (providerCode === "momo") {
      return jsonResponse(
        {
          partnerCode: env?.MOMO_PARTNER_CODE || "MOMO",
          orderId: result.orderCode,
          resultCode: 0,
          message: "Thành công",
          responseTime: Date.now(),
        },
        200,
        {},
        request
      );
    }

    // SePay & mặc định
    return jsonResponse(
      {
        success: true,
        message: "Webhook processed successfully",
        data: result,
      },
      200,
      {},
      request
    );
  } catch (err) {
    const isKnownAppError = err instanceof AppError || (typeof err?.status === "number" && err.status >= 400 && err.status < 600);
    const status = isKnownAppError ? err.status : 503;
    const safeCode = isKnownAppError ? (err.code || "WEBHOOK_VERIFICATION_FAILED") : "SERVICE_UNAVAILABLE";

    if (status === 401 || safeCode.includes("SIGNATURE") || safeCode === "UNAUTHORIZED") {
      await writeSecurityEvent(env, ctx, request, {
        eventType: "webhook_signature_failure",
        severity: "high",
        details: { provider: providerCode, code: safeCode },
      });
    } else if (safeCode.includes("AMOUNT")) {
      await writeSecurityEvent(env, ctx, request, {
        eventType: "payment_amount_mismatch",
        severity: "high",
        details: { provider: providerCode, code: safeCode },
      });
    } else if (status === 429) {
      await writeSecurityEvent(env, ctx, request, {
        eventType: "rate_limit_exceeded",
        severity: "medium",
        details: { scope: `webhook_${providerCode}` },
      });
    }
    const safeMessage =
      status >= 500
        ? "Hệ thống tạm thời gián đoạn khi ghi nhận Webhook. Vui lòng thử lại sau."
        : (err?.message || "Xác minh Webhook thất bại.");

    if (status >= 500) {
      safeError("WebhookError", `[${providerCode}] Webhook processing failed:`, err);
    }

    const extraHeaders = status === 503 || status === 429 ? { "Retry-After": "10" } : {};

    if (providerCode === "payos") {
      return jsonResponse(
        {
          code: String(status),
          desc: safeMessage,
        },
        status,
        extraHeaders,
        request
      );
    }

    return jsonResponse(
      {
        success: false,
        error: {
          code: safeCode,
          message: safeMessage,
        },
      },
      status,
      extraHeaders,
      request
    );
  }
}
