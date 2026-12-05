/**
 * Service quản lý kho License Key cho Admin (Admin Key Inventory Service).
 *
 * Tiêu chuẩn:
 * - Hỗ trợ nhập hàng loạt qua Textarea (Windows CRLF & Unix LF).
 * - Tự động loại bỏ dòng trống, trim khoảng trắng đầu/cuối, giữ nguyên chữ hoa/thường bên trong.
 * - Loại bỏ trùng lặp trong nội bộ batch và so khớp trùng lặp với DB qua HMAC-SHA-256 fingerprint.
 * - Giới hạn tối đa 500 keys mỗi request để bảo đảm thời gian xử lý và độ tin cậy của Cloudflare Workers.
 * - Idempotency-Key chống nhập trùng lặp khi người dùng click liên tiếp hoặc retry mạng.
 * - Mã hóa AES-256-GCM với IV ngẫu nhiên riêng biệt cho từng key.
 * - Tuyệt đối không ghi raw key vào logs, audit hay trả về qua API.
 */

import { generateId } from "../../lib/crypto.js";
import { logAdminAction } from "../../lib/audit.js";
import {
  ValidationError,
  ConflictError,
  NotFoundError,
  PayloadTooLargeError,
} from "../../lib/errors.js";
import { KeyInventoryRepository } from "../../db/key-inventory.repository.js";
import { ProductsRepository } from "../../db/products.repository.js";
import { InventoryCryptoService } from "../inventory-crypto.service.js";

const MAX_BATCH_KEYS = 500;

export function parseRawKeyLines(rawText) {
  if (typeof rawText !== "string" || !rawText.trim()) {
    return {
      allLines: [],
      validLines: [],
      uniqueLines: [],
      emptyCount: 0,
      batchDuplicateCount: 0,
    };
  }

  // Tách dòng theo cả CRLF và LF
  const lines = rawText.split(/\r?\n/);
  const validLines = [];
  const uniqueLines = [];
  const seenSet = new Set();
  let emptyCount = 0;
  let batchDuplicateCount = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      emptyCount++;
      continue;
    }

    validLines.push(trimmed);

    if (seenSet.has(trimmed)) {
      batchDuplicateCount++;
    } else {
      seenSet.add(trimmed);
      uniqueLines.push(trimmed);
    }
  }

  return {
    allLines: lines,
    validLines,
    uniqueLines,
    emptyCount,
    batchDuplicateCount,
  };
}

export class AdminKeyInventoryService {
  /**
   * Xác thực sản phẩm có chế độ bàn giao là 'key_pool'.
   */
  static async assertKeyPoolProduct(db, productId) {
    const product = await ProductsRepository.findById(db, productId);
    if (!product) {
      throw new NotFoundError("Không tìm thấy sản phẩm yêu cầu.");
    }
    if (product.delivery_mode !== "key_pool") {
      throw new ValidationError(
        "Sản phẩm này không ở chế độ 'Kho Key tự động' (key_pool). Vui lòng chuyển phương thức bàn giao sang Kho Key trước khi quản lý kho số."
      );
    }
    return product;
  }

  /**
   * Xem trước (Preview) đợt nhập key trước khi thực sự ghi dữ liệu vào database.
   */
  static async previewImport(db, { productId, rawText, env }) {
    await this.assertKeyPoolProduct(db, productId);

    const parsed = parseRawKeyLines(rawText);
    if (parsed.validLines.length === 0) {
      throw new ValidationError("Không tìm thấy license key hợp lệ nào trong nội dung gửi lên.");
    }

    if (parsed.uniqueLines.length > MAX_BATCH_KEYS) {
      throw new PayloadTooLargeError(
        `Số lượng key trong một đợt nhập vượt quá giới hạn tối đa (${MAX_BATCH_KEYS} keys/lần). Vui lòng chia nhỏ thành nhiều đợt.`
      );
    }

    // Tính toán fingerprints cho danh sách key duy nhất trong batch
    const fingerprints = await Promise.all(
      parsed.uniqueLines.map((key) => InventoryCryptoService.computeFingerprint(key, env))
    );

    const existingFpSet = await KeyInventoryRepository.findExistingFingerprints(db, productId, fingerprints);

    let dbDuplicateCount = 0;
    for (const fp of fingerprints) {
      if (existingFpSet.has(fp)) {
        dbDuplicateCount++;
      }
    }

    const netNewCount = parsed.uniqueLines.length - dbDuplicateCount;

    return {
      total_lines: parsed.allLines.length,
      totalLines: parsed.allLines.length,
      valid_count: parsed.validLines.length,
      validLines: parsed.validLines.length,
      empty_lines: parsed.emptyCount,
      emptyLines: parsed.emptyCount,
      batch_duplicates: parsed.batchDuplicateCount,
      batchDuplicates: parsed.batchDuplicateCount,
      db_duplicates: dbDuplicateCount,
      existingInDb: dbDuplicateCount,
      net_new_count: netNewCount,
      toAdd: netNewCount,
      sample_preview: parsed.uniqueLines.slice(0, 5).map((k) => {
        // Chỉ hiển thị 4 ký tự đầu và 4 ký tự cuối để bảo vệ dữ liệu bí mật
        if (k.length <= 8) return k.slice(0, 2) + "***";
        return k.slice(0, 4) + "-****-" + k.slice(-4);
      }),
    };
  }

  /**
   * Thực hiện nhập hàng loạt License Key vào kho.
   */
  static async importKeys(db, options = {}, extraEnv = null) {
    const { productId, rawText, adminUserId, idempotencyKey } = options;
    const env = options.env || extraEnv;
    await this.assertKeyPoolProduct(db, productId);

    // 1. Kiểm tra Idempotency
    if (idempotencyKey) {
      const existingBatch = await KeyInventoryRepository.findBatchByIdempotencyKey(db, idempotencyKey);
      if (existingBatch && existingBatch.status === "completed") {
        const stats = await KeyInventoryRepository.getInventoryStats(db, productId);
        return {
          idempotent_replay: true,
          batch_id: existingBatch.id,
          total_lines: existingBatch.total_lines,
          totalLines: existingBatch.total_lines,
          valid_count: existingBatch.valid_count,
          validLines: existingBatch.valid_count,
          added_count: existingBatch.added_count,
          addedCount: existingBatch.added_count,
          duplicate_count: existingBatch.duplicate_count,
          skippedDuplicates: existingBatch.duplicate_count,
          invalid_count: existingBatch.invalid_count,
          available_stock: stats.available,
          newAvailableStock: stats.available,
          availableStock: stats.available,
          stats,
        };
      }
    }

    // 2. Parse dữ liệu đầu vào
    const parsed = parseRawKeyLines(rawText);
    if (parsed.validLines.length === 0) {
      throw new ValidationError("Nội dung không chứa license key hợp lệ nào để nhập.");
    }

    if (parsed.uniqueLines.length > MAX_BATCH_KEYS) {
      throw new PayloadTooLargeError(
        `Số lượng key trong một đợt nhập vượt quá giới hạn tối đa (${MAX_BATCH_KEYS} keys/lần). Vui lòng chia nhỏ thành nhiều đợt.`
      );
    }

    // 3. Tính toán Fingerprints và kiểm tra trùng DB
    const keysWithFingerprints = await Promise.all(
      parsed.uniqueLines.map(async (rawKey) => ({
        rawKey,
        fingerprint: await InventoryCryptoService.computeFingerprint(rawKey, env),
      }))
    );

    const allFps = keysWithFingerprints.map((k) => k.fingerprint);
    const existingFpSet = await KeyInventoryRepository.findExistingFingerprints(db, productId, allFps);

    const eligibleKeys = [];
    let dbDuplicateCount = 0;

    for (const item of keysWithFingerprints) {
      if (existingFpSet.has(item.fingerprint)) {
        dbDuplicateCount++;
      } else {
        eligibleKeys.push(item);
      }
    }

    const totalDuplicates = parsed.batchDuplicateCount + dbDuplicateCount;

    // 4. Mã hóa từng key đủ điều kiện bằng AES-256-GCM
    const itemsToInsert = [];
    for (const item of eligibleKeys) {
      const encrypted = await InventoryCryptoService.encryptPayload(item.rawKey, env);
      itemsToInsert.push({
        id: generateId("pki_"),
        ciphertext: encrypted.ciphertext,
        iv: encrypted.iv,
        fingerprint: encrypted.fingerprint,
      });
    }

    const batchId = generateId("pkb_");

    // 5. Ghi dữ liệu nguyên tử vào database
    await KeyInventoryRepository.insertImportBatch(db, {
      batchId,
      productId,
      importedBy: adminUserId,
      totalLines: parsed.allLines.length,
      validCount: parsed.validLines.length,
      addedCount: itemsToInsert.length,
      duplicateCount: totalDuplicates,
      invalidCount: parsed.emptyCount,
      idempotencyKey,
      itemsToInsert,
    });

    // 6. Ghi Audit Log an toàn (tuyệt đối không chứa raw keys)
    await logAdminAction(db, {
      adminUserId,
      action: "key_inventory.import",
      resourceType: "product",
      resourceId: productId,
      details: {
        batch_id: batchId,
        total_lines: parsed.allLines.length,
        valid_count: parsed.validLines.length,
        added_count: itemsToInsert.length,
        duplicate_count: totalDuplicates,
        empty_lines: parsed.emptyCount,
      },
    });

    const stats = await KeyInventoryRepository.getInventoryStats(db, productId);

    return {
      batch_id: batchId,
      total_lines: parsed.allLines.length,
      totalLines: parsed.allLines.length,
      valid_count: parsed.validLines.length,
      validLines: parsed.validLines.length,
      added_count: itemsToInsert.length,
      addedCount: itemsToInsert.length,
      duplicate_count: totalDuplicates,
      skippedDuplicates: totalDuplicates,
      invalid_count: parsed.emptyCount,
      available_stock: stats.available,
      newAvailableStock: stats.available,
      availableStock: stats.available,
      stats,
    };
  }

  /**
   * Lấy thống kê kho và danh sách an toàn các key.
   */
  static async getProductKeyDetails(db, productId, options = {}) {
    await this.assertKeyPoolProduct(db, productId);

    const [stats, keysResult, batchesResult] = await Promise.all([
      KeyInventoryRepository.getInventoryStats(db, productId),
      KeyInventoryRepository.listKeysSafe(db, productId, options),
      KeyInventoryRepository.listImportBatches(db, productId, { page: 1, limit: 10 }),
    ]);

    return {
      stats,
      keys: keysResult.items,
      keys_total: keysResult.total,
      keys_page: keysResult.page,
      keys_totalPages: keysResult.totalPages,
      recent_batches: batchesResult.batches,
    };
  }

  /**
   * Vô hiệu hóa một danh sách key available.
   */
  static async voidKeys(db, { productId, keyIds, reason, adminUserId }) {
    await this.assertKeyPoolProduct(db, productId);

    if (!Array.isArray(keyIds) || keyIds.length === 0) {
      throw new ValidationError("Vui lòng cung cấp danh sách ID key cần vô hiệu hóa.");
    }

    const changed = await KeyInventoryRepository.voidKeys(db, productId, keyIds, reason);

    await logAdminAction(db, {
      adminUserId,
      action: "key_inventory.void",
      resourceType: "product",
      resourceId: productId,
      details: {
        keys_count: keyIds.length,
        voided_count: changed,
        reason: reason || "Admin vô hiệu hóa",
      },
    });

    const stats = await KeyInventoryRepository.getInventoryStats(db, productId);
    return {
      voided_count: changed,
      voidedCount: changed,
      new_available_stock: stats?.available_stock ?? 0,
      newAvailableStock: stats?.available_stock ?? 0,
      stats,
    };
  }
}

export const KeyInventoryService = AdminKeyInventoryService;
