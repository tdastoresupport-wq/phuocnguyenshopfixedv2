/**
 * API Router cho Ví khách hàng: /api/v1/wallet/*
 *
 * Chức năng:
 * - GET  /api/v1/wallet: Tra cứu số dư và lịch sử sổ cái ví
 * - POST /api/v1/wallet/topup: Khởi tạo phiên nạp tiền VietQR tự động
 * - POST /api/v1/wallet/pay-order: Thanh toán đơn hàng trực tiếp bằng số dư ví
 */

import { WalletService } from "../services/wallet.service.js";
import { authenticate } from "../middleware/auth.js";
import { checkRateLimit, getClientIp } from "../lib/rate-limit.js";
import { RateLimitService } from "../services/security/rate-limit.service.js";
import { parseJsonBody } from "../lib/http.js";
import { apiSuccess, apiError } from "../lib/response.js";

/**
 * @param {Request} request
 * @param {Record<string, any>} env
 * @param {URL} url
 * @returns {Promise<Response>}
 */
export async function handleWalletApi(request, env, url) {
  const pathname = url.pathname.replace(/\/$/, "");
  const method = request.method;

  // 1. GET /api/v1/wallet
  if (pathname === "/api/v1/wallet") {
    if (method !== "GET" && method !== "HEAD") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
    }
    const { user } = await authenticate(request, env, { strictAccountStatus: true });
    if (!user) {
      return apiError("UNAUTHORIZED", "Vui lòng đăng nhập để truy cập ví.", 401, null, {}, request);
    }

    const page = Math.max(1, parseInt(url.searchParams.get("page") || "1", 10));
    const limit = Math.min(50, Math.max(1, parseInt(url.searchParams.get("limit") || "20", 10)));
    const entryType = url.searchParams.get("type") || undefined;

    const data = await WalletService.getWallet(env.DB, user.id, { page, limit, entryType });
    return apiSuccess(data, "Lấy thông tin ví thành công.", 200, {}, request);
  }

  // 2. POST /api/v1/wallet/topup
  if (pathname === "/api/v1/wallet/topup") {
    if (method !== "POST") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "POST" }, request);
    }
    const { user } = await authenticate(request, env, { strictAccountStatus: true });
    if (!user) {
      return apiError("UNAUTHORIZED", "Vui lòng đăng nhập để nạp tiền vào ví.", 401, null, {}, request);
    }

    await RateLimitService.enforceEndpointQuota(env.DB, {
      ip: getClientIp(request, env),
      userId: user.id,
      action: "wallet_topup",
      routeBucket: "payment",
      maxRequests: 10,
      windowSeconds: 60,
      accountMaxRequests: 5,
      accountWindowSeconds: 60,
      failClosed: true,
    });

    const body = await parseJsonBody(request, 16384);
    const result = await WalletService.createTopupSession(env.DB, env, {
      userId: user.id,
      amount: body.amount,
      providerCode: body.providerCode || body.provider,
    });
    return apiSuccess(result, "Tạo phiên nạp tiền thành công.", 201, {}, request);
  }

  // 3. POST /api/v1/wallet/topup/cancel
  if (pathname === "/api/v1/wallet/topup/cancel") {
    if (method !== "POST") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "POST" }, request);
    }
    const { user } = await authenticate(request, env, { strictAccountStatus: true });
    if (!user) {
      return apiError("UNAUTHORIZED", "Vui lòng đăng nhập để hủy phiên nạp tiền.", 401, null, {}, request);
    }

    await checkRateLimit(env.DB, {
      key: user.id || getClientIp(request, env),
      action: "wallet_topup_cancel",
      maxRequests: 10,
      windowSeconds: 60,
    });

    const body = await parseJsonBody(request, 16384);
    const result = await WalletService.cancelTopupSession(env.DB, user.id, body.topupCode || body.topup_code);
    return apiSuccess(result, "Hủy phiên nạp tiền thành công.", 200, {}, request);
  }

  // 4. POST /api/v1/wallet/pay-order
  if (pathname === "/api/v1/wallet/pay-order") {
    if (method !== "POST") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "POST" }, request);
    }
    const { user } = await authenticate(request, env, { strictAccountStatus: true });
    if (!user) {
      return apiError("UNAUTHORIZED", "Vui lòng đăng nhập để thanh toán đơn hàng bằng ví.", 401, null, {}, request);
    }

    await RateLimitService.enforceEndpointQuota(env.DB, {
      ip: getClientIp(request, env),
      userId: user.id,
      action: "wallet_pay_order",
      routeBucket: "checkout",
      maxRequests: 20,
      windowSeconds: 60,
      accountMaxRequests: 15,
      accountWindowSeconds: 60,
      failClosed: true,
    });

    const body = await parseJsonBody(request, 16384);
    const result = await WalletService.payOrderWithWallet(env.DB, {
      userId: user.id,
      orderCode: body.orderCode || body.order_code,
      env,
    });
    return apiSuccess(result, "Thanh toán đơn hàng bằng ví thành công.", 200, {}, request);
  }

  return apiError("NOT_FOUND", "Endpoint ví không tồn tại.", 404, null, {}, request);
}
