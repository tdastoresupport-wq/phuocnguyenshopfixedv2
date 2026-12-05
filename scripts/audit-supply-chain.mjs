#!/usr/bin/env node
/**
 * ZevX Store — Supply Chain, Lockfile & Worker Bundle Security Audit
 *
 * Enforces:
 * 1. package-lock.json lockfileVersion === 3 & full sync with package.json.
 * 2. Strict tarball provenance (https://registry.npmjs.org/) & sha512 integrity hashes.
 * 3. Zero deprecated packages and allowlisted install scripts only.
 * 4. License boundary (zero copyleft/missing licenses in production runtime tree).
 * 5. dist/_worker.js self-contained bundle isolation (0 external imports/requires/maps/secrets).
 * 6. Optional --npm-audit triage (0 critical, 0 prod vulns, strict dev-only Puppeteer allowlist).
 */

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const ROOT_DIR = path.resolve(__dirname, "..");

export const ALLOWED_INSTALL_SCRIPTS = new Set([
  "node_modules/esbuild",
  "node_modules/fsevents",
  "node_modules/workerd",
]);

/**
 * Known dev-only transitive advisories under puppeteer-core@^24.43.1 whose
 * affected code paths (@puppeteer/browsers archive download/FTP/chromium-bidi
 * constrained parser) are never invoked by local headless E2E scripts or the
 * production Cloudflare Worker. Any new GHSA or prod exposure fails CI immediately.
 */
export const ALLOWED_DEV_ONLY_ADVISORIES = new Map([
  ["GHSA-c475-qrg2-pj4r", { package: "basic-ftp", chain: "puppeteer-core" }],
  ["GHSA-5pm8-86m8-9m6r", { package: "basic-ftp", chain: "puppeteer-core" }],
  ["GHSA-r4jh-29pc-gfqr", { package: "basic-ftp", chain: "puppeteer-core" }],
  ["GHSA-jmr9-qjv8-65gv", { package: "extract-zip", chain: "puppeteer-core" }],
  ["GHSA-7pqw-9j4j-h8q3", { package: "extract-zip", chain: "puppeteer-core" }],
  ["GHSA-mrhx-c7xc-m3w5", { package: "zod", chain: "puppeteer-core" }],
  ["GHSA-37g9-w8hg-h9qr", { package: "ws", chain: "puppeteer-core" }],
]);

const UNPINNED_SPEC_RE = /^(?:\*|latest|x|next|canary|https?:\/\/|git\+http:\/\/)/i;
const COPYLEFT_RE = /\b(GPL|LGPL|AGPL|SSPL|EUPL|CC-BY-SA)\b/i;

/**
 * Validate package.json & package-lock.json consistency, integrity, and deprecation status.
 */
export function validatePackageLock(pkg, lock) {
  const violations = [];
  if (!pkg || !lock) {
    return { ok: false, violations: ["Missing package.json or package-lock.json payload"] };
  }
  if (lock.lockfileVersion !== 3) {
    violations.push(`Expected lockfileVersion 3, got ${String(lock.lockfileVersion)}`);
  }

  const packages = lock.packages || {};
  const rootEntry = packages[""];
  if (!rootEntry) {
    violations.push("Missing root entry ('') in package-lock.json packages map");
  }

  const depGroups = [
    ["dependencies", pkg.dependencies || {}, rootEntry?.dependencies || {}],
    ["devDependencies", pkg.devDependencies || {}, rootEntry?.devDependencies || {}],
  ];

  for (const [groupName, declared, lockedDeclared] of depGroups) {
    for (const [name, spec] of Object.entries(declared)) {
      if (UNPINNED_SPEC_RE.test(String(spec).trim())) {
        violations.push(`Unsafe unpinned/non-HTTPS specifier for ${groupName}.${name}: ${spec}`);
      }
      if (lockedDeclared[name] !== spec) {
        violations.push(
          `Lockfile drift in ${groupName}.${name}: package.json='${spec}' vs lockfile='${lockedDeclared[name]}'`
        );
      }
      const pkgKey = `node_modules/${name}`;
      if (!packages[pkgKey]) {
        violations.push(`Declared ${groupName} package missing from lockfile: ${pkgKey}`);
      }
    }
  }

  let totalPackages = 0;
  for (const [pkgKey, meta] of Object.entries(packages)) {
    if (!pkgKey) continue;
    totalPackages++;

    if (meta.deprecated) {
      violations.push(`Deprecated package in lockfile (${pkgKey}@${meta.version}): ${meta.deprecated}`);
    }
    if (meta.resolved && !meta.resolved.startsWith("https://registry.npmjs.org/")) {
      violations.push(`Unexpected tarball origin for ${pkgKey}: ${meta.resolved}`);
    }
    if (!meta.link && (!meta.integrity || !String(meta.integrity).startsWith("sha512-"))) {
      violations.push(`Missing sha512 integrity hash on ${pkgKey}`);
    }
  }

  return {
    ok: violations.length === 0,
    violations,
    totalPackages,
  };
}

/**
 * Enforce strict allowlist of lifecycle install scripts in lockfile.
 */
export function validateInstallScripts(lock, allowedSet = ALLOWED_INSTALL_SCRIPTS) {
  const violations = [];
  const discovered = [];

  for (const [pkgKey, meta] of Object.entries(lock?.packages || {})) {
    if (!pkgKey) continue;
    const hasScript =
      meta.hasInstallScript === true ||
      Boolean(meta.scripts?.preinstall || meta.scripts?.install || meta.scripts?.postinstall);

    if (hasScript) {
      discovered.push({
        package: pkgKey,
        version: meta.version || "unknown",
        dev: meta.dev === true,
        optional: meta.optional === true,
      });
      if (!allowedSet.has(pkgKey)) {
        violations.push(`Unauthorized lifecycle install script detected on ${pkgKey}@${meta.version}`);
      }
    }
  }

  return {
    ok: violations.length === 0,
    violations,
    discovered,
  };
}

/**
 * Audit SPDX licenses separately across production (build/runtime) vs dev trees.
 */
export function validateLicenses(lock) {
  const violations = [];
  const prodLicenses = new Map();
  const devLicenses = new Map();
  const devCopyleftNotes = [];

  for (const [pkgKey, meta] of Object.entries(lock?.packages || {})) {
    if (!pkgKey) continue;
    const license = String(meta.license || "").trim();
    if (!license || license === "UNKNOWN") {
      violations.push(`Missing or UNKNOWN license on ${pkgKey}`);
      continue;
    }

    const bucket = meta.dev === true ? devLicenses : prodLicenses;
    bucket.set(license, (bucket.get(license) || 0) + 1);

    if (COPYLEFT_RE.test(license)) {
      if (meta.dev !== true) {
        violations.push(`Copyleft license in production dependency tree: ${pkgKey} (${license})`);
      } else {
        devCopyleftNotes.push(`${pkgKey}@${meta.version} (${license}, optional=${meta.optional === true})`);
      }
    }
  }

  return {
    ok: violations.length === 0,
    violations,
    prodLicenses: Object.fromEntries(prodLicenses),
    devLicenses: Object.fromEntries(devLicenses),
    devCopyleftNotes,
  };
}

/**
 * Verify dist/_worker.js is self-contained (zero external imports, zero maps, zero secrets).
 */
export function validateWorkerBundleIsolation(distWorkerPath) {
  if (!fs.existsSync(distWorkerPath)) {
    return { ok: true, skipped: true, violations: [], warnings: ["dist/_worker.js not built yet"] };
  }

  const content = fs.readFileSync(distWorkerPath, "utf8");
  const violations = [];
  if (Buffer.byteLength(content, "utf8") < 1024) {
    violations.push("dist/_worker.js is suspiciously small (<1KB)");
  }
  if (/(?:^|\n)\s*import\s+[^;]*\bfrom\s*["'][^"']+["']/.test(content)) {
    violations.push("dist/_worker.js contains unbundled static ES import");
  }
  if (/(?:^|\W)require\(\s*["'][^"']+["']\s*\)/.test(content)) {
    violations.push("dist/_worker.js contains external CommonJS require()");
  }
  if (/sourceMappingURL\s*=/.test(content)) {
    violations.push("dist/_worker.js exposes sourceMappingURL");
  }
  if (/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/.test(content)) {
    violations.push("dist/_worker.js contains PEM private key header");
  }

  return {
    ok: violations.length === 0,
    skipped: false,
    violations,
    sizeBytes: Buffer.byteLength(content, "utf8"),
  };
}

/**
 * Evaluate npm audit --json vulnerability map against strict ZevX policy:
 * - Zero critical vulnerabilities anywhere.
 * - Zero production (dev: false) vulnerabilities of any severity.
 * - Any non-allowlisted dev advisory fails the gate immediately.
 */
export function evaluateNpmAuditReport(auditReport, lock, allowlist = ALLOWED_DEV_ONLY_ADVISORIES) {
  const violations = [];
  const allowlistedHits = [];
  const packages = lock?.packages || {};
  const vulns = auditReport?.vulnerabilities || {};
  const counts = auditReport?.metadata?.vulnerabilities || {};

  if ((counts.critical || 0) > 0) {
    violations.push(`Found ${counts.critical} critical vulnerability(ies) in npm audit`);
  }

  for (const [pkgName, entry] of Object.entries(vulns)) {
    const nodePaths = Array.isArray(entry.nodes) && entry.nodes.length > 0
      ? entry.nodes
      : [`node_modules/${pkgName}`];
    const hasProdExposure = nodePaths.some((nodePath) => {
      const lockMeta = packages[nodePath];
      return !lockMeta || lockMeta.dev !== true;
    });

    if (hasProdExposure) {
      violations.push(
        `Production-reachable vulnerability: ${pkgName} (${entry.severity}) via [${nodePaths.join(", ")}]`
      );
      continue;
    }

    const viaObjects = (entry.via || []).filter((v) => v && typeof v === "object");
    for (const advisory of viaObjects) {
      const ghsa = String(advisory.url || "").split("/").pop();
      const allowed = allowlist.get(ghsa);
      const isPuppeteerTree =
        pkgName === "puppeteer-core" ||
        (Array.isArray(entry.effects) &&
          entry.effects.some((eff) => ["puppeteer-core", "@puppeteer/browsers", "chromium-bidi", "proxy-agent", "pac-proxy-agent", "get-uri"].includes(eff)));

      if (!allowed || !isPuppeteerTree) {
        violations.push(
          `Unapproved dev vulnerability ${ghsa || advisory.source} on ${pkgName} (${advisory.severity}): ${advisory.title}`
        );
      } else {
        allowlistedHits.push({
          ghsa,
          package: pkgName,
          severity: advisory.severity,
          cvss: advisory.cvss?.score ?? null,
          title: advisory.title,
        });
      }
    }
  }

  return {
    ok: violations.length === 0,
    violations,
    allowlistedHits,
    counts,
  };
}

function runNpmAuditJson(rootDir) {
  const result =
    process.platform === "win32"
      ? spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", "npm audit --json"], {
          cwd: rootDir,
          encoding: "utf8",
          maxBuffer: 16 * 1024 * 1024,
        })
      : spawnSync("npm", ["audit", "--json"], {
          cwd: rootDir,
          encoding: "utf8",
          maxBuffer: 16 * 1024 * 1024,
        });

  if (!result.stdout || !result.stdout.trim().startsWith("{")) {
    throw new Error(`npm audit --json failed cleanly without JSON output: ${result.stderr || result.error?.message}`);
  }
  const parsed = JSON.parse(result.stdout);
  if (parsed.error) {
    throw new Error(`npm audit registry error (${parsed.error.code || "ERR"}): ${parsed.error.summary || "unknown"}`);
  }
  return parsed;
}

export function runSupplyChainAudit({ rootDir = ROOT_DIR, withNpmAudit = false } = {}) {
  const pkgPath = path.join(rootDir, "package.json");
  const lockPath = path.join(rootDir, "package-lock.json");
  const distWorkerPath = path.join(rootDir, "dist", "_worker.js");

  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  const lock = JSON.parse(fs.readFileSync(lockPath, "utf8"));

  const lockResult = validatePackageLock(pkg, lock);
  const scriptsResult = validateInstallScripts(lock);
  const licenseResult = validateLicenses(lock);
  const bundleResult = validateWorkerBundleIsolation(distWorkerPath);

  let auditResult = { ok: true, skipped: true, violations: [], allowlistedHits: [], counts: {} };
  if (withNpmAudit) {
    const report = runNpmAuditJson(rootDir);
    auditResult = { skipped: false, ...evaluateNpmAuditReport(report, lock) };
  }

  const allViolations = [
    ...lockResult.violations,
    ...scriptsResult.violations,
    ...licenseResult.violations,
    ...bundleResult.violations,
    ...auditResult.violations,
  ];

  return {
    ok: allViolations.length === 0,
    allViolations,
    lockResult,
    scriptsResult,
    licenseResult,
    bundleResult,
    auditResult,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  const withNpmAudit = process.argv.includes("--npm-audit");
  const summary = runSupplyChainAudit({ withNpmAudit });

  console.log("============================================================");
  console.log("  ZEVX STORE — SUPPLY CHAIN & LOCKFILE SECURITY AUDIT");
  console.log("============================================================");
  console.log(`Lockfile packages verified: ${summary.lockResult.totalPackages} (lockfileVersion 3)`);
  console.log(
    `Allowlisted lifecycle scripts (${summary.scriptsResult.discovered.length}): ` +
      summary.scriptsResult.discovered.map((d) => `${d.package}@${d.version}`).join(", ")
  );
  console.log(`Production licenses: ${JSON.stringify(summary.licenseResult.prodLicenses)}`);
  console.log(`Dev optional copyleft prebuilds: ${summary.licenseResult.devCopyleftNotes.length}`);
  console.log(
    summary.bundleResult.skipped
      ? "Worker bundle isolation check: skipped (dist/_worker.js not yet built)"
      : `Worker bundle isolation verified: ${(summary.bundleResult.sizeBytes / 1024).toFixed(1)} KB, 0 external imports`
  );

  if (withNpmAudit) {
    console.log(
      `npm audit counts: ${JSON.stringify(summary.auditResult.counts)} ` +
        `(allowlisted dev-only puppeteer-core advisories: ${summary.auditResult.allowlistedHits.length})`
    );
  }

  if (!summary.ok) {
    console.error("\nFAIL — Supply Chain Policy Violations:");
    for (const v of summary.allViolations) {
      console.error(`  - ${v}`);
    }
    process.exit(1);
  }

  console.log("\nPASS — Zero unauthorized install scripts, lockfile drift, or policy violations.");
  console.log("============================================================");
}
