/**
 * Provider Adapter: Chuyển khoản ngân hàng thủ công (Manual Bank Transfer Fallback).
 *
 * Đảm bảo:
 * - Chỉ hoạt động khi mã ngân hàng, số tài khoản và tên chủ tài khoản thật đã được cấu hình.
 * - Không tạo QR từ tài khoản mẫu hoặc thông tin dự phòng không được xác minh.
 * - Nội dung chuyển khoản là mã đơn hàng (`order_code`) để đối soát chính xác.
 */

import { PaymentProviderInterface } from "../payment.interface.js";
import { ServiceUnavailableError } from "../../lib/errors.js";

export class ManualPaymentProvider extends PaymentProviderInterface {
  constructor() {
    super("manual", "Chuyển khoản Ngân hàng (Thủ công / VietQR)");
  }

  /**
   * Chỉ khả dụng khi đã cấu hình đầy đủ thông tin tài khoản thụ hưởng.
   */
  isConfigured(env) {
    const bankCode = String(env?.MANUAL_BANK_CODE || "").trim();
    const accountNumber = String(env?.MANUAL_BANK_ACCOUNT || "").trim();
    const accountName = String(env?.MANUAL_BANK_ACCOUNT_NAME || "").trim();
    return /^[A-Z0-9]{2,10}$/i.test(bankCode) &&
      /^\d{6,20}$/.test(accountNumber) &&
      accountName.length >= 3;
  }

  /**
   * Tạo thông tin thanh toán chuyển khoản và mã VietQR chuẩn Napas 247.
   */
  async createPayment({ order, env }) {
    if (!this.isConfigured(env)) {
      throw new ServiceUnavailableError(
        "Chưa cấu hình tài khoản ngân hàng nhận tiền hợp lệ cho VietQR. Vui lòng liên hệ quản trị viên.",
        "PAYMENT_BANK_NOT_CONFIGURED"
      );
    }

    const bankName = env?.MANUAL_BANK_NAME || env.MANUAL_BANK_CODE;
    const bankCode = env.MANUAL_BANK_CODE.trim();
    const accountNumber = env.MANUAL_BANK_ACCOUNT.trim();
    const accountName = env.MANUAL_BANK_ACCOUNT_NAME.trim();
    const amount = order.total_amount;
    const memo = order.order_code;

    // VietQR URL Quicklink chuẩn: https://img.vietqr.io/image/<BANK_CODE>-<ACC_NO>-compact2.png?amount=<AMOUNT>&addInfo=<MEMO>&accountName=<NAME>
    const qrCodeUrl = `https://img.vietqr.io/image/${bankCode}-${accountNumber}-compact2.png?amount=${amount}&addInfo=${encodeURIComponent(memo)}&accountName=${encodeURIComponent(accountName)}`;

    return {
      provider: "manual",
      paymentReference: memo,
      qrCodeUrl,
      instructions: `Quét mã QR hoặc chuyển khoản chính xác số tiền ${amount.toLocaleString("vi-VN")} VND tới ngân hàng ${bankName}, STK ${accountNumber} (${accountName}) với nội dung: ${memo}.`,
      bankAccount: {
        bankName,
        bankCode,
        accountNumber,
        accountName,
        amount,
        memo,
      },
      metadata: {
        paymentType: "manual_transfer",
        orderCode: order.order_code,
      },
    };
  }

  /**
   * Phương thức thủ công không nhận webhook tự động từ ngân hàng (do Admin đối soát qua Admin Panel).
   */
  async verifyWebhook() {
    return {
      isValid: false,
      error: "Manual provider không hỗ trợ webhook tự động. Vui lòng đối soát thủ công trên Admin Dashboard.",
    };
  }

  parseWebhookPayload() {
    throw new Error("Manual provider không có webhook payload.");
  }
}
