# AGENTS.md — Luật làm việc bắt buộc của Phước Nguyễn Store

Bạn đang làm việc trên **Phước Nguyễn Store**, một cửa hàng sản phẩm số và dịch vụ trực tuyến với frontend tĩnh và backend serverless của Cloudflare.

## 1. Kiến trúc đã chọn

- Frontend: HTML5, CSS3, JavaScript thuần; không tự ý chuyển sang React, Vue, Next.js, Laravel hoặc PHP.
- Static files: thư mục `public/`.
- Backend/API: Cloudflare Workers, entry hiện tại `src/worker.js`.
- Database: Cloudflare D1, binding hiện tại `DB`.
- Media storage: Cloudflare Workers Static Assets (`public/assets/images/`), không phụ thuộc R2.
- Static asset binding hiện tại: `ASSETS`.
- Wrangler config hiện tại: `wrangler.toml`. TOML vẫn được hỗ trợ; không tự ý đổi sang `wrangler.jsonc` khi chưa cần hoặc chưa được yêu cầu.
- Cùng origin: frontend gọi API dạng `/api/...`; không mở CORS `*` nếu chưa có yêu cầu kiến trúc rõ ràng.

## 2. Luật bất di bất dịch

1. **Đọc trước khi sửa:** đọc file, cấu trúc, cấu hình, migration, và các caller liên quan trước khi thay đổi.
2. **Không phá Phase cũ:** thay đổi phải tương thích với code hiện có; không xóa/chuyển tên file, binding, route hoặc schema tùy tiện.
3. **Không bịa tính năng đã hoàn tất:** phân biệt rõ đã viết, đã kiểm tra local, đã deploy và đã kiểm thử production.
4. **Không fake backend:** dữ liệu thương mại thật phải đi qua Worker và D1; không dùng mảng JavaScript/localStorage để giả lập đơn hàng hoặc tồn kho production.
5. **Frontend không truy cập D1 trực tiếp:** mọi thao tác database phải qua API Worker. Không để database ID, token, secret hoặc logic quyền hạn trong client.
6. **D1 là điều kiện hiển thị store:** request trang HTML phải kiểm tra DB theo thiết kế hiện tại. Khi DB không sẵn sàng, hiển thị trang bảo trì 503 an toàn, không đưa nội dung cửa hàng ra. Không chạy truy vấn health-check riêng cho mỗi CSS/JS/image.
7. **Security first:** mọi input đều không đáng tin cậy; authorize ở server; validate ở server; dùng prepared statements; không trả stack trace/SQL lỗi cho client.
8. **Không tự chọn cổng thanh toán:** chỉ tích hợp cổng được chủ dự án chỉ định; tuyệt đối không giả lập “đã thanh toán”.
9. **Không dùng icon đại trà làm giao diện:** ưu tiên ảnh minh họa/mascot/sticker/GIF/Animated WebP hoặc SVG/PNG artwork riêng. Không dùng Font Awesome, Lucide, emoji Unicode hay icon CSS làm ngôn ngữ hình ảnh chủ đạo. Icon hệ thống tối thiểu chỉ được dùng khi thật sự cần và phải thống nhất.
10. **Animation có kiểm soát:** chuyển động tinh tế, không cản thao tác; tôn trọng `prefers-reduced-motion`; không tải GIF khổng lồ ở mọi card.
11. **Responsive là tiêu chuẩn mặc định:** không có overflow ngang, modal không tràn, form checkout dùng được trên mobile, bảng admin có cách hiển thị phù hợp.
12. **Không đưa secret vào Git:** dùng Worker secrets/secret store; không commit `.dev.vars`, token, credentials hoặc dữ liệu khách hàng.
13. **Không phá dữ liệu:** schema change phải qua migration có version; không xóa bảng/cột, reset DB hay chạy migration production khi chưa có phê duyệt/backup.
14. **Output rõ ràng:** báo file đã tạo/sửa, lý do, lệnh kiểm tra đã chạy, kết quả thật và việc còn thiếu.

## 3. Quy tắc nhận diện Phước Nguyễn Store

- Thương hiệu hiển thị cho khách: Phước Nguyễn Store.
- Bảng màu mặc định: ocean blue (#1268b2), hover (#0f65b1), accent (#58c9ff), deep navy surfaces.
- Uiverse chỉ là nguồn tham khảo pattern tương tác. Không bê nguyên demo không phù hợp, không thêm React/Tailwind chỉ để dùng mẫu; chuyển pattern cần thiết sang HTML/CSS/Vanilla JS hiện có.
- Nếu sao chép trực tiếp mã nguồn component từ Uiverse, tuân thủ MIT License và giữ copyright / license notice theo mẫu gốc.
- Các global JS, DOM id và CSS class mang tiền tố ZevX / zevx- hiện là namespace nội bộ tương thích ngược. Không đổi hàng loạt khi chưa dò tất cả caller và test. Tuyệt đối không hiển thị tên thương hiệu cũ, mascot cũ, hoặc thông báo ZevX cho khách hàng hay trong Console.

- Hướng thẩm mỹ: digital commerce hiện đại, rõ ràng, đáng tin cậy, gần gũi, product-first và có chiều sâu.
- Không sao chép nguyên văn logo, asset, code hoặc nhận diện của website tham khảo. Chỉ học pattern UX tổng quát.
- Màu, font, radius, spacing, shadow, motion phải nằm trong design tokens dùng chung; tránh mỗi trang một kiểu.
- Asset animation lấy từ nguồn có quyền sử dụng hoặc được tạo riêng; lưu local/R2, không hotlink CDN ngẫu nhiên trong production.
- Không ép animation chạy liên tục nếu người dùng đang đọc/nhập liệu hoặc đã bật giảm chuyển động.

## 4. Workflow trước khi bắt tay vào task

1. Xác định phase và mục tiêu người dùng.
2. Đọc `README.md`, cấu trúc hiện tại, `wrangler.toml`, `package.json`, route và schema đang tồn tại.
3. Mở skill tương ứng trong `.agents/skills/` theo `SKILL_INDEX.md`.
4. Liệt kê file sẽ tạo/sửa và các phụ thuộc.
5. Triển khai thay đổi nhỏ, theo từng lớp; không trộn UI, API, migration và auth vào một file khổng lồ.
6. Chạy kiểm tra có thể chạy: syntax, lint nếu có, unit/integration tests, migration local, responsive manual checks.
7. Rà lại lỗi bảo mật, dữ liệu, mobile, accessibility, performance.
8. Tóm tắt kết quả và ghi rõ bước cần thao tác ở Cloudflare Dashboard nếu có.

## 5. Quy tắc code

- JavaScript hiện đại tương thích Workers runtime; dùng module ES.
- Hàm ngắn, một nhiệm vụ; đặt tên có nghĩa; tránh global mutable state.
- Tách route/controller/service/repository hoặc module tương đương; không đặt toàn bộ nghiệp vụ trong `worker.js`.
- HTML semantic, CSS theo component và token, JS tách theo feature.
- Không thêm dependency nếu Web Platform API đủ dùng. Nếu cần dependency, giải thích lợi ích, kích thước, bảo trì và rủi ro.
- Mọi endpoint ghi dữ liệu phải có validation, authentication/authorization phù hợp, chống CSRF nếu dùng cookie session, và rate limiting/abuse controls cho tác vụ nhạy cảm.
- Mọi giá tiền lưu số nguyên theo đơn vị nhỏ nhất (ví dụ VND lưu đồng nguyên nếu không có phần thập phân), không dùng float; lưu currency rõ ràng.
- Lưu thời gian UTC ISO/epoch ở backend; định dạng theo locale tại frontend.
- Không xóa log lỗi quan trọng; không log mật khẩu, token, cookie, thông tin thanh toán nhạy cảm hoặc dữ liệu cá nhân không cần thiết.

## 6. Cấu trúc skill

Xem `SKILL_INDEX.md` để chọn chuyên môn. Không cần đọc tất cả skill cho task nhỏ, nhưng mọi task có ảnh hưởng nhiều lớp phải phối hợp các skill tương ứng.

## 7. Definition of Done

Một task chỉ được gọi là hoàn thành khi:

- Đúng yêu cầu và đúng kiến trúc.
- Không có placeholder/`TODO` ở đường đi chức năng được yêu cầu, trừ khi ghi rõ giới hạn.
- Không có secret hoặc quyền hạn dựa vào client.
- Có xử lý loading, empty, success, error cho UI liên quan.
- Responsive/accessibility/performance được kiểm tra phù hợp.
- Migration có đường chạy và rollback/forward-fix được cân nhắc.
- Test có kết quả thực tế; không nói “đã test” nếu chưa chạy.
- Tóm tắt chính xác file, lệnh, kết quả, giới hạn.
