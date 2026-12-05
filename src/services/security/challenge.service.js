/**
 * Real Challenge Engine Service (Phase 05).
 *
 * Bảo đảm tách biệt hoàn toàn giữa:
 * - `block`: từ chối tuyệt đối (HTTP 403 `IP_BLOCKED`), không thể bypass bằng challenge.
 * - `rate_limit`: giới hạn request theo cửa sổ D1 (`HTTP 429` + `Retry-After`).
 * - `challenge`: yêu cầu vượt qua thử thách xác minh người thật (Cloudflare Turnstile
 *   hoặc Cloudflare Edge Managed Challenge), phát hành nonce dùng 1 lần, kiểm chứng
 *   server-side và cấp clearance gắn với IP + session context + expiry + replay protection.
 *
 * Nguyên tắc bảo mật tuyệt đối:
 * - Không bao giờ chấp nhận cờ client tự khai (`challengePassed: true`, `bypassChallenge: true`).
 * - Không tái sử dụng Turnstile token giữa `login` / `register` và `security_challenge`
 *   (kiểm tra kép `expectedAction` + bảng replay nguyên tử `security_turnstile_replays`).
 * - Nếu bật chế độ `challenge` mà hạ tầng chưa cấu hình (`not_configured`), phải fail-closed
 *   với `503 CHALLENGE_UNAVAILABLE` và hiển thị rõ trạng thái chưa hiệu lực trong Admin UI.
 */

import { generateId, generateRandomToken, sha256, timingSafeEqual } from "../../lib/crypto.js";
import { canonicalizeIp } from "../../lib/ip-utils.js";
import { parseRequestCookies } from "../../middleware/auth.js";
import {
  getTurnstileConfigStatus,
  verifyTurnstile,
  consumeTurnstileReplayToken,
} from "../../lib/turnstile.js";
import {
  ForbiddenError,
  ServiceUnavailableError,
} from "../../lib/errors.js";
import { RateLimitService } from "./rate-limit.service.js";

export const CHALLENGE_ACTION = "security_challenge";
export const CLEARANCE_COOKIE_NAME = "zevx_sec_clearance";
export const CLEARANCE_HEADER_NAME = "X-ZevX-Challenge-Clearance";
const DEFAULT_CHALLENGE_TTL_SECONDS = 180;
const DEFAULT_CLEARANCE_TTL_SECONDS = 300;
const DEFAULT_CLEARANCE_MAX_USES = 25;

function escapeHtmlAttr(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function getStrictCanonicalIp(request) {
  const raw = request?.headers?.get("CF-Connecting-IP") || request?.headers?.get("cf-connecting-ip");
  if (!raw || typeof raw !== "string") return null;
  const parsed = canonicalizeIp(raw);
  return parsed ? parsed.canonical : null;
}

/**
 * Tạo digest gắn kết challenge/clearance với phiên đăng nhập (nếu có) và User-Agent chuẩn hóa,
 * ngăn hành vi đánh cắp token chuyển sang phiên hoặc trình khách khác.
 *
 * @param {Request} request
 * @returns {Promise<string>}
 */
export async function computeChallengeBindingHash(request) {
  const cookies = parseRequestCookies(request);
  const sessionToken = (cookies.get("zevx_session") || "").trim();
  const ua = String(request?.headers?.get("User-Agent") || "no-ua")
    .trim()
    .slice(0, 256);
  const sessionDigest = sessionToken ? `sess:${await sha256(sessionToken)}` : "anon";
  const uaDigest = await sha256(ua);
  return await sha256(`${sessionDigest}|ua:${uaDigest}`);
}

export function extractClearanceToken(request) {
  if (!request) return null;
  const headerToken = (
    request.headers?.get(CLEARANCE_HEADER_NAME) ||
    request.headers?.get(CLEARANCE_HEADER_NAME.toLowerCase()) ||
    ""
  ).trim();
  if (headerToken && headerToken.length >= 24 && headerToken.length <= 256) {
    return headerToken;
  }
  const cookies = parseRequestCookies(request);
  const cookieToken = (cookies.get(CLEARANCE_COOKIE_NAME) || "").trim();
  if (cookieToken && cookieToken.length >= 24 && cookieToken.length <= 256) {
    return cookieToken;
  }
  return null;
}

function buildClearanceCookie(token, ttlSeconds) {
  const maxAge = Math.max(0, Math.floor(Number(ttlSeconds) || DEFAULT_CLEARANCE_TTL_SECONDS));
  return `${CLEARANCE_COOKIE_NAME}=${token}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax; Secure`;
}

function isMissingChallengeSchemaError(err) {
  const msg = String(err?.message || "").toLowerCase();
  return msg.includes("no such table") || msg.includes("no such column");
}

function safeReturnTo(raw) {
  const val = String(raw || "/").trim();
  if (!val.startsWith("/") || val.startsWith("//") || val.startsWith("/\\")) {
    return "/";
  }
  return val.slice(0, 512);
}

export const ChallengeService = {
  /**
   * Đánh giá trạng thái sẵn sàng thực sự của Challenge Engine (trung thực, không rò secret).
   *
   * @param {Record<string, any>} env
   * @param {{ wafVerification?: any }} [options]
   */
  getChallengeReadiness(env = {}, options = {}) {
    const turnstile = getTurnstileConfigStatus(env);
    const managedFlag = String(env?.CLOUDFLARE_CHALLENGE_MODE || "").trim().toLowerCase() === "managed_challenge";
    const wafSnap = options?.wafVerification || null;
    const managedRuleVerified = Boolean(
      managedFlag &&
        wafSnap &&
        wafSnap.waf_protected &&
        wafSnap.enforcement_state === "edge_enforced" &&
        String(wafSnap.rule_action || "").toLowerCase() === "managed_challenge"
    );

    if (turnstile.effective) {
      return {
        configured: true,
        effective: true,
        mode: "turnstile_worker_challenge",
        provider: "cloudflare_turnstile",
        siteKey: turnstile.siteKey,
        turnstile,
        managedChallengeEnabled: managedFlag,
        managedRuleVerified,
        reason: null,
      };
    }

    if (managedRuleVerified) {
      return {
        configured: true,
        effective: true,
        mode: "cloudflare_managed_challenge",
        provider: "cloudflare_managed_challenge",
        siteKey: "",
        turnstile,
        managedChallengeEnabled: true,
        managedRuleVerified: true,
        reason: null,
      };
    }

    let reason = "turnstile_not_configured";
    if (turnstile.disabled) reason = "turnstile_disabled";
    else if (managedFlag && !managedRuleVerified) reason = "managed_challenge_rule_unverified";
    else if (!turnstile.secretKeyConfigured) reason = "missing_turnstile_secret_key";
    else if (!turnstile.siteKeyConfigured) reason = "missing_turnstile_site_key";
    else if (!turnstile.hostnamesConfigured) reason = "missing_turnstile_hostnames";

    return {
      configured: false,
      effective: false,
      mode: "not_configured",
      provider: "none",
      siteKey: "",
      turnstile,
      managedChallengeEnabled: managedFlag,
      managedRuleVerified,
      reason,
    };
  },

  /**
   * Cấp một phiên thử thách mới gắn với IP, context trình duyệt/session và thời hạn TTL ngắn.
   */
  async issueChallenge(
    db,
    env,
    request,
    {
      action = CHALLENGE_ACTION,
      routeBucket = "global",
      singleUseClearance = false,
      ttlSeconds = DEFAULT_CHALLENGE_TTL_SECONDS,
      nowMs = Date.now(),
    } = {}
  ) {
    const readiness = this.getChallengeReadiness(env);
    if (!readiness.effective) {
      return {
        ok: false,
        unavailable: true,
        readiness,
        reason: readiness.reason || "challenge_not_configured",
      };
    }

    if (!db || typeof db.prepare !== "function") {
      return {
        ok: false,
        unverifiable: true,
        reason: "challenge_db_missing",
      };
    }

    const clientIp = getStrictCanonicalIp(request);
    if (!clientIp) {
      return {
        ok: false,
        unverifiable: true,
        reason: "client_ip_unverified",
      };
    }

    const challengeId = generateId("chg_");
    const challengeToken = generateRandomToken(32);
    const challengeTokenHash = await sha256(challengeToken);
    const bindingHash = await computeChallengeBindingHash(request);
    const safeTtl = Math.max(30, Math.min(Number(ttlSeconds) || DEFAULT_CHALLENGE_TTL_SECONDS, 600));
    const effectiveNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
    const nowIso = new Date(effectiveNowMs).toISOString();
    const expiresAt = new Date(effectiveNowMs + safeTtl * 1000).toISOString();

    try {
      // Dọn challenge đã hết hạn theo lô nhỏ có giới hạn
      await db
        .prepare(
          `DELETE FROM security_challenges
           WHERE id IN (
             SELECT id FROM security_challenges
             WHERE expires_at <= ?
             ORDER BY expires_at ASC
             LIMIT 100
           );`
        )
        .bind(nowIso)
        .run();

      await db
        .prepare(
          `INSERT INTO security_challenges (
             id, challenge_token_hash, ip_address, action, route_bucket, binding_hash,
             challenge_mode, status, attempts, max_attempts, single_use_clearance,
             issued_at, expires_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 'issued', 0, 5, ?, ?, ?, ?);`
        )
        .bind(
          challengeId,
          challengeTokenHash,
          clientIp,
          String(action || CHALLENGE_ACTION).slice(0, 64),
          String(routeBucket || "global").slice(0, 48),
          bindingHash,
          readiness.mode,
          singleUseClearance ? 1 : 0,
          nowIso,
          expiresAt,
          nowIso
        )
        .run();

      return {
        ok: true,
        challengeId,
        challengeToken,
        action: String(action || CHALLENGE_ACTION),
        mode: readiness.mode,
        provider: readiness.provider,
        siteKey: readiness.siteKey,
        expiresAt,
        ttlSeconds: safeTtl,
        verifyUrl: "/api/v1/security/challenge/verify",
        challengePageUrl: "/security/challenge",
      };
    } catch (err) {
      return {
        ok: false,
        unverifiable: true,
        schemaMissing: isMissingChallengeSchemaError(err),
        reason: isMissingChallengeSchemaError(err) ? "challenge_schema_missing" : "challenge_issue_db_error",
      };
    }
  },

  /**
   * Kiểm chứng thử thách từ người dùng, từ chối replay / cờ giả / token sai hành động,
   * và cấp clearance proof gắn chặt với IP + session context.
   */
  async verifyChallengeSubmission(
    db,
    env,
    request,
    payload = {},
    { fetchImpl = fetch, nowMs = Date.now(), maxUses = null, clearanceTtlSeconds = DEFAULT_CLEARANCE_TTL_SECONDS } = {}
  ) {
    if (!db || typeof db.prepare !== "function") {
      throw new ServiceUnavailableError(
        "Cơ sở dữ liệu an ninh không sẵn sàng để xác minh thử thách.",
        "SECURITY_ENFORCEMENT_UNAVAILABLE"
      );
    }

    const clientIp = getStrictCanonicalIp(request);
    if (!clientIp) {
      throw new ForbiddenError(
        "Không thể xác minh địa chỉ IP nguồn hợp lệ (thiếu CF-Connecting-IP).",
        "CHALLENGE_IP_UNVERIFIED"
      );
    }

    await RateLimitService.enforceEndpointQuota(db, {
      ip: clientIp,
      action: "challenge_verify",
      routeBucket: "challenge",
      maxRequests: 10,
      windowSeconds: 60,
      burstMaxRequests: 4,
      burstWindowSeconds: 10,
      failClosed: true,
      nowMs,
    });

    const readiness = this.getChallengeReadiness(env);
    if (!readiness.effective) {
      throw new ServiceUnavailableError(
        "Hệ thống xác minh thử thách chưa được cấu hình hoàn chỉnh.",
        "CHALLENGE_UNAVAILABLE"
      );
    }

    // Từ chối thẳng mọi cờ bypass tự khai từ client
    if (
      payload &&
      typeof payload === "object" &&
      (payload.challengePassed !== undefined ||
        payload.bypassChallenge !== undefined ||
        payload.skipChallenge !== undefined ||
        payload.verified === true)
    ) {
      throw new ForbiddenError(
        "Không chấp nhận trạng thái vượt thử thách tự khai từ client.",
        "CHALLENGE_BYPASS_REJECTED"
      );
    }

    const challengeId = String(payload?.challengeId || "").trim();
    const challengeToken = String(payload?.challengeToken || "").trim();
    const turnstileToken = String(
      payload?.turnstileToken ||
        payload?.["cf-turnstile-response"] ||
        request?.headers?.get("CF-Turnstile-Response") ||
        ""
    ).trim();

    if (!challengeId || !challengeToken) {
      throw new ForbiddenError("Thiếu mã phiên thử thách an ninh.", "CHALLENGE_INVALID");
    }
    if (!turnstileToken) {
      throw new ForbiddenError("Thiếu token xác minh Cloudflare Turnstile.", "CHALLENGE_TOKEN_MISSING");
    }

    const effectiveNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
    const nowIso = new Date(effectiveNowMs).toISOString();

    let row;
    try {
      row = await db
        .prepare("SELECT * FROM security_challenges WHERE id = ? LIMIT 1;")
        .bind(challengeId)
        .first();
    } catch {
      throw new ServiceUnavailableError(
        "Không thể truy vấn trạng thái thử thách an ninh.",
        "SECURITY_ENFORCEMENT_UNAVAILABLE"
      );
    }

    const submittedTokenHash = await sha256(challengeToken);
    if (!row || !timingSafeEqual(String(row.challenge_token_hash || ""), submittedTokenHash)) {
      throw new ForbiddenError("Phiên thử thách an ninh không hợp lệ.", "CHALLENGE_INVALID");
    }

    if (row.status === "verified") {
      throw new ForbiddenError("Thử thách an ninh này đã được sử dụng (từ chối replay).", "CHALLENGE_REPLAYED");
    }
    if (row.status === "revoked" || row.status === "failed") {
      throw new ForbiddenError("Phiên thử thách đã bị thu hồi hoặc vô hiệu hóa.", "CHALLENGE_REVOKED");
    }

    const expMs = Date.parse(row.expires_at);
    if (row.status === "expired" || !Number.isFinite(expMs) || expMs <= effectiveNowMs) {
      await db
        .prepare("UPDATE security_challenges SET status = 'expired', updated_at = ? WHERE id = ? AND status = 'issued';")
        .bind(nowIso, challengeId)
        .run()
        .catch(() => {});
      throw new ForbiddenError("Thử thách an ninh đã hết hạn. Vui lòng tải thử thách mới.", "CHALLENGE_EXPIRED");
    }

    if (row.ip_address !== clientIp) {
      throw new ForbiddenError("Địa chỉ IP gửi kết quả không khớp phiên thử thách.", "CHALLENGE_IP_MISMATCH");
    }

    const currentBindingHash = await computeChallengeBindingHash(request);
    if (!timingSafeEqual(String(row.binding_hash || ""), currentBindingHash)) {
      throw new ForbiddenError("Ngữ cảnh trình duyệt/phiên không khớp thử thách.", "CHALLENGE_CONTEXT_MISMATCH");
    }

    if (Number(row.attempts || 0) >= Number(row.max_attempts || 5)) {
      await db
        .prepare("UPDATE security_challenges SET status = 'revoked', updated_at = ? WHERE id = ?;")
        .bind(nowIso, challengeId)
        .run()
        .catch(() => {});
      throw new ForbiddenError("Đã vượt quá số lần xác minh thử thách cho phép.", "CHALLENGE_MAX_ATTEMPTS");
    }

    // Gọi Cloudflare Turnstile Siteverify với expectedAction chặt chẽ (từ chối token login/register dùng chéo)
    const tsResult = await verifyTurnstile({
      token: turnstileToken,
      request,
      env,
      expectedAction: row.action,
      fetchImpl: fetchImpl === fetch && typeof env?.TURNSTILE_FETCH === "function" ? env.TURNSTILE_FETCH : fetchImpl,
    });

    if (!tsResult.ok) {
      const unavailableReasons = new Set([
        "turnstile_not_configured",
        "allowed_hostnames_not_configured",
        "siteverify_http_error",
        "siteverify_unavailable",
      ]);
      if (unavailableReasons.has(tsResult.reason)) {
        throw new ServiceUnavailableError(
          "Dịch vụ xác minh Cloudflare Turnstile tạm thời gián đoạn.",
          "CHALLENGE_UNAVAILABLE"
        );
      }

      await db
        .prepare(
          `UPDATE security_challenges
           SET attempts = attempts + 1,
               status = CASE WHEN attempts + 1 >= max_attempts THEN 'revoked' ELSE status END,
               updated_at = ?
           WHERE id = ?;`
        )
        .bind(nowIso, challengeId)
        .run()
        .catch(() => {});

      const errCode = tsResult.reason === "action_mismatch" ? "CHALLENGE_ACTION_MISMATCH" : "CHALLENGE_FAILED";
      throw new ForbiddenError("Xác minh thử thách bảo mật không thành công.", errCode);
    }

    // Chống replay Turnstile token nguyên tử tại D1 trước khi chấp nhận challenge
    const replayCheck = await consumeTurnstileReplayToken(db, {
      token: turnstileToken,
      action: row.action,
      ipAddress: clientIp,
      challengeId,
      ttlSeconds: 600,
      failClosed: true,
    });

    if (replayCheck.unavailable) {
      throw new ServiceUnavailableError(
        "Không thể kiểm chứng chống replay cho thử thách.",
        "SECURITY_ENFORCEMENT_UNAVAILABLE"
      );
    }
    if (!replayCheck.ok) {
      throw new ForbiddenError(
        "Token xác minh Turnstile đã được sử dụng trước đó (từ chối replay).",
        "CHALLENGE_REPLAYED"
      );
    }

    // Đánh dấu challenge đã sử dụng theo điều kiện nguyên tử (single-use race safe)
    const consumeRes = await db
      .prepare(
        `UPDATE security_challenges
         SET status = 'verified',
             turnstile_token_hash = ?,
             verified_at = ?,
             updated_at = ?
         WHERE id = ? AND status = 'issued' AND expires_at > ?;`
      )
      .bind(replayCheck.tokenHash, nowIso, nowIso, challengeId, nowIso)
      .run();

    if (Number(consumeRes?.meta?.changes ?? 0) !== 1) {
      throw new ForbiddenError("Thử thách an ninh đã được xử lý trước đó.", "CHALLENGE_REPLAYED");
    }

    // Cấp clearance proof gắn IP + binding context + TTL ngắn
    const clearanceId = generateId("clr_");
    const clearanceToken = generateRandomToken(32);
    const clearanceTokenHash = await sha256(clearanceToken);
    const safeClearanceTtl = Math.max(30, Math.min(Number(clearanceTtlSeconds) || DEFAULT_CLEARANCE_TTL_SECONDS, 1800));
    const clearanceExpiresAt = new Date(effectiveNowMs + safeClearanceTtl * 1000).toISOString();
    const resolvedMaxUses = row.single_use_clearance
      ? 1
      : maxUses === null
        ? DEFAULT_CLEARANCE_MAX_USES
        : Math.max(1, Number(maxUses));

    await db
      .prepare(
        `INSERT INTO security_challenge_clearances (
           id, clearance_token_hash, challenge_id, ip_address, binding_hash,
           action, max_uses, use_count, issued_at, expires_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?);`
      )
      .bind(
        clearanceId,
        clearanceTokenHash,
        challengeId,
        clientIp,
        currentBindingHash,
        row.action,
        resolvedMaxUses,
        nowIso,
        clearanceExpiresAt
      )
      .run();

    const returnTo = safeReturnTo(payload?.returnTo || "/");
    return {
      cleared: true,
      clearanceId,
      clearanceToken,
      cookie: buildClearanceCookie(clearanceToken, safeClearanceTtl),
      expiresAt: clearanceExpiresAt,
      ttlSeconds: safeClearanceTtl,
      maxUses: resolvedMaxUses,
      returnTo,
    };
  },

  /**
   * Kiểm tra và tiêu thụ 1 lượt dùng từ clearance proof của request.
   * Thất bại (trả `valid: false`) nếu thiếu token, sai IP, sai phiên/UA, hết hạn, hết lượt hoặc bị thu hồi.
   */
  async verifyAndConsumeClearance(db, request, clientIp, { nowMs = Date.now() } = {}) {
    const rawToken = extractClearanceToken(request);
    if (!rawToken) {
      return { valid: false, reason: "clearance_missing" };
    }

    if (!db || typeof db.prepare !== "function") {
      return { valid: false, unverifiable: true, reason: "clearance_db_missing" };
    }

    const parsedIp = canonicalizeIp(clientIp || "");
    if (!parsedIp) {
      return { valid: false, reason: "clearance_ip_unverified" };
    }

    const effectiveNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
    const nowIso = new Date(effectiveNowMs).toISOString();

    try {
      const tokenHash = await sha256(rawToken);
      const row = await db
        .prepare("SELECT * FROM security_challenge_clearances WHERE clearance_token_hash = ? LIMIT 1;")
        .bind(tokenHash)
        .first();

      if (!row) {
        return { valid: false, reason: "clearance_not_found" };
      }
      if (row.revoked_at) {
        return { valid: false, reason: "clearance_revoked" };
      }
      const expMs = Date.parse(row.expires_at);
      if (!Number.isFinite(expMs) || expMs <= effectiveNowMs) {
        return { valid: false, reason: "clearance_expired" };
      }
      if (row.ip_address !== parsedIp.canonical) {
        return { valid: false, reason: "clearance_ip_mismatch" };
      }

      const currentBindingHash = await computeChallengeBindingHash(request);
      if (!timingSafeEqual(String(row.binding_hash || ""), currentBindingHash)) {
        return { valid: false, reason: "clearance_context_mismatch" };
      }

      if (row.max_uses !== null && row.max_uses !== undefined && Number(row.use_count || 0) >= Number(row.max_uses)) {
        return { valid: false, reason: "clearance_exhausted" };
      }

      const updateRes = await db
        .prepare(
          `UPDATE security_challenge_clearances
           SET use_count = use_count + 1,
               last_used_at = ?
           WHERE id = ?
             AND revoked_at IS NULL
             AND expires_at > ?
             AND (max_uses IS NULL OR use_count < max_uses);`
        )
        .bind(nowIso, row.id, nowIso)
        .run();

      if (Number(updateRes?.meta?.changes ?? 0) !== 1) {
        return { valid: false, reason: "clearance_exhausted" };
      }

      return {
        valid: true,
        clearanceId: row.id,
        expiresAt: row.expires_at,
        remainingUses:
          row.max_uses !== null && row.max_uses !== undefined
            ? Math.max(0, Number(row.max_uses) - (Number(row.use_count || 0) + 1))
            : null,
      };
    } catch (err) {
      return {
        valid: false,
        unverifiable: true,
        schemaMissing: isMissingChallengeSchemaError(err),
        reason: isMissingChallengeSchemaError(err) ? "challenge_schema_missing" : "clearance_db_error",
      };
    }
  },

  /**
   * Thu hồi ngay toàn bộ clearance đang hiệu lực của một IP (vd: khi leo thang lên Temp Block / Manual Block).
   */
  async revokeClearancesForIp(db, ipAddress, reason = "escalated_to_block") {
    if (!db || typeof db.prepare !== "function") return { revoked: 0, skipped: true };
    const parsed = canonicalizeIp(ipAddress || "");
    if (!parsed) return { revoked: 0 };
    const nowIso = new Date().toISOString();
    try {
      const res = await db
        .prepare(
          `UPDATE security_challenge_clearances
           SET revoked_at = ?, revoke_reason = ?
           WHERE ip_address = ? AND revoked_at IS NULL;`
        )
        .bind(nowIso, String(reason).slice(0, 200), parsed.canonical)
        .run();
      return { revoked: Number(res?.meta?.changes ?? 0) };
    } catch {
      return { revoked: 0, error: true };
    }
  },

  /**
   * Dọn bảng challenge/clearance/turnstile replay hết hạn trong cron.
   */
  async purgeExpiredChallengeArtifacts(db, { nowMs = Date.now(), limit = 250 } = {}) {
    if (!db || typeof db.prepare !== "function") return { skipped: true };
    const nowIso = new Date(Number.isFinite(nowMs) ? nowMs : Date.now()).toISOString();
    const safeLimit = Math.max(10, Math.min(Number(limit) || 250, 1000));
    const counts = { challenges: 0, clearances: 0, replays: 0 };

    const queries = [
      [
        "challenges",
        `DELETE FROM security_challenges WHERE id IN (SELECT id FROM security_challenges WHERE expires_at <= ? ORDER BY expires_at ASC LIMIT ?);`,
      ],
      [
        "clearances",
        `DELETE FROM security_challenge_clearances WHERE id IN (SELECT id FROM security_challenge_clearances WHERE expires_at <= ? ORDER BY expires_at ASC LIMIT ?);`,
      ],
      [
        "replays",
        `DELETE FROM security_turnstile_replays WHERE token_hash IN (SELECT token_hash FROM security_turnstile_replays WHERE expires_at <= ? ORDER BY expires_at ASC LIMIT ?);`,
      ],
    ];

    for (const [key, sql] of queries) {
      try {
        const res = await db.prepare(sql).bind(nowIso, safeLimit).run();
        counts[key] = Number(res?.meta?.changes ?? 0);
      } catch {
        // Bỏ qua an toàn nếu chưa chạy migration 0027
      }
    }
    return { skipped: false, ...counts };
  },

  /**
   * Tạo HTML trang thử thách an ninh Strict-CSP (0 inline script, 0 inline style, 0 on* handler).
   */
  renderChallengePageHtml({ challenge = null, readiness = null, returnTo = "/", unavailable = false } = {}) {
    const safeReturn = escapeHtmlAttr(safeReturnTo(returnTo));
    const safeId = escapeHtmlAttr(challenge?.challengeId || "");
    const safeToken = escapeHtmlAttr(challenge?.challengeToken || "");
    const safeSiteKey = escapeHtmlAttr(challenge?.siteKey || readiness?.siteKey || "");
    const safeAction = escapeHtmlAttr(challenge?.action || CHALLENGE_ACTION);
    const safeUnavailable = unavailable ? "true" : "false";

    return `<!doctype html>
<html lang="vi">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <meta name="robots" content="noindex, nofollow">
  <title>${unavailable ? "Xác Minh Tạm Gián Đoạn" : "Xác Minh An Ninh"} — ZevX Store</title>
  <link rel="icon" type="image/svg+xml" href="/assets/images/brand/favicon.svg">
  <link rel="stylesheet" href="/assets/css/design-system.css">
  <link rel="stylesheet" href="/assets/css/security-challenge.css">
  <script src="/assets/js/components/turnstile-widget.js" defer></script>
  <script src="/assets/js/security-challenge.js" defer></script>
</head>
<body class="sec-chg-body">
  <main class="sec-chg-main">
    <section
      id="zevx-challenge-app"
      class="sec-chg-card"
      data-challenge-id="${safeId}"
      data-challenge-token="${safeToken}"
      data-site-key="${safeSiteKey}"
      data-action="${safeAction}"
      data-return-to="${safeReturn}"
      data-unavailable="${safeUnavailable}"
    >
      <div class="sec-chg-brand">
        <img src="/assets/images/brand/zevx-store-logo.gif" alt="ZevX Store" width="140" height="36">
      </div>
      <div class="sec-chg-hero">
        <img src="/assets/images/mascot/mascot-security.svg" alt="ZevX Security Shield" width="84" height="84">
      </div>
      <h1 class="sec-chg-title">${
        unavailable
          ? "Hệ thống xác minh đang tạm bảo trì"
          : "Kiểm tra an ninh trước khi tiếp tục"
      }</h1>
      <p class="sec-chg-desc" id="sec-chg-message">${
        unavailable
          ? "Phiên truy cập của bạn cần được kiểm tra bảo mật nhưng dịch vụ thử thách chưa sẵn sàng. Vui lòng quay lại sau ít phút."
          : "Hệ thống phòng thủ biên ZevX phát hiện tín hiệu lưu lượng bất thường từ mạng của bạn. Vui lòng hoàn tất xác minh bên dưới để tiếp tục truy cập an toàn."
      }</p>
      <form id="sec-chg-form" class="sec-chg-form${unavailable ? " is-hidden" : ""}" novalidate>
        <div id="sec-chg-turnstile-box" class="sec-chg-turnstile-box"></div>
        <p id="sec-chg-error" class="sec-chg-error is-hidden" role="alert"></p>
        <div class="sec-chg-actions">
          <button type="submit" id="sec-chg-submit" class="sec-chg-btn">Xác nhận và tiếp tục</button>
          <button type="button" id="sec-chg-refresh" class="sec-chg-btn sec-chg-btn-secondary">Làm mới thử thách</button>
        </div>
      </form>
      <p class="sec-chg-meta">Bảo vệ bởi ZevX Edge Security &amp; Cloudflare Turnstile · Không bỏ qua bằng cờ phía trình duyệt.</p>
    </section>
  </main>
</body>
</html>`;
  },
};
