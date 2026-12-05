/**
 * Regression Test Suite:
 * 1. Admin Product: Category select & asset picker initialization
 * 2. Storefront Checkout: Dynamic Account requirement based on cart categories
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

test("1. Admin Products Controller: Category select handles array format & asset pickers initialized", () => {
  const productsJs = fs.readFileSync(path.resolve("public/admin/assets/js/products.js"), "utf8");

  // Verify asset picker is imported and initialized
  assert.ok(productsJs.includes('import { initAssetPickers, updateAssetPreview }'), "Must import initAssetPickers and updateAssetPreview");
  assert.ok(productsJs.includes('initAssetPickers();'), "Must call initAssetPickers() in DOMContentLoaded");

  // Verify category selection supports array and object response
  assert.ok(productsJs.includes('Array.isArray(res?.data)'), "Category select must support array response from API");

  // Verify PUT vs POST on edit vs create
  assert.ok(productsJs.includes('const method = prodId ? "PUT" : "POST";'), "Must switch to PUT method when prodId exists");
  assert.ok(productsJs.includes('updateAssetPreview("prod-thumb-preview"'), "Must update preview when editing product");
});

test("2. Admin Asset Picker: Modal markup conforms to modal-backdrop design system", () => {
  const pickerJs = fs.readFileSync(path.resolve("public/admin/assets/js/components/asset-picker.js"), "utf8");

  assert.ok(pickerJs.includes('modal.className = "modal-backdrop";'), "Picker modal must use modal-backdrop class");
  assert.ok(pickerJs.includes('modal.setAttribute("aria-hidden", "true");'), "Picker modal must have aria-hidden");
  assert.ok(pickerJs.includes('modal-box admin-modal-wide'), "Picker modal must use modal-box");
  assert.ok(pickerJs.includes('modal-close'), "Picker modal close button must use modal-close class");
});

test("3. Checkout Dynamic Form: Account field is conditionally required only for Account category", () => {
  const checkoutJs = fs.readFileSync(path.resolve("public/assets/js/checkout.js"), "utf8");

  // Verify hasAccountItems check
  assert.ok(checkoutJs.includes('hasAccountItems'), "Must check if cart has account items");
  assert.ok(checkoutJs.includes('cat_accounts'), "Must check for cat_accounts category ID");

  // Verify validation condition
  assert.ok(checkoutJs.includes('if (hasAccountItems && !robloxUsername)'), "Must only require account name when cart contains account items");

  // Verify dynamic label rendering
  assert.ok(checkoutJs.includes('Tên tài khoản nhận bàn giao'), "Must display account recipient label when buying account");
  assert.ok(checkoutJs.includes('Ghi chú thiết bị / Phiên bản hệ thống (tùy chọn)'), "Must display optional device note when buying non-account items");
});

test("4. Public HTML Footers: 4 official digital categories present and zero obsolete gamepass links", () => {
  const indexHtml = fs.readFileSync(path.resolve("public/index.html"), "utf8");

  assert.ok(indexHtml.includes('/products.html?category=accounts'), "Footer must link to accounts category");
  assert.ok(indexHtml.includes('/products.html?category=ios-ipados'), "Footer must link to iOS category");
  assert.ok(indexHtml.includes('/products.html?category=android-apk'), "Footer must link to Android category");
  assert.ok(indexHtml.includes('/products.html?category=pc-windows'), "Footer must link to PC category");

  assert.ok(!indexHtml.includes('/products.html?category=gamepasses'), "Footer must not contain gamepasses category");
  assert.ok(!indexHtml.includes('/products.html?category=roblox-items'), "Footer must not contain roblox-items category");
});
