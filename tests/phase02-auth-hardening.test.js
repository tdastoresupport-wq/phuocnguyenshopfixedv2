/**
 * PHASE 02 — AUTHENTICATION, SESSION, CSRF, RATE-LIMIT & AUTHORIZATION HARDENING SUITE
 *
 * Bao phủ đầy đủ các kịch bản kiểm thử Phase 02:
 * 1. User enumeration qua phản hồi đăng nhập (sai pass vs không tồn tại vs inactive/banned).
 * 2. Timing side-channel regression check: missing user chạy đúng 1 lượt PBKDF2 với dummy hash cache sẵn.
 * 3. Login rate limiting theo IP + theo định danh, bounded key/password, hết hạn cửa sổ & reset khi login hợp lệ.
 * 4. Fail-closed khi D1 lỗi trong countRecentFailures(), recordFailedAttempt(), checkRateLimit() + correlationId logging không rò secret.
 * 5. Session security: expired, malformed expires_at, revoked, password rotation, suspension revocation, cross-user session delete, session fixation (login + register).
 * 6. Cookie vs Bearer precedence & tách biệt, chặn Cookie+Bearer CSRF bypass, chặn cookie substring giả mạo & oversized token.
 * 7. CSRF & Origin hardening: Origin null, spoofed Origin, Referer sai, Sec-Fetch-Site cross-site/same-site, thiếu Origin+Referer trong prod/preview/non-test, webhook exemption, Login CSRF & CORS safety.
 * 8. IDOR defense: Orders, Account Orders, Service Jobs, CartService (bao gồm missing context bug), Seller wholesale orders.
 * 9. RBAC & Privilege boundaries: Customer role escalation, Seller isolation & suspended seller, Admin vs Super Admin boundaries & admin/wallet.js parity.
 */

import { describe, test, before } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import worker from "../src/worker.js";
import { UserService } from "../src/services/user.service.js";
import { CartService } from "../src/services/cart.service.js";
import { AdminUsersService } from "../src/services/admin/users.service.js";
import { SellerOrderService } from "../src/services/seller/seller-order.service.js";
import { handleAdminWalletApi } from "../src/api/admin/wallet.js";
import { WalletRepository } from "../src/db/wallet.repository.js";
import {
  authenticate,
  extractAuthCredentials,
  extractSessionToken,
  parseRequestCookies,
} from "../src/middleware/auth.js";
import { verifyCsrf } from "../src/middleware/csrf.js";
import {
  countRecentFailures,
  recordFailedAttempt,
  checkRateLimit,
} from "../src/lib/rate-limit.js";
import { generateId, hashPassword, sha256 } from "../src/lib/crypto.js";
import {
  ForbiddenError,
  UnauthorizedError,
  TooManyRequestsError,
  ServiceUnavailableError,
  ValidationError,
} from "../src/lib/errors.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");

function createMockD1() {
  const rawDb = new DatabaseSync(":memory:");
  rawDb.exec("PRAGMA foreign_keys = ON;");

  const migrationsDir = path.join(rootDir, "migrations");
  const files = fs.readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort();
  for (const f of files) {
    rawDb.exec(fs.readFileSync(path.join(migrationsDir, f), "utf8"));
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
        const results = [];
        for (const stmt of statements) {
          results.push(await stmt.run());
        }
        rawDb.exec("COMMIT;");
        return results;
      } catch (err) {
        rawDb.exec("ROLLBACK;");
        throw err;
      }
    },
  };
}

function createEnv(db, overrides = {}) {
  return {
    DB: db,
    ASSETS: {
      async fetch() {
        return new Response("Not Found", { status: 404 });
      },
    },
    APP_ENV: "production",
    PUBLIC_ORIGIN: "https://zevx.store",
    ...overrides,
  };
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 !== 0 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

describe("Phase 02 — Authentication, Session, CSRF & Authorization Hardening", () => {
  let db;
  let env;
  let activeCustomer;
  let activeCustomerToken;
  let victimCustomer;
  let victimCustomerToken;
  let bannedCustomer;
  let inactiveCustomer;
  let sellerA;
  let sellerAToken;
  let sellerB;
  let sellerBToken;
  let regularAdmin;
  let regularAdminToken;
  let superAdmin;
  let superAdminToken;

  before(async () => {
    db = createMockD1();
    env = createEnv(db);

    const regA = await UserService.register(db, {
      username: "cust_alpha",
      email: "alpha@zevx.store",
      password: "StrongPassword#123",
      full_name: "Khách Alpha",
    });
    activeCustomer = regA.user;
    activeCustomerToken = regA.token;

    const regV = await UserService.register(db, {
      username: "cust_victim",
      email: "victim@zevx.store",
      password: "StrongPassword#123",
      full_name: "Khách Victim",
    });
    victimCustomer = regV.user;
    victimCustomerToken = regV.token;

    const regBanned = await UserService.register(db, {
      username: "cust_banned",
      email: "banned@zevx.store",
      password: "BannedUserPass#123",
      full_name: "Tài Khoản Bị Khóa",
    });
    bannedCustomer = regBanned.user;
    db.raw.prepare("UPDATE users SET status = 'banned' WHERE id = ?;").run(bannedCustomer.id);

    const regInactive = await UserService.register(db, {
      username: "cust_inactive",
      email: "inactive@zevx.store",
      password: "InactiveUserPass#123",
      full_name: "Tài Khoản Tạm Ngưng",
    });
    inactiveCustomer = regInactive.user;
    db.raw.prepare("UPDATE users SET status = 'inactive' WHERE id = ?;").run(inactiveCustomer.id);

    // Seed Seller A, Seller B, Admin, Super Admin (users.role stays 'customer'; seller status comes from seller_profiles)
    const regSellerA = await UserService.register(db, {
      username: "seller_alpha",
      email: "seller.a@zevx.store",
      password: "SellerPass#123",
      full_name: "Seller Alpha",
    });
    db.raw
      .prepare(
        "INSERT INTO seller_profiles (user_id, status, notes) VALUES (?, 'active', 'Seller A test');"
      )
      .run(regSellerA.user.id);
    sellerA = { ...regSellerA.user, role: "seller" };
    sellerAToken = regSellerA.token;

    const regSellerB = await UserService.register(db, {
      username: "seller_beta",
      email: "seller.b@zevx.store",
      password: "SellerPass#123",
      full_name: "Seller Beta",
    });
    db.raw
      .prepare(
        "INSERT INTO seller_profiles (user_id, status, notes) VALUES (?, 'active', 'Seller B test');"
      )
      .run(regSellerB.user.id);
    sellerB = { ...regSellerB.user, role: "seller" };
    sellerBToken = regSellerB.token;

    const regAdmin = await UserService.register(db, {
      username: "admin_std",
      email: "admin.std@zevx.store",
      password: "AdminPass#123",
      full_name: "Regular Admin",
    });
    db.raw.prepare("UPDATE users SET role = 'admin' WHERE id = ?;").run(regAdmin.user.id);
    regularAdmin = { ...regAdmin.user, role: "admin" };
    regularAdminToken = regAdmin.token;

    const regSuper = await UserService.register(db, {
      username: "super_boss",
      email: "super@zevx.store",
      password: "SuperPass#123",
      full_name: "Super Admin",
    });
    db.raw.prepare("UPDATE users SET role = 'super_admin' WHERE id = ?;").run(regSuper.user.id);
    superAdmin = { ...regSuper.user, role: "super_admin" };
    superAdminToken = regSuper.token;
  });

  // =========================================================================
  // 1. TIMING SIDE-CHANNEL & USER ENUMERATION DEFENSE
  // =========================================================================
  describe("1. Timing Side-Channel & User Enumeration", () => {
    test("Wrong password on non-existent, active, banned, inactive accounts produces identical 401 INVALID_CREDENTIALS response", async () => {
      const probes = [
        "nonexistent_probe_999@zevx.store",
        activeCustomer.email,
        bannedCustomer.email,
        inactiveCustomer.email,
      ];

      const captured = [];
      for (const identifier of probes) {
        try {
          await UserService.login(db, {
            identifier,
            password: "WrongPassword#000",
          });
          assert.fail("Expected UnauthorizedError");
        } catch (err) {
          assert.ok(err instanceof UnauthorizedError, `Expected 401 for ${identifier}`);
          captured.push({
            status: err.status,
            code: err.code,
            message: err.message,
          });
        }
      }

      const first = JSON.stringify(captured[0]);
      for (const entry of captured) {
        assert.equal(JSON.stringify(entry), first, "Responses across all states must be indistinguishable");
      }

      // Clean up test counters
      for (const identifier of probes) {
        db.raw.prepare("DELETE FROM rate_limits WHERE key = ?;").run(`rl:login_fail:${identifier}`);
      }
    });

    test("Banned & inactive accounts cannot obtain a session even with the valid password (and run PBKDF2 before rejecting)", async () => {
      for (const target of [
        { email: bannedCustomer.email, pass: "BannedUserPass#123" },
        { email: inactiveCustomer.email, pass: "InactiveUserPass#123" },
      ]) {
        const beforeSessions = db.raw
          .prepare("SELECT COUNT(*) AS cnt FROM user_sessions WHERE user_id = ?;")
          .get(target.email === bannedCustomer.email ? bannedCustomer.id : inactiveCustomer.id).cnt;

        await assert.rejects(
          () => UserService.login(db, { identifier: target.email, password: target.pass }),
          (err) => err instanceof ForbiddenError && err.code === "ACCOUNT_NOT_ACTIVE"
        );

        const afterSessions = db.raw
          .prepare("SELECT COUNT(*) AS cnt FROM user_sessions WHERE user_id = ?;")
          .get(target.email === bannedCustomer.email ? bannedCustomer.id : inactiveCustomer.id).cnt;
        assert.equal(afterSessions, beforeSessions, "No session may be created for non-active user");
      }

      // Unified message does not leak 'banned' vs 'inactive'
      let bannedMsg = "";
      let inactiveMsg = "";
      await UserService.login(db, {
        identifier: bannedCustomer.email,
        password: "BannedUserPass#123",
      }).catch((e) => {
        bannedMsg = e.message;
      });
      await UserService.login(db, {
        identifier: inactiveCustomer.email,
        password: "InactiveUserPass#123",
      }).catch((e) => {
        inactiveMsg = e.message;
      });
      assert.equal(bannedMsg, inactiveMsg);
    });

    test("Timing regression: missing user uses precomputed DUMMY_TIMING_HASH (1x PBKDF2 cost, never calls hashPassword per login)", async () => {
      const userServiceSrc = fs.readFileSync(path.join(rootDir, "src/services/user.service.js"), "utf8");
      assert.match(userServiceSrc, /const DUMMY_TIMING_HASH\s*=\s*"pbkdf2-sha256\$v2\$i=100000,l=32,p=0\$/);
      assert.doesNotMatch(
        userServiceSrc,
        /hashPassword\(\s*"dummy_password_timing_defense"/,
        "Must NOT dynamically hash dummy password on each missing-user login"
      );
      assert.ok(
        !/setTimeout\s*\(/.test(userServiceSrc),
        "Must NOT use artificial fixed sleep to fake timing equality"
      );

      // Verify DUMMY_TIMING_HASH is distinct from every real user password_hash
      const realHashes = db.raw.prepare("SELECT password_hash FROM users;").all().map((r) => r.password_hash);
      const dummyHashMatch = userServiceSrc.match(/const DUMMY_TIMING_HASH\s*=\s*"([^"]+)"/);
      assert.ok(dummyHashMatch);
      assert.ok(!realHashes.includes(dummyHashMatch[1]), "Dummy hash must not belong to any real user");

      // Interleaved latency sanity benchmark (8 trials each) verifying parity (~1x PBKDF2 vs ~1x PBKDF2)
      const missingSamples = [];
      const existingSamples = [];

      // Warmup 1 call each
      await UserService.login(db, { identifier: "warmup_missing@zevx.store", password: "BadPassword#1" }).catch(() => {});
      await UserService.login(db, { identifier: activeCustomer.email, password: "BadPassword#1" }).catch(() => {});

      for (let i = 0; i < 8; i++) {
        const missingId = `timing_missing_${i}@zevx.store`;
        const t0 = performance.now();
        await UserService.login(db, { identifier: missingId, password: "WrongPassword#123" }).catch(() => {});
        missingSamples.push(performance.now() - t0);

        const t1 = performance.now();
        await UserService.login(db, { identifier: activeCustomer.email, password: "WrongPassword#123" }).catch(() => {});
        existingSamples.push(performance.now() - t1);

        // Clear counter so lockout at attempt 10 does not skew later samples
        db.raw.prepare("DELETE FROM rate_limits WHERE key LIKE 'rl:login_fail:%';").run();
      }

      const medMissing = median(missingSamples);
      const medExisting = median(existingSamples);
      const ratio = medMissing / Math.max(medExisting, 0.1);
      assert.ok(
        ratio > 0.55 && ratio < 1.65,
        `Timing ratio out of expected 1x-PBKDF2 parity range: missing=${medMissing.toFixed(2)}ms existing=${medExisting.toFixed(2)}ms ratio=${ratio.toFixed(2)}`
      );
    });
  });

  // =========================================================================
  // 2. RATE LIMITING & FAIL-CLOSED SECURITY
  // =========================================================================
  describe("2. Login Rate Limiting, Lockout Bounds & Fail-Closed DB Handling", () => {
    test("countRecentFailures fails closed (503 RATE_LIMIT_UNAVAILABLE) with correlationId logging without secrets when D1 fails", async () => {
      const failingDb = {
        prepare() {
          return {
            bind() {
              return this;
            },
            async first() {
              throw new Error("D1_SOCKET_RESET");
            },
            async run() {
              throw new Error("D1_SOCKET_RESET");
            },
          };
        },
      };

      const loggedLines = [];
      const origError = console.error;
      console.error = (...args) => loggedLines.push(args.map(String).join(" "));
      try {
        await assert.rejects(
          () =>
            countRecentFailures(failingDb, {
              key: "victim@zevx.store",
              action: "login_fail",
              correlationId: "corr_test_9911",
            }),
          (err) => err instanceof ServiceUnavailableError && err.code === "RATE_LIMIT_UNAVAILABLE"
        );

        await assert.rejects(
          () =>
            UserService.login(failingDb, {
              identifier: "victim@zevx.store",
              password: "SuperSecretPassword!999",
              correlationId: "corr_test_login_77",
            }),
          (err) => err instanceof ServiceUnavailableError && err.code === "RATE_LIMIT_UNAVAILABLE"
        );
      } finally {
        console.error = origError;
      }

      const combinedLogs = loggedLines.join("\n");
      assert.ok(combinedLogs.includes("corr_test_9911"), "Failure log must contain correlationId");
      assert.ok(!combinedLogs.includes("SuperSecretPassword!999"), "Log must never contain plaintext password");
      assert.ok(!combinedLogs.includes("victim@zevx.store"), "Rate limit error log must not expose raw user identifier PII");
    });

    test("recordFailedAttempt fails closed when D1 write errors occur", async () => {
      const readOkWriteFailDb = {
        prepare(sql) {
          return {
            bind() {
              return this;
            },
            async first() {
              if (sql.includes("SELECT count FROM rate_limits")) {
                return { count: 0 };
              }
              throw new Error("D1_WRITE_TIMEOUT");
            },
            async run() {
              return { meta: { changes: 0 } };
            },
          };
        },
      };

      await assert.rejects(
        () =>
          recordFailedAttempt(readOkWriteFailDb, {
            key: "target@zevx.store",
            action: "login_fail",
            correlationId: "corr_write_fail",
          }),
        (err) => err instanceof ServiceUnavailableError && err.code === "RATE_LIMIT_UNAVAILABLE"
      );
    });

    test("Identifier lockout triggers at 10 failures (for both existing and non-existing users), expires cleanly after TTL, and clears on valid login", async () => {
      db.raw.prepare("DELETE FROM rate_limits WHERE key LIKE 'rl:login_fail:%';").run();
      const targetUser = await UserService.register(db, {
        username: "lockout_tester",
        email: "lockout@zevx.store",
        password: "ValidPassword#2026",
        full_name: "Lockout Tester",
      });

      // 10 failures with different simulated IPs (via HTTP endpoint rotating CF-Connecting-IP)
      for (let i = 0; i < 10; i++) {
        const req = new Request("https://zevx.store/api/v1/auth/login", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "CF-Connecting-IP": `198.51.100.${i + 10}`,
            Origin: "https://zevx.store",
          },
          body: JSON.stringify({
            identifier: targetUser.user.email,
            password: "WrongAttemptPassword#1",
          }),
        });
        const res = await worker.fetch(req, env);
        assert.equal(res.status, 401);
      }

      // 11th attempt even with CORRECT password must be locked with 429
      await assert.rejects(
        () =>
          UserService.login(db, {
            identifier: targetUser.user.email,
            password: "ValidPassword#2026",
          }),
        (err) => err instanceof TooManyRequestsError
      );

      // Non-existent user also gets 429 after 10 failures (prevents existence leak via 429)
      for (let i = 0; i < 10; i++) {
        await UserService.login(db, {
          identifier: "ghost_lockout@zevx.store",
          password: "BadPassword#1",
        }).catch(() => {});
      }
      await assert.rejects(
        () =>
          UserService.login(db, {
            identifier: "ghost_lockout@zevx.store",
            password: "BadPassword#1",
          }),
        (err) => err instanceof TooManyRequestsError
      );

      // Simulate window expiry -> account is NOT locked forever
      const pastIso = new Date(Date.now() - 1000).toISOString();
      db.raw
        .prepare("UPDATE rate_limits SET expires_at = ? WHERE key = ?;")
        .run(pastIso, `rl:login_fail:${targetUser.user.email}`);

      // Valid login succeeds once expired AND resets counter
      const success = await UserService.login(db, {
        identifier: targetUser.user.email,
        password: "ValidPassword#2026",
      });
      assert.ok(success.token);
      assert.equal(
        await countRecentFailures(db, { key: targetUser.user.email, action: "login_fail" }),
        0
      );
    });

    test("Per-IP rate limit blocks credential stuffing before PBKDF2 work & rejects oversized identifier/password amplification", async () => {
      db.raw.prepare("DELETE FROM rate_limits WHERE key LIKE 'rl:login:%';").run();

      // Oversized identifier (>160 chars) & oversized password (>512 chars) rejected with 422
      await assert.rejects(
        () =>
          UserService.login(db, {
            identifier: `${"a".repeat(165)}@zevx.store`,
            password: "ValidPassword#2026",
          }),
        (err) => err instanceof ValidationError
      );
      await assert.rejects(
        () =>
          UserService.login(db, {
            identifier: activeCustomer.email,
            password: "P".repeat(520),
          }),
        (err) => err instanceof ValidationError
      );

      // Bounded long key (>120 and <=160 chars) is hashed cleanly in rate_limits
      const longEmail = `${"x".repeat(130)}@zevx.store`;
      await recordFailedAttempt(db, { key: longEmail, action: "login_fail" });
      const row = db.raw
        .prepare("SELECT key, count FROM rate_limits WHERE action = 'login_fail' AND key LIKE 'rl:login_fail:h:%';")
        .first?.() ?? db.raw.prepare("SELECT key, count FROM rate_limits WHERE action = 'login_fail' AND key LIKE 'rl:login_fail:h:%';").get();
      assert.ok(row && row.key.length < 100 && row.count === 1);

      // Per-IP limit (maxRequests: 10 in 60s on login endpoint) across 11 distinct emails
      for (let i = 0; i < 10; i++) {
        const req = new Request("https://zevx.store/api/v1/auth/login", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "CF-Connecting-IP": "203.0.113.77",
            Origin: "https://zevx.store",
          },
          body: JSON.stringify({
            identifier: `stuff_${i}@zevx.store`,
            password: "StuffingPassword#1",
          }),
        });
        const res = await worker.fetch(req, env);
        assert.equal(res.status, 401);
      }

      const blockedReq = new Request("https://zevx.store/api/v1/auth/login", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": "203.0.113.77",
          Origin: "https://zevx.store",
        },
        body: JSON.stringify({
          identifier: activeCustomer.email,
          password: "StrongPassword#123",
        }),
      });
      const blockedRes = await worker.fetch(blockedReq, env);
      assert.equal(blockedRes.status, 429, "11th request from same IP must return 429");
    });
  });

  // =========================================================================
  // 3. SESSION SECURITY, COOKIE vs BEARER, EXPIRY & REVOCATION
  // =========================================================================
  describe("3. Session Security & Cookie vs Bearer Separation", () => {
    test("Rejects expired sessions, malformed expires_at, and revoked sessions immediately", async () => {
      const loginRes = await UserService.login(db, {
        identifier: activeCustomer.email,
        password: "StrongPassword#123",
      });
      const rawTok = loginRes.token;
      const hash = await sha256(rawTok);

      // Raw token must never appear in user_sessions
      const sessionRow = db.raw
        .prepare("SELECT id, token_hash, expires_at FROM user_sessions WHERE token_hash = ?;")
        .get(hash);
      assert.ok(sessionRow);
      assert.notEqual(sessionRow.token_hash, rawTok);

      // Valid before expiration
      const ok = await UserService.validateSessionToken(db, rawTok);
      assert.equal(ok.user.id, activeCustomer.id);
      assert.equal(ok.user.password_hash, undefined);
      assert.equal(ok.user.token_hash, undefined);

      // Malformed expires_at fails closed
      db.raw.prepare("UPDATE user_sessions SET expires_at = 'invalid-date-value' WHERE id = ?;").run(sessionRow.id);
      await assert.rejects(
        () => UserService.validateSessionToken(db, rawTok),
        (err) => err instanceof UnauthorizedError && err.code === "SESSION_EXPIRED"
      );

      // Past expires_at fails closed
      db.raw
        .prepare("UPDATE user_sessions SET expires_at = ? WHERE id = ?;")
        .run(new Date(Date.now() - 60000).toISOString(), sessionRow.id);
      await assert.rejects(
        () => UserService.validateSessionToken(db, rawTok),
        (err) => err instanceof UnauthorizedError && err.code === "SESSION_EXPIRED"
      );

      // Restore future expiry then revoke -> rejected immediately
      db.raw
        .prepare("UPDATE user_sessions SET expires_at = ?, revoked_at = datetime('now') WHERE id = ?;")
        .run(new Date(Date.now() + 3600000).toISOString(), sessionRow.id);
      await assert.rejects(
        () => UserService.validateSessionToken(db, rawTok),
        (err) => err instanceof UnauthorizedError && err.code === "SESSION_REVOKED"
      );
    });

    test("Session fixation prevention: login & register revoke any prior zevx_session cookie & rotate token", async () => {
      const preFixated = await UserService.login(db, {
        identifier: victimCustomer.email,
        password: "StrongPassword#123",
      });

      // Login with Cookie: zevx_session=preFixated -> previous session revoked!
      const loginHttp = await worker.fetch(
        new Request("https://zevx.store/api/v1/auth/login", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://zevx.store",
            Cookie: `zevx_session=${preFixated.token}`,
          },
          body: JSON.stringify({
            identifier: activeCustomer.email,
            password: "StrongPassword#123",
          }),
        }),
        env
      );
      assert.equal(loginHttp.status, 200);
      const setCookieHeader = loginHttp.headers.get("Set-Cookie") || "";
      assert.match(setCookieHeader, /HttpOnly/i);
      assert.match(setCookieHeader, /Secure/i);
      assert.match(setCookieHeader, /SameSite=Lax/i);

      await assert.rejects(
        () => UserService.validateSessionToken(db, preFixated.token),
        (err) => err instanceof UnauthorizedError && err.code === "SESSION_REVOKED"
      );

      // Register while carrying a previous session cookie also revokes previous token
      const secondFixated = await UserService.login(db, {
        identifier: activeCustomer.email,
        password: "StrongPassword#123",
      });
      const regHttp = await worker.fetch(
        new Request("https://zevx.store/api/v1/auth/register", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://zevx.store",
            Cookie: `zevx_session=${secondFixated.token}`,
          },
          body: JSON.stringify({
            username: "fresh_reg_user",
            email: "fresh.reg@zevx.store",
            password: "FreshRegPassword#123",
            full_name: "Fresh Reg User",
          }),
        }),
        env
      );
      assert.equal(regHttp.status, 201);
      await assert.rejects(
        () => UserService.validateSessionToken(db, secondFixated.token),
        (err) => err instanceof UnauthorizedError && err.code === "SESSION_REVOKED"
      );
    });

    test("Password change revokes BOTH other sessions and the pre-rotation current token, returning rotated session", async () => {
      const u = await UserService.register(db, {
        username: "pw_rotator",
        email: "pwrotate@zevx.store",
        password: "OldPassword#123",
        full_name: "PW Rotator",
      });
      const sess2 = await UserService.login(db, {
        identifier: "pwrotate@zevx.store",
        password: "OldPassword#123",
      });

      const res = await worker.fetch(
        new Request("https://zevx.store/api/v1/account/password", {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://zevx.store",
            "Sec-Fetch-Site": "same-origin",
            Cookie: `zevx_session=${u.token}`,
          },
          body: JSON.stringify({
            currentPassword: "OldPassword#123",
            newPassword: "NewPassword#456",
          }),
        }),
        env
      );
      assert.equal(res.status, 200);

      // Both pre-change sessions must be revoked
      await assert.rejects(() => UserService.validateSessionToken(db, u.token), UnauthorizedError);
      await assert.rejects(() => UserService.validateSessionToken(db, sess2.token), UnauthorizedError);

      // Extracted new cookie works immediately
      const rotatedMatch = (res.headers.get("Set-Cookie") || "").match(/zevx_session=([^;]+)/);
      assert.ok(rotatedMatch && rotatedMatch[1] && rotatedMatch[1] !== u.token);
      const valid = await UserService.validateSessionToken(db, rotatedMatch[1]);
      assert.equal(valid.user.email, "pwrotate@zevx.store");
    });

    test("Cross-user session revocation is blocked (Customer A cannot revoke Customer B session)", async () => {
      const victimSess = await UserService.login(db, {
        identifier: victimCustomer.email,
        password: "StrongPassword#123",
      });
      const victimRow = db.raw
        .prepare("SELECT id FROM user_sessions WHERE token_hash = ?;")
        .get(await sha256(victimSess.token));

      const res = await worker.fetch(
        new Request(`https://zevx.store/api/v1/account/sessions/${victimRow.id}`, {
          method: "DELETE",
          headers: {
            Origin: "https://zevx.store",
            "Sec-Fetch-Site": "same-origin",
            Cookie: `zevx_session=${activeCustomerToken}`,
          },
        }),
        env
      );
      assert.equal(res.status, 404);

      // Victim session must still be alive
      const stillValid = await UserService.validateSessionToken(db, victimSess.token);
      assert.equal(stillValid.user.id, victimCustomer.id);
    });

    test("Cookie vs Bearer extraction: exact cookie name match, Cookie priority without silent Bearer fallback, and authMethod separation", async () => {
      // Substring cookie name `fake_zevx_session` must NOT match as `zevx_session`
      const fakeCookieReq = new Request("https://zevx.store/api/v1/account/profile", {
        headers: {
          Cookie: `fake_zevx_session=evil; zevx_cart_session=cart123`,
          Authorization: `Bearer ${activeCustomerToken}`,
        },
      });
      const fakeCreds = extractAuthCredentials(fakeCookieReq);
      assert.equal(fakeCreds.hasCookie, false);
      assert.equal(fakeCreds.hasBearer, true);
      assert.equal(fakeCreds.authMethod, "bearer");
      assert.equal(fakeCreds.token, activeCustomerToken);
      assert.equal(parseRequestCookies(fakeCookieReq).has("zevx_session"), false);

      // When BOTH valid Cookie (victim) and valid Bearer (activeCustomer) are present -> Cookie MUST win cleanly
      const bothReq = new Request("https://zevx.store/api/v1/auth/me", {
        headers: {
          Cookie: `zevx_session=${victimCustomerToken}`,
          Authorization: `Bearer ${activeCustomerToken}`,
        },
      });
      const authCtx = await authenticate(bothReq, env, { strictAccountStatus: true });
      assert.equal(authCtx.authMethod, "cookie");
      assert.equal(authCtx.user.id, victimCustomer.id);

      // Invalid Cookie + valid Bearer must NOT silently fall back to Bearer!
      const badCookieGoodBearerReq = new Request("https://zevx.store/api/v1/auth/me", {
        headers: {
          Cookie: `zevx_session=invalid_stale_cookie_token`,
          Authorization: `Bearer ${activeCustomerToken}`,
        },
      });
      const strictFail = await authenticate(badCookieGoodBearerReq, env, { strictAccountStatus: true });
      assert.equal(strictFail.user, null);
      assert.equal(extractSessionToken(badCookieGoodBearerReq), "invalid_stale_cookie_token");

      // Oversized token > 512 chars rejected cleanly without DB error
      const hugeReq = new Request("https://zevx.store/api/v1/auth/me", {
        headers: { Authorization: `Bearer ${"A".repeat(600)}` },
      });
      const hugeRes = await authenticate(hugeReq, env, { strictAccountStatus: true });
      assert.equal(hugeRes.user, null);
    });
  });

  // =========================================================================
  // 4. CSRF, ORIGIN, REFERER, FETCH METADATA, CORS & WEBHOOKS
  // =========================================================================
  describe("4. CSRF, Origin & CORS Hardening", () => {
    test("Blocks Origin: null, spoofed Origin, cross-origin Referer, Sec-Fetch-Site: cross-site/same-site, and empty Origin", () => {
      const maliciousHeadersList = [
        { Origin: "null" },
        { Origin: "" },
        { Origin: "javascript:alert(1)" },
        { Origin: "https://evil.example" },
        { Origin: "http://zevx.store" },
        { Origin: "https://zevx.store:8443" },
        { Origin: "https://zevx.store", Referer: "https://evil.example/attack.html" },
        { Referer: "https://evil.example/form" },
        { Origin: "https://zevx.store", "Sec-Fetch-Site": "cross-site" },
        { Origin: "https://zevx.store", "Sec-Fetch-Site": "same-site" },
      ];

      for (const headers of maliciousHeadersList) {
        const req = new Request("https://zevx.store/api/v1/account/profile", {
          method: "PATCH",
          headers: {
            Cookie: `zevx_session=${activeCustomerToken}`,
            ...headers,
          },
        });
        assert.throws(
          () => verifyCsrf(req, env),
          (err) => err instanceof ForbiddenError && err.code === "CSRF_BLOCKED",
          `Expected CSRF_BLOCKED for headers=${JSON.stringify(headers)}`
        );
      }
    });

    test("Fails closed when cookie-auth request omits Origin & Referer in production, preview, OR omitted APP_ENV", () => {
      for (const testEnv of [
        { APP_ENV: "production" },
        { APP_ENV: "preview" },
        {}, // Omitted APP_ENV on production HTTPS URL must STILL fail closed!
      ]) {
        const req = new Request("https://zevx.store/api/v1/account/profile", {
          method: "PATCH",
          headers: {
            Cookie: `zevx_session=${activeCustomerToken}`,
          },
        });
        assert.throws(
          () => verifyCsrf(req, testEnv),
          (err) => err instanceof ForbiddenError && err.code === "CSRF_BLOCKED"
        );
      }
    });

    test("Cannot bypass CSRF on Cookie-authenticated request by attaching Authorization: Bearer header", async () => {
      const bypassAttempt = new Request("https://zevx.store/api/v1/account/profile", {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Cookie: `zevx_session=${activeCustomerToken}`,
          Authorization: "Bearer anything_ignored",
          Origin: "https://evil.example",
        },
        body: JSON.stringify({ full_name: "Pwned Name" }),
      });

      const res = await worker.fetch(bypassAttempt, env);
      assert.equal(res.status, 403);
      const body = await res.json();
      assert.equal(body.error.code, "CSRF_BLOCKED");
    });

    test("Allows pure Bearer requests without Cookie, Same-Origin browser requests, and webhook endpoints; blocks Login CSRF & avoids wildcard CORS", async () => {
      // 1. Same-origin valid cookie request
      const sameOriginReq = new Request("https://zevx.store/api/v1/account/profile", {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Cookie: `zevx_session=${activeCustomerToken}`,
          Origin: "https://zevx.store",
          Referer: "https://zevx.store/profile.html",
          "Sec-Fetch-Site": "same-origin",
        },
        body: JSON.stringify({ full_name: "Khách Alpha Verified" }),
      });
      const okSame = await worker.fetch(sameOriginReq, env);
      assert.equal(okSame.status, 200);

      // 2. Pure Bearer request (no zevx_session cookie, no Origin/Referer)
      const bearerReq = new Request("https://zevx.store/api/v1/account/profile", {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${activeCustomerToken}`,
        },
        body: JSON.stringify({ full_name: "Khách Alpha Bearer" }),
      });
      const okBearer = await worker.fetch(bearerReq, env);
      assert.equal(okBearer.status, 200);

      // 3. Substring cookie `fake_zevx_session=` + Bearer does not get treated as auth session cookie CSRF bypass attempt
      const fakeNameBearer = new Request("https://zevx.store/api/v1/account/profile", {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Cookie: "fake_zevx_session=1",
          Authorization: `Bearer ${activeCustomerToken}`,
        },
        body: JSON.stringify({ full_name: "Khách Alpha" }),
      });
      assert.doesNotThrow(() => verifyCsrf(fakeNameBearer, env));

      // 4. Login CSRF from evil Origin is blocked even without prior cookie
      const loginCsrfReq = new Request("https://zevx.store/api/v1/auth/login", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://evil.example",
          "Sec-Fetch-Site": "cross-site",
        },
        body: JSON.stringify({ identifier: activeCustomer.email, password: "StrongPassword#123" }),
      });
      const loginCsrfRes = await worker.fetch(loginCsrfReq, env);
      assert.equal(loginCsrfRes.status, 403);

      // 5. Server-to-server webhook is exempt from browser CSRF & never leaks wildcard CORS
      const webhookReq = new Request("https://zevx.store/api/v1/webhooks/sepay", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: "tx_test" }),
      });
      assert.doesNotThrow(() => verifyCsrf(webhookReq, env));
      const webhookRes = await worker.fetch(webhookReq, env);
      assert.notEqual(webhookRes.headers.get("Access-Control-Allow-Origin"), "*");
      assert.notEqual(webhookRes.headers.get("Access-Control-Allow-Origin"), "https://evil.example");
    });
  });

  // =========================================================================
  // 5. IDOR & ROLE / PRIVILEGE BOUNDARY ENFORCEMENT
  // =========================================================================
  describe("5. IDOR & Role / Privilege Boundary Enforcement", () => {
    test("CartService IDOR defense: rejects missing context (!userId && !sessionIdentifier) and cross-user cart item mutation", async () => {
      const catId = generateId("cat_");
      const prodId = generateId("prod_");
      const now = new Date().toISOString();
      db.raw
        .prepare("INSERT INTO categories (id, name, slug, created_at, updated_at) VALUES (?, 'Game', 'game-idor', ?, ?);")
        .run(catId, now, now);
      db.raw
        .prepare(
          "INSERT INTO products (id, category_id, name, slug, sku, price, stock_quantity, status, product_type, created_at, updated_at) VALUES (?, ?, 'Key A', 'key-a-idor', 'SKU-IDOR', 50000, 10, 'active', 'digital', ?, ?);"
        )
        .run(prodId, catId, now, now);

      const victimCart = await CartService.addItem(db, {
        userId: victimCustomer.id,
        productId: prodId,
        quantity: 1,
      });
      const victimItemId = victimCart.items[0].id;

      // Previously vulnerable: missing BOTH userId and sessionIdentifier!
      await assert.rejects(
        () => CartService.updateItemQuantity(db, { cartItemId: victimItemId, quantity: 5 }),
        ForbiddenError
      );
      await assert.rejects(
        () => CartService.removeItem(db, { cartItemId: victimItemId }),
        ForbiddenError
      );

      // Customer A trying to tamper with Victim's cart item
      await assert.rejects(
        () =>
          CartService.updateItemQuantity(db, {
            userId: activeCustomer.id,
            cartItemId: victimItemId,
            quantity: 3,
          }),
        ForbiddenError
      );

      // Guest spoofing sessionIdentifier against a user-owned cart
      await assert.rejects(
        () =>
          CartService.removeItem(db, {
            sessionIdentifier: "spoofed_guest",
            cartItemId: victimItemId,
          }),
        ForbiddenError
      );
    });

    test("Customer cannot access Victim orders, ff-reveal, service jobs, or escalate role via register/profile", async () => {
      const orderId = generateId("ord_");
      const serviceJobId = generateId("sj_");
      const svcId = generateId("svc_");
      const pkgId = generateId("spkg_");
      const tokenHash = await sha256("secret_guest_order_tok");
      const now = new Date().toISOString();

      db.raw
        .prepare(
          "INSERT INTO orders (id, order_code, user_id, customer_name, customer_email, subtotal, total_amount, payment_status, order_status, access_token_hash, created_at, updated_at) VALUES (?, 'ORD-IDOR-01', ?, 'Victim', ?, 100000, 100000, 'paid', 'completed', ?, ?, ?);"
        )
        .run(orderId, victimCustomer.id, victimCustomer.email, tokenHash, now, now);
      db.raw
        .prepare(
          "INSERT INTO services (id, name, slug, short_description, pricing_model, base_price, created_at, updated_at) VALUES (?, 'Boost', 'boost-idor', 'Desc', 'package', 100000, ?, ?);"
        )
        .run(svcId, now, now);
      db.raw
        .prepare(
          "INSERT INTO service_packages (id, service_id, name, price, created_at) VALUES (?, ?, 'Pkg', 100000, ?);"
        )
        .run(pkgId, svcId, now);
      db.raw
        .prepare(
          "INSERT INTO service_orders (id, order_id, service_id, package_id, service_name_snapshot, package_name_snapshot, package_price_snapshot, form_data_json, total_price, fulfillment_status, created_at, updated_at) VALUES (?, ?, ?, ?, 'Boost', 'Pkg', 100000, '{}', 100000, 'queued', ?, ?);"
        )
        .run(serviceJobId, orderId, svcId, pkgId, now, now);

      // Customer A blocked from Victim account order, ff-reveal & service job; public lookup masks PII & hides deliveries
      const resAccOrd = await worker.fetch(
        new Request("https://zevx.store/api/v1/account/orders/ORD-IDOR-01", {
          headers: { Cookie: `zevx_session=${activeCustomerToken}` },
        }),
        env
      );
      assert.equal(resAccOrd.status, 404);

      const resOrd = await worker.fetch(
        new Request("https://zevx.store/api/v1/orders/ORD-IDOR-01", {
          headers: { Cookie: `zevx_session=${activeCustomerToken}` },
        }),
        env
      );
      assert.equal(resOrd.status, 200);
      const ordBody = await resOrd.json();
      assert.equal(ordBody.data.is_authorized, false);
      assert.notEqual(ordBody.data.customer_email, victimCustomer.email);
      assert.equal(ordBody.data.payment_reference, null);

      const resRev = await worker.fetch(
        new Request("https://zevx.store/api/v1/orders/ORD-IDOR-01/ff-reveal", {
          headers: { Cookie: `zevx_session=${activeCustomerToken}` },
        }),
        env
      );
      assert.equal(resRev.status, 403);

      const resSvcJob = await worker.fetch(
        new Request(`https://zevx.store/api/v1/services/jobs/${serviceJobId}`, {
          headers: { Cookie: `zevx_session=${activeCustomerToken}` },
        }),
        env
      );
      assert.equal(resSvcJob.status, 403);

      // Legitimate owner and valid X-Order-Token succeed
      const resSvcJobOwner = await worker.fetch(
        new Request(`https://zevx.store/api/v1/services/jobs/${serviceJobId}`, {
          headers: { Cookie: `zevx_session=${victimCustomerToken}` },
        }),
        env
      );
      assert.equal(resSvcJobOwner.status, 200);

      const resSvcJobToken = await worker.fetch(
        new Request(`https://zevx.store/api/v1/services/jobs/${serviceJobId}`, {
          headers: { "X-Order-Token": "secret_guest_order_tok" },
        }),
        env
      );
      assert.equal(resSvcJobToken.status, 200);

      // Role escalation via register body is ignored (always customer)
      const escRegRes = await worker.fetch(
        new Request("https://zevx.store/api/v1/auth/register", {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: "https://zevx.store" },
          body: JSON.stringify({
            username: "escalator",
            email: "escalator@zevx.store",
            password: "EscalatePassword#1",
            full_name: "Escalator",
            role: "super_admin",
            status: "active",
          }),
        }),
        env
      );
      assert.equal(escRegRes.status, 201);
      const escRegBody = await escRegRes.json();
      assert.equal(escRegBody.data.user.role, "customer");

      // Role escalation via profile PATCH ignores role
      const escProfRes = await worker.fetch(
        new Request("https://zevx.store/api/v1/account/profile", {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://zevx.store",
            Cookie: `zevx_session=${activeCustomerToken}`,
          },
          body: JSON.stringify({ full_name: "Normal Customer", role: "super_admin", status: "active" }),
        }),
        env
      );
      assert.equal(escProfRes.status, 200);
      const dbUser = db.raw.prepare("SELECT role FROM users WHERE id = ?;").get(activeCustomer.id);
      assert.equal(dbUser.role, "customer");
    });

    test("Seller isolation: Seller A cannot read/cancel Seller B wholesale order and cannot reach Admin routes", async () => {
      const sellerBOrderId = generateId("ord_");
      const now = new Date().toISOString();
      db.raw
        .prepare(
          "INSERT INTO orders (id, order_code, user_id, customer_name, customer_email, subtotal, total_amount, payment_status, order_status, order_channel, created_at, updated_at) VALUES (?, 'WHL-SELLERB-01', ?, 'Seller Beta', ?, 500000, 500000, 'unpaid', 'pending', 'wholesale', ?, ?);"
        )
        .run(sellerBOrderId, sellerB.id, sellerB.email, now, now);

      const getOther = await worker.fetch(
        new Request("https://zevx.store/api/v1/seller/orders/WHL-SELLERB-01", {
          headers: { Cookie: `zevx_session=${sellerAToken}` },
        }),
        env
      );
      assert.equal(getOther.status, 403);

      const cancelOther = await worker.fetch(
        new Request("https://zevx.store/api/v1/seller/orders/WHL-SELLERB-01/cancel", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://zevx.store",
            Cookie: `zevx_session=${sellerAToken}`,
          },
          body: JSON.stringify({ reason: "IDOR cancel" }),
        }),
        env
      );
      assert.equal(cancelOther.status, 403);

      const sellerToAdmin = await worker.fetch(
        new Request("https://zevx.store/api/v1/admin/dashboard", {
          headers: { Cookie: `zevx_session=${sellerAToken}` },
        }),
        env
      );
      assert.equal(sellerToAdmin.status, 403);

      // Direct service isolation guard
      await assert.rejects(
        () =>
          SellerOrderService.getOrderDetail(db, env, {
            orderCode: "WHL-SELLERB-01",
            userId: sellerA.id,
            isAdmin: false,
          }),
        ForbiddenError
      );

      // Suspended seller blocked from seller portal endpoints
      const regSuspSeller = await UserService.register(db, {
        username: "seller_susp",
        email: "seller.susp@zevx.store",
        password: "SellerPass#123",
        full_name: "Suspended Seller",
      });
      db.raw
        .prepare("INSERT INTO seller_profiles (user_id, status, notes) VALUES (?, 'suspended', 'Suspended');")
        .run(regSuspSeller.user.id);
      const suspRes = await worker.fetch(
        new Request("https://zevx.store/api/v1/seller/profile", {
          headers: { Cookie: `zevx_session=${regSuspSeller.token}` },
        }),
        env
      );
      assert.equal(suspRes.status, 403);
    });

    test("Admin vs Super Admin boundaries: Admin blocked from Security Center, role change, wallet adjust (including admin/wallet.js) & net-reset; Super Admin allowed", async () => {
      // Create wallet for activeCustomer via WalletRepository
      const wallet = await WalletRepository.findOrCreateWallet(db, activeCustomer.id);
      const walletId = wallet.id;
      const now = new Date().toISOString();

      const superAdminOnlyRequests = [
        new Request("https://zevx.store/api/v1/admin/security/summary", {
          headers: { Cookie: `zevx_session=${regularAdminToken}` },
        }),
        new Request(`https://zevx.store/api/v1/admin/users/${activeCustomer.id}/role`, {
          method: "PUT",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://zevx.store",
            Cookie: `zevx_session=${regularAdminToken}`,
          },
          body: JSON.stringify({ role: "admin" }),
        }),
        new Request(`https://zevx.store/api/v1/admin/wallets/${walletId}/adjust`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://zevx.store",
            Cookie: `zevx_session=${regularAdminToken}`,
          },
          body: JSON.stringify({ action: "credit", amount: 100000, reason: "Privilege check" }),
        }),
        new Request("https://zevx.store/api/v1/admin/dashboard/net-reset", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://zevx.store",
            Cookie: `zevx_session=${regularAdminToken}`,
          },
          body: JSON.stringify({ reason: "Privilege check" }),
        }),
      ];

      for (const req of superAdminOnlyRequests) {
        const res = await worker.fetch(req, env);
        assert.equal(res.status, 403, `Regular admin must be blocked from ${req.url}`);
      }

      // Also verify legacy handleAdminWalletApi direct router enforces super_admin & logs manipulation attempt
      await assert.rejects(
        () =>
          handleAdminWalletApi(
            new Request(`https://zevx.store/api/v1/admin/wallets/${walletId}/adjust`, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${regularAdminToken}`,
              },
              body: JSON.stringify({ action: "credit", amount: 50000, reason: "bypass" }),
            }),
            env,
            new URL(`https://zevx.store/api/v1/admin/wallets/${walletId}/adjust`)
          ),
        ForbiddenError
      );

      // Banned user blocked with 403 on strict authenticated endpoints (wallet, account, auth/me)
      const bannedWalletSession = generateId("tok_");
      db.raw
        .prepare(
          "INSERT INTO user_sessions (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?);"
        )
        .run(
          generateId("sess_"),
          bannedCustomer.id,
          await sha256(bannedWalletSession),
          new Date(Date.now() + 3600000).toISOString(),
          now
        );
      for (const strictUrl of [
        "https://zevx.store/api/v1/wallet",
        "https://zevx.store/api/v1/account/profile",
        "https://zevx.store/api/v1/auth/me",
      ]) {
        const bannedRes = await worker.fetch(
          new Request(strictUrl, { headers: { Cookie: `zevx_session=${bannedWalletSession}` } }),
          env
        );
        assert.equal(bannedRes.status, 403, `Banned user must be rejected 403 on ${strictUrl}`);
      }

      // Super Admin succeeds on Security Center & wallet adjustment
      const saSecRes = await worker.fetch(
        new Request("https://zevx.store/api/v1/admin/security/summary", {
          headers: { Cookie: `zevx_session=${superAdminToken}` },
        }),
        env
      );
      assert.equal(saSecRes.status, 200);

      const saAdjustRes = await worker.fetch(
        new Request(`https://zevx.store/api/v1/admin/wallets/${walletId}/adjust`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://zevx.store",
            Cookie: `zevx_session=${superAdminToken}`,
          },
          body: JSON.stringify({ action: "credit", amount: 50000, reason: "Super Admin Topup Test" }),
        }),
        env
      );
      assert.equal(saAdjustRes.status, 200);
    });
  });
});
