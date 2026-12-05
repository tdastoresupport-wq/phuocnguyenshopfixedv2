/**
 * Repository: Announcements & Campaign Popups (D1 Database Layer).
 *
 * Tiêu chuẩn bảo mật & hiệu năng:
 * - Chuẩn hóa input, sử dụng prepared statement 100% để chống SQL Injection.
 * - Hỗ trợ lọc theo trạng thái, đối tượng và giới hạn thời gian UTC.
 * - Cung cấp hàm atomic increment cho impression_count, dismiss_count, cta_click_count.
 */

export class AnnouncementsRepository {
  /**
   * Lấy chiến dịch thông báo hợp lệ có mức ưu tiên cao nhất cho khách hàng.
   *
   * @param {D1Database} db
   * @param {Object} options
   * @param {string} [options.audience='all'] 'all' | 'guests_only' | 'users_only'
   * @param {string} [options.displayScope='all_pages'] 'all_pages' | 'storefront_only'
   * @param {string} [options.now] ISO UTC timestamp
   * @returns {Promise<Object|null>}
   */
  static async findActive(db, { audience = "all", displayScope = "all_pages", now = new Date().toISOString() } = {}) {
    // Điều kiện đối tượng:
    // Nếu khách đã đăng nhập (users_only) -> khớp 'all' hoặc 'users_only'
    // Nếu khách vãng lai (guests_only) -> khớp 'all' hoặc 'guests_only'
    let audienceClause = "AND audience IN ('all', ?)";
    let audienceParam = audience;

    let scopeClause = "";
    if (displayScope === "storefront_only") {
      scopeClause = "AND display_scope IN ('all_pages', 'storefront_only')";
    }

    const sql = `
      SELECT
        id,
        title,
        description,
        image_url,
        image_alt,
        badge_text,
        cta_enabled,
        cta_label,
        cta_url,
        cta_target,
        display_scope,
        frequency,
        audience,
        status,
        priority,
        start_at,
        end_at,
        version,
        updated_at
      FROM announcements
      WHERE status = 'published'
        AND (start_at IS NULL OR start_at <= ?)
        AND (end_at IS NULL OR end_at >= ?)
        ${audienceClause}
        ${scopeClause}
      ORDER BY priority DESC, created_at DESC
      LIMIT 1;
    `;

    const row = await db.prepare(sql).bind(now, now, audienceParam).first();
    return row || null;
  }

  /**
   * Lấy danh sách toàn bộ chiến dịch cho Admin Dashboard.
   *
   * @param {D1Database} db
   * @param {Object} [filter]
   * @param {string} [filter.status]
   * @param {string} [filter.search]
   * @param {number} [filter.limit=50]
   * @param {number} [filter.offset=0]
   * @returns {Promise<{ items: Array<Object>, total: number }>}
   */
  static async findAll(db, { status, search, limit = 50, offset = 0 } = {}) {
    const conditions = [];
    const params = [];

    if (status && status !== "all") {
      conditions.push("status = ?");
      params.push(status);
    }

    if (search && search.trim()) {
      conditions.push("(internal_name LIKE ? OR title LIKE ?)");
      const term = `%${search.trim()}%`;
      params.push(term, term);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    const countSql = `SELECT COUNT(*) AS total FROM announcements ${whereClause};`;
    const countRow = await db.prepare(countSql).bind(...params).first();
    const total = Number(countRow?.total || 0);

    const listSql = `
      SELECT *
      FROM announcements
      ${whereClause}
      ORDER BY priority DESC, created_at DESC
      LIMIT ? OFFSET ?;
    `;

    const result = await db.prepare(listSql).bind(...params, limit, offset).all();
    return {
      items: result?.results || [],
      total,
    };
  }

  /**
   * Lấy chi tiết thông báo theo ID.
   *
   * @param {D1Database} db
   * @param {string} id
   * @returns {Promise<Object|null>}
   */
  static async findById(db, id) {
    if (!id) return null;
    const sql = `SELECT * FROM announcements WHERE id = ? LIMIT 1;`;
    return await db.prepare(sql).bind(id).first();
  }

  /**
   * Tạo chiến dịch thông báo mới.
   *
   * @param {D1Database} db
   * @param {Object} data
   * @returns {Promise<Object>}
   */
  static async create(db, data) {
    const sql = `
      INSERT INTO announcements (
        id, internal_name, title, description, image_url, image_alt,
        badge_text, cta_enabled, cta_label, cta_url, cta_target,
        display_scope, frequency, audience, status, priority,
        start_at, end_at, version, created_by, created_at, updated_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?
      )
      RETURNING *;
    `;

    return await db.prepare(sql).bind(
      data.id,
      data.internal_name,
      data.title,
      data.description || null,
      data.image_url,
      data.image_alt || null,
      data.badge_text || null,
      data.cta_enabled ? 1 : 0,
      data.cta_label || null,
      data.cta_url || null,
      data.cta_target || "_self",
      data.display_scope || "all_pages",
      data.frequency || "every_visit",
      data.audience || "all",
      data.status || "draft",
      data.priority || 0,
      data.start_at || null,
      data.end_at || null,
      data.version || 1,
      data.created_by || null,
      data.created_at || new Date().toISOString(),
      data.updated_at || new Date().toISOString()
    ).first();
  }

  /**
   * Cập nhật chiến dịch thông báo.
   *
   * @param {D1Database} db
   * @param {string} id
   * @param {Object} data
   * @returns {Promise<Object>}
   */
  static async update(db, id, data) {
    const fields = [];
    const params = [];

    const allowedFields = [
      "internal_name", "title", "description", "image_url", "image_alt",
      "badge_text", "cta_enabled", "cta_label", "cta_url", "cta_target",
      "display_scope", "frequency", "audience", "status", "priority",
      "start_at", "end_at", "version"
    ];

    for (const key of allowedFields) {
      if (data[key] !== undefined) {
        fields.push(`${key} = ?`);
        if (key === "cta_enabled") {
          params.push(data[key] ? 1 : 0);
        } else {
          params.push(data[key]);
        }
      }
    }

    fields.push("updated_at = ?");
    params.push(new Date().toISOString());

    params.push(id);

    const sql = `
      UPDATE announcements
      SET ${fields.join(", ")}
      WHERE id = ?
      RETURNING *;
    `;

    return await db.prepare(sql).bind(...params).first();
  }

  /**
   * Xóa chiến dịch thông báo.
   *
   * @param {D1Database} db
   * @param {string} id
   * @returns {Promise<boolean>}
   */
  static async delete(db, id) {
    const sql = `DELETE FROM announcements WHERE id = ?;`;
    const res = await db.prepare(sql).bind(id).run();
    return (res?.meta?.changes || 0) > 0;
  }

  /**
   * Tăng biến đếm thống kê nguyên tử (impression, dismiss, cta_click).
   *
   * @param {D1Database} db
   * @param {string} id
   * @param {'impression'|'dismiss'|'cta_click'} eventType
   * @returns {Promise<boolean>}
   */
  static async incrementStat(db, id, eventType) {
    let col = null;
    if (eventType === "impression") col = "impression_count";
    else if (eventType === "dismiss") col = "dismiss_count";
    else if (eventType === "cta_click") col = "cta_click_count";
    if (!col) return false;

    const sql = `
      UPDATE announcements
      SET ${col} = ${col} + 1
      WHERE id = ?;
    `;
    const res = await db.prepare(sql).bind(id).run();
    return (res?.meta?.changes || 0) > 0;
  }
}
