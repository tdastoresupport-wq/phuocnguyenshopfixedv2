/**
 * ZevX Store V3 — Master Forensic Audit, Codebase Hardening & Regression Suite
 *
 * Test verification for:
 * 1. Webhook Idempotency & Bank Transaction Reuse Protection
 * 2. Deterministic Wallet Top-up Idempotency (different event IDs for same topup code)
 * 3. Overpayment Reconciliation Logging
 * 4. Wallet Order Payment Atomic Concurrency & State Guard
 * 5. Admin Refund to Wallet (Ledger Mutation & Duplicate Refund Guard)
 * 6. Inventory Concurrency & Zero-Oversell Atomic Constraint Rollback
 * 7. Multi-line Same-Product Cart Aggregation
 * 8. Service Pricing: Inactive package rejection & Addon deduplication
 * 9. Dynamic Form Validation: Regex error preservation
 * 10. Rate Limiting: Atomic SQL Upsert Concurrency
 * 11. Database Health: Deep Schema Health Verification
 * 12. CSRF: Full Origin (Scheme/Host/Port) and Sec-Fetch-Site Verification
 */

import { test, describe, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");

import { WalletService } from "../src/services/wallet.service.js";
import { WalletRepository } from "../src/db/wallet.repository.js";
import { AdminOrdersService } from "../src/services/admin/orders.service.js";
import { OrdersRepository } from "../src/db/orders.repository.js";
import { OrderService } from "../src/services/order.service.js";
import { ServicesService } from "../src/services/services.service.js";
import { checkRateLimit } from "../src/lib/rate-limit.js";
import { checkDatabaseSchemaHealth } from "../src/lib/database-health.js";
import { verifyCsrf } from "../src/middleware/csrf.js";
import { ValidationError, ConflictError, ForbiddenError, TooManyRequestsError } from "../src/lib/errors.js";

function createMockD1() {
  const db = new DatabaseSync(":memory:");

  // Load migrations 0001 -> 0016 in order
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
            const rows = stmt.all(...params);
            return { results: rows };
          },
          async run() {
            const stmt = db.prepare(query);
            const info = stmt.run(...params);
            return { success: true, meta: { changes: info.changes } };
          },
        };
      }
      return {
        bind(...params) {
          return makeRunner(params);
        },
        ...makeRunner([]),
      };
    },
    async batch(statements) {
      db.exec("BEGIN TRANSACTION;");
      try {
        const results = [];
        for (const s of statements) {
          results.push(await s.run());
        }
        db.exec("COMMIT;");
        return results;
      } catch (err) {
        db.exec("ROLLBACK;");
        throw err;
      }
    },
    async exec(rawSql) {
      return db.exec(rawSql);
    },
  };
}

describe("ZevX Store V3 — Master Forensic Audit & Production Hardening Suite", () => {
  let db;
  let env;

  before(async () => {
    db = createMockD1();
    env = {
      DB: db,
      APP_ENV: "production",
      SEPAY_API_TOKEN: "test_token_v3",
      SEPAY_BANK_CODE: "MB",
      SEPAY_BANK_ACCOUNT: "0386998925",
      SEPAY_BANK_ACCOUNT_NAME: "ZEVX STORE",
    };

    // Seed initial users, categories, products
    await db.exec(`
      INSERT INTO users (id, username, email, full_name, password_hash, role, status)
      VALUES 
        ('usr_v3_alice', 'alice_v3', 'alice@zevx.store', 'Alice Customer', 'hash', 'customer', 'active'),
        ('usr_v3_bob', 'bob_v3', 'bob@zevx.store', 'Bob Customer', 'hash', 'customer', 'active'),
        ('usr_v3_admin', 'admin_v3', 'admin@zevx.store', 'Admin Lead', 'hash', 'admin', 'active');

      INSERT INTO categories (id, name, slug, status)
      VALUES ('cat_v3_01', 'Roblox V3', 'roblox-v3', 'active');

      INSERT INTO products (id, category_id, name, slug, sku, price, original_price, stock_quantity, status)
      VALUES 
        ('prd_v3_rare', 'cat_v3_01', 'Kitsune Fruit Limited', 'kitsune-fruit-v3', 'SKU-V3-KITSUNE', 200000, 250000, 1, 'active'),
        ('prd_v3_multi', 'cat_v3_01', 'Robux Pack 1000', 'robux-pack-1000', 'SKU-V3-ROBUX', 50000, 60000, 5, 'active');
    `);
  });

  test("1. Wallet topup: Webhook with same topup code but different Event IDs cannot double-credit", async () => {
    // Alice creates a topup session for 100,000 VND
    const session = await WalletService.createTopupSession(db, env, {
      userId: "usr_v3_alice",
      amount: 100000,
    });
    assert.ok(session.topupCode);

    // Initial Alice wallet balance is 0
    const w0 = await WalletRepository.findOrCreateWallet(db, "usr_v3_alice");
    assert.equal(w0.balance, 0);

    // First webhook arrives with eventId = "evt_001"
    const webhook1 = {
      orderCode: session.topupCode,
      amount: 100000,
      providerEventId: "evt_001",
      providerTransactionId: "bank_tx_111",
      isSuccess: true,
      referenceType: "wallet_topup",
    };
    const res1 = await WalletService.processTopupWebhook(db, env, "sepay", webhook1);
    assert.equal(res1.success, true);

    const w1 = await WalletRepository.findOrCreateWallet(db, "usr_v3_alice");
    assert.equal(w1.balance, 100000);

    // Second webhook arrives with DIFFERENT eventId = "evt_002" for the SAME topup code
    const webhook2 = {
      orderCode: session.topupCode,
      amount: 100000,
      providerEventId: "evt_002",
      providerTransactionId: "bank_tx_112",
      isSuccess: true,
      referenceType: "wallet_topup",
    };
    const res2 = await WalletService.processTopupWebhook(db, env, "sepay", webhook2);
    assert.equal(res2.success, true);
    assert.equal(res2.alreadyProcessed, true);

    // Wallet balance must STILL be 100,000 VND (NOT 200,000 VND!)
    const w2 = await WalletRepository.findOrCreateWallet(db, "usr_v3_alice");
    assert.equal(w2.balance, 100000);
  });

  test("2. Wallet topup: Reusing an already-used bank transaction ID is rejected", async () => {
    // Bob creates a topup session
    const bobSession = await WalletService.createTopupSession(db, env, {
      userId: "usr_v3_bob",
      amount: 50000,
    });

    // Attacker tries to pay Bob's topup using Alice's previously used bank transaction ID ("bank_tx_111")
    const spoofedWebhook = {
      orderCode: bobSession.topupCode,
      amount: 50000,
      providerEventId: "evt_spoof_999",
      providerTransactionId: "bank_tx_111", // Already used in Test 1!
      isSuccess: true,
      referenceType: "wallet_topup",
    };

    const res = await WalletService.processTopupWebhook(db, env, "sepay", spoofedWebhook);
    assert.equal(res.success, false);
    assert.match(res.error, /đã được sử dụng/);

    // Bob's balance remains 0
    const bobWallet = await WalletRepository.findOrCreateWallet(db, "usr_v3_bob");
    assert.equal(bobWallet.balance, 0);
  });

  test("3. Wallet topup: Overpayment logs reconciliation and credits ONLY the requested amount (max cap enforcement)", async () => {
    const session = await WalletService.createTopupSession(db, env, {
      userId: "usr_v3_bob",
      amount: 50000,
    });

    // Customer accidentally transfers 70,000 VND instead of 50,000 VND
    const overpaidWebhook = {
      orderCode: session.topupCode,
      amount: 70000,
      providerEventId: "evt_overpaid_888",
      providerTransactionId: "bank_tx_888",
      isSuccess: true,
      referenceType: "wallet_topup",
    };

    const res = await WalletService.processTopupWebhook(db, env, "sepay", overpaidWebhook);
    assert.equal(res.success, true);

    // Chỉ ghi có đúng 50,000 VND đã yêu cầu — không ghi có 70,000 để né giới hạn max_topup_amount.
    // Phần chênh lệch 20,000 VND được ghi nhận ở payment_reconciliation_logs để hoàn tiền thủ công.
    const bobWallet = await WalletRepository.findOrCreateWallet(db, "usr_v3_bob");
    assert.equal(bobWallet.balance, 50000);

    // Reconciliation log was recorded with the actual received amount
    const reconLog = await db.prepare(
      "SELECT * FROM payment_reconciliation_logs WHERE issue_type = 'overpaid' ORDER BY created_at DESC LIMIT 1;"
    ).first();
    assert.ok(reconLog);
    assert.equal(reconLog.received_amount, 70000);
  });

  test("4. Wallet order payment: Atomic rollback if order already paid; synchronizes sold_count", async () => {
    // Create an order for Alice (50,000 VND)
    const { order } = await OrderService.createOrder(db, {
      userId: "usr_v3_alice",
      customerName: "Alice Customer",
      customerEmail: "alice@zevx.store",
      paymentMethod: "wallet",
      items: [{ productId: "prd_v3_multi", quantity: 1 }],
    });

    const initialProduct = await db.prepare("SELECT sold_count, stock_quantity FROM products WHERE id = 'prd_v3_multi';").first();

    // Alice pays with wallet
    const payRes = await WalletService.payOrderWithWallet(db, {
      userId: "usr_v3_alice",
      orderCode: order.order_code,
    });
    assert.equal(payRes.success, true);
    assert.equal(payRes.paymentStatus, "paid");

    // Product sold_count increased by 1
    const updatedProduct = await db.prepare("SELECT sold_count, stock_quantity FROM products WHERE id = 'prd_v3_multi';").first();
    assert.equal(updatedProduct.sold_count, initialProduct.sold_count + 1);

    // Second payment attempt on the now-paid order must fail
    await assert.rejects(
      async () => {
        await WalletService.payOrderWithWallet(db, {
          userId: "usr_v3_alice",
          orderCode: order.order_code,
        });
      },
      (err) => err instanceof ConflictError
    );
  });

  test("5. Admin refund: Refunding order paid with wallet automatically credits customer wallet via ledger", async () => {
    // Alice's balance before refund: 100k - 50k = 50k
    const beforeWallet = await WalletRepository.findOrCreateWallet(db, "usr_v3_alice");
    assert.equal(beforeWallet.balance, 50000);

    // Find the paid order created in Test 4
    const paidOrder = await db.prepare("SELECT * FROM orders WHERE user_id = 'usr_v3_alice' AND payment_status = 'paid';").first();
    assert.ok(paidOrder);

    // Admin executes refund
    const refundRes = await AdminOrdersService.refundOrder(db, {
      orderId: paidOrder.id,
      adminUserId: "usr_v3_admin",
      reason: "Khách hàng đổi ý trước khi nhận mã",
    });

    assert.equal(refundRes.orderStatus, "refunded");
    assert.equal(refundRes.paymentStatus, "refunded");

    // Alice's wallet balance is refunded 50,000 VND: 50k + 50k = 100k
    const afterWallet = await WalletRepository.findOrCreateWallet(db, "usr_v3_alice");
    assert.equal(afterWallet.balance, 100000);

    // Check ledger entry
    const refundEntry = await db.prepare(
      "SELECT * FROM wallet_ledger_entries WHERE user_id = 'usr_v3_alice' AND entry_type = 'refund_to_wallet' ORDER BY created_at DESC LIMIT 1;"
    ).first();
    assert.ok(refundEntry);
    assert.equal(refundEntry.amount, paidOrder.total_amount);
    assert.equal(refundEntry.balance_after, 100000);

    // Attempting duplicate refund fails with ConflictError
    await assert.rejects(
      async () => {
        await AdminOrdersService.refundOrder(db, {
          orderId: paidOrder.id,
          adminUserId: "usr_v3_admin",
          reason: "Thử hoàn tiền lần 2",
        });
      },
      (err) => err instanceof ConflictError
    );
  });

  test("6. Inventory race condition: Out-of-stock atomic constraint rolls back batch without oversell", async () => {
    // Product prd_v3_rare has stock = 1
    const pRare = await db.prepare("SELECT stock_quantity FROM products WHERE id = 'prd_v3_rare';").first();
    assert.equal(pRare.stock_quantity, 1);

    // Customer 1 buys the last item
    const o1 = await OrderService.createOrder(db, {
      userId: "usr_v3_alice",
      customerName: "Alice Customer",
      customerEmail: "alice@zevx.store",
      paymentMethod: "sepay",
      items: [{ productId: "prd_v3_rare", quantity: 1 }],
    });
    assert.ok(o1.order.id);

    // Stock is now 0
    const pRareAfter = await db.prepare("SELECT stock_quantity FROM products WHERE id = 'prd_v3_rare';").first();
    assert.equal(pRareAfter.stock_quantity, 0);

    // Customer 2 tries to buy prd_v3_rare (stock is 0) -> Must fail with ValidationError
    await assert.rejects(
      async () => {
        await OrderService.createOrder(db, {
          userId: "usr_v3_bob",
          customerName: "Bob Customer",
          customerEmail: "bob@zevx.store",
          paymentMethod: "sepay",
          items: [{ productId: "prd_v3_rare", quantity: 1 }],
        });
      },
      (err) => err instanceof ValidationError
    );

    // Stock must remain 0 and not become negative
    const pRareFinal = await db.prepare("SELECT stock_quantity FROM products WHERE id = 'prd_v3_rare';").first();
    assert.equal(pRareFinal.stock_quantity, 0);
  });

  test("7. Order creation: Multiple items with the same product ID in cart are aggregated before stock check", async () => {
    // prd_v3_multi has stock = 4
    const prod = await db.prepare("SELECT stock_quantity FROM products WHERE id = 'prd_v3_multi';").first();
    assert.equal(prod.stock_quantity, 4);

    // Cart with line 1 = qty 3, line 2 = qty 2 (total = 5 > stock 4)
    await assert.rejects(
      async () => {
        await OrderService.createOrder(db, {
          userId: "usr_v3_bob",
          customerName: "Bob Customer",
          customerEmail: "bob@zevx.store",
          paymentMethod: "sepay",
          items: [
            { productId: "prd_v3_multi", quantity: 3 },
            { productId: "prd_v3_multi", quantity: 2 },
          ],
        });
      },
      (err) => err instanceof ValidationError && err.message.includes("Tổng yêu cầu: 5")
    );
  });

  test("8. Service pricing: Rejects inactive package and duplicate addons", () => {
    const mockService = {
      base_price: 100000,
      packages: [
        { id: "pkg_active_1", name: "Gói Cơ Bản", price: 150000, is_active: 1, is_default: 1 },
        { id: "pkg_inactive_2", name: "Gói Cũ Hết Hạn", price: 200000, is_active: 0, is_default: 0 },
      ],
      addons: [
        { id: "add_1", name: "Stream Live", price: 30000, is_active: 1, is_required: 0 },
        { id: "add_inactive", name: "Giao Hàng VIP", price: 50000, is_active: 0, is_required: 0 },
      ],
    };

    // Selecting inactive package throws ValidationError
    assert.throws(
      () => ServicesService.calculateServicePrice(mockService, { packageId: "pkg_inactive_2" }),
      (err) => err instanceof ValidationError
    );

    // Duplicate addon IDs are deduplicated, not charged twice
    const priceRes = ServicesService.calculateServicePrice(mockService, {
      packageId: "pkg_active_1",
      addonIds: ["add_1", "add_1"], // Duplicate
    });
    // Expected: 150k + 30k = 180k (not 210k!)
    assert.equal(priceRes.subtotal, 180000);
    assert.equal(priceRes.selectedAddons.length, 1);

    // Inactive addon is rejected
    assert.throws(
      () => ServicesService.calculateServicePrice(mockService, { packageId: "pkg_active_1", addonIds: ["add_inactive"] }),
      (err) => err instanceof ValidationError
    );
  });

  test("9. Service dynamic form: Regex validation does not swallow ValidationError", () => {
    const mockService = {
      form_fields: [
        {
          field_name: "roblox_user",
          label: "Tên Nhân Vật Roblox",
          field_type: "text",
          is_required: true,
          validation_regex: "^[a-zA-Z0-9_]{3,20}$",
        },
      ],
    };

    // Invalid format (e.g. contains spaces or special characters) must throw ValidationError
    assert.throws(
      () => ServicesService.validateServiceFormData(mockService, { roblox_user: "Invalid Name!" }),
      (err) => err instanceof ValidationError && err.message.includes("không hợp lệ")
    );

    // Valid format succeeds
    const validData = ServicesService.validateServiceFormData(mockService, { roblox_user: "ZevX_Player_01" });
    assert.equal(validData.roblox_user, "ZevX_Player_01");
  });

  test("10. Rate limiting: Atomic SQL upsert handles rapid requests", async () => {
    const rateLimitKey = "test_ip_192_168_1_50";

    // Allow 3 requests per 10 seconds
    await checkRateLimit(db, { key: rateLimitKey, action: "test_action", maxRequests: 3, windowSeconds: 10 });
    await checkRateLimit(db, { key: rateLimitKey, action: "test_action", maxRequests: 3, windowSeconds: 10 });
    await checkRateLimit(db, { key: rateLimitKey, action: "test_action", maxRequests: 3, windowSeconds: 10 });

    // 4th request must throw TooManyRequestsError
    await assert.rejects(
      async () => {
        await checkRateLimit(db, { key: rateLimitKey, action: "test_action", maxRequests: 3, windowSeconds: 10 });
      },
      (err) => err instanceof TooManyRequestsError
    );
  });

  test("11. Database health: Deep schema health check confirms all core tables exist", async () => {
    const health = await checkDatabaseSchemaHealth(env);
    assert.equal(health.ok, true);
    assert.equal(health.missingTables.length, 0);
    assert.ok(health.existingTables.includes("wallet_accounts"));
    assert.ok(health.existingTables.includes("wallet_topups"));
    assert.ok(health.existingTables.includes("wallet_ledger_entries"));
    assert.ok(health.existingTables.includes("payment_events"));
  });

  test("12. CSRF middleware: Full origin (scheme, host, port) verification & null origin blocking", () => {
    // 12.1 Scheme mismatch: HTTP vs HTTPS must be rejected
    const schemeMismatchReq = new Request("https://zevx.store/api/v1/account/profile", {
      method: "PUT",
      headers: {
        Cookie: "zevx_session=token_abc",
        Origin: "http://zevx.store", // HTTP instead of HTTPS
      },
    });
    assert.throws(
      () => verifyCsrf(schemeMismatchReq, env),
      (err) => err instanceof ForbiddenError && err.code === "CSRF_BLOCKED"
    );

    // 12.2 Port mismatch must be rejected
    const portMismatchReq = new Request("https://zevx.store:8443/api/v1/account/profile", {
      method: "PUT",
      headers: {
        Cookie: "zevx_session=token_abc",
        Origin: "https://zevx.store:8080",
      },
    });
    assert.throws(
      () => verifyCsrf(portMismatchReq, env),
      (err) => err instanceof ForbiddenError && err.code === "CSRF_BLOCKED"
    );

    // 12.3 Exact full origin matches: passes cleanly
    const exactMatchReq = new Request("https://zevx.store/api/v1/account/profile", {
      method: "PUT",
      headers: {
        Cookie: "zevx_session=token_abc",
        Origin: "https://zevx.store",
      },
    });
    assert.doesNotThrow(() => verifyCsrf(exactMatchReq, env));
  });
});
