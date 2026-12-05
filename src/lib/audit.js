import { safeError } from "./logger.js";
/**
 * Module quản lý Nhật ký Kiểm toán Quản trị (Admin Audit Logging).
 *
 * Mọi thao tác quản trị nhạy cảm (tạo/sửa sản phẩm, điều chỉnh tồn kho,
 * đổi trạng thái đơn hàng, xác nhận thanh toán, hoàn tiền, khóa tài khoản, phân quyền)
 * đều được ghi nhận bền vững vào bảng `admin_audit_logs` tại Cloudflare D1.
 *
 * Tiêu chuẩn an toàn:
 * - Tuyệt đối không log mật khẩu, token, secret, nội dung bàn giao hoặc dữ liệu biểu mẫu game.
 * - Khóa tự sinh độ dài chuẩn bảo mật.
 * - Bất biến: Được bảo vệ bằng trigger SQLite chống UPDATE / DELETE.
 */

import { generateId } from "./crypto.js";

/**
 * Danh sách các trường nhạy cảm cần loại bỏ khỏi details_json (đã chuẩn hóa snake_case)
 */
const SENSITIVE_KEYS = new Set([
  "password",
  "password_hash",
  "password_salt",
  "current_password",
  "new_password",
  "token",
  "raw_token",
  "session_token",
  "token_hash",
  "access_token",
  "access_token_hash",
  "secret",
  "api_key",
  "webhook_secret",
  "checksum_key",
  "private_key",
  "delivery_content",
  "delivery_content_snapshot",
  "form_data",
  "form_data_json",
]);

function normalizeAuditKey(key) {
  return String(key)
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase();
}

/**
 * Loại bỏ các trường nhạy cảm khỏi object chi tiết.
 * @param {any} data
 * @returns {any}
 */
export function sanitizeAuditDetails(data) {
  if (!data || typeof data !== "object") return data;
  if (Array.isArray(data)) return data.map(sanitizeAuditDetails);

  const clean = {};
  for (const [key, val] of Object.entries(data)) {
    const normalized = normalizeAuditKey(key);
    if (SENSITIVE_KEYS.has(normalized)) {
      clean[key] = "[REDACTED]";
    } else if (val && typeof val === "object") {
      clean[key] = sanitizeAuditDetails(val);
    } else {
      clean[key] = val;
    }
  }
  return clean;
}

/**
 * Tạo câu lệnh prepared statement để nhúng nguyên tử vào cùng một `db.batch()` tài chính/đơn hàng.
 *
 * @param {D1Database} db
 * @param {Object} entry
 * @returns {{ statement: any, record: Object } | null}
 */
export function buildAdminAuditStatement(db, {
  adminUserId,
  action,
  resourceType,
  resourceId = null,
  details = null,
}) {
  if (!db || !action || !resourceType) return null;

  const id = generateId("aud_");
  const now = new Date().toISOString();
  const cleanDetails = details ? sanitizeAuditDetails(details) : null;
  const detailsJson = cleanDetails ? JSON.stringify(cleanDetails) : null;

  const statement = db
    .prepare(
      `INSERT INTO admin_audit_logs (id, admin_user_id, action, resource_type, resource_id, details_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?);`
    )
    .bind(
      id,
      adminUserId || null,
      action,
      resourceType,
      resourceId ? String(resourceId) : null,
      detailsJson,
      now
    );

  return {
    statement,
    record: { id, action, resource_type: resourceType, resource_id: resourceId, created_at: now },
  };
}

/**
 * Ghi lại một hành động quản trị vào bảng `admin_audit_logs`.
 *
 * @param {D1Database} db
 * @param {Object} entry
 * @param {string} entry.adminUserId ID của quản trị viên thực hiện
 * @param {string} entry.action Tên hành động (vd: "product.create", "order.status_update")
 * @param {string} entry.resourceType Loại tài nguyên (vd: "product", "order", "user")
 * @param {string} [entry.resourceId=null] ID của đối tượng bị tác động
 * @param {Object} [entry.details=null] Chi tiết thay đổi (sẽ được khử dữ liệu nhạy cảm)
 * @returns {Promise<Object|null>}
 */
export async function recordAdminAudit(db, entry = {}) {
  return await logAdminAction(db, {
    adminUserId: entry.adminUserId || entry.userId,
    action: entry.action,
    targetType: entry.targetType,
    targetId: entry.targetId,
    details: entry.details,
    ipAddress: entry.ipAddress,
    userAgent: entry.userAgent,
  });
}

export async function logAdminAction(db, entry) {
  const built = buildAdminAuditStatement(db, entry || {});
  if (!built) return null;

  try {
    await built.statement.run();
    return built.record;
  } catch (err) {
    safeError("ZevX Audit Log", "Ghi nhật ký thất bại:", err?.message || err);
    return null;
  }
}

/**
 * Truy vấn danh sách nhật ký hoạt động có phân trang và bộ lọc.
 *
 * @param {D1Database} db
 * @param {Object} [options]
 * @returns {Promise<{ items: Array<Object>, logs: Array<Object>, total: number, page: number, limit: number, totalPages: number }>}
 */
export async function findAuditLogs(db, options = {}) {
  const page = Math.max(1, parseInt(options.page || "1", 10));
  const limit = Math.min(100, Math.max(1, parseInt(options.limit || "20", 10)));
  const offset = (page - 1) * limit;

  const where = [];
  const params = [];

  if (options.action) {
    where.push("a.action = ?");
    params.push(options.action);
  }

  if (options.resourceType) {
    where.push("a.resource_type = ?");
    params.push(options.resourceType);
  }

  if (options.adminUserId) {
    where.push("a.admin_user_id = ?");
    params.push(options.adminUserId);
  }

  if (options.startDate) {
    where.push("a.created_at >= ?");
    params.push(options.startDate);
  }

  if (options.endDate) {
    where.push("a.created_at <= ?");
    params.push(options.endDate);
  }

  const whereClause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";

  const countSql = `SELECT COUNT(*) AS total FROM admin_audit_logs a ${whereClause};`;
  const countRow = await db.prepare(countSql).bind(...params).first();
  const total = countRow?.total || 0;
  const totalPages = Math.max(1, Math.ceil(total / limit));

  const selectSql = `
    SELECT 
      a.id,
      a.admin_user_id,
      a.action,
      a.resource_type,
      a.resource_id,
      a.details_json,
      a.created_at,
      u.username AS admin_username,
      u.full_name AS admin_full_name,
      u.role AS admin_role
    FROM admin_audit_logs a
    LEFT JOIN users u ON a.admin_user_id = u.id
    ${whereClause}
    ORDER BY a.created_at DESC, a.id DESC
    LIMIT ? OFFSET ?;
  `;

  const rows = await db.prepare(selectSql).bind(...params, limit, offset).all();
  const items = (rows?.results || []).map((row) => {
    let details = null;
    if (row.details_json) {
      try {
        details = JSON.parse(row.details_json);
      } catch {
        details = row.details_json;
      }
    }
    return {
      ...row,
      details,
    };
  });

  return {
    items,
    logs: items,
    total,
    page,
    limit,
    totalPages,
  };
}
