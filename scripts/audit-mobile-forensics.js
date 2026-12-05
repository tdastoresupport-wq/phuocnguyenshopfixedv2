import { startLocalWorkerServer } from "./local-worker-harness.js";
import { launchBrowser } from "./browser-launcher.js";

const VIEWPORTS = [
  { name: "320px (Ultra-narrow)", width: 320, height: 568 },
  { name: "360px (Galaxy S8)", width: 360, height: 740 },
  { name: "375px (iPhone SE)", width: 375, height: 667 },
  { name: "390px (iPhone 12/13/14)", width: 390, height: 844 },
  { name: "393px (Pixel 7)", width: 393, height: 851 },
  { name: "414px (iPhone 11)", width: 414, height: 896 },
  { name: "430px (iPhone 15/16 Pro Max)", width: 430, height: 932 },
  { name: "768px (iPad Mini)", width: 768, height: 1024 },
  { name: "1024px (iPad Pro)", width: 1024, height: 768 },
  { name: "1280px (Laptop)", width: 1280, height: 800 },
  { name: "1440px (Desktop)", width: 1440, height: 900 }
];

const PAGES = [
  { path: "/index.html", name: "Homepage" },
  { path: "/products.html", name: "Products Catalog" },
  { path: "/product-detail.html?slug=dark-blade", name: "Product Detail" },
  { path: "/services.html", name: "Services Catalog" },
  { path: "/service-detail.html?slug=cay-thue-blox-fruits", name: "Service Detail" },
  { path: "/cart.html", name: "Cart" },
  { path: "/checkout.html", name: "Checkout" },
  { path: "/order-lookup.html", name: "Order Lookup" },
  { path: "/order-success.html", name: "Order Success" },
  { path: "/profile.html", name: "Profile" },
  { path: "/wallet.html", name: "Wallet" },
  { path: "/orders.html", name: "Orders History" },
  { path: "/order-detail.html", name: "Order Detail" },
  { path: "/settings.html", name: "Settings" },
  { path: "/login.html", name: "Login" },
  { path: "/register.html", name: "Register" },
  { path: "/guide.html", name: "Guide" },
  { path: "/terms.html", name: "Terms" },
  { path: "/privacy.html", name: "Privacy" },
  { path: "/warranty.html", name: "Warranty" },
  { path: "/admin/index.html", name: "Admin Dashboard" },
  { path: "/admin/products/index.html", name: "Admin Products" },
  { path: "/admin/orders/index.html", name: "Admin Orders" },
  { path: "/admin/users/index.html", name: "Admin Users" },
  { path: "/admin/categories/index.html", name: "Admin Categories" },
  { path: "/admin/banners/index.html", name: "Admin Banners" },
  { path: "/admin/announcements/index.html", name: "Admin Announcements" },
  { path: "/admin/media/index.html", name: "Admin Media" },
  { path: "/admin/activity/index.html", name: "Admin Activity" },
  { path: "/admin/settings/index.html", name: "Admin Settings" },
  { path: "/admin/services/index.html", name: "Admin Services" },
  { path: "/admin/service-orders/index.html", name: "Admin Service Orders" }
];

async function runAudit() {
  console.log("=== STARTING COMPREHENSIVE FORENSIC AUDIT ===");
  const harness = await startLocalWorkerServer();
  const browser = await launchBrowser();
  const page = await browser.newPage();

  const auditReport = {
    overflows: [],
    iosZoomRisks: [],
    smallTouchTargets: [],
    headerDrawerIssues: []
  };

  try {
    for (const vp of VIEWPORTS) {
      await page.setViewport({ width: vp.width, height: vp.height });
      console.log(`Checking viewport: ${vp.name} (${vp.width}x${vp.height})...`);

      for (const p of PAGES) {
        try {
          await page.goto(`${harness.origin}${p.path}`, { waitUntil: "domcontentloaded", timeout: 8000 });
          await new Promise(r => setTimeout(r, 200));

          const metrics = await page.evaluate((vpWidth) => {
            const docEl = document.documentElement;
            const scrollW = Math.max(docEl.scrollWidth, document.body.scrollWidth);
            const clientW = docEl.clientWidth;
            const hasOverflow = scrollW > clientW + 1;

            const overflowingElements = [];
            if (hasOverflow) {
              const all = document.querySelectorAll("*");
              for (const el of all) {
                const rect = el.getBoundingClientRect();
                if (rect.right > clientW + 2) {
                  overflowingElements.push({
                    tag: el.tagName,
                    id: el.id,
                    className: (el.className || "").toString().slice(0, 50),
                    right: Math.round(rect.right),
                    width: Math.round(rect.width)
                  });
                  if (overflowingElements.length >= 5) break;
                }
              }
            }

            // Check iOS Zoom risks (input/select/textarea font-size < 16px when viewport <= 768)
            const zoomInputs = [];
            if (vpWidth <= 768) {
              const inputs = document.querySelectorAll("input:not([type=hidden]):not([type=checkbox]):not([type=radio]), select, textarea");
              for (const inp of inputs) {
                const style = window.getComputedStyle(inp);
                const fs = parseFloat(style.fontSize);
                if (fs < 15.5) {
                  zoomInputs.push({
                    tag: inp.tagName,
                    id: inp.id,
                    fontSize: style.fontSize,
                    className: (inp.className || "").toString().slice(0, 30)
                  });
                  if (zoomInputs.length >= 3) break;
                }
              }
            }

            // Check small tap targets on interactive elements
            const smallTargets = [];
            if (vpWidth <= 430) {
              const interactives = document.querySelectorAll("button, a.btn, .header-cart-btn, .mobile-toggle-btn");
              for (const btn of interactives) {
                const rect = btn.getBoundingClientRect();
                if (rect.width > 0 && rect.height > 0 && (rect.width < 40 || rect.height < 40)) {
                  smallTargets.push({
                    tag: btn.tagName,
                    id: btn.id,
                    text: (btn.textContent || "").trim().slice(0, 20),
                    width: Math.round(rect.width),
                    height: Math.round(rect.height),
                    className: (btn.className || "").toString().slice(0, 30)
                  });
                  if (smallTargets.length >= 5) break;
                }
              }
            }

            return {
              hasOverflow,
              scrollW,
              clientW,
              diff: scrollW - clientW,
              overflowingElements,
              zoomInputs,
              smallTargets
            };
          }, vp.width);

          if (metrics.hasOverflow) {
            auditReport.overflows.push({
              viewport: vp.name,
              page: p.name,
              path: p.path,
              diff: metrics.diff,
              elements: metrics.overflowingElements
            });
          }

          if (metrics.zoomInputs && metrics.zoomInputs.length > 0) {
            auditReport.iosZoomRisks.push({
              viewport: vp.name,
              page: p.name,
              inputs: metrics.zoomInputs
            });
          }

          if (metrics.smallTargets && metrics.smallTargets.length > 0) {
            auditReport.smallTouchTargets.push({
              viewport: vp.name,
              page: p.name,
              targets: metrics.smallTargets
            });
          }
        } catch (e) {
          // Page load error
        }
      }
    }
  } finally {
    await browser.close();
    await harness.close();
  }

  console.log("\n=================== AUDIT SUMMARY ===================");
  console.log(`Total Horizontal Overflows Found: ${auditReport.overflows.length}`);
  auditReport.overflows.forEach(o => {
    console.log(` - [OVERFLOW] ${o.viewport} | ${o.page} (by ${o.diff}px):`, o.elements);
  });

  console.log(`\nTotal iOS Safari Zoom Input Risks: ${auditReport.iosZoomRisks.length}`);
  const uniqueInp = new Set();
  auditReport.iosZoomRisks.forEach(z => {
    z.inputs.forEach(i => uniqueInp.add(`${i.tag}#${i.id}.${i.className}: ${i.fontSize}`));
  });
  console.log("Sample zoom risk inputs:", Array.from(uniqueInp).slice(0, 10));

  console.log(`\nTotal Small Touch Target Risks (<40px): ${auditReport.smallTouchTargets.length}`);
  const uniqueTargets = new Set();
  auditReport.smallTouchTargets.forEach(st => {
    st.targets.forEach(t => uniqueTargets.add(`${t.tag}#${t.id}.${t.className} (${t.width}x${t.height}px)`));
  });
  console.log("Sample small targets:", Array.from(uniqueTargets).slice(0, 10));
}

runAudit().catch(err => {
  console.error("Audit error:", err);
  process.exit(1);
});
