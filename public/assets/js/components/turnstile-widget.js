/**
 * Cloudflare Turnstile Widget Loader (Zero inline script/style, Strict CSP compliant).
 * Chỉ tải script Cloudflare Turnstile khi server trả `enabled: true` và có `siteKey` public.
 */
(function initZevXTurnstileModule() {
  const TURNSTILE_SCRIPT_SRC =
    "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

  let cachedConfigPromise = null;
  let cachedScriptPromise = null;
  let resolvedEnabled = false;
  const widgets = new Map();

  async function fetchConfig() {
    if (!cachedConfigPromise) {
      cachedConfigPromise = (async () => {
        try {
          const res = await fetch("/api/v1/auth/turnstile-config", {
            method: "GET",
            credentials: "same-origin",
            headers: { Accept: "application/json" },
          });
          if (!res.ok) {
            return { enabled: false, siteKey: "" };
          }
          const payload = await res.json().catch(() => null);
          const data = payload?.data || {};
          const enabled = Boolean(data.enabled && typeof data.siteKey === "string" && data.siteKey.trim());
          resolvedEnabled = enabled;
          return {
            enabled,
            siteKey: enabled ? data.siteKey.trim() : "",
          };
        } catch {
          return { enabled: false, siteKey: "" };
        }
      })();
    }
    return cachedConfigPromise;
  }

  function loadTurnstileScript() {
    if (window.turnstile && typeof window.turnstile.render === "function") {
      return Promise.resolve(window.turnstile);
    }
    if (!cachedScriptPromise) {
      cachedScriptPromise = new Promise((resolve, reject) => {
        const existing = document.querySelector(`script[src^="${TURNSTILE_SCRIPT_SRC}"]`);
        if (existing) {
          existing.addEventListener("load", () => resolve(window.turnstile), { once: true });
          existing.addEventListener("error", () => reject(new Error("Turnstile script load failed")), { once: true });
          return;
        }
        const script = document.createElement("script");
        script.src = TURNSTILE_SCRIPT_SRC;
        script.async = true;
        script.defer = true;
        script.addEventListener("load", () => resolve(window.turnstile), { once: true });
        script.addEventListener("error", () => reject(new Error("Turnstile script load failed")), { once: true });
        document.head.appendChild(script);
      });
    }
    return cachedScriptPromise;
  }

  async function mount(containerId, action) {
    const container = document.getElementById(containerId);
    if (!container) {
      return { enabled: false };
    }

    const config = await fetchConfig();
    if (!config.enabled || !config.siteKey) {
      container.hidden = true;
      return { enabled: false };
    }

    try {
      const api = await loadTurnstileScript();
      if (!api || typeof api.render !== "function") {
        return { enabled: true };
      }

      container.hidden = false;
      const state = { widgetId: null, token: "" };
      state.widgetId = api.render(container, {
        sitekey: config.siteKey,
        action: action || "auth",
        theme: "dark",
        callback(token) {
          state.token = typeof token === "string" ? token : "";
        },
        "expired-callback"() {
          state.token = "";
        },
        "error-callback"() {
          state.token = "";
        },
      });
      widgets.set(containerId, state);
      return { enabled: true };
    } catch {
      return { enabled: true };
    }
  }

  function getToken(containerId) {
    const state = widgets.get(containerId);
    if (!state) return "";
    if (window.turnstile && state.widgetId !== null && typeof window.turnstile.getResponse === "function") {
      try {
        return window.turnstile.getResponse(state.widgetId) || state.token || "";
      } catch {
        return state.token || "";
      }
    }
    return state.token || "";
  }

  function reset(containerId) {
    const state = widgets.get(containerId);
    if (!state) return;
    state.token = "";
    if (window.turnstile && state.widgetId !== null && typeof window.turnstile.reset === "function") {
      try {
        window.turnstile.reset(state.widgetId);
      } catch {
        // Ignore transient reset errors
      }
    }
  }

  window.ZevXTurnstile = {
    mount,
    getToken,
    reset,
    isEnabled: () => resolvedEnabled,
  };
})();
