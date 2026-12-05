/**
 * Verification Script for Cloudflare Pages Advanced Mode
 * Tests public/_worker.js execution with realistic Pages Clean URLs asset simulation and env.DB.
 */

import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import pagesWorker from "../public/_worker.js";

console.log("============================================================");
console.log("  PHƯỚC NGUYỄN STORE — CLOUDFLARE PAGES ADVANCED MODE AUDIT");
console.log("============================================================");

// 1. Verify export contract
assert.ok(pagesWorker, "public/_worker.js must export a default object");
assert.equal(typeof pagesWorker.fetch, "function", "public/_worker.js must export fetch handler");
console.log("✔ public/_worker.js exports valid Workers/Pages fetch handler.");

// 2. Setup SQLite in-memory D1 mock
const db = new DatabaseSync(":memory:");
db.exec("PRAGMA foreign_keys = ON;");
const migrationsDir = path.resolve("migrations");
const migrationFiles = fs.readdirSync(migrationsDir).filter(f => f.endsWith(".sql")).sort();
for (const f of migrationFiles) {
  const sql = fs.readFileSync(path.join(migrationsDir, f), "utf8");
  db.exec(sql);
}

const d1 = {
  rawDb: db,
  prepare(sql) {
    let boundParams = [];
    return {
      bind(...params) {
        boundParams = params;
        return this;
      },
      first() {
        const stmt = db.prepare(sql);
        return stmt.get(...boundParams);
      },
      all() {
        const stmt = db.prepare(sql);
        const results = stmt.all(...boundParams);
        return { results };
      },
      run() {
        const stmt = db.prepare(sql);
        const info = stmt.run(...boundParams);
        return { success: true, meta: { changes: info.changes } };
      }
    };
  }
};

let assetsFetchCalls = 0;

/**
 * Realistic Cloudflare Pages Clean URLs asset service simulation
 */
const mockPagesAssets = {
  async fetch(req) {
    assetsFetchCalls++;
    const url = new URL(req.url);
    const pathname = url.pathname;

    // Pages Clean URLs: If requesting .html (except index.html), issue 308 to clean URL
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

    // Pages Clean URLs: If requesting /index.html, issue 308 to directory slash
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

    // If directory request (ending with /), check index.html
    const rel = pathname.replace(/^\/+/, "");
    if (pathname.endsWith("/")) {
      const indexPath = path.resolve("public", rel, "index.html");
      if (fs.existsSync(indexPath) && fs.statSync(indexPath).isFile()) {
        const content = fs.readFileSync(indexPath);
        return new Response(content, {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      }
    }

    // Direct file check (css, js, svg, webp, png, etc.)
    const directPath = path.resolve("public", rel || "index.html");
    if (fs.existsSync(directPath) && fs.statSync(directPath).isFile()) {
      const content = fs.readFileSync(directPath);
      const ext = path.extname(directPath).toLowerCase();
      const ct = ext === ".svg" ? "image/svg+xml" : ext === ".css" ? "text/css" : ext === ".js" ? "application/javascript" : "text/html; charset=utf-8";
      return new Response(content, {
        status: 200,
        headers: { "Content-Type": ct },
      });
    }

    // Clean URL check for .html
    const htmlPath = path.resolve("public", `${rel}.html`);
    if (fs.existsSync(htmlPath) && fs.statSync(htmlPath).isFile()) {
      const content = fs.readFileSync(htmlPath);
      return new Response(content, {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }

    // Directory without trailing slash -> Pages 308 redirect
    if (fs.existsSync(directPath) && fs.statSync(directPath).isDirectory()) {
      return new Response(null, {
        status: 308,
        headers: {
          Location: pathname + "/" + url.search,
          "Content-Type": "text/html; charset=utf-8",
        },
      });
    }

    return new Response("Not found", { status: 404 });
  }
};

const env = {
  DB: d1,
  ASSETS: mockPagesAssets,
  APP_NAME: "Phước Nguyễn Store",
  APP_ENV: "production",
};

// 3. Test API Health Check via Pages Advanced Mode Worker
const healthReq = new Request("https://phuoc-nguyen-store.pages.dev/api/health", { method: "GET" });
const healthRes = await pagesWorker.fetch(healthReq, env);
assert.equal(healthRes.status, 200, "/api/health must return HTTP 200");
const healthBody = await healthRes.json();
assert.equal(healthBody.success, true);
assert.equal(healthBody.database, "connected");
assert.equal(healthBody.service, "phuoc-nguyen-store");
console.log("✔ Pages Advanced Mode correctly handles /api/health with D1 database.");

// 4. Test Static Asset Pass-Through via Pages env.ASSETS
const staticAssetReq = new Request("https://phuoc-nguyen-store.pages.dev/assets/images/brand/logo-primary.svg", { method: "GET" });
const staticAssetRes = await pagesWorker.fetch(staticAssetReq, env);
assert.equal(staticAssetRes.status, 200, "Static asset request must return HTTP 200");
assert.ok(assetsFetchCalls > 0, "Static asset request must delegate to env.ASSETS");
assert.ok(staticAssetRes.headers.get("Content-Security-Policy"), "Static asset response must include security headers");
console.log("✔ Pages Advanced Mode correctly proxies static assets via env.ASSETS with security headers.");

// 5. Test P0 Admin Clean /admin/login directly returns 200 OK (NO REDIRECT LOOP)
const adminLoginReq = new Request("https://phuoc-nguyen-store.pages.dev/admin/login", {
  method: "GET",
  headers: { Accept: "text/html" },
});
const adminLoginRes = await pagesWorker.fetch(adminLoginReq, env);
assert.equal(adminLoginRes.status, 200, "Clean /admin/login must return HTTP 200 directly without 308 loop");
const adminLoginHtml = await adminLoginRes.text();
assert.ok(adminLoginHtml.includes("Đăng nhập Quản trị") || adminLoginHtml.includes("login-form"), "Must serve admin login HTML");
console.log("✔ P0 Fixed: Clean /admin/login returns HTTP 200 directly without Clean URLs redirect loop.");

// 6. Test Admin /admin/login.html 1-hop canonical redirect
const dirtyLoginReq = new Request("https://phuoc-nguyen-store.pages.dev/admin/login.html", {
  method: "GET",
  headers: { Accept: "text/html" },
});
const dirtyLoginRes = await pagesWorker.fetch(dirtyLoginReq, env);
assert.equal(dirtyLoginRes.status, 308, "Direct /admin/login.html must receive canonical 308 redirect");
assert.equal(dirtyLoginRes.headers.get("Location"), "/admin/login", "Must point to clean /admin/login");
console.log("✔ /admin/login.html canonicalizes cleanly to /admin/login in 1 hop.");

// 7. Test Admin Route Guard in Pages Mode (unauthenticated redirection)
const adminPageReq = new Request("https://phuoc-nguyen-store.pages.dev/admin/products/", { method: "GET", headers: { Accept: "text/html" } });
const adminPageRes = await pagesWorker.fetch(adminPageReq, env);
assert.equal(adminPageRes.status, 302, "Unauthenticated /admin request must redirect 302");
assert.ok(adminPageRes.headers.get("Location").includes("/admin/login?redirect="));
console.log("✔ Pages Advanced Mode correctly protects /admin HTML routes with 302 redirect.");

// 8. Test Customer role accessing /admin/ is rejected 403 Forbidden
const customerSessionSql = `
  INSERT INTO users (id, username, email, password_hash, full_name, role, status, created_at, updated_at)
  VALUES ('usr_cust_test', 'cust_test', 'cust@phuocnguyen.store', 'hash123', 'Customer Test', 'customer', 'active', datetime('now'), datetime('now'));
  INSERT INTO user_sessions (id, user_id, token_hash, expires_at, created_at)
  VALUES ('sess_cust_test', 'usr_cust_test', 'mock_token_hash_cust', datetime('now', '+1 day'), datetime('now'));
`;
db.exec(customerSessionSql);

const custReq = new Request("https://phuoc-nguyen-store.pages.dev/admin/", {
  headers: {
    Accept: "text/html",
    Cookie: "zevx_session=mock_token_cust;",
  },
});
// Mock auth token hash lookup
const custEnv = {
  ...env,
  DB: {
    ...d1,
    prepare(sql) {
      if (sql.includes("user_sessions s")) {
        return {
          bind() {
            return {
              async first() {
                return {
                  session_id: "sess_cust_test",
                  user_id: "usr_cust_test",
                  id: "usr_cust_test",
                  username: "cust_test",
                  email: "cust@phuocnguyen.store",
                  full_name: "Customer Test",
                  role: "customer",
                  status: "active",
                  expires_at: new Date(Date.now() + 86400000).toISOString(),
                };
              }
            };
          }
        };
      }
      return d1.prepare(sql);
    }
  }
};
const custRes = await pagesWorker.fetch(custReq, custEnv);
assert.equal(custRes.status, 403, "Customer role must be blocked 403 from admin routes");
console.log("✔ Customer role receives 403 Forbidden without redirecting to login.");

// 9. Test Authenticated Admin accessing /admin/ opens dashboard
const adminEnv = {
  ...env,
  DB: {
    ...d1,
    prepare(sql) {
      if (sql.includes("user_sessions s")) {
        return {
          bind() {
            return {
              async first() {
                return {
                  session_id: "sess_admin_test",
                  user_id: "usr_admin_test",
                  id: "usr_admin_test",
                  username: "admin_test",
                  email: "admin@phuocnguyen.store",
                  full_name: "Admin Tester",
                  role: "admin",
                  status: "active",
                  expires_at: new Date(Date.now() + 86400000).toISOString(),
                };
              }
            };
          }
        };
      }
      return d1.prepare(sql);
    }
  }
};
const adminReq = new Request("https://phuoc-nguyen-store.pages.dev/admin/", {
  headers: {
    Accept: "text/html",
    Cookie: "zevx_session=mock_token_admin;",
  },
});
const adminRes = await pagesWorker.fetch(adminReq, adminEnv);
assert.equal(adminRes.status, 200, "Admin session must open /admin/ with 200 OK");
const adminHtml = await adminRes.text();
assert.ok(adminHtml.includes("Bảng điều khiển") || adminHtml.includes("admin-layout"), "Must render admin layout");
console.log("✔ Admin role accesses /admin/ with HTTP 200 successfully.");

// 10. Test D1 Down Gate (503 Service Unavailable)
const brokenEnv = {
  ...env,
  DB: {
    prepare() {
      throw new Error("Simulated D1 connection drop");
    }
  }
};
const gateReq = new Request("https://phuoc-nguyen-store.pages.dev/products/index.html", { method: "GET" });
const gateRes = await pagesWorker.fetch(gateReq, brokenEnv);
assert.equal(gateRes.status, 503, "Storefront HTML request during D1 outage must return 503 Maintenance");
const gateHtml = await gateRes.text();
assert.ok(gateHtml.includes("503") || gateHtml.includes("Hệ thống đang bảo trì"));
console.log("✔ Pages Advanced Mode correctly halts storefront and returns safe 503 when D1 is offline.");

console.log("------------------------------------------------------------");
console.log("✔ CLOUDFLARE PAGES ADVANCED MODE FULLY VERIFIED (10/10 PASS)");
console.log("============================================================");
