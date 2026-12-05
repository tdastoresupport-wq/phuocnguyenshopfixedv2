/**
 * Phước Nguyễn Store — Announcement & Campaign Popup System (Client Engine)
 *
 * Tiêu chuẩn kỹ thuật:
 * - Tự động tải thông báo hợp lệ từ GET /api/v1/announcements/active.
 * - Kiểm soát tần suất thông minh (every_visit, every_page_load, once_per_session, once_per_day, once_per_announcement, always).
 * - Tuân thủ tiêu chuẩn Accessibility: Focus trap, ESC key close, aria-modal, role="dialog".
 * - Ghi nhận tương tác ẩn (Impression / Dismiss / CTA click) không gây gián đoạn luồng người dùng.
 * - Non-blocking: Nếu API gián đoạn, hoàn toàn không ảnh hưởng đến storefront.
 */

(function initAnnouncementPopup() {
  // Chỉ chạy trên trình duyệt có DOM
  if (typeof window === "undefined" || typeof document === "undefined") return;

  const STORAGE_PREFIX = "zevx_announcement_";
  let activeTrapHandler = null;
  let previousActiveElement = null;

  /**
   * Kiểm tra điều kiện tần suất hiển thị cho chiến dịch
   * @param {Object} ann
   * @returns {boolean}
   */
  function isFrequencySatisfied(ann) {
    if (!ann || !ann.id) return false;
    const freq = ann.frequency || "every_visit";
    const ver = ann.version || 1;
    const annKey = `${STORAGE_PREFIX}${ann.id}_v${ver}`;

    try {
      if (freq === "always") {
        return true;
      }

      if (freq === "every_page_load") {
        return true;
      }

      if (freq === "every_visit") {
        // Một lượt truy cập: lưu trong sessionStorage
        const visitSeen = sessionStorage.getItem(`${STORAGE_PREFIX}visit_seen_${ann.id}_v${ver}`);
        return !visitSeen;
      }

      if (freq === "once_per_session") {
        const sessionSeen = sessionStorage.getItem(annKey);
        return !sessionSeen;
      }

      if (freq === "once_per_day") {
        const lastSeen = localStorage.getItem(`${STORAGE_PREFIX}day_${ann.id}_v${ver}`);
        if (!lastSeen) return true;
        const diff = Date.now() - parseInt(lastSeen, 10);
        return diff >= 24 * 60 * 60 * 1000;
      }

      if (freq === "once_per_announcement") {
        const dismissed = localStorage.getItem(annKey);
        return !dismissed;
      }
    } catch {
      // Fallback nếu trình duyệt chặn storage
      return true;
    }

    return true;
  }

  /**
   * Đánh dấu đã xem chiến dịch theo quy tắc tần suất
   * @param {Object} ann
   */
  function markDismissed(ann) {
    if (!ann || !ann.id) return;
    const freq = ann.frequency || "every_visit";
    const ver = ann.version || 1;
    const annKey = `${STORAGE_PREFIX}${ann.id}_v${ver}`;

    try {
      if (freq === "every_visit") {
        sessionStorage.setItem(`${STORAGE_PREFIX}visit_seen_${ann.id}_v${ver}`, "1");
      } else if (freq === "once_per_session") {
        sessionStorage.setItem(annKey, "1");
      } else if (freq === "once_per_day") {
        localStorage.setItem(`${STORAGE_PREFIX}day_${ann.id}_v${ver}`, Date.now().toString());
      } else if (freq === "once_per_announcement") {
        localStorage.setItem(annKey, "1");
      }
    } catch {
      // ignore storage errors
    }
  }

  /**
   * Gửi sự kiện thống kê tương tác tới máy chủ
   * @param {string} id
   * @param {'impression'|'dismiss'|'cta_click'} type
   */
  function sendEvent(id, type) {
    if (!id) return;
    const endpoint = `/api/v1/announcements/${encodeURIComponent(id)}/events`;
    const payload = JSON.stringify({ type });

    try {
      if (navigator.sendBeacon) {
        const blob = new Blob([payload], { type: "application/json" });
        navigator.sendBeacon(endpoint, blob);
        return;
      }
    } catch {
      // fallback to fetch
    }

    fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: payload,
      keepalive: true,
    }).catch(() => {});
  }

  /**
   * Tạo DOM phần tử Popup thông báo an toàn
   * @param {Object} ann
   */
  function renderAnnouncementModal(ann) {
    previousActiveElement = document.activeElement;

    // 1. Tạo Overlay Backdrop
    const overlay = document.createElement("div");
    overlay.className = "announcement-overlay";
    overlay.id = "announcement-popup-root";
    overlay.setAttribute("role", "dialog");
    overlay.setAttribute("aria-modal", "true");
    overlay.setAttribute("aria-labelledby", "announcement-modal-title");

    // 2. Container Modal Box
    const modalBox = document.createElement("div");
    modalBox.className = "announcement-modal";

    // 3. Header
    const header = document.createElement("div");
    header.className = "announcement-header";

    const headerLeft = document.createElement("div");
    headerLeft.className = "announcement-header-left";

    if (ann.badgeText) {
      const badge = document.createElement("span");
      badge.className = "announcement-badge";
      badge.textContent = ann.badgeText;
      headerLeft.appendChild(badge);
    }

    const titleEl = document.createElement("h2");
    titleEl.id = "announcement-modal-title";
    titleEl.className = "announcement-title";
    titleEl.textContent = ann.title || "Thông báo Phước Nguyễn Store";
    headerLeft.appendChild(titleEl);

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "announcement-btn-close";
    closeBtn.setAttribute("aria-label", "Đóng cửa sổ thông báo");
    closeBtn.innerHTML = `
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <line x1="18" y1="6" x2="6" y2="18"></line>
        <line x1="6" y1="6" x2="18" y2="18"></line>
      </svg>
    `;

    header.appendChild(headerLeft);
    header.appendChild(closeBtn);

    // 4. Body Content
    const bodyEl = document.createElement("div");
    bodyEl.className = "announcement-body";

    // Banner image
    if (ann.imageUrl) {
      const bannerWrap = document.createElement("div");
      bannerWrap.className = "announcement-banner-wrap";

      const bannerImg = document.createElement("img");
      bannerImg.className = "announcement-banner-img";
      bannerImg.src = ann.imageUrl;
      bannerImg.alt = ann.imageAlt || ann.title || "Banner thông báo Phước Nguyễn Store";
      bannerImg.loading = "eager";

      bannerWrap.appendChild(bannerImg);
      bodyEl.appendChild(bannerWrap);
    }

    // Text description if available
    if (ann.description && ann.description.trim()) {
      const descWrap = document.createElement("div");
      descWrap.className = "announcement-desc-wrap";

      const descText = document.createElement("p");
      descText.className = "announcement-desc";
      descText.textContent = ann.description;

      descWrap.appendChild(descText);
      bodyEl.appendChild(descWrap);
    }

    // 5. Footer Actions
    const footer = document.createElement("div");
    footer.className = "announcement-footer";

    const dismissBtn = document.createElement("button");
    dismissBtn.type = "button";
    dismissBtn.className = "announcement-btn-dismiss";
    dismissBtn.textContent = "Đã hiểu";
    footer.appendChild(dismissBtn);

    let ctaBtn = null;
    if (ann.ctaEnabled && ann.ctaUrl && ann.ctaLabel) {
      ctaBtn = document.createElement("a");
      ctaBtn.className = "announcement-btn-cta";
      ctaBtn.href = ann.ctaUrl;
      ctaBtn.target = ann.ctaTarget || "_self";
      if (ctaBtn.target === "_blank") {
        ctaBtn.rel = "noopener noreferrer";
      }

      const ctaText = document.createElement("span");
      ctaText.textContent = ann.ctaLabel;
      ctaBtn.appendChild(ctaText);

      const arrowSvg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      arrowSvg.setAttribute("viewBox", "0 0 24 24");
      arrowSvg.setAttribute("fill", "none");
      arrowSvg.setAttribute("stroke", "currentColor");
      arrowSvg.setAttribute("stroke-width", "2.2");
      arrowSvg.setAttribute("stroke-linecap", "round");
      arrowSvg.setAttribute("stroke-linejoin", "round");
      arrowSvg.setAttribute("aria-hidden", "true");
      arrowSvg.innerHTML = `<line x1="5" y1="12" x2="19" y2="12"></line><polyline points="12 5 19 12 12 19"></polyline>`;
      ctaBtn.appendChild(arrowSvg);

      footer.appendChild(ctaBtn);
    }

    modalBox.appendChild(header);
    modalBox.appendChild(bodyEl);
    modalBox.appendChild(footer);
    overlay.appendChild(modalBox);

    // Xử lý đóng Popup
    function closeModal(isCta = false) {
      overlay.classList.remove("is-visible");
      document.body.classList.remove("announcement-open");

      // Tháo focus trap
      if (activeTrapHandler) {
        document.removeEventListener("keydown", activeTrapHandler);
        activeTrapHandler = null;
      }

      markDismissed(ann);

      if (!isCta) {
        sendEvent(ann.id, "dismiss");
      }

      // Khôi phục focus
      if (previousActiveElement && typeof previousActiveElement.focus === "function") {
        try {
          previousActiveElement.focus();
        } catch {}
      }

      // Hủy phần tử khỏi DOM sau khi chuyển cảnh kết thúc
      setTimeout(() => {
        if (overlay.parentNode) {
          overlay.parentNode.removeChild(overlay);
        }
      }, 300);
    }

    closeBtn.addEventListener("click", () => closeModal(false));
    dismissBtn.addEventListener("click", () => closeModal(false));

    if (ctaBtn) {
      ctaBtn.addEventListener("click", () => {
        sendEvent(ann.id, "cta_click");
        closeModal(true);
      });
    }

    // Đóng khi click ngoài backdrop
    overlay.addEventListener("click", (e) => {
      if (e.target === overlay) {
        closeModal(false);
      }
    });

    // Thiết lập Accessibility Focus Trap & ESC key listener
    activeTrapHandler = function (e) {
      if (e.key === "Escape") {
        e.preventDefault();
        closeModal(false);
        return;
      }

      if (e.key === "Tab") {
        const focusable = modalBox.querySelectorAll(
          'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
        );
        if (focusable.length === 0) return;

        const first = focusable[0];
        const last = focusable[focusable.length - 1];

        if (e.shiftKey) {
          if (document.activeElement === first) {
            e.preventDefault();
            last.focus();
          }
        } else {
          if (document.activeElement === last) {
            e.preventDefault();
            first.focus();
          }
        }
      }
    };
    document.addEventListener("keydown", activeTrapHandler);

    // Chèn vào document body và hiển thị với chuyển cảnh
    document.body.appendChild(overlay);
    document.body.classList.add("announcement-open");

    // Kích hoạt transition mượt sau 50ms
    setTimeout(() => {
      overlay.classList.add("is-visible");
      // Ưu tiên focus vào nút CTA hoặc nút Đã hiểu
      if (ctaBtn) {
        ctaBtn.focus();
      } else {
        dismissBtn.focus();
      }
      sendEvent(ann.id, "impression");
    }, 60);
  }

  /**
   * Khởi chạy kiểm tra và hiển thị thông báo
   */
  async function runAnnouncementCheck() {
    // Không hiển thị trong khu vực quản trị (/admin/*)
    if (window.location.pathname.startsWith("/admin")) return;

    try {
      const pathParam = encodeURIComponent(window.location.pathname || "/");
      const res = await fetch(`/api/v1/announcements/active?path=${pathParam}`, {
        headers: { Accept: "application/json" },
      });

      if (!res.ok) return;

      const data = await res.json();
      if (!data || !data.success || !data.data) return;

      const announcement = data.data;

      // Kiểm tra tần suất
      if (!isFrequencySatisfied(announcement)) return;

      // Hiển thị modal sau một khoảng trễ nhỏ (500ms) để trang tải êm ái
      setTimeout(() => {
        renderAnnouncementModal(announcement);
      }, 500);
    } catch {
      // Non-blocking: Lỗi mạng không làm gián đoạn cửa hàng
    }
  }

  // Khởi động khi DOM sẵn sàng
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", runAnnouncementCheck);
  } else {
    runAnnouncementCheck();
  }
})();
