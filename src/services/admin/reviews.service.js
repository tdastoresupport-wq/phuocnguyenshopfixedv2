/**
 * Service kiểm duyệt Đánh giá & Nhận xét Sản phẩm (Admin Reviews Service).
 *
 * Chức năng:
 * - Xem danh sách đánh giá từ người dùng (lọc theo trạng thái, số sao, sản phẩm).
 * - Duyệt (approved), từ chối (rejected), hoặc đưa về chờ duyệt (pending).
 * - Xóa đánh giá vi phạm tiêu chuẩn cộng đồng hoặc spam.
 * - Ghi nhật ký kiểm toán quản trị bất biến (`admin_audit_logs`).
 */

import { ValidationError, NotFoundError } from "../../lib/errors.js";
import { logAdminAction } from "../../lib/audit.js";

const VALID_REVIEW_STATUSES = new Set(["pending", "approved", "rejected"]);

export class AdminReviewsService {
  /**
   * Lấy danh sách đánh giá có bộ lọc và phân trang.
   *
   * @param {D1Database} db
   * @param {Object} [options]
   * @returns {Promise<{ reviews: Array, total: number, page: number, totalPages: number }>}
   */
  static async listReviews(db, options = {}) {
    const page = Math.max(1, parseInt(options.page || "1", 10));
    const limit = Math.min(100, Math.max(1, parseInt(options.limit || "20", 10)));
    const offset = (page - 1) * limit;

    const conditions = [];
    const params = [];

    if (options.status) {
      if (!VALID_REVIEW_STATUSES.has(options.status)) {
        throw new ValidationError("Trạng thái đánh giá không hợp lệ.");
      }
      conditions.push("r.status = ?");
      params.push(options.status);
    }

    if (options.rating) {
      const rating = parseInt(options.rating, 10);
      if (rating >= 1 && rating <= 5) {
        conditions.push("r.rating = ?");
        params.push(rating);
      }
    }

    if (options.productId) {
      conditions.push("r.product_id = ?");
      params.push(options.productId);
    }

    if (options.search) {
      conditions.push("(r.content LIKE ? OR p.name LIKE ? OR u.username LIKE ?)");
      const term = `%${options.search}%`;
      params.push(term, term, term);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    const countRow = await db
      .prepare(
        `
        SELECT COUNT(*) AS total
        FROM reviews r
        JOIN products p ON r.product_id = p.id
        JOIN users u ON r.user_id = u.id
        ${whereClause}
      `
      )
      .bind(...params)
      .first();

    const total = countRow?.total || 0;

    const rows = await db
      .prepare(
        `
        SELECT 
          r.id, r.product_id, r.user_id, r.order_id, r.rating, r.content, r.status,
          r.created_at, r.updated_at,
          p.name AS product_name, p.slug AS product_slug, p.thumbnail_url AS product_thumbnail,
          u.username AS author_username, u.full_name AS author_fullname, u.email AS author_email
        FROM reviews r
        JOIN products p ON r.product_id = p.id
        JOIN users u ON r.user_id = u.id
        ${whereClause}
        ORDER BY r.created_at DESC
        LIMIT ? OFFSET ?
      `
      )
      .bind(...params, limit, offset)
      .all();

    const list = rows.results || [];
    return {
      items: list,
      reviews: list,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit) || 1,
    };
  }

  /**
   * Lấy chi tiết một đánh giá theo ID.
   *
   * @param {D1Database} db
   * @param {string} id
   * @returns {Promise<Object|null>}
   */
  static async getReviewById(db, id) {
    return await db
      .prepare(
        `
        SELECT 
          r.*,
          p.name AS product_name, p.slug AS product_slug,
          u.username AS author_username, u.full_name AS author_fullname, u.email AS author_email
        FROM reviews r
        JOIN products p ON r.product_id = p.id
        JOIN users u ON r.user_id = u.id
        WHERE r.id = ?
      `
      )
      .bind(id)
      .first();
  }

  /**
   * Cập nhật trạng thái duyệt đánh giá (approved/rejected/pending).
   *
   * @param {D1Database} db
   * @param {Object} params
   * @param {string} params.id
   * @param {string} params.status
   * @param {string} [params.adminUserId]
   * @returns {Promise<Object>}
   */
  static async updateReviewStatus(db, { id, status, adminUserId = null }) {
    if (!VALID_REVIEW_STATUSES.has(status)) {
      throw new ValidationError("Trạng thái đánh giá không hợp lệ (approved, rejected, pending).");
    }

    const review = await this.getReviewById(db, id);
    if (!review) {
      throw new NotFoundError("Đánh giá không tồn tại.");
    }

    const previousStatus = review.status;

    await db
      .prepare(
        `
        UPDATE reviews
        SET status = ?, updated_at = datetime('now')
        WHERE id = ?
      `
      )
      .bind(status, id)
      .run();

    // Ghi nhật ký kiểm toán
    await logAdminAction(db, {
      adminUserId,
      action: "update_review_status",
      resourceType: "review",
      resourceId: id,
      details: {
        previousStatus,
        newStatus: status,
        productId: review.product_id,
      },
    });

    return {
      id,
      previousStatus,
      status,
      updatedAt: new Date().toISOString(),
    };
  }

  /**
   * Xóa vĩnh viễn một đánh giá (spam, lăng mạ, vi phạm).
   *
   * @param {D1Database} db
   * @param {Object} params
   * @param {string} params.id
   * @param {string} [params.adminUserId]
   * @returns {Promise<{ success: boolean, id: string }>}
   */
  static async deleteReview(db, { id, adminUserId = null }) {
    const review = await this.getReviewById(db, id);
    if (!review) {
      throw new NotFoundError("Đánh giá không tồn tại.");
    }

    await db.prepare("DELETE FROM reviews WHERE id = ?").bind(id).run();

    await logAdminAction(db, {
      adminUserId,
      action: "delete_review",
      resourceType: "review",
      resourceId: id,
      details: {
        productId: review.product_id,
        authorUsername: review.author_username,
        rating: review.rating,
      },
    });

    return {
      success: true,
      id,
    };
  }
}
