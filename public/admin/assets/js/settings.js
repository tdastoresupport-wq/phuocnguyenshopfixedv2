/**
 * Admin Settings Controller (settings.js)
 * Phước Nguyễn Store V5 — Zero Hardcoded Values · Server-Side RBAC Parity
 */

import { initAdminApp, getCurrentAdminUser, fetchAdminApi, showToast } from "./admin.js";

function setFieldValue(id, val) {
  const el = document.getElementById(id);
  if (el) el.value = val !== undefined && val !== null ? String(val) : "";
}

async function loadSettings() {
  const errBanner = document.getElementById("settings-error-banner");
  const errText = document.getElementById("settings-error-text");
  const btnGeneral = document.getElementById("btn-save-general-settings");
  const superCard = document.getElementById("super-admin-settings-card");
  const lockedCard = document.getElementById("super-admin-locked-card");

  if (btnGeneral) btnGeneral.disabled = true;

  try {
    const res = await fetchAdminApi("/api/v1/admin/settings");
    const settings = res?.data?.settings || {};
    const adminUser = getCurrentAdminUser();
    const isSuperAdmin = adminUser?.role === "super_admin";

    if (errBanner) errBanner.classList.add("is-hidden");

    setFieldValue("setting-store-name", settings.store_name);
    setFieldValue("setting-store-slogan", settings.store_slogan);
    setFieldValue("setting-store-desc", settings.store_description);
    setFieldValue("setting-support-email", settings.support_email);
    setFieldValue("setting-hotline", settings.hotline);
    setFieldValue("setting-support-discord", settings.support_discord);
    setFieldValue("setting-support-telegram", settings.support_telegram);
    setFieldValue("setting-meta-title", settings.meta_title);
    setFieldValue("setting-meta-desc", settings.meta_description);
    setFieldValue("setting-footer-text", settings.footer_text);
    setFieldValue("setting-brand-primary", settings.brand_primary || "#1268b2");
    setFieldValue("setting-brand-primary-hover", settings.brand_primary_hover || "#0f65b1");
    setFieldValue("setting-brand-accent", settings.brand_accent || "#58c9ff");
    setFieldValue("setting-brand-logo-url", settings.brand_logo_url || "/assets/images/brand/phuoc-nguyen-store-logo.svg");
    setFieldValue("setting-brand-favicon-url", settings.brand_favicon_url || "/assets/images/brand/favicon.svg");
    setFieldValue("setting-store-url", settings.store_url || "");

    if (btnGeneral) btnGeneral.disabled = false;

    if (isSuperAdmin) {
      superCard?.classList.remove("is-hidden");
      lockedCard?.classList.add("is-hidden");
      setFieldValue("setting-maintenance-mode", settings.maintenance_mode === "true" ? "true" : "false");
      setFieldValue("setting-maintenance-msg", settings.maintenance_message);
      setFieldValue("setting-timezone", settings.timezone || "Asia/Ho_Chi_Minh");
      setFieldValue("setting-min-topup", settings.min_topup_amount);
      setFieldValue("setting-max-topup", settings.max_topup_amount);
      setFieldValue("setting-currency", settings.currency || "VND");
    } else {
      superCard?.classList.add("is-hidden");
      lockedCard?.classList.remove("is-hidden");
    }
  } catch (err) {
    if (errBanner) errBanner.classList.remove("is-hidden");
    if (errText) errText.textContent = `Không thể tải cấu hình cửa hàng từ D1: ${err.message}`;
    showToast(err.message, "error");
  }
}

document.addEventListener("DOMContentLoaded", async () => {
  const authed = await initAdminApp();
  if (!authed) return;

  loadSettings();

  document.getElementById("btn-retry-settings")?.addEventListener("click", loadSettings);

  const formGeneral = document.getElementById("form-settings");
  if (formGeneral) {
    formGeneral.addEventListener("submit", async (e) => {
      e.preventDefault();
      const btn = document.getElementById("btn-save-general-settings");
      if (btn) btn.disabled = true;

      const payload = {
        store_name: document.getElementById("setting-store-name").value.trim(),
        store_slogan: document.getElementById("setting-store-slogan").value.trim(),
        store_description: document.getElementById("setting-store-desc").value.trim(),
        support_email: document.getElementById("setting-support-email").value.trim(),
        hotline: document.getElementById("setting-hotline").value.trim(),
        support_discord: document.getElementById("setting-support-discord").value.trim(),
        support_telegram: document.getElementById("setting-support-telegram").value.trim(),
        meta_title: document.getElementById("setting-meta-title").value.trim(),
        meta_description: document.getElementById("setting-meta-desc").value.trim(),
        footer_text: document.getElementById("setting-footer-text").value.trim(),
        brand_primary: document.getElementById("setting-brand-primary").value.trim(),
        brand_primary_hover: document.getElementById("setting-brand-primary-hover").value.trim(),
        brand_accent: document.getElementById("setting-brand-accent").value.trim(),
        brand_logo_url: document.getElementById("setting-brand-logo-url").value.trim(),
        brand_favicon_url: document.getElementById("setting-brand-favicon-url").value.trim(),
        store_url: document.getElementById("setting-store-url").value.trim(),
      };

      try {
        await fetchAdminApi("/api/v1/admin/settings", {
          method: "PUT",
          body: JSON.stringify(payload),
        });
        showToast("Đã lưu thông số cấu hình công khai của cửa hàng.", "success");
        loadSettings();
      } catch (err) {
        showToast(err.message, "error");
      } finally {
        if (btn) btn.disabled = false;
      }
    });
  }

  const formSuper = document.getElementById("form-super-settings");
  if (formSuper) {
    formSuper.addEventListener("submit", async (e) => {
      e.preventDefault();
      const btn = document.getElementById("btn-save-super-settings");
      if (btn) btn.disabled = true;

      const payload = {
        maintenance_mode: document.getElementById("setting-maintenance-mode").value,
        maintenance_message: document.getElementById("setting-maintenance-msg").value.trim(),
        timezone: document.getElementById("setting-timezone").value.trim() || "Asia/Ho_Chi_Minh",
        min_topup_amount: document.getElementById("setting-min-topup").value.trim(),
        max_topup_amount: document.getElementById("setting-max-topup").value.trim(),
        currency: document.getElementById("setting-currency").value.trim() || "VND",
      };

      try {
        await fetchAdminApi("/api/v1/admin/settings", {
          method: "PUT",
          body: JSON.stringify(payload),
        });
        showToast("Đã cập nhật cấu hình bảo mật hệ thống (Super Admin).", "success");
        loadSettings();
      } catch (err) {
        showToast(err.message, "error");
      } finally {
        if (btn) btn.disabled = false;
      }
    });
  }
});
