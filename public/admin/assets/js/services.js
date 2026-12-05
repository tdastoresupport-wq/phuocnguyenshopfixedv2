/**
 * Admin Services Management Controller (services.js)
 * Phước Nguyễn Store V5 — Operational Control Center V2 · Pagination & Full CRUD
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
let totalServicePages = 1;
let currentSearch = "";
let currentGroupId = "";
let currentStatus = "";
let activeServiceForConfig = null;

function syncServicePagination(page, totalPages, total) {
  totalServicePages = Math.max(1, Number(totalPages || 1));
  const infoEl = document.getElementById("pagination-info");
  const indicatorEl = document.getElementById("services-page-indicator");
  const prevBtn = document.getElementById("btn-prev-services");
  const nextBtn = document.getElementById("btn-next-services");

  const label = total === 0
    ? "Hiển thị 0 / 0 dịch vụ"
    : `Trang ${page} / ${totalServicePages} · Tổng ${total} dịch vụ`;
  if (infoEl) infoEl.textContent = label;
  if (indicatorEl) indicatorEl.textContent = `Trang ${page} / ${totalServicePages}`;
  if (prevBtn) prevBtn.disabled = page <= 1;
  if (nextBtn) nextBtn.disabled = page >= totalServicePages;
}

/**
 * Tải danh sách nhóm game/nền tảng
 */
async function loadGroups() {
  try {
    const res = await fetchAdminApi("/api/v1/admin/service-groups");
    const groups = res.data || [];

    // 1. Cập nhật dropdown bộ lọc
    const filterSelect = document.getElementById("filter-group");
    if (filterSelect) {
      const currentVal = filterSelect.value;
      filterSelect.innerHTML =
        '<option value="">-- Tất cả nhóm game --</option>' +
        groups.map((g) => `<option value="${escapeHtml(g.id)}">${escapeHtml(g.name)}</option>`).join("");
      filterSelect.value = currentVal;
    }

    // 2. Cập nhật dropdown trong modal Service
    const modalGroupSelect = document.getElementById("service-group-select");
    if (modalGroupSelect) {
      modalGroupSelect.innerHTML =
        '<option value="">-- Chọn nhóm game/nền tảng --</option>' +
        groups.map((g) => `<option value="${escapeHtml(g.id)}">${escapeHtml(g.name)}</option>`).join("");
    }

    // 3. Cập nhật bảng trong modal Quản lý Nhóm
    const tbody = document.getElementById("groups-tbody");
    if (tbody) {
      if (groups.length === 0) {
        tbody.innerHTML = '<tr><td colspan="6" class="table-empty-cell">Chưa có nhóm dịch vụ nào được tạo.</td></tr>';
      } else {
        tbody.innerHTML = groups
          .map(
            (g) => `
          <tr>
            <td><strong>${escapeHtml(g.name)}</strong></td>
            <td><code>${escapeHtml(g.slug)}</code></td>
            <td>${escapeHtml(g.description || "—")}</td>
            <td>${Number(g.sort_order || 0)}</td>
            <td><span class="badge ${g.status === "active" ? "badge-success" : "badge-secondary"}">${escapeHtml(g.status)}</span></td>
            <td>
              <button type="button" class="btn btn-danger btn-sm btn-delete-group" data-id="${escapeHtml(g.id)}" data-name="${escapeHtml(g.name)}">Xóa</button>
            </td>
          </tr>
        `
          )
          .join("");

        tbody.querySelectorAll(".btn-delete-group").forEach((btn) => {
          btn.addEventListener("click", async () => {
            const id = btn.getAttribute("data-id");
            const name = btn.getAttribute("data-name");
            if (confirm(`Bạn có chắc chắn muốn xóa nhóm "${name}" không?`)) {
              try {
                await fetchAdminApi(`/api/v1/admin/service-groups/${encodeURIComponent(id)}`, { method: "DELETE" });
                showToast("Đã xóa nhóm game thành công.", "success");
                loadGroups();
                loadServices(currentPage);
              } catch (err) {
                showToast(err.message, "error");
              }
            }
          });
        });
      }
    }
  } catch (err) {
    console.error("Lỗi khi tải nhóm game:", err);
  }
}

/**
 * Tải danh sách dịch vụ cày thuê
 */
async function loadServices(page = 1) {
  const tbody = document.getElementById("services-tbody");
  try {
    currentPage = Math.max(1, page);
    const params = new URLSearchParams({ page: String(currentPage), limit: "15" });
    if (currentSearch) params.set("search", currentSearch);
    if (currentGroupId) params.set("group_id", currentGroupId);
    if (currentStatus) params.set("status", currentStatus);

    const res = await fetchAdminApi(`/api/v1/admin/services?${params.toString()}`);
    const { items, total, totalPages } = res.data;

    syncServicePagination(currentPage, totalPages, total);

    if (!items || items.length === 0) {
      if (tbody) {
        tbody.innerHTML =
          '<tr><td colspan="7" class="table-empty-cell">Chưa có dịch vụ cày thuê nào. Bấm "+ Thêm dịch vụ mới" để khởi tạo.</td></tr>';
      }
      return;
    }

    tbody.innerHTML = items
      .map((srv) => {
        let statusBadge = '<span class="badge badge-success">Đang nhận đơn</span>';
        if (srv.status === "paused") statusBadge = '<span class="badge badge-warning">Tạm dừng</span>';
        else if (srv.status === "draft") statusBadge = '<span class="badge badge-secondary">Bản nháp</span>';
        else if (srv.status === "hidden") statusBadge = '<span class="badge badge-info">Ẩn web</span>';

        const queueText = srv.capacity_limit > 0
          ? `${srv.current_queue || 0} / ${srv.capacity_limit} suất`
          : `${srv.current_queue || 0} đang chờ (Không giới hạn)`;

        const pricingText = srv.pricing_model === "package"
          ? `<span class="badge badge-secondary">${srv.packages_count || 0} gói giá</span>`
          : `<strong>${formatCurrency(srv.base_price || 0)}</strong>`;

        return `
          <tr>
            <td>
              <div>
                <strong class="cell-title">${escapeHtml(srv.name)}</strong>
                <div class="cell-sub"><code>${escapeHtml(srv.slug)}</code></div>
              </div>
            </td>
            <td><span class="badge badge-info">${escapeHtml(srv.group_name || "—")}</span></td>
            <td>${pricingText}</td>
            <td><span class="badge ${(srv.capacity_limit > 0 && srv.current_queue >= srv.capacity_limit) ? "badge-danger" : "badge-secondary"}">${queueText}</span></td>
            <td>${statusBadge}</td>
            <td>
              <div class="cell-actions">
                <button type="button" class="btn btn-secondary btn-sm btn-open-packages" data-id="${escapeHtml(srv.id)}" data-name="${escapeHtml(srv.name)}">
                  Gói giá (${srv.packages_count || 0})
                </button>
                <button type="button" class="btn btn-secondary btn-sm btn-open-addons" data-id="${escapeHtml(srv.id)}" data-name="${escapeHtml(srv.name)}">
                  Tùy chọn (${srv.addons_count || 0})
                </button>
                <button type="button" class="btn btn-secondary btn-sm btn-open-fields" data-id="${escapeHtml(srv.id)}" data-name="${escapeHtml(srv.name)}">
                  Form fields (${srv.fields_count || 0})
                </button>
              </div>
            </td>
            <td>
              <div class="cell-actions">
                <button type="button" class="btn btn-secondary btn-sm btn-edit-service" data-id="${escapeHtml(srv.id)}">Sửa</button>
                <button type="button" class="btn btn-secondary btn-sm btn-archive-service" data-id="${escapeHtml(srv.id)}" data-name="${escapeHtml(srv.name)}">Lưu trữ</button>
              </div>
            </td>
          </tr>
        `;
      })
      .join("");

    attachTableEventListeners();
  } catch (err) {
    if (tbody) {
      tbody.innerHTML = `<tr><td colspan="7" class="table-error-cell">Lỗi tải danh sách dịch vụ: ${escapeHtml(err.message)}</td></tr>`;
    }
    const infoEl = document.getElementById("pagination-info");
    if (infoEl) infoEl.textContent = "Lỗi tải dữ liệu";
    showToast(err.message, "error");
  }
}

function attachTableEventListeners() {
  document.querySelectorAll(".btn-open-packages").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.getAttribute("data-id");
      const name = btn.getAttribute("data-name");
      openPackagesModal(id, name);
    });
  });

  document.querySelectorAll(".btn-open-addons").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.getAttribute("data-id");
      const name = btn.getAttribute("data-name");
      openAddonsModal(id, name);
    });
  });

  document.querySelectorAll(".btn-open-fields").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.getAttribute("data-id");
      const name = btn.getAttribute("data-name");
      openFieldsModal(id, name);
    });
  });

  document.querySelectorAll(".btn-edit-service").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.getAttribute("data-id");
      try {
        const res = await fetchAdminApi(`/api/v1/admin/services/${encodeURIComponent(id)}`);
        const srv = res.data;
        document.getElementById("modal-service-title").textContent = `Chỉnh sửa dịch vụ: ${srv.name}`;
        document.getElementById("service-id").value = srv.id;
        document.getElementById("service-name").value = srv.name;
        document.getElementById("service-slug").value = srv.slug;
        document.getElementById("service-group-select").value = srv.group_id || "";
        document.getElementById("service-pricing-model").value = srv.pricing_model || "package";
        document.getElementById("service-base-price").value = srv.base_price || 0;
        document.getElementById("service-capacity").value = srv.capacity_limit || 0;
        document.getElementById("service-delivery-time").value = srv.estimated_delivery_time || "";
        document.getElementById("service-status").value = srv.status || "active";
        document.getElementById("service-prerequisites").value = srv.prerequisites || "";
        document.getElementById("service-short-desc").value = srv.short_description || "";
        document.getElementById("service-desc").value = srv.description || "";

        openModal("modal-service");
      } catch (err) {
        showToast(err.message, "error");
      }
    });
  });

  document.querySelectorAll(".btn-archive-service").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.getAttribute("data-id");
      const name = btn.getAttribute("data-name");
      if (confirm(`Bạn có chắc chắn muốn lưu trữ dịch vụ "${name}" không?`)) {
        try {
          await fetchAdminApi(`/api/v1/admin/services/${encodeURIComponent(id)}`, { method: "DELETE" });
          showToast("Đã lưu trữ dịch vụ.", "success");
          loadServices(currentPage);
        } catch (err) {
          showToast(err.message, "error");
        }
      }
    });
  });
}

/**
 * Xử lý Modal Packages
 */
async function openPackagesModal(serviceId, serviceName) {
  activeServiceForConfig = { id: serviceId, name: serviceName };
  document.getElementById("packages-service-name").textContent = serviceName;
  document.getElementById("pkg-service-id").value = serviceId;
  await refreshPackagesList(serviceId);
  openModal("modal-packages");
}

async function refreshPackagesList(serviceId) {
  try {
    const res = await fetchAdminApi(`/api/v1/admin/services/${encodeURIComponent(serviceId)}`);
    const srv = res.data;
    const packages = srv.packages || [];
    const tbody = document.getElementById("packages-tbody");

    if (packages.length === 0) {
      tbody.innerHTML = '<tr><td colspan="7" class="table-empty-cell">Chưa có gói giá nào được tạo.</td></tr>';
      return;
    }

    tbody.innerHTML = packages
      .map(
        (p) => `
      <tr>
        <td><strong>${escapeHtml(p.name)}</strong><div class="cell-sub">${escapeHtml(p.description || "")}</div></td>
        <td><strong>${formatCurrency(p.price)}</strong></td>
        <td>${p.original_price ? `<span class="cell-strike">${formatCurrency(p.original_price)}</span>` : "—"}</td>
        <td>${escapeHtml(p.estimated_delivery_time || "—")}</td>
        <td>${p.is_default ? '<span class="badge badge-success">Mặc định</span>' : "—"}</td>
        <td><span class="badge ${p.is_active ? "badge-success" : "badge-secondary"}">${p.is_active ? "Áp dụng" : "Ẩn"}</span></td>
        <td>
          <button type="button" class="btn btn-danger btn-sm btn-delete-package" data-id="${escapeHtml(p.id)}">Xóa</button>
        </td>
      </tr>
    `
      )
      .join("");

    tbody.querySelectorAll(".btn-delete-package").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const pkgId = btn.getAttribute("data-id");
        if (confirm("Xác nhận xóa gói bảng giá này?")) {
          try {
            await fetchAdminApi(`/api/v1/admin/services/${encodeURIComponent(serviceId)}/packages/${encodeURIComponent(pkgId)}`, { method: "DELETE" });
            showToast("Đã xóa gói bảng giá.", "success");
            refreshPackagesList(serviceId);
            loadServices(currentPage);
          } catch (err) {
            showToast(err.message, "error");
          }
        }
      });
    });
  } catch (err) {
    showToast(err.message, "error");
  }
}

/**
 * Xử lý Modal Addons
 */
async function openAddonsModal(serviceId, serviceName) {
  activeServiceForConfig = { id: serviceId, name: serviceName };
  document.getElementById("addons-service-name").textContent = serviceName;
  document.getElementById("addon-service-id").value = serviceId;
  await refreshAddonsList(serviceId);
  openModal("modal-addons");
}

async function refreshAddonsList(serviceId) {
  try {
    const res = await fetchAdminApi(`/api/v1/admin/services/${encodeURIComponent(serviceId)}`);
    const srv = res.data;
    const addons = srv.addons || [];
    const tbody = document.getElementById("addons-tbody");

    if (addons.length === 0) {
      tbody.innerHTML = '<tr><td colspan="5" class="table-empty-cell">Chưa có tùy chọn cộng thêm nào.</td></tr>';
      return;
    }

    tbody.innerHTML = addons
      .map(
        (a) => `
      <tr>
        <td><strong>${escapeHtml(a.name)}</strong><div class="cell-sub">${escapeHtml(a.description || "")}</div></td>
        <td><strong>+${formatCurrency(a.price)}</strong></td>
        <td>${a.is_required ? '<span class="badge badge-warning">Bắt buộc</span>' : "Tùy chọn"}</td>
        <td><span class="badge ${a.is_active ? "badge-success" : "badge-secondary"}">${a.is_active ? "Bật" : "Tắt"}</span></td>
        <td>
          <button type="button" class="btn btn-danger btn-sm btn-delete-addon" data-id="${escapeHtml(a.id)}">Xóa</button>
        </td>
      </tr>
    `
      )
      .join("");

    tbody.querySelectorAll(".btn-delete-addon").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const addonId = btn.getAttribute("data-id");
        if (confirm("Xác nhận xóa tùy chọn này?")) {
          try {
            await fetchAdminApi(`/api/v1/admin/services/${encodeURIComponent(serviceId)}/addons/${encodeURIComponent(addonId)}`, { method: "DELETE" });
            showToast("Đã xóa tùy chọn cộng thêm.", "success");
            refreshAddonsList(serviceId);
            loadServices(currentPage);
          } catch (err) {
            showToast(err.message, "error");
          }
        }
      });
    });
  } catch (err) {
    showToast(err.message, "error");
  }
}

/**
 * Xử lý Modal Form Fields (Dynamic Form Builder)
 */
async function openFieldsModal(serviceId, serviceName) {
  activeServiceForConfig = { id: serviceId, name: serviceName };
  document.getElementById("fields-service-name").textContent = serviceName;
  document.getElementById("field-service-id").value = serviceId;
  await refreshFieldsList(serviceId);
  openModal("modal-fields");
}

async function refreshFieldsList(serviceId) {
  try {
    const res = await fetchAdminApi(`/api/v1/admin/services/${encodeURIComponent(serviceId)}`);
    const srv = res.data;
    const fields = srv.form_fields || [];
    const tbody = document.getElementById("fields-tbody");

    if (fields.length === 0) {
      tbody.innerHTML = '<tr><td colspan="6" class="table-empty-cell">Chưa cấu hình trường câu hỏi nào cho dịch vụ này.</td></tr>';
      return;
    }

    tbody.innerHTML = fields
      .map(
        (f) => `
      <tr>
        <td><code>${escapeHtml(f.field_name)}</code></td>
        <td><strong>${escapeHtml(f.label)}</strong></td>
        <td><span class="badge badge-info">${escapeHtml(f.field_type)}</span></td>
        <td>${f.is_required ? '<span class="badge badge-warning">Bắt buộc</span>' : "Tùy chọn"}</td>
        <td>${escapeHtml(f.helper_text || f.placeholder || "—")}</td>
        <td>
          <button type="button" class="btn btn-danger btn-sm btn-delete-field" data-id="${escapeHtml(f.id)}">Xóa</button>
        </td>
      </tr>
    `
      )
      .join("");

    tbody.querySelectorAll(".btn-delete-field").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const fieldId = btn.getAttribute("data-id");
        if (confirm("Xác nhận xóa trường câu hỏi này?")) {
          try {
            await fetchAdminApi(`/api/v1/admin/services/${encodeURIComponent(serviceId)}/fields/${encodeURIComponent(fieldId)}`, { method: "DELETE" });
            showToast("Đã xóa trường câu hỏi.", "success");
            refreshFieldsList(serviceId);
            loadServices(currentPage);
          } catch (err) {
            showToast(err.message, "error");
          }
        }
      });
    });
  } catch (err) {
    showToast(err.message, "error");
  }
}

document.addEventListener("DOMContentLoaded", async () => {
  const authed = await initAdminApp();
  if (!authed) return;

  await loadGroups();
  await loadServices(1);

  document.getElementById("btn-prev-services")?.addEventListener("click", () => {
    if (currentPage > 1) loadServices(currentPage - 1);
  });
  document.getElementById("btn-next-services")?.addEventListener("click", () => {
    if (currentPage < totalServicePages) loadServices(currentPage + 1);
  });

  document.getElementById("filter-group")?.addEventListener("change", (e) => {
    currentGroupId = e.target.value;
    loadServices(1);
  });

  document.getElementById("filter-status")?.addEventListener("change", (e) => {
    currentStatus = e.target.value;
    loadServices(1);
  });

  const searchInput = document.getElementById("service-search-input");
  if (searchInput) {
    let timeout;
    searchInput.addEventListener("input", (e) => {
      clearTimeout(timeout);
      timeout = setTimeout(() => {
        currentSearch = e.target.value.trim();
        loadServices(1);
      }, 350);
    });
  }

  document.getElementById("btn-open-create-service")?.addEventListener("click", () => {
    document.getElementById("form-service").reset();
    document.getElementById("service-id").value = "";
    document.getElementById("modal-service-title").textContent = "Thêm dịch vụ cày thuê mới";
    openModal("modal-service");
  });

  document.getElementById("btn-open-manage-groups")?.addEventListener("click", () => {
    loadGroups();
    openModal("modal-groups");
  });

  document.getElementById("form-service")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const serviceId = document.getElementById("service-id").value;
    const payload = {
      name: document.getElementById("service-name").value.trim(),
      slug: document.getElementById("service-slug").value.trim() || undefined,
      group_id: document.getElementById("service-group-select").value || null,
      pricing_model: document.getElementById("service-pricing-model").value,
      base_price: parseInt(document.getElementById("service-base-price").value || "0", 10),
      capacity_limit: parseInt(document.getElementById("service-capacity").value || "0", 10),
      estimated_delivery_time: document.getElementById("service-delivery-time").value.trim() || null,
      status: document.getElementById("service-status").value,
      prerequisites: document.getElementById("service-prerequisites").value.trim() || null,
      short_description: document.getElementById("service-short-desc").value.trim() || null,
      description: document.getElementById("service-desc").value.trim() || null,
    };

    try {
      if (serviceId) {
        await fetchAdminApi(`/api/v1/admin/services/${encodeURIComponent(serviceId)}`, {
          method: "PUT",
          body: JSON.stringify(payload),
        });
        showToast("Đã cập nhật dịch vụ thành công.", "success");
      } else {
        await fetchAdminApi("/api/v1/admin/services", {
          method: "POST",
          body: JSON.stringify(payload),
        });
        showToast("Đã thêm dịch vụ cày thuê mới.", "success");
      }
      closeModal("modal-service");
      loadServices(currentPage);
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  document.getElementById("form-add-package")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const serviceId = document.getElementById("pkg-service-id").value;
    const origPriceVal = document.getElementById("pkg-orig-price").value;
    const payload = {
      name: document.getElementById("pkg-name").value.trim(),
      price: parseInt(document.getElementById("pkg-price").value, 10),
      original_price: origPriceVal ? parseInt(origPriceVal, 10) : null,
      estimated_delivery_time: document.getElementById("pkg-delivery").value.trim() || null,
      description: document.getElementById("pkg-desc").value.trim() || null,
      is_default: document.getElementById("pkg-default").checked ? 1 : 0,
      is_active: 1,
    };

    try {
      await fetchAdminApi(`/api/v1/admin/services/${encodeURIComponent(serviceId)}/packages`, {
        method: "POST",
        body: JSON.stringify(payload),
      });
      showToast("Đã thêm gói giá mới.", "success");
      document.getElementById("form-add-package").reset();
      refreshPackagesList(serviceId);
      loadServices(currentPage);
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  document.getElementById("form-add-addon")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const serviceId = document.getElementById("addon-service-id").value;
    const payload = {
      name: document.getElementById("addon-name").value.trim(),
      price: parseInt(document.getElementById("addon-price").value, 10),
      description: document.getElementById("addon-desc").value.trim() || null,
      is_required: 0,
      is_active: 1,
    };

    try {
      await fetchAdminApi(`/api/v1/admin/services/${encodeURIComponent(serviceId)}/addons`, {
        method: "POST",
        body: JSON.stringify(payload),
      });
      showToast("Đã thêm tùy chọn cộng thêm.", "success");
      document.getElementById("form-add-addon").reset();
      refreshAddonsList(serviceId);
      loadServices(currentPage);
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  document.getElementById("form-add-field")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const serviceId = document.getElementById("field-service-id").value;
    const rawOptions = document.getElementById("field-options-json").value.trim();

    const payload = {
      field_name: document.getElementById("field-name-input").value.trim(),
      label: document.getElementById("field-label-input").value.trim(),
      field_type: document.getElementById("field-type-select").value,
      placeholder: document.getElementById("field-placeholder").value.trim() || null,
      helper_text: document.getElementById("field-helper").value.trim() || null,
      is_required: document.getElementById("field-required-checkbox").checked ? 1 : 0,
      options_json: rawOptions || null,
    };

    try {
      await fetchAdminApi(`/api/v1/admin/services/${encodeURIComponent(serviceId)}/fields`, {
        method: "POST",
        body: JSON.stringify(payload),
      });
      showToast("Đã thêm trường câu hỏi thành công.", "success");
      document.getElementById("form-add-field").reset();
      refreshFieldsList(serviceId);
      loadServices(currentPage);
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  document.getElementById("form-add-group")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const payload = {
      name: document.getElementById("group-name").value.trim(),
      slug: document.getElementById("group-slug").value.trim() || undefined,
      description: document.getElementById("group-desc").value.trim() || null,
      status: "active",
    };

    try {
      await fetchAdminApi("/api/v1/admin/service-groups", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      showToast("Đã tạo nhóm game/nền tảng mới.", "success");
      document.getElementById("form-add-group").reset();
      loadGroups();
    } catch (err) {
      showToast(err.message, "error");
    }
  });
});
