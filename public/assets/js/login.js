/**
 * Phước Nguyễn Store — Login Controller (login.js)
 *
 * Quản lý xác thực đăng nhập người dùng:
 * - Kiểm tra trạng thái đã đăng nhập để chuyển hướng
 * - Hiện/ẩn mật khẩu an toàn
 * - Gửi yêu cầu đăng nhập tới POST /api/v1/auth/login
 * - Tự động đồng bộ giỏ hàng khách và cập nhật header
 */
(() => {
  "use strict";

    function sanitizeReturnUrl(url) {
    if (!url || typeof url !== "string") return "/profile.html";
    const trimmed = url.trim();
    if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.includes("\\") || /[\r\n\t]/.test(trimmed)) {
      return "/profile.html";
    }
    // Chặn vòng lặp chuyển hướng lồng nhau sang login
    if (trimmed.startsWith("/login.html") || trimmed.startsWith("/login")) {
      return "/profile.html";
    }
    try {
      const parsed = new URL(trimmed, window.location.origin);
      if (parsed.origin !== window.location.origin) {
        return "/profile.html";
      }
      return parsed.pathname + parsed.search + parsed.hash;
    } catch {
      return "/profile.html";
    }
  }

  async function initLogin() {
    // Nếu người dùng đã đăng nhập, chuyển hướng sang profile
    if (window.ZevXAuth) {
      await window.ZevXAuth.redirectIfAuthenticated("/profile.html");
    }

    const form = document.getElementById("login-form");
    const identifierInput = document.getElementById("login-identifier");
    const passwordInput = document.getElementById("login-password");
    const submitBtn = document.getElementById("btn-submit-login");
    const togglePasswordBtn = document.getElementById("toggle-login-password");
    const forgotPasswordBtn = document.getElementById("btn-forgot-password");

    const errIdentifier = document.getElementById("err-login-identifier");
    const errPassword = document.getElementById("err-login-password");

    window.ZevXTurnstile?.mount?.("zevx-turnstile-container", "login");

    // Toggle ẩn/hiện mật khẩu
    if (togglePasswordBtn && passwordInput) {
      togglePasswordBtn.addEventListener("click", () => {
        const isPassword = passwordInput.type === "password";
        passwordInput.type = isPassword ? "text" : "password";
        togglePasswordBtn.setAttribute(
          "aria-label",
          isPassword ? "Ẩn mật khẩu" : "Hiện mật khẩu"
        );
      });
    }

    // Xử lý thông báo quên mật khẩu
    if (forgotPasswordBtn) {
      forgotPasswordBtn.addEventListener("click", () => {
        window.ZevXNotification.info(
          "Tính năng khôi phục mật khẩu qua email đang chờ quản trị viên cấu hình email provider. Vui lòng liên hệ bộ phận hỗ trợ Phước Nguyễn Store nếu cần hỗ trợ khẩn cấp.",
          6000
        );
      });
    }

    // Submit form đăng nhập
    if (form) {
      form.addEventListener("submit", async (e) => {
        e.preventDefault();

        if (errIdentifier) errIdentifier.textContent = "";
        if (errPassword) errPassword.textContent = "";

        const identifier = identifierInput ? identifierInput.value.trim() : "";
        const password = passwordInput ? passwordInput.value : "";

        let hasError = false;
        if (!identifier) {
          if (errIdentifier) errIdentifier.textContent = "Vui lòng nhập email hoặc tên đăng nhập.";
          hasError = true;
        }
        if (!password) {
          if (errPassword) errPassword.textContent = "Vui lòng nhập mật khẩu.";
          hasError = true;
        }

        if (hasError) return;

        const turnstileEnabled = Boolean(window.ZevXTurnstile?.isEnabled?.());
        const turnstileToken = window.ZevXTurnstile?.getToken?.("zevx-turnstile-container") || "";
        if (turnstileEnabled && !turnstileToken) {
          const msg = "Vui lòng hoàn tất xác minh bảo mật Turnstile trước khi đăng nhập.";
          if (errPassword) errPassword.textContent = msg;
          window.ZevXNotification.error(msg);
          return;
        }

        submitBtn.disabled = true;
        submitBtn.textContent = "Đang Xác Thực...";

        try {
          const res = await window.ZevXAPI.login(identifier, password, turnstileToken || null);
          const user = res?.user || res?.data?.user;

          window.ZevXNotification.success(
            `Đăng nhập thành công! Chào mừng ${user?.full_name || "bạn"} quay lại.`
          );

          // Phát sự kiện đồng bộ toàn hệ thống
          window.dispatchEvent(new CustomEvent("zevx:auth-updated"));
          window.dispatchEvent(new CustomEvent("zevx:cart-updated"));

          // Chuyển hướng tới trang đích
          const params = new URLSearchParams(window.location.search);
          const redirect = params.get("redirect") || "/profile.html";
          const safeRedirect = sanitizeReturnUrl(redirect);

          setTimeout(() => {
            window.location.href = safeRedirect;
          }, 800);
        } catch (err) {
          window.ZevXTurnstile?.reset?.("zevx-turnstile-container");
          submitBtn.disabled = false;
          submitBtn.textContent = "Đăng Nhập";

          const msg = err.message || "Tài khoản hoặc mật khẩu không chính xác.";
          window.ZevXNotification.error(msg);
          if (errPassword) errPassword.textContent = msg;
        }
      });
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initLogin);
  } else {
    initLogin();
  }
})();
