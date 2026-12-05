/**
 * Admin Activity & Audit Logs Controller (activity.js)
 * Phước Nguyễn Store — Operational Control Center
 * Strict pagination, zero variable shadowing, defensive error states.
 */

import { initAdminApp, fetchAdminApi, formatDate, showToast, escapeHtml } from "./admin.js";

let currentPage = 1;
let totalPages = 1;
let currentResourceType = "";

async function loadActivity(page = 1) {
  const tbody = document.getElementById("activity-tbody");
  const infoEl = document.getElementById("pagination-info");
  const btnPrev = document.getElementById("btn-prev-activity");
  const btnNext = document.getElementById("btn-next-activity");

  try {
    currentPage = page;
    const params = new URLSearchParams({ page: String(page), limit: "25" });
    if (currentResourceType) params.set("resourceType", currentResourceType);

    const res = await fetchAdminApi(`/api/v1/admin/activity?${params.toString()}`);
    const logs = Array.isArray(res?.data) ? res.data : (res?.data?.logs || res?.data?.items || []);
    const total = res?.data?.total ?? logs.length;
    // Assign to module-level totalPages (no variable shadowing)
    totalPages = res?.data?.totalPages ?? Math.max(1, Math.ceil(total / 25));

    if (!logs || logs.length === 0) {
      totalPages = 1;
      if (tbody) tbody.innerHTML = '<tr><td colspan="5" class="table-empty-cell">Chưa có bản ghi kiểm toán nào khớp bộ lọc.</td></tr>';
      if (infoEl) infoEl.textContent = "Hiển thị 0 / 0 bản ghi";
      if (btnPrev) btnPrev.disabled = true;
      if (btnNext) btnNext.disabled = true;
      return;
    }

    if (tbody) {
      tbody.innerHTML = logs
        .map((log) => {
          let detailsStr = '<span class="cell-sub">—</span>';
          if (log.details_json) {
            try {
              const parsed = JSON.parse(log.details_json);
              detailsStr = `<pre class="audit-json-pre">${escapeHtml(JSON.stringify(parsed, null, 2))}</pre>`;
            } catch {
              detailsStr = `<pre class="audit-json-pre">${escapeHtml(log.details_json)}</pre>`;
            }
          }
          const shortResId = log.resource_id ? ` #${String(log.resource_id).slice(-6)}` : "";
          return `
            <tr>
              <td>
                <span class="cell-title">${escapeHtml(log.admin_username || "Hệ thống")}</span>
                <span class="cell-sub">${escapeHtml(log.admin_email || "")}</span>
              </td>
              <td><code>${escapeHtml(log.action)}</code></td>
              <td><span class="badge badge-secondary">${escapeHtml(log.resource_type)}${escapeHtml(shortResId)}</span></td>
              <td>${detailsStr}</td>
              <td>${formatDate(log.created_at)}</td>
            </tr>
          `;
        })
        .join("");
    }

    if (infoEl) infoEl.textContent = `Trang ${page} / ${totalPages} · Tổng ${total} bản ghi kiểm toán`;
    if (btnPrev) btnPrev.disabled = page <= 1;
    if (btnNext) btnNext.disabled = page >= totalPages;
  } catch (err) {
    showToast(err.message, "error");
    if (tbody) tbody.innerHTML = '<tr><td colspan="5" class="table-empty-cell table-error-cell">Không thể tải nhật ký hoạt động. Vui lòng thử lại.</td></tr>';
    if (btnPrev) btnPrev.disabled = true;
    if (btnNext) btnNext.disabled = true;
  }
}

document.addEventListener("DOMContentLoaded", async () => {
  const authed = await initAdminApp();
  if (!authed) return;
  loadActivity(1);

  document.getElementById("btn-prev-activity")?.addEventListener("click", () => {
    if (currentPage > 1) {
      loadActivity(currentPage - 1);
    }
  });

  document.getElementById("btn-next-activity")?.addEventListener("click", () => {
    if (currentPage < totalPages) {
      loadActivity(currentPage + 1);
    }
  });

  const filter = document.getElementById("activity-filter-resource");
  if (filter) {
    filter.addEventListener("change", (e) => {
      currentResourceType = e.target.value;
      currentPage = 1;
      loadActivity(1);
    });
  }
});
