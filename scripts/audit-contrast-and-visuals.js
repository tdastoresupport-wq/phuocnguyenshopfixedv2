import { startLocalWorkerServer } from "./local-worker-harness.js";
import { launchBrowser } from "./browser-launcher.js";

function getLuminance(r, g, b) {
  const [rs, gs, bs] = [r, g, b].map((c) => {
    c = c / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * rs + 0.7152 * gs + 0.0722 * bs;
}

function parseRgba(str) {
  if (!str) return null;
  const match = str.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
  if (!match) return null;
  return {
    r: parseInt(match[1], 10),
    g: parseInt(match[2], 10),
    b: parseInt(match[3], 10),
    a: match[4] !== undefined ? parseFloat(match[4]) : 1,
  };
}

function getContrast(rgb1, rgb2) {
  const l1 = getLuminance(rgb1.r, rgb1.g, rgb1.b);
  const l2 = getLuminance(rgb2.r, rgb2.g, rgb2.b);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

async function runAudit() {
  console.log("Starting Local Worker Server...");
  const harness = await startLocalWorkerServer({ port: 4290 });
  const { origin, fixtures } = harness;
  const browser = await launchBrowser();

  const auditRoutes = [
    { name: "Homepage", url: `${origin}/` },
    { name: "Products", url: `${origin}/products.html` },
    { name: "Product Detail", url: `${origin}/product-detail.html?slug=dark-blade-yoru-v2` },
    { name: "Cart", url: `${origin}/cart.html`, token: fixtures.customerToken },
    { name: "Checkout", url: `${origin}/checkout.html`, token: fixtures.customerToken },
    { name: "Wallet", url: `${origin}/wallet.html`, token: fixtures.customerToken },
    { name: "Admin Dashboard", url: `${origin}/admin/index.html`, token: fixtures.adminToken },
    { name: "Admin Announcements", url: `${origin}/admin/announcements/index.html`, token: fixtures.adminToken },
  ];

  const findings = [];

  for (const route of auditRoutes) {
    console.log(`Auditing: ${route.name}`);
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 900 });

    if (route.token) {
      await page.setCookie({
        name: "zevx_session",
        value: route.token,
        domain: "127.0.0.1",
        path: "/",
      });
    }

    await page.goto(route.url, { waitUntil: "networkidle2" });
    // Wait for JS rendering to complete
    await new Promise((r) => setTimeout(r, 1200));

    // Audit contrast of text nodes
    const pageFindings = await page.evaluate(() => {
function parseRgba(str) {
  if (!str) return null;
  const match = str.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
  if (!match) return null;
  return {
    r: parseInt(match[1], 10),
    g: parseInt(match[2], 10),
    b: parseInt(match[3], 10),
    a: match[4] !== undefined ? parseFloat(match[4]) : 1,
  };
}

function blendRgbaOver(fgRgba, bgRgba) {
  const alpha = fgRgba.a;
  return {
    r: Math.round(fgRgba.r * alpha + bgRgba.r * (1 - alpha)),
    g: Math.round(fgRgba.g * alpha + bgRgba.g * (1 - alpha)),
    b: Math.round(fgRgba.b * alpha + bgRgba.b * (1 - alpha)),
    a: 1,
  };
}

function getEffectiveCompositeBg(el) {
  let cur = el;
  const layers = [];
  while (cur && cur !== document.documentElement) {
    const style = window.getComputedStyle(cur);
    const bg = style.backgroundColor;
    if (bg && bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent") {
      layers.unshift(bg);
    }
    cur = cur.parentElement;
  }
  let composite = { r: 8, g: 11, b: 20, a: 1 }; // Default dark canvas
  for (const layer of layers) {
    const parsed = parseRgba(layer);
    if (parsed) {
      composite = blendRgbaOver(parsed, composite);
    }
  }
  return `rgb(${composite.r}, ${composite.g}, ${composite.b})`;
}

      const issues = [];
      const selectors = [
        "h1, h2, h3, h4, h5, h6",
        ".product-title, .product-title-link",
        ".product-price, .product-original-price",
        ".product-short-desc, .product-category, .product-stock-pill",
        ".badge-tag, .badge",
        ".btn, button",
        "p, span, a, label",
        ".nav-link, .admin-nav-item",
        ".stat-label, .stat-value, .stat-sub",
      ];

      const elements = document.querySelectorAll(selectors.join(", "));
      elements.forEach((el) => {
        const text = (el.innerText || "").trim();
        if (!text || text.length > 80 || el.offsetParent === null) return;

        const style = window.getComputedStyle(el);
        const fg = style.color;
        const bg = getEffectiveCompositeBg(el);
        const fontSize = parseFloat(style.fontSize);
        const fontWeight = style.fontWeight;
        const isLarge = fontSize >= 24 || (fontSize >= 18.5 && (fontWeight === "bold" || parseInt(fontWeight, 10) >= 700));

        issues.push({
          tag: el.tagName.toLowerCase(),
          className: (el.className || "").toString().slice(0, 60),
          text: text.slice(0, 40),
          fg,
          bg,
          fontSize,
          fontWeight,
          isLarge,
        });
      });

      return issues;
    });

    for (const item of pageFindings) {
      const fgRgb = parseRgba(item.fg);
      const bgRgb = parseRgba(item.bg);
      if (fgRgb && bgRgb) {
        const ratio = getContrast(fgRgb, bgRgb);
        const required = item.isLarge ? 3.0 : 4.5;
        if (ratio < required) {
          findings.push({
            page: route.name,
            element: `${item.tag}.${item.className.split(" ")[0]} ("${item.text}")`,
            fg: item.fg,
            bg: item.bg,
            ratio: ratio.toFixed(2),
            required: `${required}:1`,
            severity: ratio < 2.5 ? "P0" : ratio < 3.5 ? "P1" : "P2",
          });
        }
      }
    }

    await page.close();
  }

  await browser.close();
  await harness.close();

  console.log(`\n=== AUDIT COMPLETE: Discovered ${findings.length} contrast violations ===`);
  const sample = findings.slice(0, 25);
  console.table(sample);

  return findings;
}

runAudit().catch(console.error);
