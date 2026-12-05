/**
 * Client Controller for ZevX FF Mystery Vault Admin.
 *
 * Tiêu chuẩn:
 * - Dữ liệu thực từ API backend, không fake số liệu.
 * - Kiểm soát quyền Super Admin trên giao diện phê duyệt compliance.
 * - Không hiển thị raw credentials.
 */

document.addEventListener("DOMContentLoaded", () => {
  let currentUser = null;
  let activePools = [];
  let currentInventoryPage = 0;
  const inventoryPageSize = 25;

  // Tab elements
  const tabButtons = document.querySelectorAll(".tab-btn");
  const tabPanels = document.querySelectorAll(".tab-panel");

  tabButtons.forEach((btn) => {
    btn.addEventListener("click", () => {
      const targetTab = btn.getAttribute("data-tab");
      tabButtons.forEach((b) => {
        b.classList.remove("active");
        b.setAttribute("aria-selected", "false");
      });
      tabPanels.forEach((p) => p.classList.remove("active"));

      btn.classList.add("active");
      btn.setAttribute("aria-selected", "true");
      const targetPanel = document.getElementById(targetTab);
      if (targetPanel) targetPanel.classList.add("active");

      // Auto-load tab data
      if (targetTab === "tab-overview") loadOverview();
      else if (targetTab === "tab-pools") loadPools();
      else if (targetTab === "tab-inventory") loadInventory();
      else if (targetTab === "tab-import") loadBatches();
      else if (targetTab === "tab-probability") loadProbability();
      else if (targetTab === "tab-deliveries") loadDeliveries();
    });
  });

  // Verify Session
  async function checkAdminAuth() {
    try {
      const res = await fetch("/api/v1/auth/me", { credentials: "same-origin" });
      const json = await res.json();
      if (json.success && json.data?.user) {
        currentUser = json.data.user;
        const nameEl = document.querySelector(".admin-user-name");
        const roleEl = document.querySelector(".admin-user-role");
        if (nameEl) nameEl.textContent = currentUser.name || currentUser.email;
        if (roleEl) roleEl.textContent = currentUser.role === "super_admin" ? "Super Admin" : "Quản trị viên";
      }
    } catch {}
  }

  // 1. OVERVIEW
  async function loadOverview() {
    try {
      const [ovRes, hlRes] = await Promise.all([
        fetch("/api/v1/admin/ff-blindbox/overview", { credentials: "same-origin" }),
        fetch("/api/v1/admin/ff-blindbox/health", { credentials: "same-origin" }),
      ]);
      const ovJson = await ovRes.json();
      const hlJson = await hlRes.json();

      if (ovJson.success && ovJson.data) {
        const d = ovJson.data;
        const total = d.total_accounts || 0;
        const avail = d.available_accounts || 0;
        const pct = total > 0 ? Math.round((avail / total) * 100) : 0;

        const totalEl = document.getElementById("kpi-total-accounts");
        const availPctEl = document.getElementById("kpi-available-pct");
        const availCountEl = document.getElementById("kpi-available-count");
        const delivEl = document.getElementById("kpi-delivered-accounts");
        const holdsEl = document.getElementById("kpi-active-holds");
        const expHoldsEl = document.getElementById("kpi-expired-holds");
        const revEl = document.getElementById("kpi-total-revenue");
        const ordersEl = document.getElementById("kpi-total-orders");
        const quarEl = document.getElementById("kpi-quarantined-accounts");
        const voidEl = document.getElementById("kpi-void-accounts");

        if (totalEl) totalEl.textContent = total.toLocaleString("vi-VN");
        if (availPctEl) availPctEl.textContent = `${pct}% khả dụng`;
        if (availCountEl) availCountEl.textContent = `${avail.toLocaleString("vi-VN")} tài khoản khả dụng`;
        if (delivEl) delivEl.textContent = (d.delivered_accounts || 0).toLocaleString("vi-VN");
        if (holdsEl) holdsEl.textContent = (d.active_holds || 0).toLocaleString("vi-VN");
        if (expHoldsEl) expHoldsEl.textContent = `${d.expired_holds || 0} hết hạn`;
        if (revEl) revEl.textContent = `${(d.total_revenue || 0).toLocaleString("vi-VN")} đ`;
        if (ordersEl) ordersEl.textContent = `${(d.total_orders || 0).toLocaleString("vi-VN")} đơn hàng thành công`;
        if (quarEl) quarEl.textContent = (d.quarantined_accounts || 0).toLocaleString("vi-VN");
        if (voidEl) voidEl.textContent = `${d.void_accounts || 0} đã vô hiệu`;
      }

      const cryptoBadge = document.getElementById("crypto-status-badge");
      if (cryptoBadge && hlJson.success && hlJson.data) {
        if (hlJson.data.configured) {
          cryptoBadge.className = "badge badge-success";
          cryptoBadge.textContent = "AES-256-GCM Sẵn Sàng";
        } else {
          cryptoBadge.className = "badge badge-danger";
          cryptoBadge.textContent = "Chưa cấu hình KEY_ENCRYPTION_KEY";
        }
      }
    } catch (err) {
      console.error("Load overview error:", err);
    }
  }

  // 2. POOLS
  async function loadPools() {
    const tbody = document.getElementById("pools-tbody");
    if (!tbody) return;
    tbody.innerHTML = "<tr><td colspan='7' class='table-empty-cell'>Đang tải danh sách nhóm kho...</td></tr>";

    try {
      const res = await fetch("/api/v1/admin/ff-blindbox/pools", { credentials: "same-origin" });
      const json = await res.json();
      if (!json.success || !json.data?.pools) {
        tbody.innerHTML = "<tr><td colspan='7' class='table-empty-cell'>Không thể tải danh sách nhóm kho.</td></tr>";
        return;
      }

      activePools = json.data.pools;
      populatePoolDropdowns(activePools);

      if (activePools.length === 0) {
        tbody.innerHTML = "<tr><td colspan='7' class='table-empty-cell'>Chưa có nhóm kho Free Fire nào. Hãy tạo nhóm kho mới!</td></tr>";
        return;
      }

      tbody.innerHTML = activePools.map((p) => {
        let compBadge = '<span class="ff-compliance-unverified">Chờ duyệt</span>';
        if (p.compliance_status === "approved") {
          compBadge = '<span class="ff-compliance-approved">Đã duyệt tuân thủ</span>';
        } else if (p.compliance_status === "rejected") {
          compBadge = '<span class="ff-compliance-rejected">Bị từ chối</span>';
        }

        const isSuperAdmin = currentUser?.role === "super_admin";

        return `
          <tr>
            <td><code>${escapeHtml(p.id)}</code></td>
            <td><strong>${escapeHtml(p.name)}</strong></td>
            <td><span class="badge ${p.status === "active" ? "badge-success" : "badge-secondary"}">${escapeHtml(p.status)}</span></td>
            <td>${compBadge}</td>
            <td><strong>${Number(p.available_accounts || 0).toLocaleString("vi-VN")}</strong> / ${Number(p.total_accounts || 0).toLocaleString("vi-VN")}</td>
            <td><span class="badge badge-info">${Number(p.linked_products_count || 0)} sản phẩm</span></td>
            <td>
              <div class="ff-flex-actions">
                <button type="button" class="btn btn-secondary btn-sm btn-edit-pool" data-id="${escapeHtml(p.id)}" data-name="${escapeHtml(p.name)}" data-desc="${escapeHtml(p.description || "")}" data-status="${escapeHtml(p.status)}">Sửa</button>
                <button type="button" class="btn btn-secondary btn-sm btn-link-prod" data-id="${escapeHtml(p.id)}">Gắn SP</button>
                ${isSuperAdmin ? `<button type="button" class="btn btn-primary btn-sm btn-open-compliance" data-id="${escapeHtml(p.id)}" data-status="${escapeHtml(p.compliance_status || "")}" data-ref="${escapeHtml(p.authorization_reference || "")}">Duyệt Legal</button>` : ""}
              </div>
            </td>
          </tr>
        `;
      }).join("");

      bindPoolRowActions();
    } catch (err) {
      tbody.innerHTML = `<tr><td colspan='7' class='table-empty-cell text-danger'>Lỗi: ${escapeHtml(err.message)}</td></tr>`;
    }
  }

  function populatePoolDropdowns(pools) {
    const selects = [
      document.getElementById("inv-pool-select"),
      document.getElementById("import-pool-select"),
      document.getElementById("prob-pool-select"),
    ];

    selects.forEach((sel) => {
      if (!sel) return;
      const currentVal = sel.value;
      sel.innerHTML = "<option value=''>-- Chọn nhóm kho --</option>" + pools.map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)} (${escapeHtml(p.status)})</option>`).join("");
      if (currentVal && pools.some((p) => p.id === currentVal)) {
        sel.value = currentVal;
      } else if (pools.length > 0 && !sel.value) {
        sel.value = pools[0].id;
      }
    });
  }

  function bindPoolRowActions() {
    document.querySelectorAll(".btn-edit-pool").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.getAttribute("data-id");
        const name = btn.getAttribute("data-name");
        const desc = btn.getAttribute("data-desc");
        const status = btn.getAttribute("data-status");

        document.getElementById("modal-pool-title").textContent = "Cập Nhật Nhóm Kho";
        document.getElementById("pool-modal-id").value = id;
        document.getElementById("pool-name-input").value = name;
        document.getElementById("pool-desc-input").value = desc;
        document.getElementById("pool-status-select").value = status;
        document.getElementById("modal-pool").classList.remove("is-hidden");
      });
    });

    document.querySelectorAll(".btn-link-prod").forEach((btn) => {
      btn.addEventListener("click", () => {
        const poolId = btn.getAttribute("data-id");
        document.getElementById("link-pool-id").value = poolId;
        document.getElementById("link-product-id-input").value = "";
        document.getElementById("link-enabled-select").value = "0";
        document.getElementById("modal-link-product").classList.remove("is-hidden");
      });
    });

    document.querySelectorAll(".btn-open-compliance").forEach((btn) => {
      btn.addEventListener("click", () => {
        const poolId = btn.getAttribute("data-id");
        const status = btn.getAttribute("data-status");
        const ref = btn.getAttribute("data-ref");

        document.getElementById("compliance-pool-id").value = poolId;
        document.getElementById("compliance-status-select").value = status === "approved" ? "approved" : "unverified";
        document.getElementById("compliance-ref-input").value = ref || "";
        document.getElementById("modal-compliance").classList.remove("is-hidden");
      });
    });
  }

  // 3. INVENTORY
  async function loadInventory() {
    const poolId = document.getElementById("inv-pool-select")?.value;
    const tbody = document.getElementById("inventory-tbody");
    if (!tbody) return;

    if (!poolId) {
      tbody.innerHTML = "<tr><td colspan='8' class='table-empty-cell'>Vui lòng chọn nhóm kho để xem danh sách tài khoản.</td></tr>";
      return;
    }

    tbody.innerHTML = "<tr><td colspan='8' class='table-empty-cell'>Đang tải danh sách tài khoản...</td></tr>";

    const rarity = document.getElementById("inv-rarity-filter")?.value || "";
    const status = document.getElementById("inv-status-filter")?.value || "";
    const search = document.getElementById("inv-search-input")?.value || "";

    const params = new URLSearchParams({
      limit: String(inventoryPageSize),
      offset: String(currentInventoryPage * inventoryPageSize),
    });
    if (rarity) params.set("rarity_tier", rarity);
    if (status) params.set("status", status);
    if (search) params.set("search", search);

    try {
      const res = await fetch(`/api/v1/admin/ff-blindbox/pools/${encodeURIComponent(poolId)}/accounts?${params.toString()}`, {
        credentials: "same-origin",
      });
      const json = await res.json();
      if (!json.success || !json.data?.items) {
        tbody.innerHTML = "<tr><td colspan='8' class='table-empty-cell'>Không thể tải danh sách tài khoản.</td></tr>";
        return;
      }

      const items = json.data.items;
      const total = json.data.total || 0;

      const pageInfo = document.getElementById("inv-page-info");
      if (pageInfo) {
        const start = currentInventoryPage * inventoryPageSize + 1;
        const end = Math.min(total, (currentInventoryPage + 1) * inventoryPageSize);
        pageInfo.textContent = total > 0 ? `Hiển thị ${start} - ${end} trên tổng số ${total} tài khoản` : "Không có dữ liệu";
      }

      if (items.length === 0) {
        tbody.innerHTML = "<tr><td colspan='8' class='table-empty-cell'>Không có tài khoản nào phù hợp với bộ lọc.</td></tr>";
        return;
      }

      tbody.innerHTML = items.map((a) => {
        const rarityRaw = String(a.rarity_tier || "common").trim().toLowerCase();
        const safeRarity = /^[a-z0-9_-]+$/.test(rarityRaw) ? rarityRaw : "common";
        const badgeClass = `ff-badge-${safeRarity}`;
        const isDelivered = a.status === "delivered";

        let metaStr = "-";
        if (a.public_metadata) {
          const m = a.public_metadata;
          const parts = [];
          if (m.level) parts.push(`Lv: ${m.level}`);
          if (m.rank) parts.push(`Rank: ${m.rank}`);
          if (m.skin_count) parts.push(`Skins: ${m.skin_count}`);
          if (parts.length > 0) metaStr = parts.join(" | ");
        }

        return `
          <tr>
            <td><code>${escapeHtml(a.id)}</code></td>
            <td><span class="${badgeClass}">${escapeHtml(a.rarity_tier || "common")}</span></td>
            <td><strong>${Number(a.weight || 1)}</strong></td>
            <td><span class="ff-text-meta">${escapeHtml(metaStr)}</span></td>
            <td><span class="badge ${a.status === "available" ? "badge-success" : (a.status === "delivered" ? "badge-info" : "badge-danger")}">${escapeHtml(a.status)}</span></td>
            <td>${a.order_id ? `<code>${escapeHtml(a.order_id)}</code> (unit #${Number(a.unit_index ?? 0)})` : "-"}</td>
            <td>${a.delivered_at ? escapeHtml(new Date(a.delivered_at).toLocaleString("vi-VN")) : "-"}</td>
            <td>
              <div class="ff-flex-actions-sm">
                <button type="button" class="btn btn-secondary btn-sm btn-quarantine" data-id="${escapeHtml(a.id)}" ${isDelivered ? "disabled title='Tài khoản đã bàn giao không thể cách ly'" : ""}>Cách ly</button>
                <button type="button" class="btn btn-secondary btn-sm btn-void" data-id="${escapeHtml(a.id)}" ${isDelivered ? "disabled title='Tài khoản đã bàn giao không thể hủy'" : ""}>Hủy</button>
              </div>
            </td>
          </tr>
        `;
      }).join("");

      bindInventoryRowActions();
    } catch (err) {
      tbody.innerHTML = `<tr><td colspan='8' class='table-empty-cell text-danger'>Lỗi: ${escapeHtml(err.message)}</td></tr>`;
    }
  }

  function bindInventoryRowActions() {
    document.querySelectorAll(".btn-quarantine").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.getAttribute("data-id");
        if (!confirm(`Bạn có chắc muốn chuyển tài khoản '${id}' sang trạng thái CÁCH LY (quarantined)?`)) return;
        try {
          const res = await fetch(`/api/v1/admin/ff-blindbox/accounts/${encodeURIComponent(id)}/quarantine`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ reason: "Admin manual quarantine" }),
            credentials: "same-origin",
          });
          const json = await res.json();
          if (json.success) {
            alert("Đã cách ly tài khoản thành công.");
            loadInventory();
          } else {
            alert(json.error?.message || "Lỗi khi cách ly tài khoản.");
          }
        } catch (e) {
          alert(`Lỗi kết nối: ${e.message}`);
        }
      });
    });

    document.querySelectorAll(".btn-void").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.getAttribute("data-id");
        if (!confirm(`Bạn có chắc muốn HỦY BỎ (void) tài khoản '${id}'? Thao tác không thể hoàn tác.`)) return;
        try {
          const res = await fetch(`/api/v1/admin/ff-blindbox/accounts/${encodeURIComponent(id)}/void`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ reason: "Admin manual void" }),
            credentials: "same-origin",
          });
          const json = await res.json();
          if (json.success) {
            alert("Đã hủy bỏ tài khoản thành công.");
            loadInventory();
          } else {
            alert(json.error?.message || "Lỗi khi hủy tài khoản.");
          }
        } catch (e) {
          alert(`Lỗi kết nối: ${e.message}`);
        }
      });
    });
  }

  // 4. IMPORT (JSONL)
  async function loadBatches() {
    const poolId = document.getElementById("import-pool-select")?.value;
    const tbody = document.getElementById("batches-tbody");
    if (!tbody || !poolId) return;

    try {
      const res = await fetch(`/api/v1/admin/ff-blindbox/pools/${encodeURIComponent(poolId)}/batches`, {
        credentials: "same-origin",
      });
      const json = await res.json();
      if (!json.success || !json.data?.batches) {
        tbody.innerHTML = "<tr><td colspan='8' class='table-empty-cell'>Không có lịch sử nhập cho nhóm kho này.</td></tr>";
        return;
      }

      const batches = json.data.batches;
      if (batches.length === 0) {
        tbody.innerHTML = "<tr><td colspan='8' class='table-empty-cell'>Chưa có đợt nhập nào.</td></tr>";
        return;
      }

      tbody.innerHTML = batches.map((b) => `
        <tr>
          <td><code>${escapeHtml(b.id)}</code></td>
          <td>${escapeHtml(b.imported_by_name || "Admin")}</td>
          <td>${Number(b.total_lines || 0)}</td>
          <td><strong class="ff-stat-success">${Number(b.added_count || 0)}</strong></td>
          <td><span class="ff-stat-warning">${Number(b.duplicate_count || 0)}</span></td>
          <td><span class="ff-stat-danger">${Number(b.invalid_count || 0)}</span></td>
          <td><span class="badge ${b.status === "completed" ? "badge-success" : "badge-danger"}">${escapeHtml(b.status)}</span></td>
          <td>${escapeHtml(new Date(b.created_at).toLocaleString("vi-VN"))}</td>
        </tr>
      `).join("");
    } catch {}
  }

  // Preview Import button
  const btnPreview = document.getElementById("btn-preview-import");
  const btnConfirm = document.getElementById("btn-confirm-import");

  if (btnPreview) {
    btnPreview.addEventListener("click", async () => {
      const poolId = document.getElementById("import-pool-select")?.value;
      const rawText = document.getElementById("import-jsonl-text")?.value;

      if (!poolId) {
        alert("Vui lòng chọn nhóm kho.");
        return;
      }
      if (!rawText || !rawText.trim()) {
        alert("Vui lòng dán nội dung JSONL cần nhập.");
        return;
      }

      btnPreview.disabled = true;
      btnPreview.textContent = "Đang kiểm tra...";

      try {
        const res = await fetch(`/api/v1/admin/ff-blindbox/pools/${encodeURIComponent(poolId)}/accounts/preview`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ rawJsonlText: rawText }),
          credentials: "same-origin",
        });
        const json = await res.json();
        btnPreview.disabled = false;
        btnPreview.textContent = "1. Xem trước & Kiểm tra Trùng lặp";

        if (!json.success || !json.data) {
          alert(json.error?.message || "Lỗi kiểm tra dữ liệu.");
          return;
        }

        const d = json.data;
        const resultsPanel = document.getElementById("import-preview-results");
        if (resultsPanel) resultsPanel.hidden = false;

        document.getElementById("prev-total").textContent = d.totalLines || 0;
        document.getElementById("prev-valid").textContent = d.validCount || 0;
        document.getElementById("prev-dup").textContent = d.duplicateCount || 0;
        document.getElementById("prev-err").textContent = d.invalidCount || 0;

        const errList = document.getElementById("prev-error-list");
        if (errList) {
          const errorLines = [];
          (d.errors || []).forEach((e) => errorLines.push(`• Dòng ${e.line}: ${escapeHtml(e.message)}`));
          (d.duplicates || []).forEach((dup) => errorLines.push(`• Dòng ${dup.line}: Trùng lặp (${escapeHtml(dup.reason)})`));
          errList.innerHTML = errorLines.join("<br>");
        }

        if (btnConfirm) {
          btnConfirm.disabled = d.validCount === 0;
        }
      } catch (err) {
        btnPreview.disabled = false;
        btnPreview.textContent = "1. Xem trước & Kiểm tra Trùng lặp";
        alert(`Lỗi kết nối: ${err.message}`);
      }
    });
  }

  // Confirm Import button
  if (btnConfirm) {
    btnConfirm.addEventListener("click", async () => {
      const poolId = document.getElementById("import-pool-select")?.value;
      const rawText = document.getElementById("import-jsonl-text")?.value;
      if (!poolId || !rawText) return;

      btnConfirm.disabled = true;
      btnConfirm.textContent = "Đang mã hóa & nhập kho...";

      const idempotencyKey = `import_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;

      try {
        const res = await fetch(`/api/v1/admin/ff-blindbox/pools/${encodeURIComponent(poolId)}/accounts/import`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": idempotencyKey,
          },
          body: JSON.stringify({ rawJsonlText: rawText, idempotencyKey }),
          credentials: "same-origin",
        });
        const json = await res.json();
        btnConfirm.disabled = false;
        btnConfirm.textContent = "2. Xác nhận Mã hóa & Nhập kho";

        if (json.success && json.data) {
          alert(`Nhập kho thành công!\nĐã thêm: ${json.data.addedCount} tài khoản.\nTrùng lặp: ${json.data.duplicateCount}`);
          document.getElementById("import-jsonl-text").value = "";
          document.getElementById("import-preview-results").hidden = true;
          btnConfirm.disabled = true;
          loadBatches();
          loadOverview();
        } else {
          alert(json.error?.message || "Lỗi khi nhập kho.");
        }
      } catch (err) {
        btnConfirm.disabled = false;
        btnConfirm.textContent = "2. Xác nhận Mã hóa & Nhập kho";
        alert(`Lỗi kết nối: ${err.message}`);
      }
    });
  }

  // 5. PROBABILITY
  async function loadProbability() {
    const poolId = document.getElementById("prob-pool-select")?.value;
    const tbody = document.getElementById("odds-tbody");
    if (!tbody || !poolId) return;

    tbody.innerHTML = "<tr><td colspan='5' class='table-empty-cell'>Đang tính toán xác suất...</td></tr>";

    try {
      const res = await fetch(`/api/v1/admin/ff-blindbox/pools/${encodeURIComponent(poolId)}`, {
        credentials: "same-origin",
      });
      const json = await res.json();
      if (!json.success || !json.data?.stats) {
        tbody.innerHTML = "<tr><td colspan='5' class='table-empty-cell'>Không thể tính xác suất.</td></tr>";
        return;
      }

      const oddsList = json.data.stats.odds_by_tier || [];
      if (oddsList.length === 0) {
        tbody.innerHTML = "<tr><td colspan='5' class='table-empty-cell'>Chưa có tài khoản nào trong nhóm kho này.</td></tr>";
        return;
      }

      tbody.innerHTML = oddsList.map((o) => {
        const rarityRaw = String(o.rarity_tier || "common").trim().toLowerCase();
        const safeRarity = /^[a-z0-9_-]+$/.test(rarityRaw) ? rarityRaw : "common";
        return `
        <tr>
          <td><span class="ff-badge-${safeRarity}">${escapeHtml(o.rarity_tier || "common")}</span></td>
          <td>${Number(o.account_count || 0).toLocaleString("vi-VN")}</td>
          <td><strong>${Number(o.available_count || 0).toLocaleString("vi-VN")}</strong></td>
          <td>${Number(o.available_weight || 0).toLocaleString("vi-VN")}</td>
          <td><strong class="ff-odds-highlight">${escapeHtml(String(o.odds_percentage ?? 0))}%</strong></td>
        </tr>
      `;
      }).join("");
    } catch (e) {
      tbody.innerHTML = `<tr><td colspan='5' class='table-empty-cell text-danger'>Lỗi: ${escapeHtml(e.message)}</td></tr>`;
    }
  }

  // 6. DELIVERIES
  async function loadDeliveries() {
    const tbody = document.getElementById("deliveries-tbody");
    if (!tbody) return;
    tbody.innerHTML = "<tr><td colspan='7' class='table-empty-cell'>Đang tải lịch sử bàn giao...</td></tr>";

    try {
      const res = await fetch("/api/v1/admin/ff-blindbox/history?limit=50", { credentials: "same-origin" });
      const json = await res.json();
      if (!json.success || !json.data?.deliveries) {
        tbody.innerHTML = "<tr><td colspan='7' class='table-empty-cell'>Không có dữ liệu bàn giao.</td></tr>";
        return;
      }

      const deliveries = json.data.deliveries;
      if (deliveries.length === 0) {
        tbody.innerHTML = "<tr><td colspan='7' class='table-empty-cell'>Chưa có tài khoản nào được bàn giao.</td></tr>";
        return;
      }

      tbody.innerHTML = deliveries.map((d) => {
        const rarityRaw = String(d.rarity_snapshot || "common").trim().toLowerCase();
        const rarityClass = /^[a-z0-9_-]+$/.test(rarityRaw) ? rarityRaw : "common";
        return `
        <tr>
          <td><code>${escapeHtml(d.id)}</code></td>
          <td><strong>${escapeHtml(d.order_code)}</strong></td>
          <td>${escapeHtml(d.customer_email || d.customer_name || "Khách hàng")}</td>
          <td>${escapeHtml(d.product_name || d.product_id)}</td>
          <td>Đơn vị #${escapeHtml(d.unit_index ?? 0)}</td>
          <td><span class="ff-badge-${rarityClass}">${escapeHtml(d.rarity_snapshot || "common")}</span></td>
          <td>${escapeHtml(new Date(d.delivered_at).toLocaleString("vi-VN"))}</td>
        </tr>
      `;
      }).join("");
    } catch (e) {
      tbody.innerHTML = `<tr><td colspan='7' class='table-empty-cell text-danger'>Lỗi: ${escapeHtml(e.message)}</td></tr>`;
    }
  }

  // Modals event handling
  const btnCreatePool = document.getElementById("btn-create-pool");
  if (btnCreatePool) {
    btnCreatePool.addEventListener("click", () => {
      document.getElementById("modal-pool-title").textContent = "Tạo Nhóm Kho Free Fire Mới";
      document.getElementById("pool-modal-id").value = "";
      document.getElementById("pool-name-input").value = "";
      document.getElementById("pool-desc-input").value = "";
      document.getElementById("pool-status-select").value = "draft";
      document.getElementById("modal-pool").classList.remove("is-hidden");
    });
  }

  document.querySelectorAll(".btn-close-modal, .btn-cancel-pool").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.getElementById("modal-pool").classList.add("is-hidden");
    });
  });

  const btnSavePool = document.getElementById("btn-save-pool");
  if (btnSavePool) {
    btnSavePool.addEventListener("click", async () => {
      const id = document.getElementById("pool-modal-id").value;
      const name = document.getElementById("pool-name-input").value.trim();
      const desc = document.getElementById("pool-desc-input").value.trim();
      const status = document.getElementById("pool-status-select").value;

      if (!name) {
        alert("Vui lòng nhập tên nhóm kho.");
        return;
      }

      btnSavePool.disabled = true;
      try {
        const url = id ? `/api/v1/admin/ff-blindbox/pools/${encodeURIComponent(id)}` : "/api/v1/admin/ff-blindbox/pools";
        const method = id ? "PUT" : "POST";

        const res = await fetch(url, {
          method,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name, description: desc, status }),
          credentials: "same-origin",
        });
        const json = await res.json();
        btnSavePool.disabled = false;

        if (json.success) {
          alert("Lưu nhóm kho thành công.");
          document.getElementById("modal-pool").classList.add("is-hidden");
          loadPools();
          loadOverview();
        } else {
          alert(json.error?.message || "Lỗi lưu nhóm kho.");
        }
      } catch (err) {
        btnSavePool.disabled = false;
        alert(`Lỗi kết nối: ${err.message}`);
      }
    });
  }

  // Compliance submit (Super Admin)
  document.querySelectorAll(".btn-close-compliance, .btn-cancel-compliance").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.getElementById("modal-compliance").classList.add("is-hidden");
    });
  });

  const btnSubmitCompliance = document.getElementById("btn-submit-compliance");
  if (btnSubmitCompliance) {
    btnSubmitCompliance.addEventListener("click", async () => {
      const poolId = document.getElementById("compliance-pool-id").value;
      const compliance_status = document.getElementById("compliance-status-select").value;
      const authorization_reference = document.getElementById("compliance-ref-input").value.trim();

      if (compliance_status === "approved" && !authorization_reference) {
        alert("Vui lòng nhập mã tham chiếu văn bản ủy quyền khi phê duyệt.");
        return;
      }

      btnSubmitCompliance.disabled = true;
      try {
        const res = await fetch(`/api/v1/admin/ff-blindbox/pools/${encodeURIComponent(poolId)}/compliance`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ compliance_status, authorization_reference }),
          credentials: "same-origin",
        });
        const json = await res.json();
        btnSubmitCompliance.disabled = false;

        if (json.success) {
          alert("Cập nhật phê duyệt tuân thủ (Compliance Gate) thành công.");
          document.getElementById("modal-compliance").classList.add("is-hidden");
          loadPools();
        } else {
          alert(json.error?.message || "Lỗi phê duyệt.");
        }
      } catch (err) {
        btnSubmitCompliance.disabled = false;
        alert(`Lỗi: ${err.message}`);
      }
    });
  }

  // Link Product submit
  document.querySelectorAll(".btn-close-link, .btn-cancel-link").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.getElementById("modal-link-product").classList.add("is-hidden");
    });
  });

  const btnSaveLink = document.getElementById("btn-save-product-link");
  if (btnSaveLink) {
    btnSaveLink.addEventListener("click", async () => {
      const poolId = document.getElementById("link-pool-id").value;
      const productId = document.getElementById("link-product-id-input").value.trim();
      const enabled = Number(document.getElementById("link-enabled-select").value) || 0;

      if (!productId) {
        alert("Vui lòng nhập mã sản phẩm ZevX.");
        return;
      }

      btnSaveLink.disabled = true;
      try {
        const res = await fetch(`/api/v1/admin/ff-blindbox/products/${encodeURIComponent(productId)}/config`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ poolId, enabled }),
          credentials: "same-origin",
        });
        const json = await res.json();
        btnSaveLink.disabled = false;

        if (json.success) {
          alert("Liên kết sản phẩm với pool thành công.");
          document.getElementById("modal-link-product").classList.add("is-hidden");
          loadPools();
        } else {
          alert(json.error?.message || "Lỗi liên kết sản phẩm.");
        }
      } catch (err) {
        btnSaveLink.disabled = false;
        alert(`Lỗi: ${err.message}`);
      }
    });
  }

  // Cleanup holds button
  const btnCleanupHolds = document.getElementById("btn-cleanup-holds");
  if (btnCleanupHolds) {
    btnCleanupHolds.addEventListener("click", async () => {
      btnCleanupHolds.disabled = true;
      try {
        const res = await fetch("/api/v1/admin/ff-blindbox/holds/cleanup", {
          method: "POST",
          credentials: "same-origin",
        });
        const json = await res.json();
        btnCleanupHolds.disabled = false;
        if (json.success) {
          alert(`Đã giải phóng ${json.data?.changes || 0} hold hết hạn.`);
          loadOverview();
        }
      } catch (e) {
        btnCleanupHolds.disabled = false;
        alert(`Lỗi: ${e.message}`);
      }
    });
  }

  // Dropdown filter changes
  document.getElementById("inv-pool-select")?.addEventListener("change", () => {
    currentInventoryPage = 0;
    loadInventory();
  });
  document.getElementById("btn-refresh-inventory")?.addEventListener("click", () => {
    currentInventoryPage = 0;
    loadInventory();
  });
  document.getElementById("btn-inv-prev")?.addEventListener("click", () => {
    if (currentInventoryPage > 0) {
      currentInventoryPage--;
      loadInventory();
    }
  });
  document.getElementById("btn-inv-next")?.addEventListener("click", () => {
    currentInventoryPage++;
    loadInventory();
  });
  document.getElementById("import-pool-select")?.addEventListener("change", loadBatches);
  document.getElementById("prob-pool-select")?.addEventListener("change", loadProbability);

  function escapeHtml(str) {
    if (str === null || str === undefined) return "";
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#039;");
  }

  // Initialize
  checkAdminAuth();
  loadOverview();
});
