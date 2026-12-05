import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { AdminProductsService } from "../src/services/admin/products.service.js";
import { AdminBannersService } from "../src/services/admin/banners.service.js";
import { AdminCategoriesService } from "../src/services/admin/categories.service.js";
import { AdminMediaService } from "../src/services/admin/media.service.js";
import { validateAssetPath } from "../public/admin/assets/js/components/asset-picker.js";
import { ValidationError } from "../src/lib/errors.js";

// Setup Mock D1 with all migrations
const db = new DatabaseSync(":memory:");
db.exec("PRAGMA foreign_keys = ON;");

const migrationsDir = path.resolve("migrations");
const migrationFiles = fs.readdirSync(migrationsDir).filter(f => f.endsWith(".sql")).sort();

for (const f of migrationFiles) {
  const sql = fs.readFileSync(path.join(migrationsDir, f), "utf8");
  db.exec(sql);
}

// Insert admin user to satisfy audit foreign key
db.exec(`
  INSERT INTO users (id, username, email, password_hash, role, status, full_name, created_at, updated_at)
  VALUES ('usr_admin_01', 'admin_audit', 'admin_audit@zevx.store', 'hash123', 'admin', 'active', 'Admin Auditor', datetime('now'), datetime('now'));
`);

// Helper mock D1 interface
const d1 = {
  rawDb: db,
  prepare(sql) {
    let boundParams = [];
    return {
      bind(...params) {
        boundParams = params;
        return this;
      },
      first() {
        const stmt = db.prepare(sql);
        return stmt.get(...boundParams);
      },
      all() {
        const stmt = db.prepare(sql);
        const results = stmt.all(...boundParams);
        return { results };
      },
      run() {
        const stmt = db.prepare(sql);
        const info = stmt.run(...boundParams);
        return { success: true, meta: { changes: info.changes } };
      }
    };
  }
};

console.log("============================================================");
console.log("  ZEVX STORE — ASSET PICKER & PRODUCT/BANNER FLOW AUDIT");
console.log("============================================================");

// 1. Test frontend validateAssetPath logic
assert.equal(validateAssetPath("/assets/images/products/prod-dark-blade.webp"), true);
assert.equal(validateAssetPath("/assets/images/banners/hero-bg.png"), true);
assert.equal(validateAssetPath(""), true); // empty selection allowed
assert.equal(validateAssetPath(null), true);
assert.equal(validateAssetPath("/assets/images/../private.env"), false);
assert.equal(validateAssetPath("javascript:alert(1)"), false);
assert.equal(validateAssetPath("data:image/png;base64,xxxx"), false);
assert.equal(validateAssetPath("https://external.cdn/image.png"), false);
assert.equal(validateAssetPath("/media/banners/old.png"), false); // Only /assets/images/ accepted
console.log("✔ Frontend validateAssetPath matches security policy.");

// 2. Test Admin Category Create & Update with Static Asset
const cat = await AdminCategoriesService.createCategory(d1, {
  name: "Roblox Items Tested",
  slug: "roblox-items-tested",
  imageUrl: "/assets/images/categories/cat-roblox-items.webp",
  adminUserId: "usr_admin_01"
});
assert.equal(cat.image_url, "/assets/images/categories/cat-roblox-items.webp");
console.log("✔ Category created with valid static asset.");

// 3. Test Admin Product Create & Update with Asset Picker selection
const prod = await AdminProductsService.createProduct(d1, {
  category_id: cat.id,
  name: "Dark Blade Sword",
  slug: "dark-blade-sword",
  sku: "SKU-DARK-BLADE-01",
  price: 250000,
  thumbnailUrl: "/assets/images/products/prod-dark-blade.webp",
  images: [
    { image_url: "/assets/images/products/prod-dark-blade.png" }
  ],
  adminUserId: "usr_admin_01"
});
assert.equal(prod.thumbnail_url, "/assets/images/products/prod-dark-blade.webp");
console.log("✔ Product created with static asset thumbnail and gallery image.");

// Test clearing asset selection (empty thumbnailUrl)
const updatedProd = await AdminProductsService.updateProduct(d1, prod.id, {
  thumbnailUrl: null,
  adminUserId: "usr_admin_01"
});
assert.equal(updatedProd.thumbnail_url, null);
console.log("✔ Product thumbnail successfully cleared/removed.");

// Test selecting a new static asset
const updatedProd2 = await AdminProductsService.updateProduct(d1, prod.id, {
  thumbnailUrl: "/assets/images/products/prod-dragon-fruit.webp",
  adminUserId: "usr_admin_01"
});
assert.equal(updatedProd2.thumbnail_url, "/assets/images/products/prod-dragon-fruit.webp");
console.log("✔ Product thumbnail successfully updated to new static asset.");

// Test rejecting malicious thumbnail path
await assert.rejects(
  async () => {
    await AdminProductsService.updateProduct(d1, prod.id, {
      thumbnailUrl: "javascript:evil()",
      adminUserId: "usr_admin_01"
    });
  },
  (err) => err instanceof ValidationError
);
console.log("✔ Product update rejects malicious protocol in thumbnail.");

// 4. Test Admin Banner Create & Update with Asset Picker selection
const banner = await AdminBannersService.createBanner(d1, {
  title: "Seasonal Promo Banner",
  imageUrl: "/assets/images/banners/banner-season-promo.webp",
  mobileImageUrl: "/assets/images/banners/hero-mobile-bg.webp",
  adminUserId: "usr_admin_01"
});
assert.equal(banner.image_url, "/assets/images/banners/banner-season-promo.webp");
assert.equal(banner.mobile_image_url, "/assets/images/banners/hero-mobile-bg.webp");
console.log("✔ Banner created with desktop and mobile static assets.");

// Test updating banner image
const updatedBanner = await AdminBannersService.updateBanner(d1, banner.id, {
  imageUrl: "/assets/images/banners/hero-bg.webp",
  mobileImageUrl: null, // cleared mobile image
  adminUserId: "usr_admin_01"
});
assert.equal(updatedBanner.image_url, "/assets/images/banners/hero-bg.webp");
assert.equal(updatedBanner.mobile_image_url, null);
console.log("✔ Banner image updated and mobile image cleared safely.");

// Test rejecting path traversal in banner
await assert.rejects(
  async () => {
    await AdminBannersService.createBanner(d1, {
      title: "Hacked Banner",
      imageUrl: "/assets/images/../../secrets.txt",
      adminUserId: "usr_admin_01"
    });
  },
  (err) => err instanceof ValidationError
);
console.log("✔ Banner creation rejects path traversal.");

console.log("------------------------------------------------------------");
console.log("✔ ALL ADMIN ASSET PICKER WORKFLOWS VERIFIED 100% SUCCESS");
console.log("============================================================");
