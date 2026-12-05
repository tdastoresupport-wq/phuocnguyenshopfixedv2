/**
 * Phước Nguyễn Store — Notification & Toast Component V2
 *
 * - 100% DOM API + SVG createElementNS (0 innerHTML, đạt Strict CSP).
 * - Phân biệt trạng thái bằng cả màu sắc lẫn biểu tượng SVG (hỗ trợ người khiếm thị màu).
 * - Dùng role="alert" cho lỗi, role="status" cho thông tin thường.
 * - Giới hạn tối đa 4 toast đồng thời tránh che màn hình di động; tạm dừng tự đóng khi hover.
 */
(() => {
  "use strict";

  const MAX_VISIBLE_TOASTS = 4;
  const SVG_NS = "http://www.w3.org/2000/svg";
  let container = null;

  const ICON_PATHS = Object.freeze({
    success: "M20 6L9 17l-5-5",
    error: "M12 9v4m0 4h.01M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z",
    warning: "M12 9v4m0 4h.01M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20z",
    info: "M12 16v-4m0-4h.01M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20z",
  });

  function ensureContainer() {
    if (!container || !document.body.contains(container)) {
      container = document.createElement("div");
      container.className = "toast-container";
      container.setAttribute("aria-live", "polite");
      container.setAttribute("aria-atomic", "false");
      document.body.appendChild(container);
    }
    return container;
  }

  function createStatusIcon(type) {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("class", "toast-icon");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "2.2");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
    const pathEl = document.createElementNS(SVG_NS, "path");
    pathEl.setAttribute("d", ICON_PATHS[type] || ICON_PATHS.info);
    svg.appendChild(pathEl);
    return svg;
  }

  function dismissToast(toast) {
    if (!toast || toast.dataset.dismissed === "1") return;
    toast.dataset.dismissed = "1";
    toast.classList.remove("is-visible");
    toast.classList.add("is-hiding");
    setTimeout(() => {
      if (toast.parentNode) {
        toast.parentNode.removeChild(toast);
      }
    }, 240);
  }

  function showToast(message, type = "info", duration = 3800) {
    const safeType = ICON_PATHS[type] ? type : "info";
    const parent = ensureContainer();

    while (parent.children.length >= MAX_VISIBLE_TOASTS) {
      dismissToast(parent.firstElementChild);
      if (parent.firstElementChild) parent.removeChild(parent.firstElementChild);
    }

    const toast = document.createElement("div");
    toast.className = `toast toast-${safeType}`;
    toast.setAttribute("role", safeType === "error" ? "alert" : "status");

    const indicator = document.createElement("span");
    indicator.className = "toast-indicator";
    toast.appendChild(indicator);

    toast.appendChild(createStatusIcon(safeType));

    const textNode = document.createElement("span");
    textNode.className = "toast-message";
    textNode.textContent = String(message ?? "");
    toast.appendChild(textNode);

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "toast-close";
    closeBtn.setAttribute("aria-label", "Đóng thông báo");
    closeBtn.textContent = "×";
    closeBtn.addEventListener("click", () => dismissToast(toast));
    toast.appendChild(closeBtn);

    parent.appendChild(toast);
    requestAnimationFrame(() => toast.classList.add("is-visible"));

    if (duration > 0) {
      let remaining = duration;
      let startedAt = Date.now();
      let timerId = setTimeout(() => dismissToast(toast), remaining);

      toast.addEventListener("mouseenter", () => {
        clearTimeout(timerId);
        remaining = Math.max(600, remaining - (Date.now() - startedAt));
      });
      toast.addEventListener("mouseleave", () => {
        startedAt = Date.now();
        timerId = setTimeout(() => dismissToast(toast), remaining);
      });
    }

    return toast;
  }

  window.ZevXNotification = Object.freeze({
    show: showToast,
    showToast,
    info: (msg, dur) => showToast(msg, "info", dur),
    success: (msg, dur) => showToast(msg, "success", dur),
    warning: (msg, dur) => showToast(msg, "warning", dur),
    error: (msg, dur) => showToast(msg, "error", dur),
  });
})();
