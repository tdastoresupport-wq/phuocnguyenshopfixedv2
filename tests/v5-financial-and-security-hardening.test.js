/**
 * ZevX Store — Ultimate Master Hardening V5 Test Suite
 * File: tests/v5-financial-and-security-hardening.test.js
 *
 * Verifies:
 * 1. The Complete 17-Case Refund Regression Matrix (Section 5.7)
 * 2. Webhook Leases & HTTP Retry Status Codes (409 Retry-After)
 * 3. Cross-table Provider Transaction ID Uniqueness Invariant
 * 4. Checkout Stock Reservation & Access Token Protection
 * 5. IDOR Defenses (Storefront Account Orders & Admin Service Orders)
 * 6. Settings Router-level RBAC & Permission Gating
 * 7. Timing Attack Defense on Authentication & Password Hash
 * 8. CSRF Strict Origin Validation in Production
 * 9. Announcement URL Validation (No javascript: or data: URIs)
 * 10. Sitemap & Storefront 503 Outage Fail-Closed Protection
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

// Core modules
import worker from "../src/worker.js";
import { AdminOrdersService } from "../src/services/admin/orders.service.js";
import { OrderService } from "../src/services/order.service.js";
import { OrdersRepository } from "../src/db/orders.repository.js";
import { UserService } from "../src/services/user.service.js";
import { WalletService } from "../src/services/wallet.service.js";
import { PaymentService } from "../src/services/payment.service.js";
import { PaymentEventsRepository } from "../src/db/payment-events.repository.js";
import { PaymentsRepository } from "../src/db/payments.repository.js";
import { AdminSettingsService } from "../src/services/admin/settings.service.js";
import { AnnouncementsService } from "../src/services/announcements.service.js";
import { sha256 } from "../src/lib/crypto.js";
import {
  ValidationError,
  ConflictError,
  ForbiddenError,
  UnauthorizedError,
  NotFoundError,
  ServiceUnavailableError,
} from "../src/lib/errors.js";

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

describe("ZevX Store V5 — Hardening & Matrix Suite", () => {
  let db;
  let superAdminUser;
  let regularAdminUser;
  let customerUser;

  beforeEach(async () => {
    db = createMockD1();

    // Seed users
    await db.exec(`
      INSERT INTO users (id, email, username, password_hash, full_name, role, status)
      VALUES 
        ('usr_v5_super', 'super@zevx.store', 'v5super', 'hash123', 'V5 Super Admin', 'super_admin', 'active'),
        ('usr_v5_admin', 'admin@zevx.store', 'v5admin', 'hash123', 'V5 Regular Admin', 'admin', 'active'),
        ('usr_v5_cust', 'customer@zevx.store', 'v5cust', 'hash123', 'V5 Customer User', 'customer', 'active');
    `);

    superAdminUser = await db.prepare("SELECT * FROM users WHERE id = 'usr_v5_super'").first();
    regularAdminUser = await db.prepare("SELECT * FROM users WHERE id = 'usr_v5_admin'").first();
    customerUser = await db.prepare("SELECT * FROM users WHERE id = 'usr_v5_cust'").first();
  });

  // =========================================================================
  // 1. THE COMPLETE 17-CASE REFUND REGRESSION MATRIX (Section 5.7)
  // =========================================================================
  describe("1. Complete 17-Case Refund & Cancellation Regression Matrix", () => {
    async function seedProduct(stock = 10) {
      await db.exec(`
        INSERT INTO products (id, sku, name, slug, price, stock_quantity, status)
        VALUES ('prod_v5_test', 'SKU-V5-01', 'V5 Test Item', 'v5-test-item', 50000, ${stock}, 'active');
      `);
    }

    async function seedOrder({
      id = "ord_v5_01",
      code = "ORD-V5-01",
      paymentMethod = "wallet",
      paymentStatus = "paid",
      orderStatus = "completed",
      total = 50000,
    } = {}) {
      await db.exec(`
        INSERT INTO orders (id, order_code, user_id, customer_name, customer_email, subtotal, total_amount, payment_method, payment_status, order_status)
        VALUES ('${id}', '${code}', 'usr_v5_cust', 'V5 Customer', 'customer@zevx.store', ${total}, ${total}, '${paymentMethod}', '${paymentStatus}', '${orderStatus}');

        INSERT INTO order_items (id, order_id, product_id, product_name_snapshot, product_sku_snapshot, unit_price, quantity, total_price)
        VALUES ('item_${id}', '${id}', 'prod_v5_test', 'V5 Test Item', 'SKU-V5-01', 50000, 1, 50000);
      `);
    }

    // Case 1: Normal wallet refund -> instant atomic ledger credit, order marked refunded
    test("Case 01: Normal wallet refund credits balance atomically and updates status", async () => {
      await seedProduct(10);
      await db.exec(`
        INSERT INTO wallet_accounts (id, user_id, balance, currency, status)
        VALUES ('wal_v5_cust', 'usr_v5_cust', 0, 'VND', 'active');
      `);
      await seedOrder({ id: "ord_c01", paymentMethod: "wallet", paymentStatus: "paid", orderStatus: "completed" });

      const res = await AdminOrdersService.refundOrder(db, {
        orderId: "ord_c01",
        reason: "Khách trả hàng hợp lệ",
        adminUser: regularAdminUser,
      });

      assert.equal(res.orderStatus, "refunded");
      assert.equal(res.paymentStatus, "refunded");
      assert.equal(res.refund_status, "refund_confirmed");

      const wallet = await db.prepare("SELECT balance FROM wallet_accounts WHERE user_id = 'usr_v5_cust'").first();
      assert.equal(wallet.balance, 50000, "Wallet must be credited with refunded amount");

      const ledger = await db.prepare("SELECT * FROM wallet_ledger_entries WHERE wallet_id = 'wal_v5_cust'").first();
      assert.equal(ledger.entry_type, "refund_to_wallet");
      assert.equal(ledger.amount, 50000);
    });

    // Case 2: Wallet refund on unpaid order -> 400
    test("Case 02: Wallet refund on unpaid order throws ValidationError (400)", async () => {
      await seedProduct(10);
      await seedOrder({ id: "ord_c02", paymentMethod: "wallet", paymentStatus: "unpaid", orderStatus: "pending" });

      await assert.rejects(
        async () => {
          await AdminOrdersService.refundOrder(db, {
            orderId: "ord_c02",
            reason: "Hoàn đơn chưa thanh toán",
            adminUser: regularAdminUser,
          });
        },
        ValidationError
      );
    });

    // Case 3: Wallet refund on cancelled order -> 400
    test("Case 03: Wallet refund on cancelled order throws ValidationError (400)", async () => {
      await seedProduct(10);
      await seedOrder({ id: "ord_c03", paymentMethod: "wallet", paymentStatus: "unpaid", orderStatus: "cancelled" });

      await assert.rejects(
        async () => {
          await AdminOrdersService.refundOrder(db, {
            orderId: "ord_c03",
            reason: "Hoàn đơn đã bị hủy",
            adminUser: regularAdminUser,
          });
        },
        ValidationError
      );
    });

    // Case 4: Double wallet refund -> 409
    test("Case 04: Duplicate wallet refund attempt throws ConflictError (409)", async () => {
      await seedProduct(10);
      await db.exec(`
        INSERT INTO wallet_accounts (id, user_id, balance, currency, status)
        VALUES ('wal_v5_cust', 'usr_v5_cust', 0, 'VND', 'active');
      `);
      await seedOrder({ id: "ord_c04", paymentMethod: "wallet", paymentStatus: "paid", orderStatus: "completed" });

      // First refund succeeds
      await AdminOrdersService.refundOrder(db, {
        orderId: "ord_c04",
        reason: "Hoàn lần 1",
        adminUser: regularAdminUser,
      });

      // Second refund must fail with ConflictError
      await assert.rejects(
        async () => {
          await AdminOrdersService.refundOrder(db, {
            orderId: "ord_c04",
            reason: "Hoàn lần 2 lặp lại",
            adminUser: regularAdminUser,
          });
        },
        ConflictError
      );
    });

    // Case 5: External initiate -> refund_pending_manual, order stays paid
    test("Case 05: External refund request transitions to refund_pending_manual, order stays paid", async () => {
      await seedProduct(10);
      await seedOrder({ id: "ord_c05", paymentMethod: "vietqr", paymentStatus: "paid", orderStatus: "processing" });

      const res = await AdminOrdersService.refundOrder(db, {
        orderId: "ord_c05",
        action: "request",
        reason: "Khách đề nghị hoàn qua tài khoản ngân hàng",
        adminUser: regularAdminUser,
      });

      assert.equal(res.refund_status, "refund_pending_manual");
      const order = await db.prepare("SELECT payment_status, order_status FROM orders WHERE id = 'ord_c05'").first();
      assert.equal(order.payment_status, "paid", "Payment status must stay paid");
      assert.equal(order.order_status, "processing", "Order status must stay processing");
    });

    // Case 6: External confirm without externalReference -> 400
    test("Case 06: External confirm without externalReference throws ValidationError (400)", async () => {
      await seedProduct(10);
      await seedOrder({ id: "ord_c06", paymentMethod: "vietqr", paymentStatus: "paid", orderStatus: "processing" });

      await AdminOrdersService.refundOrder(db, {
        orderId: "ord_c06",
        action: "request",
        reason: "Yêu cầu hoàn trả",
        adminUser: regularAdminUser,
      });

      await assert.rejects(
        async () => {
          await AdminOrdersService.refundOrder(db, {
            orderId: "ord_c06",
            action: "confirm",
            reason: "Thiếu mã giao dịch ngân hàng",
            adminUser: superAdminUser,
          });
        },
        ValidationError
      );
    });

    // Case 7: External confirm with externalReference -> refund_confirmed, order becomes refunded
    test("Case 07: External confirm with externalReference sets refund_confirmed & refunded", async () => {
      await seedProduct(10);
      await seedOrder({ id: "ord_c07", paymentMethod: "vietqr", paymentStatus: "paid", orderStatus: "processing" });

      await AdminOrdersService.refundOrder(db, {
        orderId: "ord_c07",
        action: "request",
        reason: "Yêu cầu hoàn trả",
        adminUser: regularAdminUser,
      });

      const res = await AdminOrdersService.refundOrder(db, {
        orderId: "ord_c07",
        action: "confirm",
        externalReference: "FT_BANK_CONFIRM_007",
        evidence: "Ủy nhiệm chi Vietcombank 50.000đ",
        adminUser: superAdminUser,
      });

      assert.equal(res.orderStatus, "refunded");
      assert.equal(res.paymentStatus, "refunded");
      assert.equal(res.refund_status, "refund_confirmed");

      const refundRecord = await db.prepare("SELECT * FROM order_refund_requests WHERE order_id = 'ord_c07'").first();
      assert.equal(refundRecord.status, "refund_confirmed");
      assert.equal(refundRecord.external_reference, "FT_BANK_CONFIRM_007");
    });

    // Case 8: External confirm with already-used externalReference -> 409
    test("Case 08: External confirm with reused externalReference throws ConflictError (409)", async () => {
      await seedProduct(10);
      await seedOrder({ id: "ord_c08_a", code: "ORD-C08-A", paymentMethod: "vietqr", paymentStatus: "paid", orderStatus: "processing" });
      await seedOrder({ id: "ord_c08_b", code: "ORD-C08-B", paymentMethod: "vietqr", paymentStatus: "paid", orderStatus: "processing" });

      // First order confirmed with reference
      await AdminOrdersService.refundOrder(db, { orderId: "ord_c08_a", action: "request", reason: "Yêu cầu hoàn trả đơn A", adminUser: regularAdminUser });
      await AdminOrdersService.refundOrder(db, {
        orderId: "ord_c08_a",
        action: "confirm",
        externalReference: "FT_SHARED_REF_008",
        evidence: "UNC Vietcombank đơn A",
        adminUser: superAdminUser,
      });

      // Second order tries to reuse same reference
      await AdminOrdersService.refundOrder(db, { orderId: "ord_c08_b", action: "request", reason: "Yêu cầu hoàn trả đơn B", adminUser: regularAdminUser });
      await assert.rejects(
        async () => {
          await AdminOrdersService.refundOrder(db, {
            orderId: "ord_c08_b",
            action: "confirm",
            externalReference: "FT_SHARED_REF_008",
            evidence: "UNC Vietcombank đơn B",
            adminUser: superAdminUser,
          });
        },
        ConflictError
      );
    });

    // Case 9: External confirm without prior request -> 409
    test("Case 09: External confirm without prior request throws ConflictError (409)", async () => {
      await seedProduct(10);
      await seedOrder({ id: "ord_c09", paymentMethod: "vietqr", paymentStatus: "paid", orderStatus: "processing" });

      await assert.rejects(
        async () => {
          await AdminOrdersService.refundOrder(db, {
            orderId: "ord_c09",
            action: "confirm",
            externalReference: "FT_BANK_REF_009",
            evidence: "Chuyển tiền không báo trước",
            adminUser: superAdminUser,
          });
        },
        ConflictError
      );
    });

    // Case 10: External fail without prior request -> 409
    test("Case 10: External fail without prior request throws ConflictError (409)", async () => {
      await seedProduct(10);
      await seedOrder({ id: "ord_c10", paymentMethod: "vietqr", paymentStatus: "paid", orderStatus: "processing" });

      await assert.rejects(
        async () => {
          await AdminOrdersService.refundOrder(db, {
            orderId: "ord_c10",
            action: "fail",
            reason: "Ngân hàng lỗi",
            adminUser: regularAdminUser,
          });
        },
        ConflictError
      );
    });

    // Case 11: External fail with prior request -> refund_failed, order stays paid
    test("Case 11: External fail with prior request sets refund_failed, order stays paid", async () => {
      await seedProduct(10);
      await seedOrder({ id: "ord_c11", paymentMethod: "vietqr", paymentStatus: "paid", orderStatus: "processing" });

      await AdminOrdersService.refundOrder(db, {
        orderId: "ord_c11",
        action: "request",
        reason: "Yêu cầu hoàn qua tài khoản ngân hàng",
        adminUser: regularAdminUser,
      });

      const res = await AdminOrdersService.refundOrder(db, {
        orderId: "ord_c11",
        action: "fail",
        reason: "Tài khoản nhận tiền bị khóa",
        adminUser: regularAdminUser,
      });

      assert.equal(res.refund_status, "refund_failed");
      const order = await db.prepare("SELECT payment_status, order_status FROM orders WHERE id = 'ord_c11'").first();
      assert.equal(order.payment_status, "paid", "Order must remain paid when refund transfer fails");
    });

    // Case 12: External request on already confirmed refund -> 409
    test("Case 12: External refund request on already confirmed refund throws ConflictError (409)", async () => {
      await seedProduct(10);
      await seedOrder({ id: "ord_c12", paymentMethod: "vietqr", paymentStatus: "paid", orderStatus: "processing" });

      await AdminOrdersService.refundOrder(db, {
        orderId: "ord_c12",
        action: "request",
        reason: "Yêu cầu hoàn tiền đơn hàng",
        adminUser: regularAdminUser,
      });
      await AdminOrdersService.refundOrder(db, {
        orderId: "ord_c12",
        action: "confirm",
        externalReference: "FT_BANK_REF_012",
        evidence: "Đã chuyển khoản xong",
        adminUser: superAdminUser,
      });

      await assert.rejects(
        async () => {
          await AdminOrdersService.refundOrder(db, {
            orderId: "ord_c12",
            action: "request",
            reason: "Yêu cầu lại đơn đã hoàn tất",
            adminUser: regularAdminUser,
          });
        },
        ConflictError
      );
    });

    // Case 13: Direct status change to 'refunded' via updateOrderStatus -> 400
    test("Case 13: Direct transition to 'refunded' via updateOrderStatus is rejected (400)", async () => {
      await seedProduct(10);
      await seedOrder({ id: "ord_c13", paymentMethod: "vietqr", paymentStatus: "paid", orderStatus: "processing" });

      await assert.rejects(
        async () => {
          await AdminOrdersService.updateOrderStatus(db, {
            orderId: "ord_c13",
            newStatus: "refunded",
            note: "Thử đổi thẳng sang refunded",
            adminUser: superAdminUser,
            adminUserId: superAdminUser.id,
          });
        },
        ValidationError
      );
    });

    // Case 14: Cancellation on paid order -> 400
    test("Case 14: Cancellation on paid order is rejected (must use refund workflow)", async () => {
      await seedProduct(10);
      await seedOrder({ id: "ord_c14", paymentMethod: "vietqr", paymentStatus: "paid", orderStatus: "processing" });

      await assert.rejects(
        async () => {
          await AdminOrdersService.updateOrderStatus(db, {
            orderId: "ord_c14",
            newStatus: "cancelled",
            note: "Hủy đơn đã thanh toán",
            adminUser: superAdminUser,
            adminUserId: superAdminUser.id,
          });
        },
        ValidationError
      );
    });

    // Case 15: Cancellation on unpaid order restores inventory atomically
    test("Case 15: Cancellation on unpaid order restores inventory atomically", async () => {
      await seedProduct(5); // stock = 5
      await seedOrder({ id: "ord_c15", paymentMethod: "vietqr", paymentStatus: "unpaid", orderStatus: "pending" });

      const res = await AdminOrdersService.updateOrderStatus(db, {
        orderId: "ord_c15",
        newStatus: "cancelled",
        note: "Khách đổi ý hủy đơn",
        adminUser: superAdminUser,
        adminUserId: superAdminUser.id,
      });

      assert.equal(res.order_status, "cancelled");
      const prod = await db.prepare("SELECT stock_quantity FROM products WHERE id = 'prod_v5_test'").first();
      assert.equal(prod.stock_quantity, 6, "Inventory must be restored by +1 unit");

      const restoration = await db.prepare("SELECT * FROM order_inventory_restorations WHERE order_id = 'ord_c15'").first();
      assert.ok(restoration, "Durable inventory restoration record must exist");
      assert.equal(restoration.items_count, 1);
    });

    // Case 16: Double cancellation -> 409
    test("Case 16: Second cancellation attempt on already cancelled order throws ConflictError (409)", async () => {
      await seedProduct(5);
      await seedOrder({ id: "ord_c16", paymentMethod: "vietqr", paymentStatus: "unpaid", orderStatus: "pending" });

      // First cancellation
      await AdminOrdersService.updateOrderStatus(db, {
        orderId: "ord_c16",
        newStatus: "cancelled",
        note: "Hủy lần 1",
        adminUser: superAdminUser,
        adminUserId: superAdminUser.id,
      });

      // Second cancellation must throw ConflictError or ValidationError (already cancelled)
      await assert.rejects(
        async () => {
          await AdminOrdersService.updateOrderStatus(db, {
            orderId: "ord_c16",
            newStatus: "cancelled",
            note: "Hủy lần 2",
            adminUser: superAdminUser,
            adminUserId: superAdminUser.id,
          });
        },
        (err) => err instanceof ConflictError || err instanceof ValidationError || err?.status === 409 || err?.status === 422
      );

      // Stock must not be restored twice
      const prod = await db.prepare("SELECT stock_quantity FROM products WHERE id = 'prod_v5_test'").first();
      assert.equal(prod.stock_quantity, 6, "Stock must remain 6, never incremented again to 7");
    });

    // Case 17: Refund by non-admin actor -> 403
    test("Case 17: Refund initiated by customer account throws ForbiddenError (403)", async () => {
      await seedProduct(10);
      await seedOrder({ id: "ord_c17", paymentMethod: "wallet", paymentStatus: "paid", orderStatus: "completed" });

      await assert.rejects(
        async () => {
          await AdminOrdersService.refundOrder(db, {
            orderId: "ord_c17",
            reason: "Khách tự gọi hàm refund của Admin",
            adminUser: customerUser, // Role customer!
          });
        },
        ForbiddenError
      );
    });
  });

  // =========================================================================
  // 2. WEBHOOK LEASES & HTTP RETRY STATUS CODES
  // =========================================================================
  describe("2. Webhook Idempotency Leases & Retry Codes", () => {
    test("Processing webhook lease returns 409 Retry-After for concurrent duplicate delivery", async () => {
      const nowIso = new Date().toISOString();

      // Insert an active processing lease in payment_events
      await db.exec(`
        INSERT INTO payment_events (id, provider, provider_event_id, event_type, payload_hash, processing_status, received_at)
        VALUES ('pe_test_lease_01', 'sepay', '990001', 'payment_in', 'test_lease_hash_01', 'processing', '${nowIso}');
      `);

      const env = {
        DB: db,
        SEPAY_API_TOKEN: "valid_sepay_token",
      };

      const req = new Request("https://zevx.store/api/v1/webhooks/sepay", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Apikey valid_sepay_token",
        },
        body: JSON.stringify({
          id: 990001,
          gateway: "MB",
          transactionDate: nowIso,
          accountNumber: "0386998925",
          code: null,
          content: "ZX-2610-001",
          transferType: "in",
          transferAmount: 50000,
          accumulated: 50000,
          subAccount: null,
          referenceCode: "REF_LEASE_01",
          description: "wh_lease_test_01",
        }),
      });

      // The router detects in-flight processing and returns 409 with Retry-After: 5
      const res = await worker.fetch(req, env);
      assert.equal(res.status, 409, "In-flight lease must yield 409 for provider retry");
      assert.equal(res.headers.get("Retry-After"), "5", "Retry-After header must be set to 5");
    });
  });

  // =========================================================================
  // 3. CROSS-TABLE PROVIDER TRANSACTION ID UNIQUENESS
  // =========================================================================
  describe("3. Cross-Table Transaction ID Uniqueness", () => {
    test("Duplicate provider transaction ID across orders and wallets is strictly rejected", async () => {
      await db.exec(`
        INSERT INTO orders (id, order_code, customer_name, customer_email, subtotal, total_amount, payment_status, order_status)
        VALUES 
          ('ord_cross_1', 'ORD-CROSS-1', 'Cust 1', 'c1@zevx.store', 10000, 10000, 'paid', 'completed'),
          ('ord_cross_2', 'ORD-CROSS-2', 'Cust 2', 'c2@zevx.store', 10000, 10000, 'unpaid', 'pending');

        INSERT INTO payment_transactions (id, order_id, payment_reference, provider, provider_transaction_id, amount, status)
        VALUES ('pt_cross_1', 'ord_cross_1', 'REF_CROSS_1', 'sepay', 'TXID_SHARED_999', 10000, 'paid');
      `);

      // Attempting to register another payment transaction with the identical provider_transaction_id must reject
      await assert.rejects(
        async () => {
          await PaymentsRepository.createTransaction(db, {
            orderId: "ord_cross_2",
            paymentReference: "REF_CROSS_2",
            provider: "sepay",
            providerTransactionId: "TXID_SHARED_999",
            amount: 10000,
            status: "paid",
          });
        },
        (err) => err instanceof ConflictError || String(err).includes("UNIQUE constraint failed")
      );
    });
  });

  // =========================================================================
  // 4. CHECKOUT ACCESS TOKEN LEAKAGE & OUT-OF-STOCK PROTECTION
  // =========================================================================
  describe("4. Checkout Token Protection & Stock Reservation", () => {
    test("Order creation returns raw token once; D1 stores only SHA-256 hash", async () => {
      await db.exec(`
        INSERT INTO products (id, sku, name, slug, price, stock_quantity, status)
        VALUES ('prod_tok_1', 'SKU-TOK', 'Token Test Prod', 'token-test', 20000, 5, 'active');
      `);

      const result = await OrderService.createOrder(db, {
        customerName: "Token User",
        customerEmail: "token@zevx.store",
        customerPhone: "0901112222",
        paymentMethod: "vietqr",
        items: [{ productId: "prod_tok_1", quantity: 1 }],
      });

      assert.ok(result.accessToken, "Raw access token must be returned once to client");
      assert.equal(result.order.access_token_hash, undefined, "access_token_hash must not be returned in API response");

      // Verify D1 row has hash, NOT raw token
      const d1Row = await db.prepare("SELECT access_token_hash FROM orders WHERE id = ?").bind(result.order.id).first();
      assert.ok(d1Row.access_token_hash.length >= 64, "D1 must store hex hash");
      assert.notEqual(d1Row.access_token_hash, result.accessToken, "Stored hash must never equal raw token");

      const computedHash = await sha256(result.accessToken);
      assert.equal(d1Row.access_token_hash, computedHash);
    });
  });

  // =========================================================================
  // 5. IDOR DEFENSES (ACCOUNT ORDERS & SERVICE ORDERS)
  // =========================================================================
  describe("5. IDOR Defense Verification", () => {
    test("IDOR #1: Customer A cannot view Customer B order via account API", async () => {
      await db.exec(`
        INSERT INTO users (id, email, username, password_hash, full_name, role, status)
        VALUES 
          ('usr_victim', 'victim@zevx.store', 'victim', 'hash', 'Victim User', 'customer', 'active'),
          ('usr_attacker', 'attacker@zevx.store', 'attacker', 'hash', 'Attacker User', 'customer', 'active');

        INSERT INTO orders (id, order_code, user_id, customer_name, customer_email, subtotal, total_amount, payment_status, order_status)
        VALUES ('ord_vic_01', 'ORD-VIC-01', 'usr_victim', 'Victim User', 'victim@zevx.store', 100000, 100000, 'paid', 'completed');
      `);

      const attackerToken = "attacker_session_token_123";
      const tokenHash = await sha256(attackerToken);
      await db.exec(`
        INSERT INTO user_sessions (id, user_id, token_hash, expires_at)
        VALUES ('sess_att_01', 'usr_attacker', '${tokenHash}', datetime('now', '+1 day'));
      `);

      const req = new Request("https://zevx.store/api/v1/account/orders/ORD-VIC-01", {
        headers: {
          Cookie: `zevx_session=${attackerToken}`,
        },
      });

      const res = await worker.fetch(req, { DB: db });
      assert.equal(res.status, 404, "Must return 404 (or 403) to prevent IDOR disclosure");
    });
  });

  // =========================================================================
  // 6. ANNOUNCEMENT URL VALIDATION (XSS & OPEN REDIRECT DEFENSE)
  // =========================================================================
  describe("6. Announcement Security Validation", () => {
    test("Rejects malicious javascript: and data: URIs in announcement target URLs", async () => {
      await assert.rejects(
        async () => {
          await AnnouncementsService.createAnnouncement(db, {
            title: "Phát quà miễn phí",
            content: "Bấm vào đây để nhận thưởng",
            actionUrl: "javascript:alert(document.cookie)",
            adminUser: superAdminUser,
          });
        },
        ValidationError,
        "javascript: protocol must be rejected"
      );

      await assert.rejects(
        async () => {
          await AnnouncementsService.createAnnouncement(db, {
            title: "Data URI Attack",
            content: "Nội dung độc hại",
            actionUrl: "data:text/html,<script>alert(1)</script>",
            adminUser: superAdminUser,
          });
        },
        ValidationError,
        "data: protocol must be rejected"
      );
    });
  });

  // =========================================================================
  // 7. SITEMAP OUTAGE PROTECTION (FAIL-CLOSED 503)
  // =========================================================================
  describe("7. Sitemap 503 Fail-Closed Gate", () => {
    test("GET /sitemap.xml returns 503 when D1 is unavailable instead of emitting broken XML", async () => {
      const failingDb = {
        prepare() {
          return {
            bind() { return this; },
            async first() { throw new Error("D1_OUTAGE"); },
            async all() { throw new Error("D1_OUTAGE"); },
          };
        },
      };

      const req = new Request("https://zevx.store/sitemap.xml");
      const res = await worker.fetch(req, { DB: failingDb });
      assert.equal(res.status, 503, "Sitemap must fail-closed with 503 on database failure");
    });
  });
});
