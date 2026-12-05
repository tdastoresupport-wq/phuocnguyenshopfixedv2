/**
 * Service nghiệp vụ Dịch Vụ Cày Thuê phía Storefront (Public & Khách Hàng)
 *
 * Tiêu chuẩn bất biến:
 * - Giá dịch vụ BẮT BUỘC được tính toán lại 100% tại server, không tin giá gửi từ client.
 * - Form data do khách hàng nhập được xác thực nghiêm ngặt theo schema do Admin cấu hình (chống ReDoS & tràn dữ liệu).
 * - Kiểm soát tải/suất nhận đơn (capacity concurrency) và khởi tạo Order + ServiceJob nguyên tử trong một db.batch().
 * - Trạng thái thanh toán (Payment Status) và trạng thái hoàn thành (Fulfillment Status) hoàn toàn độc lập.
 */

import { ServicesRepository } from "../db/services.repository.js";
import { ServiceOrdersRepository } from "../db/service-orders.repository.js";
import { OrdersRepository } from "../db/orders.repository.js";
import { ValidationError, NotFoundError, UnauthorizedError, ConflictError, mapDatabaseFailure } from "../lib/errors.js";
import { generateId, generateRandomToken, sha256 } from "../lib/crypto.js";
import { OrderService } from "./order.service.js";
import { InventoryCryptoService } from "./inventory-crypto.service.js";

const VALID_BOOKING_PAYMENT_METHODS = new Set([
  "sepay",
  "payos",
  "momo",
  "wallet",
  "bank_transfer",
  "manual_review",
]);

const MAX_FORM_FIELD_LENGTH = 2000;

/**
 * Kiểm tra tính an toàn của biểu thức chính quy cấu hình động (chống ReDoS / nested quantifiers).
 */
export function assertSafeValidationRegex(pattern, label = "validation_regex") {
  if (!pattern) return null;
  const raw = String(pattern);
  if (raw.length > 200) {
    throw new ValidationError(`Biểu thức kiểm tra cho "${label}" vượt quá độ dài an toàn (tối đa 200 ký tự).`);
  }
  // Chặn các biểu thức lặp lồng nhau gây catastrophic backtracking như (a+)+, (.+)*, (a|aa)+
  if (/(\([^)]*[+*][^)]*\))[+*?{]/.test(raw) || /([+*])\s*[+*]/.test(raw)) {
    throw new ValidationError(`Biểu thức kiểm tra cho "${label}" chứa vòng lặp lồng nhau không an toàn.`);
  }
  try {
    return new RegExp(raw);
  } catch {
    throw new ValidationError(`Biểu thức chính quy cho "${label}" không đúng cú pháp.`);
  }
}

export class ServicesService {
  /**
   * Lấy danh sách dịch vụ công khai trên Storefront
   */
  static async listServices(db, options = {}) {
    return await ServicesRepository.findMany(db, {
      ...options,
      publicOnly: true,
    });
  }

  /**
   * Lấy chi tiết một dịch vụ kèm gói giá, add-ons và form schema
   */
  static async getServiceBySlug(db, slug) {
    const service = await ServicesRepository.findBySlug(db, slug);
    if (!service) {
      throw new NotFoundError("Không tìm thấy dịch vụ hoặc dịch vụ chưa được xuất bản.");
    }
    return service;
  }

  /**
   * Lấy danh sách nhóm game/nền tảng dịch vụ
   */
  static async listGroups(db) {
    return await ServicesRepository.listGroups(db, { activeOnly: true });
  }

  /**
   * Tính toán lại chính xác tổng tiền của dịch vụ phía server (Server-Side Pricing)
   */
  static calculateServicePrice(service, { packageId = null, addonIds = [] } = {}) {
    let subtotal = 0;
    let selectedPackage = null;
    const selectedAddons = [];

    const activePackages = Array.isArray(service.packages)
      ? service.packages.filter((p) => Boolean(p.is_active))
      : [];

    // 1. Kiểm tra gói giá chính
    if (service.pricing_model === "package" || activePackages.length > 0) {
      if (activePackages.length === 0) {
        throw new ValidationError("Dịch vụ này hiện chưa có gói giá khả dụng. Vui lòng thử lại sau.");
      }

      if (packageId) {
        selectedPackage = activePackages.find((p) => p.id === packageId);
      } else {
        selectedPackage = activePackages.find((p) => Boolean(p.is_default)) || activePackages[0];
      }

      if (!selectedPackage || !selectedPackage.is_active) {
        throw new ValidationError("Gói dịch vụ được chọn không hợp lệ hoặc đã ngừng áp dụng.");
      }

      const pkgPrice = Number(selectedPackage.price);
      if (!Number.isSafeInteger(pkgPrice) || pkgPrice < 0) {
        throw new ValidationError("Giá gói dịch vụ không hợp lệ.");
      }
      subtotal += pkgPrice;
    } else {
      if (packageId) {
        throw new ValidationError("Gói dịch vụ được chọn không tồn tại trên dịch vụ này.");
      }
      const basePrice = Number(service.base_price ?? 0);
      if (!Number.isSafeInteger(basePrice) || basePrice <= 0) {
        throw new ValidationError("Dịch vụ hiện chưa được cấu hình mức giá hợp lệ.");
      }
      subtotal += basePrice;
    }

    // 2. Kiểm tra các Add-ons cộng thêm (chống cộng trùng và từ chối addon không thuộc dịch vụ / inactive)
    if (addonIds !== undefined && addonIds !== null && !Array.isArray(addonIds)) {
      throw new ValidationError("Danh sách tùy chọn cộng thêm (addonIds) phải là mảng hợp lệ.");
    }

    const serviceAddons = Array.isArray(service.addons) ? service.addons : [];
    const uniqueAddonIds = Array.from(new Set(addonIds || []));
    for (const addonId of uniqueAddonIds) {
      if (!addonId || typeof addonId !== "string") {
        throw new ValidationError("Mã tùy chọn cộng thêm không hợp lệ.");
      }
      const addon = serviceAddons.find((a) => a.id === addonId);
      if (!addon || !addon.is_active) {
        throw new ValidationError(`Add-on '${addonId}' không hợp lệ hoặc đã ngừng áp dụng.`);
      }
      const addonPrice = Number(addon.price);
      if (!Number.isSafeInteger(addonPrice) || addonPrice < 0) {
        throw new ValidationError(`Giá của add-on '${addon.name}' không hợp lệ.`);
      }
      subtotal += addonPrice;
      selectedAddons.push({
        id: addon.id,
        name: addon.name,
        price: addonPrice,
      });
    }

    // Bắt buộc các add-on có cờ is_required
    for (const reqAddon of serviceAddons.filter((a) => a.is_required && a.is_active)) {
      if (!selectedAddons.some((a) => a.id === reqAddon.id)) {
        const reqPrice = Math.max(0, Math.round(Number(reqAddon.price || 0)));
        subtotal += reqPrice;
        selectedAddons.push({
          id: reqAddon.id,
          name: reqAddon.name,
          price: reqPrice,
        });
      }
    }

    if (!Number.isSafeInteger(subtotal) || subtotal <= 0) {
      throw new ValidationError("Tổng phí dịch vụ phải lớn hơn 0 VND.");
    }

    return {
      subtotal,
      selectedPackage,
      selectedAddons,
    };
  }

  /**
   * Xác thực dữ liệu form do khách hàng nhập theo Form Builder schema của dịch vụ
   */
  static validateServiceFormData(service, rawFormData = {}) {
    if (!rawFormData || typeof rawFormData !== "object" || Array.isArray(rawFormData)) {
      throw new ValidationError("Dữ liệu biểu mẫu dịch vụ không hợp lệ.");
    }

    const validatedData = {};
    const fields = service.form_fields || [];

    for (const field of fields) {
      const val = rawFormData[field.field_name];

      // Kiểm tra bắt buộc (required)
      if (field.is_required) {
        if (
          val === undefined ||
          val === null ||
          val === "" ||
          (typeof val === "string" && val.trim() === "") ||
          (Array.isArray(val) && val.length === 0)
        ) {
          throw new ValidationError(`Vui lòng điền thông tin: ${field.label}`);
        }
      }

      if (val !== undefined && val !== null && val !== "") {
        if (field.field_type === "number") {
          const num = Number(val);
          if (!Number.isFinite(num)) {
            throw new ValidationError(`Trường "${field.label}" phải là chữ số hợp lệ.`);
          }
          validatedData[field.field_name] = num;
        } else if (field.field_type === "select" || field.field_type === "radio") {
          const strVal = String(val).trim();
          if (strVal.length > MAX_FORM_FIELD_LENGTH) {
            throw new ValidationError(`Trường "${field.label}" vượt quá độ dài cho phép.`);
          }
          if (field.options && field.options.length > 0) {
            if (!field.options.includes(strVal)) {
              throw new ValidationError(`Lựa chọn cho "${field.label}" không nằm trong danh sách cho phép.`);
            }
          }
          validatedData[field.field_name] = strVal;
        } else if (field.field_type === "checkbox") {
          const arr = (Array.isArray(val) ? val : [val]).map((x) => String(x).trim()).filter(Boolean);
          if (arr.length > 50) {
            throw new ValidationError(`Trường "${field.label}" có quá nhiều lựa chọn.`);
          }
          if (field.options && field.options.length > 0) {
            for (const item of arr) {
              if (!field.options.includes(item)) {
                throw new ValidationError(`Lựa chọn "${item}" cho "${field.label}" không hợp lệ.`);
              }
            }
          }
          validatedData[field.field_name] = arr;
        } else {
          const strVal = String(val).trim();
          if (strVal.length > MAX_FORM_FIELD_LENGTH) {
            throw new ValidationError(`Trường "${field.label}" vượt quá độ dài tối đa (${MAX_FORM_FIELD_LENGTH} ký tự).`);
          }
          validatedData[field.field_name] = strVal;
        }

        // Kiểm tra regex an toàn nếu có
        if (field.validation_regex) {
          let re = null;
          try {
            re = assertSafeValidationRegex(field.validation_regex, field.label);
          } catch {
            re = null;
          }
          const strCheck = String(val);
          if (re && strCheck.length <= MAX_FORM_FIELD_LENGTH && !re.test(strCheck)) {
            throw new ValidationError(`Định dạng của "${field.label}" không hợp lệ.`);
          }
        }
      }
    }

    return validatedData;
  }

  /**
   * Tạo đơn đặt dịch vụ cày thuê (Service Booking) nguyên tử
   */
  static async bookService(db, {
    serviceSlug,
    packageId = null,
    addonIds = [],
    formData = {},
    customerName,
    customerEmail,
    customerPhone = null,
    paymentMethod = "sepay",
    customerNotes = null,
    idempotencyKey = null,
    user = null,
    env = null,
  }, envArg = null) {
    const resolvedEnv = env || envArg || null;
    if (!user?.id) {
      throw new UnauthorizedError("Vui lòng đăng nhập để đặt dịch vụ.");
    }

    const cleanIdemKey = idempotencyKey && typeof idempotencyKey === "string"
      ? idempotencyKey.trim().slice(0, 128)
      : null;

    let claimedIdempotencyLease = false;

    try {
      // 0. Kiểm tra Idempotency-Key nếu có
      if (cleanIdemKey) {
        const scopedKey = `${user.id}:${serviceSlug}:${cleanIdemKey}`;
        const existingRecord = await db
          .prepare("SELECT status, response_json, expires_at FROM idempotency_records WHERE idempotency_key = ? AND scope = 'service_booking';")
          .bind(scopedKey)
          .first();

        if (existingRecord) {
          if (existingRecord.status === "completed" && existingRecord.response_json) {
            const parsed = JSON.parse(existingRecord.response_json);
            const [order, serviceJob] = await Promise.all([
              OrdersRepository.findById(db, parsed.orderId),
              ServiceOrdersRepository.findById(db, parsed.serviceJobId, resolvedEnv),
            ]);
            if (order && serviceJob) {
              delete order.access_token_hash;
              return {
                order,
                serviceJob: ServiceOrdersRepository.sanitizeJobForViewer(serviceJob, { isAuthorized: true }),
                orderCode: order.order_code,
                accessToken: null,
                isIdempotentReplay: true,
              };
            }
          }
          if (existingRecord.status === "processing") {
            throw new ConflictError("Yêu cầu đặt dịch vụ đang được xử lý. Vui lòng không gửi lại.", "IDEMPOTENCY_IN_PROGRESS");
          }
        }

        const leaseId = generateId("idem_");
        const leaseRes = await db
          .prepare(`
            INSERT INTO idempotency_records (id, idempotency_key, scope, user_id, status, created_at, expires_at)
            VALUES (?, ?, 'service_booking', ?, 'processing', datetime('now'), datetime('now', '+2 minutes'))
            ON CONFLICT(idempotency_key) DO UPDATE SET
              status = 'processing',
              expires_at = datetime('now', '+2 minutes')
            WHERE idempotency_records.status = 'failed' OR datetime(idempotency_records.expires_at) <= datetime('now');
          `)
          .bind(leaseId, `${user.id}:${serviceSlug}:${cleanIdemKey}`, user.id)
          .run();

        if (Number(leaseRes?.meta?.changes || 0) === 0) {
          throw new ConflictError("Yêu cầu đặt dịch vụ đang được xử lý đồng thời.", "IDEMPOTENCY_IN_PROGRESS");
        }
        claimedIdempotencyLease = true;
      }

      // 1. Kiểm tra thông tin khách hàng & phương thức thanh toán
      if (!customerName || typeof customerName !== "string" || !customerName.trim()) {
        throw new ValidationError("Vui lòng nhập họ và tên người đặt dịch vụ.");
      }
      if (!customerEmail || typeof customerEmail !== "string" || !customerEmail.includes("@")) {
        throw new ValidationError("Vui lòng nhập địa chỉ email hợp lệ để nhận thông báo tiến độ.");
      }
      const cleanPaymentMethod = String(paymentMethod || "sepay").trim().toLowerCase();
      if (!VALID_BOOKING_PAYMENT_METHODS.has(cleanPaymentMethod)) {
        throw new ValidationError(`Phương thức thanh toán '${cleanPaymentMethod}' không được hỗ trợ.`);
      }

      const cleanNotes = customerNotes ? String(customerNotes).trim().slice(0, 1000) : null;

      // 2. Lấy thông tin dịch vụ
      const service = await this.getServiceBySlug(db, serviceSlug);
      if (service.status !== "active") {
        throw new ValidationError("Dịch vụ này hiện đang tạm dừng nhận đơn mới. Vui lòng quay lại sau.");
      }

      // 3. Kiểm tra công suất nhận đơn (Capacity check)
      if (service.capacity_limit > 0 && service.current_queue >= service.capacity_limit) {
        throw new ValidationError(`Dịch vụ hiện đã đủ ${service.capacity_limit} suất nhận đơn. Vui lòng quay lại sau khi lượt cày hiện tại hoàn tất.`);
      }

      // 4. Tính toán giá server-side
      const { subtotal, selectedPackage, selectedAddons } = this.calculateServicePrice(service, {
        packageId,
        addonIds,
      });

      // 5. Xác thực form data theo schema và mã hóa thông tin đăng nhập game (AES-256-GCM khi có KEY_ENCRYPTION_KEY)
      const cleanFormData = this.validateServiceFormData(service, formData);
      const encryptedFormDataJson = await InventoryCryptoService.encryptFormDataJson(cleanFormData, resolvedEnv);

      // 6. Thực thi nguyên tử trong 1 db.batch(): Reserve capacity + Insert Order + OrderItem + ServiceJob + Histories
      const orderId = generateId("ord_");
      const orderItemId = generateId("oit_");
      const serviceJobId = generateId("sjob_");
      const orderHistId = generateId("osh_");
      const jobHistId = generateId("sjh_");
      const orderCode = OrderService.generateOrderCode();
      const rawAccessToken = generateRandomToken(32);
      const tokenHashHex = await sha256(rawAccessToken);
      const nowIso = new Date().toISOString();
      const itemSnapshotName = selectedPackage ? `${service.name} (${selectedPackage.name})` : service.name;
      const scopedIdemKey = cleanIdemKey ? `${user.id}:${serviceSlug}:${cleanIdemKey}` : null;

      const statements = [
        // 6.1 Atomic capacity reservation (ném NOT NULL constraint trên current_queue nếu đầy suất!)
        db.prepare(`
          UPDATE services
          SET current_queue = CASE
                WHEN status = 'active' AND (capacity_limit <= 0 OR current_queue < capacity_limit)
                THEN current_queue + 1
                ELSE NULL
              END,
              updated_at = ?
          WHERE id = ?;
        `).bind(nowIso, service.id),

        // 6.2 Tạo Order
        db.prepare(`
          INSERT INTO orders (
            id, order_code, user_id, customer_name, customer_email, customer_phone,
            shipping_address, subtotal, discount_amount, total_amount,
            payment_method, payment_status, order_status, note,
            idempotency_key, access_token_hash, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 'unpaid', 'pending', ?, ?, ?, ?, ?);
        `).bind(
          orderId,
          orderCode,
          user.id,
          customerName.trim(),
          customerEmail.trim().toLowerCase(),
          customerPhone ? String(customerPhone).trim() : null,
          `Dịch vụ cày thuê: ${service.name}`,
          subtotal,
          subtotal,
          cleanPaymentMethod,
          cleanNotes,
          scopedIdemKey,
          tokenHashHex,
          nowIso,
          nowIso
        ),

        // 6.3 Tạo Order Item (kèm EXISTS xác nhận UPDATE services ở bước 6.1 đã khớp đúng nowIso)
        db.prepare(`
          INSERT INTO order_items (
            id, order_id, product_id, product_name_snapshot, product_sku_snapshot,
            unit_price, quantity, total_price, created_at
          )
          SELECT ?, ?, NULL, ?, ?, ?, 1, ?, ?
          WHERE EXISTS (SELECT 1 FROM services WHERE id = ? AND updated_at = ?);
        `).bind(
          orderItemId,
          orderId,
          itemSnapshotName,
          `SRV-${service.slug.toUpperCase()}`,
          subtotal,
          subtotal,
          nowIso,
          service.id,
          nowIso
        ),

        // 6.4 Tạo Service Job
        db.prepare(`
          INSERT INTO service_orders (
            id, order_id, service_id, service_name_snapshot,
            package_id, package_name_snapshot, package_price_snapshot,
            addons_snapshot_json, form_data_json, total_price,
            fulfillment_status, customer_notes, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'awaiting_payment', ?, ?, ?);
        `).bind(
          serviceJobId,
          orderId,
          service.id,
          service.name,
          selectedPackage ? selectedPackage.id : null,
          selectedPackage ? selectedPackage.name : null,
          selectedPackage ? selectedPackage.price : 0,
          JSON.stringify(selectedAddons),
          encryptedFormDataJson,
          subtotal,
          cleanNotes,
          nowIso,
          nowIso
        ),

        // 6.5 Lịch sử trạng thái Order & Service Job
        db.prepare(`
          INSERT INTO order_status_history (id, order_id, old_status, new_status, changed_by, note, created_at)
          VALUES (?, ?, NULL, 'pending', ?, 'Khởi tạo đơn đặt dịch vụ.', ?);
        `).bind(orderHistId, orderId, user.id, nowIso),

        db.prepare(`
          INSERT INTO service_job_history (
            id, job_id, previous_status, new_status, changed_by, changed_by_name, note, is_public, created_at
          ) VALUES (?, ?, NULL, 'awaiting_payment', ?, 'Hệ thống (Đặt đơn)', 'Đơn dịch vụ được tạo trên hệ thống.', 1, ?);
        `).bind(jobHistId, serviceJobId, user.id, nowIso),
      ];

      if (scopedIdemKey) {
        statements.push(
          db.prepare(`
            UPDATE idempotency_records
            SET status = 'completed',
                response_json = ?,
                expires_at = datetime('now', '+24 hours')
            WHERE idempotency_key = ? AND scope = 'service_booking';
          `).bind(JSON.stringify({ orderId, serviceJobId, orderCode }), scopedIdemKey)
        );
      }

      try {
        const batchResults = await db.batch(statements);
        // Nếu services không còn tồn tại/active khiến order_items nhận 0 dòng
        if (Number(batchResults?.[2]?.meta?.changes || 0) === 0) {
          throw new ValidationError("Dịch vụ này hiện đang tạm dừng nhận đơn mới.");
        }
      } catch (batchErr) {
        const msg = String(batchErr?.message || "");
        if (msg.includes("services.current_queue") || msg.includes("NOT NULL constraint failed: services.current_queue")) {
          throw new ValidationError(
            `Dịch vụ hiện đã đủ ${service.capacity_limit} suất nhận đơn. Vui lòng quay lại sau khi lượt cày hiện tại hoàn tất.`
          );
        }
        throw batchErr;
      }

      const [createdOrder, serviceJob] = await Promise.all([
        OrdersRepository.findById(db, orderId),
        ServiceOrdersRepository.findById(db, serviceJobId, resolvedEnv),
      ]);
      if (createdOrder) {
        delete createdOrder.access_token_hash;
      }

      return {
        order: createdOrder,
        serviceJob: ServiceOrdersRepository.sanitizeJobForViewer(serviceJob, { isAuthorized: true }),
        orderCode,
        accessToken: rawAccessToken,
      };
    } catch (err) {
      if (claimedIdempotencyLease && cleanIdemKey) {
        try {
          await db
            .prepare("UPDATE idempotency_records SET status = 'failed' WHERE idempotency_key = ? AND scope = 'service_booking' AND status = 'processing';")
            .bind(`${user.id}:${serviceSlug}:${cleanIdemKey}`)
            .run();
        } catch {}
      }
      throw mapDatabaseFailure(err, "Đặt dịch vụ");
    }
  }
}
