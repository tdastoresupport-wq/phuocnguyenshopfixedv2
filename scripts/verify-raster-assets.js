/**
 * scripts/verify-raster-assets.js
 * Comprehensive automated inspection for raster media assets in ZevX Store V2.
 * Validates real binary headers (magic bytes), sharp decoding, format, dimensions,
 * actual raw pixel alpha transparency, file sizes, and duplicate hashes.
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");
const publicDir = path.join(rootDir, "public");
const imagesDir = path.join(publicDir, "assets", "images");

export const EXPECTED_RASTERS = [
  // A. Hero layered artwork
  { rel: "banners/hero-bg.webp", expectAlpha: false, minW: 1200, minH: 600 },
  { rel: "banners/hero-bg.png", expectAlpha: false, minW: 1200, minH: 600 },
  { rel: "banners/hero-mobile-bg.webp", expectAlpha: false, minW: 600, minH: 1000 },
  { rel: "banners/hero-mobile-bg.png", expectAlpha: false, minW: 600, minH: 1000 },
  { rel: "banners/hero-foreground.webp", expectAlpha: true, minW: 400, minH: 400 },
  { rel: "banners/hero-foreground.png", expectAlpha: true, minW: 400, minH: 400 },
  { rel: "banners/hero-floating-1.webp", expectAlpha: true, minW: 120, minH: 120 },
  { rel: "banners/hero-floating-1.png", expectAlpha: true, minW: 120, minH: 120 },
  { rel: "banners/hero-floating-2.webp", expectAlpha: true, minW: 120, minH: 120 },
  { rel: "banners/hero-floating-2.png", expectAlpha: true, minW: 120, minH: 120 },
  { rel: "banners/banner-season-promo.webp", expectAlpha: false, minW: 1000, minH: 500 },
  { rel: "banners/banner-season-promo.png", expectAlpha: false, minW: 1000, minH: 500 },

  // B. Category artwork
  { rel: "categories/cat-roblox-items.webp", expectAlpha: true, minW: 180, minH: 180 },
  { rel: "categories/cat-roblox-items.png", expectAlpha: true, minW: 180, minH: 180 },
  { rel: "categories/cat-gamepasses.webp", expectAlpha: true, minW: 180, minH: 180 },
  { rel: "categories/cat-gamepasses.png", expectAlpha: true, minW: 180, minH: 180 },
  { rel: "categories/cat-accounts.webp", expectAlpha: true, minW: 180, minH: 180 },
  { rel: "categories/cat-accounts.png", expectAlpha: true, minW: 180, minH: 180 },
  { rel: "categories/cat-services.webp", expectAlpha: true, minW: 180, minH: 180 },
  { rel: "categories/cat-services.png", expectAlpha: true, minW: 180, minH: 180 },

  // C. Dedicated Product artwork (7 distinct items)
  { rel: "products/prod-dark-blade.webp", expectAlpha: true, minW: 400, minH: 400 },
  { rel: "products/prod-dark-blade.png", expectAlpha: true, minW: 400, minH: 400 },
  { rel: "products/prod-robux-pack.webp", expectAlpha: true, minW: 400, minH: 400 },
  { rel: "products/prod-robux-pack.png", expectAlpha: true, minW: 400, minH: 400 },
  { rel: "products/prod-blox-account.webp", expectAlpha: true, minW: 400, minH: 400 },
  { rel: "products/prod-blox-account.png", expectAlpha: true, minW: 400, minH: 400 },
  { rel: "products/prod-boost-service.webp", expectAlpha: true, minW: 400, minH: 400 },
  { rel: "products/prod-boost-service.png", expectAlpha: true, minW: 400, minH: 400 },
  { rel: "products/prod-dragon-fruit.webp", expectAlpha: true, minW: 400, minH: 400 },
  { rel: "products/prod-dragon-fruit.png", expectAlpha: true, minW: 400, minH: 400 },
  { rel: "products/prod-vip-server.webp", expectAlpha: true, minW: 400, minH: 400 },
  { rel: "products/prod-vip-server.png", expectAlpha: true, minW: 400, minH: 400 },
  { rel: "products/prod-kitsune.webp", expectAlpha: true, minW: 400, minH: 400 },
  { rel: "products/prod-kitsune.png", expectAlpha: true, minW: 400, minH: 400 },

  // D. Zevy Mascot suite (3 poses)
  { rel: "mascot/mascot-3d-idle.webp", expectAlpha: true, minW: 180, minH: 180 },
  { rel: "mascot/mascot-3d-idle.png", expectAlpha: true, minW: 180, minH: 180 },
  { rel: "mascot/mascot-3d-happy.webp", expectAlpha: true, minW: 180, minH: 180 },
  { rel: "mascot/mascot-3d-happy.png", expectAlpha: true, minW: 180, minH: 180 },
  { rel: "mascot/mascot-3d-security.webp", expectAlpha: true, minW: 180, minH: 180 },
  { rel: "mascot/mascot-3d-security.png", expectAlpha: true, minW: 180, minH: 180 },

  // E. 3D Brand Logo
  { rel: "brand/logo-3d.webp", expectAlpha: true, minW: 300, minH: 100 },
  { rel: "brand/logo-3d.png", expectAlpha: true, minW: 300, minH: 100 },
];

export function verifyMagicBytes(filePath, ext) {
  const buf = Buffer.alloc(16);
  const fd = fs.openSync(filePath, "r");
  fs.readSync(fd, buf, 0, 16, 0);
  fs.closeSync(fd);

  if (ext === ".png") {
    // 89 50 4E 47 0D 0A 1A 0A
    return (
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47 &&
      buf[4] === 0x0d &&
      buf[5] === 0x0a &&
      buf[6] === 0x1a &&
      buf[7] === 0x0a
    );
  }

  if (ext === ".webp") {
    // RIFF .... WEBP
    const riff = buf.subarray(0, 4).toString("ascii");
    const webp = buf.subarray(8, 12).toString("ascii");
    return riff === "RIFF" && webp === "WEBP";
  }

  return true;
}

export async function verifyRasterAssets() {
  console.log("============================================================");
  console.log("  ZEVX STORE V2 — MECHANICAL RASTER ASSET VERIFICATION");
  console.log("============================================================\n");

  const results = [];
  const hashes = new Map();
  let errors = 0;

  for (const item of EXPECTED_RASTERS) {
    const fullPath = path.join(imagesDir, item.rel);
    const ext = path.extname(item.rel).toLowerCase();

    // 1. Existence check
    if (!fs.existsSync(fullPath)) {
      console.error(`[FAIL] Missing file: ${item.rel}`);
      errors++;
      continue;
    }

    // 2. File size check (non-empty & reasonable bounds)
    const stat = fs.statSync(fullPath);
    if (stat.size === 0) {
      console.error(`[FAIL] 0-byte file: ${item.rel}`);
      errors++;
      continue;
    }
    if (stat.size < 1000) {
      console.error(`[FAIL] File suspiciously small (< 1 KB): ${item.rel} (${stat.size} bytes)`);
      errors++;
      continue;
    }

    // 3. Binary Magic Bytes validation
    const magicOk = verifyMagicBytes(fullPath, ext);
    if (!magicOk) {
      console.error(`[FAIL] Corrupt magic bytes for ${item.rel}`);
      errors++;
      continue;
    }

    // 4. Sharp decoding & metadata validation
    let meta;
    try {
      meta = await sharp(fullPath).metadata();
    } catch (err) {
      console.error(`[FAIL] Sharp decoding failed for ${item.rel}: ${err.message}`);
      errors++;
      continue;
    }

    // 5. Dimensions validation
    if (meta.width < item.minW || meta.height < item.minH) {
      console.error(
        `[FAIL] ${item.rel} below minimum dimension (${meta.width}x${meta.height} < ${item.minW}x${item.minH})`
      );
      errors++;
      continue;
    }

    // 6. Alpha channel & Raw Pixel Alpha inspection
    let alphaRatioStr = "N/A";
    if (item.expectAlpha) {
      if (!meta.hasAlpha) {
        console.error(`[FAIL] Expected alpha transparency on ${item.rel}, but meta.hasAlpha is false`);
        errors++;
        continue;
      }

      const { data, info } = await sharp(fullPath).raw().toBuffer({ resolveWithObject: true });
      let nonOpaqueCount = 0;
      for (let i = info.channels - 1; i < data.length; i += info.channels) {
        if (data[i] < 255) nonOpaqueCount++;
      }
      const totalPixels = info.width * info.height;
      const ratio = (nonOpaqueCount / totalPixels) * 100;
      alphaRatioStr = `${ratio.toFixed(1)}%`;

      if (nonOpaqueCount === 0) {
        console.error(
          `[FAIL] ${item.rel} has alpha channel flag but 100% of pixels are opaque (alpha = 255). No actual transparency.`
        );
        errors++;
        continue;
      }
    }

    // 7. SHA-256 for duplicate detection
    const fileBuf = fs.readFileSync(fullPath);
    const sha = crypto.createHash("sha256").update(fileBuf).digest("hex");
    if (hashes.has(sha)) {
      const prev = hashes.get(sha);
      console.warn(`[WARN] Duplicate hash: ${item.rel} matches ${prev}`);
    } else {
      hashes.set(sha, item.rel);
    }

    results.push({
      rel: item.rel,
      format: meta.format,
      width: meta.width,
      height: meta.height,
      channels: meta.channels,
      hasAlpha: Boolean(meta.hasAlpha),
      alphaRatio: alphaRatioStr,
      sizeKb: (stat.size / 1024).toFixed(1),
    });
  }

  console.log(`\nVerified ${results.length} / ${EXPECTED_RASTERS.length} raster assets.\n`);
  console.log("| Asset Path | Format | Dimensions | Alpha Ch | Pixel Transparency | File Size |");
  console.log("|---|---|---|---|---|---|");
  for (const r of results) {
    console.log(
      `| ${r.rel} | ${r.format.toUpperCase()} | ${r.width}x${r.height} | ${r.hasAlpha ? "YES" : "NO"} | ${r.alphaRatio} | ${r.sizeKb} KB |`
    );
  }

  console.log(`\nTotal Errors: ${errors}`);
  return { errors, results };
}

// CLI direct execution
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  verifyRasterAssets()
    .then(({ errors }) => {
      if (errors > 0) process.exit(1);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
