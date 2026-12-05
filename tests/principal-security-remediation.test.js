/**
 * Principal Application Security Engineering — Comprehensive Remediation Verification Suite
 *
 * Bao phủ đầy đủ kiểm chứng thực tế cho 7 nhóm phát hiện đã khắc phục:
 * 1. ZEVX-SEC-001 (HIGH): Mã hóa AES-256-GCM tại nơi lưu trữ & che mặt nạ thông tin đăng nhập game trong dịch vụ cày thuê (`service_orders.form_data_json`).
 * 2. ZEVX-SEC-002 (HIGH): Hệ thống Seller Wholesale Checkout, hậu kiểm kênh bán sỉ, đồng bộ `sold_count`, hủy đơn nguyên tử & route aliases.
 * 3. ZEVX-SEC-003 (HIGH): Order Expiry giải phóng FF holds & service queue, Admin verify-payment hoàn tất FF Blindbox, Wallet strict auth & Blindbox atomic CAS.
 * 4. ZEVX-SEC-004 (MEDIUM): `/api/v1/admin/system/health` và `resolveDb(envOrDb)` hoạt động chính xác thay vì 503.
 * 5. ZEVX-SEC-005 (MEDIUM): `public/assets/js/api.js` AbortController timeout bao phủ body stream và `sessionCacheEpoch` chống rò rỉ cache phiên/token.
 * 6. ZEVX-SEC-006 (MEDIUM): Retail Cart hỗ trợ sản phẩm vô hạn (`is_unlimited = 1`), giới hạn số lượng túi mù & kiểm tra `mergeGuestCart`.
 * 7. ZEVX-SEC-007 (LOW/MEDIUM): Chống DOM XSS trong Seller UI, lọc null-byte trong `sanitizeString`, CSRF cookie `zevx_cart_session`, đếm sản phẩm danh mục bán lẻ.
 */

import { describe, test, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

import worker from "../src/worker.js";
import { UserService } from "../src/services/user.service.js";
import { AdminServicesService } from "../src/services/admin/services.service.js";
import { AdminServiceOrdersService } from "../src/services/admin/service-orders.service.js";
import { AdminCategoriesService } from "../src/services/admin/categories.service.js";
import { AdminProductsService } from "../src/services/admin/products.service.js";
import { AdminKeyInventoryService } from "../src/services/admin/key-inventory.service.js";
import { AdminSellersService } from "../src/services/admin/sellers.service.js";
import { AdminFFBlindboxService } from "../src/services/admin/ff-blindbox.service.js";
import { AdminRewardPoolsService } from "../src/services/admin/reward-pools.service.js";
import { AdminOrdersService } from "../src/services/admin/orders.service.js";
import { AdminWalletService } from "../src/services/admin/wallet.service.js";
import { ServicesService } from "../src/services/services.service.js";
import { ServiceOrdersRepository } from "../src/db/service-orders.repository.js";
import { OrdersRepository } from "../src/db/orders.repository.js";
import { CategoriesRepository } from "../src/db/categories.repository.js";
import { CartService } from "../src/services/cart.service.js";
import { OrderService } from "../src/services/order.service.js";
import { OrderExpiryService } from "../src/services/order-expiry.service.js";
import { SellerCartService } from "../src/services/seller/seller-cart.service.js";
import { SellerOrderService } from "../src/services/seller/seller-order.service.js";
import { BlindBoxEngineService } from "../src/services/blindbox-engine.service.js";
import { InventoryCryptoService } from "../src/services/inventory-crypto.service.js";
import { checkDatabaseSchemaHealth, checkOperationalHealth } from "../src/lib/database-health.js";
import { sanitizeString } from "../src/lib/validation.js";
import { verifyCsrf } from "../src/middleware/csrf.js";
import { generateId, sha256 } from "../src/lib/crypto.js";
import { ConflictError, ForbiddenError, ValidationError } from "../src/lib/errors.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");

const TEST_ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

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
        const cleanParams = params.map((p) => (p === undefined ? null : p));
        const row = stmt.get(...cleanParams);
        if (!row) return null;
        if (col && typeof col === "string") return row[col];
        return row;
      },
      async all() {
        const stmt = db.prepare(query);
        const cleanParams = params.map((p) => (p === undefined ? null : p));
        const rows = stmt.all(...cleanParams);
        return { results: rows, success: true, meta: { changes: 0 } };
      },
      async run() {
        const stmt = db.prepare(query);
        const cleanParams = params.map((p) => (p === undefined ? null : p));
        const info = stmt.run(...cleanParams);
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
          .catch(reject);
      });
    },
    async exec(rawSql) {
      return db.exec(rawSql);
    },
  };
}

function createMockEnv(db) {
  return {
    DB: db,
    ASSETS: {
      async fetch() {
        return new Response("Not found", { status: 404 });
      },
    },
    APP_ENV: "test",
    KEY_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
    SEPAY_API_TOKEN: "test-sepay-webhook-token-xyz",
    SEPAY_BANK_CODE: "MB",
    SEPAY_BANK_ACCOUNT: "0123456789",
    SEPAY_BANK_ACCOUNT_NAME: "ZEVX STORE TEST",
  };
}

async function createSessionToken(db, userId, prefix = "tok_remed_") {
  const token = `${prefix}${generateId("")}`;
  const hash = await sha256(token);
  const sessId = generateId("sess_");
  db.rawDb
    .prepare("INSERT INTO user_sessions (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, '2030-01-01T00:00:00Z');")
    .run(sessId, userId, hash);
  return token;
}

describe("Principal Security Engineering — Remediation Verification Suite", () => {
  let db;
  let env;
  let superAdmin;
  let admin;
  let seller;
  let customerA;
  let customerB;
  let superAdminToken;
  let adminToken;
  let sellerToken;
  let customerAToken;
  let customerBToken;

  before(async () => {
    db = createMockD1();
    env = createMockEnv(db);

    const saReg = await UserService.register(db, {
      username: "remed_superadmin",
      email: "sa.remed@zevx.store",
      password: "SuperPassword123!",
      fullName: "Super Admin Remed",
    });
    db.rawDb.prepare("UPDATE users SET role = 'super_admin' WHERE id = ?;").run(saReg.user.id);
    superAdmin = { ...saReg.user, role: "super_admin", status: "active" };
    superAdminToken = await createSessionToken(db, superAdmin.id, "sa_");

    const adReg = await UserService.register(db, {
      username: "remed_admin",
      email: "admin.remed@zevx.store",
      password: "AdminPassword123!",
      fullName: "Admin Remed",
    });
    db.rawDb.prepare("UPDATE users SET role = 'admin' WHERE id = ?;").run(adReg.user.id);
    admin = { ...adReg.user, role: "admin", status: "active" };
    adminToken = await createSessionToken(db, admin.id, "ad_");

    const sellReg = await UserService.register(db, {
      username: "remed_seller",
      email: "seller.remed@zevx.store",
      password: "SellerPassword123!",
      fullName: "Seller Remed",
    });
    await AdminSellersService.grantSellerRole(db, {
      targetUserId: sellReg.user.id,
      notes: "Audit test seller grant",
      adminUser: admin,
    });
    seller = { ...sellReg.user, role: "seller", status: "active" };
    sellerToken = await createSessionToken(db, seller.id, "sel_");

    const cAReg = await UserService.register(db, {
      username: "remed_cust_a",
      email: "custa.remed@example.com",
      password: "CustPassword123!",
      fullName: "Customer A",
    });
    customerA = { ...cAReg.user, role: "customer", status: "active" };
    customerAToken = await createSessionToken(db, customerA.id, "ca_");

    const cBReg = await UserService.register(db, {
      username: "remed_cust_b",
      email: "custb.remed@example.com",
      password: "CustPassword123!",
      fullName: "Customer B",
    });
    customerB = { ...cBReg.user, role: "customer", status: "active" };
    customerBToken = await createSessionToken(db, customerB.id, "cb_");
  });

  // =========================================================================
  // FINDING 1: Encryption at Rest & Credential Masking in Service Bookings
  // =========================================================================
  describe("ZEVX-SEC-001: Service Booking Credentials Encryption & Viewer Masking", () => {
    let serviceSlug = "cay-rank-vip-sec001";
    let bookingOrderCode;
    let bookingJobId;
    let bookingAccessToken;

    before(async () => {
      const grp = await AdminServicesService.createGroup(db, { name: "Lien Quan", slug: "lien-quan-sec" }, admin.id);
      const srv = await AdminServicesService.createService(
        db,
        {
          group_id: grp.id,
          name: "Cay Rank VIP",
          slug: serviceSlug,
          pricing_model: "package",
          base_price: 50000,
          capacity_limit: 5,
          status: "active",
        },
        admin.id
      );
      await AdminServicesService.addPackage(
        db,
        { service_id: srv.id, name: "Cao Thu", price: 120000, is_default: 1 },
        admin.id
      );
      await AdminServicesService.addFormField(
        db,
        { service_id: srv.id, field_name: "character_uid", label: "UID", field_type: "text", is_required: 1 },
        admin.id
      );
      await AdminServicesService.addFormField(
        db,
        { service_id: srv.id, field_name: "game_password", label: "Mat khau Game", field_type: "text", is_required: 1 },
        admin.id
      );
      await AdminServicesService.addFormField(
        db,
        { service_id: srv.id, field_name: "backup_otp", label: "Ma du phong 2FA", field_type: "text", is_required: 0 },
        admin.id
      );
    });

    test("1.1 POST /api/v1/services/:slug/book encrypts form_data_json in D1 & masks credentials in API response", async () => {
      const req = new Request(`https://zevx.store/api/v1/services/${serviceSlug}/book`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${customerAToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          customerName: "Nguyen Van A",
          customerEmail: "custa.remed@example.com",
          formData: {
            character_uid: "UID-889900",
            game_password: "MySuperSecretGamePassword!99",
            backup_otp: "445566",
          },
        }),
      });

      const res = await worker.fetch(req, env);
      assert.equal(res.status, 201);
      const body = await res.json();
      assert.equal(body.success, true);

      bookingOrderCode = body.data.orderCode;
      bookingAccessToken = body.data.accessToken;
      bookingJobId = body.data.serviceJob.id;

      // Response for buyer masks sensitive keys while keeping non-sensitive UID
      assert.equal(body.data.serviceJob.form_data.character_uid, "UID-889900");
      assert.equal(body.data.serviceJob.form_data.game_password, "••••••••");
      assert.equal(body.data.serviceJob.form_data.backup_otp, "••••••••");

      // D1 raw column must store AES-256-GCM envelope and NEVER contain cleartext secret
      const rawRow = db.rawDb.prepare("SELECT form_data_json FROM service_orders WHERE id = ?;").get(bookingJobId);
      assert.ok(!rawRow.form_data_json.includes("MySuperSecretGamePassword!99"));
      assert.ok(!rawRow.form_data_json.includes("445566"));
      const parsedEnvelope = JSON.parse(rawRow.form_data_json);
      assert.equal(parsedEnvelope.__enc, 1);
      assert.ok(parsedEnvelope.ct);
      assert.ok(parsedEnvelope.iv);
    });

    test("1.2 Buyer order/account/job lookup masks passwords & prevents IDOR for unauthorized users", async () => {
      // Owning buyer on /api/v1/orders/:code
      const ownerOrderRes = await worker.fetch(
        new Request(`https://zevx.store/api/v1/orders/${bookingOrderCode}`, {
          headers: { Authorization: `Bearer ${customerAToken}` },
        }),
        env
      );
      assert.equal(ownerOrderRes.status, 200);
      const ownerOrderBody = await ownerOrderRes.json();
      assert.equal(ownerOrderBody.data.service_jobs[0].form_data.character_uid, "UID-889900");
      assert.equal(ownerOrderBody.data.service_jobs[0].form_data.game_password, "••••••••");

      // Owning buyer on /api/v1/account/orders/:code
      const accOrderRes = await worker.fetch(
        new Request(`https://zevx.store/api/v1/account/orders/${bookingOrderCode}`, {
          headers: { Authorization: `Bearer ${customerAToken}` },
        }),
        env
      );
      assert.equal(accOrderRes.status, 200);
      const accOrderBody = await accOrderRes.json();
      assert.equal(accOrderBody.data.order.service_jobs[0].form_data.game_password, "••••••••");

      // Customer B (IDOR attacker) on /api/v1/services/jobs/:id -> 403 ORDER_ACCESS_DENIED
      const otherJobRes = await worker.fetch(
        new Request(`https://zevx.store/api/v1/services/jobs/${bookingJobId}`, {
          headers: { Authorization: `Bearer ${customerBToken}` },
        }),
        env
      );
      assert.equal(otherJobRes.status, 403);
      const otherJobBody = await otherJobRes.json();
      assert.equal(otherJobBody.error?.code, "ORDER_ACCESS_DENIED");
    });

    test("1.3 Admin service-order detail decrypts credentials for fulfillment & backward-compatible with plaintext rows", async () => {
      const adminRes = await worker.fetch(
        new Request(`https://zevx.store/api/v1/admin/service-orders/${bookingJobId}`, {
          headers: { Authorization: `Bearer ${adminToken}` },
        }),
        env
      );
      assert.equal(adminRes.status, 200);
      const adminBody = await adminRes.json();
      assert.equal(adminBody.data.form_data.character_uid, "UID-889900");
      assert.equal(adminBody.data.form_data.game_password, "MySuperSecretGamePassword!99");
      assert.equal(adminBody.data.form_data.backup_otp, "445566");

      // Legacy plaintext JSON row decryptFormDataJson compatibility
      const decodedLegacy = await InventoryCryptoService.decryptFormDataJson(
        JSON.stringify({ character_uid: "LEGACY-1", game_password: "LegacyPassword" }),
        env
      );
      assert.equal(decodedLegacy.character_uid, "LEGACY-1");
      assert.equal(decodedLegacy.game_password, "LegacyPassword");
    });
  });

  // =========================================================================
  // FINDING 2: Seller Wholesale Checkout, Filter, Dashboard & Atomic Cancel
  // =========================================================================
  describe("ZEVX-SEC-002: Seller Wholesale Checkout, Channel Re-check & Atomic Cancel", () => {
    let whCat;
    let whProduct;
    let whOrderCode;

    before(async () => {
      whCat = await AdminCategoriesService.createCategory(
        db,
        { name: "Private Wholesale Sec", slug: "priv-wh-sec", access_scope: "seller_only" },
        admin.id
      );
      whProduct = await AdminProductsService.createProduct(
        db,
        {
          name: "Key Game Si Sec",
          slug: "key-game-si-sec",
          sku: "SEC-WH-001",
          price: 50000,
          wholesale_price: 35000,
          channel: "wholesale",
          delivery_mode: "key_pool",
          category_id: whCat.id,
          min_order_qty: 2,
          qty_step: 1,
          status: "active",
          stock_quantity: 0,
        },
        admin.id
      );
      await AdminKeyInventoryService.importKeys(
        db,
        {
          productId: whProduct.id,
          rawText: "WH-SEC-K1\nWH-SEC-K2\nWH-SEC-K3\nWH-SEC-K4\nWH-SEC-K5",
          adminUserId: admin.id,
        },
        env
      );
    });

    test("2.1 GET /api/v1/seller/products?category=<slug> filters correctly & profile includes KPI aliases", async () => {
      const prodRes = await worker.fetch(
        new Request(`https://zevx.store/api/v1/seller/products?category=${whCat.slug}`, {
          headers: { Authorization: `Bearer ${sellerToken}` },
        }),
        env
      );
      assert.equal(prodRes.status, 200);
      const prodBody = await prodRes.json();
      assert.ok(prodBody.data.items.some((p) => p.id === whProduct.id));

      const profRes = await worker.fetch(
        new Request("https://zevx.store/api/v1/seller/profile", {
          headers: { Authorization: `Bearer ${sellerToken}` },
        }),
        env
      );
      assert.equal(profRes.status, 200);
      const profBody = await profRes.json();
      assert.ok("total_orders" in profBody.data.stats);
      assert.ok("total_units" in profBody.data.stats);
      assert.ok("total_spent" in profBody.data.stats);
    });

    test("2.2 POST /api/v1/seller/orders/checkout works, blocks channel downgrade, & avoids double sold_count", async () => {
      // Add 2 items to seller cart
      await SellerCartService.addItem(db, { userId: seller.id, productId: whProduct.id, quantity: 2 });

      // Simulate Admin switching product from wholesale to retail AFTER seller added to cart!
      db.rawDb
        .prepare("UPDATE products SET channel = 'retail', category_id = NULL WHERE id = ?;")
        .run(whProduct.id);

      await assert.rejects(
        () =>
          SellerOrderService.checkout(db, env, {
            userId: seller.id,
            paymentMethod: "sepay",
          }),
        (err) => err instanceof ConflictError && err.code === "CART_ITEM_UNAVAILABLE"
      );

      // Restore wholesale channel and call UI endpoint /api/v1/seller/orders/checkout
      db.rawDb
        .prepare("UPDATE products SET channel = 'wholesale', category_id = ? WHERE id = ?;")
        .run(whCat.id, whProduct.id);

      const checkoutRes = await worker.fetch(
        new Request("https://zevx.store/api/v1/seller/orders/checkout", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${sellerToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ paymentMethod: "sepay", idempotencyKey: "sec002-wh-checkout" }),
        }),
        env
      );
      assert.equal(checkoutRes.status, 201);
      const body = await checkoutRes.json();
      whOrderCode = body.data.order.order_code;

      const prodRow = db.rawDb.prepare("SELECT stock_quantity, sold_count FROM products WHERE id = ?;").get(whProduct.id);
      assert.equal(prodRow.stock_quantity, 3);
      assert.equal(prodRow.sold_count, 2, "Wholesale checkout records initial sold_count = 2");
    });

    test("2.3 Atomic seller cancel reverts stock+sold_count once; paid wholesale order never double-counts sold_count", async () => {
      const orderRow = db.rawDb.prepare("SELECT id FROM orders WHERE order_code = ?;").get(whOrderCode);
      // Create a pending payment transaction for this order
      db.rawDb
        .prepare(
          `INSERT INTO payment_transactions (id, order_id, provider, payment_reference, amount, status)
           VALUES ('ptx_sec002', ?, 'sepay', ?, 70000, 'pending');`
        )
        .run(orderRow.id, whOrderCode);

      await SellerOrderService.cancelUnpaidOrder(db, {
        orderCode: whOrderCode,
        userId: seller.id,
        reason: "Seller cancel test",
      });

      const txAfter = db.rawDb.prepare("SELECT status FROM payment_transactions WHERE id = 'ptx_sec002';").get();
      assert.equal(txAfter.status, "failed");

      const restoration = db.rawDb
        .prepare("SELECT * FROM order_inventory_restorations WHERE order_id = ?;")
        .get(orderRow.id);
      assert.ok(restoration);

      const prodAfter = db.rawDb.prepare("SELECT stock_quantity, sold_count FROM products WHERE id = ?;").get(whProduct.id);
      assert.equal(prodAfter.stock_quantity, 5);
      assert.equal(prodAfter.sold_count, 0);

      // Idempotent second call must not inflate stock above 5 or underflow sold_count
      await SellerOrderService.cancelUnpaidOrder(db, {
        orderCode: whOrderCode,
        userId: seller.id,
      });
      const prodAfterSecond = db.rawDb.prepare("SELECT stock_quantity, sold_count FROM products WHERE id = ?;").get(whProduct.id);
      assert.equal(prodAfterSecond.stock_quantity, 5);
      assert.equal(prodAfterSecond.sold_count, 0);

      // Verify paying a wholesale order increments sold_count exactly ONCE (not doubled by verifyPayment)
      await SellerCartService.addItem(db, { userId: seller.id, productId: whProduct.id, quantity: 2 });
      const whPaidCheckout = await SellerOrderService.checkout(db, env, { userId: seller.id, paymentMethod: "bank_transfer" });
      await AdminOrdersService.verifyPayment(db, {
        orderId: whPaidCheckout.order.id,
        transactionId: "MB-WH-SEC002-NODUP",
        paymentMethod: "bank_transfer",
        adminUserId: admin.id,
        adminUser: admin,
        env,
      });
      const prodPaid = db.rawDb.prepare("SELECT stock_quantity, sold_count FROM products WHERE id = ?;").get(whProduct.id);
      assert.equal(prodPaid.stock_quantity, 3);
      assert.equal(prodPaid.sold_count, 2, "Paid wholesale order must NOT double-increment sold_count (remains 2, not 4)");
    });
  });

  // =========================================================================
  // FINDING 3: Order Expiry, Admin Verify Payment, Wallet & BlindBox Atomic CAS
  // =========================================================================
  describe("ZEVX-SEC-003: Order Expiry Cleanup, Admin Verify-Payment FF Fulfillment & Wallet Auth", () => {
    let expiredServiceId;
    let expiredServiceSlug = "srv-exp-sec003";
    let ffPoolId;
    let ffProductId;

    before(async () => {
      const grp = await AdminServicesService.createGroup(db, { name: "Exp Grp", slug: "exp-grp-sec" }, admin.id);
      const srv = await AdminServicesService.createService(
        db,
        {
          group_id: grp.id,
          name: "Service Expiry Test",
          slug: expiredServiceSlug,
          pricing_model: "package",
          base_price: 40000,
          capacity_limit: 2,
          status: "active",
        },
        admin.id
      );
      expiredServiceId = srv.id;
      await AdminServicesService.addPackage(
        db,
        { service_id: srv.id, name: "Base Pkg", price: 40000, is_default: 1 },
        admin.id
      );

      // Unlimited product for expiry stock guard test
      const unlimProd = await AdminProductsService.createProduct(
        db,
        {
          name: "Unlimited Guide Sec003",
          slug: "unlimited-guide-sec003",
          sku: "UNLIM-SEC-003",
          price: 25000,
          channel: "retail",
          delivery_mode: "static",
          is_unlimited: 1,
          stock_quantity: 0,
          status: "active",
        },
        admin.id
      );

      // Create an expired service booking (> 90 minutes old)
      const booked = await ServicesService.bookService(db, {
        serviceSlug: expiredServiceSlug,
        customerName: "Customer A",
        customerEmail: customerA.email,
        formData: {},
        user: customerA,
        env,
      });
      db.rawDb
        .prepare("UPDATE orders SET created_at = datetime('now', '-2 hours') WHERE id = ?;")
        .run(booked.order.id);

      // Setup FF Blindbox Vault (super_admin compliance approval + 2 encrypted accounts)
      const ffPool = await AdminFFBlindboxService.createPool(
        db,
        { name: "FF Vault Sec003", status: "draft" },
        admin.id
      );
      ffPoolId = ffPool.id;
      await AdminFFBlindboxService.updatePoolCompliance(
        db,
        ffPoolId,
        { compliance_status: "approved", authorization_reference: "SEC003-AUTH-REF" },
        superAdmin
      );

      const ffProd = await AdminProductsService.createProduct(
        db,
        {
          name: "FF Mystery Box Sec003",
          slug: "ff-mystery-box-sec003",
          sku: "FF-SEC-003",
          price: 50000,
          channel: "retail",
          product_type: "blind_box",
          delivery_mode: "blindbox_pool",
          stock_quantity: 10,
          status: "active",
        },
        admin.id
      );
      ffProductId = ffProd.id;
      await AdminFFBlindboxService.updateProductConfig(db, ffProductId, { poolId: ffPoolId, enabled: 1 }, admin.id);
      await AdminFFBlindboxService.importAccounts(
        db,
        ffPoolId,
        {
          rawJsonlText: [
            JSON.stringify({ payload: "ff_uid_101:PassSecretFF101!", rarity_tier: "epic", weight: 10 }),
            JSON.stringify({ payload: "ff_uid_102:PassSecretFF102!", rarity_tier: "rare", weight: 10 }),
          ].join("\n"),
        },
        admin.id,
        env
      );

      // Create an expired order containing unlimited product + active FF hold
      const expOrder = await OrderService.createOrder(db, {
        userId: customerA.id,
        customerName: "Customer A",
        customerEmail: customerA.email,
        items: [{ productId: unlimProd.id, quantity: 1 }],
        paymentMethod: "sepay",
      });
      const expHoldItemId = generateId("oit_");
      db.rawDb
        .prepare(
          `INSERT INTO order_items (id, order_id, product_id, product_name_snapshot, product_sku_snapshot, unit_price, quantity, total_price)
           VALUES (?, ?, ?, 'FF Hold Dummy', 'FF-H', 50000, 1, 50000);`
        )
        .run(expHoldItemId, expOrder.order.id, ffProductId);
      db.rawDb
        .prepare(
          `INSERT INTO ff_blindbox_account_holds (id, pool_id, order_id, order_item_id, user_id, quantity, remaining_quantity, status, expires_at)
           VALUES ('hold_exp_sec003', ?, ?, ?, ?, 1, 1, 'active', datetime('now', '+30 minutes'));`
        )
        .run(ffPoolId, expOrder.order.id, expHoldItemId, customerA.id);
      db.rawDb
        .prepare("UPDATE orders SET created_at = datetime('now', '-2 hours') WHERE id = ?;")
        .run(expOrder.order.id);
    });

    test("3.1 OrderExpiryService cancels expired service_orders, decrements queue, releases FF holds, & leaves unlimited stock at 0", async () => {
      const result = await OrderExpiryService.expireStaleOrders(db, { olderThanMinutes: 60 });
      assert.equal(result.expiredCount, 2);

      const srvAfter = db.rawDb.prepare("SELECT current_queue FROM services WHERE id = ?;").get(expiredServiceId);
      assert.equal(srvAfter.current_queue, 0, "Service queue capacity must be released on expiry");

      const jobAfter = db.rawDb
        .prepare("SELECT fulfillment_status FROM service_orders WHERE service_id = ?;")
        .get(expiredServiceId);
      assert.equal(jobAfter.fulfillment_status, "cancelled");

      const holdAfter = db.rawDb
        .prepare("SELECT status FROM ff_blindbox_account_holds WHERE id = 'hold_exp_sec003';")
        .get();
      assert.equal(holdAfter.status, "released");

      const unlimAfter = db.rawDb
        .prepare("SELECT stock_quantity FROM products WHERE sku = 'UNLIM-SEC-003';")
        .get();
      assert.equal(unlimAfter.stock_quantity, 0, "Unlimited product stock must remain 0 after expiry");
    });

    test("3.2 Admin verify-payment fulfills FF Blindbox & consumes hold cleanly", async () => {
      const ffOrderRes = await OrderService.createOrder(db, {
        userId: customerA.id,
        customerName: "Customer A",
        customerEmail: customerA.email,
        items: [{ productId: ffProductId, quantity: 1 }],
        paymentMethod: "bank_transfer",
      });

      const verifyReq = new Request(`https://zevx.store/api/v1/admin/orders/${ffOrderRes.order.id}/verify-payment`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ transactionId: "MB-ADMIN-SEC003-01", paymentMethod: "bank_transfer" }),
      });
      const verifyRes = await worker.fetch(verifyReq, env);
      assert.equal(verifyRes.status, 200);

      const holdRow = db.rawDb
        .prepare("SELECT status FROM ff_blindbox_account_holds WHERE order_id = ?;")
        .get(ffOrderRes.order.id);
      assert.equal(holdRow.status, "consumed");

      // Buyer can reveal decrypted FF credentials via /api/v1/orders/:code/ff-reveal
      const revealRes = await worker.fetch(
        new Request(`https://zevx.store/api/v1/orders/${ffOrderRes.order.order_code}/ff-reveal`, {
          headers: { Authorization: `Bearer ${customerAToken}` },
        }),
        env
      );
      assert.equal(revealRes.status, 200);
      const revealBody = await revealRes.json();
      assert.equal(revealBody.data.deliveries.length, 1);
      assert.ok(revealBody.data.deliveries[0].credentials);
    });

    test("3.3 Wallet API enforces strictAccountStatus & fulfills FF/Reward Blindbox atomically on wallet pay", async () => {
      // Ban customer B and ensure /api/v1/wallet rejects them cleanly
      db.rawDb.prepare("UPDATE users SET status = 'banned' WHERE id = ?;").run(customerB.id);
      const suspendedWalletRes = await worker.fetch(
        new Request("https://zevx.store/api/v1/wallet", {
          headers: { Authorization: `Bearer ${customerBToken}` },
        }),
        env
      );
      assert.ok(suspendedWalletRes.status === 401 || suspendedWalletRes.status === 403);
      db.rawDb.prepare("UPDATE users SET status = 'active' WHERE id = ?;").run(customerB.id);

      // Top up customer A wallet as super_admin and pay a second FF Blindbox order
      const walletA = await AdminWalletService.createWallet(db, {
        userId: customerA.id,
        adminUserId: superAdmin.id,
        adminUser: superAdmin,
      });
      await AdminWalletService.adjustBalance(db, {
        walletId: walletA.wallet.id,
        action: "credit",
        amount: 200000,
        reason: "Test credit for wallet pay",
        externalRef: "SEC003-WALLET-REF",
        adminUserId: superAdmin.id,
        adminUser: superAdmin,
      });

      const ffWalletOrder = await OrderService.createOrder(db, {
        userId: customerA.id,
        customerName: "Customer A",
        customerEmail: customerA.email,
        items: [{ productId: ffProductId, quantity: 1 }],
        paymentMethod: "wallet",
      });

      const payRes = await worker.fetch(
        new Request("https://zevx.store/api/v1/wallet/pay-order", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${customerAToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ orderCode: ffWalletOrder.order.order_code }),
        }),
        env
      );
      assert.equal(payRes.status, 200);
      const payBody = await payRes.json();
      assert.equal(payBody.data.paymentStatus, "paid");

      const deliveries = db.rawDb
        .prepare("SELECT COUNT(*) AS cnt FROM ff_blindbox_account_deliveries WHERE order_id = ?;")
        .get(ffWalletOrder.order.id);
      assert.equal(deliveries.cnt, 1);

      // Verify BlindBoxEngineService.fulfillOrderBlindBoxes delegates atomically via atomicAwardReward
      const bbEngineSrc = fs.readFileSync(path.join(rootDir, "src/services/blindbox-engine.service.js"), "utf8");
      assert.ok(bbEngineSrc.includes("await this.atomicAwardReward(db,"));
    });
  });

  // =========================================================================
  // FINDING 4: Admin System Health Endpoint & resolveDb(envOrDb)
  // =========================================================================
  describe("ZEVX-SEC-004: Admin System Health & Database Health Binding Flexibility", () => {
    test("4.1 GET /api/v1/admin/system/health returns 200 OK with valid schema, operational & crypto checks", async () => {
      const res = await worker.fetch(
        new Request("https://zevx.store/api/v1/admin/system/health", {
          headers: { Authorization: `Bearer ${adminToken}` },
        }),
        env
      );
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.success, true);
      assert.equal(body.data.schema.ok, true);
      assert.equal(body.data.operational.ok, true);
      assert.equal(body.data.inventoryEncryption.configured, true);
    });

    test("4.2 checkDatabaseSchemaHealth & checkOperationalHealth accept both env and env.DB", async () => {
      const fromEnv = await checkDatabaseSchemaHealth(env);
      const fromDb = await checkDatabaseSchemaHealth(db);
      const opFromDb = await checkOperationalHealth(db);
      const fromEmpty = await checkDatabaseSchemaHealth({});

      assert.equal(fromEnv.ok, true);
      assert.equal(fromDb.ok, true);
      assert.equal(opFromDb.ok, true);
      assert.equal(fromEmpty.ok, false);
      assert.equal(fromEmpty.reason, "D1_BINDING_MISSING");
    });
  });

  // =========================================================================
  // FINDING 5: Frontend api.js Timeout Across JSON Stream & Cache Epoch Isolation
  // =========================================================================
  describe("ZEVX-SEC-005: Frontend api.js Timeout & Session Cache Epoch Isolation", () => {
    function loadApiHarness(customFetch) {
      const store = new Map();
      const sessionStorageMock = {
        getItem: (k) => (store.has(k) ? store.get(k) : null),
        setItem: (k, v) => store.set(k, String(v)),
        removeItem: (k) => store.delete(k),
        key: (idx) => Array.from(store.keys())[idx] ?? null,
        get length() {
          return store.size;
        },
      };
      const listeners = new Map();
      const windowMock = {
        addEventListener: (evt, fn) => {
          listeners.set(evt, fn);
        },
      };
      const sandbox = {
        window: windowMock,
        sessionStorage: sessionStorageMock,
        fetch: customFetch,
        AbortController,
        URLSearchParams,
        setTimeout,
        clearTimeout,
        Error,
        Object,
        String,
        console,
      };
      const apiCode = fs.readFileSync(path.join(rootDir, "public/assets/js/api.js"), "utf8");
      vm.runInNewContext(apiCode, sandbox);
      return { ZevXAPI: sandbox.window.ZevXAPI, store };
    }

    test("5.1 ZevXAPI.request keeps AbortController active across response.json() & throws NETWORK_TIMEOUT", async () => {
      const slowBodyFetch = async (_url, opts) => ({
        ok: true,
        status: 200,
        json: () =>
          new Promise((_, reject) => {
            opts.signal.addEventListener("abort", () => {
              const err = new Error("Body stream aborted");
              err.name = "AbortError";
              reject(err);
            });
          }),
      });

      const { ZevXAPI } = loadApiHarness(slowBodyFetch);
      await assert.rejects(
        () => ZevXAPI.request("/health", { timeoutMs: 25 }),
        (err) => err.code === "NETWORK_TIMEOUT" && err.status === 408
      );
    });

    test("5.2 ZevXAPI.logout clears zevx_order_token_* keys & isolates stale in-flight getMe()", async () => {
      let authUser = { id: "u1", username: "user1" };
      const harnessFetch = async (url) => {
        if (url === "/api/v1/auth/me") {
          const snapshot = authUser;
          await new Promise((r) => setTimeout(r, 15));
          return {
            ok: true,
            status: 200,
            json: async () => ({ success: true, data: { user: snapshot } }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ success: true, data: {} }),
        };
      };

      const { ZevXAPI, store } = loadApiHarness(harnessFetch);
      ZevXAPI.saveOrderToken("ORD-TEST-001", "secret-token-123");
      assert.ok(ZevXAPI.getOrderToken("ORD-TEST-001"));

      // Start an in-flight getMe(), immediately switch auth & logout
      const inflight = ZevXAPI.getMe();
      authUser = null;
      await ZevXAPI.logout();
      await inflight;

      // Order token must be cleared on logout
      assert.equal(ZevXAPI.getOrderToken("ORD-TEST-001"), null);
      assert.equal(store.size, 0);

      // Next getMe() must see updated state (not stale pre-logout user)
      const meAfter = await ZevXAPI.getMe();
      assert.equal(meAfter, null);
    });
  });

  // =========================================================================
  // FINDING 6 & 7: Cart Unlimited/Blindbox, Null-Byte, CSRF, Category Count, RBAC
  // =========================================================================
  describe("ZEVX-SEC-006 & ZEVX-SEC-007: Cart Limits, Sanitization, CSRF, Isolation & RBAC", () => {
    let retailCat;
    let unlimCartProd;
    let bbCartProd;
    let whOnlyInRetailCat;

    before(async () => {
      retailCat = await AdminCategoriesService.createCategory(
        db,
        { name: "Public Count Sec007", slug: "pub-cnt-sec007", access_scope: "public" },
        admin.id
      );
      unlimCartProd = await AdminProductsService.createProduct(
        db,
        {
          name: "Unlimited Cart Item",
          slug: "unlim-cart-item",
          sku: "UNLIM-CART-1",
          price: 15000,
          channel: "retail",
          category_id: retailCat.id,
          is_unlimited: 1,
          stock_quantity: 0,
          status: "active",
        },
        admin.id
      );
      const rewardPool = await AdminRewardPoolsService.createPool(
        db,
        { name: "Pool Sec006", status: "active" },
        admin.id
      );
      await AdminRewardPoolsService.createPoolItem(
        db,
        rewardPool.id,
        { title: "Gift Sec006", rewardType: "text", weight: 10, isUnlimited: true, content: "GIFT-006" },
        admin.id
      );
      bbCartProd = await AdminProductsService.createProduct(
        db,
        {
          name: "Blindbox Cart Item",
          slug: "bb-cart-item",
          sku: "BB-CART-1",
          price: 30000,
          channel: "retail",
          product_type: "blind_box",
          reward_pool_id: rewardPool.id,
          category_id: retailCat.id,
          stock_quantity: 10,
          status: "active",
        },
        admin.id
      );
      whOnlyInRetailCat = await AdminProductsService.createProduct(
        db,
        {
          name: "Wholesale Only Hidden Count",
          slug: "wh-hidden-cnt",
          sku: "WH-CNT-1",
          price: 80000,
          channel: "wholesale",
          category_id: retailCat.id,
          stock_quantity: 5,
          status: "active",
        },
        admin.id
      );
    });

    test("6.1 CartService supports is_unlimited, enforces blind_box max qty=1, & mergeGuestCart skips wholesale", async () => {
      const cartAdded = await CartService.addItem(db, {
        userId: customerB.id,
        productId: unlimCartProd.id,
        quantity: 3,
      });
      assert.ok(cartAdded.items.some((i) => i.product_id === unlimCartProd.id && i.quantity === 3));

      await assert.rejects(
        () => CartService.addItem(db, { userId: customerB.id, productId: bbCartProd.id, quantity: 2 }),
        ValidationError
      );

      // Put a wholesale product into a guest cart row and merge into customerB
      const guestCart = await CartService.getCart(db, { sessionIdentifier: "guest_merge_sec006" });
      db.rawDb
        .prepare("INSERT INTO cart_items (id, cart_id, product_id, quantity) VALUES ('ci_wh_guest', ?, ?, 1);")
        .run(guestCart.id, whOnlyInRetailCat.id);
      const mergeRes = await CartService.mergeGuestCart(db, {
        userId: customerB.id,
        sessionIdentifier: "guest_merge_sec006",
      });
      assert.ok(!mergeRes.cart.items.some((i) => i.product_id === whOnlyInRetailCat.id));
    });

    test("7.1 Public category products_count excludes wholesale-only products", async () => {
      const activeCats = await CategoriesRepository.findActive(db);
      const matched = activeCats.find((c) => c.id === retailCat.id);
      assert.equal(Number(matched.products_count), 2); // Only unlimCartProd & bbCartProd, NOT whOnlyInRetailCat
    });

    test("7.2 sanitizeString removes null bytes & verifyCsrf protects zevx_cart_session cookies", () => {
      assert.equal(sanitizeString("hello\0world\0  "), "helloworld");

      const crossSiteGuestCartReq = new Request("https://zevx.store/api/v1/cart/items", {
        method: "POST",
        headers: {
          Cookie: "zevx_cart_session=guest_123",
          Origin: "https://evil.example",
        },
      });
      assert.throws(() => verifyCsrf(crossSiteGuestCartReq, env), ForbiddenError);
    });

    test("7.3 Core Authentication & RBAC checks (Unauth checkout, suspended seller, Seller JS XSS guards)", async () => {
      // Unauthenticated order creation -> 401
      const unauthOrderRes = await worker.fetch(
        new Request("https://zevx.store/api/v1/orders", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ items: [{ productId: unlimCartProd.id, quantity: 1 }] }),
        }),
        env
      );
      assert.equal(unauthOrderRes.status, 401);

      // Customer trying admin or seller endpoint -> 403
      const custAdminRes = await worker.fetch(
        new Request("https://zevx.store/api/v1/admin/dashboard", {
          headers: { Authorization: `Bearer ${customerAToken}` },
        }),
        env
      );
      assert.equal(custAdminRes.status, 403);

      const custSellerRes = await worker.fetch(
        new Request("https://zevx.store/api/v1/seller/products", {
          headers: { Authorization: `Bearer ${customerAToken}` },
        }),
        env
      );
      assert.equal(custSellerRes.status, 403);

      // Suspended seller immediately blocked -> 403
      await AdminSellersService.setSellerStatus(db, {
        targetUserId: seller.id,
        status: "suspended",
        reason: "Audit suspension check",
        adminUser: admin,
      });
      const suspendedSellerToken = await createSessionToken(db, seller.id, "sel_susp_");
      const suspRes = await worker.fetch(
        new Request("https://zevx.store/api/v1/seller/products", {
          headers: { Authorization: `Bearer ${suspendedSellerToken}` },
        }),
        env
      );
      assert.equal(suspRes.status, 403);

      // Seller JS files enforce URL/HTML escaping and bounded poll timer cleanup
      const sellerOrderDetailJs = fs.readFileSync(path.join(rootDir, "public/seller/assets/js/order-detail.js"), "utf8");
      assert.ok(sellerOrderDetailJs.includes("toSafeMediaUrl"));
      assert.ok(sellerOrderDetailJs.includes("MAX_POLLS"));
      assert.ok(sellerOrderDetailJs.includes("beforeunload"));
    });
  });
});
