/**
 * API Router cho Tuyến Giỏ Hàng /api/v1/cart/*
 *
 * Hỗ trợ cả khách vãng lai (qua cookie zevx_cart_session) và người dùng đăng nhập.
 */

import { CartService } from "../services/cart.service.js";
import { authenticate } from "../middleware/auth.js";
import { generateRandomToken } from "../lib/crypto.js";
import { apiSuccess, apiError } from "../lib/response.js";
import { parseJsonBody } from "../lib/http.js";
import { checkRateLimit, getClientIp } from "../lib/rate-limit.js";

/**
 * Trích xuất Guest Cart Session Token từ Cookie.
 */
export function extractCartSessionToken(request) {
  const cookieHeader = request.headers.get("Cookie") || "";
  const match = cookieHeader.match(/(?:^|;\s*)zevx_cart_session=([^;]+)/);
  if (match && match[1]) {
    return match[1].trim();
  }
  return null;
}

/**
 * Tạo header Set-Cookie cho giỏ hàng khách vãng lai (thời hạn 30 ngày).
 */
export function createCartSessionCookie(token) {
  return `zevx_cart_session=${token}; Max-Age=2592000; Path=/; HttpOnly; SameSite=Lax; Secure`;
}

export async function handleCartApi(request, env, url) {
  const pathname = url.pathname.replace(/\/$/, "");
  const method = request.method;

  if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
    await checkRateLimit(env.DB, {
      key: getClientIp(request, env),
      action: "cart_write",
      maxRequests: 60,
      windowSeconds: 60,
    });
  }

  const { user } = await authenticate(request, env);
  let sessionIdentifier = extractCartSessionToken(request);
  const extraHeaders = {};

  if (!user && !sessionIdentifier) {
    sessionIdentifier = generateRandomToken(24);
    extraHeaders["Set-Cookie"] = createCartSessionCookie(sessionIdentifier);
  }

  const sessionContext = {
    userId: user ? user.id : null,
    sessionIdentifier: user ? null : sessionIdentifier,
  };

  // 2. GET /api/v1/cart
  if (pathname === "/api/v1/cart" && (method === "GET" || method === "HEAD")) {
    const cart = await CartService.getCart(env.DB, sessionContext);
    return apiSuccess(cart, "Lấy thông tin giỏ hàng thành công.", 200, extraHeaders, request);
  }

  // 3. DELETE /api/v1/cart
  if (pathname === "/api/v1/cart" && method === "DELETE") {
    const cart = await CartService.clearCart(env.DB, sessionContext);
    return apiSuccess(cart, "Đã làm trống giỏ hàng thành công.", 200, extraHeaders, request);
  }

  // 4. POST /api/v1/cart/items
  if (pathname === "/api/v1/cart/items" && method === "POST") {
    const body = await parseJsonBody(request);
    const cart = await CartService.addItem(env.DB, {
      ...sessionContext,
      productId: body.productId || body.product_id,
      quantity: body.quantity !== undefined ? body.quantity : 1,
    });
    return apiSuccess(cart, "Thêm sản phẩm vào giỏ hàng thành công.", 201, extraHeaders, request);
  }

  // 5. PATCH / DELETE /api/v1/cart/items/:itemId
  const itemMatch = pathname.match(/^\/api\/v1\/cart\/items\/([^/]+)$/);
  if (itemMatch) {
    const cartItemId = itemMatch[1];

    if (method === "PATCH" || method === "PUT") {
      const body = await parseJsonBody(request);
      const cart = await CartService.updateItemQuantity(env.DB, {
        ...sessionContext,
        cartItemId,
        quantity: body.quantity,
      });
      return apiSuccess(cart, "Cập nhật số lượng sản phẩm thành công.", 200, extraHeaders, request);
    }

    if (method === "DELETE") {
      const cart = await CartService.removeItem(env.DB, {
        ...sessionContext,
        cartItemId,
      });
      return apiSuccess(cart, "Đã xóa sản phẩm khỏi giỏ hàng.", 200, extraHeaders, request);
    }

    return apiError("METHOD_NOT_ALLOWED", "Phương thức không được hỗ trợ.", 405, null, { Allow: "PATCH, PUT, DELETE" }, request);
  }

  return apiError("NOT_FOUND", "Endpoint giỏ hàng không tồn tại.", 404, null, {}, request);
}
