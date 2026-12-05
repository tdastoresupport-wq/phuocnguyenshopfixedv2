#!/usr/bin/env node
/**
 * Phước Nguyễn Store — Safe Cloudflare Pages Deployment Guard
 *
 * Enforces strict preflight checks before running `wrangler pages deploy`:
 * - Rejects dirty working trees (`production` NEVER allows `--allow-dirty`).
 * - Blocks deploying Production from non-`main` branches or stale local commits behind/ahead of `origin/main`.
 * - Enforces `[env.preview]` D1 isolation against Production D1 (`phuoc-nguyen-store-db`).
 * - Uses the current feature branch name for Preview deploys instead of a hardcoded branch.
 * - Verifies `dist/` and `dist/_worker.js` build artifacts exist.
 * - Verifies required Production Pages secret names exist (never prints values).
 */

import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const ROOT_DIR = path.resolve(__dirname, "..");

export const PAGES_PROJECT_NAME = "phuoc-nguyen-store";
export const PRODUCTION_DB_ID = "00000000-0000-4000-8000-000000000101";
export const EXPECTED_PREVIEW_DB_ID = "00000000-0000-4000-8000-000000000102";

/** Read the top-level Pages project from wrangler.toml. */
export function parseWranglerPagesProjectName(wranglerTomlContent) {
  const text = String(wranglerTomlContent || "");
  let inTopLevel = true;
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("[")) {
      inTopLevel = false;
      continue;
    }
    if (inTopLevel && line.startsWith("name")) {
      const separator = line.indexOf("=");
      if (separator < 0) return null;
      return line.slice(separator + 1).trim().replace(/^["']|["']$/g, "");
    }
  }
  return null;
}
export const REQUIRED_PRODUCTION_SECRETS = Object.freeze([
  "KEY_ENCRYPTION_KEY",
  "SEPAY_API_TOKEN",
  "SEPAY_BANK_CODE",
  "SEPAY_BANK_ACCOUNT",
  "SEPAY_BANK_ACCOUNT_NAME",
]);

/**
 * Parse CLI arguments for deploy-pages.mjs.
 * @param {string[]} argv
 */
export function parseArgs(argv = process.argv.slice(2)) {
  const args = {
    env: "",
    dryRun: false,
    allowDirty: false,
    skipRemoteCheck: false,
    cliBranchOverride: null,
  };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--env" && argv[i + 1]) {
      args.env = String(argv[++i]).trim().toLowerCase();
    } else if (token.startsWith("--env=")) {
      args.env = token.slice("--env=".length).trim().toLowerCase();
    } else if (token === "--dry-run") {
      args.dryRun = true;
    } else if (token === "--allow-dirty") {
      args.allowDirty = true;
    } else if (token === "--skip-remote-check") {
      args.skipRemoteCheck = true;
    } else if (token === "--branch" || token === "-b") {
      args.cliBranchOverride = argv[i + 1] ? String(argv[++i]).trim() : "(empty)";
    } else if (token.startsWith("--branch=")) {
      args.cliBranchOverride = token.slice("--branch=".length).trim() || "(empty)";
    }
  }

  return args;
}

/**
 * Extract Production and Preview D1 database IDs from wrangler.toml content.
 * @param {string} wranglerTomlContent
 * @returns {{ productionDbIds: string[], previewDbIds: string[], previewDbId: string | null }}
 */
export function parseWranglerPreviewDbId(wranglerTomlContent) {
  const text = String(wranglerTomlContent || "");
  const productionDbIds = [];
  const previewDbIds = [];
  let currentSection = "";

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;

    const sectionMatch = line.match(/^\[+([^\]]+)\]+$/);
    if (sectionMatch) {
      currentSection = sectionMatch[1].trim();
      continue;
    }

    const dbMatch = line.match(/^database_id\s*=\s*["']([^"']+)["']$/);
    if (!dbMatch) continue;

    const dbId = dbMatch[1].trim();
    if (currentSection === "env.preview.d1_databases") {
      if (!previewDbIds.includes(dbId)) previewDbIds.push(dbId);
    } else if (
      currentSection === "d1_databases" ||
      currentSection === "env.production.d1_databases"
    ) {
      if (!productionDbIds.includes(dbId)) productionDbIds.push(dbId);
    }
  }

  return {
    productionDbIds,
    previewDbIds,
    previewDbId: previewDbIds[0] || null,
  };
}

/**
 * Pure preflight validation engine for Phước Nguyễn Store Cloudflare Pages deployment.
 * @param {Object} params
 */
export function validateDeployPreflight({
  targetEnv,
  currentBranch,
  isDirty = false,
  headSha = "",
  originMainSha = "",
  distExists = false,
  workerBundleExists = false,
  wranglerTomlContent = "",
  allowDirty = false,
  verifiedSecretNames = null,
  cliBranchOverride = null,
}) {
  if (cliBranchOverride !== null && cliBranchOverride !== undefined && String(cliBranchOverride).length > 0) {
    return {
      ok: false,
      code: "CLI_BRANCH_OVERRIDE_FORBIDDEN",
      message: `Manual --branch override ('${cliBranchOverride}') is forbidden. Target branch is derived strictly from Git HEAD and --env.`,
    };
  }

  const normalizedEnv = String(targetEnv || "").trim().toLowerCase();
  if (normalizedEnv !== "production" && normalizedEnv !== "preview") {
    return {
      ok: false,
      code: "INVALID_TARGET_ENV",
      message: `Invalid --env '${targetEnv}'. Expected 'production' or 'preview'.`,
    };
  }

  const branch = String(currentBranch || "").trim();
  const pagesProjectName = parseWranglerPagesProjectName(wranglerTomlContent);
  const { productionDbIds, previewDbIds, previewDbId } = parseWranglerPreviewDbId(wranglerTomlContent);

  if (!pagesProjectName) {
    return {
      ok: false,
      code: "PAGES_PROJECT_NAME_MISSING",
      message: "wrangler.toml is missing a valid top-level Pages project name.",
    };
  }

  if (productionDbIds.length === 0) {
    return {
      ok: false,
      code: "PRODUCTION_DB_MISSING",
      message: "wrangler.toml is missing a Production D1 database_id.",
    };
  }

  if (previewDbIds.length === 0) {
    return {
      ok: false,
      code: "PREVIEW_DB_MISSING",
      message: "wrangler.toml is missing [[env.preview.d1_databases]] database_id.",
    };
  }

  const placeholderDbIds = new Set([
    "00000000-0000-4000-8000-000000000101",
    "00000000-0000-4000-8000-000000000102",
  ]);

  if (previewDbIds.some((id) => productionDbIds.includes(id))) {
    return {
      ok: false,
      code: "PREVIEW_DB_ISOLATION_VIOLATION",
      message: "Preview D1 database_id in wrangler.toml MUST NOT point to Production D1.",
    };
  }

  if (isDirty && !(allowDirty === true && normalizedEnv !== "production")) {
    return {
      ok: false,
      code: "DIRTY_WORKING_TREE",
      message:
        normalizedEnv === "production"
          ? "Working tree is dirty. Production deploys require a clean committed Git tree (--allow-dirty is forbidden for production)."
          : "Working tree is dirty. Commit or stash changes, or pass --allow-dirty for preview testing.",
    };
  }

  if (normalizedEnv === "production") {
    if (branch !== "main") {
      return {
        ok: false,
        code: "PRODUCTION_BRANCH_MISMATCH",
        message: `Blocked Production deploy from non-main branch '${branch || "(detached)"}'. Merge to 'main' first instead of overriding '--branch main'.`,
      };
    }

    if (originMainSha && headSha && headSha !== originMainSha) {
      return {
        ok: false,
        code: "ORIGIN_MAIN_DRIFT",
        message: `Local HEAD (${headSha.slice(0, 7)}) does not match origin/main (${originMainSha.slice(0, 7)}). Push or fast-forward main first.`,
      };
    }

    if (!distExists || !workerBundleExists) {
      return {
        ok: false,
        code: "DIST_ARTIFACT_MISSING",
        message: "Build artifact missing (expected dist/index.html and dist/_worker.js). Run `npm run build` first.",
      };
    }

    if ([...productionDbIds, ...previewDbIds].some((id) => placeholderDbIds.has(id))) {
      return {
        ok: false,
        code: "D1_PLACEHOLDER_ID",
        message: "Replace the template Production and Preview D1 IDs with real customer-owned Cloudflare D1 database IDs before deployment.",
      };
    }

    if (Array.isArray(verifiedSecretNames)) {
      const secretSet = new Set(verifiedSecretNames);
      const missingSecrets = REQUIRED_PRODUCTION_SECRETS.filter((name) => !secretSet.has(name));
      if (missingSecrets.length > 0) {
        return {
          ok: false,
          code: "PRODUCTION_SECRETS_MISSING",
          message: `Missing required Production Pages secrets: ${missingSecrets.join(", ")}.`,
          missingSecrets,
        };
      }
    }

    const deployArgs = ["wrangler", "pages", "deploy", "dist", "--project-name", pagesProjectName, "--branch", "main"];
    return {
      ok: true,
      targetEnv: "production",
      pagesProjectName,
      branch: "main",
      previewDbId,
      commandArgs: deployArgs,
      commandString: `npx ${deployArgs.join(" ")}`,
    };
  }

  // Preview target
  if (!branch || branch === "main" || branch === "HEAD") {
    return {
      ok: false,
      code: "PREVIEW_REQUIRES_FEATURE_BRANCH",
      message: `Preview deployment requires a named feature branch (got '${branch || "(empty)"}'), not 'main' or detached HEAD.`,
    };
  }

    if ([...productionDbIds, ...previewDbIds].some((id) => placeholderDbIds.has(id))) {
      return {
        ok: false,
        code: "D1_PLACEHOLDER_ID",
        message: "Replace the template Production and Preview D1 IDs with real customer-owned Cloudflare D1 database IDs before deployment.",
      };
    }

  if (!distExists || !workerBundleExists) {
    return {
      ok: false,
      code: "DIST_ARTIFACT_MISSING",
      message: "Build artifact missing (expected dist/index.html and dist/_worker.js). Run `npm run build` first.",
    };
  }

  const deployArgs = ["wrangler", "pages", "deploy", "dist", "--project-name", pagesProjectName, "--branch", branch];
  return {
    ok: true,
    targetEnv: "preview",
    pagesProjectName,
    branch,
    previewDbId,
    commandArgs: deployArgs,
    commandString: `npx ${deployArgs.join(" ")}`,
  };
}

function readGitState(rootDir, { skipRemoteCheck = false } = {}) {
  const gitOpts = { cwd: rootDir, encoding: "utf8" };
  const currentBranch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], gitOpts).trim();
  const isDirty = execFileSync("git", ["status", "--porcelain"], gitOpts).trim().length > 0;
  const headSha = execFileSync("git", ["rev-parse", "HEAD"], gitOpts).trim();

  let originMainSha = "";
  if (!skipRemoteCheck) {
    try {
      const lsRemote = execFileSync("git", ["ls-remote", "origin", "refs/heads/main"], gitOpts).trim();
      if (lsRemote) {
        originMainSha = lsRemote.split(/\s+/)[0] || "";
      }
    } catch {
      try {
        originMainSha = execFileSync("git", ["rev-parse", "origin/main"], gitOpts).trim();
      } catch {
        originMainSha = "";
      }
    }
  } else {
    try {
      originMainSha = execFileSync("git", ["rev-parse", "origin/main"], gitOpts).trim();
    } catch {
      originMainSha = "";
    }
  }

  return { currentBranch, isDirty, headSha, originMainSha };
}

function readPagesSecretNames(rootDir, pagesProjectName) {
  const npxBin = process.platform === "win32" ? "npx.cmd" : "npx";
  const res = spawnSync(npxBin, ["wrangler", "pages", "secret", "list", "--project-name", pagesProjectName], {
    cwd: rootDir,
    encoding: "utf8",
    shell: process.platform === "win32",
  });
  if (res.status !== 0) {
    throw new Error("Unable to inspect Cloudflare Pages secrets via wrangler.");
  }
  const combined = `${res.stdout || ""}\n${res.stderr || ""}`;
  return REQUIRED_PRODUCTION_SECRETS.filter((secretName) =>
    new RegExp(`\\b${secretName}\\b`).test(combined)
  );
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const wranglerTomlPath = path.join(ROOT_DIR, "wrangler.toml");
  const wranglerTomlContent = fs.existsSync(wranglerTomlPath)
    ? fs.readFileSync(wranglerTomlPath, "utf8")
    : "";
  const distIndexPath = path.join(ROOT_DIR, "dist", "index.html");
  const distWorkerPath = path.join(ROOT_DIR, "dist", "_worker.js");

  const gitState = readGitState(ROOT_DIR, { skipRemoteCheck: args.skipRemoteCheck });

  let verifiedSecretNames = null;
  if (args.env === "production" && !args.skipRemoteCheck && !args.dryRun) {
    verifiedSecretNames = readPagesSecretNames(ROOT_DIR, parseWranglerPagesProjectName(wranglerTomlContent) || PAGES_PROJECT_NAME);
  }

  const check = validateDeployPreflight({
    targetEnv: args.env,
    currentBranch: gitState.currentBranch,
    isDirty: gitState.isDirty,
    headSha: gitState.headSha,
    originMainSha: gitState.originMainSha,
    distExists: fs.existsSync(distIndexPath),
    workerBundleExists: fs.existsSync(distWorkerPath),
    wranglerTomlContent,
    allowDirty: args.allowDirty,
    verifiedSecretNames,
    cliBranchOverride: args.cliBranchOverride,
  });

  if (!check.ok) {
    console.error(`[DEPLOY GUARD BLOCKED] ${check.code}: ${check.message}`);
    process.exit(1);
  }

  if (args.dryRun) {
    console.log(`[DEPLOY GUARD OK — DRY RUN] Target=${check.targetEnv} Branch=${check.branch}`);
    console.log(`Command: ${check.commandString}`);
    process.exit(0);
  }

  console.log(`[DEPLOY GUARD OK] Executing: ${check.commandString}`);
  const npxBin = process.platform === "win32" ? "npx.cmd" : "npx";
  const deployRes = spawnSync(npxBin, check.commandArgs, {
    cwd: ROOT_DIR,
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  process.exit(deployRes.status ?? 1);
}

const isEntrypoint =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isEntrypoint) {
  main();
}
