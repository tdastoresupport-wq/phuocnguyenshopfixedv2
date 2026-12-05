/**
 * Service xử lý Đơn hàng Bán sỉ cho Seller (Seller Wholesale Order Service).
 *
 * Tiêu chuẩn kiến trúc:
 * - Phân biệt tuyệt đối đơn hàng sỉ (order_channel = 'wholesale').
 * - Tính đơn giá tại Worker thông qua PricingTiersService (Snapshot giá và bậc giá).
 * - Giữ hàng nguyên tử (Atomic CAS Reservation) chống bán vượt tồn và race condition.
 * - Idempotency-Key chống tạo đơn lặp.
 * - Kiểm soát quyền sở hữu nghiêm ngặt (IDOR protection): Seller chỉ xem được đơn của chính mình.
 * - Tự động giải phóng kho khi hủy đơn chưa thanh toán.
 */

import { generateId, generateRandomToken, sha256 } from "../../lib/crypto.js";
import {
  ValidationError,
  NotFoundError,
  ForbiddenError,
  ConflictError,
  mapDatabaseFailure,
} from "../../lib/errors.js";
import { sanitizeString } from "../../lib/validation.js";
import { SellerCartService } from "./seller-cart.service.js";
import { PricingTiersService } from "../admin/pricing-tiers.service.js";
import { OrdersRepository } from "../../db/orders.repository.js";
import { KeyInventoryRepository } from "../../db/key-inventory.repository.js";
import { ProductsRepository } from "../../db/products.repository.js";
import { UsersRepository } from "../../db/users.repository.js";

export class SellerOrderService {
  /**
   * Sinh mã đơn hàng sỉ đặc thù: ZX-WH-YYMM-XXXX.
   */
  static generateWholesaleOrderCode() {
    const datePrefix = new Date().toISOString().slice(2, 7).replace("-", "");
    const randomSuffix = generateRandomToken(4).toUpperCase();
    return `ZX-WH-${datePrefix}-${randomSuffix}`;
  }

  /**
   * Khởi tạo đơn hàng bán sỉ từ giỏ hàng sỉ của Seller.
   */
  static async checkout(db, env, { userId, note, paymentMethod = "sepay", idempotencyKey }) {
    if (!userId) {
      throw new ForbiddenError("Yêu cầu đăng nhập tài khoản Seller để đặt đơn sỉ.");
    }

    const cleanIdempotencyKey = sanitizeString(idempotencyKey);
    let claimedIdempotency = false;

    if (cleanIdempotencyKey) {
      const expiresAt = new Date(Date.now() + 2 * 60 * 1000).toISOString();
      try {
        await OrdersRepository.createProcessingRecord(db, {
          key: cleanIdempotencyKey,
          sessionOrUser: userId,
          expiresAt,
        });
        claimedIdempotency = true;
      } catch (err) {
        const msg = String(err?.message || "");
        if (!msg.includes("UNIQUE") && !msg.includes("SQLITE_CONSTRAINT")) {
          throw mapDatabaseFailure(err, "Kiểm tra khóa chống trùng lặp đơn hàng sỉ.");
        }

        const existingRecord = await OrdersRepository.findIdempotencyRecord(db, cleanIdempotencyKey);
        if (existingRecord?.status === "completed" && existingRecord.response_body) {
          return JSON.parse(existingRecord.response_body);
        }
        throw new ConflictError("Yêu cầu đặt đơn sỉ đang được xử lý. Vui lòng không nhấn lặp lại.");
      }
    }

    try {
      // 1. Lấy thông tin tài khoản Seller
      const user = await UsersRepository.findById(db, userId);

      if (!user || user.status !== "active") {
        throw new ForbiddenError("Tài khoản người dùng không hoạt động.");
      }

      if (user.role !== "seller" && user.role !== "admin" && user.role !== "super_admin") {
        throw new ForbiddenError("Chỉ tài khoản có quyền Seller mới được đặt đơn sỉ.");
      }

      // Kiểm tra trạng thái hồ sơ seller (nếu có bị suspended riêng)
      const sellerProfile = await db.prepare("SELECT status FROM seller_profiles WHERE user_id = ?;").bind(userId).first();
      if (sellerProfile && sellerProfile.status === "suspended") {
        throw new ForbiddenError("Quyền Bán sỉ của tài khoản này hiện đang tạm khóa.");
      }

      // 2. Lấy giỏ hàng sỉ
      const cart = await SellerCartService.getCart(db, userId);
      if (!cart || !cart.items || cart.items.length === 0) {
        throw new ValidationError("Giỏ hàng sỉ của bạn đang trống.");
      }

      const now = new Date().toISOString();
      const orderId = generateId("ord_");
      const orderCode = this.generateWholesaleOrderCode();
      const accessToken = generateRandomToken(32);
      const accessTokenHash = await sha256(accessToken);

      let subtotal = 0;
      const snapshotItems = [];
      const statements = [];

      // 3. Duyệt qua từng sản phẩm trong giỏ và xác thực nghiêm ngặt kênh bán sỉ + giá + tồn kho
      for (const item of cart.items) {
        const product = await db
          .prepare(`
            SELECT p.*, c.access_scope AS category_scope
            FROM products p
            LEFT JOIN categories c ON p.category_id = c.id
            WHERE p.id = ?;
          `)
          .bind(item.product_id)
          .first();
        if (!product || product.status !== "active") {
          throw new ValidationError(`Sản phẩm '${item.name}' không còn kinh doanh.`);
        }
        const isWholesaleEligible =
          product.channel === "wholesale" ||
          product.channel === "both" ||
          product.category_scope === "seller_only";
        if (!isWholesaleEligible) {
          throw new ConflictError(
            `Sản phẩm '${product.name}' đã ngừng áp dụng cho kênh bán sỉ.`,
            "CART_ITEM_UNAVAILABLE"
          );
        }

        // Tính giá theo bậc số lượng tại Worker
        const priceCalc = await PricingTiersService.calculatePrice(db, product, item.quantity);
        subtotal += priceCalc.totalPrice;

        const itemId = generateId("item_");
        const isUnlimited = Boolean(product.is_unlimited);

        if (!isUnlimited && product.stock_quantity < item.quantity) {
          throw new ValidationError(
            `Sản phẩm '${product.name}' không đủ số lượng trong kho (Còn: ${product.stock_quantity}, Yêu cầu: ${item.quantity}).`,
            { code: "OUT_OF_STOCK" }
          );
        }

        const tierSnapshot = priceCalc.matchedTier ? JSON.stringify(priceCalc.matchedTier) : null;

        if (isUnlimited) {
          // Sản phẩm vô hạn: không trừ tồn kho, chỉ chạm updated_at (fail-closed nếu sản phẩm vừa bị vô hiệu hóa giữa chừng)
          statements.push(
            db.prepare(`
              UPDATE products
              SET updated_at = CASE
                    WHEN status != 'active' THEN NULL
                    ELSE ?
                  END
              WHERE id = ?;
            `).bind(now, product.id)
          );
        } else {
          // Trừ tồn kho nguyên tử kèm CAS: thiếu hàng → stock_quantity = NULL (vi phạm NOT NULL) → rollback toàn bộ batch
          // Đơn sỉ ghi nhận trước vào sold_count ngay lúc giữ hàng (PaymentService/WalletService/Admin Verify sẽ bỏ qua tăng trùng).
          statements.push(
            db.prepare(`
              UPDATE products
              SET status = CASE
                    WHEN status != 'active' OR stock_quantity < ? THEN status
                    WHEN (stock_quantity - ?) = 0 THEN 'out_of_stock'
                    ELSE 'active'
                  END,
                  stock_quantity = CASE
                    WHEN status != 'active' OR stock_quantity < ? THEN NULL
                    ELSE stock_quantity - ?
                  END,
                  sold_count = sold_count + ?,
                  updated_at = ?
              WHERE id = ?;
            `).bind(item.quantity, item.quantity, item.quantity, item.quantity, item.quantity, now, product.id)
          );
        }

        // Lưu snapshot chi tiết sản phẩm (CAS: nếu products UPDATE phía trên không thực thi, snapshot NULL → rollback toàn batch)
        statements.push(
          db.prepare(`
            INSERT INTO order_items (
              id, order_id, product_id, product_name_snapshot, product_sku_snapshot,
              unit_price, quantity, total_price, price_tier_snapshot, created_at
            ) VALUES (
              ?, ?, ?,
              CASE WHEN EXISTS (SELECT 1 FROM products WHERE id = ? AND updated_at = ?) THEN ? ELSE NULL END,
              ?, ?, ?, ?, ?, ?
            );
          `).bind(
            itemId,
            orderId,
            product.id,
            product.id,
            now,
            product.name,
            product.sku,
            priceCalc.unitPrice,
            item.quantity,
            priceCalc.totalPrice,
            tierSnapshot,
            now
          )
        );

        // Giữ hàng đối với kho Key tự động (key_pool) bằng CAS constraint
        if (product.delivery_mode === "key_pool") {
          statements.push(
            db.prepare(`
              UPDATE product_key_inventory
              SET status = 'reserved',
                  order_id = ?,
                  order_item_id = ?,
                  reserved_at = ?
              WHERE id IN (
                SELECT id FROM product_key_inventory
                WHERE product_id = ? AND status = 'available'
                ORDER BY id ASC
                LIMIT ?
              );
            `).bind(orderId, itemId, now, product.id, item.quantity)
          );

          // Ràng buộc CAS: nếu số key giữ được < item.quantity, quantity gán NULL gây lỗi NOT NULL và rollback toàn bộ transaction
          statements.push(
            db.prepare(`
              UPDATE order_items
              SET quantity = CASE
                WHEN (SELECT COUNT(*) FROM product_key_inventory WHERE order_item_id = ? AND status = 'reserved') = ?
                THEN quantity
                ELSE NULL
              END
              WHERE id = ?;
            `).bind(itemId, item.quantity, itemId)
          );
        }

        snapshotItems.push({
          id: itemId,
          product_id: product.id,
          name: product.name,
          sku: product.sku,
          unit_price: priceCalc.unitPrice,
          quantity: item.quantity,
          total_price: priceCalc.totalPrice,
          delivery_mode: product.delivery_mode,
        });
      }

      const totalAmount = subtotal;

      // 4. Tạo bản ghi đơn hàng chính
      statements.unshift(
        db.prepare(`
          INSERT INTO orders (
            id, order_code, user_id, customer_name, customer_email, customer_phone,
            subtotal, discount_amount, total_amount, payment_method, payment_status,
            order_status, order_channel, note, idempotency_key, access_token_hash,
            payment_reference, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 'unpaid', 'pending', 'wholesale', ?, ?, ?, ?, ?, ?);
        `).bind(
          orderId,
          orderCode,
          user.id,
          user.full_name || user.username,
          user.email,
          user.phone || null,
          subtotal,
          totalAmount,
          sanitizeString(paymentMethod) || "sepay",
          note ? sanitizeString(note) : null,
          cleanIdempotencyKey || null,
          accessTokenHash,
          orderCode,
          now,
          now
        )
      );

      // 5. Làm trống giỏ hàng sỉ sau khi tạo đơn thành công
      statements.push(
        db.prepare("DELETE FROM seller_cart_items WHERE cart_id = ?;").bind(cart.id)
      );

      // 6. Ghi nhận lịch sử trạng thái ban đầu
      const historyId = generateId("osh_");
      statements.push(
        db.prepare(`
          INSERT INTO order_status_history (id, order_id, old_status, new_status, changed_by, note, created_at)
          VALUES (?, ?, NULL, 'pending', ?, 'Tạo đơn hàng bán sỉ mới', ?);
        `).bind(historyId, orderId, user.id, now)
      );

      // Thực thi nguyên tử toàn bộ trong một D1 batch
      await db.batch(statements);

      // Đồng bộ lại tồn kho thực tế cho các sản phẩm key_pool
      for (const item of snapshotItems) {
        if (item.delivery_mode === "key_pool") {
          await KeyInventoryRepository.syncProductStock(db, item.product_id).catch(() => {});
        }
      }

      const createdOrder = await db.prepare(`
        SELECT id, order_code, user_id, customer_name, customer_email, subtotal, total_amount,
               payment_method, payment_status, order_status, order_channel, created_at, updated_at
        FROM orders
        WHERE id = ?;
      `).bind(orderId).first();

      const responsePayload = {
        order: {
          ...createdOrder,
          items: snapshotItems,
        },
        accessToken,
      };

      if (cleanIdempotencyKey && claimedIdempotency) {
        await OrdersRepository.updateIdempotencyRecord(db, cleanIdempotencyKey, {
          status: "completed",
          orderId,
          responseBody: JSON.stringify(responsePayload),
        }).catch(() => {});
      }

      return responsePayload;
    } catch (err) {
      if (cleanIdempotencyKey && claimedIdempotency) {
        await OrdersRepository.updateIdempotencyRecord(db, cleanIdempotencyKey, {
          status: "failed",
        }).catch(() => {});
      }

      const msg = String(err?.message || "");
      if (msg.includes("NOT NULL constraint failed") && msg.includes("order_items.quantity")) {
        throw new ValidationError("Sản phẩm trong kho không đủ để giữ hàng cho đơn sỉ này. Vui lòng giảm số lượng.", {
          code: "OUT_OF_STOCK",
        });
      }

      if (err instanceof ValidationError || err instanceof NotFoundError || err instanceof ForbiddenError || err instanceof ConflictError) {
        throw err;
      }

      throw mapDatabaseFailure(err, "Khởi tạo đơn hàng bán sỉ");
    }
  }

  /**
   * Xem danh sách các đơn hàng sỉ của chính Seller.
   */
  static async listMyOrders(db, userId, options = {}) {
    const page = Math.max(1, parseInt(options.page || "1", 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(options.limit || "20", 10) || 20));
    const offset = (page - 1) * limit;

    const where = ["o.user_id = ?", "o.order_channel = 'wholesale'"];
    const params = [userId];

    if (options.status && options.status !== "all") {
      where.push("o.order_status = ?");
      params.push(options.status);
    }

    if (options.payment_status && options.payment_status !== "all") {
      where.push("o.payment_status = ?");
      params.push(options.payment_status);
    }

    const whereClause = `WHERE ${where.join(" AND ")}`;

    const countRow = await db.prepare(`SELECT COUNT(*) AS total FROM orders o ${whereClause};`).bind(...params).first();
    const total = Number(countRow?.total || 0);

    const selectSql = `
      SELECT 
        o.id,
        o.order_code,
        o.subtotal,
        o.total_amount,
        o.payment_method,
        o.payment_status,
        o.order_status,
        o.paid_at,
        o.created_at,
        COUNT(oi.id) AS items_count,
        COALESCE(SUM(oi.quantity), 0) AS total_quantity
      FROM orders o
      LEFT JOIN order_items oi ON o.id = oi.order_id
      ${whereClause}
      GROUP BY o.id
      ORDER BY o.created_at DESC
      LIMIT ? OFFSET ?;
    `;

    const rows = await db.prepare(selectSql).bind(...params, limit, offset).all();

    return {
      orders: rows?.results || [],
      items: rows?.results || [],
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    };
  }

  /**
   * Lấy chi tiết đơn hàng sỉ (kèm bàn giao số nếu đã thanh toán hợp lệ).
   */
  static async getOrderDetail(db, env, { orderCode, userId, isAdmin = false }) {
    const cleanCode = sanitizeString(orderCode);
    if (!cleanCode) {
      throw new NotFoundError("Mã đơn hàng không hợp lệ.");
    }

    const order = await db.prepare(`
      SELECT 
        id, order_code, user_id, customer_name, customer_email, customer_phone,
        subtotal, total_amount, payment_method, payment_status, order_status,
        order_channel, note, paid_at, created_at, updated_at
      FROM orders
      WHERE order_code = ?;
    `).bind(cleanCode).first();

    if (!order) {
      throw new NotFoundError("Không tìm thấy đơn hàng yêu cầu.");
    }

    // Bảo vệ IDOR: Chỉ chủ đơn hàng hoặc Admin mới có quyền xem đơn sỉ
    if (!isAdmin && order.user_id !== userId) {
      throw new ForbiddenError("Bạn không có quyền truy cập đơn hàng này.");
    }

    // Lấy chi tiết các mục
    const itemsRows = await db.prepare(`
      SELECT 
        oi.id,
        oi.product_id,
        oi.product_name_snapshot,
        oi.product_sku_snapshot,
        oi.unit_price,
        oi.quantity,
        oi.total_price,
        oi.price_tier_snapshot,
        oi.delivery_content_snapshot,
        p.delivery_mode,
        p.thumbnail_url
      FROM order_items oi
      LEFT JOIN products p ON oi.product_id = p.id
      WHERE oi.order_id = ?
      ORDER BY oi.id ASC;
    `).bind(order.id).all();

    order.items = (itemsRows?.results || []).map((item) => {
      let tierInfo = null;
      try {
        tierInfo = item.price_tier_snapshot ? JSON.parse(item.price_tier_snapshot) : null;
      } catch {}
      return {
        ...item,
        price_tier: tierInfo,
      };
    });

    // Nếu đơn đã thanh toán hợp lệ ('paid') -> Giải mã và bàn giao Key/Nội dung
    if (order.payment_status === "paid") {
      await OrdersRepository.attachPaidDeliveries(db, order, { isAuthorized: true, env });
    } else {
      // Đơn chưa thanh toán: xóa toàn bộ delivery_content để bảo mật
      for (const item of order.items) {
        delete item.delivery_content;
        delete item.delivery_content_snapshot;
        delete item.delivered_keys;
      }
    }

    return order;
  }

  /**
   * Hủy đơn hàng sỉ chưa thanh toán và giải phóng toàn bộ license keys / tồn kho đang giữ.
   */
  static async cancelUnpaidOrder(db, { orderCode, userId, reason }) {
    const cleanCode = sanitizeString(orderCode);
    const order = await db.prepare("SELECT * FROM orders WHERE order_code = ?;").bind(cleanCode).first();

    if (!order) {
      throw new NotFoundError("Không tìm thấy đơn hàng cần hủy.");
    }

    if (order.user_id !== userId) {
      throw new ForbiddenError("Bạn không có quyền thao tác trên đơn hàng này.");
    }

    if (order.payment_status === "paid") {
      throw new ValidationError("Không thể tự hủy đơn hàng đã thanh toán thành công. Vui lòng liên hệ hỗ trợ.");
    }

    if (order.order_status === "cancelled") {
      return order; // Idempotent
    }

    const now = new Date().toISOString();
    const cleanReason = reason ? sanitizeString(reason) : "Người mua hủy đơn sỉ chưa thanh toán";

    const itemsRes = await db
      .prepare(`
        SELECT oi.product_id, oi.quantity, p.delivery_mode, p.is_unlimited
        FROM order_items oi
        JOIN products p ON p.id = oi.product_id
        WHERE oi.order_id = ?;
      `)
      .bind(order.id)
      .all();

    const validItems = (itemsRes?.results || []).filter((i) => i.product_id && i.quantity > 0);
    const totalItemsCount = validItems.reduce((acc, i) => acc + i.quantity, 0);

    const cancelBatch = [
      // 1. Atomic CAS hủy đơn: gán NULL nếu đơn không còn pending/chưa paid -> rollback toàn bộ batch!
      db.prepare(`
        UPDATE orders
        SET order_status = CASE
              WHEN order_status = 'pending' AND payment_status != 'paid' THEN 'cancelled'
              ELSE NULL
            END,
            payment_status = CASE
              WHEN payment_status = 'unpaid' THEN 'failed'
              ELSE payment_status
            END,
            updated_at = ?
        WHERE id = ?;
      `).bind(now, order.id),

      // 2. Đóng các phiên thanh toán đang pending (trạng thái hợp lệ theo CHECK constraint: 'failed')
      db.prepare(`
        UPDATE payment_transactions
        SET status = 'failed',
            failed_reason = ?,
            updated_at = ?
        WHERE order_id = ? AND status = 'pending';
      `).bind(cleanReason, now, order.id),

      // 3. Giải phóng license keys đang reserved
      db.prepare(`
        UPDATE product_key_inventory
        SET status = 'available',
            order_id = NULL,
            order_item_id = NULL,
            reserved_at = NULL,
            updated_at = ?
        WHERE order_id = ? AND status = 'reserved';
      `).bind(now, order.id),

      // 4. Bảo vệ chống hoàn kho kép (UNIQUE order_id)
      db.prepare(`
        INSERT INTO order_inventory_restorations (id, order_id, restored_at, restored_by, items_count, restoration_details, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?);
      `).bind(
        generateId("oir_"),
        order.id,
        now,
        userId,
        totalItemsCount,
        JSON.stringify({ reason: "seller_cancel_unpaid", items: validItems }),
        now
      ),

      // 5. Ghi lịch sử trạng thái đơn hàng
      db.prepare(`
        INSERT INTO order_status_history (id, order_id, old_status, new_status, changed_by, note, created_at)
        VALUES (?, ?, ?, 'cancelled', ?, ?, ?);
      `).bind(generateId("osh_"), order.id, order.order_status, userId, cleanReason, now),
    ];

    // 6. Hoàn kho cho sản phẩm tĩnh hữu hạn & hạ sold_count cho toàn bộ sản phẩm hữu hạn trong đơn sỉ bị hủy
    const staticQuantities = new Map();
    const poolSoldRevertQuantities = new Map();
    for (const it of validItems) {
      if (it.is_unlimited) continue;
      if (it.delivery_mode === "key_pool") {
        poolSoldRevertQuantities.set(it.product_id, (poolSoldRevertQuantities.get(it.product_id) || 0) + it.quantity);
      } else {
        staticQuantities.set(it.product_id, (staticQuantities.get(it.product_id) || 0) + it.quantity);
      }
    }
    for (const [productId, qty] of staticQuantities.entries()) {
      cancelBatch.push(
        db.prepare(`
          UPDATE products
          SET stock_quantity = stock_quantity + ?,
              sold_count = CASE WHEN sold_count >= ? THEN sold_count - ? ELSE 0 END,
              status = CASE
                WHEN status = 'out_of_stock' AND (stock_quantity + ?) > 0 THEN 'active'
                ELSE status
              END,
              updated_at = ?
          WHERE id = ?;
        `).bind(qty, qty, qty, qty, now, productId)
      );
    }
    for (const [productId, qty] of poolSoldRevertQuantities.entries()) {
      cancelBatch.push(
        db.prepare(`
          UPDATE products
          SET sold_count = CASE WHEN sold_count >= ? THEN sold_count - ? ELSE 0 END,
              updated_at = ?
          WHERE id = ?;
        `).bind(qty, qty, now, productId)
      );
    }

    try {
      await db.batch(cancelBatch);
    } catch (err) {
      const msg = String(err?.message || err?.errstr || "");
      const isRace =
        msg.includes("UNIQUE constraint") ||
        msg.includes("order_inventory_restorations") ||
        (msg.includes("NOT NULL constraint failed") && msg.includes("orders.order_status")) ||
        err?.errcode === 19 ||
        err?.errcode === 2067;

      if (isRace) {
        const fresh = await db.prepare("SELECT * FROM orders WHERE id = ?;").bind(order.id).first();
        if (fresh?.payment_status === "paid") {
          throw new ValidationError("Không thể tự hủy đơn hàng đã thanh toán thành công. Vui lòng liên hệ hỗ trợ.");
        }
        if (fresh?.order_status === "cancelled") {
          return fresh; // Đã hủy đồng thời — idempotent
        }
        throw new ConflictError("Trạng thái đơn hàng vừa thay đổi, vui lòng tải lại và thử lại.");
      }
      throw mapDatabaseFailure(err, "Không thể hủy đơn hàng sỉ.");
    }

    // 7. Đồng bộ tồn kho thực tế cho các sản phẩm key_pool từ số key available
    const syncedProducts = new Set();
    for (const it of validItems) {
      if (it.delivery_mode === "key_pool" && !syncedProducts.has(it.product_id)) {
        syncedProducts.add(it.product_id);
        await KeyInventoryRepository.syncProductStock(db, it.product_id).catch(() => {});
      }
    }

    return await db.prepare("SELECT * FROM orders WHERE id = ?;").bind(order.id).first();
  }
}
