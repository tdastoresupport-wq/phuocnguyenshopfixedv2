/**
 * Repository thao tác với bảng users và user_sessions trong Cloudflare D1.
 *
 * Mọi truy vấn sử dụng prepared statements với .bind(...) để chống SQL Injection.
 */

import { generateId, sha256 } from "../lib/crypto.js";

export class UsersRepository {
  /**
   * Tạo tài khoản người dùng mới.
   *
   * @param {D1Database} db
   * @param {Object} data
   * @param {string} data.username
   * @param {string} data.email
   * @param {string} data.password_hash
   * @param {string} data.full_name
   * @param {string} [data.phone]
   * @param {string} [data.role='customer']
   * @returns {Promise<Object>}
   */
  static async createUser(db, { username, email, password_hash, full_name, phone = null, role = "customer" }) {
    const id = generateId("usr_");
    const now = new Date().toISOString();

    const sql = `
      INSERT INTO users (id, username, email, password_hash, full_name, phone, role, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
      RETURNING id, username, email, full_name, phone, role, status, created_at, updated_at;
    `;

    const result = await db.prepare(sql).bind(
      id,
      username,
      email,
      password_hash,
      full_name,
      phone,
      role,
      now,
      now,
    ).first();

    return result;
  }

  /**
   * Tìm người dùng theo Email (bao gồm password_hash để xác thực).
   *
   * @param {D1Database} db
   * @param {string} email
   * @returns {Promise<Object|null>}
   */
  static async findByEmail(db, email) {
    const sql = `
      SELECT 
        u.id, u.username, u.email, u.password_hash, u.full_name, u.phone, u.avatar_url,
        CASE 
          WHEN u.role IN ('admin', 'super_admin') THEN u.role
          WHEN sp.status = 'active' THEN 'seller'
          WHEN u.role = 'seller' THEN 'customer'
          ELSE u.role
        END AS role,
        u.status, u.email_verified_at, u.last_login_at, u.created_at,
        sp.status AS seller_status
      FROM users u
      LEFT JOIN seller_profiles sp ON sp.user_id = u.id
      WHERE u.email = ?;
    `;
    return await db.prepare(sql).bind(email).first();
  }

  /**
   * Tìm người dùng theo Username (bao gồm password_hash để xác thực).
   *
   * @param {D1Database} db
   * @param {string} username
   * @returns {Promise<Object|null>}
   */
  static async findByUsername(db, username) {
    const sql = `
      SELECT 
        u.id, u.username, u.email, u.password_hash, u.full_name, u.phone, u.avatar_url,
        CASE 
          WHEN u.role IN ('admin', 'super_admin') THEN u.role
          WHEN sp.status = 'active' THEN 'seller'
          WHEN u.role = 'seller' THEN 'customer'
          ELSE u.role
        END AS role,
        u.status, u.email_verified_at, u.last_login_at, u.created_at,
        sp.status AS seller_status
      FROM users u
      LEFT JOIN seller_profiles sp ON sp.user_id = u.id
      WHERE u.username = ?;
    `;
    return await db.prepare(sql).bind(username).first();
  }

  /**
   * Tìm người dùng theo ID (không bao gồm password_hash để bảo đảm an toàn).
   *
   * @param {D1Database} db
   * @param {string} id
   * @returns {Promise<Object|null>}
   */
  static async findById(db, id) {
    const sql = `
      SELECT 
        u.id, u.username, u.email, u.full_name, u.phone, u.avatar_url,
        CASE 
          WHEN u.role IN ('admin', 'super_admin') THEN u.role
          WHEN sp.status = 'active' THEN 'seller'
          WHEN u.role = 'seller' THEN 'customer'
          ELSE u.role
        END AS role,
        u.status, u.email_verified_at, u.last_login_at, u.created_at, u.updated_at,
        sp.status AS seller_status
      FROM users u
      LEFT JOIN seller_profiles sp ON sp.user_id = u.id
      WHERE u.id = ?;
    `;
    return await db.prepare(sql).bind(id).first();
  }

  /**
   * Tìm người dùng theo ID kèm password_hash (phục vụ đổi mật khẩu hoặc xác minh danh tính).
   *
   * @param {D1Database} db
   * @param {string} id
   * @returns {Promise<Object|null>}
   */
  static async findByIdWithPassword(db, id) {
    const sql = `
      SELECT 
        u.id, u.username, u.email, u.password_hash, u.full_name, u.phone, u.avatar_url,
        CASE 
          WHEN u.role IN ('admin', 'super_admin') THEN u.role
          WHEN sp.status = 'active' THEN 'seller'
          WHEN u.role = 'seller' THEN 'customer'
          ELSE u.role
        END AS role,
        u.status, u.email_verified_at, u.last_login_at, u.created_at,
        sp.status AS seller_status
      FROM users u
      LEFT JOIN seller_profiles sp ON sp.user_id = u.id
      WHERE u.id = ?;
    `;
    return await db.prepare(sql).bind(id).first();
  }

  /**
   * Cập nhật thông tin cá nhân của người dùng (chỉ cho phép họ tên và số điện thoại).
   *
   * @param {D1Database} db
   * @param {string} userId
   * @param {Object} data
   * @param {string} data.full_name
   * @param {string|null} [data.phone]
   * @returns {Promise<Object>}
   */
  static async updateProfile(db, userId, { full_name, phone = null }) {
    const now = new Date().toISOString();
    const sql = `
      UPDATE users
      SET full_name = ?, phone = ?, updated_at = ?
      WHERE id = ?
      RETURNING id, username, email, full_name, phone, avatar_url, role, status, email_verified_at, last_login_at, created_at, updated_at;
    `;
    return await db.prepare(sql).bind(full_name, phone, now, userId).first();
  }

  /**
   * Cập nhật mật khẩu tài khoản.
   *
   * @param {D1Database} db
   * @param {string} userId
   * @param {string} newPasswordHash
   * @returns {Promise<void>}
   */
  static async updatePassword(db, userId, newPasswordHash) {
    const now = new Date().toISOString();
    await db.prepare(
      "UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?;"
    ).bind(newPasswordHash, now, userId).run();
  }

  /**
   * Nâng cấp mật khẩu cơ hội (Opportunistic Rehash CAS) chỉ khi hash hiện tại chưa thay đổi.
   * Ngăn luồng đăng nhập đồng thời hoặc luồng đổi mật khẩu bị ghi đè bởi hash cũ.
   *
   * @param {D1Database} db
   * @param {string} userId
   * @param {string} expectedCurrentHash
   * @param {string} newPasswordHash
   * @returns {Promise<boolean>} true nếu nâng cấp thành công, false nếu hash đã được cập nhật bởi request khác
   */
  static async upgradePasswordHashIfUnchanged(db, userId, expectedCurrentHash, newPasswordHash) {
    const now = new Date().toISOString();
    const res = await db.prepare(
      "UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ? AND password_hash = ?;"
    ).bind(newPasswordHash, now, userId, expectedCurrentHash).run();
    return Number(res?.meta?.changes || 0) > 0;
  }

  /**
   * Cập nhật thời điểm đăng nhập gần nhất.
   *
   * @param {D1Database} db
   * @param {string} userId
   * @returns {Promise<void>}
   */
  static async updateLastLogin(db, userId) {
    const now = new Date().toISOString();
    await db.prepare("UPDATE users SET last_login_at = ?, updated_at = ? WHERE id = ?;").bind(now, now, userId).run();
  }

  /**
   * Tạo phiên làm việc mới (User Session) lưu token_hash.
   *
   * @param {D1Database} db
   * @param {Object} sessionData
   * @param {string} sessionData.user_id
   * @param {string} sessionData.token_hash
   * @param {string} sessionData.expires_at ISO timestamp
   * @returns {Promise<Object>}
   */
  static async createSession(db, sessionData) {
    const userId = sessionData.user_id || sessionData.userId;
    let tokenHash = sessionData.token_hash || sessionData.tokenHash;
    if (!tokenHash && sessionData.sessionToken) {
      tokenHash = await sha256(sessionData.sessionToken);
    }
    const expiresAt = sessionData.expires_at || sessionData.expiresAt;
    const id = generateId("ses_");
    const now = new Date().toISOString();

    const sql = `
      INSERT INTO user_sessions (id, user_id, token_hash, expires_at, created_at, last_used_at)
      VALUES (?, ?, ?, ?, ?, ?)
      RETURNING id, user_id, expires_at, created_at, last_used_at;
    `;

    return await db.prepare(sql).bind(id, userId, tokenHash, expiresAt, now, now).first();
  }

  /**
   * Lấy thông tin phiên làm việc và người dùng tương ứng từ token_hash.
   *
   * @param {D1Database} db
   * @param {string} tokenHash
   * @returns {Promise<Object|null>}
   */
  static async findSessionWithUser(db, tokenHash) {
    const sql = `
      SELECT 
        s.id AS session_id,
        s.user_id,
        s.token_hash,
        s.expires_at,
        s.revoked_at,
        u.id,
        u.username,
        u.email,
        u.full_name,
        u.avatar_url,
        CASE 
          WHEN u.role IN ('admin', 'super_admin') THEN u.role
          WHEN sp.status = 'active' THEN 'seller'
          WHEN u.role = 'seller' THEN 'customer'
          ELSE u.role
        END AS role,
        u.status,
        sp.status AS seller_status
      FROM user_sessions s
      JOIN users u ON s.user_id = u.id
      LEFT JOIN seller_profiles sp ON sp.user_id = u.id
      WHERE s.token_hash = ?;
    `;
    return await db.prepare(sql).bind(tokenHash).first();
  }

  /**
   * Danh sách các phiên đăng nhập đang hoạt động của người dùng.
   *
   * @param {D1Database} db
   * @param {string} userId
   * @param {string} [currentSessionId=null]
   * @returns {Promise<Array<Object>>}
   */
  static async findUserSessions(db, userId, currentSessionId = null) {
    const sql = `
      SELECT 
        id,
        created_at,
        last_used_at,
        expires_at,
        (CASE WHEN id = ? THEN 1 ELSE 0 END) AS is_current
      FROM user_sessions
      WHERE user_id = ? 
        AND revoked_at IS NULL 
        AND datetime(expires_at) > datetime('now')
      ORDER BY last_used_at DESC;
    `;
    const result = await db.prepare(sql).bind(currentSessionId, userId).all();
    return result?.results || [];
  }

  /**
   * Cập nhật thời điểm sử dụng session gần nhất (touch session).
   *
   * @param {D1Database} db
   * @param {string} sessionId
   * @returns {Promise<void>}
   */
  static async touchSession(db, sessionId) {
    const now = new Date().toISOString();
    await db.prepare("UPDATE user_sessions SET last_used_at = ? WHERE id = ?;").bind(now, sessionId).run();
  }

  /**
   * Thu hồi phiên làm việc theo ID.
   *
   * @param {D1Database} db
   * @param {string} sessionId
   * @returns {Promise<void>}
   */
  static async revokeSession(db, sessionId) {
    const now = new Date().toISOString();
    await db.prepare("UPDATE user_sessions SET revoked_at = ? WHERE id = ?;").bind(now, sessionId).run();
  }

  /**
   * Thu hồi một phiên cụ thể có kiểm tra sở hữu userId.
   *
   * @param {D1Database} db
   * @param {string} userId
   * @param {string} sessionId
   * @returns {Promise<boolean>}
   */
  static async revokeSessionById(db, userId, sessionId) {
    const now = new Date().toISOString();
    const result = await db.prepare(
      "UPDATE user_sessions SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL;"
    ).bind(now, sessionId, userId).run();
    return result?.meta?.changes > 0;
  }

  /**
   * Thu hồi tất cả các phiên khác ngoại trừ phiên hiện tại.
   *
   * @param {D1Database} db
   * @param {string} userId
   * @param {string} currentSessionId
   * @returns {Promise<number>}
   */
  static async revokeOtherSessions(db, userId, currentSessionId) {
    const now = new Date().toISOString();
    const result = await db.prepare(
      "UPDATE user_sessions SET revoked_at = ? WHERE user_id = ? AND id != ? AND revoked_at IS NULL;"
    ).bind(now, userId, currentSessionId).run();
    return result?.meta?.changes || 0;
  }

  /**
   * Thu hồi tất cả các phiên làm việc của một người dùng.
   *
   * @param {D1Database} db
   * @param {string} userId
   * @returns {Promise<void>}
   */
  static async revokeAllUserSessions(db, userId) {
    const now = new Date().toISOString();
    await db.prepare("UPDATE user_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL;").bind(now, userId).run();
  }
}
