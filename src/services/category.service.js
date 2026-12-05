/**
 * Service xử lý nghiệp vụ Danh mục sản phẩm (Category Service).
 */

import { CategoriesRepository } from "../db/categories.repository.js";
import { sanitizeString } from "../lib/validation.js";
import { NotFoundError } from "../lib/errors.js";

export class CategoryService {
  /**
   * Lấy danh sách toàn bộ danh mục đang hoạt động.
   * @param {D1Database} db
   * @returns {Promise<Array<Object>>}
   */
  static async listCategories(db) {
    return await CategoriesRepository.findActive(db);
  }

  /**
   * Lấy chi tiết một danh mục theo Slug.
   * @param {D1Database} db
   * @param {string} slug
   * @returns {Promise<Object>}
   */
  static async getCategoryBySlug(db, slug) {
    const cleanSlug = sanitizeString(slug);
    if (!cleanSlug) {
      throw new NotFoundError("Danh mục không tồn tại.");
    }

    const category = await CategoriesRepository.findBySlug(db, cleanSlug);
    if (!category || category.status !== "active" || category.access_scope === "seller_only") {
      throw new NotFoundError("Danh mục không tồn tại hoặc đã bị ẩn.");
    }

    return category;
  }
}
