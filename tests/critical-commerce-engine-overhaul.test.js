/**
 * ZevX Store — Comprehensive Test Suite for Critical Commerce Engine Overhaul:
 * - Part A: Blind Box & Reward Pool Architecture (Web Crypto, Weighted Random, CAS Deduct, Idempotency, Immutability)
 * - Part B: Unlimited Inventory Engine (is_unlimited = 1/0, CAS guard, active validation)
 * - Part C: Payment Lifecycle & Strict Delivery Lock (Unpaid orders hide deliveries, Unlock on payment, Session reuse)
 * - Part D: Anti-Exploit & Security Hardening (Server-side price recalculation, Status spoofing prevention, IDOR, RBAC)
 * - Part E: Regression & Data Integrity (Existing models, legacy orders, multi-item checkouts)
 *
 * File: tests/critical-commerce-engine-overhaul.test.js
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
import { RewardPoolRepository } from "../src/db/reward-pool.repository.js";
import { BlindBoxEngineService, getSecureRandomInt } from "../src/services/blindbox-engine.service.js";
import { AdminRewardPoolsService } from "../src/services/admin/reward-pools.service.js";
import { ProductsRepository } from "../src/db/products.repository.js";
import { AdminProductsService } from "../src/services/admin/products.service.js";
import { ProductService } from "../src/services/product.service.js";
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
} from "../src/lib/errors.js";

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

describe("Critical Commerce Engine Overhaul Test Suite", () => {
  let db;
  let mockEnv;
  let superAdmin;
  let regularAdmin;
  let testCustomer;
  let testCustomer2;

  before(async () => {
    db = createMockD1();
    mockEnv = {
      DB: db,
      PUBLIC_ORIGIN: "https://zevx.store",
      KEY_ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      SEPAY_API_TOKEN: "mock_sepay_token_test",
      SEPAY_BANK_CODE: "MB",
      SEPAY_BANK_ACCOUNT: "0386998925",
      SEPAY_BANK_ACCOUNT_NAME: "NGUYEN TRAN DUY ANH",
    };

    // Seed test users
    const now = new Date().toISOString();
    superAdmin = {
      id: "usr_super_admin_test",
      username: "superadmin_test",
      full_name: "Super Admin Test",
      email: "superadmin@zevx.store",
      role: "super_admin",
      status: "active",
    };
    regularAdmin = {
      id: "usr_admin_test",
      username: "admin_test",
      full_name: "Admin Test",
      email: "admin@zevx.store",
      role: "admin",
      status: "active",
    };
    testCustomer = {
      id: "usr_cust_test_1",
      username: "cust1",
      full_name: "Customer 1 Test",
      email: "cust1@gmail.com",
      role: "customer",
      status: "active",
    };
    testCustomer2 = {
      id: "usr_cust_test_2",
      username: "cust2",
      full_name: "Customer 2 Test",
      email: "cust2@gmail.com",
      role: "customer",
      status: "active",
    };

    for (const u of [superAdmin, regularAdmin, testCustomer, testCustomer2]) {
      db.rawDb.prepare(`
        INSERT INTO users (id, username, full_name, email, password_hash, role, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'hash', ?, ?, ?, ?);
      `).run(u.id, u.username, u.full_name, u.email, u.role, u.status, now, now);

      // Create wallet for customer
      db.rawDb.prepare(`
        INSERT INTO wallet_accounts (id, user_id, balance, currency, status, created_at, updated_at)
        VALUES (?, ?, 1000000, 'VND', 'active', ?, ?);
      `).run(`wal_${u.id}`, u.id, now, now);
    }
  });

  // =========================================================================
  // PART A: BLIND BOX & REWARD POOL ENGINE
  // =========================================================================
  describe("PART A: Blind Box & Reward Pool Architecture", () => {
    let pool;
    let blindBoxProd;

    test("A1. Secure Random Integer: getSecureRandomInt distributes within [0, max-1] with zero bias", () => {
      assert.equal(getSecureRandomInt(1), 0);
      assert.throws(() => getSecureRandomInt(0), /hợp lệ/);
      assert.throws(() => getSecureRandomInt(-5), /hợp lệ/);

      const counts = [0, 0, 0, 0];
      for (let i = 0; i < 2000; i++) {
        const val = getSecureRandomInt(4);
        assert.ok(val >= 0 && val < 4);
        counts[val]++;
      }
      for (let i = 0; i < 4; i++) {
        assert.ok(counts[i] > 350, `Distribution bucket ${i} got ${counts[i]}`);
      }
    });

    test("A2. Reward Pool Creation and Item Setup with Weighted Proportions", async () => {
      pool = await AdminRewardPoolsService.createPool(db, {
        name: "Pool Túi Mù Huyền Thoại",
        description: "Chứa kiếm thần, rank VIP và gift code",
        status: "active",
      }, superAdmin.id);

      assert.ok(pool.id.startsWith("rpool_"));
      assert.equal(pool.name, "Pool Túi Mù Huyền Thoại");

      // Item A: Finite stock (stock = 5, weight = 50)
      const itemA = await AdminRewardPoolsService.createPoolItem(db, pool.id, {
        title: "Vật phẩm Phổ biến A (Code 10k)",
        rewardType: "text",
        weight: 50,
        stockQuantity: 5,
        isUnlimited: false,
        content: "CODE-10K-COMMON",
      }, superAdmin.id);

      // Item B: Unlimited stock (weight = 30)
      const itemB = await AdminRewardPoolsService.createPoolItem(db, pool.id, {
        title: "Hình nền Độc quyền B (Vô hạn)",
        rewardType: "url",
        weight: 30,
        isUnlimited: true,
        content: "https://r2.zevx.store/wallpapers/exclusive-dragon.png",
      }, superAdmin.id);

      // Item C: Finite stock (stock = 1, weight = 15)
      const itemC = await AdminRewardPoolsService.createPoolItem(db, pool.id, {
        title: "Rank VIP 1 Tháng (Hiếm C)",
        rewardType: "text",
        weight: 15,
        stockQuantity: 1,
        isUnlimited: false,
        content: "VIP-1M-SECRET-TOKEN",
      }, superAdmin.id);

      // Item D: Finite stock (stock = 1, weight = 5)
      const itemD = await AdminRewardPoolsService.createPoolItem(db, pool.id, {
        title: "Kiếm Cổ Đại Tối Thượng (Siêu Hiếm D)",
        rewardType: "text",
        weight: 5,
        stockQuantity: 1,
        isUnlimited: false,
        content: "LEGENDARY-SWORD-SERIAL-001",
      }, superAdmin.id);

      const detail = await AdminRewardPoolsService.getPoolDetail(db, pool.id);
      assert.equal(detail.total_items, 4);
      assert.equal(detail.total_weight, 100);
      assert.equal(detail.available_items, 4);
    });

    test("A3. Create Blind Box Product linked to Reward Pool (product_type = 'blind_box')", async () => {
      blindBoxProd = await AdminProductsService.createProduct(db, {
        name: "Túi Mù Huyền Thoại ZevX",
        price: 50000,
        product_type: "blind_box",
        reward_pool_id: pool.id,
        is_unlimited: 1, // Sản phẩm túi mù vĩnh viễn, không giới hạn số lượng bán
        status: "active",
      }, superAdmin.id);

      assert.equal(blindBoxProd.product_type, "blind_box");
      assert.equal(blindBoxProd.reward_pool_id, pool.id);
      assert.equal(Boolean(blindBoxProd.is_unlimited), true);
    });

    test("A4. Order Creation: Zero rewards are rolled or reserved at creation (payment_status = 'unpaid')", async () => {
      const checkoutRes = await OrderService.createOrder(db, {
        userId: testCustomer.id,
        customerName: "Khách Hàng Thử Nghiệm",
        customerEmail: "cust1@gmail.com",
        items: [{ productId: blindBoxProd.id, quantity: 1 }],
      });

      const order = checkoutRes.order;
      assert.equal(order.payment_status, "unpaid");
      assert.equal(order.order_status, "pending");

      // Check DB: order_blindbox_rewards MUST be empty for this order!
      const unboxRecords = await RewardPoolRepository.getUnboxedRewardsByOrderId(db, order.id);
      assert.equal(unboxRecords.length, 0, "No blind box reward should be unboxed for unpaid order!");

      // Verification via OrderService lookup: no delivery content or unboxed reward exposed
      const detail = await OrderService.getOrderByCode(db, order.order_code, {
        currentUser: testCustomer,
      });
      assert.equal(detail.items[0].delivery_content, undefined);
      assert.equal(detail.items[0].unboxed_reward, undefined);
    });

    test("A5. Payment Confirmation: Exactly ONE reward is randomly unboxed and recorded into D1", async () => {
      // Create new fresh order
      const { order, accessToken } = await OrderService.createOrder(db, {
        userId: testCustomer.id,
        customerName: "Khách Hàng Thử Nghiệm",
        customerEmail: "cust1@gmail.com",
        items: [{ productId: blindBoxProd.id, quantity: 1 }],
      });

      // Pay order via admin verification
      const verifyRes = await AdminOrdersService.verifyPayment(db, {
        id: order.id,
        paymentReference: `BANK_TX_${generateId("tx_")}`,
        paymentMethod: "sepay",
        note: "Đã nhận tiền chuyển khoản SePay",
        adminUserId: superAdmin.id,
      });

      assert.equal(verifyRes.payment_status, "paid");

      // Verify unboxed reward record in D1
      const unboxRecords = await RewardPoolRepository.getUnboxedRewardsByOrderId(db, order.id);
      assert.equal(unboxRecords.length, 1);
      const ub = unboxRecords[0];
      assert.equal(ub.order_id, order.id);
      assert.equal(ub.product_id, blindBoxProd.id);
      assert.ok(ub.reward_title_snapshot.length > 0);
      assert.ok(ub.weight_snapshot > 0);

      // Verify customer detail view now reveals the unboxed reward
      const custView = await OrderService.getOrderByCode(db, order.order_code, {
        currentUser: testCustomer,
      });
      assert.ok(custView.items[0].unboxed_reward);
      assert.equal(custView.items[0].unboxed_reward.title, ub.reward_title_snapshot);
    });

    test("A6. Idempotency Guard: Re-confirming payment or re-calling unbox returns identical reward without re-rolling", async () => {
      const { order } = await OrderService.createOrder(db, {
        userId: testCustomer.id,
        customerName: "Khách Hàng Thử Nghiệm",
        customerEmail: "cust1@gmail.com",
        items: [{ productId: blindBoxProd.id, quantity: 1 }],
      });

      // Confirm payment
      await AdminOrdersService.verifyPayment(db, {
        id: order.id,
        paymentReference: `BANK_TX_${generateId("tx_")}`,
        adminUserId: superAdmin.id,
      });

      const firstUnbox = await RewardPoolRepository.getUnboxedRewardsByOrderId(db, order.id);
      assert.equal(firstUnbox.length, 1);
      const firstReward = firstUnbox[0];

      // Second trigger of fulfillOrderBlindBoxes (simulating duplicate webhook or refresh)
      const secondCall = await BlindBoxEngineService.fulfillOrderBlindBoxes(db, order.id, {
        userId: testCustomer.id,
      });

      assert.equal(secondCall.length, 1);
      assert.equal(secondCall[0].id, firstReward.id);
      assert.equal(secondCall[0].reward_item_id, firstReward.reward_item_id);

      // Verify still only 1 row in database for this order
      const allRows = await RewardPoolRepository.getUnboxedRewardsByOrderId(db, order.id);
      assert.equal(allRows.length, 1);
    });

    test("A7. Immutability Trigger: order_blindbox_rewards records cannot be updated or deleted", async () => {
      const { order } = await OrderService.createOrder(db, {
        userId: testCustomer.id,
        customerName: "Khách Hàng Thử Nghiệm",
        customerEmail: "cust1@gmail.com",
        items: [{ productId: blindBoxProd.id, quantity: 1 }],
      });

      await AdminOrdersService.verifyPayment(db, {
        id: order.id,
        paymentReference: `BANK_TX_${generateId("tx_")}`,
        adminUserId: superAdmin.id,
      });

      const unboxList = await RewardPoolRepository.getUnboxedRewardsByOrderId(db, order.id);
      const rec = unboxList[0];

      // Attempt UPDATE
      assert.throws(() => {
        db.rawDb.prepare("UPDATE order_blindbox_rewards SET reward_title_snapshot = 'Hacked' WHERE id = ?;").run(rec.id);
      }, /IMMUTABLE_BLINDBOX_REWARD/);

      // Attempt DELETE
      assert.throws(() => {
        db.rawDb.prepare("DELETE FROM order_blindbox_rewards WHERE id = ?;").run(rec.id);
      }, /IMMUTABLE_BLINDBOX_REWARD/);
    });

    test("A8. Exhausted Pool Guard: Order creation is rejected when no rewards are available", async () => {
      // Create empty pool
      const emptyPool = await AdminRewardPoolsService.createPool(db, {
        name: "Empty Pool",
        status: "active",
      }, superAdmin.id);

      const emptyBbProduct = await AdminProductsService.createProduct(db, {
        name: "Túi Mù Rỗng",
        price: 20000,
        product_type: "blind_box",
        reward_pool_id: emptyPool.id,
        is_unlimited: 1,
        status: "active",
      }, superAdmin.id);

      await assert.rejects(
        async () => {
          await OrderService.createOrder(db, {
            userId: testCustomer.id,
            customerName: "Test",
            customerEmail: "test@gmail.com",
            items: [{ productId: emptyBbProduct.id, quantity: 1 }],
          });
        },
        (err) => err instanceof ValidationError && (err.code === "BLIND_BOX_EMPTY" || err.message.toLowerCase().includes("kho phần thưởng"))
      );
    });
  });

  // =========================================================================
  // PART B: UNLIMITED INVENTORY (`is_unlimited = 1`)
  // =========================================================================
  describe("PART B: Unlimited Inventory Engine", () => {
    let unlimitedProd;
    let finiteProd;

    before(async () => {
      unlimitedProd = await AdminProductsService.createProduct(db, {
        name: "Gói Kim Cương Vô Hạn",
        price: 100000,
        product_type: "digital",
        is_unlimited: 1,
        inventory_quantity: 0, // Stock is 0, but is_unlimited = 1
        status: "active",
      }, superAdmin.id);

      finiteProd = await AdminProductsService.createProduct(db, {
        name: "Tài Khoản Hữu Hạn",
        price: 150000,
        product_type: "digital",
        is_unlimited: 0,
        inventory_quantity: 2, // Only 2 in stock
        status: "active",
      }, superAdmin.id);
    });

    test("B1. Unlimited product can be purchased when stock_quantity = 0 without triggering out_of_stock", async () => {
      const res = await OrderService.createOrder(db, {
        userId: testCustomer.id,
        customerName: "Khách Mua Vô Hạn",
        customerEmail: "unlimited@gmail.com",
        items: [{ productId: unlimitedProd.id, quantity: 10 }],
      });

      assert.ok(res.order);
      assert.equal(res.order.items[0].quantity, 10);

      // Verify product stock was NOT deducted
      const refreshedProd = await ProductsRepository.findById(db, unlimitedProd.id);
      assert.equal(refreshedProd.stock_quantity, 0);
      assert.equal(refreshedProd.status, "active", "Unlimited product remains active!");
    });

    test("B2. Finite product is deducted with CAS and triggers out_of_stock when depleted", async () => {
      // Buy 2 (all available stock)
      const res = await OrderService.createOrder(db, {
        userId: testCustomer.id,
        customerName: "Khách Mua Hữu Hạn",
        customerEmail: "finite@gmail.com",
        items: [{ productId: finiteProd.id, quantity: 2 }],
      });

      assert.ok(res.order);

      const refreshed = await ProductsRepository.findById(db, finiteProd.id);
      assert.equal(refreshed.stock_quantity, 0);
      assert.equal(refreshed.status, "out_of_stock", "Finite product transitions to out_of_stock!");

      // Trying to buy 1 more must fail with OUT_OF_STOCK
      await assert.rejects(
        async () => {
          await OrderService.createOrder(db, {
            userId: testCustomer.id,
            customerName: "Khách Mua Thất Bại",
            customerEmail: "finite@gmail.com",
            items: [{ productId: finiteProd.id, quantity: 1 }],
          });
        },
        (err) => err instanceof ValidationError && (err.details?.code === "OUT_OF_STOCK" || err.message.includes("không đủ số lượng"))
      );
    });

    test("B3. Inactive unlimited product cannot be purchased (admin deactivation honored)", async () => {
      const inactiveUnlimited = await AdminProductsService.createProduct(db, {
        name: "Gói Vô Hạn Tạm Tắt",
        price: 50000,
        is_unlimited: 1,
        status: "inactive",
      }, superAdmin.id);

      await assert.rejects(
        async () => {
          await OrderService.createOrder(db, {
            userId: testCustomer.id,
            customerName: "Khách",
            customerEmail: "cust@gmail.com",
            items: [{ productId: inactiveUnlimited.id, quantity: 1 }],
          });
        },
        /ngừng kinh doanh/
      );
    });

    test("B4. Admin cannot manually adjust inventory for an unlimited product", async () => {
      await assert.rejects(
        async () => {
          await AdminProductsService.adjustInventory(db, unlimitedProd.id, {
            delta: 50,
            reason: "Thử tăng tồn kho sản phẩm vô hạn",
          }, superAdmin.id);
        },
        (err) => err instanceof ValidationError && err.message.includes("vô hạn")
      );
    });
  });

  // =========================================================================
  // PART C: PAYMENT LIFECYCLE & DELIVERY LOCK
  // =========================================================================
  describe("PART C: Payment Lifecycle & Delivery Lock", () => {
    let digitalProd;

    before(async () => {
      digitalProd = await AdminProductsService.createProduct(db, {
        name: "Ebook Lập Trình TypeScript",
        price: 80000,
        is_unlimited: 1,
        status: "active",
        delivery_content: "https://r2.zevx.store/downloads/typescript-handbook.pdf",
      }, superAdmin.id);
    });

    test("C1. Unpaid Order: Delivery content is NEVER revealed to buyer or public lookup", async () => {
      const { order, accessToken } = await OrderService.createOrder(db, {
        userId: testCustomer.id,
        customerName: "Người Mua",
        customerEmail: "buyer@gmail.com",
        items: [{ productId: digitalProd.id, quantity: 1 }],
      });

      // 1. Authenticated customer lookup
      const authLookup = await OrderService.getOrderByCode(db, order.order_code, {
        currentUser: testCustomer,
      });
      assert.equal(authLookup.items[0].delivery_content, undefined);

      // 2. Token lookup
      const tokenLookup = await OrderService.getOrderByCode(db, order.order_code, {
        accessToken,
      });
      assert.equal(tokenLookup.items[0].delivery_content, undefined);

      // 3. Public unauthenticated lookup (no token, no login)
      const publicLookup = await OrderService.getOrderByCode(db, order.order_code, {});
      assert.equal(publicLookup.items[0].delivery_content, undefined);
    });

    test("C2. Payment via Wallet confirms order, deducts balance, and unlocks delivery content", async () => {
      const { order } = await OrderService.createOrder(db, {
        userId: testCustomer.id,
        customerName: "Người Mua Ví",
        customerEmail: "buyer@gmail.com",
        items: [{ productId: digitalProd.id, quantity: 1 }],
      });

      const payRes = await WalletService.payOrderWithWallet(db, {
        userId: testCustomer.id,
        orderCode: order.order_code,
      });
      assert.equal(payRes.success, true);
      assert.equal(payRes.paymentStatus, "paid");

      // Verify delivery content is now available to authorized buyer
      const paidDetail = await OrderService.getOrderByCode(db, order.order_code, {
        currentUser: testCustomer,
      });
      assert.equal(paidDetail.items[0].delivery_content, "https://r2.zevx.store/downloads/typescript-handbook.pdf");
    });

    test("C3. Payment Session Reuse: Re-calling createPaymentSession returns existing pending session without duplicate creation", async () => {
      const { order, accessToken } = await OrderService.createOrder(db, {
        userId: testCustomer.id,
        customerName: "Người Mua",
        customerEmail: "buyer@gmail.com",
        items: [{ productId: digitalProd.id, quantity: 1 }],
      });

      const sess1 = await PaymentService.createPaymentSession(db, mockEnv, {
        orderCode: order.order_code,
        providerCode: "sepay",
        currentUser: testCustomer,
      });

      const sess2 = await PaymentService.createPaymentSession(db, mockEnv, {
        orderCode: order.order_code,
        providerCode: "sepay",
        currentUser: testCustomer,
      });

      assert.equal(sess1.transactionId, sess2.transactionId);
      assert.equal(sess1.amount, sess2.amount);
      assert.equal(sess1.qrCodeUrl, sess2.qrCodeUrl);
    });

    test("C4. Cancelled order locks out delivery even if snapshot existed", async () => {
      const { order } = await OrderService.createOrder(db, {
        userId: testCustomer.id,
        customerName: "Người Mua",
        customerEmail: "buyer@gmail.com",
        items: [{ productId: digitalProd.id, quantity: 1 }],
      });

      // Admin cancels order
      await AdminOrdersService.updateOrderStatus(db, order.id, {
        status: "cancelled",
        reason: "Khách yêu cầu hủy trước khi thanh toán",
      }, superAdmin.id);

      const cancelledDetail = await OrderService.getOrderByCode(db, order.order_code, {
        currentUser: testCustomer,
      });
      assert.equal(cancelledDetail.order_status, "cancelled");
      assert.equal(cancelledDetail.items[0].delivery_content, undefined);
    });
  });

  // =========================================================================
  // PART D: ANTI-EXPLOIT & SECURITY HARDENING
  // =========================================================================
  describe("PART D: Anti-Exploit & Security Hardening", () => {
    let cheapProd;

    before(async () => {
      cheapProd = await AdminProductsService.createProduct(db, {
        name: "Sản phẩm Giá Niêm Yết 100k",
        price: 100000,
        is_unlimited: 1,
        status: "active",
      }, superAdmin.id);
    });

    test("D1. Price Tampering Immunity: Server calculates total from DB price, ignoring client price", async () => {
      const res = await OrderService.createOrder(db, {
        userId: testCustomer.id,
        customerName: "Hacker Giá",
        customerEmail: "hacker@gmail.com",
        items: [{
          productId: cheapProd.id,
          quantity: 2,
          price: 1, // Tampered client price!
          unit_price: 1,
          total_price: 2,
        }],
      });

      // Total must be 2 * 100,000 = 200,000, NOT 2 VND!
      assert.equal(res.order.total_amount, 200000);
      assert.equal(res.order.subtotal, 200000);
      assert.equal(res.order.items[0].unit_price, 100000);
      assert.equal(res.order.items[0].total_price, 200000);
    });

    test("D2. Payment Status Injection Immunity: Client cannot set payment_status = 'paid' on checkout", async () => {
      const res = await OrderService.createOrder(db, {
        userId: testCustomer.id,
        customerName: "Hacker Trạng Thái",
        customerEmail: "hacker@gmail.com",
        payment_status: "paid", // Tampered status!
        items: [{ productId: cheapProd.id, quantity: 1 }],
      });

      assert.equal(res.order.payment_status, "unpaid");
      assert.equal(res.order.order_status, "pending");
    });

    test("D3. IDOR Protection: User B cannot view unboxed rewards or deliveries of User A", async () => {
      // User A buys digital product and pays
      const { order } = await OrderService.createOrder(db, {
        userId: testCustomer.id,
        customerName: "Khách A",
        customerEmail: "cust1@gmail.com",
        items: [{ productId: cheapProd.id, quantity: 1 }],
      });

      await AdminOrdersService.verifyPayment(db, {
        id: order.id,
        paymentReference: `TX_${generateId("tx_")}`,
        adminUserId: superAdmin.id,
      });

      // User B tries to view User A's order without access token
      const userBLookup = await OrderService.getOrderByCode(db, order.order_code, {
        currentUser: testCustomer2, // User B
      });

      assert.equal(userBLookup.is_authorized, false);
      assert.equal(userBLookup.is_authenticated_view, false);
      assert.equal(userBLookup.items[0].delivery_content, undefined);
      // PII must be masked
      assert.ok(userBLookup.customer_name.includes("***"));
      assert.ok(userBLookup.customer_email.includes("***"));
    });
  });

  // =========================================================================
  // PART E: REGRESSION & STOREFRONT DISCOVERY
  // =========================================================================
  describe("PART E: Regression & Storefront Discovery", () => {
    test("E1. ProductService.getProductBySlug enriches Blind Box products with safe transparent pool rewards", async () => {
      const blindBoxSlug = "tui-mu-huyen-thoai-zevx";
      const product = await ProductService.getProductBySlug(db, blindBoxSlug);

      assert.equal(product.product_type, "blind_box");
      assert.ok(product.reward_pool, "Reward pool details should be attached");
      assert.ok(product.reward_pool.rewards.length > 0);
      assert.ok(product.reward_pool.total_weight > 0);

      // Verify sensitive content is NOT leaked to customer in catalog view!
      for (const r of product.reward_pool.rewards) {
        assert.equal(r.content, undefined, "Reward content must not be exposed in catalog!");
        assert.ok(r.title);
        assert.ok(r.weight_percentage >= 0);
      }
    });

    test("E2. Multi-item checkout containing both unlimited and finite products handles inventory correctly", async () => {
      const uProd = await AdminProductsService.createProduct(db, {
        name: "Combo Vô Hạn",
        price: 30000,
        is_unlimited: 1,
        status: "active",
      }, superAdmin.id);

      const fProd = await AdminProductsService.createProduct(db, {
        name: "Combo Hữu Hạn",
        price: 40000,
        is_unlimited: 0,
        inventory_quantity: 10,
        status: "active",
      }, superAdmin.id);

      const { order } = await OrderService.createOrder(db, {
        userId: testCustomer.id,
        customerName: "Khách Mua Combo",
        customerEmail: "combo@gmail.com",
        items: [
          { productId: uProd.id, quantity: 3 },
          { productId: fProd.id, quantity: 2 },
        ],
      });

      assert.equal(order.items.length, 2);
      assert.equal(order.total_amount, 3 * 30000 + 2 * 40000);

      // Check remaining stock
      const fRefreshed = await ProductsRepository.findById(db, fProd.id);
      assert.equal(fRefreshed.stock_quantity, 8); // 10 - 2 = 8

      const uRefreshed = await ProductsRepository.findById(db, uProd.id);
      assert.equal(uRefreshed.stock_quantity, 0); // unchanged
    });
  });
});
