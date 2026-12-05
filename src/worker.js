import { safeError, logStructuredEvent } from "./lib/logger.js";
/**
 * Worker trung tâm của Phước Nguyễn Store — V5 Ultimate Hardened Runtime.
 *
 * Nhiệm vụ kiến trúc:
 * - Cổng vào điều phối toàn bộ HTTP request (Worker-first routing).
 * - Gắn mã định danh truy vết (X-Request-Id / X-Correlation-Id) xuyên suốt mọi phản hồi và log lỗi.
 * - Duy trì nguyên vẹn API /api/health và Database Health Gate từ Phase 01, bổ sung /api/v1/health/schema.
 * - Bảo vệ các tuyến HTML Admin cấp Worker (case-insensitive): Chặn 302 tới /admin/login nếu chưa đăng nhập; trả 403 nếu role != admin/super_admin.
 * - Kiểm tra kết nối Cloudflare D1 trước khi trả về bất kỳ trang HTML nào (503 Maintenance Page nếu D1 gián đoạn).
 * - Phục vụ tài nguyên tĩnh qua binding ASSETS mà không cần query D1.
 * - Bổ sung HTTP Security Headers và Cache-Control chuẩn cho mọi response.
 * - Xử lý lỗi thống nhất, tuyệt đối không để lộ stack trace, SQL query hay bí mật nội bộ.
 */

import {
  checkDatabaseHealth,
  checkDatabaseSchemaHealth,
  renderDatabaseUnavailableHtml,
} from "./lib/database-health.js";
import {
  jsonResponse,
  htmlResponse,
  isHtmlRequest,
} from "./lib/http.js";
import { addSecurityHeaders } from "./lib/security-headers.js";
import {
  inspectRequest,
  logAuthorizationFailure,
  purgeOldSecurityEvents,
  canonicalizePathname,
  writeSecurityEvent,
} from "./lib/security-defense.js";
import {
  enforceActiveIpControls,
  reconcileExpiredIpBlocks,
} from "./services/security/edge-enforcement.service.js";
import { apiSuccess, apiError } from "./lib/response.js";
import { AppError, ForbiddenError } from "./lib/errors.js";
import { checkRateLimit, getClientIp } from "./lib/rate-limit.js";
import { verifyCsrf } from "./middleware/csrf.js";
import { authenticate } from "./middleware/auth.js";
import { OrderExpiryService } from "./services/order-expiry.service.js";
import { FulfillmentQueueService } from "./services/fulfillment-queue.service.js";

// Import API Routers
import { handleAuthApi } from "./api/auth.js";
import { handleProductsApi } from "./api/products.js";
import { handleCategoriesApi } from "./api/categories.js";
import { handleOrdersApi } from "./api/orders.js";
import { handleCartApi } from "./api/cart.js";
import { handleAccountApi } from "./api/account.js";
import { handleAdminApi } from "./api/admin/index.js";
import { handlePaymentsApi } from "./api/payments.js";
import { handleWebhooksApi } from "./api/webhooks/index.js";
import { handleServicesApi } from "./api/services.js";
import { handleWalletApi } from "./api/wallet.js";
import { handleAnnouncementsApi } from "./api/announcements.js";
import { handleSellerApi } from "./api/seller.js";
import { handleSitemapRequest, handleRobotsRequest } from "./api/sitemap.js";
import { handleSecurityChallengeApi } from "./api/security-challenge.js";
import { handleStorefrontConfigApi, handleStorefrontBrandCssApi } from "./api/storefront-config.js";
import { ChallengeService } from "./services/security/challenge.service.js";
import { pruneExpiredRateLimits } from "./services/security/rate-limit.service.js";

function resolveCorrelationId(request) {
  const incoming =
    request.headers.get("X-Correlation-Id") ||
    request.headers.get("X-Request-Id") ||
    request.headers.get("CF-Ray") ||
    "";
  const trimmed = incoming.trim();
  if (/^[a-zA-Z0-9._:-]{6,64}$/.test(trimmed)) {
    return trimmed;
  }
  return crypto.randomUUID();
}

function attachCorrelationHeaders(response, requestId) {
  if (!response || !requestId) return response;
  try {
    response.headers.set("X-Request-Id", requestId);
    response.headers.set("X-Correlation-Id", requestId);
    return response;
  } catch {
    const headers = new Headers(response.headers);
    headers.set("X-Request-Id", requestId);
    headers.set("X-Correlation-Id", requestId);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
}

function finalizeResponse(response, request, env, requestId) {
  const secured = addSecurityHeaders(response, request, env);
  return attachCorrelationHeaders(secured, requestId);
}

async function dispatchV1Api(request, env, url, ctx = null) {
  const pathname = url.pathname;

  // Same-origin dynamic brand stylesheet served under the strict CSP policy.
  if (pathname === "/api/v1/storefront/brand.css") {
    return await handleStorefrontBrandCssApi(request, env);
  }

  // Public brand configuration: exposes only safe storefront identity fields.
  if (pathname === "/api/v1/storefront/config" || pathname === "/api/v1/storefront/config/") {
    return await handleStorefrontConfigApi(request, env);
  }

  // Schema Readiness Endpoint: GET /api/v1/health/schema
  if (pathname === "/api/v1/health/schema" || pathname === "/api/v1/health/schema/") {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không được hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
    }
    await checkRateLimit(env.DB, {
      key: getClientIp(request, env),
      action: "schema_health",
      maxRequests: 30,
      windowSeconds: 60,
    });
    const schemaHealth = await checkDatabaseSchemaHealth(env);
    if (!schemaHealth.ok) {
      let isAdminCaller = false;
      try {
        const authRes = await authenticate(request, env, { strictAccountStatus: true });
        isAdminCaller = Boolean(
          authRes?.user && (authRes.user.role === "admin" || authRes.user.role === "super_admin")
        );
      } catch {
        isAdminCaller = false;
      }

      const details = isAdminCaller
        ? {
            ready: false,
            state: schemaHealth.state,
            missingTables: schemaHealth.missingTables,
            missingColumns: schemaHealth.missingColumns,
            missingIndexes: schemaHealth.missingIndexes,
            missingTriggers: schemaHealth.missingTriggers,
            missingMigrations: schemaHealth.missingMigrations,
            migrationCommand: schemaHealth.migrationCommand,
          }
        : {
            ready: false,
            state: schemaHealth.state,
          };

      return apiError(
        "SCHEMA_NOT_READY",
        "Cấu trúc cơ sở dữ liệu chưa sẵn sàng hoặc đang trong quá trình nâng cấp.",
        503,
        details,
        {},
        request
      );
    }
    return apiSuccess(
      {
        ready: true,
        state: "ready",
        tablesVerified: schemaHealth.tablesCount,
        indexesVerified: schemaHealth.indexesCount,
        triggersVerified: schemaHealth.triggersCount,
        timestamp: new Date().toISOString(),
      },
      "Schema cơ sở dữ liệu sẵn sàng.",
      200,
      {},
      request
    );
  }

  if (pathname.startsWith("/api/v1/admin")) {
    return await handleAdminApi(request, env, url, ctx);
  }
  if (pathname.startsWith("/api/v1/payments")) {
    return await handlePaymentsApi(request, env, url);
  }
  if (pathname.startsWith("/api/v1/auth")) {
    return await handleAuthApi(request, env, url, ctx);
  }
  if (pathname.startsWith("/api/v1/products")) {
    return await handleProductsApi(request, env, url);
  }
  if (pathname.startsWith("/api/v1/categories")) {
    return await handleCategoriesApi(request, env, url);
  }
  if (pathname.startsWith("/api/v1/services")) {
    return await handleServicesApi(request, env, url);
  }
  if (pathname.startsWith("/api/v1/orders")) {
    return await handleOrdersApi(request, env, url, ctx);
  }
  if (pathname.startsWith("/api/v1/cart")) {
    return await handleCartApi(request, env, url);
  }
  if (pathname.startsWith("/api/v1/account")) {
    return await handleAccountApi(request, env, url);
  }
  if (pathname.startsWith("/api/v1/wallet")) {
    return await handleWalletApi(request, env, url);
  }
  if (pathname.startsWith("/api/v1/announcements")) {
    return await handleAnnouncementsApi(request, env, url);
  }
  if (pathname.startsWith("/api/v1/seller")) {
    // Cổng bán sỉ Seller: tự xác thực + phân quyền + rate limit bên trong handleSellerApi.
    return await handleSellerApi(request, env, url);
  }
  if (pathname.startsWith("/api/v1/security/challenge")) {
    return await handleSecurityChallengeApi(request, env, url, ctx);
  }

  return apiError("API_NOT_FOUND", "Endpoint API v1 không tồn tại.", 404, null, {}, request);
}

/**
 * Xử lý các request tới router /api/*
 */
async function handleApi(request, env, url, requestId, ctx) {
  const pathname = url.pathname;

  // Chống tấn công cạn kiệt tài nguyên (Payload DoS): Từ chối request body vượt quá 1MB
  const contentLength = parseInt(request.headers.get("Content-Length") || "0", 10);
  if (contentLength > 1048576) {
    return apiError(
      "PAYLOAD_TOO_LARGE",
      "Kích thước dữ liệu gửi lên vượt quá giới hạn cho phép (tối đa 1MB).",
      413,
      null,
      {},
      request,
    );
  }

  // 1. Endpoint giữ nguyên từ Phase 01: /api/health
  if (pathname === "/api/health" || pathname === "/api/health/") {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return jsonResponse(
        {
          success: false,
          service: "phuoc-nguyen-store",
          error: {
            code: "METHOD_NOT_ALLOWED",
            message: "Phương thức HTTP không được hỗ trợ trên endpoint này.",
          },
        },
        405,
        { Allow: "GET, HEAD" },
        request,
      );
    }

    const health = await checkDatabaseHealth(env);

    if (!health.ok) {
      return jsonResponse(
        {
          success: false,
          service: "phuoc-nguyen-store",
          database: "disconnected",
          state: health.state,
          error: {
            code: "DATABASE_UNAVAILABLE",
            message: "Cơ sở dữ liệu tạm thời không thể truy cập.",
          },
        },
        503,
        {},
        request,
      );
    }

    return jsonResponse(
      {
        success: true,
        service: "phuoc-nguyen-store",
        database: "connected",
        phase: "08",
        timestamp: new Date().toISOString(),
      },
      200,
      {},
      request,
    );
  }

  // 2. Tuyến Webhooks: Nhận thông báo giao dịch từ Payment Providers (SePay, PayOS, MoMo)
  if (pathname.startsWith("/api/webhooks/") || pathname.startsWith("/api/v1/webhooks/")) {
    return await handleWebhooksApi(request, env, url, ctx);
  }

  // 3. Định tuyến API Version 1: /api/v1/*
  if (pathname.startsWith("/api/v1/")) {
    try {
      // Bảo vệ CSRF cho các yêu cầu thay đổi dữ liệu có cookie
      verifyCsrf(request, env);

      const apiRes = await dispatchV1Api(request, env, url, ctx);
      if (
        apiRes.status === 403 ||
        (apiRes.status === 401 &&
          (pathname.startsWith("/api/v1/admin") || pathname.startsWith("/api/v1/seller")) &&
          !/\bzevx_session=/.test(request.headers.get("Cookie") || "") &&
          !/^Bearer\s+/i.test((request.headers.get("Authorization") || "").trim()))
      ) {
        const scope = pathname.startsWith("/api/v1/admin")
          ? "admin_api"
          : pathname.startsWith("/api/v1/seller")
            ? "seller_api"
            : "api_authz";
        await logAuthorizationFailure(request, env, ctx, scope, {
          status: apiRes.status,
          requestId,
        });
      } else if (apiRes.status === 429) {
        await writeSecurityEvent(env, ctx, request, {
          eventType: "rate_limit_exceeded",
          severity: "medium",
          details: { scope: pathname.split("/").slice(0, 5).join("/"), requestId },
        });
      }
      return apiRes;
    } catch (err) {
      if (err instanceof AppError) {
        if (err.code === "CSRF_ERROR" || String(err.message || "").toLowerCase().includes("csrf")) {
          await writeSecurityEvent(env, ctx, request, {
            eventType: "csrf_validation_failed",
            severity: "high",
            details: { code: err.code, requestId },
          });
        } else if (
          err instanceof ForbiddenError ||
          err.status === 403 ||
          (err.status === 401 &&
            (pathname.startsWith("/api/v1/admin") || pathname.startsWith("/api/v1/seller")) &&
            !/\bzevx_session=/.test(request.headers.get("Cookie") || "") &&
            !/^Bearer\s+/i.test((request.headers.get("Authorization") || "").trim()))
        ) {
          const scope = pathname.startsWith("/api/v1/admin")
            ? "admin_api"
            : pathname.startsWith("/api/v1/seller")
              ? "seller_api"
              : "api_forbidden";
          await logAuthorizationFailure(request, env, ctx, scope, {
            code: err.code,
            status: err.status,
            requestId,
          });
        } else if (err.status === 429) {
          await writeSecurityEvent(env, ctx, request, {
            eventType: "rate_limit_exceeded",
            severity: "medium",
            details: { code: err.code, requestId },
          });
        }
        if (err.status >= 500) {
          logStructuredEvent("error", "Phước Nguyễn Store API", "Operational API failure", {
            requestId,
            method: request.method,
            path: pathname,
            code: err.code,
            status: err.status,
          });
        }
        const extraHeaders = {};
        if (err.status === 429) {
          const retryAfter = Number.isFinite(Number(err.retryAfterSeconds))
            ? Math.max(1, Math.ceil(Number(err.retryAfterSeconds)))
            : Number.isFinite(Number(err.details?.retryAfterSeconds))
              ? Math.max(1, Math.ceil(Number(err.details.retryAfterSeconds)))
              : 60;
          extraHeaders["Retry-After"] = String(retryAfter);
          if (err.rateLimit) {
            if (Number.isFinite(Number(err.rateLimit.limit))) {
              extraHeaders["X-RateLimit-Limit"] = String(err.rateLimit.limit);
            }
            if (Number.isFinite(Number(err.rateLimit.remaining))) {
              extraHeaders["X-RateLimit-Remaining"] = String(Math.max(0, Number(err.rateLimit.remaining)));
            }
            if (Number.isFinite(Number(err.rateLimit.resetEpoch))) {
              extraHeaders["X-RateLimit-Reset"] = String(err.rateLimit.resetEpoch);
            }
          }
        }
        return apiError(err.code, err.message, err.status, err.details, extraHeaders, request);
      }

      safeError("Phước Nguyễn Store", `[req:${requestId}] API Exception:`, err?.message || err);
      return apiError("INTERNAL_SERVER_ERROR", "Đã xảy ra sự cố trong quá trình xử lý.", 500, null, {}, request);
    }
  }

  return apiError("API_NOT_FOUND", "Endpoint API không tồn tại.", 404, null, {}, request);
}

export default {
  /**
   * Cron handler:
   * - Mỗi 5 phút (every-5-minutes cron): tự động hủy các đơn pending quá hạn thanh toán để giải phóng tồn kho/license keys.
   * - Hàng ngày lúc 03:17 UTC (17 3 * * *): dọn log security_events quá hạn retention (7 ngày).
   */
  async scheduled(controller, env, ctx) {
    const cronExpr = controller?.cron || "";
    ctx.waitUntil(
      (async () => {
        if (!cronExpr || cronExpr === "*/5 * * * *") {
          try {
            const result = await OrderExpiryService.expireStaleOrders(env.DB, { olderThanMinutes: 60, limit: 100 });
            if (result.expiredCount > 0) {
              logStructuredEvent("info", "Phước Nguyễn Store Cron", {
                message: "Expired stale pending orders",
                expiredCount: result.expiredCount,
                orderCodes: result.expiredOrderCodes,
              });
            }
          } catch (err) {
            safeError("Phước Nguyễn Store Cron", "Order expiry sweep failed:", err?.message || err);
          }

          try {
            const fulfillmentSweep = await FulfillmentQueueService.reconcileAndProcessDueJobs(env.DB, {
              env,
              limit: 25,
              reconcileLimit: 25,
              maxRuntimeMs: 12000,
              owner: "cron_scheduled",
            });
            if (
              (fulfillmentSweep.reconcile?.repairedOrdersCount || 0) > 0 ||
              (fulfillmentSweep.process?.claimedCount || 0) > 0
            ) {
              logStructuredEvent("info", "ZevX Fulfillment Cron", {
                message: "Processed durable fulfillment queue",
                repairedOrdersCount: fulfillmentSweep.reconcile?.repairedOrdersCount || 0,
                claimedCount: fulfillmentSweep.process?.claimedCount || 0,
                completedCount: fulfillmentSweep.process?.completedCount || 0,
                retriedCount: fulfillmentSweep.process?.retriedCount || 0,
                deadLetteredCount: fulfillmentSweep.process?.deadLetteredCount || 0,
              });
            }
          } catch (err) {
            safeError("ZevX Fulfillment Cron", "Fulfillment sweep failed:", err?.message || err);
          }

          try {
            const wafSync = await reconcileExpiredIpBlocks(env);
            if (!wafSync?.skipped && wafSync?.expiredCount > 0) {
              logStructuredEvent("info", "Phước Nguyễn Store Security Cron", {
                message: "Reconciled expired IP blocks",
                expiredCount: wafSync.expiredCount,
                expiredRemoved: wafSync.expiredRemoved,
              });
            }
          } catch (err) {
            safeError("Phước Nguyễn Store Security Cron", "IP block reconcile failed:", err?.message || err);
          }

          try {
            await pruneExpiredRateLimits(env.DB, { limit: 500 });
            const secDb = env?.SECURITY_DB && typeof env.SECURITY_DB.prepare === "function" ? env.SECURITY_DB : env.DB;
            await ChallengeService.purgeExpiredChallengeArtifacts(secDb, { limit: 500 });
          } catch (err) {
            safeError("Phước Nguyễn Store Security Cron", "Abuse control cleanup failed:", err?.message || err);
          }
        }

        if (!cronExpr || cronExpr === "17 3 * * *") {
          try {
            const cleanup = await purgeOldSecurityEvents(env, 7);
            if (!cleanup.skipped && cleanup.changes > 0) {
              logStructuredEvent("info", "Phước Nguyễn Store Security Retention", {
                message: "Purged expired security events",
                deletedCount: cleanup.changes,
                cutoff: cleanup.cutoff,
              });
            }
          } catch (err) {
            safeError("Phước Nguyễn Store Security Retention", "Security log cleanup failed:", err?.message || err);
          }
        }
      })(),
    );
  },

  /**
   * Main fetch handler của Cloudflare Worker.
   */
  async fetch(request, env, ctx) {
    const requestId = resolveCorrelationId(request);

    try {
      // 0. Lớp kiểm tra phòng thủ biên (TRACE/CONNECT 405, traversal/sensitive probes 404, auth route limiter)
      const edgeBlocked = await inspectRequest(request, env, ctx);
      if (edgeBlocked) {
        return finalizeResponse(edgeBlocked, request, env, requestId);
      }

      const url = new URL(request.url);
      const canonicalPathname = canonicalizePathname(url.pathname);
      const canonicalUrl = new URL(request.url);
      canonicalUrl.pathname = canonicalPathname;
      const lowerPathname = canonicalPathname.toLowerCase();

      const ipEnforced = await enforceActiveIpControls(request, env, canonicalUrl, requestId);
      if (ipEnforced) {
        return finalizeResponse(ipEnforced, request, env, requestId);
      }

      // 1. Tuyến API: Luôn xử lý bởi Worker trước
      if (canonicalPathname === "/api" || canonicalPathname.startsWith("/api/")) {
        const res = await handleApi(request, env, canonicalUrl, requestId, ctx);
        return finalizeResponse(res, request, env, requestId);
      }

      // 2. Runtime robots.txt: sitemap origin follows this shop's configured HTTPS domain.
      if (lowerPathname === "/robots.txt") {
        const res = await handleRobotsRequest(request, env);
        return finalizeResponse(res, request, env, requestId);
      }

      // 3. Tuyến XML Sitemap: Tự động tổng hợp động từ D1 Database
      if (lowerPathname === "/sitemap.xml") {
        const res = await handleSitemapRequest(request, env);
        return finalizeResponse(res, request, env, requestId);
      }

      // 2b. Chặn tài nguyên preview nội bộ ở môi trường Production và hạn chế manifest ảnh cho Admin
      if (String(env?.APP_ENV || "").trim().toLowerCase() === "production") {
        if (
          lowerPathname === "/design-preview" ||
          lowerPathname === "/design-preview/" ||
          lowerPathname === "/design-preview.html" ||
          lowerPathname === "/assets/js/design-preview.js"
        ) {
          return finalizeResponse(htmlResponse("Not Found", 404, {}, request), request, env, requestId);
        }
        if (lowerPathname === "/assets/images/manifest.json") {
          let isAdmin = false;
          try {
            const authRes = await authenticate(request, env, { strictAccountStatus: true });
            isAdmin = Boolean(
              authRes?.user && (authRes.user.role === "admin" || authRes.user.role === "super_admin")
            );
          } catch {
            isAdmin = false;
          }
          if (!isAdmin) {
            return finalizeResponse(
              apiError("NOT_FOUND", "Không tìm thấy tài nguyên.", 404, null, {}, request),
              request,
              env,
              requestId
            );
          }
        }
      }

      // 3. Phục vụ tài nguyên tĩnh của Admin/Seller (/admin/assets/*, /seller/assets/*) mà không bị chặn phân quyền
      if (
        (request.method === "GET" || request.method === "HEAD") &&
        (lowerPathname.startsWith("/admin/assets/") || lowerPathname.startsWith("/seller/assets/"))
      ) {
        if (!env.ASSETS || typeof env.ASSETS.fetch !== "function") {
          return finalizeResponse(
            htmlResponse("Asset binding is not configured", 500, {}, request),
            request,
            env,
            requestId
          );
        }
        const assetRequest =
          canonicalPathname !== url.pathname
            ? new Request(canonicalUrl.toString(), { method: request.method, headers: request.headers })
            : request;
        const assetRes = await env.ASSETS.fetch(assetRequest);
        return finalizeResponse(assetRes, request, env, requestId);
      }

      // 4. Tuyến HTML Document: BẮT BUỘC kiểm tra D1 trước khi cho phép hiển thị
      if (isHtmlRequest(request, canonicalUrl)) {
        const dbHealth = await checkDatabaseHealth(env);

        if (!dbHealth.ok) {
          const maintenanceHtml = renderDatabaseUnavailableHtml(dbHealth.state);
          return finalizeResponse(htmlResponse(maintenanceHtml, 503, {}, request), request, env, requestId);
        }

        if (lowerPathname === "/security/challenge" || lowerPathname === "/security/challenge/") {
          const secDb =
            env?.SECURITY_DB && typeof env.SECURITY_DB.prepare === "function" ? env.SECURITY_DB : env.DB;
          const returnTo = canonicalUrl.searchParams.get("redirect") || "/";
          const issued = await ChallengeService.issueChallenge(secDb, env, request, {
            routeBucket: "browser_page",
          });
          if (issued.unavailable || !issued.ok) {
            return finalizeResponse(
              htmlResponse(
                ChallengeService.renderChallengePageHtml({
                  unavailable: true,
                  readiness: issued.readiness || null,
                  returnTo,
                }),
                503,
                { "Cache-Control": "no-store" },
                request
              ),
              request,
              env,
              requestId
            );
          }
          return finalizeResponse(
            htmlResponse(
              ChallengeService.renderChallengePageHtml({
                challenge: issued,
                returnTo,
                unavailable: false,
              }),
              200,
              { "Cache-Control": "no-store" },
              request
            ),
            request,
            env,
            requestId
          );
        }

        // 5a. Bảo vệ phân quyền các trang Seller HTML (Case-insensitive + canonicalized)
        if (lowerPathname.startsWith("/seller/") || lowerPathname === "/seller") {
          let user = null;
          try {
            const authRes = await authenticate(request, env, { strictAccountStatus: true });
            user = authRes.user;
          } catch (authErr) {
            if (authErr instanceof ForbiddenError) {
              await logAuthorizationFailure(request, env, ctx, "seller_html", {
                code: authErr.code,
                requestId,
              });
              return finalizeResponse(
                htmlResponse(
                  "<!doctype html><html lang='vi'><head><meta charset='utf-8'><title>403 Forbidden — Phước Nguyễn Store Seller</title><link rel='stylesheet' href='/assets/css/design-system.css'></head><body class='store-error-body'><h1>403 Forbidden</h1><p>Tài khoản của bạn đã bị khóa hoặc không có quyền truy cập Kênh Bán Sỉ.</p><p><a href='/'>Về trang chủ cửa hàng</a></p></body></html>",
                  403,
                  {},
                  request
                ),
                request,
                env,
                requestId
              );
            }
            throw authErr;
          }

          if (!user) {
            const redirectParam = encodeURIComponent(canonicalUrl.pathname + canonicalUrl.search);
            return finalizeResponse(
              Response.redirect(`${url.origin}/login.html?redirect=${redirectParam}`, 302),
              request,
              env,
              requestId
            );
          }

          if (user.role !== "seller" && user.role !== "admin" && user.role !== "super_admin") {
            await logAuthorizationFailure(request, env, ctx, "seller_html", {
              userId: user.id,
              role: user.role,
              requestId,
            });
            return finalizeResponse(
              htmlResponse(
                "<!doctype html><html lang='vi'><head><meta charset='utf-8'><title>403 Forbidden — Phước Nguyễn Store Seller</title><link rel='stylesheet' href='/assets/css/design-system.css'></head><body class='store-error-body'><h1>403 Forbidden</h1><p>Bạn không có quyền truy cập Kênh Bán Sỉ.</p><p><a href='/'>Về trang chủ cửa hàng</a></p></body></html>",
                403,
                {},
                request
              ),
              request,
              env,
              requestId
            );
          }
        }

        // 5. Bảo vệ phân quyền các trang Admin HTML (Case-insensitive + canonicalized)
        if (lowerPathname.startsWith("/admin/") || lowerPathname === "/admin") {
          const isAdminLogin =
            lowerPathname === "/admin/login.html" ||
            lowerPathname === "/admin/login" ||
            lowerPathname === "/admin/login/";

          if (!isAdminLogin) {
            let user = null;
            try {
              const authRes = await authenticate(request, env, { strictAccountStatus: true });
              user = authRes.user;
            } catch (authErr) {
              if (authErr instanceof ForbiddenError) {
                await logAuthorizationFailure(request, env, ctx, "admin_html", {
                  code: authErr.code,
                  requestId,
                });
                return finalizeResponse(
                  htmlResponse(
                    "<!doctype html><html lang='vi'><head><meta charset='utf-8'><title>403 Forbidden — Phước Nguyễn Store Admin</title><link rel='stylesheet' href='/assets/css/design-system.css'></head><body class='store-error-body'><h1>403 Forbidden</h1><p>Tài khoản của bạn đã bị khóa hoặc không có quyền truy cập khu vực quản trị.</p><p><a href='/'>Về trang chủ cửa hàng</a></p></body></html>",
                    403,
                    {},
                    request
                  ),
                  request,
                  env,
                  requestId
                );
              }
              throw authErr;
            }

            if (!user) {
              const redirectParam = encodeURIComponent(canonicalUrl.pathname + canonicalUrl.search);
              return finalizeResponse(
                Response.redirect(`${url.origin}/admin/login?redirect=${redirectParam}`, 302),
                request,
                env,
                requestId
              );
            }
            if (user.role !== "admin" && user.role !== "super_admin") {
              await logAuthorizationFailure(request, env, ctx, "admin_html", {
                userId: user.id,
                role: user.role,
                requestId,
              });
              return finalizeResponse(
                htmlResponse(
                  "<!doctype html><html lang='vi'><head><meta charset='utf-8'><title>403 Forbidden — Phước Nguyễn Store Admin</title><link rel='stylesheet' href='/assets/css/design-system.css'></head><body class='store-error-body'><h1>403 Forbidden</h1><p>Bạn không có quyền truy cập khu vực quản trị.</p><p><a href='/'>Về trang chủ cửa hàng</a></p></body></html>",
                  403,
                  {},
                  request
                ),
                request,
                env,
                requestId
              );
            }
          }
        }
      }

      // 6. Phục vụ Static Assets thông qua binding ASSETS
      if (!env.ASSETS || typeof env.ASSETS.fetch !== "function") {
        return finalizeResponse(
          htmlResponse(
            "<!doctype html><html><head><title>Asset Binding Error</title></head><body><h1>Asset binding is not configured</h1></body></html>",
            500,
            {},
            request,
          ),
          request,
          env,
          requestId
        );
      }

      const assetRequest =
        canonicalPathname !== url.pathname && (request.method === "GET" || request.method === "HEAD")
          ? new Request(canonicalUrl.toString(), { method: request.method, headers: request.headers })
          : request;
      let assetResponse = await env.ASSETS.fetch(assetRequest);

      if (assetResponse.status === 404 && !canonicalPathname.includes(".")) {
        const htmlReq = new Request(new URL(`${canonicalPathname}.html`, request.url), assetRequest);
        const htmlRes = await env.ASSETS.fetch(htmlReq);
        if (htmlRes.ok) {
          assetResponse = htmlRes;
        } else {
          const indexPath = canonicalPathname.endsWith("/")
            ? `${canonicalPathname}index.html`
            : `${canonicalPathname}/index.html`;
          const indexReq = new Request(new URL(indexPath, request.url), assetRequest);
          const indexRes = await env.ASSETS.fetch(indexReq);
          if (indexRes.ok) {
            assetResponse = indexRes;
          }
        }
      }

      if (assetResponse.status === 301 || assetResponse.status === 308 || assetResponse.status === 302 || assetResponse.status === 307) {
        const location = assetResponse.headers.get("Location");
        if (location) {
          const locUrl = new URL(location, request.url);
          if (locUrl.pathname === canonicalPathname) {
            if (!canonicalPathname.endsWith(".html")) {
              const fileReq = new Request(new URL(`${canonicalPathname}.html`, request.url), assetRequest);
              const fileRes = await env.ASSETS.fetch(fileReq);
              if (fileRes.ok) {
                assetResponse = fileRes;
              }
            }
          }
        }
      }

      return finalizeResponse(assetResponse, request, env, requestId);
    } catch (error) {
      safeError("Phước Nguyễn Store", `[req:${requestId}] Unhandled request error:`, error?.message || "Internal error");

      let pathname = "/";
      try {
        pathname = canonicalizePathname(new URL(request.url).pathname);
      } catch {
        pathname = "/";
      }
      if (pathname.startsWith("/api/")) {
        return finalizeResponse(
          apiError("INTERNAL_SERVER_ERROR", "Đã xảy ra lỗi máy chủ nội bộ. Vui lòng thử lại sau.", 500, null, {}, request),
          request,
          env,
          requestId
        );
      }

      return finalizeResponse(
        htmlResponse(
          "<!doctype html><html lang='vi'><head><meta charset='utf-8'><title>Lỗi hệ thống — Phước Nguyễn Store</title><link rel='stylesheet' href='/assets/css/design-system.css'></head><body class='store-error-body'><h1>Hệ thống gặp sự cố</h1><p>Vui lòng thử lại sau.</p></body></html>",
          500,
          {},
          request,
        ),
        request,
        env,
        requestId
      );
    }
  },
};
