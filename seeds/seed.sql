-- ==============================================================================
-- ZevX Store — Seed Data for Local Development & Preview Testing
-- Model: Multi-Platform Digital Commerce & Custom Service Center
-- ==============================================================================

-- 1. BỐN DANH MỤC SẢN PHẨM CHÍNH (Digital Categories) - Khởi đầu 0 sản phẩm
INSERT OR REPLACE INTO categories (id, name, slug, description, image_url, sort_order, status)
VALUES
  ('cat_accounts', 'Tài khoản & Acc', 'accounts', 'Tài khoản số, tài khoản dịch vụ và ứng dụng bản quyền đã xác minh.', '/assets/images/categories/cat-accounts.webp', 1, 'active'),
  ('cat_ios', 'iOS & iPadOS', 'ios-ipados', 'Ứng dụng, tiện ích, chứng chỉ và cấu hình chuyên biệt cho iOS và iPadOS.', '/assets/images/categories/cat-ios.webp', 2, 'active'),
  ('cat_android', 'Android APK', 'android-apk', 'Gói cài đặt ứng dụng APK, mod tools và giải pháp tối ưu cho hệ điều hành Android.', '/assets/images/categories/cat-android.webp', 3, 'active'),
  ('cat_pc', 'PC & Windows', 'pc-windows', 'Phần mềm, công cụ hỗ trợ, tài nguyên số và tiện ích tương thích máy tính Windows.', '/assets/images/categories/cat-pc.webp', 4, 'active');

-- 2. Bốn danh mục ban đầu có chính xác 0 sản phẩm mẫu
-- (Tuân thủ nghiêm ngặt Nguyên Tắc Tối Cao #1: Không tự tạo sản phẩm mẫu)

-- 3. Khu vực Dịch vụ cày thuê ban đầu có chính xác 0 dịch vụ mẫu
-- (Tuân thủ nghiêm ngặt Nguyên Tắc Tối Cao #2: Không tự tạo dịch vụ cày thuê mẫu)
