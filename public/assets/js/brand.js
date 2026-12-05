/**
 * Runtime white-label brand layer.
 * Only public branding fields are fetched from the Worker allowlist endpoint.
 */
(() => {
  "use strict";

  const DEFAULT_BRAND = Object.freeze({
    store_name: "Phước Nguyễn Store",
    store_slogan: "Sản phẩm số chất lượng • Giao dịch minh bạch",
    store_description: "Cửa hàng sản phẩm số với trải nghiệm mua sắm rõ ràng, an toàn.",
    meta_title: "Phước Nguyễn Store",
    meta_description: "Khám phá sản phẩm số tại Phước Nguyễn Store.",
    brand_primary: "#1268b2",
    brand_primary_hover: "#0f65b1",
    brand_accent: "#58c9ff",
    brand_logo_url: "/assets/images/brand/phuoc-nguyen-store-logo.svg",
    brand_favicon_url: "/assets/images/brand/favicon.svg",
    store_url: "",
    footer_text: ""
  });

  const BRAND_TEXT_PATTERN = /ZevX Store/g;
  const SKIP_TEXT_SELECTOR = "script, style, noscript, textarea, input, code, pre";

  function safeText(value, fallback, maxLength = 320) {
    const result = typeof value === "string" ? value.trim() : "";
    return (result || fallback).slice(0, maxLength);
  }

  function safeColor(value, fallback) {
    return typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value.trim())
      ? value.trim().toLowerCase()
      : fallback;
  }

  function safeAssetPath(value, fallback) {
    if (typeof value !== "string") return fallback;
    const path = value.trim();
    if (
      !path.startsWith("/assets/images/") ||
      path.includes("..") ||
      path.includes("\\") ||
      path.includes("//") ||
      /[?#<>]/.test(path) ||
      !/\.(svg|png|webp|jpe?g|gif)$/i.test(path)
    ) return fallback;
    return path;
  }

  function hexToRgba(hex, alpha) {
    const value = hex.replace("#", "");
    const red = parseInt(value.slice(0, 2), 16);
    const green = parseInt(value.slice(2, 4), 16);
    const blue = parseInt(value.slice(4, 6), 16);
    return `rgba(${red}, ${green}, ${blue}, ${alpha})`;
  }

  function normalizeBrand(raw = {}) {
    const name = safeText(raw.store_name, DEFAULT_BRAND.store_name, 80);
    return {
      ...DEFAULT_BRAND,
      ...raw,
      store_name: name,
      store_slogan: safeText(raw.store_slogan, DEFAULT_BRAND.store_slogan, 160),
      store_description: safeText(raw.store_description, DEFAULT_BRAND.store_description, 320),
      meta_title: safeText(raw.meta_title, name, 160),
      meta_description: safeText(raw.meta_description, DEFAULT_BRAND.meta_description, 320),
      brand_primary: safeColor(raw.brand_primary, DEFAULT_BRAND.brand_primary),
      brand_primary_hover: safeColor(raw.brand_primary_hover, DEFAULT_BRAND.brand_primary_hover),
      brand_accent: safeColor(raw.brand_accent, DEFAULT_BRAND.brand_accent),
      brand_logo_url: safeAssetPath(raw.brand_logo_url, DEFAULT_BRAND.brand_logo_url),
      brand_favicon_url: safeAssetPath(raw.brand_favicon_url, DEFAULT_BRAND.brand_favicon_url),
      store_url: typeof raw.store_url === "string" && /^https:\/\//i.test(raw.store_url) ? raw.store_url.replace(/\/$/, "") : "",
      footer_text: safeText(raw.footer_text, "", 180)
    };
  }

  function isBuyerFacingPage() {
    const path = window.location.pathname || "/";
    return !/^\/(?:admin|seller)(?:\/|$)/i.test(path);
  }

  function ensureBrandStylesheet() {
    if (!document.head || document.getElementById("store-brand-theme")) return;
    const stylesheet = document.createElement("link");
    stylesheet.id = "store-brand-theme";
    stylesheet.rel = "stylesheet";
    stylesheet.href = "/api/v1/storefront/brand.css";
    document.head.appendChild(stylesheet);
  }

  function ensureStorefrontV2Stylesheet() {
    if (!document.head || !isBuyerFacingPage() || document.getElementById("storefront-v2-theme")) return;
    const stylesheet = document.createElement("link");
    stylesheet.id = "storefront-v2-theme";
    stylesheet.rel = "stylesheet";
    stylesheet.href = "/assets/css/storefront-v2.css";
    document.head.appendChild(stylesheet);
  }

  function replaceLegacyText(root, storeName) {
    if (!root || !document.createTreeWalker) return;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const nodes = [];
    let current;
    while ((current = walker.nextNode())) {
      const parent = current.parentElement;
      if (parent && !parent.closest(SKIP_TEXT_SELECTOR) && BRAND_TEXT_PATTERN.test(current.nodeValue)) {
        nodes.push(current);
      }
      BRAND_TEXT_PATTERN.lastIndex = 0;
    }
    for (const node of nodes) {
      node.nodeValue = node.nodeValue.replace(BRAND_TEXT_PATTERN, storeName);
    }
  }

  function assetMimeType(path) {
    const extension = String(path || "").toLowerCase().split(".").pop();
    const types = {
      svg: "image/svg+xml",
      png: "image/png",
      webp: "image/webp",
      jpg: "image/jpeg",
      jpeg: "image/jpeg",
      gif: "image/gif"
    };
    return types[extension] || "application/octet-stream";
  }

  function applyBrandAssets(brand) {
    const logoMime = assetMimeType(brand.brand_logo_url);
    const faviconMime = assetMimeType(brand.brand_favicon_url);
    const logoSelector = [
      "img.brand-logo-img",
      "img.footer-logo-img",
      "img[src*='zevx-store-logo']",
      "img[src*='phuoc-nguyen-store-logo']"
    ].join(",");
    document.querySelectorAll(logoSelector).forEach((img) => {
      img.src = brand.brand_logo_url;
      img.alt = brand.store_name;
    });
    document.querySelectorAll("picture").forEach((picture) => {
      if (picture.querySelector("img.brand-logo-img")) {
        picture.querySelectorAll("source").forEach((source) => {
          source.srcset = brand.brand_logo_url;
          source.type = logoMime;
        });
      }
    });

    document.querySelectorAll(".zevx-loader-gif, .zevx-inline-loader-gif, img[src*='zevx-store-loading']").forEach((img) => {
      img.src = "/assets/images/brand/phuoc-nguyen-store-loader.svg";
      img.alt = "Đang tải " + brand.store_name;
    });

    document.querySelectorAll('link[rel~="icon"]').forEach((link) => {
      link.href = brand.brand_favicon_url;
      link.type = faviconMime;
    });
    document.querySelectorAll("img[src*='/assets/images/mascot/']").forEach((img) => {
      img.src = "/assets/images/mascot/phuoc-nguyen-companion.svg";
      img.alt = "Companion " + brand.store_name;
    });
  }

  function setMeta(selector, value, attribute = "content") {
    if (!value) return;
    let element = document.querySelector(selector);
    if (!element) {
      const match = selector.match(/^meta\[(name|property)=["']([^"']+)["']\]$/);
      if (!match) return;
      element = document.createElement("meta");
      element.setAttribute(match[1], match[2]);
      document.head.appendChild(element);
    }
    element.setAttribute(attribute, value);
  }

  function applyCanonical(brand) {
    const base = brand.store_url || window.location.origin;
    if (!/^https:[/][/]/i.test(base)) return;
    let canonical = document.querySelector('link[rel="canonical"]');
    if (!canonical) {
      canonical = document.createElement("link");
      canonical.rel = "canonical";
      document.head.appendChild(canonical);
    }
    canonical.href = new URL(window.location.pathname, `${base}/`).toString();
  }

  function applyBrand(raw) {
    const brand = normalizeBrand(raw);
    window.StoreBrand = Object.freeze({ ...brand });
    document.documentElement.dataset.storeBrand = "phuoc-nguyen";
    ensureBrandStylesheet();
    ensureStorefrontV2Stylesheet();

    replaceLegacyText(document.body, brand.store_name);
    document.title = document.title.replace(BRAND_TEXT_PATTERN, brand.store_name);
    BRAND_TEXT_PATTERN.lastIndex = 0;

    document.querySelectorAll("[alt], [title], [aria-label], [placeholder]").forEach((element) => {
      for (const attribute of ["alt", "title", "aria-label", "placeholder"]) {
        const value = element.getAttribute(attribute);
        if (value && value.includes("ZevX Store")) {
          element.setAttribute(attribute, value.replace(BRAND_TEXT_PATTERN, brand.store_name));
        }
        BRAND_TEXT_PATTERN.lastIndex = 0;
      }
    });

    applyBrandAssets(brand);
    setMeta('meta[name="theme-color"]', brand.brand_primary);
    const descriptionMeta = document.querySelector('meta[name="description"]');
    const pathname = window.location.pathname || "/";
    const isStoreHomepage = pathname === "/" || pathname === "/index.html";
    if (descriptionMeta) {
      const existingDescription = descriptionMeta.getAttribute("content") || brand.meta_description;
      descriptionMeta.setAttribute(
        "content",
        isStoreHomepage
          ? brand.meta_description
          : existingDescription.replace(BRAND_TEXT_PATTERN, () => brand.store_name)
      );
      BRAND_TEXT_PATTERN.lastIndex = 0;
    }
    if (isStoreHomepage && brand.meta_title) {
      document.title = brand.meta_title;
    }
    setMeta('meta[property="og:title"]', document.title);
    setMeta('meta[property="og:description"]', descriptionMeta?.getAttribute("content") || brand.meta_description);
    const absoluteBrandImage = new URL(brand.brand_logo_url, window.location.origin).toString();
    setMeta('meta[property="og:image"]', absoluteBrandImage);
    setMeta('meta[name="twitter:card"]', "summary_large_image");
    setMeta('meta[name="twitter:title"]', document.title);
    setMeta('meta[name="twitter:description"]', descriptionMeta?.getAttribute("content") || brand.meta_description);
    setMeta('meta[name="twitter:image"]', absoluteBrandImage);
    applyCanonical(brand);

    if (brand.footer_text) {
      const footer = document.querySelector(".footer-bottom-row");
      const copyright = footer?.querySelector("span");
      if (copyright) copyright.textContent = brand.footer_text.replace(/\{year\}/g, String(new Date().getFullYear()));
    }
  }

  applyBrand(DEFAULT_BRAND);

  const observer = new MutationObserver((records) => {
    const brand = window.StoreBrand || DEFAULT_BRAND;
    for (const record of records) {
      if (record.type === "characterData" && record.target.nodeValue?.includes("ZevX Store")) {
        record.target.nodeValue = record.target.nodeValue.replace(BRAND_TEXT_PATTERN, brand.store_name);
        BRAND_TEXT_PATTERN.lastIndex = 0;
      }
      if (record.type === "childList") {
        record.addedNodes.forEach((node) => {
          if (node.nodeType === Node.TEXT_NODE && node.nodeValue?.includes("ZevX Store")) {
            node.nodeValue = node.nodeValue.replace(BRAND_TEXT_PATTERN, brand.store_name);
            BRAND_TEXT_PATTERN.lastIndex = 0;
          } else if (node.nodeType === Node.ELEMENT_NODE) {
            replaceLegacyText(node, brand.store_name);
            if (
              node.matches?.("img.brand-logo-img, img.footer-logo-img, img.zevx-loader-gif, img.zevx-inline-loader-gif, img[src*='/assets/images/mascot/']")
            ) applyBrandAssets(brand);
          }
        });
      }
    }
  });
  if (document.body) observer.observe(document.body, { subtree: true, childList: true, characterData: true });
  document.addEventListener("DOMContentLoaded", () => applyBrand(window.StoreBrand || DEFAULT_BRAND), { once: true });

  fetch("/api/v1/storefront/config", { credentials: "same-origin", cache: "default", headers: { Accept: "application/json" } })
    .then((response) => response.ok ? response.json() : null)
    .then((payload) => {
      if (payload?.success && payload?.data?.brand) applyBrand(payload.data.brand);
    })
    .catch(() => {
      // The compiled-in defaults keep the public storefront branded during API outages.
    });
})();