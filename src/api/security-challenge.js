/**
 * Public Security Challenge API Router (`/api/v1/security/challenge/*`).
 *
 * Bảo đảm:
 * - Cung cấp endpoint tách biệt hoàn toàn với Rate Limit (HTTP 429) và Block (HTTP 403 IP_BLOCKED).
 * - Không bao giờ trả về bí mật (`TURNSTILE_SECRET_KEY`).
 * - Mọi thử thách đều dùng nonce ngẫu nhiên 1 lần, kiểm tra IP từ `CF-Connecting-IP`,
 *   xác minh Cloudflare Turnstile `siteverify` đúng action `security_challenge`, và cấp
 *   `HttpOnly; Secure; SameSite=Lax` clearance cookie gắn chặt phiên.
 */

import { ChallengeService } from "../services/security/challenge.service.js";
import { RateLimitService } from "../services/security/rate-limit.service.js";
import { parseJsonBody } from "../lib/http.js";
import { apiSuccess, apiError } from "../lib/response.js";
import { writeSecurityEvent, getObservedClientIp } from "../lib/security-defense.js";
import { ServiceUnavailableError } from "../lib/errors.js";

const NO_STORE = { "Cache-Control": "no-store" };

function resolveChallengeDb(env) {
  if (env && Object.prototype.hasOwnProperty.call(env, "SECURITY_DB") && env.SECURITY_DB !== undefined) {
    if (env.SECURITY_DB && typeof env.SECURITY_DB.prepare === "function") {
      return env.SECURITY_DB;
    }
    throw new ServiceUnavailableError(
      "Binding cơ sở dữ liệu SECURITY_DB không hợp lệ.",
      "SECURITY_ENFORCEMENT_UNAVAILABLE"
    );
  }
  if (env?.DB && typeof env.DB.prepare === "function") {
    return env.DB;
  }
  throw new ServiceUnavailableError(
    "Không có kết nối cơ sở dữ liệu hợp lệ.",
    "SECURITY_ENFORCEMENT_UNAVAILABLE"
  );
}

export async function handleSecurityChallengeApi(request, env, url, ctx = null) {
  const pathname = url.pathname.replace(/\/$/, "");
  const method = String(request.method || "GET").toUpperCase();
  const secDb = resolveChallengeDb(env);

  // 1. GET /api/v1/security/challenge/status (public readiness, zero secrets)
  if (pathname === "/api/v1/security/challenge/status") {
    if (method !== "GET" && method !== "HEAD") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không được hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
    }
    const readiness = ChallengeService.getChallengeReadiness(env);
    return apiSuccess(
      {
        configured: readiness.configured,
        effective: readiness.effective,
        mode: readiness.mode,
        provider: readiness.provider,
        siteKey: readiness.siteKey,
        reason: readiness.reason,
      },
      "Lấy trạng thái thử thách an ninh thành công.",
      200,
      NO_STORE,
      request
    );
  }

  // 2. POST /api/v1/security/challenge/issue (tạo challenge nonce mới dùng 1 lần)
  if (pathname === "/api/v1/security/challenge/issue") {
    if (method !== "POST") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không được hỗ trợ.", 405, null, { Allow: "POST" }, request);
    }

    const clientIp = getObservedClientIp(request);
    if (!clientIp) {
      return apiError(
        "CHALLENGE_IP_UNVERIFIED",
        "Không thể xác minh địa chỉ IP nguồn từ Cloudflare edge.",
        403,
        null,
        NO_STORE,
        request
      );
    }

    await RateLimitService.enforceEndpointQuota(secDb, {
      ip: clientIp,
      action: "challenge_issue",
      routeBucket: "challenge",
      maxRequests: 15,
      windowSeconds: 60,
      burstMaxRequests: 5,
      burstWindowSeconds: 10,
      failClosed: true,
    });

    const body = await parseJsonBody(request, { maxBytes: 4096 }).catch(() => ({}));
    const issued = await ChallengeService.issueChallenge(secDb, env, request, {
      singleUseClearance: body?.singleUse === true,
      routeBucket: String(body?.routeBucket || "global"),
    });

    if (issued.unavailable) {
      return apiError(
        "CHALLENGE_UNAVAILABLE",
        "Hệ thống thử thách an ninh chưa được cấu hình hoặc tạm gián đoạn.",
        503,
        { mode: issued.readiness?.mode || "not_configured", reason: issued.reason },
        NO_STORE,
        request
      );
    }
    if (!issued.ok) {
      return apiError(
        "SECURITY_ENFORCEMENT_UNAVAILABLE",
        "Không thể khởi tạo phiên thử thách do sự cố cơ sở dữ liệu.",
        503,
        { reason: issued.reason },
        NO_STORE,
        request
      );
    }

    return apiSuccess(
      issued,
      "Đã khởi tạo thử thách an ninh.",
      200,
      NO_STORE,
      request
    );
  }

  // 3. POST /api/v1/security/challenge/verify (kiểm chứng Turnstile server-side & cấp clearance cookie)
  if (pathname === "/api/v1/security/challenge/verify") {
    if (method !== "POST") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không được hỗ trợ.", 405, null, { Allow: "POST" }, request);
    }

    const body = await parseJsonBody(request, { maxBytes: 16384 });
    try {
      const verified = await ChallengeService.verifyChallengeSubmission(secDb, env, request, body);
      await writeSecurityEvent(env, ctx, request, {
        eventType: "security_challenge_passed",
        severity: "low",
        details: {
          challengeId: body?.challengeId || null,
          clearanceId: verified.clearanceId,
        },
      });
      return apiSuccess(
        {
          cleared: verified.cleared,
          clearanceId: verified.clearanceId,
          clearanceToken: verified.clearanceToken,
          expiresAt: verified.expiresAt,
          maxUses: verified.maxUses,
          returnTo: verified.returnTo,
        },
        "Xác minh an ninh thành công.",
        200,
        {
          ...NO_STORE,
          "Set-Cookie": verified.cookie,
        },
        request
      );
    } catch (err) {
      if (err?.status === 403 || err?.status === 429) {
        await writeSecurityEvent(env, ctx, request, {
          eventType: "security_challenge_failed",
          severity: "medium",
          details: {
            code: err.code,
            challengeId: typeof body?.challengeId === "string" ? body.challengeId.slice(0, 64) : null,
          },
        });
      }
      throw err;
    }
  }

  return apiError("NOT_FOUND", "Endpoint thử thách an ninh không tồn tại.", 404, null, NO_STORE, request);
}
