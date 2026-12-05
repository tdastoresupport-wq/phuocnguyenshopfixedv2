import { initSellerAuthGuard, fetchSellerApi, formatCurrency, showSellerToast, syncSellerCartCount, escapeHtml } from "/seller/assets/js/seller-common.js";

let currentCategory = "";
let currentSearch = "";
let productsCache = [];

document.addEventListener("DOMContentLoaded", async () => {
  const auth = await initSellerAuthGuard();
  if (!auth) return;

  const urlParams = new URLSearchParams(window.location.search);
  currentCategory = urlParams.get("category") || "";

  await loadCategories();
  await loadWholesaleProducts();

  // Search listeners
  const searchInput = document.getElementById("search-input");
  if (searchInput) {
    searchInput.addEventListener("input", (e) => {
      currentSearch = e.target.value.trim().toLowerCase();
      filterAndRenderProducts();
    });
  }
});

async function loadCategories() {
  try {
    const res = await fetchSellerApi("/api/v1/seller/categories");
    const list = res?.data || [];
    const container = document.getElementById("category-chips");
    if (!container) return;

    let chipsHtml = `
      <button type="button" class="seller-btn ${!currentCategory ? 'seller-btn-primary' : 'seller-btn-secondary'} seller-btn-chip" data-slug="">
        Tất cả danh mục
      </button>
    `;

    for (const c of list) {
      const isActive = currentCategory === c.slug;
      chipsHtml += `
        <button type="button" class="seller-btn ${isActive ? 'seller-btn-primary' : 'seller-btn-secondary'} seller-btn-chip" data-slug="${escapeHtml(c.slug)}">
          ${escapeHtml(c.name)} ${c.access_scope === 'seller_only' ? '🔒' : ''}
        </button>
      `;
    }

    container.innerHTML = chipsHtml;
    container.querySelectorAll("button").forEach(btn => {
      btn.addEventListener("click", () => {
        currentCategory = btn.dataset.slug;
        container.querySelectorAll("button").forEach(b => {
          b.className = (b === btn ? "seller-btn seller-btn-primary" : "seller-btn seller-btn-secondary") + " seller-btn-chip";
        });
        loadWholesaleProducts();
      });
    });
  } catch (err) {
    console.error("Lỗi tải danh mục:", err);
  }
}

async function loadWholesaleProducts() {
  const grid = document.getElementById("products-grid");
  if (grid) {
    grid.innerHTML = `<div class="seller-grid-empty">Đang tải kho hàng sỉ...</div>`;
  }

  try {
    const params = new URLSearchParams({ limit: "50" });
    if (currentCategory) params.set("category", currentCategory);

    const res = await fetchSellerApi(`/api/v1/seller/products?${params.toString()}`);
    productsCache = res?.data?.items || [];
    filterAndRenderProducts();
  } catch (err) {
    if (grid) {
      grid.innerHTML = `<div class="seller-grid-error">${escapeHtml(err.message || "Không thể tải sản phẩm")}</div>`;
    }
  }
}

function filterAndRenderProducts() {
  const grid = document.getElementById("products-grid");
  if (!grid) return;

  let filtered = productsCache;
  if (currentSearch) {
    filtered = filtered.filter(p => 
      (p.name && p.name.toLowerCase().includes(currentSearch)) ||
      (p.sku && p.sku.toLowerCase().includes(currentSearch))
    );
  }

  if (filtered.length === 0) {
    grid.innerHTML = `<div class="seller-grid-empty">Không tìm thấy sản phẩm sỉ nào phù hợp.</div>`;
    return;
  }

  grid.innerHTML = filtered.map(p => {
    const rawThumb = p.thumbnail_url || "/assets/images/placeholders/product-placeholder.svg";
    const thumb = /^(\/|https?:\/\/)/i.test(rawThumb) ? escapeHtml(rawThumb) : "/assets/images/placeholders/product-placeholder.svg";
    const minQty = p.min_order_qty || 1;
    const maxQty = p.max_order_qty || null;
    const qtyStep = p.qty_step || 1;
    const stock = Number(p.stock_quantity || 0);
    const isUnlimited = Boolean(p.is_unlimited);
    const outOfStock = !isUnlimited && stock < minQty;

    const tiers = Array.isArray(p.price_tiers) ? p.price_tiers : [];

    let tiersHtml = "";
    if (tiers.length > 0) {
      tiersHtml = `
        <div class="seller-tiers-box">
          <div class="seller-tiers-box-title">Bảng giá sỉ theo số lượng</div>
          ${tiers.map(t => `
            <div class="seller-tier-row" data-min="${t.min_quantity}" data-max="${t.max_quantity || 999999}">
              <span>Từ ${Number(t.min_quantity).toLocaleString("vi-VN")}${t.max_quantity ? ` - ${Number(t.max_quantity).toLocaleString("vi-VN")}` : '+'} SP:</span>
              <strong class="seller-price-accent">${formatCurrency(t.unit_price)}/SP</strong>
            </div>
          `).join("")}
        </div>
      `;
    }

    return `
      <div class="seller-product-card" id="card-${escapeHtml(p.id)}">
        <img src="${thumb}" alt="${escapeHtml(p.name)}" class="seller-product-thumb" loading="lazy">
        <div class="seller-product-body">
          <div class="seller-product-meta">
            <span>SKU: ${escapeHtml(p.sku || "—")}</span>
            <span>${isUnlimited ? 'Kho vô hạn' : `Tồn kho: ${stock.toLocaleString("vi-VN")}`}</span>
          </div>
          <h3 class="seller-product-title">${escapeHtml(p.name)}</h3>

          <div class="seller-product-price-row">
            <span class="seller-product-price-val">${formatCurrency(p.wholesale_price || p.price)}</span>
            ${p.price && p.wholesale_price && p.price > p.wholesale_price ? `<span class="seller-product-retail-strike">${formatCurrency(p.price)}</span>` : ""}
          </div>

          ${tiersHtml}

          <div class="seller-product-constraints">
            Tối thiểu: <strong>${minQty}</strong> | Bước: <strong>${qtyStep}</strong> ${maxQty ? `| Tối đa: <strong>${maxQty}</strong>` : ''}
          </div>

          <!-- Live Price Preview -->
          <div class="seller-calc-box live-calc-box" id="calc-${escapeHtml(p.id)}">
            <span>Đơn giá dự tính:</span>
            <strong class="unit-price-preview seller-text-lavender">${formatCurrency(p.wholesale_price || p.price)}</strong>
          </div>

          <div class="seller-qty-wrap">
            <input type="number" 
                   class="seller-qty-input" 
                   id="qty-${escapeHtml(p.id)}" 
                   value="${minQty}" 
                   min="${minQty}" 
                   ${maxQty ? `max="${maxQty}"` : ''} 
                   step="${qtyStep}" 
                   ${outOfStock ? 'disabled' : ''}
                   data-product-id="${escapeHtml(p.id)}"
                   data-min="${minQty}"
                   data-step="${qtyStep}"
                   data-max="${maxQty || ''}">
            <button type="button" 
                    class="seller-btn-add" 
                    data-id="${escapeHtml(p.id)}" 
                    ${outOfStock ? 'disabled' : ''}>
              ${outOfStock ? 'Hết hàng' : 'Thêm vào giỏ'}
            </button>
          </div>
        </div>
      </div>
    `;
  }).join("");

  attachProductCardListeners();
}

function attachProductCardListeners() {
  // Quantity change & live price update
  document.querySelectorAll(".seller-qty-input").forEach(input => {
    const prodId = input.dataset.productId;
    const prod = productsCache.find(p => p.id === prodId);
    if (!prod) return;

    const updateLivePrice = () => {
      const qty = parseInt(input.value, 10) || prod.min_order_qty || 1;
      const calcBox = document.getElementById(`calc-${prod.id}`);
      if (!calcBox) return;

      let unitPrice = prod.wholesale_price || prod.price;
      const tiers = prod.price_tiers || [];

      for (const t of tiers) {
        if (qty >= t.min_quantity && (t.max_quantity === null || qty <= t.max_quantity)) {
          unitPrice = t.unit_price;
          break;
        }
      }

      const total = unitPrice * qty;
      calcBox.innerHTML = `
        <span>Đơn giá: <strong class="seller-price-accent">${formatCurrency(unitPrice)}</strong></span>
        <span>Tổng: <strong class="seller-text-lavender">${formatCurrency(total)}</strong></span>
      `;
    };

    input.addEventListener("input", updateLivePrice);
    input.addEventListener("change", updateLivePrice);
    updateLivePrice();
  });

  // Add to cart buttons
  document.querySelectorAll(".seller-btn-add").forEach(btn => {
    btn.addEventListener("click", async () => {
      const prodId = btn.dataset.id;
      const qtyInput = document.getElementById(`qty-${prodId}`);
      const qty = parseInt(qtyInput ? qtyInput.value : "1", 10);

      btn.disabled = true;
      btn.textContent = "Đang thêm...";

      try {
        await fetchSellerApi("/api/v1/seller/cart/items", {
          method: "POST",
          body: JSON.stringify({ productId: prodId, quantity: qty }),
        });

        showSellerToast("Đã thêm sản phẩm vào Giỏ hàng sỉ!", "success");
        syncSellerCartCount();
      } catch (err) {
        showSellerToast(err.message || "Lỗi thêm giỏ hàng", "error");
      } finally {
        btn.disabled = false;
        btn.textContent = "Thêm vào giỏ";
      }
    });
  });
}
