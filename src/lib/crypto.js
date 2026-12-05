/**
 * Module xử lý mật mã (Cryptography) an toàn cho ZevX Store.
 *
 * Sử dụng Web Crypto API tiêu chuẩn (`crypto.subtle` & `crypto.getRandomValues`),
 * tương thích hoàn toàn với Cloudflare Workers Runtime và Node.js.
 *
 * Tuyệt đối không dùng MD5, SHA1 hoặc lưu mật khẩu dạng plaintext.
 */

const encoder = new TextEncoder();

export const CURRENT_PASSWORD_HASH_ALGORITHM = "pbkdf2-sha256";
export const CURRENT_PASSWORD_HASH_VERSION = "v2";
const PEPPER_DOMAIN_PREFIX = encoder.encode("zevx:pwd:v2|");
const HEX_LOWER_RE = /^[0-9a-f]+$/;
const HEX_ANY_RE = /^[0-9a-f]*$/i;
const STRICT_UINT_RE = /^[1-9]\d{4,5}$/;
const MAX_MISMATCH_COMPARE_BYTES = 4096;

export const PASSWORD_HASH_LIMITS = Object.freeze({
  minIterationsLegacy: 10_000,
  minIterationsCurrent: 100_000,
  defaultIterations: 100_000,
  maxIterations: 100_000,
  minSaltBytes: 16,
  defaultSaltBytes: 16,
  maxSaltBytes: 64,
  digestBytes: 32,
  maxEncodedLength: 512,
  maxPasswordBytes: 4096,
});

/**
 * Chuyển đổi Uint8Array / ArrayBuffer thành chuỗi Hex (chữ thường).
 * @param {ArrayBuffer|Uint8Array} buffer
 * @returns {string}
 */
export function bufferToHex(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

/**
 * Chuyển đổi chuỗi Hex thành Uint8Array (parse strict: từ chối ký tự không phải hex hoặc độ dài lẻ).
 * @param {string} hex
 * @returns {Uint8Array}
 */
export function hexToBuffer(hex) {
  if (typeof hex !== "string" || hex.length % 2 !== 0 || !HEX_ANY_RE.test(hex)) {
    throw new Error("Invalid hex string");
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) {
    bytes[i / 2] = parseInt(hex.slice(i, i + 2), 16);
  }
  return bytes;
}

/**
 * Sinh mã UUID ngẫu nhiên có độ entropy cao.
 * @param {string} [prefix=""] Tiền tố tùy chọn (vd: "usr_", "prod_")
 * @returns {string}
 */
export function generateId(prefix = "") {
  const uuid = crypto.randomUUID ? crypto.randomUUID() : bufferToHex(crypto.getRandomValues(new Uint8Array(16)));
  return prefix ? `${prefix}${uuid}` : uuid;
}

/**
 * Sinh token ngẫu nhiên bảo mật cao (mặc định 32 bytes = 64 ký tự hex).
 * @param {number} [byteLength=32]
 * @returns {string}
 */
export function generateRandomToken(byteLength = 32) {
  if (!Number.isInteger(byteLength) || byteLength < 1 || byteLength > 1024) {
    throw new RangeError("byteLength must be an integer between 1 and 1024");
  }
  const bytes = crypto.getRandomValues(new Uint8Array(byteLength));
  return bufferToHex(bytes);
}

/**
 * Băm chuỗi văn bản bằng thuật toán SHA-256.
 * @param {string} text
 * @returns {Promise<string>} Chuỗi hex SHA-256
 */
export async function sha256(text) {
  const data = encoder.encode(text);
  const hashBuffer = await crypto.subtle.digest("SHA-256", data);
  return bufferToHex(hashBuffer);
}

function toComparableBytes(value) {
  if (typeof value === "string") return encoder.encode(value);
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return null;
}

/**
 * So sánh hai chuỗi hoặc buffer byte với nỗ lực giảm thiểu timing side-channel.
 *
 * Chi tiết triển khai & giới hạn thực tế:
 * - Trên Cloudflare Workers (`workerd`), các cặp byte cùng độ dài được ủy quyền trực tiếp cho
 *   `crypto.subtle.timingSafeEqual` (C++/BoringSSL).
 * - Trên runtime chưa có `crypto.subtle.timingSafeEqual` (như Node Web Crypto) hoặc khi hai đầu vào
 *   khác độ dài, hàm thực hiện vòng lặp XOR không rẽ nhánh sớm theo byte sai; JavaScript JIT (V8)
 *   không thể bảo đảm constant-time tuyệt đối ở mức phần cứng cho chuỗi độ dài thay đổi, do đó mọi
 *   secret có độ dài tùy biến (như API token) nên được băm SHA-256 về 64 hex trước khi so sánh.
 *
 * @param {string|Uint8Array|ArrayBuffer|ArrayBufferView} a
 * @param {string|Uint8Array|ArrayBuffer|ArrayBufferView} b
 * @returns {boolean}
 */
export function timingSafeEqual(a, b) {
  const bytesA = toComparableBytes(a);
  const bytesB = toComparableBytes(b);
  if (!bytesA || !bytesB) return false;

  const lenA = bytesA.byteLength;
  const lenB = bytesB.byteLength;

  if (lenA === lenB && typeof crypto?.subtle?.timingSafeEqual === "function") {
    return crypto.subtle.timingSafeEqual(bytesA, bytesB);
  }

  let diff = lenA ^ lenB;
  const maxLen = Math.max(lenA, lenB);
  const loopLen = lenA === lenB ? maxLen : Math.min(maxLen, MAX_MISMATCH_COMPARE_BYTES);

  for (let i = 0; i < loopLen; i++) {
    const byteA = i < lenA ? bytesA[i] : 0;
    const byteB = i < lenB ? bytesB[i] : 0;
    diff |= byteA ^ byteB;
  }

  return diff === 0;
}

/**
 * Chuẩn hóa cấu hình Password Pepper từ biến môi trường Worker (`PASSWORD_PEPPER`, `PASSWORD_PEPPER_PREVIOUS`).
 * @param {Object|null|undefined} env
 * @returns {{ pepper: string, previousPeppers: string[] }}
 */
export function getPasswordPepperConfig(env) {
  const pepper = typeof env?.PASSWORD_PEPPER === "string" && env.PASSWORD_PEPPER.length > 0
    ? env.PASSWORD_PEPPER
    : "";
  const rawPrev = typeof env?.PASSWORD_PEPPER_PREVIOUS === "string"
    ? env.PASSWORD_PEPPER_PREVIOUS
    : "";
  const seen = new Set(pepper ? [pepper] : []);
  const previousPeppers = [];
  for (const part of rawPrev.split(",")) {
    const trimmed = part.trim();
    if (trimmed.length > 0 && !seen.has(trimmed)) {
      seen.add(trimmed);
      previousPeppers.push(trimmed);
    }
  }
  return { pepper, previousPeppers };
}

function parseStrictV2Params(paramSegment) {
  if (!paramSegment || typeof paramSegment !== "string") {
    return { valid: false, reason: "MISSING_PARAMETERS" };
  }
  const tokens = paramSegment.split(",");
  if (tokens.length !== 3) {
    return { valid: false, reason: "INVALID_PARAMETERS" };
  }

  const kv = new Map();
  for (const token of tokens) {
    const eqIdx = token.indexOf("=");
    if (eqIdx <= 0 || eqIdx === token.length - 1) {
      return { valid: false, reason: "MALFORMED_PARAMETER" };
    }
    const key = token.slice(0, eqIdx);
    const val = token.slice(eqIdx + 1);
    if (kv.has(key)) {
      return { valid: false, reason: "DUPLICATE_PARAMETER" };
    }
    kv.set(key, val);
  }

  if (!kv.has("i") || !kv.has("l") || !kv.has("p")) {
    return { valid: false, reason: "INCOMPLETE_PARAMETERS" };
  }

  const iterStr = kv.get("i");
  const lenStr = kv.get("l");
  const pepStr = kv.get("p");

  if (!STRICT_UINT_RE.test(iterStr)) {
    return { valid: false, reason: "INVALID_ITERATION_FORMAT" };
  }
  const iterations = Number(iterStr);
  if (
    !Number.isSafeInteger(iterations) ||
    iterations < PASSWORD_HASH_LIMITS.minIterationsLegacy ||
    iterations > PASSWORD_HASH_LIMITS.maxIterations
  ) {
    return { valid: false, reason: "ITERATIONS_OUT_OF_BOUNDS" };
  }

  if (lenStr !== String(PASSWORD_HASH_LIMITS.digestBytes)) {
    return { valid: false, reason: "INVALID_DIGEST_LENGTH_PARAM" };
  }

  if (pepStr !== "0" && pepStr !== "1") {
    return { valid: false, reason: "INVALID_PEPPER_FLAG" };
  }

  return {
    valid: true,
    iterations,
    digestBytes: PASSWORD_HASH_LIMITS.digestBytes,
    peppered: pepStr === "1",
  };
}

function validateSaltAndDigestHex(saltHex, digestHex) {
  if (typeof saltHex !== "string" || !HEX_LOWER_RE.test(saltHex) || saltHex.length % 2 !== 0) {
    return { valid: false, reason: "INVALID_SALT_HEX" };
  }
  const saltBytes = saltHex.length / 2;
  if (saltBytes < PASSWORD_HASH_LIMITS.minSaltBytes || saltBytes > PASSWORD_HASH_LIMITS.maxSaltBytes) {
    return { valid: false, reason: "SALT_LENGTH_OUT_OF_BOUNDS" };
  }

  const expectedDigestHexLen = PASSWORD_HASH_LIMITS.digestBytes * 2;
  if (typeof digestHex !== "string" || digestHex.length !== expectedDigestHexLen || !HEX_LOWER_RE.test(digestHex)) {
    return { valid: false, reason: "INVALID_DIGEST_HEX" };
  }

  return { valid: true, saltBytes };
}

/**
 * Phân tích cú pháp chuỗi hash mật khẩu theo chế độ strict validation.
 * Hỗ trợ:
 * - Current v2: `pbkdf2-sha256$v2$i=<iterations>,l=32,p=<0|1>$<saltHex>$<derivedHex>`
 * - Legacy v1:  `pbkdf2$sha256$<iterations>$<saltHex>$<derivedHex>`
 *
 * Mọi chuỗi hỏng, phiên bản lạ, salt không hợp lệ, digest sai độ dài hoặc iterations ngoài ngưỡng
 * an toàn [10,000 .. 100,000] đều bị từ chối với `{ valid: false }`.
 *
 * @param {string} storedHash
 * @returns {Object}
 */
export function parsePasswordHash(storedHash) {
  if (typeof storedHash !== "string" || storedHash.length === 0 || storedHash.length > PASSWORD_HASH_LIMITS.maxEncodedLength) {
    return { valid: false, reason: "INVALID_STORED_HASH_TYPE_OR_LENGTH" };
  }
  if (/[\s\0]/.test(storedHash)) {
    return { valid: false, reason: "WHITESPACE_IN_HASH" };
  }

  const parts = storedHash.split("$");
  if (parts.length !== 5) {
    return { valid: false, reason: "INVALID_SEGMENT_COUNT" };
  }

  // Current versioned format v2: pbkdf2-sha256$v2$i=100000,l=32,p=0$saltHex$digestHex
  if (parts[0] === CURRENT_PASSWORD_HASH_ALGORITHM) {
    if (parts[1] !== CURRENT_PASSWORD_HASH_VERSION) {
      return { valid: false, reason: "UNSUPPORTED_HASH_VERSION" };
    }
    const paramCheck = parseStrictV2Params(parts[2]);
    if (!paramCheck.valid) return paramCheck;

    const hexCheck = validateSaltAndDigestHex(parts[3], parts[4]);
    if (!hexCheck.valid) return hexCheck;

    return {
      valid: true,
      algorithm: CURRENT_PASSWORD_HASH_ALGORITHM,
      version: CURRENT_PASSWORD_HASH_VERSION,
      prf: "sha256",
      iterations: paramCheck.iterations,
      digestBytes: paramCheck.digestBytes,
      peppered: paramCheck.peppered,
      saltBytes: hexCheck.saltBytes,
      saltHex: parts[3],
      digestHex: parts[4],
      legacy: false,
    };
  }

  // Legacy format v1: pbkdf2$sha256$<iterations>$<saltHex>$<digestHex>
  if (parts[0] === "pbkdf2" && parts[1] === "sha256") {
    if (!STRICT_UINT_RE.test(parts[2])) {
      return { valid: false, reason: "INVALID_LEGACY_ITERATIONS" };
    }
    const iterations = Number(parts[2]);
    if (
      !Number.isSafeInteger(iterations) ||
      iterations < PASSWORD_HASH_LIMITS.minIterationsLegacy ||
      iterations > PASSWORD_HASH_LIMITS.maxIterations
    ) {
      return { valid: false, reason: "LEGACY_ITERATIONS_OUT_OF_BOUNDS" };
    }

    const hexCheck = validateSaltAndDigestHex(parts[3], parts[4]);
    if (!hexCheck.valid) return hexCheck;

    return {
      valid: true,
      algorithm: "pbkdf2",
      version: "v1",
      prf: "sha256",
      iterations,
      digestBytes: PASSWORD_HASH_LIMITS.digestBytes,
      peppered: false,
      saltBytes: hexCheck.saltBytes,
      saltHex: parts[3],
      digestHex: parts[4],
      legacy: true,
    };
  }

  return { valid: false, reason: "UNSUPPORTED_ALGORITHM" };
}

async function derivePbkdf2Bits(password, salt, iterations) {
  const passwordKey = await crypto.subtle.importKey(
    "raw",
    encoder.encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );

  const derivedBits = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      salt,
      iterations,
      hash: "SHA-256",
    },
    passwordKey,
    PASSWORD_HASH_LIMITS.digestBytes * 8,
  );

  return new Uint8Array(derivedBits);
}

async function applyPostKdfPepper(derivedBytes, pepper) {
  const payload = new Uint8Array(PEPPER_DOMAIN_PREFIX.byteLength + derivedBytes.byteLength);
  payload.set(PEPPER_DOMAIN_PREFIX, 0);
  payload.set(derivedBytes, PEPPER_DOMAIN_PREFIX.byteLength);

  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(pepper),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, payload);
  return new Uint8Array(sig);
}

/**
 * Băm mật khẩu bằng PBKDF2-HMAC-SHA256 (100,000 iterations, salt 16-byte ngẫu nhiên, digest 32-byte)
 * kết hợp lớp keyed HMAC-SHA256 Pepper nếu Worker secret `PASSWORD_PEPPER` được truyền vào.
 *
 * Định dạng v2: `pbkdf2-sha256$v2$i=<iterations>,l=32,p=<0|1>$<saltHex>$<derivedHex>`
 *
 * @param {string} password Mật khẩu gốc
 * @param {number|{ iterations?: number, saltBytes?: number, pepper?: string }} [iterationsOrOptions=100000]
 * @returns {Promise<string>} Chuỗi hash chuẩn v2
 */
export async function hashPassword(password, iterationsOrOptions = PASSWORD_HASH_LIMITS.defaultIterations) {
  if (typeof password !== "string" || password.length === 0) {
    throw new TypeError("Password must be a non-empty string");
  }
  if (encoder.encode(password).byteLength > PASSWORD_HASH_LIMITS.maxPasswordBytes) {
    throw new RangeError("Password exceeds maximum byte budget");
  }

  let iterations = PASSWORD_HASH_LIMITS.defaultIterations;
  let saltBytes = PASSWORD_HASH_LIMITS.defaultSaltBytes;
  let pepper = "";

  if (typeof iterationsOrOptions === "number") {
    iterations = iterationsOrOptions;
  } else if (iterationsOrOptions && typeof iterationsOrOptions === "object") {
    if (iterationsOrOptions.iterations !== undefined) iterations = iterationsOrOptions.iterations;
    if (iterationsOrOptions.saltBytes !== undefined) saltBytes = iterationsOrOptions.saltBytes;
    if (typeof iterationsOrOptions.pepper === "string") pepper = iterationsOrOptions.pepper;
  } else if (iterationsOrOptions !== undefined) {
    throw new TypeError("Invalid hashPassword options");
  }

  if (
    !Number.isSafeInteger(iterations) ||
    iterations < PASSWORD_HASH_LIMITS.minIterationsLegacy ||
    iterations > PASSWORD_HASH_LIMITS.maxIterations
  ) {
    throw new RangeError(
      `PBKDF2 iterations must be an integer between ${PASSWORD_HASH_LIMITS.minIterationsLegacy} and ${PASSWORD_HASH_LIMITS.maxIterations}`,
    );
  }
  if (
    !Number.isSafeInteger(saltBytes) ||
    saltBytes < PASSWORD_HASH_LIMITS.minSaltBytes ||
    saltBytes > PASSWORD_HASH_LIMITS.maxSaltBytes
  ) {
    throw new RangeError(
      `Salt length must be an integer between ${PASSWORD_HASH_LIMITS.minSaltBytes} and ${PASSWORD_HASH_LIMITS.maxSaltBytes} bytes`,
    );
  }

  const salt = crypto.getRandomValues(new Uint8Array(saltBytes));
  const pbkdfBytes = await derivePbkdf2Bits(password, salt, iterations);
  const finalBytes = pepper.length > 0 ? await applyPostKdfPepper(pbkdfBytes, pepper) : pbkdfBytes;
  const pepperFlag = pepper.length > 0 ? 1 : 0;

  return `${CURRENT_PASSWORD_HASH_ALGORITHM}$${CURRENT_PASSWORD_HASH_VERSION}$i=${iterations},l=${PASSWORD_HASH_LIMITS.digestBytes},p=${pepperFlag}$${bufferToHex(salt)}$${bufferToHex(finalBytes)}`;
}

/**
 * Xác thực mật khẩu chi tiết (trả về kết quả, trạng thái pepper rotation & nhu cầu rehash).
 * @param {string} password
 * @param {string} storedHash
 * @param {Object} [options={}]
 * @returns {Promise<{ valid: boolean, needsUpgrade: boolean, matchedPreviousPepper: boolean, parsedVersion: string|null, reason?: string }>}
 */
export async function verifyPasswordDetailed(password, storedHash, options = {}) {
  if (typeof password !== "string" || password.length === 0 || typeof storedHash !== "string") {
    return { valid: false, needsUpgrade: false, matchedPreviousPepper: false, parsedVersion: null, reason: "INVALID_INPUT" };
  }
  if (encoder.encode(password).byteLength > PASSWORD_HASH_LIMITS.maxPasswordBytes) {
    return { valid: false, needsUpgrade: false, matchedPreviousPepper: false, parsedVersion: null, reason: "PASSWORD_TOO_LONG" };
  }

  const parsed = parsePasswordHash(storedHash);
  if (!parsed.valid) {
    return { valid: false, needsUpgrade: false, matchedPreviousPepper: false, parsedVersion: null, reason: parsed.reason };
  }

  const currentPepper = typeof options?.pepper === "string" && options.pepper.length > 0 ? options.pepper : "";
  const prevList = Array.isArray(options?.previousPeppers)
    ? options.previousPeppers.filter((p) => typeof p === "string" && p.length > 0 && p !== currentPepper)
    : [];

  if (parsed.peppered && !currentPepper && prevList.length === 0) {
    // Fail-closed: hash đòi hỏi secret pepper nhưng môi trường không cung cấp key.
    return {
      valid: false,
      needsUpgrade: false,
      matchedPreviousPepper: false,
      parsedVersion: parsed.version,
      reason: "PEPPER_REQUIRED_UNAVAILABLE",
    };
  }

  try {
    const salt = hexToBuffer(parsed.saltHex);
    const pbkdfBytes = await derivePbkdf2Bits(password, salt, parsed.iterations);

    if (!parsed.peppered) {
      const checkHex = bufferToHex(pbkdfBytes);
      const isMatch = timingSafeEqual(parsed.digestHex, checkHex);
      if (!isMatch) {
        return { valid: false, needsUpgrade: false, matchedPreviousPepper: false, parsedVersion: parsed.version };
      }
      return {
        valid: true,
        needsUpgrade: needsRehash(storedHash, options),
        matchedPreviousPepper: false,
        parsedVersion: parsed.version,
      };
    }

    // Peppered mode (p=1): một lượt PBKDF2, sau đó kiểm tra current pepper trước rồi mới tới previous peppers.
    if (currentPepper) {
      const currentMacHex = bufferToHex(await applyPostKdfPepper(pbkdfBytes, currentPepper));
      if (timingSafeEqual(parsed.digestHex, currentMacHex)) {
        return {
          valid: true,
          needsUpgrade: needsRehash(storedHash, options),
          matchedPreviousPepper: false,
          parsedVersion: parsed.version,
        };
      }
    }

    for (const oldPepper of prevList) {
      const prevMacHex = bufferToHex(await applyPostKdfPepper(pbkdfBytes, oldPepper));
      if (timingSafeEqual(parsed.digestHex, prevMacHex)) {
        return {
          valid: true,
          needsUpgrade: true,
          matchedPreviousPepper: Boolean(currentPepper),
          parsedVersion: parsed.version,
        };
      }
    }

    return { valid: false, needsUpgrade: false, matchedPreviousPepper: false, parsedVersion: parsed.version };
  } catch {
    return { valid: false, needsUpgrade: false, matchedPreviousPepper: false, parsedVersion: parsed.version, reason: "VERIFY_ERROR" };
  }
}

/**
 * Xác thực mật khẩu so với chuỗi hash đã lưu trong database.
 * @param {string} password Mật khẩu người dùng nhập
 * @param {string} storedHash Chuỗi hash đã lưu (v2 hoặc legacy v1)
 * @param {Object} [options={}]
 * @returns {Promise<boolean>}
 */
export async function verifyPassword(password, storedHash, options = {}) {
  const res = await verifyPasswordDetailed(password, storedHash, options);
  return res.valid;
}

/**
 * Kiểm tra xem chuỗi hash mật khẩu có cần được nâng cấp (rehash) hay không.
 * Hỗ trợ nâng cấp cơ hội (Opportunistic Hash Upgrading) khi:
 * - Hash đang ở định dạng legacy v1 (`pbkdf2$sha256$...`), hoặc
 * - Số vòng lặp < mục tiêu (mặc định 100,000), hoặc
 * - Môi trường đã cấu hình `PASSWORD_PEPPER` nhưng hash chưa có `p=1`.
 *
 * @param {string} storedHash Chuỗi hash lưu trong DB
 * @param {number|{ targetIterations?: number, iterations?: number, pepper?: string, requirePepper?: boolean }} [targetOrOptions=100000]
 * @returns {boolean}
 */
export function needsRehash(storedHash, targetOrOptions = PASSWORD_HASH_LIMITS.defaultIterations) {
  const parsed = parsePasswordHash(storedHash);
  if (!parsed.valid) return true;

  let targetIterations = PASSWORD_HASH_LIMITS.defaultIterations;
  let wantsPepper = false;

  if (typeof targetOrOptions === "number") {
    targetIterations = targetOrOptions;
  } else if (targetOrOptions && typeof targetOrOptions === "object") {
    if (typeof targetOrOptions.targetIterations === "number") {
      targetIterations = targetOrOptions.targetIterations;
    } else if (typeof targetOrOptions.iterations === "number") {
      targetIterations = targetOrOptions.iterations;
    }
    wantsPepper = Boolean(
      targetOrOptions.requirePepper ||
      (typeof targetOrOptions.pepper === "string" && targetOrOptions.pepper.length > 0),
    );
  }

  const effectiveTarget = Math.min(
    Math.max(targetIterations, PASSWORD_HASH_LIMITS.minIterationsLegacy),
    PASSWORD_HASH_LIMITS.maxIterations,
  );

  if (parsed.algorithm !== CURRENT_PASSWORD_HASH_ALGORITHM || parsed.version !== CURRENT_PASSWORD_HASH_VERSION) {
    return true;
  }
  if (parsed.iterations < effectiveTarget) {
    return true;
  }
  if (wantsPepper && !parsed.peppered) {
    return true;
  }
  return false;
}

/**
 * Tính mã xác thực tin nhắn HMAC-SHA256 (dùng cho xác minh chữ ký webhook PayOS, MoMo, SePay).
 * @param {string} key Khóa bí mật (secret key / checksum key)
 * @param {string} data Dữ liệu cần ký
 * @returns {Promise<string>} Chuỗi hex chữ ký HMAC-SHA256 (chữ thường)
 */
export async function hmacSha256(key, data) {
  const keyBuffer = typeof key === "string" ? encoder.encode(key) : key;
  const dataBuffer = typeof data === "string" ? encoder.encode(data) : data;

  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    keyBuffer,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );

  const signature = await crypto.subtle.sign("HMAC", cryptoKey, dataBuffer);
  return bufferToHex(signature);
}
