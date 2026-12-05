/**
 * ZevX Store — Comprehensive Test Suite for:
 * - Feature A: Automatic License Key Inventory (key_pool)
 * - Feature B: Financial Net Revenue Reset (dashboard_net_resets)
 * - Feature C: Blind Box Random Download System (blindbox_pool)
 *
 * File: tests/features-key-pool-net-reset-blindbox.test.js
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
import { InventoryCryptoService } from "../src/services/inventory-crypto.service.js";
import { KeyInventoryRepository } from "../src/db/key-inventory.repository.js";
import { AdminKeyInventoryService, parseRawKeyLines } from "../src/services/admin/key-inventory.service.js";
import { BlindBoxRepository } from "../src/db/blindbox.repository.js";
import { AdminBlindBoxService, parseRawUrlLines } from "../src/services/admin/blindbox.service.js";
import { AdminNetResetService } from "../src/services/admin/net-reset.service.js";
import { AdminDashboardService } from "../src/services/admin/dashboard.service.js";
import { ProductsRepository } from "../src/db/products.repository.js";
import { AdminProductsService } from "../src/services/admin/products.service.js";
import { OrdersRepository } from "../src/db/orders.repository.js";
import { OrderService } from "../src/services/order.service.js";
import { PaymentService } from "../src/services/payment.service.js";
import { AdminOrdersService } from "../src/services/admin/orders.service.js";
import { WalletService } from "../src/services/wallet.service.js";
import { generateId, sha256 } from "../src/lib/crypto.js";
import {
  ValidationError,
  ConflictError,
  ForbiddenError,
  UnauthorizedError,
  NotFoundError,
  ServiceUnavailableError,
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

describe("Feature Suite: Key Pool, Net Reset & Blind Box Pool", () => {
  let db;
  let mockEnv;
  let superAdmin;
  let regularAdmin;
  let testUser;
  let keyProduct;
  let blindboxProduct;
  let staticProduct;

  before(async () => {
    db = createMockD1();
    mockEnv = {
      DB: db,
      KEY_ENCRYPTION_KEY: TEST_SECRET,
    };

    // Create super_admin
    const pwHash = await sha256("AdminSecret123!");
    superAdmin = {
      id: "usr_superadmin",
      username: "superadmin",
      email: "superadmin@zevx.store",
      role: "super_admin",
      status: "active",
      password_hash: pwHash,
      full_name: "Super Administrator",
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    await db.prepare(
      "INSERT INTO users (id, username, email, role, status, password_hash, full_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?);"
    ).bind(
      superAdmin.id, superAdmin.username, superAdmin.email, superAdmin.role,
      superAdmin.status, superAdmin.password_hash, superAdmin.full_name,
      superAdmin.created_at, superAdmin.updated_at
    ).run();

    // Create regular admin
    regularAdmin = {
      id: "usr_regularadmin",
      username: "admin1",
      email: "admin1@zevx.store",
      role: "admin",
      status: "active",
      password_hash: pwHash,
      full_name: "Regular Admin",
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    await db.prepare(
      "INSERT INTO users (id, username, email, role, status, password_hash, full_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?);"
    ).bind(
      regularAdmin.id, regularAdmin.username, regularAdmin.email, regularAdmin.role,
      regularAdmin.status, regularAdmin.password_hash, regularAdmin.full_name,
      regularAdmin.created_at, regularAdmin.updated_at
    ).run();

    // Create test user
    testUser = {
      id: "usr_customer1",
      username: "customer1",
      email: "customer1@gmail.com",
      role: "customer",
      status: "active",
      password_hash: pwHash,
      full_name: "Customer One",
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    await db.prepare(
      "INSERT INTO users (id, username, email, role, status, password_hash, full_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?);"
    ).bind(
      testUser.id, testUser.username, testUser.email, testUser.role,
      testUser.status, testUser.password_hash, testUser.full_name,
      testUser.created_at, testUser.updated_at
    ).run();

    // Create products
    const now = new Date().toISOString();
    keyProduct = {
      id: "prod_key_sample",
      slug: "windows-11-pro-license",
      name: "Windows 11 Pro Key",
      sku: "WIN-11-PRO",
      product_type: "digital",
      delivery_mode: "key_pool",
      price: 250000,
      stock_quantity: 0,
      status: "active",
      created_at: now,
      updated_at: now,
    };
    await db.prepare(`
      INSERT INTO products (id, slug, name, sku, product_type, delivery_mode, price, stock_quantity, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
    `).bind(
      keyProduct.id, keyProduct.slug, keyProduct.name, keyProduct.sku,
      keyProduct.product_type, keyProduct.delivery_mode, keyProduct.price,
      keyProduct.stock_quantity, keyProduct.status, keyProduct.created_at, keyProduct.updated_at
    ).run();

    blindboxProduct = {
      id: "prod_blindbox_sample",
      slug: "mystery-steam-random-key",
      name: "Túi Mù Game AAA Bí Ẩn",
      sku: "BLIND-AAA",
      product_type: "digital",
      delivery_mode: "blindbox_pool",
      price: 99000,
      stock_quantity: 0,
      status: "active",
      created_at: now,
      updated_at: now,
    };
    await db.prepare(`
      INSERT INTO products (id, slug, name, sku, product_type, delivery_mode, price, stock_quantity, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
    `).bind(
      blindboxProduct.id, blindboxProduct.slug, blindboxProduct.name, blindboxProduct.sku,
      blindboxProduct.product_type, blindboxProduct.delivery_mode, blindboxProduct.price,
      blindboxProduct.stock_quantity, blindboxProduct.status, blindboxProduct.created_at, blindboxProduct.updated_at
    ).run();

    staticProduct = {
      id: "prod_static_sample",
      slug: "ebook-course-python",
      name: "Khóa học Python Toàn Diện",
      sku: "EB-PY-01",
      product_type: "digital",
      delivery_mode: "static",
      price: 150000,
      stock_quantity: 100,
      status: "active",
      created_at: now,
      updated_at: now,
    };
    await db.prepare(`
      INSERT INTO products (id, slug, name, sku, product_type, delivery_mode, price, stock_quantity, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
    `).bind(
      staticProduct.id, staticProduct.slug, staticProduct.name, staticProduct.sku,
      staticProduct.product_type, staticProduct.delivery_mode, staticProduct.price,
      staticProduct.stock_quantity, staticProduct.status, staticProduct.created_at, staticProduct.updated_at
    ).run();

    await db.prepare(`
      INSERT INTO product_deliveries (product_id, delivery_content, updated_at)
      VALUES (?, ?, ?);
    `).bind(staticProduct.id, "https://drive.google.com/file/d/python-course", now).run();
  });

  // =========================================================================
  // PART A: KEY POOL IMPORT & ENCRYPTION
  // =========================================================================
  describe("PART A: Key Pool Import & Storage Security", () => {
    test("A1. Web Crypto AES-256-GCM encryption & fail-closed tampering check", async () => {
      const rawKey = "WIN11-ABCD-1234-EFGH-5678";
      const { ciphertext, iv, fingerprint } = await InventoryCryptoService.encrypt(mockEnv, rawKey);

      assert.ok(ciphertext && ciphertext.length > 0);
      assert.ok(iv && iv.length > 0);
      assert.ok(fingerprint && fingerprint.length === 64);
      assert.notEqual(ciphertext, rawKey);

      // Decrypt
      const decrypted = await InventoryCryptoService.decrypt(mockEnv, ciphertext, iv);
      assert.equal(decrypted, rawKey);

      // Missing KEY_ENCRYPTION_KEY fails closed
      await assert.rejects(
        async () => {
          await InventoryCryptoService.encrypt({}, rawKey);
        },
        (err) => err instanceof ServiceUnavailableError || err.code === "KEY_ENCRYPTION_KEY_MISSING"
      );

      // Tampered ciphertext fails closed
      const tamperedCiphertext = ciphertext.slice(0, -4) + "AAAA";
      await assert.rejects(
        async () => {
          await InventoryCryptoService.decrypt(mockEnv, tamperedCiphertext, iv);
        },
        (err) => err instanceof ValidationError
      );
    });

    test("A2. Line parser handles CRLF, LF, whitespace trimming, and preserves key casing", () => {
      const rawText = "  KEY-aaa-1111  \r\n\r\n  KEY-BBB-2222\n   \nKEY-cCc-3333   ";
      const parsed = parseRawKeyLines(rawText);

      assert.equal(parsed.uniqueLines.length, 3);
      assert.equal(parsed.uniqueLines[0], "KEY-aaa-1111");
      assert.equal(parsed.uniqueLines[1], "KEY-BBB-2222");
      assert.equal(parsed.uniqueLines[2], "KEY-cCc-3333");
    });

    test("A3. Preview detect batch duplicates and existing DB keys", async () => {
      const previewText = "KEY-01\r\nKEY-02\r\nKEY-01\r\n\r\n   KEY-03   ";
      const preview = await AdminKeyInventoryService.previewImport(db, {
        productId: keyProduct.id,
        rawText: previewText,
        env: mockEnv,
      });

      assert.equal(preview.total_lines, 5);
      assert.equal(preview.valid_count, 4);
      assert.equal(preview.empty_lines, 1);
      assert.equal(preview.batch_duplicates, 1);
      assert.equal(preview.db_duplicates, 0);
      assert.equal(preview.net_new_count, 3);
    });

    test("A4. Bulk import 10 keys: encrypts, inserts, and syncs stock count", async () => {
      const tenKeys = Array.from({ length: 10 }, (_, i) => `KEY-SERIES-A-${String(i + 1).padStart(3, "0")}`).join("\r\n");
      const importRes = await AdminKeyInventoryService.importKeys(db, {
        productId: keyProduct.id,
        rawText: tenKeys,
        adminUserId: superAdmin.id,
        idempotencyKey: "test_import_batch_1",
        env: mockEnv,
      });

      assert.equal(importRes.added_count, 10);
      assert.equal(importRes.duplicate_count, 0);
      assert.equal(importRes.available_stock, 10);

      // Verify product stock_quantity is synchronized to 10
      const prod = await ProductsRepository.findById(db, keyProduct.id);
      assert.equal(prod.stock_quantity, 10);
      assert.equal(prod.status, "active");

      // Verify DB stores ciphertext, never plaintext
      const rows = await db.prepare("SELECT * FROM product_key_inventory WHERE product_id = ?;").bind(keyProduct.id).all();
      assert.equal(rows.results.length, 10);
      for (const r of rows.results) {
        assert.ok(r.key_ciphertext && !r.key_ciphertext.startsWith("KEY-SERIES-A"));
        assert.equal(r.status, "available");
      }
    });

    test("A5. Re-importing duplicate keys skips duplicates", async () => {
      const mixText = "KEY-SERIES-A-001\r\nKEY-SERIES-A-002\r\nKEY-SERIES-NEW-999";
      const res = await AdminKeyInventoryService.importKeys(db, {
        productId: keyProduct.id,
        rawText: mixText,
        adminUserId: superAdmin.id,
        idempotencyKey: "test_import_batch_2",
        env: mockEnv,
      });

      assert.equal(res.added_count, 1);
      assert.equal(res.duplicate_count, 2);
      assert.equal(res.available_stock, 11);
    });

    test("A6. Replaying import with same idempotencyKey returns cached result", async () => {
      const res = await AdminKeyInventoryService.importKeys(db, {
        productId: keyProduct.id,
        rawText: "KEY-WHATEVER",
        adminUserId: superAdmin.id,
        idempotencyKey: "test_import_batch_2",
        env: mockEnv,
      });

      assert.equal(res.idempotent_replay, true);
      assert.equal(res.added_count, 1);
    });

    test("A7. Importing >500 keys in a single batch is rejected", async () => {
      const hugeText = Array.from({ length: 501 }, (_, i) => `OVERFLOW-KEY-${i}`).join("\n");
      await assert.rejects(
        async () => {
          await AdminKeyInventoryService.importKeys(db, {
            productId: keyProduct.id,
            rawText: hugeText,
            adminUserId: superAdmin.id,
            env: mockEnv,
          });
        },
        (err) => Boolean(err?.message && err.message.includes("500"))
      );
    });

    test("A8. Voiding an available key updates status and reduces available stock", async () => {
      const availableKey = await db.prepare(
        "SELECT id FROM product_key_inventory WHERE product_id = ? AND status = 'available' LIMIT 1;"
      ).bind(keyProduct.id).first();

      const voidRes = await AdminKeyInventoryService.voidKeys(db, {
        productId: keyProduct.id,
        keyIds: [availableKey.id],
        reason: "Defective key test",
        adminUserId: superAdmin.id,
      });
      assert.equal(voidRes.voidedCount, 1);
      assert.equal(voidRes.newAvailableStock, 10);

      const updatedKey = await db.prepare("SELECT status FROM product_key_inventory WHERE id = ?;").bind(availableKey.id).first();
      assert.equal(updatedKey.status, "void");
    });

    test("A9. Manual inventory adjustment blocked for key_pool products", async () => {
      await assert.rejects(
        async () => {
          await AdminProductsService.adjustInventory(db, keyProduct.id, {
            delta: 5,
            reason: "Manual hack",
            actorId: superAdmin.id,
          });
        },
        (err) => err instanceof ValidationError && err.message.includes("không thể chỉnh sửa thủ công")
      );
    });
  });

  // =========================================================================
  // PART B: ORDER ALLOCATION & ATOMIC CONCURRENCY GUARD
  // =========================================================================
  describe("PART B: Key Allocation & CAS Concurrency Guard", () => {
    test("B1. Order for Qty 1 key product reserves 1 random key and transitions to reserved", async () => {
      const orderRes = await OrderService.createOrder(db, {
        customerName: "Buyer One",
        customerEmail: "buyer1@example.com",
        items: [{ productId: keyProduct.id, quantity: 1 }],
      });

      assert.ok(orderRes.order && orderRes.order.order_code);
      const order = orderRes.order;

      // Check reserved key
      const reservedKeys = await db.prepare(
        "SELECT * FROM product_key_inventory WHERE order_id = ? AND status = 'reserved';"
      ).bind(order.id).all();

      assert.equal(reservedKeys.results.length, 1);
      assert.ok(reservedKeys.results[0].reserved_at);
    });

    test("B2. Order for Qty 3 key product reserves exactly 3 distinct keys", async () => {
      const orderRes = await OrderService.createOrder(db, {
        customerName: "Buyer Three",
        customerEmail: "buyer3@example.com",
        items: [{ productId: keyProduct.id, quantity: 3 }],
      });

      const order = orderRes.order;
      const reservedKeys = await db.prepare(
        "SELECT * FROM product_key_inventory WHERE order_id = ? AND status = 'reserved';"
      ).bind(order.id).all();

      assert.equal(reservedKeys.results.length, 3);
      const uniqueIds = new Set(reservedKeys.results.map((k) => k.id));
      assert.equal(uniqueIds.size, 3);
    });

    test("B3. Out of stock guard: requesting more keys than available fails cleanly without orphans", async () => {
      const currentStock = await ProductsRepository.findById(db, keyProduct.id);
      const excessiveQty = currentStock.stock_quantity + 10;

      await assert.rejects(
        async () => {
          await OrderService.createOrder(db, {
            customerName: "Greedy Buyer",
            customerEmail: "greedy@example.com",
            items: [{ productId: keyProduct.id, quantity: excessiveQty }],
          });
        },
        (err) => err.code === "OUT_OF_STOCK" || err instanceof ValidationError
      );
    });
  });

  // =========================================================================
  // PART C: PAYMENT LIFECYCLE & KEY DELIVERY
  // =========================================================================
  describe("PART C: Payment Lifecycle & Key Delivery", () => {
    let testOrder;
    let testAccessToken;

    before(async () => {
      const extraKeys = Array.from({ length: 30 }, (_, i) => `KEY-SERIES-PARTC-${i + 1}`).join("\n");
      await AdminKeyInventoryService.importKeys(db, {
        productId: keyProduct.id,
        rawText: extraKeys,
        adminUserId: superAdmin.id,
        env: mockEnv,
      });
    });

    beforeEach(async () => {
      const res = await OrderService.createOrder(db, {
        customerName: "Delivery Buyer",
        customerEmail: "delivery_buyer@example.com",
        items: [{ productId: keyProduct.id, quantity: 2 }],
      });
      testOrder = res.order;
      testAccessToken = res.accessToken;
    });

    test("C1. Unpaid order: attachPaidDeliveries hides keys from customer and public views", async () => {
      const retrieved = await OrderService.getOrderByCode(db, testOrder.order_code, {
        accessToken: testAccessToken,
        env: mockEnv,
      });

      assert.equal(retrieved.payment_status, "unpaid");
      for (const item of retrieved.items) {
        assert.equal(item.delivery_content, undefined);
        assert.equal(item.delivered_keys, undefined);
      }
    });

    test("C2. Paid order: confirms payment, marks keys 'delivered', and reveals decrypted keys", async () => {
      // Confirm payment manually
      await AdminOrdersService.confirmManualPayment(
        db,
        testOrder.id,
        { paymentMethod: "vietqr", paymentReference: "REF-TEST-DELIVERY" },
        superAdmin.id
      );

      // Verify keys in DB transitioned from reserved to delivered
      const deliveredRows = await db.prepare(
        "SELECT * FROM product_key_inventory WHERE order_id = ? AND status = 'delivered';"
      ).bind(testOrder.id).all();
      assert.equal(deliveredRows.results.length, 2);
      assert.ok(deliveredRows.results[0].delivered_at);

      // Order lookup with token reveals decrypted keys
      const retrieved = await OrderService.getOrderByCode(db, testOrder.order_code, {
        accessToken: testAccessToken,
        env: mockEnv,
      });

      assert.equal(retrieved.payment_status, "paid");
      assert.ok(retrieved.paid_at);
      const keyItem = retrieved.items[0];
      assert.ok(Array.isArray(keyItem.delivered_keys));
      assert.equal(keyItem.delivered_keys.length, 2);
      assert.ok(keyItem.delivered_keys[0].startsWith("KEY-SERIES"));
      assert.ok(keyItem.delivery_content.includes("KEY-SERIES"));
    });

    test("C3. SQLite trigger prevents deletion of delivered keys", async () => {
      await AdminOrdersService.confirmManualPayment(
        db,
        testOrder.id,
        { paymentMethod: "vietqr", paymentReference: "REF-TEST-DELIVERY-C3" },
        superAdmin.id
      );

      const deliveredKey = await db.prepare(
        "SELECT id FROM product_key_inventory WHERE order_id = ? AND status = 'delivered' LIMIT 1;"
      ).bind(testOrder.id).first();

      assert.ok(deliveredKey);
      await assert.rejects(
        async () => {
          await db.prepare("DELETE FROM product_key_inventory WHERE id = ?;").bind(deliveredKey.id).run();
        },
        (err) => String(err?.message).includes("KEY_DELIVERY_PROTECTION") || String(err?.message).includes("Delivered")
      );
    });

    test("C4. Unpaid order cancellation releases reserved keys back to available", async () => {
      // Create new unpaid order
      const newOrderRes = await OrderService.createOrder(db, {
        customerName: "Cancel Buyer",
        customerEmail: "cancel_buyer@example.com",
        items: [{ productId: keyProduct.id, quantity: 1 }],
      });
      const orderToCancel = newOrderRes.order;

      // Verify 1 key reserved
      const reservedBefore = await db.prepare(
        "SELECT id FROM product_key_inventory WHERE order_id = ? AND status = 'reserved';"
      ).bind(orderToCancel.id).all();
      assert.equal(reservedBefore.results.length, 1);
      const reservedKeyId = reservedBefore.results[0].id;

      // Cancel order
      await AdminOrdersService.cancelOrder(db, orderToCancel.id, "Khách hàng hủy đơn", superAdmin.id);

      // Verify key is released back to available with null order_id
      const releasedKey = await db.prepare(
        "SELECT status, order_id, reserved_at FROM product_key_inventory WHERE id = ?;"
      ).bind(reservedKeyId).first();
      assert.equal(releasedKey.status, "available");
      assert.equal(releasedKey.order_id, null);
      assert.equal(releasedKey.reserved_at, null);
    });

    test("C5. Refunding a paid order preserves delivered keys (never resells used keys)", async () => {
      await AdminOrdersService.confirmManualPayment(
        db,
        testOrder.id,
        { paymentMethod: "vietqr", paymentReference: "REF-TEST-DELIVERY-C5" },
        superAdmin.id
      );

      await AdminOrdersService.refundOrder(
        db,
        testOrder.id,
        { reason: "Customer dissatisfaction", amount: testOrder.total_amount },
        superAdmin.id
      );

      const keysAfterRefund = await db.prepare(
        "SELECT status FROM product_key_inventory WHERE order_id = ?;"
      ).bind(testOrder.id).all();

      for (const k of keysAfterRefund.results) {
        assert.equal(k.status, "delivered"); // Must NOT be released back to available
      }
    });
  });

  // =========================================================================
  // PART D: FINANCIAL NET REVENUE RESET
  // =========================================================================
  describe("PART D: Financial Net Revenue Reset Milestone & Super Admin Gating", () => {
    test("D1. Regular admin is forbidden (403) from resetting Net", async () => {
      await assert.rejects(
        async () => {
          await AdminNetResetService.performNetReset(db, {
            adminUser: regularAdmin,
            reason: "Unauthorized attempt",
          });
        },
        (err) => err instanceof ForbiddenError && err.code === "FORBIDDEN"
      );
    });

    test("D2. Super admin resets Net: records milestone and recalculates Net KPI to 0", async () => {
      // Create a paid order so Net revenue is strictly positive before milestone
      const preOrder = await OrderService.createOrder(db, {
        customerName: "Pre Milestone Buyer",
        customerEmail: "pre_milestone@example.com",
        items: [{ productId: staticProduct.id, quantity: 2 }],
      });
      await AdminOrdersService.confirmManualPayment(
        db,
        preOrder.order.id,
        { paymentMethod: "vietqr", paymentReference: "REF-PRE-RESET-01" },
        superAdmin.id
      );

      // 1. Check overview KPIs before reset
      const kpisBefore = await AdminDashboardService.getOverviewKpis(db);
      assert.ok(kpisBefore.netRevenue > 0);
      const expectedNetBefore = kpisBefore.netRevenue;

      // 2. Execute Net Reset
      const resetResult = await AdminNetResetService.performNetReset(db, {
        adminUser: superAdmin,
        reason: "Q3 Fiscal Closing Reset",
        idempotencyKey: "fiscal_q3_reset",
      });

      assert.equal(resetResult.net_before_reset, expectedNetBefore);
      assert.ok(resetResult.reset_at);
      assert.equal(resetResult.performed_by, superAdmin.id);

      // 3. Immediately after reset, Net KPI must be exactly 0
      const kpisAfter = await AdminDashboardService.getOverviewKpis(db);
      assert.equal(kpisAfter.netRevenue, 0);

      // Gross sales and all historical orders/transactions must be 100% preserved
      assert.ok(kpisAfter.totalGrossSales > 0);
      assert.ok(kpisAfter.totalOrders > 0);
      assert.ok(kpisAfter.latestNetReset);
      assert.equal(kpisAfter.latestNetReset.reason, "Q3 Fiscal Closing Reset");
    });

    test("D3. Orders paid AFTER reset milestone increment Net correctly", async () => {
      // Create and pay a new order for static product (price 150000)
      const newOrderRes = await OrderService.createOrder(db, {
        customerName: "Post Reset Buyer",
        customerEmail: "post_reset@example.com",
        items: [{ productId: staticProduct.id, quantity: 1 }],
      });
      await AdminOrdersService.confirmManualPayment(
        db,
        newOrderRes.order.id,
        { paymentMethod: "vietqr", paymentReference: "REF-POST-RESET" },
        superAdmin.id
      );

      const kpis = await AdminDashboardService.getOverviewKpis(db);
      assert.equal(kpis.netRevenue, 150000);
      assert.ok(kpis.totalGrossSales >= 150000);
    });

    test("D4. Replaying Net Reset with same idempotencyKey is idempotent", async () => {
      const replay = await AdminNetResetService.performNetReset(db, {
        adminUser: superAdmin,
        reason: "Q3 Fiscal Closing Reset",
        idempotencyKey: "fiscal_q3_reset",
      });

      assert.equal(replay.idempotent_replay, true);
    });

    test("D5. Reset history is paginated and auditable", async () => {
      const history = await AdminNetResetService.getResetHistory(db, { limit: 10, offset: 0 });
      assert.ok(Array.isArray(history.items));
      assert.ok(history.items.length >= 1);
      assert.equal(history.items[0].reason, "Q3 Fiscal Closing Reset");
      assert.equal(history.items[0].performed_by_name || history.items[0].performed_by_email, superAdmin.full_name || superAdmin.email);
    });

    test("D6. Immutability trigger: dashboard_net_resets rows cannot be updated or deleted", async () => {
      const resetRow = await db.prepare("SELECT id FROM dashboard_net_resets LIMIT 1;").first();
      assert.ok(resetRow);

      await assert.rejects(
        async () => {
          await db.prepare("UPDATE dashboard_net_resets SET reason = 'tampered' WHERE id = ?;").bind(resetRow.id).run();
        },
        (err) => String(err?.message).includes("IMMUTABLE_NET_RESET_VIOLATION")
      );

      await assert.rejects(
        async () => {
          await db.prepare("DELETE FROM dashboard_net_resets WHERE id = ?;").bind(resetRow.id).run();
        },
        (err) => String(err?.message).includes("IMMUTABLE_NET_RESET_VIOLATION")
      );
    });
  });

  // =========================================================================
  // PART E: BLIND BOX RANDOM DOWNLOAD POOL
  // =========================================================================
  describe("PART E: Blind Box Random Download Pool", () => {
    test("E1. URL Validation: accepts HTTPS with query/fragments, rejects dangerous protocols & credentials", () => {
      // Valid HTTPS
      assert.doesNotThrow(() => {
        AdminBlindBoxService.validateUrl("https://drive.google.com/file/d/xyz?token=123#page=1");
      });
      assert.doesNotThrow(() => {
        AdminBlindBoxService.validateUrl("https://mega.nz/folder/abc");
      });

      // Rejects HTTP
      assert.throws(
        () => AdminBlindBoxService.validateUrl("http://insecure.com/file.zip"),
        (err) => err instanceof ValidationError && err.message.includes("HTTPS")
      );

      // Rejects javascript:
      assert.throws(
        () => AdminBlindBoxService.validateUrl("javascript:alert(1)"),
        (err) => err instanceof ValidationError
      );

      // Rejects data:
      assert.throws(
        () => AdminBlindBoxService.validateUrl("data:text/html,<b>pwn</b>"),
        (err) => err instanceof ValidationError
      );

      // Rejects credentials
      assert.throws(
        () => AdminBlindBoxService.validateUrl("https://admin:pass@evil.com/file"),
        (err) => err instanceof ValidationError
      );
    });

    test("E2. Bulk import URLs with allowDuplicates=false skips duplicates", async () => {
      const text = `https://drive.google.com/file/d/aaa
Tier 1 | https://drive.google.com/file/d/bbb
https://drive.google.com/file/d/aaa`;

      const preview = await AdminBlindBoxService.previewImport(db, {
        productId: blindboxProduct.id,
        rawText: text,
        allowDuplicates: false,
        env: mockEnv,
      });
      assert.equal(preview.total_lines, 3);
      assert.equal(preview.valid_count, 3);
      assert.equal(preview.batch_duplicates, 1);
      assert.equal(preview.net_new_count, 2);

      const importRes = await AdminBlindBoxService.importLinks(db, {
        productId: blindboxProduct.id,
        rawText: text,
        allowDuplicates: false,
        adminUserId: superAdmin.id,
        idempotencyKey: "bb_batch_1",
        env: mockEnv,
      });

      assert.equal(importRes.added_count, 2);
      assert.equal(importRes.duplicate_count, 1);
      assert.equal(importRes.available_stock, 2);
    });

    test("E3. Bulk import with allowDuplicates=true allows duplicate URLs as distinct weighted items", async () => {
      const text = `Common Prize | https://download.zevx.store/common.zip
Common Prize | https://download.zevx.store/common.zip
Common Prize | https://download.zevx.store/common.zip`;

      const importRes = await AdminBlindBoxService.importLinks(db, {
        productId: blindboxProduct.id,
        rawText: text,
        allowDuplicates: true,
        adminUserId: superAdmin.id,
        idempotencyKey: "bb_batch_weighted",
        env: mockEnv,
      });

      assert.equal(importRes.added_count, 3);
      assert.equal(importRes.duplicate_count, 0);

      const prod = await ProductsRepository.findById(db, blindboxProduct.id);
      assert.equal(prod.stock_quantity, 5); // 2 from previous + 3
    });

    test("E4. Purchasing Blind Box allocates 1 random item and delivers decrypted URL on payment", async () => {
      const orderRes = await OrderService.createOrder(db, {
        customerName: "Blind Box Winner",
        customerEmail: "winner@example.com",
        items: [{ productId: blindboxProduct.id, quantity: 1 }],
      });
      const order = orderRes.order;

      // Unpaid hides URL
      const unpaidLookup = await OrderService.getOrderByCode(db, order.order_code, {
        accessToken: orderRes.accessToken,
        env: mockEnv,
      });
      assert.equal(unpaidLookup.items[0].delivered_urls, undefined);

      // Confirm payment
      await AdminOrdersService.confirmManualPayment(
        db,
        order.id,
        { paymentMethod: "vietqr", paymentReference: "REF-BLINDBOX-WIN" },
        superAdmin.id
      );

      // Paid reveals decrypted URL
      const paidLookup = await OrderService.getOrderByCode(db, order.order_code, {
        accessToken: orderRes.accessToken,
        env: mockEnv,
      });
      const item = paidLookup.items[0];
      assert.ok(Array.isArray(item.delivered_urls));
      assert.equal(item.delivered_urls.length, 1);
      assert.ok(item.delivered_urls[0].url.startsWith("https://"));
      assert.ok(item.delivered_urls[0].title);
      assert.ok(item.delivery_content.includes("https://"));

      // Refreshing lookup continues to return the exact same URL permanently
      const secondLookup = await OrderService.getOrderByCode(db, order.order_code, {
        accessToken: orderRes.accessToken,
        env: mockEnv,
      });
      assert.equal(secondLookup.items[0].delivered_urls[0].url, item.delivered_urls[0].url);
    });

    test("E5. SQLite trigger prevents deletion of delivered blind box items", async () => {
      const deliveredBb = await db.prepare(
        "SELECT id FROM product_blindbox_items WHERE status = 'delivered' LIMIT 1;"
      ).first();
      assert.ok(deliveredBb);

      await assert.rejects(
        async () => {
          await db.prepare("DELETE FROM product_blindbox_items WHERE id = ?;").bind(deliveredBb.id).run();
        },
        (err) => String(err?.message).includes("BLINDBOX_DELIVERY_PROTECTION") || String(err?.message).includes("Delivered")
      );
    });
  });
});
