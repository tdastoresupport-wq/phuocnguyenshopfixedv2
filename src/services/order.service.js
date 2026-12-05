/**
 * Service xử lý nghiệp vụ Đơn hàng (Order Service).
 *
 * Bảo đảm toàn vẹn:
 * - Gộp (deduplicate) các dòng trùng product_id trước khi kiểm tra và trừ kho.
 * - Tính giá và tổng tiền tuyệt đối tại server (Snapshot giá và nội dung bàn giao từ D1).
 * - Hỗ trợ cơ chế Idempotency nguyên tử, không lưu raw accessToken vào D1 và không xóa nhầm lease của request song song.
 * - Che thông tin cá nhân (PII masking) VÀ che toàn bộ thông tin tài khoản game trong `service_jobs` khi tra cứu không xác thực (chống IDOR).
 */

import { OrdersRepository } from "../db/orders.repository.js";
import { BlindBoxEngineService } from "./blindbox-engine.service.js";
import { FFBlindBoxEngineService } from "./ff-blindbox-engine.service.js";
import { FFBlindboxRepository } from "../db/ff-blindbox.repository.js";
import { ProductsRepository } from "../db/products.repository.js";
import { CartsRepository } from "../db/carts.repository.js";
import { InventoryCryptoService } from "./inventory-crypto.service.js";
import { generateRandomToken, sha256, timingSafeEqual } from "../lib/crypto.js";
import { ValidationError, NotFoundError, ConflictError, mapDatabaseFailure } from "../lib/errors.js";
import { isValidEmail, isValidQuantity, sanitizeString } from "../lib/validation.js";

/**
 * Che họ tên để bảo vệ danh tính công khai.
 */
export function maskName(name) {
  if (!name) return "";
  const parts = name.trim().split(/\s+/);
  if (parts.length === 1) {
    return parts[0].slice(0, 2) + "***";
  }
  return parts[0] + " ***";
}

/**
 * Che email để bảo vệ thông tin liên hệ.
 */
export function maskEmail(email) {
  if (!email || !email.includes("@")) return "***";
  const [local, domain] = email.split("@");
  const visible = local.length > 2 ? local.slice(0, 2) : local.slice(0, 1);
  return `${visible}***@${domain}`;
}

/**
 * Che số điện thoại.
 */
export function maskPhone(phone) {
  if (!phone) return null;
  const clean = phone.trim();
  if (clean.length < 6) return "***";
  return clean.slice(0, 3) + "****" + clean.slice(-3);
}

function parseStrictQuantity(rawQty) {
  if (typeof rawQty === "boolean" || rawQty === null || rawQty === undefined) return NaN;
  if (typeof rawQty === "string") {
    const trimmed = rawQty.trim();
    if (!/^\d+$/.test(trimmed)) return NaN;
    const n = Number(trimmed);
    return isValidQuantity(n) ? n : NaN;
  }
  if (typeof rawQty === "number" && isValidQuantity(rawQty)) {
    return rawQty;
  }
  return NaN;
}

export class OrderService {
  /**
   * Sinh mã đơn hàng ngẫu nhiên có độ entropy cao (ZX-YYMM-XXXXXXXX).
   */
  static generateOrderCode() {
    const datePrefix = new Date().toISOString().slice(2, 7).replace("-", "");
    const randomSuffix = generateRandomToken(4).toUpperCase();
    return `ZX-${datePrefix}-${randomSuffix}`;
  }

  /**
   * Tạo đơn hàng mới từ danh sách mục mua hoặc từ giỏ hàng.
   */
  static async createOrder(db, input) {
    const idempotencyKey = sanitizeString(input.idempotencyKey);
    const currentSessionOrUser = input.userId || input.sessionIdentifier || "guest";
    let claimedIdempotencyLease = false;

    // 1. Kiểm tra & Chiếm khóa Idempotency nguyên tử nếu có key
    if (idempotencyKey) {
      if (idempotencyKey.length > 128) {
        throw new ValidationError("Idempotency-Key không được vượt quá 128 ký tự.", { field: "idempotencyKey" });
      }

      const processingExpires = new Date(Date.now() + 2 * 60 * 1000).toISOString();

      try {
        await OrdersRepository.createProcessingRecord(db, {
          key: idempotencyKey,
          sessionOrUser: currentSessionOrUser,
          expiresAt: processingExpires,
        });
        claimedIdempotencyLease = true;
      } catch (err) {
        const msg = String(err?.message || "");
        if (!msg.includes("UNIQUE") && !msg.includes("SQLITE_CONSTRAINT")) {
          throw mapDatabaseFailure(err, "Không thể kiểm tra khóa chống trùng lặp đơn hàng.");
        }

        const existingRecord = await OrdersRepository.findIdempotencyRecord(db, idempotencyKey);
        if (!existingRecord) {
          throw new ConflictError("Yêu cầu đặt hàng đồng thời đang được xử lý. Vui lòng thử lại sau ít giây.");
        }
        if (existingRecord.session_or_user && existingRecord.session_or_user !== currentSessionOrUser) {
          throw new ConflictError("Khóa Idempotency-Key không hợp lệ hoặc thuộc về phiên giao dịch khác.");
        }
        if (existingRecord.status === "completed") {
          if (existingRecord.response_body) {
            return JSON.parse(existingRecord.response_body);
          }
          if (existingRecord.order_id) {
            const existingOrder = await OrdersRepository.findById(db, existingRecord.order_id);
            if (existingOrder) {
              delete existingOrder.access_token_hash;
              return { order: existingOrder, accessToken: null, idempotentReplay: true };
            }
          }
        }

        const claimed = await OrdersRepository.claimIdempotencyLease(db, {
          key: idempotencyKey,
          sessionOrUser: currentSessionOrUser,
          expiresAt: processingExpires,
        });
        if (!claimed) {
          const refreshed = await OrdersRepository.findIdempotencyRecord(db, idempotencyKey);
          if (refreshed?.status === "completed" && refreshed.response_body) {
            return JSON.parse(refreshed.response_body);
          }
          throw new ConflictError("Yêu cầu đặt hàng đang được xử lý. Vui lòng chờ trong giây lát và không nhấn lặp lại.");
        }
        claimedIdempotencyLease = true;
      }
    }

    try {
      const customerName = sanitizeString(input.customerName);
      const customerEmail = sanitizeString(input.customerEmail).toLowerCase();
      const customerPhone = sanitizeString(input.customerPhone);
      const shippingAddress = sanitizeString(input.shippingAddress);
      const rawPaymentMethod = sanitizeString(input.paymentMethod).toLowerCase() || "sepay";
      const ALLOWED_ORDER_PAYMENT_METHODS = new Set([
        "sepay",
        "payos",
        "momo",
        "wallet",
        "vietqr",
        "bank_transfer",
        "manual",
        "manual_review",
      ]);
      if (!ALLOWED_ORDER_PAYMENT_METHODS.has(rawPaymentMethod)) {
        throw new ValidationError("Phương thức thanh toán không hợp lệ.", { field: "paymentMethod" });
      }
      const paymentMethod = rawPaymentMethod;
      const note = sanitizeString(input.note);

      if (!customerName) {
        throw new ValidationError("Họ và tên người nhận không được để trống.", { field: "customerName" });
      }
      if (!isValidEmail(customerEmail)) {
        throw new ValidationError("Email khách hàng không hợp lệ.", { field: "customerEmail" });
      }

      let rawItems = input.items;
      let cartToConvert = null;

      // 2. Chỉ đọc từ giỏ hàng khi truyền rõ `fromCart === true` (hoặc không truyền trường `items` khi đặt từ giỏ)
      if (input.fromCart === true) {
        const cart = await CartsRepository.findOrCreateCart(db, {
          userId: input.userId,
          sessionIdentifier: input.sessionIdentifier,
        });
        const cartWithItems = await CartsRepository.getCartWithItems(db, cart.id);
        if (!cartWithItems || !cartWithItems.items || cartWithItems.items.length === 0) {
          throw new ValidationError("Giỏ hàng của bạn đang trống.");
        }
        rawItems = cartWithItems.items;
        cartToConvert = cart.id;
      }

      if (!Array.isArray(rawItems) || rawItems.length === 0) {
        throw new ValidationError("Đơn hàng phải chứa ít nhất một sản phẩm.", { field: "items" });
      }

      // 3. Deduplicate (gộp) các dòng sản phẩm trùng `product_id` trước khi kiểm tra và giữ tồn kho
      const mergedItemsMap = new Map();
      for (const item of rawItems) {
        const productId = sanitizeString(item?.productId || item?.product_id);
        if (!productId) {
          throw new ValidationError("Mã sản phẩm không hợp lệ.", { field: "productId" });
        }
        const quantity = parseStrictQuantity(item?.quantity);
        if (!Number.isSafeInteger(quantity)) {
          throw new ValidationError("Số lượng sản phẩm phải là số nguyên từ 1 đến 1000.", { field: "quantity" });
        }
        const nextTotalQty = (mergedItemsMap.get(productId) || 0) + quantity;
        if (!isValidQuantity(nextTotalQty)) {
          throw new ValidationError("Tổng số lượng của cùng một sản phẩm vượt quá giới hạn cho phép (1000).", {
            field: "quantity",
          });
        }
        mergedItemsMap.set(productId, nextTotalQty);
      }

      const uniqueProductIds = Array.from(mergedItemsMap.keys());
      const deliveryMap = await ProductsRepository.getDeliveryMapByProductIds(db, uniqueProductIds);

      let subtotal = 0;
      const snapshotItems = [];

      for (const [productId, quantity] of mergedItemsMap.entries()) {
        const product = await ProductsRepository.findById(db, productId);
        if (!product || (product.status !== "active" && product.status !== "out_of_stock")) {
          throw new NotFoundError(`Sản phẩm '${productId}' không tồn tại hoặc đã ngừng kinh doanh.`);
        }
        await ProductsRepository.assertRetailAccessible(db, product);

        const isUnlimited = Boolean(product.is_unlimited);

        if (!isUnlimited && (product.status === "out_of_stock" || product.stock_quantity < quantity)) {
          throw new ValidationError(
            `Sản phẩm '${product.name}' không đủ số lượng trong kho (Còn: ${product.stock_quantity}, Yêu cầu: ${quantity}). Tổng yêu cầu: ${quantity}.`,
            { code: "OUT_OF_STOCK", field: "items" }
          );
        }

        let ffPoolId = null;
        let itemDeliveryMode = product.delivery_mode || "static";

        const ffConfig = await FFBlindboxRepository.getProductConfig(db, product.id).catch(() => null);
        if (ffConfig && ffConfig.enabled === 1) {
          if (!input.userId) {
            throw new ValidationError("Vui lòng đăng nhập tài khoản ZevX để đặt mua Túi Mù Acc Free Fire.", {
              code: "LOGIN_REQUIRED_FOR_FF",
              field: "userId",
            });
          }
          const ffCheck = await FFBlindBoxEngineService.validateProductEligibility(db, product.id, quantity);
          ffPoolId = ffCheck.pool.id;
          itemDeliveryMode = "ff_blindbox";
        } else if (product.product_type === "blind_box") {
          // Túi mù chỉ phát đúng 1 phần thưởng trên mỗi dòng đơn hàng (ràng buộc UNIQUE order_item_id
          // ở order_blindbox_rewards): bắt buộc chặn mua số lượng > 1 để khách không bị thu tiền N lần mà nhận 1 quà.
          if (quantity > 1) {
            throw new ValidationError(
              `Sản phẩm túi mù '${product.name}' chỉ cho phép mua số lượng 1 mỗi đơn hàng. Vui lòng đặt từng lượt mở riêng.`,
              { code: "BLIND_BOX_QUANTITY_LIMIT", field: "quantity" }
            );
          }
          const bbCheck = await BlindBoxEngineService.validateBlindBoxAvailability(db, product);
          if (!bbCheck.available) {
            throw new ValidationError(bbCheck.reason, { code: "BLIND_BOX_EMPTY", field: "items" });
          }
        }

        const itemTotal = product.price * quantity;
        subtotal += itemTotal;

        snapshotItems.push({
          product_id: product.id,
          product_name_snapshot: product.name,
          product_sku_snapshot: product.sku,
          unit_price: product.price,
          quantity,
          total_price: itemTotal,
          delivery_mode: itemDeliveryMode,
          ff_pool_id: ffPoolId,
          delivery_content_snapshot: itemDeliveryMode === "ff_blindbox" ? null : (deliveryMap.get(product.id) || null),
          is_unlimited: isUnlimited ? 1 : 0,
          product_type: product.product_type || "digital",
          reward_pool_id: product.reward_pool_id || null,
        });
      }

      const discountAmount = 0;
      const totalAmount = subtotal - discountAmount;

      // 4. Sinh Access Token 32-byte an toàn (chỉ lưu mã băm SHA-256 vào D1, trả token rõ duy nhất 1 lần cho người mua)
      const accessToken = generateRandomToken(32);
      const accessTokenHash = await sha256(accessToken);

      let createdOrder = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        const orderCode = this.generateOrderCode();
        const orderData = {
          order_code: orderCode,
          user_id: input.userId || null,
          customer_name: customerName,
          customer_email: customerEmail,
          customer_phone: customerPhone || null,
          shipping_address: shippingAddress || null,
          subtotal,
          discount_amount: discountAmount,
          total_amount: totalAmount,
          payment_method: paymentMethod,
          note: note || null,
          idempotency_key: idempotencyKey || null,
          access_token_hash: accessTokenHash,
          payment_reference: orderCode,
          cart_id: cartToConvert,
          session_or_user: currentSessionOrUser,
        };

        try {
          createdOrder = await OrdersRepository.createOrder(db, orderData, snapshotItems);
          break;
        } catch (batchErr) {
          const msg = String(batchErr?.message || "");
          if (attempt < 2 && msg.includes("UNIQUE") && msg.includes("orders.order_code")) {
            continue;
          }
          throw batchErr;
        }
      }

      // Khởi tạo bản ghi giữ kho (Inventory Hold) cho các sản phẩm Túi Mù Acc Free Fire
      const createdItemRows = await db.prepare("SELECT id, product_id, quantity FROM order_items WHERE order_id = ?;").bind(createdOrder.id).all();
      const orderItemMap = new Map();
      for (const row of (createdItemRows?.results || [])) {
        orderItemMap.set(row.product_id, row);
      }

      for (const snap of snapshotItems) {
        if (snap.delivery_mode === "ff_blindbox" && snap.ff_pool_id) {
          const matchingRow = orderItemMap.get(snap.product_id);
          if (matchingRow) {
            await FFBlindBoxEngineService.createInventoryHold(db, {
              poolId: snap.ff_pool_id,
              orderId: createdOrder.id,
              orderItemId: matchingRow.id,
              userId: input.userId,
              quantity: snap.quantity,
            });
          }
        }
      }

      const safeOrder = { ...createdOrder };
      delete safeOrder.access_token_hash;

      const responsePayload = {
        order: safeOrder,
        accessToken,
      };

      if (idempotencyKey && claimedIdempotencyLease) {
        await OrdersRepository.updateIdempotencyRecord(db, idempotencyKey, {
          status: "completed",
          orderId: createdOrder.id,
          responseBody: JSON.stringify(responsePayload),
        }).catch(() => {});
      }

      return responsePayload;
    } catch (err) {
      // Chỉ giải phóng khóa idempotency nếu chính request này đã claim lease VÀ đơn hàng chưa được tạo
      if (idempotencyKey && claimedIdempotencyLease) {
        await OrdersRepository.updateIdempotencyRecord(db, idempotencyKey, {
          status: "failed",
        }).catch(() => {});
      }
      const msg = String(err?.message || "");
      if (
        msg.includes("NOT NULL constraint failed") &&
        (msg.includes("products.stock_quantity") || msg.includes("order_items.product_name_snapshot"))
      ) {
        throw new ValidationError("Sản phẩm đã hết hàng hoặc không đủ số lượng tồn kho để hoàn tất đơn hàng.", {
          code: "OUT_OF_STOCK",
        });
      }
      if (err instanceof ValidationError || err instanceof NotFoundError || err instanceof ConflictError) {
        throw err;
      }
      throw mapDatabaseFailure(err, "Không thể khởi tạo đơn hàng do lỗi cơ sở dữ liệu.");
    }
  }

  /**
   * Tra cứu đơn hàng theo mã đơn hàng, hỗ trợ xác thực qua Access Token hoặc phiên đăng nhập.
   * Che giấu PII, mã giao dịch VÀ toàn bộ dữ liệu tài khoản game trong `service_jobs` khi chưa xác thực.
   */
  static async getOrderByCode(db, orderCode, options = {}) {
    const cleanCode = sanitizeString(orderCode);
    if (!cleanCode) {
      throw new ValidationError("Mã đơn hàng không được để trống.");
    }

    let order;
    try {
      order = await OrdersRepository.findByOrderCode(db, cleanCode, { env: options.env });
    } catch (err) {
      throw mapDatabaseFailure(err, "Không thể tra cứu thông tin đơn hàng.");
    }

    if (!order) {
      throw new NotFoundError("Không tìm thấy đơn hàng tương ứng.");
    }

    const { accessToken, currentUser } = options;
    const isAdminViewer = Boolean(
      currentUser && (currentUser.role === "admin" || currentUser.role === "super_admin")
    );
    let isAuthorized = false;

    if (
      isAdminViewer ||
      (currentUser && order.user_id && currentUser.id === order.user_id)
    ) {
      isAuthorized = true;
    }

    if (!isAuthorized && accessToken && order.access_token_hash) {
      const candidateHash = await sha256(accessToken);
      if (timingSafeEqual(candidateHash, order.access_token_hash)) {
        isAuthorized = true;
      }
    }

    const result = { ...order };
    delete result.access_token_hash;
    result.is_authorized = isAuthorized;

    if (isAuthorized) {
      result.is_authenticated_view = true;
      await OrdersRepository.attachPaidDeliveries(db, result, { isAuthorized: true, env: options.env });

      if (Array.isArray(result.service_jobs)) {
        result.service_jobs = result.service_jobs.map((job) => {
          const cleanJob = { ...job };
          delete cleanJob.form_data_json;
          delete cleanJob.addons_snapshot_json;
          if (!isAdminViewer) {
            cleanJob.form_data = InventoryCryptoService.maskSensitiveFormFields(cleanJob.form_data);
            delete cleanJob.internal_notes;
            delete cleanJob.assigned_to_user_id;
          }
          return cleanJob;
        });
      }
    } else {
      // Che toàn bộ thông tin nhạy cảm PII + payment_reference + service_jobs credentials!
      result.customer_name = maskName(result.customer_name);
      result.customer_email = maskEmail(result.customer_email);
      result.customer_phone = maskPhone(result.customer_phone);
      result.shipping_address = "Đã ẩn theo chính sách bảo mật";
      result.note = null;
      result.payment_reference = null;
      result.is_authenticated_view = false;
      await OrdersRepository.attachPaidDeliveries(db, result, { isAuthorized: false, env: options.env });

      if (Array.isArray(result.service_jobs)) {
        result.service_jobs = result.service_jobs.map((job) => ({
          id: job.id,
          order_id: job.order_id,
          service_id: job.service_id,
          service_name_snapshot: job.service_name_snapshot,
          package_id: job.package_id,
          package_name_snapshot: job.package_name_snapshot,
          package_price_snapshot: job.package_price_snapshot,
          addons_snapshot: job.addons_snapshot || [],
          form_data: {},
          total_price: job.total_price,
          fulfillment_status: job.fulfillment_status,
          public_notes: job.public_notes || null,
          estimated_completion_time: job.estimated_completion_time || null,
          created_at: job.created_at,
          updated_at: job.updated_at,
          history: job.history || [],
        }));
      }
    }

    return result;
  }
}
