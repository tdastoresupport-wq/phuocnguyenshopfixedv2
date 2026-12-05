/**
 * Admin Users Controller (users.js)
 * Phước Nguyễn Store V5 — Strict CSP · Zero Phantom Wallet Data · RBAC Hierarchy
 */

import {
  initAdminApp,
  getCurrentAdminUser,
  fetchAdminApi,
  formatCurrency,
  formatDate,
  showToast,
  openModal,
  closeModal,
  createIdempotencyKey,
  escapeHtml,
} from "./admin.js";

let currentPage = 1;
let totalUserPages = 1;
let currentRole = "";
let currentStatus = "";
let currentSearch = "";
let selectedUserId = null;
let selectedWalletUserId = null;
let selectedDetailUserId = null;
let currentAdmin = null;

function syncUserPagination(page, totalPages, total) {
  totalUserPages = Math.max(1, Number(totalPages || 1));
  const infoEl = document.getElementById("pagination-info");
  const indicatorEl = document.getElementById("users-page-indicator");
  const prevBtn = document.getElementById("btn-prev-users");
  const nextBtn = document.getElementById("btn-next-users");

  const label = total === 0
    ? "Hiển thị 0 / 0 tài khoản"
    : `Trang ${page} / ${totalUserPages} · Tổng ${total} tài khoản`;
  if (infoEl) infoEl.textContent = label;
  if (indicatorEl) indicatorEl.textContent = `Trang ${page} / ${totalUserPages}`;
  if (prevBtn) prevBtn.disabled = page <= 1;
  if (nextBtn) nextBtn.disabled = page >= totalUserPages;
}

function renderWalletSummaryValue(walletInfo) {
  if (walletInfo?.error) {
    return '<span class="stat-val stat-value-danger">Lỗi truy vấn ví</span>';
  }
  if (!walletInfo || walletInfo.exists === false) {
    return '<span class="stat-val stat-value-warning">Chưa khởi tạo ví</span>';
  }
  return `<span class="stat-val">${formatCurrency(walletInfo.balance)}</span>`;
}

function renderUserDetailModal(u) {
  const body = document.getElementById("user-detail-body");
  if (!body) return;

  const isLocked = u.status === "banned" || u.status === "suspended";
  let statusBadge = '<span class="badge badge-success">Hoạt động</span>';
  if (isLocked) {
    statusBadge = '<span class="badge badge-danger">Đã khóa</span>';
  } else if (u.status === "inactive") {
    statusBadge = '<span class="badge badge-warning">Chưa kích hoạt</span>';
  }

  let roleBadge = '<span class="badge badge-secondary">Khách hàng</span>';
  if (u.role === "admin") roleBadge = '<span class="badge badge-info">Quản trị viên</span>';
  else if (u.role === "super_admin") roleBadge = '<span class="badge badge-warning">Super Admin</span>';

  const totalSpent = u.total_spent ?? 0;
  const totalOrders = u.total_orders ?? (u.recent_orders?.length || 0);

  let ordersHtml = '<p class="cell-sub">Chưa có đơn hàng nào.</p>';
  if (Array.isArray(u.recent_orders) && u.recent_orders.length > 0) {
    ordersHtml = `
      <div class="table-wrapper">
        <table class="admin-table">
          <thead>
            <tr>
              <th>Mã đơn</th>
              <th>Tổng tiền</th>
              <th>Thanh toán</th>
              <th>Xử lý</th>
              <th>Thời gian</th>
            </tr>
          </thead>
          <tbody>
            ${u.recent_orders
              .map(
                (o) => `
              <tr>
                <td><code class="cell-title">${escapeHtml(o.order_code)}</code></td>
                <td><strong>${formatCurrency(o.total_amount)}</strong></td>
                <td><span class="badge ${o.payment_status === "paid" ? "badge-success" : "badge-secondary"}">${escapeHtml(o.payment_status)}</span></td>
                <td><span class="badge ${o.order_status === "completed" ? "badge-success" : "badge-secondary"}">${escapeHtml(o.order_status)}</span></td>
                <td>${formatDate(o.created_at)}</td>
              </tr>
            `
              )
              .join("")}
          </tbody>
        </table>
      </div>
    `;
  }

  const isSelf = currentAdmin?.id && u.id === currentAdmin.id;
  const btnDetailWallet = document.getElementById("btn-detail-manage-wallet");
  if (btnDetailWallet) {
    btnDetailWallet.disabled = Boolean(isSelf);
    btnDetailWallet.title = isSelf ? "Không thể tự điều chỉnh ví của chính mình" : "";
  }

  body.innerHTML = `
    <div class="user-stats-strip">
      <div class="user-stat-card">
        <span class="stat-lbl">Số dư ví</span>
        ${renderWalletSummaryValue(u.wallet)}
      </div>
      <div class="user-stat-card">
        <span class="stat-lbl">Tổng chi tiêu</span>
        <span class="stat-val">${formatCurrency(totalSpent)}</span>
      </div>
      <div class="user-stat-card">
        <span class="stat-lbl">Đơn hàng</span>
        <span class="stat-val">${escapeHtml(String(totalOrders))}</span>
      </div>
      <div class="user-stat-card">
        <span class="stat-lbl">Phiên làm việc</span>
        <span class="stat-val">${escapeHtml(String(u.active_sessions_count || 0))}</span>
      </div>
    </div>

    <div class="user-detail-meta-grid">
      <div>
        <p><strong>Mã ID:</strong> <code>${escapeHtml(u.id)}</code></p>
        <p><strong>Tài khoản:</strong> ${escapeHtml(u.username)}</p>
        <p><strong>Họ &amp; Tên:</strong> ${escapeHtml(u.full_name || "—")}</p>
        <p><strong>Email:</strong> ${escapeHtml(u.email)} ${u.email_verified_at ? '<span class="badge badge-success">Đã xác minh</span>' : '<span class="badge badge-secondary">Chưa xác minh</span>'}</p>
      </div>
      <div>
        <p><strong>Số điện thoại:</strong> ${escapeHtml(u.phone || "—")}</p>
        <p><strong>Vai trò:</strong> ${roleBadge}</p>
        <p><strong>Trạng thái:</strong> ${statusBadge}</p>
        <p><strong>Ngày tạo:</strong> ${formatDate(u.created_at)}</p>
        <p><strong>Đăng nhập cuối:</strong> ${formatDate(u.last_login_at)}</p>
      </div>
    </div>

    <div class="order-detail-section">
      <h4 class="order-detail-subhead">Đơn hàng gần đây</h4>
      ${ordersHtml}
    </div>
  `;
}

function setWalletFormEnabled(enabled) {
  const actionSelect = document.getElementById("wallet-action-select");
  const amountInput = document.getElementById("wallet-amount-input");
  const reasonInput = document.getElementById("wallet-reason-input");
  const refInput = document.getElementById("wallet-ref-input");
  const btnSubmit = document.getElementById("btn-submit-wallet");
  if (actionSelect) actionSelect.disabled = !enabled;
  if (amountInput) amountInput.disabled = !enabled;
  if (reasonInput) reasonInput.disabled = !enabled;
  if (refInput) refInput.disabled = !enabled;
  if (btnSubmit) btnSubmit.disabled = !enabled;
}

async function refreshWalletModalState(userId) {
  const balanceEl = document.getElementById("wallet-current-balance");
  const initBox = document.getElementById("wallet-init-box");
  if (balanceEl) balanceEl.textContent = "Đang kiểm tra trạng thái ví...";
  if (initBox) initBox.classList.add("is-hidden");
  setWalletFormEnabled(false);

  try {
    const res = await fetchAdminApi(`/api/v1/admin/wallets/${encodeURIComponent(userId)}`);
    const exists = Boolean(res?.data?.wallet_exists && res?.data?.wallet);
    if (!exists) {
      if (balanceEl) balanceEl.textContent = "Chưa khởi tạo ví";
      if (initBox) initBox.classList.remove("is-hidden");
      setWalletFormEnabled(false);
      return;
    }

    const bal = Number(res.data.wallet.balance ?? 0);
    if (balanceEl) balanceEl.textContent = formatCurrency(bal);
    if (initBox) initBox.classList.add("is-hidden");
    setWalletFormEnabled(true);
  } catch (err) {
    if (balanceEl) balanceEl.textContent = "Lỗi tải thông tin ví";
    if (initBox) initBox.classList.add("is-hidden");
    setWalletFormEnabled(false);
    showToast(err.message, "error");
  }
}

function openWalletModal(userId, username) {
  selectedWalletUserId = userId;
  const nameEl = document.getElementById("wallet-user-name");
  if (nameEl) nameEl.textContent = username;

  const amountInput = document.getElementById("wallet-amount-input");
  const reasonInput = document.getElementById("wallet-reason-input");
  const refInput = document.getElementById("wallet-ref-input");
  const actionSelect = document.getElementById("wallet-action-select");
  if (amountInput) amountInput.value = "";
  if (reasonInput) reasonInput.value = "";
  if (refInput) refInput.value = "";
  if (actionSelect) actionSelect.value = "credit";

  openModal("modal-user-wallet");
  refreshWalletModalState(selectedWalletUserId);
}

async function loadUsers(page = 1) {
  const tbody = document.getElementById("users-tbody");
  try {
    currentPage = Math.max(1, page);
    const params = new URLSearchParams({ page: String(currentPage), limit: "15" });
    if (currentRole) params.set("role", currentRole);
    if (currentStatus) params.set("status", currentStatus);
    if (currentSearch) params.set("search", currentSearch);

    const res = await fetchAdminApi(`/api/v1/admin/users?${params.toString()}`);
    const users = Array.isArray(res?.data) ? res.data : (res?.data?.users || res?.data?.items || []);
    const total = Number(res?.data?.total ?? users.length);
    const totalPages = Number(res?.data?.totalPages ?? Math.max(1, Math.ceil(total / 15)));

    syncUserPagination(currentPage, totalPages, total);

    if (!users || users.length === 0) {
      if (tbody) {
        tbody.innerHTML = '<tr><td colspan="7" class="table-empty-cell">Không tìm thấy tài khoản người dùng nào phù hợp.</td></tr>';
      }
      return;
    }

    const currentAdminId = currentAdmin?.id || null;
    const isSuperAdmin = currentAdmin?.role === "super_admin";

    tbody.innerHTML = users
      .map((u) => {
        let roleBadge = '<span class="badge badge-secondary">Khách hàng</span>';
        if (u.role === "admin") roleBadge = '<span class="badge badge-info">Admin</span>';
        else if (u.role === "super_admin") roleBadge = '<span class="badge badge-warning">Super Admin</span>';

        const isLocked = u.status === "banned" || u.status === "suspended";
        const isInactive = u.status === "inactive";
        let statusBadge = '<span class="badge badge-success">Hoạt động</span>';
        if (isLocked) {
          statusBadge = '<span class="badge badge-danger">Đã khóa</span>';
        } else if (isInactive) {
          statusBadge = '<span class="badge badge-warning">Chưa kích hoạt</span>';
        }

        const isSelf = currentAdminId && (u.id === currentAdminId || u.username === currentAdmin?.username);
        const isTargetStaff = u.role === "admin" || u.role === "super_admin";
        const orderStats = u.orders_count ? ` · ${u.orders_count} đơn (${formatCurrency(u.total_spent || 0)})` : "";

        let statusBtnHtml = "";
        if (isSelf) {
          statusBtnHtml = '<button type="button" class="btn btn-secondary btn-sm" disabled title="Không thể tự khóa tài khoản của chính mình">Khóa</button>';
        } else if (isTargetStaff && !isSuperAdmin) {
          statusBtnHtml = '<button type="button" class="btn btn-secondary btn-sm" disabled title="Chỉ Super Admin mới có quyền khóa/mở khóa tài khoản Quản trị viên">Khóa</button>';
        } else {
          statusBtnHtml = `
            <button type="button" class="btn btn-secondary btn-sm btn-toggle-status" data-id="${escapeHtml(u.id)}" data-status="${escapeHtml(u.status)}" data-user="${escapeHtml(u.username)}">
              ${isLocked ? "Mở khóa" : "Khóa"}
            </button>
          `;
        }

        let walletBtnHtml = "";
        if (isSelf) {
          walletBtnHtml = '<button type="button" class="btn btn-secondary btn-sm" disabled title="Không thể tự điều chỉnh số dư ví của chính mình">Ví (+/-)</button>';
        } else {
          walletBtnHtml = `
            <button type="button" class="btn btn-secondary btn-sm btn-manage-wallet" data-id="${escapeHtml(u.id)}" data-user="${escapeHtml(u.username)}" title="Quản lý ví">
              Ví (+/-)
            </button>
          `;
        }

        let roleBtnHtml = "";
        if (isSelf) {
          roleBtnHtml = '<button type="button" class="btn btn-secondary btn-sm" disabled title="Không thể tự đổi vai trò của chính mình">Phân quyền</button>';
        } else if (!isSuperAdmin) {
          roleBtnHtml = '<button type="button" class="btn btn-secondary btn-sm" disabled title="Chỉ Super Admin mới có quyền phân quyền">Phân quyền</button>';
        } else {
          roleBtnHtml = `
            <button type="button" class="btn btn-secondary btn-sm btn-change-role" data-id="${escapeHtml(u.id)}" data-role="${escapeHtml(u.role)}" data-user="${escapeHtml(u.username)}">
              Phân quyền
            </button>
          `;
        }

        return `
          <tr>
            <td>
              <button type="button" class="cell-link-btn btn-view-detail" data-id="${escapeHtml(u.id)}" data-user="${escapeHtml(u.username)}" title="Xem hồ sơ chi tiết">
                <span class="cell-title">${escapeHtml(u.username)}</span>
              </button>
              <span class="cell-sub">${escapeHtml(u.full_name || "—")}${orderStats}</span>
            </td>
            <td>${escapeHtml(u.email)}</td>
            <td>${escapeHtml(u.phone || "—")}</td>
            <td>${roleBadge}</td>
            <td>${statusBadge}</td>
            <td>${formatDate(u.last_login_at)}</td>
            <td>
              <div class="cell-actions">
                <button type="button" class="btn btn-secondary btn-sm btn-view-detail" data-id="${escapeHtml(u.id)}" data-user="${escapeHtml(u.username)}" title="Xem hồ sơ chi tiết">
                  Chi tiết
                </button>
                ${walletBtnHtml}
                ${statusBtnHtml}
                ${roleBtnHtml}
              </div>
            </td>
          </tr>
        `;
      })
      .join("");

    document.querySelectorAll(".btn-view-detail").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const userId = btn.getAttribute("data-id");
        const username = btn.getAttribute("data-user");
        selectedDetailUserId = userId;

        const nameEl = document.getElementById("detail-user-name");
        const bodyEl = document.getElementById("user-detail-body");
        if (nameEl) nameEl.textContent = username;
        if (bodyEl) bodyEl.innerHTML = '<div class="table-empty-cell">Đang tải thông tin chi tiết...</div>';

        openModal("modal-user-detail");

        try {
          const detailRes = await fetchAdminApi(`/api/v1/admin/users/${encodeURIComponent(userId)}`);
          const userDetail = detailRes?.data || {};
          renderUserDetailModal(userDetail);
        } catch (err) {
          if (bodyEl) bodyEl.innerHTML = `<div class="table-error-cell">${escapeHtml(err.message)}</div>`;
        }
      });
    });

    document.querySelectorAll(".btn-manage-wallet").forEach((btn) => {
      btn.addEventListener("click", () => {
        const userId = btn.getAttribute("data-id");
        const username = btn.getAttribute("data-user");
        openWalletModal(userId, username);
      });
    });

    document.querySelectorAll(".btn-toggle-status").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.getAttribute("data-id");
        const currentSt = btn.getAttribute("data-status");
        const username = btn.getAttribute("data-user");
        const isCurrentlyLocked = currentSt === "banned" || currentSt === "suspended";
        const nextStatus = isCurrentlyLocked ? "active" : "banned";
        const actionLabel = isCurrentlyLocked ? "mở khóa" : "tạm khóa";

        if (confirm(`Bạn có chắc chắn muốn ${actionLabel} tài khoản "${username}" không?`)) {
          btn.disabled = true;
          btn.textContent = "Đang xử lý...";
          try {
            await fetchAdminApi(`/api/v1/admin/users/${encodeURIComponent(id)}/status`, {
              method: "PUT",
              body: JSON.stringify({ status: nextStatus, reason: `Admin ${actionLabel} tài khoản qua bảng điều khiển` }),
            });
            showToast(`Đã ${actionLabel} tài khoản "${username}" thành công.`, "success");
            loadUsers(currentPage);
          } catch (err) {
            showToast(err.message, "error");
            btn.disabled = false;
            btn.textContent = isCurrentlyLocked ? "Mở khóa" : "Khóa";
          }
        }
      });
    });

    document.querySelectorAll(".btn-change-role").forEach((btn) => {
      btn.addEventListener("click", () => {
        selectedUserId = btn.getAttribute("data-id");
        const username = btn.getAttribute("data-user");
        const role = btn.getAttribute("data-role");

        const nameEl = document.getElementById("role-user-name");
        const selectEl = document.getElementById("role-select");
        if (nameEl) nameEl.textContent = username;
        if (selectEl) selectEl.value = role;

        openModal("modal-change-role");
      });
    });
  } catch (err) {
    if (tbody) {
      tbody.innerHTML = `<tr><td colspan="7" class="table-error-cell">Không thể tải danh sách người dùng: ${escapeHtml(err.message)}</td></tr>`;
    }
    const infoEl = document.getElementById("pagination-info");
    if (infoEl) infoEl.textContent = "Lỗi tải dữ liệu";
    showToast(err.message, "error");
  }
}

document.addEventListener("DOMContentLoaded", async () => {
  const authed = await initAdminApp();
  if (!authed) return;

  currentAdmin = getCurrentAdminUser() || authed;

  loadUsers(1);

  const prevBtn = document.getElementById("btn-prev-users");
  const nextBtn = document.getElementById("btn-next-users");
  if (prevBtn) {
    prevBtn.addEventListener("click", () => {
      if (currentPage > 1) loadUsers(currentPage - 1);
    });
  }
  if (nextBtn) {
    nextBtn.addEventListener("click", () => {
      if (currentPage < totalUserPages) loadUsers(currentPage + 1);
    });
  }

  const roleFilter = document.getElementById("user-filter-role");
  if (roleFilter) {
    roleFilter.addEventListener("change", (e) => {
      currentRole = e.target.value;
      loadUsers(1);
    });
  }

  const statusFilter = document.getElementById("user-filter-status");
  if (statusFilter) {
    statusFilter.addEventListener("change", (e) => {
      currentStatus = e.target.value;
      loadUsers(1);
    });
  }

  const searchInput = document.getElementById("user-search-input");
  if (searchInput) {
    let timeout;
    searchInput.addEventListener("input", (e) => {
      clearTimeout(timeout);
      timeout = setTimeout(() => {
        currentSearch = e.target.value.trim();
        loadUsers(1);
      }, 350);
    });
  }

  const formRole = document.getElementById("form-change-role");
  if (formRole) {
    formRole.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!selectedUserId) return;
      const newRole = document.getElementById("role-select").value;
      const btnSubmit = document.getElementById("btn-submit-role");

      if (btnSubmit) {
        btnSubmit.disabled = true;
        btnSubmit.textContent = "Đang lưu...";
      }

      try {
        await fetchAdminApi(`/api/v1/admin/users/${encodeURIComponent(selectedUserId)}/role`, {
          method: "PUT",
          body: JSON.stringify({ role: newRole }),
        });
        showToast("Đã cập nhật vai trò người dùng thành công.", "success");
        closeModal("modal-change-role");
        loadUsers(currentPage);
      } catch (err) {
        showToast(err.message, "error");
      } finally {
        if (btnSubmit) {
          btnSubmit.disabled = false;
          btnSubmit.textContent = "Lưu phân quyền";
        }
      }
    });
  }

  const btnDetailManageWallet = document.getElementById("btn-detail-manage-wallet");
  if (btnDetailManageWallet) {
    btnDetailManageWallet.addEventListener("click", () => {
      const username = document.getElementById("detail-user-name")?.textContent || "người dùng";
      closeModal("modal-user-detail");
      if (selectedDetailUserId) {
        openWalletModal(selectedDetailUserId, username);
      }
    });
  }

  const btnCreateWallet = document.getElementById("btn-create-user-wallet");
  if (btnCreateWallet) {
    btnCreateWallet.addEventListener("click", async () => {
      if (!selectedWalletUserId) return;
      btnCreateWallet.disabled = true;
      btnCreateWallet.textContent = "Đang khởi tạo...";
      try {
        await fetchAdminApi(`/api/v1/admin/wallets/${encodeURIComponent(selectedWalletUserId)}/create`, {
          method: "POST",
          headers: { "Idempotency-Key": createIdempotencyKey("wal_create") },
        });
        showToast("Đã khởi tạo ví người dùng thành công.", "success");
        await refreshWalletModalState(selectedWalletUserId);
      } catch (err) {
        showToast(err.message, "error");
      } finally {
        btnCreateWallet.disabled = false;
        btnCreateWallet.textContent = "Khởi tạo ví ngay";
      }
    });
  }

  const formWallet = document.getElementById("form-user-wallet");
  if (formWallet) {
    formWallet.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!selectedWalletUserId) return;

      const action = document.getElementById("wallet-action-select").value;
      const amountVal = document.getElementById("wallet-amount-input").value.trim();
      if (!/^\d+$/.test(amountVal)) {
        showToast("Số tiền điều chỉnh phải là số nguyên dương VND.", "error");
        return;
      }
      const amount = parseInt(amountVal, 10);
      const reason = document.getElementById("wallet-reason-input").value.trim();
      const externalRef = document.getElementById("wallet-ref-input").value.trim();

      if (!amount || amount <= 0) {
        showToast("Vui lòng nhập số tiền hợp lệ (> 0).", "error");
        return;
      }
      if (!reason || reason.length < 5) {
        showToast("Vui lòng nhập lý do tối thiểu 5 ký tự.", "error");
        return;
      }

      const actionText = action === "credit" ? "cộng" : "trừ";
      const userName = document.getElementById("wallet-user-name")?.textContent || "người dùng";
      const confirmMsg = `Xác nhận ${actionText} ${formatCurrency(amount)} cho tài khoản "${userName}"?`;
      if (!confirm(confirmMsg)) return;

      const btnSubmit = document.getElementById("btn-submit-wallet");
      if (btnSubmit) {
        btnSubmit.disabled = true;
        btnSubmit.textContent = "Đang xử lý...";
      }

      try {
        await fetchAdminApi(`/api/v1/admin/wallets/${encodeURIComponent(selectedWalletUserId)}/adjust`, {
          method: "POST",
          headers: { "Idempotency-Key": createIdempotencyKey("wal_adj") },
          body: JSON.stringify({
            action,
            amount,
            reason,
            externalRef: externalRef || undefined,
          }),
        });
        showToast(`Đã ${actionText} tiền ví thành công.`, "success");
        closeModal("modal-user-wallet");
        loadUsers(currentPage);
      } catch (err) {
        showToast(err.message, "error");
      } finally {
        if (btnSubmit) {
          btnSubmit.disabled = false;
          btnSubmit.textContent = "Xác nhận điều chỉnh";
        }
      }
    });
  }
});
