import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateSitemapXml } from "../src/api/sitemap.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, "..");
const outputPath = path.join(projectRoot, "public", "sitemap.xml");

async function main() {
  console.log("============================================================");
  console.log("  ZEVX STORE — STATIC XML SITEMAP GENERATION");
  console.log("============================================================");

  // Generate with static baseline (db is null, will render all core public URLs)
  const xml = await generateSitemapXml(null);
  fs.writeFileSync(outputPath, xml, "utf8");

  console.log(`Generated: ${outputPath}`);
  console.log(`Size: ${Buffer.byteLength(xml, "utf8")} bytes`);
  console.log("============================================================");
}

main().catch((err) => {
  console.error("Failed to generate static sitemap:", err);
  process.exit(1);
});
