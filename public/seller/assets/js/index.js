import { initSellerAuthGuard, fetchSellerApi, formatCurrency, formatDate, escapeHtml } from "/seller/assets/js/seller-common.js";

document.addEventListener("DOMContentLoaded", async () => {
  const auth = await initSellerAuthGuard();
  if (!auth) return;

  loadDashboardData();
});

async function loadDashboardData() {
  try {
    const [profileRes, catRes, ordersRes] = await Promise.all([
      fetchSellerApi("/api/v1/seller/profile"),
      fetchSellerApi("/api/v1/seller/categories"),
      fetchSellerApi("/api/v1/seller/orders?limit=5"),
    ]);

    // Render KPIs
    const stats = profileRes?.data?.stats || {};
    const profile = profileRes?.data?.seller_profile || {};
    const user = profileRes?.data?.user || {};

    const totalOrders = stats.total_wholesale_orders ?? stats.total_orders ?? 0;
    const totalUnits = stats.total_items_bought ?? stats.total_units ?? 0;
    const totalSpent = stats.total_wholesale_spent ?? stats.total_spent ?? 0;

    document.getElementById("stat-total-orders").textContent = Number(totalOrders).toLocaleString("vi-VN");
    document.getElementById("stat-total-units").textContent = Number(totalUnits).toLocaleString("vi-VN");
    document.getElementById("stat-total-spent").textContent = formatCurrency(totalSpent);

    if (profile.granted_at) {
      document.getElementById("seller-join-date").textContent = `Đối tác từ: ${formatDate(profile.granted_at)}`;
    }

    // Render Wholesale Categories
    const catList = catRes?.data || [];
    const catContainer = document.getElementById("seller-categories-list");
    if (catContainer) {
      if (catList.length === 0) {
        catContainer.innerHTML = `<p class="seller-page-desc">Chưa có danh mục nào.</p>`;
      } else {
        catContainer.innerHTML = catList.map(c => `
          <a href="/seller/products.html?category=${encodeURIComponent(c.slug)}" class="seller-card-link">
            <div class="seller-card-link-head">
              <strong class="seller-card-link-name">${escapeHtml(c.name)}</strong>
              ${c.access_scope === 'seller_only' ? '<span class="seller-tag seller-tag-secret">KHO SỈ KÍN</span>' : ''}
            </div>
            <span class="seller-card-link-meta">${Number(c.products_count || 0)} sản phẩm sỉ khả dụng</span>
          </a>
        `).join("");
      }
    }

    // Render Recent Orders
    const orders = ordersRes?.data?.orders || [];
    const tbody = document.getElementById("recent-orders-tbody");
    if (tbody) {
      if (orders.length === 0) {
        tbody.innerHTML = `<tr><td colspan="5" class="seller-table-empty">Bạn chưa có đơn nhập sỉ nào.</td></tr>`;
      } else {
        tbody.innerHTML = orders.map(o => `
          <tr>
            <td><a href="/seller/order-detail.html?code=${encodeURIComponent(o.order_code)}" class="seller-order-link">${escapeHtml(o.order_code)}</a></td>
            <td>${formatCurrency(o.total_amount)}</td>
            <td>${Number(o.total_quantity || 0).toLocaleString("vi-VN")} items</td>
            <td>
              <span class="seller-tag ${o.payment_status === 'paid' ? 'seller-tag-paid' : 'seller-tag-unpaid'}">
                ${o.payment_status === 'paid' ? 'Đã thanh toán' : 'Chờ chuyển khoản'}
              </span>
            </td>
            <td>
              <a href="/seller/order-detail.html?code=${encodeURIComponent(o.order_code)}" class="seller-btn seller-btn-secondary seller-btn-sm">Xem chi tiết</a>
            </td>
          </tr>
        `).join("");
      }
    }
  } catch (err) {
    console.error("Lỗi tải dashboard sỉ:", err);
  }
}
