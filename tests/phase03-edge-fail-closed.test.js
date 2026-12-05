/**
 * PHASE 03 — SECURITY CENTER DATABASE FAILURE & EDGE ENFORCEMENT HARDENING SUITE
 *
 * Bao phủ đầy đủ toàn bộ kịch bản kiểm thử fail-closed, fault injection, edge cache,
 * concurrent invalidation, IPv4/IPv6/IPv4-mapped IPv6, route policy matrix và CIDR collision:
 * 1. Phân biệt rõ 3 trạng thái của `findActiveBlockForIp()` (blocked / not_blocked / unverifiable)
 *    cùng `schema_missing` khi chưa migrate 0024.
 * 2. Fault injection đầy đủ: `SQLITE_BUSY`, DB timeout, connection drop, query error,
 *    `schema_corruption` (no such column / malformed row / invalid expiry / bad JSON),
 *    `getPolicy` thành công nhưng `findActiveBlockForIp` lỗi, và `SECURITY_DB` binding không hợp lệ.
 * 3. Ma trận chính sách route 9 nhóm:
 *    - Fail-open: Health Check (`/api/health`, `/api/v1/health/schema`), Static Assets (`/assets/...`).
 *    - Webhook protection: `/api/webhooks/*`, `/api/v1/webhooks/*` không chết oan khi Security DB lỗi hay bị `auto_risk`,
 *      nhưng vẫn thi hành `manual` block hợp lệ.
 *    - Fail-Closed 503: Authentication, Checkout, Payment, Admin, Security Center, Public Storefront (`/` & API & `/sitemap.xml`).
 *    - Degraded Mode: Không đánh sập storefront khi chỉ thiếu bảng Migration 0024, nhưng từ chối tạo/sửa Security Center.
 * 4. Edge Cache TTL 5s & Concurrent Mutation Safety:
 *    - Không cache trạng thái lỗi DB hoặc `schema_missing`.
 *    - Temporary block tự hết hạn đúng theo `expires_at`, không dính hết TTL 5s.
 *    - Manual block, revoke block, allowlist update invalidate đúng phạm vi ngay lập tức.
 *    - Concurrent lookup chồng lấn mutation không thể ghi đè kết quả cũ (`not_blocked`) vào cache.
 *    - Bounded LRU eviction <= 500 IPs.
 * 5. IP Parsing & Collision Hardening:
 *    - IPv4-mapped IPv6 (`::ffff:198.51.100.x`, `::ffff:xxxx:yyyy`, `/120`), leading zero,
 *      invalid CIDR bounds, reserved CIDR overlap (`126.0.0.0/7`, `192.168.0.0/15`),
 *      spoofed `X-Forwarded-For` mọi môi trường, malformed `CF-Connecting-IP`,
 *      và deterministic priority selection khi nhiều CIDR/IP trùng khớp.
 */

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import worker from "../src/worker.js";
import {
  SECURITY_BLOCK_STATUS,
  SecurityRepository,
  classifySecurityDbError,
} from "../src/db/security.repository.js";
import {
  SECURITY_ROUTE_CATEGORY,
  classifySecurityRoute,
  enforceActiveIpControls,
  invalidateEdgeSecurityCache,
} from "../src/services/security/edge-enforcement.service.js";
import { AdminSecurityService } from "../src/services/admin/security.service.js";
import {
  canonicalizeIp,
  cidrsOverlap,
  ipMatchesTarget,
  isPrivateOrReservedIp,
  parseTargetIpOrCidr,
} from "../src/lib/ip-utils.js";
import { getObservedClientIp } from "../src/lib/security-defense.js";
import { getClientIp } from "../src/lib/rate-limit.js";
import { ServiceUnavailableError } from "../src/lib/errors.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");

function createD1Database({ include0024 = true } = {}) {
  const rawDb = new DatabaseSync(":memory:");
  rawDb.exec("PRAGMA foreign_keys = ON;");

  const migrationsDir = path.join(rootDir, "migrations");
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .filter((f) => include0024 || !f.startsWith("0024_"));

  for (const file of files) {
    rawDb.exec(fs.readFileSync(path.join(migrationsDir, file), "utf8"));
  }

  function createStmt(sql, boundParams = []) {
    return {
      bind(...params) {
        return createStmt(sql, params);
      },
      async first() {
        return rawDb.prepare(sql).get(...boundParams) || null;
      },
      async all() {
        return { results: rawDb.prepare(sql).all(...boundParams), meta: {} };
      },
      async run() {
        const res = rawDb.prepare(sql).run(...boundParams);
        return {
          meta: {
            changes: res.changes,
            last_row_id: Number(res.lastInsertRowid),
          },
        };
      },
    };
  }

  return {
    raw: rawDb,
    prepare(sql) {
      return createStmt(sql);
    },
    async batch(statements) {
      rawDb.exec("BEGIN TRANSACTION;");
      try {
        const out = [];
        for (const st of statements) {
          out.push(await st.run());
        }
        rawDb.exec("COMMIT;");
        return out;
      } catch (err) {
        rawDb.exec("ROLLBACK;");
        throw err;
      }
    },
  };
}

function createEnv(db, extra = {}) {
  return {
    APP_ENV: "production",
    DB: db,
    ASSETS: {
      async fetch(req) {
        const u = new URL(req.url);
        if (u.pathname.endsWith(".css")) {
          return new Response("body{color:#fff}", {
            status: 200,
            headers: { "Content-Type": "text/css" },
          });
        }
        if (u.pathname.endsWith(".js")) {
          return new Response("console.log('ok');", {
            status: 200,
            headers: { "Content-Type": "application/javascript" },
          });
        }
        return new Response("<!doctype html><html><body>Storefront OK</body></html>", {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      },
    },
    ...extra,
  };
}

function wrapDbWithFault(baseDb, interceptFn) {
  return {
    prepare(sql) {
      const intercepted = interceptFn(sql, () => baseDb.prepare(sql));
      if (intercepted) return intercepted;
      return baseDb.prepare(sql);
    },
    async batch(stmts) {
      return baseDb.batch(stmts);
    },
  };
}

function createFailingStmt(errOrFn) {
  const exec = async () => {
    const err = typeof errOrFn === "function" ? await errOrFn() : errOrFn;
    throw err;
  };
  return {
    bind() {
      return this;
    },
    first: exec,
    all: exec,
    run: exec,
  };
}

const SUPER_ADMIN = {
  id: "usr_super_phase03",
  username: "super_sec_03",
  email: "sec03@zevx.store",
  role: "super_admin",
};

describe("Phase 03 — Security Center DB Failure & Edge Enforcement Hardening", () => {
  describe("1. Error Classification & Three-State `findActiveBlockForIp()` Contract", () => {
    test("Phân biệt rõ blocked, not_blocked, schema_missing (0024) và các lỗi DB unverifiable", async () => {
      const dbReady = createD1Database({ include0024: true });
      const dbNo0024 = createD1Database({ include0024: false });

      // State B: verified not_blocked
      const notBlocked = await SecurityRepository.findActiveBlockForIp(dbReady, "198.51.100.10");
      assert.equal(notBlocked.status, SECURITY_BLOCK_STATUS.NOT_BLOCKED);
      assert.equal(notBlocked.blocked, false);
      assert.equal(notBlocked.verified, true);
      assert.equal(notBlocked.schemaReady, true);
      assert.equal(notBlocked.block, null);

      // State A: verified blocked
      await SecurityRepository.insertIpBlock(dbReady, {
        id: "blk_3state_1",
        target: "198.51.100.10",
        scopeType: "ip",
        actionMode: "block",
        sourceType: "manual",
        reason: "Phase 03 verification block",
        expiresAt: null,
      });
      const blocked = await SecurityRepository.findActiveBlockForIp(dbReady, "198.51.100.10");
      assert.equal(blocked.status, SECURITY_BLOCK_STATUS.BLOCKED);
      assert.equal(blocked.blocked, true);
      assert.equal(blocked.verified, true);
      assert.equal(blocked.block?.id, "blk_3state_1");

      // State schema_missing (bảng 0024 chưa migrate)
      const missingSchema = await SecurityRepository.findActiveBlockForIp(dbNo0024, "198.51.100.10");
      assert.equal(missingSchema.status, SECURITY_BLOCK_STATUS.SCHEMA_MISSING);
      assert.equal(missingSchema.blocked, false);
      assert.equal(missingSchema.verified, false);
      assert.equal(missingSchema.schemaReady, false);
      assert.equal(missingSchema.failureKind, "schema_missing");

      const schemaDiag = await SecurityRepository.checkSchemaReady(dbNo0024);
      assert.equal(schemaDiag.ready, false);
      assert.equal(schemaDiag.state, "schema_missing");
      assert.ok(schemaDiag.missingTables.includes("security_ip_blocks"));

      // Invalid binding
      const nullBinding = await SecurityRepository.findActiveBlockForIp(null, "198.51.100.10");
      assert.equal(nullBinding.status, SECURITY_BLOCK_STATUS.UNVERIFIABLE);
      assert.equal(nullBinding.blocked, null);
      assert.equal(nullBinding.verified, false);
      assert.equal(nullBinding.failureKind, "invalid_binding");

      // Invalid IP
      const badIp = await SecurityRepository.findActiveBlockForIp(dbReady, "not-an-ip");
      assert.equal(badIp.status, SECURITY_BLOCK_STATUS.UNVERIFIABLE);
      assert.equal(badIp.blocked, null);
      assert.equal(badIp.failureKind, "invalid_ip");

      // Fault matrix: SQLITE_BUSY, timeout, connection drop, schema corruption, generic error
      const faultCases = [
        { msg: "SQLITE_BUSY: database is locked", expectedKind: "db_busy", retryable: true },
        { msg: "D1_ERROR: statement timeout exceeded (ETIMEDOUT)", expectedKind: "db_timeout", retryable: true },
        { msg: "ECONNRESET: upstream D1 socket connection dropped", expectedKind: "connection_failure", retryable: true },
        { msg: "SqliteError: no such column: action_mode", expectedKind: "schema_corruption", retryable: false },
        { msg: "SQLITE_CORRUPT: database disk image is malformed", expectedKind: "schema_corruption", retryable: false },
        { msg: "SqliteError: no such table: non_existent_corrupt_table", expectedKind: "schema_corruption", retryable: false },
        { msg: "D1_ERROR: internal executor failure", expectedKind: "query_error", retryable: false },
      ];

      for (const fc of faultCases) {
        const classified = classifySecurityDbError(new Error(fc.msg));
        assert.equal(classified.kind, fc.expectedKind, `classifySecurityDbError(${fc.msg})`);
        assert.equal(classified.retryable, fc.retryable);

        const faultyDb = wrapDbWithFault(dbReady, (sql) => {
          if (sql.includes("FROM security_ip_blocks")) {
            return createFailingStmt(new Error(fc.msg));
          }
          return null;
        });

        // Lưu ý quan trọng: trong dbReady có sẵn lệnh block của 198.51.100.10!
        // Lỗi DB TUYỆT ĐỐI không được trả null hay "not_blocked".
        const res = await SecurityRepository.findActiveBlockForIp(faultyDb, "198.51.100.10");
        assert.equal(res.status, SECURITY_BLOCK_STATUS.UNVERIFIABLE, `Failed on fault: ${fc.msg}`);
        assert.equal(res.blocked, null);
        assert.equal(res.verified, false);
        assert.equal(res.failureKind, fc.expectedKind);
        assert.equal(res.block, null);
      }

      // Corrupt result shape (results is null / invalid row missing action_mode or malformed expires_at)
      const corruptShapeDb = wrapDbWithFault(dbReady, (sql) => {
        if (sql.includes("FROM security_ip_blocks")) {
          return {
            bind() {
              return this;
            },
            async all() {
              return { results: [{ id: "bad", status: "active", target: "198.51.100.10", action_mode: "bogus" }] };
            },
          };
        }
        return null;
      });
      const corruptRes = await SecurityRepository.findActiveBlockForIp(corruptShapeDb, "198.51.100.10");
      assert.equal(corruptRes.status, SECURITY_BLOCK_STATUS.UNVERIFIABLE);
      assert.equal(corruptRes.failureKind, "schema_corruption");

      // Corrupt checkSchemaReady under SQLITE_CORRUPT vs schema_missing
      const corruptSchemaDb = wrapDbWithFault(dbReady, (sql) => {
        if (sql.includes("sqlite_master")) {
          return createFailingStmt(new Error("SQLITE_CORRUPT: malformed schema"));
        }
        return null;
      });
      const badSchemaCheck = await SecurityRepository.checkSchemaReady(corruptSchemaDb);
      assert.equal(badSchemaCheck.ready, false);
      assert.equal(badSchemaCheck.state, "db_error");
      assert.equal(badSchemaCheck.failureKind, "schema_corruption");
    });
  });

  describe("2. Fail-Closed Route Policy Matrix & Fault Injection via HTTP Worker", () => {
    test("Phân loại chính xác 9 nhóm route theo fail-open / fail-closed / degraded mode", () => {
      assert.equal(classifySecurityRoute("GET", "/api/health").category, SECURITY_ROUTE_CATEGORY.HEALTH_CHECK);
      assert.equal(classifySecurityRoute("GET", "/api/v1/health/schema").onDbFailure, "fail_open");

      assert.equal(classifySecurityRoute("GET", "/assets/css/main.css").category, SECURITY_ROUTE_CATEGORY.STATIC_ASSET);
      assert.equal(classifySecurityRoute("HEAD", "/admin/assets/js/app.js").onDbFailure, "fail_open");

      assert.equal(classifySecurityRoute("POST", "/api/webhooks/payos").category, SECURITY_ROUTE_CATEGORY.WEBHOOK);
      assert.equal(classifySecurityRoute("POST", "/api/v1/webhooks/sepay").onDbFailure, "fail_open");

      assert.equal(classifySecurityRoute("GET", "/api/v1/admin/security/summary").category, SECURITY_ROUTE_CATEGORY.SECURITY_CENTER);
      assert.equal(classifySecurityRoute("GET", "/api/v1/admin/security/summary").onDbFailure, "fail_closed_503");

      assert.equal(classifySecurityRoute("GET", "/api/v1/admin/users").category, SECURITY_ROUTE_CATEGORY.ADMIN);
      assert.equal(classifySecurityRoute("GET", "/seller/orders").category, SECURITY_ROUTE_CATEGORY.ADMIN);

      assert.equal(classifySecurityRoute("POST", "/api/v1/auth/login").category, SECURITY_ROUTE_CATEGORY.AUTHENTICATION);
      assert.equal(classifySecurityRoute("PUT", "/api/v1/account/password").category, SECURITY_ROUTE_CATEGORY.AUTHENTICATION);

      assert.equal(classifySecurityRoute("POST", "/api/v1/payments/sepay").category, SECURITY_ROUTE_CATEGORY.PAYMENT);
      assert.equal(classifySecurityRoute("POST", "/api/v1/wallet/topup").category, SECURITY_ROUTE_CATEGORY.PAYMENT);

      assert.equal(classifySecurityRoute("POST", "/api/v1/orders").category, SECURITY_ROUTE_CATEGORY.CHECKOUT);
      assert.equal(classifySecurityRoute("GET", "/checkout").category, SECURITY_ROUTE_CATEGORY.CHECKOUT);

      assert.equal(classifySecurityRoute("GET", "/").category, SECURITY_ROUTE_CATEGORY.PUBLIC_STOREFRONT);
      assert.equal(classifySecurityRoute("GET", "/api/v1/products").category, SECURITY_ROUTE_CATEGORY.PUBLIC_STOREFRONT);
    });

    test("getPolicy thành công nhưng findActiveBlockForIp lỗi phải fail-closed 503 ở mọi route không miễn trừ", async () => {
      const baseDb = createD1Database({ include0024: true });

      // Chèn sẵn block thật trong DB để chứng minh attacker IP KHÔNG BAO GIỜ lọt qua khi query block gặp lỗi
      await SecurityRepository.insertIpBlock(baseDb, {
        id: "blk_partial_fail",
        target: "203.0.113.88",
        scopeType: "ip",
        actionMode: "block",
        sourceType: "manual",
        reason: "Blocked attacker during DB fault",
        expiresAt: null,
      });

      const partialFaultSecDb = wrapDbWithFault(baseDb, (sql) => {
        if (sql.includes("FROM security_ip_blocks")) {
          return createFailingStmt(new Error("SQLITE_BUSY: security_ip_blocks table is locked"));
        }
        return null;
      });

      // Lưu ý: DB chính vẫn khỏe, chỉ SECURITY_DB (hoặc bảng security_ip_blocks) lỗi sau khi policy đã đọc thành công!
      const env = createEnv(baseDb, { SECURITY_DB: partialFaultSecDb });
      const attackerHeaders = { "CF-Connecting-IP": "203.0.113.88" };

      // 1. Sensitive & public routes MUST fail-closed with 503
      const failClosedUrls = [
        { method: "POST", url: "https://zevx.test/api/v1/auth/login", body: "{}" },
        { method: "POST", url: "https://zevx.test/api/v1/orders", body: "{}" },
        { method: "POST", url: "https://zevx.test/api/v1/wallet/topup", body: "{}" },
        { method: "GET", url: "https://zevx.test/api/v1/admin/users" },
        { method: "GET", url: "https://zevx.test/api/v1/admin/security/summary" },
        { method: "GET", url: "https://zevx.test/api/v1/products" },
        { method: "GET", url: "https://zevx.test/" },
      ];

      for (const tc of failClosedUrls) {
        const res = await worker.fetch(
          new Request(tc.url, {
            method: tc.method,
            headers: {
              ...attackerHeaders,
              Accept: tc.url.endsWith("/") ? "text/html" : "application/json",
              ...(tc.body ? { "Content-Type": "application/json" } : {}),
            },
            body: tc.body,
          }),
          env
        );
        assert.equal(res.status, 503, `Expected 503 fail-closed for ${tc.method} ${tc.url}`);
        const text = await res.text();
        assert.doesNotMatch(text, /SQLITE_BUSY|FROM security_ip_blocks/i, "Must not leak internal SQL error");
        if (tc.url.includes("/api/")) {
          const json = JSON.parse(text);
          assert.equal(json.error?.code, "SECURITY_ENFORCEMENT_UNAVAILABLE");
        } else {
          assert.match(text, /Website tạm thời chưa sẵn sàng/);
        }
      }

      // 2. Health checks & static assets MUST remain operational (fail-open at edge)
      const healthRes = await worker.fetch(
        new Request("https://zevx.test/api/health", { headers: attackerHeaders }),
        env
      );
      assert.equal(healthRes.status, 200);

      const cssRes = await worker.fetch(
        new Request("https://zevx.test/assets/css/main.css", { headers: attackerHeaders }),
        env
      );
      assert.equal(cssRes.status, 200);

      // 3. Payment webhooks stay protected from Security DB failure (bypass edge outage, reach signature verification -> 401/403/400)
      const webhookRes = await worker.fetch(
        new Request("https://zevx.test/api/webhooks/payos", {
          method: "POST",
          headers: { ...attackerHeaders, "Content-Type": "application/json" },
          body: JSON.stringify({ code: "00", data: { orderCode: 123 } }),
        }),
        env
      );
      assert.notEqual(webhookRes.status, 503, "Webhook must NOT fail 503 solely due to Security DB outage");
    });

    test("Invalid SECURITY_DB binding KHÔNG âm thầm fallback sang DB chính mà fail-closed 503", async () => {
      const baseDb = createD1Database({ include0024: true });
      const badBindings = [null, {}, "invalid-string", 123];

      for (const brokenBinding of badBindings) {
        const env = createEnv(baseDb, { SECURITY_DB: brokenBinding });

        const loginRes = await worker.fetch(
          new Request("https://zevx.test/api/v1/auth/login", {
            method: "POST",
            headers: { "CF-Connecting-IP": "198.51.100.77", "Content-Type": "application/json" },
            body: JSON.stringify({ email: "a@b.vn", password: "x" }),
          }),
          env
        );
        assert.equal(loginRes.status, 503, `Broken SECURITY_DB (${String(brokenBinding)}) must fail-closed 503`);

        // Health & static vẫn chạy bình thường
        const healthRes = await worker.fetch(
          new Request("https://zevx.test/api/health", { headers: { "CF-Connecting-IP": "198.51.100.77" } }),
          env
        );
        assert.equal(healthRes.status, 200);

        const assetRes = await worker.fetch(
          new Request("https://zevx.test/assets/js/main.js", { headers: { "CF-Connecting-IP": "198.51.100.77" } }),
          env
        );
        assert.equal(assetRes.status, 200);
      }

      // AdminSecurityService cũng từ chối broken SECURITY_DB với ServiceUnavailableError 503
      await assert.rejects(
        () => AdminSecurityService.getDashboardSummary(createEnv(baseDb, { SECURITY_DB: {} }), SUPER_ADMIN, null),
        ServiceUnavailableError
      );
    });

    test("Webhook được miễn auto_risk block nhưng vẫn thi hành manual block hợp lệ", async () => {
      const db = createD1Database({ include0024: true });
      const env = createEnv(db, { SECURITY_DB: db, SEPAY_WEBHOOK_API_KEY: "test_secret_123" });

      // 1. Auto-risk block -> webhook không bị edge chặn (đi tiếp tới check chữ ký/API key -> 401/403)
      await SecurityRepository.insertIpBlock(db, {
        id: "blk_auto_wh",
        target: "198.51.100.21",
        scopeType: "ip",
        actionMode: "block",
        sourceType: "auto_risk",
        reason: "Auto risk high probe",
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
      });

      const autoWebhookRes = await worker.fetch(
        new Request("https://zevx.test/api/v1/webhooks/sepay", {
          method: "POST",
          headers: { "CF-Connecting-IP": "198.51.100.21", "Content-Type": "application/json" },
          body: "{}",
        }),
        env
      );
      // Không bị edge IP block trả IP_BLOCKED; handler webhook sẽ từ chối auth bằng 401
      const autoBody = await autoWebhookRes.json();
      assert.notEqual(autoBody?.error?.code, "IP_BLOCKED");

      // 2. Manual block cố ý -> webhook vẫn bị chặn 403 IP_BLOCKED
      await SecurityRepository.insertIpBlock(db, {
        id: "blk_manual_wh",
        target: "198.51.100.22",
        scopeType: "ip",
        actionMode: "block",
        sourceType: "manual",
        reason: "Explicit manual webhook block",
        expiresAt: null,
      });
      invalidateEdgeSecurityCache(db, { target: "198.51.100.22", scopeType: "ip" });

      const manualWebhookRes = await worker.fetch(
        new Request("https://zevx.test/api/v1/webhooks/sepay", {
          method: "POST",
          headers: { "CF-Connecting-IP": "198.51.100.22", "Content-Type": "application/json" },
          body: "{}",
        }),
        env
      );
      assert.equal(manualWebhookRes.status, 403);
      const manualBody = await manualWebhookRes.json();
      assert.equal(manualBody?.error?.code, "IP_BLOCKED");
    });

    test("Thiếu Migration 0024: Storefront chạy Degraded Mode (200), nhưng Admin Security write bị từ chối SECURITY_SCHEMA_NOT_READY", async () => {
      const dbNo0024 = createD1Database({ include0024: false });
      const env = createEnv(dbNo0024, { SECURITY_DB: dbNo0024 });

      const homeRes = await worker.fetch(
        new Request("https://zevx.test/", { headers: { "CF-Connecting-IP": "198.51.100.5", Accept: "text/html" } }),
        env
      );
      assert.equal(homeRes.status, 200);

      const prodRes = await worker.fetch(
        new Request("https://zevx.test/api/v1/products", { headers: { "CF-Connecting-IP": "198.51.100.5" } }),
        env
      );
      assert.equal(prodRes.status, 200);

      await assert.rejects(
        () =>
          AdminSecurityService.createManualIpBlock(env, SUPER_ADMIN, {
            target: "198.51.100.55",
            reason: "Testing missing 0024 schema block write",
            confirmPermanent: true,
          }),
        (err) => err.code === "SECURITY_SCHEMA_NOT_READY"
      );

      // Ngược lại, khi DB lỗi thật (SQLITE_BUSY), createManualIpBlock phải ném 503 ServiceUnavailableError
      const busyDb = wrapDbWithFault(dbNo0024, (sql) => {
        if (sql.includes("sqlite_master")) return createFailingStmt(new Error("SQLITE_BUSY"));
        return null;
      });
      await assert.rejects(
        () =>
          AdminSecurityService.createManualIpBlock(
            createEnv(busyDb, { SECURITY_DB: busyDb }),
            SUPER_ADMIN,
            {
              target: "198.51.100.55",
              reason: "Testing busy db error distinction",
              confirmPermanent: true,
            }
          ),
        ServiceUnavailableError
      );
    });
  });

  describe("3. Edge Cache Integrity, Expiration, Scoped Invalidation & Concurrency Race", () => {
    test("Không cache kết quả lỗi DB và tự phục hồi ngay khi DB hoạt động lại", async () => {
      const baseDb = createD1Database({ include0024: true });
      let failBlockQuery = true;
      let blockQueriesCount = 0;

      const flakySecDb = wrapDbWithFault(baseDb, (sql) => {
        if (sql.includes("FROM security_ip_blocks")) {
          blockQueriesCount += 1;
          if (failBlockQuery) {
            return createFailingStmt(new Error("D1_ERROR: transient timeout"));
          }
        }
        return null;
      });

      const env = createEnv(baseDb, { SECURITY_DB: flakySecDb });
      const url = new URL("https://zevx.test/api/v1/products");

      // Attempt 1: DB lỗi -> 503
      const r1 = await enforceActiveIpControls(
        new Request(url, { headers: { "CF-Connecting-IP": "198.51.100.90" } }),
        env,
        url,
        "req_err_1"
      );
      assert.equal(r1?.status, 503);

      // Attempt 2: DB lỗi tiếp (nếu lỗi bị cache thì count sẽ không tăng; count phải tăng lên 2!)
      const r2 = await enforceActiveIpControls(
        new Request(url, { headers: { "CF-Connecting-IP": "198.51.100.90" } }),
        env,
        url,
        "req_err_2"
      );
      assert.equal(r2?.status, 503);
      assert.equal(blockQueriesCount, 2, "DB failures must NEVER be cached");

      // DB phục hồi -> request ngay lập tức qua được (null) và SAU ĐÓ mới cache verified not_blocked
      failBlockQuery = false;
      const r3 = await enforceActiveIpControls(
        new Request(url, { headers: { "CF-Connecting-IP": "198.51.100.90" } }),
        env,
        url,
        "req_ok_1"
      );
      assert.equal(r3, null);
      assert.equal(blockQueriesCount, 3);

      // Attempt 4 trong vòng TTL -> đọc từ verified cache, không query lại DB
      const r4 = await enforceActiveIpControls(
        new Request(url, { headers: { "CF-Connecting-IP": "198.51.100.90" } }),
        env,
        url,
        "req_ok_2"
      );
      assert.equal(r4, null);
      assert.equal(blockQueriesCount, 3, "Verified not_blocked result should hit 5s edge cache");
    });

    test("Temporary block chỉ được cache tối đa tới `expires_at` (không khóa oan đủ 5 giây sau khi hết hạn)", async () => {
      const db = createD1Database({ include0024: true });
      const env = createEnv(db, { SECURITY_DB: db });
      const url = new URL("https://zevx.test/api/v1/products");

      const expiresAt = new Date(Date.now() + 90).toISOString();
      await SecurityRepository.insertIpBlock(db, {
        id: "blk_short_exp",
        target: "198.51.100.91",
        scopeType: "ip",
        actionMode: "block",
        sourceType: "auto_risk",
        reason: "Short temp block cache cap test",
        expiresAt,
      });

      const blockedRes = await enforceActiveIpControls(
        new Request(url, { headers: { "CF-Connecting-IP": "198.51.100.91" } }),
        env,
        url,
        "req_exp_1"
      );
      assert.equal(blockedRes?.status, 403);

      // Đợi hết hạn (130ms < 5000ms CACHE_TTL_MS rất nhiều) -> phải mở khóa ngay
      await new Promise((r) => setTimeout(r, 130));
      const allowedAfterExp = await enforceActiveIpControls(
        new Request(url, { headers: { "CF-Connecting-IP": "198.51.100.91" } }),
        env,
        url,
        "req_exp_2"
      );
      assert.equal(allowedAfterExp, null, "Expired temporary block must stop blocking immediately after expires_at");
    });

    test("Manual block, Revoke block và Allowlist update invalidate cache đúng phạm vi ngay lập tức", async () => {
      const db = createD1Database({ include0024: true });
      let queryCountTarget = 0;
      let queryCountBystander = 0;
      const countedDb = wrapDbWithFault(db, (sql) => {
        const stmt = db.prepare(sql);
        if (!sql.includes("FROM security_ip_blocks")) return null;
        return {
          bind(...params) {
            if (params[1] === "203.0.113.50") queryCountTarget += 1;
            if (params[1] === "203.0.113.51") queryCountBystander += 1;
            return stmt.bind(...params);
          },
        };
      });
      const env = createEnv(countedDb, { SECURITY_DB: countedDb });
      const url = new URL("https://zevx.test/api/v1/products");

      // Warm cache cho cả Target & Bystander
      assert.equal(
        await enforceActiveIpControls(new Request(url, { headers: { "CF-Connecting-IP": "203.0.113.50" } }), env, url, "w1"),
        null
      );
      assert.equal(
        await enforceActiveIpControls(new Request(url, { headers: { "CF-Connecting-IP": "203.0.113.51" } }), env, url, "w2"),
        null
      );
      assert.equal(queryCountTarget, 1);
      assert.equal(queryCountBystander, 1);

      // 1. Tạo manual block cho 203.0.113.50 -> target phải bị chặn ngay lập tức, bystander vẫn dùng cache!
      const { block } = await AdminSecurityService.createManualIpBlock(env, SUPER_ADMIN, {
        target: "203.0.113.50",
        reason: "Immediate invalidation check",
        durationMinutes: 30,
      });

      const bystanderHit = await enforceActiveIpControls(
        new Request(url, { headers: { "CF-Connecting-IP": "203.0.113.51" } }),
        env,
        url,
        "bystander_after_block"
      );
      assert.equal(bystanderHit, null);
      assert.equal(queryCountBystander, 1, "Scoped single-IP invalidation should keep unrelated IP cache intact");

      const blockedNow = await enforceActiveIpControls(
        new Request(url, { headers: { "CF-Connecting-IP": "203.0.113.50" } }),
        env,
        url,
        "target_after_block"
      );
      assert.equal(blockedNow?.status, 403);
      assert.equal(queryCountTarget, 2);

      // 2. Revoke block -> mở khóa ngay lập tức
      await AdminSecurityService.revokeIpBlock(env, SUPER_ADMIN, block.id, { reason: "False alarm cleanup" });
      const unblockedNow = await enforceActiveIpControls(
        new Request(url, { headers: { "CF-Connecting-IP": "203.0.113.50" } }),
        env,
        url,
        "target_after_revoke"
      );
      assert.equal(unblockedNow, null);

      // 3. Tạo block CIDR 203.0.113.64/28, warm cache bị chặn, rồi updatePolicy thêm 203.0.113.64/28 vào allowlist -> mở ngay!
      const { block: cidrBlock } = await AdminSecurityService.createManualIpBlock(env, SUPER_ADMIN, {
        target: "203.0.113.64/28",
        reason: "Testing allowlist cache invalidation",
        durationMinutes: 60,
        confirmCidr: true,
      });
      assert.equal(
        (await enforceActiveIpControls(new Request(url, { headers: { "CF-Connecting-IP": "203.0.113.70" } }), env, url, "c1"))?.status,
        403
      );

      // Revoke cidrBlock temporarily or notice allowlist check in AdminSecurityService prevents overlapping active allowlist update? Wait: allowlist update overrides at edge!
      await AdminSecurityService.updatePolicy(env, SUPER_ADMIN, {
        allowlistCidrs: ["203.0.113.64/28"],
      });
      assert.ok(cidrBlock.id);

      const allowedByAllowlist = await enforceActiveIpControls(
        new Request(url, { headers: { "CF-Connecting-IP": "203.0.113.70" } }),
        env,
        url,
        "c2"
      );
      assert.equal(allowedByAllowlist, null, "Allowlist update must invalidate edge cache immediately");

      // Gỡ khỏi allowlist -> block đang active phải lập tức có hiệu lực trở lại!
      await AdminSecurityService.updatePolicy(env, SUPER_ADMIN, { allowlistCidrs: [] });
      const reblockedAfterRemoval = await enforceActiveIpControls(
        new Request(url, { headers: { "CF-Connecting-IP": "203.0.113.70" } }),
        env,
        url,
        "c3"
      );
      assert.equal(reblockedAfterRemoval?.status, 403);
    });

    test("Concurrent mutation race: lookup cũ trả về muộn sau manual block KHÔNG thể đầu độc cache", async () => {
      const db = createD1Database({ include0024: true });

      let releaseSlowRead;
      let slowReadArmed = true;
      const racingDb = wrapDbWithFault(db, (sql) => {
        if (sql.includes("FROM security_ip_blocks") && slowReadArmed) {
          const stmt = db.prepare(sql);
          return {
            bind(...params) {
              const bound = stmt.bind(...params);
              if (params[1] === "203.0.113.99" && slowReadArmed) {
                slowReadArmed = false;
                return {
                  async all() {
                    // Thực hiện query trước khi block được chèn -> kết quả chụp tại thời điểm t=0 là rỗng!
                    const staleSnapshot = await bound.all();
                    await new Promise((resolve) => {
                      releaseSlowRead = resolve;
                    });
                    return staleSnapshot;
                  },
                };
              }
              return bound;
            },
          };
        }
        return null;
      });

      const env = createEnv(racingDb, { SECURITY_DB: racingDb });
      const url = new URL("https://zevx.test/api/v1/products");

      // Warm policy vào cache trước để enforce đi thẳng vào findActiveBlockForIp
      await enforceActiveIpControls(
        new Request(url, { headers: { "CF-Connecting-IP": "203.0.113.100" } }),
        env,
        url,
        "warm_pol"
      );

      // Request A bắt đầu lookup cho 203.0.113.99 (chụp kết quả not_blocked, đang bị treo trước khi return)
      const inFlightReq = enforceActiveIpControls(
        new Request(url, { headers: { "CF-Connecting-IP": "203.0.113.99" } }),
        env,
        url,
        "req_race_A"
      );

      // Đợi 1 tick để lookup A chắc chắn đã vào tới slow barrier
      for (let i = 0; i < 20 && !releaseSlowRead; i += 1) {
        await new Promise((r) => setTimeout(r, 5));
      }
      assert.ok(releaseSlowRead, "In-flight lookup should have entered barrier");

      // Trong lúc lookup A đang treo, Admin chèn block cho 203.0.113.99 và invalidate cache (tăng epoch)
      await AdminSecurityService.createManualIpBlock(env, SUPER_ADMIN, {
        target: "203.0.113.99",
        reason: "Concurrent manual block during read",
        durationMinutes: 15,
      });

      // Mở khóa cho kết quả cũ rỗng của A hoàn tất -> epoch đã đổi nên A phải re-read VÀ không đầu độc cache!
      releaseSlowRead();
      const resA = await inFlightReq;
      assert.equal(resA?.status, 403, "Even in-flight request finishes blocked after re-verification on epoch change");

      // Request B ngay sau đó (trong TTL) cũng phải nhận 403 IP_BLOCKED (cache không bị ghi 'not_blocked')
      const resB = await enforceActiveIpControls(
        new Request(url, { headers: { "CF-Connecting-IP": "203.0.113.99" } }),
        env,
        url,
        "req_race_B"
      );
      assert.equal(resB?.status, 403, "Cache must NOT be poisoned with stale not_blocked result");
    });

    test("Memory cache có giới hạn <= 500 IP entries và không phát triển mất kiểm soát", async () => {
      const db = createD1Database({ include0024: true });
      const env = createEnv(db, { SECURITY_DB: db });
      const url = new URL("https://zevx.test/api/v1/products");

      // Đẩy 620 IPs qua enforceActiveIpControls -> phải hoàn tất mượt, sau đó kiểm tra IP bị block vẫn phản ứng đúng
      for (let i = 0; i < 620; i += 1) {
        const octet3 = Math.floor(i / 250);
        const octet4 = (i % 250) + 1;
        const ip = `198.51.${octet3}.${octet4}`;
        const res = await enforceActiveIpControls(
          new Request(url, { headers: { "CF-Connecting-IP": ip } }),
          env,
          url,
          `mem_${i}`
        );
        assert.equal(res, null);
      }

      // IP đầu tiên (198.51.0.1) đã bị evict khỏi 500-slot LRU nên nếu có block mới hay DB fault vẫn không dùng dữ liệu quá hạn
      await SecurityRepository.insertIpBlock(db, {
        id: "blk_lru_evicted",
        target: "198.51.0.1",
        scopeType: "ip",
        actionMode: "block",
        sourceType: "manual",
        reason: "Evicted IP re-verification",
        expiresAt: null,
      });
      // Đợi hoặc kiểm tra không còn trong 500 slot -> phải đọc từ DB và chặn ngay 403 mà không cần invalidation
      const evictedRes = await enforceActiveIpControls(
        new Request(url, { headers: { "CF-Connecting-IP": "198.51.0.1" } }),
        env,
        url,
        "mem_verify"
      );
      assert.equal(evictedRes?.status, 403);
    });
  });

  describe("4. IPv4 / IPv6 / IPv4-Mapped IPv6 / Spoofing / Reserved / CIDR Priority Hardening", () => {
    test("Chuẩn hóa IPv4-mapped IPv6, từ chối leading zero / invalid prefix và overlap dải nội bộ", () => {
      // IPv4-mapped IPv6 -> canonical IPv4
      assert.equal(canonicalizeIp("::ffff:198.51.100.42")?.canonical, "198.51.100.42");
      assert.equal(canonicalizeIp("::FFFF:c633:642a")?.canonical, "198.51.100.42");
      assert.equal(canonicalizeIp("0:0:0:0:0:ffff:198.51.100.42")?.canonical, "198.51.100.42");

      // IPv4-mapped CIDR /120 -> IPv4 /24
      const mappedCidr = parseTargetIpOrCidr("::ffff:198.51.100.77/120");
      assert.equal(mappedCidr?.target, "198.51.100.0/24");
      assert.equal(mappedCidr?.scopeType, "cidr");
      assert.equal(ipMatchesTarget("198.51.100.9", "::ffff:198.51.100.0/120"), true);
      assert.equal(ipMatchesTarget("::ffff:198.51.100.9", "198.51.100.0/24"), true);

      // Leading zero & malformed inputs rejected
      assert.equal(canonicalizeIp("0198.51.100.1"), null);
      assert.equal(canonicalizeIp("198.51.100.01"), null);
      assert.equal(canonicalizeIp("198.51.100.1, 1.2.3.4"), null);
      assert.equal(parseTargetIpOrCidr("198.51.100.0/08"), null);
      assert.equal(parseTargetIpOrCidr("198.51.100.0/024"), null);
      assert.equal(parseTargetIpOrCidr("198.51.100.0/15"), null);
      assert.equal(parseTargetIpOrCidr("2001:db8::/32"), null);
      assert.equal(parseTargetIpOrCidr("198.51.100.0 / 24"), null);

      // Reserved/private CIDR overlap & IPv4-mapped reserved check
      assert.equal(isPrivateOrReservedIp("::ffff:127.0.0.1"), true);
      assert.equal(isPrivateOrReservedIp("::ffff:10.1.2.3"), true);
      assert.equal(isPrivateOrReservedIp("126.0.0.0/7"), true);
      assert.equal(isPrivateOrReservedIp("192.168.0.0/15"), true);
      assert.equal(isPrivateOrReservedIp("198.51.100.0/24"), false);

      // Symmetric CIDR overlap
      assert.equal(cidrsOverlap("203.0.113.10", "203.0.113.0/24"), true);
      assert.equal(cidrsOverlap("203.0.113.0/24", "::ffff:203.0.113.10"), true);
      assert.equal(cidrsOverlap("198.51.100.0/24", "203.0.113.0/24"), false);
    });

    test("Chặn bypass blocklist bằng ::ffff:, bỏ qua X-Forwarded-For và chặn header CF-Connecting-IP méo mó", async () => {
      const db = createD1Database({ include0024: true });
      const env = createEnv(db, { SECURITY_DB: db });

      // Admin tạo block IPv4
      await AdminSecurityService.createManualIpBlock(env, SUPER_ADMIN, {
        target: "198.51.100.42",
        reason: "Block bypass vector testing",
        durationMinutes: 60,
      });

      // Attacker thử truy cập qua ::ffff:198.51.100.42 và dạng hex ::ffff:c633:642a -> đều phải bị chặn 403!
      for (const variant of ["198.51.100.42", "::ffff:198.51.100.42", "::ffff:c633:642a"]) {
        const res = await worker.fetch(
          new Request("https://zevx.test/api/v1/products", {
            headers: { "CF-Connecting-IP": variant },
          }),
          env
        );
        assert.equal(res.status, 403, `IP variant ${variant} must be blocked`);
      }

      // Spoofed X-Forwarded-For phải bị bỏ qua ở cả production, preview và omitted env!
      const spoofReq = new Request("https://zevx.test/", {
        headers: { "X-Forwarded-For": "198.51.100.42" },
      });
      assert.equal(getObservedClientIp(spoofReq), null);
      assert.equal(getClientIp(spoofReq, { APP_ENV: "preview" }), "edge-unverified-ip");
      assert.equal(getClientIp(spoofReq, {}), "edge-unverified-ip");

      // Header CF-Connecting-IP méo mó (comma-injection / non-IP) KHÔNG được bypass bằng return null!
      for (const malformedHeader of ["198.51.100.42, 1.2.3.4", "not-valid-ip", "0198.51.100.42"]) {
        const malformedRes = await worker.fetch(
          new Request("https://zevx.test/api/v1/auth/login", {
            method: "POST",
            headers: { "CF-Connecting-IP": malformedHeader, "Content-Type": "application/json" },
            body: "{}",
          }),
          env
        );
        assert.equal(malformedRes.status, 403, `Malformed CF-Connecting-IP '${malformedHeader}' must fail closed`);
        const json = await malformedRes.json();
        assert.equal(json.error?.code, "INVALID_CLIENT_IP");
      }
    });

    test("CIDR collision & SQL LIMIT safety: ưu tiên manual/block/specific match dù có >250 CIDR rows khác", async () => {
      const db = createD1Database({ include0024: true });

      // Chèn 260 auto_risk CIDR blocks (vượt qua giới hạn LIMIT 250 cũ)
      db.raw.exec("BEGIN TRANSACTION;");
      const stmt = db.raw.prepare(`
        INSERT INTO security_ip_blocks (
          id, target, scope_type, action_mode, source_type, status, reason, created_at, updated_at
        ) VALUES (?, ?, 'cidr', 'rate_limit', 'auto_risk', 'active', 'bulk cidr noise', ?, ?)
      `);
      const now = new Date().toISOString();
      for (let i = 0; i < 260; i += 1) {
        stmt.run(`blk_noise_${i}`, `192.0.${(i % 200) + 1}.0/24`, now, now);
      }
      db.raw.exec("COMMIT;");

      // Chèn thêm 2 rule khớp cùng IP 203.0.113.55: auto_risk CIDR rate_limit và manual /25 block
      await SecurityRepository.insertIpBlock(db, {
        id: "blk_broad_auto",
        target: "203.0.113.0/24",
        scopeType: "cidr",
        actionMode: "rate_limit",
        sourceType: "auto_risk",
        reason: "Broad auto rate limit",
        expiresAt: null,
      });
      await SecurityRepository.insertIpBlock(db, {
        id: "blk_narrow_manual",
        target: "203.0.113.0/25",
        scopeType: "cidr",
        actionMode: "block",
        sourceType: "manual",
        reason: "Specific manual CIDR block",
        expiresAt: null,
      });

      const lookup = await SecurityRepository.findActiveBlockForIp(db, "203.0.113.55");
      assert.equal(lookup.status, SECURITY_BLOCK_STATUS.BLOCKED);
      assert.equal(lookup.block?.id, "blk_narrow_manual", "Must pick manual block over auto_risk rate_limit");

      // Và exact IP auto_risk cũng không bị đẩy mất bởi >250 CIDR blocks
      await SecurityRepository.insertIpBlock(db, {
        id: "blk_exact_auto_261",
        target: "203.0.113.200",
        scopeType: "ip",
        actionMode: "challenge",
        sourceType: "auto_risk",
        reason: "Exact IP block beyond 250 CIDRs",
        expiresAt: null,
      });
      const exactLookup = await SecurityRepository.findActiveBlockForIp(db, "203.0.113.200");
      assert.equal(exactLookup.status, SECURITY_BLOCK_STATUS.BLOCKED);
      assert.equal(exactLookup.block?.id, "blk_exact_auto_261");
    });

    test("Allowlist symmetric protection chặn admin tạo block trùng cả subset & superset CIDR", async () => {
      const db = createD1Database({ include0024: true });
      const env = createEnv(db, { SECURITY_DB: db });

      await AdminSecurityService.updatePolicy(env, SUPER_ADMIN, {
        allowlistCidrs: ["203.0.113.10", "198.51.100.0/24"],
      });

      // Chặn /24 chứa IP allowlist 203.0.113.10 -> phải bị ConflictError
      await assert.rejects(
        () =>
          AdminSecurityService.createManualIpBlock(env, SUPER_ADMIN, {
            target: "203.0.113.0/24",
            reason: "Superset conflict check",
            confirmCidr: true,
            durationMinutes: 30,
          }),
        (err) => err.code === "ALLOWLIST_CONFLICT"
      );

      // Chặn IP con 198.51.100.55 nằm trong allowlist 198.51.100.0/24 (bằng ký hiệu ::ffff:) -> phải bị ConflictError
      await assert.rejects(
        () =>
          AdminSecurityService.createManualIpBlock(env, SUPER_ADMIN, {
            target: "::ffff:198.51.100.55",
            reason: "Subset mapped conflict check",
            durationMinutes: 30,
          }),
        (err) => err.code === "ALLOWLIST_CONFLICT"
      );
    });
  });
});
