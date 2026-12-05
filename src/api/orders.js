/**
 * API Router cho Tuyến Đơn Hàng /api/v1/orders/*
 */

import { OrderService } from "../services/order.service.js";
import { FFBlindBoxEngineService } from "../services/ff-blindbox-engine.service.js";
import { FulfillmentQueueService } from "../services/fulfillment-queue.service.js";
import { authenticate } from "../middleware/auth.js";
import { checkRateLimit, getClientIp } from "../lib/rate-limit.js";
import { RateLimitService } from "../services/security/rate-limit.service.js";
import { apiSuccess, apiError } from "../lib/response.js";
import { parseJsonBody } from "../lib/http.js";
import { UnauthorizedError } from "../lib/errors.js";
import { writeSecurityEvent } from "../lib/security-defense.js";

/**
 * Điều phối các request đơn hàng:
 * - POST /api/v1/orders (Tạo đơn hàng nền tảng, hỗ trợ Idempotency-Key)
 * - GET  /api/v1/orders/:code (Tra cứu đơn hàng, hỗ trợ ?token=... hoặc X-Order-Token)
 */
export async function handleOrdersApi(request, env, url, ctx = null) {
  const pathname = url.pathname.replace(/\/$/, "");
  const method = request.method;
  const clientIp = getClientIp(request, env);

  // 1. POST /api/v1/orders
  if (pathname === "/api/v1/orders") {
    if (method !== "POST") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không được hỗ trợ.", 405, null, { Allow: "POST" }, request);
    }

    await checkRateLimit(env.DB, {
      key: clientIp,
      action: "create_order",
      maxRequests: 20,
      windowSeconds: 60,
    });

    const { user } = await authenticate(request, env, { strictAccountStatus: true });
    if (!user) {
      throw new UnauthorizedError("Vui lòng đăng nhập để mua hàng.");
    }
    await RateLimitService.enforceEndpointQuota(env.DB, {
      userId: user.id,
      action: "create_order_account",
      routeBucket: "checkout",
      maxRequests: 20,
      windowSeconds: 60,
      failClosed: true,
    });
    const body = await parseJsonBody(request);

    const idempotencyKey = request.headers.get("Idempotency-Key") || body.idempotencyKey || null;

    // Bảo mật chống IDOR / Spoofing: Chỉ gắn userId khi đã xác thực phiên hợp lệ trên server
    const inputData = {
      ...body,
      userId: user.id,
      sessionIdentifier: null,
      idempotencyKey,
    };

    const result = await OrderService.createOrder(env.DB, inputData);
    return apiSuccess(result, "Đơn hàng đã được khởi tạo thành công.", 201, {}, request);
  }

  // 1b. GET /api/v1/orders/:code/ff-reveal
  const ffRevealMatch = url.pathname.match(/^\/api\/v1\/orders\/([^/]+)\/ff-reveal$/);
  if (ffRevealMatch) {
    if (method !== "GET" && method !== "HEAD") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không được hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
    }
    const orderCode = decodeURIComponent(ffRevealMatch[1]);
    await checkRateLimit(env.DB, {
      key: clientIp,
      action: "reveal_order",
      maxRequests: 30,
      windowSeconds: 60,
    });

    const { user } = await authenticate(request, env);
    const accessToken = url.searchParams.get("token") || request.headers.get("X-Order-Token") || null;

    const order = await OrderService.getOrderByCode(env.DB, orderCode, {
      accessToken,
      currentUser: user,
      env,
    });

    if (!order.is_authorized) {
      await writeSecurityEvent(env, ctx, request, {
        eventType: "cross_user_resource_access",
        severity: "high",
        details: {
          resourceType: "order_delivery",
          orderCode: order?.order_code || orderCode,
          actorUserId: user?.id || null,
        },
      });
      return apiError("FORBIDDEN", "Bạn không có quyền xem thông tin bàn giao của đơn hàng này.", 403, null, {}, request);
    }

    if (order.payment_status !== "paid") {
      return apiError("BAD_REQUEST", "Đơn hàng chưa được thanh toán thành công.", 400, null, {}, request);
    }

    if (order.order_status !== "cancelled" && order.order_status !== "refunded") {
      await FulfillmentQueueService.processOrderJobs(env.DB, order.id, {
        env,
        owner: "ff_reveal_read_repair",
        limit: 5,
        maxRuntimeMs: 5000,
      }).catch(() => {});
    }

    const deliveries = await FFBlindBoxEngineService.getDecryptedBuyerDeliveries(env.DB, order, {
      env,
      isAuthorized: true,
    });

    return apiSuccess(
      {
        orderCode: order.order_code,
        paymentStatus: order.payment_status,
        orderStatus: order.order_status,
        deliveries,
      },
      "Lấy dữ liệu bàn giao Túi Mù Acc Free Fire thành công.",
      200,
      { "Cache-Control": "no-store, no-cache, must-revalidate" },
      request
    );
  }

  // 2. GET /api/v1/orders/:code
  const prefix = "/api/v1/orders/";
  if (url.pathname.startsWith(prefix)) {
    if (method !== "GET" && method !== "HEAD") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không được hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
    }

    const orderCode = decodeURIComponent(url.pathname.slice(prefix.length).replace(/\/$/, ""));
    if (!orderCode) {
      return apiError("BAD_REQUEST", "Mã đơn hàng không được để trống.", 400, null, {}, request);
    }

    await checkRateLimit(env.DB, {
      key: clientIp,
      action: "lookup_order",
      maxRequests: 30,
      windowSeconds: 60,
    });

    const { user } = await authenticate(request, env);
    const accessToken = url.searchParams.get("token") || request.headers.get("X-Order-Token") || null;

    let order = await OrderService.getOrderByCode(env.DB, orderCode, {
      accessToken,
      currentUser: user,
      env,
    });

    if (
      order &&
      order.is_authorized &&
      order.payment_status === "paid" &&
      order.order_status !== "cancelled" &&
      order.order_status !== "refunded"
    ) {
      const repairRes = await FulfillmentQueueService.processOrderJobs(env.DB, order.id, {
        env,
        owner: "order_lookup_read_repair",
        limit: 5,
        maxRuntimeMs: 5000,
      }).catch(() => null);
      if ((repairRes?.completedCount || 0) > 0) {
        order = await OrderService.getOrderByCode(env.DB, orderCode, {
          accessToken,
          currentUser: user,
          env,
        });
      }
    }

    return apiSuccess(order, "Tra cứu đơn hàng thành công.", 200, {}, request);
  }

  return apiError("NOT_FOUND", "Endpoint đơn hàng không tồn tại.", 404, null, {}, request);
}

export const handleOrdersRoutes = handleOrdersApi;
