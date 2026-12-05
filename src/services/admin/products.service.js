import { AdminMediaService } from "./media.service.js";
/**
 * Service xử lý nghiệp vụ Quản lý Sản phẩm cho Admin (Admin Products Service).
 *
 * Tiêu chuẩn an toàn:
 * - Hỗ trợ tính năng Vô hạn sản phẩm (is_unlimited = 1/0).
 * - Hỗ trợ loại sản phẩm Túi Mù (product_type = 'blind_box') gắn với Reward Pool độc lập.
 * - Bảo toàn 100% snapshot lịch sử của các đơn hàng đã tạo trước đó.
 * - Kiểm tra tính duy nhất của SKU và Slug.
 * - Ràng buộc giá tiền là số nguyên không âm (VND); original_price >= price.
 * - Điều chỉnh tồn kho nguyên tử (Strict CAS retry loop), ghi audit log chính xác.
 */

import { ProductsRepository } from "../../db/products.repository.js";
import { CategoriesRepository } from "../../db/categories.repository.js";
import { RewardPoolRepository } from "../../db/reward-pool.repository.js";
import { generateRandomToken } from "../../lib/crypto.js";
import { logAdminAction } from "../../lib/audit.js";
import {
  ValidationError,
  ConflictError,
  NotFoundError,
  mapDatabaseFailure,
} from "../../lib/errors.js";
import { sanitizeString, slugify } from "../../lib/validation.js";
import { PricingTiersService } from "./pricing-tiers.service.js";

const VALID_STATUSES = new Set(["draft", "active", "inactive", "out_of_stock"]);
const VALID_TYPES = new Set(["digital", "physical", "service", "blind_box"]);
const VALID_DELIVERY_MODES = new Set(["static", "key_pool", "blindbox_pool"]);

function parseNonNegativeInt(rawValue) {
  if (typeof rawValue === "boolean" || rawValue === null || rawValue === undefined) {
    return NaN;
  }
  if (typeof rawValue === "string") {
    const trimmed = rawValue.trim();
    if (!/^\d+$/.test(trimmed)) return NaN;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) ? parsed : NaN;
  }
  if (typeof rawValue === "number" && Number.isSafeInteger(rawValue) && rawValue >= 0) {
    return rawValue;
  }
  return NaN;
}

function parseSignedInt(rawValue) {
  if (typeof rawValue === "boolean" || rawValue === null || rawValue === undefined) {
    return NaN;
  }
  if (typeof rawValue === "string") {
    const trimmed = rawValue.trim();
    if (!/^-?\d+$/.test(trimmed)) return NaN;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) ? parsed : NaN;
  }
  if (typeof rawValue === "number" && Number.isSafeInteger(rawValue)) {
    return rawValue;
  }
  return NaN;
}

export class AdminProductsService {
  /**
   * Truy vấn danh sách sản phẩm có phân trang, bộ lọc và sắp xếp.
   */
  static async listProducts(db, options = {}) {
    try {
      const page = Math.max(1, parseInt(options.page || "1", 10) || 1);
      const limit = Math.min(100, Math.max(1, parseInt(options.limit || "20", 10) || 20));
      const offset = (page - 1) * limit;

      const where = [];
      const params = [];

      if (options.search) {
        const term = `%${sanitizeString(options.search).toLowerCase()}%`;
        where.push("(LOWER(p.name) LIKE ? OR LOWER(p.sku) LIKE ?)");
        params.push(term, term);
      }

      if (options.status && options.status !== "all") {
        where.push("p.status = ?");
        params.push(options.status);
      }

      if (options.product_type === "blind_box") {
        where.push("(p.product_type = 'blind_box' OR p.reward_pool_id IS NOT NULL)");
      } else if (options.product_type === "digital") {
        where.push("(p.product_type = 'digital' AND p.reward_pool_id IS NULL)");
      } else if (options.product_type) {
        where.push("p.product_type = ?");
        params.push(options.product_type);
      }

      if (options.category_id) {
        where.push("p.category_id = ?");
        params.push(options.category_id);
      }

      if (options.featured !== undefined && options.featured !== "") {
        where.push("p.featured = ?");
        params.push(options.featured === "1" || options.featured === 1 || options.featured === true ? 1 : 0);
      }

      const whereClause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";

      const allowedSort = {
        created_at: "p.created_at",
        price: "p.price",
        stock_quantity: "p.stock_quantity",
        sold_count: "p.sold_count",
        name: "p.name",
      };
      const sortCol = allowedSort[options.sort] || "p.created_at";
      const sortOrder = options.order?.toLowerCase() === "asc" ? "ASC" : "DESC";

      const countSql = `SELECT COUNT(*) AS total FROM products p ${whereClause};`;
      const countRow = await db.prepare(countSql).bind(...params).first();
      const total = Number(countRow?.total || 0);
      const totalPages = Math.max(1, Math.ceil(total / limit));

      const selectSql = `
        SELECT 
          p.id,
          p.category_id,
          p.name,
          p.slug,
          p.sku,
          p.short_description,
          p.thumbnail_url,
          p.price,
          p.original_price,
          p.product_type,
          p.delivery_mode,
          p.status,
          p.featured,
          p.stock_quantity,
          p.stock_quantity AS inventory_quantity,
          p.sold_count,
          p.views_count,
          p.is_unlimited,
          p.reward_pool_id,
          p.created_at,
          p.updated_at,
          c.name AS category_name,
          c.slug AS category_slug,
          rp.name AS reward_pool_name
        FROM products p
        LEFT JOIN categories c ON p.category_id = c.id
        LEFT JOIN reward_pools rp ON p.reward_pool_id = rp.id
        ${whereClause}
        ORDER BY ${sortCol} ${sortOrder}, p.id DESC
        LIMIT ? OFFSET ?;
      `;

      const rows = await db.prepare(selectSql).bind(...params, limit, offset).all();
      const list = (rows?.results || []).map((p) => {
        const isBlindBox = p.product_type === "blind_box" || Boolean(p.reward_pool_id);
        return {
          ...p,
          product_type: isBlindBox ? "blind_box" : p.product_type,
          is_unlimited: Boolean(p.is_unlimited),
        };
      });

      return {
        items: list,
        products: list,
        total,
        page,
        limit,
        totalPages,
      };
    } catch (err) {
      throw mapDatabaseFailure(err, "Không thể tải danh sách sản phẩm từ cơ sở dữ liệu.");
    }
  }

  /**
   * Lấy chi tiết sản phẩm kèm danh sách ảnh phụ cho Admin.
   */
  static async getProductById(db, productId) {
    const product = await ProductsRepository.findById(db, productId);
    if (!product) {
      throw new NotFoundError("Không tìm thấy sản phẩm yêu cầu.");
    }

    const imagesResult = await db.prepare(
      "SELECT id, image_url, alt_text, sort_order FROM product_images WHERE product_id = ? ORDER BY sort_order ASC;"
    ).bind(productId).all();

    product.images = imagesResult?.results || [];
    product.delivery_content = await ProductsRepository.getDeliveryContent(db, productId);
    product.deliveryContent = product.delivery_content;
    product.is_unlimited = Boolean(product.is_unlimited);

    if (product.reward_pool_id) {
      product.reward_pool = await RewardPoolRepository.findPoolById(db, product.reward_pool_id);
    }
    product.linked_pools = await RewardPoolRepository.getProductPools(db, productId);
    product.channel = product.channel || 'retail';
    product.min_order_qty = product.min_order_qty || 1;
    product.max_order_qty = product.max_order_qty || null;
    product.qty_step = product.qty_step || 1;
    product.wholesale_price = product.wholesale_price ?? null;
    product.price_tiers = await PricingTiersService.getProductTiers(db, productId);

    return product;
  }

  /**
   * Thêm mới một sản phẩm.
   */
  static async createProduct(db, input, adminUserId) {
    const name = sanitizeString(input.name);
    if (!name || name.length < 2) {
      throw new ValidationError("Tên sản phẩm phải có tối thiểu 2 ký tự.", { field: "name" });
    }

    let sku = sanitizeString(input.sku)?.toUpperCase();
    if (!sku) {
      for (let attempt = 0; attempt < 5; attempt++) {
        const candidate = `ZEV-${generateRandomToken(3).toUpperCase()}`;
        const existing = await db.prepare("SELECT id FROM products WHERE UPPER(sku) = ?;").bind(candidate).first();
        if (!existing) {
          sku = candidate;
          break;
        }
      }
      if (!sku) {
        sku = `ZEV-${Date.now().toString(36).toUpperCase()}`;
      }
    } else if (sku.length < 2) {
      throw new ValidationError("Mã SKU phải có tối thiểu 2 ký tự.", { field: "sku" });
    }

    const existingSku = await db.prepare("SELECT id FROM products WHERE UPPER(sku) = ?;").bind(sku).first();
    if (existingSku) {
      throw new ValidationError("Mã SKU đã tồn tại trên hệ thống.", { field: "sku" });
    }

    const rawSlug = input.slug ? sanitizeString(input.slug) : slugify(name);
    const slug = slugify(rawSlug);
    if (!slug) {
      throw new ValidationError("Slug sản phẩm không hợp lệ.", { field: "slug" });
    }

    const existingSlug = await db.prepare("SELECT id FROM products WHERE slug = ?;").bind(slug).first();
    if (existingSlug) {
      throw new ConflictError("Đường dẫn tĩnh (Slug) đã được sử dụng.", "SLUG_ALREADY_EXISTS");
    }

    const price = parseNonNegativeInt(input.price);
    if (!Number.isSafeInteger(price) || price < 0) {
      throw new ValidationError("Giá bán phải là số nguyên dương hoặc bằng 0.", { field: "price" });
    }

    const rawOrig =
      input.original_price !== undefined
        ? input.original_price
        : input.originalPrice;

    let originalPrice = null;
    if (rawOrig !== undefined && rawOrig !== null && rawOrig !== "") {
      originalPrice = parseNonNegativeInt(rawOrig);
      if (!Number.isSafeInteger(originalPrice) || originalPrice < price) {
        throw new ValidationError("Giá gốc niêm yết phải là số nguyên lớn hơn hoặc bằng giá bán.", { field: "original_price" });
      }
    }

    // Xử lý Vô Hạn Sản Phẩm
    const isUnlimited = input.is_unlimited === 1 || input.is_unlimited === true || input.is_unlimited === "1" ? 1 : 0;

    let stockQuantity = parseNonNegativeInt(input.inventory_quantity ?? input.stock_quantity ?? input.inventoryQuantity ?? 0);
    if (!Number.isSafeInteger(stockQuantity) || stockQuantity < 0) {
      stockQuantity = 0;
    }

    const categoryId = input.category_id || input.categoryId || null;
    if (categoryId) {
      const category = await CategoriesRepository.findById(db, categoryId);
      if (!category) {
        throw new ValidationError("Danh mục sản phẩm không tồn tại.", { field: "category_id" });
      }
    }

    let productType = input.product_type || input.productType || "digital";
    let deliveryMode = input.delivery_mode || input.deliveryMode || "static";

    if (productType === "blind_box" || deliveryMode === "blindbox_pool") {
      productType = "blind_box";
      deliveryMode = "blindbox_pool";
    }

    if (!VALID_TYPES.has(productType)) {
      throw new ValidationError("Loại sản phẩm không hợp lệ (digital, physical, service, blind_box).", { field: "product_type" });
    }
    if (!VALID_DELIVERY_MODES.has(deliveryMode)) {
      throw new ValidationError("Phương thức bàn giao không hợp lệ (static, key_pool, blindbox_pool).", { field: "delivery_mode" });
    }

    let status = input.status || (isUnlimited || stockQuantity > 0 ? "active" : "out_of_stock");
    if (!VALID_STATUSES.has(status)) {
      throw new ValidationError("Trạng thái sản phẩm không hợp lệ.", { field: "status" });
    }
    if (!isUnlimited && stockQuantity === 0 && status === "active") {
      status = "out_of_stock";
    }

    const featured = input.featured === 1 || input.featured === true || input.featured === "1" ? 1 : 0;
    const shortDesc = (input.short_description || input.shortDescription)
      ? sanitizeString(input.short_description || input.shortDescription)
      : null;
    const desc = input.description ? sanitizeString(input.description) : null;
    const thumbUrl = (input.thumbnail_url || input.thumbnailUrl)
      ? sanitizeString(input.thumbnail_url || input.thumbnailUrl)
      : null;
    if (thumbUrl) {
      AdminMediaService.validateAssetPath(thumbUrl, "thumbnail_url");
    }

    const rewardPoolId = sanitizeString(input.reward_pool_id || input.rewardPoolId) || null;
    if (rewardPoolId) {
      const pool = await RewardPoolRepository.findPoolById(db, rewardPoolId);
      if (!pool) {
        throw new ValidationError("Nhóm phần thưởng liên kết không tồn tại.", { field: "reward_pool_id" });
      }
    }

    const channelRaw = sanitizeString(input.channel);
    const channel = (channelRaw === "wholesale" || channelRaw === "both") ? channelRaw : "retail";

    const minOrderQty = input.min_order_qty !== undefined
      ? Math.max(1, parseInt(input.min_order_qty, 10) || 1)
      : (input.minOrderQty !== undefined ? Math.max(1, parseInt(input.minOrderQty, 10) || 1) : 1);

    const maxOrderQtyRaw = input.max_order_qty !== undefined ? input.max_order_qty : input.maxOrderQty;
    let maxOrderQty = null;
    if (maxOrderQtyRaw !== undefined && maxOrderQtyRaw !== null && maxOrderQtyRaw !== "") {
      maxOrderQty = parseInt(maxOrderQtyRaw, 10);
      if (isNaN(maxOrderQty) || maxOrderQty < minOrderQty) {
        throw new ValidationError("Số lượng mua tối đa phải lớn hơn hoặc bằng số lượng tối thiểu.", { field: "max_order_qty" });
      }
    }

    const qtyStep = input.qty_step !== undefined
      ? Math.max(1, parseInt(input.qty_step, 10) || 1)
      : (input.qtyStep !== undefined ? Math.max(1, parseInt(input.qtyStep, 10) || 1) : 1);

    const wholesalePriceRaw = input.wholesale_price !== undefined ? input.wholesale_price : input.wholesalePrice;
    let wholesalePrice = null;
    if (wholesalePriceRaw !== undefined && wholesalePriceRaw !== null && wholesalePriceRaw !== "") {
      wholesalePrice = parseNonNegativeInt(wholesalePriceRaw);
      if (!Number.isSafeInteger(wholesalePrice) || wholesalePrice < 0) {
        throw new ValidationError("Giá sỉ phải là số nguyên dương hoặc bằng 0.", { field: "wholesale_price" });
      }
    }

    let newProduct;
    try {
      newProduct = await ProductsRepository.create(db, {
        category_id: categoryId,
        name,
        slug,
        sku,
        short_description: shortDesc,
        description: desc,
        thumbnail_url: thumbUrl,
        price,
        original_price: originalPrice,
        product_type: productType,
        delivery_mode: deliveryMode,
        status,
        featured,
        stock_quantity: stockQuantity,
        is_unlimited: isUnlimited,
        reward_pool_id: rewardPoolId,
        channel,
        min_order_qty: minOrderQty,
        max_order_qty: maxOrderQty,
        qty_step: qtyStep,
        wholesale_price: wholesalePrice,
      });
    } catch (err) {
      throw mapDatabaseFailure(
        err,
        "Không thể tạo sản phẩm. Cấu trúc D1 chưa sẵn sàng hoặc còn thiếu migration bắt buộc."
      );
    }
    if (rewardPoolId) {
      await RewardPoolRepository.linkProductToPool(db, newProduct.id, rewardPoolId);
    }

    if (Array.isArray(input.images)) {
      for (let i = 0; i < input.images.length; i++) {
        const imgUrl = sanitizeString(input.images[i]?.image_url || input.images[i]);
        if (imgUrl) {
          AdminMediaService.validateAssetPath(imgUrl, "images");
          await ProductsRepository.addImage(db, {
            product_id: newProduct.id,
            image_url: imgUrl,
            sort_order: i,
          });
        }
      }
    }

    const rawDelivery = input.delivery_content !== undefined ? input.delivery_content : input.deliveryContent;
    let deliveryContent = null;
    if (rawDelivery !== undefined && rawDelivery !== null) {
      deliveryContent = await ProductsRepository.setDeliveryContent(
        db,
        newProduct.id,
        sanitizeString(String(rawDelivery))
      );
    }

    await logAdminAction(db, {
      adminUserId: adminUserId || input.adminUserId || null,
      action: "product.create",
      resourceType: "product",
      resourceId: newProduct.id,
      details: {
        name,
        sku,
        price,
        stock_quantity: stockQuantity,
        is_unlimited: Boolean(isUnlimited),
        product_type: productType,
        delivery_mode: deliveryMode,
        reward_pool_id: rewardPoolId,
        status,
        has_delivery_content: Boolean(deliveryContent),
      },
    });

    return {
      ...newProduct,
      is_unlimited: Boolean(isUnlimited),
      inventoryQuantity: newProduct.stock_quantity,
      salePrice: input.salePrice !== undefined ? input.salePrice : (newProduct.original_price ?? newProduct.price),
      delivery_content: deliveryContent,
      deliveryContent,
    };
  }

  /**
   * Cập nhật thông tin sản phẩm.
   */
  static async updateProduct(db, productIdOrOptions, maybeInput, maybeAdminUserId) {
    let productId;
    let input;
    let adminUserId;

    if (productIdOrOptions && typeof productIdOrOptions === "object") {
      productId = productIdOrOptions.id || productIdOrOptions.productId;
      input = productIdOrOptions;
      adminUserId = productIdOrOptions.adminUserId;
    } else {
      productId = productIdOrOptions;
      input = maybeInput || {};
      adminUserId = maybeAdminUserId;
    }

    const existing = await ProductsRepository.findById(db, productId);
    if (!existing) {
      throw new NotFoundError("Không tìm thấy sản phẩm cần cập nhật.");
    }

    const updates = [];
    const params = [];
    const changedFields = {};

    const rawDeliveryMode = input.delivery_mode !== undefined
      ? input.delivery_mode
      : input.deliveryMode;
    if (rawDeliveryMode !== undefined) {
      const deliveryMode = String(rawDeliveryMode).trim();
      if (!VALID_DELIVERY_MODES.has(deliveryMode)) {
        throw new ValidationError("Phương thức bàn giao không hợp lệ.", { field: "delivery_mode" });
      }
      if (deliveryMode !== existing.delivery_mode) {
        updates.push("delivery_mode = ?");
        params.push(deliveryMode);
        changedFields.delivery_mode = deliveryMode;
      }
    }

    if (input.name !== undefined) {
      const name = sanitizeString(input.name);
      if (!name || name.length < 2) {
        throw new ValidationError("Tên sản phẩm phải có tối thiểu 2 ký tự.", { field: "name" });
      }
      updates.push("name = ?");
      params.push(name);
      changedFields.name = name;
    }

    if (input.sku !== undefined) {
      const sku = sanitizeString(input.sku)?.toUpperCase();
      if (!sku || sku.length < 2) {
        throw new ValidationError("Mã SKU phải có tối thiểu 2 ký tự.", { field: "sku" });
      }
      const duplicateSku = await db.prepare(
        "SELECT id FROM products WHERE UPPER(sku) = ? AND id != ?;"
      ).bind(sku, productId).first();
      if (duplicateSku) {
        throw new ConflictError("Mã SKU đã được sử dụng bởi sản phẩm khác.", "SKU_ALREADY_EXISTS");
      }
      updates.push("sku = ?");
      params.push(sku);
      changedFields.sku = sku;
    }

    if (input.slug !== undefined) {
      const slug = slugify(sanitizeString(input.slug));
      if (!slug) {
        throw new ValidationError("Slug sản phẩm không hợp lệ.", { field: "slug" });
      }
      const duplicateSlug = await db.prepare(
        "SELECT id FROM products WHERE slug = ? AND id != ?;"
      ).bind(slug, productId).first();
      if (duplicateSlug) {
        throw new ConflictError("Slug đã được sử dụng bởi sản phẩm khác.", "SLUG_ALREADY_EXISTS");
      }
      updates.push("slug = ?");
      params.push(slug);
      changedFields.slug = slug;
    }

    let parsedNewPrice;
    if (input.price !== undefined) {
      parsedNewPrice = parseNonNegativeInt(input.price);
      if (!Number.isSafeInteger(parsedNewPrice) || parsedNewPrice < 0) {
        throw new ValidationError("Giá bán phải là số nguyên dương hoặc bằng 0.", { field: "price" });
      }
      updates.push("price = ?");
      params.push(parsedNewPrice);
      changedFields.price = parsedNewPrice;
    }

    const rawOriginalPrice =
      input.original_price !== undefined
        ? input.original_price
        : (input.salePrice !== undefined ? input.salePrice : input.sale_price);
    let originalPriceToSet;
    if (rawOriginalPrice !== undefined) {
      const originalPrice =
        rawOriginalPrice === null || rawOriginalPrice === "" ? null : parseNonNegativeInt(rawOriginalPrice);
      if (originalPrice !== null && (!Number.isSafeInteger(originalPrice) || originalPrice < 0)) {
        throw new ValidationError("Giá gốc không hợp lệ.", { field: "original_price" });
      }
      originalPriceToSet = originalPrice;
    }

    const effectivePrice = parsedNewPrice !== undefined ? parsedNewPrice : existing.price;
    const effectiveOriginal = originalPriceToSet !== undefined ? originalPriceToSet : existing.original_price;
    if (effectiveOriginal !== null && effectiveOriginal !== undefined && effectiveOriginal < effectivePrice) {
      throw new ValidationError("Giá gốc niêm yết phải lớn hơn hoặc bằng giá bán.", { field: "original_price" });
    }

    if (rawOriginalPrice !== undefined) {
      updates.push("original_price = ?");
      params.push(originalPriceToSet);
      changedFields.original_price = originalPriceToSet;
    }

    // Xử lý cập nhật Vô hạn sản phẩm (findById chuẩn hóa is_unlimited về boolean — dùng truthy check)
    let isNowUnlimited = Boolean(existing.is_unlimited);
    if (input.is_unlimited !== undefined) {
      const isUnl = input.is_unlimited === 1 || input.is_unlimited === true || input.is_unlimited === "1" ? 1 : 0;
      updates.push("is_unlimited = ?");
      params.push(isUnl);
      changedFields.is_unlimited = isUnl;
      isNowUnlimited = Boolean(isUnl);
    }

    const rawStock =
      input.stock_quantity !== undefined
        ? input.stock_quantity
        : (input.inventory_quantity !== undefined ? input.inventory_quantity : input.inventoryQuantity);
    let parsedStock;
    if (rawStock !== undefined) {
      parsedStock = parseNonNegativeInt(rawStock);
      if (!Number.isSafeInteger(parsedStock) || parsedStock < 0) {
        throw new ValidationError("Số lượng tồn kho không được âm.", { field: "stock_quantity" });
      }
      updates.push("stock_quantity = ?");
      params.push(parsedStock);
      changedFields.stock_quantity = parsedStock;
    }

    const finalStock = parsedStock !== undefined ? parsedStock : existing.stock_quantity;
    if (input.status !== undefined) {
      if (!VALID_STATUSES.has(input.status)) {
        throw new ValidationError("Trạng thái sản phẩm không hợp lệ.", { field: "status" });
      }
      const normalizedStatus = !isNowUnlimited && finalStock === 0 && input.status === "active" ? "out_of_stock" : input.status;
      updates.push("status = ?");
      params.push(normalizedStatus);
      changedFields.status = normalizedStatus;
    } else if (parsedStock !== undefined && !isNowUnlimited) {
      if (parsedStock === 0 && existing.status === "active") {
        updates.push("status = ?");
        params.push("out_of_stock");
        changedFields.status = "out_of_stock";
      } else if (parsedStock > 0 && existing.status === "out_of_stock") {
        updates.push("status = ?");
        params.push("active");
        changedFields.status = "active";
      }
    }

    const rawCatId = input.category_id !== undefined ? input.category_id : input.categoryId;
    if (rawCatId !== undefined) {
      const catId = rawCatId || null;
      if (catId) {
        const cat = await CategoriesRepository.findById(db, catId);
        if (!cat) throw new ValidationError("Danh mục không tồn tại.", { field: "category_id" });
      }
      updates.push("category_id = ?");
      params.push(catId);
      changedFields.category_id = catId;
    }

    // Xử lý product_type & delivery_mode
    let updatedType = input.product_type || input.productType;
    let updatedDeliveryMode = input.delivery_mode || input.deliveryMode;

    if (updatedType === "blind_box" || updatedDeliveryMode === "blindbox_pool") {
      updatedType = "blind_box";
      updatedDeliveryMode = "blindbox_pool";
    }

    if (updatedType !== undefined) {
      if (!VALID_TYPES.has(updatedType)) {
        throw new ValidationError("Loại sản phẩm không hợp lệ (digital, physical, service, blind_box).", { field: "product_type" });
      }
      const dbType = updatedType === "blind_box" ? "digital" : updatedType;
      updates.push("product_type = ?");
      params.push(dbType);
      changedFields.product_type = updatedType;
    }

    if (updatedDeliveryMode !== undefined) {
      if (!VALID_DELIVERY_MODES.has(updatedDeliveryMode)) {
        throw new ValidationError("Phương thức bàn giao không hợp lệ (static, key_pool, blindbox_pool).", { field: "delivery_mode" });
      }
      updates.push("delivery_mode = ?");
      params.push(updatedDeliveryMode);
      changedFields.delivery_mode = updatedDeliveryMode;
    }

    // Xử lý reward_pool_id
    const rawPoolId = input.reward_pool_id !== undefined ? input.reward_pool_id : input.rewardPoolId;
    if (rawPoolId !== undefined) {
      const poolId = rawPoolId ? sanitizeString(rawPoolId) : null;
      if (poolId) {
        const pool = await RewardPoolRepository.findPoolById(db, poolId);
        if (!pool) {
          throw new ValidationError("Nhóm phần thưởng liên kết không tồn tại.", { field: "reward_pool_id" });
        }
      }
      updates.push("reward_pool_id = ?");
      params.push(poolId);
      changedFields.reward_pool_id = poolId;
      if (poolId) {
        await RewardPoolRepository.linkProductToPool(db, productId, poolId);
      }
    }

    if (input.featured !== undefined) {
      const feat = input.featured === 1 || input.featured === true || input.featured === "1" ? 1 : 0;
      updates.push("featured = ?");
      params.push(feat);
      changedFields.featured = feat;
    }

    const rawShortDesc = input.short_description !== undefined ? input.short_description : input.shortDescription;
    if (rawShortDesc !== undefined) {
      const shortDesc = rawShortDesc ? sanitizeString(rawShortDesc) : null;
      updates.push("short_description = ?");
      params.push(shortDesc);
    }

    if (input.description !== undefined) {
      const desc = input.description ? sanitizeString(input.description) : null;
      updates.push("description = ?");
      params.push(desc);
    }

    if (input.thumbnail_url !== undefined || input.thumbnailUrl !== undefined) {
      const rawThumb = input.thumbnail_url !== undefined ? input.thumbnail_url : input.thumbnailUrl;
      const thumb = rawThumb ? sanitizeString(rawThumb) : null;
      if (thumb) {
        AdminMediaService.validateAssetPath(thumb, "thumbnail_url");
      }
      updates.push("thumbnail_url = ?");
      params.push(thumb);
      changedFields.thumbnail_url = thumb;
    }

    const rawDelivery = input.delivery_content !== undefined ? input.delivery_content : input.deliveryContent;
    let hasDeliveryUpdate = false;
    let updatedDeliveryContent;
    if (rawDelivery !== undefined) {
      const cleanDelivery = rawDelivery ? sanitizeString(String(rawDelivery)) : "";
      updatedDeliveryContent = await ProductsRepository.setDeliveryContent(db, productId, cleanDelivery);
      changedFields.has_delivery_content = Boolean(updatedDeliveryContent);
      hasDeliveryUpdate = true;
    }

    if (updates.length > 0) {
      const now = new Date().toISOString();
      updates.push("updated_at = ?");
      params.push(now);
      params.push(productId);

      const sql = `UPDATE products SET ${updates.join(", ")} WHERE id = ? RETURNING *;`;
      let updatedProduct;
      try {
        updatedProduct = await db.prepare(sql).bind(...params).first();
      } catch (err) {
        throw mapDatabaseFailure(
          err,
          "Không thể cập nhật sản phẩm. Cấu trúc D1 chưa sẵn sàng hoặc còn thiếu migration bắt buộc."
        );
      }

      await logAdminAction(db, {
        adminUserId,
        action: "product.update",
        resourceType: "product",
        resourceId: productId,
        details: changedFields,
      });

      const finalDelivery = hasDeliveryUpdate
        ? updatedDeliveryContent
        : await ProductsRepository.getDeliveryContent(db, productId);
      const isBlindBox = updatedProduct.product_type === "blind_box" || Boolean(updatedProduct.reward_pool_id);
      return {
        ...updatedProduct,
        product_type: isBlindBox ? "blind_box" : updatedProduct.product_type,
        is_unlimited: Boolean(updatedProduct.is_unlimited),
        delivery_content: finalDelivery,
        deliveryContent: finalDelivery,
      };
    }

    if (hasDeliveryUpdate) {
      await logAdminAction(db, {
        adminUserId,
        action: "product.update",
        resourceType: "product",
        resourceId: productId,
        details: changedFields,
      });
    }

    const finalDelivery = hasDeliveryUpdate
      ? updatedDeliveryContent
      : await ProductsRepository.getDeliveryContent(db, productId);
    return {
      ...existing,
      is_unlimited: Boolean(existing.is_unlimited),
      delivery_content: finalDelivery,
      deliveryContent: finalDelivery,
    };
  }

  /**
   * Điều chỉnh số lượng tồn kho sản phẩm nguyên tử với vòng lặp Compare-And-Swap (CAS) nghiêm ngặt.
   */
  static async adjustInventory(db, productIdOrOptions, maybeAdjustment, maybeAdminUserId) {
    let productId;
    let deltaVal;
    let rawNewQuantity;
    let reason;
    let adminUserId;

    if (productIdOrOptions && typeof productIdOrOptions === "object") {
      productId = productIdOrOptions.productId || productIdOrOptions.id;
      deltaVal = productIdOrOptions.delta ?? productIdOrOptions.change;
      rawNewQuantity = productIdOrOptions.newQuantity;
      reason = productIdOrOptions.reason;
      adminUserId = productIdOrOptions.adminUserId;
    } else {
      productId = productIdOrOptions;
      deltaVal = maybeAdjustment?.delta ?? maybeAdjustment?.change;
      rawNewQuantity = maybeAdjustment?.newQuantity;
      reason = maybeAdjustment?.reason;
      adminUserId = maybeAdminUserId;
    }

    const product = await ProductsRepository.findById(db, productId);
    if (!product) {
      throw new NotFoundError("Không tìm thấy sản phẩm cần điều chỉnh tồn kho.");
    }
    // Lưu ý: ProductsRepository.findById chuẩn hóa is_unlimited về boolean — so sánh truthy để bảo vệ cả hai dạng (0/1 và false/true)
    if (product.is_unlimited) {
      throw new ValidationError("Sản phẩm vô hạn số lượng bán không sử dụng cơ chế điều chỉnh tồn kho.", { field: "stock_quantity" });
    }
    if (product.delivery_mode === "key_pool" || product.delivery_mode === "blindbox_pool" || product.product_type === "blind_box") {
      throw new ValidationError("Sản phẩm sử dụng kho tự động (key pool/blindbox) không thể chỉnh sửa thủ công. Tồn kho được quản lý tự động theo số lượng mục khả dụng trong kho.", { field: "stock_quantity" });
    }

    const hasAbsoluteTarget = rawNewQuantity !== undefined && rawNewQuantity !== null && rawNewQuantity !== "";
    let parsedTargetQty = null;
    let parsedDelta = null;

    if (hasAbsoluteTarget) {
      parsedTargetQty = parseNonNegativeInt(rawNewQuantity);
      if (!Number.isSafeInteger(parsedTargetQty) || parsedTargetQty < 0) {
        throw new ValidationError("Số lượng tồn kho mới phải là số nguyên không âm.", { field: "newQuantity" });
      }
    } else {
      parsedDelta = parseSignedInt(deltaVal);
      if (!Number.isSafeInteger(parsedDelta) || parsedDelta === 0) {
        throw new ValidationError("Số lượng điều chỉnh phải là số nguyên khác 0.", { field: "delta" });
      }
    }

    let updated = null;
    let recordedOldStock = 0;
    let recordedDelta = 0;

    for (let attempt = 0; attempt < 3; attempt++) {
      const currentProduct = await ProductsRepository.findById(db, productId);
      if (!currentProduct) {
        throw new NotFoundError("Không tìm thấy sản phẩm cần điều chỉnh tồn kho.");
      }

      const currentStock = Number(currentProduct.stock_quantity || 0);
      const effectiveDelta = hasAbsoluteTarget ? (parsedTargetQty - currentStock) : parsedDelta;
      const nextStock = currentStock + effectiveDelta;

      if (nextStock < 0) {
        throw new ValidationError(
          `Không thể giảm ${Math.abs(effectiveDelta)} vì tồn kho hiện tại chỉ còn ${currentStock}. Tồn kho không được âm.`,
          { field: "delta" }
        );
      }

      let nextStatus = currentProduct.status;
      if (nextStock === 0 && currentProduct.status === "active") {
        nextStatus = "out_of_stock";
      } else if (nextStock > 0 && currentProduct.status === "out_of_stock") {
        nextStatus = "active";
      }

      const now = new Date().toISOString();
      updated = await db
        .prepare(
          `UPDATE products
           SET stock_quantity = ?, status = ?, updated_at = ?
           WHERE id = ? AND stock_quantity = ?
           RETURNING *;`
        )
        .bind(nextStock, nextStatus, now, productId, currentStock)
        .first();

      if (updated) {
        recordedOldStock = currentStock;
        recordedDelta = effectiveDelta;
        break;
      }
    }

    if (!updated) {
      throw new ConflictError("Xung đột cập nhật tồn kho đồng thời. Vui lòng tải lại và thử lại.");
    }

    await logAdminAction(db, {
      adminUserId,
      action: "inventory.adjust",
      resourceType: "product",
      resourceId: productId,
      details: {
        previous_stock: recordedOldStock,
        change: recordedDelta,
        new_stock: updated.stock_quantity,
        reason: sanitizeString(reason) || "Không ghi chú",
      },
    });

    return {
      ...updated,
      is_unlimited: Boolean(updated.is_unlimited),
      newQuantity: updated.stock_quantity,
      inventoryQuantity: updated.stock_quantity,
    };
  }

  /**
   * Lưu trữ / Soft-delete sản phẩm.
   */
  static async archiveProduct(db, productIdOrOptions, maybeAdminUserId) {
    let productId;
    let adminUserId;

    if (productIdOrOptions && typeof productIdOrOptions === "object") {
      productId = productIdOrOptions.id || productIdOrOptions.productId;
      adminUserId = productIdOrOptions.adminUserId;
    } else {
      productId = productIdOrOptions;
      adminUserId = maybeAdminUserId;
    }

    const product = await ProductsRepository.findById(db, productId);
    if (!product) {
      throw new NotFoundError("Không tìm thấy sản phẩm cần xóa.");
    }

    const orderItemRow = await db.prepare(
      "SELECT id FROM order_items WHERE product_id = ? LIMIT 1;"
    ).bind(productId).first();

    const now = new Date().toISOString();

    if (orderItemRow) {
      const sql = `UPDATE products SET status = 'inactive', updated_at = ? WHERE id = ? RETURNING *;`;
      const archived = await db.prepare(sql).bind(now, productId).first();

      await logAdminAction(db, {
        adminUserId,
        action: "product.archive",
        resourceType: "product",
        resourceId: productId,
        details: { note: "Đã chuyển sang inactive do có đơn hàng liên kết." },
      });

      return { action: "archived", archived: true, product: archived };
    }

    await db.batch([
      db.prepare("DELETE FROM product_deliveries WHERE product_id = ?;").bind(productId),
      db.prepare("DELETE FROM product_images WHERE product_id = ?;").bind(productId),
      db.prepare("DELETE FROM product_reward_pools WHERE product_id = ?;").bind(productId),
      db.prepare("DELETE FROM products WHERE id = ?;").bind(productId),
    ]);

    await logAdminAction(db, {
      adminUserId,
      action: "product.delete",
      resourceType: "product",
      resourceId: productId,
      details: { name: product.name, sku: product.sku },
    });

    return { action: "deleted", archived: false, product };
  }
}
