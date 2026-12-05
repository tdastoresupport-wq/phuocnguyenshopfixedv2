/**
 * ZevX Store — Technical SEO & Sitemap Regression Test Suite
 *
 * Kiểm tra toàn diện:
 * 1. robots.txt hợp lệ, cho phép Googlebot, disallow các trang nhạy cảm, khai báo Sitemap.
 * 2. sitemap.xml hợp lệ, UTF-8, Sitemap 0.9 protocol, URL tuyệt đối thuộc domain phuoc-nguyen-store.pages.dev.
 * 3. Dynamic sitemap generator tích hợp D1 (categories, products, services active).
 * 4. Không lộ trang admin, login, checkout, cart, personal, token, 404 trong sitemap.
 * 5. Canonical URL, meta description, robots tag trên toàn bộ 22 trang HTML storefront.
 * 6. Worker routing cho /sitemap.xml trả về Content-Type: application/xml; charset=utf-8, status 200.
 */

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateSitemapXml, handleRobotsRequest } from "../src/api/sitemap.js";
import worker from "../src/worker.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, "..");
const publicDir = path.join(projectRoot, "public");

describe("ZevX Store — Technical SEO Foundation & Sitemap Suite", () => {
  // ===========================================================================
  // 1. ROBOTS.TXT VERIFICATION
  // ===========================================================================
  test("1. robots.txt tồn tại, không chặn toàn trang và khai báo Sitemap", () => {
    const robotsPath = path.join(publicDir, "robots.txt");
    assert.ok(fs.existsSync(robotsPath), "public/robots.txt phải tồn tại");

    const content = fs.readFileSync(robotsPath, "utf8");
    assert.ok(content.length > 0, "robots.txt không được rỗng");

    // Tuyệt đối không được Disallow toàn bộ website
    assert.strictEqual(
      /^\s*Disallow:\s*\/\s*$/m.test(content),
      false,
      "robots.txt tuyệt đối không được chứa 'Disallow: /' chặn toàn bộ Googlebot"
    );

    // Cho phép index trang công khai
    assert.match(content, /Allow:\s*\//i, "robots.txt phải có chỉ thị Allow: /");
    assert.match(
      content,
      /Sitemap:\s*https:\/\/phuoc-nguyen-store\.pages\.dev\/sitemap\.xml/i,
      "robots.txt phải khai báo Sitemap tuyệt đối https://phuoc-nguyen-store.pages.dev/sitemap.xml"
    );

    // Chặn các khu vực nhạy cảm
    assert.match(content, /Disallow:\s*\/admin/i, "Phải chặn /admin/");
    assert.match(content, /Disallow:\s*\/api/i, "Phải chặn /api/");
    assert.match(content, /Disallow:\s*\/checkout/i, "Phải chặn /checkout");
    assert.match(content, /Disallow:\s*\/cart/i, "Phải chặn /cart");
    assert.match(content, /Disallow:\s*\/login/i, "Phải chặn /login");
    assert.match(content, /Disallow:\s*\/register/i, "Phải chặn /register");
    assert.match(content, /Disallow:\s*\/wallet/i, "Phải chặn /wallet");
    assert.match(content, /Disallow:\s*\/order-lookup/i, "Phải chặn /order-lookup");
    assert.match(content, /Disallow:\s*\/order-detail/i, "Phải chặn /order-detail");
    assert.match(content, /Disallow:\s*\/order-success/i, "Phải chặn /order-success");
  });

  // ===========================================================================
  // 2. STATIC SITEMAP.XML INTEGRITY
  // ===========================================================================
  test("2. public/sitemap.xml tồn tại, UTF-8 hợp lệ và tuân thủ schema Sitemap 0.9", () => {
    const sitemapPath = path.join(publicDir, "sitemap.xml");
    assert.ok(fs.existsSync(sitemapPath), "public/sitemap.xml phải tồn tại");

    const xml = fs.readFileSync(sitemapPath, "utf8");
    assert.match(xml, /^<\?xml\s+version="1\.0"\s+encoding="UTF-8"\?>/i);
    assert.match(xml, /<urlset\s+xmlns="http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9">/i);
    assert.match(xml, /<\/urlset>/i);

    // Mọi URL trong sitemap phải bắt đầu bằng https://phuoc-nguyen-store.pages.dev
    const locMatches = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
    assert.ok(locMatches.length >= 7, "Sitemap phải chứa ít nhất 7 trang tĩnh cốt lõi");

    for (const loc of locMatches) {
      assert.ok(
        loc.startsWith("https://phuoc-nguyen-store.pages.dev/"),
        `URL trong sitemap phải tuyệt đối thuộc domain phuoc-nguyen-store.pages.dev: ${loc}`
      );
      assert.strictEqual(/admin|checkout|cart|login|register|wallet|orders|404/i.test(loc), false, `Sitemap không được chứa trang nhạy cảm: ${loc}`);
    }
  });

  // ===========================================================================
  // 3. DYNAMIC SITEMAP GENERATOR FROM D1
  // ===========================================================================
  test("3. generateSitemapXml() sinh động các danh mục, sản phẩm, dịch vụ từ D1", async () => {
    const mockDb = {
      prepare(sql) {
        return {
          all: async () => {
            if (sql.includes("FROM categories")) {
              return {
                results: [
                  { slug: "accounts", updated_at: "2026-11-01T12:00:00Z" },
                  { slug: "ios-ipados", updated_at: "2026-11-01T12:00:00Z" },
                ],
              };
            }
            if (sql.includes("FROM products")) {
              return {
                results: [
                  { slug: "file-aimlock-v1-vip", updated_at: "2026-11-02T14:40:00Z" },
                  { slug: "aimlock-ver2", updated_at: "2026-11-04T12:44:00Z" },
                ],
              };
            }
            if (sql.includes("FROM services")) {
              return {
                results: [
                  { slug: "cay-cap-level-1-max", updated_at: "2026-11-02T11:19:00Z" },
                ],
              };
            }
            return { results: [] };
          },
        };
      },
    };

    const xml = await generateSitemapXml(mockDb);

    // Chứa trang chủ và danh mục tổng
    assert.match(xml, /<loc>https:\/\/phuoc-nguyen-store\.pages\.dev\/<\/loc>/);
    assert.match(xml, /<loc>https:\/\/phuoc-nguyen-store\.pages\.dev\/products\.html<\/loc>/);
    assert.match(xml, /<loc>https:\/\/phuoc-nguyen-store\.pages\.dev\/services\.html<\/loc>/);

    // Chứa dynamic categories
    assert.match(xml, /<loc>https:\/\/phuoc-nguyen-store\.pages\.dev\/products\.html\?category=accounts<\/loc>/);
    assert.match(xml, /<loc>https:\/\/phuoc-nguyen-store\.pages\.dev\/products\.html\?category=ios-ipados<\/loc>/);

    // Chứa dynamic products
    assert.match(xml, /<loc>https:\/\/phuoc-nguyen-store\.pages\.dev\/product-detail\.html\?slug=file-aimlock-v1-vip<\/loc>/);
    assert.match(xml, /<loc>https:\/\/phuoc-nguyen-store\.pages\.dev\/product-detail\.html\?slug=aimlock-ver2<\/loc>/);

    // Chứa dynamic services
    assert.match(xml, /<loc>https:\/\/phuoc-nguyen-store\.pages\.dev\/service-detail\.html\?slug=cay-cap-level-1-max<\/loc>/);

    // Tuyệt đối không chứa trang nhạy cảm
    assert.strictEqual(xml.includes("/admin/"), false);
    assert.strictEqual(xml.includes("/cart.html"), false);
    assert.strictEqual(xml.includes("/checkout.html"), false);
    assert.strictEqual(xml.includes("/login.html"), false);
  });

  // ===========================================================================
  // 4. WORKER ROUTING FOR /sitemap.xml
  // ===========================================================================
  test("4. Worker xử lý GET /sitemap.xml trả về Content-Type application/xml; charset=utf-8", async () => {
    const mockEnv = {
      DB: {
        prepare: () => ({ all: async () => ({ results: [] }) }),
      },
      ASSETS: {
        fetch: async () => new Response("Static asset", { status: 200 }),
      },
    };

    const req = new Request("https://phuoc-nguyen-store.pages.dev/sitemap.xml", {
      headers: { Accept: "application/xml" },
    });
    const res = await worker.fetch(req, mockEnv);

    assert.strictEqual(res.status, 200);
    const contentType = res.headers.get("Content-Type") || "";
    assert.ok(
      contentType.includes("application/xml"),
      `Content-Type phải là application/xml: ${contentType}`
    );
    assert.ok(contentType.includes("charset=utf-8"));

    const body = await res.text();
    assert.match(body, /<urlset\s+xmlns="http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9">/);
    assert.match(body, /<loc>https:\/\/phuoc-nguyen-store\.pages\.dev\/<\/loc>/);
  });

  // ===========================================================================
  // 5. HTML META TAGS & CANONICAL AUDIT ACROSS ALL 22 PAGES
  // ===========================================================================
  test("5. Kiểm tra đầy đủ Canonical URL và Meta Robots trên toàn bộ 22 trang HTML", () => {
    const publicPages = [
      "index.html",
      "products.html",
      "product-detail.html",
      "services.html",
      "service-detail.html",
      "guide.html",
      "terms.html",
      "privacy.html",
      "warranty.html",
    ];

    for (const file of publicPages) {
      const html = fs.readFileSync(path.join(publicDir, file), "utf8");
      assert.match(html, /<title>[^<]+<\/title>/i, file + " must include a title");
      assert.match(html, /<meta\s+name=["']description["']\s+content=["'][^"']+["']/i, file + " must include a meta description");
      assert.match(html, /<meta\s+name=["']robots["']\s+content=["']index,\s*follow["']/i, file + " must be indexable");
      assert.doesNotMatch(html, /zevxstorez\.pages\.dev/i, file + " must not retain the old shop host");
    }

    const brandJs = fs.readFileSync(path.join(publicDir, "assets", "js", "brand.js"), "utf8");
    assert.ok(brandJs.includes("function applyCanonical(brand)"), "Brand runtime must generate the canonical link");
    assert.ok(brandJs.includes("brand.store_url || window.location.origin"), "Canonical must use the configured store origin or active host");
    assert.ok(brandJs.includes('canonical.rel = "canonical"'), "Brand runtime must create a canonical link when absent");

    const privatePages = [
      "cart.html",
      "checkout.html",
      "login.html",
      "register.html",
      "wallet.html",
      "orders.html",
      "order-detail.html",
      "order-lookup.html",
      "order-success.html",
      "profile.html",
      "settings.html",
      "design-preview.html",
      "404.html",
    ];

    for (const file of privatePages) {
      const html = fs.readFileSync(path.join(publicDir, file), "utf8");
      assert.match(
        html,
        /<meta\s+name=["']robots["']\s+content=["']noindex,\s*nofollow["']/i,
        `${file} phải có meta robots: noindex, nofollow`
      );
    }

    // Verification tokens are domain-specific; the new owner must add their own token.
    const indexHtml = fs.readFileSync(path.join(publicDir, "index.html"), "utf8");
    assert.doesNotMatch(indexHtml, /google-site-verification/i, "Do not carry another shop's Search Console token");

  });
});


test("7. Runtime robots.txt uses the shop's verified HTTPS origin", async () => {
  const response = await handleRobotsRequest(
    new Request("https://preview.phuoc-nguyen-store.pages.dev/robots.txt"),
    {
      DB: {
        prepare(sql) {
          assert.match(sql, /site_settings/);
          return {
            bind(key) {
              assert.equal(key, "store_url");
              return {
                async first() {
                  return { setting_value: "https://www.phuocnguyen.vn/shop" };
                }
              };
            }
          };
        }
      }
    }
  );

  const body = await response.text();
  assert.equal(response.status, 200);
  assert.ok((response.headers.get("content-type") || "").includes("text/plain"));
  assert.ok(body.includes("Sitemap: https://www.phuocnguyen.vn/sitemap.xml"));
  assert.doesNotMatch(body, /zevxstorez/i);
});
