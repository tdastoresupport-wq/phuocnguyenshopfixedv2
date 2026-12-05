/**
 * Provider Adapter: SePay (Tự động hóa thanh toán chuyển khoản ngân hàng qua VietQR & Webhook).
 *
 * Tài liệu tham khảo chính thức:
 * https://developer.sepay.vn/
 *
 * Tiêu chuẩn bảo mật:
 * - Xác thực Webhook qua API Token bí mật (HTTP Authorization header: 'Apikey <TOKEN>' hoặc 'Bearer <TOKEN>').
 * - So sánh chuỗi xác thực bằng timingSafeEqual chống timing attacks.
 * - Kiểm tra chiều giao dịch transferType === 'in' (tiền vào tài khoản); từ chối hoặc không mặc định 'in' nếu thiếu/sai.
 * - Kiểm tra số tiền nghiêm ngặt (số nguyên dương VND, chặn NaN/float/số âm/quá lớn).
 * - Trích xuất mã đối soát từ 'code' hoặc 'content'/'description' bằng Regex chuẩn (ZX-... cho đơn hàng, ZXT-... cho nạp ví).
 * - Không chấp nhận chuỗi nội dung tùy tiện không chứa mã hợp lệ.
 * - Đối soát tài khoản ngân hàng thụ hưởng nếu hệ thống có cấu hình.
 */

import { PaymentProviderInterface } from "../payment.interface.js";
import { sha256, timingSafeEqual } from "../../lib/crypto.js";
import { ValidationError } from "../../lib/errors.js";

/**
 * Xác thực và phân tích số tiền VND nguyên dương chuẩn xác.
 * @param {any} rawVal
 * @returns {number|null} Số nguyên VND hoặc null nếu không hợp lệ
 */
function parseStrictVndAmount(rawVal) {
  if (rawVal === undefined || rawVal === null || rawVal === "") return null;
  let num;
  if (typeof rawVal === "number") {
    num = rawVal;
  } else if (typeof rawVal === "string") {
    const trimmed = rawVal.trim();
    // VND chỉ chấp nhận chữ số nguyên dương, không chấp nhận dấu phẩy, dấu chấm, dấu trừ, số khoa học (e)
    if (!/^[0-9]+$/.test(trimmed)) return null;
    num = Number(trimmed);
  } else {
    return null;
  }
  // Giới hạn an toàn: Số nguyên an toàn JS, lớn hơn 0 và không vượt quá 1.000 tỷ VND
  if (!Number.isSafeInteger(num) || num <= 0 || num > 1_000_000_000_000) {
    return null;
  }
  return num;
}

export class SePayPaymentProvider extends PaymentProviderInterface {
  constructor() {
    super("sepay", "SePay (Chuyển khoản VietQR Tự động)");
  }

  /**
   * Kiểm tra cấu hình: Cần có Token/Secret VÀ thông tin tài khoản ngân hàng thụ hưởng.
   * Fail-closed: Nếu thiếu bất kỳ thông tin nào, không cho phép hoạt động.
   */
  isConfigured(env) {
    const hasSecret = Boolean(env?.SEPAY_API_TOKEN || env?.SEPAY_WEBHOOK_SECRET);
    const hasBank = Boolean(env?.SEPAY_BANK_CODE && env?.SEPAY_BANK_ACCOUNT && env?.SEPAY_BANK_ACCOUNT_NAME);
    return hasSecret && hasBank;
  }

  /**
   * Tạo phiên thanh toán SePay:
   * - Sinh mã VietQR có gắn sẵn số tiền và mã đơn hàng vào nội dung chuyển khoản.
   * - Fail-closed nếu chưa cấu hình tài khoản thụ hưởng thật (không dùng fallback fake STK).
   */
  async createPayment({ order, env }) {
    const bankCode = env?.SEPAY_BANK_CODE;
    const accountNumber = env?.SEPAY_BANK_ACCOUNT;
    const accountName = env?.SEPAY_BANK_ACCOUNT_NAME;

    if (!bankCode || !accountNumber || !accountName) {
      throw new ValidationError(
        "Cổng thanh toán tự động VietQR chưa được cấu hình tài khoản ngân hàng thụ hưởng (SEPAY_BANK_CODE, SEPAY_BANK_ACCOUNT, SEPAY_BANK_ACCOUNT_NAME)."
      );
    }

    const amount = order.total_amount;
    const memo = order.order_code;

    // VietQR URL Quicklink chuẩn tích hợp SePay
    const qrCodeUrl = `https://img.vietqr.io/image/${bankCode}-${accountNumber}-compact2.png?amount=${amount}&addInfo=${encodeURIComponent(memo)}&accountName=${encodeURIComponent(accountName)}`;

    return {
      provider: "sepay",
      paymentReference: memo,
      qrCodeUrl,
      instructions: `Vui lòng quét mã VietQR hoặc chuyển khoản đúng ${amount.toLocaleString("vi-VN")} VND tới STK ${accountNumber} (${bankCode} - ${accountName}) với nội dung: ${memo}. Hệ thống sẽ tự động kích hoạt sau khi nhận được tiền (30 giây - 2 phút).`,
      bankAccount: {
        bankName: bankCode,
        accountNumber,
        accountName,
        amount,
        memo,
      },
      metadata: {
        provider: "sepay",
        orderCode: order.order_code,
      },
    };
  }

  /**
   * Xác minh Webhook từ SePay:
   * SePay gửi token xác thực qua header:
   * - `Authorization: Apikey <SEPAY_API_TOKEN>` hoặc `Authorization: Bearer <SEPAY_API_TOKEN>`
   * - Hoặc custom header `X-SePay-Token: <TOKEN>`
   * Từ chối các scheme không hỗ trợ (Basic, Digest, v.v.).
   */
  async verifyWebhook({ headers, env }) {
    const expectedToken = env?.SEPAY_API_TOKEN || env?.SEPAY_WEBHOOK_SECRET;
    if (!expectedToken) {
      return {
        isValid: false,
        error: "SePay API Token / Secret chưa được cấu hình trên hệ thống.",
      };
    }

    const authHeader = (headers.get("Authorization") || headers.get("authorization") || "").trim();
    const customHeader = (headers.get("X-SePay-Token") || headers.get("x-sepay-token") || "").trim();

    let providedToken = "";
    const apikeyMatch = authHeader.match(/^apikey\s+(.+)$/i);
    const bearerMatch = authHeader.match(/^bearer\s+(.+)$/i);

    if (apikeyMatch) {
      providedToken = apikeyMatch[1].trim();
    } else if (bearerMatch) {
      providedToken = bearerMatch[1].trim();
    } else if (customHeader) {
      providedToken = customHeader;
    } else if (authHeader && !authHeader.includes(" ")) {
      // Cho phép raw token không kèm prefix scheme nếu merchant cấu hình custom
      providedToken = authHeader;
    } else if (authHeader) {
      // Scheme không được hỗ trợ (ví dụ Basic ...)
      return {
        isValid: false,
        error: "Cơ chế xác thực Authorization header không được hỗ trợ bởi SePay webhook.",
      };
    }

    if (!providedToken) {
      return {
        isValid: false,
        error: "Thiếu Authorization header hoặc X-SePay-Token từ SePay Webhook.",
      };
    }

    // Băm SHA-256 trước khi so sánh bằng timingSafeEqual để chuẩn hóa độ dài 64 hex,
    // tránh rò rỉ độ dài expectedToken khi so sánh token bí mật có độ dài biến thiên.
    const [providedDigest, expectedDigest] = await Promise.all([
      sha256(providedToken),
      sha256(expectedToken),
    ]);
    const isTokenMatch = timingSafeEqual(providedDigest, expectedDigest);
    if (!isTokenMatch) {
      return {
        isValid: false,
        error: "Chữ ký / API Token từ SePay Webhook không chính xác.",
      };
    }

    return { isValid: true };
  }

  /**
   * Chuẩn hóa Webhook payload từ SePay:
   * Payload mẫu theo tài liệu developer.sepay.vn:
   * {
   *   "id": 123456,
   *   "gateway": "MBBank",
   *   "transactionDate": "2026-10-31 22:00:00",
   *   "accountNumber": "0987654321",
   *   "code": "ZX-2610-A1B2C",
   *   "content": "ZX-2610-A1B2C thanh toan",
   *   "transferType": "in",
   *   "transferAmount": 150000,
   *   "referenceCode": "MB_REF_123456"
   * }
   */
  parseWebhookPayload(parsedBody, headers, env) {
    if (!parsedBody || typeof parsedBody !== "object") {
      throw new Error("Payload SePay không đúng định dạng JSON.");
    }

    const rawId = parsedBody.id || parsedBody.transaction_id || parsedBody.referenceCode;
    if (!rawId) {
      throw new Error("Payload SePay thiếu định danh giao dịch (id / referenceCode).");
    }

    const providerEventId = String(rawId);
    const providerTransactionId = parsedBody.referenceCode ? String(parsedBody.referenceCode) : providerEventId;

    // 1. Kiểm tra chiều giao dịch transferType: BẮT BUỘC là 'in' hoặc 'incoming', tuyệt đối không ngầm định 'in' nếu thiếu
    const rawTransferType = parsedBody.transferType ?? parsedBody.transfer_type;
    const transferType = rawTransferType ? String(rawTransferType).toLowerCase().trim() : "unknown";
    const isIncoming = transferType === "in" || transferType === "incoming";

    // 2. Kiểm tra số tiền chuyển khoản nghiêm ngặt
    const rawAmount = parsedBody.transferAmount ?? parsedBody.transfer_amount ?? parsedBody.amount;
    const parsedAmount = parseStrictVndAmount(rawAmount);
    const amount = parsedAmount !== null ? parsedAmount : 0;
    const isAmountValid = parsedAmount !== null && parsedAmount > 0;

    // 3. Kiểm tra đơn vị tiền tệ nếu có
    const rawCurrency = parsedBody.currency ? String(parsedBody.currency).toUpperCase().trim() : "VND";
    const isCurrencyValid = rawCurrency === "VND";

    // 4. Kiểm tra tài khoản ngân hàng thụ hưởng (nếu cấu hình yêu cầu đối soát tài khoản)
    const configuredAccount = env?.SEPAY_BANK_ACCOUNT ? String(env.SEPAY_BANK_ACCOUNT).trim().replace(/[\s-]/g, "") : null;
    const receivedAccount = (parsedBody.accountNumber ?? parsedBody.account_number)
      ? String(parsedBody.accountNumber ?? parsedBody.account_number).trim().replace(/[\s-]/g, "")
      : null;
    let accountMismatch = false;
    if (configuredAccount && receivedAccount && receivedAccount !== configuredAccount) {
      accountMismatch = true;
    }

    // 5. Trích xuất mã đối soát: Ưu tiên trường 'code' do SePay bóc tách, sau đó quét 'content' và 'description'
    const codeCandidates = [
      parsedBody.code,
      parsedBody.content,
      parsedBody.description,
    ].filter(Boolean).map(String);

    const mergedContent = codeCandidates.join(" ");

    // Regex nhận diện mã nạp ví (ZXT-...) và mã đơn hàng (ZX-...)
    const topupMatch = mergedContent.match(/\bZXT-[0-9]{4,5}-[A-Z0-9]+\b/i) || mergedContent.match(/\bZXT-[A-Z0-9-]+\b/i);
    const orderMatch = mergedContent.match(/\bZX-[0-9]{4,5}-[A-Z0-9]+\b/i) || mergedContent.match(/\bZX-[A-Z0-9-]+\b/i);

    let referenceCode = "";
    let referenceType = "unknown";

    if (topupMatch) {
      referenceCode = topupMatch[0].toUpperCase();
      referenceType = "wallet_topup";
    } else if (orderMatch) {
      referenceCode = orderMatch[0].toUpperCase();
      referenceType = "order";
    } else {
      // Hỗ trợ mã không dấu gạch nối (ví dụ ngân hàng tự bỏ dấu: ZX2610A1B2C hoặc ZXT2610A1B2C)
      const topupNoDash = mergedContent.match(/\bZXT[0-9]{4,5}[A-Z0-9]+\b/i);
      const orderNoDash = mergedContent.match(/\bZX[0-9]{4,5}[A-Z0-9]+\b/i);
      if (topupNoDash) {
        referenceCode = topupNoDash[0].toUpperCase();
        referenceType = "wallet_topup";
      } else if (orderNoDash) {
        referenceCode = orderNoDash[0].toUpperCase();
        referenceType = "order";
      } else {
        // Không nhận diện được mã đối soát hợp lệ: Tuyệt đối không chấp nhận nội dung tùy ý
        referenceCode = "";
        referenceType = "unknown";
      }
    }

    const isSuccess = Boolean(
      isIncoming &&
      isAmountValid &&
      isCurrencyValid &&
      !accountMismatch &&
      referenceType !== "unknown" &&
      referenceCode
    );

    return {
      providerEventId,
      eventType: referenceType === "wallet_topup" ? "sepay.wallet_topup" : "sepay.transfer_in",
      orderCode: referenceCode,
      paymentReference: referenceCode,
      referenceType,
      transferType,
      amount,
      currency: "VND",
      isSuccess,
      accountMismatch,
      currencyMismatch: !isCurrencyValid,
      amountInvalid: !isAmountValid,
      providerTransactionId,
      rawMetadata: {
        gateway: parsedBody.gateway,
        accountNumber: parsedBody.accountNumber,
        transactionDate: parsedBody.transactionDate,
        rawContent: mergedContent,
        rawTransferType,
        rawAmount,
        rawCurrency,
      },
    };
  }
}
