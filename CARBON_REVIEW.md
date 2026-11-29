# CARBON REVIEW & HANDOFF INDEX

Quick index for gemini-4-carbon to review all manual changes since v1.1 without full-repo scans.

## 1. Fast Lookup Commands
- Find all code anchors: `rg -n "CARBON-CHECK" lib/ server.js public/ tests/`
- Full diff since pre-v1.1.1 (`4ed38f1`): `git --no-pager diff 4ed38f1..HEAD -- lib/ server.js`
- Commit `66e6140` (tag `v1.1.1`): `git --no-pager show 66e6140`
- Commit `4f4d61e` (tag `v1.1.2`): `git --no-pager show 4f4d61e`

## 2. Completed Changes (100% Pass verify-e2e.js)
- **v1.1.1 (`66e6140`)**: Added `lib/free-tgpt.js` (6 zero-key chat models + 2 safe tool agents without shell access + tab context memory + Braille spinner/tool line parser); integrated with `server.js`, `lib/model-tier.js`, `lib/subagents-store.js`.
- **v1.1.2 (`4f4d61e`)**: Routed `/btw` side-questions in `server.js` to `freeTgpt.spawnBtwProcess` (with live RAM progress from `lib/btw-helper.js`) when `!process.env.POCKET_AGY_BIN`.
- **v1.1.2-patch (4 fixes)**:
  1. `[v1.1.2-fix1]` (`lib/free-tgpt.js`): Bound `turnRecord.cancelExecution` after `spawn` so Stop button kills `tgpt` (`SIGTERM` -> `SIGKILL`).
  2. `[v1.1.2-fix2]` (`server.js`): Guarded `rewarmWorkerForSlot` with `if (freeTgpt.isFreeModel(model)) return false;` to prevent spawning unused AGY warm workers.
  3. `[v1.1.2-fix3]` (`lib/free-tgpt.js`): Skipped duplicate tab history fetch when `isSubagentTurn` is true, and stripped current user prompt via both `displayPrompt` and `cleanPrompt`.
  4. `[v1.1.2-fix4]` (`lib/free-tgpt.js`): Added 120s `idleTimer` to auto-terminate hung free provider sockets.

## 3. v1.2 Phases Log
- **Phase 1 (Gemini 4 Migration & Cross-Platform Detector)**:
  - `[CARBON-CHECK: P1-env]` (`lib/preflight-check.js`, `lib/termux-bridge.js`, `lib/task-notify.js`, `lib/quick-notify.js`, `public/app.js`): Added `detectRuntimeEnvironment()` (`IS_TERMUX_ANDROID` vs `IS_DESKTOP_PC`), safe no-op stub in `termux-bridge.js`, and auto-hide Termux buttons on Desktop PC.
  - `[CARBON-CHECK: P1-models]` (`lib/model-tier.js`, `public/app.js`, `public/index.html`): Set `gemini-4-hydrogen` as default Antigravity Light tier, added `gemini-4-carbon`/`neon`/`argon` Heavy families, preserved `gemini-3.8-flash` for GGAI Dual-Engine.
- **Phase 2 (Dynamic RAM/Swap Scanner & Anti-Conflict Soft-Throttling)**: Anchors `[CARBON-CHECK: P2-ram-scanner]`, `[CARBON-CHECK: P2-dynamic-slots]`, `[CARBON-CHECK: P2-warm-guard]`, `[CARBON-CHECK: P2-soft-throttle]`, `[CARBON-CHECK: P2-api]`, `[CARBON-CHECK: P2-ui]`.
- **Phase 3 (Event-Driven Quota Tracker & Live Countdown)**: Anchors `[CARBON-CHECK: P3-quota-tracker]`, `[CARBON-CHECK: P3-quota-manager]`, `[CARBON-CHECK: P3-event-sync]`, `[CARBON-CHECK: P3-api]`, `[CARBON-CHECK: P3-ui]`.
- **Phase 4 (Web OAuth Login & 5-Step Atomic Multi-Account Hot-Swap)**: Anchors `[CARBON-CHECK: P4-account-manager]`, `[CARBON-CHECK: P4-hot-swap]`, `[CARBON-CHECK: P4-oauth-sse]`, `[CARBON-CHECK: P4-server-init]`, `[CARBON-CHECK: P4-api]`, `[CARBON-CHECK: P4-ui]`.
- **Phase 5 (One-Touch Setup, Safe PWA Auto-Boot, LAN PIN + Pure SVG QR & 6-Lang Modular i18n)**:
  - `[CARBON-CHECK: P5-setup-termux]` (`setup-termux.sh`): Installs `ubu`, `,web` (<1ms Port 3000 check + `--bg`), `,agy` into `$PREFIX/bin/` & enables `allow-external-apps = true`.
  - `[CARBON-CHECK: P5-sw-guard]`, `[CARBON-CHECK: P5-deep-sleep]`, `[CARBON-CHECK: P5-wakelock-api]`, `[CARBON-CHECK: P5-pwa-autoboot]`, `[CARBON-CHECK: P5-wakelock-ui]`: Upgraded `public/sw.js` to `v1.2` (bypasses `/api/*`, `/events*`, `/health`, SSE), 30m Deep-Sleep warm-pool flush, Wake-Lock toggle & 1-Tap PWA Auto-Boot banner.
  - `[CARBON-CHECK: P5-lan-security]`, `[CARBON-CHECK: P5-lan-init]`, `[CARBON-CHECK: P5-lan-api]`, `[CARBON-CHECK: P5-lan-ui]` (`lib/lan-security.js`, `server.js`, `public/`): LAN-Only PIN Lock (bypasses `127.0.0.1`, 5-try 5m lockout) & zero-dependency ISO Pure `<svg>` QR Code generator.
  - `[CARBON-CHECK: P5-i18n]`, `[CARBON-CHECK: P5-i18n-routes]` (`public/i18n.js`, `public/locales/{vi,en,zh,ja,es,ru}.json`, `README.md`): Lazy-loaded 6-language i18n & bilingual README.
