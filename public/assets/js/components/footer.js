/**
 * Phước Nguyễn Store — Unified Shared Footer Component (footer.js)
 *
 * Ensures every buyer-facing storefront, auth, account, policy, and 404 page
 * renders the identical 4-column Phước Nguyễn Store footer with zero developer links
 * (/api/health, design-preview) and zero CSP-breaking inline styles.
 */
(() => {
  "use strict";

  const LOGO_LIGHT = "/assets/images/brand/phuoc-nguyen-store-logo.svg";
  const MASCOT_HAPPY = "/assets/images/mascot/phuoc-nguyen-companion.svg";

  function initFooter() {
    const footer = document.querySelector(".site-footer");
    const yearStr = String(new Date().getFullYear());

    if (footer && !footer.dataset.zevxNormalized) {
      footer.dataset.zevxNormalized = "1";
      footer.innerHTML = `
        <div class="container">
          <div class="footer-grid">
            <div class="footer-col">
              <div class="footer-brand-head">
                <a href="/" aria-label="Phước Nguyễn Store Trang Chủ">
                  <img src="${LOGO_LIGHT}" alt="Phước Nguyễn Store" class="footer-logo-img">
                </a>
                <img src="${MASCOT_HAPPY}" alt="Companion Phước Nguyễn Store" class="footer-mascot-badge" loading="lazy">
              </div>
              <p class="footer-brand-desc">
                Cửa hàng file kỹ thuật số. Thông tin sản phẩm, giá bán và tình trạng hiện có được hiển thị theo dữ liệu cửa hàng.
              </p>
            </div>

            <div class="footer-col">
              <h4>Cửa Hàng</h4>
              <ul class="footer-links">
                <li><a href="/products.html">Tất cả sản phẩm</a></li>
              </ul>
            </div>

            <div class="footer-col">
              <h4>Tiện Ích Mua Hàng</h4>
              <ul class="footer-links">
                <li><a href="/cart.html">Giỏ hàng của tôi</a></li>
                <li><a href="/order-lookup.html">Tra cứu tiến độ đơn hàng</a></li>
                <li><a href="/guide.html">Hướng dẫn mua &amp; thanh toán</a></li>
                <li><a href="/login.html">Đăng nhập / Đăng ký</a></li>
              </ul>
            </div>

            <div class="footer-col">
              <h4>Chính Sách &amp; Bảo Vệ</h4>
              <ul class="footer-links">
                <li><a href="/warranty.html">Chính sách bảo hành &amp; hoàn tiền</a></li>
                <li><a href="/terms.html">Điều khoản dịch vụ</a></li>
                <li><a href="/privacy.html">Chính sách bảo mật dữ liệu</a></li>
              </ul>
            </div>
          </div>

          <div class="footer-bottom-row">
            <span>&copy; <span id="footer-year">${yearStr}</span> Phước Nguyễn Store. Bảo lưu mọi quyền.</span>
            <span>Thông tin thanh toán và đơn hàng được hiển thị trong quá trình đặt mua.</span>
          </div>
        </div>
      `;
      return;
    }

    const yearEl = document.getElementById("footer-year");
    if (yearEl) {
      yearEl.textContent = yearStr;
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initFooter);
  } else {
    initFooter();
  }

  window.ZevXFooter = Object.freeze({
    init: initFooter,
  });
})();
