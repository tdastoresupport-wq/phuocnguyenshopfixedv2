import { initAdminApp, fetchAdminApi, formatCurrency, showToast, escapeHtml } from "./admin.js";

async function loadReports() {
  const lowStockTbody = document.getElementById("low-stock-tbody");
  const statusTbody = document.getElementById("order-status-dist-tbody");

  try {
    const res = await fetchAdminApi("/api/v1/admin/reports");
    const data = res.data || {};

    const rev = data.revenue || {};
    const wal = data.wallet || {};
    const cust = data.customers || {};

    const setElem = (id, text) => {
      const el = document.getElementById(id);
      if (el) el.textContent = text;
    };

    setElem("report-net-revenue", formatCurrency(rev.netRevenue ?? rev.totalRevenue ?? 0));
    setElem("report-gross-revenue", formatCurrency(rev.grossPaidSales ?? 0));
    setElem("report-refunded-revenue", formatCurrency(rev.refundedAmount ?? 0));
    setElem("report-wallet-liabilities", formatCurrency(wal.walletLiabilities ?? 0));
    setElem("report-customers", (cust.total_customers ?? 0).toLocaleString("vi-VN"));

    setElem("report-paid-orders", `${(rev.paidOrdersCount ?? 0).toLocaleString("vi-VN")} đơn đã thanh toán`);
    setElem("report-refunded-orders", `${(rev.refundedOrdersCount ?? 0).toLocaleString("vi-VN")} đơn hoàn tiền`);
    setElem("report-topup-volume", `Tổng nạp lũy kế: ${formatCurrency(wal.topupVolume ?? 0)}`);
    setElem("report-active-customers", `${(cust.active_customers ?? 0).toLocaleString("vi-VN")} tài khoản đang hoạt động`);

    if (lowStockTbody) {
      const alerts = data.lowStockAlerts || [];
      if (alerts.length === 0) {
        lowStockTbody.innerHTML = '<tr><td colspan="4" class="table-empty-cell">Tất cả sản phẩm đang bán đều có lượng tồn kho an toàn (&gt; 5 đơn vị).</td></tr>';
      } else {
        lowStockTbody.innerHTML = alerts
          .map((p) => {
            const qty = Number(p.stock_quantity !== undefined ? p.stock_quantity : (p.inventory_quantity || 0));
            return `
              <tr>
                <td><span class="cell-title">${escapeHtml(p.name)}</span></td>
                <td><code>${escapeHtml(p.sku || "—")}</code></td>
                <td><span class="badge ${qty <= 0 ? "badge-danger" : "badge-warning"}">${qty <= 0 ? "Hết hàng" : `Còn ${qty} sản phẩm`}</span></td>
                <td><span class="badge badge-secondary">${escapeHtml(p.status)}</span></td>
              </tr>
            `;
          })
          .join("");
      }
    }

    if (statusTbody) {
      const dist = data.orderStatusDistribution || [];
      if (dist.length === 0) {
        statusTbody.innerHTML = '<tr><td colspan="2" class="table-empty-cell">Chưa có dữ liệu đơn hàng để phân tích trạng thái.</td></tr>';
      } else {
        statusTbody.innerHTML = dist
          .map((s) => `
            <tr>
              <td><code>${escapeHtml(s.order_status)}</code></td>
              <td><strong>${Number(s.count || 0).toLocaleString("vi-VN")}</strong> đơn hàng</td>
            </tr>
          `)
          .join("");
      }
    }
  } catch (err) {
    if (lowStockTbody) {
      lowStockTbody.innerHTML = `<tr><td colspan="4" class="table-error-cell">Không thể tải cảnh báo tồn kho: ${escapeHtml(err.message)}</td></tr>`;
    }
    if (statusTbody) {
      statusTbody.innerHTML = `<tr><td colspan="2" class="table-error-cell">Không thể tải phân bố đơn hàng: ${escapeHtml(err.message)}</td></tr>`;
    }
    showToast(err.message, "error");
  }
}

document.addEventListener("DOMContentLoaded", async () => {
  const authed = await initAdminApp();
  if (!authed) return;
  loadReports();

  document.getElementById("btn-export-orders")?.addEventListener("click", () => {
    window.location.href = "/api/v1/admin/reports/export/orders";
  });
  document.getElementById("btn-export-products")?.addEventListener("click", () => {
    window.location.href = "/api/v1/admin/reports/export/products";
  });
  document.getElementById("btn-export-users")?.addEventListener("click", () => {
    window.location.href = "/api/v1/admin/reports/export/users";
  });
});
