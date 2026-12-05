import { initSellerAuthGuard, fetchSellerApi, formatCurrency, formatDate, escapeHtml } from "/seller/assets/js/seller-common.js";

let currentPage = 1;
let totalPages = 1;

document.addEventListener("DOMContentLoaded", async () => {
  const auth = await initSellerAuthGuard();
  if (!auth) return;

  loadOrders(1);

  document.getElementById("btn-prev").addEventListener("click", () => {
    if (currentPage > 1) loadOrders(currentPage - 1);
  });
  document.getElementById("btn-next").addEventListener("click", () => {
    if (currentPage < totalPages) loadOrders(currentPage + 1);
  });
});

async function loadOrders(page = 1) {
  currentPage = page;
  const tbody = document.getElementById("orders-tbody");
  if (tbody) {
    tbody.innerHTML = `<tr><td colspan="7" class="seller-table-empty-lg">Đang tải danh sách đơn hàng...</td></tr>`;
  }

  try {
    const res = await fetchSellerApi(`/api/v1/seller/orders?page=${page}&limit=15`);
    const orders = res?.data?.orders || [];
    totalPages = res?.data?.totalPages || 1;

    if (orders.length === 0) {
      tbody.innerHTML = `<tr><td colspan="7" class="seller-table-empty-xl">Bạn chưa có đơn hàng sỉ nào.</td></tr>`;
      return;
    }

    tbody.innerHTML = orders.map(o => `
      <tr>
        <td>
          <a href="/seller/order-detail.html?code=${encodeURIComponent(o.order_code)}" class="seller-order-link seller-order-link-bold">
            ${escapeHtml(o.order_code)}
          </a>
        </td>
        <td>${formatDate(o.created_at)}</td>
        <td>${Number(o.items_count || 1)} mục (${Number(o.total_quantity || 0).toLocaleString("vi-VN")} SP)</td>
        <td><strong class="seller-price-accent">${formatCurrency(o.total_amount)}</strong></td>
        <td>
          <span class="seller-tag ${o.payment_status === 'paid' ? 'seller-tag-paid' : 'seller-tag-unpaid'}">
            ${o.payment_status === 'paid' ? 'Đã thanh toán' : 'Chờ chuyển khoản'}
          </span>
        </td>
        <td>
          <span class="seller-tag ${o.order_status === 'cancelled' ? 'seller-tag-cancelled' : 'seller-tag-paid'}">
            ${escapeHtml(o.order_status)}
          </span>
        </td>
        <td>
          <a href="/seller/order-detail.html?code=${encodeURIComponent(o.order_code)}" class="seller-btn seller-btn-secondary seller-btn-sm">
            Chi tiết
          </a>
        </td>
      </tr>
    `).join("");

    document.getElementById("page-info").textContent = `Trang ${page} / ${totalPages} · Tổng ${res?.data?.total || 0} đơn`;
    document.getElementById("btn-prev").disabled = page <= 1;
    document.getElementById("btn-next").disabled = page >= totalPages;
  } catch (err) {
    if (tbody) {
      tbody.innerHTML = `<tr><td colspan="7" class="seller-table-error">${escapeHtml(err.message || "Lỗi tải đơn hàng")}</td></tr>`;
    }
  }
}
