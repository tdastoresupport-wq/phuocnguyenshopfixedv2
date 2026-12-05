/**
 * PHASE 06 — PASSWORD HASHING & CRYPTOGRAPHIC HARDENING TEST SUITE
 *
 * Bao phủ đầy đủ 13 kịch bản kiểm thử bắt buộc cho Phase 06:
 *  1. Correct password (v2, Unicode/UTF-8, peppered p=1 & unpeppered p=0, end-to-end register/login).
 *  2. Incorrect password (v2, legacy v1, p=1 thiếu hoặc sai PASSWORD_PEPPER -> fail closed).
 *  3. Legacy hash (v1 pbkdf2$sha256$50000$... & 100000$...) vẫn đăng nhập được & needsRehash nhận diện chính xác.
 *  4. New versioned hash (v2 format pbkdf2-sha256$v2$i=100000,l=32,p=0|1$salt$digest) & pepper key rotation.
 *  5. Invalid format (trống, thiếu segment, phiên bản tương lai v3, thuật toán lạ, tham số rác "100000abc").
 *  6. Invalid salt (non-hex, lẻ độ dài, chữ hoa, < 16 bytes, > 64 bytes).
 *  7. Truncated / oversized digest (khác đúng 32 bytes / 64 lowercase hex).
 *  8. Extreme iteration count (0, âm, < 10,000, > 100,000, 999,999,999 bị từ chối tức thì không gây CPU DoS).
 *  9. Concurrent rehash & changePassword race safety (CAS conditional update không ghi đè mật khẩu mới).
 * 10. Rehash failure resilience (lỗi ghi D1 khi nâng cấp không làm sập luồng đăng nhập & không log secret).
 * 11. Login continuity (đăng nhập lặp lại sau nâng cấp ổn định, không ép reset hàng loạt).
 * 12. Workers-compatible runtime benchmark (thực thi trên Cloudflare workerd + Miniflare D1 thực tế).
 * 13. No plaintext storage, log redaction v1/v2 & timingSafeEqual hardening (kể cả SePay variable-length token).
 */

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import worker from "../src/worker.js";
import {
  CURRENT_PASSWORD_HASH_ALGORITHM,
  CURRENT_PASSWORD_HASH_VERSION,
  PASSWORD_HASH_LIMITS,
  bufferToHex,
  hexToBuffer,
  sha256,
  hmacSha256,
  timingSafeEqual,
  parsePasswordHash,
  hashPassword,
  verifyPassword,
  verifyPasswordDetailed,
  needsRehash,
  getPasswordPepperConfig,
} from "../src/lib/crypto.js";
import { sanitizeLogContent } from "../src/lib/logger.js";
import { UserService } from "../src/services/user.service.js";
import { UsersRepository } from "../src/db/users.repository.js";
import { SePayPaymentProvider } from "../src/payments/providers/sepay.provider.js";
import { PayOSPaymentProvider } from "../src/payments/providers/payos.provider.js";
import { MoMoPaymentProvider } from "../src/payments/providers/momo.provider.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");

const require = createRequire(import.meta.url);
const esbuild = require("esbuild");
const { Miniflare, convertV4MiniflareOptions } = require("miniflare");
const { unstable_splitSqlQuery } = require("wrangler");

function createSqliteD1({ onRunHook = null } = {}) {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  const migrationsDir = path.join(rootDir, "migrations");
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();

  for (const file of files) {
    db.exec(fs.readFileSync(path.join(migrationsDir, file), "utf8"));
  }

  return {
    raw: db,
    prepare(query) {
      function makeRunner(params = []) {
        return {
          async first(col) {
            const row = db.prepare(query).get(...params);
            if (!row) return null;
            if (col && typeof col === "string") return row[col];
            return row;
          },
          async all() {
            return { results: db.prepare(query).all(...params), meta: {} };
          },
          async run() {
            if (typeof onRunHook === "function") {
              await onRunHook(query, params);
            }
            const info = db.prepare(query).run(...params);
            return {
              success: true,
              meta: { changes: info.changes, last_row_id: Number(info.lastInsertRowid) },
            };
          },
        };
      }
      return {
        ...makeRunner([]),
        bind(...params) {
          return makeRunner(params);
        },
      };
    },
    async batch(statements) {
      const out = [];
      for (const stmt of statements) {
        out.push(await stmt.run());
      }
      return out;
    },
    async exec(sql) {
      db.exec(sql);
    },
  };
}

async function createLegacyV1Hash(password, iterations = 50000, saltByteLen = 16) {
  const enc = new TextEncoder();
  const salt = crypto.getRandomValues(new Uint8Array(saltByteLen));
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    key,
    256,
  );
  return `pbkdf2$sha256$${iterations}$${bufferToHex(salt)}$${bufferToHex(bits)}`;
}

describe("Phase 06 — Password Hashing & Cryptographic Hardening", () => {
  test("1 & 2. Correct/incorrect password verification (v2 unpeppered, peppered p=1, Unicode)", async () => {
    const pw = "ZevX!MậtKhẩu#2026🔐";
    const v2Hash = await hashPassword(pw);

    assert.ok(v2Hash.startsWith(`${CURRENT_PASSWORD_HASH_ALGORITHM}$${CURRENT_PASSWORD_HASH_VERSION}$i=100000,l=32,p=0$`));
    assert.equal(await verifyPassword(pw, v2Hash), true);
    assert.equal(await verifyPassword("WrongPass123!", v2Hash), false);
    assert.equal(await verifyPassword("", v2Hash), false);
    assert.equal(await verifyPassword(null, v2Hash), false);

    // Server-side keyed pepper (p=1)
    const pepper = "zevx-prod-pepper-secret-256bit-key";
    const pepHash = await hashPassword(pw, { pepper });
    assert.ok(pepHash.includes(",p=1$"));
    assert.equal(await verifyPassword(pw, pepHash, { pepper }), true);
    assert.equal(await verifyPassword("WrongPass123!", pepHash, { pepper }), false);

    // Fail-closed: missing or wrong pepper MUST reject p=1 hashes
    assert.equal(await verifyPassword(pw, pepHash), false);
    assert.equal(await verifyPassword(pw, pepHash, { pepper: "wrong-pepper-secret" }), false);

    const detailMissingPepper = await verifyPasswordDetailed(pw, pepHash);
    assert.equal(detailMissingPepper.valid, false);
    assert.equal(detailMissingPepper.reason, "PEPPER_REQUIRED_UNAVAILABLE");
  });

  test("3. Legacy v1 hashes (50,000 & 100,000 iterations) verify cleanly and trigger needsRehash", async () => {
    const pw = "LegacyCustomerPass#2026";
    const legacy50k = await createLegacyV1Hash(pw, 50000);
    const legacy100k = await createLegacyV1Hash(pw, 100000);

    const parsed50 = parsePasswordHash(legacy50k);
    assert.equal(parsed50.valid, true);
    assert.equal(parsed50.version, "v1");
    assert.equal(parsed50.legacy, true);
    assert.equal(parsed50.iterations, 50000);

    assert.equal(await verifyPassword(pw, legacy50k), true);
    assert.equal(await verifyPassword("BadPass!", legacy50k), false);
    assert.equal(await verifyPassword(pw, legacy100k), true);

    // Both legacy 50k and legacy v1 100k must require upgrade to versioned v2
    assert.equal(needsRehash(legacy50k), true);
    assert.equal(needsRehash(legacy100k), true);
  });

  test("4. Strict v2 hash inspection, pepper upgrade (p=0 -> p=1) and zero-downtime key rotation", async () => {
    const db = createSqliteD1();
    const pepper1 = "pepper-key-v1-alpha";
    const pepper2 = "pepper-key-v2-beta";

    // Register initially without pepper (p=0)
    const reg = await UserService.register(db, {
      username: "pep_upgrade_user",
      email: "pep_upgrade@zevx.store",
      password: "StrongPassword#1",
      full_name: "Pepper Upgrade User",
    });

    const rowBefore = await db.prepare("SELECT password_hash FROM users WHERE id = ?;").bind(reg.user.id).first();
    assert.equal(parsePasswordHash(rowBefore.password_hash).peppered, false);
    assert.equal(needsRehash(rowBefore.password_hash), false);
    assert.equal(needsRehash(rowBefore.password_hash, { pepper: pepper1 }), true);

    // Log in once passwords have PASSWORD_PEPPER enabled -> opportunistically upgrades p=0 -> p=1
    await UserService.login(db, {
      identifier: "pep_upgrade_user",
      password: "StrongPassword#1",
      pepper: pepper1,
    });
    const rowAfterP1 = await db.prepare("SELECT password_hash FROM users WHERE id = ?;").bind(reg.user.id).first();
    assert.equal(parsePasswordHash(rowAfterP1.password_hash).peppered, true);
    assert.equal(await verifyPassword("StrongPassword#1", rowAfterP1.password_hash, { pepper: pepper1 }), true);

    // Rotate secret: pepper2 is primary, pepper1 is in previousPeppers
    const cfg = getPasswordPepperConfig({
      PASSWORD_PEPPER: pepper2,
      PASSWORD_PEPPER_PREVIOUS: ` ${pepper1} , old-unused `,
    });
    assert.equal(cfg.pepper, pepper2);
    assert.deepEqual(cfg.previousPeppers, [pepper1, "old-unused"]);

    await UserService.login(db, {
      identifier: "pep_upgrade_user",
      password: "StrongPassword#1",
      ...cfg,
    });
    const rowAfterP2 = await db.prepare("SELECT password_hash FROM users WHERE id = ?;").bind(reg.user.id).first();
    // Hash now verifies directly with pepper2 alone
    assert.equal(await verifyPassword("StrongPassword#1", rowAfterP2.password_hash, { pepper: pepper2 }), true);
    assert.equal(await verifyPassword("StrongPassword#1", rowAfterP2.password_hash, { pepper: pepper1 }), false);
  });

  test("5. Invalid hash formats rejected strictly and fail-closed", async () => {
    const validSalt = "00112233445566778899aabbccddeeff";
    const validDigest = "ab".repeat(32);

    const invalidCases = [
      "",
      null,
      undefined,
      123456,
      "PlaintextPassword123!",
      `pbkdf2-sha256$v3$i=100000,l=32,p=0$${validSalt}$${validDigest}`, // unsupported future version
      `argon2id$v19$m=19456,t=2,p=1$${validSalt}$${validDigest}`, // unknown algorithm
      `pbkdf2-sha256$v2$i=100000,l=32,p=0$${validSalt}`, // missing digest segment
      `pbkdf2-sha256$v2$i=100000,l=32,p=0$${validSalt}$${validDigest}$extra`, // extra segment
      `pbkdf2-sha256$v2$i=100000abc,l=32,p=0$${validSalt}$${validDigest}`, // garbage trailing text in i
      `pbkdf2-sha256$v2$i=100000,l=16,p=0$${validSalt}$${validDigest}`, // mismatched digest param
      `pbkdf2-sha256$v2$i=100000,l=32,p=2$${validSalt}$${validDigest}`, // invalid pepper flag
      `pbkdf2-sha256$v2$i=100000,i=100000,l=32$${validSalt}$${validDigest}`, // duplicate param key
      `pbkdf2$sha256$100000abc$${validSalt}$${validDigest}`, // parseInt trap in legacy v1
      `pbkdf2-sha256$v2$i=100000,l=32,p=0$${validSalt}$${validDigest}\n`, // trailing newline
    ];

    for (const candidate of invalidCases) {
      const parsed = parsePasswordHash(candidate);
      assert.equal(parsed.valid, false, `Expected parse failure for ${String(candidate)}`);
      assert.equal(await verifyPassword("PlaintextPassword123!", candidate), false);
    }
  });

  test("6 & 7. Invalid salts & truncated/oversized digests rejected cleanly without byte coercion", async () => {
    const validSalt = "00112233445566778899aabbccddeeff";
    const validDigest = "cd".repeat(32);

    // hexToBuffer rejects non-hex garbage
    assert.throws(() => hexToBuffer("zz11"), /Invalid hex string/);
    assert.throws(() => hexToBuffer("abc"), /Invalid hex string/);

    const badSalts = [
      "zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz", // non-hex (formerly parsed as NaN -> 0x00!)
      "AABBCCDDEEFF00112233445566778899", // uppercase disallowed
      "00112233445566778899aabbccddeef", // odd length
      "00112233445566778899aabbccddee", // 15 bytes (< 16 min)
      "aa".repeat(65), // 65 bytes (> 64 max)
    ];

    for (const salt of badSalts) {
      const h = `pbkdf2-sha256$v2$i=100000,l=32,p=0$${salt}$${validDigest}`;
      assert.equal(parsePasswordHash(h).valid, false, `Bad salt should fail: ${salt}`);
      assert.equal(await verifyPassword("TestPass123!", h), false);
    }

    const badDigests = [
      validDigest.slice(0, 62), // 31 bytes (truncated)
      validDigest.slice(0, 32), // 16 bytes (truncated)
      validDigest + "aa", // 33 bytes (oversized)
      "CD".repeat(32), // uppercase hex
      "zz".repeat(32), // non-hex
    ];

    for (const digest of badDigests) {
      const h = `pbkdf2-sha256$v2$i=100000,l=32,p=0$${validSalt}$${digest}`;
      assert.equal(parsePasswordHash(h).valid, false, `Bad digest should fail: ${digest}`);
      assert.equal(await verifyPassword("TestPass123!", h), false);
    }
  });

  test("8. Extreme iteration counts fail fast before Web Crypto PBKDF2 execution", async () => {
    const validSalt = "00112233445566778899aabbccddeeff";
    const validDigest = "ef".repeat(32);

    // hashPassword enforces bounds
    await assert.rejects(() => hashPassword("TestPass123!", 9999), RangeError);
    await assert.rejects(() => hashPassword("TestPass123!", 100001), RangeError);
    await assert.rejects(() => hashPassword("TestPass123!", -1), RangeError);
    await assert.rejects(() => hashPassword("TestPass123!", NaN), RangeError);

    const extremeHashes = [
      `pbkdf2$sha256$0$${validSalt}$${validDigest}`,
      `pbkdf2$sha256$-100000$${validSalt}$${validDigest}`,
      `pbkdf2$sha256$9999$${validSalt}$${validDigest}`,
      `pbkdf2$sha256$100001$${validSalt}$${validDigest}`,
      `pbkdf2$sha256$999999999$${validSalt}$${validDigest}`,
      `pbkdf2-sha256$v2$i=999999,l=32,p=0$${validSalt}$${validDigest}`,
      `pbkdf2-sha256$v2$i=099999,l=32,p=0$${validSalt}$${validDigest}`, // leading zero rejected
    ];

    const t0 = performance.now();
    for (const h of extremeHashes) {
      assert.equal(parsePasswordHash(h).valid, false);
      assert.equal(await verifyPassword("TestPass123!", h), false);
    }
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 20, `Extreme iteration rejection must be O(1) fast (<20ms), got ${elapsedMs.toFixed(2)}ms`);
  });

  test("9, 10 & 11. Concurrent rehash, changePassword CAS race safety, DB failure resilience, and login continuity", async () => {
    const db = createSqliteD1();
    const reg = await UserService.register(db, {
      username: "concurrent_rehash",
      email: "concurrent@zevx.store",
      password: "InitialPassword#1",
      full_name: "Concurrent User",
    });

    const legacyHash = await createLegacyV1Hash("InitialPassword#1", 50000);
    await db.prepare("UPDATE users SET password_hash = ? WHERE id = ?;").bind(legacyHash, reg.user.id).run();

    // Simultaneous logins racing to rehash the same legacy user
    const [loginA, loginB] = await Promise.all([
      UserService.login(db, { identifier: "concurrent_rehash", password: "InitialPassword#1" }),
      UserService.login(db, { identifier: "concurrent_rehash", password: "InitialPassword#1" }),
    ]);
    assert.ok(loginA.token && loginB.token);

    const rowAfterConcurrent = await db.prepare("SELECT password_hash FROM users WHERE id = ?;").bind(reg.user.id).first();
    assert.equal(parsePasswordHash(rowAfterConcurrent.password_hash).version, "v2");
    assert.equal(needsRehash(rowAfterConcurrent.password_hash), false);

    // CAS guard: concurrent changePassword must NOT be overwritten by stale legacy rehash
    const newPasswordHash = await hashPassword("RotatedNewPassword#2");
    await UsersRepository.updatePassword(db, reg.user.id, newPasswordHash);
    const staleOverwriteAttempt = await UsersRepository.upgradePasswordHashIfUnchanged(
      db,
      reg.user.id,
      legacyHash,
      await hashPassword("InitialPassword#1"),
    );
    assert.equal(staleOverwriteAttempt, false, "Stale rehash CAS update must refuse overwriting changed password");
    const rowAfterCasCheck = await db.prepare("SELECT password_hash FROM users WHERE id = ?;").bind(reg.user.id).first();
    assert.equal(rowAfterCasCheck.password_hash, newPasswordHash);

    // Simulated DB write error during opportunistic rehash must NOT break login
    const failingDb = createSqliteD1({
      onRunHook: async (query) => {
        if (query.includes("SET password_hash = ?") && query.includes("AND password_hash = ?")) {
          const err = new Error("D1_READONLY_SQLITE_BUSY");
          err.code = "D1_WRITE_TRANSIENT";
          throw err;
        }
      },
    });
    const regFail = await UserService.register(failingDb, {
      username: "resilient_user",
      email: "resilient@zevx.store",
      password: "ResilientPassword#1",
      full_name: "Resilient User",
    });
    const legFail = await createLegacyV1Hash("ResilientPassword#1", 50000);
    await failingDb.prepare("UPDATE users SET password_hash = ? WHERE id = ?;").bind(legFail, regFail.user.id).run();

    const loggedMsgs = [];
    const origWarn = console.warn;
    console.warn = (...args) => loggedMsgs.push(args.join(" "));
    let loginDespiteRehashErr;
    try {
      loginDespiteRehashErr = await UserService.login(failingDb, {
        identifier: "resilient_user",
        password: "ResilientPassword#1",
      });
    } finally {
      console.warn = origWarn;
    }

    assert.ok(loginDespiteRehashErr.token, "Login must succeed when opportunistic DB write fails");
    const combinedLogs = loggedMsgs.join("\n");
    assert.doesNotMatch(combinedLogs, /ResilientPassword#1/, "Rehash failure log must never expose plaintext password");
    assert.doesNotMatch(combinedLogs, /pbkdf2/, "Rehash failure log must never expose password hash");

    // Repeated logins on normal DB continue cleanly with upgraded v2 hash without reset
    const nextLogin = await UserService.login(db, {
      identifier: "concurrent_rehash",
      password: "RotatedNewPassword#2",
    });
    assert.ok(nextLogin.token);
  });

  test("12. Workers-compatible runtime benchmark & execution on real Cloudflare workerd + D1", async () => {
    const benchWorkerSrc = `
      import { hashPassword, verifyPassword, timingSafeEqual, parsePasswordHash } from "./src/lib/crypto.js";
      import { UserService } from "./src/services/user.service.js";
      export default {
        async fetch(request, env) {
          const url = new URL(request.url);
          const op = url.searchParams.get("op");
          if (op === "caps") {
            return Response.json({
              hasNativeSubtleTimingSafeEqual: typeof crypto?.subtle?.timingSafeEqual === "function",
              tseTrue: timingSafeEqual("abcdef0123", "abcdef0123"),
              tseFalse: timingSafeEqual("abcdef0123", "abcdef0124"),
              tseDiffLen: timingSafeEqual("short", "longer_secret"),
            });
          }
          if (op === "hash") {
            const h = await hashPassword("WorkerBenchPass#2026!");
            return Response.json({ ok: true, valid: parsePasswordHash(h).valid, hash: h });
          }
          if (op === "verify") {
            const body = await request.json();
            const ok = await verifyPassword(body.password, body.hash);
            return Response.json({ ok });
          }
          if (op === "login") {
            const body = await request.json();
            try {
              const res = await UserService.login(env.DB, { identifier: body.identifier, password: body.password });
              return Response.json({ ok: true, id: res.user.id });
            } catch (err) {
              return Response.json({ ok: false, code: err?.code || "ERR" }, { status: err?.status || 500 });
            }
          }
          return new Response("not found", { status: 404 });
        }
      };
    `;

    const built = await esbuild.build({
      stdin: { contents: benchWorkerSrc, resolveDir: rootDir, loader: "js" },
      bundle: true,
      write: false,
      format: "esm",
      platform: "browser",
      target: "esnext",
    });

    const mf = new Miniflare(
      convertV4MiniflareOptions({
        modules: true,
        script: built.outputFiles[0].text,
        compatibilityDate: "2026-10-30",
        d1Databases: ["DB"],
      }),
    );

    try {
      const d1 = await mf.getD1Database("DB");
      const migFiles = fs.readdirSync(path.join(rootDir, "migrations")).filter((f) => f.endsWith(".sql")).sort();
      for (const f of migFiles) {
        const sqlText = fs.readFileSync(path.join(rootDir, "migrations", f), "utf8");
        const stmts = unstable_splitSqlQuery(sqlText).filter((s) => s && s.trim().length > 0);
        for (const s of stmts) {
          await d1.prepare(s).run();
        }
      }

      const caps = await (await mf.dispatchFetch("https://bench.local/?op=caps")).json();
      assert.equal(caps.hasNativeSubtleTimingSafeEqual, true, "workerd must use native crypto.subtle.timingSafeEqual");
      assert.equal(caps.tseTrue, true);
      assert.equal(caps.tseFalse, false);
      assert.equal(caps.tseDiffLen, false);

      const userHash = await hashPassword("WorkerLoginPass#2026!");
      await d1.prepare(
        "INSERT INTO users (id, username, email, password_hash, full_name, role, status) VALUES (?, ?, ?, ?, ?, 'customer', 'active')",
      ).bind("usr_wk_1", "worker_user", "worker_user@zevx.store", userHash, "Worker Bench").run();

      // Warmup
      await mf.dispatchFetch("https://bench.local/?op=hash");
      await mf.dispatchFetch("https://bench.local/?op=login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ identifier: "worker_user", password: "WorkerLoginPass#2026!" }),
      });

      const tHash0 = performance.now();
      const hashRes = await (await mf.dispatchFetch("https://bench.local/?op=hash")).json();
      const hashMs = performance.now() - tHash0;
      assert.equal(hashRes.ok, true);
      assert.equal(hashRes.valid, true);
      assert.ok(hashMs < 500, `workerd single v2 hash took unexpected time: ${hashMs.toFixed(1)}ms`);

      const tVer0 = performance.now();
      const verRes = await (await mf.dispatchFetch("https://bench.local/?op=verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: "WorkerBenchPass#2026!", hash: hashRes.hash }),
      })).json();
      const verifyMs = performance.now() - tVer0;
      assert.equal(verRes.ok, true);
      assert.ok(verifyMs < 500);

      // Concurrent 10 logins inside real workerd + D1 (0% error rate)
      const concStart = performance.now();
      const concResponses = await Promise.all(
        Array.from({ length: 10 }, () =>
          mf.dispatchFetch("https://bench.local/?op=login", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ identifier: "worker_user", password: "WorkerLoginPass#2026!" }),
          }),
        ),
      );
      const concWallMs = performance.now() - concStart;
      assert.equal(concResponses.filter((r) => r.status === 200).length, 10, "All 10 concurrent logins must succeed");
      assert.ok(concWallMs < 5000, `Concurrent 10 workerd logins exceeded threshold: ${concWallMs.toFixed(1)}ms`);
    } finally {
      await mf.dispose();
    }
  });

  test("13. No plaintext storage, log redaction v1/v2 & constant-work timingSafeEqual across callers", async () => {
    const db = createSqliteD1();
    const res = await worker.fetch(
      new Request("https://zevx.store/api/v1/auth/register", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Origin": "https://zevx.store",
        },
        body: JSON.stringify({
          username: "nopleaseplaintext",
          email: "nopleaseplaintext@zevx.store",
          password: "SecretPlaintextValue#999",
          full_name: "Safe Storage User",
        }),
      }),
      { DB: db, PASSWORD_PEPPER: "prod-pepper-key-2026" },
    );

    assert.equal(res.status, 201);
    const body = await res.json();
    assert.equal(body.data.user.password_hash, undefined);
    assert.doesNotMatch(JSON.stringify(body), /SecretPlaintextValue#999/);
    assert.doesNotMatch(JSON.stringify(body), /pbkdf2/);

    const dbRow = await db.prepare("SELECT password_hash FROM users WHERE id = ?;").bind(body.data.user.id).first();
    assert.ok(dbRow.password_hash.startsWith("pbkdf2-sha256$v2$i=100000,l=32,p=1$"));
    assert.equal(dbRow.password_hash.includes("SecretPlaintextValue#999"), false);

    // sanitizeLogContent must redact both legacy v1 and hardened v2 hashes
    const v2Sample = dbRow.password_hash;
    const v1Sample = await createLegacyV1Hash("TestLogRedaction#1", 50000);
    const cleaned = sanitizeLogContent(`dump v2=${v2Sample} v1=${v1Sample}`);
    assert.doesNotMatch(cleaned, /pbkdf2/);
    assert.match(cleaned, /\[REDACTED_PASSWORD_HASH\]/);

    // timingSafeEqual matrix: byte comparisons, mismatched lengths, non-string types
    assert.equal(timingSafeEqual("abcdef0123456789", "abcdef0123456789"), true);
    assert.equal(timingSafeEqual("abcdef0123456789", "0bcdef0123456789"), false);
    assert.equal(timingSafeEqual("abcdef0123456789", "abcdef0123456780"), false);
    assert.equal(timingSafeEqual("short", "much_longer_secret"), false);
    assert.equal(timingSafeEqual("", "non_empty"), false);
    assert.equal(timingSafeEqual(null, "abc"), false);
    assert.equal(timingSafeEqual(new TextEncoder().encode("xyz"), new TextEncoder().encode("xyz")), true);

    // Payment provider signature/token timingSafeEqual callers
    const sepay = new SePayPaymentProvider();
    const okSepay = await sepay.verifyWebhook({
      headers: new Headers({ Authorization: "Apikey my_very_secret_sepay_token_2026" }),
      env: { SEPAY_API_TOKEN: "my_very_secret_sepay_token_2026" },
    });
    assert.equal(okSepay.isValid, true);
    const badLenSepay = await sepay.verifyWebhook({
      headers: new Headers({ Authorization: "Apikey m" }),
      env: { SEPAY_API_TOKEN: "my_very_secret_sepay_token_2026" },
    });
    assert.equal(badLenSepay.isValid, false);

    const payos = new PayOSPaymentProvider();
    const badPayos = await payos.verifyWebhook({
      parsedBody: { data: { amount: 10000 }, signature: "invalid_short_sig" },
      env: { PAYOS_CHECKSUM_KEY: "payos_test_checksum_key" },
    });
    assert.equal(badPayos.isValid, false);

    const momo = new MoMoPaymentProvider();
    const momoPayload = {
      accessKey: "a",
      amount: 1000,
      extraData: "",
      message: "ok",
      orderId: "ZX1",
      orderInfo: "o",
      orderType: "momo",
      partnerCode: "p",
      payType: "qr",
      requestId: "r",
      responseTime: 1,
      resultCode: 0,
      transId: "t",
    };
    const momoSig = await hmacSha256(
      "momo_secret",
      `accessKey=${momoPayload.accessKey}&amount=${momoPayload.amount}&extraData=${momoPayload.extraData}&message=${momoPayload.message}&orderId=${momoPayload.orderId}&orderInfo=${momoPayload.orderInfo}&orderType=${momoPayload.orderType}&partnerCode=${momoPayload.partnerCode}&payType=${momoPayload.payType}&requestId=${momoPayload.requestId}&responseTime=${momoPayload.responseTime}&resultCode=${momoPayload.resultCode}&transId=${momoPayload.transId}`,
    );
    const okMomo = await momo.verifyWebhook({
      parsedBody: { ...momoPayload, signature: momoSig },
      env: { MOMO_ACCESS_KEY: "a", MOMO_SECRET_KEY: "momo_secret" },
    });
    assert.equal(okMomo.isValid, true);
    const badMomo = await momo.verifyWebhook({
      parsedBody: {
        ...momoPayload,
        signature: momoSig.replace(/.$/, momoSig.endsWith("0") ? "1" : "0"),
      },
      env: { MOMO_ACCESS_KEY: "a", MOMO_SECRET_KEY: "momo_secret" },
    });
    assert.equal(badMomo.isValid, false);
  });
});
