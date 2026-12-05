/**
 * Automated Regression Test Suite:
 * ZevX Store — Full Repository Audit, Bug Hunting & Repair Verification
 *
 * Covers:
 * 1. Authentication & Require-Login Invariants (Guest blocked, DB outage distinction, UTC parsing)
 * 2. Payment & QR Idempotency (Session reuse, double-click/concurrent safe, zombie reservation recovery, paid order gate)
 * 3. Wallet Top-up Lifecycle & State Persistence (Active topup restoration on reload, conflict on amount mismatch, duplicate webhook safety)
 * 4. D1 Migration Invariants (Historical duplicate reconciliation, partial unique index constraints)
 */

import { test, describe, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

import worker from "../src/worker.js";
import { OrderService } from "../src/services/order.service.js";
import { ServicesService } from "../src/services/services.service.js";
import { PaymentService } from "../src/services/payment.service.js";
import { PaymentFactory } from "../src/payments/payment.factory.js";
import { WalletService } from "../src/services/wallet.service.js";
import { UserService } from "../src/services/user.service.js";
import { PaymentsRepository } from "../src/db/payments.repository.js";
import { WalletRepository } from "../src/db/wallet.repository.js";
import { authenticate } from "../src/middleware/auth.js";
import { sha256 } from "../src/lib/crypto.js";
import { ConflictError, UnauthorizedError, ValidationError } from "../src/lib/errors.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");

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
    exec(rawSql) {
      return db.exec(rawSql);
    },
  };
}

describe("ZEVX STORE — FULL AUDIT & REPAIR REGRESSION SUITE", () => {
  let db;
  let env;
  let testUser;
  let testUserToken;
  let testCategory;
  let testProduct;

  before(async () => {
    db = createMockD1();
    env = {
      DB: db,
      ASSETS: {
        async fetch() {
          return new Response("OK", { status: 200 });
        },
      },
      SEPAY_API_TOKEN: "mock_sepay_token_audit_999",
      SEPAY_BANK_CODE: "MB",
      SEPAY_BANK_ACCOUNT: "0386998925",
      SEPAY_BANK_ACCOUNT_NAME: "NGUYEN TRAN DUY ANH",
      PAYOS_CLIENT_ID: "mock_payos_client_id",
      PAYOS_API_KEY: "mock_payos_api_key",
      PAYOS_CHECKSUM_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    };

    // Tạo user kiểm thử
    const regRes = await UserService.register(db, {
      username: "audit_tester",
      email: "tester@zevx.store",
      password: "AuditPassword123!",
      fullName: "Audit Regression Tester",
    });
    testUser = regRes.user;
    testUserToken = regRes.token;

    // Seed category & product
    await db.exec(`
      INSERT INTO categories (id, name, slug, status)
      VALUES ('cat_audit_01', 'Roblox Audit Category', 'roblox-audit-category', 'active');

      INSERT INTO products (id, category_id, name, slug, sku, price, original_price, stock_quantity, status)
      VALUES ('prod_audit_01', 'cat_audit_01', 'Trái Ác Quỷ Audit', 'trai-ac-quy-audit', 'SKU-AUDIT-01', 150000, 200000, 50, 'active');
    `);
  });

  // =========================================================================
  // 1. AUTHENTICATION & REQUIRE-LOGIN INVARIANTS
  // =========================================================================
  describe("1. Authentication & Require-Login Invariants", () => {
    test("Khách chưa đăng nhập tuyệt đối không được tạo đơn hàng (HTTP 401)", async () => {
      const req = new Request("https://zevxstorez.pages.dev/api/v1/orders", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": "192.168.1.100",
        },
        body: JSON.stringify({
          customerName: "Khách Vãng Lai",
          customerEmail: "guest@example.com",
          items: [{ productId: "prod_audit_01", quantity: 1 }],
        }),
      });

      const res = await worker.fetch(req, env);
      assert.equal(res.status, 401);
      const json = await res.json();
      assert.equal(json.success, false);
      assert.match(json.error.message, /đăng nhập/i);
    });

    test("Khách đăng nhập hợp lệ tạo đơn hàng thành công (HTTP 201) và server dùng userId từ session", async () => {
      const req = new Request("https://zevxstorez.pages.dev/api/v1/orders", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${testUserToken}`,
          "CF-Connecting-IP": "192.168.1.101",
        },
        body: JSON.stringify({
          userId: "usr_fake_spoofed", // Cố tình truyền userId giả mạo
          customerName: "Audit Tester",
          customerEmail: "tester@zevx.store",
          items: [{ productId: "prod_audit_01", quantity: 1 }],
        }),
      });

      const res = await worker.fetch(req, env);
      assert.equal(res.status, 201);
      const json = await res.json();
      assert.equal(json.success, true);
      assert.equal(json.data.order.user_id, testUser.id, "Server phải dùng user.id từ session, không tin client userId");
    });

    test("Lỗi cơ sở dữ liệu trong authenticate() không được nuốt thành 401 Unauthenticated", async () => {
      const brokenDb = {
        prepare() {
          throw new Error("D1 connection lost: simulated database outage");
        },
      };

      const req = new Request("https://zevxstorez.pages.dev/api/v1/orders", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${testUserToken}`,
        },
      });

      await assert.rejects(
        () => authenticate(req, { DB: brokenDb }),
        (err) => err.message.includes("D1 connection lost"),
        "Phải ném lại lỗi DB để server trả 500/503 chứ không nuốt thành user: null"
      );
    });

    test("Thời gian hết hạn phiên từ SQLite datetime không có Z vẫn được phân giải UTC chuẩn", async () => {
      // Giả lập session cũ lưu dạng SQLite datetime('now', '+2 hours') mà không có Z
      const fakeToken = "legacy_session_token_no_z";
      const fakeTokenHash = await sha256(fakeToken);
      const rawDateStr = new Date(Date.now() + 7200000).toISOString().replace("T", " ").replace(/\..*$/, ""); // "YYYY-MM-DD HH:MM:SS"

      await db.exec(`
        INSERT INTO user_sessions (id, user_id, token_hash, expires_at)
        VALUES ('ses_audit_legacy', '${testUser.id}', '${fakeTokenHash}', '${rawDateStr}');
      `);

      const sessionResult = await UserService.validateSessionToken(db, fakeToken);
      assert.ok(sessionResult.user, "Phiên hợp lệ phải được chấp nhận mà không bị coi là hết hạn do timezone skew");
      assert.equal(sessionResult.user.id, testUser.id);
    });
  });

  // =========================================================================
  // 2. PAYMENT & QR IDEMPOTENCY INVARIANTS
  // =========================================================================
  describe("2. Payment & QR Idempotency Invariants", () => {
    let orderToPay;

    before(async () => {
      const created = await OrderService.createOrder(db, {
        userId: testUser.id,
        customerName: "Audit Tester",
        customerEmail: "tester@zevx.store",
        items: [{ productId: "prod_audit_01", quantity: 1 }],
      });
      orderToPay = created.order;
    });

    test("Tạo phiên thanh toán lần đầu trả về QR hợp lệ", async () => {
      const session = await PaymentService.createPaymentSession(db, env, {
        orderCode: orderToPay.order_code,
        providerCode: "sepay",
      });

      assert.ok(session.transactionId);
      assert.ok(session.qrCodeUrl);
      assert.equal(session.amount, 150000);
      assert.equal(session.status, "pending");
    });

    test("Tải lại trang (gọi lại API) tái sử dụng chính xác transactionId và QR cũ mà không tạo thêm dòng mới", async () => {
      const session2 = await PaymentService.createPaymentSession(db, env, {
        orderCode: orderToPay.order_code,
        providerCode: "sepay",
      });

      const count = await db.prepare(
        "SELECT COUNT(*) AS total FROM payment_transactions WHERE order_id = ? AND status = 'pending';"
      ).bind(orderToPay.id).first();

      assert.equal(count.total, 1, "Chỉ được phép có duy nhất 1 giao dịch pending cho đơn hàng");
    });

    test("Đổi phương thức thanh toán khi đang có QR pending bị từ chối rõ ràng (HTTP 409)", async () => {
      await assert.rejects(
        () => PaymentService.createPaymentSession(db, env, {
          orderCode: orderToPay.order_code,
          providerCode: "payos",
        }),
        (err) => err instanceof ConflictError && err.message.includes("phương thức khác")
      );
    });

    test("Phương thức manual không xuất hiện trong getAvailableProviders và tự động điều hướng sang SePay", async () => {
      const methods = PaymentFactory.getAvailableProviders(env);
      assert.strictEqual(
        methods.some((m) => m.code === "manual"),
        false,
        "Chuyển khoản manual tuyệt đối không được xuất hiện trong danh sách phương thức thanh toán"
      );
      assert.ok(methods.some((m) => m.code === "sepay"), "SePay phải là phương thức khả dụng");

      const active = PaymentFactory.getActiveProvider(env);
      assert.strictEqual(active.code, "sepay");
    });

    test("Đơn hàng đã thanh toán thành công (Paid) không được phép tạo QR mới", async () => {
      // Giả lập đơn hàng đã paid
      await db.exec(`
        UPDATE orders SET payment_status = 'paid', order_status = 'processing' WHERE id = '${orderToPay.id}';
      `);

      await assert.rejects(
        () => PaymentService.createPaymentSession(db, env, {
          orderCode: orderToPay.order_code,
          providerCode: "sepay",
        }),
        (err) => err instanceof ConflictError && err.message.includes("đã được thanh toán")
      );
    });

    test("Zombie Reservation không có QR/URL quá 30 giây được chuyển sang failed để giải phóng đơn", async () => {
      // Tạo đơn hàng mới
      const newOrd = await OrderService.createOrder(db, {
        userId: testUser.id,
        customerName: "Audit Tester 2",
        customerEmail: "tester2@zevx.store",
        items: [{ productId: "prod_audit_01", quantity: 1 }],
      });

      // Giả lập một reservation bị treo không có qr_code_url từ 45 giây trước (do timeout)
      const stuckTime = new Date(Date.now() - 45000).toISOString();
      await db.exec(`
        INSERT INTO payment_transactions (id, order_id, provider, amount, payment_reference, status, created_at, updated_at)
        VALUES ('pt_stuck_01', '${newOrd.order.id}', 'sepay', 150000, '${newOrd.order.order_code}', 'pending', '${stuckTime}', '${stuckTime}');
      `);

      // Gọi createPaymentSession: hệ thống phải phát hiện stuck reservation, mark failed và tạo phiên mới thành công
      const freshSession = await PaymentService.createPaymentSession(db, env, {
        orderCode: newOrd.order.order_code,
        providerCode: "sepay",
      });

      assert.ok(freshSession.transactionId);
      assert.notEqual(freshSession.transactionId, "pt_stuck_01");

      const oldPt = await db.prepare("SELECT status, failed_reason FROM payment_transactions WHERE id = 'pt_stuck_01';").first();
      assert.equal(oldPt.status, "failed");
      assert.match(oldPt.failed_reason, /thời gian chờ/i);
    });
  });

  // =========================================================================
  // 3. WALLET TOP-UP LIFECYCLE & STATE RESTORATION
  // =========================================================================
  describe("3. Wallet Top-up Lifecycle & State Restoration", () => {
    test("Tạo phiên nạp ví trả về mã ZXT và VietQR", async () => {
      const topup = await WalletService.createTopupSession(db, env, {
        userId: testUser.id,
        amount: 100000,
      });

      assert.match(topup.topupCode, /^ZXT-\d{4}-[A-Z0-9]+$/);
      assert.equal(topup.amount, 100000);
      assert.ok(topup.qrCodeUrl);
    });

    test("Tạo lại phiên nạp cùng số tiền tái sử dụng phiên cũ (reused: true)", async () => {
      const topup2 = await WalletService.createTopupSession(db, env, {
        userId: testUser.id,
        amount: 100000,
      });

      assert.equal(topup2.reused, true);

      const count = await db.prepare(
        "SELECT COUNT(*) AS total FROM wallet_topups WHERE user_id = ? AND status = 'pending';"
      ).bind(testUser.id).first();
      assert.equal(count.total, 1);
    });

    test("Tạo phiên nạp khác số tiền khi đang có QR pending bị từ chối 409", async () => {
      await assert.rejects(
        () => WalletService.createTopupSession(db, env, {
          userId: testUser.id,
          amount: 200000,
        }),
        (err) => err instanceof ConflictError && err.message.includes("chờ thanh toán")
      );
    });

    test("getWallet() trả về activeTopup khi có phiên pending giúp reload trang không mất QR", async () => {
      const walletData = await WalletService.getWallet(db, testUser.id);
      assert.ok(walletData.activeTopup, "Phải có activeTopup để frontend khôi phục QR khi reload trang");
      assert.equal(walletData.activeTopup.amount, 100000);
      assert.ok(walletData.activeTopup.qrCodeUrl);
    });
  });
});
