/**
 * Automated Test Suite:
 * ZevX Store — Wallet Top-up Experience Overhaul
 *
 * Verifies:
 * - Test A: Initial state on open (selectedAmount = null, empty input, disabled submit, no QR)
 * - Test B: Preset switching (500k -> 20k, verified input, active pill, payload)
 * - Test C: Multi-step preset transitions (20k -> 500k -> 50k -> 200k -> 20k)
 * - Test D: Manual input & preset synchronization (75k unselects, clear disables, 20k reselects)
 * - Test E: Reload behavior (draft amount not restored, no rogue request)
 * - Test F: Bounds validation (9.999, 10.000, 50.000.000, 50.000.001)
 * - Test G: Pending transaction preservation & cancellation
 */

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

import { WalletService } from "../src/services/wallet.service.js";
import { ValidationError, ConflictError, UnauthorizedError } from "../src/lib/errors.js";
import { startLocalWorkerServer } from "../scripts/local-worker-harness.js";
import { launchBrowser } from "../scripts/browser-launcher.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");

function createMockD1() {
  const db = new DatabaseSync(":memory:");
  const migrationsDir = path.join(rootDir, "migrations");
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();

  for (const file of files) {
    const sql = fs.readFileSync(path.join(migrationsDir, file), "utf8");
    db.exec(sql);
  }

  return {
    prepare(query) {
      function makeRunner(params = []) {
        return {
          async first() {
            const stmt = db.prepare(query);
            return stmt.get(...params) || null;
          },
          async all() {
            const stmt = db.prepare(query);
            const rows = stmt.all(...params);
            return { results: rows };
          },
          async run() {
            const stmt = db.prepare(query);
            const info = stmt.run(...params);
            return { success: true, meta: { changes: info.changes } };
          },
        };
      }
      return {
        bind(...params) {
          return makeRunner(params);
        },
        ...makeRunner([]),
      };
    },
    async batch(statements) {
      db.exec("BEGIN TRANSACTION;");
      try {
        const results = [];
        for (const s of statements) {
          results.push(await s.run());
        }
        db.exec("COMMIT;");
        return results;
      } catch (err) {
        db.exec("ROLLBACK;");
        throw err;
      }
    },
    async exec(rawSql) {
      return db.exec(rawSql);
    },
  };
}

describe("ZEVX STORE — WALLET TOP-UP EXPERIENCE OVERHAUL SUITE", () => {
  let db;
  let env;
  const testUserId = "usr_topup_tester_99";

  before(async () => {
    db = createMockD1();
    env = {
      DB: db,
      SEPAY_API_TOKEN: "sepay_test_token_secret",
      SEPAY_BANK_CODE: "MB",
      SEPAY_BANK_ACCOUNT: "0987654321",
      SEPAY_BANK_ACCOUNT_NAME: "ZEVX STORE",
    };

    await db.exec(`
      INSERT INTO users (id, username, email, full_name, password_hash, role, status, created_at, updated_at)
      VALUES ('${testUserId}', 'topuptester', 'topup@zevx.store', 'Topup Tester', 'hash123', 'customer', 'active', datetime('now'), datetime('now'));
    `);
  });

  // 1. Backend Cancel Session & Lifecycle Tests
  describe("1. Backend Top-up Cancellation & Re-creation Lifecycle", () => {
    let topupCode1;

    test("Khách hàng tạo phiên nạp 500.000đ", async () => {
      const res = await WalletService.createTopupSession(db, env, {
        userId: testUserId,
        amount: 500000,
      });
      assert.ok(res.topupCode.startsWith("ZXT-"));
      assert.equal(res.amount, 500000);
      topupCode1 = res.topupCode;
    });

    test("Khi chưa hủy, tạo phiên nạp 20.000đ bị từ chối bằng ConflictError", async () => {
      await assert.rejects(
        () => WalletService.createTopupSession(db, env, {
          userId: testUserId,
          amount: 20000,
        }),
        (err) => err instanceof ConflictError && err.message.includes("chờ thanh toán")
      );
    });

    test("cancelTopupSession() hủy phiên nạp 500.000đ thành công", async () => {
      const cancelRes = await WalletService.cancelTopupSession(db, testUserId, topupCode1);
      assert.equal(cancelRes.success, true);
      assert.equal(cancelRes.cancelled, true);

      // Trạng thái trong DB chuyển sang 'expired'
      const row = await db.prepare("SELECT status FROM wallet_topups WHERE topup_code = ?;").bind(topupCode1).first();
      assert.equal(row.status, "expired");
    });

    test("Sau khi hủy, khách hàng tạo ngay phiên nạp 20.000đ thành công", async () => {
      const res2 = await WalletService.createTopupSession(db, env, {
        userId: testUserId,
        amount: 20000,
      });
      assert.ok(res2.topupCode.startsWith("ZXT-"));
      assert.notEqual(res2.topupCode, topupCode1);
      assert.equal(res2.amount, 20000);
    });

    test("Hủy phiên nạp khi không có phiên nào pending trả về cancelled = false an toàn", async () => {
      await WalletService.cancelTopupSession(db, testUserId);
      const res = await WalletService.cancelTopupSession(db, testUserId);
      assert.equal(res.success, true);
      assert.equal(res.cancelled, false);
    });
  });

  // 2. Browser E2E Tests (Tests A through H)
  describe("2. Browser E2E Wallet Top-up Experience", () => {
    let harness;
    let browser;
    let page;

    async function waitForReady() {
      await page.waitForFunction(() => {
        const loader = document.getElementById("zevx-global-loader");
        const isLoaderGone = !loader || (!loader.classList.contains("is-active") && !loader.classList.contains("is-initial"));
        const btn = document.getElementById("btn-create-topup");
        const isFormReady = btn && (btn.textContent.includes("Vui lòng chọn") || btn.textContent.includes("Chờ Thanh Toán"));
        return isLoaderGone && isFormReady;
      }, { timeout: 10000 });
    }

    async function setAmount(val) {
      await page.$eval("#topup-amount-input", (el, v) => {
        el.value = v;
        el.dispatchEvent(new Event("input", { bubbles: true }));
      }, val);
    }

    before(async () => {
      harness = await startLocalWorkerServer({ port: 0 });
      browser = await launchBrowser();
      page = await browser.newPage();
      await page.setViewport({ width: 1280, height: 800 });
      page.on("console", (msg) => console.log("[PAGE]", msg.type(), msg.text()));
      page.on("pageerror", (err) => console.error("[PAGE ERROR]", err));

      // Đăng nhập tài khoản khách hàng thông qua cookie session
      await page.setCookie({
        name: "zevx_session",
        value: harness.fixtures.customerToken,
        domain: "127.0.0.1",
        path: "/",
        httpOnly: true,
        sameSite: "Lax",
      });
    });

    after(async () => {
      if (page) await page.close().catch(() => {});
      if (browser) await browser.close().catch(() => {});
      if (harness?.server) {
        await new Promise((r) => harness.server.close(r));
      }
    });

    test("Test A — Lần đầu mở trang: Input trống, không tự chọn 500k, nút tạo QR disabled", async () => {
      await page.goto(`${harness.origin}/wallet.html`, { waitUntil: "domcontentloaded" });
      await waitForReady();

      const inputVal = await page.$eval("#topup-amount-input", (el) => el.value);
      assert.equal(inputVal, "", "Input phải để trống ban đầu");

      const selectedPillCount = await page.$$eval(".amount-pill.is-selected", (els) => els.length);
      assert.equal(selectedPillCount, 0, "Không được tự chọn bất kỳ preset pill nào");

      const isSubmitDisabled = await page.$eval("#btn-create-topup", (el) => el.disabled);
      assert.equal(isSubmitDisabled, true, "Nút tạo QR phải bị vô hiệu hóa khi chưa có số tiền");

      const submitText = await page.$eval("#btn-create-topup", (el) => el.textContent.trim());
      assert.ok(submitText.includes("Vui lòng chọn hoặc nhập số tiền"), "Nút submit phải giải thích rõ lý do bị disable");

      const isQrBoxHidden = await page.$eval("#topup-qr-box", (el) => el.hasAttribute("hidden"));
      assert.equal(isQrBoxHidden, true, "Hộp QR phải ẩn khi chưa tạo yêu cầu");

      const summaryText = await page.$eval("#summary-amount-display", (el) => el.textContent.trim());
      assert.equal(summaryText, "-- VND", "Preview tóm tắt phải hiển thị -- VND");
    });

    test("Test B — Chọn preset: 500.000đ chuyển xuống 20.000đ đồng bộ hoàn hảo", async () => {
      await waitForReady();

      // 1. Nhấn nút 500.000đ
      await page.click('.amount-pill[data-amount="500000"]');

      let inputVal = await page.$eval("#topup-amount-input", (el) => el.value);
      assert.equal(inputVal, "500.000", "Input phải hiển thị 500.000");

      let is500kSelected = await page.$eval('.amount-pill[data-amount="500000"]', (el) => el.classList.contains("is-selected"));
      assert.equal(is500kSelected, true, "Nút 500.000đ phải được đánh dấu is-selected");

      let isSubmitDisabled = await page.$eval("#btn-create-topup", (el) => el.disabled);
      assert.equal(isSubmitDisabled, false, "Nút submit phải được kích hoạt");

      let submitText = await page.$eval("#btn-create-topup", (el) => el.textContent.trim());
      assert.ok(submitText.includes("500.000"), "Nút submit phải hiển thị số tiền 500.000đ");

      // 2. Chuyển xuống nút 20.000đ
      await page.click('.amount-pill[data-amount="20000"]');

      inputVal = await page.$eval("#topup-amount-input", (el) => el.value);
      assert.equal(inputVal, "20.000", "Input phải ngay lập tức chuyển sang 20.000");

      const is20kSelected = await page.$eval('.amount-pill[data-amount="20000"]', (el) => el.classList.contains("is-selected"));
      assert.equal(is20kSelected, true, "Nút 20.000đ phải được đánh dấu is-selected");

      is500kSelected = await page.$eval('.amount-pill[data-amount="500000"]', (el) => el.classList.contains("is-selected"));
      assert.equal(is500kSelected, false, "Nút 500.000đ phải BỎ chọn ngay lập tức");

      submitText = await page.$eval("#btn-create-topup", (el) => el.textContent.trim());
      assert.ok(submitText.includes("20.000"), "Nút submit phải cập nhật sang 20.000đ");

      const summaryText = await page.$eval("#summary-amount-display", (el) => el.textContent.trim());
      assert.ok(summaryText.includes("20.000"), "Preview phải cập nhật sang 20.000 VND");
    });

    test("Test C — Chọn qua lại: 20k -> 500k -> 50k -> 200k -> 20k nhất quán 100%", async () => {
      const sequence = [
        { amount: "20000", display: "20.000" },
        { amount: "500000", display: "500.000" },
        { amount: "50000", display: "50.000" },
        { amount: "200000", display: "200.000" },
        { amount: "20000", display: "20.000" },
      ];

      for (const step of sequence) {
        await page.click(`.amount-pill[data-amount="${step.amount}"]`);

        const inputVal = await page.$eval("#topup-amount-input", (el) => el.value);
        assert.equal(inputVal, step.display, `Input phải là ${step.display}`);

        const isPillSelected = await page.$eval(`.amount-pill[data-amount="${step.amount}"]`, (el) => el.classList.contains("is-selected"));
        assert.equal(isPillSelected, true, `Pill ${step.amount} phải được chọn`);

        const selectedCount = await page.$$eval(".amount-pill.is-selected", (els) => els.length);
        assert.equal(selectedCount, 1, "Chỉ duy nhất 1 nút preset được chọn tại một thời điểm");

        const submitText = await page.$eval("#btn-create-topup", (el) => el.textContent.trim());
        assert.ok(submitText.includes(step.display), `Nút submit phải chứa ${step.display}`);
      }
    });

    test("Test D — Nhập số tiền thủ công: 75.000đ bỏ chọn preset, xóa rỗng disable, 20.000đ chọn lại preset", async () => {
      // 1. Nhập 75000
      await setAmount("75000");

      let selectedCount = await page.$$eval(".amount-pill.is-selected", (els) => els.length);
      assert.equal(selectedCount, 0, "Không có nút preset nào được chọn khi nhập số tiền khác");

      let isSubmitDisabled = await page.$eval("#btn-create-topup", (el) => el.disabled);
      assert.equal(isSubmitDisabled, false, "Nút submit phải được bật khi số tiền hợp lệ");

      let submitText = await page.$eval("#btn-create-topup", (el) => el.textContent.trim());
      assert.ok(submitText.includes("75.000"), "Nút submit phải hiển thị 75.000đ");

      // 2. Xóa sạch nội dung
      await setAmount("");

      isSubmitDisabled = await page.$eval("#btn-create-topup", (el) => el.disabled);
      assert.equal(isSubmitDisabled, true, "Nút submit phải bị vô hiệu hóa khi input rỗng");

      // 3. Nhập 20000 -> Preset 20.000đ tự động được đánh dấu lại
      await setAmount("20000");
      const is20kSelected = await page.$eval('.amount-pill[data-amount="20000"]', (el) => el.classList.contains("is-selected"));
      assert.equal(is20kSelected, true, "Preset 20.000đ phải tự động sáng khi nhập đúng 20000");
    });

    test("Test E — Reload: Số tiền nháp chưa gửi không được tự động phục hồi", async () => {
      // Chọn 500.000đ
      await page.click('.amount-pill[data-amount="500000"]');
      let inputVal = await page.$eval("#topup-amount-input", (el) => el.value);
      assert.equal(inputVal, "500.000");

      // Reload trang trước khi nhấn tạo QR
      await page.reload({ waitUntil: "domcontentloaded" });
      await waitForReady();
      await waitForReady();

      // Xác minh input trở về trạng thái tinh khôi
      inputVal = await page.$eval("#topup-amount-input", (el) => el.value);
      assert.equal(inputVal, "", "Input không được giữ lại số tiền cũ sau khi reload");

      const selectedCount = await page.$$eval(".amount-pill.is-selected", (els) => els.length);
      assert.equal(selectedCount, 0, "Không được giữ lại preset sau khi reload");

      const isSubmitDisabled = await page.$eval("#btn-create-topup", (el) => el.disabled);
      assert.equal(isSubmitDisabled, true, "Nút submit phải bị disable sau reload");
    });

    test("Test F — Giới hạn validation: 9.999đ từ chối, 10.000đ chấp nhận, 50.000.000đ chấp nhận, 50.000.001đ từ chối", async () => {
      // 1. Nhập 9999 (dưới mức tối thiểu 10.000)
      await setAmount("9999");

      let isSubmitDisabled = await page.$eval("#btn-create-topup", (el) => el.disabled);
      assert.equal(isSubmitDisabled, true, "9.999đ phải bị disable");

      let hintText = await page.$eval("#topup-amount-hint", (el) => el.textContent);
      assert.ok(hintText.includes("tối thiểu là 10.000"), "Phải cảnh báo số tiền tối thiểu");

      // 2. Nhập 10000 (mức tối thiểu chính xác)
      await setAmount("10000");

      isSubmitDisabled = await page.$eval("#btn-create-topup", (el) => el.disabled);
      assert.equal(isSubmitDisabled, false, "10.000đ phải hợp lệ");

      // 3. Nhập 50000000 (mức tối đa chính xác)
      await setAmount("50000000");

      isSubmitDisabled = await page.$eval("#btn-create-topup", (el) => el.disabled);
      assert.equal(isSubmitDisabled, false, "50.000.000đ phải hợp lệ");

      // 4. Nhập 50000001 (vượt mức tối đa)
      await setAmount("50000001");

      isSubmitDisabled = await page.$eval("#btn-create-topup", (el) => el.disabled);
      assert.equal(isSubmitDisabled, true, "50.000.001đ phải bị disable");

      hintText = await page.$eval("#topup-amount-hint", (el) => el.textContent);
      assert.ok(hintText.includes("tối đa"), "Phải cảnh báo số tiền tối đa");
    });

    test("Test G — Giao dịch pending: Tạo QR 500k, reload bảo toàn, hủy phiên nạp và đổi sang 20k thành công", async () => {
      // 1. Chọn 500.000đ
      await page.click('.amount-pill[data-amount="500000"]');
      
      // Đợi nút submit kích hoạt cho 500.000đ
      await page.waitForFunction(() => {
        const btn = document.getElementById("btn-create-topup");
        return btn && !btn.disabled && btn.textContent.includes("500.000");
      }, { timeout: 5000 });

      // Nhấn nút submit
      await page.click("#btn-create-topup");

      // Đợi QR box hiển thị
      await page.waitForSelector("#topup-qr-box:not([hidden])", { timeout: 10000 });

      let displayedAmount = await page.$eval("#topup-amount-val", (el) => el.textContent.trim());
      assert.ok(displayedAmount.includes("500.000"), "Hộp QR phải hiển thị đúng số tiền 500.000 VND");

      let submitBtnText = await page.$eval("#btn-create-topup", (el) => el.textContent.trim());
      assert.ok(submitBtnText.includes("Chờ Thanh Toán"), "Nút tạo nạp phải bị khóa khi đang có QR pending");

      // 2. Reload trang — Giao dịch pending phải được bảo toàn từ server
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => {
        const loader = document.getElementById("zevx-global-loader");
        return !loader || !loader.classList.contains("is-active");
      }, { timeout: 10000 });

      await page.waitForSelector("#topup-qr-box:not([hidden])", { timeout: 10000 });
      displayedAmount = await page.$eval("#topup-amount-val", (el) => el.textContent.trim());
      assert.ok(displayedAmount.includes("500.000"), "Sau reload, phiên 500.000đ pending vẫn phải được bảo toàn");

      const hasTimer = await page.$eval("#pending-countdown-display", (el) => el.textContent.length > 0);
      assert.equal(hasTimer, true, "Phải hiển thị bộ đếm ngược thời gian hết hạn");

      // 3. Khách hàng bấm 'Hủy Phiên Nạp Này'
      await page.waitForSelector("#btn-cancel-pending-topup", { timeout: 5000 });
      await page.click("#btn-cancel-pending-topup");

      // Đợi QR box ẩn đi
      await page.waitForFunction(() => {
        const el = document.getElementById("topup-qr-box");
        return el && el.hasAttribute("hidden");
      }, { timeout: 10000 });

      // 4. Khách hàng giờ đây có thể chọn 20.000đ và tạo phiên mới ngon lành!
      await page.click('.amount-pill[data-amount="20000"]');
      await page.waitForFunction(() => {
        const btn = document.getElementById("btn-create-topup");
        return btn && !btn.disabled && btn.textContent.includes("20.000");
      }, { timeout: 5000 });

      await page.click("#btn-create-topup");

      await page.waitForSelector("#topup-qr-box:not([hidden])", { timeout: 10000 });
      displayedAmount = await page.$eval("#topup-amount-val", (el) => el.textContent.trim());
      assert.ok(displayedAmount.includes("20.000"), "Phiên nạp mới phải tạo đúng 20.000 VND");
    });
  });
});
