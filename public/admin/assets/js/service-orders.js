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
let currentTotalPages = 1;
let currentSearch = "";
let currentFulfillment = "";
let currentPayment = "";
let activeJobId = null;

const FULFILLMENT_LABELS = {
  awaiting_payment: { label: "Chờ thanh toán", cls: "badge-warning" },
  queued: { label: "Hàng đợi chờ làm", cls: "badge-primary" },
  assigned: { label: "Đã phân công", cls: "badge-info" },
  in_progress: { label: "Đang thực hiện", cls: "badge-info" },
  waiting_customer: { label: "Chờ khách", cls: "badge-warning" },
  on_hold: { label: "Tạm giữ", cls: "badge-secondary" },
  completed: { label: "Đã hoàn thành", cls: "badge-success" },
  cancelled: { label: "Đã hủy", cls: "badge-danger" },
};

const PAYMENT_LABELS = {
  unpaid: { label: "Chưa thanh toán", cls: "badge-warning" },
  pending: { label: "Chờ xác nhận", cls: "badge-warning" },
  paid: { label: "Đã thanh toán", cls: "badge-success" },
  failed: { label: "Thất bại", cls: "badge-danger" },
  refunded: { label: "Đã hoàn tiền", cls: "badge-secondary" },
};

async function loadStats() {
  try {
    const res = await fetchAdminApi("/api/v1/admin/service-stats");
    const stats = res.data || {};
    const setStat = (id, val) => {
      const el = document.getElementById(id);
      if (el) el.textContent = val !== undefined && val !== null ? val : "0";
    };
    setStat("stat-awaiting-payment", stats.awaiting_payment);
    setStat("stat-queued", stats.queued);
    setStat("stat-in-progress", stats.in_progress);
    setStat("stat-waiting-customer", stats.waiting_customer);
    setStat("stat-completed", stats.completed);
  } catch (err) {
    console.error("Lỗi tải KPI thống kê:", err);
  }
}

async function loadOrders(page = 1) {
  const tbody = document.getElementById("orders-tbody");
  try {
    currentPage = page;
    const params = new URLSearchParams({ page: String(page), limit: "15" });
    if (currentSearch) params.set("search", currentSearch);
    if (currentFulfillment) params.set("fulfillment_status", currentFulfillment);
    if (currentPayment) params.set("payment_status", currentPayment);

    const res = await fetchAdminApi(`/api/v1/admin/service-orders?${params.toString()}`);
    const { items, total, totalPages } = res.data || {};
    currentTotalPages = totalPages || 1;

    if (!items || items.length === 0) {
      if (tbody) tbody.innerHTML = '<tr><td colspan="8" class="table-empty-cell">Không có đơn dịch vụ cày thuê nào khớp với bộ lọc.</td></tr>';
      const info = document.getElementById("pagination-info");
      if (info) info.textContent = "Hiển thị 0 / 0 đơn";
      updatePaginationControls(0, 0);
      return;
    }

    if (tbody) {
      tbody.innerHTML = items
        .map((job) => {
          const ful = FULFILLMENT_LABELS[job.fulfillment_status] || { label: job.fulfillment_status, cls: "badge-secondary" };
          const pay = PAYMENT_LABELS[job.payment_status] || { label: job.payment_status, cls: "badge-secondary" };
          const packageName = job.package_name_snapshot ? ` (Gói: ${escapeHtml(job.package_name_snapshot)})` : "";
          const addonsCount = (job.addons_snapshot || []).length;
          const addonsBadge = addonsCount > 0 ? ` <span class="badge badge-secondary">+${addonsCount} add-on</span>` : "";

          return `
            <tr>
              <td>
                <strong>${escapeHtml(job.order_code)}</strong>
                <div class="cell-sub">${formatDate(job.created_at)}</div>
              </td>
              <td>
                <div><strong>${escapeHtml(job.customer_name || "—")}</strong></div>
                <div class="cell-sub">${escapeHtml(job.customer_email || "—")}</div>
                ${job.customer_phone ? `<div class="cell-sub">${escapeHtml(job.customer_phone)}</div>` : ""}
              </td>
              <td>
                <strong>${escapeHtml(job.service_name_snapshot || "Dịch vụ")}</strong>
                <div class="cell-sub">${packageName}${addonsBadge}</div>
              </td>
              <td><strong>${formatCurrency(job.total_price)}</strong></td>
              <td><span class="badge ${pay.cls}">${escapeHtml(pay.label)}</span></td>
              <td><span class="badge ${ful.cls}">${escapeHtml(ful.label)}</span></td>
              <td>${job.assigned_to_name ? `<strong>${escapeHtml(job.assigned_to_name)}</strong>` : '<span class="cell-sub">Chưa gán</span>'}</td>
              <td>
                <button type="button" class="btn btn-primary btn-sm btn-view-job" data-id="${escapeHtml(job.id)}">Chi tiết &amp; Xử lý</button>
              </td>
            </tr>
          `;
        })
        .join("");
    }

    const info = document.getElementById("pagination-info");
    if (info) info.textContent = `Trang ${page} / ${currentTotalPages} · Tổng ${total || items.length} đơn dịch vụ`;
    updatePaginationControls(currentPage, currentTotalPages);

    document.querySelectorAll(".btn-view-job").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.getAttribute("data-id");
        openJobDetailModal(id);
      });
    });
  } catch (err) {
    if (tbody) {
      tbody.innerHTML = `<tr><td colspan="8" class="table-error-cell">Không thể tải danh sách đơn dịch vụ: ${escapeHtml(err.message)} <button type="button" class="btn btn-secondary btn-sm" id="btn-retry-orders">Thử lại</button></td></tr>`;
      document.getElementById("btn-retry-orders")?.addEventListener("click", () => loadOrders(currentPage));
    }
    showToast(err.message, "error");
  }
}

function updatePaginationControls(page, totalPages) {
  const btnPrev = document.getElementById("btn-prev-service-orders");
  const btnNext = document.getElementById("btn-next-service-orders");
  if (btnPrev) btnPrev.disabled = page <= 1;
  if (btnNext) btnNext.disabled = page >= totalPages || totalPages === 0;
}

async function openJobDetailModal(jobId) {
  activeJobId = jobId;
  try {
    const res = await fetchAdminApi(`/api/v1/admin/service-orders/${encodeURIComponent(jobId)}`);
    const job = res.data;

    document.getElementById("modal-job-title").textContent = `Đơn cày thuê: #${job.order_code}`;
    document.getElementById("detail-order-code").textContent = job.order_code;
    document.getElementById("detail-customer-name").textContent = job.customer_name || "—";
    document.getElementById("detail-customer-email").textContent = job.customer_email || "—";
    document.getElementById("detail-customer-phone").textContent = job.customer_phone || "—";

    const isPaid = job.payment_status === "paid";
    const pay = PAYMENT_LABELS[job.payment_status] || { label: job.payment_status, cls: "badge-secondary" };
    document.getElementById("detail-payment-badge").innerHTML = `<span class="badge ${pay.cls}">${escapeHtml(pay.label)}</span>`;

    const warningEl = document.getElementById("unpaid-execution-warning");
    if (warningEl) {
      warningEl.hidden = isPaid;
    }

    document.getElementById("detail-service-name").textContent = job.service_name_snapshot || "—";
    document.getElementById("detail-package-name").textContent = job.package_name_snapshot || "Gói tiêu chuẩn";

    const addons = job.addons_snapshot || [];
    if (addons.length > 0) {
      document.getElementById("detail-addons-list").innerHTML = addons
        .map((a) => `<span class="badge badge-secondary admin-badge-mr4">${escapeHtml(a.name)} (+${formatCurrency(a.price)})</span>`)
        .join("");
    } else {
      document.getElementById("detail-addons-list").textContent = "Không có";
    }

    document.getElementById("detail-total-price").textContent = formatCurrency(job.total_price);
    const ful = FULFILLMENT_LABELS[job.fulfillment_status] || { label: job.fulfillment_status, cls: "badge-secondary" };
    document.getElementById("detail-fulfillment-badge").innerHTML = `<span class="badge ${ful.cls}">${escapeHtml(ful.label)}</span>`;

    const formData = job.form_data || {};
    const formKeys = Object.keys(formData);
    const formContainer = document.getElementById("detail-form-data-container");
    if (formKeys.length === 0) {
      formContainer.innerHTML = "<em>Không có thông tin biểu mẫu nào.</em>";
    } else {
      formContainer.innerHTML = `
        <div class="admin-form-data-grid">
          ${formKeys
            .map((k) => {
              const val = formData[k];
              const displayVal = Array.isArray(val) ? val.join(", ") : String(val);
              return `
                <div class="admin-form-data-item">
                  <div class="admin-form-data-key">${escapeHtml(k)}</div>
                  <div class="admin-form-data-val">${escapeHtml(displayVal)}</div>
                </div>
              `;
            })
            .join("")}
        </div>
      `;
    }

    const statusSelect = document.getElementById("job-new-status");
    if (statusSelect) {
      Array.from(statusSelect.options).forEach((opt) => {
        if (["assigned", "in_progress", "completed"].includes(opt.value)) {
          opt.disabled = !isPaid;
        } else {
          opt.disabled = false;
        }
      });
      statusSelect.value = job.fulfillment_status;
    }

    document.getElementById("job-status-note").value = "";

    const staffSelect = document.getElementById("assign-staff-select");
    if (staffSelect) {
      try {
        const pRes = await fetchAdminApi("/api/v1/admin/service-orders/personnel");
        const personnel = pRes?.data || [];
        staffSelect.innerHTML =
          '<option value="__UNASSIGN__">-- Hủy phân công (Chưa gán) --</option>' +
          personnel
            .map((p) => {
              const name = p.full_name || p.username;
              const sel = p.id === job.assigned_to_user_id ? "selected" : "";
              return `<option value="${escapeHtml(p.id)}" data-name="${escapeHtml(name)}" ${sel}>${escapeHtml(name)} (@${escapeHtml(p.username)}) - ${escapeHtml(p.role)}</option>`;
            })
            .join("");
      } catch (err) {
        staffSelect.innerHTML = '<option value="">Lỗi tải danh sách nhân sự</option>';
      }
    }

    document.getElementById("job-proof-url").value = job.completion_proof_url || "";
    document.getElementById("job-public-note").value = job.public_notes || "";
    const internalNoteEl = document.getElementById("job-internal-note");
    if (internalNoteEl) {
      internalNoteEl.value = job.internal_notes || "";
    }

    const history = job.history || [];
    const historyTbody = document.getElementById("detail-history-tbody");
    if (history.length === 0) {
      historyTbody.innerHTML = '<tr><td colspan="5" class="table-empty-cell">Chưa có lịch sử cập nhật.</td></tr>';
    } else {
      historyTbody.innerHTML = history
        .map((h) => {
          const from = h.previous_status ? (FULFILLMENT_LABELS[h.previous_status]?.label || h.previous_status) : "Khởi tạo";
          const to = FULFILLMENT_LABELS[h.new_status]?.label || h.new_status;
          return `
            <tr>
              <td>${formatDate(h.created_at)}</td>
              <td>${escapeHtml(h.changed_by_name || "Hệ thống")}</td>
              <td><strong>${escapeHtml(from)}</strong> &rarr; <strong>${escapeHtml(to)}</strong></td>
              <td>${escapeHtml(h.note || "—")}</td>
              <td>${h.is_public ? '<span class="badge badge-success">Công khai</span>' : '<span class="badge badge-secondary">Nội bộ</span>'}</td>
            </tr>
          `;
        })
        .join("");
    }

    openModal("modal-job-detail");
  } catch (err) {
    showToast(err.message, "error");
  }
}

document.addEventListener("DOMContentLoaded", async () => {
  const authed = await initAdminApp();
  if (!authed) return;

  await loadStats();
  await loadOrders(1);

  document.getElementById("filter-fulfillment")?.addEventListener("change", (e) => {
    currentFulfillment = e.target.value;
    loadOrders(1);
  });

  document.getElementById("filter-payment")?.addEventListener("change", (e) => {
    currentPayment = e.target.value;
    loadOrders(1);
  });

  const searchInput = document.getElementById("search-input");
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

  document.getElementById("btn-prev-service-orders")?.addEventListener("click", () => {
    if (currentPage > 1) {
      loadOrders(currentPage - 1);
    }
  });

  document.getElementById("btn-next-service-orders")?.addEventListener("click", () => {
    if (currentPage < currentTotalPages) {
      loadOrders(currentPage + 1);
    }
  });

  document.getElementById("form-update-status")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!activeJobId) return;
    const newStatus = document.getElementById("job-new-status").value;
    const note = document.getElementById("job-status-note").value.trim();
    const isPublic = document.getElementById("job-status-public").checked ? 1 : 0;

    try {
      await fetchAdminApi(`/api/v1/admin/service-orders/${encodeURIComponent(activeJobId)}/status`, {
        method: "POST",
        body: JSON.stringify({ newStatus, note, isPublic }),
      });
      showToast("Đã cập nhật trạng thái tiến độ đơn dịch vụ.", "success");
      await loadStats();
      await openJobDetailModal(activeJobId);
      loadOrders(currentPage);
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  document.getElementById("form-assign-staff")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!activeJobId) return;
    const staffSelect = document.getElementById("assign-staff-select");
    if (!staffSelect) return;
    const userId = staffSelect.value;
    if (!userId) {
      showToast("Vui lòng chọn nhân sự phụ trách.", "warning");
      return;
    }
    const selectedOption = staffSelect.selectedOptions[0];
    const userName = selectedOption ? (selectedOption.dataset.name || selectedOption.textContent.split(" (@")[0].trim()) : "";

    try {
      await fetchAdminApi(`/api/v1/admin/service-orders/${encodeURIComponent(activeJobId)}/assign`, {
        method: "POST",
        body: JSON.stringify({ userId, userName }),
      });
      showToast(userId === "__UNASSIGN__" ? "Đã hủy phân công nhân sự." : "Đã lưu phân công nhân sự.", "success");
      await openJobDetailModal(activeJobId);
      loadOrders(currentPage);
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  document.getElementById("form-update-notes")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!activeJobId) return;
    const proofUrl = document.getElementById("job-proof-url").value.trim();
    const publicNote = document.getElementById("job-public-note").value.trim();
    const internalNote = document.getElementById("job-internal-note")?.value.trim() || "";

    try {
      await fetchAdminApi(`/api/v1/admin/service-orders/${encodeURIComponent(activeJobId)}/notes`, {
        method: "POST",
        body: JSON.stringify({
          completionProofUrl: proofUrl || null,
          publicNotes: publicNote || null,
          internalNotes: internalNote || null,
        }),
      });
      showToast("Đã lưu ghi chú và bằng chứng.", "success");
      await openJobDetailModal(activeJobId);
      loadOrders(currentPage);
    } catch (err) {
      showToast(err.message, "error");
    }
  });
});
