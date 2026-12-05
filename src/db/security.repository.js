/**
 * Repository truy vấn D1 cho Security Center (`security_events`, `security_ip_blocks`,
 * `security_event_reviews`, `security_policies`, `security_waf_sync_logs`).
 *
 * Bảo đảm:
 * - Prepared statements 100%, không nối chuỗi SQL từ input.
 * - Allowlist ORDER BY nghiêm ngặt.
 * - Chịu lỗi an toàn khi bảng `0023`/`0024` chưa được migrate.
 */

import { generateId } from "../lib/crypto.js";
import { canonicalizeIp, ipMatchesTarget, parseTargetIpOrCidr } from "../lib/ip-utils.js";

export const SECURITY_BLOCK_STATUS = Object.freeze({
  BLOCKED: "blocked",
  NOT_BLOCKED: "not_blocked",
  SCHEMA_MISSING: "schema_missing",
  UNVERIFIABLE: "unverifiable",
});

export const WAF_ENFORCEMENT_STATES = Object.freeze({
  NOT_CONFIGURED: "not_configured",
  SYNCING: "syncing",
  LIST_ITEM_EXISTS: "list_item_exists",
  RULE_UNVERIFIED: "rule_unverified",
  EDGE_ENFORCED: "edge_enforced",
  FAILED: "failed",
  REVOKED: "revoked",
  EXPIRED: "expired",
});

const WAF_VERIFICATION_TABLES = Object.freeze([
  "security_waf_block_verifications",
  "security_waf_verification_snapshots",
]);

const SECURITY_TABLES = Object.freeze([
  "security_events",
  "security_ip_blocks",
  "security_event_reviews",
  "security_policies",
  "security_waf_sync_logs",
]);

const ACTION_SEVERITY_RANK = Object.freeze({
  block: 3,
  challenge: 2,
  rate_limit: 1,
});

const ORDER_BY_MAP = {
  occurred_at_desc: "e.occurred_at DESC",
  occurred_at_asc: "e.occurred_at ASC",
  severity_desc:
    "CASE e.severity WHEN 'critical' THEN 4 WHEN 'high' THEN 3 WHEN 'medium' THEN 2 ELSE 1 END DESC, e.occurred_at DESC",
};

const DEFAULT_POLICY = {
  id: "default",
  auto_block_enabled: 1,
  challenge_threshold: 45,
  rate_limit_threshold: 25,
  temp_block_threshold: 75,
  temp_block_duration_minutes: 15,
  max_auto_block_duration_minutes: 60,
  retention_days: 7,
  allowlist_cidrs_json: "[]",
  protected_prefixes_json: '["/api/webhooks/","/api/v1/webhooks/","/api/health","/api/v1/health/schema"]',
  single_probe_never_blocks: 1,
  updated_by: null,
  updated_at: null,
};

function safeJsonParse(raw, fallback = {}) {
  if (!raw || typeof raw !== "string") return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function escapeLike(str) {
  return String(str).replace(/[\\%_]/g, (m) => `\\${m}`);
}

export function classifySecurityDbError(err, expectedTables = SECURITY_TABLES) {
  if (!err) {
    return { kind: "query_error", retryable: false, message: "Unknown database error" };
  }
  const rawMessage = String(err?.cause?.message || err?.message || err || "").trim();
  const lower = rawMessage.toLowerCase();
  const code = String(err?.code || err?.cause?.code || "").toLowerCase();

  if (
    lower.includes("prepare is not a function") ||
    lower.includes("bind is not a function") ||
    lower.includes(".all is not a function") ||
    lower.includes(".first is not a function") ||
    lower.includes("invalid_binding")
  ) {
    return { kind: "invalid_binding", retryable: false, message: rawMessage.slice(0, 200) };
  }

  // Kiểm tra lỗi schema corruption trước hoặc tách biệt hoàn toàn với missing-table (chưa migrate 0024)
  if (
    lower.includes("no such column") ||
    lower.includes("sqlite_corrupt") ||
    lower.includes("sqlite_schema") ||
    lower.includes("malformed") ||
    lower.includes("corrupt") ||
    lower.includes("file is not a database") ||
    lower.includes("not a database") ||
    lower.includes("syntax error") ||
    lower.includes("wrong number of arguments") ||
    code.includes("corrupt") ||
    err?.name === "SecuritySchemaCorruptionError"
  ) {
    return { kind: "schema_corruption", retryable: false, message: rawMessage.slice(0, 200) };
  }

  if (lower.includes("no such table")) {
    const match = lower.match(/no such table\s*:\s*(?:main\.)?([a-z0-9_]+)/i);
    const missingName = match?.[1] || "";
    if (
      !missingName ||
      expectedTables.includes(missingName) ||
      SECURITY_TABLES.includes(missingName) ||
      missingName.startsWith("security_")
    ) {
      return { kind: "schema_missing", retryable: false, message: rawMessage.slice(0, 200) };
    }
    return { kind: "schema_corruption", retryable: false, message: rawMessage.slice(0, 200) };
  }

  if (
    lower.includes("timeout") ||
    lower.includes("timed out") ||
    lower.includes("etimedout") ||
    lower.includes("deadline") ||
    lower.includes("exceeded") ||
    lower.includes("aborted") ||
    code.includes("timeout") ||
    code.includes("etimedout")
  ) {
    return { kind: "db_timeout", retryable: true, message: rawMessage.slice(0, 200) };
  }

  if (
    lower.includes("sqlite_busy") ||
    lower.includes("sqlite_locked") ||
    lower.includes("database is locked") ||
    lower.includes("table is locked") ||
    lower.includes("d1_busy") ||
    lower.includes("busy") ||
    lower.includes("overload") ||
    code.includes("busy") ||
    code.includes("locked")
  ) {
    return { kind: "db_busy", retryable: true, message: rawMessage.slice(0, 200) };
  }

  if (
    lower.includes("connection") ||
    lower.includes("econnrefused") ||
    lower.includes("econnreset") ||
    lower.includes("socket") ||
    lower.includes("network") ||
    lower.includes("disconnected") ||
    lower.includes("offline") ||
    lower.includes("dropped") ||
    lower.includes("unavailable") ||
    code.includes("econn")
  ) {
    return { kind: "connection_failure", retryable: true, message: rawMessage.slice(0, 200) };
  }

  return { kind: "query_error", retryable: false, message: rawMessage.slice(0, 200) };
}

function isMissingTableError(err, expectedTables = SECURITY_TABLES) {
  return classifySecurityDbError(err, expectedTables).kind === "schema_missing";
}

function compareMatchedBlockPriority(a, b) {
  // Return > 0 if `b` outranks `a` (more urgent/specific block should win).
  const aManual = a.row.source_type === "manual" ? 1 : 0;
  const bManual = b.row.source_type === "manual" ? 1 : 0;
  if (bManual !== aManual) return bManual - aManual;

  const aSeverity = ACTION_SEVERITY_RANK[a.row.action_mode] || 0;
  const bSeverity = ACTION_SEVERITY_RANK[b.row.action_mode] || 0;
  if (bSeverity !== aSeverity) return bSeverity - aSeverity;

  const aPrefix = a.parsedTarget?.prefix ?? 0;
  const bPrefix = b.parsedTarget?.prefix ?? 0;
  if (bPrefix !== aPrefix) return bPrefix - aPrefix;

  const aCreated = Date.parse(a.row.created_at || "") || 0;
  const bCreated = Date.parse(b.row.created_at || "") || 0;
  return bCreated - aCreated;
}

function normalizeEventRow(row) {
  if (!row) return null;
  const details = safeJsonParse(row.details_json, {});
  return {
    id: row.id,
    occurred_at: row.occurred_at,
    event_type: row.event_type,
    severity: row.severity,
    ip_address: row.ip_address,
    ray_id: row.ray_id || null,
    country: details?.country || null,
    asn: details?.asn || null,
    method: row.method,
    path: row.path,
    user_agent: row.user_agent,
    request_id: details?.requestId || row.ray_id || null,
    details,
    review_status: row.review_status || "new",
    disposition: row.disposition || null,
    review_notes: row.review_notes || null,
    reviewed_by: row.reviewed_by || null,
    reviewed_at: row.reviewed_at || null,
  };
}

function hydratePolicyRow(row) {
  const src = row || DEFAULT_POLICY;
  return {
    ...src,
    auto_block_enabled: Number(src.auto_block_enabled ?? 1),
    challenge_threshold: Number(src.challenge_threshold ?? 45),
    rate_limit_threshold: Number(src.rate_limit_threshold ?? 25),
    temp_block_threshold: Number(src.temp_block_threshold ?? 75),
    temp_block_duration_minutes: Number(src.temp_block_duration_minutes ?? 15),
    max_auto_block_duration_minutes: Number(src.max_auto_block_duration_minutes ?? 60),
    retention_days: Number(src.retention_days ?? 7),
    single_probe_never_blocks: Number(src.single_probe_never_blocks ?? 1),
    allowlist_cidrs: safeJsonParse(src.allowlist_cidrs_json, []),
    protected_prefixes: safeJsonParse(src.protected_prefixes_json, []),
  };
}

function deriveFallbackEnforcementState(row) {
  if (row.status === "expired" || row.waf_sync_status === "expired") {
    return WAF_ENFORCEMENT_STATES.EXPIRED;
  }
  if (row.waf_sync_status === "failed") {
    return WAF_ENFORCEMENT_STATES.FAILED;
  }
  if (row.status === "revoked") {
    return row.waf_sync_status === "not_configured"
      ? WAF_ENFORCEMENT_STATES.NOT_CONFIGURED
      : WAF_ENFORCEMENT_STATES.REVOKED;
  }
  if (row.waf_sync_status === "synced") {
    return WAF_ENFORCEMENT_STATES.RULE_UNVERIFIED;
  }
  if (row.waf_sync_status === "syncing" || row.waf_sync_status === "pending") {
    return WAF_ENFORCEMENT_STATES.SYNCING;
  }
  return WAF_ENFORCEMENT_STATES.NOT_CONFIGURED;
}

function hydrateBlockRow(row) {
  if (!row || typeof row !== "object") return null;
  const clean = { ...row };
  const enforcementState = clean.verif_enforcement_state || deriveFallbackEnforcementState(clean);
  const listVerified =
    clean.verif_list_verified !== undefined && clean.verif_list_verified !== null
      ? Boolean(Number(clean.verif_list_verified) === 1)
      : clean.waf_sync_status === "synced";
  const ruleVerified =
    clean.verif_rule_verified !== undefined && clean.verif_rule_verified !== null
      ? Boolean(Number(clean.verif_rule_verified) === 1)
      : false;
  const wafProtected =
    clean.verif_waf_protected !== undefined && clean.verif_waf_protected !== null
      ? Boolean(Number(clean.verif_waf_protected) === 1 && enforcementState === WAF_ENFORCEMENT_STATES.EDGE_ENFORCED)
      : false;

  const listName = clean.verif_list_name || null;
  const failureCode = clean.verif_failure_code || null;
  const enforcementReason = clean.verif_failure_reason || null;
  const listVerifiedAt = clean.verif_list_verified_at || null;
  const ruleVerifiedAt = clean.verif_rule_verified_at || null;

  delete clean.verif_enforcement_state;
  delete clean.verif_list_name;
  delete clean.verif_zone_id;
  delete clean.verif_ruleset_id;
  delete clean.verif_list_verified;
  delete clean.verif_rule_verified;
  delete clean.verif_waf_protected;
  delete clean.verif_failure_code;
  delete clean.verif_failure_reason;
  delete clean.verif_list_verified_at;
  delete clean.verif_rule_verified_at;

  return {
    ...clean,
    waf_enforcement_state: enforcementState,
    waf_list_verified: listVerified,
    waf_rule_verified: ruleVerified,
    waf_protected: wafProtected,
    waf_list_name: listName,
    waf_failure_code: failureCode,
    waf_enforcement_reason: enforcementReason,
    waf_list_verified_at: listVerifiedAt,
    waf_rule_verified_at: ruleVerifiedAt,
  };
}

export const SecurityRepository = {
  /**
   * Kiểm tra sẵn sàng của các bảng an ninh (`0023` và `0024`), phân biệt rõ chưa migrate với lỗi DB/binding.
   */
  async checkSchemaReady(db) {
    if (!db || typeof db.prepare !== "function") {
      return {
        ready: false,
        state: "invalid_binding",
        failureKind: "invalid_binding",
        missingTables: ["DB_NOT_BOUND"],
      };
    }
    const required = [...SECURITY_TABLES];
    try {
      const result = await db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'security_%';")
        .all();
      if (!result || typeof result !== "object" || !Array.isArray(result.results)) {
        return {
          ready: false,
          state: "db_error",
          failureKind: "schema_corruption",
          missingTables: required,
        };
      }
      const existing = new Set(result.results.map((r) => r?.name).filter(Boolean));
      const missingTables = required.filter((t) => !existing.has(t));
      return {
        ready: missingTables.length === 0,
        state: missingTables.length === 0 ? "ready" : "schema_missing",
        failureKind: missingTables.length === 0 ? null : "schema_missing",
        missingTables,
      };
    } catch (err) {
      const classified = classifySecurityDbError(err, required);
      return {
        ready: false,
        state: "db_error",
        failureKind: classified.kind,
        missingTables: required,
      };
    }
  },

  /**
   * Đọc chính sách bảo mật kèm trạng thái xác minh 3 trạng thái (ready / schema_missing / unverifiable).
   */
  async getPolicyWithStatus(db) {
    if (!db || typeof db.prepare !== "function") {
      return {
        status: "unverifiable",
        verified: false,
        schemaReady: null,
        failureKind: "invalid_binding",
        retryable: false,
        policy: null,
      };
    }
    try {
      const row = await db.prepare("SELECT * FROM security_policies WHERE id = 'default' LIMIT 1;").first();
      if (row !== null && row !== undefined) {
        if (typeof row !== "object" || Array.isArray(row)) {
          return {
            status: "unverifiable",
            verified: false,
            schemaReady: null,
            failureKind: "schema_corruption",
            retryable: false,
            policy: null,
          };
        }
        if (typeof row.allowlist_cidrs_json === "string") {
          try {
            const parsedAllow = JSON.parse(row.allowlist_cidrs_json);
            if (!Array.isArray(parsedAllow)) throw new Error("allowlist not array");
          } catch {
            return {
              status: "unverifiable",
              verified: false,
              schemaReady: null,
              failureKind: "schema_corruption",
              retryable: false,
              policy: null,
            };
          }
        }
      }
      return {
        status: "ok",
        verified: true,
        schemaReady: true,
        failureKind: null,
        retryable: false,
        policy: hydratePolicyRow(row),
      };
    } catch (err) {
      const classified = classifySecurityDbError(err, ["security_policies"]);
      if (classified.kind === "schema_missing") {
        return {
          status: "schema_missing",
          verified: false,
          schemaReady: false,
          failureKind: "schema_missing",
          retryable: false,
          policy: hydratePolicyRow(DEFAULT_POLICY),
        };
      }
      return {
        status: "unverifiable",
        verified: false,
        schemaReady: null,
        failureKind: classified.kind,
        retryable: classified.retryable,
        errorMessage: classified.message,
        policy: null,
      };
    }
  },

  /**
   * Lấy cấu hình chính sách bảo mật (chỉ fallback mặc định khi thiếu bảng 0024; lỗi DB thật phải ném lỗi).
   */
  async getPolicy(db) {
    const result = await this.getPolicyWithStatus(db);
    if (result.status === "ok" || result.status === "schema_missing") {
      return result.policy;
    }
    const err = new Error(result.errorMessage || `Security policy query failed (${result.failureKind})`);
    err.code = `SECURITY_DB_${String(result.failureKind || "ERROR").toUpperCase()}`;
    throw err;
  },

  /**
   * Cập nhật chính sách ngưỡng phát hiện & allowlist.
   */
  async updatePolicy(db, policyData, adminUserId) {
    const now = new Date().toISOString();
    const allowlistJson = JSON.stringify(policyData.allowlistCidrs || []);
    const protectedJson = JSON.stringify(policyData.protectedPrefixes || []);

    await db
      .prepare(
        `INSERT INTO security_policies (
          id, auto_block_enabled, challenge_threshold, rate_limit_threshold,
          temp_block_threshold, temp_block_duration_minutes, max_auto_block_duration_minutes,
          retention_days, allowlist_cidrs_json, protected_prefixes_json,
          single_probe_never_blocks, updated_by, updated_at
        ) VALUES ('default', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          auto_block_enabled = excluded.auto_block_enabled,
          challenge_threshold = excluded.challenge_threshold,
          rate_limit_threshold = excluded.rate_limit_threshold,
          temp_block_threshold = excluded.temp_block_threshold,
          temp_block_duration_minutes = excluded.temp_block_duration_minutes,
          max_auto_block_duration_minutes = excluded.max_auto_block_duration_minutes,
          retention_days = excluded.retention_days,
          allowlist_cidrs_json = excluded.allowlist_cidrs_json,
          protected_prefixes_json = excluded.protected_prefixes_json,
          single_probe_never_blocks = excluded.single_probe_never_blocks,
          updated_by = excluded.updated_by,
          updated_at = excluded.updated_at;`
      )
      .bind(
        policyData.autoBlockEnabled ? 1 : 0,
        policyData.challengeThreshold,
        policyData.rateLimitThreshold,
        policyData.tempBlockThreshold,
        policyData.tempBlockDurationMinutes,
        policyData.maxAutoBlockDurationMinutes,
        policyData.retentionDays,
        allowlistJson,
        protectedJson,
        policyData.singleProbeNeverBlocks ? 1 : 0,
        adminUserId,
        now
      )
      .run();

    return await this.getPolicy(db);
  },

  /**
   * Thống kê tổng quan Security Center theo cửa sổ thời gian (mặc định 24 giờ).
   */
  async getSummary(db, windowHours = 24) {
    const safeHours = Math.min(168, Math.max(1, Number(windowHours) || 24));
    const cutoffIso = new Date(Date.now() - safeHours * 3600_000).toISOString();
    const nowIso = new Date().toISOString();

    const summary = {
      windowHours: safeHours,
      totalEvents: 0,
      severityCounts: { critical: 0, high: 0, medium: 0, low: 0 },
      activeBlocksCount: 0,
      pendingOrFailedWafCount: 0,
      unreviewedHighSeverityCount: 0,
      topEventTypes: [],
      topIpStats: [],
    };

    try {
      const sevRows = await db
        .prepare(
          `SELECT severity, COUNT(*) AS cnt
           FROM security_events
           WHERE occurred_at >= ?
           GROUP BY severity;`
        )
        .bind(cutoffIso)
        .all();

      for (const r of sevRows.results || []) {
        const s = String(r.severity || "low").toLowerCase();
        const cnt = Number(r.cnt || 0);
        summary.totalEvents += cnt;
        if (s in summary.severityCounts) {
          summary.severityCounts[s] += cnt;
        }
      }

      const typeRows = await db
        .prepare(
          `SELECT event_type, COUNT(*) AS cnt
           FROM security_events
           WHERE occurred_at >= ?
           GROUP BY event_type
           ORDER BY cnt DESC
           LIMIT 10;`
        )
        .bind(cutoffIso)
        .all();
      summary.topEventTypes = (typeRows.results || []).map((r) => ({
        eventType: r.event_type,
        count: Number(r.cnt || 0),
      }));

      const ipRows = await db
        .prepare(
          `SELECT ip_address, COUNT(*) AS event_count,
                  MAX(occurred_at) AS last_seen,
                  SUM(CASE WHEN severity IN ('high','critical') THEN 1 ELSE 0 END) AS high_count
           FROM security_events
           WHERE occurred_at >= ? AND ip_address IS NOT NULL AND ip_address != ''
           GROUP BY ip_address
           ORDER BY high_count DESC, event_count DESC
           LIMIT 12;`
        )
        .bind(cutoffIso)
        .all();
      summary.topIpStats = (ipRows.results || []).map((r) => ({
        ip: r.ip_address,
        eventCount: Number(r.event_count || 0),
        highCount: Number(r.high_count || 0),
        lastSeen: r.last_seen,
      }));
    } catch (err) {
      if (!isMissingTableError(err)) throw err;
    }

    try {
      const blockCountRow = await db
        .prepare(
          `SELECT
            SUM(CASE WHEN status = 'active' AND (expires_at IS NULL OR expires_at > ?) THEN 1 ELSE 0 END) AS active_cnt,
            SUM(CASE WHEN waf_sync_status IN ('pending','syncing','failed') THEN 1 ELSE 0 END) AS waf_issue_cnt
           FROM security_ip_blocks;`
        )
        .bind(nowIso)
        .first();
      summary.activeBlocksCount = Number(blockCountRow?.active_cnt || 0);
      summary.pendingOrFailedWafCount = Number(blockCountRow?.waf_issue_cnt || 0);

      const unrevRow = await db
        .prepare(
          `SELECT COUNT(*) AS cnt
           FROM security_events e
           LEFT JOIN security_event_reviews r ON r.event_id = e.id
           WHERE e.occurred_at >= ?
             AND e.severity IN ('high','critical')
             AND (r.review_status IS NULL OR r.review_status = 'new');`
        )
        .bind(cutoffIso)
        .first();
      summary.unreviewedHighSeverityCount = Number(unrevRow?.cnt || 0);
    } catch (err) {
      if (!isMissingTableError(err)) throw err;
    }

    try {
      const verifRow = await db
        .prepare(
          `SELECT
            SUM(CASE WHEN v.enforcement_state = 'edge_enforced' AND b.status = 'active' THEN 1 ELSE 0 END) AS edge_enforced_cnt,
            SUM(CASE WHEN v.enforcement_state IN ('list_item_exists','rule_unverified') AND b.status = 'active' THEN 1 ELSE 0 END) AS rule_unverified_cnt
           FROM security_ip_blocks b
           LEFT JOIN security_waf_block_verifications v ON v.block_id = b.id;`
        )
        .first();
      summary.edgeEnforcedBlocksCount = Number(verifRow?.edge_enforced_cnt || 0);
      summary.ruleUnverifiedBlocksCount = Number(verifRow?.rule_unverified_cnt || 0);
    } catch (err) {
      if (!isMissingTableError(err, [...SECURITY_TABLES, ...WAF_VERIFICATION_TABLES])) throw err;
    }

    return summary;
  },

  /**
   * Danh sách sự kiện an ninh có phân trang, lọc và sắp xếp an toàn.
   */
  async listEvents(db, filters = {}) {
    const page = Math.max(1, parseInt(filters.page || "1", 10));
    const limit = Math.min(100, Math.max(1, parseInt(filters.limit || "25", 10)));
    const offset = (page - 1) * limit;
    const orderBy = ORDER_BY_MAP[filters.sort] || ORDER_BY_MAP.occurred_at_desc;

    const where = [];
    const params = [];

    if (filters.severity && filters.severity !== "all") {
      where.push("e.severity = ?");
      params.push(String(filters.severity).toLowerCase());
    }
    if (filters.eventType && filters.eventType !== "all") {
      where.push("e.event_type = ?");
      params.push(String(filters.eventType));
    }
    if (filters.ip) {
      where.push("e.ip_address = ?");
      params.push(String(filters.ip).trim());
    }
    if (filters.reviewStatus && filters.reviewStatus !== "all") {
      if (filters.reviewStatus === "new") {
        where.push("(r.review_status IS NULL OR r.review_status = 'new')");
      } else {
        where.push("r.review_status = ?");
        params.push(String(filters.reviewStatus));
      }
    }
    if (filters.from) {
      where.push("e.occurred_at >= ?");
      params.push(String(filters.from));
    }
    if (filters.to) {
      where.push("e.occurred_at <= ?");
      params.push(String(filters.to));
    }
    if (filters.search) {
      const likeTerm = `%${escapeLike(String(filters.search).trim())}%`;
      where.push(
        "(e.path LIKE ? ESCAPE '\\' OR e.event_type LIKE ? ESCAPE '\\' OR COALESCE(e.ip_address,'') LIKE ? ESCAPE '\\' OR COALESCE(e.ray_id,'') LIKE ? ESCAPE '\\')"
      );
      params.push(likeTerm, likeTerm, likeTerm, likeTerm);
    }

    const whereClause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";

    try {
      const countRow = await db
        .prepare(
          `SELECT COUNT(*) AS total
           FROM security_events e
           LEFT JOIN security_event_reviews r ON r.event_id = e.id
           ${whereClause};`
        )
        .bind(...params)
        .first();
      const total = Number(countRow?.total || 0);
      const totalPages = Math.max(1, Math.ceil(total / limit));

      const rows = await db
        .prepare(
          `SELECT e.id, e.occurred_at, e.event_type, e.severity, e.ip_address, e.ray_id,
                  e.method, e.path, e.user_agent, e.details_json,
                  COALESCE(r.review_status, 'new') AS review_status,
                  r.disposition, r.notes AS review_notes, r.reviewed_by, r.reviewed_at
           FROM security_events e
           LEFT JOIN security_event_reviews r ON r.event_id = e.id
           ${whereClause}
           ORDER BY ${orderBy}
           LIMIT ? OFFSET ?;`
        )
        .bind(...params, limit, offset)
        .all();

      return {
        items: (rows.results || []).map(normalizeEventRow),
        total,
        page,
        limit,
        totalPages,
      };
    } catch (err) {
      if (isMissingTableError(err)) {
        return { items: [], total: 0, page, limit, totalPages: 1 };
      }
      throw err;
    }
  },

  async getEventById(db, eventId) {
    try {
      const row = await db
        .prepare(
          `SELECT e.id, e.occurred_at, e.event_type, e.severity, e.ip_address, e.ray_id,
                  e.method, e.path, e.user_agent, e.details_json,
                  COALESCE(r.review_status, 'new') AS review_status,
                  r.disposition, r.notes AS review_notes, r.reviewed_by, r.reviewed_at
           FROM security_events e
           LEFT JOIN security_event_reviews r ON r.event_id = e.id
           WHERE e.id = ?
           LIMIT 1;`
        )
        .bind(eventId)
        .first();
      return normalizeEventRow(row);
    } catch (err) {
      if (isMissingTableError(err)) return null;
      throw err;
    }
  },

  async upsertEventReview(db, eventId, { reviewStatus, disposition = null, notes = null }, adminUserId) {
    const now = new Date().toISOString();
    await db
      .prepare(
        `INSERT INTO security_event_reviews (
          event_id, review_status, disposition, notes, reviewed_by, reviewed_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(event_id) DO UPDATE SET
          review_status = excluded.review_status,
          disposition = excluded.disposition,
          notes = excluded.notes,
          reviewed_by = excluded.reviewed_by,
          reviewed_at = excluded.reviewed_at,
          updated_at = excluded.updated_at;`
      )
      .bind(eventId, reviewStatus, disposition, notes, adminUserId, now, now)
      .run();

    return await this.getEventById(db, eventId);
  },

  /**
   * Lấy các sự kiện gần đây của một IP để phục vụ Risk Engine & điều tra chi tiết.
   */
  async getRecentEventsForIp(db, ip, { windowMinutes = 1440, limit = 120 } = {}) {
    if (!db || !ip) return [];
    const cutoffIso = new Date(Date.now() - windowMinutes * 60_000).toISOString();
    const safeLimit = Math.min(200, Math.max(1, Number(limit) || 120));
    try {
      const rows = await db
        .prepare(
          `SELECT id, occurred_at, event_type, severity, ip_address, ray_id,
                  method, path, user_agent, details_json
           FROM security_events
           WHERE ip_address = ? AND occurred_at >= ?
           ORDER BY occurred_at DESC
           LIMIT ?;`
        )
        .bind(ip, cutoffIso, safeLimit)
        .all();
      return (rows.results || []).map((row) => ({
        ...row,
        details: safeJsonParse(row.details_json, {}),
      }));
    } catch (err) {
      if (isMissingTableError(err)) return [];
      throw err;
    }
  },

  /**
   * Chuyển các block đã quá hạn expires_at sang status = 'expired' và trả về danh sách vừa hết hạn.
   */
  async expireOverdueBlocks(db, nowIso = new Date().toISOString()) {
    if (!db) return [];
    try {
      const overdueRows = await db
        .prepare(
          `SELECT * FROM security_ip_blocks
           WHERE status = 'active' AND expires_at IS NOT NULL AND expires_at <= ?
           LIMIT 50;`
        )
        .bind(nowIso)
        .all();
      const rows = overdueRows.results || [];
      if (rows.length === 0) return [];

      await db
        .prepare(
          `UPDATE security_ip_blocks
           SET status = 'expired', updated_at = ?
           WHERE status = 'active' AND expires_at IS NOT NULL AND expires_at <= ?;`
        )
        .bind(nowIso, nowIso)
        .run();

      return rows;
    } catch (err) {
      if (isMissingTableError(err)) return [];
      throw err;
    }
  },

  /**
   * Tìm lệnh chặn đang hoạt động khớp với clientIp theo kết quả 3 trạng thái tường minh:
   * - `blocked`: xác minh được có ít nhất 1 lệnh block/challenge/rate_limit đang hiệu lực.
   * - `not_blocked`: truy vấn DB thành công và xác minh không có lệnh nào khớp.
   * - `schema_missing`: bảng `security_ip_blocks` chưa tồn tại (chưa chạy migration 0024).
   * - `unverifiable`: DB/binding/query/schema gặp sự cố — TUYỆT ĐỐI không coi là `not_blocked`.
   */
  async findActiveBlockForIp(db, clientIp, nowIso = new Date().toISOString()) {
    if (!db || typeof db.prepare !== "function") {
      return {
        status: SECURITY_BLOCK_STATUS.UNVERIFIABLE,
        blocked: null,
        verified: false,
        schemaReady: null,
        block: null,
        reason: "security_db_binding_invalid",
        failureKind: "invalid_binding",
        retryable: false,
      };
    }

    const parsedIp = canonicalizeIp(clientIp);
    if (!parsedIp) {
      return {
        status: SECURITY_BLOCK_STATUS.UNVERIFIABLE,
        blocked: null,
        verified: false,
        schemaReady: null,
        block: null,
        reason: "invalid_client_ip",
        failureKind: "invalid_ip",
        retryable: false,
      };
    }

    const nowMsRaw = Date.parse(nowIso);
    const effectiveNowMs = Number.isFinite(nowMsRaw) ? nowMsRaw : Date.now();
    const effectiveNowIso = new Date(effectiveNowMs).toISOString();

    try {
      const rows = await db
        .prepare(
          `SELECT * FROM security_ip_blocks
           WHERE status = 'active'
             AND (expires_at IS NULL OR replace(expires_at, ' ', 'T') > ?)
             AND (target = ? OR scope_type = 'cidr')
           ORDER BY CASE WHEN target = ? THEN 0 ELSE 1 END ASC,
                    CASE source_type WHEN 'manual' THEN 0 ELSE 1 END ASC,
                    created_at DESC
           LIMIT 1000;`
        )
        .bind(effectiveNowIso, parsedIp.canonical, parsedIp.canonical)
        .all();

      if (!rows || typeof rows !== "object" || !Array.isArray(rows.results)) {
        return {
          status: SECURITY_BLOCK_STATUS.UNVERIFIABLE,
          blocked: null,
          verified: false,
          schemaReady: null,
          block: null,
          reason: "corrupt_security_query_result",
          failureKind: "schema_corruption",
          retryable: false,
        };
      }

      let bestMatch = null;
      for (const row of rows.results) {
        if (
          !row ||
          typeof row !== "object" ||
          typeof row.target !== "string" ||
          !row.target.trim() ||
          row.status !== "active" ||
          !ACTION_SEVERITY_RANK[row.action_mode]
        ) {
          return {
            status: SECURITY_BLOCK_STATUS.UNVERIFIABLE,
            blocked: null,
            verified: false,
            schemaReady: null,
            block: null,
            reason: "corrupt_security_block_row",
            failureKind: "schema_corruption",
            retryable: false,
          };
        }

        if (row.expires_at !== null && row.expires_at !== undefined) {
          const expMs = Date.parse(row.expires_at);
          if (!Number.isFinite(expMs)) {
            return {
              status: SECURITY_BLOCK_STATUS.UNVERIFIABLE,
              blocked: null,
              verified: false,
              schemaReady: null,
              block: null,
              reason: "corrupt_security_block_expiry",
              failureKind: "schema_corruption",
              retryable: false,
            };
          }
          if (expMs <= effectiveNowMs) {
            continue;
          }
        }

        const isMatch = row.target === parsedIp.canonical || ipMatchesTarget(parsedIp.canonical, row.target);
        if (!isMatch) continue;

        const parsedTarget = parseTargetIpOrCidr(row.target, { minIpv4Prefix: 0, minIpv6Prefix: 0 });
        const candidate = { row, parsedTarget };
        if (!bestMatch || compareMatchedBlockPriority(bestMatch, candidate) > 0) {
          bestMatch = candidate;
        }
      }

      if (bestMatch) {
        return {
          status: SECURITY_BLOCK_STATUS.BLOCKED,
          blocked: true,
          verified: true,
          schemaReady: true,
          block: bestMatch.row,
          reason: "active_block_matched",
          failureKind: null,
          retryable: false,
        };
      }

      return {
        status: SECURITY_BLOCK_STATUS.NOT_BLOCKED,
        blocked: false,
        verified: true,
        schemaReady: true,
        block: null,
        reason: "no_active_block",
        failureKind: null,
        retryable: false,
      };
    } catch (err) {
      const classified = classifySecurityDbError(err, ["security_ip_blocks"]);
      if (classified.kind === "schema_missing") {
        return {
          status: SECURITY_BLOCK_STATUS.SCHEMA_MISSING,
          blocked: false,
          verified: false,
          schemaReady: false,
          block: null,
          reason: "missing_security_ip_blocks_table",
          failureKind: "schema_missing",
          retryable: false,
        };
      }
      return {
        status: SECURITY_BLOCK_STATUS.UNVERIFIABLE,
        blocked: null,
        verified: false,
        schemaReady: null,
        block: null,
        reason: `security_db_${classified.kind}`,
        failureKind: classified.kind,
        retryable: classified.retryable,
        errorMessage: classified.message,
      };
    }
  },

  async findAnyActiveTargetExact(db, target, nowIso = new Date().toISOString()) {
    try {
      return await db
        .prepare(
          `SELECT * FROM security_ip_blocks
           WHERE target = ? AND status = 'active' AND (expires_at IS NULL OR expires_at > ?)
           LIMIT 1;`
        )
        .bind(target, nowIso)
        .first();
    } catch (err) {
      if (isMissingTableError(err)) return null;
      throw err;
    }
  },

  async insertIpBlock(db, entry) {
    const id = entry.id || generateId("blk");
    const now = entry.createdAt || new Date().toISOString();
    await db
      .prepare(
        `INSERT INTO security_ip_blocks (
          id, target, scope_type, action_mode, source_type, status, reason,
          risk_score, confidence, waf_sync_status, waf_provider, waf_list_id,
          waf_rule_id, waf_list_item_id, waf_last_error, waf_synced_at,
          created_by, created_at, updated_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`
      )
      .bind(
        id,
        entry.target,
        entry.scopeType,
        entry.actionMode || "block",
        entry.sourceType || "manual",
        entry.reason,
        Number(entry.riskScore ?? 0),
        Number(entry.confidence ?? 1),
        entry.wafSyncStatus || "not_configured",
        entry.wafProvider || "cloudflare_ip_list",
        entry.wafListId || null,
        entry.wafRuleId || null,
        entry.wafListItemId || null,
        entry.wafLastError || null,
        entry.wafSyncedAt || null,
        entry.createdBy || null,
        now,
        now,
        entry.expiresAt || null
      )
      .run();

    return await this.getIpBlockById(db, id);
  },

  async getIpBlockById(db, id) {
    try {
      const row = await db
        .prepare(
          `SELECT b.*,
                  v.enforcement_state AS verif_enforcement_state,
                  v.list_name AS verif_list_name,
                  v.zone_id AS verif_zone_id,
                  v.ruleset_id AS verif_ruleset_id,
                  v.list_verified AS verif_list_verified,
                  v.rule_verified AS verif_rule_verified,
                  v.waf_protected AS verif_waf_protected,
                  v.failure_code AS verif_failure_code,
                  v.failure_reason AS verif_failure_reason,
                  v.list_verified_at AS verif_list_verified_at,
                  v.rule_verified_at AS verif_rule_verified_at
           FROM security_ip_blocks b
           LEFT JOIN security_waf_block_verifications v ON v.block_id = b.id
           WHERE b.id = ?
           LIMIT 1;`
        )
        .bind(id)
        .first();
      return hydrateBlockRow(row);
    } catch (err) {
      if (isMissingTableError(err, ["security_waf_block_verifications"])) {
        const legacy = await db.prepare("SELECT * FROM security_ip_blocks WHERE id = ? LIMIT 1;").bind(id).first();
        return hydrateBlockRow(legacy);
      }
      if (isMissingTableError(err)) return null;
      throw err;
    }
  },

  async listIpBlocks(db, filters = {}) {
    const page = Math.max(1, parseInt(filters.page || "1", 10));
    const limit = Math.min(100, Math.max(1, parseInt(filters.limit || "25", 10)));
    const offset = (page - 1) * limit;
    const nowIso = new Date().toISOString();

    await this.expireOverdueBlocks(db, nowIso);

    const where = [];
    const params = [];

    if (filters.status && filters.status !== "all") {
      where.push("b.status = ?");
      params.push(String(filters.status));
    }
    if (filters.wafSyncStatus && filters.wafSyncStatus !== "all") {
      where.push("b.waf_sync_status = ?");
      params.push(String(filters.wafSyncStatus));
    }
    if (filters.enforcementState && filters.enforcementState !== "all") {
      where.push("v.enforcement_state = ?");
      params.push(String(filters.enforcementState));
    }
    if (filters.sourceType && filters.sourceType !== "all") {
      where.push("b.source_type = ?");
      params.push(String(filters.sourceType));
    }
    if (filters.search) {
      const likeTerm = `%${escapeLike(String(filters.search).trim())}%`;
      where.push("(b.target LIKE ? ESCAPE '\\' OR b.reason LIKE ? ESCAPE '\\' OR b.id LIKE ? ESCAPE '\\')");
      params.push(likeTerm, likeTerm, likeTerm);
    }

    const whereClause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";

    try {
      const countRow = await db
        .prepare(
          `SELECT COUNT(*) AS total
           FROM security_ip_blocks b
           LEFT JOIN security_waf_block_verifications v ON v.block_id = b.id
           ${whereClause};`
        )
        .bind(...params)
        .first();
      const total = Number(countRow?.total || 0);
      const totalPages = Math.max(1, Math.ceil(total / limit));

      const rows = await db
        .prepare(
          `SELECT b.*,
                  v.enforcement_state AS verif_enforcement_state,
                  v.list_name AS verif_list_name,
                  v.zone_id AS verif_zone_id,
                  v.ruleset_id AS verif_ruleset_id,
                  v.list_verified AS verif_list_verified,
                  v.rule_verified AS verif_rule_verified,
                  v.waf_protected AS verif_waf_protected,
                  v.failure_code AS verif_failure_code,
                  v.failure_reason AS verif_failure_reason,
                  v.list_verified_at AS verif_list_verified_at,
                  v.rule_verified_at AS verif_rule_verified_at
           FROM security_ip_blocks b
           LEFT JOIN security_waf_block_verifications v ON v.block_id = b.id
           ${whereClause}
           ORDER BY CASE b.status WHEN 'active' THEN 0 ELSE 1 END ASC, b.created_at DESC
           LIMIT ? OFFSET ?;`
        )
        .bind(...params, limit, offset)
        .all();

      return {
        items: (rows.results || []).map(hydrateBlockRow),
        total,
        page,
        limit,
        totalPages,
      };
    } catch (err) {
      if (isMissingTableError(err, ["security_waf_block_verifications"]) && !filters.enforcementState) {
        const legacyWhere = whereClause.replace(/\bb\./g, "");
        const countRow = await db
          .prepare(`SELECT COUNT(*) AS total FROM security_ip_blocks ${legacyWhere};`)
          .bind(...params)
          .first();
        const total = Number(countRow?.total || 0);
        const rows = await db
          .prepare(
            `SELECT * FROM security_ip_blocks
             ${legacyWhere}
             ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END ASC, created_at DESC
             LIMIT ? OFFSET ?;`
          )
          .bind(...params, limit, offset)
          .all();
        return {
          items: (rows.results || []).map(hydrateBlockRow),
          total,
          page,
          limit,
          totalPages: Math.max(1, Math.ceil(total / limit)),
        };
      }
      if (isMissingTableError(err)) {
        return { items: [], total: 0, page, limit, totalPages: 1 };
      }
      throw err;
    }
  },

  async listBlocksNeedingWafSync(db, limit = 20) {
    try {
      const rows = await db
        .prepare(
          `SELECT * FROM security_ip_blocks
           WHERE status = 'active' AND waf_sync_status IN ('pending', 'syncing', 'failed', 'not_configured')
           ORDER BY created_at DESC
           LIMIT ?;`
        )
        .bind(limit)
        .all();
      return rows.results || [];
    } catch (err) {
      if (isMissingTableError(err)) return [];
      throw err;
    }
  },

  async updateIpBlockSyncState(db, id, patch) {
    const now = new Date().toISOString();
    await db
      .prepare(
        `UPDATE security_ip_blocks
         SET waf_sync_status = COALESCE(?, waf_sync_status),
             waf_list_id = COALESCE(?, waf_list_id),
             waf_rule_id = COALESCE(?, waf_rule_id),
             waf_list_item_id = ?,
             waf_last_error = ?,
             waf_synced_at = COALESCE(?, waf_synced_at),
             updated_at = ?
         WHERE id = ?;`
      )
      .bind(
        patch.wafSyncStatus ?? null,
        patch.wafListId ?? null,
        patch.wafRuleId ?? null,
        patch.wafListItemId !== undefined ? patch.wafListItemId : null,
        patch.wafLastError !== undefined ? patch.wafLastError : null,
        patch.wafSyncedAt ?? null,
        now,
        id
      )
      .run();
    return await this.getIpBlockById(db, id);
  },

  async revokeIpBlock(db, id, { revokedBy, revokeReason }) {
    const now = new Date().toISOString();
    await db
      .prepare(
        `UPDATE security_ip_blocks
         SET status = 'revoked',
             revoked_by = ?,
             revoked_at = ?,
             revoke_reason = ?,
             updated_at = ?
         WHERE id = ?;`
      )
      .bind(revokedBy, now, revokeReason, now, id)
      .run();
    return await this.getIpBlockById(db, id);
  },

  async upsertWafBlockVerification(db, blockId, data = {}) {
    if (!db || !blockId) return null;
    const now = new Date().toISOString();
    try {
      await db
        .prepare(
          `INSERT INTO security_waf_block_verifications (
            block_id, enforcement_state, list_id, list_name, zone_id, ruleset_id,
            rule_id, waf_list_item_id, list_verified, rule_verified, waf_protected,
            failure_code, failure_reason, list_verified_at, rule_verified_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(block_id) DO UPDATE SET
            enforcement_state = excluded.enforcement_state,
            list_id = COALESCE(excluded.list_id, security_waf_block_verifications.list_id),
            list_name = COALESCE(excluded.list_name, security_waf_block_verifications.list_name),
            zone_id = COALESCE(excluded.zone_id, security_waf_block_verifications.zone_id),
            ruleset_id = COALESCE(excluded.ruleset_id, security_waf_block_verifications.ruleset_id),
            rule_id = COALESCE(excluded.rule_id, security_waf_block_verifications.rule_id),
            waf_list_item_id = excluded.waf_list_item_id,
            list_verified = excluded.list_verified,
            rule_verified = excluded.rule_verified,
            waf_protected = excluded.waf_protected,
            failure_code = excluded.failure_code,
            failure_reason = excluded.failure_reason,
            list_verified_at = COALESCE(excluded.list_verified_at, security_waf_block_verifications.list_verified_at),
            rule_verified_at = excluded.rule_verified_at,
            updated_at = excluded.updated_at;`
        )
        .bind(
          blockId,
          data.enforcementState || WAF_ENFORCEMENT_STATES.NOT_CONFIGURED,
          data.listId || null,
          data.listName || null,
          data.zoneId || null,
          data.rulesetId || null,
          data.ruleId || null,
          data.wafListItemId !== undefined ? data.wafListItemId : null,
          data.listVerified ? 1 : 0,
          data.ruleVerified ? 1 : 0,
          data.wafProtected ? 1 : 0,
          data.failureCode || null,
          data.failureReason ? String(data.failureReason).slice(0, 320) : null,
          data.listVerifiedAt || null,
          data.ruleVerifiedAt || null,
          now
        )
        .run();
      return true;
    } catch (err) {
      if (isMissingTableError(err, WAF_VERIFICATION_TABLES)) return null;
      throw err;
    }
  },

  async upsertWafVerificationSnapshot(db, snapshot = {}) {
    if (!db) return null;
    const now = new Date().toISOString();
    try {
      await db
        .prepare(
          `INSERT INTO security_waf_verification_snapshots (
            id, list_id_masked, list_name, zone_id_masked, ruleset_id_masked, rule_id_masked,
            enforcement_state, rule_phase, rule_action, rule_enabled, expression_valid,
            list_exists, rule_exists, waf_protected, failure_code, failure_reason,
            verified_at, updated_at
          ) VALUES ('latest', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            list_id_masked = excluded.list_id_masked,
            list_name = excluded.list_name,
            zone_id_masked = excluded.zone_id_masked,
            ruleset_id_masked = excluded.ruleset_id_masked,
            rule_id_masked = excluded.rule_id_masked,
            enforcement_state = excluded.enforcement_state,
            rule_phase = excluded.rule_phase,
            rule_action = excluded.rule_action,
            rule_enabled = excluded.rule_enabled,
            expression_valid = excluded.expression_valid,
            list_exists = excluded.list_exists,
            rule_exists = excluded.rule_exists,
            waf_protected = excluded.waf_protected,
            failure_code = excluded.failure_code,
            failure_reason = excluded.failure_reason,
            verified_at = excluded.verified_at,
            updated_at = excluded.updated_at;`
        )
        .bind(
          snapshot.listIdMasked || null,
          snapshot.listName || null,
          snapshot.zoneIdMasked || null,
          snapshot.rulesetIdMasked || null,
          snapshot.ruleIdMasked || null,
          snapshot.enforcementState || WAF_ENFORCEMENT_STATES.NOT_CONFIGURED,
          snapshot.rulePhase || null,
          snapshot.ruleAction || null,
          snapshot.ruleEnabled === true ? 1 : snapshot.ruleEnabled === false ? 0 : null,
          snapshot.expressionValid ? 1 : 0,
          snapshot.listExists ? 1 : 0,
          snapshot.ruleExists ? 1 : 0,
          snapshot.wafProtected ? 1 : 0,
          snapshot.failureCode || null,
          snapshot.failureReason ? String(snapshot.failureReason).slice(0, 320) : null,
          snapshot.verifiedAt || null,
          now
        )
        .run();
      return await this.getLatestWafVerificationSnapshot(db);
    } catch (err) {
      if (isMissingTableError(err, WAF_VERIFICATION_TABLES)) return null;
      throw err;
    }
  },

  async getLatestWafVerificationSnapshot(db) {
    if (!db) return null;
    try {
      const row = await db
        .prepare("SELECT * FROM security_waf_verification_snapshots WHERE id = 'latest' LIMIT 1;")
        .first();
      if (!row) return null;
      return {
        ...row,
        expression_valid: Boolean(Number(row.expression_valid) === 1),
        list_exists: Boolean(Number(row.list_exists) === 1),
        rule_exists: Boolean(Number(row.rule_exists) === 1),
        waf_protected: Boolean(Number(row.waf_protected) === 1),
        rule_enabled: row.rule_enabled === null ? null : Boolean(Number(row.rule_enabled) === 1),
      };
    } catch (err) {
      if (isMissingTableError(err, WAF_VERIFICATION_TABLES)) return null;
      throw err;
    }
  },

  async syncActiveBlockVerificationStates(db, verification = {}) {
    if (!db) return 0;
    const now = new Date().toISOString();
    try {
      const res = await db
        .prepare(
          `UPDATE security_waf_block_verifications
           SET enforcement_state = ?,
               list_name = COALESCE(?, list_name),
               rule_verified = ?,
               waf_protected = ?,
               failure_code = ?,
               failure_reason = ?,
               rule_verified_at = ?,
               updated_at = ?
           WHERE list_verified = 1
             AND block_id IN (SELECT id FROM security_ip_blocks WHERE status = 'active' AND waf_sync_status = 'synced');`
        )
        .bind(
          verification.wafProtected
            ? WAF_ENFORCEMENT_STATES.EDGE_ENFORCED
            : WAF_ENFORCEMENT_STATES.RULE_UNVERIFIED,
          verification.listName || null,
          verification.ruleVerified ? 1 : 0,
          verification.wafProtected ? 1 : 0,
          verification.failureCode || null,
          verification.failureReason ? String(verification.failureReason).slice(0, 320) : null,
          verification.wafProtected ? verification.verifiedAt || now : null,
          now
        )
        .run();
      return Number(res?.meta?.changes || 0);
    } catch (err) {
      if (isMissingTableError(err, [...SECURITY_TABLES, ...WAF_VERIFICATION_TABLES])) return 0;
      throw err;
    }
  },

  async insertWafSyncLog(db, log) {
    if (!db) return null;
    try {
      const id = generateId("wsync");
      const now = new Date().toISOString();
      await db
        .prepare(
          `INSERT INTO security_waf_sync_logs (
            id, block_id, target, operation, provider, status,
            http_status, waf_list_item_id, message, triggered_by, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`
        )
        .bind(
          id,
          log.blockId || null,
          log.target,
          log.operation,
          log.provider || "cloudflare_ip_list",
          log.status,
          log.httpStatus ?? null,
          log.wafListItemId || null,
          log.message ? String(log.message).slice(0, 500) : null,
          log.triggeredBy || "system",
          now
        )
        .run();
      return id;
    } catch {
      return null;
    }
  },

  async listWafSyncLogs(db, { page = 1, limit = 20 } = {}) {
    const safePage = Math.max(1, parseInt(page, 10));
    const safeLimit = Math.min(100, Math.max(1, parseInt(limit, 10)));
    const offset = (safePage - 1) * safeLimit;
    try {
      const countRow = await db.prepare("SELECT COUNT(*) AS total FROM security_waf_sync_logs;").first();
      const total = Number(countRow?.total || 0);
      const rows = await db
        .prepare(
          `SELECT * FROM security_waf_sync_logs
           ORDER BY created_at DESC
           LIMIT ? OFFSET ?;`
        )
        .bind(safeLimit, offset)
        .all();
      return {
        items: rows.results || [],
        total,
        page: safePage,
        limit: safeLimit,
        totalPages: Math.max(1, Math.ceil(total / safeLimit)),
      };
    } catch (err) {
      if (isMissingTableError(err)) {
        return { items: [], total: 0, page: safePage, limit: safeLimit, totalPages: 1 };
      }
      throw err;
    }
  },

  async listSecurityAuditLogs(db, { page = 1, limit = 25 } = {}) {
    const safePage = Math.max(1, parseInt(page, 10));
    const safeLimit = Math.min(100, Math.max(1, parseInt(limit, 10)));
    const offset = (safePage - 1) * safeLimit;

    const whereClause =
      "WHERE a.resource_type IN ('security_block','security_policy','security_event_review','security_waf') OR a.action LIKE 'security.%'";
    try {
      const countRow = await db
        .prepare(`SELECT COUNT(*) AS total FROM admin_audit_logs a ${whereClause};`)
        .first();
      const total = Number(countRow?.total || 0);
      const rows = await db
        .prepare(
          `SELECT a.id, a.admin_user_id, u.username AS admin_username, u.email AS admin_email,
                  a.action, a.resource_type, a.resource_id, a.details_json, a.created_at
           FROM admin_audit_logs a
           LEFT JOIN users u ON u.id = a.admin_user_id
           ${whereClause}
           ORDER BY a.created_at DESC
           LIMIT ? OFFSET ?;`
        )
        .bind(safeLimit, offset)
        .all();

      return {
        items: (rows.results || []).map((r) => ({
          id: r.id,
          adminUserId: r.admin_user_id,
          adminUsername: r.admin_username || "system",
          action: r.action,
          resourceType: r.resource_type,
          resourceId: r.resource_id,
          details: safeJsonParse(r.details_json, {}),
          createdAt: r.created_at,
        })),
        total,
        page: safePage,
        limit: safeLimit,
        totalPages: Math.max(1, Math.ceil(total / safeLimit)),
      };
    } catch (err) {
      if (isMissingTableError(err, ["admin_audit_logs", ...SECURITY_TABLES])) {
        return { items: [], total: 0, page: safePage, limit: safeLimit, totalPages: 1 };
      }
      throw err;
    }
  },
};
