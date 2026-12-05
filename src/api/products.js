/**
 * API Router cho Tuyến Sản Phẩm /api/v1/products/*
 */

import { ProductService } from "../services/product.service.js";
import { checkRateLimit, getClientIp } from "../lib/rate-limit.js";
import { apiSuccess, apiError } from "../lib/response.js";

/**
 * Điều phối các request sản phẩm:
 * - GET /api/v1/products (Phân trang, tìm kiếm, lọc)
 * - GET /api/v1/products/:slug (Chi tiết sản phẩm)
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @param {URL} url
 * @returns {Promise<Response>}
 */
export async function handleProductsApi(request, env, url) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return apiError("METHOD_NOT_ALLOWED", "Phương thức không được hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
  }

  const pathname = url.pathname;

  // 1. GET /api/v1/products (Có Rate Limiting bảo vệ chống scraping & search tốn tài nguyên)
  if (pathname === "/api/v1/products" || pathname === "/api/v1/products/") {
    const clientIp = getClientIp(request, env);
    await checkRateLimit(env.DB, {
      key: clientIp,
      action: "list_products",
      maxRequests: 60,
      windowSeconds: 60,
    });

    const searchTerm = url.searchParams.get("search");
    if (typeof searchTerm === "string" && searchTerm.trim().length > 0) {
      await checkRateLimit(env.DB, {
        key: clientIp,
        action: "search_products",
        maxRequests: 25,
        windowSeconds: 60,
      });
    }

    const result = await ProductService.listProducts(env.DB, url.searchParams);
    return apiSuccess(result, "Lấy danh sách sản phẩm thành công.", 200, {}, request);
  }

  // 2. GET /api/v1/products/:slug
  const prefix = "/api/v1/products/";
  if (pathname.startsWith(prefix)) {
    const slug = pathname.slice(prefix.length).replace(/\/$/, "");
    if (!slug) {
      return apiError("BAD_REQUEST", "Slug sản phẩm không được để trống.", 400, null, {}, request);
    }

    const product = await ProductService.getProductBySlug(env.DB, slug);
    return apiSuccess(product, "Lấy thông tin chi tiết sản phẩm thành công.", 200, {}, request);
  }

  return apiError("NOT_FOUND", "Endpoint sản phẩm không tồn tại.", 404, null, {}, request);
}
