/**
 * Automated Test Suite — ZevX Store — Phase 02: Database & Backend Core Engineering
 *
 * Kiểm tra toàn diện 19 mục yêu cầu:
 * A. Migration syntax (8 tệp migrations)
 * B. Foreign Keys enforcement
 * C. Unique constraints
 * D. CHECK constraints
 * E. Prepared Statements
 * F. Product Repository
 * G. Category Repository
 * H. Pagination
 * I. Search và filter
 * J. Authentication (Register, Login, Password Hashing PBKDF2)
 * K. Session expiration
 * L. Session revocation
 * M. Role-based authorization (customer vs admin)
 * N. SQL Injection test cases
 * O. Validation
 * P. Error handling
 * Q. API contracts (/api/v1/*)
 * R. D1 Health Gate regression
 * S. Phase 01 backward compatibility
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

// Import các modules của Phase 02
import worker from "../src/worker.js";
import { UsersRepository } from "../src/db/users.repository.js";
import { CategoriesRepository } from "../src/db/categories.repository.js";
import { ProductsRepository } from "../src/db/products.repository.js";
import { CartsRepository } from "../src/db/carts.repository.js";
import { OrdersRepository } from "../src/db/orders.repository.js";
import { ReviewsRepository } from "../src/db/reviews.repository.js";
import { SettingsRepository } from "../src/db/settings.repository.js";

import { UserService } from "../src/services/user.service.js";
import { ProductService } from "../src/services/product.service.js";
import { CategoryService } from "../src/services/category.service.js";
import { OrderService } from "../src/services/order.service.js";

import { authenticate, requireAuth, requireAdmin } from "../src/middleware/auth.js";
import { verifyCsrf } from "../src/middleware/csrf.js";
import { hashPassword, verifyPassword, sha256 } from "../src/lib/crypto.js";
import {
  isValidEmail,
  isValidUsername,
  isValidPassword,
  isValidSlug,
  isValidPrice,
} from "../src/lib/validation.js";
import {
  ValidationError,
  UnauthorizedError,
  ForbiddenError,
  ConflictError,
  NotFoundError,
} from "../src/lib/errors.js";

/**
 * Adapter tạo D1 Database in-memory sử dụng node:sqlite của Node.js v24.
 * Cung cấp đầy đủ interface .prepare().bind().first() / .all() / .run() và .batch()
 */
function createInMemoryD1() {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");

  function createStmt(sql, boundParams = []) {
    return {
      bind(...params) {
        return createStmt(sql, params);
      },
      async first() {
        const stmt = db.prepare(sql);
        const row = stmt.get(...boundParams);
        return row || null;
      },
      async all() {
        const stmt = db.prepare(sql);
        const results = stmt.all(...boundParams);
        return { results, meta: {} };
      },
      async run() {
        const stmt = db.prepare(sql);
        const result = stmt.run(...boundParams);
        return {
          meta: {
            changes: result.changes,
            last_row_id: Number(result.lastInsertRowid),
          },
        };
      },
    };
  }

  return {
    raw: db,
    prepare(sql) {
      return createStmt(sql);
    },
    async batch(statements) {
      db.exec("BEGIN TRANSACTION;");
      try {
        const results = [];
        for (const stmt of statements) {
          const res = await stmt.run();
          results.push(res);
        }
        db.exec("COMMIT;");
        return results;
      } catch (err) {
        db.exec("ROLLBACK;");
        throw err;
      }
    },
  };
}

// ==============================================================================
// 1. MIGRATION SYNTAX & DATABASE INITIALIZATION
// ==============================================================================
describe("1. Migration Syntax & Schema Initialization", () => {
  let d1;

  test("Cả 8 tệp SQL Migrations phải tồn tại và chạy thành công trên SQLite/D1", () => {
    d1 = createInMemoryD1();
    const migrationsDir = path.join(rootDir, "migrations");
    const migrationFiles = fs.readdirSync(path.join(rootDir, "migrations")).filter(f => f.endsWith(".sql")).sort();

    for (const file of migrationFiles) {
      const filePath = path.join(migrationsDir, file);
      assert.ok(fs.existsSync(filePath), `Thiếu tệp migration: ${file}`);
      const sql = fs.readFileSync(filePath, "utf8");
      // Thực thi trực tiếp toàn bộ khối SQL
      assert.doesNotThrow(() => {
        d1.raw.exec(sql);
      }, `Lỗi cú pháp trong migration ${file}`);
    }

    // Kiểm tra tất cả các bảng chính đã được khởi tạo
    const tables = d1.raw.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name;").all();
    const tableNames = new Set(tables.map((t) => t.name));

    const expectedTables = [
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
    ];

    for (const table of expectedTables) {
      assert.ok(tableNames.has(table), `Bảng ${table} chưa được tạo.`);
    }
  });

  test("Kiểm tra ràng buộc Foreign Keys (Bật PRAGMA foreign_keys = ON)", () => {
    // Chèn user_session với user_id không tồn tại phải ném ngoại lệ
    assert.throws(() => {
      d1.raw.exec(`
        INSERT INTO user_sessions (id, user_id, token_hash, expires_at)
        VALUES ('ses_invalid', 'usr_non_existent', 'hash123', '2026-12-31');
      `);
    }, /foreign key/i);
  });

  test("Kiểm tra ràng buộc Unique Constraints", () => {
    d1.raw.exec(`
      INSERT INTO users (id, username, email, password_hash, full_name)
      VALUES ('usr_unique_1', 'uniqueuser', 'unique@example.com', 'hash', 'Test User');
    `);

    // Trùng email
    assert.throws(() => {
      d1.raw.exec(`
        INSERT INTO users (id, username, email, password_hash, full_name)
        VALUES ('usr_unique_2', 'uniqueuser2', 'unique@example.com', 'hash', 'Test User 2');
      `);
    }, /unique/i);

    // Trùng username
    assert.throws(() => {
      d1.raw.exec(`
        INSERT INTO users (id, username, email, password_hash, full_name)
        VALUES ('usr_unique_3', 'uniqueuser', 'unique2@example.com', 'hash', 'Test User 3');
      `);
    }, /unique/i);
  });

  test("Kiểm tra ràng buộc CHECK Constraints", () => {
    // Role không hợp lệ
    assert.throws(() => {
      d1.raw.exec(`
        INSERT INTO users (id, username, email, password_hash, full_name, role)
        VALUES ('usr_bad_role', 'badrole', 'badrole@example.com', 'hash', 'Bad', 'super_hacker');
      `);
    }, /check/i);

    // Giá âm
    assert.throws(() => {
      d1.raw.exec(`
        INSERT INTO products (id, name, slug, sku, price)
        VALUES ('prod_bad_price', 'Bad Price', 'bad-price', 'SKU-BAD', -5000);
      `);
    }, /check/i);

    // Rating ngoài khoảng 1-5
    assert.throws(() => {
      d1.raw.exec(`
        INSERT INTO reviews (id, product_id, user_id, rating)
        VALUES ('rev_bad_rate', 'prod_1', 'usr_unique_1', 6);
      `);
    }, /check/i);
  });
});

// ==============================================================================
// 2. REPOSITORY LAYER & SQL INJECTION TESTS
// ==============================================================================
describe("2. Repository Layer & SQL Injection Immunity", () => {
  let d1;

  before(() => {
    d1 = createInMemoryD1();
    const migrationFiles = fs.readdirSync(path.join(rootDir, "migrations")).filter(f => f.endsWith(".sql")).sort();
    for (const file of migrationFiles) {
      d1.raw.exec(fs.readFileSync(path.join(rootDir, "migrations", file), "utf8"));
    }
  });

  test("CategoriesRepository: Tạo và lấy danh mục", async () => {
    const cat = await CategoriesRepository.create(d1, {
      name: "Roblox Items",
      slug: "roblox-items",
      description: "Vật phẩm gaming Roblox",
      sort_order: 1,
    });
    assert.equal(cat.name, "Roblox Items");
    assert.equal(cat.slug, "roblox-items");

    const found = await CategoriesRepository.findBySlug(d1, "roblox-items");
    assert.equal(found.id, cat.id);

    const activeList = await CategoriesRepository.findActive(d1);
    assert.ok(activeList.length >= 1);
  });

  test("ProductsRepository: Tạo sản phẩm, ảnh phụ, phân trang, filter & search", async () => {
    const cat = await CategoriesRepository.findBySlug(d1, "roblox-items");

    const p1 = await ProductsRepository.create(d1, {
      category_id: cat.id,
      name: "Gói Kim Cương Siêu Cấp",
      slug: "goi-kim-cuong-sieu-cap",
      sku: "ROB-KC-01",
      short_description: "Nhận ngay 1000 kim cương",
      price: 150000,
      stock_quantity: 50,
      featured: 1,
    });

    const p2 = await ProductsRepository.create(d1, {
      category_id: cat.id,
      name: "Gói Vàng Tân Thủ",
      slug: "goi-vang-tan-thu",
      sku: "ROB-VG-01",
      short_description: "Nhận ngay 500 vàng",
      price: 50000,
      stock_quantity: 100,
      featured: 0,
    });

    // Thêm ảnh phụ cho p1
    await ProductsRepository.addImage(d1, {
      product_id: p1.id,
      image_url: "/assets/images/roblox-kc-detail.webp",
      alt_text: "Ảnh chi tiết",
    });

    // Kiểm tra findBySlug kèm ảnh phụ
    const detailed = await ProductsRepository.findBySlug(d1, "goi-kim-cuong-sieu-cap", true);
    assert.equal(detailed.id, p1.id);
    assert.equal(detailed.images.length, 1);
    assert.equal(detailed.views_count, 1);

    // Kiểm tra findMany với phân trang
    const listPage1 = await ProductsRepository.findMany(d1, { page: 1, limit: 1 });
    assert.equal(listPage1.items.length, 1);
    assert.equal(listPage1.total, 2);
    assert.equal(listPage1.totalPages, 2);

    // Kiểm tra search từ khóa
    const searchRes = await ProductsRepository.findMany(d1, { search: "Kim Cương" });
    assert.equal(searchRes.items.length, 1);
    assert.equal(searchRes.items[0].sku, "ROB-KC-01");

    // Kiểm tra lọc theo giá (min_price - max_price)
    const priceFilterRes = await ProductsRepository.findMany(d1, { min_price: 100000, max_price: 200000 });
    assert.equal(priceFilterRes.items.length, 1);
    assert.equal(priceFilterRes.items[0].price, 150000);
  });

  test("Prepared Statements chống SQL Injection trong tìm kiếm và ID lookup", async () => {
    // Mã độc SQL Injection cổ điển
    const maliciousSearch = "' OR '1'='1' --";
    const result = await ProductsRepository.findMany(d1, { search: maliciousSearch });
    // Phải trả về mảng rỗng hoặc chỉ khớp nếu có sản phẩm mang tên đó đúng nghĩa, KHÔNG dump toàn bộ DB
    assert.equal(result.items.length, 0);

    const maliciousSlug = "non-existent' UNION SELECT * FROM users --";
    const item = await ProductsRepository.findBySlug(d1, maliciousSlug);
    assert.equal(item, null);
  });
});

// ==============================================================================
// 3. AUTHENTICATION, PASSWORD HASHING & SESSIONS
// ==============================================================================
describe("3. Authentication, Password Hashing & Sessions", () => {
  let d1;

  before(() => {
    d1 = createInMemoryD1();
    // Áp dụng TOÀN BỘ migrations theo thứ tự để schema khớp với repositories
    // (users.repository.js đã LEFT JOIN seller_profiles từ migration 0021).
    const migrationFiles = fs.readdirSync(path.join(rootDir, "migrations")).filter(f => f.endsWith(".sql")).sort();
    for (const file of migrationFiles) {
      d1.raw.exec(fs.readFileSync(path.join(rootDir, "migrations", file), "utf8"));
    }
  });

  test("PBKDF2 Password Hashing & Verification", async () => {
    const rawPass = "ZevX@Password2026!";
    const hash = await hashPassword(rawPass);

    assert.ok(hash.startsWith("pbkdf2-sha256$v2$i=100000,l=32,p=0$"));
    assert.doesNotMatch(hash, /ZevX@Password2026/); // Không chứa plaintext

    const isValid = await verifyPassword(rawPass, hash);
    assert.equal(isValid, true);

    const isInvalid = await verifyPassword("WrongPassword123!", hash);
    assert.equal(isInvalid, false);
  });

  test("UserService.register: Đăng ký thành công, tạo session & cookie an toàn", async () => {
    const regResult = await UserService.register(d1, {
      username: "buyer01",
      email: "buyer01@zevx.store",
      password: "StrongPassword123!",
      full_name: "Nguyễn Văn Mua",
    });

    assert.ok(regResult.user.id);
    assert.equal(regResult.user.username, "buyer01");
    assert.equal(regResult.user.email, "buyer01@zevx.store");
    assert.equal(regResult.user.role, "customer");
    assert.equal(regResult.user.password_hash, undefined); // Không trả password_hash
    assert.ok(regResult.token);
    assert.match(regResult.cookie, /HttpOnly/i);
    assert.match(regResult.cookie, /Secure/i);
    assert.match(regResult.cookie, /SameSite=Lax/i);

    // Token trong DB phải được hash bằng SHA-256
    const expectedHash = await sha256(regResult.token);
    const dbSession = d1.raw.prepare("SELECT * FROM user_sessions WHERE token_hash = ?;").get(expectedHash);
    assert.ok(dbSession, "Session không được lưu dưới dạng token_hash");
    assert.notEqual(dbSession.token_hash, regResult.token, "Lưu lộ raw token");
  });

  test("UserService.login: Đăng nhập thành công và rotate session", async () => {
    const loginResult = await UserService.login(d1, {
      identifier: "buyer01@zevx.store",
      password: "StrongPassword123!",
    });

    assert.equal(loginResult.user.username, "buyer01");
    assert.ok(loginResult.token);
    assert.match(loginResult.cookie, /zevx_session=/);
  });

  test("UserService.login: Sai mật khẩu hoặc tài khoản không tồn tại bị từ chối an toàn", async () => {
    await assert.rejects(
      async () => {
        await UserService.login(d1, {
          identifier: "buyer01@zevx.store",
          password: "IncorrectPassword123!",
        });
      },
      (err) => {
        assert.ok(err instanceof UnauthorizedError);
        assert.equal(err.code, "INVALID_CREDENTIALS");
        return true;
      },
    );

    // User không tồn tại cũng trả cùng mã lỗi để chống user enumeration
    await assert.rejects(
      async () => {
        await UserService.login(d1, {
          identifier: "nonexistent@zevx.store",
          password: "AnyPassword123!",
        });
      },
      (err) => {
        assert.ok(err instanceof UnauthorizedError);
        assert.equal(err.code, "INVALID_CREDENTIALS");
        return true;
      },
    );
  });

  test("Session Expiration & Revocation", async () => {
    const regResult = await UserService.register(d1, {
      username: "sessionuser",
      email: "session@zevx.store",
      password: "StrongPassword123!",
      full_name: "Session User",
    });

    const token = regResult.token;

    // Validate hợp lệ ban đầu
    const valid = await UserService.validateSessionToken(d1, token);
    assert.equal(valid.user.username, "sessionuser");

    // Thu hồi session (Logout)
    await UserService.logout(d1, token);

    // Validate lại phải bị từ chối
    await assert.rejects(
      async () => {
        await UserService.validateSessionToken(d1, token);
      },
      (err) => {
        assert.ok(err instanceof UnauthorizedError);
        assert.equal(err.code, "SESSION_REVOKED");
        return true;
      },
    );
  });
});

// ==============================================================================
// 4. ROLE-BASED ACCESS CONTROL (RBAC)
// ==============================================================================
describe("4. Role-based Access Control (RBAC)", () => {
  let d1;
  let customerToken;
  let adminToken;

  before(async () => {
    d1 = createInMemoryD1();
    // Áp dụng TOÀN BỘ migrations theo thứ tự để schema khớp với repositories
    // (users.repository.js đã LEFT JOIN seller_profiles từ migration 0021).
    const migrationFiles = fs.readdirSync(path.join(rootDir, "migrations")).filter(f => f.endsWith(".sql")).sort();
    for (const file of migrationFiles) {
      d1.raw.exec(fs.readFileSync(path.join(rootDir, "migrations", file), "utf8"));
    }

    // Tạo tài khoản customer
    const custRes = await UserService.register(d1, {
      username: "cust_role_test",
      email: "cust@role.test",
      password: "StrongPassword123!",
      full_name: "Normal Customer",
    });
    customerToken = custRes.token;

    // Tạo tài khoản admin
    const password_hash = await hashPassword("AdminSecretPassword2026!");
    const adminUser = await UsersRepository.createUser(d1, {
      username: "admin_role_test",
      email: "admin@role.test",
      password_hash,
      full_name: "Super Admin",
      role: "admin",
    });

    const rawAdminToken = "admin_super_secret_raw_token_value_32b";
    const adminTokenHash = await sha256(rawAdminToken);
    await UsersRepository.createSession(d1, {
      user_id: adminUser.id,
      token_hash: adminTokenHash,
      expires_at: new Date(Date.now() + 86400000).toISOString(),
    });
    adminToken = rawAdminToken;
  });

  test("requireAuth chặn người dùng chưa đăng nhập (401 Unauthorized)", async () => {
    const unauthReq = new Request("http://localhost:8787/api/v1/admin/dashboard");
    const protectedHandler = requireAuth(async () => new Response("ok"));

    await assert.rejects(
      async () => {
        await protectedHandler(unauthReq, { DB: d1 }, {});
      },
      (err) => {
        assert.ok(err instanceof UnauthorizedError);
        assert.equal(err.status, 401);
        return true;
      },
    );
  });

  test("requireAdmin chặn tài khoản customer (403 Forbidden)", async () => {
    const custReq = new Request("http://localhost:8787/api/v1/admin/dashboard", {
      headers: { Cookie: `zevx_session=${customerToken}` },
    });
    const adminHandler = requireAdmin(async () => new Response("admin_access_granted"));

    await assert.rejects(
      async () => {
        await adminHandler(custReq, { DB: d1 }, {});
      },
      (err) => {
        assert.ok(err instanceof ForbiddenError);
        assert.equal(err.status, 403);
        return true;
      },
    );
  });

  test("requireAdmin cho phép tài khoản admin truy cập", async () => {
    const adminReq = new Request("http://localhost:8787/api/v1/admin/dashboard", {
      headers: { Cookie: `zevx_session=${adminToken}` },
    });
    const adminHandler = requireAdmin(async () => new Response("admin_access_granted"));

    const res = await adminHandler(adminReq, { DB: d1 }, {});
    const text = await res.text();
    assert.equal(text, "admin_access_granted");
  });
});

// ==============================================================================
// 5. API V1 INTEGRATION & CONTRACTS
// ==============================================================================
describe("5. API Version 1 Endpoints & Contracts", () => {
  let d1;

  before(async () => {
    d1 = createInMemoryD1();
    const migrationFiles = fs.readdirSync(path.join(rootDir, "migrations")).filter(f => f.endsWith(".sql")).sort();
    for (const file of migrationFiles) {
      d1.raw.exec(fs.readFileSync(path.join(rootDir, "migrations", file), "utf8"));
    }

    // Seed danh mục và sản phẩm mẫu để test API
    const cat = await CategoriesRepository.create(d1, {
      name: "Roblox Gamepasses",
      slug: "roblox-gamepasses",
      description: "Thẻ game pass Roblox",
    });

    await ProductsRepository.create(d1, {
      category_id: cat.id,
      name: "VIP Server Pass 30 Ngày",
      slug: "vip-server-pass-30-ngay",
      sku: "ROB-VIP-30",
      price: 200000,
      stock_quantity: 10,
    });
  });

  function getEnv() {
    return {
      DB: d1,
      ASSETS: {
        fetch: async () => new Response("<html><body>Store</body></html>", { status: 200, headers: { "Content-Type": "text/html" } }),
      },
    };
  }

  test("GET /api/v1/products trả về định dạng success/data chuẩn", async () => {
    const req = new Request("http://localhost:8787/api/v1/products");
    const res = await worker.fetch(req, getEnv());

    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.success, true);
    assert.ok(Array.isArray(body.data.items));
    assert.equal(body.data.total, 1);
    assert.equal(body.data.items[0].slug, "vip-server-pass-30-ngay");
  });

  test("GET /api/v1/products/:slug trả về chi tiết sản phẩm", async () => {
    const req = new Request("http://localhost:8787/api/v1/products/vip-server-pass-30-ngay");
    const res = await worker.fetch(req, getEnv());

    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.success, true);
    assert.equal(body.data.name, "VIP Server Pass 30 Ngày");
    assert.equal(body.data.category_name, "Roblox Gamepasses");
  });

  test("GET /api/v1/products/:slug trả về 404 cho sản phẩm không tồn tại", async () => {
    const req = new Request("http://localhost:8787/api/v1/products/non-existent-product");
    const res = await worker.fetch(req, getEnv());

    assert.equal(res.status, 404);
    const body = await res.json();
    assert.equal(body.success, false);
    assert.equal(body.error.code, "NOT_FOUND");
  });

  test("GET /api/v1/categories trả về danh mục", async () => {
    const req = new Request("http://localhost:8787/api/v1/categories");
    const res = await worker.fetch(req, getEnv());

    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.success, true);
    assert.ok(Array.isArray(body.data));
    assert.equal(body.data[0].slug, "roblox-gamepasses");
  });

  test("POST /api/v1/auth/register qua HTTP Worker", async () => {
    const req = new Request("http://localhost:8787/api/v1/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: "apitester",
        email: "apitester@zevx.store",
        password: "StrongPassword123!",
        full_name: "API Tester",
      }),
    });

    const res = await worker.fetch(req, getEnv());
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.equal(body.success, true);
    assert.equal(body.data.user.username, "apitester");
    assert.ok(res.headers.get("Set-Cookie").includes("zevx_session="));
  });

  test("POST /api/v1/auth/login qua HTTP Worker", async () => {
    const req = new Request("http://localhost:8787/api/v1/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        identifier: "apitester@zevx.store",
        password: "StrongPassword123!",
      }),
    });

    const res = await worker.fetch(req, getEnv());
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.success, true);
    assert.equal(body.data.user.email, "apitester@zevx.store");
  });

  test("GET /api/v1/auth/me trả về 401 khi chưa gửi cookie", async () => {
    const req = new Request("http://localhost:8787/api/v1/auth/me");
    const res = await worker.fetch(req, getEnv());

    assert.equal(res.status, 401);
    const body = await res.json();
    assert.equal(body.success, false);
    assert.equal(body.error.code, "UNAUTHORIZED");
  });

  test("CSRF Protection: Chặn POST có cookie session từ Origin bên ngoài", async () => {
    const req = new Request("http://localhost:8787/api/v1/orders", {
      method: "POST",
      headers: {
        Cookie: "zevx_session=dummy_token_123",
        Origin: "https://evil-attacker-site.com",
      },
    });

    const res = await worker.fetch(req, getEnv());
    assert.equal(res.status, 403);
    const body = await res.json();
    assert.equal(body.success, false);
    assert.equal(body.error.code, "CSRF_BLOCKED");
  });

  test("Phase 01 GET /api/health vẫn hoạt động đúng chuẩn", async () => {
    const req = new Request("http://localhost:8787/api/health");
    const res = await worker.fetch(req, getEnv());

    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.success, true);
    assert.equal(body.service, "phuoc-nguyen-store");
    assert.equal(body.database, "connected");
  });
});
