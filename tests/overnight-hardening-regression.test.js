/**
 * Overnight Hardening Regression Suite — ZevX Store V2
 *
 * Kiểm thử hồi quy cho các bản vá phiên làm việc ban đêm:
 *  A. Seller API dispatch qua Worker router (trước đây 404 vì thiếu tuyến).
 *  B. Guard số lượng túi mù (chặn thu tiền N lần mà chỉ phát 1 phần thưởng).
 *  C. Seller cancel: hoàn kho sản phẩm tĩnh đúng số lượng (không còn wipe stock về 0) + CAS chống race.
 *  D. Seller checkout CAS: chặn bán vượt tồn (oversell) bằng NULL-poisoning.
 *  E. Order expiry: tự động hủy đơn pending quá hạn, hoàn kho đúng 1 lần (guard UNIQUE).
 *  F. Wallet topup: overpay chỉ ghi có đúng số tiền yêu cầu; giao dịch trùng trên phiên completed bị ghi đối soát.
 *  G. Auth: thống nhất thông báo đăng ký (chống enumeration), khóa đăng nhập theo định danh, phiên NaN fail-closed.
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

import worker from "../src/worker.js";
import { UserService } from "../src/services/user.service.js";
import { OrderService } from "../src/services/order.service.js";
import { OrderExpiryService } from "../src/services/order-expiry.service.js";
import { SellerOrderService } from "../src/services/seller/seller-order.service.js";
import { SellerCartService } from "../src/services/seller/seller-cart.service.js";
import { WalletService } from "../src/services/wallet.service.js";
import { generateRandomToken } from "../src/lib/crypto.js";

function createInMemoryD1() {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");

  function createStmt(sql, boundParams = []) {
    return {
      bind(...params) {
        return createStmt(sql, params);
      },
      async first() {
        const stmt = db.prepare(sql);
        const row = stmt.get(...boundParams);
        return row || null;
      },
      async all() {
        const stmt = db.prepare(sql);
        const results = stmt.all(...boundParams);
        return { results, meta: {} };
      },
      async run() {
        const stmt = db.prepare(sql);
        const result = stmt.run(...boundParams);
        return {
          meta: {
            changes: result.changes,
            last_row_id: Number(result.lastInsertRowid),
          },
        };
      },
    };
  }

  return {
    raw: db,
    prepare(sql) {
      return createStmt(sql);
    },
    async batch(statements) {
      db.exec("BEGIN TRANSACTION;");
      try {
        const results = [];
        for (const stmt of statements) {
          const res = await stmt.run();
          results.push(res);
        }
        db.exec("COMMIT;");
        return results;
      } catch (err) {
        db.exec("ROLLBACK;");
        throw err;
      }
    },
  };
}

function loadAllMigrations(d1) {
  const migrationsDir = path.join(rootDir, "migrations");
  const migrationFiles = fs.readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort();
  for (const file of migrationFiles) {
    d1.raw.exec(fs.readFileSync(path.join(migrationsDir, file), "utf8"));
  }
}

const TEST_SECRET = "unit_test_key_encryption_secret_for_regression_suite_only";

function buildEnv(db) {
  return {
    DB: db,
    APP_NAME: "ZevX Store",
    APP_ENV: "test",
    KEY_ENCRYPTION_KEY: TEST_SECRET,
    SEPAY_API_TOKEN: "mock_sepay_token_test",
    SEPAY_BANK_CODE: "MB",
    SEPAY_BANK_ACCOUNT: "0386998925",
    SEPAY_BANK_ACCOUNT_NAME: "ZEVX STORE",
  };
}

async function seedUser(db, { id, username, email, role = "customer" }) {
  const now = new Date().toISOString();
  db.raw
    .prepare(
      "INSERT INTO users (id, username, email, full_name, role, status, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'active', 'x', ?, ?);"
    )
    .run(id, username, email, username, role, now, now);
}

async function seedSellerProfile(db, userId, grantedBy) {
  const now = new Date().toISOString();
  db.raw
    .prepare(
      "INSERT INTO seller_profiles (user_id, granted_by, granted_at, status, notes) VALUES (?, ?, ?, 'active', 'test seed');"
    )
    .run(userId, grantedBy, now);
}

async function seedCategory(db, { id, slug, name, accessScope = "public" }) {
  const now = new Date().toISOString();
  db.raw
    .prepare(
      "INSERT INTO categories (id, name, slug, description, access_scope, status, sort_order, created_at, updated_at) VALUES (?, ?, ?, NULL, ?, 'active', 0, ?, ?);"
    )
    .run(id, name, slug, accessScope, now, now);
}

async function seedProduct(db, p) {
  const now = new Date().toISOString();
  db.raw
    .prepare(
      `INSERT INTO products (
        id, category_id, name, slug, sku, price, stock_quantity, sold_count, views_count,
        status, delivery_mode, channel, is_unlimited, product_type, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, 'active', ?, ?, ?, ?, ?, ?);`
    )
    .run(
      p.id,
      p.categoryId,
      p.name,
      p.slug,
      p.sku || `sku_${p.id}`,
      p.price,
      p.stockQuantity ?? 10,
      p.deliveryMode ?? "static",
      p.channel ?? "retail",
      p.isUnlimited ?? 0,
      p.productType ?? "digital",
      now,
      now
    );
}

async function seedKeyPool(db, productId, count, prefix = "key") {
  const now = new Date().toISOString();
  for (let i = 0; i < count; i++) {
    db.raw
      .prepare(
        `INSERT INTO product_key_inventory (
          id, product_id, key_ciphertext, key_iv, key_fingerprint, status, created_at, updated_at
        ) VALUES (?, ?, 'ct', 'iv', ?, 'available', ?, ?);`
      )
      .run(`${prefix}_${productId}_${i}_${generateRandomToken(4)}`, productId, `fp_${productId}_${i}`, now, now);
  }
}

async function seedOrder(db, { orderId, orderCode, userId, product, quantity, paymentStatus = "unpaid", orderStatus = "pending", createdAt }) {
  const now = createdAt || new Date().toISOString();
  db.raw
    .prepare(
      `INSERT INTO orders (
        id, order_code, user_id, customer_name, customer_email, subtotal, total_amount,
        payment_method, payment_status, order_status, created_at, updated_at
      ) VALUES (?, ?, ?, 'Tester', 't@t.local', ?, ?, 'sepay', ?, ?, ?, ?);`
    )
    .run(orderId, orderCode, userId, product.price * quantity, product.price * quantity, paymentStatus, orderStatus, now, now);
  db.raw
    .prepare(
      `INSERT INTO order_items (id, order_id, product_id, product_name_snapshot, product_sku_snapshot, unit_price, quantity, total_price, created_at)
       VALUES (?, ?, ?, ?, 'sku', ?, ?, ?, ?);`
    )
    .run(`item_${orderId}`, orderId, product.id, product.name, product.price, quantity, product.price * quantity, now);
}

// ============================================================================
// FIXTURES CHUNG
// ============================================================================

let d1;
let env;
let customer;
let seller;

before(async () => {
  d1 = createInMemoryD1();
  loadAllMigrations(d1);
  env = buildEnv(d1);

  customer = { id: "usr_cust_x1", username: "cust_x", email: "cust_x@t.local" };
  seller = { id: "usr_seller_x1", username: "seller_x", email: "seller_x@t.local" };
  await seedUser(d1, customer);
  await seedUser(d1, seller);
  await seedSellerProfile(d1, seller.id, seller.id);
});

// ============================================================================
// A. SELLER API DISPATCH QUA WORKER ROUTER
// ============================================================================

describe("A. Seller API được điều phối qua Worker router", () => {
  test("A1. /api/v1/seller/profile không đăng nhập trả 401 (trước đây là 404 API_NOT_FOUND)", async () => {
    const req = new Request("https://zevx.store/api/v1/seller/profile", { method: "GET" });
    const res = await worker.fetch(req, env, { waitUntil: () => {} });
    assert.equal(res.status, 401);
    const body = await res.json();
    assert.notEqual(body?.error?.code, "API_NOT_FOUND");
  });

  test("A2. /api/v1/seller/categories với customer thường trả 403 (không rò rỉ cổng sỉ)", async () => {
    const reg = await UserService.login(d1, { identifier: customer.email, password: "Whatever123!" }).catch(() => null);
    // customer được tạo trực tiếp bằng SQL nên đăng nhập không thành công — dùng session thủ công
    const rawToken = "reg_test_seller_dispatch_token_32b";
    const { sha256 } = await import("../src/lib/crypto.js");
    const tokenHash = await sha256(rawToken);
    d1.raw
      .prepare(
        "INSERT INTO user_sessions (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?);"
      )
      .run(`sess_${generateRandomToken(6)}`, customer.id, tokenHash, new Date(Date.now() + 86400000).toISOString(), new Date().toISOString());

    const req = new Request("https://zevx.store/api/v1/seller/categories", {
      method: "GET",
      headers: { Cookie: `zevx_session=${rawToken}` },
    });
    const res = await worker.fetch(req, env, { waitUntil: () => {} });
    assert.equal(res.status, 403);
  });
});

// ============================================================================
// B. BLIND BOX QUANTITY GUARD
// ============================================================================

describe("B. Túi mù chỉ cho phép mua số lượng 1", () => {
  test("B1. Đơn blind_box số lượng 2 bị từ chối ngay tại server", async () => {
    await seedCategory(d1, { id: "cat_bb", slug: "blind-box-cat", name: "Túi mù" });
    // product_type 'blind_box' là convention của repository (product có reward_pool_id → blind_box)
    d1.raw
      .prepare("INSERT INTO reward_pools (id, name, status) VALUES ('pool_bb_1', 'Pool thử', 'active');")
      .run();
    d1.raw
      .prepare(
        "INSERT INTO reward_pool_items (id, pool_id, title, reward_type, content, weight, is_unlimited, stock_quantity, status) VALUES ('rpi_bb_1', 'pool_bb_1', 'Quà A', 'text', 'NOEL-123', 1, 1, 0, 'active');"
      )
      .run();
    await seedProduct(d1, {
      id: "prod_bb_1",
      categoryId: "cat_bb",
      name: "Túi Mù Thử",
      slug: "tui-mu-thu",
      price: 50000,
      productType: "digital",
      deliveryMode: "blindbox_pool",
      stockQuantity: 0,
      isUnlimited: 1,
    });
    d1.raw.prepare("UPDATE products SET reward_pool_id = 'pool_bb_1' WHERE id = 'prod_bb_1';").run();

    await assert.rejects(
      async () => {
        await OrderService.createOrder(d1, {
          userId: customer.id,
          customerName: "Tester",
          customerEmail: customer.email,
          customerPhone: "0900000000",
          paymentMethod: "sepay",
          items: [{ productId: "prod_bb_1", quantity: 2 }],
        });
      },
      (err) => err?.code === "BLIND_BOX_QUANTITY_LIMIT" || String(err?.message).includes("túi mù")
    );
  });
});

// ============================================================================
// C + D. SELLER CHECKOUT CAS & CANCEL RESTORE
// ============================================================================

describe("C. Seller checkout CAS và cancel hoàn kho đúng", () => {
  let wholesaleStatic;
  let wholesaleKeyPool;

  before(async () => {
    await seedCategory(d1, { id: "cat_ws", slug: "wholesale-cat", name: "Sỉ" });
    wholesaleStatic = {
      id: "prod_ws_static",
      categoryId: "cat_ws",
      name: "Sỉ Phần Mềm Tĩnh",
      slug: "si-phan-mem-tinh",
      price: 20000,
      stockQuantity: 5,
      channel: "wholesale",
      deliveryMode: "static",
      deliveryContent: "LINK-CHUNG",
    };
    wholesaleKeyPool = {
      id: "prod_ws_pool",
      categoryId: "cat_ws",
      name: "Sỉ Key Pool",
      slug: "si-key-pool",
      price: 30000,
      stockQuantity: 3,
      channel: "wholesale",
      deliveryMode: "key_pool",
    };
    await seedProduct(d1, wholesaleStatic);
    await seedProduct(d1, wholesaleKeyPool);
    await seedKeyPool(d1, wholesaleKeyPool.id, 3, "wpk");
  });

  test("C1. Checkout sỉ trừ đúng tồn kho tĩnh và key pool", async () => {
    const cart = await SellerCartService.getOrCreateCart(d1, seller.id);
    await SellerCartService.addItem(d1, { userId: seller.id, productId: wholesaleStatic.id, quantity: 2 });
    await SellerCartService.addItem(d1, { userId: seller.id, productId: wholesaleKeyPool.id, quantity: 1 });

    const checkoutResult = await SellerOrderService.checkout(d1, env, {
      userId: seller.id,
      note: "Test checkout",
    });
    const order = checkoutResult?.order;

    assert.ok(order?.order_code?.startsWith("ZX-WH-"), "Đơn sỉ phải có mã ZX-WH");

    const staticRow = d1.raw.prepare("SELECT stock_quantity, sold_count FROM products WHERE id = ?;").get(wholesaleStatic.id);
    assert.equal(staticRow.stock_quantity, 3, "Tồn kho tĩnh phải trừ 2");
    assert.equal(staticRow.sold_count, 2, "sold_count phải tăng 2");

    const poolRow = d1.raw.prepare("SELECT stock_quantity FROM products WHERE id = ?;").get(wholesaleKeyPool.id);
    assert.equal(poolRow.stock_quantity, 2, "Kho pool phải trừ 1");

    const reservedKeys = d1.raw
      .prepare("SELECT COUNT(*) AS c FROM product_key_inventory WHERE product_id = ? AND status = 'reserved';")
      .get(wholesaleKeyPool.id);
    assert.equal(reservedKeys.c, 1, "1 key phải được giữ chỗ");

    globalThis.__regTestWholesaleOrder = order;
  });

  test("C2. Cancel hoàn đúng tồn kho tĩnh (không wipe về 0), giải phóng key, mở bán lại", async () => {
    const order = globalThis.__regTestWholesaleOrder;
    const cancelled = await SellerOrderService.cancelUnpaidOrder(d1, {
      orderCode: order.order_code,
      userId: seller.id,
      reason: "Regression test",
    });
    assert.equal(cancelled.order_status, "cancelled");

    const staticRow = d1.raw.prepare("SELECT stock_quantity, sold_count, status FROM products WHERE id = ?;").get(wholesaleStatic.id);
    assert.equal(staticRow.stock_quantity, 5, "Tồn kho tĩnh phải hoàn về đúng 5 (KHÔNG phải 0)");
    assert.equal(staticRow.sold_count, 0, "sold_count phải hạ về 0");
    assert.equal(staticRow.status, "active");

    const poolRow = d1.raw.prepare("SELECT stock_quantity FROM products WHERE id = ?;").get(wholesaleKeyPool.id);
    assert.equal(poolRow.stock_quantity, 3, "Kho pool phải sync về 3 sau khi giải phóng key");

    const reservedKeys = d1.raw
      .prepare("SELECT COUNT(*) AS c FROM product_key_inventory WHERE product_id = ? AND status = 'reserved';")
      .get(wholesaleKeyPool.id);
    assert.equal(reservedKeys.c, 0, "Không còn key bị giữ");
  });

  test("C3. Checkout khi kho không đủ sẽ bị chặn (CAS NULL-poisoning), không tạo đơn", async () => {
    // Kho tĩnh còn 5, đặt 6 → vượt → phải ném lỗi (cart pre-check hoặc checkout CAS) và không trừ kho
    const before = d1.raw.prepare("SELECT stock_quantity FROM products WHERE id = ?;").get(wholesaleStatic.id).stock_quantity;
    await assert.rejects(
      async () => {
        await SellerCartService.addItem(d1, { userId: seller.id, productId: wholesaleStatic.id, quantity: 6 });
        await SellerOrderService.checkout(d1, env, { userId: seller.id, note: "oversell attempt" });
      },
      () => true // Bất kể loại lỗi cụ thể, điều kiện quan trọng: KHÔNG tạo đơn, KHÔNG trừ kho
    );

    const after = d1.raw.prepare("SELECT stock_quantity FROM products WHERE id = ?;").get(wholesaleStatic.id).stock_quantity;
    assert.equal(after, before, "Tồn kho không được đổi khi checkout thất bại");
    const orderCount = d1.raw
      .prepare("SELECT COUNT(*) AS c FROM orders WHERE order_channel = 'wholesale';")
      .get();
    assert.equal(orderCount.c, 1, "Vẫn chỉ có đúng 1 đơn sỉ (đơn C1)");
  });

  test("C4. Không thể hủy đơn đã thanh toán (CAS chặn)", async () => {
    const orderId = "ord_paid_ws1";
    const now = new Date().toISOString();
    d1.raw
      .prepare(
        `INSERT INTO orders (id, order_code, user_id, customer_name, customer_email, subtotal, total_amount,
          payment_method, payment_status, order_status, order_channel, created_at, updated_at)
         VALUES (?, 'ZX-WH-PAID-01', ?, 'S', 's@t.local', 100, 100, 'sepay', 'paid', 'pending', 'wholesale', ?, ?);`
      )
      .run(orderId, seller.id, now, now);

    await assert.rejects(
      async () => {
        await SellerOrderService.cancelUnpaidOrder(d1, {
          orderCode: "ZX-WH-PAID-01",
          userId: seller.id,
        });
      },
      (err) => String(err?.message).includes("đã thanh toán")
    );
  });
});

// ============================================================================
// E. ORDER EXPIRY
// ============================================================================

describe("E. Tự động hết hạn đơn pending quá hạn", () => {
  test("E1. Đơn pending quá 60 phút bị hủy, hoàn kho, giải phóng key, ghi guard đúng 1 lần", async () => {
    await seedCategory(d1, { id: "cat_exp", slug: "exp-cat", name: "Exp" });
    const staticProd = {
      id: "prod_exp_static",
      categoryId: "cat_exp",
      name: "Sản Phẩm Quá Hạn",
      slug: "san-pham-qua-han",
      price: 40000,
      stockQuantity: 7,
    };
    await seedProduct(d1, staticProd);

    const staleTime = new Date(Date.now() - 90 * 60 * 1000).toISOString();
    await seedOrder(d1, {
      orderId: "ord_stale_1",
      orderCode: "ZX2601STALE01",
      userId: customer.id,
      product: staticProd,
      quantity: 3,
      createdAt: staleTime,
    });

    // Giả lập kho đã bị trừ lúc tạo đơn (3 đơn vị)
    d1.raw.prepare("UPDATE products SET stock_quantity = 4 WHERE id = ?;").run(staticProd.id);

    const result = await OrderExpiryService.expireStaleOrders(d1, { olderThanMinutes: 60, limit: 10 });
    assert.equal(result.expiredCount, 1);
    assert.deepEqual(result.expiredOrderCodes, ["ZX2601STALE01"]);

    const orderRow = d1.raw.prepare("SELECT order_status FROM orders WHERE id = 'ord_stale_1';").get();
    assert.equal(orderRow.order_status, "cancelled");

    const prodRow = d1.raw.prepare("SELECT stock_quantity, status FROM products WHERE id = ?;").get(staticProd.id);
    assert.equal(prodRow.stock_quantity, 7, "Tồn kho phải được hoàn lại");
    assert.equal(prodRow.status, "active");

    const history = d1.raw
      .prepare("SELECT COUNT(*) AS c FROM order_status_history WHERE order_id = 'ord_stale_1' AND new_status = 'cancelled';")
      .get();
    assert.equal(history.c, 1);

    const restoration = d1.raw
      .prepare("SELECT COUNT(*) AS c FROM order_inventory_restorations WHERE order_id = 'ord_stale_1';")
      .get();
    assert.equal(restoration.c, 1, "Guard hoàn kho phải được ghi");
  });

  test("E2. Chạy quét lần 2 không hoàn kho lần nữa (idempotent)", async () => {
    const result = await OrderExpiryService.expireStaleOrders(d1, { olderThanMinutes: 60, limit: 10 });
    assert.equal(result.expiredCount, 0);

    const prodRow = d1.raw.prepare("SELECT stock_quantity FROM products WHERE id = 'prod_exp_static';").get();
    assert.equal(prodRow.stock_quantity, 7, "Tồn kho không được hoàn hai lần");

    const restoration = d1.raw
      .prepare("SELECT COUNT(*) AS c FROM order_inventory_restorations WHERE order_id = 'ord_stale_1';")
      .get();
    assert.equal(restoration.c, 1);
  });

  test("E3. Đơn mới chưa quá hạn KHÔNG bị hủy", async () => {
    await seedCategory(d1, { id: "cat_exp2", slug: "exp-cat-2", name: "Exp2" });
    const prod = {
      id: "prod_fresh",
      categoryId: "cat_exp2",
      name: "Đơn Mới",
      slug: "don-moi",
      price: 10000,
      stockQuantity: 10,
    };
    await seedProduct(d1, prod);
    await seedOrder(d1, {
      orderId: "ord_fresh_1",
      orderCode: "ZX2601FRESH01",
      userId: customer.id,
      product: prod,
      quantity: 1,
    });

    const result = await OrderExpiryService.expireStaleOrders(d1, { olderThanMinutes: 60, limit: 10 });
    assert.equal(result.expiredCount, 0);
    const row = d1.raw.prepare("SELECT order_status FROM orders WHERE id = 'ord_fresh_1';").get();
    assert.equal(row.order_status, "pending");
  });
});

// ============================================================================
// F. WALLET TOPUP: OVERPAY & DUPLICATE
// ============================================================================

describe("F. Wallet topup an toàn tài chính", () => {
  test("F1. Webhook chuyển quá số tiền chỉ ghi có đúng requested_amount", async () => {
    const session = await WalletService.createTopupSession(d1, env, {
      userId: seller.id,
      amount: 50000,
      providerCode: "sepay",
    });

    const dbRow = d1.raw
      .prepare("SELECT * FROM wallet_topups WHERE topup_code = ?;")
      .get(session.topupCode || session.topup?.topup_code || session.topup_code);
    assert.ok(dbRow, "Phiên nạp phải tồn tại");

    await WalletService.processTopupWebhook(d1, env, "sepay", {
      orderCode: dbRow.topup_code,
      amount: 150000, // chuyển dư 100k
      providerTransactionId: "FT_OVERPAY_001",
      providerEventId: "evt_overpay_1",
      rawMetadata: null,
    });

    const ledger = d1.raw
      .prepare("SELECT amount FROM wallet_ledger_entries WHERE reference_id = ? AND entry_type = 'topup';")
      .get(dbRow.topup_code);
    assert.ok(ledger, "Phải có bản ghi sổ cái");
    assert.equal(ledger.amount, 50000, "Chỉ được ghi có đúng số tiền yêu cầu (50k), không phải 150k");

    const recon = d1.raw
      .prepare("SELECT COUNT(*) AS c FROM payment_reconciliation_logs WHERE issue_type = 'overpaid';")
      .get();
    assert.ok(recon.c >= 1, "Phải ghi log đối soát overpaid");
  });
});

// ============================================================================
// G. AUTH: ENUMERATION, LOGIN LOCKOUT, SESSION NaN
// ============================================================================

describe("G. Authentication hardening", () => {
  test("G1. Đăng ký trùng email và trùng username trả về CÙNG mã lỗi (chống enumeration)", async () => {
    await UserService.register(d1, {
      username: "unique_user_g1",
      email: "unique_g1@t.local",
      password: "StrongPass123!",
      full_name: "G1",
    });

    await assert.rejects(
      async () =>
        UserService.register(d1, {
          username: "another_user_g1",
          email: "unique_g1@t.local", // trùng email
          password: "StrongPass123!",
          full_name: "G1b",
        }),
      (err) => err?.code === "REGISTER_CONFLICT" && err?.message.includes("Thông tin đăng ký không thể sử dụng")
    );

    await assert.rejects(
      async () =>
        UserService.register(d1, {
          username: "unique_user_g1", // trùng username
          email: "other_g1@t.local",
          password: "StrongPass123!",
          full_name: "G1c",
        }),
      (err) => err?.code === "REGISTER_CONFLICT" && err?.message.includes("Thông tin đăng ký không thể sử dụng")
    );
  });

  test("G2. Sai mật khẩu quá ngưỡng sẽ khóa đăng nhập theo định danh (kể cả mật khẩu đúng)", async () => {
    await UserService.register(d1, {
      username: "lockout_user_g2",
      email: "lockout_g2@t.local",
      password: "CorrectPass123!",
      full_name: "G2",
    });

    // 10 lần sai liên tiếp
    for (let i = 0; i < 10; i++) {
      await assert.rejects(
        async () => UserService.login(d1, { identifier: "lockout_g2@t.local", password: "WrongPass999!" }),
        (err) => err?.code === "INVALID_CREDENTIALS"
      );
    }

    // Lần thứ 11: kể cả mật khẩu ĐÚNG cũng bị chặn 429
    await assert.rejects(
      async () => UserService.login(d1, { identifier: "lockout_g2@t.local", password: "CorrectPass123!" }),
      (err) => err instanceof Error && err?.code === "TOO_MANY_REQUESTS"
    );
  });

  test("G3. expires_at hỏng định dạng phải fail-closed (SESSION_EXPIRED)", async () => {
    await UserService.register(d1, {
      username: "nan_session_g3",
      email: "nan_g3@t.local",
      password: "StrongPass123!",
      full_name: "G3",
    });

    const rawToken = "nan_session_test_token_value_32b!";
    const { sha256 } = await import("../src/lib/crypto.js");
    const tokenHash = await sha256(rawToken);
    const userId = d1.raw.prepare("SELECT id FROM users WHERE username = 'nan_session_g3';").get().id;
    d1.raw
      .prepare(
        "INSERT INTO user_sessions (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?);"
      )
      .run(`sess_${generateRandomToken(6)}`, userId, tokenHash, "not-a-valid-date", new Date().toISOString());

    await assert.rejects(
      async () => UserService.validateSessionToken(d1, rawToken),
      (err) => err?.code === "SESSION_EXPIRED"
    );
  });
});
