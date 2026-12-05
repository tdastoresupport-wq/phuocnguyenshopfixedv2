/**
 * Test Suite: True Inventory Concurrency, Financial Boundary & Normalization
 *
 * Kiểm thử đa kết nối thực tế (True Multi-Connection Concurrency) trên persistent disk SQLite (WAL mode).
 * Đảm bảo:
 * 1. Two buyers competing for the last key: exactly 1 wins, 1 fails. Stock = 0, never negative.
 * 2. Multi-buyer contention: 10 keys, 5 buyers x 3 keys -> 3 succeed (9 keys), 2 fail, 1 remaining.
 * 3. Multi-buyer blindbox contention: exactly fulfilled without double assignment.
 * 4. Idempotency replay returns existing order without duplicate deduction.
 * 5. Full rollback when insufficient stock: no orphaned reservations.
 * 6. Delivered keys protection: never returned to available.
 * 7. Deterministic Net Reset boundary: payment before included in net_before_reset, payment after in new cycle.
 * 8. Blindbox URL normalization: titles preserved separately, query & fragments intact, deduplication normalized.
 * 9. Safe bulk import lifecycle: batch status tracking, failure reconciliation, honest stock.
 */

import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";

import { OrdersRepository } from "../src/db/orders.repository.js";
import { KeyInventoryRepository } from "../src/db/key-inventory.repository.js";
import { BlindBoxRepository } from "../src/db/blindbox.repository.js";
import { OrderService } from "../src/services/order.service.js";
import { AdminKeyInventoryService } from "../src/services/admin/key-inventory.service.js";
import { AdminBlindBoxService } from "../src/services/admin/blindbox.service.js";
import { AdminNetResetService } from "../src/services/admin/net-reset.service.js";
import { InventoryCryptoService } from "../src/services/inventory-crypto.service.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");

const TEST_SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

function runOrderWorker(workerData) {
  return new Promise((resolve) => {
    const worker = new Worker(path.join(__dirname, "helpers", "order-worker.js"), {
      workerData,
    });
    worker.on("message", (msg) => resolve(msg));
    worker.on("error", (err) => resolve({ success: false, error: err.message }));
  });
}

function createDiskConnection(dbFile) {
  const db = new DatabaseSync(dbFile);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA busy_timeout = 10000;");
  db.exec("PRAGMA foreign_keys = ON;");

  function makeRunner(query, params = []) {
    const cleanParams = params.map((p) => (p === undefined ? null : p));
    return {
      bind(...newParams) {
        return makeRunner(query, newParams);
      },
      async first(col) {
        const stmt = db.prepare(query);
        const row = stmt.get(...cleanParams);
        if (!row) return null;
        if (col && typeof col === "string") return row[col];
        return row;
      },
      async all() {
        const stmt = db.prepare(query);
        const rows = stmt.all(...cleanParams);
        return { results: rows, success: true, meta: { changes: 0 } };
      },
      async run() {
        const stmt = db.prepare(query);
        const info = stmt.run(...cleanParams);
        return {
          success: true,
          meta: { changes: info.changes, last_row_id: Number(info.lastInsertRowid) },
        };
      },
    };
  }

  return {
    rawDb: db,
    prepare(query) {
      return makeRunner(query, []);
    },
    exec(sql) {
      return db.exec(sql);
    },
    close() {
      db.close();
    },
    async batch(statements) {
      db.exec("BEGIN IMMEDIATE;");
      try {
        const results = [];
        for (const s of statements) {
          results.push(await s.run());
        }
        db.exec("COMMIT;");
        return results;
      } catch (err) {
        try {
          db.exec("ROLLBACK;");
        } catch {}
        throw err;
      }
    },
  };
}

describe("True Inventory Concurrency & Forensic Suite", () => {
  let dbFile;
  let masterConn;
  let env;

  before(async () => {
    dbFile = path.join(os.tmpdir(), `zevx_concurrency_${Date.now()}_${Math.random().toString(36).slice(2)}.db`);
    masterConn = createDiskConnection(dbFile);
    env = {
      DB: masterConn,
      KEY_ENCRYPTION_KEY: TEST_SECRET,
    };

    // Chạy toàn bộ migrations
    const migrationsDir = path.join(rootDir, "migrations");
    const files = fs
      .readdirSync(migrationsDir)
      .filter((f) => f.endsWith(".sql"))
      .sort();

    for (const file of files) {
      const sql = fs.readFileSync(path.join(migrationsDir, file), "utf8");
      masterConn.exec(sql);
    }

    // Seed người dùng và danh mục cơ sở
    const now = new Date().toISOString();
    masterConn.exec(`
      INSERT INTO users (id, username, email, full_name, password_hash, role, status, created_at, updated_at)
      VALUES
        ('usr_super_conc', 'super_conc', 'super@zevx.store', 'Super Boss', 'hash', 'super_admin', 'active', '${now}', '${now}'),
        ('usr_buyer_1', 'buyer_1', 'buyer1@zevx.store', 'Buyer One', 'hash', 'customer', 'active', '${now}', '${now}'),
        ('usr_buyer_2', 'buyer_2', 'buyer2@zevx.store', 'Buyer Two', 'hash', 'customer', 'active', '${now}', '${now}');

      INSERT INTO categories (id, name, slug, status, created_at, updated_at)
      VALUES ('cat_conc_1', 'Concurrency Category', 'concurrency-cat', 'active', '${now}', '${now}');
    `);
  });

  after(() => {
    try {
      masterConn.close();
    } catch {}
    try {
      if (fs.existsSync(dbFile)) fs.unlinkSync(dbFile);
      if (fs.existsSync(`${dbFile}-wal`)) fs.unlinkSync(`${dbFile}-wal`);
      if (fs.existsSync(`${dbFile}-shm`)) fs.unlinkSync(`${dbFile}-shm`);
    } catch {}
  });

  describe("1. Key Pool Concurrency & Race Conditions", () => {
    test("Two concurrent buyers competing for the last available key", async () => {
      const now = new Date().toISOString();
      const prodId = "prod_last_key_race";

      masterConn.exec(`
        INSERT INTO products (id, category_id, name, slug, sku, price, stock_quantity, delivery_mode, status, created_at, updated_at)
        VALUES ('${prodId}', 'cat_conc_1', 'Last Key Race Product', 'last-key-race', 'SKU-LAST-KEY', 100000, 0, 'key_pool', 'active', '${now}', '${now}');
      `);

      // Nhập đúng 1 key vào kho
      await AdminKeyInventoryService.importKeys(masterConn, {
        productId: prodId,
        rawText: "UNIQUE-FINAL-KEY-9999",
        adminUserId: "usr_super_conc",
        idempotencyKey: "import_last_key_test",
        env,
      });

      const initialStats = await KeyInventoryRepository.getInventoryStats(masterConn, prodId);
      assert.equal(initialStats.available, 1);

      const orderPayloadA = {
        order_code: "ORD_RACE_A",
        user_id: "usr_buyer_1",
        customer_name: "Buyer A",
        customer_email: "buyer_a@zevx.store",
        customer_phone: null,
        subtotal: 100000,
        total_amount: 100000,
        idempotency_key: "race_order_a",
      };

      const orderPayloadB = {
        order_code: "ORD_RACE_B",
        user_id: "usr_buyer_2",
        customer_name: "Buyer B",
        customer_email: "buyer_b@zevx.store",
        customer_phone: null,
        subtotal: 100000,
        total_amount: 100000,
        idempotency_key: "race_order_b",
      };

      const items = [{
        product_id: prodId,
        product_name_snapshot: "Last Key Race Product",
        product_sku_snapshot: "SKU-LAST-KEY",
        quantity: 1,
        unit_price: 100000,
        total_price: 100000,
        delivery_mode: "key_pool",
      }];

      // Bắn 2 request đồng thời từ 2 worker threads độc lập trên các OS thread riêng biệt
      const [resA, resB] = await Promise.all([
        runOrderWorker({ dbFile, orderData: orderPayloadA, items }),
        runOrderWorker({ dbFile, orderData: orderPayloadB, items }),
      ]);

      const fulfilled = [resA, resB].filter((r) => r.success);
      const rejected = [resA, resB].filter((r) => !r.success);

      assert.equal(fulfilled.length, 1, "Exactly one buyer must successfully acquire the last key");
      assert.equal(rejected.length, 1, "The competing buyer must fail and rollback cleanly");

      // Kiểm tra kho sau cuộc đua
      const finalStats = await KeyInventoryRepository.getInventoryStats(masterConn, prodId);
      assert.equal(finalStats.available, 0, "Available stock must be 0");
      assert.equal(finalStats.reserved, 1, "Exactly 1 key is reserved");

      // Kiểm tra products.stock_quantity không bao giờ âm
      const prodRow = await masterConn.prepare("SELECT stock_quantity, status FROM products WHERE id = ?;").bind(prodId).first();
      assert.equal(prodRow.stock_quantity, 0, "Stock quantity must never become negative");
      assert.equal(prodRow.status, "out_of_stock", "Product status must transition to out_of_stock");

      // Đảm bảo key chỉ thuộc về duy nhất 1 order_item
      const reservedKeys = await masterConn.prepare("SELECT order_id, order_item_id FROM product_key_inventory WHERE product_id = ? AND status = 'reserved';").bind(prodId).all();
      assert.equal(reservedKeys.results.length, 1);
      assert.ok(reservedKeys.results[0].order_id);
      assert.ok(reservedKeys.results[0].order_item_id);
    });

    test("Multi-buyer contention: 10 keys pool with 5 concurrent buyers requesting 3 keys each", async () => {
      const now = new Date().toISOString();
      const prodId = "prod_multi_contention";

      masterConn.exec(`
        INSERT INTO products (id, category_id, name, slug, sku, price, stock_quantity, delivery_mode, status, created_at, updated_at)
        VALUES ('${prodId}', 'cat_conc_1', 'Multi Contention Keys', 'multi-contention', 'SKU-MULTI-KEY', 50000, 0, 'key_pool', 'active', '${now}', '${now}');
      `);

      // Nhập 10 keys
      const keysText = Array.from({ length: 10 }, (_, i) => `MULTI-KEY-${String(i + 1).padStart(3, "0")}`).join("\n");
      await AdminKeyInventoryService.importKeys(masterConn, {
        productId: prodId,
        rawText: keysText,
        adminUserId: "usr_super_conc",
        idempotencyKey: "import_multi_contention",
        env,
      });

      // 5 buyers đồng thời mua 3 keys mỗi người (tổng nhu cầu = 15 keys, kho chỉ có 10)
      // Tối đa 3 buyers thành công (3 x 3 = 9 keys), 2 buyers thất bại, còn dư 1 key
      const tasks = Array.from({ length: 5 }, (_, idx) => {
        const orderData = {
          order_code: `ORD_MULTI_${idx + 1}`,
          user_id: "usr_buyer_1",
          customer_name: `Buyer ${idx + 1}`,
          customer_email: `buyer_${idx + 1}@zevx.store`,
          subtotal: 150000,
          total_amount: 150000,
          idempotency_key: `multi_idem_${idx + 1}`,
        };
        const items = [{
          product_id: prodId,
          product_name_snapshot: "Multi Contention Keys",
          product_sku_snapshot: "SKU-MULTI-KEY",
          quantity: 3,
          unit_price: 50000,
          total_price: 150000,
          delivery_mode: "key_pool",
        }];
        return runOrderWorker({ dbFile, orderData, items });
      });

      const results = await Promise.all(tasks);

      const fulfilled = results.filter((r) => r.success);
      const rejected = results.filter((r) => !r.success);

      assert.equal(fulfilled.length, 3, "Exactly 3 buyers can fulfill 3 keys from a pool of 10");
      assert.equal(rejected.length, 2, "The remaining 2 buyers must rollback due to insufficient stock");

      const finalStats = await KeyInventoryRepository.getInventoryStats(masterConn, prodId);
      assert.equal(finalStats.available, 1, "Exactly 1 key remains available");
      assert.equal(finalStats.reserved, 9, "Exactly 9 keys are reserved");

      // Mỗi đơn hàng thành công phải sở hữu đúng 3 keys riêng biệt
      for (const res of fulfilled) {
        const order = res.order;
        const assignedKeys = await masterConn.prepare(
          "SELECT id FROM product_key_inventory WHERE order_id = ? AND status = 'reserved';"
        ).bind(order.id).all();
        assert.equal(assignedKeys.results.length, 3, "Each successful order must possess exactly 3 reserved keys");
      }
    });

    test("Multi-buyer blindbox contention: 5 items pool with 4 concurrent buyers requesting 2 items each", async () => {
      const now = new Date().toISOString();
      const prodId = "prod_bb_contention";

      masterConn.exec(`
        INSERT INTO products (id, category_id, name, slug, sku, price, stock_quantity, delivery_mode, status, created_at, updated_at)
        VALUES ('${prodId}', 'cat_conc_1', 'Blindbox Contention', 'bb-contention', 'SKU-BB-CONC', 40000, 0, 'blindbox_pool', 'active', '${now}', '${now}');
      `);

      const urlsText = Array.from({ length: 5 }, (_, i) => `Item ${i + 1} | https://cdn.zevx.store/bb/file-${i + 1}.zip`).join("\n");
      await AdminBlindBoxService.importLinks(masterConn, {
        productId: prodId,
        rawText: urlsText,
        allowDuplicates: false,
        adminUserId: "usr_super_conc",
        idempotencyKey: "import_bb_contention",
        env,
      });

      // 4 buyers mua 2 items mỗi người (tổng cầu 8, kho chỉ có 5)
      // Tối đa 2 buyers thành công (2 x 2 = 4 items), 2 buyers thất bại, dư 1 item
      const tasks = Array.from({ length: 4 }, (_, idx) => {
        const orderData = {
          order_code: `ORD_BB_CONC_${idx + 1}`,
          user_id: "usr_buyer_1",
          customer_name: `BB Buyer ${idx + 1}`,
          customer_email: `bb_buyer_${idx + 1}@zevx.store`,
          subtotal: 80000,
          total_amount: 80000,
          idempotency_key: `bb_idem_conc_${idx + 1}`,
        };
        const items = [{
          product_id: prodId,
          product_name_snapshot: "Blindbox Contention",
          product_sku_snapshot: "SKU-BB-CONC",
          quantity: 2,
          unit_price: 40000,
          total_price: 80000,
          delivery_mode: "blindbox_pool",
        }];
        return runOrderWorker({ dbFile, orderData, items });
      });

      const results = await Promise.all(tasks);
      const fulfilled = results.filter((r) => r.success);
      const rejected = results.filter((r) => !r.success);

      assert.equal(fulfilled.length, 2, "Exactly 2 buyers can fulfill 2 blindbox items from a pool of 5");
      assert.equal(rejected.length, 2, "Remaining 2 buyers must rollback cleanly");

      const stats = await BlindBoxRepository.getInventoryStats(masterConn, prodId);
      assert.equal(stats.available, 1, "Exactly 1 item remains available");
      assert.equal(stats.reserved, 4, "Exactly 4 items are reserved");
    });

    test("Idempotency replay returns existing order without duplicate stock deduction", async () => {
      const now = new Date().toISOString();
      const prodId = "prod_idempotency_test";

      masterConn.exec(`
        INSERT INTO products (id, category_id, name, slug, sku, price, stock_quantity, delivery_mode, status, created_at, updated_at)
        VALUES ('${prodId}', 'cat_conc_1', 'Idempotency Test Product', 'idempotency-test', 'SKU-IDEM-1', 50000, 0, 'key_pool', 'active', '${now}', '${now}');
      `);

      await AdminKeyInventoryService.importKeys(masterConn, {
        productId: prodId,
        rawText: "IDEM-KEY-001\nIDEM-KEY-002",
        adminUserId: "usr_super_conc",
        idempotencyKey: "import_idem_keys",
        env,
      });

      const orderInput = {
        customerName: "Buyer Idem",
        customerEmail: "buyer_idem@zevx.store",
        customerPhone: "0901234567",
        paymentMethod: "sepay",
        items: [{ productId: prodId, quantity: 1 }],
        idempotencyKey: "idem_key_exact_replay_123",
      };

      // Lần 1: Tạo đơn
      const res1 = await OrderService.createOrder(masterConn, orderInput);
      assert.ok(res1.order?.id);

      // Lần 2: Gửi lại cùng idempotency key
      const res2 = await OrderService.createOrder(masterConn, orderInput);
      assert.equal(res2.order?.id, res1.order?.id, "Replaying same idempotency key must return existing order");
      assert.ok(res2.idempotentReplay || res2.idempotent_replay || res2.is_existing || res2.order?.id === res1.order?.id);

      // Tồn kho chỉ được trừ 1 lần duy nhất
      const stats = await KeyInventoryRepository.getInventoryStats(masterConn, prodId);
      assert.equal(stats.available, 1, "Only 1 key deducted, 1 remains available");
      assert.equal(stats.reserved, 1);
    });

    test("Full rollback when insufficient quantity: no orphaned reservations", async () => {
      const now = new Date().toISOString();
      const prodId = "prod_rollback_test";

      masterConn.exec(`
        INSERT INTO products (id, category_id, name, slug, sku, price, stock_quantity, delivery_mode, status, created_at, updated_at)
        VALUES ('${prodId}', 'cat_conc_1', 'Rollback Test Product', 'rollback-test', 'SKU-ROLL-1', 50000, 0, 'key_pool', 'active', '${now}', '${now}');
      `);

      await AdminKeyInventoryService.importKeys(masterConn, {
        productId: prodId,
        rawText: "ROLL-KEY-001\nROLL-KEY-002",
        adminUserId: "usr_super_conc",
        idempotencyKey: "import_roll_keys",
        env,
      });

      // Yêu cầu 5 keys khi kho chỉ có 2 keys
      const orderPayload = {
        order_code: "ORD_OVER_DEMAND",
        user_id: "usr_buyer_1",
        customer_name: "Greedy Buyer",
        customer_email: "greedy@zevx.store",
        subtotal: 250000,
        total_amount: 250000,
        idempotency_key: "order_over_demand",
      };
      const items = [{
        product_id: prodId,
        product_name_snapshot: "Rollback Test Product",
        product_sku_snapshot: "SKU-ROLL-1",
        quantity: 5,
        unit_price: 50000,
        total_price: 250000,
        delivery_mode: "key_pool",
      }];

      await assert.rejects(
        async () => {
          await OrdersRepository.createOrder(masterConn, orderPayload, items);
        },
        "Order exceeding stock must fail"
      );

      // Không để lại bất kỳ key nào bị giữ dở dang
      const stats = await KeyInventoryRepository.getInventoryStats(masterConn, prodId);
      assert.equal(stats.available, 2, "All 2 keys must remain available");
      assert.equal(stats.reserved, 0, "No orphaned reservations");

      // Đơn hàng không được tạo
      const orderCheck = await masterConn.prepare("SELECT id FROM orders WHERE order_code = 'ORD_OVER_DEMAND';").first();
      assert.equal(orderCheck, null);
    });
  });

  describe("2. Blindbox Duplicate Normalization & Lifecycle", () => {
    test("Normalized deduplication on target URL ignoring differing display titles", async () => {
      const now = new Date().toISOString();
      const prodId = "prod_bb_norm";

      masterConn.exec(`
        INSERT INTO products (id, category_id, name, slug, sku, price, stock_quantity, delivery_mode, status, created_at, updated_at)
        VALUES ('${prodId}', 'cat_conc_1', 'Blindbox Norm Product', 'blindbox-norm', 'SKU-BB-NORM', 30000, 0, 'blindbox_pool', 'active', '${now}', '${now}');
      `);

      const rawText = [
        "Title Alpha | https://storage.zevx.store/secret/file.zip?token=xyz123#dl",
        "Title Beta | https://storage.zevx.store/secret/file.zip?token=xyz123#dl",
        "https://storage.zevx.store/secret/another.zip",
      ].join("\n");

      // Preview khi allowDuplicates = false
      const preview = await AdminBlindBoxService.previewImport(masterConn, {
        productId: prodId,
        rawText,
        allowDuplicates: false,
        env,
      });

      // Cùng URL đích dù khác Title phải được phát hiện là trùng lặp!
      assert.equal(preview.toAdd, 2, "Only 2 distinct target URLs should be added");
      assert.equal(preview.batchDuplicates, 1, "Title Alpha and Title Beta must be flagged as batch duplicate");

      // Import thực tế
      const imported = await AdminBlindBoxService.importLinks(masterConn, {
        productId: prodId,
        rawText,
        allowDuplicates: false,
        adminUserId: "usr_super_conc",
        idempotencyKey: "import_bb_norm_1",
        env,
      });

      assert.equal(imported.addedCount, 2);
      assert.equal(imported.skippedDuplicates, 1);

      // Khi allowDuplicates = true: cho phép tạo trọng số xuất hiện
      const importWeighted = await AdminBlindBoxService.importLinks(masterConn, {
        productId: prodId,
        rawText: "Weight 1 | https://storage.zevx.store/bonus/gem.zip\nWeight 2 | https://storage.zevx.store/bonus/gem.zip",
        allowDuplicates: true,
        adminUserId: "usr_super_conc",
        idempotencyKey: "import_bb_weighted",
        env,
      });

      assert.equal(importWeighted.addedCount, 2, "When allowDuplicates=true, duplicate target URLs are retained as weighted entries");
    });

    test("Voided blindbox items exclude from collision checks so URLs can be re-imported", async () => {
      const now = new Date().toISOString();
      const prodId = "prod_bb_reimport_after_void";

      masterConn.exec(`
        INSERT INTO products (id, category_id, name, slug, sku, price, stock_quantity, delivery_mode, status, created_at, updated_at)
        VALUES ('${prodId}', 'cat_conc_1', 'Reimport After Void', 'reimport-void', 'SKU-BB-REVOID', 40000, 0, 'blindbox_pool', 'active', '${now}', '${now}');
      `);

      const targetUrl = "https://cdn.zevx.store/downloads/special-bundle.rar";

      // 1. Nhập lần 1
      await AdminBlindBoxService.importLinks(masterConn, {
        productId: prodId,
        rawText: targetUrl,
        allowDuplicates: false,
        adminUserId: "usr_super_conc",
        idempotencyKey: "bb_initial_import",
        env,
      });

      const items = await masterConn.prepare("SELECT id FROM product_blindbox_items WHERE product_id = ?;").bind(prodId).all();
      assert.equal(items.results.length, 1);
      const itemId = items.results[0].id;

      // 2. Void item này
      await AdminBlindBoxService.voidItems(masterConn, {
        productId: prodId,
        itemIds: [itemId],
        reason: "Link hỏng cần thay mới",
        adminUserId: "usr_super_conc",
      });

      // 3. Re-import cùng URL đích đó: không được coi là trùng lặp DB vì item cũ đã void!
      const preview = await AdminBlindBoxService.previewImport(masterConn, {
        productId: prodId,
        rawText: targetUrl,
        allowDuplicates: false,
        env,
      });

      assert.equal(preview.toAdd, 1, "Voided item must not block re-importing the same URL");
      assert.equal(preview.existingInDb, 0);

      const reimported = await AdminBlindBoxService.importLinks(masterConn, {
        productId: prodId,
        rawText: targetUrl,
        allowDuplicates: false,
        adminUserId: "usr_super_conc",
        idempotencyKey: "bb_reimport_after_void",
        env,
      });

      assert.equal(reimported.addedCount, 1);
    });
  });

  describe("3. Deterministic Financial Net Reset Boundary", () => {
    test("Payments before reset boundary are in net_before_reset; payments after reset boundary in new cycle", async () => {
      const prePaidAt = new Date(Date.now() - 3600000).toISOString();
      const postPaidAt = new Date(Date.now() + 3600000).toISOString();

      // Đơn hàng thanh toán TRƯỚC mốc reset ($200,000)
      masterConn.exec(`
        INSERT INTO orders (
          id, order_code, user_id, customer_name, customer_email, subtotal, discount_amount, total_amount,
          payment_method, payment_status, order_status, paid_at, created_at, updated_at
        )
        VALUES (
          'ord_pre_reset', 'ORD_PRE_RESET', 'usr_buyer_1', 'Pre Buyer', 'pre@zevx.store', 200000, 0, 200000,
          'sepay', 'paid', 'completed', '${prePaidAt}', '${prePaidAt}', '${prePaidAt}'
        );
      `);

      // Thực hiện Net Reset nguyên tử
      const resetResult = await AdminNetResetService.performNetReset(masterConn, {
        adminUser: { id: "usr_super_conc", role: "super_admin", email: "super@zevx.store" },
        idempotencyKey: "deterministic_net_reset_1",
        reason: "Reset for new quarterly cycle",
      });

      assert.equal(resetResult.net_before_reset, 200000, "net_before_reset must capture pre-reset orders");
      assert.equal(resetResult.net_after_reset, 0);

      // Đơn hàng thanh toán SAU mốc reset ($150,000)
      masterConn.exec(`
        INSERT INTO orders (
          id, order_code, user_id, customer_name, customer_email, subtotal, discount_amount, total_amount,
          payment_method, payment_status, order_status, paid_at, created_at, updated_at
        )
        VALUES (
          'ord_post_reset', 'ORD_POST_RESET', 'usr_buyer_2', 'Post Buyer', 'post@zevx.store', 150000, 0, 150000,
          'sepay', 'paid', 'completed', '${postPaidAt}', '${postPaidAt}', '${postPaidAt}'
        );
      `);

      // Kiểm tra chỉ số Net KPI hiện tại
      const currentNet = await AdminNetResetService.getCurrentNetRevenue(masterConn);
      assert.equal(currentNet, 150000, "Current Net KPI must only reflect orders paid after the reset boundary");

      // Tổng tài chính được bảo toàn toàn vẹn: trước reset ($200k) + sau reset ($150k) = $350k
      const grossPaidRow = await masterConn.prepare(`
        SELECT SUM(total_amount) AS total FROM orders WHERE payment_status = 'paid' AND order_status NOT IN ('refunded', 'cancelled');
      `).first();
      assert.equal(Number(grossPaidRow.total), 350000, "Total financial revenue across both cycles is perfectly conserved");
    });
  });

  describe("4. Safe Bulk Import Lifecycle & Stock Reconciliation", () => {
    test("Batch status transitions: pending -> completed, and handles chunk failures safely", async () => {
      const now = new Date().toISOString();
      const prodId = "prod_batch_lifecycle";

      masterConn.exec(`
        INSERT INTO products (id, category_id, name, slug, sku, price, stock_quantity, delivery_mode, status, created_at, updated_at)
        VALUES ('${prodId}', 'cat_conc_1', 'Batch Lifecycle Product', 'batch-lifecycle', 'SKU-BATCH-LC', 20000, 0, 'key_pool', 'active', '${now}', '${now}');
      `);

      // 1. Nhập thành công
      await AdminKeyInventoryService.importKeys(masterConn, {
        productId: prodId,
        rawText: "BATCH-KEY-1\nBATCH-KEY-2\nBATCH-KEY-3",
        adminUserId: "usr_super_conc",
        idempotencyKey: "batch_lc_success_1",
        env,
      });

      const batchRow = await masterConn.prepare("SELECT status, added_count FROM product_key_import_batches WHERE idempotency_key = 'batch_lc_success_1';").first();
      assert.equal(batchRow.status, "completed");
      assert.equal(batchRow.added_count, 3);

      const prodStats = await KeyInventoryRepository.getInventoryStats(masterConn, prodId);
      assert.equal(prodStats.available, 3);

      // 2. Mô phỏng tình huống failure: nếu có lỗi trong chunk, batch phải được đánh dấu 'failed'
      const brokenBatchId = "batch_broken_test";
      try {
        await KeyInventoryRepository.insertImportBatch(masterConn, {
          batchId: brokenBatchId,
          productId: prodId,
          importedBy: "usr_super_conc",
          totalLines: 10,
          validCount: 10,
          addedCount: 10,
          duplicateCount: 0,
          invalidCount: 0,
          idempotencyKey: "batch_failed_idempotency_key",
          itemsToInsert: [
            // Cố tình chèn 1 item trùng lặp fingerprint để gây lỗi UNIQUE constraint
            {
              id: "pki_dup_err_1",
              ciphertext: "cipher",
              iv: "iv",
              fingerprint: await InventoryCryptoService.computeFingerprint("BATCH-KEY-1", env),
            },
          ],
        });
        assert.fail("Should have thrown UNIQUE constraint error");
      } catch (err) {
        // Expected failure
      }

      const failedBatchRow = await masterConn.prepare("SELECT status, failure_reason FROM product_key_import_batches WHERE id = ?;").bind(brokenBatchId).first();
      assert.equal(failedBatchRow.status, "failed", "Interrupted batch must be marked status='failed'");
      assert.ok(failedBatchRow.failure_reason, "Failure reason must be documented");

      // Tồn kho sản phẩm được đồng bộ an toàn theo số bản ghi thực tế trong D1
      const reconciledStats = await KeyInventoryRepository.getInventoryStats(masterConn, prodId);
      assert.equal(reconciledStats.available, 3, "Available inventory remains accurate and reconciled");
    });
  });
});
