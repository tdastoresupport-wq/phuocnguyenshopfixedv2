/**
 * Comprehensive Security Defense Kit & ZevX Store Hardening Integration Suite
 *
 * Covers Phase 1 - Phase 5 validation criteria:
 * - Path traversal, sensitive probe blocking (.env, .dev.vars, .git, *.sql, *.map, _worker.js, _headers)
 * - Public asset preservation (/assets/css/main.css, /assets/images/brand/zevx-store-logo.gif)
 * - TRACE/CONNECT 405 enforcement
 * - HTML /admin & /seller path-encoding & Accept: application/json bypass prevention
 * - security_events audit logging with redaction (no query string, cookies, tokens, passwords, bodies)
 * - 7-day retention cleanup via scheduled cron trigger & skip-safe fallback
 * - Edge auth rate limiter (SECURITY_AUTH_LIMITER) + CF-Connecting-IP spoofing prevention + webhook exemption
 * - Route-specific D1 rate limiting (forgot-password, reset-password, products/services search)
 * - Turnstile verification (fail-closed) + /api/v1/auth/turnstile-config never leaking secrets
 * - Authorization, IDOR, wholesale-only / seller_only retail checkout bypass fix, paymentMethod validation
 * - CSRF, CORS no-wildcard guarantee, session HttpOnly/Secure/SameSite cookie & logout revocation
 * - Webhook signature verification, replay idempotency, and underpayment protection
 * - Security headers (HSTS preservation, CORP, X-DNS-Prefetch-Control, Report-Only CSP, null-body 204/304/HEAD)
 * - Deployment hygiene (.assetsignore verification)
 */

import { test, describe, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

import worker from "../src/worker.js";
import { parseJsonBody } from "../src/lib/http.js";
import { applySecurityHeaders, HSTS_HEADER } from "../src/lib/security-headers.js";
import {
  isSensitiveProbe,
  canonicalizePathname,
  routeBucket,
  getObservedClientIp,
  writeSecurityEvent,
  purgeOldSecurityEvents,
} from "../src/lib/security-defense.js";
import { verifyTurnstile } from "../src/lib/turnstile.js";
import { PayloadTooLargeError } from "../src/lib/errors.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");

function createSqliteD1(options = {}) {
  const skipSecurityMigration = options.skipSecurityMigration === true;
  const db = new DatabaseSync(":memory:");
  const migrationsDir = path.join(rootDir, "migrations");
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql") && (!skipSecurityMigration || f !== "0023_security_events.sql"))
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
            return { results: db.prepare(query).all(...params) };
          },
          async run() {
            const info = db.prepare(query).run(...params);
            return { success: true, meta: { changes: info.changes, last_row_id: Number(info.lastInsertRowid) } };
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
        const results = [];
        for (const s of statements) {
          results.push(await s.run());
        }
        db.exec("COMMIT;");
        return results;
      } catch (err) {
        db.exec("ROLLBACK;");
        throw err;
      }
    },
    async exec(sql) {
      return db.exec(sql);
    },
  };
}

function createWaitUntilCollector() {
  const pending = [];
  return {
    ctx: {
      waitUntil(promise) {
        pending.push(Promise.resolve(promise));
      },
    },
    async flush() {
      await Promise.allSettled(pending.splice(0));
    },
  };
}

function extractSessionCookieHeader(setCookieHeaders) {
  const list = Array.isArray(setCookieHeaders) ? setCookieHeaders : [setCookieHeaders];
  for (const cookieStr of list) {
    if (typeof cookieStr === "string" && cookieStr.startsWith("zevx_session=")) {
      return cookieStr.split(";")[0];
    }
  }
  return "";
}

function createEnv(db, overrides = {}) {
  return {
    DB: db,
    SECURITY_DB: db,
    ASSETS: {
      async fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/assets/css/main.css") {
          return new Response("body { margin: 0; }", {
            status: 200,
            headers: { "Content-Type": "text/css; charset=utf-8" },
          });
        }
        if (p === "/assets/images/brand/zevx-store-logo.gif") {
          return new Response(new Uint8Array([71, 73, 70, 56, 57, 97]), {
            status: 200,
            headers: { "Content-Type": "image/gif" },
          });
        }
        if (p === "/index.html" || p === "/login.html" || p === "/admin/login.html" || p === "/admin/index.html" || p === "/seller/index.html") {
          return new Response("<!doctype html><html><body>OK</body></html>", {
            status: 200,
            headers: { "Content-Type": "text/html; charset=utf-8" },
          });
        }
        return new Response("Asset Not Found", { status: 404 });
      },
    },
    SEPAY_API_TOKEN: "sepay_unit_test_secret_token_001",
    SEPAY_BANK_CODE: "MB",
    SEPAY_BANK_ACCOUNT: "0386998925",
    SEPAY_BANK_ACCOUNT_NAME: "ZEVX TEST ACCOUNT",
    APP_ENV: "production",
    ...overrides,
  };
}

describe("Security Defense Kit & ZevX Store End-to-End Hardening", () => {
  let db;
  let env;
  let customerACookie = "";
  let customerBCookie = "";
  let sellerACookie = "";
  let sellerBCookie = "";
  let adminCookie = "";
  let retailProductId = "prod_retail_sec_01";
  let wholesaleProductId = "prod_wholesale_sec_01";
  let customerAOrderCode = "";
  let sellerAOrderCode = "";

  before(async () => {
    db = createSqliteD1();
    env = createEnv(db);
    const { ctx, flush } = createWaitUntilCollector();

    // Register Customer A, Customer B, Seller A, Seller B, Admin via real API flow
    const usersToCreate = [
      { key: "custA", email: "custa@example.com", username: "cust_sec_a", full_name: "Customer A" },
      { key: "custB", email: "custb@example.com", username: "cust_sec_b", full_name: "Customer B" },
      { key: "sellA", email: "sella@example.com", username: "sell_sec_a", full_name: "Seller A" },
      { key: "sellB", email: "sellb@example.com", username: "sell_sec_b", full_name: "Seller B" },
      { key: "admin", email: "admin@example.com", username: "admin_sec_root", full_name: "Admin Sec" },
    ];

    const cookies = {};
    const ids = {};

    for (const u of usersToCreate) {
      const regRes = await worker.fetch(
        new Request("https://store.zevx.test/api/v1/auth/register", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://store.zevx.test",
            "Sec-Fetch-Site": "same-origin",
            "CF-Connecting-IP": `203.0.113.${usersToCreate.indexOf(u) + 10}`,
          },
          body: JSON.stringify({
            email: u.email,
            username: u.username,
            full_name: u.full_name,
            password: "StrongPassword!123",
          }),
        }),
        env,
        ctx
      );
      assert.equal(regRes.status, 201, `Failed registering ${u.key}`);
      const json = await regRes.json();
      ids[u.key] = json.data.user.id;
      const setCookies = regRes.headers.getSetCookie?.() || [regRes.headers.get("Set-Cookie")];
      cookies[u.key] = extractSessionCookieHeader(setCookies);
      assert.ok(cookies[u.key].startsWith("zevx_session="));

      // Verify HttpOnly; Secure; SameSite attributes on Set-Cookie
      const rawCookieStr = setCookies.find((c) => c && c.startsWith("zevx_session=")) || "";
      assert.match(rawCookieStr, /HttpOnly/i);
      assert.match(rawCookieStr, /Secure/i);
      assert.match(rawCookieStr, /SameSite=Lax/i);
    }

    await flush();

    customerACookie = cookies.custA;
    customerBCookie = cookies.custB;
    sellerACookie = cookies.sellA;
    sellerBCookie = cookies.sellB;
    adminCookie = cookies.admin;

    // Elevate roles in D1 for Seller A, Seller B (via seller_profiles), Admin (via users.role)
    const now = new Date().toISOString();
    await db
      .prepare("UPDATE users SET role = 'admin' WHERE id = ?;")
      .bind(ids.admin)
      .run();

    await db
      .prepare(
        `INSERT INTO seller_profiles (user_id, granted_by, granted_at, status, notes, created_at, updated_at)
         VALUES (?, ?, ?, 'active', 'Security test seller', ?, ?),
                (?, ?, ?, 'active', 'Security test seller', ?, ?);`
      )
      .bind(ids.sellA, ids.admin, now, now, now, ids.sellB, ids.admin, now, now, now)
      .run();

    // Seed categories & products (one retail, one wholesale seller_only)
    await db
      .prepare(
        `INSERT INTO categories (id, name, slug, access_scope, sort_order, status, created_at, updated_at)
         VALUES ('cat_retail_sec', 'Retail Digital', 'retail-digital', 'public', 1, 'active', ?, ?),
                ('cat_seller_sec', 'Wholesale Source', 'wholesale-source', 'seller_only', 2, 'active', ?, ?);`
      )
      .bind(now, now, now, now)
      .run();

    await db
      .prepare(
        `INSERT INTO products (
          id, category_id, name, slug, sku, product_type, channel, price, wholesale_price,
          stock_quantity, status, created_at, updated_at
        ) VALUES
          (?, 'cat_retail_sec', 'Retail Gift Card', 'retail-gift-card', 'SKU-RETAIL-SEC-1', 'digital', 'retail', 100000, NULL, 50, 'active', ?, ?),
          (?, 'cat_seller_sec', 'Wholesale Private Pool', 'wholesale-private-pool', 'SKU-WHOLESALE-SEC-1', 'digital', 'wholesale', 250000, 150000, 50, 'active', ?, ?);`
      )
      .bind(retailProductId, now, now, wholesaleProductId, now, now)
      .run();
  });

  test("1. Sensitive path probes & traversal return 404, public assets return 200, and query strings are redacted", async () => {
    const probes = [
      "/.env?leak=supersecret123",
      "/.env.production",
      "/.dev.vars?api=xyz",
      "/.git/HEAD",
      "/.svn/entries",
      "/wrangler.toml",
      "/package.json",
      "/package-lock.json",
      "/backup_pre_v5.sql",
      "/database.sql",
      "/_worker.js",
      "/_headers",
      "/.assetsignore",
      "/assets/js/main.js.map",
      "/migrations/0001_create_users.sql",
      "/assets/..%2f.dev.vars?token=dontlogme",
      "/%2e%2e/.env",
    ];

    for (const p of probes) {
      assert.equal(isSensitiveProbe(p.split("?")[0]), true, `Expected sensitive probe match for ${p}`);
      const { ctx, flush } = createWaitUntilCollector();
      const res = await worker.fetch(
        new Request(`https://store.zevx.test${p}`, {
          headers: { "CF-Connecting-IP": "198.51.100.77", "CF-Ray": "ray-probe-1" },
        }),
        env,
        ctx
      );
      await flush();
      assert.equal(res.status, 404, `Expected 404 for ${p}`);
    }

    // Verify query strings NEVER landed in security_events
    const events = await db.prepare("SELECT path, details_json FROM security_events WHERE event_type = 'sensitive_path_probe';").all();
    assert.ok(events.results.length >= probes.length);
    for (const row of events.results) {
      assert.equal(row.path.includes("?"), false, `Query leaked into path: ${row.path}`);
      assert.equal(row.path.includes("supersecret123"), false);
      assert.equal(row.path.includes("dontlogme"), false);
      assert.equal(row.details_json.includes("dontlogme"), false);
    }

    // Verify public CSS and GIF continue serving 200 cleanly
    for (const assetPath of ["/assets/css/main.css", "/assets/images/brand/zevx-store-logo.gif"]) {
      assert.equal(isSensitiveProbe(assetPath), false);
      const { ctx, flush } = createWaitUntilCollector();
      const res = await worker.fetch(new Request(`https://store.zevx.test${assetPath}`), env, ctx);
      await flush();
      assert.equal(res.status, 200, `Public asset ${assetPath} failed`);
      assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff");
    }
  });

  test("2. Disallowed TRACE/CONNECT return 405 Method Not Allowed", async () => {
    for (const method of ["TRACE", "CONNECT"]) {
      const { ctx, flush } = createWaitUntilCollector();
      // Construct Worker-style Request mock because Node Undici rejects TRACE/CONNECT in constructor
      const res = await worker.fetch({ url: "https://store.zevx.test/", method, headers: new Headers() }, env, ctx);
      await flush();
      assert.equal(res.status, 405);
      assert.ok(res.headers.get("Allow"));
    }
  });

  test("3. Encoded path & Accept-header HTML auth bypasses are blocked and logged without secrets", async () => {
    assert.equal(canonicalizePathname("/%61dmin//users.html"), "/admin/users.html");
    assert.equal(canonicalizePathname("/admin/"), "/admin/");
    assert.equal(canonicalizePathname("/%73eller//orders.html"), "/seller/orders.html");
    assert.equal(isSensitiveProbe("/.env/"), true);

    // Unauthenticated encoded admin HTML probe with Accept: application/json -> still triggers 302 login redirect
    {
      const { ctx, flush } = createWaitUntilCollector();
      const res = await worker.fetch(
        new Request("https://store.zevx.test/%61dmin//index.html", {
          headers: { Accept: "application/json" },
        }),
        env,
        ctx
      );
      await flush();
      assert.equal(res.status, 302);
      assert.ok((res.headers.get("Location") || "").includes("/admin/login"));
    }

    // Customer trying /%61dmin/ or /%73eller/ -> 403 + logged to security_events without Cookie header
    for (const target of ["/%61dmin/index.html", "/%73eller/index.html"]) {
      const { ctx, flush } = createWaitUntilCollector();
      const res = await worker.fetch(
        new Request(`https://store.zevx.test${target}?secretParam=hidden`, {
          headers: {
            Accept: "application/json",
            Cookie: customerACookie,
            "CF-Connecting-IP": "198.51.100.88",
          },
        }),
        env,
        ctx
      );
      await flush();
      assert.equal(res.status, 403);
    }

    const denials = await db
      .prepare("SELECT path, ip_address, details_json FROM security_events WHERE event_type = 'authorization_denied' ORDER BY occurred_at DESC LIMIT 5;")
      .all();
    assert.ok(denials.results.length >= 2);
    for (const row of denials.results) {
      assert.equal(row.path.includes("secretParam"), false);
      assert.equal(row.details_json.includes(customerACookie), false);
    }

    // Normal customer cannot access Seller or Admin API
    for (const apiPath of ["/api/v1/seller/profile", "/api/v1/admin/users"]) {
      const { ctx, flush } = createWaitUntilCollector();
      const res = await worker.fetch(
        new Request(`https://store.zevx.test${apiPath}`, {
          headers: { Cookie: customerACookie },
        }),
        env,
        ctx
      );
      await flush();
      assert.equal(res.status, 403, `Customer unexpectedly accessed ${apiPath}`);
    }

    // Seller cannot access Admin-only API
    {
      const { ctx, flush } = createWaitUntilCollector();
      const res = await worker.fetch(
        new Request("https://store.zevx.test/api/v1/admin/users", {
          headers: { Cookie: sellerACookie },
        }),
        env,
        ctx
      );
      await flush();
      assert.equal(res.status, 403);
    }
  });

  test("4. Security event sanitization & 7-day retention cleanup cron", async () => {
    await writeSecurityEvent(env, null, new Request("https://store.zevx.test/api/v1/auth/login?reset=abc"), {
      eventType: "unit_redaction_check",
      severity: "low",
      details: {
        password: "Password123!",
        token: "secret-jwt-value",
        cookie: "zevx_session=abc",
        authorization: "Bearer xyz",
        safeField: "kept-value",
      },
    });

    const latest = await db
      .prepare("SELECT path, details_json FROM security_events WHERE event_type = 'unit_redaction_check' LIMIT 1;")
      .first();
    assert.equal(latest.path, "/api/v1/auth/login");
    const parsedDetails = JSON.parse(latest.details_json);
    assert.equal(parsedDetails.password, "[REDACTED]");
    assert.equal(parsedDetails.token, "[REDACTED]");
    assert.equal(parsedDetails.cookie, "[REDACTED]");
    assert.equal(parsedDetails.authorization, "[REDACTED]");
    assert.equal(parsedDetails.safeField, "kept-value");

    // Insert old (10 days) and recent (1 day) rows
    const oldTs = new Date(Date.now() - 10 * 86400_000).toISOString();
    const freshTs = new Date(Date.now() - 1 * 86400_000).toISOString();
    await db
      .prepare(
        `INSERT INTO security_events (id, occurred_at, event_type, severity, method, path, details_json)
         VALUES ('evt_old_10d', ?, 'old_probe', 'low', 'GET', '/old', '{}'),
                ('evt_new_1d', ?, 'fresh_probe', 'low', 'GET', '/fresh', '{}');`
      )
      .bind(oldTs, freshTs)
      .run();

    const { ctx, flush } = createWaitUntilCollector();
    await worker.scheduled({ cron: "17 3 * * *" }, env, ctx);
    await flush();

    const oldAfter = await db.prepare("SELECT id FROM security_events WHERE id = 'evt_old_10d';").first();
    const freshAfter = await db.prepare("SELECT id FROM security_events WHERE id = 'evt_new_1d';").first();
    assert.equal(oldAfter, null);
    assert.ok(freshAfter);

    // Gracefully skip if table missing in DB without 0022
    const dbNo0022 = createSqliteD1({ skipSecurityMigration: true });
    const skipped = await purgeOldSecurityEvents({ DB: dbNo0022, SECURITY_DB: dbNo0022 }, 7);
    assert.equal(skipped.skipped, true);
  });

  test("5. Edge auth rate limiting, CF-Connecting-IP enforcement, and route-specific D1 limits", async () => {
    // getObservedClientIp must ignore spoofed X-Forwarded-For
    assert.equal(
      getObservedClientIp(new Request("https://store.zevx.test/", { headers: { "X-Forwarded-For": "1.2.3.4" } })),
      null
    );
    assert.equal(
      getObservedClientIp(
        new Request("https://store.zevx.test/", {
          headers: { "X-Forwarded-For": "1.2.3.4", "CF-Connecting-IP": "198.51.100.55" },
        })
      ),
      "198.51.100.55"
    );

    // Webhooks & admin order verify-payment are excluded from auth edge bucket
    assert.equal(routeBucket("/api/webhooks/sepay"), null);
    assert.equal(routeBucket("/api/v1/webhooks/payos"), null);
    assert.equal(routeBucket("/api/v1/admin/orders/ord-123/verify-payment"), null);
    assert.equal(routeBucket("/api/v1/auth/login"), "auth");
    assert.equal(routeBucket("/api/v1/account/password"), "auth");

    // Edge limiter blocking auth login -> 429
    let limitedKey = "";
    const edgeEnv = createEnv(db, {
      SECURITY_AUTH_LIMITER: {
        async limit({ key }) {
          limitedKey = key;
          return { success: false };
        },
      },
    });
    const { ctx, flush } = createWaitUntilCollector();
    const res429 = await worker.fetch(
      new Request("https://store.zevx.test/api/v1/auth/login", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": "198.51.100.200",
          "X-Forwarded-For": "8.8.8.8",
        },
        body: JSON.stringify({ identifier: "a", password: "b" }),
      }),
      edgeEnv,
      ctx
    );
    await flush();
    assert.equal(res429.status, 429);
    assert.equal(limitedKey, "auth:198.51.100.200");
    assert.equal(res429.headers.get("Retry-After"), "60");

    // Forgot-password D1 rate limiting (5/60s -> 6th returns 429)
    for (let i = 0; i < 5; i++) {
      const r = await worker.fetch(
        new Request("https://store.zevx.test/api/v1/auth/forgot-password", {
          method: "POST",
          headers: { "CF-Connecting-IP": "198.51.100.210", "Content-Type": "application/json" },
          body: JSON.stringify({ email: "test@example.com" }),
        }),
        env
      );
      assert.equal(r.status, 503);
    }
    const r6 = await worker.fetch(
      new Request("https://store.zevx.test/api/v1/auth/forgot-password", {
        method: "POST",
        headers: { "CF-Connecting-IP": "198.51.100.210", "Content-Type": "application/json" },
        body: JSON.stringify({ email: "test@example.com" }),
      }),
      env
    );
    assert.equal(r6.status, 429);

    // Search products D1 rate limiting (25/60s with search query)
    for (let i = 0; i < 25; i++) {
      const r = await worker.fetch(
        new Request("https://store.zevx.test/api/v1/products?search=gift", {
          headers: { "CF-Connecting-IP": "198.51.100.220" },
        }),
        env
      );
      assert.equal(r.status, 200);
    }
    const rSearch26 = await worker.fetch(
      new Request("https://store.zevx.test/api/v1/products?search=gift", {
        headers: { "CF-Connecting-IP": "198.51.100.220" },
      }),
      env
    );
    assert.equal(rSearch26.status, 429);
  });

  test("6. Cloudflare Turnstile fail-closed verification & auth endpoint integration", async () => {
    const tEnv = {
      TURNSTILE_SITE_KEY: "0x4AAAAAAA_PUBLIC_SITEKEY",
      TURNSTILE_SECRET_KEY: "0x4AAAAAAA_SECRET_NEVER_EXPOSE",
      TURNSTILE_HOSTNAMES: "store.zevx.test,localhost",
    };

    // Hostname mismatch rejected
    const badHost = await verifyTurnstile({
      token: "valid_length_turnstile_token_12345",
      request: new Request("https://store.zevx.test/"),
      env: tEnv,
      expectedAction: "login",
      fetchImpl: async () =>
        new Response(JSON.stringify({ success: true, hostname: "evil.example", action: "login" }), { status: 200 }),
    });
    assert.equal(badHost.ok, false);
    assert.equal(badHost.reason, "hostname_mismatch");

    // Action mismatch rejected
    const badAction = await verifyTurnstile({
      token: "valid_length_turnstile_token_12345",
      env: tEnv,
      expectedAction: "register",
      fetchImpl: async () =>
        new Response(JSON.stringify({ success: true, hostname: "store.zevx.test", action: "login" }), { status: 200 }),
    });
    assert.equal(badAction.ok, false);
    assert.equal(badAction.reason, "action_mismatch");

    // Transport error fails closed
    const netFail = await verifyTurnstile({
      token: "valid_length_turnstile_token_12345",
      env: tEnv,
      expectedAction: "login",
      fetchImpl: async () => {
        throw new Error("Siteverify down");
      },
    });
    assert.equal(netFail.ok, false);
    assert.equal(netFail.reason, "siteverify_unavailable");

    // Valid response succeeds and passes CF-Connecting-IP only
    let capturedForm = "";
    const okTurnstile = await verifyTurnstile({
      token: "valid_length_turnstile_token_12345",
      request: new Request("https://store.zevx.test/", {
        headers: { "CF-Connecting-IP": "198.51.100.33", "X-Forwarded-For": "1.1.1.1" },
      }),
      env: tEnv,
      expectedAction: "login",
      fetchImpl: async (_url, opts) => {
        capturedForm = opts.body.toString();
        return new Response(JSON.stringify({ success: true, hostname: "store.zevx.test", action: "login" }), {
          status: 200,
        });
      },
    });
    assert.equal(okTurnstile.ok, true);
    assert.ok(capturedForm.includes("remoteip=198.51.100.33"));
    assert.equal(capturedForm.includes("1.1.1.1"), false);

    // Public turnstile-config returns siteKey only and NEVER leaks TURNSTILE_SECRET_KEY
    const turnstileWorkerEnv = createEnv(db, tEnv);
    const cfgRes = await worker.fetch(
      new Request("https://store.zevx.test/api/v1/auth/turnstile-config"),
      turnstileWorkerEnv
    );
    assert.equal(cfgRes.status, 200);
    const cfgText = await cfgRes.text();
    assert.equal(cfgText.includes(tEnv.TURNSTILE_SECRET_KEY), false);
    const cfgJson = JSON.parse(cfgText);
    assert.equal(cfgJson.data.enabled, true);
    assert.equal(cfgJson.data.siteKey, tEnv.TURNSTILE_SITE_KEY);

    // Enforced /api/v1/auth/login rejects missing token with 403 TURNSTILE_FAILED & logs security_event
    const { ctx, flush } = createWaitUntilCollector();
    const failLogin = await worker.fetch(
      new Request("https://store.zevx.test/api/v1/auth/login", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": "198.51.100.99",
          Origin: "https://store.zevx.test",
          "Sec-Fetch-Site": "same-origin",
        },
        body: JSON.stringify({ identifier: "cust_sec_a", password: "StrongPassword!123" }),
      }),
      turnstileWorkerEnv,
      ctx
    );
    await flush();
    assert.equal(failLogin.status, 403);
    const failJson = await failLogin.json();
    assert.equal(failJson.error.code, "TURNSTILE_FAILED");
  });

  test("7. Retail wholesale-isolation fix, paymentMethod validation, parseJsonBody options fix & IDOR isolation", async () => {
    // Regression: parseJsonBody accepts { maxBytes } object
    await assert.rejects(
      () =>
        parseJsonBody(
          new Request("https://store.zevx.test/", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ filler: "x".repeat(300) }),
          }),
          { maxBytes: 128 }
        ),
      PayloadTooLargeError
    );

    // Unauthenticated user cannot buy/checkout -> 401
    const unauthOrderRes = await worker.fetch(
      new Request("https://store.zevx.test/api/v1/orders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          customerName: "Guest",
          customerEmail: "guest@example.com",
          items: [{ productId: retailProductId, quantity: 1 }],
        }),
      }),
      env
    );
    assert.equal(unauthOrderRes.status, 401);

    // Customer A cannot buy wholesale-only / seller_only product via direct POST /api/v1/orders
    const wholesaleBypassOrder = await worker.fetch(
      new Request("https://store.zevx.test/api/v1/orders", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: customerACookie,
          Origin: "https://store.zevx.test",
          "Sec-Fetch-Site": "same-origin",
        },
        body: JSON.stringify({
          customerName: "Customer A",
          customerEmail: "custa@example.com",
          items: [{ productId: wholesaleProductId, quantity: 1 }],
        }),
      }),
      env
    );
    assert.equal(wholesaleBypassOrder.status, 404);

    // Invalid paymentMethod rejected server-side
    const invalidPayMethodOrder = await worker.fetch(
      new Request("https://store.zevx.test/api/v1/orders", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: customerACookie,
          Origin: "https://store.zevx.test",
          "Sec-Fetch-Site": "same-origin",
        },
        body: JSON.stringify({
          customerName: "Customer A",
          customerEmail: "custa@example.com",
          paymentMethod: "free_bypass",
          items: [{ productId: retailProductId, quantity: 1 }],
        }),
      }),
      env
    );
    assert.ok(invalidPayMethodOrder.status >= 400 && invalidPayMethodOrder.status < 500);

    // Customer A creates valid retail order (tampered price/status ignored by server)
    const okOrderRes = await worker.fetch(
      new Request("https://store.zevx.test/api/v1/orders", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: customerACookie,
          Origin: "https://store.zevx.test",
          "Sec-Fetch-Site": "same-origin",
        },
        body: JSON.stringify({
          customerName: "Customer A",
          customerEmail: "custa@example.com",
          paymentMethod: "sepay",
          total_amount: 1,
          payment_status: "paid",
          items: [{ productId: retailProductId, quantity: 2, unit_price: 1 }],
        }),
      }),
      env
    );
    assert.equal(okOrderRes.status, 201);
    const okOrderJson = await okOrderRes.json();
    customerAOrderCode = okOrderJson.data.order.order_code;
    assert.equal(okOrderJson.data.order.total_amount, 200000);
    assert.equal(okOrderJson.data.order.payment_status, "unpaid");

    // Customer B cannot read Customer A's private account order (strict IDOR 403/404)
    const idorAccountOrderRes = await worker.fetch(
      new Request(`https://store.zevx.test/api/v1/account/orders/${encodeURIComponent(customerAOrderCode)}`, {
        headers: { Cookie: customerBCookie },
      }),
      env
    );
    assert.ok(idorAccountOrderRes.status === 403 || idorAccountOrderRes.status === 404);

    // Public lookup without accessToken masks PII and hides deliveries / payment_reference
    const idorLookupRes = await worker.fetch(
      new Request(`https://store.zevx.test/api/v1/orders/${encodeURIComponent(customerAOrderCode)}`, {
        headers: { Cookie: customerBCookie },
      }),
      env
    );
    assert.equal(idorLookupRes.status, 200);
    const idorLookupJson = await idorLookupRes.json();
    assert.equal(idorLookupJson.data.is_authorized, false);
    assert.equal(idorLookupJson.data.is_authenticated_view, false);
    assert.notEqual(idorLookupJson.data.customer_email, "custa@example.com");
    assert.equal(idorLookupJson.data.payment_reference, null);

    // Seller A creates a wholesale order, Seller B cannot read it
    const addSellerCartRes = await worker.fetch(
      new Request("https://store.zevx.test/api/v1/seller/cart/items", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: sellerACookie,
          Origin: "https://store.zevx.test",
          "Sec-Fetch-Site": "same-origin",
        },
        body: JSON.stringify({ productId: wholesaleProductId, quantity: 2 }),
      }),
      env
    );
    assert.equal(addSellerCartRes.status, 201);

    const sellerCheckoutRes = await worker.fetch(
      new Request("https://store.zevx.test/api/v1/seller/checkout", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: sellerACookie,
          Origin: "https://store.zevx.test",
          "Sec-Fetch-Site": "same-origin",
        },
        body: JSON.stringify({ paymentMethod: "sepay" }),
      }),
      env
    );
    assert.equal(sellerCheckoutRes.status, 201);
    const sellerCheckoutJson = await sellerCheckoutRes.json();
    sellerAOrderCode = sellerCheckoutJson.data.order.order_code;

    const idorSellerRes = await worker.fetch(
      new Request(`https://store.zevx.test/api/v1/seller/orders/${encodeURIComponent(sellerAOrderCode)}`, {
        headers: { Cookie: sellerBCookie },
      }),
      env
    );
    assert.ok(idorSellerRes.status === 403 || idorSellerRes.status === 404);

    // Cross-site CSRF blocked and no permissive CORS wildcard on evil Origin
    const csrfBlockedRes = await worker.fetch(
      new Request("https://store.zevx.test/api/v1/orders", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: customerACookie,
          Origin: "https://evil.example",
          "Sec-Fetch-Site": "cross-site",
        },
        body: JSON.stringify({ items: [{ productId: retailProductId, quantity: 1 }] }),
      }),
      env
    );
    assert.equal(csrfBlockedRes.status, 403);
    assert.notEqual(csrfBlockedRes.headers.get("Access-Control-Allow-Origin"), "*");
    assert.notEqual(csrfBlockedRes.headers.get("Access-Control-Allow-Origin"), "https://evil.example");
  });

  test("8. Webhook signature verification, underpayment protection, replay idempotency, and session revocation", async () => {
    // 1. Invalid webhook token -> 401
    const badSigRes = await worker.fetch(
      new Request("https://store.zevx.test/api/webhooks/sepay", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Apikey wrong_token_value",
        },
        body: JSON.stringify({
          id: 90001,
          code: customerAOrderCode,
          content: `${customerAOrderCode} transfer`,
          transferType: "in",
          transferAmount: 200000,
          accountNumber: "0386998925",
          referenceCode: "REF-BAD-SIG",
        }),
      }),
      env
    );
    assert.equal(badSigRes.status, 401);

    // 2. Underpaid webhook -> does NOT mark order paid
    const underpaidRes = await worker.fetch(
      new Request("https://store.zevx.test/api/webhooks/sepay", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Apikey ${env.SEPAY_API_TOKEN}`,
        },
        body: JSON.stringify({
          id: 90002,
          code: customerAOrderCode,
          content: `${customerAOrderCode} underpaid`,
          transferType: "in",
          transferAmount: 50000,
          accountNumber: "0386998925",
          referenceCode: "REF-UNDER-1",
        }),
      }),
      env
    );
    assert.equal(underpaidRes.status, 200);
    const orderAfterUnderpay = await db
      .prepare("SELECT payment_status FROM orders WHERE order_code = ?;")
      .bind(customerAOrderCode)
      .first();
    assert.notEqual(orderAfterUnderpay.payment_status, "paid");

    // 3. Exact payment webhook marks paid once, replay with same event id is idempotent
    const paidPayload = JSON.stringify({
      id: 90003,
      code: customerAOrderCode,
      content: `${customerAOrderCode} exact pay`,
      transferType: "in",
      transferAmount: 200000,
      accountNumber: "0386998925",
      referenceCode: "REF-EXACT-1",
    });
    const paidRes1 = await worker.fetch(
      new Request("https://store.zevx.test/api/webhooks/sepay", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Apikey ${env.SEPAY_API_TOKEN}`,
        },
        body: paidPayload,
      }),
      env
    );
    assert.equal(paidRes1.status, 200);

    const paidRes2 = await worker.fetch(
      new Request("https://store.zevx.test/api/webhooks/sepay", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Apikey ${env.SEPAY_API_TOKEN}`,
        },
        body: paidPayload,
      }),
      env
    );
    assert.equal(paidRes2.status, 200);
    const orderPaid = await db
      .prepare("SELECT payment_status FROM orders WHERE order_code = ?;")
      .bind(customerAOrderCode)
      .first();
    assert.equal(orderPaid.payment_status, "paid");

    // 4. Session revocation on logout invalidates old cookie immediately
    const logoutRes = await worker.fetch(
      new Request("https://store.zevx.test/api/v1/auth/logout", {
        method: "POST",
        headers: {
          Cookie: customerBCookie,
          Origin: "https://store.zevx.test",
          "Sec-Fetch-Site": "same-origin",
        },
      }),
      env
    );
    assert.equal(logoutRes.status, 200);

    const meAfterLogout = await worker.fetch(
      new Request("https://store.zevx.test/api/v1/auth/me", {
        headers: { Cookie: customerBCookie },
      }),
      env
    );
    assert.equal(meAfterLogout.status, 401);
  });

  test("9. Security headers, HSTS preservation, Report-Only CSP, null-body statuses, and .assetsignore hygiene", async () => {
    const reqHttpsApi = new Request("https://store.zevx.test/api/v1/admin/overview");
    const secured = applySecurityHeaders(
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
      reqHttpsApi,
      { SECURITY_CSP_REPORT_ONLY: "true" }
    );
    assert.equal(secured.headers.get("Strict-Transport-Security"), HSTS_HEADER);
    assert.equal(secured.headers.get("X-DNS-Prefetch-Control"), "off");
    assert.equal(secured.headers.get("Cross-Origin-Resource-Policy"), "same-site");
    assert.ok((secured.headers.get("Cache-Control") || "").includes("no-store"));
    assert.ok((secured.headers.get("Content-Security-Policy") || "").includes("https://challenges.cloudflare.com"));
    assert.ok(secured.headers.get("Content-Security-Policy-Report-Only"));

    // Null-body statuses must never throw TypeError
    for (const status of [204, 304]) {
      const nullBodyRes = applySecurityHeaders(new Response(null, { status }), reqHttpsApi, {});
      assert.equal(nullBodyRes.status, status);
      assert.equal(nullBodyRes.body, null);
    }

    const headRes = applySecurityHeaders(
      new Response("ignored", { status: 200 }),
      new Request("https://store.zevx.test/index.html", { method: "HEAD" }),
      {}
    );
    assert.equal(headRes.body, null);

    // Admin API response through worker sets no-store & Report-Only when enabled
    const adminEnvReportOnly = createEnv(db, { SECURITY_CSP_REPORT_ONLY: "true" });
    const adminRes = await worker.fetch(
      new Request("https://store.zevx.test/api/v1/admin/users", {
        headers: { Cookie: adminCookie },
      }),
      adminEnvReportOnly
    );
    assert.equal(adminRes.status, 200);
    assert.ok((adminRes.headers.get("Cache-Control") || "").includes("no-store"));
    assert.ok(adminRes.headers.get("Content-Security-Policy-Report-Only"));

    // Hygiene check on public/.assetsignore & dist/.assetsignore
    const assetsIgnore = fs.readFileSync(path.join(rootDir, "public", ".assetsignore"), "utf8");
    for (const requiredPattern of [".env", ".dev.vars", "*.sql", "*.map", "_worker.js", "wrangler.*"]) {
      assert.ok(assetsIgnore.includes(requiredPattern), `Missing ${requiredPattern} in .assetsignore`);
    }
  });
});
