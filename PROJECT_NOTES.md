# PROJECT_NOTES.md

## Mục đích
Ứng dụng nhắn tin ẩn danh công khai tức thời (ephemeral anonymous messaging board), toàn bộ tin nhắn tự hủy sau 30 phút.

## Công nghệ
- Frontend: React 19, Vite 6, TypeScript, Tailwind CSS v4, `vite-plugin-pwa`.
- Backend: Express + `ws` (WebSocket) chạy trên Node.js (`server.ts`), lưu trữ thuần RAM (tối đa 500 tin nhắn còn hạn 30 phút).

## Cấu trúc file chính & vai trò
- `index.html`: Shell HTML nền tối `#09090b`, tải font bất đồng bộ (không chặn First Paint), tiêu đề trống (`ㅤ`).
- `src/main.tsx`: Đăng ký Service Worker cho bản production, tự gỡ Service Worker cũ khi chạy dev để tránh kẹt bundle cũ, và mount `ErrorBoundary` + `App`.
- `src/ErrorBoundary.tsx`: Bắt lỗi runtime, hỗ trợ dọn Service Worker cũ và tải lại trang.
- `src/index.css`: Tailwind v4, cấu hình cuộn mượt cảm ứng, `content-visibility: auto`, hỗ trợ `select-text` trên iOS/Android, `touch-action: manipulation`, và `prefers-reduced-motion`.
- `src/messageStore.ts`: State machine thuần túy (`messageBoardReducer`) tách biệt hoàn toàn danh sách tin đã xác nhận từ server (`confirmed`, khóa theo server ID) và hàng chờ cục bộ (`pending`, khóa theo `clientNonce` + `localSentAt`), miễn nhiễm lệch đồng hồ và triệt tiêu trùng tin nhắn về mặt cấu trúc.
- `src/App.tsx`: Giao diện chính dùng `useReducer(messageBoardReducer)`, luồng tin nhắn công khai (progressive windowing 80 tin/lần), `MicroTicker` 1Hz tạm dừng khi ẩn tab, nhận diện link và modal cảnh báo chuyển hướng 100% tiếng Anh, nút trượt nhanh xuống mới nhất, hàng đợi gửi lại khi mất mạng, đồng bộ đa tab qua `BroadcastChannel` (chỉ bản đã xác nhận).
- `server.ts`: HTTP/WebSocket server (`TCP_NODELAY`, `perMessageDeflate: false`), tự dọn tin hết hạn đúng 30 phút mỗi 1s, heartbeat `ping/pong` dọn socket chết mỗi 30s, chống trùng theo `clientNonce` (60s) và theo từng socket (500ms, `WeakMap` không lưu IP), cache header cho static assets production.
- `cloudflare-worker.js`: Đồng bộ giao thức `clientNonce`, `serverTime`, ID hex 96-bit CSPRNG, và lọc trùng 500ms theo từng socket cho triển khai Cloudflare Workers.
- `README.md`: Tài liệu hướng dẫn open-source (tính năng, cài đặt, biến môi trường, API/WebSocket, cấu trúc).

## Quy ước & Ràng buộc
- Giữ giao diện tối giản cao cấp nền tối hiện tại, chỉ là ứng dụng nhắn tin ẩn danh thuần túy (không thêm tính năng thừa như nickname, phòng chat phức tạp, thanh trạng thái rườm rà).
- Modal xác nhận liên kết ngoài bắt buộc hiển thị 100% tiếng Anh (`External Link Warning`, `Cancel`, `Continue`).
- Tiêu đề trang luôn giữ trống (`ㅤ`).

## Lỗi đã xử lý & Tối ưu
- Tải font render-blocking gây chậm hiển thị trên mạng yếu → chuyển sang tải bất đồng bộ với `media="print" onload="this.media='all'"`.
- Layout thrashing khi gõ ở textarea (`height = 'auto'` mỗi phím) và đối soát `O(N^2)` → chỉ reset `auto` khi thu gọn nội dung, dùng `Set` cho đối soát `O(N)`, và windowing 80 tin nhắn DOM để giữ 60fps trên máy yếu.
- Khắc phục `-webkit-user-select: text` cho `.select-text` trên trình duyệt di động và bỏ `backdrop-blur`/`animate-pulse` tốn GPU.
- Khắc phục WebSocket zombie (half-open không báo `close`) bằng ping/pong watchdog 3.5s, `TCP_NODELAY` + `setKeepAlive`, fallback HTTP ngay khi mất kết nối, `upsertMessageFast` `O(1)` không re-sort toàn bộ danh sách, và `useLayoutEffect` cập nhật cuộn 0-frame.
- Gia cố ẩn danh tuyệt đối (zero-linkability): thay ID chứa giờ thiết bị bằng ID hex 96-bit ngẫu nhiên sinh bởi server (`crypto.randomBytes`), client dùng `clientNonce` CSPRNG chỉ gửi riêng để đối soát `ACK` (không broadcast ra người khác), tắt `x-powered-by`/`etag`, thêm `Referrer-Policy: no-referrer`, `X-DNS-Prefetch-Control: off`, `Permissions-Policy`, lọc ký tự điều khiển & Bidi override, rate-limit theo socket trong RAM (không lưu IP), `fetch` `credentials: 'omit'` + `no-store`, tắt `spellCheck`/`autoCorrect`, và đổi nút `Continue` sang thẻ `<a rel="noopener noreferrer nofollow" referrerPolicy="no-referrer">` kèm lọc URL chống giả mạo userinfo.
- Sửa lỗi đếm ngược hiển thị quá 30 phút (ví dụ 35:00) do lệch đồng hồ giữa máy người dùng và server → đồng bộ `serverClockOffsetMs` từ `serverTime` trên mọi phản hồi WS/HTTP, khóa cứng ngưỡng hiển thị `<= 30:00`, và quét xóa đúng từng giây (1000ms) cả client lẫn server với kiểm tra `O(1)`.
- Sửa triệt để lỗi trùng tin nhắn ở tầng kiến trúc (`src/messageStore.ts`, `src/App.tsx`, `server.ts`, `src/main.tsx`, `cloudflare-worker.js`): tách `confirmed` (server ID) khỏi `pending` (`clientNonce` + `localSentAt`) bằng `useReducer` nguyên tử, đối soát bằng thời gian trôi cục bộ (`Date.now() - localSentAt <= 60s`) để không bao giờ trượt khớp khi đồng hồ máy người dùng lệch so với server (ví dụ lệch 5 phút), chặn trùng Enter/IME/repeat/newline thừa + khóa 400ms ở composer, lọc trùng 500ms theo socket (`WeakMap` không IP) ở server & Cloudflare Worker, và tự gỡ Service Worker cũ trong môi trường dev.



