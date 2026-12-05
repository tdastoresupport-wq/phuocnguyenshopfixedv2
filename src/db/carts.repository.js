/**
 * Repository thao tác với bảng carts và cart_items trong Cloudflare D1.
 */

import { generateId } from "../lib/crypto.js";

export class CartsRepository {
  /**
   * Tìm hoặc tạo mới giỏ hàng theo User ID hoặc Guest Session Identifier.
   *
   * @param {D1Database} db
   * @param {Object} params
   * @param {string} [params.userId]
   * @param {string} [params.sessionIdentifier]
   * @returns {Promise<Object>}
   */
  static async findOrCreateCart(db, { userId = null, sessionIdentifier = null }) {
    let cart = null;

    if (userId) {
      cart = await db.prepare("SELECT * FROM carts WHERE user_id = ? AND status = 'active';").bind(userId).first();
      if (!cart) {
        // Tái sử dụng giỏ hàng cũ của user (nếu đã converted/abandoned) để giữ tính duy nhất
        const previous = await db.prepare("SELECT * FROM carts WHERE user_id = ? ORDER BY created_at DESC;").bind(userId).first();
        if (previous) {
          const now = new Date().toISOString();
          cart = await db.prepare("UPDATE carts SET status = 'active', updated_at = ? WHERE id = ? RETURNING *;").bind(now, previous.id).first();
        }
      }
    } else if (sessionIdentifier) {
      cart = await db.prepare("SELECT * FROM carts WHERE session_identifier = ? AND status = 'active';").bind(sessionIdentifier).first();
      if (!cart) {
        // Tái sử dụng giỏ hàng cũ của session guest để không vi phạm ràng buộc UNIQUE(session_identifier)
        const previous = await db.prepare("SELECT * FROM carts WHERE session_identifier = ?;").bind(sessionIdentifier).first();
        if (previous) {
          const now = new Date().toISOString();
          cart = await db.prepare("UPDATE carts SET status = 'active', updated_at = ? WHERE id = ? RETURNING *;").bind(now, previous.id).first();
        }
      }
    }

    if (cart) return cart;

    const id = generateId("cart_");
    const now = new Date().toISOString();

    const insertSql = `
      INSERT INTO carts (id, user_id, session_identifier, status, created_at, updated_at)
      VALUES (?, ?, ?, 'active', ?, ?)
      RETURNING *;
    `;

    return await db.prepare(insertSql).bind(id, userId, sessionIdentifier, now, now).first();
  }

  /**
   * Lấy chi tiết giỏ hàng cùng các sản phẩm bên trong.
   *
   * @param {D1Database} db
   * @param {string} cartId
   * @returns {Promise<Object|null>}
   */
  static async getCartWithItems(db, cartId) {
    const cart = await db.prepare("SELECT * FROM carts WHERE id = ?;").bind(cartId).first();
    if (!cart) return null;

    const itemsSql = `
      SELECT 
        ci.id,
        ci.product_id,
        ci.quantity,
        ci.created_at,
        p.name AS product_name,
        p.slug AS product_slug,
        p.category_id,
        p.product_type,
        c.slug AS category_slug,
        c.name AS category_name,
        p.thumbnail_url,
        p.price,
        p.stock_quantity,
        p.is_unlimited,
        p.status AS product_status
      FROM cart_items ci
      JOIN products p ON ci.product_id = p.id
      LEFT JOIN categories c ON p.category_id = c.id
      WHERE ci.cart_id = ?
      ORDER BY ci.created_at ASC;
    `;

    const itemsResult = await db.prepare(itemsSql).bind(cartId).all();
    cart.items = itemsResult?.results || [];

    // Tính tổng tạm tính giỏ hàng
    cart.subtotal = cart.items.reduce((sum, item) => sum + (item.price * item.quantity), 0);
    cart.total_items = cart.items.reduce((sum, item) => sum + item.quantity, 0);

    return cart;
  }

  /**
   * Thêm hoặc tăng số lượng sản phẩm trong giỏ hàng.
   *
   * @param {D1Database} db
   * @param {Object} params
   * @param {string} params.cartId
   * @param {string} params.productId
   * @param {number} [params.quantity=1]
   * @returns {Promise<Object>}
   */
  static async addItem(db, { cartId, productId, quantity = 1 }) {
    const existing = await db.prepare(
      "SELECT id, quantity FROM cart_items WHERE cart_id = ? AND product_id = ?;"
    ).bind(cartId, productId).first();

    const now = new Date().toISOString();

    if (existing) {
      const newQuantity = existing.quantity + quantity;
      return await db.prepare(
        "UPDATE cart_items SET quantity = ?, updated_at = ? WHERE id = ? RETURNING *;"
      ).bind(newQuantity, now, existing.id).first();
    }

    const id = generateId("ci_");
    const sql = `
      INSERT INTO cart_items (id, cart_id, product_id, quantity, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      RETURNING *;
    `;
    return await db.prepare(sql).bind(id, cartId, productId, quantity, now, now).first();
  }

  /**
   * Cập nhật số lượng sản phẩm trong giỏ hàng.
   *
   * @param {D1Database} db
   * @param {string} cartItemId
   * @param {number} quantity
   * @returns {Promise<Object|null>}
   */
  static async updateItemQuantity(db, cartItemId, quantity) {
    const now = new Date().toISOString();
    return await db.prepare(
      "UPDATE cart_items SET quantity = ?, updated_at = ? WHERE id = ? RETURNING *;"
    ).bind(quantity, now, cartItemId).first();
  }

  /**
   * Xóa sản phẩm khỏi giỏ hàng theo product_id.
   *
   * @param {D1Database} db
   * @param {string} cartId
   * @param {string} productId
   * @returns {Promise<boolean>}
   */
  static async removeItem(db, cartId, productId) {
    const result = await db.prepare(
      "DELETE FROM cart_items WHERE cart_id = ? AND product_id = ?;"
    ).bind(cartId, productId).run();
    return result?.meta?.changes > 0;
  }

  /**
   * Lấy chi tiết một cart item theo id.
   *
   * @param {D1Database} db
   * @param {string} cartItemId
   * @returns {Promise<Object|null>}
   */
  static async findItemById(db, cartItemId) {
    return await db.prepare(
      "SELECT * FROM cart_items WHERE id = ?;"
    ).bind(cartItemId).first();
  }

  /**
   * Xóa sản phẩm khỏi giỏ hàng theo cart item id và cart id (bảo đảm quyền sở hữu).
   *
   * @param {D1Database} db
   * @param {string} cartId
   * @param {string} cartItemId
   * @returns {Promise<boolean>}
   */
  static async removeItemById(db, cartId, cartItemId) {
    const result = await db.prepare(
      "DELETE FROM cart_items WHERE id = ? AND cart_id = ?;"
    ).bind(cartItemId, cartId).run();
    return result?.meta?.changes > 0;
  }

  /**
   * Xóa toàn bộ sản phẩm trong giỏ hàng.
   *
   * @param {D1Database} db
   * @param {string} cartId
   * @returns {Promise<boolean>}
   */
  static async clearCart(db, cartId) {
    const result = await db.prepare(
      "DELETE FROM cart_items WHERE cart_id = ?;"
    ).bind(cartId).run();
    return result?.meta?.changes > 0;
  }

  /**
   * Tìm giỏ hàng theo Session Identifier.
   *
   * @param {D1Database} db
   * @param {string} sessionIdentifier
   * @returns {Promise<Object|null>}
   */
  static async findBySession(db, sessionIdentifier) {
    return await db.prepare("SELECT * FROM carts WHERE session_identifier = ?;").bind(sessionIdentifier).first();
  }

  /**
   * Đánh dấu giỏ hàng đã được chuyển đổi thành đơn hàng (converted).
   *
   * @param {D1Database} db
   * @param {string} cartId
   * @returns {Promise<boolean>}
   */
  static async convertCart(db, cartId) {
    const now = new Date().toISOString();
    const result = await db.prepare(
      "UPDATE carts SET status = 'converted', updated_at = ? WHERE id = ?;"
    ).bind(now, cartId).run();
    return result?.meta?.changes > 0;
  }
}
