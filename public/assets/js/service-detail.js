/**
 * Phước Nguyễn Store — Service Detail & Dynamic Booking Controller (assets/js/service-detail.js)
 *
 * Handles:
 * - Dynamic Form Field rendering according to Admin schema
 * - Client-side reactive pricing recalculation (synced with backend validator)
 * - Booking submission with token generation and redirection to order payment
 */
(() => {
  "use strict";

  let serviceData = null;
  let selectedPackageId = null;
  let selectedAddonIds = new Set();

  function formatCurrency(amount) {
    return new Intl.NumberFormat("vi-VN", {
      style: "currency",
      currency: "VND",
    }).format(amount || 0);
  }

  function escapeHtml(str) {
    if (!str) return "";
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function calculateSubtotal() {
    if (!serviceData) return 0;
    let total = 0;

    // 1. Package
    const packages = serviceData.packages || [];
    if (packages.length > 0) {
      const pkg = packages.find((p) => p.id === selectedPackageId) || packages.find((p) => p.is_default) || packages[0];
      if (pkg) total += Number(pkg.price || 0);
    } else {
      total += Number(serviceData.base_price || 0);
    }

    // 2. Add-ons
    const addons = serviceData.addons || [];
    for (const addonId of selectedAddonIds) {
      const addon = addons.find((a) => a.id === addonId);
      if (addon) total += Number(addon.price || 0);
    }

    return total;
  }

  function updatePriceDisplay() {
    const total = calculateSubtotal();
    const pkgEl = document.getElementById("booking-summary-package-price");
    const addonsEl = document.getElementById("booking-summary-addons-price");
    const totalEl = document.getElementById("booking-summary-total-price");

    // Package price
    const packages = serviceData?.packages || [];
    let pkgPrice = Number(serviceData?.base_price || 0);
    if (packages.length > 0) {
      const pkg = packages.find((p) => p.id === selectedPackageId) || packages[0];
      if (pkg) pkgPrice = Number(pkg.price || 0);
    }
    if (pkgEl) pkgEl.textContent = formatCurrency(pkgPrice);

    // Addons price
    let addonsTotal = 0;
    const addons = serviceData?.addons || [];
    for (const addonId of selectedAddonIds) {
      const a = addons.find((item) => item.id === addonId);
      if (a) addonsTotal += Number(a.price || 0);
    }
    if (addonsEl) addonsEl.textContent = formatCurrency(addonsTotal);

    // Total price
    if (totalEl) totalEl.textContent = formatCurrency(total);
  }

  function renderDynamicFormFields(fields = []) {
    if (!fields || fields.length === 0) return "";

    return fields
      .map((f) => {
        const requiredAttr = f.is_required ? "required" : "";
        const requiredMark = f.is_required ? '<span class="service-required-mark">*</span>' : "";
        const helperText = f.helper_text ? `<div class="helper-text">${escapeHtml(f.helper_text)}</div>` : "";
        const placeholder = f.placeholder ? escapeHtml(f.placeholder) : "";

        let inputHtml = "";

        if (f.field_type === "textarea") {
          inputHtml = `<textarea id="df_${f.field_name}" name="${f.field_name}" class="search-input service-textarea-dynamic" placeholder="${placeholder}" ${requiredAttr}></textarea>`;
        } else if (f.field_type === "number") {
          inputHtml = `<input type="number" id="df_${f.field_name}" name="${f.field_name}" class="search-input service-input-full" placeholder="${placeholder}" ${requiredAttr}>`;
        } else if (f.field_type === "select") {
          let options = [];
          try {
            options = f.options_json ? (typeof f.options_json === "string" ? JSON.parse(f.options_json) : f.options_json) : [];
          } catch {
            options = [];
          }
          const optionsHtml = options
            .map((opt) => `<option value="${escapeHtml(opt)}">${escapeHtml(opt)}</option>`)
            .join("");
          inputHtml = `
            <select id="df_${f.field_name}" name="${f.field_name}" class="search-input service-input-full" ${requiredAttr}>
              <option value="">-- Vui lòng chọn --</option>
              ${optionsHtml}
            </select>
          `;
        } else if (f.field_type === "radio") {
          let options = [];
          try {
            options = f.options_json ? (typeof f.options_json === "string" ? JSON.parse(f.options_json) : f.options_json) : [];
          } catch {
            options = [];
          }
          inputHtml = options
            .map(
              (opt, idx) => `
            <label class="service-option-label">
              <input type="radio" name="${f.field_name}" value="${escapeHtml(opt)}" ${idx === 0 && f.is_required ? "checked" : ""}>
              ${escapeHtml(opt)}
            </label>
          `
            )
            .join("");
        } else if (f.field_type === "checkbox") {
          let options = [];
          try {
            options = f.options_json ? (typeof f.options_json === "string" ? JSON.parse(f.options_json) : f.options_json) : [];
          } catch {
            options = [];
          }
          inputHtml = options
            .map(
              (opt) => `
            <label class="service-option-label">
              <input type="checkbox" name="${f.field_name}" value="${escapeHtml(opt)}">
              ${escapeHtml(opt)}
            </label>
          `
            )
            .join("");
        } else {
          // Default text
          inputHtml = `<input type="text" id="df_${f.field_name}" name="${f.field_name}" class="search-input service-input-full" placeholder="${placeholder}" ${requiredAttr}>`;
        }

        return `
          <div class="service-form-field">
            <label for="df_${f.field_name}">${escapeHtml(f.label)} ${requiredMark}</label>
            ${inputHtml}
            ${helperText}
          </div>
        `;
      })
      .join("");
  }

  function renderService(srv) {
    try {
      let canonicalLink = document.querySelector('link[rel="canonical"]');
      if (!canonicalLink) {
        canonicalLink = document.createElement("link");
        canonicalLink.rel = "canonical";
        document.head.appendChild(canonicalLink);
      }
      canonicalLink.href = `${window.location.origin}/service-detail.html?slug=${encodeURIComponent(srv.slug)}`;
    } catch {}

    serviceData = srv;
    document.getElementById("breadcrumb-service-name").textContent = srv.name;
    document.title = `${srv.name} — Phước Nguyễn Store`;

    const isFull = srv.capacity_limit > 0 && srv.current_queue >= srv.capacity_limit;
    const isPaused = srv.status !== "active";

    // Set default package
    const packages = srv.packages || [];
    if (packages.length > 0) {
      const defPkg = packages.find((p) => p.is_default && p.is_active) || packages[0];
      selectedPackageId = defPkg ? defPkg.id : null;
    }

    // Set required addons
    const addons = srv.addons || [];
    selectedAddonIds.clear();
    addons.filter((a) => a.is_required && a.is_active).forEach((a) => selectedAddonIds.add(a.id));

    // Packages HTML
    let packagesHtml = "";
    if (packages.length > 0) {
      packagesHtml = `
        <div class="service-section-spacing">
          <h4 class="service-section-title">Chọn gói cày thuê:</h4>
          <div class="service-package-grid">
            ${packages
              .map(
                (pkg) => `
              <div class="service-package-card ${pkg.id === selectedPackageId ? "is-selected" : ""}" data-pkg-id="${escapeHtml(pkg.id)}">
                <span class="service-package-title">${escapeHtml(pkg.name)}</span>
                <span class="service-package-price">${formatCurrency(pkg.price)}</span>
                ${pkg.original_price ? `<span class="service-package-orig-price">${formatCurrency(pkg.original_price)}</span>` : ""}
                ${pkg.estimated_delivery_time ? `<span class="service-package-eta">⏱ ${escapeHtml(pkg.estimated_delivery_time)}</span>` : ""}
                ${pkg.description ? `<p class="service-package-desc">${escapeHtml(pkg.description)}</p>` : ""}
              </div>
            `
              )
              .join("")}
          </div>
        </div>
      `;
    }

    // Addons HTML
    let addonsHtml = "";
    if (addons.length > 0) {
      addonsHtml = `
        <div class="service-section-spacing">
          <h4 class="service-section-title">Tùy chọn bổ sung (Add-ons):</h4>
          ${addons
            .map(
              (a) => `
            <label class="service-addon-item">
              <span class="service-addon-flex">
                <input type="checkbox" data-addon-id="${escapeHtml(a.id)}" ${selectedAddonIds.has(a.id) ? "checked" : ""} ${a.is_required ? "disabled" : ""}>
                <span>
                  <strong>${escapeHtml(a.name)}</strong>
                  ${a.description ? `<div class="service-addon-desc">${escapeHtml(a.description)}</div>` : ""}
                </span>
              </span>
              <strong class="service-addon-price">+${formatCurrency(a.price)}</strong>
            </label>
          `
            )
            .join("")}
        </div>
      `;
    }

    // Form Fields HTML
    const formFieldsHtml = renderDynamicFormFields(srv.form_fields || []);

    const container = document.getElementById("service-detail-container");
    container.innerHTML = `
      <div class="service-detail-grid">
        <!-- Cột thông tin dịch vụ bên trái -->
        <div class="service-info-panel">
          <div class="service-tags-wrap">
            <span class="service-tag service-tag-group">${escapeHtml(srv.group_name || "Game Service")}</span>
            <span class="service-tag service-tag-time">⏱ ${escapeHtml(srv.estimated_delivery_time || "Trong ngày")}</span>
            <span class="service-tag ${(isFull || isPaused) ? "service-tag-full" : "service-tag-capacity"}">
              ${isPaused ? "Tạm dừng nhận đơn" : (isFull ? "Đã kín suất nhận" : "Đang mở nhận đơn")}
            </span>
          </div>

          <h1 class="service-hero-title">${escapeHtml(srv.name)}</h1>
          
          ${srv.short_description ? `<p class="service-hero-desc">${escapeHtml(srv.short_description)}</p>` : ""}

          ${srv.prerequisites ? `
            <div class="service-prereq-card">
              <h4 class="service-prereq-heading">Yêu cầu trước khi thực hiện:</h4>
              <p class="service-prereq-body">${escapeHtml(srv.prerequisites)}</p>
            </div>
          ` : ""}

          <div class="service-details-section">
            <h3 class="service-details-heading">Mô tả &amp; Quy trình thực hiện</h3>
            <div class="service-details-text">
              ${escapeHtml(srv.description || "Thông tin mô tả, điều kiện tiếp nhận và các cập nhật của dịch vụ được hiển thị tại trang này.")}
            </div>
          </div>

          <div class="service-details-section-spaced">
            <h3 class="service-details-heading">Thông tin &amp; lưu ý</h3>
            <ul class="service-commitments-list">
              <li>Kiểm tra phạm vi, yêu cầu và giá dịch vụ trước khi xác nhận đặt đơn.</li>
              <li>Theo dõi trạng thái và thông tin cập nhật tại trang chi tiết đơn hàng.</li>
              <li>Không gửi mật khẩu ngân hàng, mã OTP hoặc thông tin thanh toán trong biểu mẫu dịch vụ.</li>
            </ul>
          </div>
        </div>

        <!-- Cột đặt dịch vụ bên phải -->
        <div class="service-booking-panel">
          <h3 class="service-booking-heading">Đặt Dịch Vụ Nhanh</h3>

          ${(isFull || isPaused) ? `
            <div class="service-paused-alert">
              Dịch vụ hiện đang tạm dừng nhận thêm đơn mới để đảm bảo chất lượng. Vui lòng quay lại sau!
            </div>
          ` : ""}

          <form id="form-book-service">
            ${packagesHtml}
            ${addonsHtml}

            ${formFieldsHtml ? `
              <div class="service-form-section">
                <h4 class="service-form-section-title">Thông tin yêu cầu cày thuê:</h4>
                ${formFieldsHtml}
              </div>
            ` : ""}

            <div class="service-form-section">
              <h4 class="service-form-section-title">Thông tin liên hệ của bạn:</h4>
              <div class="service-form-field">
                <label for="customer_name">Họ và tên <span class="service-required-mark">*</span></label>
                <input type="text" id="customer_name" class="search-input service-input-full" required placeholder="Nguyễn Văn A">
              </div>
              <div class="service-form-field">
                <label for="customer_email">Email nhận thông báo tiến độ <span class="service-required-mark">*</span></label>
                <input type="email" id="customer_email" class="search-input service-input-full" required placeholder="email@gmail.com">
              </div>
              <div class="service-form-field">
                <label for="customer_phone">Số điện thoại / Zalo</label>
                <input type="tel" id="customer_phone" class="search-input service-input-full" placeholder="0901234567">
              </div>
              <div class="service-form-field">
                <label for="customer_notes">Ghi chú bổ sung (nếu có)</label>
                <textarea id="customer_notes" class="search-input service-textarea-notes" placeholder="Ví dụ: Giờ rảnh có thể vào game..."></textarea>
              </div>
            </div>

            <!-- Tổng kết tiền thanh toán -->
            <div class="service-summary-card">
              <div class="service-summary-row">
                <span>Gói dịch vụ</span>
                <span id="booking-summary-package-price">0 đ</span>
              </div>
              <div class="service-summary-row">
                <span>Tùy chọn bổ sung</span>
                <span id="booking-summary-addons-price">0 đ</span>
              </div>
              <div class="service-summary-total">
                <span>Tổng thanh toán</span>
                <span id="booking-summary-total-price">0 đ</span>
              </div>
            </div>

            <button type="submit" class="btn btn-primary btn-lg service-btn-full" ${(isFull || isPaused) ? "disabled" : ""}>
              Xác Nhận &amp; Thanh Toán
            </button>
            <div class="service-guarantee-note">
              Chỉ cung cấp thông tin cần thiết để thực hiện dịch vụ.
            </div>
          </form>
        </div>
      </div>
    `;

    // Gắn sự kiện chọn Package
    container.querySelectorAll(".service-package-card").forEach((card) => {
      card.addEventListener("click", () => {
        container.querySelectorAll(".service-package-card").forEach((c) => c.classList.remove("is-selected"));
        card.classList.add("is-selected");
        selectedPackageId = card.getAttribute("data-pkg-id");
        updatePriceDisplay();
      });
    });

    // Gắn sự kiện chọn Addons
    container.querySelectorAll("input[data-addon-id]").forEach((chk) => {
      chk.addEventListener("change", (e) => {
        const addonId = e.target.getAttribute("data-addon-id");
        if (e.target.checked) {
          selectedAddonIds.add(addonId);
        } else {
          selectedAddonIds.delete(addonId);
        }
        updatePriceDisplay();
      });
    });

    // Gắn sự kiện submit booking
    const form = document.getElementById("form-book-service");
    if (form) {
      form.addEventListener("submit", handleBookingSubmit);
    }

    updatePriceDisplay();
  }

  async function handleBookingSubmit(e) {
    e.preventDefault();
    if (!serviceData) return;

    const submitBtn = e.target.querySelector("button[type='submit']");
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.textContent = "Đang khởi tạo đơn hàng...";
    }

    try {
      const currentUser = await window.ZevXAuth?.requireAuth?.(
        window.location.pathname + window.location.search
      );
      if (!currentUser) {
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = "Xác Nhận & Thanh Toán";
        }
        return;
      }

      // 1. Thu thập dữ liệu form động
      const formData = {};
      const fields = serviceData.form_fields || [];
      for (const f of fields) {
        if (f.field_type === "radio") {
          const checked = document.querySelector(`input[name="${f.field_name}"]:checked`);
          if (checked) formData[f.field_name] = checked.value;
        } else if (f.field_type === "checkbox") {
          const checkedBoxes = document.querySelectorAll(`input[name="${f.field_name}"]:checked`);
          formData[f.field_name] = Array.from(checkedBoxes).map((cb) => cb.value);
        } else {
          const el = document.getElementById(`df_${f.field_name}`);
          if (el) formData[f.field_name] = el.value.trim();
        }
      }

      // 2. Thu thập dữ liệu khách hàng
      const customerName = document.getElementById("customer_name").value.trim();
      const customerEmail = document.getElementById("customer_email").value.trim();
      const customerPhone = document.getElementById("customer_phone").value.trim();
      const customerNotes = document.getElementById("customer_notes").value.trim();

      const bookingPayload = {
        packageId: selectedPackageId,
        addonIds: Array.from(selectedAddonIds),
        formData,
        customerName,
        customerEmail,
        customerPhone: customerPhone || null,
        customerNotes: customerNotes || null,
        paymentMethod: "sepay",
      };

      const res = await window.ZevXAPI.bookService(serviceData.slug, bookingPayload);
      const orderCode = res?.orderCode || res?.order?.order_code || "";
      const accessToken = res?.accessToken || "";

      // Lưu trữ order token cho phiên hiện tại
      if (orderCode && accessToken) {
        if (window.ZevXAPI && typeof window.ZevXAPI.saveOrderToken === "function") {
          window.ZevXAPI.saveOrderToken(orderCode, accessToken);
        } else {
          try {
            sessionStorage.setItem(`zevx_order_token_${orderCode}`, accessToken);
          } catch {
            // ignore
          }
        }
      }

      if (window.ZevXNotification && typeof window.ZevXNotification.success === "function") {
        window.ZevXNotification.success("Đặt dịch vụ thành công! Đang chuyển hướng tới trang thanh toán...");
      }

      // Chuyển thẳng tới trang thanh toán VietQR cho đơn dịch vụ vừa khởi tạo
      window.location.href = `/order-success.html?code=${encodeURIComponent(orderCode)}`;
    } catch (err) {
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = "Xác Nhận & Thanh Toán";
      }
      if (window.ZevXNotification && typeof window.ZevXNotification.error === "function") {
        window.ZevXNotification.error(err.message || "Đặt dịch vụ thất bại.");
      } else {
        alert(err.message || "Đặt dịch vụ thất bại.");
      }
    }
  }

  async function init() {
    const urlParams = new URLSearchParams(window.location.search);
    const slug = urlParams.get("slug");

    const container = document.getElementById("service-detail-container");
    if (!slug) {
      if (container) {
        container.innerHTML = `
          <div class="store-state-box">
            <h3 class="state-title">Không tìm thấy dịch vụ</h3>
            <p class="state-desc">Đường dẫn dịch vụ không hợp lệ. Vui lòng quay lại danh sách dịch vụ.</p>
            <a href="/services.html" class="btn btn-primary btn-sm">Xem danh mục dịch vụ</a>
          </div>
        `;
      }
      return;
    }

    try {
      const srv = await window.ZevXAPI.getServiceBySlug(slug);
      if (!srv) {
        throw new Error("Không tìm thấy thông tin dịch vụ.");
      }
      renderService(srv);
    } catch (err) {
      if (container) {
        container.innerHTML = `
          <div class="store-state-box">
            <h3 class="state-title">Dịch vụ chưa sẵn sàng</h3>
            <p class="state-desc">${escapeHtml(err.message || "Không thể tải dịch vụ lúc này.")}</p>
            <a href="/services.html" class="btn btn-outline btn-sm">Quay lại trang dịch vụ</a>
          </div>
        `;
      }
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();

