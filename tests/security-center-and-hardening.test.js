/**
 * Comprehensive Verification Suite:
 * ZevX Security Center, Multi-Signal Risk Engine, Cloudflare WAF Adapter & P0/P1 Security Hardening
 */

import { test, describe, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

import worker from "../src/worker.js";
import { evaluateIpRisk } from "../src/services/security/risk-engine.service.js";
import { CloudflareWafService } from "../src/services/security/cloudflare-waf.service.js";
import { AdminSecurityService } from "../src/services/admin/security.service.js";
import { invalidateEdgeSecurityCache } from "../src/services/security/edge-enforcement.service.js";
import { canonicalizeIp, ipMatchesTarget, parseTargetIpOrCidr } from "../src/lib/ip-utils.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");

function createSqliteD1({ skipMigrations = [] } = {}) {
  const db = new DatabaseSync(":memory:");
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

function extractSessionCookie(setCookieHeaders) {
  if (!setCookieHeaders) return "";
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
        if (p === "/" || p === "/index.html" || p === "/admin/security/index.html") {
          return new Response("<!doctype html><html><body>ZevX OK</body></html>", {
            status: 200,
            headers: { "Content-Type": "text/html; charset=utf-8" },
          });
        }
        return new Response("Not Found", { status: 404 });
      },
    },
    SEPAY_API_TOKEN: "sepay_sec_center_test_token",
    SEPAY_BANK_CODE: "MB",
    SEPAY_BANK_ACCOUNT: "0386998925",
    SEPAY_BANK_ACCOUNT_NAME: "ZEVX TEST ACCOUNT",
    APP_ENV: "production",
    ...overrides,
  };
}

async function createAuthedUser(env, { email, username, fullName, ip, role = "customer", grantedBy = null, db }) {
  const { ctx, flush } = createWaitUntilCollector();
  const res = await worker.fetch(
    new Request("https://store.zevx.test/api/v1/auth/register", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://store.zevx.test",
        "Sec-Fetch-Site": "same-origin",
        "CF-Connecting-IP": ip,
      },
      body: JSON.stringify({
        email,
        username,
        full_name: fullName,
        password: "StrongPassword!123",
      }),
    }),
    env,
    ctx
  );
  await flush();
  assert.equal(res.status, 201, `Register failed for ${username}`);
  const json = await res.json();
  const userId = json.data.user.id;
  const setCookies = res.headers.getSetCookie?.() || [res.headers.get("Set-Cookie")];
  const cookie = extractSessionCookie(setCookies);

  if (role !== "customer") {
    if (role === "seller") {
      const now = new Date().toISOString();
      await db
        .prepare(
          `INSERT INTO seller_profiles (user_id, granted_by, granted_at, status, notes, created_at, updated_at)
           VALUES (?, ?, ?, 'active', 'test seller', ?, ?);`
        )
        .bind(userId, grantedBy || userId, now, now, now)
        .run();
    } else {
      await db.prepare("UPDATE users SET role = ? WHERE id = ?;").bind(role, userId).run();
    }
  }

  return { userId, cookie, email, username };
}

describe("ZevX Security Center, Risk Engine, WAF Sync & Hardening Verification", () => {
  let db;
  let env;
  let customerA;
  let customerB;
  let sellerA;
  let adminRegular;
  let superAdmin;
  let productId = "prod_sec_center_01";
  let customerAOrderCode = "";

  const SUPER_ADMIN_IP = "198.51.100.10";
  const ATTACKER_IP = "203.0.113.88";
  const SINGLE_PROBE_IP = "198.51.100.42";

  before(async () => {
    db = createSqliteD1();
    env = createEnv(db);

    customerA = await createAuthedUser(env, {
      email: "custa_sc@example.com",
      username: "custa_sc",
      fullName: "Customer A",
      ip: "203.0.113.11",
      db,
    });
    customerB = await createAuthedUser(env, {
      email: "custb_sc@example.com",
      username: "custb_sc",
      fullName: "Customer B",
      ip: "203.0.113.12",
      db,
    });
    superAdmin = await createAuthedUser(env, {
      email: "superadmin_sc@example.com",
      username: "superadmin_sc",
      fullName: "Super Admin",
      ip: SUPER_ADMIN_IP,
      role: "super_admin",
      db,
    });
    sellerA = await createAuthedUser(env, {
      email: "sella_sc@example.com",
      username: "sella_sc",
      fullName: "Seller A",
      ip: "203.0.113.13",
      role: "seller",
      grantedBy: superAdmin.userId,
      db,
    });
    adminRegular = await createAuthedUser(env, {
      email: "adminreg_sc@example.com",
      username: "adminreg_sc",
      fullName: "Regular Admin",
      ip: "203.0.113.14",
      role: "admin",
      db,
    });

    const now = new Date().toISOString();
    await db
      .prepare(
        `INSERT INTO categories (id, name, slug, access_scope, sort_order, status, created_at, updated_at)
         VALUES ('cat_sc_1', 'Digital Keys', 'digital-keys', 'public', 1, 'active', ?, ?);`
      )
      .bind(now, now)
      .run();

    await db
      .prepare(
        `INSERT INTO products (
          id, category_id, name, slug, sku, product_type, channel, price, stock_quantity, status, created_at, updated_at
        ) VALUES (?, 'cat_sc_1', 'Test Key SC', 'test-key-sc', 'SKU-SC-01', 'digital', 'retail', 120000, 20, 'active', ?, ?);`
      )
      .bind(productId, now, now)
      .run();

    const { ctx, flush } = createWaitUntilCollector();
    const orderRes = await worker.fetch(
      new Request("https://store.zevx.test/api/v1/orders", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: customerA.cookie,
          Origin: "https://store.zevx.test",
          "Sec-Fetch-Site": "same-origin",
          "CF-Connecting-IP": "203.0.113.11",
        },
        body: JSON.stringify({
          customerName: "Customer A",
          customerEmail: customerA.email,
          items: [{ productId, quantity: 1 }],
          paymentMethod: "sepay",
        }),
      }),
      env,
      ctx
    );
    await flush();
    assert.equal(orderRes.status, 201);
    const orderJson = await orderRes.json();
    customerAOrderCode = orderJson.data.order.order_code;
  });

  test("1. Strict RBAC: Security Center & Wallet Adjust only permit super_admin and log violations cleanly", async () => {
    const forbiddenActors = [
      { name: "customer", cookie: customerA.cookie, ip: "203.0.113.11" },
      { name: "seller", cookie: sellerA.cookie, ip: "203.0.113.13" },
      { name: "regular_admin", cookie: adminRegular.cookie, ip: "203.0.113.14" },
    ];

    for (const actor of forbiddenActors) {
      const { ctx, flush } = createWaitUntilCollector();
      const summaryRes = await worker.fetch(
        new Request("https://store.zevx.test/api/v1/admin/security/summary", {
          headers: { Cookie: actor.cookie, "CF-Connecting-IP": actor.ip },
        }),
        env,
        ctx
      );
      await flush();
      assert.equal(summaryRes.status, 403, `${actor.name} must receive 403 on Security Center`);
    }

    // Regular admin cannot access wallet adjust and generates wallet_manipulation_attempt
    const { ctx, flush } = createWaitUntilCollector();
    const adjustDenied = await worker.fetch(
      new Request(`https://store.zevx.test/api/v1/admin/wallets/${customerA.userId}/adjust`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: adminRegular.cookie,
          Origin: "https://store.zevx.test",
          "Sec-Fetch-Site": "same-origin",
          "CF-Connecting-IP": "203.0.113.14",
        },
        body: JSON.stringify({
          action: "credit",
          amount: 500000,
          reason: "Unauthorized test topup",
        }),
      }),
      env,
      ctx
    );
    await flush();
    assert.equal(adjustDenied.status, 403);

    const manipEvents = await db
      .prepare("SELECT * FROM security_events WHERE event_type = 'wallet_manipulation_attempt';")
      .all();
    assert.ok(manipEvents.results.length >= 1, "Expected wallet_manipulation_attempt event");

    // Super admin CAN call /wallets/:id/create alias & adjust wallet
    const createWalletRes = await worker.fetch(
      new Request(`https://store.zevx.test/api/v1/admin/wallets/${customerA.userId}/create`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: superAdmin.cookie,
          Origin: "https://store.zevx.test",
          "Sec-Fetch-Site": "same-origin",
          "CF-Connecting-IP": SUPER_ADMIN_IP,
        },
        body: JSON.stringify({ reason: "Khởi tạo ví kiểm thử" }),
      }),
      env
    );
    assert.ok(createWalletRes.status === 200 || createWalletRes.status === 201);
    const createWalletJson = await createWalletRes.json();
    const walletId = createWalletJson.data?.id || createWalletJson.data?.wallet?.id;
    assert.ok(walletId);

    const superAdjustRes = await worker.fetch(
      new Request(`https://store.zevx.test/api/v1/admin/wallets/${walletId}/adjust`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: superAdmin.cookie,
          Origin: "https://store.zevx.test",
          "Sec-Fetch-Site": "same-origin",
          "CF-Connecting-IP": SUPER_ADMIN_IP,
        },
        body: JSON.stringify({
          action: "credit",
          amount: 25000,
          reason: "Bù trừ kiểm thử super_admin",
        }),
      }),
      env
    );
    assert.equal(superAdjustRes.status, 200);
    const adjJson = await superAdjustRes.json();
    assert.equal(adjJson.data.newBalance, 25000);
  });

  test("2. Security Events emitted for Auth failures, Privileged login, IDOR ff-reveal, CSRF & Webhook abuse without secret leakage", async () => {
    // a. Auth failure without leaking password
    {
      const { ctx, flush } = createWaitUntilCollector();
      const loginFail = await worker.fetch(
        new Request("https://store.zevx.test/api/v1/auth/login", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://store.zevx.test",
            "Sec-Fetch-Site": "same-origin",
            "CF-Connecting-IP": "198.51.100.61",
          },
          body: JSON.stringify({
            identifier: customerA.email,
            password: "WrongSecretPassword!999",
          }),
        }),
        env,
        ctx
      );
      await flush();
      assert.equal(loginFail.status, 401);
    }

    // b. Privileged login success
    {
      const { ctx, flush } = createWaitUntilCollector();
      const privLogin = await worker.fetch(
        new Request("https://store.zevx.test/api/v1/auth/login", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://store.zevx.test",
            "Sec-Fetch-Site": "same-origin",
            "CF-Connecting-IP": SUPER_ADMIN_IP,
          },
          body: JSON.stringify({
            identifier: superAdmin.username,
            password: "StrongPassword!123",
          }),
        }),
        env,
        ctx
      );
      await flush();
      assert.equal(privLogin.status, 200);
    }

    // c. Cross-user order delivery access (IDOR)
    {
      const { ctx, flush } = createWaitUntilCollector();
      const idorRes = await worker.fetch(
        new Request(`https://store.zevx.test/api/v1/orders/${encodeURIComponent(customerAOrderCode)}/ff-reveal`, {
          headers: {
            Cookie: customerB.cookie,
            "CF-Connecting-IP": "198.51.100.62",
          },
        }),
        env,
        ctx
      );
      await flush();
      assert.equal(idorRes.status, 403);
    }

    // d. CSRF violation
    {
      const { ctx, flush } = createWaitUntilCollector();
      const csrfRes = await worker.fetch(
        new Request("https://store.zevx.test/api/v1/orders", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Cookie: customerA.cookie,
            Origin: "https://attacker.example",
            "Sec-Fetch-Site": "cross-site",
            "CF-Connecting-IP": "198.51.100.63",
          },
          body: JSON.stringify({ items: [{ productId, quantity: 1 }] }),
        }),
        env,
        ctx
      );
      await flush();
      assert.equal(csrfRes.status, 403);
    }

    // e. Webhook signature failure + replay attempt
    {
      const { ctx, flush } = createWaitUntilCollector();
      const badWebhook = await worker.fetch(
        new Request("https://store.zevx.test/api/webhooks/sepay", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Apikey WRONG_WEBHOOK_TOKEN",
            "CF-Connecting-IP": "198.51.100.64",
          },
          body: JSON.stringify({
            id: 777001,
            code: customerAOrderCode,
            content: customerAOrderCode,
            transferType: "in",
            transferAmount: 120000,
            accountNumber: "0386998925",
          }),
        }),
        env,
        ctx
      );
      await flush();
      assert.equal(badWebhook.status, 401);
    }

    for (let i = 0; i < 2; i += 1) {
      const { ctx, flush } = createWaitUntilCollector();
      const okWebhook = await worker.fetch(
        new Request("https://store.zevx.test/api/webhooks/sepay", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Apikey ${env.SEPAY_API_TOKEN}`,
            "CF-Connecting-IP": "198.51.100.65",
          },
          body: JSON.stringify({
            id: 777002,
            code: customerAOrderCode,
            content: `${customerAOrderCode} transfer`,
            transferType: "in",
            transferAmount: 120000,
            accountNumber: "0386998925",
            referenceCode: "REF-SC-777002",
          }),
        }),
        env,
        ctx
      );
      await flush();
      assert.equal(okWebhook.status, 200);
    }

    const allEvents = await db.prepare("SELECT event_type, details_json, path FROM security_events;").all();
    const types = new Set(allEvents.results.map((r) => r.event_type));
    assert.ok(types.has("authentication_failure"), "Missing authentication_failure");
    assert.ok(types.has("privileged_authentication_success"), "Missing privileged_authentication_success");
    assert.ok(types.has("cross_user_resource_access"), "Missing cross_user_resource_access");
    assert.ok(types.has("csrf_validation_failed"), "Missing csrf_validation_failed");
    assert.ok(types.has("webhook_signature_failure"), "Missing webhook_signature_failure");
    assert.ok(types.has("payment_replay_attempt"), "Missing payment_replay_attempt");

    for (const row of allEvents.results) {
      assert.equal(row.details_json.includes("WrongSecretPassword"), false, "Password leaked in event log");
      assert.equal(row.details_json.includes("WRONG_WEBHOOK_TOKEN"), false, "Token leaked in event log");
      assert.equal(row.details_json.includes(env.SEPAY_API_TOKEN), false, "Real secret leaked in event log");
    }
  });

  test("3. Risk Engine False-Positive Safeguards: Single probe stays Observe; private IPs never auto-block; multi-signal triggers Temp Block 15m while protecting Webhooks & Health", async () => {
    // Unit verification of explainable scoring
    const singleProbeEval = evaluateIpRisk({
      ip: SINGLE_PROBE_IP,
      events: [{ event_type: "sensitive_path_probe", severity: "medium", occurred_at: new Date().toISOString() }],
      policy: {
        rate_limit_threshold: 25,
        challenge_threshold: 45,
        temp_block_threshold: 75,
        single_probe_never_blocks: 1,
        auto_block_enabled: 1,
      },
    });
    assert.equal(singleProbeEval.riskScore, 12);
    assert.equal(singleProbeEval.decision, "Observe");
    assert.equal(singleProbeEval.autoBlockEligible, false);

    // Loopback/private IP never auto-blocks even under high score
    const privateIpEval = evaluateIpRisk({
      ip: "127.0.0.1",
      events: [
        { event_type: "webhook_signature_failure", severity: "high", occurred_at: new Date().toISOString() },
        { event_type: "webhook_signature_failure", severity: "high", occurred_at: new Date().toISOString() },
        { event_type: "csrf_validation_failed", severity: "high", occurred_at: new Date().toISOString() },
        { event_type: "authentication_failure", severity: "high", occurred_at: new Date().toISOString() },
      ],
      policy: { temp_block_threshold: 75, auto_block_enabled: 1 },
    });
    assert.equal(privateIpEval.isReservedIp, true);
    assert.equal(privateIpEval.autoBlockEligible, false);
    assert.notEqual(privateIpEval.decision, "Temp Block 15m");

    // Time decay: >3h old events shrink cleanly
    const oldMs = new Date(Date.now() - 240 * 60_000).toISOString();
    const decayedEval = evaluateIpRisk({
      ip: "203.0.113.200",
      events: [
        { event_type: "webhook_signature_failure", severity: "high", occurred_at: oldMs },
        { event_type: "csrf_validation_failed", severity: "high", occurred_at: oldMs },
      ],
      policy: { temp_block_threshold: 75, auto_block_enabled: 1 },
    });
    assert.ok(decayedEval.riskScore < 10);
    assert.equal(decayedEval.decision, "Observe");

    // Live single probe on Worker returns 404, immediate next GET / returns 200 (NEVER blocked!)
    {
      const { ctx, flush } = createWaitUntilCollector();
      const probeRes = await worker.fetch(
        new Request("https://store.zevx.test/.env", { headers: { "CF-Connecting-IP": SINGLE_PROBE_IP } }),
        env,
        ctx
      );
      await flush();
      assert.equal(probeRes.status, 404);

      const followUpRes = await worker.fetch(
        new Request("https://store.zevx.test/", { headers: { "CF-Connecting-IP": SINGLE_PROBE_IP } }),
        env
      );
      assert.equal(followUpRes.status, 200, "Single probe IP must NEVER be blocked on subsequent normal traffic");
    }

    // Multi-signal sustained abuse from ATTACKER_IP triggers Temp Block 15m (score >= 75, >= 2 categories)
    const abuseRequests = [
      new Request("https://store.zevx.test/.dev.vars", { headers: { "CF-Connecting-IP": ATTACKER_IP } }),
      new Request("https://store.zevx.test/api/v1/admin/summary", { headers: { "CF-Connecting-IP": ATTACKER_IP } }),
      new Request("https://store.zevx.test/api/v1/admin/users", { headers: { "CF-Connecting-IP": ATTACKER_IP } }),
      new Request("https://store.zevx.test/api/v1/orders", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: customerA.cookie,
          Origin: "https://evil.example",
          "Sec-Fetch-Site": "cross-site",
          "CF-Connecting-IP": ATTACKER_IP,
        },
        body: JSON.stringify({ items: [{ productId, quantity: 1 }] }),
      }),
      new Request("https://store.zevx.test/api/v1/auth/login", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://store.zevx.test",
          "Sec-Fetch-Site": "same-origin",
          "CF-Connecting-IP": ATTACKER_IP,
        },
        body: JSON.stringify({ identifier: customerA.email, password: "BadPassword1" }),
      }),
      new Request("https://store.zevx.test/api/v1/auth/login", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://store.zevx.test",
          "Sec-Fetch-Site": "same-origin",
          "CF-Connecting-IP": ATTACKER_IP,
        },
        body: JSON.stringify({ identifier: customerA.email, password: "BadPassword2" }),
      }),
    ];

    for (const req of abuseRequests) {
      const { ctx, flush } = createWaitUntilCollector();
      await worker.fetch(req, env, ctx);
      await flush();
    }

    // Confirm auto_risk block exists in D1 and blocks regular storefront & API endpoints
    const autoBlockRow = await db
      .prepare("SELECT * FROM security_ip_blocks WHERE target = ? AND status = 'active' AND source_type = 'auto_risk';")
      .bind(ATTACKER_IP)
      .first();
    assert.ok(autoBlockRow, "Expected multi-signal abuse to trigger automatic temp block");

    const blockedApiRes = await worker.fetch(
      new Request("https://store.zevx.test/api/v1/products", { headers: { "CF-Connecting-IP": ATTACKER_IP } }),
      env
    );
    assert.equal(blockedApiRes.status, 403);
    assert.equal(blockedApiRes.headers.get("Cache-Control"), "no-store");
    const blockedJson = await blockedApiRes.json();
    assert.equal(blockedJson.error.code, "IP_BLOCKED");

    const blockedHtmlRes = await worker.fetch(
      new Request("https://store.zevx.test/", { headers: { "CF-Connecting-IP": ATTACKER_IP } }),
      env
    );
    assert.equal(blockedHtmlRes.status, 403);

    // Health, public CSS assets, and Payment Webhooks remain EXEMPT from auto_risk block
    const healthRes = await worker.fetch(
      new Request("https://store.zevx.test/api/health", { headers: { "CF-Connecting-IP": ATTACKER_IP } }),
      env
    );
    assert.equal(healthRes.status, 200);

    const cssRes = await worker.fetch(
      new Request("https://store.zevx.test/assets/css/main.css", { headers: { "CF-Connecting-IP": ATTACKER_IP } }),
      env
    );
    assert.equal(cssRes.status, 200);

    const webhookStillReachesHandler = await worker.fetch(
      new Request("https://store.zevx.test/api/webhooks/sepay", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Apikey wrong",
          "CF-Connecting-IP": ATTACKER_IP,
        },
        body: JSON.stringify({ id: 999999 }),
      }),
      env
    );
    // 401 from webhook HMAC check proves Worker did NOT block webhook at edge before handler
    assert.equal(webhookStillReachesHandler.status, 401);
  });

  test("4. Security Center Safeguards: Self-lockout, CIDR/Permanent 2-step confirmation, Allowlist overlap, Revoke, Triage & IPv6 Profile", async () => {
    async function superAdminFetch(endpoint, { method = "GET", body = null } = {}) {
      const { ctx, flush } = createWaitUntilCollector();
      const headers = {
        Cookie: superAdmin.cookie,
        "CF-Connecting-IP": SUPER_ADMIN_IP,
        Origin: "https://store.zevx.test",
        "Sec-Fetch-Site": "same-origin",
      };
      if (body !== null) headers["Content-Type"] = "application/json";
      const res = await worker.fetch(
        new Request(`https://store.zevx.test${endpoint}`, {
          method,
          headers,
          body: body !== null ? JSON.stringify(body) : undefined,
        }),
        env,
        ctx
      );
      await flush();
      return res;
    }

    // a. Self-lockout prevented
    const selfBlockRes = await superAdminFetch("/api/v1/admin/security/blocks", {
      method: "POST",
      body: { target: SUPER_ADMIN_IP, reason: "Accidental self block", durationMinutes: 30 },
    });
    assert.equal(selfBlockRes.status, 400);
    assert.equal((await selfBlockRes.json()).error.code, "SELF_LOCKOUT_PREVENTED");

    // b. Short reason rejected
    const shortReasonRes = await superAdminFetch("/api/v1/admin/security/blocks", {
      method: "POST",
      body: { target: "203.0.113.199", reason: "abc", durationMinutes: 30 },
    });
    assert.equal(shortReasonRes.status, 400);
    assert.equal((await shortReasonRes.json()).error.code, "INVALID_REASON");

    // c. Permanent block requires confirmPermanent === true
    const permWithoutConfirm = await superAdminFetch("/api/v1/admin/security/blocks", {
      method: "POST",
      body: { target: "203.0.113.199", reason: "Permanent block test without flag", durationMinutes: "permanent" },
    });
    assert.equal(permWithoutConfirm.status, 400);
    assert.equal((await permWithoutConfirm.json()).error.code, "CONFIRM_PERMANENT_REQUIRED");

    // d. CIDR block requires confirmCidr === true
    const cidrWithoutConfirm = await superAdminFetch("/api/v1/admin/security/blocks", {
      method: "POST",
      body: { target: "198.51.100.128/25", reason: "CIDR test without confirm flag", durationMinutes: 60 },
    });
    assert.equal(cidrWithoutConfirm.status, 400);
    assert.equal((await cidrWithoutConfirm.json()).error.code, "CONFIRM_CIDR_REQUIRED");

    // e. Policy update adds allowlist + verifies threshold constraints
    const invalidPolicyRes = await superAdminFetch("/api/v1/admin/security/policies", {
      method: "PUT",
      body: { rateLimitThreshold: 90, challengeThreshold: 50, tempBlockThreshold: 70 },
    });
    assert.equal(invalidPolicyRes.status, 400);

    const validPolicyRes = await superAdminFetch("/api/v1/admin/security/policies", {
      method: "PUT",
      body: {
        allowlistCidrs: ["192.0.2.0/24"],
        retentionDays: 14,
      },
    });
    assert.equal(validPolicyRes.status, 200);

    // f. Block conflicting with allowlist is rejected
    const allowlistConflictRes = await superAdminFetch("/api/v1/admin/security/blocks", {
      method: "POST",
      body: { target: "192.0.2.44", reason: "Try blocking allowlisted IP", durationMinutes: 60 },
    });
    assert.equal(allowlistConflictRes.status, 409);
    assert.equal((await allowlistConflictRes.json()).error.code, "ALLOWLIST_CONFLICT");

    // g. Valid CIDR manual block enforces across matching IP in range, then revoking restores 200 instantly
    const cidrBlockRes = await superAdminFetch("/api/v1/admin/security/blocks", {
      method: "POST",
      body: {
        target: "198.51.100.128/25",
        actionMode: "block",
        durationMinutes: 60,
        reason: "Manual CIDR enforcement test with evidence",
        confirmCidr: true,
      },
    });
    assert.equal(cidrBlockRes.status, 201);
    const cidrBlockJson = await cidrBlockRes.json();
    assert.equal(cidrBlockJson.data.block.waf_sync_status, "not_configured", "Must report honest not_configured when CF creds absent");
    const blockId = cidrBlockJson.data.block.id;

    const ipInCidrBlocked = await worker.fetch(
      new Request("https://store.zevx.test/api/v1/products", { headers: { "CF-Connecting-IP": "198.51.100.150" } }),
      env
    );
    assert.equal(ipInCidrBlocked.status, 403);

    const revokeRes = await superAdminFetch(`/api/v1/admin/security/blocks/${blockId}/revoke`, {
      method: "POST",
      body: { reason: "Verified clean after manual investigation" },
    });
    assert.equal(revokeRes.status, 200);
    assert.equal((await revokeRes.json()).data.block.status, "revoked");

    const ipAfterRevoke = await worker.fetch(
      new Request("https://store.zevx.test/api/v1/products", { headers: { "CF-Connecting-IP": "198.51.100.150" } }),
      env
    );
    assert.equal(ipAfterRevoke.status, 200, "Edge cache must invalidate immediately on revoke");

    // h. Event triage review & IPv6 profile inspection + Cache-Control: no-store
    const eventsRes = await superAdminFetch("/api/v1/admin/security/events?limit=5");
    assert.equal(eventsRes.status, 200);
    assert.equal(eventsRes.headers.get("Cache-Control"), "no-store");
    const eventsJson = await eventsRes.json();
    assert.ok(eventsJson.data.items.length > 0);
    const firstEventId = eventsJson.data.items[0].id;

    const reviewRes = await superAdminFetch(`/api/v1/admin/security/events/${firstEventId}/review`, {
      method: "POST",
      body: {
        reviewStatus: "confirmed_malicious",
        disposition: "escalated",
        notes: "Đã xác nhận dấu hiệu bất thường trong kiểm thử",
      },
    });
    assert.equal(reviewRes.status, 200);
    assert.equal((await reviewRes.json()).data.event.review_status, "confirmed_malicious");

    // IPv6 canonicalization & profile API
    assert.equal(canonicalizeIp("2001:0db8:0000:0000::1").canonical, "2001:db8::1");
    assert.equal(ipMatchesTarget("2001:db8::abcd", "2001:db8::/48"), true);
    assert.ok(parseTargetIpOrCidr("2001:db8::/48"));

    const ipv6ProfileRes = await superAdminFetch(
      `/api/v1/admin/security/ip-profile?ip=${encodeURIComponent("2001:0db8::1")}`
    );
    assert.equal(ipv6ProfileRes.status, 200);
    const ipv6Json = await ipv6ProfileRes.json();
    assert.equal(ipv6Json.data.ip, "2001:db8::1");
    assert.equal(ipv6Json.data.version, 6);

    // Audit logs recorded both block/revoke/policy/review actions
    const auditRes = await superAdminFetch("/api/v1/admin/security/audit-logs?limit=20");
    assert.equal(auditRes.status, 200);
    const auditActions = new Set((await auditRes.json()).data.items.map((i) => i.action));
    assert.ok(auditActions.has("security.ip_block.create"));
    assert.ok(auditActions.has("security.ip_block.revoke"));
    assert.ok(auditActions.has("security.policy.update"));
    assert.ok(auditActions.has("security.event.review"));
  });

  test("5. Cloudflare WAF Adapter: Metadata redaction, real POST+GET read-back sync, DELETE revoke, failure redaction & scheduled cron expiration", async () => {
    const cfEnv = createEnv(db, {
      CLOUDFLARE_ACCOUNT_ID: "cf_acc_1234567890abcdef",
      CLOUDFLARE_API_TOKEN: "cf_secret_token_do_not_leak_999",
      CLOUDFLARE_WAF_LIST_ID: "cf_list_abcdef1234567890",
      CLOUDFLARE_WAF_RULE_ID: "cf_rule_9876543210",
    });

    const statusMeta = CloudflareWafService.getStatus(cfEnv);
    assert.equal(statusMeta.configured, true);
    assert.equal(JSON.stringify(statusMeta).includes("cf_secret_token_do_not_leak_999"), false, "WAF status must never leak API token");

    const fetchCalls = [];
    const mockFetchSuccess = async (url, init) => {
      fetchCalls.push({ url: String(url), method: init.method, headers: init.headers, body: init.body });
      if (init.method === "POST") {
        return new Response(JSON.stringify({ success: true, result: { operation_id: "op_123" } }), { status: 200 });
      }
      if (init.method === "GET") {
        return new Response(
          JSON.stringify({
            success: true,
            result: [{ id: "cf_item_verified_01", ip: "203.0.113.210" }],
          }),
          { status: 200 }
        );
      }
      if (init.method === "DELETE") {
        return new Response(JSON.stringify({ success: true, result: { operation_id: "op_del_123" } }), { status: 200 });
      }
      return new Response("Not Found", { status: 404 });
    };

    const superUserObj = { id: superAdmin.userId, role: "super_admin", status: "active" };
    const created = await AdminSecurityService.createManualIpBlock(
      cfEnv,
      superUserObj,
      { target: "203.0.113.210", reason: "Verified WAF sync roundtrip", durationMinutes: 60 },
      null,
      null,
      { fetchImpl: mockFetchSuccess }
    );

    assert.equal(created.block.waf_sync_status, "synced");
    assert.equal(created.block.waf_list_item_id, "cf_item_verified_01");
    assert.equal(fetchCalls.some((c) => c.method === "POST"), true);
    assert.equal(fetchCalls.some((c) => c.method === "GET" && c.url.includes("search=203.0.113.210")), true);

    // Revoke removes item from Cloudflare IP List via DELETE
    const revoked = await AdminSecurityService.revokeIpBlock(
      cfEnv,
      superUserObj,
      created.block.id,
      { reason: "Completed WAF roundtrip test" },
      null,
      null,
      { fetchImpl: mockFetchSuccess }
    );
    assert.equal(revoked.block.status, "revoked");
    const deleteCall = fetchCalls.find((c) => c.method === "DELETE");
    assert.ok(deleteCall);
    assert.ok(deleteCall.body.includes("cf_item_verified_01"));

    // Failed Cloudflare sync redacts Bearer token & leaves Worker D1 block intact
    const mockFetchFailure = async () =>
      new Response(
        JSON.stringify({
          success: false,
          errors: [{ message: "Invalid header Bearer super_secret_bearer_abc123 upstream failure" }],
        }),
        { status: 500 }
      );

    const failedSyncBlock = await AdminSecurityService.createManualIpBlock(
      cfEnv,
      superUserObj,
      { target: "203.0.113.211", reason: "Test WAF outage preserves Worker D1 block", durationMinutes: 30 },
      null,
      null,
      { fetchImpl: mockFetchFailure }
    );
    assert.equal(failedSyncBlock.block.status, "active");
    assert.equal(failedSyncBlock.block.waf_sync_status, "failed");
    assert.equal(failedSyncBlock.block.waf_last_error.includes("super_secret_bearer_abc123"), false);
    assert.match(failedSyncBlock.block.waf_last_error, /Bearer \[REDACTED\]/);

    // Scheduled cron expires overdue temp blocks cleanly
    const pastIso = new Date(Date.now() - 120_000).toISOString();
    await db
      .prepare("UPDATE security_ip_blocks SET expires_at = ? WHERE id = ?;")
      .bind(pastIso, failedSyncBlock.block.id)
      .run();

    invalidateEdgeSecurityCache(db);
    const cronWait = createWaitUntilCollector();
    await worker.scheduled({ cron: "*/5 * * * *" }, createEnv(db), cronWait.ctx);
    await cronWait.flush();
    const expiredRow = await db
      .prepare("SELECT status, waf_sync_status FROM security_ip_blocks WHERE id = ?;")
      .bind(failedSyncBlock.block.id)
      .first();
    assert.equal(expiredRow.status, "expired");
    assert.equal(expiredRow.waf_sync_status, "expired");
  });

  test("6. Fail-open Safety when Migration 0024 tables are missing & Static Strict CSP / XSS Hygiene of Security Center UI", async () => {
    // Worker without 0024 schema still serves storefront cleanly (fail-open)
    const pre0024Db = createSqliteD1({ skipMigrations: ["0024_security_center.sql"] });
    const pre0024Env = createEnv(pre0024Db);
    const okRes = await worker.fetch(
      new Request("https://store.zevx.test/", { headers: { "CF-Connecting-IP": "198.51.100.70" } }),
      pre0024Env
    );
    assert.equal(okRes.status, 200);

    // Frontend files obey Strict CSP, XSS escaping, banned-icon rules & modal conventions
    const html = fs.readFileSync(path.join(rootDir, "public", "admin", "security", "index.html"), "utf8");
    const css = fs.readFileSync(path.join(rootDir, "public", "admin", "assets", "css", "security-center.css"), "utf8");
    const js = fs.readFileSync(path.join(rootDir, "public", "admin", "assets", "js", "security-center.js"), "utf8");

    assert.doesNotMatch(html, /<style\b/i, "Inline <style> prohibited in security/index.html");
    assert.doesNotMatch(html, /\sstyle\s*=/i, "Inline style= attribute prohibited");
    assert.doesNotMatch(html, /\son[a-z]+\s*=/i, "Inline event handlers prohibited");
    assert.doesNotMatch(html, /<script\b(?![^>]*\bsrc=)/i, "Inline <script> prohibited");
    assert.doesNotMatch(html, /\b(fa-|lucide)\b/i, "Banned third-party icon fonts prohibited");

    assert.match(html, /class="modal-backdrop"/, "Modals must follow admin.css .modal-backdrop convention");
    assert.match(html, /id="sec-forbidden-state"/, "Missing super_admin access denied state element");

    assert.doesNotMatch(js, /\.style\.[a-zA-Z]/, "JS must not mutate element.style.* directly (Strict CSP)");
    assert.doesNotMatch(js, /\beval\s*\(|\bnew\s+Function\b/, "eval/Function prohibited");
    assert.match(js, /escapeHtml/, "Security Center JS must escape untrusted event/IP fields via escapeHtml");
    assert.match(css, /prefers-reduced-motion/, "Security Center CSS must respect prefers-reduced-motion");
  });
});
