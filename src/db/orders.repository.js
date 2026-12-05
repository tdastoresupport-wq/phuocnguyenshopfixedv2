/**
 * Repository thao tác với bảng orders, order_items, order_status_history
 * và idempotency_records trong Cloudflare D1.
 *
 * Bảo đảm toàn vẹn nguyên tử trong một D1 batch:
 * - Tạo đơn hàng (kèm mã tra cứu, access token hash, payment reference)
 * - Trừ tồn kho sản phẩm nguyên tử kèm tự động chuyển 'out_of_stock' khi hết hàng
 * - Hỗ trợ cờ is_unlimited: không trừ tồn kho sản phẩm vô hạn nhưng vẫn kiểm tra active
 * - Xác minh 1-row update cho từng sản phẩm để không bao giờ tạo đơn cho sản phẩm vừa bị xóa/ngừng bán
 * - Snapshot chi tiết sản phẩm và nội dung bàn giao tại thời điểm mua (`delivery_content_snapshot`)
 * - Chuyển đổi và làm trống giỏ hàng SAU khi trừ kho thành công
 * - Ghi nhận idempotency record hoàn tất nguyên tử (không lưu raw accessToken dạng rõ vào D1)
 * - Túi mù KHÔNG bốc thăm ở createOrder; chỉ mở quà sau khi đơn đã thanh toán ('paid')
 */

import { generateId } from "../lib/crypto.js";
import { ProductsRepository } from "./products.repository.js";
import { InventoryCryptoService } from "../services/inventory-crypto.service.js";
import { mapDatabaseFailure } from "../lib/errors.js";

export class OrdersRepository {
  /**
   * Đính kèm nội dung bàn giao tự động (link tải file / key / tài khoản / phần thưởng túi mù) vào order.items
   * CHỈ KHI đơn hàng đã thanh toán ('paid'), CHƯA hủy/hoàn tiền VÀ người xem đã xác thực quyền sở hữu.
   * Ưu tiên `delivery_content_snapshot` bất biến để đổi mật khẩu sản phẩm về sau không làm lộ tài khoản mới cho đơn cũ.
   */
  static async attachPaidDeliveries(db, order, { isAuthorized = false, env = null } = {}) {
    if (!order || !Array.isArray(order.items)) return order;

    const isEligiblePaidOrder =
      isAuthorized &&
      order.payment_status === "paid" &&
      order.order_status !== "cancelled" &&
      order.order_status !== "refunded";

    if (!isEligiblePaidOrder) {
      for (const item of order.items) {
        delete item.delivery_content;
        delete item.delivery_content_snapshot;
        delete item.delivered_keys;
        delete item.delivered_urls;
        delete item.unboxed_reward;
        delete item.unboxed_rewards;
      }
      return order;
    }

    const missingSnapshotProductIds = [];
    for (const item of order.items) {
      if (item.delivery_content_snapshot) {
        item.delivery_content = item.delivery_content_snapshot;
      } else if (item.product_id) {
        missingSnapshotProductIds.push(item.product_id);
      }
      delete item.delivery_content_snapshot;
    }

    if (missingSnapshotProductIds.length > 0) {
      const deliveryMap = await ProductsRepository.getDeliveryMapByProductIds(db, missingSnapshotProductIds);
      for (const item of order.items) {
        if (!item.delivery_content && item.product_id) {
          const fallbackContent = deliveryMap.get(item.product_id);
          if (fallbackContent) {
            item.delivery_content = fallbackContent;
          }
        }
      }
    }

    // Đính kèm key số đã giải mã cho đơn hàng đã thanh toán hợp lệ
    for (const item of order.items) {
      try {
        const keyRows = await db.prepare(
          "SELECT id, key_ciphertext, key_iv, key_fingerprint, status, delivered_at FROM product_key_inventory WHERE order_item_id = ? AND status = 'delivered' ORDER BY id ASC;"
        ).bind(item.id).all();

        if (keyRows?.results && keyRows.results.length > 0) {
          const decryptedKeys = [];
          for (const k of keyRows.results) {
            try {
              const rawKey = await InventoryCryptoService.decrypt(env, k.key_ciphertext, k.key_iv);
              decryptedKeys.push(rawKey);
            } catch {
              decryptedKeys.push("[Key đã được bảo vệ]");
            }
          }
          item.delivered_keys = decryptedKeys;
          item.delivery_content = decryptedKeys.join("\n");
        }
      } catch {
        // Bỏ qua nếu bảng chưa tồn tại trong migration cũ
      }

      // Legacy fallback cho product_blindbox_items (nếu có đơn cũ)
      try {
        const bbRows = await db.prepare(
          "SELECT id, url_ciphertext, url_iv, url_fingerprint, status, delivered_at FROM product_blindbox_items WHERE order_item_id = ? AND status = 'delivered' ORDER BY id ASC;"
        ).bind(item.id).all();

        if (bbRows?.results && bbRows.results.length > 0) {
          const decryptedUrls = [];
          for (const b of bbRows.results) {
            try {
              const rawPayload = await InventoryCryptoService.decrypt(env, b.url_ciphertext, b.url_iv);
              let title = "Vật phẩm Túi Mù";
              let finalUrl = rawPayload;
              if (rawPayload.includes("|")) {
                const pipeIdx = rawPayload.indexOf("|");
                title = rawPayload.slice(0, pipeIdx).trim();
                finalUrl = rawPayload.slice(pipeIdx + 1).trim();
              }
              let domain = "";
              try {
                domain = new URL(finalUrl).hostname;
              } catch {}
              decryptedUrls.push({
                id: b.id,
                title,
                url: finalUrl,
                domain,
              });
            } catch {
              decryptedUrls.push({
                id: b.id,
                title: "Vật phẩm Túi Mù",
                url: "",
                domain: "",
              });
            }
          }
          item.delivered_urls = decryptedUrls;
          item.delivery_content = decryptedUrls
            .map((u) => (u.title ? `${u.title} | ${u.url}` : u.url))
            .join("\n");
        }
      } catch {
        // Bỏ qua nếu bảng chưa tồn tại
      }
    }

    // Đính kèm phần thưởng Túi Mù từ bảng order_blindbox_rewards (chuẩn mới Reward Pool)
    try {
      const rewardRows = await db.prepare(
        "SELECT id, order_item_id, product_id, pool_id, reward_item_id, reward_title_snapshot, reward_type_snapshot, reward_content_snapshot, weight_snapshot, awarded_at FROM order_blindbox_rewards WHERE order_id = ? ORDER BY id ASC;"
      ).bind(order.id).all();

      if (rewardRows?.results && rewardRows.results.length > 0) {
        const rewardMap = new Map();
        for (const rw of rewardRows.results) {
          rewardMap.set(rw.order_item_id, rw);
        }

        for (const item of order.items) {
          const reward = rewardMap.get(item.id);
          if (reward) {
            let domain = "";
            if (reward.reward_type_snapshot === "url" && reward.reward_content_snapshot) {
              try {
                domain = new URL(reward.reward_content_snapshot).hostname;
              } catch {}
            }
            item.unboxed_reward = {
              id: reward.id,
              title: reward.reward_title_snapshot,
              type: reward.reward_type_snapshot,
              content: reward.reward_content_snapshot,
              domain,
              weight: reward.weight_snapshot,
              awarded_at: reward.awarded_at,
            };
            if (!item.delivery_content) {
              item.delivery_content = reward.reward_content_snapshot;
            }
          }
        }
      }
    } catch {
      // Bỏ qua nếu bảng chưa tồn tại
    }

    // Đính kèm tài khoản Túi Mù Free Fire từ bảng ff_blindbox_account_deliveries
    try {
      const ffDeliveryRows = await db.prepare(`
        SELECT d.id, d.order_item_id, d.unit_index, d.rarity_snapshot, d.weight_snapshot,
               d.public_metadata_snapshot, d.delivered_at,
               a.payload_ciphertext, a.payload_iv
        FROM ff_blindbox_account_deliveries d
        JOIN ff_blindbox_accounts a ON a.id = d.inventory_id
        WHERE d.order_id = ?
        ORDER BY d.unit_index ASC, d.delivered_at ASC;
      `).bind(order.id).all();

      if (ffDeliveryRows?.results && ffDeliveryRows.results.length > 0) {
        const ffMap = new Map();
        for (const row of ffDeliveryRows.results) {
          if (!ffMap.has(row.order_item_id)) {
            ffMap.set(row.order_item_id, []);
          }

          let decryptedCreds = null;
          try {
            if (row.payload_ciphertext && row.payload_iv) {
              const decryptedRaw = await InventoryCryptoService.decrypt(env, row.payload_ciphertext, row.payload_iv);
              decryptedCreds = JSON.parse(decryptedRaw);
            }
          } catch {
            decryptedCreds = { account_id: "[Tài khoản đã bảo vệ]", account_key: "[Vui lòng liên hệ hỗ trợ]" };
          }

          let meta = {};
          try {
            meta = row.public_metadata_snapshot ? JSON.parse(row.public_metadata_snapshot) : {};
          } catch {}

          ffMap.get(row.order_item_id).push({
            id: row.id,
            unit_index: row.unit_index,
            rarity_tier: row.rarity_snapshot,
            weight: row.weight_snapshot,
            metadata: meta,
            credentials: decryptedCreds,
            delivered_at: row.delivered_at,
          });
        }

        for (const item of order.items) {
          const list = ffMap.get(item.id);
          if (list && list.length > 0) {
            item.ff_deliveries = list;
            item.unboxed_ff_accounts = list;
            if (!item.delivery_content) {
              item.delivery_content = list.map((a, idx) => {
                const creds = a.credentials || {};
                const idPart = creds.account_id ? `UID/ID: ${creds.account_id}` : `ID: [Bảo vệ]`;
                const passPart = creds.account_key ? `Pass: ${creds.account_key}` : `Pass: [Bảo vệ]`;
                return `[Acc #${idx + 1} - ${a.rarity_tier?.toUpperCase()}] ${idPart} | ${passPart}`;
              }).join("\n");
            }
          }
        }
      }
    } catch {
      // Bỏ qua nếu bảng chưa tồn tại
    }

    return order;
  }

  /**
   * Tạo đơn hàng mới cùng chi tiết sản phẩm snapshot, trừ tồn kho (nếu hữu hạn), làm trống giỏ và lưu idempotency nguyên tử.
   */
  static async createOrder(db, orderData, items) {
    const orderId = generateId("ord_");
    const now = new Date().toISOString();

    const orderSql = `
      INSERT INTO orders (
        id, order_code, user_id, customer_name, customer_email, customer_phone,
        shipping_address, subtotal, discount_amount, total_amount,
        payment_method, payment_status, order_status, note,
        idempotency_key, access_token_hash, payment_reference,
        created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unpaid', 'pending', ?, ?, ?, ?, ?, ?);
    `;

    const statements = [
      db.prepare(orderSql).bind(
        orderId,
        orderData.order_code,
        orderData.user_id || null,
        orderData.customer_name,
        orderData.customer_email,
        orderData.customer_phone || null,
        orderData.shipping_address || null,
        orderData.subtotal,
        orderData.discount_amount || 0,
        orderData.total_amount,
        orderData.payment_method || "sepay",
        orderData.note || null,
        orderData.idempotency_key || null,
        orderData.access_token_hash || null,
        orderData.payment_reference || null,
        now,
        now
      ),
    ];

    const createdItemRows = [];

    // Trừ tồn kho trước (chỉ khi không vô hạn), sau đó chèn order_items có kiểm chứng EXISTS(updated_at = now) để chặn zero-row update!
    for (const item of items) {
      const itemId = generateId("oi_");
      if (item.product_id) {
        const isUnlimited = Boolean(item.is_unlimited);
        if (isUnlimited) {
          // Vô hạn sản phẩm: Không trừ tồn kho, chỉ kiểm tra sản phẩm active và cập nhật updated_at
          statements.push(
            db.prepare(
              `UPDATE products
               SET updated_at = CASE
                     WHEN status != 'active' THEN NULL
                     ELSE ?
                   END
               WHERE id = ?;`
            ).bind(now, item.product_id)
          );
        } else {
          // Sản phẩm hữu hạn: Trừ tồn kho nguyên tử kèm CAS check
          statements.push(
            db.prepare(
              `UPDATE products
               SET status = CASE
                     WHEN status != 'active' OR stock_quantity < ? THEN status
                     WHEN (stock_quantity - ?) = 0 THEN 'out_of_stock'
                     ELSE 'active'
                   END,
                   stock_quantity = CASE
                     WHEN status != 'active' OR stock_quantity < ? THEN NULL
                     ELSE stock_quantity - ?
                   END,
                   updated_at = ?
               WHERE id = ?;`
            ).bind(item.quantity, item.quantity, item.quantity, item.quantity, now, item.product_id)
          );
        }

        statements.push(
          db.prepare(
            `INSERT INTO order_items (
               id, order_id, product_id, product_name_snapshot, product_sku_snapshot,
               unit_price, quantity, total_price, delivery_content_snapshot, created_at
             )
             VALUES (
               ?, ?, ?,
               CASE WHEN EXISTS (SELECT 1 FROM products WHERE id = ? AND updated_at = ?) THEN ? ELSE NULL END,
               ?, ?, ?, ?, ?, ?
             );`
          ).bind(
            itemId,
            orderId,
            item.product_id,
            item.product_id,
            now,
            item.product_name_snapshot,
            item.product_sku_snapshot,
            item.unit_price,
            item.quantity,
            item.total_price,
            item.delivery_content_snapshot || null,
            now
          )
        );

        // Phân phối ngẫu nhiên Key từ kho và bảo vệ bằng CAS Constraint
        if (item.delivery_mode === "key_pool") {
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
                ORDER BY RANDOM()
                LIMIT ?
              );
            `).bind(orderId, itemId, now, item.product_id, item.quantity)
          );

          // Atomic check: nếu số key giữ được < item.quantity, quantity gán NULL gây lỗi NOT NULL và rollback toàn bộ transaction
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

        // Phân phối ngẫu nhiên Link Túi Mù (Migration 0019 blindbox_pool cũ không dùng Reward Pool) và bảo vệ bằng CAS Constraint
        if (item.delivery_mode === "blindbox_pool" && item.product_type !== "blind_box" && !item.reward_pool_id) {
          statements.push(
            db.prepare(`
              UPDATE product_blindbox_items
              SET status = 'reserved',
                  order_id = ?,
                  order_item_id = ?,
                  reserved_at = ?
              WHERE id IN (
                SELECT id FROM product_blindbox_items
                WHERE product_id = ? AND status = 'available'
                ORDER BY RANDOM()
                LIMIT ?
              );
            `).bind(orderId, itemId, now, item.product_id, item.quantity)
          );

          statements.push(
            db.prepare(`
              UPDATE order_items
              SET quantity = CASE
                WHEN (SELECT COUNT(*) FROM product_blindbox_items WHERE order_item_id = ? AND status = 'reserved') = ?
                THEN quantity
                ELSE NULL
              END
              WHERE id = ?;
            `).bind(itemId, item.quantity, itemId)
          );
        }

        // LƯU Ý BẢO MẬT CHO REWARD POOLS (Migration 0020):
        // Phần thưởng từ Reward Pool độc lập KHÔNG bốc thăm ở createOrder;
        // chỉ bốc thăm ngẫu nhiên bằng Web Crypto SAU KHI đơn hàng thanh toán thành công ('paid').
      } else {
        statements.push(
          db.prepare(
            `INSERT INTO order_items (
               id, order_id, product_id, product_name_snapshot, product_sku_snapshot,
               unit_price, quantity, total_price, delivery_content_snapshot, created_at
             )
             VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?);`
          ).bind(
            itemId,
            orderId,
            item.product_name_snapshot,
            item.product_sku_snapshot,
            item.unit_price,
            item.quantity,
            item.total_price,
            item.delivery_content_snapshot || null,
            now
          )
        );
      }

      createdItemRows.push({
        id: itemId,
        order_id: orderId,
        product_id: item.product_id || null,
        product_name_snapshot: item.product_name_snapshot,
        product_sku_snapshot: item.product_sku_snapshot,
        unit_price: item.unit_price,
        quantity: item.quantity,
        total_price: item.total_price,
        created_at: now,
      });
    }

    // Chỉ chuyển đổi và xóa giỏ hàng TRONG cùng transaction nguyên tử sau khi trừ kho
    if (orderData.cart_id) {
      statements.push(
        db.prepare("UPDATE carts SET status = 'converted', updated_at = ? WHERE id = ?;").bind(now, orderData.cart_id),
        db.prepare("DELETE FROM cart_items WHERE cart_id = ?;").bind(orderData.cart_id)
      );
    }

    const historyId = generateId("osh_");
    statements.push(
      db.prepare(
        `INSERT INTO order_status_history (id, order_id, old_status, new_status, changed_by, note, created_at)
         VALUES (?, ?, NULL, 'pending', ?, 'Đơn hàng được khởi tạo thành công.', ?);`
      ).bind(historyId, orderId, orderData.user_id || null, now)
    );

    // Lưu bản ghi Idempotency hoàn tất nguyên tử KHÔNG chứa raw accessToken dạng rõ
    if (orderData.idempotency_key) {
      const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
      const safeOrderSnapshot = {
        id: orderId,
        order_code: orderData.order_code,
        user_id: orderData.user_id || null,
        customer_name: orderData.customer_name,
        customer_email: orderData.customer_email,
        customer_phone: orderData.customer_phone || null,
        shipping_address: orderData.shipping_address || null,
        subtotal: orderData.subtotal,
        discount_amount: orderData.discount_amount || 0,
        total_amount: orderData.total_amount,
        payment_method: orderData.payment_method || "sepay",
        payment_status: "unpaid",
        order_status: "pending",
        note: orderData.note || null,
        idempotency_key: orderData.idempotency_key,
        payment_reference: orderData.payment_reference || null,
        created_at: now,
        updated_at: now,
        items: createdItemRows,
        history: [
          {
            id: historyId,
            order_id: orderId,
            old_status: null,
            new_status: "pending",
            changed_by: orderData.user_id || null,
            note: "Đơn hàng được khởi tạo thành công.",
            created_at: now,
          },
        ],
      };

      const safeSerializedResponse = JSON.stringify({
        order: safeOrderSnapshot,
        accessToken: null,
        idempotentReplay: true,
      });

      statements.push(
        db.prepare(`
          INSERT INTO idempotency_records (key, scope, session_or_user, status, order_id, response_body, created_at, expires_at)
          VALUES (?, 'checkout', ?, 'completed', ?, ?, ?, ?)
          ON CONFLICT(key) DO UPDATE SET
            status = 'completed',
            order_id = excluded.order_id,
            response_body = excluded.response_body;
        `).bind(
          orderData.idempotency_key,
          orderData.session_or_user || orderData.user_id || "guest",
          orderId,
          safeSerializedResponse,
          now,
          expiresAt
        )
      );
    }

    await db.batch(statements);

    return await this.findById(db, orderId);
  }

  /**
   * Lấy chi tiết đơn hàng theo ID.
   */
  static async findById(db, orderId) {
    const order = await db.prepare("SELECT * FROM orders WHERE id = ?;").bind(orderId).first();
    if (!order) return null;

    const itemsResult = await db.prepare(
      "SELECT * FROM order_items WHERE order_id = ? ORDER BY created_at ASC, id ASC;"
    ).bind(orderId).all();
    order.items = (itemsResult?.results || []).map((item) => {
      const clean = { ...item };
      delete clean.delivery_content_snapshot;
      return clean;
    });

    const historyResult = await db.prepare(
      "SELECT * FROM order_status_history WHERE order_id = ? ORDER BY created_at ASC, id ASC;"
    ).bind(orderId).all();
    order.history = historyResult?.results || [];

    return order;
  }

  /**
   * Lấy thông tin đơn hàng theo Mã Đơn Hàng (Order Code).
   */
  static async findByOrderCode(db, orderCode, options = {}) {
    const order = await db.prepare("SELECT * FROM orders WHERE order_code = ?;").bind(orderCode).first();
    if (!order) return null;

    const itemsResult = await db.prepare(
      "SELECT * FROM order_items WHERE order_id = ? ORDER BY created_at ASC, id ASC;"
    ).bind(order.id).all();
    order.items = (itemsResult?.results || []).map((item) => {
      const clean = { ...item };
      delete clean.delivery_content_snapshot;
      return clean;
    });

    const historyResult = await db.prepare(
      "SELECT * FROM order_status_history WHERE order_id = ? ORDER BY created_at ASC, id ASC;"
    ).bind(order.id).all();
    order.history = historyResult?.results || [];

    const serviceJobsResult = await db.prepare(
      "SELECT * FROM service_orders WHERE order_id = ? ORDER BY created_at ASC, id ASC;"
    ).bind(order.id).all();
    const serviceJobs = serviceJobsResult?.results || [];
    for (const job of serviceJobs) {
      job.addons_snapshot = job.addons_snapshot_json ? JSON.parse(job.addons_snapshot_json) : [];
      job.form_data = await InventoryCryptoService.decryptFormDataJson(job.form_data_json, options?.env);
      delete job.addons_snapshot_json;
      delete job.form_data_json;
      const sjHistory = await db.prepare(
        "SELECT id, job_id, previous_status, new_status, changed_by_name, note, is_public, created_at FROM service_job_history WHERE job_id = ? AND is_public = 1 ORDER BY created_at ASC, id ASC;"
      ).bind(job.id).all();
      job.history = sjHistory?.results || [];
    }
    order.service_jobs = serviceJobs;

    return order;
  }

  /**
   * Lấy danh sách đơn hàng của người dùng.
   */
  static async findByUserId(db, userId, options = {}) {
    const limit = Math.min(50, Math.max(1, parseInt(options.limit || "20", 10) || 20));
    const offset = Math.max(0, parseInt(options.offset || "0", 10) || 0);

    const sql = `
      SELECT id, order_code, subtotal, discount_amount, total_amount, payment_status, order_status, created_at
      FROM orders
      WHERE user_id = ?
      ORDER BY created_at DESC, id DESC
      LIMIT ? OFFSET ?;
    `;
    const result = await db.prepare(sql).bind(userId, limit, offset).all();
    return result?.results || [];
  }

  /**
   * Lấy danh sách đơn hàng có phân trang và bộ lọc trạng thái cho khách hàng đăng nhập.
   */
  static async findByUserIdPaginated(db, userId, options = {}) {
    const page = Math.max(1, parseInt(options.page || "1", 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(options.limit || "10", 10) || 10));
    const offset = (page - 1) * limit;
    const status = options.status ? options.status.trim().toLowerCase() : null;

    let countSql = "SELECT COUNT(*) AS total FROM orders WHERE user_id = ?";
    let selectSql = `
      SELECT id, order_code, subtotal, discount_amount, total_amount, payment_method, payment_status, order_status, created_at
      FROM orders
      WHERE user_id = ?
    `;
    const params = [userId];

    if (status) {
      countSql += " AND (order_status = ? OR payment_status = ?)";
      selectSql += " AND (order_status = ? OR payment_status = ?)";
      params.push(status, status);
    }

    selectSql += " ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?;";

    const countRow = await db.prepare(countSql).bind(...params).first();
    const total = Number(countRow?.total || 0);
    const totalPages = Math.max(1, Math.ceil(total / limit));

    const result = await db.prepare(selectSql).bind(...params, limit, offset).all();
    const items = result?.results || [];

    return {
      items,
      total,
      page,
      limit,
      totalPages,
    };
  }

  /**
   * Lấy chi tiết đơn hàng thuộc quyền sở hữu của user (chống IDOR, loại bỏ ghi chú nội bộ nhân sự).
   */
  static async findUserOrderByCode(db, userId, orderCode, options = {}) {
    const order = await db.prepare(
      "SELECT * FROM orders WHERE order_code = ? AND user_id = ?;"
    ).bind(orderCode, userId).first();

    if (!order) return null;

    const itemsResult = await db.prepare(
      "SELECT * FROM order_items WHERE order_id = ? ORDER BY created_at ASC, id ASC;"
    ).bind(order.id).all();
    order.items = itemsResult?.results || [];

    const historyResult = await db.prepare(
      "SELECT * FROM order_status_history WHERE order_id = ? ORDER BY created_at ASC, id ASC;"
    ).bind(order.id).all();
    order.history = historyResult?.results || [];

    const serviceJobsResult = await db.prepare(
      "SELECT * FROM service_orders WHERE order_id = ? ORDER BY created_at ASC, id ASC;"
    ).bind(order.id).all();
    const serviceJobs = serviceJobsResult?.results || [];
    for (const job of serviceJobs) {
      job.addons_snapshot = job.addons_snapshot_json ? JSON.parse(job.addons_snapshot_json) : [];
      const decryptedFormData = await InventoryCryptoService.decryptFormDataJson(job.form_data_json, options?.env);
      job.form_data = InventoryCryptoService.maskSensitiveFormFields(decryptedFormData);
      delete job.addons_snapshot_json;
      delete job.form_data_json;
      delete job.internal_notes;
      delete job.assigned_to_user_id;
      const sjHistory = await db.prepare(
        "SELECT id, job_id, previous_status, new_status, changed_by_name, note, is_public, created_at FROM service_job_history WHERE job_id = ? AND is_public = 1 ORDER BY created_at ASC, id ASC;"
      ).bind(job.id).all();
      job.history = sjHistory?.results || [];
    }
    order.service_jobs = serviceJobs;

    await this.attachPaidDeliveries(db, order, { isAuthorized: true, env: options?.env });
    delete order.access_token_hash;

    return order;
  }

  /**
   * Thống kê tổng quan đơn hàng cho dashboard cá nhân từ dữ liệu thực tế D1.
   * Chỉ tính `total_spent` trên các đơn đã thanh toán thực tế và không bị hủy/hoàn tiền!
   */
  static async getAccountDashboardStats(db, userId) {
    try {
      const totalOrdersRow = await db
        .prepare("SELECT COUNT(*) AS total FROM orders WHERE user_id = ?;")
        .bind(userId)
        .first();
      const totalSpentRow = await db
        .prepare(
          `SELECT COALESCE(SUM(total_amount), 0) AS total
           FROM orders
           WHERE user_id = ?
             AND payment_status = 'paid'
             AND order_status NOT IN ('cancelled', 'refunded');`
        )
        .bind(userId)
        .first();
      const pendingRow = await db
        .prepare("SELECT COUNT(*) AS total FROM orders WHERE user_id = ? AND order_status IN ('pending', 'processing', 'shipping');")
        .bind(userId)
        .first();
      const completedRow = await db
        .prepare("SELECT COUNT(*) AS total FROM orders WHERE user_id = ? AND order_status = 'completed';")
        .bind(userId)
        .first();

      const recentOrders = await db.prepare(`
        SELECT id, order_code, total_amount, payment_status, order_status, created_at
        FROM orders
        WHERE user_id = ?
        ORDER BY created_at DESC, id DESC
        LIMIT 5;
      `).bind(userId).all();

      return {
        total_orders: Number(totalOrdersRow?.total || 0),
        total_spent: Number(totalSpentRow?.total || 0),
        pending_orders: Number(pendingRow?.total || 0),
        completed_orders: Number(completedRow?.total || 0),
        recent_orders: recentOrders?.results || [],
      };
    } catch (err) {
      throw mapDatabaseFailure(err, "Không thể tải thống kê tài khoản từ cơ sở dữ liệu.");
    }
  }

  /**
   * Cập nhật trạng thái đơn hàng và lưu lịch sử.
   */
  static async updateStatus(db, orderId, newStatus, changedBy = null, note = null) {
    const currentOrder = await db.prepare("SELECT order_status FROM orders WHERE id = ?;").bind(orderId).first();
    const oldStatus = currentOrder?.order_status || null;
    const now = new Date().toISOString();

    const historyId = generateId("osh_");

    await db.batch([
      db.prepare("UPDATE orders SET order_status = ?, updated_at = ? WHERE id = ?;").bind(newStatus, now, orderId),
      db.prepare(
        "INSERT INTO order_status_history (id, order_id, old_status, new_status, changed_by, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?);"
      ).bind(historyId, orderId, oldStatus, newStatus, changedBy, note, now),
    ]);

    return await this.findById(db, orderId);
  }

  /**
   * Tra cứu bản ghi Idempotency.
   */
  static async findIdempotencyRecord(db, key) {
    return await db.prepare("SELECT * FROM idempotency_records WHERE key = ?;").bind(key).first();
  }

  /**
   * Tạo bản ghi Idempotency trạng thái processing.
   */
  static async createProcessingRecord(db, { key, sessionOrUser, expiresAt }) {
    const now = new Date().toISOString();
    await db.prepare(`
      INSERT INTO idempotency_records (key, scope, session_or_user, status, created_at, expires_at)
      VALUES (?, 'checkout', ?, 'processing', ?, ?);
    `).bind(key, sessionOrUser, now, expiresAt).run();
  }

  /**
   * Chiếm quyền xử lý lại (CAS lease) cho Idempotency-Key từng failed hoặc đã hết hạn processing.
   */
  static async claimIdempotencyLease(db, { key, sessionOrUser, expiresAt }) {
    const now = new Date().toISOString();
    return await db
      .prepare(
        `UPDATE idempotency_records
         SET status = 'processing',
             expires_at = ?
         WHERE key = ?
           AND session_or_user = ?
           AND (status = 'failed' OR (status = 'processing' AND julianday(expires_at) <= julianday(?)))
         RETURNING *;`
      )
      .bind(expiresAt, key, sessionOrUser, now)
      .first();
  }

  /**
   * Cập nhật bản ghi Idempotency (bảo vệ không bao giờ ghi đè bản ghi đã completed).
   */
  static async updateIdempotencyRecord(db, key, { status, orderId = null, responseBody = null }) {
    if (status === "failed") {
      await db.prepare(`
        UPDATE idempotency_records
        SET status = 'failed'
        WHERE key = ? AND status = 'processing' AND order_id IS NULL;
      `).bind(key).run();
      return;
    }

    await db.prepare(`
      UPDATE idempotency_records
      SET status = ?, order_id = ?, response_body = ?
      WHERE key = ?;
    `).bind(status, orderId, responseBody, key).run();
  }
}
