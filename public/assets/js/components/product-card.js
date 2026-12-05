/**
 * Phước Nguyễn Store — Product Card Component
 *
 * Renders product cards using live storefront product data:
 * - Accurate integer VND currency formatting with tabular numerals
 * - Truthful discount percentage only when original_price > price
 * - Truthful stock availability indicators (zero fake "GIAO 1S" claims)
 * - Uses the real image stored on each product record
 * - Safe DOM construction (zero innerHTML with user strings)
 */
(() => {
  "use strict";

  const PLACEHOLDER_IMG = "/assets/images/placeholders/product-placeholder.svg";

  // Product imagery is always taken from the real product record. Unknown items
  // use the neutral placeholder instead of showing unrelated demo/game artwork.

  function normalizeThumbnailUrl(value) {
    const raw = String(value || "").trim();
    if (!raw || raw.startsWith("//") || /^(?:javascript|data|file|blob):/i.test(raw)) {
      return PLACEHOLDER_IMG;
    }

    try {
      const baseOrigin = window.location && window.location.origin
        ? window.location.origin
        : "";
      const url = new URL(raw, baseOrigin || "https://store.invalid");
      if (url.username || url.password) return PLACEHOLDER_IMG;
      if (url.origin !== baseOrigin && url.protocol !== "https:") return PLACEHOLDER_IMG;
      if (url.protocol !== "https:" && url.origin !== baseOrigin) return PLACEHOLDER_IMG;
      if (!["https:", "http:"].includes(url.protocol)) return PLACEHOLDER_IMG;
      return url.origin === baseOrigin
        ? `${url.pathname}${url.search}${url.hash}`
        : url.href;
    } catch {
      return PLACEHOLDER_IMG;
    }
  }

  function resolveThumbnail(product = {}) {
    const raw = String(product.thumbnail_url || product.image_url || "").trim();
    if (raw && !raw.includes("product-placeholder.svg")) {
      const normalized = normalizeThumbnailUrl(raw);
      return normalized || PLACEHOLDER_IMG;
    }

    return PLACEHOLDER_IMG;
  }

  function formatCurrency(amount) {
    const value = Number(amount);
    if (!Number.isSafeInteger(value) || value < 0) {
      return "0 ₫";
    }
    return new Intl.NumberFormat("vi-VN", {
      style: "currency",
      currency: "VND",
    }).format(value);
  }

  function isTruthyFlag(value) {
    return value === true || value === 1 ||
      String(value).toLowerCase() === "true" || String(value) === "1";
  }

  function calculateDiscountPercent(price, originalPrice) {
    if (!originalPrice || originalPrice <= price) return null;
    const diff = originalPrice - price;
    return Math.round((diff / originalPrice) * 100);
  }

  function createProductCard(product) {
    const card = document.createElement("article");
    card.className = "product-card";
    card.dataset.id = product.id || "";
    card.dataset.slug = product.slug || "";

    const mediaWrap = document.createElement("a");
    mediaWrap.className = "product-media";
    mediaWrap.href = `/product-detail.html?slug=${encodeURIComponent(product.slug)}`;
    mediaWrap.setAttribute("aria-label", `Xem chi tiết sản phẩm ${product.name}`);

    const badgesWrap = document.createElement("div");
    badgesWrap.className = "product-badges";

    if (product.product_type === "blind_box" || product.delivery_mode === "blindbox_pool") {
      const bbBadge = document.createElement("span");
      bbBadge.className = "badge-tag badge-tag-blindbox";
      bbBadge.textContent = "Túi Mù";
      badgesWrap.appendChild(bbBadge);
    }

    if (isTruthyFlag(product.featured)) {
      const featBadge = document.createElement("span");
      featBadge.className = "badge-tag badge-tag-hot";
      featBadge.textContent = "Nổi bật";
      badgesWrap.appendChild(featBadge);
    }

    const discount = calculateDiscountPercent(product.price, product.original_price);
    if (discount !== null) {
      const discBadge = document.createElement("span");
      discBadge.className = "badge-tag badge-tag-sale";
      discBadge.textContent = `-${discount}%`;
      badgesWrap.appendChild(discBadge);
    }

    const isUnlimited = isTruthyFlag(product.is_unlimited);
    const parsedStock = Number(product.stock_quantity);
    const stockQty = Number.isSafeInteger(parsedStock) && parsedStock > 0 ? parsedStock : 0;
    if (!isUnlimited) {
      if (stockQty <= 0) {
        const outBadge = document.createElement("span");
        outBadge.className = "badge-tag badge-tag-out";
        outBadge.textContent = "Hết hàng";
        badgesWrap.appendChild(outBadge);
      } else if (stockQty <= 5) {
        const lowBadge = document.createElement("span");
        lowBadge.className = "badge-tag badge-tag-low";
        lowBadge.textContent = `Còn ${stockQty}`;
        badgesWrap.appendChild(lowBadge);
      }
    }

    if (badgesWrap.childNodes.length > 0) {
      mediaWrap.appendChild(badgesWrap);
    }

    const img = document.createElement("img");
    img.className = "product-img";
    img.src = resolveThumbnail(product);
    img.alt = product.name || "Sản phẩm của Phước Nguyễn Store";
    img.loading = "lazy";
    img.decoding = "async";
    img.onerror = () => {
      img.onerror = null;
      img.src = PLACEHOLDER_IMG;
    };
    mediaWrap.appendChild(img);
    card.appendChild(mediaWrap);

    const body = document.createElement("div");
    body.className = "product-body";

    if (product.category_name) {
      const catTag = document.createElement("span");
      catTag.className = "product-category";
      catTag.textContent = product.category_name;
      body.appendChild(catTag);
    }

    const title = document.createElement("h3");
    title.className = "product-title";
    const titleLink = document.createElement("a");
    titleLink.className = "product-title-link";
    titleLink.href = `/product-detail.html?slug=${encodeURIComponent(product.slug)}`;
    titleLink.textContent = product.name;
    title.appendChild(titleLink);
    body.appendChild(title);

    if (product.short_description) {
      const desc = document.createElement("p");
      desc.className = "product-short-desc";
      desc.textContent = product.short_description;
      body.appendChild(desc);
    }

    const stockPill = document.createElement("span");
    if (isUnlimited) {
      stockPill.className = "product-stock-pill is-unlimited";
      stockPill.textContent = "Sẵn hàng không giới hạn";
    } else if (stockQty <= 0) {
      stockPill.className = "product-stock-pill is-out";
      stockPill.textContent = "Tạm hết hàng";
    } else if (stockQty <= 5) {
      stockPill.className = "product-stock-pill is-low";
      stockPill.textContent = `Sắp hết: còn ${stockQty} sản phẩm`;
    } else {
      stockPill.className = "product-stock-pill";
      stockPill.textContent = `Còn ${stockQty} sản phẩm`;
    }
    body.appendChild(stockPill);

    const footer = document.createElement("div");
    footer.className = "product-footer";

    const priceCol = document.createElement("div");
    priceCol.className = "product-price-col";

    const price = document.createElement("span");
    price.className = "product-price";
    price.textContent = formatCurrency(product.price);
    priceCol.appendChild(price);

    if (product.original_price && product.original_price > product.price) {
      const origPrice = document.createElement("span");
      origPrice.className = "product-original-price";
      origPrice.textContent = formatCurrency(product.original_price);
      priceCol.appendChild(origPrice);
    }
    footer.appendChild(priceCol);

    const actionBtn = document.createElement("a");
    actionBtn.className =
      (isUnlimited || stockQty > 0) ? "btn btn-primary btn-sm" : "btn btn-outline btn-sm";
    actionBtn.href = `/product-detail.html?slug=${encodeURIComponent(product.slug)}`;
    actionBtn.textContent = (isUnlimited || stockQty > 0) ? "Xem chi tiết" : "Xem thông tin";
    footer.appendChild(actionBtn);

    body.appendChild(footer);
    card.appendChild(body);

    return card;
  }

  window.ZevXProductCard = Object.freeze({
    create: createProductCard,
    resolveThumbnail,
    formatCurrency,
    calculateDiscountPercent,
  });
})();
