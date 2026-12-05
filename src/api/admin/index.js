/**
 * API Router Quản trị trung tâm: /api/v1/admin/*
 *
 * Tiêu chuẩn bảo mật & phân quyền:
 * - Mọi endpoint yêu cầu phiên đăng nhập hợp lệ (Cookie hoặc Bearer Token) và tài khoản đang active.
 * - Bắt buộc vai trò `admin` hoặc `super_admin` (không bao giờ tin role từ client JSON).
 * - Các tác vụ nhạy cảm (phân quyền vai trò, cài đặt hệ thống cấp cao, xác nhận chuyển khoản hoàn tiền thủ công, tự chỉnh ví) bắt buộc vai trò `super_admin`.
 * - Mọi JSON body được kiểm tra dung lượng & cú pháp qua `parseJsonBody`.
 */

import { authenticate } from "../../middleware/auth.js";
import { UnauthorizedError, ForbiddenError, NotFoundError } from "../../lib/errors.js";
import { apiSuccess, apiError } from "../../lib/response.js";
import { parseJsonBody } from "../../lib/http.js";
import { findAuditLogs } from "../../lib/audit.js";
import { applySecurityHeaders } from "../../lib/security-headers.js";
import { checkRateLimit } from "../../lib/rate-limit.js";
import { writeSecurityEvent } from "../../lib/security-defense.js";
import { handleAdminSecurityApi } from "./security.js";
import { checkDatabaseSchemaHealth, checkOperationalHealth } from "../../lib/database-health.js";
import { InventoryCryptoService } from "../../services/inventory-crypto.service.js";

// Import Admin Services
import { AdminDashboardService } from "../../services/admin/dashboard.service.js";
import { AdminNetResetService } from "../../services/admin/net-reset.service.js";
import { AdminKeyInventoryService } from "../../services/admin/key-inventory.service.js";
import { AdminBlindBoxService } from "../../services/admin/blindbox.service.js";
import { AdminRewardPoolsService } from "../../services/admin/reward-pools.service.js";
import { AdminProductsService } from "../../services/admin/products.service.js";
import { AdminCategoriesService } from "../../services/admin/categories.service.js";
import { AdminOrdersService } from "../../services/admin/orders.service.js";
import { AdminUsersService } from "../../services/admin/users.service.js";
import { AdminBannersService } from "../../services/admin/banners.service.js";
import { AdminMediaService } from "../../services/admin/media.service.js";
import { AdminReviewsService } from "../../services/admin/reviews.service.js";
import { AdminReportsService } from "../../services/admin/reports.service.js";
import { AdminSettingsService } from "../../services/admin/settings.service.js";
import { PaymentReconciliationService } from "../../services/payment-reconciliation.service.js";
import { PaymentFactory } from "../../payments/payment.factory.js";
import { AdminServicesService } from "../../services/admin/services.service.js";
import { AdminServiceOrdersService } from "../../services/admin/service-orders.service.js";
import { AdminWalletService } from "../../services/admin/wallet.service.js";
import { AnnouncementsService } from "../../services/announcements.service.js";
import { AdminSellersService } from "../../services/admin/sellers.service.js";
import { PricingTiersService } from "../../services/admin/pricing-tiers.service.js";
import { WholesaleInventoryService } from "../../services/admin/wholesale-inventory.service.js";
import { AdminFFBlindboxService } from "../../services/admin/ff-blindbox.service.js";
import { FulfillmentQueueService } from "../../services/fulfillment-queue.service.js";

/**
 * Xử lý toàn bộ các yêu cầu thuộc nhánh /api/v1/admin/*
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @param {URL} url
 * @returns {Promise<Response>}
 */
export async function handleAdminApi(request, env, url, ctx = null) {
  const pathname = url.pathname.replace(/\/$/, "");
  const method = request.method;

  // 1. Kiểm tra xác thực Quản trị viên nghiêm ngặt (bắt buộc status === 'active')
  const { user } = await authenticate(request, env, { strictAccountStatus: true });
  if (!user) {
    throw new UnauthorizedError("Yêu cầu đăng nhập tài khoản quản trị để tiếp tục.");
  }

  if (user.role !== "admin" && user.role !== "super_admin") {
    throw new ForbiddenError("Bạn không có quyền truy cập khu vực quản trị.");
  }

  const adminUserId = user.id;

  // Bảo vệ chống spam thao tác ghi trong khu vực Admin
  if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
    await checkRateLimit(env.DB, {
      key: adminUserId,
      action: "admin_write_ops",
      maxRequests: 120,
      windowSeconds: 60,
    });
  }

  // ZevX Security Center (chỉ Super Admin - kiểm tra kép bên trong router & service)
  if (pathname === "/api/v1/admin/security" || pathname.startsWith("/api/v1/admin/security/")) {
    return await handleAdminSecurityApi(request, env, url, { user, ctx });
  }

  // ===========================================================================
  // 0. SYSTEM & SCHEMA HEALTH: /api/v1/admin/system/health
  // ===========================================================================
  if (pathname === "/api/v1/admin/system/health") {
    if (method !== "GET" && method !== "HEAD") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
    }
    const [schemaHealth, operationalHealth, inventoryEncryption] = await Promise.all([
      checkDatabaseSchemaHealth(env),
      checkOperationalHealth(env),
      InventoryCryptoService.checkHealth(env),
    ]);
    return apiSuccess(
      {
        schema: schemaHealth,
        operational: operationalHealth,
        inventoryEncryption,
      },
      "Kiểm tra sức khỏe cơ sở dữ liệu và vận hành thành công.",
      schemaHealth.ok ? 200 : 503,
      {},
      request
    );
  }

  // 0.1 INVENTORY CRYPTO HEALTH: /api/v1/admin/system/crypto-health & /api/v1/admin/inventory/crypto-health
  if (pathname === "/api/v1/admin/system/crypto-health" || pathname === "/api/v1/admin/inventory/crypto-health") {
    if (method !== "GET" && method !== "HEAD") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
    }
    const status = await InventoryCryptoService.checkHealth(env);
    return apiSuccess(
      { inventoryEncryption: status },
      status.configured ? "Hệ thống mã hóa kho đã sẵn sàng." : "Chưa cấu hình khóa mã hóa kho (KEY_ENCRYPTION_KEY).",
      status.configured ? 200 : 503,
      {},
      request
    );
  }

  // ===========================================================================
  // A. DASHBOARD ANALYTICS: /api/v1/admin/dashboard
  // ===========================================================================
  if (pathname === "/api/v1/admin/dashboard") {
    if (method !== "GET" && method !== "HEAD") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
    }
    const data = await AdminDashboardService.getDashboardData(env.DB);
    return apiSuccess(data, "Lấy dữ liệu Dashboard quản trị thành công.", 200, {}, request);
  }

  // Lịch sử mốc đặt lại Net: GET /api/v1/admin/dashboard/net-reset-history
  if (pathname === "/api/v1/admin/dashboard/net-reset-history") {
    if (method !== "GET" && method !== "HEAD") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
    }
    const history = await AdminNetResetService.getResetHistory(env.DB, Object.fromEntries(url.searchParams));
    return apiSuccess(history, "Lấy lịch sử đặt lại Net thành công.", 200, {}, request);
  }

  // Đặt lại mốc Net (Bắt buộc Super Admin): POST /api/v1/admin/dashboard/net-reset
  if (pathname === "/api/v1/admin/dashboard/net-reset") {
    if (method !== "POST") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "POST" }, request);
    }
    if (user.role !== "super_admin") {
      throw new ForbiddenError("Chỉ Super Admin mới có quyền thực hiện đặt lại chỉ số Doanh thu thực nhận (Net).");
    }
    const body = await parseJsonBody(request);
    const result = await AdminNetResetService.performNetReset(env.DB, {
      adminUser: user,
      idempotencyKey: body.idempotencyKey,
      reason: body.reason,
    });
    return apiSuccess(result, "Đặt lại mốc Doanh thu thực nhận (Net) thành công.", 200, {}, request);
  }


  // ===========================================================================
  // B. PRODUCTS MANAGEMENT: /api/v1/admin/products/*
  // ===========================================================================
  if (pathname === "/api/v1/admin/products") {
    if (method === "GET") {
      const result = await AdminProductsService.listProducts(env.DB, Object.fromEntries(url.searchParams));
      return apiSuccess(result, "Lấy danh sách sản phẩm thành công.", 200, {}, request);
    }
    if (method === "POST") {
      const body = await parseJsonBody(request);
      const created = await AdminProductsService.createProduct(env.DB, { ...body, adminUserId });
      return apiSuccess(created, "Tạo sản phẩm mới thành công.", 201, {}, request);
    }
    return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, POST" }, request);
  }

  // Inventory adjustment: POST /api/v1/admin/products/:id/inventory
  const inventoryMatch = pathname.match(/^\/api\/v1\/admin\/products\/([^/]+)\/inventory$/);
  if (inventoryMatch) {
    if (method !== "POST") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "POST" }, request);
    }
    const productId = inventoryMatch[1];
    const body = await parseJsonBody(request);
    const result = await AdminProductsService.adjustInventory(env.DB, {
      productId,
      delta: body.delta,
      newQuantity: body.newQuantity,
      reason: body.reason,
      adminUserId,
    });
    return apiSuccess(result, "Cập nhật tồn kho sản phẩm thành công.", 200, {}, request);
  }

  // ===========================================================================
  // B1. LICENSE KEY INVENTORY: /api/v1/admin/products/:id/keys/*
  // ===========================================================================
  const keyListMatch = pathname.match(/^\/api\/v1\/admin\/products\/([^/]+)\/keys$/);
  if (keyListMatch) {
    if (method !== "GET" && method !== "HEAD") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
    }
    const productId = decodeURIComponent(keyListMatch[1]);
    const [result, inventoryEncryption] = await Promise.all([
      AdminKeyInventoryService.getProductKeyDetails(env.DB, productId, Object.fromEntries(url.searchParams)),
      InventoryCryptoService.checkHealth(env),
    ]);
    return apiSuccess({ ...result, inventoryEncryption }, "Lấy thông tin kho License Key thành công.", 200, {}, request);
  }

  const keyPreviewMatch = pathname.match(/^\/api\/v1\/admin\/products\/([^/]+)\/keys\/preview$/);
  if (keyPreviewMatch) {
    if (method !== "POST") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "POST" }, request);
    }
    const productId = decodeURIComponent(keyPreviewMatch[1]);
    const body = await parseJsonBody(request);
    const result = await AdminKeyInventoryService.previewImport(env.DB, {
      productId,
      rawText: body.rawText,
      env,
    });
    return apiSuccess(result, "Kiểm tra danh sách License Key thành công.", 200, {}, request);
  }

  const keyImportMatch = pathname.match(/^\/api\/v1\/admin\/products\/([^/]+)\/keys\/import$/);
  if (keyImportMatch) {
    if (method !== "POST") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "POST" }, request);
    }
    const productId = decodeURIComponent(keyImportMatch[1]);
    const body = await parseJsonBody(request);
    const result = await AdminKeyInventoryService.importKeys(env.DB, {
      productId,
      rawText: body.rawText,
      adminUserId,
      idempotencyKey: body.idempotencyKey,
    }, env);
    return apiSuccess(result, "Nhập License Key vào kho thành công.", 200, {}, request);
  }

  const keyVoidMatch = pathname.match(/^\/api\/v1\/admin\/products\/([^/]+)\/keys\/void$/);
  if (keyVoidMatch) {
    if (method !== "POST") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "POST" }, request);
    }
    const productId = decodeURIComponent(keyVoidMatch[1]);
    const body = await parseJsonBody(request);
    const keyIds = Array.isArray(body.keyIds) ? body.keyIds : (body.keyId ? [body.keyId] : []);
    const result = await AdminKeyInventoryService.voidKeys(env.DB, {
      productId,
      keyIds,
      reason: body.reason,
      adminUserId,
    });
    return apiSuccess(result, "Vô hiệu hóa License Key thành công.", 200, {}, request);
  }

  // ===========================================================================
  // B2. BLINDBOX DOWNLOAD POOL: /api/v1/admin/products/:id/blindbox/*
  // ===========================================================================
  const blindboxListMatch = pathname.match(/^\/api\/v1\/admin\/products\/([^/]+)\/blindbox$/);
  if (blindboxListMatch) {
    if (method !== "GET" && method !== "HEAD") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
    }
    const productId = decodeURIComponent(blindboxListMatch[1]);
    const [result, inventoryEncryption] = await Promise.all([
      AdminBlindBoxService.getProductBlindboxDetails(env.DB, productId, Object.fromEntries(url.searchParams)),
      InventoryCryptoService.checkHealth(env),
    ]);
    return apiSuccess({ ...result, inventoryEncryption }, "Lấy thông tin kho Túi Mù thành công.", 200, {}, request);
  }

  const blindboxPreviewMatch = pathname.match(/^\/api\/v1\/admin\/products\/([^/]+)\/blindbox\/preview$/);
  if (blindboxPreviewMatch) {
    if (method !== "POST") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "POST" }, request);
    }
    const productId = decodeURIComponent(blindboxPreviewMatch[1]);
    const body = await parseJsonBody(request);
    const result = await AdminBlindBoxService.previewImport(env.DB, {
      productId,
      rawText: body.rawText,
      allowDuplicates: Boolean(body.allowDuplicates),
      env,
    });
    return apiSuccess(result, "Kiểm tra danh sách link Túi Mù thành công.", 200, {}, request);
  }

  const blindboxImportMatch = pathname.match(/^\/api\/v1\/admin\/products\/([^/]+)\/blindbox\/import$/);
  if (blindboxImportMatch) {
    if (method !== "POST") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "POST" }, request);
    }
    const productId = decodeURIComponent(blindboxImportMatch[1]);
    const body = await parseJsonBody(request);
    const result = await AdminBlindBoxService.importLinks(env.DB, {
      productId,
      rawText: body.rawText,
      allowDuplicates: Boolean(body.allowDuplicates),
      adminUserId,
      idempotencyKey: body.idempotencyKey,
    }, env);
    return apiSuccess(result, "Nhập link Túi Mù vào kho thành công.", 200, {}, request);
  }

  const blindboxVoidMatch = pathname.match(/^\/api\/v1\/admin\/products\/([^/]+)\/blindbox\/void$/);
  if (blindboxVoidMatch) {
    if (method !== "POST") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "POST" }, request);
    }
    const productId = decodeURIComponent(blindboxVoidMatch[1]);
    const body = await parseJsonBody(request);
    const itemIds = Array.isArray(body.itemIds) ? body.itemIds : (body.itemId ? [body.itemId] : []);
    const result = await AdminBlindBoxService.voidItems(env.DB, {
      productId,
      itemIds,
      reason: body.reason,
      adminUserId,
    });
    return apiSuccess(result, "Vô hiệu hóa link Túi Mù thành công.", 200, {}, request);
  }


  // ===========================================================================
  // B3. REWARD POOLS & BLINDBOX ENGINE: /api/v1/admin/reward-pools/*
  // ===========================================================================
  if (pathname === "/api/v1/admin/blindbox/history") {
    if (method !== "GET" && method !== "HEAD") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
    }
    const result = await AdminRewardPoolsService.getUnboxHistory(env.DB, Object.fromEntries(url.searchParams));
    return apiSuccess(result, "Lấy lịch sử mở thưởng túi mù thành công.", 200, {}, request);
  }

  // Item detail, update, delete: /api/v1/admin/reward-pools/:poolId/items/:itemId
  const poolItemDetailMatch = pathname.match(/^\/api\/v1\/admin\/reward-pools\/([^/]+)\/items\/([^/]+)$/);
  if (poolItemDetailMatch) {
    const poolId = decodeURIComponent(poolItemDetailMatch[1]);
    const itemId = decodeURIComponent(poolItemDetailMatch[2]);
    if (method === "PUT") {
      const body = await parseJsonBody(request);
      const updated = await AdminRewardPoolsService.updatePoolItem(env.DB, poolId, itemId, body, adminUserId);
      return apiSuccess(updated, "Cập nhật phần thưởng thành công.", 200, {}, request);
    }
    if (method === "DELETE") {
      const res = await AdminRewardPoolsService.deletePoolItem(env.DB, poolId, itemId, adminUserId);
      return apiSuccess(res, "Xóa phần thưởng thành công.", 200, {}, request);
    }
    return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "PUT, DELETE" }, request);
  }

  // Batch import items: /api/v1/admin/reward-pools/:poolId/items/batch
  const poolItemBatchMatch = pathname.match(/^\/api\/v1\/admin\/reward-pools\/([^/]+)\/items\/batch$/);
  if (poolItemBatchMatch) {
    if (method !== "POST") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "POST" }, request);
    }
    const poolId = decodeURIComponent(poolItemBatchMatch[1]);
    const body = await parseJsonBody(request);
    const result = await AdminRewardPoolsService.batchImportPoolItems(env.DB, poolId, body, adminUserId);
    return apiSuccess(result, "Nhập hàng loạt phần thưởng thành công.", 200, {}, request);
  }

  // Items list & create: /api/v1/admin/reward-pools/:poolId/items
  const poolItemsMatch = pathname.match(/^\/api\/v1\/admin\/reward-pools\/([^/]+)\/items$/);
  if (poolItemsMatch) {
    const poolId = decodeURIComponent(poolItemsMatch[1]);
    if (method === "GET") {
      const items = await AdminRewardPoolsService.listPoolItems(env.DB, poolId, Object.fromEntries(url.searchParams));
      return apiSuccess(items, "Lấy danh sách phần thưởng trong nhóm thành công.", 200, {}, request);
    }
    if (method === "POST") {
      const body = await parseJsonBody(request);
      const created = await AdminRewardPoolsService.createPoolItem(env.DB, poolId, body, adminUserId);
      return apiSuccess(created, "Thêm phần thưởng mới thành công.", 201, {}, request);
    }
    return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, POST" }, request);
  }

  // Pool detail, update, delete: /api/v1/admin/reward-pools/:id
  const poolDetailMatch = pathname.match(/^\/api\/v1\/admin\/reward-pools\/([^/]+)$/);
  if (poolDetailMatch) {
    const poolId = decodeURIComponent(poolDetailMatch[1]);
    if (method === "GET") {
      const pool = await AdminRewardPoolsService.getPoolDetail(env.DB, poolId);
      return apiSuccess(pool, "Lấy chi tiết nhóm phần thưởng thành công.", 200, {}, request);
    }
    if (method === "PUT") {
      const body = await parseJsonBody(request);
      const updated = await AdminRewardPoolsService.updatePool(env.DB, poolId, body, adminUserId);
      return apiSuccess(updated, "Cập nhật nhóm phần thưởng thành công.", 200, {}, request);
    }
    if (method === "DELETE") {
      const res = await AdminRewardPoolsService.deletePool(env.DB, poolId, adminUserId);
      return apiSuccess(res, "Xóa nhóm phần thưởng thành công.", 200, {}, request);
    }
    return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, PUT, DELETE" }, request);
  }

  // Pool list & create: /api/v1/admin/reward-pools
  if (pathname === "/api/v1/admin/reward-pools") {
    if (method === "GET") {
      const result = await AdminRewardPoolsService.listPools(env.DB, Object.fromEntries(url.searchParams));
      return apiSuccess(result, "Lấy danh sách nhóm phần thưởng thành công.", 200, {}, request);
    }
    if (method === "POST") {
      const body = await parseJsonBody(request);
      const created = await AdminRewardPoolsService.createPool(env.DB, body, adminUserId);
      return apiSuccess(created, "Tạo nhóm phần thưởng thành công.", 201, {}, request);
    }
    return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, POST" }, request);
  }

  // ===========================================================================
  // B3. WHOLESALE PRICING TIERS: /api/v1/admin/products/:id/tiers
  // ===========================================================================
  const tiersMatch = pathname.match(/^\/api\/v1\/admin\/products\/([^/]+)\/tiers$/);
  if (tiersMatch) {
    const productId = decodeURIComponent(tiersMatch[1]);
    if (method === "GET" || method === "HEAD") {
      const tiers = await PricingTiersService.getProductTiers(env.DB, productId);
      return apiSuccess({ tiers }, "Lấy danh sách bậc giá sỉ thành công.", 200, {}, request);
    }
    if (method === "PUT" || method === "POST") {
      const body = await parseJsonBody(request);
      const tiers = Array.isArray(body) ? body : (body.tiers || []);
      const updatedTiers = await PricingTiersService.setProductTiers(env.DB, productId, tiers, adminUserId);
      return apiSuccess({ tiers: updatedTiers }, "Cập nhật bậc giá sỉ thành công.", 200, {}, request);
    }
    return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, PUT, POST" }, request);
  }

  // ===========================================================================
  // B4. WHOLESALE BULK INVENTORY: /api/v1/admin/products/:id/wholesale/*
  // ===========================================================================
  const wholesalePreviewMatch = pathname.match(/^\/api\/v1\/admin\/products\/([^/]+)\/wholesale\/preview$/);
  if (wholesalePreviewMatch) {
    if (method !== "POST") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "POST" }, request);
    }
    const productId = decodeURIComponent(wholesalePreviewMatch[1]);
    const body = await parseJsonBody(request);
    const result = await WholesaleInventoryService.previewImport(env.DB, {
      productId,
      rawContent: body.rawContent || body.content,
      format: body.format || "auto",
      env,
    });
    return apiSuccess(result, "Kiểm tra xem trước tệp nhập kho thành công.", 200, {}, request);
  }

  const wholesaleImportMatch = pathname.match(/^\/api\/v1\/admin\/products\/([^/]+)\/wholesale\/import$/);
  if (wholesaleImportMatch) {
    if (method !== "POST") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "POST" }, request);
    }
    const productId = decodeURIComponent(wholesaleImportMatch[1]);
    const body = await parseJsonBody(request);
    const idempotencyKey = request.headers.get("Idempotency-Key") || body.idempotencyKey || null;
    const result = await WholesaleInventoryService.executeImport(env.DB, {
      productId,
      rawContent: body.rawContent || body.content,
      format: body.format || "auto",
      idempotencyKey,
      adminUserId,
      env,
    });
    return apiSuccess(result, "Nhập kho bán sỉ hàng loạt thành công.", 200, {}, request);
  }

  const wholesaleBatchesMatch = pathname.match(/^\/api\/v1\/admin\/products\/([^/]+)\/wholesale\/batches$/);
  if (wholesaleBatchesMatch) {
    if (method !== "GET" && method !== "HEAD") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
    }
    const productId = decodeURIComponent(wholesaleBatchesMatch[1]);
    const result = await WholesaleInventoryService.listBatches(env.DB, productId, Object.fromEntries(url.searchParams));
    return apiSuccess(result, "Lấy danh sách các lô nhập kho thành công.", 200, {}, request);
  }

  // ===========================================================================
  // B5. ZEVX FF MYSTERY VAULT: /api/v1/admin/ff-blindbox/*
  // ===========================================================================
  if (pathname.startsWith("/api/v1/admin/ff-blindbox")) {
    // 1. Overview: GET /api/v1/admin/ff-blindbox/overview
    if (pathname === "/api/v1/admin/ff-blindbox/overview") {
      if (method !== "GET" && method !== "HEAD") {
        return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
      }
      const overview = await AdminFFBlindboxService.getOverview(env.DB);
      return apiSuccess(overview, "Lấy dữ liệu tổng quan ZevX FF Mystery Vault thành công.", 200, {}, request);
    }

    // 2. Health: GET /api/v1/admin/ff-blindbox/health
    if (pathname === "/api/v1/admin/ff-blindbox/health") {
      if (method !== "GET" && method !== "HEAD") {
        return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
      }
      const [encryptionHealth, schemaHealth] = await Promise.all([
        InventoryCryptoService.checkHealth(env),
        checkDatabaseSchemaHealth(env),
      ]);
      return apiSuccess(
        {
          configured: encryptionHealth.configured,
          encryption: encryptionHealth,
          schema: schemaHealth,
        },
        "Kiểm tra sức khỏe FF Blindbox thành công.",
        200,
        {},
        request
      );
    }

    // 3. Delivery History: GET /api/v1/admin/ff-blindbox/history
    if (pathname === "/api/v1/admin/ff-blindbox/history") {
      if (method !== "GET" && method !== "HEAD") {
        return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
      }
      const history = await AdminFFBlindboxService.listDeliveries(env.DB, Object.fromEntries(url.searchParams));
      return apiSuccess({ deliveries: history }, "Lấy lịch sử bàn giao tài khoản thành công.", 200, {}, request);
    }

    // 4. Cleanup holds: POST /api/v1/admin/ff-blindbox/holds/cleanup
    if (pathname === "/api/v1/admin/ff-blindbox/holds/cleanup") {
      if (method !== "POST") {
        return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "POST" }, request);
      }
      const res = await AdminFFBlindboxService.cleanupExpiredHolds(env.DB, user);
      return apiSuccess(res, "Đã giải phóng các hold tài khoản hết hạn.", 200, {}, request);
    }

    // 5. Product Config: GET/PUT /api/v1/admin/ff-blindbox/products/:productId/config
    const ffProdConfigMatch = pathname.match(/^\/api\/v1\/admin\/ff-blindbox\/products\/([^/]+)\/config$/);
    if (ffProdConfigMatch) {
      const productId = decodeURIComponent(ffProdConfigMatch[1]);
      if (method === "GET" || method === "HEAD") {
        const config = await AdminFFBlindboxService.getProductConfig(env.DB, productId);
        return apiSuccess({ config }, "Lấy cấu hình FF Vault thành công.", 200, {}, request);
      }
      if (method === "PUT" || method === "POST") {
        const body = await parseJsonBody(request);
        const config = await AdminFFBlindboxService.updateProductConfig(env.DB, productId, body, user);
        return apiSuccess({ config }, "Cập nhật cấu hình FF Vault thành công.", 200, {}, request);
      }
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, PUT, POST" }, request);
    }

    // 6. Preview Import: POST /api/v1/admin/ff-blindbox/pools/:poolId/accounts/preview
    const ffPreviewMatch = pathname.match(/^\/api\/v1\/admin\/ff-blindbox\/pools\/([^/]+)\/accounts\/preview$/);
    if (ffPreviewMatch) {
      if (method !== "POST") {
        return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "POST" }, request);
      }
      const poolId = decodeURIComponent(ffPreviewMatch[1]);
      const body = await parseJsonBody(request);
      const preview = await AdminFFBlindboxService.previewImport(env.DB, poolId, body.rawJsonlText || body.rawText, env);
      return apiSuccess(preview, "Xem trước dữ liệu import thành công.", 200, {}, request);
    }

    // 7. Bulk Import: POST /api/v1/admin/ff-blindbox/pools/:poolId/accounts/import
    const ffImportMatch = pathname.match(/^\/api\/v1\/admin\/ff-blindbox\/pools\/([^/]+)\/accounts\/import$/);
    if (ffImportMatch) {
      if (method !== "POST") {
        return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "POST" }, request);
      }
      const poolId = decodeURIComponent(ffImportMatch[1]);
      const body = await parseJsonBody(request);
      const idempotencyKey = request.headers.get("Idempotency-Key") || body.idempotencyKey || null;
      const res = await AdminFFBlindboxService.importAccounts(
        env.DB,
        poolId,
        { rawJsonlText: body.rawJsonlText || body.rawText, idempotencyKey },
        user,
        env
      );
      return apiSuccess(res, "Nhập tài khoản hàng loạt thành công.", 201, {}, request);
    }

    // 8. Accounts List: GET /api/v1/admin/ff-blindbox/pools/:poolId/accounts
    const ffAccountsListMatch = pathname.match(/^\/api\/v1\/admin\/ff-blindbox\/pools\/([^/]+)\/accounts$/);
    if (ffAccountsListMatch) {
      if (method !== "GET" && method !== "HEAD") {
        return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
      }
      const poolId = decodeURIComponent(ffAccountsListMatch[1]);
      const result = await AdminFFBlindboxService.listAccounts(env.DB, poolId, Object.fromEntries(url.searchParams));
      return apiSuccess(result, "Lấy danh sách tài khoản kho thành công.", 200, {}, request);
    }

    // 9. Batches List: GET /api/v1/admin/ff-blindbox/pools/:poolId/batches
    const ffBatchesMatch = pathname.match(/^\/api\/v1\/admin\/ff-blindbox\/pools\/([^/]+)\/batches$/);
    if (ffBatchesMatch) {
      if (method !== "GET" && method !== "HEAD") {
        return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
      }
      const poolId = decodeURIComponent(ffBatchesMatch[1]);
      const batches = await AdminFFBlindboxService.listBatches(env.DB, poolId, Object.fromEntries(url.searchParams));
      return apiSuccess({ batches }, "Lấy lịch sử đợt nhập thành công.", 200, {}, request);
    }

    // 10. Compliance Approval: POST /api/v1/admin/ff-blindbox/pools/:poolId/compliance
    const ffComplianceMatch = pathname.match(/^\/api\/v1\/admin\/ff-blindbox\/pools\/([^/]+)\/compliance$/);
    if (ffComplianceMatch) {
      if (method !== "POST") {
        return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "POST" }, request);
      }
      const poolId = decodeURIComponent(ffComplianceMatch[1]);
      const body = await parseJsonBody(request);
      const updated = await AdminFFBlindboxService.updatePoolCompliance(env.DB, poolId, body, user);
      return apiSuccess({ pool: updated }, "Cập nhật phê duyệt tuân thủ (Compliance Gate) thành công.", 200, {}, request);
    }

    // 11. Pool Detail, Update, Delete: /api/v1/admin/ff-blindbox/pools/:poolId
    const ffPoolDetailMatch = pathname.match(/^\/api\/v1\/admin\/ff-blindbox\/pools\/([^/]+)$/);
    if (ffPoolDetailMatch) {
      const poolId = decodeURIComponent(ffPoolDetailMatch[1]);
      if (method === "GET" || method === "HEAD") {
        const detail = await AdminFFBlindboxService.getPoolDetail(env.DB, poolId);
        return apiSuccess(detail, "Lấy chi tiết nhóm kho thành công.", 200, {}, request);
      }
      if (method === "PUT" || method === "PATCH") {
        const body = await parseJsonBody(request);
        const updated = await AdminFFBlindboxService.updatePool(env.DB, poolId, body, user);
        return apiSuccess({ pool: updated }, "Cập nhật nhóm kho thành công.", 200, {}, request);
      }
      if (method === "DELETE") {
        const res = await AdminFFBlindboxService.deletePool(env.DB, poolId, user);
        return apiSuccess(res, "Xóa nhóm kho thành công.", 200, {}, request);
      }
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, PUT, PATCH, DELETE" }, request);
    }

    // 12. Pool List & Create: /api/v1/admin/ff-blindbox/pools
    if (pathname === "/api/v1/admin/ff-blindbox/pools") {
      if (method === "GET" || method === "HEAD") {
        const pools = await AdminFFBlindboxService.listPools(env.DB, Object.fromEntries(url.searchParams));
        return apiSuccess({ pools }, "Lấy danh sách nhóm kho thành công.", 200, {}, request);
      }
      if (method === "POST") {
        const body = await parseJsonBody(request);
        const pool = await AdminFFBlindboxService.createPool(env.DB, body, user);
        return apiSuccess({ pool }, "Tạo nhóm kho thành công.", 201, {}, request);
      }
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, POST" }, request);
    }

    // 13. Quarantine account: POST /api/v1/admin/ff-blindbox/accounts/:id/quarantine
    const ffQuarantineMatch = pathname.match(/^\/api\/v1\/admin\/ff-blindbox\/accounts\/([^/]+)\/quarantine$/);
    if (ffQuarantineMatch) {
      if (method !== "POST") {
        return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "POST" }, request);
      }
      const accountId = decodeURIComponent(ffQuarantineMatch[1]);
      const body = await parseJsonBody(request);
      const res = await AdminFFBlindboxService.quarantineAccount(env.DB, accountId, body.reason, user);
      return apiSuccess(res, "Đã chuyển tài khoản sang trạng thái cách ly (quarantined).", 200, {}, request);
    }

    // 14. Void account: POST /api/v1/admin/ff-blindbox/accounts/:id/void
    const ffVoidMatch = pathname.match(/^\/api\/v1\/admin\/ff-blindbox\/accounts\/([^/]+)\/void$/);
    if (ffVoidMatch) {
      if (method !== "POST") {
        return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "POST" }, request);
      }
      const accountId = decodeURIComponent(ffVoidMatch[1]);
      const body = await parseJsonBody(request);
      const res = await AdminFFBlindboxService.voidAccount(env.DB, accountId, body.reason, user);
      return apiSuccess(res, "Đã hủy bỏ (void) tài khoản thành công.", 200, {}, request);
    }

    return apiError("NOT_FOUND", "Endpoint FF Blindbox không tồn tại.", 404, null, {}, request);
  }

  // Product detail, update, archive: /api/v1/admin/products/:id
  const productDetailMatch = pathname.match(/^\/api\/v1\/admin\/products\/([^/]+)$/);
  if (productDetailMatch) {
    const productId = productDetailMatch[1];
    if (method === "GET") {
      const product = await AdminProductsService.getProductById(env.DB, productId);
      if (!product) throw new NotFoundError("Sản phẩm không tồn tại.");
      return apiSuccess(product, "Lấy thông tin chi tiết sản phẩm thành công.", 200, {}, request);
    }
    if (method === "PUT" || method === "PATCH") {
      const body = await parseJsonBody(request);
      const updated = await AdminProductsService.updateProduct(env.DB, productId, body, adminUserId);
      return apiSuccess(updated, "Cập nhật sản phẩm thành công.", 200, {}, request);
    }
    if (method === "DELETE") {
      const result = await AdminProductsService.archiveProduct(env.DB, productId, adminUserId);
      return apiSuccess(result, "Đã lưu trữ/xóa sản phẩm thành công.", 200, {}, request);
    }
    return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, PUT, PATCH, DELETE" }, request);
  }

  // ===========================================================================
  // C. CATEGORIES MANAGEMENT: /api/v1/admin/categories/*
  // ===========================================================================
  if (pathname === "/api/v1/admin/categories") {
    if (method === "GET") {
      const result = await AdminCategoriesService.listCategories(env.DB, Object.fromEntries(url.searchParams));
      return apiSuccess(result, "Lấy danh mục sản phẩm thành công.", 200, {}, request);
    }
    if (method === "POST") {
      const body = await parseJsonBody(request);
      const created = await AdminCategoriesService.createCategory(env.DB, { ...body, adminUserId });
      return apiSuccess(created, "Tạo danh mục mới thành công.", 201, {}, request);
    }
    return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, POST" }, request);
  }

  const categoryDetailMatch = pathname.match(/^\/api\/v1\/admin\/categories\/([^/]+)$/);
  if (categoryDetailMatch) {
    const categoryId = categoryDetailMatch[1];
    if (method === "GET") {
      const category = await AdminCategoriesService.getCategoryById(env.DB, categoryId);
      if (!category) throw new NotFoundError("Danh mục không tồn tại.");
      return apiSuccess(category, "Lấy thông tin danh mục thành công.", 200, {}, request);
    }
    if (method === "PUT" || method === "PATCH") {
      const body = await parseJsonBody(request);
      const updated = await AdminCategoriesService.updateCategory(env.DB, { id: categoryId, ...body, adminUserId });
      return apiSuccess(updated, "Cập nhật danh mục thành công.", 200, {}, request);
    }
    if (method === "DELETE") {
      const result = await AdminCategoriesService.deleteCategory(env.DB, { id: categoryId, adminUserId });
      return apiSuccess(result, "Xóa danh mục thành công.", 200, {}, request);
    }
    return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, PUT, PATCH, DELETE" }, request);
  }

  // ===========================================================================
  // D. ORDERS MANAGEMENT: /api/v1/admin/orders/*
  // ===========================================================================
  if (pathname === "/api/v1/admin/orders") {
    if (method === "GET") {
      const result = await AdminOrdersService.listOrders(env.DB, Object.fromEntries(url.searchParams));
      return apiSuccess(result, "Lấy danh sách đơn hàng thành công.", 200, {}, request);
    }
    return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET" }, request);
  }

  // Order status update: PUT /api/v1/admin/orders/:id/status
  const orderStatusMatch = pathname.match(/^\/api\/v1\/admin\/orders\/([^/]+)\/status$/);
  if (orderStatusMatch) {
    if (method !== "PUT" && method !== "PATCH") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "PUT, PATCH" }, request);
    }
    const orderId = orderStatusMatch[1];
    const body = await parseJsonBody(request);
    const updated = await AdminOrdersService.updateOrderStatus(env.DB, {
      orderId,
      newStatus: body.status || body.order_status || body.newStatus,
      note: body.note,
      adminUserId,
      adminUser: user,
      env,
    });
    return apiSuccess(updated, "Cập nhật trạng thái đơn hàng thành công.", 200, {}, request);
  }

  // Order manual payment verification: POST /api/v1/admin/orders/:id/verify-payment
  const orderVerifyPaymentMatch = pathname.match(/^\/api\/v1\/admin\/orders\/([^/]+)\/verify-payment$/);
  if (orderVerifyPaymentMatch) {
    if (method !== "POST") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "POST" }, request);
    }
    const orderId = orderVerifyPaymentMatch[1];
    const body = await parseJsonBody(request);
    const verified = await AdminOrdersService.verifyPayment(env.DB, {
      orderId,
      transactionId: body.transactionId || body.transaction_id || body.paymentReference,
      paymentMethod: body.paymentMethod || body.payment_method,
      note: body.note,
      adminUserId,
      adminUser: user,
      env,
    });
    return apiSuccess(verified, "Xác nhận thanh toán đơn hàng thành công.", 200, {}, request);
  }

  // Order refund: POST /api/v1/admin/orders/:id/refund
  const orderRefundMatch = pathname.match(/^\/api\/v1\/admin\/orders\/([^/]+)\/refund$/);
  if (orderRefundMatch) {
    if (method !== "POST") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "POST" }, request);
    }
    const orderId = orderRefundMatch[1];
    const body = await parseJsonBody(request);
    const refunded = await AdminOrdersService.refundOrder(env.DB, {
      orderId,
      reason: body.reason,
      refundAmount: body.refundAmount !== undefined ? body.refundAmount : body.amount,
      action: body.action || "request",
      externalReference: body.externalReference || body.external_reference || body.transactionId,
      evidence: body.evidence || body.receipt,
      adminUserId,
      adminUser: user,
      env,
    });
    return apiSuccess(refunded, "Xử lý yêu cầu hoàn tiền thành công.", 200, {}, request);
  }

  // Order detail: GET /api/v1/admin/orders/:id
  const orderDetailMatch = pathname.match(/^\/api\/v1\/admin\/orders\/([^/]+)$/);
  if (orderDetailMatch) {
    const orderId = orderDetailMatch[1];
    if (method === "GET") {
      const order = await AdminOrdersService.getOrderDetail(env.DB, orderId, { env });
      return apiSuccess(order, "Lấy thông tin chi tiết đơn hàng thành công.", 200, {}, request);
    }
    return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET" }, request);
  }

  // ===========================================================================
  // E0. SELLER MANAGEMENT: /api/v1/admin/sellers/*
  // ===========================================================================
  if (pathname === "/api/v1/admin/sellers/analytics") {
    if (method !== "GET" && method !== "HEAD") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
    }
    const analytics = await AdminSellersService.getSellerAnalytics(env.DB);
    return apiSuccess(analytics, "Lấy số liệu thống kê bán sỉ thành công.", 200, {}, request);
  }

  if (pathname === "/api/v1/admin/sellers/orders") {
    if (method !== "GET" && method !== "HEAD") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
    }
    const options = {
      ...Object.fromEntries(url.searchParams),
      order_channel: "wholesale",
    };
    const orders = await AdminOrdersService.listOrders(env.DB, options);
    return apiSuccess(orders, "Lấy danh sách đơn hàng sỉ toàn hệ thống thành công.", 200, {}, request);
  }

  if (pathname === "/api/v1/admin/sellers") {
    if (method !== "GET" && method !== "HEAD") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
    }
    const result = await AdminSellersService.listSellers(env.DB, Object.fromEntries(url.searchParams));
    return apiSuccess(result, "Lấy danh sách Seller thành công.", 200, {}, request);
  }

  const sellerGrantMatch = pathname.match(/^\/api\/v1\/admin\/sellers\/([^/]+)\/grant$/);
  if (sellerGrantMatch) {
    if (method !== "POST") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "POST" }, request);
    }
    const targetUserId = decodeURIComponent(sellerGrantMatch[1]);
    const body = await parseJsonBody(request);
    const result = await AdminSellersService.grantSellerRole(env.DB, {
      targetUserId,
      notes: body.notes,
      adminUser: user,
    });
    return apiSuccess(result, "Cấp quyền Seller thành công.", 200, {}, request);
  }

  const sellerRevokeMatch = pathname.match(/^\/api\/v1\/admin\/sellers\/([^/]+)\/revoke$/);
  if (sellerRevokeMatch) {
    if (method !== "POST") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "POST" }, request);
    }
    const targetUserId = decodeURIComponent(sellerRevokeMatch[1]);
    const body = await parseJsonBody(request);
    const result = await AdminSellersService.revokeSellerRole(env.DB, {
      targetUserId,
      reason: body.reason,
      adminUser: user,
    });
    return apiSuccess(result, "Thu hồi quyền Seller thành công.", 200, {}, request);
  }

  const sellerStatusMatch = pathname.match(/^\/api\/v1\/admin\/sellers\/([^/]+)\/status$/);
  if (sellerStatusMatch) {
    if (method !== "POST" && method !== "PUT" && method !== "PATCH") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "POST, PUT, PATCH" }, request);
    }
    const targetUserId = decodeURIComponent(sellerStatusMatch[1]);
    const body = await parseJsonBody(request);
    const result = await AdminSellersService.setSellerStatus(env.DB, {
      targetUserId,
      status: body.status,
      reason: body.reason,
      adminUser: user,
    });
    return apiSuccess(result, "Cập nhật trạng thái Seller thành công.", 200, {}, request);
  }

  const sellerDetailMatch = pathname.match(/^\/api\/v1\/admin\/sellers\/([^/]+)$/);
  if (sellerDetailMatch) {
    if (method !== "GET" && method !== "HEAD") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
    }
    const targetUserId = decodeURIComponent(sellerDetailMatch[1]);
    const detail = await AdminSellersService.getSellerDetail(env.DB, targetUserId);
    return apiSuccess(detail, "Lấy thông tin Seller thành công.", 200, {}, request);
  }

  // ===========================================================================
  // E. USERS MANAGEMENT: /api/v1/admin/users/*
  // ===========================================================================
  if (pathname === "/api/v1/admin/users") {
    if (method === "GET") {
      const result = await AdminUsersService.listUsers(env.DB, Object.fromEntries(url.searchParams));
      return apiSuccess(result, "Lấy danh sách người dùng thành công.", 200, {}, request);
    }
    return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET" }, request);
  }

  // User status update: PUT /api/v1/admin/users/:id/status
  const userStatusMatch = pathname.match(/^\/api\/v1\/admin\/users\/([^/]+)\/status$/);
  if (userStatusMatch) {
    if (method !== "PUT" && method !== "PATCH") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "PUT, PATCH" }, request);
    }
    const targetUserId = userStatusMatch[1];
    const body = await parseJsonBody(request);
    const result = await AdminUsersService.setUserStatus(env.DB, {
      targetUserId,
      status: body.status,
      reason: body.reason,
      adminUser: user,
    });
    return apiSuccess(result, "Cập nhật trạng thái người dùng thành công.", 200, {}, request);
  }

  // User role update (Super Admin only!): PUT /api/v1/admin/users/:id/role
  const userRoleMatch = pathname.match(/^\/api\/v1\/admin\/users\/([^/]+)\/role$/);
  if (userRoleMatch) {
    if (method !== "PUT" && method !== "PATCH") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "PUT, PATCH" }, request);
    }
    if (user.role !== "super_admin") {
      throw new ForbiddenError("Chỉ Super Admin mới có quyền thay đổi vai trò người dùng.");
    }
    const targetUserId = userRoleMatch[1];
    const body = await parseJsonBody(request);
    const result = await AdminUsersService.setUserRole(env.DB, {
      targetUserId,
      role: body.role,
      adminUser: user,
    });
    return apiSuccess(result, "Cập nhật vai trò người dùng thành công.", 200, {}, request);
  }

  // User detail: GET /api/v1/admin/users/:id
  const userDetailMatch = pathname.match(/^\/api\/v1\/admin\/users\/([^/]+)$/);
  if (userDetailMatch) {
    const targetUserId = userDetailMatch[1];
    if (method === "GET") {
      const userDetail = await AdminUsersService.getUserDetail(env.DB, targetUserId);
      return apiSuccess(userDetail, "Lấy thông tin người dùng thành công.", 200, {}, request);
    }
    return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET" }, request);
  }

  // ===========================================================================
  // F. BANNERS CMS: /api/v1/admin/banners/*
  // ===========================================================================
  if (pathname === "/api/v1/admin/banners") {
    if (method === "GET") {
      const result = await AdminBannersService.listBanners(env.DB, Object.fromEntries(url.searchParams));
      return apiSuccess(result, "Lấy danh sách banner thành công.", 200, {}, request);
    }
    if (method === "POST") {
      const body = await parseJsonBody(request);
      const created = await AdminBannersService.createBanner(env.DB, body, adminUserId);
      return apiSuccess(created, "Tạo banner mới thành công.", 201, {}, request);
    }
    return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, POST" }, request);
  }

  const bannerDetailMatch = pathname.match(/^\/api\/v1\/admin\/banners\/([^/]+)$/);
  if (bannerDetailMatch) {
    const bannerId = bannerDetailMatch[1];
    if (method === "GET") {
      const banner = await AdminBannersService.getBannerById(env.DB, bannerId);
      if (!banner) throw new NotFoundError("Banner không tồn tại.");
      return apiSuccess(banner, "Lấy thông tin banner thành công.", 200, {}, request);
    }
    if (method === "PUT" || method === "PATCH") {
      const body = await parseJsonBody(request);
      const updated = await AdminBannersService.updateBanner(env.DB, bannerId, body, adminUserId);
      return apiSuccess(updated, "Cập nhật banner thành công.", 200, {}, request);
    }
    if (method === "DELETE") {
      const result = await AdminBannersService.deleteBanner(env.DB, bannerId, adminUserId);
      return apiSuccess(result, "Xóa banner thành công.", 200, {}, request);
    }
    return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, PUT, PATCH, DELETE" }, request);
  }

  // ===========================================================================
  // G. STATIC MEDIA ASSETS: /api/v1/admin/media/*
  // ===========================================================================
  if (pathname === "/api/v1/admin/media") {
    if (method === "GET") {
      const result = await AdminMediaService.listMedia(Object.fromEntries(url.searchParams));
      return apiSuccess(result, "Lấy danh sách tệp tin tĩnh thành công.", 200, {}, request);
    }
    if (method === "POST") {
      return apiError(
        "STORAGE_UPLOAD_UNAVAILABLE",
        "Tính năng tải lên tệp trực tiếp trong runtime đã được đóng theo kiến trúc Thư viện Ảnh tĩnh (Static Asset Library). Vui lòng thêm tệp vào thư mục 'public/assets/images/' trong repository, chạy 'npm run manifest:generate', commit và triển khai lại.",
        501,
        null,
        {},
        request
      );
    }
    return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, POST" }, request);
  }

  const mediaDetailMatch = pathname.match(/^\/api\/v1\/admin\/media\/([^/]+)$/);
  if (mediaDetailMatch) {
    const mediaId = mediaDetailMatch[1];
    if (method === "GET") {
      const media = await AdminMediaService.getMediaById(mediaId);
      if (!media) throw new NotFoundError("Tệp tin không tồn tại trong danh mục tài nguyên tĩnh.");
      return apiSuccess(media, "Lấy thông tin tệp tin thành công.", 200, {}, request);
    }
    if (method === "DELETE") {
      return apiError(
        "STATIC_ASSET_READ_ONLY",
        "Không thể xóa tệp tĩnh đang triển khai trong runtime. Để gỡ ảnh, vui lòng xóa tệp khỏi thư mục 'public/assets/images/' trong repository, commit và triển khai lại.",
        501,
        null,
        {},
        request
      );
    }
    return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, DELETE" }, request);
  }

  // ===========================================================================
  // H. REVIEWS MODERATION: /api/v1/admin/reviews/*
  // ===========================================================================
  if (pathname === "/api/v1/admin/reviews") {
    if (method === "GET") {
      const result = await AdminReviewsService.listReviews(env.DB, Object.fromEntries(url.searchParams));
      return apiSuccess(result, "Lấy danh sách đánh giá thành công.", 200, {}, request);
    }
    return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET" }, request);
  }

  const reviewStatusMatch = pathname.match(/^\/api\/v1\/admin\/reviews\/([^/]+)\/status$/);
  if (reviewStatusMatch) {
    if (method !== "PUT" && method !== "PATCH") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "PUT, PATCH" }, request);
    }
    const reviewId = reviewStatusMatch[1];
    const body = await parseJsonBody(request);
    const updated = await AdminReviewsService.updateReviewStatus(env.DB, {
      id: reviewId,
      status: body.status,
      adminUserId,
    });
    return apiSuccess(updated, "Cập nhật trạng thái duyệt đánh giá thành công.", 200, {}, request);
  }

  const reviewDetailMatch = pathname.match(/^\/api\/v1\/admin\/reviews\/([^/]+)$/);
  if (reviewDetailMatch) {
    const reviewId = reviewDetailMatch[1];
    if (method === "GET") {
      const review = await AdminReviewsService.getReviewById(env.DB, reviewId);
      if (!review) throw new NotFoundError("Đánh giá không tồn tại.");
      return apiSuccess(review, "Lấy chi tiết đánh giá thành công.", 200, {}, request);
    }
    if (method === "DELETE") {
      const result = await AdminReviewsService.deleteReview(env.DB, { id: reviewId, adminUserId });
      return apiSuccess(result, "Xóa đánh giá thành công.", 200, {}, request);
    }
    return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, DELETE" }, request);
  }

  // ===========================================================================
  // I. REPORTS & CSV EXPORT: /api/v1/admin/reports/*
  // ===========================================================================
  if (pathname === "/api/v1/admin/reports" || pathname === "/api/v1/admin/reports/summary") {
    if (method !== "GET" && method !== "HEAD") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
    }
    const summary = await AdminReportsService.getSummaryReport(env.DB);
    return apiSuccess(summary, "Lấy báo cáo tổng quan thành công.", 200, {}, request);
  }

  const exportMatch = pathname.match(/^\/api\/v1\/admin\/reports\/export\/(orders|products|users)$/);
  if (exportMatch) {
    if (method !== "GET") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET" }, request);
    }
    const type = exportMatch[1];
    let csvContent = "";
    const dateStr = new Date().toISOString().slice(0, 10);
    const fileName = `zevx_${type}_${dateStr}.csv`;

    if (type === "orders") {
      csvContent = await AdminReportsService.exportOrdersCsv(env.DB);
    } else if (type === "products") {
      csvContent = await AdminReportsService.exportProductsCsv(env.DB);
    } else if (type === "users") {
      csvContent = await AdminReportsService.exportUsersCsv(env.DB);
    }

    const csvRes = new Response(csvContent, {
      status: 200,
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="${fileName}"`,
        "Cache-Control": "no-store, no-cache, must-revalidate",
      },
    });
    return applySecurityHeaders(csvRes, request, env);
  }

  // ===========================================================================
  // J. SITE SETTINGS: /api/v1/admin/settings/*
  // ===========================================================================
  if (pathname === "/api/v1/admin/settings") {
    if (method === "GET") {
      const settings = await AdminSettingsService.getAllSettings(env.DB, user);
      return apiSuccess(settings, "Lấy danh sách cấu hình website thành công.", 200, {}, request);
    }
    if (method === "PUT" || method === "PATCH") {
      const body = await parseJsonBody(request);
      const updated = await AdminSettingsService.updateSettings(env.DB, {
        entries: body.settings || body.entries || body,
        adminUserId: user.id,
        adminUser: user,
      });
      return apiSuccess(updated, "Cập nhật cấu hình website thành công.", 200, {}, request);
    }
    return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, PUT, PATCH" }, request);
  }

  // ===========================================================================
  // K. ACTIVITY / AUDIT LOGS: /api/v1/admin/activity
  // ===========================================================================
  if (pathname === "/api/v1/admin/activity") {
    if (method !== "GET" && method !== "HEAD") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
    }
    const logs = await findAuditLogs(env.DB, Object.fromEntries(url.searchParams));
    return apiSuccess(logs, "Lấy danh sách nhật ký hoạt động quản trị thành công.", 200, {}, request);
  }

  // ===========================================================================
  // L. PAYMENTS & RECONCILIATION: /api/v1/admin/payments/*
  // ===========================================================================
  if (pathname === "/api/v1/admin/payments/providers") {
    if (method !== "GET" && method !== "HEAD") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
    }
    const statuses = PaymentFactory.getAdminProviderStatuses(env);
    return apiSuccess(statuses, "Lấy trạng thái cấu hình cổng thanh toán thành công.", 200, {}, request);
  }

  if (pathname === "/api/v1/admin/payments/overview") {
    if (method !== "GET" && method !== "HEAD") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
    }
    const overview = await PaymentReconciliationService.getOverview(env.DB);
    return apiSuccess(overview, "Lấy tổng quan đối soát thanh toán thành công.", 200, {}, request);
  }

  if (pathname === "/api/v1/admin/payments/transactions") {
    if (method !== "GET" && method !== "HEAD") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
    }
    const transactions = await PaymentReconciliationService.listTransactions(env.DB, Object.fromEntries(url.searchParams));
    return apiSuccess(transactions, "Lấy danh sách giao dịch thanh toán thành công.", 200, {}, request);
  }

  if (pathname === "/api/v1/admin/payments/reconciliation") {
    if (method !== "GET" && method !== "HEAD") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
    }
    const logs = await PaymentReconciliationService.listDiscrepancies(env.DB, Object.fromEntries(url.searchParams));
    return apiSuccess(logs, "Lấy danh sách đối soát thanh toán thành công.", 200, {}, request);
  }

  const resolveMatch = pathname.match(/^\/api\/v1\/admin\/payments\/reconciliation\/([^/]+)\/resolve$/);
  if (resolveMatch) {
    if (method !== "POST") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "POST" }, request);
    }
    const logId = resolveMatch[1];
    const body = await parseJsonBody(request);
    const resolved = await PaymentReconciliationService.resolveDiscrepancy(env.DB, logId, {
      resolvedBy: adminUserId,
      resolutionNote: body.note || body.resolutionNote || "",
      status: body.status || "resolved",
    });
    return apiSuccess(resolved, "Giải quyết mục đối soát thành công.", 200, {}, request);
  }

  // ===========================================================================
  // L2. FULFILLMENT QUEUE & RECOVERY: /api/v1/admin/fulfillment/*
  // ===========================================================================
  if (pathname === "/api/v1/admin/fulfillment/jobs") {
    if (method !== "GET" && method !== "HEAD") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
    }
    const queueList = await FulfillmentQueueService.listJobsForAdmin(
      env.DB,
      Object.fromEntries(url.searchParams)
    );
    return apiSuccess(queueList, "Lấy danh sách hàng đợi bàn giao thành công.", 200, {}, request);
  }

  if (pathname === "/api/v1/admin/fulfillment/process") {
    if (method !== "POST") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "POST" }, request);
    }
    const body = await parseJsonBody(request);
    const sweepResult = await FulfillmentQueueService.runSweepByAdmin(env.DB, {
      env,
      adminUserId,
      limit: body.limit,
      reconcile: body.reconcile !== false,
    });
    return apiSuccess(sweepResult, "Thực thi quét và xử lý hàng đợi bàn giao thành công.", 200, {}, request);
  }

  if (pathname === "/api/v1/admin/fulfillment/reconcile") {
    if (method !== "POST") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "POST" }, request);
    }
    const body = await parseJsonBody(request);
    const reconcileResult = await FulfillmentQueueService.reconcilePaidOrdersWithoutJobs(env.DB, {
      limit: body.limit,
    });
    return apiSuccess(reconcileResult, "Đối soát đơn đã thanh toán thiếu tác vụ bàn giao thành công.", 200, {}, request);
  }

  const fulfillmentRetryMatch = pathname.match(/^\/api\/v1\/admin\/fulfillment\/jobs\/([^/]+)\/retry$/);
  if (fulfillmentRetryMatch) {
    if (method !== "POST") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "POST" }, request);
    }
    const jobId = decodeURIComponent(fulfillmentRetryMatch[1]);
    const body = await parseJsonBody(request);
    const retryResult = await FulfillmentQueueService.retryJobByAdmin(env.DB, jobId, {
      env,
      adminUserId,
      executeImmediately: body.executeImmediately !== false,
    });
    return apiSuccess(retryResult, "Kích hoạt chạy lại tác vụ bàn giao thành công.", 200, {}, request);
  }

  const fulfillmentDetailMatch = pathname.match(/^\/api\/v1\/admin\/fulfillment\/jobs\/([^/]+)$/);
  if (fulfillmentDetailMatch) {
    if (method !== "GET" && method !== "HEAD") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
    }
    const jobId = decodeURIComponent(fulfillmentDetailMatch[1]);
    const detail = await FulfillmentQueueService.getJobDetailForAdmin(env.DB, jobId);
    return apiSuccess(detail, "Lấy chi tiết tác vụ bàn giao thành công.", 200, {}, request);
  }

  // ===========================================================================
  // M. SERVICES & GROUPS MANAGEMENT: /api/v1/admin/services/* & /api/v1/admin/service-groups/*
  // ===========================================================================
  if (pathname === "/api/v1/admin/service-groups") {
    if (method === "GET") {
      const groups = await AdminServicesService.listGroups(env.DB);
      return apiSuccess(groups, "Lấy danh sách nhóm dịch vụ thành công.", 200, {}, request);
    }
    if (method === "POST") {
      const body = await parseJsonBody(request);
      const created = await AdminServicesService.createGroup(env.DB, body, adminUserId);
      return apiSuccess(created, "Tạo nhóm dịch vụ thành công.", 201, {}, request);
    }
    return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, POST" }, request);
  }

  const groupMatch = pathname.match(/^\/api\/v1\/admin\/service-groups\/([^/]+)$/);
  if (groupMatch) {
    const groupId = groupMatch[1];
    if (method === "GET") {
      const group = await AdminServicesService.getGroupById(env.DB, groupId);
      if (!group) throw new NotFoundError("Nhóm dịch vụ không tồn tại.");
      return apiSuccess(group, "Lấy thông tin nhóm dịch vụ thành công.", 200, {}, request);
    }
    if (method === "PUT" || method === "PATCH") {
      const body = await parseJsonBody(request);
      const updated = await AdminServicesService.updateGroup(env.DB, groupId, body, adminUserId);
      return apiSuccess(updated, "Cập nhật nhóm dịch vụ thành công.", 200, {}, request);
    }
    if (method === "DELETE") {
      const deleted = await AdminServicesService.deleteGroup(env.DB, groupId, adminUserId);
      return apiSuccess(deleted, "Xóa nhóm dịch vụ thành công.", 200, {}, request);
    }
    return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, PUT, PATCH, DELETE" }, request);
  }

  if (pathname === "/api/v1/admin/services") {
    if (method === "GET") {
      const result = await AdminServicesService.listServices(env.DB, Object.fromEntries(url.searchParams));
      return apiSuccess(result, "Lấy danh sách dịch vụ thành công.", 200, {}, request);
    }
    if (method === "POST") {
      const body = await parseJsonBody(request);
      const created = await AdminServicesService.createService(env.DB, body, adminUserId);
      return apiSuccess(created, "Tạo dịch vụ mới thành công.", 201, {}, request);
    }
    return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, POST" }, request);
  }

  // Nested routes under /api/v1/admin/services/:id/...
  const srvPkgMatch = pathname.match(/^\/api\/v1\/admin\/services\/([^/]+)\/packages(?:\/([^/]+))?$/);
  if (srvPkgMatch) {
    const serviceId = srvPkgMatch[1];
    const pkgId = srvPkgMatch[2];
    if (method === "POST" && !pkgId) {
      const body = await parseJsonBody(request);
      const created = await AdminServicesService.addPackage(env.DB, { ...body, service_id: serviceId }, adminUserId);
      return apiSuccess(created, "Thêm gói dịch vụ thành công.", 201, {}, request);
    }
    if ((method === "PUT" || method === "PATCH") && pkgId) {
      const body = await parseJsonBody(request);
      const updated = await AdminServicesService.updatePackage(env.DB, pkgId, body, adminUserId);
      return apiSuccess(updated, "Cập nhật gói dịch vụ thành công.", 200, {}, request);
    }
    if (method === "DELETE" && pkgId) {
      const res = await AdminServicesService.deletePackage(env.DB, pkgId, adminUserId);
      return apiSuccess(res, "Xóa gói dịch vụ thành công.", 200, {}, request);
    }
    return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "POST, PUT, PATCH, DELETE" }, request);
  }

  const srvAddonMatch = pathname.match(/^\/api\/v1\/admin\/services\/([^/]+)\/addons(?:\/([^/]+))?$/);
  if (srvAddonMatch) {
    const serviceId = srvAddonMatch[1];
    const addonId = srvAddonMatch[2];
    if (method === "POST" && !addonId) {
      const body = await parseJsonBody(request);
      const created = await AdminServicesService.addAddon(env.DB, { ...body, service_id: serviceId }, adminUserId);
      return apiSuccess(created, "Thêm tùy chọn cộng thêm thành công.", 201, {}, request);
    }
    if ((method === "PUT" || method === "PATCH") && addonId) {
      const body = await parseJsonBody(request);
      const updated = await AdminServicesService.updateAddon(env.DB, addonId, body, adminUserId);
      return apiSuccess(updated, "Cập nhật tùy chọn cộng thêm thành công.", 200, {}, request);
    }
    if (method === "DELETE" && addonId) {
      const res = await AdminServicesService.deleteAddon(env.DB, addonId, adminUserId);
      return apiSuccess(res, "Xóa tùy chọn cộng thêm thành công.", 200, {}, request);
    }
    return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "POST, PUT, PATCH, DELETE" }, request);
  }

  const srvFieldMatch = pathname.match(/^\/api\/v1\/admin\/services\/([^/]+)\/fields(?:\/([^/]+))?$/);
  if (srvFieldMatch) {
    const serviceId = srvFieldMatch[1];
    const fieldId = srvFieldMatch[2];
    if (method === "POST" && !fieldId) {
      const body = await parseJsonBody(request);
      const created = await AdminServicesService.addFormField(env.DB, { ...body, service_id: serviceId }, adminUserId);
      return apiSuccess(created, "Thêm trường form thành công.", 201, {}, request);
    }
    if ((method === "PUT" || method === "PATCH") && fieldId) {
      const body = await parseJsonBody(request);
      const updated = await AdminServicesService.updateFormField(env.DB, fieldId, body, adminUserId);
      return apiSuccess(updated, "Cập nhật trường form thành công.", 200, {}, request);
    }
    if (method === "DELETE" && fieldId) {
      const res = await AdminServicesService.deleteFormField(env.DB, fieldId, adminUserId);
      return apiSuccess(res, "Xóa trường form thành công.", 200, {}, request);
    }
    return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "POST, PUT, PATCH, DELETE" }, request);
  }

  const srvDetailMatch = pathname.match(/^\/api\/v1\/admin\/services\/([^/]+)$/);
  if (srvDetailMatch) {
    const srvId = srvDetailMatch[1];
    if (method === "GET") {
      const srv = await AdminServicesService.getServiceById(env.DB, srvId);
      return apiSuccess(srv, "Lấy chi tiết dịch vụ thành công.", 200, {}, request);
    }
    if (method === "PUT" || method === "PATCH") {
      const body = await parseJsonBody(request);
      const updated = await AdminServicesService.updateService(env.DB, srvId, body, adminUserId);
      return apiSuccess(updated, "Cập nhật dịch vụ thành công.", 200, {}, request);
    }
    if (method === "DELETE") {
      const res = await AdminServicesService.archiveService(env.DB, srvId, adminUserId);
      return apiSuccess(res, "Lưu trữ dịch vụ thành công.", 200, {}, request);
    }
    return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, PUT, PATCH, DELETE" }, request);
  }

  // ===========================================================================
  // N. SERVICE ORDERS & FULFILLMENT: /api/v1/admin/service-orders/* & /api/v1/admin/service-stats
  // ===========================================================================
  if (pathname === "/api/v1/admin/service-stats") {
    if (method !== "GET" && method !== "HEAD") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
    }
    const stats = await AdminServiceOrdersService.getServiceStats(env.DB);
    return apiSuccess(stats, "Lấy thống kê đơn dịch vụ thành công.", 200, {}, request);
  }

  if (pathname === "/api/v1/admin/service-orders/personnel") {
    if (method !== "GET" && method !== "HEAD") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
    }
    const personnel = await AdminServiceOrdersService.listPersonnel(env.DB);
    return apiSuccess(personnel, "Lấy danh sách nhân sự thành công.", 200, {}, request);
  }

  if (pathname === "/api/v1/admin/service-orders") {
    if (method !== "GET" && method !== "HEAD") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
    }
    const result = await AdminServiceOrdersService.listServiceOrders(env.DB, Object.fromEntries(url.searchParams), env);
    return apiSuccess(result, "Lấy danh sách đơn dịch vụ thành công.", 200, {}, request);
  }

  const sJobStatusMatch = pathname.match(/^\/api\/v1\/admin\/service-orders\/([^/]+)\/status$/);
  if (sJobStatusMatch) {
    if (method !== "POST") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "POST" }, request);
    }
    const jobId = sJobStatusMatch[1];
    const body = await parseJsonBody(request);
    const updated = await AdminServiceOrdersService.updateFulfillmentStatus(env.DB, {
      jobId,
      newStatus: body.newStatus || body.status,
      note: body.note || "",
      isPublic: body.isPublic !== undefined ? body.isPublic : 1,
      adminUser: user,
      request,
      env,
    });
    return apiSuccess(updated, "Cập nhật trạng thái tiến độ dịch vụ thành công.", 200, {}, request);
  }

  const sJobAssignMatch = pathname.match(/^\/api\/v1\/admin\/service-orders\/([^/]+)\/assign$/);
  if (sJobAssignMatch) {
    if (method !== "POST" && method !== "PUT") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "POST, PUT" }, request);
    }
    const jobId = sJobAssignMatch[1];
    const body = await parseJsonBody(request);
    const updated = await AdminServiceOrdersService.assignPersonnel(env.DB, {
      jobId,
      userId: body.userId || body.assigned_to_user_id || body.assignedToUserId,
      userName: body.userName || body.assigned_to_name || body.assignedToName,
      adminUser: user,
      request,
      env,
    });
    return apiSuccess(updated, "Phân công nhân sự thành công.", 200, {}, request);
  }

  const sJobNotesMatch = pathname.match(/^\/api\/v1\/admin\/service-orders\/([^/]+)\/notes$/);
  if (sJobNotesMatch) {
    if (method !== "POST") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "POST" }, request);
    }
    const jobId = sJobNotesMatch[1];
    const body = await parseJsonBody(request);
    const updated = await AdminServiceOrdersService.updateJobNotes(env.DB, {
      jobId,
      internalNotes: body.internalNotes !== undefined ? body.internalNotes : body.internal_notes,
      publicNotes: body.publicNotes !== undefined ? body.publicNotes : body.public_notes,
      completionProofUrl: body.completionProofUrl !== undefined ? body.completionProofUrl : body.completion_proof_url,
      estimatedCompletionTime:
        body.estimatedCompletionTime !== undefined ? body.estimatedCompletionTime : body.estimated_completion_time,
      adminUser: user,
      request,
      env,
    });
    return apiSuccess(updated, "Cập nhật ghi chú tiến độ thành công.", 200, {}, request);
  }

  const sJobDetailMatch = pathname.match(/^\/api\/v1\/admin\/service-orders\/([^/]+)$/);
  if (sJobDetailMatch) {
    const jobId = sJobDetailMatch[1];
    if (method === "GET") {
      const job = await AdminServiceOrdersService.getServiceJobDetail(env.DB, jobId, env);
      return apiSuccess(job, "Lấy chi tiết đơn dịch vụ thành công.", 200, {}, request);
    }
    if (method === "PUT" || method === "PATCH") {
      const body = await parseJsonBody(request);
      let job = await AdminServiceOrdersService.getServiceJobDetail(env.DB, jobId, env);
      if (body.fulfillment_status || body.newStatus || body.status) {
        job = await AdminServiceOrdersService.updateFulfillmentStatus(env.DB, {
          jobId,
          newStatus: body.fulfillment_status || body.newStatus || body.status,
          note: body.note || "",
          isPublic: body.isPublic !== undefined ? body.isPublic : 1,
          adminUser: user,
          request,
          env,
        });
      }
      if (body.assigned_to_user_id) {
        job = await AdminServiceOrdersService.assignPersonnel(env.DB, {
          jobId,
          userId: body.assigned_to_user_id,
          userName: body.assigned_to_name,
          adminUser: user,
          request,
          env,
        });
      }
      if (
        body.internal_notes !== undefined ||
        body.public_notes !== undefined ||
        body.completion_proof_url !== undefined ||
        body.estimated_completion_time !== undefined
      ) {
        job = await AdminServiceOrdersService.updateJobNotes(env.DB, {
          jobId,
          internalNotes: body.internal_notes,
          publicNotes: body.public_notes,
          completionProofUrl: body.completion_proof_url,
          estimatedCompletionTime: body.estimated_completion_time,
          adminUser: user,
          request,
          env,
        });
      }
      return apiSuccess(job, "Cập nhật thông tin đơn dịch vụ thành công.", 200, {}, request);
    }
    return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, PUT, PATCH" }, request);
  }

  // ===========================================================================
  // O. WALLET MANAGEMENT & RECONCILIATION: /api/v1/admin/wallets*
  // ===========================================================================
  if (pathname === "/api/v1/admin/wallets") {
    if (method === "GET") {
      const search = url.searchParams.get("search") || undefined;
      const page = Math.max(1, parseInt(url.searchParams.get("page") || "1", 10));
      const limit = Math.min(100, Math.max(1, parseInt(url.searchParams.get("limit") || "20", 10)));
      const result = await AdminWalletService.listWallets(env.DB, { search, page, limit });
      return apiSuccess(result, "Lấy danh sách ví thành công.", 200, {}, request);
    }
    if (method === "POST") {
      const body = await parseJsonBody(request);
      const result = await AdminWalletService.createWallet(env.DB, {
        userId: body.userId || body.user_id,
        reason: body.reason,
        adminUserId,
        adminUser: user,
      });
      return apiSuccess(result.wallet || result, "Tạo ví thành công.", result.alreadyExists ? 200 : 201, {}, request);
    }
    return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, POST" }, request);
  }

  // Alias tương thích frontend users.js & payments.js: POST /api/v1/admin/wallets/:userId/create
  const walletCreateMatch = pathname.match(/^\/api\/v1\/admin\/wallets\/([a-zA-Z0-9_-]+)\/create$/);
  if (walletCreateMatch) {
    if (method !== "POST") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "POST" }, request);
    }
    let body = {};
    try {
      body = (await parseJsonBody(request)) || {};
    } catch {
      body = {};
    }
    const result = await AdminWalletService.createWallet(env.DB, {
      userId: walletCreateMatch[1],
      reason: body.reason,
      adminUserId,
      adminUser: user,
    });
    return apiSuccess(result.wallet || result, "Tạo ví thành công.", result.alreadyExists ? 200 : 201, {}, request);
  }

  if (pathname === "/api/v1/admin/wallets/reconcile") {
    if (method !== "GET" && method !== "HEAD") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
    }
    const report = await AdminWalletService.reconcileWallets(env.DB);
    return apiSuccess(report, "Đối soát sổ cái ví hoàn tất.", 200, {}, request);
  }

  const walletDetailMatch = pathname.match(/^\/api\/v1\/admin\/wallets\/([a-zA-Z0-9_-]+)$/);
  if (walletDetailMatch) {
    const walletId = walletDetailMatch[1];
    if (method === "GET") {
      const result = await AdminWalletService.getWalletDetails(env.DB, walletId);
      return apiSuccess(result, "Lấy chi tiết ví thành công.", 200, {}, request);
    }
    return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET" }, request);
  }

  const walletAdjustMatch = pathname.match(/^\/api\/v1\/admin\/wallets\/([a-zA-Z0-9_-]+)\/adjust$/);
  if (walletAdjustMatch) {
    const walletId = walletAdjustMatch[1];
    if (method === "POST") {
      if (user.role !== "super_admin") {
        await writeSecurityEvent(env, ctx, request, {
          eventType: "wallet_manipulation_attempt",
          severity: "high",
          details: {
            actorId: user.id,
            actorRole: user.role,
            targetWalletId: walletId,
            reason: "super_admin_required",
          },
        });
        throw new ForbiddenError("Chỉ Super Admin mới được phép điều chỉnh số dư ví thủ công.");
      }
      const body = await parseJsonBody(request);
      const idempotencyKey =
        request.headers.get("Idempotency-Key") || body.idempotencyKey || body.idempotency_key || null;
      const result = await AdminWalletService.adjustBalance(env.DB, {
        walletId,
        action: body.action,
        amount: body.amount,
        reason: body.reason,
        externalRef: body.externalRef || body.external_ref || body.reference,
        idempotencyKey,
        adminUserId,
        adminUser: user,
      });
      return apiSuccess(result, result.message, 200, {}, request);
    }
    return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "POST" }, request);
  }

  // ===========================================================================
  // P. ANNOUNCEMENTS & PROMOTIONAL CAMPAIGNS: /api/v1/admin/announcements/*
  // ===========================================================================
  if (pathname === "/api/v1/admin/announcements") {
    if (method === "GET") {
      const result = await AnnouncementsService.listAnnouncements(env.DB, Object.fromEntries(url.searchParams));
      return apiSuccess(result, "Lấy danh sách chiến dịch thông báo thành công.", 200, {}, request);
    }
    if (method === "POST") {
      const body = await parseJsonBody(request);
      const created = await AnnouncementsService.createAnnouncement(env.DB, body, adminUserId);
      return apiSuccess(created, "Tạo chiến dịch thông báo mới thành công.", 201, {}, request);
    }
    return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, POST" }, request);
  }

  const annToggleMatch = pathname.match(/^\/api\/v1\/admin\/announcements\/([a-zA-Z0-9_-]+)\/toggle-status$/);
  if (annToggleMatch) {
    if (method !== "POST") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "POST" }, request);
    }
    const id = annToggleMatch[1];
    const updated = await AnnouncementsService.toggleStatus(env.DB, id, adminUserId);
    return apiSuccess(updated, "Thay đổi trạng thái chiến dịch thành công.", 200, {}, request);
  }

  const annDuplicateMatch = pathname.match(/^\/api\/v1\/admin\/announcements\/([a-zA-Z0-9_-]+)\/duplicate$/);
  if (annDuplicateMatch) {
    if (method !== "POST") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "POST" }, request);
    }
    const id = annDuplicateMatch[1];
    const cloned = await AnnouncementsService.duplicateAnnouncement(env.DB, id, adminUserId);
    return apiSuccess(cloned, "Nhân bản chiến dịch thành công.", 201, {}, request);
  }

  const annDetailMatch = pathname.match(/^\/api\/v1\/admin\/announcements\/([a-zA-Z0-9_-]+)$/);
  if (annDetailMatch) {
    const id = annDetailMatch[1];
    if (method === "GET") {
      const item = await AnnouncementsService.getAnnouncement(env.DB, id);
      return apiSuccess(item, "Lấy thông tin chiến dịch thành công.", 200, {}, request);
    }
    if (method === "PUT" || method === "PATCH") {
      const body = await parseJsonBody(request);
      const updated = await AnnouncementsService.updateAnnouncement(env.DB, id, body, adminUserId);
      return apiSuccess(updated, "Cập nhật chiến dịch thông báo thành công.", 200, {}, request);
    }
    if (method === "DELETE") {
      const success = await AnnouncementsService.deleteAnnouncement(env.DB, id, adminUserId);
      return apiSuccess({ success }, "Xóa chiến dịch thông báo thành công.", 200, {}, request);
    }
    return apiError("METHOD_NOT_ALLOWED", "Phương thức không hỗ trợ.", 405, null, { Allow: "GET, PUT, PATCH, DELETE" }, request);
  }

  return apiError("NOT_FOUND", "Endpoint quản trị không tồn tại.", 404, null, {}, request);
}
