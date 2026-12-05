/**
 * ZevX Store V5 — True Concurrency & Race Condition Verification Suite
 *
 * Implements real multi-threaded concurrency testing using node:worker_threads
 * and a temporary file-backed SQLite database (WAL mode).
 *
 * Scenarios tested across independent OS threads:
 * 1. 50 concurrent workers buying the last inventory item (stock = 1) -> exactly 1 succeeds
 * 2. 20 concurrent workers claiming the same checkout idempotency key -> exactly 1 succeeds
 * 3. 30 concurrent webhooks delivering identical provider transaction ID -> exactly 1 processed
 * 4. 20 concurrent wallet debit requests exceeding balance -> balance never negative
 * 5. 20 concurrent order cancellation requests -> stock restored exactly once
 * 6. 20 concurrent service booking requests on capacity limit = 1 -> exactly 1 accepted
 * 7. 20 concurrent refund confirmations on same external reference -> exactly 1 confirmed
 * 8. 20 concurrent cart merge / creation operations on login -> single active cart
 * 9. 20 concurrent session revocation requests -> atomic revocation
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
const workerScriptPath = path.join(__dirname, "v5-concurrency-worker.js");

const dbPath = path.join(
  os.tmpdir(),
  `zevx_v5_concurrency_${Date.now()}_${Math.random().toString(36).slice(2)}.db`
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

describe("ZevX Store V5 — True Concurrency & Race Verification Suite", () => {
  before(() => {
    // Initialize file-backed SQLite database with all migrations
    mainDb = new DatabaseSync(dbPath);
    mainDb.exec("PRAGMA journal_mode = WAL;");
    mainDb.exec("PRAGMA busy_timeout = 10000;");
    mainDb.exec("PRAGMA foreign_keys = ON;");

    const migrationsDir = path.join(rootDir, "migrations");
    const files = fs
      .readdirSync(migrationsDir)
      .filter((f) => f.endsWith(".sql"))
      .sort();

    for (const file of files) {
      const sql = fs.readFileSync(path.join(migrationsDir, file), "utf8");
      mainDb.exec(sql);
    }
  });

  after(() => {
    if (mainDb) {
      try {
        mainDb.close();
      } catch {}
    }
    // Clean up temporary database files
    for (const ext of ["", "-wal", "-shm"]) {
      try {
        if (fs.existsSync(dbPath + ext)) {
          fs.unlinkSync(dbPath + ext);
        }
      } catch {}
    }
  });

  // =========================================================================
  // SCENARIO 1: 50 Concurrent Inventory Purchases (Stock = 1)
  // =========================================================================
  test("Scenario 1: 50 concurrent workers buying the last inventory item -> exactly 1 succeeds, 49 fail", async () => {
    mainDb.exec(`
      INSERT INTO products (id, sku, name, slug, price, stock_quantity, status)
      VALUES ('prod_race_stock', 'SKU-RACE-01', 'Flash Sale Product', 'flash-sale-product', 100000, 1, 'active');
    `);

    const results = await runConcurrentWorkers("SCENARIO_1_STOCK", 50);

    const acquired = results.filter((r) => r.result?.acquired === true);
    const unacquired = results.filter((r) => r.result?.acquired === false);

    assert.equal(acquired.length, 1, "Exactly 1 worker must acquire the single inventory item");
    assert.equal(unacquired.length, 49, "49 workers must fail with out of stock");

    const stock = mainDb.prepare("SELECT stock_quantity FROM products WHERE id = 'prod_race_stock';").get().stock_quantity;
    assert.equal(stock, 0, "Stock quantity must be strictly 0, never negative");
  });

  // =========================================================================
  // SCENARIO 2: 20 Concurrent Workers Claiming Same Checkout Idempotency Key
  // =========================================================================
  test("Scenario 2: 20 concurrent workers claiming identical checkout idempotency key -> exactly 1 claimed", async () => {
    const results = await runConcurrentWorkers("SCENARIO_2_IDEMPOTENCY", 20);

    const claimed = results.filter((r) => r.result?.claimed === true);
    const rejected = results.filter((r) => r.result?.claimed === false);

    assert.equal(claimed.length, 1, "Exactly 1 worker must succeed in inserting with the idempotency key");
    assert.equal(rejected.length, 19, "19 workers must be rejected by unique constraint");

    const count = mainDb.prepare("SELECT COUNT(*) as cnt FROM orders WHERE idempotency_key = 'race_idemp_key_unique';").get().cnt;
    assert.equal(count, 1, "Exactly 1 order row must exist with the idempotency key in D1");
  });

  // =========================================================================
  // SCENARIO 3: 30 Concurrent Webhooks with Identical Provider Transaction ID
  // =========================================================================
  test("Scenario 3: 30 concurrent webhooks delivering identical provider transaction ID -> exactly 1 processed", async () => {
    const results = await runConcurrentWorkers("SCENARIO_3_WEBHOOK", 30);

    const processed = results.filter((r) => r.result?.processed === true);
    const duplicates = results.filter((r) => r.result?.processed === false);

    assert.equal(processed.length, 1, "Exactly 1 webhook worker must claim the event lease");
    assert.equal(duplicates.length, 29, "29 workers must encounter unique constraint collision");

    const count = mainDb.prepare("SELECT COUNT(*) as cnt FROM payment_events WHERE provider = 'sepay' AND provider_event_id = 'race_sepay_event_dup';").get().cnt;
    assert.equal(count, 1, "Payment events table must contain exactly 1 event record");
  });

  // =========================================================================
  // SCENARIO 4: 20 Concurrent Wallet Debit Requests Exceeding Balance
  // =========================================================================
  test("Scenario 4: 20 concurrent wallet debit requests exceeding balance -> balance never negative", async () => {
    mainDb.exec(`
      INSERT INTO users (id, email, username, password_hash, full_name, role, status)
      VALUES ('user_race_wallet', 'race_wallet@zevx.store', 'racewallet', 'hash123', 'Race Wallet User', 'customer', 'active');

      INSERT INTO wallet_accounts (id, user_id, balance, status)
      VALUES ('wal_race_01', 'user_race_wallet', 50000, 'active');
    `);

    // 20 workers attempt to debit 10,000 VND each. Balance is 50,000. Exactly 5 must succeed!
    const results = await runConcurrentWorkers("SCENARIO_4_WALLET_DEBIT", 20);

    const debited = results.filter((r) => r.result?.debited === true);
    const rejected = results.filter((r) => r.result?.debited === false);

    assert.equal(debited.length, 5, "Exactly 5 debits of 10,000 VND must succeed for 50,000 VND balance");
    assert.equal(rejected.length, 15, "15 debits must be rejected due to insufficient balance");

    const finalBalance = mainDb.prepare("SELECT balance FROM wallet_accounts WHERE user_id = 'user_race_wallet';").get().balance;
    assert.equal(finalBalance, 0, "Wallet balance must be exactly 0, never negative");
  });

  // =========================================================================
  // SCENARIO 5: 20 Concurrent Order Cancellations (Stock Restored Once)
  // =========================================================================
  test("Scenario 5: 20 concurrent order cancellations -> inventory restored exactly once", async () => {
    mainDb.exec(`
      INSERT INTO products (id, sku, name, slug, price, stock_quantity, status)
      VALUES ('prod_race_cancel_item', 'SKU-RACE-CANC', 'Cancel Test Item', 'cancel-test-item', 20000, 10, 'active');

      INSERT INTO orders (id, order_code, customer_name, customer_email, subtotal, total_amount, payment_status, order_status)
      VALUES ('ord_race_cancel_1', 'ZX-CANCEL-RACE', 'Cancel Cust', 'cancel@zevx.store', 60000, 60000, 'unpaid', 'pending');
    `);

    const results = await runConcurrentWorkers("SCENARIO_5_ORDER_CANCEL", 20);

    const restored = results.filter((r) => r.result?.restored === true);
    const ignored = results.filter((r) => r.result?.restored === false);

    assert.equal(restored.length, 1, "Exactly 1 cancellation worker must insert restoration record");
    assert.equal(ignored.length, 19, "19 cancellations must collide and be prevented from restoring stock");

    const stock = mainDb.prepare("SELECT stock_quantity FROM products WHERE id = 'prod_race_cancel_item';").get().stock_quantity;
    assert.equal(stock, 13, "Stock must be incremented by 3 exactly once (10 -> 13), never over-restored");

    const restorationCount = mainDb.prepare("SELECT COUNT(*) as cnt FROM order_inventory_restorations WHERE order_id = 'ord_race_cancel_1';").get().cnt;
    assert.equal(restorationCount, 1, "Order inventory restorations table must contain exactly 1 entry");
  });

  // =========================================================================
  // SCENARIO 6: 20 Concurrent Service Bookings on Capacity Limit = 1
  // =========================================================================
  test("Scenario 6: 20 concurrent service booking requests on capacity limit = 1 -> exactly 1 accepted", async () => {
    mainDb.exec(`
      INSERT INTO service_groups (id, name, slug)
      VALUES ('grp_race_1', 'Race Group', 'race-group');

      INSERT INTO services (id, group_id, name, slug, capacity_limit, current_queue, status)
      VALUES ('srv_race_cap', 'grp_race_1', 'Single Slot Service', 'single-slot-service', 1, 0, 'active');
    `);

    const results = await runConcurrentWorkers("SCENARIO_6_SERVICE_CAPACITY", 20);

    const booked = results.filter((r) => r.result?.booked === true);
    const denied = results.filter((r) => r.result?.booked === false);

    assert.equal(booked.length, 1, "Exactly 1 booking must be accepted for capacity limit = 1");
    assert.equal(denied.length, 19, "19 bookings must be rejected due to capacity limit reached");

    const queue = mainDb.prepare("SELECT current_queue FROM services WHERE id = 'srv_race_cap';").get().current_queue;
    assert.equal(queue, 1, "Service queue must be exactly 1");
  });

  // =========================================================================
  // SCENARIO 7: 20 Concurrent Refund Confirmations on Same External Reference
  // =========================================================================
  test("Scenario 7: 20 concurrent refund confirmations on identical external reference -> exactly 1 confirmed", async () => {
    // Seed 20 orders and 20 refund requests
    for (let i = 1; i <= 20; i++) {
      mainDb.exec(`
        INSERT INTO orders (id, order_code, customer_name, customer_email, subtotal, total_amount, payment_status, order_status)
        VALUES ('ord_refund_race_${i}', 'ZX-REF-RACE-${i}', 'Cust ${i}', 'c${i}@zevx.store', 10000, 10000, 'paid', 'completed');

        INSERT INTO order_refund_requests (id, order_id, refund_type, amount, status, reason, requested_by)
        VALUES ('req_race_${i}', 'ord_refund_race_${i}', 'external_manual', 10000, 'refund_requested', 'Race reason', 'admin');
      `);
    }

    const results = await runConcurrentWorkers("SCENARIO_7_REFUND_EXTERNAL_REF", 20);

    const confirmed = results.filter((r) => r.result?.confirmed === true);
    const rejected = results.filter((r) => r.result?.confirmed === false);

    assert.equal(confirmed.length, 1, "Exactly 1 refund confirmation must succeed with the external reference");
    assert.equal(rejected.length, 19, "19 confirmations must fail with unique constraint on external reference");

    const confirmedCount = mainDb.prepare("SELECT COUNT(*) as cnt FROM order_refund_requests WHERE external_reference = 'REF_EXT_RACE_CONCURRENT' AND status = 'refund_confirmed';").get().cnt;
    assert.equal(confirmedCount, 1, "Exactly 1 refund request row must carry the confirmed external reference");
  });

  // =========================================================================
  // SCENARIO 8: 20 Concurrent Cart Merge / Creation Operations on Login
  // =========================================================================
  test("Scenario 8: 20 concurrent cart creations on login -> exactly 1 active cart per user", async () => {
    mainDb.exec(`
      INSERT INTO users (id, email, username, password_hash, full_name, role, status)
      VALUES ('user_race_cart', 'cart_user@zevx.store', 'cartuser', 'hash123', 'Cart Race User', 'customer', 'active');
    `);

    const results = await runConcurrentWorkers("SCENARIO_8_CART_MERGE", 20);

    const created = results.filter((r) => r.result?.created === true);
    const collided = results.filter((r) => r.result?.created === false);

    assert.equal(created.length, 1, "Exactly 1 active cart creation must succeed");
    assert.equal(collided.length, 19, "19 concurrent attempts must collide on uq_carts_one_active_per_user");

    const activeCarts = mainDb.prepare("SELECT COUNT(*) as cnt FROM carts WHERE user_id = 'user_race_cart' AND status = 'active';").get().cnt;
    assert.equal(activeCarts, 1, "User must have strictly 1 active cart in D1");
  });

  // =========================================================================
  // SCENARIO 9: 20 Concurrent Session Revocation Requests
  // =========================================================================
  test("Scenario 9: 20 concurrent session revocation requests -> atomic revocation", async () => {
    mainDb.exec(`
      INSERT INTO users (id, email, username, password_hash, full_name, role, status)
      VALUES ('user_race_sess', 'sess_user@zevx.store', 'sessuser', 'hash123', 'Session Race User', 'customer', 'active');

      INSERT INTO user_sessions (id, user_id, token_hash, expires_at)
      VALUES ('sess_race_rev_1', 'user_race_sess', 'token_hash_race_999', datetime('now', '+1 day'));
    `);

    const results = await runConcurrentWorkers("SCENARIO_9_SESSION_REVOCATION", 20);

    const revoked = results.filter((r) => r.result?.revoked === true);
    const noop = results.filter((r) => r.result?.revoked === false);

    assert.equal(revoked.length, 1, "Exactly 1 thread must perform the state flip from active to revoked");
    assert.equal(noop.length, 19, "19 threads must see session already revoked (0 rows changed)");

    const session = mainDb.prepare("SELECT revoked_at FROM user_sessions WHERE id = 'sess_race_rev_1';").get();
    assert.ok(session.revoked_at, "Session must have a non-null revoked_at timestamp");
  });
});
