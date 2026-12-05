import fs from "node:fs";
import path from "node:path";

const manifestPath = path.resolve("public/assets/images/manifest.json");
const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));

console.log("============================================================");
console.log("  ZEVX STORE — PRE-MERGE MANIFEST INTEGRITY AUDIT");
console.log("============================================================");
console.log(`Reported Total Assets: ${manifest.totalAssets}`);
console.log(`Assets Array Length:   ${manifest.assets.length}`);

const errors = [];
const validCategories = new Set([
  "banners",
  "brand",
  "categories",
  "general",
  "mascot",
  "payments",
  "placeholders",
  "products",
]);
const validMimes = new Set([
  "image/webp",
  "image/png",
  "image/jpeg",
  "image/svg+xml",
  "image/gif",
]);

let categoryCount = {};

manifest.assets.forEach((a, idx) => {
  if (!a.path.startsWith("/assets/images/")) {
    errors.push(`Asset ${idx} (${a.fileName}) path does not start with /assets/images/: ${a.path}`);
  }
  if (a.path.includes("..")) {
    errors.push(`Asset ${idx} (${a.fileName}) has path traversal: ${a.path}`);
  }
  if (a.path.includes("\\") || a.path.includes("//")) {
    errors.push(`Asset ${idx} (${a.fileName}) has double slash or backslash: ${a.path}`);
  }
  if (a.path.includes(":")) {
    errors.push(`Asset ${idx} (${a.fileName}) has colon/protocol: ${a.path}`);
  }
  if (!validCategories.has(a.category)) {
    errors.push(`Asset ${idx} (${a.fileName}) has invalid category: ${a.category}`);
  }
  if (!validMimes.has(a.mimeType)) {
    errors.push(`Asset ${idx} (${a.fileName}) has invalid mimeType: ${a.mimeType}`);
  }

  categoryCount[a.category] = (categoryCount[a.category] || 0) + 1;

  const diskPath = path.join(process.cwd(), "public", a.path.replace(/^\//, ""));
  if (!fs.existsSync(diskPath)) {
    errors.push(`Asset ${idx} file missing on disk: ${diskPath}`);
  } else {
    const stats = fs.statSync(diskPath);
    if (stats.size !== a.sizeBytes) {
      errors.push(`Asset ${idx} size mismatch: disk ${stats.size} vs manifest ${a.sizeBytes}`);
    }
    if (stats.size === 0) {
      errors.push(`Asset ${idx} has 0 bytes: ${diskPath}`);
    }
  }
});

console.log("Assets breakdown by category:");
for (const [cat, cnt] of Object.entries(categoryCount)) {
  console.log(`  - ${cat}: ${cnt} assets`);
}

if (errors.length > 0) {
  console.error(`Total Errors Found: ${errors.length}`);
  errors.forEach((e) => console.error(`  ✖ ${e}`));
  process.exit(1);
} else {
  console.log("------------------------------------------------------------");
  console.log(`✔ ALL ${manifest.assets.length} ASSETS 100% VERIFIED: EXACT MATCH WITH DISK`);
  console.log("✔ ZERO PATH TRAVERSAL, ZERO DANGEROUS CHARACTERS, ZERO BROKEN PATHS");
  console.log("============================================================");
}
