/**
 * Automated Test Suite — ZevX Store — Visual Re-Art Direction & UI/UX Recovery
 *
 * Verifies end-to-end UI/UX, CSP, Accessibility, Merchandising Truthfulness,
 * Security & Route Parity across all 32 HTML pages + 503 Maintenance Gate:
 * 1. Crystal Gaming Commerce Design System & Token Integrity
 * 2. Strict CSP Compliance (Zero <style>, zero style="", zero inline <script>, zero .style mutations)
 * 3. Storefront Shell Parity, Footer Route Correctness & Zero Public Design Preview Leak
 * 4. Truthful Merchandising (Zero fake timers/counts/0987654321/ORD-xxxxxx/generic icon libs)
 * 5. Accessible Form Labels, Landmarks, Skip-Links & Keyboard Drawer/Modal Support
 * 6. Loading Timeout & API Error Recovery + Order Access Token Header Protection
 * 7. Admin Operational Slate 12-Page Sidebar Parity & ES Module Integrity
 * 8. Original Brand & Product SVG Asset Existence & Validity
 * 9. Live Local Worker Route, D1 503 Gate & Category Filter Smoke Verification
 */

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { renderDatabaseUnavailableHtml } from "../src/lib/database-health.js";
import { startLocalWorkerServer } from "../scripts/local-worker-harness.js";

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
];

const ADMIN_AUTHENTICATED_HTML_FILES = [
  "admin/index.html",
  "admin/products/index.html",
  "admin/ff-blindbox/index.html",
  "admin/categories/index.html",
  "admin/sellers/index.html",
  "admin/services/index.html",
  "admin/service-orders/index.html",
  "admin/orders/index.html",
  "admin/payments/index.html",
  "admin/reviews/index.html",
  "admin/banners/index.html",
  "admin/announcements/index.html",
  "admin/media/index.html",
  "admin/users/index.html",
  "admin/reports/index.html",
  "admin/security/index.html",
  "admin/activity/index.html",
  "admin/settings/index.html",
];

const ALL_32_HTML_FILES = [
  ...STOREFRONT_HTML_FILES,
  "admin/login.html",
  ...ADMIN_AUTHENTICATED_HTML_FILES,
];

function collectJsFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectJsFiles(full));
    else if (entry.isFile() && entry.name.endsWith(".js")) out.push(full);
  }
  return out;
}

function stripJsComments(code) {
  return code
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
}

describe("Phước Nguyễn Store — Ocean Blue UI/UX Regression Suite", () => {
  test("1. Design System & Ocean Blue Commerce tokens exist and support reduced motion", () => {
    const mainCss = fs.readFileSync(
      path.join(publicDir, "assets", "css", "main.css"),
      "utf8"
    );
    const dsCss = fs.readFileSync(
      path.join(publicDir, "assets", "css", "design-system.css"),
      "utf8"
    );
    const storefrontCss = fs.readFileSync(
      path.join(publicDir, "assets", "css", "storefront.css"),
      "utf8"
    );
    const responsiveCss = fs.readFileSync(
      path.join(publicDir, "assets", "css", "responsive.css"),
      "utf8"
    );
    const combinedCss = `${mainCss}\n${dsCss}\n${storefrontCss}\n${responsiveCss}`;

    assert.match(mainCss, /#f6f7fb/i, "Light-first Crystal Slate background token must exist in main.css");
    assert.match(mainCss, /#1268b2/i, "Ocean Blue primary brand token must exist in main.css");
    assert.match(mainCss, /#0f65b1/i, "Ocean Blue hover token must exist in main.css");
    assert.match(combinedCss, /tabular-nums/, "Tabular numeric alignment must be defined for prices");
    assert.match(combinedCss, /prefers-reduced-motion:\s*reduce/, "Reduced motion media query must exist");
    assert.match(responsiveCss, /@media/, "responsive.css must define responsive breakpoints");
    assert.match(mainCss, /--color-bg:\s*#080b14/i, "Premium Dark background token must be active");
    assert.match(storefrontCss, /OCEAN BLUE GAMING COMMERCE/i, "Ocean Blue storefront layer must exist");
    const globalMainJs = fs.readFileSync(path.join(publicDir, "assets", "js", "main.js"), "utf8");
    assert.match(globalMainJs, /IntersectionObserver/, "Page motion must use IntersectionObserver rather than scroll polling");
    assert.match(storefrontCss, /prefers-reduced-motion:\s*reduce/, "Premium motion must respect reduced-motion preferences");
  });

  test("2. Strict CSP compliance across all 32 HTML pages, 503 gate, and frontend JS", () => {
    for (const rel of ALL_32_HTML_FILES) {
      const full = path.join(publicDir, rel);
      assert.ok(fs.existsSync(full), `Expected HTML file missing: ${rel}`);
      const html = fs.readFileSync(full, "utf8");

      assert.doesNotMatch(html, /<style[\s>]/i, `${rel} must not contain inline <style>`);
      assert.doesNotMatch(html, /\sstyle\s*=/i, `${rel} must not contain inline style="" attribute`);

      // Every <script> tag must load an external src
      const scriptTags = html.match(/<script\b[^>]*>/gi) || [];
      for (const tag of scriptTags) {
        assert.match(tag, /\bsrc\s*=\s*["'][^"']+["']/i, `${rel} has inline <script> without src: ${tag}`);
      }
    }

    const maintHtml = renderDatabaseUnavailableHtml();
    assert.doesNotMatch(maintHtml, /<style[\s>]/i, "503 Maintenance HTML must not use inline <style>");
    assert.match(maintHtml, /\/assets\/css\/maintenance\.css/, "503 Maintenance HTML must link maintenance.css");

    const jsFiles = [
      ...collectJsFiles(path.join(publicDir, "assets", "js")),
      ...collectJsFiles(path.join(publicDir, "admin", "assets", "js")),
    ];
    for (const jsPath of jsFiles) {
      const code = stripJsComments(fs.readFileSync(jsPath, "utf8"));
      const relJs = path.relative(rootDir, jsPath);
      assert.doesNotMatch(
        code,
        /\.style\.[a-zA-Z]+\s*=/,
        `${relJs} must not mutate element.style.* directly under style-src 'self'`
      );
      assert.doesNotMatch(
        code,
        /setAttribute\(\s*["']style["']/,
        `${relJs} must not set style attribute dynamically`
      );
    }
  });

  test("3. Storefront shell consistency, footer route accuracy & no Design Preview leak", () => {
    const headerJs = stripJsComments(
      fs.readFileSync(
        path.join(publicDir, "assets", "js", "components", "header.js"),
        "utf8"
      )
    );
    const footerJs = stripJsComments(
      fs.readFileSync(
        path.join(publicDir, "assets", "js", "components", "footer.js"),
        "utf8"
      )
    );

    assert.doesNotMatch(headerJs, /design-preview/i, "header.js must never link to design-preview.html");
    assert.doesNotMatch(footerJs, /design-preview/i, "footer.js must never link to design-preview.html");

    for (const policyPage of ["/terms.html", "/privacy.html", "/warranty.html", "/guide.html"]) {
      assert.ok(
        footerJs.includes(policyPage),
        `footer.js must link accurately to ${policyPage}`
      );
    }

    for (const rel of STOREFRONT_HTML_FILES) {
      const html = fs.readFileSync(path.join(publicDir, rel), "utf8");
      assert.match(html, /design-system\.css/, `${rel} must load design-system.css`);
      assert.match(html, /class=["'][^"']*skip-link/, `${rel} must include accessible skip-link`);
      assert.match(html, /<main\b[^>]*id=["']main-content["']/i, `${rel} must have <main id="main-content">`);

      if (rel !== "design-preview.html") {
        assert.doesNotMatch(
          html,
          /design-preview\.html/i,
          `Public page ${rel} must never link to design-preview.html`
        );
      } else {
        assert.match(html, /noindex,\s*nofollow/i, "design-preview.html must set robots noindex, nofollow");
      }
    }
  });

  test("4. Zero banned icon fonts, zero fake urgency/numbers & truthful seed data", () => {
    const bannedCaseInsensitive = [
      "font-awesome",
      "fontawesome",
      "bootstrap-icons",
      "lucide",
      "material-icons",
      "0987.654.321",
      "0987654321",
    ];

    for (const rel of ALL_32_HTML_FILES) {
      const html = fs.readFileSync(path.join(publicDir, rel), "utf8");
      for (const banned of bannedCaseInsensitive) {
        assert.ok(
          !html.toLowerCase().includes(banned.toLowerCase()),
          `${rel} contains banned token/placeholder: ${banned}`
        );
      }
      assert.doesNotMatch(html, /\bORD-[A-Z0-9-]+/, `${rel} must not contain fake ORD-xxxxxx order placeholders`);
      assert.doesNotMatch(html, /\bfa-[a-z0-9-]+/i, `${rel} must not use FontAwesome classes`);
      assert.doesNotMatch(html, /\bbi-[a-z0-9-]+/i, `${rel} must not use Bootstrap Icon classes`);
    }

    const seedSql = fs.readFileSync(path.join(rootDir, "seeds", "seed.sql"), "utf8");
    assert.doesNotMatch(seedSql, /product-placeholder\.svg/, "Seeded products must use dedicated SVG product artwork");
  });

  test("5. Accessible form labels across all 32 HTML pages & keyboard drawer/modal support", () => {
    for (const rel of ALL_32_HTML_FILES) {
      const html = fs.readFileSync(path.join(publicDir, rel), "utf8");
      const controls = html.match(/<(input|select|textarea)\b[^>]*>/gi) || [];

      for (const tag of controls) {
        if (/type\s*=\s*["']hidden["']/i.test(tag)) continue;
        const hasAriaLabel = /\baria-label(ledby)?\s*=\s*["'][^"']+["']/i.test(tag);
        const idMatch = tag.match(/\bid\s*=\s*["']([^"']+)["']/i);
        const hasMatchingFor =
          idMatch && new RegExp(`for\\s*=\\s*["']${idMatch[1]}["']`, "i").test(html);

        assert.ok(
          hasAriaLabel || hasMatchingFor,
          `${rel} has form control without <label for="..."> or aria-label: ${tag}`
        );
      }
    }

    const headerJs = fs.readFileSync(
      path.join(publicDir, "assets", "js", "components", "header.js"),
      "utf8"
    );
    const adminJs = fs.readFileSync(
      path.join(publicDir, "admin", "assets", "js", "admin.js"),
      "utf8"
    );
    assert.match(headerJs, /Escape/, "Storefront mobile drawer must close on Escape key");
    assert.match(adminJs, /Escape/, "Admin modals/drawer must close on Escape key");
  });

  test("6. API client timeout, error recovery & order access token header protection", () => {
    const apiJs = stripJsComments(
      fs.readFileSync(path.join(publicDir, "assets", "js", "api.js"), "utf8")
    );
    const checkoutJs = stripJsComments(
      fs.readFileSync(path.join(publicDir, "assets", "js", "checkout.js"), "utf8")
    );
    const orderSuccessJs = stripJsComments(
      fs.readFileSync(
        path.join(publicDir, "assets", "js", "order-success.js"),
        "utf8"
      )
    );
    const productsJs = stripJsComments(
      fs.readFileSync(path.join(publicDir, "assets", "js", "products.js"), "utf8")
    );

    assert.match(apiJs, /AbortController/, "api.js must enforce request timeout via AbortController");
    assert.match(apiJs, /X-Order-Token/, "api.js must send guest order token via X-Order-Token header");
    assert.doesNotMatch(
      checkoutJs,
      /order-success\.html\?[^\n`"']*token=/i,
      "checkout.js must never append ?token= to order-success redirect URL"
    );
    assert.match(
      orderSuccessJs,
      /searchParams\.delete\(["']token["']\)/,
      "order-success.js must scrub any legacy ?token= param from browser URL"
    );
    assert.match(
      orderSuccessJs,
      /Chờ Thanh Toán/i,
      "order-success.js must clearly distinguish pending/unpaid orders from paid orders"
    );
    assert.match(
      productsJs,
      /Thử lại|Tải lại/i,
      "products.js must provide actionable retry UI on API failure"
    );
  });

  test("7. Admin Control Panel 16-item sidebar parity & ES module script integrity", () => {
    for (const rel of ADMIN_AUTHENTICATED_HTML_FILES) {
      const html = fs.readFileSync(path.join(publicDir, rel), "utf8");
      assert.match(
        html,
        /\/admin\/payments\/index\.html/,
        `${rel} sidebar must include /admin/payments/index.html`
      );
      assert.match(
        html,
        /\/admin\/announcements\/index\.html/,
        `${rel} sidebar must include /admin/announcements/index.html`
      );
      assert.match(
        html,
        /\/admin\/sellers\/index\.html/,
        `${rel} sidebar must include /admin/sellers/index.html`
      );
      assert.match(
        html,
        /\/admin\/ff-blindbox\/index\.html/,
        `${rel} sidebar must include /admin/ff-blindbox/index.html`
      );
      assert.match(
        html,
        /\/admin\/security\/index\.html/,
        `${rel} sidebar must include /admin/security/index.html`
      );
      const navLinks = html.match(/class=["'][^"']*admin-nav-item\b/g) || [];
      assert.ok(
        navLinks.length >= 17 && navLinks.length <= 19,
        `${rel} must render all unified Admin sidebar navigation items (found ${navLinks.length})`
      );

      const scripts = html.match(/<script\b[^>]*>/gi) || [];
      for (const s of scripts) {
        assert.match(s, /type=["']module["']/i, `${rel} scripts must use type="module": ${s}`);
      }
    }
  });

  test("8. Original SVG artwork & referenced local assets exist and are valid", () => {
    const requiredSvgs = [
      "assets/images/brand/logo-light.svg",
      "assets/images/brand/logo-dark.svg",
      "assets/images/brand/favicon.svg",
      "assets/images/banners/banner-hero-main.svg",
      "assets/images/banners/banner-season-promo.svg",
      "assets/images/categories/cat-roblox-items.svg",
      "assets/images/categories/cat-gamepasses.svg",
      "assets/images/categories/cat-accounts.svg",
      "assets/images/categories/cat-services.svg",
      "assets/images/products/prod-dark-blade.svg",
      "assets/images/products/prod-robux-pack.svg",
      "assets/images/products/prod-blox-account.svg",
      "assets/images/products/prod-boost-service.svg",
      "assets/images/products/prod-dragon-fruit.svg",
      "assets/images/products/prod-vip-server.svg",
      "assets/images/payments/vietqr-transfer-card.svg",
      "assets/images/placeholders/product-placeholder.svg",
    ];

    for (const rel of requiredSvgs) {
      const full = path.join(publicDir, rel);
      assert.ok(fs.existsSync(full), `Missing required SVG asset: ${rel}`);
      const content = fs.readFileSync(full, "utf8");
      assert.match(content, /<svg\b/i, `${rel} must contain valid <svg> root`);
      assert.doesNotMatch(content, /<script\b/i, `${rel} must not contain embedded <script>`);
    }
  });

  test("9. Live local Worker route & category filter smoke verification", async () => {
    const harness = await startLocalWorkerServer({ port: 4195 });
    try {
      const healthRes = await fetch(`${harness.origin}/api/health`);
      assert.equal(healthRes.status, 200);
      const healthJson = await healthRes.json();
      assert.equal(healthJson.success, true);

      // Verify category filter actually filters results
      const allRes = await fetch(`${harness.origin}/api/v1/products`);
      const allJson = await allRes.json();
      const filteredRes = await fetch(`${harness.origin}/api/v1/products?category=accounts`);
      const filteredJson = await filteredRes.json();

      const allItems = allJson.data.items;
      const filteredItems = filteredJson.data.items;

      assert.ok(Array.isArray(allItems) && allItems.length >= 4);
      assert.ok(Array.isArray(filteredItems) && filteredItems.length >= 2);
      assert.ok(allItems.length > filteredItems.length, "Category filter must narrow returned items");
      for (const p of filteredItems) {
        assert.equal(p.category_slug, "accounts");
      }

      // Verify all key HTML routes return 200
      for (const route of ["/", "/products.html", "/terms.html", "/privacy.html", "/warranty.html", "/guide.html", "/admin/login.html"]) {
        const r = await fetch(`${harness.origin}${route}`);
        assert.equal(r.status, 200, `Expected HTTP 200 on ${route}`);
      }

      // Verify D1 outage returns HTTP 503 with external stylesheet
      const downRes = await fetch(`${harness.origin}/`, {
        headers: { "x-sim-mode": "db_down" },
      });
      assert.equal(downRes.status, 503);
      const downHtml = await downRes.text();
      assert.match(downHtml, /maintenance\.css/);
    } finally {
      await harness.close();
    }
  });

  test("10. High-Fidelity Raster Artworks (WebP + PNG) exist, are valid non-empty files", () => {
    const requiredRasters = [
      "assets/images/banners/hero-bg.webp",
      "assets/images/banners/hero-bg.png",
      "assets/images/banners/hero-mobile-bg.webp",
      "assets/images/banners/hero-mobile-bg.png",
      "assets/images/banners/banner-season-promo.webp",
      "assets/images/banners/banner-season-promo.png",
      "assets/images/banners/hero-foreground.webp",
      "assets/images/banners/hero-foreground.png",
      "assets/images/banners/hero-floating-1.webp",
      "assets/images/banners/hero-floating-1.png",
      "assets/images/banners/hero-floating-2.webp",
      "assets/images/banners/hero-floating-2.png",
      "assets/images/categories/cat-roblox-items.webp",
      "assets/images/categories/cat-roblox-items.png",
      "assets/images/categories/cat-gamepasses.webp",
      "assets/images/categories/cat-gamepasses.png",
      "assets/images/categories/cat-accounts.webp",
      "assets/images/categories/cat-accounts.png",
      "assets/images/categories/cat-services.webp",
      "assets/images/categories/cat-services.png",
      "assets/images/mascot/mascot-3d-idle.webp",
      "assets/images/mascot/mascot-3d-idle.png",
      "assets/images/mascot/mascot-3d-happy.webp",
      "assets/images/mascot/mascot-3d-happy.png",
      "assets/images/mascot/mascot-3d-security.webp",
      "assets/images/mascot/mascot-3d-security.png",
      "assets/images/products/prod-dark-blade.webp",
      "assets/images/products/prod-dark-blade.png",
      "assets/images/products/prod-robux-pack.webp",
      "assets/images/products/prod-robux-pack.png",
      "assets/images/products/prod-blox-account.webp",
      "assets/images/products/prod-blox-account.png",
      "assets/images/products/prod-boost-service.webp",
      "assets/images/products/prod-boost-service.png",
      "assets/images/products/prod-dragon-fruit.webp",
      "assets/images/products/prod-dragon-fruit.png",
      "assets/images/products/prod-vip-server.webp",
      "assets/images/products/prod-vip-server.png",
      "assets/images/products/prod-kitsune.webp",
      "assets/images/products/prod-kitsune.png",
    ];

    for (const rel of requiredRasters) {
      const full = path.join(publicDir, rel);
      assert.ok(fs.existsSync(full), `Missing required raster asset: ${rel}`);
      const stat = fs.statSync(full);
      assert.ok(stat.size > 1000, `Raster asset ${rel} must be non-empty (was ${stat.size} bytes)`);
    }
  });

  test("11. Hero section implements the Phuoc Nguyen Store ocean-blue identity", () => {
    const indexHtml = fs.readFileSync(path.join(publicDir, "index.html"), "utf8");
    assert.match(indexHtml, /class="phuoc-brand-hero"/, "Homepage must render the branded hero section");
    assert.match(indexHtml, /PHƯỚC NGUYỄN STORE/, "Hero must name the current shop");
    assert.match(indexHtml, /class="phuoc-brand-hero-monogram">PN</, "Hero must display the PN monogram");
    assert.match(indexHtml, /phuoc-brand-hero-orbit/, "Hero must include its custom orbital art layers");
    assert.match(indexHtml, /href="\/products\.html"/, "Hero must link to the product catalogue");
    assert.doesNotMatch(indexHtml, /zevx-video-banner/, "Legacy ZevX video banner must not remain on the branded homepage");
  });;
});
