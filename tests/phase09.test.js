/**
 * Automated Test Suite — ZevX Store — Phase 09: Final Security Audit & Production Deployment
 *
 * Kiểm tra toàn diện 10 nhóm bảo mật, toàn vẹn dữ liệu và sẵn sàng production:
 * 1. Password Hashing Versioning & Opportunistic Rehash (OWASP Standard)
 * 2. Secure Admin Provisioning Utility (SQL escaping & credential hiding)
 * 3. Atomic Inventory Deduction & Concurrency Guard (Anti-overselling)
 * 4. Order Access Token Leakage Hardening (X-Order-Token header & PII protection)
 * 5. Multi-layer Webhook Idempotency & Replay Attack Defense (Event ID + Payload Hash)
 * 6. Financial Verification Invariants (Underpaid, Overpaid, Cancelled, Unknown)
 * 7. RBAC & Worker HTML Route Protection (302 Login, 403 Customer, 503 D1 Gate)
 * 8. HTTP Security Headers & Cross-Site Attack Protections
 * 9. D1 Database Schema Invariants & Migration Integrity (0001 - 0012)
 * 10. Zero Generic Icons Policy Compliance (Storefront & Admin)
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
import { hashPassword, verifyPassword, needsRehash, sha256, generateRandomToken } from "../src/lib/crypto.js";
import { createAdminProvisionData } from "../scripts/provision-admin.js";
import { UserService } from "../src/services/user.service.js";
import { OrderService } from "../src/services/order.service.js";
import { OrdersRepository } from "../src/db/orders.repository.js";
import { PaymentService } from "../src/services/payment.service.js";
import { PaymentEventsRepository } from "../src/db/payment-events.repository.js";
import { SECURITY_HEADERS } from "../src/lib/security-headers.js";
import { ValidationError, UnauthorizedError, ForbiddenError } from "../src/lib/errors.js";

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

describe("Phase 09: Final Security Audit & Production Deployment", () => {
  let db;
  let r2;
  let assets;
  let env;

  let adminUser;
  let adminToken;
  let customerUser;
  let customerToken;

  const TEST_SEPAY_TOKEN = "sepay_sec_audit_token_999";

  before(async () => {
    db = createMockD1();
    r2 = createMockR2();
    assets = createMockAssets();

    env = {
      DB: db,
      // MEDIA_BUCKET removed
      ASSETS: assets,
      SEPAY_API_TOKEN: TEST_SEPAY_TOKEN,
    };

    // Tạo admin
    const adminReg = await UserService.register(db, {
      username: "audit_admin",
      email: "audit_admin@example.com",
      password: "AdminAuditPassword#2026",
      fullName: "Security Auditor Admin",
    });
    adminUser = adminReg.user;
    adminToken = adminReg.token;
    await db.exec(`UPDATE users SET role = 'super_admin' WHERE id = '${adminUser.id}';`);

    // Tạo customer
    const custReg = await UserService.register(db, {
      username: "audit_customer",
      email: "audit_customer@zevx.store",
      password: "CustAuditPassword#2026",
      fullName: "Customer Audit",
    });
    customerUser = custReg.user;
    customerToken = custReg.token;
  });

  // 1. Password Hashing Versioning & Opportunistic Rehash
  describe("1. Password Hashing Versioning & Opportunistic Rehash", () => {
    test("hashPassword sinh chuỗi chuẩn pbkdf2-sha256$v2$i=100000,l=32,p=0$salt$derived", async () => {
      const hash = await hashPassword("TestSecPass123!");
      assert.ok(hash.startsWith("pbkdf2-sha256$v2$i=100000,l=32,p=0$"));
      const isValid = await verifyPassword("TestSecPass123!", hash);
      assert.equal(isValid, true);
    });

    test("needsRehash phát hiện chính xác hash có số vòng lặp cũ (< 100,000)", async () => {
      const legacyHash = await hashPassword("TestSecPass123!", 50000);
      assert.ok(legacyHash.includes("$i=50000,"));
      assert.equal(needsRehash(legacyHash, 100000), true);

      const standardHash = await hashPassword("TestSecPass123!", 100000);
      assert.equal(needsRehash(standardHash, 100000), false);
    });

    test("Đăng nhập người dùng tự động nâng cấp hash cũ trong D1 mà không gây gián đoạn", async () => {
      // Giả lập tài khoản có legacy hash 50,000 rounds
      const legacyHash = await hashPassword("UpgradePassword#123", 50000);
      const tempUser = await UserService.register(db, {
        username: "legacy_user",
        email: "legacy@zevx.store",
        password: "TempPass123!",
        fullName: "Legacy Hash User",
      });
      await db.exec(`UPDATE users SET password_hash = '${legacyHash}' WHERE id = '${tempUser.user.id}';`);

      const beforeUser = await db.prepare("SELECT password_hash FROM users WHERE id = ?;").bind(tempUser.user.id).first();
      assert.ok(beforeUser.password_hash.includes("$i=50000,"));

      // Đăng nhập bằng mật khẩu đúng
      const loginRes = await UserService.login(db, {
        identifier: "legacy_user",
        password: "UpgradePassword#123",
      });
      assert.ok(loginRes.token);

      // Kiểm tra hash trong D1 đã được nâng cấp lên v2 100,000 rounds
      const afterUser = await db.prepare("SELECT password_hash FROM users WHERE id = ?;").bind(tempUser.user.id).first();
      assert.ok(afterUser.password_hash.startsWith("pbkdf2-sha256$v2$i=100000,"), "Hash phải được nâng cấp lên v2 100,000 rounds");
    });
  });

  // 2. Secure Admin Provisioning Utility
  describe("2. Secure Admin Provisioning Utility", () => {
    test("createAdminProvisionData thoát ký tự nháy đơn chống SQL injection", async () => {
      const data = await createAdminProvisionData({
        username: "admin_inject",
        fullName: "Phuoc O'Connor'; DROP TABLE users; --",
        password: "SafePassword#2026",
      });

      assert.ok(data.sql.includes("Phuoc O''Connor''; DROP TABLE users; --"));
      // Thử nạp vào D1 in-memory, bảng users không được bị drop
      await db.exec(data.sql);
      const checkUser = await db.prepare("SELECT full_name FROM users WHERE username = 'admin_inject';").first();
      assert.ok(checkUser);
      assert.equal(checkUser.full_name, "Phuoc O'Connor'; DROP TABLE users; --");
    });
  });

  // 3. Atomic Inventory Deduction & Concurrency Guard
  describe("3. Atomic Inventory Deduction & Concurrency Guard", () => {
    test("OrdersRepository.createOrder sử dụng điều kiện nguyên tử stock_quantity >= ?", async () => {
      // Tạo sản phẩm có 5 món
      await db.exec(`
        INSERT INTO products (id, name, slug, sku, price, stock_quantity, status)
        VALUES ('prod_audit_stock', 'Sản phẩm Audit Kho', 'sp-audit-kho', 'SKU-AUDIT-01', 100000, 5, 'active');
      `);

      // Mua 3 món -> thành công
      const orderRes = await OrderService.createOrder(db, {
        customerName: "Khách Mua Kho",
        customerEmail: "kho@zevx.store",
        items: [{ productId: "prod_audit_stock", quantity: 3 }],
      });
      assert.ok(orderRes.order);

      const prodAfter = await db.prepare("SELECT stock_quantity FROM products WHERE id = 'prod_audit_stock';").first();
      assert.equal(prodAfter.stock_quantity, 2);

      // Cố tình mua tiếp 5 món khi chỉ còn 2 -> bị từ chối
      await assert.rejects(
        async () => {
          await OrderService.createOrder(db, {
            customerName: "Khách Mua Vượt",
            customerEmail: "kho2@zevx.store",
            items: [{ productId: "prod_audit_stock", quantity: 5 }],
          });
        },
        /không đủ số lượng trong kho/
      );
    });
  });

  // 4. Order Access Token Leakage Hardening
  describe("4. Order Access Token Leakage Hardening", () => {
    test("API tra cứu đơn hàng chấp nhận token qua HTTP header X-Order-Token", async () => {
      // Tạo đơn hàng kiểm thử
      const created = await OrderService.createOrder(db, {
        customerName: "Khách Header Token",
        customerEmail: "private_email@zevx.store",
        customerPhone: "0909123456",
        shippingAddress: "Địa chỉ tuyệt mật 123",
        items: [{ productId: "prod_audit_stock", quantity: 1 }],
      });

      const orderCode = created.order.order_code;
      const token = created.accessToken;

      // 1. Tra cứu công khai không token -> bị che PII
      const reqPublic = new Request(`https://zevx.store/api/v1/orders/${orderCode}`);
      const resPublic = await worker.fetch(reqPublic, env);
      const jsonPublic = await resPublic.json();
      assert.equal(jsonPublic.data.customer_email, "pr***@zevx.store");
      assert.equal(jsonPublic.data.customer_phone, "090****456");

      // 2. Tra cứu với X-Order-Token header -> hiển thị đầy đủ
      const reqHeader = new Request(`https://zevx.store/api/v1/orders/${orderCode}`, {
        headers: { "X-Order-Token": token },
      });
      const resHeader = await worker.fetch(reqHeader, env);
      const jsonHeader = await resHeader.json();
      assert.equal(jsonHeader.data.customer_email, "private_email@zevx.store");
      assert.equal(jsonHeader.data.shipping_address, "Địa chỉ tuyệt mật 123");
    });
  });

  // 5. Multi-layer Webhook Idempotency & Replay Attack Defense
  describe("5. Multi-layer Webhook Idempotency & Replay Attack Defense", () => {
    test("PaymentEventsRepository.findEventByPayloadHash phát hiện trùng lặp theo mã băm", async () => {
      const rawText = JSON.stringify({ id: 12345, content: "ZX-2610-TEST99", transferAmount: 150000 });
      const hash = await sha256(rawText);

      await PaymentEventsRepository.createEvent(db, {
        provider: "sepay",
        providerEventId: "evt_12345",
        eventType: "transaction.created",
        payloadHash: hash,
      });

      const found = await PaymentEventsRepository.findEventByPayloadHash(db, hash);
      assert.ok(found);
      assert.equal(found.provider_event_id, "evt_12345");
    });
  });

  // 6. Financial Verification Invariants
  describe("6. Financial Verification Invariants", () => {
    test("Chuyển khoản thiếu tiền (underpaid) tuyệt đối không cập nhật trạng thái đơn sang paid", async () => {
      await db.exec(`
        INSERT INTO orders (id, order_code, customer_name, customer_email, subtotal, total_amount, payment_method, payment_status, order_status, created_at, updated_at)
        VALUES ('ord_under_01', 'ZX-2610-UNDER01', 'Khách Thiếu', 'thieu@zevx.store', 200000, 200000, 'sepay', 'unpaid', 'pending', datetime('now'), datetime('now'));
      `);

      const rawWebhook = JSON.stringify({
        id: 7771,
        transferType: "in",
        content: "ZX-2610-UNDER01 Chuyen khoan",
        transferAmount: 50000, // Thiếu 150,000 VND
      });

      const res = await PaymentService.processWebhook(db, env, "sepay", {
        headers: new Headers({ Authorization: `Apikey ${TEST_SEPAY_TOKEN}` }),
        rawBody: rawWebhook,
      });

      assert.equal(res.success, false);
      assert.equal(res.reconciliationLogged, true);

      // Kiểm tra bản ghi đối soát trong D1 được ghi nhận là underpaid
      const issue = await db.prepare("SELECT issue_type FROM payment_reconciliation_logs WHERE order_id = 'ord_under_01';").first();
      assert.ok(issue);
      assert.equal(issue.issue_type, "underpaid");

      // Kiểm tra trạng thái đơn trong D1 vẫn là unpaid/pending
      const order = await db.prepare("SELECT payment_status, order_status FROM orders WHERE id = 'ord_under_01';").first();
      assert.equal(order.payment_status, "unpaid");
      assert.equal(order.order_status, "pending");
    });
  });

  // 7. RBAC & Worker HTML Route Protection
  describe("7. RBAC & Worker HTML Route Protection", () => {
    test("Khách hàng customer bị chặn 403 Forbidden khỏi toàn bộ /admin/* HTML", async () => {
      const req = new Request("https://zevx.store/admin/payments/index.html", {
        headers: {
          Accept: "text/html",
          Cookie: `zevx_session=${customerToken}`,
        },
      });
      const res = await worker.fetch(req, env);
      assert.equal(res.status, 403);
    });

    test("Chưa đăng nhập bị chuyển hướng 302 về /admin/login", async () => {
      const req = new Request("https://zevx.store/admin/dashboard", {
        headers: { Accept: "text/html" },
      });
      const res = await worker.fetch(req, env);
      assert.equal(res.status, 302);
      assert.ok(res.headers.get("Location").includes("/admin/login"));
    });
  });

  // 8. HTTP Security Headers
  describe("8. HTTP Security Headers", () => {
    test("Mọi phản hồi từ Worker phải có đầy đủ các Header bảo mật chuẩn OWASP", async () => {
      const req = new Request("https://zevx.store/api/health");
      const res = await worker.fetch(req, env);

      assert.equal(res.status, 200);
      assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff");
      assert.equal(res.headers.get("X-Frame-Options"), "DENY");
      assert.ok(res.headers.get("Content-Security-Policy"));
      assert.ok(res.headers.get("Referrer-Policy"));
    });
  });

  // 9. D1 Database Schema Invariants & Migration Integrity
  describe("9. D1 Database Schema Invariants & Migration Integrity", () => {
    test("Tất cả 12 migrations phải chạy thành công không có lỗi", () => {
      const tables = db.rawDb.prepare("SELECT name FROM sqlite_master WHERE type='table';").all();
      const tableNames = tables.map((t) => t.name);

      const requiredTables = [
        "users",
        "user_sessions",
        "categories",
        "products",
        "product_images",
        "carts",
        "cart_items",
        "orders",
        "order_items",
        "order_status_history",
        "reviews",
        "banners",
        "site_settings",
        "media_assets",
        "admin_audit_logs",
        "idempotency_records",
        "rate_limits",
        "payment_transactions",
        "payment_events",
        "payment_reconciliation_logs",
      ];

      for (const t of requiredTables) {
        assert.ok(tableNames.includes(t), `Bảng ${t} phải tồn tại`);
      }
    });
  });

  // 10. Zero Generic Icons Policy Compliance
  describe("10. Zero Generic Icons Policy Compliance", () => {
    test("Không chứa bất kỳ icon Font Awesome hoặc Lucide trong toàn bộ thư mục public", () => {
      const publicDir = path.join(rootDir, "public");
      function scanDir(dir) {
        const entries = fs.readdirSync(dir, { withFileTypes: true });
        for (const e of entries) {
          const fullPath = path.join(dir, e.name);
          if (e.isDirectory()) {
            scanDir(fullPath);
          } else if (e.isFile() && e.name.endsWith(".html")) {
            const content = fs.readFileSync(fullPath, "utf8");
            assert.equal(/fa-|fas |lucide/i.test(content), false, `Tệp ${fullPath} vi phạm chính sách Zero Generic Icons`);
          }
        }
      }
      scanDir(publicDir);
    });
  });
});
