/**
 * Phước Nguyễn Store — Account Order Detail Controller (order-detail.js)
 *
 * Protected customer order detail view:
 * - Enforces ZevXAuth.requireAuth()
 * - Zero inline styles (CSP-compliant utility classes)
 * - Escapes all user/order strings to prevent XSS
 */
(() => {
  "use strict";

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function formatVnd(amount) {
    return Number(amount || 0).toLocaleString("vi-VN") + " ₫";
  }

  function formatDate(isoStr) {
    if (!isoStr) return "--";
    try {
      const d = new Date(isoStr);
      return d.toLocaleDateString("vi-VN", {
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      });
    } catch {
      return String(isoStr);
    }
  }

  function getOrderStatusBadge(status) {
    const map = {
      pending: { label: "Chờ xử lý", class: "badge-warning" },
      processing: { label: "Đang chuẩn bị", class: "badge-info" },
      shipping: { label: "Đang bàn giao", class: "badge-primary" },
      completed: { label: "Hoàn tất", class: "badge-success" },
      cancelled: { label: "Đã hủy", class: "badge-danger" },
      refunded: { label: "Đã hoàn tiền", class: "badge-secondary" },
    };
    const s = map[status] || { label: escapeHtml(status), class: "badge-secondary" };
    return `<span class="badge ${s.class}">${s.label}</span>`;
  }

  function getPaymentStatusBadge(status) {
    const map = {
      unpaid: { label: "Chưa thanh toán", class: "badge-warning" },
      paid: { label: "Đã thanh toán", class: "badge-success" },
      refunded: { label: "Đã hoàn tiền", class: "badge-secondary" },
      failed: { label: "Thất bại", class: "badge-danger" },
    };
    const s = map[status] || { label: escapeHtml(status), class: "badge-secondary" };
    return `<span class="badge ${s.class}">${s.label}</span>`;
  }

  function renderStatusTimeline(currentStatus) {
    if (currentStatus === "cancelled") {
      return `
        <div class="status-alert-box alert-cancelled">
          <strong>Đơn hàng này đã bị hủy.</strong>
          <span>Nếu bạn cần hỗ trợ đối soát thanh toán, vui lòng liên hệ bộ phận hỗ trợ kèm mã đơn hàng.</span>
        </div>
      `;
    }

    if (currentStatus === "refunded") {
      return `
        <div class="status-alert-box alert-refunded">
          <strong>Đơn hàng này đã được hoàn tiền.</strong>
          <span>Khoản thanh toán đã được xử lý hoàn trả theo phương thức ban đầu.</span>
        </div>
      `;
    }

    const steps = [
      { key: "pending", label: "Tiếp nhận", desc: "Đã tạo đơn" },
      { key: "processing", label: "Chuẩn bị", desc: "Đang xử lý vật phẩm" },
      { key: "shipping", label: "Đang giao", desc: "Bàn giao trong game" },
      { key: "completed", label: "Hoàn tất", desc: "Đã bàn giao xong" },
    ];

    const stepOrder = ["pending", "processing", "shipping", "completed"];
    const currentIndex = stepOrder.indexOf(currentStatus);

    let html = `<div class="order-progress-stepper">`;
    steps.forEach((step, idx) => {
      let stateClass = "future";
      if (idx < currentIndex) stateClass = "completed";
      else if (idx === currentIndex) stateClass = "active";

      html += `
        <div class="progress-step-item ${stateClass}">
          <div class="step-indicator">
            <span class="step-num">${idx + 1}</span>
          </div>
          <div class="step-meta">
            <span class="step-title">${step.label}</span>
            <span class="step-desc">${step.desc}</span>
          </div>
        </div>
      `;
    });
    html += `</div>`;
    return html;
  }

  async function initOrderDetail() {
    if (!window.ZevXAuth) return;

    const redirectUrl =
      "/login.html?redirect=" +
      encodeURIComponent(window.location.pathname + window.location.search);
    const user = await window.ZevXAuth.requireAuth(redirectUrl);
    if (!user) return;

    const sidebarContainer = document.getElementById("account-sidebar-container");
    if (sidebarContainer && window.ZevXAccount) {
      sidebarContainer.replaceChildren(
        window.ZevXAccount.renderSidebar(user, "orders")
      );
    }

    const container = document.getElementById("order-detail-container");
    const params = new URLSearchParams(window.location.search);
    const orderCode = params.get("code");

    if (!orderCode) {
      if (container) {
        container.innerHTML = `
          <div class="empty-state-box">
            <div class="store-state-visual" data-state="empty" aria-hidden="true"></div>
            <p class="empty-state-title">Thiếu mã đơn hàng</p>
            <p class="empty-state-desc">Đường dẫn không chứa thông tin mã đơn hàng hợp lệ.</p>
            <a href="/orders.html" class="btn btn-primary btn-sm">&larr; Quay lại lịch sử đơn hàng</a>
          </div>
        `;
      }
      return;
    }

    try {
      const rawRes = await window.ZevXAPI.getMyOrder(orderCode);
      const order = rawRes?.order || rawRes;
      if (!order) {
        throw new Error("Không tìm thấy đơn hàng.");
      }

      const items = order.items || [];
      const history = order.history || [];

      const itemsHtml = items
        .map(
          (item) => `
          <div class="order-item-row">
            <div class="order-item-info">
              <span class="order-item-name">${escapeHtml(
                item.product_name || item.product_name_snapshot || "Sản phẩm"
              )}</span>
              ${
                item.product_sku
                  ? `<span class="order-item-sku">SKU: ${escapeHtml(
                      item.product_sku
                    )}</span>`
                  : ""
              }
            </div>
            <div class="order-item-qty">&times;${Number(item.quantity || 1)}</div>
            <div class="order-item-price">${formatVnd(item.unit_price)}</div>
            <div class="order-item-total"><strong class="text-accent">${formatVnd(
              item.total_price
            )}</strong></div>
          </div>
        `
        )
        .join("");

      const deliverableItems = items.filter(
        (item) => item && (item.unboxed_reward || item.delivery_content || (Array.isArray(item.delivered_keys) && item.delivered_keys.length > 0) || (Array.isArray(item.delivered_urls) && item.delivered_urls.length > 0) || (Array.isArray(item.ff_deliveries) && item.ff_deliveries.length > 0))
      );

      function renderOrderDetailDeliveryItem(item) {
        const prodName = escapeHtml(item.product_name || item.product_name_snapshot || "Sản phẩm");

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
                <span class="badge badge-success">Đã bàn giao</span>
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
                <span class="badge badge-success">Trúng thưởng ngẫu nhiên</span>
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
        const urlMatch = rawContent.match(/^https?:\/\/[^\s"'<>]+/i);
        const safeUrl = urlMatch ? urlMatch[0] : "";
        return `
          <div class="digital-delivery-item">
            <div class="digital-delivery-top">
              <strong class="digital-delivery-prod-name">${prodName}</strong>
              <span class="badge badge-success">Đã mở khóa</span>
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
        order.payment_status === "paid" && deliverableItems.length > 0
          ? `
          <div class="digital-delivery-card">
            <div class="digital-delivery-header">
              <h2 class="digital-delivery-title">Tải File &amp; Nhận Vật Phẩm Bàn Giao Tự Động</h2>
              <p class="digital-delivery-desc">Đơn hàng đã thanh toán. Bạn có thể tải file hoặc sao chép thông tin bàn giao bên dưới:</p>
            </div>
            <div class="digital-delivery-list">
              ${deliverableItems.map(renderOrderDetailDeliveryItem).join("")}
            </div>
          </div>
        `
          : "";

      // Render Service Jobs if any
      let serviceJobsHtml = "";
      if (Array.isArray(order.service_jobs) && order.service_jobs.length > 0) {
        const FULFILLMENT_VN = {
          awaiting_payment: "Chờ thanh toán",
          queued: "Hàng đợi chờ làm",
          assigned: "Đã phân công nhân sự",
          in_progress: "Đang tiến hành cày",
          waiting_customer: "Chờ phản hồi từ khách",
          on_hold: "Tạm giữ",
          completed: "Đã hoàn tất bàn giao",
          cancelled: "Đã hủy",
        };
        serviceJobsHtml = `
          <div class="account-card mt-6">
            <div class="account-card-header">
              <h3 class="account-card-title">Tiến Độ Dịch Vụ Cày Thuê</h3>
            </div>
            <div class="srv-job-list-pad">
              ${order.service_jobs.map(job => {
                const hasSafeProof = job.completion_proof_url && /^https?:\/\//i.test(job.completion_proof_url);
                return `
                  <div class="srv-job-card">
                    <div class="srv-job-header">
                      <strong>${escapeHtml(job.service_name_snapshot || "Dịch vụ")}</strong>
                      <span class="badge badge-info">${FULFILLMENT_VN[job.fulfillment_status] || escapeHtml(job.fulfillment_status)}</span>
                    </div>
                    ${job.package_name_snapshot ? `<div class="text-sm text-muted">Gói: ${escapeHtml(job.package_name_snapshot)}</div>` : ""}
                    ${job.public_notes ? `<div class="srv-job-note">${escapeHtml(job.public_notes)}</div>` : ""}
                    ${hasSafeProof ? `<div class="srv-job-proof"><a href="${escapeHtml(job.completion_proof_url)}" target="_blank" rel="noopener noreferrer" class="btn btn-outline btn-xs">Xem bằng chứng bàn giao &rarr;</a></div>` : ""}
                  </div>
                `;
              }).join("")}
            </div>
          </div>
        `;
      }

      const historyHtml =
        history.length > 0
          ? `
            <div class="account-card mt-6">
              <div class="account-card-header">
                <h3 class="account-card-title">Nhật Ký Trạng Thái Đơn Hàng</h3>
              </div>
              <ul class="order-history-timeline">
                ${history
                  .map(
                    (h) => `
                  <li class="history-item">
                    <span class="history-bullet"></span>
                    <div class="history-content">
                      <div class="history-header">
                        <strong class="history-status">${getOrderStatusBadge(
                          h.to_status || h.new_status
                        )}</strong>
                        <span class="history-time text-muted text-sm">${escapeHtml(
                          formatDate(h.created_at)
                        )}</span>
                      </div>
                      ${
                        h.notes || h.note
                          ? `<p class="history-notes">${escapeHtml(
                              h.notes || h.note
                            )}</p>`
                          : ""
                      }
                    </div>
                  </li>
                `
                  )
                  .join("")}
              </ul>
            </div>
          `
          : "";

      container.innerHTML = `
        <div class="order-detail-header-card">
          <div class="order-header-actions">
            <a href="/orders.html" class="btn btn-outline btn-sm">&larr; Lịch sử đơn hàng</a>
            ${
              order.payment_status === "unpaid" &&
              order.order_status !== "cancelled"
                ? `<a href="/order-success.html?code=${encodeURIComponent(
                    order.order_code
                  )}" class="btn btn-primary btn-sm">&#128179; Thanh toán ngay (VietQR / Ví)</a>`
                : ""
            }
          </div>
          <div class="order-title-row">
            <div>
              <span class="order-eyebrow">Chi tiết đơn hàng</span>
              <h1 class="order-main-code">${escapeHtml(order.order_code)}</h1>
              <span class="order-created-time text-muted">Đặt lúc: ${escapeHtml(
                formatDate(order.created_at)
              )}</span>
            </div>
            <div class="order-badges-wrap">
              ${getPaymentStatusBadge(order.payment_status)}
              ${getOrderStatusBadge(order.order_status)}
            </div>
          </div>
        </div>

        ${
          order.payment_status === "unpaid" &&
          order.order_status !== "cancelled"
            ? `
        <div class="status-alert-box alert-warning mb-4">
          <div class="order-unpaid-cta-inner">
            <div class="order-unpaid-cta-text">
              <strong>Đơn hàng đang chờ thanh toán (${formatVnd(order.total_amount)})</strong>
              <p>Vui lòng hoàn tất thanh toán qua VietQR tự động hoặc số dư ví để đơn hàng được kích hoạt và bàn giao tự động.</p>
            </div>
            <a href="/order-success.html?code=${encodeURIComponent(
              order.order_code
            )}" class="btn btn-primary btn-sm">Thanh toán ngay &rarr;</a>
          </div>
        </div>
        `
            : ""
        }

        <div class="account-card">
          ${renderStatusTimeline(order.order_status)}
        </div>

        ${digitalDeliveryHtml}

        <div class="account-card">
          <div class="account-card-header">
            <h2 class="account-card-title">Danh Sách Sản Phẩm</h2>
          </div>
          <div class="order-items-list">
            ${itemsHtml}
          </div>
          <div class="order-summary-block">
            <div class="summary-line">
              <span>Tạm tính:</span>
              <span>${formatVnd(order.total_amount)}</span>
            </div>
            <div class="summary-line summary-total">
              <span>Tổng thanh toán:</span>
              <strong class="text-accent">${formatVnd(
                order.total_amount
              )}</strong>
            </div>
          </div>
        </div>

        <div class="account-grid-2col">
          <div class="account-card">
            <div class="account-card-header">
              <h3 class="account-card-title">Thông Tin Người Nhận</h3>
            </div>
            <div class="order-info-specs">
              <div class="spec-row">
                <span class="spec-label">Họ và tên:</span>
                <span class="spec-value">${escapeHtml(
                  order.customer_name || "--"
                )}</span>
              </div>
              <div class="spec-row">
                <span class="spec-label">Email:</span>
                <span class="spec-value">${escapeHtml(
                  order.customer_email || "--"
                )}</span>
              </div>
              <div class="spec-row">
                <span class="spec-label">Số điện thoại:</span>
                <span class="spec-value">${escapeHtml(
                  order.customer_phone || "Không cung cấp"
                )}</span>
              </div>
              <div class="spec-row">
                <span class="spec-label">Ghi chú / Game ID:</span>
                <span class="spec-value">${escapeHtml(
                  order.shipping_address || order.notes || "Không có ghi chú"
                )}</span>
              </div>
            </div>
          </div>

          <div class="account-card">
            <div class="account-card-header">
              <h3 class="account-card-title">Chi Tiết Thanh Toán</h3>
            </div>
            <div class="order-info-specs">
              <div class="spec-row">
                <span class="spec-label">Phương thức:</span>
                <span class="spec-value">${escapeHtml(
                  (order.payment_method || "sepay").toUpperCase()
                )}</span>
              </div>
              <div class="spec-row">
                <span class="spec-label">Trạng thái:</span>
                <span class="spec-value">${getPaymentStatusBadge(
                  order.payment_status
                )}</span>
              </div>
              <div class="spec-row">
                <span class="spec-label">Mã đối soát:</span>
                <span class="spec-value text-muted">${escapeHtml(
                  order.payment_reference || "Đang chờ đối soát"
                )}</span>
              </div>
              <div class="spec-row">
                <span class="spec-label">Tiền tệ:</span>
                <span class="spec-value">${escapeHtml(
                  order.currency || "VND"
                )}</span>
              </div>
            </div>
          </div>
        </div>

        ${serviceJobsHtml}
        ${historyHtml}
      `;

      container.querySelectorAll(".btn-copy-delivery, .btn-copy-key").forEach((btn) => {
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

      container.querySelectorAll(".btn-copy-all-keys").forEach((btn) => {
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
    } catch (err) {
      if (container) {
        container.innerHTML = `
          <div class="empty-state-box">
            <div class="store-state-visual" data-state="error" aria-hidden="true"></div>
            <p class="empty-state-title">Không thể tải thông tin đơn hàng</p>
            <p class="empty-state-desc">${escapeHtml(
              err.message ||
                "Đơn hàng không tồn tại hoặc bạn không có quyền truy cập."
            )}</p>
            <a href="/orders.html" class="btn btn-primary btn-sm">&larr; Quay lại danh sách đơn hàng</a>
          </div>
        `;
      }
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initOrderDetail);
  } else {
    initOrderDetail();
  }
})();
