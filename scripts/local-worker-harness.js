import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

import worker from "../src/worker.js";
import { UserService } from "../src/services/user.service.js";
import { OrderService } from "../src/services/order.service.js";
import { CartService } from "../src/services/cart.service.js";
import { createAdminProvisionData } from "./provision-admin.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const rootDir = path.resolve(__dirname, "..");
export const publicDir = path.join(rootDir, "public");

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".mp4": "video/mp4",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
};

export function createInMemoryD1({ seedCatalog = true } = {}) {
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

  if (seedCatalog) {
    const seedSql = fs.readFileSync(path.join(rootDir, "seeds", "seed.sql"), "utf8");
    db.exec(seedSql);
    // Add one explicit out-of-stock item for state verification
    db.prepare(`
      INSERT OR IGNORE INTO products (id, category_id, name, slug, sku, short_description, description, thumbnail_url, price, original_price, product_type, status, featured, stock_quantity, sold_count, views_count)
      VALUES 
      ('prod_test_acc_1', 'cat_accounts', 'Tai Khoan Test 01', 'tai-khoan-test-01', 'ZX-ACC-001', 'Mo ta', 'Chi tiet', '/assets/images/products/prod-blox-account.webp', 150000, 200000, 'digital', 'active', 1, 10, 5, 100),
      ('prod_test_acc_2', 'cat_accounts', 'Tai Khoan Test 02', 'tai-khoan-test-02', 'ZX-ACC-002', 'Mo ta', 'Chi tiet', '/assets/images/products/prod-blox-account.webp', 250000, 300000, 'digital', 'active', 0, 5, 2, 80),
      ('prod_test_pc_1', 'cat_pc', 'Phan Mem PC Test', 'phan-mem-pc-test', 'ZX-PC-001', 'Mo ta', 'Chi tiet', '/assets/images/products/prod-vip-server.webp', 100000, 120000, 'digital', 'active', 1, 20, 10, 200),
      ('prod_out_of_stock', 'cat_accounts', 'Tai Khoan Het Hang', 'tai-khoan-het-hang', 'ZX-ACC-OUT', 'Mo ta', 'Chi tiet', '/assets/images/products/prod-kitsune.webp', 520000, 650000, 'digital', 'active', 0, 0, 0, 0)
    `).run();
  }

  function createStmt(sql, boundParams = []) {
    return {
      bind(...params) {
        return createStmt(sql, params);
      },
      async first(col) {
        const stmt = db.prepare(sql);
        const row = stmt.get(...boundParams);
        if (!row) return null;
        if (col && typeof col === "string") return row[col];
        return row;
      },
      async all() {
        const stmt = db.prepare(sql);
        const rows = stmt.all(...boundParams);
        return { results: rows, success: true, meta: { changes: 0 } };
      },
      async run() {
        const stmt = db.prepare(sql);
        const info = stmt.run(...boundParams);
        return {
          success: true,
          meta: {
            changes: info.changes,
            last_row_id: Number(info.lastInsertRowid),
          },
        };
      },
    };
  }

  return {
    rawDb: db,
    prepare(sql) {
      return createStmt(sql);
    },
    async batch(stmts) {
      db.exec("BEGIN TRANSACTION;");
      try {
        const results = [];
        for (const s of stmts) {
          results.push(await s.run());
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

export function createStaticAssetsBinding() {
  return {
    async fetch(request) {
      const url = new URL(request.url);
      let pathname = decodeURIComponent(url.pathname);
      if (pathname === "/") pathname = "/index.html";
      if (pathname.endsWith("/")) pathname += "index.html";

      // Block _worker.js per .assetsignore
      if (pathname === "/_worker.js") {
        return new Response("Not Found", { status: 404 });
      }

      const normalized = path.normalize(pathname).replace(/^(\.\.[/\\])+/, "");
      const fullPath = path.join(publicDir, normalized);

      if (!fullPath.startsWith(publicDir)) {
        return new Response("Forbidden", { status: 403 });
      }

      if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
        const ext = path.extname(fullPath).toLowerCase();
        const contentType = MIME_TYPES[ext] || "application/octet-stream";
        const stat = fs.statSync(fullPath);
        const totalSize = stat.size;
        const rangeHeader = request.headers.get("Range");

        if (rangeHeader && rangeHeader.startsWith("bytes=")) {
          const parts = rangeHeader.slice(6).split("-");
          const start = parseInt(parts[0], 10) || 0;
          const end = parts[1] ? parseInt(parts[1], 10) : totalSize - 1;

          if (start < totalSize && end >= start) {
            const chunkSize = end - start + 1;
            const buf = Buffer.alloc(chunkSize);
            const fd = fs.openSync(fullPath, "r");
            fs.readSync(fd, buf, 0, chunkSize, start);
            fs.closeSync(fd);

            return new Response(buf, {
              status: 206,
              headers: {
                "Content-Type": contentType,
                "Content-Range": `bytes ${start}-${end}/${totalSize}`,
                "Accept-Ranges": "bytes",
                "Content-Length": String(chunkSize),
              },
            });
          }
        }

        const bytes = fs.readFileSync(fullPath);
        return new Response(bytes, {
          status: 200,
          headers: {
            "Content-Type": contentType,
            "Accept-Ranges": "bytes",
            "Content-Length": String(totalSize),
          },
        });
      }

      // Cloudflare Pages / Static Assets 404.html fallback for HTML navigation
      const accept = request.headers.get("Accept") || "";
      if (accept.includes("text/html") || pathname.endsWith(".html")) {
        const notFoundPath = path.join(publicDir, "404.html");
        if (fs.existsSync(notFoundPath)) {
          return new Response(fs.readFileSync(notFoundPath), {
            status: 404,
            headers: { "Content-Type": "text/html; charset=utf-8" },
          });
        }
      }

      return new Response("Not Found", {
        status: 404,
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      });
    },
  };
}

export async function startLocalWorkerServer({ port = 4180 } = {}) {
  const d1 = createInMemoryD1({ seedCatalog: true });
  const emptyD1 = createInMemoryD1({ seedCatalog: false });
  const assets = createStaticAssetsBinding();

  // Seed test customer + session + cart + order
  const customerReg = await UserService.register(d1, {
    username: "zevx_buyer",
    email: "buyer@zevx.local",
    password: "BuyerTestPassword123!",
    full_name: "Nguyễn Minh Khôi",
    phone: "0912345678",
  });

  // Add item to customer cart
  await CartService.addItem(d1, {
    userId: customerReg.user.id,
    productId: "prod_test_acc_1",
    quantity: 1,
  });

  // Create a pending order for customer
  const createdOrder = await OrderService.createOrder(d1, {
    userId: customerReg.user.id,
    customerName: "Nguyễn Minh Khôi",
    customerEmail: "buyer@zevx.local",
    customerPhone: "0912345678",
    shippingAddress: "Roblox Username: KhoiBloxVN",
    paymentMethod: "bank_transfer",
    items: [{ productId: "prod_test_pc_1", quantity: 1 }],
    note: "Giao qua Gamepass chính chủ",
  });

  // Provision test super_admin + login session
  const adminReg = await UserService.register(d1, {
    username: "zevx_superadmin",
    email: "admin@zevx.local",
    password: "AdminTestPassword123!",
    full_name: "Quản Trị Viên ZevX",
  });
  d1.rawDb
    .prepare(`UPDATE users SET role = 'super_admin' WHERE id = ?`)
    .run(adminReg.user.id);
  const adminLogin = { token: adminReg.token };

  // Provision test regular admin + login session
  const regularAdminReg = await UserService.register(d1, {
    username: "zevx_regular_admin",
    email: "regular_admin@zevx.local",
    password: "AdminTestPassword123!",
    full_name: "Admin Điều Hành ZevX",
  });
  d1.rawDb
    .prepare(`UPDATE users SET role = 'admin' WHERE id = ?`)
    .run(regularAdminReg.user.id);

  // Configure non-secret demo bank settings in site_settings so Manual VietQR renders real server response
  d1.rawDb
    .prepare(
      `INSERT OR REPLACE INTO site_settings (id, setting_key, setting_value, setting_type) VALUES
       ('set_bank_id', 'bank_id', 'MB', 'string'),
       ('set_bank_name', 'bank_name', 'MB Bank', 'string'),
       ('set_bank_acc', 'bank_account_no', '0388889999', 'string'),
       ('set_bank_owner', 'bank_account_name', 'ZEVX DIGITAL STORE', 'string')`
    )
    .run();

  const baseEnv = {
    DB: d1,
    ASSETS: assets,
    APP_NAME: "ZevX Store",
    APP_ENV: "development",
    BANK_ID: "MB",
    BANK_NAME: "MB Bank",
    BANK_ACCOUNT_NO: "0388889999",
    BANK_ACCOUNT_NAME: "ZEVX DIGITAL STORE",
    MANUAL_BANK_CODE: "MB",
    MANUAL_BANK_NAME: "MB Bank",
    MANUAL_BANK_ACCOUNT: "0388889999",
    MANUAL_BANK_ACCOUNT_NAME: "ZEVX DIGITAL STORE",
    SEPAY_BANK_CODE: "MB",
    SEPAY_BANK_ACCOUNT: "0388889999",
    SEPAY_BANK_ACCOUNT_NAME: "ZEVX DIGITAL STORE",
  };

  const server = http.createServer(async (req, res) => {
    try {
      const listeningPort = server.address() ? server.address().port : port;
      const origin = `http://127.0.0.1:${listeningPort}`;
      const fullUrl = new URL(req.url, origin);
      const simMode = req.headers["x-sim-mode"] || fullUrl.searchParams.get("__sim") || "";

      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const bodyBuffer = Buffer.concat(chunks);

      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (Array.isArray(v)) headers.set(k, v.join(", "));
        else if (v !== undefined) headers.set(k, v);
      }
      if (!headers.has("Origin") && req.method !== "GET" && req.method !== "HEAD") {
        headers.set("Origin", origin);
      }

      const cleanUrl = new URL(fullUrl.toString());
      cleanUrl.searchParams.delete("__sim");

      const webReq = new Request(cleanUrl.toString(), {
        method: req.method,
        headers,
        body: ["GET", "HEAD"].includes(req.method) ? undefined : bodyBuffer,
      });

      let envToUse = baseEnv;
      if (simMode === "db_down") {
        envToUse = {
          ...baseEnv,
          DB: {
            prepare() {
              throw new Error("Simulated D1 Outage");
            },
          },
        };
      } else if (simMode === "empty_catalog") {
        envToUse = { ...baseEnv, DB: emptyD1 };
      } else if (simMode === "api_error" && cleanUrl.pathname.startsWith("/api/v1/")) {
        res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
        res.end(
          JSON.stringify({
            success: false,
            error: { code: "SIMULATED_API_ERROR", message: "Máy chủ tạm thời gián đoạn kết nối dữ liệu." },
          })
        );
        return;
      }

      const webRes = await worker.fetch(webReq, envToUse);
      const resHeaders = {};
      webRes.headers.forEach((val, key) => {
        resHeaders[key] = val;
      });
      const arrayBuf = await webRes.arrayBuffer();
      res.writeHead(webRes.status, resHeaders);
      res.end(Buffer.from(arrayBuf));
    } catch (err) {
      res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Harness Error: " + err.message);
    }
  });

  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  const assignedPort = server.address().port;

  return {
    server,
    port: assignedPort,
    origin: `http://127.0.0.1:${assignedPort}`,
    d1,
    fixtures: {
      customerToken: customerReg.token,
      adminToken: adminLogin.token,
      superAdminToken: adminLogin.token,
      regularAdminToken: regularAdminReg.token,
      orderCode: createdOrder.order.order_code,
      orderAccessToken: createdOrder.accessToken,
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
