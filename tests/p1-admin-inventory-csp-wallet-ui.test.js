/**
 * Automated Regression Test Suite:
 * 1. Admin Product Inventory & Stock Contract Parity (Dual CamelCase/Snake_Case)
 * 2. Strict CSP Compliance & Zero Inline Styles in Service Detail
 * 3. Admin Financial Ledger & Wallet Management UI Integrity
 * 4. End-to-End Local Admin Wallet Adjust & Audit Trail Execution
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

import { AdminProductsService } from "../src/services/admin/products.service.js";
import { AdminOrdersService } from "../src/services/admin/orders.service.js";
import { AdminUsersService } from "../src/services/admin/users.service.js";
import { AdminWalletService } from "../src/services/admin/wallet.service.js";
import { WalletRepository } from "../src/db/wallet.repository.js";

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
    exec(rawSql) {
      db.exec(rawSql);
    },
  };
}

describe("Admin Inventory, CSP & Financial Wallet UI Hardening", () => {
  let db;

  before(async () => {
    db = createMockD1();

    // Tạo user test
    await db.prepare(`
      INSERT INTO users (id, username, email, password_hash, full_name, role, status, created_at, updated_at)
      VALUES
        ('usr_admin_test', 'testadmin', 'admin@zevx.store', 'hash', 'Test Super Admin', 'super_admin', 'active', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
        ('usr_regular_admin_test', 'regadmin', 'regadmin@zevx.store', 'hash', 'Regular Admin', 'admin', 'active', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    `).run();

    await db.prepare(`
      INSERT INTO users (id, username, email, password_hash, full_name, role, status, created_at, updated_at)
      VALUES ('usr_cust_test', 'testcustomer', 'cust@zevx.store', 'hash', 'Test Customer', 'customer', 'active', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    `).run();
  });

  test("1. Admin Products Service: listProducts returns both stock_quantity and inventory_quantity", async () => {
    const created = await AdminProductsService.createProduct(db, {
      name: "Tài Khoản Test Inventory",
      sku: "ACC-TEST-INV-1",
      categoryId: "cat_accounts",
      price: 150000,
      inventoryQuantity: 42,
      status: "active",
      shortDescription: "Sản phẩm test tồn kho",
    }, "usr_admin_test");

    assert.equal(created.stock_quantity, 42);

    const list = await AdminProductsService.listProducts(db, { search: "ACC-TEST-INV-1" });
    assert.equal(list.items.length, 1);
    const item = list.items[0];
    assert.equal(item.stock_quantity, 42, "Must return stock_quantity");
    assert.equal(item.inventory_quantity, 42, "Must return inventory_quantity alias");
  });

  test("2. Admin Products Service: updateProduct accepts camelCase payload from Admin form", async () => {
    const list = await AdminProductsService.listProducts(db, { search: "ACC-TEST-INV-1" });
    const productId = list.items[0].id;

    // Admin form gửi camelCase qua API route: { id: productId, ...body, adminUserId }
    // Giá gốc (original_price/salePrice) phải >= giá bán (price = 150,000)
    const updated = await AdminProductsService.updateProduct(db, {
      id: productId,
      adminUserId: "usr_admin_test",
      name: "Tài Khoản Test Inventory Updated",
      categoryId: "cat_accounts",
      inventoryQuantity: 99,
      salePrice: 200000,
      shortDescription: "Mô tả đã được cập nhật thành công",
    });

    assert.equal(updated.name, "Tài Khoản Test Inventory Updated");
    assert.equal(updated.stock_quantity, 99, "stock_quantity must be updated from inventoryQuantity");
    assert.equal(updated.original_price, 200000, "original_price must be updated from salePrice");
  });

  test("3. Service Detail: Zero inline style attributes ensuring strict CSP compliance", () => {
    const jsPath = path.join(rootDir, "public/assets/js/service-detail.js");
    const content = fs.readFileSync(jsPath, "utf8");

    const inlineStyleMatches = content.match(/style=["'][^"']*["']/g) || [];
    assert.equal(
      inlineStyleMatches.length,
      0,
      `service-detail.js must have 0 inline style attributes to comply with strict CSP. Found: ${inlineStyleMatches.join(", ")}`
    );
  });

  test("4. Admin Payments HTML: 3-tab layout, Wallets panel & financial ledger modals present", () => {
    const htmlPath = path.join(rootDir, "public/admin/payments/index.html");
    const html = fs.readFileSync(htmlPath, "utf8");

    // Tab button
    assert.ok(html.includes('id="tab-btn-wallets"'), "Must render tab-btn-wallets button");
    assert.ok(html.includes('id="tab-wallets-count"'), "Must render tab-wallets-count badge");

    // Wallets panel
    assert.ok(html.includes('id="panel-wallets"'), "Must render panel-wallets section");
    assert.ok(html.includes('id="wallet-table-body"'), "Must render wallet-table-body");
    assert.ok(html.includes('id="search-wallet-input"'), "Must render search-wallet-input");

    // Ledger & Adjust modals
    assert.ok(html.includes('id="modal-wallet-ledger"'), "Must render modal-wallet-ledger");
    assert.ok(html.includes('id="modal-adjust-wallet"'), "Must render modal-adjust-wallet");
    assert.ok(html.includes('id="btn-confirm-adjust"'), "Must render btn-confirm-adjust");
  });

  test("5. Admin Payments JS: Controller wires Wallets and Ledger actions", () => {
    const jsPath = path.join(rootDir, "public/admin/assets/js/payments.js");
    const js = fs.readFileSync(jsPath, "utf8");

    assert.ok(js.includes("async function loadWallets"), "Must implement loadWallets");
    assert.ok(js.includes("async function openLedgerModal"), "Must implement openLedgerModal");
    assert.ok(js.includes("function openAdjustModal"), "Must implement openAdjustModal");
    assert.ok(js.includes("async function handleConfirmAdjust"), "Must implement handleConfirmAdjust");
  });

  test("6. End-to-End Financial Ledger: Admin manual wallet credit & debit reflects atomically", async () => {
    // Tạo ví cho khách hàng test
    const wallet = await WalletRepository.findOrCreateWallet(db, "usr_cust_test");
    assert.equal(wallet.balance, 0);

    // 1. Admin cộng 250,000 VND
    const creditRes = await AdminWalletService.adjustBalance(db, {
      walletId: wallet.id,
      action: "credit",
      amount: 250000,
      reason: "Cộng tiền khuyến mãi sự kiện tri ân",
      externalRef: "PROMO-ZEVX-2026",
      adminUserId: "usr_admin_test",
    });

    assert.equal(creditRes.newBalance, 250000);
    assert.equal(creditRes.deltaAmount, 250000);
    assert.equal(creditRes.action, "credit");

    // 2. Admin trừ 50,000 VND
    const debitRes = await AdminWalletService.adjustBalance(db, {
      walletId: wallet.id,
      action: "debit",
      amount: 50000,
      reason: "Trừ phí dịch vụ theo yêu cầu khách",
      externalRef: "FEE-001",
      adminUserId: "usr_admin_test",
    });

    assert.equal(debitRes.newBalance, 200000);
    assert.equal(debitRes.deltaAmount, -50000);
    assert.equal(debitRes.action, "debit");

    // 3. Tra cứu chi tiết ví và toàn bộ sổ cái
    const details = await AdminWalletService.getWalletDetails(db, wallet.id);
    assert.equal(details.wallet.balance, 200000);
    assert.equal(details.ledger.length, 2);
    assert.equal(details.ledger[0].balance_after, 200000); // Mới nhất lên đầu
    assert.equal(details.ledger[1].balance_after, 250000);
  });

  test("7. Admin API Contract Parity: Users, Orders, Products lists return both items and domain-specific keys", async () => {
    // 1. Users list
    const usersRes = await AdminUsersService.listUsers(db);
    assert.ok(Array.isArray(usersRes.items), "usersRes.items must be an array");
    assert.ok(Array.isArray(usersRes.users), "usersRes.users must be an array for users.js compatibility");
    assert.equal(usersRes.items, usersRes.users);
    assert.equal(typeof usersRes.total, "number");

    // 2. Orders list
    const ordersRes = await AdminOrdersService.listOrders(db);
    assert.ok(Array.isArray(ordersRes.items), "ordersRes.items must be an array");
    assert.ok(Array.isArray(ordersRes.orders), "ordersRes.orders must be an array for orders.js compatibility");
    assert.equal(ordersRes.items, ordersRes.orders);
    assert.equal(typeof ordersRes.total, "number");

    // 3. Products list
    const productsRes = await AdminProductsService.listProducts(db);
    assert.ok(Array.isArray(productsRes.items), "productsRes.items must be an array");
    assert.ok(Array.isArray(productsRes.products), "productsRes.products must be an array for products.js compatibility");
    assert.equal(productsRes.items, productsRes.products);
    assert.equal(typeof productsRes.total, "number");
  });

  test("8. Admin Frontend Scripts Data Unpacking: Resilient to both object envelopes and direct array responses", () => {
    const usersJs = fs.readFileSync(path.join(rootDir, "public/admin/assets/js/users.js"), "utf8");
    assert.ok(usersJs.includes("res?.data?.users || res?.data?.items"), "users.js must fallback gracefully to items");

    const ordersJs = fs.readFileSync(path.join(rootDir, "public/admin/assets/js/orders.js"), "utf8");
    assert.ok(ordersJs.includes("res?.data?.orders || res?.data?.items"), "orders.js must fallback gracefully to items");

    const productsJs = fs.readFileSync(path.join(rootDir, "public/admin/assets/js/products.js"), "utf8");
    assert.ok(productsJs.includes("res?.data?.products || res?.data?.items"), "products.js must fallback gracefully to items");

    const bannersJs = fs.readFileSync(path.join(rootDir, "public/admin/assets/js/banners.js"), "utf8");
    assert.ok(bannersJs.includes("Array.isArray(res?.data)"), "banners.js must handle array response");

    const categoriesJs = fs.readFileSync(path.join(rootDir, "public/admin/assets/js/categories.js"), "utf8");
    assert.ok(categoriesJs.includes("Array.isArray(res?.data)"), "categories.js must handle array response");
  });

  test("9. AdminWalletService.listWallets: Lists users even before wallet initialization", async () => {
    // usr_admin_test has no wallet created yet in beforeEach
    const listRes = await AdminWalletService.listWallets(db, { search: "admin" });
    assert.ok(listRes.items.length >= 1, "Must list admin user in wallet management");
    const adminWalletItem = listRes.items.find((i) => i.user_id === "usr_admin_test");
    assert.ok(adminWalletItem, "Must contain usr_admin_test");
    assert.equal(adminWalletItem.balance, 0, "Initial balance must be 0");
  });

  test("10. AdminWalletService.adjustBalance: Supports userId directly and auto-creates wallet", async () => {
    // usr_admin_test has no wallet row yet. Adjust by userId directly!
    const creditRes = await AdminWalletService.adjustBalance(db, {
      walletId: "usr_admin_test", // passing userId
      action: "credit",
      amount: 150000,
      reason: "Thưởng nhân viên xuất sắc",
      externalRef: "BONUS-001",
      adminUserId: "usr_admin_test",
    });

    assert.equal(creditRes.newBalance, 150000);
    assert.equal(creditRes.action, "credit");

    // Debit by userId directly
    const debitRes = await AdminWalletService.adjustBalance(db, {
      walletId: "usr_admin_test",
      action: "debit",
      amount: 50000,
      reason: "Trừ tạm ứng",
      externalRef: "ADV-001",
      adminUserId: "usr_admin_test",
    });

    assert.equal(debitRes.newBalance, 100000);

    // Get wallet details by userId
    const details = await AdminWalletService.getWalletDetails(db, "usr_admin_test");
    assert.equal(details.wallet.balance, 100000);
    assert.equal(details.ledger.length, 2);

    // Admin thường bị từ chối điều chỉnh ví
    await assert.rejects(
      async () => {
        await AdminWalletService.adjustBalance(db, {
          walletId: "usr_admin_test",
          action: "credit",
          amount: 50000,
          reason: "Thử cộng ví trái thẩm quyền",
          adminUserId: "usr_regular_admin_test",
        });
      },
      /Chỉ Super Admin|Forbidden|quyền/i
    );
  });

  test("11. Frontend Wallet UI Integrations: Admin Users modal and Order Success instant pay banner", () => {
    // 1. Admin Users HTML has modal-user-wallet
    const usersHtml = fs.readFileSync(path.join(rootDir, "public/admin/users/index.html"), "utf8");
    assert.ok(usersHtml.includes('id="modal-user-wallet"'), "Admin users must have modal-user-wallet");
    assert.ok(usersHtml.includes('id="wallet-action-select"'), "Must have action select (credit/debit)");

    // 2. Admin Users JS has .btn-manage-wallet
    const usersJs = fs.readFileSync(path.join(rootDir, "public/admin/assets/js/users.js"), "utf8");
    assert.ok(usersJs.includes("btn-manage-wallet"), "Admin users must wire up .btn-manage-wallet");
    assert.ok(usersJs.includes("/adjust"), "Admin users must call wallet adjust API");

    // 3. Order Success JS has instant wallet payment
    const orderSuccessJs = fs.readFileSync(path.join(rootDir, "public/assets/js/order-success.js"), "utf8");
    assert.ok(orderSuccessJs.includes("wallet-instant-pay-banner"), "Order success must have wallet pay banner");
    assert.ok(orderSuccessJs.includes("payOrderWithWallet"), "Order success must trigger payOrderWithWallet");

    // 4. Strict CSP check
    assert.equal((usersJs.match(/style=["'][^"']*["']/g) || []).length, 0, "users.js must have 0 inline styles");
    assert.equal((orderSuccessJs.match(/style=["'][^"']*["']/g) || []).length, 0, "order-success.js must have 0 inline styles");
  });
});
