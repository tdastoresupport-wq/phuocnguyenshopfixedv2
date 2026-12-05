#!/usr/bin/env node
/**
 * Công cụ Provisioning Khởi tạo Tài khoản Quản trị viên (Admin Provisioning Utility) — Phước Nguyễn Store.
 *
 * Tiêu chuẩn Bảo mật OWASP & V5:
 * - Không yêu cầu/bắt buộc truyền mật khẩu qua CLI argument (tránh lộ qua ps aux, shell history).
 * - Ưu tiên nhận mật khẩu qua biến môi trường ADMIN_PASSWORD hoặc prompt bảo mật từ stdin.
 * - Mã hóa mật khẩu chuẩn PBKDF2 Web Crypto 100,000 rounds.
 * - Bảo vệ biến $pbkdf2/$sha256 khỏi nội suy biến môi trường Bash/PowerShell bằng nháy đơn hoặc --file.
 * - Tương thích 100% với hàm xuất createAdminProvisionData dùng cho automated tests.
 */

import readline from "node:readline";
import { hashPassword, generateId, generateRandomToken } from "../src/lib/crypto.js";

function parseArgs(args) {
  const options = {
    username: "",
    email: "",
    password: "",
    fullName: "",
    role: "super_admin",
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--username" && args[i + 1]) options.username = args[++i];
    else if (arg === "--email" && args[i + 1]) options.email = args[++i];
    else if (arg === "--password" && args[i + 1]) {
      options.password = args[++i];
      console.warn("\n[CẢNH BÁO BẢO MẬT OWASP]:");
      console.warn("   Truyền mật khẩu trực tiếp qua tham số dòng lệnh (--password) có thể bị lộ qua");
      console.warn("   tiến trình hệ điều hành (ps aux) hoặc shell history (.bash_history/PowerShell).");
      console.warn("   Khuyến nghị: Sử dụng biến môi trường ADMIN_PASSWORD hoặc nhập từ stdin ẩn.\n");
    }
    else if (arg === "--full-name" && args[i + 1]) options.fullName = args[++i];
    else if (arg === "--role" && args[i + 1]) options.role = args[++i];
  }

  return options;
}

function readHiddenInput(promptText) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });

    if (!process.stdin.isTTY) {
      rl.question(promptText, (answer) => {
        rl.close();
        resolve(answer.trim());
      });
      return;
    }

    process.stdout.write(promptText);
    const stdin = process.stdin;
    const oldRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();

    let password = "";
    const onData = (char) => {
      char = char.toString();
      switch (char) {
        case "\n":
        case "\r":
        case "\u0004":
          stdin.setRawMode(oldRaw);
          stdin.removeListener("data", onData);
          process.stdout.write("\n");
          rl.close();
          resolve(password);
          break;
        case "\u0003":
          stdin.setRawMode(oldRaw);
          process.exit(130);
          break;
        case "\b":
        case "\x7f":
          if (password.length > 0) {
            password = password.slice(0, -1);
            process.stdout.write("\b \b");
          }
          break;
        default:
          password += char;
          process.stdout.write("*");
          break;
      }
    };

    stdin.on("data", onData);
  });
}

function escapeSqlString(str) {
  if (typeof str !== "string") return "";
  return str.replace(/'/g, "''");
}

/**
 * Tạo dữ liệu quản trị viên và câu lệnh SQL INSERT tương thích D1.
 */
export async function createAdminProvisionData(options = {}) {
  const username = options.username || "admin";
  const email = options.email || "admin@example.com";
  const password = options.password || generateRandomToken(24);
  const fullName = options.fullName || "Store Administrator";
  const role = options.role === "admin" ? "admin" : "super_admin";

  const userId = generateId("usr_");
  const pepper = typeof options.pepper === "string"
    ? options.pepper
    : (process.env.PASSWORD_PEPPER || "");
  const passwordHash = await hashPassword(password, { pepper });

  const safeUsername = escapeSqlString(username);
  const safeEmail = escapeSqlString(email);
  const safeFullName = escapeSqlString(fullName);
  const safeRole = escapeSqlString(role);
  const safeHash = escapeSqlString(passwordHash);

  const sql = `INSERT INTO users (id, username, email, password_hash, full_name, role, status, created_at, updated_at) VALUES ('${userId}', '${safeUsername}', '${safeEmail}', '${safeHash}', '${safeFullName}', '${safeRole}', 'active', datetime('now'), datetime('now')) ON CONFLICT(username) DO UPDATE SET password_hash = excluded.password_hash, role = excluded.role, status = 'active', updated_at = datetime('now');`;

  return {
    userId,
    username,
    email,
    password,
    passwordHash,
    fullName,
    role,
    sql,
  };
}

if (process.argv[1] && process.argv[1].endsWith("provision-admin.js")) {
  (async () => {
    try {
      const options = parseArgs(process.argv.slice(2));

      if (!options.username) {
        options.username = "admin";
      }
      if (!options.email) {
        console.error("Vui lòng truyền --email bằng email thật do chủ cửa hàng kiểm soát.");
        process.exit(1);
      }

      if (!options.password) {
        if (process.env.ADMIN_PASSWORD) {
          options.password = process.env.ADMIN_PASSWORD;
        } else if (process.stdin.isTTY) {
          options.password = await readHiddenInput("Nhập mật khẩu quản trị viên (được ẩn): ");
        } else {
          console.error("Không thể tạo tài khoản Admin khi chạy non-interactive nếu thiếu ADMIN_PASSWORD.");
          console.error("Hãy đặt biến môi trường ADMIN_PASSWORD hoặc chạy terminal tương tác để nhập mật khẩu ẩn.");
          process.exit(1);
        }
      }

      if (!options.password || options.password.length < 8) {
        console.error("Mật khẩu phải có độ dài tối thiểu 8 ký tự.");
        process.exit(1);
      }

      const result = await createAdminProvisionData(options);

      console.log("\n========================================================");
      console.log("PHƯỚC NGUYỄN STORE — ADMIN PROVISIONING GENERATOR (V5 HARDENED)");
      console.log("========================================================");
      console.log(`Tài khoản : ${result.username}`);
      console.log(`Email     : ${result.email}`);
      console.log(`Mật khẩu  : [ĐÃ MÃ HÓA BẢO MẬT PBKDF2]`);
      console.log(`Vai trò   : ${result.role}`);
      console.log(`User ID   : ${result.userId}`);
      console.log("--------------------------------------------------------");
      console.log("Lệnh SQL khởi tạo an toàn (lưu vào file .tmp-provision.sql rồi chạy --file để tránh shell mở rộng ký tự '$'):");
      console.log(result.sql);
      console.log("--------------------------------------------------------");
      console.log("Cách chạy trên Local D1 (lưu SQL vào .tmp-admin.sql trước, xóa ngay sau khi chạy):");
      console.log("npx wrangler d1 execute phuoc-nguyen-store-db --local --file=.tmp-admin.sql");
      console.log("========================================================\n");
    } catch (err) {
      console.error("Lỗi khởi tạo tài khoản quản trị:", err);
      process.exit(1);
    }
  })();
}
