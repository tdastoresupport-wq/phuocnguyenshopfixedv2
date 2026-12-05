/**
 * Phước Nguyễn Store — Homepage Controller
 *
 * Loads real catalogue and service data from the same-origin Worker API.
 * Keeps legacy ZevXHome global for compatibility with existing page integrations.
 */
(() => {
  "use strict";

  function createSkeletonGrid(count = 4, type = "product") {
    if (window.ZevXGlobalLoader) {
      return window.ZevXGlobalLoader.renderInlineLoader(type === "category" ? "Đang tải danh mục..." : "Đang tải sản phẩm nổi bật...");
    }
    const box = document.createElement("div");
    box.className = "store-state-box is-loading";
    const img = document.createElement("img");
    img.className = "zevx-inline-loader-gif";
    img.src = "/assets/images/brand/phuoc-nguyen-store-loader.svg";
    img.alt = "Đang tải";
    box.appendChild(img);
    return box;
  }

  function createStateVisual(state) {
    const visual = document.createElement("div");
    visual.className = "store-state-visual";
    visual.dataset.state = state === "error" ? "error" : "empty";
    visual.setAttribute("aria-hidden", "true");
    return visual;
  }

  function createEmptyBox(titleText, descText) {
    const box = document.createElement("div");
    box.className = "store-state-box tab-panel-transition";

    box.appendChild(createStateVisual("empty"));

    const title = document.createElement("h3");
    title.className = "state-title";
    title.textContent = titleText;
    box.appendChild(title);

    const desc = document.createElement("p");
    desc.className = "state-desc";
    desc.textContent = descText;
    box.appendChild(desc);

    return box;
  }

  function createErrorBox(titleText, descText, retryFn) {
    const box = document.createElement("div");
    box.className = "store-state-box tab-panel-transition";

    box.appendChild(createStateVisual("error"));

    const title = document.createElement("h3");
    title.className = "state-title";
    title.textContent = titleText;
    box.appendChild(title);

    const desc = document.createElement("p");
    desc.className = "state-desc";
    desc.textContent = descText;
    box.appendChild(desc);

    if (typeof retryFn === "function") {
      const retryBtn = document.createElement("button");
      retryBtn.type = "button";
      retryBtn.className = "btn btn-outline btn-sm";
      retryBtn.textContent = "Thử tải lại";
      retryBtn.addEventListener("click", retryFn);
      box.appendChild(retryBtn);
    }

    return box;
  }

  async function loadCategories() {
    const container = document.getElementById("categories-container");
    if (!container) return;

    container.replaceChildren(createSkeletonGrid(4, "category"));

    try {
      const categories = await window.ZevXAPI.getCategories();

      if (!Array.isArray(categories) || categories.length === 0) {
        container.replaceChildren(
          createEmptyBox(
            "Danh mục đang được cập nhật",
            "Danh mục sản phẩm sẽ hiển thị tại đây khi có dữ liệu."
          )
        );
        return;
      }

      const grid = document.createElement("div");
      grid.className = "category-grid tab-panel-transition";

      categories.forEach((cat) => {
        grid.appendChild(window.ZevXCategoryCard.create(cat));
      });

      container.replaceChildren(grid);
    } catch {
      container.replaceChildren(
        createErrorBox(
          "Chưa thể tải danh mục sản phẩm",
          "Kết nối mạng tạm thời gián đoạn. Bạn có thể bấm thử tải lại bên dưới.",
          loadCategories
        )
      );
    }
  }

  async function loadServicesShowcase() {
    const container = document.getElementById("home-services-container");
    if (!container) return;

    container.replaceChildren(createSkeletonGrid(4, "category"));

    try {
      const res = await window.ZevXAPI.getServices({ limit: 4 });
      const items = Array.isArray(res?.items) ? res.items : [];

      if (items.length === 0) {
        container.replaceChildren(
          createEmptyBox(
            "Dịch vụ cày thuê đang được cập nhật",
            "Cửa hàng đang chuẩn bị các gói dịch vụ chất lượng cao. Quản trị viên có thể tạo dịch vụ mới trong trang Quản trị."
          )
        );
        return;
      }

      const grid = document.createElement("div");
      grid.className = "service-grid tab-panel-transition";

      items.forEach((srv) => {
        const card = document.createElement("a");
        card.className = "service-card";
        card.href = `/service-detail.html?slug=${encodeURIComponent(srv.slug)}`;

        const queueText = srv.capacity_limit > 0
          ? `${srv.current_queue || 0} / ${srv.capacity_limit} suất`
          : "Đang nhận đơn";

        const priceText = srv.pricing_model === "package"
          ? `Từ ${new Intl.NumberFormat("vi-VN", { style: "currency", currency: "VND" }).format(srv.base_price || 0)}`
          : new Intl.NumberFormat("vi-VN", { style: "currency", currency: "VND" }).format(srv.base_price || 0);

        const cardHeader = document.createElement("div");
        cardHeader.className = "service-card-header";

        const groupTag = document.createElement("span");
        groupTag.className = "service-tag service-tag-group";
        groupTag.textContent = String(srv.group_name || "Dịch vụ");
        cardHeader.appendChild(groupTag);

        const isFull = Number(srv.capacity_limit) > 0 &&
          Number(srv.current_queue || 0) >= Number(srv.capacity_limit);
        const capacityTag = document.createElement("span");
        capacityTag.className = isFull
          ? "service-tag service-tag-full"
          : "service-tag service-tag-capacity";
        capacityTag.textContent = queueText;
        cardHeader.appendChild(capacityTag);

        const cardBody = document.createElement("div");
        cardBody.className = "service-card-body";

        const title = document.createElement("h3");
        title.className = "service-card-title";
        title.textContent = String(srv.name || "Dịch vụ");
        cardBody.appendChild(title);

        const description = document.createElement("p");
        description.className = "service-card-desc";
        description.textContent = String(
          srv.short_description || "Xem nội dung, điều kiện và thông tin dịch vụ."
        );
        cardBody.appendChild(description);

        const cardFooter = document.createElement("div");
        cardFooter.className = "service-card-footer";

        const priceBlock = document.createElement("div");
        const priceLabel = document.createElement("span");
        priceLabel.className = "service-price-label";
        priceLabel.textContent = "Giá dịch vụ";
        const priceValue = document.createElement("div");
        priceValue.className = "service-price-val";
        priceValue.textContent = priceText;
        priceBlock.append(priceLabel, priceValue);
        cardFooter.appendChild(priceBlock);

        if (srv.estimated_delivery_time) {
          const timeTag = document.createElement("span");
          timeTag.className = "service-tag service-tag-time";
          timeTag.textContent = String(srv.estimated_delivery_time);
          cardFooter.appendChild(timeTag);
        }

        cardBody.appendChild(cardFooter);
        card.append(cardHeader, cardBody);
        grid.appendChild(card);
      });

      container.replaceChildren(grid);
    } catch {
      container.replaceChildren(
        createErrorBox(
          "Chưa thể tải danh sách dịch vụ",
          "Vui lòng kiểm tra kết nối mạng và thử tải lại.",
          loadServicesShowcase
        )
      );
    }
  }

  async function loadFeaturedProducts() {
    const container = document.getElementById("featured-products-container");
    if (!container) return;

    container.replaceChildren(createSkeletonGrid(4, "product"));

    try {
      const result = await window.ZevXAPI.getProducts({ featured: 1, limit: 8 });
      const items = result?.items || [];

      if (items.length === 0) {
        container.replaceChildren(
          createEmptyBox(
            "Chưa có sản phẩm nổi bật",
            "Bạn có thể xem toàn bộ sản phẩm tại trang danh mục."
          )
        );
        return;
      }

      const grid = document.createElement("div");
      grid.className = "product-grid tab-panel-transition";

      items.forEach((product) => {
        grid.appendChild(window.ZevXProductCard.create(product));
      });

      container.replaceChildren(grid);
    } catch {
      container.replaceChildren(
        createErrorBox(
          "Chưa thể tải sản phẩm nổi bật",
          "Vui lòng kiểm tra kết nối mạng và thử tải lại.",
          loadFeaturedProducts
        )
      );
    }
  }

  async function loadNewProducts() {
    const container = document.getElementById("new-products-container");
    if (!container) return;

    container.replaceChildren(createSkeletonGrid(4, "product"));

    try {
      const result = await window.ZevXAPI.getProducts({
        sort: "created_at",
        order: "desc",
        limit: 8,
      });
      const items = result?.items || [];

      if (items.length === 0) {
        container.replaceChildren(
          createEmptyBox(
            "Kho sản phẩm đang cập nhật",
            "Hiện chưa có sản phẩm mới. Vui lòng quay lại sau."
          )
        );
        return;
      }

      const grid = document.createElement("div");
      grid.className = "product-grid tab-panel-transition";

      items.forEach((product) => {
        grid.appendChild(window.ZevXProductCard.create(product));
      });

      container.replaceChildren(grid);
    } catch {
      container.replaceChildren(
        createErrorBox(
          "Chưa thể tải sản phẩm mới lên kệ",
          "Vui lòng kiểm tra kết nối mạng và thử tải lại.",
          loadNewProducts
        )
      );
    }
  }

  function initVisibilityGuard() {
    document.addEventListener("visibilitychange", () => {
      document.body.classList.toggle("motion-paused", document.hidden);
    });
  }

  function initHome() {
    // Keep page motion intentionally quiet; content remains visible without scroll-triggered effects.
    initVisibilityGuard();
    loadCategories();
    loadFeaturedProducts();
    loadNewProducts();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initHome);
  } else {
    initHome();
  }

  window.ZevXHome = Object.freeze({
    init: initHome,
    loadCategories,
    loadServicesShowcase,
    loadFeaturedProducts,
    loadNewProducts,
  });
})();
