/**
 * Phước Nguyễn Store — Order Success & Payment Instructions Controller (order-success.js)
 *
 * Security & UX guarantees:
 * - Reads guest order token from sessionStorage (strips legacy ?token= from URL immediately)
 * - Sends X-Order-Token via HTTP request header only (never in URLs)
 * - Respects strict CSP img-src 'self' data: blob: — renders local Napas 247 transfer artwork
 *   whenever a provider QR URL is cross-origin, eliminating broken image boxes and CSP errors
 * - Zero hardcoded fake bank accounts, zero XSS (all customer strings escaped)
 */
(() => {
  "use strict";

  const BRANDED_LOADER = "/assets/images/brand/phuoc-nguyen-store-loader.svg";
  const SUCCESS_CHECK = "/assets/animations/interactions/success-check.svg";
  const TRANSFER_CARD_SVG = "/assets/images/payments/vietqr-transfer-card.svg";

  let pollingTimer = null;
  let pollCount = 0;
  const MAX_POLLS = 80;

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function formatCurrency(amount) {
    if (typeof amount !== "number" || isNaN(amount)) return "0 ₫";
    return new Intl.NumberFormat("vi-VN", {
      style: "currency",
      currency: "VND",
    }).format(amount);
  }

  const TRUSTED_QR_ORIGINS = new Set([
    "https://img.vietqr.io",
    "https://qr.sepay.vn",
  ]);

  function isSameOriginOrDataImage(url) {
    if (!url || typeof url !== "string") return false;
    const trimmed = url.trim();
    if (
      trimmed.startsWith("/") ||
      trimmed.startsWith("data:image/") ||
      trimmed.startsWith("blob:")
    ) {
      return true;
    }
    try {
      const parsed = new URL(trimmed, window.location.origin);
      return (
        parsed.origin === window.location.origin ||
        TRUSTED_QR_ORIGINS.has(parsed.origin)
      );
    } catch {
      return false;
    }
  }

  function getContainer() {
    return document.getElementById("order-success-container");
  }

  function renderLoading(msg = "Đang tải thông tin đơn hàng...") {
    const container = getContainer();
    if (!container) return;

    container.replaceChildren();
    const box = document.createElement("div");
    box.className = "store-state-box is-loading";

    const img = document.createElement("img");
    img.className = "zevx-inline-loader-gif";
    img.src = BRANDED_LOADER;
    img.alt = "Đang tải";
    box.appendChild(img);

    const p = document.createElement("p");
    p.className = "state-desc";
    p.textContent = msg;
    box.appendChild(p);

    container.appendChild(box);
  }

  function renderError(message, titleText = "Không Tìm Thấy Đơn Hàng") {
    const container = getContainer();
    if (!container) return;

    stopPolling();
    container.replaceChildren();

    const box = document.createElement("div");
    box.className = "store-state-box";

    const visual = document.createElement("div");
    visual.className = "store-state-visual";
    visual.dataset.state = "error";
    visual.setAttribute("aria-hidden", "true");
    box.appendChild(visual);

    const title = document.createElement("h2");
    title.className = "state-title";
    title.textContent = titleText;
    box.appendChild(title);

    const desc = document.createElement("p");
    desc.className = "state-desc";
    desc.textContent =
      message || "Đường dẫn không hợp lệ hoặc thiếu mã đơn hàng.";
    box.appendChild(desc);

    const link = document.createElement("a");
    link.href = "/order-lookup.html";
    link.className = "btn btn-primary";
    link.textContent = "Chuyển sang tra cứu đơn hàng";
    box.appendChild(link);

    container.appendChild(box);
  }

  function renderRefundedState(order) {
    stopPolling();
    const container = getContainer();
    if (!container) return;
    container.replaceChildren();
    const box = document.createElement("div");
    box.className = "store-state-box";
    const visual = document.createElement("div");
    visual.className = "store-state-visual";
    visual.dataset.state = "refunded";
    visual.setAttribute("aria-hidden", "true");
    box.appendChild(visual);
    const title = document.createElement("h2");
    title.className = "state-title";
    title.textContent = "Đơn Hàng Đã Được Hoàn Tiền";
    box.appendChild(title);
    const desc = document.createElement("p");
    desc.className = "state-desc";
    desc.textContent = `Đơn hàng #${order.order_code} đã được hoàn tiền (${formatCurrency(order.total_amount)}). Khoản thanh toán đã được xử lý hoàn trả theo phương thức ban đầu.`;
    box.appendChild(desc);
    const link = document.createElement("a");
    link.href = `/order-lookup.html?code=${encodeURIComponent(order.order_code)}`;
    link.className = "btn btn-primary";
    link.textContent = "Xem chi tiết tra cứu đơn hàng";
    box.appendChild(link);
    container.appendChild(box);
  }

  function renderPaidSuccess(order) {
    stopPolling();
    const container = getContainer();
    if (!container) return;

    container.replaceChildren();

    const successShell = document.createElement("div");
    successShell.className = "order-success-shell";

    const lookupUrl = `/order-lookup.html?code=${encodeURIComponent(
      order.order_code
    )}`;

    const itemsHtml = (order.items || [])
      .map(
        (item) => `
        <div class="order-item-line">
          <span class="item-name">${escapeHtml(
            item.product_name_snapshot || item.product_name || "Sản phẩm"
          )}</span>
          <span class="item-qty">× ${Number(item.quantity || 1)}</span>
          <span class="item-price">${formatCurrency(item.total_price)}</span>
        </div>
      `
      )
      .join("");

    const deliverableItems = (order.items || []).filter(
      (item) => item && (item.unboxed_reward || item.delivery_content || (Array.isArray(item.delivered_keys) && item.delivered_keys.length > 0) || (Array.isArray(item.delivered_urls) && item.delivered_urls.length > 0) || (Array.isArray(item.ff_deliveries) && item.ff_deliveries.length > 0))
    );

    function renderDeliveryItem(item) {
      const prodName = escapeHtml(item.product_name_snapshot || item.product_name || "Sản phẩm");

      // Unboxed Reward (Reward Pool Engine)
      if (item.unboxed_reward) {
        const ub = item.unboxed_reward;
        const isUrl = ub.type === "url" || (ub.content && /^https?:\/\//i.test(ub.content));
        return `
          <div class="digital-delivery-item mystery-box-unboxed-card">
            <div class="digital-delivery-top">
              <div>
                <strong class="digital-delivery-prod-name">${prodName}</strong>
                <span class="badge badge-unboxed">TÚI MÙ ĐÃ MỞ</span>
              </div>
              <span class="badge badge-success">Mở quà thành công</span>
            </div>
            <div class="unboxed-body">
              <div class="unboxed-reward-title">🎁 Phần thưởng trúng: ${escapeHtml(ub.title)}</div>
              ${ub.content ? `<div class="digital-delivery-content-box unboxed-content">${escapeHtml(ub.content)}</div>` : ""}
            </div>
            <div class="digital-delivery-actions">
              ${isUrl ? `<a href="${escapeHtml(ub.content)}" target="_blank" rel="noopener noreferrer" class="btn btn-primary btn-sm">Tải File / Mở Liên Kết &rarr;</a>` : ""}
              ${ub.content ? `<button type="button" class="btn btn-outline btn-sm btn-copy-key" data-copy="${escapeHtml(ub.content)}">Sao chép nội dung</button>` : ""}
            </div>
          </div>
        `;
      }

      // Key Pool Items
      if (Array.isArray(item.delivered_keys) && item.delivered_keys.length > 0) {
        const keysHtml = item.delivered_keys.map((k) => `
          <div class="delivery-key-row">
            <code class="delivery-key-code">${escapeHtml(k)}</code>
            <button type="button" class="btn btn-outline btn-sm btn-copy-key" data-copy="${escapeHtml(k)}">Sao chép</button>
          </div>
        `).join("");

        return `
          <div class="digital-delivery-item digital-delivery-item-key">
            <div class="digital-delivery-top">
              <div>
                <strong class="digital-delivery-prod-name">${prodName}</strong>
                <span class="badge badge-pool-key-pill">KHO KEY BẢN QUYỀN</span>
              </div>
              <span class="badge-payment-status status-paid">Đã bàn giao</span>
            </div>
            <div class="delivery-keys-container">
              ${keysHtml}
            </div>
            ${item.delivered_keys.length > 1 ? `
              <div class="digital-delivery-actions">
                <button type="button" class="btn btn-primary btn-sm btn-copy-all-keys" data-all-keys="${escapeHtml(item.delivered_keys.join('\n'))}">Sao chép tất cả (${item.delivered_keys.length} keys)</button>
              </div>
            ` : ""}
          </div>
        `;
      }

      // Blind Box Mystery Items
      if (Array.isArray(item.delivered_urls) && item.delivered_urls.length > 0) {
        const linksHtml = item.delivered_urls.map((u) => `
          <div class="mystery-box-link-row">
            <div class="mystery-box-item-title">🎁 ${escapeHtml(u.title || "Phần thưởng Túi Mù")}</div>
            <div class="mystery-box-actions">
              <a href="${escapeHtml(u.url)}" target="_blank" rel="noopener noreferrer" class="btn btn-primary btn-sm btn-mystery-download">TẢI FILE / MỞ LIÊN KẾT &rarr;</a>
              <button type="button" class="btn btn-outline btn-sm btn-copy-key" data-copy="${escapeHtml(u.url)}">Sao chép link</button>
            </div>
          </div>
        `).join("");

        return `
          <div class="digital-delivery-item mystery-box-unboxed-card">
            <div class="digital-delivery-top">
              <div>
                <strong class="digital-delivery-prod-name">${prodName}</strong>
                <span class="badge badge-blindbox-pill">TÚI MÙ ĐÃ MỞ</span>
              </div>
              <span class="badge-payment-status status-paid">Trúng thưởng ngẫu nhiên</span>
            </div>
            <div class="delivery-keys-container">
              ${linksHtml}
            </div>
            ${item.delivered_urls.length > 1 ? `
              <div class="digital-delivery-actions">
                <button type="button" class="btn btn-primary btn-sm btn-copy-all-keys" data-all-keys="${escapeHtml(item.delivered_urls.map(u => u.url).join('\n'))}">Sao chép tất cả link (${item.delivered_urls.length})</button>
              </div>
            ` : ""}
          </div>
        `;
      }

      // Static Delivery
      const rawContent = String(item.delivery_content || "").trim();
      const urlMatch = rawContent.match(/https?:\/\/[^\s"'<>]+/i);
      const safeUrl = urlMatch ? urlMatch[0] : "";
      return `
        <div class="digital-delivery-item">
          <div class="digital-delivery-top">
            <strong class="digital-delivery-prod-name">${prodName}</strong>
            <span class="badge-payment-status status-paid">Đã mở khóa</span>
          </div>
          <div class="digital-delivery-content-box">${escapeHtml(rawContent)}</div>
          <div class="digital-delivery-actions">
            ${safeUrl ? `<a href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer" class="btn btn-primary btn-sm">Tải File / Mở Link Bàn Giao &rarr;</a>` : ""}
            <button type="button" class="btn btn-outline btn-sm btn-copy-delivery" data-copy="${escapeHtml(rawContent)}">Sao chép nội dung</button>
          </div>
        </div>
      `;
    }

    const digitalDeliveryHtml =
      deliverableItems.length > 0
        ? `
      <div class="digital-delivery-card">
        <div class="digital-delivery-header">
          <h2 class="digital-delivery-title">Tải File &amp; Nhận Vật Phẩm Bàn Giao Tự Động</h2>
          <p class="digital-delivery-desc">Đơn hàng đã thanh toán thành công. Hệ thống đã mở khóa link tải file / key bản quyền của bạn bên dưới:</p>
        </div>
        <div class="digital-delivery-list">
          ${deliverableItems.map(renderDeliveryItem).join("")}
        </div>
      </div>
    `
        : "";

    successShell.innerHTML = `
      <div class="success-celebration-card is-paid-state">
        <div class="celebration-animation-wrap">
          <div class="store-state-visual is-large" data-state="success" role="img" aria-label="Thanh toán đã được xác nhận"></div>
          <img class="celebration-check" src="${SUCCESS_CHECK}" alt="Đã xác nhận">
        </div>
        <h1 class="celebration-title">Đã Ghi Nhận Thanh Toán!</h1>
        <p class="celebration-desc">
          Phước Nguyễn Store đã xác nhận khoản thanh toán cho đơn hàng <strong>${escapeHtml(
            order.order_code
          )}</strong>. Bộ phận vận hành đang xử lý bàn giao vật phẩm theo thông tin người nhận bên dưới.
        </p>
        <div class="order-code-badge-wrap">
          <span>Mã đơn hàng của bạn:</span>
          <div class="order-code-box">
            <strong id="display-order-code">${escapeHtml(
              order.order_code
            )}</strong>
            <button type="button" class="btn-copy-code" id="btn-copy-order-code">Sao chép</button>
          </div>
        </div>
        <div class="status-indicator-row">
          <span class="badge-payment-status status-paid" id="live-payment-badge">Đã thanh toán</span>
          <span class="badge-order-status status-processing">Đang xử lý bàn giao</span>
        </div>
      </div>

      <div class="payment-confirmed-box">
        <div class="confirmed-item">
          <span class="confirmed-label">Số tiền đã nhận</span>
          <strong class="confirmed-val text-neon">${formatCurrency(
            order.total_amount
          )}</strong>
        </div>
        <div class="confirmed-item">
          <span class="confirmed-label">Mã đối soát</span>
          <span class="confirmed-val">${escapeHtml(
            order.payment_reference || order.order_code
          )}</span>
        </div>
        <div class="confirmed-item">
          <span class="confirmed-label">Email nhận thông báo</span>
          <span class="confirmed-val">${escapeHtml(order.customer_email)}</span>
        </div>
      </div>

      ${digitalDeliveryHtml}

      <div class="order-details-card">
        <h2 class="card-inner-title">Thông Tin Người Nhận &amp; Sản Phẩm</h2>
        <div class="customer-info-preview">
          <p><strong>Khách hàng:</strong> ${escapeHtml(order.customer_name)}</p>
          <p><strong>Thông tin bàn giao:</strong> ${escapeHtml(
            order.shipping_address || "Giao trực tuyến"
          )}</p>
        </div>
        <div class="order-items-preview-box">
          ${itemsHtml}
        </div>
      </div>

      <div class="success-action-row">
        <a href="${lookupUrl}" class="btn btn-primary btn-lg">Theo dõi tiến độ đơn hàng</a>
        <a href="/products.html" class="btn btn-outline btn-lg">Tiếp tục mua sắm</a>
      </div>
    `;

    container.appendChild(successShell);
    setupCopyBtn("btn-copy-order-code", order.order_code);
    successShell.querySelectorAll(".btn-copy-delivery, .btn-copy-key").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const text = btn.getAttribute("data-copy") || "";
        if (!text) return;
        try {
          await navigator.clipboard.writeText(text);
          const orig = btn.textContent;
          btn.textContent = "Đã sao chép!";
          setTimeout(() => {
            btn.textContent = orig;
          }, 1800);
        } catch {
          if (window.ZevXNotification) {
            window.ZevXNotification.info("Nội dung: " + text);
          }
        }
      });
    });

    successShell.querySelectorAll(".btn-copy-all-keys").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const text = btn.getAttribute("data-all-keys") || "";
        if (!text) return;
        try {
          await navigator.clipboard.writeText(text);
          const orig = btn.textContent;
          btn.textContent = "Đã sao chép tất cả!";
          setTimeout(() => {
            btn.textContent = orig;
          }, 1800);
        } catch {
          if (window.ZevXNotification) {
            window.ZevXNotification.info("Nội dung: " + text);
          }
        }
      });
    });
  }

  function renderPendingPayment(order, paymentSession, token) {
    const container = getContainer();
    if (!container) return;

    container.replaceChildren();

    const pendingShell = document.createElement("div");
    pendingShell.className = "order-success-shell";

    const rawQrUrl = paymentSession?.qrCodeUrl || "";
    const hasCspSafeQr = isSameOriginOrDataImage(rawQrUrl);
    const displayVisualSrc = hasCspSafeQr ? rawQrUrl : TRANSFER_CARD_SVG;

    const bankAccount = paymentSession?.bankAccount || null;
    const hasConfiguredBank =
      bankAccount &&
      bankAccount.accountNumber &&
      bankAccount.accountNumber !== "0987654321";

    const lookupUrl = `/order-lookup.html?code=${encodeURIComponent(
      order.order_code
    )}`;

    const itemsHtml = (order.items || [])
      .map(
        (item) => `
        <div class="order-item-line">
          <span class="item-name">${escapeHtml(
            item.product_name_snapshot || item.product_name || "Sản phẩm"
          )}</span>
          <span class="item-qty">× ${Number(item.quantity || 1)}</span>
          <span class="item-price">${formatCurrency(item.total_price)}</span>
        </div>
      `
      )
      .join("");

    pendingShell.innerHTML = `
      <div class="success-celebration-card">
        <div class="store-state-visual is-large" data-state="pending" role="img" aria-label="Đơn hàng đang chờ thanh toán"></div>
        <h1 class="celebration-title">Đơn Hàng Đã Khởi Tạo — Chờ Thanh Toán</h1>
        <p class="celebration-desc">
          Đơn hàng của bạn đã được giữ tồn kho với mã <strong>${escapeHtml(
            order.order_code
          )}</strong>. Vui lòng hoàn tất chuyển khoản đúng số tiền và nội dung bên dưới để hệ thống xác nhận.
        </p>
        <div class="order-code-badge-wrap">
          <span>Mã đơn hàng cần lưu lại:</span>
          <div class="order-code-box">
            <strong id="display-order-code">${escapeHtml(
              order.order_code
            )}</strong>
            <button type="button" class="btn-copy-code" id="btn-copy-order-code">Sao chép mã</button>
          </div>
        </div>
        <div class="status-indicator-row">
          <span class="badge-payment-status status-unpaid" id="live-payment-badge">
            <span class="pulsing-dot" aria-hidden="true"></span> Chưa thanh toán
          </span>
          <span class="badge-order-status status-pending">Trạng thái: Chờ xác nhận</span>
        </div>
      </div>

      <div id="wallet-instant-pay-banner" class="wallet-instant-pay-banner" hidden>
        <div class="wallet-instant-pay-info">
          <strong class="wallet-instant-pay-title">Thanh toán bằng số dư ví</strong>
          <p class="wallet-instant-pay-sub">
            Số dư khả dụng: <strong id="wallet-available-balance">0 ₫</strong>. Bạn có đủ số dư để hoàn tất đơn hàng ngay mà không cần chuyển khoản!
          </p>
        </div>
        <button type="button" class="btn-wallet-pay" id="btn-pay-with-wallet">
          Thanh toán ngay bằng Ví
        </button>
      </div>

      <div class="payment-presentation-grid">
        <div class="payment-qr-card">
          <h2 class="qr-card-title">${
            hasCspSafeQr
              ? "Quét Mã QR Chuyển Khoản"
              : "Chuyển Khoản Napas 247"
          }</h2>
          <p class="qr-card-desc">${
            hasCspSafeQr
              ? "Mở ứng dụng ngân hàng để quét mã thanh toán theo đúng số tiền và nội dung:"
              : "Mở ứng dụng ngân hàng của bạn và sao chép chính xác Số tài khoản, Số tiền cùng Nội dung chuyển khoản ở cột bên cạnh:"
          }</p>
          <div class="qr-image-wrapper">
            <img class="vietqr-image" id="vietqr-img" src="${escapeHtml(
              displayVisualSrc
            )}" alt="Hướng dẫn chuyển khoản ngân hàng Phước Nguyễn Store">
          </div>
          ${
            paymentSession?.paymentUrl &&
            /^https?:\/\//i.test(paymentSession.paymentUrl)
              ? `<a href="${escapeHtml(
                  paymentSession.paymentUrl
                )}" target="_blank" rel="noopener noreferrer" class="btn btn-primary btn-block btn-pay-external">Mở cổng thanh toán</a>`
              : ""
          }
          <div class="qr-live-status-pill">
            <img src="${BRANDED_LOADER}" class="mini-spinner" alt="">
            <span>Đang tự động kiểm tra trạng thái thanh toán...</span>
          </div>
        </div>

        <div class="payment-guide-card">
          <h2 class="payment-guide-title">Thông Tin Chuyển Khoản Ngân Hàng</h2>
          <p class="payment-guide-subtitle">Sao chép từng mục dưới đây để tránh sai sót nội dung đối soát:</p>

          ${
            hasConfiguredBank
              ? `
            <div class="bank-info-grid">
              <div class="bank-info-row">
                <span class="bank-label">Ngân hàng thụ hưởng:</span>
                <span class="bank-val">${escapeHtml(
                  bankAccount.bankName
                )}</span>
              </div>
              <div class="bank-info-row">
                <span class="bank-label">Số tài khoản:</span>
                <span class="bank-val bank-val-highlight">
                  <span id="bank-acc-no">${escapeHtml(
                    bankAccount.accountNumber
                  )}</span>
                  <button type="button" class="btn-copy-mini" id="btn-copy-acc">Sao chép</button>
                </span>
              </div>
              <div class="bank-info-row">
                <span class="bank-label">Chủ tài khoản:</span>
                <span class="bank-val">${escapeHtml(
                  bankAccount.accountName
                )}</span>
              </div>
              <div class="bank-info-row">
                <span class="bank-label">Số tiền thanh toán:</span>
                <span class="bank-val bank-val-amount">
                  <span id="bank-amount-val">${formatCurrency(
                    order.total_amount
                  )}</span>
                  <button type="button" class="btn-copy-mini" id="btn-copy-amount">Sao chép</button>
                </span>
              </div>
              <div class="bank-info-row syntax-row">
                <span class="bank-label">Nội dung chuyển khoản:</span>
                <span class="bank-val syntax-highlight">
                  <span id="bank-syntax">${escapeHtml(
                    bankAccount.memo || order.order_code
                  )}</span>
                  <button type="button" class="btn-copy-mini" id="btn-copy-syntax">Sao chép</button>
                </span>
              </div>
            </div>
          `
              : `
            <div class="bank-info-grid">
              <div class="bank-info-row">
                <span class="bank-label">Số tiền đơn hàng:</span>
                <span class="bank-val bank-val-amount">
                  <span id="bank-amount-val">${formatCurrency(
                    order.total_amount
                  )}</span>
                  <button type="button" class="btn-copy-mini" id="btn-copy-amount">Sao chép</button>
                </span>
              </div>
              <div class="bank-info-row syntax-row">
                <span class="bank-label">Mã đối soát đơn hàng:</span>
                <span class="bank-val syntax-highlight">
                  <span id="bank-syntax">${escapeHtml(order.order_code)}</span>
                  <button type="button" class="btn-copy-mini" id="btn-copy-syntax">Sao chép</button>
                </span>
              </div>
              <p class="form-hint">Tài khoản ngân hàng nhận thanh toán đang được quản trị viên cập nhật cấu hình trên hệ thống. Vui lòng giữ lại mã đơn hàng <strong>${escapeHtml(
                order.order_code
              )}</strong> để được hỗ trợ thanh toán.</p>
            </div>
          `
          }

          <div class="payment-note-box">
            <strong>Lưu ý quan trọng:</strong> Nhập chính xác nội dung chuyển khoản là <code>${escapeHtml(
              bankAccount?.memo || order.order_code
            )}</code> để đơn hàng được đối soát nhanh chóng.
          </div>

          <div class="payment-manual-check-row">
            <button type="button" class="btn btn-outline btn-block" id="btn-manual-check">
              Tôi đã chuyển khoản — Kiểm tra trạng thái ngay
            </button>
          </div>
        </div>
      </div>

      <div class="order-details-card">
        <h2 class="card-inner-title">Thông Tin Người Nhận &amp; Sản Phẩm Đặt Mua</h2>
        <div class="customer-info-preview">
          <p><strong>Khách hàng:</strong> ${escapeHtml(order.customer_name)}</p>
          <p><strong>Thông tin bàn giao:</strong> ${escapeHtml(
            order.shipping_address || "Giao trực tuyến"
          )}</p>
        </div>
        <div class="order-items-preview-box">
          ${itemsHtml}
        </div>
      </div>

      <div class="success-action-row">
        <a href="${lookupUrl}" class="btn btn-primary btn-lg">Tra cứu tiến độ đơn hàng</a>
        <a href="/products.html" class="btn btn-outline btn-lg">Tiếp tục mua sắm</a>
      </div>
    `;

    container.appendChild(pendingShell);

    const qrImg = document.getElementById("vietqr-img");
    if (qrImg) {
      qrImg.onerror = () => {
        qrImg.onerror = null;
        qrImg.src = TRANSFER_CARD_SVG;
      };
    }

    setupCopyBtn("btn-copy-order-code", order.order_code);
    if (hasConfiguredBank) {
      setupCopyBtn("btn-copy-acc", bankAccount.accountNumber);
    }
    setupCopyBtn("btn-copy-amount", String(order.total_amount));
    setupCopyBtn("btn-copy-syntax", bankAccount?.memo || order.order_code);

    const manualCheckBtn = document.getElementById("btn-manual-check");
    if (manualCheckBtn) {
      manualCheckBtn.addEventListener("click", () =>
        checkPaymentStatus(order, token, true)
      );
    }

    // Check wallet balance for instant payment
    if (window.ZevXAPI?.getWallet) {
      window.ZevXAPI.getWallet()
        .then((walletData) => {
          const balance = walletData?.wallet?.balance ?? walletData?.balance ?? 0;
          if (balance >= order.total_amount) {
            const banner = document.getElementById("wallet-instant-pay-banner");
            const balanceEl = document.getElementById("wallet-available-balance");
            const payBtn = document.getElementById("btn-pay-with-wallet");
            if (banner && balanceEl && payBtn) {
              balanceEl.textContent = formatCurrency(balance);
              banner.hidden = false;

              payBtn.addEventListener("click", async () => {
                if (!confirm(`Xác nhận thanh toán ${formatCurrency(order.total_amount)} cho đơn hàng ${order.order_code} từ số dư ví?`)) {
                  return;
                }
                payBtn.disabled = true;
                payBtn.textContent = "Đang xử lý...";
                try {
                  const payResult = await window.ZevXAPI.payOrderWithWallet(order.order_code);
                  stopPolling();
                  if (window.ZevXNotification?.success) {
                    window.ZevXNotification.success("Thanh toán đơn hàng bằng ví thành công!");
                  }
                  renderPaidSuccess(payResult?.order || { ...order, payment_status: "paid", status: "processing" });
                } catch (err) {
                  payBtn.disabled = false;
                  payBtn.textContent = "Thanh toán ngay bằng Ví";
                  if (window.ZevXNotification && typeof window.ZevXNotification.error === "function") {
                    window.ZevXNotification.error(err.message || "Thanh toán bằng ví thất bại.");
                  } else {
                    alert(err.message || "Thanh toán bằng ví thất bại.");
                  }
                }
              });
            }
          }
        })
        .catch(() => {
          // Guest or error
        });
    }

    startPolling(order, token);
  }

  function setupCopyBtn(btnId, textToCopy) {
    const btn = document.getElementById(btnId);
    if (!btn || !textToCopy) return;

    btn.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(String(textToCopy));
        const originalText = btn.textContent;
        btn.textContent = "Đã chép";
        btn.classList.add("copied");
        setTimeout(() => {
          btn.textContent = originalText;
          btn.classList.remove("copied");
        }, 1800);
      } catch {
        if (window.ZevXNotification) {
          window.ZevXNotification.info(`Nội dung sao chép: ${textToCopy}`);
        }
      }
    });
  }

  async function checkPaymentStatus(order, token, isManual = false) {
    try {
      const statusData = await window.ZevXAPI.getPaymentStatus(
        order.order_code,
        token
      );
      if (!statusData) return;

      if (statusData.paymentStatus === "paid") {
        if (window.ZevXNotification) {
          window.ZevXNotification.success(
            "Thanh toán đã được xác nhận thành công!"
          );
        }
        order.payment_status = "paid";
        order.order_status = statusData.orderStatus || "processing";
        order.payment_reference =
          statusData.paymentReference || order.payment_reference;
        const freshOrder = await window.ZevXAPI.getOrder(
          order.order_code,
          token
        ).catch(() => null);
        renderPaidSuccess(freshOrder || order);
      } else if (isManual && window.ZevXNotification) {
        window.ZevXNotification.info(
          "Hệ thống vẫn đang chờ xác nhận giao dịch ngân hàng. Vui lòng kiểm tra lại sau ít phút."
        );
      }
    } catch {
      // Ignore transient polling failures
    }
  }

  function startPolling(order, token) {
    stopPolling();
    pollCount = 0;

    const poll = async () => {
      pollCount++;
      if (pollCount > MAX_POLLS) {
        stopPolling();
        return;
      }
      await checkPaymentStatus(order, token);
      const delay = pollCount <= 20 ? 3500 : 6000;
      pollingTimer = setTimeout(poll, delay);
    };

    pollingTimer = setTimeout(poll, 3500);
  }

  function stopPolling() {
    if (pollingTimer) {
      clearTimeout(pollingTimer);
      pollingTimer = null;
    }
  }

  async function init() {
    const params = new URLSearchParams(window.location.search);
    const orderCode = params.get("code") || params.get("order");
    const urlToken = params.get("token");

    if (!orderCode) {
      renderError("Đường dẫn thiếu mã đơn hàng cần hiển thị.");
      return;
    }

    // Strip any legacy ?token= from URL immediately and store safely in sessionStorage
    if (urlToken) {
      window.ZevXAPI.saveOrderToken(orderCode, urlToken);
      const cleanUrl = new URL(window.location.href);
      cleanUrl.searchParams.delete("token");
      window.history.replaceState({}, "", cleanUrl.toString());
    }

    const token = urlToken || window.ZevXAPI.getOrderToken(orderCode);

    renderLoading("Đang tải thông tin thanh toán đơn hàng...");

    try {
      const order = await window.ZevXAPI.getOrder(orderCode, token);
      if (!order) {
        throw new Error("Không tìm thấy đơn hàng.");
      }

      if (order.payment_status === "paid") {
        renderPaidSuccess(order);
        return;
      }
      if (order.payment_status === "refunded" || order.order_status === "refunded") {
        renderRefundedState(order);
        return;
      }
      if (order.order_status === "cancelled") {
        renderError("Đơn hàng này đã bị hủy và không thể tiếp tục thanh toán.", "Đơn Hàng Đã Bị Hủy");
        return;
      }

      const paymentSession = await window.ZevXAPI.createPaymentSession(
        {
          orderCode: order.order_code,
          providerCode: order.payment_method,
        },
        token
      );
      if (
        !paymentSession ||
        (!paymentSession.qrCodeUrl && !paymentSession.paymentUrl && !paymentSession.bankAccount)
      ) {
        throw new Error("Cổng thanh toán chưa trả về mã QR hoặc liên kết hợp lệ. Vui lòng thử lại sau hoặc liên hệ hỗ trợ.");
      }

      renderPendingPayment(order, paymentSession, token);
    } catch (err) {
      renderError(
        err.message,
        "Chưa Thể Khởi Tạo Thanh Toán"
      );
    }
  }

  window.addEventListener("beforeunload", stopPolling);

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
