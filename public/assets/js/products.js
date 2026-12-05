/**
 * Phước Nguyễn Store — Products Listing & Responsive Bottom Sheet Controller (products.js)
 *
 * Architecture:
 * - Desktop: Sticky faceted sidebar with instant synchronization
 * - Mobile: Responsive sliding Bottom Sheet with drag handle, quick sort chips,
 *   compact 2-col category chips, and persistent Apply/Reset action footer
 * - Safe area handling, iOS Safari auto-zoom prevention, touch dismiss gestures
 * - Skeleton loading, branded empty/error states, retry and pagination
 */
(() => {
  "use strict";

  let categoryNameMap = {};
  let currentParams = {
    search: "",
    category: "",
    sort: "created_at",
    order: "desc",
    page: 1,
    limit: 12,
  };

  function createStateVisual(state) {
    const visual = document.createElement("div");
    visual.className = "store-state-visual";
    visual.dataset.state = state;
    visual.setAttribute("aria-hidden", "true");
    return visual;
  }

  // Staging state for mobile bottom sheet
  let pendingParams = { ...currentParams };
  let previouslyFocusedElement = null;

  function parseUrlParams() {
    const urlParams = new URLSearchParams(window.location.search);
    currentParams.search = urlParams.get("search") || "";
    currentParams.category = urlParams.get("category") || "";
    currentParams.sort = urlParams.get("sort") || "created_at";
    currentParams.order = urlParams.get("order") || "desc";
    currentParams.page = parseInt(urlParams.get("page") || "1", 10);
    if (isNaN(currentParams.page) || currentParams.page < 1) {
      currentParams.page = 1;
    }
    pendingParams = { ...currentParams };
  }

  function updateUrl(params) {
    const searchParams = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (k === "limit") continue;
      if (k === "sort" && v === "created_at" && params.order === "desc") continue;
      if (k === "order" && v === "desc" && params.sort === "created_at") continue;
      if (v !== undefined && v !== null && v !== "" && !(k === "page" && v === 1)) {
        searchParams.append(k, String(v));
      }
    }
    const newQuery = searchParams.toString();
    const newUrl = `${window.location.pathname}${newQuery ? `?${newQuery}` : ""}`;
    window.history.pushState({}, "", newUrl);
  }

  function getActiveFilterCount(params) {
    let count = 0;
    if (params.search) count++;
    if (params.category) count++;
    if (params.sort !== "created_at" || params.order !== "desc") count++;
    return count;
  }

  function updateFilterCountBadges() {
    const activeCount = getActiveFilterCount(currentParams);
    
    // Header badge inside bottom sheet
    const sheetBadge = document.getElementById("filter-active-count-badge");
    if (sheetBadge) {
      sheetBadge.textContent = String(activeCount);
      sheetBadge.classList.toggle("is-hidden", activeCount === 0);
    }

    // Trigger button badge on listing toolbar
    const triggerBadge = document.getElementById("mobile-filter-trigger-badge");
    if (triggerBadge) {
      triggerBadge.textContent = String(activeCount);
      triggerBadge.classList.toggle("is-hidden", activeCount === 0);
    }
  }

  function createSkeletonGrid() {
    if (window.ZevXGlobalLoader && typeof window.ZevXGlobalLoader.renderInlineLoader === "function") {
      return window.ZevXGlobalLoader.renderInlineLoader("Đang tải danh sách sản phẩm...");
    }
    const grid = document.createElement("div");
    grid.className = "product-grid tab-panel-transition";
    grid.setAttribute("aria-busy", "true");
    for (let i = 0; i < 6; i++) {
      const card = document.createElement("div");
      card.className = "skeleton-card";
      card.innerHTML = `
        <div class="skeleton skeleton-media"></div>
        <div class="skeleton skeleton-title"></div>
        <div class="skeleton skeleton-text"></div>
        <div class="skeleton skeleton-price"></div>
      `;
      grid.appendChild(card);
    }
    return grid;
  }

  function createEmptyBox(search, category) {
    const box = document.createElement("div");
    box.className = "store-state-box";

    box.appendChild(createStateVisual("empty"));

    const title = document.createElement("h3");
    title.className = "state-title";

    let descText = "";
    if (search) {
      title.textContent = `Không có kết quả khớp "${search}"`;
      descText =
        "Hãy thử từ khóa ngắn gọn hơn (ví dụ: Acc, iOS, APK, Windows) hoặc xóa bộ lọc để xem toàn bộ cửa hàng.";
    } else if (category) {
      const catLabel = categoryNameMap[category] || category;
      title.textContent = `Chưa có sản phẩm trong "${catLabel}"`;
      descText =
        "Các sản phẩm số thuộc danh mục này đang được cập nhật. Bạn có thể chọn danh mục khác để khám phá.";
    } else {
      title.textContent = "Cửa hàng đang cập nhật sản phẩm";
      descText = "Hiện chưa có sản phẩm số nào được mở bán. Vui lòng quay lại sau ít phút.";
    }
    box.appendChild(title);

    const desc = document.createElement("p");
    desc.className = "state-desc";
    desc.textContent = descText;
    box.appendChild(desc);

    const resetBtn = document.createElement("button");
    resetBtn.type = "button";
    resetBtn.className = "btn btn-primary btn-sm";
    resetBtn.textContent = "Xem tất cả sản phẩm";
    resetBtn.addEventListener("click", () => {
      resetAllFilters();
    });
    box.appendChild(resetBtn);

    return box;
  }

  function createErrorBox(retryFn) {
    const box = document.createElement("div");
    box.className = "store-state-box";

    box.appendChild(createStateVisual("error"));

    const title = document.createElement("h3");
    title.className = "state-title";
    title.textContent = "Chưa thể tải danh sách sản phẩm";
    box.appendChild(title);

    const desc = document.createElement("p");
    desc.className = "state-desc";
    desc.textContent =
      "Kết nối mạng tạm thời gián đoạn. Vui lòng bấm thử tải lại bên dưới.";
    box.appendChild(desc);

    const retryBtn = document.createElement("button");
    retryBtn.type = "button";
    retryBtn.className = "btn btn-outline btn-sm";
    retryBtn.textContent = "Thử tải lại";
    retryBtn.addEventListener("click", retryFn);
    box.appendChild(retryBtn);

    return box;
  }

  function resetAllFilters() {
    currentParams.search = "";
    currentParams.category = "";
    currentParams.sort = "created_at";
    currentParams.order = "desc";
    currentParams.page = 1;
    pendingParams = { ...currentParams };
    updateUrl(currentParams);
    syncUi();
    closeMobileFilterBottomSheet();
    loadProducts();
  }

  function renderActiveFilterChips() {
    const bar = document.getElementById("active-filters-bar");
    if (!bar) return;

    bar.replaceChildren();

    const hasSearch = Boolean(currentParams.search);
    const hasCategory = Boolean(currentParams.category);
    const hasCustomSort = currentParams.sort !== "created_at" || currentParams.order !== "desc";

    if (!hasSearch && !hasCategory && !hasCustomSort) {
      bar.classList.add("is-hidden");
      return;
    }

    bar.classList.remove("is-hidden");

    if (hasCategory) {
      const chip = document.createElement("span");
      chip.className = "active-filter-chip";
      const label = categoryNameMap[currentParams.category] || currentParams.category;
      const text = document.createElement("span");
      text.textContent = `Danh mục: ${label}`;
      chip.appendChild(text);

      const rmBtn = document.createElement("button");
      rmBtn.type = "button";
      rmBtn.setAttribute("aria-label", "Bỏ lọc danh mục");
      rmBtn.textContent = "×";
      rmBtn.addEventListener("click", () => {
        currentParams.category = "";
        currentParams.page = 1;
        pendingParams.category = "";
        updateUrl(currentParams);
        syncUi();
        loadProducts();
      });
      chip.appendChild(rmBtn);
      bar.appendChild(chip);
    }

    if (hasSearch) {
      const chip = document.createElement("span");
      chip.className = "active-filter-chip";
      const text = document.createElement("span");
      text.textContent = `Từ khóa: "${currentParams.search}"`;
      chip.appendChild(text);

      const rmBtn = document.createElement("button");
      rmBtn.type = "button";
      rmBtn.setAttribute("aria-label", "Bỏ từ khóa tìm kiếm");
      rmBtn.textContent = "×";
      rmBtn.addEventListener("click", () => {
        currentParams.search = "";
        currentParams.page = 1;
        pendingParams.search = "";
        updateUrl(currentParams);
        syncUi();
        loadProducts();
      });
      chip.appendChild(rmBtn);
      bar.appendChild(chip);
    }

    const clearAllBtn = document.createElement("button");
    clearAllBtn.type = "button";
    clearAllBtn.className = "btn-clear-all-filters";
    clearAllBtn.textContent = "Xóa bộ lọc";
    clearAllBtn.addEventListener("click", resetAllFilters);
    bar.appendChild(clearAllBtn);
  }

  async function loadCategoryPills() {
    const container = document.getElementById("category-pills-container");
    if (!container) return;

    try {
      const categories = await window.ZevXAPI.getCategories();
      container.replaceChildren();

      const allPill = document.createElement("button");
      allPill.type = "button";
      allPill.className = `cat-pill ${!currentParams.category ? "active" : ""}`;
      allPill.dataset.slug = "";
      allPill.textContent = "Tất cả sản phẩm";
      allPill.addEventListener("click", () => {
        handleCategorySelect("");
      });
      container.appendChild(allPill);

      categories.forEach((cat) => {
        categoryNameMap[cat.slug] = cat.name;
        const pill = document.createElement("button");
        pill.type = "button";
        pill.className = `cat-pill ${
          currentParams.category === cat.slug ? "active" : ""
        }`;
        pill.dataset.slug = cat.slug;
        pill.textContent = cat.name;
        pill.addEventListener("click", () => {
          handleCategorySelect(cat.slug);
        });
        container.appendChild(pill);
      });

      updatePageHeadings();
      renderActiveFilterChips();
      updateFilterCountBadges();
    } catch {
      // Non-blocking if category pills fail
    }
  }

  function handleCategorySelect(slug) {
    const isMobile = window.innerWidth <= 1024;
    if (isMobile) {
      pendingParams.category = slug;
      highlightCategoryPills(slug);
    } else {
      currentParams.category = slug;
      currentParams.page = 1;
      pendingParams = { ...currentParams };
      updateUrl(currentParams);
      syncUi();
      loadProducts();
    }
  }

  function highlightCategoryPills(activeSlug) {
    const container = document.getElementById("category-pills-container");
    if (!container) return;
    const targetSlug = activeSlug !== undefined ? activeSlug : currentParams.category;

    container.querySelectorAll(".cat-pill").forEach((p) => {
      const slug = p.dataset.slug || "";
      p.classList.toggle("active", slug === targetSlug);
    });
  }

  function highlightSortChips(sortKey) {
    const chips = document.querySelectorAll("#filter-sort-chips .sort-chip");
    chips.forEach((c) => {
      c.classList.toggle("active", c.dataset.sort === sortKey);
    });
  }

  function getSortKeyFromParams(params) {
    if (params.sort === "price" && params.order === "asc") return "price_asc";
    if (params.sort === "price" && params.order === "desc") return "price_desc";
    if (params.sort === "sold_count") return "popular";
    return "created_at_desc";
  }

  function setParamsFromSortKey(target, sortKey) {
    if (sortKey === "price_asc") {
      target.sort = "price";
      target.order = "asc";
    } else if (sortKey === "price_desc") {
      target.sort = "price";
      target.order = "desc";
    } else if (sortKey === "popular") {
      target.sort = "sold_count";
      target.order = "desc";
    } else {
      target.sort = "created_at";
      target.order = "desc";
    }
  }

  function updatePageHeadings() {
    const pageTitleEl = document.getElementById("listing-page-title");
    const breadcrumbCatEl = document.getElementById("breadcrumb-category");
    const friendlyCat =
      categoryNameMap[currentParams.category] || currentParams.category;

    if (pageTitleEl) {
      if (currentParams.search) {
        pageTitleEl.textContent = `Kết quả tìm kiếm: "${currentParams.search}"`;
      } else if (currentParams.category) {
        pageTitleEl.textContent = friendlyCat;
      } else {
        pageTitleEl.textContent = "Danh Mục Sản Phẩm";
      }
    }

    if (breadcrumbCatEl) {
      breadcrumbCatEl.textContent = currentParams.category
        ? friendlyCat
        : "Tất cả sản phẩm";
    }
  }

  async function loadProducts() {
    const gridContainer = document.getElementById("products-grid-container");
    const countEl = document.getElementById("products-count-label");
    const paginationContainer = document.getElementById("pagination-container");

    if (!gridContainer) return;

    updatePageHeadings();
    renderActiveFilterChips();
    updateFilterCountBadges();

    gridContainer.replaceChildren(createSkeletonGrid());
    if (paginationContainer) paginationContainer.replaceChildren();

    try {
      const result = await window.ZevXAPI.getProducts(currentParams);
      const items = result?.items || [];
      const total = result?.total || 0;
      const totalPages = result?.totalPages || 1;

      if (countEl) {
        countEl.textContent = `Hiển thị ${items.length} / ${total} sản phẩm`;
      }

      if (items.length === 0) {
        gridContainer.replaceChildren(
          createEmptyBox(currentParams.search, currentParams.category)
        );
        return;
      }

      const grid = document.createElement("div");
      grid.className = "product-grid tab-panel-transition";

      items.forEach((p) => {
        grid.appendChild(window.ZevXProductCard.create(p));
      });

      gridContainer.replaceChildren(grid);

      if (totalPages > 1 && paginationContainer) {
        renderPagination(paginationContainer, currentParams.page, totalPages);
      }
    } catch {
      if (countEl) countEl.textContent = "Tạm thời gián đoạn kết nối";
      gridContainer.replaceChildren(createErrorBox(loadProducts));
    }
  }

  function renderPagination(container, currentPage, totalPages) {
    container.replaceChildren();

    const wrap = document.createElement("nav");
    wrap.className = "pagination-wrap";
    wrap.setAttribute("aria-label", "Điều hướng trang sản phẩm");

    if (currentPage > 1) {
      const prevBtn = document.createElement("button");
      prevBtn.type = "button";
      prevBtn.className = "btn btn-outline btn-sm";
      prevBtn.textContent = "← Trang trước";
      prevBtn.addEventListener("click", () => {
        currentParams.page = currentPage - 1;
        updateUrl(currentParams);
        loadProducts();
        window.scrollTo({ top: 0, behavior: "smooth" });
      });
      wrap.appendChild(prevBtn);
    }

    const pageLabel = document.createElement("span");
    pageLabel.className = "pagination-page-indicator";
    pageLabel.textContent = `Trang ${currentPage} / ${totalPages}`;
    wrap.appendChild(pageLabel);

    if (currentPage < totalPages) {
      const nextBtn = document.createElement("button");
      nextBtn.type = "button";
      nextBtn.className = "btn btn-outline btn-sm";
      nextBtn.textContent = "Trang sau →";
      nextBtn.addEventListener("click", () => {
        currentParams.page = currentPage + 1;
        updateUrl(currentParams);
        loadProducts();
        window.scrollTo({ top: 0, behavior: "smooth" });
      });
      wrap.appendChild(nextBtn);
    }

    container.appendChild(wrap);
  }

  function syncUi() {
    const searchInput = document.getElementById("listing-search-input");
    if (searchInput) {
      searchInput.value = currentParams.search;
    }

    const sortKey = getSortKeyFromParams(currentParams);
    const sortSelect = document.getElementById("sort-select");
    if (sortSelect) {
      sortSelect.value = sortKey;
    }

    highlightSortChips(sortKey);
    highlightCategoryPills();
    renderActiveFilterChips();
    updateFilterCountBadges();
  }

  function openMobileFilterBottomSheet() {
    const sidebar = document.getElementById("catalog-filter-sidebar");
    const backdrop = document.getElementById("catalog-backdrop");
    const openBtn = document.getElementById("mobile-filter-open");

    previouslyFocusedElement = document.activeElement;
    pendingParams = { ...currentParams };

    if (sidebar) sidebar.classList.add("is-open");
    if (backdrop) backdrop.classList.add("is-open");
    if (openBtn) openBtn.setAttribute("aria-expanded", "true");
    document.body.classList.add("sheet-open");

    highlightCategoryPills(pendingParams.category);
    highlightSortChips(getSortKeyFromParams(pendingParams));

    // Focus close button or first interactive control
    const closeBtn = document.getElementById("mobile-filter-close");
    if (closeBtn) closeBtn.focus();
  }

  function closeMobileFilterBottomSheet() {
    const sidebar = document.getElementById("catalog-filter-sidebar");
    const backdrop = document.getElementById("catalog-backdrop");
    const openBtn = document.getElementById("mobile-filter-open");

    if (sidebar) sidebar.classList.remove("is-open");
    if (backdrop) backdrop.classList.remove("is-open");
    if (openBtn) openBtn.setAttribute("aria-expanded", "false");
    document.body.classList.remove("sheet-open");

    if (previouslyFocusedElement && typeof previouslyFocusedElement.focus === "function") {
      previouslyFocusedElement.focus();
    }
  }

  function applyMobileFilters() {
    const searchInput = document.getElementById("listing-search-input");
    if (searchInput) {
      pendingParams.search = searchInput.value.trim();
    }

    currentParams = {
      ...pendingParams,
      page: 1,
    };

    updateUrl(currentParams);
    syncUi();
    closeMobileFilterBottomSheet();
    loadProducts();
  }

  function initDragDismiss() {
    const sheet = document.getElementById("catalog-filter-sidebar");
    const handle = document.getElementById("bottom-sheet-handle");
    if (!sheet || !handle) return;

    let startY = 0;
    let currentY = 0;
    let isDragging = false;

    handle.addEventListener("touchstart", (e) => {
      startY = e.touches[0].clientY;
      currentY = startY;
      isDragging = true;
    }, { passive: true });

    handle.addEventListener("touchmove", (e) => {
      if (!isDragging) return;
      currentY = e.touches[0].clientY;
    }, { passive: true });

    handle.addEventListener("touchend", () => {
      if (!isDragging) return;
      isDragging = false;
      const delta = currentY - startY;
      if (delta > 70) {
        closeMobileFilterBottomSheet();
      }
    });
  }

  function initProductsPage() {
    parseUrlParams();

    const searchForm = document.getElementById("listing-search-form");
    const searchInput = document.getElementById("listing-search-input");
    if (searchForm && searchInput) {
      searchInput.value = currentParams.search;
      searchForm.addEventListener("submit", (e) => {
        e.preventDefault();
        currentParams.search = searchInput.value.trim();
        currentParams.page = 1;
        pendingParams.search = currentParams.search;
        updateUrl(currentParams);
        closeMobileFilterBottomSheet();
        loadProducts();
      });
    }

    // Sort select on desktop toolbar
    const sortSelect = document.getElementById("sort-select");
    if (sortSelect) {
      sortSelect.addEventListener("change", () => {
        setParamsFromSortKey(currentParams, sortSelect.value);
        currentParams.page = 1;
        pendingParams = { ...currentParams };
        highlightSortChips(sortSelect.value);
        updateUrl(currentParams);
        loadProducts();
      });
    }

    // Sort chips inside mobile bottom sheet
    const sortChips = document.querySelectorAll("#filter-sort-chips .sort-chip");
    sortChips.forEach((chip) => {
      chip.addEventListener("click", () => {
        const sortKey = chip.dataset.sort;
        setParamsFromSortKey(pendingParams, sortKey);
        highlightSortChips(sortKey);
      });
    });

    const openFilterBtn = document.getElementById("mobile-filter-open");
    const closeFilterBtn = document.getElementById("mobile-filter-close");
    const applyFilterBtn = document.getElementById("mobile-filter-apply");
    const resetFilterBtn = document.getElementById("mobile-filter-reset");
    const backdrop = document.getElementById("catalog-backdrop");

    if (openFilterBtn) {
      openFilterBtn.addEventListener("click", openMobileFilterBottomSheet);
    }
    if (closeFilterBtn) {
      closeFilterBtn.addEventListener("click", closeMobileFilterBottomSheet);
    }
    if (applyFilterBtn) {
      applyFilterBtn.addEventListener("click", applyMobileFilters);
    }
    if (resetFilterBtn) {
      resetFilterBtn.addEventListener("click", resetAllFilters);
    }
    if (backdrop) {
      backdrop.addEventListener("click", closeMobileFilterBottomSheet);
    }

    // Focus trap inside open mobile bottom sheet
    const sidebar = document.getElementById("catalog-filter-sidebar");
    if (sidebar) {
      sidebar.addEventListener("keydown", (e) => {
        if (e.key === "Tab" && sidebar.classList.contains("is-open")) {
          const focusables = Array.from(
            sidebar.querySelectorAll('button:not([disabled]), input:not([disabled]), a[href]')
          );
          if (focusables.length === 0) return;
          const first = focusables[0];
          const last = focusables[focusables.length - 1];
          if (e.shiftKey && document.activeElement === first) {
            e.preventDefault();
            last.focus();
          } else if (!e.shiftKey && document.activeElement === last) {
            e.preventDefault();
            first.focus();
          }
        }
      });
    }

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && sidebar && sidebar.classList.contains("is-open")) {
        closeMobileFilterBottomSheet();
      }
    });

    window.addEventListener("popstate", () => {
      parseUrlParams();
      syncUi();
      loadProducts();
    });

    initDragDismiss();
    syncUi();
    loadCategoryPills();
    loadProducts();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initProductsPage);
  } else {
    initProductsPage();
  }

  window.ZevXProducts = Object.freeze({
    init: initProductsPage,
    loadProducts,
    openFilter: openMobileFilterBottomSheet,
    closeFilter: closeMobileFilterBottomSheet,
    resetFilters: resetAllFilters,
  });
})();
