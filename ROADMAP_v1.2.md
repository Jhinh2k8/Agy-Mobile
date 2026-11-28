# 🎯 KẾ HOẠCH TRIỂN KHAI POCKET AGY v1.2 (THEO THỨ TỰ ƯU TIÊN TỪNG BƯỚC)
> **Nguyên tắc cho Agent (@maincoder):** Thực hiện cuốn chiếu từng Phase một. Hoàn thành, chạy test và `git commit` xong Phase trước mới chuyển sang Phase sau để tiết kiệm Context Token và Quota.

---

## 🥇 PHASE 1 (Ưu tiên #1 - Làm ngay): Cập nhật hệ thống Model lên Gemini 4
- **Lý do cấp thiết:** Sau mốc 30/11/2026, Antigravity gỡ `gemini-3.8-flash` để chuyển sang thế hệ Gemini 4. Cần cập nhật đầu tiên để đảm bảo toàn bộ slot chạy ổn định.
- **Công việc cụ thể:**
  1. Cập nhật `lib/model-tier.js` và UI chọn model: Đổi nhánh Light mặc định trên Antigravity CLI sang `gemini-4-hydrogen`.
  2. Cập nhật danh sách nhánh Heavy: `gemini-4-carbon`, `gemini-4-neon`, `gemini-4-argon` (giữ `claude-sonnet` và `gpt-oss-120b`).
  3. Giữ tương thích kép: Nếu gọi qua Google AI Studio API (GGAI) thì vẫn giữ tùy chọn `gemini-3.8-flash`.

---

## 🥈 PHASE 2 (Ưu tiên #2 - Lắp đồng hồ đo Quota): Unified Quota Tracking & Reset Timer
- **Lý do:** Cần giám sát ngay lượng Quota tiêu thụ trong quá trình code các Phase tiếp theo, tránh bị ngắt ngang ở bước cuối.
- **Công việc cụ thể:**
  1. Đồng bộ dữ liệu từ lệnh `/usage` của Antigravity: Hiển thị % còn lại của **Unified Gemini Pool** (bể gộp chung toàn bộ họ Gemini) và **Third-Party Pool** (bể riêng của Claude/GPT-OSS) cho cả chu kỳ `5-Hour` và `Weekly`.
  2. Bắt chuỗi thời gian khóa (ví dụ `Resets in 150h9m45s`) để hiển thị đồng hồ đếm ngược thời gian thực (Live Countdown) ngay trên thanh Header Web UI.
  3. Thêm cảnh báo khi bể Gemini dưới 10% và gợi ý Fallback sang bể Claude Sonnet để tổng kết dự án khi bể Gemini chạm đáy 0%.

---

## 🥉 PHASE 3 (Ưu tiên #3 - Tối ưu phần cứng cộng đồng): Dynamic RAM Scanner (Gốc Vivo V60 Lite 8/256)
- **Lý do:** Độc lập, an toàn, giúp cộng đồng Termux dùng máy cấu hình khác nhau chạy ổn định không bị Android kill app.
- **Công việc cụ thể:**
  1. Lấy **Vivo V60 Lite 5G (8GB RAM + Extended Swap từ 256GB ROM)** chạy mức **`2 Heavy + 2 Light (2/2)`** làm chuẩn gốc (Baseline 1.0x).
  2. Quét `/proc/meminfo` (`MemTotal`, `MemAvailable`, `SwapFree`) trong `lib/preflight-check.js` & `lib/model-tier.js` để tự động chia Tier:
     - **4GB RAM (0.5x):** `1 Heavy + 1 Light (1/1)` | Tắt Re-warm dưới nền.
     - **6GB RAM hoặc 8GB thiếu Swap (0.75x):** `1 Heavy + 2 Light (1/2)` | Light Warm.
     - **8GB RAM + Extended Swap chuẩn Vivo V60 Lite (1.0x):** `2 Heavy + 2 Light (2/2)` | Tiered Warm Pool.
     - **12GB RAM (1.5x):** `3 Heavy + 3 Light (3/3)` | Multi-Warm Pool.
     - **16GB+ RAM (2.0x):** `4 Heavy + 4 Light (4/4)` | Aggressive Full-Pool.
  3. Thêm thanh trượt Manual Override trong Settings và chip hiển thị RAM trên Header.

---

## 🏅 PHASE 4 (Ưu tiên #4 - Trùm cuối): Web-based Login & Multi-Account Hot-Swap
- **Lý do:** Tác động sâu nhất vào luồng tiến trình `server.js` và UI, nên làm cuối cùng khi hệ thống đã có đủ đồng hồ đo Quota và cấu hình RAM chuẩn.
- **Công việc cụ thể:**
  1. **Zero-Copy OAuth Flow:** Tự động bắt link đăng nhập OAuth từ CLI dưới Ubuntu và mở thẳng Popup/Tab trên trình duyệt.
  2. **Web Callback Input:** Ô nhập mã Auth Code / Callback trên Web UI để pipe trực tiếp vào `stdin` của CLI.
  3. **Multi-Account Switcher:** Lưu nhiều profile tài khoản, cho phép bấm 1 nút trên Web UI để đổi nóng (Hot-swap) sang tài khoản phụ và làm ấm lại worker (`re-warm`) chạy tiếp ngay khi tài khoản chính hết Quota.
