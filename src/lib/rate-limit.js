/**
 * Module quản lý Giới Hạn Tần Suất (Persistent Rate Limiting) trên Cloudflare D1.
 *
 * Lưu trữ trạng thái bền vững trong bảng `rate_limits`, không phụ thuộc vào bộ nhớ
 * in-memory của từng Worker isolate, đảm bảo an toàn cho các tác vụ nhạy cảm:
 * - Đăng nhập (Login: theo IP + định danh)
 * - Đăng ký (Register)
 * - Đổi mật khẩu (Password Change)
 * - Quản lý phiên (Session Operations)
 * - Đặt hàng & Thanh toán (Checkout / Payment Status / Order Lookup)
 * - Nạp tiền ví & Webhook (Wallet Top-up / Webhooks)
 */

import { TooManyRequestsError, ServiceUnavailableError } from "./errors.js";
import { logStructuredEvent } from "./logger.js";
import { generateId, sha256 } from "./crypto.js";
import { canonicalizeIp } from "./ip-utils.js";

const MAX_RAW_RATE_LIMIT_KEY_LENGTH = 120;

async function buildRateLimitStorageKey(action, key) {
  const normalizedAction = String(action || "").trim();
  const normalizedKey = String(key ?? "").trim();
  if (!normalizedAction || !normalizedKey) {
    throw new ServiceUnavailableError(
      "Thiếu thông tin định danh kiểm soát tần suất.",
      "RATE_LIMIT_UNAVAILABLE"
    );
  }

  if (normalizedKey.length <= MAX_RAW_RATE_LIMIT_KEY_LENGTH) {
    return `rl:${normalizedAction}:${normalizedKey}`;
  }

  const digest = await sha256(normalizedKey);
  return `rl:${normalizedAction}:h:${digest}`;
}

let pruneCounter = 0;

/**
 * Trích xuất & chuẩn hóa định danh IP từ header `CF-Connecting-IP` do Cloudflare Edge gán.
 * Không fallback sang `X-Forwarded-For` trong mọi môi trường để chống giả mạo IP bypass rate limit.
 * @param {Request} request
 * @param {Record<string, any>} [_env]
 * @returns {string}
 */
export function getClientIp(request, _env = null) {
  const rawCfIp = request?.headers?.get("CF-Connecting-IP") || request?.headers?.get("cf-connecting-ip");
  if (typeof rawCfIp === "string" && rawCfIp.trim()) {
    const parsed = canonicalizeIp(rawCfIp);
    if (parsed) return parsed.canonical;
  }

  return "edge-unverified-ip";
}

/**
 * Kiểm tra và ghi nhận tần suất request một cách nguyên tử (Atomic UPSERT).
 * Ném TooManyRequestsError nếu vượt ngưỡng.
 *
 * @param {D1Database} db
 * @param {Object} options
 * @param {string} options.key Khóa định danh (ví dụ: IP hoặc user ID)
 * @param {string} options.action Tên hành động (vd: "login", "register", "change_password")
 * @param {number} [options.maxRequests=10] Số request tối đa trong cửa sổ thời gian
 * @param {number} [options.windowSeconds=60] Độ dài cửa sổ thời gian (giây)
 * @param {boolean} [options.failClosed=false] Nếu true, từ chối an toàn khi lỗi bảng/D1
 * @throws {TooManyRequestsError}
 */
export async function checkRateLimit(
  db,
  { key, action, maxRequests = 10, windowSeconds = 60, failClosed = false, correlationId = null }
) {
  const effectiveCorrelationId = correlationId || generateId("req_");
  if (!db || !key || !action) {
    if (failClosed) {
      logStructuredEvent("error", "RateLimit", {
        correlationId: effectiveCorrelationId,
        action: action || null,
        message: "Missing DB/key/action in checkRateLimit (fail-closed)",
      });
      throw new ServiceUnavailableError(
        "Hệ thống kiểm soát tần suất tạm thời gián đoạn. Vui lòng thử lại sau.",
        "RATE_LIMIT_UNAVAILABLE"
      );
    }
    return;
  }

  const storageKey = await buildRateLimitStorageKey(action, key);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const newExpiresAt = new Date(nowMs + windowSeconds * 1000).toISOString();

  try {
    pruneCounter = (pruneCounter + 1) % 50;
    if (pruneCounter === 0) {
      await db
        .prepare(
          `DELETE FROM rate_limits
           WHERE key IN (
             SELECT key FROM rate_limits
             WHERE expires_at <= ?
             ORDER BY expires_at ASC
             LIMIT 250
           );`
        )
        .bind(nowIso)
        .run()
        .catch(() => {});
    }

    // Lưu ý quan trọng: So sánh trực tiếp chuỗi ISO-8601 UTC (`? < expires_at`) thay vì `datetime('now')`
    // để tránh lỗi so sánh ký tự ' ' (0x20) < 'T' (0x54) làm treo khóa 24h trong SQLite.
    const sql = `
      INSERT INTO rate_limits (key, action, count, first_request_at, last_request_at, expires_at)
      VALUES (?, ?, 1, ?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET
        count = CASE 
          WHEN ? < rate_limits.expires_at THEN rate_limits.count + 1 
          ELSE 1 
        END,
        first_request_at = CASE 
          WHEN ? < rate_limits.expires_at THEN rate_limits.first_request_at 
          ELSE excluded.first_request_at 
        END,
        last_request_at = excluded.last_request_at,
        expires_at = CASE 
          WHEN ? < rate_limits.expires_at THEN rate_limits.expires_at 
          ELSE excluded.expires_at 
        END
      RETURNING count, expires_at;
    `;

    const result = await db
      .prepare(sql)
      .bind(
        storageKey,
        action,
        nowIso,
        nowIso,
        newExpiresAt,
        nowIso,
        nowIso,
        nowIso
      )
      .first();

    if (result && result.count > maxRequests) {
      const expiresAtMs = Date.parse(result.expires_at) || (nowMs + windowSeconds * 1000);
      const remainingSec = Math.max(1, Math.ceil((expiresAtMs - nowMs) / 1000));
      const resetEpoch = Math.ceil(expiresAtMs / 1000);
      throw new TooManyRequestsError(
        `Bạn đã thực hiện thao tác này quá nhiều lần. Vui lòng thử lại sau ${remainingSec} giây.`,
        "TOO_MANY_REQUESTS",
        {
          action,
          retryAfterSeconds: remainingSec,
          limit: maxRequests,
          remaining: 0,
          resetAt: result.expires_at || null,
        },
        {
          action,
          retryAfterSeconds: remainingSec,
          limit: maxRequests,
          remaining: 0,
          resetEpoch,
          resetAt: result.expires_at || null,
        }
      );
    }

    const rowCount = Number(result?.count || 0);
    const okExpiresMs = result?.expires_at ? Date.parse(result.expires_at) : nowMs + windowSeconds * 1000;
    return {
      allowed: true,
      action,
      count: rowCount,
      limit: maxRequests,
      remaining: Math.max(0, maxRequests - rowCount),
      resetEpoch: Math.ceil((Number.isFinite(okExpiresMs) ? okExpiresMs : nowMs + windowSeconds * 1000) / 1000),
      resetAt: result?.expires_at || new Date(nowMs + windowSeconds * 1000).toISOString(),
      retryAfterSeconds: 0,
    };
  } catch (err) {
    if (err instanceof TooManyRequestsError) {
      throw err;
    }
    if (!failClosed && err.message && err.message.includes("no such table: rate_limits")) {
      // Cảnh báo có cấu trúc: bảng rate_limits thiếu migration 0010 → mọi protection fail-open âm thầm.
      try {
        logStructuredEvent("warn", "RateLimit", {
          message: "rate_limits table missing — rate limiting disabled (fail-open)",
          action,
          keyPrefix: String(key).slice(0, 24),
        });
      } catch {}
      return;
    }
    if (failClosed) {
      try {
        logStructuredEvent("error", "RateLimit", {
          correlationId: effectiveCorrelationId,
          action,
          message: "D1 failure in checkRateLimit (fail-closed)",
          error: err?.message || "UNKNOWN_D1_ERROR",
        });
      } catch {}
      throw new ServiceUnavailableError(
        "Hệ thống kiểm soát tần suất tạm thời gián đoạn. Vui lòng thử lại sau.",
        "RATE_LIMIT_UNAVAILABLE"
      );
    }
    throw err;
  }
}

/**
 * Đếm số lần thất bại gần đây của một định danh (chỉ đọc, không tăng bộ đếm).
 * Dùng cho khóa đăng nhập theo tài khoản: FAIL-CLOSED khi D1 lỗi để không tắt bảo vệ âm thầm.
 *
 * @returns {Promise<number>} Số lần thất bại đang còn hiệu lực trong cửa sổ.
 */
export async function countRecentFailures(db, { key, action, correlationId = null }) {
  const effectiveCorrelationId = correlationId || generateId("req_");
  if (!db || !key || !action) {
    try {
      logStructuredEvent("error", "RateLimit", {
        correlationId: effectiveCorrelationId,
        action: action || null,
        message: "Missing DB/key/action in countRecentFailures (fail-closed)",
      });
    } catch {}
    throw new ServiceUnavailableError(
      "Hệ thống kiểm soát tần suất tạm thời gián đoạn. Vui lòng thử lại sau.",
      "RATE_LIMIT_UNAVAILABLE"
    );
  }

  const storageKey = await buildRateLimitStorageKey(action, key);
  const nowIso = new Date().toISOString();
  try {
    const row = await db
      .prepare("SELECT count FROM rate_limits WHERE key = ? AND expires_at > ? LIMIT 1;")
      .bind(storageKey, nowIso)
      .first();
    return Number(row?.count || 0);
  } catch (err) {
    try {
      logStructuredEvent("error", "RateLimit", {
        correlationId: effectiveCorrelationId,
        action,
        message: "D1 failure in countRecentFailures (fail-closed)",
        error: err?.message || "UNKNOWN_D1_ERROR",
      });
    } catch {}
    throw new ServiceUnavailableError(
      "Hệ thống kiểm soát tần suất tạm thời gián đoạn. Vui lòng thử lại sau.",
      "RATE_LIMIT_UNAVAILABLE"
    );
  }
}

/**
 * Ghi nhận MỘT lần thất bại cho định danh (tăng bộ đếm nguyên tử, cửa sổ trượt từ lần thất bại đầu).
 * Fail-closed khi D1 lỗi để không bỏ qua cơ chế chống dò mật khẩu.
 */
export async function recordFailedAttempt(db, { key, action, windowSeconds = 900, correlationId = null }) {
  const effectiveCorrelationId = correlationId || generateId("req_");
  if (!db || !key || !action) {
    try {
      logStructuredEvent("error", "RateLimit", {
        correlationId: effectiveCorrelationId,
        action: action || null,
        message: "Missing DB/key/action in recordFailedAttempt (fail-closed)",
      });
    } catch {}
    throw new ServiceUnavailableError(
      "Hệ thống kiểm soát tần suất tạm thời gián đoạn. Vui lòng thử lại sau.",
      "RATE_LIMIT_UNAVAILABLE"
    );
  }

  return checkRateLimit(db, {
    key,
    action,
    maxRequests: Number.MAX_SAFE_INTEGER,
    windowSeconds,
    failClosed: true,
    correlationId: effectiveCorrelationId,
  });
}

/**
 * Đặt lại bộ đếm thất bại sau khi xác thực hợp lệ.
 */
export async function clearRateLimitCounter(db, { key, action }) {
  if (!db || !key || !action) return;
  try {
    const storageKey = await buildRateLimitStorageKey(action, key);
    await db.prepare("DELETE FROM rate_limits WHERE key = ?;").bind(storageKey).run();
  } catch {
    // Non-fatal cleanup after valid authentication
  }
}
