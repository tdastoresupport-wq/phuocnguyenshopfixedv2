/**
 * Provider Adapter: PayOS (Cổng thanh toán tự động VietQR & Open Banking).
 *
 * Tiêu chuẩn bảo mật:
 * - Chữ ký số HMAC-SHA256 tạo từ chuỗi dữ liệu sắp xếp khóa chữ cái tăng dần.
 * - Xác minh Webhook bằng PAYOS_CHECKSUM_KEY thông qua timingSafeEqual.
 * - Kiểm tra khớp mã đơn hàng và số tiền nguyên VND nghiêm ngặt.
 */

import { PaymentProviderInterface } from "../payment.interface.js";
import { hmacSha256, timingSafeEqual, sha256 } from "../../lib/crypto.js";
import { ServiceUnavailableError } from "../../lib/errors.js";

export function createPayosSignatureString(data) {
  const sortedKeys = Object.keys(data).sort();
  const pairs = [];

  for (const key of sortedKeys) {
    const val = data[key];
    if (val !== undefined && val !== null && val !== "") {
      pairs.push(`${key}=${val}`);
    }
  }

  return pairs.join("&");
}

function extractPayosReference(rawDescription) {
  const text = String(rawDescription || "").trim();
  const topupMatch = text.match(/\bZXT-[0-9]{4,5}-[A-Z0-9]+\b/i) || text.match(/\bZXT[0-9]{4,5}[A-Z0-9]+\b/i);
  if (topupMatch) {
    return { code: topupMatch[0].toUpperCase(), referenceType: "wallet_topup" };
  }
  const orderMatch = text.match(/\bZX-[0-9]{4,5}-[A-Z0-9]+\b/i) || text.match(/\bZX[0-9]{4,5}[A-Z0-9]+\b/i);
  if (orderMatch) {
    return { code: orderMatch[0].toUpperCase(), referenceType: "order" };
  }
  return { code: "", referenceType: "unknown" };
}

export class PayOSPaymentProvider extends PaymentProviderInterface {
  constructor() {
    super("payos", "PayOS (Cổng Thanh Toán Tự Động VietQR)");
  }

  isConfigured(env) {
    return Boolean(
      env?.PAYOS_CLIENT_ID &&
      env?.PAYOS_API_KEY &&
      env?.PAYOS_CHECKSUM_KEY
    );
  }

  async createPayment({ order, returnUrl, cancelUrl, publicOrigin, env }) {
    const checksumKey = env?.PAYOS_CHECKSUM_KEY;
    const clientId = env?.PAYOS_CLIENT_ID;
    const apiKey = env?.PAYOS_API_KEY;
    const baseOrigin = String(publicOrigin || env?.PUBLIC_ORIGIN || "").replace(/\/$/, "");
    if (!baseOrigin || !baseOrigin.startsWith("https://")) {
      throw new ServiceUnavailableError(
        "Thiếu HTTPS origin hợp lệ để tạo URL quay về cửa hàng PayOS.",
        "PUBLIC_ORIGIN_NOT_CONFIGURED"
      );
    }

    const orderDigest = await sha256(order.order_code);
    const numericOrderCode = parseInt(orderDigest.slice(0, 13), 16);
    const amount = order.total_amount;
    const description = order.order_code.slice(0, 25);

    const effectiveReturnUrl = returnUrl || `${baseOrigin}/order-success.html?code=${encodeURIComponent(order.order_code)}`;
    const effectiveCancelUrl = cancelUrl || `${baseOrigin}/checkout.html?order=${encodeURIComponent(order.order_code)}`;

    const dataToSign = {
      amount,
      cancelUrl: effectiveCancelUrl,
      description,
      orderCode: numericOrderCode,
      returnUrl: effectiveReturnUrl,
    };

    let signature = "";
    if (checksumKey) {
      const signString = createPayosSignatureString(dataToSign);
      signature = await hmacSha256(checksumKey, signString);
    }

    const payload = {
      ...dataToSign,
      signature,
    };

    let paymentUrl = null;
    let qrCodeUrl = null;

    if (clientId && apiKey && checksumKey) {
      try {
        const response = await fetch("https://api-merchant.payos.vn/v2/payment-requests", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-client-id": clientId,
            "x-api-key": apiKey,
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(10000),
        });

        if (response.ok) {
          const resJson = await response.json();
          if (resJson.code === "00" && resJson.data) {
            paymentUrl = resJson.data.checkoutUrl;
            qrCodeUrl = resJson.data.qrCode;
          }
        } else if (response.status === 408 || response.status >= 500) {
          throw new Error(`PayOS returned an ambiguous HTTP ${response.status} response`);
        }
      } catch {
        throw new ServiceUnavailableError(
          "Không xác định được PayOS đã tiếp nhận yêu cầu hay chưa. Để tránh phát sinh giao dịch trùng, hệ thống tạm khóa việc tạo lại QR và cần đối soát.",
          "PAYOS_OUTCOME_UNKNOWN"
        );
      }
    }

    if (!qrCodeUrl && !paymentUrl) {
      throw new ServiceUnavailableError(
        "PayOS chưa tạo được liên kết hoặc mã QR thanh toán. Vui lòng thử lại sau.",
        "PAYOS_SESSION_CREATION_FAILED"
      );
    }

    return {
      provider: "payos",
      paymentReference: order.order_code,
      providerOrderCode: String(numericOrderCode),
      paymentUrl,
      qrCodeUrl,
      instructions: `Quét mã QR PayOS hoặc mở liên kết thanh toán để hoàn tất giao dịch ${amount.toLocaleString("vi-VN")} VND. Đơn hàng sẽ được cập nhật sau khi hệ thống xác minh thông báo thanh toán từ PayOS.`,
      metadata: {
        numericOrderCode,
        description,
        signature,
      },
    };
  }

  async verifyWebhook({ parsedBody, env }) {
    const checksumKey = env?.PAYOS_CHECKSUM_KEY;
    if (!checksumKey) {
      return {
        isValid: false,
        error: "PAYOS_CHECKSUM_KEY chưa được cấu hình.",
      };
    }

    if (!parsedBody || typeof parsedBody !== "object") {
      return {
        isValid: false,
        error: "Webhook payload PayOS không phải là JSON object.",
      };
    }

    const signature = parsedBody.signature;
    const data = parsedBody.data;

    if (!signature || typeof signature !== "string" || !data || typeof data !== "object") {
      return {
        isValid: false,
        error: "Thiếu trường 'data' hoặc 'signature' trong PayOS Webhook.",
      };
    }

    const canonicalString = createPayosSignatureString(data);
    const expectedSignature = await hmacSha256(checksumKey, canonicalString);

    const isMatch = timingSafeEqual(signature.toLowerCase(), expectedSignature.toLowerCase());
    if (!isMatch) {
      return {
        isValid: false,
        error: "Chữ ký số (HMAC-SHA256 signature) từ PayOS Webhook không hợp lệ.",
      };
    }

    return { isValid: true };
  }

  parseWebhookPayload(parsedBody) {
    const data = parsedBody?.data || {};
    const code = parsedBody?.code;

    const rawEventId = data.reference || data.paymentLinkId || data.orderCode;
    if (!rawEventId) {
      throw new Error("PayOS webhook thiếu mã sự kiện định danh (reference / paymentLinkId / orderCode).");
    }

    const providerEventId = String(rawEventId);
    const providerTransactionId = String(data.reference || data.paymentLinkId || data.orderCode);
    const rawAmount = typeof data.amount === "number" ? data.amount : Number(String(data.amount ?? "").trim());
    const isAmountValid = Number.isSafeInteger(rawAmount) && rawAmount > 0 && rawAmount <= 1_000_000_000_000;
    const amount = isAmountValid ? rawAmount : 0;

    const currency = String(data.currency || "VND").toUpperCase().trim();
    const isCurrencyValid = currency === "VND";
    const { code: extractedCode, referenceType } = extractPayosReference(data.description);
    const isSuccess = Boolean(code === "00" && isAmountValid && isCurrencyValid && extractedCode);

    return {
      providerEventId,
      eventType: "payos.payment.success",
      orderCode: extractedCode,
      paymentReference: extractedCode,
      referenceType,
      transferType: "in",
      amount,
      currency,
      isSuccess,
      amountInvalid: !isAmountValid,
      currencyMismatch: !isCurrencyValid,
      providerTransactionId,
      rawMetadata: {
        orderCode: data.orderCode,
        accountNumber: data.accountNumber,
        reference: data.reference,
        transactionDateTime: data.transactionDateTime,
        paymentLinkId: data.paymentLinkId,
        rawDescription: data.description,
      },
    };
  }
}
