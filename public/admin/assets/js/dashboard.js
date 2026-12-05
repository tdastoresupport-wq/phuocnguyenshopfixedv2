/**
 * Admin Dashboard Controller (dashboard.js)
 * Phước Nguyễn Store — Operational Control Center (Premium Dark Hardened Edition)
 */

import {
  initAdminApp,
  getCurrentAdminUser,
  fetchAdminApi,
  formatCurrency,
  formatDate,
  showToast,
  escapeHtml,
  openModal,
  closeModal,
  createIdempotencyKey,
} from "./admin.js";

function renderOrderStatusBadge(status) {
  if (status === "completed") return '<span class="badge badge-success">Hoàn thành</span>';
  if (status === "processing") return '<span class="badge badge-info">Đang xử lý</span>';
  if (status === "shipping") return '<span class="badge badge-info">Đang bàn giao</span>';
  if (status === "cancelled") return '<span class="badge badge-danger">Đã hủy</span>';
  if (status === "refunded") return '<span class="badge badge-danger">Đã hoàn tiền</span>';
  if (status === "pending" || !status) return '<span class="badge badge-warning">Chờ xử lý</span>';
  return `<span class="badge badge-warning">${escapeHtml(status)}</span>`;
}

function renderPaymentStatusBadge(status) {
  if (status === "paid") return '<span class="badge badge-success">Đã thanh toán</span>';
  if (status === "refunded") return '<span class="badge badge-danger">Đã hoàn tiền</span>';
  if (status === "failed") return '<span class="badge badge-danger">Thất bại</span>';
  if (status === "unpaid" || status === "pending" || !status) return '<span class="badge badge-warning">Chưa thanh toán</span>';
  return `<span class="badge badge-warning">${escapeHtml(status)}</span>`;
}

let latestKpisCache = null;
let latestSchemaStatusCache = null;
let countdownTimer = null;

function setKpiSkeletons() {
  const kpiIds = [
    "kpi-total-revenue",
    "kpi-today-revenue",
    "kpi-gross-revenue",
    "kpi-refunded-amount",
    "kpi-processing-orders",
    "kpi-total-orders",
    "kpi-total-customers",
    "kpi-active-products",
  ];
  for (const id of kpiIds) {
    const el = document.getElementById(id);
    if (el) el.innerHTML = '<span class="kpi-skeleton-pulse"></span>';
  }
}

function renderSchemaDiagnosticBanner(schemaStatus) {
  const container = document.getElementById("admin-diagnostic-banner-container");
  if (!container) return;

  if (!schemaStatus || schemaStatus.healthy) {
    container.innerHTML = "";
    return;
  }

  const missingList = Array.isArray(schemaStatus.missing_migrations) && schemaStatus.missing_migrations.length > 0
    ? schemaStatus.missing_migrations.map((m) => `<code>${escapeHtml(m)}</code>`).join(", ")
    : "<code>0019_automatic_key_inventory_and_net_reset.sql</code>";

  const cmd = schemaStatus.migration_command || "npx wrangler d1 migrations apply phuoc-nguyen-store-db --remote --env production";

  container.innerHTML = `
    <div class="admin-diagnostic-banner" role="alert">
      <div class="admin-diagnostic-header">
        <span class="admin-diagnostic-badge">CHẨN ĐOÁN D1</span>
        <span class="admin-diagnostic-title">Cơ sở dữ liệu chưa đồng bộ đầy đủ Migration bắt buộc</span>
      </div>
      <p class="admin-diagnostic-desc">
        Hệ thống phát hiện đang thiếu migration: ${missingList}. 
        Các tính năng Kho License Key tự động, Quà tặng Túi Mù và Đặt lại mốc Net tạm thời bị <strong>khóa an toàn (Fail-Closed)</strong> để bảo vệ toàn vẹn dữ liệu tài chính.
      </p>
      <div class="admin-diagnostic-code-box">
        <span class="admin-diagnostic-code-label">Lệnh chạy Migration qua Wrangler CLI:</span>
        <div class="admin-diagnostic-cmd-row">
          <code id="text-migration-cmd">${escapeHtml(cmd)}</code>
          <button type="button" class="btn btn-secondary btn-sm" id="btn-copy-migration-cmd" title="Sao chép lệnh CLI">
            Sao chép
          </button>
        </div>
      </div>
    </div>
  `;

  document.getElementById("btn-copy-migration-cmd")?.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(cmd);
      showToast("Đã sao chép lệnh apply migration vào clipboard!", "success");
    } catch {
      showToast(cmd, "info");
    }
  });
}

function updateNetResetButtonGuard() {
  const btnOpenReset = document.getElementById("btn-open-net-reset");
  if (!btnOpenReset) return;

  const currentUser = getCurrentAdminUser();
  if (!currentUser || currentUser.role !== "super_admin") {
    btnOpenReset.classList.add("is-hidden");
    return;
  }

  btnOpenReset.classList.remove("is-hidden");

  // Kiểm tra điều kiện an toàn tài chính
  const isSchemaHealthy = latestSchemaStatusCache?.healthy !== false;
  const isKpiAvailable = latestKpisCache && typeof latestKpisCache.net_revenue === "number";
  const isResetEnabled = isSchemaHealthy && isKpiAvailable && latestKpisCache?.net_reset_available !== false;

  if (!isResetEnabled) {
    btnOpenReset.disabled = true;
    btnOpenReset.classList.add("btn-guard-disabled");
    const reason = latestKpisCache?.net_reset_disabled_reason ||
      (!isSchemaHealthy ? "Chưa thể đặt lại Net do cơ sở dữ liệu chưa áp dụng migration 0019" : "Chưa thể đặt lại Net: Dữ liệu chưa xác thực từ D1");
    btnOpenReset.title = reason;
  } else {
    btnOpenReset.disabled = false;
    btnOpenReset.classList.remove("btn-guard-disabled");
    btnOpenReset.title = "Đặt lại mốc Doanh thu thực nhận (Chỉ Super Admin)";
  }
}

async function loadDashboardData() {
  const ordersTbody = document.getElementById("recent-orders-tbody");
  const topProdTbody = document.getElementById("top-products-tbody");
  const btnRetryOrders = document.getElementById("btn-retry-orders");
  const btnRetryProducts = document.getElementById("btn-retry-products");

  setKpiSkeletons();

  try {
    const res = await fetchAdminApi("/api/v1/admin/dashboard");
    const data = res.data || {};

    // 1. Quản lý trạng thái Schema Health & Migration
    latestSchemaStatusCache = data.schema_status || null;
    renderSchemaDiagnosticBanner(latestSchemaStatusCache);

    // 2. Cập nhật các thẻ KPI
    const kpis = data.kpis || {};
    latestKpisCache = kpis;

    const setElem = (id, text) => {
      const el = document.getElementById(id);
      if (el) el.textContent = text;
    };

    if (typeof kpis.net_revenue === "number") {
      setElem("kpi-total-revenue", formatCurrency(kpis.net_revenue));
    } else if (kpis.net_revenue === null && kpis.error) {
      setElem("kpi-total-revenue", "Lỗi dữ liệu");
    } else {
      setElem("kpi-total-revenue", formatCurrency(kpis.totalRevenue ?? kpis.netRevenue ?? 0));
    }

    setElem("kpi-today-revenue", formatCurrency(kpis.revenue_today ?? kpis.todayRevenue ?? 0));
    setElem("kpi-gross-revenue", formatCurrency(kpis.gross_paid_sales ?? kpis.grossPaidSales ?? 0));
    setElem("kpi-refunded-amount", formatCurrency(kpis.refunded_amount ?? kpis.refundedAmount ?? 0));
    setElem("kpi-total-orders", (kpis.total_orders ?? kpis.totalOrders ?? 0).toLocaleString("vi-VN"));
    setElem("kpi-processing-orders", (kpis.processing_orders ?? kpis.processingOrders ?? 0).toLocaleString("vi-VN"));
    setElem("kpi-total-customers", (kpis.total_customers ?? kpis.totalCustomers ?? 0).toLocaleString("vi-VN"));
    setElem("kpi-active-products", (kpis.active_products ?? kpis.activeProducts ?? 0).toLocaleString("vi-VN"));

    // Hiển thị thông tin mốc reset gần nhất trên thẻ Net
    const netInfoEl = document.getElementById("kpi-net-reset-info");
    if (netInfoEl) {
      const reset = kpis.latest_net_reset || kpis.latestNetReset;
      if (reset && reset.reset_at) {
        netInfoEl.innerHTML = `Reset gần nhất: <strong>${formatDate(reset.reset_at)}</strong> bởi <strong>${escapeHtml(reset.performed_by || "Admin")}</strong> (Trước reset: ${formatCurrency(reset.net_before_reset || 0)})`;
      } else if (kpis.net_reset_disabled_reason) {
        netInfoEl.innerHTML = `<span class="text-warning-dim">${escapeHtml(kpis.net_reset_disabled_reason)}</span>`;
      } else {
        netInfoEl.textContent = "Đã thanh toán trừ hoàn trả (Toàn bộ thời gian)";
      }
    }

    // Cập nhật chốt an toàn nút Reset Net
    updateNetResetButtonGuard();

    // 3. Hiển thị Recent Orders
    const recentOrders = data.recent_orders || data.recentOrders || [];
    if (ordersTbody) {
      btnRetryOrders?.classList.add("is-hidden");
      if (recentOrders.length === 0) {
        ordersTbody.innerHTML = '<tr><td colspan="6" class="table-empty-cell">Chưa có đơn hàng nào phát sinh trên hệ thống.</td></tr>';
      } else {
        ordersTbody.innerHTML = recentOrders
          .map((order) => `
            <tr>
              <td><code>${escapeHtml(order.order_code)}</code></td>
              <td>
                <span class="cell-title">${escapeHtml(order.customer_name || "—")}</span>
                <span class="cell-sub">${escapeHtml(order.customer_email || "—")}</span>
              </td>
              <td><strong>${formatCurrency(order.total_amount)}</strong></td>
              <td>${renderPaymentStatusBadge(order.payment_status)}</td>
              <td>${renderOrderStatusBadge(order.order_status)}</td>
              <td>${formatDate(order.created_at)}</td>
            </tr>
          `)
          .join("");
      }
    }

    // 4. Hiển thị Best Selling Products với tồn kho thực
    const bestSellers = data.best_sellers || data.bestSellingProducts || [];
    if (topProdTbody) {
      btnRetryProducts?.classList.add("is-hidden");
      if (bestSellers.length === 0) {
        topProdTbody.innerHTML = '<tr><td colspan="4" class="table-empty-cell">Chưa có dữ liệu đơn hàng hoàn tất để xếp hạng bán chạy.</td></tr>';
      } else {
        topProdTbody.innerHTML = bestSellers
          .map((p) => {
            const rawThumb = String(p.thumbnail_url || "").trim();
            const thumb = /^(\/|https?:\/\/)/i.test(rawThumb)
              ? escapeHtml(rawThumb)
              : "/assets/images/placeholders/product-placeholder.svg";
            const unitsSold = Number(p.total_sold ?? p.units_sold ?? 0);
            const totalSales = Number(p.total_revenue ?? p.total_sales ?? 0);
            const stockQty = Number(p.stock_quantity ?? p.inventory_quantity ?? p.real_stock ?? 0);
            const isOutOfStock = stockQty <= 0;
            const isLowStock = stockQty > 0 && stockQty <= 5;
            const mode = p.delivery_mode || "static";

            let modeBadge = "";
            if (mode === "key_pool") {
              modeBadge = '<span class="badge-pool-key">Kho Key</span>';
            } else if (mode === "blindbox_pool") {
              modeBadge = '<span class="badge-pool-blindbox">Túi Mù</span>';
            }

            return `
              <tr>
                <td>
                  <div class="cell-product-row">
                    <img src="${thumb}" class="cell-thumb" alt="${escapeHtml(p.name)}" loading="lazy">
                    <div>
                      <span class="cell-title">${escapeHtml(p.name)} ${modeBadge}</span>
                      <span class="cell-sub">${escapeHtml(p.sku || p.slug || "—")}</span>
                    </div>
                  </div>
                </td>
                <td><strong>${unitsSold}</strong> đơn vị</td>
                <td><strong>${formatCurrency(totalSales)}</strong></td>
                <td>
                  <span class="badge ${isOutOfStock ? "badge-danger" : isLowStock ? "badge-warning" : "badge-secondary"}">
                    ${isOutOfStock ? "Hết hàng" : `Còn ${stockQty}`}
                  </span>
                </td>
              </tr>
            `;
          })
          .join("");
      }
    }
  } catch (err) {
    latestKpisCache = null;
    updateNetResetButtonGuard();

    const errMsg = err?.message || "Lỗi nạp dữ liệu từ máy chủ";
    if (ordersTbody) {
      ordersTbody.innerHTML = `<tr><td colspan="6" class="table-error-cell">Không thể tải dữ liệu đơn hàng gần đây: ${escapeHtml(errMsg)}</td></tr>`;
      btnRetryOrders?.classList.remove("is-hidden");
    }
    if (topProdTbody) {
      topProdTbody.innerHTML = `<tr><td colspan="4" class="table-error-cell">Không thể tải danh sách bán chạy: ${escapeHtml(errMsg)}</td></tr>`;
      btnRetryProducts?.classList.remove("is-hidden");
    }

    const kpiIds = [
      "kpi-total-revenue",
      "kpi-today-revenue",
      "kpi-gross-revenue",
      "kpi-refunded-amount",
      "kpi-processing-orders",
      "kpi-total-orders",
      "kpi-total-customers",
      "kpi-active-products",
    ];
    for (const id of kpiIds) {
      const el = document.getElementById(id);
      if (el) el.textContent = "—";
    }

    showToast(errMsg, "error");
  }
}

function stopCountdown() {
  if (countdownTimer) {
    clearInterval(countdownTimer);
    countdownTimer = null;
  }
}

function startNetResetCountdown() {
  stopCountdown();
  const confirmBtn = document.getElementById("btn-confirm-net-reset");
  if (!confirmBtn) return;

  let remaining = 5;
  confirmBtn.disabled = true;
  confirmBtn.textContent = `Vui lòng chờ ${remaining} giây...`;

  countdownTimer = setInterval(() => {
    remaining -= 1;
    if (remaining > 0) {
      confirmBtn.textContent = `Vui lòng chờ ${remaining} giây...`;
    } else {
      stopCountdown();
      confirmBtn.disabled = false;
      confirmBtn.textContent = "XÁC NHẬN ĐẶT LẠI NET";
    }
  }, 1000);
}

async function loadNetResetHistory() {
  const tbody = document.getElementById("net-reset-history-tbody");
  if (!tbody) return;

  try {
    tbody.innerHTML = '<tr><td colspan="5" class="table-empty-cell">Đang tải lịch sử...</td></tr>';
    const res = await fetchAdminApi("/api/v1/admin/dashboard/net-reset-history?limit=20");
    const items = res?.data?.items || [];

    if (items.length === 0) {
      tbody.innerHTML = '<tr><td colspan="5" class="table-empty-cell">Chưa có sự kiện đặt lại Net nào trong lịch sử.</td></tr>';
      return;
    }

    tbody.innerHTML = items
      .map((it) => `
        <tr>
          <td><strong>${formatDate(it.reset_at)}</strong></td>
          <td>${escapeHtml(it.performed_by_name || it.performed_by_email || "Super Admin")}</td>
          <td><strong class="text-cyan">${formatCurrency(it.net_before_reset || 0)}</strong></td>
          <td>${escapeHtml(it.reason || "Không ghi chú")}</td>
          <td><code>${escapeHtml(it.id)}</code></td>
        </tr>
      `)
      .join("");
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="5" class="table-error-cell">Lỗi tải lịch sử: ${escapeHtml(err.message)}</td></tr>`;
  }
}

document.addEventListener("DOMContentLoaded", async () => {
  const authed = await initAdminApp();
  if (authed) {
    await loadDashboardData();

    document.getElementById("btn-refresh-dashboard")?.addEventListener("click", () => {
      loadDashboardData();
    });

    document.getElementById("btn-retry-orders")?.addEventListener("click", () => {
      loadDashboardData();
    });

    document.getElementById("btn-retry-products")?.addEventListener("click", () => {
      loadDashboardData();
    });

    // Phân quyền hiển thị các nút Net Reset
    const currentUser = getCurrentAdminUser();
    const btnOpenReset = document.getElementById("btn-open-net-reset");
    const btnViewHistory = document.getElementById("btn-view-net-reset-history");

    if (currentUser && currentUser.role === "super_admin") {
      if (btnOpenReset) btnOpenReset.classList.remove("is-hidden");
      if (btnViewHistory) btnViewHistory.classList.remove("is-hidden");
    }

    // Mở modal xác nhận đặt lại Net có kiểm tra an toàn nghiêm ngặt
    if (btnOpenReset) {
      btnOpenReset.addEventListener("click", () => {
        if (btnOpenReset.disabled) {
          showToast(btnOpenReset.title || "Chưa thể thực hiện đặt lại Net.", "warning");
          return;
        }

        if (!latestKpisCache || typeof latestKpisCache.net_revenue !== "number") {
          showToast("Không thể đặt lại Net khi số liệu chưa được xác thực từ máy chủ.", "error");
          return;
        }

        if (latestSchemaStatusCache && !latestSchemaStatusCache.healthy) {
          showToast("Chưa thể đặt lại Net do cơ sở dữ liệu chưa áp dụng migration 0019.", "error");
          return;
        }

        const currentNet = latestKpisCache.net_revenue;
        const currentValEl = document.getElementById("net-reset-current-val");
        if (currentValEl) currentValEl.textContent = formatCurrency(currentNet);

        const lastInfoEl = document.getElementById("net-reset-last-info");
        if (lastInfoEl) {
          const reset = latestKpisCache.latest_net_reset || latestKpisCache.latestNetReset;
          if (reset && reset.reset_at) {
            lastInfoEl.textContent = `Mốc reset gần nhất: ${formatDate(reset.reset_at)} (Trước đó: ${formatCurrency(reset.net_before_reset || 0)})`;
          } else {
            lastInfoEl.textContent = "Chưa từng đặt lại mốc Net trước đây.";
          }
        }

        const reasonInput = document.getElementById("net-reset-reason");
        if (reasonInput) reasonInput.value = "";

        openModal("modal-net-reset");
        startNetResetCountdown();
      });
    }

    // Hủy countdown nếu đóng modal
    document.querySelectorAll("#modal-net-reset .modal-close").forEach((el) => {
      el.addEventListener("click", () => {
        stopCountdown();
      });
    });

    // Xác nhận gửi API đặt lại Net sau 5 giây
    const btnConfirmReset = document.getElementById("btn-confirm-net-reset");
    if (btnConfirmReset) {
      btnConfirmReset.addEventListener("click", async () => {
        if (btnConfirmReset.disabled) return;

        btnConfirmReset.disabled = true;
        btnConfirmReset.textContent = "Đang xử lý...";

        const reason = document.getElementById("net-reset-reason")?.value?.trim() || "";
        const idempotencyKey = createIdempotencyKey();

        try {
          await fetchAdminApi("/api/v1/admin/dashboard/net-reset", {
            method: "POST",
            body: JSON.stringify({ idempotencyKey, reason }),
          });

          showToast("Đã đặt lại mốc Doanh thu thực nhận (Net) thành công!", "success");
          closeModal("modal-net-reset");
          stopCountdown();
          await loadDashboardData();
        } catch (err) {
          showToast(`Lỗi đặt lại Net: ${err.message}`, "error");
          btnConfirmReset.disabled = false;
          btnConfirmReset.textContent = "XÁC NHẬN ĐẶT LẠI NET";
        }
      });
    }

    // Mở modal xem lịch sử reset
    if (btnViewHistory) {
      btnViewHistory.addEventListener("click", () => {
        openModal("modal-net-reset-history");
        loadNetResetHistory();
      });
    }
  }
});
