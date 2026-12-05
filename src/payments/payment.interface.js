/**
 * Interface / Lớp cơ sở định nghĩa chuẩn Adapter cho Payment Providers (Payment Adapter Interface).
 *
 * Mọi nhà cung cấp (SePay, PayOS, MoMo, Manual) bắt buộc triển khai các phương thức này:
 * - createPayment: Tạo phiên giao dịch, link thanh toán hoặc QR code.
 * - verifyWebhook: Xác minh chữ ký số/token và tính hợp lệ của Webhook từ provider.
 * - parseWebhookPayload: Trích xuất thông tin chuẩn (orderCode, amount, providerTransactionId, status).
 * - refundPayment: Hoàn tiền qua API nếu provider hỗ trợ, hoặc trả về unsupported để xử lý thủ công.
 */

export class PaymentProviderInterface {
  /**
   * @param {string} code Mã định danh provider ('sepay' | 'payos' | 'momo' | 'manual')
   * @param {string} name Tên hiển thị người dùng
   */
  constructor(code, name) {
    this.code = code;
    this.name = name;
  }

  /**
   * Kiểm tra xem provider đã có đủ biến môi trường / credentials để kích hoạt chưa.
   * @param {Record<string, any>} env
   * @returns {boolean}
   */
  isConfigured(env) {
    throw new Error(`isConfigured() chưa được triển khai cho provider ${this.code}`);
  }

  /**
   * Tạo phiên thanh toán cho đơn hàng.
   *
   * @param {Object} params
   * @param {Object} params.order Thông tin đơn hàng từ D1
   * @param {string} [params.returnUrl] URL quay lại khi khách thanh toán xong
   * @param {string} [params.cancelUrl] URL khi khách hủy thanh toán
   * @param {Record<string, any>} params.env Cloudflare Worker env (bindings & secrets)
   * @returns {Promise<{
   *   provider: string,
   *   paymentReference: string,
   *   providerOrderCode?: string,
   *   paymentUrl?: string,
   *   qrCodeUrl?: string,
   *   instructions?: string,
   *   bankAccount?: { bankName: string, accountNumber: string, accountName: string, amount: number, memo: string },
   *   metadata?: Object
   * }>}
   */
  async createPayment({ order, returnUrl, cancelUrl, env }) {
    throw new Error(`createPayment() chưa được triển khai cho provider ${this.code}`);
  }

  /**
   * Xác minh tính hợp lệ và chữ ký số (Signature) của Webhook request.
   *
   * @param {Object} params
   * @param {Headers} params.headers
   * @param {string} params.rawBody Chuỗi raw body để kiểm tra HMAC
   * @param {any} params.parsedBody Dữ liệu JSON đã parse
   * @param {Record<string, any>} params.env
   * @returns {Promise<{ isValid: boolean, error?: string }>}
   */
  async verifyWebhook({ headers, rawBody, parsedBody, env }) {
    throw new Error(`verifyWebhook() chưa được triển khai cho provider ${this.code}`);
  }

  /**
   * Chuẩn hóa dữ liệu sự kiện thanh toán từ Webhook payload.
   *
   * @param {any} parsedBody
   * @param {Headers} [headers]
   * @returns {{
   *   providerEventId: string,
   *   eventType: string,
   *   orderCode: string,
   *   paymentReference: string,
   *   amount: number,
   *   currency: string,
   *   isSuccess: boolean,
   *   providerTransactionId: string,
   *   rawMetadata: Object
   * }}
   */
  parseWebhookPayload(parsedBody, headers) {
    throw new Error(`parseWebhookPayload() chưa được triển khai cho provider ${this.code}`);
  }

  /**
   * Hoàn tiền cho giao dịch thanh toán (nếu provider hỗ trợ API).
   *
   * @param {Object} params
   * @param {Object} params.transaction Bản ghi payment_transactions từ D1
   * @param {number} params.amount Số tiền hoàn
   * @param {string} params.reason Lý do hoàn tiền
   * @param {Record<string, any>} params.env
   * @returns {Promise<{ success: boolean, refundId?: string, isManualFallback: boolean, message: string }>}
   */
  async refundPayment({ transaction, amount, reason, env }) {
    // Mặc định fallback về xử lý thủ công an toàn nếu provider chưa hỗ trợ refund API
    return {
      success: false,
      isManualFallback: true,
      message: `Provider ${this.name} chưa hỗ trợ hoàn tiền tự động qua API. Vui lòng đối soát và chuyển khoản thủ công.`,
    };
  }
}
