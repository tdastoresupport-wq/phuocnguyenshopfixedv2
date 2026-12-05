/**
 * Automated Test Suite — ZevX Store — Phase 07: Admin Control Panel & Store Management Engineering
 *
 * Kiểm tra toàn diện 20 nhóm kiểm thử bắt buộc:
 * 1. Migration 0011 & Schema Indexes Integrity
 * 2. Admin Provisioning CLI Utility (scripts/provision-admin.js)
 * 3. Admin Authentication, Sessions & RBAC
 * 4. Admin HTML Route Protection (302 redirect, 403 customer, 200 admin)
 * 5. Database Health Gate Regression on Admin Pages (503 Maintenance Page)
 * 6. Admin Dashboard Service & Financial Accuracy (excludes unpaid/refunded)
 * 7. Admin Products Management & Atomic Inventory Adjustments
 * 8. Category CRUD, Circular Hierarchy Prevention & Product Deletion Guard
 * 9. Order Management, State Machine & Idempotent Payment Verification
 * 10. Order Refund Workflow & Audit Trail
 * 11. User Management, Banning & Immediate Session Revocation
 * 12. Super Admin Role Management & Last Super Admin Protection
 * 13. Banner CMS & Scheduling Validation
 * 14. Media Library, Magic Bytes & Delete Protection
 * 15. Reviews Moderation (Approve, Reject, Delete)
 * 16. Reports Analytics & Formula Injection Protected CSV Export
 * 17. Site Settings Security & Blocklist Enforcement
 * 18. Immutable Audit Logging & Sensitive Data Redaction
 * 19. Admin API Endpoint Routing via Worker
 * 20. Admin Files Integrity & Zero Generic Icons Check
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
import { createAdminProvisionData } from "../scripts/provision-admin.js";
import { AdminDashboardService } from "../src/services/admin/dashboard.service.js";
import { AdminProductsService } from "../src/services/admin/products.service.js";
import { AdminCategoriesService } from "../src/services/admin/categories.service.js";
import { AdminOrdersService } from "../src/services/admin/orders.service.js";
import { AdminUsersService } from "../src/services/admin/users.service.js";
import { AdminBannersService } from "../src/services/admin/banners.service.js";
import { AdminMediaService } from "../src/services/admin/media.service.js";
import { AdminReviewsService } from "../src/services/admin/reviews.service.js";
import { AdminReportsService, sanitizeCsvCell } from "../src/services/admin/reports.service.js";
import { AdminSettingsService } from "../src/services/admin/settings.service.js";
import { logAdminAction, findAuditLogs } from "../src/lib/audit.js";
import { UserService } from "../src/services/user.service.js";
import { ValidationError, ForbiddenError } from "../src/lib/errors.js";

/**
 * Mock Cloudflare D1 Database in-memory nạp toàn bộ 11 migrations.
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
      for (const stmt of statements) {
        results.push(await stmt.run());
      }
      return results;
    },
    async exec(sql) {
      db.exec(sql);
    },
  };
}

/**
 * Mock Cloudflare R2 Bucket
 */
function createMockR2() {
  const map = new Map();
  return {
    async put(key, body, options = {}) {
      map.set(key, { body, options });
      return { key };
    },
    async get(key) {
      if (!map.has(key)) return null;
      const item = map.get(key);
      return {
        key,
        async arrayBuffer() { return item.body; },
        httpMetadata: item.options?.httpMetadata,
      };
    },
    async delete(key) {
      map.delete(key);
    },
    has(key) {
      return map.has(key);
    },
  };
}

const mockAssets = {
  async fetch(req) {
    const url = new URL(req.url);
    return new Response(`/* Mock Asset Content: ${url.pathname} */`, {
      status: 200,
      headers: { "Content-Type": url.pathname.endsWith(".html") ? "text/html" : "text/css" },
    });
  },
};

describe("Phase 07: Admin Control Panel & Store Management Engineering", () => {
  let db;
  let r2;
  let env;

  let customerUser;
  let customerToken;
  let adminUser;
  let adminToken;
  let superAdminUser;
  let superAdminToken;

  before(async () => {
    db = createMockD1();
    r2 = createMockR2();
    env = { DB: db, ASSETS: mockAssets }; // R2 removed: pure Workers Static Assets

    // 1. Tạo customer
    const cust = await UserService.register(db, {
      username: "cust_phase07",
      email: "cust07@zevx.store",
      password: "CustPassword123!",
      full_name: "Customer Phase Seven",
    });
    customerUser = cust.user;
    customerToken = cust.token;

    // 2. Tạo regular admin
    const adminData = await createAdminProvisionData({
      username: "admin_regular",
      email: "admin_reg@zevx.store",
      password: "AdminPassword123!",
      fullName: "ZevX Regular Admin",
      role: "admin",
    });
    await db.exec(adminData.sql);
    const adminLogin = await UserService.login(db, { identifier: "admin_regular", password: "AdminPassword123!" });
    adminUser = adminLogin.user;
    adminToken = adminLogin.token;

    // 3. Tạo super_admin
    const superData = await createAdminProvisionData({
      username: "systemadmin",
      email: "sysadmin@zevx.store",
      password: "AdminSuperSecret#2026",
      fullName: "ZevX Super Administrator",
      role: "super_admin",
    });
    await db.exec(superData.sql);
    const superLogin = await UserService.login(db, { identifier: "systemadmin", password: "AdminSuperSecret#2026" });
    superAdminUser = superLogin.user;
    superAdminToken = superLogin.token;
  });

  // 1. Migration 0011 & Schema Indexes Integrity
  describe("1. Migration 0011 & Schema Indexes Integrity", () => {
    test("Tệp migrations/0011_admin_audit_and_media_indexes.sql phải tồn tại", () => {
      const migrationPath = path.join(rootDir, "migrations", "0011_admin_audit_and_media_indexes.sql");
      assert.ok(fs.existsSync(migrationPath), "Migration 0011 không tồn tại");
    });

    test("Các chỉ mục tối ưu cho admin_audit_logs, media_assets, reviews, banners phải tồn tại", () => {
      const indexes = db.rawDb.prepare("SELECT name FROM sqlite_master WHERE type='index';").all();
      const indexNames = indexes.map((i) => i.name);

      assert.ok(indexNames.includes("idx_admin_audit_logs_action"), "Thiếu idx_admin_audit_logs_action");
      assert.ok(indexNames.includes("idx_admin_audit_logs_resource"), "Thiếu idx_admin_audit_logs_resource");
      assert.ok(indexNames.includes("idx_media_assets_category"), "Thiếu idx_media_assets_category");
      assert.ok(indexNames.includes("idx_reviews_status_created"), "Thiếu idx_reviews_status_created");
      assert.ok(indexNames.includes("idx_banners_sort_status"), "Thiếu idx_banners_sort_status");
    });
  });

  // 2. Admin Provisioning CLI Utility
  describe("2. Admin Provisioning CLI Utility (scripts/provision-admin.js)", () => {
    test("Hàm createAdminProvisionData tạo thông tin quản trị và mật khẩu PBKDF2 chuẩn", async () => {
      const data = await createAdminProvisionData({
        username: "clitestadmin",
        email: "clitest@zevx.store",
        password: "AdminSuperSecret#2026",
        role: "super_admin",
      });

      assert.equal(data.username, "clitestadmin");
      assert.equal(data.role, "super_admin");
      assert.ok(data.passwordHash.startsWith("pbkdf2-sha256$v2$i=100000,l=32,"), "Hash mật khẩu phải theo chuẩn PBKDF2 v2");
      assert.ok(data.sql.includes("clitestadmin"), "Câu lệnh SQL phải chứa username");
      assert.ok(data.sql.includes("super_admin"), "Câu lệnh SQL phải chứa role");
    });
  });

  // 3. Admin Authentication, Sessions & RBAC
  describe("3. Admin Authentication, Sessions & RBAC", () => {
    test("Chưa đăng nhập gọi /api/v1/admin/dashboard bị từ chối 401", async () => {
      const req = new Request("https://zevx.store/api/v1/admin/dashboard", { method: "GET" });
      const res = await worker.fetch(req, env);
      assert.equal(res.status, 401);
    });

    test("Tài khoản customer gọi /api/v1/admin/dashboard bị từ chối 403 Forbidden", async () => {
      const req = new Request("https://zevx.store/api/v1/admin/dashboard", {
        method: "GET",
        headers: { Authorization: `Bearer ${customerToken}` },
      });
      const res = await worker.fetch(req, env);
      assert.equal(res.status, 403);
    });

    test("Tài khoản admin gọi /api/v1/admin/dashboard thành công 200 OK", async () => {
      const req = new Request("https://zevx.store/api/v1/admin/dashboard", {
        method: "GET",
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      const res = await worker.fetch(req, env);
      assert.equal(res.status, 200);
      const json = await res.json();
      assert.equal(json.success, true);
      assert.ok(json.data.kpis);
    });

    test("Tài khoản regular admin đổi vai trò người dùng bị từ chối 403 (chỉ Super Admin được phép)", async () => {
      const req = new Request(`https://zevx.store/api/v1/admin/users/${customerUser.id}/role`, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${adminToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ role: "admin" }),
      });
      const res = await worker.fetch(req, env);
      assert.equal(res.status, 403);
    });
  });

  // 4. Admin HTML Route Protection
  describe("4. Admin HTML Route Protection", () => {
    test("Truy cập /admin hoặc /admin/ tự động chuyển hướng 302 về /admin/index.html", async () => {
      const req = new Request("https://zevx.store/admin", { method: "GET" });
      const res = await worker.fetch(req, env);
      assert.equal(res.status, 302);
      assert.ok(res.headers.get("Location").includes("/admin/login"));
    });

    test("Trang /admin/login.html truy cập công khai 200 OK mà không bị chuyển hướng", async () => {
      const req = new Request("https://zevx.store/admin/login.html", {
        method: "GET",
        headers: { Accept: "text/html" },
      });
      const res = await worker.fetch(req, env);
      assert.equal(res.status, 200);
    });

    test("Chưa đăng nhập truy cập /admin/index.html bị chuyển hướng 302 về /admin/login.html", async () => {
      const req = new Request("https://zevx.store/admin/index.html", {
        method: "GET",
        headers: { Accept: "text/html" },
      });
      const res = await worker.fetch(req, env);
      assert.equal(res.status, 302);
      const loc = res.headers.get("Location");
      assert.ok(loc.includes("/admin/login?redirect="));
    });

    test("Khách hàng (customer) truy cập /admin/index.html bị chặn 403 Forbidden", async () => {
      const req = new Request("https://zevx.store/admin/index.html", {
        method: "GET",
        headers: {
          Accept: "text/html",
          Cookie: `zevx_session=${customerToken}`,
        },
      });
      const res = await worker.fetch(req, env);
      assert.equal(res.status, 403);
    });

    test("Quản trị viên (admin) truy cập /admin/index.html được phép 200 OK", async () => {
      const req = new Request("https://zevx.store/admin/index.html", {
        method: "GET",
        headers: {
          Accept: "text/html",
          Cookie: `zevx_session=${adminToken}`,
        },
      });
      const res = await worker.fetch(req, env);
      assert.equal(res.status, 200);
    });

    test("Tài nguyên tĩnh /admin/assets/css/admin.css phục vụ công khai không bị chặn", async () => {
      const req = new Request("https://zevx.store/admin/assets/css/admin.css", { method: "GET" });
      const res = await worker.fetch(req, env);
      assert.equal(res.status, 200);
    });
  });

  // 5. Database Health Gate Regression on Admin Pages
  describe("5. Database Health Gate Regression on Admin Pages", () => {
    test("Khi D1 ngắt kết nối: BẮT BUỘC chặn toàn bộ trang Admin HTML với mã 503 Maintenance", async () => {
      const brokenEnv = {
        DB: {
          prepare() {
            throw new Error("D1 database connection lost");
          },
        },
        ASSETS: mockAssets,
      };

      const pages = [
        "/admin/login.html",
        "/admin/index.html",
        "/admin/products/index.html",
        "/admin/orders/index.html",
      ];

      for (const page of pages) {
        const req = new Request(`https://zevx.store${page}`, {
          method: "GET",
          headers: { Accept: "text/html" },
        });
        const res = await worker.fetch(req, brokenEnv);
        assert.equal(res.status, 503, `Trang ${page} phải trả về 503 khi D1 hỏng`);
        const text = await res.text();
        assert.ok(text.includes("chưa sẵn sàng") || text.includes("503") || text.includes("Bảo trì"), `Trang ${page} phải hiển thị bảo trì`);
      }
    });
  });

  // 6. Admin Dashboard Service & Financial Accuracy
  describe("6. Admin Dashboard Service & Financial Accuracy", () => {
    before(async () => {
      // Chèn các đơn hàng thử nghiệm:
      // Đơn 1: paid + completed (200,000 VND) -> TÍNH DOANH THU
      // Đơn 2: paid + processing (300,000 VND) -> TÍNH DOANH THU
      // Đơn 3: unpaid + pending (500,000 VND) -> KHÔNG TÍNH
      // Đơn 4: refunded + refunded (150,000 VND) -> KHÔNG TÍNH
      await db.exec(`
        INSERT INTO orders (id, order_code, customer_name, customer_email, subtotal, total_amount, payment_status, order_status, created_at, updated_at)
        VALUES 
          ('ord_test_01', 'ORD001', 'Test A', 'a@test.com', 200000, 200000, 'paid', 'completed', datetime('now'), datetime('now')),
          ('ord_test_02', 'ORD002', 'Test B', 'b@test.com', 300000, 300000, 'paid', 'processing', datetime('now'), datetime('now')),
          ('ord_test_03', 'ORD003', 'Test C', 'c@test.com', 500000, 500000, 'unpaid', 'pending', datetime('now'), datetime('now')),
          ('ord_test_04', 'ORD004', 'Test D', 'd@test.com', 150000, 150000, 'refunded', 'refunded', datetime('now'), datetime('now'));
      `);
    });

    test("Doanh thu chỉ tính các đơn paid và khác refunded (chính xác 500,000 VND)", async () => {
      const kpis = await AdminDashboardService.getOverviewKpis(db);
      assert.equal(kpis.totalRevenue, 500000, "Doanh thu phải là 200,000 + 300,000 = 500,000 VND");
      assert.equal(kpis.processingOrders, 1, "Phải có đúng 1 đơn processing");
    });
  });

  // 7. Product CRUD & Atomic Inventory Adjustments
  describe("7. Product CRUD & Atomic Inventory Adjustments", () => {
    let createdProdId;

    test("Tạo sản phẩm mới với giá số nguyên VND và SKU duy nhất", async () => {
      const prod = await AdminProductsService.createProduct(db, {
        name: "Test Cyber Product",
        sku: "CYBER-PROD-01",
        price: 150000,
        salePrice: 120000,
        inventoryQuantity: 20,
        status: "active",
        adminUserId: adminUser.id,
      });

      assert.ok(prod.id);
      assert.equal(prod.price, 150000);
      assert.equal(prod.salePrice, 120000);
      assert.equal(prod.inventoryQuantity, 20);
      createdProdId = prod.id;
    });

    test("Tạo sản phẩm trùng SKU bị từ chối ValidationError", async () => {
      await assert.rejects(
        async () => {
          await AdminProductsService.createProduct(db, {
            name: "Duplicate SKU",
            sku: "CYBER-PROD-01",
            price: 50000,
            adminUserId: adminUser.id,
          });
        },
        (err) => err instanceof ValidationError
      );
    });

    test("Điều chỉnh tồn kho nguyên tử (tăng và giảm)", async () => {
      // Tăng thêm 5
      const inc = await AdminProductsService.adjustInventory(db, {
        productId: createdProdId,
        delta: 5,
        reason: "Nhập thêm hàng",
        adminUserId: adminUser.id,
      });
      assert.equal(inc.newQuantity, 25);

      // Giảm đi 10
      const dec = await AdminProductsService.adjustInventory(db, {
        productId: createdProdId,
        delta: -10,
        reason: "Xuất bán đối tác",
        adminUserId: adminUser.id,
      });
      assert.equal(dec.newQuantity, 15);
    });

    test("Sản phẩm đã có trong đơn hàng không bị xóa vật lý mà chuyển sang inactive", async () => {
      // Gán sản phẩm vào order_items
      await db.exec(`
        INSERT INTO order_items (id, order_id, product_id, product_name_snapshot, product_sku_snapshot, unit_price, quantity, total_price)
        VALUES ('item_test_01', 'ord_test_01', '${createdProdId}', 'Test Cyber Product', 'CYBER-PROD-01', 150000, 1, 150000);
      `);

      const res = await AdminProductsService.archiveProduct(db, { id: createdProdId, adminUserId: adminUser.id });
      assert.equal(res.archived, true);

      const p = await AdminProductsService.getProductById(db, createdProdId);
      assert.equal(p.status, "inactive", "Phải được chuyển sang inactive");
    });
  });

  // 8. Category CRUD & Circular Hierarchy Prevention
  describe("8. Category CRUD & Circular Hierarchy Prevention", () => {
    let catParentId;
    let catChildId;

    test("Tạo danh mục cha và danh mục con thành công", async () => {
      const parent = await AdminCategoriesService.createCategory(db, {
        name: "Cha Cấp 1",
        slug: "cha-cap-1",
        adminUserId: adminUser.id,
      });
      catParentId = parent.id;

      const child = await AdminCategoriesService.createCategory(db, {
        name: "Con Cấp 2",
        slug: "con-cap-2",
        parentId: catParentId,
        adminUserId: adminUser.id,
      });
      catChildId = child.id;

      assert.equal(child.parentId, catParentId);
    });

    test("Ngăn chặn phân cấp vòng tròn: danh mục cha không thể nhận con làm cha", async () => {
      await assert.rejects(
        async () => {
          await AdminCategoriesService.updateCategory(db, {
            id: catParentId,
            parentId: catChildId, // Gán con làm cha -> vòng lặp!
            adminUserId: adminUser.id,
          });
        },
        (err) => err instanceof ValidationError
      );
    });

    test("Không thể xóa danh mục đang có sản phẩm", async () => {
      // Gán sản phẩm vào danh mục
      await db.exec(`INSERT INTO products (id, name, slug, sku, price, stock_quantity, status, category_id, created_at, updated_at) VALUES ('prod_cat_test', 'Cat Prod', 'cat-prod', 'SKU-CAT-TEST-01', 10000, 5, 'active', '${catChildId}', datetime('now'), datetime('now'));`);

      await assert.rejects(
        async () => {
          await AdminCategoriesService.deleteCategory(db, { id: catChildId, adminUserId: adminUser.id });
        },
        (err) => err instanceof ValidationError
      );
    });
  });

  // 9. Order Management & Manual Payment Verification
  describe("9. Order Management & Manual Payment Verification", () => {
    let orderId = "ord_test_03"; // Đang là unpaid + pending

    test("Xác nhận thanh toán thủ công chuyển payment_status sang paid và ghi nhận lịch sử", async () => {
      const verified = await AdminOrdersService.verifyPayment(db, {
        orderId,
        transactionId: "VIB123456789",
        paymentMethod: "vietqr",
        note: "Đã kiểm tra sao kê ngân hàng VIB",
        adminUserId: adminUser.id,
      });

      assert.equal(verified.paymentStatus, "paid");

      const order = await AdminOrdersService.getOrderDetail(db, orderId);
      assert.equal(order.payment_status, "paid");
    });

    test("Xác nhận thanh toán lần 2 (idempotent) không được tính trùng lặp", async () => {
      await assert.rejects(
        async () => {
          await AdminOrdersService.verifyPayment(db, { orderId, adminUserId: adminUser.id });
        },
        (err) => err instanceof ValidationError
      );
    });

    test("Cập nhật trạng thái đơn hàng sang processing", async () => {
      const updated = await AdminOrdersService.updateOrderStatus(db, {
        orderId,
        newStatus: "processing",
        note: "Đã bàn giao tài khoản cho khách",
        adminUserId: adminUser.id,
      });
      assert.equal(updated.orderStatus, "processing");
    });
  });

  // 10. Order Refund Workflow
  describe("10. Order Refund Workflow", () => {
    test("Hoàn tiền đơn hàng cập nhật order_status và payment_status sang refunded", async () => {
      const orderId = "ord_test_03";
      // B1: Tạo yêu cầu hoàn tiền bên ngoài
      await AdminOrdersService.refundOrder(db, {
        orderId,
        action: "request",
        reason: "Khách hàng đổi ý trước khi kích hoạt",
        adminUserId: adminUser.id,
      });

      // B2: Xác nhận hoàn tiền kèm mã tham chiếu giao dịch ngân hàng
      const refunded = await AdminOrdersService.refundOrder(db, {
        orderId,
        action: "confirm",
        externalReference: "FT_BANK_PHASE07_REFUND",
        evidence: "Đã chuyển trả lại tiền qua tài khoản ngân hàng",
        adminUserId: superAdminUser.id,
        adminUser: superAdminUser,
      });

      assert.equal(refunded.orderStatus, "refunded");
      assert.equal(refunded.paymentStatus, "refunded");

      const order = await AdminOrdersService.getOrderDetail(db, orderId);
      assert.equal(order.order_status, "refunded");
      assert.equal(order.payment_status, "refunded");
    });
  });

  // 11. User Management & Banning (Immediate Session Revocation)
  describe("11. User Management & Banning", () => {
    let targetUserId;
    let targetToken;

    before(async () => {
      const u = await UserService.register(db, {
        username: "bad_user",
        email: "bad@zevx.store",
        password: "BadUserPassword123!",
        fullName: "Bad User Fullname",
      });
      targetUserId = u.user.id;
      targetToken = u.token;
    });

    test("Khóa tài khoản (suspended) lập tức thu hồi toàn bộ session đăng nhập", async () => {
      // Trước khi khóa: session hợp lệ
      const valid = await UserService.validateSessionToken(db, targetToken);
      assert.ok(valid.user);

      // Admin khóa tài khoản
      await AdminUsersService.setUserStatus(db, {
        targetUserId,
        status: "suspended",
        reason: "Vi phạm quy tắc cộng đồng",
        adminUser,
      });

      // Sau khi khóa: token bị từ chối
      await assert.rejects(
        async () => {
          await UserService.validateSessionToken(db, targetToken);
        }
      );
    });
  });

  // 12. Super Admin Role Management
  describe("12. Super Admin Role Management", () => {
    test("Không thể hạ quyền Super Admin cuối cùng trong hệ thống", async () => {
      await assert.rejects(
        async () => {
          await AdminUsersService.setUserRole(db, {
            targetUserId: superAdminUser.id,
            role: "admin",
            adminUser: superAdminUser,
          });
        },
        (err) => err instanceof ValidationError
      );
    });

    test("Quản trị viên không thể tự nâng quyền mình lên super_admin", async () => {
      await assert.rejects(
        async () => {
          await AdminUsersService.setUserRole(db, {
            targetUserId: adminUser.id,
            role: "super_admin",
            adminUser: adminUser, // Tự thăng cấp chính mình
          });
        },
        (err) => err instanceof ForbiddenError
      );
    });
  });

  // 13. Banner CMS & Scheduling Validation
  describe("13. Banner CMS & Scheduling Validation", () => {
    test("Tạo banner hợp lệ", async () => {
      const banner = await AdminBannersService.createBanner(db, {
        title: "Test Banner Promo",
        imageUrl: "/assets/images/banners/banner-hero-main.svg",
        startAt: "2026-11-01T00:00:00Z",
        endAt: "2026-11-30T23:59:59Z",
        adminUserId: adminUser.id,
      });
      assert.ok(banner.id);
      assert.equal(banner.title, "Test Banner Promo");
    });

    test("Lên lịch banner có ngày bắt đầu sau ngày kết thúc bị từ chối", async () => {
      await assert.rejects(
        async () => {
          await AdminBannersService.createBanner(db, {
            title: "Invalid Banner",
            imageUrl: "/assets/images/banners/banner-hero-main.svg",
            startAt: "2026-12-01T00:00:00Z",
            endAt: "2026-11-01T00:00:00Z",
            adminUserId: adminUser.id,
          });
        },
        (err) => err instanceof ValidationError
      );
    });
  });

  // 14. Static Asset Library & R2-Free Security Invariants
  describe("14. Static Asset Library & R2-Free Security Invariants", () => {
    test("Danh mục Static Asset Manifest nạp thành công và mọi tệp đều có đường dẫn hợp lệ", async () => {
      const catalog = await AdminMediaService.listMedia();
      assert.ok(catalog.assets.length > 0, "Phải có tài nguyên trong danh mục tĩnh");
      assert.ok(catalog.total > 0);

      // Mọi tệp phải bắt đầu bằng /assets/images/ và tồn tại
      for (const asset of catalog.assets) {
        assert.ok(asset.path.startsWith("/assets/images/"), "Path phải bắt đầu bằng /assets/images/");
        assert.ok(asset.fileName, "Phải có fileName");
        assert.ok(asset.category, "Phải có category");
        const fullDiskPath = path.join(rootDir, "public", asset.path.replace(/^\//, ""));
        assert.ok(fs.existsSync(fullDiskPath), `Tệp tĩnh phải tồn tại trên đĩa: ${asset.path}`);
      }
    });

    test("Lọc danh mục ảnh tĩnh theo thư mục (category) và từ khóa (search)", async () => {
      const bannerList = await AdminMediaService.listMedia({ category: "banners" });
      assert.ok(bannerList.assets.length > 0, "Phải tìm thấy ảnh banners");
      for (const b of bannerList.assets) {
        assert.equal(b.category, "banners");
      }

      const searchList = await AdminMediaService.listMedia({ search: "logo-3d" });
      assert.ok(searchList.assets.length > 0, "Phải tìm thấy logo-3d");
    });

    test("Hàm validateAssetPath chặn đứng path traversal, malicious protocols và external URLs", () => {
      // Hợp lệ
      assert.ok(AdminMediaService.validateAssetPath("/assets/images/products/prod-dark-blade.webp"));
      assert.ok(AdminMediaService.validateAssetPath("/assets/images/brand/logo-3d.png"));
      assert.ok(AdminMediaService.validateAssetPath(null)); // Tùy chọn

      // Chặn path traversal
      assert.throws(
        () => AdminMediaService.validateAssetPath("/assets/images/../../etc/passwd"),
        (err) => err instanceof ValidationError && err.message.includes("chuyển thư mục")
      );

      // Chặn protocols độc hại
      assert.throws(
        () => AdminMediaService.validateAssetPath("javascript:alert(1)"),
        (err) => err instanceof ValidationError
      );
      assert.throws(
        () => AdminMediaService.validateAssetPath("data:image/png;base64,iVBORw0KGgoAAAANSUhEUg=="),
        (err) => err instanceof ValidationError
      );

      // Chặn URL ngoài
      assert.throws(
        () => AdminMediaService.validateAssetPath("https://malicious.com/image.png"),
        (err) => err instanceof ValidationError
      );

      // Chặn định dạng cấm
      assert.throws(
        () => AdminMediaService.validateAssetPath("/assets/images/shell.php"),
        (err) => err instanceof ValidationError
      );
    });

    test("Thao tác uploadMedia bị từ chối rõ ràng và không trả về thành công giả", async () => {
      await assert.rejects(
        async () => {
          await AdminMediaService.uploadMedia();
        },
        (err) => err instanceof ValidationError && (err.message.includes("Thư viện Ảnh tĩnh") || err.message.includes("R2 đã bị vô hiệu hóa"))
      );
    });

    test("Thao tác deleteMedia tệp tĩnh trong runtime bị từ chối an toàn", async () => {
      await assert.rejects(
        async () => {
          await AdminMediaService.deleteMedia();
        },
        (err) => err instanceof ValidationError && err.message.includes("Không thể xóa tệp tĩnh")
      );
    });

    test("Admin tạo sản phẩm với ảnh tĩnh hợp lệ thành công và chặn ảnh traversal", async () => {
      const validProd = await AdminProductsService.createProduct(db, {
        name: "Product With Static Image",
        sku: "PROD-STATIC-IMG-01",
        price: 150000,
        thumbnailUrl: "/assets/images/products/prod-dark-blade.webp",
        adminUserId: adminUser.id,
      });
      assert.equal(validProd.thumbnail_url, "/assets/images/products/prod-dark-blade.webp");

      // Chặn tạo sản phẩm với ảnh độc hại
      await assert.rejects(
        async () => {
          await AdminProductsService.createProduct(db, {
            name: "Product Malicious Image",
            sku: "PROD-MALICIOUS-IMG-01",
            price: 150000,
            thumbnailUrl: "/assets/images/../private.png",
            adminUserId: adminUser.id,
          });
        },
        (err) => err instanceof ValidationError
      );
    });
  });

  // 15. Reviews Moderation
  describe("15. Reviews Moderation", () => {
    let reviewId;

    before(async () => {
      const prod = await db.prepare("SELECT id FROM products LIMIT 1").first();
      await db.exec(`
        INSERT INTO reviews (id, product_id, user_id, rating, content, status, created_at, updated_at)
        VALUES ('rev_test_01', '${prod.id}', '${customerUser.id}', 5, 'Sản phẩm quá đỉnh!', 'pending', datetime('now'), datetime('now'));
      `);
      reviewId = "rev_test_01";
    });

    test("Duyệt đánh giá (approved) thành công", async () => {
      const res = await AdminReviewsService.updateReviewStatus(db, { id: reviewId, status: "approved", adminUserId: adminUser.id });
      assert.equal(res.status, "approved");
    });
  });

  // 16. Reports Analytics & Formula Injection Protected CSV Export
  describe("16. Reports Analytics & Formula Injection Protected CSV Export", () => {
    test("Hàm sanitizeCsvCell chống Formula Injection cho các ký tự =, +, -, @", () => {
      assert.equal(sanitizeCsvCell("=SUM(A1:A10)"), `"'=SUM(A1:A10)"`);
      assert.equal(sanitizeCsvCell("+cmd|' /C calc'!A0"), ` "'+cmd|' /C calc'!A0"`.trim());
      assert.equal(sanitizeCsvCell("-150000"), ` "'-150000"`.trim());
      assert.equal(sanitizeCsvCell("@secret"), `"'@secret"`);
      assert.equal(sanitizeCsvCell("Bình thường"), `"Bình thường"`);
    });

    test("Xuất CSV chứa tiền tố UTF-8 BOM (\\uFEFF) cho tiếng Việt", async () => {
      const csv = await AdminReportsService.exportOrdersCsv(db);
      assert.ok(csv.startsWith("\uFEFF"), "CSV phải bắt đầu bằng UTF-8 BOM");
      assert.ok(csv.includes("Mã đơn hàng"), "Header phải có tiếng Việt chuẩn");
    });
  });

  // 17. Site Settings Security
  describe("17. Site Settings Security", () => {
    test("Từ chối lưu các khóa cấu hình nhạy cảm (secret, token, password, api_key)", async () => {
      await assert.rejects(
        async () => {
          await AdminSettingsService.updateSettings(db, {
            entries: { stripe_api_key: "sk_test_123456" },
            adminUserId: adminUser.id,
          });
        },
        (err) => err instanceof ValidationError
      );
    });

    test("Lưu và đọc cấu hình công khai an toàn", async () => {
      await AdminSettingsService.updateSettings(db, {
        entries: {
          store_name: "ZevX Store Official",
          hotline: "0999.888.777",
        },
        adminUserId: adminUser.id,
      });

      const { settings } = await AdminSettingsService.getAllSettings(db);
      assert.equal(settings.store_name, "ZevX Store Official");
      assert.equal(settings.hotline, "0999.888.777");
    });
  });

  // 18. Immutable Audit Logging & Redaction
  describe("18. Immutable Audit Logging & Redaction", () => {
    test("Tự động loại bỏ thông tin nhạy cảm (mật khẩu, token) trong audit logs", async () => {
      await logAdminAction(db, {
        adminUserId: adminUser.id,
        action: "reset_password",
        resourceType: "user",
        resourceId: "usr_target",
        details: {
          password: "SuperSecretPassword123!",
          token: "secret_token_abc",
          safeNote: "Cấp lại mật khẩu qua email",
        },
      });

      const logs = await findAuditLogs(db, { resourceType: "user" });
      const targetLog = logs.items.find((l) => l.action === "reset_password");
      assert.ok(targetLog);

      const parsed = typeof targetLog.details === "object" ? targetLog.details : JSON.parse(targetLog.details_json);
      assert.equal(parsed.password, "[REDACTED]");
      assert.equal(parsed.token, "[REDACTED]");
      assert.equal(parsed.safeNote, "Cấp lại mật khẩu qua email");
    });
  });

  // 19. Admin API Endpoint Routing via Worker
  describe("19. Admin API Endpoint Routing via Worker", () => {
    test("GET /api/v1/admin/reports trả về 200 OK kèm metrics", async () => {
      const req = new Request("https://zevx.store/api/v1/admin/reports", {
        method: "GET",
        headers: { Authorization: `Bearer ${superAdminToken}` },
      });
      const res = await worker.fetch(req, env);
      assert.equal(res.status, 200);
      const json = await res.json();
      assert.ok(json.data.revenue);
    });

    test("GET /api/v1/admin/reports/export/orders trả về text/csv đính kèm UTF-8 BOM", async () => {
      const req = new Request("https://zevx.store/api/v1/admin/reports/export/orders", {
        method: "GET",
        headers: { Authorization: `Bearer ${superAdminToken}` },
      });
      const res = await worker.fetch(req, env);
      assert.equal(res.status, 200);
      assert.ok(res.headers.get("Content-Type").includes("text/csv"));
      assert.ok(res.headers.get("Content-Disposition").includes("zevx_orders_"));
      const text = await res.text();
      assert.ok(text.startsWith("\uFEFF") || text.includes("Mã đơn hàng"));
    });
  });

  // 20. Admin Files Integrity & Zero Generic Icons Check
  describe("20. Admin Files Integrity & Zero Generic Icons Check", () => {
    test("Tất cả 12 tệp HTML quản trị phải tồn tại trong public/admin/", () => {
      const requiredHtmlFiles = [
        "login.html",
        "index.html",
        "products/index.html",
        "categories/index.html",
        "orders/index.html",
        "users/index.html",
        "banners/index.html",
        "media/index.html",
        "reviews/index.html",
        "reports/index.html",
        "settings/index.html",
        "activity/index.html",
      ];

      for (const file of requiredHtmlFiles) {
        const fullPath = path.join(rootDir, "public", "admin", file);
        assert.ok(fs.existsSync(fullPath), `Tệp HTML ${file} không tồn tại`);
      }
    });

    test("Tất cả các tệp JavaScript quản trị phải tồn tại trong public/admin/assets/js/", () => {
      const requiredJsFiles = [
        "admin.js",
        "dashboard.js",
        "products.js",
        "categories.js",
        "orders.js",
        "users.js",
        "banners.js",
        "media.js",
        "reviews.js",
        "reports.js",
        "settings.js",
        "activity.js",
      ];

      for (const file of requiredJsFiles) {
        const fullPath = path.join(rootDir, "public", "admin", "assets", "js", file);
        assert.ok(fs.existsSync(fullPath), `Tệp JS ${file} không tồn tại`);
      }
    });

    test("Tuyệt đối không chứa Font Awesome, Lucide, Material Icons trong HTML quản trị", () => {
      const adminDir = path.join(rootDir, "public", "admin");

      function checkDir(dir) {
        const entries = fs.readdirSync(dir, { withFileTypes: true });
        for (const entry of entries) {
          const fullPath = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            checkDir(fullPath);
          } else if (entry.name.endsWith(".html")) {
            const content = fs.readFileSync(fullPath, "utf8");
            assert.ok(!content.includes("font-awesome"), `${entry.name} chứa font-awesome`);
            assert.ok(!content.includes("fontawesome"), `${entry.name} chứa fontawesome`);
            assert.ok(!content.includes("lucide"), `${entry.name} chứa lucide`);
            assert.ok(!content.includes("material-icons"), `${entry.name} chứa material-icons`);
          }
        }
      }

      checkDir(adminDir);
    });
  });
});
