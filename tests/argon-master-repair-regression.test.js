/**
 * ARGON ORCHESTRATOR MASTER REPAIR — REGRESSION SUITE
 *
 * Verifies all root causes repaired in Phases 0-11:
 *  1. Database health & schema sync through Migration 0027 (64 tables, 27 migrations,
 *     env vs env.DB normalization, and GET /api/v1/admin/system/health returning 200 OK).
 *  2. Cloudflare Pages deployment branch guard (scripts/deploy-pages.mjs) & wrangler.toml
 *     PAYMENT_PROVIDER preservation + Preview D1 isolation + zero hardcoded secrets.
 *  3. Admin 429 prevention:
 *     - Expired/unauth 401 on /api/v1/admin/* does NOT log authorization_denied (403 does).
 *     - GET /api/v1/auth/me is exempt under restricted rate_limit mode while public_store
 *       enforces burst limits (429 on 4th request).
 *     - Successful admin login automatically revokes active auto_risk rate_limit/challenge
 *       entries for that IP while preserving manual blocks.
 *     - Admin frontend fetchAdminApi parses Retry-After cleanly on 429.
 */

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import worker from "../src/worker.js";
import { createInMemoryD1, createStaticAssetsBinding } from "../scripts/local-worker-harness.js";
import {
  checkDatabaseSchemaHealth,
  checkOperationalHealth,
  KNOWN_MIGRATIONS,
  REQUIRED_SCHEMA_TABLES,
} from "../src/lib/database-health.js";
import {
  parseArgs,
  validateDeployPreflight,
  parseWranglerPreviewDbId,
} from "../scripts/deploy-pages.mjs";
import { SecurityRepository } from "../src/db/security.repository.js";
import { invalidateEdgeSecurityCache } from "../src/services/security/edge-enforcement.service.js";
import { CloudflareWafService } from "../src/services/security/cloudflare-waf.service.js";
import { AdminSecurityService } from "../src/services/admin/security.service.js";
import { generateId, hashPassword, sha256 } from "../src/lib/crypto.js";
import { fetchAdminApi } from "../public/admin/assets/js/admin.js";
import {
  formatWafReadinessBadge,
  formatBlockWafBadge,
} from "../public/admin/assets/js/security-center.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");

const TEST_KEY_ENCRYPTION = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const TEST_SEPAY_TOKEN = "sepay_argon_test_token_only";

function createTestEnv(db, overrides = {}) {
  return {
    DB: db,
    SECURITY_DB: db,
    ASSETS: createStaticAssetsBinding(),
    APP_ENV: "test",
    PUBLIC_ORIGIN: "https://zevxstorez.pages.dev",
    KEY_ENCRYPTION_KEY: TEST_KEY_ENCRYPTION,
    SEPAY_API_TOKEN: TEST_SEPAY_TOKEN,
    SEPAY_BANK_CODE: "MBBank",
    SEPAY_BANK_ACCOUNT: "0123456789",
    SEPAY_BANK_ACCOUNT_NAME: "ZEVX STORE TEST",
    PAYMENT_PROVIDER: "sepay",
    ...overrides,
  };
}

function createTestCtx() {
  const pending = [];
  return {
    waitUntil(p) {
      pending.push(Promise.resolve(p));
    },
    async drain() {
      await Promise.allSettled(pending);
    },
  };
}

async function seedTestUser(db, { role = "customer", password = "ArgonTest!Password1", username } = {}) {
  const id = generateId("usr_");
  const uname = username || `usr_${id.slice(-8)}`;
  const email = `${uname}@example.test`;
  const passwordHash = await hashPassword(password);
  const now = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO users (id, username, email, password_hash, full_name, role, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?);`
    )
    .bind(id, uname, email, passwordHash, `User ${uname}`, role, now, now)
    .run();
  return { id, username: uname, email, role, password };
}

async function seedTestSession(db, userId) {
  const sid = generateId("ses_");
  const token = `tok_${generateId("s")}_${Date.now()}`;
  const tokenHash = await sha256(token);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 3600 * 1000).toISOString();
  await db
    .prepare(
      `INSERT INTO user_sessions (id, user_id, token_hash, expires_at, created_at, last_used_at)
       VALUES (?, ?, ?, ?, ?, ?);`
    )
    .bind(sid, userId, tokenHash, expiresAt, now.toISOString(), now.toISOString())
    .run();
  return token;
}

describe("ARGON MASTER REPAIR REGRESSION SUITE", () => {
  describe("1. Database Schema Health Sync (0001-0027) & /api/v1/admin/system/health", () => {
    test("1.1 KNOWN_MIGRATIONS has 28 entries and REQUIRED_SCHEMA_TABLES has 64 tables", () => {
      assert.equal(KNOWN_MIGRATIONS.length, 28);
      assert.equal(KNOWN_MIGRATIONS[26], "0027_abuse_control_rate_limit_challenge.sql");
      assert.equal(KNOWN_MIGRATIONS[27], "0028_white_label_brand_identity.sql");
      assert.equal(REQUIRED_SCHEMA_TABLES.length, 64);

      for (const tbl of [
        "security_events",
        "security_ip_blocks",
        "security_event_reviews",
        "security_policies",
        "security_waf_sync_logs",
        "order_fulfillment_jobs",
        "security_waf_block_verifications",
        "security_waf_verification_snapshots",
        "security_challenges",
        "security_challenge_clearances",
        "security_turnstile_replays",
      ]) {
        assert.ok(REQUIRED_SCHEMA_TABLES.includes(tbl), `Missing ${tbl} in REQUIRED_SCHEMA_TABLES`);
      }
    });

    test("1.2 checkDatabaseSchemaHealth & checkOperationalHealth accept both env and env.DB", async () => {
      const db = createInMemoryD1({ seedCatalog: true });
      const env = createTestEnv(db);

      const schemaViaEnv = await checkDatabaseSchemaHealth(env);
      const schemaViaDb = await checkDatabaseSchemaHealth(env.DB);
      assert.equal(schemaViaEnv.ok, true);
      assert.equal(schemaViaEnv.state, "ready");
      assert.equal(schemaViaDb.ok, true);
      assert.equal(schemaViaDb.state, "ready");

      const opViaEnv = await checkOperationalHealth(env);
      const opViaDb = await checkOperationalHealth(env.DB);
      assert.equal(opViaEnv.ok, true);
      assert.equal(opViaEnv.schemaReady, true);
      assert.equal(opViaDb.ok, true);
      assert.equal(opViaDb.schemaReady, true);
    });

    test("1.3 Authenticated admin calling GET /api/v1/admin/system/health receives 200 OK", async () => {
      const db = createInMemoryD1({ seedCatalog: true });
      const env = createTestEnv(db);
      const ctx = createTestCtx();
      const admin = await seedTestUser(db, { role: "admin" });
      const adminToken = await seedTestSession(db, admin.id);

      const res = await worker.fetch(
        new Request("https://zevxstorez.pages.dev/api/v1/admin/system/health", {
          method: "GET",
          headers: {
            "CF-Connecting-IP": "198.51.100.11",
            Authorization: `Bearer ${adminToken}`,
          },
        }),
        env,
        ctx
      );
      await ctx.drain();

      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.success, true);
      assert.equal(body.data?.schema?.ok, true);
      assert.equal(body.data?.schema?.state, "ready");
      assert.equal(body.data?.operational?.ok, true);
      assert.equal(body.data?.operational?.schemaReady, true);
    });
  });

  describe("2. Cloudflare Pages Deploy Guard (scripts/deploy-pages.mjs) & Wrangler Vars", () => {
    const wranglerTomlPath = path.join(rootDir, "wrangler.toml");
    const wranglerBackupPath = path.join(rootDir, "wrangler.worker.backup.toml");

    test("2.1 validateDeployPreflight blocks non-main and dirty production deploys, and enforces preview isolation", () => {
      const wranglerContent = fs.readFileSync(wranglerTomlPath, "utf8");
      const deployableWranglerContent = wranglerContent
        .replaceAll("00000000-0000-4000-8000-000000000101", "11111111-1111-4111-8111-111111111111")
        .replaceAll("00000000-0000-4000-8000-000000000102", "22222222-2222-4222-8222-222222222222");

      const nonMainProd = validateDeployPreflight({
        targetEnv: "production",
        currentBranch: "feat/phase-01-durable-fulfillment",
        isDirty: false,
        headSha: "aaaa1111",
        originMainSha: "aaaa1111",
        distExists: true,
        workerBundleExists: true,
        wranglerTomlContent: wranglerContent,
      });
      assert.equal(nonMainProd.ok, false);
      assert.equal(nonMainProd.code, "PRODUCTION_BRANCH_MISMATCH");

      const dirtyProd = validateDeployPreflight({
        targetEnv: "production",
        currentBranch: "main",
        isDirty: true,
        allowDirty: true,
        headSha: "aaaa1111",
        originMainSha: "aaaa1111",
        distExists: true,
        workerBundleExists: true,
        wranglerTomlContent: wranglerContent,
      });
      assert.equal(dirtyProd.ok, false);
      assert.equal(dirtyProd.code, "DIRTY_WORKING_TREE");

      const mainPreview = validateDeployPreflight({
        targetEnv: "preview",
        currentBranch: "main",
        isDirty: false,
        distExists: true,
        workerBundleExists: true,
        wranglerTomlContent: wranglerContent,
      });
      assert.equal(mainPreview.ok, false);
      assert.equal(mainPreview.code, "PREVIEW_REQUIRES_FEATURE_BRANCH");

      const dirtyDbToml = wranglerContent.replaceAll(
        "00000000-0000-4000-8000-000000000102",
        "00000000-0000-4000-8000-000000000101"
      );
      const badIsolation = validateDeployPreflight({
        targetEnv: "preview",
        currentBranch: "feat/test",
        isDirty: false,
        distExists: true,
        workerBundleExists: true,
        wranglerTomlContent: dirtyDbToml,
      });
      assert.equal(badIsolation.ok, false);
      assert.equal(badIsolation.code, "PREVIEW_DB_ISOLATION_VIOLATION");

      const cleanProd = validateDeployPreflight({
        targetEnv: "production",
        currentBranch: "main",
        isDirty: false,
        headSha: "bbbb2222",
        originMainSha: "bbbb2222",
        distExists: true,
        workerBundleExists: true,
        wranglerTomlContent: deployableWranglerContent,
        verifiedSecretNames: [
          "KEY_ENCRYPTION_KEY",
          "SEPAY_API_TOKEN",
          "SEPAY_BANK_CODE",
          "SEPAY_BANK_ACCOUNT",
          "SEPAY_BANK_ACCOUNT_NAME",
        ],
      });
      assert.equal(cleanProd.ok, true);
      assert.equal(
        cleanProd.commandString,
        "npx wrangler pages deploy dist --project-name phuoc-nguyen-store --branch main"
      );

      assert.equal(parseArgs(["--env", "preview", "--branch", "main"]).cliBranchOverride, "main");
      assert.equal(parseArgs(["--env=production", "--branch=main"]).cliBranchOverride, "main");

      const branchOverrideAttempt = validateDeployPreflight({
        targetEnv: "preview",
        currentBranch: "feat/phase-01-durable-fulfillment",
        isDirty: false,
        headSha: "bbbb2222",
        originMainSha: "bbbb2222",
        distExists: true,
        workerBundleExists: true,
        wranglerTomlContent: wranglerContent,
        cliBranchOverride: "main",
      });
      assert.equal(branchOverrideAttempt.ok, false);
      assert.equal(branchOverrideAttempt.code, "CLI_BRANCH_OVERRIDE_FORBIDDEN");
    });

    test("2.2 wrangler.toml & wrangler.worker.backup.toml define PAYMENT_PROVIDER = 'sepay' with zero hardcoded secrets", () => {
      const toml = fs.readFileSync(wranglerTomlPath, "utf8");
      const backupToml = fs.readFileSync(wranglerBackupPath, "utf8");

      const parsed = parseWranglerPreviewDbId(toml);
      assert.equal(parsed.previewDbId, "00000000-0000-4000-8000-000000000102");

      assert.equal((toml.match(/PAYMENT_PROVIDER\s*=\s*"sepay"/g) || []).length, 3);
      assert.equal((backupToml.match(/PAYMENT_PROVIDER\s*=\s*"sepay"/g) || []).length, 3);

      for (const content of [toml, backupToml]) {
        assert.doesNotMatch(content, /^\s*SEPAY_API_TOKEN\s*=/m);
        assert.doesNotMatch(content, /^\s*KEY_ENCRYPTION_KEY\s*=/m);
      }
    });
  });

  describe("3. Admin 429 Prevention, Exempt Session Check & Auto-Risk Recovery", () => {
    test("3.1 Stale-session 401 does NOT log authorization_denied while credential-less probe 401 and 403 DO", async () => {
      const db = createInMemoryD1({ seedCatalog: false });
      const env = createTestEnv(db);
      const ctx = createTestCtx();

      // (a) Expired/stale session cookie -> 401 without accumulating auto-risk authorization_denied
      const staleIp = "198.51.100.31";
      const staleRes = await worker.fetch(
        new Request("https://zevxstorez.pages.dev/api/v1/admin/products", {
          headers: {
            "CF-Connecting-IP": staleIp,
            Cookie: "zevx_session=expired_token_123",
          },
        }),
        env,
        ctx
      );
      await ctx.drain();
      assert.equal(staleRes.status, 401);

      const staleDeniedRow = await db
        .prepare("SELECT COUNT(*) AS cnt FROM security_events WHERE ip_address = ? AND event_type = 'authorization_denied';")
        .bind(staleIp)
        .first();
      assert.equal(Number(staleDeniedRow?.cnt || 0), 0);

      // (b) Credential-less probe on /api/v1/admin/* -> 401 AND logs authorization_denied
      const probeIp = "198.51.100.33";
      const probeRes = await worker.fetch(
        new Request("https://zevxstorez.pages.dev/api/v1/admin/products", {
          headers: { "CF-Connecting-IP": probeIp },
        }),
        env,
        ctx
      );
      await ctx.drain();
      assert.equal(probeRes.status, 401);

      const probeDeniedRow = await db
        .prepare("SELECT COUNT(*) AS cnt FROM security_events WHERE ip_address = ? AND event_type = 'authorization_denied';")
        .bind(probeIp)
        .first();
      assert.equal(Number(probeDeniedRow?.cnt || 0), 1);

      // (c) Authenticated non-admin role -> 403 AND logs authorization_denied
      const customer = await seedTestUser(db, { role: "customer" });
      const customerToken = await seedTestSession(db, customer.id);
      const forbIp = "198.51.100.32";
      const forbRes = await worker.fetch(
        new Request("https://zevxstorez.pages.dev/api/v1/admin/products", {
          headers: {
            "CF-Connecting-IP": forbIp,
            Authorization: `Bearer ${customerToken}`,
          },
        }),
        env,
        ctx
      );
      await ctx.drain();
      assert.equal(forbRes.status, 403);

      const forbDeniedRow = await db
        .prepare("SELECT COUNT(*) AS cnt FROM security_events WHERE ip_address = ? AND event_type = 'authorization_denied';")
        .bind(forbIp)
        .first();
      assert.equal(Number(forbDeniedRow?.cnt || 0), 1);
    });

    test("3.2 Under rate_limit mode, GET /api/v1/auth/me stays 200 across 8 checks while public_store bursts to 429", async () => {
      const db = createInMemoryD1({ seedCatalog: false });
      const env = createTestEnv(db);
      const ctx = createTestCtx();
      const admin = await seedTestUser(db, { role: "admin" });
      const adminToken = await seedTestSession(db, admin.id);
      const ip = "198.51.100.44";

      await SecurityRepository.insertIpBlock(db, {
        target: ip,
        scopeType: "ip",
        actionMode: "rate_limit",
        sourceType: "auto_risk",
        reason: "Simulated auto rate limit",
        expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      });
      invalidateEdgeSecurityCache(db, { target: ip, scopeType: "ip" });

      for (let i = 0; i < 8; i++) {
        const meRes = await worker.fetch(
          new Request("https://zevxstorez.pages.dev/api/v1/auth/me", {
            headers: {
              "CF-Connecting-IP": ip,
              Authorization: `Bearer ${adminToken}`,
            },
          }),
          env,
          ctx
        );
        assert.equal(meRes.status, 200, `Attempt ${i + 1} on /api/v1/auth/me must pass`);
      }

      for (let i = 0; i < 3; i++) {
        const pubRes = await worker.fetch(
          new Request("https://zevxstorez.pages.dev/api/v1/products", {
            headers: { "CF-Connecting-IP": ip },
          }),
          env,
          ctx
        );
        assert.equal(pubRes.status, 200);
      }

      const fourthRes = await worker.fetch(
        new Request("https://zevxstorez.pages.dev/api/v1/products", {
          headers: { "CF-Connecting-IP": ip },
        }),
        env,
        ctx
      );
      await ctx.drain();
      assert.equal(fourthRes.status, 429);
      const rlJson = await fourthRes.json();
      assert.equal(rlJson.error?.code, "RATE_LIMIT_EXCEEDED");
    });

    test("3.3 Successful admin login revokes active auto_risk rate_limit while preserving manual blocks", async () => {
      const db = createInMemoryD1({ seedCatalog: false });
      const env = createTestEnv(db);
      const ctx = createTestCtx();
      const admin = await seedTestUser(db, { role: "admin", password: "AdminLogin!Pass1" });

      const autoIp = "198.51.100.55";
      const manualIp = "198.51.100.56";

      const autoBlock = await SecurityRepository.insertIpBlock(db, {
        target: autoIp,
        scopeType: "ip",
        actionMode: "rate_limit",
        sourceType: "auto_risk",
        reason: "Auto risk lockout simulation",
        expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      });
      const manualBlock = await SecurityRepository.insertIpBlock(db, {
        target: manualIp,
        scopeType: "ip",
        actionMode: "rate_limit",
        sourceType: "manual",
        reason: "Explicit manual rate limit",
        expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      });
      invalidateEdgeSecurityCache(db, { invalidateAll: true });

      const loginAutoRes = await worker.fetch(
        new Request("https://zevxstorez.pages.dev/api/v1/auth/login", {
          method: "POST",
          headers: {
            "CF-Connecting-IP": autoIp,
            "Content-Type": "application/json",
            Origin: "https://zevxstorez.pages.dev",
          },
          body: JSON.stringify({
            identifier: admin.email,
            password: admin.password,
          }),
        }),
        env,
        ctx
      );
      await ctx.drain();
      assert.equal(loginAutoRes.status, 200);

      const updatedAuto = await db
        .prepare("SELECT status, revoked_by FROM security_ip_blocks WHERE id = ?;")
        .bind(autoBlock.id)
        .first();
      assert.equal(updatedAuto?.status, "revoked");
      assert.equal(updatedAuto?.revoked_by, "privileged_login_recovery");

      const loginManualRes = await worker.fetch(
        new Request("https://zevxstorez.pages.dev/api/v1/auth/login", {
          method: "POST",
          headers: {
            "CF-Connecting-IP": manualIp,
            "Content-Type": "application/json",
            Origin: "https://zevxstorez.pages.dev",
          },
          body: JSON.stringify({
            identifier: admin.email,
            password: admin.password,
          }),
        }),
        env,
        ctx
      );
      await ctx.drain();
      assert.equal(loginManualRes.status, 200);

      const unchangedManual = await db
        .prepare("SELECT status FROM security_ip_blocks WHERE id = ?;")
        .bind(manualBlock.id)
        .first();
      assert.equal(unchangedManual?.status, "active");
    });

    test("3.4 fetchAdminApi parses Retry-After header cleanly on HTTP 429", async () => {
      const originalFetch = globalThis.fetch;
      globalThis.fetch = async () =>
        new Response(
          JSON.stringify({
            success: false,
            error: {
              code: "RATE_LIMIT_EXCEEDED",
              message: "Tạm giới hạn tần suất.",
            },
          }),
          {
            status: 429,
            headers: {
              "Content-Type": "application/json",
              "Retry-After": "42",
            },
          }
        );

      try {
        await assert.rejects(
          async () => fetchAdminApi("/api/v1/admin/products"),
          (err) => {
            assert.equal(err.status, 429);
            assert.equal(err.retryAfterSeconds, 42);
            assert.equal(err.code, "RATE_LIMIT_EXCEEDED");
            return true;
          }
        );
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  });

  describe("4. Cloudflare WAF Readiness & 4-State Admin UI Distinction", () => {
    const fullWafVars = {
      CLOUDFLARE_ACCOUNT_ID: "acc_1234567890abcdef",
      CLOUDFLARE_API_TOKEN: "cf_token_secret_123456",
      CLOUDFLARE_WAF_LIST_ID: "list_1234567890abcdef",
      CLOUDFLARE_ZONE_ID: "zone_1234567890abcdef",
      CLOUDFLARE_WAF_RULE_ID: "rule_1234567890abcdef",
      CLOUDFLARE_WAF_RULESET_ID: "rset_1234567890abcdef",
    };

    test("4.1 Missing any CLOUDFLARE_* secret never falsely reports edge_enforced even with stale snapshot", async () => {
      const db = createInMemoryD1({ seedCatalog: false });
      const superAdmin = await seedTestUser(db, { role: "super_admin" });

      // Seed a stale verified edge_enforced snapshot in D1 matching the full config
      await SecurityRepository.upsertWafVerificationSnapshot(db, {
        listIdMasked: "list...cdef",
        listName: "zevx_blocked_ips",
        zoneIdMasked: "zone...cdef",
        rulesetIdMasked: "rset...cdef",
        ruleIdMasked: "rule...cdef",
        enforcementState: "edge_enforced",
        rulePhase: "http_request_firewall_custom",
        ruleAction: "block",
        ruleEnabled: true,
        expressionValid: true,
        listExists: true,
        ruleExists: true,
        wafProtected: true,
        failureCode: null,
        failureReason: null,
        verifiedAt: new Date().toISOString(),
      });

      const baseEnv = createTestEnv(db);

      // (a) Full config matching snapshot -> edge_enforced
      const fullSummary = await AdminSecurityService.getDashboardSummary(
        { ...baseEnv, ...fullWafVars },
        superAdmin,
        new Request("https://zevxstorez.pages.dev/api/v1/admin/security/summary")
      );
      assert.equal(fullSummary.wafStatus.enforcementState, "edge_enforced");
      assert.equal(fullSummary.wafStatus.readinessState, "edge_enforced");
      assert.equal(fullSummary.wafStatus.wafProtected, true);
      assert.equal(formatWafReadinessBadge(fullSummary.wafStatus).state, "edge_enforced");

      // (b) Missing required CLOUDFLARE_* keys -> NEVER edge_enforced
      for (const missingKey of [
        "CLOUDFLARE_ACCOUNT_ID",
        "CLOUDFLARE_API_TOKEN",
        "CLOUDFLARE_WAF_LIST_ID",
        "CLOUDFLARE_ZONE_ID",
        "CLOUDFLARE_WAF_RULE_ID",
      ]) {
        const partialVars = { ...fullWafVars, [missingKey]: "" };
        const summary = await AdminSecurityService.getDashboardSummary(
          { ...baseEnv, ...partialVars },
          superAdmin,
          new Request("https://zevxstorez.pages.dev/api/v1/admin/security/summary")
        );
        assert.notEqual(
          summary.wafStatus.enforcementState,
          "edge_enforced",
          `${missingKey} missing must NEVER report edge_enforced`
        );
        assert.equal(summary.wafStatus.wafProtected, false);
        assert.notEqual(formatWafReadinessBadge(summary.wafStatus).state, "edge_enforced");
      }

      // (c) Missing CLOUDFLARE_WAF_RULESET_ID in getStatus exposes missingEnvVars without crashing,
      //     and mismatched ruleset ID invalidates stale edge_enforced snapshot
      const noRulesetStatus = CloudflareWafService.getStatus({
        ...fullWafVars,
        CLOUDFLARE_WAF_RULESET_ID: "",
      });
      assert.deepEqual(noRulesetStatus.missingEnvVars, ["CLOUDFLARE_WAF_RULESET_ID"]);
      assert.equal(noRulesetStatus.wafProtected, false);

      const wrongRulesetSummary = await AdminSecurityService.getDashboardSummary(
        { ...baseEnv, ...fullWafVars, CLOUDFLARE_WAF_RULESET_ID: "rset_other_9999" },
        superAdmin,
        new Request("https://zevxstorez.pages.dev/api/v1/admin/security/summary")
      );
      assert.equal(wrongRulesetSummary.wafStatus.wafProtected, false);
      assert.equal(wrongRulesetSummary.wafStatus.enforcementState, "rule_unverified");
    });

    test("4.2 Admin UI badges cleanly distinguish D1-only, List not configured, Rule unverified & Edge enforced", async () => {
      const db = createInMemoryD1({ seedCatalog: false });
      const superAdmin = await seedTestUser(db, { role: "super_admin" });
      const baseEnv = createTestEnv(db);
      const req = new Request("https://zevxstorez.pages.dev/api/v1/admin/security/summary");

      // 1. D1-only (no Account ID / Token)
      const d1Summary = await AdminSecurityService.getDashboardSummary(baseEnv, superAdmin, req);
      assert.equal(d1Summary.wafStatus.readinessState, "d1_only");
      const d1Badge = formatWafReadinessBadge(d1Summary.wafStatus);
      assert.equal(d1Badge.state, "d1_only");
      assert.match(d1Badge.text, /D1-only/);

      // 2. List not configured (Account + Token present, List ID missing)
      const noListSummary = await AdminSecurityService.getDashboardSummary(
        {
          ...baseEnv,
          CLOUDFLARE_ACCOUNT_ID: fullWafVars.CLOUDFLARE_ACCOUNT_ID,
          CLOUDFLARE_API_TOKEN: fullWafVars.CLOUDFLARE_API_TOKEN,
        },
        superAdmin,
        req
      );
      assert.equal(noListSummary.wafStatus.readinessState, "list_not_configured");
      assert.equal(noListSummary.wafStatus.failureCode, "LIST_NOT_CONFIGURED");
      const noListBadge = formatWafReadinessBadge(noListSummary.wafStatus);
      assert.equal(noListBadge.state, "list_not_configured");
      assert.match(noListBadge.text, /List not configured/);

      // 3. Rule unverified (List configured, Zone/Rule missing or unverified)
      const ruleUnverifiedSummary = await AdminSecurityService.getDashboardSummary(
        {
          ...baseEnv,
          CLOUDFLARE_ACCOUNT_ID: fullWafVars.CLOUDFLARE_ACCOUNT_ID,
          CLOUDFLARE_API_TOKEN: fullWafVars.CLOUDFLARE_API_TOKEN,
          CLOUDFLARE_WAF_LIST_ID: fullWafVars.CLOUDFLARE_WAF_LIST_ID,
        },
        superAdmin,
        req
      );
      assert.equal(ruleUnverifiedSummary.wafStatus.readinessState, "rule_unverified");
      const unverifiedBadge = formatWafReadinessBadge(ruleUnverifiedSummary.wafStatus);
      assert.equal(unverifiedBadge.state, "rule_unverified");
      assert.match(unverifiedBadge.text, /Rule unverified/);

      // 4. Edge enforced (verified live snapshot matching all credentials)
      const edgeBadge = formatWafReadinessBadge({
        configured: true,
        listConfigured: true,
        ruleVerificationConfigured: true,
        wafProtected: true,
        enforcementState: "edge_enforced",
        readinessState: "edge_enforced",
        wafListMasked: "list...cdef",
      });
      assert.equal(edgeBadge.state, "edge_enforced");
      assert.match(edgeBadge.text, /Edge enforced/);

      // Verify block-level row badges mirror all 4 states cleanly without ambiguity
      assert.match(formatBlockWafBadge({ waf_enforcement_state: "not_configured" }).label, /D1-only/);
      assert.match(
        formatBlockWafBadge({ waf_enforcement_state: "not_configured", waf_failure_code: "LIST_NOT_CONFIGURED" }).label,
        /List not configured/
      );
      assert.match(formatBlockWafBadge({ waf_enforcement_state: "rule_unverified" }).label, /Rule unverified/);
      assert.match(
        formatBlockWafBadge({ waf_enforcement_state: "edge_enforced", waf_protected: true }).label,
        /Edge enforced/
      );
    });
  });
});
