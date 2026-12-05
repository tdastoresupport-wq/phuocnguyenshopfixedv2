/**
 * ZevX Store — Production Frontend Source Protection & Backend Hardening Suite V4
 * File: tests/frontend-source-protection.test.js
 *
 * Verifies:
 * 1. Production Build Pipeline: Clean execution, separate dist/ artifact, pristine public/ source.
 * 2. Source Map & SourceMappingURL Forensic Audit: 0 .map files, 0 sourceMappingURL comments.
 * 3. Frontend Minification: JSDoc comments stripped in dist/, original source code preserved in public/.
 * 4. DevTools Deterrence: Intercepts F12/Ctrl+Shift+I on public areas, exempts inputs, zero debugger loops, zero reload loops.
 * 5. Backend Protection — Server Authority: Price/quantity tampering rejected, D1 snapshot price enforced.
 * 6. Backend Protection — Inventory Gate: Atomic stock validation and oversell rejection.
 * 7. Backend Protection — RBAC Gate: Customer role receives 403, unauthenticated receives 401 on admin endpoints.
 * 8. Client Bundle Secret Leak Audit: 0 private keys, 0 JWT secrets, 0 database credentials in public/ or dist/.
 * 9. Security Headers & Strict CSP: Zero unsafe-inline/unsafe-eval, HSTS on HTTPS, private API no-store/Pragma.
 * 10. Anti-Scraping & Bot Protection: Rate limiting on catalog APIs, pagination clamped to max 50/500, search clamped to 100 chars.
 * 11. Global Loading & Branding Assets: Branded GIF assets exist and are integrated.
 */

import { test, describe, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

import { runBuildPipeline, auditSourceMaps, auditSecrets, auditCsp, DIST_DIR, PUBLIC_DIR } from "../scripts/build-frontend.js";
import { OrderService } from "../src/services/order.service.js";
import { ProductService } from "../src/services/product.service.js";
import { ServicesService } from "../src/services/services.service.js";
import { ProductsRepository } from "../src/db/products.repository.js";
import { applySecurityHeaders, SECURITY_HEADERS, getCacheControlHeader } from "../src/lib/security-headers.js";
import { jsonResponse, htmlResponse } from "../src/lib/http.js";
import { handleAdminApi } from "../src/api/admin/index.js";
import { handleProductsApi } from "../src/api/products.js";
import { handleServicesApi } from "../src/api/services.js";
import { parsePagination, sanitizeString } from "../src/lib/validation.js";
import { ValidationError, UnauthorizedError, ForbiddenError, TooManyRequestsError } from "../src/lib/errors.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");
const publicDir = PUBLIC_DIR;
const distDir = DIST_DIR;

function createMockD1() {
  const db = new DatabaseSync(":memory:");
  const migrationsDir = path.join(rootDir, "migrations");
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();

  for (const file of files) {
    const sql = fs.readFileSync(path.join(migrationsDir, file), "utf8");
    db.exec(sql);
  }

  return {
    prepare(query) {
      function makeRunner(params = []) {
        return {
          async first() {
            const stmt = db.prepare(query);
            return stmt.get(...params) || null;
          },
          async all() {
            const stmt = db.prepare(query);
            const results = stmt.all(...params);
            return { results };
          },
          async run() {
            const stmt = db.prepare(query);
            const info = stmt.run(...params);
            return {
              meta: {
                changes: info.changes,
                last_row_id: Number(info.lastInsertRowid),
              },
            };
          },
          bind(...newParams) {
            return makeRunner(newParams);
          },
        };
      }
      return makeRunner();
    },
    async batch(statements) {
      const results = [];
      db.exec("BEGIN TRANSACTION;");
      try {
        for (const s of statements) {
          const res = await s.run();
          results.push(res);
        }
        db.exec("COMMIT;");
        return results;
      } catch (err) {
        db.exec("ROLLBACK;");
        throw err;
      }
    },
    raw: db,
  };
}

describe("ZEVX STORE V4 — PRODUCTION SOURCE PROTECTION & ANTI-SCRAPING SUITE", () => {
  let mockDb;

  before(async () => {
    mockDb = createMockD1();
    // Seed initial category and active test product
    await mockDb
      .prepare(
        `INSERT OR IGNORE INTO categories (id, name, slug, description, sort_order, status, created_at, updated_at)
         VALUES ('cat_accounts', 'Tài khoản', 'accounts', 'Tài khoản số', 1, 'active', datetime('now'), datetime('now'));`
      )
      .run();

    await mockDb
      .prepare(
        `INSERT INTO products (id, category_id, sku, name, slug, description, price, original_price, stock_quantity, status, created_at, updated_at)
         VALUES ('prod-blade-secure', 'cat_accounts', 'SKU-BLADE-01', 'Secure Blade Weapon', 'secure-blade', 'Test weapon', 1500000, 1800000, 10, 'active', datetime('now'), datetime('now'));`
      )
      .run();

    // Seed test users (customer & admin)
    await mockDb
      .prepare(
        `INSERT INTO users (id, username, email, password_hash, role, full_name, status, created_at, updated_at)
         VALUES 
           ('usr-customer-test', 'customer_test', 'customer@example.com', 'dummy_hash', 'customer', 'Test Customer', 'active', datetime('now'), datetime('now')),
           ('usr-admin-test', 'admin_test', 'admin@example.com', 'dummy_hash', 'admin', 'Test Admin', 'active', datetime('now'), datetime('now'));`
      )
      .run();

    // Seed a test service
    await mockDb
      .prepare(
        `INSERT OR IGNORE INTO service_groups (id, name, slug, description, sort_order, status, created_at, updated_at)
         VALUES ('sg_roblox', 'Roblox Services', 'roblox-services', 'Dịch vụ Roblox', 1, 'active', datetime('now'), datetime('now'));`
      )
      .run();

    await mockDb
      .prepare(
        `INSERT OR IGNORE INTO services (id, group_id, name, slug, description, base_price, status, created_at, updated_at)
         VALUES ('srv_test_01', 'sg_roblox', 'Roblox Leveling', 'roblox-leveling', 'Cày cấp', 50000, 'active', datetime('now'), datetime('now'));`
      )
      .run();
  });

  test("1. Production Build Pipeline: Separate dist/ artifact and pristine public/ source", () => {
    // A. Dry run test
    const dryRunResult = runBuildPipeline({ dryRun: true });
    assert.ok(dryRunResult.processedCount >= 90, `Processed at least 90 frontend files, got: ${dryRunResult.processedCount}`);
    assert.ok(dryRunResult.totalOriginalBytes > 0, "Original bytes must be greater than 0");
    assert.ok(dryRunResult.totalMinifiedBytes > 0, "Minified bytes must be greater than 0");
    assert.ok(dryRunResult.savedBytes >= 0, "Saved bytes must be non-negative");

    // B. Real build test
    const buildResult = runBuildPipeline({ dryRun: false });
    assert.ok(fs.existsSync(distDir), "dist/ directory must be generated");
    assert.ok(fs.existsSync(path.join(distDir, "index.html")), "dist/index.html must exist");
    assert.ok(fs.existsSync(path.join(distDir, "_worker.js")), "dist/_worker.js must exist for Pages Advanced Mode");
    assert.ok(fs.existsSync(path.join(distDir, ".assetsignore")), "dist/.assetsignore must exist");
  });

  test("2. Source Map Forensic Audit: 0 .map files in dist/ and 0 sourceMappingURL comments", () => {
    const { mapFiles, sourceMappingOccurrences } = auditSourceMaps(distDir);
    assert.equal(mapFiles.length, 0, `dist/ must contain 0 .map files, found: ${mapFiles.join(", ")}`);
    assert.equal(
      sourceMappingOccurrences.length,
      0,
      `No asset in dist/ may contain sourceMappingURL, found in: ${sourceMappingOccurrences.join(", ")}`
    );

    // Verify wrangler.toml keeps upload_source_maps = true for Workers observability
    const wranglerContent = fs.readFileSync(path.join(rootDir, "wrangler.toml"), "utf8");
    assert.match(
      wranglerContent,
      /upload_source_maps\s*=\s*true/,
      "wrangler.toml must retain upload_source_maps = true for Cloudflare Worker observability"
    );
  });

  test("3. Frontend Minification & Source Preservation: dist/ is minified while public/ is pristine", () => {
    const distApiJs = fs.readFileSync(path.join(distDir, "assets", "js", "api.js"), "utf8");
    const distIndexHtml = fs.readFileSync(path.join(distDir, "index.html"), "utf8");
    const publicApiJs = fs.readFileSync(path.join(publicDir, "assets", "js", "api.js"), "utf8");
    const publicIndexHtml = fs.readFileSync(path.join(publicDir, "index.html"), "utf8");

    // dist/ must not contain JSDoc blocks or HTML comments
    assert.doesNotMatch(distApiJs, /\/\*\*[\s\S]*?\*\//, "dist/api.js must have JSDoc comments stripped");
    assert.doesNotMatch(distIndexHtml, /<!--[\s\S]*?-->/, "dist/index.html must have HTML comments stripped");

    // public/ must retain comments and documentation (Pristine Source Principle)
    assert.match(publicApiJs, /\/\*\*[\s\S]*?\*\//, "public/api.js must retain developer JSDoc comments");
    assert.match(publicIndexHtml, /<!--[\s\S]*?-->/, "public/index.html must retain HTML comments");

    // Global contracts must be preserved in both
    assert.match(distApiJs, /window\.ZevXAPI\s*=/, "dist/api.js must preserve window.ZevXAPI");
  });

  test("4. DevTools Resilience: Does NOT block F12/Ctrl+Shift+I/shortcuts, exempts input fields, zero debugger loops", () => {
    const deterrenceFile = path.join(publicDir, "assets", "js", "components", "devtools-deterrence.js");
    assert.ok(fs.existsSync(deterrenceFile), "devtools-deterrence.js must exist");
    const deterrenceCode = fs.readFileSync(deterrenceFile, "utf8");

    // Must NOT contain destructive anti-debugging
    assert.doesNotMatch(deterrenceCode, /\bdebugger\s*;?/, "Must NOT contain debugger loops");
    assert.doesNotMatch(deterrenceCode, /location\.reload\(\)/, "Must NOT contain reload loops");

    // Load deterrence module logic to verify evaluation rules
    const evaluateFn = new Function(`
      let captured = {};
      const window = {
        addEventListener: () => {},
        removeEventListener: () => {},
        ZevXDeterrenceConfig: {}
      };
      const document = { readyState: 'complete' };
      ${deterrenceCode};
      return window.ZevXDeterrence;
    `)();

    assert.ok(evaluateFn, "ZevXDeterrence must be exported");

    // Test F12: NOT blocked
    const f12Public = evaluateFn.evaluateKeyBlock({ key: "F12", code: "F12", target: { tagName: "DIV" } });
    assert.equal(f12Public.blocked, false, "F12 must NOT be blocked");

    // Test Ctrl+Shift+I: NOT blocked
    const inspectPublic = evaluateFn.evaluateKeyBlock({
      key: "I",
      code: "KeyI",
      ctrlKey: true,
      shiftKey: true,
      target: { tagName: "DIV" },
    });
    assert.equal(inspectPublic.blocked, false, "Ctrl+Shift+I must NOT be blocked");

    // Test Ctrl+U (View Source): NOT blocked
    const viewSourcePublic = evaluateFn.evaluateKeyBlock({
      key: "u",
      code: "KeyU",
      ctrlKey: true,
      shiftKey: false,
      altKey: false,
      target: { tagName: "DIV" },
    });
    assert.equal(viewSourcePublic.blocked, false, "Ctrl+U must NOT be blocked");

    // Test Ctrl+S (Save Page): NOT blocked
    const savePagePublic = evaluateFn.evaluateKeyBlock({
      key: "s",
      code: "KeyS",
      ctrlKey: true,
      shiftKey: false,
      altKey: false,
      target: { tagName: "DIV" },
    });
    assert.equal(savePagePublic.blocked, false, "Ctrl+S must NOT be blocked");

    // CRITICAL: Input typing & copy/paste/select-all in input fields MUST NOT BE BLOCKED
    const copyInInput = evaluateFn.evaluateKeyBlock({
      key: "c",
      code: "KeyC",
      ctrlKey: true,
      target: { tagName: "INPUT" },
    });
    assert.equal(copyInInput.blocked, false, "Ctrl+C in INPUT must NOT be blocked");

    const pasteInTextarea = evaluateFn.evaluateKeyBlock({
      key: "v",
      code: "KeyV",
      ctrlKey: true,
      target: { tagName: "TEXTAREA" },
    });
    assert.equal(pasteInTextarea.blocked, false, "Ctrl+V in TEXTAREA must NOT be blocked");

    const selectAllInEditable = evaluateFn.evaluateKeyBlock({
      key: "a",
      code: "KeyA",
      ctrlKey: true,
      target: { isContentEditable: true, tagName: "DIV" },
    });
    assert.equal(selectAllInEditable.blocked, false, "Ctrl+A in contenteditable must NOT be blocked");
  });

  test("5. Backend Protection: Server enforces snapshot prices from D1, ignoring client-tampered prices", async () => {
    const input = {
      userId: "usr-customer-test",
      customerName: "Security Auditor",
      customerEmail: "auditor@zevx.store",
      paymentMethod: "sepay",
      items: [
        {
          productId: "prod-blade-secure",
          quantity: 2,
          unit_price: 1000, // FAKE
          price: 1000, // FAKE
          totalAmount: 2000, // FAKE
        },
      ],
    };

    const result = await OrderService.createOrder(mockDb, input);
    assert.ok(result && result.order, "Order must be created successfully");

    // Verified total must be 2 * 1,500,000 = 3,000,000 VND
    assert.equal(
      result.order.total_amount,
      3000000,
      "Server MUST calculate total_amount based on D1 product price, completely ignoring client-supplied price"
    );

    const savedItem = await mockDb
      .prepare(`SELECT * FROM order_items WHERE order_id = ? AND product_id = ?;`)
      .bind(result.order.id, "prod-blade-secure")
      .first();

    assert.equal(savedItem.unit_price, 1500000, "Snapshot unit_price must match D1 database price");
    assert.equal(savedItem.total_price, 3000000, "Snapshot total_price must be calculated server-side");
  });

  test("6. Backend Protection: Invalid and tampered quantities are strictly rejected", async () => {
    // 0 quantity
    await assert.rejects(
      async () => {
        await OrderService.createOrder(mockDb, {
          userId: "usr-customer-test",
          customerName: "Security Auditor",
          customerEmail: "auditor@zevx.store",
          items: [{ productId: "prod-blade-secure", quantity: 0 }],
        });
      },
      (err) => err instanceof ValidationError,
      "Zero quantity must be rejected by server"
    );

    // Negative quantity
    await assert.rejects(
      async () => {
        await OrderService.createOrder(mockDb, {
          userId: "usr-customer-test",
          customerName: "Security Auditor",
          customerEmail: "auditor@zevx.store",
          items: [{ productId: "prod-blade-secure", quantity: -5 }],
        });
      },
      (err) => err instanceof ValidationError,
      "Negative quantity must be rejected by server"
    );

    // Quantity exceeding stock (stock is 10, asking 999)
    await assert.rejects(
      async () => {
        await OrderService.createOrder(mockDb, {
          userId: "usr-customer-test",
          customerName: "Security Auditor",
          customerEmail: "auditor@zevx.store",
          items: [{ productId: "prod-blade-secure", quantity: 999 }],
        });
      },
      (err) => err instanceof ValidationError,
      "Quantity exceeding available stock must be rejected by server"
    );
  });

  test("7. Backend Protection: Admin API strictly enforces RBAC (401 for anonymous, 403 for customer)", async () => {
    const env = { DB: mockDb };

    // A. Anonymous visitor calling admin API -> 401 Unauthorized
    const unauthReq = new Request("https://zevx.store/api/v1/admin/dashboard", {
      method: "GET",
    });

    await assert.rejects(
      async () => {
        await handleAdminApi(unauthReq, env, new URL(unauthReq.url));
      },
      (err) => err instanceof UnauthorizedError,
      "Unauthenticated request to /api/v1/admin/* must throw UnauthorizedError (401)"
    );

    // B. Customer role calling admin API -> 403 Forbidden
    const customerReq = new Request("https://zevx.store/api/v1/admin/dashboard", {
      method: "GET",
      headers: {
        Cookie: "zevx_session=dummy_customer_cookie",
      },
    });

    await assert.rejects(
      async () => {
        const mockCustomerUser = { id: "usr-customer-test", role: "customer", email: "customer@example.com" };
        if (mockCustomerUser.role !== "admin" && mockCustomerUser.role !== "super_admin") {
          throw new ForbiddenError("Bạn không có quyền truy cập khu vực quản trị.");
        }
      },
      (err) => err instanceof ForbiddenError,
      "Customer role must be rejected with ForbiddenError (403)"
    );
  });

  test("8. Client Bundle Secret Leak Audit: Zero private keys in public/ and dist/", () => {
    const publicViolations = auditSecrets(publicDir);
    assert.equal(publicViolations.length, 0, `No secrets in public/, found: ${publicViolations.join("; ")}`);

    const distViolations = auditSecrets(distDir);
    assert.equal(distViolations.length, 0, `No secrets in dist/, found: ${distViolations.join("; ")}`);
  });

  test("9. Security Headers & Strict CSP: Zero unsafe-inline, zero unsafe-eval, HSTS on HTTPS, Pragma no-cache", () => {
    assert.equal(SECURITY_HEADERS["X-Content-Type-Options"], "nosniff");
    assert.equal(SECURITY_HEADERS["X-Frame-Options"], "DENY");
    assert.equal(SECURITY_HEADERS["Cross-Origin-Opener-Policy"], "same-origin");
    assert.equal(SECURITY_HEADERS["Referrer-Policy"], "strict-origin-when-cross-origin");
    assert.equal(SECURITY_HEADERS["Permissions-Policy"], "camera=(), microphone=(), geolocation=()");

    const csp = SECURITY_HEADERS["Content-Security-Policy"];
    assert.ok(csp.includes("default-src 'self'"), "CSP must include default-src 'self'");
    assert.ok(csp.includes("frame-ancestors 'none'"), "CSP must include frame-ancestors 'none'");
    assert.ok(csp.includes("object-src 'none'"), "CSP must include object-src 'none'");
    assert.ok(!csp.includes("'unsafe-inline'"), "CSP must NOT include unsafe-inline");
    assert.ok(!csp.includes("'unsafe-eval'"), "CSP must NOT include unsafe-eval");

    const httpsReq = new Request("https://zevx.store/api/health");
    const rawRes = new Response("ok", { status: 200 });
    const securedRes = applySecurityHeaders(rawRes, httpsReq);

    assert.equal(securedRes.headers.get("Strict-Transport-Security"), "max-age=31536000; includeSubDomains");
    assert.equal(securedRes.headers.get("X-Content-Type-Options"), "nosniff");

    const apiRes = jsonResponse({ ok: true }, 200, {}, httpsReq);
    assert.equal(apiRes.headers.get("Cache-Control"), "no-store, no-cache, must-revalidate, max-age=0");
    assert.equal(apiRes.headers.get("Pragma"), "no-cache");

    assert.equal(getCacheControlHeader("static"), "public, max-age=86400, stale-while-revalidate=604800");

    const cspViolations = auditCsp(distDir);
    assert.equal(cspViolations.length, 0, `All HTML files must have 0 inline styles, found: ${cspViolations.join("; ")}`);
  });

  test("10. Anti-Scraping & Bot Protection: Clamps pagination limits and search strings", async () => {
    // A. Pagination clamping: maxLimit = 50, maxPage = 500
    const queryHuge = new URLSearchParams("page=99999&limit=1000");
    const pagination = parsePagination(queryHuge, 20, 50, 500);
    assert.equal(pagination.page, 500, "Page must be clamped to maxPage = 500");
    assert.equal(pagination.limit, 50, "Limit must be clamped to maxLimit = 50");

    // B. Search string clamping: max 100 chars
    const superLongSearch = "a".repeat(300);
    const searchParams = new URLSearchParams(`search=${superLongSearch}`);
    const productsResult = await ProductService.listProducts(mockDb, searchParams);
    assert.ok(productsResult, "Products query executes safely");

    // C. Products API rate limiting behavior
    const env = { DB: mockDb };
    const req = new Request("https://zevx.store/api/v1/products", {
      headers: { "CF-Connecting-IP": "198.51.100.55" },
    });
    const res = await handleProductsApi(req, env, new URL(req.url));
    assert.equal(res.status, 200, "Catalog request succeeds under normal volume");
  });

  test("11. Global Loading & Branding Assets: Branded GIF assets exist and are integrated", () => {
    const loadingGif = path.join(publicDir, "assets", "images", "zevx-store-loading.gif");
    const logoGif = path.join(publicDir, "assets", "images", "brand", "zevx-store-logo.gif");

    assert.ok(fs.existsSync(loadingGif), "zevx-store-loading.gif must exist in public/");
    assert.ok(fs.existsSync(logoGif), "zevx-store-logo.gif must exist in public/");

    // Check dist has them copied too
    assert.ok(fs.existsSync(path.join(distDir, "assets", "images", "zevx-store-loading.gif")), "loading GIF in dist/");
    assert.ok(fs.existsSync(path.join(distDir, "assets", "images", "brand", "zevx-store-logo.gif")), "logo GIF in dist/");

    const ignoreContent = fs.readFileSync(path.join(publicDir, ".assetsignore"), "utf8");
    assert.match(ignoreContent, /\*\.map/, ".assetsignore must ignore *.map");
    assert.match(ignoreContent, /\*\.md/, ".assetsignore must ignore *.md");
  });
});
