/**
 * Service Quản trị Dịch Vụ Cày Thuê: /api/v1/admin/services/*
 *
 * Cho phép Admin:
 * - Tạo, sửa, xuất bản, tạm dừng, lưu trữ dịch vụ.
 * - Quản lý nhóm game/nền tảng dịch vụ linh hoạt (CRUD đầy đủ).
 * - Cấu hình gói giá (Packages) và tùy chọn cộng thêm (Add-ons).
 * - Tự do tạo Form Builder động với các trường câu hỏi riêng biệt theo từng dịch vụ.
 * - Mọi hành vi thay đổi được ghi nhận Audit Log chuẩn chữ ký (adminUserId, action, resourceType, resourceId).
 */

import { ServicesRepository } from "../../db/services.repository.js";
import { assertSafeValidationRegex } from "../services.service.js";
import { logAdminAction } from "../../lib/audit.js";
import { ValidationError, NotFoundError, ConflictError, mapDatabaseFailure } from "../../lib/errors.js";

const VALID_SERVICE_STATUSES = new Set(["active", "paused", "draft", "archived"]);
const VALID_GROUP_STATUSES = new Set(["active", "inactive"]);
const VALID_PRICING_MODELS = new Set(["package", "fixed", "base"]);
const VALID_FIELD_TYPES = new Set(["text", "textarea", "number", "select", "radio", "checkbox", "password"]);

function slugify(value) {
  return String(value || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function validateOptionalAssetOrUrl(rawUrl, fieldName) {
  if (rawUrl === undefined || rawUrl === null || rawUrl === "") return null;
  const clean = String(rawUrl).trim();
  if (!clean) return null;
  if (/^(javascript|data|vbscript|file):/i.test(clean) || clean.startsWith("//") || clean.includes("\\")) {
    throw new ValidationError(`Đường dẫn ${fieldName} không an toàn.`);
  }
  if (clean.startsWith("/") || /^https?:\/\//i.test(clean)) {
    return clean;
  }
  throw new ValidationError(`Đường dẫn ${fieldName} phải bắt đầu bằng '/' hoặc 'https://'.`);
}

export class AdminServicesService {
  // ===========================================================================
  // 1. SERVICES
  // ===========================================================================

  static async listServices(db, options = {}) {
    try {
      return await ServicesRepository.findMany(db, options);
    } catch (err) {
      throw mapDatabaseFailure(err, "Tải danh sách dịch vụ");
    }
  }

  static async getServiceById(db, id) {
    const service = await ServicesRepository.findById(db, id);
    if (!service) throw new NotFoundError("Không tìm thấy dịch vụ.");
    return service;
  }

  static async createService(db, data, adminUserId) {
    if (!data.name || typeof data.name !== "string" || !data.name.trim()) {
      throw new ValidationError("Tên dịch vụ không được để trống.");
    }

    let slug = data.slug && typeof data.slug === "string" ? slugify(data.slug) : slugify(data.name);
    if (!slug) {
      throw new ValidationError("Slug dịch vụ không hợp lệ.");
    }

    const existing = await ServicesRepository.findBySlug(db, slug, { includeDraft: true });
    if (existing) {
      slug = `${slug}-${Date.now().toString(36)}`;
    }

    const status = data.status ? String(data.status).toLowerCase() : "active";
    if (!VALID_SERVICE_STATUSES.has(status)) {
      throw new ValidationError(`Trạng thái dịch vụ '${status}' không hợp lệ.`);
    }

    const pricingModel = data.pricing_model ? String(data.pricing_model).toLowerCase() : "package";
    if (!VALID_PRICING_MODELS.has(pricingModel)) {
      throw new ValidationError(`Mô hình định giá '${pricingModel}' không hợp lệ.`);
    }

    const basePrice = data.base_price !== undefined ? Number(data.base_price) : 0;
    if (!Number.isFinite(basePrice) || basePrice < 0) {
      throw new ValidationError("Giá cơ sở (base_price) không được âm.");
    }

    const capacityLimit = data.capacity_limit !== undefined ? Number(data.capacity_limit) : 0;
    if (!Number.isFinite(capacityLimit) || capacityLimit < 0) {
      throw new ValidationError("Giới hạn công suất (capacity_limit) không được âm.");
    }

    if (data.thumbnail_url !== undefined) {
      validateOptionalAssetOrUrl(data.thumbnail_url, "thumbnail_url");
    }

    const created = await ServicesRepository.createService(db, {
      ...data,
      name: data.name.trim(),
      slug,
      status,
      pricing_model: pricingModel,
      base_price: Math.round(basePrice),
      capacity_limit: Math.round(capacityLimit),
    });

    await logAdminAction(db, {
      adminUserId,
      action: "service.create",
      resourceType: "service",
      resourceId: created.id,
      details: { name: created.name, slug: created.slug, status: created.status },
    });

    return created;
  }

  static async updateService(db, id, data, adminUserId) {
    const current = await ServicesRepository.findById(db, id);
    if (!current) throw new NotFoundError("Không tìm thấy dịch vụ để cập nhật.");

    const patch = { ...data };
    if (patch.name !== undefined) {
      if (typeof patch.name !== "string" || !patch.name.trim()) {
        throw new ValidationError("Tên dịch vụ không được để trống.");
      }
      patch.name = patch.name.trim();
    }

    if (patch.slug !== undefined) {
      const cleanSlug = slugify(patch.slug);
      if (!cleanSlug) throw new ValidationError("Slug dịch vụ không hợp lệ.");
      if (cleanSlug !== current.slug) {
        const dup = await ServicesRepository.findBySlug(db, cleanSlug, { includeDraft: true });
        if (dup && dup.id !== id) {
          throw new ConflictError(`Slug dịch vụ '${cleanSlug}' đã tồn tại.`);
        }
      }
      patch.slug = cleanSlug;
    }

    if (patch.status !== undefined) {
      const status = String(patch.status).toLowerCase();
      if (!VALID_SERVICE_STATUSES.has(status)) {
        throw new ValidationError(`Trạng thái dịch vụ '${status}' không hợp lệ.`);
      }
      patch.status = status;
    }

    if (patch.pricing_model !== undefined) {
      const pm = String(patch.pricing_model).toLowerCase();
      if (!VALID_PRICING_MODELS.has(pm)) {
        throw new ValidationError(`Mô hình định giá '${pm}' không hợp lệ.`);
      }
      patch.pricing_model = pm;
    }

    if (patch.base_price !== undefined) {
      const bp = Number(patch.base_price);
      if (!Number.isFinite(bp) || bp < 0) {
        throw new ValidationError("Giá cơ sở không được âm.");
      }
      patch.base_price = Math.round(bp);
    }

    if (patch.capacity_limit !== undefined) {
      const cl = Number(patch.capacity_limit);
      if (!Number.isFinite(cl) || cl < 0) {
        throw new ValidationError("Giới hạn công suất không được âm.");
      }
      patch.capacity_limit = Math.round(cl);
    }

    if (patch.thumbnail_url !== undefined) {
      validateOptionalAssetOrUrl(patch.thumbnail_url, "thumbnail_url");
    }

    const updated = await ServicesRepository.updateService(db, id, patch);

    await logAdminAction(db, {
      adminUserId,
      action: "service.update",
      resourceType: "service",
      resourceId: id,
      details: { updatedFields: Object.keys(patch) },
    });

    return updated;
  }

  static async archiveService(db, id, adminUserId) {
    const current = await ServicesRepository.findById(db, id);
    if (!current) throw new NotFoundError("Không tìm thấy dịch vụ.");

    const result = await ServicesRepository.archiveService(db, id);

    await logAdminAction(db, {
      adminUserId,
      action: "service.archive",
      resourceType: "service",
      resourceId: id,
      details: { name: current.name },
    });

    return result;
  }

  // ===========================================================================
  // 2. SERVICE GROUPS
  // ===========================================================================

  static async listGroups(db) {
    return await ServicesRepository.listGroups(db, { activeOnly: false });
  }

  static async getGroupById(db, id) {
    const group = await ServicesRepository.findGroupById(db, id);
    if (!group) throw new NotFoundError("Không tìm thấy nhóm dịch vụ.");
    return group;
  }

  static async createGroup(db, data, adminUserId) {
    if (!data.name || typeof data.name !== "string" || !data.name.trim()) {
      throw new ValidationError("Tên nhóm game/nền tảng không được để trống.");
    }

    let slug = data.slug && typeof data.slug === "string" ? slugify(data.slug) : slugify(data.name);
    if (!slug) {
      throw new ValidationError("Slug nhóm dịch vụ không hợp lệ.");
    }

    const existingSlug = await ServicesRepository.findGroupBySlug(db, slug);
    if (existingSlug) {
      slug = `${slug}-${Date.now().toString(36)}`;
    }

    const status = data.status ? String(data.status).toLowerCase() : "active";
    if (!VALID_GROUP_STATUSES.has(status)) {
      throw new ValidationError("Trạng thái nhóm dịch vụ không hợp lệ (active / inactive).");
    }

    if (data.icon_url !== undefined) {
      validateOptionalAssetOrUrl(data.icon_url, "icon_url");
    }

    const created = await ServicesRepository.createGroup(db, {
      name: data.name.trim(),
      slug,
      description: data.description,
      icon_url: data.icon_url,
      sort_order: Number(data.sort_order || 0),
      status,
    });

    await logAdminAction(db, {
      adminUserId,
      action: "service_group.create",
      resourceType: "service_group",
      resourceId: created.id,
      details: { name: created.name, slug: created.slug },
    });

    return created;
  }

  static async updateGroup(db, id, data, adminUserId) {
    const existing = await ServicesRepository.findGroupById(db, id);
    if (!existing) {
      throw new NotFoundError("Không tìm thấy nhóm dịch vụ cần cập nhật.");
    }

    const patch = { ...data };
    if (patch.name !== undefined) {
      if (typeof patch.name !== "string" || !patch.name.trim()) {
        throw new ValidationError("Tên nhóm dịch vụ không được để trống.");
      }
      patch.name = patch.name.trim();
    }

    if (patch.slug !== undefined) {
      const cleanSlug = slugify(patch.slug);
      if (!cleanSlug) throw new ValidationError("Slug nhóm dịch vụ không hợp lệ.");
      if (cleanSlug !== existing.slug) {
        const dup = await ServicesRepository.findGroupBySlug(db, cleanSlug);
        if (dup && dup.id !== id) {
          throw new ConflictError(`Slug nhóm dịch vụ '${cleanSlug}' đã được sử dụng.`);
        }
      }
      patch.slug = cleanSlug;
    }

    if (patch.status !== undefined) {
      const st = String(patch.status).toLowerCase();
      if (!VALID_GROUP_STATUSES.has(st)) {
        throw new ValidationError("Trạng thái nhóm dịch vụ không hợp lệ.");
      }
      patch.status = st;
    }

    if (patch.icon_url !== undefined) {
      validateOptionalAssetOrUrl(patch.icon_url, "icon_url");
    }

    const updated = await ServicesRepository.updateGroup(db, id, patch);

    await logAdminAction(db, {
      adminUserId,
      action: "service_group.update",
      resourceType: "service_group",
      resourceId: id,
      details: { updatedFields: Object.keys(patch) },
    });

    return updated;
  }

  static async deleteGroup(db, id, adminUserId) {
    const existing = await ServicesRepository.findGroupById(db, id);
    if (!existing) {
      throw new NotFoundError("Không tìm thấy nhóm dịch vụ cần xóa.");
    }

    const linkedServices = await ServicesRepository.countServicesByGroupId(db, id);
    if (linkedServices > 0) {
      throw new ConflictError(
        `Không thể xóa nhóm "${existing.name}" vì đang có ${linkedServices} dịch vụ thuộc nhóm này. Vui lòng chuyển nhóm hoặc tạm ẩn nhóm.`
      );
    }

    await ServicesRepository.deleteGroup(db, id);

    await logAdminAction(db, {
      adminUserId,
      action: "service_group.delete",
      resourceType: "service_group",
      resourceId: id,
      details: { name: existing.name, slug: existing.slug },
    });

    return { success: true, id };
  }

  // ===========================================================================
  // 3. PACKAGES & ADDONS
  // ===========================================================================

  static async addPackage(db, data, adminUserId) {
    const rawPrice = Number(data.price);
    if (!data.name || typeof data.name !== "string" || !data.name.trim() || !Number.isFinite(rawPrice) || rawPrice < 0) {
      throw new ValidationError("Tên gói và giá tiền hợp lệ là bắt buộc.");
    }
    const price = Math.round(rawPrice);
    const originalPrice = data.original_price !== undefined && data.original_price !== null && data.original_price !== ""
      ? Math.round(Number(data.original_price))
      : null;

    if (originalPrice !== null && (!Number.isFinite(originalPrice) || originalPrice < price)) {
      throw new ValidationError("Giá niêm yết gốc phải lớn hơn hoặc bằng giá bán gói dịch vụ.");
    }

    const pkg = await ServicesRepository.addPackage(db, {
      ...data,
      name: data.name.trim(),
      price,
      original_price: originalPrice,
    });

    await logAdminAction(db, {
      adminUserId,
      action: "service_package.create",
      resourceType: "service_package",
      resourceId: pkg.id,
      details: { serviceId: data.service_id, name: pkg.name, price: pkg.price },
    });

    return pkg;
  }

  static async updatePackage(db, id, data, adminUserId) {
    const existing = await ServicesRepository.findPackageById(db, id);
    if (!existing) {
      throw new NotFoundError("Không tìm thấy gói dịch vụ cần cập nhật.");
    }

    const nextPrice = data.price !== undefined ? Math.round(Number(data.price)) : Number(existing.price);
    if (!Number.isFinite(nextPrice) || nextPrice < 0) {
      throw new ValidationError("Giá gói dịch vụ không hợp lệ.");
    }

    let nextOriginal = existing.original_price;
    if (data.original_price !== undefined) {
      nextOriginal = data.original_price === null || data.original_price === ""
        ? null
        : Math.round(Number(data.original_price));
    }
    if (nextOriginal !== null && (!Number.isFinite(nextOriginal) || nextOriginal < nextPrice)) {
      throw new ValidationError("Giá niêm yết gốc phải lớn hơn hoặc bằng giá bán gói dịch vụ.");
    }

    const updated = await ServicesRepository.updatePackage(db, id, {
      ...data,
      price: data.price !== undefined ? nextPrice : undefined,
      original_price: data.original_price !== undefined ? nextOriginal : undefined,
    });

    await logAdminAction(db, {
      adminUserId,
      action: "service_package.update",
      resourceType: "service_package",
      resourceId: id,
      details: { updatedFields: Object.keys(data) },
    });

    return updated;
  }

  static async deletePackage(db, id, adminUserId) {
    const existing = await ServicesRepository.findPackageById(db, id);
    if (!existing) {
      throw new NotFoundError("Không tìm thấy gói dịch vụ cần xóa.");
    }

    const res = await ServicesRepository.deletePackage(db, id);

    await logAdminAction(db, {
      adminUserId,
      action: res.deactivated ? "service_package.deactivate" : "service_package.delete",
      resourceType: "service_package",
      resourceId: id,
      details: { name: existing.name, deactivated: res.deactivated },
    });

    return res;
  }

  static async addAddon(db, data, adminUserId) {
    const rawPrice = Number(data.price);
    if (!data.name || typeof data.name !== "string" || !data.name.trim() || !Number.isFinite(rawPrice) || rawPrice < 0) {
      throw new ValidationError("Tên tùy chọn cộng thêm và giá tiền hợp lệ là bắt buộc.");
    }
    const addon = await ServicesRepository.addAddon(db, {
      ...data,
      name: data.name.trim(),
      price: Math.round(rawPrice),
    });

    await logAdminAction(db, {
      adminUserId,
      action: "service_addon.create",
      resourceType: "service_addon",
      resourceId: addon.id,
      details: { serviceId: data.service_id, name: addon.name, price: addon.price },
    });

    return addon;
  }

  static async updateAddon(db, id, data, adminUserId) {
    const existing = await ServicesRepository.findAddonById(db, id);
    if (!existing) {
      throw new NotFoundError("Không tìm thấy tùy chọn cộng thêm cần cập nhật.");
    }

    if (data.price !== undefined) {
      const p = Number(data.price);
      if (!Number.isFinite(p) || p < 0) {
        throw new ValidationError("Giá tùy chọn cộng thêm không hợp lệ.");
      }
    }

    const updated = await ServicesRepository.updateAddon(db, id, data);

    await logAdminAction(db, {
      adminUserId,
      action: "service_addon.update",
      resourceType: "service_addon",
      resourceId: id,
      details: { updatedFields: Object.keys(data) },
    });

    return updated;
  }

  static async deleteAddon(db, id, adminUserId) {
    const existing = await ServicesRepository.findAddonById(db, id);
    if (!existing) {
      throw new NotFoundError("Không tìm thấy tùy chọn cộng thêm cần xóa.");
    }

    const res = await ServicesRepository.deleteAddon(db, id);

    await logAdminAction(db, {
      adminUserId,
      action: res.deactivated ? "service_addon.deactivate" : "service_addon.delete",
      resourceType: "service_addon",
      resourceId: id,
      details: { name: existing.name, deactivated: res.deactivated },
    });

    return res;
  }

  // ===========================================================================
  // 4. FORM BUILDER FIELDS
  // ===========================================================================

  static async addFormField(db, data, adminUserId) {
    if (!data.field_name || typeof data.field_name !== "string" || !data.label || typeof data.label !== "string") {
      throw new ValidationError("Mã trường (field_name) và Nhãn câu hỏi (label) là bắt buộc.");
    }

    const cleanFieldName = data.field_name.trim().replace(/[^a-zA-Z0-9_]/g, "_");
    if (!cleanFieldName) {
      throw new ValidationError("Mã trường (field_name) chỉ được chứa chữ cái, số và dấu gạch dưới.");
    }

    const fieldType = String(data.field_type || "text").toLowerCase();
    if (!VALID_FIELD_TYPES.has(fieldType)) {
      throw new ValidationError(`Loại trường '${fieldType}' không hợp lệ.`);
    }

    if (data.validation_regex) {
      assertSafeValidationRegex(data.validation_regex, data.label);
    }

    const field = await ServicesRepository.addFormField(db, {
      ...data,
      field_name: cleanFieldName,
      label: data.label.trim(),
      field_type: fieldType,
    });

    await logAdminAction(db, {
      adminUserId,
      action: "service_form_field.create",
      resourceType: "service_form_field",
      resourceId: field.id,
      details: { serviceId: data.service_id, fieldName: cleanFieldName, label: data.label.trim() },
    });

    return field;
  }

  static async updateFormField(db, id, data, adminUserId) {
    const existing = await ServicesRepository.findFormFieldById(db, id);
    if (!existing) {
      throw new NotFoundError("Không tìm thấy trường biểu mẫu cần cập nhật.");
    }

    if (data.field_type !== undefined) {
      const ft = String(data.field_type).toLowerCase();
      if (!VALID_FIELD_TYPES.has(ft)) {
        throw new ValidationError(`Loại trường '${ft}' không hợp lệ.`);
      }
    }

    if (data.validation_regex) {
      assertSafeValidationRegex(data.validation_regex, data.label || existing.label);
    }

    const updated = await ServicesRepository.updateFormField(db, id, data);

    await logAdminAction(db, {
      adminUserId,
      action: "service_form_field.update",
      resourceType: "service_form_field",
      resourceId: id,
      details: { updatedFields: Object.keys(data) },
    });

    return updated;
  }

  static async deleteFormField(db, id, adminUserId) {
    const existing = await ServicesRepository.findFormFieldById(db, id);
    if (!existing) {
      throw new NotFoundError("Không tìm thấy trường biểu mẫu cần xóa.");
    }

    await ServicesRepository.deleteFormField(db, id);

    await logAdminAction(db, {
      adminUserId,
      action: "service_form_field.delete",
      resourceType: "service_form_field",
      resourceId: id,
      details: { fieldName: existing.field_name, label: existing.label },
    });

    return { success: true, id };
  }
}
