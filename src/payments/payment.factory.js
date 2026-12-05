/**
 * Payment Factory: Quản lý khởi tạo và lựa chọn Payment Provider Adapter.
 *
 * Hỗ trợ các provider:
 * - 'sepay': Chuyển khoản VietQR tự động qua SePay (Gateway chính thức)
 * - 'payos': Cổng thanh toán VietQR / Open Banking PayOS
 * - 'momo': Ví điện tử MoMo
 */

import { ManualPaymentProvider } from "./providers/manual.provider.js";
import { SePayPaymentProvider } from "./providers/sepay.provider.js";
import { PayOSPaymentProvider } from "./providers/payos.provider.js";
import { MoMoPaymentProvider } from "./providers/momo.provider.js";
import { ValidationError, ServiceUnavailableError } from "../lib/errors.js";

// Khởi tạo bảng providers dạng module-scoped Map
// Không sử dụng static private field (#) và static initializer block
// để đảm bảo tương thích 100% với esbuild / Cloudflare Pages Functions compiler
const providers = new Map();

const manualInstance = new ManualPaymentProvider();
const sepayInstance = new SePayPaymentProvider();
const payosInstance = new PayOSPaymentProvider();
const momoInstance = new MoMoPaymentProvider();

// Các phương thức chuyển khoản cũ được map toàn bộ sang SePay VietQR tự động
providers.set("manual", sepayInstance);
providers.set("bank_transfer", sepayInstance);
providers.set("sepay", sepayInstance);
providers.set("payos", payosInstance);
providers.set("momo", momoInstance);

export class PaymentFactory {
  /**
   * Lấy trạng thái cấu hình an toàn của các cổng thanh toán cho Admin.
   * Tuyệt đối không để lộ API keys, HMAC secret, webhook token hoặc thông tin nhạy cảm.
   *
   * @param {Record<string, any>} env
   * @returns {Array<Object>}
   */
  static getAdminProviderStatuses(env) {
    let active = null;
    try {
      active = this.getActiveProvider(env);
    } catch {
      active = null;
    }

    const checkedAt = new Date().toISOString();
    const result = [];

    const knownProviders = [
      {
        code: "sepay",
        displayName: "SePay (VietQR Tự động)",
        capabilities: { webhook: true, qr: true, refund: false, automated: true },
      },
      {
        code: "payos",
        displayName: "PayOS (Open Banking)",
        capabilities: { webhook: true, qr: true, refund: false, automated: true },
      },
      {
        code: "momo",
        displayName: "MoMo (Ví điện tử)",
        capabilities: { webhook: true, qr: true, refund: false, automated: true },
      },
    ];

    for (const item of knownProviders) {
      const provider = providers.get(item.code);
      const hasAdapter = Boolean(provider);
      const isConfigured = Boolean(provider && provider.isConfigured(env));
      const isDefault = active?.code === item.code;
      let safeStatus = "unconfigured";
      if (isConfigured) {
        safeStatus = isDefault ? "active_default" : "configured";
      }

      result.push({
        provider_code: item.code,
        display_name: item.displayName,
        has_adapter: hasAdapter,
        is_configured: isConfigured,
        is_enabled: isConfigured,
        is_default: isDefault,
        capability_flags: item.capabilities,
        safe_status: safeStatus,
        checked_at: checkedAt,
      });
    }

    return result;
  }

  /**
   * Lấy provider adapter theo mã định danh.
   *
   * @param {string} code 'sepay' | 'payos' | 'momo'
   * @returns {import('./payment.interface.js').PaymentProviderInterface}
   */
  static getProvider(code = "sepay") {
    const normalized = String(code).toLowerCase().trim();
    const provider = providers.get(normalized);
    if (!provider) {
      // Ném lỗi rõ ràng nếu phương thức không tồn tại
      throw new ValidationError(`Phương thức thanh toán '${code}' không được hỗ trợ trên hệ thống.`);
    }
    return provider;
  }

  /**
   * Lấy provider đang được chỉ định cấu hình làm mặc định trong env.
   * (ví dụ env.PAYMENT_PROVIDER = 'sepay' hoặc 'payos').
   *
   * @param {Record<string, any>} env
   * @returns {import('./payment.interface.js').PaymentProviderInterface}
   */
  static getActiveProvider(env) {
    const preferredCode = env?.PAYMENT_PROVIDER ? String(env.PAYMENT_PROVIDER).toLowerCase().trim() : null;

    if (preferredCode && providers.has(preferredCode) && preferredCode !== "manual" && preferredCode !== "bank_transfer") {
      const provider = providers.get(preferredCode);
      if (provider.isConfigured(env)) {
        return provider;
      }
    }

    // Tự động kiểm tra xem provider nào đã được cấu hình credentials
    for (const code of ["sepay", "payos", "momo"]) {
      const provider = providers.get(code);
      if (provider.isConfigured(env)) {
        return provider;
      }
    }

    throw new ServiceUnavailableError(
      "Cửa hàng chưa cấu hình cổng thanh toán khả dụng. Vui lòng liên hệ quản trị viên.",
      "NO_PAYMENT_PROVIDER_CONFIGURED"
    );
  }

  /**
   * Lấy danh sách các phương thức thanh toán đang khả dụng để gửi ra cho Frontend checkout.
   * Phương thức chuyển khoản thủ công (manual) đã được loại bỏ hoàn toàn vì SePay xử lý tự động 100%.
   * Tuyệt đối không trả về secrets hoặc API keys.
   *
   * @param {Record<string, any>} env
   * @returns {Array<{ code: string, name: string, isAutomated: boolean, isDefault: boolean }>}
   */
  static getAvailableProviders(env) {
    let active = null;
    try {
      active = this.getActiveProvider(env);
    } catch (error) {
      if (!(error instanceof ServiceUnavailableError)) throw error;
    }
    const list = [];

    // 1. SePay VietQR Tự Động nếu đã cấu hình (Ưu tiên hàng đầu)
    const sepay = providers.get("sepay");
    if (sepay.isConfigured(env)) {
      list.push({
        code: "sepay",
        name: "Chuyển khoản VietQR Tự Động (SePay)",
        isAutomated: true,
        isDefault: active?.code === "sepay",
      });
    }

    // 2. PayOS nếu đã cấu hình
    const payos = providers.get("payos");
    if (payos.isConfigured(env)) {
      list.push({
        code: "payos",
        name: "Cổng Thanh Toán VietQR (PayOS)",
        isAutomated: true,
        isDefault: active?.code === "payos",
      });
    }

    // 3. MoMo nếu đã cấu hình
    const momo = providers.get("momo");
    if (momo.isConfigured(env)) {
      list.push({
        code: "momo",
        name: "Ví Điện Tử MoMo",
        isAutomated: true,
        isDefault: active?.code === "momo",
      });
    }

    return list;
  }
}
