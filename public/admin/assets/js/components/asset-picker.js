/**
 * Shared Static Asset Picker Modal Component
 * Phước Nguyễn Store — Admin Control Center
 *
 * Provides modal asset selection and instant preview for Product and Banner forms.
 * Complies with strict CSP (no inline styles, no .style.* mutations).
 */

import { fetchAdminApi, escapeHtml, openModal, closeModal } from "../admin.js";

let cachedAssets = null;
let currentTargetInputId = null;
let currentPreviewId = null;
let currentCategoryFilter = "all";

/**
 * Validates asset path format on the frontend.
 * Must start with /assets/images/, no traversal, no protocols.
 */
export function validateAssetPath(pathStr) {
  if (!pathStr) return true;
  const clean = pathStr.trim();
  if (clean.length === 0) return true;

  if (!clean.startsWith("/assets/images/")) return false;
  if (clean.includes("..")) return false;
  if (clean.includes("\\") || clean.includes("//")) return false;
  if (clean.includes(":") || /^(javascript|data|blob|vbscript|file|https?):/i.test(clean)) return false;

  const allowedExts = [".webp", ".png", ".jpg", ".jpeg", ".svg", ".gif"];
  const hasExt = allowedExts.some((ext) => clean.toLowerCase().endsWith(ext));
  return hasExt;
}

/**
 * Ensures the asset picker modal element exists in the DOM.
 */
function ensurePickerModal() {
  let modal = document.getElementById("modal-asset-picker");
  if (modal) return modal;

  modal = document.createElement("div");
  modal.id = "modal-asset-picker";
  modal.className = "modal-backdrop";
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.setAttribute("aria-labelledby", "picker-modal-title");
  modal.setAttribute("aria-hidden", "true");

  modal.innerHTML = `
    <div class="admin-modal-backdrop"></div>
    <div class="modal-box admin-modal-wide">
      <div class="modal-header">
        <h3 class="modal-title" id="picker-modal-title">Chọn hình ảnh từ Thư viện tĩnh</h3>
        <button type="button" class="modal-close admin-modal-close" aria-label="Đóng cửa sổ">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
            <line x1="18" y1="6" x2="6" y2="18"></line>
            <line x1="6" y1="6" x2="18" y2="18"></line>
          </svg>
        </button>
      </div>
      <div class="modal-body">
        <div class="picker-toolbar">
          <div class="picker-filter-col">
            <label class="form-label" for="picker-category-filter">Thư mục</label>
            <select id="picker-category-filter" class="form-select">
              <option value="all">Tất cả thư mục</option>
              <option value="banners">banners/</option>
              <option value="brand">brand/</option>
              <option value="categories">categories/</option>
              <option value="mascot">mascot/</option>
              <option value="payments">payments/</option>
              <option value="placeholders">placeholders/</option>
              <option value="products">products/</option>
            </select>
          </div>
          <div class="picker-search-col">
            <label class="form-label" for="picker-search-input">Tìm kiếm theo tên file</label>
            <input type="text" id="picker-search-input" class="form-input" placeholder="Nhập tên ảnh...">
          </div>
        </div>
        <div id="picker-asset-grid" class="picker-grid" aria-live="polite">
          <div class="media-empty-state">Đang tải danh sách tài nguyên...</div>
        </div>
      </div>
      <div class="modal-footer">
        <button type="button" class="btn btn-secondary modal-close picker-btn-cancel">Hủy bỏ</button>
      </div>
    </div>
  `;

  document.body.appendChild(modal);

  const closeBtn = modal.querySelector(".admin-modal-close");
  const cancelBtn = modal.querySelector(".picker-btn-cancel");
  const backdrop = modal.querySelector(".admin-modal-backdrop");
  const closeFn = () => closeModal("modal-asset-picker");

  if (closeBtn) closeBtn.addEventListener("click", closeFn);
  if (cancelBtn) cancelBtn.addEventListener("click", closeFn);
  if (backdrop) backdrop.addEventListener("click", closeFn);

  const catSelect = modal.querySelector("#picker-category-filter");
  const searchInput = modal.querySelector("#picker-search-input");

  if (catSelect) {
    catSelect.addEventListener("change", () => {
      renderPickerGrid(catSelect.value, searchInput ? searchInput.value : "");
    });
  }

  if (searchInput) {
    searchInput.addEventListener("input", () => {
      renderPickerGrid(catSelect ? catSelect.value : "all", searchInput.value);
    });
  }

  return modal;
}

/**
 * Renders selectable assets into the picker grid.
 */
function renderPickerGrid(category = "all", search = "") {
  const grid = document.getElementById("picker-asset-grid");
  if (!grid || !cachedAssets) return;

  const searchClean = (search || "").toLowerCase().trim();
  let list = [...cachedAssets];

  if (category && category !== "all") {
    list = list.filter((a) => (a.category || "").toLowerCase() === category.toLowerCase());
  }

  if (searchClean) {
    list = list.filter(
      (a) =>
        (a.fileName || "").toLowerCase().includes(searchClean) ||
        (a.path || "").toLowerCase().includes(searchClean)
    );
  }

  if (list.length === 0) {
    grid.innerHTML = `
      <div class="media-empty-state">
        <strong>Không tìm thấy ảnh tĩnh nào</strong>
        <span>Thử chọn thư mục khác hoặc thay đổi từ khóa tìm kiếm.</span>
      </div>
    `;
    return;
  }

  grid.innerHTML = list
    .map((asset) => {
      const cleanPath = escapeHtml(asset.path);
      const cleanName = escapeHtml(asset.fileName);
      const cleanCat = escapeHtml(asset.category);

      return `
        <button type="button" class="picker-card" data-path="${cleanPath}">
          <div class="picker-thumb-box">
            <img src="${cleanPath}" alt="${cleanName}" loading="lazy">
          </div>
          <div class="picker-meta">
            <span class="picker-badge">${cleanCat}</span>
            <div class="picker-name" title="${cleanName}">${cleanName}</div>
          </div>
        </button>
      `;
    })
    .join("");

  grid.querySelectorAll(".picker-card").forEach((card) => {
    card.addEventListener("click", () => {
      const chosenPath = card.getAttribute("data-path");
      if (chosenPath && currentTargetInputId) {
        const input = document.getElementById(currentTargetInputId);
        if (input) {
          input.value = chosenPath;
          input.dispatchEvent(new Event("change", { bubbles: true }));
          input.dispatchEvent(new Event("input", { bubbles: true }));
        }

        if (currentPreviewId) {
          updateAssetPreview(currentPreviewId, chosenPath);
        }
      }
      closeModal("modal-asset-picker");
    });
  });
}

/**
 * Updates an image preview element safely without inline styles.
 */
export function updateAssetPreview(previewContainerId, pathStr) {
  const container = document.getElementById(previewContainerId);
  if (!container) return;

  const img = container.querySelector("img");
  if (!pathStr || !validateAssetPath(pathStr)) {
    container.hidden = true;
    if (img) img.src = "";
    return;
  }

  if (img) {
    img.alt = "Xem trước tài nguyên ảnh";
    img.onerror = () => {
      container.hidden = true;
    };
    img.onload = () => {
      container.hidden = false;
    };
    img.src = pathStr;
  }
}

/**
 * Opens the asset picker modal targeting a specific input and preview.
 */
export async function openAssetPicker({ targetInputId, previewId = null, preferredCategory = "all" }) {
  ensurePickerModal();
  currentTargetInputId = targetInputId;
  currentPreviewId = previewId;
  currentCategoryFilter = preferredCategory || "all";

  const catSelect = document.getElementById("picker-category-filter");
  const searchInput = document.getElementById("picker-search-input");
  if (catSelect) catSelect.value = currentCategoryFilter;
  if (searchInput) searchInput.value = "";

  openModal("modal-asset-picker");

  if (!cachedAssets) {
    try {
      const res = await fetchAdminApi("/api/v1/admin/media?limit=100");
      cachedAssets = res.data?.assets || [];
    } catch {
      // Fallback directly to public manifest
      try {
        const fallbackRes = await fetch("/assets/images/manifest.json");
        const fallbackData = await fallbackRes.json();
        cachedAssets = fallbackData.assets || [];
      } catch {
        cachedAssets = [];
      }
    }
  }

  renderPickerGrid(currentCategoryFilter, "");
}

/**
 * Auto-initializes all asset picker buttons on the page.
 */
export function initAssetPickers() {
  document.querySelectorAll(".btn-pick-asset").forEach((btn) => {
    btn.addEventListener("click", () => {
      const targetInputId = btn.getAttribute("data-target");
      const previewId = btn.getAttribute("data-preview");
      const preferredCategory = btn.getAttribute("data-category") || "all";
      if (targetInputId) {
        openAssetPicker({ targetInputId, previewId, preferredCategory });
      }
    });
  });

  document.querySelectorAll(".btn-clear-asset").forEach((btn) => {
    btn.addEventListener("click", () => {
      const targetInputId = btn.getAttribute("data-target");
      const previewId = btn.getAttribute("data-preview");
      if (targetInputId) {
        const input = document.getElementById(targetInputId);
        if (input) {
          input.value = "";
          input.dispatchEvent(new Event("change", { bubbles: true }));
        }
      }
      if (previewId) {
        updateAssetPreview(previewId, "");
      }
    });
  });

  // Attach live preview updates if inputs change manually
  document.querySelectorAll("[data-has-asset-preview]").forEach((input) => {
    const previewId = input.getAttribute("data-has-asset-preview");
    if (previewId) {
      input.addEventListener("input", () => {
        updateAssetPreview(previewId, input.value);
      });
      // Initial render if value exists
      if (input.value) {
        updateAssetPreview(previewId, input.value);
      }
    }
  });
}
