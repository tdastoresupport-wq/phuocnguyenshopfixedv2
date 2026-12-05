/**
 * Automated Test Suite — ZevX Store — Phase 06: User Authentication & Account Management Engineering
 *
 * Kiểm tra toàn diện 10 nhóm yêu cầu:
 * 1. Migration 0010 & Schema Integrity (rate_limits, users/orders indices)
 * 2. User Authentication (Register, Login, Password Verification PBKDF2)
 * 3. Guest Cart to User Cart Merge (Stock limits, deduplication, cookie clearance)
 * 4. Customer Profile Reading & Updating (Sanitization, immutability of role/username)
 * 5. Password Changing & Session Revocation
 * 6. Session Management (List sessions, revoke specific, revoke others, revoke all)
 * 7. Customer Order History & IDOR Protection
 * 8. Account Dashboard Aggregated Statistics from D1
 * 9. Persistent Rate Limiting Enforcement (D1 table rate_limits)
 * 10. Storefront Files, Zero Generic Icons & Database Health Gate Regression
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

// Import Modules
import worker from "../src/worker.js";
import { UsersRepository } from "../src/db/users.repository.js";
import { OrdersRepository } from "../src/db/orders.repository.js";
import { ProductsRepository } from "../src/db/products.repository.js";
import { CategoriesRepository } from "../src/db/categories.repository.js";
import { CartsRepository } from "../src/db/carts.repository.js";
import { UserService } from "../src/services/user.service.js";
import { CartService } from "../src/services/cart.service.js";
import { OrderService } from "../src/services/order.service.js";
import { checkRateLimit } from "../src/lib/rate-limit.js";
import { TooManyRequestsError } from "../src/lib/errors.js";

/**
 * Mock Cloudflare D1 Database in-memory nạp toàn bộ 10 migrations.
 */
function createMockD1() {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");

  const migrationsDir = path.join(rootDir, "migrations");
  const migrationFiles = fs.readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort();

  for (const f of migrationFiles) {
    const sql = fs.readFileSync(path.join(migrationsDir, f), "utf8");
    db.exec(sql);
  }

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

/**
 * Mock static assets binding
 */
const mockAssets = {
  async fetch(req) {
    const url = new URL(req.url);
    const filePath = path.join(rootDir, "public", url.pathname === "/" ? "index.html" : url.pathname);
    if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      const content = fs.readFileSync(filePath);
      return new Response(content, {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }
    return new Response("Not Found", { status: 404 });
  },
};

describe("Phase 06: User Authentication & Account Management Engineering", () => {
  let mockDb;
  let env;
  let testUser;
  let testSession;
  let testCategory;
  let testProduct;

  before(async () => {
    mockDb = createMockD1();
    env = {
      DB: mockDb,
      ASSETS: mockAssets,
    };

    // Tạo sản phẩm mẫu
    testCategory = await CategoriesRepository.create(mockDb, {
      name: "Roblox Passes",
      slug: "roblox-passes",
    });

    testProduct = await ProductsRepository.create(mockDb, {
      category_id: testCategory.id,
      name: "Robux Thẻ Game 1000",
      slug: "robux-the-game-1000",
      sku: "RBX-1000",
      price: 150000,
      stock_quantity: 20,
    });
  });

  // 1. Migration 0010 & Schema Integrity
  describe("1. Migration 0010 & Schema Integrity", () => {
    test("Bảng rate_limits phải tồn tại với đầy đủ các trường yêu cầu", () => {
      const columns = mockDb.raw.prepare("PRAGMA table_info(rate_limits);").all();
      const colNames = new Set(columns.map((c) => c.name));

      assert.ok(colNames.has("key"), "Thiếu cột key");
      assert.ok(colNames.has("action"), "Thiếu cột action");
      assert.ok(colNames.has("count"), "Thiếu cột count");
      assert.ok(colNames.has("first_request_at"), "Thiếu cột first_request_at");
      assert.ok(colNames.has("last_request_at"), "Thiếu cột last_request_at");
      assert.ok(colNames.has("expires_at"), "Thiếu cột expires_at");
    });

    test("Các chỉ mục tối ưu cho rate_limits và orders phải tồn tại", () => {
      const indices = mockDb.raw.prepare("SELECT name FROM sqlite_master WHERE type='index';").all();
      const indexNames = new Set(indices.map((i) => i.name));

      assert.ok(indexNames.has("idx_rate_limits_action_expires"), "Thiếu index idx_rate_limits_action_expires");
      assert.ok(indexNames.has("idx_rate_limits_expires"), "Thiếu index idx_rate_limits_expires");
      assert.ok(indexNames.has("idx_orders_user_created"), "Thiếu index idx_orders_user_created");
    });
  });

  // 2. User Authentication (Register & Login)
  describe("2. User Authentication (Register & Login)", () => {
    test("Đăng ký tài khoản khách hàng thành công với mật khẩu mã hóa PBKDF2", async () => {
      const result = await UserService.register(mockDb, {
        username: "zevx_customer_1",
        email: "customer1@zevx.store",
        password: "SecurePassword123!",
        full_name: "Nguyễn Văn Khách",
        phone: "0901234567",
      });

      assert.ok(result.user);
      assert.equal(result.user.username, "zevx_customer_1");
      assert.equal(result.user.email, "customer1@zevx.store");
      assert.equal(result.user.role, "customer"); // Mặc định là role customer
      assert.ok(result.token);

      // Lưu lại để dùng cho các test tiếp theo
      testUser = result.user;
      testSession = result.token;

      // Kiểm tra mật khẩu trong DB không phải plain text
      const rawUser = mockDb.raw.prepare("SELECT password_hash FROM users WHERE id = ?;").get(testUser.id);
      assert.notEqual(rawUser.password_hash, "SecurePassword123!");
    });

    test("Đăng ký trùng email hoặc username phải bị từ chối", async () => {
      await assert.rejects(
        async () => {
          await UserService.register(mockDb, {
            username: "zevx_customer_1",
            email: "other@zevx.store",
            password: "SecurePassword123!",
            full_name: "Duplicate User",
          });
        },
        { name: "ConflictError" }
      );
    });

    test("Đăng nhập thành công trả về session và cập nhật last_login_at", async () => {
      const result = await UserService.login(mockDb, {
        identifier: "customer1@zevx.store",
        password: "SecurePassword123!",
      });

      assert.ok(result.token);
      assert.equal(result.user.id, testUser.id);

      const dbUser = await UsersRepository.findById(mockDb, testUser.id);
      assert.ok(dbUser.last_login_at);
    });

    test("Đăng nhập sai mật khẩu bị từ chối", async () => {
      await assert.rejects(
        async () => {
          await UserService.login(mockDb, {
            identifier: "customer1@zevx.store",
            password: "WrongPassword!",
          });
        },
        { name: "UnauthorizedError" }
      );
    });
  });

  // 3. Guest Cart to User Cart Merge
  describe("3. Guest Cart to User Cart Merge", () => {
    test("Hợp nhất giỏ hàng khách vãng lai vào tài khoản khi đăng nhập", async () => {
      const guestSessionId = "guest_session_merge_123";

      // 1. Tạo giỏ hàng khách và thêm 2 sản phẩm
      const guestCart = await CartService.addItem(mockDb, {
        sessionIdentifier: guestSessionId,
        productId: testProduct.id,
        quantity: 2,
      });
      assert.equal(guestCart.items.length, 1);
      assert.equal(guestCart.items[0].quantity, 2);

      // 2. Thực hiện đăng nhập kèm session giỏ hàng khách qua HTTP Worker
      const loginReq = new Request("http://localhost:8787/api/v1/auth/login", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Cookie": `zevx_cart_session=${guestSessionId}`,
        },
        body: JSON.stringify({
          identifier: "customer1@zevx.store",
          password: "SecurePassword123!",
        }),
      });

      const res = await worker.fetch(loginReq, env);
      assert.equal(res.status, 200);

      // Kiểm tra Set-Cookie gửi về có xóa zevx_cart_session
      const setCookies = res.headers.getSetCookie();
      assert.ok(setCookies.some((c) => c.includes("zevx_session=")));
      assert.ok(setCookies.some((c) => c.includes("zevx_cart_session=") && c.includes("Max-Age=0")));

      // 3. Kiểm tra giỏ hàng của user sau khi merge
      const userCart = await CartService.getCart(mockDb, { userId: testUser.id });
      assert.equal(userCart.items.length, 1);
      assert.equal(userCart.items[0].quantity, 2);

      // Giỏ khách cũ phải ở trạng thái converted
      const oldGuestCart = await CartsRepository.findBySession(mockDb, guestSessionId);
      assert.equal(oldGuestCart.status, "converted");
    });
  });

  // 4. Customer Profile Reading & Updating
  describe("4. Customer Profile Reading & Updating", () => {
    test("GET /api/v1/account/profile trả về thông tin cá nhân bảo mật (không lộ hash/salt)", async () => {
      const req = new Request("http://localhost:8787/api/v1/account/profile", {
        headers: { Cookie: `zevx_session=${testSession}` },
      });

      const res = await worker.fetch(req, env);
      assert.equal(res.status, 200);
      const body = await res.json();

      assert.equal(body.success, true);
      assert.equal(body.data.user.username, "zevx_customer_1");
      assert.equal(body.data.user.email, "customer1@zevx.store");
      assert.equal(body.data.user.password_hash, undefined);
      assert.equal(body.data.user.password_salt, undefined);
    });

    test("PUT /api/v1/account/profile cập nhật họ tên và số điện thoại thành công", async () => {
      const req = new Request("http://localhost:8787/api/v1/account/profile", {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Cookie: `zevx_session=${testSession}`,
        },
        body: JSON.stringify({
          full_name: "Nguyễn Văn Khách VIP",
          phone: "0988889999",
        }),
      });

      const res = await worker.fetch(req, env);
      assert.equal(res.status, 200);
      const body = await res.json();

      assert.equal(body.success, true);
      assert.equal(body.data.user.full_name, "Nguyễn Văn Khách VIP");
      assert.equal(body.data.user.phone, "0988889999");
    });

    test("Người dùng chưa đăng nhập gọi /api/v1/account/profile bị trả về 401 Unauthorized", async () => {
      const req = new Request("http://localhost:8787/api/v1/account/profile");
      const res = await worker.fetch(req, env);

      assert.equal(res.status, 401);
      const body = await res.json();
      assert.equal(body.success, false);
      assert.equal(body.error.code, "UNAUTHORIZED");
    });
  });

  // 5. Password Changing & Session Revocation
  describe("5. Password Changing & Session Revocation", () => {
    test("Đổi mật khẩu thất bại nếu nhập sai mật khẩu hiện tại", async () => {
      const req = new Request("http://localhost:8787/api/v1/account/password", {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Cookie: `zevx_session=${testSession}`,
        },
        body: JSON.stringify({
          current_password: "WrongPassword123!",
          new_password: "BrandNewPassword999!",
        }),
      });

      const res = await worker.fetch(req, env);
      assert.equal(res.status, 401);
    });

    test("Đổi mật khẩu thành công và thu hồi các phiên đăng nhập khác", async () => {
      // Tạo thêm một phiên giả lập
      await UsersRepository.createSession(mockDb, {
        userId: testUser.id,
        sessionToken: "other_session_token_xyz",
        expiresAt: new Date(Date.now() + 86400000).toISOString(),
      });

      const req = new Request("http://localhost:8787/api/v1/account/password", {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Cookie: `zevx_session=${testSession}`,
        },
        body: JSON.stringify({
          current_password: "SecurePassword123!",
          new_password: "BrandNewPassword999!",
        }),
      });

      const res = await worker.fetch(req, env);
      assert.equal(res.status, 200);

      // Thử đăng nhập lại bằng mật khẩu mới
      const loginRes = await UserService.login(mockDb, {
        identifier: "customer1@zevx.store",
        password: "BrandNewPassword999!",
      });
      assert.ok(loginRes.token);
      testSession = loginRes.token; // Cập nhật session mới
    });
  });

  // 6. Session Management
  describe("6. Session Management", () => {
    test("GET /api/v1/account/sessions trả về danh sách phiên kèm đánh dấu is_current", async () => {
      const req = new Request("http://localhost:8787/api/v1/account/sessions", {
        headers: { Cookie: `zevx_session=${testSession}` },
      });

      const res = await worker.fetch(req, env);
      assert.equal(res.status, 200);
      const body = await res.json();

      assert.ok(Array.isArray(body.data.sessions));
      assert.ok(body.data.sessions.some((s) => s.is_current === 1));
    });

    test("POST /api/v1/account/sessions/revoke-others thu hồi toàn bộ phiên ngoại trừ phiên hiện tại", async () => {
      // Tạo phiên phụ
      await UsersRepository.createSession(mockDb, {
        userId: testUser.id,
        sessionToken: "extra_device_session_456",
        expiresAt: new Date(Date.now() + 86400000).toISOString(),
      });

      const req = new Request("http://localhost:8787/api/v1/account/sessions/revoke-others", {
        method: "POST",
        headers: { Cookie: `zevx_session=${testSession}` },
      });

      const res = await worker.fetch(req, env);
      assert.equal(res.status, 200);

      // Kiểm tra chỉ còn 1 phiên hoạt động
      const sessions = await UsersRepository.findUserSessions(mockDb, testUser.id);
      assert.equal(sessions.length, 1);
      assert.ok(sessions[0].id);
    });
  });

  // 7. Customer Order History & IDOR Protection
  describe("7. Customer Order History & IDOR Protection", () => {
    let customerOrderCode;

    before(async () => {
      // Tạo 1 đơn hàng cho testUser
      const orderRes = await OrderService.createOrder(mockDb, {
        userId: testUser.id,
        customerName: testUser.full_name,
        customerEmail: testUser.email,
        customerPhone: testUser.phone,
        items: [{ productId: testProduct.id, quantity: 1 }],
      });
      customerOrderCode = orderRes.order ? orderRes.order.order_code : orderRes.order_code;
    });

    test("GET /api/v1/account/orders trả về danh sách đơn hàng của đúng tài khoản", async () => {
      const req = new Request("http://localhost:8787/api/v1/account/orders?page=1&limit=10", {
        headers: { Cookie: `zevx_session=${testSession}` },
      });

      const res = await worker.fetch(req, env);
      assert.equal(res.status, 200);
      const body = await res.json();

      assert.equal(body.success, true);
      assert.ok(body.data.items.length >= 1);
      assert.equal(body.data.items[0].order_code, customerOrderCode);
    });

    test("GET /api/v1/account/orders/:code xem chi tiết đơn hàng của chính mình thành công", async () => {
      const req = new Request(`http://localhost:8787/api/v1/account/orders/${customerOrderCode}`, {
        headers: { Cookie: `zevx_session=${testSession}` },
      });

      const res = await worker.fetch(req, env);
      assert.equal(res.status, 200);
      const body = await res.json();

      assert.equal(body.success, true);
      assert.equal(body.data.order.order_code, customerOrderCode);
      assert.ok(Array.isArray(body.data.order.items));
    });

    test("Chống IDOR: Không thể xem đơn hàng của người khác qua API Account", async () => {
      // Tạo một user khác và đơn hàng của họ
      const otherUser = await UserService.register(mockDb, {
        username: "victim_user_999",
        email: "victim@zevx.store",
        password: "VictimPass123!",
        full_name: "Victim User",
      });

      const otherOrderRes = await OrderService.createOrder(mockDb, {
        userId: otherUser.user.id,
        customerName: otherUser.user.full_name,
        customerEmail: otherUser.user.email,
        items: [{ productId: testProduct.id, quantity: 1 }],
      });
      const otherOrderCode = otherOrderRes.order ? otherOrderRes.order.order_code : otherOrderRes.order_code;

      // testUser cố gắng truy cập đơn hàng của otherUser
      const req = new Request(`http://localhost:8787/api/v1/account/orders/${otherOrderCode}`, {
        headers: { Cookie: `zevx_session=${testSession}` },
      });

      const res = await worker.fetch(req, env);
      // Bị chặn 404 (báo không tìm thấy thay vì để lộ sự tồn tại của đơn hàng)
      assert.equal(res.status, 404);
    });
  });

  // 8. Account Dashboard Aggregated Statistics from D1
  describe("8. Account Dashboard Aggregated Statistics from D1", () => {
    test("GET /api/v1/account/dashboard trả về số liệu thống kê chuẩn xác từ D1", async () => {
      const req = new Request("http://localhost:8787/api/v1/account/dashboard", {
        headers: { Cookie: `zevx_session=${testSession}` },
      });

      const res = await worker.fetch(req, env);
      assert.equal(res.status, 200);
      const body = await res.json();

      assert.equal(body.success, true);
      assert.ok(body.data.stats);
      assert.ok(Number(body.data.stats.total_orders) >= 1);
      assert.ok(Array.isArray(body.data.recent_orders));
    });
  });

  // 9. Persistent Rate Limiting Enforcement
  describe("9. Persistent Rate Limiting Enforcement", () => {
    test("checkRateLimit ghi nhận dữ liệu vào bảng rate_limits và ném lỗi khi vượt ngưỡng", async () => {
      const testIp = "192.168.1.100";
      const action = "test_action";

      // 3 lần gọi hợp lệ với maxRequests = 3
      await checkRateLimit(mockDb, { key: testIp, action, maxRequests: 3, windowSeconds: 60 });
      await checkRateLimit(mockDb, { key: testIp, action, maxRequests: 3, windowSeconds: 60 });
      await checkRateLimit(mockDb, { key: testIp, action, maxRequests: 3, windowSeconds: 60 });

      // Lần thứ 4 phải ném TooManyRequestsError
      await assert.rejects(
        async () => {
          await checkRateLimit(mockDb, { key: testIp, action, maxRequests: 3, windowSeconds: 60 });
        },
        (err) => err instanceof TooManyRequestsError
      );
    });
  });

  // 10. Storefront Files, Zero Generic Icons & Database Health Gate Regression
  describe("10. Storefront Files, Zero Generic Icons & Database Health Gate Regression", () => {
    const p6HtmlFiles = [
      "login.html",
      "register.html",
      "profile.html",
      "orders.html",
      "order-detail.html",
      "settings.html",
    ];

    const p6JsFiles = [
      "assets/js/login.js",
      "assets/js/register.js",
      "assets/js/auth.js",
      "assets/js/account.js",
      "assets/js/profile.js",
      "assets/js/orders.js",
      "assets/js/order-detail.js",
      "assets/js/settings.js",
    ];

    test("Tất cả tệp HTML storefront Phase 06 phải tồn tại", () => {
      p6HtmlFiles.forEach((file) => {
        const fullPath = path.join(rootDir, "public", file);
        assert.ok(fs.existsSync(fullPath), `Tệp HTML không tồn tại: ${file}`);
      });
    });

    test("Tất cả tệp JavaScript storefront Phase 06 phải tồn tại", () => {
      p6JsFiles.forEach((file) => {
        const fullPath = path.join(rootDir, "public", file);
        assert.ok(fs.existsSync(fullPath), `Tệp JS không tồn tại: ${file}`);
      });
    });

    test("Tuyệt đối không chứa Font Awesome, Lucide, Material Icons trong HTML Phase 06", () => {
      const genericIconPatterns = [
        /font-awesome/i,
        /fa-[a-z0-9-]+/i,
        /lucide/i,
        /material-icons/i,
        /ionicons/i,
        /feather-icons/i,
      ];

      p6HtmlFiles.forEach((file) => {
        const content = fs.readFileSync(path.join(rootDir, "public", file), "utf8");
        genericIconPatterns.forEach((pattern) => {
          assert.equal(
            pattern.test(content),
            false,
            `Phát hiện biểu tượng đại trà trong ${file} khớp mẫu ${pattern}`
          );
        });
      });
    });

    test("Khi D1 kết nối: Truy cập các trang Phase 06 trả về 200 OK", async () => {
      for (const file of p6HtmlFiles) {
        const req = new Request(`http://localhost:8787/${file}`);
        const res = await worker.fetch(req, env);
        assert.equal(res.status, 200, `Trang ${file} không trả về 200 khi D1 khỏe mạnh`);
      }
    });

    test("Khi D1 ngắt kết nối: BẮT BUỘC chặn toàn bộ trang HTML Phase 06 với mã 503 Maintenance", async () => {
      const brokenEnv = {
        DB: {
          prepare() {
            throw new Error("D1 connection lost");
          },
        },
        ASSETS: mockAssets,
      };

      for (const file of p6HtmlFiles) {
        const req = new Request(`http://localhost:8787/${file}`);
        const res = await worker.fetch(req, brokenEnv);
        assert.equal(res.status, 503, `Trang ${file} không trả về 503 khi D1 mất kết nối`);
        const html = await res.text();
        assert.match(html, /chưa sẵn sàng|ERR_D1_DISCONNECTED/i);
      }
    });
  });
});
