import assert from 'node:assert/strict';
import { startLocalWorkerServer } from './local-worker-harness.js';
import { launchBrowser } from './browser-launcher.js';

async function verifyMobileBottomSheet() {
  console.log("============================================================");
  console.log("  ZEVX STORE — MOBILE BOTTOM SHEET FILTER VERIFICATION");
  console.log("============================================================");

  const harness = await startLocalWorkerServer();
  const browser = await launchBrowser();
  const page = await browser.newPage();

  try {
    // TEST 1: Mobile Viewport (375px iPhone)
    console.log("\n[TEST 1] Testing Mobile Bottom Sheet on 375px...");
    await page.setViewport({ width: 375, height: 667, isMobile: true, hasTouch: true });
    
    await page.goto(`${harness.origin}/products.html`, { waitUntil: "networkidle0" });
    
    // Dismiss any open announcement popup
    await page.evaluate(() => {
      const dismissBtn = document.querySelector(".announcement-btn-close, .announcement-btn-dismiss");
      if (dismissBtn) dismissBtn.click();
    });
    await new Promise(r => setTimeout(r, 300));

    // Verify initial closed state
    const initialSidebarState = await page.evaluate(() => {
      const sb = document.getElementById("catalog-filter-sidebar");
      const style = window.getComputedStyle(sb);
      return {
        isOpen: sb.classList.contains("is-open"),
        visibility: style.visibility,
        zIndex: style.zIndex,
        position: style.position,
        bottom: style.bottom
      };
    });

    console.log("  Initial sidebar state:", initialSidebarState);
    assert.strictEqual(initialSidebarState.isOpen, false);
    assert.strictEqual(initialSidebarState.position, "fixed");
    assert.strictEqual(initialSidebarState.bottom, "0px");

    // Click filter trigger button
    console.log("  Clicking #mobile-filter-open trigger...");
    await page.click("#mobile-filter-open");
    await new Promise(r => setTimeout(r, 400));

    // Verify open state & bottom sheet properties
    const openSheetState = await page.evaluate(() => {
      const sb = document.getElementById("catalog-filter-sidebar");
      const bd = document.getElementById("catalog-backdrop");
      const handle = document.getElementById("bottom-sheet-handle");
      const applyBtn = document.getElementById("mobile-filter-apply");
      const resetBtn = document.getElementById("mobile-filter-reset");
      const sortChips = document.querySelectorAll("#filter-sort-chips .sort-chip");
      const catPills = document.querySelectorAll("#category-pills-container .cat-pill");
      const bodyScrollLocked = document.body.classList.contains("sheet-open");
      const rect = sb.getBoundingClientRect();

      return {
        isOpen: sb.classList.contains("is-open"),
        backdropOpen: bd.classList.contains("is-open"),
        handleVisible: handle && window.getComputedStyle(handle).display !== "none",
        applyVisible: applyBtn && window.getComputedStyle(applyBtn).display !== "none",
        resetVisible: resetBtn && window.getComputedStyle(resetBtn).display !== "none",
        sortChipCount: sortChips.length,
        catPillCount: catPills.length,
        bodyScrollLocked,
        sheetWidth: Math.round(rect.width),
        sheetLeft: Math.round(rect.left),
        sheetBottom: Math.round(rect.bottom),
        windowWidth: window.innerWidth,
        windowHeight: window.innerHeight
      };
    });

    console.log("  Open bottom sheet inspection:", openSheetState);
    assert.strictEqual(openSheetState.isOpen, true, "Sidebar must have is-open");
    assert.strictEqual(openSheetState.backdropOpen, true, "Backdrop must have is-open");
    assert.strictEqual(openSheetState.handleVisible, true, "Drag handle must be visible on mobile");
    assert.strictEqual(openSheetState.applyVisible, true, "Apply button must be visible");
    assert.strictEqual(openSheetState.resetVisible, true, "Reset button must be visible");
    assert.strictEqual(openSheetState.bodyScrollLocked, true, "Body scroll must be locked");
    assert.strictEqual(openSheetState.sheetWidth, 375, "Sheet must span 100% width on 375px mobile");
    assert.strictEqual(openSheetState.sortChipCount, 4, "Must render 4 quick sort chips");
    assert.ok(openSheetState.catPillCount > 0, "Must have loaded category pills");

    // Test Selecting a Category inside Bottom Sheet
    console.log("  Selecting a category inside mobile bottom sheet...");
    await page.evaluate(() => {
      const pills = document.querySelectorAll("#category-pills-container .cat-pill");
      if (pills.length > 1) {
        pills[1].click(); // Select first non-all category
      }
    });
    await new Promise(r => setTimeout(r, 200));

    // Verify Apply button click
    console.log("  Clicking 'Xem kết quả' (Apply button)...");
    await page.click("#mobile-filter-apply");
    await new Promise(r => setTimeout(r, 500));

    // Verify Sheet closed and results filtered
    const afterApplyState = await page.evaluate(() => {
      const sb = document.getElementById("catalog-filter-sidebar");
      const badge = document.getElementById("mobile-filter-trigger-badge");
      const url = window.location.search;
      const countLabel = document.getElementById("products-count-label")?.textContent;
      return {
        isOpen: sb.classList.contains("is-open"),
        badgeText: badge?.textContent,
        badgeVisible: badge && !badge.classList.contains("is-hidden"),
        url,
        countLabel
      };
    });

    console.log("  After apply state:", afterApplyState);
    assert.strictEqual(afterApplyState.isOpen, false, "Bottom sheet must close after applying");
    assert.strictEqual(afterApplyState.badgeVisible, true, "Filter badge on trigger button must be visible when filter active");
    assert.ok(afterApplyState.url.includes("category="), "URL must reflect applied category");

    // TEST 2: Desktop Viewport (1440px)
    console.log("\n[TEST 2] Verifying Desktop layout remains unchanged on 1440px...");
    await page.setViewport({ width: 1440, height: 900, isMobile: false, hasTouch: false });
    await page.goto(`${harness.origin}/products.html`, { waitUntil: "networkidle0" });
    await new Promise(r => setTimeout(r, 400));

    const desktopState = await page.evaluate(() => {
      const sb = document.getElementById("catalog-filter-sidebar");
      const handle = document.getElementById("bottom-sheet-handle");
      const footer = document.querySelector(".catalog-sidebar-footer");
      const trigger = document.getElementById("mobile-filter-open");
      const sortGroup = document.querySelector(".filter-sort-group");
      const style = window.getComputedStyle(sb);

      return {
        position: style.position,
        width: Math.round(sb.offsetWidth),
        handleHidden: !handle || window.getComputedStyle(handle).display === "none",
        footerHidden: !footer || window.getComputedStyle(footer).display === "none",
        triggerHidden: !trigger || window.getComputedStyle(trigger).display === "none",
        sortGroupHidden: !sortGroup || window.getComputedStyle(sortGroup).display === "none"
      };
    });

    console.log("  Desktop inspection:", desktopState);
    assert.strictEqual(desktopState.position, "sticky", "Sidebar on desktop must remain sticky");
    assert.strictEqual(desktopState.handleHidden, true, "Bottom sheet handle must be hidden on desktop");
    assert.strictEqual(desktopState.footerHidden, true, "Bottom sheet footer must be hidden on desktop");
    assert.strictEqual(desktopState.triggerHidden, true, "Mobile filter trigger must be hidden on desktop");
    assert.strictEqual(desktopState.sortGroupHidden, true, "Filter sort chips inside sidebar hidden on desktop");

    console.log("\n✔ ALL MOBILE BOTTOM SHEET FILTER CHECKS PASSED 100%!");
  } finally {
    await browser.close();
    await harness.close();
  }
}

verifyMobileBottomSheet().catch(err => {
  console.error("Verification failed:", err);
  process.exit(1);
});
