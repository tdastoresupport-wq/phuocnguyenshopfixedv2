/**
 * Repository thao tác với bảng products, product_images và product_deliveries trong Cloudflare D1.
 *
 * Mọi câu lệnh sử dụng prepared statements và tham số ràng buộc an toàn.
 * Hỗ trợ tồn kho hữu hạn hoặc vô hạn (is_unlimited = 1).
 * Hỗ trợ liên kết nhóm phần thưởng túi mù (reward_pool_id).
 */

import { generateId } from "../lib/crypto.js";
import { mapDatabaseFailure, NotFoundError } from "../lib/errors.js";

const ALLOWED_SORT_COLUMNS = {
  price: "p.price",
  created_at: "p.created_at",
  sold_count: "p.sold_count",
  views_count: "p.views_count",
  name: "p.name",
};

export class ProductsRepository {
  /**
   * Truy vấn danh sách sản phẩm có bộ lọc và phân trang tại SQL.
   */
  static async findMany(db, options = {}) {
    const page = Math.max(1, parseInt(options.page || "1", 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(options.limit || "20", 10) || 20));
    const offset = (page - 1) * limit;

    const whereClauses = [];
    const params = [];

    if (options.status) {
      whereClauses.push("p.status = ?");
      params.push(options.status);
    }

    if (options.featured !== undefined && options.featured !== null) {
      whereClauses.push("p.featured = ?");
      params.push(options.featured ? 1 : 0);
    }

    if (options.category) {
      whereClauses.push("(c.slug = ? OR p.category_id = ?)");
      params.push(options.category, options.category);
    }

    if (options.search && typeof options.search === "string" && options.search.trim()) {
      whereClauses.push("(p.name LIKE ? OR p.sku LIKE ? OR p.short_description LIKE ?)");
      const term = `%${options.search.trim()}%`;
      params.push(term, term, term);
    }

    if (typeof options.min_price === "number" && !Number.isNaN(options.min_price)) {
      whereClauses.push("p.price >= ?");
      params.push(options.min_price);
    }
    if (typeof options.max_price === "number" && !Number.isNaN(options.max_price)) {
      whereClauses.push("p.price <= ?");
      params.push(options.max_price);
    }

    if (!options.includeWholesale) {
      whereClauses.push("(p.channel IS NULL OR p.channel = 'retail' OR p.channel = 'both')");
      whereClauses.push("(c.access_scope IS NULL OR c.access_scope = 'public')");
    }

    if (!options.includeUnverifiedFF) {
      whereClauses.push(`NOT EXISTS (
        SELECT 1 FROM ff_blindbox_products ffp
        JOIN ff_blindbox_pools pool ON pool.id = ffp.pool_id
        WHERE ffp.product_id = p.id AND (ffp.enabled = 0 OR pool.status != 'active' OR pool.compliance_status != 'approved')
      )`);
    }

    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";

    const sortColumn = ALLOWED_SORT_COLUMNS[options.sort] || "p.created_at";
    const sortOrder = options.order && options.order.toLowerCase() === "asc" ? "ASC" : "DESC";

    const countSql = `
      SELECT COUNT(*) AS total
      FROM products p
      LEFT JOIN categories c ON p.category_id = c.id
      ${whereSql};
    `;
    const countResult = await db.prepare(countSql).bind(...params).first();
    const total = Number(countResult?.total || 0);

    const selectSql = `
      SELECT 
        p.id,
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
        p.sold_count,
        p.views_count,
        p.is_unlimited,
        p.reward_pool_id,
        p.created_at,
        c.id AS category_id,
        c.name AS category_name,
        c.slug AS category_slug
      FROM products p
      LEFT JOIN categories c ON p.category_id = c.id
      ${whereSql}
      ORDER BY ${sortColumn} ${sortOrder}, p.id DESC
      LIMIT ? OFFSET ?;
    `;

    const selectParams = [...params, limit, offset];
    const itemsResult = await db.prepare(selectSql).bind(...selectParams).all();
    const items = (itemsResult?.results || []).map((p) => {
      const isBlindBox = p.product_type === "blind_box" || Boolean(p.reward_pool_id);
      return {
        ...p,
        product_type: isBlindBox ? "blind_box" : p.product_type,
        is_unlimited: Boolean(p.is_unlimited),
      };
    });

    const totalPages = Math.ceil(total / limit);

    return {
      items,
      total,
      page,
      limit,
      totalPages,
    };
  }

  /**
   * Lấy chi tiết sản phẩm theo Slug, bao gồm thông tin danh mục và danh sách ảnh phụ.
   */
  static async findBySlug(db, slug, incrementViews = false) {
    const productSql = `
      SELECT 
        p.id,
        p.category_id,
        p.name,
        p.slug,
        p.sku,
        p.short_description,
        p.description,
        p.thumbnail_url,
        p.price,
        p.original_price,
        p.product_type,
        p.delivery_mode,
        p.status,
        p.featured,
        p.stock_quantity,
        p.sold_count,
        p.views_count,
        p.is_unlimited,
        p.reward_pool_id,
        p.channel,
        p.min_order_qty,
        p.max_order_qty,
        p.qty_step,
        p.wholesale_price,
        COALESCE(c.access_scope, 'public') AS category_scope,
        p.created_at,
        p.updated_at,
        c.name AS category_name,
        c.slug AS category_slug
      FROM products p
      LEFT JOIN categories c ON p.category_id = c.id
      WHERE p.slug = ?;
    `;

    const product = await db.prepare(productSql).bind(slug).first();
    if (!product) return null;

    const imagesSql = `
      SELECT id, image_url, alt_text, sort_order
      FROM product_images
      WHERE product_id = ?
      ORDER BY sort_order ASC, created_at ASC;
    `;
    const imagesResult = await db.prepare(imagesSql).bind(product.id).all();
    product.images = imagesResult?.results || [];

    if (incrementViews) {
      await db.prepare("UPDATE products SET views_count = views_count + 1 WHERE id = ?;").bind(product.id).run();
      product.views_count += 1;
    }

    const isBlindBox = product.product_type === "blind_box" || Boolean(product.reward_pool_id);
    product.product_type = isBlindBox ? "blind_box" : product.product_type;
    product.is_unlimited = Boolean(product.is_unlimited);

    return product;
  }

  /**
   * Tìm sản phẩm theo ID.
   */
  static async findById(db, id) {
    const sql = `SELECT * FROM products WHERE id = ?;`;
    const product = await db.prepare(sql).bind(id).first();
    if (!product) return null;
    const isBlindBox = product.product_type === "blind_box" || Boolean(product.reward_pool_id);
    return {
      ...product,
      product_type: isBlindBox ? "blind_box" : product.product_type,
      is_unlimited: Boolean(product.is_unlimited),
    };
  }

  /**
   * Tạo sản phẩm mới.
   */
  static async create(db, {
    category_id = null,
    name,
    slug,
    sku,
    short_description = null,
    description = null,
    thumbnail_url = null,
    price,
    original_price = null,
    product_type = "digital",
    delivery_mode = "static",
    status = "active",
    featured = 0,
    stock_quantity = 0,
    is_unlimited = 0,
    reward_pool_id = null,
    channel = "retail",
    min_order_qty = 1,
    max_order_qty = null,
    qty_step = 1,
    wholesale_price = null,
  }) {
    const id = generateId("prod_");
    const now = new Date().toISOString();

    const sql = `
      INSERT INTO products (
        id, category_id, name, slug, sku, short_description, description,
        thumbnail_url, price, original_price, product_type, delivery_mode, status,
        featured, stock_quantity, sold_count, views_count, is_unlimited, reward_pool_id,
        channel, min_order_qty, max_order_qty, qty_step, wholesale_price,
        created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      RETURNING *;
    `;

    const isBlindBox = product_type === "blind_box" || Boolean(reward_pool_id);
    const dbProductType = isBlindBox ? 'digital' : product_type;
    const dbDeliveryMode = isBlindBox ? 'blindbox_pool' : delivery_mode;

    const created = await db.prepare(sql).bind(
      id,
      category_id,
      name,
      slug,
      sku,
      short_description,
      description,
      thumbnail_url,
      price,
      original_price,
      dbProductType,
      dbDeliveryMode,
      status,
      featured ? 1 : 0,
      stock_quantity,
      is_unlimited ? 1 : 0,
      reward_pool_id || null,
      channel,
      min_order_qty,
      max_order_qty,
      qty_step,
      wholesale_price,
      now,
      now
    ).first();

    if (created) {
      created.product_type = isBlindBox ? 'blind_box' : created.product_type;
      created.is_unlimited = Boolean(created.is_unlimited);
    }
    return created;
  }

  /**
   * Thêm hình ảnh phụ cho sản phẩm.
   */
  static async addImage(db, { product_id, image_url, alt_text = null, sort_order = 0 }) {
    const id = generateId("img_");
    const now = new Date().toISOString();
    const sql = `
      INSERT INTO product_images (id, product_id, image_url, alt_text, sort_order, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
      RETURNING *;
    `;
    return await db.prepare(sql).bind(id, product_id, image_url, alt_text, sort_order, now).first();
  }

  /**
   * Lưu hoặc xóa nội dung bàn giao tự động của sản phẩm (chỉ Admin).
   * Bảng `product_deliveries` là bắt buộc (migration 0018); nếu thiếu sẽ fail-closed 503.
   */
  static async setDeliveryContent(db, productId, content) {
    if (!productId) return null;
    try {
      const clean = typeof content === "string" ? content.trim() : "";
      if (!clean) {
        await db.prepare("DELETE FROM product_deliveries WHERE product_id = ?;").bind(productId).run();
        return null;
      }
      const now = new Date().toISOString();
      await db.prepare(`
        INSERT INTO product_deliveries (product_id, delivery_content, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(product_id) DO UPDATE SET
          delivery_content = excluded.delivery_content,
          updated_at = excluded.updated_at;
      `).bind(productId, clean, now).run();
      return clean;
    } catch (err) {
      throw mapDatabaseFailure(err, "Không thể lưu nội dung bàn giao tự động của sản phẩm.");
    }
  }

  /**
   * Lấy nội dung bàn giao tự động của 1 sản phẩm.
   */
  static async getDeliveryContent(db, productId) {
    if (!productId) return null;
    try {
      const row = await db.prepare(
        "SELECT delivery_content FROM product_deliveries WHERE product_id = ?;"
      ).bind(productId).first();
      return row?.delivery_content || null;
    } catch (err) {
      throw mapDatabaseFailure(err, "Không thể tải nội dung bàn giao tự động của sản phẩm.");
    }
  }

  /**
   * Lấy Map nội dung bàn giao theo danh sách product_id (dùng để snapshot tại thời điểm tạo/thanh toán đơn hàng).
   */
  static async getDeliveryMapByProductIds(db, productIds) {
    const map = new Map();
    const ids = Array.from(new Set((productIds || []).filter(Boolean)));
    if (ids.length === 0) return map;
    try {
      const placeholders = ids.map(() => "?").join(", ");
      const res = await db.prepare(
        `SELECT product_id, delivery_content FROM product_deliveries WHERE product_id IN (${placeholders});`
      ).bind(...ids).all();
      for (const row of (res?.results || [])) {
        if (row.product_id && row.delivery_content) {
          map.set(row.product_id, row.delivery_content);
        }
      }
      return map;
    } catch (err) {
      throw mapDatabaseFailure(err, "Không thể đọc dữ liệu bàn giao sản phẩm số.");
    }
  }

  /**
   * Đảm bảo sản phẩm được phép bán trên kênh bán lẻ (loại bỏ sản phẩm wholesale / danh mục seller_only).
   */
  static async assertRetailAccessible(db, product) {
    if (!product || product.channel === "wholesale") {
      throw new NotFoundError("Sản phẩm không tồn tại hoặc đã ngừng kinh doanh.");
    }
    if (product.category_id) {
      const catRow = await db
        .prepare("SELECT access_scope FROM categories WHERE id = ?;")
        .bind(product.category_id)
        .first();
      if (catRow && catRow.access_scope === "seller_only") {
        throw new NotFoundError("Sản phẩm không tồn tại hoặc đã ngừng kinh doanh.");
      }
    }
  }
}
