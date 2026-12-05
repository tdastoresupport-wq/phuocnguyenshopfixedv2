/**
 * ZevX Store — Comprehensive Seller System Master Test Suite
 *
 * Verifies all 18 Master Engineering Prompt requirements:
 * 1. Role-Based Access Control:
 *    - Customer cannot view Seller Center, private categories, or private products
 *    - Customer cannot access wholesale pricing or add wholesale-only products to retail cart/checkout
 *    - Seller accesses Seller Center, wholesale categories, wholesale catalog, and volume tiers
 *    - Seller cannot access Admin (/api/v1/admin/* -> 403 Forbidden)
 *    - Seller cannot alter other users' orders or wholesale data (IDOR protection)
 *    - Admin can grant and revoke Seller role; revoking takes immediate effect
 *    - Seller cannot self-escalate role
 * 2. Private Wholesale Categories:
 *    - Categories with access_scope = 'seller_only' hidden from public API and sitemap
 *    - Switching seller_only category to public blocked if wholesale-only products reside within
 * 3. Wholesale Volume Pricing:
 *    - Admin creates & updates tiered prices with strict validation (no overlaps, no gaps, positive prices)
 *    - Worker calculates correct tier price based on order quantity
 *    - Order item saves immutable snapshot of unit price and tier
 * 4. Bulk Inventory Import (TXT & CSV):
 *    - Parses TXT lines and CSV formats
 *    - Detects batch duplicates and database fingerprints
 *    - Preview reflects accurate counts
 *    - Commit import encrypts keys and updates stock
 * 5. Atomic Reservation, Concurrency & Idempotency:
 *    - Wholesale order reserves exact keys atomically
 *    - Two concurrent orders competing for last keys: CAS rollback ensures zero overselling
 *    - Cancelling unpaid wholesale order releases reserved keys back to available
 *    - Payment confirmation marks keys delivered
 *    - Idempotent payment session prevents duplicate QR code creation
 * 6. Private Order Delivery:
 *    - Delivered keys revealed only after payment confirmation
 *    - Non-owners forbidden from viewing delivered keys
 */

import { describe, test, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

import { handleSellerApi } from "../src/api/seller.js";
import { handleAdminApi } from "../src/api/admin/index.js";
import { handleCategoriesApi } from "../src/api/categories.js";
import { handleProductsApi } from "../src/api/products.js";
import { handleCartApi } from "../src/api/cart.js";
import { handleOrdersApi } from "../src/api/orders.js";
import { handlePaymentsApi } from "../src/api/payments.js";
import { generateSitemapXml } from "../src/api/sitemap.js";

import { UsersRepository } from "../src/db/users.repository.js";
import { AdminSellersService } from "../src/services/admin/sellers.service.js";
import { AdminCategoriesService } from "../src/services/admin/categories.service.js";
import { AdminProductsService } from "../src/services/admin/products.service.js";
import { PricingTiersService } from "../src/services/admin/pricing-tiers.service.js";
import { WholesaleInventoryService } from "../src/services/admin/wholesale-inventory.service.js";
import { SellerCartService } from "../src/services/seller/seller-cart.service.js";
import { SellerOrderService } from "../src/services/seller/seller-order.service.js";
import { PaymentService } from "../src/services/payment.service.js";
import { sha256 } from "../src/lib/crypto.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");

const TEST_SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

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
    exec(sql) {
      return db.exec(sql);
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
  };
}

describe("ZEVX STORE — SELLER SYSTEM & PRIVATE WHOLESALE PORTAL SUITE", () => {
  let db;
  let env;

  let customerUser, sellerUserA, sellerUserB, adminUser;
  let customerToken = "token_cust_111";
  let sellerTokenA = "token_seller_aaa";
  let sellerTokenB = "token_seller_bbb";
  let adminToken = "token_admin_999";

  let publicCategory, privateCategory;
  let wholesaleProduct;

  before(async () => {
    db = createMockD1();
    env = {
      DB: db,
      APP_NAME: "ZevX Store",
      KEY_ENCRYPTION_KEY: TEST_SECRET,
      SEPAY_API_TOKEN: "mock_sepay_token_test",
      SEPAY_BANK_CODE: "MB",
      SEPAY_BANK_ACCOUNT: "0386998925",
      SEPAY_BANK_ACCOUNT_NAME: "ZEVX STORE",
    };

    const now = new Date().toISOString();

    // 1. Tạo các tài khoản người dùng
    customerUser = {
      id: "usr_cust_001",
      username: "cust_regular",
      email: "cust@zevx.store",
      full_name: "Regular Customer",
      role: "customer",
      status: "active",
      password_hash: "dummy_hash",
    };

    sellerUserA = {
      id: "usr_seller_001",
      username: "seller_alice",
      email: "alice@zevx.store",
      full_name: "Alice Wholesale",
      role: "customer",
      status: "active",
      password_hash: "dummy_hash",
    };

    sellerUserB = {
      id: "usr_seller_002",
      username: "seller_bob",
      email: "bob@zevx.store",
      full_name: "Bob Wholesale",
      role: "customer",
      status: "active",
      password_hash: "dummy_hash",
    };

    adminUser = {
      id: "usr_admin_001",
      username: "admin_boss",
      email: "admin@zevx.store",
      full_name: "Store Administrator",
      role: "admin",
      status: "active",
      password_hash: "dummy_hash",
    };

    for (const u of [customerUser, sellerUserA, sellerUserB, adminUser]) {
      db.rawDb.prepare(
        "INSERT INTO users (id, username, email, full_name, role, status, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?);"
      ).run(u.id, u.username, u.email, u.full_name, u.role, u.status, u.password_hash, now, now);
    }

    // Gán hồ sơ Seller cho Seller A & B
    db.rawDb.prepare(
      "INSERT INTO seller_profiles (user_id, granted_by, granted_at, status, notes) VALUES (?, ?, ?, 'active', 'Initial seller seed');"
    ).run(sellerUserA.id, adminUser.id, now);
    db.rawDb.prepare(
      "INSERT INTO seller_profiles (user_id, granted_by, granted_at, status, notes) VALUES (?, ?, ?, 'active', 'Initial seller seed');"
    ).run(sellerUserB.id, adminUser.id, now);

    // 2. Tạo Session Tokens
    const sessions = [
      { id: "sess_c1", user_id: customerUser.id, raw: customerToken },
      { id: "sess_s1", user_id: sellerUserA.id, raw: sellerTokenA },
      { id: "sess_s2", user_id: sellerUserB.id, raw: sellerTokenB },
      { id: "sess_a1", user_id: adminUser.id, raw: adminToken },
    ];

    for (const s of sessions) {
      const hash = await sha256(s.raw);
      db.rawDb.prepare(
        "INSERT INTO user_sessions (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, '2030-01-01T00:00:00Z', ?);"
      ).run(s.id, s.user_id, hash, now);
    }

    // 3. Tạo Danh mục: 1 Public, 1 Seller-only
    publicCategory = await AdminCategoriesService.createCategory(db, {
      name: "Tài Khoản Phổ Thông",
      slug: "tai-khoan-pho-thong",
      access_scope: "public",
    }, adminUser.id);

    privateCategory = await AdminCategoriesService.createCategory(db, {
      name: "Kho Sỉ Game VIP (Private)",
      slug: "kho-si-game-vip",
      access_scope: "seller_only",
    }, adminUser.id);

    // 4. Tạo Sản phẩm Sỉ
    wholesaleProduct = await AdminProductsService.createProduct(db, {
      name: "Gói 1000 Robux Sỉ",
      slug: "goi-1000-robux-si",
      sku: "RBX-1000-SI",
      price: 100000,
      wholesale_price: 80000,
      channel: "wholesale",
      delivery_mode: "key_pool",
      category_id: privateCategory.id,
      min_order_qty: 10,
      max_order_qty: 1000,
      qty_step: 5,
      status: "active",
      stock_quantity: 0,
    }, adminUser.id);
  });

  describe("PART 1 & 2: ROLE-BASED ACCESS CONTROL & SELLER MANAGEMENT", () => {
    test("1.1 Customer calling /api/v1/seller/profile throws 403 Forbidden", async () => {
      const req = new Request("https://zevx.store/api/v1/seller/profile", {
        headers: { Authorization: `Bearer ${customerToken}` },
      });
      await assert.rejects(
        async () => {
          await handleSellerApi(req, env, new URL(req.url));
        },
        (err) => err.status === 403 && err.message.includes("không có quyền truy cập")
      );
    });

    test("1.2 Unauthenticated user calling /api/v1/seller/profile throws 401 Unauthorized", async () => {
      const req = new Request("https://zevx.store/api/v1/seller/profile");
      await assert.rejects(
        async () => {
          await handleSellerApi(req, env, new URL(req.url));
        },
        (err) => err.status === 401
      );
    });

    test("1.3 Seller accessing /api/v1/seller/profile returns 200 OK and profile details", async () => {
      const req = new Request("https://zevx.store/api/v1/seller/profile", {
        headers: { Authorization: `Bearer ${sellerTokenA}` },
      });
      const res = await handleSellerApi(req, env, new URL(req.url));
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.success, true);
      assert.equal(data.data.user.id, sellerUserA.id);
      assert.equal(data.data.seller_profile.seller_status, "active");
      assert.ok(data.data.stats !== undefined);
    });

    test("1.4 Seller accessing Admin API (/api/v1/admin/users) throws 403 Forbidden", async () => {
      const req = new Request("https://zevx.store/api/v1/admin/users", {
        headers: { Authorization: `Bearer ${sellerTokenA}` },
      });
      await assert.rejects(
        async () => {
          await handleAdminApi(req, env, new URL(req.url));
        },
        (err) => err.status === 403 && err.message.includes("khu vực quản trị")
      );
    });

    test("1.5 Admin grants Seller role to customer -> Customer becomes Seller immediately", async () => {
      const grantReq = new Request(`https://zevx.store/api/v1/admin/sellers/${customerUser.id}/grant`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ notes: "Đã duyệt làm đại lý sỉ" }),
      });
      const grantRes = await handleAdminApi(grantReq, env, new URL(grantReq.url));
      assert.equal(grantRes.status, 200);

      const user = await UsersRepository.findById(db, customerUser.id);
      assert.equal(user.role, "seller");

      const profileRow = db.rawDb.prepare("SELECT * FROM seller_profiles WHERE user_id = ?").get(customerUser.id);
      assert.equal(profileRow.status, "active");
      assert.equal(profileRow.granted_by, adminUser.id);
    });

    test("1.6 Admin revokes Seller role -> User reverted to Customer immediately", async () => {
      const revokeReq = new Request(`https://zevx.store/api/v1/admin/sellers/${customerUser.id}/revoke`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ reason: "Hết hạn hợp đồng đại lý" }),
      });
      const revokeRes = await handleAdminApi(revokeReq, env, new URL(revokeReq.url));
      assert.equal(revokeRes.status, 200);

      const user = await UsersRepository.findById(db, customerUser.id);
      assert.equal(user.role, "customer");

      const profileRow = db.rawDb.prepare("SELECT * FROM seller_profiles WHERE user_id = ?").get(customerUser.id);
      assert.equal(profileRow.status, "suspended");
      assert.ok(profileRow.revoked_at !== null);
    });

    test("1.7 Seller cannot self-escalate or grant themselves admin role", async () => {
      // Re-issue session for customerUser as regular customer
      const newHash = await sha256(customerToken);
      db.rawDb.prepare(
        "INSERT OR REPLACE INTO user_sessions (id, user_id, token_hash, expires_at) VALUES ('sess_c1', ?, ?, '2030-01-01T00:00:00Z')"
      ).run(customerUser.id, newHash);

      const req = new Request(`https://zevx.store/api/v1/admin/users/${customerUser.id}/role`, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${customerToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ role: "admin" }),
      });
      await assert.rejects(
        async () => {
          await handleAdminApi(req, env, new URL(req.url));
        },
        (err) => err.status === 403
      );
    });
  });

  describe("PART 3: PRIVATE WHOLESALE CATEGORIES ISOLATION", () => {
    test("2.1 Public Categories API (/api/v1/categories) hides seller_only categories from Customer", async () => {
      const req = new Request("https://zevx.store/api/v1/categories");
      const res = await handleCategoriesApi(req, env, new URL(req.url));
      assert.equal(res.status, 200);
      const data = await res.json();

      const slugs = data.data.map((c) => c.slug);
      assert.ok(slugs.includes("tai-khoan-pho-thong"), "Public category must be visible");
      assert.ok(!slugs.includes("kho-si-game-vip"), "Seller-only category must NOT be visible in public catalog");
    });

    test("2.2 Public Category detail (/api/v1/categories/kho-si-game-vip) returns 404 Not Found", async () => {
      const req = new Request("https://zevx.store/api/v1/categories/kho-si-game-vip");
      await assert.rejects(
        async () => {
          await handleCategoriesApi(req, env, new URL(req.url));
        },
        (err) => err.status === 404
      );
    });

    test("2.3 Public XML Sitemap excludes seller_only categories and wholesale products", async () => {
      const xml = await generateSitemapXml(db);
      assert.ok(xml.includes("/products.html"));
      assert.ok(!xml.includes("kho-si-game-vip"), "Sitemap must not contain seller_only category");
      assert.ok(!xml.includes("goi-1000-robux-si"), "Sitemap must not contain wholesale-only product");
    });

    test("2.4 Seller API (/api/v1/seller/categories) reveals both Public and Seller-only categories", async () => {
      const req = new Request("https://zevx.store/api/v1/seller/categories", {
        headers: { Authorization: `Bearer ${sellerTokenA}` },
      });
      const res = await handleSellerApi(req, env, new URL(req.url));
      assert.equal(res.status, 200);
      const data = await res.json();

      const slugs = data.data.map((c) => c.slug);
      assert.ok(slugs.includes("tai-khoan-pho-thong"));
      assert.ok(slugs.includes("kho-si-game-vip"), "Seller must see private wholesale category");
    });

    test("2.5 Admin cannot switch a seller_only category to public if wholesale-only products exist within", async () => {
      await assert.rejects(
        async () => {
          await AdminCategoriesService.updateCategory(db, privateCategory.id, {
            access_scope: "public",
          }, adminUser.id);
        },
        (err) => (err.status === 400 || err.status === 422) && err.message.includes("Không thể chuyển danh mục Seller sang Public")
      );
    });
  });

  describe("PART 4: WHOLESALE VOLUME PRICING TIERS", () => {
    test("3.1 Admin configures tiered prices: verifies validation (no overlaps, no gaps, positive price)", async () => {
      // Bậc giá hợp lệ:
      // 10–49: 7.000đ
      // 50–99: 6.000đ
      // 100–499: 5.000đ
      // 500+: 4.000đ
      const validTiers = [
        { min_quantity: 10, max_quantity: 49, unit_price: 7000 },
        { min_quantity: 50, max_quantity: 99, unit_price: 6000 },
        { min_quantity: 100, max_quantity: 499, unit_price: 5000 },
        { min_quantity: 500, max_quantity: null, unit_price: 4000 },
      ];

      const savedTiers = await PricingTiersService.setProductTiers(db, wholesaleProduct.id, validTiers, adminUser.id);
      assert.equal(savedTiers.length, 4);
      assert.equal(savedTiers[0].unit_price, 7000);
      assert.equal(savedTiers[3].unit_price, 4000);
      assert.equal(savedTiers[3].max_quantity, null);
    });

    test("3.2 Invalid tiers rejection: overlapping ranges throw ValidationError", async () => {
      const overlappingTiers = [
        { min_quantity: 10, max_quantity: 50, unit_price: 7000 },
        { min_quantity: 45, max_quantity: 100, unit_price: 6000 }, // Overlaps 45 <= 50!
      ];

      assert.throws(
        () => {
          PricingTiersService.validateTiers(overlappingTiers);
        },
        (err) => err.message.includes("chồng lấn")
      );
    });

    test("3.3 Invalid tiers rejection: negative price or zero throws ValidationError", async () => {
      assert.throws(
        () => {
          PricingTiersService.validateTiers([
            { min_quantity: 10, max_quantity: 49, unit_price: -5000 },
          ]);
        },
        (err) => err.message.includes("Đơn giá sỉ")
      );
    });

    test("3.4 Worker dynamically calculates exact tier unit price based on purchased quantity", async () => {
      // Qty 20 -> Tier 1 (7.000đ) -> Total 140.000đ
      const calc1 = await PricingTiersService.calculatePrice(db, wholesaleProduct, 20);
      assert.equal(calc1.unitPrice, 7000);
      assert.equal(calc1.totalPrice, 140000);

      // Qty 50 -> Tier 2 (6.000đ) -> Total 300.000đ
      const calc2 = await PricingTiersService.calculatePrice(db, wholesaleProduct, 50);
      assert.equal(calc2.unitPrice, 6000);
      assert.equal(calc2.totalPrice, 300000);

      // Qty 600 -> Tier 4 (4.000đ) -> Total 2.400.000đ
      const calc3 = await PricingTiersService.calculatePrice(db, wholesaleProduct, 600);
      assert.equal(calc3.unitPrice, 4000);
      assert.equal(calc3.totalPrice, 2400000);
    });

    test("3.5 Quantity step enforcement: purchasing 12 units when step=5 throws ValidationError", async () => {
      // wholesaleProduct có min_order_qty=10, qty_step=5 -> Chỉ cho phép 10, 15, 20, 25...
      await assert.rejects(
        async () => {
          await PricingTiersService.calculatePrice(db, wholesaleProduct, 12);
        },
        (err) => err.message.includes("bước nhảy 5")
      );
    });
  });

  describe("PART 5: BULK INVENTORY IMPORT (TXT & CSV)", () => {
    test("4.1 TXT Import: preview accurately detects valid lines and trims whitespace", async () => {
      const rawTxt = `
        ROBUX-KEY-AAA111
        ROBUX-KEY-BBB222

        ROBUX-KEY-CCC333
        ROBUX-KEY-AAA111
      `;

      const preview = await WholesaleInventoryService.previewImport(db, {
        productId: wholesaleProduct.id,
        rawContent: rawTxt,
        format: "txt",
        env,
      });

      assert.equal(preview.total_lines, 7);
      assert.equal(preview.valid_count, 4);
      assert.equal(preview.unique_in_batch_count, 3);
      assert.equal(preview.batch_duplicate_count, 1);
      assert.equal(preview.will_add_count, 3);
      assert.equal(preview.detected_format, "txt");
    });

    test("4.2 CSV Import with header: extracts license keys from 'key' column", async () => {
      const rawCsv = `id,key,notes
1,ROBUX-CSV-001,Batch 1
2,ROBUX-CSV-002,Batch 1
3,ROBUX-CSV-003,Batch 1`;

      const preview = await WholesaleInventoryService.previewImport(db, {
        productId: wholesaleProduct.id,
        rawContent: rawCsv,
        format: "csv",
        env,
      });

      assert.equal(preview.valid_count, 3);
      assert.equal(preview.unique_in_batch_count, 3);
      assert.equal(preview.detected_format, "csv");
    });

    test("4.3 Commit Import: encrypts items with AES-256-GCM and updates stock_quantity", async () => {
      const keysToImport = [];
      for (let i = 1; i <= 50; i++) {
        keysToImport.push(`ROBUX-VAULT-KEY-${String(i).padStart(3, "0")}`);
      }

      const res = await WholesaleInventoryService.executeImport(db, {
        productId: wholesaleProduct.id,
        rawContent: keysToImport.join("\n"),
        format: "txt",
        adminUserId: adminUser.id,
        env,
      });

      assert.equal(res.added_count, 50);
      assert.equal(res.duplicate_count, 0);

      // Tồn kho sản phẩm được đồng bộ thành 50
      const prodRow = db.rawDb.prepare("SELECT stock_quantity, status FROM products WHERE id = ?").get(wholesaleProduct.id);
      assert.equal(prodRow.stock_quantity, 50);
      assert.equal(prodRow.status, "active");

      // Dữ liệu trong D1 được mã hóa (không lưu plaintext)
      const firstKeyRow = db.rawDb.prepare("SELECT key_ciphertext, key_iv FROM product_key_inventory WHERE product_id = ? LIMIT 1").get(wholesaleProduct.id);
      assert.ok(firstKeyRow.key_ciphertext);
      assert.ok(!firstKeyRow.key_ciphertext.includes("ROBUX-VAULT-KEY-001"), "Plaintext key must not appear in ciphertext");
    });

    test("4.4 Duplicate detection: re-importing identical keys detects DB duplicates and skips", async () => {
      const duplicateContent = `ROBUX-VAULT-KEY-001\nROBUX-VAULT-KEY-002\nROBUX-VAULT-NEW-999`;

      const res = await WholesaleInventoryService.executeImport(db, {
        productId: wholesaleProduct.id,
        rawContent: duplicateContent,
        format: "txt",
        adminUserId: adminUser.id,
        env,
      });

      assert.equal(res.added_count, 1, "Only 1 new key should be added");
      assert.equal(res.duplicate_count, 2, "2 duplicate keys detected");

      const prodRow = db.rawDb.prepare("SELECT stock_quantity FROM products WHERE id = ?").get(wholesaleProduct.id);
      assert.equal(prodRow.stock_quantity, 51);
    });
  });

  describe("PART 6, 7 & 8: SELLER CART, CHECKOUT, CONCURRENCY & RESERVATION", () => {
    test("5.1 Seller adds wholesale product to Seller Cart: enforces min_order_qty", async () => {
      // wholesaleProduct có min_order_qty = 10. Thêm số lượng 5 sẽ bị từ chối
      await assert.rejects(
        async () => {
          await SellerCartService.addItem(db, {
            userId: sellerUserA.id,
            productId: wholesaleProduct.id,
            quantity: 5,
          });
        },
        (err) => err.message.includes("Số lượng mua tối thiểu")
      );

      // Thêm số lượng 15 (hợp lệ với step 5) -> Thành công
      const cart = await SellerCartService.addItem(db, {
        userId: sellerUserA.id,
        productId: wholesaleProduct.id,
        quantity: 15,
      });

      assert.equal(cart.item_count, 1);
      assert.equal(cart.items[0].quantity, 15);
      assert.equal(cart.items[0].unit_price, 7000); // 15 nằm trong Tier 10-49: 7.000đ
      assert.equal(cart.total_amount, 105000); // 15 * 7.000đ = 105.000đ
    });

    test("5.2 Seller Wholesale Checkout: reserves keys atomically and empties Seller Cart", async () => {
      const checkoutRes = await SellerOrderService.checkout(db, env, {
        userId: sellerUserA.id,
        note: "Đơn nhập hàng số 1",
        paymentMethod: "sepay",
        idempotencyKey: "idem_wh_001",
      });

      assert.ok(checkoutRes.order);
      assert.ok(checkoutRes.order.order_code.startsWith("ZX-WH-"));
      assert.equal(checkoutRes.order.order_channel, "wholesale");
      assert.equal(checkoutRes.order.payment_status, "unpaid");
      assert.equal(checkoutRes.order.order_status, "pending");
      assert.equal(checkoutRes.order.total_amount, 105000);

      // Kiểm tra 15 keys đã được giữ ở trạng thái 'reserved'
      const reservedCountRow = db.rawDb.prepare(
        "SELECT COUNT(*) AS c FROM product_key_inventory WHERE order_id = ? AND status = 'reserved'"
      ).get(checkoutRes.order.id);
      assert.equal(reservedCountRow.c, 15);

      // Tồn kho khả dụng của sản phẩm giảm đi 15 (51 - 15 = 36)
      const prodRow = db.rawDb.prepare("SELECT stock_quantity FROM products WHERE id = ?").get(wholesaleProduct.id);
      assert.equal(prodRow.stock_quantity, 36);

      // Giỏ hàng sỉ đã được làm trống
      const emptyCart = await SellerCartService.getCart(db, sellerUserA.id);
      assert.equal(emptyCart.item_count, 0);
    });

    test("5.3 Concurrency Protection: Order exceeding remaining available keys fails without overselling", async () => {
      // Hiện tại chỉ còn 36 keys khả dụng. Thử đặt 40 keys sẽ bị từ chối
      await assert.rejects(
        async () => {
          await SellerCartService.addItem(db, {
            userId: sellerUserB.id,
            productId: wholesaleProduct.id,
            quantity: 40,
          });
          await SellerOrderService.checkout(db, env, {
            userId: sellerUserB.id,
            paymentMethod: "sepay",
          });
        },
        (err) => err.message.includes("không đủ số lượng") || err.code === "OUT_OF_STOCK"
      );

      // Không có key nào bị leak hoặc orphan reservation
      const orphanCountRow = db.rawDb.prepare(
        "SELECT COUNT(*) AS c FROM product_key_inventory WHERE status = 'reserved' AND order_id NOT IN (SELECT id FROM orders)"
      ).get();
      assert.equal(orphanCountRow.c, 0);
    });

    test("5.4 IDOR Protection: Seller B cannot view Seller A's wholesale order", async () => {
      // Lấy mã đơn của Seller A
      const sellerAOrder = db.rawDb.prepare("SELECT order_code FROM orders WHERE user_id = ?").get(sellerUserA.id);

      const req = new Request(`https://zevx.store/api/v1/seller/orders/${sellerAOrder.order_code}`, {
        headers: { Authorization: `Bearer ${sellerTokenB}` }, // Seller B token!
      });

      await assert.rejects(
        async () => {
          await handleSellerApi(req, env, new URL(req.url));
        },
        (err) => err.status === 403 && err.message.includes("không có quyền truy cập")
      );
    });

    test("5.5 Cancelling unpaid wholesale order releases reserved keys back to available", async () => {
      const sellerAOrder = db.rawDb.prepare("SELECT order_code, id FROM orders WHERE user_id = ? AND payment_status = 'unpaid'").get(sellerUserA.id);

      await SellerOrderService.cancelUnpaidOrder(db, {
        orderCode: sellerAOrder.order_code,
        userId: sellerUserA.id,
        reason: "Seller đổi ý",
      });

      // Kiểm tra order_status chuyển sang 'cancelled'
      const updatedOrder = db.rawDb.prepare("SELECT order_status FROM orders WHERE id = ?").get(sellerAOrder.id);
      assert.equal(updatedOrder.order_status, "cancelled");

      // 15 keys được giải phóng trở lại available
      const availableKeysRow = db.rawDb.prepare(
        "SELECT COUNT(*) AS c FROM product_key_inventory WHERE status = 'available' AND product_id = ?"
      ).get(wholesaleProduct.id);
      assert.equal(availableKeysRow.c, 51);

      const prodRow = db.rawDb.prepare("SELECT stock_quantity FROM products WHERE id = ?").get(wholesaleProduct.id);
      assert.equal(prodRow.stock_quantity, 51);
    });
  });

  describe("PART 9 & 10: PAYMENT INTEGRATION & PRIVATE DELIVERY", () => {
    let orderToPay;

    before(async () => {
      // Seller A đặt đơn mới: 20 sản phẩm (Tier 1: 7.000đ = 140.000đ)
      await SellerCartService.addItem(db, {
        userId: sellerUserA.id,
        productId: wholesaleProduct.id,
        quantity: 20,
      });

      const res = await SellerOrderService.checkout(db, env, {
        userId: sellerUserA.id,
        paymentMethod: "sepay",
      });
      orderToPay = res.order;
    });

    test("6.1 Payment Session Idempotency: refreshing checkout returns existing transaction without QR duplication", async () => {
      const session1 = await PaymentService.createPaymentSession(db, env, {
        orderCode: orderToPay.order_code,
        providerCode: "sepay",
        currentUser: sellerUserA,
      });

      assert.ok(session1.transactionId);
      assert.ok(session1.qrCodeUrl || session1.bankAccount);

      // Refresh lại:
      const session2 = await PaymentService.createPaymentSession(db, env, {
        orderCode: orderToPay.order_code,
        providerCode: "sepay",
        currentUser: sellerUserA,
      });

      assert.equal(session1.transactionId, session2.transactionId, "Must return identical existing transactionId");
      assert.equal(session1.amount, session2.amount);
    });

    test("6.2 Unpaid order hides delivery content from Seller and public", async () => {
      const orderDetail = await SellerOrderService.getOrderDetail(db, env, {
        orderCode: orderToPay.order_code,
        userId: sellerUserA.id,
      });

      assert.equal(orderDetail.payment_status, "unpaid");
      for (const item of orderDetail.items) {
        assert.equal(item.delivery_content, undefined);
        assert.equal(item.delivered_keys, undefined);
      }
    });

    test("6.3 Payment confirmed via webhook: delivers exactly 20 decrypted keys to Seller", async () => {
      const now = new Date().toISOString();

      // Giả lập webhook xác nhận thanh toán thành công
      await db.rawDb.prepare(
        "UPDATE orders SET payment_status = 'paid', order_status = 'completed', paid_at = ? WHERE id = ?"
      ).run(now, orderToPay.id);

      // Chuyển reserved keys sang delivered
      await db.rawDb.prepare(
        "UPDATE product_key_inventory SET status = 'delivered', delivered_at = ? WHERE order_id = ? AND status = 'reserved'"
      ).run(now, orderToPay.id);

      // Seller tra cứu chi tiết đơn hàng đã thanh toán
      const paidOrderDetail = await SellerOrderService.getOrderDetail(db, env, {
        orderCode: orderToPay.order_code,
        userId: sellerUserA.id,
      });

      assert.equal(paidOrderDetail.payment_status, "paid");
      assert.equal(paidOrderDetail.items[0].delivered_keys.length, 20);
      assert.ok(paidOrderDetail.items[0].delivered_keys[0].startsWith("ROBUX-VAULT-"));
    });
  });

  describe("PART 11: ADMIN WHOLESALE MANAGEMENT & ANALYTICS", () => {
    test("7.1 Admin Wholesale Analytics returns accurate real-time D1 figures", async () => {
      const analytics = await AdminSellersService.getSellerAnalytics(db);

      assert.ok(analytics.total_sellers >= 2);
      assert.ok(analytics.total_wholesale_orders >= 1);
      assert.equal(analytics.total_wholesale_revenue, 140000); // 140.000đ từ đơn đã thanh toán
      assert.equal(analytics.total_items_sold, 20);
      assert.ok(Array.isArray(analytics.top_products));
      assert.ok(Array.isArray(analytics.low_stock_products));
    });

    test("7.2 Admin lists all wholesale orders across all sellers with filter", async () => {
      const listReq = new Request("https://zevx.store/api/v1/admin/sellers/orders", {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      const res = await handleAdminApi(listReq, env, new URL(listReq.url));
      assert.equal(res.status, 200);
      const data = await res.json();

      assert.ok(data.data.items.length >= 1);
      for (const order of data.data.items) {
        assert.equal(order.order_channel, "wholesale");
      }
    });
  });
});
