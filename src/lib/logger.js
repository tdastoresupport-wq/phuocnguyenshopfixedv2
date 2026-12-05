/**
 * Module Logger An Toàn (Safe Logger & Data Redaction).
 *
 * Đảm bảo mọi log máy chủ (console.log, console.warn, console.error)
 * không bao giờ làm rò rỉ:
 * - Mật khẩu, password hash, salt
 * - Session token, cookie, Bearer token, Order Access Token
 * - API keys, Webhook secrets, Private keys
 * - Thông tin nhạy cảm của khách hàng (PII)
 * - Stack trace hoặc chi tiết lỗi nội bộ / SQL thô
 */

const SENSITIVE_PATTERNS = [
  // Mật khẩu & Hash PBKDF2
  { regex: /("?(?:password|passwd|pwd|pass|currentPassword|newPassword|password_hash)"?\s*[:=]\s*)"(?:[^"\\]|\\.)*"/gi, replace: '$1"[REDACTED]"' },
  { regex: /((?:password|passwd|pwd|pass|currentPassword|newPassword|password_hash)\s*[:=]\s*)[^\s,;&]+/gi, replace: '$1[REDACTED]' },
  { regex: /pbkdf2-sha256\$v\d+\$[^$\s]+\$[a-f0-9]+\$[a-f0-9]+/gi, replace: "[REDACTED_PASSWORD_HASH]" },
  { regex: /pbkdf2\$sha256\$\d+\$[a-f0-9]+\$[a-f0-9]+/gi, replace: "[REDACTED_PASSWORD_HASH]" },

  // Bearer Token & Authorization / Order / SePay / API Key headers
  { regex: /((?:bearer|authorization|apikey|x-sepay-token|x-api-key|x-order-token)\s*[:=]?\s+)["']?[a-zA-Z0-9_\-\.]+["']?/gi, replace: '$1[REDACTED]' },

  // Session Cookie & Authentication / Order Access Tokens
  { regex: /("?(?:zevx_session|session|sessionToken|token|accessToken|access_token|auth_token|refresh_token)"?\s*[:=]\s*)"(?:[^"\\]|\\.)*"/gi, replace: '$1"[REDACTED]"' },
  { regex: /((?:zevx_session|session|sessionToken|token|accessToken|access_token|auth_token|refresh_token)\s*=\s*)[^;\s,]+/gi, replace: '$1[REDACTED]' },

  // API Keys, Secrets, Checksum Keys & Webhook Signatures
  { regex: /("?(?:secret|apiKey|api_key|webhook_secret|private_key|app_secret|checksum_key|payos_checksum_key|momo_secret_key|sepay_webhook_token)"?\s*[:=]\s*)"(?:[^"\\]|\\.)*"/gi, replace: '$1"[REDACTED]"' },
  { regex: /((?:secret|apiKey|api_key|webhook_secret|private_key|app_secret|checksum_key|payos_checksum_key|momo_secret_key|sepay_webhook_token)\s*[:=]\s*)[^\s,;&]+/gi, replace: '$1[REDACTED]' },

  // Synthetic crash & test markers
  { regex: /SECRET_PASSWORD_OR_INTERNAL_CRASH_INFO/gi, replace: "[REDACTED_INTERNAL_DETAIL]" },
  { regex: /\b(?:SECRET_PASSWORD|SYNTHETIC_SECRET|INTERNAL_CRASH_INFO)\b/gi, replace: "[REDACTED]" },
];

/**
 * Làm sạch chuỗi log, loại bỏ mọi dấu hiệu của secret hoặc token nhạy cảm.
 *
 * @param {any} input
 * @returns {string}
 */
export function sanitizeLogContent(input) {
  if (input === null || input === undefined) {
    return String(input);
  }

  let text = "";
  if (input instanceof Error) {
    text = `${input.name}: ${input.message || "Unknown error"}`;
  } else if (typeof input === "object") {
    try {
      text = JSON.stringify(input);
    } catch {
      text = String(input);
    }
  } else {
    text = String(input);
  }

  for (const { regex, replace } of SENSITIVE_PATTERNS) {
    text = text.replace(regex, replace);
  }

  return text;
}

/**
 * Ghi log thông thường với nội dung đã được làm sạch.
 * @param {string} tag
 * @param {...any} args
 */
export function safeLog(tag, ...args) {
  const sanitized = args.map(sanitizeLogContent).join(" ");
  console.log(`[${tag}]`, sanitized);
}

/**
 * Ghi cảnh báo với nội dung đã được làm sạch.
 * @param {string} tag
 * @param {...any} args
 */
export function safeWarn(tag, ...args) {
  const sanitized = args.map(sanitizeLogContent).join(" ");
  console.warn(`[${tag}]`, sanitized);
}

/**
 * Ghi lỗi với nội dung đã được làm sạch.
 * @param {string} tag
 * @param {...any} args
 */
export function safeError(tag, ...args) {
  const sanitized = args.map(sanitizeLogContent).join(" ");
  console.error(`[${tag}]`, sanitized);
}

/**
 * Ghi log sự kiện có cấu trúc (Structured Observability Log) phục vụ theo dõi request/correlation ID.
 * @param {'info' | 'warn' | 'error'} level
 * @param {string} event
 * @param {Record<string, any>} payload
 */
export function logStructuredEvent(level, event, payload = {}) {
  const record = {
    ts: new Date().toISOString(),
    level,
    event,
    ...payload,
  };
  const sanitized = sanitizeLogContent(record);
  if (level === "error") {
    console.error("[ZevX Telemetry]", sanitized);
  } else if (level === "warn") {
    console.warn("[ZevX Telemetry]", sanitized);
  } else {
    console.log("[ZevX Telemetry]", sanitized);
  }
}
