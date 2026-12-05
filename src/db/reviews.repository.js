/**
 * Repository thao tác với bảng reviews trong Cloudflare D1.
 */

import { generateId } from "../lib/crypto.js";

export class ReviewsRepository {
  /**
   * Lấy danh sách đánh giá đã duyệt (status = 'approved') của sản phẩm.
   *
   * @param {D1Database} db
   * @param {string} productId
   * @param {Object} [options]
   * @returns {Promise<Array<Object>>}
   */
  static async findApprovedByProductId(db, productId, options = {}) {
    const limit = Math.min(50, Math.max(1, parseInt(options.limit || "20", 10)));
    const offset = Math.max(0, parseInt(options.offset || "0", 10));

    const sql = `
      SELECT 
        r.id,
        r.rating,
        r.content,
        r.created_at,
        u.username,
        u.full_name,
        u.avatar_url,
        CASE WHEN r.order_id IS NOT NULL THEN 1 ELSE 0 END AS is_verified_purchase
      FROM reviews r
      JOIN users u ON r.user_id = u.id
      WHERE r.product_id = ? AND r.status = 'approved'
      ORDER BY r.created_at DESC
      LIMIT ? OFFSET ?;
    `;

    const result = await db.prepare(sql).bind(productId, limit, offset).all();
    return result?.results || [];
  }

  /**
   * Thêm đánh giá mới cho sản phẩm.
   *
   * @param {D1Database} db
   * @param {Object} data
   * @returns {Promise<Object>}
   */
  static async create(db, { product_id, user_id, order_id = null, rating, content = null }) {
    const id = generateId("rev_");
    const now = new Date().toISOString();

    const sql = `
      INSERT INTO reviews (id, product_id, user_id, order_id, rating, content, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)
      RETURNING *;
    `;

    return await db.prepare(sql).bind(
      id,
      product_id,
      user_id,
      order_id,
      rating,
      content,
      now,
      now,
    ).first();
  }

  /**
   * Kiểm tra xem người dùng đã từng mua sản phẩm này trong một đơn hàng hoàn tất chưa.
   *
   * @param {D1Database} db
   * @param {string} userId
   * @param {string} productId
   * @returns {Promise<string|null>} Trả về order_id hợp lệ đầu tiên hoặc null
   */
  static async findVerifiedPurchaseOrderId(db, userId, productId) {
    const sql = `
      SELECT o.id
      FROM orders o
      JOIN order_items oi ON o.id = oi.order_id
      WHERE o.user_id = ? 
        AND oi.product_id = ?
        AND o.order_status = 'completed'
      LIMIT 1;
    `;
    const result = await db.prepare(sql).bind(userId, productId).first();
    return result?.id || null;
  }
}
