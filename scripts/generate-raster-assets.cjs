/**
 * scripts/generate-raster-assets.js
 * Generates high-resolution raster artwork (WebP + PNG) for ZevX Store
 * Covers: Hero layered elements, 3D Mascot suite, Categories, and dedicated Product suite.
 */

const fs = require('fs');
const path = require('path');
const sharp = require('sharp');

const BASE_DIR = path.resolve(__dirname, '..', 'public', 'assets', 'images');

async function rasterize(svgString, outBaseName, targetDir, width, height) {
  const svgBuf = Buffer.from(svgString);
  const webpPath = path.join(targetDir, `${outBaseName}.webp`);
  const pngPath = path.join(targetDir, `${outBaseName}.png`);

  await sharp(svgBuf, { density: 150 })
    .resize(width, height)
    .webp({ quality: 90, effort: 6 })
    .toFile(webpPath);

  await sharp(svgBuf, { density: 150 })
    .resize(width, height)
    .png({ compressionLevel: 8 })
    .toFile(pngPath);

  console.log(`✓ Rendered ${outBaseName} (${width}x${height}) -> WebP & PNG`);
}

// --------------------------------------------------------------------------
// 1. HERO FOREGROUND (3D Cyber Fox Guardian Mascot / Hero Character)
// --------------------------------------------------------------------------
function getHeroForegroundSvg() {
  return `<svg width="700" height="700" viewBox="0 0 700 700" fill="none" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <linearGradient id="bodyGrad" x1="200" y1="150" x2="500" y2="600" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#ff7b39"/>
        <stop offset="45%" stop-color="#ea580c"/>
        <stop offset="100%" stop-color="#9a3412"/>
      </linearGradient>
      <linearGradient id="whiteFur" x1="300" y1="250" x2="400" y2="550" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#ffffff"/>
        <stop offset="100%" stop-color="#f1f5f9"/>
      </linearGradient>
      <linearGradient id="cyberJacket" x1="220" y1="360" x2="480" y2="620" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#1e1b4b"/>
        <stop offset="50%" stop-color="#0f172a"/>
        <stop offset="100%" stop-color="#020617"/>
      </linearGradient>
      <linearGradient id="violetNeon" x1="200" y1="200" x2="500" y2="500" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#a855f7"/>
        <stop offset="50%" stop-color="#7c3aed"/>
        <stop offset="100%" stop-color="#4f46e5"/>
      </linearGradient>
      <linearGradient id="cyanNeon" x1="250" y1="300" x2="450" y2="500" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#38bdf8"/>
        <stop offset="100%" stop-color="#0284c7"/>
      </linearGradient>
      <linearGradient id="goldGlow" x1="300" y1="200" x2="400" y2="400" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#fef08a"/>
        <stop offset="50%" stop-color="#eab308"/>
        <stop offset="100%" stop-color="#ca8a04"/>
      </linearGradient>
      <radialGradient id="rimLight" cx="350" cy="300" r="300" gradientUnits="userSpaceOnUse">
        <stop offset="70%" stop-color="#a855f7" stop-opacity="0"/>
        <stop offset="95%" stop-color="#a855f7" stop-opacity="0.6"/>
        <stop offset="100%" stop-color="#c084fc" stop-opacity="0.9"/>
      </radialGradient>
      <filter id="softGlow" x="-20%" y="-20%" width="140%" height="140%">
        <feGaussianBlur stdDeviation="12" result="blur"/>
        <feComposite in="SourceGraphic" in2="blur" operator="over"/>
      </filter>
      <filter id="dropShadow" x="-20%" y="-20%" width="140%" height="140%">
        <feDropShadow dx="0" dy="24" stdDeviation="20" flood-color="#020617" flood-opacity="0.65"/>
      </filter>
    </defs>

    <g filter="url(#dropShadow)">
      <!-- Ambient aura glow behind character -->
      <circle cx="350" cy="360" r="230" fill="url(#violetNeon)" opacity="0.25" filter="url(#softGlow)"/>

      <!-- Tail with 3D layers -->
      <path d="M460 480 C560 440 640 330 610 240 C585 170 510 220 480 270 C465 295 450 350 460 480 Z" fill="url(#bodyGrad)"/>
      <path d="M530 245 C565 210 610 240 610 240 C585 170 510 220 480 270 C500 255 520 245 530 245 Z" fill="url(#whiteFur)"/>

      <!-- Torso / Cyber Jacket -->
      <path d="M250 400 C250 370 300 350 350 350 C400 350 450 370 450 400 L470 580 C470 610 420 630 350 630 C280 630 230 610 230 580 Z" fill="url(#cyberJacket)"/>
      <!-- Cyber Jacket neon trims -->
      <path d="M290 390 L350 490 L410 390" stroke="url(#violetNeon)" stroke-width="8" stroke-linecap="round" stroke-linejoin="round" filter="url(#softGlow)"/>
      <line x1="350" y1="490" x2="350" y2="620" stroke="url(#cyanNeon)" stroke-width="6" stroke-linecap="round"/>
      <circle cx="350" cy="490" r="14" fill="#020617" stroke="url(#cyanNeon)" stroke-width="4"/>
      <circle cx="350" cy="490" r="6" fill="#38bdf8"/>

      <!-- Arms and pose -->
      <!-- Left arm (pointing forward welcoming) -->
      <path d="M245 410 C180 430 140 460 110 510 C95 535 120 560 145 545 C175 525 210 490 255 465 Z" fill="url(#bodyGrad)"/>
      <ellipse cx="115" cy="525" rx="22" ry="18" fill="url(#whiteFur)" transform="rotate(-20 115 525)"/>
      <!-- Right arm (holding holographic card/gem) -->
      <path d="M455 410 C510 435 550 470 560 520 C565 545 535 560 515 540 C490 515 465 480 445 465 Z" fill="url(#bodyGrad)"/>
      <ellipse cx="545" cy="530" rx="22" ry="18" fill="url(#whiteFur)" transform="rotate(20 545 530)"/>

      <!-- Floating Holographic Gem in right hand -->
      <polygon points="545,470 570,495 545,520 520,495" fill="url(#cyanNeon)" filter="url(#softGlow)"/>
      <polygon points="545,475 565,495 545,515 525,495" fill="#e0f2fe" opacity="0.8"/>

      <!-- Head & Ears -->
      <!-- Left Ear -->
      <polygon points="260,260 210,130 310,200" fill="url(#bodyGrad)"/>
      <polygon points="255,240 230,160 290,205" fill="#fbcfe8"/>
      <polygon points="210,130 225,170 240,150" fill="url(#violetNeon)"/>
      <!-- Right Ear -->
      <polygon points="440,260 490,130 390,200" fill="url(#bodyGrad)"/>
      <polygon points="445,240 470,160 410,205" fill="#fbcfe8"/>
      <polygon points="490,130 475,170 460,150" fill="url(#violetNeon)"/>

      <!-- Head Base -->
      <ellipse cx="350" cy="275" rx="115" ry="100" fill="url(#bodyGrad)"/>
      <!-- Cheeks / White fur muzzle -->
      <path d="M260 290 C260 350 310 365 350 365 C390 365 440 350 440 290 C410 325 380 330 350 330 C320 330 290 325 260 290 Z" fill="url(#whiteFur)"/>

      <!-- 3D Eyes -->
      <!-- Left eye -->
      <ellipse cx="305" cy="265" rx="20" ry="26" fill="#0f172a"/>
      <ellipse cx="305" cy="265" rx="17" ry="23" fill="url(#violetNeon)"/>
      <circle cx="310" cy="255" r="7" fill="#ffffff"/>
      <circle cx="300" cy="272" r="3" fill="#ffffff"/>
      <!-- Right eye -->
      <ellipse cx="395" cy="265" rx="20" ry="26" fill="#0f172a"/>
      <ellipse cx="395" cy="265" rx="17" ry="23" fill="url(#violetNeon)"/>
      <circle cx="390" cy="255" r="7" fill="#ffffff"/>
      <circle cx="400" cy="272" r="3" fill="#ffffff"/>

      <!-- Nose and Smile -->
      <path d="M342 305 Q350 300 358 305 Q350 315 342 305 Z" fill="#0f172a"/>
      <path d="M338 318 Q350 328 362 318" stroke="#0f172a" stroke-width="4" stroke-linecap="round" fill="none"/>

      <!-- Cyber Gaming Headset -->
      <path d="M225 260 C220 180 270 140 350 140 C430 140 480 180 475 260" stroke="#1e293b" stroke-width="22" stroke-linecap="round" fill="none"/>
      <path d="M235 250 C230 185 275 150 350 150 C425 150 470 185 465 250" stroke="url(#violetNeon)" stroke-width="8" stroke-linecap="round" fill="none" filter="url(#softGlow)"/>
      <!-- Earcups -->
      <rect x="210" y="235" width="35" height="60" rx="15" fill="#0f172a" stroke="url(#cyanNeon)" stroke-width="5" filter="url(#softGlow)"/>
      <circle cx="227" cy="265" r="10" fill="url(#violetNeon)"/>
      <rect x="455" y="235" width="35" height="60" rx="15" fill="#0f172a" stroke="url(#cyanNeon)" stroke-width="5" filter="url(#softGlow)"/>
      <circle cx="473" cy="265" r="10" fill="url(#violetNeon)"/>

      <!-- Mic Boom -->
      <path d="M225 285 Q220 340 280 345" stroke="#334155" stroke-width="6" fill="none" stroke-linecap="round"/>
      <circle cx="282" cy="345" r="7" fill="#38bdf8" filter="url(#softGlow)"/>

      <!-- Specular Highlights / 3D Rim Lighting overlay -->
      <path d="M260 170 C310 145 390 145 440 170" stroke="#ffffff" stroke-width="3" stroke-linecap="round" opacity="0.6" fill="none"/>
    </g>
  </svg>`;
}

// --------------------------------------------------------------------------
// 2. HERO FLOATING ELEMENTS (Transparent PNG)
// --------------------------------------------------------------------------
function getHeroFloating1Svg() {
  // 3D Glowing Gamepass Hex Crystal Token
  return `<svg width="240" height="240" viewBox="0 0 240 240" fill="none" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <linearGradient id="goldHex" x1="40" y1="40" x2="200" y2="200" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#fef08a"/>
        <stop offset="30%" stop-color="#f59e0b"/>
        <stop offset="70%" stop-color="#b45309"/>
        <stop offset="100%" stop-color="#78350f"/>
      </linearGradient>
      <linearGradient id="crystalViolet" x1="60" y1="60" x2="180" y2="180" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#e9d5ff"/>
        <stop offset="50%" stop-color="#a855f7"/>
        <stop offset="100%" stop-color="#6b21a8"/>
      </linearGradient>
      <filter id="f1Glow" x="-30%" y="-30%" width="160%" height="160%">
        <feGaussianBlur stdDeviation="8" result="blur"/>
        <feComposite in="SourceGraphic" in2="blur" operator="over"/>
      </filter>
    </defs>
    <!-- Aura -->
    <polygon points="120,20 206,70 206,170 120,220 34,170 34,70" fill="url(#goldHex)" opacity="0.4" filter="url(#f1Glow)"/>
    <!-- Outer Hex -->
    <polygon points="120,30 197,75 197,165 120,210 43,165 43,75" fill="#1e1b4b" stroke="url(#goldHex)" stroke-width="8"/>
    <!-- Inner Crystal Core -->
    <polygon points="120,50 180,85 180,155 120,190 60,155 60,85" fill="url(#crystalViolet)"/>
    <!-- Gem Facets -->
    <polygon points="120,50 180,85 120,120" fill="#ffffff" opacity="0.35"/>
    <polygon points="60,85 120,50 120,120" fill="#ffffff" opacity="0.15"/>
    <polygon points="60,155 60,85 120,120" fill="#000000" opacity="0.2"/>
    <polygon points="180,155 180,85 120,120" fill="#000000" opacity="0.1"/>
    <!-- Star Shimmer -->
    <polygon points="120,95 125,115 145,120 125,125 120,145 115,125 95,120 115,115" fill="#ffffff" filter="url(#f1Glow)"/>
  </svg>`;
}

function getHeroFloating2Svg() {
  // 3D Glowing Cyber Katana Crest / Shield
  return `<svg width="240" height="240" viewBox="0 0 240 240" fill="none" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <linearGradient id="greenBlade" x1="40" y1="40" x2="200" y2="200" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#86efac"/>
        <stop offset="40%" stop-color="#22c55e"/>
        <stop offset="80%" stop-color="#15803d"/>
        <stop offset="100%" stop-color="#052e16"/>
      </linearGradient>
      <linearGradient id="cyberShield" x1="50" y1="30" x2="190" y2="210" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#38bdf8"/>
        <stop offset="50%" stop-color="#0284c7"/>
        <stop offset="100%" stop-color="#082f49"/>
      </linearGradient>
      <filter id="f2Glow" x="-30%" y="-30%" width="160%" height="160%">
        <feGaussianBlur stdDeviation="8" result="blur"/>
        <feComposite in="SourceGraphic" in2="blur" operator="over"/>
      </filter>
    </defs>
    <!-- Background glow -->
    <circle cx="120" cy="120" r="85" fill="url(#greenBlade)" opacity="0.3" filter="url(#f2Glow)"/>
    <!-- Cyber Shield -->
    <path d="M120 30 L195 65 C195 140 155 190 120 215 C85 190 45 140 45 65 Z" fill="#090d16" stroke="url(#cyberShield)" stroke-width="6"/>
    <path d="M120 45 L180 75 C180 135 145 175 120 195 C95 175 60 135 60 75 Z" fill="#0f172a" opacity="0.8"/>
    <!-- Diagonal Energy Katana -->
    <path d="M60 180 L180 60" stroke="url(#greenBlade)" stroke-width="12" stroke-linecap="round" filter="url(#f2Glow)"/>
    <path d="M60 180 L180 60" stroke="#ffffff" stroke-width="4" stroke-linecap="round"/>
    <!-- Guard -->
    <circle cx="150" cy="90" r="14" fill="#f59e0b" stroke="#78350f" stroke-width="3"/>
  </svg>`;
}

// --------------------------------------------------------------------------
// 3. 3D MASCOT SUITE (Idle, Happy, Security)
// --------------------------------------------------------------------------
function getMascot3dIdleSvg() {
  return `<svg width="400" height="400" viewBox="0 0 400 400" fill="none" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <linearGradient id="mFoxBody" x1="120" y1="80" x2="280" y2="340" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#fb923c"/>
        <stop offset="50%" stop-color="#ea580c"/>
        <stop offset="100%" stop-color="#9a3412"/>
      </linearGradient>
      <linearGradient id="mViolet" x1="100" y1="100" x2="300" y2="300" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#c084fc"/>
        <stop offset="100%" stop-color="#7c3aed"/>
      </linearGradient>
      <filter id="mGlow" x="-20%" y="-20%" width="140%" height="140%">
        <feGaussianBlur stdDeviation="8" result="blur"/>
        <feComposite in="SourceGraphic" in2="blur" operator="over"/>
      </filter>
    </defs>
    <!-- Tail -->
    <path d="M260 280 C320 250 370 190 350 140 C335 100 290 130 270 160 C260 175 250 210 260 280 Z" fill="url(#mFoxBody)"/>
    <path d="M305 145 C325 125 350 140 350 140 C335 100 290 130 270 160 C285 150 295 145 305 145 Z" fill="#ffffff"/>
    <!-- Body -->
    <ellipse cx="200" cy="270" rx="65" ry="75" fill="#0f172a"/>
    <path d="M165 240 Q200 300 235 240 L235 320 Q200 340 165 320 Z" fill="url(#mViolet)"/>
    <!-- Head -->
    <!-- Ears -->
    <polygon points="150,150 120,70 180,110" fill="url(#mFoxBody)"/>
    <polygon points="145,135 130,90 165,115" fill="#fbcfe8"/>
    <polygon points="250,150 280,70 220,110" fill="url(#mFoxBody)"/>
    <polygon points="255,135 270,90 235,115" fill="#fbcfe8"/>
    <!-- Head base -->
    <ellipse cx="200" cy="165" rx="70" ry="60" fill="url(#mFoxBody)"/>
    <path d="M145 175 C145 210 175 220 200 220 C225 220 255 210 255 175 C235 195 215 200 200 200 C185 200 165 195 145 175 Z" fill="#ffffff"/>
    <!-- Eyes -->
    <ellipse cx="175" cy="160" rx="12" ry="16" fill="#0f172a"/>
    <ellipse cx="175" cy="160" rx="10" ry="14" fill="url(#mViolet)"/>
    <circle cx="178" cy="154" r="4" fill="#ffffff"/>
    <ellipse cx="225" cy="160" rx="12" ry="16" fill="#0f172a"/>
    <ellipse cx="225" cy="160" rx="10" ry="14" fill="url(#mViolet)"/>
    <circle cx="222" cy="154" r="4" fill="#ffffff"/>
    <!-- Smile & Nose -->
    <polygon points="195,185 205,185 200,192" fill="#0f172a"/>
    <path d="M192 195 Q200 202 208 195" stroke="#0f172a" stroke-width="3" stroke-linecap="round" fill="none"/>
    <!-- Headset -->
    <path d="M130 160 C125 110 155 85 200 85 C245 85 275 110 270 160" stroke="#1e293b" stroke-width="14" stroke-linecap="round" fill="none"/>
    <path d="M135 155 C130 115 160 90 200 90 C240 90 270 115 265 155" stroke="url(#mViolet)" stroke-width="5" stroke-linecap="round" fill="none" filter="url(#mGlow)"/>
    <rect x="120" y="145" width="22" height="38" rx="10" fill="#0f172a" stroke="#38bdf8" stroke-width="3"/>
    <rect x="258" y="145" width="22" height="38" rx="10" fill="#0f172a" stroke="#38bdf8" stroke-width="3"/>
  </svg>`;
}

function getMascot3dHappySvg() {
  return `<svg width="400" height="400" viewBox="0 0 400 400" fill="none" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <linearGradient id="hFoxBody" x1="120" y1="80" x2="280" y2="340" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#fb923c"/>
        <stop offset="50%" stop-color="#ea580c"/>
        <stop offset="100%" stop-color="#9a3412"/>
      </linearGradient>
      <linearGradient id="hGold" x1="100" y1="100" x2="300" y2="300" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#fef08a"/>
        <stop offset="50%" stop-color="#eab308"/>
        <stop offset="100%" stop-color="#a16207"/>
      </linearGradient>
      <filter id="hGlow" x="-20%" y="-20%" width="140%" height="140%">
        <feGaussianBlur stdDeviation="8" result="blur"/>
        <feComposite in="SourceGraphic" in2="blur" operator="over"/>
      </filter>
    </defs>
    <!-- Sparkling celebration stars -->
    <polygon points="100,80 105,95 120,100 105,105 100,120 95,105 80,100 95,95" fill="url(#hGold)" filter="url(#hGlow)"/>
    <polygon points="300,75 304,87 316,91 304,95 300,107 296,95 284,91 296,87" fill="url(#hGold)" filter="url(#hGlow)"/>
    <!-- Tail wagging high -->
    <path d="M260 260 C340 230 380 140 330 110 C290 85 270 140 250 180 Z" fill="url(#hFoxBody)"/>
    <path d="M315 110 C345 110 330 140 330 110 Z" fill="#ffffff"/>
    <!-- Torso -->
    <ellipse cx="200" cy="270" rx="65" ry="75" fill="#0f172a"/>
    <path d="M165 240 Q200 300 235 240 L235 320 Q200 340 165 320 Z" fill="#a855f7"/>
    <!-- Double Thumbs Up Hands -->
    <!-- Left Hand -->
    <ellipse cx="120" cy="220" rx="16" ry="14" fill="#ffffff"/>
    <rect x="115" y="195" width="10" height="20" rx="5" fill="#ffffff"/>
    <!-- Right Hand -->
    <ellipse cx="280" cy="220" rx="16" ry="14" fill="#ffffff"/>
    <rect x="275" y="195" width="10" height="20" rx="5" fill="#ffffff"/>
    <!-- Head -->
    <polygon points="150,140 115,60 180,100" fill="url(#hFoxBody)"/>
    <polygon points="145,125 125,80 165,105" fill="#fbcfe8"/>
    <polygon points="250,140 285,60 220,100" fill="url(#hFoxBody)"/>
    <polygon points="255,125 275,80 235,105" fill="#fbcfe8"/>
    <ellipse cx="200" cy="155" rx="70" ry="60" fill="url(#hFoxBody)"/>
    <path d="M145 165 C145 200 175 210 200 210 C225 210 255 165 255 165 C235 185 215 190 200 190 C185 190 165 185 145 165 Z" fill="#ffffff"/>
    <!-- Joyful squinting closed eyes (^_^) -->
    <path d="M165 155 Q175 140 185 155" stroke="#0f172a" stroke-width="4" stroke-linecap="round" fill="none"/>
    <path d="M215 155 Q225 140 235 155" stroke="#0f172a" stroke-width="4" stroke-linecap="round" fill="none"/>
    <!-- Big joyful smile -->
    <polygon points="196,173 204,173 200,179" fill="#0f172a"/>
    <path d="M188 182 Q200 200 212 182 Z" fill="#ef4444"/>
    <!-- Headset -->
    <path d="M130 150 C125 100 155 75 200 75 C245 75 275 100 270 150" stroke="#1e293b" stroke-width="14" stroke-linecap="round" fill="none"/>
    <rect x="120" y="135" width="22" height="38" rx="10" fill="#0f172a" stroke="#22c55e" stroke-width="3"/>
    <rect x="258" y="135" width="22" height="38" rx="10" fill="#0f172a" stroke="#22c55e" stroke-width="3"/>
  </svg>`;
}

function getMascot3dSecuritySvg() {
  return `<svg width="400" height="400" viewBox="0 0 400 400" fill="none" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <linearGradient id="sFoxBody" x1="120" y1="80" x2="280" y2="340" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#fb923c"/>
        <stop offset="50%" stop-color="#ea580c"/>
        <stop offset="100%" stop-color="#9a3412"/>
      </linearGradient>
      <linearGradient id="sShield" x1="120" y1="180" x2="280" y2="360" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#38bdf8"/>
        <stop offset="50%" stop-color="#0284c7"/>
        <stop offset="100%" stop-color="#0369a1"/>
      </linearGradient>
      <filter id="sGlow" x="-20%" y="-20%" width="140%" height="140%">
        <feGaussianBlur stdDeviation="8" result="blur"/>
        <feComposite in="SourceGraphic" in2="blur" operator="over"/>
      </filter>
    </defs>
    <!-- Head behind shield -->
    <polygon points="150,130 115,50 180,90" fill="url(#sFoxBody)"/>
    <polygon points="250,130 285,50 220,90" fill="url(#sFoxBody)"/>
    <ellipse cx="200" cy="145" rx="70" ry="60" fill="url(#sFoxBody)"/>
    <!-- Headset -->
    <path d="M130 140 C125 90 155 65 200 65 C245 65 275 90 270 140" stroke="#1e293b" stroke-width="14" stroke-linecap="round" fill="none"/>
    <rect x="120" y="125" width="22" height="38" rx="10" fill="#0f172a" stroke="#38bdf8" stroke-width="3"/>
    <rect x="258" y="125" width="22" height="38" rx="10" fill="#0f172a" stroke="#38bdf8" stroke-width="3"/>
    <!-- Confident Eyes -->
    <ellipse cx="175" cy="140" rx="12" ry="15" fill="#0f172a"/>
    <ellipse cx="175" cy="140" rx="10" ry="13" fill="#38bdf8"/>
    <circle cx="178" cy="135" r="4" fill="#ffffff"/>
    <ellipse cx="225" cy="140" rx="12" ry="15" fill="#0f172a"/>
    <ellipse cx="225" cy="140" rx="10" ry="13" fill="#38bdf8"/>
    <circle cx="222" cy="135" r="4" fill="#ffffff"/>
    <polygon points="196,160 204,160 200,166" fill="#0f172a"/>
    <!-- Big Glowing Holographic Security Shield in Foreground -->
    <g filter="url(#sGlow)">
      <path d="M200 180 L280 215 C280 300 240 355 200 380 C160 355 120 300 120 215 Z" fill="#030712" stroke="url(#sShield)" stroke-width="8"/>
      <path d="M200 195 L265 225 C265 290 230 340 200 360 C170 340 135 290 135 225 Z" fill="#0c4a6e" opacity="0.6"/>
      <!-- Glowing Lock Symbol -->
      <rect x="180" y="270" width="40" height="32" rx="6" fill="#facc15"/>
      <path d="M188 270 V252 C188 245 193 240 200 240 C207 240 212 245 212 252 V270" stroke="#facc15" stroke-width="6" fill="none" stroke-linecap="round"/>
      <circle cx="200" cy="284" r="4" fill="#0f172a"/>
      <line x1="200" y1="288" x2="200" y2="294" stroke="#0f172a" stroke-width="3" stroke-linecap="round"/>
    </g>
  </svg>`;
}

// --------------------------------------------------------------------------
// 4. CATEGORIES SUITE (Roblox Items, Gamepasses, Accounts, Services)
// --------------------------------------------------------------------------
function getCatRobloxItemsSvg() {
  return `<svg width="400" height="400" viewBox="0 0 400 400" fill="none" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <radialGradient id="bgGlow" cx="200" cy="200" r="180" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#2e1065" stop-opacity="0.8"/>
        <stop offset="60%" stop-color="#0f0728" stop-opacity="0.9"/>
        <stop offset="100%" stop-color="#030014" stop-opacity="1"/>
      </radialGradient>
      <linearGradient id="bladeGreen" x1="100" y1="300" x2="300" y2="100" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#86efac"/>
        <stop offset="50%" stop-color="#22c55e"/>
        <stop offset="100%" stop-color="#15803d"/>
      </linearGradient>
      <linearGradient id="bladePurple" x1="300" y1="300" x2="100" y2="100" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#f472b6"/>
        <stop offset="50%" stop-color="#c084fc"/>
        <stop offset="100%" stop-color="#7c3aed"/>
      </linearGradient>
      <filter id="swordGlow" x="-30%" y="-30%" width="160%" height="160%">
        <feGaussianBlur stdDeviation="10" result="blur"/>
        <feComposite in="SourceGraphic" in2="blur" operator="over"/>
      </filter>
    </defs>
    <!-- Background Frame -->
    <rect width="400" height="400" rx="32" fill="url(#bgGlow)"/>
    <rect x="12" y="12" width="376" height="376" rx="24" stroke="#7c3aed" stroke-width="2" stroke-opacity="0.3"/>
    
    <!-- Energy Particles -->
    <circle cx="150" cy="120" r="4" fill="#86efac" filter="url(#swordGlow)"/>
    <circle cx="260" cy="100" r="5" fill="#f472b6" filter="url(#swordGlow)"/>
    <circle cx="120" cy="260" r="3" fill="#38bdf8"/>
    <circle cx="280" cy="280" r="4" fill="#fde047"/>

    <!-- Crossed Katana 1 (Green Energy / Yoru) -->
    <g filter="url(#swordGlow)">
      <line x1="80" y1="320" x2="320" y2="80" stroke="url(#bladeGreen)" stroke-width="14" stroke-linecap="round"/>
      <line x1="80" y1="320" x2="320" y2="80" stroke="#ffffff" stroke-width="4" stroke-linecap="round"/>
      <!-- Crossguard -->
      <line x1="110" y1="270" x2="150" y2="310" stroke="#f59e0b" stroke-width="10" stroke-linecap="round"/>
      <circle cx="130" cy="290" r="8" fill="#eab308"/>
    </g>

    <!-- Crossed Katana 2 (Purple Ethereal Blade) -->
    <g filter="url(#swordGlow)">
      <line x1="320" y1="320" x2="80" y2="80" stroke="url(#bladePurple)" stroke-width="14" stroke-linecap="round"/>
      <line x1="320" y1="320" x2="80" y2="80" stroke="#ffffff" stroke-width="4" stroke-linecap="round"/>
      <!-- Crossguard -->
      <line x1="290" y1="270" x2="250" y2="310" stroke="#06b6d4" stroke-width="10" stroke-linecap="round"/>
      <circle cx="270" cy="290" r="8" fill="#38bdf8"/>
    </g>

    <!-- Central Clash Spark -->
    <circle cx="200" cy="200" r="16" fill="#ffffff" filter="url(#swordGlow)"/>
  </svg>`;
}

function getCatGamepassesSvg() {
  return `<svg width="400" height="400" viewBox="0 0 400 400" fill="none" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <radialGradient id="bgPassGlow" cx="200" cy="200" r="180" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#451a03" stop-opacity="0.8"/>
        <stop offset="60%" stop-color="#1c1917" stop-opacity="0.9"/>
        <stop offset="100%" stop-color="#090503" stop-opacity="1"/>
      </radialGradient>
      <linearGradient id="goldPass" x1="100" y1="80" x2="300" y2="320" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#fef08a"/>
        <stop offset="40%" stop-color="#eab308"/>
        <stop offset="80%" stop-color="#b45309"/>
        <stop offset="100%" stop-color="#78350f"/>
      </linearGradient>
      <filter id="hexGlow" x="-30%" y="-30%" width="160%" height="160%">
        <feGaussianBlur stdDeviation="12" result="blur"/>
        <feComposite in="SourceGraphic" in2="blur" operator="over"/>
      </filter>
    </defs>
    <rect width="400" height="400" rx="32" fill="url(#bgPassGlow)"/>
    <rect x="12" y="12" width="376" height="376" rx="24" stroke="#f59e0b" stroke-width="2" stroke-opacity="0.3"/>
    
    <!-- Aura rings -->
    <circle cx="200" cy="200" r="140" stroke="#f59e0b" stroke-width="2" stroke-dasharray="8 8" opacity="0.3"/>
    
    <!-- Floating Hex Shards -->
    <polygon points="100,100 120,110 120,130 100,140 80,130 80,110" fill="url(#goldPass)" opacity="0.6"/>
    <polygon points="300,280 320,290 320,310 300,320 280,310 280,290" fill="url(#goldPass)" opacity="0.6"/>

    <!-- Main 3D Golden Hexagon Gamepass Token -->
    <g filter="url(#hexGlow)">
      <polygon points="200,60 310,125 310,255 200,320 90,255 90,125" fill="#1c1917" stroke="url(#goldPass)" stroke-width="12"/>
      <!-- Inner Facet -->
      <polygon points="200,85 285,135 285,245 200,295 115,245 115,135" fill="url(#goldPass)" opacity="0.85"/>
      <!-- 3D Shading Lines -->
      <polygon points="200,85 285,135 200,190" fill="#ffffff" opacity="0.35"/>
      <polygon points="115,135 200,85 200,190" fill="#ffffff" opacity="0.15"/>
      <polygon points="115,245 115,135 200,190" fill="#000000" opacity="0.25"/>
      <polygon points="285,245 285,135 200,190" fill="#000000" opacity="0.15"/>
      <!-- Center Emblem: Robux "R" / Hex Core -->
      <circle cx="200" cy="190" r="36" fill="#090503" stroke="#fef08a" stroke-width="5"/>
      <polygon points="200,165 218,178 218,202 200,215 182,202 182,178" fill="#fef08a"/>
    </g>
  </svg>`;
}

function getCatAccountsSvg() {
  return `<svg width="400" height="400" viewBox="0 0 400 400" fill="none" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <radialGradient id="bgAccGlow" cx="200" cy="200" r="180" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#1e1b4b" stop-opacity="0.8"/>
        <stop offset="60%" stop-color="#0f172a" stop-opacity="0.9"/>
        <stop offset="100%" stop-color="#020617" stop-opacity="1"/>
      </radialGradient>
      <linearGradient id="cyberHelm" x1="120" y1="80" x2="280" y2="320" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#64748b"/>
        <stop offset="50%" stop-color="#334155"/>
        <stop offset="100%" stop-color="#0f172a"/>
      </linearGradient>
      <linearGradient id="visorNeon" x1="140" y1="180" x2="260" y2="180" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#c084fc"/>
        <stop offset="50%" stop-color="#a855f7"/>
        <stop offset="100%" stop-color="#38bdf8"/>
      </linearGradient>
      <filter id="accGlow" x="-30%" y="-30%" width="160%" height="160%">
        <feGaussianBlur stdDeviation="12" result="blur"/>
        <feComposite in="SourceGraphic" in2="blur" operator="over"/>
      </filter>
    </defs>
    <rect width="400" height="400" rx="32" fill="url(#bgAccGlow)"/>
    <rect x="12" y="12" width="376" height="376" rx="24" stroke="#a855f7" stroke-width="2" stroke-opacity="0.3"/>
    
    <!-- Pro Verified Crest Shield -->
    <path d="M200 40 L300 85 C300 200 250 280 200 320 C150 280 100 200 100 85 Z" fill="#090d16" stroke="url(#cyberHelm)" stroke-width="6"/>

    <!-- Cyber Warrior Helmet -->
    <g filter="url(#accGlow)">
      <path d="M150 140 C150 95 170 70 200 70 C230 70 250 95 250 140 L260 210 C260 250 230 270 200 270 C170 270 140 250 140 210 Z" fill="url(#cyberHelm)" stroke="#38bdf8" stroke-width="3"/>
      <!-- Glowing Visor -->
      <path d="M150 170 C170 165 230 165 250 170 L245 195 C230 200 170 200 155 195 Z" fill="url(#visorNeon)"/>
      <line x1="165" y1="182" x2="235" y2="182" stroke="#ffffff" stroke-width="3" stroke-linecap="round"/>
      <!-- Prestige Level 2550 Star -->
      <polygon points="200,100 206,115 222,115 210,125 214,140 200,130 186,140 190,125 178,115 194,115" fill="#facc15"/>
    </g>

    <!-- Master Rank Wings -->
    <path d="M90 190 L60 230 L110 220" stroke="#a855f7" stroke-width="5" stroke-linecap="round"/>
    <path d="M310 190 L340 230 L290 220" stroke="#a855f7" stroke-width="5" stroke-linecap="round"/>
  </svg>`;
}

function getCatServicesSvg() {
  return `<svg width="400" height="400" viewBox="0 0 400 400" fill="none" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <radialGradient id="bgSrvGlow" cx="200" cy="200" r="180" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#022c22" stop-opacity="0.8"/>
        <stop offset="60%" stop-color="#061c14" stop-opacity="0.9"/>
        <stop offset="100%" stop-color="#020d09" stop-opacity="1"/>
      </radialGradient>
      <linearGradient id="lightningGold" x1="150" y1="60" x2="250" y2="340" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#fef08a"/>
        <stop offset="50%" stop-color="#facc15"/>
        <stop offset="100%" stop-color="#ca8a04"/>
      </linearGradient>
      <linearGradient id="emeraldWing" x1="80" y1="150" x2="320" y2="250" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#34d399"/>
        <stop offset="50%" stop-color="#059669"/>
        <stop offset="100%" stop-color="#064e3b"/>
      </linearGradient>
      <filter id="srvGlow" x="-30%" y="-30%" width="160%" height="160%">
        <feGaussianBlur stdDeviation="12" result="blur"/>
        <feComposite in="SourceGraphic" in2="blur" operator="over"/>
      </filter>
    </defs>
    <rect width="400" height="400" rx="32" fill="url(#bgSrvGlow)"/>
    <rect x="12" y="12" width="376" height="376" rx="24" stroke="#10b981" stroke-width="2" stroke-opacity="0.3"/>

    <!-- Ascending Power Wings -->
    <path d="M200 240 C140 160 70 170 50 200 C80 230 140 245 200 255 Z" fill="url(#emeraldWing)" opacity="0.8"/>
    <path d="M200 240 C260 160 330 170 350 200 C320 230 260 245 200 255 Z" fill="url(#emeraldWing)" opacity="0.8"/>

    <!-- Central Power Lightning Bolt -->
    <g filter="url(#srvGlow)">
      <polygon points="220,60 130,200 195,200 170,340 270,180 205,180" fill="url(#lightningGold)"/>
      <polygon points="215,80 145,195 195,195 178,310 255,185 205,185" fill="#ffffff" opacity="0.6"/>
    </g>

    <!-- Speed Up Chevron Rings -->
    <path d="M170 300 L200 280 L230 300" stroke="#34d399" stroke-width="5" stroke-linecap="round" fill="none"/>
    <path d="M160 325 L200 305 L240 325" stroke="#34d399" stroke-width="4" stroke-linecap="round" fill="none" opacity="0.6"/>
  </svg>`;
}

// --------------------------------------------------------------------------
// 5. PRODUCT DEDICATED ARTWORK SUITE (600x600 px high fidelity)
// --------------------------------------------------------------------------

// 1. Dark Blade (Yoru V2)
function getProdDarkBladeSvg() {
  return `<svg width="600" height="600" viewBox="0 0 600 600" fill="none" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <radialGradient id="bladePedestal" cx="300" cy="300" r="280" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#062e1e" stop-opacity="0.9"/>
        <stop offset="60%" stop-color="#051710" stop-opacity="0.95"/>
        <stop offset="100%" stop-color="#020906" stop-opacity="1"/>
      </radialGradient>
      <linearGradient id="yoruBlade" x1="120" y1="480" x2="480" y2="120" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#bbf7d0"/>
        <stop offset="30%" stop-color="#4ade80"/>
        <stop offset="70%" stop-color="#16a34a"/>
        <stop offset="100%" stop-color="#14532d"/>
      </linearGradient>
      <linearGradient id="goldHilt" x1="140" y1="440" x2="220" y2="520" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#fef08a"/>
        <stop offset="50%" stop-color="#eab308"/>
        <stop offset="100%" stop-color="#854d0e"/>
      </linearGradient>
      <filter id="yoruGlow" x="-30%" y="-30%" width="160%" height="160%">
        <feGaussianBlur stdDeviation="14" result="blur"/>
        <feComposite in="SourceGraphic" in2="blur" operator="over"/>
      </filter>
    </defs>
    <!-- Background Canvas -->
    <rect width="600" height="600" rx="36" fill="url(#bladePedestal)"/>
    <circle cx="300" cy="300" r="220" stroke="#22c55e" stroke-width="2" stroke-dasharray="12 8" opacity="0.25"/>

    <!-- Ethereal green fog -->
    <ellipse cx="300" cy="300" rx="220" ry="120" fill="#22c55e" opacity="0.15" filter="url(#yoruGlow)"/>

    <!-- Yoru Katana Blade -->
    <g filter="url(#yoruGlow)">
      <!-- Massive Dark Curved Blade -->
      <path d="M180 420 L460 140 C480 120 490 90 480 80 C470 70 440 80 420 100 L140 380 Z" fill="#0f172a" stroke="url(#yoruBlade)" stroke-width="12"/>
      <!-- Glowing Cutting Edge -->
      <path d="M140 380 L420 100 C440 80 470 70 480 80" stroke="#86efac" stroke-width="6" stroke-linecap="round"/>
      <path d="M140 380 L420 100" stroke="#ffffff" stroke-width="2" stroke-linecap="round"/>

      <!-- Ornate Crossguard (Cross shape characteristic of Yoru) -->
      <line x1="120" y1="360" x2="200" y2="440" stroke="url(#goldHilt)" stroke-width="18" stroke-linecap="round"/>
      <circle cx="160" cy="400" r="14" fill="#ef4444" stroke="#7f1d1d" stroke-width="3"/>

      <!-- Hilt / Handle -->
      <line x1="160" y1="400" x2="100" y2="460" stroke="#1e293b" stroke-width="14" stroke-linecap="round"/>
      <line x1="160" y1="400" x2="100" y2="460" stroke="url(#goldHilt)" stroke-width="4" stroke-dasharray="8 6"/>
      <!-- Pommel -->
      <circle cx="95" cy="465" r="10" fill="url(#goldHilt)"/>
    </g>

    <!-- Slash particle sparkles -->
    <circle cx="440" cy="110" r="6" fill="#86efac" filter="url(#yoruGlow)"/>
    <circle cx="360" cy="190" r="4" fill="#ffffff" filter="url(#yoruGlow)"/>
    <circle cx="270" cy="280" r="5" fill="#4ade80" filter="url(#yoruGlow)"/>
  </svg>`;
}

// 2. 2,000 Robux Pack
function getProdRobuxPackSvg() {
  return `<svg width="600" height="600" viewBox="0 0 600 600" fill="none" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <radialGradient id="chestBg" cx="300" cy="300" r="280" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#451a03" stop-opacity="0.9"/>
        <stop offset="60%" stop-color="#1c1917" stop-opacity="0.95"/>
        <stop offset="100%" stop-color="#0a0502" stop-opacity="1"/>
      </radialGradient>
      <linearGradient id="goldCoin" x1="200" y1="150" x2="400" y2="450" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#fef08a"/>
        <stop offset="40%" stop-color="#facc15"/>
        <stop offset="80%" stop-color="#d97706"/>
        <stop offset="100%" stop-color="#78350f"/>
      </linearGradient>
      <linearGradient id="chestWood" x1="150" y1="300" x2="450" y2="500" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#3b1d11"/>
        <stop offset="50%" stop-color="#241108"/>
        <stop offset="100%" stop-color="#0f0703"/>
      </linearGradient>
      <filter id="goldGlow" x="-30%" y="-30%" width="160%" height="160%">
        <feGaussianBlur stdDeviation="16" result="blur"/>
        <feComposite in="SourceGraphic" in2="blur" operator="over"/>
      </filter>
    </defs>
    <rect width="600" height="600" rx="36" fill="url(#chestBg)"/>

    <!-- Radiant Burst of Light -->
    <g filter="url(#goldGlow)">
      <circle cx="300" cy="270" r="160" fill="#facc15" opacity="0.25"/>
    </g>

    <!-- Chest Base -->
    <path d="M150 340 L450 340 L420 500 L180 500 Z" fill="url(#chestWood)" stroke="#d97706" stroke-width="8"/>
    <!-- Metal Bands on Chest -->
    <rect x="180" y="340" width="30" height="160" fill="#d97706" opacity="0.8"/>
    <rect x="390" y="340" width="30" height="160" fill="#d97706" opacity="0.8"/>

    <!-- Opened Chest Lid (tilted back) -->
    <path d="M140 280 L460 280 L440 210 L160 210 Z" fill="url(#chestWood)" stroke="#d97706" stroke-width="8"/>

    <!-- Overflowing 3D Gold Coins & Hex Robux Tokens -->
    <g filter="url(#goldGlow)">
      <!-- Main Center Large Hex Robux Coin -->
      <polygon points="300,210 360,245 360,315 300,350 240,315 240,245" fill="url(#goldCoin)" stroke="#fef08a" stroke-width="6"/>
      <polygon points="300,230 345,255 345,305 300,330 255,305 255,255" fill="#78350f"/>
      <polygon points="300,245 330,262 330,298 300,315 270,298 270,262" fill="#fef08a"/>

      <!-- Surrounding Gold Coins -->
      <ellipse cx="230" cy="290" rx="35" ry="25" fill="url(#goldCoin)" transform="rotate(-25 230 290)"/>
      <ellipse cx="370" cy="290" rx="35" ry="25" fill="url(#goldCoin)" transform="rotate(25 370 290)"/>
      <ellipse cx="270" cy="330" rx="30" ry="20" fill="url(#goldCoin)"/>
      <ellipse cx="330" cy="330" rx="30" ry="20" fill="url(#goldCoin)"/>
      <ellipse cx="200" cy="335" rx="28" ry="18" fill="url(#goldCoin)" transform="rotate(15 200 335)"/>
      <ellipse cx="400" cy="335" rx="28" ry="18" fill="url(#goldCoin)" transform="rotate(-15 400 335)"/>
    </g>

    <!-- Floating Sparkles -->
    <polygon points="300,140 306,155 320,160 306,165 300,180 294,165 280,160 294,155" fill="#ffffff" filter="url(#goldGlow)"/>
    <polygon points="210,180 214,190 225,195 214,200 210,210 206,200 195,195 206,190" fill="#fde047" filter="url(#goldGlow)"/>
    <polygon points="390,170 394,180 405,185 394,190 390,200 386,190 375,185 386,180" fill="#fde047" filter="url(#goldGlow)"/>
  </svg>`;
}

// 3. Blox Fruits Max Account (CDK & Mochi)
function getProdBloxAccountSvg() {
  return `<svg width="600" height="600" viewBox="0 0 600 600" fill="none" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <radialGradient id="accBg" cx="300" cy="300" r="280" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#2e1065" stop-opacity="0.9"/>
        <stop offset="60%" stop-color="#0f172a" stop-opacity="0.95"/>
        <stop offset="100%" stop-color="#020617" stop-opacity="1"/>
      </radialGradient>
      <linearGradient id="cdkKatana1" x1="100" y1="500" x2="300" y2="100" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#f43f5e"/>
        <stop offset="100%" stop-color="#e11d48"/>
      </linearGradient>
      <linearGradient id="cdkKatana2" x1="500" y1="500" x2="300" y2="100" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#a855f7"/>
        <stop offset="100%" stop-color="#7c3aed"/>
      </linearGradient>
      <filter id="cdkGlow" x="-30%" y="-30%" width="160%" height="160%">
        <feGaussianBlur stdDeviation="16" result="blur"/>
        <feComposite in="SourceGraphic" in2="blur" operator="over"/>
      </filter>
    </defs>
    <rect width="600" height="600" rx="36" fill="url(#accBg)"/>

    <!-- Dual CDK Energy Slash background -->
    <path d="M120 480 C200 350 250 250 480 120" stroke="url(#cdkKatana1)" stroke-width="16" stroke-linecap="round" filter="url(#cdkGlow)"/>
    <path d="M480 480 C400 350 350 250 120 120" stroke="url(#cdkKatana2)" stroke-width="16" stroke-linecap="round" filter="url(#cdkGlow)"/>

    <!-- 3D Cyber Warrior Bust -->
    <g filter="url(#cdkGlow)">
      <!-- Shoulders / Cyber Armor -->
      <path d="M200 420 L400 420 L430 520 L170 520 Z" fill="#0f172a" stroke="#a855f7" stroke-width="6"/>
      <!-- Head / Helmet -->
      <ellipse cx="300" cy="280" rx="90" ry="110" fill="#1e1b4b" stroke="#38bdf8" stroke-width="5"/>
      <!-- Visor -->
      <path d="M230 260 C260 250 340 250 370 260 L360 295 C330 305 270 305 240 295 Z" fill="#38bdf8"/>
      <line x1="250" y1="278" x2="350" y2="278" stroke="#ffffff" stroke-width="4" stroke-linecap="round"/>

      <!-- Max Level 2550 Golden Badge -->
      <circle cx="300" cy="400" r="32" fill="#0f172a" stroke="#facc15" stroke-width="6"/>
      <polygon points="300,378 306,392 322,392 310,402 314,416 300,407 286,416 290,402 278,392 294,392" fill="#facc15"/>
    </g>

    <!-- Mochi Awakened Donuts floating -->
    <ellipse cx="180" cy="220" rx="35" ry="15" fill="none" stroke="#f472b6" stroke-width="8" filter="url(#cdkGlow)" transform="rotate(-30 180 220)"/>
    <ellipse cx="420" cy="220" rx="35" ry="15" fill="none" stroke="#f472b6" stroke-width="8" filter="url(#cdkGlow)" transform="rotate(30 420 220)"/>
  </svg>`;
}

// 4. Boost Service (Level 1 - 2550)
function getProdBoostServiceSvg() {
  return `<svg width="600" height="600" viewBox="0 0 600 600" fill="none" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <radialGradient id="boostBg" cx="300" cy="300" r="280" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#042f2e" stop-opacity="0.9"/>
        <stop offset="60%" stop-color="#022c22" stop-opacity="0.95"/>
        <stop offset="100%" stop-color="#02140e" stop-opacity="1"/>
      </radialGradient>
      <linearGradient id="boostWing" x1="150" y1="200" x2="450" y2="400" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#34d399"/>
        <stop offset="50%" stop-color="#059669"/>
        <stop offset="100%" stop-color="#064e3b"/>
      </linearGradient>
      <filter id="boostGlow" x="-30%" y="-30%" width="160%" height="160%">
        <feGaussianBlur stdDeviation="16" result="blur"/>
        <feComposite in="SourceGraphic" in2="blur" operator="over"/>
      </filter>
    </defs>
    <rect width="600" height="600" rx="36" fill="url(#boostBg)"/>

    <!-- Ascending Master Wings -->
    <g filter="url(#boostGlow)">
      <path d="M300 340 C200 200 100 220 70 270 C120 320 220 340 300 360 Z" fill="url(#boostWing)"/>
      <path d="M300 340 C400 200 500 220 530 270 C480 320 380 340 300 360 Z" fill="url(#boostWing)"/>
      <!-- Lightning Wing Accents -->
      <path d="M120 250 L200 320" stroke="#fde047" stroke-width="8" stroke-linecap="round"/>
      <path d="M480 250 L400 320" stroke="#fde047" stroke-width="8" stroke-linecap="round"/>
    </g>

    <!-- Speed Lightning Bolt Ascent -->
    <g filter="url(#boostGlow)">
      <polygon points="320,100 210,270 290,270 260,460 390,240 310,240" fill="#facc15" stroke="#fef08a" stroke-width="4"/>
      <polygon points="315,130 230,265 290,265 270,420 370,245 310,245" fill="#ffffff" opacity="0.6"/>
    </g>

    <!-- Upward Master Chevrons -->
    <path d="M250 480 L300 450 L350 480" stroke="#34d399" stroke-width="8" stroke-linecap="round" fill="none"/>
    <path d="M230 520 L300 485 L370 520" stroke="#34d399" stroke-width="6" stroke-linecap="round" fill="none" opacity="0.6"/>
  </svg>`;
}

// 5. Permanent Dragon Fruit
function getProdDragonFruitSvg() {
  return `<svg width="600" height="600" viewBox="0 0 600 600" fill="none" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <radialGradient id="dragonBg" cx="300" cy="300" r="280" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#450a0a" stop-opacity="0.9"/>
        <stop offset="60%" stop-color="#2a0808" stop-opacity="0.95"/>
        <stop offset="100%" stop-color="#120202" stop-opacity="1"/>
      </radialGradient>
      <linearGradient id="dragonScales" x1="200" y1="200" x2="400" y2="450" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#f97316"/>
        <stop offset="40%" stop-color="#dc2626"/>
        <stop offset="80%" stop-color="#991b1b"/>
        <stop offset="100%" stop-color="#450a0a"/>
      </linearGradient>
      <linearGradient id="flameGlow" x1="200" y1="100" x2="400" y2="300" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#fef08a"/>
        <stop offset="50%" stop-color="#f97316"/>
        <stop offset="100%" stop-color="#dc2626"/>
      </linearGradient>
      <filter id="dragonFire" x="-30%" y="-30%" width="160%" height="160%">
        <feGaussianBlur stdDeviation="16" result="blur"/>
        <feComposite in="SourceGraphic" in2="blur" operator="over"/>
      </filter>
    </defs>
    <rect width="600" height="600" rx="36" fill="url(#dragonBg)"/>

    <!-- Swirling Flame Aura -->
    <circle cx="300" cy="330" r="160" fill="url(#flameGlow)" opacity="0.3" filter="url(#dragonFire)"/>

    <!-- Dragon Fruit Body (Textured Spherical Devil Fruit) -->
    <g filter="url(#dragonFire)">
      <circle cx="300" cy="340" r="130" fill="url(#dragonScales)"/>
      <!-- Scale texture swirls -->
      <path d="M230 300 Q300 320 370 300 Q300 360 230 300 Z" fill="#7f1d1d" opacity="0.7"/>
      <path d="M220 360 Q300 380 380 360 Q300 420 220 360 Z" fill="#7f1d1d" opacity="0.7"/>
      
      <!-- Dragon Horns / Devil Fruit Swirl Stem -->
      <!-- Left Horn -->
      <path d="M260 240 C240 180 180 140 150 160 C130 180 180 230 230 250 Z" fill="url(#flameGlow)"/>
      <!-- Right Horn -->
      <path d="M340 240 C360 180 420 140 450 160 C470 180 420 230 370 250 Z" fill="url(#flameGlow)"/>
      <!-- Center Stem Swirl -->
      <path d="M300 230 C290 170 320 140 300 110 C290 90 270 100 280 120 C290 140 280 170 300 230 Z" fill="#22c55e" stroke="#15803d" stroke-width="6"/>

      <!-- Dragon Eye Glint on Fruit -->
      <ellipse cx="260" cy="320" rx="14" ry="20" fill="#facc15" transform="rotate(-15 260 320)"/>
      <line x1="260" y1="305" x2="260" y2="335" stroke="#450a0a" stroke-width="4"/>
      <ellipse cx="340" cy="320" rx="14" ry="20" fill="#facc15" transform="rotate(15 340 320)"/>
      <line x1="340" y1="305" x2="340" y2="335" stroke="#450a0a" stroke-width="4"/>
    </g>

    <!-- Flying Fire Sparks -->
    <circle cx="200" cy="190" r="6" fill="#facc15" filter="url(#dragonFire)"/>
    <circle cx="400" cy="180" r="8" fill="#f97316" filter="url(#dragonFire)"/>
    <circle cx="300" cy="80" r="5" fill="#fef08a" filter="url(#dragonFire)"/>
  </svg>`;
}

// 6. VIP Server 30 Days
function getProdVipServerSvg() {
  return `<svg width="600" height="600" viewBox="0 0 600 600" fill="none" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <radialGradient id="portalBg" cx="300" cy="300" r="280" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#1e1b4b" stop-opacity="0.9"/>
        <stop offset="60%" stop-color="#0f0728" stop-opacity="0.95"/>
        <stop offset="100%" stop-color="#030014" stop-opacity="1"/>
      </radialGradient>
      <linearGradient id="portalNeon" x1="200" y1="120" x2="400" y2="480" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#e879f9"/>
        <stop offset="50%" stop-color="#a855f7"/>
        <stop offset="100%" stop-color="#4338ca"/>
      </linearGradient>
      <filter id="portalGlow" x="-30%" y="-30%" width="160%" height="160%">
        <feGaussianBlur stdDeviation="16" result="blur"/>
        <feComposite in="SourceGraphic" in2="blur" operator="over"/>
      </filter>
    </defs>
    <rect width="600" height="600" rx="36" fill="url(#portalBg)"/>

    <!-- Cosmic Gateway Arch / Monolith Portal -->
    <g filter="url(#portalGlow)">
      <!-- Outer Hex Monolith Frame -->
      <polygon points="300,80 460,180 460,420 300,520 140,420 140,180" fill="#090d16" stroke="url(#portalNeon)" stroke-width="12"/>
      <!-- Inner Glowing Purple Gateway Vortex -->
      <ellipse cx="300" cy="300" rx="120" ry="170" fill="url(#portalNeon)" opacity="0.85"/>
      <ellipse cx="300" cy="300" rx="80" ry="120" fill="#fdf4ff" opacity="0.65"/>
      <ellipse cx="300" cy="300" rx="40" ry="60" fill="#ffffff"/>
      <!-- Orbiting VIP Server Ring -->
      <ellipse cx="300" cy="300" rx="180" ry="60" fill="none" stroke="#38bdf8" stroke-width="4" stroke-dasharray="16 10" transform="rotate(-25 300 300)"/>
    </g>

    <!-- Floating Monolith Shards -->
    <polygon points="120,130 145,145 135,175 110,160" fill="#38bdf8" filter="url(#portalGlow)"/>
    <polygon points="480,130 465,160 490,175 505,145" fill="#38bdf8" filter="url(#portalGlow)"/>
    <polygon points="120,440 140,460 125,485 105,465" fill="#a855f7"/>
    <polygon points="480,440 500,465 480,485 460,460" fill="#a855f7"/>
  </svg>`;
}

// 7. Kitsune Fruit (Out of stock item)
function getProdKitsuneSvg() {
  return `<svg width="600" height="600" viewBox="0 0 600 600" fill="none" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <radialGradient id="kitBg" cx="300" cy="300" r="280" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#082f49" stop-opacity="0.9"/>
        <stop offset="60%" stop-color="#0c1d30" stop-opacity="0.95"/>
        <stop offset="100%" stop-color="#030712" stop-opacity="1"/>
      </radialGradient>
      <linearGradient id="kitFlame" x1="200" y1="120" x2="400" y2="480" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#bae6fd"/>
        <stop offset="40%" stop-color="#38bdf8"/>
        <stop offset="80%" stop-color="#0284c7"/>
        <stop offset="100%" stop-color="#075985"/>
      </linearGradient>
      <filter id="kitGlow" x="-30%" y="-30%" width="160%" height="160%">
        <feGaussianBlur stdDeviation="16" result="blur"/>
        <feComposite in="SourceGraphic" in2="blur" operator="over"/>
      </filter>
    </defs>
    <rect width="600" height="600" rx="36" fill="url(#kitBg)"/>

    <!-- Nine Kitsune Ethereal Flame Tails radiating out -->
    <g filter="url(#kitGlow)">
      <!-- Left tails -->
      <path d="M260 320 C180 280 120 180 150 120 C180 150 200 240 260 320 Z" fill="url(#kitFlame)" opacity="0.8"/>
      <path d="M250 340 C140 320 80 250 90 180 C130 220 180 280 250 340 Z" fill="url(#kitFlame)" opacity="0.8"/>
      <path d="M250 360 C120 380 90 320 70 280 C110 330 170 340 250 360 Z" fill="url(#kitFlame)" opacity="0.8"/>
      <!-- Right tails -->
      <path d="M340 320 C420 280 480 180 450 120 C420 150 400 240 340 320 Z" fill="url(#kitFlame)" opacity="0.8"/>
      <path d="M350 340 C460 320 520 250 510 180 C470 220 420 280 350 340 Z" fill="url(#kitFlame)" opacity="0.8"/>
      <path d="M350 360 C480 380 510 320 530 280 C490 330 430 340 350 360 Z" fill="url(#kitFlame)" opacity="0.8"/>
      <!-- Top middle tails -->
      <path d="M300 280 C270 180 280 100 300 60 C320 100 330 180 300 280 Z" fill="url(#kitFlame)"/>

      <!-- Center Fox Spirit Sphere (Fruit core) -->
      <circle cx="300" cy="350" r="110" fill="#ffffff"/>
      <circle cx="300" cy="350" r="95" fill="url(#kitFlame)"/>
      <ellipse cx="265" cy="340" rx="12" ry="18" fill="#0284c7"/>
      <ellipse cx="335" cy="340" rx="12" ry="18" fill="#0284c7"/>
      <polygon points="295,360 305,360 300,366" fill="#0369a1"/>
    </g>

    <circle cx="300" cy="200" r="6" fill="#ffffff" filter="url(#kitGlow)"/>
    <circle cx="210" cy="150" r="4" fill="#38bdf8" filter="url(#kitGlow)"/>
    <circle cx="390" cy="150" r="4" fill="#38bdf8" filter="url(#kitGlow)"/>
  </svg>`;
}

async function main() {
  console.log('=== Generating High-Fidelity Raster Assets (WebP + PNG) ===\n');

  const bannersDir = path.join(BASE_DIR, 'banners');
  const mascotDir = path.join(BASE_DIR, 'mascot');
  const catDir = path.join(BASE_DIR, 'categories');
  const prodDir = path.join(BASE_DIR, 'products');

  fs.mkdirSync(bannersDir, { recursive: true });
  fs.mkdirSync(mascotDir, { recursive: true });
  fs.mkdirSync(catDir, { recursive: true });
  fs.mkdirSync(prodDir, { recursive: true });

  // 1. Hero Foreground and Floating Elements
  await rasterize(getHeroForegroundSvg(), 'hero-foreground', bannersDir, 700, 700);
  await rasterize(getHeroFloating1Svg(), 'hero-floating-1', bannersDir, 240, 240);
  await rasterize(getHeroFloating2Svg(), 'hero-floating-2', bannersDir, 240, 240);

  // 2. 3D Mascot Suite
  await rasterize(getMascot3dIdleSvg(), 'mascot-3d-idle', mascotDir, 400, 400);
  await rasterize(getMascot3dHappySvg(), 'mascot-3d-happy', mascotDir, 400, 400);
  await rasterize(getMascot3dSecuritySvg(), 'mascot-3d-security', mascotDir, 400, 400);

  // 3. Category Artworks
  await rasterize(getCatRobloxItemsSvg(), 'cat-roblox-items', catDir, 400, 400);
  await rasterize(getCatGamepassesSvg(), 'cat-gamepasses', catDir, 400, 400);
  await rasterize(getCatAccountsSvg(), 'cat-accounts', catDir, 400, 400);
  await rasterize(getCatServicesSvg(), 'cat-services', catDir, 400, 400);

  // 4. Dedicated Product Artworks
  await rasterize(getProdDarkBladeSvg(), 'prod-dark-blade', prodDir, 600, 600);
  await rasterize(getProdRobuxPackSvg(), 'prod-robux-pack', prodDir, 600, 600);
  await rasterize(getProdBloxAccountSvg(), 'prod-blox-account', prodDir, 600, 600);
  await rasterize(getProdBoostServiceSvg(), 'prod-boost-service', prodDir, 600, 600);
  await rasterize(getProdDragonFruitSvg(), 'prod-dragon-fruit', prodDir, 600, 600);
  await rasterize(getProdVipServerSvg(), 'prod-vip-server', prodDir, 600, 600);
  await rasterize(getProdKitsuneSvg(), 'prod-kitsune', prodDir, 600, 600);

  console.log('\n=== All raster assets successfully generated in public/assets/images! ===');
}

main().catch(err => {
  console.error('Fatal error generating raster assets:', err);
  process.exit(1);
});
