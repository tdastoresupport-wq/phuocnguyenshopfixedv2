/**
 * Admin Announcements & Campaign Popups Management (announcements.js)
 * Phước Nguyễn Store V5 — Authenticated Shell · Full CRUD · Safe CTA Preview · Pagination
 */

import {
  initAdminApp,
  fetchAdminApi,
  escapeHtml,
  openModal,
  closeModal,
  showAdminToast,
  formatNumber,
} from "./admin.js";

import { initAssetPickers, updateAssetPreview } from "./components/asset-picker.js";

let allAnnouncements = [];
let currentFilter = "all";
let currentSearch = "";
let currentPage = 1;
const PAGE_SIZE = 12;

function getStatusBadge(status) {
  const s = String(status || "").toLowerCase();
  if (s === "published") return '<span class="badge badge-success">Đang xuất bản</span>';
  if (s === "draft") return '<span class="badge badge-warning">Bản nháp</span>';
  if (s === "disabled") return '<span class="badge badge-danger">Tạm tắt</span>';
  return `<span class="badge badge-info">${escapeHtml(s)}</span>`;
}

function getFrequencyLabel(freq) {
  const map = {
    every_visit: "Mỗi lượt truy cập",
    every_page_load: "Mỗi lần tải trang",
    once_per_session: "1 lần / phiên",
    once_per_day: "1 lần / ngày",
    once_per_announcement: "Chỉ 1 lần duy nhất",
    always: "Luôn luôn",
  };
  return map[freq] || freq;
}

function getAudienceLabel(aud) {
  const map = {
    all: "Mọi khách",
    guests_only: "Khách vãng lai",
    users_only: "Thành viên",
  };
  return map[aud] || aud;
}

function isSafePreviewHref(url) {
  if (!url || typeof url !== "string") return false;
  const trimmed = url.trim();
  if (trimmed.startsWith("/") && !trimmed.startsWith("//") && !trimmed.includes("\\")) return true;
  return /^https?:\/\//i.test(trimmed);
}

function renderAnnouncementsTable() {
  const tbody = document.getElementById("announcements-tbody");
  const infoEl = document.getElementById("ann-pagination-info");
  const indicatorEl = document.getElementById("ann-page-indicator");
  const prevBtn = document.getElementById("btn-prev-ann");
  const nextBtn = document.getElementById("btn-next-ann");
  if (!tbody) return;

  const total = allAnnouncements.length;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  if (currentPage > totalPages) currentPage = totalPages;

  if (infoEl) {
    infoEl.textContent = total === 0 ? "Hiển thị 0 / 0 chiến dịch" : `Trang ${currentPage} / ${totalPages} · Tổng ${total} chiến dịch`;
  }
  if (indicatorEl) indicatorEl.textContent = `Trang ${currentPage} / ${totalPages}`;
  if (prevBtn) prevBtn.disabled = currentPage <= 1;
  if (nextBtn) nextBtn.disabled = currentPage >= totalPages;

  if (total === 0) {
    tbody.innerHTML = `
      <tr>
        <td colspan="7" class="table-empty-cell">
          <p>Chưa có chiến dịch thông báo nào phù hợp với bộ lọc.</p>
        </td>
      </tr>
    `;
    return;
  }

  const startIdx = (currentPage - 1) * PAGE_SIZE;
  const pageItems = allAnnouncements.slice(startIdx, startIdx + PAGE_SIZE);

  tbody.innerHTML = pageItems
    .map((item) => {
      const imp = Number(item.impression_count || 0);
      const clicks = Number(item.cta_click_count || 0);
      const ctr = item.ctr || 0;
      const isPublished = item.status === "published";

      return `
        <tr data-id="${escapeHtml(item.id)}">
          <td>
            <div class="table-thumb-wrap">
              <img src="${escapeHtml(item.image_url)}" alt="${escapeHtml(item.title)}" class="table-thumb-img" loading="lazy">
            </div>
          </td>
          <td>
            <div class="table-cell-title-meta">
              <strong>${escapeHtml(item.title)}</strong>
              <span class="table-meta-sub">${escapeHtml(item.internal_name)}</span>
              ${item.badge_text ? `<span class="badge badge-info">${escapeHtml(item.badge_text)}</span>` : ""}
            </div>
          </td>
          <td>${getStatusBadge(item.status)}</td>
          <td><span class="badge badge-secondary">${Number(item.priority || 0)}</span></td>
          <td>
            <div class="table-cell-meta-small">
              <span>Tần suất: ${escapeHtml(getFrequencyLabel(item.frequency))}</span>
              <span>Đối tượng: ${escapeHtml(getAudienceLabel(item.audience))}</span>
            </div>
          </td>
          <td>
            <div class="table-cell-stats">
              <span>${formatNumber(imp)} lượt xem</span>
              <span>${formatNumber(clicks)} clicks (<strong>${escapeHtml(String(ctr))}%</strong>)</span>
            </div>
          </td>
          <td>
            <div class="cell-actions">
              <button type="button" class="btn btn-secondary btn-sm btn-preview">Xem trước</button>
              <button type="button" class="btn btn-secondary btn-sm btn-toggle">
                ${isPublished ? "Tắt" : "Bật"}
              </button>
              <button type="button" class="btn btn-secondary btn-sm btn-edit">Sửa</button>
              <button type="button" class="btn btn-secondary btn-sm btn-duplicate">Nhân bản</button>
              <button type="button" class="btn btn-danger btn-sm btn-delete">Xóa</button>
            </div>
          </td>
        </tr>
      `;
    })
    .join("");

  attachTableEvents(tbody);
}

async function loadAnnouncements() {
  const tbody = document.getElementById("announcements-tbody");
  if (!tbody) return;

  const kpiTotal = document.getElementById("kpi-total-campaigns");
  const kpiActive = document.getElementById("kpi-active-campaigns");
  const kpiImp = document.getElementById("kpi-total-impressions");
  const kpiClicks = document.getElementById("kpi-total-clicks");
  const kpiCtr = document.getElementById("kpi-overall-ctr");

  try {
    const params = new URLSearchParams();
    if (currentFilter && currentFilter !== "all") params.set("status", currentFilter);
    if (currentSearch && currentSearch.trim()) params.set("search", currentSearch.trim());

    const res = await fetchAdminApi(`/api/v1/admin/announcements?${params.toString()}`);
    const data = res?.data || {};
    allAnnouncements = data.items || [];
    const stats = data.stats || {};

    if (kpiTotal) kpiTotal.textContent = formatNumber(stats.totalCampaigns ?? 0);
    if (kpiActive) kpiActive.textContent = formatNumber(stats.activeCampaigns ?? 0);
    if (kpiImp) kpiImp.textContent = formatNumber(stats.totalImpressions ?? 0);
    if (kpiClicks) kpiClicks.textContent = formatNumber(stats.totalClicks ?? 0);
    if (kpiCtr) kpiCtr.textContent = `${stats.overallCtr ?? 0}%`;

    renderAnnouncementsTable();
  } catch (err) {
    if (kpiTotal) kpiTotal.textContent = "—";
    if (kpiActive) kpiActive.textContent = "—";
    if (kpiImp) kpiImp.textContent = "—";
    if (kpiClicks) kpiClicks.textContent = "—";
    if (kpiCtr) kpiCtr.textContent = "—";
    tbody.innerHTML = `<tr><td colspan="7" class="table-error-cell">Lỗi tải dữ liệu thông báo: ${escapeHtml(err.message)}</td></tr>`;
    const infoEl = document.getElementById("ann-pagination-info");
    if (infoEl) infoEl.textContent = "Lỗi tải dữ liệu";
  }
}

function attachTableEvents(tbody) {
  tbody.querySelectorAll("tr[data-id]").forEach((tr) => {
    const id = tr.getAttribute("data-id");
    const item = allAnnouncements.find((a) => a.id === id);
    if (!item) return;

    tr.querySelector(".btn-preview")?.addEventListener("click", () => showLivePreview(item));

    const btnToggle = tr.querySelector(".btn-toggle");
    if (btnToggle) {
      btnToggle.addEventListener("click", async () => {
        btnToggle.disabled = true;
        try {
          await fetchAdminApi(`/api/v1/admin/announcements/${encodeURIComponent(id)}/toggle-status`, { method: "POST" });
          showAdminToast("Đã cập nhật trạng thái chiến dịch thành công!", "success");
          loadAnnouncements();
        } catch (err) {
          showAdminToast(`Lỗi: ${err.message}`, "error");
          btnToggle.disabled = false;
        }
      });
    }

    tr.querySelector(".btn-edit")?.addEventListener("click", () => openEditModal(item));

    const btnDup = tr.querySelector(".btn-duplicate");
    if (btnDup) {
      btnDup.addEventListener("click", async () => {
        btnDup.disabled = true;
        try {
          await fetchAdminApi(`/api/v1/admin/announcements/${encodeURIComponent(id)}/duplicate`, { method: "POST" });
          showAdminToast("Đã nhân bản chiến dịch thành công (trạng thái bản nháp)!", "success");
          loadAnnouncements();
        } catch (err) {
          showAdminToast(`Lỗi: ${err.message}`, "error");
          btnDup.disabled = false;
        }
      });
    }

    const btnDelete = tr.querySelector(".btn-delete");
    if (btnDelete) {
      btnDelete.addEventListener("click", async () => {
        if (!confirm(`Bạn có chắc chắn muốn xóa chiến dịch "${item.internal_name}"?`)) return;
        btnDelete.disabled = true;
        try {
          await fetchAdminApi(`/api/v1/admin/announcements/${encodeURIComponent(id)}`, { method: "DELETE" });
          showAdminToast("Đã xóa chiến dịch thông báo thành công!", "success");
          loadAnnouncements();
        } catch (err) {
          showAdminToast(`Lỗi: ${err.message}`, "error");
          btnDelete.disabled = false;
        }
      });
    }
  });
}

function openCreateModal() {
  const form = document.getElementById("form-announcement");
  const title = document.getElementById("form-modal-title");
  if (!form) return;

  form.reset();
  document.getElementById("ann-edit-id").value = "";
  if (title) title.textContent = "Tạo Chiến Dịch Thông Báo Mới";

  document.getElementById("ann-priority").value = "10";
  document.getElementById("ann-status").value = "published";
  document.getElementById("ann-frequency").value = "every_visit";
  document.getElementById("ann-audience").value = "all";
  document.getElementById("ann-scope").value = "all_pages";

  const ctaFields = document.getElementById("ann-cta-fields");
  if (ctaFields) ctaFields.hidden = true;
  updateAssetPreview("ann-image-preview", "");

  openModal("modal-announcement-form");
}

function openEditModal(item) {
  const form = document.getElementById("form-announcement");
  const title = document.getElementById("form-modal-title");
  if (!form || !item) return;

  form.reset();
  document.getElementById("ann-edit-id").value = item.id;
  if (title) title.textContent = `Chỉnh Sửa Chiến Dịch: ${item.internal_name}`;

  document.getElementById("ann-internal-name").value = item.internal_name || "";
  document.getElementById("ann-title").value = item.title || "";
  document.getElementById("ann-badge").value = item.badge_text || "";
  document.getElementById("ann-desc").value = item.description || "";
  document.getElementById("ann-image-url").value = item.image_url || "";
  document.getElementById("ann-image-alt").value = item.image_alt || "";
  updateAssetPreview("ann-image-preview", item.image_url || "");

  const ctaEnabled = Boolean(item.cta_enabled);
  const ctaCheck = document.getElementById("ann-cta-enabled");
  if (ctaCheck) ctaCheck.checked = ctaEnabled;
  const ctaFields = document.getElementById("ann-cta-fields");
  if (ctaFields) ctaFields.hidden = !ctaEnabled;

  document.getElementById("ann-cta-label").value = item.cta_label || "";
  document.getElementById("ann-cta-url").value = item.cta_url || "";
  document.getElementById("ann-status").value = item.status || "draft";
  document.getElementById("ann-priority").value = item.priority ?? 0;
  document.getElementById("ann-frequency").value = item.frequency || "every_visit";
  document.getElementById("ann-audience").value = item.audience || "all";
  document.getElementById("ann-scope").value = item.display_scope || "all_pages";

  if (item.start_at) {
    try {
      document.getElementById("ann-start").value = new Date(item.start_at).toISOString().slice(0, 16);
    } catch {}
  }
  if (item.end_at) {
    try {
      document.getElementById("ann-end").value = new Date(item.end_at).toISOString().slice(0, 16);
    } catch {}
  }

  openModal("modal-announcement-form");
}

function showLivePreview(data) {
  const prevTitle = document.getElementById("prev-title");
  const prevBadge = document.getElementById("prev-badge");
  const prevDesc = document.getElementById("prev-desc");
  const prevDescWrap = document.getElementById("prev-desc-wrap");
  const prevImg = document.getElementById("prev-banner-img");
  const prevCta = document.getElementById("prev-cta-btn");
  const prevCtaLabel = document.getElementById("prev-cta-label");

  if (prevTitle) prevTitle.textContent = data.title || "Tiêu đề thông báo mẫu";
  if (prevBadge) {
    if (data.badge_text || data.badgeText) {
      prevBadge.textContent = data.badge_text || data.badgeText;
      prevBadge.hidden = false;
    } else {
      prevBadge.hidden = true;
    }
  }
  if (prevDesc && prevDescWrap) {
    const desc = data.description || "";
    if (desc.trim()) {
      prevDesc.textContent = desc;
      prevDescWrap.hidden = false;
    } else {
      prevDescWrap.hidden = true;
    }
  }
  if (prevImg) {
    prevImg.src = data.image_url || data.imageUrl || "/assets/images/banners/announcement-welcome.webp";
    prevImg.alt = data.image_alt || data.title || "Xem trước banner";
  }

  const ctaEnabled = Boolean(data.cta_enabled ?? data.ctaEnabled);
  if (prevCta) {
    if (ctaEnabled) {
      prevCta.hidden = false;
      if (prevCtaLabel) prevCtaLabel.textContent = data.cta_label || data.ctaLabel || "Khám Phá Ngay";
      const rawHref = data.cta_url || data.ctaUrl || "#";
      prevCta.href = isSafePreviewHref(rawHref) ? rawHref : "#";
    } else {
      prevCta.hidden = true;
    }
  }

  openModal("modal-announcement-preview");
}

document.addEventListener("DOMContentLoaded", async () => {
  const authed = await initAdminApp();
  if (!authed) return;

  initAssetPickers();
  loadAnnouncements();

  document.getElementById("btn-open-create-announcement")?.addEventListener("click", openCreateModal);

  document.getElementById("btn-prev-ann")?.addEventListener("click", () => {
    if (currentPage > 1) {
      currentPage--;
      renderAnnouncementsTable();
    }
  });
  document.getElementById("btn-next-ann")?.addEventListener("click", () => {
    currentPage++;
    renderAnnouncementsTable();
  });

  const ctaCheck = document.getElementById("ann-cta-enabled");
  const ctaFields = document.getElementById("ann-cta-fields");
  if (ctaCheck && ctaFields) {
    ctaCheck.addEventListener("change", () => {
      ctaFields.hidden = !ctaCheck.checked;
    });
  }

  document.getElementById("btn-preview-form-announcement")?.addEventListener("click", () => {
    showLivePreview({
      title: document.getElementById("ann-title").value.trim(),
      badge_text: document.getElementById("ann-badge").value.trim(),
      description: document.getElementById("ann-desc").value.trim(),
      image_url: document.getElementById("ann-image-url").value.trim(),
      cta_enabled: document.getElementById("ann-cta-enabled").checked,
      cta_label: document.getElementById("ann-cta-label").value.trim(),
      cta_url: document.getElementById("ann-cta-url").value.trim(),
    });
  });

  const previewStage = document.getElementById("preview-stage-container");
  document.querySelectorAll(".btn-device-toggle").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".btn-device-toggle").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      const device = btn.getAttribute("data-device");
      if (previewStage) {
        previewStage.classList.toggle("preview-stage-mobile", device === "mobile");
        previewStage.classList.toggle("preview-stage-desktop", device !== "mobile");
      }
    });
  });

  const form = document.getElementById("form-announcement");
  if (form) {
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const saveBtn = document.getElementById("btn-save-announcement");
      if (saveBtn) saveBtn.disabled = true;

      const editId = document.getElementById("ann-edit-id").value;
      const isEdit = Boolean(editId);

      const startVal = document.getElementById("ann-start").value.trim();
      const endVal = document.getElementById("ann-end").value.trim();

      const payload = {
        internalName: document.getElementById("ann-internal-name").value.trim(),
        title: document.getElementById("ann-title").value.trim(),
        badgeText: document.getElementById("ann-badge").value.trim() || null,
        description: document.getElementById("ann-desc").value.trim() || null,
        imageUrl: document.getElementById("ann-image-url").value.trim(),
        imageAlt: document.getElementById("ann-image-alt").value.trim() || null,
        ctaEnabled: document.getElementById("ann-cta-enabled").checked,
        ctaLabel: document.getElementById("ann-cta-label").value.trim() || null,
        ctaUrl: document.getElementById("ann-cta-url").value.trim() || null,
        status: document.getElementById("ann-status").value,
        priority: parseInt(document.getElementById("ann-priority").value, 10) || 0,
        frequency: document.getElementById("ann-frequency").value,
        audience: document.getElementById("ann-audience").value,
        displayScope: document.getElementById("ann-scope").value,
        startAt: startVal ? new Date(startVal).toISOString() : null,
        endAt: endVal ? new Date(endVal).toISOString() : null,
      };

      try {
        const endpoint = isEdit
          ? `/api/v1/admin/announcements/${encodeURIComponent(editId)}`
          : "/api/v1/admin/announcements";
        const method = isEdit ? "PUT" : "POST";

        await fetchAdminApi(endpoint, {
          method,
          body: JSON.stringify(payload),
        });

        showAdminToast(
          isEdit ? "Cập nhật chiến dịch thành công!" : "Tạo chiến dịch thông báo mới thành công!",
          "success"
        );
        closeModal("modal-announcement-form");
        loadAnnouncements();
      } catch (err) {
        showAdminToast(`Lỗi: ${err.message}`, "error");
      } finally {
        if (saveBtn) saveBtn.disabled = false;
      }
    });
  }

  const searchInput = document.getElementById("ann-search");
  let searchTimeout = null;
  if (searchInput) {
    searchInput.addEventListener("input", () => {
      clearTimeout(searchTimeout);
      searchTimeout = setTimeout(() => {
        currentSearch = searchInput.value;
        currentPage = 1;
        loadAnnouncements();
      }, 300);
    });
  }

  const statusSelect = document.getElementById("ann-status-filter");
  if (statusSelect) {
    statusSelect.addEventListener("change", () => {
      currentFilter = statusSelect.value;
      currentPage = 1;
      loadAnnouncements();
    });
  }
});
