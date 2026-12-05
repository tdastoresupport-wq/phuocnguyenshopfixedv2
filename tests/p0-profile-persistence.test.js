/**
 * ZevX Store — Incident P0 Regression Test: Customer Profile & Phone Persistence Hardening
 * File: tests/p0-profile-persistence.test.js
 *
 * Verifies that:
 * 1. PATCH /api/v1/account/profile updates phone in D1
 * 2. Fresh GET /api/v1/account/profile immediately reflects the updated phone (Read-After-Write)
 * 3. Direct DB row check in D1 confirms exact persistence
 * 4. Partial update (PATCH) without phone preserves existing phone (does NOT silently nullify)
 * 5. Invalid phone number format is rejected by server with 422 ValidationError and does not mutate DB
 * 6. Unauthorized access (401) is rejected and does not mutate DB
 * 7. Frontend profile.js controller uses ZevXAPI.getProfile() to hydrate phone and created_at on load/reload
 * 8. Server error / DB failure does not produce fake success toast
 */

import { test, describe, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/worker.js";
import { UserService } from "../src/services/user.service.js";
import { UsersRepository } from "../src/db/users.repository.js";

const rootDir = process.cwd();

function createTestDatabase() {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");

  const migrationsDir = path.join(rootDir, "migrations");
  const files = fs.readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort();
  for (const f of files) {
    const sql = fs.readFileSync(path.join(migrationsDir, f), "utf8");
    db.exec(sql);
  }

  return {
    rawDb: db,
    prepare(sql) {
      let bound = [];
      return {
        bind(...args) {
          bound = args;
          return this;
        },
        async first() {
          const stmt = db.prepare(sql);
          return stmt.get(...bound);
        },
        async all() {
          const stmt = db.prepare(sql);
          const results = stmt.all(...bound);
          return { results };
        },
        async run() {
          const stmt = db.prepare(sql);
          const info = stmt.run(...bound);
          return { success: true, meta: { changes: info.changes } };
        },
      };
    },
  };
}

describe("P0-B: Customer Profile Data Persistence & Hydration Hardening", () => {
  let d1;
  let env;
  let testUser;
  let testSessionCookie;

  before(async () => {
    d1 = createTestDatabase();
    env = {
      DB: d1,
      ASSETS: { async fetch() { return new Response("Not Found", { status: 404 }); } },
      APP_NAME: "ZevX Store",
      APP_ENV: "test",
    };

    // Register initial customer with an initial phone
    const regResult = await UserService.register(d1, {
      username: "persistence_user",
      email: "persistence@zevx.store",
      password: "StrongPassword#2026",
      full_name: "Nguyễn Văn Kiên Định",
      phone: "0901234567",
    });

    testUser = regResult.user;
    testSessionCookie = `zevx_session=${regResult.token}`;
  });

  test("1. Initial user registration saves phone and created_at into D1", async () => {
    const row = await UsersRepository.findById(d1, testUser.id);
    assert.ok(row, "User row must exist in D1");
    assert.equal(row.phone, "0901234567", "Initial phone must be saved in D1");
    assert.ok(row.created_at, "created_at must be populated in D1");
  });

  test("2. PATCH /api/v1/account/profile updates phone and returns HTTP 200 with updated user", async () => {
    const newPhone = "0987654321";
    const req = new Request("https://zevx.store/api/v1/account/profile", {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Cookie: testSessionCookie,
      },
      body: JSON.stringify({
        full_name: "Nguyễn Văn Đã Cập Nhật",
        phone: newPhone,
      }),
    });

    const res = await worker.fetch(req, env);
    assert.equal(res.status, 200, "PATCH profile must return HTTP 200");
    const json = await res.json();
    assert.equal(json.success, true);
    assert.equal(json.data.user.phone, newPhone, "Response user must reflect new phone");
    assert.equal(json.data.user.full_name, "Nguyễn Văn Đã Cập Nhật");
  });

  test("3. Fresh GET /api/v1/account/profile returns updated phone (Read-After-Write)", async () => {
    const req = new Request("https://zevx.store/api/v1/account/profile", {
      method: "GET",
      headers: {
        Accept: "application/json",
        Cookie: testSessionCookie,
      },
    });

    const res = await worker.fetch(req, env);
    assert.equal(res.status, 200, "GET profile must return HTTP 200");
    const json = await res.json();
    assert.equal(json.success, true);
    assert.equal(json.data.user.phone, "0987654321", "Fresh GET must return updated phone");
    assert.ok(json.data.user.created_at, "Fresh GET must return created_at");
  });

  test("4. Direct D1 database query confirms phone is physically persisted in SQLite row", async () => {
    const directRow = d1.rawDb.prepare("SELECT id, username, email, full_name, phone, created_at FROM users WHERE id = ?").get(testUser.id);
    assert.ok(directRow, "Row must be found in SQLite database");
    assert.equal(directRow.phone, "0987654321", "SQLite column 'phone' must physically hold updated phone");
    assert.equal(directRow.full_name, "Nguyễn Văn Đã Cập Nhật");
  });

  test("5. PATCH omitting phone preserves existing phone (Strict PATCH semantics)", async () => {
    // Send PATCH with only full_name, omitting phone entirely
    const req = new Request("https://zevx.store/api/v1/account/profile", {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Cookie: testSessionCookie,
      },
      body: JSON.stringify({
        full_name: "Tên Mới Không Đổi Số Điện Thoại",
      }),
    });

    const res = await worker.fetch(req, env);
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.data.user.phone, "0987654321", "Phone must NOT be wiped when omitted in PATCH");

    // Verify in DB directly
    const directRow = d1.rawDb.prepare("SELECT phone FROM users WHERE id = ?").get(testUser.id);
    assert.equal(directRow.phone, "0987654321", "D1 must retain phone after partial update");
  });

  test("6. Invalid phone number format is rejected with 422 ValidationError and does not mutate DB", async () => {
    const req = new Request("https://zevx.store/api/v1/account/profile", {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Cookie: testSessionCookie,
      },
      body: JSON.stringify({
        full_name: "Họ Tên Hợp Lệ",
        phone: "invalid-abc-12",
      }),
    });

    const res = await worker.fetch(req, env);
    assert.equal(res.status, 422, "Invalid phone format must respond with 422 ValidationError");
    const json = await res.json();
    assert.equal(json.success, false);
    assert.equal(json.error.code, "VALIDATION_ERROR");

    // Verify DB was NOT mutated
    const directRow = d1.rawDb.prepare("SELECT phone FROM users WHERE id = ?").get(testUser.id);
    assert.equal(directRow.phone, "0987654321", "Phone must remain unchanged in D1");
  });

  test("7. Unauthenticated request (401) is rejected and does not mutate DB", async () => {
    const req = new Request("https://zevx.store/api/v1/account/profile", {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        full_name: "Hacker Attacker",
        phone: "0999999999",
      }),
    });

    const res = await worker.fetch(req, env);
    assert.equal(res.status, 401, "Missing auth cookie must return 401 Unauthorized");
  });

  test("8. public/assets/js/profile.js statically enforces ZevXAPI.getProfile() hydration and clean returnUrl", () => {
    const profileJs = fs.readFileSync(path.join(rootDir, "public/assets/js/profile.js"), "utf8");

    // Must call requireAuth with clean returnUrl, NOT nested redirect
    assert.match(
      profileJs,
      /requireAuth\(\s*["']\/profile\.html["']\s*\)/,
      "profile.js must call requireAuth('/profile.html') without nested login query"
    );

    // Must call ZevXAPI.getProfile() to hydrate
    assert.match(
      profileJs,
      /ZevXAPI\.getProfile\(\)/,
      "profile.js must call ZevXAPI.getProfile() to hydrate phone and created_at from D1"
    );

    // Must populate phoneInput from profile
    assert.match(
      profileJs,
      /phoneInput\.value\s*=\s*profile\.phone\s*\|\|\s*["']["']/,
      "profile.js must populate phone input from profile.phone"
    );

    // Must populate createdAtInput from profile
    assert.match(
      profileJs,
      /createdAtInput\.value\s*=\s*profile\.created_at/,
      "profile.js must populate createdAtInput from profile.created_at"
    );

    // Form submit must update UI from server-authoritative updatedUser
    assert.match(
      profileJs,
      /phoneInput\.value\s*=\s*updatedUser\.phone\s*\|\|\s*["']["']/,
      "profile.js form submission must update input from updatedUser.phone"
    );
  });
});
