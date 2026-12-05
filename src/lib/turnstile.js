/**
 * Server-side Cloudflare Turnstile verification for ZevX Store.
 *
 * Security invariants:
 * - Never trust a Turnstile token generated in the browser without Siteverify.
 * - Keep TURNSTILE_SECRET_KEY in Worker secrets only; never expose to frontend assets.
 * - Validate success === true, allowed hostname (TURNSTILE_HOSTNAMES), and action.
 * - Fail closed on Siteverify transport errors, timeouts, or misconfiguration when enforced.
 */

import { sha256 } from "./crypto.js";

const TURNSTILE_SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

/**
 * Returns non-secret Turnstile configuration readiness for admin UI and challenge engine.
 *
 * @param {Record<string, any>} env
 */
export function getTurnstileConfigStatus(env) {
  const siteKey = typeof env?.TURNSTILE_SITE_KEY === "string" ? env.TURNSTILE_SITE_KEY.trim() : "";
  const secretKey = typeof env?.TURNSTILE_SECRET_KEY === "string" ? env.TURNSTILE_SECRET_KEY.trim() : "";
  const allowedHostnames = String(env?.TURNSTILE_HOSTNAMES || "")
    .split(",")
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean);
  const disabled = env?.TURNSTILE_DISABLED === "true";
  const enforceFlag = env?.TURNSTILE_ENFORCE === "true";
  const configured = Boolean(siteKey && secretKey && allowedHostnames.length > 0);
  const serverVerifierConfigured = Boolean(secretKey && allowedHostnames.length > 0);

  return {
    configured,
    serverVerifierConfigured,
    siteKeyConfigured: Boolean(siteKey),
    secretKeyConfigured: Boolean(secretKey),
    hostnamesConfigured: allowedHostnames.length > 0,
    disabled,
    enforced: isTurnstileEnforced(env),
    enforceFlag,
    effective: !disabled && configured,
    siteKey: !disabled && siteKey ? siteKey : "",
  };
}

/**
 * Verifies a Cloudflare Turnstile token against Cloudflare's Siteverify API.
 *
 * @param {Object} params
 * @param {string} params.token
 * @param {Request} [params.request]
 * @param {Record<string, any>} params.env
 * @param {string} [params.expectedAction]
 * @param {typeof fetch} [params.fetchImpl=fetch]
 * @returns {Promise<{ ok: boolean, reason?: string, hostname?: string, action?: string|null }>}
 */
export async function verifyTurnstile({ token, request, env, expectedAction, fetchImpl = fetch }) {
  if (typeof token !== "string" || token.length < 10 || token.length > 2048) {
    return { ok: false, reason: "missing_or_malformed_token" };
  }

  const secretKey = typeof env?.TURNSTILE_SECRET_KEY === "string" ? env.TURNSTILE_SECRET_KEY.trim() : "";
  if (!secretKey) {
    return { ok: false, reason: "turnstile_not_configured" };
  }

  const allowedHosts = String(env?.TURNSTILE_HOSTNAMES || "")
    .split(",")
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean);

  if (allowedHosts.length === 0) {
    return { ok: false, reason: "allowed_hostnames_not_configured" };
  }

  const body = new URLSearchParams();
  body.set("secret", secretKey);
  body.set("response", token);
  body.set("idempotency_key", crypto.randomUUID());

  // Pass only Cloudflare's verified client IP; never trust client-controlled X-Forwarded-For.
  const remoteIp = request?.headers?.get("CF-Connecting-IP") || request?.headers?.get("cf-connecting-ip");
  if (remoteIp) {
    body.set("remoteip", remoteIp.trim());
  }

  const effectiveFetch =
    fetchImpl === fetch && typeof env?.TURNSTILE_FETCH === "function" ? env.TURNSTILE_FETCH : fetchImpl;
  let result;
  try {
    const response = await effectiveFetch(TURNSTILE_SITEVERIFY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      return { ok: false, reason: "siteverify_http_error" };
    }
    result = await response.json();
  } catch {
    // Fail closed when Siteverify is unreachable or times out.
    return { ok: false, reason: "siteverify_unavailable" };
  }

  if (result?.success !== true) {
    return { ok: false, reason: "token_rejected" };
  }

  const hostname = String(result.hostname || "").toLowerCase();
  if (!allowedHosts.includes(hostname)) {
    return { ok: false, reason: "hostname_mismatch" };
  }

  if (expectedAction && result.action !== expectedAction) {
    return { ok: false, reason: "action_mismatch" };
  }

  return {
    ok: true,
    hostname,
    action: result.action || null,
    cdata: result.cdata ?? null,
    challengeTs: result.challenge_ts || null,
  };
}

/**
 * Atomically records a single-use Turnstile token digest in D1 (`security_turnstile_replays`)
 * so the same `cf-turnstile-response` can NEVER be replayed across endpoints, concurrent calls, or actions.
 *
 * @param {any} db
 * @param {Object} params
 * @param {string} params.token
 * @param {string} params.action
 * @param {string|null} [params.ipAddress=null]
 * @param {string|null} [params.challengeId=null]
 * @param {number} [params.ttlSeconds=600]
 * @param {boolean} [params.failClosed=false]
 * @returns {Promise<{ ok: boolean, replayed?: boolean, unavailable?: boolean, reason?: string }>}
 */
export async function consumeTurnstileReplayToken(
  db,
  { token, action = "auth", ipAddress = null, challengeId = null, ttlSeconds = 600, failClosed = false }
) {
  if (!token || typeof token !== "string") {
    return { ok: false, reason: "missing_token" };
  }
  if (!db || typeof db.prepare !== "function") {
    return failClosed
      ? { ok: false, unavailable: true, reason: "db_binding_missing" }
      : { ok: true, skipped: true };
  }

  try {
    const tokenHash = await sha256(token.trim());
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresIso = new Date(nowMs + Math.max(60, Number(ttlSeconds) || 600) * 1000).toISOString();

    // Bounded opportunistic cleanup of expired replay entries
    await db
      .prepare(
        `DELETE FROM security_turnstile_replays
         WHERE token_hash IN (
           SELECT token_hash FROM security_turnstile_replays
           WHERE expires_at <= ?
           ORDER BY expires_at ASC
           LIMIT 100
         );`
      )
      .bind(nowIso)
      .run();

    const insertRes = await db
      .prepare(
        `INSERT OR IGNORE INTO security_turnstile_replays
         (token_hash, action, ip_address, challenge_id, consumed_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?);`
      )
      .bind(
        tokenHash,
        String(action || "auth").slice(0, 64),
        ipAddress || null,
        challengeId || null,
        nowIso,
        expiresIso
      )
      .run();

    const changes = Number(insertRes?.meta?.changes ?? 0);
    if (changes !== 1) {
      return { ok: false, replayed: true, reason: "turnstile_token_replayed" };
    }
    return { ok: true, tokenHash };
  } catch (err) {
    const msg = String(err?.message || "").toLowerCase();
    if (!failClosed && msg.includes("no such table")) {
      return { ok: true, skipped: true, reason: "replay_table_not_migrated" };
    }
    return { ok: false, unavailable: true, reason: "replay_store_error" };
  }
}

/**
 * Determines whether Turnstile enforcement is active for this runtime environment.
 * Active whenever TURNSTILE_SECRET_KEY is configured (unless explicitly bypassed)
 * or when TURNSTILE_ENFORCE === "true" (fail-closed if misconfigured).
 *
 * @param {Record<string, any>} env
 * @returns {boolean}
 */
export function isTurnstileEnforced(env) {
  if (env?.TURNSTILE_DISABLED === "true") {
    return false;
  }
  if (env?.TURNSTILE_ENFORCE === "true") {
    return true;
  }
  return Boolean(typeof env?.TURNSTILE_SECRET_KEY === "string" && env.TURNSTILE_SECRET_KEY.trim());
}

/**
 * Enforces Turnstile verification when configured/required; no-op when unconfigured.
 *
 * @param {Object} params
 * @returns {Promise<{ ok: boolean, skipped?: boolean, reason?: string }>}
 */
export async function enforceTurnstileIfConfigured({ token, request, env, expectedAction, fetchImpl = fetch }) {
  if (!isTurnstileEnforced(env)) {
    return { ok: true, skipped: true };
  }
  return await verifyTurnstile({ token, request, env, expectedAction, fetchImpl });
}
