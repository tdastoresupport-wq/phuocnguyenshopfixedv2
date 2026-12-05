import { initSellerAuthGuard, fetchSellerApi, formatCurrency, showSellerToast, syncSellerCartCount, escapeHtml, sanitizeImageUrl } from "/seller/assets/js/seller-common.js";

let cartData = null;

document.addEventListener("DOMContentLoaded", async () => {
  const auth = await initSellerAuthGuard();
  if (!auth) return;

  loadCart();

  const btnClear = document.getElementById("btn-clear-cart");
  if (btnClear) {
    btnClear.addEventListener("click", async () => {
      if (!confirm("Bạn có chắc chắn muốn xóa toàn bộ sản phẩm trong giỏ hàng sỉ không?")) return;
      try {
        await fetchSellerApi("/api/v1/seller/cart", { method: "DELETE" });
        showSellerToast("Đã làm trống giỏ hàng sỉ.", "info");
        loadCart();
        syncSellerCartCount();
      } catch (err) {
        showSellerToast(err.message, "error");
      }
    });
  }

  const formCheckout = document.getElementById("form-wholesale-checkout");
  if (formCheckout) {
    formCheckout.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!cartData || !cartData.items || cartData.items.length === 0) {
        showSellerToast("Giỏ hàng sỉ đang trống.", "warning");
        return;
      }

      const btnSubmit = document.getElementById("btn-submit-order");
      const noteInput = document.getElementById("checkout-note");
      const paymentSelect = document.getElementById("checkout-payment-method");

      if (btnSubmit) {
        btnSubmit.disabled = true;
        btnSubmit.textContent = "Đang đặt hàng & giữ kho...";
      }

      try {
        const idempotencyKey = `wh_idem_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
        const res = await fetchSellerApi("/api/v1/seller/orders/checkout", {
          method: "POST",
          body: JSON.stringify({
            note: noteInput ? noteInput.value.trim() : "",
            paymentMethod: paymentSelect ? paymentSelect.value : "sepay",
            idempotencyKey,
          }),
        });

        const order = res?.data?.order;
        if (!order || !order.order_code) {
          throw new Error("Không nhận được mã đơn hàng sỉ.");
        }

        showSellerToast("Tạo đơn hàng sỉ thành công! Đang chuyển hướng...", "success");
        syncSellerCartCount();
        setTimeout(() => {
          window.location.href = `/seller/order-detail.html?code=${encodeURIComponent(order.order_code)}`;
        }, 800);
      } catch (err) {
        showSellerToast(err.message || "Đặt hàng sỉ thất bại", "error");
        if (btnSubmit) {
          btnSubmit.disabled = false;
          btnSubmit.textContent = "Xác nhận đặt hàng sỉ";
        }
      }
    });
  }
});

async function loadCart() {
  const container = document.getElementById("cart-items-container");
  const summaryCard = document.getElementById("cart-summary-card");

  try {
    const res = await fetchSellerApi("/api/v1/seller/cart");
    cartData = res?.data;

    const items = cartData?.items || [];
    if (items.length === 0) {
      if (container) {
        container.innerHTML = `
          <div class="seller-empty-cart-box">
            <p class="seller-empty-cart-text">Giỏ hàng sỉ của bạn đang trống.</p>
            <a href="/seller/products.html" class="seller-btn seller-btn-primary">Khám phá kho hàng sỉ</a>
          </div>
        `;
      }
      if (summaryCard) summaryCard.classList.add("is-hidden");
      return;
    }

    if (summaryCard) summaryCard.classList.remove("is-hidden");

    if (container) {
      container.innerHTML = `
        <div class="seller-table-wrap">
          <table class="seller-table">
            <thead>
              <tr>
                <th>Sản phẩm sỉ</th>
                <th>Số lượng</th>
                <th>Đơn giá áp dụng</th>
                <th>Thành tiền</th>
                <th>Thao tác</th>
              </tr>
            </thead>
            <tbody>
              ${items.map(it => {
                const min = it.min_order_qty || 1;
                const step = it.qty_step || 1;
                const max = it.max_order_qty || "";
                const tierNote = it.matched_tier 
                  ? `<div class="seller-tier-note">(Bậc: Từ ${it.matched_tier.min_quantity} SP)</div>`
                  : "";

                return `
                  <tr>
                    <td>
                      <div class="seller-item-flex">
                        <img src="${escapeHtml(sanitizeImageUrl(it.thumbnail_url, '/assets/images/placeholders/product-placeholder.svg'))}" class="seller-item-thumb" alt="">
                        <div>
                          <strong class="seller-item-name">${escapeHtml(it.name)}</strong>
                          <div class="seller-item-meta">SKU: ${escapeHtml(it.sku || '—')}</div>
                        </div>
                      </div>
                    </td>
                    <td>
                      <div class="seller-qty-cell">
                        <input type="number" 
                               class="seller-qty-input seller-qty-input-sm btn-update-qty" 
                               data-id="${escapeHtml(it.id)}" 
                               value="${it.quantity}" 
                               min="${min}" 
                               step="${step}" 
                               ${max ? `max="${max}"` : ''}>
                      </div>
                      <div class="seller-qty-hint">Bước nhảy: ${step}</div>
                    </td>
                    <td>
                      <strong class="seller-price-accent">${formatCurrency(it.unit_price)}</strong>
                      ${tierNote}
                    </td>
                    <td>
                      <strong class="seller-item-total">${formatCurrency(it.total_price)}</strong>
                    </td>
                    <td>
                      <button type="button" class="seller-btn seller-btn-danger seller-btn-xs btn-delete-item" data-id="${escapeHtml(it.id)}">Xóa</button>
                    </td>
                  </tr>
                `;
              }).join("")}
            </tbody>
          </table>
        </div>
      `;

      attachCartItemListeners();
    }

    // Summary details
    document.getElementById("sum-item-count").textContent = `${Number(cartData.total_items || 0).toLocaleString("vi-VN")} SP`;
    document.getElementById("sum-subtotal").textContent = formatCurrency(cartData.subtotal || 0);
    document.getElementById("sum-total").textContent = formatCurrency(cartData.total_amount || 0);
  } catch (err) {
    if (container) {
      container.innerHTML = `<div class="seller-table-error">${escapeHtml(err.message || "Lỗi tải giỏ hàng")}</div>`;
    }
  }
}

function attachCartItemListeners() {
  // Quantity change
  document.querySelectorAll(".btn-update-qty").forEach(input => {
    input.addEventListener("change", async () => {
      const itemId = input.dataset.id;
      const newQty = parseInt(input.value, 10);
      if (!newQty || newQty < 1) return;

      try {
        await fetchSellerApi(`/api/v1/seller/cart/items/${itemId}`, {
          method: "PUT",
          body: JSON.stringify({ quantity: newQty }),
        });
        showSellerToast("Đã cập nhật số lượng và tính lại đơn giá.", "info");
        loadCart();
        syncSellerCartCount();
      } catch (err) {
        showSellerToast(err.message || "Lỗi cập nhật số lượng", "error");
        loadCart();
      }
    });
  });

  // Delete item
  document.querySelectorAll(".btn-delete-item").forEach(btn => {
    btn.addEventListener("click", async () => {
      const itemId = btn.dataset.id;
      try {
        await fetchSellerApi(`/api/v1/seller/cart/items/${itemId}`, { method: "DELETE" });
        showSellerToast("Đã xóa sản phẩm khỏi giỏ sỉ.", "info");
        loadCart();
        syncSellerCartCount();
      } catch (err) {
        showSellerToast(err.message, "error");
      }
    });
  });
}
