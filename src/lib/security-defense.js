/**
 * Multi-layer edge security defense module for ZevX Store.
 *
 * Integrates:
 * - Path canonicalization (prevents percent-encoding, backslash & dot-segment bypasses)
 * - Sensitive probe & disallowed HTTP method inspection
 * - Optional Cloudflare Workers Rate Limiting API buckets (SECURITY_AUTH_LIMITER)
 * - Fail-safe security event persistence in SECURITY_DB (fallback to DB or Workers Logs)
 * - PII/secret redaction (never logs query strings, cookies, tokens, passwords, bodies)
 * - 7-day retention cleanup helper for scheduled cron execution
 */

import { applySecurityHeaders } from "./security-headers.js";
import { canonicalizeIp } from "./ip-utils.js";
import { evaluateAutoRiskForRequest } from "../services/security/edge-enforcement.service.js";

const SENSITIVE_PATHS = [
  /^\/(?:\.env(?:\.[^/]*)?|\.dev\.vars(?:\.[^/]*)?|\.git(?:\/|$)|\.svn(?:\/|$)|\.hg(?:\/|$))/i,
  /^\/(?:\.ds_store|\.htaccess|\.htpasswd|\.assetsignore|_worker\.js|_headers|_redirects)$/i,
  /^\/(?:wrangler\.(?:toml|jsonc?)|\.npmrc|\.yarnrc(?:\.yml)?|composer\.(?:json|lock)|package(?:-lock)?\.json)$/i,
  /^\/(?:backup|backups|dump|dumps|database|db)(?:\/|\.|$)/i,
  /^\/(?:node_modules|migrations|scripts|src|tests|seeds)(?:\/|$)/i,
  /^\/(?:agents|claude|gemini|readme|recovery_[^/]+|overnight_[^/]+|zevx_agent_coordination)\.md$/i,
  /^\/manifest\.json$/i,
  /^\/.+\.(?:sql|sqlite|sqlite3|bak|backup|old|orig|save|swp|zip|tar|gz|map)$/i,
  /^\/(?:phpmyadmin|adminer\.php|phpinfo\.php|server-status|xmlrpc\.php|wp-login\.php)(?:\/|$)/i,
];

const FORBIDDEN_DETAIL_KEY_RE = /^(?:password|pass|token|cookie|authorization|secret|body|payload|rawBody|signature|key)$/i;

/**
 * Decodes percent-encoding safely (up to 2 passes to catch double encoding) and
 * normalizes slashes/backslashes without collapsing dot segments yet.
 *
 * @param {string} pathname
 * @returns {string}
 */
export function normalizedPath(pathname) {
  let decoded = String(pathname || "/");
  for (let i = 0; i < 2; i++) {
    try {
      const next = decodeURIComponent(decoded);
      if (next === decoded) break;
      decoded = next;
    } catch {
      break;
    }
  }
  return decoded.replace(/\\/g, "/").replace(/\/{2,}/g, "/");
}

/**
 * Detects directory traversal attempts before dot-segment resolution.
 *
 * @param {string} pathname
 * @returns {boolean}
 */
export function hasTraversalSegment(pathname) {
  const norm = normalizedPath(pathname);
  return /(?:^|\/)\.\.(?:\/|$)/.test(norm);
}

/**
 * Canonicalizes URL pathnames for routing & HTML/API auth guards:
 * resolves percent-encoding, backslashes, repeated slashes, and `.` / `..` segments.
 *
 * @param {string} pathname
 * @returns {string}
 */
export function canonicalizePathname(pathname) {
  const norm = normalizedPath(pathname);
  const parts = norm.split("/");
  const resolved = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      resolved.pop();
    } else {
      resolved.push(part);
    }
  }
  const hasTrailingSlash = norm.endsWith("/") && resolved.length > 0;
  return "/" + resolved.join("/") + (hasTrailingSlash ? "/" : "");
}

/**
 * Returns true if the request path probes sensitive files, backups, source maps, or path traversal.
 * Preserves public storefront assets such as `/assets/css/*.css`, `/assets/images/*.gif`, etc.
 *
 * @param {string} pathname
 * @returns {boolean}
 */
export function isSensitiveProbe(pathname) {
  const norm = normalizedPath(pathname);
  if (hasTraversalSegment(pathname)) {
    return true;
  }
  const canonical = canonicalizePathname(norm);
  const canonicalNoTrail = canonical.length > 1 ? canonical.replace(/\/+$/, "") : canonical;
  return SENSITIVE_PATHS.some(
    (re) => re.test(norm) || re.test(canonical) || re.test(canonicalNoTrail)
  );
}

/**
 * Maps canonical API routes into edge rate-limit buckets.
 * Deliberately excludes webhooks (machine-to-machine) and admin operational endpoints
 * such as payment verification so legitimate workflows are never misclassified.
 *
 * @param {string} pathname
 * @returns {"auth"|null}
 */
export function routeBucket(pathname) {
  const canonical = canonicalizePathname(pathname).toLowerCase().replace(/\/+$/, "") || "/";
  if (/^\/api\/webhooks(?:\/|$)/.test(canonical) || /^\/api\/v1\/webhooks(?:\/|$)/.test(canonical)) {
    return null;
  }
  if (/^\/api\/v1\/auth\/(?:login|register|forgot-password|reset-password)$/.test(canonical)) {
    return "auth";
  }
  if (canonical === "/api/v1/account/password") {
    return "auth";
  }
  return null;
}

/**
 * Returns only the validated & canonicalized Cloudflare-observed IP (`CF-Connecting-IP`).
 * Never falls back to client-spoofable `X-Forwarded-For` and rejects malformed values.
 *
 * @param {Request} request
 * @returns {string|null}
 */
export function getObservedClientIp(request) {
  const raw = request?.headers?.get("CF-Connecting-IP") || request?.headers?.get("cf-connecting-ip");
  if (!raw || typeof raw !== "string") return null;
  const parsed = canonicalizeIp(raw);
  return parsed ? parsed.canonical : null;
}

function sanitizeEventDetails(details) {
  if (!details || typeof details !== "object") return {};
  const clean = {};
  for (const [k, v] of Object.entries(details)) {
    if (FORBIDDEN_DETAIL_KEY_RE.test(k)) {
      clean[k] = "[REDACTED]";
    } else if (typeof v === "string") {
      clean[k] = v.slice(0, 256);
    } else if (typeof v === "number" || typeof v === "boolean" || v === null) {
      clean[k] = v;
    }
  }
  return clean;
}

function resolveSecurityDatabase(env) {
  if (env?.SECURITY_DB && typeof env.SECURITY_DB.prepare === "function") {
    return env.SECURITY_DB;
  }
  if (env?.DB && typeof env.DB.prepare === "function") {
    return env.DB;
  }
  return null;
}

/**
 * Persists a security audit event safely without query strings, cookies, tokens, or bodies.
 *
 * @param {Record<string, any>} env
 * @param {ExecutionContext|undefined} ctx
 * @param {Request} request
 * @param {{ eventType: string, severity?: string, details?: Record<string, any> }} event
 * @returns {Promise<void>}
 */
export async function writeSecurityEvent(env, ctx, request, event) {
  const ip = getObservedClientIp(request);
  let pathOnly = "/";
  try {
    pathOnly = new URL(request.url).pathname.slice(0, 512);
  } catch {
    pathOnly = "/";
  }

  const row = {
    id: crypto.randomUUID(),
    occurredAt: new Date().toISOString(),
    eventType: String(event?.eventType || "security_event").slice(0, 64),
    severity: String(event?.severity || "medium").slice(0, 16),
    ipAddress: ip,
    rayId: request?.headers?.get("CF-Ray")?.slice(0, 128) || null,
    method: String(request?.method || "GET").slice(0, 16),
    // Never log query strings: they may contain reset/access tokens or PII.
    path: pathOnly,
    userAgent: request?.headers?.get("User-Agent")?.slice(0, 256) || null,
    detailsJson: JSON.stringify(sanitizeEventDetails(event?.details)).slice(0, 1500),
  };

  const persist = async () => {
    const db = resolveSecurityDatabase(env);
    if (!db) {
      console.warn(JSON.stringify({ level: "security", ...row }));
      return;
    }

    try {
      await db
        .prepare(
          `INSERT INTO security_events
           (id, occurred_at, event_type, severity, ip_address, ray_id, method, path, user_agent, details_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`
        )
        .bind(
          row.id,
          row.occurredAt,
          row.eventType,
          row.severity,
          row.ipAddress,
          row.rayId,
          row.method,
          row.path,
          row.userAgent,
          row.detailsJson
        )
        .run();

      await evaluateAutoRiskForRequest(env, request, row.eventType);
    } catch (error) {
      const msg = String(error?.message || error || "");
      // Fall back to structured log if DB is mocked without migration 0022 or during outage.
      if (msg.includes("no such table") || msg.includes("SECURITY_DB")) {
        console.warn(JSON.stringify({ level: "security", ...row }));
      } else {
        console.error("[security] event persistence failed", msg.slice(0, 200));
      }
    }
  };

  if (ctx?.waitUntil) {
    ctx.waitUntil(persist());
  } else {
    await persist();
  }
}

/**
 * Logs an authorization denial from an Admin, Seller, or resource-ownership check.
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @param {ExecutionContext|undefined} ctx
 * @param {string} [scope="protected_resource"]
 * @param {Record<string, any>} [details={}]
 * @returns {Promise<void>}
 */
export async function logAuthorizationFailure(request, env, ctx, scope = "protected_resource", details = {}) {
  await writeSecurityEvent(env, ctx, request, {
    eventType: "authorization_denied",
    severity: "high",
    details: {
      scope: String(scope).slice(0, 100),
      ...details,
    },
  });
}

function securityJsonError(status, code, message, extraHeaders = {}, request = undefined, env = {}) {
  return applySecurityHeaders(
    new Response(
      JSON.stringify({
        success: false,
        error: { code, message },
      }),
      {
        status,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
          Pragma: "no-cache",
          ...extraHeaders,
        },
      }
    ),
    request,
    env
  );
}

/**
 * Inspects incoming Worker requests before routing or static-asset fallback.
 * Returns a terminating Response if rejected, or `null` to proceed normally.
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @param {ExecutionContext|undefined} ctx
 * @returns {Promise<Response|null>}
 */
export async function inspectRequest(request, env, ctx) {
  const url = new URL(request.url);
  const method = String(request.method || "GET").toUpperCase();

  if (method === "TRACE" || method === "CONNECT") {
    await writeSecurityEvent(env, ctx, request, {
      eventType: "disallowed_http_method",
      severity: "medium",
      details: { method },
    });
    return securityJsonError(
      405,
      "METHOD_NOT_ALLOWED",
      "Phương thức HTTP không được phép.",
      { Allow: "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS" },
      request,
      env
    );
  }

  if (isSensitiveProbe(url.pathname)) {
    const matchedPath = normalizedPath(url.pathname).slice(0, 256);
    await writeSecurityEvent(env, ctx, request, {
      eventType: "sensitive_path_probe",
      severity: "high",
      details: { matchedPath },
    });
    return applySecurityHeaders(
      new Response("Not Found", {
        status: 404,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
          Pragma: "no-cache",
        },
      }),
      request,
      env
    );
  }

  const bucket = routeBucket(url.pathname);
  if (bucket === "auth" && env?.SECURITY_AUTH_LIMITER) {
    const ip = getObservedClientIp(request);
    // Only apply edge limiter keyed by IP when Cloudflare supplies CF-Connecting-IP.
    if (ip) {
      try {
        const { success } = await env.SECURITY_AUTH_LIMITER.limit({
          key: `${bucket}:${ip}`,
        });
        if (!success) {
          await writeSecurityEvent(env, ctx, request, {
            eventType: "auth_rate_limit_exceeded",
            severity: "high",
            details: { bucket },
          });
          return securityJsonError(
            429,
            "TOO_MANY_REQUESTS",
            "Quá nhiều yêu cầu xác thực. Vui lòng thử lại sau ít phút.",
            { "Retry-After": "60" },
            request,
            env
          );
        }
      } catch (error) {
        // Fail open on optional edge binding error so site availability is preserved.
        console.error("[security] rate limiter failed", String(error));
      }
    }
  }

  return null;
}

/**
 * Deletes security events older than `days` (default 7 days).
 * Safe to run on the scheduled cron handler even before migration 0022 is applied.
 *
 * @param {Record<string, any>} env
 * @param {number} [days=7]
 * @returns {Promise<{ skipped: boolean, reason?: string, cutoff?: string, changes?: number|null }>}
 */
export async function purgeOldSecurityEvents(env, days = 7) {
  const db = resolveSecurityDatabase(env);
  if (!db) {
    return { skipped: true, reason: "SECURITY_DB not bound" };
  }

  const safeDays = Math.max(1, Math.min(Number(days) || 7, 90));
  const cutoff = new Date(Date.now() - safeDays * 86400_000).toISOString();

  try {
    const result = await db
      .prepare("DELETE FROM security_events WHERE occurred_at < ?;")
      .bind(cutoff)
      .run();
    return { skipped: false, cutoff, changes: result.meta?.changes ?? null };
  } catch (error) {
    const msg = String(error?.message || error || "");
    if (msg.includes("no such table")) {
      return { skipped: true, reason: "security_events table not created yet" };
    }
    throw error;
  }
}
