/**
 * Service quản lý kho Túi Mù Random Download Link cho Admin (Admin Blind Box Service).
 *
 * Tiêu chuẩn bảo mật:
 * - Kiểm tra cấu trúc URL: Bắt buộc HTTPS (`https:`).
 * - Chặn tuyệt đối: `http:`, `javascript:`, `data:`, `file:`, `ftp:` và các scheme nguy hiểm.
 * - Chặn URL chứa credentials (`username` hoặc `password`).
 * - Không fetch URL đích từ server để ngăn ngừa nguy cơ SSRF (Server-Side Request Forgery).
 * - Giữ nguyên query parameters và fragments (cần thiết cho signed URLs / token download).
 * - Hỗ trợ tùy chọn `allowDuplicates` để admin chủ động gán trọng số xuất hiện phần thưởng.
 * - Mã hóa AES-256-GCM với IV riêng biệt cho từng bản ghi.
 * - Idempotency-Key chống gửi trùng lặp batch.
 * - Tuyệt đối không log URL raw vào audit hay console.
 */

import { generateId } from "../../lib/crypto.js";
import { logAdminAction } from "../../lib/audit.js";
import {
  ValidationError,
  ConflictError,
  NotFoundError,
  PayloadTooLargeError,
} from "../../lib/errors.js";
import { BlindBoxRepository } from "../../db/blindbox.repository.js";
import { ProductsRepository } from "../../db/products.repository.js";
import { InventoryCryptoService } from "../inventory-crypto.service.js";

const MAX_BATCH_URLS = 500;

/**
 * Kiểm tra tính hợp lệ và an toàn của URL tải file.
 * @param {string} rawLine
 * @returns {{ valid: boolean, error?: string, cleanUrl?: string }}
 */
export function validateBlindboxUrl(rawLine) {
  if (typeof rawLine !== "string") {
    return { valid: false, error: "Dữ liệu không phải chuỗi ký tự." };
  }
  const clean = rawLine.trim();
  if (!clean) {
    return { valid: false, error: "Dòng trống." };
  }

  // Hỗ trợ định dạng tùy chọn: "Tiêu đề | https://..."
  let customTitle = null;
  let targetUrl = clean;
  if (clean.includes("|")) {
    const pipeIdx = clean.indexOf("|");
    customTitle = clean.slice(0, pipeIdx).trim();
    targetUrl = clean.slice(pipeIdx + 1).trim();
  }

  // Chặn ngay các scheme nguy hiểm
  const lower = targetUrl.toLowerCase();
  if (
    lower.startsWith("javascript:") ||
    lower.startsWith("data:") ||
    lower.startsWith("file:") ||
    lower.startsWith("ftp:") ||
    lower.startsWith("vbscript:")
  ) {
    return { valid: false, error: "Scheme URL không được phép hoặc có nguy cơ bảo mật." };
  }

  try {
    const parsed = new URL(targetUrl);

    if (parsed.protocol !== "https:") {
      return { valid: false, error: "Chỉ chấp nhận link tải sử dụng giao thức bảo mật HTTPS (https://)." };
    }

    if (parsed.username || parsed.password) {
      return { valid: false, error: "URL không được chứa tên đăng nhập hoặc mật khẩu trực tiếp." };
    }

    if (!parsed.hostname || !parsed.hostname.includes(".")) {
      return { valid: false, error: "Tên miền trong URL không hợp lệ." };
    }

    return {
      valid: true,
      rawLine: clean,
      cleanUrl: clean,
      targetUrl,
      normalizedUrl: parsed.href,
      urlOnly: targetUrl,
      title: customTitle || "Vật phẩm Túi Mù",
      domain: parsed.hostname,
    };
  } catch {
    return { valid: false, error: "Cấu trúc định dạng URL không hợp lệ." };
  }
}

/**
 * Phân tích và phân loại các dòng URL trong nội dung paste.
 */
export function parseRawUrlLines(rawText, { allowDuplicates = false } = {}) {
  if (typeof rawText !== "string" || !rawText.trim()) {
    return {
      allLines: [],
      validLines: [],
      invalidLines: [],
      emptyCount: 0,
      batchDuplicateCount: 0,
      candidates: [],
    };
  }

  const lines = rawText.split(/\r?\n/);
  const validLines = [];
  const invalidLines = [];
  const candidates = [];
  const seenSet = new Set();
  let emptyCount = 0;
  let batchDuplicateCount = 0;

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    const trimmed = line.trim();
    if (!trimmed) {
      emptyCount++;
      continue;
    }

    const check = validateBlindboxUrl(trimmed);
    if (!check.valid) {
      invalidLines.push({ line: trimmed, index: idx + 1, error: check.error });
      continue;
    }

    validLines.push(check);

    // Chuẩn hóa phát hiện trùng lặp dựa trên target URL thực tế, không phụ thuộc vào tiêu đề hiển thị
    const targetKey = check.normalizedUrl || check.targetUrl;

    if (seenSet.has(targetKey)) {
      batchDuplicateCount++;
      if (allowDuplicates) {
        // Nếu admin cho phép link trùng để tăng trọng số xuất hiện, giữ lại làm item độc lập
        candidates.push(check);
      }
    } else {
      seenSet.add(targetKey);
      candidates.push(check);
    }
  }

  return {
    allLines: lines,
    validLines,
    invalidLines,
    emptyCount,
    batchDuplicateCount,
    candidates,
  };
}

export class AdminBlindBoxService {
  static validateUrl(rawUrl) {
    const res = validateBlindboxUrl(rawUrl);
    if (!res.valid) {
      throw new ValidationError(res.error || "URL không hợp lệ.");
    }
    return res;
  }

  /**
   * Xác thực sản phẩm có chế độ bàn giao là 'blindbox_pool'.
   */
  static async assertBlindBoxProduct(db, productId) {
    const product = await ProductsRepository.findById(db, productId);
    if (!product) {
      throw new NotFoundError("Không tìm thấy sản phẩm yêu cầu.");
    }
    if (product.delivery_mode !== "blindbox_pool") {
      throw new ValidationError(
        "Sản phẩm này không ở chế độ 'Túi mù Random Link' (blindbox_pool). Vui lòng chuyển phương thức bàn giao sang Túi mù trước khi quản lý kho phần thưởng."
      );
    }
    return product;
  }

  /**
   * Xem trước (Preview) đợt nhập link Túi mù.
   */
  static async previewImport(db, { productId, rawText, allowDuplicates = false, env }) {
    await this.assertBlindBoxProduct(db, productId);

    const parsed = parseRawUrlLines(rawText, { allowDuplicates });
    if (parsed.validLines.length === 0) {
      throw new ValidationError("Không tìm thấy đường link HTTPS hợp lệ nào trong nội dung gửi lên.");
    }

    if (parsed.candidates.length > MAX_BATCH_URLS) {
      throw new PayloadTooLargeError(
        `Số lượng link trong một đợt nhập vượt quá giới hạn tối đa (${MAX_BATCH_URLS} links/lần). Vui lòng chia nhỏ thành nhiều đợt.`
      );
    }

    // Chuẩn hóa tính toán fingerprint nghiêm ngặt trên URL đích, không phụ thuộc tiêu đề
    const fingerprints = await Promise.all(
      parsed.candidates.map((c) =>
        InventoryCryptoService.computeFingerprint(c.normalizedUrl || c.targetUrl, env)
      )
    );

    let dbDuplicateCount = 0;
    let netNewCount = parsed.candidates.length;

    if (!allowDuplicates) {
      const existingFpSet = await BlindBoxRepository.findExistingFingerprints(db, productId, fingerprints);
      for (const fp of fingerprints) {
        if (existingFpSet.has(fp)) {
          dbDuplicateCount++;
        }
      }
      netNewCount = parsed.candidates.length - dbDuplicateCount;
    }

    return {
      total_lines: parsed.allLines.length,
      totalLines: parsed.allLines.length,
      valid_count: parsed.validLines.length,
      validLines: parsed.validLines.length,
      invalid_count: parsed.invalidLines.length,
      invalidLines: parsed.invalidLines.length,
      empty_lines: parsed.emptyCount,
      emptyLines: parsed.emptyCount,
      batch_duplicates: parsed.batchDuplicateCount,
      batchDuplicates: parsed.batchDuplicateCount,
      db_duplicates: dbDuplicateCount,
      existingInDb: dbDuplicateCount,
      net_new_count: netNewCount,
      toAdd: netNewCount,
      allow_duplicates: Boolean(allowDuplicates),
      sample_preview: parsed.candidates.slice(0, 5).map((c) => {
        const u = c.targetUrl;
        return `${c.title && c.title !== "Vật phẩm Túi Mù" ? c.title + " | " : ""}${u.slice(0, 20)}...`;
      }),
      invalid_samples: parsed.invalidLines.slice(0, 5),
    };
  }

  /**
   * Thực hiện nhập hàng loạt link quà tặng vào kho Túi mù.
   */
  static async importLinks(db, options = {}, extraEnv = null) {
    const { productId, rawText, allowDuplicates = false, adminUserId, idempotencyKey } = options;
    const env = options.env || extraEnv;
    await this.assertBlindBoxProduct(db, productId);

    // 1. Kiểm tra Idempotency
    if (idempotencyKey) {
      const existingBatch = await BlindBoxRepository.findBatchByIdempotencyKey(db, idempotencyKey);
      if (existingBatch && existingBatch.status === "completed") {
        const stats = await BlindBoxRepository.getInventoryStats(db, productId);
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
          allow_duplicates: Boolean(existingBatch.allow_duplicates),
          available_stock: stats.available,
          newAvailableStock: stats.available,
          availableStock: stats.available,
          stats,
        };
      }
    }

    // 2. Parse dữ liệu đầu vào
    const parsed = parseRawUrlLines(rawText, { allowDuplicates });
    if (parsed.validLines.length === 0) {
      throw new ValidationError("Nội dung không chứa link HTTPS hợp lệ nào để nhập.");
    }

    if (parsed.candidates.length > MAX_BATCH_URLS) {
      throw new PayloadTooLargeError(
        `Số lượng link trong một đợt nhập vượt quá giới hạn tối đa (${MAX_BATCH_URLS} links/lần). Vui lòng chia nhỏ thành nhiều đợt.`
      );
    }

    // 3. Tính toán Fingerprints và lọc trùng lặp nếu allowDuplicates = false
    const urlsWithFingerprints = await Promise.all(
      parsed.candidates.map(async (c) => {
        const targetUrl = c.normalizedUrl || c.targetUrl;
        const payloadToEncrypt = c.title && c.title !== "Vật phẩm Túi Mù"
          ? `${c.title} | ${c.targetUrl}`
          : c.targetUrl;
        return {
          candidate: c,
          payloadToEncrypt,
          targetUrl,
          fingerprint: await InventoryCryptoService.computeFingerprint(targetUrl, env),
        };
      })
    );

    let eligibleItems = urlsWithFingerprints;
    let dbDuplicateCount = 0;

    if (!allowDuplicates) {
      const allFps = urlsWithFingerprints.map((u) => u.fingerprint);
      const existingFpSet = await BlindBoxRepository.findExistingFingerprints(db, productId, allFps);

      eligibleItems = [];
      for (const item of urlsWithFingerprints) {
        if (existingFpSet.has(item.fingerprint)) {
          dbDuplicateCount++;
        } else {
          eligibleItems.push(item);
        }
      }
    }

    const totalDuplicates = allowDuplicates ? 0 : (parsed.batchDuplicateCount + dbDuplicateCount);
    const totalInvalid = parsed.invalidLines.length + parsed.emptyCount;

    // 4. Mã hóa từng link bằng AES-256-GCM với IV riêng
    const itemsToInsert = [];
    for (const item of eligibleItems) {
      const encrypted = await InventoryCryptoService.encryptPayload(item.payloadToEncrypt, env);
      itemsToInsert.push({
        id: generateId("pbi_"),
        ciphertext: encrypted.ciphertext,
        iv: encrypted.iv,
        fingerprint: item.fingerprint,
      });
    }

    const batchId = generateId("pbb_");

    // 5. Ghi dữ liệu nguyên tử vào database
    await BlindBoxRepository.insertImportBatch(db, {
      batchId,
      productId,
      importedBy: adminUserId,
      totalLines: parsed.allLines.length,
      validCount: parsed.validLines.length,
      addedCount: itemsToInsert.length,
      duplicateCount: totalDuplicates,
      invalidCount: totalInvalid,
      allowDuplicates: Boolean(allowDuplicates),
      idempotencyKey,
      itemsToInsert,
    });

    // 6. Ghi Audit Log an toàn (tuyệt đối không chứa raw URLs)
    await logAdminAction(db, {
      adminUserId,
      action: "blindbox.import",
      resourceType: "product",
      resourceId: productId,
      details: {
        batch_id: batchId,
        total_lines: parsed.allLines.length,
        valid_count: parsed.validLines.length,
        added_count: itemsToInsert.length,
        duplicate_count: totalDuplicates,
        invalid_count: totalInvalid,
        allow_duplicates: Boolean(allowDuplicates),
      },
    });

    const stats = await BlindBoxRepository.getInventoryStats(db, productId);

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
      invalid_count: totalInvalid,
      allow_duplicates: Boolean(allowDuplicates),
      available_stock: stats.available,
      newAvailableStock: stats.available,
      availableStock: stats.available,
      stats,
    };
  }

  /**
   * Lấy thống kê kho và danh sách an toàn các link Túi mù.
   */
  static async getProductBlindboxDetails(db, productId, options = {}) {
    await this.assertBlindBoxProduct(db, productId);

    const [stats, itemsResult, batchesResult] = await Promise.all([
      BlindBoxRepository.getInventoryStats(db, productId),
      BlindBoxRepository.listItemsSafe(db, productId, options),
      BlindBoxRepository.listImportBatches(db, productId, { page: 1, limit: 10 }),
    ]);

    return {
      stats,
      items: itemsResult.items,
      items_total: itemsResult.total,
      items_page: itemsResult.page,
      items_totalPages: itemsResult.totalPages,
      recent_batches: batchesResult.batches,
    };
  }

  /**
   * Vô hiệu hóa một danh sách link available.
   */
  static async voidItems(db, { productId, itemIds, reason, adminUserId }) {
    await this.assertBlindBoxProduct(db, productId);

    if (!Array.isArray(itemIds) || itemIds.length === 0) {
      throw new ValidationError("Vui lòng cung cấp danh sách ID link cần vô hiệu hóa.");
    }

    const changed = await BlindBoxRepository.voidItems(db, productId, itemIds, reason);

    await logAdminAction(db, {
      adminUserId,
      action: "blindbox.void",
      resourceType: "product",
      resourceId: productId,
      details: {
        items_count: itemIds.length,
        voided_count: changed,
        reason: reason || "Admin vô hiệu hóa",
      },
    });

    const stats = await BlindBoxRepository.getInventoryStats(db, productId);
    return {
      voided_count: changed,
      stats,
    };
  }
}

export const BlindboxService = AdminBlindBoxService;
export const BlindBoxService = AdminBlindBoxService;
