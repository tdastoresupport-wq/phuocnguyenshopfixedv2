/**
 * Admin Seller Management Controller (sellers.js)
 * Phước Nguyễn Store — Wholesale Portal & Seller RBAC
 */

import {
  initAdminApp,
  fetchAdminApi,
  formatCurrency,
  formatDate,
  showToast,
  openModal,
  closeModal,
  escapeHtml,
} from "./admin.js";

let currentPage = 1;
let totalPages = 1;
let currentSearch = "";
let currentStatus = "";

async function loadAnalytics() {
  try {
    const res = await fetchAdminApi("/api/v1/admin/sellers/analytics");
    if (!res || !res.data) return;
    const a = res.data;

    const elTotalSellers = document.getElementById("kpi-total-sellers");
    const elActiveSellers = document.getElementById("kpi-active-sellers");
    const elTotalOrders = document.getElementById("kpi-total-orders");
    const elPendingOrders = document.getElementById("kpi-pending-orders");
    const elTotalUnits = document.getElementById("kpi-total-units");
    const elTotalRevenue = document.getElementById("kpi-total-revenue");

    if (elTotalSellers) elTotalSellers.textContent = Number(a.total_sellers || 0).toLocaleString("vi-VN");
    if (elActiveSellers) elActiveSellers.textContent = `${Number(a.active_sellers || 0)} hoạt động`;
    if (elTotalOrders) elTotalOrders.textContent = Number(a.total_wholesale_orders || 0).toLocaleString("vi-VN");
    if (elPendingOrders) elPendingOrders.textContent = `${Number(a.pending_wholesale_orders || 0)} chờ xử lý`;
    if (elTotalUnits) elTotalUnits.textContent = Number(a.total_units_sold || 0).toLocaleString("vi-VN");
    if (elTotalRevenue) elTotalRevenue.textContent = formatCurrency(a.total_wholesale_revenue || 0);
  } catch (err) {
    console.error("Lỗi tải thống kê sỉ:", err);
  }
}

async function loadSellers(page = 1) {
  currentPage = page;
  const tbody = document.getElementById("sellers-tbody");
  if (tbody) {
    tbody.innerHTML = `<tr><td colspan="6" class="table-empty-cell">Đang tải danh sách Seller...</td></tr>`;
  }

  try {
    const params = new URLSearchParams({
      page: String(currentPage),
      limit: "15",
    });
    if (currentSearch) params.set("search", currentSearch);
    if (currentStatus) params.set("status", currentStatus);

    const res = await fetchAdminApi(`/api/v1/admin/sellers?${params.toString()}`);
    if (!res || !res.data) throw new Error("Phản hồi không hợp lệ từ máy chủ.");

    const items = res.data.items || [];
    totalPages = res.data.totalPages || 1;

    renderSellersTable(items, res.data.total || 0);
    syncPagination(res.data.page, totalPages, res.data.total);
  } catch (err) {
    if (tbody) {
      tbody.innerHTML = `<tr><td colspan="6" class="table-empty-cell table-empty-error">${escapeHtml(err.message || "Không thể tải danh sách Seller")}</td></tr>`;
    }
    showToast(err.message || "Không thể tải danh sách Seller", "error");
  }
}

function renderSellersTable(items, total) {
  const tbody = document.getElementById("sellers-tbody");
  if (!tbody) return;

  if (items.length === 0) {
    tbody.innerHTML = `<tr><td colspan="6" class="table-empty-cell">Không tìm thấy tài khoản Seller nào phù hợp.</td></tr>`;
    return;
  }

  tbody.innerHTML = items.map((s) => {
    const isSuspended = s.seller_status === "suspended";
    const statusBadge = isSuspended
      ? `<span class="badge badge-danger">Tạm khóa</span>`
      : `<span class="badge badge-seller-only">Hoạt động</span>`;

    const grantedAtFormatted = s.granted_at ? formatDate(s.granted_at) : "Chưa có";
    const granterName = s.granted_by_username ? `@${escapeHtml(s.granted_by_username)}` : (s.granted_by ? escapeHtml(s.granted_by) : "Hệ thống");

    return `
      <tr>
        <td>
          <div class="seller-cell-account">
            <div class="seller-avatar-circle">
              ${escapeHtml((s.username || "S").slice(0, 1).toUpperCase())}
            </div>
            <div>
              <div class="seller-id-name">@${escapeHtml(s.username)}</div>
              <div class="cell-sub">${escapeHtml(s.email)}</div>
              <div class="cell-sub seller-id-code">ID: ${escapeHtml(s.id)}</div>
            </div>
          </div>
        </td>
        <td>
          ${statusBadge}
          ${s.notes ? `<div class="cell-sub seller-note-ellipsis" title="${escapeHtml(s.notes)}">${escapeHtml(s.notes)}</div>` : ""}
        </td>
        <td>
          <div>${grantedAtFormatted}</div>
          <div class="cell-sub">Bởi: ${granterName}</div>
        </td>
        <td>
          <strong class="seller-val-primary">${Number(s.total_wholesale_orders || 0).toLocaleString("vi-VN")}</strong>
          <div class="cell-sub">Đơn sỉ</div>
        </td>
        <td>
          <strong class="seller-val-accent">${Number(s.total_units_purchased || 0).toLocaleString("vi-VN")}</strong>
          <div class="cell-sub">Sản phẩm / Keys</div>
        </td>
        <td>
          <div class="cell-actions">
            <button type="button" class="btn btn-sm btn-secondary btn-view-detail" data-id="${escapeHtml(s.id)}" title="Xem chi tiết">Chi tiết</button>
            <button type="button" class="btn btn-sm ${isSuspended ? "btn-secondary" : "btn-warning"} btn-toggle-status" data-id="${escapeHtml(s.id)}" data-current="${escapeHtml(s.seller_status || "")}" title="${isSuspended ? "Mở khóa sỉ" : "Tạm khóa quyền sỉ"}">
              ${isSuspended ? "Mở khóa" : "Tạm khóa"}
            </button>
            <button type="button" class="btn btn-sm btn-danger btn-revoke" data-id="${escapeHtml(s.id)}" data-username="${escapeHtml(s.username)}" title="Hạ quyền về Customer">Hạ quyền</button>
          </div>
        </td>
      </tr>
    `;
  }).join("");

  attachTableEventListeners();
}

function attachTableEventListeners() {
  document.querySelectorAll(".btn-view-detail").forEach((btn) => {
    btn.addEventListener("click", () => openSellerDetail(btn.dataset.id));
  });

  document.querySelectorAll(".btn-toggle-status").forEach((btn) => {
    btn.addEventListener("click", () => toggleSellerStatus(btn.dataset.id, btn.dataset.current));
  });

  document.querySelectorAll(".btn-revoke").forEach((btn) => {
    btn.addEventListener("click", () => {
      openRevokeModal(btn.dataset.id, btn.dataset.username);
    });
  });
}

function syncPagination(page, totalPagesCount, total) {
  const infoEl = document.getElementById("pagination-info");
  const prevBtn = document.getElementById("btn-prev-page");
  const nextBtn = document.getElementById("btn-next-page");

  if (infoEl) {
    infoEl.textContent = total === 0
      ? "Hiển thị 0 / 0 Seller"
      : `Trang ${page} / ${totalPagesCount} · Tổng ${total} Seller`;
  }
  if (prevBtn) prevBtn.disabled = page <= 1;
  if (nextBtn) nextBtn.disabled = page >= totalPagesCount;
}

async function openSellerDetail(userId) {
  const modal = document.getElementById("modal-seller-detail");
  const body = document.getElementById("seller-detail-body");
  if (!body) return;

  body.innerHTML = `<div class="admin-loading-placeholder">Đang tải thông tin chi tiết...</div>`;
  openModal(modal);

  try {
    const res = await fetchAdminApi(`/api/v1/admin/sellers/${encodeURIComponent(userId)}`);
    if (!res || !res.data) throw new Error("Không thể tải thông tin đại lý");

    const s = res.data;
    const isSuspended = s.seller_status === "suspended";
    const statusBadge = isSuspended
      ? `<span class="badge badge-danger">Tạm khóa</span>`
      : `<span class="badge badge-seller-only">Hoạt động</span>`;

    let ordersHtml = `<p class="cell-sub">Chưa có đơn nhập sỉ nào.</p>`;
    if (Array.isArray(s.recent_orders) && s.recent_orders.length > 0) {
      ordersHtml = `
        <div class="table-wrapper table-wrapper-spaced">
          <table class="admin-table">
            <thead>
              <tr>
                <th>Mã đơn</th>
                <th>Tổng tiền</th>
                <th>SL hàng</th>
                <th>Thanh toán</th>
                <th>Trạng thái</th>
                <th>Ngày tạo</th>
              </tr>
            </thead>
            <tbody>
              ${s.recent_orders.map((o) => `
                <tr>
                  <td><strong class="seller-val-accent">${escapeHtml(o.order_code)}</strong></td>
                  <td>${formatCurrency(o.total_amount)}</td>
                  <td>${Number(o.total_quantity || 0).toLocaleString("vi-VN")}</td>
                  <td><span class="badge ${o.payment_status === "paid" ? "badge-success" : "badge-warning"}">${escapeHtml(o.payment_status)}</span></td>
                  <td><span class="badge badge-secondary">${escapeHtml(o.order_status)}</span></td>
                  <td>${formatDate(o.created_at)}</td>
                </tr>
              `).join("")}
            </tbody>
          </table>
        </div>
      `;
    }

    let auditHtml = `<p class="cell-sub">Chưa có lịch sử thay đổi quyền.</p>`;
    if (Array.isArray(s.audit_history) && s.audit_history.length > 0) {
      auditHtml = `
        <div class="seller-audit-list">
          ${s.audit_history.map((h) => `
            <div class="seller-audit-item">
              <span class="seller-audit-action">${escapeHtml(h.action)}</span>
              <span class="cell-sub seller-audit-meta">bởi @${escapeHtml(h.admin_username || h.admin_user_id || "admin")} lúc ${formatDate(h.created_at)}</span>
              ${h.details ? `<div class="seller-audit-details">${escapeHtml(typeof h.details === "string" ? h.details : JSON.stringify(h.details))}</div>` : ""}
            </div>
          `).join("")}
        </div>
      `;
    }

    body.innerHTML = `
      <div class="seller-detail-stats">
        <div>
          <span class="cell-sub">Tài khoản đại lý</span>
          <div class="seller-detail-name">@${escapeHtml(s.username)}</div>
          <div class="cell-sub">${escapeHtml(s.email)}</div>
        </div>
        <div>
          <span class="cell-sub">Trạng thái quyền sỉ</span>
          <div class="seller-detail-status">${statusBadge}</div>
        </div>
        <div>
          <span class="cell-sub">Ngày cấp quyền</span>
          <div class="seller-detail-field">${s.granted_at ? formatDate(s.granted_at) : "Chưa có"}</div>
          <div class="cell-sub">Bởi: @${escapeHtml(s.granted_by_username || "Hệ thống")}</div>
        </div>
        <div>
          <span class="cell-sub">Tổng chi tiêu sỉ</span>
          <div class="seller-detail-spent">${formatCurrency(s.stats?.total_spent || 0)}</div>
          <div class="cell-sub">${Number(s.stats?.total_units || 0).toLocaleString("vi-VN")} đơn vị đã nhận</div>
        </div>
      </div>

      ${s.notes ? `
        <div class="seller-detail-section">
          <h4 class="seller-detail-heading-dim">Ghi chú thỏa thuận đại lý</h4>
          <div class="seller-detail-note-box">
            ${escapeHtml(s.notes)}
          </div>
        </div>
      ` : ""}

      <div class="seller-detail-section">
        <h4 class="seller-detail-heading">Đơn hàng sỉ gần đây</h4>
        ${ordersHtml}
      </div>

      <div>
        <h4 class="seller-detail-heading">Lịch sử cấp &amp; điều chỉnh quyền</h4>
        ${auditHtml}
      </div>
    `;
  } catch (err) {
    body.innerHTML = `<div class="admin-error-placeholder">${escapeHtml(err.message || "Không thể tải chi tiết")}</div>`;
  }
}

async function toggleSellerStatus(userId, currentStatusVal) {
  const newStatus = currentStatusVal === "suspended" ? "active" : "suspended";
  const actionLabel = newStatus === "active" ? "Mở khóa quyền sỉ" : "Tạm khóa quyền sỉ";

  if (!confirm(`Bạn có chắc chắn muốn ${actionLabel} cho tài khoản này?`)) return;

  try {
    await fetchAdminApi(`/api/v1/admin/sellers/${encodeURIComponent(userId)}/status`, {
      method: "PUT",
      body: JSON.stringify({ status: newStatus }),
    });
    showToast(`Đã ${actionLabel.toLowerCase()} thành công.`, "success");
    loadSellers(currentPage);
    loadAnalytics();
  } catch (err) {
    showToast(err.message || "Không thể thay đổi trạng thái Seller", "error");
  }
}

function openRevokeModal(userId, username) {
  const modal = document.getElementById("modal-revoke-seller");
  const idInput = document.getElementById("revoke-user-id");
  const summaryEl = document.getElementById("revoke-user-summary");
  const reasonInput = document.getElementById("revoke-reason");

  if (idInput) idInput.value = userId;
  if (summaryEl) summaryEl.textContent = `Hạ quyền tài khoản: @${username} (ID: ${userId})`;
  if (reasonInput) reasonInput.value = "";

  openModal(modal);
}

document.addEventListener("DOMContentLoaded", async () => {
  await initAdminApp();

  loadAnalytics();
  loadSellers(1);

  // Search & Filter listeners
  const btnFilter = document.getElementById("btn-filter-sellers");
  if (btnFilter) {
    btnFilter.addEventListener("click", () => {
      const searchInput = document.getElementById("seller-search");
      const statusSelect = document.getElementById("seller-status-filter");
      currentSearch = searchInput ? searchInput.value.trim() : "";
      currentStatus = statusSelect ? statusSelect.value : "";
      loadSellers(1);
    });
  }

  const btnReset = document.getElementById("btn-reset-filter");
  if (btnReset) {
    btnReset.addEventListener("click", () => {
      const searchInput = document.getElementById("seller-search");
      const statusSelect = document.getElementById("seller-status-filter");
      if (searchInput) searchInput.value = "";
      if (statusSelect) statusSelect.value = "";
      currentSearch = "";
      currentStatus = "";
      loadSellers(1);
    });
  }

  const searchInput = document.getElementById("seller-search");
  if (searchInput) {
    searchInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        currentSearch = searchInput.value.trim();
        loadSellers(1);
      }
    });
  }

  // Pagination buttons
  const btnPrev = document.getElementById("btn-prev-page");
  if (btnPrev) {
    btnPrev.addEventListener("click", () => {
      if (currentPage > 1) loadSellers(currentPage - 1);
    });
  }

  const btnNext = document.getElementById("btn-next-page");
  if (btnNext) {
    btnNext.addEventListener("click", () => {
      if (currentPage < totalPages) loadSellers(currentPage + 1);
    });
  }

  // Modal Grant Seller
  const btnOpenGrant = document.getElementById("btn-open-grant-modal");
  const modalGrant = document.getElementById("modal-grant-seller");
  const formGrant = document.getElementById("form-grant-seller");

  if (btnOpenGrant && modalGrant) {
    btnOpenGrant.addEventListener("click", () => {
      if (formGrant) formGrant.reset();
      openModal(modalGrant);
    });
  }

  if (formGrant) {
    formGrant.addEventListener("submit", async (e) => {
      e.preventDefault();
      const submitBtn = document.getElementById("btn-submit-grant");
      const userInput = document.getElementById("grant-user-id");
      const notesInput = document.getElementById("grant-notes");

      const rawUser = userInput ? userInput.value.trim() : "";
      const notes = notesInput ? notesInput.value.trim() : "";

      if (!rawUser) {
        showToast("Vui lòng nhập User ID hoặc Email người dùng.", "warning");
        return;
      }

      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = "Đang xử lý...";
      }

      try {
        await fetchAdminApi(`/api/v1/admin/sellers/${encodeURIComponent(rawUser)}/grant`, {
          method: "POST",
          body: JSON.stringify({ notes }),
        });

        showToast("Cấp quyền Seller thành công!", "success");
        closeModal(modalGrant);
        loadSellers(1);
        loadAnalytics();
      } catch (err) {
        showToast(err.message || "Không thể cấp quyền Seller", "error");
      } finally {
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = "Xác nhận Cấp quyền";
        }
      }
    });
  }

  // Modal Revoke Seller
  const formRevoke = document.getElementById("form-revoke-seller");
  const modalRevoke = document.getElementById("modal-revoke-seller");

  if (formRevoke) {
    formRevoke.addEventListener("submit", async (e) => {
      e.preventDefault();
      const submitBtn = document.getElementById("btn-submit-revoke");
      const idInput = document.getElementById("revoke-user-id");
      const reasonInput = document.getElementById("revoke-reason");

      const userId = idInput ? idInput.value : "";
      const reason = reasonInput ? reasonInput.value.trim() : "";

      if (!userId) return;

      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = "Đang thu hồi...";
      }

      try {
        await fetchAdminApi(`/api/v1/admin/sellers/${encodeURIComponent(userId)}/revoke`, {
          method: "POST",
          body: JSON.stringify({ reason }),
        });

        showToast("Đã thu hồi quyền Seller, tài khoản được chuyển về Customer.", "success");
        closeModal(modalRevoke);
        loadSellers(currentPage);
        loadAnalytics();
      } catch (err) {
        showToast(err.message || "Không thể thu hồi quyền Seller", "error");
      } finally {
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = "Thu hồi quyền Seller";
        }
      }
    });
  }
});
