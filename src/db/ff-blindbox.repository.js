/**
 * Repository layer for ZevX FF Mystery Vault (Free Fire Account Blind Box).
 *
 * Tiêu chuẩn kiến trúc:
 * - 100% Prepared Statements qua D1 .prepare().bind().
 * - Không trả plaintext credentials hoặc raw payload trong các truy vấn danh sách.
 * - Hỗ trợ atomic operations & D1 batch statements.
 */

import { generateId } from "../lib/crypto.js";

export class FFBlindboxRepository {
  // ===========================================================================
  // 1. POOLS MANAGEMENT
  // ===========================================================================

  static async createPool(db, { id, name, description, status = "draft", createdBy }) {
    const poolId = id || generateId("ffp_");
    const now = new Date().toISOString();

    await db.prepare(`
      INSERT INTO ff_blindbox_pools (id, name, description, status, compliance_status, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'unverified', ?, ?, ?);
    `).bind(poolId, name, description || null, status, createdBy || null, now, now).run();

    return this.getPoolById(db, poolId);
  }

  static async getPoolById(db, id) {
    return await db.prepare(`
      SELECT p.*,
             COALESCE(u1.full_name, u1.username) AS approved_by_name,
             COALESCE(u2.full_name, u2.username) AS created_by_name
      FROM ff_blindbox_pools p
      LEFT JOIN users u1 ON u1.id = p.approved_by
      LEFT JOIN users u2 ON u2.id = p.created_by
      WHERE p.id = ?;
    `).bind(id).first();
  }

  static async listPools(db, { status, compliance_status, limit = 50, offset = 0 } = {}) {
    let sql = `
      SELECT p.*,
             (SELECT COUNT(*) FROM ff_blindbox_accounts a WHERE a.pool_id = p.id) AS total_accounts,
             (SELECT COUNT(*) FROM ff_blindbox_accounts a WHERE a.pool_id = p.id AND a.status = 'available') AS available_accounts,
             (SELECT COUNT(*) FROM ff_blindbox_accounts a WHERE a.pool_id = p.id AND a.status = 'delivered') AS delivered_accounts,
             (SELECT COUNT(*) FROM ff_blindbox_products prod WHERE prod.pool_id = p.id AND prod.enabled = 1) AS linked_products_count
      FROM ff_blindbox_pools p
      WHERE 1=1
    `;
    const params = [];

    if (status) {
      sql += " AND p.status = ?";
      params.push(status);
    }
    if (compliance_status) {
      sql += " AND p.compliance_status = ?";
      params.push(compliance_status);
    }

    sql += " ORDER BY p.created_at DESC LIMIT ? OFFSET ?;";
    params.push(Number(limit) || 50, Number(offset) || 0);

    const res = await db.prepare(sql).bind(...params).all();
    return res?.results || [];
  }

  static async updatePool(db, id, { name, description, status }) {
    const now = new Date().toISOString();
    await db.prepare(`
      UPDATE ff_blindbox_pools
      SET name = COALESCE(?, name),
          description = COALESCE(?, description),
          status = COALESCE(?, status),
          updated_at = ?
      WHERE id = ?;
    `).bind(name ?? null, description ?? null, status ?? null, now, id).run();

    return this.getPoolById(db, id);
  }

  static async updatePoolCompliance(db, id, { compliance_status, authorization_reference, approved_by }) {
    const now = new Date().toISOString();
    await db.prepare(`
      UPDATE ff_blindbox_pools
      SET compliance_status = ?,
          status = CASE WHEN ? = 'approved' AND status = 'draft' THEN 'active' ELSE status END,
          authorization_reference = ?,
          approved_by = ?,
          approved_at = ?,
          updated_at = ?
      WHERE id = ?;
    `).bind(compliance_status, compliance_status, authorization_reference || null, approved_by || null, now, now, id).run();

    return this.getPoolById(db, id);
  }

  static async deletePool(db, id) {
    return await db.prepare("DELETE FROM ff_blindbox_pools WHERE id = ?;").bind(id).run();
  }

  // ===========================================================================
  // 2. PRODUCT CONFIGURATION
  // ===========================================================================

  static async getProductConfig(db, productId) {
    return await db.prepare(`
      SELECT ffp.*, p.name AS product_name, p.price, p.status AS product_status,
             pool.name AS pool_name, pool.status AS pool_status, pool.compliance_status
      FROM ff_blindbox_products ffp
      JOIN products p ON p.id = ffp.product_id
      JOIN ff_blindbox_pools pool ON pool.id = ffp.pool_id
      WHERE ffp.product_id = ?;
    `).bind(productId).first();
  }

  static async upsertProductConfig(db, { productId, poolId, enabled = 0, createdBy }) {
    const now = new Date().toISOString();
    await db.prepare(`
      INSERT INTO ff_blindbox_products (product_id, pool_id, game_code, enabled, created_by, created_at, updated_at)
      VALUES (?, ?, 'free_fire', ?, ?, ?, ?)
      ON CONFLICT(product_id) DO UPDATE SET
        pool_id = excluded.pool_id,
        enabled = excluded.enabled,
        updated_at = excluded.updated_at;
    `).bind(productId, poolId, enabled ? 1 : 0, createdBy || null, now, now).run();

    return this.getProductConfig(db, productId);
  }

  // ===========================================================================
  // 3. ACCOUNT IMPORT BATCHES
  // ===========================================================================

  static async createImportBatch(db, { id, poolId, importedBy, idempotencyKey, totalLines = 0 }) {
    const batchId = id || generateId("ffb_");
    const now = new Date().toISOString();

    await db.prepare(`
      INSERT INTO ff_blindbox_account_import_batches (
        id, pool_id, imported_by, status, total_lines, valid_count, added_count, duplicate_count, invalid_count, idempotency_key, created_at
      ) VALUES (?, ?, ?, 'pending', ?, 0, 0, 0, 0, ?, ?);
    `).bind(batchId, poolId, importedBy || null, totalLines, idempotencyKey || null, now).run();

    return this.getImportBatchById(db, batchId);
  }

  static async getImportBatchById(db, id) {
    return await db.prepare(`
      SELECT b.*, COALESCE(u.full_name, u.username) AS imported_by_name
      FROM ff_blindbox_account_import_batches b
      LEFT JOIN users u ON u.id = b.imported_by
      WHERE b.id = ?;
    `).bind(id).first();
  }

  static async findImportBatchByIdempotencyKey(db, idempotencyKey) {
    if (!idempotencyKey) return null;
    return await db.prepare("SELECT * FROM ff_blindbox_account_import_batches WHERE idempotency_key = ?;").bind(idempotencyKey).first();
  }

  static async updateImportBatch(db, id, { status, failureReason, validCount, addedCount, duplicateCount, invalidCount }) {
    const now = new Date().toISOString();
    await db.prepare(`
      UPDATE ff_blindbox_account_import_batches
      SET status = COALESCE(?, status),
          failure_reason = COALESCE(?, failure_reason),
          valid_count = COALESCE(?, valid_count),
          added_count = COALESCE(?, added_count),
          duplicate_count = COALESCE(?, duplicate_count),
          invalid_count = COALESCE(?, invalid_count),
          completed_at = CASE WHEN ? IN ('completed', 'failed') THEN ? ELSE completed_at END
      WHERE id = ?;
    `).bind(
      status ?? null,
      failureReason ?? null,
      validCount ?? null,
      addedCount ?? null,
      duplicateCount ?? null,
      invalidCount ?? null,
      status ?? null,
      now,
      id
    ).run();

    return this.getImportBatchById(db, id);
  }

  static async listImportBatches(db, poolId, { limit = 20, offset = 0 } = {}) {
    const res = await db.prepare(`
      SELECT b.*, COALESCE(u.full_name, u.username) AS imported_by_name
      FROM ff_blindbox_account_import_batches b
      LEFT JOIN users u ON u.id = b.imported_by
      WHERE b.pool_id = ?
      ORDER BY b.created_at DESC
      LIMIT ? OFFSET ?;
    `).bind(poolId, Number(limit) || 20, Number(offset) || 0).all();

    return res?.results || [];
  }

  // ===========================================================================
  // 4. ACCOUNT INVENTORY
  // ===========================================================================

  static async findAccountByFingerprint(db, poolId, fingerprint) {
    return await db.prepare(`
      SELECT id, pool_id, rarity_tier, weight, status, created_at
      FROM ff_blindbox_accounts
      WHERE pool_id = ? AND payload_fingerprint = ?;
    `).bind(poolId, fingerprint).first();
  }

  static async getAccountById(db, id) {
    return await db.prepare(`
      SELECT a.id, a.pool_id, a.rarity_tier, a.weight, a.public_metadata_json, a.status,
             a.import_batch_id, a.imported_by, a.order_id, a.order_item_id, a.unit_index,
             a.delivered_at, a.created_at, a.updated_at,
             COALESCE(u.full_name, u.username) AS imported_by_name,
             p.name AS pool_name
      FROM ff_blindbox_accounts a
      LEFT JOIN users u ON u.id = a.imported_by
      LEFT JOIN ff_blindbox_pools p ON p.id = a.pool_id
      WHERE a.id = ?;
    `).bind(id).first();
  }

  static async getAccountWithCiphertextById(db, id) {
    return await db.prepare(`
      SELECT * FROM ff_blindbox_accounts WHERE id = ?;
    `).bind(id).first();
  }

  static async listAccounts(db, poolId, { rarity_tier, status, search, limit = 50, offset = 0 } = {}) {
    let sql = `
      SELECT a.id, a.pool_id, a.rarity_tier, a.weight, a.public_metadata_json, a.status,
             a.order_id, a.order_item_id, a.unit_index, a.delivered_at, a.created_at
      FROM ff_blindbox_accounts a
      WHERE a.pool_id = ?
    `;
    const params = [poolId];

    if (rarity_tier) {
      sql += " AND a.rarity_tier = ?";
      params.push(rarity_tier);
    }
    if (status) {
      sql += " AND a.status = ?";
      params.push(status);
    }
    if (search) {
      sql += " AND (a.id LIKE ? OR a.public_metadata_json LIKE ?)";
      params.push(`%${search}%`, `%${search}%`);
    }

    sql += " ORDER BY a.created_at DESC LIMIT ? OFFSET ?;";
    params.push(Number(limit) || 50, Number(offset) || 0);

    const res = await db.prepare(sql).bind(...params).all();
    return res?.results || [];
  }

  static async countAccounts(db, poolId, { rarity_tier, status, search } = {}) {
    let sql = "SELECT COUNT(*) AS total FROM ff_blindbox_accounts WHERE pool_id = ?";
    const params = [poolId];

    if (rarity_tier) {
      sql += " AND rarity_tier = ?";
      params.push(rarity_tier);
    }
    if (status) {
      sql += " AND status = ?";
      params.push(status);
    }
    if (search) {
      sql += " AND (id LIKE ? OR public_metadata_json LIKE ?)";
      params.push(`%${search}%`, `%${search}%`);
    }

    const row = await db.prepare(sql).bind(...params).first();
    return Number(row?.total || 0);
  }

  static async countNetAvailableAccounts(db, poolId) {
    const stats = await this.getPoolStats(db, poolId);
    return stats.net_available_accounts;
  }

  static async getAvailableAccountsForDraw(db, poolId) {
    const res = await db.prepare(`
      SELECT id, pool_id, rarity_tier, weight, public_metadata_json
      FROM ff_blindbox_accounts
      WHERE pool_id = ? AND status = 'available';
    `).bind(poolId).all();

    return res?.results || [];
  }

  static async quarantineAccount(db, id, reason, adminUserId) {
    const now = new Date().toISOString();
    return await db.prepare(`
      UPDATE ff_blindbox_accounts
      SET status = 'quarantined',
          updated_at = ?
      WHERE id = ? AND status IN ('available', 'quarantined');
    `).bind(now, id).run();
  }

  static async voidAccount(db, id, reason, adminUserId) {
    const now = new Date().toISOString();
    return await db.prepare(`
      UPDATE ff_blindbox_accounts
      SET status = 'void',
          updated_at = ?
      WHERE id = ? AND status IN ('available', 'quarantined', 'void');
    `).bind(now, id).run();
  }

  // ===========================================================================
  // 5. INVENTORY HOLDS
  // ===========================================================================

  static async createHold(db, { id, poolId, orderId, orderItemId, userId, quantity, expiresAt }) {
    const holdId = id || generateId("ffh_");
    const now = new Date().toISOString();

    await db.prepare(`
      INSERT INTO ff_blindbox_account_holds (
        id, pool_id, order_id, order_item_id, user_id, quantity, remaining_quantity, status, expires_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?);
    `).bind(holdId, poolId, orderId, orderItemId, userId || null, quantity, quantity, expiresAt, now, now).run();

    return holdId;
  }

  static async getHoldByOrderItemId(db, orderItemId) {
    return await db.prepare("SELECT * FROM ff_blindbox_account_holds WHERE order_item_id = ?;").bind(orderItemId).first();
  }

  static async getActiveHeldQuantityForPool(db, poolId) {
    const row = await db.prepare(`
      SELECT COALESCE(SUM(remaining_quantity), 0) AS held_count
      FROM ff_blindbox_account_holds
      WHERE pool_id = ?
        AND status = 'active'
        AND datetime(expires_at) >= datetime('now');
    `).bind(poolId).first();

    return Number(row?.held_count || 0);
  }

  static async releaseHold(db, orderId) {
    const now = new Date().toISOString();
    return await db.prepare(`
      UPDATE ff_blindbox_account_holds
      SET status = 'released',
          released_at = ?,
          updated_at = ?
      WHERE order_id = ? AND status = 'active';
    `).bind(now, now, orderId).run();
  }

  static async cleanupExpiredHolds(db) {
    const now = new Date().toISOString();
    return await db.prepare(`
      UPDATE ff_blindbox_account_holds
      SET status = 'expired',
          updated_at = ?
      WHERE status = 'active' AND datetime(expires_at) < datetime(?);
    `).bind(now, now).run();
  }

  // ===========================================================================
  // 6. DELIVERIES
  // ===========================================================================

  static async getDeliveriesByOrderId(db, orderId) {
    const res = await db.prepare(`
      SELECT d.*, a.payload_ciphertext, a.payload_iv, a.payload_version
      FROM ff_blindbox_account_deliveries d
      JOIN ff_blindbox_accounts a ON a.id = d.inventory_id
      WHERE d.order_id = ?
      ORDER BY d.unit_index ASC, d.delivered_at ASC;
    `).bind(orderId).all();

    return res?.results || [];
  }

  static async getDeliveriesByOrderItem(db, orderItemId) {
    return await this.getDeliveriesByOrderItemId(db, orderItemId);
  }

  static async getDeliveriesByOrderItemId(db, orderItemId) {
    const res = await db.prepare(`
      SELECT d.*, a.payload_ciphertext, a.payload_iv, a.payload_version
      FROM ff_blindbox_account_deliveries d
      JOIN ff_blindbox_accounts a ON a.id = d.inventory_id
      WHERE d.order_item_id = ?
      ORDER BY d.unit_index ASC;
    `).bind(orderItemId).all();

    return res?.results || [];
  }

  static async listDeliveries(db, { poolId, orderId, limit = 50, offset = 0 } = {}) {
    let sql = `
      SELECT d.id, d.inventory_id, d.order_id, d.order_item_id, d.user_id,
             d.product_id, d.pool_id, d.unit_index, d.rarity_snapshot, d.weight_snapshot,
             d.public_metadata_snapshot, d.delivered_at,
             o.order_code, o.customer_email, o.customer_name,
             p.name AS product_name
      FROM ff_blindbox_account_deliveries d
      JOIN orders o ON o.id = d.order_id
      JOIN products p ON p.id = d.product_id
      WHERE 1=1
    `;
    const params = [];

    if (poolId) {
      sql += " AND d.pool_id = ?";
      params.push(poolId);
    }
    if (orderId) {
      sql += " AND d.order_id = ?";
      params.push(orderId);
    }

    sql += " ORDER BY d.delivered_at DESC LIMIT ? OFFSET ?;";
    params.push(Number(limit) || 50, Number(offset) || 0);

    const res = await db.prepare(sql).bind(...params).all();
    return res?.results || [];
  }

  // ===========================================================================
  // 7. STATISTICS & PROBABILITIES
  // ===========================================================================

  static async calculateLiveProbabilities(db, poolId) {
    const stats = await this.getPoolStats(db, poolId);
    return (stats.odds_by_tier || []).map((o) => ({
      rarity: o.rarity_tier,
      count: o.available_count,
      probability_percent: o.odds_percentage,
    }));
  }

  static async getPoolStatistics(db, poolId) {
    return await this.getPoolStats(db, poolId);
  }

  static async getPoolStats(db, poolId) {
    const [countsRow, tiersRes, holdsRow] = await Promise.all([
      db.prepare(`
        SELECT
          COUNT(*) AS total_accounts,
          SUM(CASE WHEN status = 'available' THEN 1 ELSE 0 END) AS available_accounts,
          SUM(CASE WHEN status = 'delivered' THEN 1 ELSE 0 END) AS delivered_accounts,
          SUM(CASE WHEN status = 'quarantined' THEN 1 ELSE 0 END) AS quarantined_accounts,
          SUM(CASE WHEN status = 'void' THEN 1 ELSE 0 END) AS void_accounts
        FROM ff_blindbox_accounts
        WHERE pool_id = ?;
      `).bind(poolId).first(),
      db.prepare(`
        SELECT rarity_tier,
               COUNT(*) AS account_count,
               SUM(CASE WHEN status = 'available' THEN 1 ELSE 0 END) AS available_count,
               SUM(CASE WHEN status = 'available' THEN weight ELSE 0 END) AS available_weight
        FROM ff_blindbox_accounts
        WHERE pool_id = ?
        GROUP BY rarity_tier;
      `).bind(poolId).all(),
      db.prepare(`
        SELECT
          COUNT(CASE WHEN status = 'active' AND datetime(expires_at) >= datetime('now') THEN 1 END) AS active_holds_count,
          COALESCE(SUM(CASE WHEN status = 'active' AND datetime(expires_at) >= datetime('now') THEN remaining_quantity ELSE 0 END), 0) AS active_holds_quantity,
          COUNT(CASE WHEN status = 'expired' OR (status = 'active' AND datetime(expires_at) < datetime('now')) THEN 1 END) AS expired_holds_count
        FROM ff_blindbox_account_holds
        WHERE pool_id = ?;
      `).bind(poolId).first(),
    ]);

    const totalAvailable = Number(countsRow?.available_accounts || 0);
    const activeHolds = Number(holdsRow?.active_holds_quantity || 0);
    const netAvailable = Math.max(0, totalAvailable - activeHolds);

    const tierRows = tiersRes?.results || [];
    const totalAvailableWeight = tierRows.reduce((sum, r) => sum + Number(r.available_weight || 0), 0);

    const oddsByTier = tierRows.map((r) => {
      const weight = Number(r.available_weight || 0);
      const count = Number(r.available_count || 0);
      const odds = totalAvailableWeight > 0 ? (weight / totalAvailableWeight) * 100 : 0;
      return {
        rarity_tier: r.rarity_tier,
        account_count: Number(r.account_count || 0),
        available_count: count,
        available_weight: weight,
        odds_percentage: Number(odds.toFixed(2)),
      };
    });

    return {
      pool_id: poolId,
      total_accounts: Number(countsRow?.total_accounts || 0),
      available_accounts: totalAvailable,
      active_holds_quantity: activeHolds,
      net_available_accounts: netAvailable,
      delivered_accounts: Number(countsRow?.delivered_accounts || 0),
      quarantined_accounts: Number(countsRow?.quarantined_accounts || 0),
      void_accounts: Number(countsRow?.void_accounts || 0),
      active_holds_count: Number(holdsRow?.active_holds_count || 0),
      expired_holds_count: Number(holdsRow?.expired_holds_count || 0),
      total_available_weight: totalAvailableWeight,
      odds_by_tier: oddsByTier,
    };
  }

  static async getOverviewStats(db) {
    const [countsRow, revenueRow, batchesRow, holdsRow] = await Promise.all([
      db.prepare(`
        SELECT
          COUNT(*) AS total_accounts,
          SUM(CASE WHEN status = 'available' THEN 1 ELSE 0 END) AS available_accounts,
          SUM(CASE WHEN status = 'delivered' THEN 1 ELSE 0 END) AS delivered_accounts,
          SUM(CASE WHEN status = 'quarantined' THEN 1 ELSE 0 END) AS quarantined_accounts,
          SUM(CASE WHEN status = 'void' THEN 1 ELSE 0 END) AS void_accounts
        FROM ff_blindbox_accounts;
      `).first(),
      db.prepare(`
        SELECT
          COUNT(DISTINCT d.order_id) AS total_orders,
          COUNT(d.id) AS total_units_sold,
          COALESCE(SUM(o.total_amount), 0) AS total_revenue
        FROM ff_blindbox_account_deliveries d
        JOIN orders o ON o.id = d.order_id
        WHERE o.payment_status = 'paid';
      `).first(),
      db.prepare(`
        SELECT COUNT(*) AS total_batches,
               SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed_batches
        FROM ff_blindbox_account_import_batches;
      `).first(),
      db.prepare(`
        SELECT
          COUNT(CASE WHEN status = 'active' AND datetime(expires_at) >= datetime('now') THEN 1 END) AS active_holds,
          COUNT(CASE WHEN status = 'expired' OR (status = 'active' AND datetime(expires_at) < datetime('now')) THEN 1 END) AS expired_holds
        FROM ff_blindbox_account_holds;
      `).first(),
    ]);

    return {
      total_accounts: Number(countsRow?.total_accounts || 0),
      available_accounts: Number(countsRow?.available_accounts || 0),
      delivered_accounts: Number(countsRow?.delivered_accounts || 0),
      quarantined_accounts: Number(countsRow?.quarantined_accounts || 0),
      void_accounts: Number(countsRow?.void_accounts || 0),
      total_units_sold: Number(revenueRow?.total_units_sold || 0),
      total_orders: Number(revenueRow?.total_orders || 0),
      total_revenue: Number(revenueRow?.total_revenue || 0),
      total_batches: Number(batchesRow?.total_batches || 0),
      completed_batches: Number(batchesRow?.completed_batches || 0),
      active_holds: Number(holdsRow?.active_holds || 0),
      expired_holds: Number(holdsRow?.expired_holds || 0),
    };
  }
}

export { FFBlindboxRepository as FFBlindBoxRepository };
