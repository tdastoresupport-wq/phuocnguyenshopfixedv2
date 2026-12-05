import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";

async function generateAnnouncementBanner() {
  const width = 1200;
  const height = 675;

  console.log("Creating banner SVG overlay...");
  const svgOverlay = `
  <svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <linearGradient id="bgGrad" x1="0%" y1="0%" x2="100%" y2="100%">
        <stop offset="0%" stop-color="#070b16"/>
        <stop offset="40%" stop-color="#0c1326"/>
        <stop offset="80%" stop-color="#120e29"/>
        <stop offset="100%" stop-color="#08071a"/>
      </linearGradient>

      <linearGradient id="neonCyan" x1="0%" y1="0%" x2="100%" y2="0%">
        <stop offset="0%" stop-color="#38bdf8"/>
        <stop offset="50%" stop-color="#06b6d4"/>
        <stop offset="100%" stop-color="#818cf8"/>
      </linearGradient>

      <linearGradient id="goldGrad" x1="0%" y1="0%" x2="100%" y2="0%">
        <stop offset="0%" stop-color="#f59e0b"/>
        <stop offset="50%" stop-color="#fbbf24"/>
        <stop offset="100%" stop-color="#fef08a"/>
      </linearGradient>

      <linearGradient id="glassBorder" x1="0%" y1="0%" x2="100%" y2="100%">
        <stop offset="0%" stop-color="rgba(56, 189, 248, 0.6)"/>
        <stop offset="50%" stop-color="rgba(139, 92, 246, 0.3)"/>
        <stop offset="100%" stop-color="rgba(6, 182, 212, 0.5)"/>
      </linearGradient>

      <filter id="glowCyan" x="-20%" y="-20%" width="140%" height="140%">
        <feGaussianBlur stdDeviation="8" result="blur"/>
        <feMerge>
          <feMergeNode in="blur"/>
          <feMergeNode in="SourceGraphic"/>
        </feMerge>
      </filter>

      <filter id="glowGold" x="-20%" y="-20%" width="140%" height="140%">
        <feGaussianBlur stdDeviation="6" result="blur"/>
        <feMerge>
          <feMergeNode in="blur"/>
          <feMergeNode in="SourceGraphic"/>
        </feMerge>
      </filter>

      <!-- Tech Grid Pattern -->
      <pattern id="techGrid" width="40" height="40" patternUnits="userSpaceOnUse">
        <path d="M 40 0 L 0 0 0 40" fill="none" stroke="rgba(56, 189, 248, 0.05)" stroke-width="1"/>
        <circle cx="0" cy="0" r="1.5" fill="rgba(56, 189, 248, 0.2)"/>
      </pattern>
    </defs>

    <!-- Background Base -->
    <rect width="${width}" height="${height}" fill="url(#bgGrad)"/>
    <rect width="${width}" height="${height}" fill="url(#techGrid)"/>

    <!-- Ambient Glow Orbs -->
    <circle cx="200" cy="180" r="280" fill="rgba(6, 182, 212, 0.12)" filter="url(#glowCyan)"/>
    <circle cx="1000" cy="400" r="320" fill="rgba(139, 92, 246, 0.14)" filter="url(#glowCyan)"/>
    <circle cx="600" cy="600" r="240" fill="rgba(245, 158, 11, 0.08)" filter="url(#glowGold)"/>

    <!-- Geometric Accent Lines -->
    <path d="M 0 100 L 400 100 L 480 180 L 1200 180" stroke="rgba(56, 189, 248, 0.15)" stroke-width="1.5" fill="none"/>
    <path d="M 0 580 L 720 580 L 780 520 L 1200 520" stroke="rgba(139, 92, 246, 0.18)" stroke-width="1.5" fill="none"/>

    <!-- Outer High-Tech Frame -->
    <rect x="24" y="24" width="${width - 48}" height="${height - 48}" rx="20" fill="none" stroke="url(#glassBorder)" stroke-width="1.5"/>

    <!-- Top Left Campaign Badge -->
    <g transform="translate(64, 60)">
      <rect x="0" y="0" width="290" height="38" rx="19" fill="rgba(15, 23, 42, 0.85)" stroke="rgba(56, 189, 248, 0.5)" stroke-width="1.5"/>
      <circle cx="20" cy="19" r="6" fill="#10b981" filter="url(#glowCyan)"/>
      <text x="36" y="24" font-family="system-ui, -apple-system, sans-serif" font-weight="800" font-size="13" fill="#38bdf8" letter-spacing="1.5">CHÍNH HÃNG 100% • VIETQR 24/7</text>
    </g>

    <!-- Primary Headlines (Left Column) -->
    <g transform="translate(64, 160)">
      <text x="0" y="44" font-family="system-ui, -apple-system, sans-serif" font-weight="900" font-size="44" fill="#ffffff" letter-spacing="1">
        CHÀO MỪNG ĐẾN VỚI
      </text>
      <text x="0" y="105" font-family="system-ui, -apple-system, sans-serif" font-weight="900" font-size="52" fill="url(#neonCyan)" letter-spacing="2" filter="url(#glowCyan)">
        ZEVX GAMING STORE
      </text>

      <text x="0" y="160" font-family="system-ui, -apple-system, sans-serif" font-weight="600" font-size="18" fill="#94a3b8">
        Hệ sinh thái thương mại số uy tín: Blox Fruits • Gamepasses • Acc VIP
      </text>
      <text x="0" y="190" font-family="system-ui, -apple-system, sans-serif" font-weight="600" font-size="18" fill="#94a3b8">
        Dịch vụ Cày thuê bảo mật • Đối soát tự động VietQR Napas 24/7
      </text>
    </g>

    <!-- 3 Feature Trust Pills (Left Bottom) -->
    <g transform="translate(64, 430)">
      <!-- Pill 1 -->
      <g transform="translate(0, 0)">
        <rect x="0" y="0" width="180" height="54" rx="12" fill="rgba(15, 23, 42, 0.75)" stroke="rgba(56, 189, 248, 0.3)" stroke-width="1"/>
        <text x="20" y="24" font-family="system-ui, -apple-system, sans-serif" font-weight="800" font-size="14" fill="#38bdf8">TỰ ĐỘNG 24/7</text>
        <text x="20" y="42" font-family="system-ui, -apple-system, sans-serif" font-weight="500" font-size="12" fill="#94a3b8">Kích hoạt tức thì</text>
      </g>

      <!-- Pill 2 -->
      <g transform="translate(196, 0)">
        <rect x="0" y="0" width="180" height="54" rx="12" fill="rgba(15, 23, 42, 0.75)" stroke="rgba(139, 92, 246, 0.3)" stroke-width="1"/>
        <text x="20" y="24" font-family="system-ui, -apple-system, sans-serif" font-weight="800" font-size="14" fill="#a855f7">BẢO HÀNH UY TÍN</text>
        <text x="20" y="42" font-family="system-ui, -apple-system, sans-serif" font-weight="500" font-size="12" fill="#94a3b8">Cam kết an toàn 100%</text>
      </g>

      <!-- Pill 3 -->
      <g transform="translate(392, 0)">
        <rect x="0" y="0" width="180" height="54" rx="12" fill="rgba(15, 23, 42, 0.75)" stroke="rgba(245, 158, 11, 0.3)" stroke-width="1"/>
        <text x="20" y="24" font-family="system-ui, -apple-system, sans-serif" font-weight="800" font-size="14" fill="#fbbf24">HỖ TRỢ TẬN TÂM</text>
        <text x="20" y="42" font-family="system-ui, -apple-system, sans-serif" font-weight="500" font-size="12" fill="#94a3b8">Kỹ thuật viên 24/7</text>
      </g>
    </g>

    <!-- Bottom Notice Bar -->
    <g transform="translate(64, 530)">
      <rect x="0" y="0" width="572" height="42" rx="8" fill="rgba(6, 182, 212, 0.08)" stroke="rgba(6, 182, 212, 0.2)" stroke-width="1"/>
      <text x="20" y="26" font-family="system-ui, -apple-system, sans-serif" font-weight="700" font-size="13" fill="#67e8f9">
        ✦ Quét mã VietQR SePay xác nhận tự động chỉ trong 3 - 5 giây
      </text>
    </g>

    <!-- Visual Glow Ring behind Mascot -->
    <circle cx="940" cy="340" r="230" fill="none" stroke="rgba(56, 189, 248, 0.25)" stroke-width="3" stroke-dasharray="8 6"/>
    <circle cx="940" cy="340" r="190" fill="none" stroke="rgba(139, 92, 246, 0.35)" stroke-width="2"/>
    <circle cx="940" cy="340" r="160" fill="rgba(139, 92, 246, 0.12)" filter="url(#glowCyan)"/>
  </svg>
  `;

  // Read existing brand and mascot assets
  const mascotPath = path.resolve("public/assets/images/mascot/mascot-3d-happy.png");
  const darkBladePath = path.resolve("public/assets/images/products/prod-dark-blade.png");
  const kitsunePath = path.resolve("public/assets/images/products/prod-kitsune.png");

  const composites = [
    { input: Buffer.from(svgOverlay), top: 0, left: 0 }
  ];

  if (fs.existsSync(mascotPath)) {
    const mascotBuffer = await sharp(mascotPath)
      .resize({ height: 420 })
      .toBuffer();
    composites.push({
      input: mascotBuffer,
      top: 130,
      left: 770
    });
  }

  if (fs.existsSync(darkBladePath)) {
    const itemBuffer = await sharp(darkBladePath)
      .resize({ width: 180, height: 180 })
      .toBuffer();
    composites.push({
      input: itemBuffer,
      top: 100,
      left: 670
    });
  }

  if (fs.existsSync(kitsunePath)) {
    const item2Buffer = await sharp(kitsunePath)
      .resize({ width: 170, height: 170 })
      .toBuffer();
    composites.push({
      input: item2Buffer,
      top: 380,
      left: 690
    });
  }

  const baseImage = sharp({
    create: {
      width,
      height,
      channels: 4,
      background: { r: 7, g: 11, b: 22, alpha: 1 }
    }
  });

  const finalImage = baseImage.composite(composites);

  const outDir = path.resolve("public/assets/images/banners");
  if (!fs.existsSync(outDir)) {
    fs.mkdirSync(outDir, { recursive: true });
  }

  const outPng = path.join(outDir, "announcement-welcome.png");
  const outWebp = path.join(outDir, "announcement-welcome.webp");

  await finalImage.clone().png({ quality: 90 }).toFile(outPng);
  await finalImage.clone().webp({ quality: 85 }).toFile(outWebp);

  console.log("Successfully created banner raster assets:");
  console.log("PNG:", outPng, fs.statSync(outPng).size, "bytes");
  console.log("WEBP:", outWebp, fs.statSync(outWebp).size, "bytes");
}

generateAnnouncementBanner().catch((err) => {
  console.error(err);
  process.exit(1);
});
