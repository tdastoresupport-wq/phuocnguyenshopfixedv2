/**
 * Phước Nguyễn Store — Customer Orders List Controller (orders.js)
 *
 * - Enforces ZevXAuth.requireAuth()
 * - Status tab filtering + server pagination
 * - CSP-compliant .is-hidden toggling (zero inline style mutations)
 */
(() => {
  "use strict";

  let currentPage = 1;
  const currentLimit = 10;
  let currentStatus = "";

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function formatVnd(amount) {
    return Number(amount || 0).toLocaleString("vi-VN") + " ₫";
  }

  function formatDate(isoStr) {
    if (!isoStr) return "--";
    try {
      const d = new Date(isoStr);
      return d.toLocaleDateString("vi-VN", {
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      });
    } catch {
      return String(isoStr);
    }
  }

  function getOrderStatusBadge(status) {
    const map = {
      pending: { label: "Chờ xử lý", class: "badge-warning" },
      processing: { label: "Đang chuẩn bị", class: "badge-info" },
      shipping: { label: "Đang bàn giao", class: "badge-primary" },
      completed: { label: "Hoàn tất", class: "badge-success" },
      cancelled: { label: "Đã hủy", class: "badge-danger" },
      refunded: { label: "Đã hoàn tiền", class: "badge-secondary" },
    };
    const s = map[status] || { label: escapeHtml(status), class: "badge-secondary" };
    return `<span class="badge ${s.class}">${s.label}</span>`;
  }

  function getPaymentStatusBadge(status) {
    const map = {
      unpaid: { label: "Chưa thanh toán", class: "badge-warning" },
      paid: { label: "Đã thanh toán", class: "badge-success" },
      refunded: { label: "Đã hoàn", class: "badge-secondary" },
      failed: { label: "Thất bại", class: "badge-danger" },
    };
    const s = map[status] || { label: escapeHtml(status), class: "badge-secondary" };
    return `<span class="badge ${s.class}">${s.label}</span>`;
  }

  async function loadOrders() {
    const container = document.getElementById("orders-list-container");
    const paginationContainer = document.getElementById(
      "orders-pagination-container"
    );
    const paginationInfo = document.getElementById("pagination-info");
    const prevBtn = document.getElementById("btn-prev-page");
    const nextBtn = document.getElementById("btn-next-page");

    if (container) {
      container.innerHTML = `
        <div class="loading-state-box">
          <p class="state-desc">Đang tải lịch sử đơn hàng...</p>
        </div>
      `;
    }

    try {
      const data = await window.ZevXAPI.getMyOrders({
        page: currentPage,
        limit: currentLimit,
        status: currentStatus || undefined,
      });

      const items = data?.items || [];
      const total = data?.total || 0;
      const totalPages = data?.totalPages || 1;

      if (!items || items.length === 0) {
        if (paginationContainer) paginationContainer.classList.add("is-hidden");
        if (container) {
          container.innerHTML = `
            <div class="empty-state-box">
              <div class="store-state-visual" data-state="empty" aria-hidden="true"></div>
              <p class="empty-state-title">Chưa có đơn hàng phù hợp</p>
              <p class="empty-state-desc">${
                currentStatus
                  ? "Không có đơn hàng nào thuộc trạng thái đang lọc."
                  : "Tài khoản của bạn chưa có đơn đặt hàng nào tại Phước Nguyễn Store."
              }</p>
              ${
                currentStatus
                  ? '<button type="button" class="btn btn-outline btn-sm" id="btn-reset-filter">Xem tất cả đơn hàng</button>'
                  : '<a href="/products.html" class="btn btn-primary btn-sm">Khám phá sản phẩm</a>'
              }
            </div>
          `;
          document
            .getElementById("btn-reset-filter")
            ?.addEventListener("click", () => {
              currentStatus = "";
              currentPage = 1;
              document.querySelectorAll(".order-filter-pill").forEach((p) => {
                p.classList.toggle("active", p.dataset.status === "");
              });
              loadOrders();
            });
        }
        return;
      }

      let html = `
        <div class="table-responsive">
          <table class="account-orders-table">
            <thead>
              <tr>
                <th>Mã đơn hàng</th>
                <th>Thời gian</th>
                <th>Số lượng</th>
                <th>Tổng thanh toán</th>
                <th>Thanh toán</th>
                <th>Trạng thái</th>
                <th class="text-right">Thao tác</th>
              </tr>
            </thead>
            <tbody>
      `;

      items.forEach((order) => {
        html += `
          <tr>
            <td>
              <a href="/order-detail.html?code=${encodeURIComponent(
                order.order_code
              )}" class="order-code-badge">
                ${escapeHtml(order.order_code)}
              </a>
            </td>
            <td class="text-muted text-sm">${escapeHtml(
              formatDate(order.created_at)
            )}</td>
            <td>${Number(order.items_count || 1)} món</td>
            <td><strong class="text-accent">${formatVnd(
              order.total_amount
            )}</strong></td>
            <td>${getPaymentStatusBadge(order.payment_status)}</td>
            <td>${getOrderStatusBadge(order.order_status)}</td>
            <td class="text-right">
              <a href="/order-detail.html?code=${encodeURIComponent(
                order.order_code
              )}" class="btn btn-outline btn-xs">
                Xem chi tiết
              </a>
            </td>
          </tr>
        `;
      });

      html += `
            </tbody>
          </table>
        </div>
      `;

      if (container) container.innerHTML = html;

      if (paginationContainer) {
        if (totalPages > 1) {
          paginationContainer.classList.remove("is-hidden");
          if (paginationInfo) {
            paginationInfo.textContent = `Trang ${currentPage} / ${totalPages} (${total} đơn hàng)`;
          }
          if (prevBtn) prevBtn.disabled = currentPage <= 1;
          if (nextBtn) nextBtn.disabled = currentPage >= totalPages;
        } else {
          paginationContainer.classList.add("is-hidden");
        }
      }
    } catch (err) {
      if (container) {
        container.innerHTML = `
          <div class="error-state-box">
            <p class="state-desc">Không thể tải danh sách đơn hàng: ${escapeHtml(
              err.message || "Vui lòng thử lại."
            )}</p>
            <button type="button" class="btn btn-primary btn-sm" id="btn-retry-orders">Thử lại</button>
          </div>
        `;
        document
          .getElementById("btn-retry-orders")
          ?.addEventListener("click", loadOrders);
      }
    }
  }

  async function initOrders() {
    if (!window.ZevXAuth) return;

    const user = await window.ZevXAuth.requireAuth(
      "/login.html?redirect=/orders.html"
    );
    if (!user) return;

    const sidebarContainer = document.getElementById("account-sidebar-container");
    if (sidebarContainer && window.ZevXAccount) {
      sidebarContainer.replaceChildren(
        window.ZevXAccount.renderSidebar(user, "orders")
      );
    }

    const filterPills = document.querySelectorAll(".order-filter-pill");
    filterPills.forEach((pill) => {
      pill.addEventListener("click", () => {
        filterPills.forEach((p) => p.classList.remove("active"));
        pill.classList.add("active");
        currentStatus = pill.dataset.status || "";
        currentPage = 1;
        loadOrders();
      });
    });

    document.getElementById("btn-prev-page")?.addEventListener("click", () => {
      if (currentPage > 1) {
        currentPage--;
        loadOrders();
      }
    });

    document.getElementById("btn-next-page")?.addEventListener("click", () => {
      currentPage++;
      loadOrders();
    });

    loadOrders();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initOrders);
  } else {
    initOrders();
  }
})();
