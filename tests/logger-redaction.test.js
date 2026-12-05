/**
 * Test Suite: Safe Logger & Data Redaction Invariants (Requirement 3.5 & 8.5)
 *
 * Verifies that:
 * 1. Passwords, session cookies, Bearer tokens, API keys, and synthetic crash markers
 *    are reliably redacted by sanitizeLogContent and safeError/safeWarn/safeLog.
 * 2. When internal database operations fail with sensitive strings (like
 *    SECRET_PASSWORD_OR_INTERNAL_CRASH_INFO), server-side logs redact them completely.
 */

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { sanitizeLogContent, safeError, safeWarn, safeLog } from "../src/lib/logger.js";
import { checkDatabaseHealth } from "../src/lib/database-health.js";

describe("Safe Logger & Secret Redaction Verification", () => {
  test("sanitizeLogContent redacts synthetic test markers", () => {
    const raw = "Crash in query: SECRET_PASSWORD_OR_INTERNAL_CRASH_INFO at offset 12";
    const cleaned = sanitizeLogContent(raw);
    assert.doesNotMatch(cleaned, /SECRET_PASSWORD/);
    assert.doesNotMatch(cleaned, /INTERNAL_CRASH_INFO/);
    assert.match(cleaned, /\[REDACTED_INTERNAL_DETAIL\]/);
  });

  test("sanitizeLogContent redacts passwords in key-value and JSON formats", () => {
    const raw1 = '{"user": "admin", "password": "SuperSecretPassword123!"}';
    const cleaned1 = sanitizeLogContent(raw1);
    assert.doesNotMatch(cleaned1, /SuperSecretPassword123!/);
    assert.match(cleaned1, /"password":\s*"\[REDACTED\]"/);

    const raw2 = "Failed login for identifier=user pass=mySecretPass999";
    const cleaned2 = sanitizeLogContent(raw2);
    assert.doesNotMatch(cleaned2, /mySecretPass999/);
  });

  test("sanitizeLogContent redacts bearer tokens and cookies", () => {
    const rawBearer = "Request authorization failed: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.secret";
    const cleanedBearer = sanitizeLogContent(rawBearer);
    assert.doesNotMatch(cleanedBearer, /eyJhbGciOiJIUzI1Ni/);
    assert.match(cleanedBearer, /Bearer \[REDACTED\]/);

    const rawCookie = "Incoming cookies: zevx_session=abcdef1234567890; theme=dark";
    const cleanedCookie = sanitizeLogContent(rawCookie);
    assert.doesNotMatch(cleanedCookie, /abcdef1234567890/);
    assert.match(cleanedCookie, /zevx_session=\[REDACTED\]/);
  });

  test("sanitizeLogContent redacts API keys and webhook secrets", () => {
    const rawSecret = 'Webhook validation failed with webhook_secret="momo_live_secret_key_abc"';
    const cleanedSecret = sanitizeLogContent(rawSecret);
    assert.doesNotMatch(cleanedSecret, /momo_live_secret_key_abc/);
    assert.match(cleanedSecret, /\[REDACTED\]/);
  });

  test("safeError intercepts console output and redacts sensitive error messages", () => {
    const captured = [];
    const originalConsoleError = console.error;
    console.error = (...args) => {
      captured.push(args.join(" "));
    };

    try {
      const sensitiveErr = new Error("Connection failed with password=TopSecretDbPassword!");
      safeError("TestModule", sensitiveErr);

      assert.equal(captured.length, 1);
      assert.doesNotMatch(captured[0], /TopSecretDbPassword!/);
      assert.match(captured[0], /password=\[REDACTED\]/);
    } finally {
      console.error = originalConsoleError;
    }
  });

  test("checkDatabaseHealth does NOT leak sensitive error message in console.error", async () => {
    const captured = [];
    const originalConsoleError = console.error;
    console.error = (...args) => {
      captured.push(args.join(" "));
    };

    try {
      const mockFailingEnv = {
        DB: {
          prepare: () => {
            throw new Error("SECRET_PASSWORD_OR_INTERNAL_CRASH_INFO");
          },
        },
      };

      const health = await checkDatabaseHealth(mockFailingEnv);
      assert.equal(health.ok, false);
      assert.equal(health.state, "disconnected");
      assert.equal(health.reason, "QUERY_FAILED");

      // Verify captured log has no sensitive marker
      assert.equal(captured.length, 1);
      assert.doesNotMatch(captured[0], /SECRET_PASSWORD/);
      assert.doesNotMatch(captured[0], /INTERNAL_CRASH_INFO/);
      assert.match(captured[0], /\[REDACTED_INTERNAL_DETAIL\]/);
    } finally {
      console.error = originalConsoleError;
    }
  });
});
