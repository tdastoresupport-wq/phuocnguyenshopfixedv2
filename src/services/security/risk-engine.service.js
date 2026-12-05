/**
 * ZevX Security Risk Engine (Explainable Multi-Signal Time-Decayed Scoring)
 *
 * Nguyên tắc cốt lõi (theo IP_DETECTION_AND_BLOCKING_POLICY.md):
 * 1. Tách biệt rạch ròi 4 khái niệm:
 *    - severity: mức nghiêm trọng của từng sự kiện đơn lẻ
 *    - riskScore: điểm rủi ro tổng hợp suy giảm theo thời gian
 *    - confidence: độ tin cậy dựa trên số lượng & độ đa dạng tín hiệu
 *    - decision: Observe | Rate Limit | Challenge | Temp Block 15m | Manual Enforcement | Allowlist Bypass
 * 2. Chống khóa nhầm (False-positive safeguard):
 *    - Một probe đơn lẻ (ví dụ GET /.env) KHÔNG BAO GIỜ tự động block (luôn <= Observe).
 *    - Chỉ kích hoạt Temp Block tự động khi vượt ngưỡng điểm VÀ đạt multi-signal (>= 2 nhóm tín hiệu khác nhau)
 *      hoặc bùng phát xác thực/webhook vượt ngưỡng an toàn và không nằm trong allowlist.
 */

import { ipMatchesAny, isPrivateOrReservedIp } from "../../lib/ip-utils.js";

const SIGNAL_CATALOG = {
  sensitive_path_probe: {
    category: "recon_probe",
    categoryLabel: "Dò quét tệp/đường dẫn nhạy cảm",
    weight: 12,
    categoryCap: 28,
  },
  path_traversal_attempt: {
    category: "protocol_abuse",
    categoryLabel: "Tấn công vượt thư mục / encoding",
    weight: 20,
    categoryCap: 45,
  },
  dangerous_http_method: {
    category: "protocol_abuse",
    categoryLabel: "Phương thức HTTP bị cấm",
    weight: 18,
    categoryCap: 45,
  },
  disallowed_http_method: {
    category: "protocol_abuse",
    categoryLabel: "Phương thức HTTP bị cấm",
    weight: 18,
    categoryCap: 45,
  },
  malformed_or_oversized_payload: {
    category: "protocol_abuse",
    categoryLabel: "Payload dị thường / vượt kích thước",
    weight: 20,
    categoryCap: 45,
  },
  csrf_validation_failed: {
    category: "protocol_abuse",
    categoryLabel: "Vi phạm bảo vệ CSRF",
    weight: 22,
    categoryCap: 45,
  },
  authentication_failure: {
    category: "auth_abuse",
    categoryLabel: "Thất bại đăng nhập / brute-force",
    weight: 16,
    categoryCap: 48,
  },
  turnstile_failed: {
    category: "auth_abuse",
    categoryLabel: "Thất bại xác minh chống bot",
    weight: 15,
    categoryCap: 48,
  },
  turnstile_verification_failed: {
    category: "auth_abuse",
    categoryLabel: "Thất bại xác minh chống bot",
    weight: 15,
    categoryCap: 48,
  },
  turnstile_missing: {
    category: "auth_abuse",
    categoryLabel: "Thiếu token chống bot",
    weight: 14,
    categoryCap: 48,
  },
  authorization_denied: {
    category: "authorization_abuse",
    categoryLabel: "Vượt quyền / truy cập trái phép",
    weight: 22,
    categoryCap: 50,
  },
  cross_user_resource_access: {
    category: "authorization_abuse",
    categoryLabel: "Truy cập tài nguyên người dùng khác (IDOR)",
    weight: 26,
    categoryCap: 50,
  },
  inventory_access_denied: {
    category: "authorization_abuse",
    categoryLabel: "Truy cập kho key / payload chưa hợp lệ",
    weight: 26,
    categoryCap: 50,
  },
  wallet_manipulation_attempt: {
    category: "authorization_abuse",
    categoryLabel: "Thao tác ví trái thẩm quyền",
    weight: 30,
    categoryCap: 55,
  },
  webhook_signature_failure: {
    category: "payment_webhook_abuse",
    categoryLabel: "Giả mạo chữ ký webhook thanh toán",
    weight: 32,
    categoryCap: 64,
  },
  payment_replay_attempt: {
    category: "payment_webhook_abuse",
    categoryLabel: "Phát lại webhook thanh toán",
    weight: 25,
    categoryCap: 64,
  },
  payment_amount_mismatch: {
    category: "payment_webhook_abuse",
    categoryLabel: "Sai lệch số tiền giao dịch thanh toán",
    weight: 34,
    categoryCap: 64,
  },
  rate_limit_exceeded: {
    category: "rate_pressure",
    categoryLabel: "Vượt giới hạn tần suất request",
    weight: 14,
    categoryCap: 35,
  },
  auth_rate_limit_exceeded: {
    category: "rate_pressure",
    categoryLabel: "Vượt giới hạn xác thực tại Edge",
    weight: 16,
    categoryCap: 35,
  },
};

const DEFAULT_SIGNAL = {
  category: "other",
  categoryLabel: "Tín hiệu an ninh khác",
  weight: 8,
  categoryCap: 24,
};

/**
 * Tính hệ số suy giảm theo thời gian để sự kiện cũ không khóa oan IP lâu dài.
 * @param {number} ageMs
 * @returns {number}
 */
export function computeTimeDecayMultiplier(ageMs) {
  if (!Number.isFinite(ageMs) || ageMs < 0) return 1.0;
  const ageMinutes = ageMs / 60000;
  if (ageMinutes <= 15) return 1.0;
  if (ageMinutes <= 30) return 0.7;
  if (ageMinutes <= 60) return 0.45;
  if (ageMinutes <= 180) return 0.2;
  return 0.05;
}

/**
 * Quy đổi nhãn hiển thị quyết định bằng tiếng Việt rõ nghĩa.
 * @param {string} decision
 * @returns {string}
 */
export function getDecisionLabelVi(decision) {
  switch (decision) {
    case "Manual Enforcement":
      return "Đang áp dụng chặn thủ công";
    case "Temp Block 15m":
      return "Chặn tạm thời (15 phút)";
    case "Challenge":
      return "Cảnh báo & thử thách (Challenge)";
    case "Rate Limit":
      return "Siết tần suất (Rate Limit)";
    case "Allowlist Bypass":
      return "Nằm trong Allowlist tin cậy";
    case "Observe":
    default:
      return "Chỉ theo dõi (Observe)";
  }
}

/**
 * Đánh giá rủi ro có giải trình cho một địa chỉ IP từ chuỗi sự kiện gần nhất.
 *
 * @param {Object} params
 * @param {string} params.ip
 * @param {Array<Object>} params.events Danh sách bản ghi security_events
 * @param {Object} [params.policy] Cấu hình từ security_policies
 * @param {Object|null} [params.activeBlock] Bản ghi active từ security_ip_blocks
 * @param {number} [params.nowMs]
 * @returns {Object}
 */
export function evaluateIpRisk({ ip, events = [], policy = {}, activeBlock = null, nowMs = Date.now() }) {
  const allowlist = Array.isArray(policy.allowlist_cidrs)
    ? policy.allowlist_cidrs
    : (() => {
        try {
          return JSON.parse(policy.allowlist_cidrs_json || "[]");
        } catch {
          return [];
        }
      })();

  const isAllowlisted = Boolean(ip && ipMatchesAny(ip, allowlist));
  const isReservedIp = Boolean(ip && isPrivateOrReservedIp(ip));

  const rateLimitThreshold = Number(policy.rate_limit_threshold ?? 25);
  const challengeThreshold = Math.max(rateLimitThreshold, Number(policy.challenge_threshold ?? 45));
  const tempBlockThreshold = Math.max(challengeThreshold + 10, Number(policy.temp_block_threshold ?? 75));
  const singleProbeNeverBlocks = Number(policy.single_probe_never_blocks ?? 1) === 1;

  const categoryBuckets = new Map();
  const eventTypeCounts = new Map();
  let highestSeverity = "low";
  const severityRank = { low: 1, medium: 2, high: 3, critical: 4 };

  // Loại bỏ các event mang tính thông tin hệ thống không phản ánh tấn công
  const ignoredEventTypes = new Set([
    "privileged_authentication_success",
    "security_ip_blocked",
    "security_ip_unblocked",
    "security_policy_updated",
  ]);

  let scoredEventCount = 0;

  for (const evt of events) {
    const type = String(evt?.event_type || "unknown");
    if (ignoredEventTypes.has(type)) continue;

    scoredEventCount += 1;
    eventTypeCounts.set(type, (eventTypeCounts.get(type) || 0) + 1);

    const sev = String(evt?.severity || "low").toLowerCase();
    if ((severityRank[sev] || 0) > (severityRank[highestSeverity] || 0)) {
      highestSeverity = sev;
    }

    const catalog = SIGNAL_CATALOG[type] || DEFAULT_SIGNAL;
    const occurredMs = evt?.occurred_at ? Date.parse(evt.occurred_at) : nowMs;
    const decay = computeTimeDecayMultiplier(nowMs - occurredMs);
    const contribution = catalog.weight * decay;

    if (!categoryBuckets.has(catalog.category)) {
      categoryBuckets.set(catalog.category, {
        category: catalog.category,
        label: catalog.categoryLabel,
        rawSum: 0,
        cappedScore: 0,
        cap: catalog.categoryCap,
        eventCount: 0,
        eventTypes: new Set(),
      });
    }

    const bucket = categoryBuckets.get(catalog.category);
    bucket.rawSum += contribution;
    bucket.cappedScore = Math.min(bucket.cap, Math.round(bucket.rawSum * 10) / 10);
    bucket.eventCount += 1;
    bucket.eventTypes.add(type);
  }

  let riskScore = 0;
  const breakdown = [];
  for (const bucket of categoryBuckets.values()) {
    riskScore += bucket.cappedScore;
    breakdown.push({
      category: bucket.category,
      label: bucket.label,
      eventCount: bucket.eventCount,
      rawScore: Math.round(bucket.rawSum * 10) / 10,
      appliedScore: bucket.cappedScore,
      cap: bucket.cap,
      eventTypes: Array.from(bucket.eventTypes),
    });
  }
  breakdown.sort((a, b) => b.appliedScore - a.appliedScore);
  riskScore = Math.min(100, Math.round(riskScore));

  const distinctCategories = categoryBuckets.size;
  const hasHighValueAbuse =
    categoryBuckets.has("payment_webhook_abuse") ||
    categoryBuckets.has("authorization_abuse") ||
    categoryBuckets.has("auth_abuse");

  // Confidence phản ánh sự hội tụ tín hiệu (single probe đơn lẻ chỉ đạt ~0.25)
  let confidence = 0.1;
  if (scoredEventCount > 0) {
    const categoryFactor = Math.min(0.45, distinctCategories * 0.22);
    const volumeFactor = Math.min(0.3, scoredEventCount * 0.05);
    const severityFactor =
      highestSeverity === "critical" ? 0.25 : highestSeverity === "high" ? 0.18 : highestSeverity === "medium" ? 0.1 : 0.04;
    confidence = Math.min(0.99, Math.round((categoryFactor + volumeFactor + severityFactor) * 100) / 100);
  }

  const isSingleReconProbe =
    scoredEventCount <= 1 && distinctCategories <= 1 && categoryBuckets.has("recon_probe");

  let decision = "Observe";
  let autoBlockEligible = false;
  let rationale = "Chưa ghi nhận hành vi vượt ngưỡng cảnh báo.";

  if (activeBlock && activeBlock.status === "active") {
    decision = "Manual Enforcement";
    rationale = `Đang có lệnh thực thi (${activeBlock.source_type}) hiệu lực: ${activeBlock.reason}`;
  } else if (isAllowlisted) {
    decision = "Allowlist Bypass";
    rationale = "IP nằm trong danh sách tin cậy (Allowlist) — chỉ ghi nhận log, không tự động chặn.";
  } else if (singleProbeNeverBlocks && isSingleReconProbe) {
    decision = "Observe";
    rationale = "Chỉ phát hiện probe đơn lẻ — theo chính sách chống khóa nhầm, giữ ở mức Observe.";
  } else if (
    riskScore >= tempBlockThreshold &&
    distinctCategories >= 2 &&
    confidence >= 0.65 &&
    !isReservedIp
  ) {
    decision = "Temp Block 15m";
    autoBlockEligible = Boolean(policy.auto_block_enabled ?? 1);
    rationale = `Vượt ngưỡng đa tín hiệu (${riskScore}/100, ${distinctCategories} nhóm bất thường, độ tin cậy ${(confidence * 100).toFixed(0)}%).`;
  } else if (riskScore >= challengeThreshold && (distinctCategories >= 2 || hasHighValueAbuse || scoredEventCount >= 3)) {
    decision = "Challenge";
    rationale = `Tích lũy hành vi đáng ngờ mức Challenge (${riskScore}/100).`;
  } else if (riskScore >= rateLimitThreshold && scoredEventCount >= 2) {
    decision = "Rate Limit";
    rationale = `Tần suất bất thường nhẹ (${riskScore}/100) — khuyến nghị siết tốc độ.`;
  } else if (scoredEventCount > 0) {
    decision = "Observe";
    rationale = `Tín hiệu còn đơn lẻ hoặc cường độ thấp (${riskScore}/100, độ tin cậy ${(confidence * 100).toFixed(0)}%) — tiếp tục quan sát.`;
  }

  const topEventTypes = Array.from(eventTypeCounts.entries())
    .map(([eventType, count]) => ({ eventType, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 6);

  return {
    ip: ip || null,
    severity: highestSeverity,
    riskScore,
    confidence,
    decision,
    decisionLabelVi: getDecisionLabelVi(decision),
    autoBlockEligible,
    isAllowlisted,
    isReservedIp,
    eventCount: scoredEventCount,
    distinctCategories,
    rationale,
    thresholds: {
      rateLimit: rateLimitThreshold,
      challenge: challengeThreshold,
      tempBlock: tempBlockThreshold,
    },
    breakdown,
    topEventTypes,
  };
}
