/**
 * Automated Test Suite — ZevX Store — Phase 01: Project Foundation
 *
 * Kiểm tra đầy đủ 6 nhóm tiêu chuẩn:
 * 1. Project Integrity (Cấu trúc thư mục, tệp bắt buộc, cấu hình wrangler & package)
 * 2. JavaScript Syntax & Module Contracts
 * 3. Database Health Check (4 trạng thái: connected, not_configured, query_failed, recovered)
 * 4. Worker Routing & Static Assets Gate (Chặn HTML khi D1 lỗi, cho phép static assets, /api/health)
 * 5. Security & Privacy (Headers, CSP, không lộ SQL hay stack trace)
 * 6. Responsive & CSS Design Tokens (Breakpoints, reduced-motion, không icon đại trà)
 */

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");

// Dynamic imports of project modules
import worker from "../src/worker.js";
import {
  checkDatabaseHealth,
  renderDatabaseUnavailableHtml,
} from "../src/lib/database-health.js";
import {
  jsonResponse,
  htmlResponse,
  isHtmlRequest,
  isStaticAssetRequest,
} from "../src/lib/http.js";
import {
  SECURITY_HEADERS,
  applySecurityHeaders,
  getCacheControlHeader,
} from "../src/lib/security-headers.js";

// ==============================================================================
// 1. PROJECT INTEGRITY TESTS
// ==============================================================================
describe("1. Project Integrity Tests", () => {
  test("Cấu trúc các thư mục cốt lõi phải tồn tại", () => {
    const requiredDirs = [
      "public",
      "public/assets",
      "public/assets/css",
      "public/assets/js",
      "public/assets/images",
      "public/assets/animations",
      "src",
      "src/lib",
      "migrations",
      "tests",
      "docs",
    ];

    for (const dir of requiredDirs) {
      const fullPath = path.join(rootDir, dir);
      assert.ok(
        fs.existsSync(fullPath) && fs.statSync(fullPath).isDirectory(),
        `Thư mục bắt buộc thiếu: ${dir}`,
      );
    }
  });

  test("Các tệp nguồn và tài liệu bắt buộc phải tồn tại", () => {
    const requiredFiles = [
      "public/index.html",
      "public/404.html",
      "public/assets/css/main.css",
      "public/assets/css/responsive.css",
      "public/assets/js/main.js",
      "public/assets/js/api.js",
      "src/worker.js",
      "src/lib/database-health.js",
      "src/lib/http.js",
      "src/lib/security-headers.js",
      "migrations/README.md",
      "tests/phase01.test.js",
      "docs/ARCHITECTURE.md",
      "docs/CLOUDFLARE_SETUP.md",
      "docs/PHASE_STATUS.md",
      "package.json",
      "wrangler.toml",
      "README.md",
      "AGENTS.md",
      ".gitignore",
    ];

    for (const file of requiredFiles) {
      const fullPath = path.join(rootDir, file);
      assert.ok(
        fs.existsSync(fullPath) && fs.statSync(fullPath).isFile(),
        `Tệp bắt buộc thiếu: ${file}`,
      );
    }
  });

  test("package.json phải chứa đầy đủ các scripts cần thiết", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8"));
    assert.equal(pkg.name, "phuoc-nguyen-store");
    assert.ok(pkg.scripts.dev, "Thiếu script dev");
    assert.ok(pkg.scripts.deploy, "Thiếu script deploy");
    assert.ok(pkg.scripts.check, "Thiếu script check");
    assert.ok(pkg.scripts.test, "Thiếu script test");
    assert.ok(pkg.scripts["d1:create"], "Thiếu script d1:create");
    assert.ok(pkg.scripts["d1:check:local"], "Thiếu script d1:check:local");
    assert.ok(pkg.scripts["d1:check:remote"], "Thiếu script d1:check:remote");
    assert.ok(pkg.scripts["manifest:generate"], "Thiếu script manifest:generate");
    assert.equal(pkg.scripts["r2:create"], undefined, "Script r2:create phải được loại bỏ khi không dùng R2");
  });

  test("wrangler.toml phải cấu hình đúng Cloudflare Pages (phuoc-nguyen-store), bindings D1, tuyệt đối không chứa R2", () => {
    const wranglerContent = fs.readFileSync(path.join(rootDir, "wrangler.toml"), "utf8");

    assert.match(wranglerContent, /name\s*=\s*"phuoc-nguyen-store"/);
    assert.match(wranglerContent, /pages_build_output_dir\s*=\s*"\.\/dist"/);
    assert.match(wranglerContent, /\[\[d1_databases\]\]/);
    assert.match(wranglerContent, /binding\s*=\s*"DB"/);
    assert.match(wranglerContent, /database_name\s*=\s*"phuoc-nguyen-store-db"/);

    // Xác nhận loại bỏ hoàn toàn R2
    assert.doesNotMatch(wranglerContent, /\[\[r2_buckets\]\]/, "wrangler.toml không được chứa [[r2_buckets]]");
    assert.doesNotMatch(wranglerContent, /MEDIA_BUCKET/, "wrangler.toml không được chứa MEDIA_BUCKET");

    // Cấu hình backup cho standalone worker vẫn được bảo tồn
    if (fs.existsSync(path.join(rootDir, "wrangler.worker.backup.toml"))) {
      const backupContent = fs.readFileSync(path.join(rootDir, "wrangler.worker.backup.toml"), "utf8");
      assert.match(backupContent, /name\s*=\s*"phuoc-nguyen-store-worker"/);
      assert.match(backupContent, /main\s*=\s*"src\/worker\.js"/);
    }
  });
});

// ==============================================================================
// 2. JAVASCRIPT SYNTAX & MODULE CONTRACTS
// ==============================================================================
describe("2. JavaScript Module Contracts", () => {
  test("worker.js phải export default có hàm fetch", () => {
    assert.equal(typeof worker.fetch, "function");
  });

  test("database-health.js phải export checkDatabaseHealth và renderDatabaseUnavailableHtml", () => {
    assert.equal(typeof checkDatabaseHealth, "function");
    assert.equal(typeof renderDatabaseUnavailableHtml, "function");
  });

  test("http.js phải export jsonResponse, htmlResponse, isHtmlRequest, isStaticAssetRequest", () => {
    assert.equal(typeof jsonResponse, "function");
    assert.equal(typeof htmlResponse, "function");
    assert.equal(typeof isHtmlRequest, "function");
    assert.equal(typeof isStaticAssetRequest, "function");
  });

  test("security-headers.js phải export SECURITY_HEADERS, applySecurityHeaders, getCacheControlHeader", () => {
    assert.ok(SECURITY_HEADERS);
    assert.equal(typeof applySecurityHeaders, "function");
    assert.equal(typeof getCacheControlHeader, "function");
  });
});

// ==============================================================================
// 3. DATABASE HEALTH CHECK (4 STATES)
// ==============================================================================
describe("3. Database Health Check (4 States)", () => {
  test("Trạng thái 1: Database hoạt động (SELECT 1 trả về thành công)", async () => {
    const mockEnv = {
      DB: {
        prepare: (query) => {
          assert.match(query, /SELECT 1/i);
          return {
            first: async () => ({ ok: 1 }),
          };
        },
      },
    };

    const health = await checkDatabaseHealth(mockEnv);
    assert.equal(health.ok, true);
    assert.equal(health.state, "connected");
  });

  test("Trạng thái 2: D1 binding chưa được cấu hình (env.DB rỗng)", async () => {
    const emptyEnv = {};
    const health = await checkDatabaseHealth(emptyEnv);
    assert.equal(health.ok, false);
    assert.equal(health.state, "not_configured");
  });

  test("Trạng thái 3: D1 truy vấn thất bại (ném exception)", async () => {
    const failingEnv = {
      DB: {
        prepare: () => {
          return {
            first: async () => {
              throw new Error("Simulated D1 connection error");
            },
          };
        },
      },
    };

    const health = await checkDatabaseHealth(failingEnv);
    assert.equal(health.ok, false);
    assert.equal(health.state, "disconnected");
  });

  test("Trạng thái 4: D1 phục hồi sau lỗi (tự động hoạt động lại)", async () => {
    let shouldFail = true;
    const recoveringEnv = {
      DB: {
        prepare: () => ({
          first: async () => {
            if (shouldFail) throw new Error("Temporary failure");
            return { ok: 1 };
          },
        }),
      },
    };

    const healthFail = await checkDatabaseHealth(recoveringEnv);
    assert.equal(healthFail.ok, false);

    // Phục hồi kết nối
    shouldFail = false;
    const healthRecovered = await checkDatabaseHealth(recoveringEnv);
    assert.equal(healthRecovered.ok, true);
    assert.equal(healthRecovered.state, "connected");
  });
});

// ==============================================================================
// 4. WORKER ROUTING & STATIC ASSETS GATE
// ==============================================================================
describe("4. Worker Routing & Static Assets Gate", () => {
  function createMockEnv(d1Ready = true) {
    return {
      DB: {
        prepare: () => ({
          first: async () => (d1Ready ? { ok: 1 } : Promise.reject(new Error("D1 Error"))),
        }),
      },
      ASSETS: {
        fetch: async (req) => {
          const url = new URL(req.url);
          if (url.pathname.endsWith(".css")) {
            return new Response("/* main.css content */", {
              status: 200,
              headers: { "Content-Type": "text/css" },
            });
          }
          if (url.pathname.endsWith(".js")) {
            return new Response("// js content", {
              status: 200,
              headers: { "Content-Type": "application/javascript" },
            });
          }
          return new Response("<!doctype html><html><body>Storefront</body></html>", {
            status: 200,
            headers: { "Content-Type": "text/html" },
          });
        },
      },
    };
  }

  test("Phân loại request chính xác: isHtmlRequest và isStaticAssetRequest", () => {
    const htmlReq1 = new Request("http://localhost:8787/", { headers: { Accept: "text/html" } });
    const htmlReq2 = new Request("http://localhost:8787/index.html");
    const cssReq = new Request("http://localhost:8787/assets/css/main.css");
    const jsReq = new Request("http://localhost:8787/assets/js/main.js");
    const imgReq = new Request("http://localhost:8787/assets/images/banner.png");

    assert.equal(isHtmlRequest(htmlReq1, new URL(htmlReq1.url)), true);
    assert.equal(isHtmlRequest(htmlReq2, new URL(htmlReq2.url)), true);
    assert.equal(isStaticAssetRequest(new URL(cssReq.url)), true);
    assert.equal(isStaticAssetRequest(new URL(jsReq.url)), true);
    assert.equal(isStaticAssetRequest(new URL(imgReq.url)), true);
    assert.equal(isHtmlRequest(cssReq, new URL(cssReq.url)), false);
  });

  test("Khi D1 sẵn sàng: Cho phép hiển thị trang HTML bán hàng (200 OK)", async () => {
    const env = createMockEnv(true);
    const req = new Request("http://localhost:8787/", {
      headers: { Accept: "text/html" },
    });

    const res = await worker.fetch(req, env);
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.match(body, /Storefront/);
  });

  test("Khi D1 lỗi: BẮT BUỘC chặn trang HTML, trả 503 Maintenance Page", async () => {
    const env = createMockEnv(false);
    const req = new Request("http://localhost:8787/", {
      headers: { Accept: "text/html" },
    });

    const res = await worker.fetch(req, env);
    assert.equal(res.status, 503);
    const body = await res.text();
    assert.match(body, /Website tạm thời chưa sẵn sàng/);
    assert.doesNotMatch(body, /Storefront/);
  });

  test("Khi D1 lỗi: CSS và JS tĩnh vẫn được phục vụ mà KHÔNG bị lỗi theo", async () => {
    const env = createMockEnv(false); // D1 đang hỏng
    const reqCss = new Request("http://localhost:8787/assets/css/main.css");
    const reqJs = new Request("http://localhost:8787/assets/js/main.js");

    const resCss = await worker.fetch(reqCss, env);
    assert.equal(resCss.status, 200);
    assert.equal(resCss.headers.get("Content-Type"), "text/css");

    const resJs = await worker.fetch(reqJs, env);
    assert.equal(resJs.status, 200);
    assert.equal(resJs.headers.get("Content-Type"), "application/javascript");
  });

  test("GET /api/health trả về đúng định dạng contract khi D1 kết nối", async () => {
    const env = createMockEnv(true);
    const req = new Request("http://localhost:8787/api/health");

    const res = await worker.fetch(req, env);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.success, true);
    assert.equal(data.service, "phuoc-nguyen-store");
    assert.equal(data.database, "connected");
  });

  test("GET /api/health trả về 503 khi D1 mất kết nối", async () => {
    const env = createMockEnv(false);
    const req = new Request("http://localhost:8787/api/health");

    const res = await worker.fetch(req, env);
    assert.equal(res.status, 503);
    const data = await res.json();
    assert.equal(data.success, false);
    assert.equal(data.service, "phuoc-nguyen-store");
    assert.equal(data.database, "disconnected");
  });

  test("POST /api/health trả về 405 Method Not Allowed kèm header Allow", async () => {
    const env = createMockEnv(true);
    const req = new Request("http://localhost:8787/api/health", { method: "POST" });

    const res = await worker.fetch(req, env);
    assert.equal(res.status, 405);
    assert.equal(res.headers.get("Allow"), "GET, HEAD");
  });

  test("Endpoint API không tồn tại trả về 404 JSON", async () => {
    const env = createMockEnv(true);
    const req = new Request("http://localhost:8787/api/non-existent");

    const res = await worker.fetch(req, env);
    assert.equal(res.status, 404);
    const data = await res.json();
    assert.equal(data.success, false);
    assert.equal(data.error.code, "API_NOT_FOUND");
  });
});

// ==============================================================================
// 5. SECURITY & PRIVACY TESTS
// ==============================================================================
describe("5. Security & Privacy Tests", () => {
  test("Mọi response phải có HTTP Security Headers đầy đủ", async () => {
    const dummyRes = new Response("ok", { status: 200 });
    const secured = applySecurityHeaders(dummyRes);

    assert.equal(secured.headers.get("X-Content-Type-Options"), "nosniff");
    assert.equal(secured.headers.get("X-Frame-Options"), "DENY");
    assert.equal(secured.headers.get("Referrer-Policy"), "strict-origin-when-cross-origin");
    assert.ok(secured.headers.get("Content-Security-Policy"));
    assert.ok(secured.headers.get("Permissions-Policy"));
  });

  test("Request qua HTTPS phải có Strict-Transport-Security", () => {
    const dummyRes = new Response("ok", { status: 200 });
    const httpsReq = new Request("https://zevx-store.example.com/");
    const secured = applySecurityHeaders(dummyRes, httpsReq);

    assert.ok(secured.headers.get("Strict-Transport-Security"));
  });

  test("Trang lỗi 503 không để lộ stack trace, bí mật hoặc SQL nội bộ", () => {
    const html1 = renderDatabaseUnavailableHtml("not_configured");
    const html2 = renderDatabaseUnavailableHtml("disconnected");

    for (const html of [html1, html2]) {
      assert.doesNotMatch(html, /SELECT 1/i);
      assert.doesNotMatch(html, /at\s+[\w\d_]+\s+\(/i); // Không có stack trace dạng "at func ("
      assert.doesNotMatch(html, /00000000-0000/); // Không lộ database id
      assert.doesNotMatch(html, /sqlite/i);
    }
  });

  test("Response API lỗi không để lộ stack trace hay thông tin nhạy cảm", async () => {
    const env = {
      DB: {
        prepare: () => ({
          first: async () => {
            throw new Error("SECRET_PASSWORD_OR_INTERNAL_CRASH_INFO");
          },
        }),
      },
    };
    const req = new Request("http://localhost:8787/api/health");
    const res = await worker.fetch(req, env);
    const json = await res.json();

    assert.doesNotMatch(JSON.stringify(json), /SECRET_PASSWORD/);
    assert.doesNotMatch(JSON.stringify(json), /INTERNAL_CRASH_INFO/);
  });
});

// ==============================================================================
// 6. RESPONSIVE & CSS DESIGN TOKENS
// ==============================================================================
describe("6. Responsive & CSS Design Tokens", () => {
  test("main.css phải định nghĩa đầy đủ Design Tokens", () => {
    const css = fs.readFileSync(path.join(rootDir, "public/assets/css/main.css"), "utf8");

    const requiredTokens = [
      "--color-bg",
      "--color-surface",
      "--color-text",
      "--color-primary",
      "--color-accent",
      "--color-border",
      "--color-success",
      "--color-warning",
      "--color-danger",
      "--radius-sm",
      "--radius-md",
      "--radius-lg",
      "--space-1",
      "--space-4",
      "--shadow-sm",
      "--shadow-md",
      "--transition-fast",
    ];

    for (const token of requiredTokens) {
      assert.ok(css.includes(token), `main.css thiếu token: ${token}`);
    }
  });

  test("responsive.css phải hỗ trợ đầy đủ các breakpoint theo tiêu chuẩn", () => {
    const respCss = fs.readFileSync(path.join(rootDir, "public/assets/css/responsive.css"), "utf8");

    assert.ok(respCss.includes("360px"), "responsive.css thiếu breakpoint 360px");
    assert.ok(respCss.includes("390px"), "responsive.css thiếu breakpoint 390px");
    assert.ok(respCss.includes("430px"), "responsive.css thiếu breakpoint 430px");
    assert.ok(respCss.includes("768px"), "responsive.css thiếu breakpoint 768px");
    assert.ok(respCss.includes("1024px"), "responsive.css thiếu breakpoint 1024px");
    assert.ok(respCss.includes("1440px") || respCss.includes("1366px"), "responsive.css thiếu breakpoint desktop");
    assert.ok(respCss.includes("prefers-reduced-motion"), "responsive.css thiếu hỗ trợ prefers-reduced-motion");
  });

  test("Tuyệt đối không sử dụng thư viện icon đại trà trong HTML và CSS", () => {
    const indexHtml = fs.readFileSync(path.join(rootDir, "public/index.html"), "utf8");
    const mainCss = fs.readFileSync(path.join(rootDir, "public/assets/css/main.css"), "utf8");

    const prohibitedTerms = [
      "font-awesome",
      "fontawesome",
      "lucide",
      "material-icons",
      "fa-solid",
      "fa-brands",
    ];

    for (const term of prohibitedTerms) {
      assert.ok(!indexHtml.toLowerCase().includes(term), `index.html chứa icon đại trà cấm: ${term}`);
      assert.ok(!mainCss.toLowerCase().includes(term), `main.css chứa icon đại trà cấm: ${term}`);
    }
  });
});
