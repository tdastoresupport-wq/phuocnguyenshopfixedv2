/**
 * Fulfillment Queue Service — Bộ điều phối bàn giao sản phẩm bền vững (Durable Payment Fulfillment Engine).
 *
 * Nguyên tắc kiến trúc:
 * - Tách rời xác nhận thanh toán (`payment_events.completed` / `orders.payment_status = 'paid'`)
 *   khỏi bước thực thi bàn giao (`order_fulfillment_jobs.status = 'completed'`).
 * - Mọi giao dịch hợp lệ luôn ghi nhận fulfillment jobs với trạng thái khởi tạo `'pending'`
 *   trong cùng D1 transaction (`db.batch`) với cập nhật thanh toán.
 * - Processor sử dụng atomic CAS lease (`lease_owner` + `lease_expires_at`), tự động phục hồi
 *   sau khi Worker isolate bị terminate, retry với exponential backoff và chuyển `'dead'` khi quá hạn.
 * - Không bao giờ tự ý bàn giao cho đơn `unpaid`, `cancelled` hoặc `refunded`.
 * - Không bao giờ lưu/trả secret, token hay credential tài khoản game vào `last_error`, log hay Admin API.
 */

import { BlindBoxEngineService } from "./blindbox-engine.service.js";
import { FFBlindBoxEngineService } from "./ff-blindbox-engine.service.js";
import { RewardPoolRepository } from "../db/reward-pool.repository.js";
import { FFBlindboxRepository } from "../db/ff-blindbox.repository.js";
import {
  FulfillmentJobsRepository,
  FULFILLMENT_JOB_TYPES,
} from "../db/fulfillment-jobs.repository.js";
import { generateId } from "../lib/crypto.js";
import { buildAdminAuditStatement } from "../lib/audit.js";
import {
  ConflictError,
  NotFoundError,
  ValidationError,
} from "../lib/errors.js";
import { logStructuredEvent, safeError } from "../lib/logger.js";

const DEFAULT_BASE_BACKOFF_MS = 30_000; // 30 giây
const DEFAULT_MAX_BACKOFF_MS = 1_800_000; // 30 phút
const DEFAULT_LEASE_DURATION_MS = 120_000; // 2 phút
const MAX_ERROR_MESSAGE_LENGTH = 320;

/**
 * Làm sạch thông điệp lỗi trước khi lưu vào D1 (`last_error`) hoặc trả ra Admin API.
 * Loại bỏ stack trace, secret/token, credential tài khoản game và chuỗi ciphertext dài.
 *
 * @param {Error|string|unknown} error
 * @returns {string}
 */
export function sanitizeFulfillmentError(error) {
  let raw = "";
  if (typeof error === "string") {
    raw = error;
  } else if (error && typeof error === "object") {
    raw = String(error.message || error.code || "FULFILLMENT_EXECUTION_FAILED");
  } else {
    raw = "FULFILLMENT_EXECUTION_FAILED";
  }

  // Cắt bỏ stack trace hoặc dòng thứ hai trở đi
  let singleLine = raw.split(/\r?\n/)[0] || "";
  singleLine = singleLine.replace(/\s+at\s+[^\s]+.*$/i, "").trim();

  // Loại bỏ các cặp key=value / JSON key:value nhạy cảm (secret, token, credential, password...)
  singleLine = singleLine
    .replace(
      /("?(?:password|pass|secret|token|api[_-]?key|access_token|authorization|webhook_token|encryption_key|payload_ciphertext|payload_plaintext|account_id|account_key|account_password|account_username|uid|login|credential[s]?)"?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;}\]]+)/gi,
      "$1[REDACTED]"
    )
    .replace(/\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi, "Bearer [REDACTED]")
    .replace(/\bsk_[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]")
    // Cắt/che chuỗi base64/hex dài (nguy cơ chứa token hoặc ciphertext)
    .replace(/\b[A-Za-z0-9+/=_-]{40,}\b/g, "[REDACTED_TOKEN]");

  if (!singleLine) {
    return "FULFILLMENT_EXECUTION_FAILED";
  }
  if (singleLine.length > MAX_ERROR_MESSAGE_LENGTH) {
    return `${singleLine.slice(0, MAX_ERROR_MESSAGE_LENGTH - 3)}...`;
  }
  return singleLine;
}

/**
 * Tính thời gian exponential backoff (ms) dựa trên số lần đã thử (`attempts`).
 * attempt 1 -> base, attempt 2 -> 2*base, attempt 3 -> 4*base... giới hạn bởi `maxBackoffMs`.
 */
export function calculateBackoffMs(
  attempts,
  {
    baseBackoffMs = DEFAULT_BASE_BACKOFF_MS,
    maxBackoffMs = DEFAULT_MAX_BACKOFF_MS,
  } = {}
) {
  const safeBase = Math.max(0, Number(baseBackoffMs) || 0);
  const safeMax = Math.max(safeBase, Number(maxBackoffMs) || safeBase);
  const exponent = Math.max(0, (Number(attempts) || 1) - 1);
  return Math.min(safeMax, safeBase * 2 ** exponent);
}

/**
 * Chuẩn hóa đối tượng job sang DTO an toàn cho Admin API (không trả secret/credential).
 */
export function toSafeAdminJobProjection(job) {
  if (!job) return null;
  let parsedSummary = null;
  if (job.result_summary_json) {
    try {
      parsedSummary = JSON.parse(job.result_summary_json);
    } catch {
      parsedSummary = null;
    }
  }

  return {
    id: job.id,
    orderId: job.order_id,
    orderCode: job.order_code || null,
    paymentStatus: job.payment_status || null,
    orderStatus: job.order_status || null,
    paymentMethod: job.payment_method || null,
    totalAmount: job.total_amount !== undefined ? Number(job.total_amount) : null,
    paidAt: job.paid_at || null,
    jobType: job.job_type,
    status: job.status,
    attempts: Number(job.attempts || 0),
    maxAttempts: Number(job.max_attempts || 5),
    availableAt: job.available_at || null,
    leaseOwner: job.lease_owner || null,
    leaseExpiresAt: job.lease_expires_at || null,
    lastAttemptAt: job.last_attempt_at || null,
    lastError: job.last_error ? sanitizeFulfillmentError(job.last_error) : null,
    resultSummary: parsedSummary,
    createdAt: job.created_at,
    updatedAt: job.updated_at,
    completedAt: job.completed_at || null,
  };
}

class PermanentFulfillmentBlockError extends Error {
  constructor(message, code = "PERMANENT_FULFILLMENT_BLOCK") {
    super(message);
    this.name = "PermanentFulfillmentBlockError";
    this.code = code;
    this.permanentDead = true;
  }
}

export class FulfillmentQueueService {
  /**
   * Nạp sẵn thông tin giao hàng chuẩn idempotent cho các đơn hàng đã paid:
   * - Copy `product_deliveries.delivery_content` vào `order_items.delivery_content_snapshot` (nếu còn trống và không phải FF Blindbox).
   * - Chuyển `product_key_inventory` và `product_blindbox_items` đang `'reserved'` sang `'delivered'`.
   * - Chuyển `service_orders` từ `'awaiting_payment'` sang `'queued'`.
   */
  static async fulfillStandardDelivery(db, order, now = new Date().toISOString()) {
    const orderItemsRes = await db
      .prepare(
        `SELECT oi.id, oi.product_id, oi.quantity, oi.delivery_content_snapshot,
                p.product_type, p.delivery_mode, p.reward_pool_id,
                COALESCE(fbp.enabled, 0) AS ff_enabled
         FROM order_items oi
         LEFT JOIN products p ON p.id = oi.product_id
         LEFT JOIN ff_blindbox_products fbp ON fbp.product_id = oi.product_id
         WHERE oi.order_id = ?
         ORDER BY oi.created_at ASC, oi.id ASC;`
      )
      .bind(order.id)
      .all();

    const items = orderItemsRes?.results || [];
    const statements = [
      db
        .prepare(
          `UPDATE order_items
           SET delivery_content_snapshot = (
             SELECT pd.delivery_content
             FROM product_deliveries pd
             WHERE pd.product_id = order_items.product_id
           )
           WHERE order_id = ?
             AND delivery_content_snapshot IS NULL
             AND product_id IS NOT NULL
             AND NOT EXISTS (
               SELECT 1 FROM ff_blindbox_products fbp
               WHERE fbp.product_id = order_items.product_id AND fbp.enabled = 1
             )
             AND NOT EXISTS (
               SELECT 1 FROM products p
               WHERE p.id = order_items.product_id
                 AND (p.product_type = 'blind_box' OR p.delivery_mode = 'blindbox_pool')
                 AND (p.reward_pool_id IS NOT NULL OR EXISTS (SELECT 1 FROM product_reward_pools prp WHERE prp.product_id = p.id))
             );`
        )
        .bind(order.id),

      db
        .prepare(
          `UPDATE product_key_inventory
           SET status = 'delivered',
               delivered_at = COALESCE(delivered_at, ?)
           WHERE order_id = ? AND status = 'reserved';`
        )
        .bind(now, order.id),

      db
        .prepare(
          `UPDATE product_blindbox_items
           SET status = 'delivered',
               delivered_at = COALESCE(delivered_at, ?)
           WHERE order_id = ? AND status = 'reserved';`
        )
        .bind(now, order.id),
    ];

    const serviceJobsRes = await db
      .prepare("SELECT id FROM service_orders WHERE order_id = ? AND fulfillment_status = 'awaiting_payment';")
      .bind(order.id)
      .all();

    for (const sJob of serviceJobsRes?.results || []) {
      statements.push(
        db
          .prepare(
            `UPDATE service_orders
             SET fulfillment_status = 'queued',
                 updated_at = ?
             WHERE id = ? AND fulfillment_status = 'awaiting_payment';`
          )
          .bind(now, sJob.id),
        db
          .prepare(
            `INSERT INTO service_job_history (id, job_id, previous_status, new_status, changed_by, changed_by_name, note, is_public, created_at)
             VALUES (?, ?, 'awaiting_payment', 'queued', NULL, 'Hệ thống Fulfillment', 'Đã xác nhận thanh toán và đẩy dịch vụ vào hàng đợi.', 1, ?);`
          )
          .bind(generateId("sjh_"), sJob.id, now)
      );
    }

    await db.batch(statements);

    // Đọc lại số lượng bàn giao sau khi batch hoàn tất (chỉ giữ thống kê đếm an toàn)
    const [keysDeliveredRow, linksDeliveredRow, servicesQueuedRow] = await Promise.all([
      db
        .prepare("SELECT COUNT(*) AS cnt FROM product_key_inventory WHERE order_id = ? AND status = 'delivered';")
        .bind(order.id)
        .first(),
      db
        .prepare("SELECT COUNT(*) AS cnt FROM product_blindbox_items WHERE order_id = ? AND status = 'delivered';")
        .bind(order.id)
        .first(),
      db
        .prepare("SELECT COUNT(*) AS cnt FROM service_orders WHERE order_id = ? AND fulfillment_status != 'awaiting_payment';")
        .bind(order.id)
        .first(),
    ]);

    return {
      itemCount: items.length,
      deliveredKeysCount: Number(keysDeliveredRow?.cnt || 0),
      deliveredLinksCount: Number(linksDeliveredRow?.cnt || 0),
      serviceOrdersActiveCount: Number(servicesQueuedRow?.cnt || 0),
    };
  }

  /**
   * Thực thi handler BlindBox pool và xác minh mọi item BlindBox có gắn pool đều đã ghi nhận `unbox_rewards`.
   */
  static async fulfillBlindboxJob(db, order, { env = null, now = new Date().toISOString() } = {}) {
    const rewards = await BlindBoxEngineService.fulfillOrderBlindBoxes(db, order.id, {
      env,
      userId: order.user_id,
    });

    // Chuyển tiếp các link túi mù legacy đang reserved sang delivered nếu sản phẩm không dùng pool mới
    await db
      .prepare(
        `UPDATE product_blindbox_items
         SET status = 'delivered',
             delivered_at = COALESCE(delivered_at, ?)
         WHERE order_id = ? AND status = 'reserved';`
      )
      .bind(now, order.id)
      .run();

    // Xác minh post-condition: mọi order_item blindbox có liên kết reward pool phải có row trong unbox_rewards
    const itemsRes = await db
      .prepare(
        `SELECT oi.id AS order_item_id, p.*
         FROM order_items oi
         JOIN products p ON p.id = oi.product_id
         WHERE oi.order_id = ?;`
      )
      .bind(order.id)
      .all();

    for (const row of itemsRes?.results || []) {
      const isBlindbox = row.product_type === "blind_box" || row.delivery_mode === "blindbox_pool";
      if (!isBlindbox) continue;

      const poolIds = await BlindBoxEngineService.resolvePoolIdsForProduct(db, row);
      if (poolIds.length === 0) continue;

      const existing = await RewardPoolRepository.getUnboxedRewardByOrderItemId(db, row.order_item_id);
      if (!existing) {
        throw new ConflictError(`Phần thưởng BlindBox cho mục ${row.order_item_id} chưa được ghi nhận hoàn chỉnh.`);
      }
    }

    return {
      rewardsCount: Array.isArray(rewards) ? rewards.length : 0,
    };
  }

  /**
   * Thực thi handler FF BlindBox và xác minh mọi item đủ số lượng trong `ff_blindbox_account_deliveries`.
   */
  static async fulfillFFBlindboxJob(db, order, { env = null } = {}) {
    const deliveries = await FFBlindBoxEngineService.fulfillOrder(db, order.id, {
      env,
      userId: order.user_id,
    });

    const itemsRes = await db
      .prepare(
        `SELECT oi.id AS order_item_id, oi.quantity, COALESCE(fbp.enabled, 0) AS ff_enabled
         FROM order_items oi
         LEFT JOIN ff_blindbox_products fbp ON fbp.product_id = oi.product_id
         WHERE oi.order_id = ?;`
      )
      .bind(order.id)
      .all();

    for (const row of itemsRes?.results || []) {
      if (Number(row.ff_enabled) !== 1) continue;
      const recorded = await FFBlindboxRepository.getDeliveriesByOrderItemId(db, row.order_item_id);
      if (!recorded || recorded.length < Number(row.quantity || 1)) {
        throw new ConflictError(
          `Bàn giao tài khoản Túi Mù FF cho mục ${row.order_item_id} mới đạt ${recorded?.length || 0}/${row.quantity}.`
        );
      }
    }

    return {
      deliveriesCount: Array.isArray(deliveries) ? deliveries.length : 0,
    };
  }

  /**
   * Thực thi một job đơn lẻ (caller phải là bên đã giữ lease hợp lệ).
   * Kiểm tra nghiêm ngặt điều kiện `payment_status = 'paid'` và chưa bị `cancelled`/`refunded`.
   */
  static async executeJob(db, job, { env = null, now = new Date().toISOString() } = {}) {
    const order = await db
      .prepare(
        `SELECT id, order_code, user_id, payment_status, order_status, payment_method, total_amount, paid_at
         FROM orders
         WHERE id = ?;`
      )
      .bind(job.order_id)
      .first();

    if (!order) {
      throw new PermanentFulfillmentBlockError(
        "ORDER_NOT_FOUND: Đơn hàng không còn tồn tại trong cơ sở dữ liệu.",
        "ORDER_NOT_FOUND"
      );
    }

    if (order.order_status === "cancelled" || order.order_status === "refunded" || order.payment_status === "refunded") {
      throw new PermanentFulfillmentBlockError(
        `ORDER_TERMINATED: Đơn hàng ở trạng thái '${order.order_status}/${order.payment_status}', từ chối bàn giao.`,
        "ORDER_TERMINATED"
      );
    }

    if (order.payment_status !== "paid") {
      throw new PermanentFulfillmentBlockError(
        `ORDER_UNPAID: Đơn hàng chưa thanh toán ('${order.payment_status || "unpaid"}'), từ chối bàn giao tự động.`,
        "ORDER_UNPAID"
      );
    }

    if (job.job_type === FULFILLMENT_JOB_TYPES.BLINDBOX_REWARD) {
      return await this.fulfillBlindboxJob(db, order, { env, now });
    }

    if (job.job_type === FULFILLMENT_JOB_TYPES.FF_BLINDBOX_DELIVERY) {
      return await this.fulfillFFBlindboxJob(db, order, { env });
    }

    if (job.job_type === FULFILLMENT_JOB_TYPES.STANDARD_DELIVERY) {
      return await this.fulfillStandardDelivery(db, order, now);
    }

    if (job.job_type === FULFILLMENT_JOB_TYPES.ORDER_FULFILLMENT) {
      const standardSummary = await this.fulfillStandardDelivery(db, order, now);
      const blindboxSummary = await this.fulfillBlindboxJob(db, order, { env, now });
      const ffSummary = await this.fulfillFFBlindboxJob(db, order, { env });
      return {
        standard: standardSummary,
        blindbox: blindboxSummary,
        ffBlindbox: ffSummary,
      };
    }

    throw new PermanentFulfillmentBlockError(
      `UNSUPPORTED_JOB_TYPE: Loại tác vụ '${job.job_type}' không hợp lệ.`,
      "UNSUPPORTED_JOB_TYPE"
    );
  }

  /**
   * Thực thi job đã claim và cập nhật kết quả (`completed`, `retry`, hoặc `dead`) bằng CAS `lease_owner`.
   */
  static async processClaimedJob(
    db,
    claimedJob,
    {
      env = null,
      baseBackoffMs = DEFAULT_BASE_BACKOFF_MS,
      maxBackoffMs = DEFAULT_MAX_BACKOFF_MS,
      now = null,
    } = {}
  ) {
    const execNow = typeof now === "string" && now ? now : new Date().toISOString();

    try {
      const summary = await this.executeJob(db, claimedJob, { env, now: execNow });
      const completeNow = typeof now === "string" && now ? now : new Date().toISOString();

      const updated = await FulfillmentJobsRepository.markCompleted(db, claimedJob.id, {
        leaseOwner: claimedJob.lease_owner,
        resultSummary: summary,
        now: completeNow,
      });

      if (!updated) {
        return {
          jobId: claimedJob.id,
          orderId: claimedJob.order_id,
          jobType: claimedJob.job_type,
          outcome: "lease_lost",
          summary,
        };
      }

      return {
        jobId: claimedJob.id,
        orderId: claimedJob.order_id,
        jobType: claimedJob.job_type,
        outcome: "completed",
        job: toSafeAdminJobProjection(updated),
      };
    } catch (err) {
      const failNow = typeof now === "string" && now ? now : new Date().toISOString();
      const sanitizedError = sanitizeFulfillmentError(err);
      const attempts = Number(claimedJob.attempts || 1);
      const maxAttempts = Number(claimedJob.max_attempts || 5);
      const isPermanent = Boolean(err?.permanentDead) || attempts >= maxAttempts;

      const backoffMs = isPermanent
        ? 0
        : calculateBackoffMs(attempts, { baseBackoffMs, maxBackoffMs });
      const nextAvailableAt = new Date(Date.parse(failNow) + backoffMs).toISOString();
      const nextStatus = isPermanent ? "dead" : "retry";

      const failedRow = await FulfillmentJobsRepository.markFailed(db, claimedJob.id, {
        leaseOwner: claimedJob.lease_owner,
        nextStatus,
        nextAvailableAt,
        sanitizedError,
        now: failNow,
      });

      safeError("ZevX Fulfillment", `Job ${claimedJob.id} (${claimedJob.job_type}) ${nextStatus}:`, sanitizedError);

      if (!failedRow) {
        return {
          jobId: claimedJob.id,
          orderId: claimedJob.order_id,
          jobType: claimedJob.job_type,
          outcome: "lease_lost",
          error: sanitizedError,
        };
      }

      return {
        jobId: claimedJob.id,
        orderId: claimedJob.order_id,
        jobType: claimedJob.job_type,
        outcome: nextStatus,
        error: sanitizedError,
        job: toSafeAdminJobProjection(failedRow),
      };
    }
  }

  /**
   * Claim và xử lý các job đến hạn với giới hạn batch & thời gian thực thi.
   * An toàn khi nhiều Worker isolate chạy đồng thời nhờ CAS lease locking.
   */
  static async processDueJobs(
    db,
    {
      env = null,
      orderId = null,
      jobTypes = null,
      limit = 20,
      maxRuntimeMs = 12_000,
      leaseDurationMs = DEFAULT_LEASE_DURATION_MS,
      baseBackoffMs = DEFAULT_BASE_BACKOFF_MS,
      maxBackoffMs = DEFAULT_MAX_BACKOFF_MS,
      owner = "worker",
      leaseOwner: explicitLeaseOwner = null,
      now = null,
    } = {}
  ) {
    const startedAtMs = Date.now();
    const safeLimit = Math.min(50, Math.max(1, Number(limit) || 20));
    const safeMaxRuntime = Math.min(25_000, Math.max(500, Number(maxRuntimeMs) || 12_000));
    const safeLeaseDuration = Math.max(5_000, Number(leaseDurationMs) || DEFAULT_LEASE_DURATION_MS);
    const leaseOwner = explicitLeaseOwner || `${owner}_${generateId("l")}`;
    const scanNow = typeof now === "string" && now ? now : new Date().toISOString();

    // 1. Dọn các job bị kẹt lease nhưng đã chạm ngưỡng max_attempts sang 'dead'
    const deadLetteredExpired = await FulfillmentJobsRepository.deadLetterExpiredMaxAttemptJobs(db, {
      now: scanNow,
    });

    // 2. Nạp danh sách candidate ID đang đến hạn hoặc đã hết hạn lease
    const candidateIds = await FulfillmentJobsRepository.findDueCandidateIds(db, {
      now: scanNow,
      orderId,
      jobTypes,
      limit: safeLimit,
    });

    const stats = {
      leaseOwner,
      deadLetteredExpired,
      candidatesFound: candidateIds.length,
      claimedCount: 0,
      completedCount: 0,
      retriedCount: 0,
      deadLetteredCount: 0,
      skippedContention: 0,
      stoppedByTimeBudget: false,
      results: [],
    };

    for (const candidateId of candidateIds) {
      if (Date.now() - startedAtMs >= safeMaxRuntime) {
        stats.stoppedByTimeBudget = true;
        break;
      }

      const attemptNow = typeof now === "string" && now ? now : new Date().toISOString();
      const leaseExpiresAt = new Date(Date.parse(attemptNow) + safeLeaseDuration).toISOString();

      const claimed = await FulfillmentJobsRepository.claimJobById(db, candidateId, {
        leaseOwner,
        leaseExpiresAt,
        now: attemptNow,
      });

      if (!claimed) {
        stats.skippedContention += 1;
        continue;
      }

      stats.claimedCount += 1;
      const result = await this.processClaimedJob(db, claimed, {
        env,
        baseBackoffMs,
        maxBackoffMs,
        now,
      });
      stats.results.push(result);

      if (result.outcome === "completed") {
        stats.completedCount += 1;
      } else if (result.outcome === "retry") {
        stats.retriedCount += 1;
      } else if (result.outcome === "dead") {
        stats.deadLetteredCount += 1;
      }
    }

    return stats;
  }

  /**
   * Xử lý ngay các job của một đơn hàng cụ thể (gọi inline sau commit thanh toán hoặc read-repair).
   * Tự động bảo đảm job tồn tại nếu đơn đã paid và chưa có job.
   */
  static async processOrderJobs(
    db,
    orderId,
    {
      env = null,
      owner = "order_inline",
      ensureIfPaid = true,
      limit = 10,
      maxRuntimeMs = 8_000,
      baseBackoffMs = DEFAULT_BASE_BACKOFF_MS,
      maxBackoffMs = DEFAULT_MAX_BACKOFF_MS,
      now = null,
    } = {}
  ) {
    if (!orderId) {
      return { skipped: true, reason: "MISSING_ORDER_ID" };
    }

    if (ensureIfPaid) {
      const order = await db
        .prepare("SELECT id, payment_status, order_status FROM orders WHERE id = ?;")
        .bind(orderId)
        .first();
      if (!order || order.payment_status !== "paid" || order.order_status === "cancelled" || order.order_status === "refunded") {
        return { skipped: true, reason: "ORDER_NOT_ELIGIBLE" };
      }
      const existing = await FulfillmentJobsRepository.listByOrderId(db, orderId);
      if (existing.length === 0) {
        await FulfillmentJobsRepository.ensureJobsForOrder(db, orderId, {
          now: typeof now === "string" && now ? now : new Date().toISOString(),
        });
      } else {
        const hasOpenJob = existing.some(
          (job) => job.status !== "completed" && job.status !== "dead"
        );
        if (!hasOpenJob) {
          return { skipped: true, reason: "ALL_TERMINAL" };
        }
      }
    }

    return await this.processDueJobs(db, {
      env,
      orderId,
      owner,
      limit,
      maxRuntimeMs,
      baseBackoffMs,
      maxBackoffMs,
      now,
    });
  }

  /**
   * Rà soát các đơn hàng đã `paid` nhưng chưa có fulfillment job (reconciliation).
   */
  static async reconcilePaidOrdersWithoutJobs(
    db,
    { limit = 25, now = new Date().toISOString() } = {}
  ) {
    const missingOrders = await FulfillmentJobsRepository.findPaidOrdersMissingJobs(db, { limit });
    const repairedOrderIds = [];
    let jobsCreated = 0;

    for (const order of missingOrders) {
      try {
        const before = await FulfillmentJobsRepository.listByOrderId(db, order.id);
        const after = await FulfillmentJobsRepository.ensureJobsForOrder(db, order.id, { now });
        const delta = Math.max(0, after.length - before.length);
        if (delta > 0) {
          jobsCreated += delta;
          repairedOrderIds.push(order.id);
        }
      } catch (err) {
        safeError("ZevX Fulfillment Reconcile", `Failed creating jobs for order ${order.id}:`, sanitizeFulfillmentError(err));
      }
    }

    return {
      scannedCount: missingOrders.length,
      repairedOrdersCount: repairedOrderIds.length,
      repairedOrderIds,
      jobsCreated,
    };
  }

  /**
   * Chu trình định kỳ đầy đủ (dùng cho Cron 5 phút và Admin manual sweep):
   * 1) Khôi phục đơn paid bị thiếu job
   * 2) Xử lý các job đến hạn / hết lease
   */
  static async reconcileAndProcessDueJobs(
    db,
    {
      env = null,
      reconcileLimit = 25,
      limit = 25,
      maxRuntimeMs = 12_000,
      leaseDurationMs = DEFAULT_LEASE_DURATION_MS,
      baseBackoffMs = DEFAULT_BASE_BACKOFF_MS,
      maxBackoffMs = DEFAULT_MAX_BACKOFF_MS,
      owner = "cron_scheduled",
      now = null,
    } = {}
  ) {
    const effectiveNow = typeof now === "string" && now ? now : new Date().toISOString();
    const reconcile = await this.reconcilePaidOrdersWithoutJobs(db, {
      limit: reconcileLimit,
      now: effectiveNow,
    });
    const process = await this.processDueJobs(db, {
      env,
      limit,
      maxRuntimeMs,
      leaseDurationMs,
      baseBackoffMs,
      maxBackoffMs,
      owner,
      now,
    });

    return {
      reconcile,
      process,
    };
  }

  // =========================================================================
  // ADMIN OBSERVABILITY & MANUAL RECOVERY CONTROLS
  // =========================================================================

  static async listJobsForAdmin(db, options = {}) {
    const [listResult, summary] = await Promise.all([
      FulfillmentJobsRepository.listJobs(db, options),
      FulfillmentJobsRepository.getQueueSummary(db),
    ]);

    return {
      ...listResult,
      items: (listResult.items || []).map(toSafeAdminJobProjection),
      summary,
    };
  }

  static async getJobDetailForAdmin(db, jobId) {
    if (!jobId) {
      throw new ValidationError("Thiếu ID tác vụ bàn giao.");
    }
    const job = await FulfillmentJobsRepository.findById(db, jobId);
    if (!job) {
      throw new NotFoundError("Không tìm thấy tác vụ bàn giao.");
    }
    const siblingJobs = await FulfillmentJobsRepository.listByOrderId(db, job.order_id);
    return {
      job: toSafeAdminJobProjection(job),
      orderJobs: siblingJobs.map(toSafeAdminJobProjection),
    };
  }

  static async retryJobByAdmin(
    db,
    jobId,
    { env = null, adminUserId = null, executeImmediately = true } = {}
  ) {
    if (!jobId) {
      throw new ValidationError("Thiếu ID tác vụ bàn giao.");
    }

    const existing = await FulfillmentJobsRepository.findById(db, jobId);
    if (!existing) {
      throw new NotFoundError("Không tìm thấy tác vụ bàn giao.");
    }

    if (existing.status === "completed") {
      throw new ConflictError("Tác vụ này đã hoàn tất trước đó, không thể chạy lại.");
    }

    if (existing.order_status === "cancelled" || existing.order_status === "refunded" || existing.payment_status === "refunded") {
      throw new ConflictError("Không thể chạy lại bàn giao cho đơn hàng đã hủy hoặc đã hoàn tiền.");
    }

    if (existing.payment_status !== "paid") {
      throw new ConflictError("Chỉ được phép chạy lại tác vụ cho đơn hàng đã thanh toán thành công.");
    }

    const now = new Date().toISOString();
    const resetJob = await FulfillmentJobsRepository.resetJobForManualRetry(db, jobId, { now });
    if (!resetJob) {
      throw new ConflictError("Tác vụ đang được xử lý bởi worker khác và chưa hết hạn lease.");
    }

    const builtAudit = buildAdminAuditStatement(db, {
      adminUserId,
      action: "fulfillment_job.manual_retry",
      resourceType: "fulfillment_job",
      resourceId: jobId,
      details: {
        order_id: existing.order_id,
        order_code: existing.order_code,
        job_type: existing.job_type,
        previous_status: existing.status,
      },
    });
    if (builtAudit?.statement) {
      await builtAudit.statement.run().catch(() => {});
    }

    let execution = null;
    if (executeImmediately) {
      execution = await this.processOrderJobs(db, existing.order_id, {
        env,
        owner: "admin_manual_retry",
        ensureIfPaid: false,
      });
    }

    const refreshed = await FulfillmentJobsRepository.findById(db, jobId);
    return {
      job: toSafeAdminJobProjection(refreshed || resetJob),
      execution,
    };
  }

  static async runSweepByAdmin(
    db,
    { env = null, adminUserId = null, limit = 25, reconcile = true } = {}
  ) {
    const summary = reconcile
      ? await this.reconcileAndProcessDueJobs(db, {
          env,
          limit,
          reconcileLimit: limit,
          owner: "admin_manual_sweep",
        })
      : {
          reconcile: null,
          process: await this.processDueJobs(db, {
            env,
            limit,
            owner: "admin_manual_sweep",
          }),
        };

    const builtAudit = buildAdminAuditStatement(db, {
      adminUserId,
      action: "fulfillment_queue.manual_sweep",
      resourceType: "fulfillment_queue",
      resourceId: "global",
      details: {
        reconciled_orders: summary.reconcile?.repairedOrdersCount || 0,
        claimed_count: summary.process?.claimedCount || 0,
        completed_count: summary.process?.completedCount || 0,
        retried_count: summary.process?.retriedCount || 0,
        dead_count: summary.process?.deadLetteredCount || 0,
      },
    });
    if (builtAudit?.statement) {
      await builtAudit.statement.run().catch(() => {});
    }

    logStructuredEvent("info", "ZevX Admin Fulfillment Sweep", {
      adminUserId,
      claimedCount: summary.process?.claimedCount || 0,
      completedCount: summary.process?.completedCount || 0,
    });

    return summary;
  }
}
