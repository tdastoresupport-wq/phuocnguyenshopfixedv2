/**
 * Phước Nguyễn Store — Design System Preview Controller (design-preview.js)
 * Externalized modal demo handler compliant with strict script-src 'self' CSP.
 */
(() => {
  "use strict";

  function initPreview() {
    const openBtn = document.getElementById("btn-open-demo-modal");
    const modal = document.getElementById("demoModal");
    const closeBtn = document.getElementById("closeModalBtn");
    const cancelBtn = document.getElementById("cancelModalBtn");
    const confirmBtn = document.getElementById("confirmModalBtn");

    if (!modal) return;

    let lastFocused = null;

    function openModal() {
      lastFocused = document.activeElement;
      modal.classList.add("is-open", "open");
      modal.setAttribute("aria-hidden", "false");
      if (closeBtn) closeBtn.focus();
    }

    function closeModal() {
      modal.classList.remove("is-open", "open");
      modal.setAttribute("aria-hidden", "true");
      if (lastFocused && typeof lastFocused.focus === "function") {
        lastFocused.focus();
      }
    }

    if (openBtn) openBtn.addEventListener("click", openModal);
    if (closeBtn) closeBtn.addEventListener("click", closeModal);
    if (cancelBtn) cancelBtn.addEventListener("click", closeModal);
    if (confirmBtn) {
      confirmBtn.addEventListener("click", () => {
        closeModal();
        if (window.ZevXNotification) {
          window.ZevXNotification.success("Đã kiểm tra thành phần hộp thoại thành công.");
        }
      });
    }

    modal.addEventListener("click", (e) => {
      if (e.target === modal) closeModal();
    });

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && modal.classList.contains("is-open")) {
        closeModal();
      }
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initPreview);
  } else {
    initPreview();
  }
})();
