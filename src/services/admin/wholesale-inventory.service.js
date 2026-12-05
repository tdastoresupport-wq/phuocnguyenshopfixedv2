/**
 * Service Quản lý Nhập Kho Số Lượng Lớn (Wholesale Bulk Inventory Service).
 *
 * Hỗ trợ định dạng TXT và CSV:
 * - TXT: Mỗi dòng là một license key / mã bàn giao.
 * - CSV: Tự động phát hiện tiêu đề (key, license, code, content) hoặc lấy cột đầu tiên.
 * - Loại bỏ dòng trống, trim khoảng trắng.
 * - Phát hiện trùng lặp nội bộ tệp và so khớp HMAC fingerprint trong D1.
 * - Mã hóa AES-256-GCM với IV riêng cho từng mục thông qua InventoryCryptoService.
 * - Đồng bộ tồn kho nguyên tử và ghi nhận lô nhập hàng (Import Batch).
 * - Tuyệt đối không để lộ dữ liệu bí mật trong logs hay preview.
 */

import { generateId } from "../../lib/crypto.js";
import { logAdminAction } from "../../lib/audit.js";
import {
  ValidationError,
  ConflictError,
  NotFoundError,
  PayloadTooLargeError,
  mapDatabaseFailure,
} from "../../lib/errors.js";
import { KeyInventoryRepository } from "../../db/key-inventory.repository.js";
import { ProductsRepository } from "../../db/products.repository.js";
import { InventoryCryptoService } from "../inventory-crypto.service.js";

const MAX_BATCH_KEYS = 500;

/**
 * Phân tích nội dung tệp TXT hoặc CSV thành danh sách các chuỗi mục kho.
 *
 * @param {string} rawContent
 * @param {string} [format='auto'] 'auto' | 'txt' | 'csv'
 * @returns {{ allLines: string[], validLines: string[], uniqueLines: string[], emptyCount: number, batchDuplicateCount: number, invalidCount: number, detectedFormat: string }}
 */
export function parseBulkInventoryData(rawContent, format = "auto") {
  if (typeof rawContent !== "string" || !rawContent.trim()) {
    return {
      allLines: [],
      validLines: [],
      uniqueLines: [],
      emptyCount: 0,
      batchDuplicateCount: 0,
      invalidCount: 0,
      detectedFormat: format,
    };
  }

  const rawLines = rawContent.split(/\r?\n/);
  let isCsv = format === "csv";
  if (format === "auto") {
    // Tự động nhận diện CSV nếu dòng đầu chứa dấu phẩy hoặc chấm phẩy
    const firstNonEmpty = rawLines.find((l) => l.trim().length > 0) || "";
    if (firstNonEmpty.includes(",") || firstNonEmpty.includes(";")) {
      isCsv = true;
    }
  }

  const validLines = [];
  const uniqueLines = [];
  const seenSet = new Set();
  let emptyCount = 0;
  let batchDuplicateCount = 0;
  let invalidCount = 0;

  let keyColumnIndex = 0;
  let hasCheckedHeader = false;

  for (let i = 0; i < rawLines.length; i++) {
    const rawLine = rawLines[i];
    const trimmedLine = rawLine.trim();

    if (!trimmedLine) {
      emptyCount++;
      continue;
    }

    let extractedValue = trimmedLine;

    if (isCsv) {
      const delimiter = trimmedLine.includes(";") && !trimmedLine.includes(",") ? ";" : ",";
      const columns = trimmedLine.split(delimiter).map((c) => c.trim().replace(/^["']|["']$/g, ""));

      if (!hasCheckedHeader) {
        hasCheckedHeader = true;
        // Kiểm tra xem dòng đầu có phải là header hay không
        const headerIndex = columns.findIndex((col) => {
          const lower = col.toLowerCase();
          return lower === "key" || lower === "license" || lower === "code" || lower === "content" || lower === "item";
        });

        if (headerIndex !== -1) {
          keyColumnIndex = headerIndex;
          continue; // Bỏ qua dòng tiêu đề
        }
      }

      extractedValue = columns[keyColumnIndex] || columns[0] || "";
    }

    const cleanValue = extractedValue.trim();

    if (!cleanValue) {
      emptyCount++;
      continue;
    }

    if (cleanValue.length < 2 || cleanValue.length > 2000) {
      invalidCount++;
      continue;
    }

    validLines.push(cleanValue);

    if (seenSet.has(cleanValue)) {
      batchDuplicateCount++;
    } else {
      seenSet.add(cleanValue);
      uniqueLines.push(cleanValue);
    }
  }

  return {
    allLines: rawLines,
    validLines,
    uniqueLines,
    emptyCount,
    batchDuplicateCount,
    invalidCount,
    detectedFormat: isCsv ? "csv" : "txt",
  };
}

export class WholesaleInventoryService {
  /**
   * Xem trước đợt nhập kho số lượng lớn (Preview).
   */
  static async previewImport(db, { productId, rawContent, format = "auto", env }) {
    const product = await ProductsRepository.findById(db, productId);
    if (!product) {
      throw new NotFoundError("Không tìm thấy sản phẩm yêu cầu.");
    }

    const parsed = parseBulkInventoryData(rawContent, format);
    if (parsed.validLines.length === 0) {
      throw new ValidationError("Không tìm thấy dữ liệu hợp lệ nào trong tệp hoặc nội dung gửi lên.");
    }

    if (parsed.validLines.length > MAX_BATCH_KEYS) {
      throw new PayloadTooLargeError(
        `Số lượng dòng trong một đợt nhập không được vượt quá ${MAX_BATCH_KEYS} dòng (Đã gửi: ${parsed.validLines.length} dòng).`
      );
    }

    // Tính toán HMAC fingerprint để kiểm tra trùng lặp với D1
    const fingerprints = [];
    for (const item of parsed.uniqueLines) {
      const fp = await InventoryCryptoService.computeFingerprint(env, item);
      fingerprints.push(fp);
    }

    const existingFps = await KeyInventoryRepository.findExistingFingerprints(db, productId, fingerprints);

    const safePreview = parsed.uniqueLines.slice(0, 5).map((item) => {
      if (item.length <= 8) return item.slice(0, 2) + "***";
      return item.slice(0, 4) + "..." + item.slice(-4);
    });

    const dbDuplicateCount = existingFps.size;
    const willAddCount = parsed.uniqueLines.length - dbDuplicateCount;

    return {
      product_id: productId,
      product_name: product.name,
      total_lines: parsed.allLines.length,
      valid_count: parsed.validLines.length,
      unique_in_batch_count: parsed.uniqueLines.length,
      empty_count: parsed.emptyCount,
      batch_duplicate_count: parsed.batchDuplicateCount,
      invalid_count: parsed.invalidCount,
      db_duplicate_count: dbDuplicateCount,
      will_add_count: willAddCount,
      preview_samples: safePreview,
      detected_format: parsed.detectedFormat,
    };
  }

  /**
   * Thực hiện nhập kho thực tế (Commit Import).
   */
  static async executeImport(db, { productId, rawContent, format = "auto", idempotencyKey, adminUserId, env }) {
    const product = await ProductsRepository.findById(db, productId);
    if (!product) {
      throw new NotFoundError("Không tìm thấy sản phẩm yêu cầu.");
    }

    // Kiểm tra Idempotency chống nhập trùng do mạng
    if (idempotencyKey) {
      const existingBatch = await db.prepare(
        "SELECT id, status, added_count, duplicate_count, invalid_count FROM product_key_import_batches WHERE idempotency_key = ?;"
      ).bind(idempotencyKey).first();

      if (existingBatch) {
        const wasFailed = existingBatch.status === "failed";
        return {
          idempotent_replay: true,
          batch_id: existingBatch.id,
          added_count: existingBatch.added_count,
          duplicate_count: existingBatch.duplicate_count,
          invalid_count: existingBatch.invalid_count,
          message: wasFailed
            ? `Yêu cầu nhập kho này đã được xử lý trước đó nhưng THẤT BẠI (đã nạp được ${existingBatch.added_count} key). Vui lòng kiểm tra danh sách lô nhập trước khi thử lại.`
            : "Yêu cầu nhập kho này đã được xử lý thành công trước đó.",
        };
      }
    }

    const parsed = parseBulkInventoryData(rawContent, format);
    if (parsed.validLines.length === 0) {
      throw new ValidationError("Không tìm thấy dữ liệu hợp lệ nào để nhập kho.");
    }

    if (parsed.validLines.length > MAX_BATCH_KEYS) {
      throw new PayloadTooLargeError(`Số lượng dòng vượt quá giới hạn tối đa (${MAX_BATCH_KEYS}).`);
    }

    const now = new Date().toISOString();
    const batchId = generateId("bat_");

    // Tính toán fingerprints
    const itemsWithFp = [];
    const allFingerprints = [];
    for (const item of parsed.uniqueLines) {
      const fp = await InventoryCryptoService.computeFingerprint(env, item);
      itemsWithFp.push({ raw: item, fp });
      allFingerprints.push(fp);
    }

    const existingFps = await KeyInventoryRepository.findExistingFingerprints(db, productId, allFingerprints);

    const itemsToInsert = itemsWithFp.filter((i) => !existingFps.has(i.fp));
    const duplicateCount = parsed.batchDuplicateCount + existingFps.size;

    // Mã hóa và chuẩn bị câu lệnh chèn vào D1
    const insertStatements = [];

    for (const item of itemsToInsert) {
      const encrypted = await InventoryCryptoService.encrypt(env, item.raw);
      const itemId = generateId("key_");

      insertStatements.push(
        db.prepare(`
          INSERT INTO product_key_inventory (
            id, product_id, key_ciphertext, key_iv, key_fingerprint,
            status, import_batch_id, imported_by, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, 'available', ?, ?, ?, ?);
        `).bind(
          itemId,
          productId,
          encrypted.ciphertext,
          encrypted.iv,
          item.fp,
          batchId,
          adminUserId || null,
          now,
          now
        )
      );
    }

    // 1. Tạo bản ghi Batch TRƯỚC với trạng thái 'pending' (fail-safe: nếu chunk giữa chừng,
    //    bản ghi không thể đứng ở 'completed' với added_count giả định)
    await db.prepare(`
      INSERT INTO product_key_import_batches (
        id, product_id, imported_by, status, failure_reason,
        total_lines, valid_count, added_count, duplicate_count, invalid_count,
        idempotency_key, created_at
      ) VALUES (?, ?, ?, 'pending', NULL, ?, ?, 0, ?, ?, ?, ?);
    `).bind(
      batchId,
      productId,
      adminUserId || null,
      parsed.allLines.length,
      parsed.validLines.length,
      duplicateCount,
      parsed.invalidCount,
      idempotencyKey || null,
      now
    ).run();

    // 2. Thực thi theo chunk; theo dõi số key THỰC TẾ đã nạp để cứu hộ khi lỗi giữa chừng
    let actualInsertedCount = 0;
    const CHUNK_SIZE = 50;
    try {
      for (let i = 0; i < insertStatements.length; i += CHUNK_SIZE) {
        const chunk = insertStatements.slice(i, i + CHUNK_SIZE);
        if (chunk.length > 0) {
          await db.batch(chunk);
          actualInsertedCount += chunk.length;
        }
      }

      // Toàn bộ chunk thành công -> cập nhật batch hoàn tất với số liệu thực tế
      await db.prepare(`
        UPDATE product_key_import_batches
        SET status = 'completed',
            added_count = ?
        WHERE id = ?;
      `).bind(actualInsertedCount, batchId).run();
    } catch (err) {
      // Fail-safe: ghi nhận trạng thái thất bại + số lượng thực tế, đồng bộ lại tồn kho
      try {
        await db.prepare(`
          UPDATE product_key_import_batches
          SET status = 'failed',
              added_count = ?,
              failure_reason = ?
          WHERE id = ?;
        `).bind(actualInsertedCount, String(err?.message || "Wholesale import chunk failed"), batchId).run();
        await KeyInventoryRepository.syncProductStock(db, productId);
      } catch (cleanupErr) {
        console.error("Lỗi cứu hộ batch nhập kho sỉ:", cleanupErr);
      }
      throw mapDatabaseFailure(err, "Không thể lưu đợt nhập kho sỉ vào cơ sở dữ liệu.");
    }

    // 3. Đồng bộ tồn kho sản phẩm trong D1
    const newAvailableStock = await KeyInventoryRepository.syncProductStock(db, productId);

    if (adminUserId) {
      await logAdminAction(db, {
        adminUserId,
        action: "wholesale.inventory_import",
        resourceType: "product",
        resourceId: productId,
        details: {
          product_name: product.name,
          sku: product.sku,
          batch_id: batchId,
          added_count: actualInsertedCount,
          duplicate_count: duplicateCount,
          invalid_count: parsed.invalidCount,
          new_stock: newAvailableStock,
        },
      });
    }

    return {
      batch_id: batchId,
      product_id: productId,
      added_count: actualInsertedCount,
      duplicate_count: duplicateCount,
      invalid_count: parsed.invalidCount,
      total_lines: parsed.allLines.length,
      new_stock: newAvailableStock,
    };
  }

  /**
   * Xem danh sách các lô nhập kho của sản phẩm.
   */
  static async listBatches(db, productId, options = {}) {
    const page = Math.max(1, parseInt(options.page || "1", 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(options.limit || "20", 10) || 20));
    const offset = (page - 1) * limit;

    const countRow = await db.prepare(
      "SELECT COUNT(*) AS total FROM product_key_import_batches WHERE product_id = ?;"
    ).bind(productId).first();
    const total = Number(countRow?.total || 0);

    const rows = await db.prepare(`
      SELECT 
        b.id,
        b.product_id,
        b.status,
        b.total_lines,
        b.valid_count,
        b.added_count,
        b.duplicate_count,
        b.invalid_count,
        b.created_at,
        u.username AS imported_by_username
      FROM product_key_import_batches b
      LEFT JOIN users u ON b.imported_by = u.id
      WHERE b.product_id = ?
      ORDER BY b.created_at DESC
      LIMIT ? OFFSET ?;
    `).bind(productId, limit, offset).all();

    return {
      items: rows?.results || [],
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    };
  }
}
