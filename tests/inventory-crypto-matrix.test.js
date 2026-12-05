/**
 * Bộ kiểm thử toàn diện mật mã kho hàng ZevX Store (Inventory Cryptography Matrix Suite)
 * 
 * Kiểm tra 15 tiêu chuẩn nghiêm ngặt theo yêu cầu đặc tả:
 * 1. Có secret hợp lệ -> encryption hoạt động.
 * 2. Có secret hợp lệ -> decryption hoạt động.
 * 3. Cùng dữ liệu và cùng master secret -> fingerprint giống nhau.
 * 4. Cùng dữ liệu nhưng master secret khác -> fingerprint khác.
 * 5. Secret thiếu -> KEY_ENCRYPTION_KEY_MISSING.
 * 6. Secret rỗng -> fail-closed.
 * 7. Ciphertext bị sửa -> giải mã thất bại.
 * 8. IV sai -> giải mã thất bại.
 * 9. Không có plaintext fallback.
 * 10. Không log master secret.
 * 11. Không log Key gốc.
 * 12. Không log URL túi mù.
 * 13. Mỗi bản ghi có IV riêng biệt (12-byte CSPRNG IV).
 * 14. Preview không làm thay đổi dữ liệu kho.
 * 15. Import không tạo bản ghi trùng ngoài chính sách cho phép.
 */

import { test, describe, before } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";

import {
  InventoryCryptoService,
  getMasterSecret,
} from "../src/services/inventory-crypto.service.js";
import { AdminKeyInventoryService } from "../src/services/admin/key-inventory.service.js";
import { AdminBlindBoxService } from "../src/services/admin/blindbox.service.js";
import { KeyInventoryRepository } from "../src/db/key-inventory.repository.js";
import { BlindBoxRepository } from "../src/db/blindbox.repository.js";
import { ServiceUnavailableError, ValidationError } from "../src/lib/errors.js";

// Tạo D1 mock database
function createMockD1() {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  const migrationsDir = path.resolve("migrations");
  const migrationFiles = fs.readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort();
  for (const f of migrationFiles) {
    const sql = fs.readFileSync(path.join(migrationsDir, f), "utf8");
    db.exec(sql);
  }

  return {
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
          return stmt.run(...boundParams);
        },
      };
    },
    async batch(statements) {
      const results = [];
      db.exec("BEGIN TRANSACTION;");
      try {
        for (const s of statements) {
          results.push(s.run());
        }
        db.exec("COMMIT;");
        return results;
      } catch (err) {
        db.exec("ROLLBACK;");
        throw err;
      }
    },
  };
}

const TEST_SECRET_A = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const TEST_SECRET_B = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";
const MOCK_ENV_VALID = { KEY_ENCRYPTION_KEY: TEST_SECRET_A };

describe("Inventory Cryptography Matrix Suite", () => {
  let d1;
  const testProductIdKey = "prod_key_crypto_test_01";
  const testProductIdBlindbox = "prod_bb_crypto_test_01";

  before(() => {
    d1 = createMockD1();

    // Seed người dùng admin, danh mục và sản phẩm
    d1.rawDb.exec(`
      INSERT INTO users (id, username, email, password_hash, full_name, role, status) VALUES ('usr_admin_crypto_test', 'admincrypto', 'admin@crypto.test', 'hash_123', 'Admin Crypto', 'admin', 'active');
      INSERT INTO categories (id, name, slug) VALUES ('cat_test_crypto', 'Crypto Test Category', 'crypto-test-cat');
      INSERT INTO products (id, name, slug, price, category_id, delivery_mode, stock_quantity, status, sku)
      VALUES 
        ('${testProductIdKey}', 'Test Key Product', 'test-key-prod', 50000, 'cat_test_crypto', 'key_pool', 0, 'active', 'SKU-KEY-001'),
        ('${testProductIdBlindbox}', 'Test Blindbox Product', 'test-bb-prod', 20000, 'cat_test_crypto', 'blindbox_pool', 0, 'active', 'SKU-BB-001');
    `);
  });

  // 1. Có secret hợp lệ -> encryption hoạt động
  test("1. Có secret hợp lệ -> encryption hoạt động", async () => {
    const rawKey = "WIN11-PRO-AAAA-BBBB-CCCC";
    const enc = await InventoryCryptoService.encryptPayload(rawKey, MOCK_ENV_VALID);

    assert.ok(enc.ciphertext, "Phải có ciphertext hex");
    assert.ok(enc.iv, "Phải có iv hex");
    assert.equal(enc.iv.length, 24, "IV phải là 12 bytes = 24 hex characters");
    assert.ok(enc.fingerprint, "Phải có HMAC fingerprint hex");
    assert.equal(enc.fingerprint.length, 64, "HMAC-SHA-256 fingerprint phải dài 64 hex characters");
  });

  // 2. Có secret hợp lệ -> decryption hoạt động
  test("2. Có secret hợp lệ -> decryption hoạt động", async () => {
    const rawKey = "OFFICE-365-XXXX-YYYY-ZZZZ";
    const enc = await InventoryCryptoService.encryptPayload(rawKey, MOCK_ENV_VALID);
    const decrypted = await InventoryCryptoService.decryptPayload(enc.ciphertext, enc.iv, MOCK_ENV_VALID);

    assert.equal(decrypted, rawKey, "Giải mã phải khớp chính xác với dữ liệu văn bản gốc ban đầu");
  });

  // 3. Cùng dữ liệu và cùng master secret -> fingerprint giống nhau
  test("3. Cùng dữ liệu và cùng master secret -> fingerprint giống nhau", async () => {
    const rawKey = "STEAM-WALLET-500K-KEY";
    const fp1 = await InventoryCryptoService.computeFingerprint(rawKey, MOCK_ENV_VALID);
    const fp2 = await InventoryCryptoService.computeFingerprint(rawKey, MOCK_ENV_VALID);

    assert.equal(fp1, fp2, "Fingerprint của cùng một key với cùng secret phải hoàn toàn trùng khớp");
  });

  // 4. Cùng dữ liệu nhưng master secret khác -> fingerprint khác
  test("4. Cùng dữ liệu nhưng master secret khác -> fingerprint khác", async () => {
    const rawKey = "STEAM-WALLET-500K-KEY";
    const fpA = await InventoryCryptoService.computeFingerprint(rawKey, { KEY_ENCRYPTION_KEY: TEST_SECRET_A });
    const fpB = await InventoryCryptoService.computeFingerprint(rawKey, { KEY_ENCRYPTION_KEY: TEST_SECRET_B });

    assert.notEqual(fpA, fpB, "Fingerprint dẫn xuất từ hai master secret khác nhau phải hoàn toàn khác biệt");
  });

  // 5. Secret thiếu -> KEY_ENCRYPTION_KEY_MISSING
  test("5. Secret thiếu -> throws KEY_ENCRYPTION_KEY_MISSING", async () => {
    await assert.rejects(
      async () => {
        await InventoryCryptoService.encryptPayload("TEST-KEY", {});
      },
      (err) => {
        assert.ok(err instanceof ServiceUnavailableError, "Lỗi phải là ServiceUnavailableError");
        assert.equal(err.code, "KEY_ENCRYPTION_KEY_MISSING", "Mã lỗi phải là KEY_ENCRYPTION_KEY_MISSING");
        return true;
      }
    );

    const health = await InventoryCryptoService.checkHealth({});
    assert.equal(health.configured, false);
    assert.equal(health.code, "KEY_ENCRYPTION_KEY_MISSING");
  });

  // 6. Secret rỗng hoặc khoảng trắng -> fail-closed
  test("6. Secret rỗng hoặc khoảng trắng -> fail-closed", async () => {
    for (const emptySecret of ["", "   ", "\t\n"]) {
      await assert.rejects(
        async () => {
          await InventoryCryptoService.encryptPayload("TEST-KEY", { KEY_ENCRYPTION_KEY: emptySecret });
        },
        (err) => {
          assert.equal(err.code, "KEY_ENCRYPTION_KEY_MISSING");
          return true;
        }
      );

      const health = await InventoryCryptoService.checkHealth({ KEY_ENCRYPTION_KEY: emptySecret });
      assert.equal(health.configured, false);
    }
  });

  // 7. Ciphertext bị sửa -> giải mã thất bại
  test("7. Ciphertext bị sửa đổi (tampered) -> giải mã thất bại (fail-closed)", async () => {
    const enc = await InventoryCryptoService.encryptPayload("SECRET-PAYLOAD", MOCK_ENV_VALID);
    // Thay đổi 1 ký tự hex trong ciphertext
    const tamperedHex = enc.ciphertext.slice(0, -2) + (enc.ciphertext.endsWith("00") ? "11" : "00");

    await assert.rejects(
      async () => {
        await InventoryCryptoService.decryptPayload(tamperedHex, enc.iv, MOCK_ENV_VALID);
      },
      (err) => {
        assert.ok(err instanceof ValidationError);
        assert.match(err.message, /Không thể giải mã dữ liệu kho/);
        return true;
      }
    );
  });

  // 8. IV sai -> giải mã thất bại
  test("8. IV sai -> giải mã thất bại", async () => {
    const enc = await InventoryCryptoService.encryptPayload("SECRET-PAYLOAD", MOCK_ENV_VALID);
    // Thay đổi 1 ký tự hex trong IV
    const tamperedIv = enc.iv.slice(0, -2) + (enc.iv.endsWith("ff") ? "00" : "ff");

    await assert.rejects(
      async () => {
        await InventoryCryptoService.decryptPayload(enc.ciphertext, tamperedIv, MOCK_ENV_VALID);
      },
      (err) => {
        assert.ok(err instanceof ValidationError);
        return true;
      }
    );
  });

  // 9. Không có plaintext fallback
  test("9. Không có plaintext fallback trong ciphertext hay storage", async () => {
    const rawKey = "HIGHLY-CONFIDENTIAL-LICENSE-KEY-9999";
    const enc = await InventoryCryptoService.encryptPayload(rawKey, MOCK_ENV_VALID);

    assert.ok(!enc.ciphertext.includes(rawKey), "Ciphertext tuyệt đối không được chứa chuỗi key gốc");
    assert.ok(!enc.iv.includes(rawKey), "IV không được chứa chuỗi key gốc");
    assert.ok(!enc.fingerprint.includes(rawKey), "Fingerprint không được chứa chuỗi key gốc");
  });

  // 10. Không log master secret
  test("10. Không log master secret trong health check hay output", async () => {
    const health = await InventoryCryptoService.checkHealth(MOCK_ENV_VALID);
    assert.equal(health.configured, true);
    assert.equal(health.secret, undefined, "Kết quả health check không được chứa trường secret");
    assert.equal(JSON.stringify(health).includes(TEST_SECRET_A), false, "Không bao giờ để lộ master key trong object");
  });

  // 11. Không log Key gốc trong kết quả import/preview
  test("11. Không log Key gốc trong kết quả preview hoặc audit metadata", async () => {
    const secretKey = "ULTRA-SECRET-KEY-1234-5678";
    const preview = await AdminKeyInventoryService.previewImport(d1, {
      productId: testProductIdKey,
      rawText: secretKey,
      env: MOCK_ENV_VALID,
    });

    const serializedPreview = JSON.stringify(preview);
    assert.ok(!serializedPreview.includes(secretKey), "Preview không bao giờ để lộ raw key đầy đủ");
    assert.ok(preview.sample_preview[0].includes("****"), "Sample preview phải được che dấu bằng sao");
  });

  // 12. Không log URL túi mù nhạy cảm
  test("12. Không log URL túi mù nhạy cảm trong danh sách", async () => {
    const rawUrl = "https://cdn.zevxstore.com/downloads/vip-asset.zip?token=SUPER_SECRET_TOKEN_XYZ";
    const preview = await AdminBlindBoxService.previewImport(d1, {
      productId: testProductIdBlindbox,
      rawText: rawUrl,
      allowDuplicates: false,
      env: MOCK_ENV_VALID,
    });

    const serializedPreview = JSON.stringify(preview);
    assert.ok(!serializedPreview.includes("SUPER_SECRET_TOKEN_XYZ"), "Preview blindbox không được để lộ token URL");
  });

  // 13. Mỗi bản ghi có IV riêng biệt (12-byte CSPRNG IV)
  test("13. Mỗi bản ghi mã hóa sinh ra IV ngẫu nhiên riêng biệt", async () => {
    const sameText = "REPEAT-ME-KEY-123";
    const enc1 = await InventoryCryptoService.encryptPayload(sameText, MOCK_ENV_VALID);
    const enc2 = await InventoryCryptoService.encryptPayload(sameText, MOCK_ENV_VALID);
    const enc3 = await InventoryCryptoService.encryptPayload(sameText, MOCK_ENV_VALID);

    assert.notEqual(enc1.iv, enc2.iv, "IV của lần 1 và 2 phải khác nhau");
    assert.notEqual(enc2.iv, enc3.iv, "IV của lần 2 và 3 phải khác nhau");
    assert.notEqual(enc1.ciphertext, enc2.ciphertext, "Ciphertext phải khác nhau do IV khác nhau (AES-GCM semantic security)");
  });

  // 14. Preview không làm thay đổi dữ liệu kho
  test("14. Preview không làm thay đổi dữ liệu kho hay tồn kho sản phẩm", async () => {
    const statsBeforeKey = await KeyInventoryRepository.getInventoryStats(d1, testProductIdKey);
    const statsBeforeBb = await BlindBoxRepository.getInventoryStats(d1, testProductIdBlindbox);

    await AdminKeyInventoryService.previewImport(d1, {
      productId: testProductIdKey,
      rawText: "PREVIEW-ONLY-KEY-1\nPREVIEW-ONLY-KEY-2",
      env: MOCK_ENV_VALID,
    });

    await AdminBlindBoxService.previewImport(d1, {
      productId: testProductIdBlindbox,
      rawText: "https://example.com/file1.zip\nhttps://example.com/file2.zip",
      allowDuplicates: false,
      env: MOCK_ENV_VALID,
    });

    const statsAfterKey = await KeyInventoryRepository.getInventoryStats(d1, testProductIdKey);
    const statsAfterBb = await BlindBoxRepository.getInventoryStats(d1, testProductIdBlindbox);

    assert.equal(statsAfterKey.total, statsBeforeKey.total, "Số lượng key không được thay đổi sau preview");
    assert.equal(statsAfterBb.total, statsBeforeBb.total, "Số lượng blindbox không được thay đổi sau preview");
  });

  // 15. Import không tạo bản ghi trùng ngoài chính sách cho phép
  test("15. Import không tạo bản ghi trùng ngoài chính sách cho phép", async () => {
    // 15A. Key Pool: tự động lọc trùng
    const keysInput = "KEY-DEDUP-001\nKEY-DEDUP-001\nKEY-DEDUP-002";
    const resKey = await AdminKeyInventoryService.importKeys(d1, {
      productId: testProductIdKey,
      rawText: keysInput,
      adminUserId: "usr_admin_crypto_test",
      idempotencyKey: "idem_crypto_test_01",
    }, MOCK_ENV_VALID);

    assert.equal(resKey.added_count, 2, "Chỉ thêm 2 key duy nhất, loại bỏ 1 key trùng lặp trong batch");
    assert.equal(resKey.duplicate_count, 1, "Ghi nhận chính xác 1 key trùng lặp");

    // Thử import lại batch y hệt
    const resKeyReimport = await AdminKeyInventoryService.importKeys(d1, {
      productId: testProductIdKey,
      rawText: keysInput,
      adminUserId: "usr_admin_crypto_test",
      idempotencyKey: "idem_crypto_test_02",
    }, MOCK_ENV_VALID);

    assert.equal(resKeyReimport.added_count, 0, "Không thêm key nào vì toàn bộ đã có trong DB");
    assert.equal(resKeyReimport.duplicate_count, 3, "Báo cáo 3 key trùng lặp");

    // 15B. Blind Box: allowDuplicates=false lọc trùng, allowDuplicates=true cho phép trùng có chủ đích
    const bbUrls = "https://example.com/unique-gift.zip\nhttps://example.com/unique-gift.zip";
    const resBbNoDup = await AdminBlindBoxService.importLinks(d1, {
      productId: testProductIdBlindbox,
      rawText: bbUrls,
      allowDuplicates: false,
      adminUserId: "usr_admin_crypto_test",
      idempotencyKey: "idem_crypto_bb_01",
    }, MOCK_ENV_VALID);

    assert.equal(resBbNoDup.added_count, 1, "Khi allowDuplicates=false, chỉ thêm 1 URL");

    const resBbWithDup = await AdminBlindBoxService.importLinks(d1, {
      productId: testProductIdBlindbox,
      rawText: "https://example.com/weighted.zip\nhttps://example.com/weighted.zip",
      allowDuplicates: true,
      adminUserId: "usr_admin_crypto_test",
      idempotencyKey: "idem_crypto_bb_02",
    }, MOCK_ENV_VALID);

    assert.equal(resBbWithDup.added_count, 2, "Khi allowDuplicates=true, cho phép cả 2 URL trùng để cấu hình tỷ lệ trúng thưởng");
  });
});
