/**
 * Module quản lý các lớp ngoại lệ (Exceptions) chuẩn cho ZevX Store.
 *
 * Định nghĩa mã lỗi và HTTP status code tương ứng, bảo đảm không làm lộ
 * stack trace hoặc chi tiết nội bộ ra client.
 */

export class AppError extends Error {
  /**
   * @param {string} message Thông báo lỗi an toàn cho người dùng
   * @param {number} [status=500] HTTP Status Code
   * @param {string} [code='INTERNAL_ERROR'] Mã lỗi định danh hệ thống
   * @param {any} [details=null] Thông tin chi tiết bổ sung (tùy chọn)
   */
  constructor(message, status = 500, code = "INTERNAL_ERROR", details = null) {
    super(message);
    this.name = this.constructor.name;
    this.status = status;
    this.code = code;
    this.details = details;
    Error.captureStackTrace?.(this, this.constructor);
  }

  get statusCode() {
    return this.status;
  }
}

export class ValidationError extends AppError {
  constructor(message = "Dữ liệu đầu vào không hợp lệ.", details = null) {
    const code = (details && typeof details === "object" && details.code) ? details.code : "VALIDATION_ERROR";
    super(message, 422, code, details);
  }
}

export class NotFoundError extends AppError {
  constructor(message = "Tài nguyên yêu cầu không tồn tại.", code = "NOT_FOUND") {
    super(message, 404, code);
  }
}

export class UnauthorizedError extends AppError {
  constructor(message = "Yêu cầu đăng nhập để tiếp tục.", code = "UNAUTHORIZED") {
    super(message, 401, code);
  }
}

export class ForbiddenError extends AppError {
  constructor(message = "Bạn không có quyền thực hiện hành động này.", code = "FORBIDDEN") {
    super(message, 403, code);
  }
}

export class ConflictError extends AppError {
  constructor(message = "Dữ liệu đã tồn tại hoặc xảy ra xung đột.", code = "CONFLICT") {
    super(message, 409, code);
  }
}

export class TooManyRequestsError extends AppError {
  constructor(
    message = "Quá nhiều yêu cầu. Vui lòng thử lại sau.",
    code = "TOO_MANY_REQUESTS",
    details = null,
    meta = null
  ) {
    super(message, 429, code, details);
    const rawRetry = meta?.retryAfterSeconds ?? details?.retryAfterSeconds;
    const retryAfterSeconds = Number.isFinite(Number(rawRetry))
      ? Math.max(1, Math.ceil(Number(rawRetry)))
      : null;
    this.retryAfterSeconds = retryAfterSeconds;
    this.rateLimit = meta || null;
  }
}

export class ServiceUnavailableError extends AppError {
  constructor(message = "Dịch vụ tạm thời không khả dụng. Vui lòng thử lại sau.", code = "SERVICE_UNAVAILABLE") {
    super(message, 503, code);
  }
}

export class DatabaseError extends AppError {
  constructor(message = "Lỗi xử lý cơ sở dữ liệu.", code = "DATABASE_ERROR") {
    super(message, 500, code);
  }
}

export class PayloadTooLargeError extends AppError {
  constructor(message = "Dữ liệu yêu cầu vượt quá giới hạn kích thước cho phép.", code = "PAYLOAD_TOO_LARGE") {
    super(message, 413, code);
  }
}

/**
 * Chuẩn hóa lỗi SQLite / D1 thành lỗi 503 an toàn (Fail-Closed), tuyệt đối không làm lộ SQL thô.
 * @param {any} err
 * @param {string} [fallbackMessage]
 * @returns {AppError}
 */
export function mapDatabaseFailure(err, fallbackMessage = "Cơ sở dữ liệu hiện chưa sẵn sàng. Vui lòng thử lại sau.") {
  if (err instanceof AppError) {
    return err;
  }
  const msg = String(err?.message || "");
  if (msg.includes("no such table") || msg.includes("no such column")) {
    return new ServiceUnavailableError(
      "Cấu trúc cơ sở dữ liệu chưa đồng bộ đầy đủ (thiếu migration bắt buộc).",
      "SCHEMA_NOT_READY"
    );
  }
  return new ServiceUnavailableError(fallbackMessage, "DATABASE_UNAVAILABLE");
}
