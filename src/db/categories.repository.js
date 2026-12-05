/**
 * Repository thao tác với bảng categories trong Cloudflare D1.
 */

import { generateId } from "../lib/crypto.js";

export class CategoriesRepository {
  /**
   * Lấy danh sách tất cả danh mục đang hoạt động (status = 'active').
   * @param {D1Database} db
   * @returns {Promise<Array<Object>>}
   */
  static async findActive(db) {
    const sql = `
      SELECT 
        c.id,
        COALESCE(c.access_scope, 'public') AS access_scope,
        c.name,
        c.slug,
        c.description,
        c.image_url,
        c.parent_id,
        c.sort_order,
        c.status,
        c.created_at,
        COUNT(p.id) AS products_count
      FROM categories c
      LEFT JOIN products p ON c.id = p.category_id AND p.status = 'active' AND (p.channel IS NULL OR p.channel = 'retail' OR p.channel = 'both')
      WHERE c.status = 'active' AND (c.access_scope IS NULL OR c.access_scope = 'public')
      GROUP BY c.id
      ORDER BY c.sort_order ASC, c.name ASC;
    `;
    const result = await db.prepare(sql).all();
    return result?.results || [];
  }

  /**
   * Tìm danh mục theo Slug duy nhất.
   * @param {D1Database} db
   * @param {string} slug
   * @returns {Promise<Object|null>}
   */
  static async findBySlug(db, slug) {
    const sql = `
      SELECT 
        c.id,
        COALESCE(c.access_scope, 'public') AS access_scope,
        c.name,
        c.slug,
        c.description,
        c.image_url,
        c.parent_id,
        c.sort_order,
        c.status,
        c.created_at,
        c.updated_at,
        COUNT(p.id) AS products_count
      FROM categories c
      LEFT JOIN products p ON c.id = p.category_id AND p.status = 'active' AND (p.channel IS NULL OR p.channel = 'retail' OR p.channel = 'both')
      WHERE c.slug = ?
      GROUP BY c.id;
    `;
    return await db.prepare(sql).bind(slug).first();
  }

  /**
   * Tìm danh mục theo ID.
   * @param {D1Database} db
   * @param {string} id
   * @returns {Promise<Object|null>}
   */
  static async findById(db, id) {
    const sql = `SELECT * FROM categories WHERE id = ?;`;
    return await db.prepare(sql).bind(id).first();
  }

  /**
   * Tạo danh mục mới (dùng cho seed dữ liệu hoặc admin).
   * @param {D1Database} db
   * @param {Object} data
   * @returns {Promise<Object>}
   */
  static async create(db, { name, slug, description = null, image_url = null, parent_id = null, sort_order = 0, status = "active", access_scope = "public" }) {
    const id = generateId("cat_");
    const now = new Date().toISOString();

    const sql = `
      INSERT INTO categories (id, name, slug, description, image_url, parent_id, sort_order, status, access_scope, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      RETURNING *;
    `;

    return await db.prepare(sql).bind(
      id,
      name,
      slug,
      description,
      image_url,
      parent_id,
      sort_order,
      status,
      access_scope,
      now,
      now,
    ).first();
  }
}
