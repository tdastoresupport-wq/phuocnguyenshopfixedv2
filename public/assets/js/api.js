/**
 * ZevX Store — Frontend API Client Module (api.js)
 *
 * Central same-origin client for Cloudflare Worker API (/api/...).
 * - Enforces safe request timeouts (AbortController)
 * - Passes guest order access tokens exclusively via X-Order-Token header (never in URL query)
 * - Coordinates guest/authenticated session detection via /api/v1/cart to avoid noisy guest 401s
 */
(() => {
  "use strict";

  const API_BASE = "/api";
  const DEFAULT_TIMEOUT_MS = 10000;
  const ORDER_TOKEN_PREFIX = "zevx_order_token_";

  let cartCachePromise = null;
  let meCachePromise = null;
  let sessionCacheEpoch = 0;

  async function request(endpoint, options = {}) {
    const cleanEndpoint = endpoint.startsWith("/") ? endpoint : `/${endpoint}`;
    const url = `${API_BASE}${cleanEndpoint}`;

    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      options.timeoutMs || DEFAULT_TIMEOUT_MS
    );

    try {
      const response = await fetch(url, {
        method: options.method || "GET",
        headers: {
          Accept: "application/json",
          ...(options.body ? { "Content-Type": "application/json" } : {}),
          ...options.headers,
        },
        body: options.body ? JSON.stringify(options.body) : undefined,
        credentials: "same-origin",
        cache: options.cache || "no-store",
        signal: controller.signal,
      });

      const payload = await response.json().catch((jsonErr) => {
        if (jsonErr?.name === "AbortError" || controller.signal.aborted) {
          const abortErr = jsonErr instanceof Error ? jsonErr : new Error("Aborted");
          abortErr.name = "AbortError";
          throw abortErr;
        }
        return {};
      });

      if (!response.ok) {
        const message =
          payload?.error?.message ||
          payload?.message ||
          "Không thể hoàn thành yêu cầu lúc này.";
        const error = new Error(message);
        error.status = response.status;
        error.code = payload?.error?.code || payload?.code || "REQUEST_FAILED";
        error.details = payload?.error?.details || null;
        error.payload = payload;
        throw error;
      }

      return payload;
    } catch (err) {
      if (err?.name === "AbortError" || controller.signal.aborted) {
        const timeoutError = new Error(
          "Kết nối quá thời gian phản hồi. Vui lòng kiểm tra mạng và thử lại."
        );
        timeoutError.code = "NETWORK_TIMEOUT";
        timeoutError.status = 408;
        throw timeoutError;
      }
      throw err;
    } finally {
      clearTimeout(timeout);
    }
  }

  function buildQueryString(params = {}) {
    const searchParams = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null && value !== "") {
        searchParams.append(key, String(value));
      }
    }
    const qs = searchParams.toString();
    return qs ? `?${qs}` : "";
  }

  function saveOrderToken(orderCode, token) {
    if (!orderCode || !token) return;
    try {
      sessionStorage.setItem(
        `${ORDER_TOKEN_PREFIX}${String(orderCode).trim()}`,
        String(token).trim()
      );
    } catch {
      // Ignore storage quota / private mode restrictions
    }
  }

  function getOrderToken(orderCode) {
    if (!orderCode) return null;
    try {
      return (
        sessionStorage.getItem(`${ORDER_TOKEN_PREFIX}${String(orderCode).trim()}`) ||
        null
      );
    } catch {
      return null;
    }
  }

  function clearOrderTokens() {
    try {
      for (let i = sessionStorage.length - 1; i >= 0; i -= 1) {
        const key = sessionStorage.key(i);
        if (key && key.startsWith(ORDER_TOKEN_PREFIX)) {
          sessionStorage.removeItem(key);
        }
      }
    } catch {
      // Ignore storage restrictions
    }
  }

  function invalidateSessionCache() {
    sessionCacheEpoch += 1;
    cartCachePromise = null;
    meCachePromise = null;
  }

  async function fetchCartCached(force = false) {
    if (!cartCachePromise || force) {
      const requestEpoch = sessionCacheEpoch;
      const pending = request("/v1/cart")
        .then((res) => res?.data || { items: [], subtotal: 0, total_items: 0 })
        .catch((err) => {
          if (requestEpoch === sessionCacheEpoch && cartCachePromise === pending) {
            cartCachePromise = null;
          }
          throw err;
        });
      cartCachePromise = pending;
    }
    return cartCachePromise;
  }

  window.addEventListener("zevx:auth-updated", invalidateSessionCache);
  window.addEventListener("zevx:cart-updated", invalidateSessionCache);

  const ZevXAPI = Object.freeze({
    request,
    saveOrderToken,
    getOrderToken,
    invalidateSessionCache,

    // 1. Health
    health: () => request("/health"),

    // 2. Categories
    getCategories: async () => {
      const res = await request("/v1/categories");
      return res?.data || [];
    },

    getCategoryBySlug: async (slug) => {
      const res = await request(`/v1/categories/${encodeURIComponent(slug)}`);
      return res?.data || null;
    },

    // 3. Products
    getProducts: async (params = {}) => {
      const qs = buildQueryString(params);
      const res = await request(`/v1/products${qs}`);
      return (
        res?.data || { items: [], total: 0, page: 1, limit: 20, totalPages: 1 }
      );
    },

    getProductBySlug: async (slug) => {
      const res = await request(`/v1/products/${encodeURIComponent(slug)}`);
      return res?.data || null;
    },

    // 4. Cart
    getCart: async (force = false) => {
      return fetchCartCached(force);
    },

    addCartItem: async (productId, quantity = 1) => {
      invalidateSessionCache();
      const res = await request("/v1/cart/items", {
        method: "POST",
        body: { productId, quantity },
      });
      return res?.data || null;
    },

    updateCartItem: async (itemId, quantity) => {
      invalidateSessionCache();
      const res = await request(
        `/v1/cart/items/${encodeURIComponent(itemId)}`,
        {
          method: "PATCH",
          body: { quantity },
        }
      );
      return res?.data || null;
    },

    removeCartItem: async (itemId) => {
      invalidateSessionCache();
      const res = await request(
        `/v1/cart/items/${encodeURIComponent(itemId)}`,
        {
          method: "DELETE",
        }
      );
      return res?.data || null;
    },

    clearCart: async () => {
      invalidateSessionCache();
      const res = await request("/v1/cart", {
        method: "DELETE",
      });
      return res?.data || null;
    },

    // 5. Orders (X-Order-Token header only — never leak token in URL query)
    createOrder: async (orderData, idempotencyKey = null) => {
      invalidateSessionCache();
      const headers = {};
      if (idempotencyKey) {
        headers["Idempotency-Key"] = idempotencyKey;
      }
      const res = await request("/v1/orders", {
        method: "POST",
        headers,
        body: orderData,
      });
      return res?.data || null;
    },

    getFFReveal: async (orderCode, accessToken = null) => {
      const resolvedToken = accessToken || getOrderToken(orderCode);
      const headers = {};
      if (resolvedToken) {
        headers["X-Order-Token"] = resolvedToken;
      }
      const res = await request(
        `/v1/orders/${encodeURIComponent(orderCode)}/ff-reveal`,
        { headers }
      );
      return res?.data || null;
    },

    getOrder: async (orderCode, accessToken = null) => {
      const resolvedToken = accessToken || getOrderToken(orderCode);
      const headers = {};
      if (resolvedToken) {
        headers["X-Order-Token"] = resolvedToken;
      }
      const res = await request(
        `/v1/orders/${encodeURIComponent(orderCode)}`,
        { headers }
      );
      return res?.data || null;
    },

    // 6. Payments
    getPaymentMethods: async () => {
      const res = await request("/v1/payments/methods");
      return res?.data?.methods || [];
    },

    createPaymentSession: async (payload, accessToken = null) => {
      const orderCode = payload?.orderCode || payload?.order_code;
      const resolvedToken = accessToken || getOrderToken(orderCode);
      const headers = {};
      if (resolvedToken) {
        headers["X-Order-Token"] = resolvedToken;
      }
      const res = await request("/v1/payments/create-session", {
        method: "POST",
        headers,
        body: payload,
      });
      return res?.data || null;
    },

    getPaymentStatus: async (orderCode, accessToken = null) => {
      const resolvedToken = accessToken || getOrderToken(orderCode);
      const headers = {};
      if (resolvedToken) {
        headers["X-Order-Token"] = resolvedToken;
      }
      const res = await request(
        `/v1/payments/${encodeURIComponent(orderCode)}/status`,
        { headers }
      );
      return res?.data || null;
    },

    // 7. Authentication
    login: async (identifier, password, turnstileToken = null) => {
      invalidateSessionCache();
      const body = { identifier, password };
      if (turnstileToken) {
        body.turnstileToken = turnstileToken;
      }
      try {
        const res = await request("/v1/auth/login", {
          method: "POST",
          body,
        });
        return res?.data || null;
      } finally {
        invalidateSessionCache();
      }
    },

    register: async (userData) => {
      invalidateSessionCache();
      try {
        const res = await request("/v1/auth/register", {
          method: "POST",
          body: userData,
        });
        return res?.data || null;
      } finally {
        invalidateSessionCache();
      }
    },

    logout: async () => {
      invalidateSessionCache();
      try {
        const res = await request("/v1/auth/logout", {
          method: "POST",
        });
        return res?.data || null;
      } finally {
        invalidateSessionCache();
        clearOrderTokens();
      }
    },

    getMe: async (forceRefresh = false) => {
      if (meCachePromise && !forceRefresh) {
        return meCachePromise;
      }

      const requestEpoch = sessionCacheEpoch;
      const pending = (async () => {
        try {
          const res = await request("/v1/auth/me");
          return res?.data?.user || null;
        } catch (err) {
          // If 401 Unauthorized, the visitor is legitimately unauthenticated
          if (err.status === 401) {
            return null;
          }
          // Reset cache promise on transient/server errors to allow subsequent retries
          if (requestEpoch === sessionCacheEpoch && meCachePromise === pending) {
            meCachePromise = null;
          }
          throw err;
        }
      })();
      meCachePromise = pending;

      return pending;
    },

    // 8. Account Management
    getAccountDashboard: async () => {
      const res = await request("/v1/account/dashboard");
      return res?.data || null;
    },

    getProfile: async () => {
      const res = await request("/v1/account/profile");
      return res?.data || null;
    },

    updateProfile: async (data) => {
      const res = await request("/v1/account/profile", {
        method: "PATCH",
        body: data,
      });
      return res?.data || null;
    },

    changePassword: async (currentOrPayload, newPassword) => {
      const body =
        typeof currentOrPayload === "object" && currentOrPayload !== null
          ? {
              currentPassword:
                currentOrPayload.currentPassword ||
                currentOrPayload.current_password,
              newPassword:
                currentOrPayload.newPassword || currentOrPayload.new_password,
            }
          : { currentPassword: currentOrPayload, newPassword };

      try {
        const res = await request("/v1/account/password", {
          method: "PATCH",
          body,
        });
        return res?.data || null;
      } finally {
        invalidateSessionCache();
      }
    },

    getSessions: async () => {
      const res = await request("/v1/account/sessions");
      return res?.data?.sessions || [];
    },

    revokeSession: async (sessionId) => {
      const res = await request(
        `/v1/account/sessions/${encodeURIComponent(sessionId)}`,
        {
          method: "DELETE",
        }
      );
      return res?.data || null;
    },

    revokeOtherSessions: async () => {
      try {
        const res = await request("/v1/account/sessions/revoke-others", {
          method: "POST",
        });
        return res?.data || null;
      } finally {
        invalidateSessionCache();
      }
    },

    revokeAllSessions: async () => {
      invalidateSessionCache();
      try {
        const res = await request("/v1/account/sessions/revoke-all", {
          method: "POST",
        });
        return res?.data || null;
      } finally {
        invalidateSessionCache();
        clearOrderTokens();
      }
    },

    getMyOrders: async (params = {}) => {
      const qs = buildQueryString(params);
      const res = await request(`/v1/account/orders${qs}`);
      return (
        res?.data || { items: [], total: 0, page: 1, limit: 10, totalPages: 1 }
      );
    },

    // 9. Customer Wallet & Top-up
    getWallet: async (params = {}) => {
      const qs = buildQueryString(params);
      const res = await request(`/v1/wallet${qs}`);
      return res?.data || null;
    },

    createTopup: async (amount, provider = "sepay") => {
      const res = await request("/v1/wallet/topup", {
        method: "POST",
        body: { amount, providerCode: provider },
      });
      return res?.data || null;
    },

    cancelTopup: async (topupCode) => {
      const res = await request("/v1/wallet/topup/cancel", {
        method: "POST",
        body: { topupCode },
      });
      return res?.data || res;
    },
    payOrderWithWallet: async (orderCode) => {
      const res = await request("/v1/wallet/pay-order", {
        method: "POST",
        body: { orderCode },
      });
      return res?.data || null;
    },

    getMyOrder: async (orderCode) => {
      const res = await request(
        `/v1/account/orders/${encodeURIComponent(orderCode)}`
      );
      return res?.data || null;
    },

    // 10. Services & Boosting (Dịch vụ cày thuê)
    getServices: async (params = {}) => {
      const qs = buildQueryString(params);
      const res = await request(`/v1/services${qs}`);
      return (
        res?.data || { items: [], total: 0, page: 1, limit: 20, totalPages: 1 }
      );
    },

    getServiceGroups: async () => {
      const res = await request("/v1/services/groups");
      return res?.data || [];
    },

    getServiceBySlug: async (slug) => {
      const res = await request(`/v1/services/${encodeURIComponent(slug)}`);
      return res?.data || null;
    },

    bookService: async (slug, bookingPayload) => {
      const res = await request(
        `/v1/services/${encodeURIComponent(slug)}/book`,
        {
          method: "POST",
          body: bookingPayload,
        }
      );
      return res?.data || null;
    },

    getServiceJob: async (jobId, accessToken = null) => {
      const headers = {};
      if (accessToken) {
        headers["X-Order-Token"] = accessToken;
      }
      const res = await request(
        `/v1/services/jobs/${encodeURIComponent(jobId)}`,
        { headers }
      );
      return res?.data || null;
    },
  });

  window.ZevXAPI = ZevXAPI;
})();
