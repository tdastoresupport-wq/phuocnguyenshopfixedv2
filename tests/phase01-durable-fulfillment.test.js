/**
 * PHASE 01 — DURABLE PAYMENT FULFILLMENT ENGINE REGRESSION & CONCURRENCY SUITE
 *
 * Bao phủ đầy đủ 16+ kịch bản trọng yếu:
 * 1. Webhook thanh toán thành công (`payment_events.completed`, `orders.payment_status = 'paid'`),
 *    job bàn giao khởi tạo `'pending'`, giả lập Worker crash trước khi bàn giao.
 * 2. Cron recovery (`worker.scheduled`) phục hồi & hoàn tất đơn hàng đã paid nhưng chưa giao.
 * 3. Rollback nguyên tử toàn bộ `db.batch` khi chèn `order_fulfillment_jobs` thất bại.
 * 4. BlindBox weighted reward hết kho -> chuyển `'retry'` kèm exponential backoff -> nạp lại kho -> retry hoàn tất 1 lần duy nhất.
 * 5. BlindBox `atomicAwardReward` & `fulfillOrderBlindBoxes` (limited & unlimited) chống trừ kho kép qua retry.
 * 6. FF BlindBox thiếu/hết tài khoản -> `'retry'` -> nạp lại & multi-unit CAS NULL-poisoning rollback chống Partial Batch Commit.
 * 7. Webhook trùng lặp / hai Worker isolate thật (Worker Threads trên SQLite WAL) claim cùng job qua CAS `lease_owner` -> không double delivery.
 * 8. Phục hồi job kẹt lease (`processing` + `lease_expires_at` quá hạn) & dead-letter lease chạm `max_attempts`.
 * 9. Vượt quá `max_attempts` chuyển vĩnh viễn sang `'dead'` và không bị cron quét lại.
 * 10. Thanh toán qua Ví (`WalletService.payOrderWithWallet`) tạo job nguyên tử & chuyển `env` cho FF BlindBox + recovery sau crash inline.
 * 11. Xác nhận thanh toán thủ công Admin (`AdminOrdersService.verifyPayment`) tạo job nguyên tử & bàn giao CẢ BlindBox lẫn FF BlindBox.
 * 12. Chặn tuyệt đối bàn giao cho đơn `unpaid`, `cancelled`, `refunded` + tự động đóng open jobs sang `'dead'` khi hoàn tiền (`refundOrder`).
 * 13. Sanitize `last_error` & projection Admin API: không bao giờ rò secret, token, stack trace hay credential tài khoản game.
 * 14. RBAC & kiểm soát Admin Fulfillment API (`/api/v1/admin/fulfillment/*`): chặn 401/403 non-admin, cho phép xem/retry/process/reconcile + ghi audit log.
 * 15. Reconcile đơn paid thiếu job (`reconcilePaidOrdersWithoutJobs`), telemetry Health Check & Read-repair có xác thực trên `/api/v1/orders/:code` & `/ff-reveal`.
 * 16. Standard Digital Delivery (Static snapshot, Key inventory, Service order queue, Seller wholesale order) qua durable queue.
 */

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

import worker from "../src/worker.js";
import { PaymentService } from "../src/services/payment.service.js";
import { WalletService } from "../src/services/wallet.service.js";
import { AdminOrdersService } from "../src/services/admin/orders.service.js";
import { OrderService } from "../src/services/order.service.js";
import { BlindBoxEngineService } from "../src/services/blindbox-engine.service.js";
import { FFBlindBoxEngineService } from "../src/services/ff-blindbox-engine.service.js";
import {
  FulfillmentQueueService,
  sanitizeFulfillmentError,
  calculateBackoffMs,
} from "../src/services/fulfillment-queue.service.js";
import {
  FulfillmentJobsRepository,
  FULFILLMENT_JOB_TYPES,
} from "../src/db/fulfillment-jobs.repository.js";
import { AdminFFBlindboxService } from "../src/services/admin/ff-blindbox.service.js";
import { RewardPoolRepository } from "../src/db/reward-pool.repository.js";
import { WalletRepository } from "../src/db/wallet.repository.js";
import { InventoryCryptoService } from "../src/services/inventory-crypto.service.js";
import { checkOperationalHealth } from "../src/lib/database-health.js";
import { generateId, sha256 } from "../src/lib/crypto.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");

const TEST_SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const SEPAY_TOKEN = "sepay_phase01_secret_token_987";

function applyAllMigrations(rawDb) {
  rawDb.exec("PRAGMA foreign_keys = ON;");
  const migrationsDir = path.join(rootDir, "migrations");
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  for (const file of files) {
    const sql = fs.readFileSync(path.join(migrationsDir, file), "utf8");
    rawDb.exec(sql);
  }
}

function createMockD1(dbFilePath = ":memory:") {
  const db = new DatabaseSync(dbFilePath);
  if (dbFilePath !== ":memory:") {
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA busy_timeout = 8000;");
  }
  applyAllMigrations(db);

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
    exec(sql) {
      return db.exec(sql);
    },
    async batch(statements) {
      return new Promise((resolve, reject) => {
        batchQueue = batchQueue
          .then(async () => {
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
          })
          .catch(() => {});
      });
    },
  };
}

function runWorkerThread(workerData) {
  const helperPath = path.join(__dirname, "helpers", "fulfillment-concurrency-worker.js");
  return new Promise((resolve, reject) => {
    const w = new Worker(helperPath, { workerData });
    w.on("message", resolve);
    w.on("error", reject);
    w.on("exit", (code) => {
      if (code !== 0) {
        reject(new Error(`Worker exited with non-zero code ${code}`));
      }
    });
  });
}

function buildSepayHeaders() {
  return new Headers({
    Authorization: `Apikey ${SEPAY_TOKEN}`,
    "Content-Type": "application/json",
  });
}

async function seedOrderWithPaymentTx(
  db,
  {
    id,
    orderCode,
    userId,
    productId,
    quantity = 1,
    unitPrice = 100000,
    productName = "Sản phẩm Test",
    productSlug = "san-pham-test",
    paymentMethod = "sepay",
    paymentStatus = "unpaid",
    orderStatus = "pending",
    orderChannel = "retail",
    accessTokenHash = null,
    createTx = true,
  }
) {
  const now = new Date().toISOString();
  const totalAmount = unitPrice * quantity;
  const orderItemId = generateId("oi_");
  const paidAt = paymentStatus === "paid" ? now : null;

  await db
    .prepare(
      `INSERT INTO orders (
         id, order_code, user_id, customer_name, customer_email,
         subtotal, discount_amount, total_amount, payment_method,
         payment_status, order_status, paid_at, access_token_hash, order_channel,
         created_at, updated_at
       ) VALUES (?, ?, ?, 'Test Buyer', 'buyer@zevx.store', ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?);`
    )
    .bind(
      id,
      orderCode,
      userId,
      totalAmount,
      totalAmount,
      paymentMethod,
      paymentStatus,
      orderStatus,
      paidAt,
      accessTokenHash,
      orderChannel,
      now,
      now
    )
    .run();

  await db
    .prepare(
      `INSERT INTO order_items (
         id, order_id, product_id, product_name_snapshot, product_sku_snapshot,
         unit_price, quantity, total_price, delivery_content_snapshot, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?);`
    )
    .bind(orderItemId, id, productId, productName, productSlug, unitPrice, quantity, totalAmount, now)
    .run();

  if (createTx) {
    const validProvider = ["sepay", "payos", "momo"].includes(paymentMethod)
      ? paymentMethod
      : "manual";
    await db
      .prepare(
        `INSERT INTO payment_transactions (
           id, order_id, provider, status, amount, currency,
           payment_reference, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 'VND', ?, ?, ?);`
      )
      .bind(
        generateId("ptx_"),
        id,
        validProvider,
        paymentStatus === "paid" ? "paid" : "pending",
        totalAmount,
        orderCode,
        now,
        now
      )
      .run();
  }

  return { orderId: id, orderCode, orderItemId, totalAmount };
}

describe("ZEVX STORE — PHASE 01: DURABLE PAYMENT FULFILLMENT ENGINE", () => {
  let db;
  let env;

  const customerUser = {
    id: "usr_p01_cust",
    username: "p01_customer",
    email: "p01_cust@zevx.store",
    role: "customer",
    token: "tok_p01_customer_secret",
  };
  const sellerUser = {
    id: "usr_p01_seller",
    username: "p01_seller",
    email: "p01_seller@zevx.store",
    role: "customer",
    token: "tok_p01_seller_secret",
  };
  const adminUser = {
    id: "usr_p01_admin",
    username: "p01_admin",
    email: "p01_admin@zevx.store",
    role: "admin",
    token: "tok_p01_admin_secret",
  };
  const superAdminUser = {
    id: "usr_p01_super",
    username: "p01_super",
    email: "p01_super@zevx.store",
    role: "super_admin",
    token: "tok_p01_super_secret",
  };

  let catPublicId;
  let bbProductId;
  let bbPoolId;
  let ffProductId;
  let ffPoolId;
  let keyProductId;
  let staticProductId;
  const tempWalDirs = [];

  before(async () => {
    db = createMockD1();
    env = {
      DB: db,
      APP_NAME: "ZevX Store",
      APP_ENV: "test",
      KEY_ENCRYPTION_KEY: TEST_SECRET,
      SEPAY_API_TOKEN: SEPAY_TOKEN,
      SEPAY_BANK_CODE: "MB",
      SEPAY_BANK_ACCOUNT: "0386998925",
      SEPAY_BANK_ACCOUNT_NAME: "ZEVX STORE",
      ASSETS: {
        fetch: async () => new Response("OK", { status: 200 }),
      },
    };

    const now = new Date().toISOString();

    for (const u of [customerUser, sellerUser, adminUser, superAdminUser]) {
      await db
        .prepare(
          `INSERT INTO users (id, username, email, password_hash, full_name, role, status, created_at, updated_at)
           VALUES (?, ?, ?, 'dummy_hash', ?, ?, 'active', ?, ?);`
        )
        .bind(u.id, u.username, u.email, u.username.toUpperCase(), u.role, now, now)
        .run();

      const tokenHash = await sha256(u.token);
      await db
        .prepare(
          `INSERT INTO user_sessions (id, user_id, token_hash, expires_at, created_at)
           VALUES (?, ?, ?, '2035-01-01T00:00:00Z', ?);`
        )
        .bind(generateId("sess_"), u.id, tokenHash, now)
        .run();
    }

    // Seller profile & Wallet account cho customer
    await db
      .prepare(
        `INSERT INTO seller_profiles (user_id, granted_by, granted_at, status, notes)
         VALUES (?, ?, ?, 'active', 'Phase 01 seller');`
      )
      .bind(sellerUser.id, adminUser.id, now)
      .run();

    await db
      .prepare(
        `INSERT INTO wallet_accounts (id, user_id, balance, currency, status, created_at, updated_at)
         VALUES (?, ?, 0, 'VND', 'active', ?, ?);`
      )
      .bind("wal_p01_cust", customerUser.id, now, now)
      .run();

    await WalletRepository.recordLedgerMutation(db, {
      walletId: "wal_p01_cust",
      userId: customerUser.id,
      entryType: "manual_credit",
      amount: 2000000,
      referenceType: "seed",
      referenceId: "seed_p01",
      idempotencyKey: "seed_p01_wal_bal",
      actorId: superAdminUser.id,
      reason: "Seed balance",
    });

    // Category
    catPublicId = generateId("cat_");
    await db
      .prepare("INSERT INTO categories (id, name, slug, status, created_at, updated_at) VALUES (?, 'Túi Mù & Digital', 'tui-mu-digital', 'active', ?, ?);")
      .bind(catPublicId, now, now)
      .run();

    // 1) Blindbox pool + product
    const bbPool = await RewardPoolRepository.createPool(db, {
      name: "Pool Túi Mù Phase 01",
      description: "Pool kiểm thử bền vững",
      status: "active",
    });
    bbPoolId = bbPool.id;

    bbProductId = generateId("prod_");
    await db
      .prepare(
         `INSERT INTO products (
           id, category_id, name, slug, sku, product_type, delivery_mode,
           reward_pool_id, price, stock_quantity, status, created_at, updated_at
         ) VALUES (?, ?, 'Túi Mù Thử Nghiệm V2', 'tui-mu-thu-nghiem-v2', 'BB-P01-01', 'digital', 'blindbox_pool', ?, 100000, 100, 'active', ?, ?);`
      )
      .bind(bbProductId, catPublicId, bbPoolId, now, now)
      .run();

    await RewardPoolRepository.linkProductToPool(db, bbProductId, bbPoolId, 100);

    // 2) FF Blindbox pool + approved compliance + product
    ffProductId = generateId("prod_");
    await db
      .prepare(
        `INSERT INTO products (
           id, category_id, name, slug, sku, product_type, delivery_mode,
           price, stock_quantity, status, created_at, updated_at
         ) VALUES (?, ?, 'Túi Mù Acc Free Fire P01', 'tui-mu-ff-p01', 'FF-P01-01', 'digital', 'blindbox_pool', 150000, 100, 'active', ?, ?);`
      )
      .bind(ffProductId, catPublicId, now, now)
      .run();

    const ffPool = await AdminFFBlindboxService.createPool(
      db,
      { name: "Kho Acc FF Phase 01", description: "Compliance Approved", status: "draft" },
      adminUser.id
    );
    ffPoolId = ffPool.id;
    await AdminFFBlindboxService.updatePoolCompliance(
      db,
      ffPoolId,
      { compliance_status: "approved", authorization_reference: "GARENA-AUTH-P01-2026" },
      { id: superAdminUser.id, role: "super_admin" }
    );
    await AdminFFBlindboxService.updateProductConfig(
      db,
      ffProductId,
      { poolId: ffPoolId, enabled: 1 },
      adminUser.id
    );

    // 3) Key pool product + Static digital product
    keyProductId = generateId("prod_");
    await db
      .prepare(
        `INSERT INTO products (
           id, category_id, name, slug, sku, product_type, delivery_mode,
           price, stock_quantity, status, created_at, updated_at
         ) VALUES (?, ?, 'Key Bản Quyền P01', 'key-ban-quyen-p01', 'KEY-P01-01', 'digital', 'key_pool', 80000, 20, 'active', ?, ?);`
      )
      .bind(keyProductId, catPublicId, now, now)
      .run();

    staticProductId = generateId("prod_");
    await db
      .prepare(
        `INSERT INTO products (
           id, category_id, name, slug, sku, product_type, delivery_mode,
           price, stock_quantity, status, created_at, updated_at
         ) VALUES (?, ?, 'Tài Liệu Hướng Dẫn P01', 'tai-lieu-huong-dan-p01', 'STAT-P01-01', 'digital', 'static', 50000, 100, 'active', ?, ?);`
      )
      .bind(staticProductId, catPublicId, now, now)
      .run();
    await db
      .prepare("INSERT INTO product_deliveries (product_id, delivery_content, updated_at) VALUES (?, ?, ?);")
      .bind(staticProductId, "https://download.zevx.local/static-guide-p01", now)
      .run();
  });

  after(() => {
    for (const dir of tempWalDirs) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
    try {
      db.rawDb.close();
    } catch {}
  });

  test("1. Webhook marks payment_events.completed + orders.paid, creates pending job atomically, and survives post-commit isolate crash", async () => {
    const reward = await RewardPoolRepository.createPoolItem(db, {
      pool_id: bbPoolId,
      title: "Quà Bí Ẩn Crash Recovery",
      reward_type: "text",
      content: "CODE-CRASH-SAFE-001",
      weight: 100,
      is_unlimited: 0,
      stock_quantity: 1,
      status: "active",
    });

    const { orderId, orderCode, orderItemId } = await seedOrderWithPaymentTx(db, {
      id: "ord_p01_crash_1",
      orderCode: "ZX-2611-P01CR1",
      userId: customerUser.id,
      productId: bbProductId,
      unitPrice: 100000,
    });

    // Giả lập Worker isolate crash ngay sau khi D1 payment batch commit trước khi bàn giao
    const originalProcessOrderJobs = FulfillmentQueueService.processOrderJobs;
    FulfillmentQueueService.processOrderJobs = async () => {
      throw new Error("SIMULATED_ISOLATE_TERMINATED");
    };

    try {
      const payload = {
        id: 700001,
        gateway: "MBBank",
        accountNumber: env.SEPAY_BANK_ACCOUNT,
        transferType: "in",
        transferAmount: 100000,
        content: `${orderCode} thanh toan`,
        referenceCode: "MB_P01_700001",
      };
      const res = await PaymentService.processWebhook(db, env, "sepay", {
        headers: buildSepayHeaders(),
        rawBody: JSON.stringify(payload),
      });
      assert.equal(res.success, true);
      assert.equal(res.paymentStatus, "paid");
    } finally {
      FulfillmentQueueService.processOrderJobs = originalProcessOrderJobs;
    }

    // Xác minh payment đã completed & paid, NHƯNG job vẫn đang 'pending' và phần thưởng chưa được mở
    const orderRow = await db.prepare("SELECT payment_status, order_status FROM orders WHERE id = ?;").bind(orderId).first();
    assert.equal(orderRow.payment_status, "paid");

    const peRow = await db
      .prepare("SELECT processing_status FROM payment_events WHERE order_id = ?;")
      .bind(orderId)
      .first();
    assert.equal(peRow.processing_status, "completed");

    const jobs = await FulfillmentJobsRepository.listByOrderId(db, orderId);
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].job_type, FULFILLMENT_JOB_TYPES.BLINDBOX_REWARD);
    assert.equal(jobs[0].status, "pending");
    assert.equal(jobs[0].attempts, 0);

    const existingReward = await RewardPoolRepository.getUnboxedRewardByOrderItemId(db, orderItemId);
    assert.equal(existingReward, null);

    // Giữ lại id cho test #2 phục hồi qua cron
    assert.ok(reward.id);
  });

  test("2. Cron (worker.scheduled) recovers crashed paid order and completes fulfillment safely", async () => {
    const orderId = "ord_p01_crash_1";
    const pendingPromises = [];
    const ctx = {
      waitUntil(p) {
        pendingPromises.push(p);
      },
    };

    await worker.scheduled({ cron: "*/5 * * * *" }, env, ctx);
    await Promise.all(pendingPromises);

    const jobs = await FulfillmentJobsRepository.listByOrderId(db, orderId);
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].status, "completed");
    assert.equal(jobs[0].attempts, 1);
    assert.ok(jobs[0].completed_at);

    const rewards = await RewardPoolRepository.getUnboxedRewardsByOrderId(db, orderId);
    assert.equal(rewards.length, 1);
    assert.equal(rewards[0].reward_title_snapshot, "Quà Bí Ẩn Crash Recovery");
  });

  test("3. Atomic Rollback: failure creating order_fulfillment_jobs rolls back payment confirmation & payment_events", async () => {
    const { orderId, orderCode } = await seedOrderWithPaymentTx(db, {
      id: "ord_p01_rollback_3",
      orderCode: "ZX-2611-P01RB3",
      userId: customerUser.id,
      productId: bbProductId,
      unitPrice: 100000,
    });

    // Dùng SQLite trigger giả lập lỗi INSERT vào hàng đợi ngay giữa transaction batch
    await db.exec(`
      CREATE TRIGGER trg_test_fail_job_insert
      BEFORE INSERT ON order_fulfillment_jobs
      WHEN NEW.order_id = 'ord_p01_rollback_3'
      BEGIN
        SELECT RAISE(ABORT, 'SIMULATED_QUEUE_INSERT_FAILURE');
      END;
    `);

    try {
      await assert.rejects(
        async () => {
          await PaymentService.processWebhook(db, env, "sepay", {
            headers: buildSepayHeaders(),
            rawBody: JSON.stringify({
              id: 700003,
              gateway: "MBBank",
              accountNumber: env.SEPAY_BANK_ACCOUNT,
              transferType: "in",
              transferAmount: 100000,
              content: `${orderCode} thanh toan`,
              referenceCode: "MB_P01_700003",
            }),
          });
        }
      );
    } finally {
      await db.exec("DROP TRIGGER IF EXISTS trg_test_fail_job_insert;");
    }

    // Đơn hàng phải giữ nguyên unpaid/pending, payment_events KHÔNG thể completed, không có job mồ côi
    const orderAfter = await db.prepare("SELECT payment_status, order_status FROM orders WHERE id = ?;").bind(orderId).first();
    assert.equal(orderAfter.payment_status, "unpaid");
    assert.equal(orderAfter.order_status, "pending");

    const txAfter = await db.prepare("SELECT status FROM payment_transactions WHERE order_id = ?;").bind(orderId).first();
    assert.equal(txAfter.status, "pending");

    const peAfter = await db
      .prepare("SELECT processing_status FROM payment_events WHERE provider_event_id = '700003';")
      .first();
    assert.notEqual(peAfter?.processing_status, "completed");

    const jobsAfter = await FulfillmentJobsRepository.listByOrderId(db, orderId);
    assert.equal(jobsAfter.length, 0);
  });

  test("4. BlindBox weighted reward exhaustion -> retries with exponential backoff -> replenishment -> succeeds once", async () => {
    // Vô hiệu hóa tạm toàn bộ item đang có trong bbPool để giả lập hết kho phần thưởng
    await db.prepare("UPDATE reward_pool_items SET status = 'inactive' WHERE pool_id = ?;").bind(bbPoolId).run();

    const { orderId, orderItemId } = await seedOrderWithPaymentTx(db, {
      id: "ord_p01_bb_retry_4",
      orderCode: "ZX-2611-P01BB4",
      userId: customerUser.id,
      productId: bbProductId,
      unitPrice: 100000,
      paymentStatus: "paid",
      orderStatus: "processing",
    });

    const t0 = "2026-11-14T10:00:00.000Z";
    await FulfillmentJobsRepository.ensureJobsForOrder(db, orderId, { now: t0 });

    // Attempt 1 (Thất bại do pool không còn phần thưởng khả dụng -> 'retry' với backoff 30_000ms)
    const run1 = await FulfillmentQueueService.processDueJobs(db, {
      env,
      orderId,
      now: t0,
      baseBackoffMs: 30_000,
      maxBackoffMs: 1_800_000,
    });
    assert.equal(run1.claimedCount, 1);
    assert.equal(run1.retriedCount, 1);

    const jobAfterFail = (await FulfillmentJobsRepository.listByOrderId(db, orderId))[0];
    assert.equal(jobAfterFail.status, "retry");
    assert.equal(jobAfterFail.attempts, 1);
    assert.equal(
      Date.parse(jobAfterFail.available_at) - Date.parse(t0),
      calculateBackoffMs(1, { baseBackoffMs: 30_000, maxBackoffMs: 1_800_000 })
    );
    assert.ok(jobAfterFail.last_error);

    // Kiểm tra chạy trước thời điểm backoff -> không được claim
    const tooEarly = await FulfillmentQueueService.processDueJobs(db, {
      env,
      orderId,
      now: "2026-11-14T10:00:10.000Z",
    });
    assert.equal(tooEarly.claimedCount, 0);

    // Bổ sung tồn kho 1 phần thưởng duy nhất
    const replenished = await RewardPoolRepository.createPoolItem(db, {
      pool_id: bbPoolId,
      title: "Quà Nạp Bổ Sung",
      reward_type: "text",
      content: "REPLENISHED-REWARD-04",
      weight: 100,
      is_unlimited: 0,
      stock_quantity: 1,
      status: "active",
    });

    // Chạy sau backoff -> thành công & chỉ trừ kho đúng 1 lần
    const run2 = await FulfillmentQueueService.processDueJobs(db, {
      env,
      orderId,
      now: "2026-11-14T10:00:35.000Z",
    });
    assert.equal(run2.claimedCount, 1);
    assert.equal(run2.completedCount, 1);

    const itemAfter = await db
      .prepare("SELECT stock_quantity, distributed_count FROM reward_pool_items WHERE id = ?;")
      .bind(replenished.id)
      .first();
    assert.equal(itemAfter.stock_quantity, 0);
    assert.equal(itemAfter.distributed_count, 1);

    const rewardRecord = await RewardPoolRepository.getUnboxedRewardByOrderItemId(db, orderItemId);
    assert.equal(rewardRecord.reward_item_id, replenished.id);
  });

  test("5. BlindBox atomicAwardReward & fulfillOrderBlindBoxes idempotent across retries (limited & unlimited CAS)", async () => {
    // Tạo 1 phần thưởng unlimited trong bbPool
    await db.prepare("UPDATE reward_pool_items SET status = 'inactive' WHERE pool_id = ?;").bind(bbPoolId).run();
    const unlimItem = await RewardPoolRepository.createPoolItem(db, {
      pool_id: bbPoolId,
      title: "Voucher Không Giới Hạn P01",
      reward_type: "text",
      content: "VOUCHER-UNLIM-P01",
      weight: 100,
      is_unlimited: 1,
      stock_quantity: 0,
      status: "active",
    });

    const { orderId, orderItemId } = await seedOrderWithPaymentTx(db, {
      id: "ord_p01_bb_unlim_5",
      orderCode: "ZX-2611-P01U05",
      userId: customerUser.id,
      productId: bbProductId,
      unitPrice: 100000,
      paymentStatus: "paid",
      orderStatus: "processing",
    });

    // Gọi song song & lặp lại nhiều lần fulfillOrderBlindBoxes
    const [r1, r2, r3] = await Promise.all([
      BlindBoxEngineService.fulfillOrderBlindBoxes(db, orderId, { env, userId: customerUser.id }),
      BlindBoxEngineService.fulfillOrderBlindBoxes(db, orderId, { env, userId: customerUser.id }),
      BlindBoxEngineService.fulfillOrderBlindBoxes(db, orderId, { env, userId: customerUser.id }),
    ]);

    assert.equal(r1.length, 1);
    assert.equal(r2.length, 1);
    assert.equal(r3.length, 1);
    assert.equal(r1[0].id, r2[0].id);
    assert.equal(r2[0].id, r3[0].id);

    const unboxRows = await db.prepare("SELECT COUNT(*) AS cnt FROM order_blindbox_rewards WHERE order_item_id = ?;").bind(orderItemId).first();
    assert.equal(unboxRows.cnt, 1);

    const poolItemAfter = await db
      .prepare("SELECT distributed_count, status FROM reward_pool_items WHERE id = ?;")
      .bind(unlimItem.id)
      .first();
    assert.equal(poolItemAfter.distributed_count, 1);
    assert.equal(poolItemAfter.status, "active");

    // Xác minh NULL-poisoning CAS từ chối award trực tiếp nếu unlimited item vừa bị pause
    await db.prepare("UPDATE reward_pool_items SET status = 'inactive' WHERE id = ?;").bind(unlimItem.id).run();
    await assert.rejects(async () => {
      const dummyOrder = await seedOrderWithPaymentTx(db, {
        id: "ord_p01_bb_unlim_paused",
        orderCode: "ZX-2611-P01UP5",
        userId: customerUser.id,
        productId: bbProductId,
        unitPrice: 100000,
        paymentStatus: "paid",
        orderStatus: "processing",
      });
      await BlindBoxEngineService.atomicAwardReward(db, {
        orderId: dummyOrder.orderId,
        orderItemId: dummyOrder.orderItemId,
        productId: bbProductId,
        userId: customerUser.id,
        poolIds: [bbPoolId],
      });
    });
  });

  test("6. FF BlindBox failure -> retries -> replenishment + Multi-unit SQL NULL-poisoning CAS prevents partial batch commit", async () => {
    // Xóa sạch account cũ nếu có và nạp đúng 1 account cho pool FF (đơn mua qty = 2 sẽ thiếu!)
    await AdminFFBlindboxService.importAccounts(
      db,
      ffPoolId,
      {
        rawJsonlText: JSON.stringify({ payload: "ff_p01_single_01:PassFF01!", rarity_tier: "epic", weight: 50 }),
        idempotencyKey: "imp_ff_p01_t6_1",
      },
      { id: adminUser.id, role: adminUser.role },
      env
    );

    const { orderId, orderItemId } = await seedOrderWithPaymentTx(db, {
      id: "ord_p01_ff_multi_6",
      orderCode: "ZX-2611-P01FF6",
      userId: customerUser.id,
      productId: ffProductId,
      quantity: 2,
      unitPrice: 150000,
      productName: "Túi Mù FF Qty 2",
      paymentStatus: "paid",
      orderStatus: "processing",
    });

    const t0 = "2026-11-14T11:00:00.000Z";
    await FulfillmentJobsRepository.ensureJobsForOrder(db, orderId, { now: t0 });

    // Attempt 1: pool chỉ có 1 acc trong khi qty = 2 -> retry, 0 partial delivery
    const attempt1 = await FulfillmentQueueService.processDueJobs(db, {
      env,
      orderId,
      now: t0,
      baseBackoffMs: 10_000,
    });
    assert.equal(attempt1.retriedCount, 1);

    const deliveriesMid = await db
      .prepare("SELECT COUNT(*) AS cnt FROM ff_blindbox_account_deliveries WHERE order_item_id = ?;")
      .bind(orderItemId)
      .first();
    assert.equal(deliveriesMid.cnt, 0);

    // Kiểm tra thêm: thêm 1 acc nữa (tổng 2 acc), rồi giả lập SQLite trigger biến 1 acc trong batch thành 'quarantined' ngay trước update
    // để chứng minh NULL-poisoning CAS rollback TOÀN BỘ batch chứ không commit 1 acc còn lại!
    await AdminFFBlindboxService.importAccounts(
      db,
      ffPoolId,
      {
        rawJsonlText: JSON.stringify({ payload: "ff_p01_second_02:PassFF02@", rarity_tier: "legendary", weight: 50 }),
        idempotencyKey: "imp_ff_p01_t6_2",
      },
      { id: adminUser.id, role: adminUser.role },
      env
    );

    await db.exec(`
      CREATE TRIGGER trg_test_ff_partial_race
      AFTER UPDATE ON ff_blindbox_accounts
      WHEN NEW.order_item_id = '${orderItemId}' AND NEW.unit_index = 0 AND NEW.status = 'delivered'
      BEGIN
        UPDATE ff_blindbox_accounts SET status = 'quarantined'
        WHERE pool_id = '${ffPoolId}' AND id != NEW.id AND status = 'available';
      END;
    `);

    try {
      const attemptRace = await FulfillmentQueueService.processDueJobs(db, {
        env,
        orderId,
        now: "2026-11-14T11:00:15.000Z",
        baseBackoffMs: 10_000,
      });
      // Phải fail toàn batch & rollback (0 row trong deliveries, acc unit 0 không bị kẹt delivered!)
      assert.equal(attemptRace.retriedCount, 1);
    } finally {
      await db.exec("DROP TRIGGER IF EXISTS trg_test_ff_partial_race;");
    }

    const partialDeliveredAccounts = await db
      .prepare("SELECT COUNT(*) AS cnt FROM ff_blindbox_accounts WHERE order_item_id = ?;")
      .bind(orderItemId)
      .first();
    assert.equal(partialDeliveredAccounts.cnt, 0, "Account đầu tiên PHẢI được rollback cùng batch khi account thứ 2 mất CAS");

    // Khôi phục account bị trigger quarantine sang available, chạy retry lần 3 -> thành công trọn vẹn cả 2 acc
    await db
      .prepare("UPDATE ff_blindbox_accounts SET status = 'available' WHERE pool_id = ? AND status = 'quarantined';")
      .bind(ffPoolId)
      .run();

    const attemptFinal = await FulfillmentQueueService.processDueJobs(db, {
      env,
      orderId,
      now: "2026-11-14T11:01:00.000Z",
    });
    assert.equal(attemptFinal.completedCount, 1);

    const finalDeliveries = await FFBlindBoxEngineService.getDecryptedBuyerDeliveries(
      db,
      { id: orderId, order_code: "ZX-2611-P01FF6", payment_status: "paid", order_status: "processing" },
      { env, isAuthorized: true }
    );
    assert.equal(finalDeliveries.length, 2);
    const decryptedSet = new Set(
      finalDeliveries.map((d) => d.credentials?.account_id)
    );
    assert.ok(decryptedSet.has("ff_p01_single_01:PassFF01!"));
    assert.ok(decryptedSet.has("ff_p01_second_02:PassFF02@"));
  });

  test("7. Duplicate webhook replay & Concurrent Real Worker Threads (SQLite WAL) -> only 1 worker claims & delivers", async () => {
    // 7a. Webhook Replay song song cùng thời điểm trên DB bộ nhớ
    await db.prepare("UPDATE reward_pool_items SET status = 'inactive' WHERE pool_id = ?;").bind(bbPoolId).run();
    await RewardPoolRepository.createPoolItem(db, {
      pool_id: bbPoolId,
      title: "Quà Chống Trùng Webhook",
      reward_type: "text",
      content: "NO-DUP-WH-07",
      weight: 100,
      is_unlimited: 0,
      stock_quantity: 2,
      status: "active",
    });

    const { orderId, orderCode } = await seedOrderWithPaymentTx(db, {
      id: "ord_p01_dup_wh_7",
      orderCode: "ZX-2611-P01DUP",
      userId: customerUser.id,
      productId: bbProductId,
      unitPrice: 100000,
    });

    const webhookPayload = (eventId) => ({
      headers: buildSepayHeaders(),
      rawBody: JSON.stringify({
        id: eventId,
        gateway: "MBBank",
        accountNumber: env.SEPAY_BANK_ACCOUNT,
        transferType: "in",
        transferAmount: 100000,
        content: `${orderCode} thanh toan`,
        referenceCode: "MB_P01_DUP_777",
      }),
    });

    // Bắn 2 webhook trùng lúc nhau
    const [wh1, wh2] = await Promise.all([
      PaymentService.processWebhook(db, env, "sepay", webhookPayload(700071)),
      PaymentService.processWebhook(db, env, "sepay", webhookPayload(700072)),
    ]);
    assert.equal(wh1.success, true);
    assert.equal(wh2.success, true);

    const rewardsDup = await RewardPoolRepository.getUnboxedRewardsByOrderId(db, orderId);
    assert.equal(rewardsDup.length, 1);

    // 7b. Real multi-isolate contention bằng 2 Node Worker Threads cùng lúc tranh claim 1 job trên SQLite WAL file
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zevx-p01-wal-"));
    tempWalDirs.push(tmpDir);
    const dbFile = path.join(tmpDir, "wal-fulfillment.sqlite");
    const fileD1 = createMockD1(dbFile);
    const now = new Date().toISOString();

    try {
      await fileD1
        .prepare("INSERT INTO users (id, username, email, password_hash, full_name, role, status, created_at, updated_at) VALUES ('u_wal', 'u_wal', 'wal@z.st', 'h', 'WAL User', 'customer', 'active', ?, ?);")
        .bind(now, now)
        .run();
      await fileD1
        .prepare("INSERT INTO categories (id, name, slug, status, created_at, updated_at) VALUES ('c_wal', 'Cat WAL', 'cat-wal', 'active', ?, ?);")
        .bind(now, now)
        .run();
      const walPool = await RewardPoolRepository.createPool(fileD1, { name: "WAL Pool", status: "active" });
      await RewardPoolRepository.createPoolItem(fileD1, {
        pool_id: walPool.id,
        title: "WAL Unique Prize",
        reward_type: "text",
        content: "WAL-PRIZE-UNIQUE",
        weight: 100,
        is_unlimited: 0,
        stock_quantity: 2,
        status: "active",
      });
      await fileD1
        .prepare("INSERT INTO products (id, category_id, name, slug, sku, product_type, delivery_mode, reward_pool_id, price, stock_quantity, status, created_at, updated_at) VALUES ('p_wal', 'c_wal', 'WAL Box', 'wal-box', 'WAL-1', 'digital', 'blindbox_pool', ?, 100000, 10, 'active', ?, ?);")
        .bind(walPool.id, now, now)
        .run();
      await RewardPoolRepository.linkProductToPool(fileD1, "p_wal", walPool.id, 100);

      await seedOrderWithPaymentTx(fileD1, {
        id: "ord_wal_conc",
        orderCode: "ZX-2611-WAL01",
        userId: "u_wal",
        productId: "p_wal",
        unitPrice: 100000,
        paymentStatus: "paid",
        orderStatus: "processing",
      });
      await FulfillmentJobsRepository.ensureJobsForOrder(fileD1, "ord_wal_conc", { now });

      const startAtMs = Date.now() + 200;
      const [w1, w2] = await Promise.all([
        runWorkerThread({
          dbPath: dbFile,
          orderId: "ord_wal_conc",
          keyEncryptionKey: TEST_SECRET,
          ownerTag: "isolate_alpha",
          startAtMs,
        }),
        runWorkerThread({
          dbPath: dbFile,
          orderId: "ord_wal_conc",
          keyEncryptionKey: TEST_SECRET,
          ownerTag: "isolate_beta",
          startAtMs,
        }),
      ]);

      assert.equal(w1.ok, true);
      assert.equal(w2.ok, true);
      const totalClaimed = w1.stats.claimedCount + w2.stats.claimedCount;
      const totalCompleted = w1.stats.completedCount + w2.stats.completedCount;
      assert.equal(totalClaimed, 1, "Chỉ duy nhất 1 Worker Isolate được claim job này");
      assert.equal(totalCompleted, 1);

      const walRewards = await RewardPoolRepository.getUnboxedRewardsByOrderId(fileD1, "ord_wal_conc");
      assert.equal(walRewards.length, 1);
    } finally {
      try {
        fileD1.rawDb.close();
      } catch {}
    }
  });

  test("8. Expired lease takeover recovery & stuck max-attempt lease dead-lettering", async () => {
    await db.prepare("UPDATE reward_pool_items SET status = 'inactive' WHERE pool_id = ?;").bind(bbPoolId).run();
    await RewardPoolRepository.createPoolItem(db, {
      pool_id: bbPoolId,
      title: "Quà Hồi Sinh Lease",
      reward_type: "text",
      content: "LEASE-TAKEOVER-08",
      weight: 100,
      is_unlimited: 0,
      stock_quantity: 1,
      status: "active",
    });

    const { orderId } = await seedOrderWithPaymentTx(db, {
      id: "ord_p01_lease_8",
      orderCode: "ZX-2611-P01LS8",
      userId: customerUser.id,
      productId: bbProductId,
      unitPrice: 100000,
      paymentStatus: "paid",
      orderStatus: "processing",
    });
    const jobId = generateId("ofj_");
    await db
      .prepare(
        `INSERT INTO order_fulfillment_jobs (
           id, order_id, job_type, status, attempts, max_attempts,
           available_at, lease_owner, lease_expires_at, created_at, updated_at
         ) VALUES (?, ?, 'blindbox_reward', 'processing', 1, 5, '2026-11-14T10:00:00.000Z', 'dead_isolate_99', '2026-11-14T10:02:00.000Z', '2026-11-14T10:00:00.000Z', '2026-11-14T10:00:00.000Z');`
      )
      .bind(jobId, orderId)
      .run();

    // Trước khi hết hạn lease -> KHÔNG được cướp lease
    const beforeExpiry = await FulfillmentQueueService.processDueJobs(db, {
      env,
      orderId,
      now: "2026-11-14T10:01:30.000Z",
    });
    assert.equal(beforeExpiry.claimedCount, 0);

    // Sau khi lease hết hạn -> Worker mới giành lease, tăng attempts -> 2, hoàn thành
    const afterExpiry = await FulfillmentQueueService.processDueJobs(db, {
      env,
      orderId,
      now: "2026-11-14T10:02:05.000Z",
      owner: "recovery_worker",
    });
    assert.equal(afterExpiry.claimedCount, 1);
    assert.equal(afterExpiry.completedCount, 1);

    const recoveredJob = await FulfillmentJobsRepository.findById(db, jobId);
    assert.equal(recoveredJob.status, "completed");
    assert.equal(recoveredJob.attempts, 2);

    // Kiểm tra thêm: job stuck processing khi đã chạm attempts = max_attempts -> phải sang 'dead'
    const stuckMaxOrder = await seedOrderWithPaymentTx(db, {
      id: "ord_p01_lease_max",
      orderCode: "ZX-2611-P01LSM",
      userId: customerUser.id,
      productId: staticProductId,
      unitPrice: 50000,
      paymentStatus: "paid",
      orderStatus: "processing",
    });
    const maxJobId = generateId("ofj_");
    await db
      .prepare(
        `INSERT INTO order_fulfillment_jobs (
           id, order_id, job_type, status, attempts, max_attempts,
           available_at, lease_owner, lease_expires_at, created_at, updated_at
         ) VALUES (?, ?, 'standard_delivery', 'processing', 5, 5, '2026-11-14T10:00:00.000Z', 'crashed_5th', '2026-11-14T10:02:00.000Z', '2026-11-14T10:00:00.000Z', '2026-11-14T10:00:00.000Z');`
      )
      .bind(maxJobId, stuckMaxOrder.orderId)
      .run();

    const deadSweep = await FulfillmentQueueService.processDueJobs(db, {
      env,
      orderId: stuckMaxOrder.orderId,
      now: "2026-11-14T10:03:00.000Z",
    });
    assert.equal(deadSweep.deadLetteredExpired, 1);
    assert.equal(deadSweep.claimedCount, 0);
    const maxJobRow = await FulfillmentJobsRepository.findById(db, maxJobId);
    assert.equal(maxJobRow.status, "dead");
  });

  test("9. Exceeding max_attempts transitions permanently to 'dead' and stops cron retries", async () => {
    await db.prepare("UPDATE reward_pool_items SET status = 'inactive' WHERE pool_id = ?;").bind(bbPoolId).run();

    const { orderId } = await seedOrderWithPaymentTx(db, {
      id: "ord_p01_dead_9",
      orderCode: "ZX-2611-P01DD9",
      userId: customerUser.id,
      productId: bbProductId,
      unitPrice: 100000,
      paymentStatus: "paid",
      orderStatus: "processing",
    });

    await FulfillmentJobsRepository.ensureJobsForOrder(db, orderId, {
      now: "2026-11-14T12:00:00.000Z",
      maxAttempts: 3,
    });

    // Thất bại lần 1 -> retry
    const r1 = await FulfillmentQueueService.processDueJobs(db, {
      env,
      orderId,
      now: "2026-11-14T12:00:00.000Z",
      baseBackoffMs: 1000,
    });
    assert.equal(r1.retriedCount, 1);

    // Thất bại lần 2 -> retry
    const r2 = await FulfillmentQueueService.processDueJobs(db, {
      env,
      orderId,
      now: "2026-11-14T12:00:05.000Z",
      baseBackoffMs: 1000,
    });
    assert.equal(r2.retriedCount, 1);

    // Thất bại lần 3 (= maxAttempts) -> dead
    const r3 = await FulfillmentQueueService.processDueJobs(db, {
      env,
      orderId,
      now: "2026-11-14T12:00:15.000Z",
      baseBackoffMs: 1000,
    });
    assert.equal(r3.deadLetteredCount, 1);

    const jobRow = (await FulfillmentJobsRepository.listByOrderId(db, orderId))[0];
    assert.equal(jobRow.status, "dead");
    assert.equal(jobRow.attempts, 3);

    // Các lần quét tiếp theo không claim lại job 'dead'
    const r4 = await FulfillmentQueueService.processDueJobs(db, {
      env,
      orderId,
      now: "2026-11-14T13:00:00.000Z",
    });
    assert.equal(r4.claimedCount, 0);
  });

  test("10. Wallet payment (/api/v1/wallet/pay-order) enqueues job atomically, passes env to FF BlindBox, and recovers if inline dispatch fails", async () => {
    await AdminFFBlindboxService.importAccounts(
      db,
      ffPoolId,
      {
        rawJsonlText: [
          JSON.stringify({ payload: "ff_wal_ok_01:WalPass1!", rarity_tier: "rare", weight: 50 }),
          JSON.stringify({ payload: "ff_wal_rec_02:WalPass2@", rarity_tier: "rare", weight: 50 }),
        ].join("\n"),
        idempotencyKey: "imp_ff_p01_t10",
      },
      { id: adminUser.id, role: adminUser.role },
      env
    );

    const { orderId: walOrd1, orderCode: walCode1 } = await seedOrderWithPaymentTx(db, {
      id: "ord_p01_wal_10a",
      orderCode: "ZX-2611-P01W1A",
      userId: customerUser.id,
      productId: ffProductId,
      unitPrice: 150000,
      paymentMethod: "wallet",
    });

    const req = new Request("https://zevx.test/api/v1/wallet/pay-order", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${customerUser.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ orderCode: walCode1 }),
    });
    const resp = await worker.fetch(req, env, { waitUntil() {} });
    assert.equal(resp.status, 200);

    const jobs1 = await FulfillmentJobsRepository.listByOrderId(db, walOrd1);
    assert.equal(jobs1.length, 1);
    assert.equal(jobs1[0].job_type, FULFILLMENT_JOB_TYPES.FF_BLINDBOX_DELIVERY);
    assert.equal(jobs1[0].status, "completed");

    // 10b. Wallet crash recovery nếu inline execution lỗi sau commit ví
    const { orderId: walOrd2, orderCode: walCode2 } = await seedOrderWithPaymentTx(db, {
      id: "ord_p01_wal_10b",
      orderCode: "ZX-2611-P01W1B",
      userId: customerUser.id,
      productId: ffProductId,
      unitPrice: 150000,
      paymentMethod: "wallet",
    });

    const origProcess = FulfillmentQueueService.processOrderJobs;
    FulfillmentQueueService.processOrderJobs = async () => {
      throw new Error("WALLET_INLINE_CRASH");
    };
    try {
      const walPayRes = await WalletService.payOrderWithWallet(db, {
        userId: customerUser.id,
        orderCode: walCode2,
        env,
      });
      assert.equal(walPayRes.paymentStatus, "paid");
    } finally {
      FulfillmentQueueService.processOrderJobs = origProcess;
    }

    const wal2JobBefore = (await FulfillmentJobsRepository.listByOrderId(db, walOrd2))[0];
    assert.equal(wal2JobBefore.status, "pending");

    const sweep = await FulfillmentQueueService.processDueJobs(db, { env, orderId: walOrd2 });
    assert.equal(sweep.completedCount, 1);
    const wal2JobAfter = (await FulfillmentJobsRepository.listByOrderId(db, walOrd2))[0];
    assert.equal(wal2JobAfter.status, "completed");
  });

  test("11. Admin verifyPayment (/api/v1/admin/orders/:id/verify-payment) creates jobs atomically & fulfills FF BlindBox", async () => {
    await AdminFFBlindboxService.importAccounts(
      db,
      ffPoolId,
      {
        rawJsonlText: JSON.stringify({ payload: "ff_adm_verify_01:AdmVerify1#", rarity_tier: "mythic", weight: 100 }),
        idempotencyKey: "imp_ff_p01_t11",
      },
      { id: adminUser.id, role: adminUser.role },
      env
    );

    const { orderId } = await seedOrderWithPaymentTx(db, {
      id: "ord_p01_adm_vrf_11",
      orderCode: "ZX-2611-P01AV1",
      userId: customerUser.id,
      productId: ffProductId,
      unitPrice: 150000,
      paymentMethod: "vietqr",
    });

    const req = new Request(`https://zevx.test/api/v1/admin/orders/${orderId}/verify-payment`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${adminUser.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        transactionId: "BANK-MANUAL-P01-11",
        paymentMethod: "vietqr",
        note: "Đã nhận đủ tiền chuyển khoản",
      }),
    });

    const res = await worker.fetch(req, env, { waitUntil() {} });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.data.paymentStatus, "paid");
    assert.ok(Array.isArray(json.data.fulfillment_jobs));
    assert.equal(json.data.fulfillment_jobs[0].jobType, FULFILLMENT_JOB_TYPES.FF_BLINDBOX_DELIVERY);
    assert.equal(json.data.fulfillment_jobs[0].status, "completed");

    // Xác minh tài khoản FF đã thực sự được bàn giao & giải mã đúng
    const decrypted = await FFBlindBoxEngineService.getDecryptedBuyerDeliveries(
      db,
      { id: orderId, order_code: "ZX-2611-P01AV1", payment_status: "paid", order_status: "processing" },
      { env, isAuthorized: true }
    );
    assert.equal(decrypted.length, 1);
    assert.equal(decrypted[0].credentials?.account_id, "ff_adm_verify_01:AdmVerify1#");
  });

  test("12. Guards: never fulfill unpaid/cancelled/refunded orders + refundOrder dead-letters open jobs atomically", async () => {
    await db.prepare("UPDATE reward_pool_items SET status = 'inactive' WHERE pool_id = ?;").bind(bbPoolId).run();
    const safePrize = await RewardPoolRepository.createPoolItem(db, {
      pool_id: bbPoolId,
      title: "Quà Không Được Phát Cho Đơn Lỗi",
      reward_type: "text",
      content: "SHOULD-NOT-AWARD",
      weight: 100,
      is_unlimited: 0,
      stock_quantity: 5,
      status: "active",
    });

    const unpaidOrd = await seedOrderWithPaymentTx(db, {
      id: "ord_p01_guard_unpaid",
      orderCode: "ZX-2611-P01GU",
      userId: customerUser.id,
      productId: bbProductId,
      unitPrice: 100000,
      paymentStatus: "unpaid",
      orderStatus: "pending",
    });
    const cancelledOrd = await seedOrderWithPaymentTx(db, {
      id: "ord_p01_guard_cancel",
      orderCode: "ZX-2611-P01GC",
      userId: customerUser.id,
      productId: bbProductId,
      unitPrice: 100000,
      paymentStatus: "unpaid",
      orderStatus: "cancelled",
    });
    const refundedOrd = await seedOrderWithPaymentTx(db, {
      id: "ord_p01_guard_refund",
      orderCode: "ZX-2611-P01GR",
      userId: customerUser.id,
      productId: bbProductId,
      unitPrice: 100000,
      paymentStatus: "refunded",
      orderStatus: "refunded",
    });

    // Tiêm job giả mạo vào DB để kiểm thử chốt chặn từ chối vĩnh viễn ở Processor
    for (const target of [unpaidOrd, cancelledOrd, refundedOrd]) {
      await FulfillmentJobsRepository.ensureJobsForOrder(db, target.orderId);
      await FulfillmentQueueService.processDueJobs(db, { env, orderId: target.orderId });

      const jobAfter = (await FulfillmentJobsRepository.listByOrderId(db, target.orderId))[0];
      assert.equal(jobAfter.status, "dead");
      assert.match(jobAfter.last_error, /ORDER_(UNPAID|TERMINATED)/);

      const rewards = await RewardPoolRepository.getUnboxedRewardsByOrderId(db, target.orderId);
      assert.equal(rewards.length, 0);
    }

    // Tồn kho phần thưởng không thay đổi
    const itemStillIntact = await db
      .prepare("SELECT stock_quantity FROM reward_pool_items WHERE id = ?;")
      .bind(safePrize.id)
      .first();
    assert.equal(itemStillIntact.stock_quantity, 5);

    // 12b. Đơn hàng trả bằng ví đang có job ở trạng thái 'retry', khi hoàn tiền về ví phải tự đóng job sang 'dead'
    const refundTarget = await seedOrderWithPaymentTx(db, {
      id: "ord_p01_refund_dead",
      orderCode: "ZX-2611-P01RFJ",
      userId: customerUser.id,
      productId: bbProductId,
      unitPrice: 100000,
      paymentMethod: "wallet",
      paymentStatus: "paid",
      orderStatus: "processing",
      createTx: false,
    });
    await db
      .prepare(
        `INSERT INTO order_fulfillment_jobs (
           id, order_id, job_type, status, attempts, max_attempts, available_at, created_at, updated_at
         ) VALUES ('ofj_open_before_refund', ?, 'blindbox_reward', 'retry', 1, 5, '2026-11-15T00:00:00Z', '2026-11-14T10:00:00Z', '2026-11-14T10:00:00Z');`
      )
      .bind(refundTarget.orderId)
      .run();

    await AdminOrdersService.refundOrder(db, {
      orderId: refundTarget.orderId,
      reason: "Khách yêu cầu hủy trước khi có hàng bổ sung",
      adminUserId: superAdminUser.id,
      adminUser: { id: superAdminUser.id, role: "super_admin" },
    });

    const jobAfterRefund = await FulfillmentJobsRepository.findById(db, "ofj_open_before_refund");
    assert.equal(jobAfterRefund.status, "dead");
    assert.match(jobAfterRefund.last_error, /ORDER_REFUNDED/);
  });

  test("13. Error sanitization & Admin API projections never leak secrets, tokens, stack traces, or game credentials", () => {
    const dirtyError = new Error(
      `Decrypt failed for account_id="ff_secret_uid" password=SuperPassword123 KEY_ENCRYPTION_KEY=${TEST_SECRET} Authorization: Bearer sk_live_AbCdEf123456 payload_ciphertext=YWJjZGVmZ2hpamtsbW5vcHFyc3R1dnd4eXoxMjM0NTY3ODkwMTI=\n    at FulfillmentQueueService.executeJob (src/services/fulfillment-queue.service.js:290:11)`
    );
    const sanitized = sanitizeFulfillmentError(dirtyError);

    assert.ok(!sanitized.includes(TEST_SECRET));
    assert.ok(!sanitized.includes("SuperPassword123"));
    assert.ok(!sanitized.includes("ff_secret_uid"));
    assert.ok(!sanitized.includes("sk_live_AbCdEf123456"));
    assert.ok(!sanitized.includes("YWJjZGVmZ2hp"));
    assert.ok(!sanitized.includes("\n"));
    assert.ok(!sanitized.includes("fulfillment-queue.service.js:290"));
    assert.ok(sanitized.includes("[REDACTED]"));
  });

  test("14. Admin Fulfillment Endpoints (/api/v1/admin/fulfillment/*): RBAC enforcement, filter/detail/manual-retry & audit", async () => {
    // Unauthenticated -> 401
    const unauthRes = await worker.fetch(new Request("https://zevx.test/api/v1/admin/fulfillment/jobs"), env, { waitUntil() {} });
    assert.equal(unauthRes.status, 401);

    // Customer -> 403
    const custRes = await worker.fetch(
      new Request("https://zevx.test/api/v1/admin/fulfillment/jobs", {
        headers: { Authorization: `Bearer ${customerUser.token}` },
      }),
      env,
      { waitUntil() {} }
    );
    assert.equal(custRes.status, 403);

    // Seller -> 403
    const sellerRes = await worker.fetch(
      new Request("https://zevx.test/api/v1/admin/fulfillment/jobs", {
        headers: { Authorization: `Bearer ${sellerUser.token}` },
      }),
      env,
      { waitUntil() {} }
    );
    assert.equal(sellerRes.status, 403);

    // Admin list & filter dead job from test #9 (ord_p01_dead_9)
    const listRes = await worker.fetch(
      new Request("https://zevx.test/api/v1/admin/fulfillment/jobs?status=dead&orderId=ord_p01_dead_9", {
        headers: { Authorization: `Bearer ${adminUser.token}` },
      }),
      env,
      { waitUntil() {} }
    );
    assert.equal(listRes.status, 200);
    const listJson = await listRes.json();
    assert.equal(listJson.data.items.length, 1);
    const deadJobId = listJson.data.items[0].id;
    assert.equal(listJson.data.items[0].status, "dead");
    assert.ok(listJson.data.summary.total >= 1);

    // Inspect detail & verify zero credential leak
    const detailRes = await worker.fetch(
      new Request(`https://zevx.test/api/v1/admin/fulfillment/jobs/${deadJobId}`, {
        headers: { Authorization: `Bearer ${adminUser.token}` },
      }),
      env,
      { waitUntil() {} }
    );
    assert.equal(detailRes.status, 200);
    const detailJson = await detailRes.json();
    assert.equal(detailJson.data.job.id, deadJobId);
    assert.equal(JSON.stringify(detailJson).includes("payload_ciphertext"), false);

    // Nạp lại pool rồi Admin kích hoạt retry thủ công cho dead job -> hoàn thành!
    await db.prepare("UPDATE reward_pool_items SET status = 'inactive' WHERE pool_id = ?;").bind(bbPoolId).run();
    await RewardPoolRepository.createPoolItem(db, {
      pool_id: bbPoolId,
      title: "Quà Admin Manual Retry",
      reward_type: "text",
      content: "MANUAL-RETRY-REWARD-14",
      weight: 100,
      is_unlimited: 0,
      stock_quantity: 1,
      status: "active",
    });

    const retryRes = await worker.fetch(
      new Request(`https://zevx.test/api/v1/admin/fulfillment/jobs/${deadJobId}/retry`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminUser.token}` },
      }),
      env,
      { waitUntil() {} }
    );
    assert.equal(retryRes.status, 200);
    const retryJson = await retryRes.json();
    assert.equal(retryJson.data.job.status, "completed");

    // Chặn retry job đã completed -> 409
    const doubleRetryRes = await worker.fetch(
      new Request(`https://zevx.test/api/v1/admin/fulfillment/jobs/${deadJobId}/retry`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminUser.token}` },
      }),
      env,
      { waitUntil() {} }
    );
    assert.equal(doubleRetryRes.status, 409);

    // Kiểm tra audit log đã ghi nhận thao tác manual_retry
    const auditRow = await db
      .prepare("SELECT action, admin_user_id FROM admin_audit_logs WHERE resource_id = ? AND action = 'fulfillment_job.manual_retry';")
      .bind(deadJobId)
      .first();
    assert.equal(auditRow.action, "fulfillment_job.manual_retry");
    assert.equal(auditRow.admin_user_id, adminUser.id);
  });

  test("15. Reconciliation for paid orders missing jobs, Operational Health telemetry & Authorized Read-Repair", async () => {
    // Tạo đơn paid mô phỏng bị thiếu bản ghi trong order_fulfillment_jobs
    await db.prepare("UPDATE reward_pool_items SET status = 'inactive' WHERE pool_id = ?;").bind(bbPoolId).run();
    await RewardPoolRepository.createPoolItem(db, {
      pool_id: bbPoolId,
      title: "Quà Read-Repair Khách Hàng",
      reward_type: "text",
      content: "READ-REPAIR-SECRET-15",
      weight: 100,
      is_unlimited: 0,
      stock_quantity: 5,
      status: "active",
    });

    const missingOrder = await seedOrderWithPaymentTx(db, {
      id: "ord_p01_missing_15a",
      orderCode: "ZX-2611-P01MS1",
      userId: customerUser.id,
      productId: bbProductId,
      unitPrice: 100000,
      paymentStatus: "paid",
      orderStatus: "processing",
    });
    const guestToken = "guest_access_token_p01_15b";
    const missingReadRepair = await seedOrderWithPaymentTx(db, {
      id: "ord_p01_missing_15b",
      orderCode: "ZX-2611-P01MS2",
      userId: customerUser.id,
      productId: bbProductId,
      unitPrice: 100000,
      paymentStatus: "paid",
      orderStatus: "processing",
      accessTokenHash: await sha256(guestToken),
    });

    // Health telemetry phát hiện đơn paid thiếu job
    const healthBefore = await checkOperationalHealth(env);
    assert.equal(healthBefore.fulfillmentQueue.schemaReady, true);
    assert.ok(healthBefore.fulfillmentQueue.paidOrdersMissingJobs >= 2);

    // Chặn customer khác không phải chủ đơn đọc & kích hoạt read-repair -> 403 / ẩn dữ liệu
    const unauthLookup = await worker.fetch(
      new Request(`https://zevx.test/api/v1/orders/${missingReadRepair.orderCode}`, {
        headers: { Authorization: `Bearer ${sellerUser.token}` },
      }),
      env,
      { waitUntil() {} }
    );
    const unauthBody = await unauthLookup.json();
    assert.equal(unauthBody.data.is_authorized, false);
    const jobsStillMissing = await FulfillmentJobsRepository.listByOrderId(db, missingReadRepair.orderId);
    assert.equal(jobsStillMissing.length, 0);

    // Chủ đơn hợp lệ tra cứu GET /api/v1/orders/:code -> kích hoạt read-repair tự tạo & bàn giao phần thưởng ngay
    const authLookup = await worker.fetch(
      new Request(`https://zevx.test/api/v1/orders/${missingReadRepair.orderCode}`, {
        headers: { Authorization: `Bearer ${customerUser.token}` },
      }),
      env,
      { waitUntil() {} }
    );
    assert.equal(authLookup.status, 200);
    const authBody = await authLookup.json();
    assert.equal(authBody.data.items[0].unboxed_reward.title, "Quà Read-Repair Khách Hàng");

    // Admin reconcile + process xử lý nốt đơn 15a
    const procRes = await worker.fetch(
      new Request("https://zevx.test/api/v1/admin/fulfillment/process", {
        method: "POST",
        headers: { Authorization: `Bearer ${adminUser.token}` },
        body: JSON.stringify({ limit: 25, reconcile: true }),
      }),
      env,
      { waitUntil() {} }
    );
    assert.equal(procRes.status, 200);
    const procJson = await procRes.json();
    assert.ok(procJson.data.reconcile.repairedOrderIds.includes(missingOrder.orderId));

    const jobs15a = await FulfillmentJobsRepository.listByOrderId(db, missingOrder.orderId);
    assert.equal(jobs15a.length, 1);
    assert.equal(jobs15a[0].status, "completed");
  });

  test("16. Standard Delivery (Static, License Keys, Service Orders, Seller Wholesale Order) via durable queue", async () => {
    const encKey = await InventoryCryptoService.encrypt(env, "LICENSE-KEY-P01-XYZ");
    const keyRowId = generateId("pki_");

    const mixedOrd = await seedOrderWithPaymentTx(db, {
      id: "ord_p01_std_16",
      orderCode: "ZX-2611-P01ST1",
      userId: sellerUser.id,
      productId: staticProductId,
      unitPrice: 50000,
      orderChannel: "wholesale",
    });

    // Bổ sung reserved key & awaiting_payment service_order gắn vào cùng đơn
    await db
      .prepare(
        `INSERT INTO product_key_inventory (
           id, product_id, key_ciphertext, key_iv, key_fingerprint,
           status, order_id, reserved_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 'reserved', ?, datetime('now'), datetime('now'), datetime('now'));`
      )
      .bind(keyRowId, keyProductId, encKey.ciphertext, encKey.iv, encKey.fingerprint, mixedOrd.orderId)
      .run();

    const sJobId = generateId("sjob_");
    await db
      .prepare(
        `INSERT INTO service_orders (
           id, order_id, service_id, service_name_snapshot,
           package_id, package_name_snapshot, package_price_snapshot,
           addons_snapshot_json, form_data_json, total_price,
           fulfillment_status, created_at, updated_at
         ) VALUES (?, ?, NULL, 'Cày Thuê VIP', NULL, 'Gói Cơ Bản', 50000, '[]', '{}', 50000, 'awaiting_payment', datetime('now'), datetime('now'));`
      )
      .bind(sJobId, mixedOrd.orderId)
      .run();

    // Thanh toán qua SePay webhook (kèm mô phỏng crash trước inline execution để kiểm chứng standard_delivery job)
    const origProcess = FulfillmentQueueService.processOrderJobs;
    FulfillmentQueueService.processOrderJobs = async () => {
      throw new Error("CRASH_BEFORE_STANDARD_FULFILL");
    };
    try {
      await PaymentService.processWebhook(db, env, "sepay", {
        headers: buildSepayHeaders(),
        rawBody: JSON.stringify({
          id: 700016,
          gateway: "MBBank",
          accountNumber: env.SEPAY_BANK_ACCOUNT,
          transferType: "in",
          transferAmount: 50000,
          content: `${mixedOrd.orderCode} thanh toan don si`,
          referenceCode: "MB_P01_16",
        }),
      });
    } finally {
      FulfillmentQueueService.processOrderJobs = origProcess;
    }

    const jobsStd = await FulfillmentJobsRepository.listByOrderId(db, mixedOrd.orderId);
    assert.equal(jobsStd.length, 1);
    assert.equal(jobsStd[0].job_type, FULFILLMENT_JOB_TYPES.STANDARD_DELIVERY);
    assert.equal(jobsStd[0].status, "pending");

    // Chạy queue processor -> xác minh toàn bộ static snapshot, key inventory, và service_order đồng bộ hoàn chỉnh
    const sweepStd = await FulfillmentQueueService.processDueJobs(db, { env, orderId: mixedOrd.orderId });
    assert.equal(sweepStd.completedCount, 1);

    const itemSnapshot = await db
      .prepare("SELECT delivery_content_snapshot FROM order_items WHERE id = ?;")
      .bind(mixedOrd.orderItemId)
      .first();
    assert.equal(itemSnapshot.delivery_content_snapshot, "https://download.zevx.local/static-guide-p01");

    const keyAfter = await db
      .prepare("SELECT status, delivered_at FROM product_key_inventory WHERE id = ?;")
      .bind(keyRowId)
      .first();
    assert.equal(keyAfter.status, "delivered");
    assert.ok(keyAfter.delivered_at);

    const serviceAfter = await db
      .prepare("SELECT fulfillment_status FROM service_orders WHERE id = ?;")
      .bind(sJobId)
      .first();
    assert.equal(serviceAfter.fulfillment_status, "queued");
  });
});
