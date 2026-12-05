/**
 * Service Quản trị Đơn Dịch Vụ Cày Thuê cho Admin (Admin Service Orders Service)
 *
 * Tiêu chuẩn bất biến:
 * - Tách biệt độc lập giữa Payment Status và Fulfillment Status, nhưng KHÔNG cho phép bắt đầu thực thi/hoàn thành
 *   các đơn dịch vụ chưa được thanh toán (`payment_status != 'paid'`).
 * - Các trạng thái kết thúc (`completed`, `cancelled`) là bất biến và tự động giải phóng hàng đợi `services.current_queue`.
 * - Mọi chuyển dịch trạng thái, phân công nhân sự, ghi chú đều được lưu vết trong service_job_history và admin_audit_logs.
 */

import { ServiceOrdersRepository, VALID_FULFILLMENT_STATUSES } from "../../db/service-orders.repository.js";
import { logAdminAction } from "../../lib/audit.js";
import { ValidationError, NotFoundError, ConflictError, mapDatabaseFailure } from "../../lib/errors.js";

const EXECUTION_STATUSES_REQUIRING_PAYMENT = new Set([
  "queued",
  "assigned",
  "in_progress",
  "waiting_customer",
  "on_hold",
  "completed",
]);

function resolveActorDisplayName(adminUser) {
  return adminUser?.full_name || adminUser?.username || adminUser?.name || "Quản trị viên";
}

function validateSafeProofUrl(rawUrl) {
  if (rawUrl === undefined || rawUrl === null || rawUrl === "") return rawUrl;
  const clean = String(rawUrl).trim();
  if (!clean) return "";
  if (/^(javascript|data|vbscript|file):/i.test(clean) || clean.startsWith("//") || clean.includes("\\")) {
    throw new ValidationError("Đường dẫn bằng chứng hoàn thành không an toàn.");
  }
  if (/^https?:\/\//i.test(clean) || clean.startsWith("/assets/")) {
    return clean;
  }
  throw new ValidationError("Đường dẫn bằng chứng hoàn thành phải là URL https:// hợp lệ hoặc tệp trong /assets/.");
}

export class AdminServiceOrdersService {
  /**
   * Lấy danh sách nhân sự quản trị thật sự có thể nhận phân công việc.
   */
  static async listPersonnel(db) {
    try {
      const rows = await db.prepare(
        "SELECT id, username, full_name, email, role FROM users WHERE role IN ('admin', 'super_admin') AND status = 'active' ORDER BY role DESC, full_name ASC;"
      ).all();
      return rows?.results || [];
    } catch (err) {
      throw mapDatabaseFailure(err, "Tải danh sách nhân sự");
    }
  }

  /**
   * Danh sách đơn dịch vụ cày thuê có phân trang và bộ lọc
   */
  static async listServiceOrders(db, options = {}, env = null) {
    try {
      return await ServiceOrdersRepository.findMany(db, options, env || options?.env || null);
    } catch (err) {
      throw mapDatabaseFailure(err, "Tải danh sách đơn dịch vụ");
    }
  }

  /**
   * Xem chi tiết một công việc cày thuê kèm toàn bộ lịch sử và form data
   */
  static async getServiceJobDetail(db, jobId, env = null) {
    const job = await ServiceOrdersRepository.findById(db, jobId, env);
    if (!job) {
      throw new NotFoundError("Không tìm thấy đơn dịch vụ.");
    }
    return job;
  }

  /**
   * Cập nhật trạng thái hoàn thành/tiến độ thực hiện dịch vụ
   */
  static async updateFulfillmentStatus(db, {
    jobId,
    newStatus,
    note = "",
    isPublic = 1,
    adminUser,
    request,
    env = null,
  }) {
    if (!VALID_FULFILLMENT_STATUSES.includes(newStatus)) {
      throw new ValidationError(`Trạng thái dịch vụ '${newStatus}' không hợp lệ.`);
    }

    const currentJob = await ServiceOrdersRepository.findById(db, jobId, env);
    if (!currentJob) {
      throw new NotFoundError("Không tìm thấy đơn dịch vụ cần cập nhật.");
    }

    const previousStatus = currentJob.fulfillment_status;

    if (previousStatus === newStatus && !note) {
      return currentJob;
    }

    // Trạng thái kết thúc (completed / cancelled) không thể lùi ngược
    if (["completed", "cancelled"].includes(previousStatus) && previousStatus !== newStatus) {
      throw new ConflictError(
        `Đơn dịch vụ đã ở trạng thái kết thúc ('${previousStatus}'), không thể chuyển sang '${newStatus}'.`
      );
    }

    // Chặn thực thi dịch vụ khi đơn hàng gốc chưa được thanh toán
    if (EXECUTION_STATUSES_REQUIRING_PAYMENT.has(newStatus) && currentJob.payment_status !== "paid") {
      throw new ConflictError(
        `Không thể chuyển đơn dịch vụ sang '${newStatus}' khi đơn hàng chưa được xác nhận thanh toán (payment_status = '${currentJob.payment_status}').`
      );
    }

    const actorName = resolveActorDisplayName(adminUser);

    let updated;
    try {
      updated = await ServiceOrdersRepository.updateFulfillmentStatus(db, {
        jobId,
        newStatus,
        changedBy: adminUser?.id || null,
        changedByName: actorName,
        note: note || `Chuyển trạng thái từ ${previousStatus} sang ${newStatus}`,
        isPublic: Boolean(isPublic),
        env,
      });
    } catch (err) {
      const msg = String(err?.message || "");
      if (msg.includes("NOT NULL constraint failed: service_orders.fulfillment_status")) {
        throw new ConflictError("Trạng thái đơn dịch vụ vừa được thay đổi bởi một thao tác đồng thời khác.");
      }
      throw mapDatabaseFailure(err, "Cập nhật trạng thái đơn dịch vụ");
    }

    await logAdminAction(db, {
      adminUserId: adminUser?.id,
      action: "service_job.status_update",
      resourceType: "service_order",
      resourceId: jobId,
      details: {
        order_code: currentJob.order_code,
        previous_status: previousStatus,
        new_status: newStatus,
        note,
        is_public: isPublic,
      },
      request,
    });

    return updated;
  }

  /**
   * Phân công nhân sự thực hiện đơn dịch vụ
   */
  static async assignPersonnel(db, {
    jobId,
    serviceOrderId,
    userId,
    assignedToUserId,
    userName,
    adminUser,
    adminUserId,
    adminNotes,
    request,
    env = null,
  }) {
    const effectiveJobId = jobId || serviceOrderId;
    if (!effectiveJobId) {
      throw new ValidationError("Thiếu ID đơn dịch vụ.");
    }

    const currentJob = await ServiceOrdersRepository.findById(db, effectiveJobId, env);
    if (!currentJob) {
      throw new NotFoundError("Không tìm thấy đơn dịch vụ.");
    }

    if (["completed", "cancelled"].includes(currentJob.fulfillment_status)) {
      throw new ConflictError("Không thể phân công hoặc đổi nhân sự cho đơn hàng đã hoàn tất hoặc đã hủy.");
    }

    const effectiveAdminId = adminUserId || adminUser?.id || null;
    const actorName = resolveActorDisplayName(adminUser);
    let targetUserId = userId || assignedToUserId;
    let targetUserName = userName;

    if (!targetUserId || targetUserId === "__UNASSIGN__") {
      targetUserId = null;
      targetUserName = null;
    } else {
      const staff = await db
        .prepare(
          "SELECT id, username, full_name, role, status FROM users WHERE id = ? AND role IN ('admin', 'staff', 'super_admin') AND status = 'active';"
        )
        .bind(targetUserId)
        .first();

      if (!staff) {
        throw new ValidationError("Nhân sự được chỉ định không hợp lệ hoặc không có quyền thực hiện đơn.");
      }
      targetUserName = targetUserName || staff.full_name || staff.username;
    }

    await ServiceOrdersRepository.assignJob(db, {
      jobId: effectiveJobId,
      userId: targetUserId,
      userName: targetUserName,
      adminUserId: effectiveAdminId,
      adminUserName: actorName,
      env,
    });

    // Chỉ tự động chuyển từ queued -> assigned khi đơn hàng đã thanh toán
    if (targetUserId && currentJob.fulfillment_status === "queued" && currentJob.payment_status === "paid") {
      await ServiceOrdersRepository.updateFulfillmentStatus(db, {
        jobId: effectiveJobId,
        newStatus: "assigned",
        changedBy: effectiveAdminId,
        changedByName: actorName,
        note: `Đã phân công cho ${targetUserName}.`,
        isPublic: 1,
        env,
      });
    }

    await logAdminAction(db, {
      adminUserId: effectiveAdminId,
      action: "service_order.assign_personnel",
      resourceType: "service_order",
      resourceId: effectiveJobId,
      details: {
        order_code: currentJob.order_code,
        assigned_to_user_id: targetUserId,
        assigned_to_name: targetUserName,
        admin_notes: adminNotes || null,
      },
      request,
    });

    return await ServiceOrdersRepository.findById(db, effectiveJobId, env);
  }

  /**
   * Cập nhật ghi chú nội bộ, ghi chú cho khách, link bằng chứng và thời gian ước tính
   */
  static async updateJobNotes(db, {
    jobId,
    internalNotes,
    publicNotes,
    completionProofUrl,
    estimatedCompletionTime,
    adminUser,
    request,
    env = null,
  }) {
    const currentJob = await ServiceOrdersRepository.findById(db, jobId, env);
    if (!currentJob) {
      throw new NotFoundError("Không tìm thấy đơn dịch vụ.");
    }

    const validatedProofUrl = completionProofUrl !== undefined
      ? validateSafeProofUrl(completionProofUrl)
      : undefined;

    const updated = await ServiceOrdersRepository.updateNotes(db, {
      jobId,
      internalNotes,
      publicNotes,
      completionProofUrl: validatedProofUrl,
      estimatedCompletionTime,
      env,
    });

    if (publicNotes && publicNotes !== currentJob.public_notes) {
      await ServiceOrdersRepository.addHistory(db, {
        job_id: jobId,
        previous_status: currentJob.fulfillment_status,
        new_status: currentJob.fulfillment_status,
        changed_by: adminUser?.id,
        changed_by_name: resolveActorDisplayName(adminUser),
        note: `Ghi chú cho khách: ${publicNotes}`,
        is_public: 1,
      });
    }

    await logAdminAction(db, {
      adminUserId: adminUser?.id,
      action: "service_job.notes_update",
      resourceType: "service_order",
      resourceId: jobId,
      details: {
        order_code: currentJob.order_code,
        updated_internal_notes: internalNotes !== undefined,
        updated_public_notes: publicNotes !== undefined,
        updated_completion_proof: completionProofUrl !== undefined,
        updated_estimated_time: estimatedCompletionTime !== undefined,
      },
      request,
    });

    return updated;
  }

  /**
   * Thống kê KPI tiến độ đơn cày thuê
   */
  static async getServiceStats(db) {
    try {
      return await ServiceOrdersRepository.getStats(db);
    } catch (err) {
      throw mapDatabaseFailure(err, "Tải thống kê đơn dịch vụ");
    }
  }
}
