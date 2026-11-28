# 📱 Pocket AGY v1.1 (Antigravity Mobile Web UI)

Bộ khung giao diện Web UI / PWA điều phối đa Agent (Multi-Agent Orchestrator) siêu nhẹ, tối ưu hóa chuyên biệt để chạy trên điện thoại qua môi trường **Termux + Ubuntu (proot-distro)**.

Xây dựng và chia sẻ bởi **@Jhinh2k8** giúp anh em hệ Termux có sẵn bộ khung hoàn chỉnh để dùng ngay, đỡ mất công tự code lại từ đầu!

## ✨ Tính năng nổi bật (Bản v1.1)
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

## 🗺️ Lộ trình cập nhật (Roadmap v1.2 - 5 Phases)
> Chi tiết kiến trúc kỹ thuật xem tại file [ROADMAP_v1.2.md](./ROADMAP_v1.2.md)

- [ ] **Phase 1 - Gemini 4 Migration & Dual-Engine:** Cập nhật bộ phân tầng model lên thế hệ Gemini 4 (`hydrogen`, `carbon`, `neon`, `argon`) trên Antigravity CLI kết hợp giữ tương thích `gemini-3.8-flash` cho luồng Google AI Studio (GGAI).
- [ ] **Phase 2 - Unified Quota Tracking & Smart Fallback:** Đồng bộ `/usage` hiển thị % hạn mức bể Unified Gemini & bể Claude/Third-Party, đồng hồ đếm ngược thời gian hồi (5h / Weekly) trên Header và cơ chế cứu hộ khi cạn Quota giữa chừng.
- [ ] **Phase 3 - Dynamic RAM Scanner & PC Unchained Mode:** Lấy **Vivo V60 Lite (8GB/256GB)** chạy `2 Heavy + 2 Light (2/2)` làm mốc chuẩn (1.0x) để tự động co giãn Slot cho máy 4GB/6GB/8GB/12GB/16GB, đồng thời hỗ trợ chế độ chạy trực tiếp trên **PC/Desktop** (mở khóa `6/6 slots`).
- [ ] **Phase 4 - Web-based Login & Multi-Account Hot-Swap:** Bắc cầu `xdg-open` / SSE giúp đăng nhập OAuth trực tiếp trên trình duyệt Web và đổi nóng nhiều tài khoản 1-click khi hết Quota mà không cần đụng vào màn hình Termux.
- [ ] **Phase 5 - Remote LAN Security & Termux WakeLock:** Hỗ trợ khóa mã PIN bảo mật Web UI, quét QR kết nối chéo giữa Điện thoại <-> PC qua Wi-Fi và nút bật/tắt `termux-wake-lock` chống ngủ đông khi tắt màn hình.
