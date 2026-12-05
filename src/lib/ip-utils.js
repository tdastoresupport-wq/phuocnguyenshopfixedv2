/**
 * Tiện ích phân tích, chuẩn hóa và đối chiếu IPv4, IPv6, CIDR thuần JavaScript (Workers-compatible).
 * Không phụ thuộc module Node hay regex mong manh; xử lý bit-level BigInt chính xác.
 */

const IPV4_MAX = 0xffffffffn;
const IPV6_MAX = (1n << 128n) - 1n;
const IPV4_MAPPED_HIGH_PREFIX = 0xffffn;

/**
 * Phân tích IPv4 strict dotted-quad (không cho phép leading zero / hex / octal).
 * @param {string} raw
 * @returns {{ version: 4, int: bigint, canonical: string } | null}
 */
export function parseIpv4(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!/^(?:\d{1,3}\.){3}\d{1,3}$/.test(trimmed)) return null;

  const parts = trimmed.split(".");
  let value = 0n;
  const canonicalParts = [];
  for (const part of parts) {
    if (part.length > 1 && part.startsWith("0")) return null;
    const num = Number(part);
    if (!Number.isInteger(num) || num < 0 || num > 255) return null;
    value = (value << 8n) | BigInt(num);
    canonicalParts.push(String(num));
  }
  return {
    version: 4,
    int: value,
    canonical: canonicalParts.join("."),
  };
}

/**
 * Định dạng 32-bit BigInt sang chuỗi IPv4 chuẩn.
 * @param {bigint} value
 * @returns {string}
 */
export function formatIpv4(value) {
  return [
    Number((value >> 24n) & 0xffn),
    Number((value >> 16n) & 0xffn),
    Number((value >> 8n) & 0xffn),
    Number(value & 0xffn),
  ].join(".");
}

/**
 * Phân tích nhóm hex IPv6 (kể cả :: rút gọn và IPv4-mapped cuối chuỗi).
 * @param {string} raw
 * @returns {{ version: 6, int: bigint, canonical: string } | null}
 */
export function parseIpv6(raw) {
  if (typeof raw !== "string") return null;
  let trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed.includes("%") || !trimmed.includes(":")) return null;

  // Hỗ trợ dạng IPv4-mapped ở cuối (vd: ::ffff:192.0.2.128)
  const lastColon = trimmed.lastIndexOf(":");
  const tail = trimmed.slice(lastColon + 1);
  if (tail.includes(".")) {
    const v4 = parseIpv4(tail);
    if (!v4) return null;
    const hi = Number((v4.int >> 16n) & 0xffffn).toString(16);
    const lo = Number(v4.int & 0xffffn).toString(16);
    trimmed = `${trimmed.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const doubleColonParts = trimmed.split("::");
  if (doubleColonParts.length > 2) return null;

  let groups = [];
  if (doubleColonParts.length === 2) {
    const left = doubleColonParts[0] ? doubleColonParts[0].split(":") : [];
    const right = doubleColonParts[1] ? doubleColonParts[1].split(":") : [];
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    groups = [...left, ...new Array(missing).fill("0"), ...right];
  } else {
    groups = trimmed.split(":");
    if (groups.length !== 8) return null;
  }

  if (groups.length !== 8) return null;

  let value = 0n;
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    value = (value << 16n) | BigInt(parseInt(g, 16));
  }

  return {
    version: 6,
    int: value,
    canonical: formatIpv6(value),
  };
}

/**
 * Định dạng 128-bit BigInt sang chuỗi IPv6 chuẩn RFC 5952.
 * @param {bigint} value
 * @returns {string}
 */
export function formatIpv6(value) {
  const hextets = [];
  for (let i = 7; i >= 0; i -= 1) {
    const part = Number((value >> BigInt(i * 16)) & 0xffffn).toString(16);
    hextets.push(part);
  }

  // Tìm chuỗi liên tiếp các "0" dài nhất (>= 2) để rút gọn ::
  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;

  for (let i = 0; i < 8; i += 1) {
    if (hextets[i] === "0") {
      if (curStart === -1) curStart = i;
      curLen += 1;
      if (curLen > bestLen) {
        bestStart = curStart;
        bestLen = curLen;
      }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }

  if (bestLen < 2) {
    return hextets.join(":");
  }

  const left = hextets.slice(0, bestStart).join(":");
  const right = hextets.slice(bestStart + bestLen).join(":");
  return `${left}::${right}`;
}

/**
 * Chuẩn hóa một địa chỉ IP đơn lẻ (IPv4, IPv6, và IPv4-mapped IPv6 ::ffff:0:0/96 -> IPv4).
 * @param {string} raw
 * @returns {{ version: 4 | 6, int: bigint, canonical: string, mappedFromIpv6?: boolean, originalV6Int?: bigint } | null}
 */
export function canonicalizeIp(raw) {
  const v4 = parseIpv4(raw);
  if (v4) return v4;

  const v6 = parseIpv6(raw);
  if (!v6) return null;

  // Chuẩn hóa IPv4-mapped IPv6 (::ffff:a.b.c.d hoặc ::ffff:xxxx:yyyy) về IPv4 tương ứng
  // để ngăn bypass blocklist / allowlist / private-IP checks bằng ký hiệu v6.
  if ((v6.int >> 32n) === IPV4_MAPPED_HIGH_PREFIX) {
    const v4Int = v6.int & IPV4_MAX;
    return {
      version: 4,
      int: v4Int,
      canonical: formatIpv4(v4Int),
      mappedFromIpv6: true,
      originalV6Int: v6.int,
    };
  }

  return v6;
}

/**
 * Tạo bitmask cho prefix CIDR.
 * @param {number} bitsTotal 32 hoặc 128
 * @param {number} prefix
 * @returns {bigint}
 */
function buildPrefixMask(bitsTotal, prefix) {
  if (prefix === 0) return 0n;
  const max = bitsTotal === 32 ? IPV4_MAX : IPV6_MAX;
  const shift = BigInt(bitsTotal - prefix);
  return (max << shift) & max;
}

/**
 * Phân tích IP đơn hoặc dải CIDR từ quản trị viên.
 * Bảo vệ chống nhập CIDR quá rộng (/0../15 với IPv4 hoặc /0../47 với IPv6).
 *
 * @param {string} raw
 * @param {{ minIpv4Prefix?: number, minIpv6Prefix?: number }} [options]
 * @returns {{
 *   target: string,
 *   scopeType: "ip" | "cidr",
 *   version: 4 | 6,
 *   prefix: number,
 *   networkInt: bigint,
 *   maskInt: bigint
 * } | null}
 */
export function parseTargetIpOrCidr(raw, options = {}) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128) return null;

  const minV4 = Number.isInteger(options.minIpv4Prefix) ? options.minIpv4Prefix : 16;
  const minV6 = Number.isInteger(options.minIpv6Prefix) ? options.minIpv6Prefix : 48;

  if (!trimmed.includes("/")) {
    const parsed = canonicalizeIp(trimmed);
    if (!parsed) return null;
    const prefix = parsed.version === 4 ? 32 : 128;
    return {
      target: parsed.canonical,
      scopeType: "ip",
      version: parsed.version,
      prefix,
      networkInt: parsed.int,
      maskInt: parsed.version === 4 ? IPV4_MAX : IPV6_MAX,
    };
  }

  const slashParts = trimmed.split("/");
  if (slashParts.length !== 2) return null;
  const [ipPart, prefixPart] = slashParts;
  if (!ipPart || /\s/.test(ipPart) || !/^(?:0|[1-9]\d{0,2})$/.test(prefixPart)) {
    return null;
  }

  const prefix = Number(prefixPart);
  const parsedV4 = parseIpv4(ipPart);
  const parsedV6 = parsedV4 ? null : parseIpv6(ipPart);
  if (!parsedV4 && !parsedV6) return null;

  // Chuẩn hóa IPv4-mapped IPv6 CIDR (::ffff:a.b.c.d/96..128) sang IPv4 /0..32
  let version;
  let effectiveInt;
  let effectivePrefix;
  if (parsedV4) {
    version = 4;
    effectiveInt = parsedV4.int;
    effectivePrefix = prefix;
  } else if ((parsedV6.int >> 32n) === IPV4_MAPPED_HIGH_PREFIX && prefix >= 96 && prefix <= 128) {
    version = 4;
    effectiveInt = parsedV6.int & IPV4_MAX;
    effectivePrefix = prefix - 96;
  } else {
    version = 6;
    effectiveInt = parsedV6.int;
    effectivePrefix = prefix;
  }

  const maxPrefix = version === 4 ? 32 : 128;
  const minPrefix = version === 4 ? minV4 : minV6;

  if (!Number.isInteger(effectivePrefix) || effectivePrefix < minPrefix || effectivePrefix > maxPrefix) {
    return null;
  }

  const mask = buildPrefixMask(maxPrefix, effectivePrefix);
  const network = effectiveInt & mask;
  const canonicalNetwork = version === 4 ? formatIpv4(network) : formatIpv6(network);

  if (effectivePrefix === maxPrefix) {
    return {
      target: canonicalNetwork,
      scopeType: "ip",
      version,
      prefix: effectivePrefix,
      networkInt: network,
      maskInt: mask,
    };
  }

  return {
    target: `${canonicalNetwork}/${effectivePrefix}`,
    scopeType: "cidr",
    version,
    prefix: effectivePrefix,
    networkInt: network,
    maskInt: mask,
  };
}

/**
 * Kiểm tra IP quan sát được có trùng khớp một target (IP đơn hoặc CIDR) không.
 * @param {string} ipRaw
 * @param {string} targetRaw
 * @returns {boolean}
 */
export function ipMatchesTarget(ipRaw, targetRaw) {
  const ip = canonicalizeIp(ipRaw);
  const target = parseTargetIpOrCidr(targetRaw, { minIpv4Prefix: 0, minIpv6Prefix: 0 });
  if (!ip || !target) return false;
  if (ip.version === target.version) {
    return (ip.int & target.maskInt) === target.networkInt;
  }
  if (ip.mappedFromIpv6 && typeof ip.originalV6Int === "bigint" && target.version === 6) {
    return (ip.originalV6Int & target.maskInt) === target.networkInt;
  }
  return false;
}

/**
 * Kiểm tra hai IP hoặc CIDR bất kỳ có giao nhau không (đối xứng: bao gồm tập con, tập cha hoặc trùng nhau).
 * @param {string} targetARaw
 * @param {string} targetBRaw
 * @returns {boolean}
 */
export function cidrsOverlap(targetARaw, targetBRaw) {
  const a = parseTargetIpOrCidr(targetARaw, { minIpv4Prefix: 0, minIpv6Prefix: 0 });
  const b = parseTargetIpOrCidr(targetBRaw, { minIpv4Prefix: 0, minIpv6Prefix: 0 });
  if (!a || !b || a.version !== b.version) return false;
  const broaderMask = a.prefix <= b.prefix ? a.maskInt : b.maskInt;
  return (a.networkInt & broaderMask) === (b.networkInt & broaderMask);
}

/**
 * Kiểm tra IP có khớp bất kỳ entry nào trong mảng IP/CIDR hay không.
 * @param {string} ipRaw
 * @param {Array<string>} targets
 * @returns {boolean}
 */
export function ipMatchesAny(ipRaw, targets) {
  if (!ipRaw || !Array.isArray(targets) || targets.length === 0) return false;
  for (const item of targets) {
    if (ipMatchesTarget(ipRaw, item)) return true;
  }
  return false;
}

const RESERVED_OR_PRIVATE_RANGES = [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "224.0.0.0/4",
  "240.0.0.0/4",
  "::/128",
  "::1/128",
  "fc00::/7",
  "fe80::/10",
  "ff00::/8",
];

/**
 * Kiểm tra IP hoặc dải CIDR có thuộc loopback / nội bộ / không định tuyến.
 * Dùng để ngăn hệ thống auto-block nhầm địa chỉ loopback / proxy nội bộ.
 * @param {string} ipOrCidr
 * @returns {boolean}
 */
export function isPrivateOrReservedIp(ipOrCidr) {
  const parsed = parseTargetIpOrCidr(ipOrCidr, { minIpv4Prefix: 0, minIpv6Prefix: 0 });
  if (!parsed) return false;
  return RESERVED_OR_PRIVATE_RANGES.some((range) => cidrsOverlap(parsed.target, range));
}
