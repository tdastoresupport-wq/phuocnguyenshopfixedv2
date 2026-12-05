import { initAssetPickers, updateAssetPreview } from "./components/asset-picker.js";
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
let totalProductPages = 1;
let currentSearch = "";
let selectedProductId = null;

// Pool manager states
let currentKeyProductId = null;
let currentKeyProductName = "";
let currentKeyStatusFilter = "";
let keyPreviewData = null;

let currentBlindboxProductId = null;
let currentBlindboxProductName = "";
let currentBlindboxStatusFilter = "";
let blindboxPreviewData = null;

function syncProductPagination(page, totalPages, total) {
  totalProductPages = Math.max(1, Number(totalPages || 1));
  const infoEl = document.getElementById("pagination-info");
  const indicatorEl = document.getElementById("products-page-indicator");
  const prevBtn = document.getElementById("btn-prev-products");
  const nextBtn = document.getElementById("btn-next-products");

  const label = total === 0
    ? "Hiển thị 0 / 0 sản phẩm"
    : `Trang ${page} / ${totalProductPages} · Tổng ${total} sản phẩm`;
  if (infoEl) infoEl.textContent = label;
  if (indicatorEl) indicatorEl.textContent = `Trang ${page} / ${totalProductPages}`;
  if (prevBtn) prevBtn.disabled = page <= 1;
  if (nextBtn) nextBtn.disabled = page >= totalProductPages;
}

function syncDeliveryModeUI(mode, isEditing = false, productData = null) {
  const deliverySelect = document.getElementById("prod-delivery-mode");
  if (deliverySelect) deliverySelect.value = mode || "static";

  const staticGroup = document.getElementById("group-static-delivery");
  const keyGroup = document.getElementById("group-key-pool-info");
  const blindboxGroup = document.getElementById("group-blindbox-pool-info");
  const stockInput = document.getElementById("prod-stock");
  const stockHint = document.getElementById("prod-stock-hint");
  const btnKeyFromForm = document.getElementById("btn-open-key-manager-from-form");
  const btnBlindboxFromForm = document.getElementById("btn-open-blindbox-manager-from-form");
  const keySummary = document.getElementById("key-pool-stats-summary");
  const blindboxSummary = document.getElementById("blindbox-pool-stats-summary");

  if (mode === "key_pool") {
    staticGroup?.classList.add("is-hidden");
    keyGroup?.classList.remove("is-hidden");
    blindboxGroup?.classList.add("is-hidden");
    if (stockInput) {
      stockInput.disabled = true;
      if (stockHint) {
        stockHint.classList.remove("is-hidden");
        stockHint.textContent = "Tồn kho tự động tính theo số key khả dụng trong kho.";
      }
    }
    if (isEditing && productData?.id) {
      if (btnKeyFromForm) {
        btnKeyFromForm.classList.remove("is-hidden");
        btnKeyFromForm.onclick = () => openKeyManagerModal(productData.id, productData.name);
      }
      if (keySummary) {
        keySummary.textContent = "Đang đồng bộ số lượng tồn kho theo số key khả dụng...";
        fetchAdminApi(`/api/v1/admin/products/${encodeURIComponent(productData.id)}/keys?limit=1`)
          .then((res) => {
            const stats = res?.data?.stats;
            if (stats && keySummary) {
              keySummary.textContent = `Hiện có ${stats.available || 0} key khả dụng, ${stats.reserved || 0} đang giữ, ${stats.delivered || 0} đã giao (Tổng: ${stats.total || 0}).`;
              if (stockInput) stockInput.value = stats.available || 0;
            }
          })
          .catch(() => {});
      }
    } else {
      btnKeyFromForm?.classList.add("is-hidden");
      if (keySummary) keySummary.innerHTML = "<em>Lưu sản phẩm trước để mở giao diện quản lý và nhập hàng loạt key.</em>";
      if (stockInput) stockInput.value = "0";
    }
  } else if (mode === "blindbox_pool") {
    staticGroup?.classList.add("is-hidden");
    keyGroup?.classList.add("is-hidden");
    blindboxGroup?.classList.remove("is-hidden");
    if (stockInput) {
      stockInput.disabled = true;
      if (stockHint) {
        stockHint.classList.remove("is-hidden");
        stockHint.textContent = "Tồn kho tự động tính theo số link túi mù khả dụng.";
      }
    }
    if (isEditing && productData?.id) {
      if (btnBlindboxFromForm) {
        btnBlindboxFromForm.classList.remove("is-hidden");
        btnBlindboxFromForm.onclick = () => openBlindboxManagerModal(productData.id, productData.name);
      }
      if (blindboxSummary) {
        blindboxSummary.textContent = "Đang đồng bộ số lượng tồn kho theo số link khả dụng...";
        fetchAdminApi(`/api/v1/admin/products/${encodeURIComponent(productData.id)}/blindbox?limit=1`)
          .then((res) => {
            const stats = res?.data?.stats;
            if (stats && blindboxSummary) {
              blindboxSummary.textContent = `Hiện có ${stats.available || 0} link khả dụng, ${stats.reserved || 0} đang giữ, ${stats.delivered || 0} đã giao (Tổng: ${stats.total || 0}).`;
              if (stockInput) stockInput.value = stats.available || 0;
            }
          })
          .catch(() => {});
      }
    } else {
      btnBlindboxFromForm?.classList.add("is-hidden");
      if (blindboxSummary) blindboxSummary.innerHTML = "<em>Lưu sản phẩm trước để mở giao diện quản lý và nhập hàng loạt link túi mù.</em>";
      if (stockInput) stockInput.value = "0";
    }
  } else {
    // static
    staticGroup?.classList.remove("is-hidden");
    keyGroup?.classList.add("is-hidden");
    blindboxGroup?.classList.add("is-hidden");
    if (stockInput) {
      stockInput.disabled = false;
      stockHint?.classList.add("is-hidden");
    }
  }
}

async function loadProducts(page = 1) {
  const tbody = document.getElementById("products-tbody");
  try {
    currentPage = Math.max(1, page);
    const params = new URLSearchParams({ page: String(currentPage), limit: "15" });
    if (currentSearch) params.set("search", currentSearch);

    const res = await fetchAdminApi(`/api/v1/admin/products?${params.toString()}`);
    const products = Array.isArray(res?.data) ? res.data : (res?.data?.products || res?.data?.items || []);
    const total = Number(res?.data?.total ?? products.length);
    const totalPages = Number(res?.data?.totalPages ?? Math.max(1, Math.ceil(total / 15)));

    syncProductPagination(currentPage, totalPages, total);

    if (!products || products.length === 0) {
      if (tbody) {
        tbody.innerHTML = '<tr><td colspan="7" class="table-empty-cell">Không tìm thấy sản phẩm nào khớp bộ lọc hiện tại.</td></tr>';
      }
      return;
    }

    tbody.innerHTML = products
      .map((p) => {
        const isUnlimited = Boolean(p.is_unlimited);
        const stockCount = Number(
          p.stock_quantity !== undefined ? p.stock_quantity : (p.inventory_quantity || 0)
        );
        let statusBadge = '<span class="badge badge-success">Đang bán</span>';
        if (p.status === "draft") statusBadge = '<span class="badge badge-warning">Bản nháp</span>';
        else if (p.status === "inactive") statusBadge = '<span class="badge badge-secondary">Tạm ẩn</span>';
        else if (!isUnlimited && (p.status === "out_of_stock" || stockCount <= 0)) {
          statusBadge = '<span class="badge badge-danger">Hết hàng</span>';
        }

        let modeBadge = '<span class="badge badge-secondary badge-pool-static">Cố định</span>';
        if (p.product_type === "blind_box" || p.delivery_mode === "blindbox_pool") {
          modeBadge = '<span class="badge badge-pool-blindbox">Túi Mù</span>';
        } else if (p.delivery_mode === "key_pool") {
          modeBadge = '<span class="badge badge-pool-key">Kho Key</span>';
        }

        const rawThumb = String(p.thumbnail_url || "").trim();
        const thumb = /^(\/|https?:\/\/)/i.test(rawThumb)
          ? escapeHtml(rawThumb)
          : "/assets/images/placeholders/product-placeholder.svg";
        const hasSalePrice = p.sale_price !== null && p.sale_price !== undefined && Number(p.sale_price) < Number(p.price);
        const effectivePrice = hasSalePrice ? Number(p.sale_price) : Number(p.price || 0);
        const comparePrice = hasSalePrice
          ? Number(p.price)
          : (p.original_price !== null && p.original_price !== undefined && Number(p.original_price) > effectivePrice
            ? Number(p.original_price)
            : null);

        let stockBadgeClass = "badge-secondary";
        let stockLabel = `${stockCount} sản phẩm`;
        if (isUnlimited) {
          stockBadgeClass = "badge-info";
          stockLabel = "Vô hạn";
        } else if (stockCount <= 0) {
          stockBadgeClass = "badge-danger";
          stockLabel = "0 (Hết hàng)";
        } else if (stockCount <= 5) {
          stockBadgeClass = "badge-warning";
        }

        let poolActionBtn = `<button type="button" class="btn btn-secondary btn-sm btn-adjust-stock" data-id="${escapeHtml(p.id)}" data-name="${escapeHtml(p.name)}" data-stock="${stockCount}">Tồn kho</button>`;
        if (p.product_type === "blind_box" || p.reward_pool_id) {
          poolActionBtn = `<button type="button" class="btn btn-secondary btn-sm btn-manage-reward-pool" data-id="${escapeHtml(p.id)}" data-name="${escapeHtml(p.name)}" data-pool-id="${escapeHtml(p.reward_pool_id || '')}">Reward Pool</button>`;
        } else if (p.delivery_mode === "key_pool") {
          poolActionBtn = `<button type="button" class="btn btn-secondary btn-sm btn-manage-keys btn-pool-key" data-id="${escapeHtml(p.id)}" data-name="${escapeHtml(p.name)}">Kho Key</button>`;
        } else if (p.delivery_mode === "blindbox_pool") {
          poolActionBtn = `<button type="button" class="btn btn-secondary btn-sm btn-manage-blindbox btn-pool-blindbox" data-id="${escapeHtml(p.id)}" data-name="${escapeHtml(p.name)}">Kho Túi Mù</button>`;
        }

        return `
          <tr>
            <td>
              <div class="cell-product-row">
                <img src="${thumb}" class="cell-thumb" alt="${escapeHtml(p.name)}" loading="lazy">
                <div>
                  <div class="pool-table-filter">
                    <span class="cell-title">${escapeHtml(p.name)}</span>
                    ${p.channel === "wholesale" ? '<span class="badge badge-seller-only">BÁN SỈ</span>' : (p.channel === "both" ? '<span class="badge badge-channel-both">SỈ &amp; LẺ</span>' : "")}
                    ${modeBadge}
                  </div>
                  <span class="cell-sub">${escapeHtml(p.sku || "—")}</span>
                </div>
              </div>
            </td>
            <td>${escapeHtml(p.category_name || "Chưa phân loại")}</td>
            <td>
              <strong>${formatCurrency(effectivePrice)}</strong>
              ${comparePrice !== null ? `<div class="cell-strike">${formatCurrency(comparePrice)}</div>` : ""}
            </td>
            <td>
              <span class="badge ${stockBadgeClass}">${escapeHtml(stockLabel)}</span>
            </td>
            <td>${statusBadge}</td>
            <td>${formatDate(p.created_at)}</td>
            <td>
              <div class="cell-actions">
                <button type="button" class="btn btn-secondary btn-sm btn-edit-product" data-id="${escapeHtml(p.id)}">Sửa</button>
                ${p.channel === "wholesale" || p.channel === "both" ? `<button type="button" class="btn btn-secondary btn-sm btn-pricing-tiers btn-tier-accent" data-id="${escapeHtml(p.id)}" data-name="${escapeHtml(p.name)}" data-sku="${escapeHtml(p.sku || '')}">Bậc giá sỉ</button>` : ""}
                ${poolActionBtn}
                <button type="button" class="btn btn-secondary btn-sm btn-archive-product" data-id="${escapeHtml(p.id)}" data-name="${escapeHtml(p.name)}">Lưu trữ</button>
              </div>
            </td>
          </tr>
        `;
      })
      .join("");

    document.querySelectorAll(".btn-edit-product").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.getAttribute("data-id");
        try {
          const res = await fetchAdminApi(`/api/v1/admin/products/${encodeURIComponent(id)}`);
          const p = res.data;
          document.getElementById("create-product-title").textContent = `Chỉnh sửa: ${p.name}`;
          document.getElementById("prod-id").value = p.id;
          document.getElementById("prod-name").value = p.name;
          document.getElementById("prod-sku").value = p.sku || "";
          document.getElementById("product-category-select").value = p.category_id || "";
          document.getElementById("prod-price").value = p.price;
          document.getElementById("prod-original-price").value =
            p.original_price !== null && p.original_price !== undefined ? p.original_price : "";
          document.getElementById("prod-stock").value =
            p.stock_quantity !== undefined ? p.stock_quantity : (p.inventory_quantity || 0);
          document.getElementById("prod-status").value = p.status || "active";
          document.getElementById("prod-thumb").value = p.thumbnail_url || "";
          updateAssetPreview("prod-thumb-preview", p.thumbnail_url || "");
          document.getElementById("prod-desc").value = p.short_description || "";

          const channelSelect = document.getElementById("prod-channel");
          if (channelSelect) channelSelect.value = p.channel || "retail";

          const minQtyInput = document.getElementById("prod-min-order-qty");
          if (minQtyInput) minQtyInput.value = p.min_order_qty || 1;

          const maxQtyInput = document.getElementById("prod-max-order-qty");
          if (maxQtyInput) maxQtyInput.value = p.max_order_qty || "";

          const qtyStepInput = document.getElementById("prod-qty-step");
          if (qtyStepInput) qtyStepInput.value = p.qty_step || 1;

          const wholesalePriceInput = document.getElementById("prod-wholesale-price");
          if (wholesalePriceInput) wholesalePriceInput.value = p.wholesale_price !== null && p.wholesale_price !== undefined ? p.wholesale_price : "";

          const deliveryEl = document.getElementById("prod-delivery");
          if (deliveryEl) {
            deliveryEl.value = p.delivery_content || p.deliveryContent || "";
          }

          const prodTypeSelect = document.getElementById("prod-type");
          if (prodTypeSelect) prodTypeSelect.value = p.product_type || "digital";

          const unlimitedCheckbox = document.getElementById("prod-is-unlimited");
          if (unlimitedCheckbox) unlimitedCheckbox.checked = Boolean(p.is_unlimited);

          const poolSelect = document.getElementById("prod-reward-pool-id");
          if (poolSelect) poolSelect.value = p.reward_pool_id || "";

          syncUnlimitedUI();
          syncProductTypeUI();
          if (p.reward_pool_id) {
            syncPoolPreviewInForm(p.reward_pool_id);
          }

          syncDeliveryModeUI(p.delivery_mode || "static", true, p);
          openModal("modal-create-product");
        } catch (err) {
          showToast(err.message, "error");
        }
      });
    });

    document.querySelectorAll(".btn-pricing-tiers").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.getAttribute("data-id");
        const name = btn.getAttribute("data-name");
        const sku = btn.getAttribute("data-sku");
        openPricingTiersModal(id, name, sku);
      });
    });

    document.querySelectorAll(".btn-manage-keys").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.getAttribute("data-id");
        const name = btn.getAttribute("data-name");
        openKeyManagerModal(id, name);
      });
    });

    document.querySelectorAll(".btn-manage-blindbox").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.getAttribute("data-id");
        const name = btn.getAttribute("data-name");
        openBlindboxManagerModal(id, name);
      });
    });

    document.querySelectorAll(".btn-adjust-stock").forEach((btn) => {
      btn.addEventListener("click", () => {
        selectedProductId = btn.getAttribute("data-id");
        document.getElementById("stock-modal-title").textContent = `Điều chỉnh kho: ${btn.getAttribute("data-name")}`;
        document.getElementById("current-stock-val").textContent = `${btn.getAttribute("data-stock")} sản phẩm`;
        document.getElementById("stock-delta-input").value = "";
        document.getElementById("stock-reason-input").value = "";
        openModal("modal-adjust-stock");
      });
    });

    document.querySelectorAll(".btn-archive-product").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.getAttribute("data-id");
        const name = btn.getAttribute("data-name");
        if (confirm(`Bạn có chắc chắn muốn lưu trữ / tạm ẩn sản phẩm "${name}" không?`)) {
          try {
            await fetchAdminApi(`/api/v1/admin/products/${encodeURIComponent(id)}`, { method: "DELETE" });
            showToast("Đã cập nhật trạng thái lưu trữ sản phẩm.", "success");
            loadProducts(currentPage);
          } catch (err) {
            showToast(err.message, "error");
          }
        }
      });
    });
  } catch (err) {
    if (tbody) {
      tbody.innerHTML = `<tr><td colspan="7" class="table-error-cell">Không thể tải danh sách sản phẩm: ${escapeHtml(err.message)}</td></tr>`;
    }
    const infoEl = document.getElementById("pagination-info");
    if (infoEl) infoEl.textContent = "Lỗi tải dữ liệu";
    showToast(err.message, "error");
  }
}


// ==========================================
// CRYPTO INVENTORY MODAL ALERT HELPERS
// ==========================================
function renderModalCryptoAlert(containerId, errorInfo, onRetry) {
  const container = document.getElementById(containerId);
  if (!container) return;
  container.classList.remove("is-hidden");
  container.removeAttribute("hidden");
  container.innerHTML = `
    <div class="crypto-alert-card">
      <div class="crypto-alert-header">
        <div class="crypto-alert-icon">⚠️</div>
        <div>
          <h4 class="crypto-alert-title">Không thể kết nối dịch vụ mã hóa kho</h4>
          <div class="crypto-alert-code">Mã lỗi: <code>${escapeHtml(errorInfo?.code || "KEY_ENCRYPTION_KEY_MISSING")}</code></div>
        </div>
      </div>
      <p class="crypto-alert-desc">Khóa mã hóa chưa được cấu hình trên môi trường backend. Vui lòng kiểm tra Cloudflare Secrets rồi thử lại.</p>
      <div class="crypto-alert-actions">
        <button type="button" class="btn btn-primary btn-sm btn-retry-crypto">Thử lại</button>
        <button type="button" class="btn btn-secondary btn-sm modal-close">Đóng</button>
      </div>
    </div>
  `;
  const retryBtn = container.querySelector(".btn-retry-crypto");
  if (retryBtn && typeof onRetry === "function") {
    retryBtn.onclick = onRetry;
  }
}

function hideModalCryptoAlert(containerId) {
  const container = document.getElementById(containerId);
  if (container) {
    container.classList.add("is-hidden");
    container.setAttribute("hidden", "");
    container.innerHTML = "";
  }
}

function setPillUnavailable(id, value, isUnavailable = false) {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = value;
  if (isUnavailable) {
    el.classList.add("stat-pill-val-unavailable");
  } else {
    el.classList.remove("stat-pill-val-unavailable");
  }
}

// ==========================================
// KEY POOL MODAL LOGIC
// ==========================================
async function openKeyManagerModal(productId, productName) {
  currentKeyProductId = productId;
  currentKeyProductName = productName;
  document.getElementById("key-modal-title").textContent = `Kho Key: ${productName}`;

  hideModalCryptoAlert("key-modal-crypto-alert");

  const txtArea = document.getElementById("key-import-textarea");
  if (txtArea) {
    txtArea.value = "";
    txtArea.disabled = false;
  }
  const previewBox = document.getElementById("key-preview-result");
  if (previewBox) {
    previewBox.classList.add("is-hidden");
    previewBox.innerHTML = "";
  }
  const previewBtn = document.getElementById("btn-key-preview");
  if (previewBtn) previewBtn.disabled = false;
  const importBtn = document.getElementById("btn-key-import");
  if (importBtn) importBtn.disabled = true;
  const msgEl = document.getElementById("key-import-msg");
  if (msgEl) msgEl.textContent = "";

  openModal("modal-key-manager");
  await loadKeyInventory(productId);
}

async function loadKeyInventory(productId) {
  const tbody = document.getElementById("key-inventory-tbody");
  const txtArea = document.getElementById("key-import-textarea");
  const previewBtn = document.getElementById("btn-key-preview");
  const importBtn = document.getElementById("btn-key-import");

  try {
    const status = currentKeyStatusFilter || "";
    const params = new URLSearchParams({ limit: "50" });
    if (status) params.set("status", status);

    const res = await fetchAdminApi(`/api/v1/admin/products/${encodeURIComponent(productId)}/keys?${params.toString()}`);
    const data = res?.data || {};
    const encryptionStatus = data.inventoryEncryption;

    if (encryptionStatus && encryptionStatus.configured === false) {
      renderModalCryptoAlert("key-modal-crypto-alert", encryptionStatus, () => loadKeyInventory(productId));
      setPillUnavailable("key-stat-available", "—", true);
      setPillUnavailable("key-stat-reserved", "—", true);
      setPillUnavailable("key-stat-delivered", "—", true);
      setPillUnavailable("key-stat-void", "—", true);
      setPillUnavailable("key-stat-total", "—", true);
      if (txtArea) txtArea.disabled = true;
      if (previewBtn) previewBtn.disabled = true;
      if (importBtn) importBtn.disabled = true;
      if (tbody) tbody.innerHTML = '<tr><td colspan="6" class="table-empty-cell text-muted">Dịch vụ kho số tạm thời không khả dụng do chưa cấu hình khóa mã hóa.</td></tr>';
      return;
    }

    hideModalCryptoAlert("key-modal-crypto-alert");
    if (txtArea) txtArea.disabled = false;
    if (previewBtn) previewBtn.disabled = false;

    const stats = data.stats || {};
    const items = data.keys || [];

    setPillUnavailable("key-stat-available", stats.available ?? 0);
    setPillUnavailable("key-stat-reserved", stats.reserved ?? 0);
    setPillUnavailable("key-stat-delivered", stats.delivered ?? 0);
    setPillUnavailable("key-stat-void", stats.void ?? 0);
    setPillUnavailable("key-stat-total", stats.total ?? 0);

    if (!items || items.length === 0) {
      tbody.innerHTML = '<tr><td colspan="6" class="table-empty-cell">Chưa có key nào trong danh mục này.</td></tr>';
      return;
    }

    tbody.innerHTML = items
      .map((k) => {
        let statusBadge = '<span class="badge badge-success">Khả dụng</span>';
        if (k.status === "reserved") statusBadge = '<span class="badge badge-warning">Đang giữ</span>';
        else if (k.status === "delivered") statusBadge = '<span class="badge badge-info">Đã giao</span>';
        else if (k.status === "void") statusBadge = '<span class="badge badge-secondary">Đã hủy</span>';

        const shortFp = k.fingerprint ? `${k.fingerprint.slice(0, 16)}...` : "—";
        const orderInfo = k.order_code ? `<code>${escapeHtml(k.order_code)}</code>` : "—";
        const deliveredAt = k.delivered_at ? formatDate(k.delivered_at) : "—";

        const voidBtn = k.status === "available"
          ? `<button type="button" class="btn btn-secondary btn-sm btn-danger-text btn-void-key" data-key-id="${escapeHtml(k.id)}">Hủy key</button>`
          : "";

        return `
          <tr>
            <td><code title="${escapeHtml(k.fingerprint || "")}">${escapeHtml(shortFp)}</code></td>
            <td>${statusBadge}</td>
            <td>${orderInfo}</td>
            <td>${formatDate(k.created_at)}</td>
            <td>${deliveredAt}</td>
            <td>${voidBtn}</td>
          </tr>
        `;
      })
      .join("");

    tbody.querySelectorAll(".btn-void-key").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const keyId = btn.getAttribute("data-key-id");
        if (confirm("Bạn có chắc chắn muốn hủy (void) key này? Key sẽ không thể bán được nữa.")) {
          try {
            await fetchAdminApi(`/api/v1/admin/products/${encodeURIComponent(productId)}/keys/void`, {
              method: "POST",
              body: JSON.stringify({ keyId, reason: "Hủy bởi quản trị viên" }),
            });
            showToast("Đã hủy key thành công.", "success");
            await loadKeyInventory(productId);
            loadProducts(currentPage);
          } catch (err) {
            showToast(err.message, "error");
          }
        }
      });
    });
  } catch (err) {
    const isCryptoError = err?.message?.includes("KEY_ENCRYPTION_KEY") || err?.code === "KEY_ENCRYPTION_KEY_MISSING";
    if (isCryptoError) {
      renderModalCryptoAlert("key-modal-crypto-alert", { code: "KEY_ENCRYPTION_KEY_MISSING", message: err.message }, () => loadKeyInventory(productId));
      setPillUnavailable("key-stat-available", "—", true);
      setPillUnavailable("key-stat-reserved", "—", true);
      setPillUnavailable("key-stat-delivered", "—", true);
      setPillUnavailable("key-stat-void", "—", true);
      setPillUnavailable("key-stat-total", "—", true);
      if (txtArea) txtArea.disabled = true;
      if (previewBtn) previewBtn.disabled = true;
      if (importBtn) importBtn.disabled = true;
      if (tbody) tbody.innerHTML = '<tr><td colspan="6" class="table-empty-cell text-muted">Dịch vụ kho số tạm thời không khả dụng do chưa cấu hình khóa mã hóa.</td></tr>';
    } else {
      if (tbody) tbody.innerHTML = `<tr><td colspan="6" class="table-error-cell">Lỗi: ${escapeHtml(err.message)}</td></tr>`;
      showToast(err.message, "error");
    }
  }
}

async function previewKeys() {
  if (!currentKeyProductId) return;
  const rawText = document.getElementById("key-import-textarea")?.value || "";
  if (!rawText.trim()) {
    showToast("Vui lòng dán danh sách key trước khi xem trước.", "warning");
    return;
  }
  const previewBox = document.getElementById("key-preview-result");
  const importBtn = document.getElementById("btn-key-import");
  const msgEl = document.getElementById("key-import-msg");

  if (msgEl) msgEl.textContent = "Đang kiểm tra tính hợp lệ...";

  try {
    const res = await fetchAdminApi(`/api/v1/admin/products/${encodeURIComponent(currentKeyProductId)}/keys/preview`, {
      method: "POST",
      body: JSON.stringify({ rawText }),
    });
    const d = res?.data || {};
    keyPreviewData = d;

    if (previewBox) {
      previewBox.classList.remove("is-hidden");
      previewBox.removeAttribute("hidden");
      previewBox.innerHTML = `
        <div class="preview-title-key">Kết quả kiểm tra sơ bộ:</div>
        <div class="preview-grid">
          <div>Tổng số dòng: <strong>${d.totalLines || 0}</strong></div>
          <div>Key hợp lệ: <strong class="preview-val-success">${d.validLines || 0}</strong></div>
          <div>Trùng trong tệp: <strong class="preview-val-warning">${d.batchDuplicates || 0}</strong></div>
          <div>Đã có trong kho: <strong class="preview-val-danger">${d.existingInDb || 0}</strong></div>
          <div>Dòng rỗng: <strong>${d.emptyLines || 0}</strong></div>
          <div>Sẽ thêm mới: <strong class="preview-val-cyan">${d.toAdd || 0}</strong></div>
        </div>
      `;
    }

    if (importBtn) {
      importBtn.disabled = (d.toAdd || 0) <= 0;
    }
    if (msgEl) msgEl.textContent = d.toAdd > 0 ? "Sẵn sàng nhập kho." : "Không có key mới hợp lệ để nhập.";
  } catch (err) {
    if (msgEl) msgEl.textContent = "";
    showToast(err.message, "error");
  }
}

async function importKeys() {
  if (!currentKeyProductId) return;
  const rawText = document.getElementById("key-import-textarea")?.value || "";
  if (!rawText.trim()) return;

  const importBtn = document.getElementById("btn-key-import");
  const msgEl = document.getElementById("key-import-msg");
  if (importBtn) importBtn.disabled = true;
  if (msgEl) msgEl.textContent = "Đang mã hóa và nhập kho D1...";

  try {
    const idempotencyKey = `import_${currentKeyProductId}_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
    const res = await fetchAdminApi(`/api/v1/admin/products/${encodeURIComponent(currentKeyProductId)}/keys/import`, {
      method: "POST",
      body: JSON.stringify({ rawText, idempotencyKey }),
    });
    const d = res?.data || {};

    showToast(`Đã thêm thành công ${d.addedCount || 0} key vào kho!`, "success");
    document.getElementById("key-import-textarea").value = "";
    const previewBox = document.getElementById("key-preview-result");
    if (previewBox) {
      previewBox.innerHTML = `
        <div class="preview-title-key text-success">Nhập kho thành công:</div>
        <div>Đã thêm: <strong>${d.addedCount || 0}</strong> key | Đã bỏ qua: <strong>${d.skippedDuplicates || 0}</strong> key trùng | Tồn kho khả dụng mới: <strong>${d.newAvailableStock || 0}</strong></div>
      `;
    }
    if (msgEl) msgEl.textContent = "Hoàn tất.";
    await loadKeyInventory(currentKeyProductId);
    loadProducts(currentPage);
  } catch (err) {
    if (msgEl) msgEl.textContent = "";
    if (importBtn) importBtn.disabled = false;
    showToast(err.message, "error");
  }
}

// ==========================================
// BLIND BOX POOL MODAL LOGIC
// ==========================================
async function openBlindboxManagerModal(productId, productName) {
  currentBlindboxProductId = productId;
  currentBlindboxProductName = productName;
  document.getElementById("blindbox-modal-title").textContent = `Kho Túi Mù: ${productName}`;

  hideModalCryptoAlert("blindbox-modal-crypto-alert");

  const txtArea = document.getElementById("blindbox-import-textarea");
  if (txtArea) {
    txtArea.value = "";
    txtArea.disabled = false;
  }
  const previewBox = document.getElementById("blindbox-preview-result");
  if (previewBox) {
    previewBox.classList.add("is-hidden");
    previewBox.innerHTML = "";
  }
  const previewBtn = document.getElementById("btn-blindbox-preview");
  if (previewBtn) previewBtn.disabled = false;
  const importBtn = document.getElementById("btn-blindbox-import");
  if (importBtn) importBtn.disabled = true;
  const msgEl = document.getElementById("blindbox-import-msg");
  if (msgEl) msgEl.textContent = "";

  openModal("modal-blindbox-manager");
  await loadBlindboxInventory(productId);
}

async function loadBlindboxInventory(productId) {
  const tbody = document.getElementById("blindbox-inventory-tbody");
  const txtArea = document.getElementById("blindbox-import-textarea");
  const previewBtn = document.getElementById("btn-blindbox-preview");
  const importBtn = document.getElementById("btn-blindbox-import");

  try {
    const status = currentBlindboxStatusFilter || "";
    const params = new URLSearchParams({ limit: "50" });
    if (status) params.set("status", status);

    const res = await fetchAdminApi(`/api/v1/admin/products/${encodeURIComponent(productId)}/blindbox?${params.toString()}`);
    const data = res?.data || {};
    const encryptionStatus = data.inventoryEncryption;

    if (encryptionStatus && encryptionStatus.configured === false) {
      renderModalCryptoAlert("blindbox-modal-crypto-alert", encryptionStatus, () => loadBlindboxInventory(productId));
      setPillUnavailable("blindbox-stat-available", "—", true);
      setPillUnavailable("blindbox-stat-reserved", "—", true);
      setPillUnavailable("blindbox-stat-delivered", "—", true);
      setPillUnavailable("blindbox-stat-void", "—", true);
      setPillUnavailable("blindbox-stat-total", "—", true);
      if (txtArea) txtArea.disabled = true;
      if (previewBtn) previewBtn.disabled = true;
      if (importBtn) importBtn.disabled = true;
      if (tbody) tbody.innerHTML = '<tr><td colspan="6" class="table-empty-cell text-muted">Dịch vụ kho số tạm thời không khả dụng do chưa cấu hình khóa mã hóa.</td></tr>';
      return;
    }

    hideModalCryptoAlert("blindbox-modal-crypto-alert");
    if (txtArea) txtArea.disabled = false;
    if (previewBtn) previewBtn.disabled = false;

    const stats = data.stats || {};
    const items = data.items || [];

    setPillUnavailable("blindbox-stat-available", stats.available ?? 0);
    setPillUnavailable("blindbox-stat-reserved", stats.reserved ?? 0);
    setPillUnavailable("blindbox-stat-delivered", stats.delivered ?? 0);
    setPillUnavailable("blindbox-stat-void", stats.void ?? 0);
    setPillUnavailable("blindbox-stat-total", stats.total ?? 0);

    if (!items || items.length === 0) {
      tbody.innerHTML = '<tr><td colspan="6" class="table-empty-cell">Chưa có link tải file nào trong kho túi mù này.</td></tr>';
      return;
    }

    tbody.innerHTML = items
      .map((item) => {
        let statusBadge = '<span class="badge badge-success">Khả dụng</span>';
        if (item.status === "reserved") statusBadge = '<span class="badge badge-warning">Đang giữ</span>';
        else if (item.status === "delivered") statusBadge = '<span class="badge badge-info">Đã giao</span>';
        else if (item.status === "void") statusBadge = '<span class="badge badge-secondary">Đã hủy</span>';

        const orderInfo = item.order_code ? `<code>${escapeHtml(item.order_code)}</code>` : "—";
        const voidBtn = item.status === "available"
          ? `<button type="button" class="btn btn-secondary btn-sm btn-danger-text btn-void-blindbox" data-item-id="${escapeHtml(item.id)}">Hủy link</button>`
          : "";

        return `
          <tr>
            <td><strong>${escapeHtml(item.title || "Phần thưởng")}</strong></td>
            <td><code>${escapeHtml(item.url_domain || "—")}</code></td>
            <td>${statusBadge}</td>
            <td>${orderInfo}</td>
            <td>${formatDate(item.created_at)}</td>
            <td>${voidBtn}</td>
          </tr>
        `;
      })
      .join("");

    tbody.querySelectorAll(".btn-void-blindbox").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const itemId = btn.getAttribute("data-item-id");
        if (confirm("Bạn có chắc chắn muốn hủy link túi mù này? Link sẽ không thể trúng thưởng được nữa.")) {
          try {
            await fetchAdminApi(`/api/v1/admin/products/${encodeURIComponent(productId)}/blindbox/void`, {
              method: "POST",
              body: JSON.stringify({ itemId, reason: "Hủy bởi quản trị viên" }),
            });
            showToast("Đã hủy link túi mù thành công.", "success");
            await loadBlindboxInventory(productId);
            loadProducts(currentPage);
          } catch (err) {
            showToast(err.message, "error");
          }
        }
      });
    });
  } catch (err) {
    const isCryptoError = err?.message?.includes("KEY_ENCRYPTION_KEY") || err?.code === "KEY_ENCRYPTION_KEY_MISSING";
    if (isCryptoError) {
      renderModalCryptoAlert("blindbox-modal-crypto-alert", { code: "KEY_ENCRYPTION_KEY_MISSING", message: err.message }, () => loadBlindboxInventory(productId));
      setPillUnavailable("blindbox-stat-available", "—", true);
      setPillUnavailable("blindbox-stat-reserved", "—", true);
      setPillUnavailable("blindbox-stat-delivered", "—", true);
      setPillUnavailable("blindbox-stat-void", "—", true);
      setPillUnavailable("blindbox-stat-total", "—", true);
      if (txtArea) txtArea.disabled = true;
      if (previewBtn) previewBtn.disabled = true;
      if (importBtn) importBtn.disabled = true;
      if (tbody) tbody.innerHTML = '<tr><td colspan="6" class="table-empty-cell text-muted">Dịch vụ kho số tạm thời không khả dụng do chưa cấu hình khóa mã hóa.</td></tr>';
    } else {
      if (tbody) tbody.innerHTML = `<tr><td colspan="6" class="table-error-cell">Lỗi: ${escapeHtml(err.message)}</td></tr>`;
      showToast(err.message, "error");
    }
  }
}

async function previewBlindbox() {
  if (!currentBlindboxProductId) return;
  const rawText = document.getElementById("blindbox-import-textarea")?.value || "";
  const allowDuplicates = Boolean(document.getElementById("blindbox-allow-duplicates")?.checked);
  if (!rawText.trim()) {
    showToast("Vui lòng dán danh sách URL trước khi xem trước.", "warning");
    return;
  }
  const previewBox = document.getElementById("blindbox-preview-result");
  const importBtn = document.getElementById("btn-blindbox-import");
  const msgEl = document.getElementById("blindbox-import-msg");

  if (msgEl) msgEl.textContent = "Đang kiểm tra HTTPS URLs...";

  try {
    const res = await fetchAdminApi(`/api/v1/admin/products/${encodeURIComponent(currentBlindboxProductId)}/blindbox/preview`, {
      method: "POST",
      body: JSON.stringify({ rawText, allowDuplicates }),
    });
    const d = res?.data || {};
    blindboxPreviewData = d;

    if (previewBox) {
      previewBox.classList.remove("is-hidden");
      previewBox.removeAttribute("hidden");
      previewBox.innerHTML = `
        <div class="preview-title-blindbox">Kết quả kiểm tra link túi mù:</div>
        <div class="preview-grid">
          <div>Tổng số dòng: <strong>${d.totalLines || 0}</strong></div>
          <div>URL hợp lệ: <strong class="preview-val-success">${d.validLines || 0}</strong></div>
          <div>Trùng trong tệp: <strong class="preview-val-warning">${d.batchDuplicates || 0}</strong></div>
          <div>Đã có trong kho: <strong class="preview-val-danger">${d.existingInDb || 0}</strong></div>
          <div>Dòng lỗi / Không phải HTTPS: <strong class="preview-val-danger">${d.invalidLines || 0}</strong></div>
          <div>Sẽ thêm mới: <strong class="preview-val-purple">${d.toAdd || 0}</strong></div>
        </div>
      `;
    }

    if (importBtn) {
      importBtn.disabled = (d.toAdd || 0) <= 0;
    }
    if (msgEl) msgEl.textContent = d.toAdd > 0 ? "Sẵn sàng nhập kho." : "Không có link mới hợp lệ để nhập.";
  } catch (err) {
    if (msgEl) msgEl.textContent = "";
    showToast(err.message, "error");
  }
}

async function importBlindbox() {
  if (!currentBlindboxProductId) return;
  const rawText = document.getElementById("blindbox-import-textarea")?.value || "";
  const allowDuplicates = Boolean(document.getElementById("blindbox-allow-duplicates")?.checked);
  if (!rawText.trim()) return;

  const importBtn = document.getElementById("btn-blindbox-import");
  const msgEl = document.getElementById("blindbox-import-msg");
  if (importBtn) importBtn.disabled = true;
  if (msgEl) msgEl.textContent = "Đang mã hóa và nhập kho D1...";

  try {
    const idempotencyKey = `bb_import_${currentBlindboxProductId}_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
    const res = await fetchAdminApi(`/api/v1/admin/products/${encodeURIComponent(currentBlindboxProductId)}/blindbox/import`, {
      method: "POST",
      body: JSON.stringify({ rawText, allowDuplicates, idempotencyKey }),
    });
    const d = res?.data || {};

    showToast(`Đã thêm thành công ${d.addedCount || 0} link túi mù vào kho!`, "success");
    document.getElementById("blindbox-import-textarea").value = "";
    const previewBox = document.getElementById("blindbox-preview-result");
    if (previewBox) {
      previewBox.innerHTML = `
        <div class="preview-title-key text-success">Nhập kho thành công:</div>
        <div>Đã thêm: <strong>${d.addedCount || 0}</strong> link | Đã bỏ qua: <strong>${d.skippedDuplicates || 0}</strong> link trùng | Tồn kho khả dụng mới: <strong>${d.newAvailableStock || 0}</strong></div>
      `;
    }
    if (msgEl) msgEl.textContent = "Hoàn tất.";
    await loadBlindboxInventory(currentBlindboxProductId);
    loadProducts(currentPage);
  } catch (err) {
    if (msgEl) msgEl.textContent = "";
    if (importBtn) importBtn.disabled = false;
    showToast(err.message, "error");
  }
}

async function loadCategoriesForSelect() {
  try {
    const res = await fetchAdminApi("/api/v1/admin/categories");
    const select = document.getElementById("product-category-select");
    if (select) {
      const cats = Array.isArray(res?.data) ? res.data : (res?.data?.categories || res?.data?.items || []);
      select.innerHTML =
        `<option value="">-- Chọn danh mục --</option>` +
        cats
          .filter((c) => c.status === "active")
          .map((c) => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.name)}</option>`)
          .join("");
    }
  } catch (err) {
    showToast(`Không thể tải danh mục sản phẩm: ${err.message}`, "error");
  }
}

document.addEventListener("DOMContentLoaded", async () => {
  const authed = await initAdminApp();
  if (!authed) return;

  initAssetPickers();
  loadCategoriesForSelect();
  loadProducts(1);

  const prevBtn = document.getElementById("btn-prev-products");
  const nextBtn = document.getElementById("btn-next-products");
  if (prevBtn) {
    prevBtn.addEventListener("click", () => {
      if (currentPage > 1) loadProducts(currentPage - 1);
    });
  }
  if (nextBtn) {
    nextBtn.addEventListener("click", () => {
      if (currentPage < totalProductPages) loadProducts(currentPage + 1);
    });
  }

  const searchInput = document.getElementById("product-search-input");
  if (searchInput) {
    let timeout;
    searchInput.addEventListener("input", (e) => {
      clearTimeout(timeout);
      timeout = setTimeout(() => {
        currentSearch = e.target.value.trim();
        loadProducts(1);
      }, 350);
    });
  }

  const deliveryModeSelect = document.getElementById("prod-delivery-mode");
  if (deliveryModeSelect) {
    deliveryModeSelect.addEventListener("change", (e) => {
      const prodId = document.getElementById("prod-id")?.value.trim();
      const prodName = document.getElementById("prod-name")?.value.trim();
      syncDeliveryModeUI(e.target.value, Boolean(prodId), { id: prodId, name: prodName });
    });
  }

  const btnCreate = document.getElementById("btn-open-create-product");
  if (btnCreate) {
    btnCreate.addEventListener("click", () => {
      document.getElementById("form-create-product").reset();
      document.getElementById("prod-id").value = "";
      document.getElementById("create-product-title").textContent = "Thêm Sản Phẩm Mới";
      updateAssetPreview("prod-thumb-preview", "");
      syncDeliveryModeUI("static", false, null);
      openModal("modal-create-product");
    });
  }

  // Wire Reward Pools & Blind Box UI
  const btnOpenPools = document.getElementById("btn-open-pools-modal");
  if (btnOpenPools) btnOpenPools.onclick = openRewardPoolsModal;

  const btnQuickPools = document.getElementById("btn-quick-manage-pools");
  if (btnQuickPools) btnQuickPools.onclick = openRewardPoolsModal;

  const btnOpenUnboxHist = document.getElementById("btn-open-unbox-history");
  if (btnOpenUnboxHist) btnOpenUnboxHist.onclick = openUnboxHistoryModal;

  const prodIsUnlimited = document.getElementById("prod-is-unlimited");
  if (prodIsUnlimited) prodIsUnlimited.onchange = syncUnlimitedUI;

  const prodTypeSelect = document.getElementById("prod-type");
  if (prodTypeSelect) prodTypeSelect.onchange = syncProductTypeUI;

  const prodRewardPoolSelect = document.getElementById("prod-reward-pool-id");
  if (prodRewardPoolSelect) {
    prodRewardPoolSelect.onchange = () => syncPoolPreviewInForm(prodRewardPoolSelect.value);
  }

  // Pool form controls
  const btnCreatePool = document.getElementById("btn-create-pool");
  if (btnCreatePool) {
    btnCreatePool.onclick = () => {
      document.getElementById("form-pool-card")?.classList.remove("is-hidden");
      document.getElementById("form-pool-heading").textContent = "Tạo Nhóm Phần Thưởng Mới";
      document.getElementById("pool-edit-id").value = "";
      document.getElementById("pool-input-name").value = "";
      document.getElementById("pool-input-desc").value = "";
      document.getElementById("pool-input-status").value = "active";
    };
  }

  const btnCancelPoolForm = document.getElementById("btn-cancel-pool-form");
  if (btnCancelPoolForm) {
    btnCancelPoolForm.onclick = () => {
      document.getElementById("form-pool-card")?.classList.add("is-hidden");
    };
  }

  const btnSavePool = document.getElementById("btn-save-pool");
  if (btnSavePool) {
    btnSavePool.onclick = async () => {
      const id = document.getElementById("pool-edit-id").value.trim();
      const name = document.getElementById("pool-input-name").value.trim();
      const description = document.getElementById("pool-input-desc").value.trim();
      const status = document.getElementById("pool-input-status").value;

      if (!name) {
        showToast("Tên nhóm phần thưởng không được để trống.", "error");
        return;
      }

      try {
        const method = id ? "PUT" : "POST";
        const endpoint = id ? `/api/v1/admin/reward-pools/${encodeURIComponent(id)}` : "/api/v1/admin/reward-pools";
        await fetchAdminApi(endpoint, {
          method,
          body: JSON.stringify({ name, description, status }),
        });
        showToast(id ? "Đã cập nhật nhóm." : "Đã tạo nhóm phần thưởng mới.", "success");
        document.getElementById("form-pool-card")?.classList.add("is-hidden");
        await loadRewardPoolsTable();
        await loadRewardPoolsDropdown();
      } catch (err) {
        showToast(err.message, "error");
      }
    };
  }

  // Pool items controls
  const btnAddPoolItem = document.getElementById("btn-add-pool-item");
  if (btnAddPoolItem) {
    btnAddPoolItem.onclick = () => {
      document.getElementById("form-pool-item-card")?.classList.remove("is-hidden");
      document.getElementById("form-batch-items-card")?.classList.add("is-hidden");
      document.getElementById("item-edit-id").value = "";
      document.getElementById("item-input-title").value = "";
      document.getElementById("item-input-weight").value = "10";
      document.getElementById("item-input-stock").value = "5";
      document.getElementById("item-input-unlimited").checked = false;
      document.getElementById("item-input-content").value = "";
      document.getElementById("item-input-status").value = "active";
    };
  }

  const btnBatchPoolItems = document.getElementById("btn-batch-pool-items");
  if (btnBatchPoolItems) {
    btnBatchPoolItems.onclick = () => {
      document.getElementById("form-batch-items-card")?.classList.remove("is-hidden");
      document.getElementById("form-pool-item-card")?.classList.add("is-hidden");
      document.getElementById("batch-items-textarea").value = "";
    };
  }

  const btnCancelItemForm = document.getElementById("btn-cancel-item-form");
  if (btnCancelItemForm) {
    btnCancelItemForm.onclick = () => {
      document.getElementById("form-pool-item-card")?.classList.add("is-hidden");
    };
  }

  const btnCancelBatch = document.getElementById("btn-cancel-batch");
  if (btnCancelBatch) {
    btnCancelBatch.onclick = () => {
      document.getElementById("form-batch-items-card")?.classList.add("is-hidden");
    };
  }

  const btnSaveItem = document.getElementById("btn-save-item");
  if (btnSaveItem) {
    btnSaveItem.onclick = async () => {
      if (!currentPoolIdForItems) return;
      const title = document.getElementById("item-input-title").value.trim();
      const rewardType = document.getElementById("item-input-type").value;
      const weight = parseInt(document.getElementById("item-input-weight").value, 10) || 1;
      const isUnlimited = document.getElementById("item-input-unlimited").checked;
      const stockQuantity = isUnlimited ? 0 : (parseInt(document.getElementById("item-input-stock").value, 10) || 0);
      const content = document.getElementById("item-input-content").value.trim();
      const status = document.getElementById("item-input-status").value;

      if (!title) {
        showToast("Tiêu đề phần thưởng không được để trống.", "error");
        return;
      }

      try {
        await fetchAdminApi(`/api/v1/admin/reward-pools/${encodeURIComponent(currentPoolIdForItems)}/items`, {
          method: "POST",
          body: JSON.stringify({
            title,
            rewardType,
            weight,
            isUnlimited,
            stockQuantity,
            content,
            status,
          }),
        });
        showToast("Đã thêm phần thưởng vào nhóm.", "success");
        document.getElementById("form-pool-item-card")?.classList.add("is-hidden");
        await loadPoolItemsTable(currentPoolIdForItems);
        await loadRewardPoolsTable();
      } catch (err) {
        showToast(err.message, "error");
      }
    };
  }

  const btnSubmitBatch = document.getElementById("btn-submit-batch");
  if (btnSubmitBatch) {
    btnSubmitBatch.onclick = async () => {
      if (!currentPoolIdForItems) return;
      const rawText = document.getElementById("batch-items-textarea").value.trim();
      const defaultWeight = parseInt(document.getElementById("batch-default-weight").value, 10) || 10;
      const isUnlimited = document.getElementById("batch-is-unlimited").checked;

      if (!rawText) {
        showToast("Vui lòng dán danh sách phần thưởng.", "error");
        return;
      }

      try {
        const res = await fetchAdminApi(`/api/v1/admin/reward-pools/${encodeURIComponent(currentPoolIdForItems)}/items/batch`, {
          method: "POST",
          body: JSON.stringify({
            lines: rawText,
            defaultWeight,
            isUnlimited,
          }),
        });
        showToast(res.message || "Nhập hàng loạt thành công.", "success");
        document.getElementById("form-batch-items-card")?.classList.add("is-hidden");
        await loadPoolItemsTable(currentPoolIdForItems);
        await loadRewardPoolsTable();
      } catch (err) {
        showToast(err.message, "error");
      }
    };
  }

  // Key manager modal controls
  const btnKeyPreview = document.getElementById("btn-key-preview");
  if (btnKeyPreview) btnKeyPreview.addEventListener("click", previewKeys);

  const btnKeyImport = document.getElementById("btn-key-import");
  if (btnKeyImport) btnKeyImport.addEventListener("click", importKeys);

  const keyFilterSelect = document.getElementById("key-status-filter");
  if (keyFilterSelect) {
    keyFilterSelect.addEventListener("change", (e) => {
      currentKeyStatusFilter = e.target.value;
      if (currentKeyProductId) loadKeyInventory(currentKeyProductId);
    });
  }

  // Blindbox manager modal controls
  const btnBlindboxPreview = document.getElementById("btn-blindbox-preview");
  if (btnBlindboxPreview) btnBlindboxPreview.addEventListener("click", previewBlindbox);

  const btnBlindboxImport = document.getElementById("btn-blindbox-import");
  if (btnBlindboxImport) btnBlindboxImport.addEventListener("click", importBlindbox);

  const blindboxFilterSelect = document.getElementById("blindbox-status-filter");
  if (blindboxFilterSelect) {
    blindboxFilterSelect.addEventListener("change", (e) => {
      currentBlindboxStatusFilter = e.target.value;
      if (currentBlindboxProductId) loadBlindboxInventory(currentBlindboxProductId);
    });
  }

  const formCreate = document.getElementById("form-create-product");
  if (formCreate) {
    formCreate.addEventListener("submit", async (e) => {
      e.preventDefault();
      const formData = new FormData(formCreate);
      const prodId = document.getElementById("prod-id").value.trim();
      const stockVal = parseInt(String(formData.get("inventoryQuantity") ?? "0"), 10);
      const catVal = (formData.get("categoryId") || "").toString().trim() || null;
      const rawOrig = (formData.get("originalPrice") || "").toString().trim();
      const origVal = rawOrig !== "" ? parseInt(rawOrig, 10) : null;
      const priceVal = parseInt(String(formData.get("price") ?? "0"), 10);
      const shortDescVal = (formData.get("shortDescription") || "").toString().trim();
      const deliveryVal = (formData.get("deliveryContent") || "").toString().trim();
      const deliveryModeVal = (formData.get("deliveryMode") || "static").toString().trim();
      const thumbVal = (formData.get("thumbnailUrl") || "").toString().trim();
      const skuRaw = (formData.get("sku") || "").toString().trim();

      const isUnlimitedFlag = document.getElementById("prod-is-unlimited")?.checked ? 1 : 0;
      const productTypeVal = (formData.get("productType") || "digital").toString().trim();
      const rewardPoolIdVal = (document.getElementById("prod-reward-pool-id")?.value || "").trim() || null;

      const payload = {
        name: (formData.get("name") || "").toString().trim(),
        sku: skuRaw || undefined,
        categoryId: catVal,
        category_id: catVal,
        price: priceVal,
        original_price: origVal,
        originalPrice: origVal,
        salePrice: null,
        inventoryQuantity: stockVal,
        inventory_quantity: stockVal,
        stock_quantity: stockVal,
        is_unlimited: isUnlimitedFlag,
        isUnlimited: isUnlimitedFlag,
        product_type: productTypeVal,
        productType: productTypeVal,
        reward_pool_id: rewardPoolIdVal,
        rewardPoolId: rewardPoolIdVal,
        status: (formData.get("status") || "active").toString(),
        shortDescription: shortDescVal,
        short_description: shortDescVal,
        deliveryMode: productTypeVal === "blind_box" ? "blindbox_pool" : deliveryModeVal,
        delivery_mode: productTypeVal === "blind_box" ? "blindbox_pool" : deliveryModeVal,
        deliveryContent: deliveryVal,
        delivery_content: deliveryVal,
        thumbnailUrl: thumbVal,
        thumbnail_url: thumbVal,
        channel: (formData.get("channel") || "retail").toString(),
        min_order_qty: parseInt(formData.get("min_order_qty") || "1", 10) || 1,
        max_order_qty: formData.get("max_order_qty") ? parseInt(formData.get("max_order_qty"), 10) : null,
        qty_step: parseInt(formData.get("qty_step") || "1", 10) || 1,
        wholesale_price: formData.get("wholesale_price") ? parseInt(formData.get("wholesale_price"), 10) : null,
      };

      // The stock field is intentionally disabled for automatic pools.
      // Do not serialize its fallback value (0) on edit, or it would overwrite
      // the stock count synchronized from the key/blindbox inventory.
      if (deliveryModeVal === "key_pool" || deliveryModeVal === "blindbox_pool") {
        delete payload.inventoryQuantity;
        delete payload.inventory_quantity;
        delete payload.stock_quantity;
      }

      const submitBtn = document.getElementById("btn-submit-product");
      if (submitBtn) submitBtn.disabled = true;

      try {
        const method = prodId ? "PUT" : "POST";
        const endpoint = prodId
          ? `/api/v1/admin/products/${encodeURIComponent(prodId)}`
          : "/api/v1/admin/products";
        await fetchAdminApi(endpoint, {
          method,
          body: JSON.stringify(payload),
        });
        showToast(
          prodId ? "Đã cập nhật sản phẩm thành công." : "Đã thêm sản phẩm mới vào danh mục.",
          "success"
        );
        closeModal("modal-create-product");
        loadProducts(prodId ? currentPage : 1);
      } catch (err) {
        showToast(err.message, "error");
      } finally {
        if (submitBtn) submitBtn.disabled = false;
      }
    });
  }

  const formStock = document.getElementById("form-adjust-stock");
  if (formStock) {
    formStock.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!selectedProductId) return;
      const delta = parseInt(document.getElementById("stock-delta-input").value, 10);
      const reason = document.getElementById("stock-reason-input").value.trim();
      try {
        await fetchAdminApi(`/api/v1/admin/products/${encodeURIComponent(selectedProductId)}/inventory`, {
          method: "POST",
          body: JSON.stringify({ delta, reason }),
        });
        showToast("Đã cập nhật số lượng tồn kho.", "success");
        closeModal("modal-adjust-stock");
        loadProducts(currentPage);
      } catch (err) {
        showToast(err.message, "error");
      }
    });
  }
});

// ==========================================
// UNLIMITED & PRODUCT TYPE SYNC UI
// ==========================================
function syncUnlimitedUI() {
  const isUnlimited = document.getElementById("prod-is-unlimited")?.checked;
  const stockInput = document.getElementById("prod-stock");
  const badgeEl = document.getElementById("stock-mode-badge");
  const hintEl = document.getElementById("prod-stock-hint");

  if (isUnlimited) {
    if (stockInput) {
      stockInput.disabled = true;
      stockInput.value = "0";
    }
    if (badgeEl) {
      badgeEl.innerHTML = '<strong class="text-cyan">Vô hạn (Không trừ tồn kho)</strong>';
    }
    if (hintEl) {
      hintEl.classList.remove("is-hidden");
      hintEl.textContent = "Sản phẩm không giới hạn số lượng bán. Hệ thống không trừ tồn kho.";
    }
  } else {
    if (stockInput) stockInput.disabled = false;
    if (badgeEl) {
      badgeEl.textContent = "Tồn kho thông thường (Hữu hạn)";
    }
    if (hintEl) hintEl.classList.add("is-hidden");
  }
}

function syncProductTypeUI() {
  const type = document.getElementById("prod-type")?.value || "digital";
  const blindboxPoolGroup = document.getElementById("group-blindbox-reward-pool");
  const staticGroup = document.getElementById("group-static-delivery");
  const keyGroup = document.getElementById("group-key-pool-info");
  const legacyBbGroup = document.getElementById("group-blindbox-pool-info");
  const deliveryModeSelect = document.getElementById("prod-delivery-mode");

  if (type === "blind_box") {
    blindboxPoolGroup?.classList.remove("is-hidden");
    staticGroup?.classList.add("is-hidden");
    keyGroup?.classList.add("is-hidden");
    legacyBbGroup?.classList.add("is-hidden");
    if (deliveryModeSelect) {
      deliveryModeSelect.value = "blindbox_pool";
      deliveryModeSelect.disabled = true;
    }
    loadRewardPoolsDropdown();
  } else {
    blindboxPoolGroup?.classList.add("is-hidden");
    if (deliveryModeSelect) {
      deliveryModeSelect.disabled = false;
    }
    syncDeliveryModeUI(deliveryModeSelect?.value || "static", false, null);
  }
}

let cachedRewardPools = [];

async function loadRewardPoolsDropdown() {
  const select = document.getElementById("prod-reward-pool-id");
  if (!select) return;
  try {
    const res = await fetchAdminApi("/api/v1/admin/reward-pools?status=all&limit=100");
    cachedRewardPools = res?.data?.items || res?.data || [];
    const currentVal = select.value;
    select.innerHTML = '<option value="">-- Chọn Nhóm Phần Thưởng cho Túi Mù này --</option>' +
      cachedRewardPools.map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)} (${p.available_items || 0} vật phẩm khả dụng - Tổng trọng số: ${p.total_weight || 0})</option>`).join("");
    if (currentVal) select.value = currentVal;
  } catch {}
}

async function syncPoolPreviewInForm(poolId) {
  const previewPanel = document.getElementById("selected-pool-preview");
  const warningMsg = document.getElementById("pool-warning-msg");
  if (!poolId) {
    if (previewPanel) previewPanel.classList.add("is-hidden");
    if (warningMsg) warningMsg.classList.add("is-hidden");
    return;
  }

  try {
    const res = await fetchAdminApi(`/api/v1/admin/reward-pools/${encodeURIComponent(poolId)}`);
    const pool = res.data;
    if (!pool) return;

    if (previewPanel) previewPanel.classList.remove("is-hidden");
    document.getElementById("pool-preview-items").textContent = pool.total_items || (pool.items ? pool.items.length : 0);
    document.getElementById("pool-preview-avail").textContent = pool.available_items || 0;
    document.getElementById("pool-preview-weight").textContent = pool.total_weight || 0;

    const listEl = document.getElementById("pool-preview-items-list");
    if (listEl && Array.isArray(pool.items)) {
      listEl.innerHTML = pool.items.map((it) => `
        <div class="pool-preview-item-row">
          <span>${escapeHtml(it.title)} (${escapeHtml(it.reward_type || "")})</span>
          <span>Trọng số: ${Number(it.weight || 0)} · ${it.is_unlimited ? 'Vô hạn' : 'Kho: ' + Number(it.stock_quantity || 0)}</span>
        </div>
      `).join("");
    }

    if (warningMsg) {
      if (pool.available_items === 0 || pool.total_weight === 0) {
        warningMsg.classList.remove("is-hidden");
      } else {
        warningMsg.classList.add("is-hidden");
      }
    }
  } catch {}
}

// ==========================================
// REWARD POOLS MODAL MANAGEMENT LOGIC
// ==========================================
let currentPoolIdForItems = null;

async function openRewardPoolsModal() {
  openModal("modal-reward-pools");
  await loadRewardPoolsTable();
}

async function loadRewardPoolsTable() {
  const tbody = document.getElementById("rpools-tbody");
  if (!tbody) return;
  try {
    tbody.innerHTML = '<tr><td colspan="5" class="table-empty-cell">Đang tải danh sách nhóm phần thưởng...</td></tr>';
    const res = await fetchAdminApi("/api/v1/admin/reward-pools?limit=50");
    const pools = res?.data?.items || res?.data || [];

    if (pools.length === 0) {
      tbody.innerHTML = '<tr><td colspan="5" class="table-empty-cell">Chưa có nhóm phần thưởng nào. Nhấn "+ Tạo Nhóm Mới" để bắt đầu.</td></tr>';
      return;
    }

    tbody.innerHTML = pools.map((p) => `
      <tr>
        <td>
          <strong>${escapeHtml(p.name)}</strong>
          ${p.description ? `<div class="cell-sub">${escapeHtml(p.description)}</div>` : ''}
        </td>
        <td>
          <span class="badge badge-secondary">${p.total_items || 0} vật phẩm</span>
          (${p.available_items || 0} khả dụng)
        </td>
        <td><strong>${p.total_weight || 0}</strong></td>
        <td>
          <span class="badge ${p.status === 'active' ? 'badge-success' : 'badge-secondary'}">${p.status === 'active' ? 'Hoạt động' : 'Tạm tắt'}</span>
        </td>
        <td>
          <div class="cell-actions">
            <button type="button" class="btn btn-secondary btn-sm btn-select-pool btn-pool-reward" data-id="${escapeHtml(p.id)}" data-name="${escapeHtml(p.name)}">Quản lý vật phẩm</button>
            <button type="button" class="btn btn-secondary btn-sm btn-edit-pool" data-id="${escapeHtml(p.id)}" data-name="${escapeHtml(p.name)}" data-desc="${escapeHtml(p.description || '')}" data-status="${escapeHtml(p.status)}">Sửa</button>
            <button type="button" class="btn btn-secondary btn-sm btn-delete-pool" data-id="${escapeHtml(p.id)}" data-name="${escapeHtml(p.name)}">Xóa</button>
          </div>
        </td>
      </tr>
    `).join("");

    tbody.querySelectorAll(".btn-select-pool").forEach((btn) => {
      btn.onclick = () => selectPoolForItems(btn.dataset.id, btn.dataset.name);
    });

    tbody.querySelectorAll(".btn-edit-pool").forEach((btn) => {
      btn.onclick = () => {
        document.getElementById("form-pool-card")?.classList.remove("is-hidden");
        document.getElementById("form-pool-heading").textContent = "Chỉnh sửa Nhóm Phần Thưởng";
        document.getElementById("pool-edit-id").value = btn.dataset.id;
        document.getElementById("pool-input-name").value = btn.dataset.name;
        document.getElementById("pool-input-desc").value = btn.dataset.desc;
        document.getElementById("pool-input-status").value = btn.dataset.status;
      };
    });

    tbody.querySelectorAll(".btn-delete-pool").forEach((btn) => {
      btn.onclick = async () => {
        if (!confirm(`Bạn có chắc chắn muốn xóa nhóm "${btn.dataset.name}" không?`)) return;
        try {
          await fetchAdminApi(`/api/v1/admin/reward-pools/${encodeURIComponent(btn.dataset.id)}`, { method: "DELETE" });
          showToast("Đã xóa nhóm phần thưởng thành công.", "success");
          await loadRewardPoolsTable();
          await loadRewardPoolsDropdown();
        } catch (err) {
          showToast(err.message, "error");
        }
      };
    });
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="5" class="table-error-cell">Lỗi: ${escapeHtml(err.message)}</td></tr>`;
  }
}

async function selectPoolForItems(poolId, poolName) {
  currentPoolIdForItems = poolId;
  const section = document.getElementById("pool-items-section");
  if (section) section.classList.remove("is-hidden");
  document.getElementById("selected-pool-name-label").textContent = poolName;
  await loadPoolItemsTable(poolId);
}

async function loadPoolItemsTable(poolId) {
  const tbody = document.getElementById("pool-items-tbody");
  if (!tbody) return;
  try {
    tbody.innerHTML = '<tr><td colspan="8" class="table-empty-cell">Đang tải danh sách phần thưởng...</td></tr>';
    const res = await fetchAdminApi(`/api/v1/admin/reward-pools/${encodeURIComponent(poolId)}/items`);
    const items = res?.data || [];

    if (items.length === 0) {
      tbody.innerHTML = '<tr><td colspan="8" class="table-empty-cell">Chưa có phần thưởng nào trong nhóm này. Nhấn "+ Thêm phần thưởng" để tạo.</td></tr>';
      return;
    }

    const totalWeight = items.filter(it => it.status === "active").reduce((acc, it) => acc + (it.weight || 1), 0);

    tbody.innerHTML = items.map((it) => {
      const percentage = totalWeight > 0 ? ((it.weight / totalWeight) * 100).toFixed(1) + "%" : "0%";
      const stockText = it.is_unlimited ? '<span class="badge badge-info">Vô hạn</span>' : `${it.stock_quantity}`;
      return `
        <tr>
          <td>
            <strong>${escapeHtml(it.title)}</strong>
            ${it.content ? `<div class="cell-sub cell-ellipsis-200">${escapeHtml(it.content)}</div>` : ''}
          </td>
          <td><span class="badge badge-secondary">${escapeHtml(it.reward_type)}</span></td>
          <td><strong>${it.weight}</strong></td>
          <td><span class="text-purple-weight">${percentage}</span></td>
          <td>${stockText}</td>
          <td>${it.distributed_count || 0}</td>
          <td>
            <span class="badge ${it.status === 'active' ? 'badge-success' : 'badge-secondary'}">${it.status === 'active' ? 'Hoạt động' : 'Tắt'}</span>
          </td>
          <td>
            <div class="cell-actions">
              <button type="button" class="btn btn-secondary btn-sm btn-delete-pool-item" data-id="${escapeHtml(it.id)}" data-title="${escapeHtml(it.title)}">Xóa</button>
            </div>
          </td>
        </tr>
      `;
    }).join("");

    tbody.querySelectorAll(".btn-delete-pool-item").forEach((btn) => {
      btn.onclick = async () => {
        if (!confirm(`Xóa phần thưởng "${btn.dataset.title}"?`)) return;
        try {
          await fetchAdminApi(`/api/v1/admin/reward-pools/${encodeURIComponent(poolId)}/items/${encodeURIComponent(btn.dataset.id)}`, { method: "DELETE" });
          showToast("Đã xóa phần thưởng.", "success");
          await loadPoolItemsTable(poolId);
          await loadRewardPoolsTable();
        } catch (err) {
          showToast(err.message, "error");
        }
      };
    });
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="8" class="table-error-cell">Lỗi: ${escapeHtml(err.message)}</td></tr>`;
  }
}

// ==========================================
// UNBOX HISTORY LOGS MODAL
// ==========================================
async function openUnboxHistoryModal() {
  openModal("modal-unbox-history");
  const tbody = document.getElementById("unbox-history-tbody");
  if (!tbody) return;
  try {
    tbody.innerHTML = '<tr><td colspan="6" class="table-empty-cell">Đang tải lịch sử mở quà...</td></tr>';
    const res = await fetchAdminApi("/api/v1/admin/blindbox/history?limit=50");
    const list = res?.data?.items || res?.data || [];
    if (list.length === 0) {
      tbody.innerHTML = '<tr><td colspan="6" class="table-empty-cell">Chưa có giao dịch mở quà túi mù nào.</td></tr>';
      return;
    }
    tbody.innerHTML = list.map((ub) => `
      <tr>
        <td><strong>${escapeHtml(ub.order_code || ub.order_id)}</strong></td>
        <td>${escapeHtml(ub.product_name || 'Túi Mù')}</td>
        <td>
          <strong class="text-purple">${escapeHtml(ub.reward_title_snapshot)}</strong>
        </td>
        <td><span class="badge badge-secondary">${escapeHtml(ub.reward_type_snapshot)}</span></td>
        <td>${ub.weight_snapshot}</td>
        <td>${formatDate(ub.awarded_at)}</td>
      </tr>
    `).join("");
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="6" class="table-error-cell">Lỗi: ${escapeHtml(err.message)}</td></tr>`;
  }
}


let currentTierProductId = null;
let currentTiersList = [];

function renderPricingTiersTable() {
  const tbody = document.getElementById("pricing-tiers-tbody");
  if (!tbody) return;

  if (currentTiersList.length === 0) {
    tbody.innerHTML = '<tr><td colspan="5" class="table-empty-cell">Chưa cấu hình bậc giá số lượng nào. Đơn giá sỉ cơ bản sẽ được áp dụng cho mọi số lượng.</td></tr>';
    return;
  }

  tbody.innerHTML = currentTiersList.map((t, idx) => `
    <tr>
      <td><strong>${Number(t.min_quantity).toLocaleString("vi-VN")}</strong></td>
      <td>${t.max_quantity ? Number(t.max_quantity).toLocaleString("vi-VN") : '<em>Không giới hạn (∞)</em>'}</td>
      <td><strong class="text-price-success">${formatCurrency(t.unit_price)}</strong></td>
      <td>
        <span class="badge ${t.status === 'active' ? 'badge-success' : 'badge-secondary'}">${t.status === 'active' ? 'Áp dụng' : 'Tạm dừng'}</span>
      </td>
      <td>
        <button type="button" class="btn btn-sm btn-danger btn-remove-tier" data-idx="${idx}">Xóa</button>
      </td>
    </tr>
  `).join("");

  document.querySelectorAll(".btn-remove-tier").forEach((btn) => {
    btn.addEventListener("click", () => {
      const idx = parseInt(btn.dataset.idx, 10);
      currentTiersList.splice(idx, 1);
      renderPricingTiersTable();
    });
  });
}

async function openPricingTiersModal(productId, productName, productSku) {
  currentTierProductId = productId;
  currentTiersList = [];
  const heading = document.getElementById("tier-product-heading");
  if (heading) heading.textContent = `Sản phẩm: ${productName} (${productSku || productId})`;

  const tbody = document.getElementById("pricing-tiers-tbody");
  if (tbody) tbody.innerHTML = '<tr><td colspan="5" class="table-empty-cell">Đang tải bậc giá...</td></tr>';

  openModal("modal-pricing-tiers");

  try {
    const res = await fetchAdminApi(`/api/v1/admin/products/${encodeURIComponent(productId)}/pricing-tiers`);
    currentTiersList = Array.isArray(res?.data) ? res.data : [];
    renderPricingTiersTable();
  } catch (err) {
    showToast(err.message || "Không thể tải bậc giá sỉ", "error");
  }
}

// Add event listener for tier modal
document.addEventListener("DOMContentLoaded", () => {
  const btnAddTier = document.getElementById("btn-add-tier-row");
  if (btnAddTier) {
    btnAddTier.addEventListener("click", () => {
      const minInput = document.getElementById("tier-min-qty");
      const maxInput = document.getElementById("tier-max-qty");
      const priceInput = document.getElementById("tier-unit-price");

      const minQty = parseInt(minInput?.value || "0", 10);
      const maxQtyRaw = maxInput?.value ? parseInt(maxInput.value, 10) : null;
      const unitPrice = parseInt(priceInput?.value || "0", 10);

      if (!minQty || minQty < 1) {
        showToast("Số lượng tối thiểu phải từ 1 trở lên.", "warning");
        return;
      }
      if (maxQtyRaw !== null && maxQtyRaw < minQty) {
        showToast("Số lượng tối đa phải lớn hơn hoặc bằng số lượng tối thiểu.", "warning");
        return;
      }
      if (unitPrice < 0 || isNaN(unitPrice)) {
        showToast("Đơn giá sỉ không hợp lệ.", "warning");
        return;
      }

      currentTiersList.push({
        min_quantity: minQty,
        max_quantity: maxQtyRaw,
        unit_price: unitPrice,
        status: "active",
      });

      // Sort by min_quantity
      currentTiersList.sort((a, b) => a.min_quantity - b.min_quantity);

      if (minInput) minInput.value = "";
      if (maxInput) maxInput.value = "";
      if (priceInput) priceInput.value = "";

      renderPricingTiersTable();
    });
  }

  const btnSaveTiers = document.getElementById("btn-save-pricing-tiers");
  if (btnSaveTiers) {
    btnSaveTiers.addEventListener("click", async () => {
      if (!currentTierProductId) return;
      btnSaveTiers.disabled = true;
      btnSaveTiers.textContent = "Đang lưu...";

      try {
        await fetchAdminApi(`/api/v1/admin/products/${encodeURIComponent(currentTierProductId)}/pricing-tiers`, {
          method: "PUT",
          body: JSON.stringify({ tiers: currentTiersList }),
        });
        showToast("Đã lưu các bậc giá sỉ thành công!", "success");
        closeModal("modal-pricing-tiers");
      } catch (err) {
        showToast(err.message || "Lỗi lưu bậc giá sỉ", "error");
      } finally {
        btnSaveTiers.disabled = false;
        btnSaveTiers.textContent = "Lưu toàn bộ bậc giá";
      }
    });
  }
});
