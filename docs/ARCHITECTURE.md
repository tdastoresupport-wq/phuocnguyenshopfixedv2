# ZevX Store — Kiến Trúc Hệ Thống (Architecture Overview)

Tài liệu chi tiết về kiến trúc kỹ thuật của dự án **ZevX Store** — nền tảng thương mại điện tử / digital store hiệu năng cao vận hành trên hệ sinh thái Cloudflare Serverless.

---

## 1. Tổng Quan Kiến Trúc (Architecture Paradigm)

ZevX Store tuân thủ triệt để mô hình **Full-Stack Edge Architecture**:
- **Frontend:** HTML5 ngữ nghĩa, CSS3 hiện đại (Design Tokens) và JavaScript thuần (Vanilla JS ES Modules). Tuyệt đối không sử dụng framework nặng (React/Vue/Angular), thư viện CSS đóng gói (Bootstrap/Tailwind) hay bộ icon đại trà.
- **Backend Edge Routing:** Cloudflare Workers module syntax làm cổng điều phối trung tâm duy nhất (Worker-first Gateway).
- **Static Assets Delivery:** Cloudflare Workers Static Assets (`[assets]` binding `ASSETS`) kết nối trực tiếp với thư mục `./public`.
- **Database Layer:** Cloudflare D1 (SQLite phân tán tại Edge), truy cập qua binding `DB`.
- **Media & Asset Storage:** Cloudflare R2 Object Storage, truy cập qua binding `MEDIA_BUCKET`.

```
                    ┌───────────────────────────────┐
                    │      Client / Web Browser     │
                    └───────────────┬───────────────┘
                                    │ HTTPS Request
                                    ▼
                    ┌───────────────────────────────┐
                    │   Cloudflare Edge Network     │
                    └───────────────┬───────────────┘
                                    │
                                    ▼
       ┌────────────────────────────────────────────────────────┐
       │   Cloudflare Worker Gateway (run_worker_first = true)  │
       │                   src/worker.js                        │
       └───────┬───────────────────┬────────────────────┬───────┘
               │                   │                    │
     [API Request]       [HTML Document]      [Static Assets]
    (/api/v1/*, health)   (/, *.html, ...)     (CSS, JS, WebP...)
               │                   │                    │
               ▼                   ▼                    │
      ┌─────────────────┐ ┌──────────────────┐          │
      │ API Routing     │ │ D1 Health Gate   │          │
      │ Middleware/RBAC │ │ SELECT 1 AS ok;  │          │
      │ Services & Repos│ └────────┬─────────┘          │
      └─────────────────┘          │                    │
                          ┌────────┴────────┐           │
                     [DB OK]            [DB FAIL]       │
                          │                 │           │
                          ▼                 ▼           │
                  ┌──────────────┐   ┌──────────────┐   │
                  │ Fetch ASSETS │   │ HTTP 503     │   │
                  │ (index.html) │   │ Maintenance  │   │
                  └───────┬──────┘   └──────┬───────┘   │
                          │                 │           │
                          │                 │           │
                          ▼                 ▼           ▼
       ┌────────────────────────────────────────────────────────┐
       │ Apply Security Headers (CSP, HSTS, X-Content-Type,...) │
       └───────────────────────────┬────────────────────────────┘
                                   │
                                   ▼
                            Response to Client
```

---

## 2. Phân Tầng Kiến Trúc Backend (Layered Backend Architecture)

Hệ thống backend trong `src/` được chia thành các lớp với trách nhiệm riêng biệt:

```
src/
├── worker.js              # Entry Point: Routing trung tâm và xử lý lỗi toàn cục
├── api/                   # API Routers: Tiếp nhận request, HTTP status, trả JSON
│   ├── auth.js            # Router xác thực (/api/v1/auth)
│   ├── products.js        # Router sản phẩm (/api/v1/products)
│   ├── categories.js      # Router danh mục (/api/v1/categories)
│   └── orders.js          # Router đơn hàng (/api/v1/orders)
├── middleware/            # Interceptors: Kiểm tra trước khi vào nghiệp vụ
│   ├── auth.js            # authenticate, requireAuth, requireAdmin, requireRole
│   └── csrf.js            # Bảo vệ CSRF cho các thao tác thay đổi dữ liệu
├── services/              # Business Logic: Nghiệp vụ cốt lõi, độc lập với HTTP
│   ├── user.service.js    # Đăng ký, đăng nhập, PBKDF2 hash, quản lý session
│   ├── product.service.js # Lọc, tìm kiếm, phân trang sản phẩm
│   ├── category.service.js# Quản lý danh mục
│   └── order.service.js   # Snapshot sản phẩm, tính toán giá server-side
├── db/                    # Data Access Layer (Repositories): Chứa toàn bộ SQL D1
│   ├── users.repository.js
│   ├── categories.repository.js
│   ├── products.repository.js
│   ├── carts.repository.js
│   ├── orders.repository.js
│   ├── reviews.repository.js
│   └── settings.repository.js
└── lib/                   # Hạ tầng dùng chung
    ├── crypto.js          # Web Crypto: PBKDF2, SHA-256, timingSafeEqual
    ├── database.js        # D1 binding helpers & batch
    ├── database-health.js # Health check SELECT 1 AS ok; & HTML 503
    ├── errors.js          # Custom AppError classes
    ├── http.js            # Phân loại request & HTTP helpers
    ├── response.js        # JSON response formatters
    ├── security-headers.js# CSP, HSTS, HTTP security headers
    └── validation.js      # Input validators & sanitization
```

---

## 3. Worker-First Routing & Database Health Gate

- Cấu hình `[assets]` với `run_worker_first = true` buộc toàn bộ traffic phải qua Worker kiểm duyệt.
- Với request tài liệu HTML (`/`, `*.html`), Worker chạy truy vấn nhẹ:
  ```sql
  SELECT 1 AS ok;
  ```
- **Khi D1 hoạt động:** Cho phép hiển thị nội dung website bán hàng qua `ASSETS.fetch()`.
- **Khi D1 chưa cấu hình hoặc mất kết nối:** Lập tức chặn nội dung, trả về mã HTTP `503 Service Unavailable` và giao diện bảo trì an toàn.
- **Tài nguyên tĩnh (CSS, JS, ảnh, font):** Được nhận diện qua `isStaticAssetRequest()` và phục vụ trực tiếp qua `ASSETS.fetch()` mà **không kích hoạt truy vấn D1 riêng**.

---

## 4. Xác Thực & Phân Quyền (Authentication & RBAC)

- **Mật khẩu an toàn:** Sử dụng thuật toán PBKDF2 với HMAC-SHA256, 100,000 vòng lặp và Salt 16-byte ngẫu nhiên.
- **Session an toàn:** Token ngẫu nhiên 32 bytes (64 hex characters) với entropy cao. Database D1 chỉ lưu `token_hash` (SHA-256), tuyệt đối không lưu raw token.
- **Cookie bảo mật:** Gắn cờ `HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=604800`.
- **Session Rotation:** Tự động tạo token mới sau khi đăng nhập thành công.
- **Chống User Enumeration:** Thông báo lỗi đăng nhập đồng nhất cho cả trường hợp sai mật khẩu hoặc tài khoản không tồn tại, kèm biện pháp phòng chống timing attack.
- **Phân quyền đa tầng (RBAC):** Quyền hạn (`customer`, `admin`, `super_admin`) được kiểm tra nghiêm ngặt tại server thông qua `requireAuth` và `requireAdmin`. Tuyệt đối không tin tưởng role gửi từ client.
- **Bảo vệ CSRF:** Middleware `verifyCsrf` kiểm tra `Origin` và `Referer` cho mọi request thay đổi trạng thái (POST, PUT, DELETE) có mang cookie session.

---

## 5. Cơ Sở Dữ Liệu Cloudflare D1 & Schema

- Toàn bộ truy vấn sử dụng **Prepared Statements** với `.bind(...)`. Tuyệt đối không nối chuỗi SQL.
- Tiền tệ lưu số nguyên VND (`INTEGER CHECK(price >= 0)`), không dùng số thực floating-point.
- Đơn hàng áp dụng cơ chế **Historical Snapshot**: lưu bản sao snapshot tên và giá sản phẩm tại thời điểm mua hàng, bảo vệ tính toàn vẹn của lịch sử giao dịch.
- 8 tệp migrations tuần tự quản lý 15 bảng và hệ thống index tăng tốc truy vấn.
