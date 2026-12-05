import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { resolvePaymentPublicOrigin } from "../src/services/payment.service.js";
import { sanitizeImageUrl } from "../public/seller/assets/js/seller-common.js";

import { minifyHtml } from "../scripts/build-frontend.js";
import { handleStorefrontConfigApi, handleStorefrontBrandCssApi } from "../src/api/storefront-config.js";
import {
  parseWranglerPagesProjectName,
  validateDeployPreflight,
} from "../scripts/deploy-pages.mjs";

test("white-label build replaces the old brand and injects one runtime layer", () => {
  const source = `<!doctype html>
<html><head>
<title>ZevX Store — Trang chủ</title>
<link rel="canonical" href="https://zevxstorez.pages.dev/">
<meta name="google-site-verification" content="old-domain-token">
<link rel="preload" href="/assets/images/zevx-store-loading.gif" as="image" type="image/gif">
</head><body>
<img class="brand-logo-img" src="/assets/images/brand/zevx-store-logo.gif" alt="ZevX Store">
<img src="/assets/images/mascot/mascot-happy.svg" alt="Legacy mascot">
<p>Chào mừng đến ZevX Store</p>
</body></html>`;

  const built = minifyHtml(source);
  assert.match(built, /Phước Nguyễn Store/);
  assert.match(built, /phuoc-nguyen-store-logo\.svg/);
  assert.match(built, /phuoc-nguyen-store-loader\.svg/);
  assert.ok(built.includes("phuoc-nguyen-companion.svg"));
  assert.match(built, /assets\/js\/brand\.js/);
  assert.match(built, /assets\/css\/brand-refinement\.css/);
  assert.match(built, /assets\/css\/storefront-v2\.css/);
  assert.equal((built.match(/storefront-v2\.css/g) || []).length, 1);
  assert.equal((built.match(/assets\/css\/brand-refinement\.css/g) || []).length, 1);
  assert.doesNotMatch(built, /ZevX Store|zevxstorez\.pages\.dev|google-site-verification/);

  const rebuilt = minifyHtml(built);
  assert.equal((rebuilt.match(/assets\/js\/brand\.js/g) || []).length, 1);
  assert.equal((rebuilt.match(/assets\/css\/brand-refinement\.css/g) || []).length, 1);
});

test("Phuoc Nguyen homepage removes legacy campaign art and uses a clear purchase flow", () => {
  const homepage = fs.readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  const built = minifyHtml(homepage);
  const homeController = fs.readFileSync(new URL("../public/assets/js/home.js", import.meta.url), "utf8");

  assert.match(homepage, /phuoc-brand-hero/);
  assert.match(homepage, /phuoc-brand-companion/);
  assert.match(homepage, /purchase-flow-section/);
  assert.match(homepage, /purchase-flow-step/);
  assert.doesNotMatch(homepage, /ZevX Store|banner-super-sale|banner-season-promo|zevx-banner-poster/i);
  assert.doesNotMatch(homepage, /promo-spotlight-card|storefront-intro-panel|trust-grid/);

  assert.match(built, /Phước Nguyễn Store/);
  assert.match(built, /brand-refinement\.css/);
  assert.doesNotMatch(built, /ZevX Store|banner-super-sale|banner-season-promo|zevx-banner-poster/i);
  assert.doesNotMatch(homeController, /zevx-video-banner|initVideoBanner|initScrollReveal|\\[ZevX Banner\\]/i);
});

test("storefront HTML source pages contain no legacy ZevX identity or asset paths", () => {
  const pages = [
    "index.html", "products.html", "product-detail.html", "services.html",
    "service-detail.html", "cart.html", "checkout.html", "order-success.html",
    "order-lookup.html", "login.html", "register.html", "profile.html",
    "orders.html", "order-detail.html", "settings.html", "404.html",
    "guide.html", "privacy.html", "terms.html", "warranty.html"
  ];
  const legacy = /ZevX Store|Zevy|zevx-store-logo\.gif|zevx-store-loading\.gif|\/assets\/images\/mascot\/(?!phuoc-nguyen-companion\.svg)/i;

  for (const page of pages) {
    const html = fs.readFileSync(new URL("../public/" + page, import.meta.url), "utf8");
    assert.doesNotMatch(html, legacy, page + " must use the Phước Nguyễn Store identity and assets");
  }
});

test("public storefront config exposes only allowlisted brand fields", async () => {
  const settings = new Map([
    ["store_name", "Phước Nguyễn Store"],
    ["brand_primary", "#1268b2"],
    ["brand_primary_hover", "not-a-color"],
    ["brand_accent", "#58c9ff"],
    ["brand_logo_url", "/assets/images/%2e%2e/evil.svg"],
    ["brand_favicon_url", "https://evil.example/favicon.svg"],
    ["support_telegram", "https://t.me/phuocnguyen"],
    ["store_url", "https://phuocnguyen.example/path"],
    ["SEPAY_API_TOKEN", "must-never-be-exposed"]
  ]);

  const env = {
    APP_NAME: "Fallback Store",
    DB: {
      prepare(sql) {
        assert.match(sql, /site_settings/);
        return {
          bind(...keys) {
            return {
              async all() {
                return {
                  results: keys
                    .filter((key) => settings.has(key))
                    .map((key) => ({ setting_key: key, setting_value: settings.get(key) }))
                };
              }
            };
          }
        };
      }
    }
  };

  const response = await handleStorefrontConfigApi(
    new Request("https://shop.example/api/v1/storefront/config"),
    env
  );
  const payload = await response.json();
  const brand = payload.data.brand;

  assert.equal(response.status, 200);
  assert.equal(brand.store_name, "Phước Nguyễn Store");
  assert.equal(brand.brand_primary, "#1268b2");
  assert.equal(brand.brand_primary_hover, "#0f65b1");
  assert.equal(brand.brand_logo_url, "/assets/images/brand/phuoc-nguyen-store-logo.svg");
  assert.equal(brand.brand_favicon_url, "/assets/images/brand/favicon.svg");
  assert.equal(brand.support_telegram, "https://t.me/phuocnguyen");
  assert.equal(brand.store_url, "https://phuocnguyen.example");
  assert.equal(Object.hasOwn(brand, "SEPAY_API_TOKEN"), false);
  assert.equal(JSON.stringify(payload).includes("must-never-be-exposed"), false);
});

test("public storefront config uses safe defaults when settings are unavailable", async () => {
  const response = await handleStorefrontConfigApi(
    new Request("https://shop.example/api/v1/storefront/config"),
    {
      APP_NAME: "Phước Nguyễn Store",
      DB: { prepare() { throw new Error("D1 unavailable"); } }
    }
  );

  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(payload.data.brand.store_name, "Phước Nguyễn Store");
  assert.equal(payload.data.brand.brand_primary, "#1268b2");
});

test("public storefront config rejects write methods", async () => {
  const response = await handleStorefrontConfigApi(
    new Request("https://shop.example/api/v1/storefront/config", { method: "POST" }),
    { DB: {} }
  );
  assert.equal(response.status, 405);
});

test("Cloudflare deploy guard reads customer Pages project and independent D1 IDs from Wrangler", () => {
  const wrangler = `name = "customer-blue-store"
pages_build_output_dir = "./dist"

[[d1_databases]]
binding = "DB"
database_name = "customer-blue-store-db"
database_id = "11111111-1111-4111-8111-111111111111"

[env.production]
name = "customer-blue-store"

[[env.production.d1_databases]]
binding = "DB"
database_name = "customer-blue-store-db"
database_id = "11111111-1111-4111-8111-111111111111"

[env.preview]
name = "customer-blue-store"

[[env.preview.d1_databases]]
binding = "DB"
database_name = "customer-blue-store-preview-db"
database_id = "22222222-2222-4222-8222-222222222222"
`;

  assert.equal(parseWranglerPagesProjectName(wrangler), "customer-blue-store");
  const result = validateDeployPreflight({
    targetEnv: "preview",
    currentBranch: "feat/customer-blue-store",
    distExists: true,
    workerBundleExists: true,
    wranglerTomlContent: wrangler,
  });

  assert.equal(result.ok, true);
  assert.equal(result.pagesProjectName, "customer-blue-store");
  assert.ok(result.commandArgs.includes("customer-blue-store"));
});

test("Cloudflare deploy guard blocks Preview when its D1 ID matches Production", () => {
  const wrangler = `name = "customer-blue-store"
[[d1_databases]]
binding = "DB"
database_name = "customer-blue-store-db"
database_id = "11111111-1111-4111-8111-111111111111"
[env.preview]
[[env.preview.d1_databases]]
binding = "DB"
database_name = "customer-blue-store-preview-db"
database_id = "11111111-1111-4111-8111-111111111111"
`;
  const result = validateDeployPreflight({
    targetEnv: "preview",
    currentBranch: "feat/customer-blue-store",
    distExists: true,
    workerBundleExists: true,
    wranglerTomlContent: wrangler,
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, "PREVIEW_DB_ISOLATION_VIOLATION");
});


test("dynamic brand stylesheet returns allowlisted colors as same-origin CSS", async () => {
  const values = new Map([
    ["brand_primary", "#1268b2"],
    ["brand_primary_hover", "#0f65b1"],
    ["brand_accent", "#58c9ff"]
  ]);
  const env = {
    DB: {
      prepare() {
        return {
          bind(...keys) {
            return {
              async all() {
                return {
                  results: keys
                    .filter((key) => values.has(key))
                    .map((key) => ({ setting_key: key, setting_value: values.get(key) }))
                };
              }
            };
          }
        };
      }
    }
  };

  const response = await handleStorefrontBrandCssApi(
    new Request("https://shop.example/api/v1/storefront/brand.css"),
    env
  );
  const css = await response.text();

  assert.equal(response.status, 200);
  assert.ok(response.headers.get("content-type").includes("text/css"));
  assert.match(response.headers.get("cache-control"), /max-age=60/);
  assert.match(css, /--color-primary:#1268b2/);
  assert.match(css, /--color-primary-hover:#0f65b1/);
  assert.match(css, /--color-accent:#58c9ff/);
  assert.match(css, /--admin-primary:#1268b2/);
  assert.ok(css.includes("rgba(18, 104, 178, 0.16)"));
});

test("dynamic brand stylesheet rejects write methods", async () => {
  const response = await handleStorefrontBrandCssApi(
    new Request("https://shop.example/api/v1/storefront/brand.css", { method: "POST" }),
    {}
  );
  assert.equal(response.status, 405);
});

test("Cloudflare deploy guard blocks template D1 IDs before deployment", () => {
  const wrangler = `name = "phuoc-nguyen-store"
[[d1_databases]]
binding = "DB"
database_name = "phuoc-nguyen-store-db"
database_id = "00000000-0000-4000-8000-000000000101"
[env.preview]
[[env.preview.d1_databases]]
binding = "DB"
database_name = "phuoc-nguyen-store-preview-db"
database_id = "00000000-0000-4000-8000-000000000102"
`;
  const result = validateDeployPreflight({
    targetEnv: "preview",
    currentBranch: "feat/white-label",
    distExists: true,
    workerBundleExists: true,
    wranglerTomlContent: wrangler,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "D1_PLACEHOLDER_ID");
});


test("runtime branding uses Phuoc Nguyen visual states and no ZevX fallback art", () => {
  const home = fs.readFileSync(new URL("../public/assets/js/home.js", import.meta.url), "utf8");
  const productCard = fs.readFileSync(new URL("../public/assets/js/components/product-card.js", import.meta.url), "utf8");
  const devtools = fs.readFileSync(new URL("../public/assets/js/components/devtools-deterrence.js", import.meta.url), "utf8");
  const loader = fs.readFileSync(new URL("../public/assets/js/components/global-loader.js", import.meta.url), "utf8");

  assert.match(home, /store-state-visual/);
  assert.doesNotMatch(home, /Zevy|mascot-3d-(?:empty|idle|security)/i);
  assert.doesNotMatch(home, /card\.innerHTML\s*=/);
  assert.match(productCard, /Sản phẩm của Phước Nguyễn Store/);
  assert.doesNotMatch(productCard, /Sản phẩm ZevX Store/);
  assert.doesNotMatch(devtools, /ZEVX STORE|MAXIMUM SECURITY RUNTIME/);
  assert.match(loader, /PhuocNguyenGlobalLoader/);
});

test("product card rejects unsafe thumbnail schemes and protocol-relative URLs", () => {
  const source = fs.readFileSync(new URL("../public/assets/js/components/product-card.js", import.meta.url), "utf8");
  const context = {
    window: { location: { origin: "https://shop.example" } },
    URL,
    Intl,
    Number,
    String,
    Object,
    Boolean,
    Math,
    isNaN,
  };
  vm.runInNewContext(source, context);
  const api = context.window.ZevXProductCard;
  assert.equal(api.resolveThumbnail({ thumbnail_url: "javascript:alert(1)" }), "/assets/images/placeholders/product-placeholder.svg");
  assert.equal(api.resolveThumbnail({ thumbnail_url: "data:image/svg+xml,<svg/>" }), "/assets/images/placeholders/product-placeholder.svg");
  assert.equal(api.resolveThumbnail({ thumbnail_url: "//attacker.example/image.png" }), "/assets/images/placeholders/product-placeholder.svg");
  assert.equal(api.resolveThumbnail({ thumbnail_url: "/assets/images/products/item.webp" }), "/assets/images/products/item.webp");
  assert.equal(api.resolveThumbnail({ thumbnail_url: "https://cdn.example/item.webp" }), "https://cdn.example/item.webp");
});


test("white-label environment and Pages secret documentation contain no fake merchant credentials", () => {
  const envExample = fs.readFileSync(new URL("../.dev.vars.example", import.meta.url), "utf8");
  const paymentDocs = fs.readFileSync(new URL("../docs/CLOUDFLARE_PAYMENT_SECRETS.md", import.meta.url), "utf8");
  const deployDocs = fs.readFileSync(new URL("../docs/PRODUCTION_DEPLOYMENT.md", import.meta.url), "utf8");
  const setupDocs = fs.readFileSync(new URL("../docs/CLOUDFLARE_SETUP.md", import.meta.url), "utf8");

  assert.match(envExample, /SEPAY_API_TOKEN=""/);
  assert.match(envExample, /SEPAY_BANK_ACCOUNT=""/);
  assert.doesNotMatch(envExample, /0987654321|YOUR_SEPAY_API_TOKEN_HERE|NGUYEN VAN A/);
  assert.match(paymentDocs, /wrangler pages secret put/);
  assert.match(paymentDocs, /--env preview/);
  assert.match(paymentDocs, /sandbox/);
  assert.doesNotMatch(paymentDocs, /npx wrangler secret put/);
  assert.match(deployDocs, /d1:migrations:apply:preview[\s\S]*d1:migrations:apply:remote/);
  assert.match(setupDocs, /d1:migrations:apply:preview[\s\S]*d1:migrations:apply:remote/);
});

test("product card flags handle database booleans and integer stock defensively", () => {
  const source = fs.readFileSync(new URL("../public/assets/js/components/product-card.js", import.meta.url), "utf8");
  assert.match(source, /function isTruthyFlag\(value\)/);
  assert.match(source, /const isUnlimited = isTruthyFlag\(product\.is_unlimited\)/);
  assert.match(source, /Number\.isSafeInteger\(parsedStock\)/);
});

test("payment return and IPN URLs use the current shop origin, never the legacy ZevX domain", () => {
  assert.equal(
    resolvePaymentPublicOrigin({ APP_ENV: "production" }, "https://shop.phuocnguyen.vn"),
    "https://shop.phuocnguyen.vn"
  );
  assert.equal(
    resolvePaymentPublicOrigin({ APP_ENV: "production", PUBLIC_ORIGIN: "https://pay.phuocnguyen.vn/" }, "https://preview.pages.dev"),
    "https://pay.phuocnguyen.vn"
  );
  assert.throws(
    () => resolvePaymentPublicOrigin({ APP_ENV: "production" }, "http://shop.phuocnguyen.vn"),
    /PUBLIC_ORIGIN/
  );
  assert.throws(
    () => resolvePaymentPublicOrigin({ APP_ENV: "production" }, ""),
    /PUBLIC_ORIGIN/
  );

  const paymentService = fs.readFileSync(new URL("../src/services/payment.service.js", import.meta.url), "utf8");
  const payos = fs.readFileSync(new URL("../src/payments/providers/payos.provider.js", import.meta.url), "utf8");
  const momo = fs.readFileSync(new URL("../src/payments/providers/momo.provider.js", import.meta.url), "utf8");
  const paymentsApi = fs.readFileSync(new URL("../src/api/payments.js", import.meta.url), "utf8");

  assert.doesNotMatch(paymentService + payos + momo, /zevxstorez\.pages\.dev|ZevX Store/);
  assert.doesNotMatch(momo, /partnerName:\s*["']ZevX Store["']/);
  assert.match(paymentsApi, /requestOrigin:\s*url\.origin/);
});


test("customer storefront controllers contain no previous-shop names or mascot asset paths", () => {
  const customerScripts = [
    "checkout.js", "order-success.js", "cart.js", "products.js",
    "product-detail.js", "login.js", "profile.js", "services.js", "order-lookup.js",
    "order-detail.js", "orders.js", "service-detail.js", "wallet.js"
  ];
  const legacyBrandOrArt = /ZevX Store|Zevy|Ví ZevX|Free Fire ZevX|mascot-3d-(?:empty|idle|security)\.webp|mascot-(?:error|waiting|success)\.svg/i;

  for (const name of customerScripts) {
    const source = fs.readFileSync(new URL("../public/assets/js/" + name, import.meta.url), "utf8");
    assert.doesNotMatch(source, legacyBrandOrArt, name + " must not display previous store branding or artwork");
  }

  const checkout = fs.readFileSync(new URL("../public/assets/js/checkout.js", import.meta.url), "utf8");
  const cart = fs.readFileSync(new URL("../public/assets/js/cart.js", import.meta.url), "utf8");
  assert.match(checkout, /function normalizeThumbnailUrl/);
  assert.match(cart, /function normalizeThumbnailUrl/);
  assert.doesNotMatch(checkout, /return item\.thumbnail_url \|\| PLACEHOLDER_IMG/);
  assert.doesNotMatch(cart, /return item\.thumbnail_url \|\| PLACEHOLDER_IMG/);
});

test("wallet page uses the Phuoc Nguyen brand and a non-scannable QR placeholder", () => {
  const page = fs.readFileSync(new URL("../public/wallet.html", import.meta.url), "utf8");
  const placeholder = fs.readFileSync(new URL("../public/assets/images/payments/phuoc-nguyen-qr-placeholder.svg", import.meta.url), "utf8");
  const controller = fs.readFileSync(new URL("../public/assets/js/wallet.js", import.meta.url), "utf8");

  assert.match(page, /Ví &amp; Nạp Tiền — Phước Nguyễn Store/);
  assert.match(page, /phuoc-nguyen-store-logo\.svg/);
  assert.match(page, /phuoc-nguyen-store-loader\.svg/);
  assert.match(page, /phuoc-nguyen-qr-placeholder\.svg/);
  assert.doesNotMatch(page, /ZevX Store|Zevy|zevx-store-loading|zevx-store-logo|mascot-happy\.svg/i);
  assert.match(placeholder, /không chứa mã thanh toán có thể quét/i);
  assert.match(controller, /qrImg\.src = topup\.qrCodeUrl/);
});

test("Admin, Seller and design preview are fully white-labeled", () => {
  const pages = [
    "admin/index.html", "admin/login.html", "admin/products/index.html",
    "admin/activity/index.html", "admin/announcements/index.html", "admin/banners/index.html",
    "admin/categories/index.html", "admin/ff-blindbox/index.html", "admin/media/index.html",
    "admin/orders/index.html", "admin/payments/index.html", "admin/reports/index.html",
    "admin/reviews/index.html", "admin/security/index.html", "admin/sellers/index.html",
    "admin/service-orders/index.html", "admin/services/index.html", "admin/settings/index.html",
    "admin/users/index.html", "seller/index.html", "seller/cart.html", "seller/orders.html",
    "seller/order-detail.html", "seller/products.html", "design-preview.html"
  ];
  const legacy = /ZevX Store|Zevy|zevx-store-logo\.gif|zevx-store-loading\.gif|mascot-(?:security|happy|default|thinking|error)\.svg|mascot-3d-empty\.webp/i;
  for (const rel of pages) {
    const html = fs.readFileSync(new URL("../public/" + rel, import.meta.url), "utf8");
    assert.doesNotMatch(html, legacy, rel + " must use current white-label assets and copy");
  }

  const preview = fs.readFileSync(new URL("../public/design-preview.html", import.meta.url), "utf8");
  assert.match(preview, /noindex,\s*nofollow/i);
  assert.match(preview, /Ocean Blue Digital Commerce/);
  assert.match(preview, /phuoc-nguyen-store-logo\.svg/);
  assert.match(preview, /data-state="success"/);
  assert.match(preview, /data-state="pending"/);
});

test("Seller image URL handling has no legacy host and rejects unsafe schemes", () => {
  const source = fs.readFileSync(new URL("../public/seller/assets/js/seller-common.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /zevxstorez\.pages\.dev/i);
  assert.ok(source.includes("const isSameOrigin = parsed.origin === currentOrigin;"));
  assert.ok(source.includes('const isHttps = parsed.protocol === "https:";'));

  const originalWindow = globalThis.window;
  globalThis.window = { location: { origin: "https://shop.example", hostname: "shop.example" } };
  try {
    assert.equal(sanitizeImageUrl("/assets/products/item.webp"), "/assets/products/item.webp");
    assert.equal(sanitizeImageUrl("https://cdn.example/item.webp"), "https://cdn.example/item.webp");
    assert.equal(sanitizeImageUrl("http://attacker.example/item.webp"), "");
    assert.equal(sanitizeImageUrl("javascript:alert(1)"), "");
    assert.equal(sanitizeImageUrl("data:image/svg+xml,<svg onload=alert(1)>"), "");
    assert.equal(sanitizeImageUrl("data:image/png;base64,aGVsbG8="), "data:image/png;base64,aGVsbG8=");
    assert.equal(sanitizeImageUrl("blob:https://attacker.example/id"), "");
    assert.equal(sanitizeImageUrl("https://user:pass@cdn.example/item.webp"), "");
  } finally {
    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;
  }

  const sellerDetail = fs.readFileSync(new URL("../public/seller/assets/js/order-detail.js", import.meta.url), "utf8");
  assert.doesNotMatch(sellerDetail, /ZEVX STORE/i);
});

test("Admin refund choices use the Phuoc Nguyen wallet wording", () => {
  const source = fs.readFileSync(new URL("../public/admin/assets/js/orders.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /Ví ZevX/i);
  assert.match(source, /ví cửa hàng/i);
});


test("Cloudflare release docs explicitly block legacy Pages project deployment", () => {
  const whiteLabel = fs.readFileSync(new URL("../docs/WHITE_LABEL_BRANDING_AND_DEPLOYMENT.md", import.meta.url), "utf8");
  const production = fs.readFileSync(new URL("../docs/PRODUCTION_DEPLOYMENT.md", import.meta.url), "utf8");
  const setup = fs.readFileSync(new URL("../docs/CLOUDFLARE_SETUP.md", import.meta.url), "utf8");

  for (const docs of [whiteLabel, production, setup]) {
    assert.match(docs, /zevxstorez/);
    assert.match(docs, /phuoc-nguyen-store/);
    assert.match(docs, /Do not merge|Không merge|không merge/i);
  }
});

test("Cloudflare cutover docs pause the old Pages project and create a separate target", () => {
  const whiteLabel = fs.readFileSync(new URL("../docs/WHITE_LABEL_BRANDING_AND_DEPLOYMENT.md", import.meta.url), "utf8");
  const production = fs.readFileSync(new URL("../docs/PRODUCTION_DEPLOYMENT.md", import.meta.url), "utf8");
  const setup = fs.readFileSync(new URL("../docs/CLOUDFLARE_SETUP.md", import.meta.url), "utf8");

  for (const docs of [whiteLabel, production, setup]) {
    assert.ok(docs.includes("zevxstorez"));
    assert.ok(docs.includes("phuoc-nguyen-store"));
    assert.match(docs, /Không merge|Do not merge/i);
  }
  assert.match(whiteLabel, /Enable automatic production branch deployments/);
  assert.match(whiteLabel, /Build output directory to `dist`/);
  assert.match(setup, /Branch control/);
});


test("buyer-facing pages load the storefront redesign while admin and seller shells stay isolated", () => {
  const builder = fs.readFileSync(new URL("../scripts/build-frontend.js", import.meta.url), "utf8");
  const buyer = minifyHtml("<!doctype html><html><head></head><body><main>Buyer</main></body></html>");
  const internal = minifyHtml("<!doctype html><html><head></head><body><main>Internal</main></body></html>", { includeStorefrontV2: false });
  const header = fs.readFileSync(new URL("../public/assets/js/components/header.js", import.meta.url), "utf8");
  const card = fs.readFileSync(new URL("../public/assets/js/components/product-card.js", import.meta.url), "utf8");
  const category = fs.readFileSync(new URL("../public/assets/js/components/category-card.js", import.meta.url), "utf8");
  const theme = fs.readFileSync(new URL("../public/assets/css/storefront-v2.css", import.meta.url), "utf8");

  assert.match(buyer, /storefront-v2\.css/);
  assert.doesNotMatch(internal, /storefront-v2\.css/);
  assert.match(builder, /includeStorefrontV2: isBuyerFacingPage/);
  assert.match(header, /PRIMARY_NAV/);
  assert.doesNotMatch(header, /user\.role === "super_admin".*Kênh Bán Sỉ/);
  assert.match(card, /product-placeholder\.svg/);
  assert.match(category, /category-placeholder\.svg/);
  assert.match(theme, /max-width:\s*680px/);
  assert.match(theme, /prefers-reduced-motion:\s*reduce/);
});
