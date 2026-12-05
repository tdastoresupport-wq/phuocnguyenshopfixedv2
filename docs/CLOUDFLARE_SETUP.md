# Thiết lập Cloudflare — Phước Nguyễn Store

## 1. Yêu cầu

- Node.js LTS, npm và tài khoản Cloudflare của chủ cửa hàng.
- Wrangler đăng nhập bằng đúng tài khoản sở hữu Pages/D1.

```bash
npm ci
npx wrangler login
```

## 2. Pages và D1

Pages project mặc định trong `wrangler.toml` là `phuoc-nguyen-store`. Nếu project chưa có trong đúng tài khoản Cloudflare, tạo:

~~~bash
npx wrangler pages project create phuoc-nguyen-store --production-branch main
~~~

Nếu project đã tồn tại, không tạo trùng. Tạo D1 độc lập:

```bash
npx wrangler d1 create phuoc-nguyen-store-db
npx wrangler d1 create phuoc-nguyen-store-preview-db
```

Thay ID thật trong `wrangler.toml`:
- ID Production thay placeholder `00000000-0000-4000-8000-000000000101`.
- ID Preview thay placeholder `00000000-0000-4000-8000-000000000102`.

Các binding `DB` và `SECURITY_DB` của cùng một môi trường hiện dùng chung một D1. Nhưng ID Preview bắt buộc khác ID Production. Deploy guard sẽ chặn placeholder và chặn cấu hình Preview/Production trùng database.

## 3. Migrations

```bash
npm run d1:migrations:apply:local
npm run d1:migrations:list
```

Sau khi kiểm tra và backup:

```bash
npm run d1:migrations:apply:preview
npm run d1:migrations:list:preview
# Chỉ sau khi Preview đã kiểm thử ổn và Production D1 đã backup:
npm run d1:migrations:apply:remote
npm run d1:migrations:list:remote
```

Migration mới nhất của bản white-label là `0028_white_label_brand_identity.sql`. Không áp dụng migrations lên database ngoài quyền sở hữu của chủ shop.

## 4. Kiểm tra kết nối

```bash
npm run d1:check:local
npm run d1:check:remote
npm run d1:check:preview
```

## 5. Static Assets và Admin Media

Frontend/brand assets được phục vụ từ `public/assets/images/` qua Cloudflare Static Assets. Admin hỗ trợ chọn đường dẫn logo/favicon nội bộ; các URL bên ngoài, đường dẫn mã hóa hoặc traversal bị từ chối.

Không cần tạo R2 chỉ để phục vụ logo, favicon, loader hoặc mascot của giao diện. Nếu shop bật chức năng lưu media ở R2 riêng, cấu hình bucket/binding theo đúng môi trường và tài khoản của shop.

## 6. Secrets

Production deploy preflight kiểm tra các secret:

```bash
npx wrangler pages secret put KEY_ENCRYPTION_KEY --project-name phuoc-nguyen-store
npx wrangler pages secret put SEPAY_API_TOKEN --project-name phuoc-nguyen-store
npx wrangler pages secret put SEPAY_BANK_CODE --project-name phuoc-nguyen-store
npx wrangler pages secret put SEPAY_BANK_ACCOUNT --project-name phuoc-nguyen-store
npx wrangler pages secret put SEPAY_BANK_ACCOUNT_NAME --project-name phuoc-nguyen-store
```

Nhập secrets thật ở prompt Wrangler. Không commit giá trị secrets. Preview environment cần bộ sandbox credentials độc lập. Ví dụ:

~~~bash
npx wrangler pages secret put KEY_ENCRYPTION_KEY --project-name phuoc-nguyen-store --env preview
npx wrangler pages secret put SEPAY_API_TOKEN --project-name phuoc-nguyen-store --env preview
npx wrangler pages secret put SEPAY_BANK_CODE --project-name phuoc-nguyen-store --env preview
npx wrangler pages secret put SEPAY_BANK_ACCOUNT --project-name phuoc-nguyen-store --env preview
npx wrangler pages secret put SEPAY_BANK_ACCOUNT_NAME --project-name phuoc-nguyen-store --env preview
~~~

Không dùng thông tin nhận tiền thật của Production trong Preview. `PUBLIC_ORIGIN` là Pages Environment Variable, không phải secret; sau khi gắn domain HTTPS thật, cấu hình cho Production. Preview có thể để Worker dùng request origin HTTPS của preview.

## 6A. Kiểm tra Git integration trước khi merge

Nếu Cloudflare check đang báo project `zevxstorez`, đó là project ZevX cũ. Không merge trước khi xử lý:

1. Workers & Pages → `zevxstorez` → Build → Branch control → Edit: tắt automatic production deployments và đặt Preview branch thành None để ngừng build mới nhưng giữ website hiện tại
2. Workers & Pages → Create application → Pages → Connect to Git: tạo project `phuoc-nguyen-store`, chọn repository, Build command `npm run build`, output directory `dist`
3. Cấu hình D1/Secrets riêng; xác nhận check/preview mới hiển thị `phuoc-nguyen-store`

Không dùng việc đổi `wrangler.toml` project name làm bằng chứng Git integration đã được chuyển.

## 7. Build và deploy

```bash
npm run check
npm run test:branding
npm run test:pages
npm run build
npm run deploy:verify
```

Deploy Production chỉ từ `main` sau CI pass:

```bash
npm run deploy:production
```

Đọc thêm `docs/WHITE_LABEL_BRANDING_AND_DEPLOYMENT.md` và `docs/PRODUCTION_DEPLOYMENT.md` trước khi mở bán.
