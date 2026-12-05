/**
 * Phước Nguyễn Store — Browser Security Compatibility Module
 *
 * This file intentionally does not attempt to detect DevTools, block keyboard
 * shortcuts, or claim that browser-side messages are security controls.
 * Transaction authorization, pricing, inventory, sessions and payments remain
 * server-authoritative in the Worker and D1 layers.
 */
(() => {
  "use strict";

  if (typeof window === "undefined" || window.__zevx_security_initialized) return;
  window.__zevx_security_initialized = true;

  // Keep the historical global name for existing scripts; it is not a security boundary.
  window.ZevXSecurity = Object.freeze({
    version: "5.0.0",
    architecture: "Cloudflare Pages + Workers + D1",
    resilient: true
  });
})();
