/**
 * Admin Static Media Explorer Controller (media.js)
 * Phước Nguyễn Store — Operational Control Center
 *
 * Browses, filters, searches and previews verified static assets from
 * Cloudflare Workers Static Assets (public/assets/images/).
 * Pure static catalog without external object storage dependency.
 */

import { initAdminApp, fetchAdminApi, showToast, escapeHtml } from "./admin.js";

let allAssets = [];

async function loadStaticMedia(category = "all", search = "") {
  const grid = document.getElementById("media-grid");
  const badge = document.getElementById("media-total-badge");
  if (!grid) return;

  grid.innerHTML = '<div class="media-empty-state">Đang tải danh mục tài nguyên tĩnh...</div>';

  try {
    const params = new URLSearchParams({ limit: "100" });
    if (category && category !== "all") params.set("category", category);
    if (search && search.trim()) params.set("search", search.trim());

    const res = await fetchAdminApi(`/api/v1/admin/media?${params.toString()}`);
    const data = res.data || {};
    const assets = data.assets || [];
    const total = data.total ?? assets.length;

    if (badge) {
      badge.textContent = `${total} tệp ảnh tĩnh`;
    }

    if (!assets || assets.length === 0) {
      grid.innerHTML = `
        <div class="media-empty-state">
          <strong>Không tìm thấy tài nguyên ảnh tĩnh phù hợp</strong>
          <span>Không có tệp hình ảnh nào khớp với tiêu chí lọc hoặc tìm kiếm. Vui lòng thử chọn thư mục khác hoặc xóa từ khóa tìm kiếm.</span>
        </div>
      `;
      return;
    }

    grid.innerHTML = assets
      .map((m) => {
        const sizeKb = m.sizeKb || Math.max(1, Math.round((m.sizeBytes || 0) / 1024));
        const cleanPath = escapeHtml(m.path);
        const cleanName = escapeHtml(m.fileName);
        const cleanCat = escapeHtml(m.category || "general");
        const cleanExt = escapeHtml(m.extension || "");

        return `
          <div class="media-card">
            <div class="media-preview-box">
              <img src="${cleanPath}" alt="${cleanName}" loading="lazy">
            </div>
            <div class="media-card-meta">
              <div class="media-card-cat-badge">${cleanCat}</div>
              <div class="media-card-name" title="${cleanName}">${cleanName}</div>
              <div class="media-card-sub">${cleanExt.toUpperCase()} · ${sizeKb} KB</div>
              <div class="media-card-path" title="${cleanPath}"><code>${cleanPath}</code></div>
            </div>
            <div class="media-card-actions">
              <button type="button" class="btn btn-secondary btn-sm btn-copy-path" data-path="${cleanPath}">Sao chép đường dẫn</button>
            </div>
          </div>
        `;
      })
      .join("");

    grid.querySelectorAll(".btn-copy-path").forEach((btn) => {
      btn.addEventListener("click", () => {
        const pathVal = btn.getAttribute("data-path") || "";
        if (navigator.clipboard) {
          navigator.clipboard.writeText(pathVal).then(() => {
            showToast(`Đã sao chép: ${pathVal}`, "info");
          }).catch(() => {
            showToast("Không thể ghi vào bộ nhớ tạm.", "warning");
          });
        } else {
          showToast(`Đường dẫn: ${pathVal}`, "info");
        }
      });
    });
  } catch (err) {
    grid.innerHTML = `
      <div class="media-empty-state">
        <strong>Không thể tải danh mục tài nguyên tĩnh</strong>
        <span>${escapeHtml(err.message || "Lỗi kết nối API danh mục tài nguyên.")}</span>
      </div>
    `;
    showToast(err.message, "error");
  }
}

document.addEventListener("DOMContentLoaded", async () => {
  const authed = await initAdminApp();
  if (!authed) return;

  const categoryFilter = document.getElementById("media-category-filter");
  const searchInput = document.getElementById("media-search-input");
  const btnSearch = document.getElementById("btn-media-search");
  const btnReset = document.getElementById("btn-media-reset");

  loadStaticMedia("all", "");

  if (categoryFilter) {
    categoryFilter.addEventListener("change", () => {
      loadStaticMedia(categoryFilter.value, searchInput ? searchInput.value : "");
    });
  }

  if (btnSearch) {
    btnSearch.addEventListener("click", () => {
      loadStaticMedia(
        categoryFilter ? categoryFilter.value : "all",
        searchInput ? searchInput.value : ""
      );
    });
  }

  if (searchInput) {
    searchInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        loadStaticMedia(
          categoryFilter ? categoryFilter.value : "all",
          searchInput.value
        );
      }
    });
  }

  if (btnReset) {
    btnReset.addEventListener("click", () => {
      if (categoryFilter) categoryFilter.value = "all";
      if (searchInput) searchInput.value = "";
      loadStaticMedia("all", "");
    });
  }
});
