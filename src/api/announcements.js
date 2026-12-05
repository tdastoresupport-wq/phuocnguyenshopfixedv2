/**
 * API Router Khách hàng: /api/v1/announcements/*
 *
 * Tuyến công khai cho Storefront Popup:
 * - GET /api/v1/announcements/active: Lấy chiến dịch đang hiển thị cho khách truy cập
 * - POST /api/v1/announcements/:id/events: Ghi nhận lượt xem, đóng và click CTA
 */

import { AnnouncementsService } from "../services/announcements.service.js";
import { authenticate } from "../middleware/auth.js";
import { checkRateLimit, getClientIp } from "../lib/rate-limit.js";
import { parseJsonBody } from "../lib/http.js";
import { apiSuccess, apiError } from "../lib/response.js";

export async function handleAnnouncementsApi(request, env, url) {
  const pathname = url.pathname.replace(/\/$/, "");
  const method = request.method;
  const clientIp = getClientIp(request, env);

  // 1. GET /api/v1/announcements/active
  if (pathname === "/api/v1/announcements/active") {
    if (method !== "GET" && method !== "HEAD") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không được hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
    }

    let user = null;
    try {
      const authResult = await authenticate(request, env);
      user = authResult?.user || null;
    } catch {
      user = null;
    }

    const clientPath = url.searchParams.get("path") || "/";
    const announcement = await AnnouncementsService.getActiveAnnouncement(env.DB, {
      user,
      pathname: clientPath,
    });

    // Chống cache poisoning giữa người dùng đã đăng nhập (users_only) và khách vãng lai (guests_only)
    const hasAuthHeaderOrCookie = Boolean(
      user ||
      request.headers.get("Authorization") ||
      (request.headers.get("Cookie") || "").includes("zevx_session=")
    );

    return apiSuccess(
      announcement,
      announcement ? "Lấy thông báo chiến dịch thành công." : "Không có thông báo nào đang hoạt động.",
      200,
      {
        "Cache-Control": hasAuthHeaderOrCookie ? "private, no-store, max-age=0" : "public, max-age=30",
        Vary: "Cookie, Authorization",
      },
      request
    );
  }

  // 2. POST /api/v1/announcements/:id/events
  const eventMatch = pathname.match(/^\/api\/v1\/announcements\/([^/]+)\/events$/);
  if (eventMatch) {
    if (method !== "POST") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không được hỗ trợ.", 405, null, { Allow: "POST" }, request);
    }

    await checkRateLimit(env.DB, {
      key: clientIp,
      action: "announcement_event",
      maxRequests: 60,
      windowSeconds: 60,
    });

    const id = eventMatch[1];
    const body = await parseJsonBody(request, { maxBytes: 4096 });
    const eventType = body?.type || "impression";

    const recorded = await AnnouncementsService.recordEvent(env.DB, id, eventType);
    return apiSuccess({ recorded }, "Ghi nhận sự kiện thông báo thành công.", 200, {}, request);
  }

  return apiError("API_NOT_FOUND", "Endpoint thông báo không tồn tại.", 404, null, {}, request);
}
