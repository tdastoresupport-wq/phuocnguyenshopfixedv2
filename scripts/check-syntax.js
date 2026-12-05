#!/usr/bin/env node
/**
 * ZevX Store V2 — Comprehensive Syntax Checker
 *
 * Verifies syntax of EVERY JavaScript file across core project directories:
 * - src/
 * - public/
 * - tests/
 * - scripts/
 *
 * Unlike 'node --check file1 file2 ...' which only parses the first argument,
 * this runner executes an individual AST syntax parse (node --check) per file
 * and fails immediately if any file contains syntax errors.
 */

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");

const TARGET_DIRECTORIES = ["src", "public", "tests", "scripts"];
const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  ".wrangler",
  "dist",
  "build",
  "coverage",
]);

/**
 * Recursively collects all .js and .mjs files in a directory.
 * @param {string} dir
 * @returns {string[]}
 */
function collectJsFiles(dir) {
  const results = [];
  if (!fs.existsSync(dir)) return results;

  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (!IGNORED_DIRS.has(entry.name)) {
        results.push(...collectJsFiles(path.join(dir, entry.name)));
      }
    } else if (entry.isFile()) {
      if (entry.name.endsWith(".js") || entry.name.endsWith(".mjs")) {
        results.push(path.join(dir, entry.name));
      }
    }
  }
  return results;
}

function main() {
  const allFiles = [];
  for (const target of TARGET_DIRECTORIES) {
    const targetPath = path.join(ROOT_DIR, target);
    allFiles.push(...collectJsFiles(targetPath));
  }

  // Sort files for deterministic execution order
  allFiles.sort();

  console.log(`============================================================`);
  console.log(`  ZEVX STORE V2 — EXHAUSTIVE JAVASCRIPT SYNTAX CHECK`);
  console.log(`============================================================`);
  console.log(`Scanning targets: ${TARGET_DIRECTORIES.join(", ")}`);
  console.log(`Total files discovered: ${allFiles.length}`);

  let failedCount = 0;
  const errors = [];

  for (const file of allFiles) {
    const relativePath = path.relative(ROOT_DIR, file).replace(/\\/g, "/");
    const result = spawnSync(process.execPath, ["--check", file], {
      encoding: "utf8",
    });

    if (result.status !== 0) {
      failedCount++;
      errors.push({
        file: relativePath,
        stderr: result.stderr.trim(),
      });
      console.error(`  ✖ FAIL: ${relativePath}`);
    }
  }

  if (failedCount > 0) {
    console.error(`\n------------------------------------------------------------`);
    console.error(`SYNTAX CHECK FAILED: ${failedCount} file(s) with syntax errors.`);
    console.error(`------------------------------------------------------------`);
    for (const err of errors) {
      console.error(`\n[${err.file}]:\n${err.stderr}`);
    }
    process.exit(1);
  }

  console.log(`✔ All ${allFiles.length} JavaScript files parsed and validated successfully.`);
  console.log(`============================================================\n`);
  process.exit(0);
}

main();
