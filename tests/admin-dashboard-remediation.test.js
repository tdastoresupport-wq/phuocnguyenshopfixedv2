import { describe, test, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

// Services & Health Checkers
import {
  checkDatabaseHealth,
  checkDatabaseSchemaHealth,
  checkOperationalHealth,
  REQUIRED_SCHEMA_TABLES,
  CRITICAL_SCHEMA_COLUMNS,
  CRITICAL_SCHEMA_INDEXES,
  CRITICAL_SCHEMA_TRIGGERS,
  KNOWN_MIGRATIONS,
} from "../src/lib/database-health.js";
import { AdminDashboardService } from "../src/services/admin/dashboard.service.js";
import { AdminNetResetService } from "../src/services/admin/net-reset.service.js";
import { OrderService } from "../src/services/order.service.js";
import { AdminOrdersService } from "../src/services/admin/orders.service.js";
import { AdminKeyInventoryService } from "../src/services/admin/key-inventory.service.js";
import { AdminBlindBoxService } from "../src/services/admin/blindbox.service.js";
import { generateId, sha256 } from "../src/lib/crypto.js";
import {
  ForbiddenError,
  ServiceUnavailableError,
} from "../src/lib/errors.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");

const TEST_SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

function createMockD1(maxMigrationNumber = 27) {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");

  const migrationsDir = path.join(rootDir, "migrations");
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .slice(0, maxMigrationNumber);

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

describe("Admin Dashboard & Database Forensic Remediation Suite", () => {
  describe("1. Database Schema Health Check Verification", () => {
    test("1.1. Full migrations (0001 - 0027) applied -> Schema is healthy and ready", async () => {
      const db = createMockD1(27);
      const env = { DB: db };

      const health = await checkDatabaseSchemaHealth(env);
      assert.equal(health.ok, true);
      assert.equal(health.state, "ready");
      assert.equal(health.missingTables.length, 0);
      assert.equal(health.missingColumns.length, 0);
      assert.equal(health.missingIndexes.length, 0);
      assert.equal(health.missingTriggers.length, 0);
      assert.equal(health.missingMigrations.length, 0);
      assert.equal(health.migrationCommand, null);
    });

    test("1.2. Missing Migration 0019 (0001 - 0018 only) -> Schema accurately reports 0019 missing", async () => {
      const db = createMockD1(18); // Only migrations 1-18
      const env = { DB: db };

      const health = await checkDatabaseSchemaHealth(env);
      assert.equal(health.ok, false);
      assert.equal(health.state, "schema_not_ready");
      assert.equal(health.reason, "MISSING_MIGRATIONS_OR_SCHEMA");
      assert.ok(health.missingMigrations.includes("0019_automatic_key_inventory_and_net_reset.sql"));
      assert.ok(health.missingTables.includes("dashboard_net_resets"));
      assert.ok(health.missingTables.includes("product_key_inventory"));
      assert.ok(health.missingTables.includes("product_blindbox_items"));
      assert.ok(health.missingColumns.includes("orders.paid_at"));
      assert.ok(health.missingColumns.includes("products.delivery_mode"));
      assert.match(health.migrationCommand, /npx wrangler d1 migrations apply/);
    });

    test("1.3. Missing critical table -> Schema check detects missing table immediately", async () => {
      const db = createMockD1(27);
      db.rawDb.exec("DROP TABLE announcements;");
      const env = { DB: db };

      const health = await checkDatabaseSchemaHealth(env);
      assert.equal(health.ok, false);
      assert.ok(health.missingTables.includes("announcements"));
    });

    test("1.4. Database outage / missing binding -> Fail-closed error response", async () => {
      const health = await checkDatabaseSchemaHealth({});
      assert.equal(health.ok, false);
      assert.equal(health.state, "not_configured");
      assert.equal(health.reason, "D1_BINDING_MISSING");
      assert.ok(health.missingTables.length > 0);
    });

    test("1.5. Missing Migrations 0023-0027 (0001 - 0022 only) -> Schema accurately reports 0023-0027 missing", async () => {
      const db = createMockD1(22);
      const env = { DB: db };

      const health = await checkDatabaseSchemaHealth(env);
      assert.equal(health.ok, false);
      assert.equal(health.state, "schema_not_ready");
      assert.equal(health.reason, "MISSING_MIGRATIONS_OR_SCHEMA");
      for (const mig of [
        "0023_security_events.sql",
        "0024_security_center.sql",
        "0025_order_fulfillment_jobs.sql",
        "0026_waf_enforcement_verification.sql",
        "0027_abuse_control_rate_limit_challenge.sql",
      ]) {
        assert.ok(health.missingMigrations.includes(mig), `Expected missing migration ${mig}`);
      }
    });
  });

  describe("2. Dashboard Resilience & Data Fidelity (With vs Without 0019)", () => {
    let superAdmin;
    let customerUser;

    async function seedBaseData(db) {
      const pwHash = await sha256("AdminSecret123!");
      superAdmin = {
        id: "usr_superadmin",
        username: "superadmin",
        email: "superadmin@zevx.store",
        role: "super_admin",
        status: "active",
        password_hash: pwHash,
        full_name: "Super Administrator",
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      await db.prepare(
        "INSERT INTO users (id, username, email, role, status, password_hash, full_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?);"
      ).bind(
        superAdmin.id, superAdmin.username, superAdmin.email, superAdmin.role,
        superAdmin.status, superAdmin.password_hash, superAdmin.full_name,
        superAdmin.created_at, superAdmin.updated_at
      ).run();

      customerUser = {
        id: "usr_customer1",
        username: "customer1",
        email: "customer1@gmail.com",
        role: "customer",
        status: "active",
        password_hash: pwHash,
        full_name: "Customer One",
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      await db.prepare(
        "INSERT INTO users (id, username, email, role, status, password_hash, full_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?);"
      ).bind(
        customerUser.id, customerUser.username, customerUser.email, customerUser.role,
        customerUser.status, customerUser.password_hash, customerUser.full_name,
        customerUser.created_at, customerUser.updated_at
      ).run();

      // Seed Category
      await db.prepare(
        "INSERT INTO categories (id, name, slug, description, sort_order) VALUES ('cat_digital', 'Digital Items', 'digital', 'Digital goods', 1);"
      ).run();

      // Seed Product
      await db.prepare(
        "INSERT INTO products (id, category_id, sku, name, slug, price, stock_quantity, status, created_at, updated_at) VALUES ('prod_static1', 'cat_digital', 'SKU-LIC-001', 'Premium License', 'premium-license', 200000, 50, 'active', datetime('now'), datetime('now'));"
      ).run();

      // Seed 2 Orders: 1 paid, 1 unpaid
      const order1Id = "ord_test_01";
      await db.prepare(`
        INSERT INTO orders (id, order_code, user_id, customer_name, customer_email, subtotal, discount_amount, total_amount, payment_status, order_status, created_at, updated_at)
        VALUES (?, 'ZV-ORD-01', ?, 'Customer One', 'customer1@gmail.com', 200000, 0, 200000, 'paid', 'completed', datetime('now', '-2 hours'), datetime('now', '-2 hours'));
      `).bind(order1Id, customerUser.id).run();

      await db.prepare(`
        INSERT INTO order_items (id, order_id, product_id, product_name_snapshot, product_sku_snapshot, unit_price, quantity, total_price)
        VALUES ('oi_01', ?, 'prod_static1', 'Premium License', 'SKU-LIC-001', 200000, 1, 200000);
      `).bind(order1Id).run();

      const order2Id = "ord_test_02";
      await db.prepare(`
        INSERT INTO orders (id, order_code, user_id, customer_name, customer_email, subtotal, discount_amount, total_amount, payment_status, order_status, created_at, updated_at)
        VALUES (?, 'ZV-ORD-02', ?, 'Customer One', 'customer1@gmail.com', 400000, 0, 400000, 'unpaid', 'pending', datetime('now', '-1 hour'), datetime('now', '-1 hour'));
      `).bind(order2Id, customerUser.id).run();
    }

    test("2.1. Incomplete Schema (Migration 0019 missing) -> Dashboard data loads gracefully without 503 crash", async () => {
      const db = createMockD1(18); // Only migrations 1-18
      await seedBaseData(db);

      const data = await AdminDashboardService.getDashboardData(db);

      // Schema status accurately informs the frontend that migration 0019 is missing
      assert.equal(data.schema_status.healthy, false);
      assert.ok(data.schema_status.missing_migrations.includes("0019_automatic_key_inventory_and_net_reset.sql"));
      assert.ok(data.schema_status.migration_command.includes("migrations apply"));

      // Base KPIs load real D1 data without being swallowed into zero
      assert.equal(data.kpis.totalOrders, 2);
      assert.equal(data.kpis.paidOrders, 1);
      assert.equal(data.kpis.grossPaidSales, 200000);
      assert.equal(data.kpis.netRevenue, 200000);
      assert.equal(data.kpis.totalCustomers, 1);
      assert.equal(data.kpis.activeProducts, 1);

      // Net reset is safely disabled with clear reason
      assert.equal(data.kpis.net_reset_available, false);
      assert.ok(data.kpis.net_reset_disabled_reason);

      // Recent orders loads real D1 orders!
      assert.equal(data.recent_orders.length, 2);
      assert.equal(data.recent_orders[0].order_code, "ZV-ORD-02");
      assert.equal(data.recent_orders[1].order_code, "ZV-ORD-01");

      // Best sellers loads real product sales!
      assert.equal(data.best_sellers.length, 1);
      assert.equal(data.best_sellers[0].total_sold, 1);
      assert.equal(data.best_sellers[0].total_revenue, 200000);
      assert.equal(data.best_sellers[0].stock_quantity, 50);
    });

    test("2.2. Complete Schema (Migration 0019 applied) -> Real stock reflects physical key inventory", async () => {
      const db = createMockD1(27);
      await seedBaseData(db);

      // Update static product delivery mode to key_pool
      await db.prepare(
        "UPDATE products SET delivery_mode = 'key_pool' WHERE id = 'prod_static1';"
      ).run();

      // Bulk import 5 keys for prod_static1
      const keysText = "KEY-TEST-001\nKEY-TEST-002\nKEY-TEST-003\nKEY-TEST-004\nKEY-TEST-005";
      await AdminKeyInventoryService.importKeys(db, {
        productId: "prod_static1",
        rawText: keysText,
        adminUserId: superAdmin.id,
        env: { DB: db, KEY_ENCRYPTION_KEY: TEST_SECRET },
      });

      const data = await AdminDashboardService.getDashboardData(db);

      // Schema status is healthy
      assert.equal(data.schema_status.healthy, true);
      assert.equal(data.schema_status.missing_migrations.length, 0);

      // Net reset is available
      assert.equal(data.kpis.net_reset_available, true);
      assert.equal(data.kpis.net_reset_disabled_reason, null);

      // Top selling products shows REAL available stock from product_key_inventory (5 keys)
      assert.equal(data.best_sellers.length, 1);
      const topProduct = data.best_sellers[0];
      assert.equal(topProduct.delivery_mode, "key_pool");
      assert.equal(topProduct.stock_quantity, 5); // NOT the stale manual stock 50!
      assert.equal(topProduct.real_stock, 5);
    });
  });

  describe("3. Net Reset Safety Guard & RBAC Invariants", () => {
    test("3.1. Net reset fails closed when migration 0019 is missing (table does not exist)", async () => {
      const db = createMockD1(18); // Table dashboard_net_resets does not exist
      const superAdminUser = { id: "usr_super", role: "super_admin" };

      await assert.rejects(
        async () => {
          await AdminNetResetService.performNetReset(db, {
            adminUser: superAdminUser,
            reason: "Early reset attempt",
            idempotencyKey: "attempt_no_0019",
          });
        },
        (err) => err instanceof ServiceUnavailableError && err.code === "SCHEMA_NOT_READY"
      );
    });

    test("3.2. Regular admin (role != super_admin) is rejected with ForbiddenError (403)", async () => {
      const db = createMockD1(27);
      const regularAdminUser = { id: "usr_reg", role: "admin" };

      await assert.rejects(
        async () => {
          await AdminNetResetService.performNetReset(db, {
            adminUser: regularAdminUser,
            reason: "Unauthorized reset",
            idempotencyKey: "attempt_admin_role",
          });
        },
        (err) => err instanceof ForbiddenError && err.code === "FORBIDDEN"
      );
    });
  });

  describe("4. Admin Dashboard UI & Diagnostic Template Assets", () => {
    test("4.1. public/admin/index.html includes diagnostic banner container & logical action order", () => {
      const htmlPath = path.join(rootDir, "public", "admin", "index.html");
      const html = fs.readFileSync(htmlPath, "utf8");

      // Must have diagnostic banner container
      assert.match(html, /id="admin-diagnostic-banner-container"/);

      // Net reset button must NOT have hardcoded (0đ) text
      assert.doesNotMatch(html, />Đặt lại Net \(0đ\)</);
      assert.match(html, /id="btn-open-net-reset"[^>]*>Đặt lại Net</);

      // Actions must include refresh button
      assert.match(html, /id="btn-refresh-dashboard"/);
    });

    test("4.2. public/admin/assets/css/admin.css contains diagnostic banner & skeleton styles", () => {
      const cssPath = path.join(rootDir, "public", "admin", "assets", "css", "admin.css");
      const css = fs.readFileSync(cssPath, "utf8");

      assert.match(css, /\.admin-diagnostic-banner/);
      assert.match(css, /\.kpi-skeleton-pulse/);
      assert.match(css, /\.btn-guard-disabled/);
      assert.match(css, /\.stat-card-net/);
    });
  });
});
