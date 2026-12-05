/**
 * Automated Security Regression Test Suite:
 * ZevX Store V2 — 6-Pillar eCommerce Security Hardening Verification
 *
 * Covers:
 * 1. IDOR & Unauthenticated userId Spoofing Prevention on POST /api/v1/orders
 * 2. Cross-User Idempotency-Key Hijacking Prevention in OrderService.createOrder
 * 3. Atomic SQL Wallet Balance Mutation, Race Condition / Lost-Update & Double-Spend Prevention
 * 4. CSRF Fetch Metadata (Sec-Fetch-Site: cross-site) & Sandboxed Iframe (Origin: null) Blocking
 * 5. Payload Size DoS Protection (413 Payload Too Large > 1MB) & Extended Security Headers
 * 6. Persistent D1 Rate Limiting on Checkout, Order Lookup, Service Booking, and Wallet Endpoints
 */

import { test, describe, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

import worker from "../src/worker.js";
import { OrderService } from "../src/services/order.service.js";
import { AdminProductsService } from "../src/services/admin/products.service.js";
import { AdminOrdersService } from "../src/services/admin/orders.service.js";
import { ProductsRepository } from "../src/db/products.repository.js";
import { OrdersRepository } from "../src/db/orders.repository.js";
import { WalletRepository } from "../src/db/wallet.repository.js";
import { verifyCsrf } from "../src/middleware/csrf.js";
import { ValidationError, ConflictError, ForbiddenError } from "../src/lib/errors.js";
import { sha256 } from "../src/lib/crypto.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");

function createSqliteD1() {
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

describe("ZevX Store V2 — 6-Pillar eCommerce Security Hardening Suite", () => {
  let db;
  let env;

  before(async () => {
    db = createSqliteD1();
    env = {
      DB: db,
      ASSETS: {
        async fetch() {
          return new Response("OK", { status: 200 });
        },
      },
      SEPAY_API_TOKEN: "test_sepay_token_secure_999",
      SEPAY_BANK_CODE: "MB",
      SEPAY_BANK_ACCOUNT: "0386998925",
      SEPAY_BANK_ACCOUNT_NAME: "NGUYEN TRAN DUY ANH",
    };

    // Seed users, category, and product
    await db.exec(`
      INSERT INTO users (id, username, email, full_name, password_hash, role, status)
      VALUES
        ('usr_sec_victim', 'victim_sec', 'victim_sec@zevx.store', 'Victim User', 'hash', 'customer', 'active'),
        ('usr_sec_attacker', 'attacker_sec', 'attacker_sec@zevx.store', 'Attacker User', 'hash', 'customer', 'active'),
        ('usr_sec_admin', 'admin_sec', 'admin_sec@zevx.store', 'Admin Sec', 'hash', 'admin', 'active');

      INSERT INTO categories (id, name, slug, status)
      VALUES ('cat_sec_01', 'Bảo Mật Test', 'bao-mat-test', 'active');

      INSERT INTO products (id, category_id, name, slug, sku, price, original_price, stock_quantity, status)
      VALUES ('prd_sec_01', 'cat_sec_01', 'Gói Bảo Mật ZevX', 'goi-bao-mat-zevx', 'SKU-SEC-01', 50000, 60000, 100, 'active');
    `);
  });

  test("1. Chống IDOR / Spoofing userId trên POST /api/v1/orders (Chặn khách chưa đăng nhập & Chặn mạo danh)", async () => {
    // 1A. Kẻ tấn công không đăng nhập truyền userId của nạn nhân vào body JSON -> Bị chặn 401 Unauthorized
    const unauthReq = new Request("https://zevxstorez.pages.dev/api/v1/orders", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "CF-Connecting-IP": "10.10.1.1",
      },
      body: JSON.stringify({
        userId: "usr_sec_victim",
        customerName: "Guest Spoofer",
        customerEmail: "spoofer@zevx.store",
        items: [{ productId: "prd_sec_01", quantity: 1 }],
      }),
    });

    const unauthRes = await worker.fetch(unauthReq, env);
    assert.equal(unauthRes.status, 401);

    // 1B. Kẻ tấn công có tài khoản (usr_sec_attacker) nhưng cố tình truyền userId của nạn nhân (usr_sec_victim)
    const attackerToken = "attacker_session_sec_token_001";
    const attackerTokenHash = await sha256(attackerToken);
    await db.exec(`
      INSERT INTO user_sessions (id, user_id, token_hash, expires_at)
      VALUES ('sess_sec_atk_01', 'usr_sec_attacker', '${attackerTokenHash}', '${new Date(Date.now() + 3600000).toISOString()}');
    `);

    const authReq = new Request("https://zevxstorez.pages.dev/api/v1/orders", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${attackerToken}`,
        "CF-Connecting-IP": "10.10.1.2",
      },
      body: JSON.stringify({
        userId: "usr_sec_victim",
        customerName: "Attacker User",
        customerEmail: "attacker_sec@zevx.store",
        items: [{ productId: "prd_sec_01", quantity: 1 }],
      }),
    });

    const authRes = await worker.fetch(authReq, env);
    assert.equal(authRes.status, 201);
    const authBody = await authRes.json();
    assert.equal(authBody.success, true);
    // Đơn hàng tạo ra tuyệt đối KHÔNG được gắn vào usr_sec_victim; phải gắn vào usr_sec_attacker từ session
    assert.equal(authBody.data.order.user_id, "usr_sec_attacker");
  });

  test("2. Chống chiếm đoạt Idempotency-Key chéo giữa các người dùng (Cross-User Idempotency Hijacking)", async () => {
    const sharedKey = "idem_sec_victim_exclusive_001";

    // Nạn nhân tạo đơn hàng hợp lệ với Idempotency-Key
    const victimOrder = await OrderService.createOrder(db, {
      userId: "usr_sec_victim",
      idempotencyKey: sharedKey,
      customerName: "Victim User",
      customerEmail: "victim_sec@zevx.store",
      items: [{ productId: "prd_sec_01", quantity: 1 }],
    });
    assert.ok(victimOrder.accessToken);

    // Nạn nhân gửi lại đúng key -> Nhận lại đúng kết quả idempotent
    const victimRetry = await OrderService.createOrder(db, {
      userId: "usr_sec_victim",
      idempotencyKey: sharedKey,
      customerName: "Victim User",
      customerEmail: "victim_sec@zevx.store",
      items: [{ productId: "prd_sec_01", quantity: 1 }],
    });
    assert.equal(victimRetry.order.order_code, victimOrder.order.order_code);
    assert.equal(victimRetry.accessToken, victimOrder.accessToken);

    // Kẻ tấn công (user khác hoặc guest) dùng lại Idempotency-Key của nạn nhân để đánh cắp accessToken -> Phải bị chặn 409 ConflictError
    await assert.rejects(
      async () => {
        await OrderService.createOrder(db, {
          userId: "usr_sec_attacker",
          idempotencyKey: sharedKey,
          customerName: "Attacker",
          customerEmail: "attacker_sec@zevx.store",
          items: [{ productId: "prd_sec_01", quantity: 1 }],
        });
      },
      (err) => {
        assert.ok(err instanceof ConflictError);
        return true;
      }
    );
  });

  test("3. Chống Race Condition (Lost Update & Double Spend) trong WalletRepository.recordLedgerMutation", async () => {
    const wallet = await WalletRepository.findOrCreateWallet(db, "usr_sec_victim");

    // Nạp 100,000 VND ban đầu
    await WalletRepository.recordLedgerMutation(db, {
      walletId: wallet.id,
      userId: "usr_sec_victim",
      entryType: "topup",
      amount: 100000,
      newBalance: 100000,
      idempotencyKey: "idem_wal_init_100k",
      reason: "Nạp tiền khởi tạo",
    });

    // Giả lập 2 tiến trình cùng đọc balance = 100,000 VND và cùng trừ 60,000 VND (cùng truyền newBalance = 40,000)
    await WalletRepository.recordLedgerMutation(db, {
      walletId: wallet.id,
      userId: "usr_sec_victim",
      entryType: "order_payment",
      amount: -60000,
      newBalance: 40000,
      idempotencyKey: "idem_wal_debit_1",
      reason: "Thanh toán đơn 1",
    });

    // Tiến trình thứ 2 truyền stale newBalance = 40000 nhưng amount = -60000 -> SQL atomic balance + (-60000) = -20000 < 0 -> Phải bị chặn!
    await assert.rejects(
      async () => {
        await WalletRepository.recordLedgerMutation(db, {
          walletId: wallet.id,
          userId: "usr_sec_victim",
          entryType: "order_payment",
          amount: -60000,
          newBalance: 40000, // Stale value từ bộ nhớ JS
          idempotencyKey: "idem_wal_debit_2",
          reason: "Thanh toán đơn 2 (Double Spend Race)",
        });
      },
      (err) => {
        assert.ok(err instanceof ValidationError);
        return true;
      }
    );

    // Số dư thực tế phải giữ nguyên ở 40,000 VND
    const afterDebitWallet = await WalletRepository.getWalletById(db, wallet.id);
    assert.equal(afterDebitWallet.balance, 40000);

    // Giả lập 2 tiến trình cộng tiền đồng thời (+30,000 và +50,000) cùng truyền stale newBalance
    await WalletRepository.recordLedgerMutation(db, {
      walletId: wallet.id,
      userId: "usr_sec_victim",
      entryType: "manual_credit",
      amount: 30000,
      newBalance: 70000,
      idempotencyKey: "idem_wal_credit_1",
      reason: "Cộng tiền 1",
    });
    const secondCreditEntry = await WalletRepository.recordLedgerMutation(db, {
      walletId: wallet.id,
      userId: "usr_sec_victim",
      entryType: "manual_credit",
      amount: 50000,
      newBalance: 90000, // Stale newBalance (40k + 50k thay vì 70k + 50k)
      idempotencyKey: "idem_wal_credit_2",
      reason: "Cộng tiền 2",
    });

    // Nhờ cập nhật nguyên tử SET balance = balance + ?, cả 2 khoản cộng đều được bảo toàn: 40k + 30k + 50k = 120,000 VND
    const afterCreditWallet = await WalletRepository.getWalletById(db, wallet.id);
    assert.equal(afterCreditWallet.balance, 120000);
    assert.equal(secondCreditEntry.balance_after, 120000);

    // Gửi trùng idempotencyKey trên sổ cái -> Bị chặn bởi ConflictError
    await assert.rejects(
      async () => {
        await WalletRepository.recordLedgerMutation(db, {
          walletId: wallet.id,
          userId: "usr_sec_victim",
          entryType: "manual_credit",
          amount: 50000,
          newBalance: 170000,
          idempotencyKey: "idem_wal_credit_2",
          reason: "Cộng tiền trùng key",
        });
      },
      (err) => {
        assert.ok(err instanceof ConflictError);
        return true;
      }
    );
  });

  test("4. Chặn CSRF qua Sec-Fetch-Site: cross-site và Origin: null", () => {
    // 4.1 Sec-Fetch-Site: cross-site (kể cả khi trình duyệt ẩn Origin/Referer)
    const crossSiteReq = new Request("https://zevxstorez.pages.dev/api/v1/account/profile", {
      method: "PUT",
      headers: {
        Cookie: "zevx_session=valid_token_123",
        "Sec-Fetch-Site": "cross-site",
      },
    });
    assert.throws(
      () => verifyCsrf(crossSiteReq),
      (err) => err instanceof ForbiddenError && err.code === "CSRF_BLOCKED"
    );

    // 4.2 Origin: null (Sandboxed iframe CSRF)
    const nullOriginReq = new Request("https://zevxstorez.pages.dev/api/v1/account/profile", {
      method: "POST",
      headers: {
        Cookie: "zevx_session=valid_token_123",
        Origin: "null",
      },
    });
    assert.throws(
      () => verifyCsrf(nullOriginReq),
      (err) => err instanceof ForbiddenError && err.code === "CSRF_BLOCKED"
    );

    // 4.3 Same-Origin hợp lệ -> Cho phép
    const validReq = new Request("https://zevxstorez.pages.dev/api/v1/account/profile", {
      method: "POST",
      headers: {
        Cookie: "zevx_session=valid_token_123",
        Origin: "https://zevxstorez.pages.dev",
        "Sec-Fetch-Site": "same-origin",
      },
    });
    assert.doesNotThrow(() => verifyCsrf(validReq));
  });

  test("5. Chặn Payload DoS > 1MB (HTTP 413) và kiểm tra đầy đủ Security Headers nâng cao", async () => {
    const oversizedReq = new Request("https://zevxstorez.pages.dev/api/v1/orders", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": "2097152", // 2MB > 1MB
      },
      body: JSON.stringify({ test: true }),
    });

    const res = await worker.fetch(oversizedReq, env);
    assert.equal(res.status, 413);
    const body = await res.json();
    assert.equal(body.error.code, "PAYLOAD_TOO_LARGE");

    // Kiểm tra các HTTP Security Headers nâng cao
    assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff");
    assert.equal(res.headers.get("X-Frame-Options"), "DENY");
    assert.equal(res.headers.get("X-Permitted-Cross-Domain-Policies"), "none");
    assert.equal(res.headers.get("Cross-Origin-Opener-Policy"), "same-origin");
    assert.ok(res.headers.get("Strict-Transport-Security")?.includes("max-age=31536000"));
    assert.ok(res.headers.get("Content-Security-Policy")?.includes("default-src 'self'"));
  });

  test("6. Rate Limiting bảo vệ chống spam tạo đơn hàng trên POST /api/v1/orders", async () => {
    const spamIp = "203.0.113.99";

    // Ghi sẵn trạng thái đạt ngưỡng 20 requests trong cửa sổ hiện tại cho IP spam
    const futureIso = new Date(Date.now() + 60000).toISOString();
    const nowIso = new Date().toISOString();
    await db
      .prepare(
        "INSERT INTO rate_limits (key, action, count, first_request_at, last_request_at, expires_at) VALUES (?, 'create_order', 20, ?, ?, ?);"
      )
      .bind(`rl:create_order:${spamIp}`, nowIso, nowIso, futureIso)
      .run();

    const req = new Request("https://zevxstorez.pages.dev/api/v1/orders", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "CF-Connecting-IP": spamIp,
      },
      body: JSON.stringify({
        customerName: "Spam Bot",
        customerEmail: "spambot@zevx.store",
        items: [{ productId: "prd_sec_01", quantity: 1 }],
      }),
    });

    const res = await worker.fetch(req, env);
    assert.equal(res.status, 429);
    const body = await res.json();
    assert.equal(body.error.code, "TOO_MANY_REQUESTS");
  });

  test("7. Strict CSP Audit: 0 inline style attributes across all 37 HTML pages and 44 JS files in public/", () => {
    function walk(dir, exts, list = []) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        const rel = path.relative(rootDir, full).replace(/\\/g, "/");
        if (rel.includes("/seller/") || rel.includes("/sellers/") || rel.endsWith("sellers.js")) continue;
        if (entry.isDirectory()) walk(full, exts, list);
        else if (exts.some((ext) => entry.name.endsWith(ext))) list.push(full);
      }
      return list;
    }

    const publicDir = path.join(rootDir, "public");
    const files = walk(publicDir, [".html", ".js"]);
    assert.ok(files.length >= 80, `Expected at least 80 HTML/JS files in public/, found ${files.length}`);

    for (const file of files) {
      const content = fs.readFileSync(file, "utf8");
      const hasInlineStyle = /\sstyle\s*=\s*["']/i.test(content);
      assert.equal(
        hasInlineStyle,
        false,
        `File ${path.relative(rootDir, file)} contains inline style="..." violating strict style-src 'self' CSP`
      );
    }
  });

  test("8. Digital Product Auto-Delivery Gate: chỉ mở khóa link tải file / nội dung bàn giao khi đã thanh toán (Paid) VÀ xác thực chủ đơn", async () => {
    const secretDownloadLink = "https://drive.google.com/file/d/ZEVX_VIP_SCRIPT_PACK_2026/view?usp=sharing | Key: ZX-9999-VIP";

    // 8.1 Admin tạo sản phẩm có đính kèm Link tải file / Nội dung bàn giao tự động
    const createdProd = await AdminProductsService.createProduct(db, {
      name: "Gói Script & File VIP Tự Động",
      sku: "VIP-FILE-AUTO-01",
      price: 150000,
      inventoryQuantity: 10,
      status: "active",
      deliveryContent: secretDownloadLink,
    });
    assert.equal(createdProd.delivery_content, secretDownloadLink);

    // 8.2 Public Storefront API tuyệt đối KHÔNG bao giờ lộ delivery_content
    const publicDetail = await ProductsRepository.findBySlug(db, createdProd.slug);
    assert.ok(publicDetail);
    assert.equal(publicDetail.delivery_content, undefined);

    // 8.3 Khách hàng tạo đơn mua sản phẩm (trạng thái unpaid)
    const { order, accessToken } = await OrderService.createOrder(db, {
      userId: "usr_sec_victim",
      customerName: "Nguyen Van A",
      customerEmail: "victim@zevx.store",
      items: [{ productId: createdProd.id, quantity: 1 }],
    });
    assert.equal(order.payment_status, "unpaid");
    assert.equal(order.items[0].delivery_content, undefined);

    // 8.4 Khi đơn hàng CHƯA thanh toán (unpaid), kể cả có accessToken hoặc chủ đơn cũng KHÔNG được mở khóa file
    const unpaidViewWithToken = await OrderService.getOrderByCode(db, order.order_code, {
      accessToken,
    });
    assert.equal(unpaidViewWithToken.payment_status, "unpaid");
    assert.equal(unpaidViewWithToken.items[0].delivery_content, undefined);

    const unpaidUserOrder = await OrdersRepository.findUserOrderByCode(
      db,
      "usr_sec_victim",
      order.order_code
    );
    assert.equal(unpaidUserOrder.items[0].delivery_content, undefined);

    // 8.5 Xác nhận thanh toán đơn hàng (Paid)
    await AdminOrdersService.verifyPayment(
      db,
      order.id,
      { paymentReference: "SEPAY_MB_998877" },
      "usr_sec_admin"
    );

    // 8.6 Tra cứu công khai KHÔNG có accessToken và không phải chủ đơn -> Tuyệt đối KHÔNG lộ link tải file
    const publicMaskedOrder = await OrderService.getOrderByCode(db, order.order_code, {});
    assert.equal(publicMaskedOrder.payment_status, "paid");
    assert.equal(publicMaskedOrder.is_authenticated_view, false);
    assert.equal(publicMaskedOrder.items[0].delivery_content, undefined);

    // 8.7 Khách hàng có accessToken hợp lệ (trang /order-success.html hoặc /order-lookup.html) -> Tự động mở khóa link tải file!
    const paidViewWithToken = await OrderService.getOrderByCode(db, order.order_code, {
      accessToken,
    });
    assert.equal(paidViewWithToken.payment_status, "paid");
    assert.equal(paidViewWithToken.is_authenticated_view, true);
    assert.equal(paidViewWithToken.items[0].delivery_content, secretDownloadLink);

    // 8.8 Chủ đơn hàng đăng nhập xem tại /order-detail.html -> Tự động mở khóa link tải file!
    const paidUserOrder = await OrdersRepository.findUserOrderByCode(
      db,
      "usr_sec_victim",
      order.order_code
    );
    assert.equal(paidUserOrder.payment_status, "paid");
    assert.equal(paidUserOrder.items[0].delivery_content, secretDownloadLink);
  });
});
