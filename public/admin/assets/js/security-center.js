import {
  initAdminApp,
  getCurrentAdminUser,
  fetchAdminApi,
  showToast,
  openModal,
  closeModal,
  formatDate,
  escapeHtml,
} from "./admin.js";

const state = {
  user: null,
  summaryData: null,
  callerIp: null,
  activeTab: "events",
  eventsPage: 1,
  eventsTotalPages: 1,
  blocksPage: 1,
  blocksTotalPages: 1,
  currentInspectIp: null,
};

const SEV_CLASS = {
  critical: "sec-badge-critical",
  high: "sec-badge-high",
  medium: "sec-badge-medium",
  low: "sec-badge-low",
};

const REVIEW_LABELS = {
  new: "Mới",
  investigating: "Đang điều tra",
  confirmed_malicious: "Xác nhận tấn công",
  false_positive: "Cảnh báo nhầm",
  resolved: "Đã đóng",
};

const ACTION_MODE_LABELS = {
  block: "Block (HTTP 403)",
  challenge: "Challenge (Turnstile 403 / Fail-Closed 503)",
  rate_limit: "Rate Limit (D1 Window -> HTTP 429)",
};

const WAF_STATUS_META = {
  edge_enforced: { label: "Edge enforced — Edge WAF đang chặn", cls: "sec-badge-safe" },
  rule_unverified: { label: "Rule unverified — Có trong List (chưa xác minh Rule)", cls: "sec-badge-medium" },
  list_item_exists: { label: "Rule unverified — Đã có trong IP List", cls: "sec-badge-info" },
  synced: { label: "Rule unverified — Đã đồng bộ List", cls: "sec-badge-medium" },
  pending: { label: "Chờ đồng bộ", cls: "sec-badge-medium" },
  syncing: { label: "Đang đồng bộ...", cls: "sec-badge-info" },
  failed: { label: "Lỗi đồng bộ WAF", cls: "sec-badge-critical" },
  revoked: { label: "Đã thu hồi", cls: "sec-badge-low" },
  list_not_configured: { label: "List not configured — Chỉ Worker D1", cls: "sec-badge-neutral" },
  not_configured: { label: "D1-only — Chỉ Worker D1", cls: "sec-badge-neutral" },
  expired: { label: "Đã gỡ (hết hạn)", cls: "sec-badge-low" },
};

export function formatWafReadinessBadge(waf = null) {
  if (!waf || typeof waf !== "object") {
    return {
      text: "Đang kiểm tra...",
      className: "sec-badge sec-badge-neutral",
      state: "unknown",
    };
  }
  const listLabel = waf.wafListMasked || "IP List";
  const isD1Only =
    waf.readinessState === "d1_only" ||
    (!waf.configured && waf.apiCredentialsConfigured === false) ||
    (!waf.configured && waf.mode === "worker_d1_only");
  const isListMissing =
    waf.readinessState === "list_not_configured" ||
    (!waf.listConfigured && waf.apiCredentialsConfigured === true) ||
    waf.failureCode === "LIST_NOT_CONFIGURED";

  if (isListMissing) {
    return {
      text: "Chưa cấu hình IP List (List not configured) — Chỉ chặn tại Worker D1",
      className: "sec-badge sec-badge-neutral",
      state: "list_not_configured",
    };
  }
  if (!waf.configured || isD1Only) {
    return {
      text: "Chưa cấu hình Token — Chỉ chặn tại Worker D1 (D1-only)",
      className: "sec-badge sec-badge-neutral",
      state: "d1_only",
    };
  }
  if (
    waf.wafProtected &&
    waf.ruleVerificationConfigured !== false &&
    waf.enforcementState === "edge_enforced"
  ) {
    return {
      text: `Edge WAF đang chặn (Edge enforced: ${listLabel})`,
      className: "sec-badge sec-badge-safe",
      state: "edge_enforced",
    };
  }
  if (waf.enforcementState === "failed") {
    return {
      text: `Lỗi xác minh WAF (${waf.failureCode || listLabel})`,
      className: "sec-badge sec-badge-critical",
      state: "failed",
    };
  }
  const code = waf.failureCode || "RULE_UNVERIFIED";
  return {
    text: `Đã kết nối List (${listLabel}) — Edge Rule chưa xác minh (Rule unverified: ${code})`,
    className: "sec-badge sec-badge-medium",
    state: "rule_unverified",
  };
}

export function formatBlockWafBadge(blk = {}) {
  const rawKey = blk.waf_enforcement_state || blk.waf_sync_status;
  if (rawKey === "edge_enforced" && blk.waf_protected) {
    return WAF_STATUS_META.edge_enforced;
  }
  if (blk.waf_failure_code === "LIST_NOT_CONFIGURED") {
    return WAF_STATUS_META.list_not_configured;
  }
  if (rawKey === "not_configured" || (blk.action_mode && blk.action_mode !== "block")) {
    return WAF_STATUS_META.not_configured;
  }
  if (rawKey === "edge_enforced" && !blk.waf_protected) {
    return WAF_STATUS_META.rule_unverified;
  }
  return WAF_STATUS_META[rawKey] || { label: rawKey || "D1-only — Chỉ Worker D1", cls: "sec-badge-neutral" };
}

function byId(id) {
  return document.getElementById(id);
}

function setText(id, text) {
  const el = byId(id);
  if (el) el.textContent = text;
}

function showEl(el, visible) {
  if (!el) return;
  el.classList.toggle("hidden", !visible);
}

function renderBadge(text, cls) {
  return `<span class="sec-badge ${escapeHtml(cls || "sec-badge-neutral")}">${escapeHtml(text)}</span>`;
}

function switchTab(tabName) {
  state.activeTab = tabName;
  document.querySelectorAll("[data-sec-tab]").forEach((btn) => {
    const active = btn.dataset.secTab === tabName;
    btn.classList.toggle("is-active", active);
    btn.setAttribute("aria-selected", active ? "true" : "false");
  });
  document.querySelectorAll(".sec-tab-panel").forEach((panel) => {
    const active = panel.id === `panel-${tabName}`;
    panel.classList.toggle("is-active", active);
  });

  if (tabName === "events") loadEvents();
  else if (tabName === "blocks") loadBlocks();
  else if (tabName === "logs") loadLogs();
}

function populatePolicyForm(policy) {
  if (!policy) return;
  byId("pol-auto-block").checked = Boolean(policy.autoBlockEnabled);
  byId("pol-single-probe-safe").checked = Boolean(policy.singleProbeNeverBlocks);
  byId("pol-rate-threshold").value = policy.rateLimitThreshold ?? 25;
  byId("pol-challenge-threshold").value = policy.challengeThreshold ?? 45;
  byId("pol-block-threshold").value = policy.tempBlockThreshold ?? 75;
  byId("pol-temp-duration").value = policy.tempBlockDurationMinutes ?? 15;
  byId("pol-max-duration").value = policy.maxAutoBlockDurationMinutes ?? 60;
  byId("pol-retention-days").value = policy.retentionDays ?? 7;
  byId("pol-allowlist-text").value = Array.isArray(policy.allowlistCidrs)
    ? policy.allowlistCidrs.join("\n")
    : "";
}

function renderTopIps(topIps) {
  const container = byId("sec-top-ips-grid");
  if (!container) return;
  if (!Array.isArray(topIps) || topIps.length === 0) {
    container.innerHTML = `<p class="sec-muted">Chưa ghi nhận IP bất thường nào trong 24 giờ qua.</p>`;
    return;
  }

  container.innerHTML = topIps
    .map((item) => {
      const score = Number(item.riskScore || 0);
      const confPct = Math.round(Number(item.confidence || 0) * 100);
      const statusBadge = item.isBlocked
        ? renderBadge("Đang bị chặn", "sec-badge-critical")
        : item.isAllowlisted
          ? renderBadge("Allowlist", "sec-badge-safe")
          : renderBadge(item.decision || "Observe", score >= 75 ? "sec-badge-critical" : score >= 45 ? "sec-badge-high" : "sec-badge-medium");
      const selfTag = item.isCallerSelfIp ? renderBadge("IP của bạn", "sec-badge-info") : "";

      return `
        <article class="sec-ip-card">
          <div class="sec-ip-card-top">
            <button type="button" class="sec-btn-link" data-inspect-ip="${escapeHtml(item.ip)}">${escapeHtml(item.ip)}</button>
            ${statusBadge}
          </div>
          <div>
            ${selfTag}
            <span class="sec-muted">Điểm rủi ro: <strong>${score}/100</strong> · Tin cậy ${confPct}% · ${Number(item.eventCount || 0)} sự kiện</span>
          </div>
          <progress class="sec-risk-progress" max="100" value="${Math.min(100, score)}"></progress>
          <div class="sec-ip-card-actions">
            <button type="button" class="btn btn-secondary btn-sm" data-inspect-ip="${escapeHtml(item.ip)}">Hồ sơ IP</button>
            ${
              !item.isBlocked && !item.isCallerSelfIp
                ? `<button type="button" class="btn btn-danger btn-sm" data-quick-block-ip="${escapeHtml(item.ip)}">Chặn nhanh</button>`
                : ""
            }
          </div>
        </article>
      `;
    })
    .join("");
}

async function loadSummary() {
  const res = await fetchAdminApi("/api/v1/admin/security/summary");
  const data = res?.data || res;
  state.summaryData = data;
  state.callerIp = data?.callerIp || null;

  const schema = data?.schema;
  const schemaWarnEl = byId("sec-schema-warning");
  if (schema && schema.ready === false) {
    setText(
      "sec-schema-missing-text",
      `Thiếu bảng D1: ${(schema.missingTables || []).join(", ")}. Hãy chạy migration 0023 & 0024 để bật đầy đủ tính năng.`
    );
    showEl(schemaWarnEl, true);
  } else {
    showEl(schemaWarnEl, false);
  }

  const waf = data?.wafStatus;
  const wafBadge = byId("sec-waf-mode-badge");
  if (wafBadge && waf) {
    const formatted = formatWafReadinessBadge(waf);
    wafBadge.textContent = formatted.text;
    wafBadge.className = formatted.className;
  }

  setText("sec-caller-ip-badge", state.callerIp || "Không có CF-Connecting-IP (Local)");
  const chg = data?.challengeStatus;
  const chgBadge = byId("sec-challenge-mode-badge");
  if (chgBadge && chg) {
    if (chg.effective && chg.mode === "turnstile_worker_challenge") {
      chgBadge.textContent = "Sẵn sàng (Turnstile Challenge)";
      chgBadge.className = "sec-badge sec-badge-safe";
    } else if (chg.effective && chg.mode === "cloudflare_managed_challenge") {
      chgBadge.textContent = "Edge Managed Challenge đã xác minh";
      chgBadge.className = "sec-badge sec-badge-safe";
    } else {
      chgBadge.textContent = `Chưa cấu hình (${chg.reason || "not_configured"}) — Fail-Closed 503`;
      chgBadge.className = "sec-badge sec-badge-medium";
    }
  }
  const pol = data?.policy || {};
  const spBadge = byId("sec-single-probe-badge");
  if (spBadge) {
    spBadge.textContent = pol.singleProbeNeverBlocks ? "Bật — Không khóa probe đơn lẻ" : "Tắt";
    spBadge.className = `sec-badge ${pol.singleProbeNeverBlocks ? "sec-badge-safe" : "sec-badge-medium"}`;
  }

  const summary = data?.summary || {};
  const sev = summary.severityCounts || {};
  setText("kpi-total-events", String(summary.totalEvents ?? 0));
  setText("kpi-sev-breakdown", `${sev.critical ?? 0} Critical · ${sev.high ?? 0} High`);
  setText("kpi-unreviewed-high", String(summary.unreviewedHighSeverityCount ?? 0));
  setText("kpi-active-blocks", String(summary.activeBlocksCount ?? 0));
  setText("kpi-waf-issues", String(summary.pendingOrFailedWafCount ?? 0));
  setText(
    "kpi-waf-sub",
    summary.pendingOrFailedWafCount > 0 ? "Có lệnh cần đối soát lại với Cloudflare" : "Đồng bộ nhất quán"
  );
  setText("kpi-temp-threshold", String(pol.tempBlockThreshold ?? 75));
  setText("kpi-autoblock-status", `Auto-block: ${pol.autoBlockEnabled ? "Đang bật" : "Đang tắt"}`);

  populatePolicyForm(pol);
  renderTopIps(summary.topIpStats || []);
}

async function loadEvents() {
  const tbody = byId("evt-table-body");
  if (!tbody) return;
  tbody.innerHTML = `<tr><td colspan="7" class="sec-empty-cell">Đang tải danh sách sự kiện an ninh...</td></tr>`;

  const params = new URLSearchParams({
    page: String(state.eventsPage),
    limit: "25",
    severity: byId("evt-severity")?.value || "all",
    reviewStatus: byId("evt-review-status")?.value || "all",
    sort: byId("evt-sort")?.value || "occurred_at_desc",
  });
  const searchVal = (byId("evt-search")?.value || "").trim();
  if (searchVal) params.set("search", searchVal);

  try {
    const res = await fetchAdminApi(`/api/v1/admin/security/events?${params.toString()}`);
    const data = res?.data || res;
    const items = data?.items || [];
    state.eventsTotalPages = Number(data?.totalPages || 1);
    setText("evt-page-info", `Trang ${data?.page || 1} / ${state.eventsTotalPages} (Tổng ${data?.total || 0})`);

    if (items.length === 0) {
      tbody.innerHTML = `<tr><td colspan="7" class="sec-empty-cell">Không tìm thấy sự kiện an ninh nào khớp bộ lọc.</td></tr>`;
      return;
    }

    tbody.innerHTML = items
      .map((evt) => {
        const ipBtn = evt.ip_address
          ? `<button type="button" class="sec-btn-link" data-inspect-ip="${escapeHtml(evt.ip_address)}">${escapeHtml(evt.ip_address)}</button>`
          : `<span class="sec-muted">-</span>`;
        const reviewLabel = REVIEW_LABELS[evt.review_status] || evt.review_status || "Mới";
        const revCls =
          evt.review_status === "confirmed_malicious"
            ? "sec-badge-critical"
            : evt.review_status === "false_positive" || evt.review_status === "resolved"
              ? "sec-badge-safe"
              : "sec-badge-neutral";
        return `
          <tr>
            <td>${escapeHtml(formatDate(evt.occurred_at))}</td>
            <td><code>${escapeHtml(evt.event_type)}</code></td>
            <td>${renderBadge(evt.severity, SEV_CLASS[evt.severity] || "sec-badge-low")}</td>
            <td>${ipBtn}</td>
            <td><code>${escapeHtml(evt.method)} ${escapeHtml(evt.path)}</code></td>
            <td>${renderBadge(reviewLabel, revCls)}</td>
            <td>
              <div class="sec-inline-actions">
                <button type="button" class="btn btn-secondary btn-sm" data-view-event="${escapeHtml(evt.id)}">Chi tiết</button>
              </div>
            </td>
          </tr>
        `;
      })
      .join("");
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="7" class="sec-empty-cell">${escapeHtml(err.message || "Lỗi tải dữ liệu sự kiện.")}</td></tr>`;
  }
}

async function loadBlocks() {
  const tbody = byId("blk-table-body");
  if (!tbody) return;
  tbody.innerHTML = `<tr><td colspan="7" class="sec-empty-cell">Đang tải danh sách lệnh chặn...</td></tr>`;

  const params = new URLSearchParams({
    page: String(state.blocksPage),
    limit: "25",
    status: byId("blk-status-filter")?.value || "all",
    wafSyncStatus: byId("blk-waf-filter")?.value || "all",
  });
  const searchVal = (byId("blk-search")?.value || "").trim();
  if (searchVal) params.set("search", searchVal);

  try {
    const res = await fetchAdminApi(`/api/v1/admin/security/blocks?${params.toString()}`);
    const data = res?.data || res;
    const items = data?.items || [];
    state.blocksTotalPages = Number(data?.totalPages || 1);
    setText("blk-page-info", `Trang ${data?.page || 1} / ${state.blocksTotalPages} (Tổng ${data?.total || 0})`);

    if (items.length === 0) {
      tbody.innerHTML = `<tr><td colspan="7" class="sec-empty-cell">Chưa có lệnh chặn IP/CIDR nào phù hợp bộ lọc.</td></tr>`;
      return;
    }

    tbody.innerHTML = items
      .map((blk) => {
        const statusCls =
          blk.status === "active"
            ? "sec-badge-critical"
            : blk.status === "revoked"
              ? "sec-badge-safe"
              : "sec-badge-neutral";
        const wafMeta = formatBlockWafBadge(blk);
        const wafReasonText = blk.waf_last_error || (!blk.waf_protected ? blk.waf_enforcement_reason : "") || "";
        const wafErrorHint = wafReasonText
          ? `<div class="sec-help-text">${escapeHtml(wafReasonText)}</div>`
          : "";
        const expiresLabel = blk.expires_at ? formatDate(blk.expires_at) : "Vĩnh viễn";
        return `
          <tr>
            <td>
              <button type="button" class="sec-btn-link" data-inspect-ip="${escapeHtml(blk.target)}">${escapeHtml(blk.target)}</button>
              <div class="sec-help-text">${escapeHtml(blk.scope_type.toUpperCase())}</div>
            </td>
            <td>
              <span>${escapeHtml(blk.source_type === "auto_risk" ? "Tự động (Risk Engine)" : "Thủ công")}</span>
              <div class="sec-help-text">Mode: ${escapeHtml(ACTION_MODE_LABELS[blk.action_mode] || blk.action_mode)}</div>
            </td>
            <td>${renderBadge(blk.status, statusCls)}</td>
            <td>
              ${renderBadge(wafMeta.label, wafMeta.cls)}
              ${wafErrorHint}
            </td>
            <td>${escapeHtml(expiresLabel)}</td>
            <td>${escapeHtml(blk.reason)}</td>
            <td>
              <div class="sec-inline-actions">
                ${
                  blk.status === "active"
                    ? `<button type="button" class="btn btn-secondary btn-sm" data-open-revoke="${escapeHtml(blk.id)}" data-revoke-target="${escapeHtml(blk.target)}">Mở chặn</button>`
                    : ""
                }
                <button type="button" class="btn btn-secondary btn-sm" data-sync-block="${escapeHtml(blk.id)}">Sync WAF</button>
              </div>
            </td>
          </tr>
        `;
      })
      .join("");
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="7" class="sec-empty-cell">${escapeHtml(err.message || "Lỗi tải danh sách chặn.")}</td></tr>`;
  }
}

async function loadLogs() {
  const wafBody = byId("waf-logs-body");
  const auditBody = byId("sec-audit-body");
  try {
    const [wafRes, auditRes] = await Promise.all([
      fetchAdminApi("/api/v1/admin/security/waf/logs?limit=25"),
      fetchAdminApi("/api/v1/admin/security/audit-logs?limit=25"),
    ]);

    const wafItems = wafRes?.data?.items || wafRes?.items || [];
    if (wafBody) {
      wafBody.innerHTML = wafItems.length
        ? wafItems
            .map(
              (row) => `
              <tr>
                <td>${escapeHtml(formatDate(row.created_at))}</td>
                <td><code>${escapeHtml(row.target)}</code></td>
                <td><code>${escapeHtml(row.operation)}</code></td>
                <td>${renderBadge(row.status, row.status === "synced" ? "sec-badge-safe" : row.status === "failed" ? "sec-badge-critical" : "sec-badge-neutral")}</td>
                <td>${escapeHtml(row.message || "-")}</td>
              </tr>`
            )
            .join("")
        : `<tr><td colspan="5" class="sec-empty-cell">Chưa có log đồng bộ WAF.</td></tr>`;
    }

    const auditItems = auditRes?.data?.items || auditRes?.items || [];
    if (auditBody) {
      auditBody.innerHTML = auditItems.length
        ? auditItems
            .map(
              (row) => `
              <tr>
                <td>${escapeHtml(formatDate(row.createdAt))}</td>
                <td>${escapeHtml(row.adminUsername)}</td>
                <td><code>${escapeHtml(row.action)}</code></td>
                <td><code>${escapeHtml(row.resourceId || row.resourceType)}</code></td>
                <td><code>${escapeHtml(JSON.stringify(row.details || {}))}</code></td>
              </tr>`
            )
            .join("")
        : `<tr><td colspan="5" class="sec-empty-cell">Chưa có bản ghi kiểm toán an ninh.</td></tr>`;
    }
  } catch (err) {
    showToast(err.message || "Không thể tải nhật ký kiểm toán an ninh.", "error");
  }
}

async function openEventDetailModal(eventId) {
  try {
    const res = await fetchAdminApi(`/api/v1/admin/security/events/${encodeURIComponent(eventId)}`);
    const data = res?.data || res;
    const evt = data?.event;
    if (!evt) return;

    byId("rev-evt-id").value = evt.id;
    byId("rev-evt-status").value = evt.review_status || "new";
    byId("rev-evt-disposition").value = evt.disposition || "";
    byId("rev-evt-notes").value = evt.review_notes || "";

    const ipBtn = byId("evt-open-ip-btn");
    if (ipBtn) {
      ipBtn.dataset.inspectIp = evt.ip_address || "";
      ipBtn.disabled = !evt.ip_address;
    }

    byId("evt-detail-meta").innerHTML = [
      ["Mã sự kiện", evt.id],
      ["Thời gian", formatDate(evt.occurred_at)],
      ["Loại sự kiện", evt.event_type],
      ["Mức độ", evt.severity],
      ["IP quan sát", evt.ip_address || "-"],
      ["CF-Ray / Trace", evt.ray_id || evt.request_id || "-"],
      ["HTTP", `${evt.method} ${evt.path}`],
      ["Rà soát bởi", evt.reviewed_by ? `${evt.reviewed_by} (${formatDate(evt.reviewed_at)})` : "Chưa rà soát"],
    ]
      .map(
        ([k, v]) =>
          `<div class="sec-kv-item"><dt>${escapeHtml(k)}</dt><dd>${escapeHtml(String(v))}</dd></div>`
      )
      .join("");

    byId("evt-detail-json").textContent = JSON.stringify(evt.details || {}, null, 2);
    openModal("sec-event-modal");
  } catch (err) {
    showToast(err.message || "Không thể tải chi tiết sự kiện.", "error");
  }
}

async function openIpProfileModal(ip) {
  if (!ip) return;
  const body = byId("sec-ip-profile-body");
  const quickBtn = byId("ip-modal-quick-block-btn");
  if (body) body.innerHTML = `<p class="sec-muted">Đang tải hồ sơ phân tích IP...</p>`;
  showEl(quickBtn, false);
  openModal("sec-ip-modal");

  try {
    const res = await fetchAdminApi(`/api/v1/admin/security/ip-profile?ip=${encodeURIComponent(ip)}`);
    const data = res?.data || res;
    const risk = data?.risk || {};
    const activeBlock = data?.activeBlock;

    state.currentInspectIp = data.ip;

    if (quickBtn && !activeBlock && !data.isCallerSelfIp) {
      quickBtn.dataset.quickBlockIp = data.ip;
      showEl(quickBtn, true);
    }

    const breakdownRows = (risk.breakdown || []).length
      ? risk.breakdown
          .map(
            (b) => `
          <tr>
            <td>${escapeHtml(b.label)}</td>
            <td>${Number(b.eventCount || 0)}</td>
            <td>${Number(b.appliedScore || 0)} / ${Number(b.cap || 0)}</td>
            <td><code>${escapeHtml((b.eventTypes || []).join(", "))}</code></td>
          </tr>`
          )
          .join("")
      : `<tr><td colspan="4" class="sec-empty-cell">Không có tín hiệu bất thường nào cần cộng điểm.</td></tr>`;

    const recentRows = (data.recentEvents || []).slice(0, 10)
      .map(
        (e) => `
      <tr>
        <td>${escapeHtml(formatDate(e.occurred_at))}</td>
        <td><code>${escapeHtml(e.event_type)}</code></td>
        <td>${renderBadge(e.severity, SEV_CLASS[e.severity] || "sec-badge-low")}</td>
        <td><code>${escapeHtml(e.method)} ${escapeHtml(e.path)}</code></td>
      </tr>`
      )
      .join("");

    body.innerHTML = `
      <dl class="sec-kv-grid">
        <div class="sec-kv-item"><dt>Địa chỉ IP (IPv${escapeHtml(String(data.version || 4))})</dt><dd><code>${escapeHtml(data.ip)}</code> ${data.isCallerSelfIp ? renderBadge("IP hiện tại của bạn", "sec-badge-info") : ""}</dd></div>
        <div class="sec-kv-item"><dt>Điểm Rủi Ro (Time-Decayed)</dt><dd><strong>${Number(risk.riskScore || 0)} / 100</strong></dd></div>
        <div class="sec-kv-item"><dt>Độ tin cậy (Confidence)</dt><dd>${Math.round(Number(risk.confidence || 0) * 100)}%</dd></div>
        <div class="sec-kv-item"><dt>Quyết định khuyến nghị</dt><dd>${renderBadge(risk.decisionLabelVi || risk.decision, risk.riskScore >= 75 ? "sec-badge-critical" : "sec-badge-info")}</dd></div>
      </dl>
      <p class="sec-muted">${escapeHtml(risk.rationale || "")}</p>
      <h3>Giải trình yếu tố chấm điểm</h3>
      <div class="sec-table-wrap">
        <table class="sec-table">
          <thead><tr><th>Nhóm tín hiệu</th><th>Số sự kiện</th><th>Điểm (Tối đa nhóm)</th><th>Loại tín hiệu</th></tr></thead>
          <tbody>${breakdownRows}</tbody>
        </table>
      </div>
      <h3 class="sec-mt-md">Chuỗi sự kiện gần đây từ IP này</h3>
      <div class="sec-table-wrap">
        <table class="sec-table">
          <thead><tr><th>Thời gian</th><th>Sự kiện</th><th>Mức độ</th><th>Route</th></tr></thead>
          <tbody>${recentRows || `<tr><td colspan="4" class="sec-empty-cell">Chưa có sự kiện gần đây.</td></tr>`}</tbody>
        </table>
      </div>
    `;
  } catch (err) {
    if (body) body.innerHTML = `<p class="sec-form-error">${escapeHtml(err.message || "Không thể tải hồ sơ IP.")}</p>`;
  }
}

function syncCreateBlockModalGuards() {
  const targetVal = (byId("blk-target-input")?.value || "").trim();
  const durationVal = byId("blk-duration-select")?.value || "15";
  const isCidr = targetVal.includes("/");
  const isPerm = durationVal === "permanent";

  showEl(byId("blk-cidr-confirm-box"), isCidr);
  showEl(byId("blk-perm-confirm-box"), isPerm);

  if (!isCidr && byId("blk-confirm-cidr")) byId("blk-confirm-cidr").checked = false;
  if (!isPerm && byId("blk-confirm-permanent")) byId("blk-confirm-permanent").checked = false;
}

function openCreateBlockModal(prefillTarget = "") {
  byId("sec-create-block-form")?.reset();
  if (prefillTarget) byId("blk-target-input").value = prefillTarget;
  showEl(byId("blk-form-error"), false);
  syncCreateBlockModalGuards();
  openModal("sec-block-modal");
}

function wireEventListeners() {
  document.querySelectorAll("[data-sec-tab]").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.secTab));
  });

  document.querySelectorAll("[data-close-modal]").forEach((btn) => {
    btn.addEventListener("click", () => closeModal(btn.dataset.closeModal));
  });

  byId("sec-btn-open-block")?.addEventListener("click", () => openCreateBlockModal(""));

  byId("sec-btn-waf-verify")?.addEventListener("click", async () => {
    try {
      const res = await fetchAdminApi("/api/v1/admin/security/waf/verify", {
        method: "POST",
        body: JSON.stringify({}),
      });
      const d = res?.data || res;
      if (d.wafProtected) {
        showToast(
          `Xác minh thành công: Rule (${d.ruleAction || "block"}) đang kích hoạt trên List $${d.listName || "IP List"}.`,
          "success"
        );
      } else {
        showToast(
          `Edge WAF chưa được xác nhận (${d.failureCode || d.enforcementState}): ${d.failureReason || "Kiểm tra cấu hình Zone/Rule."}`,
          "error"
        );
      }
      await Promise.all([loadSummary(), state.activeTab === "blocks" ? loadBlocks() : Promise.resolve()]);
    } catch (err) {
      showToast(err.message || "Lỗi xác minh Cloudflare WAF Rule.", "error");
    }
  });

  byId("sec-btn-waf-sync")?.addEventListener("click", async () => {
    try {
      const res = await fetchAdminApi("/api/v1/admin/security/waf/sync", {
        method: "POST",
        body: JSON.stringify({}),
      });
      const d = res?.data || res;
      showToast(
        d.wafConfigured
          ? `Đối soát WAF xong: Hết hạn ${d.expiredCount || 0} (gỡ ${d.expiredRemoved || 0}), Retry ${d.pendingSucceeded || 0}/${d.pendingRetried || 0}, Edge Protected=${d.wafProtected ? "Có" : "Chưa"}.`
          : `Đã rà soát trạng thái D1 (Cloudflare WAF API chưa cấu hình; hết hạn ${d.expiredCount || 0} lệnh).`,
        "success"
      );
      await Promise.all([loadSummary(), state.activeTab === "blocks" ? loadBlocks() : Promise.resolve()]);
    } catch (err) {
      showToast(err.message || "Lỗi đồng bộ Cloudflare WAF.", "error");
    }
  });

  byId("blk-target-input")?.addEventListener("input", syncCreateBlockModalGuards);
  byId("blk-duration-select")?.addEventListener("change", syncCreateBlockModalGuards);

  // Filters Events
  byId("evt-refresh-btn")?.addEventListener("click", () => loadEvents());
  byId("evt-severity")?.addEventListener("change", () => {
    state.eventsPage = 1;
    loadEvents();
  });
  byId("evt-review-status")?.addEventListener("change", () => {
    state.eventsPage = 1;
    loadEvents();
  });
  byId("evt-sort")?.addEventListener("change", () => {
    state.eventsPage = 1;
    loadEvents();
  });
  byId("evt-search")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      state.eventsPage = 1;
      loadEvents();
    }
  });
  byId("evt-prev-btn")?.addEventListener("click", () => {
    if (state.eventsPage > 1) {
      state.eventsPage -= 1;
      loadEvents();
    }
  });
  byId("evt-next-btn")?.addEventListener("click", () => {
    if (state.eventsPage < state.eventsTotalPages) {
      state.eventsPage += 1;
      loadEvents();
    }
  });

  // Filters Blocks
  byId("blk-refresh-btn")?.addEventListener("click", () => loadBlocks());
  byId("blk-status-filter")?.addEventListener("change", () => {
    state.blocksPage = 1;
    loadBlocks();
  });
  byId("blk-waf-filter")?.addEventListener("change", () => {
    state.blocksPage = 1;
    loadBlocks();
  });
  byId("blk-search")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      state.blocksPage = 1;
      loadBlocks();
    }
  });
  byId("blk-prev-btn")?.addEventListener("click", () => {
    if (state.blocksPage > 1) {
      state.blocksPage -= 1;
      loadBlocks();
    }
  });
  byId("blk-next-btn")?.addEventListener("click", () => {
    if (state.blocksPage < state.blocksTotalPages) {
      state.blocksPage += 1;
      loadBlocks();
    }
  });

  byId("logs-refresh-btn")?.addEventListener("click", () => loadLogs());

  // Event delegation for dynamic rows/cards
  document.addEventListener("click", async (e) => {
    const inspectBtn = e.target.closest("[data-inspect-ip]");
    if (inspectBtn) {
      const ip = inspectBtn.dataset.inspectIp;
      if (ip) {
        closeModal("sec-event-modal");
        await openIpProfileModal(ip);
      }
      return;
    }

    const viewEvtBtn = e.target.closest("[data-view-event]");
    if (viewEvtBtn) {
      await openEventDetailModal(viewEvtBtn.dataset.viewEvent);
      return;
    }

    const quickBlockBtn = e.target.closest("[data-quick-block-ip]");
    if (quickBlockBtn) {
      closeModal("sec-ip-modal");
      openCreateBlockModal(quickBlockBtn.dataset.quickBlockIp);
      return;
    }

    const openRevokeBtn = e.target.closest("[data-open-revoke]");
    if (openRevokeBtn) {
      byId("sec-revoke-form")?.reset();
      byId("rev-block-id").value = openRevokeBtn.dataset.openRevoke;
      setText("rev-block-target", openRevokeBtn.dataset.revokeTarget || "-");
      showEl(byId("rev-form-error"), false);
      openModal("sec-revoke-modal");
      return;
    }

    const syncBlkBtn = e.target.closest("[data-sync-block]");
    if (syncBlkBtn) {
      const blockId = syncBlkBtn.dataset.syncBlock;
      try {
        await fetchAdminApi(`/api/v1/admin/security/blocks/${encodeURIComponent(blockId)}/sync`, {
          method: "POST",
          body: JSON.stringify({}),
        });
        showToast("Đã gửi yêu cầu đồng bộ Cloudflare WAF.", "success");
        await loadBlocks();
      } catch (err) {
        showToast(err.message || "Lỗi đồng bộ lệnh chặn.", "error");
      }
    }
  });

  // Submit Create Block
  byId("sec-create-block-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const errEl = byId("blk-form-error");
    showEl(errEl, false);

    const target = (byId("blk-target-input")?.value || "").trim();
    const actionMode = byId("blk-action-mode")?.value || "block";
    const durVal = byId("blk-duration-select")?.value || "15";
    const durationMinutes = durVal === "permanent" ? null : parseInt(durVal, 10);
    const reason = (byId("blk-reason-input")?.value || "").trim();
    const confirmCidr = Boolean(byId("blk-confirm-cidr")?.checked);
    const confirmPermanent = Boolean(byId("blk-confirm-permanent")?.checked);

    try {
      await fetchAdminApi("/api/v1/admin/security/blocks", {
        method: "POST",
        body: JSON.stringify({
          target,
          actionMode,
          durationMinutes,
          reason,
          confirmCidr,
          confirmPermanent,
        }),
      });
      closeModal("sec-block-modal");
      showToast(`Đã tạo lệnh chặn cho ${target}.`, "success");
      await Promise.all([loadSummary(), loadBlocks()]);
    } catch (err) {
      if (errEl) {
        errEl.textContent = err.message || "Không thể tạo lệnh chặn.";
        showEl(errEl, true);
      }
    }
  });

  // Submit Revoke Block
  byId("sec-revoke-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const errEl = byId("rev-form-error");
    showEl(errEl, false);
    const blockId = byId("rev-block-id")?.value;
    const reason = (byId("rev-reason-input")?.value || "").trim();

    try {
      await fetchAdminApi(`/api/v1/admin/security/blocks/${encodeURIComponent(blockId)}/revoke`, {
        method: "POST",
        body: JSON.stringify({ reason }),
      });
      closeModal("sec-revoke-modal");
      showToast("Đã mở chặn IP thành công.", "success");
      await Promise.all([loadSummary(), loadBlocks()]);
    } catch (err) {
      if (errEl) {
        errEl.textContent = err.message || "Không thể mở chặn.";
        showEl(errEl, true);
      }
    }
  });

  // Submit Event Review
  byId("sec-event-review-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const evtId = byId("rev-evt-id")?.value;
    try {
      await fetchAdminApi(`/api/v1/admin/security/events/${encodeURIComponent(evtId)}/review`, {
        method: "POST",
        body: JSON.stringify({
          reviewStatus: byId("rev-evt-status")?.value || "investigating",
          disposition: byId("rev-evt-disposition")?.value || "",
          notes: byId("rev-evt-notes")?.value || "",
        }),
      });
      closeModal("sec-event-modal");
      showToast("Đã lưu kết quả rà soát sự kiện.", "success");
      await Promise.all([loadSummary(), loadEvents()]);
    } catch (err) {
      showToast(err.message || "Lỗi lưu rà soát.", "error");
    }
  });

  // Policy: Add self IP to allowlist
  byId("pol-add-self-ip-btn")?.addEventListener("click", () => {
    if (!state.callerIp) {
      showToast("Không nhận diện được CF-Connecting-IP công khai từ phiên hiện tại.", "warning");
      return;
    }
    const ta = byId("pol-allowlist-text");
    const lines = (ta?.value || "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (!lines.includes(state.callerIp)) {
      lines.push(state.callerIp);
      ta.value = lines.join("\n");
      showToast(`Đã thêm ${state.callerIp} vào danh sách Allowlist (nhấn Lưu để áp dụng).`, "info");
    } else {
      showToast(`IP ${state.callerIp} đã có trong Allowlist.`, "info");
    }
  });

  // Policy Submit
  byId("sec-policy-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const allowlistCidrs = (byId("pol-allowlist-text")?.value || "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    try {
      await fetchAdminApi("/api/v1/admin/security/policies", {
        method: "PUT",
        body: JSON.stringify({
          autoBlockEnabled: Boolean(byId("pol-auto-block")?.checked),
          singleProbeNeverBlocks: Boolean(byId("pol-single-probe-safe")?.checked),
          rateLimitThreshold: parseInt(byId("pol-rate-threshold")?.value || "25", 10),
          challengeThreshold: parseInt(byId("pol-challenge-threshold")?.value || "45", 10),
          tempBlockThreshold: parseInt(byId("pol-block-threshold")?.value || "75", 10),
          tempBlockDurationMinutes: parseInt(byId("pol-temp-duration")?.value || "15", 10),
          maxAutoBlockDurationMinutes: parseInt(byId("pol-max-duration")?.value || "60", 10),
          retentionDays: parseInt(byId("pol-retention-days")?.value || "7", 10),
          allowlistCidrs,
        }),
      });
      showToast("Đã cập nhật chính sách bảo vệ hệ thống.", "success");
      await loadSummary();
    } catch (err) {
      showToast(err.message || "Không thể lưu chính sách.", "error");
    }
  });
}

async function bootSecurityCenter() {
  const user = await initAdminApp();
  if (!user) return;
  state.user = user;

  wireEventListeners();

  if (user.role !== "super_admin") {
    showEl(byId("sec-header-actions"), false);
    showEl(byId("sec-workspace"), false);
    showEl(byId("sec-forbidden-state"), true);
    return;
  }

  showEl(byId("sec-forbidden-state"), false);
  showEl(byId("sec-workspace"), true);

  try {
    await Promise.all([loadSummary(), loadEvents()]);
  } catch (err) {
    if (err?.status === 403 || /403|Super Admin|không có quyền/i.test(err?.message || "")) {
      showEl(byId("sec-header-actions"), false);
      showEl(byId("sec-workspace"), false);
      showEl(byId("sec-forbidden-state"), true);
      return;
    }
    showToast(err.message || "Không thể khởi tạo Trung tâm An ninh.", "error");
  }
}

if (typeof document !== "undefined") {
  document.addEventListener("DOMContentLoaded", bootSecurityCenter);
}
