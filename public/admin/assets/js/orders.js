/**
 * Admin Orders Controller (orders.js)
 * Phước Nguyễn Store V5 — Two-Step Refund Workflow · Atomic Status Control · Zero Fake Data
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
let totalOrderPages = 1;
let currentStatus = "";
let currentPaymentStatus = "";
let currentSearch = "";
let selectedOrderId = null;
let selectedOrderData = null;

function renderOrderStatusBadge(status) {
  if (status === "completed") return '<span class="badge badge-success">Hoàn thành</span>';
  if (status === "processing") return '<span class="badge badge-info">Đang xử lý</span>';
  if (status === "shipping") return '<span class="badge badge-info">Đang bàn giao</span>';
  if (status === "cancelled") return '<span class="badge badge-danger">Đã hủy</span>';
  if (status === "refunded") return '<span class="badge badge-danger">Đã hoàn tiền</span>';
  return `<span class="badge badge-warning">${escapeHtml(status === "pending" ? "Chờ xử lý" : (status || "Chờ xử lý"))}</span>`;
}

function renderPaymentBadge(status) {
  if (status === "paid") return '<span class="badge badge-success">Đã thanh toán</span>';
  if (status === "refunded") return '<span class="badge badge-danger">Đã hoàn tiền</span>';
  if (status === "failed") return '<span class="badge badge-danger">Thất bại</span>';
  return `<span class="badge badge-warning">${escapeHtml(status === "pending" ? "Chờ thanh toán" : (status || "Chờ thanh toán"))}</span>`;
}

function syncOrderPagination(page, totalPages, total) {
  totalOrderPages = Math.max(1, Number(totalPages || 1));
  const infoEl = document.getElementById("pagination-info");
  const indicatorEl = document.getElementById("orders-page-indicator");
  const prevBtn = document.getElementById("btn-prev-orders");
  const nextBtn = document.getElementById("btn-next-orders");

  const label = total === 0
    ? "Hiển thị 0 / 0 đơn hàng"
    : `Trang ${page} / ${totalOrderPages} · Tổng ${total} đơn hàng`;
  if (infoEl) infoEl.textContent = label;
  if (indicatorEl) indicatorEl.textContent = `Trang ${page} / ${totalOrderPages}`;
  if (prevBtn) prevBtn.disabled = page <= 1;
  if (nextBtn) nextBtn.disabled = page >= totalOrderPages;
}

async function loadOrders(page = 1) {
  const tbody = document.getElementById("orders-tbody");
  try {
    currentPage = Math.max(1, page);
    const params = new URLSearchParams({ page: String(currentPage), limit: "15" });
    if (currentStatus) params.set("status", currentStatus);
    if (currentPaymentStatus) params.set("payment_status", currentPaymentStatus);
    if (currentSearch) params.set("search", currentSearch);

    const res = await fetchAdminApi(`/api/v1/admin/orders?${params.toString()}`);
    const orders = Array.isArray(res?.data) ? res.data : (res?.data?.orders || res?.data?.items || []);
    const total = Number(res?.data?.total ?? orders.length);
    const totalPages = Number(res?.data?.totalPages ?? Math.max(1, Math.ceil(total / 15)));

    syncOrderPagination(currentPage, totalPages, total);

    if (!orders || orders.length === 0) {
      if (tbody) {
        tbody.innerHTML = '<tr><td colspan="7" class="table-empty-cell">Không tìm thấy đơn hàng nào khớp tiêu chí tra cứu.</td></tr>';
      }
      return;
    }

    tbody.innerHTML = orders
      .map(
        (o) => `
          <tr>
            <td><code>${escapeHtml(o.order_code)}</code></td>
            <td>
              <span class="cell-title">${escapeHtml(o.customer_name)}</span>
              <span class="cell-sub">${escapeHtml(o.customer_email)}</span>
            </td>
            <td><strong>${formatCurrency(o.total_amount)}</strong></td>
            <td>${renderPaymentBadge(o.payment_status)}</td>
            <td>${renderOrderStatusBadge(o.order_status)}</td>
            <td>${formatDate(o.created_at)}</td>
            <td>
              <button type="button" class="btn btn-secondary btn-sm btn-view-order" data-id="${escapeHtml(o.id)}">Chi tiết</button>
            </td>
          </tr>
        `
      )
      .join("");

    document.querySelectorAll(".btn-view-order").forEach((btn) => {
      btn.addEventListener("click", () => {
        showOrderDetail(btn.getAttribute("data-id"));
      });
    });
  } catch (err) {
    if (tbody) {
      tbody.innerHTML = `<tr><td colspan="7" class="table-error-cell">Không thể tải danh sách đơn hàng: ${escapeHtml(err.message)}</td></tr>`;
    }
    const infoEl = document.getElementById("pagination-info");
    if (infoEl) infoEl.textContent = "Lỗi tải dữ liệu";
    showToast(err.message, "error");
  }
}

async function showOrderDetail(orderId) {
  selectedOrderId = orderId;
  try {
    const res = await fetchAdminApi(`/api/v1/admin/orders/${encodeURIComponent(orderId)}`);
    const o = res.data;
    selectedOrderData = o;

    document.getElementById("modal-order-code").textContent = o.order_code;
    document.getElementById("modal-customer-info").innerHTML = `
      <div><strong>Khách hàng:</strong> ${escapeHtml(o.customer_name)}</div>
      <div><strong>Email:</strong> ${escapeHtml(o.customer_email)}</div>
      <div><strong>Điện thoại:</strong> ${escapeHtml(o.customer_phone || "—")}</div>
      <div><strong>Địa chỉ / Ghi chú:</strong> ${escapeHtml(o.shipping_address || o.note || "Giao trực tuyến")}</div>
      <div><strong>Thời gian đặt:</strong> ${formatDate(o.created_at)}</div>
    `;

    const latestRefund = o.latest_refund || null;
    let refundMetaHtml = "";
    if (latestRefund) {
      if (latestRefund.status === "refund_pending_manual") {
        refundMetaHtml = `<div><strong>Hoàn tiền:</strong> <span class="badge badge-warning">Chờ chuyển khoản thủ công</span></div>`;
      } else if (latestRefund.status === "refund_confirmed") {
        const modeLabel =
          latestRefund.refund_method === "wallet"
            ? "Hoàn vào ví cửa hàng"
            : "Đã xác nhận thủ công bởi quản trị viên";
        refundMetaHtml = `<div><strong>Hoàn tiền:</strong> <span class="badge badge-danger">${escapeHtml(modeLabel)}</span></div>`;
      } else if (latestRefund.status === "refund_failed") {
        refundMetaHtml = `<div><strong>Hoàn tiền:</strong> <span class="badge badge-secondary">Yêu cầu hoàn tiền trước đó thất bại/hủy</span></div>`;
      }
    }

    document.getElementById("modal-order-summary").innerHTML = `
      <div><strong>Tổng thanh toán:</strong> ${formatCurrency(o.total_amount)}</div>
      <div><strong>Phương thức:</strong> ${escapeHtml(o.payment_method || "—")}</div>
      <div><strong>Mã đối soát:</strong> ${escapeHtml(o.payment_reference || "—")}</div>
      <div><strong>Thanh toán:</strong> ${renderPaymentBadge(o.payment_status)}</div>
      <div><strong>Trạng thái đơn:</strong> ${renderOrderStatusBadge(o.order_status)}</div>
      ${refundMetaHtml}
    `;

    const refundBanner = document.getElementById("modal-refund-banner");
    if (refundBanner) {
      if (latestRefund?.status === "refund_pending_manual") {
        refundBanner.classList.remove("is-hidden");
        refundBanner.innerHTML = `<strong>Yêu cầu hoàn tiền thủ công đang chờ xử lý:</strong> Mã yêu cầu <code>${escapeHtml(latestRefund.id)}</code> · Số tiền <strong>${formatCurrency(latestRefund.amount)}</strong> · Lý do: ${escapeHtml(latestRefund.reason || "—")}. Super Admin cần đối chiếu sao kê chuyển khoản thực tế để xác nhận hoàn tất.`;
      } else if (latestRefund?.status === "refund_confirmed" && latestRefund.refund_method !== "wallet") {
        refundBanner.classList.remove("is-hidden");
        refundBanner.innerHTML = `<strong>Đã xác nhận thủ công bởi quản trị viên:</strong> Mã GD ngân hàng <code>${escapeHtml(latestRefund.external_reference || "—")}</code> · Chứng từ: ${escapeHtml(latestRefund.evidence_note || "—")}.`;
      } else {
        refundBanner.classList.add("is-hidden");
        refundBanner.textContent = "";
      }
    }

    const itemsTbody = document.getElementById("modal-order-items-tbody");
    itemsTbody.innerHTML = (o.items || [])
      .map((item) => {
        const prodName = escapeHtml(item.product_name || item.product_name_snapshot || "Sản phẩm");
        const sku =
          item.product_sku || item.product_sku_snapshot
            ? ` <small class="cell-sub">(${escapeHtml(item.product_sku || item.product_sku_snapshot)})</small>`
            : "";
        const deliveryBox = item.delivery_content
          ? `<div class="cell-sub text-success"><strong>File/Nội dung bàn giao:</strong> ${escapeHtml(item.delivery_content)}</div>`
          : "";
        const unitPrice = item.unit_price !== undefined ? item.unit_price : (item.price || 0);

        return `
          <tr>
            <td>
              ${prodName}${sku}
              ${deliveryBox}
            </td>
            <td>${Number(item.quantity || 0)}</td>
            <td>${formatCurrency(unitPrice)}</td>
            <td><strong>${formatCurrency(item.total_price)}</strong></td>
          </tr>
        `;
      })
      .join("");

    const statusSelect = document.getElementById("order-status-select");
    const optCancelled = document.getElementById("order-status-opt-cancelled");
    const paidHint = document.getElementById("order-status-paid-hint");
    const btnUpdateStatus = document.getElementById("btn-update-order-status");
    const isTerminal = o.order_status === "cancelled" || o.order_status === "refunded" || o.order_status === "completed";

    if (optCancelled) {
      optCancelled.disabled = o.payment_status === "paid";
    }
    if (paidHint) {
      paidHint.classList.toggle("is-hidden", o.payment_status !== "paid" || o.order_status === "refunded");
    }
    if (statusSelect) {
      statusSelect.value = o.order_status === "refunded" ? "completed" : o.order_status;
      statusSelect.disabled = isTerminal;
    }
    if (btnUpdateStatus) {
      btnUpdateStatus.disabled = isTerminal;
    }

    const btnVerifyPay = document.getElementById("btn-open-verify-payment");
    if (btnVerifyPay) {
      const canVerify =
        o.payment_status !== "paid" &&
        o.payment_status !== "refunded" &&
        o.order_status !== "cancelled" &&
        o.order_status !== "refunded";
      btnVerifyPay.classList.toggle("is-hidden", !canVerify);
    }

    const btnRefund = document.getElementById("btn-open-refund");
    if (btnRefund) {
      const canRefund =
        o.payment_status === "paid" &&
        o.order_status !== "refunded" &&
        o.order_status !== "cancelled";
      btnRefund.classList.toggle("is-hidden", !canRefund);
      btnRefund.textContent =
        latestRefund?.status === "refund_pending_manual"
          ? "Xử lý hoàn tiền đang chờ"
          : "Hoàn tiền đơn hàng";
    }

    openModal("modal-order-detail");
  } catch (err) {
    showToast(err.message, "error");
  }
}

function configureRefundModalForOrder(order) {
  const adminUser = getCurrentAdminUser();
  const isSuperAdmin = adminUser?.role === "super_admin";
  const pendingRefund = order?.latest_refund?.status === "refund_pending_manual" ? order.latest_refund : null;

  const phaseRequest = document.getElementById("refund-phase-request");
  const phaseResolve = document.getElementById("refund-phase-resolve");
  const methodSelect = document.getElementById("refund-method-select");
  const decisionSelect = document.getElementById("refund-decision-select");
  const optConfirm = document.getElementById("refund-opt-confirm");
  const rbacHint = document.getElementById("refund-rbac-hint");
  const pendingMeta = document.getElementById("refund-pending-meta");
  const confirmFields = document.getElementById("refund-confirm-fields");
  const reasonGroup = document.getElementById("refund-reason-group");
  const reasonLabel = document.getElementById("refund-reason-label");
  const submitBtn = document.getElementById("btn-submit-refund");

  document.getElementById("refund-reason").value = "";
  const extRefInput = document.getElementById("refund-external-ref");
  const evidenceInput = document.getElementById("refund-evidence");
  if (extRefInput) extRefInput.value = "";
  if (evidenceInput) evidenceInput.value = "";

  if (!pendingRefund) {
    phaseRequest?.classList.remove("is-hidden");
    phaseResolve?.classList.add("is-hidden");
    reasonGroup?.classList.remove("is-hidden");
    if (reasonLabel) reasonLabel.innerHTML = 'Lý do hoàn tiền <span class="required-mark">*</span>';

    if (methodSelect) {
      if (order?.user_id) {
        const defaultWallet = order.payment_method === "wallet";
        methodSelect.innerHTML = `
          <option value="wallet" ${defaultWallet ? "selected" : ""}>Hoàn tiền nguyên tử vào ví cửa hàng của khách</option>
          <option value="manual_bank_transfer" ${!defaultWallet ? "selected" : ""}>Chuyển khoản ngân hàng thủ công (Quy trình 2 bước)</option>
        `;
      } else {
        methodSelect.innerHTML = `
          <option value="manual_bank_transfer" selected>Chuyển khoản ngân hàng thủ công (Khách vãng lai — 2 bước)</option>
        `;
      }
    }
    if (submitBtn) submitBtn.textContent = "Tạo / Thực thi hoàn tiền";
    return;
  }

  phaseRequest?.classList.add("is-hidden");
  phaseResolve?.classList.remove("is-hidden");
  if (pendingMeta) {
    pendingMeta.innerHTML = `
      <div><strong>Mã yêu cầu:</strong> <code>${escapeHtml(pendingRefund.id)}</code></div>
      <div><strong>Số tiền hoàn:</strong> <strong>${formatCurrency(pendingRefund.amount)}</strong></div>
      <div><strong>Phương thức:</strong> ${escapeHtml(pendingRefund.refund_method)}</div>
      <div><strong>Lý do ban đầu:</strong> ${escapeHtml(pendingRefund.reason || "—")}</div>
    `;
  }

  if (optConfirm) {
    optConfirm.disabled = !isSuperAdmin;
  }
  if (rbacHint) {
    rbacHint.classList.toggle("is-hidden", isSuperAdmin);
  }
  if (decisionSelect) {
    decisionSelect.value = isSuperAdmin ? "confirm" : "fail";
  }

  syncResolveDecisionFields();
}

function syncResolveDecisionFields() {
  const decision = document.getElementById("refund-decision-select")?.value || "confirm";
  const confirmFields = document.getElementById("refund-confirm-fields");
  const reasonGroup = document.getElementById("refund-reason-group");
  const reasonLabel = document.getElementById("refund-reason-label");
  const submitBtn = document.getElementById("btn-submit-refund");

  if (decision === "confirm") {
    confirmFields?.classList.remove("is-hidden");
    reasonGroup?.classList.add("is-hidden");
    if (submitBtn) submitBtn.textContent = "Xác nhận Đã hoàn tiền thủ công";
  } else {
    confirmFields?.classList.add("is-hidden");
    reasonGroup?.classList.remove("is-hidden");
    if (reasonLabel) reasonLabel.innerHTML = 'Lý do hủy / đánh dấu hoàn tiền thất bại <span class="required-mark">*</span>';
    if (submitBtn) submitBtn.textContent = "Đánh dấu hoàn tiền thất bại";
  }
}

document.addEventListener("DOMContentLoaded", async () => {
  const authed = await initAdminApp();
  if (!authed) return;

  loadOrders(1);

  const prevBtn = document.getElementById("btn-prev-orders");
  const nextBtn = document.getElementById("btn-next-orders");
  if (prevBtn) {
    prevBtn.addEventListener("click", () => {
      if (currentPage > 1) loadOrders(currentPage - 1);
    });
  }
  if (nextBtn) {
    nextBtn.addEventListener("click", () => {
      if (currentPage < totalOrderPages) loadOrders(currentPage + 1);
    });
  }

  const statusFilter = document.getElementById("order-filter-status");
  if (statusFilter) {
    statusFilter.addEventListener("change", (e) => {
      currentStatus = e.target.value;
      loadOrders(1);
    });
  }

  const paymentFilter = document.getElementById("order-filter-payment");
  if (paymentFilter) {
    paymentFilter.addEventListener("change", (e) => {
      currentPaymentStatus = e.target.value;
      loadOrders(1);
    });
  }

  const searchInput = document.getElementById("order-search-input");
  if (searchInput) {
    let timeout;
    searchInput.addEventListener("input", (e) => {
      clearTimeout(timeout);
      timeout = setTimeout(() => {
        currentSearch = e.target.value.trim();
        loadOrders(1);
      }, 350);
    });
  }

  const btnUpdateStatus = document.getElementById("btn-update-order-status");
  if (btnUpdateStatus) {
    btnUpdateStatus.addEventListener("click", async () => {
      if (!selectedOrderId) return;
      const newStatus = document.getElementById("order-status-select").value;
      const note = document.getElementById("order-status-note").value.trim();

      try {
        await fetchAdminApi(`/api/v1/admin/orders/${encodeURIComponent(selectedOrderId)}/status`, {
          method: "PUT",
          body: JSON.stringify({ status: newStatus, note }),
        });
        showToast("Đã cập nhật trạng thái đơn hàng.", "success");
        closeModal("modal-order-detail");
        loadOrders(currentPage);
      } catch (err) {
        showToast(err.message, "error");
      }
    });
  }

  const btnVerifyPay = document.getElementById("btn-open-verify-payment");
  if (btnVerifyPay) {
    btnVerifyPay.addEventListener("click", () => {
      document.getElementById("verify-pay-txn").value = "";
      document.getElementById("verify-pay-note").value = "";
      openModal("modal-verify-payment");
    });
  }

  const formVerifyPay = document.getElementById("form-verify-payment");
  if (formVerifyPay) {
    formVerifyPay.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!selectedOrderId) return;
      const transactionId = document.getElementById("verify-pay-txn").value.trim();
      const note = document.getElementById("verify-pay-note").value.trim();

      try {
        await fetchAdminApi(`/api/v1/admin/orders/${encodeURIComponent(selectedOrderId)}/verify-payment`, {
          method: "POST",
          headers: { "Idempotency-Key": createIdempotencyKey("verify_pay") },
          body: JSON.stringify({ transactionId, note }),
        });
        showToast("Đã xác minh thanh toán thành công.", "success");
        closeModal("modal-verify-payment");
        closeModal("modal-order-detail");
        loadOrders(currentPage);
      } catch (err) {
        showToast(err.message, "error");
      }
    });
  }

  const btnRefund = document.getElementById("btn-open-refund");
  if (btnRefund) {
    btnRefund.addEventListener("click", () => {
      if (!selectedOrderData) return;
      configureRefundModalForOrder(selectedOrderData);
      openModal("modal-refund");
    });
  }

  const decisionSelect = document.getElementById("refund-decision-select");
  if (decisionSelect) {
    decisionSelect.addEventListener("change", syncResolveDecisionFields);
  }

  const formRefund = document.getElementById("form-refund");
  if (formRefund) {
    formRefund.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!selectedOrderId || !selectedOrderData) return;

      const isPendingResolve = selectedOrderData?.latest_refund?.status === "refund_pending_manual";
      let payload;

      if (!isPendingResolve) {
        const refundMethod = document.getElementById("refund-method-select")?.value || "manual_bank_transfer";
        const reason = document.getElementById("refund-reason").value.trim();
        if (reason.length < 5) {
          showToast("Vui lòng nhập lý do hoàn tiền tối thiểu 5 ký tự.", "error");
          return;
        }
        payload = {
          action: "request",
          refundMethod,
          reason,
        };
      } else {
        const decision = document.getElementById("refund-decision-select")?.value || "confirm";
        if (decision === "confirm") {
          const externalReference = document.getElementById("refund-external-ref")?.value?.trim() || "";
          const evidence = document.getElementById("refund-evidence")?.value?.trim() || "";
          if (externalReference.length < 4) {
            showToast("Vui lòng nhập mã giao dịch ngân hàng hợp lệ (tối thiểu 4 ký tự).", "error");
            return;
          }
          if (evidence.length < 5) {
            showToast("Vui lòng nhập thông tin chứng từ / đối soát sao kê (tối thiểu 5 ký tự).", "error");
            return;
          }
          payload = {
            action: "confirm",
            externalReference,
            evidence,
            reason: selectedOrderData?.latest_refund?.reason || "Xác nhận chuyển khoản hoàn tiền thủ công",
          };
        } else {
          const reason = document.getElementById("refund-reason").value.trim();
          if (reason.length < 5) {
            showToast("Vui lòng nhập lý do hủy / thất bại tối thiểu 5 ký tự.", "error");
            return;
          }
          payload = {
            action: "fail",
            reason,
          };
        }
      }

      const submitBtn = document.getElementById("btn-submit-refund");
      if (submitBtn) submitBtn.disabled = true;

      try {
        const res = await fetchAdminApi(`/api/v1/admin/orders/${encodeURIComponent(selectedOrderId)}/refund`, {
          method: "POST",
          headers: { "Idempotency-Key": createIdempotencyKey("refund") },
          body: JSON.stringify(payload),
        });
        const rStatus = res?.data?.refund_status;
        if (rStatus === "refund_pending_manual") {
          showToast("Đã ghi nhận yêu cầu hoàn tiền thủ công. Chờ Super Admin xác nhận sao kê chuyển khoản.", "success");
        } else if (rStatus === "refund_failed") {
          showToast("Đã đánh dấu yêu cầu hoàn tiền thất bại. Đơn hàng vẫn giữ trạng thái Đã thanh toán.", "info");
        } else {
          showToast("Đã hoàn tất hoàn tiền đơn hàng và ghi sổ kiểm toán.", "success");
        }
        closeModal("modal-refund");
        closeModal("modal-order-detail");
        loadOrders(currentPage);
      } catch (err) {
        showToast(err.message, "error");
      } finally {
        if (submitBtn) submitBtn.disabled = false;
      }
    });
  }
});
