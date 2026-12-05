import { AdminMediaService } from "./media.service.js";
/**
 * Service xử lý nghiệp vụ Quản lý Banner Quảng Cáo cho Admin (Admin Banners Service).
 *
 * Tiêu chuẩn an toàn:
 * - Kiểm tra tính hợp lệ của thời gian bắt đầu và kết thúc (start_at <= end_at).
 * - Kiểm tra an toàn URL liên kết (chặn javascript:, data:, //evil.com).
 * - Lưu trữ URL hình ảnh desktop và mobile tối ưu từ Static Assets.
 * - Ghi nhận nhật ký kiểm toán cho mọi thao tác.
 */

import { generateId } from "../../lib/crypto.js";
import { logAdminAction } from "../../lib/audit.js";
import { ValidationError, NotFoundError, mapDatabaseFailure } from "../../lib/errors.js";
import { sanitizeString } from "../../lib/validation.js";

function validateSafeBannerLink(rawUrl) {
  if (!rawUrl) return null;
  const trimmed = sanitizeString(rawUrl);
  if (!trimmed) return null;
  if (trimmed.startsWith("//") || trimmed.includes("\\") || /[\u0000-\u001F\u007F]/.test(trimmed)) {
    throw new ValidationError("Đường dẫn liên kết của banner không an toàn.", { field: "link_url" });
  }
  if (trimmed.startsWith("/")) {
    return trimmed;
  }
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  throw new ValidationError("Đường dẫn liên kết của banner phải bắt đầu bằng '/', 'http://' hoặc 'https://'.", { field: "link_url" });
}

function parseIsoOrThrow(rawDate, fieldName) {
  if (!rawDate) return null;
  const parsed = new Date(rawDate);
  if (Number.isNaN(parsed.getTime())) {
    throw new ValidationError(`Định dạng thời gian không hợp lệ tại trường ${fieldName}.`, { field: fieldName });
  }
  return parsed.toISOString();
}

export class AdminBannersService {
  /**
   * Lấy danh sách toàn bộ banner (cả active và inactive).
   */
  static async listBanners(db) {
    try {
      const sql = `
        SELECT id, title, image_url, mobile_image_url, link_url, sort_order, status, start_at, end_at, created_at, updated_at
        FROM banners
        ORDER BY sort_order ASC, created_at DESC, id DESC;
      `;
      const result = await db.prepare(sql).all();
      return result?.results || [];
    } catch (err) {
      throw mapDatabaseFailure(err, "Không thể tải danh sách banner.");
    }
  }

  /**
   * Lấy thông tin chi tiết một banner theo ID.
   */
  static async getBannerById(db, bannerId) {
    const cleanId = sanitizeString(bannerId);
    if (!cleanId) return null;
    try {
      return await db
        .prepare(
          "SELECT id, title, image_url, mobile_image_url, link_url, sort_order, status, start_at, end_at, created_at, updated_at FROM banners WHERE id = ?;"
        )
        .bind(cleanId)
        .first();
    } catch (err) {
      throw mapDatabaseFailure(err, "Không thể tải thông tin chi tiết banner.");
    }
  }

  /**
   * Tạo banner mới.
   */
  static async createBanner(db, input, adminUserId) {
    const adminId = adminUserId || input.adminUserId || null;
    const title = sanitizeString(input.title);
    if (!title || title.length < 2) {
      throw new ValidationError("Tiêu đề banner phải có tối thiểu 2 ký tự.", { field: "title" });
    }

    const imageUrl = sanitizeString(input.image_url || input.imageUrl);
    if (!imageUrl) {
      throw new ValidationError("Hình ảnh desktop của banner là bắt buộc.", { field: "image_url" });
    }
    AdminMediaService.validateAssetPath(imageUrl, "image_url");

    const mobileImageUrl = (input.mobile_image_url || input.mobileImageUrl)
      ? sanitizeString(input.mobile_image_url || input.mobileImageUrl)
      : null;
    if (mobileImageUrl) {
      AdminMediaService.validateAssetPath(mobileImageUrl, "mobile_image_url");
    }

    const linkUrl = validateSafeBannerLink(input.link_url ?? input.linkUrl);
    const sortOrder = parseInt(String(input.sort_order ?? input.sortOrder ?? "0"), 10);
    const status = input.status === "inactive" ? "inactive" : "active";

    const rawStart = input.start_at ?? input.startAt;
    const rawEnd = input.end_at ?? input.endAt;
    const startAt = parseIsoOrThrow(rawStart, "start_at");
    const endAt = parseIsoOrThrow(rawEnd, "end_at");

    if (startAt && endAt && new Date(startAt) > new Date(endAt)) {
      throw new ValidationError("Thời điểm bắt đầu không được lớn hơn thời điểm kết thúc.", { field: "end_at" });
    }

    const id = generateId("ban_");
    const now = new Date().toISOString();

    const sql = `
      INSERT INTO banners (id, title, image_url, mobile_image_url, link_url, sort_order, status, start_at, end_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      RETURNING *;
    `;

    const newBanner = await db.prepare(sql).bind(
      id,
      title,
      imageUrl,
      mobileImageUrl,
      linkUrl,
      Number.isNaN(sortOrder) ? 0 : sortOrder,
      status,
      startAt,
      endAt,
      now,
      now
    ).first();

    await logAdminAction(db, {
      adminUserId: adminId,
      action: "banner.create",
      resourceType: "banner",
      resourceId: newBanner.id,
      details: { title, image_url: imageUrl, status, start_at: startAt, end_at: endAt },
    });

    return newBanner;
  }

  /**
   * Cập nhật thông tin banner (hỗ trợ cả chữ ký `(db, bannerId, input, adminUserId)` và `(db, { id, ...input, adminUserId })`).
   */
  static async updateBanner(db, bannerIdOrPayload, maybeInput, maybeAdminUserId) {
    let bannerId;
    let input;
    let adminUserId;

    if (bannerIdOrPayload && typeof bannerIdOrPayload === "object") {
      bannerId = bannerIdOrPayload.id || bannerIdOrPayload.bannerId;
      input = bannerIdOrPayload;
      adminUserId = bannerIdOrPayload.adminUserId || maybeAdminUserId || null;
    } else {
      bannerId = bannerIdOrPayload;
      input = maybeInput || {};
      adminUserId = maybeAdminUserId || input.adminUserId || null;
    }

    const cleanId = sanitizeString(bannerId);
    const banner = cleanId ? await db.prepare("SELECT * FROM banners WHERE id = ?;").bind(cleanId).first() : null;
    if (!banner) {
      throw new NotFoundError("Không tìm thấy banner cần cập nhật.");
    }

    const updates = [];
    const params = [];

    if (input.title !== undefined) {
      const title = sanitizeString(input.title);
      if (!title || title.length < 2) throw new ValidationError("Tiêu đề banner phải có tối thiểu 2 ký tự.", { field: "title" });
      updates.push("title = ?");
      params.push(title);
    }

    const rawImg = input.image_url !== undefined ? input.image_url : input.imageUrl;
    if (rawImg !== undefined) {
      const img = sanitizeString(rawImg);
      if (!img) throw new ValidationError("Ảnh banner không được để trống.", { field: "image_url" });
      AdminMediaService.validateAssetPath(img, "image_url");
      updates.push("image_url = ?");
      params.push(img);
    }

    const rawMobImg = input.mobile_image_url !== undefined ? input.mobile_image_url : input.mobileImageUrl;
    if (rawMobImg !== undefined) {
      const mobImg = rawMobImg ? sanitizeString(rawMobImg) : null;
      if (mobImg) {
        AdminMediaService.validateAssetPath(mobImg, "mobile_image_url");
      }
      updates.push("mobile_image_url = ?");
      params.push(mobImg);
    }

    const rawLink = input.link_url !== undefined ? input.link_url : input.linkUrl;
    if (rawLink !== undefined) {
      updates.push("link_url = ?");
      params.push(validateSafeBannerLink(rawLink));
    }

    const rawSort = input.sort_order !== undefined ? input.sort_order : input.sortOrder;
    if (rawSort !== undefined) {
      const order = parseInt(String(rawSort), 10);
      updates.push("sort_order = ?");
      params.push(Number.isNaN(order) ? 0 : order);
    }

    if (input.status !== undefined) {
      updates.push("status = ?");
      params.push(input.status === "inactive" ? "inactive" : "active");
    }

    let startAt = banner.start_at;
    let endAt = banner.end_at;

    const rawStart = input.start_at !== undefined ? input.start_at : input.startAt;
    if (rawStart !== undefined) {
      startAt = parseIsoOrThrow(rawStart, "start_at");
      updates.push("start_at = ?");
      params.push(startAt);
    }

    const rawEnd = input.end_at !== undefined ? input.end_at : input.endAt;
    if (rawEnd !== undefined) {
      endAt = parseIsoOrThrow(rawEnd, "end_at");
      updates.push("end_at = ?");
      params.push(endAt);
    }

    if (startAt && endAt && new Date(startAt) > new Date(endAt)) {
      throw new ValidationError("Thời điểm bắt đầu không được lớn hơn thời điểm kết thúc.", { field: "end_at" });
    }

    if (updates.length > 0) {
      const now = new Date().toISOString();
      updates.push("updated_at = ?");
      params.push(now);
      params.push(cleanId);

      const sql = `UPDATE banners SET ${updates.join(", ")} WHERE id = ? RETURNING *;`;
      const updated = await db.prepare(sql).bind(...params).first();

      await logAdminAction(db, {
        adminUserId,
        action: "banner.update",
        resourceType: "banner",
        resourceId: cleanId,
        details: { title: updated.title, status: updated.status, start_at: updated.start_at, end_at: updated.end_at },
      });

      return updated;
    }

    return banner;
  }

  /**
   * Xóa banner (hỗ trợ cả chữ ký `(db, bannerId, adminUserId)` và `(db, { id, adminUserId })`).
   */
  static async deleteBanner(db, bannerIdOrPayload, maybeAdminUserId) {
    let bannerId;
    let adminUserId;

    if (bannerIdOrPayload && typeof bannerIdOrPayload === "object") {
      bannerId = bannerIdOrPayload.id || bannerIdOrPayload.bannerId;
      adminUserId = bannerIdOrPayload.adminUserId || maybeAdminUserId || null;
    } else {
      bannerId = bannerIdOrPayload;
      adminUserId = maybeAdminUserId || null;
    }

    const cleanId = sanitizeString(bannerId);
    const banner = cleanId ? await db.prepare("SELECT * FROM banners WHERE id = ?;").bind(cleanId).first() : null;
    if (!banner) {
      throw new NotFoundError("Không tìm thấy banner cần xóa.");
    }

    await db.prepare("DELETE FROM banners WHERE id = ?;").bind(cleanId).run();

    await logAdminAction(db, {
      adminUserId,
      action: "banner.delete",
      resourceType: "banner",
      resourceId: cleanId,
      details: { title: banner.title },
    });

    return true;
  }
}
