# 🎯 BẢN THIẾT KẾ KỸ THUẬT POCKET AGY v1.2 (CLEAN & CONFLICT-FREE)

> **⚡ NGUYÊN TẮC THỰC THI & CHỐNG PHÌNH APP (ZERO-BLOAT RULES):**
> 1. **Cuốn chiếu từng Phase:** Hoàn thành, vượt qua 100% `tests/verify-e2e.js` và `git commit` xong từng Phase mới làm Phase tiếp theo.
> 2. **Zero NPM Dependencies:** Tuyệt đối KHÔNG cài thêm thư viện ngoài vào `node_modules`. Dùng 100% Vanilla Node.js & Vanilla JS (kể cả QR SVG & PIN Auth).
> 3. **Kế thừa tối ưu v1.1:** Mọi timer trên UI phải tự Pause khi ẩn trang (Page Visibility API), giữ nguyên kiến trúc modular trong `lib/` và `public/`.

---

## 🥇 PHASE 1: Gemini 4 Migration & Cross-Platform Detector (Nền móng)
- **Mục tiêu:** Sẵn sàng cho hệ thống model mới sau mốc 30/11/2026 và tạo lá chắn an toàn để chạy được trên cả Termux lẫn PC.
- **Công việc cụ thể:**
  1. Cập nhật `lib/model-tier.js` và UI chọn model: Đổi nhánh Light mặc định trên Antigravity CLI sang **`gemini-4-hydrogen`**; cập nhật nhánh Heavy gồm **`gemini-4-carbon`**, **`gemini-4-neon`**, **`gemini-4-argon`** (giữ `claude-sonnet` và `gpt-oss-120b`).
  2. **Dual-Engine:** Giữ nguyên tùy chọn `gemini-3.8-flash` cho luồng gọi qua Google AI Studio API (GGAI).
  3. **Environment Detector (`lib/preflight-check.js`):** Tự động nhận diện `IS_TERMUX_ANDROID` vs `IS_DESKTOP_PC`. Khi chạy trên PC, `lib/termux-bridge.js` tự chuyển sang chế độ giả lập an toàn (no-op stub) để tránh crash lỗi `ENOENT` và ẩn các nút riêng của Termux trên UI.

---

## 🥈 PHASE 2: Dynamic RAM/Swap Scanner (Chuẩn Vivo V60 Lite 8/256) & PC Mode
- **Mục tiêu:** Hoàn thiện dứt điểm kiến trúc chia Slot & Pool trong `lib/model-tier.js` và `lib/supervisor.js`.
- **Công việc cụ thể:**
  1. **Mốc tham chiếu Mobile (Baseline 1.0x):** **Vivo V60 Lite 5G (8GB RAM + Extended Swap từ 256GB ROM)** vận hành chuẩn mức **`2 Heavy + 2 Light (2/2)`** kèm Tiered Re-warm Pool.
  2. **Thuật toán quét an toàn:** Đọc `/proc/meminfo` (`MemTotal`, `MemAvailable`, `SwapFree`) có `try/catch` fallback sang `os.totalmem()`/`os.freemem()` để chia cấu hình tự động:
     - **📱 4GB RAM (0.5x):** `1 Heavy + 1 Light (1/1)` | Tắt Re-warm dưới nền.
     - **📱 6GB RAM hoặc 8GB thiếu Swap (0.75x):** `1 Heavy + 2 Light (1/2)` | Light Warm.
     - **📱 8GB RAM + Extended Swap chuẩn Vivo V60 Lite (1.0x):** `2 Heavy + 2 Light (2/2)` | Tiered Warm Pool.
     - **📱 12GB RAM (1.5x):** `3 Heavy + 3 Light (3/3)` | Multi-Warm Pool.
     - **📱 16GB+ RAM (2.0x):** `4 Heavy + 4 Light (4/4)` | Aggressive Full-Pool.
     - **🖥️ Desktop PC Unchained Mode:** Tự mở khóa **`6 Heavy + 6 Light (6/6)`** khi phát hiện `IS_DESKTOP_PC`.
  3. **Anti-Conflict Guard (Giảm tải mềm):** Khi RAM trống tụt thấp, chỉ xả các worker đang rảnh trong Warm Pool và hạn chế nhận tác vụ mới; **TUYỆT ĐỐI KHÔNG kill Agent đang chạy dở**. Thêm nút Manual Override trong Settings & chip RAM trên Header.

---

## 🥉 PHASE 3: Event-Driven Quota Tracking & Smart Fallback
- **Mục tiêu:** Giám sát hạn mức thực tế mà không gây spam lệnh CLI tốn CPU/Pin.
- **Công việc cụ thể:**
  1. **Đồng bộ `/usage` theo sự kiện (Anti-Spam):** Chỉ gọi đồng bộ Quota từ Antigravity CLI tại 4 thời điểm: Lúc khởi động server, ngay sau khi Agent trả lời xong, sau khi đổi tài khoản (Phase 4), hoặc khi người dùng bấm nút Refresh.
  2. **Hiển thị 2 bể độc lập:** Hiển thị % còn lại của **Unified Gemini Pool** (dùng chung toàn bộ họ Gemini) và **Third-Party Pool** (bể riêng của Claude/GPT-OSS) cho chu kỳ `5-Hour` và `Weekly`.
  3. **Frontend Live Countdown:** Bắt chuỗi `Resets in ...` lưu timestamp vào `storage.js` để UI tự đếm ngược bằng JS (tốn 0% mạng, ẩn tab tự pause).
  4. **Smart Fallback:** Cảnh báo khi bể Gemini < 10%. Khi chạm đáy 0%, tự động gợi ý chuyển sang bể **Claude Sonnet** / **GGAI API** dự phòng hoặc kích hoạt nút Đổi tài khoản (Phase 4) để hoàn tất bước cuối.

---

## 🏅 PHASE 4: Cross-Platform Web Login & Atomic Multi-Account Hot-Swap
- **Mục tiêu:** Đăng nhập và đổi tài khoản hoàn toàn trên Web UI, hoạt động thống nhất trên cả Mobile và PC.
- **Công việc cụ thể:**
  1. **SSE OAuth Interceptor (Thay thế hack `xdg-open`):** `server.js` bắt trực tiếp URL OAuth từ luồng stdout của CLI và đẩy qua SSE lên Web UI để người dùng mở thẳng trang đăng nhập Google bằng 1 chạm (hoạt động 100% trên cả Android proot lẫn PC).
  2. **Web Callback Input:** Ô nhập mã Auth Code / Callback URL trên Web UI để pipe trực tiếp vào `stdin` của tiến trình CLI.
  3. **Atomic Multi-Account Hot-Swap (Chống lỗi dính Token cũ trong RAM):** Lưu nhiều profile tài khoản. Khi bấm đổi tài khoản trên Web UI, hệ thống BẮT BUỘC thực hiện theo trình tự nguyên tử:
     - *(1) Tạm dừng hàng đợi -> (2) Xả sạch toàn bộ worker đang rảnh trong RAM (`flushWarmPool`) -> (3) Tráo thư mục/file credential sang profile mới -> (4) Re-warm lại worker mới -> (5) Gọi cập nhật lại bảng Quota (Phase 3).*

---

## 🛡️ PHASE 5: Seamless Termux DX (Shortcuts & PWA Auto-Boot) & LAN Security
- **Mục tiêu:** Trải nghiệm 1 chạm như App Native và bảo mật khi mở cổng Wi-Fi LAN.
- **Công việc cụ thể:**
  1. **One-Click Termux Installer (`setup-termux.sh`):** Chạy ở môi trường Termux gốc (tự kiểm tra cảnh báo nếu chạy nhầm trong Ubuntu) để thực hiện cùng lúc:
     - Cài đặt bộ 3 lệnh tắt dưới dạng file thực thi độc lập trong `$PREFIX/bin/` (nhanh hơn alias `.bashrc`):
       - `ubu`: Đăng nhập Ubuntu (`proot-distro login ubuntu --shared-tmp`).
       - `,web`: Kiểm tra nhanh Port/PID trong 1ms (tránh khởi động trùng proot), tự động nhảy vào dự án bật Pocket AGY Server (hỗ trợ cờ `--bg` chạy ngầm cho PWA).
       - `,agy`: Chạy thẳng Antigravity CLI trong Ubuntu từ màn hình Termux (truyền tham số `"$@"`).
     - Tự động bật `allow-external-apps = true` trong `~/.termux/termux.properties` để hỗ trợ Android Intent.
  2. **Safe PWA Instant Auto-Boot (`public/sw.js` & `lib/supervisor.js`):**
     - Tăng `CACHE_VERSION` lên `v1.2`. **TUYỆT ĐỐI bỏ qua (bypass)** mọi đường dẫn `/api/*`, `/events*`, `/health` và luồng SSE để không làm đứt kết nối chat.
     - Khi mở PWA mà server tắt, `sw.js` chặn lỗi mất mạng, hiện giao diện chờ đẹp mắt tự ping `/health` mỗi 500ms, thử gọi Intent tới `,web --bg` kèm **nút bấm dự phòng 1 chạm *"⚡ BẬT SERVER NGAY"*** (chống chính sách chặn tự động mở app của Chrome Android 15).
     - Thêm chế độ Deep-Sleep trong `lib/supervisor.js` (tự xả Warm Pool khi ẩn app lâu) và nút gạt `termux-wake-lock` trên UI (chỉ hiện khi `IS_TERMUX_ANDROID = true`).
  3. **LAN-Only PIN Lock & Pure SVG QR Code:**
     - Tạo màn hình khóa PIN 4-6 số + mã QR kết nối nhanh (vẽ bằng SVG thuần, không cài thư viện ngoài).
     - **Anti-Conflict với Test:** Mặc định **tự động bỏ qua khóa PIN với truy cập `127.0.0.1` (Localhost)** để người dùng mở trên chính điện thoại được tức thì và bộ test `tests/verify-e2e.js` vẫn đạt 100% Pass; chỉ bật tường PIN khi có máy khác truy cập qua địa chỉ mạng LAN Wi-Fi.
  4. **Modular Global i18n - Đa ngôn ngữ tải lười chuẩn quốc tế (`public/i18n.js` + `public/locales/*.json`):**
     - Thực hiện ở bước cuối cùng sau khi hoàn thiện toàn bộ UI của Phase 1–5 (dịch 1 lần duy nhất toàn bộ giao diện v1.1 & v1.2).
     - **Kiến trúc Lazy-Load Zero-Bloat:** Tách từng ngôn ngữ thành các file JSON siêu nhẹ (~1.5 KB/file) trong `public/locales/`: hỗ trợ sẵn **`en.json`** (Gốc quốc tế), **`vi.json`** (Tiếng Việt), **`zh.json`** (Trung Quốc), **`ja.json`** (Nhật Bản), **`es.json`** (Tây Ban Nha) và **`ru.json`** (Nga). Trình duyệt chỉ tải duy nhất 1 file đúng với ngôn ngữ người dùng (nén Gzip/ETag sẵn từ v1.1), không gây nặng máy khi mở rộng thêm hàng chục ngôn ngữ mới từ đóng góp của cộng đồng (PR).
     - **Smart Auto-Detect & Fallback:** Tự động nhận diện `navigator.language` (khớp mã nước nào tải nước đó, nước chưa hỗ trợ tự động fallback về `en.json`). Cho phép đổi nóng trực tiếp trong Settings ⚙️ (lưu `localStorage`) không cần reload trang. Nếu thiếu key dịch nào tự fallback an toàn sang Tiếng Anh để không bao giờ hiện mã lỗi thô lên UI.
     - **Anti-Conflict:** Chỉ áp dụng lên các nhãn `data-i18n` (tuyệt đối không chạm vào DOM tin nhắn chat và giữ nguyên toàn bộ ID/selector để `tests/verify-e2e.js` pass 100%). Bổ sung trang bìa `README.md` chuẩn song ngữ Anh-Việt để thu hút cộng đồng GitHub/Termux toàn cầu.
