/**
 * Service xử lý nghiệp vụ Tài khoản, Xác thực & Phân quyền (Authentication & User Service).
 *
 * Áp dụng các tiêu chuẩn an toàn:
 * - PBKDF2 hash mật khẩu có salt.
 * - Chống user enumeration (thông báo lỗi & độ trễ PBKDF2 đồng nhất trước khi kiểm tra trạng thái tài khoản).
 * - Session token ngẫu nhiên độ dài 32 bytes (64 hex), lưu trữ token_hash trong D1.
 * - Xoay vòng phiên (Session rotation) khi đăng nhập và khi đổi mật khẩu.
 * - Cookie HttpOnly, Secure trên HTTPS, SameSite=Lax.
 */

import { UsersRepository } from "../db/users.repository.js";
import { OrdersRepository } from "../db/orders.repository.js";
import {
  hashPassword,
  verifyPassword,
  verifyPasswordDetailed,
  needsRehash,
  generateRandomToken,
  sha256,
  PASSWORD_HASH_LIMITS,
} from "../lib/crypto.js";
import { safeWarn } from "../lib/logger.js";
import {
  isValidEmail,
  normalizeEmail,
  isValidUsername,
  isValidPassword,
  sanitizeString,
} from "../lib/validation.js";
import {
  ValidationError,
  UnauthorizedError,
  ForbiddenError,
  ConflictError,
  NotFoundError,
  TooManyRequestsError,
} from "../lib/errors.js";
import {
  countRecentFailures,
  recordFailedAttempt,
  clearRateLimitCounter,
} from "../lib/rate-limit.js";

const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 ngày
// Khóa đăng nhập theo định danh: tối đa 10 lần sai trong cửa sổ 15 phút trước khi tạm khóa.
const LOGIN_FAILURE_LOCK_THRESHOLD = 10;
const LOGIN_FAILURE_WINDOW_SECONDS = 15 * 60;
const MAX_IDENTIFIER_LENGTH = 160;
const MAX_PASSWORD_LENGTH = 512;

/**
 * PBKDF2-SHA256 v2 (100,000 iterations) dummy hash được chuẩn bị trước từ byte ngẫu nhiên (không thuộc user thật),
 * dùng cố định cho nhánh không tìm thấy user để đảm bảo chi phí PBKDF2 tương đương (1 lượt verify)
 * và không gọi hashPassword mới mỗi lần login.
 */
const DUMMY_TIMING_HASH =
  "pbkdf2-sha256$v2$i=100000,l=32,p=0$e678b7b26351f83eb65dcbea4236096f$5e09cbab2245002f8fdd82ea7f7228b80c2f87529c8d4eed0cbc82265d4a0aa4";

export class UserService {
  /**
   * Tạo chuỗi Cookie thiết lập Session an toàn.
   * @param {string} token Raw token
   * @param {number} [maxAge=SESSION_TTL_SECONDS]
   * @returns {string}
   */
  static buildSessionCookie(token, maxAge = SESSION_TTL_SECONDS) {
    return `zevx_session=${token}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
  }

  /**
   * Tạo chuỗi Cookie xóa Session khi đăng xuất.
   * @returns {string}
   */
  static buildClearSessionCookie() {
    return "zevx_session=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax";
  }

  static async _revokePreviousSession(db, previousToken) {
    if (!previousToken || typeof previousToken !== "string" || previousToken.length > 512) {
      return;
    }
    try {
      const prevHash = await sha256(previousToken);
      const prevSession = await UsersRepository.findSessionWithUser(db, prevHash);
      if (prevSession && !prevSession.revoked_at) {
        await UsersRepository.revokeSession(db, prevSession.session_id);
      }
    } catch {
      // Non-fatal cleanup of stale previous session
    }
  }

  /**
   * Lọc bỏ các thông tin nhạy cảm trước khi trả dữ liệu User cho client.
   * @param {Object} user
   * @returns {Object}
   */
  static sanitizeUser(user) {
    if (!user) return null;
    const { password_hash, token_hash, password_salt, access_token_hash, ...safeUser } = user;
    return safeUser;
  }

  /**
   * Đăng ký tài khoản khách hàng mới.
   */
  static async register(db, input = {}) {
    const username = sanitizeString(input.username).toLowerCase();
    const email = normalizeEmail(input.email);
    const password = input.password || "";
    const fullName = sanitizeString(input.full_name || input.fullName);
    const phone = sanitizeString(input.phone) || null;

    if (!fullName || fullName.length > 120) {
      throw new ValidationError("Họ và tên phải từ 1 đến 120 ký tự.", { field: "full_name" });
    }
    if (password.length > MAX_PASSWORD_LENGTH) {
      throw new ValidationError("Mật khẩu vượt quá độ dài cho phép.", { field: "password" });
    }
    if (!isValidUsername(username)) {
      throw new ValidationError("Tên đăng nhập phải từ 3 đến 30 ký tự, chỉ gồm chữ cái, số, gạch dưới hoặc gạch ngang.", { field: "username" });
    }
    if (!isValidEmail(email)) {
      throw new ValidationError("Định dạng email không hợp lệ.", { field: "email" });
    }
    if (!isValidPassword(password)) {
      throw new ValidationError("Mật khẩu phải từ 8 ký tự trở lên, bao gồm ít nhất một chữ cái và một chữ số.", { field: "password" });
    }

    // Chống user enumeration: email trùng và username trùng phải trả về CÙNG một thông báo + mã lỗi,
    // kẻ xấu không phân biệt được giá trị nào đã tồn tại qua response của API đăng ký.
    const existingEmail = await UsersRepository.findByEmail(db, email);
    if (existingEmail) {
      throw new ConflictError(
        "Thông tin đăng ký không thể sử dụng. Vui lòng thử email hoặc tên đăng nhập khác.",
        "REGISTER_CONFLICT",
      );
    }

    const existingUsername = await UsersRepository.findByUsername(db, username);
    if (existingUsername) {
      throw new ConflictError(
        "Thông tin đăng ký không thể sử dụng. Vui lòng thử email hoặc tên đăng nhập khác.",
        "REGISTER_CONFLICT",
      );
    }

    const pepper = typeof input.pepper === "string" ? input.pepper : "";
    const password_hash = await hashPassword(password, {
      iterations: PASSWORD_HASH_LIMITS.defaultIterations,
      pepper,
    });

    const newUser = await UsersRepository.createUser(db, {
      username,
      email,
      password_hash,
      full_name: fullName,
      phone,
      role: "customer",
    });

    const rawToken = generateRandomToken(32);
    const tokenHash = await sha256(rawToken);
    const expiresAt = new Date(Date.now() + SESSION_TTL_SECONDS * 1000).toISOString();

    await this._revokePreviousSession(db, input.previousToken);

    await UsersRepository.createSession(db, {
      user_id: newUser.id,
      token_hash: tokenHash,
      expires_at: expiresAt,
    });

    const cookie = this.buildSessionCookie(rawToken);

    return {
      user: this.sanitizeUser(newUser),
      token: rawToken,
      cookie,
    };
  }

  /**
   * Đăng nhập người dùng bằng Email hoặc Username.
   */
  static async login(
    db,
    { identifier, password, previousToken = null, correlationId = null, pepper = "", previousPeppers = [] },
  ) {
    const rawIdentifier = sanitizeString(identifier);
    if (!rawIdentifier || !password || typeof password !== "string") {
      throw new ValidationError("Vui lòng nhập tài khoản và mật khẩu.");
    }
    if (rawIdentifier.length > MAX_IDENTIFIER_LENGTH) {
      throw new ValidationError("Tài khoản đăng nhập vượt quá độ dài cho phép.", { field: "identifier" });
    }
    if (password.length > MAX_PASSWORD_LENGTH) {
      throw new ValidationError("Mật khẩu vượt quá độ dài cho phép.", { field: "password" });
    }

    const cleanEmail = normalizeEmail(rawIdentifier);
    const isEmailIdentifier = isValidEmail(cleanEmail);
    const identifierKey = isEmailIdentifier ? cleanEmail : rawIdentifier.toLowerCase();

    // Khóa đăng nhập theo ĐỊNH DANH (fail-closed khi D1 lỗi — không trả 0 âm thầm).
    // Kiểm tra trước PBKDF2 để chống CPU amplification và không rò rỉ sự tồn tại tài khoản qua 429.
    const recentFailures = await countRecentFailures(db, {
      key: identifierKey,
      action: "login_fail",
      correlationId,
    });
    if (recentFailures >= LOGIN_FAILURE_LOCK_THRESHOLD) {
      throw new TooManyRequestsError(
        "Tài khoản đã nhập sai quá nhiều lần. Vui lòng thử lại sau 15 phút.",
        "TOO_MANY_REQUESTS",
        { action: "login_fail", retryAfterSeconds: LOGIN_FAILURE_WINDOW_SECONDS },
        {
          action: "login_fail",
          retryAfterSeconds: LOGIN_FAILURE_WINDOW_SECONDS,
          limit: LOGIN_FAILURE_LOCK_THRESHOLD,
          remaining: 0,
        }
      );
    }

    const user = isEmailIdentifier
      ? await UsersRepository.findByEmail(db, cleanEmail)
      : await UsersRepository.findByUsername(db, rawIdentifier.toLowerCase());

    // Một lượt PBKDF2 (100,000 vòng) đồng nhất cho cả user tồn tại lẫn user không tồn tại (dùng DUMMY_TIMING_HASH cache sẵn)
    const pepperOptions = { pepper, previousPeppers };
    const targetHash = user?.password_hash || DUMMY_TIMING_HASH;
    const verifyResult = await verifyPasswordDetailed(password, targetHash, pepperOptions);
    const isPasswordValid = Boolean(user && verifyResult.valid);

    if (!isPasswordValid) {
      await recordFailedAttempt(db, {
        key: identifierKey,
        action: "login_fail",
        windowSeconds: LOGIN_FAILURE_WINDOW_SECONDS,
        correlationId,
      });
      throw new UnauthorizedError("Tài khoản hoặc mật khẩu không chính xác.", "INVALID_CREDENTIALS");
    }

    // Kiểm tra tài khoản bị khóa/vô hiệu hóa SAU khi xác minh PBKDF2 thành công, không tiết lộ chi tiết trạng thái nội bộ
    if (user.status !== "active") {
      throw new ForbiddenError(
        "Tài khoản hiện không thể đăng nhập hoặc đã bị vô hiệu hóa.",
        "ACCOUNT_NOT_ACTIVE",
      );
    }

    await clearRateLimitCounter(db, { key: identifierKey, action: "login_fail" });

    // Opportunistic Hash Upgrading (OWASP Password Storage) + CAS chống race với concurrent login / changePassword
    if (verifyResult.needsUpgrade || needsRehash(user.password_hash, pepperOptions)) {
      try {
        const upgradedHash = await hashPassword(password, {
          iterations: PASSWORD_HASH_LIMITS.defaultIterations,
          pepper,
        });
        await UsersRepository.upgradePasswordHashIfUnchanged(
          db,
          user.id,
          user.password_hash,
          upgradedHash,
        );
      } catch (rehashErr) {
        // Không chặn luồng login nếu nâng cấp hash gặp lỗi DB tạm thời; tuyệt đối không log mật khẩu/hash
        safeWarn("ZevX Auth", "Opportunistic password rehash skipped due to transient DB error:", {
          userId: user.id,
          code: rehashErr?.code || rehashErr?.name || "REHASH_WRITE_FAILED",
        });
      }
    }

    // Thu hồi phiên cũ nếu trình duyệt gửi kèm cookie phiên trước đó (Session Fixation Prevention)
    await this._revokePreviousSession(db, previousToken);

    await UsersRepository.updateLastLogin(db, user.id);

    const rawToken = generateRandomToken(32);
    const tokenHash = await sha256(rawToken);
    const expiresAt = new Date(Date.now() + SESSION_TTL_SECONDS * 1000).toISOString();

    await UsersRepository.createSession(db, {
      user_id: user.id,
      token_hash: tokenHash,
      expires_at: expiresAt,
    });

    const cookie = this.buildSessionCookie(rawToken);

    return {
      user: this.sanitizeUser(user),
      token: rawToken,
      cookie,
    };
  }

  /**
   * Xác thực token phiên làm việc, cập nhật last_used_at và trả về thông tin user.
   */
  static async validateSessionToken(db, rawToken) {
    if (!rawToken || typeof rawToken !== "string") {
      throw new UnauthorizedError("Yêu cầu phiên làm việc hợp lệ.", "TOKEN_REQUIRED");
    }
    if (rawToken.length > 512) {
      throw new UnauthorizedError("Phiên làm việc không tồn tại hoặc đã hết hạn.", "SESSION_NOT_FOUND");
    }

    const tokenHash = await sha256(rawToken);
    const session = await UsersRepository.findSessionWithUser(db, tokenHash);

    if (!session) {
      throw new UnauthorizedError("Phiên làm việc không tồn tại hoặc đã hết hạn.", "SESSION_NOT_FOUND");
    }

    if (session.revoked_at) {
      throw new UnauthorizedError("Phiên làm việc đã bị thu hồi.", "SESSION_REVOKED");
    }

    const now = new Date();
    const rawExpires = String(session.expires_at || "").trim();
    const normalizedExpires = rawExpires.includes("T") || rawExpires.endsWith("Z")
      ? rawExpires
      : rawExpires.replace(" ", "T") + "Z";
    const expiresAt = new Date(normalizedExpires);
    // Fail-closed: expires_at hỏng định dạng (NaN) phải coi như phiên đã hết hạn, không bao giờ cho qua.
    if (Number.isNaN(expiresAt.getTime()) || now > expiresAt) {
      throw new UnauthorizedError("Phiên làm việc đã hết hạn. Vui lòng đăng nhập lại.", "SESSION_EXPIRED");
    }

    if (session.status !== "active") {
      throw new ForbiddenError("Tài khoản của bạn không ở trạng thái hoạt động.", "ACCOUNT_INACTIVE");
    }

    UsersRepository.touchSession(db, session.session_id).catch(() => {});

    return {
      user: this.sanitizeUser(session),
      sessionId: session.session_id,
    };
  }

  /**
   * Đăng xuất phiên làm việc hiện tại.
   */
  static async logout(db, rawToken = null, sessionId = null) {
    if (sessionId) {
      await UsersRepository.revokeSession(db, sessionId);
    } else if (rawToken) {
      const tokenHash = await sha256(rawToken);
      const session = await UsersRepository.findSessionWithUser(db, tokenHash);
      if (session) {
        await UsersRepository.revokeSession(db, session.session_id);
      }
    }

    return {
      cookie: this.buildClearSessionCookie(),
    };
  }

  static async getProfile(db, userId) {
    const user = await UsersRepository.findById(db, userId);
    if (!user) {
      throw new NotFoundError("Không tìm thấy thông tin người dùng.");
    }
    return this.sanitizeUser(user);
  }

  static async updateProfile(db, userId, input = {}) {
    const existing = await UsersRepository.findById(db, userId);
    if (!existing) {
      throw new NotFoundError("Không tìm thấy người dùng để cập nhật.");
    }

    let fullName = existing.full_name;
    if (input.full_name !== undefined || input.fullName !== undefined) {
      const rawFullName = sanitizeString(input.full_name ?? input.fullName);
      if (!rawFullName || rawFullName.length < 2) {
        throw new ValidationError("Họ và tên không được để trống và phải có ít nhất 2 ký tự.", { field: "full_name" });
      }
      fullName = rawFullName;
    }

    let phone = existing.phone;
    if (input.phone !== undefined) {
      if (input.phone === null || input.phone === "") {
        phone = null;
      } else {
        const rawPhone = sanitizeString(input.phone);
        const phoneClean = rawPhone.replace(/[\s\-().]/g, "");
        if (!/^\+?[0-9]{8,15}$/.test(phoneClean)) {
          throw new ValidationError("Số điện thoại không hợp lệ (8–15 chữ số).", { field: "phone" });
        }
        phone = rawPhone;
      }
    }

    const updated = await UsersRepository.updateProfile(db, userId, {
      full_name: fullName,
      phone,
    });

    if (!updated) {
      throw new NotFoundError("Không tìm thấy người dùng để cập nhật.");
    }

    return this.sanitizeUser(updated);
  }

  /**
   * Đổi mật khẩu tài khoản khách hàng kèm xoay vòng phiên hiện tại (Session Rotation).
   */
  static async changePassword(
    db,
    userId,
    { currentPassword, newPassword, currentSessionId = null, pepper = "", previousPeppers = [] },
  ) {
    if (!currentPassword) {
      throw new ValidationError("Vui lòng nhập mật khẩu hiện tại.", { field: "currentPassword" });
    }

    if (!isValidPassword(newPassword)) {
      throw new ValidationError("Mật khẩu mới phải từ 8 ký tự trở lên, gồm chữ cái và chữ số.", { field: "newPassword" });
    }

    if (currentPassword === newPassword) {
      throw new ValidationError("Mật khẩu mới không được trùng với mật khẩu hiện tại.", { field: "newPassword" });
    }

    const user = await UsersRepository.findByIdWithPassword(db, userId);
    if (!user) {
      throw new NotFoundError("Không tìm thấy người dùng.");
    }

    const isMatch = await verifyPassword(currentPassword, user.password_hash, {
      pepper,
      previousPeppers,
    });
    if (!isMatch) {
      throw new UnauthorizedError("Mật khẩu hiện tại không chính xác.", "INVALID_CURRENT_PASSWORD");
    }

    const newHash = await hashPassword(newPassword, {
      iterations: PASSWORD_HASH_LIMITS.defaultIterations,
      pepper,
    });
    await UsersRepository.updatePassword(db, userId, newHash);

    let revokedCount = 0;
    let rotatedCookie = null;
    let rotatedToken = null;

    if (currentSessionId) {
      revokedCount = await UsersRepository.revokeOtherSessions(db, userId, currentSessionId);
      // Xoay vòng ngay cả phiên hiện tại để vô hiệu hóa bất kỳ token cũ nào đã bị đánh cắp
      await UsersRepository.revokeSession(db, currentSessionId);

      rotatedToken = generateRandomToken(32);
      const tokenHash = await sha256(rotatedToken);
      const expiresAt = new Date(Date.now() + SESSION_TTL_SECONDS * 1000).toISOString();
      await UsersRepository.createSession(db, {
        user_id: userId,
        token_hash: tokenHash,
        expires_at: expiresAt,
      });
      rotatedCookie = this.buildSessionCookie(rotatedToken);
    } else {
      await UsersRepository.revokeAllUserSessions(db, userId);
    }

    return {
      message: "Đổi mật khẩu thành công.",
      revokedSessionsCount: revokedCount,
      cookie: rotatedCookie,
      token: rotatedToken,
    };
  }

  static async listSessions(db, userId, currentSessionId = null) {
    return await UsersRepository.findUserSessions(db, userId, currentSessionId);
  }

  static async revokeSession(db, userId, sessionId) {
    const success = await UsersRepository.revokeSessionById(db, userId, sessionId);
    if (!success) {
      throw new NotFoundError("Không tìm thấy phiên làm việc cần thu hồi hoặc bạn không có quyền.");
    }
    return true;
  }

  static async revokeOtherSessions(db, userId, currentSessionId) {
    return await UsersRepository.revokeOtherSessions(db, userId, currentSessionId);
  }

  static async revokeAllSessions(db, userId) {
    await UsersRepository.revokeAllUserSessions(db, userId);
    return true;
  }

  static async getAccountDashboard(db, userId) {
    const profile = await this.getProfile(db, userId);
    const statsData = await OrdersRepository.getAccountDashboardStats(db, userId);
    const { recent_orders, ...stats } = statsData;
    return {
      user: profile,
      stats,
      recent_orders: recent_orders || [],
    };
  }
}
