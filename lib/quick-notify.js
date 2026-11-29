const { isDesktopNoopMode } = require('./termux-bridge');
// Copyright (c) 2026 Jhinh2k8 (Pocket AGY). Non-Commercial Use Only.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { readJsonSafeSync } = require('./storage');
const { TERMUX_BINS, hasTermuxBin } = require('./termux-bridge');

const CLI_SCRIPT_PATH = path.join(__dirname, 'quick-notify-cli.js');

function createQuickNotifyManager({ dataDir, host = '127.0.0.1', port = 3000 }) {
  const stateFile = path.join(dataDir, 'quick-notify-state.json');
  let cachedState = null;
  let cachedMtimeMs = -1;

  function isAvailable() {
    return hasTermuxBin(TERMUX_BINS.notif);
  }

  function readCachedState() {
    try {
      const st = fs.statSync(stateFile);
      if (cachedState && st.mtimeMs === cachedMtimeMs) {
        return cachedState;
      }
      cachedState = readJsonSafeSync(stateFile, {});
      cachedMtimeMs = st.mtimeMs;
      return cachedState;
    } catch {
      cachedState = {};
      cachedMtimeMs = -1;
      return cachedState;
    }
  }

  function getStatus() {
    const saved = readCachedState();
    return {
      // [CARBON-CHECK: P1-env]
      isDesktopPc: isDesktopNoopMode(),
      available: isAvailable(),
      enabled: Boolean(saved && saved.enabled),
      running: Boolean(saved && saved.running),
      quickTabId: typeof saved?.quickTabId === 'string' ? saved.quickTabId : '',
      lastPrompt: typeof saved?.lastPrompt === 'string' ? saved.lastPrompt : '',
      lastReplyPreview: typeof saved?.lastReplyPreview === 'string' ? saved.lastReplyPreview : '',
      updatedAt: Number(saved?.updatedAt) || 0,
    };
  }

  function invokeCliAction(action) {
    return new Promise((resolve, reject) => {
      if (!isAvailable()) {
        reject(
          Object.assign(
            new Error('Chưa cài đặt gói termux-api trên Termux gốc (pkg install termux-api).'),
            { statusCode: 400 }
          )
        );
        return;
      }

      const child = spawn(process.execPath, [CLI_SCRIPT_PATH, action], {
        env: {
          ...process.env,
          HOST: String(host),
          PORT: String(port),
          POCKET_AGY_DATA_DIR: dataDir,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {}
        reject(new Error('Quá thời gian gọi Termux:API Notification.'));
      }, 14000);
      timer.unref();

      child.stdout.on('data', (c) => {
        stdout += c.toString('utf8');
      });
      child.stderr.on('data', (c) => {
        stderr += c.toString('utf8');
      });

      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });

      child.on('close', (code) => {
        clearTimeout(timer);
        cachedMtimeMs = -1;
        try {
          const parsed = JSON.parse(stdout.trim());
          if (!parsed.ok && code !== 0) {
            reject(new Error(parsed.error || stderr.trim() || 'Không thể hiển thị thanh thông báo.'));
            return;
          }
          resolve(parsed);
        } catch {
          if (code !== 0) {
            reject(new Error(stderr.trim() || `Mã thoát ${code}`));
            return;
          }
          resolve({ ok: true, ...getStatus() });
        }
      });
    });
  }

  async function setEnabled(enable) {
    return invokeCliAction(enable ? 'open' : 'close');
  }

  return {
    isAvailable,
    getStatus,
    setEnabled,
  };
}

module.exports = {
  createQuickNotifyManager,
};
