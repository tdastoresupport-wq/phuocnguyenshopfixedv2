/**
 * Middleware Xác thực & Phân quyền (Authentication & RBAC Middleware).
 *
 * Kiểm tra session token từ Cookie hoặc Authorization header,
 * xác minh quyền tại server, tuyệt đối không tin tưởng role gửi từ client.
 */

import { UserService } from "../services/user.service.js";
import { UnauthorizedError, ForbiddenError } from "../lib/errors.js";

const MAX_SESSION_TOKEN_LENGTH = 512;

/**
 * Parse Cookie header thành Map theo đúng tên cookie (tránh match nhầm substring).
 * @param {Request} request
 * @returns {Map<string, string>}
 */
export function parseRequestCookies(request) {
  const cookies = new Map();
  const cookieHeader = request?.headers?.get("Cookie") || "";
  if (!cookieHeader) return cookies;

  const parts = cookieHeader.split(";");
  for (const part of parts) {
    const eqIndex = part.indexOf("=");
    if (eqIndex <= 0) continue;
    const rawName = part.slice(0, eqIndex).trim();
    if (!rawName) continue;

    let rawValue = part.slice(eqIndex + 1).trim();
    if (rawValue.length >= 2 && rawValue.startsWith('"') && rawValue.endsWith('"')) {
      rawValue = rawValue.slice(1, -1).trim();
    }

    if (!cookies.has(rawName) || (!cookies.get(rawName) && rawValue)) {
      cookies.set(rawName, rawValue);
    }
  }

  return cookies;
}

/**
 * Trích xuất thông tin xác thực và phân tách rõ phương thức (cookie vs bearer).
 * Cookie HttpOnly `zevx_session` khác rỗng luôn được ưu tiên và không trộn lẫn Bearer.
 *
 * @param {Request} request
 * @returns {{ token: string|null, authMethod: "cookie"|"bearer"|null, hasCookie: boolean, hasBearer: boolean }}
 */
export function extractAuthCredentials(request) {
  const cookies = parseRequestCookies(request);
  const cookieToken = (cookies.get("zevx_session") || "").trim();
  const hasCookie = cookieToken.length > 0;

  const authHeader = (request?.headers?.get("Authorization") || "").trim();
  const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
  const bearerToken = bearerMatch && bearerMatch[1] ? bearerMatch[1].trim() : "";
  const hasBearer = bearerToken.length > 0;

  if (hasCookie) {
    return {
      token: cookieToken.length <= MAX_SESSION_TOKEN_LENGTH ? cookieToken : null,
      authMethod: "cookie",
      hasCookie: true,
      hasBearer,
    };
  }

  if (hasBearer) {
    return {
      token: bearerToken.length <= MAX_SESSION_TOKEN_LENGTH ? bearerToken : null,
      authMethod: "bearer",
      hasCookie: false,
      hasBearer: true,
    };
  }

  return { token: null, authMethod: null, hasCookie: false, hasBearer: false };
}

/**
 * Trích xuất Session Token từ Cookie hoặc Authorization Header.
 * @param {Request} request
 * @returns {string|null}
 */
export function extractSessionToken(request) {
  return extractAuthCredentials(request).token;
}

/**
 * Xác thực người dùng và gán thông tin vào context của request.
 * Không throw lỗi nếu không có token (hỗ trợ các route công khai có thông tin user tùy chọn).
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @param {{ strictAccountStatus?: boolean }} [options]
 * @returns {Promise<{ user: Object|null, sessionId: string|null, rawToken: string|null, authMethod: "cookie"|"bearer"|null, hasCookie: boolean, hasBearer: boolean }>}
 */
export async function authenticate(request, env, options = {}) {
  const { token, authMethod, hasCookie, hasBearer } = extractAuthCredentials(request);
  if (!token) {
    return { user: null, sessionId: null, rawToken: null, authMethod, hasCookie, hasBearer };
  }

  try {
    const { user, sessionId } = await UserService.validateSessionToken(env.DB, token);
    return { user, sessionId, rawToken: token, authMethod, hasCookie, hasBearer };
  } catch (error) {
    const isInactiveError =
      error.code === "ACCOUNT_NOT_ACTIVE" || error.code === "ACCOUNT_INACTIVE";
    if (
      error instanceof UnauthorizedError ||
      error.status === 401 ||
      error.statusCode === 401 ||
      error.code === "TOKEN_REQUIRED" ||
      error.code === "SESSION_NOT_FOUND" ||
      error.code === "SESSION_REVOKED" ||
      error.code === "SESSION_EXPIRED" ||
      (!options.strictAccountStatus && isInactiveError)
    ) {
      return { user: null, sessionId: null, rawToken: null, authMethod: null, hasCookie, hasBearer };
    }
    // Lỗi cơ sở dữ liệu D1 hoặc tài khoản bị khóa ở route bắt buộc xác thực: ném nguyên lỗi
    throw error;
  }
}

/**
 * Middleware bắt buộc phải đăng nhập.
 *
 * @param {Function} handler Hàm xử lý route
 * @returns {Function}
 */
export function requireAuth(handler) {
  return async (request, env, context = {}) => {
    const { user, sessionId, rawToken } = await authenticate(request, env, { strictAccountStatus: true });
    if (!user) {
      throw new UnauthorizedError("Yêu cầu đăng nhập để truy cập tài nguyên này.");
    }
    context.user = user;
    context.sessionId = sessionId;
    context.rawToken = rawToken;
    return await handler(request, env, context);
  };
}

/**
 * Kiểm tra xem người dùng có quyền truy cập tài nguyên Seller hay không.
 * @param {Object|null} user
 * @returns {boolean}
 */
export function canAccessSellerResource(user) {
  if (!user || user.status !== "active") return false;
  return user.role === "seller" || user.role === "admin" || user.role === "super_admin";
}

/**
 * Middleware bắt buộc quyền Seller (hoặc Admin/Super Admin).
 *
 * @param {Function} handler Hàm xử lý route
 * @returns {Function}
 */
export function requireSeller(handler) {
  return async (request, env, context = {}) => {
    const { user, sessionId, rawToken } = await authenticate(request, env, { strictAccountStatus: true });
    if (!user) {
      throw new UnauthorizedError("Yêu cầu đăng nhập để truy cập cổng bán sỉ Seller.");
    }

    if (!canAccessSellerResource(user)) {
      throw new ForbiddenError("Bạn không có quyền truy cập cổng bán sỉ Seller.");
    }

    context.user = user;
    context.sessionId = sessionId;
    context.rawToken = rawToken;
    return await handler(request, env, context);
  };
}

/**
 * Middleware bắt buộc quyền Quản trị viên (Admin hoặc Super Admin).
 *
 * @param {Function} handler Hàm xử lý route
 * @returns {Function}
 */
export function requireAdmin(handler) {
  return async (request, env, context = {}) => {
    const { user, sessionId, rawToken } = await authenticate(request, env, { strictAccountStatus: true });
    if (!user) {
      throw new UnauthorizedError("Yêu cầu đăng nhập để truy cập chức năng quản trị.");
    }

    if (user.role !== "admin" && user.role !== "super_admin") {
      throw new ForbiddenError("Bạn không có quyền quản trị viên.");
    }

    context.user = user;
    context.sessionId = sessionId;
    context.rawToken = rawToken;
    return await handler(request, env, context);
  };
}

/**
 * Middleware kiểm tra Role cụ thể.
 *
 * @param {string|string[]} roles Danh sách role được phép
 * @param {Function} handler
 * @returns {Function}
 */
export function requireRole(roles, handler) {
  const roleList = Array.isArray(roles) ? roles : [roles];
  return async (request, env, context = {}) => {
    const { user, sessionId, rawToken } = await authenticate(request, env, { strictAccountStatus: true });
    if (!user) {
      throw new UnauthorizedError("Yêu cầu đăng nhập để tiếp tục.");
    }

    if (!roleList.includes(user.role) && user.role !== "super_admin") {
      throw new ForbiddenError("Bạn không có vai trò phù hợp để truy cập chức năng này.");
    }

    context.user = user;
    context.sessionId = sessionId;
    context.rawToken = rawToken;
    return await handler(request, env, context);
  };
}
