/**
 * API Router cho ZevX Security Center: `/api/v1/admin/security/*`
 *
 * Bảo mật nghiêm ngặt:
 * - Bắt buộc `user.role === "super_admin"` (cả router lẫn service).
 * - Ghi nhận log khi `admin` thường cố truy cập trái thẩm quyền.
 * - Trả kèm `Cache-Control: no-store` cho mọi endpoint điều hành an ninh.
 */

import { AdminSecurityService } from "../../services/admin/security.service.js";
import { parseJsonBody } from "../../lib/http.js";
import { apiSuccess, apiError } from "../../lib/response.js";
import { ForbiddenError } from "../../lib/errors.js";
import { logAuthorizationFailure } from "../../lib/security-defense.js";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" };

/**
 * Điều phối các tuyến `/api/v1/admin/security/*`.
 * Caller (`src/api/admin/index.js`) đã xác thực `user`, nhưng router này tự kiểm tra lại
 * vai trò `super_admin` độc lập theo nguyên tắc Defense in Depth.
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @param {URL} url
 * @param {{ user: any, ctx?: any }} context
 * @returns {Promise<Response>}
 */
export async function handleAdminSecurityApi(request, env, url, { user, ctx = null }) {
  if (!user || user.role !== "super_admin") {
    await logAuthorizationFailure(request, env, ctx, "admin_security_center", {
      userId: user?.id || null,
      role: user?.role || null,
      requiredRole: "super_admin",
    });
    throw new ForbiddenError("Chỉ Super Admin mới có quyền truy cập Trung tâm An ninh (Security Center).");
  }

  const pathname = url.pathname.replace(/\/$/, "");
  const method = request.method.toUpperCase();

  // 1. GET /api/v1/admin/security/summary
  if (pathname === "/api/v1/admin/security/summary") {
    if (method !== "GET" && method !== "HEAD") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
    }
    const windowHours = parseInt(url.searchParams.get("windowHours") || "24", 10);
    const data = await AdminSecurityService.getDashboardSummary(env, user, request, { windowHours });
    return apiSuccess(data, "Lấy tổng quan an ninh thành công.", 200, NO_STORE_HEADERS, request);
  }

  // 2. GET /api/v1/admin/security/events
  if (pathname === "/api/v1/admin/security/events") {
    if (method !== "GET" && method !== "HEAD") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
    }
    const result = await AdminSecurityService.listEvents(env, user, Object.fromEntries(url.searchParams));
    return apiSuccess(result, "Lấy danh sách sự kiện an ninh thành công.", 200, NO_STORE_HEADERS, request);
  }

  // 3. POST /api/v1/admin/security/events/:id/review
  const reviewMatch = pathname.match(/^\/api\/v1\/admin\/security\/events\/([a-zA-Z0-9_-]+)\/review$/);
  if (reviewMatch) {
    if (method !== "POST") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "POST" }, request);
    }
    const body = await parseJsonBody(request);
    const updated = await AdminSecurityService.reviewEvent(env, user, reviewMatch[1], body);
    return apiSuccess({ event: updated }, "Cập nhật trạng thái rà soát sự kiện thành công.", 200, NO_STORE_HEADERS, request);
  }

  // 4. GET /api/v1/admin/security/events/:id
  const eventDetailMatch = pathname.match(/^\/api\/v1\/admin\/security\/events\/([a-zA-Z0-9_-]+)$/);
  if (eventDetailMatch) {
    if (method !== "GET" && method !== "HEAD") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
    }
    const detail = await AdminSecurityService.getEventDetail(env, user, eventDetailMatch[1], request);
    return apiSuccess(detail, "Lấy chi tiết sự kiện an ninh thành công.", 200, NO_STORE_HEADERS, request);
  }

  // 5. GET /api/v1/admin/security/ip-profile?ip=... hoặc /ips/:ip/profile
  if (pathname === "/api/v1/admin/security/ip-profile") {
    if (method !== "GET" && method !== "HEAD") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
    }
    const ipParam = url.searchParams.get("ip") || "";
    const profile = await AdminSecurityService.getIpProfile(env, user, ipParam, request);
    return apiSuccess(profile, "Lấy hồ sơ rủi ro IP thành công.", 200, NO_STORE_HEADERS, request);
  }

  const ipProfileMatch = pathname.match(/^\/api\/v1\/admin\/security\/ips\/([^/]+)\/profile$/);
  if (ipProfileMatch) {
    if (method !== "GET" && method !== "HEAD") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
    }
    let decodedIp = ipProfileMatch[1];
    try {
      decodedIp = decodeURIComponent(decodedIp);
    } catch {
      // Keep raw segment for strict IP parser rejection
    }
    const profile = await AdminSecurityService.getIpProfile(env, user, decodedIp, request);
    return apiSuccess(profile, "Lấy hồ sơ rủi ro IP thành công.", 200, NO_STORE_HEADERS, request);
  }

  // 6. GET / POST /api/v1/admin/security/blocks
  if (pathname === "/api/v1/admin/security/blocks") {
    if (method === "GET" || method === "HEAD") {
      const result = await AdminSecurityService.listBlocks(env, user, Object.fromEntries(url.searchParams));
      return apiSuccess(result, "Lấy danh sách chặn IP thành công.", 200, NO_STORE_HEADERS, request);
    }
    if (method === "POST") {
      const body = await parseJsonBody(request);
      const result = await AdminSecurityService.createManualIpBlock(env, user, body, request, ctx);
      return apiSuccess(result, "Đã tạo lệnh chặn IP bảo vệ hệ thống.", 201, NO_STORE_HEADERS, request);
    }
    return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, HEAD, POST" }, request);
  }

  // 7. POST /api/v1/admin/security/blocks/:id/revoke
  const revokeMatch = pathname.match(/^\/api\/v1\/admin\/security\/blocks\/([a-zA-Z0-9_-]+)\/revoke$/);
  if (revokeMatch) {
    if (method !== "POST") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "POST" }, request);
    }
    const body = await parseJsonBody(request);
    const result = await AdminSecurityService.revokeIpBlock(env, user, revokeMatch[1], body, request, ctx);
    return apiSuccess(result, "Đã gỡ lệnh chặn IP thành công.", 200, NO_STORE_HEADERS, request);
  }

  // 8. POST /api/v1/admin/security/blocks/:id/sync
  const syncBlockMatch = pathname.match(/^\/api\/v1\/admin\/security\/blocks\/([a-zA-Z0-9_-]+)\/sync$/);
  if (syncBlockMatch) {
    if (method !== "POST") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "POST" }, request);
    }
    const result = await AdminSecurityService.syncSingleBlockWaf(env, user, syncBlockMatch[1]);
    return apiSuccess(result, "Đã thực hiện đồng bộ Cloudflare WAF cho lệnh chặn.", 200, NO_STORE_HEADERS, request);
  }

  // 9. GET / PUT /api/v1/admin/security/policies
  if (pathname === "/api/v1/admin/security/policies") {
    if (method === "GET" || method === "HEAD") {
      const policy = await AdminSecurityService.getPolicy(env, user);
      return apiSuccess({ policy }, "Lấy chính sách an ninh thành công.", 200, NO_STORE_HEADERS, request);
    }
    if (method === "PUT" || method === "PATCH" || method === "POST") {
      const body = await parseJsonBody(request);
      const policy = await AdminSecurityService.updatePolicy(env, user, body, request, ctx);
      return apiSuccess({ policy }, "Đã cập nhật chính sách bảo vệ hệ thống.", 200, NO_STORE_HEADERS, request);
    }
    return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, PUT, PATCH" }, request);
  }

  // 10. POST /api/v1/admin/security/waf/sync & POST /waf/verify & GET /waf/logs
  if (pathname === "/api/v1/admin/security/waf/sync") {
    if (method !== "POST") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "POST" }, request);
    }
    const result = await AdminSecurityService.reconcileWaf(env, user);
    return apiSuccess(result, "Đã thực hiện đối soát Cloudflare WAF.", 200, NO_STORE_HEADERS, request);
  }

  if (pathname === "/api/v1/admin/security/waf/verify") {
    if (method !== "POST") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "POST" }, request);
    }
    const result = await AdminSecurityService.verifyWafEnforcement(env, user);
    const msg = result.wafProtected
      ? "Cloudflare Edge WAF Rule đã được xác minh đang chặn thực tế."
      : "Chưa thể xác nhận Cloudflare Edge WAF đang chặn thực tế (kiểm tra cấu hình hoặc trạng thái rule).";
    return apiSuccess(result, msg, 200, NO_STORE_HEADERS, request);
  }

  if (pathname === "/api/v1/admin/security/waf/logs") {
    if (method !== "GET" && method !== "HEAD") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
    }
    const result = await AdminSecurityService.listWafLogs(env, user, Object.fromEntries(url.searchParams));
    return apiSuccess(result, "Lấy lịch sử đồng bộ WAF thành công.", 200, NO_STORE_HEADERS, request);
  }

  // 11. GET /api/v1/admin/security/audit-logs
  if (pathname === "/api/v1/admin/security/audit-logs") {
    if (method !== "GET" && method !== "HEAD") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
    }
    const result = await AdminSecurityService.listAuditLogs(env, user, Object.fromEntries(url.searchParams));
    return apiSuccess(result, "Lấy nhật ký kiểm toán an ninh thành công.", 200, NO_STORE_HEADERS, request);
  }

  return apiError("NOT_FOUND", "Endpoint Security Center không tồn tại.", 404, null, NO_STORE_HEADERS, request);
}
