import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");
const tempDir = path.join(rootDir, "temp_logo_frames");
const outputDir = path.join(rootDir, "public", "assets", "images", "brand");

function extractAlphaFromBlack(rawBuffer, width, height, channels, low = 28, high = 72) {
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
      const t = (maxVal - low) / (high - low);
      const smooth = t * t * (3 - 2 * t);
      const a = Math.round(smooth * 255);
      out[j] = r;
      out[j + 1] = g;
      out[j + 2] = b;
      out[j + 3] = a;
    }
  }
  return out;
}

async function main() {
  if (fs.existsSync(tempDir)) {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
  fs.mkdirSync(tempDir, { recursive: true });

  console.log("1. Extracting frames from logo video (7.5s - 10s)...");
  const videoPath = path.join(rootDir, "watermark-removed-gemini_generated_video_df6c237e.mp4");
  execSync(
    `ffmpeg -y -ss 00:00:07.5 -t 00:00:02.5 -i "${videoPath}" -vf "crop=720:720:280:0,scale=320:320:flags=lanczos,fps=20" "${tempDir}/raw_%03d.png"`,
    { stdio: "inherit" }
  );

  const rawFrames = fs.readdirSync(tempDir).filter((f) => f.startsWith("raw_")).sort();
  console.log(`2. Processing ${rawFrames.length} frames for alpha transparency...`);

  for (let idx = 0; idx < rawFrames.length; idx++) {
    const frameName = rawFrames[idx];
    const framePath = path.join(tempDir, frameName);
    const { data, info } = await sharp(framePath).raw().toBuffer({ resolveWithObject: true });
    const alphaBuf = extractAlphaFromBlack(data, info.width, info.height, info.channels);

    const outFrameName = `trans_${String(idx + 1).padStart(3, "0")}.png`;
    await sharp(alphaBuf, {
      raw: { width: info.width, height: info.height, channels: 4 },
    })
      .png({ compressionLevel: 6 })
      .toFile(path.join(tempDir, outFrameName));
  }

  console.log("3. Reassembling transparent frames into WebP and GIF...");
  // Assemble transparent animated WebP
  execSync(
    `ffmpeg -y -framerate 20 -i "${tempDir}/trans_%03d.png" -vcodec libwebp -lossless 0 -q:v 85 -loop 0 "${path.join(outputDir, "logo-3d-loop.webp")}"`,
    { stdio: "inherit" }
  );

  // Assemble transparent animated GIF
  execSync(
    `ffmpeg -y -framerate 15 -i "${tempDir}/trans_%03d.png" -vf "scale=240:240:flags=lanczos,split[s0][s1];[s0]palettegen=reserve_transparent=1[p];[s1][p]paletteuse=alpha_threshold=128" "${path.join(outputDir, "logo-3d-loop.gif")}"`,
    { stdio: "inherit" }
  );

  // High-res static PNG and WebP
  const lastTransFrame = path.join(tempDir, `trans_${String(rawFrames.length).padStart(3, "0")}.png`);
  await sharp(lastTransFrame).resize(512, 512, { fit: "inside" }).toFile(path.join(outputDir, "logo-3d-master.webp"));
  await sharp(lastTransFrame).resize(512, 512, { fit: "inside" }).toFile(path.join(outputDir, "logo-3d-master.png"));

  console.log("4. Cleaning temp files...");
  fs.rmSync(tempDir, { recursive: true, force: true });

  console.log("[SUCCESS] Transparent Animated 3D Logo created successfully!");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
