/**
 * Phước Nguyễn Store — Shopping Cart Controller (cart.js)
 *
 * Manages real server-backed cart (/api/v1/cart):
 * - Resolves product SVG thumbnails cleanly
 * - Quantity +/- & direct input with stock bounds validation
 * - Accessible modal confirmation before clearing cart
 * - Zero Unicode emojis, zero developer jargon, zero inline styles
 */
(() => {
  "use strict";

  const PLACEHOLDER_IMG = "/assets/images/placeholders/product-placeholder.svg";
  const BRANDED_LOADER = "/assets/images/brand/phuoc-nguyen-store-loader.svg";

  function formatCurrency(amount) {
    if (typeof amount !== "number" || isNaN(amount)) return "0 ₫";
    return new Intl.NumberFormat("vi-VN", {
      style: "currency",
      currency: "VND",
    }).format(amount);
  }

  function normalizeThumbnailUrl(value) {
    const raw = String(value || "").trim();
    if (!raw || raw.startsWith("//") || /^(?:javascript|data|file|blob):/i.test(raw)) return PLACEHOLDER_IMG;
    try {
      const url = new URL(raw, window.location.origin);
      if (url.username || url.password || !["http:", "https:"].includes(url.protocol)) return PLACEHOLDER_IMG;
      if (url.origin !== window.location.origin && url.protocol !== "https:") return PLACEHOLDER_IMG;
      return url.origin === window.location.origin ? `${url.pathname}${url.search}${url.hash}` : url.href;
    } catch {
      return PLACEHOLDER_IMG;
    }
  }

  function resolveItemThumb(item = {}) {
    if (window.ZevXProductCard && typeof window.ZevXProductCard.resolveThumbnail === "function") {
      return window.ZevXProductCard.resolveThumbnail(item);
    }
    return normalizeThumbnailUrl(item.thumbnail_url || item.image_url);
  }



  function createStateVisual(state) {
    const visual = document.createElement("div");
    visual.className = "store-state-visual";
    visual.dataset.state = state;
    visual.setAttribute("aria-hidden", "true");
    return visual;
  }

  function getContainer() {
    return document.getElementById("cart-content-container");
  }

  function renderLoading() {
    const container = getContainer();
    if (!container) return;

    container.replaceChildren();

    const box = document.createElement("div");
    box.className = "store-state-box is-loading";

    const spinner = document.createElement("img");
    spinner.className = "zevx-inline-loader-gif";
    spinner.src = BRANDED_LOADER;
    spinner.alt = "Đang tải giỏ hàng";
    box.appendChild(spinner);

    const desc = document.createElement("p");
    desc.className = "state-desc";
    desc.textContent = "Đang đồng bộ sản phẩm trong giỏ hàng...";
    box.appendChild(desc);

    container.appendChild(box);
  }

  function renderError(message, onRetry) {
    const container = getContainer();
    if (!container) return;

    container.replaceChildren();

    const box = document.createElement("div");
    box.className = "store-state-box";

    box.appendChild(createStateVisual("error"));

    const title = document.createElement("h2");
    title.className = "state-title";
    title.textContent = "Không Thể Tải Giỏ Hàng";
    box.appendChild(title);

    const desc = document.createElement("p");
    desc.className = "state-desc";
    desc.textContent =
      message || "Kết nối tạm thời gián đoạn. Vui lòng bấm thử lại bên dưới.";
    box.appendChild(desc);

    if (typeof onRetry === "function") {
      const retryBtn = document.createElement("button");
      retryBtn.type = "button";
      retryBtn.className = "btn btn-primary";
      retryBtn.textContent = "Thử tải lại";
      retryBtn.addEventListener("click", onRetry);
      box.appendChild(retryBtn);
    }

    container.appendChild(box);
  }

  function renderEmptyCart() {
    const container = getContainer();
    if (!container) return;

    container.replaceChildren();

    const box = document.createElement("div");
    box.className = "store-state-box";

    box.appendChild(createStateVisual("empty"));

    const title = document.createElement("h2");
    title.className = "state-title";
    title.textContent = "Giỏ Hàng Của Bạn Đang Trống";
    box.appendChild(title);

    const desc = document.createElement("p");
    desc.className = "state-desc";
    desc.textContent =
      "Giỏ hàng của bạn chưa có file nào. Hãy xem danh sách sản phẩm để chọn file cần mua.";
    box.appendChild(desc);

    const shopBtn = document.createElement("a");
    shopBtn.className = "btn btn-primary btn-lg";
    shopBtn.href = "/products.html";
    shopBtn.textContent = "Khám phá sản phẩm";
    box.appendChild(shopBtn);

    container.appendChild(box);
  }

  function openConfirmClearModal(onConfirm) {
    let modal = document.getElementById("cart-clear-confirm-modal");
    if (modal) modal.remove();

    modal = document.createElement("div");
    modal.id = "cart-clear-confirm-modal";
    modal.className = "modal-backdrop is-open";
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    modal.setAttribute("aria-labelledby", "clear-cart-modal-title");

    modal.innerHTML = `
      <div class="modal-dialog">
        <div class="modal-header">
          <h3 class="modal-title" id="clear-cart-modal-title">Làm trống giỏ hàng?</h3>
          <button type="button" class="drawer-close-btn" id="btn-cancel-clear-x" aria-label="Đóng hộp thoại">×</button>
        </div>
        <div class="modal-body">
          <p>Tất cả sản phẩm hiện đang lưu trong giỏ hàng của bạn sẽ được xóa. Bạn có chắc chắn muốn tiếp tục?</p>
        </div>
        <div class="modal-footer">
          <button type="button" class="btn btn-outline btn-sm" id="btn-cancel-clear">Giữ lại sản phẩm</button>
          <button type="button" class="btn btn-danger btn-sm" id="btn-confirm-clear">Xóa toàn bộ giỏ</button>
        </div>
      </div>
    `;

    document.body.appendChild(modal);

    const close = () => modal.remove();
    modal.querySelector("#btn-cancel-clear")?.addEventListener("click", close);
    modal.querySelector("#btn-cancel-clear-x")?.addEventListener("click", close);
    modal.addEventListener("click", (e) => {
      if (e.target === modal) close();
    });
    modal.querySelector("#btn-confirm-clear")?.addEventListener("click", () => {
      close();
      onConfirm();
    });
    modal.querySelector("#btn-cancel-clear")?.focus();
  }

  function renderCart(cart) {
    const container = getContainer();
    if (!container) return;

    if (!cart || !cart.items || cart.items.length === 0) {
      renderEmptyCart();
      return;
    }

    container.replaceChildren();

    const layoutGrid = document.createElement("div");
    layoutGrid.className = "cart-layout-grid";

    // LEFT COLUMN: ITEMS
    const itemsCol = document.createElement("div");
    itemsCol.className = "cart-items-column";

    const itemsHeader = document.createElement("div");
    itemsHeader.className = "cart-items-header";
    itemsHeader.innerHTML = `
      <span>Sản phẩm (${Number(cart.total_items || 0)} món)</span>
      <span>Đơn giá</span>
      <span>Số lượng</span>
      <span>Thành tiền</span>
      <span>Xóa</span>
    `;
    itemsCol.appendChild(itemsHeader);

    const itemsList = document.createElement("div");
    itemsList.className = "cart-items-list";

    cart.items.forEach((item) => {
      const itemRow = document.createElement("div");
      itemRow.className = "cart-item-row";
      itemRow.setAttribute("data-item-id", item.id);

      const prodInfo = document.createElement("div");
      prodInfo.className = "cart-item-product";

      const thumbImg = document.createElement("img");
      thumbImg.className = "cart-item-thumb";
      thumbImg.src = resolveItemThumb(item);
      thumbImg.alt = item.product_name;
      thumbImg.loading = "lazy";
      thumbImg.onerror = () => {
        thumbImg.onerror = null;
        thumbImg.src = PLACEHOLDER_IMG;
      };
      prodInfo.appendChild(thumbImg);

      const titleWrap = document.createElement("div");
      titleWrap.className = "cart-item-title-wrap";

      const nameLink = document.createElement("a");
      nameLink.className = "cart-item-name";
      nameLink.href = `/product-detail.html?slug=${encodeURIComponent(
        item.product_slug
      )}`;
      nameLink.textContent = item.product_name;
      titleWrap.appendChild(nameLink);

      if (item.stock_quantity < item.quantity) {
        const stockWarning = document.createElement("span");
        stockWarning.className = "cart-stock-warning";
        stockWarning.textContent = `Kho hiện còn ${item.stock_quantity} sản phẩm`;
        titleWrap.appendChild(stockWarning);
      }
      prodInfo.appendChild(titleWrap);
      itemRow.appendChild(prodInfo);

      const priceCol = document.createElement("div");
      priceCol.className = "cart-item-price";
      priceCol.textContent = formatCurrency(item.price);
      itemRow.appendChild(priceCol);

      const qtyCol = document.createElement("div");
      qtyCol.className = "cart-item-qty";

      const qtySelector = document.createElement("div");
      qtySelector.className = "quantity-selector is-compact";

      const minusBtn = document.createElement("button");
      minusBtn.type = "button";
      minusBtn.className = "qty-btn qty-minus";
      minusBtn.textContent = "−";
      minusBtn.setAttribute("aria-label", "Giảm số lượng");

      const qtyInput = document.createElement("input");
      qtyInput.type = "number";
      qtyInput.className = "qty-input";
      qtyInput.value = String(item.quantity);
      qtyInput.min = "1";
      qtyInput.max = String(Math.max(1, item.stock_quantity || 999));
      qtyInput.setAttribute("aria-label", `Số lượng cho ${item.product_name}`);

      const plusBtn = document.createElement("button");
      plusBtn.type = "button";
      plusBtn.className = "qty-btn qty-plus";
      plusBtn.textContent = "+";
      plusBtn.setAttribute("aria-label", "Tăng số lượng");

      minusBtn.addEventListener("click", async () => {
        const newQty = item.quantity - 1;
        if (newQty <= 0) {
          await handleRemoveItem(item.id, item.product_name);
        } else {
          await handleUpdateQuantity(item.id, newQty);
        }
      });

      plusBtn.addEventListener("click", async () => {
        const newQty = item.quantity + 1;
        if (newQty > item.stock_quantity) {
          window.ZevXNotification.error(
            `Kho hiện còn tối đa ${item.stock_quantity} sản phẩm.`
          );
          return;
        }
        await handleUpdateQuantity(item.id, newQty);
      });

      qtyInput.addEventListener("change", async () => {
        let val = parseInt(qtyInput.value, 10);
        if (isNaN(val) || val < 1) val = 1;
        if (val > item.stock_quantity) {
          val = item.stock_quantity;
          window.ZevXNotification.error(
            `Kho hiện còn tối đa ${item.stock_quantity} sản phẩm.`
          );
        }
        if (val !== item.quantity) {
          await handleUpdateQuantity(item.id, val);
        }
      });

      qtySelector.appendChild(minusBtn);
      qtySelector.appendChild(qtyInput);
      qtySelector.appendChild(plusBtn);
      qtyCol.appendChild(qtySelector);
      itemRow.appendChild(qtyCol);

      const totalCol = document.createElement("div");
      totalCol.className = "cart-item-total";
      totalCol.textContent = formatCurrency(item.price * item.quantity);
      itemRow.appendChild(totalCol);

      const actionCol = document.createElement("div");
      actionCol.className = "cart-item-action";

      const removeBtn = document.createElement("button");
      removeBtn.type = "button";
      removeBtn.className = "cart-remove-btn";
      removeBtn.setAttribute(
        "aria-label",
        `Xóa ${item.product_name} khỏi giỏ hàng`
      );
      removeBtn.title = "Xóa khỏi giỏ";
      removeBtn.innerHTML = `
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <polyline points="3 6 5 6 21 6"></polyline>
          <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
        </svg>
      `;
      removeBtn.addEventListener("click", () =>
        handleRemoveItem(item.id, item.product_name)
      );

      actionCol.appendChild(removeBtn);
      itemRow.appendChild(actionCol);

      itemsList.appendChild(itemRow);
    });

    itemsCol.appendChild(itemsList);

    const itemsFooter = document.createElement("div");
    itemsFooter.className = "cart-items-footer";

    const continueLink = document.createElement("a");
    continueLink.className = "btn btn-outline btn-sm";
    continueLink.href = "/products.html";
    continueLink.textContent = "← Tiếp tục mua sắm";
    itemsFooter.appendChild(continueLink);

    const clearBtn = document.createElement("button");
    clearBtn.type = "button";
    clearBtn.className = "btn btn-ghost btn-sm text-danger";
    clearBtn.textContent = "Làm trống giỏ hàng";
    clearBtn.addEventListener("click", () =>
      openConfirmClearModal(executeClearCart)
    );
    itemsFooter.appendChild(clearBtn);

    itemsCol.appendChild(itemsFooter);
    layoutGrid.appendChild(itemsCol);

    // RIGHT COLUMN: SUMMARY
    const summaryCol = document.createElement("div");
    summaryCol.className = "cart-summary-column";

    const summaryCard = document.createElement("div");
    summaryCard.className = "cart-summary-card";

    const summaryTitle = document.createElement("h2");
    summaryTitle.className = "summary-card-title";
    summaryTitle.textContent = "Tóm Tắt Đơn Hàng";
    summaryCard.appendChild(summaryTitle);

    const summaryRows = document.createElement("div");
    summaryRows.className = "summary-rows-wrap";
    summaryRows.innerHTML = `
      <div class="summary-row">
        <span>Tạm tính (${Number(cart.total_items || 0)} món):</span>
        <span class="summary-val">${formatCurrency(cart.subtotal)}</span>
      </div>
      <div class="summary-row">
        <span>Phí xử lý giao dịch:</span>
        <span class="summary-val text-success">Miễn phí</span>
      </div>
      <hr class="summary-divider">
      <div class="summary-row summary-total-row">
        <span>Tổng thanh toán:</span>
        <span class="summary-total-val">${formatCurrency(cart.subtotal)}</span>
      </div>
    `;
    summaryCard.appendChild(summaryRows);

    const checkoutBtn = document.createElement("a");
    checkoutBtn.className =
      "btn btn-primary btn-lg btn-block checkout-proceed-btn";
    checkoutBtn.href = "/checkout.html";
    checkoutBtn.textContent = "Tiến hành đặt hàng";
    summaryCard.appendChild(checkoutBtn);

    const trustBox = document.createElement("div");
    trustBox.className = "summary-trust-box";
    trustBox.innerHTML = `
      <div class="trust-item">
        <span class="trust-bullet" aria-hidden="true"></span>
        <span>Giá bán và số lượng tồn kho được kiểm tra trực tiếp khi tạo đơn hàng.</span>
      </div>
      <div class="trust-item">
        <span class="trust-bullet" aria-hidden="true"></span>
        <span>Hỗ trợ chuyển khoản ngân hàng VietQR 24/7 theo mã đơn hàng riêng.</span>
      </div>
      <div class="trust-item">
        <span class="trust-bullet" aria-hidden="true"></span>
        <span>Bảo vệ người mua theo Chính sách bảo hành &amp; hoàn tiền minh bạch.</span>
      </div>
    `;
    summaryCard.appendChild(trustBox);

    summaryCol.appendChild(summaryCard);
    layoutGrid.appendChild(summaryCol);

    container.appendChild(layoutGrid);
  }

  async function handleUpdateQuantity(itemId, quantity) {
    try {
      const updatedCart = await window.ZevXAPI.updateCartItem(itemId, quantity);
      window.dispatchEvent(new CustomEvent("zevx:cart-updated"));
      renderCart(updatedCart);
      window.ZevXNotification.success("Đã cập nhật số lượng sản phẩm.");
    } catch (err) {
      window.ZevXNotification.error(
        err.message || "Không thể cập nhật số lượng."
      );
    }
  }

  async function handleRemoveItem(itemId, productName) {
    try {
      const updatedCart = await window.ZevXAPI.removeCartItem(itemId);
      window.dispatchEvent(new CustomEvent("zevx:cart-updated"));
      renderCart(updatedCart);
      window.ZevXNotification.success(`Đã xóa "${productName}" khỏi giỏ hàng.`);
    } catch (err) {
      window.ZevXNotification.error(err.message || "Không thể xóa sản phẩm.");
    }
  }

  async function executeClearCart() {
    try {
      const updatedCart = await window.ZevXAPI.clearCart();
      window.dispatchEvent(new CustomEvent("zevx:cart-updated"));
      renderCart(updatedCart);
      window.ZevXNotification.success("Đã làm trống giỏ hàng.");
    } catch (err) {
      window.ZevXNotification.error(
        err.message || "Không thể làm trống giỏ hàng."
      );
    }
  }

  async function loadCart() {
    renderLoading();
    try {
      const cart = await window.ZevXAPI.getCart(true);
      renderCart(cart);
    } catch (err) {
      renderError(err.message || "Lỗi nạp giỏ hàng", () => loadCart());
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", loadCart);
  } else {
    loadCart();
  }
})();
