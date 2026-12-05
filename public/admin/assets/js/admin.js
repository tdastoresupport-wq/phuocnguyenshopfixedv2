export function escapeHtml(value) {
  if (value === null || value === undefined) return "";
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export const showAdminToast = (msg, type, dur) => showToast(msg, type, dur);

export function showToast(message, type = "info", duration = 3500) {
  if (!message) return;
  let container = document.getElementById("admin-toast-container");
  if (!container) {
    container = document.createElement("div");
    container.id = "admin-toast-container";
    container.className = "toast-container";
    container.setAttribute("aria-live", "polite");
    document.body.appendChild(container);
  }

  // Chống spam toast: Kiểm tra và ngăn chặn duplicate toasts đang hiển thị
  const existingToasts = Array.from(container.querySelectorAll(".toast"));
  const duplicate = existingToasts.find(
    (t) => t.textContent === message && !t.classList.contains("is-hiding")
  );
  if (duplicate) {
    duplicate.classList.remove("toast-highlight");
    void duplicate.offsetWidth;
    duplicate.classList.add("toast-highlight");
    return;
  }

  // Giới hạn tối đa 4 toast cùng lúc để tránh che khuất giao diện
  if (existingToasts.length >= 4) {
    existingToasts[0].remove();
  }

  const toast = document.createElement("div");
  toast.className = `toast toast-${type}`;
  toast.textContent = message;
  container.appendChild(toast);
  setTimeout(() => {
    toast.classList.add("is-hiding");
    setTimeout(() => toast.remove(), 260);
  }, duration);
}

function syncBodyModalLock() {
  if (typeof document === "undefined" || !document.body) return;
  const hasActiveModal = Boolean(document.querySelector(".modal-backdrop.active"));
  document.body.classList.toggle("admin-modal-open", hasActiveModal);
}

export function openModal(modalIdOrEl) {
  const el = typeof modalIdOrEl === "string" ? document.getElementById(modalIdOrEl) : modalIdOrEl;
  if (el) {
    el.classList.add("active");
    el.setAttribute("aria-hidden", "false");
    const bodyEl = el.querySelector(".modal-body");
    if (bodyEl) bodyEl.scrollTop = 0;
    syncBodyModalLock();
  }
}

export function closeModal(modalIdOrEl) {
  const el = typeof modalIdOrEl === "string" ? document.getElementById(modalIdOrEl) : modalIdOrEl;
  if (el) {
    el.classList.remove("active");
    el.setAttribute("aria-hidden", "true");
    syncBodyModalLock();
  }
}

export function createIdempotencyKey(prefix = "adm") {
  const uuid =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
  return `${prefix}_${uuid}`;
}

export function formatNumber(num) {
  const n = typeof num === "number" ? num : parseFloat(num || 0);
  return new Intl.NumberFormat("vi-VN").format(Number.isFinite(n) ? n : 0);
}

export function formatCurrency(amount) {
  const num = typeof amount === "number" ? amount : parseInt(amount || 0, 10);
  return new Intl.NumberFormat("vi-VN", {
    style: "currency",
    currency: "VND",
    maximumFractionDigits: 0,
  }).format(Number.isFinite(num) ? num : 0);
}

export function formatDate(isoString) {
  if (!isoString) return "—";
  try {
    const d = new Date(isoString);
    if (Number.isNaN(d.getTime())) return String(isoString);
    return d.toLocaleString("vi-VN", {
      timeZone: "Asia/Ho_Chi_Minh",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return String(isoString);
  }
}

export async function fetchAdminApi(endpoint, options = {}) {
  const defaultHeaders = {
    Accept: "application/json",
  };
  if (options.body && !(options.body instanceof FormData)) {
    defaultHeaders["Content-Type"] = "application/json";
  }
  const res = await fetch(endpoint, {
    ...options,
    headers: {
      ...defaultHeaders,
      ...(options.headers || {}),
    },
    credentials: "same-origin",
  });
  if (res.status === 401) {
    window.location.href = `/admin/login?redirect=${encodeURIComponent(window.location.pathname + window.location.search)}`;
    throw new Error("Phiên làm việc đã hết hạn. Vui lòng đăng nhập lại.");
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 429) {
    const headerRetry = parseInt(res.headers?.get?.("Retry-After") || "", 10);
    const bodyRetry = parseInt(data?.error?.details?.retryAfterSeconds || "", 10);
    const retryAfter =
      Number.isFinite(headerRetry) && headerRetry > 0
        ? headerRetry
        : Number.isFinite(bodyRetry) && bodyRetry > 0
          ? bodyRetry
          : 60;
    const errorMsg =
      data?.error?.message ||
      data?.message ||
      `Hệ thống đang tạm giới hạn tần suất yêu cầu (429). Vui lòng thử lại sau ${retryAfter} giây.`;
    const err = new Error(errorMsg);
    err.status = 429;
    err.retryAfterSeconds = retryAfter;
    err.code = data?.error?.code || "RATE_LIMIT_EXCEEDED";
    throw err;
  }
  if (res.status === 403) {
    const errorMsg =
      data?.error?.message || data?.message || "Bạn không có quyền thực hiện thao tác này (403 Forbidden).";
    throw new Error(errorMsg);
  }
  if (!res.ok) {
    const errorMsg = data?.error?.message || data?.message || "Đã xảy ra lỗi xử lý tại máy chủ.";
    throw new Error(errorMsg);
  }
  return data;
}

function renderAdminForbiddenView() {
  const main = document.querySelector(".admin-main") || document.body;
  main.replaceChildren();
  const card = document.createElement("div");
  card.className = "admin-card admin-settings-card";
  const header = document.createElement("div");
  header.className = "admin-card-header";
  const title = document.createElement("h1");
  title.className = "admin-card-title admin-card-title-danger";
  title.textContent = "403 — Không có quyền truy cập";
  const desc = document.createElement("p");
  desc.className = "admin-card-subtitle";
  desc.textContent =
    "Tài khoản hiện tại không có quyền truy cập khu vực quản trị (Yêu cầu vai trò Quản trị viên).";
  header.appendChild(title);
  card.appendChild(header);
  card.appendChild(desc);
  const actions = document.createElement("div");
  actions.className = "admin-card-actions";
  const homeLink = document.createElement("a");
  homeLink.href = "/";
  homeLink.className = "btn btn-primary btn-sm";
  homeLink.textContent = "Về trang chủ cửa hàng";
  const logoutBtn = document.createElement("button");
  logoutBtn.type = "button";
  logoutBtn.className = "btn btn-secondary btn-sm admin-btn-logout-inline";
  logoutBtn.textContent = "Đăng xuất";
  logoutBtn.addEventListener("click", async () => {
    try {
      await fetch("/api/v1/auth/logout", { method: "POST", credentials: "same-origin" });
    } finally {
      window.location.href = "/admin/login";
    }
  });
  actions.appendChild(homeLink);
  actions.appendChild(logoutBtn);
  card.appendChild(actions);
  main.appendChild(card);
}

function createAdminConnectionBanner(message, options = {}) {
  const main = document.querySelector(".admin-main") || document.body;
  const existingErr = main.querySelector(".admin-connection-error-banner");
  if (existingErr) return;
  const card = document.createElement("div");
  card.className = "admin-card admin-connection-error-banner";
  const header = document.createElement("div");
  header.className = "admin-card-header";
  const title = document.createElement("h2");
  title.className = "admin-card-title admin-card-title-danger";
  title.textContent = "Lỗi kết nối máy chủ quản trị";
  const desc = document.createElement("p");
  desc.className = "admin-card-subtitle";
  desc.textContent = message || "Đã xảy ra sự cố khi kết nối tới máy chủ quản trị.";
  header.appendChild(title);
  card.appendChild(header);
  card.appendChild(desc);
  const retryBtn = document.createElement("button");
  retryBtn.type = "button";
  retryBtn.className = "btn btn-danger btn-sm";
  const cooldownSec = Number(options?.retryAfterSeconds || 0);
  if (cooldownSec > 0) {
    retryBtn.disabled = true;
    retryBtn.textContent = `Thử lại sau ${cooldownSec}s`;
    let remaining = cooldownSec;
    const timer = setInterval(() => {
      remaining -= 1;
      if (remaining <= 0) {
        clearInterval(timer);
        retryBtn.disabled = false;
        retryBtn.textContent = "Thử lại";
      } else {
        retryBtn.textContent = `Thử lại sau ${remaining}s`;
      }
    }, 1000);
  } else {
    retryBtn.textContent = "Thử lại";
  }
  retryBtn.addEventListener("click", () => window.location.reload());
  card.appendChild(retryBtn);
  main.prepend(card);
}

function renderAdminConnectionError(message) {
  return createAdminConnectionBanner(message);
}

let currentAdminUser = null;
export function getCurrentAdminUser() {
  return currentAdminUser;
}

export async function initAdminApp() {
  const loaderToken = window.ZevXGlobalLoader ? window.ZevXGlobalLoader.showPageLoader() : null;
  try {
    const res = await fetch("/api/v1/auth/me", { credentials: "same-origin" });
    if (!res.ok) {
      if (res.status === 401) {
        window.location.href = `/admin/login?redirect=${encodeURIComponent(window.location.pathname + window.location.search)}`;
        return false;
      }
      if (window.ZevXGlobalLoader) window.ZevXGlobalLoader.hidePageLoader(loaderToken || true);
      if (res.status === 429) {
        const headerRetry = parseInt(res.headers?.get?.("Retry-After") || "", 10);
        const retryAfterSeconds = Number.isFinite(headerRetry) && headerRetry > 0 ? headerRetry : 60;
        createAdminConnectionBanner(
          `Hệ thống đang tạm giới hạn tốc độ truy cập (HTTP 429). Vui lòng chờ ${retryAfterSeconds} giây trước khi thử lại.`,
          { retryAfterSeconds }
        );
        return false;
      }
      renderAdminConnectionError(`Không thể xác thực máy chủ quản trị (HTTP ${res.status}). Vui lòng tải lại trang sau ít phút.`);
      return false;
    }
    const data = await res.json();
    const user = data?.data?.user;
    if (!user || (user.role !== "admin" && user.role !== "super_admin")) {
      if (window.ZevXGlobalLoader) window.ZevXGlobalLoader.hidePageLoader(loaderToken || true);
      renderAdminForbiddenView();
      return false;
    }
    currentAdminUser = user;
    const nameEl = document.querySelector(".admin-user-name");
    const roleEl = document.querySelector(".admin-user-role");
    if (nameEl) nameEl.textContent = user.full_name || user.username || "Admin";
    if (roleEl) roleEl.textContent = user.role === "super_admin" ? "Super Admin" : "Quản trị viên";
  } catch (err) {
    if (window.ZevXGlobalLoader) window.ZevXGlobalLoader.hidePageLoader(loaderToken || true);
    renderAdminConnectionError(
      "Lỗi kết nối mạng tới máy chủ quản trị. Vui lòng kiểm tra đường truyền và thử lại."
    );
    return false;
  } finally {
    if (window.ZevXGlobalLoader) window.ZevXGlobalLoader.hidePageLoader(loaderToken);
  }

  document.querySelectorAll(".admin-btn-logout").forEach((logoutBtn) => {
    logoutBtn.addEventListener("click", async () => {
      try {
        await fetch("/api/v1/auth/logout", { method: "POST", credentials: "same-origin" });
      } finally {
        window.location.href = "/admin/login";
      }
    });
  });

  const menuToggle = document.querySelector(".admin-menu-toggle");
  const sidebar = document.querySelector(".admin-sidebar");
  let sidebarBackdrop = document.querySelector(".admin-sidebar-backdrop");
  if (sidebar && !sidebarBackdrop) {
    sidebarBackdrop = document.createElement("div");
    sidebarBackdrop.className = "admin-sidebar-backdrop";
    document.body.appendChild(sidebarBackdrop);
  }

  function closeSidebarDrawer() {
    if (!sidebar) return;
    sidebar.classList.remove("open");
    if (sidebarBackdrop) sidebarBackdrop.classList.remove("is-open");
    if (menuToggle) menuToggle.setAttribute("aria-expanded", "false");
  }

  if (menuToggle && sidebar) {
    menuToggle.addEventListener("click", () => {
      const willOpen = !sidebar.classList.contains("open");
      sidebar.classList.toggle("open", willOpen);
      if (sidebarBackdrop) sidebarBackdrop.classList.toggle("is-open", willOpen);
      menuToggle.setAttribute("aria-expanded", String(willOpen));
    });
  }
  if (sidebarBackdrop) {
    sidebarBackdrop.addEventListener("click", closeSidebarDrawer);
  }

  const currentPath = window.location.pathname;
  document.querySelectorAll(".admin-nav-item").forEach((item) => {
    const href = item.getAttribute("href");
    if (!href) return;
    const isMatch =
      currentPath === href ||
      (href === "/admin/index.html" && currentPath === "/admin/") ||
      (href !== "/admin/index.html" && currentPath.startsWith(href.replace("/index.html", "")));
    item.classList.toggle("active", isMatch);
    if (isMatch) {
      item.setAttribute("aria-current", "page");
    } else {
      item.removeAttribute("aria-current");
    }
  });

  document.querySelectorAll(".modal-backdrop").forEach((backdrop) => {
    backdrop.addEventListener("click", (e) => {
      if (e.target === backdrop) closeModal(backdrop);
    });
  });

  document.querySelectorAll(".modal-close").forEach((btn) => {
    btn.addEventListener("click", () => {
      const modal = btn.closest(".modal-backdrop");
      if (modal) closeModal(modal);
    });
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      closeSidebarDrawer();
      document.querySelectorAll(".modal-backdrop.active").forEach((modal) => closeModal(modal));
    }
  });

  return currentAdminUser || true;
}

if (typeof window !== "undefined") {
  try {
    if (!window.__zevx_security_initialized) {
      window.__zevx_security_initialized = true;
      window.ZevXSecurity = Object.freeze({
        version: "5.0.0",
        architecture: "Cloudflare Workers + D1 Serverless Authority",
        resilient: true,
      });
    }
  } catch {}
  window.AdminCore = {
    init: initAdminApp,
    getCurrentAdminUser,
    fetchApi: fetchAdminApi,
    showToast,
    showAdminToast,
    openModal,
    closeModal,
    createIdempotencyKey,
    formatCurrency,
    formatNumber,
    formatDate,
    escapeHtml,
  };
}

export function showAdminLoader(options) {
  if (window.ZevXGlobalLoader) return window.ZevXGlobalLoader.showPageLoader(options);
}
export function hideAdminLoader(force = false) {
  if (window.ZevXGlobalLoader) return window.ZevXGlobalLoader.hidePageLoader(force);
}
export function withAdminLoader(task, options) {
  if (window.ZevXGlobalLoader) return window.ZevXGlobalLoader.withPageLoader(task, options);
  return typeof task === "function" ? task() : task;
}
