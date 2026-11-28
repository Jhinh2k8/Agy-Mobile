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

## 🗺️ Lộ trình cập nhật (Roadmap v1.2 - 5 Phases tối ưu & chống xung đột)
> Chi tiết kiến trúc kỹ thuật và các lớp bảo vệ chống xung đột xem tại [ROADMAP_v1.2.md](./ROADMAP_v1.2.md)

- [ ] **Phase 1 - Gemini 4 & Cross-Platform Core:** Lên đời hệ thống model Gemini 4 (`hydrogen`, `carbon`, `neon`, `argon`), giữ tương thích kép GGAI (`gemini-3.8-flash`) và tự nhận diện môi trường Mobile (Termux) vs PC Desktop.
- [ ] **Phase 2 - Dynamic RAM/Swap Scanner & PC Mode:** Lấy **Vivo V60 Lite (8GB/256GB)** chạy `2/2` làm mốc gốc (1.0x), tự co giãn Slot từ 4GB (`1/1`) đến 16GB (`4/4`) và chế độ PC (`6/6`) với cơ chế giảm tải mềm không kill Agent đang chạy.
- [ ] **Phase 3 - Event-Driven Quota Tracking:** Đồng bộ `/usage` theo sự kiện (chống spam CLI), hiển thị 2 bể Unified Gemini & Claude/Third-Party, đồng hồ đếm ngược trên Header và Smart Fallback khi cạn Quota.
- [ ] **Phase 4 - Web Login & Atomic Hot-Swap:** Đăng nhập OAuth trực tiếp trên Web UI qua SSE (chạy được cả Mobile & PC) và đổi nóng tài khoản nguyên tử (tự xả Warm Pool cũ chống dính token).
- [ ] **Phase 5 - Termux 1-Click DX & LAN Security:** Cài bộ 3 lệnh tắt tốc độ cao `$PREFIX/bin/{ubu,,web,,agy}`, mở PWA tự bật server (an toàn với SSE & Android 15), nút WakeLock và khóa mã PIN + QR Code riêng cho mạng LAN.
