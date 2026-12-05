/**
 * Service Quản lý Cài đặt Website (Admin Settings Service).
 *
 * Chức năng:
 * - Xem và cấu hình các thông số vận hành cửa hàng (tên web, hotline, email hỗ trợ, thông báo bảo trì...).
 * - Tiêu chuẩn an toàn: Tuyệt đối không cho phép lưu trữ hoặc đọc API key, token, mật khẩu hoặc secret.
 * - RBAC nghiêm ngặt: Các khóa hệ thống cốt lõi (SUPER_ADMIN_ONLY_KEYS) chỉ cho phép Super Admin xem và cập nhật.
 * - Ghi nhận nhật ký kiểm toán quản trị (`admin_audit_logs`).
 */

import { generateId } from "../../lib/crypto.js";
import { ForbiddenError, ValidationError, mapDatabaseFailure } from "../../lib/errors.js";
import { logAdminAction, buildAdminAuditStatement } from "../../lib/audit.js";

export const ALLOWED_SETTING_KEYS = new Set([
  "store_name",
  "store_slogan",
  "contact_email",
  "contact_phone",
  "contact_hotline",
  "hotline",
  "support_email",
  "store_description",
  "footer_text",
  "maintenance_mode",
  "maintenance_message",
  "banner_headline",
  "store_announcement",
  "support_telegram",
  "support_discord",
  "currency",
  "timezone",
  "meta_title",
  "meta_description",
  "brand_primary",
  "brand_primary_hover",
  "brand_accent",
  "brand_logo_url",
  "brand_favicon_url",
  "store_url",
  "min_topup_amount",
  "max_topup_amount",
]);

export const SUPER_ADMIN_ONLY_KEYS = new Set([
  "maintenance_mode",
  "maintenance_message",
  "min_topup_amount",
  "max_topup_amount",
  "currency",
  "timezone",
]);

const FORBIDDEN_KEY_PATTERNS = [
  /secret/i,
  /password/i,
  /token/i,
  /api[_-]?key/i,
  /private[_-]?key/i,
  /credential/i,
  /database[_-]?url/i,
  /auth[_-]?header/i,
];

/**
 * Kiểm tra xem setting_key có vi phạm danh sách cấm bảo mật hay không.
 */
function validateSettingKeySafety(key) {
  if (!key || typeof key !== "string") {
    throw new ValidationError("Tên khóa cấu hình không hợp lệ.");
  }

  for (const pattern of FORBIDDEN_KEY_PATTERNS) {
    if (pattern.test(key)) {
      throw new ValidationError(
        `Từ chối cấu hình "${key}": Tuyệt đối không lưu trữ khóa API, mật khẩu hoặc thông tin bí mật trong site_settings.`
      );
    }
  }
}

export class AdminSettingsService {
  /**
   * Lấy toàn bộ danh sách cài đặt website dưới dạng Map & Object.
   * Enforce read RBAC: Ẩn các cấu hình Super Admin-only đối với Admin thông thường.
   */
  static async getAllSettings(db, actor = null) {
    try {
      const isSuperAdmin = Boolean(actor && actor.role === "super_admin");
      const rows = await db.prepare("SELECT * FROM site_settings ORDER BY setting_key ASC").all();

      const settingsObject = {};
      const rawList = [];

      for (const row of rows.results || []) {
        let isUnsafe = false;
        for (const pattern of FORBIDDEN_KEY_PATTERNS) {
          if (pattern.test(row.setting_key)) {
            isUnsafe = true;
            break;
          }
        }
        if (isUnsafe) continue;

        if (!isSuperAdmin && SUPER_ADMIN_ONLY_KEYS.has(row.setting_key)) {
          continue;
        }

        let parsedValue = row.setting_value;
        if (row.setting_type === "number") {
          parsedValue = Number(row.setting_value);
        } else if (row.setting_type === "boolean") {
          parsedValue = row.setting_value === "true" || row.setting_value === "1";
        } else if (row.setting_type === "json") {
          try {
            parsedValue = JSON.parse(row.setting_value);
          } catch {
            parsedValue = row.setting_value;
          }
        }

        settingsObject[row.setting_key] = parsedValue;
        rawList.push({
          id: row.id,
          key: row.setting_key,
          value: parsedValue,
          type: row.setting_type,
          updatedAt: row.updated_at,
        });
      }

      return {
        settings: settingsObject,
        list: rawList,
        canEditProtected: isSuperAdmin,
        protectedKeys: Array.from(SUPER_ADMIN_ONLY_KEYS),
      };
    } catch (err) {
      throw mapDatabaseFailure(err, "Đọc cấu hình hệ thống");
    }
  }

  /**
   * Cập nhật danh sách các thiết lập website với quy tắc RBAC kiểm tra trước toàn diện.
   */
  static async updateSettings(db, { entries, adminUserId = null, adminUser = null, request = null }) {
    if (!entries || typeof entries !== "object") {
      throw new ValidationError("Dữ liệu cài đặt không hợp lệ.");
    }

    const effectiveLookupId = adminUser?.id || adminUserId;
    if (effectiveLookupId) {
      const userRow = await db
        .prepare("SELECT id, role, email, status FROM users WHERE id = ?")
        .bind(effectiveLookupId)
        .first();
      if (userRow) {
        if (userRow.status !== "active" || (userRow.role !== "admin" && userRow.role !== "super_admin")) {
          throw new ForbiddenError("Tài khoản quản trị viên không hoạt động hoặc không đủ thẩm quyền.");
        }
        adminUser = userRow;
      }
    }

    // Fail closed: Bắt buộc phải có tài khoản quản trị hợp lệ
    if (!adminUser || !adminUser.id || (adminUser.role !== "admin" && adminUser.role !== "super_admin")) {
      throw new ForbiddenError("Yêu cầu xác thực tài khoản quản trị.");
    }

    const itemsToUpdate = [];

    // 1. Giai đoạn Validation toàn diện (Fail Fast - Zero Partial Persistence)
    const rawItems = Array.isArray(entries)
      ? entries.map((item) => ({ key: item?.key, value: item?.value, type: item?.type }))
      : Object.entries(entries).map(([key, value]) => ({ key, value, type: undefined }));

    for (const item of rawItems) {
      if (!item.key) continue;
      validateSettingKeySafety(item.key);
      if (!ALLOWED_SETTING_KEYS.has(item.key)) {
        throw new ValidationError(`Khóa cấu hình "${item.key}" không nằm trong danh mục thiết lập cho phép.`);
      }
      if (SUPER_ADMIN_ONLY_KEYS.has(item.key) && adminUser.role !== "super_admin") {
        throw new ForbiddenError(`Chỉ Super Admin mới có quyền cập nhật cấu hình hệ thống cốt lõi "${item.key}".`);
      }

      if (["brand_primary", "brand_primary_hover", "brand_accent"].includes(item.key)) {
        if (typeof item.value !== "string" || !/^#[0-9a-f]{6}$/i.test(item.value.trim())) {
          throw new ValidationError(`Giá trị "${item.key}" phải là mã màu HEX 6 ký tự.`);
        }
        item.value = item.value.trim().toLowerCase();
        item.type = "string";
      }

      if (item.key === "brand_logo_url" || item.key === "brand_favicon_url") {
        const assetPath = typeof item.value === "string" ? item.value.trim() : "";
        const assetSegments = assetPath.split("/");
        if (
          !assetPath.startsWith("/assets/images/") ||
          assetPath.includes("\\") ||
          assetPath.includes("//") ||
          assetPath.includes("%") ||
          /[?#<>]/.test(assetPath) ||
          assetSegments.slice(1).some((segment) => !segment || segment === "." || segment === "..") ||
          !/^\/assets\/images\/[A-Za-z0-9._/-]+\.(svg|png|webp|jpe?g|gif)$/i.test(assetPath)
        ) {
          throw new ValidationError(`Giá trị "${item.key}" phải là đường dẫn ảnh nội bộ hợp lệ trong /assets/images/.`);
        }
        item.value = assetPath;
        item.type = "string";
      }

      if (item.key === "store_url") {
        const storeUrl = typeof item.value === "string" ? item.value.trim() : "";
        if (storeUrl) {
          if (!/^https:[/][/]/i.test(storeUrl)) {
            throw new ValidationError("Địa chỉ website phải sử dụng HTTPS.");
          }
          try {
            item.value = new URL(storeUrl).origin;
          } catch {
            throw new ValidationError("Địa chỉ website không hợp lệ.");
          }
        } else {
          item.value = "";
        }
        item.type = "string";
      }

      if (item.key === "min_topup_amount" || item.key === "max_topup_amount") {
        const numeric = Number(item.value);
        if (!Number.isSafeInteger(numeric) || numeric < 1000) {
          throw new ValidationError(`Giá trị "${item.key}" phải là số nguyên VND hợp lệ (tối thiểu 1.000 ₫).`);
        }
        item.value = numeric;
        item.type = "number";
      }

      const resolvedType =
        item.type ||
        (typeof item.value === "boolean"
          ? "boolean"
          : typeof item.value === "number"
          ? "number"
          : typeof item.value === "object" && item.value !== null
          ? "json"
          : "string");

      itemsToUpdate.push({
        key: item.key,
        value: item.value,
        type: resolvedType,
      });
    }

    if (itemsToUpdate.length === 0) {
      throw new ValidationError("Không có thiết lập nào được cập nhật.");
    }

    const minEntry = itemsToUpdate.find((x) => x.key === "min_topup_amount");
    const maxEntry = itemsToUpdate.find((x) => x.key === "max_topup_amount");
    if (minEntry && maxEntry && Number(minEntry.value) > Number(maxEntry.value)) {
      throw new ValidationError("Hạn mức nạp ví tối thiểu không được vượt quá hạn mức tối đa.");
    }

    try {
      // 2. Giai đoạn thực thi nguyên tử (Atomic db.batch bao gồm cả Audit Log)
      const batchStatements = [];
      for (const item of itemsToUpdate) {
        const id = generateId("set_");
        let stringValue = item.value;
        if (item.type === "json" || (typeof item.value === "object" && item.value !== null)) {
          stringValue = JSON.stringify(item.value);
        } else if (stringValue !== null && stringValue !== undefined) {
          stringValue = String(stringValue);
        } else {
          stringValue = "";
        }

        batchStatements.push(
          db
            .prepare(
              `
            INSERT INTO site_settings (id, setting_key, setting_value, setting_type, updated_at)
            VALUES (?, ?, ?, ?, datetime('now'))
            ON CONFLICT(setting_key) DO UPDATE SET
              setting_value = excluded.setting_value,
              setting_type = excluded.setting_type,
              updated_at = datetime('now')
          `
            )
            .bind(id, item.key, stringValue, item.type)
        );
      }

      const auditResult = buildAdminAuditStatement(db, {
        adminUserId: adminUser.id,
        action: "update_settings",
        resourceType: "settings",
        resourceId: "site_settings",
        details: {
          keysUpdated: itemsToUpdate.map((i) => i.key),
        },
        request,
      });
      if (auditResult?.statement) {
        batchStatements.push(auditResult.statement);
      }

      await db.batch(batchStatements);

      if (!auditResult) {
        await logAdminAction(db, {
          adminUserId: adminUser.id,
          action: "update_settings",
          resourceType: "settings",
          resourceId: "site_settings",
          details: {
            keysUpdated: itemsToUpdate.map((i) => i.key),
          },
          request,
        });
      }

      return await this.getAllSettings(db, adminUser);
    } catch (err) {
      throw mapDatabaseFailure(err, "Lưu cài đặt hệ thống");
    }
  }
}
