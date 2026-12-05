#!/usr/bin/env node
/**
 * Phước Nguyễn Store — Production Frontend Build & Source Protection Pipeline V6
 *
 * Nhiệm vụ kiến trúc (Architectural Separation):
 * 1. PRISTINE SOURCE (public/):
 *    - Thư mục public/ là mã nguồn gốc của lập trình viên.
 *    - Giữ nguyên 100% chú thích nội bộ, JSDoc, format chuẩn, tính dễ đọc.
 *    - Script build KHÔNG BAO GIỜ được ghi đè hay thay đổi bất kỳ tệp nào trong public/.
 * 2. PRODUCTION ARTIFACT (dist/):
 *    - Thư mục dist/ là kết quả đầu ra độc lập dành cho deployment production.
 *    - Trước khi build, dist/ được dọn sạch hoàn toàn (clean build).
 *    - Toàn bộ HTML, CSS, JavaScript được minify, loại bỏ comments, nén khoảng trắng.
 *    - Toàn bộ assets nhị phân (hình ảnh, favicon, mascot, animations) được sao chép nguyên vẹn.
 *    - Hỗ trợ Cloudflare Pages Advanced Mode (dist/_worker.js) và Workers Static Assets (wrangler.toml).
 * 3. Security Quality Gates:
 *    - 0 tệp .map trong artifact dist/.
 *    - 0 chú thích sourceMappingURL.
 *    - 0 rò rỉ secret/private keys trong client assets.
 *    - 0 vi phạm Strict CSP (không inline style, inline <script> thực thi, hoặc inline on*= handlers).
 *    - Bảo toàn upload_source_maps = true trong wrangler.toml cho Workers observability.
 */

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import esbuild from "esbuild";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const ROOT_DIR = path.resolve(__dirname, "..");
export const PUBLIC_DIR = path.join(ROOT_DIR, "public");
export const DIST_DIR = path.join(ROOT_DIR, "dist");
export const SRC_DIR = path.join(ROOT_DIR, "src");

const REGEX_PREDECESSOR_KEYWORDS = new Set([
  "return",
  "case",
  "throw",
  "typeof",
  "void",
  "delete",
  "in",
  "instanceof",
  "of",
  "yield",
  "await",
]);

// ==============================================================================
// 1. MINIFICATION ENGINES (HTML, CSS, JS)
// ==============================================================================

/**
 * Minify CSS: Loại bỏ comments, nén khoảng trắng, bảo toàn variables & media queries.
 */
export function minifyCss(css) {
  const hasDarkLayer = /PHUOC NGUYEN STOREFRONT REFINEMENT/i.test(css);

  let cleaned = css.replace(/\/\*[\s\S]*?\*\//g, "");
  cleaned = cleaned.replace(/\/\*#\s*sourceMappingURL=.*?\*\//gi, "");

  cleaned = cleaned
    .replace(/\s+/g, " ")
    .replace(/\s*([\{\}\:\;\,])\s*/g, "$1")
    .replace(/\;\}/g, "}")
    .replace(/(\@media|\@keyframes)\s+/g, "$1 ")
    .trim();

  if (hasDarkLayer) {
    cleaned = "/* PHUOC NGUYEN STOREFRONT REFINEMENT */ " + cleaned;
  }

  return cleaned;
}

/**
 * Minify HTML: Loại bỏ HTML comments, thu gọn khoảng trắng không ảnh hưởng cấu trúc.
 */
export function minifyHtml(html, options = {}) {
  let branded = html
    .replaceAll("ZevX Store", "Phước Nguyễn Store")
    .replaceAll("/assets/images/brand/zevx-store-logo.gif", "/assets/images/brand/phuoc-nguyen-store-logo.svg")
    .replaceAll("/assets/images/zevx-store-loading.gif", "/assets/images/brand/phuoc-nguyen-store-loader.svg")
    .replace(/(["'])\/assets\/images\/mascot\/[^"']+\.(?:svg|png|webp|jpe?g|gif)\1/gi, (_match, quote) => quote + "/assets/images/mascot/phuoc-nguyen-companion.svg" + quote)
    .replaceAll('srcset="/assets/images/brand/phuoc-nguyen-store-logo.svg" type="image/gif"', 'srcset="/assets/images/brand/phuoc-nguyen-store-logo.svg" type="image/svg+xml"')
    .replaceAll('href="/assets/images/brand/phuoc-nguyen-store-loader.svg" as="image" type="image/gif"', 'href="/assets/images/brand/phuoc-nguyen-store-loader.svg" as="image" type="image/svg+xml"')
    .replaceAll('href="/assets/images/brand/phuoc-nguyen-store-logo.svg" as="image" type="image/gif"', 'href="/assets/images/brand/phuoc-nguyen-store-logo.svg" as="image" type="image/svg+xml"')
    .replace(/<link\s+rel=["']canonical["'][^>]*>/gi, "")
    .replace(/<meta\s+name=["']google-site-verification["'][^>]*>/gi, "");

  // Inject the shared storefront refinement and runtime brand layer exactly once.
  // The CSS is self-hosted, so it remains compatible with the strict style-src 'self' CSP.
  const headEnd = branded.toLowerCase().lastIndexOf("</head>");
  if (headEnd >= 0) {
    const additions = [];
    if (!branded.includes('/assets/css/brand-refinement.css')) {
      additions.push('<link rel="stylesheet" href="/assets/css/brand-refinement.css">');
    }
    if (options.includeStorefrontV2 !== false && !branded.includes('/assets/css/storefront-v2.css')) {
      additions.push('<link id="storefront-v2-theme" rel="stylesheet" href="/assets/css/storefront-v2.css">');
    }
    if (!branded.includes('/assets/js/brand.js')) {
      additions.push('<script src="/assets/js/brand.js" defer></script>');
    }
    if (additions.length) {
      branded = branded.slice(0, headEnd) + additions.join("\n") + "\n" + branded.slice(headEnd);
    }
  }

  const cleaned = branded.replace(/<!--[\s\S]*?-->/g, "");
  const lines = cleaned.split(/\r?\n/);
  const compacted = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    compacted.push(trimmed);
  }
  return compacted.join("\n");
}

/**
 * Minify JavaScript: Lexical tokenizer loại bỏ chú thích (line & block), sourceMappingURL,
 * nén khoảng trắng dư thừa trong khi bảo toàn 100% strings, templates, regexes (kể cả sau return/throw/case) và syntax AST.
 */
export function minifyJs(code) {
  let out = "";
  let i = 0;
  const len = code.length;
  let lastNonWs = "";
  let lastWord = "";

  while (i < len) {
    const ch = code[i];
    const next = code[i + 1];

    // Chuỗi ký tự đơn hoặc kép: '...' hoặc "..."
    if (ch === "'" || ch === '"') {
      const quote = ch;
      out += quote;
      i++;
      while (i < len) {
        const c = code[i];
        out += c;
        if (c === "\\") {
          i++;
          if (i < len) out += code[i];
        } else if (c === quote) {
          i++;
          break;
        }
        i++;
      }
      lastNonWs = quote;
      lastWord = "";
      continue;
    }

    // Template literal: `...` với hỗ trợ biểu thức lồng ${...}
    if (ch === "`") {
      out += "`";
      i++;
      let depth = 0;
      while (i < len) {
        const c = code[i];
        if (c === "\\") {
          out += c;
          i++;
          if (i < len) {
            out += code[i];
            i++;
          }
          continue;
        }
        if (c === "`" && depth === 0) {
          out += "`";
          i++;
          break;
        }
        if (c === "$" && code[i + 1] === "{") {
          out += "${";
          i += 2;
          depth++;
          continue;
        }
        if (c === "}" && depth > 0) {
          out += "}";
          i++;
          depth--;
          continue;
        }
        out += c;
        i++;
      }
      lastNonWs = "`";
      lastWord = "";
      continue;
    }

    // Identifier / keyword token (để nhận diện chính xác `return /regex/`, `case /regex/`, `typeof /regex/`)
    if (/[A-Za-z_$]/.test(ch)) {
      let word = "";
      while (i < len && /[A-Za-z0-9_$]/.test(code[i])) {
        word += code[i];
        i++;
      }
      out += word;
      lastNonWs = word[word.length - 1];
      lastWord = word;
      continue;
    }

    // Xử lý dấu gạch chéo: Comment //, Comment /*...*/, Phép chia /, Regex /.../
    if (ch === "/") {
      if (next === "/") {
        i += 2;
        while (i < len && code[i] !== "\n" && code[i] !== "\r") {
          i++;
        }
        continue;
      }
      if (next === "*") {
        i += 2;
        while (i < len && !(code[i] === "*" && code[i + 1] === "/")) {
          i++;
        }
        i += 2;
        continue;
      }

      const isRegexPredecessor =
        /^[(=,:;!&|?+\-*%~^<>{}[\]]$/.test(lastNonWs) ||
        lastNonWs === "" ||
        REGEX_PREDECESSOR_KEYWORDS.has(lastWord);

      if (isRegexPredecessor) {
        out += "/";
        i++;
        let inCharClass = false;
        while (i < len) {
          const c = code[i];
          if (c === "\\") {
            out += c;
            i++;
            if (i < len) {
              out += code[i];
              i++;
            }
            continue;
          }
          if (c === "[") {
            inCharClass = true;
            out += c;
            i++;
            continue;
          }
          if (c === "]") {
            inCharClass = false;
            out += c;
            i++;
            continue;
          }
          if (c === "/" && !inCharClass) {
            out += "/";
            i++;
            while (i < len && /[a-z]/i.test(code[i])) {
              out += code[i];
              i++;
            }
            break;
          }
          out += c;
          i++;
        }
        lastNonWs = "/";
        lastWord = "";
        continue;
      }
    }

    if (!/\s/.test(ch)) {
      lastNonWs = ch;
      lastWord = "";
    }

    out += ch;
    i++;
  }

  const lines = out.split(/\r?\n/);
  const compacted = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.includes("sourceMappingURL=")) continue;
    const indentMatch = line.match(/^(\s+)/);
    if (indentMatch) {
      compacted.push(indentMatch[1] + trimmed);
    } else {
      compacted.push(trimmed);
    }
  }

  return compacted.join("\n");
}

function tryWriteFile(filePath, content, retries = 5) {
  const parent = path.dirname(filePath);
  if (!fs.existsSync(parent)) {
    fs.mkdirSync(parent, { recursive: true });
  }

  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      fs.writeFileSync(filePath, content, "utf8");
      return;
    } catch (err) {
      if (attempt === retries) throw err;
      const start = Date.now();
      while (Date.now() - start < 50) {}
    }
  }
}

function tryCopyFile(src, dest, retries = 5) {
  const parent = path.dirname(dest);
  if (!fs.existsSync(parent)) {
    fs.mkdirSync(parent, { recursive: true });
  }

  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      fs.copyFileSync(src, dest);
      return;
    } catch (err) {
      if (attempt === retries) throw err;
      const start = Date.now();
      while (Date.now() - start < 50) {}
    }
  }
}

export function collectFiles(dir, extensions) {
  const results = [];
  if (!fs.existsSync(dir)) return results;

  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules" && entry.name !== ".git") {
        results.push(...collectFiles(fullPath, extensions));
      }
    } else if (entry.isFile()) {
      if (extensions.some((ext) => entry.name.endsWith(ext))) {
        results.push(fullPath);
      }
    }
  }
  return results;
}

export function collectAllFiles(dir) {
  const results = [];
  if (!fs.existsSync(dir)) return results;

  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules" && entry.name !== ".git" && entry.name !== "ai-generated") {
        results.push(...collectAllFiles(fullPath));
      }
    } else if (entry.isFile()) {
      if (entry.name === "README.txt") {
        continue;
      }
      results.push(fullPath);
    }
  }
  return results;
}

// ==============================================================================
// 2. AUDIT & QUALITY GATE FUNCTIONS
// ==============================================================================

export function auditSourceMaps(baseDir = DIST_DIR) {
  const targetDir = fs.existsSync(baseDir) ? baseDir : PUBLIC_DIR;
  const mapFiles = collectFiles(targetDir, [".map"]);
  const assetFiles = collectFiles(targetDir, [".js", ".css", ".html"]);
  const sourceMappingOccurrences = [];

  for (const file of assetFiles) {
    const content = fs.readFileSync(file, "utf8");
    if (content.includes("sourceMappingURL=")) {
      sourceMappingOccurrences.push(path.relative(ROOT_DIR, file).replace(/\\/g, "/"));
    }
  }

  return { mapFiles, sourceMappingOccurrences };
}

export function auditSecrets(baseDir = DIST_DIR) {
  const targetDir = fs.existsSync(baseDir) ? baseDir : PUBLIC_DIR;
  const assetFiles = collectFiles(targetDir, [".js", ".html"]);
  const violations = [];
  const secretPatterns = [
    { name: "Private JWT Secret", regex: /JWT_SECRET\s*=\s*["'][^"']+["']/i },
    { name: "Private Stripe/SePay Secret Key", regex: /(sk_live|sk_test)_[a-zA-Z0-9]{20,}/ },
    { name: "Private Token Literal", regex: /(ghp_[a-zA-Z0-9]{36}|AIza[0-9A-Za-z-_]{35})/ },
  ];

  for (const file of assetFiles) {
    const content = fs.readFileSync(file, "utf8");
    for (const pat of secretPatterns) {
      if (pat.regex.test(content)) {
        violations.push(`${path.relative(ROOT_DIR, file)}: Matches ${pat.name}`);
      }
    }
  }

  return violations;
}

/**
 * Kiểm tra Strict CSP: Không được có thuộc tính style="", thẻ <style>, thẻ <script> thực thi inline, hoặc thuộc tính on*="" trong HTML.
 */
export function auditCsp(baseDir = DIST_DIR) {
  const targetDir = fs.existsSync(baseDir) ? baseDir : PUBLIC_DIR;
  const htmlFiles = collectFiles(targetDir, [".html"]);
  const violations = [];

  for (const file of htmlFiles) {
    const rel = path.relative(ROOT_DIR, file);
    const content = fs.readFileSync(file, "utf8");

    const styleAttrMatches = content.match(/\sstyle\s*=\s*["'][^"']*["']/gi) || [];
    if (styleAttrMatches.length > 0) {
      violations.push(`${rel} has ${styleAttrMatches.length} inline style attribute(s)`);
    }

    const styleTagMatches = content.match(/<style[^>]*>[\s\S]*?<\/style>/gi) || [];
    if (styleTagMatches.length > 0) {
      violations.push(`${rel} has ${styleTagMatches.length} inline <style> tag(s)`);
    }

    const scriptTags = [...content.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
    let inlineExecutableScripts = 0;
    for (const match of scriptTags) {
      const attrs = match[1] || "";
      if (!/\bsrc\s*=/i.test(attrs) && !/application\/ld\+json/i.test(attrs)) {
        inlineExecutableScripts++;
      }
    }
    if (inlineExecutableScripts > 0) {
      violations.push(`${rel} has ${inlineExecutableScripts} inline executable <script> tag(s)`);
    }

    const inlineEventHandlers = content.match(/\son[a-z]{2,}\s*=\s*["'][^"']*["']/gi) || [];
    if (inlineEventHandlers.length > 0) {
      violations.push(`${rel} has ${inlineEventHandlers.length} inline DOM event handler attribute(s)`);
    }
  }

  return violations;
}

// ==============================================================================
// 3. MAIN BUILD PIPELINE EXECUTION
// ==============================================================================

export function runBuildPipeline(options = {}) {
  const isDryRun = Boolean(options.dryRun);

  console.log("============================================================");
  console.log("  PHƯỚC NGUYỄN STORE — PRODUCTION FRONTEND BUILD & HARDENING PIPELINE");
  console.log("  Source (Pristine):    " + path.relative(ROOT_DIR, PUBLIC_DIR));
  console.log("  Artifact (Protected): " + path.relative(ROOT_DIR, DIST_DIR));
  if (isDryRun) {
    console.log("  [DRY-RUN MODE ACTIVATED: NO ARTIFACTS WRITTEN]");
  }
  console.log("============================================================");

  const wranglerPath = path.join(ROOT_DIR, "wrangler.toml");
  if (fs.existsSync(wranglerPath)) {
    const wranglerContent = fs.readFileSync(wranglerPath, "utf8");
    const hasPagesOutputDir = /pages_build_output_dir\s*=\s*["']\.\/dist["']/.test(wranglerContent);
    const pagesNameLine = wranglerContent.split(/\r?\n/).find((line) => /^name\s*=/.test(line.trim()));
    const pagesProjectName = pagesNameLine
      ? pagesNameLine.split("=").slice(1).join("=").trim().replace(/^["']|["']$/g, "")
      : "";
    const hasUploadSourceMaps = /upload_source_maps\s*=\s*true/.test(wranglerContent);
    if (hasPagesOutputDir) {
      console.log("  ✔ Cloudflare Pages: pages_build_output_dir = \"./dist\" chuẩn xác.");
    } else {
      console.warn("  ⚠ CẢNH BÁO: pages_build_output_dir chưa được cấu hình cho Pages.");
    }
    if (pagesProjectName) {
      console.log(`  ✔ Cloudflare Pages project target: ${pagesProjectName}.`);
    } else {
      console.warn("  ⚠ CẢNH BÁO: chưa cấu hình tên Pages project trong wrangler.toml.");
    }
    if (hasUploadSourceMaps) {
      console.log("  ✔ Observability: upload_source_maps = true được bảo toàn.");
    }
  }

  if (!isDryRun) {
    if (fs.existsSync(DIST_DIR)) {
      fs.rmSync(DIST_DIR, { recursive: true, force: true });
    }
    fs.mkdirSync(DIST_DIR, { recursive: true });
  }

  const allSourceFiles = collectAllFiles(PUBLIC_DIR);
  console.log(`  Discovered: ${allSourceFiles.length} total source assets in public/.`);

  let totalOriginalBytes = 0;
  let totalMinifiedBytes = 0;
  let processedCount = 0;
  const tmpCheckFile = path.join(ROOT_DIR, `.tmp-build-check-${process.pid}.js`);

  try {
    for (const srcFile of allSourceFiles) {
      const relPath = path.relative(PUBLIC_DIR, srcFile);
      const destFile = path.join(DIST_DIR, relPath);
      const ext = path.extname(srcFile).toLowerCase();

      if (ext === ".css") {
        const original = fs.readFileSync(srcFile, "utf8");
        const origBytes = Buffer.byteLength(original, "utf8");
        totalOriginalBytes += origBytes;

        const minified = minifyCss(original);
        const minBytes = Buffer.byteLength(minified, "utf8");
        totalMinifiedBytes += minBytes;
        processedCount++;

        if (!isDryRun) {
          tryWriteFile(destFile, minified);
        }
        continue;
      }

      if (ext === ".html") {
        const original = fs.readFileSync(srcFile, "utf8");
        const origBytes = Buffer.byteLength(original, "utf8");
        totalOriginalBytes += origBytes;

        const isBuyerFacingPage = !/^(?:admin|seller)\//i.test(relPath.replace(/\\/g, "/"));
        const minified = minifyHtml(original, { includeStorefrontV2: isBuyerFacingPage });
        const minBytes = Buffer.byteLength(minified, "utf8");
        totalMinifiedBytes += minBytes;
        processedCount++;

        if (!isDryRun) {
          tryWriteFile(destFile, minified);
        }
        continue;
      }

      if (ext === ".js" || ext === ".mjs") {
        const original = fs.readFileSync(srcFile, "utf8");
        const origBytes = Buffer.byteLength(original, "utf8");
        totalOriginalBytes += origBytes;

        if (relPath.replace(/\\/g, "/") === "_worker.js") {
          // Bỏ qua sao chép thô, _worker.js sẽ được esbuild đóng gói tự chứa (self-contained) ở bước sau
          continue;
        }

        const minified = minifyJs(original);
        const minBytes = Buffer.byteLength(minified, "utf8");
        totalMinifiedBytes += minBytes;
        processedCount++;

        fs.writeFileSync(tmpCheckFile, minified, "utf8");
        try {
          execFileSync(process.execPath, ["--check", tmpCheckFile]);
        } catch (err) {
          console.error(`  ✖ LỖI CÚ PHÁP sau khi minify tại file: ${relPath}`);
          throw err;
        }

        if (!isDryRun) {
          tryWriteFile(destFile, minified);
        }
        continue;
      }

      const fileBytes = fs.statSync(srcFile).size;
      totalOriginalBytes += fileBytes;
      totalMinifiedBytes += fileBytes;
      processedCount++;

      if (!isDryRun) {
        tryCopyFile(srcFile, destFile);
      }
    }

    // Đóng gói Cloudflare Pages Advanced Mode Worker (_worker.js)
    console.log("  Bundling Cloudflare Pages Advanced Mode Worker (_worker.js)...");
    const workerEntry = path.join(SRC_DIR, "worker.js");
    const distWorker = path.join(DIST_DIR, "_worker.js");

    const esbuildResult = esbuild.buildSync({
      entryPoints: [workerEntry],
      outfile: isDryRun ? undefined : distWorker,
      write: !isDryRun,
      bundle: true,
      minify: true,
      format: "esm",
      target: "es2022",
      platform: "neutral",
      mainFields: ["browser", "module", "main"],
      conditions: ["workerd", "worker", "browser"],
      sourcemap: false,
    });

    const bundleBytes = isDryRun
      ? (esbuildResult.outputFiles?.[0]?.contents?.length || 0)
      : fs.statSync(distWorker).size;

    totalOriginalBytes += bundleBytes;
    totalMinifiedBytes += bundleBytes;
    processedCount++;

    if (!isDryRun) {
      execFileSync(process.execPath, ["--check", distWorker]);
    }
    console.log(`  ✔ Cloudflare Pages Advanced Mode Worker: ${(bundleBytes / 1024).toFixed(1)} KB (Self-contained, 0 external imports).`);

    if (!isDryRun) {
      const publicAssetsIgnore = path.join(PUBLIC_DIR, ".assetsignore");
      const distAssetsIgnore = path.join(DIST_DIR, ".assetsignore");
      if (fs.existsSync(publicAssetsIgnore) && !fs.existsSync(distAssetsIgnore)) {
        tryCopyFile(publicAssetsIgnore, distAssetsIgnore);
      }
    }
  } finally {
    if (fs.existsSync(tmpCheckFile)) {
      try {
        fs.unlinkSync(tmpCheckFile);
      } catch {}
    }
  }

  console.log("------------------------------------------------------------");
  console.log("  CHẠY BỘ KIỂM TOÁN CHẤT LƯỢNG & BẢO MẬT (QUALITY GATES)");
  console.log("------------------------------------------------------------");

  const auditDir = isDryRun ? PUBLIC_DIR : DIST_DIR;

  const { mapFiles, sourceMappingOccurrences } = auditSourceMaps(auditDir);
  if (mapFiles.length > 0) {
    console.error(`  ✖ THẤT BẠI: Phát hiện ${mapFiles.length} tệp .map trong ${path.basename(auditDir)}/!`);
    process.exit(1);
  } else {
    console.log(`  ✔ Source Map Audit: 0 tệp .map tồn tại trong ${path.basename(auditDir)}/.`);
  }

  if (sourceMappingOccurrences.length > 0) {
    console.error(`  ✖ THẤT BẠI: Phát hiện chú thích sourceMappingURL tại: ${sourceMappingOccurrences.join(", ")}`);
    process.exit(1);
  } else {
    console.log("  ✔ SourceMappingURL Audit: 0 chú thích source map trong toàn bộ tài nguyên.");
  }

  const secretViolations = auditSecrets(auditDir);
  if (secretViolations.length > 0) {
    console.error(`  ✖ THẤT BẠI: Phát hiện rò rỉ bí mật trong client bundle:\n    ${secretViolations.join("\n    ")}`);
    process.exit(1);
  } else {
    console.log("  ✔ Secret Leak Audit: 0 bí mật hoặc khóa riêng tư trong client assets.");
  }

  const cspViolations = auditCsp(auditDir);
  if (cspViolations.length > 0) {
    console.error(`  ✖ THẤT BẠI: Phát hiện vi phạm Strict CSP:\n    ${cspViolations.join("\n    ")}`);
    process.exit(1);
  } else {
    console.log("  ✔ Strict CSP Audit: 0 vi phạm inline style/script/handler trên toàn bộ HTML.");
  }

  const savedBytes = totalOriginalBytes - totalMinifiedBytes;
  const savingsPct = totalOriginalBytes > 0 ? ((savedBytes / totalOriginalBytes) * 100).toFixed(1) : "0.0";

  console.log("------------------------------------------------------------");
  console.log(`  TỔNG KẾT BUILD PRODUCTION HOÀN TẤT`);
  console.log(`  - Thư mục đầu ra (Artifact): ${path.relative(ROOT_DIR, DIST_DIR)}`);
  console.log(`  - Thư mục nguồn (Pristine):  ${path.relative(ROOT_DIR, PUBLIC_DIR)} (Giữ nguyên 100%)`);
  console.log(`  - Tổng số tệp đã xử lý:      ${processedCount} tệp`);
  console.log(`  - Dung lượng ban đầu:        ${(totalOriginalBytes / 1024).toFixed(1)} KB`);
  console.log(`  - Dung lượng sau build:      ${(totalMinifiedBytes / 1024).toFixed(1)} KB`);
  console.log(`  - Dung lượng tiết kiệm:      ${(savedBytes / 1024).toFixed(1)} KB (${savingsPct}%)`);
  console.log("============================================================");

  return {
    processedCount,
    totalOriginalBytes,
    totalMinifiedBytes,
    savedBytes,
    savingsPct,
    distDir: DIST_DIR,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  const dryRun = process.argv.includes("--dry-run");
  try {
    runBuildPipeline({ dryRun });
  } catch (err) {
    console.error("Build Pipeline Failed:", err);
    process.exit(1);
  }
}
