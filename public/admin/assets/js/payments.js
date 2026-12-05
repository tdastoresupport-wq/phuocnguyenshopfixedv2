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
let totalTxPages = 1;
let currentReconcilePage = 1;
let totalReconcilePages = 1;
let currentWalletPage = 1;
let currentWalletTotalPages = 1;
let lastSuccessfulOverview = null;

async function loadProviderStatuses() {
  const container = document.getElementById("provider-status-container");
  if (!container) return;
  try {
    const res = await fetchAdminApi("/api/v1/admin/payments/providers");
    const list = res?.data || [];
    if (list.length === 0) {
      container.innerHTML = '<div class="provider-badge-card">Không có cổng thanh toán nào được đăng ký.</div>';
      return;
    }
    container.innerHTML = list
      .map((p) => {
        let badge = '<span class="badge badge-secondary">Chưa cấu hình</span>';
        if (p.is_default) {
          badge = '<span class="badge badge-success">Mặc định &amp; Đang hoạt động</span>';
        } else if (p.is_configured) {
          badge = '<span class="badge badge-info">Đã cấu hình</span>';
        }
        return `
          <div class="provider-badge-card">
            <strong>${escapeHtml(p.display_name)}</strong>
            ${badge}
          </div>
        `;
      })
      .join("");
  } catch (err) {
    container.innerHTML = `<div class="provider-badge-card table-error-cell">Không thể kiểm tra trạng thái cổng: ${escapeHtml(err.message)}</div>`;
  }
}

function getStatusBadge(status) {
  switch (status) {
    case "paid":
      return '<span class="badge badge-success">Đã thanh toán</span>';
    case "pending":
      return '<span class="badge badge-warning">Đang chờ</span>';
    case "failed":
      return '<span class="badge badge-danger">Thất bại</span>';
    case "refunded":
      return '<span class="badge badge-info">Đã hoàn tiền</span>';
    default:
      return `<span class="badge badge-secondary">${escapeHtml(status || "N/A")}</span>`;
  }
}

function getIssueBadge(type) {
  switch (type) {
    case "underpaid":
      return '<span class="badge badge-danger">Chuyển thiếu tiền</span>';
    case "overpaid":
      return '<span class="badge badge-warning">Chuyển thừa tiền</span>';
    case "unknown_order":
      return '<span class="badge badge-danger">Không khớp mã đơn</span>';
    case "cancelled_order":
      return '<span class="badge badge-danger">Đơn đã hủy/hoàn</span>';
    case "duplicate_webhook":
      return '<span class="badge badge-info">Webhook trùng lặp</span>';
    default:
      return `<span class="badge badge-secondary">${escapeHtml(type || "Khác")}</span>`;
  }
}

async function loadOverview() {
  const totalAmountEl = document.getElementById("kpi-total-amount");
  const paidTxEl = document.getElementById("kpi-paid-tx");
  const totalTxEl = document.getElementById("kpi-total-tx");
  const pendingTxEl = document.getElementById("kpi-pending-tx");
  const pendingIssuesEl = document.getElementById("kpi-pending-issues");
  const tabBadgeEl = document.getElementById("tab-issue-badge");
  const errorNotice = document.getElementById("kpi-error-notice");

  if (!lastSuccessfulOverview) {
    if (totalAmountEl) totalAmountEl.textContent = "—";
    if (paidTxEl) paidTxEl.textContent = "Đang tải dữ liệu...";
    if (totalTxEl) totalTxEl.textContent = "—";
    if (pendingTxEl) pendingTxEl.textContent = "—";
    if (pendingIssuesEl) pendingIssuesEl.textContent = "—";
  }

  try {
    const res = await fetchAdminApi("/api/v1/admin/payments/overview");
    if (!res || !res.success || !res.data) {
      throw new Error(res?.error?.message || "Dữ liệu phản hồi từ máy chủ không hợp lệ.");
    }
    const data = res.data;
    const tx = data.transactions;
    const issues = data.issues;
    if (!tx || !issues) {
      throw new Error("Cấu trúc dữ liệu tổng quan thanh toán không đúng định dạng.");
    }

    lastSuccessfulOverview = data;

    if (totalAmountEl) totalAmountEl.textContent = formatCurrency(tx.totalAmount ?? 0);
    if (paidTxEl) paidTxEl.textContent = `${tx.paid ?? 0} giao dịch thành công`;
    if (totalTxEl) totalTxEl.textContent = String(tx.total ?? 0);
    if (pendingTxEl) pendingTxEl.textContent = String(tx.pending ?? 0);
    if (pendingIssuesEl) pendingIssuesEl.textContent = String(issues.pending ?? 0);
    if (tabBadgeEl) tabBadgeEl.textContent = String(issues.pending ?? 0);

    if (errorNotice) errorNotice.classList.add("is-hidden");
  } catch (err) {
    if (errorNotice) errorNotice.classList.remove("is-hidden");

    if (!lastSuccessfulOverview) {
      if (totalAmountEl) totalAmountEl.textContent = "—";
      if (paidTxEl) paidTxEl.textContent = "Lỗi tải dữ liệu";
      if (totalTxEl) totalTxEl.textContent = "—";
      if (pendingTxEl) pendingTxEl.textContent = "—";
      if (pendingIssuesEl) pendingIssuesEl.textContent = "—";
      if (tabBadgeEl) tabBadgeEl.textContent = "—";
    } else {
      showToast("Không thể làm mới số liệu đối soát tài chính. Đang giữ số liệu xác thực gần nhất.", "warning");
    }
  }
}

async function loadTransactions() {
  const tableBody = document.getElementById("tx-table-body");
  if (!tableBody) return;
  tableBody.innerHTML = '<tr><td colspan="7" class="table-empty-cell">Đang tải lịch sử giao dịch thanh toán...</td></tr>';

  const provider = document.getElementById("filter-tx-provider")?.value || "all";
  const status = document.getElementById("filter-tx-status")?.value || "all";
  const search = document.getElementById("search-tx-input")?.value?.trim() || "";
  const query = new URLSearchParams({
    page: String(currentPage),
    limit: "20",
    provider,
    status,
    search,
  });

  const pageInfo = document.getElementById("tx-pagination-info");
  const prevBtn = document.getElementById("btn-prev-tx");
  const nextBtn = document.getElementById("btn-next-tx");

  try {
    const res = await fetchAdminApi(`/api/v1/admin/payments/transactions?${query.toString()}`);
    const data = res?.data || {};
    const items = data.items || [];
    const total = Number(data.total ?? items.length);
    totalTxPages = Math.max(1, Number(data.totalPages ?? Math.ceil(total / 20)));

    if (pageInfo) pageInfo.textContent = `Trang ${currentPage} / ${totalTxPages} · Tổng ${total} giao dịch`;
    if (prevBtn) prevBtn.disabled = currentPage <= 1;
    if (nextBtn) nextBtn.disabled = currentPage >= totalTxPages;

    if (items.length === 0) {
      tableBody.innerHTML = '<tr><td colspan="7" class="table-empty-cell">Chưa có giao dịch thanh toán nào khớp bộ lọc.</td></tr>';
      return;
    }

    tableBody.innerHTML = items
      .map(
        (t) => `
        <tr>
          <td>
            <span class="cell-title"><code>${escapeHtml(t.order_code || t.payment_reference || "N/A")}</code></span>
            ${t.customer_name ? `<span class="cell-sub">${escapeHtml(t.customer_name)}</span>` : ""}
          </td>
          <td><span class="badge badge-info">${escapeHtml(t.provider || "manual")}</span></td>
          <td><strong>${formatCurrency(t.amount)}</strong></td>
          <td><code>${escapeHtml(t.provider_transaction_id || "—")}</code></td>
          <td>${getStatusBadge(t.status)}</td>
          <td>${formatDate(t.created_at)}</td>
          <td>${formatDate(t.paid_at)}</td>
        </tr>
      `
      )
      .join("");
  } catch (err) {
    tableBody.innerHTML = `<tr><td colspan="7" class="table-error-cell">${escapeHtml(err.message || "Không thể tải danh sách giao dịch.")}</td></tr>`;
    if (pageInfo) pageInfo.textContent = "Lỗi tải dữ liệu";
  }
}

async function loadReconciliation(page = 1) {
  currentReconcilePage = Math.max(1, page);
  const tableBody = document.getElementById("reconcile-table-body");
  if (!tableBody) return;
  tableBody.innerHTML = '<tr><td colspan="8" class="table-empty-cell">Đang kiểm tra hàng đợi đối soát...</td></tr>';

  const pageInfo = document.getElementById("reconcile-pagination-info");
  const prevBtn = document.getElementById("btn-prev-reconcile");
  const nextBtn = document.getElementById("btn-next-reconcile");

  try {
    const query = new URLSearchParams({ page: String(currentReconcilePage), limit: "20" });
    const res = await fetchAdminApi(`/api/v1/admin/payments/reconciliation?${query.toString()}`);
    const data = res?.data || {};
    const items = data.items || [];
    const total = Number(data.total ?? items.length);
    totalReconcilePages = Math.max(1, Number(data.totalPages ?? Math.ceil(total / 20)));

    if (pageInfo) pageInfo.textContent = `Trang ${currentReconcilePage} / ${totalReconcilePages} · Tổng ${total} mục`;
    if (prevBtn) prevBtn.disabled = currentReconcilePage <= 1;
    if (nextBtn) nextBtn.disabled = currentReconcilePage >= totalReconcilePages;

    if (items.length === 0) {
      tableBody.innerHTML = '<tr><td colspan="8" class="table-empty-cell">Hiện không có khoản lệch đối soát nào cần xử lý thủ công.</td></tr>';
      return;
    }

    tableBody.innerHTML = items
      .map(
        (r) => `
        <tr>
          <td><code>${escapeHtml(r.order_code || "Không xác định")}</code></td>
          <td>${getIssueBadge(r.issue_type)}</td>
          <td><span class="badge badge-info">${escapeHtml(r.provider || "manual")}</span></td>
          <td>${r.expected_amount !== null ? formatCurrency(r.expected_amount) : "—"}</td>
          <td><strong class="stat-value-danger">${r.received_amount !== null ? formatCurrency(r.received_amount) : "—"}</strong></td>
          <td>${r.status === "resolved" ? '<span class="badge badge-success">Đã xử lý</span>' : '<span class="badge badge-danger">Chờ đối soát</span>'}</td>
          <td>${formatDate(r.created_at)}</td>
          <td>
            ${
              r.status === "pending"
                ? `<button type="button" class="btn btn-sm btn-primary btn-resolve" data-id="${escapeHtml(r.id)}" data-desc="Sự cố: ${escapeHtml(r.issue_type)} · Tiền nhận: ${escapeHtml(formatCurrency(r.received_amount || 0))}">Xử lý</button>`
                : `<span class="cell-sub">${escapeHtml(r.resolution_note || "Đã hoàn tất")}</span>`
            }
          </td>
        </tr>
      `
      )
      .join("");

    document.querySelectorAll(".btn-resolve").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.getElementById("resolve-item-id").value = btn.dataset.id || "";
        document.getElementById("resolve-item-desc").textContent = btn.dataset.desc || "Mục đối soát cần kiểm tra";
        document.getElementById("resolve-note-input").value = "";
        openModal("modal-resolve-reconcile");
      });
    });
  } catch (err) {
    tableBody.innerHTML = `<tr><td colspan="8" class="table-error-cell">${escapeHtml(err.message || "Không thể tải hàng đợi đối soát.")}</td></tr>`;
    if (pageInfo) pageInfo.textContent = "Lỗi tải dữ liệu";
  }
}

async function handleConfirmResolve() {
  const id = document.getElementById("resolve-item-id")?.value;
  const note = document.getElementById("resolve-note-input")?.value?.trim();
  if (!note || note.length < 5) {
    showToast("Vui lòng nhập ghi chú đối soát tối thiểu 5 ký tự.", "warning");
    return;
  }
  try {
    await fetchAdminApi(`/api/v1/admin/payments/reconciliation/${encodeURIComponent(id)}/resolve`, {
      method: "POST",
      body: JSON.stringify({ resolutionNote: note }),
    });
    showToast("Đã đánh dấu xử lý mục đối soát thành công.", "success");
    closeModal("modal-resolve-reconcile");
    loadOverview();
    loadReconciliation(currentReconcilePage);
  } catch (err) {
    showToast(err.message || "Không thể xử lý mục đối soát.", "error");
  }
}

async function loadWallets(page = 1) {
  currentWalletPage = Math.max(1, page);
  const tbody = document.getElementById("wallet-table-body");
  if (!tbody) return;
  tbody.innerHTML = '<tr><td colspan="6" class="table-empty-cell">Đang tải danh sách ví...</td></tr>';

  const search = document.getElementById("search-wallet-input")?.value?.trim() || "";
  const params = new URLSearchParams({ page: String(currentWalletPage), limit: "15" });
  if (search) params.set("search", search);

  try {
    const res = await fetchAdminApi(`/api/v1/admin/wallets?${params.toString()}`);
    const data = res?.data || { items: [], total: 0, totalPages: 1, page: 1 };
    currentWalletTotalPages = Math.max(1, Number(data.totalPages || 1));

    const badge = document.getElementById("tab-wallets-count");
    if (badge) badge.textContent = String(data.total ?? 0);

    const pageInfo = document.getElementById("wallet-pagination-info");
    if (pageInfo) pageInfo.textContent = `Trang ${data.page || currentWalletPage} / ${currentWalletTotalPages} · Tổng ${data.total ?? 0} tài khoản`;

    const prevBtn = document.getElementById("btn-prev-wallet");
    const nextBtn = document.getElementById("btn-next-wallet");
    if (prevBtn) prevBtn.disabled = currentWalletPage <= 1;
    if (nextBtn) nextBtn.disabled = currentWalletPage >= currentWalletTotalPages;

    if (!data.items || data.items.length === 0) {
      tbody.innerHTML = '<tr><td colspan="6" class="table-empty-cell">Không tìm thấy tài khoản nào phù hợp.</td></tr>';
      return;
    }

    const currentAdmin = getCurrentAdminUser();

    tbody.innerHTML = data.items
      .map((w) => {
        const rawUserDisplay = w.full_name
          ? `${w.full_name} (@${w.username || "user"})`
          : (w.username || w.email || "Người dùng");
        const safeUserDisplay = escapeHtml(rawUserDisplay);
        const walletExists = Boolean(w.wallet_exists && w.id);
        const isSelf = currentAdmin?.id && w.user_id === currentAdmin.id;

        if (!walletExists) {
          return `
            <tr>
              <td>
                <strong>${safeUserDisplay}</strong>
                <div class="cell-sub">${escapeHtml(w.email || "")} · User ID: <code>${escapeHtml(w.user_id || "")}</code></div>
              </td>
              <td><span class="badge badge-warning">Chưa khởi tạo ví</span></td>
              <td>—</td>
              <td><span class="badge badge-secondary">Chưa tạo</span></td>
              <td>—</td>
              <td>
                <button type="button" class="btn btn-secondary btn-sm btn-init-wallet" data-user-id="${escapeHtml(w.user_id || "")}">Khởi tạo ví</button>
              </td>
            </tr>
          `;
        }

        const statusBadge =
          w.status === "active"
            ? '<span class="badge badge-success">Hoạt động</span>'
            : '<span class="badge badge-danger">Tạm khóa</span>';

        const adjustBtn = isSelf
          ? '<button type="button" class="btn btn-secondary btn-sm" disabled title="Không thể tự điều chỉnh ví của chính mình">Điều chỉnh</button>'
          : `<button type="button" class="btn btn-primary btn-sm btn-adjust-wallet" data-id="${escapeHtml(w.id)}" data-user="${safeUserDisplay}" data-balance="${Number(w.balance || 0)}">Điều chỉnh</button>`;

        return `
          <tr>
            <td>
              <strong>${safeUserDisplay}</strong>
              <div class="cell-sub">${escapeHtml(w.email || "")} · ID: <code>${escapeHtml(w.id)}</code></div>
            </td>
            <td><strong class="cell-price">${formatCurrency(w.balance || 0)}</strong></td>
            <td>${escapeHtml(w.currency || "VND")}</td>
            <td>${statusBadge}</td>
            <td>${formatDate(w.created_at)}</td>
            <td>
              <div class="cell-actions">
                <button type="button" class="btn btn-secondary btn-sm btn-view-ledger" data-id="${escapeHtml(w.id)}" data-user="${safeUserDisplay}" data-balance="${Number(w.balance || 0)}">Xem sổ cái</button>
                ${adjustBtn}
              </div>
            </td>
          </tr>
        `;
      })
      .join("");

    tbody.querySelectorAll(".btn-init-wallet").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const userId = btn.dataset.userId;
        if (!userId) return;
        btn.disabled = true;
        btn.textContent = "Đang tạo...";
        try {
          await fetchAdminApi(`/api/v1/admin/wallets/${encodeURIComponent(userId)}/create`, {
            method: "POST",
            headers: { "Idempotency-Key": createIdempotencyKey("wal_create") },
          });
          showToast("Đã khởi tạo tài khoản ví thành công.", "success");
          loadWallets(currentWalletPage);
        } catch (err) {
          showToast(err.message, "error");
          btn.disabled = false;
          btn.textContent = "Khởi tạo ví";
        }
      });
    });

    tbody.querySelectorAll(".btn-view-ledger").forEach((btn) => {
      btn.addEventListener("click", () => {
        openLedgerModal(btn.dataset.id, btn.dataset.user, Number(btn.dataset.balance));
      });
    });

    tbody.querySelectorAll(".btn-adjust-wallet").forEach((btn) => {
      btn.addEventListener("click", () => {
        openAdjustModal(btn.dataset.id, btn.dataset.user, Number(btn.dataset.balance));
      });
    });
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="6" class="table-error-cell">Lỗi tải danh sách ví: ${escapeHtml(err.message)}</td></tr>`;
  }
}

async function openLedgerModal(walletId, userDisplay, balance) {
  const summary = document.getElementById("ledger-wallet-summary");
  const tbody = document.getElementById("ledger-table-body");
  if (summary) {
    summary.innerHTML = `Ví: <strong>${escapeHtml(userDisplay)}</strong> | Số dư hiện tại: <strong class="cell-price">${formatCurrency(balance)}</strong> (ID: <code>${escapeHtml(walletId)}</code>)`;
  }
  if (tbody) tbody.innerHTML = '<tr><td colspan="6" class="table-empty-cell">Đang tải lịch sử sổ cái...</td></tr>';
  openModal("modal-wallet-ledger");

  try {
    const res = await fetchAdminApi(`/api/v1/admin/wallets/${encodeURIComponent(walletId)}`);
    const details = res?.data || {};
    const ledger = details.ledger || [];
    if (ledger.length === 0) {
      tbody.innerHTML = '<tr><td colspan="6" class="table-empty-cell">Ví chưa phát sinh biến động sổ cái nào.</td></tr>';
      return;
    }

    tbody.innerHTML = ledger
      .map((entry) => {
        const isPositive = Number(entry.amount) > 0;
        const amountClass = isPositive ? "text-success" : "text-danger";
        const sign = isPositive ? "+" : "";
        let typeBadge = '<span class="badge badge-secondary">Khác</span>';
        if (entry.entry_type === "topup" || entry.entry_type === "topup_bank") {
          typeBadge = '<span class="badge badge-success">Nạp tiền</span>';
        } else if (entry.entry_type === "payment" || entry.entry_type === "order_payment") {
          typeBadge = '<span class="badge badge-info">Thanh toán</span>';
        } else if (entry.entry_type === "refund" || entry.entry_type === "refund_to_wallet") {
          typeBadge = '<span class="badge badge-warning">Hoàn tiền</span>';
        } else if (entry.entry_type === "manual_credit") {
          typeBadge = '<span class="badge badge-success">Cộng thủ công</span>';
        } else if (entry.entry_type === "manual_debit") {
          typeBadge = '<span class="badge badge-danger">Trừ thủ công</span>';
        }

        return `
          <tr>
            <td><code>${escapeHtml(entry.id)}</code></td>
            <td>${typeBadge}</td>
            <td><strong class="${amountClass}">${sign}${formatCurrency(entry.amount)}</strong></td>
            <td><strong>${formatCurrency(entry.balance_after)}</strong></td>
            <td>
              <div>${escapeHtml(entry.reason || entry.description || "—")}</div>
              ${entry.reference_id ? `<div class="cell-sub">Ref: ${escapeHtml(entry.reference_id)}</div>` : ""}
            </td>
            <td>${formatDate(entry.created_at)}</td>
          </tr>
        `;
      })
      .join("");
  } catch (err) {
    if (tbody) tbody.innerHTML = `<tr><td colspan="6" class="table-error-cell">Lỗi tải sổ cái: ${escapeHtml(err.message)}</td></tr>`;
  }
}

function openAdjustModal(walletId, userDisplay, balance) {
  document.getElementById("adjust-wallet-id").value = walletId;
  const info = document.getElementById("adjust-wallet-info");
  if (info) {
    info.innerHTML = `Khách hàng: <strong>${escapeHtml(userDisplay)}</strong><br>Số dư hiện tại: <strong class="cell-price">${formatCurrency(balance)}</strong>`;
  }
  document.getElementById("adjust-action-select").value = "credit";
  document.getElementById("adjust-amount-input").value = "";
  document.getElementById("adjust-ref-input").value = "";
  document.getElementById("adjust-reason-input").value = "";
  openModal("modal-adjust-wallet");
}

async function handleConfirmAdjust() {
  const walletId = document.getElementById("adjust-wallet-id").value;
  const action = document.getElementById("adjust-action-select").value;
  const amountRaw = document.getElementById("adjust-amount-input").value.trim();
  if (!/^\d+$/.test(amountRaw)) {
    showToast("Vui lòng nhập số tiền nguyên dương VND.", "error");
    return;
  }
  const amount = parseInt(amountRaw, 10);
  const externalRef = document.getElementById("adjust-ref-input").value.trim();
  const reason = document.getElementById("adjust-reason-input").value.trim();

  if (!amount || amount <= 0) {
    showToast("Vui lòng nhập số tiền điều chỉnh hợp lệ lớn hơn 0.", "error");
    return;
  }
  if (!reason || reason.length < 5) {
    showToast("Vui lòng nhập lý do điều chỉnh tối thiểu 5 ký tự.", "error");
    return;
  }

  const btn = document.getElementById("btn-confirm-adjust");
  btn.disabled = true;
  btn.textContent = "Đang xử lý...";

  try {
    await fetchAdminApi(`/api/v1/admin/wallets/${encodeURIComponent(walletId)}/adjust`, {
      method: "POST",
      headers: { "Idempotency-Key": createIdempotencyKey("wal_adj") },
      body: JSON.stringify({
        action,
        amount,
        reason,
        externalRef: externalRef || undefined,
      }),
    });
    showToast("Điều chỉnh số dư ví thành công!", "success");
    closeModal("modal-adjust-wallet");
    loadWallets(currentWalletPage);
  } catch (err) {
    showToast(err.message, "error");
  } finally {
    btn.disabled = false;
    btn.textContent = "Xác nhận điều chỉnh";
  }
}

function setupTabsAndFilters() {
  const btnTx = document.getElementById("tab-btn-tx");
  const btnReconcile = document.getElementById("tab-btn-reconcile");
  const panelTx = document.getElementById("panel-transactions");
  const panelReconcile = document.getElementById("panel-reconciliation");
  const btnWallets = document.getElementById("tab-btn-wallets");
  const panelWallets = document.getElementById("panel-wallets");

  btnTx?.addEventListener("click", () => {
    btnTx.className = "btn btn-primary";
    if (btnReconcile) btnReconcile.className = "btn btn-secondary";
    if (btnWallets) btnWallets.className = "btn btn-secondary";
    panelTx?.classList.remove("is-hidden");
    panelReconcile?.classList.add("is-hidden");
    panelWallets?.classList.add("is-hidden");
    loadTransactions();
  });

  btnReconcile?.addEventListener("click", () => {
    btnReconcile.className = "btn btn-primary";
    if (btnTx) btnTx.className = "btn btn-secondary";
    if (btnWallets) btnWallets.className = "btn btn-secondary";
    panelTx?.classList.add("is-hidden");
    panelReconcile?.classList.remove("is-hidden");
    panelWallets?.classList.add("is-hidden");
    loadReconciliation(1);
  });

  btnWallets?.addEventListener("click", () => {
    btnWallets.className = "btn btn-primary";
    if (btnTx) btnTx.className = "btn btn-secondary";
    if (btnReconcile) btnReconcile.className = "btn btn-secondary";
    panelTx?.classList.add("is-hidden");
    panelReconcile?.classList.add("is-hidden");
    panelWallets?.classList.remove("is-hidden");
    loadWallets(1);
  });

  document.getElementById("btn-retry-overview")?.addEventListener("click", () => {
    loadOverview();
    loadProviderStatuses();
  });

  document.getElementById("btn-refresh-wallets")?.addEventListener("click", () => loadWallets(currentWalletPage));

  let walletSearchTimer;
  document.getElementById("search-wallet-input")?.addEventListener("input", () => {
    clearTimeout(walletSearchTimer);
    walletSearchTimer = setTimeout(() => loadWallets(1), 350);
  });

  document.getElementById("btn-prev-wallet")?.addEventListener("click", () => {
    if (currentWalletPage > 1) loadWallets(currentWalletPage - 1);
  });
  document.getElementById("btn-next-wallet")?.addEventListener("click", () => {
    if (currentWalletPage < currentWalletTotalPages) loadWallets(currentWalletPage + 1);
  });

  document.getElementById("btn-prev-reconcile")?.addEventListener("click", () => {
    if (currentReconcilePage > 1) loadReconciliation(currentReconcilePage - 1);
  });
  document.getElementById("btn-next-reconcile")?.addEventListener("click", () => {
    if (currentReconcilePage < totalReconcilePages) loadReconciliation(currentReconcilePage + 1);
  });

  document.getElementById("btn-close-resolve-modal")?.addEventListener("click", () => closeModal("modal-resolve-reconcile"));
  document.getElementById("btn-cancel-resolve")?.addEventListener("click", () => closeModal("modal-resolve-reconcile"));
  document.getElementById("btn-confirm-resolve")?.addEventListener("click", handleConfirmResolve);

  document.getElementById("btn-close-ledger-modal")?.addEventListener("click", () => closeModal("modal-wallet-ledger"));
  document.getElementById("btn-close-ledger-footer")?.addEventListener("click", () => closeModal("modal-wallet-ledger"));
  document.getElementById("btn-close-adjust-modal")?.addEventListener("click", () => closeModal("modal-adjust-wallet"));
  document.getElementById("btn-cancel-adjust")?.addEventListener("click", () => closeModal("modal-adjust-wallet"));
  document.getElementById("btn-confirm-adjust")?.addEventListener("click", handleConfirmAdjust);

  document.getElementById("filter-tx-provider")?.addEventListener("change", () => {
    currentPage = 1;
    loadTransactions();
  });
  document.getElementById("filter-tx-status")?.addEventListener("change", () => {
    currentPage = 1;
    loadTransactions();
  });

  let debounceTimer;
  document.getElementById("search-tx-input")?.addEventListener("input", () => {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      currentPage = 1;
      loadTransactions();
    }, 350);
  });

  document.getElementById("btn-prev-tx")?.addEventListener("click", () => {
    if (currentPage > 1) {
      currentPage--;
      loadTransactions();
    }
  });
  document.getElementById("btn-next-tx")?.addEventListener("click", () => {
    if (currentPage < totalTxPages) {
      currentPage++;
      loadTransactions();
    }
  });
}

document.addEventListener("DOMContentLoaded", async () => {
  const authed = await initAdminApp();
  if (!authed) return;
  setupTabsAndFilters();
  loadProviderStatuses();
  loadOverview();
  loadTransactions();
});
