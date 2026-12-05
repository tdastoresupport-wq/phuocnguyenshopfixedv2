/**
 * Provider Adapter: MoMo (Ví điện tử MoMo & Cổng thanh toán trực tuyến).
 *
 * Tiêu chuẩn bảo mật:
 * - Chữ ký số HMAC-SHA256 với MOMO_SECRET_KEY.
 * - So sánh an toàn bằng timingSafeEqual chống timing attacks.
 */

import { PaymentProviderInterface } from "../payment.interface.js";
import { hmacSha256, timingSafeEqual, generateId } from "../../lib/crypto.js";
import { ServiceUnavailableError } from "../../lib/errors.js";

export class MoMoPaymentProvider extends PaymentProviderInterface {
  constructor() {
    super("momo", "Ví MoMo (Cổng Thanh Toán Điện Tử MoMo)");
  }

  isConfigured(env) {
    const isProd = String(env?.APP_ENV || "").trim().toLowerCase() === "production";
    if (isProd && !String(env?.MOMO_ENDPOINT || "").trim()) {
      return false;
    }
    return Boolean(
      env?.MOMO_PARTNER_CODE &&
      env?.MOMO_ACCESS_KEY &&
      env?.MOMO_SECRET_KEY
    );
  }

  async createPayment({ order, returnUrl, publicOrigin, env }) {
    const partnerCode = env?.MOMO_PARTNER_CODE;
    const accessKey = env?.MOMO_ACCESS_KEY;
    const secretKey = env?.MOMO_SECRET_KEY;
    const baseOrigin = String(publicOrigin || env?.PUBLIC_ORIGIN || "").replace(/\/$/, "");
    if (!baseOrigin || !baseOrigin.startsWith("https://")) {
      throw new ServiceUnavailableError(
        "Thiếu HTTPS origin hợp lệ để tạo URL quay về cửa hàng MoMo.",
        "PUBLIC_ORIGIN_NOT_CONFIGURED"
      );
    }

    const amount = order.total_amount;
    const orderId = order.order_code;
    const storeName = String(env?.APP_NAME || "Phước Nguyễn Store").trim().slice(0, 60) || "Phước Nguyễn Store";
    const storeId = storeName.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^A-Za-z0-9]/g, "").slice(0, 32) || "PhuocNguyenStore";
    const orderInfo = `Thanh toán đơn hàng ${order.order_code} tại ${storeName}`;
    const requestId = generateId("momo_req_");
    const redirectUrl = returnUrl || `${baseOrigin}/order-success.html?code=${encodeURIComponent(order.order_code)}`;
    const ipnUrl = `${baseOrigin}/api/v1/webhooks/momo`;
    const requestType = "captureWallet";
    const extraData = "";

    let signature = "";
    if (secretKey && accessKey && partnerCode) {
      const rawSignature = `accessKey=${accessKey}&amount=${amount}&extraData=${extraData}&ipnUrl=${ipnUrl}&orderId=${orderId}&orderInfo=${orderInfo}&partnerCode=${partnerCode}&redirectUrl=${redirectUrl}&requestId=${requestId}&requestType=${requestType}`;
      signature = await hmacSha256(secretKey, rawSignature);
    }

    const payload = {
      partnerCode,
      partnerName: storeName,
      storeId,
      requestId,
      amount,
      orderId,
      orderInfo,
      redirectUrl,
      ipnUrl,
      lang: "vi",
      extraData,
      requestType,
      signature,
    };

    let paymentUrl = null;
    let qrCodeUrl = null;

    if (partnerCode && accessKey && secretKey) {
      const appEnv = String(env?.APP_ENV || "").trim().toLowerCase();
      const configuredEndpoint = String(env?.MOMO_ENDPOINT || "").trim();
      if (appEnv === "production" && !configuredEndpoint) {
        throw new ServiceUnavailableError(
          "MOMO_ENDPOINT chưa được cấu hình cho môi trường production.",
          "PAYMENT_PROVIDER_NOT_CONFIGURED"
        );
      }
      const momoEndpoint = configuredEndpoint || "https://test-payment.momo.vn/v2/gateway/api/create";
      try {
        const response = await fetch(momoEndpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(10000),
        });

        if (response.ok) {
          const resJson = await response.json();
          if (resJson.resultCode === 0) {
            paymentUrl = resJson.payUrl;
            qrCodeUrl = resJson.qrCodeUrl;
          }
        } else if (response.status === 408 || response.status >= 500) {
          throw new Error(`MoMo returned an ambiguous HTTP ${response.status} response`);
        }
      } catch {
        throw new ServiceUnavailableError(
          "Không xác định được MoMo đã tiếp nhận yêu cầu hay chưa. Để tránh phát sinh giao dịch trùng, hệ thống tạm khóa việc tạo lại QR và cần đối soát.",
          "MOMO_OUTCOME_UNKNOWN"
        );
      }
    }

    if (!paymentUrl && !qrCodeUrl) {
      throw new ServiceUnavailableError(
        "MoMo chưa trả về liên kết hoặc mã QR thanh toán hợp lệ. Vui lòng thử lại sau.",
        "MOMO_SESSION_CREATION_FAILED"
      );
    }

    return {
      provider: "momo",
      paymentReference: order.order_code,
      providerOrderCode: orderId,
      paymentUrl,
      qrCodeUrl,
      instructions: `Vui lòng quét mã QR MoMo hoặc mở ứng dụng ví MoMo để thanh toán ${amount.toLocaleString("vi-VN")} VND. Sau khi hoàn tất, hệ thống sẽ xác nhận tự động.`,
      metadata: {
        partnerCode,
        requestId,
        orderId,
        signature,
      },
    };
  }

  async verifyWebhook({ parsedBody, env }) {
    const secretKey = env?.MOMO_SECRET_KEY;
    const accessKey = env?.MOMO_ACCESS_KEY;

    if (!secretKey || !accessKey) {
      return {
        isValid: false,
        error: "MOMO_SECRET_KEY hoặc MOMO_ACCESS_KEY chưa được cấu hình.",
      };
    }

    if (!parsedBody || typeof parsedBody !== "object") {
      return {
        isValid: false,
        error: "Webhook payload MoMo không phải là JSON object.",
      };
    }

    const {
      amount,
      extraData = "",
      message,
      orderId,
      orderInfo,
      orderType,
      partnerCode,
      payType,
      requestId,
      responseTime,
      resultCode,
      transId,
      signature,
    } = parsedBody;

    if (!signature || typeof signature !== "string") {
      return {
        isValid: false,
        error: "Thiếu trường 'signature' trong MoMo Webhook.",
      };
    }

    const rawSignature = `accessKey=${accessKey}&amount=${amount}&extraData=${extraData}&message=${message}&orderId=${orderId}&orderInfo=${orderInfo}&orderType=${orderType}&partnerCode=${partnerCode}&payType=${payType}&requestId=${requestId}&responseTime=${responseTime}&resultCode=${resultCode}&transId=${transId}`;

    const expectedSignature = await hmacSha256(secretKey, rawSignature);
    const isMatch = timingSafeEqual(signature.toLowerCase(), expectedSignature.toLowerCase());

    if (!isMatch) {
      return {
        isValid: false,
        error: "Chữ ký số (HMAC-SHA256 signature) từ MoMo Webhook không hợp lệ.",
      };
    }

    if (env?.MOMO_PARTNER_CODE && String(partnerCode || "") !== String(env.MOMO_PARTNER_CODE)) {
      return {
        isValid: false,
        error: "partnerCode từ MoMo Webhook không khớp cấu hình cửa hàng.",
      };
    }

    return { isValid: true };
  }

  parseWebhookPayload(parsedBody) {
    const rawEventId = parsedBody?.transId || parsedBody?.requestId;
    if (!rawEventId) {
      throw new Error("MoMo webhook thiếu mã giao dịch (transId / requestId).");
    }
    const providerEventId = String(rawEventId);
    const providerTransactionId = String(parsedBody.transId || parsedBody.requestId);
    const rawAmount = typeof parsedBody.amount === "number" ? parsedBody.amount : Number(String(parsedBody.amount ?? "").trim());
    const isAmountValid = Number.isSafeInteger(rawAmount) && rawAmount > 0 && rawAmount <= 1_000_000_000_000;
    const amount = isAmountValid ? rawAmount : 0;
    const orderCode = String(parsedBody.orderId || "").trim().toUpperCase();
    const referenceType = orderCode.startsWith("ZXT") ? "wallet_topup" : (orderCode.startsWith("ZX") ? "order" : "unknown");
    const isSuccess = Boolean(Number(parsedBody.resultCode) === 0 && isAmountValid && referenceType !== "unknown");

    return {
      providerEventId,
      eventType: "momo.payment.ipn",
      orderCode,
      paymentReference: orderCode,
      referenceType,
      transferType: "in",
      amount,
      currency: "VND",
      isSuccess,
      amountInvalid: !isAmountValid,
      currencyMismatch: false,
      providerTransactionId,
      rawMetadata: {
        partnerCode: parsedBody.partnerCode,
        orderId: parsedBody.orderId,
        requestId: parsedBody.requestId,
        transId: parsedBody.transId,
        resultCode: parsedBody.resultCode,
        message: parsedBody.message,
        payType: parsedBody.payType,
      },
    };
  }
}
