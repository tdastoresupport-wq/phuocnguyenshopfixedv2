# Phước Nguyễn Store — Digital Store Platform

Cửa hàng file kỹ thuật số chạy trên Cloudflare Pages Advanced Mode, Workers, D1 và Static Assets. Source hiện được chuẩn hóa thành bản white-label với nhận diện mặc định Phước Nguyễn Store.

## Nhận diện mặc định

| Thuộc tính | Giá trị |
|---|---|
| Tên cửa hàng | Phước Nguyễn Store |
| Primary | #1268b2 |
| Primary hover | #0f65b1 |
| Accent | #58c9ff |
| Logo | /assets/images/brand/phuoc-nguyen-store-logo.svg |
| Favicon | /assets/images/brand/favicon.svg |
| Companion | /assets/images/mascot/phuoc-nguyen-companion.svg |

UI theo hướng premium digital-file commerce: nền sáng, xanh biển làm màu chính, tím làm điểm nhấn, nội dung sản phẩm ưu tiên và animation có chủ đích. Xem docs/BRAND_GUIDELINES.md.

## Công nghệ và kiến trúc

- **Frontend:** HTML5, CSS3 modules và Vanilla JavaScript.
- **Edge runtime:** Cloudflare Workers module syntax tại src/worker.js.
- **Database:** Cloudflare D1 (SQLite) qua binding DB.
- **Static files:** public/ được build sang dist/ và phục vụ qua Cloudflare Static Assets.
- **Admin media:** các tính năng lưu media động có thể dùng R2 theo cấu hình riêng; logo, favicon, loader và artwork đóng gói trong source không cần R2.
- **Security:** Web Crypto API, password hashing, session token hashing, CSRF/RBAC, rate limiting, prepared statements và webhook verification.
- **Tests:** Node.js native test runner (node:test).

Brand runtime lấy dữ liệu public từ GET /api/v1/storefront/config. Chỉ các trường thương hiệu được allowlist mới được trả cho trình duyệt; credentials và secrets luôn ở server-side.

## Cấu trúc chính

~~~text
public/                  HTML, CSS, JS và assets storefront/Admin
  assets/css/            main, design-system, storefront, responsive, brand refinement, storefront v2
  assets/js/             API client, auth, page controllers, shared components
  assets/images/         logo, favicon, companion, category/media artwork
src/                     Cloudflare Worker, API, repositories và services
migrations/               các SQL migrations D1 theo thứ tự
scripts/                  build, kiểm tra assets, provision Admin và deploy guard
tests/                    regression, commerce, security, UI và white-label suites
docs/                     kiến trúc, bảo mật, thanh toán, deployment và brand guideline
wrangler.toml             Pages, D1 bindings và environment configuration
~~~

## Thiết lập local

Yêu cầu Node.js LTS và npm tương thích với lockfile.

~~~bash
npm ci
npm run check
npm run test:branding
npm run test:pages
npm test
npm run build
npm run dev
~~~

Chạy npm run build trước npm run dev; Wrangler phục vụ thư mục dist/ tại local. Không cần đăng nhập Cloudflare để chạy test/build thuần, nhưng cần Wrangler login khi thao tác tài nguyên remote.

## Lệnh thường dùng

| Lệnh | Mục đích |
|---|---|
| npm run check | Kiểm tra cú pháp JavaScript |
| npm test | Chạy regression và security suites theo package script |
| npm run test:branding | Test brand config, CSS endpoint, deploy guard và homepage white-label |
| npm run test:pages | Kiểm tra Pages Advanced Mode và deployment contract |
| npm run build | Tạo dist/, minify và kiểm tra artifact |
| npm run dev | Chạy Pages local từ dist/ |
| npm run d1:migrations:list | Liệt kê migrations local |
| npm run d1:migrations:list:remote | Liệt kê migrations trên D1 remote |
| npm run deploy:verify | Chạy production deploy preflight ở chế độ dry-run |
| npm run deploy:preview | Build và deploy preview sau khi cấu hình đúng D1 |

## White-label: mỗi shop là một deployment riêng

Mỗi cửa hàng phải sở hữu Pages project, Production D1, Preview D1, domain và payment credentials riêng. Không tái sử dụng database, session, cookie secret, encryption key hoặc merchant account của cửa hàng khác.

Pages project mặc định trong wrangler.toml là phuoc-nguyen-store. D1 IDs hiện tại là placeholder có chủ đích, không phải database thật. Thay chúng bằng ID từ tài khoản Cloudflare đích trước khi chạy migration remote hoặc deploy. Deploy guard sẽ chặn placeholder và cấu hình Preview/Production dùng chung D1.

Các bước chi tiết:
- docs/WHITE_LABEL_BRANDING_AND_DEPLOYMENT.md
- docs/CLOUDFLARE_SETUP.md
- docs/PRODUCTION_DEPLOYMENT.md
- docs/PHUOC_NGUYEN_PAGES_REDESIGN_SETUP.md
- docs/PRODUCTION_CHECKLIST.md
- docs/PHASE_STATUS.md

## Trạng thái bàn giao hiện tại

Source white-label chưa đồng nghĩa website đã triển khai. Cloudflare project/D1 thật, migrations remote, Super Admin, Secrets, domain, Search Console và payment end-to-end vẫn cần được cấu hình trong tài khoản chủ cửa hàng. Không chạy Production deploy khi Wrangler còn placeholder IDs.

## Trước khi phân phối thương mại

Kiểm tra quyền sử dụng của mọi dependency, font, video, hình ảnh và artwork; loại secret/test data; bổ sung license source thương mại, chính sách hỗ trợ và quy trình cập nhật bảo mật. Bản white-label không tự động chuyển nhượng quyền của nội dung bên thứ ba.
