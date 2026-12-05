/**
 * Service xử lý nghiệp vụ Quản lý Người dùng & Phân quyền cho Admin (Admin Users Service).
 *
 * Tiêu chuẩn bảo mật:
 * - Tuyệt đối không trả về password_hash hoặc password_salt qua bất kỳ endpoint nào.
 * - Khi khóa tài khoản (banned/inactive) hoặc đổi vai trò (role), lập tức thu hồi toàn bộ session làm việc trong D1.
 * - Quản lý Role cực kỳ nghiêm ngặt: Chỉ super_admin mới có quyền thay đổi role hoặc khóa quản trị viên khác.
 * - Chống tự nâng quyền (Self-escalation protection) và chống xóa Super Admin cuối cùng.
 * - Ghi nhận mọi thay đổi trạng thái và vai trò vào `admin_audit_logs`.
 */

import { UsersRepository } from "../../db/users.repository.js";
import { logAdminAction } from "../../lib/audit.js";
import {
  ValidationError,
  ForbiddenError,
  NotFoundError,
  mapDatabaseFailure,
} from "../../lib/errors.js";
import { sanitizeString } from "../../lib/validation.js";

const VALID_ROLES = new Set(["customer", "seller", "admin", "super_admin"]);
const VALID_STATUSES = new Set(["active", "inactive", "banned"]);

export class AdminUsersService {
  /**
   * Truy vấn danh sách người dùng toàn hệ thống có phân trang và bộ lọc.
   */
  static async listUsers(db, options = {}) {
    try {
      const page = Math.max(1, parseInt(options.page || "1", 10) || 1);
      const limit = Math.min(100, Math.max(1, parseInt(options.limit || "20", 10) || 20));
      const offset = (page - 1) * limit;

      const where = [];
      const params = [];

      if (options.search) {
        const term = `%${sanitizeString(options.search).toLowerCase()}%`;
        where.push("(LOWER(u.username) LIKE ? OR LOWER(u.email) LIKE ? OR LOWER(u.full_name) LIKE ? OR u.phone LIKE ?)");
        params.push(term, term, term, term);
      }

      if (options.role && options.role !== "all") {
        where.push("u.role = ?");
        params.push(options.role);
      }

      if (options.status && options.status !== "all") {
        const st = sanitizeString(options.status).toLowerCase();
        if (st === "suspended" || st === "banned") {
          where.push("(u.status = 'banned' OR u.status = 'suspended')");
        } else if (st === "active") {
          where.push("u.status = 'active'");
        } else if (st === "inactive") {
          where.push("u.status = 'inactive'");
        } else {
          where.push("u.status = ?");
          params.push(st);
        }
      }

      const whereClause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";

      const countSql = `SELECT COUNT(*) AS total FROM users u ${whereClause};`;
      const countRow = await db.prepare(countSql).bind(...params).first();
      const total = Number(countRow?.total || 0);
      const totalPages = Math.max(1, Math.ceil(total / limit));

      const selectSql = `
        SELECT 
          u.id,
          u.username,
          u.email,
          u.full_name,
          u.phone,
          u.avatar_url,
          u.role,
          u.status,
          u.last_login_at,
          u.created_at,
          COUNT(o.id) AS orders_count,
          COALESCE(SUM(CASE WHEN o.payment_status = 'paid' AND o.order_status NOT IN ('refunded', 'cancelled') THEN o.total_amount ELSE 0 END), 0) AS total_spent
        FROM users u
        LEFT JOIN orders o ON u.id = o.user_id
        ${whereClause}
        GROUP BY u.id
        ORDER BY u.created_at DESC, u.id DESC
        LIMIT ? OFFSET ?;
      `;

      const rows = await db.prepare(selectSql).bind(...params, limit, offset).all();
      const list = rows?.results || [];

      return {
        items: list,
        users: list,
        total,
        page,
        limit,
        totalPages,
      };
    } catch (err) {
      throw mapDatabaseFailure(err, "Tải danh sách người dùng");
    }
  }

  /**
   * Lấy chi tiết thông tin tài khoản người dùng, đơn hàng gần đây và số phiên hoạt động.
   */
  static async getUserDetail(db, userId) {
    const user = await db.prepare(`
      SELECT id, username, email, full_name, phone, avatar_url, role, status, email_verified_at, last_login_at, created_at, updated_at
      FROM users
      WHERE id = ?;
    `).bind(userId).first();

    if (!user) {
      throw new NotFoundError("Không tìm thấy người dùng.");
    }

    const recentOrders = await db.prepare(`
      SELECT id, order_code, total_amount, payment_status, order_status, created_at
      FROM orders
      WHERE user_id = ?
      ORDER BY created_at DESC
      LIMIT 5;
    `).bind(userId).all();
    user.recent_orders = recentOrders?.results || [];

    const activeSessionsCount = await db.prepare(`
      SELECT COUNT(*) AS total
      FROM user_sessions
      WHERE user_id = ? AND revoked_at IS NULL AND datetime(expires_at) > datetime('now');
    `).bind(userId).first();
    user.active_sessions_count = Number(activeSessionsCount?.total || 0);

    try {
      const wallet = await db.prepare(
        "SELECT id, balance, currency, status, created_at, updated_at FROM wallet_accounts WHERE user_id = ?;"
      ).bind(userId).first();
      if (wallet) {
        user.wallet = { ...wallet, exists: true };
        user.wallet_exists = true;
      } else {
        user.wallet = { id: null, balance: 0, currency: "VND", status: null, exists: false };
        user.wallet_exists = false;
      }
    } catch {
      user.wallet = { error: "DATABASE_UNAVAILABLE", message: "Không thể truy vấn thông tin ví.", exists: false };
      user.wallet_exists = false;
    }

    try {
      const stats = await db.prepare(`
        SELECT 
          COUNT(id) AS total_orders,
          COALESCE(SUM(CASE WHEN payment_status = 'paid' AND order_status NOT IN ('refunded', 'cancelled') THEN total_amount ELSE 0 END), 0) AS total_spent
        FROM orders
        WHERE user_id = ?;
      `).bind(userId).first();
      user.total_orders = Number(stats?.total_orders || 0);
      user.total_spent = Number(stats?.total_spent || 0);
    } catch {
      user.total_orders = null;
      user.total_spent = null;
    }

    return user;
  }

  /**
   * Cập nhật trạng thái tài khoản người dùng (Active, Inactive, Banned).
   * Khi khóa tài khoản (banned/inactive), lập tức hủy toàn bộ phiên làm việc.
   */
  static async setUserStatus(db, targetUserIdOrOptions, maybeInput, maybeCurrentAdminUser) {
    let targetUserId, status, reason, currentAdminUser;
    if (targetUserIdOrOptions && typeof targetUserIdOrOptions === "object") {
      targetUserId = targetUserIdOrOptions.targetUserId;
      status = targetUserIdOrOptions.status;
      reason = targetUserIdOrOptions.reason;
      currentAdminUser = targetUserIdOrOptions.adminUser || targetUserIdOrOptions.currentAdminUser;
    } else {
      targetUserId = targetUserIdOrOptions;
      status = maybeInput?.status;
      reason = maybeInput?.reason;
      currentAdminUser = maybeCurrentAdminUser;
    }

    if (!currentAdminUser || !currentAdminUser.id) {
      throw new ForbiddenError("Yêu cầu xác thực tài khoản quản trị để cập nhật trạng thái người dùng.");
    }

    // Xác minh vai trò thực tế của quản trị viên từ D1
    const actorRow = await UsersRepository.findById(db, currentAdminUser.id);
    if (!actorRow || actorRow.status !== "active" || (actorRow.role !== "admin" && actorRow.role !== "super_admin")) {
      throw new ForbiddenError("Tài khoản quản trị viên không hợp lệ hoặc đã ngừng hoạt động.");
    }

    const targetUser = await UsersRepository.findById(db, targetUserId);
    if (!targetUser) {
      throw new NotFoundError("Không tìm thấy người dùng cần cập nhật.");
    }

    if (targetUserId === actorRow.id) {
      throw new ForbiddenError("Bạn không thể tự thay đổi trạng thái của tài khoản đang đăng nhập.");
    }

    // Chỉ Super Admin mới có quyền tác động lên tài khoản Admin hoặc Super Admin khác
    if ((targetUser.role === "super_admin" || targetUser.role === "admin") && actorRow.role !== "super_admin") {
      throw new ForbiddenError("Chỉ Super Admin mới có quyền thay đổi trạng thái của tài khoản Quản trị viên.");
    }

    let newStatus = sanitizeString(status)?.toLowerCase();
    if (newStatus === "suspended") newStatus = "banned";
    if (!VALID_STATUSES.has(newStatus)) {
      throw new ValidationError("Trạng thái người dùng không hợp lệ (active, inactive, banned).", { field: "status" });
    }

    if (targetUser.role === "super_admin" && newStatus !== "active") {
      const superAdminCountRow = await db.prepare(
        "SELECT COUNT(*) AS total FROM users WHERE role = 'super_admin' AND status = 'active';"
      ).first();
      if ((superAdminCountRow?.total || 0) <= 1) {
        throw new ValidationError("Không thể khóa Super Admin cuối cùng đang hoạt động của hệ thống.");
      }
    }

    const now = new Date().toISOString();
    const cleanReason = reason ? sanitizeString(reason) : "Quản trị viên cập nhật trạng thái";

    await db.prepare("UPDATE users SET status = ?, updated_at = ? WHERE id = ?;").bind(newStatus, now, targetUserId).run();

    if (newStatus === "banned" || newStatus === "inactive") {
      await db.prepare(
        "UPDATE user_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL;"
      ).bind(now, targetUserId).run();
    }

    await logAdminAction(db, {
      adminUserId: actorRow.id,
      action: "user.status_update",
      resourceType: "user",
      resourceId: targetUserId,
      details: {
        username: targetUser.username,
        old_status: targetUser.status,
        new_status: newStatus,
        reason: cleanReason,
      },
    });

    return await this.getUserDetail(db, targetUserId);
  }

  /**
   * Cập nhật vai trò (Role Management) người dùng.
   */
  static async setUserRole(db, targetUserIdOrOptions, maybeInput, maybeCurrentAdminUser) {
    let targetUserId, role, currentAdminUser;
    if (targetUserIdOrOptions && typeof targetUserIdOrOptions === "object") {
      targetUserId = targetUserIdOrOptions.targetUserId;
      role = targetUserIdOrOptions.role;
      currentAdminUser = targetUserIdOrOptions.adminUser || targetUserIdOrOptions.currentAdminUser;
    } else {
      targetUserId = targetUserIdOrOptions;
      role = maybeInput?.role;
      currentAdminUser = maybeCurrentAdminUser;
    }

    if (!currentAdminUser || !currentAdminUser.id) {
      throw new ForbiddenError("Chỉ Super Admin mới có quyền phân quyền và thay đổi vai trò tài khoản.");
    }

    const actorRow = await UsersRepository.findById(db, currentAdminUser.id);
    if (!actorRow || actorRow.status !== "active" || actorRow.role !== "super_admin") {
      throw new ForbiddenError("Chỉ Super Admin mới có quyền phân quyền và thay đổi vai trò tài khoản.");
    }

    const targetUser = await UsersRepository.findById(db, targetUserId);
    if (!targetUser) {
      throw new NotFoundError("Không tìm thấy người dùng cần phân quyền.");
    }

    const newRole = sanitizeString(role)?.toLowerCase();
    if (!VALID_ROLES.has(newRole)) {
      throw new ValidationError("Vai trò không hợp lệ (customer, admin, super_admin).", { field: "role" });
    }

    // Chống xóa hoặc hạ quyền Super Admin cuối cùng
    if (targetUser.role === "super_admin" && newRole !== "super_admin") {
      const superAdminCountRow = await db.prepare(
        "SELECT COUNT(*) AS total FROM users WHERE role = 'super_admin' AND status = 'active';"
      ).first();
      if ((superAdminCountRow?.total || 0) <= 1) {
        throw new ValidationError("Không thể hạ quyền Super Admin cuối cùng đang hoạt động của hệ thống.");
      }
    }

    // Không cho phép tự đổi role của chính mình
    if (targetUserId === actorRow.id) {
      throw new ForbiddenError("Bạn không thể tự thay đổi vai trò của chính mình để tránh vi phạm phân quyền.");
    }

    const now = new Date().toISOString();
    await db.prepare("UPDATE users SET role = ?, updated_at = ? WHERE id = ?;").bind(newRole, now, targetUserId).run();

    // Thu hồi toàn bộ phiên cũ khi vai trò thay đổi để đảm bảo quyền hạn được cấp lại sạch
    if (targetUser.role !== newRole) {
      await db.prepare(
        "UPDATE user_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL;"
      ).bind(now, targetUserId).run();
    }

    await logAdminAction(db, {
      adminUserId: actorRow.id,
      action: "user.role_change",
      resourceType: "user",
      resourceId: targetUserId,
      details: {
        username: targetUser.username,
        old_role: targetUser.role,
        new_role: newRole,
      },
    });

    return await this.getUserDetail(db, targetUserId);
  }
}
