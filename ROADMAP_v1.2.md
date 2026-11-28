# 🎯 BẢN THIẾT KẾ KỸ THUẬT POCKET AGY v1.2 (ULTIMATE EDITION)
> **Nguyên tắc triển khai cho Agent (@maincoder):** Thực hiện cuốn chiếu từng Phase (từ Phase 1 đến Phase 5). Hoàn thành, chạy `tests/verify-e2e.js` và `git commit` xong Phase trước mới chuyển sang Phase sau để tối ưu Context Token và tránh hụt Quota giữa chừng.
> **⚡ LUẬT THÉP CHỐNG PHÌNH APP (ZERO-BLOAT RULES - KHÔNG CẦN OPTIMIZE ĐỢT 2):**
> 1. **Zero NPM Dependencies:** Tuyệt đối KHÔNG cài thêm package ngoài vào `node_modules`. Dùng 100% Vanilla Node.js & Vanilla JS.
> 2. **Kế thừa tối ưu v1.1:** Mọi bộ đếm (Quota Timer, RAM Watcher) phải tự động Pause khi ẩn trang (Page Visibility API) để tiết kiệm pin, và chỉ chạy On-Demand (khi có sự kiện), cấm chạy vòng lặp ngầm tốn CPU.
> 3. **Giữ chuẩn Modular:** Viết code mới vào đúng các module nhỏ trong `lib/` và `public/`, tuyệt đối không làm phình lại `index.html` và `server.js`.

---

## 🥇 PHASE 1 (Ưu tiên #1 - Cấp thiết): Cập nhật hệ thống Model lên Gemini 4 & Dual-Engine
- **Lý do:** Sau ngày 30/11/2026, Antigravity CLI gỡ `gemini-3.8-flash` để chuyển sang thế hệ Gemini 4. Cần cập nhật đầu tiên để đảm bảo toàn bộ slot chạy ổn định khi hồi Quota.
- **Công việc cụ thể:**
  1. Cập nhật `lib/model-tier.js` và UI chọn model: Đổi nhánh Light mặc định trên Antigravity CLI sang **`gemini-4-hydrogen`**.
  2. Cập nhật danh sách nhánh Heavy: **`gemini-4-carbon`**, **`gemini-4-neon`**, **`gemini-4-argon`** (giữ nguyên `claude-sonnet` và `gpt-oss-120b`).
  3. **Tương thích kép (Dual-Engine):** Giữ nguyên hỗ trợ `gemini-3.8-flash` cho luồng gọi qua API Key của Google AI Studio (GGAI - nơi model này vẫn sống đến cuối năm 2027), tự động ánh xạ sang `gemini-4-hydrogen` khi chạy qua tiến trình Antigravity CLI.

---

## 🥈 PHASE 2 (Ưu tiên #2 - Lắp đồng hồ đo xăng): Unified Quota Tracking & Smart Fallback
- **Học tập từ repo `04mg/caw` & `AvenalJ/AntigravityMobile`:** Đưa bảng giám sát Quota trực tiếp lên thanh Header thay vì phải gõ lệnh CLI thủ công.
- **Công việc cụ thể:**
  1. **Đồng bộ từ lệnh `/usage` của Antigravity:** Hiển thị % còn lại của **Unified Gemini Pool** (bể gộp chung toàn bộ họ Gemini, tính theo trọng số drawdown giữa Heavy và Light) và **Third-Party Pool** (bể tách riêng của Claude/GPT-OSS) cho cả chu kỳ `5-Hour` và `Weekly`.
  2. **Live Reset Countdown Timer:** Tự động bắt chuỗi thời gian hồi (ví dụ `Resets in 150h9m45s`) để hiển thị đồng hồ đếm ngược thời gian thực ngay trên Header Web UI.
  3. **Smart Fallback (Cứu hộ phút 99):** Cảnh báo khi bể Gemini dưới 10%. Nếu chạm đáy 0% ở bước cuối dự án, tự động gợi ý chuyển luồng (Fallback) sang bể **Claude Sonnet** hoặc gọi **GGAI API** dự phòng để xuất nốt báo cáo tổng kết, hoặc kích hoạt đổi nhanh tài khoản (Phase 4).

---

## 🥉 PHASE 3 (Ưu tiên #3 - Đa nền tảng Mobile & PC): Dynamic RAM Scanner & PC Unchained Mode
- **Lý do:** Tự động thích nghi phần cứng cho cộng đồng Termux (từ máy 4GB đến 16GB) và mở rộng hỗ trợ chạy trực tiếp trên PC (Windows/macOS/Linux Desktop).
- **Công việc cụ thể:**
  1. **Thiết bị tham chiếu gốc trên Mobile (Baseline 1.0x):** Lấy cấu hình **Vivo V60 Lite 5G (Dimensity 7360-Turbo 8 nhân, 8GB RAM vật lý + Extended RAM/Swap từ 256GB ROM)** chạy chuẩn mức **`2 Heavy + 2 Light (2/2)`** kèm Tiered Re-warm Pool.
  2. **Thuật toán quét phần cứng (`/proc/meminfo` & `os.cpus()`):** Kết hợp `MemTotal`, `MemAvailable` và `SwapFree` (nhận diện Extended RAM) trong `lib/preflight-check.js` & `lib/model-tier.js` để chia Tier:
     - **📱 4GB RAM (0.5x):** `1 Heavy + 1 Light (1/1)` | Tắt Re-warm dưới nền để chống tràn RAM.
     - **📱 6GB RAM hoặc 8GB thiếu Swap (0.75x):** `1 Heavy + 2 Light (1/2)` | Light Warm.
     - **📱 8GB RAM + Extended Swap chuẩn Vivo V60 Lite (1.0x Baseline):** `2 Heavy + 2 Light (2/2)` | Tiered Warm Pool.
     - **📱 12GB RAM (1.5x):** `3 Heavy + 3 Light (3/3)` | Multi-Warm Pool.
     - **📱 16GB+ RAM (2.0x):** `4 Heavy + 4 Light (4/4)` | Aggressive Full-Pool.
  3. **🖥️ Chế độ PC (PC Unchained Mode):** Tự động phát hiện khi chạy ngoài môi trường Termux/Android (chạy trên PC Desktop/Laptop RAM 16GB-64GB) -> Tự động vô hiệu hóa các cầu nối đặc thù của Termux (`termux-bridge.js`) để không báo lỗi, mở khóa giới hạn lên **`6 Heavy + 6 Light (6/6)`** và giao diện Widescreen đa cột.
  4. Thêm thanh trượt **Manual Override** trong Settings và chip hiển thị RAM thời gian thực trên Header.

---

## 🏅 PHASE 4 (Ưu tiên #4 - Trùm cuối Auth): Web-based Login & Multi-Account Hot-Swap
- **Học tập & Nâng cấp từ repo `RadnusD/Antigravity-for-Android`:** Giải quyết triệt để nỗi đau phải copy link OAuth thủ công từ màn hình đen Termux.
- **Công việc cụ thể:**
  1. **Cầu nối `xdg-open` & SSE OAuth Interceptor:** Tạo wrapper cho `xdg-open` trong Ubuntu trỏ về `termux-open-url` (trên Android) đồng thời bắn link OAuth qua SSE lên thẳng Web UI để tự động bật Popup/Tab đăng nhập Google chỉ với 1 chạm.
  2. **Web Callback Input:** Ô nhập mã Auth Code / Callback URL trực tiếp trên giao diện Web để bơm (`pipe stdin`) thẳng vào tiến trình CLI dưới nền.
  3. **Multi-Account Hot-Swap (Đổi nóng đa tài khoản):** Lưu trữ nhiều profile phiên đăng nhập. Khi tài khoản chính hết Quota (khóa 150h), bấm 1 nút trên Web UI để tráo sang tài khoản phụ và tự động `re-warm` lại worker chạy tiếp ngay lập tức mà không đứt mạch hội thoại.

---

## 🛡️ PHASE 5 (Ưu tiên #5 - Tinh hoa học tập từ các Repo khác): Security & Remote DX
- **Tổng hợp những tính năng hay nhất từ các repo `AvenalJ`, `the-future-company/ag2r`, `wallentx`:**
  1. **Web PIN Lock & QR LAN Connect (Học từ `AvenalJ` & `ag2r`):** Khi người dùng mở cổng truy cập qua mạng Wi-Fi/LAN (ví dụ dùng PC truy cập vào Pocket AGY đang chạy trên điện thoại hoặc ngược lại), hiển thị mã QR Code kết nối nhanh kèm màn hình khóa **Mã PIN 4-6 số** để bảo vệ Web UI.
  2. **Android WakeLock & Battery Guard Toggle (Tối ưu cho `wallentx` / Termux):** Thêm nút gạt ngay trên Web UI để bật/tắt `termux-wake-lock`, giữ cho Android không bao giờ đóng băng tiến trình Ubuntu khi người dùng tắt màn hình điện thoại lúc Agent đang chạy tác vụ dài (như chạy E2E test 1 tiếng).
  3. **PWA Instant Auto-Boot & On-Demand Wake-up (Mở PWA tự động bật Server):**
     - **Service Worker Offline Interceptor (`public/sw.js`):** Khi mở PWA mà `server.js` chưa chạy, `sw.js` chặn lỗi mất kết nối, hiển thị màn hình *"⚡ Đang khởi động Pocket AGY Server..."* kèm vòng lặp tự động ping `/health` mỗi 500ms.
     - **Android Intent & Termux Auto-Start Hook:** Từ màn hình chờ của `sw.js`, tự động kích hoạt Android Intent (`intent://...package=com.termux`) gọi Termux thức dậy. Đi kèm script cài đặt 1-lần vào `~/.bashrc` của Termux để tự động kiểm tra, khởi chạy ngầm `server.js` trong Ubuntu và tự chuyển tiêu điểm (focus) quay lại giao diện PWA ngay khi server sẵn sàng.
     - **Supervisor Deep-Sleep (`lib/supervisor.js`):** Tự động giải phóng Warm Pool về chế độ ngủ đông (0% CPU) khi PWA đóng lâu và đánh thức tức thì ngay khi mở lại PWA.
