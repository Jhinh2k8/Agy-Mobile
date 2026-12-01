# 📱 Pocket AGY v1.2 (Antigravity Mobile & Desktop Web UI)

Bộ khung giao diện Web UI / PWA điều phối đa Agent (Multi-Agent Orchestrator) siêu nhẹ, tối ưu hóa chuyên biệt để chạy trên điện thoại qua môi trường **Termux + Ubuntu (proot-distro)**.

Xây dựng và chia sẻ bởi **@Jhinh2k8** giúp anh em hệ Termux có sẵn bộ khung hoàn chỉnh để dùng ngay, đỡ mất công tự code lại từ đầu!

## ✨ Tính năng nổi bật (Bản v1.2)
- **Đa Agent song song:** Điều phối mượt mà giữa @maincoder, @subcoder, @chat với cơ chế phân tầng (2 Heavy + 2 Light slots) và tự làm ấm tiến trình (Re-warm worker).
- **Siêu mượt & Tiết kiệm pin trên Mobile:** Tách module hoàn chỉnh, cửa sổ hóa đoạn chat dài chống lag DOM, tự giảm tải khi ẩn trang.
- **Tốc độ tối đa:** Chuẩn PWA, nén Gzip và bộ nhớ đệm ETag 304.
- **Tích hợp Termux:** Cầu nối clipboard, thông báo tác vụ và tùy biến giao diện (UI Customizer / Hình nền).

## 🚀 Hướng dẫn cài đặt nhanh (Trong Ubuntu / Termux)
Chạy lần lượt các lệnh sau trong môi trường Ubuntu của bạn:

    git clone https://github.com/Jhinh2k8/Agy-Mobile.git
    cd Agy-Mobile
    npm install
    node server.js

Sau đó mở trình duyệt trên điện thoại và truy cập vào cổng Localhost mà server thông báo!

## 📜 Giấy phép (License)
Chia sẻ **Miễn phí cho cộng đồng (Non-Commercial)**. Vui lòng không sử dụng cho mục đích thương mại và giữ nguyên tên tác giả **Jhinh2k8**.

## 🗺️ Lộ trình cập nhật (Roadmap v1.2 - Đã hoàn thành 5 Phases)
> Lộ trình nâng cấp tiếp theo xem tại [ROADMAP_v1.2.5.md](./ROADMAP_v1.2.5.md)

- [x] **Phase 1 - Gemini 4 & Cross-Platform Core:** Lên đời hệ thống model Gemini 4 (`hydrogen`, `carbon`, `neon`, `argon`), giữ tương thích kép GGAI (`gemini-3.8-flash`) và tự nhận diện môi trường Mobile (Termux) vs PC Desktop.
- [x] **Phase 2 - Dynamic RAM/Swap Scanner & PC Mode:** Lấy **Vivo V60 Lite (8GB/256GB)** chạy `2/2` làm mốc gốc (1.0x), tự co giãn Slot từ 4GB (`1/1`) đến 16GB (`4/4`) và chế độ PC (`6/6`) với cơ chế giảm tải mềm không kill Agent đang chạy.
- [x] **Phase 3 - Event-Driven Quota Tracking:** Đồng bộ `/usage` theo sự kiện (chống spam CLI), hiển thị 2 bể Unified Gemini & Claude/Third-Party, đồng hồ đếm ngược trên Header và Smart Fallback khi cạn Quota.
- [x] **Phase 4 - Web Login & Atomic Hot-Swap:** Đăng nhập OAuth trực tiếp trên Web UI qua SSE (chạy được cả Mobile & PC) và đổi nóng tài khoản nguyên tử (tự xả Warm Pool cũ chống dính token).
- [x] **Phase 5 - Termux 1-Click DX & LAN Security:** Cài bộ 3 lệnh tắt tốc độ cao `$PREFIX/bin/{ubu,,web,,agy}`, mở PWA tự bật server (an toàn với SSE & Android 15), nút WakeLock và khóa mã PIN + QR Code riêng cho mạng LAN.

---

## 🌍 Bilingual Overview (English / Tiếng Việt) — v1.2 Edition

### 🇺🇸 English Highlights (Pocket AGY Mobile & Desktop)
- **Zero-Bloat & Cross-Platform**: 100% pure Node.js (0 external npm packages). Auto-detects **Termux Android** vs **Desktop PC** (`IS_TERMUX_ANDROID` / `IS_DESKTOP_PC`).
- **Gemini 4 + Dual-Engine + Zero-Key Free Tier**: Supports `gemini-4-hydrogen` (Light), `gemini-4-carbon`/`neon`/`argon` (Heavy), `claude-sonnet`, `gpt-oss-120b`, GGAI `gemini-3.8-flash`, plus 8 zero-key `free/*` models & zero-quota `/btw` side-questions.
- **Dynamic 6-Tier RAM/Swap Scanner**: Real-time `/proc/meminfo` scaling (`1/1` 4GB Eco, `1/2` 6GB, `2/2` Vivo V60 Lite 8GB Baseline, `3/3` 12GB, `4/4` 16GB+, `6/6` PC Mode) with Anti-Conflict Soft-Throttling (never kills active agents).
- **Event-Driven 2-Pool Quota & Atomic Multi-Account Hot-Swap**: Tracks Unified Gemini & Third-Party 5h/Weekly pools with Page-Visibility paused Live Countdown, Web OAuth Callback, and 5-step atomic credential hot-swap (preserving `config/plugins/`).
- **One-Touch Termux Setup, LAN PIN & 6-Language i18n**: Direct `$PREFIX/bin` executables (`ubu`, `,web`, `,agy`), Safe PWA Service Worker v1.2, 30-min Deep-Sleep, LAN-Only PIN Lock with Pure SVG ISO QR Code, and lazy-loaded i18n (`vi, en, zh, ja, es, ru`).

### 🇻🇳 Điểm nhấn Tiếng Việt (Pocket AGY Di động & PC)
- **Zero-Bloat & Đa nền tảng**: 100% Node.js thuần (0 thư viện npm ngoài). Tự động nhận diện **Termux Android** và **Máy tính PC**.
- **Thế hệ Gemini 4 + Dual-Engine + Nhánh Free 0-Quota**: Hỗ trợ `gemini-4-hydrogen`, `gemini-4-carbon`/`neon`/`argon`, `claude-sonnet`, `gpt-oss-120b`, `gemini-3.8-flash` (GGAI), cùng 8 model `free/*` và `/btw` miễn phí 0% Quota.
- **Bộ quét RAM/Swap Động 6 Mức**: Tự động co giãn Slot từ `1/1` (4GB) đến `2/2` (Chuẩn Vivo V60 Lite 8GB+Swap) và `6/6` (PC), kèm giảm tải mềm bảo vệ tuyệt đối Agent đang chạy.
- **Theo dõi 2 Bể Quota & Đổi Tài khoản Nóng 5 Bước**: Đồng bộ `/usage` theo sự kiện, đếm ngược thời gian hồi, đăng nhập Web OAuth và tráo nguyên tử tài khoản giữ nguyên 100% `config/plugins/`.
- **Cài đặt 1 chạm, Khóa PIN LAN & 6 Ngôn ngữ**: Script `setup-termux.sh`, PWA Auto-Boot 1 chạm, Ngủ đông 30 phút, Khóa PIN riêng cho mạng LAN kèm Mã QR thuần `<svg>`, và tải lười 6 ngôn ngữ (`vi, en, zh, ja, es, ru`).
