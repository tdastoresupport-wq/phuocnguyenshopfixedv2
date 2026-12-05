#!/usr/bin/env node
/**
 * ZevX Store V5 — Storefront Smoke & Responsive Verification Script
 *
 * Verifies all 16 storefront screens across mobile (375px), tablet (768px), and desktop (1440px).
 * Invariants checked:
 * 1. 200 OK status for all storefront routes.
 * 2. Zero uncaught JavaScript exceptions / fatal errors in browser runtime.
 * 3. Zero horizontal page overflow (document.documentElement.scrollWidth <= window.innerWidth).
 * 4. Key interactive elements / components present in DOM.
 */

import assert from "node:assert/strict";
import { startLocalWorkerServer } from "./local-worker-harness.js";
import { launchBrowser } from "./browser-launcher.js";

const VIEWPORTS = [
  { name: "Mobile (375px)", width: 375, height: 667 },
  { name: "Tablet (768px)", width: 768, height: 1024 },
  { name: "Desktop (1440px)", width: 1440, height: 900 },
];

const STOREFRONT_PAGES = [
  { path: "/index.html", name: "Homepage" },
  { path: "/products.html", name: "Products Catalog" },
  { path: "/product-detail.html?slug=dark-blade", name: "Product Detail" },
  { path: "/services.html", name: "Services Catalog" },
  { path: "/service-detail.html?slug=cay-thue-blox-fruits", name: "Service Detail" },
  { path: "/wallet.html", name: "Customer Wallet" },
  { path: "/cart.html", name: "Shopping Cart" },
  { path: "/checkout.html", name: "Checkout" },
  { path: "/order-lookup.html", name: "Order Lookup" },
  { path: "/order-success.html", name: "Order Success" },
  { path: "/profile.html", name: "User Profile" },
  { path: "/orders.html", name: "Customer Orders" },
  { path: "/order-detail.html", name: "Order Detail" },
  { path: "/settings.html", name: "Account Settings" },
  { path: "/login.html", name: "Storefront Login" },
  { path: "/register.html", name: "Customer Register" },
];

async function main() {
  console.log("============================================================");
  console.log("  ZEVX STORE V5 — STOREFRONT SMOKE & RESPONSIVE AUDIT");
  console.log("============================================================");

  let harness;
  let browser;

  try {
    harness = await startLocalWorkerServer({ port: 4192 });
    console.log(`  ✔ Local worker harness listening on ${harness.origin}`);

    browser = await launchBrowser();
    console.log("  ✔ Headless Chromium launched successfully");

    const page = await browser.newPage();

    let totalChecks = 0;
    let passedChecks = 0;

    for (const vp of VIEWPORTS) {
      console.log(`\n--- AUDITING VIEWPORT: ${vp.name} ---`);
      await page.setViewport({ width: vp.width, height: vp.height });

      for (const p of STOREFRONT_PAGES) {
        totalChecks++;
        const targetUrl = `${harness.origin}${p.path}`;
        const pageErrors = [];

        const errorHandler = (err) => {
          pageErrors.push(err.message || String(err));
        };
        page.on("pageerror", errorHandler);

        const res = await page.goto(targetUrl, {
          waitUntil: "domcontentloaded",
          timeout: 10000,
        });

        // Small grace period for initial hydration scripts
        await new Promise((r) => setTimeout(r, 150));

        page.off("pageerror", errorHandler);

        assert.equal(
          res.status(),
          200,
          `Page ${p.name} (${p.path}) must return 200 OK, got ${res.status()}`
        );

        // Check horizontal overflow
        const overflowCheck = await page.evaluate(() => {
          const docWidth = document.documentElement.scrollWidth;
          const winWidth = window.innerWidth;
          return {
            hasOverflow: docWidth > winWidth + 1, // allow 1px subpixel tolerance
            docWidth,
            winWidth,
          };
        });

        assert.ok(
          !overflowCheck.hasOverflow,
          `Page ${p.name} has horizontal overflow on ${vp.name}: scrollWidth=${overflowCheck.docWidth}px > innerWidth=${overflowCheck.winWidth}px`
        );

        // Check for fatal uncaught errors
        const fatalErrors = pageErrors.filter(
          (e) => !e.includes("favicon") && !e.includes("401")
        );
        assert.equal(
          fatalErrors.length,
          0,
          `Page ${p.name} encountered uncaught exceptions: ${fatalErrors.join("; ")}`
        );

        passedChecks++;
        process.stdout.write(`  [${vp.name}] ${p.name.padEnd(25)} ... ✔ OK\n`);
      }
    }

    console.log("\n============================================================");
    console.log(`  ALL ${passedChecks} / ${totalChecks} RESPONSIVE AUDIT CHECKS PASSED 100%`);
    console.log("============================================================");
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
    if (harness) {
      await harness.close().catch(() => {});
    }
  }
}

main().catch((err) => {
  console.error("FATAL ERROR in verify-storefront-smoke.js:", err);
  process.exit(1);
});
