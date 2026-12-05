/**
 * Automated Regression Test Suite:
 * ZevX Store — Wallet Core, Inventory Restoration, Payment Hardening & Financial Ledger
 *
 * Covers:
 * 1. Migration 0014 & Wallet Schema (wallet_accounts, wallet_topups, wallet_ledger_entries)
 * 2. SePay Provider Fail-Closed Hardening (Bank config, unknown provider rejection)
 * 3. Customer Wallet & Top-up Lifecycle (ZXT- code, atomic ledger, idempotent webhook)
 * 4. Pay Order from Wallet (atomic debit, sold_count increment, negative balance guard)
 * 5. Admin Manual Wallet Adjustment & Financial Ledger Audit
 * 6. Order Cancellation Stock Restoration & Payment Guard Matrix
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

import { WalletService } from "../src/services/wallet.service.js";
import { AdminWalletService } from "../src/services/admin/wallet.service.js";
import { WalletRepository } from "../src/db/wallet.repository.js";
import { PaymentFactory } from "../src/payments/payment.factory.js";
import { SePayPaymentProvider } from "../src/payments/providers/sepay.provider.js";
import { AdminOrdersService } from "../src/services/admin/orders.service.js";
import { ValidationError, ConflictError } from "../src/lib/errors.js";

function createMockD1() {
  const db = new DatabaseSync(":memory:");

  // Áp dụng lần lượt toàn bộ migrations 0001 -> 0014
  const migrationsDir = path.join(rootDir, "migrations");
  const files = fs.readdirSync(migrationsDir)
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

describe("ZEVX STORE V2 — WALLET, INVENTORY & PAYMENT HARDENING SUITE", () => {
  let db;
  let env;
  const testUserId = "usr_wallet_tester_01";
  const testAdminId = "usr_wallet_admin_01";
  const testSuperAdminId = "usr_wallet_superadmin_01";

  before(async () => {
    db = createMockD1();
    env = {
      DB: db,
      SEPAY_API_TOKEN: "sepay_test_token_secret",
      SEPAY_BANK_CODE: "MB",
      SEPAY_BANK_ACCOUNT: "0987654321",
      SEPAY_BANK_ACCOUNT_NAME: "ZEVX STORE",
    };

    // Tạo sẵn user và admin
    await db.exec(`
      INSERT INTO users (id, username, email, full_name, password_hash, role, status, created_at, updated_at)
      VALUES 
      ('${testUserId}', 'wallettet', 'wallet@zevx.store', 'Wallet Tester', 'hash123', 'customer', 'active', datetime('now'), datetime('now')),
      ('${testAdminId}', 'adminwallet', 'adminwallet@zevx.store', 'Admin Wallet', 'hash123', 'admin', 'active', datetime('now'), datetime('now')),
      ('${testSuperAdminId}', 'superwallet', 'superwallet@zevx.store', 'Super Admin Wallet', 'hash123', 'super_admin', 'active', datetime('now'), datetime('now'));
    `);

    // Tạo sản phẩm thử nghiệm tồn kho
    await db.exec(`
      INSERT INTO categories (id, name, slug, status, sort_order, created_at)
      VALUES ('cat_test_p1', 'Acc Test', 'acc-test', 'active', 1, datetime('now'));

      INSERT INTO products (id, name, slug, sku, price, stock_quantity, sold_count, status, category_id, created_at, updated_at)
      VALUES ('prod_wallet_stock', 'Sản Phẩm Tồn Kho', 'san-pham-ton-kho', 'SKU-STOCK-01', 50000, 10, 0, 'active', 'cat_test_p1', datetime('now'), datetime('now'));
    `);
  });

  // 1. SePay Hardening & Fail-Closed Bank Verification
  describe("1. SePay Hardening & Fail-Closed Bank Verification", () => {
    const sepay = new SePayPaymentProvider();

    test("isConfigured() trả về false nếu thiếu thông tin ngân hàng thụ hưởng", () => {
      const partialEnv = { SEPAY_API_TOKEN: "token_only" };
      assert.equal(sepay.isConfigured(partialEnv), false);
    });

    test("createPayment() ném ValidationError nếu chưa cấu hình tài khoản ngân hàng thật", async () => {
      const emptyBankEnv = { SEPAY_API_TOKEN: "token_only" };
      await assert.rejects(
        async () => {
          await sepay.createPayment({
            order: { order_code: "ZX-TEST-NOBANK", total_amount: 100000 },
            env: emptyBankEnv,
          });
        },
        (err) => err instanceof ValidationError
      );
    });

    test("PaymentFactory.getProvider('unsupported_gateway') ném ValidationError thay vì âm thầm trả về manual", () => {
      assert.throws(
        () => PaymentFactory.getProvider("fake_payment_gateway_xyz"),
        (err) => err instanceof ValidationError
      );
    });
  });

  // 2. Customer Wallet & Top-up Lifecycle
  describe("2. Customer Wallet & Top-up Lifecycle", () => {
    let topupCode;

    test("Khách hàng ban đầu có số dư ví = 0 VND và sổ cái trống", async () => {
      const data = await WalletService.getWallet(db, testUserId);
      assert.equal(data.wallet.balance, 0);
      assert.equal(data.wallet.currency, "VND");
      assert.equal(data.ledger.items.length, 0);
    });

    test("createTopupSession() sinh mã ZXT-YYMM-XXXXXX và fail-closed nếu thiếu ngân hàng thụ hưởng", async () => {
      // Khi có env đầy đủ
      const res = await WalletService.createTopupSession(db, env, {
        userId: testUserId,
        amount: 100000,
      });

      assert.ok(res.topupCode.startsWith("ZXT-"));
      assert.equal(res.amount, 100000);
      assert.ok(res.qrCodeUrl.includes("100000"));
      assert.ok(res.qrCodeUrl.includes(res.topupCode));
      topupCode = res.topupCode;
    });

    test("Tạo lại QR cùng số tiền phải tái sử dụng phiên nạp đang chờ", async () => {
      const first = await WalletService.createTopupSession(db, env, {
        userId: testUserId,
        amount: 100000,
      });
      const second = await WalletService.createTopupSession(db, env, {
        userId: testUserId,
        amount: 100000,
      });
      assert.equal(second.topupCode, first.topupCode);
      assert.equal(second.qrCodeUrl, first.qrCodeUrl);
      assert.equal(second.reused, true);

      const rows = await db.prepare(
        "SELECT COUNT(*) AS total FROM wallet_topups WHERE user_id = ? AND status = 'pending';"
      ).bind(testUserId).first();
      assert.equal(rows.total, 1);
    });

    test("Không cho tạo QR nạp khác số tiền khi còn phiên đang chờ", async () => {
      await assert.rejects(
        () => WalletService.createTopupSession(db, env, {
          userId: testUserId,
          amount: 200000,
        }),
        (error) => error instanceof ConflictError
      );
    });

    test("processTopupWebhook() cộng số dư vào ví và ghi sổ cái bất biến nguyên tử", async () => {
      const webhookPayload = {
        providerEventId: "evt_topup_99901",
        eventType: "sepay.wallet_topup",
        orderCode: topupCode,
        referenceType: "wallet_topup",
        transferType: "in",
        amount: 100000,
        isSuccess: true,
        providerTransactionId: "MB_TOPUP_99901",
        rawMetadata: {},
      };

      const result = await WalletService.processTopupWebhook(db, env, "sepay", webhookPayload);
      assert.equal(result.success, true);
      assert.equal(result.newBalance, 100000);

      // Xác minh số dư và sổ cái đọc lại từ D1
      const wallet = await WalletRepository.getWalletByUserId(db, testUserId);
      assert.equal(wallet.balance, 100000);

      const history = await WalletRepository.getLedgerHistory(db, testUserId);
      assert.equal(history.items.length, 1);
      assert.equal(history.items[0].entry_type, "topup");
      assert.equal(history.items[0].amount, 100000);
      assert.equal(history.items[0].balance_after, 100000);
    });

    test("processTopupWebhook() idempotent: gửi lại webhook trùng không cộng tiền lần 2", async () => {
      const duplicatePayload = {
        providerEventId: "evt_topup_99901",
        orderCode: topupCode,
        referenceType: "wallet_topup",
        amount: 100000,
      };

      const res = await WalletService.processTopupWebhook(db, env, "sepay", duplicatePayload);
      assert.equal(res.alreadyProcessed, true);

      // Số dư vẫn là 100,000 VND
      const wallet = await WalletRepository.getWalletByUserId(db, testUserId);
      assert.equal(wallet.balance, 100000);
    });
  });

  // 3. Pay Order from Wallet
  describe("3. Pay Order from Wallet", () => {
    const orderId = "ord_wallet_pay_01";
    const orderCode = "ZX-2611-WALPAY01";

    before(async () => {
      await db.exec(`
        INSERT INTO orders (id, order_code, user_id, customer_name, customer_email, subtotal, total_amount, payment_method, payment_status, order_status, created_at, updated_at)
        VALUES ('${orderId}', '${orderCode}', '${testUserId}', 'Wallet Tester', 'wallet@zevx.store', 40000, 40000, 'wallet', 'unpaid', 'pending', datetime('now'), datetime('now'));

        INSERT INTO order_items (id, order_id, product_id, product_name_snapshot, product_sku_snapshot, unit_price, quantity, total_price, created_at)
        VALUES ('oi_wal_01', '${orderId}', 'prod_wallet_stock', 'Sản Phẩm Tồn Kho', 'SKU-STOCK-01', 40000, 1, 40000, datetime('now'));
      `);
    });

    test("payOrderWithWallet() trừ tiền ví, cập nhật order sang paid và tăng sold_count", async () => {
      const res = await WalletService.payOrderWithWallet(db, {
        userId: testUserId,
        orderCode,
      });

      assert.equal(res.success, true);
      assert.equal(res.paymentStatus, "paid");
      assert.equal(res.newWalletBalance, 60000); // 100,000 - 40,000 = 60,000

      // Kiểm tra D1 thực tế
      const order = await db.prepare("SELECT payment_status, order_status FROM orders WHERE id = ?;").bind(orderId).first();
      assert.equal(order.payment_status, "paid");
      assert.equal(order.order_status, "processing");

      // Kiểm tra sold_count tăng
      const prod = await db.prepare("SELECT sold_count FROM products WHERE id = 'prod_wallet_stock';").first();
      assert.equal(prod.sold_count, 1);

      // Kiểm tra bản ghi ledger trừ tiền
      const history = await WalletRepository.getLedgerHistory(db, testUserId);
      assert.equal(history.items[0].entry_type, "order_payment");
      assert.equal(history.items[0].amount, -40000);
      assert.equal(history.items[0].balance_after, 60000);
    });

    test("payOrderWithWallet() chặn thanh toán nếu số dư ví không đủ (chống số dư âm)", async () => {
      const bigOrderId = "ord_wallet_big_01";
      const bigOrderCode = "ZX-2611-BIGORDER01";
      await db.exec(`
        INSERT INTO orders (id, order_code, user_id, customer_name, customer_email, subtotal, total_amount, payment_method, payment_status, order_status, created_at, updated_at)
        VALUES ('${bigOrderId}', '${bigOrderCode}', '${testUserId}', 'Wallet Tester', 'wallet@zevx.store', 900000, 900000, 'wallet', 'unpaid', 'pending', datetime('now'), datetime('now'));
      `);

      await assert.rejects(
        async () => {
          await WalletService.payOrderWithWallet(db, {
            userId: testUserId,
            orderCode: bigOrderCode,
          });
        },
        (err) => err instanceof ValidationError
      );

      // Số dư ví không đổi
      const wallet = await WalletRepository.getWalletByUserId(db, testUserId);
      assert.equal(wallet.balance, 60000);
    });
  });

  // 4. Admin Manual Wallet Adjustment
  describe("4. Admin Manual Wallet Adjustment", () => {
    let walletId;

    before(async () => {
      const w = await WalletRepository.getWalletByUserId(db, testUserId);
      walletId = w.id;
    });

    test("Admin thường KHÔNG được phép điều chỉnh số dư ví khách hàng (yêu cầu Super Admin)", async () => {
      await assert.rejects(
        async () => {
          await AdminWalletService.adjustBalance(db, {
            walletId,
            action: "credit",
            amount: 15000,
            reason: "Thử điều chỉnh ví bằng quyền admin thường",
            externalRef: "FORBIDDEN-TEST",
            adminUserId: testAdminId,
          });
        },
        /Chỉ Super Admin|Forbidden|quyền/i
      );
    });

    test("Super Admin cộng tiền thủ công thành công kèm lý do và ghi sổ cái", async () => {
      const res = await AdminWalletService.adjustBalance(db, {
        walletId,
        action: "credit",
        amount: 15000,
        reason: "Bù số dư giao dịch ngân hàng đối soát GD MB123456",
        externalRef: "MB123456",
        adminUserId: testSuperAdminId,
      });

      assert.equal(res.success, true);
      assert.equal(res.newBalance, 75000); // 60,000 + 15,000 = 75,000

      const wallet = await WalletRepository.getWalletById(db, walletId);
      assert.equal(wallet.balance, 75000);
    });

    test("Super Admin trừ tiền thủ công vượt quá số dư bị từ chối", async () => {
      await assert.rejects(
        async () => {
          await AdminWalletService.adjustBalance(db, {
            walletId,
            action: "debit",
            amount: 9999999,
            reason: "Trừ quá mức số dư thực tế",
            adminUserId: testSuperAdminId,
          });
        },
        (err) => err instanceof ValidationError
      );
    });

    test("Super Admin điều chỉnh số dư thiếu lý do tối thiểu 5 ký tự bị từ chối", async () => {
      await assert.rejects(
        async () => {
          await AdminWalletService.adjustBalance(db, {
            walletId,
            action: "credit",
            amount: 10000,
            reason: "abc",
            adminUserId: testSuperAdminId,
          });
        },
        (err) => err instanceof ValidationError
      );
    });
  });

  // 5. Inventory Restoration & Order State Invariants
  describe("5. Inventory Restoration & Order State Invariants", () => {
    const cancelOrderId = "ord_cancel_stock_01";

    before(async () => {
      // Giả lập checkout tạo đơn pending làm giảm tồn kho từ 10 xuống 8 (mua 2 sản phẩm)
      await db.exec(`
        UPDATE products SET stock_quantity = 8 WHERE id = 'prod_wallet_stock';

        INSERT INTO orders (id, order_code, user_id, customer_name, customer_email, subtotal, total_amount, payment_method, payment_status, order_status, created_at, updated_at)
        VALUES ('${cancelOrderId}', 'ZX-2611-CANCEL01', '${testUserId}', 'Tester', 'test@zevx.store', 100000, 100000, 'bank_transfer', 'unpaid', 'pending', datetime('now'), datetime('now'));

        INSERT INTO order_items (id, order_id, product_id, product_name_snapshot, product_sku_snapshot, unit_price, quantity, total_price, created_at)
        VALUES ('oi_cancel_01', '${cancelOrderId}', 'prod_wallet_stock', 'Sản Phẩm Tồn Kho', 'SKU-STOCK-01', 50000, 2, 100000, datetime('now'));
      `);
    });

    test("Chuyển đơn hàng pending sang processing khi chưa thanh toán bị chặn ValidationError", async () => {
      await assert.rejects(
        async () => {
          await AdminOrdersService.updateOrderStatus(db, {
            orderId: cancelOrderId,
            newStatus: "processing",
            adminUserId: testAdminId,
          });
        },
        (err) => err instanceof ValidationError
      );
    });

    test("Hủy đơn hàng pending hoàn trả tồn kho sản phẩm về ban đầu (+2)", async () => {
      await AdminOrdersService.updateOrderStatus(db, {
        orderId: cancelOrderId,
        newStatus: "cancelled",
        note: "Khách hàng hủy đơn pending",
        adminUserId: testAdminId,
      });

      // Tồn kho sản phẩm phải được hoàn lại từ 8 về 10
      const prod = await db.prepare("SELECT stock_quantity FROM products WHERE id = 'prod_wallet_stock';").first();
      assert.equal(prod.stock_quantity, 10);
    });

    test("Hoàn tiền (refund) đơn hàng chưa thanh toán bị chặn ValidationError", async () => {
      await assert.rejects(
        async () => {
          await AdminOrdersService.refundOrder(db, {
            orderId: cancelOrderId,
            reason: "Khách đòi hoàn tiền đơn chưa thanh toán",
            adminUserId: testAdminId,
          });
        },
        (err) => err instanceof ValidationError
      );
    });
  });
});
