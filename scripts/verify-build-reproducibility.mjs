#!/usr/bin/env node
/**
 * ZevX Store — Production Build Reproducibility Verifier
 *
 * Runs two consecutive clean production builds and hashes every generated
 * output file under dist/ using SHA-256 to guarantee bit-for-bit determinism.
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { DIST_DIR, runBuildPipeline } from "./build-frontend.js";

const __filename = fileURLToPath(import.meta.url);

function hashDirectoryTree(dir, baseDir = dir) {
  const hashes = new Map();
  if (!fs.existsSync(dir)) return hashes;

  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name)
  );
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      for (const [k, v] of hashDirectoryTree(fullPath, baseDir)) {
        hashes.set(k, v);
      }
    } else if (entry.isFile()) {
      const rel = path.relative(baseDir, fullPath).replace(/\\/g, "/");
      const sha256 = crypto.createHash("sha256").update(fs.readFileSync(fullPath)).digest("hex");
      hashes.set(rel, sha256);
    }
  }
  return hashes;
}

export function verifyBuildReproducibility() {
  runBuildPipeline({ dryRun: false });
  const buildOne = hashDirectoryTree(DIST_DIR);

  runBuildPipeline({ dryRun: false });
  const buildTwo = hashDirectoryTree(DIST_DIR);

  const nonDeterministicFiles = [];
  const allKeys = new Set([...buildOne.keys(), ...buildTwo.keys()]);
  for (const key of allKeys) {
    if (buildOne.get(key) !== buildTwo.get(key)) {
      nonDeterministicFiles.push(key);
    }
  }

  const workerHash = buildTwo.get("_worker.js") || null;
  if (!workerHash) {
    throw new Error("Reproducibility check failed: dist/_worker.js missing after build");
  }

  return {
    ok: nonDeterministicFiles.length === 0,
    totalFiles: buildTwo.size,
    workerSha256: workerHash,
    nonDeterministicFiles,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  const result = verifyBuildReproducibility();
  console.log("============================================================");
  console.log("  ZEVX STORE — BUILD REPRODUCIBILITY VERIFICATION");
  console.log("============================================================");
  console.log(`Total dist/ files hashed: ${result.totalFiles}`);
  console.log(`dist/_worker.js SHA-256:  ${result.workerSha256}`);
  if (!result.ok) {
    console.error("FAIL — Non-deterministic build output files:", result.nonDeterministicFiles);
    process.exit(1);
  }
  console.log("PASS — Bit-for-bit reproducible production build across repeated runs.");
  console.log("============================================================");
}
