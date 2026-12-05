# Hướng Dẫn Quản Lý Database Migrations — Cloudflare D1

Thư mục lưu trữ các file SQL migrations tuần tự cho cơ sở dữ liệu Cloudflare D1 (`zevx-store-db`).

## 1. Danh Sách Migrations Hiện Tại (Phases 01 - 23)

| File | Mô tả nội dung |
|---|---|
| `0001_create_users.sql` | Bảng `users` và bảng `user_sessions` (RBAC, token hash). |
| `0002_create_categories_products.sql` | Bảng `categories`, `products` (giá VND số nguyên), `product_images`. |
| `0003_create_carts.sql` | Bảng `carts` và `cart_items` (hỗ trợ session guest & user). |
| `0004_create_orders.sql` | Bảng `orders`, `order_items` (snapshot sản phẩm) và `order_status_history`. |
| `0005_create_reviews.sql` | Bảng `reviews` (đánh giá 1-5 sao, kiểm tra đơn hàng). |
| `0006_create_store_settings.sql` | Bảng `banners` và `site_settings` (cấu hình website an toàn). |
| `0007_create_media_and_audit_logs.sql` | Bảng `media_assets` (metadata) và `admin_audit_logs`. |
| `0008_create_indexes.sql` | Tạo hệ thống index tăng tốc truy vấn cho toàn bộ 15 bảng. |
| `0009_order_idempotency_and_cart_enhancements.sql` | Chống đặt đơn trùng lặp qua `order_idempotency_records` và tối ưu giỏ hàng. |
| `0010_rate_limiting_and_account_security.sql` | Bảng giới hạn tần suất `rate_limit_buckets` và khóa tài khoản vi phạm. |
| `0011_admin_audit_and_media_indexes.sql` | Mở rộng trường audit chi tiết và chỉ mục tối ưu hóa tài nguyên media. |
| `0012_payment_automation_and_reconciliation.sql` | Cơ chế ghi nhận sự kiện giao dịch `payment_events` và tự động đối soát VietQR. |
| `0013_digital_store_and_services.sql` | Bảng `service_jobs` quản lý vòng đời cày thuê / dịch vụ kỹ thuật số. |
| `0014_create_wallet_tables.sql` | Hệ thống ví tiền ảo `wallet_accounts` và lịch sử biến động `wallet_transactions`. |
| `0015_payment_session_idempotency.sql` | Bảng phiên thanh toán `payment_sessions` đảm bảo an toàn giao dịch. |
| `0016_announcements.sql` | Bảng `system_announcements` phát thông báo khuyến mãi / bảo trì toàn sàn. |
| `0017_order_restorations_and_refunds.sql` | Bảng hoàn kho `inventory_restorations` và hồ sơ hoàn tiền `refund_requests`. |
| `0018_v5_financial_and_schema_hardening.sql` | Chuẩn hóa toàn bộ schema tài chính, trigger bất biến và RBAC đa cấp. |
| `0019_automatic_key_inventory_and_net_reset.sql` | Kho License Key tự động `key_pool_items` và đặt mốc doanh thu `dashboard_net_resets`. |
| `0020_blind_box_pools_unlimited_inventory_and_orders.sql` | Hệ thống Túi Mù ngẫu nhiên `product_blindbox_items` và kho vô hạn số. |
| `0021_seller_system_and_wholesale.sql` | Hệ thống phân phối và đại lý bán buôn. |
| `0022_ff_blindbox_account_inventory.sql` | **ZevX FF Mystery Vault**: Module Túi Mù Acc Free Fire tách biệt, kho tài khoản mã hóa AES-256-GCM, fingerprint HMAC-SHA256, cơ chế hold nguyên tử, sổ cái bàn giao bất biến `ff_blindbox_account_deliveries` và trigger SQLite chống xóa/sửa dữ liệu đã giao. |
| `0023_security_events.sql` | **Security Defense Kit**: Bảng `security_events` + index thời gian/severity để ghi log an toàn (đã redact secret) và tự dọn retention 7 ngày. |
| `0024_security_center.sql` – `0027_abuse_control_rate_limit_challenge.sql` | Trung tâm bảo mật, hàng đợi bàn giao, WAF và kiểm soát lạm dụng. |
| `0028_white_label_brand_identity.sql` | Cấu hình tên cửa hàng, màu thương hiệu, logo, favicon và mặc định SEO công khai. |

## 2. Quy Tắc Bất Biến Khi Làm Việc Với D1 Migrations

1. **Tuyệt đối không sửa file migration đã áp dụng:** Bất kỳ thay đổi cấu trúc bảng nào phải được tạo dưới dạng file migration mới tuần tự (ví dụ: `0024_new_migration.sql`).
2. **Prepared Statements:** Mọi thao tác truy vấn trong Repository/Service phải dùng `.prepare().bind()`, cấm nối chuỗi SQL.
3. **Foreign Keys:** D1 (SQLite) hỗ trợ Foreign Keys; luôn kích hoạt `PRAGMA foreign_keys = ON;` khi khởi tạo kết nối.
4. **Không lưu nhạy cảm:** Không đưa secret, API key hay raw token vào database migrations hoặc audit logs.
5. **Fail-Closed Triggers:** Các bảng lưu thông tin bàn giao số hoặc tài khoản (như `ff_blindbox_accounts`, `ff_blindbox_account_deliveries`) phải được bảo vệ bằng trigger SQLite chống DELETE hoặc sửa đổi trái phép sau khi đã bàn giao.

## 3. Các Lệnh Thực Thi Migration

### Môi trường Local (Giả lập D1):
```bash
# Xem danh sách migrations
npm run d1:migrations:list

# Áp dụng migrations local
npm run d1:migrations:apply:local
```

### Môi trường Remote (Cloudflare Production):
*Lưu ý: Chỉ thực hiện khi đã thay `database_id` thật trong `wrangler.toml`.*
```bash
# Áp dụng migrations remote
npm run d1:migrations:apply:remote
```
