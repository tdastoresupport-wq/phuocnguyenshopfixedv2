/**
 * API Router cho Tuyến Thanh Toán Khách Hàng: /api/v1/payments/*
 *
 * Chức năng:
 * - GET  /api/v1/payments/methods: Danh sách phương thức thanh toán khả dụng
 * - POST /api/v1/payments/create-session: Khởi tạo phiên thanh toán (QR / link)
 * - GET  /api/v1/payments/:code/status: Kiểm tra trạng thái thanh toán thời gian thực (Polling an toàn)
 */

import { PaymentService } from "../services/payment.service.js";
import { PaymentFactory } from "../payments/payment.factory.js";
import { OrderService } from "../services/order.service.js";
import { authenticate } from "../middleware/auth.js";
import { apiSuccess, apiError } from "../lib/response.js";
import { parseJsonBody } from "../lib/http.js";
import { checkRateLimit, getClientIp } from "../lib/rate-limit.js";
import { RateLimitService } from "../services/security/rate-limit.service.js";

/**
 * @param {Request} request
 * @param {Record<string, any>} env
 * @param {URL} url
 * @returns {Promise<Response>}
 */
export async function handlePaymentsApi(request, env, url) {
  const pathname = url.pathname.replace(/\/$/, "");
  const method = request.method;

  // 1. GET /api/v1/payments/methods
  if (pathname === "/api/v1/payments/methods") {
    if (method !== "GET" && method !== "HEAD") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
    }
    const methods = PaymentFactory.getAvailableProviders(env);
    return apiSuccess({ methods }, "Lấy danh sách phương thức thanh toán thành công.", 200, {}, request);
  }

  // 2. POST /api/v1/payments/create-session
  if (pathname === "/api/v1/payments/create-session") {
    if (method !== "POST") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "POST" }, request);
    }
    await checkRateLimit(env.DB, {
      key: getClientIp(request, env),
      action: "create_payment_session",
      maxRequests: 5,
      windowSeconds: 60,
    });

    const { user } = await authenticate(request, env);
    if (user?.id) {
      await RateLimitService.enforceEndpointQuota(env.DB, {
        userId: user.id,
        action: "create_payment_session_account",
        routeBucket: "payment",
        maxRequests: 10,
        windowSeconds: 60,
        failClosed: true,
      });
    }
    const accessToken = request.headers.get("X-Order-Token") || url.searchParams.get("token") || null;
    const body = await parseJsonBody(request);
    const session = await PaymentService.createPaymentSession(env.DB, env, {
      orderCode: body.orderCode || body.order_code,
      providerCode: body.providerCode || body.provider_code || body.paymentMethod || body.payment_method,
      returnUrl: body.returnUrl || body.return_url,
      cancelUrl: body.cancelUrl || body.cancel_url,
      requestOrigin: url.origin,
      currentUser: user,
      accessToken: accessToken || body.token || body.accessToken,
    });
    return apiSuccess(session, "Khởi tạo phiên thanh toán thành công.", 200, {}, request);
  }

  // 3. GET /api/v1/payments/:code/status
  const statusPrefix = "/api/v1/payments/";
  if (pathname.startsWith(statusPrefix) && pathname.endsWith("/status")) {
    if (method !== "GET" && method !== "HEAD") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
    }

    await checkRateLimit(env.DB, {
      key: getClientIp(request, env),
      action: "poll_payment_status",
      maxRequests: 60,
      windowSeconds: 60,
    });

    const orderCode = decodeURIComponent(pathname.slice(statusPrefix.length, -"/status".length));
    if (!orderCode) {
      return apiError("BAD_REQUEST", "Mã đơn hàng không được để trống.", 400, null, {}, request);
    }

    const { user } = await authenticate(request, env);
    const accessToken = url.searchParams.get("token") || request.headers.get("X-Order-Token") || null;

    // Tra cứu đơn hàng an toàn (có kiểm tra quyền sở hữu / access token)
    const order = await OrderService.getOrderByCode(env.DB, orderCode, {
      accessToken,
      currentUser: user,
    });

    return apiSuccess({
      orderCode: order.order_code,
      paymentStatus: order.payment_status,
      orderStatus: order.order_status,
      paymentMethod: order.payment_method,
      paymentReference: order.is_authorized ? order.payment_reference : null,
      totalAmount: order.total_amount,
      updatedAt: order.updated_at,
    }, "Kiểm tra trạng thái thanh toán thành công.", 200, {}, request);
  }

  return apiError("NOT_FOUND", "Endpoint thanh toán không tồn tại.", 404, null, {}, request);
}
