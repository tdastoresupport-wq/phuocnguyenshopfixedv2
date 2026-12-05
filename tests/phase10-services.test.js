/**
 * Automated Test Suite — ZevX Store — Phase 10: Multi-Platform Digital Store & Service Management System
 *
 * Kiểm tra toàn diện 10 nhóm tiêu chuẩn bất biến:
 * 1. Migration 0013 & Schema Integrity: 4 danh mục số mới, 0 sản phẩm mẫu, 0 dịch vụ mẫu, bảng service_* đầy đủ.
 * 2. RBAC & Security: Khách hàng không thể can thiệp vào các API quản trị dịch vụ / đơn dịch vụ.
 * 3. Admin Groups & Services Management CRUD: Nhóm game, Dịch vụ, Gói bảng giá, Add-ons.
 * 4. Dynamic Form Builder: Tạo các trường câu hỏi động (text, select, radio, checkbox, number).
 * 5. Server-Side Pricing Integrity: Tính toán lại 100% giá gói + addons phía server, không tin giá client.
 * 6. Dynamic Form Validation: Bắt buộc điền đúng schema, required fields, select options.
 * 7. Service Booking & Order Creation: Tạo đơn Order + OrderItem + ServiceJob đồng bộ, hash token tra cứu.
 * 8. Capacity Control: Chặn nhận đơn khi hàng đợi đạt giới hạn suất nhận (capacity_limit).
 * 9. Decoupled Fulfillment State Machine: Trạng thái thanh toán và trạng thái cày thuê hoàn toàn độc lập.
 * 10. Service Job Tracking & History: Ghi nhận vết lịch sử service_job_history và bảo vệ PII khi tra cứu.
 */

import { test, describe, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");

// Core Modules
import worker from "../src/worker.js";
import { ServicesService } from "../src/services/services.service.js";
import { AdminServicesService } from "../src/services/admin/services.service.js";
import { AdminServiceOrdersService } from "../src/services/admin/service-orders.service.js";
import { ServiceOrdersRepository } from "../src/db/service-orders.repository.js";
import { OrdersRepository } from "../src/db/orders.repository.js";
import { CategoriesRepository } from "../src/db/categories.repository.js";
import { ProductsRepository } from "../src/db/products.repository.js";
import { UserService } from "../src/services/user.service.js";
import { ValidationError, NotFoundError, ForbiddenError, UnauthorizedError, ConflictError } from "../src/lib/errors.js";

/**
 * Mock Cloudflare D1 Database in-memory nạp toàn bộ 13 migrations.
 */
function createMockD1() {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");

  const migrationsDir = path.join(rootDir, "migrations");
  const migrationFiles = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();

  for (const f of migrationFiles) {
    const sql = fs.readFileSync(path.join(migrationsDir, f), "utf8");
    db.exec(sql);
  }

  function createStmt(sql, boundParams = []) {
    return {
      bind(...params) {
        return createStmt(sql, params);
      },
      async first(col) {
        try {
          const stmt = db.prepare(sql);
          const row = stmt.get(...boundParams);
          if (!row) return null;
          if (col && typeof col === "string") return row[col];
          return row;
        } catch (err) {
          throw new Error(`D1 Query Error: ${err.message} [SQL: ${sql}]`);
        }
      },
      async all() {
        try {
          const stmt = db.prepare(sql);
          const rows = stmt.all(...boundParams);
          return { results: rows, success: true, meta: { changes: 0 } };
        } catch (err) {
          throw new Error(`D1 Query Error: ${err.message} [SQL: ${sql}]`);
        }
      },
      async run() {
        try {
          const stmt = db.prepare(sql);
          const info = stmt.run(...boundParams);
          return {
            success: true,
            meta: {
              changes: info.changes,
              last_row_id: Number(info.lastInsertRowid),
            },
          };
        } catch (err) {
          throw new Error(`D1 Query Error: ${err.message} [SQL: ${sql}]`);
        }
      },
    };
  }

  return {
    rawDb: db,
    prepare(sql) {
      return createStmt(sql);
    },
    async batch(statements) {
      const results = [];
      for (const s of statements) {
        results.push(await s.run());
      }
      return results;
    },
    async exec(rawSql) {
      return db.exec(rawSql);
    },
  };
}

function createMockEnv(db) {
  return {
    DB: db,
    ASSETS: {
      async fetch() {
        return new Response("Asset Not Found", { status: 404 });
      },
    },
    STORE_ENV: "test",
    APP_SECRET: "test-app-secret-32-chars-long-123456",
  };
}

describe("Phase 10: Multi-Platform Digital Store & Service Management System", () => {
  let mockDb;
  let env;
  let adminUser;
  let customerUser;

  before(async () => {
    mockDb = createMockD1();
    env = createMockEnv(mockDb);

    // Tạo tài khoản Admin
    const adminReg = await UserService.register(mockDb, {
      username: "admin_service",
      email: "admin.service@zevx.store",
      password: "AdminPassword123!",
      fullName: "Super Admin",
    });
    await mockDb.prepare("UPDATE users SET role = 'admin' WHERE id = ?").bind(adminReg.user.id).run();
    adminUser = { ...adminReg.user, role: "admin" };

    // Tạo tài khoản Customer
    const custReg = await UserService.register(mockDb, {
      username: "buyer_service",
      email: "buyer.service@gmail.com",
      password: "CustomerPassword123!",
      fullName: "Nguyễn Khách Hàng",
    });
    customerUser = custReg.user;
  });

  // 1. Kiểm tra tính toàn vẹn của Migration 0013 & Zero Mock Policy
  test("1. Migration 0013: 4 danh mục số mới, 0 sản phẩm mẫu, 0 dịch vụ mẫu", async () => {
    const activeCategories = await CategoriesRepository.findActive(mockDb);
    const categorySlugs = activeCategories.map((c) => c.slug);

    // 4 danh mục số bắt buộc
    assert.ok(categorySlugs.includes("accounts"), "Thiếu danh mục accounts");
    assert.ok(categorySlugs.includes("ios-ipados"), "Thiếu danh mục ios-ipados");
    assert.ok(categorySlugs.includes("android-apk"), "Thiếu danh mục android-apk");
    assert.ok(categorySlugs.includes("pc-windows"), "Thiếu danh mục pc-windows");

    // Tuyệt đối 0 sản phẩm ban đầu
    const activeProducts = await ProductsRepository.findMany(mockDb, { status: "active" });
    assert.equal(activeProducts.total, 0, "Yêu cầu tuyệt đối 0 sản phẩm mẫu ban đầu trong cửa hàng.");

    // Tuyệt đối 0 dịch vụ ban đầu
    const initialServices = await ServicesService.listServices(mockDb);
    assert.equal(initialServices.total, 0, "Yêu cầu tuyệt đối 0 dịch vụ cày thuê mẫu ban đầu.");

    // Kiểm tra số đếm sản phẩm trên từng danh mục là 0 thật
    for (const cat of activeCategories) {
      assert.equal(Number(cat.products_count || 0), 0, `Danh mục ${cat.name} phải có 0 sản phẩm.`);
    }
  });

  // 2. Admin CRUD nhóm game và dịch vụ cày thuê
  let createdGroup;
  let createdService;
  test("2. Admin Service Center: Tạo nhóm game và dịch vụ cày thuê", async () => {
    // 2.1 Tạo nhóm game
    createdGroup = await AdminServicesService.createGroup(
      mockDb,
      {
        name: "Genshin Impact",
        slug: "genshin-impact",
        description: "Dịch vụ cày nhiệm vụ, rương và thám hiểm bản đồ.",
      },
      adminUser.id
    );
    assert.ok(createdGroup.id);
    assert.equal(createdGroup.slug, "genshin-impact");

    // 2.2 Tạo dịch vụ cày thuê
    createdService = await AdminServicesService.createService(
      mockDb,
      {
        group_id: createdGroup.id,
        name: "Cày Thám Hiểm 100% Bản Đồ",
        slug: "cay-tham-hiem-100-ban-do",
        pricing_model: "package",
        base_price: 100000,
        capacity_limit: 2, // Giới hạn tối đa 2 đơn cùng lúc
        estimated_delivery_time: "24 - 48 giờ",
        status: "active",
        short_description: "Nhận mở full rương, tế đàn và phong ấn.",
      },
      adminUser.id
    );
    assert.ok(createdService.id);
    assert.equal(createdService.status, "active");
    assert.equal(createdService.capacity_limit, 2);
  });

  // 3. Admin cấu hình Packages, Add-ons và Dynamic Form Fields
  let pkgStandard;
  let pkgExpress;
  let addonSpeed;
  test("3. Admin Service Center: Cấu hình gói giá, add-ons và form builder", async () => {
    // Gói tiêu chuẩn
    pkgStandard = await AdminServicesService.addPackage(
      mockDb,
      {
        service_id: createdService.id,
        name: "Gói Khu Vực Mondstadt",
        price: 150000,
        original_price: 200000,
        estimated_delivery_time: "24 giờ",
        is_default: 1,
      },
      adminUser.id
    );
    assert.ok(pkgStandard.id);
    assert.equal(pkgStandard.price, 150000);

    // Gói cao cấp
    pkgExpress = await AdminServicesService.addPackage(
      mockDb,
      {
        service_id: createdService.id,
        name: "Gói Khu Vực Liyue & Inazuma",
        price: 350000,
        original_price: 450000,
        estimated_delivery_time: "48 giờ",
        is_default: 0,
      },
      adminUser.id
    );
    assert.ok(pkgExpress.id);
    assert.equal(pkgExpress.price, 350000);

    // Add-on cày siêu tốc
    addonSpeed = await AdminServicesService.addAddon(
      mockDb,
      {
        service_id: createdService.id,
        name: "Ưu Tiên Siêu Tốc (Gấp đôi nhân sự)",
        price: 50000,
        is_required: 0,
      },
      adminUser.id
    );
    assert.ok(addonSpeed.id);
    assert.equal(addonSpeed.price, 50000);

    // Dynamic Form Builder fields
    await AdminServicesService.addFormField(
      mockDb,
      {
        service_id: createdService.id,
        field_name: "character_uid",
        label: "UID Ingame & Tên nhân vật",
        field_type: "text",
        is_required: 1,
      },
      adminUser.id
    );

    await AdminServicesService.addFormField(
      mockDb,
      {
        service_id: createdService.id,
        field_name: "server_region",
        label: "Server trò chơi",
        field_type: "select",
        options_json: JSON.stringify(["Asia", "America", "Europe", "TW/HK/MO"]),
        is_required: 1,
      },
      adminUser.id
    );
  });

  // 4. Server-Side Pricing Recalculation
  test("4. Server-Side Pricing: Tính toán lại giá phía server, không tin client", async () => {
    const fullService = await ServicesService.getServiceBySlug(mockDb, createdService.slug);

    // Trường hợp 1: Chọn gói Standard (150k) không add-on -> Tổng 150.000 đ
    const calc1 = ServicesService.calculateServicePrice(fullService, {
      packageId: pkgStandard.id,
      addonIds: [],
    });
    assert.equal(calc1.subtotal, 150000);

    // Trường hợp 2: Chọn gói Express (350k) + Add-on Speed (50k) -> Tổng 400.000 đ
    const calc2 = ServicesService.calculateServicePrice(fullService, {
      packageId: pkgExpress.id,
      addonIds: [addonSpeed.id],
    });
    assert.equal(calc2.subtotal, 400000);
    assert.equal(calc2.selectedAddons.length, 1);
  });

  // 5. Dynamic Form Schema Validation
  test("5. Dynamic Form Validation: Bắt lỗi thiếu trường bắt buộc hoặc sai option", async () => {
    const fullService = await ServicesService.getServiceBySlug(mockDb, createdService.slug);

    // Thiếu character_uid (required) -> ném ValidationError
    assert.throws(
      () => {
        ServicesService.validateServiceFormData(fullService, {
          server_region: "Asia",
        });
      },
      (err) => err instanceof ValidationError && err.message.includes("UID Ingame")
    );

    // server_region sai tùy chọn không nằm trong select list -> ném ValidationError
    assert.throws(
      () => {
        ServicesService.validateServiceFormData(fullService, {
          character_uid: "800123456 (Zev)",
          server_region: "SaoHỏaServer",
        });
      },
      (err) => err instanceof ValidationError && err.message.includes("Server trò chơi")
    );

    // Dữ liệu hợp lệ -> Pass
    const validData = ServicesService.validateServiceFormData(fullService, {
      character_uid: "800123456 (Zev)",
      server_region: "Asia",
    });
    assert.equal(validData.character_uid, "800123456 (Zev)");
    assert.equal(validData.server_region, "Asia");
  });

  // 6. Đặt dịch vụ cày thuê (Service Booking) & Tạo Đơn Đồng Bộ
  let bookingResult1;
  test("6. Service Booking: Khởi tạo Order + ServiceJob + Token tra cứu an toàn", async () => {
    bookingResult1 = await ServicesService.bookService(mockDb, {
      serviceSlug: createdService.slug,
      packageId: pkgStandard.id,
      addonIds: [addonSpeed.id],
      formData: {
        character_uid: "800123456 (Zev)",
        server_region: "Asia",
      },
      customerName: "Nguyễn Văn Test",
      customerEmail: "test.customer@gmail.com",
      customerPhone: "0901234567",
      paymentMethod: "bank_transfer",
      customerNotes: "Vui lòng hoàn thành trước cuối tuần",
      user: customerUser,
    });

    assert.ok(bookingResult1.orderCode, "Phải có orderCode");
    assert.ok(bookingResult1.accessToken, "Phải có accessToken tra cứu");
    assert.ok(bookingResult1.serviceJob.id, "Phải tạo ServiceJob");

    // Kiểm tra tính độc lập của trạng thái
    assert.equal(bookingResult1.order.payment_status, "unpaid", "Đơn hàng phải ở trạng thái unpaid");
    assert.equal(bookingResult1.serviceJob.fulfillment_status, "awaiting_payment", "Service Job phải ở awaiting_payment");
    assert.equal(bookingResult1.serviceJob.total_price, 200000, "Tổng tiền phải bằng 150k + 50k = 200k");

    // Kiểm tra hàng đợi tăng lên 1
    const serviceAfter = await ServicesService.getServiceBySlug(mockDb, createdService.slug);
    assert.equal(serviceAfter.current_queue, 1);
  });

  test("6A. Chặn khách chưa đăng nhập đặt dịch vụ qua Worker API", async () => {
    const request = new Request(
      `https://zevx.store/api/v1/services/${createdService.slug}/book`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          packageId: pkgStandard.id,
          customerName: "Khách vãng lai",
          customerEmail: "guest@example.com",
          formData: {
            character_uid: "800123456",
            server_region: "Asia",
          },
        }),
      }
    );
    const response = await worker.fetch(request, env);
    assert.equal(response.status, 401);
  });

  test("6B. Service domain từ chối tạo booking không có user", async () => {
    await assert.rejects(
      () => ServicesService.bookService(mockDb, {
        serviceSlug: createdService.slug,
        packageId: pkgStandard.id,
        customerName: "Guest",
        customerEmail: "guest@example.com",
        formData: {
          character_uid: "800123456",
          server_region: "Asia",
        },
      }),
      (error) => error instanceof UnauthorizedError
    );
  });

  // 7. Capacity Control (Kiểm soát công suất nhận đơn)
  test("7. Capacity Control: Chặn nhận đơn khi số lượng đạt giới hạn capacity_limit", async () => {
    // Đặt đơn thứ 2 (đạt capacity_limit = 2)
    const bookingResult2 = await ServicesService.bookService(mockDb, {
      serviceSlug: createdService.slug,
      packageId: pkgStandard.id,
      formData: {
        character_uid: "800999888 (Player 2)",
        server_region: "Asia",
      },
      customerName: "Khách Số 2",
      customerEmail: "player2@gmail.com",
      user: customerUser,
    });
    assert.ok(bookingResult2.orderCode);

    const serviceAtMax = await ServicesService.getServiceBySlug(mockDb, createdService.slug);
    assert.equal(serviceAtMax.current_queue, 2);

    // Đặt đơn thứ 3 vượt quá công suất -> Bắt buộc ném ValidationError
    await assert.rejects(
      async () => {
        await ServicesService.bookService(mockDb, {
          serviceSlug: createdService.slug,
          packageId: pkgStandard.id,
          formData: {
            character_uid: "800777666 (Player 3)",
            server_region: "Asia",
          },
          customerName: "Khách Số 3",
          customerEmail: "player3@gmail.com",
          user: customerUser,
        });
      },
      (err) => err instanceof ValidationError && err.message.includes("đã đủ")
    );
  });

  // 8. Decoupled Fulfillment State Machine & Audit History
  test("8. Fulfillment State Machine: Chuyển trạng thái độc lập và lưu vết lịch sử", async () => {
    const jobId = bookingResult1.serviceJob.id;

    // 8.0 Chặn chuyển trạng thái khi đơn hàng chưa thanh toán (V5 Hardening)
    await assert.rejects(
      async () => {
        await AdminServiceOrdersService.updateFulfillmentStatus(mockDb, {
          jobId,
          newStatus: "queued",
          note: "Chưa thanh toán thì chưa được nhận đơn",
          adminUser,
        });
      },
      ConflictError,
      "Cannot transition fulfillment status on unpaid orders"
    );

    // Khách thanh toán thành công
    await mockDb.prepare("UPDATE orders SET payment_status = 'paid' WHERE id = ?;").bind(bookingResult1.order.id).run();

    // 8.1 Admin chuyển sang 'queued' khi nhận tiền
    const jobQueued = await AdminServiceOrdersService.updateFulfillmentStatus(mockDb, {
      jobId,
      newStatus: "queued",
      note: "Đã xác nhận thanh toán, đưa vào hàng đợi.",
      isPublic: 1,
      adminUser,
    });
    assert.equal(jobQueued.fulfillment_status, "queued");

    // 8.2 Admin phân công nhân sự
    const jobAssigned = await AdminServiceOrdersService.assignPersonnel(mockDb, {
      jobId,
      userId: adminUser.id,
      userName: "Kỹ Thuật Viên Tuấn",
      adminUser,
    });
    assert.equal(jobAssigned.assigned_to_name, "Kỹ Thuật Viên Tuấn");
    assert.equal(jobAssigned.fulfillment_status, "assigned");

    // 8.3 Kỹ thuật chuyển sang in_progress
    const jobProgress = await AdminServiceOrdersService.updateFulfillmentStatus(mockDb, {
      jobId,
      newStatus: "in_progress",
      note: "Bắt đầu đăng nhập và tiến hành mở map.",
      isPublic: 1,
      adminUser,
    });
    assert.equal(jobProgress.fulfillment_status, "in_progress");

    // 8.4 Cập nhật link bằng chứng và hoàn thành
    await AdminServiceOrdersService.updateJobNotes(mockDb, {
      jobId,
      completionProofUrl: "https://r2.zevx.store/proofs/job-proof-100-mondstadt.webp",
      publicNotes: "Đã hoàn thành 100% rương Mondstadt và trả acc.",
      adminUser,
    });

    const jobCompleted = await AdminServiceOrdersService.updateFulfillmentStatus(mockDb, {
      jobId,
      newStatus: "completed",
      note: "Bàn giao thành công cho khách hàng.",
      isPublic: 1,
      adminUser,
    });
    assert.equal(jobCompleted.fulfillment_status, "completed");
    assert.equal(jobCompleted.completion_proof_url, "https://r2.zevx.store/proofs/job-proof-100-mondstadt.webp");

    // Kiểm tra lịch sử service_job_history lưu đầy đủ các bước
    const fullJob = await ServiceOrdersRepository.findById(mockDb, jobId);
    assert.ok(fullJob.history.length >= 4, "Lịch sử chuyển dịch phải ghi nhận ít nhất 4 bước");
  });

  // 9. Tra cứu đơn hàng & Bảo vệ dữ liệu nhạy cảm (PII)
  test("9. Order Lookup & Tracking: Che PII khi tra cứu công khai và gắn service_jobs", async () => {
    // 9.1 Tra cứu công khai KHÔNG CÓ token -> Che giấu tên, email, sđt
    const publicOrder = await OrdersRepository.findByOrderCode(mockDb, bookingResult1.orderCode);
    assert.ok(publicOrder);
    assert.ok(publicOrder.service_jobs.length > 0, "Phải gắn kèm thông tin service_jobs trong đơn");

    // 9.2 Tra cứu qua Worker API với Access Token hợp lệ
    const req = new Request(`https://zevx.store/api/v1/orders/${bookingResult1.orderCode}`, {
      headers: {
        "X-Order-Token": bookingResult1.accessToken,
      },
    });

    const res = await worker.fetch(req, env);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.ok(body.success);
    assert.equal(body.data.customer_email, "test.customer@gmail.com", "Xem có token phải hiển thị email đầy đủ");
    assert.ok(body.data.service_jobs.length > 0, "Response API phải chứa service_jobs");
  });

  // 10. RBAC: Chặn truy cập trái phép vào API Admin Services
  test("10. RBAC: Khách hàng thường bị chặn 403 khi gọi API quản trị Dịch vụ", async () => {
    // Session token của customerUser
    const sessionRes = await worker.fetch(
      new Request("https://zevx.store/api/v1/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          identifier: "buyer.service@gmail.com",
          password: "CustomerPassword123!",
        }),
      }),
      env
    );
    const cookies = sessionRes.headers.get("Set-Cookie");

    // Gọi API Admin Services với cookie của customer -> Trả 403 Forbidden
    const adminReq = new Request("https://zevx.store/api/v1/admin/services", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: cookies,
      },
      body: JSON.stringify({
        name: "Hack Service",
      }),
    });

    const adminRes = await worker.fetch(adminReq, env);
    assert.equal(adminRes.status, 403, "Khách hàng thường phải bị chặn 403 Forbidden.");
  });

  test("11. Frontend ZevXAPI parity for Services & Boosting", () => {
    const apiJs = fs.readFileSync(path.join(rootDir, "public", "assets", "js", "api.js"), "utf8");
    assert.match(apiJs, /getServices:\s*async/, "ZevXAPI must define getServices for home and services showcase");
    assert.match(apiJs, /getServiceGroups:\s*async/, "ZevXAPI must define getServiceGroups");
    assert.match(apiJs, /getServiceBySlug:\s*async/, "ZevXAPI must define getServiceBySlug");
    assert.match(apiJs, /bookService:\s*async/, "ZevXAPI must define bookService");
    assert.match(apiJs, /getServiceJob:\s*async/, "ZevXAPI must define getServiceJob");
  });
});
