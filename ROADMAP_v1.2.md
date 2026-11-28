# 🎯 BẢN THIẾT KẾ KỸ THUẬT POCKET AGY v1.2

## 1. Web-based Login & Multi-Account Switcher (Thay thế CLI Termux)
- Chặn (intercept) luồng OAuth URL từ CLI dưới Ubuntu và đẩy thẳng lên popup/tab trên Web UI.
- Cho phép nhập mã xác thực (Auth Code / Callback) trực tiếp trên giao diện Web để pipe vào stdin của tiến trình.
- Hỗ trợ lưu nhiều profile tài khoản và đổi nóng (Hot-swap) ngay trên Web UI khi hết Quota mà không cần tắt server.

## 2. Dynamic RAM Scanner & Auto-Slot Scaling
- **Thiết bị tham chiếu gốc (Baseline 1.0x):** Vivo V60 Lite 5G (Dimensity 7360-Turbo 8 nhân, 8GB RAM vật lý + Extended RAM/Swap từ 256GB ROM) -> Chạy chuẩn mức **2 Heavy + 2 Light (2/2)** kèm Tiered Re-warm Pool.
- **Cơ chế quét (`/proc/meminfo` & `os.cpus()`):** Kết hợp `MemTotal`, `MemAvailable` và `SwapFree` (Extended RAM) để tự động chia Tier:
  - **4GB RAM (0.5x):** `1 Heavy + 1 Light (1/1)` | Tắt Re-warm под nền.
  - **6GB RAM hoặc 8GB thiếu Swap/RAM trống thấp (0.75x):** `1 Heavy + 2 Light (1/2)` | Light Warm.
  - **8GB RAM + Extended Swap chuẩn Vivo V60 Lite (1.0x Baseline):** `2 Heavy + 2 Light (2/2)` | Tiered Warm Pool.
  - **12GB RAM (1.5x):** `3 Heavy + 3 Light (3/3)` | Multi-Warm Pool.
  - **16GB+ RAM (2.0x):** `4 Heavy + 4 Light (4/4)` | Aggressive Full-Pool.
- Bổ sung tùy chọn **Auto / Manual Override** trong Settings trên Web UI và hiển thị chip mức RAM thời gian thực trên Header.
