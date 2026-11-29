// Copyright (c) 2026 Jhinh2k8 (Pocket AGY). Non-Commercial Use Only.
'use strict';

/**
 * Cầu nối dùng chung cho toàn bộ tích hợp Termux:API & IPC nội bộ:
 *   - clipboard.js
 *   - quick-notify.js & quick-notify-cli.js
 *   - task-notify.js & task-notify-cli.js
 *   - agent-coord-cli.js
 *
 * Hợp nhất các đoạn mã từng bị viết lặp 4 lần (resolve đường dẫn host ngoài proot,
 * spawn lệnh Termux có timeout/stdin/giới hạn RAM, làm sạch Markdown thẻ thông báo,
 * và gọi HTTP JSON nội bộ).
 */

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');

const TERMUX_BIN_DIR = '/data/data/com.termux/files/usr/bin';
const PROOT_UBUNTU_ROOTFS =
  '/data/data/com.termux/files/usr/var/lib/proot-distro/containers/ubuntu/rootfs';

const TERMUX_BINS = {
  node: `${TERMUX_BIN_DIR}/node`,
  notif: `${TERMUX_BIN_DIR}/termux-notification`,
  notifRemove: `${TERMUX_BIN_DIR}/termux-notification-remove`,
  vibrate: `${TERMUX_BIN_DIR}/termux-vibrate`,
  tts: `${TERMUX_BIN_DIR}/termux-tts-speak`,
  toast: `${TERMUX_BIN_DIR}/termux-toast`,
  openUrl: `${TERMUX_BIN_DIR}/termux-open-url`,
  clipGet: `${TERMUX_BIN_DIR}/termux-clipboard-get`,
  clipSet: `${TERMUX_BIN_DIR}/termux-clipboard-set`,
};

const binExistsCache = new Map(); // binPath -> { exists, checkedAt }
const BIN_CACHE_TTL_MS = 30 * 1000;

// [CARBON-CHECK: P1-env] Safe Desktop No-op Stub when running on PC
const { detectRuntimeEnvironment, IS_TERMUX_ANDROID, IS_DESKTOP_PC } = require('./preflight-check');
function isDesktopNoopMode(binPath = '') {
  if (typeof binPath === 'string' && binPath.startsWith('/tmp/')) return false;
  if (process.env.POCKET_AGY_TERMUX_BIN_DIR) return false;
  return detectRuntimeEnvironment().isDesktopPc;
}

function hasTermuxBin(binPath) {
  if (isDesktopNoopMode(binPath)) return false;
  if (!binPath || typeof binPath !== 'string') return false;
  // Không cache đường dẫn mock tạm thời trong /tmp để E2E test tạo/xóa linh hoạt
  if (binPath.startsWith('/tmp/')) {
    return fs.existsSync(binPath);
  }
  const now = Date.now();
  const hit = binExistsCache.get(binPath);
  if (hit && now - hit.checkedAt < BIN_CACHE_TTL_MS) {
    return hit.exists;
  }
  const exists = fs.existsSync(binPath);
  binExistsCache.set(binPath, { exists, checkedAt: now });
  return exists;
}

function buildTermuxEnv(baseEnv = process.env) {
  const curPath = baseEnv.PATH || '/usr/local/bin:/usr/bin:/bin';
  const nextPath = curPath.includes(TERMUX_BIN_DIR)
    ? curPath
    : `${TERMUX_BIN_DIR}:${curPath}`;
  return {
    ...baseEnv,
    PATH: nextPath,
  };
}

/**
 * Trả về cặp { hostNode, hostScript } nhìn thấy được từ cả ngoài Termux gốc
 * (Android BroadcastReceiver khi bấm nút trên thông báo) lẫn bên trong Ubuntu proot.
 */
function resolveHostCliTarget(localScriptPath) {
  const absLocal = path.resolve(localScriptPath);
  const hostNode = hasTermuxBin(TERMUX_BINS.node) ? TERMUX_BINS.node : process.execPath;
  const candidateHostScript = path.join(PROOT_UBUNTU_ROOTFS, absLocal.replace(/^\/+/, ''));
  const hostScript = fs.existsSync(candidateHostScript) ? candidateHostScript : absLocal;
  return { hostNode, hostScript };
}

/**
 * Thực thi tiến trình Termux:API an toàn (không dùng shell, chống lỗi cờ '-', tự hủy khi timeout).
 */
function execTermuxBin(
  binPath,
  args = [],
  {
    stdinText = null,
    collectStdout = false,
    maxStdoutBytes = 2 * 1024 * 1024,
    timeoutMs = 10000,
    ignoreOutput = false,
  } = {}
) {
  return new Promise((resolve) => {
    if (!hasTermuxBin(binPath)) {
      resolve({
        ok: false,
        available: false,
        timedOut: false,
        oversize: false,
        code: 127,
        stdout: '',
        stderr: '',
        error: `Không tìm thấy ${binPath}`,
      });
      return;
    }

    const useStdin = typeof stdinText === 'string';
    let settled = false;
    let totalStdout = 0;
    const outChunks = [];
    let stderrStr = '';

    let child;
    try {
      child = spawn(binPath, args, {
        env: buildTermuxEnv(),
        shell: false,
        stdio: [
          useStdin ? 'pipe' : 'ignore',
          collectStdout ? 'pipe' : 'ignore',
          ignoreOutput ? 'ignore' : 'pipe',
        ],
      });
    } catch (err) {
      resolve({
        ok: false,
        available: true,
        timedOut: false,
        oversize: false,
        code: 1,
        stdout: '',
        stderr: '',
        error: err.message,
      });
      return;
    }

    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res);
    };

    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {}
      finish({
        ok: false,
        available: true,
        timedOut: true,
        oversize: false,
        code: -1,
        stdout: '',
        stderr: stderrStr.trim(),
        error: `Timeout khi gọi ${path.basename(binPath)}`,
      });
    }, timeoutMs);
    timer.unref();

    if (useStdin && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(stdinText, 'utf8');
    }

    if (collectStdout && child.stdout) {
      child.stdout.on('data', (chunk) => {
        totalStdout += chunk.length;
        if (totalStdout > maxStdoutBytes) {
          try {
            child.kill('SIGKILL');
          } catch {}
          finish({
            ok: false,
            available: true,
            timedOut: false,
            oversize: true,
            code: -2,
            stdout: '',
            stderr: stderrStr.trim(),
            error: 'Dữ liệu đầu ra vượt quá giới hạn an toàn.',
          });
          return;
        }
        outChunks.push(chunk);
      });
    }

    if (!ignoreOutput && child.stderr) {
      child.stderr.on('data', (chunk) => {
        if (stderrStr.length < 4096) {
          stderrStr += chunk.toString('utf8');
        }
      });
    }

    child.on('error', (err) => {
      finish({
        ok: false,
        available: true,
        timedOut: false,
        oversize: false,
        code: 1,
        stdout: '',
        stderr: stderrStr.trim(),
        error: err.message,
      });
    });

    child.on('close', (code) => {
      const exitCode = code ?? 0;
      const stdout = collectStdout && outChunks.length > 0 ? Buffer.concat(outChunks).toString('utf8') : '';
      finish({
        ok: exitCode === 0,
        available: true,
        timedOut: false,
        oversize: false,
        code: exitCode,
        stdout,
        stderr: stderrStr.trim(),
        error: exitCode === 0 ? '' : (stderrStr.trim() || `${path.basename(binPath)} thoát với mã ${exitCode}`),
      });
    });
  });
}

function sanitizeSingleLine(str, maxChars = 80) {
  const clean = String(str || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars - 1).trimEnd()}…`;
}

/**
 * Rút gọn Markdown để hiển thị dễ đọc trên thẻ thông báo Android
 * (chống lỗi cờ '-' ở đầu chuỗi khi đi qua getopts của termux-notification).
 */
function formatMarkdownForAndroidCard(
  mdText,
  {
    maxChars = 340,
    emptyFallback = '(Hoàn tất không có nội dung văn bản)',
    overflowSuffix = '',
  } = {}
) {
  let txt = String(mdText || '').trim();
  if (!txt) return emptyFallback;

  txt = txt.replace(/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g, (_, lang, code) => {
    const firstLine =
      String(code || '')
        .trim()
        .split('\n')
        .find((l) => l.trim()) || '';
    const tag = lang ? `[Code ${lang}]` : '[Code]';
    return `${tag} ${sanitizeSingleLine(firstLine, 60)}`;
  });

  txt = txt.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
  txt = txt.replace(/^#{1,6}\s+/gm, '▸ ');
  txt = txt.replace(/\*\*([^*]+)\*\*/g, '$1');
  txt = txt.replace(/`([^`]+)`/g, '$1');
  txt = txt.replace(/^\s*[-*]\s+/gm, '• ');
  txt = txt.replace(/\n{3,}/g, '\n\n').trim();

  if (txt.startsWith('-')) {
    txt = `• ${txt.slice(1).trimStart()}`;
  }

  if (txt.length <= maxChars) return txt;
  return `${txt.slice(0, maxChars).trimEnd()}…${overflowSuffix}`;
}

function makeDoneNotifId(tabId) {
  const clean = String(tabId || 'main').replace(/[^a-zA-Z0-9_]/g, '_').slice(0, 36);
  return `pocket_agy_done_${clean || 'main'}`;
}

/**
 * Gọi HTTP JSON nội bộ tới Pocket AGY Server (dùng chung cho mọi script CLI phụ trợ).
 */
function requestLocalJson(
  method,
  reqPath,
  bodyObj = null,
  { host = '127.0.0.1', port = 3000, timeoutMs = 10000 } = {}
) {
  return new Promise((resolve, reject) => {
    const payload = bodyObj !== null && bodyObj !== undefined
      ? Buffer.from(JSON.stringify(bodyObj), 'utf8')
      : null;

    const req = http.request(
      {
        hostname: host,
        port: Number(port) || 3000,
        path: reqPath,
        method,
        headers: {
          Accept: 'application/json',
          ...(payload
            ? {
                'Content-Type': 'application/json; charset=utf-8',
                'Content-Length': payload.length,
              }
            : {}),
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let data = null;
          try {
            data = raw ? JSON.parse(raw) : {};
          } catch {
            data = { raw };
          }
          resolve({ statusCode: res.statusCode || 0, data, raw });
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error('Quá thời gian kết nối tới Pocket AGY Server'));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

module.exports = {
  IS_TERMUX_ANDROID,
  IS_DESKTOP_PC,
  isDesktopNoopMode,
  TERMUX_BIN_DIR,
  TERMUX_BINS,
  hasTermuxBin,
  buildTermuxEnv,
  resolveHostCliTarget,
  execTermuxBin,
  sanitizeSingleLine,
  formatMarkdownForAndroidCard,
  makeDoneNotifId,
  requestLocalJson,
};
