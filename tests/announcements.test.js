/**
 * Test Suite: ZevX Store — Announcement & Campaign Popup System
 *
 * Covers:
 * 1. D1 Schema & Migration Invariants (announcements table, indexes, default welcome seed)
 * 2. Public API & Active Announcement Filtering (priority, status, date bounds, audience)
 * 3. Event Tracking & Metrics (impression, dismiss, cta_click increments)
 * 4. Admin CRUD, Duplicate & Toggle Status Operations
 * 5. Security & Input Validation (CTA URL sanitize, XSS guard, date bounds)
 * 6. RBAC Enforcement (Guest/Customer 401/403, Admin 200/201)
 */

import { test, describe, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

import worker from "../src/worker.js";
import { AnnouncementsService } from "../src/services/announcements.service.js";
import { AnnouncementsRepository } from "../src/db/announcements.repository.js";
import { UserService } from "../src/services/user.service.js";
import { ValidationError, NotFoundError, ForbiddenError } from "../src/lib/errors.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");

function createTestDb() {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");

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
    rawDb: db,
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
    async exec(sql) {
      db.exec(sql);
      return { success: true };
    },
  };
}

describe("ZEVX STORE — ANNOUNCEMENTS & PROMOTIONAL POPUP SUITE", () => {
  let db;
  let env;
  let adminUser;
  let adminSessionToken;
  let customerUser;
  let customerSessionToken;

  before(async () => {
    db = createTestDb();
    env = {
      DB: db,
      APP_NAME: "ZevX Store Test",
      APP_ENV: "test",
      SESSION_SECRET: "test_secret_for_sessions_1234567890",
      ASSETS: {
        async fetch() {
          return new Response("OK", { status: 200 });
        },
      },
    };

    // 1. Tạo Super Admin
    const adminReg = await UserService.register(db, {
      username: "superadmin_ann",
      email: "admin@zevx.store",
      password: "AdminPassword123!",
      fullName: "ZevX Super Administrator",
    });
    adminUser = adminReg.user;
    await db.exec(`UPDATE users SET role = 'super_admin' WHERE id = '${adminUser.id}';`);
    const adminLogin = await UserService.login(db, {
      identifier: "superadmin_ann",
      password: "AdminPassword123!",
    });
    adminSessionToken = adminLogin.token;

    // 2. Tạo Customer
    const custReg = await UserService.register(db, {
      username: "customer_ann",
      email: "customer@zevx.store",
      password: "CustPassword123!",
      fullName: "ZevX Customer",
    });
    customerUser = custReg.user;
    const custLogin = await UserService.login(db, {
      identifier: "customer_ann",
      password: "CustPassword123!",
    });
    customerSessionToken = custLogin.token;
  });

  // ===========================================================================
  // 1. Migration & Seed Invariants
  // ===========================================================================
  describe("1. Schema & Default Seed Invariants", () => {
    test("Migration 0016 chèn thành công chiến dịch chào mừng ban đầu", async () => {
      const initial = await AnnouncementsRepository.findById(db, "ann_welcome_zevx_2026");
      assert.ok(initial, "Chiến dịch chào mừng mặc định phải tồn tại");
      assert.equal(initial.status, "published");
      assert.equal(initial.cta_enabled, 1);
      assert.equal(initial.priority, 10);
      assert.ok(initial.image_url.includes("announcement-welcome.webp"));
    });

    test("Chỉ mục tối ưu cho bảng announcements đã được thiết lập", () => {
      const indexes = db.rawDb
        .prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='announcements';")
        .all();
      const names = indexes.map((i) => i.name);
      assert.ok(names.includes("idx_announcements_status"));
      assert.ok(names.includes("idx_announcements_priority"));
      assert.ok(names.includes("idx_announcements_schedule"));
    });
  });

  // ===========================================================================
  // 2. Public Active Announcement Query & Priority Engine
  // ===========================================================================
  describe("2. Public Active Announcement Query & Priority Engine", () => {
    test("getActiveAnnouncement trả về thông báo hợp lệ cho khách truy cập", async () => {
      const active = await AnnouncementsService.getActiveAnnouncement(db, {
        user: null,
        pathname: "/",
      });

      assert.ok(active);
      assert.equal(active.id, "ann_welcome_zevx_2026");
      assert.equal(active.title, "Chào Mừng Đến Với ZevX Store");
      assert.equal(active.ctaEnabled, true);
      assert.equal(active.ctaUrl, "/products.html");
      // Tuyệt đối không để lộ trường nội bộ
      assert.equal(active.internal_name, undefined);
      assert.equal(active.created_by, undefined);
      assert.equal(active.impression_count, undefined);
    });

    test("Chiến dịch có priority cao hơn được ưu tiên hiển thị trước", async () => {
      // Tạo chiến dịch ưu đãi VIP với priority = 99
      const highPriority = await AnnouncementsService.createAnnouncement(
        db,
        {
          internalName: "Flash Sale VIP",
          title: "Sự Kiện Flash Sale Giờ Vàng",
          description: "Giảm giá đặc biệt cho tài khoản game VIP.",
          imageUrl: "/assets/images/banners/announcement-welcome.webp",
          ctaEnabled: true,
          ctaLabel: "Săn Ngay",
          ctaUrl: "/products.html?category=accounts",
          frequency: "once_per_day",
          audience: "all",
          status: "published",
          priority: 99,
          startAt: new Date(Date.now() - 3600000).toISOString(),
          endAt: new Date(Date.now() + 86400000).toISOString(),
        },
        adminUser.id
      );

      const active = await AnnouncementsService.getActiveAnnouncement(db, { user: null });
      assert.equal(active.id, highPriority.id);
      assert.equal(active.title, "Sự Kiện Flash Sale Giờ Vàng");

      // Xóa chiến dịch vừa tạo để không ảnh hưởng test sau
      await AnnouncementsService.deleteAnnouncement(db, highPriority.id, adminUser.id);
    });

    test("Chiến dịch ở trạng thái draft/disabled không bao giờ được hiển thị ra ngoài", async () => {
      const draft = await AnnouncementsService.createAnnouncement(
        db,
        {
          internalName: "Bản nháp tương lai",
          title: "Chưa được duyệt",
          imageUrl: "/assets/images/banners/announcement-welcome.webp",
          status: "draft",
          priority: 999,
        },
        adminUser.id
      );

      const active = await AnnouncementsService.getActiveAnnouncement(db, { user: null });
      assert.notEqual(active.id, draft.id);

      await AnnouncementsService.deleteAnnouncement(db, draft.id, adminUser.id);
    });

    test("Chiến dịch hết hạn (end_at trong quá khứ) tự động không hiển thị", async () => {
      const expired = await AnnouncementsService.createAnnouncement(
        db,
        {
          internalName: "Đã hết hạn",
          title: "Sự kiện cũ",
          imageUrl: "/assets/images/banners/announcement-welcome.webp",
          status: "published",
          priority: 999,
          startAt: new Date(Date.now() - 7200000).toISOString(),
          endAt: new Date(Date.now() - 3600000).toISOString(),
        },
        adminUser.id
      );

      const active = await AnnouncementsService.getActiveAnnouncement(db, { user: null });
      assert.notEqual(active.id, expired.id);

      await AnnouncementsService.deleteAnnouncement(db, expired.id, adminUser.id);
    });

    test("Lọc theo đối tượng (Audience filtering): users_only không hiển thị cho khách vãng lai", async () => {
      const memberOnly = await AnnouncementsService.createAnnouncement(
        db,
        {
          internalName: "Đặc quyền thành viên",
          title: "Ưu Đãi Dành Riêng Khách Đã Đăng Nhập",
          imageUrl: "/assets/images/banners/announcement-welcome.webp",
          status: "published",
          priority: 50,
          audience: "users_only",
        },
        adminUser.id
      );

      // Khách vãng lai gọi
      const guestActive = await AnnouncementsService.getActiveAnnouncement(db, { user: null });
      assert.notEqual(guestActive.id, memberOnly.id);

      // Khách đăng nhập gọi
      const userActive = await AnnouncementsService.getActiveAnnouncement(db, { user: customerUser });
      assert.equal(userActive.id, memberOnly.id);

      await AnnouncementsService.deleteAnnouncement(db, memberOnly.id, adminUser.id);
    });
  });

  // ===========================================================================
  // 3. Event Tracking & Metrics Engine
  // ===========================================================================
  describe("3. Event Tracking & Metrics Engine", () => {
    test("Tăng chính xác số lượng impression, dismiss và cta_click", async () => {
      const annId = "ann_welcome_zevx_2026";
      const before = await AnnouncementsRepository.findById(db, annId);
      const startImp = Number(before.impression_count || 0);
      const startDis = Number(before.dismiss_count || 0);
      const startClick = Number(before.cta_click_count || 0);

      await AnnouncementsService.recordEvent(db, annId, "impression");
      await AnnouncementsService.recordEvent(db, annId, "dismiss");
      await AnnouncementsService.recordEvent(db, annId, "cta_click");

      const after = await AnnouncementsRepository.findById(db, annId);
      assert.equal(Number(after.impression_count), startImp + 1);
      assert.equal(Number(after.dismiss_count), startDis + 1);
      assert.equal(Number(after.cta_click_count), startClick + 1);
    });

    test("Từ chối loại sự kiện không hợp lệ", async () => {
      await assert.rejects(
        () => AnnouncementsService.recordEvent(db, "ann_welcome_zevx_2026", "malicious_hack"),
        (err) => err instanceof ValidationError
      );
    });
  });

  // ===========================================================================
  // 4. Admin Operations & Lifecycle Management
  // ===========================================================================
  describe("4. Admin Operations & Lifecycle Management", () => {
    let createdId;

    test("Admin tạo mới thông báo thành công", async () => {
      const created = await AnnouncementsService.createAnnouncement(
        db,
        {
          internalName: "Chiến dịch Tết 2026",
          title: "Khai Xuân Rộn Ràng",
          description: "Nạp ví nhận ngay giftcode Roblox.",
          imageUrl: "/assets/images/banners/announcement-welcome.webp",
          badgeText: "HOT 2026",
          ctaEnabled: true,
          ctaLabel: "Nạp Ví Ngay",
          ctaUrl: "/wallet.html",
          frequency: "once_per_session",
          audience: "all",
          status: "published",
          priority: 20,
        },
        adminUser.id
      );

      assert.ok(created.id);
      assert.equal(created.internal_name, "Chiến dịch Tết 2026");
      assert.equal(created.title, "Khai Xuân Rộn Ràng");
      createdId = created.id;
    });

    test("Admin cập nhật thông báo và tự động tăng số version", async () => {
      const updated = await AnnouncementsService.updateAnnouncement(
        db,
        createdId,
        {
          title: "Khai Xuân Rộn Ràng — Cập Nhật Mới",
          priority: 25,
        },
        adminUser.id
      );

      assert.equal(updated.title, "Khai Xuân Rộn Ràng — Cập Nhật Mới");
      assert.equal(updated.priority, 25);
      assert.equal(updated.version, 2, "Cập nhật tiêu đề phải tăng số version để reset trạng thái đóng cũ");
    });

    test("Admin bật / tắt trạng thái (Toggle Status)", async () => {
      const disabled = await AnnouncementsService.toggleStatus(db, createdId, adminUser.id);
      assert.equal(disabled.status, "disabled");

      const enabled = await AnnouncementsService.toggleStatus(db, createdId, adminUser.id);
      assert.equal(enabled.status, "published");
    });

    test("Admin nhân bản chiến dịch (Duplicate)", async () => {
      const cloned = await AnnouncementsService.duplicateAnnouncement(db, createdId, adminUser.id);
      assert.ok(cloned.id);
      assert.notEqual(cloned.id, createdId);
      assert.equal(cloned.status, "draft", "Chiến dịch nhân bản phải ở trạng thái draft");
      assert.ok(cloned.internal_name.includes("(Bản sao)"));

      // Dọn dẹp bản sao
      await AnnouncementsService.deleteAnnouncement(db, cloned.id, adminUser.id);
    });

    test("Admin xóa thông báo thành công", async () => {
      const success = await AnnouncementsService.deleteAnnouncement(db, createdId, adminUser.id);
      assert.equal(success, true);

      await assert.rejects(
        () => AnnouncementsService.getAnnouncement(db, createdId),
        (err) => err instanceof NotFoundError
      );
    });
  });

  // ===========================================================================
  // 5. Security & Input Validation Invariants
  // ===========================================================================
  describe("5. Security & Input Validation Invariants", () => {
    test("Chặn đường dẫn CTA nguy hiểm (javascript:, data:, vbscript:)", async () => {
      await assert.rejects(
        () =>
          AnnouncementsService.createAnnouncement(
            db,
            {
              internalName: "Malicious Campaign",
              title: "Click for Free Robux",
              imageUrl: "/assets/images/banners/announcement-welcome.webp",
              ctaEnabled: true,
              ctaLabel: "Hack",
              ctaUrl: "javascript:alert(document.cookie)",
            },
            adminUser.id
          ),
        (err) => err instanceof ValidationError && err.message.includes("không an toàn")
      );
    });

    test("Chặn đường dẫn hình ảnh có path traversal ('..')", async () => {
      await assert.rejects(
        () =>
          AnnouncementsService.createAnnouncement(
            db,
            {
              internalName: "Path Traversal Campaign",
              title: "Test Image",
              imageUrl: "/assets/images/../../../etc/passwd",
            },
            adminUser.id
          ),
        (err) => err instanceof ValidationError
      );
    });

    test("Chặn thời điểm kết thúc nhỏ hơn thời điểm bắt đầu", async () => {
      await assert.rejects(
        () =>
          AnnouncementsService.createAnnouncement(
            db,
            {
              internalName: "Invalid Dates",
              title: "Test Dates",
              imageUrl: "/assets/images/banners/announcement-welcome.webp",
              startAt: new Date(Date.now() + 86400000).toISOString(),
              endAt: new Date(Date.now()).toISOString(),
            },
            adminUser.id
          ),
        (err) => err instanceof ValidationError && err.message.includes("kết thúc")
      );
    });
  });

  // ===========================================================================
  // 6. HTTP Routing & RBAC via Worker Fetch
  // ===========================================================================
  describe("6. HTTP Routing & RBAC via Worker Fetch", () => {
    test("GET /api/v1/announcements/active trả 200 OK công khai cho mọi khách", async () => {
      const req = new Request("https://zevxstorez.pages.dev/api/v1/announcements/active");
      const res = await worker.fetch(req, env);
      assert.equal(res.status, 200);
      const json = await res.json();
      assert.equal(json.success, true);
      assert.ok(json.data.title);
    });

    test("POST /api/v1/announcements/:id/events ghi nhận tương tác thành công", async () => {
      const req = new Request("https://zevxstorez.pages.dev/api/v1/announcements/ann_welcome_zevx_2026/events", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "impression" }),
      });
      const res = await worker.fetch(req, env);
      assert.equal(res.status, 200);
      const json = await res.json();
      assert.equal(json.success, true);
      assert.equal(json.data.recorded, true);
    });

    test("Khách chưa đăng nhập bị chặn 401 khi gọi API Admin Announcements", async () => {
      const req = new Request("https://zevxstorez.pages.dev/api/v1/admin/announcements");
      const res = await worker.fetch(req, env);
      assert.equal(res.status, 401);
    });

    test("Customer bị chặn 403 khi gọi API Admin Announcements", async () => {
      const req = new Request("https://zevxstorez.pages.dev/api/v1/admin/announcements", {
        headers: { Cookie: `zevx_session=${customerSessionToken};` },
      });
      const res = await worker.fetch(req, env);
      assert.equal(res.status, 403);
    });

    test("Admin được phép gọi GET /api/v1/admin/announcements (HTTP 200)", async () => {
      const req = new Request("https://zevxstorez.pages.dev/api/v1/admin/announcements", {
        headers: { Cookie: `zevx_session=${adminSessionToken};` },
      });
      const res = await worker.fetch(req, env);
      assert.equal(res.status, 200);
      const json = await res.json();
      assert.equal(json.success, true);
      assert.ok(Array.isArray(json.data.items));
      assert.ok(json.data.stats);
    });
  });
});
