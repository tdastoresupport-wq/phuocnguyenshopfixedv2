# Báo cáo trạng thái — Phước Nguyễn Store White-label

**Nhánh triển khai:** feat/white-label-phuoc-nguyen-store  
**Mục tiêu:** chuẩn hóa source store để bàn giao/deploy độc lập với nhận diện Phước Nguyễn Store.  
**Màu chủ đạo:** ocean blue — Primary #1268b2, Hover #0f65b1, Accent #58c9ff.

## 1. Phạm vi đã được chuẩn bị

- Nhận diện Phước Nguyễn Store cho storefront, Admin settings, logo, favicon, loader và companion artwork.
- Public brand config allowlist, CSS màu động cùng origin và canonical origin theo domain cấu hình.
- Tách Pages project và D1 Production/Preview theo từng khách hàng.
- Deploy guard từ chối D1 ID mẫu, cấu hình D1 dùng chung và Production deploy từ sai branch.
- Tài liệu Cloudflare, Production deployment, go-live checklist và white-label đã được cập nhật.
- Không dùng lại Search Console verification token hoặc canonical domain của ZevX.

## 2. Trạng thái UI/UX

- Trang chủ dùng hero Phước Nguyễn Store và mascot PN Companion.
- Banner sale cũ của ZevX đã được loại khỏi trang chủ; preload poster cũ cũng được gỡ.
- Bỏ các panel mở đầu/trust bị lặp, thay phần quảng bá cũ bằng quy trình mua hàng ba bước.
- Lớp brand-refinement.css giảm glow, gradient và chuyển động thừa; làm rõ hierarchy, spacing, product cards và mobile layout.
- Các khối sản phẩm, danh mục và dịch vụ tiếp tục lấy dữ liệu từ API; không tạo số liệu demo.

## 3. Giới hạn bàn giao

Các mục dưới đây không được coi là hoàn tất chỉ vì source code có cấu hình:

- Cloudflare Pages project và D1 thật chưa được provision trong tài khoản chủ cửa hàng.
- D1 ID trong Wrangler hiện là placeholder cho tới khi thay bằng ID thật của tài khoản đích.
- Chưa áp dụng migration lên Production, chưa tạo tài khoản Super Admin trên database thật.
- Chưa có domain chính thức, DNS, Search Console token riêng hoặc payment merchant secrets của Phước Nguyễn Store.
- Chưa chạy kiểm thử giao dịch tiền thật hoặc triển khai website Production.

## 4. Kiểm thử và nguồn trạng thái

Không ghi số test cố định trong tài liệu vì test suites thay đổi theo commit. Dùng GitHub Actions trên đúng commit đang bàn giao làm nguồn trạng thái:
- Commit và workflow run phải khớp cùng SHA.
- Tất cả jobs bắt buộc phải completed/success.
- Sau mọi thay đổi code, phải chờ CI của commit mới nhất; kết quả CI cũ không nghiệm thu thay đổi mới.

## 5. Điều kiện trước Production

1. Review và merge PR white-label sau khi CI mới nhất pass.
2. Tạo Pages project và hai D1 riêng trong Cloudflare của chủ shop.
3. Thay mọi placeholder ID trong wrangler.toml; kiểm tra cả file backup Wrangler nếu dùng.
4. Áp dụng migrations đúng môi trường sau khi xác nhận ownership và backup.
5. Provision Super Admin và nhập Cloudflare Secrets của payment provider do chủ shop sở hữu.
6. Chạy test storefront/Admin, auth, checkout, webhook, đối soát, backup và rollback.
7. Gắn domain HTTPS, canonical và xác minh Search Console bằng token của domain mới.
8. Chỉ deploy Production từ main khi preflight và CI đều đạt.

## 6. Quyền sở hữu và phân phối source

White-label kỹ thuật không tự cấp quyền bán lại mọi dependency, font, video hoặc artwork. Trước khi bán source, cần kiểm tra license của từng thành phần, loại test data và bí mật ra khỏi gói bàn giao, đồng thời bổ sung license thương mại và điều khoản hỗ trợ/bảo trì.
