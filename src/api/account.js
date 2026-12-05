/**
 * API Router cho Tuyến Quản Lý Tài Khoản Khách Hàng /api/v1/account/*
 *
 * Mọi endpoint đều yêu cầu xác thực phiên đăng nhập (Cookie hoặc Bearer Token).
 * Bảo đảm tuyệt đối không truy cập IDOR, không lộ dữ liệu người dùng khác.
 */

import { UserService } from "../services/user.service.js";
import { OrdersRepository } from "../db/orders.repository.js";
import { authenticate } from "../middleware/auth.js";
import { checkRateLimit } from "../lib/rate-limit.js";
import { parseJsonBody } from "../lib/http.js";
import { apiSuccess, apiError } from "../lib/response.js";
import { UnauthorizedError, NotFoundError } from "../lib/errors.js";
import { getPasswordPepperConfig } from "../lib/crypto.js";

/**
 * Điều phối các request tài khoản người dùng:
 * - GET    /api/v1/account/dashboard
 * - GET    /api/v1/account/profile
 * - PATCH  /api/v1/account/profile
 * - PATCH  /api/v1/account/password
 * - GET    /api/v1/account/sessions
 * - DELETE /api/v1/account/sessions/:sessionId
 * - POST   /api/v1/account/sessions/revoke-others
 * - POST   /api/v1/account/sessions/revoke-all
 * - GET    /api/v1/account/orders
 * - GET    /api/v1/account/orders/:code
 */
export async function handleAccountApi(request, env, url) {
  const pathname = url.pathname.replace(/\/$/, "");
  const method = request.method;

  // 1. Bắt buộc đăng nhập & tài khoản active cho toàn bộ tuyến /api/v1/account/*
  const { user, sessionId } = await authenticate(request, env, { strictAccountStatus: true });
  if (!user) {
    throw new UnauthorizedError("Yêu cầu đăng nhập để truy cập thông tin tài khoản.");
  }

  // 2. Dashboard tổng quan: GET /api/v1/account/dashboard
  if (pathname === "/api/v1/account/dashboard" && (method === "GET" || method === "HEAD")) {
    const data = await UserService.getAccountDashboard(env.DB, user.id);
    return apiSuccess(data, "Lấy dữ liệu bảng điều khiển tài khoản thành công.", 200, {}, request);
  }

  // 3. Hồ sơ người dùng: GET /api/v1/account/profile & PATCH / PUT /api/v1/account/profile
  if (pathname === "/api/v1/account/profile") {
    if (method === "GET" || method === "HEAD") {
      const profile = await UserService.getProfile(env.DB, user.id);
      return apiSuccess({ user: profile }, "Lấy hồ sơ người dùng thành công.", 200, {}, request);
    }

    if (method === "PATCH" || method === "PUT") {
      const body = await parseJsonBody(request, { maxBytes: 16384 });
      const updated = await UserService.updateProfile(env.DB, user.id, body);
      return apiSuccess({ user: updated }, "Cập nhật hồ sơ thành công.", 200, {}, request);
    }

    return apiError("METHOD_NOT_ALLOWED", "Phương thức không được hỗ trợ.", 405, null, { Allow: "GET, HEAD, PATCH, PUT" }, request);
  }

  // 4. Đổi mật khẩu: PATCH / PUT / POST /api/v1/account/password
  if (pathname === "/api/v1/account/password") {
    if (method !== "PATCH" && method !== "POST" && method !== "PUT") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không được hỗ trợ.", 405, null, { Allow: "PUT, PATCH, POST" }, request);
    }

    await checkRateLimit(env.DB, {
      key: user.id,
      action: "change_password",
      maxRequests: 5,
      windowSeconds: 60,
      failClosed: true,
    });

    const body = await parseJsonBody(request, { maxBytes: 16384 });
    const pepperCfg = getPasswordPepperConfig(env);
    const result = await UserService.changePassword(env.DB, user.id, {
      currentPassword: body.currentPassword || body.current_password,
      newPassword: body.newPassword || body.new_password,
      currentSessionId: sessionId,
      ...pepperCfg,
    });

    const extraHeaders = {};
    if (result.cookie) {
      extraHeaders["Set-Cookie"] = result.cookie;
    }

    return apiSuccess(
      {
        message: result.message,
        revokedSessionsCount: result.revokedSessionsCount,
      },
      "Đổi mật khẩu thành công.",
      200,
      extraHeaders,
      request
    );
  }

  // 5. Danh sách phiên làm việc: GET /api/v1/account/sessions
  if (pathname === "/api/v1/account/sessions" && (method === "GET" || method === "HEAD")) {
    const sessions = await UserService.listSessions(env.DB, user.id, sessionId);
    return apiSuccess({ sessions }, "Lấy danh sách phiên làm việc thành công.", 200, {}, request);
  }

  // 6. Thu hồi tất cả các phiên khác: POST /api/v1/account/sessions/revoke-others
  if (pathname === "/api/v1/account/sessions/revoke-others" && method === "POST") {
    const count = await UserService.revokeOtherSessions(env.DB, user.id, sessionId);
    return apiSuccess({ revokedCount: count }, "Đã đăng xuất khỏi tất cả các thiết bị khác.", 200, {}, request);
  }

  // 7. Thu hồi tất cả các phiên (kể cả hiện tại): POST /api/v1/account/sessions/revoke-all
  if (pathname === "/api/v1/account/sessions/revoke-all" && method === "POST") {
    await UserService.revokeAllSessions(env.DB, user.id);
    return apiSuccess(
      null,
      "Đã đăng xuất khỏi tất cả các thiết bị.",
      200,
      { "Set-Cookie": UserService.buildClearSessionCookie() },
      request,
    );
  }

  // 8. Thu hồi một phiên cụ thể: DELETE /api/v1/account/sessions/:sessionId
  const sessionMatch = pathname.match(/^\/api\/v1\/account\/sessions\/([^/]+)$/);
  if (sessionMatch && method === "DELETE") {
    const targetSessionId = sessionMatch[1];
    await UserService.revokeSession(env.DB, user.id, targetSessionId);

    const extraHeaders = {};
    if (targetSessionId === sessionId) {
      extraHeaders["Set-Cookie"] = UserService.buildClearSessionCookie();
    }

    return apiSuccess(null, "Đã thu hồi phiên làm việc thành công.", 200, extraHeaders, request);
  }

  // 9. Lịch sử đơn hàng: GET /api/v1/account/orders
  if (pathname === "/api/v1/account/orders" && (method === "GET" || method === "HEAD")) {
    const page = url.searchParams.get("page") || "1";
    const limit = url.searchParams.get("limit") || "10";
    const status = url.searchParams.get("status") || null;

    const ordersData = await OrdersRepository.findByUserIdPaginated(env.DB, user.id, {
      page,
      limit,
      status,
    });

    return apiSuccess(ordersData, "Lấy danh sách đơn hàng thành công.", 200, {}, request);
  }

  // 10. Chi tiết đơn hàng của user: GET /api/v1/account/orders/:code
  const orderMatch = pathname.match(/^\/api\/v1\/account\/orders\/([^/]+)$/);
  if (orderMatch && (method === "GET" || method === "HEAD")) {
    const orderCode = orderMatch[1];
    const order = await OrdersRepository.findUserOrderByCode(env.DB, user.id, orderCode, { env });

    if (!order) {
      throw new NotFoundError("Không tìm thấy đơn hàng hoặc bạn không có quyền xem đơn hàng này.");
    }

    delete order.access_token_hash;
    return apiSuccess({ order }, "Lấy chi tiết đơn hàng thành công.", 200, {}, request);
  }

  return apiError("NOT_FOUND", "Endpoint tài khoản không tồn tại.", 404, null, {}, request);
}
