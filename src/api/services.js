/**
 * API Router cho Tuyến Dịch Vụ Cày Thuê /api/v1/services/*
 */

import { ServicesService } from "../services/services.service.js";
import { ServiceOrdersRepository } from "../db/service-orders.repository.js";
import { OrdersRepository } from "../db/orders.repository.js";
import { authenticate } from "../middleware/auth.js";
import { checkRateLimit, getClientIp } from "../lib/rate-limit.js";
import { parseJsonBody } from "../lib/http.js";
import { apiSuccess, apiError } from "../lib/response.js";
import { sha256, timingSafeEqual } from "../lib/crypto.js";
import { UnauthorizedError, ForbiddenError } from "../lib/errors.js";

/**
 * Điều phối các request dịch vụ cày thuê:
 * - GET  /api/v1/services (Danh sách dịch vụ đang mở)
 * - GET  /api/v1/services/groups (Danh sách nhóm game/nền tảng)
 * - GET  /api/v1/services/jobs/:id (Tra cứu tiến độ đơn dịch vụ - Có Rate Limit & Sanitization chống IDOR)
 * - GET  /api/v1/services/:slug (Chi tiết dịch vụ, gói giá, add-ons, form schema)
 * - POST /api/v1/services/:slug/book (Đặt đơn dịch vụ)
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @param {URL} url
 * @returns {Promise<Response>}
 */
export async function handleServicesApi(request, env, url) {
  const method = request.method;
  const pathname = url.pathname.replace(/\/$/, "");
  const clientIp = getClientIp(request, env);

  // 1. GET /api/v1/services/groups
  if (pathname === "/api/v1/services/groups") {
    if (method !== "GET" && method !== "HEAD") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không được hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
    }
    const groups = await ServicesService.listGroups(env.DB);
    return apiSuccess(groups, "Lấy danh sách nhóm dịch vụ thành công.", 200, {}, request);
  }

  // 2. GET /api/v1/services/jobs/:id (Tra cứu chi tiết tiến độ dịch vụ)
  const jobPrefix = "/api/v1/services/jobs/";
  if (url.pathname.startsWith(jobPrefix)) {
    if (method !== "GET" && method !== "HEAD") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không được hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
    }

    await checkRateLimit(env.DB, {
      key: clientIp,
      action: "lookup_service_job",
      maxRequests: 30,
      windowSeconds: 60,
    });

    const jobId = url.pathname.slice(jobPrefix.length).replace(/\/$/, "");
    if (!jobId) {
      return apiError("BAD_REQUEST", "Mã đơn dịch vụ không được để trống.", 400, null, {}, request);
    }

    const job = await ServiceOrdersRepository.findById(env.DB, jobId, env);
    if (!job) {
      return apiError("NOT_FOUND", "Không tìm thấy đơn dịch vụ tương ứng.", 404, null, {}, request);
    }

    // Bảo mật: Kiểm tra quyền xem qua Order Access Token hoặc Người dùng đăng nhập
    const { user } = await authenticate(request, env);
    const accessToken = url.searchParams.get("token") || request.headers.get("X-Order-Token") || null;
    const parentOrder = await OrdersRepository.findById(env.DB, job.order_id);

    const isAdmin = Boolean(user && (user.role === "admin" || user.role === "super_admin"));
    let isAuthorized = isAdmin;

    if (!isAuthorized && user && parentOrder && parentOrder.user_id && user.id === parentOrder.user_id) {
      isAuthorized = true;
    }
    if (!isAuthorized && accessToken && parentOrder && parentOrder.access_token_hash) {
      const candidateHash = await sha256(accessToken);
      if (timingSafeEqual(candidateHash, parentOrder.access_token_hash)) {
        isAuthorized = true;
      }
    }

    if (!isAuthorized) {
      throw new ForbiddenError(
        "Bạn không có quyền truy cập thông tin đơn dịch vụ này. Vui lòng đăng nhập đúng tài khoản hoặc cung cấp mã truy cập đơn hàng hợp lệ.",
        "ORDER_ACCESS_DENIED"
      );
    }

    const sanitizedJob = ServiceOrdersRepository.sanitizeJobForViewer(job, {
      isAuthorized,
      isAdmin,
    });

    return apiSuccess(sanitizedJob, "Lấy thông tin tiến độ dịch vụ thành công.", 200, {}, request);
  }

  // 3. GET /api/v1/services (Danh sách dịch vụ đang mở - Có Rate Limiting bảo vệ)
  if (pathname === "/api/v1/services") {
    if (method !== "GET" && method !== "HEAD") {
      return apiError("METHOD_NOT_ALLOWED", "Phương thức không được hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
    }

    await checkRateLimit(env.DB, {
      key: clientIp,
      action: "list_services",
      maxRequests: 60,
      windowSeconds: 60,
    });

    const searchRaw = url.searchParams.get("search") || undefined;
    if (typeof searchRaw === "string" && searchRaw.trim().length > 0) {
      await checkRateLimit(env.DB, {
        key: clientIp,
        action: "search_services",
        maxRequests: 25,
        windowSeconds: 60,
      });
    }

    const pageRaw = parseInt(url.searchParams.get("page") || "1", 10);
    const limitRaw = parseInt(url.searchParams.get("limit") || "20", 10);

    const options = {
      group_id: url.searchParams.get("group_id") || url.searchParams.get("groupId") || undefined,
      group_slug: url.searchParams.get("group_slug") || url.searchParams.get("groupSlug") || undefined,
      search: searchRaw ? searchRaw.slice(0, 100) : undefined,
      page: isNaN(pageRaw) || pageRaw < 1 ? 1 : Math.min(pageRaw, 500),
      limit: isNaN(limitRaw) || limitRaw < 1 ? 20 : Math.min(limitRaw, 50),
    };

    const result = await ServicesService.listServices(env.DB, options);
    return apiSuccess(result, "Lấy danh sách dịch vụ thành công.", 200, {}, request);
  }

  // 4. Tuyến theo slug: /api/v1/services/:slug và /api/v1/services/:slug/book
  const basePrefix = "/api/v1/services/";
  if (url.pathname.startsWith(basePrefix)) {
    const remaining = url.pathname.slice(basePrefix.length).replace(/\/$/, "");
    const parts = remaining.split("/");
    const slug = parts[0];

    if (!slug) {
      return apiError("BAD_REQUEST", "Slug dịch vụ không được để trống.", 400, null, {}, request);
    }

    // 4.1 POST /api/v1/services/:slug/book (Đặt đơn)
    if (parts.length === 2 && parts[1] === "book") {
      if (method !== "POST") {
        return apiError("METHOD_NOT_ALLOWED", "Phương thức không được hỗ trợ.", 405, null, { Allow: "POST" }, request);
      }

      await checkRateLimit(env.DB, {
        key: clientIp,
        action: "book_service",
        maxRequests: 15,
        windowSeconds: 60,
        failClosed: true,
      });

      const { user } = await authenticate(request, env, { strictAccountStatus: true });
      if (!user) {
        throw new UnauthorizedError("Vui lòng đăng nhập để đặt dịch vụ.");
      }

      const body = await parseJsonBody(request, { maxBytes: 65536 });
      const rawAddonIds = body.addonIds !== undefined ? body.addonIds : body.addon_ids;
      const idempotencyKey =
        request.headers.get("Idempotency-Key") ||
        body.idempotencyKey ||
        body.idempotency_key ||
        null;

      const bookingResult = await ServicesService.bookService(env.DB, {
        serviceSlug: slug,
        packageId: body.packageId || body.package_id || null,
        addonIds: rawAddonIds === undefined ? [] : rawAddonIds,
        formData: body.formData || body.form_data || {},
        customerName: body.customerName || body.customer_name,
        customerEmail: body.customerEmail || body.customer_email,
        customerPhone: body.customerPhone || body.customer_phone || null,
        paymentMethod: body.paymentMethod || body.payment_method || "sepay",
        customerNotes: body.customerNotes || body.customer_notes || null,
        idempotencyKey,
        user,
        env,
      });

      return apiSuccess(
        bookingResult,
        bookingResult.isIdempotentReplay
          ? "Đơn đặt dịch vụ đã được ghi nhận trước đó."
          : "Đặt dịch vụ thành công. Đơn hàng đang chờ thanh toán.",
        bookingResult.isIdempotentReplay ? 200 : 201,
        {},
        request
      );
    }

    // 4.2 GET /api/v1/services/:slug (Chi tiết dịch vụ)
    if (parts.length === 1) {
      if (method !== "GET" && method !== "HEAD") {
        return apiError("METHOD_NOT_ALLOWED", "Phương thức không được hỗ trợ.", 405, null, { Allow: "GET, HEAD" }, request);
      }

      const service = await ServicesService.getServiceBySlug(env.DB, slug);
      return apiSuccess(service, "Lấy thông tin dịch vụ thành công.", 200, {}, request);
    }
  }

  return apiError("NOT_FOUND", "Endpoint dịch vụ không tồn tại.", 404, null, {}, request);
}
