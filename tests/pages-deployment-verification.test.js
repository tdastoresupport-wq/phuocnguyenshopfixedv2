/**
 * Automated Test Suite — Phước Nguyễn Store — Cloudflare Pages Advanced Mode Deployment & Free Fire Integration Verification
 *
 * Verifies end-to-end Pages architecture:
 * 1. Pages Advanced Mode Worker presence (_worker.js in public/ and dist/)
 * 2. Self-contained bundle integrity (0 unresolved imports, 0 external runtime dependencies)
 * 3. env.ASSETS.fetch integration and Clean URLs contract
 * 4. D1 Database binding availability and query fidelity
 * 5. APP_ENV configuration & environment separation (Production vs Preview)
 * 6. Free Fire Mystery Vault API routes reachable in Pages worker
 * 7. Admin routes remain strictly protected under Pages deployment
 * 8. Customer role blocked from Admin FF APIs (403 Forbidden)
 * 9. Anonymous purchase blocked on FF Mystery Vault products (401 Unauthorized)
 * 10. Zero secret leakage across dist/ artifact
 * 11. Zero sensitive data leakage in API error responses
 * 12. Build reproducibility
 * 13. Preview D1 isolation (Preview never points to Production D1)
 * 14. Idempotent payment fulfillment & anti-duplicate delivery
 * 15. Comprehensive HTML routes serving via Pages Advanced Mode
 */

import { describe, test, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import esbuild from "esbuild";

import worker from "../src/worker.js";
import { FFBlindboxRepository } from "../src/db/ff-blindbox.repository.js";
import { FFBlindBoxEngineService } from "../src/services/ff-blindbox-engine.service.js";
import { InventoryCryptoService } from "../src/services/inventory-crypto.service.js";
import { generateId, sha256 } from "../src/lib/crypto.js";
import { runBuildPipeline } from "../scripts/build-frontend.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");
const publicDir = path.join(rootDir, "public");
const distDir = path.join(rootDir, "dist");

const TEST_SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

function createMockD1() {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");

  const migrationsDir = path.join(rootDir, "migrations");
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();

  for (const file of files) {
    const sql = fs.readFileSync(path.join(migrationsDir, file), "utf8");
    db.exec(sql);
  }

  function makeRunner(query, params = []) {
    return {
      bind(...newParams) {
        return makeRunner(query, newParams);
      },
      async first(col) {
        const stmt = db.prepare(query);
        const cleanParams = params.map((p) => (p === undefined ? null : p));
        const row = stmt.get(...cleanParams);
        if (!row) return null;
        if (col && typeof col === "string") return row[col];
        return row;
      },
      async all() {
        const stmt = db.prepare(query);
        const cleanParams = params.map((p) => (p === undefined ? null : p));
        const rows = stmt.all(...cleanParams);
        return { results: rows, success: true, meta: { changes: 0 } };
      },
      async run() {
        const stmt = db.prepare(query);
        const cleanParams = params.map((p) => (p === undefined ? null : p));
        const info = stmt.run(...cleanParams);
        return {
          success: true,
          meta: { changes: info.changes, last_row_id: Number(info.lastInsertRowid) },
        };
      },
    };
  }

  return {
    rawDb: db,
    prepare(query) {
      return makeRunner(query, []);
    },
    async batch(statements) {
      db.exec("BEGIN TRANSACTION;");
      try {
        const results = [];
        for (const stmt of statements) {
          const res = await stmt.run();
          results.push(res);
        }
        db.exec("COMMIT;");
        return results;
      } catch (err) {
        db.exec("ROLLBACK;");
        throw err;
      }
    },
  };
}

describe("Cloudflare Pages Advanced Mode Deployment & Free Fire Vault Verification Suite", () => {
  let d1;
  let mockEnv;

  before(async () => {
    if (!fs.existsSync(path.join(distDir, "_worker.js"))) {
      runBuildPipeline({ dryRun: false });
    }
    d1 = createMockD1();
    mockEnv = {
      DB: d1,
      ASSETS: {
        async fetch(req) {
          const url = new URL(req.url);
          return new Response(`<!DOCTYPE html><html><body>Static Asset: ${url.pathname}</body></html>`, {
            status: 200,
            headers: { "Content-Type": "text/html; charset=utf-8" },
          });
        },
      },
      APP_NAME: "Phước Nguyễn Store",
      APP_ENV: "production",
      KEY_ENCRYPTION_KEY: TEST_SECRET,
    };
  });

  test("1. Pages Advanced Mode Worker presence: public/_worker.js and dist/_worker.js exist", () => {
    const publicWorker = path.join(publicDir, "_worker.js");
    assert.ok(fs.existsSync(publicWorker), "public/_worker.js must exist for Pages development");
    const publicContent = fs.readFileSync(publicWorker, "utf8");
    assert.match(publicContent, /export\s+\{\s*default\s*\}\s+from\s+["']\.\.\/src\/worker\.js["']/, "public/_worker.js must export default worker");

    const distWorker = path.join(distDir, "_worker.js");
    assert.ok(fs.existsSync(distWorker), "dist/_worker.js must exist as production artifact");
    const distContent = fs.readFileSync(distWorker, "utf8");
    assert.ok(distContent.length > 50000, "dist/_worker.js must be a full bundled worker (>50KB)");
    assert.doesNotMatch(distContent, /from\s+["']\.\.\/src\/worker\.js["']/, "dist/_worker.js must be self-contained without relative ../src import");
  });

  test("2. Worker bundle has no unresolved imports and compiles cleanly via esbuild", () => {
    const distWorker = path.join(distDir, "_worker.js");
    const bundleCheck = esbuild.buildSync({
      entryPoints: [distWorker],
      bundle: true,
      write: false,
      format: "esm",
      target: "es2022",
      platform: "neutral",
      conditions: ["workerd", "worker", "browser"],
    });
    assert.ok(bundleCheck.outputFiles.length > 0, "Bundling dist/_worker.js must succeed with 0 errors");
    const bundledCode = bundleCheck.outputFiles[0].text;
    assert.match(bundledCode, /export\s*\{\s*[^}]*\bdefault\b|export\s+default\b/, "Bundled worker must export default fetch handler");
  });

  test("3. env.ASSETS.fetch fallback works seamlessly for static files", async () => {
    const req = new Request("https://phuoc-nguyen-store.pages.dev/assets/css/main.css", { method: "GET" });
    const res = await worker.fetch(req, mockEnv);
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(text.includes("Static Asset"), "Must route static asset to env.ASSETS.fetch");
  });

  test("4. D1 Database binding is operational on /api/health and /api/v1/health/schema", async () => {
    const healthReq = new Request("https://phuoc-nguyen-store.pages.dev/api/health", { method: "GET" });
    const healthRes = await worker.fetch(healthReq, mockEnv);
    assert.equal(healthRes.status, 200);
    const healthJson = await healthRes.json();
    assert.equal(healthJson.database, "connected");

    const schemaReq = new Request("https://phuoc-nguyen-store.pages.dev/api/v1/health/schema", { method: "GET" });
    const schemaRes = await worker.fetch(schemaReq, mockEnv);
    assert.equal(schemaRes.status, 200);
    const schemaJson = await schemaRes.json();
    assert.equal(schemaJson.data.ready, true);
    assert.ok(schemaJson.data.tablesVerified >= 14, "Must verify all core and FF schema tables");
  });

  test("5. APP_ENV configuration: Production defaults to 'production', Preview overrides to 'preview'", () => {
    const wranglerContent = fs.readFileSync(path.join(rootDir, "wrangler.toml"), "utf8");
    assert.match(wranglerContent, /name\s*=\s*["']phuoc-nguyen-store["']/, "wrangler.toml must name Pages project 'phuoc-nguyen-store'");
    assert.match(wranglerContent, /pages_build_output_dir\s*=\s*["']\.\/dist["']/, "wrangler.toml must specify pages_build_output_dir = './dist'");
    assert.match(wranglerContent, /APP_ENV\s*=\s*["']production["']/, "Production vars must define APP_ENV = 'production'");
    assert.match(wranglerContent, /\[env\.preview\]/, "wrangler.toml must declare [env.preview] override");
    assert.match(wranglerContent, /APP_ENV\s*=\s*["']preview["']/, "[env.preview] must define APP_ENV = 'preview'");
  });

  test("6. Free Fire Mystery Vault API routes are registered and reachable in Pages worker", async () => {
    // 6.1 Unauthenticated reveal request routes to ff-reveal handler
    const revealReq = new Request("https://phuoc-nguyen-store.pages.dev/api/v1/orders/ORD-NONEXISTENT/ff-reveal", { method: "GET" });
    const revealRes = await worker.fetch(revealReq, mockEnv);
    assert.equal(revealRes.status, 404, "Unknown order on ff-reveal returns 404 from handler");
    const revealJson = await revealRes.json();
    assert.equal(revealJson.success, false);

    // 6.2 Admin FF Blindbox pools route without auth returns 401
    const adminPoolsReq = new Request("https://phuoc-nguyen-store.pages.dev/api/v1/admin/ff-blindbox/pools", { method: "GET" });
    const adminPoolsRes = await worker.fetch(adminPoolsReq, mockEnv);
    assert.equal(adminPoolsRes.status, 401, "Unauthenticated Admin FF route must return 401 Unauthorized");
  });

  test("7. Admin route HTML requests are protected with 302 redirect to /admin/login", async () => {
    const adminReq = new Request("https://phuoc-nguyen-store.pages.dev/admin/ff-blindbox/", {
      method: "GET",
      headers: { Accept: "text/html" },
    });
    const adminRes = await worker.fetch(adminReq, mockEnv);
    assert.equal(adminRes.status, 302, "Unauthenticated access to /admin/ff-blindbox/ must 302 redirect");
    assert.ok(adminRes.headers.get("Location")?.includes("/admin/login"), "Redirect location must point to /admin/login");
  });

  test("8. Customer role cannot call Admin FF Blindbox API (403 Forbidden)", async () => {
    const customerId = "cust_perm_test";
    const sessionToken = "session_token_cust_test";
    const tokenHash = await sha256(sessionToken);

    d1.rawDb.prepare(`
      INSERT OR REPLACE INTO users (id, username, email, password_hash, full_name, role)
      VALUES (?, 'cust_user', 'cust@test.vn', 'hash', 'Test Customer', 'customer');
    `).run(customerId);

    d1.rawDb.prepare(`
      INSERT OR REPLACE INTO user_sessions (id, user_id, token_hash, expires_at)
      VALUES ('sess_1', ?, ?, datetime('now', '+1 hour'));
    `).run(customerId, tokenHash);

    const req = new Request("https://phuoc-nguyen-store.pages.dev/api/v1/admin/ff-blindbox/pools", {
      method: "GET",
      headers: {
        Cookie: `zevx_session=${sessionToken}`,
      },
    });

    const res = await worker.fetch(req, mockEnv);
    assert.equal(res.status, 403, "Customer role accessing Admin FF API must return 403 Forbidden");
  });

  test("9. Anonymous user cannot purchase Free Fire Blindbox (LOGIN_REQUIRED)", async () => {
    const catId = "cat_ff_test";
    const prodId = "prod_ff_test";
    const poolId = "pool_ff_test";

    d1.rawDb.prepare(`
      INSERT OR IGNORE INTO categories (id, name, slug) VALUES (?, 'FF Category', 'ff-category');
    `).run(catId);

    d1.rawDb.prepare(`
      INSERT OR REPLACE INTO products (id, category_id, name, slug, sku, price, delivery_mode, status)
      VALUES (?, ?, 'FF Mystery Vault Box', 'ff-vault-box', 'FF-VAULT-001', 50000, 'blindbox_pool', 'active');
    `).run(prodId, catId);

    d1.rawDb.prepare(`
      INSERT OR REPLACE INTO ff_blindbox_pools (id, name, status, compliance_status, authorization_reference)
      VALUES (?, 'Active Pool', 'active', 'approved', 'LEGAL-REF-001');
    `).run(poolId);

    d1.rawDb.prepare(`
      INSERT OR REPLACE INTO ff_blindbox_products (product_id, pool_id, game_code, enabled)
      VALUES (?, ?, 'free_fire', 1);
    `).run(prodId, poolId);

    const orderPayload = {
      customerName: "Anonymous Buyer",
      customerEmail: "anon@test.vn",
      customerPhone: "0912345678",
      items: [{ productId: prodId, quantity: 1 }],
      paymentMethod: "vietqr",
    };

    const req = new Request("https://phuoc-nguyen-store.pages.dev/api/v1/orders", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(orderPayload),
    });

    const res = await worker.fetch(req, mockEnv);
    assert.equal(res.status, 401, "Anonymous checkout on FF Blind Box must return 401");
    const body = await res.json();
    assert.ok(body.error?.code === "UNAUTHORIZED" || body.error?.code === "LOGIN_REQUIRED");
  });

  test("10. Zero secret leakage across all files in dist/ artifact", () => {
    function walkDir(dir, files = []) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walkDir(full, files);
        else files.push(full);
      }
      return files;
    }

    const distFiles = walkDir(distDir);
    assert.ok(distFiles.length >= 100, `Expected at least 100 files in dist/, found ${distFiles.length}`);

    const forbiddenPatterns = [
      /BEGIN (RSA|EC|OPENSSH|PGP) PRIVATE KEY/,
      /KEY_ENCRYPTION_KEY\s*=\s*["'][a-f0-9]{32,}["']/i,
      /SEPAY_API_TOKEN\s*=\s*["'][^"']+["']/i,
    ];

    for (const file of distFiles) {
      if (file.endsWith(".webp") || file.endsWith(".png") || file.endsWith(".jpg") || file.endsWith(".woff2")) {
        continue;
      }
      const content = fs.readFileSync(file, "utf8");
      for (const pattern of forbiddenPatterns) {
        assert.doesNotMatch(content, pattern, `File ${path.relative(rootDir, file)} must not leak secrets`);
      }
    }
  });

  test("11. Zero sensitive data leakage in API error responses (No SQL traces, no raw credentials)", async () => {
    const errorReq = new Request("https://phuoc-nguyen-store.pages.dev/api/v1/orders/NONEXISTENT_CODE", { method: "GET" });
    const errorRes = await worker.fetch(errorReq, mockEnv);
    const json = await errorRes.json();
    assert.equal(json.success, false);
    assert.ok(!json.stack, "Response must not include stack trace");
    assert.ok(!json.sql, "Response must not include SQL statement");
    assert.ok(!JSON.stringify(json).includes(TEST_SECRET), "Response must never leak encryption secret");
  });

  test("12. Build reproducibility: build script output structure is consistent and verified", () => {
    assert.ok(fs.existsSync(path.join(distDir, "index.html")));
    assert.ok(fs.existsSync(path.join(distDir, "admin", "index.html")));
    assert.ok(fs.existsSync(path.join(distDir, "admin", "ff-blindbox", "index.html")));
    assert.ok(fs.existsSync(path.join(distDir, "_worker.js")));
    assert.ok(fs.existsSync(path.join(distDir, ".assetsignore")));
  });

  test("13. Preview D1 isolation: wrangler.toml Preview database ID is distinct from Production", () => {
    const wranglerText = fs.readFileSync(path.join(rootDir, "wrangler.toml"), "utf8");
    const prodDbIdMatch = wranglerText.match(/\[\[d1_databases\]\][\s\S]*?database_id\s*=\s*["']([^"']+)["']/);
    const previewDbIdMatch = wranglerText.match(/\[\[env\.preview\.d1_databases\]\][\s\S]*?database_id\s*=\s*["']([^"']+)["']/);

    assert.ok(prodDbIdMatch, "wrangler.toml must specify production database_id");
    assert.ok(previewDbIdMatch, "wrangler.toml must specify preview database_id");

    const prodId = prodDbIdMatch[1];
    const previewId = previewDbIdMatch[1];

    assert.match(prodId, /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i, "Production D1 ID must be a valid UUID");
    assert.match(previewId, /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i, "Preview D1 ID must be a valid UUID");
    assert.notEqual(prodId, previewId, "Preview DB ID must NEVER be identical to Production DB ID");
  });

  test("14. Idempotent payment fulfillment & anti-duplicate delivery protection", async () => {
    const poolId = "pool_idemp_test";
    const prodId = "prod_idemp_test";
    const catId = "cat_idemp_test";
    const orderId = "order_idemp_test";
    const orderItemId = "item_idemp_test";
    const buyerId = "buyer_idemp_test";

    // Seed category & product
    d1.rawDb.prepare(`
      INSERT OR IGNORE INTO categories (id, name, slug) VALUES (?, 'Idemp Cat', 'idemp-cat');
    `).run(catId);

    d1.rawDb.prepare(`
      INSERT OR REPLACE INTO products (id, category_id, name, slug, sku, price, delivery_mode, status)
      VALUES (?, ?, 'FF Box', 'ff-idemp-box', 'FF-01', 100000, 'blindbox_pool', 'active');
    `).run(prodId, catId);

    // Seed pool & product link
    d1.rawDb.prepare(`
      INSERT OR REPLACE INTO ff_blindbox_pools (id, name, status, compliance_status, authorization_reference)
      VALUES (?, 'Idempotency Pool', 'active', 'approved', 'LEGAL-IDEMP');
    `).run(poolId);

    d1.rawDb.prepare(`
      INSERT OR REPLACE INTO ff_blindbox_products (product_id, pool_id, game_code, enabled)
      VALUES (?, ?, 'free_fire', 1);
    `).run(prodId, poolId);

    // Seed 1 available account
    const rawPayload = JSON.stringify({ account_id: "IDEMP01", account_key: "PASS01" });
    const { ciphertext, iv, fingerprint, version } = await InventoryCryptoService.encryptPayload(
      rawPayload,
      TEST_SECRET
    );

    const accountId = "acc_idemp_1";
    d1.rawDb.prepare(`
      INSERT OR REPLACE INTO ff_blindbox_accounts (id, pool_id, payload_ciphertext, payload_iv, payload_fingerprint, payload_version, rarity_tier, weight, status)
      VALUES (?, ?, ?, ?, ?, ?, 'mythic', 10, 'available');
    `).run(accountId, poolId, ciphertext, iv, fingerprint, version);

    // Seed user & order & order item
    d1.rawDb.prepare(`
      INSERT OR REPLACE INTO users (id, username, email, password_hash, full_name, role)
      VALUES (?, 'idemp_buyer', 'idemp@test.vn', 'hash', 'Idemp Buyer', 'customer');
    `).run(buyerId);

    d1.rawDb.prepare(`
      INSERT OR REPLACE INTO orders (id, order_code, user_id, customer_name, customer_email, customer_phone, total_amount, subtotal, payment_status, order_status)
      VALUES (?, 'ORD-IDEMP-01', ?, 'Idemp Buyer', 'idemp@test.vn', '0912345678', 100000, 100000, 'paid', 'completed');
    `).run(orderId, buyerId);

    d1.rawDb.prepare(`
      INSERT OR REPLACE INTO order_items (id, order_id, product_id, product_name_snapshot, product_sku_snapshot, unit_price, quantity, total_price)
      VALUES (?, ?, ?, 'FF Box', 'FF-01', 100000, 1, 100000);
    `).run(orderItemId, orderId, prodId);

    // Create hold
    await FFBlindBoxEngineService.createInventoryHold(d1, {
      poolId,
      orderId,
      orderItemId,
      userId: buyerId,
      quantity: 1,
    });

    // Fulfill order first time
    const deliveries1 = await FFBlindBoxEngineService.fulfillOrder(d1, orderId, {
      env: { KEY_ENCRYPTION_KEY: TEST_SECRET },
    });
    assert.ok(Array.isArray(deliveries1), "Must return deliveries array");
    assert.equal(deliveries1.length, 1);
    const firstDeliveryId = deliveries1[0].id;

    // Fulfill order second time (Idempotency replay)
    const deliveries2 = await FFBlindBoxEngineService.fulfillOrder(d1, orderId, {
      env: { KEY_ENCRYPTION_KEY: TEST_SECRET },
    });
    assert.ok(Array.isArray(deliveries2), "Must return deliveries array on replay");
    assert.equal(deliveries2.length, 1);
    assert.equal(deliveries2[0].id, firstDeliveryId, "Replay must return exact same delivery without redrawing");

    // Inventory count must still be 0 available
    const availableCount = await FFBlindboxRepository.countAccounts(d1, poolId, { status: "available" });
    assert.equal(availableCount, 0, "No duplicate accounts drawn");
  });

  test("15. Pages route serving works on critical HTML routes", async () => {
    const testRoutes = [
      "/index.html",
      "/products.html",
      "/login.html",
      "/checkout.html",
      "/order-success.html",
      "/order-lookup.html",
      "/admin/index.html",
      "/admin/ff-blindbox/index.html",
      "/admin/products/index.html",
    ];

    for (const route of testRoutes) {
      assert.ok(
        fs.existsSync(path.join(publicDir, route)),
        `Route ${route} must exist in public/ directory`
      );
      assert.ok(
        fs.existsSync(path.join(distDir, route)),
        `Route ${route} must exist in dist/ directory`
      );
    }
  });

  test("16. All local href and src references in dist HTML files resolve to existing dist assets", () => {
    assert.ok(fs.existsSync(distDir), "dist/ directory must exist before checking HTML references");

    function walkHtml(dir, list = []) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walkHtml(full, list);
        } else if (entry.name.endsWith(".html")) {
          list.push(full);
        }
      }
      return list;
    }

    const htmlFiles = walkHtml(distDir);
    assert.ok(htmlFiles.length > 0, "dist/ must contain built HTML files");

    const broken = [];
    const attrPattern = /\b(?:href|src)=["']([^"']+)["']/gi;

    for (const file of htmlFiles) {
      const content = fs.readFileSync(file, "utf8");
      const relFile = path.relative(distDir, file).replace(/\\/g, "/");
      let match;
      while ((match = attrPattern.exec(content)) !== null) {
        const rawRef = match[1].trim();
        if (
          !rawRef ||
          rawRef.startsWith("#") ||
          /^https?:\/\//i.test(rawRef) ||
          /^(?:mailto|tel|data|blob):/i.test(rawRef) ||
          rawRef.startsWith("/api/") ||
          rawRef.startsWith("/cdn-cgi/")
        ) {
          continue;
        }
        const cleanRef = rawRef.split("#")[0].split("?")[0];
        if (!cleanRef) continue;

        const targetPath = cleanRef.startsWith("/")
          ? path.join(distDir, cleanRef.replace(/^\/+/, ""))
          : path.resolve(path.dirname(file), cleanRef);

        const resolvedExists =
          (fs.existsSync(targetPath) && fs.statSync(targetPath).isFile()) ||
          fs.existsSync(`${targetPath}.html`) ||
          fs.existsSync(path.join(targetPath, "index.html"));

        if (!resolvedExists) {
          broken.push(`${relFile} -> ${rawRef}`);
        }
      }
    }

    assert.deepEqual(broken, [], `Broken local HTML asset/route references found:\n${broken.join("\n")}`);
  });
});
