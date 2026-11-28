# 🎯 BẢN THIẾT KẾ KỸ THUẬT POCKET AGY v1.2 (4 CORE FEATURES)

## 1. Web-based Login & Multi-Account Hot-Swap (Thay thế CLI Termux)
- **Zero-Copy OAuth Flow:** Tự động bắt (intercept) đường dẫn đăng nhập OAuth từ CLI dưới Ubuntu và bật thẳng lên Popup/Tab trên Web UI, loại bỏ hoàn toàn thao tác copy link thủ công trên màn hình đen Termux.
- **Web Callback Input:** Cung cấp ô nhập mã xác thực (Auth Code / Callback URL) trực tiếp trên giao diện Web để bơm (`pipe stdin`) thẳng vào tiến trình CLI.
- **Multi-Account Switcher (Đổi nóng tài khoản):** Hỗ trợ lưu nhiều profile đăng nhập. Khi tài khoản chính chạm trần Quota (bị khóa 150h), cho phép bấm 1 nút trên Web UI để tráo sang tài khoản phụ và làm ấm lại worker (`re-warm`) chạy tiếp ngay lập tức mà không mất context.

## 2. Dynamic RAM Scanner & Auto-Slot Scaling (Chuẩn gốc Vivo V60 Lite 8/256)
- **Thiết bị tham chiếu gốc (Baseline 1.0x):** Vivo V60 Lite 5G (Dimensity 7360-Turbo 8 nhân, 8GB RAM vật lý + Extended RAM/Swap từ 256GB ROM) -> Vận hành chuẩn ở mức **2 Heavy + 2 Light slots (2/2)** cùng Tiered Re-warm Pool.
- **Thuật toán quét phần cứng (`/proc/meminfo` & `os.cpus()`):** Đọc đồng thời `MemTotal`, `MemAvailable` và `SwapFree` (nhận diện Extended RAM/ZRAM) trong `lib/preflight-check.js` và `lib/model-tier.js` để tự động chia cấu hình:
  - **4GB RAM (0.5x):** `1 Heavy + 1 Light (1/1)` | Tắt Re-warm dưới nền để chống tràn RAM.
  - **6GB RAM hoặc 8GB tắt Swap/trống ít (0.75x):** `1 Heavy + 2 Light (1/2)` | Light Warm.
  - **8GB RAM + Extended Swap chuẩn Vivo V60 Lite (1.0x Baseline):** `2 Heavy + 2 Light (2/2)` | Tiered Warm Pool.
  - **12GB RAM (1.5x):** `3 Heavy + 3 Light (3/3)` | Multi-Warm Pool (Giữ ấm sẵn 2 Heavy workers).
  - **16GB+ RAM (2.0x):** `4 Heavy + 4 Light (4/4)` | Aggressive Full-Pool (Phản hồi tức thì 0 giây).
- **Manual Override & RAM Chip:** Thêm thanh trượt cho phép ép xung slot thủ công trong Settings và hiển thị chip báo mức RAM thời gian thực trên Header.

## 3. Unified Quota Tracking & Smart Fallback (Theo dõi Hạn mức & Cứu hộ phút 99)
- **Đồng bộ từ lệnh `/usage` của Antigravity:** Theo dõi chính xác % còn lại của **Unified Gemini Pool** (bể dùng chung cho toàn bộ họ Gemini, tính theo trọng số drawdown giữa Heavy và Light) và **Third-Party Pool** (bể tách riêng của Claude Sonnet/Opus & GPT-OSS) trên cả 2 chu kỳ: `5-Hour Limit` và `Weekly Limit`.
- **Live Reset Countdown Timer:** Tự động bắt chuỗi thời gian hồi (ví dụ: `Resets in 150h9m45s`) để hiển thị đồng hồ đếm ngược chạy theo thời gian thực ngay trên Header Web UI.
- **Chiến thuật Cứu hộ khi cạn bể Gemini (Smart Fallback):** Vì Flash và Pro dùng chung bể Gemini trên Antigravity, khi bể Gemini chạm đáy (0%) giữa chừng ở bước cuối dự án, hệ thống sẽ tự động gợi ý 2 phao cứu sinh:
  1. Chuyển luồng (Fallback) sang bể **Claude Sonnet** (Third-Party Bucket độc lập) hoặc gọi qua **Google AI Studio API (GGAI)** dự phòng để xuất nốt báo cáo tổng kết.
  2. Kích hoạt nhanh **Multi-Account Hot-Swap (Tính năng 1)** để đổi sang tài khoản Gmail phụ chạy tiếp.

## 4. Next-Gen Gemini 4 Model Migration & Dual-Engine Support (Cập nhật hệ thống Model)
- **Tự động chuyển đổi lên thế hệ Gemini 4 (Sau mốc 30/11/2026 trên Antigravity):**
  - Cập nhật `lib/model-tier.js` để thay thế `gemini-3.8-flash` (bị gỡ khỏi Antigravity ngày 30/11/2026) bằng dòng **Light Tier mới:** `gemini-4-hydrogen`.
  - Cập nhật danh sách **Heavy Tier mới:** `gemini-4-carbon`, `gemini-4-neon`, và `gemini-4-argon` (cùng `claude-sonnet` / `gpt-oss-120b`).
- **Tương thích kép (Antigravity CLI vs Google AI Studio GGAI):** Giữ nguyên hỗ trợ `gemini-3.8-flash` cho các luồng gọi trực tiếp qua API Key của Google AI Studio (nơi model này vẫn hoạt động ổn định đến cuối năm 2027), đồng thời tự động ánh xạ (map) sang `gemini-4-hydrogen` khi chạy qua tiến trình Antigravity CLI.
