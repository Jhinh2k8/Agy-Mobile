# Pocket AGY v1.2 — AI Architecture & Function Map (AGENTS.md)

Tài liệu chỉ dẫn tự động cho AI Agent (Carbon / Sonnet / Antigravity). **Đọc kỹ bản đồ hàm dưới đây để tái sử dụng hàm có sẵn (YAGNI), tuyệt đối không viết lại hàm trùng lặp.**

## 1. Sơ đồ Kiến trúc & Luồng Yêu cầu (Request Flow)

    [Client / Mobile PWA]
       |
       v
    [server.js: HTTP Router]
       |-- 1. Static / i18n      : /i18n.js, /locales/(vi|en|zh|ja|es|ru).json
       |-- 2. LAN PIN Guard      : lanSecurity.getStatus(req).authenticated (CHẶN ĐẦU ROUTER!)
       |-- 3. Deep-Sleep Tracker : lastActivityTs (CHỈ cập nhật khi method !== GET/HEAD)
       |
       |-- /api/chat & /api/btw -+- Model thường -> [lib/agy-runner.js] + [lib/exec-registry.js]
       |                         +- Model free/* -> [lib/free-tgpt.js] (effectivePromptForAgy ưu tiên số 1)
       |
       |-- /api/quota(/stream)   -> [lib/quota-tracker.js]   (Event-driven + Live SSE Push)
       |-- /api/accounts(/*)     -> [lib/account-manager.js] (5-step Atomic Hot-Swap + OAuth SSE)
       |-- /api/system/hardware  -> [lib/model-tier.js]      (6-tier RAM/Swap Auto-Scaler)
       +-- /api/system/wakelock  -> [lib/termux-bridge.js]   (Noop trên Desktop PC)

## 2. Bản đồ Hàm Nội bộ (`lib/*.js`) — Bắt buộc Tái sử dụng

| Module | Các hàm / thuộc tính đã có sẵn (Exported API) | Ghi chú quan trọng khi gọi |
| :--- | :--- | :--- |
| `lib/storage.js` | `writeJsonAtomic(file, data)`, `readJsonSafe(file, fallback)`, `ensureDirSync(dir)`, `safePath(base, target)` | **Luôn dùng `writeJsonAtomic`** khi lưu file `.json` để tránh hỏng file khi mất điện/kill app. |
| `lib/model-tier.js` | `getModelTier(modelId, effort)`, `resolveHardwareProfile({ overrideMode })`, `scanSystemMemory()`, `isTestMockMode()`, `HARDWARE_PROFILES` | Dùng **`isTestMockMode()`** để nhận diện môi trường test (không kiểm tra thô `process.env.POCKET_AGY_BIN`). |
| `lib/exec-registry.js` | `setSlotLimits({ heavy, light })`, `maxTotalSlots` (dynamic getter), `slotSnapshot()`, `activeTurnCount()`, `isTabBusy(tabId)`, `beginSetup`, `admitBtw` | `reg.maxTotalSlots` là **getter động**; không gán đè thành giá trị tĩnh. |
| `lib/agy-runner.js` | `setWarmPoolLimits({ enabled, perTier, total })`, `flushIdleWarmWorkers(reason)`, `findReusableWorker(cfg)`, `reserveWarmWorkerSlot(tier)`, `destroyMatchingIdleWorkers` | Khi giảm `perTier`/`total`, hàm đã tự dọn bớt idle worker cũ. |
| `lib/quota-tracker.js` | `refreshQuota({ reason, force })`, `getState()`, `subscribe(fn)` (SSE), `isRefreshing()`, `parseQuotaUsageOutput(raw)`, `parseResetTimestamp(str)` | `agy -p /usage` ở chế độ pipe **không in chữ `Quota:`** và có thể trả `disabled` (map thành `remainingPct: null`). |
| `lib/account-manager.js` | `hotSwapAccount({ targetProfileId, agyRunner, quotaTracker, execRegistry })`, `createProfile({ label })`, `startOAuthLogin(...)`, `submitOAuthCallback({ codeOrUrl, serverPort })`, `subscribeOAuth(fn)`, `CRED_FILES` | Swap sang profile rỗng phải xóa `CRED_FILES` cũ trong `~/.gemini/` chống nhiễm chéo token. Chặn swap khi `activeTurnCount() > 0`. |
| `lib/lan-security.js` | `getStatus(req)`, `setPin({ enabled, pin })`, `verifyPin(req, pin)`, `setPort(port)`, `generateQrSvg(text)`, `isLocalAddress(ip)` | QR SVG chuẩn ISO/IEC 18004 Version 3-L (quiet zone 4, Format Info MSB->LSB, giữ Dark Module `(21,8)`). |
| `lib/free-tgpt.js` | `isFreeModel(model)`, `runFreeTgptTurn({ turnRecord, prompt, ... })`, `spawnBtwProcess(...)` | Chỉ gọi `resetIdle()` khi có text thực (bỏ qua khung Braille spinner `Loading...`). |
| `lib/preflight-check.js` | `runPreflightSyntaxCheck()`, `detectRuntimeEnvironment()` | Trả về `{ isTermux, isProotUbuntu, isDesktopPc }`. |
| `lib/termux-bridge.js` | `isDesktopNoopMode()`, `runTermuxCommand(...)`, `isTermuxAvailable()` | Trên Desktop PC (`isDesktopNoopMode() === true`), mọi lệnh Termux tự chuyển sang no-op. |

## 3. Công cụ & Lệnh tắt trên Máy (`Ubuntu / Termux`)

- `npm run test:guards` : Chạy siêu tốc **10 chốt chặn bảo mật & kiến trúc** (`tests/guardrails.test.js`, ~0.3s).
- `atest` (hoặc `npm test`) : Chạy trọn bộ **`preflight` + `10 guardrails` + `verify-e2e.js`**.
- `,quota` / `,quota -f` : Xem nhanh bể Quota từ terminal (`-f` để ép đồng bộ mới từ `agy -p /usage`).
- `,env` / `,env doctor` / `,env remove <tên>` : Kiểm tra repo, plugin (`agy-fast`, `rtk`), binary đã cài trong `/root`.
- `,web` / `,web --bg` / `,web --stop` : Bật/tắt server Pocket AGY.
- `,agy` : Gọi nhanh CLI `/root/.local/bin/agy`.
- `,help` : In bảng tra nhanh toàn bộ lệnh tắt trên terminal.

## 4. Quy tắc Bắt buộc cho AI khi Sửa Code (Guardrail Rules)

1. **Bảo toàn Tag (49/49 tag):** Giữ nguyên toàn bộ comment `[CARBON-CHECK: ...]` hiện có trên toàn dự án:
   - Phân bổ: `server.js` (12 tag), `lib/*.js` (22 tag — trong đó 3 tag tách từ `server.js` sang `lib/handlers-btw.js`, `lib/handlers-chat.js`, `lib/worker-lifecycle.js`), `public/*` (15 tag: `index.html` 7, `app.js` 6, `sw.js` 1, `i18n.js` 1).
   - **Kiến trúc Module hóa hiện tại:**
     - **Backend:** `server.js` điều phối qua `sharedCtx` tới 6 module: `lib/turn-stream.js`, `lib/worker-lifecycle.js`, `lib/handlers-models-subagents.js`, `lib/handlers-tabs.js`, `lib/handlers-chat.js`, `lib/handlers-btw.js`. Ghi JSON đồng bộ dùng chung `writeJsonAtomicSync` từ `lib/storage.js`.
     - **Frontend:** `public/app.js` kết nối qua `window.__POCKET_AGY_MODULES` tới 7 module: `public/app-markdown.js`, `public/app-thinking.js`, `public/app-tabs.js`, `public/app-models-subagents.js`, `public/app-stream.js`, `public/app-btw.js`, `public/app-pwa.js` (đã đồng bộ trong `public/index.html`, `public/sw.js` `PRECACHE_ASSETS` và whitelist `/^\/app-[a-z0-9-]+\.js$/` tại `server.js`).
2. **Luật DOM ID (`verify-e2e.js`):** Mọi lời gọi `document.getElementById('xyz')` trong `public/app.js` **bắt buộc** phải có thẻ `id="xyz"` tĩnh trong `public/index.html` (nếu tạo phần tử động bằng `document.createElement`, hãy giữ tham chiếu trong biến cục bộ thay vì gọi `getElementById`).
3. **Không dùng `intent:...com.termux` trong HTML:** Chrome Android sẽ đá người dùng sang Google Play Store.
4. **Luật Kiểm thử:** Sau khi sửa bất kỳ file nào, chạy `npm run test:guards` để kiểm tra nhanh và chạy **`atest`** xanh 100% trước khi kết thúc task. Tuyệt đối không xóa hoặc làm yếu các chốt trong `tests/guardrails.test.js`.
