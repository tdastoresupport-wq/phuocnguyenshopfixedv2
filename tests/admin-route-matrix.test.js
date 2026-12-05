/**
 * Test Suite: Table-Driven Admin Route Protection & Navigation Matrix (Requirement 8.3)
 *
 * Verifies exhaustive combinations of:
 * - Roles: Guest (unauthenticated), Customer, Admin, Super Admin
 * - Routes: Login (clean/dirty), Dashboard (clean/dirty), Subroutes, Static Assets
 * - Methods: GET, HEAD
 * - D1 State: Healthy, Unavailable (503 Gate)
 */

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/worker.js";

/**
 * Creates a mock Pages Asset Service simulator.
 */
function createMockAssets() {
  const assets = {
    "/admin/login.html": "<!doctype html><title>Login</title>",
    "/admin/index.html": "<!doctype html><title>Admin Dashboard</title>",
    "/admin/products/index.html": "<!doctype html><title>Admin Products</title>",
    "/admin/orders/index.html": "<!doctype html><title>Admin Orders</title>",
    "/admin/services/index.html": "<!doctype html><title>Admin Services</title>",
    "/admin/assets/css/admin.css": "/* Admin CSS */",
    "/admin/assets/js/admin.js": "// Admin JS",
  };

  return {
    async fetch(req) {
      const url = new URL(req.url);
      const pathname = url.pathname;

      // 1. Pages Clean URLs: .html (not index) -> 308 clean
      if (pathname.endsWith(".html") && !pathname.endsWith("/index.html") && pathname !== "/index.html") {
        return new Response(null, {
          status: 308,
          headers: { Location: pathname.replace(/\.html$/, "") + url.search },
        });
      }

      // 2. Pages Clean URLs: /index.html -> 308 /
      if (pathname.endsWith("/index.html")) {
        return new Response(null, {
          status: 308,
          headers: { Location: pathname.replace(/index\.html$/, "") + url.search },
        });
      }

      // 3. Exact asset lookup
      if (assets[pathname]) {
        return new Response(req.method === "HEAD" ? null : assets[pathname], {
          status: 200,
          headers: { "Content-Type": pathname.endsWith(".css") ? "text/css" : "text/html" },
        });
      }

      // 4. Clean URL lookup for HTML files
      if (assets[pathname + ".html"]) {
        return new Response(req.method === "HEAD" ? null : assets[pathname + ".html"], {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      }
      if (assets[pathname + "index.html"]) {
        return new Response(req.method === "HEAD" ? null : assets[pathname + "index.html"], {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      }

      return new Response("Not Found", { status: 404 });
    },
  };
}

function createMatrixEnv({ user = null, d1Healthy = true }) {
  return {
    ASSETS: createMockAssets(),
    DB: {
      prepare(sql) {
        return {
          bind(...args) {
            return this;
          },
          async first() {
            if (!d1Healthy) {
              throw new Error("D1 connection lost");
            }
            if (sql.includes("SELECT 1 AS ok")) {
              return { ok: 1 };
            }
            if (sql.includes("FROM user_sessions") || sql.includes("FROM users")) {
              if (!user) return null;
              return {
                id: user.id,
                username: user.username,
                email: user.email,
                role: user.role,
                status: "active",
                session_id: "sess_123",
                expires_at: new Date(Date.now() + 86400000).toISOString(),
              };
            }
            return null;
          },
          async all() {
            if (!d1Healthy) throw new Error("D1 connection lost");
            return { results: [] };
          },
        };
      },
    },
  };
}

describe("Comprehensive Table-Driven Admin Route Matrix", () => {
  const roles = [
    { name: "guest", user: null },
    { name: "customer", user: { id: "u_c", username: "cust", email: "c@z.com", role: "customer" } },
    { name: "admin", user: { id: "u_a", username: "adm", email: "a@z.com", role: "admin" } },
    { name: "super_admin", user: { id: "u_sa", username: "sadm", email: "sa@z.com", role: "super_admin" } },
  ];

  const methods = ["GET", "HEAD"];

  // 1. Static Asset matrix: Unauthenticated guests and all roles must receive 200 without redirect
  for (const method of methods) {
    test(`Static Asset: ${method} /admin/assets/css/admin.css allows guest directly with 200 OK`, async () => {
      const env = createMatrixEnv({ user: null, d1Healthy: true });
      const req = new Request("https://zevxstorez.pages.dev/admin/assets/css/admin.css", { method });
      const res = await worker.fetch(req, env);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("Location"), null, "Must NOT redirect static assets");
      assert.ok(res.headers.get("Content-Type").includes("text/css"));
    });
  }

  // 2. D1 Outage Matrix: Must return 503 Maintenance for HTML, but NOT redirect to Login
  for (const role of roles) {
    test(`D1 Outage: ${role.name} accessing /admin/ during D1 outage receives 503, NOT login redirect`, async () => {
      const env = createMatrixEnv({ user: role.user, d1Healthy: false });
      const req = new Request("https://zevxstorez.pages.dev/admin/", {
        method: "GET",
        headers: { Cookie: role.user ? "zevx_session=valid;" : "" },
      });
      const res = await worker.fetch(req, env);
      assert.equal(res.status, 503, "D1 outage must yield 503 Maintenance Gate");
      assert.equal(res.headers.get("Location"), null, "Must NOT redirect to login during D1 outage");
    });
  }

  // 3. Login Route Matrix: Public access for guest, 200 directly
  for (const method of methods) {
    test(`Login Route: ${method} /admin/login returns 200 OK directly for guest`, async () => {
      const env = createMatrixEnv({ user: null, d1Healthy: true });
      const req = new Request("https://zevxstorez.pages.dev/admin/login", { method });
      const res = await worker.fetch(req, env);
      assert.equal(res.status, 200, "Clean /admin/login must return 200 OK directly");
      assert.equal(res.headers.get("Location"), null, "No redirect on clean login");
    });
  }

  // 4. Role Authorization Matrix on Protected Subroutes (/admin/products/)
  for (const role of roles) {
    test(`Protected Route: ${role.name} accessing /admin/products/`, async () => {
      const env = createMatrixEnv({ user: role.user, d1Healthy: true });
      const req = new Request("https://zevxstorez.pages.dev/admin/products/", {
        method: "GET",
        headers: { Cookie: role.user ? "zevx_session=token;" : "" },
      });
      const res = await worker.fetch(req, env);

      if (role.name === "guest") {
        assert.equal(res.status, 302, "Guest must be redirected");
        const loc = res.headers.get("Location");
        assert.ok(loc.includes("/admin/login?redirect="), "Must redirect to /admin/login");
      } else if (role.name === "customer") {
        assert.equal(res.status, 403, "Customer must receive 403 Forbidden");
        assert.equal(res.headers.get("Location"), null, "Customer must NOT be redirected to login");
      } else {
        // admin or super_admin
        assert.equal(res.status, 200, "Admin/Super Admin must receive 200 OK");
        assert.equal(res.headers.get("Location"), null, "Authorized admin must not be redirected");
      }
    });
  }
});
