/**
 * ZevX Store — Category Card Component
 * 
 * Hiển thị thẻ danh mục 4 nhóm sản phẩm số chính thức:
 * 1. Tài khoản & Acc (accounts)
 * 2. iOS & iPadOS (ios-ipados)
 * 3. Android APK (android-apk)
 * 4. PC & Windows (pc-windows)
 *
 * Số đếm sản phẩm được truy vấn thực tế từ database D1 (COUNT = 0).
 */
(() => {
  "use strict";

  const DEFAULT_ARTWORK = "/assets/images/placeholders/category-placeholder.svg";

  function normalizeCategoryArtwork(value) {
    const raw = String(value || "").trim();
    if (!raw || raw.startsWith("//") || /^(?:javascript|data|file|blob):/i.test(raw)) {
      return DEFAULT_ARTWORK;
    }
    try {
      const baseOrigin = window.location?.origin || "https://store.invalid";
      const url = new URL(raw, baseOrigin);
      if (url.username || url.password) return DEFAULT_ARTWORK;
      if (!['http:', 'https:'].includes(url.protocol)) return DEFAULT_ARTWORK;
      if (url.protocol === "http:" && url.origin !== baseOrigin) return DEFAULT_ARTWORK;
      return url.origin === baseOrigin ? `${url.pathname}${url.search}${url.hash}` : url.href;
    } catch {
      return DEFAULT_ARTWORK;
    }
  }

  function createCategoryCard(category) {
    const card = document.createElement("a");
    card.className = "category-card";
    card.href = `/products.html?category=${encodeURIComponent(category.slug)}`;
    card.setAttribute("aria-label", `Xem danh mục ${category.name}`);

    // Khung biểu tượng Artwork
    const iconWrap = document.createElement("div");
    iconWrap.className = "category-icon-wrap";

    const img = document.createElement("img");
    img.className = "category-artwork";
    img.src = normalizeCategoryArtwork(category.image_url);
    img.alt = category.name || "Danh mục sản phẩm";
    img.loading = "lazy";
    img.onerror = () => {
      img.onerror = null;
      img.src = DEFAULT_ARTWORK;
    };
    iconWrap.appendChild(img);
    card.appendChild(iconWrap);

    // Tiêu đề danh mục
    const title = document.createElement("h3");
    title.className = "category-title";
    title.textContent = category.name;
    card.appendChild(title);

    // Số lượng sản phẩm thực tế từ Database D1 (không hard-code)
    const countVal = category.product_count !== undefined 
      ? Number(category.product_count) 
      : (category.products_count !== undefined ? Number(category.products_count) : 0);

    const count = document.createElement("span");
    count.className = "category-count";
    count.textContent = `${countVal} sản phẩm`;
    card.appendChild(count);

    return card;
  }

  window.ZevXCategoryCard = Object.freeze({
    create: createCategoryCard,
    getArtwork: normalizeCategoryArtwork,
  });
})();
