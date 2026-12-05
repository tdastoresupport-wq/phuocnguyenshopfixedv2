/**
 * Service: Announcements & Campaign Popups Business Logic.
 *
 * Tiêu chuẩn an toàn & nghiệp vụ:
 * - Sanitization 100% các trường văn bản hiển thị để chống Stored XSS.
 * - Kiểm tra đường dẫn hình ảnh hợp lệ qua AdminMediaService.validateAssetPath.
 * - Kiểm tra bảo mật URL CTA: chỉ cho phép đường dẫn nội bộ ('/...') hoặc HTTPS/HTTP an toàn,
 *   chặn tuyệt đối javascript:, data:, vbscript: và protocol-relative '//...'.
 * - Ghi nhận nhật ký kiểm toán quản trị (Admin Audit Log) cho mọi thao tác tạo, sửa, xóa, bật/tắt, nhân bản.
 */

import { AnnouncementsRepository } from "../db/announcements.repository.js";
import { AdminMediaService } from "./admin/media.service.js";
import { generateId } from "../lib/crypto.js";
import { logAdminAction } from "../lib/audit.js";
import { ValidationError, NotFoundError, mapDatabaseFailure } from "../lib/errors.js";
import { sanitizeString, sanitizeDisplayText } from "../lib/validation.js";

const VALID_FREQUENCIES = new Set([
  "every_visit",
  "every_page_load",
  "once_per_session",
  "once_per_day",
  "once_per_announcement",
  "always",
]);

const VALID_AUDIENCES = new Set(["all", "guests_only", "users_only"]);
const VALID_STATUSES = new Set(["draft", "published", "scheduled", "disabled", "expired"]);
const VALID_SCOPES = new Set(["all_pages", "storefront_only"]);

function parseOptionalIsoDate(rawVal, fieldName) {
  if (rawVal === undefined || rawVal === null || rawVal === "") return null;
  const parsed = new Date(rawVal);
  if (Number.isNaN(parsed.getTime())) {
    throw new ValidationError(`Thời gian '${fieldName}' không đúng định dạng ngày giờ hợp lệ.`, { field: fieldName });
  }
  return parsed.toISOString();
}

/**
 * Kiểm tra tính an toàn của CTA URL.
 * Chỉ cho phép relative path hợp lệ (bắt đầu bằng '/', không phải '//') hoặc HTTP/HTTPS an toàn.
 */
export function validateSafeCtaUrl(rawUrl) {
  if (!rawUrl) return null;
  const clean = String(rawUrl).trim();
  if (clean.length === 0) return null;

  if (/^(javascript|data|vbscript|blob|file):/i.test(clean)) {
    throw new ValidationError("Đường dẫn nút CTA không an toàn (chặn javascript:, data:, file:).", { field: "cta_url" });
  }

  if (clean.startsWith("//")) {
    throw new ValidationError("Đường dẫn protocol-relative ('//...') không được phép.", { field: "cta_url" });
  }

  if (clean.startsWith("/")) {
    if (clean.includes("..") || clean.includes("\\")) {
      throw new ValidationError("Đường dẫn nội bộ không được chứa ký tự chuyển thư mục ('..').", { field: "cta_url" });
    }
    return clean;
  }

  try {
    const parsed = new URL(clean);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new ValidationError("URL tuyệt đối chỉ chấp nhận giao thức http:// hoặc https://.", { field: "cta_url" });
    }
    return clean;
  } catch (err) {
    if (err instanceof ValidationError) throw err;
    throw new ValidationError("Đường dẫn nút CTA không đúng định dạng URL hợp lệ.", { field: "cta_url" });
  }
}

export class AnnouncementsService {
  /**
   * Lấy thông báo hợp lệ hiển thị cho khách hàng (Public API).
   */
  static async getActiveAnnouncement(db, { user = null, pathname = "/" } = {}) {
    const audience = user ? "users_only" : "guests_only";
    const displayScope = pathname === "/" || pathname === "/index.html" ? "storefront_only" : "all_pages";

    const announcement = await AnnouncementsRepository.findActive(db, {
      audience,
      displayScope,
      now: new Date().toISOString(),
    });

    if (!announcement) return null;

    return {
      id: announcement.id,
      title: announcement.title,
      description: announcement.description || "",
      imageUrl: announcement.image_url,
      imageAlt: announcement.image_alt || announcement.title,
      badgeText: announcement.badge_text || null,
      ctaEnabled: Boolean(announcement.cta_enabled),
      ctaLabel: announcement.cta_label || null,
      ctaUrl: announcement.cta_url || null,
      ctaTarget: announcement.cta_target || "_self",
      frequency: announcement.frequency || "every_visit",
      version: announcement.version || 1,
    };
  }

  /**
   * Ghi nhận tương tác của khách hàng (Impression / Dismiss / CTA Click).
   */
  static async recordEvent(db, id, eventType) {
    if (!id || typeof id !== "string") return false;
    if (!["impression", "dismiss", "cta_click"].includes(eventType)) {
      throw new ValidationError("Loại sự kiện không hợp lệ.", { field: "type" });
    }
    return await AnnouncementsRepository.incrementStat(db, id, eventType);
  }

  /**
   * Danh sách toàn bộ thông báo cho Admin Dashboard.
   */
  static async listAnnouncements(db, query = {}) {
    try {
      const status = query.status && query.status !== "all" ? String(query.status).toLowerCase().trim() : undefined;
      const search = query.search ? String(query.search).trim() : undefined;
      const limit = Math.min(100, Math.max(1, parseInt(query.limit || "20", 10) || 20));
      const page = Math.max(1, parseInt(query.page || "1", 10) || 1);
      const offset = (page - 1) * limit;

      const { items, total } = await AnnouncementsRepository.findAll(db, {
        status,
        search,
        limit,
        offset,
      });

      const allRows = await db.prepare("SELECT status, impression_count, dismiss_count, cta_click_count FROM announcements;").all();
      const stats = {
        totalCampaigns: allRows?.results?.length || 0,
        activeCampaigns: 0,
        draftCampaigns: 0,
        totalImpressions: 0,
        totalClicks: 0,
        overallCtr: 0,
      };

      for (const r of allRows?.results || []) {
        if (r.status === "published") stats.activeCampaigns++;
        if (r.status === "draft") stats.draftCampaigns++;
        stats.totalImpressions += Number(r.impression_count || 0);
        stats.totalClicks += Number(r.cta_click_count || 0);
      }

      if (stats.totalImpressions > 0) {
        stats.overallCtr = Math.round((stats.totalClicks / stats.totalImpressions) * 1000) / 10;
      }

      const formattedItems = items.map((item) => {
        const imp = Number(item.impression_count || 0);
        const clicks = Number(item.cta_click_count || 0);
        const ctr = imp > 0 ? Math.round((clicks / imp) * 1000) / 10 : 0;
        return {
          ...item,
          ctr,
        };
      });

      return {
        items: formattedItems,
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
        stats,
      };
    } catch (err) {
      throw mapDatabaseFailure(err, "Tải danh sách chiến dịch thông báo");
    }
  }

  static async getAnnouncement(db, id) {
    const item = await AnnouncementsRepository.findById(db, id);
    if (!item) {
      throw new NotFoundError(`Không tìm thấy chiến dịch thông báo với ID: ${id}`);
    }
    const imp = Number(item.impression_count || 0);
    const clicks = Number(item.cta_click_count || 0);
    const ctr = imp > 0 ? Math.round((clicks / imp) * 1000) / 10 : 0;
    return { ...item, ctr };
  }

  static async createAnnouncement(db, input, adminUserId) {
    const internalName = sanitizeString(input.internal_name || input.internalName);
    if (!internalName || internalName.length < 2) {
      throw new ValidationError("Tên nội bộ của chiến dịch phải có tối thiểu 2 ký tự.", { field: "internal_name" });
    }

    const title = sanitizeDisplayText(input.title);
    if (!title || title.length < 2) {
      throw new ValidationError("Tiêu đề thông báo phải có tối thiểu 2 ký tự.", { field: "title" });
    }

    const description = input.description ? sanitizeDisplayText(input.description) : null;
    const badgeText = input.badge_text || input.badgeText ? sanitizeDisplayText(input.badge_text || input.badgeText) : null;

    const imageUrl = sanitizeString(input.image_url || input.imageUrl);
    if (!imageUrl) {
      throw new ValidationError("Hình ảnh banner là bắt buộc.", { field: "image_url" });
    }
    AdminMediaService.validateAssetPath(imageUrl, "image_url");

    const imageAlt = input.image_alt || input.imageAlt ? sanitizeString(input.image_alt || input.imageAlt) : title;

    const ctaEnabled = Boolean(input.cta_enabled ?? input.ctaEnabled);
    let ctaLabel = null;
    let ctaUrl = null;
    let ctaTarget = "_self";

    if (ctaEnabled) {
      ctaLabel = sanitizeString(input.cta_label || input.ctaLabel);
      if (!ctaLabel) {
        throw new ValidationError("Vui lòng nhập nhãn cho nút CTA khi đã bật CTA.", { field: "cta_label" });
      }
      ctaUrl = validateSafeCtaUrl(input.cta_url || input.ctaUrl);
      if (!ctaUrl) {
        throw new ValidationError("Vui lòng nhập URL đích hợp lệ cho nút CTA.", { field: "cta_url" });
      }
      const rawTarget = String(input.cta_target || input.ctaTarget || "_self").toLowerCase();
      ctaTarget = rawTarget === "_blank" ? "_blank" : "_self";
    }

    const frequency = String(input.frequency || "every_visit").toLowerCase();
    if (!VALID_FREQUENCIES.has(frequency)) {
      throw new ValidationError(`Tần suất hiển thị '${frequency}' không hợp lệ.`, { field: "frequency" });
    }

    const audience = String(input.audience || "all").toLowerCase();
    if (!VALID_AUDIENCES.has(audience)) {
      throw new ValidationError(`Đối tượng '${audience}' không hợp lệ.`, { field: "audience" });
    }

    const status = String(input.status || "draft").toLowerCase();
    if (!VALID_STATUSES.has(status)) {
      throw new ValidationError(`Trạng thái '${status}' không hợp lệ.`, { field: "status" });
    }

    const displayScope = String(input.display_scope || input.displayScope || "all_pages").toLowerCase();
    if (!VALID_SCOPES.has(displayScope)) {
      throw new ValidationError(`Phạm vi hiển thị '${displayScope}' không hợp lệ.`, { field: "display_scope" });
    }

    const priority = parseInt(input.priority ?? "0", 10) || 0;

    const rawStart = input.start_at ?? input.startAt;
    const rawEnd = input.end_at ?? input.endAt;
    const startAt = parseOptionalIsoDate(rawStart, "start_at");
    const endAt = parseOptionalIsoDate(rawEnd, "end_at");

    if (startAt && endAt && new Date(startAt) > new Date(endAt)) {
      throw new ValidationError("Thời điểm bắt đầu không được lớn hơn thời điểm kết thúc.", { field: "end_at" });
    }

    const id = generateId("ann_");
    const now = new Date().toISOString();

    const created = await AnnouncementsRepository.create(db, {
      id,
      internal_name: internalName,
      title,
      description,
      image_url: imageUrl,
      image_alt: imageAlt,
      badge_text: badgeText,
      cta_enabled: ctaEnabled ? 1 : 0,
      cta_label: ctaLabel,
      cta_url: ctaUrl,
      cta_target: ctaTarget,
      display_scope: displayScope,
      frequency,
      audience,
      status,
      priority,
      start_at: startAt,
      end_at: endAt,
      version: 1,
      created_by: adminUserId,
      created_at: now,
      updated_at: now,
    });

    await logAdminAction(db, {
      adminUserId,
      action: "announcement_create",
      resourceType: "announcement",
      resourceId: id,
      details: { internalName, title, status },
    });

    return created;
  }

  static async updateAnnouncement(db, id, input, adminUserId) {
    const existing = await AnnouncementsRepository.findById(db, id);
    if (!existing) {
      throw new NotFoundError(`Không tìm thấy chiến dịch thông báo với ID: ${id}`);
    }

    const updateData = {};

    if (input.internal_name !== undefined || input.internalName !== undefined) {
      const val = sanitizeString(input.internal_name ?? input.internalName);
      if (!val || val.length < 2) throw new ValidationError("Tên nội bộ tối thiểu 2 ký tự.", { field: "internal_name" });
      updateData.internal_name = val;
    }

    if (input.title !== undefined) {
      const val = sanitizeString(input.title);
      if (!val || val.length < 2) throw new ValidationError("Tiêu đề tối thiểu 2 ký tự.", { field: "title" });
      updateData.title = val;
    }

    if (input.description !== undefined) {
      updateData.description = input.description ? sanitizeString(input.description) : null;
    }

    if (input.badge_text !== undefined || input.badgeText !== undefined) {
      const val = input.badge_text ?? input.badgeText;
      updateData.badge_text = val ? sanitizeString(val) : null;
    }

    if (input.image_url !== undefined || input.imageUrl !== undefined) {
      const val = sanitizeString(input.image_url ?? input.imageUrl);
      if (!val) throw new ValidationError("Hình ảnh banner không được để trống.", { field: "image_url" });
      AdminMediaService.validateAssetPath(val, "image_url");
      updateData.image_url = val;
    }

    if (input.image_alt !== undefined || input.imageAlt !== undefined) {
      updateData.image_alt = sanitizeString(input.image_alt ?? input.imageAlt);
    }

    const ctaEnabled = input.cta_enabled !== undefined ? Boolean(input.cta_enabled) : (input.ctaEnabled !== undefined ? Boolean(input.ctaEnabled) : undefined);
    if (ctaEnabled !== undefined) {
      updateData.cta_enabled = ctaEnabled ? 1 : 0;
      if (ctaEnabled) {
        const ctaLabel = sanitizeString(input.cta_label ?? input.ctaLabel ?? existing.cta_label);
        if (!ctaLabel) throw new ValidationError("Nhãn nút CTA không được để trống.", { field: "cta_label" });
        updateData.cta_label = ctaLabel;

        const ctaUrl = validateSafeCtaUrl(input.cta_url ?? input.ctaUrl ?? existing.cta_url);
        if (!ctaUrl) throw new ValidationError("URL nút CTA không được để trống.", { field: "cta_url" });
        updateData.cta_url = ctaUrl;

        const rawTarget = String(input.cta_target ?? input.ctaTarget ?? existing.cta_target ?? "_self").toLowerCase();
        updateData.cta_target = rawTarget === "_blank" ? "_blank" : "_self";
      } else {
        updateData.cta_label = null;
        updateData.cta_url = null;
      }
    }

    if (input.frequency !== undefined) {
      const val = String(input.frequency).toLowerCase();
      if (!VALID_FREQUENCIES.has(val)) throw new ValidationError("Tần suất hiển thị không hợp lệ.", { field: "frequency" });
      updateData.frequency = val;
    }

    if (input.audience !== undefined) {
      const val = String(input.audience).toLowerCase();
      if (!VALID_AUDIENCES.has(val)) throw new ValidationError("Đối tượng không hợp lệ.", { field: "audience" });
      updateData.audience = val;
    }

    if (input.status !== undefined) {
      const val = String(input.status).toLowerCase();
      if (!VALID_STATUSES.has(val)) throw new ValidationError("Trạng thái không hợp lệ.", { field: "status" });
      updateData.status = val;
    }

    if (input.display_scope !== undefined || input.displayScope !== undefined) {
      const val = String(input.display_scope ?? input.displayScope).toLowerCase();
      if (!VALID_SCOPES.has(val)) throw new ValidationError("Phạm vi hiển thị không hợp lệ.", { field: "display_scope" });
      updateData.display_scope = val;
    }

    if (input.priority !== undefined) {
      updateData.priority = parseInt(input.priority, 10) || 0;
    }

    const rawStart = input.start_at !== undefined ? input.start_at : input.startAt;
    const rawEnd = input.end_at !== undefined ? input.end_at : input.endAt;

    if (rawStart !== undefined) {
      updateData.start_at = parseOptionalIsoDate(rawStart, "start_at");
    }
    if (rawEnd !== undefined) {
      updateData.end_at = parseOptionalIsoDate(rawEnd, "end_at");
    }

    const finalStart = updateData.start_at !== undefined ? updateData.start_at : existing.start_at;
    const finalEnd = updateData.end_at !== undefined ? updateData.end_at : existing.end_at;
    if (finalStart && finalEnd && new Date(finalStart) > new Date(finalEnd)) {
      throw new ValidationError("Thời điểm bắt đầu không được lớn hơn thời điểm kết thúc.", { field: "end_at" });
    }

    if (updateData.title || updateData.description || updateData.image_url) {
      updateData.version = (existing.version || 1) + 1;
    }

    const updated = await AnnouncementsRepository.update(db, id, updateData);

    await logAdminAction(db, {
      adminUserId,
      action: "announcement_update",
      resourceType: "announcement",
      resourceId: id,
      details: updateData,
    });

    return updated;
  }

  static async deleteAnnouncement(db, id, adminUserId) {
    const existing = await AnnouncementsRepository.findById(db, id);
    if (!existing) {
      throw new NotFoundError(`Không tìm thấy chiến dịch thông báo với ID: ${id}`);
    }

    const success = await AnnouncementsRepository.delete(db, id);
    if (success) {
      await logAdminAction(db, {
        adminUserId,
        action: "announcement_delete",
        resourceType: "announcement",
        resourceId: id,
        details: { title: existing.title, internalName: existing.internal_name },
      });
    }
    return success;
  }

  static async toggleStatus(db, id, adminUserId) {
    const existing = await AnnouncementsRepository.findById(db, id);
    if (!existing) {
      throw new NotFoundError(`Không tìm thấy chiến dịch thông báo với ID: ${id}`);
    }

    const nextStatus = existing.status === "published" ? "disabled" : "published";
    const updated = await AnnouncementsRepository.update(db, id, { status: nextStatus });

    await logAdminAction(db, {
      adminUserId,
      action: "announcement_toggle_status",
      resourceType: "announcement",
      resourceId: id,
      details: { previousStatus: existing.status, newStatus: nextStatus },
    });

    return updated;
  }

  static async duplicateAnnouncement(db, id, adminUserId) {
    const source = await AnnouncementsRepository.findById(db, id);
    if (!source) {
      throw new NotFoundError(`Không tìm thấy chiến dịch thông báo với ID: ${id}`);
    }

    const newId = generateId("ann_");
    const now = new Date().toISOString();

    const cloned = await AnnouncementsRepository.create(db, {
      id: newId,
      internal_name: `${source.internal_name} (Bản sao)`,
      title: source.title,
      description: source.description,
      image_url: source.image_url,
      image_alt: source.image_alt,
      badge_text: source.badge_text,
      cta_enabled: source.cta_enabled,
      cta_label: source.cta_label,
      cta_url: source.cta_url,
      cta_target: source.cta_target,
      display_scope: source.display_scope,
      frequency: source.frequency,
      audience: source.audience,
      status: "draft",
      priority: source.priority,
      start_at: source.start_at,
      end_at: source.end_at,
      version: 1,
      created_by: adminUserId,
      created_at: now,
      updated_at: now,
    });

    await logAdminAction(db, {
      adminUserId,
      action: "announcement_duplicate",
      resourceType: "announcement",
      resourceId: newId,
      details: { sourceId: id, clonedName: cloned.internal_name },
    });

    return cloned;
  }
}
