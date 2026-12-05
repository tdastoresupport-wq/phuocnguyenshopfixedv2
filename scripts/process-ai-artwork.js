/**
 * scripts/process-ai-artwork.js
 * Processes raw AI-generated artwork from public/assets/images/ai-generated/incoming/
 * into production-ready WebP and PNG assets with true alpha transparency.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");
const imagesDir = path.join(rootDir, "public", "assets", "images");
const incomingDir = path.join(imagesDir, "ai-generated", "incoming");

function extractAlphaFromBlack(rawBuffer, width, height, channels, low = 4, high = 28) {
  const out = Buffer.alloc(width * height * 4);
  for (let i = 0, j = 0; i < rawBuffer.length; i += channels, j += 4) {
    const r = rawBuffer[i];
    const g = rawBuffer[i + 1];
    const b = rawBuffer[i + 2];
    const maxVal = Math.max(r, g, b);

    if (maxVal <= low) {
      out[j] = 0;
      out[j + 1] = 0;
      out[j + 2] = 0;
      out[j + 3] = 0;
    } else if (maxVal >= high) {
      out[j] = r;
      out[j + 1] = g;
      out[j + 2] = b;
      out[j + 3] = 255;
    } else {
      const alphaNorm = (maxVal - low) / (high - low);
      const a = Math.round(alphaNorm * 255);
      const scale = 255 / Math.max(a, 1);
      out[j] = Math.min(255, Math.round(r * scale));
      out[j + 1] = Math.min(255, Math.round(g * scale));
      out[j + 2] = Math.min(255, Math.round(b * scale));
      out[j + 3] = a;
    }
  }
  return out;
}

async function processAll() {
  console.log("============================================================");
  console.log("  ZEVX STORE V2 — AI ARTWORK INTAKE & PRODUCTION PIPELINE");
  console.log("============================================================\n");

  // 1. Hero Background Desktop (1376 x 768)
  console.log("-> Processing banners/hero-bg...");
  const heroBgRaw = path.join(incomingDir, "hero-bg.png");
  if (fs.existsSync(heroBgRaw)) {
    const bgPipeline = sharp(heroBgRaw).resize(1376, 768, { fit: "cover", position: "center" });
    await bgPipeline.clone().png({ compressionLevel: 8 }).toFile(path.join(imagesDir, "banners", "hero-bg.png"));
    await bgPipeline.clone().webp({ quality: 85, effort: 6 }).toFile(path.join(imagesDir, "banners", "hero-bg.webp"));
  }

  // 2. Hero Background Mobile (768 x 1376)
  console.log("-> Processing banners/hero-mobile-bg...");
  const heroMobRaw = path.join(incomingDir, "hero-mobile-bg.png");
  if (fs.existsSync(heroMobRaw)) {
    const mobPipeline = sharp(heroMobRaw).resize(768, 1376, { fit: "cover", position: "center" });
    await mobPipeline.clone().png({ compressionLevel: 8 }).toFile(path.join(imagesDir, "banners", "hero-mobile-bg.png"));
    await mobPipeline.clone().webp({ quality: 85, effort: 6 }).toFile(path.join(imagesDir, "banners", "hero-mobile-bg.webp"));
  }

  // 3. Hero Foreground Zevy Guardian (Transparent, square ~600x600)
  console.log("-> Processing banners/hero-foreground (alpha extraction & crop)...");
  const heroFgRaw = path.join(incomingDir, "hero-foreground.png");
  if (fs.existsSync(heroFgRaw)) {
    const cropped = await sharp(heroFgRaw)
      .extract({ left: 345, top: 15, width: 440, height: 535 })
      .raw()
      .toBuffer({ resolveWithObject: true });

    const alphaBuf = extractAlphaFromBlack(cropped.data, cropped.info.width, cropped.info.height, cropped.info.channels);
    
    // Clean left-edge artifact
    for (let y = 0; y < cropped.info.height; y++) {
      for (let x = 0; x < 15; x++) {
        if (y < 450) {
          const idx = (y * cropped.info.width + x) * 4;
          alphaBuf[idx] = 0; alphaBuf[idx + 1] = 0; alphaBuf[idx + 2] = 0; alphaBuf[idx + 3] = 0;
        }
      }
    }

    const trimmedFg = await sharp(alphaBuf, {
      raw: { width: cropped.info.width, height: cropped.info.height, channels: 4 },
    })
      .trim()
      .resize(600, 600, { fit: "inside" })
      .png()
      .toBuffer();

    await sharp(trimmedFg).png({ compressionLevel: 8 }).toFile(path.join(imagesDir, "banners", "hero-foreground.png"));
    await sharp(trimmedFg).webp({ quality: 90, effort: 6 }).toFile(path.join(imagesDir, "banners", "hero-foreground.webp"));
  }

  // 4. Hero Floating Object 1 (Crystal Token - Transparent, ~260x260)
  console.log("-> Processing banners/hero-floating-1 (alpha extraction)...");
  const float1Raw = path.join(incomingDir, "hero-floating-1.png");
  if (fs.existsSync(float1Raw)) {
    const raw = await sharp(float1Raw).raw().toBuffer({ resolveWithObject: true });
    const alphaBuf = extractAlphaFromBlack(raw.data, raw.info.width, raw.info.height, raw.info.channels);
    const trimmed = await sharp(alphaBuf, { raw: { width: raw.info.width, height: raw.info.height, channels: 4 } })
      .trim()
      .resize(260, 260, { fit: "inside" })
      .png()
      .toBuffer();

    await sharp(trimmed).png({ compressionLevel: 8 }).toFile(path.join(imagesDir, "banners", "hero-floating-1.png"));
    await sharp(trimmed).webp({ quality: 90, effort: 6 }).toFile(path.join(imagesDir, "banners", "hero-floating-1.webp"));
  }

  // 5. Hero Floating Object 2 (Security Crest - Transparent, ~260x260)
  console.log("-> Processing banners/hero-floating-2 (alpha extraction)...");
  const float2Raw = path.join(incomingDir, "hero-floating-2.png");
  if (fs.existsSync(float2Raw)) {
    const raw = await sharp(float2Raw).raw().toBuffer({ resolveWithObject: true });
    const alphaBuf = extractAlphaFromBlack(raw.data, raw.info.width, raw.info.height, raw.info.channels);
    const trimmed = await sharp(alphaBuf, { raw: { width: raw.info.width, height: raw.info.height, channels: 4 } })
      .trim()
      .resize(260, 260, { fit: "inside" })
      .png()
      .toBuffer();

    await sharp(trimmed).png({ compressionLevel: 8 }).toFile(path.join(imagesDir, "banners", "hero-floating-2.png"));
    await sharp(trimmed).webp({ quality: 90, effort: 6 }).toFile(path.join(imagesDir, "banners", "hero-floating-2.webp"));
  }

  // 6. Banner Season Promo (1376 x 768)
  console.log("-> Processing banners/banner-season-promo...");
  const promoRaw = path.join(incomingDir, "banner-season-promo.png");
  if (fs.existsSync(promoRaw)) {
    const promoPipeline = sharp(promoRaw).resize(1376, 768, { fit: "cover", position: "center" });
    await promoPipeline.clone().png({ compressionLevel: 8 }).toFile(path.join(imagesDir, "banners", "banner-season-promo.png"));
    await promoPipeline.clone().webp({ quality: 85, effort: 6 }).toFile(path.join(imagesDir, "banners", "banner-season-promo.webp"));
  }

  // 7, 8, 9. Zevy Mascot Suite (idle, happy, security) (Transparent, ~400x400)
  const mascots = [
    { in: "mascot-3d-idle.png", out: "mascot-3d-idle" },
    { in: "mascot-3d-happy.png", out: "mascot-3d-happy" },
    { in: "mascot-3d-security.png", out: "mascot-3d-security" },
  ];

  for (const m of mascots) {
    console.log(`-> Processing mascot/${m.out} (alpha extraction)...`);
    const mRaw = path.join(incomingDir, m.in);
    if (fs.existsSync(mRaw)) {
      const raw = await sharp(mRaw).raw().toBuffer({ resolveWithObject: true });
      const alphaBuf = extractAlphaFromBlack(raw.data, raw.info.width, raw.info.height, raw.info.channels);
      const trimmed = await sharp(alphaBuf, { raw: { width: raw.info.width, height: raw.info.height, channels: 4 } })
        .trim()
        .resize(400, 400, { fit: "inside" })
        .png()
        .toBuffer();

      await sharp(trimmed).png({ compressionLevel: 8 }).toFile(path.join(imagesDir, "mascot", `${m.out}.png`));
      await sharp(trimmed).webp({ quality: 90, effort: 6 }).toFile(path.join(imagesDir, "mascot", `${m.out}.webp`));
    }
  }

  // 10. ZevX Store 3D Brand Logo (Horizontal transparent logo for Header & Footer)
  console.log("-> Processing brand/logo-3d (AI 3D Gaming Logo)...");
  const logoRaw = path.join(incomingDir, "brand-logo-3d.png");
  if (fs.existsSync(logoRaw)) {
    const raw = await sharp(logoRaw).raw().toBuffer({ resolveWithObject: true });
    for (let y = 400; y < raw.info.height; y++) {
      for (let x = 880; x < raw.info.width; x++) {
        const idx = (y * raw.info.width + x) * 4;
        raw.data[idx] = 0; raw.data[idx+1] = 0; raw.data[idx+2] = 0;
      }
    }
    const outBuf = Buffer.alloc(raw.info.width * raw.info.height * 4);
    for (let y = 0; y < raw.info.height; y++) {
      for (let x = 0; x < raw.info.width; x++) {
        const idx = (y * raw.info.width + x) * 4;
        const r = raw.data[idx];
        const g = raw.data[idx + 1];
        const b = raw.data[idx + 2];
        const maxVal = Math.max(r, g, b);

        const isXRegion = (x >= 560 && x <= 735);
        const low = isXRegion ? 78 : 32;
        const high = isXRegion ? 125 : 75;

        if (maxVal <= low) {
          outBuf[idx] = 0; outBuf[idx+1] = 0; outBuf[idx+2] = 0; outBuf[idx+3] = 0;
        } else if (maxVal >= high) {
          outBuf[idx] = r; outBuf[idx+1] = g; outBuf[idx+2] = b; outBuf[idx+3] = 255;
        } else {
          const t = (maxVal - low) / (high - low);
          const smooth = t * t * (3 - 2 * t);
          const a = Math.round(smooth * 255);
          const boost = 1 + (1 - smooth) * 0.45;
          outBuf[idx] = Math.min(255, Math.round(r * boost));
          outBuf[idx+1] = Math.min(255, Math.round(g * boost));
          outBuf[idx+2] = Math.min(255, Math.round(b * boost));
          outBuf[idx+3] = a;
        }
      }
    }
    const trimmed = await sharp(outBuf, { raw: { width: raw.info.width, height: raw.info.height, channels: 4 } })
      .trim()
      .png()
      .toBuffer();
    await sharp(trimmed).png({ compressionLevel: 8 }).toFile(path.join(imagesDir, "brand", "logo-3d.png"));
    await sharp(trimmed).webp({ quality: 95, effort: 6 }).toFile(path.join(imagesDir, "brand", "logo-3d.webp"));
  }

  console.log("\n[SUCCESS] All AI artworks successfully processed into production WebP & PNG assets!");
}

processAll().catch((err) => {
  console.error("[ERROR]", err);
  process.exit(1);
});
