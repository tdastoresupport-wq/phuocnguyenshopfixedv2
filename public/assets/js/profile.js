/**
 * Phước Nguyễn Store — Customer Profile & Account Overview Controller (profile.js)
 *
 * - Enforces ZevXAuth.requireAuth()
 * - Displays real customer metrics, recent orders, and profile update form
 * - Escapes all strings safely
 */
(() => {
  "use strict";

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function formatVnd(amount) {
    return Number(amount || 0).toLocaleString("vi-VN") + " ₫";
  }

  function formatDate(isoStr) {
    if (!isoStr) return "--";
    try {
      const d = new Date(isoStr);
      return d.toLocaleDateString("vi-VN", {
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      });
    } catch {
      return String(isoStr);
    }
  }

  function getOrderStatusBadge(status) {
    const map = {
      pending: { label: "Chờ xử lý", class: "badge-warning" },
      processing: { label: "Đang chuẩn bị", class: "badge-info" },
      shipping: { label: "Đang bàn giao", class: "badge-primary" },
      completed: { label: "Hoàn tất", class: "badge-success" },
      cancelled: { label: "Đã hủy", class: "badge-danger" },
      refunded: { label: "Đã hoàn tiền", class: "badge-secondary" },
    };
    const s = map[status] || { label: escapeHtml(status), class: "badge-secondary" };
    return `<span class="badge ${s.class}">${s.label}</span>`;
  }

  function getPaymentStatusBadge(status) {
    const map = {
      unpaid: { label: "Chưa thanh toán", class: "badge-warning" },
      paid: { label: "Đã thanh toán", class: "badge-success" },
      refunded: { label: "Đã hoàn", class: "badge-secondary" },
      failed: { label: "Thất bại", class: "badge-danger" },
    };
    const s = map[status] || { label: escapeHtml(status), class: "badge-secondary" };
    return `<span class="badge ${s.class}">${s.label}</span>`;
  }

  async function initProfile() {
    if (!window.ZevXAuth) return;

    const user = await window.ZevXAuth.requireAuth("/profile.html");
    if (!user) return;

    // Hydrate đầy đủ hồ sơ từ GET /api/v1/account/profile (D1 authoritative)
    let profile = user;
    if (window.ZevXAPI && typeof window.ZevXAPI.getProfile === "function") {
      try {
        const profileData = await window.ZevXAPI.getProfile();
        if (profileData?.user) {
          profile = profileData.user;
        }
      } catch (err) {
        console.warn("[PhuocNguyen Profile] Không thể tải hồ sơ chi tiết từ server:", err);
      }
    }

    const sidebarContainer = document.getElementById("account-sidebar-container");
    if (sidebarContainer && window.ZevXAccount) {
      sidebarContainer.replaceChildren(
        window.ZevXAccount.renderSidebar(profile, "profile")
      );
    }

    const welcomeUserName = document.getElementById("welcome-user-name");
    if (welcomeUserName) {
      welcomeUserName.textContent = `Xin chào, ${
        profile.full_name || profile.username
      }!`;
    }

    const usernameInput = document.getElementById("profile-username");
    const emailInput = document.getElementById("profile-email");
    const fullNameInput = document.getElementById("profile-fullname");
    const phoneInput = document.getElementById("profile-phone");
    const roleInput = document.getElementById("profile-role");
    const createdAtInput = document.getElementById("profile-created-at");

    if (usernameInput) usernameInput.value = profile.username || "";
    if (emailInput) emailInput.value = profile.email || "";
    if (fullNameInput) fullNameInput.value = profile.full_name || "";
    if (phoneInput) phoneInput.value = profile.phone || "";
    if (roleInput) {
      roleInput.value =
        profile.role === "admin" || profile.role === "super_admin"
          ? "Quản trị viên"
          : "Khách hàng";
    }
    if (createdAtInput) {
      createdAtInput.value = profile.created_at
        ? new Date(profile.created_at).toLocaleDateString("vi-VN", {
            dateStyle: "long",
          })
        : "--";
    }

    try {
      const dashboard = await window.ZevXAPI.getAccountDashboard();
      const stats = dashboard?.stats || {};
      const recentOrders = dashboard?.recent_orders || [];

      const totalOrdersEl = document.getElementById("stat-total-orders");
      const totalSpentEl = document.getElementById("stat-total-spent");
      const pendingOrdersEl = document.getElementById("stat-pending-orders");
      const completedOrdersEl = document.getElementById(
        "stat-completed-orders"
      );

      if (totalOrdersEl)
        totalOrdersEl.textContent = String(stats.total_orders ?? 0);
      if (totalSpentEl)
        totalSpentEl.textContent = formatVnd(stats.total_spent ?? 0);
      if (pendingOrdersEl) {
        const pendingCount =
          (Number(stats.pending_orders) || 0) +
          (Number(stats.processing_orders) || 0);
        pendingOrdersEl.textContent = String(pendingCount);
      }
      if (completedOrdersEl)
        completedOrdersEl.textContent = String(stats.completed_orders ?? 0);

      const recentContainer = document.getElementById("recent-orders-container");
      if (recentContainer) {
        if (!recentOrders || recentOrders.length === 0) {
          recentContainer.innerHTML = `
            <div class="empty-state-box">
              <div class="store-state-visual" data-state="empty" aria-hidden="true"></div>
              <p class="empty-state-title">Chưa có đơn hàng nào</p>
              <p class="empty-state-desc">Bạn chưa đặt đơn hàng nào tại Phước Nguyễn Store. Khám phá danh mục vật phẩm để bắt đầu.</p>
              <a href="/products.html" class="btn btn-primary btn-sm">Khám phá sản phẩm</a>
            </div>
          `;
        } else {
          let html = `
            <div class="table-responsive">
              <table class="account-orders-table">
                <thead>
                  <tr>
                    <th>Mã đơn</th>
                    <th>Thời gian</th>
                    <th>Số món</th>
                    <th>Tổng tiền</th>
                    <th>Thanh toán</th>
                    <th>Trạng thái</th>
                    <th class="text-right">Thao tác</th>
                  </tr>
                </thead>
                <tbody>
          `;

          recentOrders.forEach((order) => {
            html += `
              <tr>
                <td><a href="/order-detail.html?code=${encodeURIComponent(
                  order.order_code
                )}" class="order-code-badge">${escapeHtml(
              order.order_code
            )}</a></td>
                <td class="text-muted text-sm">${escapeHtml(
                  formatDate(order.created_at)
                )}</td>
                <td>${Number(order.items_count || 1)} món</td>
                <td><strong class="text-accent">${formatVnd(
                  order.total_amount
                )}</strong></td>
                <td>${getPaymentStatusBadge(order.payment_status)}</td>
                <td>${getOrderStatusBadge(order.order_status)}</td>
                <td class="text-right">
                  <a href="/order-detail.html?code=${encodeURIComponent(
                    order.order_code
                  )}" class="btn btn-outline btn-xs">
                    Chi tiết
                  </a>
                </td>
              </tr>
            `;
          });

          html += `
                </tbody>
              </table>
            </div>
          `;
          recentContainer.innerHTML = html;
        }
      }
    } catch {
      const recentContainer = document.getElementById("recent-orders-container");
      if (recentContainer) {
        recentContainer.innerHTML = `
          <div class="error-state-box">
            <p class="state-desc">Chưa thể tải thống kê đơn hàng gần đây. Vui lòng tải lại trang sau ít phút.</p>
          </div>
        `;
      }
    }

    const profileForm = document.getElementById("profile-form");
    const saveBtn = document.getElementById("btn-save-profile");
    const errFullName = document.getElementById("err-profile-fullname");
    const errPhone = document.getElementById("err-profile-phone");

    if (profileForm) {
      profileForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        if (errFullName) errFullName.textContent = "";
        if (errPhone) errPhone.textContent = "";

        const newFullName = fullNameInput ? fullNameInput.value.trim() : "";
        const newPhone = phoneInput ? phoneInput.value.trim() : "";

        let hasError = false;
        if (!newFullName || newFullName.length < 2) {
          if (errFullName)
            errFullName.textContent = "Họ và tên cần có ít nhất 2 ký tự.";
          hasError = true;
        }

        if (newPhone) {
          const phoneClean = newPhone.replace(/[\s\-().]/g, "");
          if (!/^\+?[0-9]{8,15}$/.test(phoneClean)) {
            if (errPhone)
              errPhone.textContent =
                "Số điện thoại không hợp lệ (8–15 chữ số).";
            hasError = true;
          }
        }

        if (hasError) return;

        if (saveBtn) {
          saveBtn.disabled = true;
          saveBtn.textContent = "Đang lưu...";
        }

        try {
          const res = await window.ZevXAPI.updateProfile({
            full_name: newFullName,
            phone: newPhone || null,
          });

          const updatedUser = res?.user || res?.data?.user;
          if (!updatedUser) {
            throw new Error("Phản hồi máy chủ không hợp lệ sau khi lưu hồ sơ.");
          }

          // Cập nhật các input form từ dữ liệu chân lý do server D1 trả về (Read-after-write)
          if (fullNameInput) fullNameInput.value = updatedUser.full_name || "";
          if (phoneInput) phoneInput.value = updatedUser.phone || "";
          if (createdAtInput && updatedUser.created_at) {
            createdAtInput.value = new Date(updatedUser.created_at).toLocaleDateString("vi-VN", {
              dateStyle: "long",
            });
          }

          if (window.ZevXNotification) {
            window.ZevXNotification.success(
              "Đã cập nhật thông tin hồ sơ cá nhân."
            );
          }

          if (welcomeUserName) {
            welcomeUserName.textContent = `Xin chào, ${
              updatedUser.full_name || updatedUser.username || newFullName
            }!`;
          }
          if (sidebarContainer && window.ZevXAccount) {
            sidebarContainer.replaceChildren(
              window.ZevXAccount.renderSidebar(
                updatedUser,
                "profile"
              )
            );
          }

          window.dispatchEvent(new CustomEvent("zevx:auth-updated"));
        } catch (err) {
          if (window.ZevXNotification) {
            window.ZevXNotification.error(
              err.message || "Không thể cập nhật hồ sơ."
            );
          }
        } finally {
          if (saveBtn) {
            saveBtn.disabled = false;
            saveBtn.textContent = "Lưu thay đổi";
          }
        }
      });
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initProfile);
  } else {
    initProfile();
  }
})();
