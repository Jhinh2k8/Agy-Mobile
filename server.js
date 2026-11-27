'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { StringDecoder } = require('node:string_decoder');

const supervisor = require('./lib/supervisor');
const { TIER_HEAVY, TIER_LIGHT, getModelTier, tierLabel } = require('./lib/model-tier');

// Chạy `node server.js` trực tiếp -> thành supervisor giữ tiến trình cha sống,
// còn server thật chạy ở tiến trình con (để restart không bị proot --kill-on-exit dọn mất).
if (require.main === module && supervisor.shouldRunSupervisor()) {
  supervisor.runSupervisor(__filename);
  return;
}

const {
  VALID_MODES,
  VALID_EFFORTS,
  isSafeId,
  flushAllWrites,
  extractContextUsageFromStep,
  readLatestUsageFromTranscriptSync,
} = require('./lib/storage');
const { createTabsStore } = require('./lib/tabs-store');
const { createSubagentsStore, validateModelId } = require('./lib/subagents-store');
const { createAttachmentsStore, DEFAULT_MAX_ATTACHMENT_BYTES } = require('./lib/attachments');
const { createQuickNotifyManager } = require('./lib/quick-notify');

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const PUBLIC_INDEX = path.join(PUBLIC_DIR, 'index.html');
const PUBLIC_MARKED = path.join(PUBLIC_DIR, 'marked.min.js');
const DATA_DIR = path.resolve(process.env.POCKET_AGY_DATA_DIR || path.join(__dirname, 'data'));
const BG_DIR = path.join(DATA_DIR, 'backgrounds');
const SKINS_DIR = path.join(DATA_DIR, 'skins');
const UI_STATE_FILE = path.join(DATA_DIR, 'ui-state.json');
const AGY_BIN_PATH = '/root/.local/bin/agy';
const LOCAL_BIN_DIR = '/root/.local/bin';

const SERVER_BOOT_ID = crypto.randomBytes(6).toString('hex');

// Biểu thức lọc mã màu ANSI và ký tự điều khiển terminal từ CLI
const ANSI_REGEX = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;

const MAX_BODY_BYTES = 5 * 1024 * 1024; // 5MB cho JSON & code UI
const MAX_BG_UPLOAD_BYTES = 25 * 1024 * 1024; // 25MB cho ảnh/GIF hình nền
const MAX_ATTACHMENT_BYTES = Number(process.env.POCKET_AGY_MAX_ATTACHMENT_BYTES) || DEFAULT_MAX_ATTACHMENT_BYTES; // 50MB/file

const BG_MIME_TO_EXT = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/avif': '.avif',
};

const EXT_TO_BG_MIME = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
};

const PUBLIC_ASSET_MIMES = {
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
};

const MAX_INLINE_PROMPT_BYTES = 100 * 1024; // 100KB (dưới ngưỡng MAX_ARG_STRLEN 128KB của Linux)
const WORKER_IDLE_TIMEOUT_MS = Number(process.env.POCKET_AGY_WORKER_IDLE_MS) || 60 * 60 * 1000; // Tự giải phóng worker nhàn rỗi sau 60 phút
const MAX_WARM_WORKERS = Math.max(1, Math.min(4, Number(process.env.POCKET_AGY_MAX_WARM_WORKERS) || 3)); // Tổng warm worker giữ ấm: 2 mạnh + 1 nhẹ (linh hoạt: chỉ 1 mạnh thì nhẹ được 2)
const SSE_HEARTBEAT_MS = 10 * 1000; // Nhịp ping giữ kết nối & phát hiện socket đóng băng sớm
const MAX_TURN_BUFFER_BYTES = 16 * 1024 * 1024; // Đệm tối đa 16MB sự kiện SSE cho mỗi lượt chạy ngầm
// Slot chạy đồng thời theo hạng model (nhẹ = hậu tố low/medium, mạnh = high/xhigh/max/Auto)
const MAX_HEAVY_SLOTS = Math.max(0, Math.min(4, Number(process.env.POCKET_AGY_MAX_HEAVY_SLOTS) || 2));
const MAX_LIGHT_SLOTS = Math.max(0, Math.min(4, Number(process.env.POCKET_AGY_MAX_LIGHT_SLOTS) || 2));
const MAX_CONCURRENT_TURNS = MAX_HEAVY_SLOTS + MAX_LIGHT_SLOTS; // Bảo vệ RAM cho Termux: tối đa 4 tiến trình đồng thời
const SLOT_LIMITS = { [TIER_HEAVY]: MAX_HEAVY_SLOTS, [TIER_LIGHT]: MAX_LIGHT_SLOTS };
const MAX_WARM_PER_TIER = 2;
const MAX_ARCHIVED_TURNS_IN_RAM = 24;

// Cache RAM cho danh sách models và thư viện marked.min.js cục bộ
let modelsCache = null;
let modelsInFlight = null;
let markedJsCache = null;

// Khởi tạo các kho dữ liệu bền vững trên đĩa
fs.mkdirSync(DATA_DIR, { recursive: true });
const tabsStore = createTabsStore({ dataDir: DATA_DIR, defaultCwd: __dirname });
const subagentsStore = createSubagentsStore({ dataDir: DATA_DIR });
const attachmentsStore = createAttachmentsStore({
  dataDir: DATA_DIR,
  maxFileBytes: MAX_ATTACHMENT_BYTES,
  sendJson,
});
const quickNotify = createQuickNotifyManager({
  dataDir: DATA_DIR,
  host: HOST,
  port: PORT,
});

// Quản lý Warm Worker Pool (tối đa MAX_WARM_WORKERS tiến trình stream-json giữ ấm cho cả Tab chính & Subagent)
const persistentWorkers = [];
const activeOneShotJobs = new Map(); // turnId -> job
const turnsByTabId = new Map(); // tabId -> turnRecord mới nhất của tab đó
const turnsById = new Map(); // turnId -> turnRecord (giữ lịch sử ngắn để nối lại SSE)
const pendingChatSetups = new Map(); // tabId -> hạng model ('heavy' | 'light' | null nếu chưa xác định) đang trong pha khởi tạo bất đồng bộ
let latestTurn = null;

/**
 * Xác định đường dẫn thực thi của agy (hỗ trợ POCKET_AGY_BIN khi chạy E2E test cô lập)
 */
function resolveAgyBin() {
  if (process.env.POCKET_AGY_BIN && process.env.POCKET_AGY_BIN.trim()) {
    return process.env.POCKET_AGY_BIN.trim();
  }
  try {
    fs.accessSync(AGY_BIN_PATH, fs.constants.X_OK);
    return AGY_BIN_PATH;
  } catch {
    return 'agy';
  }
}

/**
 * Đảm bảo /root/.local/bin luôn nằm trong PATH để tránh lỗi ENOENT trong non-interactive shell
 */
function buildChildEnv() {
  const defaultPath = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
  const currentPath = process.env.PATH || defaultPath;
  const segments = currentPath.split(':').filter(Boolean);
  if (!segments.includes(LOCAL_BIN_DIR)) {
    segments.unshift(LOCAL_BIN_DIR);
  }
  const env = {
    ...process.env,
    PATH: segments.join(':'),
    NO_COLOR: '1',
  };
  // Không để cờ supervisor rò xuống agy/tiến trình con (tránh server lồng nhau hiểu nhầm).
  delete env[supervisor.SUPERVISED_ENV_KEY];
  return env;
}

/**
 * Trả phản hồi JSON gọn nhẹ
 */
function sendJson(res, statusCode, payload) {
  if (res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body, 'utf8'),
  });
  res.end(body);
}

/**
 * Đọc JSON body từ request POST/PATCH (chấp nhận cả body rỗng -> {})
 */
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;

    req.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Dữ liệu gửi lên vượt quá giới hạn 5MB.'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(Object.assign(new Error('JSON đầu vào không hợp lệ.'), { statusCode: 400 }));
      }
    });

    req.on('error', (err) => reject(err));
  });
}

function getRunningTabIds() {
  const ids = [];
  for (const [tabId, t] of turnsByTabId.entries()) {
    if (t && !t.completed) {
      ids.push(tabId);
    }
  }
  return ids;
}

function getActiveTurnCount() {
  let count = pendingChatSetups.size;
  for (const t of turnsByTabId.values()) {
    if (t && !t.completed) count += 1;
  }
  return count;
}

/**
 * Đếm slot đang dùng theo hạng model (lượt đang chạy + lượt đang khởi tạo đã xác định hạng).
 * excludeTabId: bỏ qua Tab đang xin slot để không tự đếm chính mình.
 */
function getSlotUsage(excludeTabId = '') {
  const used = { [TIER_HEAVY]: 0, [TIER_LIGHT]: 0 };
  for (const [tabId, t] of turnsByTabId.entries()) {
    if (t && !t.completed && tabId !== excludeTabId && used[t.tier] !== undefined) used[t.tier] += 1;
  }
  for (const [tabId, tier] of pendingChatSetups.entries()) {
    if (tabId === excludeTabId) continue;
    const running = turnsByTabId.get(tabId);
    if (running && !running.completed) continue; // đã được đếm ở trên
    if (tier && used[tier] !== undefined) used[tier] += 1;
  }
  return used;
}

function getSlotSnapshot() {
  const used = getSlotUsage();
  return {
    heavy: { used: used[TIER_HEAVY], max: MAX_HEAVY_SLOTS },
    light: { used: used[TIER_LIGHT], max: MAX_LIGHT_SLOTS },
  };
}

function pruneFinishedTurnsInRam() {
  if (turnsById.size <= MAX_ARCHIVED_TURNS_IN_RAM) return;
  const activeTurnIds = new Set();
  for (const t of turnsByTabId.values()) {
    if (t) activeTurnIds.add(t.turnId);
  }
  if (latestTurn) activeTurnIds.add(latestTurn.turnId);

  for (const [tid, rec] of turnsById.entries()) {
    if (turnsById.size <= MAX_ARCHIVED_TURNS_IN_RAM) break;
    if (rec.completed && !activeTurnIds.has(tid)) {
      turnsById.delete(tid);
    }
  }
}

/**
 * Mở header SSE độ trễ thấp (tắt Nagle TCP_NODELAY)
 */
function initSseStream(req, res) {
  if (req.socket && typeof req.socket.setNoDelay === 'function') {
    req.socket.setNoDelay(true);
  }
  if (res.socket && typeof res.socket.setNoDelay === 'function') {
    res.socket.setNoDelay(true);
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();
  res.write(': stream-open\n\n');
}

function removeTurnSubscriber(turnRecord, sub) {
  if (!sub) return;
  if (sub.heartbeat) {
    clearInterval(sub.heartbeat);
    sub.heartbeat = null;
  }
  if (turnRecord && turnRecord.subscribers) {
    turnRecord.subscribers.delete(sub);
  }
}

function extractSessionIdFromPayload(payload) {
  if (!payload || typeof payload !== 'object') return '';
  if (typeof payload.sessionId === 'string' && payload.sessionId.trim()) {
    return payload.sessionId.trim();
  }
  if (payload.type === 'agy' && payload.data && typeof payload.data === 'object') {
    const d = payload.data;
    const cid =
      d.conversation_id ||
      (d.step_update && d.step_update.conversation_id) ||
      (d.result && d.result.conversation_id);
    if (typeof cid === 'string' && cid.trim()) {
      return cid.trim();
    }
  }
  return '';
}

function summarizeToolParamsServer(params) {
  if (!params || typeof params !== 'object') return '';
  const priorityKeys = ['CommandLine', 'Path', 'DirectoryPath', 'TargetFile', 'Pattern', 'Query', 'query', 'Url'];
  for (const k of priorityKeys) {
    if (typeof params[k] === 'string' && params[k].trim()) {
      const val = params[k].trim();
      return val.length > 90 ? `${val.slice(0, 87)}...` : val;
    }
  }
  try {
    const compact = JSON.stringify(params);
    if (compact === '{}') return '';
    return compact.length > 90 ? `${compact.slice(0, 87)}...` : compact;
  } catch {
    return '';
  }
}

function upsertServerLog(acc, key, text, statusClass = 'done') {
  const normKey = key != null ? String(key) : `auto_${acc.logsOrder.length}_${Date.now()}`;
  if (!acc.logsMap.has(normKey)) {
    acc.logsOrder.push(normKey);
  }
  acc.logsMap.set(normKey, { text, statusClass });
}

/**
 * Tích lũy câu trả lời, nhật ký công cụ và contextTokens ngay trên Server
 * để khi lượt chạy kết thúc (`done`), Server tự động lưu vào data/tabs/<tabId>.json kể cả khi trình duyệt đã tắt.
 */
function accumulateTurnStateOnServer(turnRecord, payload) {
  const acc = turnRecord.acc;
  if (!acc || !payload) return;

  if (payload.type === 'status') {
    if (payload.reusedWorker) {
      acc.reusedWorker = true;
      upsertServerLog(acc, 'warm_worker', '⚡ Tái sử dụng tiến trình agy nền (bỏ qua khởi động lạnh)', 'done');
    }
    return;
  }

  if (payload.type === 'stderr' && payload.text) {
    upsertServerLog(acc, `stderr_${turnRecord.nextSeq}`, `⚠️ ${payload.text}`, 'error');
    return;
  }

  if (payload.type === 'raw' && payload.text) {
    upsertServerLog(acc, `raw_${turnRecord.nextSeq}`, payload.text, 'done');
    return;
  }

  if (payload.type === 'error' && payload.error) {
    acc.noticeMessage = payload.error;
    upsertServerLog(acc, `proc_err_${turnRecord.nextSeq}`, `❌ ${payload.error}`, 'error');
    return;
  }

  if (payload.type === 'agy' && payload.data && typeof payload.data === 'object') {
    const evt = payload.data;

    if (evt.event === 'init') {
      const initInfo = evt.init || {};
      const usedModel = initInfo.model || turnRecord.model;
      const permMode = initInfo.permission_mode || turnRecord.mode;
      const sidBadge = evt.conversation_id ? `#${String(evt.conversation_id).slice(0, 8)} ` : '';
      upsertServerLog(
        acc,
        'init',
        `Khởi tạo phiên ${sidBadge}· model: ${usedModel} · mode: ${permMode}`,
        'done'
      );
      if (evt.conversation_id) {
        if (turnRecord.isSubagent && turnRecord.subagentMeta) {
          tabsStore
            .updateTabMeta(turnRecord.tabId, {
              subagentSessionPatch: {
                handle: turnRecord.subagentMeta.handle,
                sessionId: String(evt.conversation_id),
              },
            })
            .catch(() => {});
        } else if (!turnRecord.isSubagent) {
          tabsStore
            .updateTabMeta(turnRecord.tabId, {
              sessionId: String(evt.conversation_id),
            })
            .catch(() => {});
        }
      }
      return;
    }

    if (evt.event === 'step_update' && evt.step_update) {
      const su = evt.step_update;
      const idx = su.step_index;
      const stepType = su.step_type || '';
      const stepState = su.state || '';

      // Cập nhật GHI ĐÈ contextTokens từ bước model mới nhất có dữ liệu usage (KHÔNG cộng dồn!)
      const usageSnap = extractContextUsageFromStep(su.usage);
      if (usageSnap) {
        acc.contextTokens = usageSnap.contextTokens;
        acc.tokenBreakdown = usageSnap;
        acc.sawStepUsage = true;

        if (!turnRecord.isSubagent) {
          tabsStore
            .updateTabMeta(turnRecord.tabId, {
              ...(turnRecord.sessionId ? { sessionId: turnRecord.sessionId } : {}),
              contextTokens: usageSnap.contextTokens,
              tokenBreakdown: usageSnap,
            })
            .catch(() => {});
        } else if (turnRecord.subagentMeta) {
          tabsStore
            .updateTabMeta(turnRecord.tabId, {
              subagentSessionPatch: {
                handle: turnRecord.subagentMeta.handle,
                sessionId: turnRecord.subagentSessionId || undefined,
                contextTokens: usageSnap.contextTokens,
                tokenBreakdown: usageSnap,
              },
            })
            .catch(() => {});
        }
      }

      if (stepType === 'user_input' || stepType === 'system_message') {
        return;
      }

      const thoughtDelta = su.thought_delta || su.thinking_delta || '';
      const fullThought = !thoughtDelta && typeof su.thought === 'string' ? su.thought : '';
      if (thoughtDelta || fullThought) {
        const stepKey = `thought_${idx ?? 0}`;
        const prev = acc.thoughtByStep.get(stepKey) || '';
        const merged = thoughtDelta ? prev + thoughtDelta : fullThought;
        acc.thoughtByStep.set(stepKey, merged);
        upsertServerLog(acc, stepKey, `🧠 ${merged}`, stepState === 'DONE' ? 'done' : 'active');
      }

      if (stepType === 'thinking' || stepType === 'thought') {
        const icon = stepState === 'DONE' ? '🧠' : '⏳';
        if (!acc.thoughtByStep.has(`thought_${idx ?? 0}`)) {
          upsertServerLog(
            acc,
            `step_${idx}`,
            `${icon} ${stepState === 'DONE' ? 'Đã suy nghĩ xong' : 'Đang suy nghĩ...'}`,
            stepState === 'DONE' ? 'done' : 'active'
          );
        }
        return;
      }

      if (stepType === 'agent_response') {
        if (typeof su.text_delta === 'string' && su.text_delta.length > 0) {
          if (
            acc.lastResponseStepIndex !== null &&
            idx !== undefined &&
            idx !== acc.lastResponseStepIndex &&
            acc.fullMarkdown.length > 0 &&
            !acc.fullMarkdown.endsWith('\n\n')
          ) {
            acc.fullMarkdown += acc.fullMarkdown.endsWith('\n') ? '\n' : '\n\n';
          }
          if (idx !== undefined) acc.lastResponseStepIndex = idx;
          acc.fullMarkdown += su.text_delta;
        }

        if (su.usage && typeof su.usage.thinking_tokens === 'number' && su.usage.thinking_tokens > 0) {
          acc.thinkingTokensTotal += su.usage.thinking_tokens;
          const dur = typeof su.duration_seconds === 'number' ? ` (${su.duration_seconds.toFixed(1)}s)` : '';
          upsertServerLog(
            acc,
            `thinking_usage_${idx}`,
            `🧠 Suy luận nội bộ: ${su.usage.thinking_tokens} tokens${dur}`,
            'done'
          );
        }
        return;
      }

      if (stepType === 'tool') {
        const toolName = su.tool_name || (su.tool_info && su.tool_info.name) || 'tool';
        const paramsSummary = summarizeToolParamsServer(su.tool_info && su.tool_info.parameters);
        const dur = typeof su.duration_seconds === 'number' ? ` (${su.duration_seconds.toFixed(2)}s)` : '';
        const key = `tool_${idx ?? toolName}`;

        if (stepState === 'ACTIVE') {
          acc.toolCount += 1;
          upsertServerLog(acc, key, `⏳ [${toolName}] ${paramsSummary}`, 'active');
        } else if (stepState === 'ERROR') {
          const errMsg =
            su.tool_info && su.tool_info.error && su.tool_info.error.message
              ? `\n   ↳ ${su.tool_info.error.message}`
              : '';
          upsertServerLog(acc, key, `❌ [${toolName}] ${paramsSummary}${dur}${errMsg}`, 'error');
        } else {
          upsertServerLog(acc, key, `✅ [${toolName}] ${paramsSummary}${dur}`, 'done');
        }
        return;
      }

      if (stepType) {
        upsertServerLog(
          acc,
          `other_${idx ?? Date.now()}`,
          `• ${stepType} (${stepState})`,
          stepState === 'ERROR' ? 'error' : 'done'
        );
      }
      return;
    }

    if (evt.event === 'result' && evt.result) {
      const r = evt.result;
      if (!acc.fullMarkdown && typeof r.response === 'string' && r.response.trim()) {
        acc.fullMarkdown = r.response;
      }

      if (r.status === 'ERROR' && r.error) {
        if (r.finished_reason === 'interrupted' || (turnRecord.stoppedByUser && /context canceled/i.test(r.error))) {
          turnRecord.stoppedByUser = true;
        } else {
          acc.noticeMessage = r.error;
        }
      } else if (Array.isArray(r.denied_actions) && r.denied_actions.length > 0 && !acc.fullMarkdown.trim()) {
        const names = r.denied_actions.map((d) => d.display_name || d.action).join(', ');
        acc.noticeMessage = `Công cụ (${names}) cần quyền thực thi trong chế độ headless nên đã bị từ chối. Hãy thử đổi Mode sang "auto" hoặc cấu hình quyền trong settings.json.`;
      }

      if (!acc.sawStepUsage && r.usage) {
        const fallbackUsage = extractContextUsageFromStep(r.usage);
        if (fallbackUsage) {
          acc.contextTokens = fallbackUsage.contextTokens;
          acc.tokenBreakdown = fallbackUsage;
          acc.sawStepUsage = true;
        }
      }
    }
    return;
  }

  if (payload.type === 'done') {
    if (payload.reusedWorker) acc.reusedWorker = true;
    if (payload.stoppedByUser) {
      upsertServerLog(acc, 'stopped', '⏹ Đã dừng tiến trình theo yêu cầu người dùng.', 'error');
    } else if (payload.code !== 0 && payload.code !== null && !acc.fullMarkdown.trim() && !acc.noticeMessage) {
      acc.noticeMessage = `Tiến trình agy kết thúc với mã thoát ${payload.code}. Mở nhật ký bên trên để xem chi tiết.`;
    }
  }
}

function persistCompletedTurnToTab(turnRecord) {
  if (!turnRecord || turnRecord.skipSaveOnReset) return Promise.resolve();
  const acc = turnRecord.acc;

  const targetTranscriptSid = turnRecord.isSubagent ? turnRecord.subagentSessionId : turnRecord.sessionId;
  if (!acc.sawStepUsage && targetTranscriptSid) {
    const transcriptUsage = readLatestUsageFromTranscriptSync(targetTranscriptSid);
    if (transcriptUsage) {
      acc.contextTokens = transcriptUsage.contextTokens;
      acc.tokenBreakdown = transcriptUsage;
      acc.sawStepUsage = true;
    }
  }

  const elapsedSec = Math.max(0, ((turnRecord.finishedAt || Date.now()) - turnRecord.startedAt) / 1000);

  const metaParts = [];
  if (turnRecord.subagentMeta) {
    metaParts.push(`@${turnRecord.subagentMeta.handle}`);
  }
  if (elapsedSec > 0) {
    metaParts.push(`${elapsedSec.toFixed(1)}s`);
  }
  if (acc.contextTokens > 0) {
    metaParts.push(`${acc.contextTokens.toLocaleString('vi-VN')} ctx tokens`);
  }
  if (acc.reusedWorker) {
    metaParts.push('⚡ Warm');
  }
  if (turnRecord.stoppedByUser) {
    metaParts.push('Đã dừng');
  }

  const logsArray = acc.logsOrder
    .map((k) => acc.logsMap.get(k))
    .filter(Boolean);

  const assistantMsg = {
    id: turnRecord.assistantMessageId,
    turnId: turnRecord.turnId,
    role: 'assistant',
    text: acc.fullMarkdown,
    logs: logsArray,
    notice: acc.noticeMessage,
    meta: metaParts.join(' · '),
    subagent: turnRecord.subagentMeta || null,
    createdAt: Date.now(),
  };

  let metaPatch = null;
  if (!turnRecord.isSubagent) {
    metaPatch = {
      sessionId: turnRecord.sessionId || undefined,
      ...(turnRecord.activeSubagentHandleAfterTurn !== undefined
        ? { activeSubagentHandle: turnRecord.activeSubagentHandleAfterTurn }
        : {}),
      ...(acc.sawStepUsage && acc.tokenBreakdown
        ? {
            contextTokens: acc.contextTokens,
            tokenBreakdown: acc.tokenBreakdown,
          }
        : {}),
    };
  } else if (turnRecord.subagentMeta) {
    metaPatch = {
      ...(turnRecord.activeSubagentHandleAfterTurn !== undefined
        ? { activeSubagentHandle: turnRecord.activeSubagentHandleAfterTurn }
        : {}),
      subagentSessionPatch: {
        handle: turnRecord.subagentMeta.handle,
        sessionId: turnRecord.subagentSessionId || undefined,
        ...(acc.sawStepUsage && acc.tokenBreakdown
          ? {
              contextTokens: acc.contextTokens,
              tokenBreakdown: acc.tokenBreakdown,
            }
          : {}),
      },
    };
  }

  return tabsStore.appendMessage(turnRecord.tabId, assistantMsg, metaPatch).catch((err) => {
    console.warn(`[Pocket AGY] Lỗi lưu lịch sử Tab ${turnRecord.tabId}: ${err.message}`);
  });
}

/**
 * Ghi nhận sự kiện vào bộ đệm của lượt chạy, gắn tabId + turnId + seq và phát tới các kết nối đang mở
 */
function emitTurnEvent(turnRecord, payload) {
  if (!turnRecord || turnRecord.completed) return;

  // Tách biệt hoàn toàn sessionId của Tab chính và subagentSessionId của Subagent
  const detectedSid = extractSessionIdFromPayload(payload);
  if (detectedSid) {
    if (turnRecord.isSubagent) {
      turnRecord.subagentSessionId = detectedSid;
    } else {
      turnRecord.sessionId = detectedSid;
    }
  }

  accumulateTurnStateOnServer(turnRecord, payload);

  const seq = turnRecord.nextSeq++;
  const wire = {
    ...payload,
    turnId: turnRecord.turnId,
    tabId: turnRecord.tabId,
    seq,
  };

  if (payload.type === 'done') {
    wire.contextTokens = turnRecord.acc.contextTokens;
    wire.tokenBreakdown = turnRecord.acc.tokenBreakdown;
    wire.sessionId = turnRecord.isSubagent ? '' : turnRecord.sessionId;
    wire.subagentSessionId = turnRecord.isSubagent ? (turnRecord.subagentSessionId || '') : '';
    wire.subagent = turnRecord.subagentMeta || null;
    wire.activeSubagentHandle =
      turnRecord.activeSubagentHandleAfterTurn !== undefined
        ? turnRecord.activeSubagentHandleAfterTurn
        : '';
  }

  const serialized = `data: ${JSON.stringify(wire)}\n\n`;
  const byteLen = Buffer.byteLength(serialized, 'utf8');

  const isCriticalEvent =
    payload.type === 'status' ||
    payload.type === 'error' ||
    payload.type === 'done' ||
    (payload.type === 'agy' && payload.data && (payload.data.event === 'init' || payload.data.event === 'result'));

  if (isCriticalEvent || turnRecord.bufferedBytes + byteLen <= MAX_TURN_BUFFER_BYTES) {
    turnRecord.events.push({ seq, serialized });
    turnRecord.bufferedBytes += byteLen;
  }

  for (const sub of Array.from(turnRecord.subscribers)) {
    if (!sub.res.writableEnded && !sub.res.destroyed) {
      sub.res.write(serialized);
    } else {
      removeTurnSubscriber(turnRecord, sub);
    }
  }

  if (payload.type === 'done') {
    turnRecord.completed = true;
    turnRecord.finishedAt = Date.now();
    turnRecord.stoppedByUser = Boolean(payload.stoppedByUser);
    turnRecord.cancelExecution = null;
    turnRecord.persistencePromise = persistCompletedTurnToTab(turnRecord);
    pruneFinishedTurnsInRam();

    for (const sub of Array.from(turnRecord.subscribers)) {
      removeTurnSubscriber(turnRecord, sub);
      if (!sub.res.writableEnded && !sub.res.destroyed) {
        sub.res.end();
      }
    }
  }
}

/**
 * Đăng ký kết nối trình duyệt vào lượt chạy: phát lại các sự kiện bị lỡ (seq > sinceSeq) rồi stream tiếp
 */
function subscribeToTurn(turnRecord, req, res, sinceSeq = 0) {
  initSseStream(req, res);

  for (const ev of turnRecord.events) {
    if (ev.seq > sinceSeq && !res.writableEnded && !res.destroyed) {
      res.write(ev.serialized);
    }
  }

  if (turnRecord.completed) {
    if (!res.writableEnded && !res.destroyed) {
      res.end();
    }
    return;
  }

  const sub = {
    res,
    heartbeat: null,
  };

  sub.heartbeat = setInterval(() => {
    if (!res.writableEnded && !res.destroyed) {
      res.write(': ping\n\n');
    } else {
      removeTurnSubscriber(turnRecord, sub);
    }
  }, SSE_HEARTBEAT_MS);
  sub.heartbeat.unref();

  turnRecord.subscribers.add(sub);

  res.on('close', () => {
    removeTurnSubscriber(turnRecord, sub);
  });
}

function terminateChildProcess(child, existingKillTimer = null) {
  if (!child) return null;
  let killTimer = existingKillTimer;

  try {
    if (child.stdin && !child.stdin.destroyed) {
      child.stdin.end();
    }
  } catch {
    // ignore
  }

  if (child.exitCode === null && child.signalCode === null) {
    try {
      child.kill('SIGTERM');
    } catch {
      // Tiến trình có thể vừa kết thúc
    }

    if (!killTimer) {
      killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill('SIGKILL');
          } catch {
            // Bỏ qua nếu đã thoát
          }
        }
      }, 2000);
      killTimer.unref();
    }
  }

  return killTimer;
}

/**
 * Hủy một persistent worker cụ thể trong Warm Worker Pool
 */
function destroySingleWorker(worker, reason = 'reset') {
  if (!worker) return false;
  const idx = persistentWorkers.indexOf(worker);
  if (idx !== -1) {
    persistentWorkers.splice(idx, 1);
  }

  if (worker.idleTimer) {
    clearTimeout(worker.idleTimer);
    worker.idleTimer = null;
  }

  if (worker.currentTurn && (reason === 'user_stop' || reason === 'user_reset' || reason === 'server_shutdown' || reason === 'tab_deleted')) {
    worker.currentTurn.stoppedByUser = true;
  }

  worker.killTimer = terminateChildProcess(worker.child, worker.killTimer);
  return true;
}

function destroyMatchingIdleWorkers(predicate, reason = 'reset') {
  let destroyedAny = false;
  for (const w of persistentWorkers.slice()) {
    if (!w.currentTurn && predicate(w)) {
      destroyedAny = destroySingleWorker(w, reason) || destroyedAny;
    }
  }
  return destroyedAny;
}

function destroyAllPersistentWorkers(reason = 'reset') {
  let destroyedAny = false;
  for (const w of persistentWorkers.slice()) {
    destroyedAny = destroySingleWorker(w, reason) || destroyedAny;
  }
  return destroyedAny;
}

/**
 * Dành chỗ cho một warm worker mới thuộc hạng `tier`:
 * - Mỗi hạng tối đa MAX_WARM_PER_TIER, tổng tối đa MAX_WARM_WORKERS (linh hoạt: ít mạnh thì nhẹ được thêm).
 * - Thiếu chỗ thì đuổi worker nhàn rỗi lâu nhất (cùng hạng nếu hạng đó đầy, hoặc bất kỳ hạng nếu tổng đầy).
 * Trả về false nếu không còn chỗ (mọi worker liên quan đang bận) -> caller chạy one-shot.
 */
function reserveWarmWorkerSlot(tier) {
  for (let guard = 0; guard < 16; guard += 1) {
    const sameTierCount = persistentWorkers.filter((w) => w.tier === tier).length;
    const tierFull = sameTierCount >= MAX_WARM_PER_TIER;
    const totalFull = persistentWorkers.length >= MAX_WARM_WORKERS;
    if (!tierFull && !totalFull) return true;

    const idleCandidates = persistentWorkers.filter((w) => !w.currentTurn && (!tierFull || w.tier === tier));
    if (idleCandidates.length === 0) return false;
    idleCandidates.sort((a, b) => (a.lastUsedAt || 0) - (b.lastUsedAt || 0));
    destroySingleWorker(idleCandidates[0], 'lru_evict');
  }
  return false;
}

/**
 * Sau khi người dùng bấm Dừng, worker bị giết (agy không có lệnh ngắt lượt mà giữ tiến trình sống).
 * Dựng ngay một worker thay thế cùng cấu hình (--resume đúng phiên đã lưu của Tab/Subagent) chạy nền,
 * để tin nhắn kế tiếp không phải khởi động lại model từ đầu.
 */
function scheduleRewarmAfterStop(worker, turnRecord) {
  if (!worker || !worker.child || !worker.tabId) return;
  const slot = {
    tabId: worker.tabId,
    subagentHandle: worker.subagentHandle || '',
    cwd: worker.cwd,
    model: worker.model,
    mode: worker.mode,
    effort: worker.effort,
  };
  const { child } = worker;
  let fired = false;

  const go = async () => {
    if (fired) return;
    fired = true;
    try {
      // Chờ lượt vừa dừng lưu xong (để biết sessionId của Tab) tối đa 1.5s
      if (turnRecord && turnRecord.persistencePromise) {
        await Promise.race([
          Promise.resolve(turnRecord.persistencePromise).catch(() => {}),
          new Promise((resolve) => setTimeout(resolve, 1500).unref()),
        ]);
      }
      rewarmWorkerForSlot(slot);
    } catch (err) {
      console.warn(`[Pocket AGY] Không dựng lại được worker sau khi Dừng: ${err.message}`);
    }
  };

  if (child.exitCode !== null || child.signalCode !== null) {
    setImmediate(go);
  } else {
    child.once('close', go);
    setTimeout(go, 4000).unref();
  }
}

function rewarmWorkerForSlot({ tabId, subagentHandle, cwd, model, mode, effort }) {
  const tabMeta = tabsStore.getTabMeta(tabId);
  if (!tabMeta) return false; // Tab đã bị xóa

  const running = turnsByTabId.get(tabId);
  if (pendingChatSetups.has(tabId) || (running && !running.completed)) return false; // người dùng đã gửi tin mới
  if (persistentWorkers.some((w) => w.tabId === tabId && (w.subagentHandle || '') === subagentHandle)) return false;

  let sessionId = '';
  if (subagentHandle) {
    const entry = tabMeta.subagentSessions && typeof tabMeta.subagentSessions === 'object'
      ? tabMeta.subagentSessions[subagentHandle]
      : null;
    sessionId = entry && typeof entry.sessionId === 'string' ? entry.sessionId.trim() : '';
  } else {
    sessionId = typeof tabMeta.sessionId === 'string' ? tabMeta.sessionId.trim() : '';
  }

  if (!reserveWarmWorkerSlot(getModelTier(model, effort))) return false;

  const fresh = createPersistentWorker({ tabId, subagentHandle, cwd, model, mode, effort, sessionId });
  refreshWorkerIdleTimer(fresh);
  return true;
}

/**
 * Dừng đúng một lượt chạy cụ thể (cô lập tuyệt đối: đóng/dừng Tab B không giết tiến trình của Tab A)
 */
function stopSingleTurn(turnRecord, reason = 'user_stop') {
  if (!turnRecord || turnRecord.completed) {
    return { stoppedTurn: false, terminatedProcess: false };
  }

  turnRecord.stoppedByUser = true;
  if (reason === 'user_reset' || reason === 'tab_deleted') {
    turnRecord.skipSaveOnReset = true;
  }

  let terminated = false;
  if (typeof turnRecord.cancelExecution === 'function') {
    terminated = Boolean(turnRecord.cancelExecution(reason));
  }

  if (reason === 'user_reset' || reason === 'tab_deleted' || reason === 'server_shutdown') {
    emitTurnEvent(turnRecord, {
      type: 'done',
      code: null,
      signal: 'SIGTERM',
      stoppedByUser: true,
    });
  } else if (reason === 'user_stop') {
    const safetyTimer = setTimeout(() => {
      if (!turnRecord.completed) {
        emitTurnEvent(turnRecord, {
          type: 'done',
          code: null,
          signal: 'SIGKILL',
          stoppedByUser: true,
        });
      }
    }, 2300);
    safetyTimer.unref();
  }

  return { stoppedTurn: true, terminatedProcess: terminated };
}

function stopAllActiveExecutions(reason = 'server_shutdown') {
  let stoppedAny = false;
  let terminatedAny = false;

  for (const t of Array.from(turnsByTabId.values())) {
    if (t && !t.completed) {
      const res = stopSingleTurn(t, reason);
      stoppedAny = stoppedAny || res.stoppedTurn;
      terminatedAny = terminatedAny || res.terminatedProcess;
    }
  }

  if (persistentWorkers.length > 0) {
    terminatedAny = destroyAllPersistentWorkers(reason) || terminatedAny;
  }

  for (const job of Array.from(activeOneShotJobs.values())) {
    job.stoppedByUser = true;
    job.killTimer = terminateChildProcess(job.child, job.killTimer);
    terminatedAny = true;
  }

  return { stoppedTurn: stoppedAny, terminatedProcess: terminatedAny };
}

function refreshWorkerIdleTimer(worker) {
  if (!worker) return;
  worker.lastUsedAt = Date.now();
  if (worker.idleTimer) {
    clearTimeout(worker.idleTimer);
  }
  worker.idleTimer = setTimeout(() => {
    if (persistentWorkers.includes(worker) && !worker.currentTurn) {
      destroySingleWorker(worker, 'idle_timeout');
    }
  }, WORKER_IDLE_TIMEOUT_MS);
  worker.idleTimer.unref();
}

/**
 * Chạy `agy models`, lọc mã ANSI/spinner và tách thành mảng { id, label }
 */
function fetchModelsFromCli() {
  if (modelsInFlight) return modelsInFlight;

  modelsInFlight = new Promise((resolve, reject) => {
    const child = spawn(resolveAgyBin(), ['models'], {
      env: buildChildEnv(),
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const timeout = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }, 25000);
    timeout.unref();

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');

    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });

    child.on('error', (err) => {
      clearTimeout(timeout);
      modelsInFlight = null;
      reject(err);
    });

    child.on('close', (code) => {
      clearTimeout(timeout);
      modelsInFlight = null;

      if (timedOut) {
        reject(new Error('Quá thời gian chờ khi lấy danh sách model từ agy.'));
        return;
      }

      if (code !== 0 && !stdout.trim()) {
        const cleanErr = stderr.replace(ANSI_REGEX, '').trim();
        reject(new Error(cleanErr || `Lệnh agy models thoát với mã ${code}.`));
        return;
      }

      const parsedModels = [{ id: 'Auto', label: 'Auto (Mặc định)' }];
      const seen = new Set(['Auto']);

      const lines = stdout.split('\n');
      for (const rawLine of lines) {
        const withoutAnsi = rawLine.replace(ANSI_REGEX, '');
        const lastSegment = withoutAnsi.includes('\r')
          ? withoutAnsi.split('\r').pop()
          : withoutAnsi;
        const line = lastSegment.trim();

        if (!line) continue;
        if (/^fetching available models/i.test(line)) continue;
        if (/^(id|model)\s+(name|label)/i.test(line)) continue;
        if (/^[-=]{3,}$/.test(line)) continue;

        const match = line.match(/^(\S+)\s+(.+)$/);
        const id = match ? match[1].trim() : line;
        const label = match ? match[2].trim() : line;

        if (id && !seen.has(id)) {
          seen.add(id);
          parsedModels.push({ id, label: `${label} · ${id}` === `${id} · ${id}` ? id : label });
        }
      }

      modelsCache = parsedModels;
      resolve(parsedModels);
    });
  });

  return modelsInFlight;
}

function preloadMarkedJs() {
  fs.readFile(PUBLIC_MARKED, (err, buf) => {
    if (!err && buf && buf.length > 0) {
      markedJsCache = buf;
    }
  });
}

function readRawBody(req, maxBytes = MAX_BG_UPLOAD_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;

    req.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        reject(
          Object.assign(
            new Error(`Dung lượng file tải lên vượt quá giới hạn ${Math.round(maxBytes / 1024 / 1024)}MB.`),
            { statusCode: 413 }
          )
        );
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', (err) => reject(err));
  });
}

// ===== QUẢN LÝ CUSTOM BACKGROUND & CUSTOM UI TRÊN SERVER (GIỮ NGUYÊN TƯƠNG THÍCH 100%) =====
const DEFAULT_UI_STATE = {
  activeSkinId: '',
  background: {
    mode: 'none',
    preset: 'aurora',
    imageUrl: '',
    dim: 42,
    cardOpacity: 84,
    blur: 10,
  },
  themeVars: {
    accent: '#3b82f6',
    userBubble: '#1d3557',
    fontSize: 15,
    radius: 14,
    fullWidth: false,
  },
  inlineCss: '',
  skins: [],
  backgrounds: [],
};

let uiStateCache = null;

function ensureUiDirs() {
  fs.mkdirSync(BG_DIR, { recursive: true });
  fs.mkdirSync(SKINS_DIR, { recursive: true });
}

function clampNum(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function sanitizeHexColor(val, fallback) {
  if (typeof val === 'string' && /^#[0-9a-fA-F]{6}$/.test(val.trim())) {
    return val.trim().toLowerCase();
  }
  return fallback;
}

function sanitizeCssImageUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return '';
  const cleaned = rawUrl.trim().replace(/["'()\\\r\n<>`\x00-\x1f]/g, '').slice(0, 2000);
  if (!cleaned) return '';
  if (cleaned.startsWith('/uploads/') || /^https?:\/\//i.test(cleaned)) {
    return cleaned;
  }
  return '';
}

function normalizeUiState(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const bg = src.background && typeof src.background === 'object' ? src.background : {};
  const tv = src.themeVars && typeof src.themeVars === 'object' ? src.themeVars : {};

  const validBgModes = new Set(['none', 'preset', 'image', 'url']);
  const validPresets = new Set(['amoled', 'aurora', 'cyberpunk', 'sunset', 'ocean', 'forest']);

  const skins = Array.isArray(src.skins)
    ? src.skins
        .filter((s) => s && typeof s.id === 'string' && typeof s.filename === 'string' && path.basename(s.filename) === s.filename)
        .map((s) => ({
          id: s.id,
          name: typeof s.name === 'string' && s.name.trim() ? s.name.trim().slice(0, 120) : s.filename,
          type: ['css', 'html', 'json'].includes(s.type) ? s.type : 'css',
          filename: s.filename,
          size: Number(s.size) || 0,
          createdAt: s.createdAt || new Date().toISOString(),
        }))
    : [];

  const backgrounds = Array.isArray(src.backgrounds)
    ? src.backgrounds
        .filter((b) => b && typeof b.id === 'string' && typeof b.filename === 'string' && path.basename(b.filename) === b.filename)
        .map((b) => ({
          id: b.id,
          name: typeof b.name === 'string' && b.name.trim() ? b.name.trim().slice(0, 120) : b.filename,
          url: `/uploads/${b.filename}`,
          filename: b.filename,
          size: Number(b.size) || 0,
          createdAt: b.createdAt || new Date().toISOString(),
        }))
    : [];

  const activeSkinId =
    typeof src.activeSkinId === 'string' && skins.some((s) => s.id === src.activeSkinId)
      ? src.activeSkinId
      : '';

  return {
    activeSkinId,
    background: {
      mode: validBgModes.has(bg.mode) ? bg.mode : 'none',
      preset: validPresets.has(bg.preset) ? bg.preset : 'aurora',
      imageUrl: sanitizeCssImageUrl(bg.imageUrl),
      dim: clampNum(bg.dim, 0, 92, DEFAULT_UI_STATE.background.dim),
      cardOpacity: clampNum(bg.cardOpacity, 20, 100, DEFAULT_UI_STATE.background.cardOpacity),
      blur: clampNum(bg.blur, 0, 28, DEFAULT_UI_STATE.background.blur),
    },
    themeVars: {
      accent: sanitizeHexColor(tv.accent, DEFAULT_UI_STATE.themeVars.accent),
      userBubble: sanitizeHexColor(tv.userBubble, DEFAULT_UI_STATE.themeVars.userBubble),
      fontSize: clampNum(tv.fontSize, 13, 19, DEFAULT_UI_STATE.themeVars.fontSize),
      radius: clampNum(tv.radius, 0, 26, DEFAULT_UI_STATE.themeVars.radius),
      fullWidth: Boolean(tv.fullWidth),
    },
    inlineCss: typeof src.inlineCss === 'string' ? src.inlineCss.slice(0, 200000) : '',
    skins,
    backgrounds,
  };
}

function getUiState() {
  if (uiStateCache) return uiStateCache;
  ensureUiDirs();
  try {
    if (fs.existsSync(UI_STATE_FILE)) {
      const raw = JSON.parse(fs.readFileSync(UI_STATE_FILE, 'utf8'));
      uiStateCache = normalizeUiState(raw);
      return uiStateCache;
    }
  } catch {
    // Fallback về cấu hình mặc định nếu file JSON lỗi
  }
  uiStateCache = normalizeUiState(DEFAULT_UI_STATE);
  return uiStateCache;
}

function saveUiState(nextState) {
  ensureUiDirs();
  const normalized = normalizeUiState(nextState);
  const tmpFile = `${UI_STATE_FILE}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpFile, JSON.stringify(normalized, null, 2), 'utf8');
  fs.renameSync(tmpFile, UI_STATE_FILE);
  uiStateCache = normalized;
  return normalized;
}

function buildActiveSkinBundle(stateObj) {
  const result = {
    skinMeta: null,
    skinCss: '',
    skinJsonConfig: null,
  };
  if (!stateObj.activeSkinId) return result;
  const skin = stateObj.skins.find((s) => s.id === stateObj.activeSkinId);
  if (!skin) return result;

  result.skinMeta = skin;
  if (skin.type === 'html') {
    return result;
  }

  const skinPath = path.join(SKINS_DIR, skin.filename);
  try {
    const rawContent = fs.readFileSync(skinPath, 'utf8');
    if (skin.type === 'css') {
      result.skinCss = rawContent;
    } else if (skin.type === 'json') {
      const parsed = JSON.parse(rawContent);
      if (parsed && typeof parsed === 'object') {
        result.skinJsonConfig = parsed;
        const varLines = [];
        if (parsed.vars && typeof parsed.vars === 'object') {
          for (const [k, v] of Object.entries(parsed.vars)) {
            if (/^--[a-zA-Z0-9_-]+$/.test(k) && typeof v === 'string' && !/[{};<>]/.test(v)) {
              varLines.push(`  ${k}: ${v};`);
            }
          }
        }
        const rootBlock = varLines.length ? `:root {\n${varLines.join('\n')}\n}\n` : '';
        const extraCss = typeof parsed.customCss === 'string' ? parsed.customCss : '';
        result.skinCss = rootBlock + extraCss;
      }
    }
  } catch {
    // ignore missing/corrupt skin file
  }
  return result;
}

function buildUiApiPayload() {
  const st = getUiState();
  const bundle = buildActiveSkinBundle(st);
  return {
    ...st,
    activeSkinType: bundle.skinMeta ? bundle.skinMeta.type : '',
    activeSkinName: bundle.skinMeta ? bundle.skinMeta.name : '',
    activeSkinCss: bundle.skinCss,
    activeSkinJson: bundle.skinJsonConfig,
    serverBootId: SERVER_BOOT_ID,
    serverPid: process.pid,
  };
}

function buildHtmlSkinRescueSnippet(skinName) {
  const safeTitle = JSON.stringify(skinName || 'Custom HTML UI');
  return `
<script>
(function(){
  if (window.__pocketAgyRescueMounted) return;
  window.__pocketAgyRescueMounted = true;
  if (sessionStorage.getItem('pocket_agy_hide_rescue') === '1') return;
  function mount() {
    var host = document.createElement('div');
    host.id = 'pocket-agy-rescue-host';
    host.style.cssText = 'all:initial;position:fixed;right:10px;top:calc(8px + env(safe-area-inset-top, 0px));z-index:2147483647;pointer-events:auto;';
    var root = host.attachShadow ? host.attachShadow({ mode: 'open' }) : host;
    var wrap = document.createElement('div');
    wrap.style.cssText = 'font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;font-size:12px;display:flex;align-items:center;gap:4px;background:rgba(15,19,26,0.88);color:#e2e8f0;border:1px solid rgba(96,165,250,0.45);border-radius:999px;padding:4px 8px;box-shadow:0 4px 14px rgba(0,0,0,0.5);backdrop-filter:blur(8px);';
    var resetBtn = document.createElement('button');
    resetBtn.type = 'button';
    resetBtn.textContent = '↩ UI Gốc';
    resetBtn.title = 'Đang chạy: ' + ${safeTitle} + ' — Bấm để quay về giao diện mặc định';
    resetBtn.style.cssText = 'all:unset;cursor:pointer;color:#93c5fd;font-weight:600;padding:2px 5px;font-size:11.5px;';
    resetBtn.onclick = function() {
      fetch('/api/ui/activate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ skinId: '' })
      }).finally(function() {
        window.location.href = '/';
      });
    };
    var hideBtn = document.createElement('button');
    hideBtn.type = 'button';
    hideBtn.textContent = '✕';
    hideBtn.title = 'Ẩn nút này tạm thời (vào /?default=1 nếu muốn mở lại cài đặt gốc)';
    hideBtn.style.cssText = 'all:unset;cursor:pointer;color:#94a3b8;padding:1px 4px;font-size:11px;border-left:1px solid rgba(148,163,184,0.25);';
    hideBtn.onclick = function() {
      sessionStorage.setItem('pocket_agy_hide_rescue', '1');
      host.remove();
    };
    wrap.appendChild(resetBtn);
    wrap.appendChild(hideBtn);
    root.appendChild(wrap);
    (document.body || document.documentElement).appendChild(host);
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mount);
  } else {
    mount();
  }
})();
</script>`;
}

function handleServeIndex(req, res, urlObj) {
  const forceDefault =
    urlObj &&
    (urlObj.searchParams.get('default') === '1' || urlObj.searchParams.get('safe') === '1');
  const skipRescue = urlObj && urlObj.searchParams.get('norescue') === '1';

  const uiState = getUiState();
  if (!forceDefault && uiState.activeSkinId) {
    const activeSkin = uiState.skins.find((s) => s.id === uiState.activeSkinId);
    if (activeSkin && activeSkin.type === 'html') {
      const customHtmlPath = path.join(SKINS_DIR, activeSkin.filename);
      if (fs.existsSync(customHtmlPath)) {
        fs.readFile(customHtmlPath, 'utf8', (err, htmlText) => {
          if (err) {
            serveDefaultIndexFile(req, res);
            return;
          }
          let finalHtml = htmlText;
          if (!skipRescue) {
            const snippet = buildHtmlSkinRescueSnippet(activeSkin.name);
            const bodyCloseIdx = finalHtml.toLowerCase().lastIndexOf('</body>');
            if (bodyCloseIdx !== -1) {
              finalHtml = `${finalHtml.slice(0, bodyCloseIdx)}${snippet}\n${finalHtml.slice(bodyCloseIdx)}`;
            } else {
              finalHtml += snippet;
            }
          }
          const buf = Buffer.from(finalHtml, 'utf8');
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-cache',
            'Content-Length': buf.length,
          });
          if (req.method === 'HEAD') {
            res.end();
            return;
          }
          res.end(buf);
        });
        return;
      }
    }
  }

  serveDefaultIndexFile(req, res);
}

function serveDefaultIndexFile(req, res) {
  fs.readFile(PUBLIC_INDEX, (err, content) => {
    if (err) {
      sendJson(res, 500, { error: 'Không tìm thấy file public/index.html.' });
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-cache',
      'Content-Length': content.length,
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    res.end(content);
  });
}

function handleServePublicAsset(req, res, filename) {
  if (!filename || path.basename(filename) !== filename || filename.includes('..')) {
    sendJson(res, 400, { error: 'Tên tài nguyên không hợp lệ.' });
    return;
  }
  const ext = path.extname(filename).toLowerCase();
  const mime = PUBLIC_ASSET_MIMES[ext];
  if (!mime) {
    sendJson(res, 404, { error: 'Tài nguyên không được hỗ trợ.' });
    return;
  }
  const fullPath = path.join(PUBLIC_DIR, filename);
  fs.readFile(fullPath, (err, content) => {
    if (err) {
      sendJson(res, 404, { error: 'Không tìm thấy tài nguyên yêu cầu.' });
      return;
    }
    res.writeHead(200, {
      'Content-Type': mime,
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'Content-Length': content.length,
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    res.end(content);
  });
}

function handleServeUploadedBackground(req, res, pathname) {
  let rawName = '';
  try {
    rawName = decodeURIComponent(pathname.slice('/uploads/'.length));
  } catch {
    sendJson(res, 400, { error: 'Tên file không hợp lệ.' });
    return;
  }
  if (!rawName || path.basename(rawName) !== rawName || rawName.includes('..')) {
    sendJson(res, 400, { error: 'Tên file không hợp lệ.' });
    return;
  }
  const ext = path.extname(rawName).toLowerCase();
  const mime = EXT_TO_BG_MIME[ext];
  if (!mime) {
    sendJson(res, 404, { error: 'Định dạng file không được hỗ trợ.' });
    return;
  }
  const filePath = path.join(BG_DIR, rawName);
  fs.stat(filePath, (statErr, stats) => {
    if (statErr || !stats.isFile()) {
      sendJson(res, 404, { error: 'Không tìm thấy ảnh nền.' });
      return;
    }
    res.writeHead(200, {
      'Content-Type': mime,
      'Content-Length': stats.size,
      'Cache-Control': 'public, max-age=604800, immutable',
      'X-Content-Type-Options': 'nosniff',
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    const stream = fs.createReadStream(filePath);
    stream.on('error', () => {
      if (!res.writableEnded) res.end();
    });
    stream.pipe(res);
  });
}

function handleServeActiveCss(req, res, urlObj) {
  if (urlObj && urlObj.searchParams.get('safe') === '1') {
    res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end('/* safe mode */');
    return;
  }
  const st = getUiState();
  const bundle = buildActiveSkinBundle(st);
  const combined = [bundle.skinCss || '', st.inlineCss || ''].filter(Boolean).join('\n\n');
  const buf = Buffer.from(combined, 'utf8');
  res.writeHead(200, {
    'Content-Type': 'text/css; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': buf.length,
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  res.end(buf);
}

async function handlePostUiConfig(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendJson(res, err.statusCode || 400, { error: err.message });
    return;
  }

  const cur = getUiState();
  const next = {
    ...cur,
    background: body.background ? { ...cur.background, ...body.background } : cur.background,
    themeVars: body.themeVars ? { ...cur.themeVars, ...body.themeVars } : cur.themeVars,
    inlineCss: typeof body.inlineCss === 'string' ? body.inlineCss : cur.inlineCss,
    activeSkinId: typeof body.activeSkinId === 'string' ? body.activeSkinId : cur.activeSkinId,
  };

  if (body.resetDefault === true) {
    next.activeSkinId = '';
    next.background = { ...DEFAULT_UI_STATE.background };
    next.themeVars = { ...DEFAULT_UI_STATE.themeVars };
    next.inlineCss = '';
  }

  saveUiState(next);
  sendJson(res, 200, buildUiApiPayload());
}

async function handlePostUiBackground(req, res) {
  const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  const rawFilenameHeader = String(req.headers['x-filename'] || 'background.jpg');
  let originalName = 'background';
  try {
    originalName = decodeURIComponent(rawFilenameHeader).replace(/[^\w.\- ()\u00C0-\u1EF9]/g, '_');
  } catch {
    originalName = 'background';
  }

  const ext = BG_MIME_TO_EXT[contentType] || path.extname(originalName).toLowerCase();
  if (!EXT_TO_BG_MIME[ext]) {
    sendJson(res, 400, {
      error: 'Chỉ hỗ trợ ảnh JPG, PNG, WEBP, GIF hoặc AVIF.',
    });
    return;
  }

  let buf;
  try {
    buf = await readRawBody(req, MAX_BG_UPLOAD_BYTES);
  } catch (err) {
    sendJson(res, err.statusCode || 400, { error: err.message });
    return;
  }

  if (!buf || buf.length === 0) {
    sendJson(res, 400, { error: 'File ảnh tải lên bị trống.' });
    return;
  }

  ensureUiDirs();
  const id = `bg_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const filename = `${id}${ext}`;
  const fullPath = path.join(BG_DIR, filename);

  try {
    fs.writeFileSync(fullPath, buf);
  } catch (err) {
    sendJson(res, 500, { error: `Không thể lưu ảnh trên server: ${err.message}` });
    return;
  }

  const cur = getUiState();
  const bgItem = {
    id,
    name: originalName.slice(0, 100),
    url: `/uploads/${filename}`,
    filename,
    size: buf.length,
    createdAt: new Date().toISOString(),
  };

  const next = {
    ...cur,
    backgrounds: [bgItem, ...cur.backgrounds],
    background: {
      ...cur.background,
      mode: 'image',
      imageUrl: bgItem.url,
    },
  };

  saveUiState(next);
  sendJson(res, 200, buildUiApiPayload());
}

function handleDeleteUiBackground(urlObj, res) {
  const id = urlObj.searchParams.get('id') || '';
  const cur = getUiState();
  const found = cur.backgrounds.find((b) => b.id === id);
  if (!found) {
    sendJson(res, 404, { error: 'Không tìm thấy ảnh nền cần xóa.' });
    return;
  }

  const filePath = path.join(BG_DIR, found.filename);
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    // ignore
  }

  const remaining = cur.backgrounds.filter((b) => b.id !== id);
  const isCurrent = cur.background.mode === 'image' && cur.background.imageUrl === found.url;
  const next = {
    ...cur,
    backgrounds: remaining,
    background: isCurrent
      ? {
          ...cur.background,
          mode: remaining.length > 0 ? 'image' : 'none',
          imageUrl: remaining.length > 0 ? remaining[0].url : '',
        }
      : cur.background,
  };

  saveUiState(next);
  sendJson(res, 200, buildUiApiPayload());
}

async function handlePostUiSkin(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendJson(res, err.statusCode || 400, { error: err.message });
    return;
  }

  const rawName = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : 'custom-ui.css';
  const content = typeof body.content === 'string' ? body.content : '';
  const updateId = typeof body.id === 'string' ? body.id.trim() : '';
  const activate = body.activate !== false;

  if (!content.trim()) {
    sendJson(res, 400, { error: 'Nội dung file code giao diện không được để trống.' });
    return;
  }

  let ext = path.extname(rawName).toLowerCase();
  if (!['.css', '.html', '.htm', '.json'].includes(ext)) {
    const trimmed = content.trim();
    if (/^<!doctype html|^<html/i.test(trimmed)) {
      ext = '.html';
    } else if (trimmed.startsWith('{')) {
      ext = '.json';
    } else {
      ext = '.css';
    }
  }
  if (ext === '.htm') ext = '.html';
  const skinType = ext.slice(1);

  if (skinType === 'json') {
    try {
      JSON.parse(content);
    } catch (jsonErr) {
      sendJson(res, 400, { error: `File JSON không hợp lệ: ${jsonErr.message}` });
      return;
    }
  }

  ensureUiDirs();
  const cur = getUiState();
  const existing = updateId ? cur.skins.find((s) => s.id === updateId) : null;

  const id = existing ? existing.id : `skin_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const filename = `${id}.${skinType}`;
  const fullPath = path.join(SKINS_DIR, filename);

  if (existing && existing.filename !== filename) {
    try {
      const oldPath = path.join(SKINS_DIR, existing.filename);
      if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath);
    } catch {
      // ignore
    }
  }

  const byteSize = Buffer.byteLength(content, 'utf8');
  try {
    fs.writeFileSync(fullPath, content, 'utf8');
  } catch (err) {
    sendJson(res, 500, { error: `Không thể lưu file giao diện: ${err.message}` });
    return;
  }

  const displayName =
    rawName.endsWith(`.${skinType}`) || (skinType === 'html' && rawName.endsWith('.htm'))
      ? rawName.slice(0, 100)
      : `${rawName.slice(0, 90)}.${skinType}`;

  const skinItem = {
    id,
    name: displayName,
    type: skinType,
    filename,
    size: byteSize,
    createdAt: new Date().toISOString(),
  };

  const nextSkins = existing
    ? cur.skins.map((s) => (s.id === id ? skinItem : s))
    : [skinItem, ...cur.skins];

  const next = {
    ...cur,
    skins: nextSkins,
    activeSkinId: activate ? id : cur.activeSkinId,
  };

  saveUiState(next);
  sendJson(res, 200, {
    ...buildUiApiPayload(),
    savedSkin: skinItem,
  });
}

function handleGetUiSkinContent(urlObj, res) {
  const id = urlObj.searchParams.get('id') || '';
  const cur = getUiState();
  const found = cur.skins.find((s) => s.id === id);
  if (!found) {
    sendJson(res, 404, { error: 'Không tìm thấy file giao diện yêu cầu.' });
    return;
  }
  const fullPath = path.join(SKINS_DIR, found.filename);
  try {
    const content = fs.readFileSync(fullPath, 'utf8');
    sendJson(res, 200, { skin: found, content });
  } catch (err) {
    sendJson(res, 500, { error: `Không thể đọc file giao diện: ${err.message}` });
  }
}

async function handlePostUiActivate(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendJson(res, err.statusCode || 400, { error: err.message });
    return;
  }

  const targetId = typeof body.skinId === 'string' ? body.skinId.trim() : '';
  const cur = getUiState();
  if (targetId && !cur.skins.some((s) => s.id === targetId)) {
    sendJson(res, 404, { error: 'Không tìm thấy bản giao diện cần kích hoạt.' });
    return;
  }

  saveUiState({
    ...cur,
    activeSkinId: targetId,
  });

  sendJson(res, 200, buildUiApiPayload());
}

function handleDeleteUiSkin(urlObj, res) {
  const id = urlObj.searchParams.get('id') || '';
  const cur = getUiState();
  const found = cur.skins.find((s) => s.id === id);
  if (!found) {
    sendJson(res, 404, { error: 'Không tìm thấy bản giao diện cần xóa.' });
    return;
  }

  try {
    const fullPath = path.join(SKINS_DIR, found.filename);
    if (fs.existsSync(fullPath)) fs.unlinkSync(fullPath);
  } catch {
    // ignore
  }

  const next = {
    ...cur,
    skins: cur.skins.filter((s) => s.id !== id),
    activeSkinId: cur.activeSkinId === id ? '' : cur.activeSkinId,
  };

  saveUiState(next);
  sendJson(res, 200, buildUiApiPayload());
}

function handleServeMarked(req, res) {
  const sendBuffer = (buf) => {
    res.writeHead(200, {
      'Content-Type': 'application/javascript; charset=utf-8',
      'Cache-Control': 'public, max-age=86400',
      'Content-Length': buf.length,
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    res.end(buf);
  };

  if (markedJsCache) {
    sendBuffer(markedJsCache);
    return;
  }

  fs.readFile(PUBLIC_MARKED, (err, content) => {
    if (err) {
      sendJson(res, 404, { error: 'Không tìm thấy file public/marked.min.js.' });
      return;
    }
    markedJsCache = content;
    sendBuffer(content);
  });
}

// ===== MODELS, CUSTOM MODELS & SUBAGENTS API =====
async function handleGetModels(urlObj, res) {
  const forceRefresh = urlObj.searchParams.get('refresh') === '1';
  if (modelsCache && !forceRefresh) {
    sendJson(res, 200, {
      models: subagentsStore.mergeModelsWithCustom(modelsCache),
      customModels: subagentsStore.getCustomModels(),
      cached: true,
    });
    return;
  }

  try {
    const cliModels = await fetchModelsFromCli();
    sendJson(res, 200, {
      models: subagentsStore.mergeModelsWithCustom(cliModels),
      customModels: subagentsStore.getCustomModels(),
      cached: false,
    });
  } catch (err) {
    const fallbackBase = modelsCache || [{ id: 'Auto', label: 'Auto (Mặc định)' }];
    sendJson(res, 200, {
      warning: err.message || 'Không thể tải danh sách models từ CLI, đang dùng danh sách dự phòng.',
      models: subagentsStore.mergeModelsWithCustom(fallbackBase),
      customModels: subagentsStore.getCustomModels(),
      cached: true,
    });
  }
}

async function handlePostCustomModel(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendJson(res, err.statusCode || 400, { error: err.message });
    return;
  }

  try {
    const saved = await subagentsStore.upsertCustomModel(body);
    const base = modelsCache || [{ id: 'Auto', label: 'Auto (Mặc định)' }];
    sendJson(res, 200, {
      ok: true,
      model: saved,
      models: subagentsStore.mergeModelsWithCustom(base),
      customModels: subagentsStore.getCustomModels(),
    });
  } catch (err) {
    sendJson(res, err.statusCode || 400, { error: err.message });
  }
}

async function handleDeleteCustomModel(urlObj, res) {
  const id = urlObj.searchParams.get('id') || '';
  try {
    await subagentsStore.deleteCustomModel(id);
    const base = modelsCache || [{ id: 'Auto', label: 'Auto (Mặc định)' }];
    sendJson(res, 200, {
      ok: true,
      models: subagentsStore.mergeModelsWithCustom(base),
      customModels: subagentsStore.getCustomModels(),
    });
  } catch (err) {
    sendJson(res, err.statusCode || 400, { error: err.message });
  }
}

function handleGetSubagents(res) {
  sendJson(res, 200, subagentsStore.getSnapshot());
}

async function handlePostSubagent(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendJson(res, err.statusCode || 400, { error: err.message });
    return;
  }

  try {
    const saved = await subagentsStore.upsertSubagent(body);
    destroyMatchingIdleWorkers(
      (w) => {
        if (w.subagentHandle !== saved.handle) return false;
        const ownerTab = w.tabId ? tabsStore.getTabMeta(w.tabId) : null;
        const expectedModel =
          saved.model && saved.model !== 'Auto'
            ? saved.model
            : (ownerTab && ownerTab.model ? ownerTab.model : 'Auto');
        return w.model !== expectedModel || w.mode !== saved.mode || w.effort !== saved.effort;
      },
      'subagent_config_updated'
    );
    sendJson(res, 200, {
      ok: true,
      subagent: saved,
      ...subagentsStore.getSnapshot(),
    });
  } catch (err) {
    sendJson(res, err.statusCode || 400, { error: err.message });
  }
}

async function handleDeleteSubagent(urlObj, res) {
  const target = urlObj.searchParams.get('id') || urlObj.searchParams.get('handle') || '';
  const existing = subagentsStore.findSubagent(target);
  try {
    await subagentsStore.deleteSubagent(target);
    const deletedHandle = existing ? existing.handle : target.replace(/^@+/, '').toLowerCase();
    if (deletedHandle) {
      destroyMatchingIdleWorkers((w) => w.subagentHandle === deletedHandle, 'subagent_deleted');
      await tabsStore.clearDeletedSubagentFromTabs(deletedHandle).catch(() => {});
    }
    sendJson(res, 200, {
      ok: true,
      ...subagentsStore.getSnapshot(),
    });
  } catch (err) {
    sendJson(res, err.statusCode || 400, { error: err.message });
  }
}

async function handleResetStarterSubagents(res) {
  try {
    const snap = await subagentsStore.resetStarterSubagents();
    sendJson(res, 200, { ok: true, ...snap });
  } catch (err) {
    sendJson(res, 500, { error: err.message });
  }
}

// ===== TABS API =====
function serializeTurnSummary(turnRecord) {
  if (!turnRecord) return null;
  return {
    turnId: turnRecord.turnId,
    tabId: turnRecord.tabId,
    prompt: turnRecord.displayPrompt,
    cwd: turnRecord.cwd,
    model: turnRecord.model,
    mode: turnRecord.mode,
    effort: turnRecord.effort,
    tier: turnRecord.tier || '',
    sessionId: turnRecord.isSubagent ? '' : turnRecord.sessionId,
    subagentSessionId: turnRecord.isSubagent ? (turnRecord.subagentSessionId || '') : '',
    isSubagent: Boolean(turnRecord.isSubagent),
    subagent: turnRecord.subagentMeta || null,
    activeSubagentHandle:
      turnRecord.activeSubagentHandleAfterTurn !== undefined
        ? turnRecord.activeSubagentHandleAfterTurn
        : '',
    contextTokens: turnRecord.acc.contextTokens || 0,
    tokenBreakdown: turnRecord.acc.tokenBreakdown || null,
    startedAt: turnRecord.startedAt,
    finishedAt: turnRecord.finishedAt,
    completed: turnRecord.completed,
    stoppedByUser: turnRecord.stoppedByUser,
    lastSeq: turnRecord.nextSeq - 1,
  };
}

async function handleGetTabs(urlObj, res) {
  const id = (urlObj.searchParams.get('id') || '').trim();
  const activate = urlObj.searchParams.get('activate') === '1';
  const includeActive = urlObj.searchParams.get('includeActive') === '1';

  try {
    if (id) {
      const pendingTurn = turnsByTabId.get(id);
      if (pendingTurn && pendingTurn.persistencePromise) {
        await pendingTurn.persistencePromise;
      }
      const detail = await tabsStore.getTabDetail(id, { activate });
      sendJson(res, 200, {
        ...detail,
        runningTabIds: getRunningTabIds(),
        slots: getSlotSnapshot(),
        activeTurn: pendingTurn && !pendingTurn.completed ? serializeTurnSummary(pendingTurn) : null,
      });
      return;
    }

    const snap = tabsStore.getIndexSnapshot();
    let activeDetail = null;
    if (includeActive && snap.activeTabId) {
      const pendingTurn = turnsByTabId.get(snap.activeTabId);
      if (pendingTurn && pendingTurn.persistencePromise) {
        await pendingTurn.persistencePromise;
      }
      activeDetail = await tabsStore.getTabDetail(snap.activeTabId);
    }

    sendJson(res, 200, {
      ...snap,
      runningTabIds: getRunningTabIds(),
      slots: getSlotSnapshot(),
      activeDetail,
    });
  } catch (err) {
    sendJson(res, err.statusCode || 400, { error: err.message });
  }
}

async function handlePostCreateTab(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendJson(res, err.statusCode || 400, { error: err.message });
    return;
  }

  try {
    const created = await tabsStore.createTab(body);
    sendJson(res, 200, {
      ok: true,
      ...created,
      runningTabIds: getRunningTabIds(),
      slots: getSlotSnapshot(),
    });
  } catch (err) {
    sendJson(res, err.statusCode || 400, { error: err.message });
  }
}

async function handlePatchTab(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendJson(res, err.statusCode || 400, { error: err.message });
    return;
  }

  const id = typeof body.id === 'string' ? body.id.trim() : '';
  if (!isSafeId(id)) {
    sendJson(res, 400, { error: 'Mã Tab không hợp lệ.' });
    return;
  }

  if (typeof body.model === 'string' && body.model.trim() && body.model.trim() !== 'Auto') {
    const mCheck = validateModelId(body.model.trim());
    if (!mCheck.ok) {
      sendJson(res, 400, { error: mCheck.error });
      return;
    }
    body.model = mCheck.id;
  }

  try {
    const updated = await tabsStore.updateTabMeta(id, body);
    if (updated && updated.tab) {
      const t = updated.tab;
      destroyMatchingIdleWorkers((w) => {
        if (w.tabId !== id) return false;
        if (!w.subagentHandle) {
          return w.cwd !== t.cwd || w.model !== t.model || w.mode !== t.mode || w.effort !== t.effort;
        }
        const sa = subagentsStore.findSubagent(w.subagentHandle);
        const expectedSaModel = sa && sa.model && sa.model !== 'Auto' ? sa.model : t.model;
        return w.cwd !== t.cwd || w.model !== expectedSaModel;
      }, 'tab_config_updated');
    }
    sendJson(res, 200, {
      ok: true,
      ...updated,
      runningTabIds: getRunningTabIds(),
      slots: getSlotSnapshot(),
    });
  } catch (err) {
    sendJson(res, err.statusCode || 400, { error: err.message });
  }
}

async function handlePostImportTab(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendJson(res, err.statusCode || 400, { error: err.message });
    return;
  }

  const targetId = typeof body.id === 'string' && isSafeId(body.id)
    ? body.id
    : tabsStore.getActiveOrDefaultTab().id;

  try {
    const imported = await tabsStore.importLegacySessionToTab(targetId, body);
    sendJson(res, 200, {
      ok: true,
      ...imported,
      runningTabIds: getRunningTabIds(),
      slots: getSlotSnapshot(),
    });
  } catch (err) {
    sendJson(res, err.statusCode || 400, { error: err.message });
  }
}

async function handleDeleteTab(urlObj, res) {
  const id = (urlObj.searchParams.get('id') || '').trim();
  if (!isSafeId(id)) {
    sendJson(res, 400, { error: 'Mã Tab cần xóa không hợp lệ.' });
    return;
  }

  // Chỉ dừng tiến trình của đúng Tab bị xóa, tuyệt đối không ảnh hưởng các Tab khác
  const runningOnTab = turnsByTabId.get(id);
  if (runningOnTab && !runningOnTab.completed) {
    stopSingleTurn(runningOnTab, 'tab_deleted');
  }
  turnsByTabId.delete(id);

  destroyMatchingIdleWorkers((w) => w.tabId === id, 'tab_deleted');

  try {
    const result = await tabsStore.deleteTabPermanently(id);
    sendJson(res, 200, {
      ok: true,
      ...result,
      runningTabIds: getRunningTabIds(),
      slots: getSlotSnapshot(),
    });
  } catch (err) {
    sendJson(res, err.statusCode || 400, { error: err.message });
  }
}

// ===== SPAWN AGY WORKERS (WARM WORKER POOL CHO CẢ TAB CHÍNH & SUBAGENT) =====
function createPersistentWorker({ tabId, subagentHandle = '', cwd, model, mode, effort, sessionId }) {
  const attachmentsDir = attachmentsStore.getAttachmentsDir();
  fs.mkdirSync(attachmentsDir, { recursive: true });

  const args = [
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--mode', mode,
    '--add-dir', attachmentsDir,
  ];

  if (model && model !== 'Auto') {
    args.push('--model', model);
  }
  if (effort && effort !== 'Default') {
    args.push('--effort', effort);
  }
  if (sessionId) {
    args.push('--resume', sessionId);
  }

  const child = spawn(resolveAgyBin(), args, {
    cwd,
    env: buildChildEnv(),
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const worker = {
    child,
    tabId: tabId || '',
    subagentHandle: subagentHandle || '',
    cwd,
    model,
    mode,
    effort,
    tier: getModelTier(model, effort),
    unusedNewSession: !sessionId, // worker mới tinh, chưa phục vụ lượt nào và chưa gắn phiên -> có thể nhận tin nhắn đầu của phiên mới
    sessionId: sessionId || '',
    lastUsedAt: Date.now(),
    initInfo: null,
    currentTurn: null,
    idleTimer: null,
    killTimer: null,
    stdoutBuffer: '',
    stderrBuffer: '',
    stdoutDecoder: new StringDecoder('utf8'),
    stderrDecoder: new StringDecoder('utf8'),
  };

  persistentWorkers.push(worker);

  child.stdin.on('error', () => {});

  const handleStdoutLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    let parsed = null;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      if (worker.currentTurn) {
        worker.currentTurn.onRaw(trimmed.replace(ANSI_REGEX, ''));
      }
      return;
    }

    if (parsed && typeof parsed === 'object') {
      const cid =
        parsed.conversation_id ||
        (parsed.step_update && parsed.step_update.conversation_id) ||
        (parsed.result && parsed.result.conversation_id);
      if (typeof cid === 'string' && cid.trim()) {
        worker.sessionId = cid.trim();
      }
      if (parsed.event === 'init' && parsed.init) {
        worker.initInfo = parsed.init;
      }
    }

    if (worker.currentTurn) {
      worker.currentTurn.onAgyEvent(parsed);
    }
  };

  const handleStderrLine = (line) => {
    const cleaned = line.replace(ANSI_REGEX, '').split('\r').pop().trim();
    if (!cleaned) return;
    if (worker.currentTurn) {
      worker.currentTurn.onStderr(cleaned);
    }
  };

  child.stdout.on('data', (chunk) => {
    worker.stdoutBuffer += worker.stdoutDecoder.write(chunk);
    let newlineIndex;
    while ((newlineIndex = worker.stdoutBuffer.indexOf('\n')) !== -1) {
      const line = worker.stdoutBuffer.slice(0, newlineIndex);
      worker.stdoutBuffer = worker.stdoutBuffer.slice(newlineIndex + 1);
      handleStdoutLine(line);
    }
  });

  child.stderr.on('data', (chunk) => {
    worker.stderrBuffer += worker.stderrDecoder.write(chunk);
    let newlineIndex;
    while ((newlineIndex = worker.stderrBuffer.indexOf('\n')) !== -1) {
      const line = worker.stderrBuffer.slice(0, newlineIndex);
      worker.stderrBuffer = worker.stderrBuffer.slice(newlineIndex + 1);
      handleStderrLine(line);
    }
  });

  let finalized = false;
  const finalizeWorkerExit = (code, signal, procErr) => {
    if (finalized) return;
    finalized = true;

    const restOut = worker.stdoutBuffer + worker.stdoutDecoder.end();
    worker.stdoutBuffer = '';
    if (restOut.trim()) {
      for (const ln of restOut.split('\n')) {
        handleStdoutLine(ln);
      }
    }

    const restErr = worker.stderrBuffer + worker.stderrDecoder.end();
    worker.stderrBuffer = '';
    if (restErr.trim()) {
      for (const ln of restErr.split('\n')) {
        handleStderrLine(ln);
      }
    }

    if (worker.idleTimer) {
      clearTimeout(worker.idleTimer);
      worker.idleTimer = null;
    }
    if (worker.killTimer) {
      clearTimeout(worker.killTimer);
      worker.killTimer = null;
    }
    const poolIdx = persistentWorkers.indexOf(worker);
    if (poolIdx !== -1) {
      persistentWorkers.splice(poolIdx, 1);
    }

    if (worker.currentTurn) {
      const turn = worker.currentTurn;
      worker.currentTurn = null;
      turn.onWorkerClosed(code, signal, procErr);
    }
  };

  child.on('error', (err) => {
    finalizeWorkerExit(null, null, err);
  });

  child.on('close', (code, signal) => {
    finalizeWorkerExit(code, signal, null);
  });

  return worker;
}

function canReusePersistentWorker(worker, { tabId = '', subagentHandle = '', cwd, model, mode, effort, sessionId }) {
  if (!worker || worker.currentTurn) return false;
  const { child } = worker;
  if (!child || child.exitCode !== null || child.signalCode !== null) return false;
  if (!child.stdin || child.stdin.destroyed || !child.stdin.writable) return false;
  if (sessionId) {
    if (!worker.sessionId || worker.sessionId !== sessionId) return false;
  } else if (!(worker.unusedNewSession && tabId && worker.tabId === tabId)) {
    // Chưa có phiên: chỉ tái dùng worker mới tinh được dựng sẵn cho đúng Tab này
    return false;
  }
  if ((worker.subagentHandle || '') !== (subagentHandle || '')) return false;

  return (
    worker.cwd === cwd &&
    worker.model === model &&
    worker.mode === mode &&
    worker.effort === effort
  );
}

function findReusableWorker(desiredConfig) {
  for (const w of persistentWorkers) {
    if (canReusePersistentWorker(w, desiredConfig)) {
      return w;
    }
  }
  return null;
}

/**
 * Chạy tiến trình one-shot độc lập (dùng cho: Subagent cô lập không --resume, Tab song song thứ 2, hoặc Fallback -p)
 * Luôn cấp quyền đọc kho đính kèm bằng `--add-dir <ATTACHMENTS_DIR>`.
 */
function runOneShotTurn({
  turnRecord,
  rawPrompt,
  targetCwd,
  mode,
  model,
  effort,
  sessionId,
  isFallback = false,
}) {
  const attachmentsDir = attachmentsStore.getAttachmentsDir();
  fs.mkdirSync(attachmentsDir, { recursive: true });

  const useStdinForPrompt = Buffer.byteLength(rawPrompt, 'utf8') > MAX_INLINE_PROMPT_BYTES;
  const args = [];

  if (useStdinForPrompt) {
    args.push('--input-format', 'text');
  } else {
    args.push(`-p=${rawPrompt}`);
  }

  args.push('--output-format', 'stream-json');
  args.push('--mode', mode);
  args.push('--add-dir', attachmentsDir);

  if (model && model !== 'Auto') {
    args.push('--model', model);
  }
  if (effort && effort !== 'Default') {
    args.push('--effort', effort);
  }
  if (sessionId) {
    args.push('--resume', sessionId);
  }

  let child;
  try {
    child = spawn(resolveAgyBin(), args, {
      cwd: targetCwd,
      env: buildChildEnv(),
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (err) {
    emitTurnEvent(turnRecord, { type: 'error', error: `Không thể khởi chạy agy: ${err.message}` });
    emitTurnEvent(turnRecord, { type: 'done', code: 1, signal: null, stoppedByUser: false, fallback: isFallback });
    return;
  }

  const job = {
    turnId: turnRecord.turnId,
    tabId: turnRecord.tabId,
    child,
    stoppedByUser: Boolean(turnRecord.stoppedByUser),
    completed: false,
    killTimer: null,
  };
  activeOneShotJobs.set(turnRecord.turnId, job);

  turnRecord.cancelExecution = () => {
    job.stoppedByUser = true;
    job.killTimer = terminateChildProcess(job.child, job.killTimer);
    return true;
  };

  child.stdin.on('error', () => {});
  if (useStdinForPrompt) {
    child.stdin.end(rawPrompt, 'utf8');
  } else {
    child.stdin.end();
  }

  const stdoutDecoder = new StringDecoder('utf8');
  const stderrDecoder = new StringDecoder('utf8');
  let stdoutBuffer = '';
  let stderrBuffer = '';

  const processStdoutLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const parsed = JSON.parse(trimmed);
      if (
        job.stoppedByUser &&
        parsed &&
        parsed.event === 'result' &&
        parsed.result &&
        (parsed.result.finished_reason === 'interrupted' || /context canceled/i.test(parsed.result.error || ''))
      ) {
        return;
      }
      emitTurnEvent(turnRecord, { type: 'agy', data: parsed });
    } catch {
      emitTurnEvent(turnRecord, { type: 'raw', text: trimmed.replace(ANSI_REGEX, '') });
    }
  };

  const processStderrLine = (line) => {
    const cleaned = line.replace(ANSI_REGEX, '').split('\r').pop().trim();
    if (!cleaned) return;
    if (job.stoppedByUser && /context canceled/i.test(cleaned)) return;
    emitTurnEvent(turnRecord, { type: 'stderr', text: cleaned });
  };

  child.stdout.on('data', (chunk) => {
    stdoutBuffer += stdoutDecoder.write(chunk);
    let newlineIndex;
    while ((newlineIndex = stdoutBuffer.indexOf('\n')) !== -1) {
      const line = stdoutBuffer.slice(0, newlineIndex);
      stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
      processStdoutLine(line);
    }
  });

  child.stderr.on('data', (chunk) => {
    stderrBuffer += stderrDecoder.write(chunk);
    let newlineIndex;
    while ((newlineIndex = stderrBuffer.indexOf('\n')) !== -1) {
      const line = stderrBuffer.slice(0, newlineIndex);
      stderrBuffer = stderrBuffer.slice(newlineIndex + 1);
      processStderrLine(line);
    }
  });

  let finished = false;
  const cleanupJob = () => {
    if (job.killTimer) {
      clearTimeout(job.killTimer);
      job.killTimer = null;
    }
    activeOneShotJobs.delete(turnRecord.turnId);
  };

  child.on('error', (err) => {
    if (finished) return;
    finished = true;
    job.completed = true;
    cleanupJob();
    emitTurnEvent(turnRecord, { type: 'error', error: `Lỗi tiến trình agy: ${err.message}` });
    emitTurnEvent(turnRecord, {
      type: 'done',
      code: 1,
      signal: null,
      stoppedByUser: Boolean(job.stoppedByUser || turnRecord.stoppedByUser),
      fallback: isFallback,
    });
  });

  child.on('close', (code, signal) => {
    if (finished) return;
    finished = true;
    job.completed = true;

    const restOut = stdoutBuffer + stdoutDecoder.end();
    stdoutBuffer = '';
    if (restOut.trim()) {
      for (const ln of restOut.split('\n')) {
        processStdoutLine(ln);
      }
    }

    const restErr = stderrBuffer + stderrDecoder.end();
    stderrBuffer = '';
    if (restErr.trim()) {
      for (const ln of restErr.split('\n')) {
        processStderrLine(ln);
      }
    }

    const stoppedByUser = Boolean(job.stoppedByUser || turnRecord.stoppedByUser);
    cleanupJob();

    emitTurnEvent(turnRecord, {
      type: 'done',
      code,
      signal,
      stoppedByUser,
      fallback: isFallback,
    });
  });
}

/**
 * GET /api/turn/status?tabId=...
 */
function handleGetTurnStatus(urlObj, res) {
  const requestedTabId = (urlObj.searchParams.get('tabId') || '').trim();
  const runningTabIds = getRunningTabIds();
  const targetTurn = requestedTabId
    ? turnsByTabId.get(requestedTabId) || null
    : latestTurn;

  if (!targetTurn) {
    sendJson(res, 200, {
      hasTurn: false,
      busy: false,
      globalBusy: runningTabIds.length > 0,
      runningTabIds,
      maxConcurrentTurns: MAX_CONCURRENT_TURNS,
      slots: getSlotSnapshot(),
      turn: null,
    });
    return;
  }

  sendJson(res, 200, {
    hasTurn: true,
    busy: !targetTurn.completed,
    globalBusy: runningTabIds.length > 0,
    runningTabIds,
    maxConcurrentTurns: MAX_CONCURRENT_TURNS,
    slots: getSlotSnapshot(),
    turn: serializeTurnSummary(targetTurn),
  });
}

/**
 * GET /api/turn/stream?turnId=...&since=...
 */
function handleGetTurnStream(req, urlObj, res) {
  const requestedTurnId = (urlObj.searchParams.get('turnId') || '').trim();
  const requestedTabId = (urlObj.searchParams.get('tabId') || '').trim();
  const rawSince = Number.parseInt(urlObj.searchParams.get('since') || '0', 10);
  const sinceSeq = Number.isFinite(rawSince) && rawSince > 0 ? rawSince : 0;

  let targetTurn = null;
  if (requestedTurnId) {
    targetTurn = turnsById.get(requestedTurnId) || null;
  } else if (requestedTabId) {
    targetTurn = turnsByTabId.get(requestedTabId) || null;
  } else {
    targetTurn = latestTurn;
  }

  if (!targetTurn) {
    sendJson(res, 404, { error: 'Không tìm thấy lượt chạy yêu cầu trên server.' });
    return;
  }

  subscribeToTurn(targetTurn, req, res, sinceSeq);
}

/**
 * POST /api/chat -> Chạy lượt hội thoại đa Tab, hỗ trợ Subagent cô lập & đính kèm file
 */
async function handlePostChat(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendJson(res, err.statusCode || 400, { error: err.message });
    return;
  }

  const requestedTabId = typeof body.tabId === 'string' && body.tabId.trim() ? body.tabId.trim() : '';
  let tabMeta = requestedTabId
    ? tabsStore.getTabMeta(requestedTabId)
    : tabsStore.getActiveOrDefaultTab();

  if (requestedTabId && !tabMeta) {
    sendJson(res, 404, { error: 'Không tìm thấy Tab hội thoại yêu cầu.' });
    return;
  }
  if (!tabMeta) {
    const created = await tabsStore.createTab();
    tabMeta = created.tab;
  }

  const tabId = tabMeta.id;
  const existingTabTurn = turnsByTabId.get(tabId);
  if (pendingChatSetups.has(tabId) || (existingTabTurn && !existingTabTurn.completed)) {
    sendJson(res, 409, {
      error: 'Tab này đang có tiến trình agy chạy. Vui lòng chờ hoàn tất hoặc bấm Dừng.',
      activeTurnId: existingTabTurn ? existingTabTurn.turnId : null,
      tabId,
      runningTabIds: getRunningTabIds(),
      slots: getSlotSnapshot(),
    });
    return;
  }

  if (getActiveTurnCount() >= MAX_CONCURRENT_TURNS) {
    sendJson(res, 409, {
      error: `Đã đạt giới hạn tối đa ${MAX_CONCURRENT_TURNS} tiến trình chạy đồng thời để bảo vệ RAM Termux. Vui lòng chờ một Tab hoàn tất hoặc bấm Dừng.`,
      maxConcurrentTurns: MAX_CONCURRENT_TURNS,
      slots: getSlotSnapshot(),
      runningTabIds: getRunningTabIds(),
    });
    return;
  }

  pendingChatSetups.set(tabId, null);

  try {
    const rawUserInput = typeof body.prompt === 'string' ? body.prompt.replace(/\0/g, '') : '';
    const { verifiedAttachments, promptPrefix } = attachmentsStore.resolveAttachmentsForPrompt(body.attachments);

    if (!rawUserInput.trim() && verifiedAttachments.length === 0) {
      sendJson(res, 400, { error: 'Nội dung prompt hoặc tệp đính kèm không được để trống.' });
      return;
    }

    const targetCwd = typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : tabMeta.cwd;
    if (!targetCwd || !fs.existsSync(targetCwd)) {
      sendJson(res, 400, { error: `Thư mục làm việc không tồn tại: ${targetCwd || '(trống)'}` });
      return;
    }

    try {
      if (!fs.statSync(targetCwd).isDirectory()) {
        sendJson(res, 400, { error: `Đường dẫn cwd không phải là thư mục: ${targetCwd}` });
        return;
      }
    } catch {
      sendJson(res, 400, { error: `Không thể truy cập thư mục: ${targetCwd}` });
      return;
    }

    const tabMode = typeof body.mode === 'string' && VALID_MODES.has(body.mode) ? body.mode : tabMeta.mode;
    const tabEffort = typeof body.effort === 'string' && VALID_EFFORTS.has(body.effort) ? body.effort : tabMeta.effort;
    let tabModel = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : tabMeta.model;
    const requestedSessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
    let sessionId = requestedSessionId || (tabMeta.sessionId || '');

    if (tabModel !== 'Auto') {
      const mCheck = validateModelId(tabModel);
      if (!mCheck.ok) {
        sendJson(res, 400, { error: mCheck.error });
        return;
      }
      tabModel = mCheck.id;
    }

    let mode = tabMode;
    let effort = tabEffort;
    let model = tabModel;

    if (sessionId && (sessionId.startsWith('-') || !/^[a-zA-Z0-9._:-]+$/.test(sessionId))) {
      sendJson(res, 400, { error: 'Session ID không hợp lệ.' });
      return;
    }

    // Xác định Subagent: hỗ trợ lệnh @off/@main thoát ghim, @handle ghim tự động (Sticky), hoặc kế thừa activeSubagentHandle của Tab
    let resolvedSubagent = null;
    let subagentTaskText = rawUserInput;
    let nextActiveSubagentHandle = tabMeta.activeSubagentHandle || '';
    const explicitHandle = typeof body.subagentHandle === 'string' ? body.subagentHandle.trim() : '';
    const directive = subagentsStore.parseMentionDirective(rawUserInput);

    if (body.unpinSubagent === true || (directive && directive.type === 'unpin')) {
      const previousPinned = nextActiveSubagentHandle;
      nextActiveSubagentHandle = '';
      subagentTaskText = directive ? directive.taskPrompt : rawUserInput;

      // Nếu người dùng chỉ gõ "@off" / "@main" để gỡ ghim mà không kèm câu hỏi hay đính kèm -> phản hồi tức thì 0ms
      if (!subagentTaskText.trim() && verifiedAttachments.length === 0) {
        const startedAtQuick = Date.now();
        const quickTurnId = crypto.randomUUID();
        const uMsgId = `msg_u_${startedAtQuick.toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
        const aMsgId = `msg_a_${startedAtQuick.toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
        const replyNote = previousPinned
          ? `Đã gỡ ghim **@${previousPinned}** và chuyển lại về phiên AI chính của Tab.`
          : 'Đang ở phiên AI chính của Tab.';

        await tabsStore.appendMessage(
          tabId,
          {
            id: uMsgId,
            turnId: quickTurnId,
            role: 'user',
            text: rawUserInput.trim() || '@off',
            attachments: [],
            subagent: null,
            createdAt: startedAtQuick,
          },
          { activeSubagentHandle: '' }
        );

        const quickTurnRecord = {
          turnId: quickTurnId,
          tabId,
          userMessageId: uMsgId,
          assistantMessageId: aMsgId,
          prompt: rawUserInput,
          displayPrompt: rawUserInput.trim() || '@off',
          cwd: targetCwd,
          model,
          mode,
          effort,
          sessionId,
          subagentSessionId: '',
          isSubagent: false,
          subagentMeta: null,
          activeSubagentHandleAfterTurn: '',
          startedAt: startedAtQuick,
          finishedAt: null,
          completed: false,
          stoppedByUser: false,
          skipSaveOnReset: false,
          nextSeq: 1,
          events: [],
          bufferedBytes: 0,
          subscribers: new Set(),
          cancelExecution: null,
          persistencePromise: null,
          acc: {
            fullMarkdown: '',
            lastResponseStepIndex: null,
            logsMap: new Map(),
            logsOrder: [],
            thoughtByStep: new Map(),
            noticeMessage: '',
            toolCount: 0,
            thinkingTokensTotal: 0,
            reusedWorker: false,
            contextTokens: tabMeta.contextTokens || 0,
            tokenBreakdown: tabMeta.tokenBreakdown || null,
            sawStepUsage: false,
          },
        };

        turnsByTabId.set(tabId, quickTurnRecord);
        turnsById.set(quickTurnId, quickTurnRecord);
        latestTurn = quickTurnRecord;

        subscribeToTurn(quickTurnRecord, req, res, 0);
        emitTurnEvent(quickTurnRecord, {
          type: 'status',
          phase: 'writing',
          reusedWorker: true,
          sessionId,
          activeSubagentHandle: '',
          startedAt: startedAtQuick,
          tabTitle: tabMeta.title || '',
          userMessageId: uMsgId,
        });
        emitTurnEvent(quickTurnRecord, {
          type: 'agy',
          data: {
            event: 'result',
            result: { status: 'OK', response: replyNote },
          },
        });
        emitTurnEvent(quickTurnRecord, {
          type: 'done',
          code: 0,
          signal: null,
          stoppedByUser: false,
          reusedWorker: true,
        });
        return;
      }
    } else if (explicitHandle) {
      resolvedSubagent = subagentsStore.findSubagent(explicitHandle);
      if (!resolvedSubagent) {
        sendJson(res, 404, { error: `Không tìm thấy Subagent @${explicitHandle.replace(/^@+/, '')}.` });
        return;
      }
      if (directive && directive.type === 'subagent' && directive.subagent.handle === resolvedSubagent.handle) {
        subagentTaskText = directive.taskPrompt;
      }
      if (body.sticky !== false) {
        nextActiveSubagentHandle = resolvedSubagent.handle;
      }
    } else if (directive && directive.type === 'subagent') {
      resolvedSubagent = directive.subagent;
      subagentTaskText = directive.taskPrompt;
      if (body.sticky !== false) {
        nextActiveSubagentHandle = resolvedSubagent.handle;
      }
    } else if (nextActiveSubagentHandle) {
      const stickyFound = subagentsStore.findSubagent(nextActiveSubagentHandle);
      if (stickyFound) {
        resolvedSubagent = stickyFound;
        subagentTaskText = rawUserInput;
      } else {
        // Subagent từng ghim đã bị xóa -> tự động gỡ ghim để không kẹt lỗi 404
        nextActiveSubagentHandle = '';
      }
    }

    const isSubagent = Boolean(resolvedSubagent);
    let subagentMeta = null;
    let subagentSessionId = '';
    let effectivePromptForAgy = '';
    let displayPrompt = directive && directive.type === 'unpin' ? subagentTaskText : rawUserInput;

    // Xin slot theo hạng model hiệu lực (model/effort của Subagent nếu có) - kiểm tra + đặt chỗ đồng bộ, không await xen giữa
    const effectiveModelForTier =
      isSubagent && resolvedSubagent.model && resolvedSubagent.model !== 'Auto' ? resolvedSubagent.model : model;
    const effectiveEffortForTier =
      isSubagent && VALID_EFFORTS.has(resolvedSubagent.effort) ? resolvedSubagent.effort : effort;
    const turnTier = getModelTier(effectiveModelForTier, effectiveEffortForTier);
    const usedByTier = getSlotUsage(tabId);
    if (usedByTier[turnTier] >= SLOT_LIMITS[turnTier]) {
      const otherTier = turnTier === TIER_HEAVY ? TIER_LIGHT : TIER_HEAVY;
      sendJson(res, 409, {
        error: `Đã full ${SLOT_LIMITS[turnTier]}/${SLOT_LIMITS[turnTier]} slot model ${tierLabel(turnTier)} (${effectiveModelForTier}). Hãy chờ một lượt model ${tierLabel(turnTier)} xong, bấm Dừng, hoặc chuyển sang model ${tierLabel(otherTier)}.`,
        code: 'tier_slots_full',
        tier: turnTier,
        model: effectiveModelForTier,
        maxConcurrentTurns: MAX_CONCURRENT_TURNS,
        slots: getSlotSnapshot(),
        runningTabIds: getRunningTabIds(),
      });
      return;
    }
    pendingChatSetups.set(tabId, turnTier);

    if (isSubagent) {
      if (resolvedSubagent.model && resolvedSubagent.model !== 'Auto') {
        model = resolvedSubagent.model;
      }
      if (VALID_MODES.has(resolvedSubagent.mode)) {
        mode = resolvedSubagent.mode;
      }
      if (VALID_EFFORTS.has(resolvedSubagent.effort)) {
        effort = resolvedSubagent.effort;
      }

      // Phiên riêng độc lập cho từng @subagent trên Tab (KHÔNG đụng tới sessionId chính của Tab!)
      const existingSaEntry =
        tabMeta.subagentSessions && typeof tabMeta.subagentSessions === 'object'
          ? tabMeta.subagentSessions[resolvedSubagent.handle]
          : null;
      subagentSessionId =
        existingSaEntry && typeof existingSaEntry.sessionId === 'string'
          ? existingSaEntry.sessionId.trim()
          : '';
      const isResumedSaSession = Boolean(subagentSessionId);

      let tabContextSummary = '';
      if (resolvedSubagent.includeTabContext) {
        tabContextSummary = isResumedSaSession
          ? await tabsStore.getContextDeltaForSubagent(
              tabId,
              resolvedSubagent.handle,
              existingSaEntry ? existingSaEntry.updatedAt : 0,
              3500
            )
          : await tabsStore.getRecentContextSummary(tabId, 6000);
      }

      effectivePromptForAgy = subagentsStore.buildSubagentPrompt({
        subagent: resolvedSubagent,
        userPrompt: subagentTaskText,
        tabContextSummary,
        attachmentBlock: promptPrefix,
        isResumedSession: isResumedSaSession,
      });

      if (!displayPrompt.trim() && verifiedAttachments.length > 0) {
        displayPrompt = 'Hãy phân tích tệp đính kèm này.';
      } else if (!displayPrompt.trim()) {
        displayPrompt = `@${resolvedSubagent.handle}`;
      }

      subagentMeta = {
        id: resolvedSubagent.id,
        handle: resolvedSubagent.handle,
        name: resolvedSubagent.name,
        model,
      };
    } else {
      if (!displayPrompt.trim() && verifiedAttachments.length > 0) {
        displayPrompt = 'Hãy phân tích tệp đính kèm này.';
      }
      effectivePromptForAgy = promptPrefix
        ? `${promptPrefix}\n\n${displayPrompt}`
        : displayPrompt;
    }

    const startedAt = Date.now();
    const turnId = crypto.randomUUID();
    const userMessageId = `msg_u_${startedAt.toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const assistantMessageId = `msg_a_${startedAt.toString(36)}_${crypto.randomBytes(3).toString('hex')}`;

    await tabsStore.autoTitleFromPrompt(tabId, displayPrompt);
    await tabsStore.appendMessage(
      tabId,
      {
        id: userMessageId,
        turnId,
        role: 'user',
        text: displayPrompt,
        attachments: verifiedAttachments,
        subagent: subagentMeta,
        createdAt: startedAt,
      },
      {
        cwd: targetCwd,
        model: tabModel,
        mode: tabMode,
        effort: tabEffort,
        activeSubagentHandle: nextActiveSubagentHandle,
      }
    );

    const updatedTabMeta = tabsStore.getTabMeta(tabId);
    const prevSaEntry =
      isSubagent && updatedTabMeta && updatedTabMeta.subagentSessions
        ? updatedTabMeta.subagentSessions[resolvedSubagent.handle]
        : null;

    const turnRecord = {
      turnId,
      tabId,
      userMessageId,
      assistantMessageId,
      prompt: effectivePromptForAgy,
      displayPrompt,
      cwd: targetCwd,
      model,
      mode,
      effort,
      tier: turnTier,
      sessionId: isSubagent ? '' : sessionId,
      subagentSessionId: isSubagent ? subagentSessionId : '',
      isSubagent,
      subagentMeta,
      activeSubagentHandleAfterTurn: nextActiveSubagentHandle,
      startedAt,
      finishedAt: null,
      completed: false,
      stoppedByUser: false,
      skipSaveOnReset: false,
      nextSeq: 1,
      events: [],
      bufferedBytes: 0,
      subscribers: new Set(),
      cancelExecution: null,
      persistencePromise: null,
      acc: {
        fullMarkdown: '',
        lastResponseStepIndex: null,
        logsMap: new Map(),
        logsOrder: [],
        thoughtByStep: new Map(),
        noticeMessage: '',
        toolCount: 0,
        thinkingTokensTotal: 0,
        reusedWorker: false,
        contextTokens: isSubagent
          ? (prevSaEntry ? prevSaEntry.contextTokens : 0)
          : (updatedTabMeta ? updatedTabMeta.contextTokens : 0),
        tokenBreakdown: isSubagent
          ? (prevSaEntry ? prevSaEntry.tokenBreakdown : null)
          : (updatedTabMeta ? updatedTabMeta.tokenBreakdown : null),
        sawStepUsage: false,
      },
    };

    turnsByTabId.set(tabId, turnRecord);
    turnsById.set(turnId, turnRecord);
    latestTurn = turnRecord;

    // Gắn kết nối hiện tại làm subscriber đầu tiên
    subscribeToTurn(turnRecord, req, res, 0);

    const targetWorkerSessionId = isSubagent ? subagentSessionId : sessionId;
    const targetSubagentHandle = isSubagent ? resolvedSubagent.handle : '';
    const desiredConfig = {
      tabId,
      subagentHandle: targetSubagentHandle,
      cwd: targetCwd,
      model,
      mode,
      effort,
      sessionId: targetWorkerSessionId,
    };

    let worker = findReusableWorker(desiredConfig);
    let reusedWorker = false;

    if (worker) {
      worker.tabId = tabId;
      worker.lastUsedAt = Date.now();
      reusedWorker = true;
      if (worker.idleTimer) {
        clearTimeout(worker.idleTimer);
        worker.idleTimer = null;
      }
    } else {
      // Giải phóng ngay mọi idle worker cũ đang giữ cùng sessionId hoặc cùng slot (tabId, subagentHandle) nhưng khác model/mode/effort/cwd
      destroyMatchingIdleWorkers(
        (w) =>
          Boolean(targetWorkerSessionId && w.sessionId && w.sessionId === targetWorkerSessionId) ||
          (w.tabId === tabId && (w.subagentHandle || '') === targetSubagentHandle),
        'config_changed'
      );

      if (!reserveWarmWorkerSlot(turnTier)) {
        // Hết chỗ warm worker cho hạng này (các worker liên quan đang bận) -> chạy one-shot cô lập có --resume phiên tương ứng
        emitTurnEvent(turnRecord, {
          type: 'status',
          phase: 'init',
          reusedWorker: false,
          sessionId: isSubagent ? '' : sessionId,
          subagentSessionId: isSubagent ? subagentSessionId : '',
          activeSubagentHandle: nextActiveSubagentHandle,
          startedAt: turnRecord.startedAt,
          tabTitle: updatedTabMeta ? updatedTabMeta.title : '',
          subagent: subagentMeta,
          userMessageId,
        });

        runOneShotTurn({
          turnRecord,
          rawPrompt: effectivePromptForAgy,
          targetCwd,
          mode,
          model,
          effort,
          sessionId: targetWorkerSessionId,
          isFallback: false,
        });
        return;
      }

      try {
        worker = createPersistentWorker(desiredConfig);
      } catch (spawnErr) {
        emitTurnEvent(turnRecord, {
          type: 'status',
          phase: 'init',
          reusedWorker: false,
          sessionId: isSubagent ? '' : sessionId,
          subagentSessionId: isSubagent ? subagentSessionId : '',
          activeSubagentHandle: nextActiveSubagentHandle,
          startedAt: turnRecord.startedAt,
          tabTitle: updatedTabMeta ? updatedTabMeta.title : '',
          subagent: subagentMeta,
          userMessageId,
        });
        emitTurnEvent(turnRecord, {
          type: 'stderr',
          text: `Không thể tạo persistent worker (${spawnErr.message}), chuyển sang fallback -p...`,
        });
        runOneShotTurn({
          turnRecord,
          rawPrompt: effectivePromptForAgy,
          targetCwd,
          mode,
          model,
          effort,
          sessionId: targetWorkerSessionId,
          isFallback: true,
        });
        return;
      }
    }

    const turn = {
      reusedWorker,
      stoppedByUser: false,
      completed: false,
      emittedOutput: false,
      onAgyEvent: null,
      onStderr: null,
      onRaw: null,
      onWorkerClosed: null,
    };

    turnRecord.cancelExecution = (reason) => {
      turn.stoppedByUser = true;
      const destroyed = destroySingleWorker(worker, reason);
      if (destroyed && reason === 'user_stop') {
        scheduleRewarmAfterStop(worker, turnRecord);
      }
      return destroyed;
    };

    const triggerSeamlessFallback = (reasonText) => {
      if (turn.completed) return;
      turn.completed = true;
      if (worker.currentTurn === turn) {
        worker.currentTurn = null;
      }
      const effectiveSessionId =
        worker.sessionId ||
        (isSubagent ? turnRecord.subagentSessionId : turnRecord.sessionId) ||
        targetWorkerSessionId;
      destroySingleWorker(worker, 'persistent_error_fallback');
      emitTurnEvent(turnRecord, {
        type: 'stderr',
        text: `${reasonText} — tự động fallback sang chế độ -p${effectiveSessionId ? ' --resume' : ''}...`,
      });
      runOneShotTurn({
        turnRecord,
        rawPrompt: effectivePromptForAgy,
        targetCwd,
        mode,
        model,
        effort,
        sessionId: effectiveSessionId,
        isFallback: true,
      });
    };

    turn.onAgyEvent = (parsed) => {
      if (turn.completed) return;

      if (parsed.event === 'step_update' && parsed.step_update) {
        const su = parsed.step_update;
        if (
          (su.step_type === 'agent_response' && typeof su.text_delta === 'string' && su.text_delta.length > 0) ||
          su.step_type === 'tool'
        ) {
          turn.emittedOutput = true;
        }
      }

      if (parsed.event === 'result') {
        const r = parsed.result || {};
        const errMsg = typeof r.error === 'string' ? r.error : '';
        const isProtocolFailure =
          r.status === 'ERROR' &&
          !turn.emittedOutput &&
          !turn.stoppedByUser &&
          /stream input|unmarshal|decode stream|missing the "event"/i.test(errMsg);

        if (isProtocolFailure) {
          triggerSeamlessFallback(`Lỗi giao thức stream-json (${errMsg})`);
          return;
        }

        const isUserInterruptedResult =
          turn.stoppedByUser &&
          (r.finished_reason === 'interrupted' || /context canceled/i.test(errMsg));

        if (!isUserInterruptedResult) {
          emitTurnEvent(turnRecord, { type: 'agy', data: parsed });
        }

        turn.completed = true;

        if (worker.currentTurn === turn) {
          worker.currentTurn = null;
        }
        if (persistentWorkers.includes(worker) && !turn.stoppedByUser) {
          refreshWorkerIdleTimer(worker);
        }

        emitTurnEvent(turnRecord, {
          type: 'done',
          code: r.status === 'ERROR' ? 1 : 0,
          signal: null,
          stoppedByUser: Boolean(turn.stoppedByUser),
          persistent: true,
          reusedWorker,
        });
        return;
      }

      emitTurnEvent(turnRecord, { type: 'agy', data: parsed });
    };

    turn.onStderr = (text) => {
      if (turn.completed) return;
      if (turn.stoppedByUser && /context canceled/i.test(text)) return;
      emitTurnEvent(turnRecord, { type: 'stderr', text });
    };

    turn.onRaw = (text) => {
      if (turn.completed) return;
      emitTurnEvent(turnRecord, { type: 'raw', text });
    };

    turn.onWorkerClosed = (code, signal, procErr) => {
      if (turn.completed) return;

      if (!turn.emittedOutput && !turn.stoppedByUser) {
        const detail = procErr ? procErr.message : `mã thoát ${code ?? signal ?? 'unknown'}`;
        triggerSeamlessFallback(`Worker nền thoát đột ngột (${detail})`);
        return;
      }

      turn.completed = true;

      if (procErr && !turn.stoppedByUser) {
        emitTurnEvent(turnRecord, { type: 'error', error: `Lỗi tiến trình agy: ${procErr.message}` });
      }

      emitTurnEvent(turnRecord, {
        type: 'done',
        code,
        signal,
        stoppedByUser: Boolean(turn.stoppedByUser),
        persistent: true,
        reusedWorker,
      });
    };

    worker.currentTurn = turn;
    worker.unusedNewSession = false;

    emitTurnEvent(turnRecord, {
      type: 'status',
      phase: reusedWorker ? 'thinking' : 'init',
      reusedWorker,
      sessionId: isSubagent ? '' : (worker.sessionId || sessionId || ''),
      subagentSessionId: isSubagent ? (worker.sessionId || subagentSessionId || '') : '',
      activeSubagentHandle: nextActiveSubagentHandle,
      startedAt: turnRecord.startedAt,
      init: reusedWorker ? worker.initInfo : null,
      tabTitle: updatedTabMeta ? updatedTabMeta.title : '',
      subagent: subagentMeta,
      userMessageId,
    });

    const inputFrame =
      JSON.stringify({
        event: 'user',
        message: { content: effectivePromptForAgy },
      }) + '\n';

    try {
      worker.child.stdin.write(inputFrame, 'utf8', (writeErr) => {
        if (writeErr && !turn.completed && !turn.emittedOutput && !turn.stoppedByUser) {
          triggerSeamlessFallback(`Không ghi được stdin vào worker (${writeErr.message})`);
        }
      });
    } catch (syncWriteErr) {
      triggerSeamlessFallback(`Lỗi ghi stdin vào worker (${syncWriteErr.message})`);
    }
  } finally {
    pendingChatSetups.delete(tabId);
  }
}

/**
 * POST /api/stop -> Dừng theo { tabId, turnId } (không ảnh hưởng các Tab khác đang chạy)
 */
async function handlePostStop(req, res) {
  let body = {};
  try {
    body = await readJsonBody(req);
  } catch {
    body = {};
  }

  const turnId = typeof body.turnId === 'string' ? body.turnId.trim() : '';
  const tabId = typeof body.tabId === 'string' ? body.tabId.trim() : '';

  let targetTurn = null;
  if (turnId) {
    targetTurn = turnsById.get(turnId) || null;
  } else if (tabId) {
    targetTurn = turnsByTabId.get(tabId) || null;
  } else {
    targetTurn = latestTurn;
  }

  if (targetTurn) {
    const { stoppedTurn, terminatedProcess } = stopSingleTurn(targetTurn, 'user_stop');
    sendJson(res, 200, {
      ok: true,
      stopped: stoppedTurn,
      workerReset: terminatedProcess,
      tabId: targetTurn.tabId,
      runningTabIds: getRunningTabIds(),
      slots: getSlotSnapshot(),
    });
    return;
  }

  sendJson(res, 200, {
    ok: true,
    stopped: false,
    workerReset: false,
    runningTabIds: getRunningTabIds(),
    slots: getSlotSnapshot(),
  });
}

/**
 * POST /api/reset -> Làm mới phiên cho đúng { tabId } (cô lập, không giết tiến trình của Tab khác)
 */
async function handlePostReset(req, res) {
  let body = {};
  try {
    body = await readJsonBody(req);
  } catch {
    body = {};
  }

  const requestedTabId = typeof body.tabId === 'string' && body.tabId.trim()
    ? body.tabId.trim()
    : '';
  const targetTab = requestedTabId
    ? tabsStore.getTabMeta(requestedTabId)
    : tabsStore.getActiveOrDefaultTab();

  if (!targetTab) {
    sendJson(res, 404, { error: 'Không tìm thấy Tab cần làm mới.' });
    return;
  }

  const tabId = targetTab.id;
  let stoppedTurn = false;
  let terminatedProcess = false;

  const existingTurn = turnsByTabId.get(tabId);
  if (existingTurn && !existingTurn.completed) {
    const r = stopSingleTurn(existingTurn, 'user_reset');
    stoppedTurn = r.stoppedTurn;
    terminatedProcess = r.terminatedProcess;
  }
  turnsByTabId.delete(tabId);
  if (latestTurn && latestTurn.tabId === tabId) {
    latestTurn = null;
  }

  // Chỉ giải phóng các warm worker nhàn rỗi thuộc về Tab/phiên này (gồm cả worker chính và worker Subagent của Tab)
  const ownedSessionIds = new Set();
  if (targetTab.sessionId) ownedSessionIds.add(targetTab.sessionId);
  if (targetTab.subagentSessions && typeof targetTab.subagentSessions === 'object') {
    for (const saEntry of Object.values(targetTab.subagentSessions)) {
      if (saEntry && saEntry.sessionId) ownedSessionIds.add(saEntry.sessionId);
    }
  }
  terminatedProcess =
    destroyMatchingIdleWorkers(
      (w) => w.tabId === tabId || (w.sessionId && ownedSessionIds.has(w.sessionId)),
      'user_reset'
    ) || terminatedProcess;

  try {
    const resetSnap = await tabsStore.resetTabSession(tabId, {
      clearSubagent: body.clearSubagent === true,
    });
    sendJson(res, 200, {
      ok: true,
      stopped: stoppedTurn,
      workerReset: terminatedProcess,
      ...resetSnap,
      runningTabIds: getRunningTabIds(),
      slots: getSlotSnapshot(),
    });
  } catch (err) {
    sendJson(res, err.statusCode || 500, { error: err.message });
  }
}

/**
 * POST /api/server/restart -> Khởi động lại server an toàn qua tiến trình con detached + unref
 */
async function handlePostServerRestart(req, res) {
  await readJsonBody(req).catch(() => ({}));

  sendJson(res, 200, {
    ok: true,
    restarting: true,
    previousBootId: SERVER_BOOT_ID,
    previousPid: process.pid,
  });

  // Đường chính: đang chạy dưới supervisor -> chỉ cần thoát với mã 75, supervisor sẽ bật lại.
  if (supervisor.isSupervisedChild()) {
    setTimeout(async () => {
      try {
        await flushAllWrites();
      } catch {
        // ignore
      }
      stopAllActiveExecutions('server_shutdown');
      server.close(() => process.exit(supervisor.RESTART_EXIT_CODE));
      setTimeout(() => process.exit(supervisor.RESTART_EXIT_CODE), 1200).unref();
    }, 100).unref();
    return;
  }

  // Đường dự phòng (POCKET_AGY_NO_SUPERVISOR=1): helper detached tự bật server mới.
  const childEnv = {
    ...buildChildEnv(),
    HOST: String(HOST),
    PORT: String(PORT),
    POCKET_AGY_DATA_DIR: DATA_DIR,
  };

  const serverEntry = path.join(__dirname, 'server.js');
  const pidFilePath = path.join(DATA_DIR, 'server.pid');

  const restarterCode = `
    const net = require('node:net');
    const fs = require('node:fs');
    const { spawn } = require('node:child_process');
    const host = ${JSON.stringify(HOST)};
    const port = ${Number(PORT)};
    const entry = ${JSON.stringify(serverEntry)};
    const cwd = ${JSON.stringify(__dirname)};
    const pidFile = ${JSON.stringify(pidFilePath)};
    let attempts = 0;

    function launchNewServer() {
      const child = spawn(process.execPath, [entry], {
        cwd,
        env: process.env,
        detached: true,
        stdio: 'ignore',
      });
      try {
        fs.writeFileSync(pidFile, String(child.pid), 'utf8');
      } catch {}
      child.unref();
      process.exit(0);
    }

    function waitPortClosed() {
      attempts += 1;
      const sock = net.createConnection({ host, port });
      sock.setTimeout(300);
      sock.on('connect', () => {
        sock.destroy();
        if (attempts > 55) {
          launchNewServer();
        } else {
          setTimeout(waitPortClosed, 150);
        }
      });
      sock.on('error', () => {
        sock.destroy();
        setTimeout(launchNewServer, 80);
      });
      sock.on('timeout', () => {
        sock.destroy();
        setTimeout(waitPortClosed, 150);
      });
    }

    setTimeout(waitPortClosed, 120);
  `;

  setTimeout(async () => {
    try {
      await flushAllWrites();
    } catch {
      // ignore
    }

    try {
      const helper = spawn(process.execPath, ['-e', restarterCode], {
        cwd: __dirname,
        env: childEnv,
        detached: true,
        stdio: 'ignore',
      });
      helper.unref();
    } catch (err) {
      console.error(`[Pocket AGY] Không thể chạy helper restart: ${err.message}`);
      return;
    }

    stopAllActiveExecutions('server_shutdown');
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1200).unref();
  }, 100).unref();
}

// ===== HTTP SERVER ROUTER =====
const server = http.createServer((req, res) => {
  let urlObj;
  try {
    urlObj = new URL(req.url || '/', `http://${HOST}:${PORT}`);
  } catch {
    sendJson(res, 400, { error: 'URL không hợp lệ.' });
    return;
  }

  const { pathname } = urlObj;

  if ((req.method === 'GET' || req.method === 'HEAD') && (pathname === '/' || pathname === '/index.html')) {
    handleServeIndex(req, res, urlObj);
    return;
  }

  if ((req.method === 'GET' || req.method === 'HEAD') && (pathname === '/marked.min.js' || pathname === '/public/marked.min.js')) {
    handleServeMarked(req, res);
    return;
  }

  if ((req.method === 'GET' || req.method === 'HEAD') && (pathname === '/features.css' || pathname === '/public/features.css')) {
    handleServePublicAsset(req, res, 'features.css');
    return;
  }

  if ((req.method === 'GET' || req.method === 'HEAD') && pathname.startsWith('/uploads/')) {
    handleServeUploadedBackground(req, res, pathname);
    return;
  }

  if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/api/ui/active.css') {
    handleServeActiveCss(req, res, urlObj);
    return;
  }

  if (req.method === 'GET' && pathname === '/api/ui/reset-default') {
    const cur = getUiState();
    saveUiState({ ...cur, activeSkinId: '' });
    res.writeHead(302, { Location: '/' });
    res.end();
    return;
  }

  if (req.method === 'GET' && pathname === '/api/ui') {
    sendJson(res, 200, buildUiApiPayload());
    return;
  }

  if (req.method === 'POST' && pathname === '/api/ui/config') {
    handlePostUiConfig(req, res);
    return;
  }

  if (req.method === 'POST' && pathname === '/api/ui/background') {
    handlePostUiBackground(req, res);
    return;
  }

  if (req.method === 'DELETE' && pathname === '/api/ui/background') {
    handleDeleteUiBackground(urlObj, res);
    return;
  }

  if (req.method === 'GET' && pathname === '/api/ui/skin') {
    handleGetUiSkinContent(urlObj, res);
    return;
  }

  if (req.method === 'POST' && pathname === '/api/ui/skin') {
    handlePostUiSkin(req, res);
    return;
  }

  if (req.method === 'POST' && pathname === '/api/ui/activate') {
    handlePostUiActivate(req, res);
    return;
  }

  if (req.method === 'DELETE' && pathname === '/api/ui/skin') {
    handleDeleteUiSkin(urlObj, res);
    return;
  }

  if (req.method === 'GET' && pathname === '/favicon.ico') {
    res.writeHead(204);
    res.end();
    return;
  }

  // Models & Custom Models
  if (req.method === 'GET' && pathname === '/api/models') {
    handleGetModels(urlObj, res);
    return;
  }

  if (req.method === 'POST' && pathname === '/api/models/custom') {
    handlePostCustomModel(req, res);
    return;
  }

  if (req.method === 'DELETE' && pathname === '/api/models/custom') {
    handleDeleteCustomModel(urlObj, res);
    return;
  }

  // Subagents
  if (req.method === 'GET' && pathname === '/api/subagents') {
    handleGetSubagents(res);
    return;
  }

  if (req.method === 'POST' && pathname === '/api/subagents') {
    handlePostSubagent(req, res);
    return;
  }

  if (req.method === 'DELETE' && pathname === '/api/subagents') {
    handleDeleteSubagent(urlObj, res);
    return;
  }

  if (req.method === 'POST' && pathname === '/api/subagents/reset-defaults') {
    handleResetStarterSubagents(res);
    return;
  }

  // Tabs & Archive
  if (req.method === 'GET' && pathname === '/api/tabs') {
    handleGetTabs(urlObj, res);
    return;
  }

  if (req.method === 'POST' && pathname === '/api/tabs') {
    handlePostCreateTab(req, res);
    return;
  }

  if ((req.method === 'PATCH' || req.method === 'POST') && (pathname === '/api/tabs' || pathname === '/api/tabs/update')) {
    handlePatchTab(req, res);
    return;
  }

  if (req.method === 'POST' && pathname === '/api/tabs/import') {
    handlePostImportTab(req, res);
    return;
  }

  if (req.method === 'DELETE' && pathname === '/api/tabs') {
    handleDeleteTab(urlObj, res);
    return;
  }

  // Attachments (Streaming upload, safe download/preview, stats & cleanup)
  if (req.method === 'POST' && pathname === '/api/attachments') {
    attachmentsStore.handleStreamUpload(req, res, urlObj);
    return;
  }

  if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/api/attachments/file') {
    attachmentsStore.handleServeAttachmentFile(req, res, urlObj);
    return;
  }

  if (req.method === 'GET' && pathname === '/api/attachments/stats') {
    attachmentsStore
      .getStorageStats()
      .then((stats) => sendJson(res, 200, stats))
      .catch((err) => sendJson(res, 500, { error: err.message }));
    return;
  }

  if (req.method === 'DELETE' && pathname === '/api/attachments') {
    const attId = urlObj.searchParams.get('id') || '';
    attachmentsStore
      .deleteAttachment(attId)
      .then(() => attachmentsStore.getStorageStats())
      .then((stats) => sendJson(res, 200, { ok: true, ...stats }))
      .catch((err) => sendJson(res, err.statusCode || 400, { error: err.message }));
    return;
  }

  if (req.method === 'POST' && pathname === '/api/attachments/cleanup') {
    readJsonBody(req)
      .catch(() => ({}))
      .then((body) => attachmentsStore.cleanupAttachments({ maxAgeDays: body.maxAgeDays || 0 }))
      .then((result) => sendJson(res, 200, result))
      .catch((err) => sendJson(res, 500, { error: err.message }));
    return;
  }

  // Turn Execution & SSE
  if (req.method === 'GET' && pathname === '/api/turn/status') {
    handleGetTurnStatus(urlObj, res);
    return;
  }

  if (req.method === 'GET' && pathname === '/api/turn/stream') {
    handleGetTurnStream(req, urlObj, res);
    return;
  }

  if (req.method === 'POST' && pathname === '/api/chat') {
    handlePostChat(req, res);
    return;
  }

  if (req.method === 'POST' && pathname === '/api/stop') {
    handlePostStop(req, res);
    return;
  }

  if (req.method === 'POST' && pathname === '/api/reset') {
    handlePostReset(req, res);
    return;
  }

  if (req.method === 'POST' && pathname === '/api/server/restart') {
    handlePostServerRestart(req, res);
    return;
  }

  if (req.method === 'GET' && pathname === '/api/quick-notify') {
    sendJson(res, 200, quickNotify.getStatus());
    return;
  }

  if (req.method === 'POST' && pathname === '/api/quick-notify') {
    readJsonBody(req)
      .catch(() => ({}))
      .then(async (body) => {
        const current = quickNotify.getStatus();
        const nextEnabled = typeof body.enabled === 'boolean' ? body.enabled : !current.enabled;
        const result = await quickNotify.setEnabled(nextEnabled);
        sendJson(res, 200, result);
      })
      .catch((err) => {
        sendJson(res, err.statusCode || 500, { error: err.message });
      });
    return;
  }

  sendJson(res, 404, { error: 'Không tìm thấy endpoint yêu cầu.' });
});

preloadMarkedJs();

server.listen(PORT, HOST, () => {
  try {
    fs.writeFileSync(path.join(DATA_DIR, 'server.pid'), String(process.pid), 'utf8');
  } catch {
    // ignore
  }
  console.log(`[Pocket AGY] Web UI đang lắng nghe nội bộ tại http://${HOST}:${PORT} (bootId=${SERVER_BOOT_ID})`);
  fetchModelsFromCli().catch((err) => {
    console.warn(`[Pocket AGY] Nạp sẵn cache models ngầm không thành công: ${err.message}`);
  });
});

async function gracefulShutdown() {
  stopAllActiveExecutions('server_shutdown');
  await flushAllWrites().catch(() => {});
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2500).unref();
}

process.on('SIGINT', gracefulShutdown);
process.on('SIGTERM', gracefulShutdown);
