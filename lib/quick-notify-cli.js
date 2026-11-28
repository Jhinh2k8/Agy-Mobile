#!/usr/bin/env node
// Copyright (c) 2026 Jhinh2k8 (Pocket AGY). Non-Commercial Use Only.
'use strict';

/**
 * Trình điều khiển Thanh Thông Báo Giao Lệnh Nhanh (Termux:API Direct Reply -> Pocket AGY).
 * Hỗ trợ chạy trực tiếp từ cả Termux gốc (dash -c khi bấm nút trên thông báo) lẫn trong Ubuntu proot.
 */

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { StringDecoder } = require('node:string_decoder');
const {
  TERMUX_BINS,
  hasTermuxBin,
  buildTermuxEnv,
  resolveHostCliTarget,
  execTermuxBin,
  sanitizeSingleLine,
  formatMarkdownForAndroidCard,
  requestLocalJson,
} = require('./termux-bridge');

const NOTIF_ID = 'pocket_agy_quick';
const QUICK_TAB_TITLE = '⚡ Lệnh nhanh';

const { hostNode: HOST_NODE, hostScript: HOST_SCRIPT } = resolveHostCliTarget(__filename);
const DATA_DIR = path.resolve(process.env.POCKET_AGY_DATA_DIR || path.join(__dirname, '..', 'data'));
const STATE_FILE = path.join(DATA_DIR, 'quick-notify-state.json');

const SERVER_HOST = process.env.HOST || '127.0.0.1';
const SERVER_PORT = Number(process.env.PORT) || 3000;
const WEB_URL = `http://${SERVER_HOST}:${SERVER_PORT}/`;

function readState() {
  try {
    if (!fs.existsSync(STATE_FILE)) {
      return {
        enabled: false,
        running: false,
        quickTabId: '',
        activeTurnId: '',
        lastPrompt: '',
        lastReplyPreview: '',
        updatedAt: 0,
      };
    }
    const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    return {
      enabled: Boolean(parsed.enabled),
      running: Boolean(parsed.running),
      quickTabId: typeof parsed.quickTabId === 'string' ? parsed.quickTabId : '',
      activeTurnId: typeof parsed.activeTurnId === 'string' ? parsed.activeTurnId : '',
      lastPrompt: typeof parsed.lastPrompt === 'string' ? parsed.lastPrompt : '',
      lastReplyPreview: typeof parsed.lastReplyPreview === 'string' ? parsed.lastReplyPreview : '',
      updatedAt: Number(parsed.updatedAt) || 0,
    };
  } catch {
    return {
      enabled: false,
      running: false,
      quickTabId: '',
      activeTurnId: '',
      lastPrompt: '',
      lastReplyPreview: '',
      updatedAt: 0,
    };
  }
}

function writeState(patch) {
  const next = {
    ...readState(),
    ...patch,
    updatedAt: Date.now(),
  };
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${STATE_FILE}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
  fs.renameSync(tmp, STATE_FILE);
  return next;
}

function buildActionCmd(subcommand, withDirectReply = false) {
  const suffix = withDirectReply ? ' $REPLY' : '';
  return `${HOST_NODE} ${HOST_SCRIPT} ${subcommand}${suffix}`;
}

function showIdleNotification({ title, content }) {
  const safeTitle = title || '⚡ Pocket AGY · Sẵn sàng';
  let safeContent = content || 'Bấm [⚡ Giao lệnh] bên dưới để nhập nhanh từ bất kỳ màn hình nào.';
  if (safeContent.startsWith('-')) {
    safeContent = `• ${safeContent.slice(1).trimStart()}`;
  }

  return execTermuxBin(
    TERMUX_BINS.notif,
    [
      '--id', NOTIF_ID,
      '--ongoing',
      '--alert-once',
      '--priority', 'low',
      '--title', safeTitle,
      '--content', safeContent,
      '--action', `${TERMUX_BINS.openUrl} ${WEB_URL}`,
      '--on-delete', buildActionCmd('deleted'),
      '--button1', '⚡ Giao lệnh',
      '--button1-action', buildActionCmd('send', true),
      '--button2', '🔄 Phiên mới',
      '--button2-action', buildActionCmd('reset'),
      '--button3', '✕ Ẩn',
      '--button3-action', buildActionCmd('close'),
    ],
    { timeoutMs: 12000 }
  );
}

function showRunningNotification({ prompt, statusLine }) {
  const shortPrompt = sanitizeSingleLine(prompt, 90);
  const detail = statusLine || 'Đang suy nghĩ & thực thi ngầm...';
  const content = `💬 ${shortPrompt}\n⏳ ${detail}`;

  return execTermuxBin(
    TERMUX_BINS.notif,
    [
      '--id', NOTIF_ID,
      '--ongoing',
      '--alert-once',
      '--priority', 'low',
      '--title', '⏳ Pocket AGY đang xử lý...',
      '--content', content,
      '--action', `${TERMUX_BINS.openUrl} ${WEB_URL}`,
      '--on-delete', buildActionCmd('deleted'),
      '--button1', '⏹ Dừng lệnh',
      '--button1-action', buildActionCmd('stop'),
      '--button2', '🌐 Mở Web',
      '--button2-action', `${TERMUX_BINS.openUrl} ${WEB_URL}`,
      '--button3', '✕ Ẩn',
      '--button3-action', buildActionCmd('close'),
    ],
    { timeoutMs: 12000 }
  );
}

const requestJson = (method, reqPath, bodyObj = null) =>
  requestLocalJson(method, reqPath, bodyObj, { host: SERVER_HOST, port: SERVER_PORT });

async function ensureQuickCommandTab() {
  const st = readState();
  const tabsRes = await requestJson('GET', '/api/tabs');
  if (tabsRes.statusCode !== 200 || !Array.isArray(tabsRes.data.tabs)) {
    throw new Error(tabsRes.data?.error || 'Không đọc được danh sách Tab từ Server.');
  }

  const tabs = tabsRes.data.tabs;
  let found = st.quickTabId
    ? tabs.find((t) => t.id === st.quickTabId && !t.archived) || null
    : null;
  if (!found) {
    found = tabs.find((t) => !t.archived && t.title === QUICK_TAB_TITLE) || null;
  }

  if (found) {
    if (st.quickTabId !== found.id) {
      writeState({ quickTabId: found.id });
    }
    return found;
  }

  const created = await requestJson('POST', '/api/tabs', {
    title: QUICK_TAB_TITLE,
    titleLocked: true,
    activate: false,
  });

  if ((created.statusCode !== 200 && created.statusCode !== 201) || !created.data?.tab?.id) {
    throw new Error(created.data?.error || 'Không thể tạo Tab Lệnh nhanh.');
  }

  const newTab = created.data.tab;
  await requestJson('PATCH', '/api/tabs', {
    id: newTab.id,
    title: QUICK_TAB_TITLE,
    manualRename: true,
    pinned: true,
    activate: false,
  }).catch(() => {});

  writeState({ quickTabId: newTab.id });
  return newTab;
}

function streamQuickChatTurn({ tabId, prompt, onProgress }) {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify({ tabId, prompt }), 'utf8');

    const req = http.request(
      {
        hostname: SERVER_HOST,
        port: SERVER_PORT,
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
            let msg = `Lỗi HTTP ${res.statusCode}`;
            try {
              const j = JSON.parse(raw);
              if (j.error) msg = j.error;
            } catch {}
            reject(new Error(msg));
          });
          return;
        }

        const decoder = new StringDecoder('utf8');
        let buffer = '';
        let fullMarkdown = '';
        let lastStepIdx = null;
        let errorMsg = '';
        let stoppedByUser = false;
        let turnId = '';

        const handleSseBlock = (block) => {
          for (const line of block.split('\n')) {
            if (!line.startsWith('data:')) continue;
            const jsonStr = line.slice(5).trim();
            if (!jsonStr) continue;
            let evt;
            try {
              evt = JSON.parse(jsonStr);
            } catch {
              continue;
            }

            if (evt.turnId && !turnId) {
              turnId = evt.turnId;
              writeState({ activeTurnId: turnId });
            }
            if (evt.type === 'error' && evt.error) {
              errorMsg = evt.error;
            }
            if (evt.type === 'agy' && evt.data && typeof evt.data === 'object') {
              const d = evt.data;
              if (d.event === 'step_update' && d.step_update) {
                const su = d.step_update;
                if (su.step_type === 'tool' && su.tool_name && typeof onProgress === 'function') {
                  onProgress(`Đang chạy công cụ: ${su.tool_name}...`);
                }
                if (su.step_type === 'agent_response' && typeof su.text_delta === 'string' && su.text_delta) {
                  if (
                    lastStepIdx !== null &&
                    su.step_index !== undefined &&
                    su.step_index !== lastStepIdx &&
                    fullMarkdown.length > 0 &&
                    !fullMarkdown.endsWith('\n\n')
                  ) {
                    fullMarkdown += fullMarkdown.endsWith('\n') ? '\n' : '\n\n';
                  }
                  if (su.step_index !== undefined) lastStepIdx = su.step_index;
                  fullMarkdown += su.text_delta;
                }
              }
              if (d.event === 'result' && d.result && d.result.status === 'ERROR' && d.result.error) {
                errorMsg = d.result.error;
              }
            }
            if (evt.type === 'done') {
              stoppedByUser = Boolean(evt.stoppedByUser);
            }
          }
        };

        res.on('data', (chunk) => {
          buffer += decoder.write(chunk);
          let sepIdx;
          while ((sepIdx = buffer.indexOf('\n\n')) !== -1) {
            const block = buffer.slice(0, sepIdx);
            buffer = buffer.slice(sepIdx + 2);
            handleSseBlock(block);
          }
        });

        res.on('end', () => {
          const rest = buffer + decoder.end();
          if (rest.trim()) handleSseBlock(rest);
          resolve({ turnId, fullMarkdown, errorMsg, stoppedByUser });
        });

        res.on('error', reject);
      }
    );

    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

async function handleRunSendWorker(base64Prompt) {
  let prompt = '';
  try {
    prompt = Buffer.from(base64Prompt || '', 'base64').toString('utf8').trim();
  } catch {
    prompt = '';
  }

  if (!prompt) {
    await showIdleNotification({
      title: '⚡ Pocket AGY · Sẵn sàng',
      content: 'Bạn chưa nhập nội dung lệnh. Bấm [⚡ Giao lệnh] để thử lại.',
    });
    return;
  }

  const startedAt = Date.now();
  writeState({
    enabled: true,
    running: true,
    activeTurnId: '',
    lastPrompt: prompt,
  });

  await showRunningNotification({
    prompt,
    statusLine: 'Đang gửi vào Pocket AGY...',
  });

  let lastProgressAt = Date.now();
  try {
    const tab = await ensureQuickCommandTab();
    const result = await streamQuickChatTurn({
      tabId: tab.id,
      prompt,
      onProgress: (statusLine) => {
        const now = Date.now();
        if (now - lastProgressAt < 5500) return;
        lastProgressAt = now;
        if (!readState().enabled) return;
        showRunningNotification({ prompt, statusLine }).catch(() => {});
      },
    });

    const latestState = readState();
    const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
    const cleanReply = result.fullMarkdown.trim()
      ? formatMarkdownForAndroidCard(result.fullMarkdown, {
          maxChars: 350,
          emptyFallback: '(Không có nội dung văn bản trả về)',
          overflowSuffix: '\n(Chạm thông báo để xem đầy đủ trên Web)',
        })
      : result.errorMsg
      ? `❌ ${sanitizeSingleLine(result.errorMsg, 220)}`
      : result.stoppedByUser
      ? '⏹ Đã dừng theo yêu cầu.'
      : '(Hoàn tất không có nội dung văn bản)';

    writeState({
      running: false,
      activeTurnId: '',
      lastReplyPreview: cleanReply,
    });

    if (!latestState.enabled) return;

    if (!result.stoppedByUser) {
      await execTermuxBin(TERMUX_BINS.vibrate, ['-d', '180'], { timeoutMs: 5000 }).catch(() => {});
    }

    const headerTitle = result.stoppedByUser
      ? '⏹ Pocket AGY · Đã dừng'
      : result.errorMsg && !result.fullMarkdown.trim()
      ? '⚠️ Pocket AGY · Báo lỗi'
      : `✅ Pocket AGY · Xong (${elapsedSec}s)`;

    await showIdleNotification({
      title: headerTitle,
      content: `💬 ${sanitizeSingleLine(prompt, 70)}\n${cleanReply}`,
    });
  } catch (err) {
    const isConnRefused = /ECONNREFUSED|socket hang up/i.test(err.message || '');
    const friendlyErr = isConnRefused
      ? 'Server Pocket AGY (cổng 3000) đang tắt. Hãy bật ,web trên Termux!'
      : err.message || 'Lỗi không xác định';

    writeState({
      running: false,
      activeTurnId: '',
      lastReplyPreview: `❌ ${friendlyErr}`,
    });

    if (readState().enabled) {
      await showIdleNotification({
        title: '⚠️ Pocket AGY · Không gửi được',
        content: `💬 ${sanitizeSingleLine(prompt, 65)}\n❌ ${friendlyErr}`,
      });
    }
  }
}

async function main() {
  const cmd = (process.argv[2] || 'status').trim();

  if (cmd === 'status') {
    process.stdout.write(
      JSON.stringify({
        ok: true,
        available: hasTermuxBin(TERMUX_BINS.notif),
        ...readState(),
      }) + '\n'
    );
    return;
  }

  if (cmd === 'open' || cmd === 'enable') {
    const st = writeState({ enabled: true, running: false });
    const content = st.lastReplyPreview && st.lastPrompt
      ? `💬 ${sanitizeSingleLine(st.lastPrompt, 65)}\n${st.lastReplyPreview}`
      : 'Bấm [⚡ Giao lệnh] bên dưới để nhập lệnh nhanh từ mọi màn hình (lưu tại tab ⚡ Lệnh nhanh).';

    const res = await showIdleNotification({
      title: '⚡ Pocket AGY · Giao lệnh nhanh',
      content,
    });

    process.stdout.write(
      JSON.stringify({
        ok: res.ok,
        error: res.ok ? '' : res.error,
        available: hasTermuxBin(TERMUX_BINS.notif),
        ...readState(),
      }) + '\n'
    );
    if (!res.ok) process.exitCode = 1;
    return;
  }

  if (cmd === 'close' || cmd === 'disable') {
    writeState({ enabled: false, running: false, activeTurnId: '' });
    const res = await execTermuxBin(TERMUX_BINS.notifRemove, [NOTIF_ID], { timeoutMs: 8000 });
    process.stdout.write(
      JSON.stringify({
        ok: res.ok,
        available: hasTermuxBin(TERMUX_BINS.notif),
        ...readState(),
      }) + '\n'
    );
    return;
  }

  if (cmd === 'deleted') {
    writeState({ enabled: false, running: false, activeTurnId: '' });
    return;
  }

  if (cmd === 'stop') {
    const st = readState();
    await requestJson('POST', '/api/stop', {
      tabId: st.quickTabId || undefined,
      turnId: st.activeTurnId || undefined,
    }).catch(() => {});

    writeState({ running: false, activeTurnId: '' });
    await execTermuxBin(TERMUX_BINS.toast, ['-s', '⏹ Đã gửi lệnh dừng tới Pocket AGY'], { timeoutMs: 4000 }).catch(() => {});
    if (st.enabled) {
      await showIdleNotification({
        title: '⏹ Pocket AGY · Đã dừng',
        content: 'Đã dừng lượt chạy trước đó. Bấm [⚡ Giao lệnh] khi cần ra lệnh mới.',
      });
    }
    return;
  }

  if (cmd === 'reset') {
    const st = readState();
    try {
      const tab = await ensureQuickCommandTab();
      await requestJson('POST', '/api/reset', { tabId: tab.id });
      writeState({
        running: false,
        activeTurnId: '',
        lastPrompt: '',
        lastReplyPreview: '',
      });
      await execTermuxBin(TERMUX_BINS.toast, ['-s', '🔄 Đã làm mới phiên ⚡ Lệnh nhanh'], { timeoutMs: 4000 }).catch(() => {});
      if (st.enabled !== false) {
        await showIdleNotification({
          title: '✨ Pocket AGY · Phiên mới',
          content: 'Đã dọn sạch ngữ cảnh tab ⚡ Lệnh nhanh (0 token). Bấm [⚡ Giao lệnh] để bắt đầu!',
        });
      }
    } catch (err) {
      await execTermuxBin(TERMUX_BINS.toast, ['-s', `⚠️ Không thể làm mới: ${err.message}`], { timeoutMs: 4000 }).catch(() => {});
    }
    return;
  }

  if (cmd === 'send') {
    const rawPrompt = process.argv.slice(3).join(' ').trim();
    if (!rawPrompt) {
      await execTermuxBin(TERMUX_BINS.toast, ['-s', '⚠️ Bạn chưa nhập nội dung lệnh!'], { timeoutMs: 4000 }).catch(() => {});
      await showIdleNotification({
        title: '⚡ Pocket AGY · Sẵn sàng',
        content: 'Bấm [⚡ Giao lệnh] và nhập yêu cầu trước khi bấm Gửi.',
      });
      return;
    }

    const encoded = Buffer.from(rawPrompt, 'utf8').toString('base64');
    const worker = spawn(process.execPath, [path.resolve(__filename), 'run-send', encoded], {
      env: buildTermuxEnv(),
      detached: true,
      stdio: 'ignore',
    });
    worker.unref();
    return;
  }

  if (cmd === 'run-send') {
    await handleRunSendWorker(process.argv[3] || '');
  }
}

main().catch((err) => {
  process.stderr.write(`[quick-notify-cli] ${err.message}\n`);
  process.exitCode = 1;
});
