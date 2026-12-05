/**
 * Module hỗ trợ tương tác với Cloudflare D1 Database.
 *
 * Cung cấp các tiện ích truy vấn chuẩn hóa, kiểm tra binding và thực thi batch.
 */

import { DatabaseError } from "./errors.js";

/**
 * Lấy đối tượng D1 database từ env và kiểm tra tính hợp lệ.
 * @param {Record<string, any>} env
 * @returns {D1Database}
 */
export function getDatabase(env) {
  if (!env || !env.DB || typeof env.DB.prepare !== "function") {
    throw new DatabaseError("Cơ sở dữ liệu D1 chưa được cấu hình hoặc thiếu binding DB.");
  }
  return env.DB;
}

/**
 * Kích hoạt ràng buộc khóa ngoại (Foreign Keys) trong SQLite / Cloudflare D1.
 * @param {D1Database} db
 * @returns {Promise<void>}
 */
export async function enableForeignKeys(db) {
  try {
    await db.prepare("PRAGMA foreign_keys = ON;").run();
  } catch {
    // SQLite trong D1 có thể quản lý foreign keys theo session
  }
}

/**
 * Thực thi một mảng câu lệnh trong một D1 batch.
 * @param {D1Database} db
 * @param {D1PreparedStatement[]} statements
 * @returns {Promise<D1Result[]>}
 */
export async function executeBatch(db, statements) {
  if (!Array.isArray(statements) || statements.length === 0) {
    return [];
  }
  return await db.batch(statements);
}
