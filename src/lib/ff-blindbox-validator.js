/**
 * Validator & Security Policy Enforcer for ZevX FF Mystery Vault.
 *
 * Tiêu chuẩn tuân thủ & bảo mật:
 * - Nghiêm cấm tuyệt đối thu thập hoặc lưu trữ mật khẩu bên thứ ba:
 *   Facebook, Google, Gmail, Apple ID, cookies, oauth access/refresh tokens, OTP, 2FA secret, recovery codes.
 * - Chỉ chấp nhận các trường bàn giao game Free Fire được định nghĩa rõ:
 *   account_id (UID / Ingame ID), account_key (Mật khẩu game nội bộ / Game code), login_method (vd: Direct ID/Pass),
 *   ingame_name, server, notes.
 * - Bắt buộc Rarity Tier chuẩn (mythic, legendary, epic, rare, common).
 * - Bắt buộc Weight >= 1.
 */

import { ValidationError } from "./errors.js";

export const ALLOWED_RARITY_TIERS = ["mythic", "legendary", "epic", "rare", "common"];

export const FORBIDDEN_CREDENTIAL_KEY_PATTERNS = [
  /facebook/i,
  /fb_/i,
  /google/i,
  /gmail/i,
  /apple/i,
  /cookie/i,
  /oauth/i,
  /access_token/i,
  /refresh_token/i,
  /session/i,
  /2fa/i,
  /two_factor/i,
  /otp/i,
  /recovery/i,
  /backup_code/i,
  /auth_token/i,
  /secret_key/i,
];

export const FORBIDDEN_CREDENTIAL_VALUE_PATTERNS = [
  /sb-access-token/i,
  /c_user=/i,
  /datr=/i,
  /oauth/i,
  /ya29\./i, // Google access token pattern
  /EAAB\w+/i, // Facebook access token pattern
  /facebook\.com/i,
  /google\.com|gmail\.com/i,
  /appleid\.apple\.com/i,
  /otp\s*[:=]/i,
  /2fa(_secret)?\s*[:=]/i,
  /recovery_code/i,
  /session_cookie/i,
];

/**
 * Kiểm tra xem một đối tượng credentials có chứa thông tin nhạy cảm của bên thứ ba bị cấm hay không.
 *
 * @param {Record<string, any>} creds
 * @returns {{ valid: boolean, violations: string[] }}
 */
export function validateAccountCredentials(creds) {
  const violations = [];

  if (!creds || (typeof creds !== "object" && typeof creds !== "string") || Array.isArray(creds)) {
    return {
      valid: false,
      violations: ["Credentials phải là một đối tượng JSON hoặc chuỗi thông tin đăng nhập hợp lệ."],
    };
  }

  if (typeof creds === "string") {
    const trimmed = creds.trim();
    if (trimmed.length === 0) {
      violations.push("Thông tin bàn giao (payload) không được để trống.");
    }
    for (const pattern of FORBIDDEN_CREDENTIAL_VALUE_PATTERNS) {
      if (pattern.test(trimmed)) {
        violations.push("Giá trị bàn giao chứa mẫu token/cookie hoặc thông tin bảo mật bên thứ ba bị nghiêm cấm theo chính sách tuân thủ.");
      }
    }
    return {
      valid: violations.length === 0,
      violations,
    };
  }

  // Bắt buộc phải có account_id hoặc identifier
  const hasId = typeof creds.account_id === "string" && creds.account_id.trim().length > 0;
  const hasKey = typeof creds.account_key === "string" && creds.account_key.trim().length > 0;
  if (!hasId && !hasKey) {
    violations.push("Credentials cần chứa ít nhất 'account_id' hoặc 'account_key'.");
  }

  // Quét các khóa (keys)
  for (const key of Object.keys(creds)) {
    for (const pattern of FORBIDDEN_CREDENTIAL_KEY_PATTERNS) {
      if (pattern.test(key)) {
        violations.push(`Khóa bàn giao '${key}' bị nghiêm cấm theo chính sách tuân thủ (liên quan đến 3rd-party auth, token, cookie hoặc 2FA).`);
      }
    }
  }

  // Quét giá trị (values)
  for (const [key, val] of Object.entries(creds)) {
    if (typeof val === "string") {
      for (const pattern of FORBIDDEN_CREDENTIAL_VALUE_PATTERNS) {
        if (pattern.test(val)) {
          violations.push(`Giá trị tại trường '${key}' chứa mẫu token/cookie bị cấm.`);
        }
      }
    }
  }

  return {
    valid: violations.length === 0,
    violations,
  };
}

/**
 * Validate một dòng dữ liệu import tài khoản Free Fire (JSON object).
 *
 * @param {any} lineItem Dữ liệu một dòng sau khi JSON.parse
 * @param {number} lineNumber Số thứ tự dòng
 * @returns {{ valid: boolean, parsed?: Object, error?: string }}
 */
export function validateImportAccountLine(lineItem, lineNumber = 1) {
  if (!lineItem || typeof lineItem !== "object" || Array.isArray(lineItem)) {
    return {
      valid: false,
      error: `Dòng ${lineNumber}: Dữ liệu phải là một đối tượng JSON.`,
    };
  }

  const rarity = String(lineItem.rarity_tier || "common").trim().toLowerCase();
  if (!ALLOWED_RARITY_TIERS.includes(rarity)) {
    return {
      valid: false,
      error: `Dòng ${lineNumber}: Phẩm cấp (rarity_tier) '${rarity}' không hợp lệ. Cho phép: ${ALLOWED_RARITY_TIERS.join(", ")}.`,
    };
  }

  const rawWeight = lineItem.weight !== undefined ? Number(lineItem.weight) : 1;
  if (!Number.isSafeInteger(rawWeight) || rawWeight < 1) {
    return {
      valid: false,
      error: `Dòng ${lineNumber}: Trọng số (weight) phải là số nguyên dương >= 1.`,
    };
  }

  const rawCreds = lineItem.credentials !== undefined ? lineItem.credentials : lineItem.payload;
  const credValidation = validateAccountCredentials(rawCreds);
  if (!credValidation.valid) {
    return {
      valid: false,
      error: `Dòng ${lineNumber}: ${credValidation.violations.join("; ")}`,
    };
  }

  // Public metadata an toàn
  const publicMetadata = typeof lineItem.public_metadata === "object" && lineItem.public_metadata !== null
    ? lineItem.public_metadata
    : {};

  const cleanMetadata = {
    level: Number(publicMetadata.level) || null,
    rank: typeof publicMetadata.rank === "string" ? publicMetadata.rank.slice(0, 50) : null,
    skin_count: Number(publicMetadata.skin_count) || null,
    highlight: typeof publicMetadata.highlight === "string" ? publicMetadata.highlight.slice(0, 100) : null,
    description: typeof publicMetadata.description === "string" ? publicMetadata.description.slice(0, 300) : null,
  };

  const parsedCreds = typeof rawCreds === "object" ? rawCreds : { account_id: String(rawCreds) };

  return {
    valid: true,
    parsed: {
      rarity_tier: rarity,
      weight: rawWeight,
      public_metadata: cleanMetadata,
      credentials: parsedCreds,
    },
  };
}

/**
 * Parse và validate toàn bộ chuỗi JSONL (JSON Lines) import.
 *
 * @param {string} rawJsonlText
 * @param {number} maxLines Giới hạn số dòng tối đa trên 1 batch
 * @returns {{ totalLines: number, validItems: Array<Object>, errors: Array<{ line: number, message: string }> }}
 */
export function parseAndValidateJsonlAccounts(rawJsonlText, maxLines = 500) {
  if (typeof rawJsonlText !== "string" || !rawJsonlText.trim()) {
    throw new ValidationError("Nội dung import không được để trống.");
  }

  const lines = rawJsonlText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) {
    throw new ValidationError("Không tìm thấy dữ liệu hợp lệ trong nội dung import.");
  }

  if (lines.length > maxLines) {
    throw new ValidationError(`Số lượng dòng vượt quá giới hạn tối đa cho một đợt import (${maxLines} dòng). Hiện có: ${lines.length} dòng.`);
  }

  const validItems = [];
  const errors = [];

  for (let i = 0; i < lines.length; i++) {
    const lineNum = i + 1;
    let jsonObj;
    try {
      jsonObj = JSON.parse(lines[i]);
    } catch {
      errors.push({
        line: lineNum,
        message: `Dòng ${lineNum}: Cú pháp JSON không hợp lệ.`,
      });
      continue;
    }

    const check = validateImportAccountLine(jsonObj, lineNum);
    if (!check.valid) {
      errors.push({
        line: lineNum,
        message: check.error,
      });
    } else {
      validItems.push({
        lineNumber: lineNum,
        ...check.parsed,
      });
    }
  }

  return {
    totalLines: lines.length,
    validItems,
    errors,
  };
}

export const ALLOWED_RARITIES = ALLOWED_RARITY_TIERS;
export const parseAndValidateFFBlindboxLines = parseAndValidateJsonlAccounts;
export const FORBIDDEN_CREDENTIAL_PATTERNS = FORBIDDEN_CREDENTIAL_VALUE_PATTERNS;
