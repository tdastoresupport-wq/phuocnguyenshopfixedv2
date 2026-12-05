/**
 * Service Báo cáo Thống kê & Xuất dữ liệu (Admin Reports Service).
 *
 * Chức năng:
 * - Thống kê tổng hợp theo múi giờ chuẩn Asia/Ho_Chi_Minh (GMT+7):
 *   Doanh số gộp, Hoàn tiền, Doanh thu ròng, Công nợ ví, Tổng nạp ví, Tình trạng đơn hàng, Cảnh báo tồn kho thấp.
 * - Xuất báo cáo CSV chuẩn quốc tế:
 *   + Chống tấn công thực thi công thức (CSV Formula Injection).
 *   + Tương thích tiếng Việt có dấu trên Microsoft Excel (UTF-8 BOM `\uFEFF`).
 *   + Tuyệt đối không xuất dữ liệu nhạy cảm (mật khẩu, hash, salt, token bí mật, delivery_content).
 */

import { mapDatabaseFailure } from "../../lib/errors.js";

/**
 * Làm sạch và escape một ô dữ liệu trong CSV để chống Formula Injection.
 */
export function sanitizeCsvCell(val) {
  if (val === null || val === undefined) {
    return '""';
  }

  let str = String(val);

  if (/^[=+\-@\t\r]/.test(str)) {
    str = "'" + str;
  }

  const escaped = str.replace(/"/g, '""');
  return `"${escaped}"`;
}

/**
 * Chuyển đổi mảng dữ liệu thành chuỗi CSV hoàn chỉnh có UTF-8 BOM.
 */
export function buildCsv(headers, rows) {
  const headerLine = headers.map(sanitizeCsvCell).join(",");
  const rowLines = rows.map((r) => r.map(sanitizeCsvCell).join(","));

  return "\uFEFF" + [headerLine, ...rowLines].join("\r\n");
}

export class AdminReportsService {
  /**
   * Lấy báo cáo tổng quan kinh doanh (chuẩn Asia/Ho_Chi_Minh).
   */
  static async getSummaryReport(db, options = {}) {
    try {
      const revenueRow = await db
        .prepare(
          `
          SELECT 
            COALESCE(SUM(CASE WHEN payment_status = 'paid' AND order_status NOT IN ('refunded', 'cancelled') THEN total_amount ELSE 0 END), 0) AS net_revenue,
            COALESCE(SUM(CASE WHEN payment_status IN ('paid', 'refunded') THEN total_amount ELSE 0 END), 0) AS gross_paid_sales,
            COALESCE(SUM(CASE WHEN payment_status = 'refunded' OR order_status = 'refunded' THEN total_amount ELSE 0 END), 0) AS refunded_amount,
            COALESCE(SUM(CASE WHEN payment_status = 'paid' AND order_status NOT IN ('refunded', 'cancelled')
                              AND date(datetime(created_at, '+7 hours')) = date(datetime('now', '+7 hours'))
                         THEN total_amount ELSE 0 END), 0) AS today_net_revenue,
            SUM(CASE WHEN payment_status = 'paid' AND order_status NOT IN ('refunded', 'cancelled') THEN 1 ELSE 0 END) AS total_paid_orders,
            SUM(CASE WHEN payment_status = 'refunded' OR order_status = 'refunded' THEN 1 ELSE 0 END) AS refunded_orders_count,
            SUM(CASE WHEN order_status = 'cancelled' THEN 1 ELSE 0 END) AS cancelled_orders_count,
            SUM(CASE WHEN order_status = 'completed' THEN 1 ELSE 0 END) AS completed_orders_count,
            SUM(CASE WHEN order_status = 'pending' THEN 1 ELSE 0 END) AS pending_orders_count
          FROM orders
        `
        )
        .first();

      const [walletLiabilitiesRow, topupVolumeRow, orderStatusesRows, lowStockRows, topProductsRows, customerStats] = await Promise.all([
        db.prepare(`SELECT COALESCE(SUM(balance), 0) AS val FROM wallet_accounts WHERE status = 'active';`).first(),
        db.prepare(`SELECT COALESCE(SUM(received_amount), 0) AS val FROM wallet_topups WHERE status = 'completed';`).first(),
        db.prepare(`SELECT order_status, COUNT(*) AS count FROM orders GROUP BY order_status;`).all(),
        db.prepare(`
          SELECT id, name, sku, stock_quantity, status
          FROM products
          WHERE status IN ('active', 'out_of_stock') AND stock_quantity <= 5
          ORDER BY stock_quantity ASC, name ASC
          LIMIT 20
        `).all(),
        db.prepare(`
          SELECT 
            p.id, p.name, p.sku, p.stock_quantity, p.thumbnail_url,
            COALESCE(SUM(oi.quantity), 0) AS units_sold,
            COALESCE(SUM(oi.total_price), 0) AS total_revenue
          FROM order_items oi
          JOIN orders o ON oi.order_id = o.id
          JOIN products p ON oi.product_id = p.id
          WHERE o.payment_status = 'paid' AND o.order_status NOT IN ('refunded', 'cancelled')
          GROUP BY p.id
          ORDER BY units_sold DESC, total_revenue DESC
          LIMIT 10
        `).all(),
        db.prepare(`
          SELECT 
            COUNT(*) AS total_customers,
            SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active_customers,
            SUM(CASE WHEN status = 'suspended' OR status = 'banned' THEN 1 ELSE 0 END) AS suspended_customers
          FROM users
          WHERE role = 'customer'
        `).first(),
      ]);

      const mappedLowStock = (lowStockRows.results || []).map((row) => ({
        ...row,
        stock_quantity: Number(row.stock_quantity ?? 0),
        inventory_quantity: Number(row.stock_quantity ?? 0),
      }));

      const netRevenue = Number(revenueRow?.net_revenue || 0);
      const grossPaidSales = Number(revenueRow?.gross_paid_sales || 0);
      const refundedAmount = Number(revenueRow?.refunded_amount || 0);

      return {
        reportingTimezone: "Asia/Ho_Chi_Minh",
        revenue: {
          totalRevenue: netRevenue,
          netRevenue,
          grossPaidSales,
          refundedAmount,
          todayNetRevenue: Number(revenueRow?.today_net_revenue || 0),
          paidOrdersCount: Number(revenueRow?.total_paid_orders || 0),
          refundedOrdersCount: Number(revenueRow?.refunded_orders_count || 0),
          cancelledOrdersCount: Number(revenueRow?.cancelled_orders_count || 0),
          completedOrdersCount: Number(revenueRow?.completed_orders_count || 0),
          pendingOrdersCount: Number(revenueRow?.pending_orders_count || 0),
        },
        wallet: {
          walletLiabilities: Number(walletLiabilitiesRow?.val || 0),
          topupVolume: Number(topupVolumeRow?.val || 0),
        },
        orderStatusDistribution: orderStatusesRows.results || [],
        lowStockAlerts: mappedLowStock,
        topSellingProducts: topProductsRows.results || [],
        customers: {
          total_customers: Number(customerStats?.total_customers || 0),
          active_customers: Number(customerStats?.active_customers || 0),
          suspended_customers: Number(customerStats?.suspended_customers || 0),
        },
      };
    } catch (err) {
      throw mapDatabaseFailure(err, "Tải báo cáo tổng quan");
    }
  }

  /**
   * Xuất danh sách đơn hàng sang định dạng CSV an toàn.
   */
  static async exportOrdersCsv(db, options = {}) {
    try {
      const rows = await db
        .prepare(
          `
          SELECT 
            order_code,
            customer_name,
            customer_email,
            customer_phone,
            total_amount,
            payment_method,
            payment_status,
            order_status,
            datetime(created_at, '+7 hours') AS created_at_vn
          FROM orders
          ORDER BY created_at DESC, id DESC
          LIMIT 5000
        `
        )
        .all();

      const headers = [
        "Mã đơn hàng",
        "Khách hàng",
        "Email",
        "Số điện thoại",
        "Tổng tiền (VND)",
        "Phương thức TT",
        "Trạng thái TT",
        "Trạng thái đơn",
        "Thời gian tạo (GMT+7)",
      ];

      const data = (rows.results || []).map((o) => [
        o.order_code,
        o.customer_name,
        o.customer_email,
        o.customer_phone || "",
        o.total_amount,
        o.payment_method,
        o.payment_status,
        o.order_status,
        o.created_at_vn,
      ]);

      return buildCsv(headers, data);
    } catch (err) {
      throw mapDatabaseFailure(err, "Xuất CSV đơn hàng");
    }
  }

  /**
   * Xuất danh sách sản phẩm sang định dạng CSV an toàn.
   */
  static async exportProductsCsv(db, options = {}) {
    try {
      const rows = await db
        .prepare(
          `
          SELECT 
            p.sku,
            p.name,
            c.name AS category_name,
            COALESCE(p.original_price, p.price) AS original_price,
            p.price AS current_price,
            p.stock_quantity,
            p.status,
            datetime(p.created_at, '+7 hours') AS created_at_vn
          FROM products p
          LEFT JOIN categories c ON p.category_id = c.id
          ORDER BY p.created_at DESC, p.id DESC
          LIMIT 5000
        `
        )
        .all();

      const headers = [
        "Mã SKU",
        "Tên sản phẩm",
        "Danh mục",
        "Giá gốc (VND)",
        "Giá bán hiện tại (VND)",
        "Tồn kho",
        "Trạng thái",
        "Ngày tạo (GMT+7)",
      ];

      const data = (rows.results || []).map((p) => [
        p.sku,
        p.name,
        p.category_name || "Chưa phân loại",
        p.original_price,
        p.current_price,
        p.stock_quantity,
        p.status,
        p.created_at_vn,
      ]);

      return buildCsv(headers, data);
    } catch (err) {
      throw mapDatabaseFailure(err, "Xuất CSV sản phẩm");
    }
  }

  /**
   * Xuất danh sách người dùng sang định dạng CSV an toàn (không bao giờ lộ mật khẩu).
   */
  static async exportUsersCsv(db, options = {}) {
    try {
      const rows = await db
        .prepare(
          `
          SELECT 
            username,
            full_name,
            email,
            phone,
            role,
            status,
            datetime(created_at, '+7 hours') AS created_at_vn,
            CASE WHEN last_login_at IS NOT NULL THEN datetime(last_login_at, '+7 hours') ELSE '' END AS last_login_vn
          FROM users
          ORDER BY created_at DESC, id DESC
          LIMIT 5000
        `
        )
        .all();

      const headers = [
        "Tên tài khoản",
        "Họ và tên",
        "Email",
        "Số điện thoại",
        "Vai trò",
        "Trạng thái",
        "Ngày đăng ký (GMT+7)",
        "Đăng nhập gần nhất (GMT+7)",
      ];

      const data = (rows.results || []).map((u) => [
        u.username,
        u.full_name || "",
        u.email,
        u.phone || "",
        u.role,
        u.status,
        u.created_at_vn,
        u.last_login_vn || "",
      ]);

      return buildCsv(headers, data);
    } catch (err) {
      throw mapDatabaseFailure(err, "Xuất CSV người dùng");
    }
  }
}
