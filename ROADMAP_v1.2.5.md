# Pocket AGY — Lộ trình Phát triển v1.2.5 (Roadmap)

> **Điều kiện tiên quyết (Prerequisite):** Lộ trình `v1.2.5` chỉ bắt đầu triển khai sau khi bản **`v1.2.0` chính thức** hoàn tất và vượt qua 100% bài kiểm thử `atest` (`preflight` + `10 guardrails` + `verify-e2e.js`).

Tài liệu này mô tả 4 trụ cột nâng cấp của **Pocket AGY v1.2.5**:
1. **Quản lý Repo & Plugin tách biệt** (Đã cài, Đang hoạt động, Bật/Tắt/Cập nhật/Gỡ 1 chạm).
2. **Chợ Repo (Repo Marketplace) & AI Gợi ý** (Duyệt kho plugin/tool + AI tự tìm và đề xuất).
3. **Quản lý API Key & Xoay tua Key Gemini Free** (0MB RAM nền, tự nhảy key khi gặp lỗi 429).
4. **Đại tu UI chia nhỏ theo Tab & Dọn mỡ thừa (Code Diet)** (Tách module mới, giảm tải cho `app.js` và `server.js`).

---

## Kiến trúc Tổng quan v1.2.5

    [Giao diện Cài đặt Mới — Chia 4 Tab Gọn trên Di động]
       |-- Tab 1: Quota & Key   -> Quota SSE + Multi-Account + Xoay tua Key Gemini Free
       |-- Tab 2: Repo & Chợ    -> Đang hoạt động + Đã cài + Chợ Repo & AI Gợi ý
       |-- Tab 3: Máy & LAN     -> Chip RAM/Slot 6 bậc + Wake-Lock + LAN PIN & QR
       +-- Tab 4: Giao diện     -> Đa ngôn ngữ i18n + Theme + Thông báo Termux
              |
              v
    [public/v125-manager.js] (Tách riêng để không làm phình public/app.js >5.500 dòng)
              |
              v
    [server.js: Các nhóm API v1.2.5 (Đặt dưới LAN PIN Guard)]
       |-- /api/repos/*         -> [lib/repo-manager.js]
       |-- /api/marketplace/*   -> [lib/repo-marketplace.js]
       |-- /api/keys/*          -> [lib/key-rotator.js]
       +-- /api/system/cleanup  -> Dọn rác .tmp.*, log spill & đính kèm cũ

---

## Phase 1: Quản lý Repo & Plugin Tập trung (`lib/repo-manager.js`)
*Anchor: `[CARBON-CHECK: v1.2.5-repo-manager]`*

### 1.1. Tự động Quét & Phân loại Môi trường
- [ ] Quét tự động 3 nhóm tài nguyên trên máy (tương tự lệnh `,env` nhưng đưa lên Web UI):
  - **Plugins Antigravity (`agy`):** `/root/.gemini/config/plugins/*` (ví dụ `agy-fast`, `rtk`).
  - **Git Repos / Workspaces:** Các thư mục chứa `.git` trong `/root/*`.
  - **CLI Binaries:** `agy`, `rtk`, `tgpt` và bộ lệnh tắt `,web`, `,agy`, `,quota`, `atest`, `,env`.
- [ ] Hiển thị thông tin chi tiết từng mục:
  - Trạng thái: `🟢 Đang hoạt động (Active)` / `⚪ Đã cài - Đang tắt (Disabled)`.
  - Phiên bản (`version` từ `plugin.json` / `package.json`), nhánh Git hiện tại, số file sửa chưa commit và dung lượng chiếm dụng.

### 1.2. Thao tác Quản lý 1 chạm An toàn
- [ ] **Bật / Tắt nhanh Plugin (`POST /api/repos/toggle`):** Gọi `agy plugin enable/disable <name>` mà không cần xóa file.
- [ ] **Cập nhật 1 chạm (`POST /api/repos/update`):** Chạy `git pull --ff-only` hoặc script cập nhật chuẩn của plugin.
- [ ] **Gỡ cài đặt sạch sẽ (`POST /api/repos/remove`):**
  - Bắt buộc kiểm tra **Whitelist đường dẫn tuyệt đối** (chỉ cho phép xóa bên trong `/root/.gemini/config/plugins/<id>` hoặc repo con hợp lệ).
  - Cấm tuyệt đối xóa `/root/pocket-agy`, `/root/.gemini/gemini-credentials.json`, `/root/.pocket-agy/accounts` hoặc đường dẫn chứa `..` / symlink thoát thư mục.

---

## Phase 2: Chợ Repo (Repo Marketplace) & AI Gợi ý (`lib/repo-marketplace.js`)
*Anchor: `[CARBON-CHECK: v1.2.5-marketplace]`*

### 2.1. Kho Repo Chọn lọc (Curated Catalog) & Tìm kiếm GitHub
- [ ] Xây dựng danh mục chọn lọc sẵn các repo/plugin tương thích tốt với Termux/Ubuntu & `agy`:
  - Nhóm Tăng tốc & Tiết kiệm Token: `INK-Q/agy-fast`, `rtk-ai/rtk`, `DietrichGebert/ponytail`.
  - Nhóm MCP Servers nhẹ (0 native C++ build nặng) & Skills hữu ích cho lập trình di động.
- [ ] Hỗ trợ tìm kiếm trực tiếp qua GitHub Search API kèm bộ lọc đánh giá độ tương thích trên ARM64 / Termux / Node.js.

### 2.2. AI Gợi ý & Tra cứu Chợ Repo Tự động
- [ ] **Trong tab Chợ Repo:** Người dùng nhập nhu cầu tự nhiên (ví dụ: *"tìm plugin tiết kiệm quota"* hoặc *"tìm công cụ đọc database nhẹ"*), AI đối chiếu với Chợ Repo + GitHub để gợi ý top repo phù hợp nhất kèm nút **`[+ Cài đặt 1 chạm]`**.
- [ ] **Tích hợp vào Khung Chat Chính:** Khi người dùng yêu cầu AI trong lúc chat (*"tìm giúp tôi repo/plugin làm việc X"*), AI tự động gọi qua module Chợ Repo để lấy danh sách chuẩn xác thay vì đoán mò.

---

## Phase 3: Quản lý API Key & Xoay tua Key Gemini Free (`lib/key-rotator.js`)
*Anchor: `[CARBON-CHECK: v1.2.5-key-rotator]`*

### 3.1. Kho Lưu trữ Đa API Key An toàn
- [ ] Lưu danh sách key tại `data/api-keys.json` bằng `writeJsonAtomic` với quyền file `0o600`.
- [ ] Khi trả danh sách về Web UI (`GET /api/keys`), luôn che mặt nạ key (chỉ hiện `AIza...9x2A`), tuyệt đối không lộ full key ra HTML/DOM.
- [ ] Hỗ trợ chính cho **Google AI Studio (Gemini Free Tier API Keys)** và hỗ trợ mở rộng cho Groq / Cerebras / OpenRouter Free.

### 3.2. Thuật toán Xoay tua (Key Rotation) & Tự động Nhảy Key (<50ms)
- [ ] Chế độ xoay tua: **Round-Robin** (chia đều lượt gọi) hoặc **Failover-First** (dùng hết key #1 mới nhảy sang key #2).
- [ ] **Tự động vượt rào Rate-Limit (`HTTP 429` / `RESOURCE_EXHAUSTED`):**
  - Ngay khi 1 key báo chạm giới hạn phút (RPM) hoặc ngày (RPD), tự động đánh dấu key đó vào trạng thái `cooldown` (60 giây hoặc theo header `Retry-After`) và **chuyển ngay sang key khỏe tiếp theo trong <50ms** mà không làm gián đoạn luồng trả lời.
  - Tự động nối làm bể dự phòng (Smart Fallback) ngay khi bể Quota `agy` chính cạn về `0%`.
- [ ] Nút **"⚡ Kiểm tra dàn Key" (`POST /api/keys/test`):** Chạy ping nhẹ kiểm tra trạng thái từng key (`🟢 Sống`, `⏳ Cooldown`, `🔴 Sai/Hết hạn`).

---

## Phase 4: Đại tu UI Chia nhỏ & Dọn Mỡ thừa (Code Diet)
*Anchor: `[CARBON-CHECK: v1.2.5-ui-tabs]`, `[CARBON-CHECK: v1.2.5-code-diet]`*

### 4.1. Chia nhỏ Giao diện Cài đặt thành 4 Tab & Tách File JS
- [ ] Chia popup Cài đặt (`public/index.html`) thành 4 Tab bấm chuyển gọn gàng (`⚡ Quota & Key`, `🧩 Repo & Chợ`, `🧠 Máy & LAN`, `🎨 Giao diện`), không còn cảnh cuộn 1 danh sách dài trên màn hình điện thoại.
- [ ] **Quy tắc tách file bắt buộc:** Viết toàn bộ code frontend mới của v1.2.5 vào **`public/v125-manager.js`** (nhúng vào `public/index.html` và thêm `'/v125-manager.js'` vào `PRECACHE_ASSETS` trong `public/sw.js`). Không nhồi thêm logic mới vào `public/app.js` để giữ tốc độ đọc/sửa nhanh và tiết kiệm Quota cho AI.

### 4.2. Optimize & Dọn dẹp Code Thừa (Code Diet)
- [ ] Gom toàn bộ các hàm `writeJsonAtomicLocal` trùng lặp trong `lib/lan-security.js`, `lib/account-manager.js`, `lib/quota-tracker.js` về dùng chung duy nhất `writeJsonAtomic` của `lib/storage.js`.
- [ ] Rà soát và dọn các biến/hàm/CSS không còn sử dụng trong `public/app.js`, `public/features.css` và `server.js`.
- [ ] Thêm nút **"🧹 Dọn rác hệ thống" (`POST /api/system/cleanup`)**: dọn sạch file tạm `.tmp.*`, file spill cũ trong cache của `agy-fast`, và kho đính kèm cũ để giải phóng bộ nhớ Termux.

---

## Phase 5: Mở rộng Chốt chặn Tự động (`tests/guardrails.test.js`)

- [ ] **Guard #11 (Key Rotator & Masking):** Kiểm tra `lib/key-rotator.js` tự nhảy từ key #1 sang key #2 khi giả lập lỗi `429`, và đảm bảo API `GET /api/keys` luôn che mặt nạ key (không trả nguyên chuỗi key nhạy cảm).
- [ ] **Guard #12 (Repo Manager Whitelist):** Kiểm tra `lib/repo-manager.js` chặn 100% các yêu cầu xóa đường dẫn chứa `..`, `/root/pocket-agy` hoặc `/root/.gemini/gemini-credentials.json`.
- [ ] Cập nhật bản đồ hàm trong `AGENTS.md` và chạy `atest` xanh 100%.
