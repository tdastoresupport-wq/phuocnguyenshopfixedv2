/**
 * Phước Nguyễn Store — Seller Center Common Controller (seller-common.js)
 * Auth Guard · API Client · Cart Sync · Shared UI
 */

export function escapeHtml(str) {
  if (str === null || str === undefined) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Cho phép đường dẫn cùng origin, data raster base64, blob cùng origin hoặc HTTPS.
 * từ chối javascript:/vbscript:/data:text/html để tránh DOM attribute XSS.
 */
export function sanitizeImageUrl(url, fallback = "") {
  if (!url || typeof url !== "string") return fallback;
  const trimmed = url.trim();
  if (!trimmed || trimmed.startsWith("//")) return fallback;
  if (Array.from(trimmed).some((char) => {
    const code = char.charCodeAt(0);
    return code <= 31 || code === 127 || char === "\\";
  })) return fallback;

  // Same-origin static paths are safe relative references.
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return trimmed;

  // Only allow base64 raster data images. Never allow data:image/svg+xml.
  const rasterDataUrl = new RegExp(
    "^data:image/(?:png|jpe?g|webp|gif);base64,[a-z0-9+/]+=*$",
    "i"
  );
  if (rasterDataUrl.test(trimmed)) return trimmed;

  const currentOrigin =
    typeof window !== "undefined" && window.location?.origin
      ? window.location.origin
      : "";

  // During static/Node rendering there is no document origin. Permit only
  // explicitly absolute HTTPS URLs; never resolve relative paths against an old shop.
  if (!currentOrigin) {
    try {
      const absoluteUrl = new URL(trimmed);
      return absoluteUrl.protocol === "https:" && !absoluteUrl.username && !absoluteUrl.password
        ? absoluteUrl.href
        : fallback;
    } catch {
      return fallback;
    }
  }

  if (trimmed.startsWith("blob:")) {
    try {
      const blobUrl = new URL(trimmed);
      return blobUrl.origin === currentOrigin ? blobUrl.href : fallback;
    } catch {
      return fallback;
    }
  }

  try {
    const parsed = new URL(trimmed, currentOrigin);
    const isSameOrigin = parsed.origin === currentOrigin;
    const isHttps = parsed.protocol === "https:";
    const isLocalHttp = isSameOrigin &&
      parsed.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(window.location.hostname);

    if (!parsed.username && !parsed.password && (isHttps || isLocalHttp)) {
      return isSameOrigin
        ? `${parsed.pathname}${parsed.search}${parsed.hash}`
        : parsed.href;
    }
  } catch {
    return fallback;
  }

  return fallback;
}

export function formatCurrency(amount) {
  const num = Number(amount || 0);
  return `${num.toLocaleString("vi-VN")} ₫`;
}

export function formatDate(isoString) {
  if (!isoString) return "—";
  try {
    const d = new Date(isoString);
    if (isNaN(d.getTime())) return "—";
    return d.toLocaleString("vi-VN", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "—";
  }
}

export function showSellerToast(message, type = "info") {
  let toastContainer = document.getElementById("seller-toast-container");
  if (!toastContainer) {
    toastContainer = document.createElement("div");
    toastContainer.id = "seller-toast-container";
    toastContainer.classList.add("seller-toast-container");
    document.body.appendChild(toastContainer);
  }

  const toast = document.createElement("div");
  // Styling via CSP-safe classes: .seller-toast base + type variant
  toast.classList.add("seller-toast", `seller-toast-${type}`);
  toast.textContent = message;

  toastContainer.appendChild(toast);
  setTimeout(() => {
    toast.classList.add("is-fading");
    setTimeout(() => toast.remove(), 300);
  }, 3500);
}

export async function fetchSellerApi(endpoint, options = {}) {
  const headers = {
    "Content-Type": "application/json",
    ...(options.headers || {}),
  };

  const res = await fetch(endpoint, {
    ...options,
    headers,
  });

  let data;
  try {
    data = await res.json();
  } catch {
    data = null;
  }

  if (!res.ok) {
    const errorMsg = data?.error?.message || data?.message || `Lỗi máy chủ (${res.status})`;
    const err = new Error(errorMsg);
    err.status = res.status;
    err.code = data?.error?.code || data?.code;
    throw err;
  }

  return data;
}

export async function initSellerAuthGuard() {
  try {
    const profileRes = await fetchSellerApi("/api/v1/seller/profile");
    if (!profileRes || !profileRes.data) {
      throw new Error("Không có dữ liệu Seller");
    }

    const sellerUser = profileRes.data.user;
    const sellerProfile = profileRes.data.seller_profile;

    // Hiển thị tên tài khoản ở header nếu có element
    const userNameEl = document.getElementById("seller-user-display");
    if (userNameEl) {
      userNameEl.textContent = `@${sellerUser.username}`;
    }

    // Đồng bộ số lượng giỏ hàng sỉ
    syncSellerCartCount();

    return { user: sellerUser, profile: sellerProfile };
  } catch (err) {
    if (err.status === 401) {
      window.location.href = `/login.html?redirect=${encodeURIComponent(window.location.pathname)}`;
    } else if (err.status === 403) {
      alert("Tài khoản của bạn chưa được cấp quyền Seller. Vui lòng liên hệ Admin để đăng ký đại lý sỉ.");
      window.location.href = "/";
    } else {
      console.error("Lỗi xác thực Seller Center:", err);
    }
    return null;
  }
}

export async function syncSellerCartCount() {
  const badge = document.getElementById("seller-cart-count");
  if (!badge) return;

  try {
    const cartRes = await fetchSellerApi("/api/v1/seller/cart");
    const count = Number(cartRes?.data?.total_items || 0);
    badge.textContent = count > 99 ? "99+" : String(count);
  } catch {
    badge.textContent = "0";
  }
}
