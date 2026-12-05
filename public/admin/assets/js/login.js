/**
 * Phước Nguyễn Store — Admin Login Controller (login.js)
 * Externalized module compliant with strict script-src 'self' & style-src 'self' CSP.
 */

function sanitizeAdminRedirect(rawRedirect) {
  if (!rawRedirect || typeof rawRedirect !== "string") return "/admin/";
  const trimmed = rawRedirect.trim();
  if (!trimmed.startsWith("/admin/") || trimmed.startsWith("//") || trimmed.includes("\\")) {
    return "/admin/";
  }
  if (trimmed === "/admin/index.html" || trimmed === "/admin/index") {
    return "/admin/";
  }
  return trimmed;
}

async function initAdminLogin() {
  // Nếu đã đăng nhập với quyền admin/super_admin, chuyển thẳng tới trang đích
  try {
    const checkRes = await fetch("/api/v1/auth/me", { credentials: "same-origin" });
    if (checkRes.ok) {
      const data = await checkRes.json();
      const user = data?.data?.user;
      if (user && (user.role === "admin" || user.role === "super_admin")) {
        const urlParams = new URLSearchParams(window.location.search);
        const redirect = sanitizeAdminRedirect(urlParams.get("redirect"));
        window.location.href = redirect;
        return;
      }
    }
  } catch {
    // Lỗi mạng hoặc auth error -> ở lại trang login để nhập thông tin
  }

  const form = document.getElementById("admin-login-form");
  const alertBox = document.getElementById("login-alert");
  const btnSubmit = document.getElementById("btn-submit");

  if (!form || !alertBox || !btnSubmit) return;

  window.ZevXTurnstile?.mount?.("zevx-turnstile-container", "login");

  function showError(msg) {
    alertBox.textContent = msg;
    alertBox.classList.add("is-visible");
  }

  function clearError() {
    alertBox.textContent = "";
    alertBox.classList.remove("is-visible");
  }

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    clearError();
    btnSubmit.disabled = true;
    btnSubmit.textContent = "Đang xác thực quyền quản trị...";

    const identifier = document.getElementById("login-identifier")?.value?.trim() || "";
    const password = document.getElementById("login-password")?.value || "";

    if (!identifier || !password) {
      showError("Vui lòng nhập đầy đủ tài khoản và mật khẩu quản trị.");
      btnSubmit.disabled = false;
      btnSubmit.textContent = "Đăng nhập Quản trị";
      return;
    }

    const turnstileEnabled = Boolean(window.ZevXTurnstile?.isEnabled?.());
    const turnstileToken = window.ZevXTurnstile?.getToken?.("zevx-turnstile-container") || "";
    if (turnstileEnabled && !turnstileToken) {
      showError("Vui lòng hoàn tất xác minh bảo mật Turnstile trước khi đăng nhập.");
      btnSubmit.disabled = false;
      btnSubmit.textContent = "Đăng nhập Quản trị";
      return;
    }

    try {
      const loginPayload = turnstileToken
        ? { identifier, password, turnstileToken }
        : { identifier, password };
      const res = await fetch("/api/v1/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(loginPayload),
        credentials: "same-origin",
      });

      const data = await res.json().catch(() => ({}));

      if (!res.ok) {
        throw new Error(data?.error?.message || data?.message || "Thông tin đăng nhập không hợp lệ.");
      }

      const user = data?.data?.user;
      if (!user || (user.role !== "admin" && user.role !== "super_admin")) {
        await fetch("/api/v1/auth/logout", { method: "POST", credentials: "same-origin" });
        throw new Error("Tài khoản này không được cấp quyền truy cập Trung tâm Điều hành.");
      }

      const urlParams = new URLSearchParams(window.location.search);
      const redirect = sanitizeAdminRedirect(urlParams.get("redirect"));
      window.location.href = redirect;
    } catch (err) {
      window.ZevXTurnstile?.reset?.("zevx-turnstile-container");
      showError(err.message || "Không thể kết nối máy chủ xác thực.");
      btnSubmit.disabled = false;
      btnSubmit.textContent = "Đăng nhập Quản trị";
    }
  });
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", initAdminLogin);
} else {
  initAdminLogin();
}
