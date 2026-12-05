/**
 * Automated Test Suite — ZevX Store — Phase 05: Cart, Checkout & Order Management Engineering
 *
 * Kiểm tra toàn diện 8 nhóm yêu cầu:
 * 1. Migration 0009 & Schema Integrity (idempotency_records, orders/carts enhancements)
 * 2. Cart Operations & Stock Validation (CartService & CartsRepository)
 * 3. Cart API Endpoints (/api/v1/cart/*, Guest Cookie zevx_cart_session)
 * 4. Order Creation & Server Authority (Snapshot giá D1, trừ tồn kho nguyên tử, Access Token)
 * 5. Idempotency Protection (Chống double-submit, replay response từ cache D1)
 * 6. Privacy-Preserving Order Lookup (Tra cứu công khai che PII vs Tra cứu với Access Token)
 * 7. Storefront Files & Zero Generic Icon Policy Enforcement
 * 8. Database Health Gate Regression (Chặn 503 khi D1 mất kết nối)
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
import { CartsRepository } from "../src/db/carts.repository.js";
import { OrdersRepository } from "../src/db/orders.repository.js";
import { ProductsRepository } from "../src/db/products.repository.js";
import { CategoriesRepository } from "../src/db/categories.repository.js";
import { CartService } from "../src/services/cart.service.js";
import { OrderService } from "../src/services/order.service.js";
import { checkDatabaseHealth } from "../src/lib/database-health.js";
import { sha256 } from "../src/lib/crypto.js";
import { UserService } from "../src/services/user.service.js";

/**
 * Tạo mock Cloudflare D1 Database in-memory với SQLite của Node.js v24.
 * Tự động nạp toàn bộ 9 migrations.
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

describe("Phase 05: Cart, Checkout & Order Management Engineering", () => {
  let mockDb;
  let env;
  let testCategory;
  let testProduct;
  let checkoutUserToken;

  before(async () => {
    mockDb = createMockD1();
    env = {
      DB: mockDb,
      ASSETS: mockAssets,
    };

    const checkoutUser = await UserService.register(mockDb, {
      username: "checkout_buyer",
      email: "checkout.buyer@example.com",
      password: "CheckoutPassword123!",
      fullName: "Checkout Buyer",
    });
    checkoutUserToken = checkoutUser.token;

    // Tạo danh mục mẫu
    testCategory = await CategoriesRepository.create(mockDb, {
      name: "Roblox Gamepass",
      slug: "roblox-gamepass",
      description: "Thẻ Gamepass VIP",
    });

    // Tạo sản phẩm mẫu có tồn kho = 10 và giá 50.000 đ
    testProduct = await ProductsRepository.create(mockDb, {
      category_id: testCategory.id,
      name: "Thẻ VIP Blox Fruits 2x Mastery",
      slug: "the-vip-blox-fruits-2x-mastery",
      sku: "BF-2X-MASTERY",
      price: 50000,
      original_price: 70000,
      stock_quantity: 10,
      is_featured: 1,
      status: "active",
      short_description: "Nhân đôi điểm thông thạo trong Blox Fruits",
    });
  });

  // ===========================================================================
  // 1. MIGRATION 0009 & SCHEMA INTEGRITY
  // ===========================================================================
  describe("1. Migration 0009 & Schema Integrity", () => {
    test("Bảng idempotency_records phải tồn tại với đầy đủ các trường", () => {
      const table = mockDb.raw.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='idempotency_records';"
      ).get();
      assert.ok(table, "Bảng idempotency_records phải tồn tại");

      const cols = mockDb.raw.prepare("PRAGMA table_info(idempotency_records);").all();
      const colNames = cols.map((c) => c.name);
      assert.ok(colNames.includes("key"), "Phải có cột key");
      assert.ok(colNames.includes("scope"), "Phải có cột scope");
      assert.ok(colNames.includes("session_or_user"), "Phải có cột session_or_user");
      assert.ok(colNames.includes("status"), "Phải có cột status");
      assert.ok(colNames.includes("order_id"), "Phải có cột order_id");
      assert.ok(colNames.includes("response_body"), "Phải có cột response_body");
      assert.ok(colNames.includes("expires_at"), "Phải có cột expires_at");
    });

    test("Bảng orders phải có các cột idempotency_key, access_token_hash, payment_reference", () => {
      const cols = mockDb.raw.prepare("PRAGMA table_info(orders);").all();
      const colNames = cols.map((c) => c.name);
      assert.ok(colNames.includes("idempotency_key"), "orders phải có idempotency_key");
      assert.ok(colNames.includes("access_token_hash"), "orders phải có access_token_hash");
      assert.ok(colNames.includes("payment_reference"), "orders phải có payment_reference");
    });

    test("Bảng carts phải có cột expires_at", () => {
      const cols = mockDb.raw.prepare("PRAGMA table_info(carts);").all();
      const colNames = cols.map((c) => c.name);
      assert.ok(colNames.includes("expires_at"), "carts phải có expires_at");
    });
  });

  // ===========================================================================
  // 2. CART OPERATIONS & STOCK VALIDATION (SERVICE & REPOSITORY)
  // ===========================================================================
  describe("2. Cart Operations & Stock Validation", () => {
    const guestSession = "guest_session_test_123456";

    test("Khởi tạo giỏ hàng rỗng cho khách vãng lai", async () => {
      const cart = await CartService.getCart(mockDb, { sessionIdentifier: guestSession });
      assert.ok(cart.id, "Giỏ hàng phải có id");
      assert.equal(cart.items.length, 0, "Giỏ mới phải có 0 món");
      assert.equal(cart.subtotal, 0, "Tạm tính phải bằng 0");
      assert.equal(cart.total_items, 0, "Tổng số món phải bằng 0");
    });

    test("Thêm sản phẩm vào giỏ hàng và tính đúng subtotal", async () => {
      const cart = await CartService.addItem(mockDb, {
        sessionIdentifier: guestSession,
        productId: testProduct.id,
        quantity: 2,
      });

      assert.equal(cart.items.length, 1);
      assert.equal(cart.items[0].product_id, testProduct.id);
      assert.equal(cart.items[0].quantity, 2);
      assert.equal(cart.subtotal, 100000, "2 x 50.000 = 100.000 đ");
      assert.equal(cart.total_items, 2);
    });

    test("Thêm tiếp sản phẩm đã có vào giỏ hàng phải cộng dồn số lượng", async () => {
      const cart = await CartService.addItem(mockDb, {
        sessionIdentifier: guestSession,
        productId: testProduct.id,
        quantity: 3,
      });

      assert.equal(cart.items[0].quantity, 5, "2 + 3 = 5 món");
      assert.equal(cart.subtotal, 250000, "5 x 50.000 = 250.000 đ");
    });

    test("Thêm số lượng vượt quá tồn kho (tồn kho = 10, yêu cầu thêm 6 khi đã có 5) phải báo lỗi", async () => {
      await assert.rejects(
        async () => {
          await CartService.addItem(mockDb, {
            sessionIdentifier: guestSession,
            productId: testProduct.id,
            quantity: 6,
          });
        },
        (err) => {
          assert.equal(err.name, "ValidationError");
          assert.match(err.message, /tồn kho/i);
          return true;
        }
      );
    });

    test("Cập nhật số lượng sản phẩm trong giỏ hàng", async () => {
      const initialCart = await CartService.getCart(mockDb, { sessionIdentifier: guestSession });
      const itemId = initialCart.items[0].id;

      const updatedCart = await CartService.updateItemQuantity(mockDb, {
        sessionIdentifier: guestSession,
        cartItemId: itemId,
        quantity: 4,
      });

      assert.equal(updatedCart.items[0].quantity, 4);
      assert.equal(updatedCart.subtotal, 200000);
    });

    test("Cập nhật số lượng về 0 phải tự động xóa mục khỏi giỏ", async () => {
      const initialCart = await CartService.getCart(mockDb, { sessionIdentifier: guestSession });
      const itemId = initialCart.items[0].id;

      const updatedCart = await CartService.updateItemQuantity(mockDb, {
        sessionIdentifier: guestSession,
        cartItemId: itemId,
        quantity: 0,
      });

      assert.equal(updatedCart.items.length, 0);
      assert.equal(updatedCart.subtotal, 0);
    });

    test("Làm trống toàn bộ giỏ hàng", async () => {
      // Thêm lại 1 món
      await CartService.addItem(mockDb, {
        sessionIdentifier: guestSession,
        productId: testProduct.id,
        quantity: 1,
      });

      const cleared = await CartService.clearCart(mockDb, { sessionIdentifier: guestSession });
      assert.equal(cleared.items.length, 0);
      assert.equal(cleared.total_items, 0);
    });
  });

  // ===========================================================================
  // 3. CART API ENDPOINTS (/api/v1/cart/*)
  // ===========================================================================
  describe("3. Cart API Endpoints (/api/v1/cart)", () => {
    let guestCookieToken = "";

    test("GET /api/v1/cart lần đầu phải sinh Set-Cookie zevx_cart_session", async () => {
      const req = new Request("https://store.zevx.com/api/v1/cart", {
        method: "GET",
      });

      const res = await worker.fetch(req, env);
      assert.equal(res.status, 200);

      const setCookie = res.headers.get("Set-Cookie");
      assert.ok(setCookie, "Phải có header Set-Cookie");
      assert.match(setCookie, /zevx_cart_session=[a-f0-9]{48};/i);
      assert.match(setCookie, /HttpOnly/i);
      assert.match(setCookie, /SameSite=Lax/i);

      // Trích xuất cookie để dùng cho các request tiếp theo
      const match = setCookie.match(/zevx_cart_session=([^;]+)/);
      guestCookieToken = match[1];
    });

    test("POST /api/v1/cart/items thêm sản phẩm vào giỏ hàng qua HTTP", async () => {
      const req = new Request("https://store.zevx.com/api/v1/cart/items", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: `zevx_cart_session=${guestCookieToken}`,
        },
        body: JSON.stringify({
          productId: testProduct.id,
          quantity: 2,
        }),
      });

      const res = await worker.fetch(req, env);
      assert.equal(res.status, 201);

      const body = await res.json();
      assert.equal(body.success, true);
      assert.equal(body.data.items.length, 1);
      assert.equal(body.data.items[0].quantity, 2);
    });

    test("PATCH /api/v1/cart/items/:id cập nhật số lượng", async () => {
      // Lấy id của cart item
      const getReq = new Request("https://store.zevx.com/api/v1/cart", {
        headers: { Cookie: `zevx_cart_session=${guestCookieToken}` },
      });
      const getRes = await worker.fetch(getReq, env);
      const getBody = await getRes.json();
      const cartItemId = getBody.data.items[0].id;

      const patchReq = new Request(`https://store.zevx.com/api/v1/cart/items/${cartItemId}`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Cookie: `zevx_cart_session=${guestCookieToken}`,
        },
        body: JSON.stringify({ quantity: 3 }),
      });

      const patchRes = await worker.fetch(patchReq, env);
      assert.equal(patchRes.status, 200);

      const patchBody = await patchRes.json();
      assert.equal(patchBody.data.items[0].quantity, 3);
      assert.equal(patchBody.data.subtotal, 150000);
    });

    test("DELETE /api/v1/cart/items/:id xóa sản phẩm khỏi giỏ", async () => {
      const getReq = new Request("https://store.zevx.com/api/v1/cart", {
        headers: { Cookie: `zevx_cart_session=${guestCookieToken}` },
      });
      const getRes = await worker.fetch(getReq, env);
      const getBody = await getRes.json();
      const cartItemId = getBody.data.items[0].id;

      const delReq = new Request(`https://store.zevx.com/api/v1/cart/items/${cartItemId}`, {
        method: "DELETE",
        headers: { Cookie: `zevx_cart_session=${guestCookieToken}` },
      });

      const delRes = await worker.fetch(delReq, env);
      assert.equal(delRes.status, 200);

      const delBody = await delRes.json();
      assert.equal(delBody.data.items.length, 0);
    });
  });

  // ===========================================================================
  // 4. ORDER CREATION, SERVER AUTHORITY & STOCK DEDUCTION
  // ===========================================================================
  describe("4. Order Creation & Stock Deduction", () => {
    let initialStock;
    let createdOrderCode;
    let createdAccessToken;

    before(async () => {
      const p = await ProductsRepository.findById(mockDb, testProduct.id);
      initialStock = p.stock_quantity; // 10
    });

    test("Tạo đơn hàng phải snapshot giá thật từ D1 và trừ tồn kho nguyên tử", async () => {
      // Client giả mạo gửi price = 1000 nhưng server phải bỏ qua và lấy 50.000 từ D1
      const orderResult = await OrderService.createOrder(mockDb, {
        customerName: "Nguyễn Văn Đạt",
        customerEmail: "dat.nguyen@example.com",
        customerPhone: "0901234567",
        shippingAddress: "DatGamerRoblox_2026",
        items: [
          {
            productId: testProduct.id,
            quantity: 2,
            price: 1000, // Cố ý gửi giá giả
          },
        ],
      });

      const order = orderResult.order;
      const accessToken = orderResult.accessToken;

      assert.ok(order.order_code.startsWith("ZX-"), "Mã đơn hàng phải bắt đầu bằng ZX-");
      assert.equal(order.subtotal, 100000, "Server phải tính đúng 2 x 50.000 = 100.000 đ");
      assert.equal(order.total_amount, 100000);
      assert.equal(order.payment_status, "unpaid", "Trạng thái thanh toán mặc định phải là unpaid");
      assert.equal(order.order_status, "pending", "Trạng thái đơn hàng phải là pending");

      // Kiểm tra Access Token
      assert.ok(accessToken, "Phải sinh Access Token");
      assert.equal(accessToken.length, 64, "Token 32 bytes phải có độ dài 64 ký tự hex");
      assert.equal(order.access_token_hash, undefined, "access_token_hash không được trả ra ngoài");

      createdOrderCode = order.order_code;
      createdAccessToken = accessToken;

      // Kiểm tra trừ tồn kho trong D1
      const updatedProduct = await ProductsRepository.findById(mockDb, testProduct.id);
      assert.equal(
        updatedProduct.stock_quantity,
        initialStock - 2,
        `Tồn kho phải giảm từ ${initialStock} xuống ${initialStock - 2}`
      );
    });

    test("Đặt hàng từ giỏ hàng (fromCart=true) phải chuyển đổi và xóa giỏ", async () => {
      const cartSession = "checkout_cart_session_999";

      // 1. Thêm 1 sản phẩm vào giỏ
      await CartService.addItem(mockDb, {
        sessionIdentifier: cartSession,
        productId: testProduct.id,
        quantity: 1,
      });

      // 2. Tạo đơn từ giỏ
      const res = await OrderService.createOrder(mockDb, {
        sessionIdentifier: cartSession,
        customerName: "Lê Hoàng Minh",
        customerEmail: "minh.le@example.com",
        shippingAddress: "MinhRobloxPro",
        fromCart: true,
      });

      assert.ok(res.order);
      assert.equal(res.order.items.length, 1);

      // 3. Kiểm tra giỏ hàng sau khi đặt phải trống
      const cartAfter = await CartService.getCart(mockDb, { sessionIdentifier: cartSession });
      assert.equal(cartAfter.items.length, 0, "Giỏ hàng phải được làm trống sau khi đặt");
    });
  });

  // ===========================================================================
  // 5. IDEMPOTENCY PROTECTION
  // ===========================================================================
  describe("5. Idempotency Protection", () => {
    test("Chặn khách chưa đăng nhập tạo đơn hàng", async () => {
      const req = new Request("https://store.zevx.com/api/v1/orders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          customerName: "Guest",
          customerEmail: "guest@example.com",
          items: [{ productId: testProduct.id, quantity: 1 }],
        }),
      });
      const res = await worker.fetch(req, env);
      assert.equal(res.status, 401);
    });

    test("Gửi cùng 1 Idempotency-Key 2 lần liên tiếp không được tạo đơn trùng và không trừ kho 2 lần", async () => {
      const pBefore = await ProductsRepository.findById(mockDb, testProduct.id);
      const stockBefore = pBefore.stock_quantity;
      const testIdempotencyKey = "idemp_test_unique_key_abc_123";

      const orderPayload = {
        customerName: "Trần Anh Tuấn",
        customerEmail: "tuan.tran@example.com",
        shippingAddress: "TuanRoblox",
        items: [{ productId: testProduct.id, quantity: 1 }],
      };

      // Lần 1: Tạo đơn
      const req1 = new Request("https://store.zevx.com/api/v1/orders", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": testIdempotencyKey,
          Authorization: `Bearer ${checkoutUserToken}`,
        },
        body: JSON.stringify(orderPayload),
      });

      const res1 = await worker.fetch(req1, env);
      assert.equal(res1.status, 201);
      const data1 = await res1.json();
      const orderCode1 = data1.data.order.order_code;

      const pAfterFirst = await ProductsRepository.findById(mockDb, testProduct.id);
      assert.equal(pAfterFirst.stock_quantity, stockBefore - 1, "Kho phải trừ 1 sau lần 1");

      // Lần 2: Gửi lại cùng Idempotency-Key
      const req2 = new Request("https://store.zevx.com/api/v1/orders", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": testIdempotencyKey,
          Authorization: `Bearer ${checkoutUserToken}`,
        },
        body: JSON.stringify(orderPayload),
      });

      const res2 = await worker.fetch(req2, env);
      assert.equal(res2.status, 201, "Phải trả về mã thành công từ cache");
      const data2 = await res2.json();
      const orderCode2 = data2.data.order.order_code;

      // Mã đơn hàng phải y hệt lần 1
      assert.equal(orderCode2, orderCode1, "Mã đơn hàng trả về phải giống hệt đơn ban đầu");

      // Tồn kho không được trừ thêm lần thứ 2!
      const pAfterSecond = await ProductsRepository.findById(mockDb, testProduct.id);
      assert.equal(
        pAfterSecond.stock_quantity,
        stockBefore - 1,
        "Tồn kho KHÔNG được trừ thêm lần thứ 2"
      );

      // Đếm số đơn hàng trong DB có idempotency_key này (chỉ đúng 1 đơn duy nhất)
      const countRow = mockDb.raw.prepare(
        "SELECT COUNT(*) AS total FROM orders WHERE idempotency_key = ?;"
      ).get(testIdempotencyKey);
      assert.equal(countRow.total, 1, "Chỉ được tạo đúng 1 bản ghi đơn hàng trong D1");
    });
  });

  // ===========================================================================
  // 6. PRIVACY-PRESERVING ORDER LOOKUP
  // ===========================================================================
  describe("6. Privacy-Preserving Order Lookup", () => {
    let sampleOrder;
    let sampleToken;

    before(async () => {
      const res = await OrderService.createOrder(mockDb, {
        customerName: "Vũ Bảo Ngọc",
        customerEmail: "baongoc.vu@gmail.com",
        customerPhone: "0988776655",
        shippingAddress: "NgocRobloxVIP",
        items: [{ productId: testProduct.id, quantity: 1 }],
      });
      sampleOrder = res.order;
      sampleToken = res.accessToken;
    });

    test("Tra cứu công khai không có Access Token phải che thông tin cá nhân (PII)", async () => {
      const req = new Request(`https://store.zevx.com/api/v1/orders/${sampleOrder.order_code}`, {
        method: "GET",
      });

      const res = await worker.fetch(req, env);
      assert.equal(res.status, 200);

      const body = await res.json();
      const data = body.data;

      assert.equal(data.order_code, sampleOrder.order_code);
      assert.equal(data.is_authenticated_view, false);
      assert.match(data.customer_name, /\*\*\*/, "Tên phải được che");
      assert.match(data.customer_email, /\*\*\*@gmail\.com/, "Email phải được che");
      assert.match(data.customer_phone, /\*\*\*\*/, "Số điện thoại phải được che");
      assert.match(data.shipping_address, /bảo mật/i, "Địa chỉ phải được ẩn");
      assert.equal(data.access_token_hash, undefined, "Tuyệt đối không để lộ hash token");
    });

    test("Tra cứu với Access Token hợp lệ phải hiển thị đầy đủ thông tin", async () => {
      const req = new Request(
        `https://store.zevx.com/api/v1/orders/${sampleOrder.order_code}?token=${sampleToken}`,
        {
          method: "GET",
        }
      );

      const res = await worker.fetch(req, env);
      assert.equal(res.status, 200);

      const body = await res.json();
      const data = body.data;

      assert.equal(data.is_authenticated_view, true);
      assert.equal(data.customer_name, "Vũ Bảo Ngọc");
      assert.equal(data.customer_email, "baongoc.vu@gmail.com");
      assert.equal(data.customer_phone, "0988776655");
      assert.equal(data.shipping_address, "NgocRobloxVIP");
    });

    test("Tra cứu với sai Access Token phải trả về dạng che thông tin an toàn", async () => {
      const req = new Request(
        `https://store.zevx.com/api/v1/orders/${sampleOrder.order_code}?token=sai_token_hoan_toan`,
        {
          method: "GET",
        }
      );

      const res = await worker.fetch(req, env);
      assert.equal(res.status, 200);

      const body = await res.json();
      const data = body.data;

      assert.equal(data.is_authenticated_view, false);
      assert.match(data.customer_name, /\*\*\*/);
    });
  });

  // ===========================================================================
  // 7. STOREFRONT FILES & ZERO GENERIC ICON POLICY ENFORCEMENT
  // ===========================================================================
  describe("7. Storefront Files & Zero Generic Icons", () => {
    const requiredHtml = [
      "public/cart.html",
      "public/checkout.html",
      "public/order-success.html",
      "public/order-lookup.html",
    ];

    const requiredJs = [
      "public/assets/js/cart.js",
      "public/assets/js/checkout.js",
      "public/assets/js/order-success.js",
      "public/assets/js/order-lookup.js",
    ];

    test("Tất cả tệp HTML storefront Phase 05 phải tồn tại", () => {
      for (const f of requiredHtml) {
        assert.ok(fs.existsSync(path.join(rootDir, f)), `Tệp ${f} phải tồn tại`);
      }
    });

    test("Tất cả tệp JavaScript storefront Phase 05 phải tồn tại", () => {
      for (const f of requiredJs) {
        assert.ok(fs.existsSync(path.join(rootDir, f)), `Tệp ${f} phải tồn tại`);
      }
    });

    test("Tuyệt đối không chứa Font Awesome, Lucide, Material Icons trong HTML Phase 05", () => {
      const genericIconPatterns = [
        /font-awesome/i,
        /fontawesome/i,
        /fa-[a-z0-9-]+/i,
        /lucide/i,
        /material-icons/i,
        /bootstrap-icons/i,
        /remixicon/i,
      ];

      for (const f of requiredHtml) {
        const content = fs.readFileSync(path.join(rootDir, f), "utf8");
        for (const pattern of genericIconPatterns) {
          assert.equal(
            pattern.test(content),
            false,
            `Tệp ${f} chứa icon đại trà cấm: ${pattern}`
          );
        }
      }
    });
  });

  // ===========================================================================
  // 8. DATABASE HEALTH GATE REGRESSION ON PHASE 05 PAGES
  // ===========================================================================
  describe("8. Database Health Gate Regression", () => {
    test("Khi D1 kết nối: Truy cập các trang Phase 05 trả về 200 OK", async () => {
      const testPages = ["/cart.html", "/checkout.html", "/order-success.html", "/order-lookup.html"];
      for (const page of testPages) {
        const req = new Request(`https://store.zevx.com${page}`, { method: "GET" });
        const res = await worker.fetch(req, env);
        assert.equal(res.status, 200, `Trang ${page} phải trả về 200 khi DB kết nối`);
      }
    });

    test("Khi D1 ngắt kết nối: BẮT BUỘC chặn toàn bộ trang HTML Phase 05 với mã 503 Maintenance", async () => {
      const brokenEnv = {
        DB: {
          prepare() {
            return {
              bind() { return this; },
              first: async () => { throw new Error("D1 connection lost"); },
              all: async () => { throw new Error("D1 connection lost"); },
              run: async () => { throw new Error("D1 connection lost"); },
            };
          },
        },
        ASSETS: mockAssets,
      };

      const testPages = ["/cart.html", "/checkout.html", "/order-success.html", "/order-lookup.html"];
      for (const page of testPages) {
        const req = new Request(`https://store.zevx.com${page}`, { method: "GET" });
        const res = await worker.fetch(req, brokenEnv);
        assert.equal(res.status, 503, `Trang ${page} phải bị chặn 503 khi DB hỏng`);
        const html = await res.text();
        assert.match(html, /503/);
        assert.match(html, /chưa sẵn sàng|ERR_D1_DISCONNECTED/i);
      }
    });
  });
});
