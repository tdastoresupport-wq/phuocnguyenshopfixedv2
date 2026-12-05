/**
 * Module kiểm tra và làm sạch dữ liệu đầu vào (Input Validation & Sanitization).
 *
 * Mọi dữ liệu từ client đều bị xem là không đáng tin cậy và phải kiểm tra tại server.
 */

const EMAIL_REGEX = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$/;
const USERNAME_REGEX = /^[a-zA-Z0-9_-]{3,30}$/;
const SLUG_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * Kiểm tra định dạng Email hợp lệ.
 * @param {string} email
 * @returns {boolean}
 */
export function isValidEmail(email) {
  if (!email || typeof email !== "string" || email.length > 254) return false;
  return EMAIL_REGEX.test(email.trim());
}

/**
 * Chuẩn hóa email (chữ thường, bỏ khoảng trắng thừa).
 * @param {string} email
 * @returns {string}
 */
export function normalizeEmail(email) {
  return email ? email.trim().toLowerCase() : "";
}

/**
 * Kiểm tra username hợp lệ (3-30 ký tự, chữ cái, số, gạch dưới, gạch ngang).
 * @param {string} username
 * @returns {boolean}
 */
export function isValidUsername(username) {
  if (!username || typeof username !== "string") return false;
  return USERNAME_REGEX.test(username.trim());
}

/**
 * Kiểm tra mật khẩu (tối thiểu 8 ký tự, có ít nhất một chữ cái và một số).
 * @param {string} password
 * @returns {boolean}
 */
export function isValidPassword(password) {
  if (!password || typeof password !== "string") return false;
  if (password.length < 8 || password.length > 128) return false;
  const hasLetter = /[a-zA-Z]/.test(password);
  const hasNumber = /[0-9]/.test(password);
  return hasLetter && hasNumber;
}

/**
 * Kiểm tra định dạng slug URL hợp lệ (chữ thường, số, dấu gạch ngang).
 * @param {string} slug
 * @returns {boolean}
 */
export function isValidSlug(slug) {
  if (!slug || typeof slug !== "string" || slug.length > 150) return false;
  return SLUG_REGEX.test(slug.trim());
}

/**
 * Kiểm tra giá tiền (Số nguyên VND, >= 0, không dùng float).
 * @param {any} price
 * @returns {boolean}
 */
export function isValidPrice(price) {
  if (typeof price !== "number" || !Number.isInteger(price) || price < 0) {
    return false;
  }
  return price <= 2000000000; // Giới hạn 2 tỷ VND hợp lý
}

/**
 * Kiểm tra số lượng sản phẩm (Số nguyên >= 1).
 * @param {any} quantity
 * @returns {boolean}
 */
export function isValidQuantity(quantity) {
  return typeof quantity === "number" && Number.isInteger(quantity) && quantity >= 1 && quantity <= 1000;
}

/**
 * Kiểm tra đánh giá sao (Số nguyên 1 đến 5).
 * @param {any} rating
 * @returns {boolean}
 */
export function isValidRating(rating) {
  return typeof rating === "number" && Number.isInteger(rating) && rating >= 1 && rating <= 5;
}

/**
 * Phân tích và làm sạch tham số phân trang từ URL Query (chống scraping & DoS phân trang).
 * @param {URLSearchParams} searchParams
 * @param {number} [defaultLimit=20]
 * @param {number} [maxLimit=50]
 * @param {number} [maxPage=500]
 * @returns {{ page: number, limit: number, offset: number }}
 */
export function parsePagination(searchParams, defaultLimit = 20, maxLimit = 50, maxPage = 500) {
  const pageRaw = parseInt(searchParams.get("page") || "1", 10);
  const limitRaw = parseInt(searchParams.get("limit") || String(defaultLimit), 10);

  const parsedPage = isNaN(pageRaw) || pageRaw < 1 ? 1 : pageRaw;
  const page = Math.min(parsedPage, maxPage);
  const limit = isNaN(limitRaw) || limitRaw < 1 ? defaultLimit : Math.min(limitRaw, maxLimit);
  const offset = (page - 1) * limit;

  return { page, limit, offset };
}

/**
 * Cắt tỉa chuỗi và ngăn chặn null injection.
 * @param {any} str
 * @returns {string}
 */
export function sanitizeString(str) {
  if (typeof str !== "string") return "";
  return str.replace(/\0/g, "").trim();
}

/**
 * Làm sạch văn bản hiển thị cho người dùng: loại bỏ thẻ HTML/control characters
 * (defense-in-depth chống Stored XSS cho các nội dung admin có thể soạn thảo như announcement).
 * Render sinks hiện tại dùng textContent/escapeHtml, nhưng dữ liệu lưu sạch từ đầu giúp
 * mọi sink TƯƠNG LAI (innerHTML, v-html...) không vô tình trở thành XSS persistent.
 * @param {any} str
 * @returns {string}
 */
export function sanitizeDisplayText(str) {
  if (typeof str !== "string") return "";
  return str
    .replace(/<[^>]*>/g, "")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .trim();
}

/**
 * Chuyển đổi chuỗi thành slug URL an toàn (hỗ trợ chuyển đổi tiếng Việt có dấu).
 * @param {string} text
 * @returns {string}
 */
export function slugify(text) {
  if (!text || typeof text !== "string") return "";
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/[^a-z0-9\s-]/g, "")
    .trim()
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-");
}

