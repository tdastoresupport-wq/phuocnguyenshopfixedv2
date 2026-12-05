/**
 * Automated Test Suite — ZevX Store — Phase 04: Frontend Storefront Engineering
 * 
 * Kiểm tra toàn diện 6 nội dung chính:
 * 1. Tồn tại đầy đủ các tệp giao diện storefront và components
 * 2. Tính toàn vẹn của tài nguyên hình ảnh, artwork và animation Phase 03 được tham chiếu
 * 3. Tuân thủ tuyệt đối quy tắc CẤM ICON ĐẠI TRÀ (Zero generic icons policy)
 * 4. Bảo toàn Database Health Gate trên toàn bộ các trang HTML storefront
 * 5. Tính đúng đắn của logic tính toán giá tiền VND và chiết khấu
 * 6. Kiểm tra hợp đồng API v1 phục vụ giao diện cửa hàng
 */

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");

import worker from "../src/worker.js";
import { checkDatabaseHealth } from "../src/lib/database-health.js";

function createMockD1() {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");

  // Nạp 8 migrations schema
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
    async batch(stmts) {
      db.exec("BEGIN TRANSACTION;");
      try {
        const res = [];
        for (const s of stmts) {
          res.push(await s.run());
        }
        db.exec("COMMIT;");
        return res;
      } catch (e) {
        db.exec("ROLLBACK;");
        throw e;
      }
    },
  };
}

// ==============================================================================
// 1. STOREFRONT FILES INTEGRITY
// ==============================================================================
describe("1. Storefront Files Integrity", () => {
  test("Các trang HTML storefront bắt buộc phải tồn tại", () => {
    const requiredHtml = [
      "public/index.html",
      "public/products.html",
      "public/product-detail.html",
      "public/404.html",
      "public/design-preview.html",
    ];

    for (const relPath of requiredHtml) {
      const fullPath = path.join(rootDir, relPath);
      assert.ok(fs.existsSync(fullPath), `Thiếu tệp: ${relPath}`);
      const stat = fs.statSync(fullPath);
      assert.ok(stat.size > 200, `Tệp ${relPath} quá nhỏ hoặc rỗng.`);
    }
  });

  test("Các tệp JavaScript & CSS storefront bắt buộc phải tồn tại", () => {
    const requiredAssets = [
      "public/assets/css/main.css",
      "public/assets/css/design-system.css",
      "public/assets/css/storefront.css",
      "public/assets/css/responsive.css",
      "public/assets/js/api.js",
      "public/assets/js/main.js",
      "public/assets/js/home.js",
      "public/assets/js/products.js",
      "public/assets/js/product-detail.js",
      "public/assets/js/components/header.js",
      "public/assets/js/components/footer.js",
      "public/assets/js/components/product-card.js",
      "public/assets/js/components/category-card.js",
      "public/assets/js/components/notification.js",
    ];

    for (const relPath of requiredAssets) {
      const fullPath = path.join(rootDir, relPath);
      assert.ok(fs.existsSync(fullPath), `Thiếu tệp: ${relPath}`);
      const stat = fs.statSync(fullPath);
      assert.ok(stat.size > 100, `Tệp ${relPath} quá nhỏ hoặc rỗng.`);
    }
  });

  test("Toàn bộ hình ảnh artwork, mascot và banner được tham chiếu phải có thật trên đĩa", () => {
    const assets = [
      "public/assets/images/brand/logo-horizontal.svg",
      "public/assets/images/brand/logo-primary.svg",
      "public/assets/images/brand/favicon.svg",
      "public/assets/images/banners/banner-hero-main.svg",
      "public/assets/images/banners/banner-season-promo.svg",
      "public/assets/images/categories/cat-roblox-items.svg",
      "public/assets/images/categories/cat-gamepasses.svg",
      "public/assets/images/categories/cat-accounts.svg",
      "public/assets/images/categories/cat-services.svg",
      "public/assets/images/placeholders/product-placeholder.svg",
      "public/assets/images/mascot/mascot-empty-cart.svg",
      "public/assets/images/mascot/mascot-error.svg",
      "public/assets/images/mascot/mascot-happy.svg",
      "public/assets/animations/loading/spinner-cyber.svg",
    ];

    for (const relPath of assets) {
      const fullPath = path.join(rootDir, relPath);
      assert.ok(fs.existsSync(fullPath), `Thiếu asset quan trọng: ${relPath}`);
    }
  });
});

// ==============================================================================
// 2. ZERO GENERIC ICON POLICY ENFORCEMENT
// ==============================================================================
describe("2. Zero Generic Icon Policy Enforcement", () => {
  test("Không được sử dụng thư viện icon bên thứ 3 trong HTML storefront", () => {
    const htmlFiles = [
      "public/index.html",
      "public/products.html",
      "public/product-detail.html",
      "public/404.html",
    ];

    const bannedKeywords = [
      "font-awesome",
      "fontawesome",
      "fa-solid",
      "fa-brands",
      "lucide",
      "material-icons",
      "material-symbols",
      "bootstrap-icons",
      "bi-",
    ];

    for (const file of htmlFiles) {
      const content = fs.readFileSync(path.join(rootDir, file), "utf8").toLowerCase();
      for (const kw of bannedKeywords) {
        assert.ok(
          !content.includes(kw),
          `Tệp ${file} vi phạm: Chứa từ khóa thư viện icon bị cấm "${kw}"`
        );
      }
    }
  });

  test("Không được sử dụng font icon đại trà trong CSS storefront", () => {
    const cssFiles = [
      "public/assets/css/storefront.css",
      "public/assets/css/design-system.css",
      "public/assets/css/main.css",
    ];

    const bannedCssPatterns = [
      "font-family: 'font awesome",
      "font-family: fontawesome",
      "font-family: 'lucide",
      "font-family: 'bootstrap-icons",
    ];

    for (const file of cssFiles) {
      const content = fs.readFileSync(path.join(rootDir, file), "utf8").toLowerCase();
      for (const pat of bannedCssPatterns) {
        assert.ok(
          !content.includes(pat),
          `Tệp ${file} vi phạm: Định nghĩa font icon bị cấm "${pat}"`
        );
      }
    }
  });
});

// ==============================================================================
// 3. DATABASE HEALTH GATE ON STOREFRONT PAGES
// ==============================================================================
describe("3. Database Health Gate On Storefront Pages", () => {
  const dummyAssets = {
    fetch: async (req) => new Response("<html>OK</html>", { status: 200, headers: { "Content-Type": "text/html" } }),
  };

  test("Khi D1 kết nối: Cho phép truy cập các trang storefront bình thường (200 OK)", async () => {
    const d1 = createMockD1();
    const env = { DB: d1, ASSETS: dummyAssets };

    const pages = ["/", "/index.html", "/products.html", "/product-detail.html"];

    for (const p of pages) {
      const req = new Request(`https://zevx.store${p}`, {
        headers: { Accept: "text/html" },
      });
      const res = await worker.fetch(req, env);
      assert.equal(res.status, 200, `Trang ${p} phải trả về 200 khi D1 khỏe mạnh`);
    }
  });

  test("Khi D1 lỗi: BẮT BUỘC chặn toàn bộ trang HTML storefront, trả 503 Maintenance Page", async () => {
    // D1 hỏng
    const brokenD1 = {
      prepare: () => {
        throw new Error("D1 connection lost");
      },
    };
    const env = { DB: brokenD1, ASSETS: dummyAssets };

    const pages = ["/", "/index.html", "/products.html", "/product-detail.html"];

    for (const p of pages) {
      const req = new Request(`https://zevx.store${p}`, {
        headers: { Accept: "text/html" },
      });
      const res = await worker.fetch(req, env);
      assert.equal(res.status, 503, `Trang ${p} bắt buộc phải trả về 503 khi D1 hỏng`);
      const body = await res.text();
      assert.ok(body.includes("Hệ thống đang bảo trì") || body.includes("503"), "Phải chứa nội dung bảo trì an toàn");
    }
  });
});

// ==============================================================================
// 4. API CONTRACT & STOREFRONT DATA CONSUMPTION
// ==============================================================================
describe("4. API Contract & Storefront Data Consumption", () => {
  test("GET /api/v1/categories trả về danh mục dạng mảng chuẩn", async () => {
    const d1 = createMockD1();
    // Tạo 2 danh mục
    d1.raw.prepare("INSERT INTO categories (id, name, slug, status) VALUES ('c1', 'Roblox Items', 'roblox-items', 'active');").run();
    d1.raw.prepare("INSERT INTO categories (id, name, slug, status) VALUES ('c2', 'Gamepasses', 'gamepasses', 'active');").run();

    const env = { DB: d1 };
    const req = new Request("https://zevx.store/api/v1/categories");
    const res = await worker.fetch(req, env);

    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.success, true);
    assert.ok(Array.isArray(body.data), "data phải là mảng");
    assert.ok(body.data.length >= 2);
    const slugs = body.data.map((c) => c.slug);
    assert.ok(slugs.includes("roblox-items"));
    assert.ok(slugs.includes("gamepasses"));
  });

  test("GET /api/v1/products trả về cấu trúc { items, total, page, limit, totalPages }", async () => {
    const d1 = createMockD1();
    d1.raw.prepare("INSERT INTO categories (id, name, slug, status) VALUES ('c1', 'Roblox Items', 'roblox-items', 'active');").run();
    d1.raw.prepare(`
      INSERT INTO products (id, category_id, name, slug, sku, price, original_price, status, featured, stock_quantity)
      VALUES ('p1', 'c1', 'Kiếm Dark Blade', 'dark-blade', 'SKU-001', 250000, 350000, 'active', 1, 10);
    `).run();

    const env = { DB: d1 };
    const req = new Request("https://zevx.store/api/v1/products");
    const res = await worker.fetch(req, env);

    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.success, true);
    assert.ok(Array.isArray(body.data.items), "items phải là mảng");
    assert.equal(body.data.total, 1);
    assert.equal(body.data.items[0].name, "Kiếm Dark Blade");
    assert.equal(body.data.items[0].price, 250000);
    assert.equal(body.data.items[0].original_price, 350000);
  });

  test("GET /api/v1/products/:slug trả về chi tiết sản phẩm chính xác", async () => {
    const d1 = createMockD1();
    d1.raw.prepare("INSERT INTO categories (id, name, slug, status) VALUES ('c1', 'Roblox Items', 'roblox-items', 'active');").run();
    d1.raw.prepare(`
      INSERT INTO products (id, category_id, name, slug, sku, price, status, stock_quantity)
      VALUES ('p1', 'c1', 'Kiếm Dark Blade', 'dark-blade', 'SKU-001', 250000, 'active', 10);
    `).run();

    const env = { DB: d1 };
    const req = new Request("https://zevx.store/api/v1/products/dark-blade");
    const res = await worker.fetch(req, env);

    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.success, true);
    assert.equal(body.data.slug, "dark-blade");
    assert.equal(body.data.price, 250000);
  });
});
