/**
 * API Router cho Tuyến Danh Mục /api/v1/categories/*
 */

import { CategoryService } from "../services/category.service.js";
import { apiSuccess, apiError } from "../lib/response.js";

/**
 * Điều phối các request danh mục:
 * - GET /api/v1/categories (Danh sách active)
 * - GET /api/v1/categories/:slug (Chi tiết danh mục)
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @param {URL} url
 * @returns {Promise<Response>}
 */
export async function handleCategoriesApi(request, env, url) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return apiError("METHOD_NOT_ALLOWED", "Phương thức không được hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
  }

  const pathname = url.pathname;

  // 1. GET /api/v1/categories
  if (pathname === "/api/v1/categories" || pathname === "/api/v1/categories/") {
    const categories = await CategoryService.listCategories(env.DB);
    return apiSuccess(categories, "Lấy danh sách danh mục thành công.", 200, {}, request);
  }

  // 2. GET /api/v1/categories/:slug
  const prefix = "/api/v1/categories/";
  if (pathname.startsWith(prefix)) {
    const slug = pathname.slice(prefix.length).replace(/\/$/, "");
    if (!slug) {
      return apiError("BAD_REQUEST", "Slug danh mục không được để trống.", 400, null, {}, request);
    }

    const category = await CategoryService.getCategoryBySlug(env.DB, slug);
    return apiSuccess(category, "Lấy thông tin danh mục thành công.", 200, {}, request);
  }

  return apiError("NOT_FOUND", "Endpoint danh mục không tồn tại.", 404, null, {}, request);
}
