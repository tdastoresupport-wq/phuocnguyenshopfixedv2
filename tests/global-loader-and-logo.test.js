import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { minifyHtml } from "../scripts/build-frontend.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");
const publicDir = path.join(rootDir, "public");

const STOREFRONT_HTML_FILES = [
  "index.html",
  "products.html",
  "product-detail.html",
  "cart.html",
  "checkout.html",
  "order-success.html",
  "order-lookup.html",
  "login.html",
  "register.html",
  "profile.html",
  "orders.html",
  "order-detail.html",
  "settings.html",
  "terms.html",
  "privacy.html",
  "warranty.html",
  "guide.html",
  "404.html",
  "design-preview.html",
  "service-detail.html",
  "services.html",
  "wallet.html",
];

const ADMIN_HTML_FILES = [
  "admin/login.html",
  "admin/index.html",
  "admin/products/index.html",
  "admin/categories/index.html",
  "admin/orders/index.html",
  "admin/payments/index.html",
  "admin/users/index.html",
  "admin/banners/index.html",
  "admin/announcements/index.html",
  "admin/media/index.html",
  "admin/reviews/index.html",
  "admin/reports/index.html",
  "admin/settings/index.html",
  "admin/activity/index.html",
  "admin/services/index.html",
  "admin/service-orders/index.html",
];

describe("Phước Nguyễn Store — Global Branded Loading System & Logo Verification", () => {
  test("1. Phuoc Nguyen Store logo, loader and companion assets exist", () => {
    const assets = [
      "assets/images/brand/phuoc-nguyen-store-logo.svg",
      "assets/images/brand/phuoc-nguyen-store-loader.svg",
      "assets/images/mascot/phuoc-nguyen-companion.svg",
    ];
    for (const rel of assets) {
      const full = path.join(publicDir, rel);
      assert.ok(fs.existsSync(full), "Missing branded asset: " + rel);
      assert.ok(fs.statSync(full).size > 100, "Branded asset must not be empty: " + rel);
    }
  });
  test("2. Centralized global-loader.js component exists and implements full contract", () => {
    const loaderJsPath = path.join(publicDir, "assets", "js", "components", "global-loader.js");
    assert.ok(fs.existsSync(loaderJsPath), "global-loader.js component must exist");

    const code = fs.readFileSync(loaderJsPath, "utf8");

    // Must implement required methods
    assert.match(code, /showPageLoader/, "Must implement showPageLoader");
    assert.match(code, /hidePageLoader/, "Must implement hidePageLoader");
    assert.match(code, /withPageLoader/, "Must implement withPageLoader");
    assert.match(code, /renderInlineLoader/, "Must implement renderInlineLoader");
    assert.match(code, /ZevXGlobalLoader/, "Must register window.ZevXGlobalLoader");

    // Timing and safety protections
    assert.match(code, /MIN_DISPLAY_MS\s*=\s*350/, "Must enforce 350ms minimum display threshold");
    assert.match(code, /SAFETY_TIMEOUT_MS\s*=\s*12000/, "Must enforce 12s safety timeout protection");
    assert.match(code, /pageshow/, "Must handle browser back/forward and BFCache restoration");
    assert.match(code, /phuoc-nguyen-store-loader\.svg/, "Must use exact phuoc-nguyen-store-loader.svg asset");

    // Strict CSP compliance (zero inline styles)
    assert.doesNotMatch(code, /\.style\.[a-zA-Z]+\s*=/, "Must not mutate element.style.*");
    assert.doesNotMatch(code, /setAttribute\(\s*["']style["']/, "Must not setAttribute('style', ...)");
  });

  test("3. All storefront HTML pages integrate the centralized loader, preload and logo", () => {
    for (const rel of STOREFRONT_HTML_FILES) {
      const fullPath = path.join(publicDir, rel);
      assert.ok(fs.existsSync(fullPath), `Missing storefront HTML: ${rel}`);
      const html = minifyHtml(fs.readFileSync(fullPath, "utf8"));

      assert.match(html, /global-loader\.js/, `${rel} must link global-loader.js`);
      assert.match(html, /id=["']zevx-global-loader["']/, `${rel} must include #zevx-global-loader`);
      assert.match(html, /phuoc-nguyen-store-loader\.svg/, `${rel} must preload/reference phuoc-nguyen-store-loader.svg`);
      assert.match(html, /role=["']status["']/, `${rel} loader must have role="status"`);
      assert.match(html, /aria-label=["']Đang tải Phước Nguyễn Store["']/, `${rel} loader must have accessible aria-label`);
      assert.match(html, /phuoc-nguyen-store-logo\.svg/, `${rel} must reference phuoc-nguyen-store-logo.svg for header brand`);
    }
  });

  test("4. All admin HTML pages integrate the centralized loader (type=module) and logo", () => {
    for (const rel of ADMIN_HTML_FILES) {
      const fullPath = path.join(publicDir, rel);
      assert.ok(fs.existsSync(fullPath), `Missing admin HTML: ${rel}`);
      const html = minifyHtml(fs.readFileSync(fullPath, "utf8"));

      assert.match(html, /<script\b[^>]*type=["']module["'][^>]*global-loader\.js/, `${rel} must load global-loader.js as type="module"`);
      assert.match(html, /id=["']zevx-global-loader["']/, `${rel} must include #zevx-global-loader`);
      assert.match(html, /phuoc-nguyen-store-loader\.svg/, `${rel} must preload/reference phuoc-nguyen-store-loader.svg`);
      assert.match(html, /phuoc-nguyen-store-logo\.svg/, `${rel} must display phuoc-nguyen-store-logo.svg in admin sidebar/banner`);
    }
  });

  test("5. Shared header.js and footer.js point to the Phuoc Nguyen Store logo", () => {
    const headerJs = fs.readFileSync(path.join(publicDir, "assets", "js", "components", "header.js"), "utf8");
    const footerJs = fs.readFileSync(path.join(publicDir, "assets", "js", "components", "footer.js"), "utf8");

    assert.match(headerJs, /phuoc-nguyen-store-logo\.svg/, "header.js must use the Phuoc Nguyen Store logo");
    assert.match(footerJs, /phuoc-nguyen-store-logo\.svg/, "footer.js must use the Phuoc Nguyen Store logo");
    assert.match(footerJs, /phuoc-nguyen-companion\.svg/, "footer.js must use the PN companion");
  });

  test("6. CSS design systems include complete dark gaming styling for the global loader", () => {
    const dsCss = fs.readFileSync(path.join(publicDir, "assets", "css", "design-system.css"), "utf8");
    const adminCss = fs.readFileSync(path.join(publicDir, "admin", "assets", "css", "admin.css"), "utf8");

    for (const [name, css] of [["design-system.css", dsCss], ["admin.css", adminCss]]) {
      assert.match(css, /\.zevx-global-loader/, `${name} must define .zevx-global-loader`);
      assert.match(css, /#080b14/, `${name} must use #080b14 deep dark background`);
      assert.match(css, /\.zevx-loader-stage/, `${name} must define .zevx-loader-stage`);
      assert.match(css, /\.zevx-loader-glow/, `${name} must define .zevx-loader-glow`);
      assert.match(css, /\.zevx-loader-gif/, `${name} must define .zevx-loader-gif`);
      assert.match(css, /prefers-reduced-motion:\s*reduce/, `${name} must support reduced motion`);
      assert.match(css, /\.zevx-inline-loader/, `${name} must define .zevx-inline-loader`);
    }
  });

  test("7. Legacy user-facing loading UI indicators replaced with branded GIF", () => {
    const cartJs = fs.readFileSync(path.join(publicDir, "assets", "js", "cart.js"), "utf8");
    const checkoutJs = fs.readFileSync(path.join(publicDir, "assets", "js", "checkout.js"), "utf8");
    const orderLookupJs = fs.readFileSync(path.join(publicDir, "assets", "js", "order-lookup.js"), "utf8");
    const orderSuccessJs = fs.readFileSync(path.join(publicDir, "assets", "js", "order-success.js"), "utf8");
    const prodDetailJs = fs.readFileSync(path.join(publicDir, "assets", "js", "product-detail.js"), "utf8");

    assert.match(cartJs, /phuoc-nguyen-store-loader\.svg/, "cart.js must use phuoc-nguyen-store-loader.svg");
    assert.match(checkoutJs, /phuoc-nguyen-store-loader\.svg/, "checkout.js must use phuoc-nguyen-store-loader.svg");
    assert.match(orderLookupJs, /phuoc-nguyen-store-loader\.svg/, "order-lookup.js must use phuoc-nguyen-store-loader.svg");
    assert.match(orderSuccessJs, /phuoc-nguyen-store-loader\.svg/, "order-success.js must use phuoc-nguyen-store-loader.svg");
    assert.match(prodDetailJs, /phuoc-nguyen-store-loader\.svg/, "product-detail.js must use phuoc-nguyen-store-loader.svg");
  });

  test("8. Forensic Audit Bug 1: Zero occurrences of undeclared SPINNER_CYBER in JS codebase", () => {
    const jsDir = path.join(publicDir, "assets", "js");
    const adminJsDir = path.join(publicDir, "admin", "assets", "js");

    const scanDirectory = (dir) => {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          scanDirectory(fullPath);
        } else if (entry.isFile() && entry.name.endsWith(".js")) {
          const content = fs.readFileSync(fullPath, "utf8");
          assert.doesNotMatch(
            content,
            /\bSPINNER_CYBER\b/,
            `File ${path.relative(publicDir, fullPath)} contains obsolete undeclared SPINNER_CYBER`
          );
        }
      }
    };

    scanDirectory(jsDir);
    scanDirectory(adminJsDir);
  });

  test("9. Forensic Audit Bug 2: pageshow BFCache protection & token-based loading streams", () => {
    const loaderJs = fs.readFileSync(path.join(publicDir, "assets", "js", "components", "global-loader.js"), "utf8");

    // Must check event.persisted
    assert.match(loaderJs, /event\.persisted/, "pageshow listener must verify event.persisted before hard reset");

    // Must manage separate streams: initial, navigation, operation
    assert.match(loaderJs, /isInitialLoading/, "Must track initial page load stream");
    assert.match(loaderJs, /isNavigationLoading/, "Must track navigation loading stream");
    assert.match(loaderJs, /activeOperations/, "Must track operation loading stream via Set or map");
    assert.match(loaderJs, /isBusy/, "Must provide isBusy method to check all loading streams");
  });

  test("10. Forensic Audit Bug 3: checkout.js closes loader on API failure and preserves idempotency", () => {
    const checkoutJs = fs.readFileSync(path.join(publicDir, "assets", "js", "checkout.js"), "utf8");

    // Must have hidePageLoader in catch or finally
    assert.match(checkoutJs, /catch\s*\([a-zA-Z0-9_]+\)\s*\{[\s\S]*?hidePageLoader/, "checkout.js must close loader in catch block on failure");
    assert.match(checkoutJs, /createOrder/, "checkout.js must call createOrder");
    assert.match(checkoutJs, /idempotencyKey/, "checkout.js must preserve idempotencyKey");
  });

  test("11. Forensic Audit Bug 4 & 5: admin.js closes loader in all branches and has no duplicate nav listeners", () => {
    const adminJs = fs.readFileSync(path.join(publicDir, "admin", "assets", "js", "admin.js"), "utf8");

    // Must have finally block closing loader in initAdminApp
    assert.match(adminJs, /finally\s*\{[\s\S]*?hidePageLoader\(/, "initAdminApp must use finally to guarantee loader dismissal");

    // Must have single navigation handler, not duplicate .admin-nav-item listeners
    const navListenerMatches = adminJs.match(/admin-nav-item/g) || [];
    assert.ok(navListenerMatches.length <= 3, "admin.js must not register duplicate admin-nav-item click listeners");
  });

  test("12. Script order audit: global-loader.js executes before controllers in all HTML files", () => {
    const allFiles = [...STOREFRONT_HTML_FILES, ...ADMIN_HTML_FILES];

    for (const rel of allFiles) {
      const fullPath = path.join(publicDir, rel);
      const html = minifyHtml(fs.readFileSync(fullPath, "utf8"));

      const loaderIndex = html.indexOf("global-loader.js");
      assert.ok(loaderIndex !== -1, `${rel} must include global-loader.js`);

      // If page includes controller scripts (like api.js, checkout.js, cart.js, admin.js, dashboard.js)
      const controllerPatterns = [/assets\/js\/api\.js/, /assets\/js\/checkout\.js/, /assets\/js\/cart\.js/, /admin\/assets\/js\/admin\.js/];
      for (const pattern of controllerPatterns) {
        const match = pattern.exec(html);
        if (match) {
          const controllerIndex = match.index;
          assert.ok(
            loaderIndex < controllerIndex,
            `${rel}: global-loader.js (index ${loaderIndex}) must appear before controller ${pattern} (index ${controllerIndex})`
          );
        }
      }
    }
  });
});
