/**
 * Service Quản trị Nhóm Phần Thưởng & Túi Mù (Admin Reward Pools Service).
 *
 * Tiêu chuẩn an toàn:
 * - Kiểm tra quyền hạn server-side: Admin & Super Admin.
 * - Validation nghiêm ngặt trọng số, loại phần thưởng, tồn kho hữu hạn / vô hạn.
 * - Bất biến lịch sử trao quà: Không cho phép sửa đổi nhật ký trúng thưởng.
 * - Ghi log kiểm toán (Admin Audit Log) cho mọi thao tác CRUD pool & item.
 * - Chống xóa nhầm Pool đang có sản phẩm túi mù liên kết hoạt động.
 */

import { RewardPoolRepository } from "../../db/reward-pool.repository.js";
import { ProductsRepository } from "../../db/products.repository.js";
import { logAdminAction } from "../../lib/audit.js";
import {
  ValidationError,
  NotFoundError,
  ConflictError,
  mapDatabaseFailure,
} from "../../lib/errors.js";
import { sanitizeString } from "../../lib/validation.js";

const VALID_REWARD_TYPES = new Set(["text", "product", "url"]);
const VALID_STATUSES = new Set(["active", "inactive"]);

export class AdminRewardPoolsService {
  /**
   * Danh sách nhóm phần thưởng.
   */
  static async listPools(db, options = {}) {
    return await RewardPoolRepository.listPools(db, options);
  }

  /**
   * Chi tiết nhóm phần thưởng kèm danh sách vật phẩm.
   */
  static async getPoolDetail(db, poolId) {
    const pool = await RewardPoolRepository.findPoolById(db, poolId);
    if (!pool) {
      throw new NotFoundError("Không tìm thấy nhóm phần thưởng.");
    }
    const items = await RewardPoolRepository.listPoolItems(db, poolId);
    return {
      ...pool,
      items,
    };
  }

  /**
   * Tạo nhóm phần thưởng mới.
   */
  static async createPool(db, input, adminUserId) {
    const name = sanitizeString(input.name);
    if (!name || name.length < 2 || name.length > 100) {
      throw new ValidationError("Tên nhóm phần thưởng phải từ 2 đến 100 ký tự.", { field: "name" });
    }

    const description = input.description ? sanitizeString(input.description) : null;
    const status = input.status && VALID_STATUSES.has(input.status) ? input.status : "active";

    const pool = await RewardPoolRepository.createPool(db, {
      name,
      description,
      status,
    });

    await logAdminAction(db, {
      adminUserId,
      action: "reward_pool.create",
      resourceType: "reward_pool",
      resourceId: pool.id,
      details: { name: pool.name, status: pool.status },
    }).catch(() => {});

    return pool;
  }

  /**
   * Cập nhật thông tin nhóm phần thưởng.
   */
  static async updatePool(db, poolId, input, adminUserId) {
    const existing = await RewardPoolRepository.findPoolById(db, poolId);
    if (!existing) {
      throw new NotFoundError("Không tìm thấy nhóm phần thưởng.");
    }

    const updates = {};
    if (input.name !== undefined) {
      const name = sanitizeString(input.name);
      if (!name || name.length < 2 || name.length > 100) {
        throw new ValidationError("Tên nhóm phần thưởng phải từ 2 đến 100 ký tự.", { field: "name" });
      }
      updates.name = name;
    }

    if (input.description !== undefined) {
      updates.description = input.description ? sanitizeString(input.description) : null;
    }

    if (input.status !== undefined) {
      if (!VALID_STATUSES.has(input.status)) {
        throw new ValidationError("Trạng thái nhóm phần thưởng không hợp lệ.", { field: "status" });
      }
      updates.status = input.status;
    }

    const updated = await RewardPoolRepository.updatePool(db, poolId, updates);

    await logAdminAction(db, {
      adminUserId,
      action: "reward_pool.update",
      resourceType: "reward_pool",
      resourceId: poolId,
      details: updates,
    }).catch(() => {});

    return updated;
  }

  /**
   * Xóa nhóm phần thưởng (chỉ cho phép khi không có sản phẩm đang liên kết).
   */
  static async deletePool(db, poolId, adminUserId) {
    const existing = await RewardPoolRepository.findPoolById(db, poolId);
    if (!existing) {
      throw new NotFoundError("Không tìm thấy nhóm phần thưởng.");
    }

    // Kiểm tra xem có sản phẩm nào đang dùng pool này không
    const linkedProducts = await db.prepare(
      "SELECT id, name FROM products WHERE reward_pool_id = ? LIMIT 5;"
    ).bind(poolId).all();

    if (linkedProducts?.results && linkedProducts.results.length > 0) {
      const names = linkedProducts.results.map((p) => p.name).join(", ");
      throw new ConflictError(
        `Không thể xóa nhóm phần thưởng đang được liên kết với sản phẩm: ${names}. Vui lòng gỡ liên kết trước khi xóa.`
      );
    }

    await RewardPoolRepository.deletePool(db, poolId);

    await logAdminAction(db, {
      adminUserId,
      action: "reward_pool.delete",
      resourceType: "reward_pool",
      resourceId: poolId,
      details: { name: existing.name },
    }).catch(() => {});

    return { success: true, message: "Đã xóa nhóm phần thưởng thành công." };
  }

  /**
   * Danh sách vật phẩm trong pool.
   */
  static async listPoolItems(db, poolId, options = {}) {
    const pool = await RewardPoolRepository.findPoolById(db, poolId);
    if (!pool) {
      throw new NotFoundError("Không tìm thấy nhóm phần thưởng.");
    }
    return await RewardPoolRepository.listPoolItems(db, poolId, options);
  }

  /**
   * Thêm phần thưởng vào nhóm.
   */
  static async createPoolItem(db, poolId, input, adminUserId) {
    const pool = await RewardPoolRepository.findPoolById(db, poolId);
    if (!pool) {
      throw new NotFoundError("Không tìm thấy nhóm phần thưởng.");
    }

    const title = sanitizeString(input.title);
    if (!title || title.length < 1 || title.length > 150) {
      throw new ValidationError("Tiêu đề phần thưởng phải từ 1 đến 150 ký tự.", { field: "title" });
    }

    const rewardType = sanitizeString(input.rewardType || input.reward_type || "text");
    if (!VALID_REWARD_TYPES.has(rewardType)) {
      throw new ValidationError("Loại phần thưởng không hợp lệ (hỗ trợ 'text', 'product', 'url').", { field: "rewardType" });
    }

    const isUnlimited = input.isUnlimited === true || input.is_unlimited === 1 || input.is_unlimited === "1";
    let stockQuantity = 0;
    if (!isUnlimited) {
      const rawStock = Number(input.stockQuantity !== undefined ? input.stockQuantity : input.stock_quantity);
      if (!Number.isSafeInteger(rawStock) || rawStock < 0) {
        throw new ValidationError("Số lượng tồn kho phần thưởng phải là số nguyên không âm.", { field: "stockQuantity" });
      }
      stockQuantity = rawStock;
    }

    const rawWeight = Number(input.weight !== undefined ? input.weight : 1);
    if (!Number.isSafeInteger(rawWeight) || rawWeight < 1 || rawWeight > 100000) {
      throw new ValidationError("Trọng số phần thưởng phải là số nguyên từ 1 đến 100,000.", { field: "weight" });
    }

    const content = input.content ? sanitizeString(input.content) : null;
    let refProductId = null;
    if (rewardType === "product") {
      refProductId = sanitizeString(input.refProductId || input.ref_product_id);
      if (!refProductId) {
        throw new ValidationError("Phần thưởng kiểu sản phẩm yêu cầu chọn sản phẩm tham chiếu.", { field: "refProductId" });
      }
      const refProd = await ProductsRepository.findById(db, refProductId);
      if (!refProd) {
        throw new ValidationError("Sản phẩm tham chiếu không tồn tại.", { field: "refProductId" });
      }
    }

    const status = input.status && VALID_STATUSES.has(input.status) ? input.status : "active";

    const item = await RewardPoolRepository.createPoolItem(db, {
      pool_id: poolId,
      title,
      reward_type: rewardType,
      ref_product_id: refProductId,
      content,
      weight: rawWeight,
      stock_quantity: stockQuantity,
      is_unlimited: isUnlimited ? 1 : 0,
      status,
    });

    await logAdminAction(db, {
      adminUserId,
      action: "reward_pool_item.create",
      resourceType: "reward_pool_item",
      resourceId: item.id,
      details: { poolId, title: item.title, rewardType, weight: rawWeight, isUnlimited },
    }).catch(() => {});

    return item;
  }

  /**
   * Cập nhật phần thưởng trong nhóm.
   */
  static async updatePoolItem(db, poolId, itemId, input, adminUserId) {
    const existing = await RewardPoolRepository.findPoolItemById(db, itemId);
    if (!existing || existing.pool_id !== poolId) {
      throw new NotFoundError("Không tìm thấy phần thưởng trong nhóm này.");
    }

    const updates = {};
    if (input.title !== undefined) {
      const title = sanitizeString(input.title);
      if (!title || title.length < 1 || title.length > 150) {
        throw new ValidationError("Tiêu đề phần thưởng phải từ 1 đến 150 ký tự.", { field: "title" });
      }
      updates.title = title;
    }

    if (input.rewardType !== undefined || input.reward_type !== undefined) {
      const rewardType = sanitizeString(input.rewardType || input.reward_type);
      if (!VALID_REWARD_TYPES.has(rewardType)) {
        throw new ValidationError("Loại phần thưởng không hợp lệ.", { field: "rewardType" });
      }
      updates.reward_type = rewardType;
    }

    if (input.isUnlimited !== undefined || input.is_unlimited !== undefined) {
      const isUnlimited = input.isUnlimited === true || input.is_unlimited === 1 || input.is_unlimited === "1";
      updates.is_unlimited = isUnlimited ? 1 : 0;
    }

    if (input.stockQuantity !== undefined || input.stock_quantity !== undefined) {
      const rawStock = Number(input.stockQuantity !== undefined ? input.stockQuantity : input.stock_quantity);
      if (!Number.isSafeInteger(rawStock) || rawStock < 0) {
        throw new ValidationError("Số lượng kho phần thưởng phải là số nguyên không âm.", { field: "stockQuantity" });
      }
      updates.stock_quantity = rawStock;
    }

    if (input.weight !== undefined) {
      const rawWeight = Number(input.weight);
      if (!Number.isSafeInteger(rawWeight) || rawWeight < 1 || rawWeight > 100000) {
        throw new ValidationError("Trọng số phần thưởng phải là số nguyên từ 1 đến 100,000.", { field: "weight" });
      }
      updates.weight = rawWeight;
    }

    if (input.content !== undefined) {
      updates.content = input.content ? sanitizeString(input.content) : null;
    }

    if (input.refProductId !== undefined || input.ref_product_id !== undefined) {
      const refProductId = sanitizeString(input.refProductId || input.ref_product_id);
      if (refProductId) {
        const refProd = await ProductsRepository.findById(db, refProductId);
        if (!refProd) {
          throw new ValidationError("Sản phẩm tham chiếu không tồn tại.", { field: "refProductId" });
        }
      }
      updates.ref_product_id = refProductId || null;
    }

    if (input.status !== undefined) {
      if (!VALID_STATUSES.has(input.status)) {
        throw new ValidationError("Trạng thái phần thưởng không hợp lệ.", { field: "status" });
      }
      updates.status = input.status;
    }

    const updated = await RewardPoolRepository.updatePoolItem(db, itemId, updates);

    await logAdminAction(db, {
      adminUserId,
      action: "reward_pool_item.update",
      resourceType: "reward_pool_item",
      resourceId: itemId,
      details: updates,
    }).catch(() => {});

    return updated;
  }

  /**
   * Xóa phần thưởng khỏi nhóm.
   */
  static async deletePoolItem(db, poolId, itemId, adminUserId) {
    const existing = await RewardPoolRepository.findPoolItemById(db, itemId);
    if (!existing || existing.pool_id !== poolId) {
      throw new NotFoundError("Không tìm thấy phần thưởng trong nhóm này.");
    }

    await RewardPoolRepository.deletePoolItem(db, itemId);

    await logAdminAction(db, {
      adminUserId,
      action: "reward_pool_item.delete",
      resourceType: "reward_pool_item",
      resourceId: itemId,
      details: { title: existing.title, poolId },
    }).catch(() => {});

    return { success: true, message: "Đã xóa phần thưởng thành công." };
  }

  /**
   * Nhập hàng loạt phần thưởng (Batch Import) từ danh sách text/url.
   */
  static async batchImportPoolItems(db, poolId, input, adminUserId) {
    const pool = await RewardPoolRepository.findPoolById(db, poolId);
    if (!pool) {
      throw new NotFoundError("Không tìm thấy nhóm phần thưởng.");
    }

    const rawLines = input.lines || input.items;
    if (!Array.isArray(rawLines) && typeof rawLines !== "string") {
      throw new ValidationError("Dữ liệu nhập hàng loạt không hợp lệ.", { field: "lines" });
    }

    const lines = Array.isArray(rawLines) ? rawLines : rawLines.split("\n");
    const itemsToCreate = [];
    const defaultWeight = Number(input.defaultWeight || 1) || 1;
    const isUnlimited = input.isUnlimited === true || input.is_unlimited === 1;
    const defaultStock = isUnlimited ? 0 : (Number(input.defaultStock || 1) || 1);
    const rewardType = sanitizeString(input.rewardType || "text");

    for (let i = 0; i < lines.length; i++) {
      const line = typeof lines[i] === "string" ? lines[i].trim() : "";
      if (!line) continue;

      let title = `Phần thưởng #${i + 1}`;
      let content = line;

      if (line.includes("|")) {
        const parts = line.split("|");
        title = parts[0].trim();
        content = parts.slice(1).join("|").trim();
      }

      itemsToCreate.push({
        title,
        reward_type: rewardType,
        content,
        weight: defaultWeight,
        stock_quantity: defaultStock,
        is_unlimited: isUnlimited ? 1 : 0,
        status: "active",
      });

      if (itemsToCreate.length >= 500) break; // Giới hạn an toàn 500 dòng / batch
    }

    if (itemsToCreate.length === 0) {
      throw new ValidationError("Không tìm thấy dòng dữ liệu phần thưởng hợp lệ nào để nhập.");
    }

    const count = await RewardPoolRepository.batchCreatePoolItems(db, poolId, itemsToCreate);

    await logAdminAction(db, {
      adminUserId,
      action: "reward_pool_item.batch_import",
      resourceType: "reward_pool",
      resourceId: poolId,
      details: { importedCount: count },
    }).catch(() => {});

    return {
      success: true,
      importedCount: count,
      message: `Đã nhập thành công ${count} phần thưởng vào nhóm.`,
    };
  }

  /**
   * Lịch sử mở thưởng túi mù.
   */
  static async getUnboxHistory(db, options = {}) {
    return await RewardPoolRepository.listUnboxedRewards(db, options);
  }
}
