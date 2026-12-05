/**
 * Service Cung cấp Danh mục & Sản phẩm Sỉ cho Seller (Seller Catalog Service).
 *
 * Tiêu chuẩn:
 * - Truy cập được danh mục riêng tư (access_scope = 'seller_only') và danh mục công khai.
 * - Trả về bảng bậc giá sỉ (product_price_tiers), giá sỉ cơ bản, min_order_qty, max_order_qty, qty_step.
 * - Tuyệt đối không để lộ dữ liệu bí mật kho (không trả ciphertext hay raw keys).
 */

import { NotFoundError, mapDatabaseFailure } from "../../lib/errors.js";
import { sanitizeString } from "../../lib/validation.js";
import { PricingTiersService } from "../admin/pricing-tiers.service.js";

export class SellerCatalogService {
  /**
   * Lấy danh sách các danh mục khả dụng cho Seller (Gồm cả Seller-only và Public active).
   */
  static async listCategories(db) {
    try {
      const sql = `
        SELECT 
          c.id,
          c.name,
          c.slug,
          c.description,
          c.image_url,
          c.parent_id,
          c.sort_order,
          c.access_scope,
          c.status,
          COUNT(p.id) AS products_count
        FROM categories c
        LEFT JOIN products p ON c.id = p.category_id AND p.status = 'active'
        WHERE c.status = 'active'
        GROUP BY c.id
        ORDER BY c.sort_order ASC, c.name ASC;
      `;
      const result = await db.prepare(sql).all();
      return result?.results || [];
    } catch (err) {
      throw mapDatabaseFailure(err, "Tải danh mục bán sỉ");
    }
  }

  /**
   * Lấy chi tiết danh mục sỉ theo Slug.
   */
  static async getCategoryBySlug(db, slug) {
    const cleanSlug = sanitizeString(slug);
    const category = await db.prepare(`
      SELECT c.*, COUNT(p.id) AS products_count
      FROM categories c
      LEFT JOIN products p ON c.id = p.category_id AND p.status = 'active'
      WHERE c.slug = ? AND c.status = 'active'
      GROUP BY c.id;
    `).bind(cleanSlug).first();

    if (!category) {
      throw new NotFoundError("Danh mục không tồn tại hoặc đã ngừng hoạt động.");
    }

    return category;
  }

  /**
   * Truy vấn danh mục sản phẩm sỉ với bộ lọc, tìm kiếm và phân trang.
   */
  static async listProducts(db, options = {}) {
    try {
      const page = Math.max(1, parseInt(options.page || "1", 10) || 1);
      const limit = Math.min(100, Math.max(1, parseInt(options.limit || "24", 10) || 24));
      const offset = (page - 1) * limit;

      const where = [
        "p.status IN ('active', 'out_of_stock')",
        "(p.channel IN ('wholesale', 'both') OR c.access_scope = 'seller_only')",
      ];
      const params = [];

      if (options.category_slug) {
        where.push("c.slug = ?");
        params.push(sanitizeString(options.category_slug));
      } else if (options.category_id) {
        where.push("p.category_id = ?");
        params.push(sanitizeString(options.category_id));
      }

      if (options.search) {
        const term = `%${sanitizeString(options.search).toLowerCase()}%`;
        where.push("(LOWER(p.name) LIKE ? OR LOWER(p.sku) LIKE ?)");
        params.push(term, term);
      }

      const whereClause = `WHERE ${where.join(" AND ")}`;

      const countSql = `
        SELECT COUNT(p.id) AS total
        FROM products p
        LEFT JOIN categories c ON p.category_id = c.id
        ${whereClause};
      `;
      const countRow = await db.prepare(countSql).bind(...params).first();
      const total = Number(countRow?.total || 0);

      const selectSql = `
        SELECT 
          p.id,
          p.category_id,
          p.name,
          p.slug,
          p.sku,
          p.short_description,
          p.thumbnail_url,
          p.price AS retail_price,
          p.wholesale_price,
          p.channel,
          p.delivery_mode,
          p.status,
          p.stock_quantity,
          p.is_unlimited,
          p.min_order_qty,
          p.max_order_qty,
          p.qty_step,
          c.name AS category_name,
          c.slug AS category_slug,
          c.access_scope AS category_scope
        FROM products p
        LEFT JOIN categories c ON p.category_id = c.id
        ${whereClause}
        ORDER BY p.created_at DESC
        LIMIT ? OFFSET ?;
      `;

      const rows = await db.prepare(selectSql).bind(...params, limit, offset).all();
      const products = rows?.results || [];

      // Đính kèm các bậc giá cho từng sản phẩm
      for (const prod of products) {
        prod.price_tiers = await PricingTiersService.getProductTiers(db, prod.id);
        prod.is_unlimited = Boolean(prod.is_unlimited);
      }

      return {
        products,
        items: products,
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      };
    } catch (err) {
      throw mapDatabaseFailure(err, "Tải danh sách sản phẩm sỉ");
    }
  }

  /**
   * Lấy chi tiết một sản phẩm sỉ kèm bảng bậc giá đầy đủ.
   */
  static async getProductDetail(db, slugOrId) {
    const clean = sanitizeString(slugOrId);
    const product = await db.prepare(`
      SELECT 
        p.*,
        c.name AS category_name,
        c.slug AS category_slug,
        c.access_scope AS category_scope
      FROM products p
      LEFT JOIN categories c ON p.category_id = c.id
      WHERE (p.slug = ? OR p.id = ?) AND p.status IN ('active', 'out_of_stock');
    `).bind(clean, clean).first();

    if (!product) {
      throw new NotFoundError("Sản phẩm không tồn tại hoặc đã ngừng kinh doanh.");
    }

    const isWholesaleChannel = product.channel === "wholesale" || product.channel === "both";
    const isSellerCategory = product.category_scope === "seller_only";
    if (!isWholesaleChannel && !isSellerCategory) {
      throw new NotFoundError("Sản phẩm không thuộc kênh bán sỉ.");
    }

    product.price_tiers = await PricingTiersService.getProductTiers(db, product.id);
    product.is_unlimited = Boolean(product.is_unlimited);

    const images = await db.prepare(
      "SELECT id, image_url, alt_text, sort_order FROM product_images WHERE product_id = ? ORDER BY sort_order ASC;"
    ).bind(product.id).all();
    product.images = images?.results || [];

    return product;
  }
}
