'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { readJsonSafeSync } = require('./storage');

const TERMUX_NOTIF_BIN = '/data/data/com.termux/files/usr/bin/termux-notification';
const CLI_SCRIPT_PATH = path.join(__dirname, 'quick-notify-cli.js');

function createQuickNotifyManager({ dataDir, host = '127.0.0.1', port = 3000 }) {
  const stateFile = path.join(dataDir, 'quick-notify-state.json');

  function isAvailable() {
    return fs.existsSync(TERMUX_NOTIF_BIN);
  }

  function getStatus() {
    const saved = readJsonSafeSync(stateFile, {});
    return {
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
