import { safeError } from "../lib/logger.js";
/**
 * API Router cho Tuyến Xác thực /api/v1/auth/*
 */

import { UserService } from "../services/user.service.js";
import { CartService } from "../services/cart.service.js";
import { authenticate, extractSessionToken } from "../middleware/auth.js";
import { extractCartSessionToken } from "./cart.js";
import { checkRateLimit, getClientIp } from "../lib/rate-limit.js";
import { parseJsonBody } from "../lib/http.js";
import { apiSuccess, apiError } from "../lib/response.js";
import { UnauthorizedError, ForbiddenError } from "../lib/errors.js";
import {
  consumeTurnstileReplayToken,
  enforceTurnstileIfConfigured,
  isTurnstileEnforced,
} from "../lib/turnstile.js";
import { writeSecurityEvent } from "../lib/security-defense.js";
import { clearAutoRiskRestrictionsOnPrivilegedLogin } from "../services/security/edge-enforcement.service.js";
import { generateId, getPasswordPepperConfig } from "../lib/crypto.js";

/**
 * Điều phối các request xác thực:
 * - GET  /api/v1/auth/turnstile-config (Public sitekey config khi bật Turnstile)
 * - POST /api/v1/auth/register (Kèm hợp nhất giỏ hàng khách & Turnstile verification)
 * - POST /api/v1/auth/login    (Kèm hợp nhất giỏ hàng khách, xoay vòng session & Turnstile verification)
 * - POST /api/v1/auth/logout
 * - GET  /api/v1/auth/me
 * - POST /api/v1/auth/forgot-password (Báo rõ trạng thái email service)
 * - POST /api/v1/auth/reset-password
 */
export async function handleAuthApi(request, env, url, ctx = null) {
  const pathname = url.pathname.replace(/\/$/, "");
  const method = request.method;
  const clientIp = getClientIp(request, env);
  const correlationId =
    request.headers.get("CF-Ray") ||
    request.headers.get("X-Correlation-Id") ||
    generateId("req_");

  // 0. GET /api/v1/auth/turnstile-config (Chỉ trả sitekey public, tuyệt đối không trả secret)
  if (pathname === "/api/v1/auth/turnstile-config") {
    if (method !== "GET" && method !== "HEAD") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không được hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
    }
    const siteKey = typeof env?.TURNSTILE_SITE_KEY === "string" ? env.TURNSTILE_SITE_KEY.trim() : "";
    const enabled = isTurnstileEnforced(env) && Boolean(siteKey);
    return apiSuccess(
      { enabled, siteKey: enabled ? siteKey : "" },
      "Lấy cấu hình bảo mật thành công.",
      200,
      {},
      request,
    );
  }

  // 1. POST /api/v1/auth/register
  if (pathname === "/api/v1/auth/register") {
    if (method !== "POST") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không được hỗ trợ.", 405, null, { Allow: "POST" }, request);
    }

    await checkRateLimit(env.DB, {
      key: clientIp,
      action: "register",
      maxRequests: 10,
      windowSeconds: 60,
      failClosed: true,
      correlationId,
    });

    const body = await parseJsonBody(request, { maxBytes: 16384 });
    const turnstileToken =
      body?.turnstileToken || body?.["cf-turnstile-response"] || request.headers.get("CF-Turnstile-Response") || "";
    const turnstileRes = await enforceTurnstileIfConfigured({
      token: turnstileToken,
      request,
      env,
      expectedAction: "register",
    });
    if (!turnstileRes.ok) {
      await writeSecurityEvent(env, ctx, request, {
        eventType: "turnstile_verification_failed",
        severity: "medium",
        details: { endpoint: pathname, reason: turnstileRes.reason || "invalid" },
      });
      throw new ForbiddenError(
        "Xác minh chống bot (Turnstile) không thành công hoặc đã hết hạn.",
        "TURNSTILE_FAILED",
      );
    }
    if (!turnstileRes.skipped && turnstileToken) {
      const replayRes = await consumeTurnstileReplayToken(env.DB, {
        token: turnstileToken,
        action: "register",
        ipAddress: clientIp,
      });
      if (!replayRes.ok) {
        await writeSecurityEvent(env, ctx, request, {
          eventType: "turnstile_verification_failed",
          severity: "high",
          details: { endpoint: pathname, reason: replayRes.reason || "replay" },
        });
        throw new ForbiddenError(
          "Mã xác minh Turnstile đã được sử dụng (từ chối replay).",
          "TURNSTILE_FAILED",
        );
      }
    }

    const previousToken = extractSessionToken(request);
    const pepperCfg = getPasswordPepperConfig(env);
    const result = await UserService.register(env.DB, {
      username: body?.username,
      email: body?.email,
      password: body?.password,
      full_name: body?.full_name ?? body?.fullName,
      phone: body?.phone,
      previousToken,
      ...pepperCfg,
    });

    const guestCartSession = extractCartSessionToken(request);
    const cookiesToSet = [result.cookie];

    if (guestCartSession) {
      try {
        await CartService.mergeGuestCart(env.DB, {
          userId: result.user.id,
          sessionIdentifier: guestCartSession,
        });
        cookiesToSet.push("zevx_cart_session=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure");
      } catch (err) {
        safeError("ZevX Auth", "Failed to merge guest cart:", err?.message || err);
      }
    }

    return apiSuccess(
      { user: result.user },
      "Đăng ký tài khoản thành công.",
      201,
      { "Set-Cookie": cookiesToSet },
      request,
    );
  }

  // 2. POST /api/v1/auth/login
  if (pathname === "/api/v1/auth/login") {
    if (method !== "POST") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không được hỗ trợ.", 405, null, { Allow: "POST" }, request);
    }

    await checkRateLimit(env.DB, {
      key: clientIp,
      action: "login",
      maxRequests: 10,
      windowSeconds: 60,
      failClosed: true,
      correlationId,
    });

    const body = await parseJsonBody(request, { maxBytes: 16384 });
    const turnstileToken =
      body?.turnstileToken || body?.["cf-turnstile-response"] || request.headers.get("CF-Turnstile-Response") || "";
    const turnstileRes = await enforceTurnstileIfConfigured({
      token: turnstileToken,
      request,
      env,
      expectedAction: "login",
    });
    if (!turnstileRes.ok) {
      await writeSecurityEvent(env, ctx, request, {
        eventType: "turnstile_verification_failed",
        severity: "medium",
        details: { endpoint: pathname, reason: turnstileRes.reason || "invalid" },
      });
      throw new ForbiddenError(
        "Xác minh chống bot (Turnstile) không thành công hoặc đã hết hạn.",
        "TURNSTILE_FAILED",
      );
    }
    if (!turnstileRes.skipped && turnstileToken) {
      const replayRes = await consumeTurnstileReplayToken(env.DB, {
        token: turnstileToken,
        action: "login",
        ipAddress: clientIp,
      });
      if (!replayRes.ok) {
        await writeSecurityEvent(env, ctx, request, {
          eventType: "turnstile_verification_failed",
          severity: "high",
          details: { endpoint: pathname, reason: replayRes.reason || "replay" },
        });
        throw new ForbiddenError(
          "Mã xác minh Turnstile đã được sử dụng (từ chối replay).",
          "TURNSTILE_FAILED",
        );
      }
    }

    const previousToken = extractSessionToken(request);
    const pepperCfg = getPasswordPepperConfig(env);
    let result;
    try {
      result = await UserService.login(env.DB, {
        identifier: body?.identifier,
        password: body?.password,
        previousToken,
        correlationId,
        ...pepperCfg,
      });
    } catch (loginErr) {
      await writeSecurityEvent(env, ctx, request, {
        eventType: "authentication_failure",
        severity: "medium",
        details: {
          endpoint: "/api/v1/auth/login",
          correlationId,
          code: loginErr?.code || "INVALID_CREDENTIALS",
          status: loginErr?.status || 401,
        },
      });
      throw loginErr;
    }

    if (["admin", "super_admin", "seller"].includes(result?.user?.role)) {
      await writeSecurityEvent(env, ctx, request, {
        eventType: "privileged_authentication_success",
        severity: "low",
        details: {
          userId: result.user.id,
          role: result.user.role,
        },
      });
      if (result.user.role === "admin" || result.user.role === "super_admin") {
        await clearAutoRiskRestrictionsOnPrivilegedLogin(env, request);
      }
    }

    const guestCartSession = extractCartSessionToken(request);
    const cookiesToSet = [result.cookie];

    if (guestCartSession) {
      try {
        await CartService.mergeGuestCart(env.DB, {
          userId: result.user.id,
          sessionIdentifier: guestCartSession,
        });
        cookiesToSet.push("zevx_cart_session=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure");
      } catch (err) {
        safeError("ZevX Auth", "Failed to merge guest cart:", err?.message || err);
      }
    }

    return apiSuccess(
      { user: result.user },
      "Đăng nhập thành công.",
      200,
      { "Set-Cookie": cookiesToSet },
      request,
    );
  }

  // 3. POST /api/v1/auth/logout
  if (pathname === "/api/v1/auth/logout") {
    if (method !== "POST") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không được hỗ trợ.", 405, null, { Allow: "POST" }, request);
    }

    const token = extractSessionToken(request);
    const result = await UserService.logout(env.DB, token);

    return apiSuccess(
      null,
      "Đăng xuất thành công.",
      200,
      { "Set-Cookie": result.cookie },
      request,
    );
  }

  // 4. GET /api/v1/auth/me
  if (pathname === "/api/v1/auth/me") {
    if (method !== "GET" && method !== "HEAD") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không được hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
    }

    const { user } = await authenticate(request, env, { strictAccountStatus: true });
    if (!user) {
      throw new UnauthorizedError("Yêu cầu đăng nhập để xem thông tin tài khoản.");
    }

    return apiSuccess({ user }, "Lấy thông tin tài khoản thành công.", 200, {}, request);
  }

  // 5. POST /api/v1/auth/forgot-password
  if (pathname === "/api/v1/auth/forgot-password") {
    if (method !== "POST") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không được hỗ trợ.", 405, null, { Allow: "POST" }, request);
    }
    await checkRateLimit(env.DB, {
      key: clientIp,
      action: "password_reset",
      maxRequests: 5,
      windowSeconds: 60,
      failClosed: true,
    });
    return apiError(
      "SERVICE_UNAVAILABLE",
      "Dịch vụ gửi email khôi phục mật khẩu đang chờ cấu hình email provider từ quản trị viên.",
      503,
      { provider_status: "pending_configuration" },
      {},
      request,
    );
  }

  // 6. POST /api/v1/auth/reset-password
  if (pathname === "/api/v1/auth/reset-password") {
    if (method !== "POST") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không được hỗ trợ.", 405, null, { Allow: "POST" }, request);
    }
    await checkRateLimit(env.DB, {
      key: clientIp,
      action: "password_reset",
      maxRequests: 5,
      windowSeconds: 60,
      failClosed: true,
    });
    return apiError(
      "SERVICE_UNAVAILABLE",
      "Dịch vụ đặt lại mật khẩu qua email đang chờ cấu hình email provider từ quản trị viên.",
      503,
      { provider_status: "pending_configuration" },
      {},
      request,
    );
  }

  return apiError("NOT_FOUND", "Endpoint xác thực không tồn tại.", 404, null, {}, request);
}
