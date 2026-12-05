/**
 * ZevX Store — Incident P0 Regression Test: Admin Cloudflare Pages Clean URLs & Redirect Hardening
 * File: tests/p0-admin-pages-redirect.test.js
 *
 * Verifies that:
 * 1. Cloudflare Pages Clean URLs does NOT cause infinite redirect loop on /admin/login
 * 2. Unauthenticated access to /admin/* redirects to /admin/login exactly once
 * 3. Authenticated admin access to /admin/ opens dashboard with HTTP 200
 * 4. Customer role gets 403 Forbidden without redirecting to login
 * 5. Direct .html access is canonicalized cleanly in exactly 1 hop
 * 6. Upstream self-redirect loops are intercepted and broken safely
 */

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import worker from "../src/worker.js";

const rootDir = process.cwd();

/**
 * Creates a mock ASSETS binding that faithfully simulates Cloudflare Pages Asset Service
 * with Clean URLs and Canonical Redirect behavior.
 */
function createPagesAssetServiceMock() {
  return {
    async fetch(req) {
      const url = new URL(req.url);
      const pathname = url.pathname;

      // 1. Pages Clean URLs: If requesting .html (except index.html), issue 308 to clean URL
      if (pathname.endsWith(".html") && !pathname.endsWith("/index.html") && pathname !== "/index.html") {
        const cleanPath = pathname.replace(/\.html$/, "");
        return new Response(null, {
          status: 308,
          headers: {
            Location: cleanPath + url.search,
            "Content-Type": "text/html; charset=utf-8",
          },
        });
      }

      // 2. Pages Clean URLs: If requesting /index.html, issue 308 to directory slash
      if (pathname.endsWith("/index.html")) {
        const dirPath = pathname.replace(/index\.html$/, "");
        return new Response(null, {
          status: 308,
          headers: {
            Location: dirPath + url.search,
            "Content-Type": "text/html; charset=utf-8",
          },
        });
      }
      if (pathname === "/index.html") {
        return new Response(null, {
          status: 308,
          headers: {
            Location: "/" + url.search,
            "Content-Type": "text/html; charset=utf-8",
          },
        });
      }

      // 3. Resolve file on disk
      let relPath = pathname.replace(/^\/+/, "");

      // If directory request (ending with /), check index.html
      if (pathname.endsWith("/")) {
        const indexPath = path.join(rootDir, "public", relPath, "index.html");
        if (fs.existsSync(indexPath) && fs.statSync(indexPath).isFile()) {
          const content = fs.readFileSync(indexPath, "utf8");
          return new Response(content, {
            status: 200,
            headers: { "Content-Type": "text/html; charset=utf-8" },
          });
        }
      }

      // If clean URL, check if .html file exists
      const directPath = path.join(rootDir, "public", relPath);
      if (fs.existsSync(directPath) && fs.statSync(directPath).isFile()) {
        const content = fs.readFileSync(directPath);
        const ext = path.extname(directPath).toLowerCase();
        const ct = ext === ".svg" ? "image/svg+xml" : ext === ".css" ? "text/css" : ext === ".js" ? "application/javascript" : "text/html; charset=utf-8";
        return new Response(content, {
          status: 200,
          headers: { "Content-Type": ct },
        });
      }

      const htmlPath = path.join(rootDir, "public", `${relPath}.html`);
      if (fs.existsSync(htmlPath) && fs.statSync(htmlPath).isFile()) {
        const content = fs.readFileSync(htmlPath, "utf8");
        return new Response(content, {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      }

      // If directory without trailing slash exists, Pages 308 redirects to trailing slash
      if (fs.existsSync(directPath) && fs.statSync(directPath).isDirectory()) {
        return new Response(null, {
          status: 308,
          headers: {
            Location: pathname + "/" + url.search,
            "Content-Type": "text/html; charset=utf-8",
          },
        });
      }

      return new Response("Not Found", { status: 404 });
    },
  };
}

function createTestEnv(currentUser = null) {
  return {
    DB: {
      prepare(sql) {
        let bound = [];
        return {
          bind(...args) {
            bound = args;
            return this;
          },
          async first() {
            if (sql.includes("SELECT 1 AS ok") || sql.includes("SELECT 1")) {
              return { ok: 1 };
            }
            if (sql.includes("user_sessions") && currentUser) {
              return {
                id: currentUser.id,
                username: currentUser.username,
                email: currentUser.email,
                full_name: currentUser.full_name,
                role: currentUser.role,
                status: "active",
                expires_at: new Date(Date.now() + 86400000).toISOString(),
                revoked_at: null,
              };
            }
            return null;
          },
          async all() {
            return { results: [] };
          },
        };
      },
    },
    ASSETS: createPagesAssetServiceMock(),
    APP_NAME: "ZevX Store",
    APP_ENV: "production",
  };
}

/**
 * Helper to simulate browser navigation following redirects with max hops check.
 */
async function simulateBrowserNavigation(startUrl, env, options = {}, maxHops = 10) {
  const hops = [];
  let currentUrl = startUrl;

  for (let hop = 0; hop < maxHops; hop++) {
    const req = new Request(currentUrl, {
      method: "GET",
      headers: {
        Accept: "text/html,application/xhtml+xml",
        ...(options.headers || {}),
      },
    });

    const res = await worker.fetch(req, env);
    const location = res.headers.get("Location");

    hops.push({
      hop,
      url: currentUrl,
      status: res.status,
      location,
    });

    if (res.status >= 300 && res.status < 400 && location) {
      currentUrl = new URL(location, currentUrl).toString();
    } else {
      const body = await res.text();
      return {
        finalStatus: res.status,
        finalUrl: currentUrl,
        totalHops: hop,
        hops,
        body,
        res,
      };
    }
  }

  throw new Error(`ERR_TOO_MANY_REDIRECTS: Exceeded max hops (${maxHops}) starting at ${startUrl}. Hops:\n${JSON.stringify(hops, null, 2)}`);
}

describe("P0-A: Cloudflare Pages Clean URLs & Admin Route Redirect Hardening", () => {
  test("1. Guest accessing clean /admin/login returns HTTP 200 with zero redirect hops (NO LOOP)", async () => {
    const env = createTestEnv(null);
    const trace = await simulateBrowserNavigation("https://zevxstorez.pages.dev/admin/login", env);

    assert.equal(trace.finalStatus, 200, "Clean /admin/login must return HTTP 200 directly");
    assert.equal(trace.totalHops, 0, "Clean /admin/login must have 0 redirect hops");
    assert.ok(trace.body.includes("Đăng nhập Quản trị") || trace.body.includes("login-form"), "Must serve admin login HTML");
  });

  test("2. Guest accessing dirty /admin/login.html canonicalizes to /admin/login in exactly 1 hop", async () => {
    const env = createTestEnv(null);
    const trace = await simulateBrowserNavigation("https://zevxstorez.pages.dev/admin/login.html", env);

    assert.equal(trace.finalStatus, 200, "Final response must be HTTP 200");
    assert.equal(trace.totalHops, 1, "Must canonicalize in exactly 1 redirect hop");
    assert.equal(trace.hops[0].status, 308, "Hop 0 must be 308 Permanent Redirect");
    assert.ok(trace.hops[0].location.includes("/admin/login"), "Hop 0 must point to /admin/login");
    assert.equal(trace.finalUrl, "https://zevxstorez.pages.dev/admin/login", "Final destination must be clean URL");
  });

  test("3. Guest accessing /admin/ redirects to /admin/login in exactly 1 hop", async () => {
    const env = createTestEnv(null);
    const trace = await simulateBrowserNavigation("https://zevxstorez.pages.dev/admin/", env);

    assert.equal(trace.finalStatus, 200, "Final response must be HTTP 200 login page");
    assert.equal(trace.totalHops, 1, "Must redirect in exactly 1 hop");
    assert.equal(trace.hops[0].status, 302, "Protected route must redirect with 302");
    assert.ok(trace.hops[0].location.includes("/admin/login?redirect="), "Must preserve redirect query param");
    assert.ok(trace.finalUrl.includes("/admin/login?redirect="));
  });

  test("4. Guest accessing /admin/products/ redirects to /admin/login in exactly 1 hop", async () => {
    const env = createTestEnv(null);
    const trace = await simulateBrowserNavigation("https://zevxstorez.pages.dev/admin/products/", env);

    assert.equal(trace.finalStatus, 200);
    assert.equal(trace.totalHops, 1);
    assert.equal(trace.hops[0].status, 302);
    assert.ok(trace.hops[0].location.includes("/admin/login?redirect=%2Fadmin%2Fproducts%2F"));
  });

  test("5. Customer role accessing /admin/ receives 403 Forbidden without redirect loop", async () => {
    const customerUser = {
      id: "usr_cust_123",
      username: "customer_buyer",
      email: "buyer@gmail.com",
      full_name: "Khách Mua Hàng",
      role: "customer",
    };
    const env = createTestEnv(customerUser);

    const trace = await simulateBrowserNavigation("https://zevxstorez.pages.dev/admin/", env, {
      headers: { Cookie: "zevx_session=valid_customer_session_token;" },
    });

    assert.equal(trace.finalStatus, 403, "Customer must be rejected with 403 Forbidden");
    assert.equal(trace.totalHops, 0, "Customer must receive 403 directly, no redirect to login");
    assert.ok(trace.body.includes("403 Forbidden"), "Must render 403 Forbidden body");
  });

  test("6. Authenticated admin accessing /admin/ opens dashboard directly with HTTP 200", async () => {
    const adminUser = {
      id: "usr_admin_001",
      username: "admin_boss",
      email: "admin@zevx.store",
      full_name: "Quản Trị Viên ZevX",
      role: "admin",
    };
    const env = createTestEnv(adminUser);

    const trace = await simulateBrowserNavigation("https://zevxstorez.pages.dev/admin/", env, {
      headers: { Cookie: "zevx_session=valid_admin_session_token;" },
    });

    assert.equal(trace.finalStatus, 200, "Admin must receive HTTP 200 directly");
    assert.equal(trace.totalHops, 0, "Admin must not be redirected");
    assert.ok(trace.body.includes("Bảng điều khiển") || trace.body.includes("admin-layout"), "Must render admin dashboard");
  });

  test("7. Authenticated admin accessing /admin (no slash) canonicalizes to /admin/ in 1 hop", async () => {
    const adminUser = {
      id: "usr_admin_001",
      username: "admin_boss",
      email: "admin@zevx.store",
      full_name: "Quản Trị Viên ZevX",
      role: "admin",
    };
    const env = createTestEnv(adminUser);

    const trace = await simulateBrowserNavigation("https://zevxstorez.pages.dev/admin", env, {
      headers: { Cookie: "zevx_session=valid_admin_session_token;" },
    });

    assert.equal(trace.finalStatus, 200);
    assert.equal(trace.totalHops, 1);
    assert.equal(trace.hops[0].status, 308);
    assert.equal(trace.finalUrl, "https://zevxstorez.pages.dev/admin/");
  });

  test("8. Defensive Loop Breaker: Upstream self-redirect loop is intercepted and served directly", async () => {
    // Simulate a misconfigured upstream asset provider that emits 308 to /admin/login when asked for /admin/login
    const loopingEnv = {
      ...createTestEnv(null),
      ASSETS: {
        async fetch(req) {
          const url = new URL(req.url);
          if (url.pathname === "/admin/login") {
            // Misconfigured upstream emits self-redirect!
            return new Response(null, {
              status: 308,
              headers: { Location: "/admin/login" },
            });
          }
          if (url.pathname === "/admin/login.html") {
            return new Response("<!doctype html><title>Admin Login File</title>", {
              status: 200,
              headers: { "Content-Type": "text/html; charset=utf-8" },
            });
          }
          return new Response("Not Found", { status: 404 });
        },
      },
    };

    const req = new Request("https://zevxstorez.pages.dev/admin/login", {
      headers: { Accept: "text/html" },
    });
    const res = await worker.fetch(req, loopingEnv);

    // Loop breaker must intercept self-redirect and return HTTP 200 directly!
    assert.notEqual(res.status, 308, "Must NOT forward self-redirect loop to client");
    assert.equal(res.status, 200, "Loop breaker must resolve asset directly and return 200 OK");
  });
});
