/**
 * Service xử lý số liệu thống kê Dashboard Quản trị (Admin Dashboard Service).
 *
 * Tiêu chuẩn tài chính (Asia/Ho_Chi_Minh UTC+7):
 * - Doanh thu thực nhận (Net Revenue): chỉ tính `payment_status = 'paid' AND order_status NOT IN ('refunded', 'cancelled')`.
 *   Nếu đã có mốc reset (`dashboard_net_resets`) và cột `paid_at`, bổ sung điều kiện `paid_at >= latest_reset_at`.
 * - Doanh số gộp đã thu (Gross Paid Sales): `payment_status IN ('paid', 'refunded')`.
 * - Giá trị hoàn tiền (Refunded Amount): `payment_status = 'refunded' OR order_status = 'refunded'`.
 * - Tồn kho sản phẩm bán chạy:
 *   + Sản phẩm key_pool: đếm số key `available` trong `product_key_inventory`.
 *   + Sản phẩm blindbox_pool: đếm số link `available` trong `product_blindbox_items`.
 *   + Sản phẩm static/khác: giữ nguyên `stock_quantity`.
 * - Tuyệt đối không nuốt lỗi cơ sở dữ liệu thành số 0 giả (Fail Closed).
 */

import { mapDatabaseFailure } from "../../lib/errors.js";
import { checkDatabaseSchemaHealth } from "../../lib/database-health.js";

export class AdminDashboardService {
  /**
   * Lấy toàn bộ chỉ số KPI tổng hợp thực tế từ D1 theo múi giờ Asia/Ho_Chi_Minh (+7 hours).
   */
  static async getOverviewKpis(db) {
    try {
      // 1. Kiểm tra an toàn sự tồn tại của bảng dashboard_net_resets và cột orders.paid_at
      let latestReset = null;
      let hasNetResetsTable = false;
      let hasPaidAtColumn = false;

      try {
        const tableCheck = await db.prepare(
          "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'dashboard_net_resets';"
        ).first();
        hasNetResetsTable = Boolean(tableCheck?.ok || (tableCheck && Object.values(tableCheck)[0] === 1));
      } catch {
        hasNetResetsTable = false;
      }

      if (hasNetResetsTable) {
        try {
          const pragmaCols = await db.prepare("PRAGMA table_info(orders);").all();
          hasPaidAtColumn = (pragmaCols?.results || []).some((c) => c.name === "paid_at");
        } catch {
          hasPaidAtColumn = false;
        }

        try {
          latestReset = await db.prepare(`
            SELECT r.id, r.reset_at, r.net_before_reset, r.reason,
                   u.email AS performed_by_email, u.full_name AS performed_by_name
            FROM dashboard_net_resets r
            LEFT JOIN users u ON r.performed_by = u.id
            ORDER BY r.reset_at DESC, r.id DESC
            LIMIT 1;
          `).first();
        } catch {
          latestReset = null;
        }
      }

      const canFilterByReset = hasNetResetsTable && hasPaidAtColumn && latestReset && latestReset.reset_at;
      const netCondition = canFilterByReset
        ? "payment_status = 'paid' AND order_status NOT IN ('refunded', 'cancelled') AND paid_at >= ?"
        : "payment_status = 'paid' AND order_status NOT IN ('refunded', 'cancelled')";
      const netParams = canFilterByReset ? [latestReset.reset_at] : [];

      const [orderSummaryRow, netRow, totalCustomersRow, activeProductsRow, walletLiabilitiesRow, topupVolumeRow] = await Promise.all([
        db.prepare(`
          SELECT
            COUNT(*) AS total_orders,
            COALESCE(SUM(CASE WHEN payment_status IN ('paid', 'refunded') THEN total_amount ELSE 0 END), 0) AS gross_paid_sales,
            COALESCE(SUM(CASE WHEN payment_status = 'refunded' OR order_status = 'refunded' THEN total_amount ELSE 0 END), 0) AS refunded_amount,
            COALESCE(SUM(CASE WHEN payment_status = 'paid' AND order_status NOT IN ('refunded', 'cancelled')
                              AND date(datetime(created_at, '+7 hours')) = date(datetime('now', '+7 hours'))
                         THEN total_amount ELSE 0 END), 0) AS revenue_today,
            COALESCE(SUM(CASE WHEN payment_status = 'paid' AND order_status NOT IN ('refunded', 'cancelled')
                              AND strftime('%Y-%m', datetime(created_at, '+7 hours')) = strftime('%Y-%m', datetime('now', '+7 hours'))
                         THEN total_amount ELSE 0 END), 0) AS revenue_month,
            SUM(CASE WHEN payment_status = 'paid' AND order_status NOT IN ('refunded', 'cancelled') THEN 1 ELSE 0 END) AS paid_orders,
            SUM(CASE WHEN payment_status = 'refunded' OR order_status = 'refunded' THEN 1 ELSE 0 END) AS refunded_orders,
            SUM(CASE WHEN order_status = 'processing' THEN 1 ELSE 0 END) AS processing_orders,
            SUM(CASE WHEN order_status = 'completed' THEN 1 ELSE 0 END) AS completed_orders,
            SUM(CASE WHEN order_status = 'cancelled' THEN 1 ELSE 0 END) AS cancelled_orders,
            SUM(CASE WHEN order_status = 'pending' OR (payment_status = 'unpaid' AND order_status != 'cancelled') THEN 1 ELSE 0 END) AS pending_orders
          FROM orders;
        `).first(),
        db.prepare(`
          SELECT COALESCE(SUM(total_amount), 0) AS net_revenue
          FROM orders
          WHERE ${netCondition};
        `).bind(...netParams).first(),
        db.prepare("SELECT COUNT(*) AS val FROM users WHERE role = 'customer';").first(),
        db.prepare("SELECT COUNT(*) AS val FROM products WHERE status = 'active';").first(),
        db.prepare("SELECT COALESCE(SUM(balance), 0) AS val FROM wallet_accounts WHERE status = 'active';").first(),
        db.prepare("SELECT COALESCE(SUM(received_amount), 0) AS val FROM wallet_topups WHERE status = 'completed';").first(),
      ]);

      const netRevenue = Number(netRow?.net_revenue || 0);
      const grossPaidSales = Number(orderSummaryRow?.gross_paid_sales || 0);
      const refundedAmount = Number(orderSummaryRow?.refunded_amount || 0);
      const revenueToday = Number(orderSummaryRow?.revenue_today || 0);
      const revenueMonth = Number(orderSummaryRow?.revenue_month || 0);
      const totalOrders = Number(orderSummaryRow?.total_orders || 0);
      const paidOrders = Number(orderSummaryRow?.paid_orders || 0);
      const refundedOrders = Number(orderSummaryRow?.refunded_orders || 0);
      const processingOrders = Number(orderSummaryRow?.processing_orders || 0);
      const completedOrders = Number(orderSummaryRow?.completed_orders || 0);
      const cancelledOrders = Number(orderSummaryRow?.cancelled_orders || 0);
      const pendingOrders = Number(orderSummaryRow?.pending_orders || 0);
      const totalCustomers = Number(totalCustomersRow?.val || 0);
      const activeProducts = Number(activeProductsRow?.val || 0);
      const walletLiabilities = Number(walletLiabilitiesRow?.val || 0);
      const topupVolume = Number(topupVolumeRow?.val || 0);

      const latestNetReset = latestReset
        ? {
            id: latestReset.id,
            reset_at: latestReset.reset_at,
            resetAt: latestReset.reset_at,
            net_before_reset: Number(latestReset.net_before_reset || 0),
            netBeforeReset: Number(latestReset.net_before_reset || 0),
            performed_by: latestReset.performed_by_name || latestReset.performed_by_email || latestReset.performed_by,
            performedBy: latestReset.performed_by_name || latestReset.performed_by_email || latestReset.performed_by,
            reason: latestReset.reason,
          }
        : null;

      const netResetAvailable = Boolean(hasNetResetsTable && hasPaidAtColumn);
      const netResetDisabledReason = !hasNetResetsTable
        ? "Cơ sở dữ liệu chưa áp dụng migration 0019 (thiếu bảng dashboard_net_resets)."
        : (!hasPaidAtColumn
          ? "Cơ sở dữ liệu chưa áp dụng migration 0019 (thiếu cột orders.paid_at)."
          : null);

      return {
        reporting_timezone: "Asia/Ho_Chi_Minh",
        schema_ready_for_net_reset: netResetAvailable,
        net_reset_available: netResetAvailable,
        net_reset_disabled_reason: netResetDisabledReason,
        total_revenue: netRevenue,
        totalRevenue: netRevenue,
        net_revenue: netRevenue,
        netRevenue,
        gross_paid_sales: grossPaidSales,
        grossPaidSales,
        total_gross_sales: grossPaidSales,
        totalGrossSales: grossPaidSales,
        refunded_amount: refundedAmount,
        refundedAmount,
        revenue_today: revenueToday,
        todayRevenue: revenueToday,
        revenue_month: revenueMonth,
        monthRevenue: revenueMonth,
        total_orders: totalOrders,
        totalOrders,
        paid_orders: paidOrders,
        paidOrders,
        refunded_orders: refundedOrders,
        refundedOrders,
        processing_orders: processingOrders,
        processingOrders,
        completed_orders: completedOrders,
        completedOrders,
        cancelled_orders: cancelledOrders,
        cancelledOrders,
        pending_orders: pendingOrders,
        pendingOrders,
        total_customers: totalCustomers,
        totalCustomers,
        active_products: activeProducts,
        activeProducts,
        wallet_liabilities: walletLiabilities,
        walletLiabilities,
        topup_volume: topupVolume,
        topupVolume,
        latest_net_reset: latestNetReset,
        latestNetReset,
      };
    } catch (err) {
      throw mapDatabaseFailure(err, "Tải chỉ số Dashboard");
    }
  }

  /**
   * Lấy dữ liệu biểu đồ doanh thu theo chu kỳ thời gian (Asia/Ho_Chi_Minh GMT+7).
   */
  static async getRevenueTrend(db, range = "7d") {
    try {
      let offsetModifier = "-7 days";
      if (range === "30d" || range === "month") offsetModifier = "-30 days";
      else if (range === "today") offsetModifier = "-1 days";

      const sql = `
        SELECT 
          date(datetime(created_at, '+7 hours')) AS date,
          COALESCE(SUM(CASE WHEN payment_status = 'paid' AND order_status NOT IN ('refunded', 'cancelled') THEN total_amount ELSE 0 END), 0) AS revenue,
          COUNT(id) AS orders_count
        FROM orders
        WHERE datetime(created_at, '+7 hours') >= datetime('now', '+7 hours', ?)
        GROUP BY date(datetime(created_at, '+7 hours'))
        ORDER BY date(datetime(created_at, '+7 hours')) ASC;
      `;

      const result = await db.prepare(sql).bind(offsetModifier).all();
      return result?.results || [];
    } catch (err) {
      throw mapDatabaseFailure(err, "Tải biểu đồ doanh thu");
    }
  }

  /**
   * Lấy danh sách 10 đơn hàng mới nhất (Hỗ trợ toàn bộ trạng thái đơn và thanh toán).
   */
  static async getRecentOrders(db) {
    try {
      const sql = `
        SELECT 
          id, 
          order_code, 
          customer_name, 
          customer_email, 
          total_amount, 
          payment_method, 
          payment_status, 
          order_status, 
          created_at
        FROM orders
        ORDER BY created_at DESC, id DESC
        LIMIT 10;
      `;
      const result = await db.prepare(sql).all();
      return result?.results || [];
    } catch (err) {
      throw mapDatabaseFailure(err, "Tải đơn hàng gần đây");
    }
  }

  /**
   * Lấy top 5 sản phẩm bán chạy nhất dựa trên lịch sử giao dịch thực tế (kèm tồn kho thật).
   * - Sản phẩm key_pool: Đếm số bản ghi status = 'available' trong product_key_inventory.
   * - Sản phẩm blindbox_pool: Đếm số bản ghi status = 'available' trong product_blindbox_items.
   * - Sản phẩm static/khác: Sử dụng stock_quantity.
   */
  static async getBestSellingProducts(db) {
    try {
      // 1. Phân nhóm doanh số theo oi.product_id để tránh nhân đôi khi một đơn có nhiều order_items
      const sql = `
        SELECT 
          p.id,
          p.sku,
          p.name,
          p.slug,
          p.price,
          p.stock_quantity,
          p.status,
          p.thumbnail_url,
          COALESCE(sales.total_sold, 0) AS total_sold,
          COALESCE(sales.total_revenue, 0) AS total_revenue
        FROM products p
        LEFT JOIN (
          SELECT 
            oi.product_id,
            COALESCE(SUM(oi.quantity), 0) AS total_sold,
            COALESCE(SUM(oi.total_price), 0) AS total_revenue
          FROM order_items oi
          JOIN orders o ON oi.order_id = o.id
          WHERE o.payment_status = 'paid' AND o.order_status NOT IN ('refunded', 'cancelled')
          GROUP BY oi.product_id
        ) sales ON p.id = sales.product_id
        ORDER BY total_sold DESC, total_revenue DESC, p.created_at DESC
        LIMIT 5;
      `;
      const result = await db.prepare(sql).all();
      const products = result?.results || [];

      // 2. Kiểm tra sự tồn tại của các bảng kho key / blindbox
      let hasKeyTable = false;
      let hasBlindboxTable = false;
      try {
        const checkMaster = await db.prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('product_key_inventory', 'product_blindbox_items');"
        ).all();
        const names = new Set((checkMaster?.results || []).map((r) => r.name));
        hasKeyTable = names.has("product_key_inventory");
        hasBlindboxTable = names.has("product_blindbox_items");
      } catch {
        hasKeyTable = false;
        hasBlindboxTable = false;
      }

      // 3. Tính toán tồn kho thực tế chính xác
      const enriched = await Promise.all(
        products.map(async (p) => {
          let realStock = Number(p.stock_quantity || 0);
          let deliveryMode = "static";

          try {
            const dmRow = await db.prepare("SELECT delivery_mode FROM products WHERE id = ?;").bind(p.id).first();
            if (dmRow?.delivery_mode) deliveryMode = dmRow.delivery_mode;
          } catch {}

          if (deliveryMode === "key_pool" && hasKeyTable) {
            try {
              const countRow = await db.prepare(
                "SELECT COUNT(*) AS cnt FROM product_key_inventory WHERE product_id = ? AND status = 'available';"
              ).bind(p.id).first();
              realStock = Number(countRow?.cnt || 0);
            } catch {}
          } else if (deliveryMode === "blindbox_pool" && hasBlindboxTable) {
            try {
              const countRow = await db.prepare(
                "SELECT COUNT(*) AS cnt FROM product_blindbox_items WHERE product_id = ? AND status = 'available';"
              ).bind(p.id).first();
              realStock = Number(countRow?.cnt || 0);
            } catch {}
          }

          return {
            ...p,
            delivery_mode: deliveryMode,
            stock_quantity: realStock,
            real_stock: realStock,
            inventory_quantity: realStock,
          };
        })
      );

      return enriched;
    } catch (err) {
      throw mapDatabaseFailure(err, "Tải sản phẩm bán chạy");
    }
  }

  /**
   * Gom toàn bộ dữ liệu cần thiết cho màn hình Admin Dashboard với cơ chế cô lập lỗi an toàn.
   */
  static async getDashboardData(db, trendRange = "7d") {
    // 1. Kiểm tra trạng thái toàn vẹn schema
    const schemaCheck = await checkDatabaseSchemaHealth(db ? { DB: db } : {});

    // 2. Chạy độc lập các module dữ liệu để không làm chết toàn bộ dashboard khi 1 phần lỗi
    const [kpisRes, trendRes, recentOrdersRes, bestSellersRes] = await Promise.allSettled([
      this.getOverviewKpis(db),
      this.getRevenueTrend(db, trendRange),
      this.getRecentOrders(db),
      this.getBestSellingProducts(db),
    ]);

    // Nếu cả KPI và Recent Orders đều lỗi do mất kết nối DB hoàn toàn -> fail closed
    if (kpisRes.status === "rejected" && recentOrdersRes.status === "rejected") {
      throw kpisRes.reason || mapDatabaseFailure(new Error("Cơ sở dữ liệu tạm thời không thể truy cập."));
    }

    const kpis = kpisRes.status === "fulfilled" ? kpisRes.value : null;
    const trend = trendRes.status === "fulfilled" ? trendRes.value : [];
    const recentOrders = recentOrdersRes.status === "fulfilled" ? recentOrdersRes.value : [];
    const bestSellers = bestSellersRes.status === "fulfilled" ? bestSellersRes.value : [];

    return {
      reporting_timezone: "Asia/Ho_Chi_Minh",
      schema_status: {
        healthy: schemaCheck.ok,
        state: schemaCheck.state,
        missing_migrations: schemaCheck.missingMigrations || [],
        missing_tables: schemaCheck.missingTables || [],
        missing_columns: schemaCheck.missingColumns || [],
        missing_triggers: schemaCheck.missingTriggers || [],
        migration_command: schemaCheck.migrationCommand || null,
      },
      kpis: kpis || {
        net_revenue: null,
        error: kpisRes.reason?.message || "Không thể tải số liệu KPI",
      },
      trend,
      recent_orders: recentOrders,
      best_sellers: bestSellers,
    };
  }
}
