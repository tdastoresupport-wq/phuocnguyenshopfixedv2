/**
 * ZevX Store — Comprehensive Test Suite for Free Fire Blind Box Account Module
 * (ZevX FF Mystery Vault)
 *
 * File: tests/ff-blindbox-accounts.test.js
 */

import { test, describe, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");

// Services & Repositories
import {
  parseAndValidateJsonlAccounts,
  ALLOWED_RARITIES,
  FORBIDDEN_CREDENTIAL_PATTERNS,
} from "../src/lib/ff-blindbox-validator.js";
import { InventoryCryptoService } from "../src/services/inventory-crypto.service.js";
import { FFBlindboxRepository } from "../src/db/ff-blindbox.repository.js";
import { FFBlindBoxEngineService, getSecureRandomInt } from "../src/services/ff-blindbox-engine.service.js";
import { AdminFFBlindboxService } from "../src/services/admin/ff-blindbox.service.js";
import { ProductsRepository } from "../src/db/products.repository.js";
import { OrdersRepository } from "../src/db/orders.repository.js";
import { OrderService } from "../src/services/order.service.js";
import { AdminOrdersService } from "../src/services/admin/orders.service.js";
import { generateId, sha256 } from "../src/lib/crypto.js";
import {
  ValidationError,
  ConflictError,
  ForbiddenError,
  UnauthorizedError,
  NotFoundError,
} from "../src/lib/errors.js";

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
    async exec(rawSql) {
      return db.exec(rawSql);
    },
  };
}

describe("FF Blindbox: Unit Validation & Crypto Tests", () => {
  test("Validator: validates valid JSONL lines with rarity and positive weight", () => {
    const validLines = [
      JSON.stringify({
        payload: "ff_player_01:Password123!",
        rarity_tier: "legendary",
        weight: 10,
        public_metadata: { level: 65, rank: "Heroic", skins: 45 },
      }),
      JSON.stringify({
        payload: "ff_player_02:SecretPass888",
        rarity_tier: "epic",
        weight: 25,
      }),
      JSON.stringify({
        payload: "ff_player_03:Basic12345",
        rarity_tier: "common",
        weight: 100,
      }),
    ].join("\n");

    const result = parseAndValidateJsonlAccounts(validLines);
    assert.equal(result.validItems.length, 3);
    assert.equal(result.errors.length, 0);
    assert.equal(result.validItems[0].rarity_tier, "legendary");
    assert.equal(result.validItems[0].weight, 10);
    assert.equal(result.validItems[0].public_metadata.level, 65);
  });

  test("Validator: strictly rejects forbidden 3rd party auth credentials", () => {
    const forbiddenCases = [
      { payload: "https://facebook.com/login?u=123", rarity_tier: "rare", weight: 10 },
      { payload: "gmail.com:myemail@gmail.com:pass", rarity_tier: "rare", weight: 10 },
      { payload: "appleid.apple.com:token", rarity_tier: "rare", weight: 10 },
      { payload: "ya29.a0AfH6SM...oauth_token", rarity_tier: "rare", weight: 10 },
      { payload: "EAABwz...facebook_token", rarity_tier: "rare", weight: 10 },
      { payload: "account:pass|otp=123456", rarity_tier: "rare", weight: 10 },
      { payload: "account:pass|2fa_secret=JBSWY3DPEHPK3PXP", rarity_tier: "rare", weight: 10 },
      { payload: "account:pass|recovery_codes=ABC,DEF", rarity_tier: "rare", weight: 10 },
      { payload: "account:pass|session_cookie=datr=1234", rarity_tier: "rare", weight: 10 },
    ];

    for (const c of forbiddenCases) {
      const res = parseAndValidateJsonlAccounts(JSON.stringify(c));
      assert.equal(res.validItems.length, 0, `Expected rejection for: ${c.payload}`);
      assert.equal(res.errors.length, 1);
      assert.match(res.errors[0].message, /nghiêm cấm|bảo mật bên thứ ba/i);
    }
  });

  test("Validator: rejects invalid JSON, negative weights, and unknown rarities", () => {
    const invalidLines = [
      "{ broken json",
      JSON.stringify({ payload: "", rarity_tier: "epic", weight: 10 }),
      JSON.stringify({ payload: "test:pass", rarity_tier: "god_tier", weight: 10 }),
      JSON.stringify({ payload: "test:pass", rarity_tier: "rare", weight: 0 }),
      JSON.stringify({ payload: "test:pass", rarity_tier: "rare", weight: -5 }),
    ].join("\n");

    const res = parseAndValidateJsonlAccounts(invalidLines);
    assert.equal(res.validItems.length, 0);
    assert.equal(res.errors.length, 5);
  });

  test("Crypto: AES-256-GCM encryption and decryption round-trip with HMAC fingerprinting", async () => {
    const secret = TEST_SECRET;
    const payload = "ff_ninja_pro:SuperSecret999@";

    const enc = await InventoryCryptoService.encryptKey(payload, secret);
    assert.ok(enc.ciphertext);
    assert.ok(enc.iv);
    assert.equal(enc.version, 1);

    const fp = await InventoryCryptoService.computeFingerprint(payload, secret);
    assert.ok(fp);
    assert.equal(fp.length, 64);

    const decrypted = await InventoryCryptoService.decryptKey(enc.ciphertext, enc.iv, secret);
    assert.equal(decrypted, payload);
  });

  test("Crypto: tampering with ciphertext fails authentication tag", async () => {
    const secret = TEST_SECRET;
    const enc = await InventoryCryptoService.encryptKey("valid_payload", secret);

    // Corrupt ciphertext
    const tampered = enc.ciphertext.slice(0, -4) + "AAAA";
    await assert.rejects(
      async () => {
        await InventoryCryptoService.decryptKey(tampered, enc.iv, secret);
      },
      /Không thể giải mã|Decryption failed|cipher operation failed/i
    );
  });

  test("Crypto: missing KEY_ENCRYPTION_KEY fails closed", async () => {
    await assert.rejects(
      async () => {
        await InventoryCryptoService.encryptKey("test", null);
      },
      /KEY_ENCRYPTION_KEY/
    );
  });

  test("Random: getSecureRandomInt provides values in exact range [0, max)", () => {
    for (let i = 0; i < 50; i++) {
      const val = getSecureRandomInt(10);
      assert.ok(val >= 0 && val < 10, `Value ${val} out of range [0, 10)`);
    }
  });
});

describe("FF Blindbox: Integration Suite (D1 & Commerce Flow)", () => {
  let db;
  let adminUserId;
  let superAdminUserId;
  let customerUserId;
  let testProductId;
  let testPoolId;

  before(async () => {
    db = createMockD1();

    // Create superadmin user
    superAdminUserId = generateId();
    await db.prepare(
      `INSERT INTO users (id, username, email, full_name, password_hash, role, status) VALUES (?, 'superadmin', ?, 'Super Admin', ?, 'super_admin', 'active')`
    ).bind(superAdminUserId, "superadmin@zevx.test", "hash").run();

    // Create admin user
    adminUserId = generateId();
    await db.prepare(
      `INSERT INTO users (id, username, email, full_name, password_hash, role, status) VALUES (?, 'admin', ?, 'Admin', ?, 'admin', 'active')`
    ).bind(adminUserId, "admin@zevx.test", "hash").run();

    // Create regular user
    customerUserId = generateId();
    await db.prepare(
      `INSERT INTO users (id, username, email, full_name, password_hash, role, status) VALUES (?, 'customer', ?, 'Customer', ?, 'customer', 'active')`
    ).bind(customerUserId, "customer@zevx.test", "hash").run();

    // Create test category and product
    const existingCat = await db.prepare("SELECT id FROM categories LIMIT 1").first();
    const catId = existingCat?.id || generateId();
    if (!existingCat) {
      await db.prepare(
        `INSERT INTO categories (id, name, slug, status) VALUES (?, 'Tài khoản', 'ff-accounts', 'active')`
      ).bind(catId).run();
    }

    testProductId = generateId();
    await db.prepare(
      `INSERT INTO products (id, category_id, name, slug, sku, price, stock_quantity, delivery_mode, status)
       VALUES (?, ?, 'Túi Mù Acc Free Fire VIP', 'tui-mu-acc-free-fire-vip', 'FF-VAULT-TEST-001', 50000, 100, 'blindbox_pool', 'active')`
    ).bind(testProductId, catId).run();
  });

  test("Pool Creation: defaults to unverified compliance and draft status", async () => {
    const pool = await AdminFFBlindboxService.createPool(
      db,
      {
        name: "Kho Acc Free Fire Mùa 2026",
        description: "Kho tài khoản Free Fire tuyển chọn",
        status: "draft",
      },
      adminUserId
    );

    testPoolId = pool.id;
    assert.equal(pool.compliance_status, "unverified");
    assert.equal(pool.status, "draft");
    assert.equal(pool.approved_by, null);
    assert.equal(pool.authorization_reference, null);
  });

  test("Compliance Gate: non-superadmin cannot approve compliance", async () => {
    await assert.rejects(
      async () => {
        await AdminFFBlindboxService.updatePoolCompliance(
          db,
          testPoolId,
          {
            compliance_status: "approved",
            authorization_reference: "DECISION-REF-FF-2026",
          },
          adminUserId
        );
      },
      ForbiddenError
    );
  });

  test("Compliance Gate: superadmin approves compliance with valid reference", async () => {
    const updated = await AdminFFBlindboxService.updatePoolCompliance(
      db,
      testPoolId,
      {
        compliance_status: "approved",
        authorization_reference: "OFFICIAL-GARENA-AUTH-2026-X9",
      },
      { id: superAdminUserId, role: "super_admin" }
    );

    assert.equal(updated.compliance_status, "approved");
    assert.equal(updated.status, "active");
    assert.equal(updated.approved_by, superAdminUserId);
    assert.equal(updated.authorization_reference, "OFFICIAL-GARENA-AUTH-2026-X9");
    assert.ok(updated.approved_at);
  });

  test("Product Configuration: links product to FF Blindbox pool", async () => {
    const config = await AdminFFBlindboxService.updateProductConfig(
      db,
      testProductId,
      {
        poolId: testPoolId,
        enabled: 1,
      },
      adminUserId
    );

    assert.equal(config.product_id, testProductId);
    assert.equal(config.pool_id, testPoolId);
    assert.equal(config.enabled, 1);
  });

  test("Bulk Import: imports accounts with AES-256-GCM encryption & skips duplicates", async () => {
    const importLines = [
      JSON.stringify({ payload: "ff_acc_mythic_01:Pass1!", rarity_tier: "mythic", weight: 1, public_metadata: { evo_weapons: 5 } }),
      JSON.stringify({ payload: "ff_acc_legendary_01:Pass2@", rarity_tier: "legendary", weight: 5, public_metadata: { level: 70 } }),
      JSON.stringify({ payload: "ff_acc_epic_01:Pass3#", rarity_tier: "epic", weight: 15, public_metadata: { rank: "Heroic" } }),
      JSON.stringify({ payload: "ff_acc_rare_01:Pass4$", rarity_tier: "rare", weight: 30 }),
      JSON.stringify({ payload: "ff_acc_common_01:Pass5%", rarity_tier: "common", weight: 50 }),
      // Duplicate of first account
      JSON.stringify({ payload: "ff_acc_mythic_01:Pass1!", rarity_tier: "mythic", weight: 1 }),
    ].join("\n");

    const batchRes = await AdminFFBlindboxService.importAccounts(
      db,
      testPoolId,
      {
        rawJsonlText: importLines,
        idempotencyKey: "BATCH-TEST-001",
      },
      adminUserId,
      { KEY_ENCRYPTION_KEY: TEST_SECRET }
    );

    assert.equal(batchRes.addedCount, 5);
    assert.equal(batchRes.duplicateCount, 1);

    const stats = await FFBlindboxRepository.getPoolStats(db, testPoolId);
    assert.equal(stats.total_accounts, 5);
    assert.equal(stats.available_accounts, 5);
  });

  test("Odds Calculation: computes live probabilities based on available inventory weights", async () => {
    const odds = await FFBlindboxRepository.calculateLiveProbabilities(db, testPoolId);
    assert.ok(Array.isArray(odds));
    assert.equal(odds.length, 5);

    // Sum of probabilities must equal 100%
    const totalProb = odds.reduce((sum, o) => sum + o.probability_percent, 0);
    assert.ok(Math.abs(totalProb - 100) < 0.2, `Total probability should be ~100%, got ${totalProb}`);
  });

  let heldOrderId;
  let heldOrderItemId;

  test("Order Creation: creates active inventory hold atomically", async () => {
    const orderRes = await OrderService.createOrder(db, {
      userId: customerUserId,
      customerName: "Nguyễn Văn Test",
      customerEmail: "customer@zevx.test",
      customerPhone: "0901234567",
      items: [{ productId: testProductId, quantity: 2 }],
      paymentMethod: "vietqr",
    });

    assert.ok(orderRes.order);
    assert.equal(orderRes.order.payment_status, "unpaid");

    heldOrderId = orderRes.order.id;
    heldOrderItemId = orderRes.order.items[0].id;

    // Check hold was created in ff_blindbox_account_holds
    const hold = await FFBlindboxRepository.getHoldByOrderItemId(db, heldOrderItemId);
    assert.ok(hold);
    assert.equal(hold.pool_id, testPoolId);
    assert.equal(hold.quantity, 2);
    assert.equal(hold.remaining_quantity, 2);
    assert.equal(hold.status, "active");

    // Net available count must now reflect the hold (5 - 2 = 3)
    const netCount = await FFBlindboxRepository.countNetAvailableAccounts(db, testPoolId);
    assert.equal(netCount, 3);
  });

  test("Order Cancellation: releases hold back to pool", async () => {
    // Create a temporary order to cancel
    const cancelOrderRes = await OrderService.createOrder(db, {
      userId: customerUserId,
      customerName: "Test Cancel",
      customerEmail: "cancel@zevx.test",
      customerPhone: "0901234567",
      items: [{ productId: testProductId, quantity: 1 }],
      paymentMethod: "vietqr",
    });

    const cancelOrderId = cancelOrderRes.order.id;
    const cancelOrderItemId = cancelOrderRes.order.items[0].id;

    // Cancel order via AdminOrdersService
    await AdminOrdersService.updateOrderStatus(
      db,
      cancelOrderId,
      {
        status: "cancelled",
        note: "Customer cancelled",
      },
      adminUserId
    );

    // Hold must be released
    const hold = await FFBlindboxRepository.getHoldByOrderItemId(db, cancelOrderItemId);
    assert.equal(hold.status, "released");
    assert.ok(hold.released_at);
  });

  test("Payment Fulfillment: draws accounts with server-side randomness & writes immutable deliveries", async () => {
    // Fulfill the held order (heldOrderId)
    const env = { KEY_ENCRYPTION_KEY: TEST_SECRET };

    // Mark order as paid in db to simulate payment confirmation
    await db.prepare("UPDATE orders SET payment_status = 'paid' WHERE id = ?").bind(heldOrderId).run();

    const deliveries = await FFBlindBoxEngineService.fulfillOrder(db, heldOrderId, {
      env,
      userId: customerUserId,
    });

    assert.equal(deliveries.length, 2);

    // Verify hold is consumed
    const hold = await FFBlindboxRepository.getHoldByOrderItemId(db, heldOrderItemId);
    assert.equal(hold.status, "consumed");
    assert.equal(hold.remaining_quantity, 0);

    // Verify delivery ledger has 2 entries
    const ledger = await FFBlindboxRepository.getDeliveriesByOrderItem(db, heldOrderItemId);
    assert.equal(ledger.length, 2);
    assert.ok(ALLOWED_RARITIES.includes(ledger[0].rarity_snapshot || ledger[0].rarity_tier));
    assert.ok(ALLOWED_RARITIES.includes(ledger[1].rarity_snapshot || ledger[1].rarity_tier));

    // Verify accounts in inventory are marked delivered
    for (const d of ledger) {
      const acc = await FFBlindboxRepository.getAccountById(db, d.inventory_id);
      assert.equal(acc.status, "delivered");
      assert.equal(acc.order_id, heldOrderId);
      assert.equal(acc.order_item_id, heldOrderItemId);
    }

    // Verify authorized user can retrieve decrypted deliveries via attachPaidDeliveries
    const fetchedOrder = await OrdersRepository.findById(db, heldOrderId);
    await OrdersRepository.attachPaidDeliveries(db, fetchedOrder, {
      isAuthorized: true,
      env: { KEY_ENCRYPTION_KEY: TEST_SECRET },
    });

    const item = fetchedOrder.items[0];
    assert.ok(Array.isArray(item.ff_deliveries));
    assert.equal(item.ff_deliveries.length, 2);
    assert.ok(item.ff_deliveries[0].credentials.account_id);
  });

  test("Idempotency: duplicate fulfillOrder call returns identical deliveries without redrawing", async () => {
    const env = { KEY_ENCRYPTION_KEY: TEST_SECRET };

    const firstDeliveries = await FFBlindBoxEngineService.fulfillOrder(db, heldOrderId, {
      env,
      userId: customerUserId,
    });
    const secondDeliveries = await FFBlindBoxEngineService.fulfillOrder(db, heldOrderId, {
      env,
      userId: customerUserId,
    });

    assert.equal(firstDeliveries.length, secondDeliveries.length);
    assert.equal(firstDeliveries[0].id, secondDeliveries[0].id);
    assert.equal(firstDeliveries[0].inventory_account_id, secondDeliveries[0].inventory_account_id);
    assert.equal(firstDeliveries[1].id, secondDeliveries[1].id);
  });

  test("Database Invariants: triggers prevent illegal mutations on delivered inventory & delivery records", async () => {
    // 1. Cannot delete delivered account
    const deliveredAcc = await db.prepare(
      "SELECT id FROM ff_blindbox_accounts WHERE status = 'delivered' LIMIT 1"
    ).first();
    assert.ok(deliveredAcc);

    await assert.rejects(
      async () => {
        await db.prepare("DELETE FROM ff_blindbox_accounts WHERE id = ?").bind(deliveredAcc.id).run();
      },
      /IMMUTABLE_DELIVERY|Cannot delete|trigger/i
    );

    // 2. Cannot revert delivered account to available
    await assert.rejects(
      async () => {
        await db.prepare("UPDATE ff_blindbox_accounts SET status = 'available' WHERE id = ?").bind(deliveredAcc.id).run();
      },
      /trigger|cannot revert delivered|IMMUTABLE/i
    );

    // 3. Cannot update immutable delivery ledger
    const delivery = await db.prepare("SELECT id FROM ff_blindbox_account_deliveries LIMIT 1").first();
    assert.ok(delivery);

    await assert.rejects(
      async () => {
        await db.prepare("UPDATE ff_blindbox_account_deliveries SET rarity_snapshot = 'mythic' WHERE id = ?").bind(delivery.id).run();
      },
      /trigger|immutable/i
    );

    // 4. Cannot delete delivery ledger record
    await assert.rejects(
      async () => {
        await db.prepare("DELETE FROM ff_blindbox_account_deliveries WHERE id = ?").bind(delivery.id).run();
      },
      /trigger|immutable/i
    );
  });
});
