/**
 * Phước Nguyễn Store — Checkout Controller (checkout.js)
 *
 * Features:
 * - Syncs server cart (/api/v1/cart) and configured payment methods (/api/v1/payments/methods)
 * - Pre-fills customer name/email/phone when authenticated
 * - Accessible inline validation with aria-invalid + focus to first invalid field
 * - Idempotency-Key anti-duplicate order protection
 * - Stores guest order access token in sessionStorage and redirects to /order-success.html?code=...
 *   WITHOUT leaking ?token=... in URL query parameters!
 * - Zero inline styles, zero Unicode emojis, zero developer jargon
 */
(() => {
  "use strict";

  const PLACEHOLDER_IMG = "/assets/images/placeholders/product-placeholder.svg";
  const BRANDED_LOADER = "/assets/images/brand/phuoc-nguyen-store-loader.svg";

  const idempotencyKey =
    typeof crypto !== "undefined" && crypto.randomUUID
      ? crypto.randomUUID()
      : "idemp_" +
        Math.random().toString(36).slice(2) +
        Date.now().toString(36);
  let checkoutSubmissionInFlight = false;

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

  function getMethodDescription(method) {
    const code = String(method?.code || "").toLowerCase();
    if (code === "wallet") {
      if (method.canCover) {
        return "Thanh toán ngay bằng Số dư ví. Đơn hàng kích hoạt tức thì không cần chuyển khoản hay quét mã.";
      }
      return `Số dư ví hiện tại (${formatCurrency(method.balance)}) không đủ thanh toán tổng đơn (${formatCurrency(method.totalAmount)}). Vui lòng nạp thêm vào ví hoặc chọn VietQR.`;
    }
    if (code === "sepay") {
      return "Quét mã QR hoặc chuyển khoản ngân hàng 24/7, hệ thống tự động đối soát theo mã đơn.";
    }
    if (code === "payos") {
      return "Thanh toán qua cổng VietQR Open Banking, xác nhận tự động sau khi giao dịch thành công.";
    }
    if (code === "momo") {
      return "Thanh toán trực tuyến qua ứng dụng Ví điện tử MoMo.";
    }
    return "Thanh toán chuyển khoản ngân hàng VietQR 24/7 đối soát tự động theo mã đơn hàng.";
  }

  function getContainer() {
    return document.getElementById("checkout-content-container");
  }

  function renderError(message, titleText = "Không Thể Tải Trang Thanh Toán") {
    const container = getContainer();
    if (!container) return;
    container.replaceChildren();

    const box = document.createElement("div");
    box.className = "store-state-box";

    box.appendChild(createStateVisual("error"));

    const title = document.createElement("h2");
    title.className = "state-title";
    title.textContent = titleText;
    box.appendChild(title);

    const desc = document.createElement("p");
    desc.className = "state-desc";
    desc.textContent = message || "Vui lòng thử lại sau ít phút.";
    box.appendChild(desc);

    const retryBtn = document.createElement("button");
    retryBtn.type = "button";
    retryBtn.className = "btn btn-primary";
    retryBtn.textContent = "Tải lại trang";
    retryBtn.addEventListener("click", () => window.location.reload());
    box.appendChild(retryBtn);

    container.appendChild(box);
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
    spinner.alt = "Đang kiểm tra giỏ hàng";
    box.appendChild(spinner);

    const desc = document.createElement("p");
    desc.className = "state-desc";
    desc.textContent = "Đang kiểm tra giỏ hàng và phương thức thanh toán...";
    box.appendChild(desc);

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
    title.textContent = "Giỏ Hàng Đang Trống";
    box.appendChild(title);

    const desc = document.createElement("p");
    desc.className = "state-desc";
    desc.textContent =
      "Bạn chưa có sản phẩm nào để đặt hàng. Vui lòng chọn sản phẩm vào giỏ trước khi thanh toán.";
    box.appendChild(desc);

    const shopBtn = document.createElement("a");
    shopBtn.className = "btn btn-primary btn-lg";
    shopBtn.href = "/products.html";
    shopBtn.textContent = "Xem danh mục sản phẩm";
    box.appendChild(shopBtn);

    container.appendChild(box);
  }

  function renderCheckoutForm(cart, methods, currentUser, wallet) {
    const hasAccountItems = (cart.items || []).some(
      (item) =>
        item.category_id === "cat_accounts" ||
        item.category_slug === "accounts" ||
        (item.category_name && item.category_name.toLowerCase().includes("tài khoản")) ||
        (item.product_name && (item.product_name.toLowerCase().includes("acc") || item.product_name.toLowerCase().includes("tài khoản")))
    );
    const container = getContainer();
    if (!container) return;

    container.replaceChildren();

    const availableMethods = Array.isArray(methods) ? [...methods] : [];

    if (wallet) {
      const userBalance = Number(wallet.balance || 0);
      const subtotal = Number(cart.subtotal || 0);
      const canCover = userBalance >= subtotal;

      availableMethods.unshift({
        code: "wallet",
        name: `Số Dư ví (${formatCurrency(userBalance)})`,
        isAutomated: true,
        isDefault: canCover,
        isWallet: true,
        canCover,
        balance: userBalance,
        totalAmount: subtotal,
      });

      if (canCover) {
        availableMethods.forEach((m, idx) => {
          if (idx !== 0) m.isDefault = false;
        });
      }
    }

    const hasUsableMethod = availableMethods.some((method) =>
      method.code === "wallet" ? Boolean(method.canCover) : true
    );
    if (!hasUsableMethod) {
      container.replaceChildren();
      const box = document.createElement("div");
      box.className = "store-state-box";
      const title = document.createElement("h2");
      title.className = "state-title";
      title.textContent = "Thanh Toán Tạm Thời Chưa Khả Dụng";
      const desc = document.createElement("p");
      desc.className = "state-desc";
      desc.textContent = "Cửa hàng chưa cấu hình được cổng thanh toán hợp lệ. Đơn hàng chưa được tạo và tồn kho chưa bị trừ. Vui lòng thử lại sau hoặc liên hệ hỗ trợ.";
      const retry = document.createElement("button");
      retry.type = "button";
      retry.className = "btn btn-primary";
      retry.textContent = "Thử tải lại";
      retry.addEventListener("click", loadCheckout);
      const back = document.createElement("a");
      back.href = "/cart.html";
      back.className = "btn btn-outline";
      back.textContent = "Quay lại giỏ hàng";
      box.append(title, desc, retry, back);
      container.appendChild(box);
      return;
    }

    const defaultIndex = Math.max(
      0,
      availableMethods.findIndex((m) => m.isDefault && (m.code !== "wallet" || m.canCover))
    );

    const layoutGrid = document.createElement("div");
    layoutGrid.className = "checkout-layout-grid";

    // LEFT COLUMN: FORM
    const formCol = document.createElement("div");
    formCol.className = "checkout-form-column";

    const form = document.createElement("form");
    form.id = "checkout-order-form";
    form.className = "checkout-form-card";
    form.noValidate = true;

    const infoSection = document.createElement("div");
    infoSection.className = "form-step-section";
    infoSection.innerHTML = `
      <h2 class="form-step-title">
        <span class="step-badge">1</span> Thông Tin Đặt Hàng &amp; Bàn Giao
      </h2>
      <div class="form-row-grid">
        <div class="form-group">
          <label class="form-label" for="customer-name">Họ và tên người đặt <span class="required-star">*</span></label>
          <input type="text" id="customer-name" class="form-control" autocomplete="name" placeholder="Ví dụ: Nguyễn Văn An" required>
          <span class="form-error-msg" id="err-customer-name"></span>
        </div>
        <div class="form-group">
          <label class="form-label" for="customer-email">Email nhận thông tin đơn <span class="required-star">*</span></label>
          <input type="email" id="customer-email" class="form-control" autocomplete="email" placeholder="Ví dụ: an.nguyen@example.com" required>
          <span class="form-error-msg" id="err-customer-email"></span>
        </div>
      </div>
      <div class="form-row-grid">
        <div class="form-group">
          <label class="form-label" for="customer-phone">Số điện thoại liên hệ (tùy chọn)</label>
          <input type="tel" id="customer-phone" class="form-control" autocomplete="tel" placeholder="Ví dụ: 0912345678">
          <span class="form-hint">Dùng để liên hệ hỗ trợ nhanh khi cần đối soát</span>
        </div>
        <div class="form-group">
          ${hasAccountItems ? `
            <label class="form-label" for="roblox-username">Thông tin nhận bàn giao <span class="required-star">*</span></label>
            <input type="text" id="roblox-username" class="form-control" placeholder="Nhập thông tin cần thiết theo mô tả sản phẩm" required>
            <span class="form-error-msg" id="err-roblox-username"></span>
            <span class="form-hint">Chỉ cần nhập khi sản phẩm yêu cầu thông tin nhận bàn giao</span>
          ` : `
            <label class="form-label" for="roblox-username">Thông tin bổ sung (tùy chọn)</label>
            <input type="text" id="roblox-username" class="form-control" placeholder="Ghi chú thêm về phiên bản hoặc cách nhận file (nếu có)">
            <span class="form-error-msg" id="err-roblox-username"></span>
            <span class="form-hint">Chỉ cung cấp thông tin cần thiết để xử lý đơn hàng</span>
          `}
        </div>
      </div>
      <div class="form-group mt-3">
        <label class="form-label" for="order-note">Ghi chú đơn hàng (tùy chọn)</label>
        <textarea id="order-note" class="form-control form-textarea" rows="2" placeholder="Ghi chú thêm cho đơn hàng (nếu có)..."></textarea>
      </div>
    `;
    form.appendChild(infoSection);

    // Pre-fill authenticated customer info safely
    if (currentUser) {
      const nEl = infoSection.querySelector("#customer-name");
      const eEl = infoSection.querySelector("#customer-email");
      const pEl = infoSection.querySelector("#customer-phone");
      if (nEl && currentUser.full_name) nEl.value = currentUser.full_name;
      if (eEl && currentUser.email) eEl.value = currentUser.email;
      if (pEl && currentUser.phone) pEl.value = currentUser.phone;
    }

    const paymentSection = document.createElement("div");
    paymentSection.className = "form-step-section";

    const payHeading = document.createElement("h2");
    payHeading.className = "form-step-title";
    payHeading.innerHTML = `<span class="step-badge">2</span> Phương Thức Thanh Toán`;
    paymentSection.appendChild(payHeading);

    const payDesc = document.createElement("p");
    payDesc.className = "form-step-desc";
    payDesc.textContent =
      "Đơn hàng được khởi tạo ở trạng thái Chờ thanh toán. Sau khi đặt hàng, bạn sẽ nhận thông tin chuyển khoản kèm mã đơn riêng.";
    paymentSection.appendChild(payDesc);

    const methodsGrid = document.createElement("div");
    methodsGrid.className = "payment-methods-grid";

    availableMethods.forEach((m, idx) => {
      const label = document.createElement("label");
      label.className = `payment-method-card ${
        idx === defaultIndex ? "is-selected" : ""
      }`;

      const radio = document.createElement("input");
      radio.type = "radio";
      radio.name = "payment-method";
      radio.value = m.code;
      radio.checked = idx === defaultIndex;
      radio.className = "payment-radio";

      const body = document.createElement("div");
      body.className = "payment-card-body";

      const title = document.createElement("span");
      title.className = "payment-title";
      title.textContent = m.name;

      const desc = document.createElement("span");
      desc.className = "payment-desc";
      desc.textContent = getMethodDescription(m);

      body.appendChild(title);
      body.appendChild(desc);

      if (m.isWallet && !m.canCover) {
        radio.disabled = true;
        label.classList.add("is-disabled");
      }

      label.appendChild(radio);
      label.appendChild(body);
      methodsGrid.appendChild(label);

      radio.addEventListener("change", () => {
        methodsGrid
          .querySelectorAll(".payment-method-card")
          .forEach((c) => c.classList.remove("is-selected"));
        label.classList.add("is-selected");
      });
    });

    paymentSection.appendChild(methodsGrid);
    form.appendChild(paymentSection);

    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const btn = document.getElementById("btn-submit-order");
      if (btn) handleSubmitOrder(cart, methods, btn);
    });

    formCol.appendChild(form);
    layoutGrid.appendChild(formCol);

    // RIGHT COLUMN: ORDER REVIEW & SUBMIT
    const summaryCol = document.createElement("div");
    summaryCol.className = "checkout-summary-column";

    const reviewCard = document.createElement("div");
    reviewCard.className = "checkout-review-card";

    const reviewTitle = document.createElement("h3");
    reviewTitle.className = "review-card-title";
    reviewTitle.textContent = `Sản Phẩm Đặt Mua (${Number(
      cart.total_items || 0
    )} món)`;
    reviewCard.appendChild(reviewTitle);

    const reviewItemsList = document.createElement("div");
    reviewItemsList.className = "review-items-list";

    cart.items.forEach((item) => {
      const itemRow = document.createElement("div");
      itemRow.className = "review-item-row";

      const thumb = document.createElement("img");
      thumb.className = "review-item-thumb";
      thumb.src = resolveItemThumb(item);
      thumb.alt = item.product_name;
      thumb.onerror = () => {
        thumb.onerror = null;
        thumb.src = PLACEHOLDER_IMG;
      };

      const details = document.createElement("div");
      details.className = "review-item-details";

      const name = document.createElement("span");
      name.className = "review-item-name";
      name.textContent = item.product_name;

      const meta = document.createElement("span");
      meta.className = "review-item-meta";
      meta.textContent = `${item.quantity} × ${formatCurrency(item.price)}`;

      details.appendChild(name);
      details.appendChild(meta);

      const total = document.createElement("span");
      total.className = "review-item-total";
      total.textContent = formatCurrency(item.price * item.quantity);

      itemRow.appendChild(thumb);
      itemRow.appendChild(details);
      itemRow.appendChild(total);
      reviewItemsList.appendChild(itemRow);
    });

    reviewCard.appendChild(reviewItemsList);

    const calcRows = document.createElement("div");
    calcRows.className = "checkout-calc-rows";
    calcRows.innerHTML = `
      <div class="calc-row">
        <span>Tạm tính:</span>
        <span class="calc-val">${formatCurrency(cart.subtotal)}</span>
      </div>
      <div class="calc-row">
        <span>Phí xử lý giao dịch:</span>
        <span class="calc-val text-success">Miễn phí</span>
      </div>
      <hr class="summary-divider">
      <div class="calc-row calc-total-row">
        <span>Tổng thanh toán:</span>
        <span class="calc-total-val">${formatCurrency(cart.subtotal)}</span>
      </div>
    `;
    reviewCard.appendChild(calcRows);

    const submitBtn = document.createElement("button");
    submitBtn.type = "button";
    submitBtn.id = "btn-submit-order";
    submitBtn.className = "btn btn-primary btn-lg btn-block submit-order-btn";
    submitBtn.textContent = "Xác nhận đặt hàng";
    submitBtn.addEventListener("click", () => handleSubmitOrder(cart, methods, submitBtn));
    reviewCard.appendChild(submitBtn);

    const securityNotice = document.createElement("div");
    securityNotice.className = "checkout-security-notice";
    const secText = document.createElement("p");
    secText.textContent =
      "Thông tin đặt hàng được bảo mật và gắn mã tra cứu riêng. Bạn có thể kiểm tra trạng thái đơn hàng bất cứ lúc nào.";
    securityNotice.appendChild(secText);
    reviewCard.appendChild(securityNotice);

    summaryCol.appendChild(reviewCard);
    layoutGrid.appendChild(summaryCol);

    container.appendChild(layoutGrid);
  }

  async function handleSubmitOrder(cart, methods, submitBtn) {
    if (checkoutSubmissionInFlight) return;
    checkoutSubmissionInFlight = true;

    const currentUser = await window.ZevXAuth?.requireAuth?.(
      window.location.pathname + window.location.search
    );
    if (!currentUser) {
      checkoutSubmissionInFlight = false;
      return;
    }

    const hasAccountItems = (cart?.items || []).some(
      (item) =>
        item.category_id === "cat_accounts" ||
        item.category_slug === "accounts" ||
        (item.category_name && item.category_name.toLowerCase().includes("tài khoản")) ||
        (item.product_name && (item.product_name.toLowerCase().includes("acc") || item.product_name.toLowerCase().includes("tài khoản")))
    );
    const nameInput = document.getElementById("customer-name");
    const emailInput = document.getElementById("customer-email");
    const phoneInput = document.getElementById("customer-phone");
    const robloxInput = document.getElementById("roblox-username");
    const noteInput = document.getElementById("order-note");

    const errName = document.getElementById("err-customer-name");
    const errEmail = document.getElementById("err-customer-email");
    const errRoblox = document.getElementById("err-roblox-username");

    [nameInput, emailInput].forEach((el) => {
      if (el) el.removeAttribute("aria-invalid");
    });
    if (errName) errName.textContent = "";
    if (errEmail) errEmail.textContent = "";
    if (errRoblox) errRoblox.textContent = "";

    const customerName = nameInput ? nameInput.value.trim() : "";
    const customerEmail = emailInput ? emailInput.value.trim() : "";
    const customerPhone = phoneInput ? phoneInput.value.trim() : "";
    const robloxUsername = robloxInput ? robloxInput.value.trim() : "";
    const note = noteInput ? noteInput.value.trim() : "";

    let firstInvalid = null;

    if (!customerName) {
      if (errName) errName.textContent = "Vui lòng nhập họ và tên người đặt.";
      if (nameInput) {
        nameInput.setAttribute("aria-invalid", "true");
        firstInvalid = firstInvalid || nameInput;
      }
    }

    if (!customerEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail)) {
      if (errEmail)
        errEmail.textContent = "Vui lòng nhập địa chỉ email hợp lệ.";
      if (emailInput) {
        emailInput.setAttribute("aria-invalid", "true");
        firstInvalid = firstInvalid || emailInput;
      }
    }

    if (hasAccountItems && !robloxUsername) {
      if (errRoblox)
        errRoblox.textContent =
          "Vui lòng nhập thông tin nhận bàn giao theo yêu cầu sản phẩm.";
      if (robloxInput) {
        robloxInput.setAttribute("aria-invalid", "true");
        firstInvalid = firstInvalid || robloxInput;
      }
    }

    if (firstInvalid) {
      checkoutSubmissionInFlight = false;
      firstInvalid.focus();
      window.ZevXNotification.error(
        "Vui lòng kiểm tra lại các trường thông tin bắt buộc."
      );
      return;
    }

    const selectedRadio = document.querySelector(
      'input[name="payment-method"]:checked'
    );
    const paymentMethod = selectedRadio ? selectedRadio.value : "sepay";

    submitBtn.disabled = true;
    submitBtn.textContent = "Đang khởi tạo đơn hàng...";

    let checkoutLoaderToken = null;
    try {
      const payload = {
        customerName,
        customerEmail,
        customerPhone: customerPhone || null,
        shippingAddress: robloxUsername ? `Thông tin nhận file qua email: ${customerEmail} (Thông tin: ${robloxUsername})` : `Thông tin nhận file qua email: ${customerEmail}`,
        note: note || null,
        paymentMethod,
        fromCart: true,
      };

      if (window.ZevXGlobalLoader) {
        checkoutLoaderToken = window.ZevXGlobalLoader.showPageLoader();
      }
      const result = await window.ZevXAPI.createOrder(payload, idempotencyKey);
      const order = result?.order || result?.data?.order || result;
      const accessToken =
        result?.accessToken || result?.data?.accessToken || "";

      if (accessToken && order?.order_code && window.ZevXAPI.saveOrderToken) {
        window.ZevXAPI.saveOrderToken(order.order_code, accessToken);
      }

      window.dispatchEvent(new CustomEvent("zevx:cart-updated"));

      if (paymentMethod === "wallet") {
        submitBtn.textContent = "Đang trừ số dư ví & hoàn tất thanh toán...";
        try {
          await window.ZevXAPI.payOrderWithWallet(order.order_code);
          if (window.ZevXNotification && typeof window.ZevXNotification.success === "function") {
            window.ZevXNotification.success("Thanh toán bằng ví thành công!");
          }
        } catch (payErr) {
          console.warn("Wallet payment failed:", payErr);
          if (window.ZevXNotification && typeof window.ZevXNotification.error === "function") {
            window.ZevXNotification.error(
              "Chưa thể trừ tiền ví: " + (payErr.message || "Vui lòng hoàn tất qua VietQR")
            );
          }
        }
      }

      // Redirect cleanly WITHOUT exposing ?token= in URL query string
      window.location.href = `/order-success.html?code=${encodeURIComponent(
        order.order_code
      )}`;
    } catch (err) {
      if (window.ZevXGlobalLoader) {
        window.ZevXGlobalLoader.hidePageLoader(checkoutLoaderToken || true);
      }
      checkoutSubmissionInFlight = false;
      submitBtn.disabled = false;
      submitBtn.textContent = "Xác nhận đặt hàng";
      window.ZevXNotification.error(
        err.message || "Không thể khởi tạo đơn hàng. Vui lòng thử lại."
      );
    }
  }

  async function loadCheckout() {
    renderLoading();
    try {
      const currentUser = await window.ZevXAuth?.requireAuth?.(
        window.location.pathname + window.location.search
      );
      if (!currentUser) {
        if (window.ZevXAuth?.getAuthStatus?.() === "UNAVAILABLE") {
          renderError("Máy chủ xác thực tạm thời không phản hồi. Vui lòng kiểm tra kết nối mạng và thử lại.", "Lỗi Xác Thực");
        }
        return;
      }

      const [cart, methods] = await Promise.all([
        window.ZevXAPI.getCart(true),
        window.ZevXAPI.getPaymentMethods(),
      ]);

      if (!cart || !cart.items || cart.items.length === 0) {
        renderEmptyCart();
        return;
      }

      let wallet = null;
      if (currentUser && window.ZevXAPI && typeof window.ZevXAPI.getWallet === "function") {
        try {
          const wRes = await window.ZevXAPI.getWallet();
          wallet = wRes?.wallet || null;
        } catch {
          wallet = null;
        }
      }

      renderCheckoutForm(cart, methods, currentUser, wallet);
    } catch (err) {
      const container = getContainer();
      if (!container) return;
      container.replaceChildren();

      const box = document.createElement("div");
      box.className = "store-state-box";

      box.appendChild(createStateVisual("error"));

      const title = document.createElement("h2");
      title.className = "state-title";
      title.textContent = "Không Thể Tải Trang Thanh Toán";
      box.appendChild(title);

      const desc = document.createElement("p");
      desc.className = "state-desc";
      desc.textContent = err.message || "Vui lòng thử lại sau ít phút.";
      box.appendChild(desc);

      const backLink = document.createElement("a");
      backLink.href = "/cart.html";
      backLink.className = "btn btn-primary";
      backLink.textContent = "Quay lại giỏ hàng";
      box.appendChild(backLink);

      container.appendChild(box);
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", loadCheckout);
  } else {
    loadCheckout();
  }
})();
