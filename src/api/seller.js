/**
 * API Router cho Phân hệ Bán Sỉ: /api/v1/seller/*
 *
 * Tiêu chuẩn bảo mật:
 * - Mọi endpoint bắt buộc xác thực (authenticate).
 * - Bắt buộc tài khoản có role in ('seller', 'admin', 'super_admin') và status === 'active'.
 * - Customer bị từ chối với 403 Forbidden.
 * - Cache-Control: private, no-store cho toàn bộ dữ liệu phản hồi.
 * - Bảo vệ IDOR: Seller chỉ truy xuất được giỏ hàng và đơn hàng của chính mình.
 */

import { authenticate, canAccessSellerResource } from "../middleware/auth.js";
import { UnauthorizedError, ForbiddenError, NotFoundError } from "../lib/errors.js";
import { apiSuccess, apiError } from "../lib/response.js";
import { parseJsonBody } from "../lib/http.js";
import { checkRateLimit } from "../lib/rate-limit.js";
import { SellerCatalogService } from "../services/seller/seller-catalog.service.js";
import { SellerCartService } from "../services/seller/seller-cart.service.js";
import { SellerOrderService } from "../services/seller/seller-order.service.js";
import { AdminSellersService } from "../services/admin/sellers.service.js";

const NO_STORE_HEADERS = {
  "Cache-Control": "private, no-cache, no-store, must-revalidate",
};

/**
 * Xử lý toàn bộ các yêu cầu thuộc nhánh /api/v1/seller/*
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @param {URL} url
 * @returns {Promise<Response>}
 */
export async function handleSellerApi(request, env, url) {
  const pathname = url.pathname.replace(/\/$/, "");
  const method = request.method;

  // 1. Xác thực & phân quyền nghiêm ngặt tại Worker
  const { user } = await authenticate(request, env, { strictAccountStatus: true });
  if (!user) {
    throw new UnauthorizedError("Yêu cầu đăng nhập để truy cập cổng bán sỉ Seller.");
  }

  if (!canAccessSellerResource(user)) {
    throw new ForbiddenError("Bạn không có quyền truy cập cổng bán sỉ Seller.");
  }

  // Chống spam request
  if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
    await checkRateLimit(env.DB, {
      key: user.id,
      action: "seller_write_ops",
      maxRequests: 60,
      windowSeconds: 60,
    });
  }

  // ===========================================================================
  // 1. SELLER PROFILE & STATS: GET /api/v1/seller/profile
  // ===========================================================================
  if (pathname === "/api/v1/seller/profile") {
    if (method !== "GET" && method !== "HEAD") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
    }
    const detail = await AdminSellersService.getSellerDetail(env.DB, user.id);
    return apiSuccess(detail, "Lấy thông tin tài khoản Seller thành công.", 200, NO_STORE_HEADERS, request);
  }

  // ===========================================================================
  // 2. SELLER CATEGORIES: /api/v1/seller/categories/*
  // ===========================================================================
  if (pathname === "/api/v1/seller/categories") {
    if (method !== "GET" && method !== "HEAD") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
    }
    const categories = await SellerCatalogService.listCategories(env.DB);
    return apiSuccess(categories, "Lấy danh mục sỉ thành công.", 200, NO_STORE_HEADERS, request);
  }

  const catMatch = pathname.match(/^\/api\/v1\/seller\/categories\/([^/]+)$/);
  if (catMatch) {
    if (method !== "GET" && method !== "HEAD") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
    }
    const category = await SellerCatalogService.getCategoryBySlug(env.DB, catMatch[1]);
    return apiSuccess(category, "Lấy chi tiết danh mục sỉ thành công.", 200, NO_STORE_HEADERS, request);
  }

  // ===========================================================================
  // 3. SELLER PRODUCTS: /api/v1/seller/products/*
  // ===========================================================================
  if (pathname === "/api/v1/seller/products") {
    if (method !== "GET" && method !== "HEAD") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
    }
    const search = url.searchParams.get("search") || "";
    const categoryId = url.searchParams.get("category_id") || "";
    const categorySlug = url.searchParams.get("category_slug") || url.searchParams.get("category") || "";
    const page = url.searchParams.get("page") || "1";
    const limit = url.searchParams.get("limit") || "24";

    const data = await SellerCatalogService.listProducts(env.DB, {
      search,
      category_id: categoryId,
      category_slug: categorySlug,
      page,
      limit,
    });
    return apiSuccess(data, "Lấy danh sách sản phẩm sỉ thành công.", 200, NO_STORE_HEADERS, request);
  }

  const prodMatch = pathname.match(/^\/api\/v1\/seller\/products\/([^/]+)$/);
  if (prodMatch) {
    if (method !== "GET" && method !== "HEAD") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
    }
    const product = await SellerCatalogService.getProductDetail(env.DB, prodMatch[1]);
    return apiSuccess(product, "Lấy chi tiết sản phẩm sỉ thành công.", 200, NO_STORE_HEADERS, request);
  }

  // ===========================================================================
  // 4. SELLER CART: /api/v1/seller/cart/*
  // ===========================================================================
  if (pathname === "/api/v1/seller/cart") {
    if (method === "GET" || method === "HEAD") {
      const cart = await SellerCartService.getCart(env.DB, user.id);
      return apiSuccess(cart, "Lấy giỏ hàng sỉ thành công.", 200, NO_STORE_HEADERS, request);
    }
    if (method === "DELETE") {
      const cart = await SellerCartService.clearCart(env.DB, user.id);
      return apiSuccess(cart, "Đã làm trống giỏ hàng sỉ.", 200, NO_STORE_HEADERS, request);
    }
    return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, HEAD, DELETE" }, request);
  }

  if (pathname === "/api/v1/seller/cart/items") {
    if (method !== "POST") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "POST" }, request);
    }
    const body = await parseJsonBody(request);
    const cart = await SellerCartService.addItem(env.DB, {
      userId: user.id,
      productId: body.productId || body.product_id,
      quantity: body.quantity !== undefined ? body.quantity : 1,
    });
    return apiSuccess(cart, "Đã thêm sản phẩm vào giỏ hàng sỉ.", 201, NO_STORE_HEADERS, request);
  }

  const cartItemMatch = pathname.match(/^\/api\/v1\/seller\/cart\/items\/([^/]+)$/);
  if (cartItemMatch) {
    const cartItemId = cartItemMatch[1];
    if (method === "PATCH" || method === "PUT") {
      const body = await parseJsonBody(request);
      const cart = await SellerCartService.updateItemQuantity(env.DB, {
        userId: user.id,
        cartItemId,
        quantity: body.quantity,
      });
      return apiSuccess(cart, "Cập nhật số lượng sỉ thành công.", 200, NO_STORE_HEADERS, request);
    }
    if (method === "DELETE") {
      const cart = await SellerCartService.removeItem(env.DB, {
        userId: user.id,
        cartItemId,
      });
      return apiSuccess(cart, "Đã xóa sản phẩm khỏi giỏ hàng sỉ.", 200, NO_STORE_HEADERS, request);
    }
    return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "PATCH, PUT, DELETE" }, request);
  }

  // ===========================================================================
  // 5. SELLER CHECKOUT & ORDERS: /api/v1/seller/checkout & /api/v1/seller/orders/*
  // ===========================================================================
  if ((pathname === "/api/v1/seller/checkout" || pathname === "/api/v1/seller/orders/checkout") && method === "POST") {
    const body = await parseJsonBody(request);
    const idempotencyKey = request.headers.get("Idempotency-Key") || body.idempotencyKey || null;

    const result = await SellerOrderService.checkout(env.DB, env, {
      userId: user.id,
      note: body.note,
      paymentMethod: body.paymentMethod || body.payment_method || "sepay",
      idempotencyKey,
    });

    return apiSuccess(result, "Tạo đơn hàng bán sỉ thành công.", 201, NO_STORE_HEADERS, request);
  }

  if (pathname === "/api/v1/seller/orders") {
    if (method !== "GET" && method !== "HEAD") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
    }
    const page = url.searchParams.get("page") || "1";
    const limit = url.searchParams.get("limit") || "20";
    const status = url.searchParams.get("status") || "all";
    const paymentStatus = url.searchParams.get("payment_status") || "all";

    const orders = await SellerOrderService.listMyOrders(env.DB, user.id, {
      page,
      limit,
      status,
      payment_status: paymentStatus,
    });
    return apiSuccess(orders, "Lấy danh sách đơn hàng sỉ thành công.", 200, NO_STORE_HEADERS, request);
  }

  const orderDetailMatch = pathname.match(/^\/api\/v1\/seller\/orders\/([^/]+)$/);
  if (orderDetailMatch) {
    if (method !== "GET" && method !== "HEAD") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
    }
    const orderCode = orderDetailMatch[1];
    const order = await SellerOrderService.getOrderDetail(env.DB, env, {
      orderCode,
      userId: user.id,
      isAdmin: user.role === "admin" || user.role === "super_admin",
    });
    return apiSuccess(order, "Lấy chi tiết đơn hàng sỉ thành công.", 200, NO_STORE_HEADERS, request);
  }

  const orderCancelMatch = pathname.match(/^\/api\/v1\/seller\/orders\/([^/]+)\/cancel$/);
  if (orderCancelMatch && method === "POST") {
    const orderCode = orderCancelMatch[1];
    const body = await parseJsonBody(request);
    const order = await SellerOrderService.cancelUnpaidOrder(env.DB, {
      orderCode,
      userId: user.id,
      reason: body.reason,
    });
    return apiSuccess(order, "Hủy đơn hàng sỉ thành công.", 200, NO_STORE_HEADERS, request);
  }

  return apiError("NOT_FOUND", "Endpoint Seller API không tồn tại.", 404, null, {}, request);
}
