/**
 * Service xử lý nghiệp vụ Giỏ hàng (Cart Service).
 *
 * Nhiệm vụ:
 * - Quản lý giỏ hàng cho cả khách vãng lai (Guest Session Cookie) và người dùng đã đăng nhập (User ID).
 * - Xác thực tồn kho thực tế tại Cloudflare D1 khi thêm/sửa số lượng.
 * - Tính toán chính xác tổng tiền (subtotal), số lượng (total_items) tại server.
 * - Ngăn chặn giá giả mạo từ client.
 */

import { CartsRepository } from "../db/carts.repository.js";
import { ProductsRepository } from "../db/products.repository.js";
import { ValidationError, NotFoundError, ForbiddenError } from "../lib/errors.js";
import { isValidQuantity, sanitizeString } from "../lib/validation.js";

export class CartService {
  /**
   * Lấy hoặc khởi tạo giỏ hàng đang hoạt động kèm toàn bộ mục hàng và tính toán.
   *
   * @param {D1Database} db
   * @param {Object} params
   * @param {string} [params.userId]
   * @param {string} [params.sessionIdentifier]
   * @returns {Promise<Object>}
   */
  static async getCart(db, { userId = null, sessionIdentifier = null }) {
    if (!userId && !sessionIdentifier) {
      throw new ValidationError("Thiếu định danh giỏ hàng (User ID hoặc Session Token).");
    }

    const cart = await CartsRepository.findOrCreateCart(db, { userId, sessionIdentifier });
    const cartDetails = await CartsRepository.getCartWithItems(db, cart.id);

    return cartDetails || { ...cart, items: [], subtotal: 0, total_items: 0 };
  }

  /**
   * Thêm sản phẩm vào giỏ hàng hoặc tăng số lượng nếu đã có.
   *
   * @param {D1Database} db
   * @param {Object} params
   * @param {string} [params.userId]
   * @param {string} [params.sessionIdentifier]
   * @param {string} params.productId
   * @param {number} [params.quantity=1]
   * @returns {Promise<Object>}
   */
  static async addItem(db, { userId = null, sessionIdentifier = null, productId, quantity = 1 }) {
    const cleanProductId = sanitizeString(productId);
    const qty = parseInt(quantity, 10);

    if (!cleanProductId) {
      throw new ValidationError("Mã sản phẩm không được để trống.");
    }

    if (!isValidQuantity(qty)) {
      throw new ValidationError("Số lượng sản phẩm phải là số nguyên từ 1 đến 1000.");
    }

    // 1. Kiểm tra sản phẩm trong database D1 và kênh bán lẻ
    const product = await ProductsRepository.findById(db, cleanProductId);
    if (!product || product.status !== "active") {
      throw new NotFoundError("Sản phẩm không tồn tại hoặc đã ngừng kinh doanh.");
    }
    await ProductsRepository.assertRetailAccessible(db, product);

    // 2. Tìm hoặc tạo giỏ hàng
    const cart = await CartsRepository.findOrCreateCart(db, { userId, sessionIdentifier });

    // 3. Kiểm tra giới hạn số lượng & tồn kho (hỗ trợ sản phẩm vô hạn `is_unlimited` và giới hạn túi mù 1/lần)
    const existingItem = await db.prepare(
      "SELECT id, quantity FROM cart_items WHERE cart_id = ? AND product_id = ?;"
    ).bind(cart.id, cleanProductId).first();

    const currentQty = existingItem ? Number(existingItem.quantity) : 0;
    const requestedTotalQty = currentQty + qty;

    if (!isValidQuantity(requestedTotalQty)) {
      throw new ValidationError("Tổng số lượng của mỗi sản phẩm trong giỏ hàng không được vượt quá 1000.");
    }

    if (product.product_type === "blind_box" && requestedTotalQty > 1) {
      throw new ValidationError("Mỗi lượt thêm túi mù chỉ hỗ trợ tối đa 1 sản phẩm trong giỏ hàng.");
    }

    if (!Boolean(product.is_unlimited) && requestedTotalQty > product.stock_quantity) {
      const available = Math.max(0, product.stock_quantity - currentQty);
      throw new ValidationError(
        available > 0
          ? `Bạn chỉ có thể thêm tối đa ${available} sản phẩm nữa vào giỏ hàng (Tồn kho: ${product.stock_quantity}).`
          : `Sản phẩm '${product.name}' đã đạt số lượng tối đa trong giỏ hàng (Tồn kho: ${product.stock_quantity}).`
      );
    }

    // 4. Lưu vào database
    await CartsRepository.addItem(db, {
      cartId: cart.id,
      productId: cleanProductId,
      quantity: qty,
    });

    return await CartsRepository.getCartWithItems(db, cart.id);
  }

  /**
   * Cập nhật số lượng của một mục trong giỏ hàng.
   *
   * @param {D1Database} db
   * @param {Object} params
   * @param {string} [params.userId]
   * @param {string} [params.sessionIdentifier]
   * @param {string} params.cartItemId
   * @param {number} params.quantity
   * @returns {Promise<Object>}
   */
  static async updateItemQuantity(db, { userId = null, sessionIdentifier = null, cartItemId, quantity }) {
    const cleanItemId = sanitizeString(cartItemId);
    const qty = parseInt(quantity, 10);

    if (!cleanItemId) {
      throw new ValidationError("Mã mục giỏ hàng không hợp lệ.");
    }

    if (isNaN(qty)) {
      throw new ValidationError("Số lượng không hợp lệ.");
    }

    const item = await CartsRepository.findItemById(db, cleanItemId);
    if (!item) {
      throw new NotFoundError("Mục giỏ hàng không tồn tại.");
    }

    // Xác minh quyền sở hữu giỏ hàng
    const cart = await db.prepare("SELECT * FROM carts WHERE id = ?;").bind(item.cart_id).first();
    if (!cart) {
      throw new NotFoundError("Giỏ hàng không tồn tại.");
    }

    this._assertCartOwnership(cart, userId, sessionIdentifier);

    // Nếu số lượng <= 0, tự động xóa mục khỏi giỏ hàng
    if (qty <= 0) {
      await CartsRepository.removeItemById(db, cart.id, cleanItemId);
      return await CartsRepository.getCartWithItems(db, cart.id);
    }

    if (!isValidQuantity(qty)) {
      throw new ValidationError("Số lượng sản phẩm phải từ 1 đến 1000.");
    }

    // Kiểm tra tồn kho của sản phẩm và kênh bán lẻ
    const product = await ProductsRepository.findById(db, item.product_id);
    if (!product || product.status !== "active") {
      throw new NotFoundError("Sản phẩm không còn hoạt động.");
    }
    await ProductsRepository.assertRetailAccessible(db, product);

    if (product.product_type === "blind_box" && qty > 1) {
      throw new ValidationError("Mỗi lượt thêm túi mù chỉ hỗ trợ tối đa 1 sản phẩm trong giỏ hàng.");
    }

    if (!Boolean(product.is_unlimited) && qty > product.stock_quantity) {
      throw new ValidationError(
        `Số lượng yêu cầu (${qty}) vượt quá số lượng hàng tồn kho (${product.stock_quantity}).`
      );
    }

    await CartsRepository.updateItemQuantity(db, cleanItemId, qty);
    return await CartsRepository.getCartWithItems(db, cart.id);
  }

  /**
   * Xóa một mục khỏi giỏ hàng.
   *
   * @param {D1Database} db
   * @param {Object} params
   * @param {string} [params.userId]
   * @param {string} [params.sessionIdentifier]
   * @param {string} params.cartItemId
   * @returns {Promise<Object>}
   */
  static async removeItem(db, { userId = null, sessionIdentifier = null, cartItemId }) {
    const cleanItemId = sanitizeString(cartItemId);
    if (!cleanItemId) {
      throw new ValidationError("Mã mục giỏ hàng không hợp lệ.");
    }

    const item = await CartsRepository.findItemById(db, cleanItemId);
    if (!item) {
      throw new NotFoundError("Mục giỏ hàng không tồn tại.");
    }

    const cart = await db.prepare("SELECT * FROM carts WHERE id = ?;").bind(item.cart_id).first();
    if (!cart) {
      throw new NotFoundError("Giỏ hàng không tồn tại.");
    }

    this._assertCartOwnership(cart, userId, sessionIdentifier);

    await CartsRepository.removeItemById(db, cart.id, cleanItemId);
    return await CartsRepository.getCartWithItems(db, cart.id);
  }

  /**
   * Xóa toàn bộ sản phẩm trong giỏ hàng.
   *
   * @param {D1Database} db
   * @param {Object} params
   * @param {string} [params.userId]
   * @param {string} [params.sessionIdentifier]
   * @returns {Promise<Object>}
   */
  static _assertCartOwnership(cart, userId, sessionIdentifier) {
    if (!userId && !sessionIdentifier) {
      throw new ForbiddenError("Không có quyền thao tác giỏ hàng khi thiếu định danh phiên.");
    }
    if (userId && cart.user_id !== userId) {
      throw new ForbiddenError("Bạn không có quyền thao tác mục giỏ hàng này.");
    }
    if (!userId && (cart.user_id || !cart.session_identifier || cart.session_identifier !== sessionIdentifier)) {
      throw new ForbiddenError("Bạn không có quyền thao tác mục giỏ hàng này.");
    }
  }

  static async clearCart(db, { userId = null, sessionIdentifier = null }) {
    const cart = await CartsRepository.findOrCreateCart(db, { userId, sessionIdentifier });
    await CartsRepository.clearCart(db, cart.id);
    return await CartsRepository.getCartWithItems(db, cart.id);
  }

  /**
   * Hợp nhất giỏ hàng khách vãng lai (Guest Cart) vào giỏ hàng tài khoản người dùng sau khi đăng nhập/đăng ký.
   *
   * @param {D1Database} db
   * @param {Object} params
   * @param {string} params.userId
   * @param {string|null} params.sessionIdentifier
   * @returns {Promise<{ cart: Object, mergedCount: number }>}
   */
  static async mergeGuestCart(db, { userId, sessionIdentifier }) {
    if (!userId || !sessionIdentifier) {
      const userCart = await this.getCart(db, { userId });
      return { cart: userCart, mergedCount: 0 };
    }

    // 1. Tìm giỏ hàng khách vãng lai
    const guestCart = await db.prepare(
      "SELECT * FROM carts WHERE session_identifier = ? AND status = 'active';"
    ).bind(sessionIdentifier).first();

    if (!guestCart) {
      const userCart = await this.getCart(db, { userId });
      return { cart: userCart, mergedCount: 0 };
    }

    const guestCartDetails = await CartsRepository.getCartWithItems(db, guestCart.id);
    if (!guestCartDetails || !guestCartDetails.items || guestCartDetails.items.length === 0) {
      const userCart = await this.getCart(db, { userId });
      return { cart: userCart, mergedCount: 0 };
    }

    // 2. Tìm hoặc tạo giỏ hàng cho tài khoản người dùng
    const userCart = await CartsRepository.findOrCreateCart(db, { userId });

    let mergedCount = 0;
    const now = new Date().toISOString();

    for (const item of guestCartDetails.items) {
      // Bỏ qua nếu sản phẩm không còn hoạt động, hết hàng (khi hữu hạn) hoặc không thuộc kênh bán lẻ
      const product = await ProductsRepository.findById(db, item.product_id);
      if (!product || product.status !== "active" || (!Boolean(product.is_unlimited) && product.stock_quantity <= 0)) {
        continue;
      }
      try {
        await ProductsRepository.assertRetailAccessible(db, product);
      } catch {
        continue;
      }

      let maxAllowed = Boolean(product.is_unlimited) ? 1000 : Math.min(1000, product.stock_quantity);
      if (product.product_type === "blind_box") {
        maxAllowed = Math.min(maxAllowed, 1);
      }
      if (maxAllowed < 1) continue;

      // Kiểm tra xem sản phẩm đã có trong user cart chưa
      const existing = await db.prepare(
        "SELECT id, quantity FROM cart_items WHERE cart_id = ? AND product_id = ?;"
      ).bind(userCart.id, item.product_id).first();

      if (existing) {
        const combinedQty = Math.min(maxAllowed, existing.quantity + item.quantity);
        await db.prepare(
          "UPDATE cart_items SET quantity = ?, updated_at = ? WHERE id = ?;"
        ).bind(combinedQty, now, existing.id).run();
      } else {
        const qty = Math.min(maxAllowed, item.quantity);
        await CartsRepository.addItem(db, {
          cartId: userCart.id,
          productId: item.product_id,
          quantity: qty,
        });
      }
      mergedCount += item.quantity;
    }

    // 3. Chuyển đổi và làm trống giỏ hàng khách vãng lai để tránh lặp lại
    await CartsRepository.convertCart(db, guestCart.id);
    await CartsRepository.clearCart(db, guestCart.id);

    const updatedUserCart = await CartsRepository.getCartWithItems(db, userCart.id);
    return {
      cart: updatedUserCart,
      mergedCount,
    };
  }
}
