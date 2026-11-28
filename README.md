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

## 🗺️ Lộ trình cập nhật (Roadmap v1.2)
- [ ] **Web-based Login & Auth:** Đăng nhập và xác thực tài khoản trực tiếp ngay trên giao diện Web UI thay vì phải thao tác thủ công qua màn hình CLI Termux.
- [ ] **Quản lý phiên & Đổi nhanh tài khoản:** Hỗ trợ chuyển đổi tài khoản mượt mà ngay trên trình duyệt khi chạm giới hạn Quota.
