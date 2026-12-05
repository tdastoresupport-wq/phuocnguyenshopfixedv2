/**
 * Test Suite: Admin API Wiring Verification
 *
 * Kiểm thử toàn bộ 10 endpoint quản trị mới qua router chính thức: `handleAdminApi`
 *
 * 1. GET  /api/v1/admin/dashboard/net-reset-history
 * 2. POST /api/v1/admin/dashboard/net-reset (Super Admin Gating)
 * 3. GET  /api/v1/admin/products/:id/keys
 * 4. POST /api/v1/admin/products/:id/keys/preview
 * 5. POST /api/v1/admin/products/:id/keys/import
 * 6. POST /api/v1/admin/products/:id/keys/void
 * 7. GET  /api/v1/admin/products/:id/blindbox
 * 8. POST /api/v1/admin/products/:id/blindbox/preview
 * 9. POST /api/v1/admin/products/:id/blindbox/import
 * 10. POST /api/v1/admin/products/:id/blindbox/void
 */

import { test, describe, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

import { handleAdminApi } from "../src/api/admin/index.js";
import { sha256 } from "../src/lib/crypto.js";
import { UnauthorizedError, ForbiddenError } from "../src/lib/errors.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");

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
        const row = stmt.get(...params);
        if (!row) return null;
        if (col && typeof col === "string") return row[col];
        return row;
      },
      async all() {
        const stmt = db.prepare(query);
        const rows = stmt.all(...params);
        return { results: rows, success: true, meta: { changes: 0 } };
      },
      async run() {
        const stmt = db.prepare(query);
        const info = stmt.run(...params);
        return {
          success: true,
          meta: { changes: info.changes, last_row_id: Number(info.lastInsertRowid) },
        };
      },
    };
  }

  let batchQueue = Promise.resolve();

  return {
    rawDb: db,
    prepare(query) {
      return makeRunner(query, []);
    },
    exec(sql) {
      return db.exec(sql);
    },
    async batch(statements) {
      return new Promise((resolve, reject) => {
        batchQueue = batchQueue.then(async () => {
          db.exec("BEGIN TRANSACTION;");
          try {
            const results = [];
            for (const s of statements) {
              results.push(await s.run());
            }
            db.exec("COMMIT;");
            resolve(results);
          } catch (err) {
            try {
              db.exec("ROLLBACK;");
            } catch {}
            reject(err);
          }
        }).catch(reject);
      });
    },
  };
}

describe("Admin API Wiring Tests (/api/v1/admin/*)", () => {
  let db;
  let env;
  let adminToken = "adm_token_reg_111";
  let superToken = "adm_token_super_222";

  before(async () => {
    db = createMockD1();
    env = {
      DB: db,
      KEY_ENCRYPTION_KEY: TEST_SECRET,
    };

    // Seed admin và super_admin users
    const now = new Date().toISOString();
    db.exec(`
      INSERT INTO users (id, username, email, full_name, password_hash, role, status, created_at, updated_at)
      VALUES
        ('adm_reg_1', 'admin_regular', 'admin@zevx.store', 'Regular Admin', 'hash', 'admin', 'active', '${now}', '${now}'),
        ('adm_super_1', 'admin_super', 'boss@zevx.store', 'Super Admin Boss', 'hash', 'super_admin', 'active', '${now}', '${now}');
    `);

    const regHash = await sha256(adminToken);
    const superHash = await sha256(superToken);

    db.exec(`
      INSERT INTO user_sessions (id, user_id, token_hash, expires_at, created_at)
      VALUES
        ('sess_reg_1', 'adm_reg_1', '${regHash}', datetime('now', '+1 day'), '${now}'),
        ('sess_super_1', 'adm_super_1', '${superHash}', datetime('now', '+1 day'), '${now}');
    `);

    // Seed Category và Products cho tests
    db.exec(`
      INSERT INTO categories (id, name, slug, status, created_at, updated_at)
      VALUES ('cat_wiring_1', 'Wiring Test Cat', 'wiring-test', 'active', '${now}', '${now}');

      INSERT INTO products (id, category_id, name, slug, sku, price, stock_quantity, delivery_mode, status, created_at, updated_at)
      VALUES
        ('prod_key_wire', 'cat_wiring_1', 'License Key Pro', 'license-key-pro', 'SKU-KEY-WIRE', 100000, 0, 'key_pool', 'active', '${now}', '${now}'),
        ('prod_bb_wire', 'cat_wiring_1', 'Mystery Blind Box', 'mystery-blind-box', 'SKU-BB-WIRE', 50000, 0, 'blindbox_pool', 'active', '${now}', '${now}');
    `);
  });

  describe("1. Net Reset Endpoints", () => {
    test("GET /api/v1/admin/dashboard/net-reset-history -> 200 OK", async () => {
      const req = new Request("https://zevx.store/api/v1/admin/dashboard/net-reset-history?limit=10", {
        method: "GET",
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      const res = await handleAdminApi(req, env, new URL(req.url));
      assert.equal(res.status, 200);
      const json = await res.json();
      assert.equal(json.success, true);
      assert.ok(Array.isArray(json.data.items));
    });

    test("POST /api/v1/admin/dashboard/net-reset with regular admin -> 403 Forbidden", async () => {
      const req = new Request("https://zevx.store/api/v1/admin/dashboard/net-reset", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ idempotencyKey: "wire_net_reset_1", reason: "Attempt" }),
      });
      await assert.rejects(
        async () => {
          await handleAdminApi(req, env, new URL(req.url));
        },
        (err) => err instanceof ForbiddenError,
        "Regular admin must be rejected with 403 Forbidden"
      );
    });

    test("POST /api/v1/admin/dashboard/net-reset with super_admin -> 200 OK", async () => {
      const req = new Request("https://zevx.store/api/v1/admin/dashboard/net-reset", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${superToken}`,
        },
        body: JSON.stringify({ idempotencyKey: "wire_net_reset_super", reason: "Super reset test" }),
      });
      const res = await handleAdminApi(req, env, new URL(req.url));
      assert.equal(res.status, 200);
      const json = await res.json();
      assert.equal(json.success, true);
      assert.equal(json.data.net_after_reset, 0);
      assert.ok(json.data.reset_id);
    });
  });

  describe("2. Key Inventory Endpoints", () => {
    test("POST /api/v1/admin/products/:id/keys/preview -> 200 OK", async () => {
      const rawText = "KEY-AAAA-1111\nKEY-BBBB-2222\nKEY-AAAA-1111\n\n";
      const req = new Request("https://zevx.store/api/v1/admin/products/prod_key_wire/keys/preview", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ rawText }),
      });
      const res = await handleAdminApi(req, env, new URL(req.url));
      assert.equal(res.status, 200);
      const json = await res.json();
      assert.equal(json.success, true);
      assert.equal(json.data.toAdd, 2);
      assert.equal(json.data.batchDuplicates, 1);
      assert.equal(json.data.emptyLines, 2);
    });

    test("POST /api/v1/admin/products/:id/keys/import -> 200 OK", async () => {
      const rawText = "KEY-WIRE-001\nKEY-WIRE-002\nKEY-WIRE-003";
      const req = new Request("https://zevx.store/api/v1/admin/products/prod_key_wire/keys/import", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ rawText, idempotencyKey: "wire_key_import_1" }),
      });
      const res = await handleAdminApi(req, env, new URL(req.url));
      assert.equal(res.status, 200);
      const json = await res.json();
      assert.equal(json.success, true);
      assert.equal(json.data.addedCount, 3);
      assert.equal(json.data.availableStock, 3);
    });

    test("GET /api/v1/admin/products/:id/keys -> 200 OK and safe from secret leakage", async () => {
      const req = new Request("https://zevx.store/api/v1/admin/products/prod_key_wire/keys?limit=10", {
        method: "GET",
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      const res = await handleAdminApi(req, env, new URL(req.url));
      assert.equal(res.status, 200);
      const json = await res.json();
      assert.equal(json.success, true);
      assert.equal(json.data.stats.available, 3);
      assert.equal(json.data.keys.length, 3);
      assert.equal(json.data.inventoryEncryption?.configured, true);

      for (const k of json.data.keys) {
        assert.equal(k.key_ciphertext, undefined, "Ciphertext must not be exposed in list");
        assert.equal(k.key_iv, undefined, "IV must not be exposed in list");
        assert.ok(k.id);
        assert.equal(k.status, "available");
      }
    });

    test("POST /api/v1/admin/products/:id/keys/void -> 200 OK", async () => {
      // Lấy id của 1 key
      const listReq = new Request("https://zevx.store/api/v1/admin/products/prod_key_wire/keys?limit=1", {
        method: "GET",
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      const listRes = await handleAdminApi(listReq, env, new URL(listReq.url));
      const listJson = await listRes.json();
      const targetKeyId = listJson.data.keys[0].id;

      const voidReq = new Request("https://zevx.store/api/v1/admin/products/prod_key_wire/keys/void", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ keyId: targetKeyId, reason: "Void test" }),
      });
      const voidRes = await handleAdminApi(voidReq, env, new URL(voidReq.url));
      assert.equal(voidRes.status, 200);
      const voidJson = await voidRes.json();
      assert.equal(voidJson.success, true);
      assert.equal(voidJson.data.voidedCount, 1);
      assert.equal(voidJson.data.newAvailableStock, 2);
    });
  });

  describe("3. Blindbox Download Pool Endpoints", () => {
    test("POST /api/v1/admin/products/:id/blindbox/preview -> 200 OK", async () => {
      const rawText = "Gói Quà A | https://drive.google.com/file/d/abc/view?usp=sharing\nGói Quà B | https://drive.google.com/file/d/abc/view?usp=sharing\n";
      const req = new Request("https://zevx.store/api/v1/admin/products/prod_bb_wire/blindbox/preview", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ rawText, allowDuplicates: false }),
      });
      const res = await handleAdminApi(req, env, new URL(req.url));
      assert.equal(res.status, 200);
      const json = await res.json();
      assert.equal(json.success, true);
      // Normalized duplicate detection recognizes same target URL despite different titles
      assert.equal(json.data.toAdd, 1);
      assert.equal(json.data.batchDuplicates, 1);
    });

    test("POST /api/v1/admin/products/:id/blindbox/import -> 200 OK", async () => {
      const rawText = "Vật phẩm Rare | https://download.zevx.store/files/item-rare.zip\nVật phẩm Epic | https://download.zevx.store/files/item-epic.zip";
      const req = new Request("https://zevx.store/api/v1/admin/products/prod_bb_wire/blindbox/import", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ rawText, allowDuplicates: false, idempotencyKey: "wire_bb_import_1" }),
      });
      const res = await handleAdminApi(req, env, new URL(req.url));
      assert.equal(res.status, 200);
      const json = await res.json();
      assert.equal(json.success, true);
      assert.equal(json.data.addedCount, 2);
      assert.equal(json.data.availableStock, 2);
    });

    test("GET /api/v1/admin/products/:id/blindbox -> 200 OK and safe from URL leakage", async () => {
      const req = new Request("https://zevx.store/api/v1/admin/products/prod_bb_wire/blindbox?limit=10", {
        method: "GET",
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      const res = await handleAdminApi(req, env, new URL(req.url));
      assert.equal(res.status, 200);
      const json = await res.json();
      assert.equal(json.success, true);
      assert.equal(json.data.stats.available, 2);
      assert.equal(json.data.items.length, 2);

      for (const item of json.data.items) {
        assert.equal(item.url_ciphertext, undefined, "URL ciphertext must not be exposed");
        assert.equal(item.url_iv, undefined, "URL IV must not be exposed");
        assert.ok(item.id);
        assert.equal(item.status, "available");
      }
    });

    test("POST /api/v1/admin/products/:id/blindbox/void -> 200 OK", async () => {
      const listReq = new Request("https://zevx.store/api/v1/admin/products/prod_bb_wire/blindbox?limit=1", {
        method: "GET",
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      const listRes = await handleAdminApi(listReq, env, new URL(listReq.url));
      const listJson = await listRes.json();
      const targetItemId = listJson.data.items[0].id;

      const voidReq = new Request("https://zevx.store/api/v1/admin/products/prod_bb_wire/blindbox/void", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ itemId: targetItemId, reason: "Void blindbox item" }),
      });
      const voidRes = await handleAdminApi(voidReq, env, new URL(voidReq.url));
      assert.equal(voidRes.status, 200);
      const voidJson = await voidRes.json();
      assert.equal(voidJson.success, true);
      assert.equal(voidJson.data.voided_count, 1);
      assert.equal(voidJson.data.stats.available, 1);
    });
  });

  describe("4. Admin Product Delivery Mode Persistence", () => {
    test("POST, GET list and PUT preserve key_pool/blindbox_pool delivery modes", async () => {
      const createReq = new Request("https://zevx.store/api/v1/admin/products", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({
          name: "Delivery Mode Regression Product",
          sku: "MODE-REGRESSION-01",
          price: 129000,
          original_price: 150000,
          status: "draft",
          deliveryMode: "key_pool",
        }),
      });
      const createRes = await handleAdminApi(createReq, env, new URL(createReq.url));
      assert.equal(createRes.status, 201);
      const createdJson = await createRes.json();
      assert.equal(createdJson.success, true);
      assert.equal(createdJson.data.delivery_mode, "key_pool");
      const productId = createdJson.data.id;
      assert.ok(productId);

      const listReq = new Request(
        "https://zevx.store/api/v1/admin/products?search=Delivery%20Mode%20Regression",
        { method: "GET", headers: { Authorization: `Bearer ${adminToken}` } }
      );
      const listRes = await handleAdminApi(listReq, env, new URL(listReq.url));
      assert.equal(listRes.status, 200);
      const listJson = await listRes.json();
      const listedProduct = listJson.data.items.find((item) => item.id === productId);
      assert.ok(listedProduct, "Created product must appear in the Admin product list");
      assert.equal(listedProduct.delivery_mode, "key_pool");

      const updateReq = new Request(
        `https://zevx.store/api/v1/admin/products/${encodeURIComponent(productId)}`,
        {
          method: "PUT",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${adminToken}`,
          },
          body: JSON.stringify({ delivery_mode: "blindbox_pool" }),
        }
      );
      const updateRes = await handleAdminApi(updateReq, env, new URL(updateReq.url));
      assert.equal(updateRes.status, 200);
      const updateJson = await updateRes.json();
      assert.equal(updateJson.success, true);
      assert.equal(updateJson.data.delivery_mode, "blindbox_pool");
    });
  });

  describe("6. Inventory Crypto Health Endpoints", () => {
    test("GET /api/v1/admin/system/crypto-health with configured secret -> 200 OK", async () => {
      const req = new Request("https://zevx.store/api/v1/admin/system/crypto-health", {
        method: "GET",
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      const res = await handleAdminApi(req, env, new URL(req.url));
      assert.equal(res.status, 200);
      const json = await res.json();
      assert.equal(json.success, true);
      assert.equal(json.data.inventoryEncryption?.configured, true);
    });

    test("GET /api/v1/admin/system/crypto-health with missing secret -> 503 Service Unavailable", async () => {
      const req = new Request("https://zevx.store/api/v1/admin/system/crypto-health", {
        method: "GET",
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      const unconfiguredEnv = { DB: env.DB }; // Missing KEY_ENCRYPTION_KEY
      const res = await handleAdminApi(req, unconfiguredEnv, new URL(req.url));
      assert.equal(res.status, 503);
      const json = await res.json();
      assert.equal(json.success, true);
      assert.equal(json.data.inventoryEncryption?.configured, false);
      assert.equal(json.data.inventoryEncryption?.code, "KEY_ENCRYPTION_KEY_MISSING");
    });
  });

  describe("5. Global Security & Guardrails", () => {
    test("Unauthenticated request throws UnauthorizedError (401)", async () => {
      const req = new Request("https://zevx.store/api/v1/admin/products/prod_key_wire/keys", {
        method: "GET",
      });
      await assert.rejects(
        async () => {
          await handleAdminApi(req, env, new URL(req.url));
        },
        (err) => err instanceof UnauthorizedError
      );
    });

    test("Wrong HTTP method on preview endpoint returns 405 Method Not Allowed", async () => {
      const req = new Request("https://zevx.store/api/v1/admin/products/prod_key_wire/keys/preview", {
        method: "GET",
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      const res = await handleAdminApi(req, env, new URL(req.url));
      assert.equal(res.status, 405);
    });
  });
});
