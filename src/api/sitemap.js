/**
 * ZevX Store — Technical SEO Dynamic XML Sitemap Generator
 *
 * Tiêu chuẩn kỹ thuật:
 * - Tuân thủ chuẩn Sitemap 0.9 Protocol (http://www.sitemaps.org/schemas/sitemap/0.9).
 * - Tự động tổng hợp dữ liệu động từ Cloudflare D1 Database (Categories, Products, Services active).
 * - Loại trừ tuyệt đối: Admin, Login, Register, Cart, Checkout, Profile, Settings, Wallet, Order token, 404.
 * - Khi D1 gặp sự cố trên runtime, trả về HTTP 503 kèm Cache-Control: no-store để ngăn công cụ tìm kiếm
 *   lưu trữ bản sitemap thiếu dữ liệu và xóa chỉ mục sản phẩm (Anti-Deindexing Outage Protection).
 */

import { safeError } from "../lib/logger.js";
import { applySecurityHeaders } from "../lib/security-headers.js";

const BASE_URL = "https://phuoc-nguyen-store.pages.dev";

function normalizeBaseUrl(value, fallback = BASE_URL) {
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return fallback;
    return parsed.origin;
  } catch {
    return fallback;
  }
}

async function resolveCanonicalOrigin(request, db) {
  const requestOrigin = normalizeBaseUrl(new URL(request.url).origin, BASE_URL);
  try {
    const row = await db.prepare(
      "SELECT setting_value FROM site_settings WHERE setting_key = ? LIMIT 1"
    ).bind("store_url").first();
    const configured = typeof row?.setting_value === "string" ? row.setting_value.trim() : "";
    if (configured) {
      const parsed = new URL(configured);
      if (parsed.protocol === "https:") return parsed.origin;
    }
  } catch {
    // The request origin remains a safe, deployment-specific fallback.
  }
  return requestOrigin;
}

function formatIsoDate(dateVal) {
  if (!dateVal) return new Date().toISOString().split("T")[0];
  try {
    const d = new Date(dateVal);
    if (isNaN(d.getTime())) return new Date().toISOString().split("T")[0];
    return d.toISOString().split("T")[0];
  } catch {
    return new Date().toISOString().split("T")[0];
  }
}

function escapeXml(unsafe) {
  return String(unsafe || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export async function generateSitemapXml(db, baseUrl = BASE_URL) {
  const origin = normalizeBaseUrl(baseUrl);
  const urls = [];
  const today = new Date().toISOString().split("T")[0];

  // 1. Các trang tĩnh công khai có giá trị cao
  urls.push(
    { loc: `${origin}/`, changefreq: "daily", priority: "1.0", lastmod: today },
    { loc: `${origin}/products.html`, changefreq: "daily", priority: "0.9", lastmod: today },
    { loc: `${origin}/services.html`, changefreq: "daily", priority: "0.9", lastmod: today },
    { loc: `${origin}/guide.html`, changefreq: "weekly", priority: "0.7", lastmod: "2026-11-01" },
    { loc: `${origin}/warranty.html`, changefreq: "monthly", priority: "0.6", lastmod: "2026-11-01" },
    { loc: `${origin}/terms.html`, changefreq: "monthly", priority: "0.5", lastmod: "2026-11-01" },
    { loc: `${origin}/privacy.html`, changefreq: "monthly", priority: "0.5", lastmod: "2026-11-01" }
  );

  // 2. Truy vấn dữ liệu động từ D1 (KHÔNG nuốt lỗi khi D1 được cung cấp để tránh sinh sitemap rỗng khi DB lỗi)
  if (db && typeof db.prepare === "function") {
    const [catRes, prodRes, srvRes] = await Promise.all([
      db.prepare("SELECT slug, updated_at FROM categories WHERE status = 'active' AND (access_scope IS NULL OR access_scope = 'public') ORDER BY sort_order ASC").all(),
      db.prepare("SELECT p.slug, p.updated_at FROM products p LEFT JOIN categories c ON p.category_id = c.id WHERE p.status = 'active' AND (p.channel IS NULL OR p.channel = 'retail' OR p.channel = 'both') AND (c.access_scope IS NULL OR c.access_scope = 'public') ORDER BY p.updated_at DESC").all(),
      db.prepare("SELECT slug, updated_at FROM services WHERE status = 'active' ORDER BY updated_at DESC").all(),
    ]);

    for (const cat of catRes?.results || []) {
      if (!cat.slug) continue;
      urls.push({
        loc: `${origin}/products.html?category=${encodeURIComponent(cat.slug)}`,
        changefreq: "weekly",
        priority: "0.8",
        lastmod: formatIsoDate(cat.updated_at),
      });
    }

    for (const prod of prodRes?.results || []) {
      if (!prod.slug) continue;
      urls.push({
        loc: `${origin}/product-detail.html?slug=${encodeURIComponent(prod.slug)}`,
        changefreq: "weekly",
        priority: "0.8",
        lastmod: formatIsoDate(prod.updated_at),
      });
    }

    for (const srv of srvRes?.results || []) {
      if (!srv.slug) continue;
      urls.push({
        loc: `${origin}/service-detail.html?slug=${encodeURIComponent(srv.slug)}`,
        changefreq: "weekly",
        priority: "0.8",
        lastmod: formatIsoDate(srv.updated_at),
      });
    }
  }

  let xml = `<?xml version="1.0" encoding="UTF-8"?>\n`;
  xml += `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n`;

  for (const item of urls) {
    xml += `  <url>\n`;
    xml += `    <loc>${escapeXml(item.loc)}</loc>\n`;
    if (item.lastmod) xml += `    <lastmod>${escapeXml(item.lastmod)}</lastmod>\n`;
    if (item.changefreq) xml += `    <changefreq>${escapeXml(item.changefreq)}</changefreq>\n`;
    if (item.priority) xml += `    <priority>${escapeXml(item.priority)}</priority>\n`;
    xml += `  </url>\n`;
  }

  xml += `</urlset>\n`;
  return xml;
}

/**
 * Endpoint Handler cho /sitemap.xml
 */
export async function handleSitemapRequest(request, env) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return applySecurityHeaders(
      new Response("Method Not Allowed", {
        status: 405,
        headers: { Allow: "GET, HEAD", "Cache-Control": "no-store" },
      }),
      request
    );
  }

  if (!env || !env.DB || typeof env.DB.prepare !== "function") {
    return applySecurityHeaders(
      new Response(
        `<?xml version="1.0" encoding="UTF-8"?><error>Service Temporarily Unavailable</error>`,
        {
          status: 503,
          headers: {
            "Content-Type": "application/xml; charset=utf-8",
            "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
            "Retry-After": "60",
            "X-Content-Type-Options": "nosniff",
          },
        }
      ),
      request
    );
  }

  try {
    const origin = await resolveCanonicalOrigin(request, env.DB);
    const xml = await generateSitemapXml(env.DB, origin);
    return applySecurityHeaders(
      new Response(request.method === "HEAD" ? null : xml, {
        status: 200,
        headers: {
          "Content-Type": "application/xml; charset=utf-8",
          "Cache-Control": "public, max-age=3600, s-maxage=3600",
          "X-Content-Type-Options": "nosniff",
        },
      }),
      request
    );
  } catch (error) {
    safeError("ZevX Sitemap", "D1 query failed while generating sitemap:", error?.message || "Unknown error");
    return applySecurityHeaders(
      new Response(
        `<?xml version="1.0" encoding="UTF-8"?><error>Service Temporarily Unavailable</error>`,
        {
          status: 503,
          headers: {
            "Content-Type": "application/xml; charset=utf-8",
            "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
            "Retry-After": "60",
            "X-Content-Type-Options": "nosniff",
          },
        }
      ),
      request
    );
  }
}


/**
 * Runtime robots.txt handler. The sitemap origin follows the verified store_url
 * setting, or the active request origin when a custom domain has not been set.
 */
export async function handleRobotsRequest(request, env) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return applySecurityHeaders(
      new Response("Method Not Allowed", {
        status: 405,
        headers: { Allow: "GET, HEAD", "Cache-Control": "no-store" }
      }),
      request
    );
  }

  const origin = await resolveCanonicalOrigin(request, env?.DB);
  const body = [
    "# Phuoc Nguyen Store — Runtime crawler directives",
    "",
    "User-agent: *",
    "Allow: /",
    "Allow: /products.html",
    "Allow: /services.html",
    "Allow: /product-detail.html",
    "Allow: /service-detail.html",
    "Allow: /guide.html",
    "Allow: /terms.html",
    "Allow: /privacy.html",
    "Allow: /warranty.html",
    "Allow: /assets/",
    "",
    "Disallow: /admin/",
    "Disallow: /api/",
    "Disallow: /login",
    "Disallow: /register",
    "Disallow: /profile",
    "Disallow: /settings",
    "Disallow: /wallet",
    "Disallow: /cart",
    "Disallow: /checkout",
    "Disallow: /orders",
    "Disallow: /order-detail",
    "Disallow: /order-lookup",
    "Disallow: /order-success",
    "Disallow: /design-preview",
    "Disallow: /404",
    "",
    "Sitemap: " + origin + "/sitemap.xml",
    ""
  ].join("\n");

  return applySecurityHeaders(
    new Response(request.method === "HEAD" ? null : body, {
      status: 200,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "public, max-age=3600, s-maxage=3600",
        "X-Content-Type-Options": "nosniff"
      }
    }),
    request
  );
}
