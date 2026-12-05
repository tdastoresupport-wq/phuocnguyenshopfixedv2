/**
 * ZevX Store — Free Fire Blind Box Real Concurrency & Race Condition Verification
 * (tests/ff-blindbox-concurrency.test.js)
 *
 * Implements real multi-threaded concurrency testing using node:worker_threads
 * and a temporary file-backed SQLite database (WAL mode).
 *
 * Scenarios tested across independent OS threads:
 * 1. 20 concurrent threads attempting to hold accounts from a pool with only 3 accounts -> exactly 3 succeed, 0 oversold.
 * 2. 10 concurrent threads simultaneously fulfilling the exact same paid order -> exactly 1 succeeds, idempotent.
 * 3. 10 concurrent distinct orders drawing from 10 available accounts -> exactly 10 succeed, 0 duplicates.
 */

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");
const workerScriptPath = path.join(__dirname, "ff-blindbox-concurrency-worker.js");

const dbPath = path.join(
  os.tmpdir(),
  `zevx_ff_concurrency_${Date.now()}_${Math.random().toString(36).slice(2)}.db`
);

let mainDb = null;

function runConcurrentWorkers(scenario, count) {
  const promises = [];
  for (let i = 1; i <= count; i++) {
    const p = new Promise((resolve, reject) => {
      const worker = new Worker(workerScriptPath, {
        workerData: {
          scenario,
          workerId: i,
          dbPath,
        },
      });
      worker.on("message", (msg) => {
        resolve(msg);
      });
      worker.on("error", reject);
      worker.on("exit", (code) => {
        if (code !== 0) {
          reject(new Error(`Worker ${i} exited with code ${code}`));
        }
      });
    });
    promises.push(p);
  }
  return Promise.all(promises);
}

describe("ZevX FF Mystery Vault — Multi-Threaded Concurrency Verification Suite", () => {
  before(() => {
    mainDb = new DatabaseSync(dbPath);
    mainDb.exec("PRAGMA journal_mode = WAL;");
    mainDb.exec("PRAGMA busy_timeout = 10000;");
    mainDb.exec("PRAGMA foreign_keys = ON;");

    // Apply all migrations (0001 - 0022)
    const migrationsDir = path.join(rootDir, "migrations");
    const migrationFiles = fs
      .readdirSync(migrationsDir)
      .filter((f) => f.endsWith(".sql"))
      .sort();

    for (const f of migrationFiles) {
      const sql = fs.readFileSync(path.join(migrationsDir, f), "utf8");
      mainDb.exec(sql);
    }

    // Seed shared base records: user, category, product
    mainDb.prepare(`
      INSERT INTO users (id, username, email, full_name, password_hash, role, status)
      VALUES ('user_customer_race', 'race_user', 'race@zevx.store', 'Race Customer', 'hash', 'customer', 'active');
    `).run();

    const existingCat = mainDb.prepare("SELECT id FROM categories LIMIT 1").get();
    const catId = existingCat?.id || "cat_race_default";
    if (!existingCat) {
      mainDb.prepare(`
        INSERT INTO categories (id, name, slug, status)
        VALUES ('cat_race_default', 'Accounts', 'race-accounts', 'active');
      `).run();
    }

    mainDb.prepare(`
      INSERT INTO products (id, category_id, name, slug, sku, price, stock_quantity, delivery_mode, status)
      VALUES ('prod_race_ff', ?, 'Túi Mù Free Fire Race Test', 'tui-mu-ff-race-test', 'SKU-RACE-001', 50000, 100, 'blindbox_pool', 'active');
    `).run(catId);
  });

  after(() => {
    try {
      if (mainDb) {
        mainDb.close();
      }
      if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
      if (fs.existsSync(`${dbPath}-wal`)) fs.unlinkSync(`${dbPath}-wal`);
      if (fs.existsSync(`${dbPath}-shm`)) fs.unlinkSync(`${dbPath}-shm`);
    } catch {}
  });

  test("Scenario 1: 20 concurrent threads competing for 3 accounts -> exactly 3 holds created, 0 overselling", async () => {
    // 1. Setup pool with exactly 3 accounts
    mainDb.prepare(`
      INSERT INTO ff_blindbox_pools (id, name, status, compliance_status, authorization_reference)
      VALUES ('pool_race_depletion', 'Pool Depletion Race', 'active', 'approved', 'AUTH-RACE-001');
    `).run();

    for (let i = 1; i <= 3; i++) {
      mainDb.prepare(`
        INSERT INTO ff_blindbox_accounts (
          id, pool_id, payload_ciphertext, payload_iv, payload_fingerprint,
          payload_version, rarity_tier, weight, status
        ) VALUES (?, 'pool_race_depletion', 'ciphertext', 'iv', ?, 1, 'common', 10, 'available');
      `).run(`acc_depletion_${i}`, `fp_depletion_${i}`);
    }

    // Pre-create orders and order_items for all 20 worker threads
    for (let i = 1; i <= 20; i++) {
      mainDb.prepare(`
        INSERT INTO orders (id, order_code, customer_name, customer_email, subtotal, total_amount, payment_status, order_status)
        VALUES (?, ?, 'Race User', 'race@zevx.store', 50000, 50000, 'unpaid', 'pending');
      `).run(`order_race_${i}`, `ZX-RACE-HOLD-${i}`);

      mainDb.prepare(`
        INSERT INTO order_items (id, order_id, product_id, product_name_snapshot, product_sku_snapshot, unit_price, quantity, total_price)
        VALUES (?, ?, 'prod_race_ff', 'Túi Mù Test', 'SKU-001', 50000, 1, 50000);
      `).run(`order_item_race_${i}`, `order_race_${i}`);
    }

    // 2. Run 20 concurrent workers trying to acquire hold
    const results = await runConcurrentWorkers("SCENARIO_1_HOLD_RACE", 20);

    const acquiredCount = results.filter((r) => r.acquired === true).length;
    const rejectedCount = results.filter((r) => r.acquired === false).length;

    assert.equal(acquiredCount, 3, "Exactly 3 workers must acquire a hold");
    assert.equal(rejectedCount, 17, "Exactly 17 workers must be rejected (OUT_OF_STOCK)");

    // 3. Verify database state
    const holds = mainDb.prepare(`
      SELECT COUNT(*) AS total_holds, SUM(quantity) AS total_held_qty
      FROM ff_blindbox_account_holds
      WHERE pool_id = 'pool_race_depletion' AND status = 'active';
    `).get();

    assert.equal(Number(holds.total_holds), 3);
    assert.equal(Number(holds.total_held_qty), 3);
  });

  test("Scenario 2: 10 concurrent threads fulfilling the exact same paid order -> exactly 1 succeeds, idempotent", async () => {
    // 1. Setup pool, account, order, item, and active hold
    mainDb.prepare(`
      INSERT INTO ff_blindbox_pools (id, name, status, compliance_status, authorization_reference)
      VALUES ('pool_race_idemp', 'Pool Idempotency Race', 'active', 'approved', 'AUTH-RACE-002');
    `).run();

    mainDb.prepare(`
      INSERT INTO ff_blindbox_accounts (
        id, pool_id, payload_ciphertext, payload_iv, payload_fingerprint,
        payload_version, rarity_tier, weight, status
      ) VALUES ('acc_idemp_1', 'pool_race_idemp', 'ciphertext', 'iv', 'fp_idemp_1', 1, 'mythic', 1, 'available');
    `).run();

    mainDb.prepare(`
      INSERT INTO orders (id, order_code, customer_name, customer_email, subtotal, total_amount, payment_status, order_status)
      VALUES ('ord_idemp_1', 'ZX-RACE-IDEMP', 'Race User', 'race@zevx.store', 50000, 50000, 'paid', 'processing');
    `).run();

    mainDb.prepare(`
      INSERT INTO order_items (id, order_id, product_id, product_name_snapshot, product_sku_snapshot, unit_price, quantity, total_price)
      VALUES ('item_idemp_1', 'ord_idemp_1', 'prod_race_ff', 'Túi Mù Test', 'SKU-001', 50000, 1, 50000);
    `).run();

    mainDb.prepare(`
      INSERT INTO ff_blindbox_account_holds (
        id, pool_id, order_id, order_item_id, user_id, quantity, remaining_quantity, status, expires_at
      ) VALUES ('hold_idemp_single', 'pool_race_idemp', 'ord_idemp_1', 'item_idemp_1', 'user_customer_race', 1, 1, 'active', datetime('now', '+30 minutes'));
    `).run();

    // 2. Run 10 concurrent workers trying to fulfill the same order
    const results = await runConcurrentWorkers("SCENARIO_2_FULFILLMENT_IDEMPOTENCY", 10);

    const fulfilledCount = results.filter((r) => r.fulfilled === true).length;
    const skippedCount = results.filter((r) => r.fulfilled === false && r.alreadyFulfilled === true).length;

    assert.equal(fulfilledCount, 1, "Exactly 1 worker must fulfill the order");
    assert.equal(skippedCount, 9, "Remaining 9 workers must detect order already fulfilled");

    // 3. Verify ledger has exactly 1 delivery
    const deliveryRows = mainDb.prepare(`
      SELECT COUNT(*) AS total_deliveries
      FROM ff_blindbox_account_deliveries
      WHERE order_id = 'ord_idemp_1';
    `).get();

    assert.equal(Number(deliveryRows.total_deliveries), 1);
  });

  test("Scenario 3: 10 concurrent distinct orders drawing from 10 available accounts -> zero overlap, all 10 distinct", async () => {
    // 1. Setup pool with 10 accounts and 10 orders
    mainDb.prepare(`
      INSERT INTO ff_blindbox_pools (id, name, status, compliance_status, authorization_reference)
      VALUES ('pool_race_contention', 'Pool Contention Race', 'active', 'approved', 'AUTH-RACE-003');
    `).run();

    for (let i = 1; i <= 10; i++) {
      mainDb.prepare(`
        INSERT INTO ff_blindbox_accounts (
          id, pool_id, payload_ciphertext, payload_iv, payload_fingerprint,
          payload_version, rarity_tier, weight, status
        ) VALUES (?, 'pool_race_contention', 'ciphertext', 'iv', ?, 1, 'epic', 10, 'available');
      `).run(`acc_contention_${i}`, `fp_contention_${i}`);

      mainDb.prepare(`
        INSERT INTO orders (id, order_code, customer_name, customer_email, subtotal, total_amount, payment_status, order_status)
        VALUES (?, ?, 'Race User', 'race@zevx.store', 50000, 50000, 'paid', 'processing');
      `).run(`ord_contention_${i}`, `ZX-CONTENTION-${i}`);

      mainDb.prepare(`
        INSERT INTO order_items (id, order_id, product_id, product_name_snapshot, product_sku_snapshot, unit_price, quantity, total_price)
        VALUES (?, ?, 'prod_race_ff', 'Túi Mù Test', 'SKU-001', 50000, 1, 50000);
      `).run(`item_contention_${i}`, `ord_contention_${i}`);
    }

    // 2. Run 10 concurrent workers drawing accounts
    const results = await runConcurrentWorkers("SCENARIO_3_DELIVERY_CONTENTION", 10);

    const acquiredResults = results.filter((r) => r.acquired === true);
    assert.equal(acquiredResults.length, 10, "All 10 workers must acquire an account");

    // 3. Verify all 10 acquired distinct accounts (no collision)
    const acquiredAccountIds = new Set(acquiredResults.map((r) => r.accountId));
    assert.equal(acquiredAccountIds.size, 10, "All 10 acquired accounts must be unique");

    // 4. Verify database state
    const remainingAvailable = mainDb.prepare(`
      SELECT COUNT(*) AS available
      FROM ff_blindbox_accounts
      WHERE pool_id = 'pool_race_contention' AND status = 'available';
    `).get();

    assert.equal(Number(remainingAvailable.available), 0, "No accounts should remain available");

    const totalDeliveries = mainDb.prepare(`
      SELECT COUNT(*) AS deliveries
      FROM ff_blindbox_account_deliveries
      WHERE pool_id = 'pool_race_contention';
    `).get();

    assert.equal(Number(totalDeliveries.deliveries), 10, "Exactly 10 deliveries recorded");
  });
});
