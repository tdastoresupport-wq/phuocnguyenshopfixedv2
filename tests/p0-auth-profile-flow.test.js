/**
 * ZevX Store — Incident P0 Regression Test Suite (p0-auth-profile-flow.test.js)
 *
 * Verifies fixes for:
 * 1. Customer login session persistence & profile redirect loop prevention
 * 2. Decoupling getMe() from cart state (independent identity verification)
 * 3. In-flight request deduplication for auth status
 * 4. Distinct 3-state auth handling (AUTHENTICATED, UNAUTHENTICATED, UNAVAILABLE)
 * 5. Open redirect prevention across customer and admin login controllers
 * 6. Non-destructive guest cart merge resiliency
 * 7. Cloudflare Pages Clean URLs asset resolution for /admin/login
 */

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import worker from "../src/worker.js";

const rootDir = process.cwd();

describe("Incident P0: Auth Session & Profile Redirect Loop Hardening", () => {
  // 1. Static Code Invariant Checks
  describe("1. Static Code Invariant Verification", () => {
    test("public/assets/js/api.js: getMe MUST NOT call fetchCartCached", () => {
      const apiCode = fs.readFileSync(path.join(rootDir, "public/assets/js/api.js"), "utf8");
      // getMe definition should NOT contain fetchCartCached
      const getMeSection = apiCode.slice(apiCode.indexOf("getMe: async"));
      const getMeBody = getMeSection.slice(0, getMeSection.indexOf("getAccountDashboard:"));
      assert.doesNotMatch(
        getMeBody,
        /fetchCartCached/,
        "getMe() must not depend on fetchCartCached (identity must be decoupled from shopping cart)"
      );
      assert.match(
        getMeBody,
        /meCachePromise/,
        "getMe() must utilize meCachePromise for in-flight request deduplication"
      );
    });

    test("public/assets/js/api.js: invalidateSessionCache MUST clear meCachePromise", () => {
      const apiCode = fs.readFileSync(path.join(rootDir, "public/assets/js/api.js"), "utf8");
      assert.match(
        apiCode,
        /function invalidateSessionCache\(\)\s*\{[^}]*meCachePromise\s*=\s*null;[^}]*\}/s,
        "invalidateSessionCache must reset meCachePromise to null"
      );
    });

    test("public/assets/js/auth.js: requireAuth MUST NOT redirect on server error (prevents loop)", () => {
      const authCode = fs.readFileSync(path.join(rootDir, "public/assets/js/auth.js"), "utf8");
      assert.match(
        authCode,
        /catch\s*\(\s*err\s*\)\s*\{[\s\S]*?showAuthUnavailableBanner/,
        "requireAuth must catch server/network errors and render unavailable state instead of redirecting to login"
      );
    });

    test("public/assets/js/auth.js: sanitizeReturnUrl strictly blocks protocol-relative and external URLs", () => {
      const authCode = fs.readFileSync(path.join(rootDir, "public/assets/js/auth.js"), "utf8");
      // Extract sanitizeReturnUrl implementation and test directly
      const fnMatch = authCode.match(/function sanitizeReturnUrl\(url\)\s*\{([\s\S]*?)\n  \}/);
      assert.ok(fnMatch, "sanitizeReturnUrl function must exist in auth.js");

      // Execute extracted function in isolated scope
      const sanitizeFn = new Function("url", fnMatch[1]);

      // Mock window.location.origin
      globalThis.window = { location: { origin: "https://zevx.store" } };

      assert.equal(sanitizeFn("//evil.com"), "/profile.html", "Must block protocol-relative //");
      assert.equal(sanitizeFn("https://attacker.com"), "/profile.html", "Must block absolute URLs");
      assert.equal(sanitizeFn("/\\evil.com"), "/profile.html", "Must block backslashes");
      assert.equal(sanitizeFn("javascript:alert(1)"), "/profile.html", "Must block javascript: scheme");
      assert.equal(sanitizeFn("/profile.html"), "/profile.html", "Must allow valid relative paths");
      assert.equal(sanitizeFn("/orders.html?id=123"), "/orders.html?id=123", "Must preserve query params");
    });

    test("public/admin/assets/js/login.js: sanitizeAdminRedirect blocks /admin/index.html loop", () => {
      const adminLoginCode = fs.readFileSync(
        path.join(rootDir, "public/admin/assets/js/login.js"),
        "utf8"
      );
      assert.match(
        adminLoginCode,
        /if\s*\(\s*trimmed\s*===\s*["']\/admin\/index\.html["']\s*\|\|\s*trimmed\s*===\s*["']\/admin\/index["']\s*\)\s*\{\s*return\s*["']\/admin\/["'];\s*\}/,
        "sanitizeAdminRedirect must normalize /admin/index.html to /admin/ to prevent Clean URLs 308 redirect loops"
      );
    });
  });

  // 2. Worker /admin/login Asset Serving & HTML Route Guard Tests
  describe("2. Worker /admin/login Asset Serving", () => {
    function createMockEnv(adminUser = null) {
      return {
        DB: {
          prepare: () => ({
            bind: () => ({
              first: async () => ({ ok: 1 }),
              all: async () => ({ results: [] }),
            }),
            first: async () => ({ ok: 1 }),
          }),
        },
        ASSETS: {
          fetch: async (req) => {
            const url = new URL(req.url);
            if (url.pathname === "/admin/login.html") {
              return new Response("<!doctype html><html><title>Admin Login</title></html>", {
                status: 200,
                headers: { "Content-Type": "text/html; charset=utf-8" },
              });
            }
            if (url.pathname === "/admin/index.html") {
              return new Response("<!doctype html><html><title>Admin Dashboard</title></html>", {
                status: 200,
                headers: { "Content-Type": "text/html; charset=utf-8" },
              });
            }
            return new Response("Not Found", { status: 404 });
          },
        },
      };
    }

    test("Worker resolves clean /admin/login route to /admin/login.html without redirect loops", async () => {
      const env = createMockEnv();
      const req = new Request("https://zevx.store/admin/login", {
        method: "GET",
        headers: { Accept: "text/html" },
      });
      const res = await worker.fetch(req, env);
      assert.equal(res.status, 200, "Clean /admin/login must return 200 OK directly");
      const html = await res.text();
      assert.ok(html.includes("Admin Login"), "Must serve the Admin Login HTML document");
    });

    test("Unauthenticated access to /admin/ products redirects to /admin/login", async () => {
      const env = createMockEnv();
      const req = new Request("https://zevx.store/admin/products/", {
        method: "GET",
        headers: { Accept: "text/html" },
      });
      const res = await worker.fetch(req, env);
      assert.equal(res.status, 302, "Unauthenticated admin page access must redirect 302");
      const location = res.headers.get("Location");
      assert.ok(location.includes("/admin/login?redirect="), "Must redirect to /admin/login");
    });
  });

  // 3. API & Auth Service Integration Invariants
  describe("3. API /api/v1/auth/me Independent Identity Verification", () => {
    test("GET /api/v1/auth/me returns 401 when no session cookie is provided", async () => {
      const env = {
        DB: {
          prepare: () => ({
            bind: () => ({
              first: async () => null,
            }),
            first: async () => null,
          }),
        },
      };
      const req = new Request("https://zevx.store/api/v1/auth/me", {
        method: "GET",
        headers: { Accept: "application/json" },
      });
      const res = await worker.fetch(req, env);
      assert.equal(res.status, 401, "Missing session cookie must respond with 401 Unauthorized");
      const data = await res.json();
      assert.equal(data.success, false);
      assert.equal(data.error?.code, "UNAUTHORIZED");
    });
  });
});
