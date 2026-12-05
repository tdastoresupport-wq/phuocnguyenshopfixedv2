/**
 * Phước Nguyễn Store — Order Lookup Controller (order-lookup.js)
 *
 * Features:
 * - Looks up order via GET /api/v1/orders/:code using X-Order-Token header
 * - Automatically reads saved order token from sessionStorage when available
 * - Strips any legacy ?token= query parameter from browser URL history
 * - Escapes all customer/history strings, zero Unicode emojis, zero developer jargon
 */
(() => {
  "use strict";

  const BRANDED_LOADER = "/assets/images/brand/phuoc-nguyen-store-loader.svg";

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function safeHttpUrl(value) {
    try {
      const parsed = new URL(String(value || "").trim(), window.location.origin);
      return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : "";
    } catch {
      return "";
    }
  }
  function formatCurrency(amount) {
    if (typeof amount !== "number" || isNaN(amount)) return "0 ₫";
    return new Intl.NumberFormat("vi-VN", {
      style: "currency",
      currency: "VND",
    }).format(amount);
  }

  function formatDate(isoString) {
    if (!isoString) return "";
    try {
      return new Date(isoString).toLocaleString("vi-VN", {
        timeZone: "Asia/Ho_Chi_Minh",
        dateStyle: "medium",
        timeStyle: "short",
      });
    } catch {
      return String(isoString);
    }
  }

  function getStatusLabel(status) {
    const map = {
      pending: "Chờ xử lý",
      processing: "Đang xử lý",
      shipping: "Đang bàn giao",
      completed: "Hoàn tất",
      cancelled: "Đã hủy",
      refunded: "Đã hoàn tiền",
    };
    return map[status] || status;
  }

  function getResultContainer() {
    return document.getElementById("order-lookup-result");
  }

  function renderLoading() {
    const container = getResultContainer();
    if (!container) return;

    container.replaceChildren();
    const box = document.createElement("div");
    box.className = "store-state-box is-loading";

    const img = document.createElement("img");
    img.className = "zevx-inline-loader-gif";
    img.src = BRANDED_LOADER;
    img.alt = "Đang tra cứu";
    box.appendChild(img);

    const p = document.createElement("p");
    p.className = "state-desc";
    p.textContent = "Đang kiểm tra thông tin đơn hàng...";
    box.appendChild(p);

    container.appendChild(box);
  }

  function renderError(message, retryFn) {
    const container = getResultContainer();
    if (!container) return;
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
    title.textContent = "Không Thể Kiểm Tra Đơn Hàng";
    box.appendChild(title);
    const desc = document.createElement("p");
    desc.className = "state-desc";
    desc.textContent = message;
    box.appendChild(desc);
    if (retryFn) {
      const retryBtn = document.createElement("button");
      retryBtn.type = "button";
      retryBtn.className = "btn btn-primary btn-sm";
      retryBtn.textContent = "Thử tra cứu lại";
      retryBtn.addEventListener("click", retryFn);
      box.appendChild(retryBtn);
    }
    container.appendChild(box);
  }

  function renderNotFound(message) {
    const container = getResultContainer();
    if (!container) return;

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
    title.textContent = "Không Tìm Thấy Đơn Hàng";
    box.appendChild(title);

    const desc = document.createElement("p");
    desc.className = "state-desc";
    desc.textContent =
      message ||
      "Mã đơn hàng không chính xác hoặc chưa tồn tại. Vui lòng kiểm tra lại định dạng ZX-YYMM-XXXXXX.";
    box.appendChild(desc);

    container.appendChild(box);
  }

  function renderOrderDetails(order) {
    const container = getResultContainer();
    if (!container) return;

    container.replaceChildren();

    const orderShell = document.createElement("div");
    orderShell.className = "order-lookup-details-shell";

    // 1. Timeline Stepper
    const timelineCard = document.createElement("div");
    timelineCard.className = "order-timeline-card";

    const steps = [
      { id: "pending", label: "Tiếp nhận" },
      { id: "processing", label: "Đang xử lý" },
      { id: "shipping", label: "Đang bàn giao" },
      { id: "completed", label: "Hoàn tất" },
    ];

    const currentStatus = order.order_status || "pending";
    const isCancelled =
      currentStatus === "cancelled" || currentStatus === "refunded";

    let currentStepIndex = steps.findIndex((s) => s.id === currentStatus);
    if (currentStepIndex === -1 && !isCancelled) currentStepIndex = 0;

    let stepsHtml = "";
    if (isCancelled) {
      stepsHtml = `
        <div class="timeline-cancelled-notice">
          <span class="cancelled-badge">${escapeHtml(
            getStatusLabel(currentStatus)
          )}</span>
        </div>
      `;
    } else {
      stepsHtml = steps
        .map((step, idx) => {
          let stepClass = "timeline-step";
          if (idx < currentStepIndex) stepClass += " is-done";
          else if (idx === currentStepIndex) stepClass += " is-current";

          return `
            <div class="${stepClass}">
              <div class="step-circle">${idx + 1}</div>
              <div class="step-label">${escapeHtml(step.label)}</div>
            </div>
          `;
        })
        .join('<div class="timeline-connector"></div>');
    }

    timelineCard.innerHTML = `
      <h2 class="timeline-title">Tiến Độ Xử Lý Đơn Hàng</h2>
      <div class="order-timeline-steps">
        ${stepsHtml}
      </div>
    `;
    orderShell.appendChild(timelineCard);

    // 2. Details Card
    const detailsCard = document.createElement("div");
    detailsCard.className = "lookup-info-card";

    const safeOrderStatus = escapeHtml(order.order_status || "pending");
    const safePaymentStatus = escapeHtml(order.payment_status || "unpaid");

    const headerRow = document.createElement("div");
    headerRow.className = "lookup-card-header";
    headerRow.innerHTML = `
      <div>
        <h3 class="order-code-heading">Đơn hàng: ${escapeHtml(
          order.order_code
        )}</h3>
        <span class="order-created-time">Đặt lúc: ${escapeHtml(
          formatDate(order.created_at)
        )}</span>
      </div>
      <div class="order-badges-wrap">
        <span class="badge-status status-${safeOrderStatus}">${escapeHtml(
      getStatusLabel(order.order_status)
    )}</span>
        <span class="badge-payment status-${safePaymentStatus}">${
      order.payment_status === "paid" ? "Đã thanh toán" : "Chưa thanh toán"
    }</span>
      </div>
    `;
    detailsCard.appendChild(headerRow);

    const privacyNotice = document.createElement("div");
    privacyNotice.className = order.is_authenticated_view
      ? "privacy-banner is-verified"
      : "privacy-banner is-masked";
    privacyNotice.textContent = order.is_authenticated_view
      ? "Chế độ xem đầy đủ: Đã xác minh quyền sở hữu đơn hàng."
      : "Chế độ tra cứu công khai: Thông tin cá nhân được che một phần để bảo vệ quyền riêng tư.";
    detailsCard.appendChild(privacyNotice);

    const clientBox = document.createElement("div");
    clientBox.className = "order-meta-grid";
    clientBox.innerHTML = `
      <div class="meta-item">
        <span class="meta-label">Người nhận:</span>
        <span class="meta-value">${escapeHtml(order.customer_name)}</span>
      </div>
      <div class="meta-item">
        <span class="meta-label">Email:</span>
        <span class="meta-value">${escapeHtml(order.customer_email)}</span>
      </div>
      <div class="meta-item">
        <span class="meta-label">Số điện thoại:</span>
        <span class="meta-value">${escapeHtml(
          order.customer_phone || "Không cung cấp"
        )}</span>
      </div>
      <div class="meta-item">
        <span class="meta-label">Phương thức bàn giao:</span>
        <span class="meta-value highlight-game-id">${escapeHtml(
          order.shipping_address || "Giao trực tuyến"
        )}</span>
      </div>
    `;
    detailsCard.appendChild(clientBox);

    const itemsTableWrap = document.createElement("div");
    itemsTableWrap.className = "order-items-table-wrap";

    const rowsHtml = Array.isArray(order.items)
      ? order.items
          .map(
            (item) => `
          <tr>
            <td class="td-prod-name">
              <strong>${escapeHtml(
                item.product_name_snapshot || item.product_name || "Sản phẩm"
              )}</strong>
              ${
                item.product_sku_snapshot
                  ? `<br><small class="text-muted">SKU: ${escapeHtml(
                      item.product_sku_snapshot
                    )}</small>`
                  : ""
              }
            </td>
            <td class="td-price">${formatCurrency(item.unit_price)}</td>
            <td class="td-qty">${Number(item.quantity || 1)}</td>
            <td class="td-total text-right">${formatCurrency(
              item.total_price
            )}</td>
          </tr>
        `
          )
          .join("")
      : "";

    itemsTableWrap.innerHTML = `
      <table class="order-items-table">
        <thead>
          <tr>
            <th>Sản phẩm</th>
            <th>Đơn giá</th>
            <th>SL</th>
            <th class="text-right">Thành tiền</th>
          </tr>
        </thead>
        <tbody>
          ${rowsHtml}
        </tbody>
        <tfoot>
          <tr>
            <td colspan="3" class="text-right"><strong>Tổng thanh toán:</strong></td>
            <td class="text-right total-cell"><strong>${formatCurrency(
              order.total_amount
            )}</strong></td>
          </tr>
        </tfoot>
      </table>
    `;
    detailsCard.appendChild(itemsTableWrap);

    const deliverableItems = Array.isArray(order.items)
      ? order.items.filter((item) => item && (item.delivery_content || (Array.isArray(item.delivered_keys) && item.delivered_keys.length > 0) || (Array.isArray(item.delivered_urls) && item.delivered_urls.length > 0) || (Array.isArray(item.ff_deliveries) && item.ff_deliveries.length > 0)))
      : [];
    if (order.payment_status === "paid" && deliverableItems.length > 0) {
      function renderLookupDeliveryItem(item) {
        const prodName = escapeHtml(item.product_name_snapshot || item.product_name || "Sản phẩm");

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
                <span class="badge-payment status-paid">Đã bàn giao</span>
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

        // Blind Box Items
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
                <span class="badge-payment status-paid">Trúng thưởng ngẫu nhiên</span>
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
              <span class="badge-payment status-paid">Đã mở khóa</span>
            </div>
            <div class="digital-delivery-content-box">${escapeHtml(rawContent)}</div>
            <div class="digital-delivery-actions">
              ${safeUrl ? `<a href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer" class="btn btn-primary btn-sm">Tải File / Mở Link Bàn Giao &rarr;</a>` : ""}
              <button type="button" class="btn btn-outline btn-sm btn-copy-delivery" data-copy="${escapeHtml(rawContent)}">Sao chép nội dung</button>
            </div>
          </div>
        `;
      }

      const deliveryCard = document.createElement("div");
      deliveryCard.className = "digital-delivery-card";
      deliveryCard.innerHTML = `
        <div class="digital-delivery-header">
          <h4 class="digital-delivery-title">Tải File &amp; Nhận Vật Phẩm Bàn Giao Tự Động</h4>
          <p class="digital-delivery-desc">Đơn hàng đã thanh toán thành công. Bạn có thể tải file hoặc sao chép nội dung bàn giao bên dưới:</p>
        </div>
        <div class="digital-delivery-list">
          ${deliverableItems.map(renderLookupDeliveryItem).join("")}
        </div>
      `;
      detailsCard.appendChild(deliveryCard);
    }

    // Render Service Jobs Progress if any
    if (Array.isArray(order.service_jobs) && order.service_jobs.length > 0) {
      const srvBox = document.createElement("div");
      srvBox.className = "order-service-progress-box";

      const FULFILLMENT_VN = {
        awaiting_payment: "Chờ thanh toán",
        queued: "Hàng đợi chờ làm",
        assigned: "Đã phân công nhân sự",
        in_progress: "Đang tiến hành cày",
        waiting_customer: "Chờ phản hồi từ khách",
        on_hold: "Tạm giữ / Xem xét",
        completed: "Đã hoàn thành bàn giao",
        cancelled: "Đã hủy",
      };

      srvBox.innerHTML = `
        <h4 class="srv-job-heading">Tiến Độ Dịch Vụ Cày Thuê</h4>
        ${order.service_jobs.map(job => `
          <div class="srv-job-card">
            <div class="srv-job-header">
              <strong>${escapeHtml(job.service_name_snapshot || "Dịch vụ")}</strong>
              <span class="badge srv-job-badge">
                ${FULFILLMENT_VN[job.fulfillment_status] || escapeHtml(job.fulfillment_status)}
              </span>
            </div>
            ${job.package_name_snapshot ? `<div class="srv-job-pkg">Gói: <strong>${escapeHtml(job.package_name_snapshot)}</strong></div>` : ""}
            ${job.public_notes ? `<div class="srv-job-note"><strong>Thông báo từ kỹ thuật:</strong> ${escapeHtml(job.public_notes)}</div>` : ""}
            ${safeHttpUrl(job.completion_proof_url) ? `<div class="srv-job-proof"><a href="${escapeHtml(safeHttpUrl(job.completion_proof_url))}" target="_blank" rel="noopener noreferrer" class="btn btn-outline btn-xs srv-job-proof-link">Xem ảnh bằng chứng hoàn thành &rarr;</a></div>` : ""}
            
            ${Array.isArray(job.history) && job.history.length > 0 ? `
              <div class="srv-job-history">
                <div class="srv-job-history-title">Lịch sử tiến độ:</div>
                ${job.history.map(h => `
                  <div class="srv-job-history-item">
                    <span class="srv-job-history-time">${formatDate(h.created_at)}</span>: <strong>${FULFILLMENT_VN[h.new_status] || escapeHtml(h.new_status || "")}</strong> ${h.note ? `- ${escapeHtml(h.note)}` : ""}
                  </div>
                `).join("")}
              </div>
            ` : ""}
          </div>
        `).join("")}
      `;
      detailsCard.appendChild(srvBox);
    }


    if (Array.isArray(order.history) && order.history.length > 0) {
      const historyBox = document.createElement("div");
      historyBox.className = "order-history-timeline-box";
      historyBox.innerHTML = `
        <h4 class="history-title">Lịch Sử Cập Nhật Đơn Hàng</h4>
        <div class="history-events-list">
          ${order.history
            .map(
              (h) => `
            <div class="history-event-item">
              <span class="history-time">${escapeHtml(
                formatDate(h.created_at)
              )}</span>
              <span class="history-status">${escapeHtml(
                getStatusLabel(h.new_status || h.to_status || "")
              )}</span>
              <span class="history-note">${escapeHtml(
                h.note || h.notes || ""
              )}</span>
            </div>
          `
            )
            .join("")}
        </div>
      `;
      detailsCard.appendChild(historyBox);
    }

    orderShell.appendChild(detailsCard);
    container.appendChild(orderShell);
    orderShell.querySelectorAll(".btn-copy-delivery, .btn-copy-key").forEach((btn) => {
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

    orderShell.querySelectorAll(".btn-copy-all-keys").forEach((btn) => {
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

  async function performLookup(orderCode, accessToken) {
    if (!orderCode) return;
    renderLoading();

    try {
      const resolvedToken =
        accessToken || window.ZevXAPI.getOrderToken(orderCode);
      if (accessToken) {
        window.ZevXAPI.saveOrderToken(orderCode, accessToken);
      }
      const order = await window.ZevXAPI.getOrder(orderCode, resolvedToken);
      if (!order) {
        renderNotFound("Không tìm thấy đơn hàng với mã đã nhập.");
        return;
      }
      renderOrderDetails(order);
    } catch (err) {
      if (err.status === 404 || err.code === "NOT_FOUND") {
        renderNotFound(err.message || "Không tìm thấy thông tin đơn hàng.");
      } else {
        renderError(err.message || "Kết nối mạng hoặc máy chủ gián đoạn khi kiểm tra đơn hàng.", () => performLookup(orderCode, accessToken));
      }
    }
  }

  function init() {
    const form = document.getElementById("order-lookup-form");
    const codeInput = document.getElementById("lookup-order-code");
    const tokenInput = document.getElementById("lookup-access-token");

    const params = new URLSearchParams(window.location.search);
    const initialCode = params.get("code") || "";
    const initialToken = params.get("token") || "";

    if (initialToken && initialCode) {
      window.ZevXAPI.saveOrderToken(initialCode, initialToken);
      const cleanUrl = new URL(window.location.href);
      cleanUrl.searchParams.delete("token");
      window.history.replaceState({}, "", cleanUrl.toString());
    }

    if (initialCode) {
      if (codeInput) codeInput.value = initialCode;
      const savedToken =
        initialToken || window.ZevXAPI.getOrderToken(initialCode) || "";
      if (tokenInput && savedToken) tokenInput.value = savedToken;
      performLookup(initialCode, savedToken);
    }

    if (form) {
      form.addEventListener("submit", (e) => {
        e.preventDefault();
        const code = codeInput ? codeInput.value.trim() : "";
        const token = tokenInput ? tokenInput.value.trim() : "";

        if (!code) {
          window.ZevXNotification.error("Vui lòng nhập mã đơn hàng cần tra cứu.");
          if (codeInput) codeInput.focus();
          return;
        }

        const newUrl = new URL(window.location.href);
        newUrl.searchParams.set("code", code);
        newUrl.searchParams.delete("token");
        window.history.replaceState({}, "", newUrl.toString());

        performLookup(code, token);
      });
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
