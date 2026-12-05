/**
 * PHASE 04 — REAL CLOUDFLARE WAF ENFORCEMENT VERIFICATION TEST SUITE
 *
 * Bao phủ đầy đủ ma trận kiểm thử Phase 04 (16+ kịch bản với mocked Cloudflare API):
 *  1. Trạng thái `not_configured` & Redaction bí mật trong `getStatus()` / summary.
 *  2. `verifyEnforcement()` (GET-only) xác minh thật IP List + Zone Custom WAF Entrypoint + Ruleset + Rule -> `edge_enforced`.
 *  3. List không tồn tại (`LIST_MISSING`) & sai loại list (`INVALID_LIST_KIND`).
 *  4. Read-after-write verification: từ chối `POST` HTTP 200 (có hoặc không có `operation_id`) nếu readback GET không thấy item (`POST_WRITE_READBACK_FAILED`), và giữ trạng thái `syncing` khi `bulk_operations` vẫn pending/running.
 *  5. Phân tách rõ `list_item_exists`, `rule_unverified` (khi thiếu Zone/Rule) và nâng cấp đồng loạt sang `edge_enforced` sau khi `verifyEnforcement()` thành công.
 *  6. Idempotency sync & chuẩn hóa IPv4-mapped IPv6 (`::ffff:...`) / `/32` CIDR.
 *  7. Rule không tồn tại (`RULE_MISSING`) & Rule đang tắt (`RULE_DISABLED`).
 *  8. Sai List trong expression (`WRONG_LIST_ID`), expression bị phủ định (`EXPRESSION_NEGATED`) & expression sai (`INVALID_EXPRESSION`).
 *  9. Sai Zone ID (`WRONG_ZONE_ID`), Ruleset không phải active entrypoint (`RULESET_NOT_ACTIVE_ENTRYPOINT`), sai phase (`WRONG_PHASE`) & action không chặn (`INVALID_ACTION`).
 * 10. Rule bị rule `skip` đứng trước vô hiệu hóa (`RULE_OVERRIDDEN`) vs exception thu hẹp đường dẫn webhook hợp lệ.
 * 11. Cloudflare `401 CF_AUTH_INVALID` & `403 CF_PERMISSION_DENIED` (không retry thừa).
 * 12. Cloudflare `429 CF_RATE_LIMITED` với `Retry-After` (hồi phục thành công & cạn retry).
 * 13. Cloudflare `5xx CF_UPSTREAM_ERROR` (hồi phục thành công sau backoff & giữ block D1 nếu cạn retry).
 * 14. Timeout (`CF_TIMEOUT`, HTTP 504) khi request Cloudflare bị treo.
 * 15. Delete & Post-Delete Verification (`revoked` khi biến mất vs `DELETE_VERIFICATION_FAILED` nếu vẫn còn trong List).
 * 16. Reconciliation (`reconcileAll`), Cron `expired`, Secret Redaction trong logs/DB/Admin API, và tương thích khi thiếu Migration 0026.
 */

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import worker from "../src/worker.js";
import {
  CloudflareWafService,
  WAF_ENFORCEMENT_STATES,
  evaluateWafRuleMatch,
} from "../src/services/security/cloudflare-waf.service.js";
import { AdminSecurityService } from "../src/services/admin/security.service.js";
import { SecurityRepository } from "../src/db/security.repository.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");

const TEST_ACCOUNT_ID = "cf_acct_99887766554433221100";
const TEST_API_TOKEN = "cf_api_super_secret_token_do_not_expose_777";
const TEST_LIST_ID = "list_zevx_blocked_11223344";
const TEST_LIST_NAME = "zevx_blocked_ips";
const TEST_ZONE_ID = "zone_zevx_store_55667788";
const TEST_RULESET_ID = "rs_http_custom_99001122";
const TEST_RULE_ID = "rule_block_ip_list_33445566";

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

function createEnv(db, overrides = {}) {
  return {
    APP_ENV: "production",
    DB: db,
    SECURITY_DB: db,
    ASSETS: {
      async fetch() {
        return new Response("OK", { status: 200 });
      },
    },
    CLOUDFLARE_ACCOUNT_ID: TEST_ACCOUNT_ID,
    CLOUDFLARE_API_TOKEN: TEST_API_TOKEN,
    CLOUDFLARE_WAF_LIST_ID: TEST_LIST_ID,
    CLOUDFLARE_ZONE_ID: TEST_ZONE_ID,
    CLOUDFLARE_WAF_RULESET_ID: TEST_RULESET_ID,
    CLOUDFLARE_WAF_RULE_ID: TEST_RULE_ID,
    ...overrides,
  };
}

async function seedSuperAdmin(db, env, ip = "198.51.100.250") {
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
        email: `secadmin_${Date.now()}_${Math.random().toString(16).slice(2)}@zevx.test`,
        username: `secadmin_${Math.random().toString(16).slice(2, 8)}`,
        full_name: "Security Admin",
        password: "StrongPassword!123",
      }),
    }),
    env,
    ctx
  );
  await flush();
  assert.equal(res.status, 201);
  const json = await res.json();
  const userId = json.data.user.id;
  await db.prepare("UPDATE users SET role = 'super_admin' WHERE id = ?;").bind(userId).run();

  const rawSetCookie = res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get("Set-Cookie")];
  const sessionCookie =
    (Array.isArray(rawSetCookie) ? rawSetCookie : [rawSetCookie])
      .find((c) => typeof c === "string" && c.startsWith("zevx_session="))
      ?.split(";")[0] || "";

  return {
    user: { id: userId, role: "super_admin", status: "active" },
    sessionCookie,
  };
}

function createStatefulCfMock({
  listExists = true,
  listKind = "ip",
  listName = TEST_LIST_NAME,
  entrypointZoneId = TEST_ZONE_ID,
  entrypointId = TEST_RULESET_ID,
  entrypointPhase = "http_request_firewall_custom",
  explicitRuleset = null,
  rules = null,
  initialItems = [],
  dropPostWrite = false,
  ignoreDelete = false,
  bulkStatusSequence = ["completed"],
} = {}) {
  const items = new Map();
  let idSeq = 1;
  for (const it of initialItems) {
    items.set(it.id || `item_${idSeq++}`, { id: it.id || `item_${idSeq}`, ip: it.ip, comment: it.comment || "" });
  }
  const bulkOps = new Map();
  let opSeq = 1;
  const calls = [];

  const activeRules =
    rules !== null
      ? rules
      : [
          {
            id: TEST_RULE_ID,
            enabled: true,
            action: "block",
            expression: `(ip.src in $${listName})`,
            description: "ZevX Security Blocked IPs",
          },
        ];

  const fetchImpl = async (url, init = {}) => {
    const u = new URL(String(url));
    const method = (init.method || "GET").toUpperCase();
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ method, pathname: u.pathname, search: u.search, body });

    // Check auth header
    const authHeader = init.headers?.Authorization || "";
    if (!authHeader.includes(TEST_API_TOKEN)) {
      return new Response(
        JSON.stringify({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }),
        { status: 401 }
      );
    }

    // 1. Account List Items (GET search / POST upsert / DELETE)
    if (u.pathname === `/client/v4/accounts/${TEST_ACCOUNT_ID}/rules/lists/${TEST_LIST_ID}/items`) {
      if (!listExists) {
        return new Response(JSON.stringify({ success: false, errors: [{ message: "List not found" }] }), {
          status: 404,
        });
      }
      if (method === "POST") {
        const opId = `op_${opSeq++}`;
        bulkOps.set(opId, { index: 0 });
        if (!dropPostWrite && Array.isArray(body)) {
          const stripHostPrefix = (ip) => String(ip || "").replace(/\/(?:32|128)$/, "");
          for (const entry of body) {
            const existing = [...items.values()].find(
              (x) => stripHostPrefix(x.ip) === stripHostPrefix(entry.ip)
            );
            if (existing) {
              existing.comment = entry.comment || existing.comment;
            } else {
              const newId = `cf_item_${idSeq++}`;
              items.set(newId, { id: newId, ip: entry.ip, comment: entry.comment || "" });
            }
          }
        }
        return new Response(JSON.stringify({ success: true, result: { operation_id: opId } }), { status: 200 });
      }
      if (method === "GET") {
        const search = u.searchParams.get("search") || "";
        const found = [...items.values()].filter((x) => !search || x.ip.includes(search));
        return new Response(JSON.stringify({ success: true, result: found }), { status: 200 });
      }
      if (method === "DELETE") {
        const opId = `op_del_${opSeq++}`;
        bulkOps.set(opId, { index: 0 });
        if (!ignoreDelete && Array.isArray(body?.items)) {
          for (const entry of body.items) {
            if (entry?.id) items.delete(entry.id);
          }
        }
        return new Response(JSON.stringify({ success: true, result: { operation_id: opId } }), { status: 200 });
      }
    }

    // 2. Bulk operation polling
    if (u.pathname.startsWith(`/client/v4/accounts/${TEST_ACCOUNT_ID}/rules/lists/bulk_operations/`)) {
      const opId = u.pathname.split("/").pop();
      const tracker = bulkOps.get(opId) || { index: 0 };
      const status = bulkStatusSequence[Math.min(tracker.index, bulkStatusSequence.length - 1)];
      tracker.index++;
      return new Response(
        JSON.stringify({
          success: true,
          result: { id: opId, status, error: status === "failed" ? "Simulated bulk op failure" : "" },
        }),
        { status: 200 }
      );
    }

    // 3. List metadata
    if (u.pathname === `/client/v4/accounts/${TEST_ACCOUNT_ID}/rules/lists/${TEST_LIST_ID}`) {
      if (!listExists) {
        return new Response(JSON.stringify({ success: false, errors: [{ message: "could not find list" }] }), {
          status: 404,
        });
      }
      return new Response(
        JSON.stringify({
          success: true,
          result: { id: TEST_LIST_ID, name: listName, kind: listKind, num_items: items.size },
        }),
        { status: 200 }
      );
    }

    // 4. Zone custom firewall entrypoint
    if (u.pathname === `/client/v4/zones/${TEST_ZONE_ID}/rulesets/phases/http_request_firewall_custom/entrypoint`) {
      return new Response(
        JSON.stringify({
          success: true,
          result: {
            id: entrypointId,
            zone_id: entrypointZoneId,
            phase: entrypointPhase,
            kind: "zone",
            rules: activeRules,
          },
        }),
        { status: 200 }
      );
    }

    // 5. Explicit ruleset lookup
    if (u.pathname.startsWith(`/client/v4/zones/${TEST_ZONE_ID}/rulesets/`)) {
      if (explicitRuleset === "404") {
        return new Response(JSON.stringify({ success: false, errors: [{ message: "Ruleset not found" }] }), {
          status: 404,
        });
      }
      return new Response(
        JSON.stringify({
          success: true,
          result: explicitRuleset || {
            id: TEST_RULESET_ID,
            zone_id: TEST_ZONE_ID,
            phase: "http_request_firewall_custom",
            rules: activeRules,
          },
        }),
        { status: 200 }
      );
    }

    return new Response(JSON.stringify({ success: false, errors: [{ message: "Not found" }] }), { status: 404 });
  };

  return { fetchImpl, calls, items };
}

const fastOpts = { sleepImpl: async () => {}, timeoutMs: 200, retryBaseDelayMs: 1, bulkPollDelayMs: 1 };

describe("Phase 04 — Real Cloudflare WAF Enforcement Verification", () => {
  test("1. Unconfigured status, 8-state exports & secret/account redaction in getStatus()", () => {
    const emptyStatus = CloudflareWafService.getStatus({});
    assert.equal(emptyStatus.configured, false);
    assert.equal(emptyStatus.listConfigured, false);
    assert.equal(emptyStatus.ruleVerificationConfigured, false);
    assert.equal(emptyStatus.wafProtected, false);
    assert.equal(Object.keys(WAF_ENFORCEMENT_STATES).length, 8);

    const env = createEnv(null);
    const fullStatus = CloudflareWafService.getStatus(env);
    assert.equal(fullStatus.configured, true);
    assert.equal(fullStatus.listConfigured, true);
    assert.equal(fullStatus.ruleVerificationConfigured, true);
    assert.equal(fullStatus.wafProtected, false, "getStatus alone must NEVER claim wafProtected=true without live verification");
    const serialized = JSON.stringify(fullStatus);
    assert.equal(serialized.includes(TEST_API_TOKEN), false, "API Token must never appear in getStatus()");
    assert.equal(serialized.includes(TEST_ACCOUNT_ID), false, "Raw Account ID must never appear in getStatus()");
    assert.equal(serialized.includes(TEST_ZONE_ID), false, "Raw Zone ID must not appear unmasked in getStatus()");
    assert.ok(fullStatus.cfAccountMasked && fullStatus.cfAccountMasked.includes("..."));
    assert.ok(fullStatus.wafListMasked && fullStatus.wafListMasked.includes("..."));
  });

  test("2. verifyEnforcement() (GET-only) verifies List + Zone Entrypoint + Ruleset + Rule -> edge_enforced", async () => {
    const db = createSqliteD1();
    const env = createEnv(db);
    const mock = createStatefulCfMock();

    const result = await CloudflareWafService.verifyEnforcement(db, env, {
      ...fastOpts,
      fetchImpl: mock.fetchImpl,
    });

    assert.equal(result.ok, true);
    assert.equal(result.wafProtected, true);
    assert.equal(result.enforcementState, WAF_ENFORCEMENT_STATES.EDGE_ENFORCED);
    assert.equal(result.listExists, true);
    assert.equal(result.listName, TEST_LIST_NAME);
    assert.equal(result.ruleExists, true);
    assert.equal(result.ruleEnabled, true);
    assert.equal(result.ruleAction, "block");
    assert.equal(result.rulePhase, "http_request_firewall_custom");
    assert.equal(result.expressionValid, true);
    assert.equal(result.failureCode, null);

    // Đảm bảo CHỈ dùng GET — tuyệt đối không sửa đổi rule thật trên Cloudflare
    assert.equal(mock.calls.every((c) => c.method === "GET"), true);
    assert.ok(mock.calls.some((c) => c.pathname.endsWith(`/rules/lists/${TEST_LIST_ID}`)));
    assert.ok(mock.calls.some((c) => c.pathname.endsWith("/phases/http_request_firewall_custom/entrypoint")));
    assert.ok(mock.calls.some((c) => c.pathname.endsWith(`/rulesets/${TEST_RULESET_ID}`)));

    // Kiểm tra snapshot đã lưu vào DB không chứa secret hay raw account ID
    const snap = await SecurityRepository.getLatestWafVerificationSnapshot(db);
    assert.ok(snap);
    assert.equal(snap.enforcement_state, "edge_enforced");
    assert.equal(snap.waf_protected, true);
    assert.equal(JSON.stringify(snap).includes(TEST_ACCOUNT_ID), false);
    assert.equal(JSON.stringify(snap).includes(TEST_API_TOKEN), false);
  });

  test("3. List missing (LIST_MISSING) & invalid list kind (INVALID_LIST_KIND)", async () => {
    const db = createSqliteD1();
    const env = createEnv(db);

    const missingMock = createStatefulCfMock({ listExists: false });
    const missingRes = await CloudflareWafService.verifyEnforcement(db, env, {
      ...fastOpts,
      fetchImpl: missingMock.fetchImpl,
    });
    assert.equal(missingRes.wafProtected, false);
    assert.equal(missingRes.listExists, false);
    assert.equal(missingRes.enforcementState, WAF_ENFORCEMENT_STATES.FAILED);
    assert.equal(missingRes.failureCode, "LIST_MISSING");

    const redirectListMock = createStatefulCfMock({ listKind: "redirect" });
    const invalidKindRes = await CloudflareWafService.verifyEnforcement(db, env, {
      ...fastOpts,
      fetchImpl: redirectListMock.fetchImpl,
    });
    assert.equal(invalidKindRes.wafProtected, false);
    assert.equal(invalidKindRes.listExists, true);
    assert.equal(invalidKindRes.enforcementState, WAF_ENFORCEMENT_STATES.FAILED);
    assert.equal(invalidKindRes.failureCode, "INVALID_LIST_KIND");
  });

  test("4. Post-write readback: rejects HTTP 200 when item is missing after POST & keeps 'syncing' while bulk op runs", async () => {
    const db = createSqliteD1();
    const env = createEnv(db);
    const { user } = await seedSuperAdmin(db, env);

    // Case A: POST returns 200 + operation_id -> bulk op completes, NHƯNG GET readback không có IP -> FAIL
    const dropMock = createStatefulCfMock({ dropPostWrite: true });
    const dropped = await AdminSecurityService.createManualIpBlock(
      env,
      user,
      { target: "203.0.113.71", reason: "Test silent post-write drop", durationMinutes: 30 },
      null,
      null,
      { fetchImpl: dropMock.fetchImpl, ...fastOpts }
    );
    assert.equal(dropped.wafSync.ok, false);
    assert.equal(dropped.wafSync.wafProtected, false);
    assert.equal(dropped.wafSync.failureCode, "POST_WRITE_READBACK_FAILED");
    assert.equal(dropped.block.waf_sync_status, "failed");
    assert.equal(dropped.block.waf_enforcement_state, "failed");

    // Case B: POST returns 200 KHÔNG CÓ operation_id nhưng readback rỗng -> FAIL
    const noOpEmptyFetch = async (url, init) => {
      if ((init?.method || "GET") === "POST") {
        return new Response(JSON.stringify({ success: true, result: { operation_id: null } }), { status: 200 });
      }
      return new Response(JSON.stringify({ success: true, result: [] }), { status: 200 });
    };
    const noOpRes = await AdminSecurityService.createManualIpBlock(
      env,
      user,
      { target: "203.0.113.72", reason: "Test 200 without operation_id or item", durationMinutes: 30 },
      null,
      null,
      { fetchImpl: noOpEmptyFetch, ...fastOpts }
    );
    assert.equal(noOpRes.wafSync.ok, false);
    assert.equal(noOpRes.wafSync.failureCode, "POST_WRITE_READBACK_FAILED");

    // Case C: Bulk operation vẫn running -> giữ trạng thái syncing
    const pendingMock = createStatefulCfMock({
      dropPostWrite: true,
      bulkStatusSequence: ["pending", "running", "running"],
    });
    const pendingRes = await AdminSecurityService.createManualIpBlock(
      env,
      user,
      { target: "203.0.113.73", reason: "Test async bulk still running", durationMinutes: 30 },
      null,
      null,
      { fetchImpl: pendingMock.fetchImpl, ...fastOpts, bulkPollAttempts: 2 }
    );
    assert.equal(pendingRes.wafSync.pending, true);
    assert.equal(pendingRes.wafSync.wafProtected, false);
    assert.equal(pendingRes.block.waf_sync_status, "syncing");
    assert.equal(pendingRes.block.waf_enforcement_state, "syncing");
  });

  test("5. Phân biệt list_item_exists vs rule_unverified vs nâng cấp edge_enforced", async () => {
    const db = createSqliteD1();
    const listOnlyEnv = createEnv(db, { CLOUDFLARE_ZONE_ID: "", CLOUDFLARE_WAF_RULESET_ID: "", CLOUDFLARE_WAF_RULE_ID: "" });
    const fullEnv = createEnv(db);
    const { user } = await seedSuperAdmin(db, fullEnv);
    const mock = createStatefulCfMock();

    // Sync chỉ kiểm tra list item (skip rule verification) -> list_item_exists
    const inserted1 = await SecurityRepository.insertIpBlock(db, {
      target: "203.0.113.80",
      scopeType: "ip",
      actionMode: "block",
      sourceType: "manual",
      reason: "Test list_item_exists state",
      createdBy: user.id,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    });
    const listItemOnlyRes = await CloudflareWafService.syncBlock(db, fullEnv, inserted1, {
      ...fastOpts,
      fetchImpl: mock.fetchImpl,
      verifyRule: false,
      triggeredBy: user.id,
    });
    assert.equal(listItemOnlyRes.enforcementState, WAF_ENFORCEMENT_STATES.LIST_ITEM_EXISTS);
    assert.equal(listItemOnlyRes.wafProtected, false);
    const row1 = await SecurityRepository.getIpBlockById(db, inserted1.id);
    assert.equal(row1.waf_enforcement_state, "list_item_exists");
    assert.equal(row1.waf_list_verified, true);
    assert.equal(row1.waf_protected, false);

    // Sync thiếu Zone ID -> rule_unverified (KHÔNG được báo edge_enforced dù item nằm trong List)
    const created2 = await AdminSecurityService.createManualIpBlock(
      listOnlyEnv,
      user,
      { target: "203.0.113.81", reason: "Missing zoneId leaves rule_unverified", durationMinutes: 30 },
      null,
      null,
      { fetchImpl: mock.fetchImpl, ...fastOpts }
    );
    assert.equal(created2.block.waf_sync_status, "synced");
    assert.equal(created2.block.waf_enforcement_state, "rule_unverified");
    assert.equal(created2.block.waf_protected, false);
    assert.equal(created2.wafSync.failureCode, "RULE_CONFIG_INCOMPLETE");

    // Khi Admin cấu hình đầy đủ Zone/Rule và chạy verifyEnforcement() -> đồng bộ nâng cấp cả 2 block lên edge_enforced
    const verified = await CloudflareWafService.verifyEnforcement(db, fullEnv, {
      ...fastOpts,
      fetchImpl: mock.fetchImpl,
    });
    assert.equal(verified.wafProtected, true);
    const upgraded1 = await SecurityRepository.getIpBlockById(db, inserted1.id);
    const upgraded2 = await SecurityRepository.getIpBlockById(db, created2.block.id);
    assert.equal(upgraded1.waf_enforcement_state, "edge_enforced");
    assert.equal(upgraded1.waf_protected, true);
    assert.equal(upgraded2.waf_enforcement_state, "edge_enforced");
    assert.equal(upgraded2.waf_protected, true);
  });

  test("6. Idempotent sync & chuẩn hóa IPv4-mapped IPv6 (::ffff:...) + /32 CIDR readback", async () => {
    const db = createSqliteD1();
    const env = createEnv(db);
    const { user } = await seedSuperAdmin(db, env);
    const mock = createStatefulCfMock();

    const first = await AdminSecurityService.createManualIpBlock(
      env,
      user,
      { target: "::ffff:198.51.100.40", reason: "Canonicalized IPv4-mapped IPv6 block", durationMinutes: 30 },
      null,
      null,
      { fetchImpl: mock.fetchImpl, ...fastOpts }
    );
    assert.equal(first.block.target, "198.51.100.40");
    assert.equal(first.block.waf_enforcement_state, "edge_enforced");

    // Gọi sync lần 2 trên cùng block -> idempotent, vẫn chỉ có 1 item trong Cloudflare list
    const second = await AdminSecurityService.syncSingleBlockWaf(env, user, first.block.id, {
      ...fastOpts,
      fetchImpl: mock.fetchImpl,
    });
    assert.equal(second.wafSync.ok, true);
    assert.equal(second.block.waf_enforcement_state, "edge_enforced");
    assert.equal(mock.items.size, 1);

    // Cloudflare có thể trả về dạng /32 -> verifyItemPresent vẫn khớp
    const cidrNormalizedMock = createStatefulCfMock({
      initialItems: [{ id: "cf_cidr_host_item", ip: "198.51.100.45/32" }],
    });
    const inserted = await SecurityRepository.insertIpBlock(db, {
      target: "198.51.100.45",
      scopeType: "ip",
      actionMode: "block",
      sourceType: "manual",
      reason: "Match /32 host item returned by CF",
      createdBy: user.id,
      expiresAt: null,
    });
    const synced = await CloudflareWafService.syncBlock(db, env, inserted, {
      ...fastOpts,
      fetchImpl: cidrNormalizedMock.fetchImpl,
      triggeredBy: user.id,
    });
    assert.equal(synced.ok, true);
    assert.equal(synced.wafListItemId, "cf_cidr_host_item");
  });

  test("7. Rule missing (RULE_MISSING) & Rule disabled (RULE_DISABLED)", async () => {
    const db = createSqliteD1();
    const env = createEnv(db);

    const noRuleMock = createStatefulCfMock({ rules: [] });
    const missing = await CloudflareWafService.verifyEnforcement(db, env, {
      ...fastOpts,
      fetchImpl: noRuleMock.fetchImpl,
    });
    assert.equal(missing.wafProtected, false);
    assert.equal(missing.ruleExists, false);
    assert.equal(missing.enforcementState, WAF_ENFORCEMENT_STATES.RULE_UNVERIFIED);
    assert.equal(missing.failureCode, "RULE_MISSING");

    const disabledMock = createStatefulCfMock({
      rules: [
        {
          id: TEST_RULE_ID,
          enabled: false,
          action: "block",
          expression: `(ip.src in $${TEST_LIST_NAME})`,
        },
      ],
    });
    const disabled = await CloudflareWafService.verifyEnforcement(db, env, {
      ...fastOpts,
      fetchImpl: disabledMock.fetchImpl,
    });
    assert.equal(disabled.wafProtected, false);
    assert.equal(disabled.ruleExists, true);
    assert.equal(disabled.ruleEnabled, false);
    assert.equal(disabled.enforcementState, WAF_ENFORCEMENT_STATES.RULE_UNVERIFIED);
    assert.equal(disabled.failureCode, "RULE_DISABLED");
  });

  test("8. Wrong List ID (WRONG_LIST_ID), negated expression (EXPRESSION_NEGATED) & invalid expression", async () => {
    const db = createSqliteD1();
    const env = createEnv(db);

    const wrongListMock = createStatefulCfMock({
      rules: [{ id: TEST_RULE_ID, enabled: true, action: "block", expression: "(ip.src in $another_other_list)" }],
    });
    const wrongList = await CloudflareWafService.verifyEnforcement(db, env, {
      ...fastOpts,
      fetchImpl: wrongListMock.fetchImpl,
    });
    assert.equal(wrongList.wafProtected, false);
    assert.equal(wrongList.failureCode, "WRONG_LIST_ID");

    const negatedMock = createStatefulCfMock({
      rules: [{ id: TEST_RULE_ID, enabled: true, action: "block", expression: `not (ip.src in $${TEST_LIST_NAME})` }],
    });
    const negated = await CloudflareWafService.verifyEnforcement(db, env, {
      ...fastOpts,
      fetchImpl: negatedMock.fetchImpl,
    });
    assert.equal(negated.wafProtected, false);
    assert.equal(negated.failureCode, "EXPRESSION_NEGATED");

    const unrelatedMock = createStatefulCfMock({
      rules: [{ id: TEST_RULE_ID, enabled: true, action: "block", expression: 'http.request.uri.path eq "/admin"' }],
    });
    const unrelated = await CloudflareWafService.verifyEnforcement(db, env, {
      ...fastOpts,
      fetchImpl: unrelatedMock.fetchImpl,
    });
    assert.equal(unrelated.wafProtected, false);
    assert.equal(unrelated.failureCode, "INVALID_EXPRESSION");
  });

  test("9. Wrong Zone ID, Ruleset mismatch, Wrong Phase & Invalid Action (log/skip)", async () => {
    const db = createSqliteD1();
    const env = createEnv(db);

    const wrongZoneMock = createStatefulCfMock({ entrypointZoneId: "zone_different_999" });
    const wz = await CloudflareWafService.verifyEnforcement(db, env, { ...fastOpts, fetchImpl: wrongZoneMock.fetchImpl });
    assert.equal(wz.wafProtected, false);
    assert.equal(wz.failureCode, "WRONG_ZONE_ID");

    const wrongEntrypointMock = createStatefulCfMock({ entrypointId: "rs_different_active_id" });
    const wr = await CloudflareWafService.verifyEnforcement(db, env, { ...fastOpts, fetchImpl: wrongEntrypointMock.fetchImpl });
    assert.equal(wr.wafProtected, false);
    assert.equal(wr.failureCode, "RULESET_NOT_ACTIVE_ENTRYPOINT");

    const wrongPhaseMock = createStatefulCfMock({ entrypointPhase: "http_request_firewall_managed" });
    const wp = await CloudflareWafService.verifyEnforcement(db, env, { ...fastOpts, fetchImpl: wrongPhaseMock.fetchImpl });
    assert.equal(wp.wafProtected, false);
    assert.equal(wp.failureCode, "WRONG_PHASE");

    const logActionMock = createStatefulCfMock({
      rules: [{ id: TEST_RULE_ID, enabled: true, action: "log", expression: `ip.src in $${TEST_LIST_NAME}` }],
    });
    const wa = await CloudflareWafService.verifyEnforcement(db, env, { ...fastOpts, fetchImpl: logActionMock.fetchImpl });
    assert.equal(wa.wafProtected, false);
    assert.equal(wa.failureCode, "INVALID_ACTION");
  });

  test("10. Rule bị rule skip đứng trước vô hiệu hóa (RULE_OVERRIDDEN) vs exception hẹp cho webhook", () => {
    const overridden = evaluateWafRuleMatch({
      expectedListId: TEST_LIST_ID,
      listMeta: { id: TEST_LIST_ID, name: TEST_LIST_NAME, kind: "ip" },
      expectedZoneId: TEST_ZONE_ID,
      expectedRulesetId: TEST_RULESET_ID,
      expectedRuleId: TEST_RULE_ID,
      entrypoint: {
        id: TEST_RULESET_ID,
        zone_id: TEST_ZONE_ID,
        phase: "http_request_firewall_custom",
        rules: [
          {
            id: "skip_all_custom_rules",
            enabled: true,
            action: "skip",
            expression: "true",
            action_parameters: { ruleset: "current" },
          },
          {
            id: TEST_RULE_ID,
            enabled: true,
            action: "block",
            expression: `ip.src in $${TEST_LIST_NAME}`,
          },
        ],
      },
    });
    assert.equal(overridden.valid, false);
    assert.equal(overridden.failureCode, "RULE_OVERRIDDEN");

    // Ngoại lệ hẹp chỉ cho đường dẫn webhook vẫn hợp lệ
    const narrowedWebhookWhitelist = evaluateWafRuleMatch({
      expectedListId: TEST_LIST_ID,
      listMeta: { id: TEST_LIST_ID, name: TEST_LIST_NAME, kind: "ip" },
      expectedZoneId: TEST_ZONE_ID,
      expectedRulesetId: TEST_RULESET_ID,
      expectedRuleId: TEST_RULE_ID,
      entrypoint: {
        id: TEST_RULESET_ID,
        zone_id: TEST_ZONE_ID,
        phase: "http_request_firewall_custom",
        rules: [
          {
            id: "allow_webhook_paths",
            enabled: true,
            action: "skip",
            expression: 'starts_with(http.request.uri.path, "/api/webhooks/")',
            action_parameters: { ruleset: "current" },
          },
          {
            id: TEST_RULE_ID,
            enabled: true,
            action: "block",
            expression: `ip.src in $${TEST_LIST_NAME}`,
          },
        ],
      },
    });
    assert.equal(narrowedWebhookWhitelist.valid, true);
  });

  test("11. Cloudflare 401 CF_AUTH_INVALID & 403 CF_PERMISSION_DENIED không retry thừa và không lộ token", async () => {
    const db = createSqliteD1();
    const env = createEnv(db);

    let count401 = 0;
    const fetch401 = async () => {
      count401++;
      return new Response(
        JSON.stringify({
          success: false,
          errors: [{ message: `Unauthorized Authorization: Bearer ${TEST_API_TOKEN}` }],
        }),
        { status: 401 }
      );
    };
    const res401 = await CloudflareWafService.verifyEnforcement(db, env, { ...fastOpts, fetchImpl: fetch401 });
    assert.equal(res401.wafProtected, false);
    assert.equal(res401.failureCode, "CF_AUTH_INVALID");
    assert.equal(count401, 1, "HTTP 401 must NOT retry");
    assert.equal(JSON.stringify(res401).includes(TEST_API_TOKEN), false);

    let count403 = 0;
    const fetch403 = async (url) => {
      count403++;
      if (String(url).includes("/rules/lists/")) {
        return new Response(
          JSON.stringify({ success: true, result: { id: TEST_LIST_ID, name: TEST_LIST_NAME, kind: "ip" } }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({ success: false, errors: [{ message: "Requires Zone WAF: Read permission" }] }),
        { status: 403 }
      );
    };
    const res403 = await CloudflareWafService.verifyEnforcement(db, env, { ...fastOpts, fetchImpl: fetch403 });
    assert.equal(res403.wafProtected, false);
    assert.equal(res403.listExists, true);
    assert.equal(res403.failureCode, "CF_PERMISSION_DENIED");
    assert.equal(count403, 2, "GET list (1) + GET zone entrypoint 403 (1, no retries)");
  });

  test("12. Cloudflare 429 rate limit tôn trọng Retry-After (hồi phục và cạn retry)", async () => {
    const db = createSqliteD1();
    const env = createEnv(db);
    const sleeperDelays = [];
    const mock = createStatefulCfMock();

    let rateCalls = 0;
    const fetch429ThenOk = async (url, init) => {
      rateCalls++;
      if (rateCalls === 1) {
        return new Response(JSON.stringify({ success: false, errors: [{ message: "Too Many Requests" }] }), {
          status: 429,
          headers: { "Retry-After": "1" },
        });
      }
      return await mock.fetchImpl(url, init);
    };

    const recovered = await CloudflareWafService.verifyEnforcement(db, env, {
      ...fastOpts,
      maxRetryDelayMs: 5000,
      sleepImpl: async (ms) => sleeperDelays.push(ms),
      fetchImpl: fetch429ThenOk,
    });
    assert.equal(recovered.wafProtected, true);
    assert.equal(sleeperDelays[0], 1000, "Must honor Retry-After: 1 -> 1000ms backoff");

    const always429 = async () =>
      new Response(JSON.stringify({ success: false, errors: [{ message: "Rate limited" }] }), {
        status: 429,
        headers: { "Retry-After": "0" },
      });
    const exhausted = await CloudflareWafService.verifyEnforcement(db, env, {
      ...fastOpts,
      maxRetries: 2,
      fetchImpl: always429,
    });
    assert.equal(exhausted.wafProtected, false);
    assert.equal(exhausted.failureCode, "CF_RATE_LIMITED");
  });

  test("13. Cloudflare 5xx retry thành công khi hồi phục & bảo toàn Worker D1 block nếu lỗi kéo dài", async () => {
    const db = createSqliteD1();
    const env = createEnv(db);
    const { user } = await seedSuperAdmin(db, env);
    const mock = createStatefulCfMock();

    let attempts502 = 0;
    const fetch502Recover = async (url, init) => {
      if ((init?.method || "GET") === "POST" && attempts502 === 0) {
        attempts502++;
        return new Response(JSON.stringify({ success: false, errors: [{ message: "Bad Gateway" }] }), { status: 502 });
      }
      return await mock.fetchImpl(url, init);
    };

    const syncedAfterRetry = await AdminSecurityService.createManualIpBlock(
      env,
      user,
      { target: "203.0.113.101", reason: "Recover from transient 502", durationMinutes: 30 },
      null,
      null,
      { ...fastOpts, fetchImpl: fetch502Recover }
    );
    assert.equal(syncedAfterRetry.wafSync.ok, true);
    assert.equal(syncedAfterRetry.block.waf_enforcement_state, "edge_enforced");

    const always503 = async () =>
      new Response(
        JSON.stringify({
          success: false,
          errors: [{ message: `Origin error on /accounts/${TEST_ACCOUNT_ID}/rules Bearer ${TEST_API_TOKEN}` }],
        }),
        { status: 503 }
      );
    const failed = await AdminSecurityService.createManualIpBlock(
      env,
      user,
      { target: "203.0.113.102", reason: "Persistent 503 outage", durationMinutes: 30 },
      null,
      null,
      { ...fastOpts, fetchImpl: always503 }
    );
    assert.equal(failed.block.status, "active", "Worker D1 block must stay active when Cloudflare is down");
    assert.equal(failed.block.waf_sync_status, "failed");
    assert.equal(failed.block.waf_enforcement_state, "failed");
    assert.equal(failed.wafSync.failureCode, "CF_UPSTREAM_ERROR");
    assert.equal(failed.block.waf_last_error.includes(TEST_API_TOKEN), false);
    assert.equal(failed.block.waf_last_error.includes(TEST_ACCOUNT_ID), false);
  });

  test("14. Timeout (CF_TIMEOUT / HTTP 504) khi request Cloudflare bị treo", async () => {
    const db = createSqliteD1();
    const env = createEnv(db);
    const { user } = await seedSuperAdmin(db, env);

    const hungFetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener?.("abort", () => reject(init.signal.reason || new Error("Aborted")), {
          once: true,
        });
      });

    const timedOut = await AdminSecurityService.createManualIpBlock(
      env,
      user,
      { target: "203.0.113.110", reason: "Test API timeout handling", durationMinutes: 30 },
      null,
      null,
      { ...fastOpts, timeoutMs: 25, maxRetries: 1, fetchImpl: hungFetch }
    );
    assert.equal(timedOut.wafSync.ok, false);
    assert.equal(timedOut.wafSync.failureCode, "CF_TIMEOUT");
    assert.equal(timedOut.block.waf_sync_status, "failed");
    assert.equal(timedOut.block.waf_enforcement_state, "failed");
  });

  test("15. Delete & Post-Delete Verification (revoked vs DELETE_VERIFICATION_FAILED)", async () => {
    const db = createSqliteD1();
    const env = createEnv(db);
    const { user } = await seedSuperAdmin(db, env);
    const mock = createStatefulCfMock();

    const created = await AdminSecurityService.createManualIpBlock(
      env,
      user,
      { target: "203.0.113.120", reason: "Revoke clean check", durationMinutes: 60 },
      null,
      null,
      { ...fastOpts, fetchImpl: mock.fetchImpl }
    );
    assert.equal(created.block.waf_enforcement_state, "edge_enforced");

    const revoked = await AdminSecurityService.revokeIpBlock(
      env,
      user,
      created.block.id,
      { reason: "False positive investigation complete" },
      null,
      null,
      { ...fastOpts, fetchImpl: mock.fetchImpl }
    );
    assert.equal(revoked.wafSync.ok, true);
    assert.equal(revoked.block.status, "revoked");
    assert.equal(revoked.block.waf_enforcement_state, "revoked");
    assert.equal(revoked.block.waf_list_verified, false);
    assert.equal(revoked.block.waf_protected, false);
    assert.equal(mock.items.size, 0);

    // Trường hợp DELETE trả 200 nhưng item vẫn nằm lì trong Cloudflare List -> phải FAIL
    const stickyMock = createStatefulCfMock({ ignoreDelete: true });
    const created2 = await AdminSecurityService.createManualIpBlock(
      env,
      user,
      { target: "203.0.113.121", reason: "Sticky delete verification check", durationMinutes: 60 },
      null,
      null,
      { ...fastOpts, fetchImpl: stickyMock.fetchImpl }
    );
    const failedRevoke = await AdminSecurityService.revokeIpBlock(
      env,
      user,
      created2.block.id,
      { reason: "Should detect stuck Cloudflare list item" },
      null,
      null,
      { ...fastOpts, fetchImpl: stickyMock.fetchImpl }
    );
    assert.equal(failedRevoke.wafSync.ok, false);
    assert.equal(failedRevoke.wafSync.failureCode, "DELETE_VERIFICATION_FAILED");
    assert.equal(failedRevoke.block.waf_sync_status, "failed");
    assert.equal(failedRevoke.block.waf_enforcement_state, "failed");
    assert.equal(failedRevoke.block.waf_protected, false);
  });

  test("16. Reconciliation, Cron expiration (expired), Admin API /summary & /waf/verify + fallback khi thiếu 0026", async () => {
    const db = createSqliteD1();
    const env = createEnv(db);
    const { user, sessionCookie } = await seedSuperAdmin(db, env);
    const mock = createStatefulCfMock();

    // Tạo 1 block active đã synced (sẽ cho hết hạn) + 1 block failed (sẽ được đối soát retry)
    const expBlk = await AdminSecurityService.createManualIpBlock(
      env,
      user,
      { target: "203.0.113.130", reason: "Block to expire during reconcile", durationMinutes: 15 },
      null,
      null,
      { ...fastOpts, fetchImpl: mock.fetchImpl }
    );
    const failedBlk = await SecurityRepository.insertIpBlock(db, {
      target: "203.0.113.131",
      scopeType: "ip",
      actionMode: "block",
      sourceType: "manual",
      reason: "Pending sync block for reconciliation",
      wafSyncStatus: "failed",
      createdBy: user.id,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    });
    await db
      .prepare("UPDATE security_ip_blocks SET expires_at = ? WHERE id = ?;")
      .bind(new Date(Date.now() - 60_000).toISOString(), expBlk.block.id)
      .run();

    const recon = await AdminSecurityService.reconcileWaf(env, user, { ...fastOpts, fetchImpl: mock.fetchImpl });
    assert.equal(recon.expiredCount, 1);
    assert.equal(recon.expiredRemoved, 1);
    assert.equal(recon.pendingRetried, 1);
    assert.equal(recon.pendingSucceeded, 1);
    assert.equal(recon.wafProtected, true);
    assert.equal(recon.enforcementState, "edge_enforced");

    const afterExp = await SecurityRepository.getIpBlockById(db, expBlk.block.id);
    const afterRetry = await SecurityRepository.getIpBlockById(db, failedBlk.id);
    assert.equal(afterExp.status, "expired");
    assert.equal(afterExp.waf_sync_status, "expired");
    assert.equal(afterExp.waf_enforcement_state, "expired");
    assert.equal(afterRetry.waf_sync_status, "synced");
    assert.equal(afterRetry.waf_enforcement_state, "edge_enforced");
    assert.equal(afterRetry.waf_protected, true);

    // Kiểm tra Admin API HTTP GET /summary phản ánh đúng trạng thái đã xác minh và KHÔNG lộ secrets
    const ctxWrap = createWaitUntilCollector();
    const summaryRes = await worker.fetch(
      new Request("https://store.zevx.test/api/v1/admin/security/summary", {
        headers: {
          Cookie: sessionCookie,
          "CF-Connecting-IP": "198.51.100.250",
        },
      }),
      env,
      ctxWrap.ctx
    );
    await ctxWrap.flush();
    assert.equal(summaryRes.status, 200);
    const summaryJson = await summaryRes.json();
    const summaryText = JSON.stringify(summaryJson);
    assert.equal(summaryJson.data.wafStatus.wafProtected, true);
    assert.equal(summaryJson.data.wafStatus.enforcementState, "edge_enforced");
    assert.equal(summaryText.includes(TEST_API_TOKEN), false);
    assert.equal(summaryText.includes(TEST_ACCOUNT_ID), false);

    // Kiểm tra endpoint POST /api/v1/admin/security/waf/verify & method guard 405
    const badMethodRes = await worker.fetch(
      new Request("https://store.zevx.test/api/v1/admin/security/waf/verify", {
        method: "GET",
        headers: {
          Cookie: sessionCookie,
          "CF-Connecting-IP": "198.51.100.250",
        },
      }),
      env,
      ctxWrap.ctx
    );
    assert.equal(badMethodRes.status, 405);

    const prevFetch = globalThis.fetch;
    globalThis.fetch = mock.fetchImpl;
    try {
      const verifyHttpRes = await worker.fetch(
        new Request("https://store.zevx.test/api/v1/admin/security/waf/verify", {
          method: "POST",
          headers: {
            Cookie: sessionCookie,
            Origin: "https://store.zevx.test",
            "Sec-Fetch-Site": "same-origin",
            "CF-Connecting-IP": "198.51.100.250",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({}),
        }),
        env,
        ctxWrap.ctx
      );
      await ctxWrap.flush();
      assert.equal(verifyHttpRes.status, 200);
      const verifyJson = await verifyHttpRes.json();
      assert.equal(verifyJson.data.wafProtected, true);
      assert.equal(verifyJson.data.enforcementState, "edge_enforced");
      const verifyText = JSON.stringify(verifyJson);
      assert.equal(verifyText.includes(TEST_API_TOKEN), false);
      assert.equal(verifyText.includes(TEST_ACCOUNT_ID), false);
    } finally {
      globalThis.fetch = prevFetch;
    }

    // Kiểm tra backward compatibility nếu DB chưa chạy Migration 0026
    const pre0026Db = createSqliteD1({ skipMigrations: ["0026_waf_enforcement_verification.sql"] });
    const preEnv = createEnv(pre0026Db);
    const { user: preUser } = await seedSuperAdmin(pre0026Db, preEnv);
    const preCreate = await AdminSecurityService.createManualIpBlock(
      preEnv,
      preUser,
      { target: "203.0.113.140", reason: "Compatibility check without migration 0026", durationMinutes: 30 },
      null,
      null,
      { ...fastOpts, fetchImpl: mock.fetchImpl }
    );
    assert.equal(preCreate.block.waf_sync_status, "synced");
    assert.equal(preCreate.block.waf_enforcement_state, "rule_unverified");
    assert.equal(preCreate.block.waf_protected, false);
  });
});
