/**
 * scripts/browser-launcher.js
 * Launch a local Chromium-based browser for visual QA using puppeteer-core
 * (no bundled browser download). Override with CHROME_PATH if needed.
 */
import fs from "node:fs";
import path from "node:path";
import puppeteer from "puppeteer-core";

const STATIC_CANDIDATES = [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/snap/bin/chromium",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
];

const PATH_BINARIES =
  process.platform === "win32"
    ? ["chrome.exe", "msedge.exe", "chromium.exe"]
    : ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"];

/**
 * Resolve executable candidates from CHROME_PATH, fixed OS paths, and PATH entries.
 * Pure filesystem checks only; never spawns shells or downloads browsers.
 */
export function getBrowserCandidates(env = process.env, existsSync = fs.existsSync) {
  const seen = new Set();
  const ordered = [];
  const add = (candidate) => {
    if (!candidate || seen.has(candidate)) return;
    seen.add(candidate);
    ordered.push(candidate);
  };

  if (env.CHROME_PATH) add(env.CHROME_PATH);
  for (const fixed of STATIC_CANDIDATES) add(fixed);

  const pathEnv = env.PATH || "";
  for (const dir of pathEnv.split(path.delimiter).filter(Boolean)) {
    for (const bin of PATH_BINARIES) {
      add(path.join(dir, bin));
    }
  }

  return ordered.filter((p) => {
    try {
      return existsSync(p);
    } catch {
      return false;
    }
  });
}

export function findBrowser(env = process.env, existsSync = fs.existsSync) {
  const found = getBrowserCandidates(env, existsSync)[0];
  if (!found) {
    throw new Error(
      "No Chrome/Chromium/Edge executable found. Set CHROME_PATH or install Chromium/Google Chrome."
    );
  }
  return found;
}

export function launchBrowser() {
  return puppeteer.launch({
    executablePath: findBrowser(),
    headless: true,
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--hide-scrollbars",
    ],
  });
}
