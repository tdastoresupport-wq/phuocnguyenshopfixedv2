/**
 * Module cung cấp các hàm hỗ trợ HTTP xử lý request/response cho Cloudflare Worker.
 */

import { applySecurityHeaders, getCacheControlHeader } from "./security-headers.js";
import { PayloadTooLargeError, ValidationError } from "./errors.js";
import { canonicalizePathname } from "./security-defense.js";

const STATIC_EXTENSIONS = new Set([
  ".css",
  ".js",
  ".mjs",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".svg",
  ".ico",
  ".woff",
  ".woff2",
  ".ttf",
  ".eot",
  ".mp4",
  ".webm",
  ".json",
  ".txt",
  ".map",
  ".webmanifest",
]);

/**
 * Trả về JSON Response thống nhất, kèm security headers và cache-control an toàn.
 *
 * @param {any} data Dữ liệu trả về
 * @param {number} status HTTP status code (mặc định 200)
 * @param {Record<string, string>} extraHeaders Headers bổ sung
 * @param {Request} [request] Request ban đầu
 * @returns {Response}
 */
export function jsonResponse(data, status = 200, extraHeaders = {}, request = undefined) {
  const isHead = request && request.method === "HEAD";
  const headers = new Headers();
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("Cache-Control", getCacheControlHeader("api"));
  headers.set("Pragma", "no-cache");

  if (extraHeaders) {
    for (const [key, value] of Object.entries(extraHeaders)) {
      if (Array.isArray(value)) {
        for (const item of value) {
          headers.append(key, item);
        }
      } else if (value !== undefined && value !== null) {
        headers.set(key, value);
      }
    }
  }

  const response = new Response(isHead ? null : JSON.stringify(data), {
    status,
    headers,
  });

  return applySecurityHeaders(response, request);
}

/**
 * Trả về HTML Response kèm security headers.
 *
 * @param {string} html Nội dung HTML
 * @param {number} status HTTP status code (mặc định 200)
 * @param {Record<string, string>} extraHeaders Headers bổ sung
 * @param {Request} [request] Request ban đầu
 * @returns {Response}
 */
export function htmlResponse(html, status = 200, extraHeaders = {}, request = undefined) {
  const isHead = request && request.method === "HEAD";
  const headers = new Headers({
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": status >= 500
      ? getCacheControlHeader("maintenance")
      : getCacheControlHeader("html"),
    ...extraHeaders,
  });

  const response = new Response(isHead ? null : html, {
    status,
    headers,
  });

  return applySecurityHeaders(response, request);
}

/**
 * Trả về Plain Text Response kèm security headers.
 *
 * @param {string} text Nội dung text
 * @param {number} status HTTP status code (mặc định 200)
 * @param {Record<string, string>} extraHeaders Headers bổ sung
 * @param {Request} [request] Request ban đầu
 * @returns {Response}
 */
export function textResponse(text, status = 200, extraHeaders = {}, request = undefined) {
  const isHead = request && request.method === "HEAD";
  const headers = new Headers({
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": getCacheControlHeader("api"),
    ...extraHeaders,
  });

  const response = new Response(isHead ? null : text, {
    status,
    headers,
  });

  return applySecurityHeaders(response, request);
}

/**
 * Kiểm tra xem request có phải là request yêu cầu tài nguyên tĩnh không (CSS, JS, ảnh, font).
 *
 * @param {URL} url
 * @returns {boolean}
 */
export function isStaticAssetRequest(url) {
  const pathname = url.pathname.toLowerCase();

  if (pathname.startsWith("/assets/")) {
    return true;
  }

  const lastDotIndex = pathname.lastIndexOf(".");
  if (lastDotIndex !== -1) {
    const ext = pathname.slice(lastDotIndex);
    return STATIC_EXTENSIONS.has(ext);
  }

  return false;
}

/**
 * Kiểm tra xem request có phải là request yêu cầu tài liệu HTML không.
 *
 * @param {Request} request
 * @param {URL} url
 * @returns {boolean}
 */
export function isHtmlRequest(request, url) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return false;
  }

  const pathname = canonicalizePathname(url.pathname).toLowerCase();
  const canonicalUrl = new URL(url.href);
  canonicalUrl.pathname = pathname;

  // Bỏ qua các file tĩnh như CSS, JS, ảnh
  if (isStaticAssetRequest(canonicalUrl)) {
    return false;
  }

  // Yêu cầu tài liệu HTML cụ thể (.html / .htm)
  if (pathname.endsWith(".html") || pathname.endsWith(".htm")) {
    return true;
  }

  // Đường dẫn khu vực Admin & Seller (không phải tài nguyên tĩnh) luôn qua cổng bảo mật & DB bất kể Accept header
  if (
    pathname === "/admin" ||
    pathname.startsWith("/admin/") ||
    pathname === "/seller" ||
    pathname.startsWith("/seller/")
  ) {
    return true;
  }

  // Trang chủ, trailing slash hoặc đường dẫn không có phần mở rộng
  if (pathname === "/" || pathname.endsWith("/") || !pathname.includes(".")) {
    const accept = request.headers.get("Accept") || "";
    // Trả về true nếu là browser document request hoặc chấp nhận text/html hoặc không chỉ định
    return accept === "" || accept.includes("text/html") || accept.includes("*/*");
  }

  return false;
}

/**
 * Đọc nội dung stream body của Request với giới hạn dung lượng thực tế (chống bypass Content-Length bằng chunked encoding).
 * @param {Request} request
 * @param {number} [maxBytes=1048576] Mặc định 1MB
 * @returns {Promise<string>}
 */
export async function readRequestTextWithLimit(request, maxBytes = 1048576) {
  const declaredLen = parseInt(request.headers.get("Content-Length") || "0", 10);
  if (!Number.isNaN(declaredLen) && declaredLen > maxBytes) {
    throw new PayloadTooLargeError("Dữ liệu gửi lên vượt quá giới hạn cho phép (1MB).");
  }

  if (!request.body) {
    return "";
  }

  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8");
  const chunks = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new PayloadTooLargeError("Dữ liệu gửi lên vượt quá giới hạn cho phép (1MB).");
        }
        chunks.push(decoder.decode(value, { stream: true }));
      }
    }
    chunks.push(decoder.decode());
    return chunks.join("");
  } finally {
    reader.releaseLock();
  }
}

/**
 * Phân tích JSON body an toàn có giới hạn dung lượng.
 * Hỗ trợ cả chữ ký `(request, maxBytes)` và `(request, { maxBytes })`.
 * @param {Request} request
 * @param {number|{ maxBytes?: number }} [maxBytesOrOptions=1048576]
 * @returns {Promise<any>}
 */
export async function parseJsonBody(request, maxBytesOrOptions = 1048576) {
  const resolvedLimit =
    maxBytesOrOptions && typeof maxBytesOrOptions === "object"
      ? Number(maxBytesOrOptions.maxBytes ?? 1048576)
      : Number(maxBytesOrOptions ?? 1048576);
  const safeMaxBytes = Number.isFinite(resolvedLimit) && resolvedLimit > 0 ? resolvedLimit : 1048576;

  const raw = await readRequestTextWithLimit(request, safeMaxBytes);
  if (!raw || !raw.trim()) {
    return {};
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") {
      throw new ValidationError("Dữ liệu JSON không hợp lệ.");
    }
    return parsed;
  } catch (err) {
    if (err instanceof ValidationError) throw err;
    throw new ValidationError("Định dạng JSON trong yêu cầu không hợp lệ.");
  }
}

/**
 * Kiểm tra và chuẩn hóa URL chuyển hướng chỉ cho phép cùng origin hoặc đường dẫn tương đối an toàn (chống Open Redirect).
 * @param {string|null|undefined} candidateUrl
 * @param {string} allowedOrigin Origin hợp lệ (vd: https://phuoc-nguyen-store.pages.dev)
 * @param {string|null} [fallbackUrl=null]
 * @returns {string|null}
 */
export function sanitizeSameOriginUrl(candidateUrl, allowedOrigin, fallbackUrl = null) {
  if (!candidateUrl || typeof candidateUrl !== "string") {
    return fallbackUrl;
  }
  const trimmed = candidateUrl.trim();
  if (!trimmed) return fallbackUrl;

  // Chặn protocol-relative //evil.com, backslash /\evil.com, control chars
  if (trimmed.startsWith("//") || trimmed.includes("\\") || /[\u0000-\u001F\u007F]/.test(trimmed)) {
    throw new ValidationError("URL chuyển hướng không hợp lệ hoặc không thuộc tên miền cửa hàng.");
  }

  if (trimmed.startsWith("/")) {
    return `${allowedOrigin}${trimmed}`;
  }

  try {
    const parsed = new URL(trimmed);
    const expected = new URL(allowedOrigin);
    if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.origin !== expected.origin) {
      throw new ValidationError("URL chuyển hướng bắt buộc phải thuộc cùng tên miền cửa hàng.");
    }
    return parsed.toString();
  } catch (err) {
    if (err instanceof ValidationError) throw err;
    throw new ValidationError("URL chuyển hướng không đúng định dạng.");
  }
}
