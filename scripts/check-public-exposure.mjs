#!/usr/bin/env node
/**
 * Passive, low-rate GET checks for common accidental public file exposures on an owned HTTPS host.
 * Never use against hosts you do not own or operate.
 */
const base = process.argv[2];
if (!base) {
  console.error("Usage: node scripts/check-public-exposure.mjs https://your-owned-site.example");
  process.exit(2);
}

const parsed = new URL(base);
if (parsed.protocol !== "https:") {
  console.error("Refusing non-HTTPS target. Use an HTTPS hostname you own.");
  process.exit(2);
}

const paths = [
  "/.env",
  "/.env.production",
  "/.dev.vars",
  "/.git/HEAD",
  "/.svn/entries",
  "/.DS_Store",
  "/wrangler.toml",
  "/wrangler.json",
  "/package.json",
  "/package-lock.json",
  "/_worker.js",
  "/_headers",
  "/.assetsignore",
  "/backup.zip",
  "/backup.sql",
  "/backup_pre_v5.sql",
  "/database.sql",
  "/dump.sql",
  "/db.sqlite",
  "/phpinfo.php",
  "/server-status",
  "/assets/js/main.js.map",
  "/assets/js/app.js.map",
];

console.log(`Passive exposure check: ${parsed.origin}`);
console.log("GET requests only; sequential; no brute force, form submission, or payloads.\n");

let suspicious = 0;
for (const targetPath of paths) {
  const url = new URL(targetPath, parsed.origin);
  try {
    const response = await fetch(url, {
      method: "GET",
      redirect: "manual",
      headers: {
        "User-Agent": "PhuocNguyenStore-Defensive-Exposure-Check/1.0",
        Range: "bytes=0-2047",
      },
      signal: AbortSignal.timeout(6000),
    });
    const body = await response.text();
    const isAvailable = response.status >= 200 && response.status < 300;
    const looksLikeSecret =
      /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|(?:api[_-]?key|secret|password|token)\s*[:=]\s*["'][^"']{8,}/i.test(
        body
      );
    const label = looksLikeSecret
      ? "REVIEW: possible secret-like content"
      : isAvailable
        ? "REVIEW: URL returned 2xx (could be SPA fallback)"
        : "OK: not directly available";
    if (isAvailable || looksLikeSecret) suspicious++;
    console.log(
      `${String(response.status).padEnd(3)} ${label}  ${targetPath}  [${response.headers.get("content-type") || "no content-type"}]`
    );
  } catch (error) {
    console.log(`ERR Request failed  ${targetPath}  [${String(error).slice(0, 120)}]`);
  }
}

console.log(`\nReview needed: ${suspicious}. 2xx is not proof of exposure; verify content and SPA fallback manually.`);
