/**
 * ZevX Store — Register Controller (register.js)
 *
 * Quản lý đăng ký tài khoản khách hàng mới:
 * - Kiểm tra trạng thái đã đăng nhập để chuyển hướng
 * - Kiểm tra tính hợp lệ dữ liệu (full_name, username, email, phone, password, confirm)
 * - Hiện/ẩn mật khẩu an toàn
 * - Gửi yêu cầu đăng ký tới POST /api/v1/auth/register
 * - Tự động đồng bộ giỏ hàng khách và cập nhật trạng thái toàn hệ thống
 */
(() => {
  "use strict";

  function sanitizeReturnUrl(url) {
    if (!url || typeof url !== "string") return "/profile.html";
    const trimmed = url.trim();
    if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.includes("\\") || /[\r\n\t]/.test(trimmed)) {
      return "/profile.html";
    }
    if (trimmed.startsWith("/register.html") || trimmed.startsWith("/register") || trimmed.startsWith("/login.html") || trimmed.startsWith("/login")) {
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

  async function initRegister() {
    // Nếu người dùng đã đăng nhập, chuyển hướng sang profile
    if (window.ZevXAuth) {
      await window.ZevXAuth.redirectIfAuthenticated("/profile.html");
    }

    const form = document.getElementById("register-form");
    const fullNameInput = document.getElementById("register-fullname");
    const usernameInput = document.getElementById("register-username");
    const emailInput = document.getElementById("register-email");
    const phoneInput = document.getElementById("register-phone");
    const passwordInput = document.getElementById("register-password");
    const passwordConfirmInput = document.getElementById("register-password-confirm");
    const submitBtn = document.getElementById("btn-submit-register");
    const togglePasswordBtn = document.getElementById("toggle-register-password");

    const errFullName = document.getElementById("err-register-fullname");
    const errUsername = document.getElementById("err-register-username");
    const errEmail = document.getElementById("err-register-email");
    const errPhone = document.getElementById("err-register-phone");
    const errPassword = document.getElementById("err-register-password");
    const errPasswordConfirm = document.getElementById("err-register-password-confirm");

    window.ZevXTurnstile?.mount?.("zevx-turnstile-container", "register");

    // Toggle ẩn/hiện mật khẩu
    if (togglePasswordBtn && passwordInput) {
      togglePasswordBtn.addEventListener("click", () => {
        const isPassword = passwordInput.type === "password";
        passwordInput.type = isPassword ? "text" : "password";
        if (passwordConfirmInput) {
          passwordConfirmInput.type = isPassword ? "text" : "password";
        }
        togglePasswordBtn.setAttribute(
          "aria-label",
          isPassword ? "Ẩn mật khẩu" : "Hiện mật khẩu"
        );
      });
    }

    function clearErrors() {
      if (errFullName) errFullName.textContent = "";
      if (errUsername) errUsername.textContent = "";
      if (errEmail) errEmail.textContent = "";
      if (errPhone) errPhone.textContent = "";
      if (errPassword) errPassword.textContent = "";
      if (errPasswordConfirm) errPasswordConfirm.textContent = "";
    }

    if (form) {
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        clearErrors();

        const fullName = fullNameInput ? fullNameInput.value.trim() : "";
        const username = usernameInput ? usernameInput.value.trim() : "";
        const email = emailInput ? emailInput.value.trim().toLowerCase() : "";
        const phone = phoneInput ? phoneInput.value.trim() : "";
        const password = passwordInput ? passwordInput.value : "";
        const passwordConfirm = passwordConfirmInput ? passwordConfirmInput.value : "";

        let hasError = false;

        if (!fullName || fullName.length < 2) {
          if (errFullName) errFullName.textContent = "Họ và tên cần có ít nhất 2 ký tự.";
          hasError = true;
        }

        const usernameRegex = /^[a-zA-Z0-9_]{3,30}$/;
        if (!username || !usernameRegex.test(username)) {
          if (errUsername) errUsername.textContent = "Tên đăng nhập gồm 3-30 ký tự chữ, số hoặc gạch dưới (_).";
          hasError = true;
        }

        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        if (!email || !emailRegex.test(email)) {
          if (errEmail) errEmail.textContent = "Vui lòng nhập địa chỉ email hợp lệ.";
          hasError = true;
        }

        if (phone) {
          const phoneClean = phone.replace(/[\s\-().]/g, "");
          if (!/^\+?[0-9]{8,15}$/.test(phoneClean)) {
            if (errPhone) errPhone.textContent = "Số điện thoại không hợp lệ (8 - 15 chữ số).";
            hasError = true;
          }
        }

        if (!password || password.length < 8) {
          if (errPassword) errPassword.textContent = "Mật khẩu phải chứa ít nhất 8 ký tự.";
          hasError = true;
        }

        if (password !== passwordConfirm) {
          if (errPasswordConfirm) errPasswordConfirm.textContent = "Mật khẩu xác nhận không khớp.";
          hasError = true;
        }

        if (hasError) return;

        const turnstileEnabled = Boolean(window.ZevXTurnstile?.isEnabled?.());
        const turnstileToken = window.ZevXTurnstile?.getToken?.("zevx-turnstile-container") || "";
        if (turnstileEnabled && !turnstileToken) {
          const msg = "Vui lòng hoàn tất xác minh bảo mật Turnstile trước khi đăng ký.";
          if (errPasswordConfirm) errPasswordConfirm.textContent = msg;
          if (window.ZevXNotification) {
            window.ZevXNotification.error(msg);
          }
          return;
        }

        submitBtn.disabled = true;
        submitBtn.textContent = "Đang Tạo Tài Khoản...";

        try {
          const registerPayload = {
            full_name: fullName,
            username,
            email,
            phone: phone || null,
            password,
          };
          if (turnstileToken) {
            registerPayload.turnstileToken = turnstileToken;
          }
          const res = await window.ZevXAPI.register(registerPayload);

          const user = res?.user || res?.data?.user;

          if (window.ZevXNotification) {
            window.ZevXNotification.success(
              `Đăng ký thành công! Chào mừng bạn, ${user?.full_name || username}.`
            );
          }

          // Kích hoạt sự kiện toàn hệ thống
          window.dispatchEvent(new CustomEvent("zevx:auth-updated"));
          window.dispatchEvent(new CustomEvent("zevx:cart-updated"));

          // Điều hướng về URL mong muốn hoặc /profile.html
          const params = new URLSearchParams(window.location.search);
          const redirect = params.get("redirect") || "/profile.html";
          const safeRedirect = sanitizeReturnUrl(redirect);

          setTimeout(() => {
            window.location.href = safeRedirect;
          }, 800);
        } catch (err) {
          window.ZevXTurnstile?.reset?.("zevx-turnstile-container");
          submitBtn.disabled = false;
          submitBtn.textContent = "Đăng Ký Tài Khoản";

          const message = err.message || "Đăng ký thất bại. Vui lòng thử lại.";
          if (message.toLowerCase().includes("email đã được sử dụng") || err.code === "EMAIL_EXISTS") {
            if (errEmail) errEmail.textContent = "Email này đã được đăng ký tài khoản.";
          } else if (message.toLowerCase().includes("tên đăng nhập đã tồn tại") || err.code === "USERNAME_EXISTS") {
            if (errUsername) errUsername.textContent = "Tên đăng nhập này đã được sử dụng.";
          } else {
            if (window.ZevXNotification) {
              window.ZevXNotification.error(message);
            }
          }
        }
      });
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initRegister);
  } else {
    initRegister();
  }
})();
