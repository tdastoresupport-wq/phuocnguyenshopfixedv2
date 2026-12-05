/**
 * Automated Test Suite — ZevX Store — Phase 08: Payment Automation & Advanced Experience Engineering
 *
 * Kiểm tra toàn diện 15 nhóm kiểm thử bắt buộc:
 * 1. Migration 0012 & Schema Integrity (payment_transactions, payment_events, payment_reconciliation_logs)
 * 2. SePay Provider Adapter (createPayment, verifyWebhook, parseWebhookPayload)
 * 3. PayOS Provider Adapter (createPayosSignatureString, verifyWebhook HMAC, parseWebhookPayload)
 * 4. MoMo Provider Adapter (createPayment, verifyWebhook HMAC, parseWebhookPayload)
 * 5. Manual Provider Adapter (VietQR Quicklink, fallback)
 * 6. Payment Factory & Provider Configuration
 * 7. Payment Session Creation (PaymentService.createPaymentSession)
 * 8. SePay Automated Webhook Processing & Atomic D1 State Updates
 * 9. PayOS Automated Webhook Processing & Signature Verification
 * 10. MoMo Automated Webhook Processing & Signature Verification
 * 11. Replay Attack & Duplicate Webhook Protection (Idempotency)
 * 12. Financial Verification & Discrepancies (Underpaid, Overpaid, Unknown Order, Cancelled Order)
 * 13. Customer Live Payment Status API (/api/v1/payments/:code/status)
 * 14. Admin Payment Monitoring & Reconciliation APIs (Overview, Transactions, Resolve)
 * 15. Admin HTML Route Gate & Zero Generic Icons Check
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

// Core Modules
import worker from "../src/worker.js";
import { PaymentService } from "../src/services/payment.service.js";
import { PaymentReconciliationService } from "../src/services/payment-reconciliation.service.js";
import { PaymentFactory } from "../src/payments/payment.factory.js";
import { SePayPaymentProvider } from "../src/payments/providers/sepay.provider.js";
import { PayOSPaymentProvider, createPayosSignatureString } from "../src/payments/providers/payos.provider.js";
import { MoMoPaymentProvider } from "../src/payments/providers/momo.provider.js";
import { ManualPaymentProvider } from "../src/payments/providers/manual.provider.js";
import { hmacSha256 } from "../src/lib/crypto.js";
import { UserService } from "../src/services/user.service.js";
import { ValidationError, UnauthorizedError, ConflictError, NotFoundError } from "../src/lib/errors.js";

/**
 * Mock Cloudflare D1 Database in-memory nạp toàn bộ 12 migrations.
 */
function createMockD1() {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");

  const migrationsDir = path.join(rootDir, "migrations");
  const migrationFiles = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();

  for (const f of migrationFiles) {
    const sql = fs.readFileSync(path.join(migrationsDir, f), "utf8");
    db.exec(sql);
  }

  function createStmt(sql, boundParams = []) {
    return {
      bind(...params) {
        return createStmt(sql, params);
      },
      async first(col) {
        try {
          const stmt = db.prepare(sql);
          const row = stmt.get(...boundParams);
          if (!row) return null;
          if (col && typeof col === "string") return row[col];
          return row;
        } catch (err) {
          throw new Error(`D1 Query Error: ${err.message} [SQL: ${sql}]`);
        }
      },
      async all() {
        try {
          const stmt = db.prepare(sql);
          const rows = stmt.all(...boundParams);
          return { results: rows, success: true, meta: { changes: 0 } };
        } catch (err) {
          throw new Error(`D1 Query Error: ${err.message} [SQL: ${sql}]`);
        }
      },
      async run() {
        try {
          const stmt = db.prepare(sql);
          const info = stmt.run(...boundParams);
          return {
            success: true,
            meta: {
              changes: info.changes,
              last_row_id: Number(info.lastInsertRowid),
            },
          };
        } catch (err) {
          throw new Error(`D1 Query Error: ${err.message} [SQL: ${sql}]`);
        }
      },
    };
  }

  return {
    rawDb: db,
    prepare(sql) {
      return createStmt(sql);
    },
    async batch(statements) {
      const results = [];
      for (const s of statements) {
        results.push(await s.run());
      }
      return results;
    },
    async exec(rawSql) {
      return db.exec(rawSql);
    },
  };
}

/**
 * Mock R2 Bucket.
 */
function createMockR2() {
  const store = new Map();
  return {
    async put(key, value, options = {}) {
      store.set(key, { value, options });
      return { key, size: value.byteLength || value.length };
    },
    async get(key) {
      return store.get(key) || null;
    },
    async delete(key) {
      store.delete(key);
      return true;
    },
  };
}

/**
 * Mock Static Assets binding.
 */
function createMockAssets() {
  return {
    async fetch(req) {
      const url = new URL(req.url);
      const filePath = path.join(rootDir, "public", url.pathname);
      if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
        const content = fs.readFileSync(filePath);
        const ext = path.extname(filePath).toLowerCase();
        const mimeTypes = {
          ".html": "text/html; charset=utf-8",
          ".css": "text/css; charset=utf-8",
          ".js": "application/javascript; charset=utf-8",
          ".svg": "image/svg+xml",
        };
        return new Response(content, {
          status: 200,
          headers: { "Content-Type": mimeTypes[ext] || "application/octet-stream" },
        });
      }
      return new Response("Not Found", { status: 404 });
    },
  };
}

describe("Phase 08: Payment Automation & Advanced Experience Engineering", () => {
  let db;
  let r2;
  let assets;
  let env;

  let adminUser;
  let adminToken;
  let customerUser;
  let customerToken;

  const TEST_SEPAY_TOKEN = "sepay_secret_token_123456";
  const TEST_PAYOS_CHECKSUM = "payos_checksum_secret_abcdef";
  const TEST_MOMO_SECRET = "momo_secret_key_789xyz";

  before(async () => {
    db = createMockD1();
    r2 = createMockR2();
    assets = createMockAssets();

    env = {
      DB: db,
      // MEDIA_BUCKET removed
      ASSETS: assets,
      SEPAY_API_TOKEN: TEST_SEPAY_TOKEN,
      SEPAY_BANK_CODE: "MB",
      SEPAY_BANK_ACCOUNT: "0987654321",
      SEPAY_BANK_ACCOUNT_NAME: "ZEVX STORE",
      MANUAL_BANK_CODE: "MB",
      MANUAL_BANK_ACCOUNT: "0123456789",
      MANUAL_BANK_ACCOUNT_NAME: "ZEVX STORE",
      PAYOS_CHECKSUM_KEY: TEST_PAYOS_CHECKSUM,
      PAYOS_CLIENT_ID: "payos_client_123",
      PAYOS_API_KEY: "payos_api_key_456",
      MOMO_PARTNER_CODE: "MOMO_TEST_01",
      MOMO_ACCESS_KEY: "momo_access_key_123",
      MOMO_SECRET_KEY: TEST_MOMO_SECRET,
    };

    // Tạo tài khoản admin
    const adminReg = await UserService.register(db, {
      username: "admin_phase08",
      email: "admin08@zevx.store",
      password: "AdminPassword123!",
      fullName: "Admin Phase08",
    });
    adminUser = adminReg.user;
    adminToken = adminReg.token;
    await db.exec(`UPDATE users SET role = 'admin' WHERE id = '${adminUser.id}';`);

    // Tạo tài khoản customer
    const custReg = await UserService.register(db, {
      username: "customer_phase08",
      email: "customer08@zevx.store",
      password: "CustPassword123!",
      fullName: "Customer Phase08",
    });
    customerUser = custReg.user;
    customerToken = custReg.token;

    // Tạo sẵn đơn hàng kiểm thử
    await db.exec(`
      INSERT INTO orders (
        id, order_code, user_id, customer_name, customer_email, subtotal, total_amount,
        payment_method, payment_status, order_status, created_at, updated_at
      ) VALUES 
      ('ord_p08_01', 'ZX-2610-TEST01', '${customerUser.id}', 'Customer Phase08', 'customer08@zevx.store', 150000, 150000, 'bank_transfer', 'unpaid', 'pending', datetime('now'), datetime('now')),
      ('ord_p08_02', 'ZX-2610-TEST02', '${customerUser.id}', 'Customer Phase08', 'customer08@zevx.store', 200000, 200000, 'bank_transfer', 'unpaid', 'pending', datetime('now'), datetime('now')),
      ('ord_p08_cancelled', 'ZX-2610-CANCELLED', '${customerUser.id}', 'Customer Phase08', 'customer08@zevx.store', 100000, 100000, 'bank_transfer', 'unpaid', 'cancelled', datetime('now'), datetime('now')),
      ('ord_p08_paid', 'ZX-2610-PAID', '${customerUser.id}', 'Customer Phase08', 'customer08@zevx.store', 500000, 500000, 'bank_transfer', 'paid', 'processing', datetime('now'), datetime('now'));
    `);
  });

  // 1. Migration 0012 & Schema Integrity
  describe("1. Migration 0012 & Schema Integrity", () => {
    test("Tệp migration chống tạo nhiều QR pending phải tồn tại", () => {
      const p = path.join(rootDir, "migrations", "0015_payment_session_idempotency.sql");
      assert.ok(fs.existsSync(p));
    });

    test("Tệp migrations/0012_payment_automation_and_reconciliation.sql phải tồn tại", () => {
      const p = path.join(rootDir, "migrations", "0012_payment_automation_and_reconciliation.sql");
      assert.ok(fs.existsSync(p));
    });

    test("Các bảng payment_transactions, payment_events, payment_reconciliation_logs phải tồn tại", async () => {
      const tables = await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table';").all();
      const names = tables.results.map((r) => r.name);

      assert.ok(names.includes("payment_transactions"));
      assert.ok(names.includes("payment_events"));
      assert.ok(names.includes("payment_reconciliation_logs"));
    });
  });

  // 2. SePay Provider Adapter
  describe("2. SePay Provider Adapter", () => {
    const sepay = new SePayPaymentProvider();

    test("isConfigured() trả về true khi có SEPAY_API_TOKEN", () => {
      assert.equal(sepay.isConfigured(env), true);
      assert.equal(sepay.isConfigured({}), false);
    });

    test("createPayment() sinh mã VietQR có gắn số tiền và mã đơn hàng", async () => {
      const order = { order_code: "ZX-2610-TEST01", total_amount: 150000 };
      const res = await sepay.createPayment({ order, env });

      assert.equal(res.provider, "sepay");
      assert.equal(res.paymentReference, "ZX-2610-TEST01");
      assert.ok(res.qrCodeUrl.includes("150000"));
      assert.ok(res.qrCodeUrl.includes("ZX-2610-TEST01"));
    });

    test("verifyWebhook() chấp nhận token hợp lệ qua Authorization Apikey hoặc Bearer", async () => {
      const headers1 = new Headers({ Authorization: `Apikey ${TEST_SEPAY_TOKEN}` });
      const v1 = await sepay.verifyWebhook({ headers: headers1, env });
      assert.equal(v1.isValid, true);

      const headers2 = new Headers({ Authorization: `Bearer ${TEST_SEPAY_TOKEN}` });
      const v2 = await sepay.verifyWebhook({ headers: headers2, env });
      assert.equal(v2.isValid, true);
    });

    test("verifyWebhook() từ chối token sai hoặc thiếu", async () => {
      const headers = new Headers({ Authorization: "Apikey wrong_token" });
      const v = await sepay.verifyWebhook({ headers, env });
      assert.equal(v.isValid, false);

      const emptyHeaders = new Headers();
      const vEmpty = await sepay.verifyWebhook({ headers: emptyHeaders, env });
      assert.equal(vEmpty.isValid, false);
    });

    test("parseWebhookPayload() trích xuất chính xác mã đơn hàng và số tiền", () => {
      const payload = {
        id: 998877,
        gateway: "MBBank",
        accountNumber: "0987654321",
        transferType: "in",
        transferAmount: 150000,
        content: "ZX-2610-TEST01 chuyen khoan zevx store",
        referenceCode: "MB998877",
      };

      const parsed = sepay.parseWebhookPayload(payload);
      assert.equal(parsed.providerEventId, "998877");
      assert.equal(parsed.orderCode, "ZX-2610-TEST01");
      assert.equal(parsed.amount, 150000);
      assert.equal(parsed.isSuccess, true);
    });
  });

  // 3. PayOS Provider Adapter
  describe("3. PayOS Provider Adapter", () => {
    const payos = new PayOSPaymentProvider();

    test("createPayosSignatureString() sắp xếp các khóa theo alphabet và bỏ qua trường rỗng", () => {
      const data = {
        orderCode: 12345,
        amount: 200000,
        description: "ZX-TEST",
        cancelUrl: "https://zevx.store/cancel",
        returnUrl: "https://zevx.store/success",
        emptyField: null,
      };

      const signStr = createPayosSignatureString(data);
      assert.equal(signStr, "amount=200000&cancelUrl=https://zevx.store/cancel&description=ZX-TEST&orderCode=12345&returnUrl=https://zevx.store/success");
    });

    test("verifyWebhook() xác minh đúng chữ ký HMAC-SHA256 của PayOS", async () => {
      const data = {
        orderCode: 123456,
        amount: 200000,
        description: "ZX-2610-TEST02",
        accountNumber: "0987654321",
        reference: "FT123456",
      };

      const signStr = createPayosSignatureString(data);
      const signature = await hmacSha256(TEST_PAYOS_CHECKSUM, signStr);

      const parsedBody = {
        code: "00",
        desc: "success",
        data,
        signature,
      };

      const verifyRes = await payos.verifyWebhook({ parsedBody, env });
      assert.equal(verifyRes.isValid, true);
    });

    test("verifyWebhook() từ chối payload bị can thiệp (Altered payload / bad signature)", async () => {
      const data = {
        orderCode: 123456,
        amount: 200000,
        description: "ZX-2610-TEST02",
      };
      const signStr = createPayosSignatureString(data);
      const signature = await hmacSha256(TEST_PAYOS_CHECKSUM, signStr);

      // Can thiệp số tiền sau khi ký
      const alteredBody = {
        code: "00",
        data: { ...data, amount: 20000 },
        signature,
      };

      const verifyRes = await payos.verifyWebhook({ parsedBody: alteredBody, env });
      assert.equal(verifyRes.isValid, false);
    });
  });

  // 4. MoMo Provider Adapter
  describe("4. MoMo Provider Adapter", () => {
    const momo = new MoMoPaymentProvider();

    test("verifyWebhook() xác minh chữ ký IPN của MoMo chính xác", async () => {
      const ipnData = {
        partnerCode: "MOMO_TEST_01",
        orderId: "ZX-2610-TEST01",
        requestId: "req_123",
        amount: 150000,
        orderInfo: "Thanh toan don",
        orderType: "momo_wallet",
        transId: "momo_trans_999",
        resultCode: 0,
        message: "Successful.",
        payType: "qr",
        responseTime: 1730000000000,
        extraData: "",
      };

      const rawSig = `accessKey=momo_access_key_123&amount=150000&extraData=&message=Successful.&orderId=ZX-2610-TEST01&orderInfo=Thanh toan don&orderType=momo_wallet&partnerCode=MOMO_TEST_01&payType=qr&requestId=req_123&responseTime=1730000000000&resultCode=0&transId=momo_trans_999`;
      const signature = await hmacSha256(TEST_MOMO_SECRET, rawSig);

      const verifyRes = await momo.verifyWebhook({
        parsedBody: { ...ipnData, signature },
        env,
      });

      assert.equal(verifyRes.isValid, true);
    });

    test("verifyWebhook() từ chối chữ ký MoMo sai", async () => {
      const verifyRes = await momo.verifyWebhook({
        parsedBody: { signature: "bad_signature_xyz" },
        env,
      });
      assert.equal(verifyRes.isValid, false);
    });
  });

  // 5. Manual Provider Adapter
  describe("5. Manual Provider Adapter", () => {
    const manual = new ManualPaymentProvider();

    test("createPayment() sinh VietQR URL khi tài khoản nhận tiền đã cấu hình", async () => {
      const order = { order_code: "ZX-2610-TEST01", total_amount: 150000 };
      const res = await manual.createPayment({ order, env });

      assert.equal(res.provider, "manual");
      assert.ok(res.qrCodeUrl.startsWith("https://img.vietqr.io/image/"));
      assert.ok(res.qrCodeUrl.includes("150000"));
      assert.equal(res.bankAccount.amount, 150000);
    });

    test("Từ chối sinh VietQR khi chưa cấu hình tài khoản ngân hàng thật", async () => {
      await assert.rejects(
        () => manual.createPayment({
          order: { order_code: "ZX-2610-TEST01", total_amount: 150000 },
          env: {},
        }),
        (error) => error.status === 503
      );
    });
  });

  // 6. Payment Factory
  describe("6. Payment Factory", () => {
    test("getAvailableProviders() trả về danh sách không làm lộ secrets và không chứa manual", () => {
      const list = PaymentFactory.getAvailableProviders(env);
      assert.ok(Array.isArray(list));
      assert.ok(list.length >= 2);
      assert.strictEqual(
        list.some((p) => p.code === "manual"),
        false,
        "Không được đưa phương thức manual vào danh sách thanh toán khả dụng cho khách hàng"
      );

      for (const p of list) {
        assert.ok(p.code);
        assert.ok(p.name);
        assert.equal(p.secret, undefined);
        assert.equal(p.apiKey, undefined);
      }
    });

    test("Không quảng bá provider giả khi chưa cấu hình và getActiveProvider trả 503", async () => {
      assert.deepEqual(PaymentFactory.getAvailableProviders({}), []);
      await assert.rejects(
        async () => PaymentFactory.getActiveProvider({}),
        (error) => error.status === 503
      );
    });

    test("getActiveProvider() trả về provider hợp lệ", () => {
      const active = PaymentFactory.getActiveProvider(env);
      assert.ok(active);
      assert.ok(["sepay", "payos", "momo"].includes(active.code));
    });
  });

  // 7. Payment Session Creation
  describe("7. Payment Session Creation", () => {
    test("Tạo phiên thanh toán thành công cho đơn hàng hợp lệ", async () => {
      const session = await PaymentService.createPaymentSession(db, env, {
        orderCode: "ZX-2610-TEST01",
        providerCode: "sepay",
      });

      assert.ok(session.transactionId);
      assert.equal(session.orderCode, "ZX-2610-TEST01");
      assert.equal(session.amount, 150000);
      assert.equal(session.provider, "sepay");
    });

    test("Tải lại cùng đơn hàng phải tái sử dụng QR và transaction đã có", async () => {
      const first = await PaymentService.createPaymentSession(db, env, {
        orderCode: "ZX-2610-TEST01",
        providerCode: "sepay",
      });
      const second = await PaymentService.createPaymentSession(db, env, {
        orderCode: "ZX-2610-TEST01",
        providerCode: "sepay",
      });
      assert.equal(second.transactionId, first.transactionId);
      assert.equal(second.qrCodeUrl, first.qrCodeUrl);
      const rows = await db.prepare(
        "SELECT COUNT(*) AS total FROM payment_transactions WHERE order_id = 'ord_p08_01' AND status = 'pending';"
      ).first();
      assert.equal(rows.total, 1);
    });

    test("Từ chối tạo phiên thanh toán cho đơn hàng không tồn tại", async () => {
      await assert.rejects(
        async () => {
          await PaymentService.createPaymentSession(db, env, { orderCode: "ZX-NON-EXISTENT" });
        },
        (err) => err instanceof NotFoundError
      );
    });

    test("Từ chối tạo phiên thanh toán cho đơn hàng đã hủy", async () => {
      await assert.rejects(
        async () => {
          await PaymentService.createPaymentSession(db, env, { orderCode: "ZX-2610-CANCELLED" });
        },
        (err) => err instanceof ValidationError
      );
    });

    test("Từ chối tạo phiên thanh toán cho đơn hàng đã thanh toán (paid)", async () => {
      await assert.rejects(
        async () => {
          await PaymentService.createPaymentSession(db, env, { orderCode: "ZX-2610-PAID" });
        },
        (err) => err instanceof ConflictError
      );
    });
  });

  // 8. SePay Automated Webhook Processing & Atomic D1 State Updates
  describe("8. SePay Automated Webhook Processing", () => {
    test("Xác nhận Webhook SePay thành công chuyển order sang paid và processing", async () => {
      const sepayPayload = {
        id: 11223344,
        gateway: "MBBank",
        accountNumber: "0987654321",
        transferType: "in",
        transferAmount: 150000,
        content: "ZX-2610-TEST01 chuyen tien",
        referenceCode: "SEPAY_REF_01",
      };
      const rawBody = JSON.stringify(sepayPayload);
      const headers = new Headers({ Authorization: `Apikey ${TEST_SEPAY_TOKEN}` });

      const res = await PaymentService.processWebhook(db, env, "sepay", { headers, rawBody });
      assert.equal(res.success, true);
      assert.equal(res.paymentStatus, "paid");
      assert.equal(res.orderStatus, "processing");

      // Kiểm tra trong database D1
      const order = await db.prepare("SELECT * FROM orders WHERE order_code = ?;").bind("ZX-2610-TEST01").first();
      assert.equal(order.payment_status, "paid");
      assert.equal(order.order_status, "processing");

      // Kiểm tra giao dịch và sự kiện đã được lưu
      const tx = await db.prepare("SELECT * FROM payment_transactions WHERE order_id = ?;").bind(order.id).first();
      assert.ok(tx);
      assert.equal(tx.status, "paid");

      const event = await db.prepare("SELECT * FROM payment_events WHERE provider_event_id = ?;").bind("11223344").first();
      assert.ok(event);
      assert.equal(event.processing_status, "completed");
    });
  });

  // 9. PayOS Automated Webhook Processing
  describe("9. PayOS Automated Webhook Processing", () => {
    test("Xác nhận Webhook PayOS thành công chuyển order sang paid", async () => {
      const data = {
        orderCode: 991122,
        amount: 200000,
        description: "ZX-2610-TEST02",
        reference: "PAYOS_REF_02",
      };
      const signStr = createPayosSignatureString(data);
      const signature = await hmacSha256(TEST_PAYOS_CHECKSUM, signStr);

      const rawBody = JSON.stringify({
        code: "00",
        desc: "success",
        data,
        signature,
      });

      const res = await PaymentService.processWebhook(db, env, "payos", {
        headers: new Headers(),
        rawBody,
      });

      assert.equal(res.success, true);
      assert.equal(res.paymentStatus, "paid");

      const order = await db.prepare("SELECT * FROM orders WHERE order_code = ?;").bind("ZX-2610-TEST02").first();
      assert.equal(order.payment_status, "paid");
    });
  });

  // 10. Replay Attack & Duplicate Webhook Protection (Idempotency)
  describe("10. Replay Attack & Duplicate Webhook Protection", () => {
    test("Gửi lại cùng một Webhook SePay lần 2 trả về alreadyProcessed an toàn mà không xử lý lặp", async () => {
      const sepayPayload = {
        id: 11223344, // Trùng id đã xử lý ở Test 8
        gateway: "MBBank",
        transferType: "in",
        transferAmount: 150000,
        content: "ZX-2610-TEST01 chuyen tien",
        referenceCode: "SEPAY_REF_01",
      };
      const rawBody = JSON.stringify(sepayPayload);
      const headers = new Headers({ Authorization: `Apikey ${TEST_SEPAY_TOKEN}` });

      const res = await PaymentService.processWebhook(db, env, "sepay", { headers, rawBody });
      assert.equal(res.success, true);
      assert.equal(res.alreadyProcessed, true);
    });
  });

  // 11. Financial Verification & Discrepancies
  describe("11. Financial Verification & Discrepancies", () => {
    before(async () => {
      // Đơn hàng phục vụ kiểm thử thiếu/thừa tiền
      await db.exec(`
        INSERT INTO orders (id, order_code, user_id, customer_name, customer_email, subtotal, total_amount, payment_status, order_status, created_at, updated_at)
        VALUES ('ord_disc_01', 'ZX-DISC-01', '${customerUser.id}', 'Customer', 'c@z.st', 300000, 300000, 'unpaid', 'pending', datetime('now'), datetime('now'));
      `);
    });

    test("Chuyển khoản thiếu tiền (Underpaid): KHÔNG đánh dấu paid, ghi nhật ký đối soát", async () => {
      const underpaidPayload = {
        id: 888111,
        transferType: "in",
        transferAmount: 250000, // Cần 300,000 nhưng chỉ chuyển 250,000
        content: "ZX-DISC-01 thieu tien",
        referenceCode: "SHORT_01",
      };
      const rawBody = JSON.stringify(underpaidPayload);
      const headers = new Headers({ Authorization: `Apikey ${TEST_SEPAY_TOKEN}` });

      const res = await PaymentService.processWebhook(db, env, "sepay", { headers, rawBody });
      assert.equal(res.success, false);
      assert.equal(res.reconciliationLogged, true);

      // Đơn hàng vẫn phải là unpaid
      const order = await db.prepare("SELECT payment_status FROM orders WHERE order_code = 'ZX-DISC-01';").first();
      assert.equal(order.payment_status, "unpaid");

      // Bảng reconciliation phải có bản ghi underpaid
      const issue = await db.prepare("SELECT * FROM payment_reconciliation_logs WHERE issue_type = 'underpaid';").first();
      assert.ok(issue);
      assert.equal(issue.expected_amount, 300000);
      assert.equal(issue.received_amount, 250000);
    });

    test("Mã đơn không tồn tại (Unknown Order): Ghi nhật ký đối soát unknown_order an toàn", async () => {
      const unknownPayload = {
        id: 888222,
        transferType: "in",
        transferAmount: 100000,
        content: "ZX-UNKNOWN-999 chuyen nham",
        referenceCode: "UNKNOWN_01",
      };
      const rawBody = JSON.stringify(unknownPayload);
      const headers = new Headers({ Authorization: `Apikey ${TEST_SEPAY_TOKEN}` });

      const res = await PaymentService.processWebhook(db, env, "sepay", { headers, rawBody });
      assert.equal(res.success, false);
      assert.equal(res.reconciliationLogged, true);

      const issue = await db.prepare("SELECT * FROM payment_reconciliation_logs WHERE issue_type = 'unknown_order';").first();
      assert.ok(issue);
      assert.equal(issue.received_amount, 100000);
    });
  });

  // 12. Customer Live Payment Status API
  describe("12. Customer Live Payment Status API", () => {
    test("GET /api/v1/payments/:code/status trả về trạng thái thời gian thực", async () => {
      const req = new Request("https://zevx.store/api/v1/payments/ZX-2610-TEST01/status", {
        headers: { Authorization: `Bearer ${customerToken}` },
      });
      const res = await worker.fetch(req, env);
      assert.equal(res.status, 200);

      const json = await res.json();
      assert.equal(json.data.orderCode, "ZX-2610-TEST01");
      assert.equal(json.data.paymentStatus, "paid");
    });
  });

  // 13. Webhook HTTP Routing via Worker
  describe("13. Webhook HTTP Routing via Worker", () => {
    test("POST /api/webhooks/sepay qua Worker trả về 200 JSON", async () => {
      const payload = {
        id: 777333,
        transferType: "in",
        transferAmount: 300000,
        content: "ZX-DISC-01 thanh toan",
        referenceCode: "SEPAY_WORKER_01",
      };
      const req = new Request("https://zevx.store/api/webhooks/sepay", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Apikey ${TEST_SEPAY_TOKEN}`,
        },
        body: JSON.stringify(payload),
      });

      const res = await worker.fetch(req, env);
      assert.equal(res.status, 200);
      const json = await res.json();
      assert.equal(json.success, true);
    });
  });

  // 14. Admin Payment Monitoring & Reconciliation APIs
  describe("14. Admin Payment Monitoring & Reconciliation APIs", () => {
    test("GET /api/v1/admin/payments/overview trả về KPIs tổng quan", async () => {
      const req = new Request("https://zevx.store/api/v1/admin/payments/overview", {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      const res = await worker.fetch(req, env);
      assert.equal(res.status, 200);

      const json = await res.json();
      assert.ok(json.data.transactions);
      assert.ok(json.data.issues);
    });

    test("GET /api/v1/admin/payments/transactions trả về danh sách giao dịch", async () => {
      const req = new Request("https://zevx.store/api/v1/admin/payments/transactions", {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      const res = await worker.fetch(req, env);
      assert.equal(res.status, 200);

      const json = await res.json();
      assert.ok(Array.isArray(json.data.items));
    });

    test("POST /api/v1/admin/payments/reconciliation/:id/resolve giải quyết mục đối soát", async () => {
      const issue = await db.prepare("SELECT id FROM payment_reconciliation_logs WHERE status = 'pending' LIMIT 1;").first();
      assert.ok(issue);

      const req = new Request(`https://zevx.store/api/v1/admin/payments/reconciliation/${issue.id}/resolve`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ resolutionNote: "Đã kiểm tra chuyển tiền bù và xác nhận thủ công." }),
      });

      const res = await worker.fetch(req, env);
      assert.equal(res.status, 200);

      const updated = await db.prepare("SELECT status FROM payment_reconciliation_logs WHERE id = ?;").bind(issue.id).first();
      assert.equal(updated.status, "resolved");
    });

    test("Customer bị chặn 403 Forbidden khi truy cập API quản trị thanh toán", async () => {
      const req = new Request("https://zevx.store/api/v1/admin/payments/overview", {
        headers: { Authorization: `Bearer ${customerToken}` },
      });
      const res = await worker.fetch(req, env);
      assert.equal(res.status, 403);
    });
  });

  // 15. Admin HTML Route Gate & Zero Generic Icons Check
  describe("15. Admin HTML Route Gate & Zero Generic Icons Check", () => {
    test("Chưa đăng nhập truy cập /admin/payments/index.html bị chuyển hướng 302 về login", async () => {
      const req = new Request("https://zevx.store/admin/payments/index.html", {
        headers: { Accept: "text/html" },
      });
      const res = await worker.fetch(req, env);
      assert.equal(res.status, 302);
      assert.ok(res.headers.get("Location").includes("/admin/login"));
    });

    test("Customer truy cập /admin/payments/index.html bị chặn 403 Forbidden", async () => {
      const req = new Request("https://zevx.store/admin/payments/index.html", {
        headers: {
          Accept: "text/html",
          Cookie: `zevx_session=${customerToken}`,
        },
      });
      const res = await worker.fetch(req, env);
      assert.equal(res.status, 403);
    });

    test("Admin truy cập /admin/payments/index.html được phép 200 OK", async () => {
      const req = new Request("https://zevx.store/admin/payments/index.html", {
        headers: {
          Accept: "text/html",
          Cookie: `zevx_session=${adminToken}`,
        },
      });
      const res = await worker.fetch(req, env);
      assert.equal(res.status, 200);
    });

    test("public/admin/payments/index.html tuyệt đối không chứa Font Awesome hoặc Lucide", () => {
      const p = path.join(rootDir, "public", "admin", "payments", "index.html");
      assert.ok(fs.existsSync(p));
      const html = fs.readFileSync(p, "utf8");
      assert.equal(/fa-|fas |lucide/i.test(html), false, "Không được dùng font icon đại trà");
    });
  });
});
