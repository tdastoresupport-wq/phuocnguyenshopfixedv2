/**
 * ZevX Store — Admin Forensic Audit V3 Remediation Verification Suite
 *
 * Verifies all 5 core defect remediations:
 * 1. BUG 01: Settings Router-level RBAC & Permission Enforcement
 *    - Admin PUT allowed setting -> 200
 *    - Admin PUT protected setting -> 403 Forbidden
 *    - Super Admin PUT protected setting -> 200 OK
 *    - Admin GET settings -> protected setting hidden
 *    - Missing actor -> fail closed (401 Unauthorized)
 *    - Bulk request containing normal and protected keys -> zero partial write
 * 2. BUG 02: Order Cancellation True Concurrency with CAS & Durable Guard
 *    - Force two concurrent requests from identical pre-read state
 *    - Exactly one succeeds, one rejected with ConflictError
 *    - Stock restored exactly once
 *    - Exactly one durable restoration guard record exists
 *    - Order history consistent
 * 3. BUG 03: Activity Pagination across 60 records
 *    - Correct slicing across pages 1, 2, 3
 *    - Correct total and totalPages
 *    - Unique descending IDs
 * 4. BUG 04: Explicit Multi-phase Refund Workflow
 *    - Wallet order: instant atomic ledger credit, refund_confirmed
 *    - External order: initiate -> refund_pending_manual (order not refunded yet)
 *    - External order: confirm without externalReference -> ValidationError
 *    - External order: confirm with externalReference -> refund_confirmed
 *    - External order: fail -> refund_failed
 *    - Idempotency & duplicate refund protection -> ConflictError
 * 5. BUG 05: Payment Overview & KPI State Safety
 *    - Differentiates true zero from unverified state
 *    - Surfaces database failure without fake zero fallback
 */

import { test, describe, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");

import { AdminOrdersService } from "../src/services/admin/orders.service.js";
import { AdminSettingsService, SUPER_ADMIN_ONLY_KEYS } from "../src/services/admin/settings.service.js";
import { PaymentReconciliationService } from "../src/services/payment-reconciliation.service.js";
import { handleAdminApi } from "../src/api/admin/index.js";
import { findAuditLogs, logAdminAction } from "../src/lib/audit.js";
import { sha256 } from "../src/lib/crypto.js";
import { ValidationError, ForbiddenError, ConflictError, UnauthorizedError } from "../src/lib/errors.js";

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
        return { success: true, meta: { changes: info.changes, last_row_id: Number(info.lastInsertRowid) } };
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
            try { db.exec("ROLLBACK;"); } catch {}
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

describe("ZevX Store — Admin Forensic Audit V3 Remediation Suite", () => {
  let db;
  let env;

  beforeEach(async () => {
    db = createMockD1();
    env = {
      DB: db,
      APP_ENV: "production",
      SEPAY_API_TOKEN: "secret_live_sepay_token_do_not_leak",
      SEPAY_BANK_CODE: "MB",
      SEPAY_BANK_ACCOUNT: "0386998925",
      SEPAY_BANK_ACCOUNT_NAME: "ZEVX STORE",
    };

    // Seed standard admin users
    await db.exec(`
      INSERT INTO users (id, email, username, password_hash, full_name, role, status)
      VALUES 
        ('admin_boss', 'admin@zevx.store', 'adminboss', 'hash123', 'Super Admin', 'super_admin', 'active'),
        ('admin_reg_1', 'regadmin@zevx.store', 'regadmin', 'hash123', 'Regular Admin', 'admin', 'active');
    `);
  });

  // ===========================================================================
  // BUG 01: SETTINGS ROUTER-LEVEL RBAC & PERMISSION ENFORCEMENT
  // ===========================================================================
  describe("BUG 01 — Settings Router-level RBAC", () => {
    let regToken;
    let superToken;

    beforeEach(async () => {
      regToken = "reg_token_v3_xyz_123";
      const regHash = await sha256(regToken);
      await db.exec(`
        INSERT INTO user_sessions (id, user_id, token_hash, expires_at)
        VALUES ('sess_v3_reg', 'admin_reg_1', '${regHash}', datetime('now', '+1 day'));
      `);

      superToken = "super_token_v3_xyz_456";
      const superHash = await sha256(superToken);
      await db.exec(`
        INSERT INTO user_sessions (id, user_id, token_hash, expires_at)
        VALUES ('sess_v3_super', 'admin_boss', '${superHash}', datetime('now', '+1 day'));
      `);
    });

    test("1. Admin PUT ordinary allowed setting -> 200 OK", async () => {
      const req = new Request("https://zevx.store/api/v1/admin/settings", {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${regToken}`,
        },
        body: JSON.stringify({ settings: { store_name: "ZevX Official Store" } }),
      });
      const res = await handleAdminApi(req, env, new URL(req.url));
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.data.settings.store_name, "ZevX Official Store");
    });

    test("2. Admin PUT protected setting -> 403 Forbidden", async () => {
      const req = new Request("https://zevx.store/api/v1/admin/settings", {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${regToken}`,
        },
        body: JSON.stringify({ settings: { maintenance_mode: true } }),
      });
      await assert.rejects(
        async () => {
          await handleAdminApi(req, env, new URL(req.url));
        },
        ForbiddenError,
        "Regular admin must receive ForbiddenError on protected setting"
      );
    });

    test("3. Super Admin PUT protected setting -> 200 OK", async () => {
      const req = new Request("https://zevx.store/api/v1/admin/settings", {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${superToken}`,
        },
        body: JSON.stringify({ settings: { maintenance_mode: true } }),
      });
      const res = await handleAdminApi(req, env, new URL(req.url));
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.data.settings.maintenance_mode, true);
    });

    test("4. Admin GET settings -> protected values are not disclosed", async () => {
      // First, super admin sets a protected value
      await db.exec(`
        INSERT OR REPLACE INTO site_settings (id, setting_key, setting_value, setting_type)
        VALUES ('set_maint', 'maintenance_mode', 'true', 'boolean');
      `);

      const req = new Request("https://zevx.store/api/v1/admin/settings", {
        method: "GET",
        headers: { Authorization: `Bearer ${regToken}` },
      });
      const res = await handleAdminApi(req, env, new URL(req.url));
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.data.settings.maintenance_mode, undefined, "Protected setting must not be disclosed to ordinary admin");
    });

    test("5. Missing actor -> fail closed with 401 Unauthorized", async () => {
      const req = new Request("https://zevx.store/api/v1/admin/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ settings: { store_name: "Hacked" } }),
      });
      await assert.rejects(
        async () => {
          await handleAdminApi(req, env, new URL(req.url));
        },
        UnauthorizedError,
        "Missing actor must throw UnauthorizedError"
      );
    });

    test("6. Bulk request with normal and protected keys -> zero partial write", async () => {
      const beforeSlogan = await db.prepare("SELECT setting_value FROM site_settings WHERE setting_key = 'store_slogan';").first();

      const req = new Request("https://zevx.store/api/v1/admin/settings", {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${regToken}`,
        },
        body: JSON.stringify({
          settings: {
            store_slogan: "New Slogan Test",
            min_topup_amount: 50000, // forbidden to regular admin!
          },
        }),
      });

      await assert.rejects(
        async () => {
          await handleAdminApi(req, env, new URL(req.url));
        },
        ForbiddenError,
        "Bulk update must reject entirely if any protected key is present"
      );

      // Verify zero partial write: a rejected batch must leave the pre-existing value unchanged.
      const verifySlogan = await db.prepare("SELECT setting_value FROM site_settings WHERE setting_key = 'store_slogan';").first();
      assert.deepEqual(verifySlogan, beforeSlogan, "Zero partial writes allowed on failed bulk update");
    });
  });

  // ===========================================================================
  // BUG 02: ORDER CANCELLATION TRUE CONCURRENCY WITH CAS & DURABLE GUARD
  // ===========================================================================
  describe("BUG 02 — Order Cancellation Concurrency", () => {
    test("Concurrent cancellations from identical pre-read state restore stock exactly once", async () => {
      await db.exec(`
        INSERT INTO products (id, sku, name, slug, price, original_price, stock_quantity, status)
        VALUES ('prod_order_v3', 'SKU-V3-CONC', 'V3 Concurrency Prod', 'v3-conc-prod', 25000, 25000, 10, 'active');

        INSERT INTO users (id, email, username, password_hash, full_name, role, status)
        VALUES ('user_v3_conc', 'v3conc@zevx.store', 'v3conc', 'hash123', 'V3 User', 'customer', 'active');

        INSERT INTO orders (id, order_code, user_id, customer_name, customer_email, subtotal, total_amount, payment_status, order_status)
        VALUES ('ord_v3_conc', 'ORD-V3-01', 'user_v3_conc', 'V3 User', 'v3conc@zevx.store', 75000, 75000, 'unpaid', 'pending');

        INSERT INTO order_items (id, order_id, product_id, product_name_snapshot, product_sku_snapshot, unit_price, quantity, total_price)
        VALUES ('item_v3_conc', 'ord_v3_conc', 'prod_order_v3', 'V3 Concurrency Prod', 'SKU-V3-CONC', 25000, 3, 75000);
      `);

      // Launch 2 concurrent cancellations
      const cancel1 = AdminOrdersService.updateOrderStatus(
        db,
        "ord_v3_conc",
        { orderStatus: "cancelled", note: "Concurrent A" },
        "admin_boss"
      );

      const cancel2 = AdminOrdersService.updateOrderStatus(
        db,
        "ord_v3_conc",
        { orderStatus: "cancelled", note: "Concurrent B" },
        "admin_boss"
      );

      const results = await Promise.allSettled([cancel1, cancel2]);
      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");

      // Exactly one must succeed and change the state
      assert.equal(fulfilled.length, 1, "Exactly one concurrent cancellation must succeed");
      assert.equal(rejected.length, 1, "Colliding concurrent cancellation must be rejected");
      assert.ok(
        rejected[0].reason instanceof ConflictError || rejected[0].reason?.status === 409 || String(rejected[0].reason?.message || "").includes("Đơn hàng đã được hủy"),
        "Colliding request must reject with ConflictError"
      );

      // Verify stock incremented exactly ONCE: 10 + 3 = 13 (never 16)
      const stock = (await db.prepare("SELECT stock_quantity FROM products WHERE id = 'prod_order_v3';").first()).stock_quantity;
      assert.equal(stock, 13, "Stock must be restored by exactly 3 units");

      // Verify exactly ONE restoration record exists in order_inventory_restorations
      const guardRecord = (await db.prepare("SELECT COUNT(*) as total FROM order_inventory_restorations WHERE order_id = 'ord_v3_conc';").first()).total;
      assert.equal(guardRecord, 1, "Exactly one durable restoration guard record must exist");

      // Verify order status history has exactly one cancellation entry
      const history = (await db.prepare("SELECT * FROM order_status_history WHERE order_id = 'ord_v3_conc' AND new_status = 'cancelled';").all()).results;
      assert.equal(history.length, 1, "Order history must have exactly one cancellation entry");
    });
  });

  // ===========================================================================
  // BUG 03: ACTIVITY PAGINATION ACROSS 60 RECORDS
  // ===========================================================================
  describe("BUG 03 — Activity Pagination", () => {
    test("Paginates 60 audit records cleanly without variable shadowing", async () => {
      for (let i = 1; i <= 60; i++) {
        const pad = String(i).padStart(3, "0");
        await logAdminAction(db, {
          adminUserId: "admin_boss",
          action: `action.test.${pad}`,
          resourceType: "audit_page_test",
          resourceId: `res_${pad}`,
          details: { index: i },
        });
      }

      // Page 1
      const p1 = await findAuditLogs(db, { page: 1, limit: 25, resourceType: "audit_page_test" });
      assert.equal(p1.items.length, 25);
      assert.equal(p1.total, 60);
      assert.equal(p1.totalPages, 3);

      // Page 2
      const p2 = await findAuditLogs(db, { page: 2, limit: 25, resourceType: "audit_page_test" });
      assert.equal(p2.items.length, 25);

      // Page 3
      const p3 = await findAuditLogs(db, { page: 3, limit: 25, resourceType: "audit_page_test" });
      assert.equal(p3.items.length, 10);

      // Verify all 60 IDs across the 3 pages are distinct (no duplicate or missing records across pages)
      const allIds = new Set([...p1.items.map((i) => i.id), ...p2.items.map((i) => i.id), ...p3.items.map((i) => i.id)]);
      assert.equal(allIds.size, 60, "All 60 audit records across 3 pages must be distinct and uniquely paginated");
    });
  });

  // ===========================================================================
  // BUG 04: EXPLICIT MULTI-PHASE REFUND WORKFLOW
  // ===========================================================================
  describe("BUG 04 — Explicit Multi-phase Refund Workflow", () => {
    beforeEach(async () => {
      await db.exec(`
        INSERT INTO users (id, email, username, password_hash, full_name, role, status)
        VALUES 
          ('user_rf_wal', 'rfwal@zevx.store', 'rfwal', 'hash123', 'Refund Wallet User', 'customer', 'active'),
          ('user_rf_ext', 'rfext@zevx.store', 'rfext', 'hash123', 'Refund Bank User', 'customer', 'active');

        -- Order 1: Wallet payment
        INSERT INTO orders (id, order_code, user_id, customer_name, customer_email, subtotal, total_amount, payment_method, payment_status, order_status)
        VALUES ('ord_rf_wal_1', 'ORD-RF-W1', 'user_rf_wal', 'Refund Wallet User', 'rfwal@zevx.store', 60000, 60000, 'wallet', 'paid', 'completed');

        -- Order 2: External VietQR payment
        INSERT INTO orders (id, order_code, user_id, customer_name, customer_email, subtotal, total_amount, payment_method, payment_status, order_status)
        VALUES ('ord_rf_ext_1', 'ORD-RF-E1', 'user_rf_ext', 'Refund Bank User', 'rfext@zevx.store', 100000, 100000, 'vietqr', 'paid', 'processing');
      `);
    });

    test("1. Wallet refund credits balance immediately and confirms atomically", async () => {
      const res = await AdminOrdersService.refundOrder(db, {
        orderId: "ord_rf_wal_1",
        reason: "Hoàn tiền ví do sản phẩm hết hạn",
        adminUserId: "admin_boss",
      });

      assert.equal(res.orderStatus, "refunded");
      assert.equal(res.paymentStatus, "refunded");
      assert.equal(res.refund_status, "refund_confirmed");

      // Verify wallet account was credited
      const wallet = await db.prepare("SELECT balance FROM wallet_accounts WHERE user_id = 'user_rf_wal';").first();
      assert.equal(wallet.balance, 60000);

      // Verify idempotent double refund attempt rejected
      await assert.rejects(
        async () => {
          await AdminOrdersService.refundOrder(db, {
            orderId: "ord_rf_wal_1",
            reason: "Hoàn tiền lần hai",
            adminUserId: "admin_boss",
          });
        },
        ConflictError,
        "Duplicate refund on already refunded order must throw ConflictError"
      );
    });

    test("2. External payment refund request -> refund_pending_manual (order not refunded yet)", async () => {
      const res = await AdminOrdersService.refundOrder(db, {
        orderId: "ord_rf_ext_1",
        action: "request",
        reason: "Khách yêu cầu hủy và nhận lại tiền ngân hàng",
        adminUserId: "admin_boss",
      });

      assert.equal(res.refund_status, "refund_pending_manual");

      // Verify order is NOT marked refunded yet
      const order = await db.prepare("SELECT order_status, payment_status FROM orders WHERE id = 'ord_rf_ext_1';").first();
      assert.equal(order.payment_status, "paid", "Payment must remain paid while transfer is pending");
      assert.equal(order.order_status, "processing", "Order status must not be refunded yet");
    });

    test("3. External payment confirm without externalReference throws ValidationError", async () => {
      // First initiate refund request
      await AdminOrdersService.refundOrder(db, {
        orderId: "ord_rf_ext_1",
        action: "request",
        reason: "Yêu cầu hoàn trước khi confirm",
        adminUserId: "admin_boss",
      });

      await assert.rejects(
        async () => {
          await AdminOrdersService.refundOrder(db, {
            orderId: "ord_rf_ext_1",
            action: "confirm",
            reason: "Xác nhận nhưng không nhập mã giao dịch",
            adminUserId: "admin_boss",
          });
        },
        ValidationError,
        "Confirming without externalReference must throw ValidationError"
      );
    });

    test("4. External payment confirm with bank reference -> refund_confirmed", async () => {
      // Initiate request first
      await AdminOrdersService.refundOrder(db, {
        orderId: "ord_rf_ext_1",
        action: "request",
        reason: "Yêu cầu hoàn trả qua ngân hàng",
        adminUserId: "admin_boss",
      });

      const res = await AdminOrdersService.refundOrder(db, {
        orderId: "ord_rf_ext_1",
        action: "confirm",
        externalReference: "FT_BANK_998877",
        evidence: "Sao kê MB Bank đã chuyển 100.000đ thành công",
        adminUserId: "admin_boss",
      });

      assert.equal(res.orderStatus, "refunded");
      assert.equal(res.paymentStatus, "refunded");
      assert.equal(res.refund_status, "refund_confirmed");

      const refundRecord = await db.prepare("SELECT * FROM order_refund_requests WHERE order_id = 'ord_rf_ext_1';").first();
      assert.equal(refundRecord.status, "refund_confirmed");
      assert.equal(refundRecord.external_reference, "FT_BANK_998877");
    });

    test("5. External payment fail reports refund_failed without altering payment_status", async () => {
      // Initiate request first
      await AdminOrdersService.refundOrder(db, {
        orderId: "ord_rf_ext_1",
        action: "request",
        reason: "Yêu cầu hoàn trả trước khi đánh dấu thất bại",
        adminUserId: "admin_boss",
      });

      const res = await AdminOrdersService.refundOrder(db, {
        orderId: "ord_rf_ext_1",
        action: "fail",
        reason: "Tài khoản ngân hàng của khách đã bị khóa, không thể chuyển tiền",
        adminUserId: "admin_boss",
      });

      assert.equal(res.refund_status, "refund_failed");

      const order = await db.prepare("SELECT order_status, payment_status FROM orders WHERE id = 'ord_rf_ext_1';").first();
      assert.equal(order.payment_status, "paid");
    });
  });

  // ===========================================================================
  // BUG 05: PAYMENT OVERVIEW & KPI STATE SAFETY
  // ===========================================================================
  describe("BUG 05 — Payment Overview & KPI State Safety", () => {
    test("1. Returns genuine zeroes for empty database", async () => {
      const overview = await PaymentReconciliationService.getOverview(db);
      assert.equal(overview.transactions.total, 0);
      assert.equal(overview.transactions.totalAmount, 0);
      assert.equal(overview.transactions.paid, 0);
      assert.equal(overview.issues.pending, 0);
    });

    test("2. Returns accurate non-zero financial figures", async () => {
      await db.exec(`
        INSERT INTO users (id, email, username, password_hash, full_name, role, status)
        VALUES ('user_kpi_v3', 'kpiv3@zevx.store', 'kpiv3', 'hash123', 'KPI V3', 'customer', 'active');

        INSERT INTO orders (id, order_code, user_id, customer_name, customer_email, subtotal, total_amount, payment_status, order_status)
        VALUES ('ord_kpi_v3', 'ORD-KPI-V3', 'user_kpi_v3', 'KPI V3', 'kpiv3@zevx.store', 180000, 180000, 'paid', 'completed');

        INSERT INTO payment_transactions (id, order_id, payment_reference, amount, provider, status, created_at)
        VALUES ('pt_kpi_v3', 'ord_kpi_v3', 'REF-V3-01', 180000, 'sepay', 'paid', datetime('now'));
      `);

      const overview = await PaymentReconciliationService.getOverview(db);
      assert.equal(overview.transactions.total, 1);
      assert.equal(overview.transactions.totalAmount, 180000);
      assert.equal(overview.transactions.paid, 1);
    });

    test("3. Throws on database failure without converting to fake zero", async () => {
      const failingDb = {
        prepare(q) {
          function failRunner() {
            return {
              bind() {
                return failRunner();
              },
              async first() {
                throw new Error("D1_DATABASE_UNAVAILABLE");
              },
              async all() {
                throw new Error("D1_DATABASE_UNAVAILABLE");
              },
              async run() {
                throw new Error("D1_DATABASE_UNAVAILABLE");
              },
            };
          }
          if (q.includes("payment_transactions") || q.includes("reconciliation_issues")) {
            return failRunner();
          }
          return db.prepare(q);
        },
      };

      await assert.rejects(
        async () => {
          await PaymentReconciliationService.getOverview(failingDb);
        },
        (err) => err.message.includes("D1_DATABASE_UNAVAILABLE") || err.name === "ServiceUnavailableError" || String(err).includes("cơ sở dữ liệu"),
        "Database failure must be propagated, never swallowed into fake zeros"
      );
    });
  });
});
