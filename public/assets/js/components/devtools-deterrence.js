/**
 * Phước Nguyễn Store — Browser Resilience Module
 * File: public/assets/js/components/devtools-deterrence.js
 *
 * Scope:
 * - KHÔNG chặn phím F12, DevTools, chuột phải, hay phím tắt trình duyệt.
 * - KHÔNG anti-debugging, KHÔNG reload loop, KHÔNG xóa DOM.
 * - Đảm bảo ứng dụng hoạt động bền bỉ, ổn định khi DevTools được mở.
 * - Không phát thông báo bảo mật giả hoặc làm lộ thông tin implementation tại Console.
 */

(function () {
  "use strict";

  if (typeof window === "undefined") return;
  if (window.__zevx_deterrence_initialized) return;
  window.__zevx_deterrence_initialized = true;

  const DEFAULT_CONFIG = {
    enabled: false,
    blockDevToolsKeys: false,
    blockViewSource: false,
    blockSavePage: false,
    blockContextMenu: false,
  };

  let activeConfig = { ...DEFAULT_CONFIG, ...(window.ZevXDeterrenceConfig || {}) };

  function isInputField(target) {
    if (!target) return false;
    if (typeof Element !== "undefined" && !(target instanceof Element)) return false;
    const tagName = target.tagName ? String(target.tagName).toUpperCase() : "";
    if (tagName === "INPUT" || tagName === "TEXTAREA" || tagName === "SELECT") {
      return true;
    }
    return Boolean(target.isContentEditable || (target.closest && target.closest("[contenteditable='true']")));
  }

  function evaluateKeyBlock(event) {
    // Không chặn bất kỳ phím nào (F12, DevTools, Copy, Paste, etc.)
    return { blocked: false, reason: null };
  }

  function handleKeyDown(event) {
    // Không chặn phím bấm
  }

  function handleContextMenu(event) {
    // Không chặn menu chuột phải
  }

  function logSecurityBanner() {
    // Intentionally quiet. DevTools is a normal browser feature, not a threat.
  }

  function startDeterrence() {
    logSecurityBanner();
  }

  function stopDeterrence() {}

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", startDeterrence, { once: true });
  } else {
    startDeterrence();
  }

  window.ZevXDeterrence = Object.freeze({
    init: (config = {}) => {
      activeConfig = { ...DEFAULT_CONFIG, ...config };
      startDeterrence();
    },
    destroy: stopDeterrence,
    evaluateKeyBlock,
    getConfig: () => ({ ...activeConfig }),
  });

  window.ZevXSecurity = Object.freeze({
    version: "5.0.0",
    architecture: "Cloudflare Pages + Workers + D1",
    resilient: true,
  });
})();
