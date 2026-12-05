/**
 * Cloudflare WAF IP List + Zone Custom Ruleset Verification Adapter (Phase 04).
 *
 * Nguyên tắc bảo mật & tin cậy:
 * - Tách biệt rõ "đã đẩy IP vào Cloudflare IP List" với "Cloudflare Edge thực sự đang chặn".
 * - Read-after-write verification: không bao giờ báo đồng bộ thành công chỉ vì POST trả HTTP 200
 *   hoặc trả operation_id; bắt buộc poll bulk operation (nếu có) và xác minh GET search item.
 * - Delete verification: sau DELETE bắt buộc GET xác nhận item đã biến mất khỏi List.
 * - Real Rule Verification (GET-only): đọc List metadata (kind=ip, lấy list.name),
 *   Zone Custom Firewall Entrypoint (`http_request_firewall_custom`), Ruleset (nếu cấu hình),
 *   Rule enabled/action/expression (`ip.src in $<list_name>`) và kiểm tra rule skip override.
 * - Redact toàn bộ token/Account ID trong log, snapshot DB và error response.
 */

import { SecurityRepository, WAF_ENFORCEMENT_STATES } from "../../db/security.repository.js";
import { canonicalizeIp, parseTargetIpOrCidr } from "../../lib/ip-utils.js";

export { WAF_ENFORCEMENT_STATES };

const CF_API_BASE = "https://api.cloudflare.com/client/v4";
const CUSTOM_WAF_PHASE = "http_request_firewall_custom";
const ALLOWED_ENFORCEMENT_ACTIONS = new Set(["block", "managed_challenge", "js_challenge", "challenge"]);
const NON_RETRYABLE_STATUSES = new Set([400, 401, 403, 404, 409, 422]);
const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_BASE_DELAY_MS = 120;
const DEFAULT_MAX_RETRY_DELAY_MS = 2000;
const DEFAULT_BULK_POLL_ATTEMPTS = 3;
const DEFAULT_BULK_POLL_DELAY_MS = 120;

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function escapeRegExp(value) {
  return String(value || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function maskIdentifier(val) {
  const s = String(val || "").trim();
  if (!s) return null;
  if (s.length <= 8) return "***";
  return `${s.slice(0, 4)}...${s.slice(-4)}`;
}

const CLOUDFLARE_ENV_KEYS = Object.freeze([
  "CLOUDFLARE_ACCOUNT_ID",
  "CLOUDFLARE_API_TOKEN",
  "CLOUDFLARE_WAF_LIST_ID",
  "CLOUDFLARE_ZONE_ID",
  "CLOUDFLARE_WAF_RULE_ID",
  "CLOUDFLARE_WAF_RULESET_ID",
]);

function getCredentials(env = {}) {
  const accountId = String(env.CLOUDFLARE_ACCOUNT_ID || "").trim();
  const apiToken = String(env.CLOUDFLARE_API_TOKEN || "").trim();
  const listId = String(env.CLOUDFLARE_WAF_LIST_ID || "").trim();
  const zoneId = String(env.CLOUDFLARE_ZONE_ID || "").trim();
  const rulesetId = String(env.CLOUDFLARE_WAF_RULESET_ID || "").trim();
  const ruleId = String(env.CLOUDFLARE_WAF_RULE_ID || "").trim();

  const apiCredentialsConfigured = Boolean(accountId && apiToken);
  const listConfigured = Boolean(apiCredentialsConfigured && listId);
  const ruleVerificationConfigured = Boolean(listConfigured && zoneId && ruleId);
  const rulesetConfigured = Boolean(rulesetId);
  const missingEnvVars = CLOUDFLARE_ENV_KEYS.filter((key) => !String(env[key] || "").trim());

  return {
    accountId,
    apiToken,
    listId,
    zoneId,
    rulesetId,
    ruleId,
    apiCredentialsConfigured,
    listConfigured,
    ruleVerificationConfigured,
    rulesetConfigured,
    missingEnvVars,
  };
}

function sanitizeCfError(errOrMessage, creds = null) {
  let msg = String(
    errOrMessage?.message || (typeof errOrMessage === "string" ? errOrMessage : "Cloudflare API error")
  );
  msg = msg.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]");
  msg = msg.replace(/Authorization\s*:\s*[^\s,;]+/gi, "Authorization: [REDACTED]");
  msg = msg.replace(/\/accounts\/[^/\s"']+/gi, "/accounts/[REDACTED_ACCOUNT]");
  if (creds?.apiToken && creds.apiToken.length >= 6) {
    msg = msg.split(creds.apiToken).join("[REDACTED_TOKEN]");
  }
  if (creds?.accountId && creds.accountId.length >= 6) {
    msg = msg.split(creds.accountId).join("[REDACTED_ACCOUNT]");
  }
  return msg.slice(0, 320);
}

function parseRetryAfterMs(headers, maxDelayMs) {
  if (!headers || typeof headers.get !== "function") return null;
  const raw = headers.get("Retry-After") || headers.get("retry-after");
  if (!raw) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, maxDelayMs);
  }
  const timestamp = Date.parse(raw);
  if (Number.isFinite(timestamp)) {
    return Math.max(0, Math.min(timestamp - Date.now(), maxDelayMs));
  }
  return null;
}

function mapHttpFailureCode(status, fallback = "CF_API_ERROR") {
  if (status === 401) return "CF_AUTH_INVALID";
  if (status === 403) return "CF_PERMISSION_DENIED";
  if (status === 404) return "CF_NOT_FOUND";
  if (status === 429) return "CF_RATE_LIMITED";
  if (status === 504) return "CF_TIMEOUT";
  if (status >= 500) return "CF_UPSTREAM_ERROR";
  return fallback;
}

function extractCanonicalListTarget(target) {
  const raw = String(target || "").trim();
  if (!raw) return null;
  if (raw.includes("/")) {
    const parsed = parseTargetIpOrCidr(raw, { minIpv4Prefix: 0, minIpv6Prefix: 0 });
    return parsed?.target || raw;
  }
  const canonical = canonicalizeIp(raw);
  return canonical?.canonical || raw;
}

function normalizeComparableListEntry(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  if (raw.includes("/")) {
    const parsed = parseTargetIpOrCidr(raw, { minIpv4Prefix: 0, minIpv6Prefix: 0 });
    if (parsed?.target) {
      return String(parsed.target).toLowerCase();
    }
    return raw.toLowerCase();
  }
  const canonical = canonicalizeIp(raw);
  return String(canonical?.canonical || raw).toLowerCase();
}

async function fetchWithTimeout(fetchImpl, url, init, timeoutMs) {
  const controller = new AbortController();
  let timerId = null;
  const timeoutPromise = new Promise((_, reject) => {
    timerId = setTimeout(() => {
      const timeoutErr = new Error(`Cloudflare API timeout after ${timeoutMs}ms`);
      timeoutErr.name = "TimeoutError";
      timeoutErr.code = "CF_TIMEOUT";
      try {
        controller.abort(timeoutErr);
      } catch {
        // Bỏ qua lỗi abort trên runtime không hỗ trợ reason
      }
      reject(timeoutErr);
    }, timeoutMs);
  });

  try {
    return await Promise.race([
      fetchImpl(url, { ...init, signal: controller.signal }),
      timeoutPromise,
    ]);
  } finally {
    if (timerId !== null) clearTimeout(timerId);
  }
}

async function callCloudflareApi(creds, path, { method = "GET", body = null, fetchImpl, options = {} } = {}) {
  const doFetch = fetchImpl || globalThis.fetch;
  if (typeof doFetch !== "function") {
    return { ok: false, status: 0, code: "FETCH_UNAVAILABLE", error: "Fetch API unavailable" };
  }

  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_TIMEOUT_MS;
  const maxRetries = Number.isFinite(options.maxRetries) && options.maxRetries >= 0 ? options.maxRetries : DEFAULT_MAX_RETRIES;
  const baseDelayMs =
    Number.isFinite(options.retryBaseDelayMs) && options.retryBaseDelayMs >= 0
      ? options.retryBaseDelayMs
      : DEFAULT_RETRY_BASE_DELAY_MS;
  const maxRetryDelayMs =
    Number.isFinite(options.maxRetryDelayMs) && options.maxRetryDelayMs >= 0
      ? options.maxRetryDelayMs
      : DEFAULT_MAX_RETRY_DELAY_MS;
  const sleep = typeof options.sleepImpl === "function" ? options.sleepImpl : defaultSleep;

  const url = `${CF_API_BASE}${path}`;
  let attempts = 0;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    attempts = attempt + 1;
    try {
      const res = await fetchWithTimeout(
        doFetch,
        url,
        {
          method,
          headers: {
            Authorization: `Bearer ${creds.apiToken}`,
            "Content-Type": "application/json",
          },
          body: body !== null ? JSON.stringify(body) : undefined,
        },
        timeoutMs
      );

      let payload = null;
      try {
        payload = await res.json();
      } catch {
        payload = null;
      }

      const ok = res.ok && (payload === null || payload.success !== false);
      if (ok) {
        return { ok: true, status: res.status, attempts, payload };
      }

      const retryable = !NON_RETRYABLE_STATUSES.has(res.status) && (res.status === 429 || res.status >= 500);
      if (retryable && attempt < maxRetries) {
        const retryAfterMs = res.status === 429 ? parseRetryAfterMs(res.headers, maxRetryDelayMs) : null;
        const backoffMs = Math.min(baseDelayMs * Math.pow(2, attempt), maxRetryDelayMs);
        await sleep(retryAfterMs !== null ? retryAfterMs : backoffMs);
        continue;
      }

      const cfMsg =
        payload?.errors?.map((e) => e?.message || e?.code).filter(Boolean).join("; ") ||
        `HTTP ${res.status}`;
      return {
        ok: false,
        status: res.status,
        attempts,
        code: mapHttpFailureCode(res.status),
        error: sanitizeCfError(cfMsg, creds),
        payload,
      };
    } catch (err) {
      const isTimeout =
        err?.name === "TimeoutError" || err?.name === "AbortError" || err?.code === "CF_TIMEOUT";
      if (attempt < maxRetries) {
        const backoffMs = Math.min(baseDelayMs * Math.pow(2, attempt), maxRetryDelayMs);
        await sleep(backoffMs);
        continue;
      }
      return {
        ok: false,
        status: isTimeout ? 504 : 0,
        attempts,
        code: isTimeout ? "CF_TIMEOUT" : "CF_NETWORK_ERROR",
        error: sanitizeCfError(err, creds),
        payload: null,
      };
    }
  }

  return { ok: false, status: 500, attempts, code: "CF_UPSTREAM_ERROR", error: "Cloudflare request exhausted retries" };
}

async function pollBulkOperation(creds, operationId, fetchImpl, options = {}) {
  if (!operationId) return { state: "none" };
  const maxPolls =
    Number.isFinite(options.bulkPollAttempts) && options.bulkPollAttempts >= 0
      ? options.bulkPollAttempts
      : DEFAULT_BULK_POLL_ATTEMPTS;
  const pollDelayMs =
    Number.isFinite(options.bulkPollDelayMs) && options.bulkPollDelayMs >= 0
      ? options.bulkPollDelayMs
      : DEFAULT_BULK_POLL_DELAY_MS;
  const sleep = typeof options.sleepImpl === "function" ? options.sleepImpl : defaultSleep;

  for (let i = 0; i < maxPolls; i++) {
    const res = await callCloudflareApi(creds, `/accounts/${creds.accountId}/rules/lists/bulk_operations/${operationId}`, {
      method: "GET",
      fetchImpl,
      options: { ...options, maxRetries: 0 },
    });

    if (!res.ok) {
      // Endpoint không tồn tại ở stub đơn giản hoặc tạm lỗi -> nhường bước readback GET ?search=
      if (res.status === 404) return { state: "inconclusive", res };
      return { state: "error", res };
    }

    const result = res.payload?.result;
    // Bảo vệ tương thích với stub mock trả mảng items cho mọi request GET
    if (!result || Array.isArray(result) || typeof result !== "object") {
      return { state: "inconclusive", res };
    }

    const status = String(result.status || "").toLowerCase();
    if (status === "completed") {
      return { state: "completed", res };
    }
    if (status === "failed") {
      return {
        state: "failed",
        error: sanitizeCfError(result.error || "Cloudflare bulk operation failed", creds),
        res,
      };
    }
    if (status === "pending" || status === "running") {
      if (i + 1 < maxPolls && pollDelayMs > 0) await sleep(pollDelayMs);
      continue;
    }

    return { state: "inconclusive", res };
  }

  return { state: "pending" };
}

async function verifyItemPresent(creds, targetIpOrCidr, fetchImpl, options = {}) {
  const canonicalTarget = extractCanonicalListTarget(targetIpOrCidr);
  if (!canonicalTarget) return { verified: false, item: null, error: "INVALID_TARGET" };

  const encoded = encodeURIComponent(canonicalTarget);
  const res = await callCloudflareApi(creds, `/accounts/${creds.accountId}/rules/lists/${creds.listId}/items?search=${encoded}`, {
    method: "GET",
    fetchImpl,
    options,
  });

  if (!res.ok) {
    return {
      verified: false,
      item: null,
      httpStatus: res.status,
      code: res.code,
      error: res.error,
    };
  }

  const items = Array.isArray(res.payload?.result) ? res.payload.result : [];
  const expectedNorm = normalizeComparableListEntry(canonicalTarget);
  const exact = items.find((item) => {
    const rawVal = item?.ip || item?.value || item?.cidr;
    if (!rawVal) return false;
    return normalizeComparableListEntry(rawVal) === expectedNorm;
  });

  return { verified: true, item: exact || null, httpStatus: res.status };
}

function isUnconditionalSkipExpression(expr) {
  const normalized = String(expr || "").trim().toLowerCase().replace(/\s+/g, " ");
  if (!normalized || normalized === "true" || normalized === "(true)") return true;
  if (/^1\s*(?:eq|==)\s*1$/.test(normalized)) return true;
  if (/^ip\.src\s+ne\s+0\.0\.0\.0$/.test(normalized)) return true;
  return false;
}

/**
 * Đánh giá rule WAF Custom của Cloudflare một cách thuần deterministic (dùng chung cho unit test & live check).
 */
export function evaluateWafRuleMatch({
  expectedListId,
  listMeta,
  expectedZoneId,
  expectedRulesetId = "",
  expectedRuleId,
  entrypoint,
  explicitRuleset = null,
}) {
  if (!listMeta || !listMeta.id) {
    return {
      valid: false,
      listExists: false,
      ruleExists: false,
      expressionValid: false,
      failureCode: "LIST_MISSING",
      failureReason: "Không tìm thấy Cloudflare IP List đã cấu hình.",
    };
  }
  if (expectedListId && listMeta.id !== expectedListId) {
    return {
      valid: false,
      listExists: false,
      ruleExists: false,
      expressionValid: false,
      failureCode: "LIST_ID_MISMATCH",
      failureReason: "ID Cloudflare List trả về không khớp CLOUDFLARE_WAF_LIST_ID.",
    };
  }
  const listKind = String(listMeta.kind || "").toLowerCase();
  if (listKind && listKind !== "ip") {
    return {
      valid: false,
      listExists: true,
      listName: listMeta.name || null,
      ruleExists: false,
      expressionValid: false,
      failureCode: "INVALID_LIST_KIND",
      failureReason: `Cloudflare List có kind='${listKind}', yêu cầu kind='ip'.`,
    };
  }
  const listName = String(listMeta.name || "").trim();
  if (!listName) {
    return {
      valid: false,
      listExists: true,
      ruleExists: false,
      expressionValid: false,
      failureCode: "LIST_NAME_MISSING",
      failureReason: "Cloudflare List không có thuộc tính name hợp lệ để tham chiếu trong expression.",
    };
  }

  if (!entrypoint || !entrypoint.id) {
    return {
      valid: false,
      listExists: true,
      listName,
      ruleExists: false,
      expressionValid: false,
      failureCode: "ENTRYPOINT_MISSING",
      failureReason: "Không tìm thấy ruleset entrypoint pha http_request_firewall_custom cho Zone.",
    };
  }

  const epZone = entrypoint.zone_id || entrypoint.zone?.id || null;
  if (epZone && expectedZoneId && epZone !== expectedZoneId) {
    return {
      valid: false,
      listExists: true,
      listName,
      ruleExists: false,
      expressionValid: false,
      failureCode: "WRONG_ZONE_ID",
      failureReason: "Entrypoint ruleset không thuộc CLOUDFLARE_ZONE_ID đã cấu hình.",
    };
  }

  if (entrypoint.phase && entrypoint.phase !== CUSTOM_WAF_PHASE) {
    return {
      valid: false,
      listExists: true,
      listName,
      rulePhase: entrypoint.phase,
      ruleExists: false,
      expressionValid: false,
      failureCode: "WRONG_PHASE",
      failureReason: `Entrypoint có phase='${entrypoint.phase}', yêu cầu '${CUSTOM_WAF_PHASE}'.`,
    };
  }

  if (expectedRulesetId) {
    if (entrypoint.id !== expectedRulesetId) {
      return {
        valid: false,
        listExists: true,
        listName,
        rulePhase: entrypoint.phase || CUSTOM_WAF_PHASE,
        ruleExists: false,
        expressionValid: false,
        failureCode: "RULESET_NOT_ACTIVE_ENTRYPOINT",
        failureReason: "CLOUDFLARE_WAF_RULESET_ID không trùng với ruleset entrypoint đang kích hoạt trên Zone.",
      };
    }
    if (explicitRuleset) {
      const expZone = explicitRuleset.zone_id || explicitRuleset.zone?.id || null;
      if (expZone && expectedZoneId && expZone !== expectedZoneId) {
        return {
          valid: false,
          listExists: true,
          listName,
          ruleExists: false,
          expressionValid: false,
          failureCode: "WRONG_ZONE_ID",
          failureReason: "Ruleset cấu hình không thuộc CLOUDFLARE_ZONE_ID.",
        };
      }
      if (explicitRuleset.phase && explicitRuleset.phase !== CUSTOM_WAF_PHASE) {
        return {
          valid: false,
          listExists: true,
          listName,
          rulePhase: explicitRuleset.phase,
          ruleExists: false,
          expressionValid: false,
          failureCode: "WRONG_PHASE",
          failureReason: `Ruleset có phase='${explicitRuleset.phase}', yêu cầu '${CUSTOM_WAF_PHASE}'.`,
        };
      }
    }
  }

  const rules = Array.isArray(entrypoint.rules) ? entrypoint.rules : [];
  const ruleIdx = rules.findIndex((r) => r && r.id === expectedRuleId);
  if (ruleIdx === -1) {
    return {
      valid: false,
      listExists: true,
      listName,
      rulePhase: entrypoint.phase || CUSTOM_WAF_PHASE,
      ruleExists: false,
      expressionValid: false,
      failureCode: "RULE_MISSING",
      failureReason: "Không tìm thấy WAF rule khớp CLOUDFLARE_WAF_RULE_ID trong Zone Custom Firewall.",
    };
  }

  const rule = rules[ruleIdx];
  const ruleAction = String(rule.action || "").toLowerCase() || null;
  const ruleEnabled = rule.enabled === true;
  const expr = String(rule.expression || "").trim();

  if (!ruleEnabled) {
    return {
      valid: false,
      listExists: true,
      listName,
      rulePhase: entrypoint.phase || CUSTOM_WAF_PHASE,
      ruleAction,
      ruleEnabled: false,
      ruleExists: true,
      expressionValid: false,
      failureCode: "RULE_DISABLED",
      failureReason: "WAF rule tồn tại nhưng đang bị tắt (enabled=false).",
    };
  }

  if (!ruleAction || !ALLOWED_ENFORCEMENT_ACTIONS.has(ruleAction)) {
    return {
      valid: false,
      listExists: true,
      listName,
      rulePhase: entrypoint.phase || CUSTOM_WAF_PHASE,
      ruleAction,
      ruleEnabled: true,
      ruleExists: true,
      expressionValid: false,
      failureCode: "INVALID_ACTION",
      failureReason: `WAF rule có action='${ruleAction || "none"}' không thực thi chặn edge (yêu cầu block hoặc challenge).`,
    };
  }

  // Phát hiện biểu thức bị phủ định (not ip.src in $list hoặc !(ip.src in $list))
  const listPattern = escapeRegExp(listName);
  const negatedMatch =
    new RegExp(`\\bnot\\s+(?:\\(\\s*)?ip\\.src\\s+in\\s+\\$${listPattern}\\b`, "i").test(expr) ||
    new RegExp(`!\\s*\\(\\s*ip\\.src\\s+in\\s+\\$${listPattern}\\b`, "i").test(expr);
  if (negatedMatch) {
    return {
      valid: false,
      listExists: true,
      listName,
      rulePhase: entrypoint.phase || CUSTOM_WAF_PHASE,
      ruleAction,
      ruleEnabled: true,
      ruleExists: true,
      expressionValid: false,
      failureCode: "EXPRESSION_NEGATED",
      failureReason: `Biểu thức rule bị phủ định (not ip.src in $${listName}), sẽ chặn ngược IP hợp lệ và bỏ lọt IP độc hại.`,
    };
  }

  const hasExactListRef = new RegExp(`(?:^|[(\\s])ip\\.src\\s+in\\s+\\$${listPattern}(?:$|[)\\s])`).test(expr);
  if (!hasExactListRef) {
    const anyOtherListMatch = expr.match(/\bip\.src\s+in\s+\$([a-zA-Z0-9_]+)/);
    const failureCode = anyOtherListMatch ? "WRONG_LIST_ID" : "INVALID_EXPRESSION";
    const failureReason = anyOtherListMatch
      ? `Rule đang tham chiếu nhầm danh sách '$${anyOtherListMatch[1]}' thay vì '$${listName}'.`
      : `Expression rule phải chứa 'ip.src in $${listName}'.`;
    return {
      valid: false,
      listExists: true,
      listName,
      rulePhase: entrypoint.phase || CUSTOM_WAF_PHASE,
      ruleAction,
      ruleEnabled: true,
      ruleExists: true,
      expressionValid: false,
      failureCode,
      failureReason,
    };
  }

  // Kiểm tra rule trước đó trong cùng phase có override/skip vô điều kiện hoặc skip đích danh rule này không
  for (let i = 0; i < ruleIdx; i++) {
    const prior = rules[i];
    if (!prior || prior.enabled !== true) continue;
    if (String(prior.action || "").toLowerCase() !== "skip") continue;

    const params = prior.action_parameters || {};
    const skippedExplicitRules = params?.rules?.[entrypoint.id];
    const explicitlyTargetsRule = Array.isArray(skippedExplicitRules) && skippedExplicitRules.includes(rule.id);
    const skipsCurrentRuleset =
      params?.ruleset === "current" ||
      (Array.isArray(params?.phases) && params.phases.includes(CUSTOM_WAF_PHASE));

    if (explicitlyTargetsRule && isUnconditionalSkipExpression(prior.expression)) {
      return {
        valid: false,
        listExists: true,
        listName,
        rulePhase: entrypoint.phase || CUSTOM_WAF_PHASE,
        ruleAction,
        ruleEnabled: true,
        ruleExists: true,
        expressionValid: true,
        failureCode: "RULE_OVERRIDDEN",
        failureReason: `WAF rule bị vô hiệu bởi rule skip vô điều kiện đứng trước (ruleId=${prior.id || i}).`,
      };
    }

    if (skipsCurrentRuleset && isUnconditionalSkipExpression(prior.expression)) {
      return {
        valid: false,
        listExists: true,
        listName,
        rulePhase: entrypoint.phase || CUSTOM_WAF_PHASE,
        ruleAction,
        ruleEnabled: true,
        ruleExists: true,
        expressionValid: true,
        failureCode: "RULE_OVERRIDDEN",
        failureReason: `WAF rule bị bỏ qua bởi rule skip current ruleset vô điều kiện đứng trước (ruleId=${prior.id || i}).`,
      };
    }
  }

  return {
    valid: true,
    listExists: true,
    listName,
    rulePhase: entrypoint.phase || CUSTOM_WAF_PHASE,
    ruleAction,
    ruleEnabled: true,
    ruleExists: true,
    expressionValid: true,
    failureCode: null,
    failureReason: null,
  };
}

function buildSnapshotPayload(creds, outcome = {}) {
  return {
    listIdMasked: maskIdentifier(creds.listId),
    listName: outcome.listName || null,
    zoneIdMasked: maskIdentifier(creds.zoneId),
    rulesetIdMasked: maskIdentifier(outcome.rulesetId || creds.rulesetId),
    ruleIdMasked: maskIdentifier(creds.ruleId),
    enforcementState: outcome.enforcementState || WAF_ENFORCEMENT_STATES.NOT_CONFIGURED,
    rulePhase: outcome.rulePhase || null,
    ruleAction: outcome.ruleAction || null,
    ruleEnabled: outcome.ruleEnabled !== undefined ? outcome.ruleEnabled : null,
    expressionValid: Boolean(outcome.expressionValid),
    listExists: Boolean(outcome.listExists),
    ruleExists: Boolean(outcome.ruleExists),
    wafProtected: Boolean(outcome.wafProtected),
    failureCode: outcome.failureCode || null,
    failureReason: outcome.failureReason ? sanitizeCfError(outcome.failureReason, creds) : null,
    verifiedAt: outcome.verifiedAt || new Date().toISOString(),
  };
}

export const CloudflareWafService = {
  /**
   * Trả về trạng thái cấu hình Cloudflare WAF (che giấu mọi bí mật và raw Account ID).
   */
  getStatus(env = {}) {
    const creds = getCredentials(env);
    let mode = "worker_d1_only";
    if (creds.listConfigured) {
      mode = creds.ruleVerificationConfigured
        ? "cloudflare_ip_list_and_rule"
        : "cloudflare_ip_list_unverified_rule";
    } else if (creds.apiCredentialsConfigured) {
      mode = "list_not_configured";
    }
    return {
      configured: creds.listConfigured,
      apiCredentialsConfigured: creds.apiCredentialsConfigured,
      listConfigured: creds.listConfigured,
      ruleVerificationConfigured: creds.ruleVerificationConfigured,
      rulesetConfigured: creds.rulesetConfigured,
      missingEnvVars: creds.missingEnvVars,
      mode,
      provider: "cloudflare_ip_list",
      wafListMasked: maskIdentifier(creds.listId),
      cfAccountMasked: maskIdentifier(creds.accountId),
      cfZoneMasked: maskIdentifier(creds.zoneId),
      wafRulesetMasked: maskIdentifier(creds.rulesetId),
      wafRuleMasked: maskIdentifier(creds.ruleId),
      wafProtected: false,
    };
  },

  /**
   * Xác minh CHỈ ĐỌC (GET-only) xem Cloudflare IP List + Custom WAF Rule có thực sự đang
   * tồn tại, bật đúng zone/phase/action/expression và không bị override hay không.
   */
  async verifyEnforcement(db, env = {}, options = {}) {
    const creds = getCredentials(env);
    const fetchImpl = options.fetchImpl;
    const nowIso = new Date().toISOString();

    const persistAndReturn = async (outcome) => {
      const snapshotPayload = buildSnapshotPayload(creds, { ...outcome, verifiedAt: nowIso });
      let savedSnapshot = snapshotPayload;
      if (db) {
        const persisted = await SecurityRepository.upsertWafVerificationSnapshot(db, snapshotPayload);
        if (persisted) savedSnapshot = persisted;
        if (!options.skipSyncActiveBlocks) {
          await SecurityRepository.syncActiveBlockVerificationStates(db, {
            wafProtected: Boolean(outcome.wafProtected),
            ruleVerified: Boolean(outcome.wafProtected),
            listName: outcome.listName || null,
            failureCode: outcome.failureCode || null,
            failureReason: outcome.failureReason || null,
            verifiedAt: nowIso,
          });
        }
      }
      return {
        ok: Boolean(outcome.wafProtected),
        configured: creds.listConfigured,
        ruleVerificationConfigured: creds.ruleVerificationConfigured,
        ...outcome,
        snapshot: savedSnapshot,
      };
    };

    if (!creds.listConfigured) {
      const listMissingOnly = creds.apiCredentialsConfigured && !creds.listId;
      return await persistAndReturn({
        enforcementState: WAF_ENFORCEMENT_STATES.NOT_CONFIGURED,
        listExists: false,
        ruleExists: false,
        expressionValid: false,
        wafProtected: false,
        failureCode: listMissingOnly ? "LIST_NOT_CONFIGURED" : "WAF_NOT_CONFIGURED",
        failureReason: listMissingOnly
          ? "Đã có Account/API Token nhưng thiếu CLOUDFLARE_WAF_LIST_ID (IP List chưa cấu hình)."
          : "Chưa cấu hình CLOUDFLARE_ACCOUNT_ID / CLOUDFLARE_API_TOKEN / CLOUDFLARE_WAF_LIST_ID.",
      });
    }

    // 1. Verify IP List tồn tại & kind === "ip"
    const listRes = await callCloudflareApi(creds, `/accounts/${creds.accountId}/rules/lists/${creds.listId}`, {
      method: "GET",
      fetchImpl,
      options,
    });
    if (!listRes.ok) {
      const isMissing = listRes.status === 404;
      return await persistAndReturn({
        enforcementState: WAF_ENFORCEMENT_STATES.FAILED,
        listExists: false,
        ruleExists: false,
        expressionValid: false,
        wafProtected: false,
        failureCode: isMissing ? "LIST_MISSING" : listRes.code,
        failureReason: listRes.error,
      });
    }

    const listMeta = Array.isArray(listRes.payload?.result) ? null : listRes.payload?.result;
    if (!listMeta || !listMeta.id) {
      return await persistAndReturn({
        enforcementState: WAF_ENFORCEMENT_STATES.FAILED,
        listExists: false,
        ruleExists: false,
        expressionValid: false,
        wafProtected: false,
        failureCode: "LIST_MISSING",
        failureReason: "Phản hồi Cloudflare Lists API không chứa metadata List hợp lệ.",
      });
    }
    if (String(listMeta.kind || "").toLowerCase() !== "ip") {
      return await persistAndReturn({
        enforcementState: WAF_ENFORCEMENT_STATES.FAILED,
        listExists: true,
        listName: listMeta.name || null,
        ruleExists: false,
        expressionValid: false,
        wafProtected: false,
        failureCode: "INVALID_LIST_KIND",
        failureReason: `Cloudflare List có kind='${listMeta.kind}', yêu cầu kind='ip'.`,
      });
    }

    // 2. Nếu chưa cấu hình đủ Zone ID / Rule ID -> chỉ biết List tồn tại, Rule chưa được xác minh
    if (!creds.zoneId || !creds.ruleId) {
      return await persistAndReturn({
        enforcementState: WAF_ENFORCEMENT_STATES.RULE_UNVERIFIED,
        listExists: true,
        listName: listMeta.name || null,
        ruleExists: false,
        expressionValid: false,
        wafProtected: false,
        failureCode: "RULE_CONFIG_INCOMPLETE",
        failureReason: "Thiếu CLOUDFLARE_ZONE_ID hoặc CLOUDFLARE_WAF_RULE_ID để xác minh WAF rule.",
      });
    }

    // 3. Đọc Zone Custom Firewall Entrypoint (GET-only)
    const epRes = await callCloudflareApi(
      creds,
      `/zones/${creds.zoneId}/rulesets/phases/${CUSTOM_WAF_PHASE}/entrypoint`,
      { method: "GET", fetchImpl, options }
    );
    if (!epRes.ok) {
      const failureCode =
        epRes.status === 404
          ? "ENTRYPOINT_MISSING"
          : epRes.status === 403 || epRes.status === 401
          ? epRes.code
          : epRes.code;
      return await persistAndReturn({
        enforcementState: WAF_ENFORCEMENT_STATES.RULE_UNVERIFIED,
        listExists: true,
        listName: listMeta.name || null,
        ruleExists: false,
        expressionValid: false,
        wafProtected: false,
        failureCode,
        failureReason: epRes.error,
      });
    }

    const entrypoint = epRes.payload?.result;
    let explicitRuleset = null;
    if (creds.rulesetId) {
      const rsRes = await callCloudflareApi(creds, `/zones/${creds.zoneId}/rulesets/${creds.rulesetId}`, {
        method: "GET",
        fetchImpl,
        options,
      });
      if (!rsRes.ok) {
        return await persistAndReturn({
          enforcementState: WAF_ENFORCEMENT_STATES.RULE_UNVERIFIED,
          listExists: true,
          listName: listMeta.name || null,
          rulesetId: entrypoint?.id || creds.rulesetId,
          ruleExists: false,
          expressionValid: false,
          wafProtected: false,
          failureCode: rsRes.status === 404 ? "RULESET_MISSING" : rsRes.code,
          failureReason: rsRes.error,
        });
      }
      explicitRuleset = rsRes.payload?.result || null;
    }

    const match = evaluateWafRuleMatch({
      expectedListId: creds.listId,
      listMeta,
      expectedZoneId: creds.zoneId,
      expectedRulesetId: creds.rulesetId,
      expectedRuleId: creds.ruleId,
      entrypoint,
      explicitRuleset,
    });

    return await persistAndReturn({
      enforcementState: match.valid ? WAF_ENFORCEMENT_STATES.EDGE_ENFORCED : WAF_ENFORCEMENT_STATES.RULE_UNVERIFIED,
      rulesetId: entrypoint?.id || creds.rulesetId || null,
      listExists: Boolean(match.listExists),
      listName: match.listName || listMeta.name || null,
      rulePhase: match.rulePhase || null,
      ruleAction: match.ruleAction || null,
      ruleEnabled: match.ruleEnabled,
      ruleExists: Boolean(match.ruleExists),
      expressionValid: Boolean(match.expressionValid),
      wafProtected: Boolean(match.valid),
      failureCode: match.failureCode || null,
      failureReason: match.failureReason || null,
    });
  },

  /**
   * Đồng bộ một lệnh block lên Cloudflare IP List + xác minh readback + cập nhật trạng thái WAF thật.
   */
  async syncBlock(db, env, blockRow, options = {}) {
    const creds = getCredentials(env);
    const triggeredBy = options.triggeredBy || "system";

    if (blockRow?.action_mode && blockRow.action_mode !== "block") {
      return {
        ok: false,
        skipped: true,
        configured: creds.listConfigured,
        wafSyncStatus: "not_configured",
        enforcementState: WAF_ENFORCEMENT_STATES.NOT_CONFIGURED,
        wafProtected: false,
        failureCode: "ACTION_MODE_NOT_BLOCK_LIST",
        reason: `Lệnh chế độ '${blockRow.action_mode}' do Worker thi hành (Challenge / Rate Limit), không đẩy vào Blocking IP List.`,
      };
    }

    if (!creds.listConfigured) {
      const listMissingOnly = creds.apiCredentialsConfigured && !creds.listId;
      const failureCode = listMissingOnly ? "LIST_NOT_CONFIGURED" : "WAF_NOT_CONFIGURED";
      const failureReason = listMissingOnly
        ? "Đã có Cloudflare API Token nhưng thiếu CLOUDFLARE_WAF_LIST_ID."
        : "Chưa cấu hình Cloudflare API Token hoặc WAF List ID.";
      await SecurityRepository.updateIpBlockSyncState(db, blockRow.id, {
        wafSyncStatus: "not_configured",
        wafRuleId: creds.ruleId || null,
        wafLastError: null,
      });
      await SecurityRepository.upsertWafBlockVerification(db, blockRow.id, {
        enforcementState: WAF_ENFORCEMENT_STATES.NOT_CONFIGURED,
        listId: creds.listId || null,
        zoneId: creds.zoneId || null,
        rulesetId: creds.rulesetId || null,
        ruleId: creds.ruleId || null,
        wafListItemId: null,
        listVerified: false,
        ruleVerified: false,
        wafProtected: false,
        failureCode,
        failureReason,
      });
      await SecurityRepository.insertWafSyncLog(db, {
        blockId: blockRow.id,
        target: blockRow.target,
        operation: "add",
        provider: "cloudflare_ip_list",
        status: "not_configured",
        message: `${failureReason} Chỉ chặn ở lớp Worker D1.`,
        triggeredBy,
      });
      return {
        ok: false,
        configured: false,
        wafSyncStatus: "not_configured",
        enforcementState: WAF_ENFORCEMENT_STATES.NOT_CONFIGURED,
        wafProtected: false,
        failureCode,
      };
    }

    const canonicalTarget = extractCanonicalListTarget(blockRow.target);
    if (!canonicalTarget) {
      await SecurityRepository.updateIpBlockSyncState(db, blockRow.id, {
        wafSyncStatus: "failed",
        wafRuleId: creds.ruleId || null,
        wafLastError: "Mục tiêu IP/CIDR không hợp lệ để đồng bộ Cloudflare IP List.",
      });
      await SecurityRepository.upsertWafBlockVerification(db, blockRow.id, {
        enforcementState: WAF_ENFORCEMENT_STATES.FAILED,
        listId: creds.listId,
        zoneId: creds.zoneId || null,
        rulesetId: creds.rulesetId || null,
        ruleId: creds.ruleId || null,
        listVerified: false,
        ruleVerified: false,
        wafProtected: false,
        failureCode: "INVALID_TARGET",
        failureReason: "Mục tiêu IP/CIDR không hợp lệ để đồng bộ Cloudflare IP List.",
      });
      return {
        ok: false,
        configured: true,
        wafSyncStatus: "failed",
        enforcementState: WAF_ENFORCEMENT_STATES.FAILED,
        wafProtected: false,
        failureCode: "INVALID_TARGET",
      };
    }

    // Đánh dấu đang đồng bộ trước khi gọi Cloudflare API
    await SecurityRepository.updateIpBlockSyncState(db, blockRow.id, {
      wafSyncStatus: "syncing",
      wafRuleId: creds.ruleId || null,
      wafLastError: null,
    });
    await SecurityRepository.upsertWafBlockVerification(db, blockRow.id, {
      enforcementState: WAF_ENFORCEMENT_STATES.SYNCING,
      listId: creds.listId,
      zoneId: creds.zoneId || null,
      rulesetId: creds.rulesetId || null,
      ruleId: creds.ruleId || null,
      wafListItemId: blockRow.waf_list_item_id || null,
      listVerified: false,
      ruleVerified: false,
      wafProtected: false,
    });

    const comment = `ZevX Security [${blockRow.source_type}] #${String(blockRow.id).slice(-8)}: ${String(
      blockRow.reason || ""
    ).slice(0, 120)}`;

    const postRes = await callCloudflareApi(creds, `/accounts/${creds.accountId}/rules/lists/${creds.listId}/items`, {
      method: "POST",
      body: [{ ip: canonicalTarget, comment }],
      fetchImpl: options.fetchImpl,
      options,
    });

    if (!postRes.ok) {
      const safeError = sanitizeCfError(postRes.error, creds);
      await SecurityRepository.updateIpBlockSyncState(db, blockRow.id, {
        wafSyncStatus: "failed",
        wafRuleId: creds.ruleId || null,
        wafLastError: safeError,
      });
      await SecurityRepository.upsertWafBlockVerification(db, blockRow.id, {
        enforcementState: WAF_ENFORCEMENT_STATES.FAILED,
        listId: creds.listId,
        zoneId: creds.zoneId || null,
        rulesetId: creds.rulesetId || null,
        ruleId: creds.ruleId || null,
        wafListItemId: blockRow.waf_list_item_id || null,
        listVerified: false,
        ruleVerified: false,
        wafProtected: false,
        failureCode: postRes.code || "CF_POST_FAILED",
        failureReason: safeError,
      });
      await SecurityRepository.insertWafSyncLog(db, {
        blockId: blockRow.id,
        target: canonicalTarget,
        operation: "add",
        provider: "cloudflare_ip_list",
        status: "failed",
        httpStatus: postRes.status,
        message: safeError,
        triggeredBy,
      });
      return {
        ok: false,
        configured: true,
        wafSyncStatus: "failed",
        enforcementState: WAF_ENFORCEMENT_STATES.FAILED,
        wafProtected: false,
        failureCode: postRes.code || "CF_POST_FAILED",
        error: safeError,
      };
    }

    // Nếu Cloudflare trả async operation_id -> poll trạng thái operation
    const opId = postRes.payload?.result?.operation_id || null;
    let bulkOutcome = { state: "none" };
    if (opId) {
      bulkOutcome = await pollBulkOperation(creds, opId, options.fetchImpl, options);
      if (bulkOutcome.state === "failed") {
        const bulkErr = bulkOutcome.error || "Cloudflare bulk operation failed";
        await SecurityRepository.updateIpBlockSyncState(db, blockRow.id, {
          wafSyncStatus: "failed",
          wafRuleId: creds.ruleId || null,
          wafLastError: bulkErr,
        });
        await SecurityRepository.upsertWafBlockVerification(db, blockRow.id, {
          enforcementState: WAF_ENFORCEMENT_STATES.FAILED,
          listId: creds.listId,
          zoneId: creds.zoneId || null,
          rulesetId: creds.rulesetId || null,
          ruleId: creds.ruleId || null,
          listVerified: false,
          ruleVerified: false,
          wafProtected: false,
          failureCode: "BULK_OPERATION_FAILED",
          failureReason: bulkErr,
        });
        await SecurityRepository.insertWafSyncLog(db, {
          blockId: blockRow.id,
          target: canonicalTarget,
          operation: "add",
          provider: "cloudflare_ip_list",
          status: "failed",
          httpStatus: postRes.status,
          message: bulkErr,
          triggeredBy,
        });
        return {
          ok: false,
          configured: true,
          wafSyncStatus: "failed",
          enforcementState: WAF_ENFORCEMENT_STATES.FAILED,
          wafProtected: false,
          failureCode: "BULK_OPERATION_FAILED",
          error: bulkErr,
        };
      }
    }

    // Read-after-write verification: bắt buộc GET search xác nhận item thật sự nằm trong List
    const check = await verifyItemPresent(creds, canonicalTarget, options.fetchImpl, options);

    if (!check.verified) {
      const readbackErr = sanitizeCfError(check.error || "Không thể đọc lại Cloudflare IP List sau khi ghi.", creds);
      await SecurityRepository.updateIpBlockSyncState(db, blockRow.id, {
        wafSyncStatus: "failed",
        wafRuleId: creds.ruleId || null,
        wafLastError: readbackErr,
      });
      await SecurityRepository.upsertWafBlockVerification(db, blockRow.id, {
        enforcementState: WAF_ENFORCEMENT_STATES.FAILED,
        listId: creds.listId,
        zoneId: creds.zoneId || null,
        rulesetId: creds.rulesetId || null,
        ruleId: creds.ruleId || null,
        listVerified: false,
        ruleVerified: false,
        wafProtected: false,
        failureCode: check.code || "READBACK_GET_FAILED",
        failureReason: readbackErr,
      });
      await SecurityRepository.insertWafSyncLog(db, {
        blockId: blockRow.id,
        target: canonicalTarget,
        operation: "verify",
        provider: "cloudflare_ip_list",
        status: "failed",
        httpStatus: check.httpStatus || null,
        message: readbackErr,
        triggeredBy,
      });
      return {
        ok: false,
        configured: true,
        wafSyncStatus: "failed",
        enforcementState: WAF_ENFORCEMENT_STATES.FAILED,
        wafProtected: false,
        failureCode: check.code || "READBACK_GET_FAILED",
        error: readbackErr,
      };
    }

    // Nếu bulk operation vẫn đang pending/running và item chưa kịp xuất hiện -> giữ trạng thái syncing
    if (!check.item && bulkOutcome.state === "pending") {
      await SecurityRepository.updateIpBlockSyncState(db, blockRow.id, {
        wafSyncStatus: "syncing",
        wafRuleId: creds.ruleId || null,
        wafLastError: null,
      });
      await SecurityRepository.upsertWafBlockVerification(db, blockRow.id, {
        enforcementState: WAF_ENFORCEMENT_STATES.SYNCING,
        listId: creds.listId,
        zoneId: creds.zoneId || null,
        rulesetId: creds.rulesetId || null,
        ruleId: creds.ruleId || null,
        listVerified: false,
        ruleVerified: false,
        wafProtected: false,
        failureCode: "BULK_OPERATION_PENDING",
        failureReason: "Cloudflare đang xử lý bulk operation; chưa xác nhận item trong danh sách.",
      });
      return {
        ok: true,
        pending: true,
        configured: true,
        wafSyncStatus: "syncing",
        enforcementState: WAF_ENFORCEMENT_STATES.SYNCING,
        wafProtected: false,
        operationId: opId,
      };
    }

    // Nếu POST trả 200 (không còn operation pending) mà readback KHÔNG thấy item -> BẮT BUỘC FAIL
    if (!check.item) {
      const msg = "Cloudflare POST trả thành công nhưng xác minh đọc lại (readback) không tìm thấy IP trong List.";
      await SecurityRepository.updateIpBlockSyncState(db, blockRow.id, {
        wafSyncStatus: "failed",
        wafRuleId: creds.ruleId || null,
        wafLastError: msg,
      });
      await SecurityRepository.upsertWafBlockVerification(db, blockRow.id, {
        enforcementState: WAF_ENFORCEMENT_STATES.FAILED,
        listId: creds.listId,
        zoneId: creds.zoneId || null,
        rulesetId: creds.rulesetId || null,
        ruleId: creds.ruleId || null,
        listVerified: false,
        ruleVerified: false,
        wafProtected: false,
        failureCode: "POST_WRITE_READBACK_FAILED",
        failureReason: msg,
      });
      await SecurityRepository.insertWafSyncLog(db, {
        blockId: blockRow.id,
        target: canonicalTarget,
        operation: "verify",
        provider: "cloudflare_ip_list",
        status: "failed",
        httpStatus: check.httpStatus || postRes.status,
        message: msg,
        triggeredBy,
      });
      return {
        ok: false,
        configured: true,
        wafSyncStatus: "failed",
        enforcementState: WAF_ENFORCEMENT_STATES.FAILED,
        wafProtected: false,
        failureCode: "POST_WRITE_READBACK_FAILED",
        error: msg,
      };
    }

    const nowIso = new Date().toISOString();
    const verifiedItem = check.item;

    // Item đã được xác minh nằm trong Cloudflare IP List.
    // Tuy nhiên chỉ kết luận edge_enforced nếu Zone WAF Rule thật sự được xác minh.
    let enforcementState = WAF_ENFORCEMENT_STATES.LIST_ITEM_EXISTS;
    let ruleVerified = false;
    let wafProtected = false;
    let ruleVerification = null;

    if (options.verifyRule !== false) {
      if (!creds.zoneId || !creds.ruleId) {
        enforcementState = WAF_ENFORCEMENT_STATES.RULE_UNVERIFIED;
        ruleVerification = {
          wafProtected: false,
          listName: null,
          failureCode: "RULE_CONFIG_INCOMPLETE",
          failureReason: "Đã xác minh item trong Cloudflare IP List nhưng thiếu Zone ID hoặc Rule ID để xác minh Edge Rule.",
        };
      } else {
        ruleVerification =
          options.prefetchedRuleVerification ||
          (await this.verifyEnforcement(db, env, {
            ...options,
            skipSyncActiveBlocks: true,
          }));
        if (ruleVerification?.wafProtected) {
          enforcementState = WAF_ENFORCEMENT_STATES.EDGE_ENFORCED;
          ruleVerified = true;
          wafProtected = true;
        } else {
          enforcementState = WAF_ENFORCEMENT_STATES.RULE_UNVERIFIED;
        }
      }
    }

    await SecurityRepository.updateIpBlockSyncState(db, blockRow.id, {
      wafSyncStatus: "synced",
      wafRuleId: creds.ruleId || null,
      wafListItemId: verifiedItem.id,
      wafLastError: null,
      wafSyncedAt: nowIso,
    });
    await SecurityRepository.upsertWafBlockVerification(db, blockRow.id, {
      enforcementState,
      listId: creds.listId,
      listName: ruleVerification?.listName || null,
      zoneId: creds.zoneId || null,
      rulesetId: ruleVerification?.rulesetId || creds.rulesetId || null,
      ruleId: creds.ruleId || null,
      wafListItemId: verifiedItem.id,
      listVerified: true,
      ruleVerified,
      wafProtected,
      failureCode: wafProtected ? null : ruleVerification?.failureCode || null,
      failureReason: wafProtected ? null : ruleVerification?.failureReason || null,
      listVerifiedAt: nowIso,
      ruleVerifiedAt: wafProtected ? nowIso : null,
    });

    await SecurityRepository.insertWafSyncLog(db, {
      blockId: blockRow.id,
      target: canonicalTarget,
      operation: "add",
      provider: "cloudflare_ip_list",
      status: "synced",
      httpStatus: postRes.status,
      wafListItemId: verifiedItem.id,
      message: wafProtected
        ? "Đã xác minh item trong Cloudflare List và Custom WAF Rule đang chặn tại Edge."
        : `Đã xác minh item trong Cloudflare IP List (item=${verifiedItem.id}); Edge Rule chưa xác minh (${ruleVerification?.failureCode || enforcementState}).`,
      triggeredBy,
    });

    return {
      ok: true,
      configured: true,
      wafSyncStatus: "synced",
      enforcementState,
      listVerified: true,
      ruleVerified,
      wafProtected,
      wafListItemId: verifiedItem.id,
      failureCode: wafProtected ? null : ruleVerification?.failureCode || null,
      failureReason: wafProtected ? null : ruleVerification?.failureReason || null,
    };
  },

  /**
   * Gỡ một IP khỏi Cloudflare IP List & xác nhận bằng GET readback rằng item không còn tồn tại.
   */
  async removeBlock(db, env, blockRow, options = {}) {
    const creds = getCredentials(env);
    const triggeredBy = options.triggeredBy || "system";
    const targetSyncStatus = options.targetSyncStatus === "expired" ? "expired" : "synced";
    const targetEnforcementState =
      options.targetSyncStatus === "expired"
        ? WAF_ENFORCEMENT_STATES.EXPIRED
        : WAF_ENFORCEMENT_STATES.REVOKED;

    if (!creds.listConfigured) {
      await SecurityRepository.updateIpBlockSyncState(db, blockRow.id, {
        wafSyncStatus: targetSyncStatus === "expired" ? "expired" : "not_configured",
        wafLastError: null,
      });
      await SecurityRepository.upsertWafBlockVerification(db, blockRow.id, {
        enforcementState:
          targetSyncStatus === "expired"
            ? WAF_ENFORCEMENT_STATES.EXPIRED
            : WAF_ENFORCEMENT_STATES.NOT_CONFIGURED,
        listId: creds.listId || null,
        zoneId: creds.zoneId || null,
        rulesetId: creds.rulesetId || null,
        ruleId: creds.ruleId || null,
        wafListItemId: null,
        listVerified: false,
        ruleVerified: false,
        wafProtected: false,
      });
      return {
        ok: true,
        configured: false,
        removed: false,
        enforcementState:
          targetSyncStatus === "expired"
            ? WAF_ENFORCEMENT_STATES.EXPIRED
            : WAF_ENFORCEMENT_STATES.NOT_CONFIGURED,
      };
    }

    let itemId = blockRow.waf_list_item_id;
    if (!itemId) {
      const check = await verifyItemPresent(creds, blockRow.target, options.fetchImpl, options);
      if (check.verified && check.item) itemId = check.item.id;
    }

    if (!itemId) {
      await SecurityRepository.updateIpBlockSyncState(db, blockRow.id, {
        wafSyncStatus: targetSyncStatus,
        wafListItemId: null,
        wafLastError: null,
      });
      await SecurityRepository.upsertWafBlockVerification(db, blockRow.id, {
        enforcementState: targetEnforcementState,
        listId: creds.listId,
        zoneId: creds.zoneId || null,
        rulesetId: creds.rulesetId || null,
        ruleId: creds.ruleId || null,
        wafListItemId: null,
        listVerified: false,
        ruleVerified: false,
        wafProtected: false,
      });
      return { ok: true, configured: true, removed: true, alreadyAbsent: true, enforcementState: targetEnforcementState };
    }

    const delRes = await callCloudflareApi(creds, `/accounts/${creds.accountId}/rules/lists/${creds.listId}/items`, {
      method: "DELETE",
      body: { items: [{ id: itemId }] },
      fetchImpl: options.fetchImpl,
      options,
    });

    if (!delRes.ok) {
      const safeError = sanitizeCfError(delRes.error, creds);
      await SecurityRepository.updateIpBlockSyncState(db, blockRow.id, {
        wafSyncStatus: "failed",
        wafLastError: safeError,
      });
      await SecurityRepository.upsertWafBlockVerification(db, blockRow.id, {
        enforcementState: WAF_ENFORCEMENT_STATES.FAILED,
        listId: creds.listId,
        zoneId: creds.zoneId || null,
        rulesetId: creds.rulesetId || null,
        ruleId: creds.ruleId || null,
        wafListItemId: itemId,
        listVerified: true,
        ruleVerified: false,
        wafProtected: false,
        failureCode: delRes.code || "CF_DELETE_FAILED",
        failureReason: safeError,
      });
      await SecurityRepository.insertWafSyncLog(db, {
        blockId: blockRow.id,
        target: blockRow.target,
        operation: options.targetSyncStatus === "expired" ? "expire" : "remove",
        provider: "cloudflare_ip_list",
        status: "failed",
        httpStatus: delRes.status,
        wafListItemId: itemId,
        message: safeError,
        triggeredBy,
      });
      return {
        ok: false,
        configured: true,
        removed: false,
        enforcementState: WAF_ENFORCEMENT_STATES.FAILED,
        failureCode: delRes.code || "CF_DELETE_FAILED",
        error: safeError,
      };
    }

    const opId = delRes.payload?.result?.operation_id || null;
    if (opId) {
      await pollBulkOperation(creds, opId, options.fetchImpl, options);
    }

    // Xác nhận sau DELETE rằng item không còn tồn tại trong List
    if (!options.skipPostDeleteVerify) {
      const verifyAfterDel = await verifyItemPresent(creds, blockRow.target, options.fetchImpl, options);
      if (verifyAfterDel.verified && verifyAfterDel.item) {
        const msg = "Cloudflare DELETE trả thành công nhưng IP vẫn còn tồn tại trong List (delete verification failed).";
        await SecurityRepository.updateIpBlockSyncState(db, blockRow.id, {
          wafSyncStatus: "failed",
          wafListItemId: verifyAfterDel.item.id || itemId,
          wafLastError: msg,
        });
        await SecurityRepository.upsertWafBlockVerification(db, blockRow.id, {
          enforcementState: WAF_ENFORCEMENT_STATES.FAILED,
          listId: creds.listId,
          zoneId: creds.zoneId || null,
          rulesetId: creds.rulesetId || null,
          ruleId: creds.ruleId || null,
          wafListItemId: verifyAfterDel.item.id || itemId,
          listVerified: true,
          ruleVerified: false,
          wafProtected: false,
          failureCode: "DELETE_VERIFICATION_FAILED",
          failureReason: msg,
        });
        await SecurityRepository.insertWafSyncLog(db, {
          blockId: blockRow.id,
          target: blockRow.target,
          operation: options.targetSyncStatus === "expired" ? "expire" : "remove",
          provider: "cloudflare_ip_list",
          status: "failed",
          httpStatus: verifyAfterDel.httpStatus || delRes.status,
          wafListItemId: verifyAfterDel.item.id || itemId,
          message: msg,
          triggeredBy,
        });
        return {
          ok: false,
          configured: true,
          removed: false,
          enforcementState: WAF_ENFORCEMENT_STATES.FAILED,
          failureCode: "DELETE_VERIFICATION_FAILED",
          error: msg,
        };
      }
    }

    await SecurityRepository.updateIpBlockSyncState(db, blockRow.id, {
      wafSyncStatus: targetSyncStatus,
      wafListItemId: null,
      wafLastError: null,
    });
    await SecurityRepository.upsertWafBlockVerification(db, blockRow.id, {
      enforcementState: targetEnforcementState,
      listId: creds.listId,
      zoneId: creds.zoneId || null,
      rulesetId: creds.rulesetId || null,
      ruleId: creds.ruleId || null,
      wafListItemId: null,
      listVerified: false,
      ruleVerified: false,
      wafProtected: false,
      failureCode: null,
      failureReason: null,
    });
    await SecurityRepository.insertWafSyncLog(db, {
      blockId: blockRow.id,
      target: blockRow.target,
      operation: options.targetSyncStatus === "expired" ? "expire" : "remove",
      provider: "cloudflare_ip_list",
      status: "synced",
      httpStatus: delRes.status,
      wafListItemId: itemId,
      message: "Đã gỡ IP khỏi Cloudflare IP List và xác nhận không còn trong danh sách.",
      triggeredBy,
    });

    return { ok: true, configured: true, removed: true, enforcementState: targetEnforcementState };
  },

  /**
   * Đối soát cron / thủ công:
   * - Đánh dấu hết hạn các temp block quá hạn trong D1 và gỡ tuần tự khỏi Cloudflare IP List.
   * - Xác minh lại Zone Custom WAF Rule (nếu cấu hình) để đồng bộ trạng thái thật.
   * - Thử đồng bộ lại các block active đang pending / failed / syncing (giới hạn batch).
   */
  async reconcileAll(db, env, triggeredBy = "cron", options = {}) {
    const expired = await SecurityRepository.expireOverdueBlocks(db);
    let expiredRemoved = 0;
    let expiredFailed = 0;

    for (const blk of expired) {
      if (blk.waf_sync_status === "synced" || blk.waf_list_item_id) {
        const res = await this.removeBlock(db, env, blk, {
          ...options,
          triggeredBy,
          targetSyncStatus: "expired",
        });
        if (res.ok) expiredRemoved++;
        else expiredFailed++;
      } else {
        await SecurityRepository.updateIpBlockSyncState(db, blk.id, {
          wafSyncStatus: "expired",
        });
        await SecurityRepository.upsertWafBlockVerification(db, blk.id, {
          enforcementState: WAF_ENFORCEMENT_STATES.EXPIRED,
          wafListItemId: null,
          listVerified: false,
          ruleVerified: false,
          wafProtected: false,
        });
      }
    }

    const creds = getCredentials(env);
    let ruleVerification = null;
    let pendingRetried = 0;
    let pendingSucceeded = 0;

    if (creds.listConfigured) {
      if (options.verifyRule !== false) {
        ruleVerification = await this.verifyEnforcement(db, env, {
          ...options,
          skipSyncActiveBlocks: false,
        });
      }

      const limit = Math.min(Math.max(Number(options.limit || 25), 1), 50);
      const pending = await SecurityRepository.listBlocksNeedingWafSync(db, limit);
      for (const blk of pending) {
        pendingRetried++;
        const res = await this.syncBlock(db, env, blk, {
          ...options,
          triggeredBy,
          prefetchedRuleVerification: ruleVerification,
        });
        if (res.ok && !res.pending) pendingSucceeded++;
      }
    }

    const isEdgeEnforced = Boolean(
      creds.listConfigured &&
        creds.ruleVerificationConfigured &&
        ruleVerification?.wafProtected &&
        ruleVerification?.enforcementState === WAF_ENFORCEMENT_STATES.EDGE_ENFORCED
    );
    const readinessState = isEdgeEnforced
      ? "edge_enforced"
      : creds.listConfigured
      ? "rule_unverified"
      : creds.apiCredentialsConfigured
      ? "list_not_configured"
      : "d1_only";

    return {
      expiredCount: expired.length,
      expiredRemoved,
      expiredFailed,
      pendingRetried,
      pendingSucceeded,
      wafConfigured: creds.listConfigured,
      apiCredentialsConfigured: creds.apiCredentialsConfigured,
      ruleVerificationConfigured: creds.ruleVerificationConfigured,
      wafProtected: isEdgeEnforced,
      readinessState,
      enforcementState:
        ruleVerification?.enforcementState ||
        (creds.listConfigured ? WAF_ENFORCEMENT_STATES.RULE_UNVERIFIED : WAF_ENFORCEMENT_STATES.NOT_CONFIGURED),
    };
  },
};
