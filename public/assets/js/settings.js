/**
 * ZevX Store — Security Settings & Active Sessions Controller (settings.js)
 *
 * - Fixes session array parsing from ZevXAPI.getSessions()
 * - Password update with current password verification
 * - Individual & bulk session revocation with accessible confirmation modal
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

  function parseDeviceHint(ua) {
    if (!ua) return "Thiết bị trình duyệt web";
    const uaLower = ua.toLowerCase();
    let browser = "Trình duyệt web";
    if (uaLower.includes("edg/")) browser = "Microsoft Edge";
    else if (uaLower.includes("chrome/")) browser = "Google Chrome";
    else if (uaLower.includes("firefox/")) browser = "Mozilla Firefox";
    else if (uaLower.includes("safari/") && !uaLower.includes("chrome"))
      browser = "Apple Safari";

    let os = "Máy tính";
    if (uaLower.includes("windows")) os = "Windows";
    else if (uaLower.includes("macintosh") || uaLower.includes("mac os"))
      os = "macOS";
    else if (uaLower.includes("iphone") || uaLower.includes("ipad")) os = "iOS";
    else if (uaLower.includes("android")) os = "Android";
    else if (uaLower.includes("linux")) os = "Linux";

    return `${browser} trên ${os}`;
  }

  function openConfirmModal(title, message, confirmLabel, onConfirm) {
    let modal = document.getElementById("settings-confirm-modal");
    if (modal) modal.remove();

    modal = document.createElement("div");
    modal.id = "settings-confirm-modal";
    modal.className = "modal-backdrop is-open";
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");

    modal.innerHTML = `
      <div class="modal-dialog">
        <div class="modal-header">
          <h3 class="modal-title">${escapeHtml(title)}</h3>
          <button type="button" class="drawer-close-btn" id="btn-modal-x" aria-label="Đóng">×</button>
        </div>
        <div class="modal-body">
          <p>${escapeHtml(message)}</p>
        </div>
        <div class="modal-footer">
          <button type="button" class="btn btn-outline btn-sm" id="btn-modal-cancel">Hủy bỏ</button>
          <button type="button" class="btn btn-danger btn-sm" id="btn-modal-confirm">${escapeHtml(
            confirmLabel
          )}</button>
        </div>
      </div>
    `;

    document.body.appendChild(modal);
    const close = () => modal.remove();
    modal.querySelector("#btn-modal-x")?.addEventListener("click", close);
    modal.querySelector("#btn-modal-cancel")?.addEventListener("click", close);
    modal.addEventListener("click", (e) => {
      if (e.target === modal) close();
    });
    modal.querySelector("#btn-modal-confirm")?.addEventListener("click", () => {
      close();
      onConfirm();
    });
  }

  async function loadSessions() {
    const container = document.getElementById("sessions-list-container");
    if (container) {
      container.innerHTML = `
        <div class="loading-state-box">
          <p class="state-desc">Đang tải danh sách phiên đăng nhập...</p>
        </div>
      `;
    }

    try {
      const data = await window.ZevXAPI.getSessions();
      const sessions = Array.isArray(data) ? data : data?.sessions || [];

      if (!sessions || sessions.length === 0) {
        if (container) {
          container.innerHTML = `
            <div class="empty-state-box">
              <p class="empty-state-title">Chưa ghi nhận phiên đăng nhập nào khác</p>
            </div>
          `;
        }
        return;
      }

      let html = `<div class="sessions-list">`;
      sessions.forEach((s) => {
        const isCurrent = Boolean(s.is_current);
        html += `
          <div class="session-item-row ${isCurrent ? "session-current" : ""}">
            <div class="session-info">
              <div class="session-title-wrap">
                <strong class="session-device-name">${escapeHtml(
                  parseDeviceHint(s.user_agent)
                )}</strong>
                ${
                  isCurrent
                    ? '<span class="badge badge-success">Thiết bị hiện tại</span>'
                    : ""
                }
              </div>
              <div class="session-meta text-muted text-sm">
                <span>IP: <code>${escapeHtml(
                  s.ip_address || "127.0.0.1"
                )}</code></span> &bull;
                <span>Hoạt động: ${escapeHtml(
                  formatDate(s.last_active_at || s.created_at)
                )}</span>
              </div>
            </div>
            <div class="session-actions">
              ${
                !isCurrent
                  ? `<button type="button" class="btn btn-outline btn-xs btn-revoke-session" data-session-id="${escapeHtml(
                      s.id
                    )}">Thu hồi phiên</button>`
                  : ""
              }
            </div>
          </div>
        `;
      });
      html += `</div>`;

      if (container) {
        container.innerHTML = html;

        container.querySelectorAll(".btn-revoke-session").forEach((btn) => {
          btn.addEventListener("click", async () => {
            const sessionId = btn.dataset.sessionId;
            if (!sessionId) return;

            btn.disabled = true;
            btn.textContent = "Đang thu hồi...";

            try {
              await window.ZevXAPI.revokeSession(sessionId);
              window.ZevXNotification?.success(
                "Đã đăng xuất thiết bị được chọn."
              );
              loadSessions();
            } catch (err) {
              btn.disabled = false;
              btn.textContent = "Thu hồi phiên";
              window.ZevXNotification?.error(
                err.message || "Không thể thu hồi phiên đăng nhập."
              );
            }
          });
        });
      }
    } catch (err) {
      if (container) {
        container.innerHTML = `
          <div class="error-state-box">
            <p class="state-desc">Không thể tải danh sách phiên: ${escapeHtml(
              err.message || "Lỗi kết nối"
            )}</p>
            <button type="button" class="btn btn-primary btn-sm" id="btn-retry-sessions">Thử lại</button>
          </div>
        `;
        document
          .getElementById("btn-retry-sessions")
          ?.addEventListener("click", loadSessions);
      }
    }
  }

  async function initSettings() {
    if (!window.ZevXAuth) return;

    const user = await window.ZevXAuth.requireAuth(
      "/login.html?redirect=/settings.html"
    );
    if (!user) return;

    const sidebarContainer = document.getElementById("account-sidebar-container");
    if (sidebarContainer && window.ZevXAccount) {
      sidebarContainer.replaceChildren(
        window.ZevXAccount.renderSidebar(user, "settings")
      );
    }

    function setupPasswordToggle(btnId, inputId) {
      const btn = document.getElementById(btnId);
      const input = document.getElementById(inputId);
      if (btn && input) {
        btn.addEventListener("click", () => {
          const isPassword = input.type === "password";
          input.type = isPassword ? "text" : "password";
          btn.setAttribute(
            "aria-label",
            isPassword ? "Ẩn mật khẩu" : "Hiện mật khẩu"
          );
        });
      }
    }
    setupPasswordToggle("toggle-current-password", "current-password");
    setupPasswordToggle("toggle-new-password", "new-password");

    const passwordForm = document.getElementById("password-form");
    const currentPasswordInput = document.getElementById("current-password");
    const newPasswordInput = document.getElementById("new-password");
    const confirmPasswordInput = document.getElementById("confirm-new-password");
    const submitPasswordBtn = document.getElementById("btn-submit-password");

    const errCurrentPassword = document.getElementById("err-current-password");
    const errNewPassword = document.getElementById("err-new-password");
    const errConfirmPassword = document.getElementById(
      "err-confirm-new-password"
    );

    if (passwordForm) {
      passwordForm.addEventListener("submit", async (e) => {
        e.preventDefault();

        if (errCurrentPassword) errCurrentPassword.textContent = "";
        if (errNewPassword) errNewPassword.textContent = "";
        if (errConfirmPassword) errConfirmPassword.textContent = "";

        const currentPassword = currentPasswordInput
          ? currentPasswordInput.value
          : "";
        const newPassword = newPasswordInput ? newPasswordInput.value : "";
        const confirmPassword = confirmPasswordInput
          ? confirmPasswordInput.value
          : "";

        let hasError = false;

        if (!currentPassword) {
          if (errCurrentPassword)
            errCurrentPassword.textContent = "Vui lòng nhập mật khẩu hiện tại.";
          hasError = true;
        }

        if (!newPassword || newPassword.length < 8) {
          if (errNewPassword)
            errNewPassword.textContent =
              "Mật khẩu mới cần tối thiểu 8 ký tự.";
          hasError = true;
        }

        if (newPassword && newPassword === currentPassword) {
          if (errNewPassword)
            errNewPassword.textContent =
              "Mật khẩu mới không được trùng mật khẩu hiện tại.";
          hasError = true;
        }

        if (newPassword !== confirmPassword) {
          if (errConfirmPassword)
            errConfirmPassword.textContent =
              "Xác nhận mật khẩu mới chưa khớp.";
          hasError = true;
        }

        if (hasError) return;

        if (submitPasswordBtn) {
          submitPasswordBtn.disabled = true;
          submitPasswordBtn.textContent = "Đang cập nhật...";
        }

        try {
          await window.ZevXAPI.changePassword(currentPassword, newPassword);

          window.ZevXNotification?.success(
            "Đổi mật khẩu thành công! Các phiên thiết bị khác đã được thu hồi."
          );

          if (currentPasswordInput) currentPasswordInput.value = "";
          if (newPasswordInput) newPasswordInput.value = "";
          if (confirmPasswordInput) confirmPasswordInput.value = "";

          loadSessions();
        } catch (err) {
          const msg = err.message || "Đổi mật khẩu thất bại.";
          if (
            msg.toLowerCase().includes("mật khẩu hiện tại") ||
            err.code === "INVALID_CREDENTIALS"
          ) {
            if (errCurrentPassword)
              errCurrentPassword.textContent =
                "Mật khẩu hiện tại không chính xác.";
          } else {
            window.ZevXNotification?.error(msg);
          }
        } finally {
          if (submitPasswordBtn) {
            submitPasswordBtn.disabled = false;
            submitPasswordBtn.textContent = "Cập nhật mật khẩu";
          }
        }
      });
    }

    const revokeOthersBtn = document.getElementById("btn-revoke-others");
    if (revokeOthersBtn) {
      revokeOthersBtn.addEventListener("click", () => {
        openConfirmModal(
          "Đăng xuất các thiết bị khác?",
          "Tất cả phiên đăng nhập trên thiết bị khác sẽ bị thu hồi ngay lập tức. Phiên trên thiết bị hiện tại vẫn được giữ nguyên.",
          "Đăng xuất thiết bị khác",
          async () => {
            revokeOthersBtn.disabled = true;
            try {
              await window.ZevXAPI.revokeOtherSessions();
              window.ZevXNotification?.success(
                "Đã đăng xuất khỏi tất cả các thiết bị khác."
              );
              loadSessions();
            } catch (err) {
              window.ZevXNotification?.error(
                err.message || "Không thể thu hồi các phiên khác."
              );
            } finally {
              revokeOthersBtn.disabled = false;
            }
          }
        );
      });
    }

    const revokeAllBtn = document.getElementById("btn-revoke-all");
    if (revokeAllBtn) {
      revokeAllBtn.addEventListener("click", () => {
        openConfirmModal(
          "Đăng xuất khỏi tất cả thiết bị?",
          "Mọi phiên làm việc kể cả thiết bị bạn đang sử dụng sẽ bị đăng xuất và cần đăng nhập lại.",
          "Đăng xuất tất cả",
          async () => {
            revokeAllBtn.disabled = true;
            try {
              await window.ZevXAPI.revokeAllSessions();
              window.ZevXAuth.logout("/login.html");
            } catch (err) {
              revokeAllBtn.disabled = false;
              window.ZevXNotification?.error(
                err.message || "Không thể đăng xuất tất cả thiết bị."
              );
            }
          }
        );
      });
    }

    loadSessions();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initSettings);
  } else {
    initSettings();
  }
})();
