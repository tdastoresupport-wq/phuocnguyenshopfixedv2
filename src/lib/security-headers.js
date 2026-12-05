/**
 * Module quản lý HTTP Security Headers cho ZevX Store.
 *
 * Tuân thủ quy chuẩn bảo mật:
 * - Content-Security-Policy (CSP) hạn chế tài nguyên cùng origin.
 * - Chống MIME-sniffing, clickjacking, framing.
 * - Hạn chế quyền truy cập thiết bị (Permissions-Policy).
 * - HSTS trên kết nối HTTPS.
 */

export const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "X-Permitted-Cross-Domain-Policies": "none",
  "X-DNS-Prefetch-Control": "off",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-site",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "Content-Security-Policy": [
    "default-src 'self'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "object-src 'none'",
    "frame-src https://challenges.cloudflare.com",
    "img-src 'self' data: blob: https://img.vietqr.io https://qr.sepay.vn",
    "style-src 'self'",
    "script-src 'self' https://challenges.cloudflare.com",
    "font-src 'self' data:",
    "connect-src 'self'",
  ].join("; "),
};

export const CANDIDATE_STRICT_CSP_REPORT_ONLY = [
  "default-src 'self'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "object-src 'none'",
  "frame-src https://challenges.cloudflare.com",
  "img-src 'self' data: blob:",
  "style-src 'self'",
  "script-src 'self' https://challenges.cloudflare.com",
  "font-src 'self' data:",
  "connect-src 'self'",
].join("; ");

export const HSTS_HEADER = "max-age=31536000; includeSubDomains";

/**
 * Bổ sung HTTP Security Headers vào Response mà không làm mất headers gốc.
 *
 * @param {Response} response Response ban đầu
 * @param {Request} [request] Request ban đầu để kiểm tra giao thức HTTPS
 * @param {Record<string, any>} [env] Environment bindings (tùy chọn cho Report-Only CSP)
 * @returns {Response} Response mới có đầy đủ security headers
 */
export function applySecurityHeaders(response, request, env = {}) {
  const headers = new Headers(response.headers);

  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    headers.set(name, value);
  }

  // Bật HSTS khi chạy trên HTTPS và không hạ cấp header HSTS hiện hữu
  if (request) {
    try {
      const url = new URL(request.url);
      if (url.protocol === "https:") {
        headers.set("Strict-Transport-Security", HSTS_HEADER);
      }

      const lowerPath = url.pathname.toLowerCase();
      const isSensitiveDynamicArea =
        lowerPath === "/api" ||
        lowerPath.startsWith("/api/") ||
        lowerPath === "/admin" ||
        (lowerPath.startsWith("/admin/") && !lowerPath.startsWith("/admin/assets/")) ||
        lowerPath === "/seller" ||
        (lowerPath.startsWith("/seller/") && !lowerPath.startsWith("/seller/assets/"));

      if (isSensitiveDynamicArea && !headers.get("Cache-Control")?.includes("no-store")) {
        headers.set("Cache-Control", getCacheControlHeader("api"));
        headers.set("Pragma", "no-cache");
      }
    } catch {
      // Bỏ qua nếu request.url không parse được URL hợp lệ
    }
  }

  // Hỗ trợ thu thập telemetry CSP Report-Only (ví dụ kiểm chứng việc loại bỏ img.vietqr.io ngoài origin)
  if (env?.SECURITY_CSP_REPORT_ONLY === "true" && !headers.has("Content-Security-Policy-Report-Only")) {
    headers.set("Content-Security-Policy-Report-Only", CANDIDATE_STRICT_CSP_REPORT_ONLY);
  }

  const isHead = Boolean(request && request.method === "HEAD");
  const isNullBodyStatus = [101, 204, 205, 304].includes(response.status);
  const body = isHead || isNullBodyStatus ? null : response.body;

  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export const addSecurityHeaders = applySecurityHeaders;

/**
 * Trả về giá trị Cache-Control phù hợp theo loại nội dung.
 *
 * @param {'html' | 'api' | 'maintenance' | 'static'} type Loại nội dung
 * @returns {string} Chuỗi Cache-Control
 */
export function getCacheControlHeader(type) {
  switch (type) {
    case "api":
    case "maintenance":
      return "no-store, no-cache, must-revalidate, max-age=0";
    case "html":
      return "no-cache, must-revalidate";
    case "static":
      return "public, max-age=86400, stale-while-revalidate=604800";
    default:
      return "no-cache";
  }
}
