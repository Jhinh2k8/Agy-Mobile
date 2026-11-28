#!/usr/bin/env node
// Copyright (c) 2026 Jhinh2k8 (Pocket AGY). Non-Commercial Use Only.
'use strict';

/**
 * Trình xử lý các nút bấm Action Buttons trên thông báo hoàn thành tác vụ:
 *   - continue <tabId> [--port N]
 *   - retry    <tabId> [--port N]
 *   - reply    <tabId> [--port N] <replyText...>
 *   - stop     <tabId> [--port N]
 *   - open     <tabId> [--port N]
 */

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const {
  TERMUX_BINS,
  buildTermuxEnv,
  resolveHostCliTarget,
  execTermuxBin,
  makeDoneNotifId,
  requestLocalJson,
} = require('./termux-bridge');

const { hostNode: HOST_NODE, hostScript: HOST_SCRIPT } = resolveHostCliTarget(__filename);
const DATA_DIR = path.resolve(process.env.POCKET_AGY_DATA_DIR || path.join(__dirname, '..', 'data'));
const LAST_TASKS_FILE = path.join(DATA_DIR, 'task-notify-last.json');

function readLastTask(tabId) {
  try {
    if (!fs.existsSync(LAST_TASKS_FILE)) return null;
    const all = JSON.parse(fs.readFileSync(LAST_TASKS_FILE, 'utf8'));
    return all && typeof all === 'object' ? all[tabId] || null : null;
  } catch {
    return null;
  }
}

function parseCliArgs(argv) {
  const action = (argv[2] || '').trim();
  const tabId = (argv[3] || '').trim();
  let port = Number(process.env.PORT) || 3000;
  const rest = argv.slice(4);
  if (rest[0] === '--port' && rest[1]) {
    const parsedPort = Number(rest[1]);
    if (parsedPort > 0 && parsedPort < 65536) {
      port = parsedPort;
    }
    rest.splice(0, 2);
  }
  return { action, tabId, port, extraArgs: rest };
}

function runChatTurnInBackground({ port, tabId, prompt }) {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(
      JSON.stringify({
        tabId,
        prompt,
        fromNotificationAction: true,
      }),
      'utf8'
    );
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/api/chat',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': payload.length,
        },
      },
      (res) => {
        if (res.statusCode !== 200) {
          const errChunks = [];
          res.on('data', (c) => errChunks.push(c));
          res.on('end', () => {
            const raw = Buffer.concat(errChunks).toString('utf8');
            let msg = `HTTP ${res.statusCode}`;
            try {
              const j = JSON.parse(raw);
              if (j && j.error) msg = j.error;
            } catch {}
            reject(new Error(msg));
          });
          return;
        }
        res.resume();
        res.on('end', () => resolve());
        res.on('error', reject);
      }
    );
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

async function handleWorkerSend({ port, tabId, base64Prompt }) {
  let prompt = '';
  try {
    prompt = Buffer.from(base64Prompt || '', 'base64').toString('utf8').trim();
  } catch {}
  if (!prompt || !tabId) return;

  const notifId = makeDoneNotifId(tabId);
  const lastMeta = readLastTask(tabId);
  const tabTitle = (lastMeta && lastMeta.tabTitle) || 'Pocket AGY';
  const portFlag = port !== 3000 ? ` --port ${port}` : '';
  const openUrl = `http://localhost:${port}/?tab=${encodeURIComponent(tabId)}`;

  await execTermuxBin(
    TERMUX_BINS.notif,
    [
      '--id', notifId,
      '--ongoing',
      '--alert-once',
      '--priority', 'low',
      '--title', `⏳ Đang chạy tiếp · ${tabTitle.slice(0, 38)}`,
      '--content', `💬 ${prompt.replace(/\s+/g, ' ').slice(0, 110)}\nĐang xử lý ngầm, sẽ báo lại ngay khi xong...`,
      '--action', `${TERMUX_BINS.openUrl} ${openUrl}`,
      '--button1', '⏹ Dừng lệnh',
      '--button1-action', `${HOST_NODE} ${HOST_SCRIPT} stop ${tabId}${portFlag}`,
      '--button2', '🌐 Mở Tab',
      '--button2-action', `${HOST_NODE} ${HOST_SCRIPT} open ${tabId}${portFlag}`,
    ],
    { timeoutMs: 8000, ignoreOutput: true }
  );

  try {
    await runChatTurnInBackground({ port, tabId, prompt });
  } catch (err) {
    const friendly = /ECONNREFUSED/i.test(err.message || '')
      ? 'Server Pocket AGY đang tắt. Hãy bật lại ,web trên Termux!'
      : err.message || 'Không gửi được yêu cầu';
    await execTermuxBin(
      TERMUX_BINS.notif,
      [
        '--id', notifId,
        '--priority', 'high',
        '--title', `⚠️ Không chạy tiếp được · ${tabTitle.slice(0, 34)}`,
        '--content', `❌ ${friendly}`,
        '--action', `${TERMUX_BINS.openUrl} ${openUrl}`,
      ],
      { timeoutMs: 8000, ignoreOutput: true }
    );
  }
}

async function main() {
  const { action, tabId, port, extraArgs } = parseCliArgs(process.argv);
  if (!action || !tabId) return;

  const notifId = makeDoneNotifId(tabId);
  const openUrl = `http://localhost:${port}/?tab=${encodeURIComponent(tabId)}`;

  if (action === 'open') {
    await execTermuxBin(TERMUX_BINS.notifRemove, [notifId], { timeoutMs: 4000, ignoreOutput: true });
    await execTermuxBin(TERMUX_BINS.openUrl, [openUrl], { timeoutMs: 5000, ignoreOutput: true });
    return;
  }

  if (action === 'stop') {
    await requestLocalJson('POST', '/api/stop', { tabId }, { port }).catch(() => {});
    await execTermuxBin(TERMUX_BINS.notifRemove, [notifId], { timeoutMs: 4000, ignoreOutput: true });
    await execTermuxBin(TERMUX_BINS.toast, ['-s', '⏹ Đã dừng lượt chạy trên Pocket AGY'], { timeoutMs: 4000, ignoreOutput: true });
    return;
  }

  if (action === 'worker-send') {
    await handleWorkerSend({ port, tabId, base64Prompt: extraArgs[0] || '' });
    return;
  }

  let promptToSend = '';
  if (action === 'continue') {
    promptToSend = 'Tiếp tục thực hiện bước tiếp theo.';
  } else if (action === 'retry') {
    const saved = readLastTask(tabId);
    promptToSend = (saved && saved.lastPrompt) || 'Hãy kiểm tra lỗi vừa rồi và thử lại.';
  } else if (action === 'reply') {
    promptToSend = extraArgs.join(' ').trim();
    if (!promptToSend) {
      await execTermuxBin(TERMUX_BINS.toast, ['-s', '⚠️ Bạn chưa nhập nội dung phản hồi!'], { timeoutMs: 4000, ignoreOutput: true });
      return;
    }
  } else {
    return;
  }

  const b64 = Buffer.from(promptToSend, 'utf8').toString('base64');
  const args = [path.resolve(__filename), 'worker-send', tabId];
  if (port !== 3000) args.push('--port', String(port));
  args.push(b64);

  const worker = spawn(process.execPath, args, {
    env: buildTermuxEnv(),
    detached: true,
    stdio: 'ignore',
  });
  worker.unref();
}

main().catch(() => {
  process.exitCode = 1;
});
