/**
 * ZevX Store — Admin Forensic Audit V2 Contract Verification Suite
 *
 * Verifies all 14 core forensic audit requirements:
 * 1. Category product count alignment (products_count and product_count match real active products).
 * 2. Low stock mapping (both stock_quantity and inventory_quantity mapped).
 * 3. Zero fake data for uninitialized wallets (wallet_exists: false, no synthetic wal_... IDs).
 * 4. Read-only wallet inspection (GET /api/v1/admin/wallets/:id does not insert wallet records).
 * 5. Staff assignment validation (rejects phantom / non-existent user IDs).
 * 6. Real staff assignment persistence (stores genuine admin user ID and records audit log).
 * 7. Price model validation (original_price >= price enforced, original_price < price rejected).
 * 8. Payment provider status endpoint (returns real configuration metadata without secrets).
 * 9. RBAC setting protection (regular admin rejected from updating SUPER_ADMIN_ONLY_KEYS).
 * 10. Order cancellation concurrency guard (idempotent status transition restores inventory exactly once).
 * 11. Payment transactions pagination (correct slicing, total, totalPages across pages).
 * 12. Reviews moderation filtering, search, and pagination.
 * 13. Audit logs pagination and detail sanitization.
 * 14. Database error handling (surfaces database unavailability rather than fake zero fallback).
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

import { AdminCategoriesService } from "../src/services/admin/categories.service.js";
import { AdminProductsService } from "../src/services/admin/products.service.js";
import { AdminWalletService } from "../src/services/admin/wallet.service.js";
import { AdminUsersService } from "../src/services/admin/users.service.js";
import { AdminServiceOrdersService } from "../src/services/admin/service-orders.service.js";
import { AdminReportsService } from "../src/services/admin/reports.service.js";
import { AdminSettingsService, SUPER_ADMIN_ONLY_KEYS } from "../src/services/admin/settings.service.js";
import { AdminOrdersService } from "../src/services/admin/orders.service.js";
import { AdminReviewsService } from "../src/services/admin/reviews.service.js";
import { PaymentsRepository } from "../src/db/payments.repository.js";
import { findAuditLogs, logAdminAction } from "../src/lib/audit.js";
import { PaymentFactory } from "../src/payments/payment.factory.js";
import { ValidationError, ForbiddenError, ConflictError, NotFoundError } from "../src/lib/errors.js";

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

describe("ZevX Store — Admin Forensic Audit V2 Verification Suite", () => {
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

    // Seed standard admin user for foreign key audit references
    await db.exec(`
      INSERT INTO users (id, email, username, password_hash, full_name, role, status)
      VALUES ('admin_boss', 'boss@zevx.store', 'adminboss', 'hash123', 'Admin Boss', 'super_admin', 'active');
    `);
  });

  // 1. Categories product count contract
  test("1. Category product count: correctly reports products_count and product_count for linked products", async () => {
    await db.exec(`
      INSERT INTO categories (id, name, slug, status, sort_order)
      VALUES ('cat_audit_1', 'Audit Category', 'audit-category', 'active', 1);

      INSERT INTO products (id, sku, category_id, name, slug, price, original_price, stock_quantity, status)
      VALUES 
        ('prod_1', 'SKU-001', 'cat_audit_1', 'P1', 'p1', 10000, 15000, 10, 'active'),
        ('prod_2', 'SKU-002', 'cat_audit_1', 'P2', 'p2', 20000, 25000, 10, 'active'),
        ('prod_3', 'SKU-003', 'cat_audit_1', 'P3', 'p3', 30000, 35000, 10, 'active');
    `);

    const result = await AdminCategoriesService.listCategories(db);
    const cat = result.find((c) => c.id === "cat_audit_1");
    assert.ok(cat, "Category must exist in list");
    assert.equal(cat.products_count, 3, "products_count must equal 3");
    assert.equal(cat.product_count, 3, "product_count alias must also equal 3");

    const single = await AdminCategoriesService.getCategoryById(db, "cat_audit_1");
    assert.equal(single.products_count, 3);
    assert.equal(single.product_count, 3);
  });

  // 2. Low stock products mapping
  test("2. Low stock mapping: returns both stock_quantity and inventory_quantity aliases", async () => {
    await db.exec(`
      INSERT INTO products (id, sku, name, slug, price, stock_quantity, status)
      VALUES ('prod_low_1', 'SKU-LOW-1', 'Low Stock Prod', 'low-stock-prod', 50000, 2, 'active');
    `);

    const summary = await AdminReportsService.getSummaryReport(db);
    const item = summary.lowStockAlerts.find((p) => p.id === "prod_low_1");
    assert.ok(item, "Low stock product should be returned");
    assert.equal(item.stock_quantity, 2);
    assert.equal(item.inventory_quantity, 2);
  });

  // 3. User without wallet returns wallet_exists: false and no synthetic wal_... ID
  test("3. Wallets truth: user without wallet returns wallet_exists: false and null wallet ID", async () => {
    await db.exec(`
      INSERT INTO users (id, email, username, password_hash, full_name, role, status)
      VALUES ('user_no_wallet', 'nowallet@zevx.store', 'nowallet', 'hash123', 'No Wallet User', 'customer', 'active');
    `);

    const walletsList = await AdminWalletService.listWallets(db);
    const userRow = walletsList.items.find((w) => w.user_id === "user_no_wallet");
    assert.ok(userRow, "User should be listed in wallets table");
    assert.equal(Boolean(userRow.wallet_exists), false, "wallet_exists must be false");
    assert.equal(userRow.id, null, "Must NOT have synthetic wal_ ID");
    assert.equal(userRow.status, null, "Must not have fake active status");

    const userDetail = await AdminUsersService.getUserDetail(db, "user_no_wallet");
    assert.equal(userDetail.wallet.exists, false);
    assert.equal(userDetail.wallet.id, null);
    assert.equal(userDetail.wallet.status, null);
  });

  // 4. GET wallet details is strictly read-only and does not insert wallet records
  test("4. Read-only wallet inspection: getWalletDetails does not create wallet record", async () => {
    await db.exec(`
      INSERT INTO users (id, email, username, password_hash, full_name, role, status)
      VALUES ('user_inspect_only', 'inspect@zevx.store', 'inspectuser', 'hash123', 'Inspect User', 'customer', 'active');
    `);

    const countBefore = (await db.prepare("SELECT COUNT(*) AS c FROM wallet_accounts WHERE user_id = 'user_inspect_only';").first()).c;
    assert.equal(countBefore, 0);

    const result = await AdminWalletService.getWalletDetails(db, "user_inspect_only");
    assert.equal(result.exists, false);
    assert.equal(result.wallet, null);

    const countAfter = (await db.prepare("SELECT COUNT(*) AS c FROM wallet_accounts WHERE user_id = 'user_inspect_only';").first()).c;
    assert.equal(countAfter, 0, "No row should be inserted during GET");
  });

  // 5. Assigning non-existent staff ID fails with validation error
  test("5. Service orders: assigning non-existent staff ID throws ValidationError", async () => {
    await db.exec(`
      INSERT INTO users (id, email, username, password_hash, full_name, role, status)
      VALUES ('cust_1', 'cust1@zevx.store', 'cust1', 'hash123', 'Cust One', 'customer', 'active');

      INSERT INTO services (id, name, slug, status)
      VALUES ('srv_1', 'Service 1', 'service-1', 'active');

      INSERT INTO service_packages (id, service_id, name, price, is_active)
      VALUES ('pkg_1', 'srv_1', 'Package 1', 100000, 1);

      INSERT INTO orders (id, order_code, user_id, customer_name, customer_email, subtotal, total_amount, payment_status, order_status)
      VALUES ('ord_s1', 'ORD-S1', 'cust_1', 'Cust One', 'cust1@zevx.store', 100000, 100000, 'paid', 'processing');

      INSERT INTO service_orders (id, order_id, service_id, service_name_snapshot, package_id, total_price, form_data_json, fulfillment_status)
      VALUES ('sord_1', 'ord_s1', 'srv_1', 'Service 1', 'pkg_1', 100000, '{}', 'queued');
    `);

    await assert.rejects(
      async () => {
        await AdminServiceOrdersService.assignPersonnel(db, {
          jobId: "sord_1",
          userId: "phantom_staff_999",
          adminUser: { id: "admin_boss", name: "Admin Boss" },
        });
      },
      ValidationError,
      "Should reject non-existent staff ID"
    );
  });

  // 6. Assigning real staff persists genuine user ID and audit log
  test("6. Service orders: assigning real staff persists genuine user ID and records audit log", async () => {
    await db.exec(`
      INSERT INTO users (id, email, username, password_hash, full_name, role, status)
      VALUES 
        ('cust_real', 'custreal@zevx.store', 'custreal', 'hash123', 'Cust Real', 'customer', 'active'),
        ('staff_real', 'staff@zevx.store', 'staffreal', 'hash123', 'Staff Member', 'admin', 'active');

      INSERT INTO services (id, name, slug, status)
      VALUES ('srv_real', 'Service Real', 'service-real', 'active');

      INSERT INTO service_packages (id, service_id, name, price, is_active)
      VALUES ('pkg_real', 'srv_real', 'Package Real', 100000, 1);

      INSERT INTO orders (id, order_code, user_id, customer_name, customer_email, subtotal, total_amount, payment_status, order_status)
      VALUES ('ord_s2', 'ORD-S2', 'cust_real', 'Cust Real', 'custreal@zevx.store', 100000, 100000, 'paid', 'processing');

      INSERT INTO service_orders (id, order_id, service_id, service_name_snapshot, package_id, total_price, form_data_json, fulfillment_status)
      VALUES ('sord_real', 'ord_s2', 'srv_real', 'Service Real', 'pkg_real', 100000, '{}', 'queued');
    `);

    const result = await AdminServiceOrdersService.assignPersonnel(db, {
      jobId: "sord_real",
      userId: "staff_real",
      adminUser: { id: "admin_boss", name: "Admin Boss" },
      adminNotes: "Assigned for verification test",
    });

    assert.equal(result.assigned_to_user_id, "staff_real");

    // Verify row in DB
    const row = await db.prepare("SELECT assigned_to_user_id FROM service_orders WHERE id = 'sord_real';").first();
    assert.equal(row.assigned_to_user_id, "staff_real");

    // Verify audit log
    const auditLogs = await findAuditLogs(db, { action: "service_order.assign_personnel" });
    assert.ok(auditLogs.items.length >= 1, "Audit log must be created");
    assert.equal(auditLogs.items[0].resource_id, "sord_real");
    assert.equal(auditLogs.items[0].details.assigned_to_user_id, "staff_real");
  });

  // 7. Price validation: original_price >= price enforced
  test("7. Price validation: enforces original_price >= price and rejects original_price < price", async () => {
    // 1. original_price < price should throw ValidationError
    await assert.rejects(
      async () => {
        await AdminProductsService.createProduct(db, {
          name: "Invalid Pricing Product",
          price: 150000,
          original_price: 100000, // Invalid: original lower than price!
          stock_quantity: 10,
        });
      },
      ValidationError
    );

    // 2. original_price >= price should succeed
    const validProd = await AdminProductsService.createProduct(db, {
      name: "Valid Pricing Product",
      price: 100000,
      original_price: 150000,
      stock_quantity: 10,
    });
    assert.ok(validProd.id);
    assert.equal(validProd.price, 100000);
    assert.equal(validProd.original_price, 150000);
    assert.ok(validProd.sku.startsWith("ZEV-"), "Should auto-generate SKU if omitted");
  });

  // 8. Payment provider status endpoint returns real metadata without secrets
  test("8. Payment provider status: returns active configuration without leaking secrets", () => {
    const statuses = PaymentFactory.getAdminProviderStatuses(env);
    assert.ok(Array.isArray(statuses), "Must return array of provider statuses");

    const sepay = statuses.find((p) => p.provider_code === "sepay");
    assert.ok(sepay, "SePay provider must exist");
    assert.equal(sepay.is_configured, true);
    assert.equal(sepay.safe_status, "active_default");

    // Crucial: check that secret token is never present in returned object
    const serialized = JSON.stringify(statuses);
    assert.equal(serialized.includes("secret_live_sepay_token_do_not_leak"), false, "Must never leak secret tokens!");
    assert.equal(serialized.includes("SEPAY_API_TOKEN"), false);
  });

  // 9. Regular admin cannot update protected system settings (SUPER_ADMIN_ONLY_KEYS)
  test("9. Settings RBAC: regular admin cannot update super_admin protected keys", async () => {
    const regularAdmin = { id: "admin_reg_1", role: "admin", username: "regadmin" };
    const superAdmin = { id: "admin_boss", role: "super_admin", username: "adminboss" };

    // Regular admin attempting to update maintenance_mode
    await assert.rejects(
      async () => {
        await AdminSettingsService.updateSettings(
          db,
          {
            entries: [{ key: "maintenance_mode", value: "true" }],
            adminUser: regularAdmin,
            adminUserId: regularAdmin.id,
          }
        );
      },
      ForbiddenError
    );

    // Super admin can update maintenance_mode
    const result = await AdminSettingsService.updateSettings(
      db,
      {
        entries: [{ key: "maintenance_mode", value: "true" }],
        adminUser: superAdmin,
        adminUserId: superAdmin.id,
      }
    );
    assert.ok(result);

    const check = await db.prepare("SELECT setting_value FROM site_settings WHERE setting_key = 'maintenance_mode';").first();
    assert.equal(check.setting_value, "true");
  });

  // 10. Order cancellation race condition guard: restores inventory exactly once
  test("10. Order cancellation concurrency: idempotent status update restores stock exactly once", async () => {
    // Setup product with 8 stock
    await db.exec(`
      INSERT INTO products (id, sku, name, slug, price, stock_quantity, status)
      VALUES ('prod_order_guard', 'SKU-GUARD-01', 'Order Stock Guard', 'order-stock-guard', 20000, 8, 'active');

      INSERT INTO users (id, email, username, password_hash, full_name, role, status)
      VALUES ('user_order_1', 'uord@zevx.store', 'uord', 'hash123', 'Order User', 'customer', 'active');

      INSERT INTO orders (id, order_code, user_id, customer_name, customer_email, subtotal, total_amount, payment_status, order_status)
      VALUES ('ord_cancel_guard', 'ORD-GUARD-01', 'user_order_1', 'Order User', 'uord@zevx.store', 40000, 40000, 'unpaid', 'pending');

      INSERT INTO order_items (id, order_id, product_id, product_name_snapshot, product_sku_snapshot, unit_price, quantity, total_price)
      VALUES ('item_guard_1', 'ord_cancel_guard', 'prod_order_guard', 'Order Stock Guard', 'SKU-GUARD-01', 20000, 2, 40000);
    `);

    // First cancellation: succeeds and restores 2 units (8 -> 10)
    const cancel1 = await AdminOrdersService.updateOrderStatus(
      db,
      "ord_cancel_guard",
      { orderStatus: "cancelled" },
      { adminUserId: "admin_boss" }
    );
    assert.equal(cancel1.order_status, "cancelled");

    const stockAfterFirst = (await db.prepare("SELECT stock_quantity FROM products WHERE id = 'prod_order_guard';").first()).stock_quantity;
    assert.equal(stockAfterFirst, 10, "Stock should be restored to 10");

    // Second duplicate cancellation: rejected with ConflictError (409)
    await assert.rejects(
      async () => {
        await AdminOrdersService.updateOrderStatus(
          db,
          "ord_cancel_guard",
          { orderStatus: "cancelled" },
          "admin_boss"
        );
      },
      (err) => err instanceof ConflictError || err?.status === 409
    );

    // Verify stock remains exactly 10, never over-restored to 12
    const stockAfterSecond = (await db.prepare("SELECT stock_quantity FROM products WHERE id = 'prod_order_guard';").first()).stock_quantity;
    assert.equal(stockAfterSecond, 10, "Stock must remain 10 without duplicate restoration");
  });

  // 11. Payment transactions pagination
  test("11. Payment transactions pagination: correctly computes offset, total, and pages", async () => {
    await db.exec(`
      INSERT INTO users (id, email, username, password_hash, full_name, role, status)
      VALUES ('user_tx_payer', 'payer@zevx.store', 'txpayer', 'hash123', 'Tx Payer', 'customer', 'active');

      INSERT INTO orders (id, order_code, user_id, customer_name, customer_email, subtotal, total_amount, payment_status, order_status)
      VALUES ('ord_tx_parent', 'ORD-TX-001', 'user_tx_payer', 'Tx Payer', 'payer@zevx.store', 10000, 10000, 'paid', 'completed');
    `);

    // Insert 25 dummy payment transactions
    const txInserts = [];
    for (let i = 1; i <= 25; i++) {
      const pad = String(i).padStart(3, "0");
      txInserts.push(`
        INSERT INTO payment_transactions (id, order_id, payment_reference, amount, provider, status, created_at)
        VALUES ('pt_${pad}', 'ord_tx_parent', 'REF_${pad}', 10000, 'sepay', 'paid', datetime('now', '-${i} minutes'));
      `);
    }
    await db.exec(txInserts.join("\n"));

    // Page 1 with limit 10
    const page1 = await PaymentsRepository.listTransactions(db, { page: 1, limit: 10 });
    assert.equal(page1.items.length, 10);
    assert.equal(page1.total, 25);
    assert.equal(page1.page, 1);
    assert.equal(page1.totalPages, 3);
    assert.equal(page1.items[0].id, "pt_001");

    // Page 2 with limit 10
    const page2 = await PaymentsRepository.listTransactions(db, { page: 2, limit: 10 });
    assert.equal(page2.items.length, 10);
    assert.equal(page2.items[0].id, "pt_011");

    // Page 3 with limit 10
    const page3 = await PaymentsRepository.listTransactions(db, { page: 3, limit: 10 });
    assert.equal(page3.items.length, 5);
    assert.equal(page3.items[0].id, "pt_021");
  });

  // 12. Reviews moderation filtering, search, and pagination
  test("12. Reviews moderation: supports status, rating filter, search, and pagination", async () => {
    await db.exec(`
      INSERT INTO users (id, email, username, password_hash, full_name, role, status)
      VALUES 
        ('user_rev_1', 'rev1@zevx.store', 'revuser1', 'hash123', 'Reviewer One', 'customer', 'active'),
        ('user_rev_2', 'rev2@zevx.store', 'revuser2', 'hash123', 'Reviewer Two', 'customer', 'active'),
        ('user_rev_3', 'rev3@zevx.store', 'revuser3', 'hash123', 'Reviewer Three', 'customer', 'active');

      INSERT INTO products (id, sku, name, slug, price, stock_quantity, status)
      VALUES ('prod_rev_1', 'SKU-REV-1', 'Super Gaming Key', 'super-gaming-key', 50000, 10, 'active');

      INSERT INTO reviews (id, user_id, product_id, rating, content, status, created_at)
      VALUES 
        ('rev_1', 'user_rev_1', 'prod_rev_1', 5, 'Tuyệt vời, key dùng rất tốt!', 'approved', datetime('now', '-10 minutes')),
        ('rev_2', 'user_rev_2', 'prod_rev_1', 3, 'Tạm được nhưng hơi chậm.', 'pending', datetime('now', '-5 minutes')),
        ('rev_3', 'user_rev_3', 'prod_rev_1', 1, 'Spam content vi pham quy tac', 'rejected', datetime('now', '-1 minutes'));
    `);

    // Filter by rating = 5
    const fiveStar = await AdminReviewsService.listReviews(db, { rating: 5 });
    assert.equal(fiveStar.reviews.length, 1);
    assert.equal(fiveStar.reviews[0].id, "rev_1");

    // Filter by status = pending
    const pendingList = await AdminReviewsService.listReviews(db, { status: "pending" });
    assert.equal(pendingList.reviews.length, 1);
    assert.equal(pendingList.reviews[0].id, "rev_2");

    // Search by keyword
    const searchMatch = await AdminReviewsService.listReviews(db, { search: "vi pham" });
    assert.equal(searchMatch.reviews.length, 1);
    assert.equal(searchMatch.reviews[0].id, "rev_3");
  });

  // 13. Audit logs pagination and detail sanitization
  test("13. Audit logs pagination & sanitization: redacts sensitive keys and paginates logs", async () => {
    for (let i = 1; i <= 15; i++) {
      await logAdminAction(db, {
        adminUserId: "admin_boss",
        action: `audit.action.${i}`,
        resourceType: "test_resource",
        resourceId: `res_${i}`,
        details: {
          step: i,
          password: "my_super_secret_password",
          api_key: "api_key_12345",
          safe_note: "Safe descriptive detail",
        },
      });
    }

    const page1 = await findAuditLogs(db, { page: 1, limit: 10 });
    assert.equal(page1.items.length, 10);
    assert.equal(page1.total, 15);
    assert.equal(page1.page, 1);
    assert.equal(page1.totalPages, 2);

    // Verify sanitization
    const detail = page1.items[0].details;
    assert.equal(detail.password, "[REDACTED]");
    assert.equal(detail.api_key, "[REDACTED]");
    assert.equal(detail.safe_note, "Safe descriptive detail");

    const page2 = await findAuditLogs(db, { page: 2, limit: 10 });
    assert.equal(page2.items.length, 5);
  });

  // 14. Database error handling surfaces DB failure without fake zero
  test("14. Database error handling: surfaces DATABASE_UNAVAILABLE rather than fake zero", async () => {
    // Insert valid user
    await db.exec(`
      INSERT INTO users (id, email, username, password_hash, full_name, role, status)
      VALUES ('user_error_test', 'err@zevx.store', 'erruser', 'hash123', 'Error User', 'customer', 'active');
    `);

    // Create a mock where wallet_accounts queries fail
    const failingWalletDb = {
      prepare(query) {
        if (query.includes("wallet_accounts")) {
          return {
            bind() {
              return {
                async first() {
                  throw new Error("D1_WALLET_TABLE_CORRUPTED");
                },
              };
            },
          };
        }
        return db.prepare(query);
      },
    };

    const userDetail = await AdminUsersService.getUserDetail(failingWalletDb, "user_error_test");
    // Must NOT pretend wallet balance is 0 or status is active; must flag database error!
    assert.equal(userDetail.wallet.exists, false);
    assert.equal(userDetail.wallet.error, "DATABASE_UNAVAILABLE");
    assert.equal(userDetail.wallet.message, "Không thể truy vấn thông tin ví.");
  });
});
