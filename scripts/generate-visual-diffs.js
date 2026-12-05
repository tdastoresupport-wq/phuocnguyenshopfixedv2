/**
 * ZevX Store — Visual Before/After & Pixel-Diff Generator (generate-visual-diffs.js)
 *
 * Uses headless Chromium's native HTMLCanvasElement to generate side-by-side
 * Before (Baseline) vs After (Current) + Pixel-Diff highlight boards in
 * docs/uiux/reart-direction/screenshots/diff/ with zero external image libraries.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");

const screenshotsRoot = path.join(rootDir, "docs", "uiux", "reart-direction", "screenshots");
const baselineDir = path.join(screenshotsRoot, "baseline");
const currentDir = path.join(screenshotsRoot, "current");
const diffDir = path.join(screenshotsRoot, "diff");

fs.mkdirSync(diffDir, { recursive: true });

const KEY_COMPARISONS = [
  "home_1440.png",
  "home_390.png",
  "home_320.png",
  "products_1440.png",
  "products_390.png",
  "product-detail_1440.png",
  "product-detail_390.png",
  "cart-populated_1440.png",
  "checkout_1440.png",
  "checkout_390.png",
  "order-success_1440.png",
  "order-lookup_1440.png",
  "login_1440.png",
  "profile_1440.png",
  "terms_1440.png",
  "admin-login_1440.png",
  "admin-dashboard_1440.png",
  "admin-dashboard_390.png",
  "admin-orders_1440.png",
  "admin-payments_1440.png",
  "state-db-503_1440.png",
];

async function run() {
  const browser = await puppeteer.launch({
    headless: "new",
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
  });

  const summary = [];

  for (const fileName of KEY_COMPARISONS) {
    const basePath = path.join(baselineDir, fileName);
    const currPath = path.join(currentDir, fileName);
    if (!fs.existsSync(basePath) || !fs.existsSync(currPath)) {
      continue;
    }

    const baseB64 = `data:image/png;base64,${fs.readFileSync(basePath).toString("base64")}`;
    const currB64 = `data:image/png;base64,${fs.readFileSync(currPath).toString("base64")}`;

    const page = await browser.newPage();
    const result = await page.evaluate(
      async (bSrc, cSrc, label) => {
        function loadImg(src) {
          return new Promise((resolve, reject) => {
            const img = new Image();
            img.onload = () => resolve(img);
            img.onerror = reject;
            img.src = src;
          });
        }

        const [imgB, imgC] = await Promise.all([loadImg(bSrc), loadImg(cSrc)]);

        // Compare top viewport fold + up to 1800px height so composite stays crisp and readable
        const compW = Math.max(imgB.width, imgC.width);
        const compH = Math.min(1800, Math.max(imgB.height, imgC.height));

        const cB = document.createElement("canvas");
        cB.width = compW;
        cB.height = compH;
        const ctxB = cB.getContext("2d");
        ctxB.fillStyle = "#0b0d14";
        ctxB.fillRect(0, 0, compW, compH);
        ctxB.drawImage(imgB, 0, 0);

        const cC = document.createElement("canvas");
        cC.width = compW;
        cC.height = compH;
        const ctxC = cC.getContext("2d");
        ctxC.fillStyle = "#f6f7fb";
        ctxC.fillRect(0, 0, compW, compH);
        ctxC.drawImage(imgC, 0, 0);

        const dataB = ctxB.getImageData(0, 0, compW, compH).data;
        const dataC = ctxC.getImageData(0, 0, compW, compH).data;

        const cDiff = document.createElement("canvas");
        cDiff.width = compW;
        cDiff.height = compH;
        const ctxD = cDiff.getContext("2d");
        const diffImg = ctxD.createImageData(compW, compH);
        const out = diffImg.data;

        let changedPixels = 0;
        const totalPixels = compW * compH;

        for (let i = 0; i < dataB.length; i += 4) {
          const dr = Math.abs(dataB[i] - dataC[i]);
          const dg = Math.abs(dataB[i + 1] - dataC[i + 1]);
          const db = Math.abs(dataB[i + 2] - dataC[i + 2]);
          const delta = dr + dg + db;

          if (delta > 36) {
            changedPixels++;
            // Crisp violet-magenta diff highlight blended over faded current screenshot
            out[i] = 124;
            out[i + 1] = 58;
            out[i + 2] = 237;
            out[i + 3] = 215;
          } else {
            out[i] = Math.round(dataC[i] * 0.3 + 240 * 0.7);
            out[i + 1] = Math.round(dataC[i + 1] * 0.3 + 242 * 0.7);
            out[i + 2] = Math.round(dataC[i + 2] * 0.3 + 248 * 0.7);
            out[i + 3] = 255;
          }
        }
        ctxD.putImageData(diffImg, 0, 0);

        // Build clean 3-panel comparison board (scaled to max 520px per panel width)
        const scale = Math.min(1, 520 / compW);
        const panelW = Math.round(compW * scale);
        const panelH = Math.round(compH * scale);
        const pad = 20;
        const headerH = 64;

        const board = document.createElement("canvas");
        board.width = panelW * 3 + pad * 4;
        board.height = panelH + headerH + pad * 2;
        const bCtx = board.getContext("2d");

        bCtx.fillStyle = "#0f172a";
        bCtx.fillRect(0, 0, board.width, board.height);

        const changedPct = Number(((changedPixels / totalPixels) * 100).toFixed(2));

        bCtx.fillStyle = "#f8fafc";
        bCtx.font = "bold 18px system-ui, sans-serif";
        bCtx.fillText(`ZevX Visual Diff — ${label} (${changedPct}% pixels redesigned)`, pad, 30);

        const titles = [
          `BEFORE (Baseline ${imgB.width}x${imgB.height})`,
          `AFTER (Current ${imgC.width}x${imgC.height})`,
          `PIXEL DIFF (${changedPct}% changed)`,
        ];
        const panels = [cB, cC, cDiff];

        panels.forEach((pCanvas, idx) => {
          const x = pad + idx * (panelW + pad);
          const y = headerH;
          bCtx.fillStyle = "#94a3b8";
          bCtx.font = "600 13px system-ui, sans-serif";
          bCtx.fillText(titles[idx], x, headerH - 10);

          bCtx.strokeStyle = "#334155";
          bCtx.lineWidth = 2;
          bCtx.strokeRect(x - 1, y - 1, panelW + 2, panelH + 2);
          bCtx.drawImage(pCanvas, 0, 0, compW, compH, x, y, panelW, panelH);
        });

        return {
          dataUrl: board.toDataURL("image/png"),
          baselineSize: `${imgB.width}x${imgB.height}`,
          currentSize: `${imgC.width}x${imgC.height}`,
          changedPixels,
          totalPixels,
          changedPercent: changedPct,
        };
      },
      baseB64,
      currB64,
      fileName
    );

    const outName = `diff_${fileName}`;
    const pngBase64 = result.dataUrl.replace(/^data:image\/png;base64,/, "");
    fs.writeFileSync(path.join(diffDir, outName), Buffer.from(pngBase64, "base64"));

    summary.push({
      file: fileName,
      diffImage: `docs/uiux/reart-direction/screenshots/diff/${outName}`,
      baselineSize: result.baselineSize,
      currentSize: result.currentSize,
      changedPercent: result.changedPercent,
    });

    await page.close();
  }

  fs.writeFileSync(
    path.join(diffDir, "_diff_summary.json"),
    JSON.stringify(summary, null, 2),
    "utf8"
  );

  console.log(`Generated ${summary.length} visual diff boards in ${diffDir}`);
  await browser.close();
}

run().catch((err) => {
  console.error("Visual diff generator failed:", err);
  process.exit(1);
});
