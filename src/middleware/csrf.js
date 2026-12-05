/**
 * Middleware chống tấn công CSRF (Cross-Site Request Forgery) cho các yêu cầu thay đổi trạng thái.
 *
 * Phân biệt rạch ròi:
 * - Cookie-authenticated requests (`zevx_session`): kiểm tra chặt Sec-Fetch-Site, Origin, Referer;
 *   từ chối thiếu Origin+Referer trong production/preview/staging hoặc mọi domain không phải test/local.
 * - Bearer-only API requests (không kèm session cookie): miễn CSRF token trình duyệt.
 * - Server-to-server webhooks (`/api/webhooks/*`, `/api/v1/webhooks/*`): miễn trình duyệt, dùng chữ ký webhook.
 * - Guest cart / Auth cookie-issuing endpoints (`/api/v1/auth/*`): chặn nếu trình duyệt gửi header cross-site / Origin không hợp lệ.
 */

import { ForbiddenError } from "../lib/errors.js";
import { extractAuthCredentials, parseRequestCookies } from "./auth.js";

const STATE_CHANGING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const ALLOWED_SCHEMES = new Set(["http:", "https:"]);
const ALLOWED_FETCH_SITES = new Set(["same-origin", "none"]);

function isWebhookPath(pathname) {
  return pathname.startsWith("/api/webhooks/") || pathname.startsWith("/api/v1/webhooks/");
}

function isAuthBrowserRoute(pathname) {
  return pathname.startsWith("/api/v1/auth/") || pathname.startsWith("/api/v1/security/challenge/");
}

function parseStrictHttpOrigin(rawHeaderValue, label) {
  const trimmed = String(rawHeaderValue || "").trim();
  if (!trimmed || trimmed.toLowerCase() === "null") {
    throw new ForbiddenError(`Từ chối xử lý: Header ${label} không hợp lệ hoặc null.`, "CSRF_BLOCKED");
  }
  try {
    const parsed = new URL(trimmed);
    if (!ALLOWED_SCHEMES.has(parsed.protocol) || parsed.origin === "null") {
      throw new ForbiddenError(`Từ chối xử lý: Giao thức ${label} không được phép.`, "CSRF_BLOCKED");
    }
    return parsed.origin;
  } catch (e) {
    if (e instanceof ForbiddenError) throw e;
    throw new ForbiddenError(`Từ chối xử lý: Header ${label} không hợp lệ.`, "CSRF_BLOCKED");
  }
}

/**
 * Kiểm tra tính an toàn nguồn gốc của request (Origin, Referer & Sec-Fetch-Site).
 *
 * @param {Request} request
 * @param {Record<string, any>} [env]
 * @throws {ForbiddenError} Nếu vi phạm nguồn gốc
 */
export function verifyCsrf(request, env) {
  const method = String(request?.method || "GET").toUpperCase();
  if (!STATE_CHANGING_METHODS.has(method)) {
    return;
  }

  const requestUrl = new URL(request.url);
  if (isWebhookPath(requestUrl.pathname)) {
    return; // Server-to-server webhook dùng chữ ký HMAC/API key riêng
  }

  const { hasCookie } = extractAuthCredentials(request);
  const cookies = parseRequestCookies(request);
  const hasCartCookie = Boolean((cookies.get("zevx_cart_session") || "").trim());
  const isAuthRoute = isAuthBrowserRoute(requestUrl.pathname);

  // Pure Bearer / anonymous API calls không dùng cookie và không thuộc auth browser flow -> miễn CSRF
  if (!hasCookie && !hasCartCookie && !isAuthRoute) {
    return;
  }

  // 1. Kiểm tra Fetch Metadata (Sec-Fetch-Site)
  const secFetchSite = request.headers.get("Sec-Fetch-Site");
  if (secFetchSite !== null) {
    const normalizedFetchSite = secFetchSite.trim().toLowerCase();
    if (!ALLOWED_FETCH_SITES.has(normalizedFetchSite)) {
      throw new ForbiddenError("Từ chối xử lý: Yêu cầu Cross-Site bị chặn bởi chính sách CSRF.", "CSRF_BLOCKED");
    }
  }

  const origin = request.headers.get("Origin");
  const referer = request.headers.get("Referer");

  // 2. Mọi cookie-authenticated request thiếu CẢ Origin lẫn Referer phải fail-closed trong production/preview/non-test
  if (hasCookie && origin === null && referer === null) {
    const appEnv = String(env?.APP_ENV || "").trim().toLowerCase();
    const isLocalhost = requestUrl.hostname === "localhost" || requestUrl.hostname === "127.0.0.1";
    const isExplicitTestOrDev = appEnv === "test" || appEnv === "development" || appEnv === "dev";
    const isDeployedEnv = appEnv === "production" || appEnv === "preview" || appEnv === "staging";
    const allowMissingHeaders = !isDeployedEnv && (isExplicitTestOrDev || isLocalhost);

    if (!allowMissingHeaders) {
      throw new ForbiddenError("Từ chối xử lý: Yêu cầu thiếu thông tin nguồn gốc (Origin/Referer).", "CSRF_BLOCKED");
    }
  }

  // 3. Nếu có Origin (kể cả chuỗi rỗng hoặc "null"), bắt buộc khớp chính xác scheme + host + port
  if (origin !== null) {
    const parsedOrigin = parseStrictHttpOrigin(origin, "Origin");
    if (parsedOrigin !== requestUrl.origin) {
      throw new ForbiddenError("Từ chối xử lý: Nguồn gốc request (Origin) không hợp lệ.", "CSRF_BLOCKED");
    }
  }

  // 4. Nếu có Referer (kể cả khi đã có Origin), bắt buộc cùng origin hợp lệ
  if (referer !== null) {
    const parsedRefererOrigin = parseStrictHttpOrigin(referer, "Referer");
    if (parsedRefererOrigin !== requestUrl.origin) {
      throw new ForbiddenError("Từ chối xử lý: Header Referer không hợp lệ.", "CSRF_BLOCKED");
    }
  }
}
