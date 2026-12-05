/**
 * Abuse Control & Multi-Dimensional Rate Limiting Service (Phase 05).
 *
 * Kiến trúc & Bảo mật:
 * - State chia sẻ toàn cục qua Cloudflare D1 (`rate_limits`), KHÔNG dùng bộ đếm RAM
 *   trong isolate để tuyên bố bảo vệ global cross-POP.
 * - Chỉ tin cậy IP chuẩn hóa từ `CF-Connecting-IP`; bỏ qua `X-Forwarded-For` / `X-Real-IP`.
 * - Hỗ trợ đồng thời:
 *   1. Per-IP (canonical IPv4/IPv6).
 *   2. Per-route bucket (`public_store`, `auth`, `checkout`, `payment`, `admin`, `security_center`, `challenge`).
 *   3. Per-action (`login`, `register`, `create_order`, `challenge_issue`, `challenge_verify`, ...).
 *   4. Per-account (`userId` hoặc định danh tài khoản đã xác thực ở server) nhằm chặn tấn công
 *      phân tán từ nhiều IP vào cùng một tài khoản.
 *   5. Dual-window Burst + Sustained nhằm dập tắt abuse burst ở biên cửa sổ thời gian.
 * - Giới hạn lưu trữ có kiểm soát (bounded cleanup `LIMIT 250` theo lô hết hạn).
 * - Trả metadata chính xác để Worker phát hành `Retry-After`, `X-RateLimit-Limit`,
 *   `X-RateLimit-Remaining`, `X-RateLimit-Reset`.
 */

import { sha256 } from "../../lib/crypto.js";
import { canonicalizeIp } from "../../lib/ip-utils.js";
import {
  ServiceUnavailableError,
  TooManyRequestsError,
} from "../../lib/errors.js";

const DEFAULT_PRUNE_LIMIT = 250;

export const RATE_LIMIT_PROFILES = Object.freeze({
  standard: Object.freeze({
    public_store: Object.freeze({
      burst: Object.freeze({ max: 30, windowSeconds: 10 }),
      sustained: Object.freeze({ max: 120, windowSeconds: 60 }),
    }),
    auth: Object.freeze({
      burst: Object.freeze({ max: 10, windowSeconds: 15 }),
      sustained: Object.freeze({ max: 15, windowSeconds: 60 }),
      accountBurst: Object.freeze({ max: 10, windowSeconds: 15 }),
      accountSustained: Object.freeze({ max: 15, windowSeconds: 60 }),
    }),
    checkout: Object.freeze({
      burst: Object.freeze({ max: 5, windowSeconds: 10 }),
      sustained: Object.freeze({ max: 20, windowSeconds: 60 }),
      accountBurst: Object.freeze({ max: 4, windowSeconds: 10 }),
      accountSustained: Object.freeze({ max: 15, windowSeconds: 60 }),
    }),
    payment: Object.freeze({
      burst: Object.freeze({ max: 8, windowSeconds: 10 }),
      sustained: Object.freeze({ max: 35, windowSeconds: 60 }),
      accountBurst: Object.freeze({ max: 6, windowSeconds: 10 }),
      accountSustained: Object.freeze({ max: 25, windowSeconds: 60 }),
    }),
    admin: Object.freeze({
      burst: Object.freeze({ max: 25, windowSeconds: 10 }),
      sustained: Object.freeze({ max: 120, windowSeconds: 60 }),
      accountSustained: Object.freeze({ max: 120, windowSeconds: 60 }),
    }),
    security_center: Object.freeze({
      burst: Object.freeze({ max: 25, windowSeconds: 10 }),
      sustained: Object.freeze({ max: 120, windowSeconds: 60 }),
      accountSustained: Object.freeze({ max: 120, windowSeconds: 60 }),
    }),
    challenge: Object.freeze({
      burst: Object.freeze({ max: 5, windowSeconds: 10 }),
      sustained: Object.freeze({ max: 15, windowSeconds: 60 }),
    }),
  }),
  restricted: Object.freeze({
    public_store: Object.freeze({
      burst: Object.freeze({ max: 3, windowSeconds: 10 }),
      sustained: Object.freeze({ max: 8, windowSeconds: 60 }),
      accountBurst: Object.freeze({ max: 3, windowSeconds: 10 }),
      accountSustained: Object.freeze({ max: 8, windowSeconds: 60 }),
    }),
    auth: Object.freeze({
      burst: Object.freeze({ max: 8, windowSeconds: 15 }),
      sustained: Object.freeze({ max: 8, windowSeconds: 60 }),
      accountBurst: Object.freeze({ max: 8, windowSeconds: 15 }),
      accountSustained: Object.freeze({ max: 8, windowSeconds: 60 }),
    }),
    checkout: Object.freeze({
      burst: Object.freeze({ max: 2, windowSeconds: 15 }),
      sustained: Object.freeze({ max: 4, windowSeconds: 60 }),
      accountBurst: Object.freeze({ max: 2, windowSeconds: 15 }),
      accountSustained: Object.freeze({ max: 4, windowSeconds: 60 }),
    }),
    payment: Object.freeze({
      burst: Object.freeze({ max: 2, windowSeconds: 15 }),
      sustained: Object.freeze({ max: 5, windowSeconds: 60 }),
      accountBurst: Object.freeze({ max: 2, windowSeconds: 15 }),
      accountSustained: Object.freeze({ max: 5, windowSeconds: 60 }),
    }),
    admin: Object.freeze({
      burst: Object.freeze({ max: 3, windowSeconds: 10 }),
      sustained: Object.freeze({ max: 10, windowSeconds: 60 }),
      accountSustained: Object.freeze({ max: 10, windowSeconds: 60 }),
    }),
    security_center: Object.freeze({
      burst: Object.freeze({ max: 3, windowSeconds: 10 }),
      sustained: Object.freeze({ max: 10, windowSeconds: 60 }),
      accountSustained: Object.freeze({ max: 10, windowSeconds: 60 }),
    }),
    challenge: Object.freeze({
      burst: Object.freeze({ max: 4, windowSeconds: 10 }),
      sustained: Object.freeze({ max: 10, windowSeconds: 60 }),
    }),
  }),
});

let boundedPruneTick = 0;

/**
 * Chuẩn hóa key lưu trữ rate limit (giữ chiều dài cố định an toàn chống key bloat).
 * @param {string} scope
 * @param {string} action
 * @param {string} rawKey
 * @returns {Promise<string>}
 */
export async function buildBoundedRateLimitKey(scope, action, rawKey) {
  const safeScope = String(scope || "ip").replace(/[^a-z0-9_-]/gi, "_").slice(0, 24);
  const safeAction = String(action || "default").replace(/[^a-z0-9_:-]/gi, "_").slice(0, 36);
  const cleanKey = String(rawKey || "anonymous").trim();
  const digest = (await sha256(`${safeScope}:${safeAction}:${cleanKey}`)).slice(0, 32);
  if (cleanKey.length <= 42 && /^[a-zA-Z0-9._:-]+$/.test(cleanKey)) {
    return `rlv2:${safeScope}:${safeAction}:${cleanKey}`;
  }
  return `rlv2:${safeScope}:${safeAction}:h_${digest}`;
}

/**
 * Dọn các bản ghi hết hạn trong `rate_limits` theo lô có giới hạn kích thước
 * để tránh table bloat lẫn full-table lock dưới tải cao.
 *
 * @param {any} db
 * @param {{ nowMs?: number, limit?: number }} [options]
 * @returns {Promise<{ deleted: number, skipped?: boolean, error?: boolean }>}
 */
export async function pruneExpiredRateLimits(db, options = {}) {
  if (!db || typeof db.prepare !== "function") {
    return { deleted: 0, skipped: true };
  }
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const safeLimit = Math.max(10, Math.min(Number(options.limit) || DEFAULT_PRUNE_LIMIT, 1000));

  try {
    const res = await db
      .prepare(
        `DELETE FROM rate_limits
         WHERE key IN (
           SELECT key FROM rate_limits
           WHERE expires_at <= ?
           ORDER BY expires_at ASC
           LIMIT ?
         );`
      )
      .bind(nowIso, safeLimit)
      .run();
    return { deleted: Number(res?.meta?.changes ?? 0) };
  } catch (err) {
    const msg = String(err?.message || "").toLowerCase();
    if (msg.includes("no such table")) {
      return { deleted: 0, skipped: true };
    }
    return { deleted: 0, error: true };
  }
}

/**
 * Thực thi một cửa sổ đếm atomic đơn lẻ trên Cloudflare D1 (`rate_limits`).
 *
 * @param {any} db
 * @param {{
 *   scope?: string,
 *   key: string,
 *   action: string,
 *   maxRequests: number,
 *   windowSeconds: number,
 *   nowMs?: number,
 *   failClosed?: boolean,
 * }} params
 */
export async function evaluateAtomicWindow(
  db,
  { scope = "ip", key, action, maxRequests, windowSeconds, nowMs = Date.now(), failClosed = false }
) {
  const safeMax = Math.max(1, Math.floor(Number(maxRequests) || 1));
  const safeWindowSec = Math.max(1, Math.floor(Number(windowSeconds) || 60));
  const effectiveNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const nowIso = new Date(effectiveNowMs).toISOString();
  const expiresMsTarget = effectiveNowMs + safeWindowSec * 1000;
  const expiresIsoTarget = new Date(expiresMsTarget).toISOString();

  if (!db || typeof db.prepare !== "function" || !key || !action) {
    return {
      ok: false,
      unverifiable: true,
      allowed: false,
      reason: "rate_limit_db_missing",
    };
  }

  const storageKey = await buildBoundedRateLimitKey(scope, action, key);
  const fullAction = `${scope}:${action}`.slice(0, 64);

  try {
    if (++boundedPruneTick % 40 === 0) {
      await pruneExpiredRateLimits(db, { nowMs: effectiveNowMs, limit: DEFAULT_PRUNE_LIMIT });
    }

    const row = await db
      .prepare(
        `INSERT INTO rate_limits (key, action, count, first_request_at, last_request_at, expires_at)
         VALUES (?, ?, 1, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           count = CASE
             WHEN ? < rate_limits.expires_at THEN rate_limits.count + 1
             ELSE 1
           END,
           first_request_at = CASE
             WHEN ? < rate_limits.expires_at THEN rate_limits.first_request_at
             ELSE excluded.first_request_at
           END,
           last_request_at = excluded.last_request_at,
           expires_at = CASE
             WHEN ? < rate_limits.expires_at THEN rate_limits.expires_at
             ELSE excluded.expires_at
           END
         RETURNING count, first_request_at, expires_at;`
      )
      .bind(
        storageKey,
        fullAction,
        nowIso,
        nowIso,
        expiresIsoTarget,
        nowIso,
        nowIso,
        nowIso
      )
      .first();

    if (!row || !Number.isFinite(Number(row.count)) || !row.expires_at) {
      return {
        ok: false,
        unverifiable: true,
        allowed: false,
        reason: "corrupt_rate_limit_row",
      };
    }

    const count = Number(row.count);
    const parsedExp = Date.parse(row.expires_at);
    const actualExpiresMs = Number.isFinite(parsedExp) ? parsedExp : expiresMsTarget;
    const retryAfterSeconds = Math.max(1, Math.ceil((actualExpiresMs - effectiveNowMs) / 1000));
    const resetEpoch = Math.ceil(actualExpiresMs / 1000);
    const remaining = Math.max(0, safeMax - count);
    const allowed = count <= safeMax;

    return {
      ok: true,
      unverifiable: false,
      allowed,
      scope,
      action,
      storageKey,
      count,
      limit: safeMax,
      remaining,
      windowSeconds: safeWindowSec,
      retryAfterSeconds: allowed ? 0 : retryAfterSeconds,
      windowRemainingSeconds: retryAfterSeconds,
      resetEpoch,
      resetAt: new Date(actualExpiresMs).toISOString(),
    };
  } catch (err) {
    const msg = String(err?.message || "").toLowerCase();
    const isSchemaMissing = msg.includes("no such table") || msg.includes("no such column");
    return {
      ok: false,
      unverifiable: true,
      schemaMissing: isSchemaMissing,
      allowed: !failClosed && isSchemaMissing ? true : false,
      reason: isSchemaMissing ? "rate_limits_schema_missing" : "rate_limit_d1_error",
    };
  }
}

/**
 * Đánh giá đồng thời nhiều chiều giới hạn tốc độ (burst + sustained, per-IP + per-route + per-account).
 *
 * @param {any} db
 * @param {Array<{ dimension: string, scope: string, key: string, action: string, maxRequests: number, windowSeconds: number }>} descriptors
 * @param {{ nowMs?: number, failClosed?: boolean }} [options]
 */
export async function evaluateMultiDimensionalLimits(db, descriptors = [], options = {}) {
  const effectiveNowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const failClosed = options.failClosed !== false;
  const results = [];

  for (const desc of descriptors) {
    if (!desc || !desc.key) continue;
    const res = await evaluateAtomicWindow(db, {
      scope: desc.scope,
      key: desc.key,
      action: desc.action,
      maxRequests: desc.maxRequests,
      windowSeconds: desc.windowSeconds,
      nowMs: effectiveNowMs,
      failClosed,
    });
    results.push({ ...res, dimension: desc.dimension || desc.scope });

    if (res.unverifiable && failClosed) {
      return {
        allowed: false,
        unverifiable: true,
        schemaMissing: Boolean(res.schemaMissing),
        reason: res.reason || "rate_limit_db_unverifiable",
        results,
      };
    }
  }

  const violated = results.filter((r) => r.ok && !r.allowed);
  if (violated.length > 0) {
    // Chọn cửa sổ có Retry-After lớn nhất để phản ánh đúng thời gian phục hồi toàn bộ ngưỡng.
    violated.sort((a, b) => b.retryAfterSeconds - a.retryAfterSeconds);
    const primary = violated[0];
    return {
      allowed: false,
      unverifiable: false,
      violatedDimension: primary.dimension,
      limit: primary.limit,
      remaining: 0,
      count: primary.count,
      retryAfterSeconds: primary.retryAfterSeconds,
      resetEpoch: primary.resetEpoch,
      resetAt: primary.resetAt,
      results,
    };
  }

  const valid = results.filter((r) => r.ok);
  const tightest =
    valid.length > 0
      ? valid.reduce((min, cur) => (cur.remaining < min.remaining ? cur : min), valid[0])
      : null;

  return {
    allowed: true,
    unverifiable: false,
    limit: tightest?.limit ?? null,
    remaining: tightest?.remaining ?? null,
    resetEpoch: tightest?.resetEpoch ?? null,
    resetAt: tightest?.resetAt ?? null,
    retryAfterSeconds: 0,
    results,
  };
}

/**
 * Xây dựng headers chuẩn RFC/industry cho rate limit (`X-RateLimit-*` và `Retry-After` khi 429).
 *
 * @param {any} result
 * @param {boolean} [includeRetryAfter=false]
 * @returns {Record<string, string>}
 */
export function buildRateLimitHeaders(result, includeRetryAfter = false) {
  if (!result || typeof result !== "object") return {};
  const headers = {};
  if (Number.isFinite(Number(result.limit))) {
    headers["X-RateLimit-Limit"] = String(result.limit);
  }
  if (Number.isFinite(Number(result.remaining))) {
    headers["X-RateLimit-Remaining"] = String(Math.max(0, result.remaining));
  }
  if (Number.isFinite(Number(result.resetEpoch))) {
    headers["X-RateLimit-Reset"] = String(result.resetEpoch);
  }
  if (includeRetryAfter && Number.isFinite(Number(result.retryAfterSeconds)) && result.retryAfterSeconds > 0) {
    headers["Retry-After"] = String(Math.max(1, Math.ceil(Number(result.retryAfterSeconds))));
  }
  return headers;
}

export const RateLimitService = {
  RATE_LIMIT_PROFILES,

  /**
   * Kiểm tra giới hạn theo endpoint (nếu vượt ngưỡng sẽ ném `TooManyRequestsError` mang đủ `retryAfterSeconds`).
   */
  async enforceEndpointQuota(
    db,
    {
      ip = null,
      userId = null,
      accountKey = null,
      action,
      routeBucket = "general",
      maxRequests = 20,
      windowSeconds = 60,
      burstMaxRequests = null,
      burstWindowSeconds = 10,
      accountMaxRequests = null,
      accountWindowSeconds = null,
      failClosed = false,
      nowMs = Date.now(),
    }
  ) {
    const descriptors = [];
    const parsedIp = ip ? canonicalizeIp(ip) : null;
    const canonicalIp = parsedIp ? parsedIp.canonical : String(ip || "").trim() || null;

    if (canonicalIp) {
      if (burstMaxRequests && burstWindowSeconds) {
        descriptors.push({
          dimension: "ip_route_burst",
          scope: "ip_burst",
          key: `${canonicalIp}:${routeBucket}`,
          action,
          maxRequests: burstMaxRequests,
          windowSeconds: burstWindowSeconds,
        });
      }
      descriptors.push({
        dimension: "ip_route_sustained",
        scope: "ip_sustained",
        key: `${canonicalIp}:${routeBucket}`,
        action,
        maxRequests,
        windowSeconds,
      });
    }

    const effectiveAccount = userId ? `uid:${userId}` : accountKey ? `acct:${String(accountKey).toLowerCase()}` : null;
    if (effectiveAccount) {
      descriptors.push({
        dimension: "account_sustained",
        scope: "acct",
        key: effectiveAccount,
        action,
        maxRequests: accountMaxRequests || maxRequests,
        windowSeconds: accountWindowSeconds || windowSeconds,
      });
    }

    const evaluation = await evaluateMultiDimensionalLimits(db, descriptors, {
      nowMs,
      failClosed,
    });

    if (evaluation.unverifiable && failClosed) {
      throw new ServiceUnavailableError(
        "Hệ thống kiểm soát tần suất D1 tạm thời không khả dụng.",
        "SECURITY_ENFORCEMENT_UNAVAILABLE"
      );
    }

    if (!evaluation.allowed && !evaluation.unverifiable) {
      throw new TooManyRequestsError(
        "Bạn đã thực hiện quá nhiều yêu cầu trong thời gian ngắn. Vui lòng thử lại sau.",
        "TOO_MANY_REQUESTS",
        {
          action,
          routeBucket,
          dimension: evaluation.violatedDimension,
          retryAfterSeconds: evaluation.retryAfterSeconds,
          limit: evaluation.limit,
          remaining: 0,
          resetAt: evaluation.resetAt,
        },
        {
          action,
          scope: evaluation.violatedDimension,
          limit: evaluation.limit,
          remaining: 0,
          resetEpoch: evaluation.resetEpoch,
          resetAt: evaluation.resetAt,
          retryAfterSeconds: evaluation.retryAfterSeconds,
        }
      );
    }

    return evaluation;
  },

  /**
   * Áp dụng chế độ `action_mode = 'rate_limit'` tại Edge Enforcement
   * (thực thi cửa sổ IP + route bucket + account thay vì trả 429 cứng ngay từ request đầu tiên).
   */
  async enforceRestrictedIpRateLimit(
    db,
    { ip, routeCategory = "public_store", userId = null, nowMs = Date.now(), profileOverride = null }
  ) {
    const parsed = canonicalizeIp(ip);
    if (!parsed) {
      return {
        allowed: false,
        unverifiable: true,
        reason: "invalid_ip_for_rate_limit",
      };
    }

    const profile =
      profileOverride ||
      RATE_LIMIT_PROFILES.restricted[routeCategory] ||
      RATE_LIMIT_PROFILES.restricted.public_store;

    const descriptors = [];
    if (profile.burst) {
      descriptors.push({
        dimension: "restricted_ip_burst",
        scope: "sec_rl_burst",
        key: `${parsed.canonical}:${routeCategory}`,
        action: `edge_${routeCategory}`,
        maxRequests: profile.burst.max,
        windowSeconds: profile.burst.windowSeconds,
      });
    }
    if (profile.sustained) {
      descriptors.push({
        dimension: "restricted_ip_sustained",
        scope: "sec_rl_window",
        key: `${parsed.canonical}:${routeCategory}`,
        action: `edge_${routeCategory}`,
        maxRequests: profile.sustained.max,
        windowSeconds: profile.sustained.windowSeconds,
      });
    }
    if (userId && profile.accountSustained) {
      descriptors.push({
        dimension: "restricted_account_sustained",
        scope: "sec_rl_acct",
        key: `uid:${userId}:${routeCategory}`,
        action: `edge_${routeCategory}`,
        maxRequests: profile.accountSustained.max,
        windowSeconds: profile.accountSustained.windowSeconds,
      });
    }

    const evaluation = await evaluateMultiDimensionalLimits(db, descriptors, {
      nowMs,
      failClosed: true,
    });

    return {
      ...evaluation,
      routeCategory,
      headers: buildRateLimitHeaders(evaluation, !evaluation.allowed && !evaluation.unverifiable),
    };
  },

  /**
   * Trả về phân tích kiến trúc & năng lực thực tế của D1 vs Cloudflare Edge Rate Limiting Rules
   * cho Admin Security Center (trung thực, không phóng đại isolate memory thành global limiter).
   */
  getArchitectureStatus(env = {}) {
    const edgeBindingActive = Boolean(
      env?.SECURITY_AUTH_LIMITER && typeof env.SECURITY_AUTH_LIMITER.limit === "function"
    );
    return {
      engine: "cloudflare_d1_atomic_windows",
      edgeBindingConfigured: edgeBindingActive,
      sharedAcrossIsolates: true,
      dimensions: ["ip", "route_bucket", "action", "account"],
      burstProtection: "dual_window_burst_plus_sustained",
      spoofingProtection: "strict_cf_connecting_ip_only",
      storageBoundStrategy: "bounded_batch_prune_limit_250_plus_cron",
      scaleNote: edgeBindingActive
        ? "D1 đảm bảo counter atomic xuyên POP; SECURITY_AUTH_LIMITER gánh lớp auth ở tốc độ edge."
        : "D1 phù hợp tải vừa/chính xác transactional; với volumetric L7 DDoS cần bật Cloudflare Rate Limiting Rules tại Edge Ruleset.",
    };
  },
};
