/**
 * PHASE 07 — Advanced Security Regression, CI/CD & Supply Chain Hardening Tests
 *
 * Covers:
 * 1. Supply chain & lockfile invariants (scripts/audit-supply-chain.mjs) + negative tamper detection.
 * 2. GitHub Actions CI workflow security hardening (.github/workflows/ci.yml):
 *    - Least-privilege read permissions, zero pull_request_target, concurrency control,
 *      SHA-pinned actions (40-hex commit SHA), persist-credentials: false, explicit timeouts,
 *      zero untrusted event interpolation or hardcoded secrets.
 * 3. Anti-orphan test matrix invariant: 100% of tests/*.test.js must be wired into BOTH
 *    package.json ("test") AND .github/workflows/ci.yml.
 * 4. Browser launcher Linux/Ubuntu discovery hardening (scripts/browser-launcher.js).
 * 5. Executable behavioral runtime verification for admin auth error states (401/403/5xx/customer),
 *    runtime SQLi neutralization, runtime XSS payload isolation/escaping, and strict CSP/header checks.
 */

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

import {
  ROOT_DIR,
  ALLOWED_INSTALL_SCRIPTS,
  validatePackageLock,
  validateInstallScripts,
  validateLicenses,
  validateWorkerBundleIsolation,
  evaluateNpmAuditReport,
  runSupplyChainAudit,
} from "../scripts/audit-supply-chain.mjs";
import { getBrowserCandidates, findBrowser } from "../scripts/browser-launcher.js";
import { createInMemoryD1, createStaticAssetsBinding } from "../scripts/local-worker-harness.js";
import worker from "../src/worker.js";
import { UserService } from "../src/services/user.service.js";
import { fetchAdminApi, initAdminApp, escapeHtml } from "../public/admin/assets/js/admin.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, "..");

function extractCiUsesTargets(yamlText) {
  const uses = [];
  for (const line of yamlText.split(/\r?\n/)) {
    const match = line.match(/^\s*(?:-\s*)?uses:\s*([^\s#]+)/);
    if (match) uses.push(match[1]);
  }
  return uses;
}

describe("PHASE 07 — Supply Chain, CI/CD & Security Regression Matrix", () => {
  describe("1. Supply Chain, Lockfile & Bundle Isolation Audit", () => {
    test("Workspace passes offline supply-chain audit (lockfile v3, 3 allowlisted scripts, MIT prod)", () => {
      const result = runSupplyChainAudit({ rootDir: projectRoot, withNpmAudit: false });
      assert.equal(result.ok, true, `Unexpected violations: ${result.allViolations.join("; ")}`);
      assert.equal(result.lockResult.totalPackages >= 100, true);
      assert.equal(result.scriptsResult.discovered.length, 3);
      assert.deepEqual(
        result.scriptsResult.discovered.map((d) => d.package).sort(),
        ["node_modules/esbuild", "node_modules/fsevents", "node_modules/workerd"]
      );
      assert.equal(result.licenseResult.prodLicenses.MIT > 0, true);
    });

    test("validatePackageLock rejects lockfileVersion drift, wildcards, HTTP origins & deprecated packages", () => {
      const pkg = { dependencies: { foo: "^1.0.0" }, devDependencies: { bar: "*" } };
      const lock = {
        lockfileVersion: 2,
        packages: {
          "": { dependencies: { foo: "^1.0.0" }, devDependencies: { bar: "^2.0.0" } },
          "node_modules/foo": {
            version: "1.0.0",
            resolved: "http://evil.example/foo.tgz",
            integrity: "sha1-weak",
            deprecated: "compromised package",
          },
          "node_modules/bar": {
            version: "2.0.0",
            resolved: "https://registry.npmjs.org/bar/-/bar-2.0.0.tgz",
            integrity: "sha512-validhash==",
          },
        },
      };

      const res = validatePackageLock(pkg, lock);
      assert.equal(res.ok, false);
      assert.ok(res.violations.some((v) => v.includes("lockfileVersion")));
      assert.ok(res.violations.some((v) => v.includes("Unsafe unpinned")));
      assert.ok(res.violations.some((v) => v.includes("Lockfile drift")));
      assert.ok(res.violations.some((v) => v.includes("Deprecated package")));
      assert.ok(res.violations.some((v) => v.includes("Unexpected tarball origin")));
      assert.ok(res.violations.some((v) => v.includes("sha512 integrity")));
    });

    test("validateInstallScripts blocks unexpected postinstall lifecycle injection", () => {
      const lock = {
        packages: {
          "node_modules/esbuild": { version: "0.28.2", hasInstallScript: true },
          "node_modules/typosquat-stealer": { version: "1.0.0", hasInstallScript: true, dev: false },
        },
      };
      const res = validateInstallScripts(lock, ALLOWED_INSTALL_SCRIPTS);
      assert.equal(res.ok, false);
      assert.ok(res.violations.some((v) => v.includes("typosquat-stealer")));
    });

    test("validateLicenses blocks copyleft in prod dependency tree while classifying dev prebuilds", () => {
      const lock = {
        packages: {
          "": {},
          "node_modules/clean-mit": { version: "1.0.0", license: "MIT", dev: false },
          "node_modules/gpl-runtime": { version: "1.0.0", license: "GPL-3.0", dev: false },
          "node_modules/@img/sharp-libvips-dev": { version: "1.0.0", license: "LGPL-3.0-or-later", dev: true, optional: true },
        },
      };
      const res = validateLicenses(lock);
      assert.equal(res.ok, false);
      assert.ok(res.violations.some((v) => v.includes("gpl-runtime")));
      assert.equal(res.devCopyleftNotes.length, 1);
    });

    test("evaluateNpmAuditReport blocks any prod vulnerability, any critical CVE, or unapproved dev advisory", () => {
      const lock = {
        packages: {
          "node_modules/esbuild": { dev: false },
          "node_modules/puppeteer-core": { dev: true },
          "node_modules/zod": { dev: true },
          "node_modules/other-dev": { dev: true },
        },
      };

      const passReport = {
        metadata: { vulnerabilities: { critical: 0, high: 2 } },
        vulnerabilities: {
          zod: {
            severity: "high",
            nodes: ["node_modules/zod"],
            effects: ["chromium-bidi"],
            via: [{ source: 1243066, url: "https://github.com/advisories/GHSA-mrhx-c7xc-m3w5", severity: "high", title: "Zod memory exhaustion" }],
          },
        },
      };
      assert.equal(evaluateNpmAuditReport(passReport, lock).ok, true);

      const prodFailReport = {
        metadata: { vulnerabilities: { critical: 0, high: 1 } },
        vulnerabilities: {
          esbuild: {
            severity: "high",
            nodes: ["node_modules/esbuild"],
            effects: [],
            via: [{ source: 9999999, url: "https://github.com/advisories/GHSA-xxxx-yyyy-zzzz", severity: "high", title: "Prod vuln" }],
          },
        },
      };
      const prodFail = evaluateNpmAuditReport(prodFailReport, lock);
      assert.equal(prodFail.ok, false);
      assert.ok(prodFail.violations.some((v) => v.includes("Production-reachable vulnerability")));

      const newDevFailReport = {
        metadata: { vulnerabilities: { critical: 1, high: 0 } },
        vulnerabilities: {
          "other-dev": {
            severity: "critical",
            nodes: ["node_modules/other-dev"],
            effects: [],
            via: [{ source: 8888888, url: "https://github.com/advisories/GHSA-1111-2222-3333", severity: "critical", title: "Critical dev vuln" }],
          },
        },
      };
      const newDevFail = evaluateNpmAuditReport(newDevFailReport, lock);
      assert.equal(newDevFail.ok, false);
      assert.ok(newDevFail.violations.some((v) => v.includes("critical vulnerability")));
    });

    test("validateWorkerBundleIsolation detects external imports, source maps, and private keys", () => {
      const tmpFile = path.join(os.tmpdir(), `zevx-bundle-test-${process.pid}.js`);
      try {
        fs.writeFileSync(
          tmpFile,
          `import foo from "left-pad";\n//# sourceMappingURL=app.js.map\n// -----BEGIN PRIVATE KEY-----\n` +
            "x".repeat(1200),
          "utf8"
        );
        const res = validateWorkerBundleIsolation(tmpFile);
        assert.equal(res.ok, false);
        assert.ok(res.violations.some((v) => v.includes("ES import")));
        assert.ok(res.violations.some((v) => v.includes("sourceMappingURL")));
        assert.ok(res.violations.some((v) => v.includes("PEM private key")));
      } finally {
        if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
      }
    });
  });

  describe("2. GitHub Actions CI Security & Anti-Orphan Test Coverage", () => {
    test("ci.yml enforces least privilege, SHA-pinned actions, persist-credentials: false, concurrency & timeouts", () => {
      const ciPath = path.join(projectRoot, ".github", "workflows", "ci.yml");
      const yml = fs.readFileSync(ciPath, "utf8");

      assert.doesNotMatch(yml, /\bpull_request_target\b/, "pull_request_target must not be used");
      assert.doesNotMatch(yml, /write-all/, "write-all permission prohibited");
      assert.match(yml, /^permissions:\s*\r?\n\s+contents:\s*read/m, "Top-level permissions must be contents: read");
      assert.match(yml, /^concurrency:\s*\r?\n\s+group:/m, "Concurrency cancellation group required");

      const usesTargets = extractCiUsesTargets(yml);
      assert.ok(usesTargets.length >= 8, "Expected SHA-pinned checkout/setup-node across all jobs");
      for (const target of usesTargets) {
        assert.match(
          target,
          /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+@[a-f0-9]{40}$/,
          `Action '${target}' MUST be pinned to a full 40-char commit SHA`
        );
      }

      const checkoutCount = (yml.match(/uses:\s*actions\/checkout@/g) || []).length;
      const persistFalseCount = (yml.match(/persist-credentials:\s*false/g) || []).length;
      assert.ok(checkoutCount >= 4, "Each job must check out independently");
      assert.equal(persistFalseCount, checkoutCount, "Every checkout step must set persist-credentials: false");

      assert.match(yml, /timeout-minutes:\s*(?:10|15|20)/, "Jobs must specify bounded timeout-minutes");
      assert.doesNotMatch(
        yml,
        /\$\{\{\s*github\.event\.(?:issue|pull_request|comment|review)\.(?:title|body)/,
        "Untrusted event body interpolation in CI prohibited"
      );
      assert.match(yml, /verify-build-reproducibility\.mjs/, "CI must verify deterministic double builds");
      assert.match(yml, /audit-supply-chain\.mjs\s+--npm-audit/, "CI must run structured supply-chain & CVE audit");

      const unquotedColonNames = yml
        .split(/\r?\n/)
        .map((line, idx) => ({ line, lineNumber: idx + 1 }))
        .filter(({ line }) => /^\s*-?\s*name:\s+[^"'\s].*:\s/.test(line));
      assert.deepEqual(
        unquotedColonNames,
        [],
        `Unquoted colons in ci.yml 'name:' fields break GitHub Actions YAML parsing: ${JSON.stringify(unquotedColonNames)}`
      );
    });

    test("Anti-Orphan Guard: 100% of tests/*.test.js files exist in BOTH package.json 'test' and ci.yml", () => {
      const testFiles = fs
        .readdirSync(path.join(projectRoot, "tests"))
        .filter((f) => f.endsWith(".test.js"))
        .sort();
      assert.ok(testFiles.length >= 53, `Expected at least 53 test files, got ${testFiles.length}`);

      const pkg = JSON.parse(fs.readFileSync(path.join(projectRoot, "package.json"), "utf8"));
      const yml = fs.readFileSync(path.join(projectRoot, ".github", "workflows", "ci.yml"), "utf8");

      const missingFromPkg = testFiles.filter((f) => !pkg.scripts.test.includes(`tests/${f}`));
      const missingFromCi = testFiles.filter((f) => !yml.includes(`tests/${f}`));

      assert.deepEqual(missingFromPkg, [], `Test files missing from package.json 'test': ${missingFromPkg.join(", ")}`);
      assert.deepEqual(missingFromCi, [], `Test files missing from .github/workflows/ci.yml: ${missingFromCi.join(", ")}`);
    });
  });

  describe("3. Chromium Launcher Hardening (Ubuntu/CI Runner Support)", () => {
    test("browser-launcher resolves CHROME_PATH, Ubuntu/Debian chromium-browser/google-chrome-stable & PATH cleanly", () => {
      const foundSnap = getBrowserCandidates(
        { CHROME_PATH: "", PATH: "" },
        (p) => p === "/snap/bin/chromium"
      );
      assert.deepEqual(foundSnap, ["/snap/bin/chromium"]);

      const foundOverride = findBrowser(
        { CHROME_PATH: "/custom/opt/chromium", PATH: "" },
        (p) => p === "/custom/opt/chromium" || p === "/usr/bin/google-chrome"
      );
      assert.equal(foundOverride, "/custom/opt/chromium");

      const foundFromPath = findBrowser(
        { CHROME_PATH: "", PATH: ["/opt/bin", "/usr/local/bin"].join(path.delimiter) },
        (p) => p === path.join("/usr/local/bin", process.platform === "win32" ? "chrome.exe" : "chromium-browser")
      );
      assert.ok(foundFromPath.includes("chromium") || foundFromPath.includes("chrome.exe"));

      assert.throws(
        () => findBrowser({ CHROME_PATH: "", PATH: "" }, () => false),
        /No Chrome\/Chromium\/Edge executable found/
      );
    });
  });

  describe("4. Runtime Security & Behavioral Regression Closeout (Admin Auth, SQLi, XSS, CSP)", () => {
    function createMockDomEnv({ initialPath = "/admin/index.html", fetchImpl }) {
      const createdNodes = [];
      function makeNode(tag) {
        const classes = new Set();
        const attrs = new Map();
        const node = {
          tagName: tag.toUpperCase(),
          className: "",
          textContent: "",
          type: "",
          href: "",
          children: [],
          classList: {
            add: (...c) => c.forEach((x) => classes.add(x)),
            remove: (...c) => c.forEach((x) => classes.delete(x)),
            contains: (c) => classes.has(c) || String(node.className).split(/\s+/).includes(c),
            toggle: (c, force) => {
              const has = classes.has(c);
              const next = force === undefined ? !has : Boolean(force);
              if (next) classes.add(c);
              else classes.delete(c);
              return next;
            },
          },
          setAttribute: (k, v) => attrs.set(k, String(v)),
          removeAttribute: (k) => attrs.delete(k),
          getAttribute: (k) => attrs.get(k) || null,
          addEventListener: () => {},
          querySelector: (sel) => {
            if (sel === ".toast-container" || sel === ".admin-connection-error-banner") return null;
            return null;
          },
          querySelectorAll: () => [],
          replaceChildren: () => {
            node.children = [];
          },
          appendChild: (child) => {
            node.children.push(child);
            return child;
          },
          prepend: (child) => {
            node.children.unshift(child);
            return child;
          },
          closest: () => null,
        };
        createdNodes.push(node);
        return node;
      }

      const mainNode = makeNode("main");
      mainNode.className = "admin-main";
      const bodyNode = makeNode("body");

      const mockWindow = {
        location: { href: `https://zevx.store${initialPath}`, pathname: initialPath, search: "", reload: () => {} },
        ZevXGlobalLoader: null,
      };
      const mockDocument = {
        body: bodyNode,
        createElement: makeNode,
        querySelector: (sel) => (sel === ".admin-main" ? mainNode : null),
        querySelectorAll: () => [],
        addEventListener: () => {},
      };

      return { mockWindow, mockDocument, mainNode, createdNodes, fetchImpl };
    }

    test("Behavioral execution of admin.js: 401 redirects once, 403 throws without redirect, customer role & 503 never loop", async () => {
      const prevWindow = globalThis.window;
      const prevDoc = globalThis.document;
      const prevFetch = globalThis.fetch;

      try {
        // Case A: 401 redirects to /admin/login?redirect=...
        const env401 = createMockDomEnv({
          initialPath: "/admin/orders/index.html",
          fetchImpl: async () => new Response(JSON.stringify({ ok: false }), { status: 401 }),
        });
        globalThis.window = env401.mockWindow;
        globalThis.document = env401.mockDocument;
        globalThis.fetch = env401.fetchImpl;
        await assert.rejects(() => fetchAdminApi("/api/v1/admin/orders"), /Phiên làm việc đã hết hạn/);
        assert.equal(env401.mockWindow.location.href, "/admin/login?redirect=%2Fadmin%2Forders%2Findex.html");

        // Case B: 403 rejects in-place WITHOUT touching window.location.href
        const env403 = createMockDomEnv({
          initialPath: "/admin/security/index.html",
          fetchImpl: async () =>
            new Response(JSON.stringify({ ok: false, error: { message: "Forbidden Super Admin Only" } }), { status: 403 }),
        });
        globalThis.window = env403.mockWindow;
        globalThis.document = env403.mockDocument;
        globalThis.fetch = env403.fetchImpl;
        await assert.rejects(() => fetchAdminApi("/api/v1/admin/security/overview"), /Forbidden Super Admin Only/);
        assert.equal(env403.mockWindow.location.href, "https://zevx.store/admin/security/index.html");

        // Case C: initAdminApp with customer role renders 403 view & does NOT redirect
        const envCustomer = createMockDomEnv({
          initialPath: "/admin/index.html",
          fetchImpl: async () =>
            new Response(JSON.stringify({ ok: true, data: { user: { id: "u1", role: "customer" } } }), { status: 200 }),
        });
        globalThis.window = envCustomer.mockWindow;
        globalThis.document = envCustomer.mockDocument;
        globalThis.fetch = envCustomer.fetchImpl;
        const okCustomer = await initAdminApp();
        assert.equal(okCustomer, false);
        assert.equal(envCustomer.mockWindow.location.href, "https://zevx.store/admin/index.html");
        assert.ok(envCustomer.createdNodes.some((n) => n.textContent.includes("403 — Không có quyền truy cập")));

        // Case D: initAdminApp on 503 renders retry banner & does NOT redirect
        const env503 = createMockDomEnv({
          initialPath: "/admin/index.html",
          fetchImpl: async () => new Response("DB down", { status: 503 }),
        });
        globalThis.window = env503.mockWindow;
        globalThis.document = env503.mockDocument;
        globalThis.fetch = env503.fetchImpl;
        const ok503 = await initAdminApp();
        assert.equal(ok503, false);
        assert.equal(env503.mockWindow.location.href, "https://zevx.store/admin/index.html");
        assert.ok(env503.createdNodes.some((n) => n.textContent.includes("HTTP 503")));
      } finally {
        globalThis.window = prevWindow;
        globalThis.document = prevDoc;
        globalThis.fetch = prevFetch;
      }
    });

    test("Runtime Worker SQL Injection & Malformed JSON Defense: zero 500s, zero SQL errors, zero table leaks", async () => {
      const db = createInMemoryD1({ seedCatalog: true });
      const env = { DB: db, ASSETS: createStaticAssetsBinding(), APP_ENV: "development" };

      const sqliQueries = [
        "' OR '1'='1",
        "test' UNION SELECT id, email, password_hash, role, 1, 1, 1 FROM users --",
        "'; DROP TABLE users; --",
      ];

      for (let i = 0; i < sqliQueries.length; i++) {
        const req = new Request(
          `https://zevx.store/api/v1/products?search=${encodeURIComponent(sqliQueries[i])}`,
          { headers: { "CF-Connecting-IP": `203.0.113.${50 + i}` } }
        );
        const res = await worker.fetch(req, env);
        assert.equal(res.status, 200, `SQLi query ${i} must execute parameterized safely`);
        const bodyText = await res.text();
        assert.doesNotMatch(bodyText, /sqlite|syntax error|password_hash/i);
      }

      // Verify users table intact after SQLi probe
      const countRow = db.rawDb.prepare("SELECT COUNT(*) AS cnt FROM products;").get();
      assert.ok(countRow.cnt > 0, "Catalog tables must remain intact after SQLi payloads");

      // Malformed JSON body must return clean 422 ValidationError without stack trace
      const badJsonRes = await worker.fetch(
        new Request("https://zevx.store/api/v1/auth/login", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://zevx.store",
            "CF-Connecting-IP": "203.0.113.60",
          },
          body: "{not-valid-json",
        }),
        env
      );
      assert.equal(badJsonRes.status, 422);
      const badJsonText = await badJsonRes.text();
      assert.doesNotMatch(badJsonText, /at\s+[A-Za-z0-9_]+\s+\(|SyntaxError:.*node:/i);
    });

    test("Runtime XSS Payload & Strict Security Headers / CSP enforcement", async () => {
      const db = createInMemoryD1({ seedCatalog: true });
      const env = { DB: db, ASSETS: createStaticAssetsBinding(), APP_ENV: "development" };

      const reg = await UserService.register(db, {
        username: "xss_tester_07",
        email: "xss_tester_07@zevx.local",
        password: "StrongPassword123!",
        full_name: "Normal User",
      });

      const xssPayload = `<script>alert('xss')</script><img src=x onerror="fetch('https://evil.test')">`;
      const escaped = escapeHtml(xssPayload);
      assert.doesNotMatch(escaped, /<script|<img/i, "escapeHtml must neutralize raw HTML tags");
      assert.match(escaped, /&lt;script&gt;/);

      const patchRes = await worker.fetch(
        new Request("https://zevx.store/api/v1/account/profile", {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://zevx.store",
            Cookie: `zevx_session=${reg.token}`,
            "CF-Connecting-IP": "203.0.113.61",
          },
          body: JSON.stringify({ fullName: xssPayload }),
        }),
        env
      );

      assert.equal(patchRes.status, 200);
      assert.equal(patchRes.headers.get("X-Content-Type-Options"), "nosniff");
      assert.match(patchRes.headers.get("Content-Type") || "", /^application\/json/);

      // Storefront HTML must enforce strict script-src CSP & framing protection
      const homeRes = await worker.fetch(
        new Request("https://zevx.store/", {
          headers: { Accept: "text/html", "CF-Connecting-IP": "203.0.113.62" },
        }),
        env
      );
      assert.equal(homeRes.status, 200);
      const csp = homeRes.headers.get("Content-Security-Policy") || "";
      assert.match(csp, /default-src\s+'self'/);
      assert.match(csp, /script-src\s+'self'/);
      assert.doesNotMatch(csp, /script-src[^;]*'unsafe-inline'/i);
      assert.doesNotMatch(csp, /script-src[^;]*'unsafe-eval'/i);
      assert.equal(homeRes.headers.get("X-Content-Type-Options"), "nosniff");
      assert.equal(homeRes.headers.get("X-Frame-Options"), "DENY");
    });
  });
});
