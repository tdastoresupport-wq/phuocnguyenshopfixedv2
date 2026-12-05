import { initSellerAuthGuard, fetchSellerApi, formatCurrency, formatDate, showSellerToast, escapeHtml, sanitizeImageUrl } from "/seller/assets/js/seller-common.js";

let orderCode = "";
let orderData = null;
let pollTimer = null;
let pollAttempts = 0;
const MAX_POLLS = 120; // Tối đa ~10 phút (120 * 5 giây)

window.addEventListener("beforeunload", () => {
  stopPaymentPolling();
});

function toSafeMediaUrl(rawUrl, fallback = "") {
  return sanitizeImageUrl(rawUrl, fallback);
}

document.addEventListener("DOMContentLoaded", async () => {
  const auth = await initSellerAuthGuard();
  if (!auth) return;

  const urlParams = new URLSearchParams(window.location.search);
  orderCode = urlParams.get("code") || "";
  if (!orderCode) {
    alert("Thiếu mã đơn hàng sỉ.");
    window.location.href = "/seller/orders.html";
    return;
  }

  await loadOrderDetail();
});

async function loadOrderDetail() {
  try {
    const res = await fetchSellerApi(`/api/v1/seller/orders/${encodeURIComponent(orderCode)}`);
    orderData = res?.data;
    if (!orderData) throw new Error("Không tìm thấy đơn hàng sỉ.");

    renderOrderDetail();

    // If unpaid, load payment session and poll for confirmation
    if (orderData.payment_status === "unpaid" && orderData.order_status !== "cancelled") {
      loadPaymentSession();
      startPaymentPolling();
    } else {
      stopPaymentPolling();
    }
  } catch (err) {
    document.getElementById("order-main-container").innerHTML = `
      <div class="seller-panel-error">
        <p>${escapeHtml(err.message || "Không thể tải chi tiết đơn hàng")}</p>
        <a href="/seller/orders.html" class="seller-btn seller-btn-secondary">Quay lại danh sách</a>
      </div>
    `;
  }
}

function renderOrderDetail() {
  const o = orderData;
  const isPaid = o.payment_status === "paid";
  const isCancelled = o.order_status === "cancelled";

  document.getElementById("order-code-title").textContent = o.order_code;
  document.getElementById("order-created-date").textContent = `Đặt ngày: ${formatDate(o.created_at)}`;

  const statusWrap = document.getElementById("order-status-badge-wrap");
  statusWrap.innerHTML = `
    <span class="seller-tag ${isPaid ? 'seller-tag-paid' : (isCancelled ? 'seller-tag-cancelled' : 'seller-tag-unpaid')}">
      ${isPaid ? 'Đã thanh toán' : (isCancelled ? 'Đã hủy đơn' : 'Chờ thanh toán')}
    </span>
    <span class="seller-tag seller-tag-paid seller-tag-adjacent">
      ${escapeHtml(o.order_status)}
    </span>
  `;

  // Render items table
  const itemsTbody = document.getElementById("order-items-tbody");
  if (itemsTbody) {
    itemsTbody.innerHTML = (o.items || []).map(it => {
      let tierNote = "";
      if (it.price_tier) {
        tierNote = `<span class="seller-tier-note-block">Áp dụng bậc: ${it.price_tier.min_quantity}+ SP</span>`;
      }
      return `
        <tr>
          <td>
            <strong class="seller-item-name">${escapeHtml(it.product_name_snapshot || it.name)}</strong>
            <div class="seller-item-meta">SKU: ${escapeHtml(it.product_sku_snapshot || it.sku || '—')}</div>
          </td>
          <td><strong>${Number(it.quantity).toLocaleString("vi-VN")}</strong></td>
          <td>
            ${formatCurrency(it.unit_price)}
            ${tierNote}
          </td>
          <td><strong class="seller-price-accent">${formatCurrency(it.total_price)}</strong></td>
        </tr>
      `;
    }).join("");
  }

  document.getElementById("val-subtotal").textContent = formatCurrency(o.subtotal || o.total_amount);
  document.getElementById("val-total").textContent = formatCurrency(o.total_amount);

  // Render Vault or Payment Section
  const actionContainer = document.getElementById("order-action-section");
  if (isPaid) {
    renderDeliveredVault(actionContainer);
  } else if (!isCancelled) {
    renderUnpaidSection(actionContainer);
  } else {
    actionContainer.innerHTML = `
      <div class="seller-card seller-card-cancelled">
        <p class="seller-card-cancelled-text">Đơn hàng sỉ này đã bị hủy. Toàn bộ license keys đang giữ đã được giải phóng trở lại kho hàng.</p>
      </div>
    `;
  }
}

function renderDeliveredVault(container) {
  const items = orderData.items || [];
  let allKeys = [];

  let deliveredHtml = items.map((it, idx) => {
    const keys = it.delivered_keys || [];
    allKeys.push(...keys);

    const keysText = keys.length > 0 
      ? keys.join("\n") 
      : (it.delivery_content || "[Nội dung bàn giao đã được gửi]");

    return `
      <div class="seller-vault-item">
        <div class="seller-vault-head">
          <strong class="seller-vault-name">${escapeHtml(it.product_name_snapshot || it.name)} (${keys.length} keys)</strong>
          <button type="button" class="seller-btn seller-btn-secondary seller-btn-sm btn-copy-item-keys" data-text="${escapeHtml(keysText)}">
            Sao chép mục này
          </button>
        </div>
        <div class="seller-vault-content">${escapeHtml(keysText)}</div>
      </div>
    `;
  }).join("");

  container.innerHTML = `
    <div class="seller-card seller-card-highlight">
      <div class="seller-vault-panel-head">
        <div>
          <h3 class="seller-vault-title">Kho Bàn Giao Hàng Số (Decrypted Vault)</h3>
          <p class="seller-vault-subtitle">Đơn hàng đã được xác nhận thanh toán an toàn. Bạn có thể sao chép hoặc tải tệp TXT.</p>
        </div>
        <div class="seller-actions-row">
          <button type="button" id="btn-copy-all-keys" class="seller-btn seller-btn-primary">Sao chép tất cả Keys</button>
          <button type="button" id="btn-download-txt" class="seller-btn seller-btn-secondary">Tải file TXT</button>
        </div>
      </div>

      ${deliveredHtml}
    </div>
  `;

  // Copy buttons listeners
  document.getElementById("btn-copy-all-keys")?.addEventListener("click", () => {
    navigator.clipboard.writeText(allKeys.join("\n"));
    showSellerToast(`Đã sao chép ${allKeys.length} license keys vào clipboard!`, "success");
  });

  document.getElementById("btn-download-txt")?.addEventListener("click", () => {
    const blob = new Blob([allKeys.join("\n")], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${orderData.order_code}_keys.txt`;
    a.click();
    URL.revokeObjectURL(url);
  });

  document.querySelectorAll(".btn-copy-item-keys").forEach(btn => {
    btn.addEventListener("click", () => {
      navigator.clipboard.writeText(btn.dataset.text);
      showSellerToast("Đã sao chép keys của mục này!", "success");
    });
  });
}

function renderUnpaidSection(container) {
  container.innerHTML = `
    <div class="seller-card seller-card-bordered">
      <div class="seller-unpaid-head">
        <h3 class="seller-card-title-lg">Thông Tin Chuyển Khoản Thanh Toán</h3>
        <button type="button" id="btn-cancel-order" class="seller-btn seller-btn-danger seller-btn-md">Hủy đơn hàng</button>
      </div>

      <div id="payment-session-box" class="seller-payment-grid">
        <div class="seller-qr-column">
          <div id="qr-image-wrap" class="seller-qr-wrap">
            <span class="seller-qr-hint">Đang tạo mã QR...</span>
          </div>
          <span class="seller-qr-caption">Quét mã bằng ứng dụng Ngân hàng</span>
        </div>

        <div id="payment-details-list" class="seller-payment-details">
          <div>Đang kết nối cổng thanh toán...</div>
        </div>
      </div>
    </div>
  `;

  document.getElementById("btn-cancel-order")?.addEventListener("click", async () => {
    if (!confirm("Bạn có chắc chắn muốn hủy đơn hàng sỉ này? Kho hàng đang giữ sẽ được giải phóng lập tức.")) return;

    try {
      await fetchSellerApi(`/api/v1/seller/orders/${encodeURIComponent(orderCode)}/cancel`, {
        method: "POST",
        body: JSON.stringify({ reason: "Seller tự hủy đơn chưa thanh toán" }),
      });
      showSellerToast("Đã hủy đơn hàng thành công.", "info");
      stopPaymentPolling();
      loadOrderDetail();
    } catch (err) {
      showSellerToast(err.message || "Lỗi hủy đơn hàng", "error");
    }
  });
}

async function loadPaymentSession() {
  try {
    const res = await fetchSellerApi("/api/v1/payments/create-session", {
      method: "POST",
      body: JSON.stringify({
        orderCode,
        providerCode: orderData.payment_method || "sepay",
      }),
    });

    const session = res?.data;
    if (!session) return;

    const qrWrap = document.getElementById("qr-image-wrap");
    if (qrWrap && session.qrCodeUrl) {
      const safeQrUrl = toSafeMediaUrl(session.qrCodeUrl, "");
      if (safeQrUrl) {
        const qrImg = document.createElement("img");
        qrImg.src = safeQrUrl;
        qrImg.alt = "VietQR";
        qrWrap.replaceChildren(qrImg);
      } else {
        qrWrap.replaceChildren();
      }
    }

    const detailsEl = document.getElementById("payment-details-list");
    if (detailsEl) {
      const bank = session.bankAccount || {};
      detailsEl.innerHTML = `
        <div class="seller-payment-row">Ngân hàng: <strong class="seller-text-bright">${escapeHtml(bank.bankName || bank.bankCode || "MB Bank")}</strong></div>
        <div class="seller-payment-row">Số tài khoản: <strong class="seller-payment-account">${escapeHtml(bank.accountNumber || "—")}</strong></div>
        <div class="seller-payment-row">Chủ tài khoản: <strong class="seller-text-bright">${escapeHtml(bank.accountName || "PHƯỚC NGUYỄN STORE")}</strong></div>
        <div class="seller-payment-row">Số tiền: <strong class="seller-payment-amount">${formatCurrency(session.amount || orderData.total_amount)}</strong></div>
        <div class="seller-payment-row">Nội dung chuyển khoản: <strong class="seller-payment-code">${escapeHtml(orderData.order_code)}</strong></div>
        <p class="seller-payment-note">
          Giao dịch tự động ghi nhận trong vòng 10-30 giây sau khi chuyển khoản đúng nội dung.
        </p>
      `;
    }
  } catch (err) {
    console.error("Lỗi tạo phiên thanh toán:", err);
  }
}

function startPaymentPolling() {
  stopPaymentPolling();
  pollAttempts = 0;
  pollTimer = setInterval(async () => {
    pollAttempts += 1;
    if (pollAttempts > MAX_POLLS) {
      stopPaymentPolling();
      return;
    }
    try {
      const checkRes = await fetchSellerApi(`/api/v1/seller/orders/${encodeURIComponent(orderCode)}`);
      if (checkRes?.data?.payment_status === "paid") {
        stopPaymentPolling();
        showSellerToast("Thanh toán thành công! Đang giải mã bàn giao keys...", "success");
        loadOrderDetail();
      }
    } catch {}
  }, 5000);
}

function stopPaymentPolling() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}
