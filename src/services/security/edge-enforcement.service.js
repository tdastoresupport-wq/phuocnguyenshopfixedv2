/**
 * Dịch vụ thực thi bảo vệ tại Worker Edge:
 * - Kiểm tra lệnh chặn IP đang hoạt động (WeakMap cache 5 giây theo binding DB).
 * - Đánh giá tự động rủi ro đa tín hiệu (chỉ temp-block khi vượt ngưỡng đa chiều, tuyệt đối không chặn probe đơn lẻ).
 * - Bảo toàn webhook thanh toán, endpoint sức khỏe hệ thống và allowlist quản trị.
 */

import { SECURITY_BLOCK_STATUS, SecurityRepository } from "../../db/security.repository.js";
import { CloudflareWafService } from "./cloudflare-waf.service.js";
import { RateLimitService } from "./rate-limit.service.js";
import { ChallengeService } from "./challenge.service.js";
import { evaluateIpRisk } from "./risk-engine.service.js";
import { canonicalizeIp, ipMatchesAny, ipMatchesTarget, isPrivateOrReservedIp } from "../../lib/ip-utils.js";
import { renderDatabaseUnavailableHtml } from "../../lib/database-health.js";
import { logStructuredEvent } from "../../lib/logger.js";

const CACHE_TTL_MS = 5000;
const MAX_IP_CACHE_ENTRIES = 500;
const EDGE_CACHE = new WeakMap();
const DB_MUTATION_EPOCH = new WeakMap();

export const SECURITY_ROUTE_CATEGORY = Object.freeze({
  HEALTH_CHECK: "health_check",
  STATIC_ASSET: "static_asset",
  WEBHOOK: "webhook",
  SECURITY_CENTER: "security_center",
  ADMIN: "admin",
  AUTHENTICATION: "authentication",
  PAYMENT: "payment",
  CHECKOUT: "checkout",
  PUBLIC_STOREFRONT: "public_storefront",
});

function getMutationEpoch(db) {
  if (!db || typeof db !== "object") return 0;
  return DB_MUTATION_EPOCH.get(db) || 0;
}

function bumpMutationEpoch(db) {
  if (!db || typeof db !== "object") return 0;
  const next = (DB_MUTATION_EPOCH.get(db) || 0) + 1;
  DB_MUTATION_EPOCH.set(db, next);
  return next;
}

function getDbCache(db) {
  if (!db || typeof db !== "object") return null;
  let state = EDGE_CACHE.get(db);
  if (!state) {
    state = {
      policy: null,
      policyAt: 0,
      policyVerified: false,
      ipDecisions: new Map(),
      inFlightPolicy: null,
      inFlightBlocks: new Map(),
    };
    EDGE_CACHE.set(db, state);
  }
  return state;
}

/**
 * Xóa cache Isolate ngay lập tức khi tạo/thu hồi block hoặc cập nhật policy.
 * Hỗ trợ invalidation theo phạm vi (IP/CIDR đơn lẻ hoặc toàn bộ khi cập nhật policy/allowlist)
 * và tăng monotonic mutation epoch để ngăn lookup đồng thời ghi ngược kết quả cũ vào cache.
 *
 * @param {any} [db]
 * @param {{ target?: string, scopeType?: string, policyUpdated?: boolean, invalidateAll?: boolean }} [options]
 */
export function invalidateEdgeSecurityCache(db = null, options = {}) {
  if (!db || typeof db !== "object") return;
  bumpMutationEpoch(db);

  const state = EDGE_CACHE.get(db);
  if (!state) return;

  if (!options || options.invalidateAll || options.policyUpdated || !options.target) {
    EDGE_CACHE.delete(db);
    return;
  }

  const parsedTarget = canonicalizeIp(options.target);
  const targetStr = parsedTarget ? parsedTarget.canonical : String(options.target).trim();

  if (options.scopeType === "ip" && parsedTarget) {
    state.ipDecisions.delete(targetStr);
    state.inFlightBlocks.delete(targetStr);
    return;
  }

  for (const cachedIp of Array.from(state.ipDecisions.keys())) {
    if (cachedIp === targetStr || ipMatchesTarget(cachedIp, targetStr)) {
      state.ipDecisions.delete(cachedIp);
    }
  }
  for (const inflightIp of Array.from(state.inFlightBlocks.keys())) {
    if (inflightIp === targetStr || ipMatchesTarget(inflightIp, targetStr)) {
      state.inFlightBlocks.delete(inflightIp);
    }
  }
}

/**
 * Phân giải binding DB cho Security Center một cách tường minh:
 * - Nếu `SECURITY_DB` được khai báo trong env nhưng không hợp lệ -> báo lỗi `invalid_binding` (không âm thầm fallback).
 * - Nếu `SECURITY_DB` không khai báo -> dùng `DB`; nếu `DB` thiếu/không hợp lệ -> báo lỗi `invalid_binding`.
 */
function resolveSecurityBinding(env) {
  if (env && Object.prototype.hasOwnProperty.call(env, "SECURITY_DB") && env.SECURITY_DB !== undefined) {
    if (env.SECURITY_DB && typeof env.SECURITY_DB.prepare === "function") {
      return { ok: true, db: env.SECURITY_DB, bindingName: "SECURITY_DB" };
    }
    return { ok: false, db: null, failureKind: "invalid_binding", bindingName: "SECURITY_DB" };
  }

  if (env?.DB && typeof env.DB.prepare === "function") {
    return { ok: true, db: env.DB, bindingName: "DB" };
  }

  return { ok: false, db: null, failureKind: "invalid_binding", bindingName: "DB" };
}

function getSecurityDb(env) {
  const binding = resolveSecurityBinding(env);
  return binding.ok ? binding.db : null;
}

/**
 * Phân loại route theo chính sách fail-open / fail-closed / degraded mode.
 * @param {string} method
 * @param {string} pathname
 */
export function classifySecurityRoute(method, pathname) {
  const upperMethod = String(method || "GET").toUpperCase();
  const lowerPath = String(pathname || "/").toLowerCase();

  if (lowerPath === "/api/health" || lowerPath === "/api/v1/health/schema") {
    return {
      category: SECURITY_ROUTE_CATEGORY.HEALTH_CHECK,
      bypassEdgeIpCheck: true,
      failPolicy: "fail_open",
      onDbFailure: "fail_open",
      onSchemaMissing: "fail_open",
    };
  }

  if (
    (upperMethod === "GET" || upperMethod === "HEAD") &&
    (lowerPath.startsWith("/assets/") ||
      lowerPath.startsWith("/admin/assets/") ||
      lowerPath.startsWith("/seller/assets/"))
  ) {
    return {
      category: SECURITY_ROUTE_CATEGORY.STATIC_ASSET,
      bypassEdgeIpCheck: true,
      failPolicy: "fail_open",
      onDbFailure: "fail_open",
      onSchemaMissing: "fail_open",
    };
  }

  if (lowerPath.startsWith("/api/webhooks/") || lowerPath.startsWith("/api/v1/webhooks/")) {
    return {
      category: SECURITY_ROUTE_CATEGORY.WEBHOOK,
      bypassEdgeIpCheck: false,
      failPolicy: "fail_open_on_security_db_failure",
      onDbFailure: "fail_open",
      onSchemaMissing: "degraded",
    };
  }

  if (
    lowerPath === "/api/v1/admin/security" ||
    lowerPath.startsWith("/api/v1/admin/security/") ||
    lowerPath === "/admin/security" ||
    lowerPath.startsWith("/admin/security/")
  ) {
    return {
      category: SECURITY_ROUTE_CATEGORY.SECURITY_CENTER,
      bypassEdgeIpCheck: false,
      failPolicy: "fail_closed",
      onDbFailure: "fail_closed_503",
      onSchemaMissing: "degraded",
    };
  }

  if (
    lowerPath === "/api/v1/admin" ||
    lowerPath.startsWith("/api/v1/admin/") ||
    lowerPath === "/admin" ||
    lowerPath.startsWith("/admin/") ||
    lowerPath === "/api/v1/seller" ||
    lowerPath.startsWith("/api/v1/seller/") ||
    lowerPath === "/seller" ||
    lowerPath.startsWith("/seller/")
  ) {
    return {
      category: SECURITY_ROUTE_CATEGORY.ADMIN,
      bypassEdgeIpCheck: false,
      failPolicy: "fail_closed",
      onDbFailure: "fail_closed_503",
      onSchemaMissing: "degraded",
    };
  }

  if (
    lowerPath === "/api/v1/auth" ||
    lowerPath.startsWith("/api/v1/auth/") ||
    lowerPath === "/api/v1/account" ||
    lowerPath.startsWith("/api/v1/account/") ||
    lowerPath === "/login" ||
    lowerPath.startsWith("/login.") ||
    lowerPath === "/register" ||
    lowerPath.startsWith("/register.") ||
    lowerPath === "/forgot-password" ||
    lowerPath.startsWith("/forgot-password.") ||
    lowerPath === "/reset-password" ||
    lowerPath.startsWith("/reset-password.") ||
    lowerPath === "/profile" ||
    lowerPath.startsWith("/profile.") ||
    lowerPath === "/settings" ||
    lowerPath.startsWith("/settings.")
  ) {
    return {
      category: SECURITY_ROUTE_CATEGORY.AUTHENTICATION,
      bypassEdgeIpCheck: false,
      failPolicy: "fail_closed",
      onDbFailure: "fail_closed_503",
      onSchemaMissing: "degraded",
    };
  }

  if (
    lowerPath === "/api/v1/payments" ||
    lowerPath.startsWith("/api/v1/payments/") ||
    lowerPath === "/api/v1/wallet" ||
    lowerPath.startsWith("/api/v1/wallet/") ||
    lowerPath === "/wallet" ||
    lowerPath.startsWith("/wallet.")
  ) {
    return {
      category: SECURITY_ROUTE_CATEGORY.PAYMENT,
      bypassEdgeIpCheck: false,
      failPolicy: "fail_closed",
      onDbFailure: "fail_closed_503",
      onSchemaMissing: "degraded",
    };
  }

  if (
    lowerPath === "/api/v1/orders" ||
    lowerPath.startsWith("/api/v1/orders/") ||
    lowerPath === "/api/v1/cart" ||
    lowerPath.startsWith("/api/v1/cart/") ||
    lowerPath.startsWith("/api/v1/services/book") ||
    lowerPath.startsWith("/api/v1/services/jobs") ||
    lowerPath === "/cart" ||
    lowerPath.startsWith("/cart.") ||
    lowerPath === "/checkout" ||
    lowerPath.startsWith("/checkout.") ||
    lowerPath === "/orders" ||
    lowerPath.startsWith("/orders.") ||
    lowerPath === "/order-lookup" ||
    lowerPath.startsWith("/order-lookup.") ||
    lowerPath === "/order-success" ||
    lowerPath.startsWith("/order-success.") ||
    lowerPath === "/order-detail" ||
    lowerPath.startsWith("/order-detail.")
  ) {
    return {
      category: SECURITY_ROUTE_CATEGORY.CHECKOUT,
      bypassEdgeIpCheck: false,
      failPolicy: "fail_closed",
      onDbFailure: "fail_closed_503",
      onSchemaMissing: "degraded",
    };
  }

  return {
    category: SECURITY_ROUTE_CATEGORY.PUBLIC_STOREFRONT,
    bypassEdgeIpCheck: false,
    failPolicy: "fail_closed_503",
    onDbFailure: "fail_closed_503",
    onSchemaMissing: "degraded",
  };
}

function getObservedIpStrict(request) {
  const raw = request.headers.get("CF-Connecting-IP");
  const parsed = canonicalizeIp(raw || "");
  return parsed ? parsed.canonical : null;
}

function isProtectedPath(pathname, policy) {
  const defaults = ["/api/health", "/api/v1/health/schema", "/api/webhooks/", "/api/v1/webhooks/"];
  const configured = Array.isArray(policy?.protected_prefixes) ? policy.protected_prefixes : defaults;
  const lower = String(pathname || "").toLowerCase();
  for (const prefix of [...defaults, ...configured]) {
    if (lower.startsWith(String(prefix).toLowerCase())) return true;
  }
  return false;
}

function evictIpCacheIfNeeded(cache, nowMs) {
  if (!cache || cache.ipDecisions.size < MAX_IP_CACHE_ENTRIES) return;
  for (const [k, entry] of cache.ipDecisions.entries()) {
    if (!entry || entry.verified !== true || nowMs >= entry.expiresCacheAt) {
      cache.ipDecisions.delete(k);
    }
  }
  while (cache.ipDecisions.size >= MAX_IP_CACHE_ENTRIES) {
    const oldestKey = cache.ipDecisions.keys().next().value;
    if (oldestKey === undefined) break;
    cache.ipDecisions.delete(oldestKey);
  }
}

async function loadPolicyWithCache(db, nowMs) {
  const cache = getDbCache(db);
  if (cache && cache.policy && cache.policyVerified && nowMs - cache.policyAt < CACHE_TTL_MS) {
    return {
      status: "ok",
      verified: true,
      policy: cache.policy,
      failureKind: null,
    };
  }

  if (cache && cache.inFlightPolicy) {
    return await cache.inFlightPolicy.promise;
  }

  const startEpoch = getMutationEpoch(db);
  const fetchPromise = (async () => {
    const res = await SecurityRepository.getPolicyWithStatus(db);
    // Không bao giờ cache lỗi DB/schema_missing, và không cache nếu đã xảy ra mutation trong lúc đang đọc
    if (
      res.status === "ok" &&
      res.verified === true &&
      res.policy &&
      cache &&
      getMutationEpoch(db) === startEpoch
    ) {
      cache.policy = res.policy;
      cache.policyAt = Date.now();
      cache.policyVerified = true;
    }
    return res;
  })();

  if (cache) {
    cache.inFlightPolicy = { epoch: startEpoch, promise: fetchPromise };
  }
  try {
    return await fetchPromise;
  } finally {
    if (cache && cache.inFlightPolicy?.promise === fetchPromise) {
      cache.inFlightPolicy = null;
    }
  }
}

async function loadActiveBlockWithCache(db, clientIp, nowMs) {
  const cache = getDbCache(db);
  const cached = cache?.ipDecisions.get(clientIp);
  if (cached) {
    if (
      cached.verified === true &&
      (cached.status === SECURITY_BLOCK_STATUS.BLOCKED || cached.status === SECURITY_BLOCK_STATUS.NOT_BLOCKED) &&
      nowMs < cached.expiresCacheAt
    ) {
      if (cached.status === SECURITY_BLOCK_STATUS.BLOCKED && cached.block?.expires_at) {
        const blockExpMs = Date.parse(cached.block.expires_at);
        if (!Number.isFinite(blockExpMs) || blockExpMs <= nowMs) {
          cache.ipDecisions.delete(clientIp);
        } else {
          // LRU refresh
          cache.ipDecisions.delete(clientIp);
          cache.ipDecisions.set(clientIp, cached);
          return {
            status: cached.status,
            blocked: true,
            verified: true,
            schemaReady: true,
            block: cached.block,
            fromCache: true,
          };
        }
      } else {
        cache.ipDecisions.delete(clientIp);
        cache.ipDecisions.set(clientIp, cached);
        return {
          status: cached.status,
          blocked: cached.status === SECURITY_BLOCK_STATUS.BLOCKED,
          verified: true,
          schemaReady: true,
          block: cached.block || null,
          fromCache: true,
        };
      }
    } else {
      cache.ipDecisions.delete(clientIp);
    }
  }

  const existingInFlight = cache?.inFlightBlocks.get(clientIp);
  if (existingInFlight) {
    const res = await existingInFlight.promise;
    if (getMutationEpoch(db) === existingInFlight.epoch) {
      return res;
    }
    // Mutation occurred mid-flight: perform fresh read once so caller doesn't observe pre-mutation state.
    return await SecurityRepository.findActiveBlockForIp(db, clientIp, new Date().toISOString());
  }

  const startEpoch = getMutationEpoch(db);
  const fetchPromise = (async () => {
    const result = await SecurityRepository.findActiveBlockForIp(db, clientIp, new Date(nowMs).toISOString());

    // Tuyệt đối KHÔNG cache trạng thái unverifiable, schema_missing, hoặc kết quả bị mutate giữa chừng
    if (
      cache &&
      result &&
      result.verified === true &&
      (result.status === SECURITY_BLOCK_STATUS.BLOCKED || result.status === SECURITY_BLOCK_STATUS.NOT_BLOCKED) &&
      getMutationEpoch(db) === startEpoch
    ) {
      let expiresCacheAt = nowMs + CACHE_TTL_MS;
      if (result.status === SECURITY_BLOCK_STATUS.BLOCKED && result.block?.expires_at) {
        const expMs = Date.parse(result.block.expires_at);
        if (Number.isFinite(expMs)) {
          expiresCacheAt = Math.min(expiresCacheAt, expMs);
        } else {
          return result;
        }
      }
      if (expiresCacheAt > nowMs) {
        evictIpCacheIfNeeded(cache, nowMs);
        cache.ipDecisions.set(clientIp, {
          cachedAt: nowMs,
          expiresCacheAt,
          status: result.status,
          block: result.block || null,
          verified: true,
        });
      }
    }
    return result;
  })();

  if (cache) {
    cache.inFlightBlocks.set(clientIp, { epoch: startEpoch, promise: fetchPromise });
  }

  try {
    const firstResult = await fetchPromise;
    if (getMutationEpoch(db) !== startEpoch) {
      return await SecurityRepository.findActiveBlockForIp(db, clientIp, new Date().toISOString());
    }
    return firstResult;
  } finally {
    const current = cache?.inFlightBlocks.get(clientIp);
    if (current && current.promise === fetchPromise) {
      cache.inFlightBlocks.delete(clientIp);
    }
  }
}

function buildFailClosed503Response(url, requestId, failureKind, routeCategory) {
  const lowerPath = String(url?.pathname || "/").toLowerCase();
  if (lowerPath.startsWith("/api/")) {
    return new Response(
      JSON.stringify({
        ok: false,
        success: false,
        error: {
          code: "SECURITY_ENFORCEMENT_UNAVAILABLE",
          message: "Hệ thống kiểm soát an ninh tạm thời không khả dụng. Vui lòng thử lại sau.",
          requestId,
        },
        meta: {
          routeCategory,
          failureKind: failureKind || "database_unavailable",
        },
      }),
      {
        status: 503,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        },
      }
    );
  }

  if (lowerPath === "/sitemap.xml") {
    return new Response("<?xml version=\"1.0\" encoding=\"UTF-8\"?><error>Service Temporarily Unavailable</error>", {
      status: 503,
      headers: {
        "Content-Type": "application/xml; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  }

  return new Response(renderDatabaseUnavailableHtml("disconnected"), {
    status: 503,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function buildInvalidIpResponse(url, requestId) {
  const lowerPath = String(url?.pathname || "/").toLowerCase();
  if (lowerPath.startsWith("/api/")) {
    return new Response(
      JSON.stringify({
        ok: false,
        success: false,
        error: {
          code: "INVALID_CLIENT_IP",
          message: "Không thể xác thực địa chỉ IP kết nối hợp lệ.",
          requestId,
        },
      }),
      {
        status: 403,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        },
      }
    );
  }

  return new Response(
    `<!doctype html><html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>403 Invalid Connection — ZevX Store</title><link rel="stylesheet" href="/assets/css/design-system.css"></head><body class="store-error-body"><main class="error-card"><h1>Kết nối không hợp lệ</h1><p>Không thể xác thực địa chỉ IP của yêu cầu này.</p><p>Mã truy vết: <code>${requestId}</code></p></main></body></html>`,
    {
      status: 403,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      },
    }
  );
}

/**
 * Đánh giá và thực thi IP block đang có hiệu lực ở Worker Edge theo mô hình 3 trạng thái:
 * - Blocked -> 403 / 429
 * - Not blocked -> pass
 * - Schema missing (chưa migrate 0024) -> Degraded Mode
 * - Unverifiable (lỗi DB/binding/timeout/busy/corruption) -> Fail-Closed 503 (trừ Health Check, Static Assets và Webhook)
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @param {URL} url
 * @param {string} requestId
 * @returns {Promise<Response | null>}
 */
export async function enforceActiveIpControls(request, env, url = null, requestId = null) {
  let effectiveUrl = url;
  if (!effectiveUrl) {
    try {
      effectiveUrl = new URL(request?.url || "https://zevx.store/");
    } catch {
      effectiveUrl = new URL("https://zevx.store/");
    }
  }
  const effectiveRequestId = requestId || crypto.randomUUID();
  const pathname = effectiveUrl.pathname || "/";
  const lowerPath = pathname.toLowerCase();
  const routeInfo = classifySecurityRoute(request?.method, pathname);

  // Health check và static assets công khai luôn fail-open ở lớp IP Edge
  if (routeInfo.bypassEdgeIpCheck) {
    return null;
  }

  const binding = resolveSecurityBinding(env);
  if (!binding.ok) {
    logStructuredEvent("security.edge_binding_unavailable", {
      level: "error",
      requestId: effectiveRequestId,
      routeCategory: routeInfo.category,
      bindingName: binding.bindingName,
      failureKind: binding.failureKind,
      path: pathname,
    });
    if (routeInfo.onDbFailure === "fail_open") {
      return null;
    }
    return buildFailClosed503Response(effectiveUrl, effectiveRequestId, binding.failureKind, routeInfo.category);
  }

  const db = binding.db;
  const hasCfIpHeader = Boolean(request?.headers?.has("CF-Connecting-IP"));
  if (!hasCfIpHeader) {
    return null;
  }

  const clientIp = getObservedIpStrict(request);
  if (!clientIp) {
    logStructuredEvent("security.edge_invalid_client_ip", {
      level: "warn",
      requestId: effectiveRequestId,
      routeCategory: routeInfo.category,
      path: pathname,
    });
    return buildInvalidIpResponse(effectiveUrl, effectiveRequestId);
  }

  const nowMs = Date.now();
  const policyResult = await loadPolicyWithCache(db, nowMs);
  if (policyResult.status === "unverifiable") {
    logStructuredEvent("security.edge_policy_unverifiable", {
      level: "error",
      requestId: effectiveRequestId,
      routeCategory: routeInfo.category,
      failureKind: policyResult.failureKind,
      path: pathname,
    });
    if (routeInfo.onDbFailure === "fail_open") {
      return null;
    }
    return buildFailClosed503Response(effectiveUrl, effectiveRequestId, policyResult.failureKind, routeInfo.category);
  }

  const policy = policyResult.policy;

  // Luôn ưu tiên allowlist đã xác minh (tránh lockout admin/đối tác)
  if (policyResult.status === "ok" && ipMatchesAny(clientIp, policy?.allowlist_cidrs || [])) {
    return null;
  }

  const blockResult = await loadActiveBlockWithCache(db, clientIp, nowMs);

  if (blockResult.status === SECURITY_BLOCK_STATUS.UNVERIFIABLE) {
    logStructuredEvent("security.edge_block_unverifiable", {
      level: "error",
      requestId: effectiveRequestId,
      routeCategory: routeInfo.category,
      failureKind: blockResult.failureKind,
      reason: blockResult.reason,
      path: pathname,
    });
    if (routeInfo.onDbFailure === "fail_open") {
      return null;
    }
    return buildFailClosed503Response(effectiveUrl, effectiveRequestId, blockResult.failureKind, routeInfo.category);
  }

  if (blockResult.status === SECURITY_BLOCK_STATUS.SCHEMA_MISSING) {
    // Thiếu bảng Migration 0024 -> chạy Degraded Mode, không đánh sập storefront/checkout
    return null;
  }

  if (blockResult.status !== SECURITY_BLOCK_STATUS.BLOCKED || !blockResult.block) {
    return null;
  }

  const blockEntry = blockResult.block;

  // Webhook thanh toán luôn được bảo vệ khỏi auto_risk block (chỉ chặn bằng chữ ký HMAC / manual block nếu chủ ý)
  if (blockEntry.source_type === "auto_risk" && isProtectedPath(lowerPath, policy)) {
    return null;
  }

  return await buildActiveControlResponse({
    request,
    env,
    secDb: db,
    clientIp,
    canonicalUrl: effectiveUrl,
    lowerPath,
    blockEntry,
    requestId: effectiveRequestId,
  });
}

function resolveAbuseRouteCategory(lowerPath) {
  const cleanPath = String(lowerPath || "/").replace(/\/+$/, "") || "/";
  if (
    /^\/api\/v1\/auth\/(?:login|register|forgot-password|reset-password)$/.test(cleanPath) ||
    cleanPath === "/api/v1/account/password"
  ) {
    return "auth";
  }
  if (
    lowerPath.startsWith("/api/v1/orders") ||
    lowerPath.startsWith("/api/v1/cart") ||
    lowerPath.startsWith("/api/v1/seller")
  ) {
    return "checkout";
  }
  if (lowerPath.startsWith("/api/v1/payments") || lowerPath.startsWith("/api/v1/wallet")) {
    return "payment";
  }
  if (lowerPath.startsWith("/api/v1/admin/security") || lowerPath.startsWith("/admin/security")) {
    return "security_center";
  }
  if (lowerPath.startsWith("/api/v1/admin") || lowerPath.startsWith("/admin")) {
    return "admin";
  }
  if (lowerPath.startsWith("/api/v1/security/challenge") || lowerPath.startsWith("/security/challenge")) {
    return "challenge";
  }
  return "public_store";
}

function renderRateLimitedHtml(retryAfterSeconds, requestId) {
  return `<!doctype html><html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>429 Too Many Requests — ZevX Store</title><link rel="stylesheet" href="/assets/css/design-system.css"></head><body class="store-error-body"><main class="error-card"><h1>429 — Tạm giới hạn tốc độ truy cập</h1><p>Bạn đã gửi quá nhiều yêu cầu trong thời gian ngắn. Vui lòng thử lại sau ${retryAfterSeconds} giây.</p><p>Mã truy vết: <code>${requestId}</code></p></main></body></html>`;
}

function renderBlockedHtml(requestId) {
  return `<!doctype html><html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>403 Access Restricted — ZevX Store</title><link rel="stylesheet" href="/assets/css/design-system.css"></head><body class="store-error-body"><main class="error-card"><h1>403 — Truy cập bị hạn chế</h1><p>Yêu cầu từ kết nối hiện tại đang bị chặn bởi hệ thống bảo vệ ZevX Store.</p><p>Mã truy vết: <code>${requestId}</code></p></main></body></html>`;
}

async function buildActiveControlResponse({
  request,
  env,
  secDb,
  clientIp,
  canonicalUrl,
  lowerPath,
  blockEntry,
  requestId,
}) {
  const isApi = lowerPath.startsWith("/api/");
  const actionMode = String(blockEntry.action_mode || "block").toLowerCase();

  // 1. Hard Block: từ chối tuyệt đối, không cho phép vượt bằng challenge
  if (actionMode === "block") {
    if (isApi) {
      return new Response(
        JSON.stringify({
          ok: false,
          success: false,
          error: {
            code: "IP_BLOCKED",
            message: "Truy cập từ địa chỉ IP này đang bị hạn chế vì lý do an ninh.",
            requestId,
          },
        }),
        {
          status: 403,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Security-Control": "block",
          },
        }
      );
    }

    return new Response(renderBlockedHtml(requestId), {
      status: 403,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Security-Control": "block",
      },
    });
  }

  // 2. Rate Limit: kiểm soát tốc độ thật theo cửa sổ D1 (IP + route bucket), hoàn toàn tách biệt Challenge
  if (actionMode === "rate_limit") {
    const reqMethod = String(request?.method || "GET").toUpperCase();
    const cleanLowerPath = lowerPath.replace(/\/+$/, "") || "/";
    if (
      (reqMethod === "GET" || reqMethod === "HEAD") &&
      (cleanLowerPath === "/api/v1/auth/me" || cleanLowerPath === "/api/v1/auth/turnstile-config")
    ) {
      return null;
    }

    const routeCategory = resolveAbuseRouteCategory(lowerPath);
    const rlResult = await RateLimitService.enforceRestrictedIpRateLimit(secDb, {
      ip: clientIp,
      routeCategory,
    });

    if (rlResult.unverifiable) {
      if (isApi) {
        return new Response(
          JSON.stringify({
            ok: false,
            success: false,
            error: {
              code: "SECURITY_ENFORCEMENT_UNAVAILABLE",
              message: "Hệ thống kiểm soát tốc độ D1 tạm thời không sẵn sàng.",
              requestId,
            },
          }),
          {
            status: 503,
            headers: {
              "Content-Type": "application/json; charset=utf-8",
              "Cache-Control": "no-store",
              "Retry-After": "30",
            },
          }
        );
      }
      return new Response(
        "<!doctype html><html lang='vi'><head><meta charset='utf-8'><title>503 Security Unavailable</title></head><body><h1>503 Service Unavailable</h1><p>Hệ thống kiểm soát tốc độ truy cập đang tạm gián đoạn.</p></body></html>",
        {
          status: 503,
          headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Retry-After": "30" },
        }
      );
    }

    if (rlResult.allowed) {
      return null;
    }

    const retryAfterSec = Math.max(1, Number(rlResult.retryAfterSeconds || 60));
    if (isApi) {
      return new Response(
        JSON.stringify({
          ok: false,
          success: false,
          error: {
            code: "RATE_LIMIT_EXCEEDED",
            message: `Bạn đã vượt giới hạn tần suất truy cập (${routeCategory}). Vui lòng thử lại sau ${retryAfterSec} giây.`,
            details: {
              routeBucket: routeCategory,
              dimension: rlResult.violatedDimension,
              limit: rlResult.limit,
              remaining: 0,
              retryAfterSeconds: retryAfterSec,
              resetAt: rlResult.resetAt,
            },
            requestId,
          },
        }),
        {
          status: 429,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Security-Control": "rate_limit",
            ...rlResult.headers,
          },
        }
      );
    }

    return new Response(renderRateLimitedHtml(retryAfterSec, requestId), {
      status: 429,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Security-Control": "rate_limit",
        ...rlResult.headers,
      },
    });
  }

  // 3. Challenge: bắt buộc vượt qua thử thách xác minh thực sự
  const isChallengeFlowPath =
    lowerPath === "/security/challenge" ||
    lowerPath === "/security/challenge/" ||
    lowerPath.startsWith("/api/v1/security/challenge/") ||
    lowerPath === "/api/v1/auth/turnstile-config";

  if (isChallengeFlowPath) {
    return null;
  }

  const clearance = await ChallengeService.verifyAndConsumeClearance(secDb, request, clientIp);
  if (clearance.unverifiable) {
    if (isApi) {
      return new Response(
        JSON.stringify({
          ok: false,
          success: false,
          error: {
            code: "SECURITY_ENFORCEMENT_UNAVAILABLE",
            message: "Không thể xác minh chứng chỉ thử thách an ninh do sự cố cơ sở dữ liệu.",
            requestId,
          },
        }),
        {
          status: 503,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
          },
        }
      );
    }
    return new Response(
      ChallengeService.renderChallengePageHtml({ unavailable: true, returnTo: canonicalUrl.pathname + canonicalUrl.search }),
      {
        status: 503,
        headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
      }
    );
  }

  if (clearance.valid) {
    return null;
  }

  const routeBucket = resolveAbuseRouteCategory(lowerPath);
  const issued = await ChallengeService.issueChallenge(secDb, env, request, { routeBucket });

  if (issued.unavailable) {
    if (isApi) {
      return new Response(
        JSON.stringify({
          ok: false,
          success: false,
          error: {
            code: "CHALLENGE_UNAVAILABLE",
            message: "Yêu cầu xác minh thử thách an ninh nhưng dịch vụ thử thách hiện chưa được cấu hình.",
            details: {
              mode: issued.readiness?.mode || "not_configured",
              reason: issued.reason,
            },
            requestId,
          },
        }),
        {
          status: 503,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Security-Control": "challenge-unavailable",
          },
        }
      );
    }
    return new Response(
      ChallengeService.renderChallengePageHtml({
        unavailable: true,
        readiness: issued.readiness,
        returnTo: canonicalUrl.pathname + canonicalUrl.search,
      }),
      {
        status: 503,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Security-Control": "challenge-unavailable",
        },
      }
    );
  }

  if (!issued.ok) {
    return new Response(
      JSON.stringify({
        ok: false,
        success: false,
        error: {
          code: "SECURITY_ENFORCEMENT_UNAVAILABLE",
          message: "Không thể khởi tạo thử thách an ninh.",
          requestId,
        },
      }),
      {
        status: 503,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        },
      }
    );
  }

  if (isApi) {
    return new Response(
      JSON.stringify({
        ok: false,
        success: false,
        error: {
          code: "CHALLENGE_REQUIRED",
          message: "Yêu cầu hoàn tất thử thách xác minh an ninh (Turnstile) trước khi tiếp tục.",
          details: {
            challengeId: issued.challengeId,
            challengeToken: issued.challengeToken,
            action: issued.action,
            provider: issued.provider,
            siteKey: issued.siteKey,
            expiresAt: issued.expiresAt,
            verifyUrl: issued.verifyUrl,
            challengePageUrl: issued.challengePageUrl,
          },
          requestId,
        },
      }),
      {
        status: 403,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
          "X-ZevX-Challenge-Required": "1",
          "X-ZevX-Challenge-Provider": issued.provider,
          "X-Security-Control": "challenge",
        },
      }
    );
  }

  return new Response(
    ChallengeService.renderChallengePageHtml({
      challenge: issued,
      returnTo: canonicalUrl.pathname + canonicalUrl.search,
      unavailable: false,
    }),
    {
      status: 403,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-ZevX-Challenge-Required": "1",
        "X-ZevX-Challenge-Provider": issued.provider,
        "X-Security-Control": "challenge",
      },
    }
  );
}

/**
 * Tự động chấm điểm đa tín hiệu sau khi ghi một security event nghiêm trọng/bất thường.
 * Áp dụng đầy đủ bảo vệ chống khóa nhầm:
 * - Single probe (`sensitive_path_probe`) KHÔNG BAO GIỜ tự động block.
 * - Yêu cầu vượt ngưỡng tempBlockThreshold + >= 2 nhóm tín hiệu + confidence >= 0.65.
 *
 * @param {Record<string, any>} env
 * @param {Request} request
 * @param {string} eventType
 */
export async function evaluateAutoRiskForRequest(env, request, eventType) {
  const db = getSecurityDb(env);
  if (!db || !request) return { evaluated: false, blocked: false };

  const clientIp = getObservedIpStrict(request);
  if (!clientIp || isPrivateOrReservedIp(clientIp)) {
    return { evaluated: false, blocked: false, reason: "no_public_ip" };
  }

  const ignored = new Set([
    "privileged_authentication_success",
    "security_ip_blocked",
    "security_ip_unblocked",
    "security_policy_updated",
    "security_challenge_passed",
  ]);
  if (ignored.has(eventType)) {
    return { evaluated: false, blocked: false };
  }

  try {
    const policy = await SecurityRepository.getPolicy(db);
    if (Number(policy.auto_block_enabled) !== 1) {
      return { evaluated: true, blocked: false, decision: "Observe" };
    }

    if (ipMatchesAny(clientIp, policy.allowlist_cidrs || [])) {
      return { evaluated: true, blocked: false, decision: "Allowlist Bypass" };
    }

    const existingLookup = await SecurityRepository.findActiveBlockForIp(db, clientIp);
    if (
      existingLookup.status === SECURITY_BLOCK_STATUS.UNVERIFIABLE ||
      existingLookup.status === SECURITY_BLOCK_STATUS.SCHEMA_MISSING
    ) {
      return { evaluated: false, blocked: false, reason: existingLookup.reason };
    }

    const existingBlock =
      existingLookup.status === SECURITY_BLOCK_STATUS.BLOCKED ? existingLookup.block : null;

    if (existingBlock && (existingBlock.source_type === "manual" || existingBlock.action_mode === "block")) {
      return {
        evaluated: true,
        blocked: existingBlock.action_mode === "block",
        alreadyBlocked: true,
        blockId: existingBlock.id,
      };
    }

    const recentEvents = await SecurityRepository.getRecentEventsForIp(db, clientIp, {
      windowMinutes: 180,
      limit: 80,
    });

    const assessment = evaluateIpRisk({
      ip: clientIp,
      events: recentEvents,
      policy,
      activeBlock: null,
    });

    let targetActionMode = null;
    if (assessment.decision === "Temp Block 15m" && assessment.autoBlockEligible) {
      targetActionMode = "block";
    } else if (assessment.decision === "Challenge") {
      const readiness = ChallengeService.getChallengeReadiness(env);
      targetActionMode = readiness.effective ? "challenge" : "rate_limit";
    } else if (assessment.decision === "Rate Limit") {
      targetActionMode = "rate_limit";
    }

    if (!targetActionMode) {
      return { evaluated: true, blocked: false, decision: assessment.decision, assessment };
    }

    const rankOf = (mode) => (mode === "block" ? 3 : mode === "challenge" ? 2 : 1);
    if (existingBlock && rankOf(existingBlock.action_mode) >= rankOf(targetActionMode)) {
      return {
        evaluated: true,
        blocked: existingBlock.action_mode === "block",
        alreadyBlocked: true,
        activeActionMode: existingBlock.action_mode,
        decision: assessment.decision,
        blockId: existingBlock.id,
        assessment,
      };
    }

    // Nâng cấp từ auto_risk thấp hơn (vd: rate_limit -> challenge -> Temp Block)
    if (existingBlock && existingBlock.source_type === "auto_risk") {
      const nowIso = new Date().toISOString();
      await db
        .prepare(
          `UPDATE security_ip_blocks
           SET status = 'revoked',
               revoked_by = 'risk_engine',
               revoked_at = ?,
               revoke_reason = ?,
               updated_at = ?
           WHERE id = ? AND status = 'active' AND source_type = 'auto_risk';`
        )
        .bind(nowIso, `Nâng cấp biện pháp phòng thủ lên ${targetActionMode}`, nowIso, existingBlock.id)
        .run();
    }

    const baseDuration = Math.min(
      Math.max(1, Number(policy.temp_block_duration_minutes || 15)),
      Number(policy.max_auto_block_duration_minutes || 60)
    );
    const durationMinutes =
      targetActionMode === "rate_limit" ? Math.min(10, Math.max(5, baseDuration)) : baseDuration;
    const expiresAt = new Date(Date.now() + durationMinutes * 60_000).toISOString();

    const reasonPrefix =
      targetActionMode === "block"
        ? `Tự động tạm chặn ${durationMinutes}p`
        : targetActionMode === "challenge"
          ? `Tự động yêu cầu Challenge ${durationMinutes}p`
          : `Tự động siết tốc độ ${durationMinutes}p`;

    const createdBlock = await SecurityRepository.insertIpBlock(db, {
      target: clientIp,
      scopeType: "ip",
      actionMode: targetActionMode,
      sourceType: "auto_risk",
      reason: `${reasonPrefix} do tín hiệu bất thường (${assessment.riskScore}/100, ${assessment.distinctCategories} nhóm): ${assessment.topEventTypes
        .slice(0, 3)
        .map((e) => e.eventType)
        .join(", ")}`,
      riskScore: assessment.riskScore,
      confidence: assessment.confidence,
      wafSyncStatus:
        targetActionMode === "block" && CloudflareWafService.getStatus(env).configured
          ? "pending"
          : "not_configured",
      createdBy: "risk_engine",
      expiresAt,
    });

    if (targetActionMode === "block") {
      await ChallengeService.revokeClearancesForIp(db, clientIp, "escalated_to_auto_block");
    }

    invalidateEdgeSecurityCache(db, { target: clientIp, scopeType: "ip" });

    // Chỉ đồng bộ lên Cloudflare Blocking IP List khi thực thi action_mode = 'block'
    if (targetActionMode === "block") {
      await CloudflareWafService.syncBlock(db, env, createdBlock, { triggeredBy: "risk_engine" });
    }

    return {
      evaluated: true,
      blocked: targetActionMode === "block",
      actionMode: targetActionMode,
      decision: assessment.decision,
      block: createdBlock,
      assessment,
    };
  } catch {
    return { evaluated: false, blocked: false };
  }
}

/**
 * Chạy trong cron định kỳ để thu hồi các block tạm hết hạn và đồng bộ gỡ khỏi Cloudflare IP List.
 */
export async function reconcileExpiredIpBlocks(env) {
  const db = getSecurityDb(env);
  if (!db) return { skipped: true };
  try {
    const res = await CloudflareWafService.reconcileAll(db, env, "scheduled_cron");
    if (res.expiredCount > 0) invalidateEdgeSecurityCache(db, { invalidateAll: true });
    return res;
  } catch {
    return { skipped: true, reason: "reconcile_error" };
  }
}

/**
 * Thu hồi các lệnh hạn chế tự động tạm thời (`rate_limit` / `challenge` từ `auto_risk`)
 * khi tài khoản quản trị đăng nhập thành công, tránh tự khóa nhầm admin khi làm việc.
 * Tuyệt đối không gỡ block thủ công (`manual`) hay hard `block`.
 *
 * @param {Record<string, any>} env
 * @param {Request} request
 */
export async function clearAutoRiskRestrictionsOnPrivilegedLogin(env, request) {
  const db = getSecurityDb(env);
  if (!db || !request) return { cleared: 0 };

  const clientIp = getObservedIpStrict(request);
  if (!clientIp) return { cleared: 0 };

  try {
    const nowIso = new Date().toISOString();
    const result = await db
      .prepare(
        `UPDATE security_ip_blocks
         SET status = 'revoked',
             revoked_by = 'privileged_login_recovery',
             revoked_at = ?,
             revoke_reason = 'Tự động gỡ hạn chế tốc độ/challenge sau khi quản trị viên đăng nhập thành công.',
             updated_at = ?
         WHERE target = ?
           AND scope_type = 'ip'
           AND status = 'active'
           AND source_type = 'auto_risk'
           AND action_mode IN ('rate_limit', 'challenge');`
      )
      .bind(nowIso, nowIso, clientIp)
      .run();

    const cleared = Number(result?.meta?.changes || 0);
    if (cleared > 0) {
      invalidateEdgeSecurityCache(db, { target: clientIp, scopeType: "ip" });
    }
    return { cleared };
  } catch {
    return { cleared: 0 };
  }
}
