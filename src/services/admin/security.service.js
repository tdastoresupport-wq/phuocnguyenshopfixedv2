/**
 * Nghiệp vụ điều hành ZevX Security Center (Admin / Super Admin Security Operations).
 *
 * Bảo đảm:
 * - Mọi thao tác đọc chi tiết, tạo/thu hồi IP block, chỉnh sửa policy và đồng bộ WAF
 *   đều chỉ dành cho `super_admin` (kiểm tra kép ở API router + Service).
 * - Bảo vệ chống tự khóa quản trị viên (Self-lockout guard), bảo vệ chống chặn trùng Allowlist,
 *   xác nhận 2 bước với block Vĩnh viễn / CIDR, lý do bắt buộc & Audit Log đầy đủ.
 */

import { SECURITY_BLOCK_STATUS, SecurityRepository } from "../../db/security.repository.js";
import { CloudflareWafService } from "../security/cloudflare-waf.service.js";
import { evaluateIpRisk } from "../security/risk-engine.service.js";
import { invalidateEdgeSecurityCache } from "../security/edge-enforcement.service.js";
import { ChallengeService } from "../security/challenge.service.js";
import { RateLimitService } from "../security/rate-limit.service.js";
import { canonicalizeIp, cidrsOverlap, ipMatchesTarget, parseTargetIpOrCidr } from "../../lib/ip-utils.js";
import { logAdminAction } from "../../lib/audit.js";
import { writeSecurityEvent } from "../../lib/security-defense.js";
import { AppError, ConflictError, ForbiddenError, NotFoundError, ServiceUnavailableError } from "../../lib/errors.js";

function BadRequestError(message, code = "BAD_REQUEST") {
  return new AppError(message, 400, code);
}

const VALID_REVIEW_STATUSES = new Set([
  "new",
  "investigating",
  "confirmed_malicious",
  "false_positive",
  "resolved",
]);

function resolveSecurityDb(env) {
  if (env && Object.prototype.hasOwnProperty.call(env, "SECURITY_DB") && env.SECURITY_DB !== undefined) {
    if (env.SECURITY_DB && typeof env.SECURITY_DB.prepare === "function") {
      return env.SECURITY_DB;
    }
    throw new ServiceUnavailableError(
      "Binding cơ sở dữ liệu SECURITY_DB không hợp lệ.",
      "SECURITY_ENFORCEMENT_UNAVAILABLE"
    );
  }
  if (env?.DB && typeof env.DB.prepare === "function") {
    return env.DB;
  }
  throw new ServiceUnavailableError(
    "Không có kết nối cơ sở dữ liệu hợp lệ cho Security Center.",
    "SECURITY_ENFORCEMENT_UNAVAILABLE"
  );
}

function unwrapActiveBlockLookup(lookup) {
  if (!lookup || typeof lookup !== "object") {
    throw new ServiceUnavailableError(
      "Không thể xác minh trạng thái chặn IP.",
      "SECURITY_ENFORCEMENT_UNAVAILABLE"
    );
  }
  if (lookup.status === SECURITY_BLOCK_STATUS.UNVERIFIABLE) {
    throw new ServiceUnavailableError(
      "Không thể xác minh trạng thái chặn IP do sự cố cơ sở dữ liệu an ninh.",
      "SECURITY_ENFORCEMENT_UNAVAILABLE"
    );
  }
  if (lookup.status === SECURITY_BLOCK_STATUS.BLOCKED) {
    return lookup.block || null;
  }
  return null;
}

function assertSuperAdmin(user) {
  if (!user || user.role !== "super_admin") {
    throw new ForbiddenError("Chỉ Super Admin mới được phép truy cập và thao tác ZevX Security Center.");
  }
}

function getCallerObservedIp(request) {
  if (!request) return null;
  const raw = request.headers.get("CF-Connecting-IP");
  const parsed = canonicalizeIp(raw || "");
  return parsed ? parsed.canonical : null;
}

function pickWafCallOptions(options = {}, extra = {}) {
  return {
    fetchImpl: options.fetchImpl,
    sleepImpl: options.sleepImpl,
    timeoutMs: options.timeoutMs,
    maxRetries: options.maxRetries,
    retryBaseDelayMs: options.retryBaseDelayMs,
    maxRetryDelayMs: options.maxRetryDelayMs,
    bulkPollAttempts: options.bulkPollAttempts,
    bulkPollDelayMs: options.bulkPollDelayMs,
    verifyRule: options.verifyRule,
    skipPostDeleteVerify: options.skipPostDeleteVerify,
    ...extra,
  };
}

export const AdminSecurityService = {
  async getDashboardSummary(env, user, request, options = {}) {
    assertSuperAdmin(user);
    const secDb = resolveSecurityDb(env);
    const schema = await SecurityRepository.checkSchemaReady(secDb);
    if (schema.state === "db_error" || schema.state === "invalid_binding") {
      throw new ServiceUnavailableError(
        "Cơ sở dữ liệu Security Center tạm thời gặp sự cố kết nối.",
        "SECURITY_ENFORCEMENT_UNAVAILABLE"
      );
    }
    const policy = await SecurityRepository.getPolicy(secDb);
    const stats = await SecurityRepository.getSummary(secDb, options.windowHours || 24);
    const baseWafStatus = CloudflareWafService.getStatus(env);
    const wafVerification = await SecurityRepository.getLatestWafVerificationSnapshot(secDb);
    const snapshotMatchesConfig = Boolean(
      wafVerification &&
        baseWafStatus.ruleVerificationConfigured &&
        wafVerification.list_id_masked === baseWafStatus.wafListMasked &&
        wafVerification.zone_id_masked === baseWafStatus.cfZoneMasked &&
        wafVerification.rule_id_masked === baseWafStatus.wafRuleMasked &&
        (!baseWafStatus.wafRulesetMasked || wafVerification.ruleset_id_masked === baseWafStatus.wafRulesetMasked)
    );
    const isEdgeEnforced = Boolean(
      baseWafStatus.listConfigured &&
        baseWafStatus.ruleVerificationConfigured &&
        snapshotMatchesConfig &&
        wafVerification.waf_protected &&
        wafVerification.enforcement_state === "edge_enforced"
    );
    const effectiveEnforcementState = !baseWafStatus.listConfigured
      ? "not_configured"
      : !baseWafStatus.ruleVerificationConfigured
      ? "rule_unverified"
      : isEdgeEnforced
      ? "edge_enforced"
      : snapshotMatchesConfig
      ? wafVerification.enforcement_state
      : "rule_unverified";
    const readinessState = !baseWafStatus.apiCredentialsConfigured
      ? "d1_only"
      : !baseWafStatus.listConfigured
      ? "list_not_configured"
      : isEdgeEnforced
      ? "edge_enforced"
      : effectiveEnforcementState === "failed"
      ? "failed"
      : "rule_unverified";
    const wafStatus = {
      ...baseWafStatus,
      enforcementState: effectiveEnforcementState,
      readinessState,
      wafProtected: isEdgeEnforced,
      lastVerifiedAt: snapshotMatchesConfig ? wafVerification.verified_at || null : null,
      failureCode: !baseWafStatus.apiCredentialsConfigured
        ? "WAF_NOT_CONFIGURED"
        : !baseWafStatus.listConfigured
        ? "LIST_NOT_CONFIGURED"
        : !baseWafStatus.ruleVerificationConfigured
        ? "RULE_CONFIG_INCOMPLETE"
        : snapshotMatchesConfig
        ? wafVerification.failure_code || null
        : "RULE_VERIFICATION_PENDING",
    };
    const callerIp = getCallerObservedIp(request);

    // Tính risk score nhanh cho các top IPs trong summary
    const enrichedTopIps = [];
    for (const row of stats.topIpStats || []) {
      const recentEvents = await SecurityRepository.getRecentEventsForIp(secDb, row.ip, {
        windowMinutes: 180,
        limit: 50,
      });
      const activeBlockLookup = await SecurityRepository.findActiveBlockForIp(secDb, row.ip);
      const activeBlock = unwrapActiveBlockLookup(activeBlockLookup);
      const risk = evaluateIpRisk({ ip: row.ip, events: recentEvents, policy, activeBlock });
      enrichedTopIps.push({
        ...row,
        riskScore: risk.riskScore,
        confidence: risk.confidence,
        decision: risk.decision,
        decisionLabelVi: risk.decisionLabelVi,
        isAllowlisted: risk.isAllowlisted,
        isBlocked: Boolean(activeBlock),
        isCallerSelfIp: Boolean(callerIp && callerIp === row.ip),
      });
    }

    const challengeStatus = ChallengeService.getChallengeReadiness(env, {
      wafVerification: snapshotMatchesConfig ? wafVerification : null,
    });
    const rateLimitStatus = RateLimitService.getArchitectureStatus(env);

    return {
      schema,
      wafStatus,
      wafVerification: wafVerification || null,
      challengeStatus,
      rateLimitStatus,
      callerIp,
      policy: {
        autoBlockEnabled: Boolean(policy.auto_block_enabled),
        rateLimitThreshold: policy.rate_limit_threshold,
        challengeThreshold: policy.challenge_threshold,
        tempBlockThreshold: policy.temp_block_threshold,
        tempBlockDurationMinutes: policy.temp_block_duration_minutes,
        maxAutoBlockDurationMinutes: policy.max_auto_block_duration_minutes,
        retentionDays: policy.retention_days,
        singleProbeNeverBlocks: Boolean(policy.single_probe_never_blocks),
        allowlistCidrs: policy.allowlist_cidrs || [],
        protectedPrefixes: policy.protected_prefixes || [],
        updatedAt: policy.updated_at,
        updatedBy: policy.updated_by,
      },
      summary: {
        ...stats,
        topIpStats: enrichedTopIps,
      },
    };
  },

  async listEvents(env, user, filters = {}) {
    assertSuperAdmin(user);
    const secDb = resolveSecurityDb(env);
    return await SecurityRepository.listEvents(secDb, filters);
  },

  async getEventDetail(env, user, eventId, request) {
    assertSuperAdmin(user);
    const secDb = resolveSecurityDb(env);
    const event = await SecurityRepository.getEventById(secDb, eventId);
    if (!event) {
      throw new NotFoundError("Không tìm thấy sự kiện an ninh yêu cầu.");
    }
    let ipRisk = null;
    if (event.ip_address) {
      const policy = await SecurityRepository.getPolicy(secDb);
      const recent = await SecurityRepository.getRecentEventsForIp(secDb, event.ip_address, {
        windowMinutes: 1440,
        limit: 80,
      });
      const activeBlockLookup = await SecurityRepository.findActiveBlockForIp(secDb, event.ip_address);
      const activeBlock = unwrapActiveBlockLookup(activeBlockLookup);
      ipRisk = evaluateIpRisk({ ip: event.ip_address, events: recent, policy, activeBlock });
    }
    return {
      event,
      ipRisk,
      callerIp: getCallerObservedIp(request),
    };
  },

  async reviewEvent(env, user, eventId, body = {}) {
    assertSuperAdmin(user);
    const secDb = resolveSecurityDb(env);
    const existing = await SecurityRepository.getEventById(secDb, eventId);
    if (!existing) {
      throw new NotFoundError("Không tìm thấy sự kiện an ninh để rà soát.");
    }

    const reviewStatus = String(body.reviewStatus || body.review_status || "").trim();
    if (!VALID_REVIEW_STATUSES.has(reviewStatus)) {
      throw BadRequestError("Trạng thái rà soát không hợp lệ.", "INVALID_REVIEW_STATUS");
    }

    const disposition = body.disposition ? String(body.disposition).trim().slice(0, 120) : null;
    const notes = body.notes ? String(body.notes).trim().slice(0, 1000) : null;

    const updated = await SecurityRepository.upsertEventReview(
      secDb,
      eventId,
      { reviewStatus, disposition, notes },
      user.id
    );

    await logAdminAction(env.DB, {
      adminUserId: user.id,
      action: "security.event.review",
      resourceType: "security_event_review",
      resourceId: eventId,
      details: { reviewStatus, disposition },
    });

    return updated;
  },

  async getIpProfile(env, user, rawIp, request) {
    assertSuperAdmin(user);
    const parsed = canonicalizeIp(rawIp || "");
    if (!parsed) {
      throw BadRequestError("Địa chỉ IP không hợp lệ.", "INVALID_IP");
    }

    const secDb = resolveSecurityDb(env);
    const policy = await SecurityRepository.getPolicy(secDb);
    const events = await SecurityRepository.getRecentEventsForIp(secDb, parsed.canonical, {
      windowMinutes: 1440,
      limit: 120,
    });
    const activeBlockLookup = await SecurityRepository.findActiveBlockForIp(secDb, parsed.canonical);
    const activeBlock = unwrapActiveBlockLookup(activeBlockLookup);
    const risk = evaluateIpRisk({ ip: parsed.canonical, events, policy, activeBlock });
    const callerIp = getCallerObservedIp(request);

    return {
      ip: parsed.canonical,
      version: parsed.version,
      isCallerSelfIp: Boolean(callerIp && callerIp === parsed.canonical),
      activeBlock,
      risk,
      recentEvents: events.slice(0, 30),
    };
  },

  async listBlocks(env, user, filters = {}) {
    assertSuperAdmin(user);
    const secDb = resolveSecurityDb(env);
    const result = await SecurityRepository.listIpBlocks(secDb, filters);
    return {
      ...result,
      wafStatus: CloudflareWafService.getStatus(env),
    };
  },

  async createManualIpBlock(env, user, body = {}, request = null, ctx = null, options = {}) {
    assertSuperAdmin(user);
    const secDb = resolveSecurityDb(env);
    const schema = await SecurityRepository.checkSchemaReady(secDb);
    if (!schema.ready) {
      if (schema.state === "db_error" || schema.state === "invalid_binding") {
        throw new ServiceUnavailableError(
          "Không thể xác minh schema Security Center do sự cố cơ sở dữ liệu.",
          "SECURITY_ENFORCEMENT_UNAVAILABLE"
        );
      }
      throw BadRequestError(
        "Cơ sở dữ liệu Security Center (Migration 0024) chưa sẵn sàng. Hãy chạy migration trước khi tạo lệnh chặn.",
        "SECURITY_SCHEMA_NOT_READY"
      );
    }

    const parsedTarget = parseTargetIpOrCidr(body.target || body.ip || "");
    if (!parsedTarget) {
      throw BadRequestError(
        "IP hoặc CIDR không hợp lệ (chỉ chấp nhận IPv4 /16-/32 hoặc IPv6 /48-/128).",
        "INVALID_TARGET"
      );
    }

    const reason = String(body.reason || "").trim();
    if (reason.length < 8) {
      throw BadRequestError("Bắt buộc nhập lý do chặn tối thiểu 8 ký tự.", "INVALID_REASON");
    }

    const actionModeRaw = String(body.actionMode || body.action_mode || "block").trim().toLowerCase();
    const actionMode = ["block", "challenge", "rate_limit"].includes(actionModeRaw) ? actionModeRaw : "block";

    const durationMinutesRaw = body.durationMinutes ?? body.duration_minutes ?? null;
    let durationMinutes = null;
    if (durationMinutesRaw !== null && durationMinutesRaw !== "" && durationMinutesRaw !== "permanent") {
      const num = Number(durationMinutesRaw);
      if (!Number.isInteger(num) || num < 5 || num > 525600) {
        throw BadRequestError("Thời hạn chặn phải nằm trong khoảng 5 phút đến 365 ngày.", "INVALID_DURATION");
      }
      durationMinutes = num;
    }

    const isPermanent = durationMinutes === null;
    if (isPermanent && body.confirmPermanent !== true) {
      throw BadRequestError(
        "Chặn vĩnh viễn yêu cầu xác nhận rủi ro lần 2 (confirmPermanent = true).",
        "CONFIRM_PERMANENT_REQUIRED"
      );
    }

    if (parsedTarget.scopeType === "cidr" && body.confirmCidr !== true) {
      throw BadRequestError(
        "Chặn cả dải CIDR có thể ảnh hưởng nhiều người dùng hợp lệ; yêu cầu xác nhận (confirmCidr = true).",
        "CONFIRM_CIDR_REQUIRED"
      );
    }

    // Chống tự khóa phiên quản trị hiện tại
    const callerIp = getCallerObservedIp(request);
    if (callerIp && ipMatchesTarget(callerIp, parsedTarget.target)) {
      throw BadRequestError(
        `Không thể chặn chính IP quản trị hiện tại (${callerIp}) để tránh tự khóa khỏi Security Center.`,
        "SELF_LOCKOUT_PREVENTED"
      );
    }

    // Kiểm tra trùng allowlist (đối xứng: bao gồm tập con, tập cha hoặc trùng nhau)
    const policy = await SecurityRepository.getPolicy(secDb);
    const allowlist = policy.allowlist_cidrs || [];
    if (allowlist.some((al) => cidrsOverlap(al, parsedTarget.target))) {
      throw new ConflictError(
        "Target đang giao cắt với Allowlist tin cậy. Hãy gỡ khỏi Allowlist trước nếu thực sự muốn chặn.",
        "ALLOWLIST_CONFLICT"
      );
    }

    // Kiểm tra xem target đã có lệnh active hay chưa
    const duplicate = await SecurityRepository.findAnyActiveTargetExact(secDb, parsedTarget.target);
    if (duplicate) {
      throw new ConflictError(`Mục tiêu ${parsedTarget.target} đang có lệnh chặn hoạt động (${duplicate.id}).`, "BLOCK_ALREADY_ACTIVE");
    }

    const recentEvents =
      parsedTarget.scopeType === "ip"
        ? await SecurityRepository.getRecentEventsForIp(secDb, parsedTarget.target, { windowMinutes: 1440, limit: 80 })
        : [];
    const risk =
      parsedTarget.scopeType === "ip"
        ? evaluateIpRisk({ ip: parsedTarget.target, events: recentEvents, policy })
        : { riskScore: 0, confidence: 1.0 };

    const expiresAt = isPermanent ? null : new Date(Date.now() + durationMinutes * 60_000).toISOString();
    const wafConfigured = CloudflareWafService.getStatus(env).configured;
    const isHardBlock = actionMode === "block";

    const inserted = await SecurityRepository.insertIpBlock(secDb, {
      target: parsedTarget.target,
      scopeType: parsedTarget.scopeType,
      actionMode,
      sourceType: "manual",
      reason: reason.slice(0, 500),
      riskScore: risk.riskScore || 0,
      confidence: parsedTarget.scopeType === "ip" ? risk.confidence : 1.0,
      wafSyncStatus: isHardBlock && wafConfigured ? "pending" : "not_configured",
      createdBy: user.id,
      expiresAt,
    });

    if (isHardBlock && parsedTarget.scopeType === "ip") {
      await ChallengeService.revokeClearancesForIp(secDb, parsedTarget.target, "manual_block_created");
    }

    invalidateEdgeSecurityCache(secDb, {
      target: parsedTarget.target,
      scopeType: parsedTarget.scopeType,
    });

    // Chỉ đồng bộ lên Cloudflare Blocking IP List khi actionMode === 'block'
    const wafResult = isHardBlock
      ? await CloudflareWafService.syncBlock(
          secDb,
          env,
          inserted,
          pickWafCallOptions(options, { triggeredBy: user.id })
        )
      : {
          ok: false,
          skipped: true,
          configured: wafConfigured,
          wafSyncStatus: "not_configured",
          enforcementState: "not_configured",
          wafProtected: false,
          reason:
            actionMode === "challenge"
              ? "Thi hành tại Worker Challenge Engine (Turnstile / fail-closed 503 nếu chưa cấu hình)."
              : "Thi hành tại Worker D1 Rate Limit (cửa sổ IP + route bucket -> HTTP 429 + Retry-After).",
        };

    const refreshed = await SecurityRepository.getIpBlockById(secDb, inserted.id);

    await logAdminAction(env.DB, {
      adminUserId: user.id,
      action: "security.ip_block.create",
      resourceType: "security_block",
      resourceId: inserted.id,
      details: {
        target: parsedTarget.target,
        scopeType: parsedTarget.scopeType,
        actionMode,
        durationMinutes: durationMinutes ?? "permanent",
        wafSyncStatus: refreshed?.waf_sync_status,
      },
    });

    await writeSecurityEvent(env, ctx, request, {
      eventType: "security_ip_blocked",
      severity: "medium",
      details: {
        blockId: inserted.id,
        target: parsedTarget.target,
        scopeType: parsedTarget.scopeType,
        actorId: user.id,
        wafSyncStatus: refreshed?.waf_sync_status,
      },
    });

    return {
      block: refreshed,
      wafSync: wafResult,
    };
  },

  async revokeIpBlock(env, user, blockId, body = {}, request = null, ctx = null, options = {}) {
    assertSuperAdmin(user);
    const secDb = resolveSecurityDb(env);
    const existing = await SecurityRepository.getIpBlockById(secDb, blockId);
    if (!existing) {
      throw new NotFoundError("Không tìm thấy lệnh chặn IP cần thu hồi.");
    }
    if (existing.status !== "active") {
      throw new ConflictError(`Lệnh chặn này hiện đang ở trạng thái '${existing.status}', không thể thu hồi lại.`);
    }

    const reason = String(body.reason || body.revokeReason || "").trim();
    if (reason.length < 5) {
      throw BadRequestError("Bắt buộc nhập lý do mở chặn / thu hồi tối thiểu 5 ký tự.", "INVALID_REVOKE_REASON");
    }

    const revoked = await SecurityRepository.revokeIpBlock(secDb, blockId, {
      revokedBy: user.id,
      revokeReason: reason.slice(0, 500),
    });

    invalidateEdgeSecurityCache(secDb, {
      target: existing.target,
      scopeType: existing.scope_type,
    });

    let wafResult = { ok: true, wafSyncStatus: existing.waf_sync_status };
    if (existing.waf_sync_status === "synced" || existing.waf_list_item_id || CloudflareWafService.getStatus(env).configured) {
      wafResult = await CloudflareWafService.removeBlock(
        secDb,
        env,
        existing,
        pickWafCallOptions(options, { triggeredBy: user.id, targetSyncStatus: "synced" })
      );
    }

    const refreshed = await SecurityRepository.getIpBlockById(secDb, blockId);

    await logAdminAction(env.DB, {
      adminUserId: user.id,
      action: "security.ip_block.revoke",
      resourceType: "security_block",
      resourceId: blockId,
      details: {
        target: existing.target,
        reason: reason.slice(0, 200),
        wafSyncStatus: refreshed?.waf_sync_status,
      },
    });

    await writeSecurityEvent(env, ctx, request, {
      eventType: "security_ip_unblocked",
      severity: "low",
      details: {
        blockId,
        target: existing.target,
        actorId: user.id,
      },
    });

    return {
      block: refreshed || revoked,
      wafSync: wafResult,
    };
  },

  async syncSingleBlockWaf(env, user, blockId, options = {}) {
    assertSuperAdmin(user);
    const secDb = resolveSecurityDb(env);
    const existing = await SecurityRepository.getIpBlockById(secDb, blockId);
    if (!existing) {
      throw new NotFoundError("Không tìm thấy lệnh chặn để đồng bộ.");
    }

    const result =
      existing.status === "active"
        ? await CloudflareWafService.syncBlock(secDb, env, existing, pickWafCallOptions(options, { triggeredBy: user.id }))
        : await CloudflareWafService.removeBlock(
            secDb,
            env,
            existing,
            pickWafCallOptions(options, {
              triggeredBy: user.id,
              targetSyncStatus: existing.status === "expired" ? "expired" : "synced",
            })
          );

    const refreshed = await SecurityRepository.getIpBlockById(secDb, blockId);
    return { block: refreshed, wafSync: result };
  },

  async reconcileWaf(env, user, options = {}) {
    assertSuperAdmin(user);
    const secDb = resolveSecurityDb(env);
    const result = await CloudflareWafService.reconcileAll(secDb, env, user.id, options);
    invalidateEdgeSecurityCache(secDb, { invalidateAll: true });

    await logAdminAction(env.DB, {
      adminUserId: user.id,
      action: "security.waf.reconcile",
      resourceType: "security_waf",
      resourceId: "cloudflare_ip_list",
      details: result,
    });

    return result;
  },

  async verifyWafEnforcement(env, user, options = {}) {
    assertSuperAdmin(user);
    const secDb = resolveSecurityDb(env);
    const result = await CloudflareWafService.verifyEnforcement(secDb, env, options);

    await logAdminAction(env.DB, {
      adminUserId: user.id,
      action: "security.waf.verify",
      resourceType: "security_waf",
      resourceId: "cloudflare_custom_rule",
      details: {
        configured: result.configured,
        ruleVerificationConfigured: result.ruleVerificationConfigured,
        enforcementState: result.enforcementState,
        wafProtected: Boolean(result.wafProtected),
        listExists: Boolean(result.listExists),
        ruleExists: Boolean(result.ruleExists),
        rulePhase: result.rulePhase || null,
        ruleAction: result.ruleAction || null,
        failureCode: result.failureCode || null,
      },
    });

    return result;
  },

  async getPolicy(env, user) {
    assertSuperAdmin(user);
    const secDb = resolveSecurityDb(env);
    return await SecurityRepository.getPolicy(secDb);
  },

  async updatePolicy(env, user, body = {}, request = null, ctx = null) {
    assertSuperAdmin(user);
    const secDb = resolveSecurityDb(env);
    const schema = await SecurityRepository.checkSchemaReady(secDb);
    if (!schema.ready) {
      if (schema.state === "db_error" || schema.state === "invalid_binding") {
        throw new ServiceUnavailableError(
          "Không thể cập nhật chính sách bảo mật do sự cố cơ sở dữ liệu.",
          "SECURITY_ENFORCEMENT_UNAVAILABLE"
        );
      }
      throw BadRequestError("Bảng security_policies chưa tồn tại. Hãy chạy Migration 0024 trước.", "SECURITY_SCHEMA_NOT_READY");
    }

    const current = await SecurityRepository.getPolicy(secDb);

    const autoBlockEnabled =
      body.autoBlockEnabled !== undefined ? Boolean(body.autoBlockEnabled) : Boolean(current.auto_block_enabled);
    const singleProbeNeverBlocks =
      body.singleProbeNeverBlocks !== undefined
        ? Boolean(body.singleProbeNeverBlocks)
        : Boolean(current.single_probe_never_blocks);

    const rateLimitThreshold = Number(body.rateLimitThreshold ?? current.rate_limit_threshold);
    const challengeThreshold = Number(body.challengeThreshold ?? current.challenge_threshold);
    const tempBlockThreshold = Number(body.tempBlockThreshold ?? current.temp_block_threshold);
    const tempBlockDurationMinutes = Number(
      body.tempBlockDurationMinutes ?? current.temp_block_duration_minutes
    );
    const maxAutoBlockDurationMinutes = Number(
      body.maxAutoBlockDurationMinutes ?? current.max_auto_block_duration_minutes
    );
    const retentionDays = Number(body.retentionDays ?? current.retention_days);

    if (
      !Number.isInteger(rateLimitThreshold) ||
      !Number.isInteger(challengeThreshold) ||
      !Number.isInteger(tempBlockThreshold) ||
      rateLimitThreshold < 10 ||
      challengeThreshold < rateLimitThreshold ||
      tempBlockThreshold <= challengeThreshold ||
      tempBlockThreshold > 300
    ) {
      throw BadRequestError(
        "Ngưỡng phát hiện không hợp lệ: yêu cầu 10 <= rateLimit <= challenge < tempBlock <= 300.",
        "INVALID_THRESHOLDS"
      );
    }

    if (
      !Number.isInteger(tempBlockDurationMinutes) ||
      !Number.isInteger(maxAutoBlockDurationMinutes) ||
      tempBlockDurationMinutes < 5 ||
      tempBlockDurationMinutes > maxAutoBlockDurationMinutes ||
      maxAutoBlockDurationMinutes > 1440
    ) {
      throw BadRequestError(
        "Thời hạn tự động chặn phải từ 5 phút đến tối đa 1440 phút (24h).",
        "INVALID_AUTO_DURATION"
      );
    }

    if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 90) {
      throw BadRequestError("Thời gian lưu giữ log phải từ 1 đến 90 ngày.", "INVALID_RETENTION");
    }

    // Xác thực danh sách Allowlist IP/CIDR
    const rawAllowlist = Array.isArray(body.allowlistCidrs)
      ? body.allowlistCidrs
      : current.allowlist_cidrs || [];
    if (rawAllowlist.length > 100) {
      throw BadRequestError("Allowlist tối đa 100 mục.", "ALLOWLIST_TOO_LARGE");
    }
    const normalizedAllowlist = [];
    for (const item of rawAllowlist) {
      const cleaned = parseTargetIpOrCidr(String(item || "").trim());
      if (!cleaned) {
        throw BadRequestError(`Entry Allowlist không hợp lệ: '${item}'.`, "INVALID_ALLOWLIST_ENTRY");
      }
      if (!normalizedAllowlist.includes(cleaned.target)) {
        normalizedAllowlist.push(cleaned.target);
      }
    }

    const updated = await SecurityRepository.updatePolicy(
      secDb,
      {
        autoBlockEnabled,
        rateLimitThreshold,
        challengeThreshold,
        tempBlockThreshold,
        tempBlockDurationMinutes,
        maxAutoBlockDurationMinutes,
        retentionDays,
        allowlistCidrs: normalizedAllowlist,
        protectedPrefixes: current.protected_prefixes || [
          "/api/webhooks/",
          "/api/v1/webhooks/",
          "/api/health",
          "/api/v1/health/schema",
        ],
        singleProbeNeverBlocks,
      },
      user.id
    );

    invalidateEdgeSecurityCache(secDb, { policyUpdated: true });

    await logAdminAction(env.DB, {
      adminUserId: user.id,
      action: "security.policy.update",
      resourceType: "security_policy",
      resourceId: "default",
      details: {
        autoBlockEnabled,
        rateLimitThreshold,
        challengeThreshold,
        tempBlockThreshold,
        tempBlockDurationMinutes,
        retentionDays,
        allowlistCount: normalizedAllowlist.length,
        singleProbeNeverBlocks,
      },
    });

    await writeSecurityEvent(env, ctx, request, {
      eventType: "security_policy_updated",
      severity: "low",
      details: { actorId: user.id, tempBlockThreshold, autoBlockEnabled },
    });

    return updated;
  },

  async listWafLogs(env, user, filters = {}) {
    assertSuperAdmin(user);
    const secDb = resolveSecurityDb(env);
    return await SecurityRepository.listWafSyncLogs(secDb, filters);
  },

  async listAuditLogs(env, user, filters = {}) {
    assertSuperAdmin(user);
    return await SecurityRepository.listSecurityAuditLogs(env.DB, filters);
  },
};
