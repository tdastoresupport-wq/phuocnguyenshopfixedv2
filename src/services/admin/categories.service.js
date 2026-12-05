import { AdminMediaService } from "./media.service.js";
/**
 * Service xử lý nghiệp vụ Quản lý Danh mục cho Admin (Admin Categories Service).
 *
 * Tiêu chuẩn an toàn:
 * - Chống trùng lặp Slug.
 * - Chống cây phân cấp lặp vô tận (Circular Category Hierarchy Prevention).
 * - Chặn xóa danh mục nếu đang có sản phẩm liên kết để tránh lỗi dữ liệu mồ côi.
 * - Ghi nhận nhật ký kiểm toán (Audit Log) cho mọi thao tác CRUD.
 */

import { CategoriesRepository } from "../../db/categories.repository.js";
import { generateId } from "../../lib/crypto.js";
import { logAdminAction } from "../../lib/audit.js";
import {
  ValidationError,
  ConflictError,
  NotFoundError,
} from "../../lib/errors.js";
import { sanitizeString, slugify } from "../../lib/validation.js";

export class AdminCategoriesService {
  /**
   * Lấy danh sách toàn bộ danh mục kèm số lượng sản phẩm và thông tin danh mục cha.
   *
   * @param {D1Database} db
   * @returns {Promise<Array<Object>>}
   */
  static async listCategories(db) {
    const sql = `
      SELECT 
        c.id,
        c.name,
        c.slug,
        c.description,
        c.image_url,
        c.parent_id,
        c.sort_order,
        c.status,
        c.created_at,
        c.updated_at,
        p.name AS parent_name,
        COUNT(prod.id) AS products_count
      FROM categories c
      LEFT JOIN categories p ON c.parent_id = p.id
      LEFT JOIN products prod ON c.id = prod.category_id
      GROUP BY c.id
      ORDER BY c.sort_order ASC, c.created_at ASC;
    `;
    const result = await db.prepare(sql).all();
    const items = (result?.results || []).map((row) => {
      const count = Number(row.products_count || 0);
      return {
        ...row,
        products_count: count,
        product_count: count,
      };
    });
    return items;
  }

  /**
   * Lấy chi tiết một danh mục theo ID.
   *
   * @param {D1Database} db
   * @param {string} categoryId
   * @returns {Promise<Object>}
   */
  static async getCategoryById(db, categoryId) {
    const category = await CategoriesRepository.findById(db, categoryId);
    if (!category) {
      throw new NotFoundError("Không tìm thấy danh mục yêu cầu.");
    }
    const countRow = await db.prepare(
      "SELECT COUNT(*) AS total FROM products WHERE category_id = ?;"
    ).bind(categoryId).first();
    const count = Number(countRow?.total || 0);
    return {
      ...category,
      products_count: count,
      product_count: count,
    };
  }

  /**
   * Tạo danh mục mới.
   *
   * @param {D1Database} db
   * @param {Object} input
   * @param {string} adminUserId
   * @returns {Promise<Object>}
   */
  static async createCategory(db, input, adminUserId) {
    const name = sanitizeString(input.name);
    if (!name || name.length < 2) {
      throw new ValidationError("Tên danh mục phải có tối thiểu 2 ký tự.", { field: "name" });
    }

    const rawSlug = input.slug ? sanitizeString(input.slug) : slugify(name);
    const slug = slugify(rawSlug);
    if (!slug) {
      throw new ValidationError("Slug danh mục không hợp lệ.", { field: "slug" });
    }

    // Kiểm tra trùng Slug
    const existing = await CategoriesRepository.findBySlug(db, slug);
    if (existing) {
      throw new ConflictError("Slug danh mục đã tồn tại.", "SLUG_ALREADY_EXISTS");
    }

    // Kiểm tra danh mục cha nếu có
    const parentId = input.parentId || input.parent_id || null;
    if (parentId) {
      const parent = await CategoriesRepository.findById(db, parentId);
      if (!parent) {
        throw new ValidationError("Danh mục cha không tồn tại.", { field: "parent_id" });
      }
    }

    const description = input.description ? sanitizeString(input.description) : null;
    const imageUrl = input.imageUrl || input.image_url ? sanitizeString(input.imageUrl || input.image_url) : null;
    if (imageUrl) {
      AdminMediaService.validateAssetPath(imageUrl, "image_url");
    }
    const sortOrder = parseInt(input.sortOrder ?? input.sort_order ?? "0", 10);
    const status = input.status === "inactive" ? "inactive" : "active";
    const rawScope = sanitizeString(input.accessScope ?? input.access_scope);
    const accessScope = rawScope === "seller_only" ? "seller_only" : "public";

    const newCategory = await CategoriesRepository.create(db, {
      name,
      slug,
      description,
      image_url: imageUrl,
      parent_id: parentId,
      sort_order: isNaN(sortOrder) ? 0 : sortOrder,
      status,
      access_scope: accessScope,
    });

    await logAdminAction(db, {
      adminUserId: adminUserId || input.adminUserId,
      action: "category.create",
      resourceType: "category",
      resourceId: newCategory.id,
      details: { name, slug, parent_id: parentId, status, access_scope: accessScope },
    });

    return {
      ...newCategory,
      parentId: newCategory.parent_id,
    };
  }

  /**
   * Cập nhật danh mục.
   *
   * @param {D1Database} db
   * @param {string|Object} categoryIdOrOptions
   * @param {Object} [maybeInput]
   * @param {string} [maybeAdminUserId]
   * @returns {Promise<Object>}
   */
  static async updateCategory(db, categoryIdOrOptions, maybeInput, maybeAdminUserId) {
    let categoryId;
    let input;
    let adminUserId;

    if (categoryIdOrOptions && typeof categoryIdOrOptions === "object") {
      categoryId = categoryIdOrOptions.id || categoryIdOrOptions.categoryId;
      input = categoryIdOrOptions;
      adminUserId = categoryIdOrOptions.adminUserId;
    } else {
      categoryId = categoryIdOrOptions;
      input = maybeInput || {};
      adminUserId = maybeAdminUserId;
    }

    const existing = await CategoriesRepository.findById(db, categoryId);
    if (!existing) {
      throw new NotFoundError("Không tìm thấy danh mục cần cập nhật.");
    }

    const updates = [];
    const params = [];
    const changedFields = {};

    if (input.name !== undefined) {
      const name = sanitizeString(input.name);
      if (!name || name.length < 2) {
        throw new ValidationError("Tên danh mục phải có tối thiểu 2 ký tự.", { field: "name" });
      }
      updates.push("name = ?");
      params.push(name);
      changedFields.name = name;
    }

    if (input.slug !== undefined) {
      const slug = slugify(sanitizeString(input.slug));
      if (!slug) {
        throw new ValidationError("Slug danh mục không hợp lệ.", { field: "slug" });
      }
      const duplicateSlug = await db.prepare(
        "SELECT id FROM categories WHERE slug = ? AND id != ?;"
      ).bind(slug, categoryId).first();
      if (duplicateSlug) {
        throw new ConflictError("Slug danh mục đã được sử dụng.", "SLUG_ALREADY_EXISTS");
      }
      updates.push("slug = ?");
      params.push(slug);
      changedFields.slug = slug;
    }

    const targetParentId = input.parentId !== undefined ? input.parentId : input.parent_id;
    if (targetParentId !== undefined) {
      const parentId = targetParentId || null;

      if (parentId) {
        // 1. Không cho danh mục làm cha của chính nó
        if (parentId === categoryId) {
          throw new ValidationError("Một danh mục không thể làm danh mục cha của chính nó.");
        }

        const parent = await CategoriesRepository.findById(db, parentId);
        if (!parent) {
          throw new ValidationError("Danh mục cha không tồn tại.");
        }

        // 2. Chống vòng lặp cây danh mục (Circular Hierarchy):
        // Kiểm tra xem categoryId có xuất hiện trong chuỗi tổ tiên của parentId không,
        // hoặc parentId có phải là categoryId con cháu không
        let currentParent = parent;
        while (currentParent) {
          if (currentParent.id === categoryId || currentParent.parent_id === categoryId) {
            throw new ValidationError("Phát hiện vòng lặp phân cấp danh mục (Circular Hierarchy). Không thể chọn một danh mục con làm cha.");
          }
          if (!currentParent.parent_id) break;
          currentParent = await CategoriesRepository.findById(db, currentParent.parent_id);
        }
      }

      updates.push("parent_id = ?");
      params.push(parentId);
      changedFields.parent_id = parentId;
    }

    if (input.description !== undefined) {
      const desc = input.description ? sanitizeString(input.description) : null;
      updates.push("description = ?");
      params.push(desc);
      changedFields.description = desc;
    }

    const targetImageUrl = input.imageUrl !== undefined ? input.imageUrl : input.image_url;
    if (targetImageUrl !== undefined) {
      const img = targetImageUrl ? sanitizeString(targetImageUrl) : null;
      if (img) {
        AdminMediaService.validateAssetPath(img, "image_url");
      }
      updates.push("image_url = ?");
      params.push(img);
      changedFields.image_url = img;
    }

    const targetSortOrder = input.sortOrder !== undefined ? input.sortOrder : input.sort_order;
    if (targetSortOrder !== undefined) {
      const order = parseInt(targetSortOrder, 10);
      updates.push("sort_order = ?");
      params.push(isNaN(order) ? 0 : order);
      changedFields.sort_order = order;
    }

    if (input.status !== undefined) {
      const status = input.status === "inactive" ? "inactive" : "active";
      updates.push("status = ?");
      params.push(status);
      changedFields.status = status;
    }

    const targetScope = input.accessScope !== undefined ? input.accessScope : input.access_scope;
    if (targetScope !== undefined) {
      const scope = sanitizeString(targetScope);
      if (scope === "public" && (existing.access_scope === "seller_only")) {
        const wholesaleProds = await db.prepare(
          "SELECT COUNT(*) AS total FROM products WHERE category_id = ? AND channel = 'wholesale';"
        ).bind(categoryId).first();
        if (Number(wholesaleProds?.total || 0) > 0) {
          throw new ValidationError("Không thể chuyển danh mục Seller sang Public khi còn chứa sản phẩm chỉ bán sỉ (wholesale).");
        }
      }
      if (scope === "seller_only" || scope === "public") {
        updates.push("access_scope = ?");
        params.push(scope);
        changedFields.access_scope = scope;
      }
    }

    if (updates.length > 0) {
      const now = new Date().toISOString();
      updates.push("updated_at = ?");
      params.push(now);
      params.push(categoryId);

      const sql = `UPDATE categories SET ${updates.join(", ")} WHERE id = ? RETURNING *;`;
      const updated = await db.prepare(sql).bind(...params).first();

      await logAdminAction(db, {
        adminUserId,
        action: "category.update",
        resourceType: "category",
        resourceId: categoryId,
        details: changedFields,
      });

      return {
        ...updated,
        parentId: updated.parent_id,
      };
    }

    return {
      ...existing,
      parentId: existing.parent_id,
    };
  }

  /**
   * Xóa danh mục.
   * Chặn xóa nếu danh mục đang chứa sản phẩm.
   *
   * @param {D1Database} db
   * @param {string|Object} categoryIdOrOptions
   * @param {string} [maybeAdminUserId]
   * @returns {Promise<boolean>}
   */
  static async deleteCategory(db, categoryIdOrOptions, maybeAdminUserId) {
    let categoryId;
    let adminUserId;

    if (categoryIdOrOptions && typeof categoryIdOrOptions === "object") {
      categoryId = categoryIdOrOptions.id || categoryIdOrOptions.categoryId;
      adminUserId = categoryIdOrOptions.adminUserId;
    } else {
      categoryId = categoryIdOrOptions;
      adminUserId = maybeAdminUserId;
    }

    const category = await CategoriesRepository.findById(db, categoryId);
    if (!category) {
      throw new NotFoundError("Không tìm thấy danh mục cần xóa.");
    }

    // 1. Kiểm tra xem có sản phẩm nào thuộc danh mục này không
    const countRow = await db.prepare(
      "SELECT COUNT(*) AS total FROM products WHERE category_id = ?;"
    ).bind(categoryId).first();

    if (countRow?.total > 0) {
      throw new ValidationError(
        `Không thể xóa danh mục "${category.name}" vì đang có ${countRow.total} sản phẩm liên kết. Vui lòng chuyển sản phẩm sang danh mục khác trước khi xóa.`,
        { field: "category_id" }
      );
    }

    // 2. Chuyển các danh mục con về parent_id = null và 3. Xóa danh mục trong cùng transaction
    await db.batch([
      db.prepare("UPDATE categories SET parent_id = NULL WHERE parent_id = ?;").bind(categoryId),
      db.prepare("DELETE FROM categories WHERE id = ?;").bind(categoryId),
    ]);

    await logAdminAction(db, {
      adminUserId,
      action: "category.delete",
      resourceType: "category",
      resourceId: categoryId,
      details: { name: category.name, slug: category.slug },
    });

    return true;
  }
}
