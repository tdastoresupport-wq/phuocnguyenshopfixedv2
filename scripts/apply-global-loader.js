import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");
const publicDir = path.join(rootDir, "public");

const storefrontFiles = [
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

const adminFiles = [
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

const loaderDiv = `  <!-- Centralized Branded Global Loading System -->
  <div id="zevx-global-loader" class="zevx-global-loader is-initial is-active" role="status" aria-live="polite" aria-label="Đang tải ZevX Store" aria-busy="true">
    <div class="zevx-loader-backdrop"></div>
    <div class="zevx-loader-stage">
      <div class="zevx-loader-glow"></div>
      <img src="/assets/images/zevx-store-loading.gif" alt="Đang tải ZevX Store" class="zevx-loader-gif" width="300" height="200">
    </div>
  </div>`;

let updatedCount = 0;

for (const rel of storefrontFiles) {
  const p = path.join(publicDir, rel);
  if (!fs.existsSync(p)) continue;
  let html = fs.readFileSync(p, "utf8");

  // 1. Preload & script
  if (!html.includes("global-loader.js")) {
    const headInsert = `  <link rel="preload" href="/assets/images/zevx-store-loading.gif" as="image" type="image/gif">
  <link rel="preload" href="/assets/images/brand/zevx-store-logo.gif" as="image" type="image/gif">
  <script src="/assets/js/components/global-loader.js" defer></script>
</head>`;
    html = html.replace("</head>", headInsert);
  }

  // 2. Global Loader Div
  if (!html.includes('id="zevx-global-loader"')) {
    if (html.includes('class="skip-link"')) {
      html = html.replace(
        /(<a[^>]*class=["'][^"']*skip-link[^"']*["'][^>]*>.*?<\/a>)/s,
        `$1\n\n${loaderDiv}`
      );
    } else {
      html = html.replace(/(<body\b[^>]*>)/i, `$1\n\n${loaderDiv}`);
    }
  }

  // 3. Logo replacement in header
  html = html.replace(
    /\/assets\/images\/brand\/(logo-3d-loop\.(webp|gif)|logo-3d\.webp)/g,
    "/assets/images/brand/zevx-store-logo.gif"
  );

  fs.writeFileSync(p, html, "utf8");
  updatedCount++;
}

for (const rel of adminFiles) {
  const p = path.join(publicDir, rel);
  if (!fs.existsSync(p)) continue;
  let html = fs.readFileSync(p, "utf8");

  // 1. Preload & script (with type="module")
  if (!html.includes("global-loader.js")) {
    const headInsert = `  <link rel="preload" href="/assets/images/zevx-store-loading.gif" as="image" type="image/gif">
  <link rel="preload" href="/assets/images/brand/zevx-store-logo.gif" as="image" type="image/gif">
  <script type="module" src="/assets/js/components/global-loader.js"></script>
</head>`;
    html = html.replace("</head>", headInsert);
  }

  // 2. Global Loader Div
  if (!html.includes('id="zevx-global-loader"')) {
    if (html.includes('class="skip-link"')) {
      html = html.replace(
        /(<a[^>]*class=["'][^"']*skip-link[^"']*["'][^>]*>.*?<\/a>)/s,
        `$1\n\n${loaderDiv}`
      );
    } else {
      html = html.replace(/(<body\b[^>]*>)/i, `$1\n\n${loaderDiv}`);
    }
  }

  // 3. Admin Brand logo replacement
  html = html.replace(
    /<img src="\/assets\/images\/brand\/logo-dark\.svg" alt="ZevX Store">/g,
    '<img src="/assets/images/brand/zevx-store-logo.gif" alt="ZevX Store">'
  );

  fs.writeFileSync(p, html, "utf8");
  updatedCount++;
}

console.log(`Successfully updated ${updatedCount} HTML files.`);
