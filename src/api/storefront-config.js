/**
 * Public storefront configuration endpoint.
 * Exposes only explicitly allowlisted brand/contact fields; never exposes
 * admin-only settings, credentials, payment secrets, or operational metadata.
 */
import { apiSuccess, apiError } from "../lib/response.js";

const PUBLIC_SETTING_KEYS = Object.freeze([
  "store_name",
  "store_slogan",
  "store_description",
  "support_email",
  "hotline",
  "support_discord",
  "support_telegram",
  "footer_text",
  "meta_title",
  "meta_description",
  "brand_primary",
  "brand_primary_hover",
  "brand_accent",
  "brand_logo_url",
  "brand_favicon_url",
  "store_url",
]);

function safeText(value, fallback, maxLength = 240) {
  const text = typeof value === "string" ? value.trim() : "";
  return text ? text.slice(0, maxLength) : fallback;
}

function safeColor(value, fallback) {
  return typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value.trim())
    ? value.trim().toLowerCase()
    : fallback;
}

function safeAssetPath(value, fallback) {
  if (typeof value !== "string") return fallback;
  const path = value.trim();
  const segments = path.split("/");
  if (
    !path.startsWith("/assets/images/") ||
    path.includes("\\") ||
    path.includes("//") ||
    path.includes("%") ||
    /[?#<>]/.test(path) ||
    segments.slice(1).some((segment) => !segment || segment === "." || segment === "..") ||
    !/^\/assets\/images\/[A-Za-z0-9._/-]+\.(svg|png|webp|jpe?g|gif)$/i.test(path)
  ) return fallback;
  return path;
}

function safeHttpsUrl(value, originOnly = false) {
  if (typeof value !== "string" || !value.trim()) return "";
  try {
    const parsed = new URL(value.trim());
    return parsed.protocol === "https:" ? (originOnly ? parsed.origin : parsed.toString()) : "";
  } catch {
    return "";
  }
}

export async function handleStorefrontConfigApi(request, env) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return apiError("METHOD_NOT_ALLOWED", "Phương thức không được hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
  }

  let values = {};
  try {
    const placeholders = PUBLIC_SETTING_KEYS.map(() => "?").join(", ");
    const result = await env.DB.prepare(
      `SELECT setting_key, setting_value FROM site_settings WHERE setting_key IN (${placeholders})`
    ).bind(...PUBLIC_SETTING_KEYS).all();
    for (const row of result.results || []) values[row.setting_key] = row.setting_value;
  } catch {
    // Keep the storefront usable with safe deployment defaults when optional
    // branding settings have not been migrated yet.
  }

  const brand = {
    store_name: safeText(values.store_name, safeText(env.APP_NAME, "Phước Nguyễn Store", 80), 80),
    store_slogan: safeText(values.store_slogan, "Sản phẩm số chất lượng • Giao dịch minh bạch", 160),
    store_description: safeText(values.store_description, "Cửa hàng sản phẩm số với trải nghiệm mua sắm rõ ràng, an toàn.", 320),
    support_email: safeText(values.support_email, "", 160),
    hotline: safeText(values.hotline, "", 80),
    support_discord: safeHttpsUrl(values.support_discord),
    support_telegram: safeHttpsUrl(values.support_telegram),
    footer_text: safeText(values.footer_text, "", 180),
    meta_title: safeText(values.meta_title, "Phước Nguyễn Store", 160),
    meta_description: safeText(values.meta_description, "Khám phá sản phẩm số tại Phước Nguyễn Store.", 320),
    brand_primary: safeColor(values.brand_primary, "#1268b2"),
    brand_primary_hover: safeColor(values.brand_primary_hover, "#0f65b1"),
    brand_accent: safeColor(values.brand_accent, "#58c9ff"),
    brand_logo_url: safeAssetPath(values.brand_logo_url, "/assets/images/brand/phuoc-nguyen-store-logo.svg"),
    brand_favicon_url: safeAssetPath(values.brand_favicon_url, "/assets/images/brand/favicon.svg"),
    store_url: safeHttpsUrl(values.store_url, true),
  };

  return apiSuccess(
    { brand },
    "Lấy cấu hình giao diện cửa hàng thành công.",
    200,
    { "Cache-Control": "public, max-age=60, s-maxage=60" },
    request
  );
}

function hexToRgba(hex, alpha) {
  const value = hex.replace("#", "");
  const red = parseInt(value.slice(0, 2), 16);
  const green = parseInt(value.slice(2, 4), 16);
  const blue = parseInt(value.slice(4, 6), 16);
  return "rgba(" + red + ", " + green + ", " + blue + ", " + alpha + ")";
}

/**
 * Same-origin CSS theme endpoint. Using a real stylesheet keeps dynamic
 * branding compatible with the application's strict style-src 'self' CSP.
 */
export async function handleStorefrontBrandCssApi(request, env) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("/* Method Not Allowed */", {
      status: 405,
      headers: { "Content-Type": "text/css; charset=utf-8", Allow: "GET, HEAD" }
    });
  }

  let values = {};
  try {
    const keys = ["brand_primary", "brand_primary_hover", "brand_accent"];
    const placeholders = keys.map(() => "?").join(", ");
    const result = await env.DB.prepare(
      "SELECT setting_key, setting_value FROM site_settings WHERE setting_key IN (" + placeholders + ")"
    ).bind(...keys).all();
    for (const row of result.results || []) values[row.setting_key] = row.setting_value;
  } catch {
    // Fall back to the safe compile-time palette if optional settings are unavailable.
  }

  const primary = safeColor(values.brand_primary, "#1268b2");
  const hover = safeColor(values.brand_primary_hover, "#0f65b1");
  const accent = safeColor(values.brand_accent, "#58c9ff");
  const css = ":root{" +
    "--color-primary:" + primary + ";" +
    "--color-primary-hover:" + hover + ";" +
    "--color-primary-active:" + primary + ";" +
    "--color-primary-soft:" + hexToRgba(primary, 0.16) + ";" +
    "--color-primary-border:" + primary + ";" +
    "--color-border-focus:" + accent + ";" +
    "--color-accent:" + accent + ";" +
    "--color-accent-hover:" + hover + ";" +
    "--color-accent-soft:" + hexToRgba(accent, 0.16) + ";" +
    "--color-accent-bright:" + accent + ";" +
    "--color-brand-glow:" + hexToRgba(accent, 0.22) + ";" +
    "--color-text-price:" + accent + ";" +
    "--shadow-focus:0 0 0 3px " + hexToRgba(primary, 0.42) + ";" +
    "--ambient-glow:0 8px 30px " + hexToRgba(primary, 0.14) + ";" +
    "--admin-primary:" + primary + ";" +
    "--admin-primary-hover:" + hover + ";" +
    "--admin-primary-soft:" + hexToRgba(primary, 0.12) + ";" +
    "--admin-accent:" + primary + ";" +
    "--admin-accent-hover:" + hover + ";" +
    "--admin-accent-soft:" + hexToRgba(primary, 0.1) + ";" +
    "--admin-info:" + primary + ";" +
    "--admin-info-bg:" + hexToRgba(primary, 0.08) + ";" +
    "--admin-info-border:" + hexToRgba(primary, 0.28) + ";" +
    "}";

  return new Response(request.method === "HEAD" ? null : css, {
    status: 200,
    headers: {
      "Content-Type": "text/css; charset=utf-8",
      "Cache-Control": "public, max-age=60, s-maxage=60",
      "X-Content-Type-Options": "nosniff"
    }
  });
}
