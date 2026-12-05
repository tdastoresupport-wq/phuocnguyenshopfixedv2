import { initAssetPickers, updateAssetPreview } from "./components/asset-picker.js";
import {
  initAdminApp,
  fetchAdminApi,
  formatDate,
  showToast,
  openModal,
  closeModal,
  escapeHtml,
} from "./admin.js";

function toDatetimeLocalValue(isoString) {
  if (!isoString) return "";
  try {
    const d = new Date(isoString);
    if (Number.isNaN(d.getTime())) return "";
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  } catch {
    return "";
  }
}

async function loadBanners() {
  const tbody = document.getElementById("banners-tbody");
  try {
    const res = await fetchAdminApi("/api/v1/admin/banners");
    const banners = Array.isArray(res?.data) ? res.data : (res?.data?.banners || res?.data?.items || []);
    if (!banners || banners.length === 0) {
      if (tbody) {
        tbody.innerHTML = '<tr><td colspan="6" class="table-empty-cell">Chưa có chiến dịch banner nào được tạo trên hệ thống.</td></tr>';
      }
      return;
    }

    tbody.innerHTML = banners
      .map((b) => {
        let statusBadge = '<span class="badge badge-success">Hoạt động</span>';
        if (b.status === "inactive") statusBadge = '<span class="badge badge-secondary">Tạm dừng</span>';
        return `
          <tr>
            <td>
              <img src="${escapeHtml(b.image_url)}" class="cell-banner-thumb" alt="${escapeHtml(b.title)}" loading="lazy">
            </td>
            <td>
              <span class="cell-title">${escapeHtml(b.title)}</span>
              <span class="cell-sub">${escapeHtml(b.link_url || "Không gắn liên kết đích")}</span>
            </td>
            <td>Thứ tự: <strong>${Number(b.sort_order || 0)}</strong></td>
            <td>
              <span class="cell-sub">Bắt đầu: ${formatDate(b.start_at)}</span>
              <span class="cell-sub">Kết thúc: ${formatDate(b.end_at)}</span>
            </td>
            <td>${statusBadge}</td>
            <td>
              <div class="cell-actions">
                <button type="button" class="btn btn-secondary btn-sm btn-edit-banner" data-id="${escapeHtml(b.id)}">Sửa</button>
                <button type="button" class="btn btn-danger btn-sm btn-delete-banner" data-id="${escapeHtml(b.id)}" data-title="${escapeHtml(b.title)}">Xóa</button>
              </div>
            </td>
          </tr>
        `;
      })
      .join("");

    document.querySelectorAll(".btn-edit-banner").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.getAttribute("data-id");
        try {
          const res = await fetchAdminApi(`/api/v1/admin/banners/${encodeURIComponent(id)}`);
          const b = res?.data;
          if (!b) return;
          document.getElementById("edit-banner-id").value = b.id;
          document.getElementById("edit-banner-title-input").value = b.title || "";
          document.getElementById("edit-banner-image").value = b.image_url || "";
          document.getElementById("edit-banner-mobile-image").value = b.mobile_image_url || "";
          document.getElementById("edit-banner-link").value = b.link_url || "";
          document.getElementById("edit-banner-sort").value = b.sort_order ?? 0;
          document.getElementById("edit-banner-status").value = b.status || "active";
          document.getElementById("edit-banner-start").value = toDatetimeLocalValue(b.start_at);
          document.getElementById("edit-banner-end").value = toDatetimeLocalValue(b.end_at);
          updateAssetPreview("edit-banner-img-preview", b.image_url || "");
          updateAssetPreview("edit-banner-mob-preview", b.mobile_image_url || "");
          openModal("modal-edit-banner");
        } catch (err) {
          showToast(err.message, "error");
        }
      });
    });

    document.querySelectorAll(".btn-delete-banner").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.getAttribute("data-id");
        const title = btn.getAttribute("data-title");
        if (confirm(`Bạn có chắc chắn muốn xóa banner "${title}" không?`)) {
          try {
            await fetchAdminApi(`/api/v1/admin/banners/${encodeURIComponent(id)}`, { method: "DELETE" });
            showToast("Đã xóa banner thành công.", "success");
            loadBanners();
          } catch (err) {
            showToast(err.message, "error");
          }
        }
      });
    });
  } catch (err) {
    if (tbody) {
      tbody.innerHTML = `<tr><td colspan="6" class="table-error-cell">Không thể tải danh sách banner: ${escapeHtml(err.message)}</td></tr>`;
    }
    showToast(err.message, "error");
  }
}

document.addEventListener("DOMContentLoaded", async () => {
  const authed = await initAdminApp();
  if (!authed) return;

  initAssetPickers();
  loadBanners();

  const btnOpen = document.getElementById("btn-open-create-banner");
  if (btnOpen) {
    btnOpen.addEventListener("click", () => {
      document.getElementById("form-create-banner").reset();
      updateAssetPreview("ban-img-preview", "");
      updateAssetPreview("ban-mob-img-preview", "");
      openModal("modal-create-banner");
    });
  }

  const formEdit = document.getElementById("form-edit-banner");
  if (formEdit) {
    formEdit.addEventListener("submit", async (e) => {
      e.preventDefault();
      const id = document.getElementById("edit-banner-id").value;
      if (!id) return;
      const formData = new FormData(formEdit);
      const startAtRaw = (formData.get("startAt") || "").toString().trim();
      const endAtRaw = (formData.get("endAt") || "").toString().trim();
      const payload = {
        title: (formData.get("title") || "").toString().trim(),
        imageUrl: (formData.get("imageUrl") || "").toString().trim(),
        mobileImageUrl: (formData.get("mobileImageUrl") || "").toString().trim() || null,
        linkUrl: (formData.get("linkUrl") || "").toString().trim() || null,
        sortOrder: parseInt(String(formData.get("sortOrder") || "0"), 10),
        status: (formData.get("status") || "active").toString(),
        startAt: startAtRaw ? new Date(startAtRaw).toISOString() : null,
        endAt: endAtRaw ? new Date(endAtRaw).toISOString() : null,
      };
      try {
        await fetchAdminApi(`/api/v1/admin/banners/${encodeURIComponent(id)}`, {
          method: "PUT",
          body: JSON.stringify(payload),
        });
        showToast("Đã cập nhật banner thành công.", "success");
        closeModal("modal-edit-banner");
        loadBanners();
      } catch (err) {
        showToast(err.message, "error");
      }
    });
  }

  const form = document.getElementById("form-create-banner");
  if (form) {
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const formData = new FormData(form);
      const startAtRaw = (formData.get("startAt") || "").toString().trim();
      const endAtRaw = (formData.get("endAt") || "").toString().trim();
      const payload = {
        title: (formData.get("title") || "").toString().trim(),
        imageUrl: (formData.get("imageUrl") || "").toString().trim(),
        mobileImageUrl: (formData.get("mobileImageUrl") || "").toString().trim() || null,
        linkUrl: (formData.get("linkUrl") || "").toString().trim() || null,
        sortOrder: parseInt(String(formData.get("sortOrder") || "0"), 10),
        status: (formData.get("status") || "active").toString(),
        startAt: startAtRaw ? new Date(startAtRaw).toISOString() : null,
        endAt: endAtRaw ? new Date(endAtRaw).toISOString() : null,
      };
      try {
        await fetchAdminApi("/api/v1/admin/banners", {
          method: "POST",
          body: JSON.stringify(payload),
        });
        showToast("Đã lưu banner quảng cáo mới.", "success");
        closeModal("modal-create-banner");
        loadBanners();
      } catch (err) {
        showToast(err.message, "error");
      }
    });
  }
});
