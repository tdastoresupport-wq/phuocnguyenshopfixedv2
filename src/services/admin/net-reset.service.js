/**
 * Service xử lý đặt lại mốc Doanh thu thực nhận (Admin Financial Net Reset Service).
 *
 * Tiêu chuẩn an toàn tài chính:
 * - TUYỆT ĐỐI KHÔNG XÓA (DELETE) hoặc SỬA ĐỔI (UPDATE) bất kỳ đơn hàng (orders), order_items,
 *   giao dịch ngân hàng (payment_transactions), sổ cái ví (wallet_ledger_entries) hay audit logs nào.
 * - Chỉ tạo một mốc thời gian báo cáo mới (`dashboard_net_resets`) để lọc KPI Doanh thu thực nhận (Net).
 * - Bắt buộc vai trò Super Admin (`super_admin`). Trả 403 Forbidden nếu người dùng không đủ quyền.
 * - Hỗ trợ Idempotency-Key chống gửi yêu cầu lặp lại hoặc double-click.
 * - Lưu lại chính xác số tiền Net trước khi reset để phục vụ đối soát và kiểm toán.
 * - Bảng `dashboard_net_resets` có trigger chặn UPDATE và DELETE (Append-Only).
 */

import { generateId } from "../../lib/crypto.js";
import { logAdminAction, buildAdminAuditStatement } from "../../lib/audit.js";
import {
  ForbiddenError,
  ValidationError,
  ConflictError,
  ServiceUnavailableError,
  mapDatabaseFailure,
} from "../../lib/errors.js";
import { sanitizeString } from "../../lib/validation.js";

export class AdminNetResetService {
  /**
   * Lấy sự kiện Net Reset mới nhất (nếu có).
   */
  static async getLatestReset(db) {
    try {
      const row = await db.prepare(`
        SELECT r.*, u.email AS performed_by_email, u.full_name AS performed_by_name
        FROM dashboard_net_resets r
        LEFT JOIN users u ON r.performed_by = u.id
        ORDER BY r.reset_at DESC, r.id DESC
        LIMIT 1;
      `).first();
      return row || null;
    } catch (err) {
      throw mapDatabaseFailure(err, "Không thể kiểm tra mốc đặt lại Net gần nhất.");
    }
  }

  /**
   * Tính toán doanh thu thực nhận (Net) hiện tại dựa trên mốc reset mới nhất.
   */
  static async getCurrentNetRevenue(db) {
    try {
      const latest = await this.getLatestReset(db);
      let sql = `
        SELECT COALESCE(SUM(CASE WHEN payment_status = 'paid' AND order_status NOT IN ('refunded', 'cancelled') THEN total_amount ELSE 0 END), 0) AS net
        FROM orders
      `;
      let params = [];

      if (latest && latest.reset_at) {
        sql += " WHERE paid_at >= ?";
        params.push(latest.reset_at);
      }

      const row = await db.prepare(sql).bind(...params).first();
      return Number(row?.net || 0);
    } catch (err) {
      throw mapDatabaseFailure(err, "Không thể tính toán doanh thu thực nhận hiện tại.");
    }
  }

  /**
   * Thực hiện đặt lại chỉ số Doanh thu thực nhận (Chỉ Super Admin).
   */
  static async performNetReset(db, { adminUser, idempotencyKey, reason }) {
    if (!adminUser || adminUser.role !== "super_admin") {
      throw new ForbiddenError("Chỉ Super Admin mới có quyền thực hiện đặt lại chỉ số Doanh thu thực nhận (Net).");
    }

    const cleanIdempotencyKey = sanitizeString(idempotencyKey);
    if (!cleanIdempotencyKey) {
      throw new ValidationError("Thiếu Idempotency-Key cho thao tác đặt lại Net.", { field: "idempotencyKey" });
    }

    // 0. Kiểm tra an toàn sự tồn tại của bảng dashboard_net_resets
    try {
      const tableCheck = await db.prepare(
        "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'dashboard_net_resets';"
      ).first();
      const hasTable = Boolean(tableCheck?.ok || (tableCheck && Object.values(tableCheck)[0] === 1));
      if (!hasTable) {
        throw new ServiceUnavailableError(
          "Không thể thực hiện đặt lại Net vì bảng dashboard_net_resets chưa được tạo trong cơ sở dữ liệu. Vui lòng apply migration 0019.",
          "SCHEMA_NOT_READY"
        );
      }
    } catch (checkErr) {
      if (checkErr instanceof ServiceUnavailableError) throw checkErr;
    }

    // 1. Kiểm tra Idempotency
    const existing = await db.prepare(
      "SELECT * FROM dashboard_net_resets WHERE idempotency_key = ?;"
    ).bind(cleanIdempotencyKey).first();

    if (existing) {
      return {
        idempotent_replay: true,
        reset_id: existing.id,
        reset_at: existing.reset_at,
        net_before_reset: Number(existing.net_before_reset || 0),
        net_after_reset: 0,
        performed_by: adminUser.id,
        performedBy: adminUser.id,
        performed_by_email: adminUser.email,
        reason: existing.reason,
      };
    }

    // 2. Lấy mốc reset trước đó để xác định chu kỳ tài chính
    const latest = await this.getLatestReset(db);
    const prevResetAt = latest?.reset_at || null;

    // 3. Khởi tạo mốc thời gian một lần duy nhất.
    // Để loại trừ hoàn toàn race condition trong cùng millisecond giữa giao dịch thanh toán vừa commit
    // và mốc reset, đảm bảo now luôn đứng sau max(paid_at) hiện có.
    const maxPaidRow = await db.prepare(
      "SELECT MAX(paid_at) AS max_paid FROM orders WHERE payment_status = 'paid';"
    ).first();
    const maxPaidAt = maxPaidRow?.max_paid;

    const resetDate = new Date();
    if (maxPaidAt) {
      const maxPaidTime = new Date(maxPaidAt).getTime();
      if (!isNaN(maxPaidTime) && resetDate.getTime() <= maxPaidTime) {
        resetDate.setTime(maxPaidTime + 1);
      }
    }
    const now = resetDate.toISOString();
    const resetId = generateId("dnr_");
    const cleanReason = sanitizeString(reason) || "Đặt lại chỉ số Net cho chu kỳ vận hành mới";

    // 4. Chuẩn bị câu lệnh ghi nhận mốc tài chính tính toán trực tiếp từ cùng snapshot cơ sở dữ liệu:
    // Mọi đơn hàng paid_at < now (và >= prevResetAt nếu có) được tính vào net_before_reset nguyên tử
    const insertStmt = db.prepare(`
      INSERT INTO dashboard_net_resets (
        id, reset_at, net_before_reset, performed_by, reason, idempotency_key, created_at
      )
      SELECT
        ?,
        ?,
        COALESCE(SUM(CASE WHEN payment_status = 'paid' AND order_status NOT IN ('refunded', 'cancelled') THEN total_amount ELSE 0 END), 0),
        ?,
        ?,
        ?,
        ?
      FROM orders
      WHERE (paid_at >= ? OR ? IS NULL) AND (paid_at < ? OR paid_at IS NULL);
    `).bind(
      resetId,
      now,
      adminUser.id,
      cleanReason,
      cleanIdempotencyKey,
      now,
      prevResetAt,
      prevResetAt,
      now
    );

    // 5. Chuẩn bị Audit Statement trong cùng workflow nguyên tử
    const auditStmtObj = buildAdminAuditStatement(db, {
      adminUserId: adminUser.id,
      action: "dashboard.net_reset",
      resourceType: "financial_metric",
      resourceId: resetId,
      details: {
        reset_id: resetId,
        reset_at: now,
        reason: cleanReason,
        idempotency_key: cleanIdempotencyKey,
      },
    });

    try {
      if (auditStmtObj?.statement) {
        await db.batch([insertStmt, auditStmtObj.statement]);
      } else {
        await insertStmt.run();
      }
    } catch (err) {
      const msg = String(err?.message || "");
      if (msg.includes("UNIQUE") && msg.includes("idempotency_key")) {
        const recheck = await db.prepare(
          "SELECT * FROM dashboard_net_resets WHERE idempotency_key = ?;"
        ).bind(cleanIdempotencyKey).first();
        if (recheck) {
          return {
            idempotent_replay: true,
            reset_id: recheck.id,
            reset_at: recheck.reset_at,
            net_before_reset: Number(recheck.net_before_reset || 0),
            net_after_reset: 0,
            performed_by: adminUser.id,
            performedBy: adminUser.id,
            performed_by_email: adminUser.email,
            reason: recheck.reason,
          };
        }
      }
      throw mapDatabaseFailure(err, "Không thể lưu mốc đặt lại Net vào cơ sở dữ liệu.");
    }

    // 6. Truy vấn lấy bản ghi vừa insert để lấy đúng giá trị net_before_reset nguyên tử
    const inserted = await db.prepare(
      "SELECT * FROM dashboard_net_resets WHERE id = ?;"
    ).bind(resetId).first();

    const actualNetBeforeReset = Number(inserted?.net_before_reset ?? 0);

    return {
      reset_id: resetId,
      reset_at: now,
      net_before_reset: actualNetBeforeReset,
      net_after_reset: 0,
      performed_by: adminUser.id,
      performedBy: adminUser.id,
      performed_by_email: adminUser.email,
      reason: cleanReason,
    };
  }

  /**
   * Lấy lịch sử các lần đặt lại Net (phân trang).
   */
  static async getResetHistory(db, options = {}) {
    const page = Math.max(1, parseInt(options.page || "1", 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(options.limit || "10", 10) || 10));
    const offset = (page - 1) * limit;

    try {
      const countRow = await db.prepare("SELECT COUNT(*) AS total FROM dashboard_net_resets;").first();
      const total = Number(countRow?.total || 0);

      const rows = await db.prepare(`
        SELECT r.id, r.reset_at, r.net_before_reset, r.reason, r.created_at,
               u.email AS performed_by_email, u.full_name AS performed_by_name
        FROM dashboard_net_resets r
        LEFT JOIN users u ON r.performed_by = u.id
        ORDER BY r.reset_at DESC, r.id DESC
        LIMIT ? OFFSET ?;
      `).bind(limit, offset).all();

      return {
        items: rows?.results || [],
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      };
    } catch (err) {
      throw mapDatabaseFailure(err, "Không thể tải lịch sử đặt lại Net.");
    }
  }
}

export const NetResetService = AdminNetResetService;
