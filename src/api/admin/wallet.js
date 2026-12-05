/**
 * API Router Quản trị Ví khách hàng: /api/v1/admin/wallets/*
 *
 * Chức năng:
 * - GET  /api/v1/admin/wallets: Danh sách ví người dùng
 * - POST /api/v1/admin/wallets: Khởi tạo ví chủ động cho khách hàng
 * - GET  /api/v1/admin/wallets/reconcile: Đối soát toàn vẹn số dư ví với sổ cái bất biến
 * - GET  /api/v1/admin/wallets/:id: Chi tiết ví và lịch sử sổ cái (Read-only tuyệt đối)
 * - POST /api/v1/admin/wallets/:id/adjust: Điều chỉnh số dư thủ công (Cộng / Trừ)
 */

import { AdminWalletService } from "../../services/admin/wallet.service.js";
import { authenticate } from "../../middleware/auth.js";
import { UnauthorizedError, ForbiddenError } from "../../lib/errors.js";
import { apiSuccess, apiError } from "../../lib/response.js";
import { parseJsonBody } from "../../lib/http.js";
import { checkRateLimit } from "../../lib/rate-limit.js";
import { writeSecurityEvent } from "../../lib/security-defense.js";

/**
 * @param {Request} request
 * @param {Record<string, any>} env
 * @param {URL} url
 * @returns {Promise<Response>}
 */
export async function handleAdminWalletApi(request, env, url, ctx = null) {
  const { user } = await authenticate(request, env, { strictAccountStatus: true });
  if (!user) {
    throw new UnauthorizedError("Yêu cầu đăng nhập tài khoản quản trị để tiếp tục.");
  }
  if (user.role !== "admin" && user.role !== "super_admin") {
    throw new ForbiddenError("Bạn không có quyền truy cập khu vực quản trị ví.");
  }

  const pathname = url.pathname.replace(/\/$/, "");
  const method = request.method;

  if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
    await checkRateLimit(env.DB, {
      key: user.id,
      action: "admin_write_ops",
      maxRequests: 120,
      windowSeconds: 60,
    });
  }

  // 1. /api/v1/admin/wallets
  if (pathname === "/api/v1/admin/wallets") {
    if (method === "GET" || method === "HEAD") {
      const search = url.searchParams.get("search") || undefined;
      const page = Math.max(1, parseInt(url.searchParams.get("page") || "1", 10));
      const limit = Math.min(100, Math.max(1, parseInt(url.searchParams.get("limit") || "20", 10)));

      const result = await AdminWalletService.listWallets(env.DB, { search, page, limit });
      return apiSuccess(result, "Lấy danh sách ví thành công.", 200, {}, request);
    }
    if (method === "POST") {
      const body = await parseJsonBody(request);
      const result = await AdminWalletService.createWallet(env.DB, {
        userId: body.userId || body.user_id,
        reason: body.reason || "",
        adminUserId: user.id,
        adminUser: user,
      });
      return apiSuccess(result, result.message, result.alreadyExists ? 200 : 201, {}, request);
    }
    return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, HEAD, POST" }, request);
  }

  // 2. GET /api/v1/admin/wallets/reconcile
  if (pathname === "/api/v1/admin/wallets/reconcile") {
    if (method !== "GET" && method !== "HEAD") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
    }
    const report = await AdminWalletService.reconcileWallets(env.DB);
    return apiSuccess(report, "Đối soát sổ cái ví hoàn tất.", 200, {}, request);
  }

  // 3. /api/v1/admin/wallets/:id
  const matchDetail = pathname.match(/^\/api\/v1\/admin\/wallets\/([a-zA-Z0-9_-]+)$/);
  if (matchDetail) {
    const walletId = matchDetail[1];
    if (method !== "GET" && method !== "HEAD") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
    }
    const result = await AdminWalletService.getWalletDetails(env.DB, walletId);
    return apiSuccess(result, "Lấy chi tiết ví thành công.", 200, {}, request);
  }

  // 4. POST /api/v1/admin/wallets/:id/adjust
  const matchAdjust = pathname.match(/^\/api\/v1\/admin\/wallets\/([a-zA-Z0-9_-]+)\/adjust$/);
  if (matchAdjust) {
    const walletId = matchAdjust[1];
    if (method !== "POST") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "POST" }, request);
    }
    if (user.role !== "super_admin") {
      await writeSecurityEvent(env, ctx, request, {
        eventType: "wallet_manipulation_attempt",
        severity: "critical",
        details: { walletId, actorRole: user.role, reason: "super_admin_required" },
      });
      throw new ForbiddenError("Chỉ Super Admin mới được phép điều chỉnh số dư ví thủ công.");
    }
    const body = await parseJsonBody(request);
    const idempotencyKey =
      request.headers.get("Idempotency-Key") || body.idempotencyKey || body.idempotency_key || null;
    const result = await AdminWalletService.adjustBalance(env.DB, {
      walletId,
      action: body.action,
      amount: body.amount,
      reason: body.reason,
      externalRef: body.externalRef || body.external_ref || body.reference,
      idempotencyKey,
      adminUserId: user.id,
      adminUser: user,
    });
    return apiSuccess(result, result.message, 200, {}, request);
  }

  return apiError("NOT_FOUND", "Endpoint quản trị ví không tồn tại.", 404, null, {}, request);
}
