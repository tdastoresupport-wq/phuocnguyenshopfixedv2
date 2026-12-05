/**
 * Repository thao tác với bảng product_key_inventory và product_key_import_batches trong Cloudflare D1.
 *
 * Mọi thao tác dùng prepared statements và tham số an toàn.
 * Tuyệt đối không trả ciphertext hoặc raw key trong các hàm danh sách và thống kê.
 */

import { generateId } from "../lib/crypto.js";
import { mapDatabaseFailure } from "../lib/errors.js";

export class KeyInventoryRepository {
  /**
   * Lấy thống kê số lượng key theo từng trạng thái thực tế trong D1.
   */
  static async getInventoryStats(db, productId) {
    try {
      const row = await db.prepare(`
        SELECT
          COUNT(*) AS total,
          COALESCE(SUM(CASE WHEN status = 'available' THEN 1 ELSE 0 END), 0) AS available,
          COALESCE(SUM(CASE WHEN status = 'reserved' THEN 1 ELSE 0 END), 0) AS reserved,
          COALESCE(SUM(CASE WHEN status = 'delivered' THEN 1 ELSE 0 END), 0) AS delivered,
          COALESCE(SUM(CASE WHEN status = 'void' THEN 1 ELSE 0 END), 0) AS void_count
        FROM product_key_inventory
        WHERE product_id = ?;
      `).bind(productId).first();

      return {
        total: Number(row?.total || 0),
        available: Number(row?.available || 0),
        available_stock: Number(row?.available || 0),
        availableStock: Number(row?.available || 0),
        reserved: Number(row?.reserved || 0),
        delivered: Number(row?.delivered || 0),
        void: Number(row?.void_count || 0),
      };
    } catch (err) {
      throw mapDatabaseFailure(err, "Không thể tải thống kê kho License Key.");
    }
  }

  /**
   * Đồng bộ trường products.stock_quantity và status với số key available thực tế.
   */
  static async syncProductStock(db, productId) {
    const now = new Date().toISOString();
    try {
      const stats = await this.getInventoryStats(db, productId);
      const availableCount = stats.available;

      await db.prepare(`
        UPDATE products
        SET stock_quantity = ?,
            status = CASE
              WHEN ? = 0 AND status = 'active' THEN 'out_of_stock'
              WHEN ? > 0 AND status = 'out_of_stock' THEN 'active'
              ELSE status
            END,
            updated_at = ?
        WHERE id = ?;
      `).bind(availableCount, availableCount, availableCount, now, productId).run();

      return availableCount;
    } catch (err) {
      throw mapDatabaseFailure(err, "Không thể đồng bộ tồn kho sản phẩm từ kho License Key.");
    }
  }

  /**
   * Kiểm tra danh sách fingerprints đã tồn tại cho sản phẩm này trong D1 hay chưa.
   * @param {D1Database} db
   * @param {string} productId
   * @param {string[]} fingerprints
   * @returns {Promise<Set<string>>}
   */
  static async findExistingFingerprints(db, productId, fingerprints) {
    const existingSet = new Set();
    if (!fingerprints || fingerprints.length === 0) return existingSet;

    try {
      // Chunking để tránh vượt quá giới hạn D1 bind parameters (100 params mỗi câu)
      const chunkSize = 80;
      for (let i = 0; i < fingerprints.length; i += chunkSize) {
        const chunk = fingerprints.slice(i, i + chunkSize);
        const placeholders = chunk.map(() => "?").join(", ");
        const res = await db.prepare(
          `SELECT key_fingerprint FROM product_key_inventory WHERE product_id = ? AND key_fingerprint IN (${placeholders});`
        ).bind(productId, ...chunk).all();

        for (const r of (res?.results || [])) {
          if (r.key_fingerprint) existingSet.add(r.key_fingerprint);
        }
      }
      return existingSet;
    } catch (err) {
      throw mapDatabaseFailure(err, "Không thể kiểm tra trùng lặp khóa trong cơ sở dữ liệu.");
    }
  }

  /**
   * Tìm import batch theo idempotency key.
   */
  static async findBatchByIdempotencyKey(db, idempotencyKey) {
    if (!idempotencyKey) return null;
    try {
      return await db.prepare(
        "SELECT * FROM product_key_import_batches WHERE idempotency_key = ?;"
      ).bind(idempotencyKey).first();
    } catch (err) {
      throw mapDatabaseFailure(err, "Không thể kiểm tra lịch sử đợt nhập.");
    }
  }

  /**
   * Lưu đợt nhập key hàng loạt nguyên tử: ghi từng key vào inventory, tạo batch log, và sync stock.
   */
  static async insertImportBatch(db, {
    batchId,
    productId,
    importedBy,
    totalLines,
    validCount,
    addedCount,
    duplicateCount,
    invalidCount,
    idempotencyKey,
    itemsToInsert,
  }) {
    const now = new Date().toISOString();

    // 1. Khởi tạo bản ghi batch với trạng thái pending để theo dõi tiến trình
    try {
      if (idempotencyKey) {
        await db.prepare(
          "DELETE FROM product_key_import_batches WHERE idempotency_key = ? AND status = 'failed';"
        ).bind(idempotencyKey).run();
      }

      await db.prepare(`
        INSERT INTO product_key_import_batches (
          id, product_id, imported_by, status, failure_reason, total_lines, valid_count, added_count,
          duplicate_count, invalid_count, idempotency_key, created_at
        )
        VALUES (?, ?, ?, 'pending', NULL, ?, ?, 0, ?, ?, ?, ?);
      `).bind(
        batchId,
        productId,
        importedBy,
        totalLines,
        validCount,
        duplicateCount,
        invalidCount,
        idempotencyKey || null,
        now
      ).run();
    } catch (err) {
      throw mapDatabaseFailure(err, "Không thể khởi tạo phiên nhập kho License Key.");
    }

    // 2. Chèn từng key theo chunk
    let actualInsertedCount = 0;
    try {
      const batchChunkSize = 40;
      for (let i = 0; i < itemsToInsert.length; i += batchChunkSize) {
        const slice = itemsToInsert.slice(i, i + batchChunkSize);
        const stmts = slice.map((item) =>
          db.prepare(`
            INSERT INTO product_key_inventory (
              id, product_id, key_ciphertext, key_iv, key_fingerprint,
              status, import_batch_id, imported_by, created_at, updated_at
            )
            VALUES (?, ?, ?, ?, ?, 'available', ?, ?, ?, ?);
          `).bind(
            item.id,
            productId,
            item.ciphertext,
            item.iv,
            item.fingerprint,
            batchId,
            importedBy,
            now,
            now
          )
        );

        await db.batch(stmts);
        actualInsertedCount += slice.length;
      }

      // 3. Toàn bộ chunk thành công -> Cập nhật batch hoàn tất
      await db.prepare(`
        UPDATE product_key_import_batches
        SET status = 'completed',
            added_count = ?
        WHERE id = ?;
      `).bind(actualInsertedCount, batchId).run();

      // 4. Đồng bộ tồn kho chính xác
      await this.syncProductStock(db, productId);
    } catch (err) {
      // Xử lý fail-safe khi một chunk gặp lỗi: ghi nhận số lượng thực tế đã nạp và đồng bộ lại stock
      try {
        await db.prepare(`
          UPDATE product_key_import_batches
          SET status = 'failed',
              added_count = ?,
              failure_reason = ?
          WHERE id = ?;
        `).bind(actualInsertedCount, String(err?.message || "Import chunk failed"), batchId).run();
        await this.syncProductStock(db, productId);
      } catch (cleanupErr) {
        console.error("Lỗi đồng bộ cứu hộ kho key:", cleanupErr);
      }
      throw mapDatabaseFailure(err, "Không thể lưu đợt nhập License Key vào cơ sở dữ liệu.");
    }
  }

  /**
   * Lấy danh sách an toàn các key (chỉ ID, status, timestamps; không chứa ciphertext).
   */
  static async listKeysSafe(db, productId, options = {}) {
    const page = Math.max(1, parseInt(options.page || "1", 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(options.limit || "20", 10) || 20));
    const offset = (page - 1) * limit;

    const where = ["product_id = ?"];
    const params = [productId];

    if (options.status && options.status !== "all") {
      where.push("status = ?");
      params.push(options.status);
    }

    const whereSql = `WHERE ${where.join(" AND ")}`;

    try {
      const countRow = await db.prepare(`SELECT COUNT(*) AS total FROM product_key_inventory ${whereSql};`).bind(...params).first();
      const total = Number(countRow?.total || 0);

      const rows = await db.prepare(`
        SELECT id, product_id, status, order_id, order_item_id, import_batch_id, reserved_at, delivered_at, created_at, updated_at
        FROM product_key_inventory
        ${whereSql}
        ORDER BY created_at DESC, id DESC
        LIMIT ? OFFSET ?;
      `).bind(...params, limit, offset).all();

      return {
        items: rows?.results || [],
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      };
    } catch (err) {
      throw mapDatabaseFailure(err, "Không thể tải danh sách khóa.");
    }
  }

  /**
   * Lấy lịch sử các đợt nhập batch.
   */
  static async listImportBatches(db, productId, options = {}) {
    const page = Math.max(1, parseInt(options.page || "1", 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(options.limit || "10", 10) || 10));
    const offset = (page - 1) * limit;

    try {
      const countRow = await db.prepare(
        "SELECT COUNT(*) AS total FROM product_key_import_batches WHERE product_id = ?;"
      ).bind(productId).first();
      const total = Number(countRow?.total || 0);

      const rows = await db.prepare(`
        SELECT b.*, u.email AS imported_by_email, u.full_name AS imported_by_name
        FROM product_key_import_batches b
        LEFT JOIN users u ON b.imported_by = u.id
        WHERE b.product_id = ?
        ORDER BY b.created_at DESC
        LIMIT ? OFFSET ?;
      `).bind(productId, limit, offset).all();

      return {
        batches: rows?.results || [],
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      };
    } catch (err) {
      throw mapDatabaseFailure(err, "Không thể tải lịch sử đợt nhập License Key.");
    }
  }

  /**
   * Vô hiệu hóa một danh sách key (chỉ cho phép key đang available).
   */
  static async voidKeys(db, productId, keyIds, reason) {
    if (!Array.isArray(keyIds) || keyIds.length === 0) return 0;
    const now = new Date().toISOString();

    try {
      const placeholders = keyIds.map(() => "?").join(", ");
      const res = await db.prepare(`
        UPDATE product_key_inventory
        SET status = 'void',
            updated_at = ?
        WHERE product_id = ?
          AND id IN (${placeholders})
          AND status = 'available';
      `).bind(now, productId, ...keyIds).run();

      await this.syncProductStock(db, productId);
      return res?.meta?.changes || 0;
    } catch (err) {
      throw mapDatabaseFailure(err, "Không thể vô hiệu hóa License Key.");
    }
  }
}
