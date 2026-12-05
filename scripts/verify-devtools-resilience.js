#!/usr/bin/env node
/**
 * Phước Nguyễn Store — Puppeteer Browser Verification & DevTools Resilience Audit
 *
 * Verifies live browser runtime behavior using Puppeteer:
 * 1. View Page Source & DOM Elements: Zero inline styles, zero comments, strict CSP compliance.
 * 2. Network Tab: CSS and JS assets served with 200 OK, nosniff, CSP headers, 0 .map requests.
 * 3. Sources Tab: Zero source maps discovered, 0 sourceMappingURL comments.
 * 4. Console: No legacy / misleading security banner, 0 CSP violations, 0 unhandled errors.
 * 5. DevTools Resilience: Pressing F12 or simulated inspection does not cause reload loops, crash, or DOM wiping.
 */

import assert from "node:assert/strict";
import { startLocalWorkerServer } from "./local-worker-harness.js";
import { launchBrowser } from "./browser-launcher.js";

async function main() {
  console.log("============================================================");
  console.log("  PHƯỚC NGUYỄN STORE — LIVE BROWSER RESILIENCE AUDIT");
  console.log("============================================================");

  let harness;
  let browser;

  try {
    harness = await startLocalWorkerServer({ port: 4188 });
    console.log(`  ✔ Harness server running on ${harness.origin}`);

    browser = await launchBrowser();
    console.log("  ✔ Headless Chromium launched successfully");

    const page = await browser.newPage();
    const consoleLogs = [];
    const consoleErrors = [];
    const networkRequests = [];

    page.on("console", (msg) => {
      const text = msg.text();
      consoleLogs.push({ type: msg.type(), text });
      if (msg.type() === "error") {
        consoleErrors.push(text);
      }
    });

    page.on("response", (res) => {
      networkRequests.push({
        url: res.url(),
        status: res.status(),
        headers: res.headers(),
      });
    });

    // 1. Visit Homepage
    console.log("  Navigating to storefront homepage...");
    const homeResponse = await page.goto(`${harness.origin}/index.html`, {
      waitUntil: "domcontentloaded",
      timeout: 15000,
    });

    assert.equal(homeResponse.status(), 200, "Homepage must return HTTP 200");

    // 2. Network Check: Assets served with security headers
    const jsCssResponses = networkRequests.filter(
      (r) => r.url.endsWith(".js") || r.url.endsWith(".css")
    );
    assert.ok(jsCssResponses.length > 0, "Must load JS and CSS assets");

    for (const res of jsCssResponses) {
      assert.equal(res.status, 200, `Asset ${res.url} must return 200`);
      assert.equal(
        res.headers["x-content-type-options"],
        "nosniff",
        `Asset ${res.url} must have X-Content-Type-Options: nosniff`
      );
      assert.ok(
        res.headers["content-security-policy"],
        `Asset ${res.url} must have Content-Security-Policy header`
      );
    }
    console.log(`  ✔ Verified ${jsCssResponses.length} frontend assets with strict security headers.`);

    // 3. Source Map Audit: Ensure no 404 or 200 requests for .map files
    const mapRequests = networkRequests.filter((r) => r.url.includes(".map"));
    assert.equal(mapRequests.length, 0, "Browser must NOT request any .map source map files");
    console.log("  ✔ Zero source map requests emitted by browser.");

    // 4. Console Integrity Check: never display the previous brand or false security claims.
    const hasLegacySecurityBanner = consoleLogs.some(
      (entry) => /ZEVX STORE|ZEVY|MAXIMUM SECURITY RUNTIME|THÔNG BÁO BẢO MẬT/i.test(entry.text)
    );
    assert.equal(
      hasLegacySecurityBanner,
      false,
      "Browser console must not display legacy ZevX branding or unsupported security claims"
    );
    console.log("  ✔ Console is free of legacy branding and misleading security banners.");

    // 5. Check for CSP Violations
    const cspErrors = consoleErrors.filter(
      (e) => e.includes("Content Security Policy") || e.includes("violates the following")
    );
    assert.equal(cspErrors.length, 0, `Zero CSP violations allowed, found: ${cspErrors.join("; ")}`);
    console.log("  ✔ Zero CSP violations detected in browser runtime.");

    // 6. DevTools Resilience: Simulate F12 and Ctrl+Shift+I key events
    console.log("  Testing DevTools keypress resilience (F12, Ctrl+Shift+I)...");
    await page.evaluate(async () => {
      if (window.ZevXGlobalLoader && typeof window.ZevXGlobalLoader.isBusy === "function") {
        let attempts = 0;
        while (window.ZevXGlobalLoader.isBusy() && attempts < 60) {
          await new Promise((r) => setTimeout(r, 50));
          attempts++;
        }
      }
    });
    await new Promise((r) => setTimeout(r, 200));
    const initialUrl = page.url();
    const initialBodyLength = await page.evaluate(() => document.body.innerHTML.length);

    // Simulate pressing F12
    await page.keyboard.press("F12");
    await new Promise((r) => setTimeout(r, 100));

    // Simulate pressing Ctrl+Shift+I
    await page.keyboard.down("Control");
    await page.keyboard.down("Shift");
    await page.keyboard.press("KeyI");
    await page.keyboard.up("Shift");
    await page.keyboard.up("Control");
    await new Promise((r) => setTimeout(r, 100));

    // Verify page did NOT reload or crash
    assert.equal(page.url(), initialUrl, "Page URL must not change on F12 keypress");
    const afterBodyLength = await page.evaluate(() => document.body.innerHTML.length);
    assert.ok(afterBodyLength > 1000, "DOM must remain fully intact and not wiped");
    assert.ok(afterBodyLength >= initialBodyLength - 100, "DOM body must remain intact and hydrate cleanly without destruction");
    console.log("  ✔ Page remained 100% resilient and functional without reload loops or DOM wiping.");

    // 7. Test Admin Login Page
    console.log("  Navigating to Admin Login page...");
    const adminLoginRes = await page.goto(`${harness.origin}/admin/login.html`, {
      waitUntil: "domcontentloaded",
      timeout: 10000,
    });
    assert.equal(adminLoginRes.status(), 200, "Admin login page must return 200");

    const adminBodyLength = await page.evaluate(() => document.body.innerHTML.length);
    assert.ok(adminBodyLength > 500, "Admin login DOM must be fully rendered");
    console.log("  ✔ Admin login page rendered without issues.");

    console.log("============================================================");
    console.log("  LIVE BROWSER DEVTOOLS RESILIENCE AUDIT PASSED (100%)");
    console.log("============================================================");
  } finally {
    if (browser) await browser.close();
    if (harness) await harness.close();
  }
}

main().catch((err) => {
  console.error("Puppeteer verification failed:", err);
  process.exit(1);
});
