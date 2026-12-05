/**
 * Repository thao tác với bảng reward_pools, reward_pool_items, product_reward_pools
 * và order_blindbox_rewards trong Cloudflare D1.
 *
 * Mọi truy vấn sử dụng prepared statements và parameterized queries an toàn.
 * Hỗ trợ các loại phần thưởng: 'text', 'product', 'url'.
 * Hỗ trợ tồn kho phần thưởng hữu hạn hoặc vô hạn (is_unlimited = 1).
 */

import { generateId } from "../lib/crypto.js";
import { mapDatabaseFailure } from "../lib/errors.js";

export class RewardPoolRepository {
  /**
   * Tạo nhóm phần thưởng mới.
   */
  static async createPool(db, { name, description = null, status = "active" }) {
    const id = generateId("rpool_");
    const now = new Date().toISOString();
    const sql = `
      INSERT INTO reward_pools (id, name, description, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      RETURNING *;
    `;
    try {
      return await db.prepare(sql).bind(id, name.trim(), description ? description.trim() : null, status, now, now).first();
    } catch (err) {
      throw mapDatabaseFailure(err, "Không thể tạo nhóm phần thưởng trong cơ sở dữ liệu.");
    }
  }

  /**
   * Cập nhật nhóm phần thưởng.
   */
  static async updatePool(db, id, { name, description, status }) {
    const now = new Date().toISOString();
    const sets = ["updated_at = ?"];
    const params = [now];

    if (name !== undefined) {
      sets.push("name = ?");
      params.push(name.trim());
    }
    if (description !== undefined) {
      sets.push("description = ?");
      params.push(description ? description.trim() : null);
    }
    if (status !== undefined) {
      sets.push("status = ?");
      params.push(status);
    }

    params.push(id);
    const sql = `UPDATE reward_pools SET ${sets.join(", ")} WHERE id = ? RETURNING *;`;
    try {
      return await db.prepare(sql).bind(...params).first();
    } catch (err) {
      throw mapDatabaseFailure(err, "Không thể cập nhật nhóm phần thưởng.");
    }
  }

  /**
   * Xóa nhóm phần thưởng (chỉ khi không có sản phẩm đang liên kết).
   */
  static async deletePool(db, id) {
    try {
      const res = await db.prepare("DELETE FROM reward_pools WHERE id = ?;").bind(id).run();
      return res?.meta?.changes > 0;
    } catch (err) {
      throw mapDatabaseFailure(err, "Không thể xóa nhóm phần thưởng.");
    }
  }

  /**
   * Tìm nhóm phần thưởng theo ID kèm thống kê số vật phẩm và tổng trọng số.
   */
  static async findPoolById(db, id) {
    try {
      const sql = `
        SELECT 
          rp.*,
          COUNT(rpi.id) AS total_items,
          COALESCE(SUM(CASE WHEN rpi.status = 'active' THEN 1 ELSE 0 END), 0) AS active_items,
          COALESCE(SUM(CASE WHEN rpi.status = 'active' THEN rpi.weight ELSE 0 END), 0) AS total_weight,
          COALESCE(SUM(CASE WHEN rpi.status = 'active' AND (rpi.is_unlimited = 1 OR rpi.stock_quantity > 0) THEN 1 ELSE 0 END), 0) AS available_items
        FROM reward_pools rp
        LEFT JOIN reward_pool_items rpi ON rp.id = rpi.pool_id
        WHERE rp.id = ?
        GROUP BY rp.id;
      `;
      return await db.prepare(sql).bind(id).first();
    } catch (err) {
      throw mapDatabaseFailure(err, "Không thể tra cứu nhóm phần thưởng.");
    }
  }

  /**
   * Danh sách nhóm phần thưởng có phân trang và tìm kiếm.
   */
  static async listPools(db, options = {}) {
    const page = Math.max(1, parseInt(options.page || "1", 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(options.limit || "20", 10) || 20));
    const offset = (page - 1) * limit;

    const where = [];
    const params = [];

    if (options.status && options.status !== "all") {
      where.push("rp.status = ?");
      params.push(options.status);
    }
    if (options.search && typeof options.search === "string" && options.search.trim()) {
      where.push("(rp.name LIKE ? OR rp.description LIKE ?)");
      const term = `%${options.search.trim()}%`;
      params.push(term, term);
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";

    try {
      const countSql = `SELECT COUNT(*) AS total FROM reward_pools rp ${whereSql};`;
      const countRes = await db.prepare(countSql).bind(...params).first();
      const total = Number(countRes?.total || 0);

      const selectSql = `
        SELECT 
          rp.id,
          rp.name,
          rp.description,
          rp.status,
          rp.created_at,
          rp.updated_at,
          COUNT(rpi.id) AS total_items,
          COALESCE(SUM(CASE WHEN rpi.status = 'active' THEN 1 ELSE 0 END), 0) AS active_items,
          COALESCE(SUM(CASE WHEN rpi.status = 'active' THEN rpi.weight ELSE 0 END), 0) AS total_weight,
          COALESCE(SUM(CASE WHEN rpi.status = 'active' AND (rpi.is_unlimited = 1 OR rpi.stock_quantity > 0) THEN 1 ELSE 0 END), 0) AS available_items
        FROM reward_pools rp
        LEFT JOIN reward_pool_items rpi ON rp.id = rpi.pool_id
        ${whereSql}
        GROUP BY rp.id
        ORDER BY rp.created_at DESC, rp.id DESC
        LIMIT ? OFFSET ?;
      `;

      const rowsRes = await db.prepare(selectSql).bind(...params, limit, offset).all();
      const items = rowsRes?.results || [];

      return {
        items,
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      };
    } catch (err) {
      throw mapDatabaseFailure(err, "Không thể tải danh sách nhóm phần thưởng.");
    }
  }

  /**
   * Tạo phần thưởng trong nhóm.
   */
  static async createPoolItem(db, {
    pool_id,
    title,
    reward_type = "text",
    content = null,
    ref_product_id = null,
    weight = 1,
    is_unlimited = 0,
    stock_quantity = 0,
    status = "active",
  }) {
    const id = generateId("rpi_");
    const now = new Date().toISOString();
    const sql = `
      INSERT INTO reward_pool_items (
        id, pool_id, title, reward_type, content, ref_product_id,
        weight, is_unlimited, stock_quantity, distributed_count, status, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
      RETURNING *;
    `;
    try {
      return await db.prepare(sql).bind(
        id,
        pool_id,
        title.trim(),
        reward_type,
        content ? content.trim() : null,
        ref_product_id || null,
        Math.max(1, parseInt(weight, 10) || 1),
        is_unlimited ? 1 : 0,
        Math.max(0, parseInt(stock_quantity, 10) || 0),
        status,
        now,
        now
      ).first();
    } catch (err) {
      throw mapDatabaseFailure(err, "Không thể tạo phần thưởng trong nhóm.");
    }
  }

  /**
   * Cập nhật phần thưởng trong nhóm.
   */
  static async updatePoolItem(db, id, fields = {}) {
    const now = new Date().toISOString();
    const sets = ["updated_at = ?"];
    const params = [now];

    if (fields.title !== undefined) {
      sets.push("title = ?");
      params.push(fields.title.trim());
    }
    if (fields.reward_type !== undefined) {
      sets.push("reward_type = ?");
      params.push(fields.reward_type);
    }
    if (fields.content !== undefined) {
      sets.push("content = ?");
      params.push(fields.content ? fields.content.trim() : null);
    }
    if (fields.ref_product_id !== undefined) {
      sets.push("ref_product_id = ?");
      params.push(fields.ref_product_id || null);
    }
    if (fields.weight !== undefined) {
      sets.push("weight = ?");
      params.push(Math.max(1, parseInt(fields.weight, 10) || 1));
    }
    if (fields.is_unlimited !== undefined) {
      sets.push("is_unlimited = ?");
      params.push(fields.is_unlimited ? 1 : 0);
    }
    if (fields.stock_quantity !== undefined) {
      sets.push("stock_quantity = ?");
      params.push(Math.max(0, parseInt(fields.stock_quantity, 10) || 0));
    }
    if (fields.status !== undefined) {
      sets.push("status = ?");
      params.push(fields.status);
    }

    params.push(id);
    const sql = `UPDATE reward_pool_items SET ${sets.join(", ")} WHERE id = ? RETURNING *;`;
    try {
      return await db.prepare(sql).bind(...params).first();
    } catch (err) {
      throw mapDatabaseFailure(err, "Không thể cập nhật phần thưởng.");
    }
  }

  /**
   * Xóa phần thưởng.
   */
  static async deletePoolItem(db, id) {
    try {
      const res = await db.prepare("DELETE FROM reward_pool_items WHERE id = ?;").bind(id).run();
      return res?.meta?.changes > 0;
    } catch (err) {
      throw mapDatabaseFailure(err, "Không thể xóa phần thưởng.");
    }
  }

  /**
   * Lấy chi tiết một phần thưởng theo ID.
   */
  static async findPoolItemById(db, id) {
    try {
      const sql = `
        SELECT rpi.*, p.name AS ref_product_name, p.slug AS ref_product_slug
        FROM reward_pool_items rpi
        LEFT JOIN products p ON rpi.ref_product_id = p.id
        WHERE rpi.id = ?;
      `;
      return await db.prepare(sql).bind(id).first();
    } catch (err) {
      throw mapDatabaseFailure(err, "Không thể tra cứu phần thưởng.");
    }
  }

  /**
   * Lấy danh sách phần thưởng trong một nhóm.
   */
  static async listPoolItems(db, poolId, options = {}) {
    const where = ["rpi.pool_id = ?"];
    const params = [poolId];

    if (options.status && options.status !== "all") {
      where.push("rpi.status = ?");
      params.push(options.status);
    }

    try {
      const sql = `
        SELECT 
          rpi.*,
          p.name AS ref_product_name,
          p.slug AS ref_product_slug
        FROM reward_pool_items rpi
        LEFT JOIN products p ON rpi.ref_product_id = p.id
        WHERE ${where.join(" AND ")}
        ORDER BY rpi.weight DESC, rpi.created_at ASC;
      `;
      const res = await db.prepare(sql).bind(...params).all();
      return res?.results || [];
    } catch (err) {
      throw mapDatabaseFailure(err, "Không thể lấy danh sách phần thưởng trong nhóm.");
    }
  }

  /**
   * Lấy danh sách tất cả các phần thưởng khả dụng (status = 'active' AND (is_unlimited = 1 OR stock_quantity > 0))
   * cho một danh sách pool ID.
   */
  static async getAvailablePoolItems(db, poolIds = []) {
    if (!poolIds || poolIds.length === 0) return [];
    const placeholders = poolIds.map(() => "?").join(", ");
    const sql = `
      SELECT 
        rpi.id,
        rpi.pool_id,
        rpi.title,
        rpi.reward_type,
        rpi.content,
        rpi.ref_product_id,
        rpi.weight,
        rpi.is_unlimited,
        rpi.stock_quantity,
        rpi.distributed_count,
        rpi.status,
        p.name AS ref_product_name,
        p.slug AS ref_product_slug
      FROM reward_pool_items rpi
      LEFT JOIN products p ON rpi.ref_product_id = p.id
      WHERE rpi.pool_id IN (${placeholders})
        AND rpi.status = 'active'
        AND (rpi.is_unlimited = 1 OR rpi.stock_quantity > 0);
    `;
    try {
      const res = await db.prepare(sql).bind(...poolIds).all();
      return res?.results || [];
    } catch (err) {
      throw mapDatabaseFailure(err, "Không thể truy vấn danh sách phần thưởng khả dụng.");
    }
  }

  /**
   * Liên kết sản phẩm với một nhóm phần thưởng.
   */
  static async linkProductToPool(db, productId, poolId) {
    const now = new Date().toISOString();
    try {
      await db.prepare(`
        INSERT OR IGNORE INTO product_reward_pools (product_id, pool_id, created_at)
        VALUES (?, ?, ?);
      `).bind(productId, poolId, now).run();
    } catch (err) {
      throw mapDatabaseFailure(err, "Không thể liên kết sản phẩm với nhóm phần thưởng.");
    }
  }

  /**
   * Lấy danh sách các nhóm phần thưởng liên kết với một sản phẩm.
   */
  static async getProductPools(db, productId) {
    try {
      const sql = `
        SELECT rp.*
        FROM reward_pools rp
        JOIN product_reward_pools prp ON rp.id = prp.pool_id
        WHERE prp.product_id = ?
        ORDER BY rp.name ASC;
      `;
      const res = await db.prepare(sql).bind(productId).all();
      return res?.results || [];
    } catch (err) {
      throw mapDatabaseFailure(err, "Không thể lấy danh sách nhóm phần thưởng của sản phẩm.");
    }
  }

  /**
   * Cập nhật toàn bộ nhóm phần thưởng của một sản phẩm.
   */
  static async setProductPools(db, productId, poolIds = []) {
    const now = new Date().toISOString();
    const statements = [
      db.prepare("DELETE FROM product_reward_pools WHERE product_id = ?;").bind(productId),
    ];
    for (const poolId of poolIds) {
      if (poolId) {
        statements.push(
          db.prepare("INSERT INTO product_reward_pools (product_id, pool_id, created_at) VALUES (?, ?, ?);").bind(productId, poolId, now)
        );
      }
    }
    try {
      await db.batch(statements);
    } catch (err) {
      throw mapDatabaseFailure(err, "Không thể cập nhật liên kết nhóm phần thưởng cho sản phẩm.");
    }
  }

  /**
   * Ghi nhận phần thưởng mở túi mù bất biến vào cơ sở dữ liệu.
   */
  static async recordUnboxReward(db, {
    order_id,
    order_item_id,
    product_id,
    user_id = null,
    pool_id,
    reward_item_id,
    reward_title_snapshot,
    reward_type_snapshot,
    reward_content_snapshot = null,
    weight_snapshot = 1,
  }) {
    const id = generateId("obbr_");
    const now = new Date().toISOString();
    const sql = `
      INSERT INTO order_blindbox_rewards (
        id, order_id, order_item_id, product_id, user_id, pool_id,
        reward_item_id, reward_title_snapshot, reward_type_snapshot,
        reward_content_snapshot, weight_snapshot, awarded_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      RETURNING *;
    `;
    try {
      return await db.prepare(sql).bind(
        id,
        order_id,
        order_item_id,
        product_id,
        user_id || null,
        pool_id,
        reward_item_id,
        reward_title_snapshot,
        reward_type_snapshot,
        reward_content_snapshot,
        weight_snapshot,
        now
      ).first();
    } catch (err) {
      throw mapDatabaseFailure(err, "Không thể ghi nhận kết quả mở túi mù.");
    }
  }

  /**
   * Tra cứu kết quả mở túi mù theo order_item_id (Đảm bảo mở đúng 1 lần duy nhất).
   */
  static async getUnboxedRewardByOrderItemId(db, orderItemId) {
    try {
      const sql = `SELECT * FROM order_blindbox_rewards WHERE order_item_id = ?;`;
      return await db.prepare(sql).bind(orderItemId).first();
    } catch (err) {
      throw mapDatabaseFailure(err, "Không thể tra cứu kết quả mở túi mù.");
    }
  }

  /**
   * Lấy tất cả kết quả mở túi mù theo order_id.
   */
  static async getUnboxedRewardsByOrderId(db, orderId) {
    try {
      const sql = `SELECT * FROM order_blindbox_rewards WHERE order_id = ? ORDER BY awarded_at ASC, id ASC;`;
      const res = await db.prepare(sql).bind(orderId).all();
      return res?.results || [];
    } catch (err) {
      throw mapDatabaseFailure(err, "Không thể tra cứu lịch sử mở túi mù của đơn hàng.");
    }
  }

  /**
   * Nhật ký lịch sử trao thưởng túi mù (chỉ Admin).
   */
  static async getUnboxHistory(db, options = {}) {
    const page = Math.max(1, parseInt(options.page || "1", 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(options.limit || "20", 10) || 20));
    const offset = (page - 1) * limit;

    const where = [];
    const params = [];

    if (options.poolId) {
      where.push("obr.pool_id = ?");
      params.push(options.poolId);
    }
    if (options.productId) {
      where.push("obr.product_id = ?");
      params.push(options.productId);
    }
    if (options.userId) {
      where.push("obr.user_id = ?");
      params.push(options.userId);
    }
    if (options.orderCode) {
      where.push("o.order_code = ?");
      params.push(options.orderCode.trim());
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";

    try {
      const countSql = `
        SELECT COUNT(*) AS total
        FROM order_blindbox_rewards obr
        LEFT JOIN orders o ON obr.order_id = o.id
        ${whereSql};
      `;
      const countRes = await db.prepare(countSql).bind(...params).first();
      const total = Number(countRes?.total || 0);

      const selectSql = `
        SELECT 
          obr.id,
          obr.order_id,
          obr.order_item_id,
          obr.product_id,
          obr.user_id,
          obr.pool_id,
          obr.reward_item_id,
          obr.reward_title_snapshot,
          obr.reward_type_snapshot,
          obr.reward_content_snapshot,
          obr.weight_snapshot,
          obr.awarded_at,
          o.order_code,
          o.customer_name,
          o.customer_email,
          p.name AS product_name,
          rp.name AS pool_name
        FROM order_blindbox_rewards obr
        LEFT JOIN orders o ON obr.order_id = o.id
        LEFT JOIN products p ON obr.product_id = p.id
        LEFT JOIN reward_pools rp ON obr.pool_id = rp.id
        ${whereSql}
        ORDER BY obr.awarded_at DESC, obr.id DESC
        LIMIT ? OFFSET ?;
      `;

      const rowsRes = await db.prepare(selectSql).bind(...params, limit, offset).all();
      const items = rowsRes?.results || [];

      return {
        items,
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      };
    } catch (err) {
      throw mapDatabaseFailure(err, "Không thể tải lịch sử mở túi mù.");
    }
  }
}
