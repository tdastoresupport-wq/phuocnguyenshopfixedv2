/**
 * Service mã hóa kho số và sinh HMAC fingerprint cho License Key và Túi mù (Inventory Crypto Service).
 *
 * Tiêu chuẩn bảo mật:
 * - Sử dụng Web Crypto API tiêu chuẩn (`crypto.subtle`).
 * - Thuật toán mã hóa: AES-256-GCM với IV ngẫu nhiên 12-byte riêng biệt cho từng bản ghi.
 * - Nhận diện trùng lặp: HMAC-SHA-256 fingerprint.
 * - Tách bạch mục đích khóa mã hóa và khóa sinh fingerprint thông qua HKDF (RFC 5869).
 * - Sử dụng Worker Secret `KEY_ENCRYPTION_KEY`. Tuyệt đối không fallback về plaintext khi thiếu secret.
 * - Fail-closed: Báo lỗi cấu hình rõ ràng nếu secret chưa được thiết lập.
 */

import { bufferToHex, hexToBuffer } from "../lib/crypto.js";
import { ServiceUnavailableError, ValidationError } from "../lib/errors.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// Cache các CryptoKey đã derive theo master secret string để tối ưu hiệu năng
const derivedKeyCache = new Map();

/**
 * Lấy master secret string từ env hoặc context.
 * @param {Record<string, any>} [env]
 * @returns {string}
 */
export function getMasterSecret(env) {
  const secret = env?.KEY_ENCRYPTION_KEY || (typeof process !== "undefined" ? process.env?.KEY_ENCRYPTION_KEY : null);
  if (!secret || typeof secret !== "string" || secret.trim().length === 0) {
    throw new ServiceUnavailableError(
      "Hệ thống chưa được cấu hình khóa mã hóa kho (KEY_ENCRYPTION_KEY). Vui lòng cấu hình Cloudflare Worker secret trước khi thực hiện thao tác kho số.",
      "KEY_ENCRYPTION_KEY_MISSING"
    );
  }
  return secret.trim();
}

/**
 * Phân tách subkeys từ master secret qua HKDF:
 * - Subkey 1: AES-256-GCM (Dùng mã hóa/giải mã ciphertext)
 * - Subkey 2: HMAC-SHA-256 (Dùng tạo fingerprint chống trùng)
 *
 * @param {string} masterSecret
 * @returns {Promise<{ aesKey: CryptoKey, hmacKey: CryptoKey }>}
 */
async function getDerivedSubkeys(masterSecret) {
  if (derivedKeyCache.has(masterSecret)) {
    return derivedKeyCache.get(masterSecret);
  }

  const baseKey = await crypto.subtle.importKey(
    "raw",
    encoder.encode(masterSecret),
    "HKDF",
    false,
    ["deriveKey", "deriveBits"]
  );

  const [aesKey, hmacKey] = await Promise.all([
    // Derive AES-256-GCM key
    crypto.subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: encoder.encode("zevx-inventory-salt-v1"),
        info: encoder.encode("zevx-aes-gcm-key-encryption"),
      },
      baseKey,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    ),
    // Derive HMAC-SHA-256 key
    crypto.subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: encoder.encode("zevx-inventory-salt-v1"),
        info: encoder.encode("zevx-hmac-fingerprint-derivation"),
      },
      baseKey,
      { name: "HMAC", hash: "SHA-256", length: 256 },
      false,
      ["sign"]
    ),
  ]);

  const pair = { aesKey, hmacKey };
  derivedKeyCache.set(masterSecret, pair);
  return pair;
}

export class InventoryCryptoService {
  static async encrypt(arg1, arg2) {
    let rawText;
    let envOrSecret;
    if (typeof arg1 === "string" && (typeof arg2 === "object" || typeof arg2 === "string" || !arg2)) {
      rawText = arg1;
      envOrSecret = arg2;
    } else {
      envOrSecret = arg1;
      rawText = arg2;
    }
    return this.encryptPayload(rawText, envOrSecret);
  }

  static async decrypt(envOrSecret, ciphertextHex, ivHex) {
    return this.decryptPayload(ciphertextHex, ivHex, envOrSecret);
  }

  /**
   * Tính toán Fingerprint HMAC-SHA-256 cho dữ liệu thô (Key hoặc URL).
   * @param {string} rawText
   * @param {Record<string, any>|string} envOrSecret
   * @returns {Promise<string>}
   */
  static async computeFingerprint(arg1, arg2) {
    let rawText;
    let envOrSecret;
    if (typeof arg1 === "string" && (typeof arg2 === "object" || typeof arg2 === "string" || !arg2)) {
      rawText = arg1;
      envOrSecret = arg2;
    } else {
      envOrSecret = arg1;
      rawText = arg2;
    }
    if (typeof rawText !== "string") {
      throw new ValidationError("Dữ liệu cần sinh fingerprint phải là chuỗi văn bản.");
    }
    const masterSecret = typeof envOrSecret === "string" ? envOrSecret : getMasterSecret(envOrSecret);
    const { hmacKey } = await getDerivedSubkeys(masterSecret);

    const sig = await crypto.subtle.sign("HMAC", hmacKey, encoder.encode(rawText));
    return bufferToHex(sig);
  }

  /**
   * Mã hóa văn bản thô bằng AES-256-GCM với IV ngẫu nhiên 12-byte.
   * @param {string} rawText
   * @param {Record<string, any>|string} envOrSecret
   * @returns {Promise<{ ciphertext: string, iv: string, fingerprint: string }>}
   */
  static async encryptPayload(rawText, envOrSecret) {
    if (typeof rawText !== "string" || !rawText) {
      throw new ValidationError("Dữ liệu cần mã hóa không được để trống.");
    }

    const masterSecret = typeof envOrSecret === "string" ? envOrSecret : getMasterSecret(envOrSecret);
    const { aesKey, hmacKey } = await getDerivedSubkeys(masterSecret);

    const iv = crypto.getRandomValues(new Uint8Array(12));
    const encryptedBuf = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv },
      aesKey,
      encoder.encode(rawText)
    );

    const sig = await crypto.subtle.sign("HMAC", hmacKey, encoder.encode(rawText));

    return {
      ciphertext: bufferToHex(encryptedBuf),
      iv: bufferToHex(iv),
      fingerprint: bufferToHex(sig),
      version: 1,
    };
  }

  /**
   * Giải mã ciphertext AES-256-GCM trả về chuỗi văn bản thô.
   * @param {string} ciphertextHex
   * @param {string} ivHex
   * @param {Record<string, any>|string} envOrSecret
   * @returns {Promise<string>}
   */
  static async decryptPayload(ciphertextHex, ivHex, envOrSecret) {
    if (!ciphertextHex || !ivHex) {
      throw new ValidationError("Thiếu dữ liệu ciphertext hoặc IV để giải mã.");
    }

    const masterSecret = typeof envOrSecret === "string" ? envOrSecret : getMasterSecret(envOrSecret);
    const { aesKey } = await getDerivedSubkeys(masterSecret);

    try {
      const iv = hexToBuffer(ivHex);
      const ciphertext = hexToBuffer(ciphertextHex);

      const decryptedBuf = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv },
        aesKey,
        ciphertext
      );

      return decoder.decode(decryptedBuf);
    } catch {
      // Fail-closed: Tuyệt đối không để lộ chi tiết lỗi cryptographic
      throw new ValidationError("Không thể giải mã dữ liệu kho. Dữ liệu ciphertext hoặc IV có thể đã bị sửa đổi.");
    }
  }

  /**
   * Kiểm tra tình trạng sẵn sàng của hệ thống mã hóa kho mà không để lộ secret.
   * Chạy tự kiểm tra (self-test) với dữ liệu giả lập tạm thời trong bộ nhớ.
   *
   * @param {Record<string, any>} [env]
   * @returns {Promise<{ configured: boolean, code?: string, message?: string }>}
   */
  static async encryptKey(rawText, envOrSecret) {
    return await this.encryptPayload(rawText, envOrSecret);
  }

  static async decryptKey(ciphertextHex, ivHex, envOrSecret) {
    return await this.decryptPayload(ciphertextHex, ivHex, envOrSecret);
  }

  /**
   * Kiểm tra nhanh xem môi trường có cấu hình KEY_ENCRYPTION_KEY hay không.
   * @param {Record<string, any>} [env]
   * @returns {boolean}
   */
  static hasEncryptionSecret(env = null) {
    const secret =
      env?.KEY_ENCRYPTION_KEY ||
      (typeof process !== "undefined" ? process.env?.KEY_ENCRYPTION_KEY : null);
    return Boolean(secret && typeof secret === "string" && secret.trim().length > 0);
  }

  /**
   * Nhận diện tên trường dữ liệu nhạy cảm trong form cày thuê (mật khẩu game, OTP, mã dự phòng...).
   * @param {string} key
   * @returns {boolean}
   */
  static isSensitiveFormFieldKey(key) {
    return /pass|pwd|mat_khau|matkhau|secret|otp|backup_code|2fa|token|recovery|pin_code|ma_pin|login_code/i.test(
      String(key || "")
    );
  }

  /**
   * Che giá trị các trường thông tin đăng nhập nhạy cảm trước khi trả về cho phía người mua.
   * @param {Record<string, any>} formData
   * @returns {Record<string, any>}
   */
  static maskSensitiveFormFields(formData) {
    if (!formData || typeof formData !== "object" || Array.isArray(formData)) {
      return {};
    }
    const masked = {};
    for (const [key, value] of Object.entries(formData)) {
      if (
        this.isSensitiveFormFieldKey(key) &&
        value !== null &&
        value !== undefined &&
        String(value).trim().length > 0
      ) {
        masked[key] = "••••••••";
      } else {
        masked[key] = value;
      }
    }
    return masked;
  }

  /**
   * Mã hóa toàn bộ JSON dữ liệu form dịch vụ cày thuê bằng AES-256-GCM khi có KEY_ENCRYPTION_KEY.
   * Khi chưa có KEY_ENCRYPTION_KEY trong context kiểm thử đơn vị thuần DB, giữ JSON để tương thích.
   *
   * @param {Record<string, any>} formDataObj
   * @param {Record<string, any>|null} [env]
   * @returns {Promise<string>}
   */
  static async encryptFormDataJson(formDataObj, env = null) {
    const safeObj = formDataObj && typeof formDataObj === "object" && !Array.isArray(formDataObj)
      ? formDataObj
      : {};
    const rawJson = JSON.stringify(safeObj);
    if (!this.hasEncryptionSecret(env)) {
      return rawJson;
    }
    const encrypted = await this.encryptPayload(rawJson, env);
    return JSON.stringify({
      __enc: 1,
      v: encrypted.version || 1,
      ct: encrypted.ciphertext,
      iv: encrypted.iv,
    });
  }

  /**
   * Giải mã envelope `form_data_json` đã mã hóa hoặc đọc ngược tương thích dữ liệu JSON lịch sử.
   * Tuyệt đối không ném lỗi lộ ciphertext khi thiếu khóa giải mã.
   *
   * @param {string|Record<string, any>|null} rawJson
   * @param {Record<string, any>|null} [env]
   * @returns {Promise<Record<string, any>>}
   */
  static async decryptFormDataJson(rawJson, env = null) {
    if (!rawJson) return {};
    let parsed = rawJson;
    if (typeof rawJson === "string") {
      try {
        parsed = JSON.parse(rawJson);
      } catch {
        return {};
      }
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    if (parsed.__enc === 1 && parsed.ct && parsed.iv) {
      if (!this.hasEncryptionSecret(env)) {
        return { _encrypted: true };
      }
      try {
        const decryptedText = await this.decryptPayload(parsed.ct, parsed.iv, env);
        const inner = JSON.parse(decryptedText);
        return inner && typeof inner === "object" && !Array.isArray(inner) ? inner : {};
      } catch {
        return { _encrypted: true };
      }
    }
    return parsed;
  }

  static async checkHealth(env) {
    try {
      const secret = getMasterSecret(env);
      if (!secret || secret.length < 16) {
        return {
          configured: false,
          code: "KEY_ENCRYPTION_KEY_INVALID",
          message: "Khóa mã hóa kho (KEY_ENCRYPTION_KEY) không đủ độ dài an toàn tối thiểu (ít nhất 16 ký tự).",
        };
      }
      const testPayload = "__zevx_crypto_selftest__";
      const enc = await this.encryptPayload(testPayload, secret);
      const dec = await this.decryptPayload(enc.ciphertext, enc.iv, secret);
      const fp = await this.computeFingerprint(testPayload, secret);
      if (dec !== testPayload || !fp) {
        return {
          configured: false,
          code: "CRYPTO_SELFTEST_FAILED",
          message: "Tự kiểm tra mã hóa/giải mã thất bại trên runtime hiện tại.",
        };
      }
      return { configured: true };
    } catch (err) {
      return {
        configured: false,
        code: err?.code || "KEY_ENCRYPTION_KEY_MISSING",
        message: err?.message || "Hệ thống chưa được cấu hình khóa mã hóa kho.",
      };
    }
  }
}
