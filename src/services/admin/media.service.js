/**
 * Service Quản Lý Thư Viện Tài Nguyên Ảnh Tĩnh (Admin Static Media Service).
 *
 * Quản lý danh mục tài nguyên hình ảnh cố định qua Cloudflare Workers Static Assets:
 * - Không phụ thuộc hệ thống lưu trữ đối tượng bên ngoài (Zero External Storage Dependency).
 * - Phân phối danh mục tài nguyên tĩnh thực tế từ manifest xác thực (`public/assets/images/`).
 * - Tìm kiếm, lọc theo danh mục, phân trang an toàn trong bộ nhớ.
 * - Kiểm tra bảo mật nghiêm ngặt cho đường dẫn ảnh (chặn path traversal, javascript:, data:, external URLs).
 * - Tuyệt đối không giả lập upload thành công hoặc xóa file tĩnh trong runtime.
 */

import { ValidationError } from "../../lib/errors.js";
import {
  ASSET_MANIFEST,
  ASSET_MAP_BY_ID,
  ASSET_MAP_BY_PATH,
  ASSET_MANIFEST_METADATA,
} from "../../data/assets-manifest.js";

const ALLOWED_EXTENSIONS = new Set([
  ".webp",
  ".png",
  ".jpg",
  ".jpeg",
  ".svg",
  ".gif",
]);

export class AdminMediaService {
  /**
   * Kiểm tra tính hợp lệ và an toàn của đường dẫn ảnh tĩnh.
   * Chấp nhận các đường dẫn nội bộ cùng origin bắt đầu bằng '/assets/images/'.
   * Chặn tuyệt đối: path traversal ('..'), protocols độc hại (javascript:, data:, vbscript:),
   * external URLs (http:, https:) và phần mở rộng cấm.
   *
   * @param {string} [assetPath]
   * @param {string} [fieldName='image_url']
   * @returns {boolean}
   */
  static validateAssetPath(assetPath, fieldName = "image_url") {
    if (!assetPath) return true;
    if (typeof assetPath !== "string") {
      throw new ValidationError(`Trường '${fieldName}' phải là chuỗi ký tự hợp lệ.`, { field: fieldName });
    }

    const clean = assetPath.trim();
    if (clean.length === 0) return true;

    // Phải bắt đầu bằng /assets/images/
    if (!clean.startsWith("/assets/images/")) {
      throw new ValidationError(
        `Đường dẫn hình ảnh phải là tài nguyên nội bộ cùng origin bắt đầu bằng '/assets/images/'. Nhận được: '${clean}'`,
        { field: fieldName }
      );
    }

    // Chặn path traversal
    if (clean.includes("..")) {
      throw new ValidationError(
        "Đường dẫn hình ảnh không được chứa ký tự chuyển thư mục ('..').",
        { field: fieldName }
      );
    }

    // Chặn gạch chéo ngược hoặc gạch chéo kép
    if (clean.includes("\\") || clean.includes("//")) {
      throw new ValidationError(
        "Đường dẫn hình ảnh không được chứa dấu gạch chéo ngược ('\\') hoặc gạch chéo kép ('//').",
        { field: fieldName }
      );
    }

    // Chặn URL scheme lạ hoặc độc hại
    if (clean.includes(":") || /^(javascript|data|blob|vbscript|file|https?):/i.test(clean)) {
      throw new ValidationError(
        "Đường dẫn hình ảnh không được chứa giao thức hoặc URI scheme độc hại.",
        { field: fieldName }
      );
    }

    // Kiểm tra đuôi file mở rộng
    const extMatch = clean.match(/\.([a-zA-Z0-9]+)$/);
    const ext = extMatch ? `.${extMatch[1].toLowerCase()}` : "";
    if (!ALLOWED_EXTENSIONS.has(ext)) {
      throw new ValidationError(
        `Định dạng tệp '${ext || "không rõ"}' không được hỗ trợ. Chỉ chấp nhận .webp, .png, .jpg, .jpeg, .svg, .gif.`,
        { field: fieldName }
      );
    }

    return true;
  }

  /**
   * Lấy danh sách ảnh tĩnh từ Asset Manifest với bộ lọc và phân trang.
   * Hỗ trợ tương thích ngược chữ ký hàm listMedia(db, options) hoặc listMedia(options).
   *
   * @param {Object} [arg1] Options hoặc D1 database instance
   * @param {Object} [arg2] Options khi arg1 là D1 database
   * @returns {Promise<{ assets: Array, total: number, page: number, limit: number, totalPages: number, categories: Array }>}
   */
  static async listMedia(arg1, arg2) {
    const options = (arg2 && typeof arg2 === "object")
      ? arg2
      : (arg1 && typeof arg1 === "object" && typeof arg1.prepare !== "function" ? arg1 : {});

    const page = Math.max(1, parseInt(options.page || "1", 10));
    const limit = Math.min(100, Math.max(1, parseInt(options.limit || "20", 10)));
    const offset = (page - 1) * limit;

    let filtered = [...ASSET_MANIFEST];

    // Lọc theo thư mục/danh mục
    if (options.category && options.category !== "all") {
      const cat = String(options.category).toLowerCase().trim();
      filtered = filtered.filter((a) => a.category.toLowerCase() === cat);
    }

    // Lọc theo MIME type
    if (options.mimeType) {
      const mime = String(options.mimeType).toLowerCase().trim();
      filtered = filtered.filter((a) => a.mimeType.toLowerCase() === mime);
    }

    // Lọc theo phần mở rộng
    if (options.extension) {
      const ext = String(options.extension).toLowerCase().trim();
      const dotExt = ext.startsWith(".") ? ext : `.${ext}`;
      filtered = filtered.filter((a) => a.extension.toLowerCase() === dotExt);
    }

    // Tìm kiếm từ khóa theo tên file hoặc đường dẫn
    if (options.search) {
      const term = String(options.search).toLowerCase().trim();
      filtered = filtered.filter(
        (a) => a.fileName.toLowerCase().includes(term) || a.path.toLowerCase().includes(term)
      );
    }

    const total = filtered.length;
    const paginated = filtered.slice(offset, offset + limit);

    return {
      assets: paginated,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit) || 1,
      categories: ASSET_MANIFEST_METADATA.categories,
      version: ASSET_MANIFEST_METADATA.version,
    };
  }

  /**
   * Lấy chi tiết một tài nguyên ảnh tĩnh theo ID hoặc Path.
   * Tương thích chữ ký hàm getMediaById(db, id) hoặc getMediaById(id).
   *
   * @param {string|Object} arg1
   * @param {string} [arg2]
   * @returns {Promise<Object|null>}
   */
  static async getMediaById(arg1, arg2) {
    const id = typeof arg2 === "string" ? arg2 : (typeof arg1 === "string" ? arg1 : "");
    if (!id) return null;

    if (ASSET_MAP_BY_ID.has(id)) {
      return ASSET_MAP_BY_ID.get(id);
    }

    if (ASSET_MAP_BY_PATH.has(id)) {
      return ASSET_MAP_BY_PATH.get(id);
    }

    return null;
  }

  /**
   * Thao tác upload bị đóng vì hệ thống sử dụng Thư viện Ảnh tĩnh cố định.
   * Tuyệt đối không trả về thành công giả lập.
   */
  static async uploadMedia() {
    throw new ValidationError(
      "Tính năng tải lên tệp trực tiếp trong runtime đã được đóng theo kiến trúc Thư viện Ảnh tĩnh (Static Asset Library). Vui lòng thêm tệp vào thư mục 'public/assets/images/' trong repository, chạy 'npm run manifest:generate', commit và triển khai lại."
    );
  }

  /**
   * Thao tác xóa tệp tĩnh không được hỗ trợ trong runtime vì Static Assets là bất biến.
   */
  static async deleteMedia() {
    throw new ValidationError(
      "Không thể xóa tệp tĩnh đang triển khai trong runtime. Để gỡ ảnh, vui lòng xóa tệp khỏi thư mục 'public/assets/images/' trong repository, commit và triển khai lại."
    );
  }
}
