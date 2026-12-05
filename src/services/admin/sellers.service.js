/**
 * Service Quản lý Seller dành cho Admin (Admin Sellers Service).
 *
 * Chức năng:
 * - Xem danh sách tài khoản Seller, phân trang, tìm kiếm.
 * - Cấp quyền Seller cho tài khoản Customer.
 * - Thu hồi quyền Seller về Customer (giữ nguyên đơn cũ, lập tức thu hồi phiên).
 * - Khóa / Tạm dừng quyền Seller (status = 'suspended').
 * - Thống kê bán sỉ thực tế từ D1: Tổng Seller, Tổng đơn sỉ, Doanh thu sỉ, Lượng hàng đã bán.
 * - Ghi audit log đầy đủ cho mọi thao tác cấp/thu hồi/khóa.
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

export class AdminSellersService {
  /**
   * Truy vấn danh sách Seller có phân trang, tìm kiếm và thống kê đơn sỉ.
   */
  static async listSellers(db, options = {}) {
    try {
      const page = Math.max(1, parseInt(options.page || "1", 10) || 1);
      const limit = Math.min(100, Math.max(1, parseInt(options.limit || "20", 10) || 20));
      const offset = (page - 1) * limit;

      const where = ["(sp.status IS NOT NULL OR u.role = 'seller')"];
      const params = [];

      if (options.search) {
        const term = `%${sanitizeString(options.search).toLowerCase()}%`;
        where.push("(LOWER(u.username) LIKE ? OR LOWER(u.email) LIKE ? OR LOWER(u.full_name) LIKE ? OR u.id LIKE ?)");
        params.push(term, term, term, term);
      }

      if (options.status && options.status !== "all") {
        const st = sanitizeString(options.status).toLowerCase();
        if (st === "suspended" || st === "banned") {
          where.push("(sp.status = 'suspended' OR u.status = 'banned')");
        } else if (st === "active") {
          where.push("(sp.status = 'active' OR (sp.user_id IS NULL AND u.role = 'seller')) AND u.status = 'active'");
        }
      }

      const whereClause = `WHERE ${where.join(" AND ")}`;

      const countSql = `
        SELECT COUNT(u.id) AS total
        FROM users u
        LEFT JOIN seller_profiles sp ON u.id = sp.user_id
        ${whereClause};
      `;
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
          u.status AS account_status,
          COALESCE(sp.status, 'active') AS seller_status,
          COALESCE(sp.granted_at, u.created_at) AS granted_at,
          sp.granted_by,
          sp.revoked_at,
          sp.notes,
          u.last_login_at,
          u.created_at,
          COUNT(DISTINCT o.id) AS total_wholesale_orders,
          COALESCE(SUM(CASE WHEN o.payment_status = 'paid' AND o.order_status NOT IN ('refunded', 'cancelled') THEN o.total_amount ELSE 0 END), 0) AS total_wholesale_spent,
          COALESCE(SUM(CASE WHEN o.payment_status = 'paid' AND o.order_status NOT IN ('refunded', 'cancelled') THEN oi.quantity ELSE 0 END), 0) AS total_items_bought
        FROM users u
        LEFT JOIN seller_profiles sp ON u.id = sp.user_id
        LEFT JOIN orders o ON u.id = o.user_id AND o.order_channel = 'wholesale'
        LEFT JOIN order_items oi ON o.id = oi.order_id
        ${whereClause}
        GROUP BY u.id
        ORDER BY sp.granted_at DESC, u.created_at DESC
        LIMIT ? OFFSET ?;
      `;

      const rows = await db.prepare(selectSql).bind(...params, limit, offset).all();
      const items = rows?.results || [];

      return {
        items,
        sellers: items,
        total,
        page,
        limit,
        totalPages,
      };
    } catch (err) {
      throw mapDatabaseFailure(err, "Tải danh sách Seller");
    }
  }

  /**
   * Xem chi tiết một Seller, thông tin nhập hàng và lịch sử.
   */
  static async getSellerDetail(db, userId) {
    const user = await UsersRepository.findById(db, userId);
    if (!user) {
      throw new NotFoundError("Không tìm thấy người dùng yêu cầu.");
    }

    const profile = await db.prepare(`
      SELECT 
        sp.granted_at,
        sp.granted_by,
        sp.revoked_at,
        COALESCE(sp.status, 'active') AS seller_status,
        sp.notes,
        grantor.username AS granted_by_username
      FROM seller_profiles sp
      LEFT JOIN users grantor ON sp.granted_by = grantor.id
      WHERE sp.user_id = ?;
    `).bind(userId).first();

    const stats = await db.prepare(`
      SELECT 
        COUNT(DISTINCT o.id) AS total_wholesale_orders,
        COALESCE(SUM(CASE WHEN o.payment_status = 'paid' AND o.order_status NOT IN ('refunded', 'cancelled') THEN o.total_amount ELSE 0 END), 0) AS total_wholesale_spent,
        COALESCE(SUM(CASE WHEN o.payment_status = 'paid' AND o.order_status NOT IN ('refunded', 'cancelled') THEN oi.quantity ELSE 0 END), 0) AS total_items_bought,
        COALESCE(SUM(CASE WHEN o.payment_status = 'unpaid' AND o.order_status = 'pending' THEN 1 ELSE 0 END), 0) AS pending_orders
      FROM orders o
      LEFT JOIN order_items oi ON o.id = oi.order_id
      WHERE o.user_id = ? AND o.order_channel = 'wholesale';
    `).bind(userId).first();

    // Lịch sử cấp / thu hồi quyền từ audit logs
    const auditLogs = await db.prepare(`
      SELECT 
        al.id,
        al.action,
        al.details_json AS details,
        al.created_at,
        u.username AS admin_username
      FROM admin_audit_logs al
      LEFT JOIN users u ON al.admin_user_id = u.id
      WHERE al.resource_type = 'seller' AND al.resource_id = ?
      ORDER BY al.created_at DESC
      LIMIT 20;
    `).bind(userId).all();

    // Danh sách đơn hàng sỉ gần đây
    const recentOrders = await db.prepare(`
      SELECT 
        id,
        order_code,
        subtotal,
        total_amount,
        payment_method,
        payment_status,
        order_status,
        created_at
      FROM orders
      WHERE user_id = ? AND order_channel = 'wholesale'
      ORDER BY created_at DESC
      LIMIT 10;
    `).bind(userId).all();

    return {
      user: {
        id: user.id,
        username: user.username,
        email: user.email,
        full_name: user.full_name,
        phone: user.phone,
        avatar_url: user.avatar_url,
        role: user.role,
        status: user.status,
        created_at: user.created_at,
      },
      seller_profile: profile || {
        granted_at: user.created_at,
        granted_by: null,
        revoked_at: null,
        seller_status: user.role === "seller" ? "active" : "inactive",
        notes: null,
        granted_by_username: null,
      },
      stats: {
        total_wholesale_orders: Number(stats?.total_wholesale_orders || 0),
        total_wholesale_spent: Number(stats?.total_wholesale_spent || 0),
        total_items_bought: Number(stats?.total_items_bought || 0),
        total_orders: Number(stats?.total_wholesale_orders || 0),
        total_spent: Number(stats?.total_wholesale_spent || 0),
        total_units: Number(stats?.total_items_bought || 0),
        pending_orders: Number(stats?.pending_orders || 0),
      },
      recent_orders: recentOrders?.results || [],
      audit_history: (auditLogs?.results || []).map((log) => {
        let details = {};
        try {
          details = typeof log.details === "string" ? JSON.parse(log.details) : (log.details || {});
        } catch {}
        return {
          id: log.id,
          action: log.action,
          admin_username: log.admin_username,
          details,
          created_at: log.created_at,
        };
      }),
    };
  }

  /**
   * Cấp quyền Seller cho tài khoản Customer.
   */
  static async grantSellerRole(db, { targetUserId, notes, adminUser }) {
    if (!adminUser || !adminUser.id) {
      throw new ForbiddenError("Yêu cầu quyền quản trị viên.");
    }

    const actor = await UsersRepository.findById(db, adminUser.id);
    if (!actor || actor.status !== "active" || (actor.role !== "admin" && actor.role !== "super_admin")) {
      throw new ForbiddenError("Yêu cầu quyền quản trị viên.");
    }

    const target = await UsersRepository.findById(db, targetUserId);
    if (!target) {
      throw new NotFoundError("Không tìm thấy người dùng cần cấp quyền.");
    }

    if (target.id === actor.id) {
      throw new ForbiddenError("Bạn không thể tự cấp quyền Seller cho tài khoản của chính mình.");
    }

    if (target.role === "admin" || target.role === "super_admin") {
      throw new ValidationError("Không thể chuyển đổi tài khoản Quản trị viên sang Seller qua chức năng này.");
    }

    const now = new Date().toISOString();
    const cleanNotes = notes ? sanitizeString(notes) : "Cấp quyền Seller bởi Quản trị viên";

    await db.batch([
      // 1. Cập nhật ngày cập nhật users (seller_profiles là nguồn lưu trữ quyền sỉ an toàn)
      db.prepare("UPDATE users SET updated_at = ? WHERE id = ?;").bind(now, targetUserId),

      // 2. Tạo hoặc kích hoạt lại seller_profiles
      db.prepare(`
        INSERT INTO seller_profiles (user_id, granted_by, granted_at, revoked_at, status, notes, updated_at)
        VALUES (?, ?, ?, NULL, 'active', ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET
          granted_by = excluded.granted_by,
          granted_at = excluded.granted_at,
          revoked_at = NULL,
          status = 'active',
          notes = excluded.notes,
          updated_at = excluded.updated_at;
      `).bind(targetUserId, actor.id, now, cleanNotes, now),

      // 3. Thu hồi session cũ để cấp mới role trong phiên tiếp theo
      db.prepare("UPDATE user_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL;").bind(now, targetUserId),
    ]);

    await logAdminAction(db, {
      adminUserId: actor.id,
      action: "seller.grant",
      resourceType: "seller",
      resourceId: targetUserId,
      details: {
        username: target.username,
        email: target.email,
        old_role: target.role,
        new_role: "seller",
        notes: cleanNotes,
      },
    });

    return await this.getSellerDetail(db, targetUserId);
  }

  /**
   * Thu hồi quyền Seller về Customer.
   * Chặn ngay các thao tác Seller tiếp theo, không xóa dữ liệu đơn hàng cũ.
   */
  static async revokeSellerRole(db, { targetUserId, reason, adminUser }) {
    if (!adminUser || !adminUser.id) {
      throw new ForbiddenError("Yêu cầu quyền quản trị viên.");
    }

    const actor = await UsersRepository.findById(db, adminUser.id);
    if (!actor || actor.status !== "active" || (actor.role !== "admin" && actor.role !== "super_admin")) {
      throw new ForbiddenError("Yêu cầu quyền quản trị viên.");
    }

    const target = await UsersRepository.findById(db, targetUserId);
    if (!target) {
      throw new NotFoundError("Không tìm thấy người dùng cần thu hồi quyền.");
    }

    if (target.id === actor.id) {
      throw new ForbiddenError("Bạn không thể tự thu hồi quyền Seller của chính mình.");
    }

    const now = new Date().toISOString();
    const cleanReason = reason ? sanitizeString(reason) : "Thu hồi quyền Seller bởi Quản trị viên";

    await db.batch([
      // 1. Cập nhật ngày cập nhật users
      db.prepare("UPDATE users SET updated_at = ? WHERE id = ?;").bind(now, targetUserId),

      // 2. Đánh dấu profile seller bị thu hồi
      db.prepare(`
        UPDATE seller_profiles
        SET status = 'suspended',
            revoked_at = ?,
            notes = ?,
            updated_at = ?
        WHERE user_id = ?;
      `).bind(now, cleanReason, now, targetUserId),

      // 3. Hủy bỏ các giỏ hàng sỉ đang mở
      db.prepare("UPDATE seller_carts SET status = 'abandoned', updated_at = ? WHERE user_id = ? AND status = 'active';").bind(now, targetUserId),

      // 4. Thu hồi toàn bộ session làm việc để có hiệu lực ngay lập tức
      db.prepare("UPDATE user_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL;").bind(now, targetUserId),
    ]);

    await logAdminAction(db, {
      adminUserId: actor.id,
      action: "seller.revoke",
      resourceType: "seller",
      resourceId: targetUserId,
      details: {
        username: target.username,
        email: target.email,
        old_role: target.role,
        new_role: "customer",
        reason: cleanReason,
      },
    });

    return await this.getSellerDetail(db, targetUserId);
  }

  /**
   * Khóa / Mở khóa quyền truy cập Seller (Tạm dừng quyền sỉ mà không đổi role hoặc đổi trạng thái seller_profiles).
   */
  static async setSellerStatus(db, { targetUserId, status, reason, adminUser }) {
    if (!adminUser || !adminUser.id) {
      throw new ForbiddenError("Yêu cầu quyền quản trị viên.");
    }

    const actor = await UsersRepository.findById(db, adminUser.id);
    if (!actor || actor.status !== "active" || (actor.role !== "admin" && actor.role !== "super_admin")) {
      throw new ForbiddenError("Yêu cầu quyền quản trị viên.");
    }

    const cleanStatus = sanitizeString(status)?.toLowerCase();
    if (cleanStatus !== "active" && cleanStatus !== "suspended") {
      throw new ValidationError("Trạng thái Seller không hợp lệ (active, suspended).", { field: "status" });
    }

    const target = await UsersRepository.findById(db, targetUserId);
    if (!target) {
      throw new NotFoundError("Không tìm thấy tài khoản Seller.");
    }

    const now = new Date().toISOString();
    const cleanReason = reason ? sanitizeString(reason) : "Cập nhật trạng thái Seller";

    await db.prepare(`
      INSERT INTO seller_profiles (user_id, granted_by, granted_at, status, notes, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET
        status = excluded.status,
        notes = excluded.notes,
        updated_at = excluded.updated_at;
    `).bind(targetUserId, actor.id, now, cleanStatus, cleanReason, now).run();

    if (cleanStatus === "suspended") {
      // Hủy session để chặn thao tác sỉ ngay
      await db.prepare("UPDATE user_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL;").bind(now, targetUserId).run();
    }

    await logAdminAction(db, {
      adminUserId: actor.id,
      action: "seller.status_update",
      resourceType: "seller",
      resourceId: targetUserId,
      details: {
        username: target.username,
        status: cleanStatus,
        reason: cleanReason,
      },
    });

    return await this.getSellerDetail(db, targetUserId);
  }

  /**
   * Thống kê tổng hợp toàn bộ phân hệ Bán Sỉ (Seller Analytics).
   */
  static async getSellerAnalytics(db) {
    try {
      // 1. Tổng số seller
      const sellerCountRow = await db.prepare(`
        SELECT COUNT(DISTINCT u.id) AS total
        FROM users u
        LEFT JOIN seller_profiles sp ON u.id = sp.user_id
        WHERE sp.status = 'active' OR u.role = 'seller';
      `).first();
      const totalSellers = Number(sellerCountRow?.total || 0);

      // 2. Tổng đơn sỉ, doanh thu sỉ, lượng hàng đã bán
      const ordersStatsRow = await db.prepare(`
        SELECT 
          COUNT(DISTINCT o.id) AS total_orders,
          COALESCE(SUM(CASE WHEN o.payment_status = 'paid' AND o.order_status NOT IN ('refunded', 'cancelled') THEN o.total_amount ELSE 0 END), 0) AS total_revenue,
          COALESCE(SUM(CASE WHEN o.payment_status = 'paid' AND o.order_status NOT IN ('refunded', 'cancelled') THEN oi.quantity ELSE 0 END), 0) AS total_items_sold
        FROM orders o
        LEFT JOIN order_items oi ON o.id = oi.order_id
        WHERE o.order_channel = 'wholesale';
      `).first();

      const totalWholesaleOrders = Number(ordersStatsRow?.total_orders || 0);
      const totalWholesaleRevenue = Number(ordersStatsRow?.total_revenue || 0);
      const totalItemsSold = Number(ordersStatsRow?.total_items_sold || 0);

      // 3. Top sản phẩm sỉ bán chạy
      const topProductsRows = await db.prepare(`
        SELECT 
          p.id,
          p.name,
          p.sku,
          COUNT(DISTINCT o.id) AS order_count,
          SUM(oi.quantity) AS total_quantity,
          SUM(oi.total_price) AS total_sales
        FROM order_items oi
        JOIN orders o ON oi.order_id = o.id
        JOIN products p ON oi.product_id = p.id
        WHERE o.order_channel = 'wholesale' AND o.payment_status = 'paid'
        GROUP BY p.id
        ORDER BY total_quantity DESC
        LIMIT 5;
      `).all();

      // 4. Sản phẩm sỉ tồn kho thấp (stock_quantity < 50 hoặc hết hàng)
      const lowStockRows = await db.prepare(`
        SELECT id, name, sku, stock_quantity, status
        FROM products
        WHERE channel IN ('wholesale', 'both') AND (stock_quantity < 50 OR status = 'out_of_stock')
        ORDER BY stock_quantity ASC
        LIMIT 5;
      `).all();

      return {
        total_sellers: totalSellers,
        total_wholesale_orders: totalWholesaleOrders,
        total_wholesale_revenue: totalWholesaleRevenue,
        total_items_sold: totalItemsSold,
        top_products: topProductsRows?.results || [],
        low_stock_products: lowStockRows?.results || [],
      };
    } catch (err) {
      throw mapDatabaseFailure(err, "Tải số liệu phân tích bán sỉ");
    }
  }
}
