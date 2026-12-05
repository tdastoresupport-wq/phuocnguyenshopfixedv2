/**
 * ZevX Edge Security Challenge Client Controller (Strict CSP compliant, no inline scripts).
 */
(() => {
  "use strict";

  const root = document.getElementById("zevx-challenge-app");
  if (!root) return;

  const form = document.getElementById("sec-chg-form");
  const errorEl = document.getElementById("sec-chg-error");
  const submitBtn = document.getElementById("sec-chg-submit");
  const refreshBtn = document.getElementById("sec-chg-refresh");
  const msgEl = document.getElementById("sec-chg-message");

  let challengeId = root.dataset.challengeId || "";
  let challengeToken = root.dataset.challengeToken || "";
  const action = root.dataset.action || "security_challenge";
  const returnTo = root.dataset.returnTo || "/";
  const isUnavailable = root.dataset.unavailable === "true";

  function showError(msg) {
    if (!errorEl) return;
    errorEl.textContent = msg || "";
    errorEl.classList.toggle("is-hidden", !msg);
  }

  async function issueFreshChallenge() {
    showError("");
    try {
      const res = await fetch("/api/v1/security/challenge/issue", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ routeBucket: "browser_page" }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        showError(json?.error?.message || "Không thể khởi tạo phiên thử thách mới.");
        return false;
      }
      challengeId = json.data?.challengeId || "";
      challengeToken = json.data?.challengeToken || "";
      root.dataset.challengeId = challengeId;
      root.dataset.challengeToken = challengeToken;
      window.ZevXTurnstile?.reset?.("sec-chg-turnstile-box");
      return true;
    } catch {
      showError("Lỗi kết nối khi làm mới thử thách an ninh.");
      return false;
    }
  }

  async function initChallengeWidget() {
    if (isUnavailable) return;

    if (!challengeId || !challengeToken) {
      const ok = await issueFreshChallenge();
      if (!ok) return;
    }

    if (window.ZevXTurnstile && typeof window.ZevXTurnstile.mount === "function") {
      await window.ZevXTurnstile.mount("sec-chg-turnstile-box", action);
    }
  }

  form?.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (isUnavailable) return;

    showError("");
    const turnstileToken = window.ZevXTurnstile?.getToken?.("sec-chg-turnstile-box") || "";
    if (!turnstileToken) {
      showError("Vui lòng hoàn tất xác minh Cloudflare Turnstile trước khi tiếp tục.");
      return;
    }

    if (submitBtn) submitBtn.disabled = true;
    try {
      const res = await fetch("/api/v1/security/challenge/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({
          challengeId,
          challengeToken,
          turnstileToken,
          returnTo,
        }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        showError(json?.error?.message || "Xác minh thử thách không thành công. Vui lòng thử lại.");
        window.ZevXTurnstile?.reset?.("sec-chg-turnstile-box");
        return;
      }

      if (msgEl) {
        msgEl.textContent = "Xác minh thành công. Đang chuyển hướng quay lại cửa hàng...";
      }
      const nextTarget =
        json.data?.returnTo && json.data.returnTo.startsWith("/") ? json.data.returnTo : "/";
      window.location.assign(nextTarget);
    } catch {
      showError("Không thể kết nối máy chủ để xác minh thử thách.");
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  });

  refreshBtn?.addEventListener("click", () => {
    issueFreshChallenge();
  });

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initChallengeWidget);
  } else {
    initChallengeWidget();
  }
})();
