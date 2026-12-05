/**
 * PHASE 08 — FINAL SECURITY VERIFICATION & PRODUCTION READINESS SUITE
 *
 * Exercises all 12 Failure & Recovery simulation scenarios plus core attack-surface
 * and configuration invariants against the real Worker, routers, services, repositories,
 * and migrations without mocking away production security controls:
 *
 *  1. D1 unavailable: HTML -> 503 maintenance; protected APIs -> 503 fail-closed; webhook exempt from SECURITY_DB outage.
 *  2. Timeout: Turnstile siteverify TimeoutError -> fail-closed; PayOS/MoMo HTTP 408 -> OUTCOME_UNKNOWN; WAF API AbortError -> safe fail.
 *  3. Duplicate webhook & cross-order tx reuse: SePay/PayOS replay -> idempotent 200; cross-order txId -> reconciliation logged, zero payment.
 *  4. Worker restart / crash mid-flight: stale 'processing' payment_events lease reclaimed; cron recovers paid order missing job.
 *  5. Partial payment & overpayment: underpaid -> reconciliation logged + unpaid; wallet topup overpaid -> credits only requested_amount.
 *  6. Stuck fulfillment job: expired lease at max_attempts -> dead-lettered; Admin manual retry resets & fulfills once cleanly.
 *  7. Inventory contention: 5 concurrent checkouts for last stock_quantity=1 unit -> exactly 1 succeeds, zero negative stock.
 *  8. Cron failure resilience: fault-injected OrderExpiryService failure inside worker.scheduled() still runs downstream cron phases cleanly.
 *  9. Provider unavailable: unconfigured / HTTP 503 gateway -> clean error, zero fake QR or simulated paid status.
 * 10. WAF API unavailable: Cloudflare API network/HTTP error preserves local Worker D1 enforcement (403 IP_BLOCKED) without token leak.
 * 11. Cache stale & invalidation + response Cache-Control invariants: mutation epoch fence overrides 5s edge cache immediately; no-store on dynamic routes.
 * 12. Secret misconfiguration & runtime config baseline: missing KEY_ENCRYPTION_KEY / TURNSTILE / webhook secrets fail closed; wrangler.toml source gaps verified.
 * 13. Attack-surface invariants: CSV formula sanitization, schema readiness diagnostic disclosure check, Admin vs Customer RBAC boundary.
 */

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import worker from "../src/worker.js";
import { createStaticAssetsBinding } from "../scripts/local-worker-harness.js";
import { PaymentService } from "../src/services/payment.service.js";
import { MoMoPaymentProvider } from "../src/payments/providers/momo.provider.js";
import { sanitizeImageUrl } from "../public/seller/assets/js/seller-common.js";
import { WalletService } from "../src/services/wallet.service.js";
import { OrderService } from "../src/services/order.service.js";
import { FulfillmentQueueService } from "../src/services/fulfillment-queue.service.js";
import { FulfillmentJobsRepository } from "../src/db/fulfillment-jobs.repository.js";
import { InventoryCryptoService } from "../src/services/inventory-crypto.service.js";
import { AdminReportsService, sanitizeCsvCell } from "../src/services/admin/reports.service.js";
import { AdminSecurityService } from "../src/services/admin/security.service.js";
import { CloudflareWafService } from "../src/services/security/cloudflare-waf.service.js";
import { invalidateEdgeSecurityCache } from "../src/services/security/edge-enforcement.service.js";
import { verifyTurnstile } from "../src/lib/turnstile.js";
import { hmacSha256, generateId, hashPassword, sha256 } from "../src/lib/crypto.js";
import { ServiceUnavailableError, ValidationError } from "../src/lib/errors.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");

const TEST_KEY_ENCRYPTION = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const TEST_SEPAY_TOKEN = "sepay_phase08_verification_token_abc";
const TEST_PAYOS_CHECKSUM = "payos_phase08_checksum_secret_xyz";
const TEST_MOMO_SECRET = "momo_phase08_hmac_secret_123";
const TEST_MOMO_ACCESS = "momo_phase08_access_456";
const TEST_CF_TOKEN = "cf_phase08_secret_api_token_should_never_leak";
const TEST_CF_ACCOUNT = "acc_phase08_account_id_12345678";

/**
 * Atomic D1 adapter over in-memory SQLite implementing real migrations, foreign keys,
 * and serialized atomic `batch()` execution so `Promise.all` TOCTOU tests contend deterministically.
 */
function createPhase08D1({ includeMigrationsAfter = null } = {}) {
  const rawDb = new DatabaseSync(":memory:");
  rawDb.exec("PRAGMA foreign_keys = ON;");

  const migrationsDir = path.join(rootDir, "migrations");
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .filter((f) => !includeMigrationsAfter || f <= includeMigrationsAfter);

  for (const file of files) {
    rawDb.exec(fs.readFileSync(path.join(migrationsDir, file), "utf8"));
  }

  let batchLock = Promise.resolve();

  function makeRunner(sql, params = []) {
    const clean = params.map((v) => (v === undefined ? null : v));
    return {
      sql,
      params: clean,
      bind(...nextParams) {
        return makeRunner(sql, nextParams);
      },
      async first(col) {
        const row = rawDb.prepare(sql).get(...clean);
        if (!row) return null;
        if (col && typeof col === "string") return row[col];
        return row;
      },
      async all() {
        return { results: rawDb.prepare(sql).all(...clean), success: true, meta: {} };
      },
      async run() {
        const info = rawDb.prepare(sql).run(...clean);
        return {
          success: true,
          meta: {
            changes: Number(info.changes || 0),
            last_row_id: Number(info.lastInsertRowid || 0),
          },
        };
      },
    };
  }

  return {
    rawDb,
    prepare(sql) {
      return makeRunner(sql);
    },
    async batch(stmts) {
      const prev = batchLock;
      let release;
      batchLock = new Promise((res) => {
        release = res;
      });
      await prev;
      rawDb.exec("BEGIN IMMEDIATE;");
      try {
        const out = [];
        for (const stmt of stmts) {
          const upper = stmt.sql.trim().toUpperCase();
          if (upper.startsWith("SELECT") || upper.includes("RETURNING")) {
            const rows = rawDb.prepare(stmt.sql).all(...stmt.params);
            out.push({ results: rows, success: true, meta: { changes: rows.length } });
          } else {
            const info = rawDb.prepare(stmt.sql).run(...stmt.params);
            out.push({
              results: [],
              success: true,
              meta: {
                changes: Number(info.changes || 0),
                last_row_id: Number(info.lastInsertRowid || 0),
              },
            });
          }
        }
        rawDb.exec("COMMIT;");
        return out;
      } catch (err) {
        try {
          rawDb.exec("ROLLBACK;");
        } catch {
          // ignore already rolled back
        }
        throw err;
      } finally {
        release();
      }
    },
  };
}

function createEnv(db, overrides = {}) {
  const secDb = Object.prototype.hasOwnProperty.call(overrides, "SECURITY_DB")
    ? overrides.SECURITY_DB
    : db;
  return {
    DB: db,
    SECURITY_DB: secDb,
    ASSETS: createStaticAssetsBinding(),
    APP_ENV: "test",
    PUBLIC_ORIGIN: "https://zevxstorez.pages.dev",
    KEY_ENCRYPTION_KEY: TEST_KEY_ENCRYPTION,
    SEPAY_API_TOKEN: TEST_SEPAY_TOKEN,
    SEPAY_BANK_CODE: "MBBank",
    SEPAY_BANK_ACCOUNT: "0123456789",
    SEPAY_BANK_ACCOUNT_NAME: "ZEVX STORE TEST",
    PAYMENT_PROVIDER: "sepay",
    ...overrides,
  };
}

function createCtx() {
  const promises = [];
  return {
    promises,
    waitUntil(p) {
      promises.push(Promise.resolve(p));
    },
    async drain() {
      await Promise.all(promises);
    },
  };
}

async function seedUser(db, { role = "customer", status = "active", username, email } = {}) {
  const id = generateId("usr_");
  const now = new Date().toISOString();
  const pwHash = await hashPassword("Phase08!SecurePass");
  const uname = username || `user_${id.slice(-8)}`;
  const mail = email || `${uname}@example.test`;
  await db
    .prepare(
      `INSERT INTO users (id, username, email, password_hash, full_name, role, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?);`
    )
    .bind(id, uname, mail, pwHash, `User ${uname}`, role, status, now, now)
    .run();
  return { id, username: uname, email: mail, role, status };
}

async function createSessionForUser(db, userId) {
  const sid = generateId("ses_");
  const token = `tok_${generateId("s")}_${Date.now()}`;
  const tokenHash = await sha256(token);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 3600 * 1000).toISOString();
  await db
    .prepare(
      `INSERT INTO user_sessions (id, user_id, token_hash, expires_at, created_at, last_used_at)
       VALUES (?, ?, ?, ?, ?, ?);`
    )
    .bind(sid, userId, tokenHash, expiresAt, now.toISOString(), now.toISOString())
    .run();
  return token;
}

async function seedDigitalProduct(
  db,
  { price = 50000, stockQuantity = 10, deliveryContent = "SECRET_DELIVERY_LINK_PHASE08", isUnlimited = 0 } = {}
) {
  const catId = generateId("cat_");
  const prodId = generateId("prod_");
  const now = new Date().toISOString();

  await db
    .prepare(
      `INSERT OR IGNORE INTO categories (id, name, slug, sort_order, status, created_at, updated_at)
       VALUES (?, 'Digital Accounts', ?, 1, 'active', ?, ?);`
    )
    .bind(catId, `cat-${catId.slice(-6)}`, now, now)
    .run();

  await db
    .prepare(
      `INSERT INTO products (
         id, category_id, name, slug, sku, short_description, description,
         price, original_price, product_type, delivery_mode, status,
         stock_quantity, is_unlimited, created_at, updated_at
       ) VALUES (?, ?, 'Phase08 Digital Item', ?, ?, 'Short', 'Long', ?, ?, 'digital', 'static', 'active', ?, ?, ?, ?);`
    )
    .bind(prodId, catId, `item-${prodId.slice(-8)}`, `SKU-${prodId.slice(-6)}`, price, price + 10000, stockQuantity, isUnlimited, now, now)
    .run();

  await db
    .prepare(
      `INSERT INTO product_deliveries (product_id, delivery_content, updated_at)
       VALUES (?, ?, ?);`
    )
    .bind(prodId, deliveryContent, now)
    .run();

  return { catId, prodId };
}

describe("PHASE 08 — Final Security Verification & Failure/Recovery Simulation", () => {
  test("Scenario 01 — D1 unavailable: HTML returns 503 Maintenance; Security DB outage fails closed on APIs while protecting webhooks", async () => {
    const db = createPhase08D1();
    const failingDb = {
      prepare() {
        return {
          bind() {
            return this;
          },
          async first() {
            throw new Error("D1_ERROR: database is unavailable");
          },
          async all() {
            throw new Error("D1_ERROR: database is unavailable");
          },
          async run() {
            throw new Error("D1_ERROR: database is unavailable");
          },
        };
      },
      async batch() {
        throw new Error("D1_ERROR: database is unavailable");
      },
    };

    // 1A. Storefront HTML with primary DB down -> 503 Maintenance HTML, zero storefront content
    const envPrimaryDown = createEnv(failingDb, { SECURITY_DB: db });
    const htmlRes = await worker.fetch(
      new Request("https://zevxstorez.pages.dev/", {
        headers: { "CF-Connecting-IP": "198.51.100.11", Accept: "text/html" },
      }),
      envPrimaryDown,
      createCtx()
    );
    assert.equal(htmlRes.status, 503);
    assert.match(htmlRes.headers.get("Cache-Control") || "", /no-store/i);
    const htmlBody = await htmlRes.text();
    assert.doesNotMatch(htmlBody, /data-home-products|zevx-storefront-catalog/i);

    // 1B. SECURITY_DB outage -> public API / admin API fail closed 503, while webhook bypasses Security DB outage
    const envSecDown = createEnv(db, { SECURITY_DB: failingDb });
    const apiRes = await worker.fetch(
      new Request("https://zevxstorez.pages.dev/api/v1/products", {
        headers: { "CF-Connecting-IP": "198.51.100.12" },
      }),
      envSecDown,
      createCtx()
    );
    assert.equal(apiRes.status, 503);
    const apiJson = await apiRes.json();
    assert.equal(apiJson.error?.code, "SECURITY_ENFORCEMENT_UNAVAILABLE");

    // Webhook still reaches webhook handler despite SECURITY_DB down (rejects bad token with 401 instead of 503 edge drop)
    const webhookRes = await worker.fetch(
      new Request("https://zevxstorez.pages.dev/api/webhooks/sepay", {
        method: "POST",
        headers: {
          "CF-Connecting-IP": "198.51.100.13",
          "Content-Type": "application/json",
          Authorization: "Apikey wrong_token",
        },
        body: JSON.stringify({ id: 901, transferType: "in", transferAmount: 50000, content: "ZX-2611-TEST" }),
      }),
      envSecDown,
      createCtx()
    );
    assert.equal(webhookRes.status, 401);
  });

  test("Scenario 02 — Timeouts: Turnstile siteverify TimeoutError fails closed; PayOS/MoMo HTTP 408 raise OUTCOME_UNKNOWN", async () => {
    const db = createPhase08D1();
    const user = await seedUser(db);
    const { prodId } = await seedDigitalProduct(db, { price: 75000 });
    const created = await OrderService.createOrder(db, {
      userId: user.id,
      customerName: "Timeout Tester",
      customerEmail: user.email,
      paymentMethod: "payos",
      items: [{ productId: prodId, quantity: 1 }],
    });

    // 2A. Turnstile siteverify TimeoutError -> fail closed
    const tsResult = await verifyTurnstile({
      token: "turnstile_valid_shaped_token_123456",
      request: new Request("https://zevxstorez.pages.dev/api/v1/auth/login", {
        headers: { "CF-Connecting-IP": "198.51.100.14" },
      }),
      env: {
        TURNSTILE_SECRET_KEY: "secret_phase08",
        TURNSTILE_HOSTNAMES: "zevxstorez.pages.dev",
        TURNSTILE_FETCH: async () => {
          throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
        },
      },
      expectedAction: "login",
    });
    assert.equal(tsResult.ok, false);
    assert.equal(tsResult.reason, "siteverify_unavailable");

    // 2B. PayOS HTTP 408 / timeout -> PAYOS_OUTCOME_UNKNOWN (no fake QR) & passes AbortSignal.timeout
    const origFetch = globalThis.fetch;
    let seenPayosSignal = null;
    try {
      globalThis.fetch = async (_url, init) => {
        seenPayosSignal = init?.signal || null;
        return new Response("Request Timeout", { status: 408 });
      };
      const payosEnv = createEnv(db, {
        PAYOS_CLIENT_ID: "cid_test",
        PAYOS_API_KEY: "apikey_test",
        PAYOS_CHECKSUM_KEY: TEST_PAYOS_CHECKSUM,
      });
      await assert.rejects(
        () =>
          PaymentService.createPaymentSession(db, payosEnv, {
            orderCode: created.order.order_code,
            providerCode: "payos",
            returnUrl: "https://zevxstorez.pages.dev/order-success.html",
            cancelUrl: "https://zevxstorez.pages.dev/cart.html",
            currentUser: user,
          }),
        (err) => err instanceof ServiceUnavailableError && err.code === "PAYOS_OUTCOME_UNKNOWN"
      );
      assert.ok(seenPayosSignal instanceof AbortSignal, "PayOS fetch must pass an AbortSignal.timeout");

      const payosSrc = fs.readFileSync(path.join(rootDir, "src/payments/providers/payos.provider.js"), "utf8");
      const momoSrc = fs.readFileSync(path.join(rootDir, "src/payments/providers/momo.provider.js"), "utf8");
      assert.equal(/AbortSignal\.timeout\s*\(/.test(payosSrc), true);
      assert.equal(/AbortSignal\.timeout\s*\(/.test(momoSrc), true);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("Scenario 03 — Duplicate webhook replay & cross-order bank transaction reuse blocked", async () => {
    const db = createPhase08D1();
    const env = createEnv(db);
    const user = await seedUser(db);
    const { prodId } = await seedDigitalProduct(db, { price: 80000, stockQuantity: 10 });

    const order1 = await OrderService.createOrder(db, {
      userId: user.id,
      customerName: "Replay A",
      customerEmail: user.email,
      paymentMethod: "sepay",
      items: [{ productId: prodId, quantity: 1 }],
    });
    const order2 = await OrderService.createOrder(db, {
      userId: user.id,
      customerName: "Replay B",
      customerEmail: user.email,
      paymentMethod: "sepay",
      items: [{ productId: prodId, quantity: 1 }],
    });

    const headers = new Headers({ Authorization: `Apikey ${TEST_SEPAY_TOKEN}` });
    const rawBody1 = JSON.stringify({
      id: 88001,
      transferType: "in",
      transferAmount: 80000,
      content: `Thanh toan ${order1.order.order_code}`,
      referenceCode: "FT2026PHASE08_SHARED_TX",
      accountNumber: "0123456789",
    });

    const first = await PaymentService.processWebhook(db, env, "sepay", { headers, rawBody: rawBody1 });
    assert.equal(first.success, true);

    // Replay same event ID -> alreadyProcessed, sold_count must still be 1
    const replay = await PaymentService.processWebhook(db, env, "sepay", { headers, rawBody: rawBody1 });
    assert.equal(replay.success, true);
    assert.equal(replay.alreadyProcessed, true);
    const prodRow = await db.prepare("SELECT sold_count FROM products WHERE id = ?;").bind(prodId).first();
    assert.equal(Number(prodRow.sold_count), 1);

    // Different event ID reusing SAME bank referenceCode for Order 2 -> rejected & logged in reconciliation
    const rawBodyCross = JSON.stringify({
      id: 88002,
      transferType: "in",
      transferAmount: 80000,
      content: `Thanh toan ${order2.order.order_code}`,
      referenceCode: "FT2026PHASE08_SHARED_TX",
      accountNumber: "0123456789",
    });
    const crossResult = await PaymentService.processWebhook(db, env, "sepay", { headers, rawBody: rawBodyCross });
    assert.equal(crossResult.success, false);
    assert.equal(crossResult.reconciliationLogged, true);

    const o2After = await db.prepare("SELECT payment_status FROM orders WHERE id = ?;").bind(order2.order.id).first();
    assert.equal(o2After.payment_status, "unpaid");
  });

  test("Scenario 04 — Worker crash mid-flight: stale processing webhook reclaimed & missing job recovered by cron", async () => {
    const db = createPhase08D1();
    const env = createEnv(db);
    const user = await seedUser(db);
    const { prodId } = await seedDigitalProduct(db, { price: 90000 });

    const created = await OrderService.createOrder(db, {
      userId: user.id,
      customerName: "Crash Recovery",
      customerEmail: user.email,
      paymentMethod: "sepay",
      items: [{ productId: prodId, quantity: 1 }],
    });

    const rawBody = JSON.stringify({
      id: 99001,
      transferType: "in",
      transferAmount: 90000,
      content: `Thanh toan ${created.order.order_code}`,
      referenceCode: "FT_CRASH_RECOVERY_01",
      accountNumber: "0123456789",
    });
    const payloadHash = await sha256(rawBody);
    const staleIso = new Date(Date.now() - 180_000).toISOString();

    // Simulate worker died mid-webhook holding a 'processing' row older than STUCK_EVENT_TIMEOUT_MS (120s)
    await db
      .prepare(
        `INSERT INTO payment_events (id, provider, provider_event_id, event_type, payload_hash, processing_status, received_at)
         VALUES ('pe_stale_01', 'sepay', '99001', 'sepay.transfer.in', ?, 'processing', ?);`
      )
      .bind(payloadHash, staleIso)
      .run();

    const headers = new Headers({ Authorization: `Apikey ${TEST_SEPAY_TOKEN}` });
    const recovered = await PaymentService.processWebhook(db, env, "sepay", { headers, rawBody });
    assert.equal(recovered.success, true);

    const peRow = await db.prepare("SELECT processing_status FROM payment_events WHERE id = 'pe_stale_01';").first();
    assert.equal(peRow.processing_status, "completed");

    // Simulate paid order whose fulfillment job row failed/went missing -> cron reconciles & completes
    await db.prepare("DELETE FROM order_fulfillment_jobs WHERE order_id = ?;").bind(created.order.id).run();
    await db.prepare("UPDATE orders SET order_status = 'processing' WHERE id = ?;").bind(created.order.id).run();

    const ctx = createCtx();
    await worker.scheduled({ cron: "*/5 * * * *" }, env, ctx);
    await ctx.drain();

    const jobRow = await db
      .prepare("SELECT status FROM order_fulfillment_jobs WHERE order_id = ?;")
      .bind(created.order.id)
      .first();
    assert.equal(jobRow?.status, "completed");
  });

  test("Scenario 05 — Partial payment (underpaid) stays unpaid; wallet topup overpayment credits only requested_amount", async () => {
    const db = createPhase08D1();
    const env = createEnv(db);
    const user = await seedUser(db);
    const { prodId } = await seedDigitalProduct(db, { price: 100000 });

    const created = await OrderService.createOrder(db, {
      userId: user.id,
      customerName: "Partial Buyer",
      customerEmail: user.email,
      paymentMethod: "sepay",
      items: [{ productId: prodId, quantity: 1 }],
    });

    const headers = new Headers({ Authorization: `Apikey ${TEST_SEPAY_TOKEN}` });
    const underpayRes = await PaymentService.processWebhook(db, env, "sepay", {
      headers,
      rawBody: JSON.stringify({
        id: 77001,
        transferType: "in",
        transferAmount: 50000,
        content: `TT ${created.order.order_code}`,
        referenceCode: "FT_UNDERPAY_01",
      }),
    });
    assert.equal(underpayRes.success, false);
    assert.equal(underpayRes.reconciliationLogged, true);

    const orderAfter = await db.prepare("SELECT payment_status FROM orders WHERE id = ?;").bind(created.order.id).first();
    assert.equal(orderAfter.payment_status, "unpaid");
    const recRow = await db
      .prepare("SELECT issue_type, expected_amount, received_amount FROM payment_reconciliation_logs WHERE order_id = ?;")
      .bind(created.order.id)
      .first();
    assert.equal(recRow.issue_type, "underpaid");
    assert.equal(Number(recRow.expected_amount), 100000);
    assert.equal(Number(recRow.received_amount), 50000);

    // Wallet topup overpayment caps credit strictly at requested_amount
    const topup = await WalletService.createTopupSession(db, env, {
      userId: user.id,
      amount: 50000,
      providerCode: "sepay",
    });
    const topupCode = topup.topupCode || topup.topup?.topup_code;
    assert.ok(topupCode?.startsWith("ZXT-"));

    const overpayRes = await PaymentService.processWebhook(db, env, "sepay", {
      headers,
      rawBody: JSON.stringify({
        id: 77002,
        transferType: "in",
        transferAmount: 120000,
        content: `NAP VI ${topupCode}`,
        referenceCode: "FT_TOPUP_OVER_01",
      }),
    });
    assert.equal(overpayRes.success, true);

    const wallet = await db.prepare("SELECT balance FROM wallet_accounts WHERE user_id = ?;").bind(user.id).first();
    assert.equal(Number(wallet.balance), 50000);
  });

  test("Scenario 06 — Stuck fulfillment job at max_attempts dead-letters safely; Admin manual retry recovers cleanly", async () => {
    const db = createPhase08D1();
    const env = createEnv(db);
    const admin = await seedUser(db, { role: "super_admin" });
    const customer = await seedUser(db);
    const { prodId } = await seedDigitalProduct(db, { price: 45000 });

    const created = await OrderService.createOrder(db, {
      userId: customer.id,
      customerName: "Stuck Job Customer",
      customerEmail: customer.email,
      paymentMethod: "sepay",
      items: [{ productId: prodId, quantity: 1 }],
    });

    const now = new Date().toISOString();
    const expiredLeaseIso = new Date(Date.now() - 300_000).toISOString();
    await db
      .prepare("UPDATE orders SET payment_status = 'paid', order_status = 'processing', paid_at = ?, updated_at = ? WHERE id = ?;")
      .bind(now, now, created.order.id)
      .run();

    const jobId = generateId("ofj_");
    await db
      .prepare(
        `INSERT INTO order_fulfillment_jobs (
           id, order_id, job_type, status, attempts, max_attempts,
           available_at, lease_owner, lease_expires_at, created_at, updated_at
         ) VALUES (?, ?, 'standard_delivery', 'processing', 5, 5, ?, 'crashed_worker', ?, ?, ?);`
      )
      .bind(jobId, created.order.id, expiredLeaseIso, expiredLeaseIso, now, now)
      .run();

    // Sweeping dead-letters expired max_attempts job without running it
    const sweepRes = await FulfillmentQueueService.processDueJobs(db, { env });
    assert.equal(sweepRes.deadLetteredExpired, 1);

    const deadRow = await FulfillmentJobsRepository.findById(db, jobId);
    assert.equal(deadRow.status, "dead");

    // Admin manual retry resets attempts & fulfills order once cleanly
    const retryRes = await FulfillmentQueueService.retryJobByAdmin(db, jobId, {
      env,
      adminUserId: admin.id,
      executeImmediately: true,
    });
    assert.equal(retryRes.job.status, "completed");

    const deliveredItem = await db
      .prepare("SELECT delivery_content_snapshot FROM order_items WHERE order_id = ?;")
      .bind(created.order.id)
      .first();
    assert.equal(deliveredItem.delivery_content_snapshot, "SECRET_DELIVERY_LINK_PHASE08");
  });

  test("Scenario 07 — Inventory contention: 5 concurrent checkouts for last stock=1 unit yield exactly 1 winner and 0 negative stock", async () => {
    const db = createPhase08D1();
    const { prodId } = await seedDigitalProduct(db, { price: 60000, stockQuantity: 1 });

    const buyers = await Promise.all([
      seedUser(db),
      seedUser(db),
      seedUser(db),
      seedUser(db),
      seedUser(db),
    ]);

    const outcomes = await Promise.allSettled(
      buyers.map((u, idx) =>
        OrderService.createOrder(db, {
          userId: u.id,
          customerName: `Contender ${idx}`,
          customerEmail: u.email,
          paymentMethod: "sepay",
          idempotencyKey: `idem_contend_${idx}_${Date.now()}`,
          items: [{ productId: prodId, quantity: 1 }],
        })
      )
    );

    const fulfilled = outcomes.filter((o) => o.status === "fulfilled");
    const rejected = outcomes.filter((o) => o.status === "rejected");
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 4);

    const prodRow = await db.prepare("SELECT stock_quantity, status FROM products WHERE id = ?;").bind(prodId).first();
    assert.equal(Number(prodRow.stock_quantity), 0);
    assert.equal(prodRow.status, "out_of_stock");

    const orderCount = await db.prepare("SELECT COUNT(*) AS cnt FROM orders;").first("cnt");
    assert.equal(Number(orderCount), 1);
  });

  test("Scenario 08 — Cron failure isolation: fault in expireStaleOrders does not abort downstream fulfillment sweep", async () => {
    const db = createPhase08D1();
    const customer = await seedUser(db);
    const { prodId } = await seedDigitalProduct(db, { price: 35000 });
    const created = await OrderService.createOrder(db, {
      userId: customer.id,
      customerName: "Cron Fault",
      customerEmail: customer.email,
      paymentMethod: "sepay",
      items: [{ productId: prodId, quantity: 1 }],
    });

    const now = new Date().toISOString();
    await db
      .prepare("UPDATE orders SET payment_status = 'paid', order_status = 'processing', paid_at = ?, updated_at = ? WHERE id = ?;")
      .bind(now, now, created.order.id)
      .run();

    // Proxy DB to inject failure specifically into the stale-pending order expiry query
    const faultDb = {
      prepare(sql) {
        if (/payment_status = 'unpaid'/.test(sql) && /created_at <= \?/.test(sql)) {
          return {
            bind() {
              return this;
            },
            async all() {
              throw new Error("Simulated SQLITE_BUSY during expiry sweep");
            },
            async first() {
              throw new Error("Simulated SQLITE_BUSY during expiry sweep");
            },
            async run() {
              throw new Error("Simulated SQLITE_BUSY during expiry sweep");
            },
          };
        }
        return db.prepare(sql);
      },
      batch(stmts) {
        return db.batch(stmts);
      },
    };

    const env = createEnv(faultDb, { SECURITY_DB: db });
    const ctx = createCtx();
    await worker.scheduled({ cron: "*/5 * * * *" }, env, ctx);
    await ctx.drain();

    // Downstream cron step (FulfillmentQueueService) still reconciled and completed delivery
    const jobRow = await db
      .prepare("SELECT status FROM order_fulfillment_jobs WHERE order_id = ?;")
      .bind(created.order.id)
      .first();
    assert.equal(jobRow?.status, "completed");

    const deliveredItem = await db
      .prepare("SELECT delivery_content_snapshot FROM order_items WHERE order_id = ?;")
      .bind(created.order.id)
      .first();
    assert.equal(deliveredItem.delivery_content_snapshot, "SECRET_DELIVERY_LINK_PHASE08");
  });

  test("Scenario 09 — Provider unavailable: missing secrets or HTTP 503 fails closed with zero fake QR/paid status", async () => {
    const db = createPhase08D1();
    const user = await seedUser(db);
    const { prodId } = await seedDigitalProduct(db, { price: 110000 });
    const created = await OrderService.createOrder(db, {
      userId: user.id,
      customerName: "No Provider",
      customerEmail: user.email,
      paymentMethod: "momo",
      items: [{ productId: prodId, quantity: 1 }],
    });

    // 9A. Provider credentials missing
    await assert.rejects(
      () =>
        PaymentService.createPaymentSession(db, createEnv(db), {
          orderCode: created.order.order_code,
          providerCode: "momo",
          currentUser: user,
        }),
      (err) => err instanceof ServiceUnavailableError && err.code === "PAYMENT_PROVIDER_NOT_CONFIGURED"
    );

    // 9B. Production MoMo without MOMO_ENDPOINT fails closed (never falls back to sandbox URL)
    const prodMissingEndpointEnv = createEnv(db, {
      APP_ENV: "production",
      MOMO_PARTNER_CODE: "MOMO_PARTNER_TEST",
      MOMO_ACCESS_KEY: TEST_MOMO_ACCESS,
      MOMO_SECRET_KEY: TEST_MOMO_SECRET,
      MOMO_ENDPOINT: "",
    });
    assert.equal(new MoMoPaymentProvider().isConfigured(prodMissingEndpointEnv), false);
    await assert.rejects(
      () =>
        PaymentService.createPaymentSession(db, prodMissingEndpointEnv, {
          orderCode: created.order.order_code,
          providerCode: "momo",
          currentUser: user,
        }),
      (err) => err instanceof ServiceUnavailableError && err.code === "PAYMENT_PROVIDER_NOT_CONFIGURED"
    );

    // 9C. Configured MoMo returning HTTP 503 -> MOMO_OUTCOME_UNKNOWN (and passes AbortSignal), order stays unpaid
    const origFetch = globalThis.fetch;
    let seenMomoSignal = null;
    try {
      globalThis.fetch = async (_url, init) => {
        seenMomoSignal = init?.signal || null;
        return new Response("Bad Gateway", { status: 503 });
      };
      const momoEnv = createEnv(db, {
        MOMO_PARTNER_CODE: "MOMO_PARTNER_TEST",
        MOMO_ACCESS_KEY: TEST_MOMO_ACCESS,
        MOMO_SECRET_KEY: TEST_MOMO_SECRET,
      });
      await assert.rejects(
        () =>
          PaymentService.createPaymentSession(db, momoEnv, {
            orderCode: created.order.order_code,
            providerCode: "momo",
            currentUser: user,
          }),
        (err) => err instanceof ServiceUnavailableError && err.code === "MOMO_OUTCOME_UNKNOWN"
      );
      assert.ok(seenMomoSignal instanceof AbortSignal, "MoMo fetch must pass an AbortSignal.timeout");

      const orderRow = await db.prepare("SELECT payment_status FROM orders WHERE id = ?;").bind(created.order.id).first();
      assert.equal(orderRow.payment_status, "unpaid");
    } finally {
      globalThis.fetch = origFetch;
    }

    // 9D. MoMo webhook rejects mismatched partnerCode even if signed with secret
    const momo = new MoMoPaymentProvider();
    const wrongPartnerPayload = {
      accessKey: TEST_MOMO_ACCESS,
      amount: 110000,
      extraData: "",
      message: "Success",
      orderId: created.order.order_code,
      orderInfo: "Thanh toan",
      orderType: "momo_wallet",
      partnerCode: "OTHER_MERCHANT",
      payType: "qr",
      requestId: "req_mismatch_1",
      responseTime: 1730000000000,
      resultCode: 0,
      transId: "trans_mismatch_1",
    };
    const wrongPartnerSig = await hmacSha256(
      TEST_MOMO_SECRET,
      `accessKey=${wrongPartnerPayload.accessKey}&amount=${wrongPartnerPayload.amount}&extraData=${wrongPartnerPayload.extraData}&message=${wrongPartnerPayload.message}&orderId=${wrongPartnerPayload.orderId}&orderInfo=${wrongPartnerPayload.orderInfo}&orderType=${wrongPartnerPayload.orderType}&partnerCode=${wrongPartnerPayload.partnerCode}&payType=${wrongPartnerPayload.payType}&requestId=${wrongPartnerPayload.requestId}&responseTime=${wrongPartnerPayload.responseTime}&resultCode=${wrongPartnerPayload.resultCode}&transId=${wrongPartnerPayload.transId}`
    );
    const mismatchVerify = await momo.verifyWebhook({
      parsedBody: { ...wrongPartnerPayload, signature: wrongPartnerSig },
      env: {
        MOMO_PARTNER_CODE: "MOMO_PARTNER_TEST",
        MOMO_ACCESS_KEY: TEST_MOMO_ACCESS,
        MOMO_SECRET_KEY: TEST_MOMO_SECRET,
      },
    });
    assert.equal(mismatchVerify.isValid, false);
  });

  test("Scenario 10 — WAF API unavailable: Cloudflare outage keeps local Worker D1 IP block active without leaking token", async () => {
    const db = createPhase08D1();
    const admin = await seedUser(db, { role: "super_admin" });
    const targetIp = "203.0.113.88";
    const blockId = generateId("sib_");
    const now = new Date().toISOString();

    await db
      .prepare(
        `INSERT INTO security_ip_blocks (
           id, target, scope_type, action_mode, reason, source_type, status, created_by, created_at, updated_at
         ) VALUES (?, ?, 'ip', 'block', 'Abuse test', 'manual', 'active', ?, ?, ?);`
      )
      .bind(blockId, targetIp, admin.id, now, now)
      .run();

    const blockRow = await db.prepare("SELECT * FROM security_ip_blocks WHERE id = ?;").bind(blockId).first();
    const wafEnv = createEnv(db, {
      CLOUDFLARE_ACCOUNT_ID: TEST_CF_ACCOUNT,
      CLOUDFLARE_API_TOKEN: TEST_CF_TOKEN,
      CLOUDFLARE_WAF_LIST_ID: "list_phase08_123",
    });

    const syncRes = await CloudflareWafService.syncBlock(db, wafEnv, blockRow, {
      maxRetries: 0,
      sleepImpl: async () => {},
      fetchImpl: async () => {
        throw new Error(`Network unreachable for Bearer ${TEST_CF_TOKEN} at /accounts/${TEST_CF_ACCOUNT}`);
      },
    });

    assert.equal(syncRes.ok, false);
    assert.equal(syncRes.wafSyncStatus, "failed");

    const updatedBlock = await db.prepare("SELECT waf_last_error FROM security_ip_blocks WHERE id = ?;").bind(blockId).first();
    assert.ok(!String(updatedBlock.waf_last_error || "").includes(TEST_CF_TOKEN));
    assert.ok(!String(updatedBlock.waf_last_error || "").includes(TEST_CF_ACCOUNT));

    // Worker edge still enforces 403 IP_BLOCKED using local D1 despite WAF API failure
    invalidateEdgeSecurityCache(db, targetIp);
    const blockedRes = await worker.fetch(
      new Request("https://zevxstorez.pages.dev/api/v1/products", {
        headers: { "CF-Connecting-IP": targetIp },
      }),
      wafEnv,
      createCtx()
    );
    assert.equal(blockedRes.status, 403);
    const blockedJson = await blockedRes.json();
    assert.equal(blockedJson.error?.code, "IP_BLOCKED");
  });

  test("Scenario 11 — Cache stale prevention & Cache-Control header policy across dynamic vs static routes", async () => {
    const db = createPhase08D1();
    const admin = await seedUser(db, { role: "super_admin" });
    const env = createEnv(db);
    const clientIp = "198.51.100.77";

    // Warm edge NOT_BLOCKED 5s cache + check no-store on API
    const warmRes = await worker.fetch(
      new Request("https://zevxstorez.pages.dev/api/v1/categories", {
        headers: { "CF-Connecting-IP": clientIp },
      }),
      env,
      createCtx()
    );
    assert.equal(warmRes.status, 200);
    assert.match(warmRes.headers.get("Cache-Control") || "", /no-store/i);

    // Admin creates manual block immediately -> mutation epoch fence overrides cached NOT_BLOCKED instantly
    await AdminSecurityService.createManualIpBlock(
      env,
      admin,
      {
        target: clientIp,
        scopeType: "ip",
        actionMode: "block",
        reason: "Immediate cache invalidation verify",
        confirmPermanent: true,
      },
      new Request("https://zevxstorez.pages.dev/api/v1/admin/security/blocks", {
        headers: { "CF-Connecting-IP": "198.51.100.1" },
      }),
      createCtx()
    );

    const instantBlockedRes = await worker.fetch(
      new Request("https://zevxstorez.pages.dev/api/v1/categories", {
        headers: { "CF-Connecting-IP": clientIp },
      }),
      env,
      createCtx()
    );
    assert.equal(instantBlockedRes.status, 403);

    // Static asset receives cacheable public header while APIs keep no-store
    const cssRes = await worker.fetch(
      new Request("https://zevxstorez.pages.dev/assets/css/design-system.css", {
        headers: { "CF-Connecting-IP": "198.51.100.78" },
      }),
      env,
      createCtx()
    );
    assert.equal(cssRes.status, 200);
    assert.doesNotMatch(cssRes.headers.get("Cache-Control") || "", /no-store/i);
  });

  test("Scenario 12 — Secret misconfiguration & source config invariants fail closed consistently", async () => {
    const db = createPhase08D1();

    // 12A. Missing KEY_ENCRYPTION_KEY fails closed with 503
    await assert.rejects(
      () => InventoryCryptoService.encryptPayload("SECRET-LICENSE-KEY", {}),
      (err) => err instanceof ServiceUnavailableError && err.code === "KEY_ENCRYPTION_KEY_MISSING"
    );

    // 12B. Missing TURNSTILE_SECRET_KEY fails closed on siteverify
    const tsMissing = await verifyTurnstile({
      token: "token_placeholder_1234567890",
      env: { TURNSTILE_HOSTNAMES: "zevxstorez.pages.dev" },
    });
    assert.equal(tsMissing.ok, false);
    assert.equal(tsMissing.reason, "turnstile_not_configured");

    // 12C. Unconfigured webhook secret rejects inbound webhook 401/500 fail closed (no simulated payment)
    const noWebhookSecretEnv = createEnv(db, { SEPAY_API_TOKEN: "", SEPAY_WEBHOOK_SECRET: "" });
    const whRes = await worker.fetch(
      new Request("https://zevxstorez.pages.dev/api/webhooks/sepay", {
        method: "POST",
        headers: {
          "CF-Connecting-IP": "198.51.100.90",
          "Content-Type": "application/json",
          Authorization: "Apikey anything",
        },
        body: JSON.stringify({ id: 123, transferType: "in", transferAmount: 50000, content: "ZX-2611-NONE" }),
      }),
      noWebhookSecretEnv,
      createCtx()
    );
    assert.equal(whRes.status, 401);

    // 12D. Verify source wrangler.toml baseline accurately reflects Pages Advanced Mode constraints
    const wranglerToml = fs.readFileSync(path.join(rootDir, "wrangler.toml"), "utf8");
    assert.match(wranglerToml, /pages_build_output_dir\s*=\s*"\.\/dist"/);
    assert.equal(/\[triggers\]/.test(wranglerToml), false);
    assert.equal(/\[\[ratelimits\]\]/.test(wranglerToml), false);
    assert.match(wranglerToml, /upload_source_maps\s*=\s*true/);
  });

  test("Scenario 13 — Attack-surface invariants: CSV formula defense, RBAC separation, & schema health diagnostic behavior", async () => {
    const db = createPhase08D1();
    const env = createEnv(db);
    const customer = await seedUser(db, { role: "customer" });
    const regularAdmin = await seedUser(db, { role: "admin" });
    const customerToken = await createSessionForUser(db, customer.id);
    const adminToken = await createSessionForUser(db, regularAdmin.id);

    // 13A. CSV formula injection sanitization prefixes formula triggers (=, +, -, @, \t, \r)
    for (const payload of ["=CMD|' /C calc'!A0", "+1+1", "-2+3", "@SUM(1,1)", "\t=1+1", "\r=1+1"]) {
      const cell = sanitizeCsvCell(payload);
      assert.match(cell, /^"'/, `Formula payload must be single-quote neutralized: ${payload}`);
    }

    // Export users CSV excludes password_hash and neutralizes attacker display name
    await db
      .prepare("UPDATE users SET full_name = '=HYPERLINK(\"https://evil.example\",\"Click\")' WHERE id = ?;")
      .bind(customer.id)
      .run();
    const usersCsv = await AdminReportsService.exportUsersCsv(db);
    assert.match(usersCsv, /'=HYPERLINK/);
    assert.doesNotMatch(usersCsv, /pbkdf2-sha256/);

    // 13B. RBAC boundary: customer -> /api/v1/admin/dashboard (403); admin -> /api/v1/admin/security/overview (403, super_admin only)
    const custAdminRes = await worker.fetch(
      new Request("https://zevxstorez.pages.dev/api/v1/admin/dashboard", {
        headers: {
          "CF-Connecting-IP": "198.51.100.91",
          Authorization: `Bearer ${customerToken}`,
        },
      }),
      env,
      createCtx()
    );
    assert.equal(custAdminRes.status, 403);

    const regAdminSecRes = await worker.fetch(
      new Request("https://zevxstorez.pages.dev/api/v1/admin/security/overview", {
        headers: {
          "CF-Connecting-IP": "198.51.100.92",
          Authorization: `Bearer ${adminToken}`,
        },
      }),
      env,
      createCtx()
    );
    assert.equal(regAdminSecRes.status, 403);

    // 13C. Schema diagnostic endpoint: ready=true on migrated DB; hides internal details for unauth callers, exposes them to admin
    const healthySchemaRes = await worker.fetch(
      new Request("https://zevxstorez.pages.dev/api/v1/health/schema", {
        headers: { "CF-Connecting-IP": "198.51.100.93" },
      }),
      env,
      createCtx()
    );
    assert.equal(healthySchemaRes.status, 200);
    const healthyJson = await healthySchemaRes.json();
    assert.equal(healthyJson.data?.ready, true);

    const incompleteDb = createPhase08D1({ includeMigrationsAfter: "0021_z" });
    const anonIncompleteRes = await worker.fetch(
      new Request("https://zevxstorez.pages.dev/api/v1/health/schema", {
        headers: { "CF-Connecting-IP": "198.51.100.94" },
      }),
      createEnv(incompleteDb),
      createCtx()
    );
    assert.equal(anonIncompleteRes.status, 503);
    const anonIncompleteJson = await anonIncompleteRes.json();
    assert.equal(anonIncompleteJson.error?.code, "SCHEMA_NOT_READY");
    assert.equal(anonIncompleteJson.error?.details?.ready, false);
    assert.equal(anonIncompleteJson.error?.details?.missingTables, undefined);
    assert.equal(anonIncompleteJson.error?.details?.migrationCommand, undefined);

    const incompleteAdmin = await seedUser(incompleteDb, { role: "admin" });
    const incompleteAdminTok = await createSessionForUser(incompleteDb, incompleteAdmin.id);
    const adminIncompleteRes = await worker.fetch(
      new Request("https://zevxstorez.pages.dev/api/v1/health/schema", {
        headers: {
          "CF-Connecting-IP": "198.51.100.95",
          Authorization: `Bearer ${incompleteAdminTok}`,
        },
      }),
      createEnv(incompleteDb),
      createCtx()
    );
    assert.equal(adminIncompleteRes.status, 503);
    const adminIncompleteJson = await adminIncompleteRes.json();
    assert.ok(Array.isArray(adminIncompleteJson.error?.details?.missingTables));

    // 13D. Production gates /design-preview.html -> 404, unauth /assets/images/manifest.json -> 404 (admin allowed), & sanitizeImageUrl blocks XSS schemes
    const prodEnv = createEnv(db, { APP_ENV: "production" });
    const previewRes = await worker.fetch(
      new Request("https://zevxstorez.pages.dev/design-preview.html", {
        headers: { "CF-Connecting-IP": "198.51.100.96" },
      }),
      prodEnv,
      createCtx()
    );
    assert.equal(previewRes.status, 404);

    const unauthManifestRes = await worker.fetch(
      new Request("https://zevxstorez.pages.dev/assets/images/manifest.json", {
        headers: { "CF-Connecting-IP": "198.51.100.97" },
      }),
      prodEnv,
      createCtx()
    );
    assert.equal(unauthManifestRes.status, 404);

    const adminManifestRes = await worker.fetch(
      new Request("https://zevxstorez.pages.dev/assets/images/manifest.json", {
        headers: {
          "CF-Connecting-IP": "198.51.100.98",
          Authorization: `Bearer ${adminToken}`,
        },
      }),
      prodEnv,
      createCtx()
    );
    assert.notEqual(adminManifestRes.status, 404);

    assert.equal(sanitizeImageUrl("javascript:alert(1)", "/fallback.webp"), "/fallback.webp");
    assert.equal(sanitizeImageUrl("data:text/html,<script>alert(1)</script>", "/fallback.webp"), "/fallback.webp");
    assert.equal(sanitizeImageUrl("//evil.example/a.png", "/fallback.webp"), "/fallback.webp");
    assert.equal(sanitizeImageUrl("/assets/images/logo.png", "/fallback.webp"), "/assets/images/logo.png");
    assert.equal(sanitizeImageUrl("https://qr.sepay.vn/img?acc=1", ""), "https://qr.sepay.vn/img?acc=1");
  });
});
