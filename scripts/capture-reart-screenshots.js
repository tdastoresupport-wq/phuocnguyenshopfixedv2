import fs from "node:fs";
import path from "node:path";
import { launchBrowser } from "./browser-launcher.js";
import { startLocalWorkerServer, rootDir } from "./local-worker-harness.js";

const modeArg = process.argv.find((a) => a.startsWith("--mode="));
const mode = modeArg ? modeArg.split("=")[1] : "current";
const onlyArg = process.argv.find((a) => a.startsWith("--only="));
const onlyRoutes = onlyArg ? new Set(onlyArg.split("=")[1].split(",").filter(Boolean)) : null;

if (mode === "baseline" && !process.argv.includes("--force-baseline")) {
  console.error(
    "Refusing to overwrite baseline screenshots without --force-baseline. Use --mode=current."
  );
  process.exit(1);
}

const outDir = path.join(rootDir, "docs", "uiux", "reart-direction", "screenshots", mode);
fs.mkdirSync(outDir, { recursive: true });

const CORE_VIEWPORTS = [
  { name: "1440", width: 1440, height: 900 },
  { name: "1280", width: 1280, height: 800 },
  { name: "768", width: 768, height: 1024 },
  { name: "390", width: 390, height: 844 },
  { name: "320", width: 320, height: 640 },
];

const FULL_TEN_VIEWPORTS = [
  { name: "1920", width: 1920, height: 1080 },
  { name: "1440", width: 1440, height: 900 },
  { name: "1280", width: 1280, height: 800 },
  { name: "1024", width: 1024, height: 768 },
  { name: "768", width: 768, height: 1024 },
  { name: "430", width: 430, height: 932 },
  { name: "390", width: 390, height: 844 },
  
  { name: "360", width: 360, height: 800 },
  { name: "320", width: 320, height: 640 },
];

async function run() {
  const harness = await startLocalWorkerServer({ port: mode === "baseline" ? 4181 : 4182 });
  const { origin, fixtures } = harness;

  const browser = await launchBrowser();

  const allRoutes = [
    // Primary storefront routes (all 10 viewports on critical flows in current mode)
    { name: "home", path: "/", auth: "guest", tenViewports: true },
    { name: "products", path: "/products.html", auth: "guest", tenViewports: true },
    { name: "product-detail", path: "/product-detail.html?slug=dark-blade-yoru-v2", auth: "guest", tenViewports: true },
    { name: "cart-populated", path: "/cart.html", auth: "customer", allViewports: true },
    { name: "checkout", path: "/checkout.html", auth: "customer", tenViewports: true },
    { name: "order-success", path: `/order-success.html?code=${encodeURIComponent(fixtures.orderCode)}`, auth: "customer", allViewports: true },
    { name: "order-lookup", path: "/order-lookup.html", auth: "guest", allViewports: true },
    // Auth, Account & Policies (capture 1440 & 390 & 320)
    { name: "login", path: "/login.html", auth: "guest", viewports: ["1440", "390", "320"] },
    { name: "register", path: "/register.html", auth: "guest", viewports: ["1440", "390", "320"] },
    { name: "profile", path: "/profile.html", auth: "customer", viewports: ["1440", "390"] },
    { name: "orders", path: "/orders.html", auth: "customer", viewports: ["1440", "390"] },
    { name: "order-detail", path: `/order-detail.html?code=${encodeURIComponent(fixtures.orderCode)}`, auth: "customer", viewports: ["1440", "390"] },
    { name: "settings", path: "/settings.html", auth: "customer", viewports: ["1440", "390"] },
    { name: "terms", path: "/terms.html", auth: "guest", viewports: ["1440", "390"] },
    { name: "privacy", path: "/privacy.html", auth: "guest", viewports: ["1440", "390"] },
    { name: "warranty", path: "/warranty.html", auth: "guest", viewports: ["1440", "390"] },
    { name: "guide", path: "/guide.html", auth: "guest", viewports: ["1440", "390"] },
    { name: "404", path: "/404.html", auth: "guest", viewports: ["1440", "390"] },
    { name: "design-preview", path: "/design-preview.html", auth: "guest", viewports: ["1440", "390"] },
    // Admin routes (authenticated as super_admin, plus admin login)
    { name: "admin-login", path: "/admin/login.html", auth: "guest", viewports: ["1440", "390", "320"] },
    { name: "admin-dashboard", path: "/admin/index.html", auth: "admin", tenViewports: true },
    { name: "admin-products", path: "/admin/products/index.html", auth: "admin", viewports: ["1440", "390"] },
    { name: "admin-categories", path: "/admin/categories/index.html", auth: "admin", viewports: ["1440"] },
    { name: "admin-orders", path: "/admin/orders/index.html", auth: "admin", viewports: ["1440", "390"] },
    { name: "admin-payments", path: "/admin/payments/index.html", auth: "admin", viewports: ["1440", "390"] },
    { name: "admin-users", path: "/admin/users/index.html", auth: "admin", viewports: ["1440"] },
    { name: "admin-banners", path: "/admin/banners/index.html", auth: "admin", viewports: ["1440"] },
    { name: "admin-media", path: "/admin/media/index.html", auth: "admin", viewports: ["1440"] },
    { name: "admin-reviews", path: "/admin/reviews/index.html", auth: "admin", viewports: ["1440"] },
    { name: "admin-reports", path: "/admin/reports/index.html", auth: "admin", viewports: ["1440"] },
    { name: "admin-settings", path: "/admin/settings/index.html", auth: "admin", viewports: ["1440"] },
    { name: "admin-activity", path: "/admin/activity/index.html", auth: "admin", viewports: ["1440"] },
    // Special UX states
    { name: "state-cart-empty", path: "/cart.html", auth: "guest", viewports: ["1440", "390"] },
    { name: "state-out-of-stock", path: "/product-detail.html?slug=trai-kitsune-vinh-vien-out", auth: "guest", viewports: ["1440", "390"] },
    { name: "state-products-empty", path: "/products.html?search=khong_ton_tai_xyz_999", auth: "guest", viewports: ["1440"] },
    { name: "state-products-api-error", path: "/products.html", auth: "guest", simMode: "api_error", viewports: ["1440"] },
    { name: "state-db-503", path: "/", auth: "guest", simMode: "db_down", viewports: ["1440", "390"] },
  ];

  const telemetry = [];
  const routesToCapture = onlyRoutes
    ? allRoutes.filter((r) => onlyRoutes.has(r.name))
    : allRoutes;

  for (const route of routesToCapture) {
    let targetVps;
    if (route.tenViewports && mode === "current") {
      targetVps = FULL_TEN_VIEWPORTS;
    } else if (route.allViewports || route.tenViewports) {
      targetVps = CORE_VIEWPORTS;
    } else {
      targetVps = FULL_TEN_VIEWPORTS.filter((v) =>
        (route.viewports || ["1440"]).includes(v.name)
      );
    }

    for (const vp of targetVps) {
      const context = await browser.createBrowserContext();
      const page = await context.newPage();
      await page.setViewport({ width: vp.width, height: vp.height, deviceScaleFactor: 1 });

      if (route.auth === "customer") {
        await context.setCookie({
          name: "zevx_session",
          value: fixtures.customerToken,
          domain: "127.0.0.1",
          path: "/",
        });
      } else if (route.auth === "admin") {
        await context.setCookie({
          name: "zevx_session",
          value: fixtures.adminToken,
          domain: "127.0.0.1",
          path: "/",
        });
      }

      if (route.simMode) {
        await page.setExtraHTTPHeaders({ "x-sim-mode": route.simMode });
      }

      // Seed guest order token into sessionStorage before order-success loads so X-Order-Token works cleanly
      if (route.name === "order-success") {
        await page.evaluateOnNewDocument(
          (code, tok) => {
            try {
              window.sessionStorage.setItem(`zevx_order_token_${code}`, tok);
            } catch {
              // ignore
            }
          },
          fixtures.orderCode,
          fixtures.orderAccessToken
        );
      }

      const consoleErrors = [];
      const failedRequests = [];
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });
      page.on("pageerror", (err) => consoleErrors.push(err.message));
      page.on("requestfailed", (req) => {
        failedRequests.push(`${req.method()} ${req.url()} (${req.failure()?.errorText || "failed"})`);
      });

      const targetUrl = `${origin}${route.path}`;
      let status = 0;
      try {
        const res = await page.goto(targetUrl, { waitUntil: "networkidle2", timeout: 12000 });
        status = res ? res.status() : 0;

        // Ensure lazy images below the fold decode cleanly before full-page screenshot
        await page.evaluate(async () => {
          const imgs = Array.from(document.querySelectorAll("img"));
          for (const img of imgs) {
            if (img.loading === "lazy") img.loading = "eager";
          }
          await Promise.all(
            imgs.map((img) => {
              if (img.complete) return Promise.resolve();
              return new Promise((resolve) => {
                const done = () => resolve();
                img.addEventListener("load", done, { once: true });
                img.addEventListener("error", done, { once: true });
                setTimeout(done, 1500);
              });
            })
          );
        });
        // Node-paced incremental scroll to allow Chromium compositor to fire IntersectionObserver
        const docHeight = await page.evaluate(() => document.body.scrollHeight);
        for (let y = 0; y <= docHeight; y += 500) {
          await page.evaluate((top) => window.scrollTo(0, top), y);
          await new Promise((r) => setTimeout(r, 35));
        }
        await page.evaluate(() => window.scrollTo(0, 0));
        await new Promise((r) => setTimeout(r, 100));
        await new Promise((r) => setTimeout(r, 250));

        const metrics = await page.evaluate(() => {
          const docEl = document.documentElement;
          const brokenImgs = Array.from(document.querySelectorAll("img"))
            .filter((img) => {
              const src = img.getAttribute("src") || "";
              if (!src || src.startsWith("http")) return false;
              return !img.complete || img.naturalWidth === 0;
            })
            .map((img) => img.getAttribute("src"));

          return {
            title: document.title,
            scrollWidth: docEl.scrollWidth,
            innerWidth: window.innerWidth,
            hasHorizontalOverflow: docEl.scrollWidth > window.innerWidth + 1,
            brokenImgs,
            h1Count: document.querySelectorAll("h1").length,
          };
        });

        const fileName = `${route.name}_${vp.name}.png`;
        await page.screenshot({ path: path.join(outDir, fileName), fullPage: true });

        telemetry.push({
          route: route.name,
          path: route.path,
          viewport: `${vp.width}x${vp.height}`,
          status,
          ...metrics,
          consoleErrors,
          failedRequests,
          screenshot: `docs/uiux/reart-direction/screenshots/${mode}/${fileName}`,
        });
      } catch (err) {
        telemetry.push({
          route: route.name,
          path: route.path,
          viewport: `${vp.width}x${vp.height}`,
          status,
          error: err.message,
          consoleErrors,
          failedRequests,
        });
      } finally {
        await context.close();
      }
    }
  }

  const telemetryPath = path.join(outDir, `_telemetry_${mode}.json`);
  let finalTelemetry = telemetry;
  if (onlyRoutes && fs.existsSync(telemetryPath)) {
    const prev = JSON.parse(fs.readFileSync(telemetryPath, "utf8"));
    const updatedKeys = new Set(telemetry.map((t) => `${t.route}_${t.viewport}`));
    finalTelemetry = [
      ...prev.filter((p) => !updatedKeys.has(`${p.route}_${p.viewport}`)),
      ...telemetry,
    ];
  }
  fs.writeFileSync(telemetryPath, JSON.stringify(finalTelemetry, null, 2), "utf8");
  console.log(`Captured ${telemetry.length} screenshots (total tracked: ${finalTelemetry.length}) in mode=${mode}. Telemetry saved to ${telemetryPath}`);

  await browser.close();
  await harness.close();
}

run().catch((err) => {
  console.error("Screenshot runner failed:", err);
  process.exit(1);
});
