/**
 * Phước Nguyễn Store — Centralized Global Branded Loading System (global-loader.js)
 * Production Hardened Runtime Module
 *
 * Implements 3 distinct, non-interfering loading streams:
 * 1. Initial Page Loading (auto-dismissed on lifecycle complete, fail-safe timer)
 * 2. Navigation Loading (strict same-origin link interception, BFCache restoration)
 * 3. Operation Loading (reentrant token-based reference tracking with automatic recovery)
 *
 * Zero inline styles (100% Strict CSP compliant).
 */
(() => {
  "use strict";

  const LOADER_GIF = "/assets/images/brand/phuoc-nguyen-store-loader.svg";
  const MIN_DISPLAY_MS = 350;
  const SAFETY_TIMEOUT_MS = 12000;
  const NAVIGATION_TIMEOUT_MS = 8000;
  const INITIAL_SAFETY_TIMEOUT_MS = 2500;

  // Stream states
  let isInitialLoading = false;
  let isNavigationLoading = false;
  let navSafetyTimer = null;
  let initialSafetyTimer = null;

  // Operation tokens
  let nextTokenId = 1;
  const activeOperations = new Set();
  const operationTimeouts = new Map();

  let shownAt = 0;
  let hideTimer = null;
  let loaderEl = null;

  function ensureLoaderElement() {
    if (loaderEl && document.body && document.body.contains(loaderEl)) {
      return loaderEl;
    }

    loaderEl = document.getElementById("zevx-global-loader");
    if (!loaderEl) {
      loaderEl = document.createElement("div");
      loaderEl.id = "zevx-global-loader";
      loaderEl.className = "zevx-global-loader";
      loaderEl.setAttribute("role", "status");
      loaderEl.setAttribute("aria-live", "polite");
      loaderEl.setAttribute("aria-label", "Đang tải Phước Nguyễn Store");
      loaderEl.setAttribute("aria-busy", "false");
      loaderEl.setAttribute("aria-hidden", "true");

      const backdrop = document.createElement("div");
      backdrop.className = "zevx-loader-backdrop";

      const stage = document.createElement("div");
      stage.className = "zevx-loader-stage";

      const glow = document.createElement("div");
      glow.className = "zevx-loader-glow";

      const gif = document.createElement("img");
      gif.className = "zevx-loader-gif";
      gif.src = LOADER_GIF;
      gif.alt = "Đang tải Phước Nguyễn Store";
      gif.width = 300;
      gif.height = 200;

      stage.appendChild(glow);
      stage.appendChild(gif);
      loaderEl.appendChild(backdrop);
      loaderEl.appendChild(stage);

      if (document.body) {
        document.body.appendChild(loaderEl);
      } else if (document.documentElement) {
        document.documentElement.appendChild(loaderEl);
      }
    }

    return loaderEl;
  }

  function isAnyActive() {
    return isInitialLoading || isNavigationLoading || activeOperations.size > 0;
  }

  function syncDomState() {
    const el = ensureLoaderElement();
    if (!el) return;

    if (isAnyActive()) {
      if (hideTimer) {
        clearTimeout(hideTimer);
        hideTimer = null;
      }
      if (!el.classList.contains("is-active")) {
        shownAt = Date.now();
        el.classList.add("is-active");
        el.classList.remove("is-initial");
        el.setAttribute("aria-busy", "true");
        el.setAttribute("aria-hidden", "false");
      }
    } else {
      if (!el.classList.contains("is-active")) {
        el.classList.remove("is-initial");
        el.setAttribute("aria-busy", "false");
        el.setAttribute("aria-hidden", "true");
        return;
      }

      const elapsed = Date.now() - shownAt;
      const remaining = Math.max(0, MIN_DISPLAY_MS - elapsed);

      if (hideTimer) {
        clearTimeout(hideTimer);
      }

      hideTimer = setTimeout(() => {
        hideTimer = null;
        if (!isAnyActive() && loaderEl) {
          loaderEl.classList.remove("is-active");
          loaderEl.classList.remove("is-initial");
          loaderEl.setAttribute("aria-busy", "false");
          loaderEl.setAttribute("aria-hidden", "true");
        }
      }, remaining);
    }
  }

  function forceHide() {
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
    if (navSafetyTimer) {
      clearTimeout(navSafetyTimer);
      navSafetyTimer = null;
    }
    if (initialSafetyTimer) {
      clearTimeout(initialSafetyTimer);
      initialSafetyTimer = null;
    }
    for (const timer of operationTimeouts.values()) {
      clearTimeout(timer);
    }
    operationTimeouts.clear();
    activeOperations.clear();
    isInitialLoading = false;
    isNavigationLoading = false;

    if (loaderEl) {
      loaderEl.classList.remove("is-active");
      loaderEl.classList.remove("is-initial");
      loaderEl.setAttribute("aria-busy", "false");
      loaderEl.setAttribute("aria-hidden", "true");
    }
  }

  function showPageLoader(options = {}) {
    if (options && options.isNavigation) {
      isNavigationLoading = true;
      if (navSafetyTimer) clearTimeout(navSafetyTimer);
      navSafetyTimer = setTimeout(() => {
        isNavigationLoading = false;
        syncDomState();
      }, NAVIGATION_TIMEOUT_MS);
      syncDomState();
      return "nav";
    }

    const token = "op_" + (++nextTokenId);
    activeOperations.add(token);

    const timer = setTimeout(() => {
      console.warn(`[PhuocNguyenGlobalLoader] Operation ${token} auto-recovered after ${SAFETY_TIMEOUT_MS}ms.`);
      hidePageLoader(token);
    }, SAFETY_TIMEOUT_MS);
    operationTimeouts.set(token, timer);

    syncDomState();
    return token;
  }

  function hidePageLoader(tokenOrForce = false) {
    if (tokenOrForce === true) {
      forceHide();
      return;
    }

    if (typeof tokenOrForce === "string") {
      if (tokenOrForce === "nav") {
        isNavigationLoading = false;
        if (navSafetyTimer) {
          clearTimeout(navSafetyTimer);
          navSafetyTimer = null;
        }
      } else if (activeOperations.has(tokenOrForce)) {
        activeOperations.delete(tokenOrForce);
        const timer = operationTimeouts.get(tokenOrForce);
        if (timer) {
          clearTimeout(timer);
          operationTimeouts.delete(tokenOrForce);
        }
      }
    } else if (activeOperations.size > 0) {
      // Fallback: release oldest active operation
      const oldest = activeOperations.values().next().value;
      activeOperations.delete(oldest);
      const timer = operationTimeouts.get(oldest);
      if (timer) {
        clearTimeout(timer);
        operationTimeouts.delete(oldest);
      }
    } else if (isNavigationLoading) {
      isNavigationLoading = false;
      if (navSafetyTimer) {
        clearTimeout(navSafetyTimer);
        navSafetyTimer = null;
      }
    } else if (isInitialLoading) {
      isInitialLoading = false;
      if (initialSafetyTimer) {
        clearTimeout(initialSafetyTimer);
        initialSafetyTimer = null;
      }
    }

    syncDomState();
  }

  async function withPageLoader(task, options = {}) {
    const token = showPageLoader(options);
    try {
      const result = typeof task === "function" ? await task() : await task;
      return result;
    } finally {
      hidePageLoader(token);
    }
  }

  function renderInlineLoader(label = "Đang tải...") {
    const wrap = document.createElement("div");
    wrap.className = "zevx-inline-loader";
    wrap.setAttribute("role", "status");
    wrap.setAttribute("aria-live", "polite");
    wrap.setAttribute("aria-label", label);

    const gif = document.createElement("img");
    gif.className = "zevx-inline-loader-gif";
    gif.src = LOADER_GIF;
    gif.alt = label;
    gif.width = 220;
    gif.height = 146;

    wrap.appendChild(gif);
    return wrap;
  }

  function initNavigationInterceptor() {
    document.addEventListener("click", (e) => {
      // Safe check: event.target must be an Element with closest method
      if (!e || !e.target || typeof e.target.closest !== "function") return;

      const anchor = e.target.closest("a");
      if (!anchor) return;

      // Skip non-navigation, modified clicks, right/middle click, or prevented events
      if (
        e.defaultPrevented ||
        e.button !== 0 ||
        e.ctrlKey ||
        e.metaKey ||
        e.shiftKey ||
        e.altKey ||
        anchor.target === "_blank" ||
        anchor.hasAttribute("download") ||
        anchor.hasAttribute("data-no-loader") ||
        anchor.classList.contains("no-loader")
      ) {
        return;
      }

      const href = anchor.getAttribute("href");
      if (!href) return;

      // Skip special link protocols
      if (
        href.startsWith("#") ||
        href.startsWith("javascript:") ||
        href.startsWith("mailto:") ||
        href.startsWith("tel:")
      ) {
        return;
      }

      try {
        const targetUrl = new URL(anchor.href, window.location.href);

        // Skip cross-origin external navigation
        if (targetUrl.origin !== window.location.origin) {
          return;
        }

        // Skip same-page anchor jumps
        if (
          targetUrl.pathname === window.location.pathname &&
          targetUrl.search === window.location.search &&
          targetUrl.hash
        ) {
          return;
        }

        // Activate navigation loading stream
        showPageLoader({ isNavigation: true });
      } catch {
        // Ignore URL parsing errors
      }
    });
  }

  // Handle browser Back/Forward & BFCache restoration
  window.addEventListener("pageshow", (event) => {
    // ONLY force reset when restored from BFCache (persisted === true)
    // Never reset active API operations on normal initial page load!
    if (event && event.persisted) {
      forceHide();
    }
  });

  window.addEventListener("pagehide", () => {
    isNavigationLoading = false;
    if (navSafetyTimer) {
      clearTimeout(navSafetyTimer);
      navSafetyTimer = null;
    }
  });

  function initLifecycle() {
    ensureLoaderElement();
    initNavigationInterceptor();

    const initialLoader = document.getElementById("zevx-global-loader");
    if (initialLoader && initialLoader.classList.contains("is-initial")) {
      isInitialLoading = true;
      shownAt = Date.now();

      function completeInitialLoading() {
        if (!isInitialLoading) return;
        isInitialLoading = false;
        if (initialSafetyTimer) {
          clearTimeout(initialSafetyTimer);
          initialSafetyTimer = null;
        }
        syncDomState();
      }

      if (document.readyState === "complete") {
        completeInitialLoading();
      } else {
        window.addEventListener("load", completeInitialLoading, { once: true });
        initialSafetyTimer = setTimeout(completeInitialLoading, INITIAL_SAFETY_TIMEOUT_MS);
      }
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initLifecycle, { once: true });
  } else {
    initLifecycle();
  }

  window.ZevXGlobalLoader = Object.freeze({
    show: showPageLoader,
    hide: hidePageLoader,
    showPageLoader,
    hidePageLoader,
    showLoading: showPageLoader,
    hideLoading: hidePageLoader,
    withPageLoader,
    renderInlineLoader,
    ensureLoaderElement,
    isBusy: () => isAnyActive(),
    getActiveCount: () => activeOperations.size + (isInitialLoading ? 1 : 0) + (isNavigationLoading ? 1 : 0),
  });
})();
