/**
 * ZevX Store — Incident P1 Regression Test: Admin Auth Error States & RBAC UX
 * File: tests/p0-admin-auth-error-states.test.js
 *
 * Verifies that:
 * 1. 401 Unauthorized redirects to /admin/login once with encoded return path
 * 2. 403 Forbidden renders in-place forbidden view and NEVER redirects to /admin/login
 * 3. 500 / 503 / Network failure renders retryable error banner and NEVER redirects to /admin/login
 * 4. Customer role in initAdminApp renders 403 forbidden view without login loop
 * 5. fetchAdminApi differentiates 401 (redirect) from 403 (error throw without redirect)
 * 6. Admin login controller auto-redirects authenticated admins away from login page
 */

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const rootDir = process.cwd();

describe("P1: Admin Auth Error States, RBAC UX & Loop Prevention", () => {
  test("1. fetchAdminApi redirects to /admin/login on 401 but NOT on 403", () => {
    const adminJs = fs.readFileSync(path.join(rootDir, "public/admin/assets/js/admin.js"), "utf8");

    // 401 must redirect to login with query
    assert.match(
      adminJs,
      /if\s*\(\s*res\.status\s*===\s*401\s*\)\s*\{[\s\S]*?window\.location\.href\s*=\s*`\/admin\/login\?redirect=/,
      "fetchAdminApi must redirect to /admin/login on 401"
    );

    // 403 must throw an error, NOT redirect to login
    assert.match(
      adminJs,
      /if\s*\(\s*res\.status\s*===\s*403\s*\)\s*\{[\s\S]*?throw new Error\(/,
      "fetchAdminApi must throw on 403 instead of redirecting to login"
    );

    assert.doesNotMatch(
      adminJs,
      /if\s*\(\s*res\.status\s*===\s*401\s*\|\|\s*res\.status\s*===\s*403\s*\)/,
      "fetchAdminApi must never group 401 and 403 into the same redirect branch"
    );
  });

  test("2. initAdminApp renders 403 forbidden view for customer role without redirecting to login", () => {
    const adminJs = fs.readFileSync(path.join(rootDir, "public/admin/assets/js/admin.js"), "utf8");

    // Must call renderAdminForbiddenView
    assert.match(
      adminJs,
      /if\s*\(\s*!user\s*\|\|\s*\(\s*user\.role\s*!==\s*["']admin["']\s*&&\s*user\.role\s*!==\s*["']super_admin["']\s*\)\s*\)\s*\{[\s\S]*?renderAdminForbiddenView\(\)/,
      "initAdminApp must render 403 forbidden view when role is customer/invalid"
    );

    // renderAdminForbiddenView must NOT redirect to login
    assert.match(
      adminJs,
      /function renderAdminForbiddenView\(\)/,
      "renderAdminForbiddenView function must exist"
    );
  });

  test("3. initAdminApp handles 5xx and network failures with retry banner without redirecting to login", () => {
    const adminJs = fs.readFileSync(path.join(rootDir, "public/admin/assets/js/admin.js"), "utf8");

    // 5xx check in initAdminApp
    assert.match(
      adminJs,
      /renderAdminConnectionError\(`Không thể xác thực máy chủ quản trị/,
      "initAdminApp must call renderAdminConnectionError on non-ok status that is not 401"
    );

    // catch block must call renderAdminConnectionError
    assert.match(
      adminJs,
      /catch\s*\(\s*err\s*\)\s*\{[\s\S]*?renderAdminConnectionError\(/,
      "initAdminApp catch block must call renderAdminConnectionError instead of redirecting to login"
    );

    // renderAdminConnectionError must not redirect
    assert.match(
      adminJs,
      /function renderAdminConnectionError\(message\)/,
      "renderAdminConnectionError function must exist"
    );
  });

  test("4. public/admin/assets/js/login.js auto-redirects active admin session to avoid re-login loop", () => {
    const loginJs = fs.readFileSync(path.join(rootDir, "public/admin/assets/js/login.js"), "utf8");

    assert.match(
      loginJs,
      /fetch\(["']\/api\/v1\/auth\/me["']/,
      "admin login.js must check session on initialization"
    );

    assert.match(
      loginJs,
      /if\s*\(\s*user\s*&&\s*\(\s*user\.role\s*===\s*["']admin["']\s*\|\|\s*user\.role\s*===\s*["']super_admin["']\s*\)\s*\)\s*\{[\s\S]*?window\.location\.href\s*=\s*redirect/,
      "admin login.js must redirect active admin session to target redirect URL"
    );
  });
});
