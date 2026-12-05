/**
 * Phước Nguyễn Store — Services Catalog Controller (assets/js/services.js)
 *
 * Public Storefront Service Center:
 * - Loads authentic service groups from Worker API (/api/v1/services/groups).
 * - Loads active services from Worker API (/api/v1/services).
 * - Zero mock services, zero fake counters. If 0 services in DB, displays clean empty state.
 */
(() => {
  "use strict";

  let currentGroupId = "";
  let currentSearch = "";

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function formatCurrency(amount) {
    return new Intl.NumberFormat("vi-VN", {
      style: "currency",
      currency: "VND",
    }).format(amount || 0);
  }

  function createStateVisual(state) {
    const visual = document.createElement("div");
    visual.className = "store-state-visual";
    visual.dataset.state = state;
    visual.setAttribute("aria-hidden", "true");
    return visual;
  }

  function createEmptyBox(titleText, descText) {
    const box = document.createElement("div");
    box.className = "store-state-box";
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
    box.className = "store-state-box";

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

  async function loadGroups() {
    const pillsContainer = document.getElementById("services-group-pills");
    if (!pillsContainer) return;

    try {
      const groups = await window.ZevXAPI.getServiceGroups();
      if (!Array.isArray(groups) || groups.length === 0) return;

      pillsContainer.innerHTML = '<button type="button" class="btn btn-primary btn-sm active" data-group="">Tất cả dịch vụ</button>';

      groups.forEach((g) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "btn btn-outline btn-sm";
        btn.dataset.group = g.id;
        btn.textContent = g.name;
        pillsContainer.appendChild(btn);
      });

      pillsContainer.querySelectorAll("button").forEach((b) => {
        b.addEventListener("click", () => {
          pillsContainer.querySelectorAll("button").forEach((btn) => {
            btn.classList.remove("btn-primary", "active");
            btn.classList.add("btn-outline");
          });
          b.classList.remove("btn-outline");
          b.classList.add("btn-primary", "active");
          currentGroupId = b.dataset.group || "";
          loadServices();
        });
      });
    } catch {
      // Ignore group load error
    }
  }

  async function loadServices() {
    const container = document.getElementById("services-grid-container");
    if (!container) return;

    container.innerHTML = '<div class="sd-loading-box">Đang tải danh sách dịch vụ...</div>';

    try {
      const params = {};
      if (currentGroupId) params.group_id = currentGroupId;
      if (currentSearch) params.search = currentSearch;

      const res = await window.ZevXAPI.getServices(params);
      const items = Array.isArray(res?.items) ? res.items : [];

      if (items.length === 0) {
        let emptyTitle = "Chưa có dịch vụ cày thuê nào";
        let emptyDesc = "Hiện tại cửa hàng chưa xuất bản dịch vụ nào trong mục này. Vui lòng quay lại sau.";
        if (currentSearch) {
          emptyTitle = `Không tìm thấy dịch vụ khớp "${currentSearch}"`;
          emptyDesc = "Hãy thử tìm kiếm với từ khóa khác hoặc xóa bộ lọc để xem toàn bộ danh mục dịch vụ.";
        }
        container.replaceChildren(createEmptyBox(emptyTitle, emptyDesc));
        return;
      }

      const grid = document.createElement("div");
      grid.className = "service-grid";

      items.forEach((srv) => {
        const card = document.createElement("a");
        card.className = "service-card";
        card.href = `/service-detail.html?slug=${encodeURIComponent(srv.slug)}`;

        const isFull = srv.capacity_limit > 0 && srv.current_queue >= srv.capacity_limit;
        const queueText = srv.capacity_limit > 0
          ? `${srv.current_queue || 0} / ${srv.capacity_limit} suất`
          : "Đang nhận đơn";

        let priceText = formatCurrency(srv.base_price || 0);
        if (srv.pricing_model === "package") {
          priceText = srv.base_price > 0 ? `Từ ${formatCurrency(srv.base_price)}` : "Xem gói dịch vụ";
        }

        card.innerHTML = `
          <div class="service-card-header">
            <span class="service-tag service-tag-group">${escapeHtml(srv.group_name || "Game Service")}</span>
            <span class="service-tag ${isFull ? "service-tag-full" : "service-tag-capacity"}">
              ${isFull ? "Đã kín suất" : queueText}
            </span>
          </div>
          <div class="service-card-body">
            <h3 class="service-card-title">${escapeHtml(srv.name)}</h3>
            <p class="service-card-desc">${escapeHtml(srv.short_description || "Dịch vụ cày game uy tín, bảo mật thông tin và cập nhật tiến độ liên tục.")}</p>
            <div class="service-card-footer">
              <div>
                <span class="service-price-label">Giá dịch vụ</span>
                <div class="service-price-val">${priceText}</div>
              </div>
              <span class="service-tag service-tag-time">${escapeHtml(srv.estimated_delivery_time || "Nhanh chóng")}</span>
            </div>
          </div>
        `;
        grid.appendChild(card);
      });

      container.replaceChildren(grid);
    } catch {
      container.replaceChildren(
        createErrorBox(
          "Chưa thể tải danh sách dịch vụ",
          "Vui lòng kiểm tra kết nối mạng và thử tải lại.",
          loadServices
        )
      );
    }
  }

  function init() {
    loadGroups();
    loadServices();

    const searchInput = document.getElementById("services-search-input");
    if (searchInput) {
      let timeout;
      searchInput.addEventListener("input", (e) => {
        clearTimeout(timeout);
        timeout = setTimeout(() => {
          currentSearch = e.target.value.trim();
          loadServices();
        }, 350);
      });
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }

  window.ZevXServices = Object.freeze({
    init,
    loadServices,
  });
})();
