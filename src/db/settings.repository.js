/**
 * Repository thao tác với bảng site_settings và banners trong Cloudflare D1.
 *
 * Tuyệt đối không lưu và không truy xuất các biến bí mật qua module này.
 */

export class SettingsRepository {
  /**
   * Lấy toàn bộ cấu hình công khai của website dưới dạng Key-Value map.
   * @param {D1Database} db
   * @returns {Promise<Record<string, any>>}
   */
  static async getPublicSettings(db) {
    const sql = `
      SELECT setting_key, setting_value, setting_type
      FROM site_settings;
    `;
    const result = await db.prepare(sql).all();
    const rows = result?.results || [];

    const settings = {};
    for (const row of rows) {
      let parsed = row.setting_value;
      if (row.setting_type === "number") parsed = Number(row.setting_value);
      if (row.setting_type === "boolean") parsed = row.setting_value === "true" || row.setting_value === "1";
      if (row.setting_type === "json") {
        try {
          parsed = JSON.parse(row.setting_value);
        } catch {
          parsed = row.setting_value;
        }
      }
      settings[row.setting_key] = parsed;
    }

    return settings;
  }

  /**
   * Lấy danh sách banners đang hoạt động (active và trong thời hạn nếu có).
   * @param {D1Database} db
   * @returns {Promise<Array<Object>>}
   */
  static async getActiveBanners(db) {
    const now = new Date().toISOString();
    const sql = `
      SELECT id, title, image_url, mobile_image_url, link_url, sort_order
      FROM banners
      WHERE status = 'active'
        AND (start_at IS NULL OR start_at <= ?)
        AND (end_at IS NULL OR end_at >= ?)
      ORDER BY sort_order ASC, created_at DESC;
    `;
    const result = await db.prepare(sql).bind(now, now).all();
    return result?.results || [];
  }
}
