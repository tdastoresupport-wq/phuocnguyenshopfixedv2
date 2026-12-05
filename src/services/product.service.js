/**
 * Service xử lý nghiệp vụ Sản phẩm (Product Service).
 */

import { ProductsRepository } from "../db/products.repository.js";
import { RewardPoolRepository } from "../db/reward-pool.repository.js";
import { BlindBoxEngineService } from "./blindbox-engine.service.js";
import { FFBlindboxRepository } from "../db/ff-blindbox.repository.js";
import { FFBlindBoxEngineService } from "./ff-blindbox-engine.service.js";
import { parsePagination, sanitizeString } from "../lib/validation.js";
import { NotFoundError } from "../lib/errors.js";

export class ProductService {
  /**
   * Lấy danh sách sản phẩm với bộ lọc, tìm kiếm và phân trang an toàn.
   *
   * @param {D1Database} db
   * @param {URLSearchParams} query
   * @returns {Promise<Object>}
   */
  static async listProducts(db, query) {
    const { page, limit } = parsePagination(query, 20, 50);

    const search = sanitizeString(query.get("search") || "").slice(0, 100);
    const category = sanitizeString(query.get("category") || "");
    const sort = sanitizeString(query.get("sort") || "created_at");
    const order = sanitizeString(query.get("order") || "desc");

    const minPriceRaw = query.get("min_price");
    const maxPriceRaw = query.get("max_price");
    const min_price = minPriceRaw !== null ? parseInt(minPriceRaw, 10) : undefined;
    const max_price = maxPriceRaw !== null ? parseInt(maxPriceRaw, 10) : undefined;

    const featuredRaw = query.get("featured");
    const featured = featuredRaw === "1" || featuredRaw === "true" ? 1 : undefined;

    return await ProductsRepository.findMany(db, {
      page,
      limit,
      search,
      category,
      sort,
      order,
      min_price: isNaN(min_price) ? undefined : min_price,
      max_price: isNaN(max_price) ? undefined : max_price,
      featured,
      status: "active",
    });
  }

  /**
   * Lấy thông tin chi tiết một sản phẩm theo Slug.
   * Đối với sản phẩm túi mù, cung cấp danh sách phần thưởng minh bạch (chỉ tiêu đề và tỷ trọng, không lộ nội dung mật).
   *
   * @param {D1Database} db
   * @param {string} slug
   * @returns {Promise<Object>}
   */
  static async getProductBySlug(db, slug) {
    const cleanSlug = sanitizeString(slug);
    if (!cleanSlug) {
      throw new NotFoundError("Sản phẩm không tồn tại.");
    }

    const product = await ProductsRepository.findBySlug(db, cleanSlug, true);
    if (!product || product.status !== "active" || product.channel === "wholesale" || product.category_scope === "seller_only") {
      throw new NotFoundError("Sản phẩm không tồn tại hoặc đã ngừng kinh doanh.");
    }

    if (product.product_type === "blind_box") {
      try {
        const poolIds = await BlindBoxEngineService.resolvePoolIdsForProduct(db, product);
        if (poolIds.length > 0) {
          const rawItems = await RewardPoolRepository.getAvailablePoolItems(db, poolIds);
          const totalWeight = rawItems.reduce((acc, it) => acc + (it.weight || 1), 0);
          product.reward_pool = {
            total_items: rawItems.length,
            total_weight: totalWeight,
            rewards: rawItems.map((it) => ({
              id: it.id,
              title: it.title,
              reward_type: it.reward_type,
              weight: it.weight,
              weight_percentage: totalWeight > 0 ? Number(((it.weight / totalWeight) * 100).toFixed(1)) : 0,
              is_unlimited: it.is_unlimited === 1,
            })),
          };
        }
      } catch {
        // Không ngắt trang nếu bảng pool chưa có
      }
    }

    try {
      const ffConfig = await FFBlindboxRepository.getProductConfig(db, product.id);
      if (ffConfig) {
        product.is_ff_vault = true;
        if (ffConfig.enabled === 1 && ffConfig.pool_status === "active" && ffConfig.compliance_status === "approved") {
          const stats = await FFBlindboxRepository.getPoolStats(db, ffConfig.pool_id);
          product.ff_vault = {
            enabled: true,
            compliance_status: "approved",
            pool_id: ffConfig.pool_id,
            pool_name: ffConfig.pool_name,
            total_available: stats.net_available_accounts,
            odds_by_tier: stats.odds_by_tier,
          };
          product.stock_quantity = stats.net_available_accounts;
        } else {
          product.ff_vault = {
            enabled: false,
            compliance_status: ffConfig.compliance_status,
            reason: ffConfig.compliance_status !== "approved"
              ? "Tính năng chưa đủ điều kiện tuân thủ (Compliance pending approval)."
              : "Tính năng đang tạm dừng.",
          };
          product.is_unpurchasable = true;
        }
      }
    } catch {
      // Bỏ qua nếu bảng chưa tồn tại
    }

    return product;
  }
}
