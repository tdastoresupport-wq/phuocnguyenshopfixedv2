/**
 * Module chuẩn hóa định dạng JSON Response cho API ZevX Store.
 *
 * Định dạng thành công:
 * {
 *   "success": true,
 *   "data": { ... },
 *   "message": "..."
 * }
 *
 * Định dạng thất bại:
 * {
 *   "success": false,
 *   "error": {
 *     "code": "ERROR_CODE",
 *     "message": "..."
 *   }
 * }
 */

import { jsonResponse } from "./http.js";

/**
 * Trả về JSON thành công chuẩn.
 *
 * @param {any} [data={}] Dữ liệu phản hồi
 * @param {string} [message="Thao tác thành công."] Thông điệp phản hồi
 * @param {number} [status=200] HTTP Status Code
 * @param {Record<string, string>} [extraHeaders={}] Headers bổ sung
 * @param {Request} [request] Request ban đầu
 * @returns {Response}
 */
export function apiSuccess(data = {}, message = "Thao tác thành công.", status = 200, extraHeaders = {}, request = undefined) {
  return jsonResponse(
    {
      success: true,
      data,
      message,
    },
    status,
    extraHeaders,
    request,
  );
}

/**
 * Trả về JSON lỗi chuẩn, ngăn chặn lộ stack trace hoặc thông tin SQL.
 *
 * @param {string} [code="INTERNAL_ERROR"] Mã định danh lỗi
 * @param {string} [message="Đã xảy ra lỗi hệ thống."] Thông báo an toàn
 * @param {number} [status=500] HTTP Status Code
 * @param {any} [details=null] Chi tiết trường dữ liệu lỗi (nếu có)
 * @param {Record<string, string>} [extraHeaders={}] Headers bổ sung
 * @param {Request} [request] Request ban đầu
 * @returns {Response}
 */
export function apiError(code = "INTERNAL_ERROR", message = "Đã xảy ra lỗi hệ thống.", status = 500, details = null, extraHeaders = {}, request = undefined) {
  const errorPayload = {
    code,
    message,
  };

  if (details !== null && details !== undefined) {
    errorPayload.details = details;
  }

  return jsonResponse(
    {
      success: false,
      error: errorPayload,
    },
    status,
    extraHeaders,
    request,
  );
}
