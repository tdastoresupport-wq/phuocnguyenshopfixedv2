import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import worker from "../src/worker.js";

// Setup Mock D1 with all migrations
const db = new DatabaseSync(":memory:");
db.exec("PRAGMA foreign_keys = ON;");

const migrationsDir = path.resolve("migrations");
const migrationFiles = fs.readdirSync(migrationsDir).filter(f => f.endsWith(".sql")).sort();

for (const f of migrationFiles) {
  const sql = fs.readFileSync(path.join(migrationsDir, f), "utf8");
  db.exec(sql);
}

// Create admin user & session token
db.exec(`
  INSERT INTO users (id, username, email, password_hash, role, status, full_name, created_at, updated_at)
  VALUES ('usr_admin_api', 'superadmin', 'super@zevx.store', 'hash', 'admin', 'active', 'Super Admin', datetime('now'), datetime('now'));
`);

// Mock D1 interface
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

// Generate valid session token for admin
import { sha256, generateId } from "../src/lib/crypto.js";

const rawToken = generateId(32);
const tokenHash = await sha256(rawToken);
db.exec(`
  INSERT INTO user_sessions (id, user_id, token_hash, expires_at, created_at, last_used_at)
  VALUES ('ses_admin_01', 'usr_admin_api', '${tokenHash}', datetime('now', '+1 day'), datetime('now'), datetime('now'));
`);

const env = {
  DB: d1,
  ASSETS: {
    async fetch(req) {
      return new Response("Not found", { status: 404 });
    }
  },
  APP_NAME: "ZevX Store",
  APP_ENV: "test",
};

console.log("============================================================");
console.log("  ZEVX STORE — ADMIN MEDIA API (GET/POST/DELETE) AUDIT");
console.log("============================================================");

// 1. GET /api/v1/admin/media
const getReq = new Request("https://zevx.store/api/v1/admin/media?limit=100", {
  method: "GET",
  headers: {
    "Cookie": `zevx_session=${rawToken};`
  }
});
const getRes = await worker.fetch(getReq, env);
assert.equal(getRes.status, 200);
const getBody = await getRes.json();
assert.equal(getBody.success, true);
assert.equal(getBody.data.total, 74);
assert.equal(getBody.data.assets.length, 74);
assert.ok(Array.isArray(getBody.data.categories));
console.log(`✔ GET /api/v1/admin/media: 200 OK — returned ${getBody.data.total} static assets.`);

// 2. GET /api/v1/admin/media with category filter
const getCatReq = new Request("https://zevx.store/api/v1/admin/media?category=banners", {
  method: "GET",
  headers: {
    "Cookie": `zevx_session=${rawToken};`
  }
});
const getCatRes = await worker.fetch(getCatReq, env);
assert.equal(getCatRes.status, 200);
const getCatBody = await getCatRes.json();
assert.equal(getCatBody.data.assets.length, 14);
for (const item of getCatBody.data.assets) {
  assert.equal(item.category, "banners");
}
console.log(`✔ GET /api/v1/admin/media?category=banners: 200 OK — returned 14 banner assets.`);

// 3. GET /api/v1/admin/media/:id
const sampleId = getBody.data.assets[0].id;
const getDetailReq = new Request(`https://zevx.store/api/v1/admin/media/${sampleId}`, {
  method: "GET",
  headers: {
    "Cookie": `zevx_session=${rawToken};`
  }
});
const getDetailRes = await worker.fetch(getDetailReq, env);
assert.equal(getDetailRes.status, 200);
const getDetailBody = await getDetailRes.json();
assert.equal(getDetailBody.data.id, sampleId);
console.log(`✔ GET /api/v1/admin/media/${sampleId}: 200 OK — found single asset.`);

// 4. POST /api/v1/admin/media (Upload attempt)
const initialRowCount = db.prepare("SELECT COUNT(*) AS c FROM media_assets").get().c;

const postReq = new Request("https://zevx.store/api/v1/admin/media", {
  method: "POST",
  headers: {
    "Cookie": `zevx_session=${rawToken};`,
    "Content-Type": "application/json"
  },
  body: JSON.stringify({
    base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    fileName: "fake_upload.png"
  })
});
const postRes = await worker.fetch(postReq, env);
assert.equal(postRes.status, 501, "POST upload must return HTTP 501 Not Implemented");
const postBody = await postRes.json();
assert.equal(postBody.success, false);
assert.equal(postBody.error.code, "STORAGE_UPLOAD_UNAVAILABLE");
assert.ok(postBody.error.message.includes("Thư viện Ảnh tĩnh"));

// Verify NO row was inserted into D1
const afterPostRowCount = db.prepare("SELECT COUNT(*) AS c FROM media_assets").get().c;
assert.equal(afterPostRowCount, initialRowCount, "Zero metadata must be written to D1 on upload rejection");
console.log("✔ POST /api/v1/admin/media: 501 STORAGE_UPLOAD_UNAVAILABLE — 0 rows inserted into D1.");

// 5. DELETE /api/v1/admin/media/:id (Delete attempt)
const delReq = new Request(`https://zevx.store/api/v1/admin/media/${sampleId}`, {
  method: "DELETE",
  headers: {
    "Cookie": `zevx_session=${rawToken};`
  }
});
const delRes = await worker.fetch(delReq, env);
assert.equal(delRes.status, 501, "DELETE static asset must return HTTP 501");
const delBody = await delRes.json();
assert.equal(delBody.success, false);
assert.equal(delBody.error.code, "STATIC_ASSET_READ_ONLY");

const afterDelRowCount = db.prepare("SELECT COUNT(*) AS c FROM media_assets").get().c;
assert.equal(afterDelRowCount, initialRowCount, "Zero metadata modified in D1 on delete rejection");
console.log("✔ DELETE /api/v1/admin/media/:id: 501 STATIC_ASSET_READ_ONLY — 0 rows modified in D1.");

console.log("------------------------------------------------------------");
console.log("✔ ADMIN MEDIA API COMPLIANCE 100% VERIFIED");
console.log("============================================================");
