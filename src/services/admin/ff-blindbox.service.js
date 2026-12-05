/**
 * Admin Service for ZevX FF Mystery Vault (Free Fire Blind Box Management).
 *
 * Tiêu chuẩn bảo mật:
 * - RBAC nghiêm ngặt: Phê duyệt compliance chỉ dành cho Super Admin.
 * - Mã hóa AES-256-GCM qua InventoryCryptoService cho toàn bộ dữ liệu tài khoản game.
 * - Nhận diện trùng lặp qua HMAC-SHA-256 fingerprint.
 * - Tuyệt đối không echo mật khẩu hay raw credentials trong response hoặc audit log.
 * - Ghi nhận Admin Audit Log cho mọi thay đổi trạng thái quan trọng.
 */

import { FFBlindboxRepository } from "../../db/ff-blindbox.repository.js";
import { parseAndValidateJsonlAccounts } from "../../lib/ff-blindbox-validator.js";
import { InventoryCryptoService } from "../inventory-crypto.service.js";
import { recordAdminAudit } from "../../lib/audit.js";
import { generateId } from "../../lib/crypto.js";
import {
  ValidationError,
  NotFoundError,
  ForbiddenError,
  ConflictError,
  mapDatabaseFailure,
} from "../../lib/errors.js";

export class AdminFFBlindboxService {
  // ===========================================================================
  // 1. OVERVIEW & METRICS
  // ===========================================================================

  static async getOverview(db) {
    return await FFBlindboxRepository.getOverviewStats(db);
  }

  // ===========================================================================
  // 2. POOL MANAGEMENT
  // ===========================================================================

  static async listPools(db, query = {}) {
    return await FFBlindboxRepository.listPools(db, query);
  }

  static async getPoolDetail(db, poolId) {
    const pool = await FFBlindboxRepository.getPoolById(db, poolId);
    if (!pool) {
      throw new NotFoundError(`Không tìm thấy nhóm kho tài khoản Free Fire '${poolId}'.`);
    }
    const stats = await FFBlindboxRepository.getPoolStats(db, poolId);
    return {
      pool,
      stats,
    };
  }

  static async createPool(db, { name, description, status }, actor) {
    const cleanName = String(name || "").trim();
    if (!cleanName) {
      throw new ValidationError("Tên nhóm kho tài khoản không được để trống.", { field: "name" });
    }

    const pool = await FFBlindboxRepository.createPool(db, {
      name: cleanName,
      description: description ? String(description).trim() : null,
      status: status === "active" ? "active" : "draft",
      createdBy: actor?.id || null,
    });

    await recordAdminAudit(db, {
      userId: actor?.id,
      action: "ff_blindbox_pool_create",
      targetType: "ff_blindbox_pool",
      targetId: pool.id,
      details: { name: pool.name, status: pool.status },
    });

    return pool;
  }

  static async updatePool(db, poolId, { name, description, status }, actor) {
    const existing = await FFBlindboxRepository.getPoolById(db, poolId);
    if (!existing) {
      throw new NotFoundError(`Không tìm thấy nhóm kho tài khoản Free Fire '${poolId}'.`);
    }

    const updated = await FFBlindboxRepository.updatePool(db, poolId, {
      name: name ? String(name).trim() : undefined,
      description: description !== undefined ? String(description).trim() : undefined,
      status: status && ["draft", "active", "paused"].includes(status) ? status : undefined,
    });

    await recordAdminAudit(db, {
      userId: actor?.id,
      action: "ff_blindbox_pool_update",
      targetType: "ff_blindbox_pool",
      targetId: poolId,
      details: { name: updated.name, status: updated.status },
    });

    return updated;
  }

  /**
   * Phê duyệt trạng thái Compliance Gate cho nhóm kho.
   * BẮT BUỘC VAI TRÒ SUPER ADMIN.
   */
  static async updatePoolCompliance(db, poolId, { compliance_status, authorization_reference }, actor) {
    if (!actor || actor.role !== "super_admin") {
      throw new ForbiddenError(
        "Chỉ Quản trị viên cấp cao nhất (Super Admin) mới có thẩm quyền phê duyệt trạng thái tuân thủ (Compliance Gate).",
        "COMPLIANCE_APPROVAL_DENIED"
      );
    }

    const cleanStatus = String(compliance_status || "").trim().toLowerCase();
    if (!["approved", "rejected", "unverified"].includes(cleanStatus)) {
      throw new ValidationError("Trạng thái tuân thủ không hợp lệ. Cho phép: unverified, approved, rejected.", {
        field: "compliance_status",
      });
    }

    const cleanRef = authorization_reference ? String(authorization_reference).trim() : null;
    if (cleanStatus === "approved" && (!cleanRef || cleanRef.length < 5)) {
      throw new ValidationError(
        "Bắt buộc cung cấp mã tham chiếu văn bản ủy quyền / hợp đồng phân phối hợp lệ khi phê duyệt (tối thiểu 5 ký tự).",
        { field: "authorization_reference" }
      );
    }

    const updated = await FFBlindboxRepository.updatePoolCompliance(db, poolId, {
      compliance_status: cleanStatus,
      authorization_reference: cleanRef,
      approved_by: cleanStatus === "approved" ? actor.id : null,
    });

    await recordAdminAudit(db, {
      userId: actor.id,
      action: "ff_blindbox_compliance_update",
      targetType: "ff_blindbox_pool",
      targetId: poolId,
      details: {
        compliance_status: cleanStatus,
        authorization_reference: cleanRef,
        approved_by: actor.id,
      },
    });

    return updated;
  }

  static async deletePool(db, poolId, actor) {
    const stats = await FFBlindboxRepository.getPoolStats(db, poolId);
    if (stats.total_accounts > 0) {
      throw new ConflictError("Không thể xóa nhóm kho đang chứa tài khoản. Vui lòng chuyển trạng thái sang tạm dừng (paused).");
    }

    await FFBlindboxRepository.deletePool(db, poolId);

    await recordAdminAudit(db, {
      userId: actor?.id,
      action: "ff_blindbox_pool_delete",
      targetType: "ff_blindbox_pool",
      targetId: poolId,
      details: { poolId },
    });

    return { success: true };
  }

  // ===========================================================================
  // 3. PRODUCT CONFIGURATION
  // ===========================================================================

  static async getProductConfig(db, productId) {
    return await FFBlindboxRepository.getProductConfig(db, productId);
  }

  static async updateProductConfig(db, productId, { poolId, enabled }, actor) {
    const product = await db.prepare("SELECT id, name FROM products WHERE id = ?;").bind(productId).first();
    if (!product) {
      throw new NotFoundError(`Không tìm thấy sản phẩm '${productId}'.`);
    }

    const pool = await FFBlindboxRepository.getPoolById(db, poolId);
    if (!pool) {
      throw new NotFoundError(`Không tìm thấy nhóm kho tài khoản Free Fire '${poolId}'.`);
    }

    const config = await FFBlindboxRepository.upsertProductConfig(db, {
      productId,
      poolId,
      enabled: enabled ? 1 : 0,
      createdBy: actor?.id,
    });

    await recordAdminAudit(db, {
      userId: actor?.id,
      action: "ff_blindbox_product_config",
      targetType: "product",
      targetId: productId,
      details: { poolId, enabled: config.enabled },
    });

    return config;
  }

  // ===========================================================================
  // 4. BULK IMPORT & PREVIEW
  // ===========================================================================

  /**
   * Xem trước dữ liệu import JSONL: Validate cú pháp, schema, credentials an toàn & phát hiện trùng lặp.
   */
  static async previewImport(db, poolId, rawJsonlText, env) {
    const pool = await FFBlindboxRepository.getPoolById(db, poolId);
    if (!pool) {
      throw new NotFoundError(`Không tìm thấy nhóm kho tài khoản Free Fire '${poolId}'.`);
    }

    const { totalLines, validItems, errors } = parseAndValidateJsonlAccounts(rawJsonlText, 500);

    const duplicateItems = [];
    const readyItems = [];
    const seenFingerprintsInBatch = new Set();

    for (const item of validItems) {
      const payloadString = JSON.stringify(item.credentials);
      const fingerprint = await InventoryCryptoService.computeFingerprint(payloadString, env);

      if (seenFingerprintsInBatch.has(fingerprint)) {
        duplicateItems.push({
          line: item.lineNumber,
          reason: "Tài khoản bị trùng lặp ngay trong danh sách gửi lên.",
          rarity_tier: item.rarity_tier,
        });
        continue;
      }
      seenFingerprintsInBatch.add(fingerprint);

      const existingAccount = await FFBlindboxRepository.findAccountByFingerprint(db, poolId, fingerprint);
      if (existingAccount) {
        duplicateItems.push({
          line: item.lineNumber,
          reason: `Tài khoản đã tồn tại trong nhóm kho này (Mã: ${existingAccount.id}, Trạng thái: ${existingAccount.status}).`,
          rarity_tier: item.rarity_tier,
        });
        continue;
      }

      readyItems.push({
        line: item.lineNumber,
        rarity_tier: item.rarity_tier,
        weight: item.weight,
        public_metadata: item.public_metadata,
        masked_id: item.credentials?.account_id ? `${String(item.credentials.account_id).slice(0, 3)}***` : "UID***",
      });
    }

    return {
      poolId,
      poolName: pool.name,
      totalLines,
      validCount: readyItems.length,
      duplicateCount: duplicateItems.length,
      invalidCount: errors.length,
      duplicates: duplicateItems.slice(0, 20),
      errors: errors.slice(0, 20),
      previewItems: readyItems.slice(0, 10),
    };
  }

  /**
   * Thực hiện nhập tài khoản hàng loạt theo chuẩn bảo mật AES-256-GCM.
   */
  static async importAccounts(db, poolId, { rawJsonlText, idempotencyKey }, actor, env) {
    const pool = await FFBlindboxRepository.getPoolById(db, poolId);
    if (!pool) {
      throw new NotFoundError(`Không tìm thấy nhóm kho tài khoản Free Fire '${poolId}'.`);
    }

    // 1. Kiểm tra Idempotency
    if (idempotencyKey) {
      const existingBatch = await FFBlindboxRepository.findImportBatchByIdempotencyKey(db, idempotencyKey);
      if (existingBatch && existingBatch.status === "completed") {
        return {
          idempotentReplay: true,
          batch: existingBatch,
        };
      }
    }

    const { totalLines, validItems, errors } = parseAndValidateJsonlAccounts(rawJsonlText, 500);

    const batch = await FFBlindboxRepository.createImportBatch(db, {
      poolId,
      importedBy: actor?.id,
      idempotencyKey: idempotencyKey || null,
      totalLines,
    });

    const insertedAccountIds = [];
    let duplicateCount = 0;
    const seenFingerprintsInBatch = new Set();
    const insertStatements = [];

    const now = new Date().toISOString();

    for (const item of validItems) {
      const payloadString = JSON.stringify(item.credentials);
      const fingerprint = await InventoryCryptoService.computeFingerprint(payloadString, env);

      if (seenFingerprintsInBatch.has(fingerprint)) {
        duplicateCount++;
        continue;
      }
      seenFingerprintsInBatch.add(fingerprint);

      const existingAccount = await FFBlindboxRepository.findAccountByFingerprint(db, poolId, fingerprint);
      if (existingAccount) {
        duplicateCount++;
        continue;
      }

      // Mã hóa AES-256-GCM với IV 12-byte ngẫu nhiên
      const encrypted = await InventoryCryptoService.encryptPayload(payloadString, env);
      const accountId = generateId("ffa_");

      insertStatements.push(
        db.prepare(`
          INSERT INTO ff_blindbox_accounts (
            id, pool_id, payload_ciphertext, payload_iv, payload_fingerprint, payload_version,
            rarity_tier, weight, public_metadata_json, status, import_batch_id, imported_by,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, 'available', ?, ?, ?, ?);
        `).bind(
          accountId,
          poolId,
          encrypted.ciphertext,
          encrypted.iv,
          encrypted.fingerprint,
          item.rarity_tier,
          item.weight,
          JSON.stringify(item.public_metadata || {}),
          batch.id,
          actor?.id || null,
          now,
          now
        )
      );

      insertedAccountIds.push(accountId);
    }

    // Thực thi theo batch nhỏ (mỗi batch tối đa 50 câu lệnh để bảo đảm an toàn D1)
    const chunkSize = 50;
    for (let i = 0; i < insertStatements.length; i += chunkSize) {
      const chunk = insertStatements.slice(i, i + chunkSize);
      await db.batch(chunk);
    }

    const finalBatch = await FFBlindboxRepository.updateImportBatch(db, batch.id, {
      status: "completed",
      validCount: validItems.length,
      addedCount: insertedAccountIds.length,
      duplicateCount,
      invalidCount: errors.length,
    });

    await recordAdminAudit(db, {
      userId: actor?.id,
      action: "ff_blindbox_import",
      targetType: "ff_blindbox_import_batch",
      targetId: batch.id,
      details: {
        poolId,
        addedCount: insertedAccountIds.length,
        duplicateCount,
        invalidCount: errors.length,
      },
    });

    return {
      batch: finalBatch,
      validCount: validItems.length,
      addedCount: insertedAccountIds.length,
      duplicateCount,
      invalidCount: errors.length,
    };
  }

  // ===========================================================================
  // 5. ACCOUNT INVENTORY MANAGEMENT
  // ===========================================================================

  static async listAccounts(db, poolId, query = {}) {
    const [accounts, total] = await Promise.all([
      FFBlindboxRepository.listAccounts(db, poolId, query),
      FFBlindboxRepository.countAccounts(db, poolId, query),
    ]);

    // Parse public_metadata_json an toàn
    const safeAccounts = accounts.map((a) => {
      let meta = {};
      try {
        meta = a.public_metadata_json ? JSON.parse(a.public_metadata_json) : {};
      } catch {}
      return {
        ...a,
        public_metadata: meta,
      };
    });

    return {
      items: safeAccounts,
      total,
      limit: Number(query.limit) || 50,
      offset: Number(query.offset) || 0,
    };
  }

  static async quarantineAccount(db, accountId, reason, actor) {
    const account = await FFBlindboxRepository.getAccountById(db, accountId);
    if (!account) {
      throw new NotFoundError(`Không tìm thấy tài khoản '${accountId}'.`);
    }
    if (account.status === "delivered") {
      throw new ConflictError("Không thể cách ly tài khoản đã bàn giao cho khách hàng.");
    }

    await FFBlindboxRepository.quarantineAccount(db, accountId, reason, actor?.id);

    await recordAdminAudit(db, {
      userId: actor?.id,
      action: "ff_blindbox_account_quarantine",
      targetType: "ff_blindbox_account",
      targetId: accountId,
      details: { reason: reason || "Quarantine by admin" },
    });

    return { success: true };
  }

  static async voidAccount(db, accountId, reason, actor) {
    const account = await FFBlindboxRepository.getAccountById(db, accountId);
    if (!account) {
      throw new NotFoundError(`Không tìm thấy tài khoản '${accountId}'.`);
    }
    if (account.status === "delivered") {
      throw new ConflictError("Không thể hủy bỏ (void) tài khoản đã bàn giao cho khách hàng.");
    }

    await FFBlindboxRepository.voidAccount(db, accountId, reason, actor?.id);

    await recordAdminAudit(db, {
      userId: actor?.id,
      action: "ff_blindbox_account_void",
      targetType: "ff_blindbox_account",
      targetId: accountId,
      details: { reason: reason || "Voided by admin" },
    });

    return { success: true };
  }

  // ===========================================================================
  // 6. BATCHES & DELIVERIES
  // ===========================================================================

  static async listBatches(db, poolId, query = {}) {
    return await FFBlindboxRepository.listImportBatches(db, poolId, query);
  }

  static async listDeliveries(db, query = {}) {
    return await FFBlindboxRepository.listDeliveries(db, query);
  }

  static async cleanupExpiredHolds(db, actor) {
    const res = await FFBlindboxRepository.cleanupExpiredHolds(db);
    return {
      success: true,
      changes: res?.meta?.changes || 0,
    };
  }
}

export { AdminFFBlindboxService as AdminFFBlindBoxService };
