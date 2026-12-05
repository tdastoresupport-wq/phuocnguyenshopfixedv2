/**
 * ZevX Store — Frontend Auth Client Helper (auth.js)
 *
 * Manages customer session state, protected route redirects, and safe logout.
 */
(() => {
  "use strict";

  let cachedUser = undefined;
  let authStatus = "IDLE"; // "IDLE" | "AUTHENTICATED" | "UNAUTHENTICATED" | "UNAVAILABLE"

  window.addEventListener("zevx:auth-updated", () => {
    cachedUser = undefined;
    authStatus = "IDLE";
  });

  function sanitizeReturnUrl(url) {
    if (!url || typeof url !== "string") return "/profile.html";
    const trimmed = url.trim();
    // Disallow scheme-relative "//", backslashes, CRLF, control characters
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

  function showAuthUnavailableBanner(message) {
    if (window.ZevXNotification && typeof window.ZevXNotification.error === "function") {
      window.ZevXNotification.error(
        message || "Không thể kết nối đến máy chủ xác thực. Vui lòng kiểm tra mạng hoặc thử lại sau.",
        8000
      );
      return;
    }
    let banner = document.getElementById("auth-unavailable-banner");
    if (!banner) {
      banner = document.createElement("div");
      banner.id = "auth-unavailable-banner";
      banner.className = "auth-unavailable-banner alert alert-danger";
      banner.setAttribute("role", "alert");

      const msgSpan = document.createElement("span");
      msgSpan.className = "auth-banner-msg";
      msgSpan.textContent = message || "Không thể kết nối đến máy chủ xác thực. Vui lòng tải lại trang.";

      const retryBtn = document.createElement("button");
      retryBtn.type = "button";
      retryBtn.className = "btn-secondary btn-retry-auth";
      retryBtn.textContent = "Tải lại";
      retryBtn.addEventListener("click", () => window.location.reload());

      banner.appendChild(msgSpan);
      banner.appendChild(retryBtn);
      document.body.appendChild(banner);
    }
  }

  async function getCurrentUser(forceRefresh = false) {
    if (cachedUser !== undefined && !forceRefresh) {
      return cachedUser;
    }
    if (!window.ZevXAPI || typeof window.ZevXAPI.getMe !== "function") {
      cachedUser = null;
      authStatus = "UNAVAILABLE";
      return null;
    }
    try {
      cachedUser = await window.ZevXAPI.getMe(forceRefresh);
      authStatus = cachedUser ? "AUTHENTICATED" : "UNAUTHENTICATED";
      return cachedUser;
    } catch (err) {
      cachedUser = undefined;
      authStatus = "UNAVAILABLE";
      throw err;
    }
  }

  async function requireAuth(returnUrl) {
    try {
      const user = await getCurrentUser();
      if (!user) {
        // True 401 unauthenticated visitor -> redirect to login
        const safeReturn = sanitizeReturnUrl(
          returnUrl || window.location.pathname + window.location.search
        );
        const target = `/login.html?redirect=${encodeURIComponent(safeReturn)}`;
        window.location.href = target;
        return null;
      }
      return user;
    } catch (err) {
      // Server error or network offline: DO NOT REDIRECT TO LOGIN!
      console.error("[ZevX Auth] Session check encountered server/network error:", err);
      showAuthUnavailableBanner(
        err.message || "Máy chủ tạm thời không thể xác thực tài khoản. Vui lòng tải lại trang."
      );
      return null;
    }
  }

  async function redirectIfAuthenticated(targetUrl = "/profile.html") {
    try {
      const user = await getCurrentUser();
      if (user) {
        const params = new URLSearchParams(window.location.search);
        const redirect = params.get("redirect") || targetUrl;
        const safeRedirect = sanitizeReturnUrl(redirect);
        window.location.href = safeRedirect;
      }
    } catch {
      // Stay on login page on transient network issues
    }
  }

  async function logout(redirectTo = "/") {
    try {
      if (window.ZevXAPI && typeof window.ZevXAPI.logout === "function") {
        await window.ZevXAPI.logout();
      }
    } catch {
      // Ignore network errors during logout
    } finally {
      cachedUser = null;
      authStatus = "UNAUTHENTICATED";
      window.dispatchEvent(new CustomEvent("zevx:auth-updated"));
      window.location.href = redirectTo;
    }
  }

  window.ZevXAuth = Object.freeze({
    getCurrentUser,
    getAuthStatus: () => authStatus,
    requireAuth,
    redirectIfAuthenticated,
    logout,
    sanitizeReturnUrl,
  });
})();
