/**
 * Tests for Real Admin User Management & RBAC Permissions
 * Verifies that User Management, Status Lock/Unlock, Role Assignment, and Wallet Integrations
 * work against real D1 database records without mock/fake behavior.
 */

import { describe, test, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

import { AdminUsersService } from "../src/services/admin/users.service.js";
import { AdminWalletService } from "../src/services/admin/wallet.service.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");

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

describe("Admin User Management & RBAC Real Integration Suite", () => {
  let db;
  let superAdmin;
  let regularAdmin;
  let testCustomer;

  before(async () => {
    db = createMockD1();

    // 1. Create a super_admin user
    superAdmin = {
      id: "usr_super_admin_test",
      username: "superadmin_test",
      email: "superadmin@zevx.store",
      full_name: "Super Admin Tester",
      role: "super_admin",
      status: "active",
      password_hash: "dummy_hash",
    };
    await db.prepare(
      "INSERT OR REPLACE INTO users (id, username, email, full_name, role, status, password_hash) VALUES (?, ?, ?, ?, ?, ?, ?);"
    ).bind(superAdmin.id, superAdmin.username, superAdmin.email, superAdmin.full_name, superAdmin.role, superAdmin.status, superAdmin.password_hash).run();

    // 2. Create a regular admin user
    regularAdmin = {
      id: "usr_reg_admin_test",
      username: "regadmin_test",
      email: "regadmin@zevx.store",
      full_name: "Regular Admin Tester",
      role: "admin",
      status: "active",
      password_hash: "dummy_hash",
    };
    await db.prepare(
      "INSERT OR REPLACE INTO users (id, username, email, full_name, role, status, password_hash) VALUES (?, ?, ?, ?, ?, ?, ?);"
    ).bind(regularAdmin.id, regularAdmin.username, regularAdmin.email, regularAdmin.full_name, regularAdmin.role, regularAdmin.status, regularAdmin.password_hash).run();

    // 3. Create a test customer
    testCustomer = {
      id: "usr_cust_test_01",
      username: "customer_test01",
      email: "cust01@zevx.store",
      full_name: "Customer Tester 01",
      role: "customer",
      status: "active",
      password_hash: "dummy_hash",
    };
    await db.prepare(
      "INSERT OR REPLACE INTO users (id, username, email, full_name, role, status, password_hash) VALUES (?, ?, ?, ?, ?, ?, ?);"
    ).bind(testCustomer.id, testCustomer.username, testCustomer.email, testCustomer.full_name, testCustomer.role, testCustomer.status, testCustomer.password_hash).run();
  });

  test("1. AdminUsersService.listUsers returns real users with pagination and search", async () => {
    const res = await AdminUsersService.listUsers(db, { page: 1, limit: 10 });
    assert.ok(res.total >= 3, "Total users should be at least 3");
    assert.ok(Array.isArray(res.items));

    // Search by username
    const searchRes = await AdminUsersService.listUsers(db, { search: "customer_test01" });
    assert.equal(searchRes.items.length, 1);
    assert.equal(searchRes.items[0].username, "customer_test01");
  });

  test("2. User status locking: converts suspended to banned and updates D1 status", async () => {
    // Lock user
    const updated = await AdminUsersService.setUserStatus(db, {
      targetUserId: testCustomer.id,
      status: "suspended",
      reason: "Tạm khóa do vi phạm",
      adminUser: superAdmin,
    });
    assert.equal(updated.status, "banned", "Status should be saved as banned in D1");

    // Filter by status=suspended should return the locked user
    const listSuspended = await AdminUsersService.listUsers(db, { status: "suspended" });
    const foundSuspended = listSuspended.items.find((u) => u.id === testCustomer.id);
    assert.ok(foundSuspended, "Filtering by status=suspended must return the banned user");

    // Filter by status=banned should also return the locked user
    const listBanned = await AdminUsersService.listUsers(db, { status: "banned" });
    const foundBanned = listBanned.items.find((u) => u.id === testCustomer.id);
    assert.ok(foundBanned, "Filtering by status=banned must return the banned user");

    // Unlock user back to active
    const unlocked = await AdminUsersService.setUserStatus(db, {
      targetUserId: testCustomer.id,
      status: "active",
      reason: "Mở khóa tài khoản",
      adminUser: superAdmin,
    });
    assert.equal(unlocked.status, "active", "Status should be restored to active");
  });

  test("3. AdminUsersService.getUserDetail returns wallet and total spent safely", async () => {
    const detail = await AdminUsersService.getUserDetail(db, testCustomer.id);
    assert.equal(detail.id, testCustomer.id);
    assert.equal(detail.username, "customer_test01");
    assert.ok(detail.wallet, "Must include wallet object");
    assert.equal(typeof detail.wallet.balance, "number");
    assert.equal(typeof detail.total_spent, "number");
    assert.equal(typeof detail.total_orders, "number");
  });

  test("4. Super Admin role modification and regular admin forbidden check", async () => {
    // Regular admin trying to change role throws ForbiddenError
    await assert.rejects(
      async () => {
        await AdminUsersService.setUserRole(db, {
          targetUserId: testCustomer.id,
          role: "admin",
          adminUser: regularAdmin,
        });
      },
      (err) => err.status === 403 || err.name === "ForbiddenError"
    );

    // Super admin changes customer to admin
    const promoted = await AdminUsersService.setUserRole(db, {
      targetUserId: testCustomer.id,
      role: "admin",
      adminUser: superAdmin,
    });
    assert.equal(promoted.role, "admin");

    // Revert back to customer
    const reverted = await AdminUsersService.setUserRole(db, {
      targetUserId: testCustomer.id,
      role: "customer",
      adminUser: superAdmin,
    });
    assert.equal(reverted.role, "customer");
  });

  test("5. Self-protection: Admin cannot lock or change their own role", async () => {
    // Self lock attempt
    await assert.rejects(
      async () => {
        await AdminUsersService.setUserStatus(db, {
          targetUserId: superAdmin.id,
          status: "banned",
          reason: "Self lock",
          adminUser: superAdmin,
        });
      },
      (err) => err.status === 403 || err.name === "ForbiddenError"
    );

    // Self role change attempt (either ValidationError for last super admin or ForbiddenError for self change)
    await assert.rejects(
      async () => {
        await AdminUsersService.setUserRole(db, {
          targetUserId: superAdmin.id,
          role: "customer",
          adminUser: superAdmin,
        });
      },
      (err) => err.status === 400 || err.status === 403 || err.name === "ValidationError" || err.name === "ForbiddenError"
    );
  });

  test("6. Frontend HTML & JS integrity: 0 inline styles and user detail modal presence", () => {
    const html = fs.readFileSync(path.join(rootDir, "public/admin/users/index.html"), "utf8");
    const js = fs.readFileSync(path.join(rootDir, "public/admin/assets/js/users.js"), "utf8");

    // Check modal-user-detail
    assert.ok(html.includes('id="modal-user-detail"'), "Admin users HTML must have modal-user-detail");
    assert.ok(html.includes('id="btn-detail-manage-wallet"'), "Must have quick jump button to wallet modal");

    // Check status filter options
    assert.ok(html.includes('value="banned"'), "Filter status must include banned option");
    assert.ok(html.includes('value="inactive"'), "Filter status must include inactive option");

    // Check users.js features
    assert.ok(js.includes("btn-view-detail"), "users.js must handle .btn-view-detail");
    assert.ok(js.includes("btn-toggle-status"), "users.js must handle .btn-toggle-status");
    assert.ok(js.includes("btn-change-role"), "users.js must handle .btn-change-role");
    assert.ok(js.includes("btn-manage-wallet"), "users.js must handle .btn-manage-wallet");

    // Strict CSP check
    const inlineStylesHtml = html.match(/style=["'][^"']*["']/g) || [];
    const inlineStylesJs = js.match(/style=["'][^"']*["']/g) || [];
    assert.equal(inlineStylesHtml.length, 0, "public/admin/users/index.html must have 0 inline style attributes");
    assert.equal(inlineStylesJs.length, 0, "public/admin/assets/js/users.js must have 0 inline style attributes");
  });
});
