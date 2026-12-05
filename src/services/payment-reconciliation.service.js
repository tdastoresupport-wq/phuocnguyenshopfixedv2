/**
 * Service Đối soát Giao dịch & Quản trị Thanh toán (Payment Reconciliation Service).
 *
 * Nhiệm vụ:
 * - Giám sát giao dịch thanh toán từ các nhà cung cấp (SePay, PayOS, MoMo).
 * - Phát hiện và cảnh báo các khoản tiền bất thường (thừa tiền, thiếu tiền, đơn hủy, sai lệch mã).
 * - Cung cấp giao diện đối soát và giải quyết bất thường nguyên tử (CAS) cho Quản trị viên.
 */

import { PaymentsRepository } from "../db/payments.repository.js";
import { PaymentEventsRepository } from "../db/payment-events.repository.js";
import { logAdminAction } from "../lib/audit.js";
import { ConflictError, NotFoundError, ValidationError, mapDatabaseFailure } from "../lib/errors.js";

const ALLOWED_RESOLUTION_STATUSES = new Set(["resolved", "ignored"]);

export class PaymentReconciliationService {
  /**
   * Lấy tổng quan các chỉ số đối soát thanh toán.
   * Tuyệt đối không nuốt lỗi cơ sở dữ liệu thành số 0 giả tạo.
   *
   * @param {D1Database} db
   * @returns {Promise<Object>}
   */
  static async getOverview(db) {
    try {
      const txStats = await db.prepare(`
        SELECT 
          COUNT(*) AS total_transactions,
          COALESCE(SUM(CASE WHEN status = 'paid' THEN 1 ELSE 0 END), 0) AS paid_transactions,
          COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS pending_transactions,
          COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0) AS failed_transactions,
          COALESCE(SUM(CASE WHEN status = 'refunded' THEN 1 ELSE 0 END), 0) AS refunded_transactions,
          COALESCE(SUM(CASE WHEN status = 'paid' THEN amount ELSE 0 END), 0) AS total_paid_amount
        FROM payment_transactions;
      `).first();

      const providerStats = await db.prepare(`
        SELECT provider, COUNT(*) AS count, COALESCE(SUM(amount), 0) AS total_amount
        FROM payment_transactions
        WHERE status = 'paid'
        GROUP BY provider;
      `).all();

      const issueStats = await db.prepare(`
        SELECT 
          COUNT(*) AS total_issues,
          COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS pending_issues,
          COALESCE(SUM(CASE WHEN status = 'resolved' THEN 1 ELSE 0 END), 0) AS resolved_issues,
          COALESCE(SUM(CASE WHEN issue_type = 'underpaid' THEN 1 ELSE 0 END), 0) AS underpaid_count,
          COALESCE(SUM(CASE WHEN issue_type = 'overpaid' THEN 1 ELSE 0 END), 0) AS overpaid_count
        FROM payment_reconciliation_logs;
      `).first();

      return {
        transactions: {
          total: Number(txStats?.total_transactions || 0),
          paid: Number(txStats?.paid_transactions || 0),
          pending: Number(txStats?.pending_transactions || 0),
          failed: Number(txStats?.failed_transactions || 0),
          refunded: Number(txStats?.refunded_transactions || 0),
          totalAmount: Number(txStats?.total_paid_amount || 0),
        },
        providers: providerStats?.results || [],
        issues: {
          total: Number(issueStats?.total_issues || 0),
          pending: Number(issueStats?.pending_issues || 0),
          resolved: Number(issueStats?.resolved_issues || 0),
          underpaid: Number(issueStats?.underpaid_count || 0),
          overpaid: Number(issueStats?.overpaid_count || 0),
        },
      };
    } catch (err) {
      throw mapDatabaseFailure(err, "Không thể tải tổng quan thanh toán và đối soát từ cơ sở dữ liệu.");
    }
  }

  /**
   * Danh sách giao dịch thanh toán cho Admin.
   */
  static async listTransactions(db, options = {}) {
    try {
      return await PaymentsRepository.listTransactions(db, options);
    } catch (err) {
      throw mapDatabaseFailure(err, "Không thể tải danh sách giao dịch thanh toán.");
    }
  }

  /**
   * Danh sách các trường hợp đối soát cần giải quyết.
   */
  static async listDiscrepancies(db, options = {}) {
    try {
      return await PaymentEventsRepository.listReconciliationLogs(db, options);
    } catch (err) {
      throw mapDatabaseFailure(err, "Không thể tải danh sách nhật ký đối soát.");
    }
  }

  /**
   * Giải quyết một mục đối soát bất thường một cách nguyên tử (chỉ khi đang ở trạng thái pending).
   *
   * @param {D1Database} db
   * @param {string} id
   * @param {Object} input
   * @returns {Promise<Object>}
   */
  static async resolveDiscrepancy(db, id, { resolvedBy, resolutionNote, status = "resolved" }) {
    if (!resolvedBy) {
      throw new ValidationError("Thiếu thông tin quản trị viên xử lý đối soát.");
    }
    if (!resolutionNote || resolutionNote.trim().length < 5) {
      throw new ValidationError("Vui lòng nhập ghi chú đối soát tối thiểu 5 ký tự.", { field: "resolutionNote" });
    }
    if (!ALLOWED_RESOLUTION_STATUSES.has(status)) {
      throw new ValidationError("Trạng thái xử lý đối soát không hợp lệ.", { field: "status" });
    }

    const log = await db.prepare("SELECT * FROM payment_reconciliation_logs WHERE id = ?;").bind(id).first();
    if (!log) {
      throw new NotFoundError("Không tìm thấy bản ghi đối soát.");
    }
    if (log.status !== "pending") {
      throw new ConflictError("Bản ghi đối soát này đã được xử lý trước đó.");
    }

    const updated = await PaymentEventsRepository.resolveReconciliationLog(db, id, {
      resolvedBy,
      resolutionNote: resolutionNote.trim(),
      status,
    });
    if (!updated) {
      throw new ConflictError("Bản ghi đối soát vừa được xử lý đồng thời bởi quản trị viên khác.");
    }

    await logAdminAction(db, {
      adminUserId: resolvedBy,
      action: "payment.reconciliation_resolved",
      resourceType: "reconciliation",
      resourceId: id,
      details: {
        issue_type: log.issue_type,
        provider: log.provider,
        resolution_note: resolutionNote.trim(),
        status,
      },
    });

    return updated;
  }
}
