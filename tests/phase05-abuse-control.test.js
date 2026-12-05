/**
 * PHASE 05 — REAL CHALLENGE, RATE LIMITING & ABUSE CONTROL ENGINE TEST SUITE
 *
 * Bao phủ đầy đủ 16 kịch bản kiểm thử bắt buộc cho Phase 05:
 *  1. Normal browsing: storefront HTML + /api/v1/products vẫn trả 200 khi cơ chế rate limit/challenge hoạt động.
 *  2. Burst requests: vượt cửa sổ burst kích hoạt 429 RATE_LIMIT_EXCEEDED + Retry-After ngay cả trước sustained cap.
 *  3. Distributed requests: nhiều CF-Connecting-IP khác nhau nhắm cùng userId kích hoạt per-account 429; D1 giữ state dùng chung xuyên isolate.
 *  4. IP spoofing: X-Forwarded-For / X-Real-IP / True-Client-IP bị bỏ qua; chỉ tin CF-Connecting-IP; ::ffff: canonical hóa; IP méo bị chặn fail-safe.
 *  5. Rate window reset: chuyển tiếp cửa sổ thời gian (expires_at / nowMs) phục hồi lưu lượng sạch về 200.
 *  6. Retry-After & X-RateLimit-* accuracy + phân biệt thật giữa block (403 IP_BLOCKED), rate_limit (429 RATE_LIMIT_EXCEEDED), và challenge (403 CHALLENGE_REQUIRED).
 *  7. Concurrent atomic rate counters: N lệnh song song trên D1 không bị lost update / undercount.
 *  8. Challenge token missing: API trả 403 CHALLENGE_REQUIRED đủ nonce, HTML trả Strict-CSP challenge page, verify thiếu token trả 403 CHALLENGE_TOKEN_MISSING.
 *  9. Challenge invalid / bypass attempt / wrong action / IP or session hijack: chặn challengePassed:true, token giả, token login, cookie chuyển IP/UA khác.
 * 10. Challenge expired: nonce & clearance hết hạn đều bị từ chối (403 CHALLENGE_EXPIRED / re-challenge).
 * 11. Challenge replay: gửi lại challengeId, reuse turnstileToken sang challenge/action khác, hoặc vượt singleUse clearance đều bị chặn.
 * 12. Challenge / Turnstile unavailable: fail-closed 503 CHALLENGE_UNAVAILABLE khi thiếu cấu hình hoặc siteverify lỗi; hard block không thể vượt bằng clearance; Admin summary báo trung thực.
 * 13. Allowlist bypass: IP trong allowlist giữ nguyên Observe và không bị auto-enforce.
 * 14. Webhook exemption: /api/webhooks/sepay & /api/v1/webhooks/sepay miễn trừ auto_risk rate_limit/challenge/block.
 * 15. False-positive single-probe safeguard + Risk Engine escalation (Rate Limit -> Challenge -> Temp Block 15m + thu hồi clearance + không đẩy challenge/rate_limit lên WAF IP List).
 * 16. DB failure fail-closed behavior: lỗi D1 hoặc thiếu bảng 0027 làm rate limit/challenge fail-closed 503 SECURITY_ENFORCEMENT_UNAVAILABLE.
 */

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import worker from "../src/worker.js";
import {
  RateLimitService,
  RATE_LIMIT_PROFILES,
  evaluateAtomicWindow,
  pruneExpiredRateLimits,
} from "../src/services/security/rate-limit.service.js";
import {
  ChallengeService,
  CHALLENGE_ACTION,
  CLEARANCE_COOKIE_NAME,
  CLEARANCE_HEADER_NAME,
} from "../src/services/security/challenge.service.js";
import {
  enforceActiveIpControls,
  evaluateAutoRiskForRequest,
  invalidateEdgeSecurityCache,
} from "../src/services/security/edge-enforcement.service.js";
import { CloudflareWafService } from "../src/services/security/cloudflare-waf.service.js";
import { SecurityRepository } from "../src/db/security.repository.js";
import { checkRateLimit } from "../src/lib/rate-limit.js";
import { ServiceUnavailableError, TooManyRequestsError } from "../src/lib/errors.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");

const TEST_SITE_KEY = "0x4AAAAAAA_zevx_sitekey_public";
const TEST_SECRET_KEY = "0x4AAAAAAA_zevx_secretkey_private";
const TEST_HOSTNAMES = "store.zevx.test";

function createSqliteD1({ skipMigrations = [] } = {}) {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  const migrationsDir = path.join(rootDir, "migrations");
  const skipSet = new Set(skipMigrations);
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql") && !skipSet.has(f))
    .sort();

  for (const file of files) {
    db.exec(fs.readFileSync(path.join(migrationsDir, file), "utf8"));
  }

  return {
    raw: db,
    prepare(query) {
      function makeRunner(params = []) {
        return {
          async first(col) {
            const row = db.prepare(query).get(...params);
            if (!row) return null;
            if (col && typeof col === "string") return row[col];
            return row;
          },
          async all() {
            return { results: db.prepare(query).all(...params), meta: {} };
          },
          async run() {
            const info = db.prepare(query).run(...params);
            return {
              success: true,
              meta: { changes: info.changes, last_row_id: Number(info.lastInsertRowid) },
            };
          },
        };
      }
      return {
        bind(...params) {
          return makeRunner(params);
        },
        ...makeRunner([]),
      };
    },
    async batch(statements) {
      db.exec("BEGIN TRANSACTION;");
      try {
        const out = [];
        for (const s of statements) {
          out.push(await s.run());
        }
        db.exec("COMMIT;");
        return out;
      } catch (err) {
        db.exec("ROLLBACK;");
        throw err;
      }
    },
    async exec(sql) {
      db.exec(sql);
      return { success: true };
    },
  };
}

function createWaitUntilCollector() {
  const pending = [];
  return {
    ctx: {
      waitUntil(promise) {
        pending.push(Promise.resolve(promise).catch(() => {}));
      },
    },
    async flush() {
      await Promise.all(pending.splice(0, pending.length));
    },
  };
}

function createTurnstileMockFetch({
  actionMap = {},
  defaultSuccess = true,
  defaultAction = CHALLENGE_ACTION,
  defaultHostname = TEST_HOSTNAMES,
  upstreamStatus = 200,
  throwNetwork = false,
} = {}) {
  const calls = [];
  const fn = async (url, init) => {
    const rawBody = init?.body ? init.body.toString() : "";
    const params = new URLSearchParams(rawBody);
    const token = params.get("response") || "";
    const remoteip = params.get("remoteip") || "";
    calls.push({ url, token, remoteip, secret: params.get("secret") });

    if (throwNetwork) {
      throw new Error("TURNSTILE_NETWORK_DOWN");
    }
    if (upstreamStatus >= 500) {
      return new Response("upstream error", { status: upstreamStatus });
    }

    if (Object.prototype.hasOwnProperty.call(actionMap, token)) {
      const custom = actionMap[token];
      return new Response(
        JSON.stringify({
          success: custom.success !== false,
          hostname: custom.hostname ?? defaultHostname,
          action: custom.action ?? defaultAction,
          challenge_ts: new Date().toISOString(),
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    const resolvedAction = token.startsWith("ts_reg_token_") ? "register" : defaultAction;
    return new Response(
      JSON.stringify({
        success: defaultSuccess,
        hostname: defaultHostname,
        action: resolvedAction,
        challenge_ts: new Date().toISOString(),
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  };
  fn.calls = calls;
  return fn;
}

function createEnv(db, overrides = {}) {
  return {
    APP_ENV: "production",
    DB: db,
    SECURITY_DB: db,
    ASSETS: {
      async fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/" || p === "/index.html") {
          return new Response("<!doctype html><html><head><title>ZevX Store</title></head><body><h1>ZevX Store</h1></body></html>", {
            status: 200,
            headers: { "Content-Type": "text/html; charset=utf-8" },
          });
        }
        return new Response("OK", { status: 200 });
      },
    },
    ...overrides,
  };
}

async function seedCustomerAndCookie(db, env, ip = "198.51.100.10", role = "customer") {
  const { ctx, flush } = createWaitUntilCollector();
  const suffix = `${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
  const reqHeaders = {
    "Content-Type": "application/json",
    Origin: "https://store.zevx.test",
    "Sec-Fetch-Site": "same-origin",
    "CF-Connecting-IP": ip,
  };
  const bodyObj = {
    email: `user_${suffix}@zevx.test`,
    username: `u_${suffix}`,
    full_name: "Test User",
    password: "StrongPassword!2026",
  };

  if (env.TURNSTILE_SECRET_KEY && env.TURNSTILE_DISABLED !== "true") {
    bodyObj.turnstileToken = `ts_reg_token_${suffix}`;
  }

  const res = await worker.fetch(
    new Request("https://store.zevx.test/api/v1/auth/register", {
      method: "POST",
      headers: reqHeaders,
      body: JSON.stringify(bodyObj),
    }),
    env,
    ctx
  );
  await flush();
  assert.equal(res.status, 201, `Seed register failed with ${res.status}`);
  const json = await res.json();
  const userId = json.data.user.id;
  if (role !== "customer") {
    await db.prepare("UPDATE users SET role = ? WHERE id = ?;").bind(role, userId).run();
  }

  const rawCookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get("Set-Cookie")];
  const sessionCookie =
    (Array.isArray(rawCookies) ? rawCookies : [rawCookies])
      .find((c) => typeof c === "string" && c.startsWith("zevx_session="))
      ?.split(";")[0] || "";

  return { userId, email: bodyObj.email, sessionCookie };
}

async function seedProduct(db) {
  const productId = `prod_${Math.random().toString(16).slice(2, 10)}`;
  const nowIso = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO products (
         id, name, slug, sku, short_description, description, price,
         product_type, status, stock_quantity, created_at, updated_at
       ) VALUES (?, 'Phase05 Digital Test Pack', ?, ?, 'Short test desc', 'Test item', 50000, 'digital', 'active', 100, ?, ?);`
    )
    .bind(productId, `phase05-pack-${productId}`, `SKU-${productId}`, nowIso, nowIso)
    .run();
  return productId;
}

describe("Phase 05 — Real Challenge, Rate Limiting & Abuse Control Engine", () => {
  test("1. Normal browsing: public storefront HTML & products API remain 200 cleanly", async () => {
    const db = createSqliteD1();
    await seedProduct(db);
    const env = createEnv(db, {
      TURNSTILE_SITE_KEY: TEST_SITE_KEY,
      TURNSTILE_SECRET_KEY: TEST_SECRET_KEY,
      TURNSTILE_HOSTNAMES: TEST_HOSTNAMES,
      TURNSTILE_FETCH: createTurnstileMockFetch({ defaultAction: CHALLENGE_ACTION }),
    });

    // Restrict an unrelated IP so we prove controls only target offending IPs
    await SecurityRepository.insertIpBlock(db, {
      target: "198.51.100.200",
      scopeType: "ip",
      sourceType: "manual",
      actionMode: "challenge",
      reason: "Suspicious scraper test",
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
    });
    invalidateEdgeSecurityCache(db, { invalidateAll: true });

    const htmlRes = await worker.fetch(
      new Request("https://store.zevx.test/", {
        headers: { "CF-Connecting-IP": "198.51.100.11" },
      }),
      env
    );
    assert.equal(htmlRes.status, 200);
    assert.match(await htmlRes.text(), /ZevX Store/);

    const apiRes = await worker.fetch(
      new Request("https://store.zevx.test/api/v1/products", {
        headers: { "CF-Connecting-IP": "198.51.100.11" },
      }),
      env
    );
    assert.equal(apiRes.status, 200);
    const body = await apiRes.json();
    assert.equal(body.success, true);
  });

  test("2. Burst requests: rapid burst exceeding burst cap triggers 429 + Retry-After before sustained cap", async () => {
    const db = createSqliteD1();
    const env = createEnv(db);
    const burstIp = "198.51.100.22";

    await SecurityRepository.insertIpBlock(db, {
      target: burstIp,
      scopeType: "ip",
      sourceType: "manual",
      actionMode: "rate_limit",
      reason: "Burst protection verification",
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });
    invalidateEdgeSecurityCache(db, { invalidateAll: true });

    // restricted.public_store = burst 3/10s, sustained 8/60s -> request #4 MUST hit 429 burst
    for (let i = 1; i <= 3; i++) {
      const okRes = await worker.fetch(
        new Request("https://store.zevx.test/api/v1/products", {
          headers: { "CF-Connecting-IP": burstIp },
        }),
        env
      );
      assert.equal(okRes.status, 200, `Request #${i} inside burst quota should succeed`);
    }

    const burstRes = await worker.fetch(
      new Request("https://store.zevx.test/api/v1/products", {
        headers: { "CF-Connecting-IP": burstIp },
      }),
      env
    );
    assert.equal(burstRes.status, 429);
    assert.equal(burstRes.headers.get("X-Security-Control"), "rate_limit");
    const retryAfter = Number(burstRes.headers.get("Retry-After"));
    assert.ok(Number.isInteger(retryAfter) && retryAfter >= 1 && retryAfter <= 10, `Expected 1..10 Retry-After, got ${retryAfter}`);
    const errJson = await burstRes.json();
    assert.equal(errJson.error.code, "RATE_LIMIT_EXCEEDED");
    assert.equal(errJson.error.details.dimension, "restricted_ip_burst");
    assert.equal(burstRes.headers.get("X-RateLimit-Remaining"), "0");
    assert.equal(burstRes.headers.get("X-RateLimit-Limit"), String(RATE_LIMIT_PROFILES.restricted.public_store.burst.max));
  });

  test("3. Distributed requests: rotating CF-Connecting-IP on same authenticated userId triggers per-account 429 + shared D1 state across isolates", async () => {
    const db = createSqliteD1();
    const env = createEnv(db);
    const { userId } = await seedCustomerAndCookie(db, env, "198.51.100.30");

    // Simulate 4 requests from 4 DIFFERENT IPs for same userId with accountMaxRequests = 3
    for (let i = 1; i <= 3; i++) {
      await RateLimitService.enforceEndpointQuota(db, {
        ip: `198.51.100.${30 + i}`,
        userId,
        action: "create_order",
        routeBucket: "checkout",
        maxRequests: 20,
        windowSeconds: 60,
        accountMaxRequests: 3,
        accountWindowSeconds: 60,
        nowMs: 1_750_000_000_000,
      });
    }

    await assert.rejects(
      () =>
        RateLimitService.enforceEndpointQuota(db, {
          ip: "198.51.100.99",
          userId,
          action: "create_order",
          routeBucket: "checkout",
          maxRequests: 20,
          windowSeconds: 60,
          accountMaxRequests: 3,
          accountWindowSeconds: 60,
          nowMs: 1_750_000_000_500,
        }),
      (err) =>
        err instanceof TooManyRequestsError &&
        err.details?.dimension === "account_sustained" &&
        Number(err.retryAfterSeconds) >= 59
    );

    // Verify shared D1 state across simulated distinct isolates (clearing isolate cache between calls)
    const distIp = "198.51.100.39";
    await SecurityRepository.insertIpBlock(db, {
      target: distIp,
      scopeType: "ip",
      sourceType: "manual",
      actionMode: "rate_limit",
      reason: "Cross isolate D1 rate limit check",
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });
    for (let i = 0; i < 3; i++) {
      invalidateEdgeSecurityCache(db, { invalidateAll: true }); // simulate fresh isolate every request
      const res = await enforceActiveIpControls(
        new Request("https://store.zevx.test/api/v1/products", { headers: { "CF-Connecting-IP": distIp } }),
        env
      );
      assert.equal(res, null);
    }
    invalidateEdgeSecurityCache(db, { invalidateAll: true });
    const blockedFourth = await enforceActiveIpControls(
      new Request("https://store.zevx.test/api/v1/products", { headers: { "CF-Connecting-IP": distIp } }),
      env
    );
    assert.equal(blockedFourth?.status, 429);
  });

  test("4. IP spoofing: ignores X-Forwarded-For / X-Real-IP / True-Client-IP, canonicalizes ::ffff:, rejects malformed CF-Connecting-IP", async () => {
    const db = createSqliteD1();
    const env = createEnv(db);
    const attackerIp = "198.51.100.44";

    await SecurityRepository.insertIpBlock(db, {
      target: attackerIp,
      scopeType: "ip",
      sourceType: "manual",
      actionMode: "rate_limit",
      reason: "Spoof resistance check",
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });
    invalidateEdgeSecurityCache(db, { invalidateAll: true });

    // Exhaust restricted burst (3) while rotating fake XFF headers + ::ffff: form
    for (let i = 0; i < 3; i++) {
      const headers = new Headers({
        "CF-Connecting-IP": i === 2 ? `::ffff:${attackerIp}` : attackerIp,
        "X-Forwarded-For": `203.0.113.${i + 1}`,
        "X-Real-IP": `203.0.113.${i + 10}`,
        "True-Client-IP": `203.0.113.${i + 20}`,
      });
      const r = await worker.fetch(new Request("https://store.zevx.test/api/v1/products", { headers }), env);
      assert.equal(r.status, 200);
    }

    // 4th request STILL blocked despite brand-new X-Forwarded-For & X-Real-IP
    const spoofedRes = await worker.fetch(
      new Request("https://store.zevx.test/api/v1/products", {
        headers: {
          "CF-Connecting-IP": attackerIp,
          "X-Forwarded-For": "8.8.8.8, 1.1.1.1",
          "X-Real-IP": "9.9.9.9",
          "True-Client-IP": "4.4.4.4",
        },
      }),
      env
    );
    assert.equal(spoofedRes.status, 429);

    // Malformed CF-Connecting-IP cannot bypass using X-Forwarded-For
    const malformedRes = await worker.fetch(
      new Request("https://store.zevx.test/api/v1/products", {
        headers: {
          "CF-Connecting-IP": "198.51.100.44, 1.2.3.4; evil",
          "X-Forwarded-For": "203.0.113.250",
        },
      }),
      env
    );
    assert.equal(malformedRes.status, 403);
  });

  test("5. Rate window reset: expired window resets counter cleanly back to count = 1", async () => {
    const db = createSqliteD1();
    const baseMs = 1_750_100_000_000;
    const ip = "198.51.100.55";

    const r1 = await RateLimitService.enforceEndpointQuota(db, {
      ip,
      action: "wallet_topup",
      routeBucket: "payment",
      maxRequests: 2,
      windowSeconds: 30,
      nowMs: baseMs,
    });
    assert.equal(r1.allowed, true);
    assert.equal(r1.remaining, 1);

    const r2 = await RateLimitService.enforceEndpointQuota(db, {
      ip,
      action: "wallet_topup",
      routeBucket: "payment",
      maxRequests: 2,
      windowSeconds: 30,
      nowMs: baseMs + 5_000,
    });
    assert.equal(r2.allowed, true);
    assert.equal(r2.remaining, 0);

    await assert.rejects(
      () =>
        RateLimitService.enforceEndpointQuota(db, {
          ip,
          action: "wallet_topup",
          routeBucket: "payment",
          maxRequests: 2,
          windowSeconds: 30,
          nowMs: baseMs + 10_000,
        }),
      (err) => err instanceof TooManyRequestsError && err.retryAfterSeconds === 20
    );

    // Advance clock past 30s expiry -> resets counter!
    const afterReset = await RateLimitService.enforceEndpointQuota(db, {
      ip,
      action: "wallet_topup",
      routeBucket: "payment",
      maxRequests: 2,
      windowSeconds: 30,
      nowMs: baseMs + 31_000,
    });
    assert.equal(afterReset.allowed, true);
    assert.equal(afterReset.remaining, 1);
    assert.equal(afterReset.results[0].count, 1);

    // Bounded pruning removes expired rows safely with LIMIT
    const pruned = await pruneExpiredRateLimits(db, { nowMs: baseMs + 120_000, limit: 250 });
    assert.ok(pruned.deleted >= 1);
  });

  test("6. Retry-After accuracy & true semantic distinction: block vs rate_limit vs challenge", async () => {
    const db = createSqliteD1();
    const env = createEnv(db, {
      TURNSTILE_SITE_KEY: TEST_SITE_KEY,
      TURNSTILE_SECRET_KEY: TEST_SECRET_KEY,
      TURNSTILE_HOSTNAMES: TEST_HOSTNAMES,
    });

    // Exact countdown accuracy on RateLimitService
    const t0 = 1_750_200_000_000;
    await evaluateAtomicWindow(db, {
      scope: "ip",
      key: "198.51.100.60",
      action: "sec_check",
      maxRequests: 1,
      windowSeconds: 45,
      nowMs: t0,
    });
    const overAt12s = await evaluateAtomicWindow(db, {
      scope: "ip",
      key: "198.51.100.60",
      action: "sec_check",
      maxRequests: 1,
      windowSeconds: 45,
      nowMs: t0 + 12_000,
    });
    assert.equal(overAt12s.allowed, false);
    assert.equal(overAt12s.retryAfterSeconds, 33);

    // Verify 3 distinct action_modes NEVER collapse to the same response
    const ipBlock = "198.51.100.61";
    const ipRl = "198.51.100.62";
    const ipChg = "198.51.100.63";
    const exp = new Date(Date.now() + 300_000).toISOString();

    await SecurityRepository.insertIpBlock(db, { target: ipBlock, scopeType: "ip", sourceType: "manual", actionMode: "block", reason: "Hard block mode", expiresAt: exp });
    await SecurityRepository.insertIpBlock(db, { target: ipRl, scopeType: "ip", sourceType: "manual", actionMode: "rate_limit", reason: "Rate limit mode", expiresAt: exp });
    await SecurityRepository.insertIpBlock(db, { target: ipChg, scopeType: "ip", sourceType: "manual", actionMode: "challenge", reason: "Challenge mode", expiresAt: exp });
    invalidateEdgeSecurityCache(db, { invalidateAll: true });

    const rBlock = await worker.fetch(new Request("https://store.zevx.test/api/v1/products", { headers: { "CF-Connecting-IP": ipBlock } }), env);
    assert.equal(rBlock.status, 403);
    assert.equal((await rBlock.json()).error.code, "IP_BLOCKED");

    const rChg = await worker.fetch(new Request("https://store.zevx.test/api/v1/products", { headers: { "CF-Connecting-IP": ipChg } }), env);
    assert.equal(rChg.status, 403);
    const chgBody = await rChg.json();
    assert.equal(chgBody.error.code, "CHALLENGE_REQUIRED");
    assert.ok(chgBody.error.details.challengeId);

    // Rate Limit allows within quota then returns 429 with numeric Retry-After
    const rRlFirst = await worker.fetch(new Request("https://store.zevx.test/api/v1/products", { headers: { "CF-Connecting-IP": ipRl } }), env);
    assert.equal(rRlFirst.status, 200);
    await worker.fetch(new Request("https://store.zevx.test/api/v1/products", { headers: { "CF-Connecting-IP": ipRl } }), env);
    await worker.fetch(new Request("https://store.zevx.test/api/v1/products", { headers: { "CF-Connecting-IP": ipRl } }), env);
    const rRlOver = await worker.fetch(new Request("https://store.zevx.test/api/v1/products", { headers: { "CF-Connecting-IP": ipRl } }), env);
    assert.equal(rRlOver.status, 429);
    const rlBody = await rRlOver.json();
    assert.equal(rlBody.error.code, "RATE_LIMIT_EXCEEDED");
    assert.ok(Number(rRlOver.headers.get("Retry-After")) >= 1);
  });

  test("7. Concurrent atomic rate counters: Promise.all across 20 simultaneous increments never undercounts", async () => {
    const db = createSqliteD1();
    const fixedNow = 1_750_300_000_000;
    const tasks = Array.from({ length: 20 }, () =>
      checkRateLimit(db, {
        key: "198.51.100.70",
        action: "concurrent_burst",
        maxRequests: 5,
        windowSeconds: 60,
        failClosed: true,
        nowMs: fixedNow,
      })
        .then((res) => ({ ok: true, res }))
        .catch((err) => ({ ok: false, err }))
    );

    const outcomes = await Promise.all(tasks);
    const passed = outcomes.filter((o) => o.ok);
    const limited = outcomes.filter((o) => !o.ok);

    assert.equal(passed.length, 5, "Exactly 5 concurrent requests must pass");
    assert.equal(limited.length, 15, "Exactly 15 concurrent requests must reject with TooManyRequestsError");
    assert.ok(limited.every((o) => o.err instanceof TooManyRequestsError && o.err.retryAfterSeconds === 60));

    const totalCount = db.raw
      .prepare("SELECT count FROM rate_limits WHERE action = 'concurrent_burst' LIMIT 1;")
      .get()?.count;
    assert.equal(totalCount, 20, "D1 atomic counter must record all 20 increments");
  });

  test("8. Challenge token missing: API & HTML issuance + rejecting verify without turnstileToken", async () => {
    const db = createSqliteD1();
    const mockFetch = createTurnstileMockFetch();
    const env = createEnv(db, {
      TURNSTILE_SITE_KEY: TEST_SITE_KEY,
      TURNSTILE_SECRET_KEY: TEST_SECRET_KEY,
      TURNSTILE_HOSTNAMES: TEST_HOSTNAMES,
      TURNSTILE_FETCH: mockFetch,
    });

    const ip = "198.51.100.80";
    await SecurityRepository.insertIpBlock(db, {
      target: ip,
      scopeType: "ip",
      sourceType: "manual",
      actionMode: "challenge",
      reason: "Challenge missing token verification",
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
    });
    invalidateEdgeSecurityCache(db, { invalidateAll: true });

    // API response emits single-use challenge parameters
    const apiRes = await worker.fetch(
      new Request("https://store.zevx.test/api/v1/products", {
        headers: { "CF-Connecting-IP": ip, "User-Agent": "ZevXBrowser/1.0" },
      }),
      env
    );
    assert.equal(apiRes.status, 403);
    const apiJson = await apiRes.json();
    assert.equal(apiJson.error.code, "CHALLENGE_REQUIRED");
    const { challengeId, challengeToken, siteKey, action } = apiJson.error.details;
    assert.ok(challengeId && challengeToken);
    assert.equal(siteKey, TEST_SITE_KEY);
    assert.equal(action, CHALLENGE_ACTION);

    // HTML browser navigation returns Strict-CSP challenge page (zero inline script/style/on*)
    const htmlRes = await worker.fetch(
      new Request("https://store.zevx.test/", {
        headers: { "CF-Connecting-IP": ip, "User-Agent": "ZevXBrowser/1.0", Accept: "text/html" },
      }),
      env
    );
    assert.equal(htmlRes.status, 403);
    const html = await htmlRes.text();
    assert.match(html, /id="zevx-challenge-app"/);
    assert.match(html, /\/assets\/js\/security-challenge\.js/);
    assert.doesNotMatch(html, /<script(?![^>]*src=)/i);
    assert.doesNotMatch(html, /style=/i);

    // Submitting challenge verify without turnstileToken is rejected cleanly
    const verifyMissing = await worker.fetch(
      new Request("https://store.zevx.test/api/v1/security/challenge/verify", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://store.zevx.test",
          "Sec-Fetch-Site": "same-origin",
          "CF-Connecting-IP": ip,
          "User-Agent": "ZevXBrowser/1.0",
        },
        body: JSON.stringify({ challengeId, challengeToken }),
      }),
      env
    );
    assert.equal(verifyMissing.status, 403);
    assert.equal((await verifyMissing.json()).error.code, "CHALLENGE_TOKEN_MISSING");
  });

  test("9. Challenge invalid / bypass flag / action mismatch / clearance context hijack rejected", async () => {
    const db = createSqliteD1();
    const mockFetch = createTurnstileMockFetch({
      actionMap: {
        ts_wrong_action: { success: true, action: "login" },
        ts_invalid_tok: { success: false, action: CHALLENGE_ACTION },
        ts_valid_tok: { success: true, action: CHALLENGE_ACTION },
      },
    });
    const env = createEnv(db, {
      TURNSTILE_SITE_KEY: TEST_SITE_KEY,
      TURNSTILE_SECRET_KEY: TEST_SECRET_KEY,
      TURNSTILE_HOSTNAMES: TEST_HOSTNAMES,
      TURNSTILE_FETCH: mockFetch,
    });

    const ip = "198.51.100.90";
    await SecurityRepository.insertIpBlock(db, {
      target: ip,
      scopeType: "ip",
      sourceType: "manual",
      actionMode: "challenge",
      reason: "Challenge bypass test",
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
    });
    invalidateEdgeSecurityCache(db, { invalidateAll: true });

    // Issue challenge
    const chgRes = await worker.fetch(
      new Request("https://store.zevx.test/api/v1/products", {
        headers: { "CF-Connecting-IP": ip, "User-Agent": "LegitClient/2.0" },
      }),
      env
    );
    const { challengeId, challengeToken } = (await chgRes.json()).error.details;

    // A. Client-spoofed challengePassed flag in GET URL cannot bypass
    const spoofGet = await worker.fetch(
      new Request("https://store.zevx.test/api/v1/products?challengePassed=1", {
        headers: { "CF-Connecting-IP": ip, "User-Agent": "LegitClient/2.0" },
      }),
      env
    );
    assert.equal(spoofGet.status, 403);
    assert.equal((await spoofGet.json()).error.code, "CHALLENGE_REQUIRED");

    // B. Client-spoofed challengePassed:true in /verify payload is rejected immediately
    const spoofVerify = await worker.fetch(
      new Request("https://store.zevx.test/api/v1/security/challenge/verify", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://store.zevx.test",
          "Sec-Fetch-Site": "same-origin",
          "CF-Connecting-IP": ip,
          "User-Agent": "LegitClient/2.0",
        },
        body: JSON.stringify({ challengeId, challengeToken, challengePassed: true, turnstileToken: "ts_valid_tok" }),
      }),
      env
    );
    assert.equal(spoofVerify.status, 403);
    assert.equal((await spoofVerify.json()).error.code, "CHALLENGE_BYPASS_REJECTED");

    // C. Invalid Turnstile token fails
    const invalidVerify = await worker.fetch(
      new Request("https://store.zevx.test/api/v1/security/challenge/verify", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://store.zevx.test",
          "Sec-Fetch-Site": "same-origin",
          "CF-Connecting-IP": ip,
          "User-Agent": "LegitClient/2.0",
        },
        body: JSON.stringify({ challengeId, challengeToken, turnstileToken: "ts_invalid_tok" }),
      }),
      env
    );
    assert.equal(invalidVerify.status, 403);
    assert.equal((await invalidVerify.json()).error.code, "CHALLENGE_FAILED");

    // D. Token minted for 'login' action is rejected on 'security_challenge'
    const wrongActionVerify = await worker.fetch(
      new Request("https://store.zevx.test/api/v1/security/challenge/verify", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://store.zevx.test",
          "Sec-Fetch-Site": "same-origin",
          "CF-Connecting-IP": ip,
          "User-Agent": "LegitClient/2.0",
        },
        body: JSON.stringify({ challengeId, challengeToken, turnstileToken: "ts_wrong_action" }),
      }),
      env
    );
    assert.equal(wrongActionVerify.status, 403);
    assert.equal((await wrongActionVerify.json()).error.code, "CHALLENGE_ACTION_MISMATCH");

    // E. Valid Turnstile verification grants HttpOnly; Secure; SameSite=Lax clearance cookie
    const okVerify = await worker.fetch(
      new Request("https://store.zevx.test/api/v1/security/challenge/verify", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://store.zevx.test",
          "Sec-Fetch-Site": "same-origin",
          "CF-Connecting-IP": ip,
          "User-Agent": "LegitClient/2.0",
        },
        body: JSON.stringify({ challengeId, challengeToken, turnstileToken: "ts_valid_tok", returnTo: "/cart" }),
      }),
      env
    );
    assert.equal(okVerify.status, 200);
    const setCookie = okVerify.headers.get("Set-Cookie") || "";
    assert.match(setCookie, /zevx_sec_clearance=/);
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /Secure/i);
    const clearanceCookiePair = setCookie.split(";")[0];

    // F. Same IP + same UA succeeds
    const allowedRes = await worker.fetch(
      new Request("https://store.zevx.test/api/v1/products", {
        headers: {
          "CF-Connecting-IP": ip,
          "User-Agent": "LegitClient/2.0",
          Cookie: clearanceCookiePair,
        },
      }),
      env
    );
    assert.equal(allowedRes.status, 200);

    // G. Stolen clearance used with different User-Agent MUST be rejected (re-challenged)
    const hijackedUaRes = await worker.fetch(
      new Request("https://store.zevx.test/api/v1/products", {
        headers: {
          "CF-Connecting-IP": ip,
          "User-Agent": "EvilBot/9.9",
          Cookie: clearanceCookiePair,
        },
      }),
      env
    );
    assert.equal(hijackedUaRes.status, 403);
    assert.equal((await hijackedUaRes.json()).error.code, "CHALLENGE_REQUIRED");

    // H. Stolen clearance used from another IP under challenge mode MUST be rejected
    const ipOther = "198.51.100.91";
    await SecurityRepository.insertIpBlock(db, {
      target: ipOther,
      scopeType: "ip",
      sourceType: "manual",
      actionMode: "challenge",
      reason: "Second challenged IP",
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
    });
    invalidateEdgeSecurityCache(db, { invalidateAll: true });
    const hijackedIpRes = await worker.fetch(
      new Request("https://store.zevx.test/api/v1/products", {
        headers: {
          "CF-Connecting-IP": ipOther,
          "User-Agent": "LegitClient/2.0",
          Cookie: clearanceCookiePair,
        },
      }),
      env
    );
    assert.equal(hijackedIpRes.status, 403);
    assert.equal((await hijackedIpRes.json()).error.code, "CHALLENGE_REQUIRED");
  });

  test("10. Challenge expired: expired challenge nonce & expired clearance are rejected", async () => {
    const db = createSqliteD1();
    const env = createEnv(db, {
      TURNSTILE_SITE_KEY: TEST_SITE_KEY,
      TURNSTILE_SECRET_KEY: TEST_SECRET_KEY,
      TURNSTILE_HOSTNAMES: TEST_HOSTNAMES,
      TURNSTILE_FETCH: createTurnstileMockFetch({ defaultAction: CHALLENGE_ACTION }),
    });
    const ip = "198.51.100.100";
    const t0 = 1_750_400_000_000;
    const req = new Request("https://store.zevx.test/api/v1/products", {
      headers: { "CF-Connecting-IP": ip, "User-Agent": "ExpiryClient/1.0" },
    });

    const issued = await ChallengeService.issueChallenge(db, env, req, { ttlSeconds: 60, nowMs: t0 });
    assert.equal(issued.ok, true);

    await assert.rejects(
      () =>
        ChallengeService.verifyChallengeSubmission(
          db,
          env,
          req,
          {
            challengeId: issued.challengeId,
            challengeToken: issued.challengeToken,
            turnstileToken: "ts_expired_challenge_tok",
          },
          { nowMs: t0 + 61_000 }
        ),
      (err) => err.code === "CHALLENGE_EXPIRED"
    );

    const statusRow = db.raw
      .prepare("SELECT status FROM security_challenges WHERE id = ?;")
      .get(issued.challengeId);
    assert.equal(statusRow?.status, "expired");

    // Issue fresh challenge, verify with short clearance TTL (30s), then test after expiry
    const issued2 = await ChallengeService.issueChallenge(db, env, req, { ttlSeconds: 60, nowMs: t0 + 70_000 });
    const cleared = await ChallengeService.verifyChallengeSubmission(
      db,
      env,
      req,
      {
        challengeId: issued2.challengeId,
        challengeToken: issued2.challengeToken,
        turnstileToken: "ts_fresh_tok_expiry",
      },
      { nowMs: t0 + 71_000, clearanceTtlSeconds: 30 }
    );
    assert.equal(cleared.cleared, true);

    const reqWithClearance = new Request("https://store.zevx.test/api/v1/products", {
      headers: {
        "CF-Connecting-IP": ip,
        "User-Agent": "ExpiryClient/1.0",
        [CLEARANCE_HEADER_NAME]: cleared.clearanceToken,
      },
    });
    const validCheck = await ChallengeService.verifyAndConsumeClearance(db, reqWithClearance, ip, {
      nowMs: t0 + 80_000,
    });
    assert.equal(validCheck.valid, true);

    const expiredClearance = await ChallengeService.verifyAndConsumeClearance(db, reqWithClearance, ip, {
      nowMs: t0 + 102_000,
    });
    assert.equal(expiredClearance.valid, false);
    assert.equal(expiredClearance.reason, "clearance_expired");
  });

  test("11. Challenge replay: prevents nonce reuse, Turnstile token reuse across challenges & auth, and respects singleUse clearance", async () => {
    const db = createSqliteD1();
    const mockFetch = createTurnstileMockFetch({
      actionMap: {
        ts_reusable_token: { success: true, action: CHALLENGE_ACTION },
        ts_login_replay: { success: true, action: "login" },
        ts_single_use: { success: true, action: CHALLENGE_ACTION },
      },
    });
    const env = createEnv(db, {
      TURNSTILE_SITE_KEY: TEST_SITE_KEY,
      TURNSTILE_SECRET_KEY: TEST_SECRET_KEY,
      TURNSTILE_HOSTNAMES: TEST_HOSTNAMES,
      TURNSTILE_FETCH: mockFetch,
    });

    const ip = "198.51.100.110";
    const req = new Request("https://store.zevx.test/api/v1/products", {
      headers: { "CF-Connecting-IP": ip, "User-Agent": "ReplayGuard/1.0" },
    });

    const ch1 = await ChallengeService.issueChallenge(db, env, req, {});
    const v1 = await ChallengeService.verifyChallengeSubmission(db, env, req, {
      challengeId: ch1.challengeId,
      challengeToken: ch1.challengeToken,
      turnstileToken: "ts_reusable_token",
    });
    assert.equal(v1.cleared, true);

    // 1. Replaying same challengeId + challengeToken fails
    await assert.rejects(
      () =>
        ChallengeService.verifyChallengeSubmission(db, env, req, {
          challengeId: ch1.challengeId,
          challengeToken: ch1.challengeToken,
          turnstileToken: "ts_reusable_token",
        }),
      (err) => err.code === "CHALLENGE_REPLAYED"
    );

    // 2. Replaying same Turnstile token against a NEW challengeId is blocked by security_turnstile_replays
    const ch2 = await ChallengeService.issueChallenge(db, env, req, {});
    await assert.rejects(
      () =>
        ChallengeService.verifyChallengeSubmission(db, env, req, {
          challengeId: ch2.challengeId,
          challengeToken: ch2.challengeToken,
          turnstileToken: "ts_reusable_token",
        }),
      (err) => err.code === "CHALLENGE_REPLAYED"
    );

    // 3. Replaying Turnstile token on auth login endpoint also blocked
    const { email } = await seedCustomerAndCookie(db, env, "198.51.100.111");
    const login1 = await worker.fetch(
      new Request("https://store.zevx.test/api/v1/auth/login", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://store.zevx.test",
          "Sec-Fetch-Site": "same-origin",
          "CF-Connecting-IP": "198.51.100.112",
        },
        body: JSON.stringify({ identifier: email, password: "StrongPassword!2026", turnstileToken: "ts_login_replay" }),
      }),
      env
    );
    assert.equal(login1.status, 200);

    const login2 = await worker.fetch(
      new Request("https://store.zevx.test/api/v1/auth/login", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://store.zevx.test",
          "Sec-Fetch-Site": "same-origin",
          "CF-Connecting-IP": "198.51.100.113",
        },
        body: JSON.stringify({ identifier: email, password: "StrongPassword!2026", turnstileToken: "ts_login_replay" }),
      }),
      env
    );
    assert.equal(login2.status, 403);
    assert.equal((await login2.json()).error.code, "TURNSTILE_FAILED");

    // 4. Single-use clearance exhausted after exactly 1 request
    const chSingle = await ChallengeService.issueChallenge(db, env, req, { singleUseClearance: true });
    const vSingle = await ChallengeService.verifyChallengeSubmission(db, env, req, {
      challengeId: chSingle.challengeId,
      challengeToken: chSingle.challengeToken,
      turnstileToken: "ts_single_use",
    });
    assert.equal(vSingle.maxUses, 1);
    const singleReq = new Request("https://store.zevx.test/api/v1/products", {
      headers: {
        "CF-Connecting-IP": ip,
        "User-Agent": "ReplayGuard/1.0",
        [CLEARANCE_HEADER_NAME]: vSingle.clearanceToken,
      },
    });
    const use1 = await ChallengeService.verifyAndConsumeClearance(db, singleReq, ip);
    assert.equal(use1.valid, true);
    const use2 = await ChallengeService.verifyAndConsumeClearance(db, singleReq, ip);
    assert.equal(use2.valid, false);
    assert.equal(use2.reason, "clearance_exhausted");
  });

  test("12. Challenge / Turnstile unavailable: fails closed 503 CHALLENGE_UNAVAILABLE, blocks bypass on hard block, and reports honestly in Admin API", async () => {
    const db = createSqliteD1();
    const adminIp = "198.51.100.250";
    const envUnconfigured = createEnv(db); // NO Turnstile keys!
    const { sessionCookie } = await seedCustomerAndCookie(db, envUnconfigured, adminIp, "super_admin");

    const chIp = "198.51.100.120";
    await SecurityRepository.insertIpBlock(db, {
      target: chIp,
      scopeType: "ip",
      sourceType: "manual",
      actionMode: "challenge",
      reason: "Challenge unavailable fail-closed test",
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
    });
    invalidateEdgeSecurityCache(db, { invalidateAll: true });

    // Unconfigured Turnstile under action_mode = 'challenge' MUST fail closed 503 (never 429, never 200)
    const api503 = await worker.fetch(
      new Request("https://store.zevx.test/api/v1/products", { headers: { "CF-Connecting-IP": chIp } }),
      envUnconfigured
    );
    assert.equal(api503.status, 503);
    assert.equal(api503.headers.get("X-Security-Control"), "challenge-unavailable");
    assert.equal((await api503.json()).error.code, "CHALLENGE_UNAVAILABLE");

    const html503 = await worker.fetch(
      new Request("https://store.zevx.test/", { headers: { "CF-Connecting-IP": chIp, Accept: "text/html" } }),
      envUnconfigured
    );
    assert.equal(html503.status, 503);
    assert.equal(html503.headers.get("X-Security-Control"), "challenge-unavailable");

    // Admin summary truthfully discloses not_configured
    const adminSummaryRes = await worker.fetch(
      new Request("https://store.zevx.test/api/v1/admin/security/summary", {
        headers: { "CF-Connecting-IP": adminIp, Cookie: sessionCookie },
      }),
      envUnconfigured
    );
    assert.equal(adminSummaryRes.status, 200);
    const summaryData = (await adminSummaryRes.json()).data;
    assert.equal(summaryData.challengeStatus.configured, false);
    assert.equal(summaryData.challengeStatus.effective, false);
    assert.equal(summaryData.challengeStatus.mode, "not_configured");
    assert.equal(summaryData.rateLimitStatus.engine, "cloudflare_d1_atomic_windows");

    // Siteverify 5xx upstream failure returns 503 CHALLENGE_UNAVAILABLE
    const envUpstreamDown = createEnv(db, {
      TURNSTILE_SITE_KEY: TEST_SITE_KEY,
      TURNSTILE_SECRET_KEY: TEST_SECRET_KEY,
      TURNSTILE_HOSTNAMES: TEST_HOSTNAMES,
      TURNSTILE_FETCH: createTurnstileMockFetch({ upstreamStatus: 502 }),
    });
    const issued = await ChallengeService.issueChallenge(db, envUpstreamDown, new Request("https://store.zevx.test/api/v1/products", {
      headers: { "CF-Connecting-IP": chIp, "User-Agent": "DownTest/1.0" },
    }));
    const reqDown = new Request("https://store.zevx.test/api/v1/security/challenge/verify", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://store.zevx.test",
        "Sec-Fetch-Site": "same-origin",
        "CF-Connecting-IP": chIp,
        "User-Agent": "DownTest/1.0",
      },
      body: JSON.stringify({
        challengeId: issued.challengeId,
        challengeToken: issued.challengeToken,
        turnstileToken: "ts_upstream_502_token",
      }),
    });
    const resDown = await worker.fetch(reqDown, envUpstreamDown);
    assert.equal(resDown.status, 503);
    assert.equal((await resDown.json()).error.code, "CHALLENGE_UNAVAILABLE");

    // Hard block ('block') CANNOT be bypassed even with valid clearance from another flow, and manual block revokes existing clearance
    const envOk = createEnv(db, {
      TURNSTILE_SITE_KEY: TEST_SITE_KEY,
      TURNSTILE_SECRET_KEY: TEST_SECRET_KEY,
      TURNSTILE_HOSTNAMES: TEST_HOSTNAMES,
      TURNSTILE_FETCH: createTurnstileMockFetch({ defaultAction: CHALLENGE_ACTION }),
    });
    const reqOkIp = new Request("https://store.zevx.test/api/v1/products", {
      headers: { "CF-Connecting-IP": "198.51.100.125", "User-Agent": "BlockRevoke/1.0" },
    });
    const chForBlock = await ChallengeService.issueChallenge(db, envOk, reqOkIp);
    const clearedForBlock = await ChallengeService.verifyChallengeSubmission(db, envOk, reqOkIp, {
      challengeId: chForBlock.challengeId,
      challengeToken: chForBlock.challengeToken,
      turnstileToken: "ts_valid_before_block",
    });

    const manualRes = await worker.fetch(
      new Request("https://store.zevx.test/api/v1/admin/security/blocks", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://store.zevx.test",
          "Sec-Fetch-Site": "same-origin",
          "CF-Connecting-IP": adminIp,
          Cookie: sessionCookie,
        },
        body: JSON.stringify({
          ip: "198.51.100.125",
          actionMode: "block",
          durationMinutes: 30,
          reason: "Escalate to hard block and revoke clearance",
        }),
      }),
      envOk
    );
    assert.equal(manualRes.status, 201);

    const clearanceRow = db.raw
      .prepare("SELECT revoked_at FROM security_challenge_clearances WHERE id = ?;")
      .get(clearedForBlock.clearanceId);
    assert.ok(clearanceRow?.revoked_at, "Manual block must revoke existing clearances for target IP");

    const attemptWithOldClearance = await worker.fetch(
      new Request("https://store.zevx.test/api/v1/products", {
        headers: {
          "CF-Connecting-IP": "198.51.100.125",
          "User-Agent": "BlockRevoke/1.0",
          [CLEARANCE_HEADER_NAME]: clearedForBlock.clearanceToken,
        },
      }),
      envOk
    );
    assert.equal(attemptWithOldClearance.status, 403);
    assert.equal((await attemptWithOldClearance.json()).error.code, "IP_BLOCKED");
  });

  test("13. Allowlist bypass: allowlisted IP stays immune to auto-risk and manual block restrictions", async () => {
    const db = createSqliteD1();
    const env = createEnv(db, {
      TURNSTILE_SITE_KEY: TEST_SITE_KEY,
      TURNSTILE_SECRET_KEY: TEST_SECRET_KEY,
      TURNSTILE_HOSTNAMES: TEST_HOSTNAMES,
    });
    const trustedIp = "198.51.100.130";

    const existingPolicy = await SecurityRepository.getPolicy(db);
    await SecurityRepository.updatePolicy(
      db,
      {
        autoBlockEnabled: true,
        challengeThreshold: existingPolicy.challenge_threshold ?? 45,
        rateLimitThreshold: existingPolicy.rate_limit_threshold ?? 25,
        tempBlockThreshold: existingPolicy.temp_block_threshold ?? 75,
        tempBlockDurationMinutes: existingPolicy.temp_block_duration_minutes ?? 15,
        maxAutoBlockDurationMinutes: existingPolicy.max_auto_block_duration_minutes ?? 1440,
        retentionDays: existingPolicy.retention_days ?? 7,
        allowlistCidrs: ["198.51.100.130/32"],
        protectedPrefixes: existingPolicy.protected_prefixes || [],
        singleProbeNeverBlocks: existingPolicy.single_probe_never_blocks ?? 1,
      },
      "test_admin"
    );
    invalidateEdgeSecurityCache(db, { invalidateAll: true });

    // Even with multiple high-severity signals, allowlisted IP stays Allowlist Bypass
    const nowIso = new Date().toISOString();
    for (let i = 0; i < 4; i++) {
      await db
        .prepare(
          `INSERT INTO security_events (id, occurred_at, event_type, severity, ip_address, method, path, details_json)
           VALUES (?, ?, 'csrf_validation_failed', 'high', ?, 'POST', '/api/v1/orders', '{}');`
        )
        .bind(`evt_allow_${i}`, nowIso, trustedIp)
        .run();
    }

    const req = new Request("https://store.zevx.test/api/v1/products", { headers: { "CF-Connecting-IP": trustedIp } });
    const evalRes = await evaluateAutoRiskForRequest(env, req, "csrf_validation_failed");
    assert.equal(evalRes.decision, "Allowlist Bypass");
    assert.equal(evalRes.blocked, false);

    const prodRes = await worker.fetch(req, env);
    assert.equal(prodRes.status, 200);
  });

  test("14. Webhook exemption: SePay / payment webhooks exempt from auto_risk rate_limit/challenge/block", async () => {
    const db = createSqliteD1();
    const env = createEnv(db, {
      TURNSTILE_SITE_KEY: TEST_SITE_KEY,
      TURNSTILE_SECRET_KEY: TEST_SECRET_KEY,
      TURNSTILE_HOSTNAMES: TEST_HOSTNAMES,
    });
    const webhookSourceIp = "198.51.100.140";

    for (const mode of ["rate_limit", "challenge", "block"]) {
      await db.prepare("DELETE FROM security_ip_blocks WHERE target = ?;").bind(webhookSourceIp).run();
      await SecurityRepository.insertIpBlock(db, {
        target: webhookSourceIp,
        scopeType: "ip",
        sourceType: "auto_risk",
        actionMode: mode,
        reason: `Auto risk ${mode} should spare webhooks`,
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
      });
      invalidateEdgeSecurityCache(db, { invalidateAll: true });

      const control1 = await enforceActiveIpControls(
        new Request("https://store.zevx.test/api/webhooks/sepay", {
          method: "POST",
          headers: { "CF-Connecting-IP": webhookSourceIp },
        }),
        env
      );
      assert.equal(control1, null, `/api/webhooks/sepay must not be halted by auto_risk ${mode}`);

      const control2 = await enforceActiveIpControls(
        new Request("https://store.zevx.test/api/v1/webhooks/sepay", {
          method: "POST",
          headers: { "CF-Connecting-IP": webhookSourceIp },
        }),
        env
      );
      assert.equal(control2, null, `/api/v1/webhooks/sepay must not be halted by auto_risk ${mode}`);
    }
  });

  test("15. False-positive single-probe safeguard + Risk Engine progressive escalation (Rate Limit -> Challenge -> Temp Block 15m) & WAF skipping", async () => {
    const db = createSqliteD1();
    const env = createEnv(db, {
      TURNSTILE_SITE_KEY: TEST_SITE_KEY,
      TURNSTILE_SECRET_KEY: TEST_SECRET_KEY,
      TURNSTILE_HOSTNAMES: TEST_HOSTNAMES,
      TURNSTILE_FETCH: createTurnstileMockFetch({ defaultAction: CHALLENGE_ACTION }),
    });

    const probeIp = "198.51.100.150";
    // Single recon probe returns 404 but NEVER triggers rate_limit/challenge/block
    const { ctx: c1, flush: f1 } = createWaitUntilCollector();
    const probe1 = await worker.fetch(
      new Request("https://store.zevx.test/.env", { headers: { "CF-Connecting-IP": probeIp } }),
      env,
      c1
    );
    await f1();
    assert.equal(probe1.status, 404);
    const activeAfterOne = await SecurityRepository.findActiveBlockForIp(db, probeIp);
    assert.equal(activeAfterOne.status, "not_blocked");

    const okNext = await worker.fetch(
      new Request("https://store.zevx.test/api/v1/products", { headers: { "CF-Connecting-IP": probeIp } }),
      env
    );
    assert.equal(okNext.status, 200);

    // Progressive escalation on an attacking IP
    const atkIp = "198.51.100.155";
    const nowIso = new Date().toISOString();
    const dummyReq = new Request("https://store.zevx.test/api/v1/orders", {
      method: "POST",
      headers: { "CF-Connecting-IP": atkIp, "User-Agent": "Escalator/1.0" },
    });

    // Insert 2 sensitive_path_probe (24) + 1 csrf_validation_failed (22) -> first check threshold step-by-step:
    // Step 1: 1x csrf (22) + 1x probe (12) = 34 (>= 25 -> Rate Limit!)
    await db
      .prepare("INSERT INTO security_events (id, occurred_at, event_type, severity, ip_address, method, path, details_json) VALUES (?, ?, 'csrf_validation_failed', 'high', ?, 'POST', '/api/v1/orders', '{}');")
      .bind("esc_1", nowIso, atkIp).run();
    await db
      .prepare("INSERT INTO security_events (id, occurred_at, event_type, severity, ip_address, method, path, details_json) VALUES (?, ?, 'sensitive_path_probe', 'medium', ?, 'GET', '/.env', '{}');")
      .bind("esc_2", nowIso, atkIp).run();

    const step1 = await evaluateAutoRiskForRequest(env, dummyReq, "sensitive_path_probe");
    assert.equal(step1.decision, "Rate Limit");
    assert.equal(step1.actionMode, "rate_limit");

    // Step 2: Add 1x csrf_validation_failed (22) -> 44 + 12 = 56 (>= 45 -> Challenge!)
    await db
      .prepare("INSERT INTO security_events (id, occurred_at, event_type, severity, ip_address, method, path, details_json) VALUES (?, ?, 'csrf_validation_failed', 'high', ?, 'POST', '/api/v1/orders', '{}');")
      .bind("esc_3", nowIso, atkIp).run();
    const step2 = await evaluateAutoRiskForRequest(env, dummyReq, "csrf_validation_failed");
    assert.equal(step2.decision, "Challenge");
    assert.equal(step2.actionMode, "challenge");

    // Issue and pass a challenge clearance while in challenge mode
    const ch = await ChallengeService.issueChallenge(db, env, dummyReq);
    const cleared = await ChallengeService.verifyChallengeSubmission(db, env, dummyReq, {
      challengeId: ch.challengeId,
      challengeToken: ch.challengeToken,
      turnstileToken: "ts_escalate_clearance",
    });

    // Verify CloudflareWafService refuses to push challenge or rate_limit rows into WAF IP Blocking List
    const challengeRow = (await SecurityRepository.findActiveBlockForIp(db, atkIp)).block;
    const wafSkip = await CloudflareWafService.syncBlock(db, {
      ...env,
      CLOUDFLARE_ACCOUNT_ID: "acc_test",
      CLOUDFLARE_API_TOKEN: "tok_test",
      CLOUDFLARE_WAF_LIST_ID: "list_test",
    }, challengeRow);
    assert.equal(wafSkip.skipped, true);
    assert.equal(wafSkip.failureCode, "ACTION_MODE_NOT_BLOCK_LIST");

    // Step 3: Add 1x wallet_manipulation_attempt (30) -> >= 75 + multi-category -> Temp Block 15m + revokes clearance!
    await db
      .prepare("INSERT INTO security_events (id, occurred_at, event_type, severity, ip_address, method, path, details_json) VALUES (?, ?, 'wallet_manipulation_attempt', 'critical', ?, 'POST', '/api/v1/wallet/topup', '{}');")
      .bind("esc_4", nowIso, atkIp).run();
    const step3 = await evaluateAutoRiskForRequest(env, dummyReq, "wallet_manipulation_attempt");
    assert.equal(step3.decision, "Temp Block 15m");
    assert.equal(step3.actionMode, "block");
    assert.equal(step3.blocked, true);

    const revokedClearance = db.raw
      .prepare("SELECT revoked_at, revoke_reason FROM security_challenge_clearances WHERE id = ?;")
      .get(cleared.clearanceId);
    assert.ok(revokedClearance?.revoked_at, "Escalating to Temp Block must revoke challenge clearances");
    assert.equal(revokedClearance.revoke_reason, "escalated_to_auto_block");
  });

  test("16. DB failure fail-closed behavior: D1 errors/missing tables trigger 503 SECURITY_ENFORCEMENT_UNAVAILABLE (never silent allow)", async () => {
    // Create DB WITHOUT migration 0027 so challenge/replay tables are missing!
    const dbMissing0027 = createSqliteD1({ skipMigrations: ["0027_abuse_control_rate_limit_challenge.sql"] });
    const envMissing = createEnv(dbMissing0027, {
      TURNSTILE_SITE_KEY: TEST_SITE_KEY,
      TURNSTILE_SECRET_KEY: TEST_SECRET_KEY,
      TURNSTILE_HOSTNAMES: TEST_HOSTNAMES,
    });
    const chIp = "198.51.100.160";
    await SecurityRepository.insertIpBlock(dbMissing0027, {
      target: chIp,
      scopeType: "ip",
      sourceType: "manual",
      actionMode: "challenge",
      reason: "Test missing challenge tables fail-closed",
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
    });
    invalidateEdgeSecurityCache(dbMissing0027, { invalidateAll: true });

    // Even when presenting a dummy clearance cookie, missing challenge tables MUST fail closed (503)
    const missingTblRes = await worker.fetch(
      new Request("https://store.zevx.test/api/v1/products", {
        headers: {
          "CF-Connecting-IP": chIp,
          [CLEARANCE_HEADER_NAME]: "dummy_clearance_token_12345678901234567890",
        },
      }),
      envMissing
    );
    assert.equal(missingTblRes.status, 503);
    assert.equal((await missingTblRes.json()).error.code, "SECURITY_ENFORCEMENT_UNAVAILABLE");

    // Broken D1 adapter failing all writes/queries on rate_limits & security_challenges
    const failingDb = {
      prepare() {
        const fail = async () => {
          throw new Error("SQLITE_BUSY: database is locked");
        };
        return {
          bind() {
            return { first: fail, all: fail, run: fail };
          },
          first: fail,
          all: fail,
          run: fail,
        };
      },
    };

    await assert.rejects(
      () =>
        RateLimitService.enforceEndpointQuota(failingDb, {
          ip: chIp,
          action: "create_order",
          routeBucket: "checkout",
          failClosed: true,
        }),
      (err) => err instanceof ServiceUnavailableError && err.code === "SECURITY_ENFORCEMENT_UNAVAILABLE"
    );

    const clearanceCheck = await ChallengeService.verifyAndConsumeClearance(
      failingDb,
      new Request("https://store.zevx.test/api/v1/products", {
        headers: {
          "CF-Connecting-IP": chIp,
          Cookie: `${CLEARANCE_COOKIE_NAME}=1234567890123456789012345678`,
        },
      }),
      chIp
    );
    assert.equal(clearanceCheck.valid, false);
    assert.equal(clearanceCheck.unverifiable, true);

    await assert.rejects(
      () =>
        ChallengeService.verifyChallengeSubmission(
          failingDb,
          createEnv(failingDb, {
            TURNSTILE_SITE_KEY: TEST_SITE_KEY,
            TURNSTILE_SECRET_KEY: TEST_SECRET_KEY,
            TURNSTILE_HOSTNAMES: TEST_HOSTNAMES,
          }),
          new Request("https://store.zevx.test/api/v1/security/challenge/verify", {
            method: "POST",
            headers: { "CF-Connecting-IP": chIp },
          }),
          { challengeId: "chg_1", challengeToken: "tok_1", turnstileToken: "ts_1" }
        ),
      (err) => err instanceof ServiceUnavailableError && err.code === "SECURITY_ENFORCEMENT_UNAVAILABLE"
    );
  });
});
