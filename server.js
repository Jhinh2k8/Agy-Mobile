// Copyright (c) 2026 Jhinh2k8 (Pocket AGY). Non-Commercial Use Only.
'use strict';
const freeTgpt = require('./lib/free-tgpt');

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { spawn } = require('node:child_process');

const supervisor = require('./lib/supervisor');
const { TIER_HEAVY, TIER_LIGHT, getModelTier, tierLabel, HARDWARE_PROFILES, resolveHardwareProfile, isTestMockMode } = require('./lib/model-tier');
const { createQuotaTracker } = require('./lib/quota-tracker');
const { createAccountManager } = require('./lib/account-manager');
const { createLanSecurityManager } = require('./lib/lan-security');

// Chạy `node server.js` trực tiếp -> thành supervisor giữ tiến trình cha sống,
// còn server thật chạy ở tiến trình con (để restart không bị proot --kill-on-exit dọn mất).
if (require.main === module && supervisor.shouldRunSupervisor()) {
  supervisor.runSupervisor(__filename);
  return;
}

const {
  APP_VERSION,
  APP_VERSION_LABEL,
  VALID_MODES,
  VALID_EFFORTS,
  ensureDirSync,
  isSafeId,
  flushAllWrites,
  extractContextUsageFromStep,
  readLatestUsageFromTranscriptSync,
} = require('./lib/storage');
const { createExecRegistry } = require('./lib/exec-registry');
const { createTabsStore } = require('./lib/tabs-store');
const { createSubagentsStore, validateModelId } = require('./lib/subagents-store');
const { resolveModelAndThinking } = require('./lib/model-thinking');
const { createAttachmentsStore, DEFAULT_MAX_ATTACHMENT_BYTES } = require('./lib/attachments');
const { createQuickNotifyManager } = require('./lib/quick-notify');
const { createTaskNotifyManager } = require('./lib/task-notify');
const { runPreflightSyntaxCheck } = require('./lib/preflight-check');
const { createClipboardManager } = require('./lib/clipboard');
const { createUiManager, acceptsGzip } = require('./lib/ui-manager');
const { createAgyRunner, stripAnsi, terminateChildProcess } = require('./lib/agy-runner');
const { createAgentCoordinator } = require('./lib/agent-coord');
const {
  parseBtwCommand,
  resolveBtwExecutionConfig,
  summarizeLiveTurnForBtw,
  buildBtwPrompt,
  createBtwRamStore,
} = require('./lib/btw-helper');

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.resolve(process.env.POCKET_AGY_DATA_DIR || path.join(__dirname, 'data'));
const CHAT_SANDBOX_DIR = path.join(DATA_DIR, 'chat-sandbox');
const COORD_CLI_PATH = path.join(__dirname, 'lib', 'agent-coord-cli.js');
const AGY_BIN_PATH = '/root/.local/bin/agy';
const LOCAL_BIN_DIR = '/root/.local/bin';

const SERVER_BOOT_ID = crypto.randomBytes(6).toString('hex');
const MAX_BODY_BYTES = 5 * 1024 * 1024;
const MAX_ATTACHMENT_BYTES = Number(process.env.POCKET_AGY_MAX_ATTACHMENT_BYTES) || DEFAULT_MAX_ATTACHMENT_BYTES;

const WORKER_IDLE_TIMEOUT_MS = Number(process.env.POCKET_AGY_WORKER_IDLE_MS) || 60 * 60 * 1000;
const MAX_WARM_WORKERS = Math.max(1, Math.min(4, Number(process.env.POCKET_AGY_MAX_WARM_WORKERS) || 3));
const SSE_HEARTBEAT_MS = 10 * 1000;
const MAX_TURN_BUFFER_BYTES = 16 * 1024 * 1024;
const MAX_HEAVY_SLOTS = Math.max(0, Math.min(4, Number(process.env.POCKET_AGY_MAX_HEAVY_SLOTS) || 2));
const MAX_LIGHT_SLOTS = Math.max(0, Math.min(4, Number(process.env.POCKET_AGY_MAX_LIGHT_SLOTS) || 2));
const SLOT_LIMITS = { [TIER_HEAVY]: MAX_HEAVY_SLOTS, [TIER_LIGHT]: MAX_LIGHT_SLOTS };
const MAX_WARM_PER_TIER = 2;
const MAX_ARCHIVED_TURNS_IN_RAM = 24;
const BTW_TIMEOUT_MS = 90 * 1000;

let modelsCache = null;
let modelsInFlight = null;
let isServerShuttingDown = false;
let boundPort = PORT;
let resolvedAgyBinCache = '';

ensureDirSync(DATA_DIR);

/**
 * Gửi JSON (tự động nén Gzip cho payload lớn >= 2KB nếu trình duyệt hỗ trợ Accept-Encoding: gzip).
 */
function sendJson(res, statusCode, payload) {
  if (res.writableEnded || res.destroyed) return;
  const rawBuf = Buffer.from(JSON.stringify(payload), 'utf8');
  const req = res._req || null;
  const shouldGzip = rawBuf.length >= 2048 && req && acceptsGzip(req);
  const outBuf = shouldGzip ? zlib.gzipSync(rawBuf, { level: 5 }) : rawBuf;

  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...(rawBuf.length >= 2048 ? { Vary: 'Accept-Encoding' } : {}),
    ...(shouldGzip ? { 'Content-Encoding': 'gzip' } : {}),
    'Content-Length': outBuf.length,
  });
  res.end(outBuf);
}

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

    req.on('error', reject);
  });
}

// ===== KHỞI TẠO CÁC MODULE HỢP NHẤT =====
const execRegistry = createExecRegistry({
  slotLimits: SLOT_LIMITS,
  tiers: [TIER_HEAVY, TIER_LIGHT],
  maxArchivedTurns: MAX_ARCHIVED_TURNS_IN_RAM,
});

const tabsStore = createTabsStore({ dataDir: DATA_DIR, defaultCwd: __dirname });
const subagentsStore = createSubagentsStore({ dataDir: DATA_DIR });
const attachmentsStore = createAttachmentsStore({
  dataDir: DATA_DIR,
  maxFileBytes: MAX_ATTACHMENT_BYTES,
  sendJson,
});
const quickNotify = createQuickNotifyManager({ dataDir: DATA_DIR, host: HOST, port: PORT });
const taskNotify = createTaskNotifyManager({ dataDir: DATA_DIR, port: PORT });
const clipboardManager = createClipboardManager();
const btwRamStore = createBtwRamStore();
const uiManager = createUiManager({
  publicDir: PUBLIC_DIR,
  dataDir: DATA_DIR,
  serverBootId: SERVER_BOOT_ID,
  sendJson,
  readJsonBody,
});

function resolveAgyBin() {
  if (process.env.POCKET_AGY_BIN && process.env.POCKET_AGY_BIN.trim()) {
    return process.env.POCKET_AGY_BIN.trim();
  }
  if (resolvedAgyBinCache) return resolvedAgyBinCache;
  try {
    fs.accessSync(AGY_BIN_PATH, fs.constants.X_OK);
    resolvedAgyBinCache = AGY_BIN_PATH;
  } catch {
    resolvedAgyBinCache = 'agy';
  }
  return resolvedAgyBinCache;
}

function buildChildEnv({ tabId = '', turnId = '' } = {}) {
  const defaultPath = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
  const currentPath = process.env.PATH || defaultPath;
  const segments = currentPath.split(':').filter(Boolean);
  if (!segments.includes(LOCAL_BIN_DIR)) {
    segments.unshift(LOCAL_BIN_DIR);
  }
  const coordHost = HOST === '0.0.0.0' || HOST === '::' ? '127.0.0.1' : HOST;
  const env = {
    ...process.env,
    PATH: segments.join(':'),
    NO_COLOR: '1',
    POCKET_AGY_COORD_URL: `http://${coordHost}:${boundPort}/api/coord`,
    POCKET_AGY_COORD_CLI: COORD_CLI_PATH,
    ...(tabId ? { POCKET_AGY_TAB_ID: tabId } : {}),
    ...(turnId ? { POCKET_AGY_TURN_ID: turnId } : {}),
  };
  delete env[supervisor.SUPERVISED_ENV_KEY];
  return env;
}

const agyRunner = createAgyRunner({
  resolveAgyBin,
  buildChildEnv,
  getAttachmentsDir: () => attachmentsStore.getAttachmentsDir(),
  maxWarmWorkers: MAX_WARM_WORKERS,
  maxWarmPerTier: MAX_WARM_PER_TIER,
  workerIdleTimeoutMs: WORKER_IDLE_TIMEOUT_MS,
});

const agentCoord = createAgentCoordinator({
  onEvent(evt) {
    if (!evt) return;
    if (evt.type === 'peer_joined' && Array.isArray(evt.existingTurnIds)) {
      const jp = evt.joinedPeer;
      for (const tid of evt.existingTurnIds) {
        const rec = execRegistry.turnById(tid);
        if (rec && !rec.completed) {
          emitTurnEvent(rec, {
            type: 'coord',
            kind: 'peer_joined',
            text: `🤝 ${jp.agentLabel} vừa tham gia sửa song song cùng workspace: "${jp.promptSummary}"`,
            peer: jp,
          });
        }
      }
    } else if (evt.type === 'peer_message' && Array.isArray(evt.recipientTurnIds)) {
      const m = evt.message;
      const prefix = m.kind === 'conflict' ? '⚠️' : (m.kind === 'link_update' ? '🔗' : '📨');
      for (const tid of evt.recipientTurnIds) {
        const rec = execRegistry.turnById(tid);
        if (rec && !rec.completed) {
          emitTurnEvent(rec, {
            type: 'coord',
            kind: m.kind,
            text: `${prefix} [${m.fromAgent}] ${m.text}`,
            message: m,
          });
        }
      }
    }
  },
});

// ===== SSE & TÍCH LŨY TRẠNG THÁI LƯỢT CHẠY =====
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
    Connection: 'keep-alive',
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

  if (payload.type === 'coord' && payload.text) {
    const cls = payload.kind === 'conflict' ? 'error' : 'active';
    upsertServerLog(acc, `coord_${turnRecord.nextSeq}`, payload.text, cls);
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
            .updateTabMeta(
              turnRecord.tabId,
              {
                subagentSessionPatch: {
                  handle: turnRecord.subagentMeta.handle,
                  sessionId: String(evt.conversation_id),
                },
              },
              { debouncePersist: true }
            )
            .catch(() => {});
        } else if (!turnRecord.isSubagent) {
          tabsStore
            .updateTabMeta(
              turnRecord.tabId,
              { sessionId: String(evt.conversation_id) },
              { debouncePersist: true }
            )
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

      const usageSnap = extractContextUsageFromStep(su.usage);
      if (usageSnap) {
        acc.contextTokens = usageSnap.contextTokens;
        acc.tokenBreakdown = usageSnap;
        acc.sawStepUsage = true;

        if (!turnRecord.isSubagent) {
          tabsStore
            .updateTabMeta(
              turnRecord.tabId,
              {
                ...(turnRecord.sessionId ? { sessionId: turnRecord.sessionId } : {}),
                contextTokens: usageSnap.contextTokens,
                tokenBreakdown: usageSnap,
              },
              { debouncePersist: true }
            )
            .catch(() => {});
        } else if (turnRecord.subagentMeta) {
          tabsStore
            .updateTabMeta(
              turnRecord.tabId,
              {
                subagentSessionPatch: {
                  handle: turnRecord.subagentMeta.handle,
                  sessionId: turnRecord.subagentSessionId || undefined,
                  contextTokens: usageSnap.contextTokens,
                  tokenBreakdown: usageSnap,
                },
              },
              { debouncePersist: true }
            )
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
        if (stepState === 'ACTIVE') {
          agentCoord.recordToolStep(turnRecord.turnId, su);
        }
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
  if (turnRecord.subagentMeta) metaParts.push(`@${turnRecord.subagentMeta.handle}`);
  if (elapsedSec > 0) metaParts.push(`${elapsedSec.toFixed(1)}s`);
  if (acc.contextTokens > 0) metaParts.push(`${acc.contextTokens.toLocaleString('vi-VN')} ctx tokens`);
  if (acc.reusedWorker) metaParts.push('⚡ Warm');
  if (turnRecord.stoppedByUser) metaParts.push('Đã dừng');

  const logsArray = acc.logsOrder.map((k) => acc.logsMap.get(k)).filter(Boolean);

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
        ? { contextTokens: acc.contextTokens, tokenBreakdown: acc.tokenBreakdown }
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
          ? { contextTokens: acc.contextTokens, tokenBreakdown: acc.tokenBreakdown }
          : {}),
      },
    };
  }

  return tabsStore
    .appendMessage(turnRecord.tabId, assistantMsg, metaPatch, {
      parentMessageId: turnRecord.userMessageId || '',
      isTurnCompletion: true,
    })
    .catch((err) => {
      console.warn(`[Pocket AGY] Lỗi lưu lịch sử Tab ${turnRecord.tabId}: ${err.message}`);
    });
}

function emitTurnEvent(turnRecord, payload) {
  if (!turnRecord || turnRecord.completed) return;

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
    payload.type === 'coord' ||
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
    const hadActiveSubscriber = turnRecord.subscribers.size > 0;
    turnRecord.completed = true;
    turnRecord.finishedAt = Date.now();
    turnRecord.stoppedByUser = Boolean(payload.stoppedByUser);
    turnRecord.cancelExecution = null;
    agentCoord.finishTurn(turnRecord.turnId, { stoppedByUser: turnRecord.stoppedByUser });
    turnRecord.persistencePromise = persistCompletedTurnToTab(turnRecord);
    execRegistry.pruneFinished();

    for (const sub of Array.from(turnRecord.subscribers)) {
      removeTurnSubscriber(turnRecord, sub);
      if (!sub.res.writableEnded && !sub.res.destroyed) {
        sub.res.end();
      }
    }

    if (!isServerShuttingDown && !turnRecord.stoppedByUser && !turnRecord.skipSaveOnReset) {
      const doneTabMeta = tabsStore.getTabMeta(turnRecord.tabId);
      const qnState = quickNotify.getStatus();
      const isQuickCmdTurn =
        Boolean(qnState && qnState.quickTabId && qnState.quickTabId === turnRecord.tabId) ||
        Boolean(doneTabMeta && doneTabMeta.title === '⚡ Lệnh nhanh');

      if (!isQuickCmdTurn) {
        const elapsedSec = Math.max(0, (turnRecord.finishedAt - turnRecord.startedAt) / 1000);
        taskNotify
          .notifyTurnCompleted({
            tabId: turnRecord.tabId,
            tabTitle: doneTabMeta ? doneTabMeta.title : '',
            subagentMeta: turnRecord.subagentMeta || null,
            displayPrompt: turnRecord.displayPrompt || '',
            markdown: turnRecord.acc.fullMarkdown || '',
            errorMessage: turnRecord.acc.noticeMessage || '',
            elapsedSec,
            hadActiveSubscriber,
            fromNotificationAction: Boolean(turnRecord.fromNotificationAction),
          })
          .catch(() => {});
      }
    }
  }
}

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

  const sub = { res, heartbeat: null };
  sub.heartbeat = setInterval(() => {
    if (!res.writableEnded && !res.destroyed) {
      res.write(': ping\n\n');
    } else {
      removeTurnSubscriber(turnRecord, sub);
    }
  }, SSE_HEARTBEAT_MS);
  sub.heartbeat.unref();

  turnRecord.subscribers.add(sub);
  res.on('close', () => removeTurnSubscriber(turnRecord, sub));
}

// ===== WARM WORKER REWARM & LIFECYCLE =====
function ensureChatSandboxDir() {
  ensureDirSync(CHAT_SANDBOX_DIR);
  return CHAT_SANDBOX_DIR;
}

function getAvailableModelsSnapshot() {
  return subagentsStore.mergeModelsWithCustom(modelsCache || []);
}

function resolveSubagentExecutionProfile(subagent, { fallbackCwd, tabModel = 'Auto', tabMode = 'auto', tabEffort = 'Default' } = {}) {
  const isChatbot = Boolean(subagent && (subagent.tag === 'chatbot' || subagent.tag === 'chatting'));
  const baseModel = subagent && subagent.model && subagent.model !== 'Auto' ? subagent.model : (tabModel || 'Auto');
  const mode = isChatbot
    ? 'plan'
    : (subagent && VALID_MODES.has(subagent.mode) ? subagent.mode : (tabMode || 'auto'));
  const desiredEffort = isChatbot
    ? (subagent && VALID_EFFORTS.has(subagent.effort) ? subagent.effort : 'Default')
    : (subagent && VALID_EFFORTS.has(subagent.effort) ? subagent.effort : (tabEffort || 'Default'));

  const resolved = resolveModelAndThinking({
    modelId: baseModel,
    requestedEffort: desiredEffort,
    preferLowest: isChatbot,
    availableModels: getAvailableModelsSnapshot(),
  });
  const cwd = isChatbot ? ensureChatSandboxDir() : fallbackCwd;

  return {
    isChatbot,
    tag: isChatbot ? 'chatbot' : 'coding',
    cwd,
    model: resolved.model,
    mode,
    effort: resolved.effort,
    lowestEffort: resolved.info.lowestLevel,
    supportedThinkingLevels: resolved.info.supportedLevels,
    disableSlashCommands: isChatbot,
  };
}

// [CARBON-CHECK: P2-soft-throttle] Hardware profile manager & Low-RAM Anti-Conflict Guard
const HW_CONFIG_FILE = path.join(DATA_DIR, 'hardware-profile.json');
let currentHwOverride = 'auto';
try {
  if (fs.existsSync(HW_CONFIG_FILE)) {
    const saved = JSON.parse(fs.readFileSync(HW_CONFIG_FILE, 'utf8'));
    if (saved && saved.overrideMode) currentHwOverride = String(saved.overrideMode);
  }
} catch {}

function syncHardwareLimits(forceOverride = null) {
  if (forceOverride !== null) {
    currentHwOverride = String(forceOverride || 'auto').trim().toLowerCase();
    try {
      writeJsonAtomic(HW_CONFIG_FILE, { overrideMode: currentHwOverride });
    } catch {}
  }
  const effectiveMode = isTestMockMode() && forceOverride === null ? 'auto' : currentHwOverride;
  const hp = resolveHardwareProfile({ overrideMode: effectiveMode });
  if (typeof execRegistry.setSlotLimits === 'function') {
    execRegistry.setSlotLimits({ heavy: hp.maxHeavySlots, light: hp.maxLightSlots });
  }
  if (typeof agyRunner.setWarmPoolLimits === 'function') {
    agyRunner.setWarmPoolLimits({
      enabled: hp.warmPoolEnabled && !hp.memory.lowMemoryPressure,
      perTier: Math.max(hp.maxHeavySlots, hp.maxLightSlots),
      total: hp.maxHeavySlots + hp.maxLightSlots,
    });
  }
  if (hp.memory.lowMemoryPressure && typeof agyRunner.flushIdleWarmWorkers === 'function') {
    agyRunner.flushIdleWarmWorkers('low_memory_pressure');
  }
  return hp;
}
syncHardwareLimits();
// [CARBON-CHECK: P3-event-sync] Event-Driven Quota Sync (boot, turn_done, account_switch, manual)
const quotaTracker = createQuotaTracker({ dataDir: DATA_DIR, resolveAgyBin, buildChildEnv });
// [CARBON-CHECK: P4-server-init] Multi-Account & OAuth Manager
const accountManager = createAccountManager({
  accountsRoot: process.env.POCKET_AGY_ACCOUNTS_DIR || (process.env.POCKET_AGY_DATA_DIR ? path.join(DATA_DIR, 'accounts') : undefined),
  geminiDir: process.env.POCKET_AGY_GEMINI_DIR || undefined,
});
// [CARBON-CHECK: P5-lan-init] LAN-Only PIN Lock & Pure SVG QR Manager
const lanSecurity = createLanSecurityManager({ dataDir: DATA_DIR, port: PORT });
// [CARBON-CHECK: P5-deep-sleep] 30-min Deep-Sleep idle warm-pool flush & Wake-Lock state
let lastActivityTs = Date.now();
let wakeLockActive = false;
const deepSleepTimer = setInterval(() => {
  const snapNow = typeof execRegistry.slotSnapshot === 'function' ? execRegistry.slotSnapshot() : null;
  const anyActive = snapNow ? ((snapNow.heavyActive || 0) + (snapNow.lightActive || 0) > 0) : false;
  if (!anyActive && Date.now() - lastActivityTs >= 30 * 60 * 1000 && typeof agyRunner.flushIdleWarmWorkers === 'function') {
    agyRunner.flushIdleWarmWorkers('deep_sleep_30m');
  }
}, 60000);
if (typeof deepSleepTimer.unref === 'function') deepSleepTimer.unref();
if (!isTestMockMode()) {
  const bq = setTimeout(() => { quotaTracker.refreshQuota({ reason: 'server_boot' }).catch(() => {}); }, 1200);
  if (typeof bq.unref === 'function') bq.unref();
}

function rewarmWorkerForSlot({ tabId, subagentHandle, cwd, model, mode, effort, disableSlashCommands = false }) {
  // [CARBON-CHECK: v1.1.2-fix2] Skip AGY warm worker for free/*
  if (freeTgpt.isFreeModel(model)) return false;
  const hpNow = syncHardwareLimits();
  if (!isTestMockMode() && !hpNow.memory.lowMemoryPressure) {
    quotaTracker.refreshQuota({ reason: 'turn_or_warm' }).catch(() => {});
  }
  if (!hpNow.warmPoolEnabled || hpNow.memory.lowMemoryPressure) return false;
  const tabMeta = tabsStore.getTabMeta(tabId);
  if (!tabMeta) return false;
  if (execRegistry.isTabBusy(tabId)) return false;
  if (agyRunner.hasWorkerForSlot(tabId, subagentHandle)) return false;

  let sessionId = '';
  if (subagentHandle) {
    const entry = tabMeta.subagentSessions && typeof tabMeta.subagentSessions === 'object'
      ? tabMeta.subagentSessions[subagentHandle]
      : null;
    sessionId = entry && typeof entry.sessionId === 'string' ? entry.sessionId.trim() : '';
  } else {
    sessionId = typeof tabMeta.sessionId === 'string' ? tabMeta.sessionId.trim() : '';
  }

  if (!agyRunner.reserveWarmWorkerSlot(getModelTier(model, effort))) return false;

  const fresh = agyRunner.createPersistentWorker({
    tabId,
    subagentHandle,
    cwd,
    model,
    mode,
    effort,
    disableSlashCommands,
    sessionId,
  });
  agyRunner.refreshWorkerIdleTimer(fresh);
  return true;
}

function scheduleRewarmAfterStop(worker, turnRecord) {
  if (!worker || !worker.child || !worker.tabId) return;
  const slot = {
    tabId: worker.tabId,
    subagentHandle: worker.subagentHandle || '',
    cwd: worker.cwd,
    model: worker.model,
    mode: worker.mode,
    effort: worker.effort,
    disableSlashCommands: Boolean(worker.disableSlashCommands),
  };
  const { child } = worker;
  let fired = false;

  const go = async () => {
    if (fired) return;
    fired = true;
    try {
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

function stopBtwJobsMatching(predicate) {
  let stoppedCount = 0;
  for (const job of execRegistry.liveBtwJobs()) {
    if (predicate(job)) {
      job.stoppedByUser = true;
      job.killTimer = terminateChildProcess(job.child, job.killTimer);
      stoppedCount += 1;
    }
  }
  return stoppedCount;
}

function stopAllActiveExecutions(reason = 'server_shutdown') {
  let stoppedAny = false;
  let terminatedAny = false;

  for (const t of execRegistry.runningTurns()) {
    const res = stopSingleTurn(t, reason);
    stoppedAny = stoppedAny || res.stoppedTurn;
    terminatedAny = terminatedAny || res.terminatedProcess;
  }

  terminatedAny = agyRunner.destroyAllPersistentWorkers(reason) || terminatedAny;

  for (const job of execRegistry.liveOneShotJobs()) {
    job.stoppedByUser = true;
    job.killTimer = terminateChildProcess(job.child, job.killTimer);
    terminatedAny = true;
  }

  if (stopBtwJobsMatching(() => true) > 0) {
    terminatedAny = true;
  }

  return { stoppedTurn: stoppedAny, terminatedProcess: terminatedAny };
}

function runOneShotTurn({
  turnRecord,
  rawPrompt,
  targetCwd,
  mode,
  model,
  effort,
  disableSlashCommands = false,
  sessionId,
  isFallback = false,
}) {
  const job = {
    turnId: turnRecord.turnId,
    tabId: turnRecord.tabId,
    child: null,
    stoppedByUser: Boolean(turnRecord.stoppedByUser),
    completed: false,
    killTimer: null,
  };
  execRegistry.registerOneShot(job);

  const cleanupJob = () => {
    if (job.killTimer) {
      clearTimeout(job.killTimer);
      job.killTimer = null;
    }
    execRegistry.removeOneShot(turnRecord.turnId);
  };

  const child = agyRunner.spawnOneShotAgy({
    tabId: turnRecord.tabId,
    turnId: turnRecord.turnId,
    rawPrompt,
    cwd: targetCwd,
    mode,
    model,
    effort,
    sessionId,
    disableSlashCommands,
    onSpawnError(err) {
      job.completed = true;
      cleanupJob();
      emitTurnEvent(turnRecord, { type: 'error', error: `Không thể khởi chạy agy: ${err.message}` });
      emitTurnEvent(turnRecord, { type: 'done', code: 1, signal: null, stoppedByUser: false, fallback: isFallback });
    },
    onAgyEvent(parsed) {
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
    },
    onRaw(text) {
      emitTurnEvent(turnRecord, { type: 'raw', text });
    },
    onStderr(cleaned) {
      if (job.stoppedByUser && /context canceled/i.test(cleaned)) return;
      emitTurnEvent(turnRecord, { type: 'stderr', text: cleaned });
    },
    onClose(code, signal, procErr) {
      job.completed = true;
      const stoppedByUser = Boolean(job.stoppedByUser || turnRecord.stoppedByUser);
      cleanupJob();
      if (procErr && !stoppedByUser) {
        emitTurnEvent(turnRecord, { type: 'error', error: `Lỗi tiến trình agy: ${procErr.message}` });
      }
      emitTurnEvent(turnRecord, {
        type: 'done',
        code,
        signal,
        stoppedByUser,
        fallback: isFallback,
      });
    },
  });

  if (child) {
    job.child = child;
    turnRecord.cancelExecution = () => {
      job.stoppedByUser = true;
      job.killTimer = terminateChildProcess(job.child, job.killTimer);
      return true;
    };
  }
}

// ===== MODELS & SUBAGENTS API =====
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
      } catch {}
    }, 25000);
    timeout.unref();

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });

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
        const cleanErr = stripAnsi(stderr).trim();
        reject(new Error(cleanErr || `Lệnh agy models thoát với mã ${code}.`));
        return;
      }

      const parsedModels = [{ id: 'Auto', label: 'Auto (Mặc định)' }];
      const seen = new Set(['Auto']);

      for (const rawLine of stdout.split('\n')) {
        const withoutAnsi = stripAnsi(rawLine);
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
  try {
    const body = await readJsonBody(req);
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

async function handlePostSubagent(req, res) {
  try {
    const body = await readJsonBody(req);
    const saved = await subagentsStore.upsertSubagent(body, {
      availableModels: getAvailableModelsSnapshot(),
    });
    agyRunner.destroyMatchingIdleWorkers(
      (w) => w.subagentHandle === saved.handle,
      'subagent_config_updated'
    );

    try {
      const openPinnedTabs = tabsStore
        .getIndexSnapshot()
        .tabs.filter((t) => !t.archived && t.activeSubagentHandle === saved.handle)
        .slice(0, 2);
      for (const t of openPinnedTabs) {
        const prof = resolveSubagentExecutionProfile(saved, {
          fallbackCwd: t.cwd,
          tabModel: t.model,
          tabMode: t.mode,
          tabEffort: t.effort,
        });
        if (prof.cwd && fs.existsSync(prof.cwd)) {
          rewarmWorkerForSlot({
            tabId: t.id,
            subagentHandle: saved.handle,
            cwd: prof.cwd,
            model: prof.model,
            mode: prof.mode,
            effort: prof.effort,
            disableSlashCommands: prof.disableSlashCommands,
          });
        }
      }
    } catch {}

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
      agyRunner.destroyMatchingIdleWorkers((w) => w.subagentHandle === deletedHandle, 'subagent_deleted');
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
    coord: agentCoord.getActiveSummaryForTab(turnRecord.tabId),
  };
}

async function handleGetTabs(urlObj, res) {
  const id = (urlObj.searchParams.get('id') || '').trim();
  const activate = urlObj.searchParams.get('activate') === '1';
  const includeActive = urlObj.searchParams.get('includeActive') === '1';

  try {
    if (id) {
      const pendingTurn = execRegistry.latestTurnOfTab(id);
      if (pendingTurn && pendingTurn.persistencePromise) {
        await pendingTurn.persistencePromise;
      }
      const detail = await tabsStore.getTabDetail(id, { activate });
      sendJson(res, 200, {
        ...detail,
        ...execRegistry.runtimeSnapshot(),
        activeTurn: pendingTurn && !pendingTurn.completed ? serializeTurnSummary(pendingTurn) : null,
      });
      return;
    }

    const snap = tabsStore.getIndexSnapshot();
    let activeDetail = null;
    if (includeActive && snap.activeTabId) {
      const pendingTurn = execRegistry.latestTurnOfTab(snap.activeTabId);
      if (pendingTurn && pendingTurn.persistencePromise) {
        await pendingTurn.persistencePromise;
      }
      activeDetail = await tabsStore.getTabDetail(snap.activeTabId);
    }

    sendJson(res, 200, {
      ...snap,
      ...execRegistry.runtimeSnapshot(),
      activeDetail,
    });
  } catch (err) {
    sendJson(res, err.statusCode || 400, { error: err.message });
  }
}

async function handlePostCreateTab(req, res) {
  try {
    const body = await readJsonBody(req);
    const created = await tabsStore.createTab(body);
    sendJson(res, 200, {
      ok: true,
      ...created,
      ...execRegistry.runtimeSnapshot(),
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
      agyRunner.destroyMatchingIdleWorkers((w) => {
        if (w.tabId !== id) return false;
        if (w.unusedNewSession && (w.subagentHandle || '') !== (t.activeSubagentHandle || '')) {
          return true;
        }
        if (!w.subagentHandle) {
          return w.cwd !== t.cwd || w.model !== t.model || w.mode !== t.mode || w.effort !== t.effort;
        }
        const sa = subagentsStore.findSubagent(w.subagentHandle);
        if (!sa) return true;
        const prof = resolveSubagentExecutionProfile(sa, {
          fallbackCwd: t.cwd,
          tabModel: t.model,
          tabMode: t.mode,
          tabEffort: t.effort,
        });
        return (
          w.cwd !== prof.cwd ||
          w.model !== prof.model ||
          w.mode !== prof.mode ||
          w.effort !== prof.effort ||
          Boolean(w.disableSlashCommands) !== Boolean(prof.disableSlashCommands)
        );
      }, 'tab_config_updated');

      if (typeof body.activeSubagentHandle === 'string' && t.activeSubagentHandle) {
        const pinnedSa = subagentsStore.findSubagent(t.activeSubagentHandle);
        if (pinnedSa) {
          const prof = resolveSubagentExecutionProfile(pinnedSa, {
            fallbackCwd: t.cwd,
            tabModel: t.model,
            tabMode: t.mode,
            tabEffort: t.effort,
          });
          if (prof.cwd && fs.existsSync(prof.cwd)) {
            try {
              rewarmWorkerForSlot({
                tabId: t.id,
                subagentHandle: pinnedSa.handle,
                cwd: prof.cwd,
                model: prof.model,
                mode: prof.mode,
                effort: prof.effort,
                disableSlashCommands: prof.disableSlashCommands,
              });
            } catch {}
          }
        }
      }
    }

    sendJson(res, 200, {
      ok: true,
      ...updated,
      ...execRegistry.runtimeSnapshot(),
    });
  } catch (err) {
    sendJson(res, err.statusCode || 400, { error: err.message });
  }
}

async function handlePostImportTab(req, res) {
  try {
    const body = await readJsonBody(req);
    const targetId = typeof body.id === 'string' && isSafeId(body.id)
      ? body.id
      : tabsStore.getActiveOrDefaultTab().id;
    const imported = await tabsStore.importLegacySessionToTab(targetId, body);
    sendJson(res, 200, {
      ok: true,
      ...imported,
      ...execRegistry.runtimeSnapshot(),
    });
  } catch (err) {
    sendJson(res, err.statusCode || 400, { error: err.message });
  }
}

async function handlePostSwitchBranch(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendJson(res, err.statusCode || 400, { error: err.message });
    return;
  }

  const tabId = typeof body.tabId === 'string' ? body.tabId.trim() : '';
  if (!isSafeId(tabId)) {
    sendJson(res, 400, { error: 'Mã Tab không hợp lệ.' });
    return;
  }

  if (execRegistry.isTabBusy(tabId)) {
    sendJson(res, 409, { error: 'Tab đang chạy tiến trình agy. Hãy dừng trước khi chuyển nhánh.', tabId });
    return;
  }
  const latest = execRegistry.latestTurnOfTab(tabId);
  if (latest && latest.persistencePromise) {
    await latest.persistencePromise.catch(() => {});
  }

  try {
    const result = await tabsStore.switchMessageBranch(tabId, {
      forkKey: typeof body.forkKey === 'string' ? body.forkKey : '',
      targetMessageId: typeof body.targetMessageId === 'string' ? body.targetMessageId.trim() : '',
      direction: Number(body.direction) || 0,
    });
    agyRunner.destroyMatchingIdleWorkers((w) => w.tabId === tabId, 'branch_switched');
    sendJson(res, 200, {
      ok: true,
      ...result,
      ...execRegistry.runtimeSnapshot(),
    });
  } catch (err) {
    sendJson(res, err.statusCode || 400, { error: err.message });
  }
}

async function handlePostForkTab(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendJson(res, err.statusCode || 400, { error: err.message });
    return;
  }

  const tabId = typeof body.tabId === 'string' ? body.tabId.trim() : '';
  if (!isSafeId(tabId)) {
    sendJson(res, 400, { error: 'Mã Tab nguồn không hợp lệ.' });
    return;
  }

  try {
    const pending = execRegistry.latestTurnOfTab(tabId);
    if (pending && pending.persistencePromise) {
      await pending.persistencePromise.catch(() => {});
    }
    const forked = await tabsStore.forkTabConversation(tabId, {
      upToMessageId: typeof body.upToMessageId === 'string' ? body.upToMessageId.trim() : '',
      includeTargetMessage: body.includeTargetMessage !== false,
      title: typeof body.title === 'string' ? body.title : '',
      activate: body.activate !== false,
    });
    sendJson(res, 200, {
      ok: true,
      ...forked,
      ...execRegistry.runtimeSnapshot(),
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

  const runningOnTab = execRegistry.runningTurn(id);
  if (runningOnTab) {
    stopSingleTurn(runningOnTab, 'tab_deleted');
  }
  execRegistry.forgetTab(id);
  stopBtwJobsMatching((j) => j.tabId === id);
  btwRamStore.clearTab(id);
  agyRunner.destroyMatchingIdleWorkers((w) => w.tabId === id, 'tab_deleted');

  try {
    const result = await tabsStore.deleteTabPermanently(id);
    sendJson(res, 200, {
      ok: true,
      ...result,
      ...execRegistry.runtimeSnapshot(),
    });
  } catch (err) {
    sendJson(res, err.statusCode || 400, { error: err.message });
  }
}

// ===== TURN STATUS, STREAM & CHAT EXECUTION =====
function handleGetTurnStatus(urlObj, res) {
  const requestedTabId = (urlObj.searchParams.get('tabId') || '').trim();
  const snap = execRegistry.runtimeSnapshot();
  const targetTurn = requestedTabId
    ? execRegistry.latestTurnOfTab(requestedTabId)
    : execRegistry.latestTurn();

  sendJson(res, 200, {
    hasTurn: Boolean(targetTurn),
    busy: Boolean(targetTurn && !targetTurn.completed),
    globalBusy: snap.runningTabIds.length > 0,
    ...snap,
    maxConcurrentTurns: execRegistry.maxTotalSlots,
    turn: targetTurn ? serializeTurnSummary(targetTurn) : null,
  });
}

function handleGetTurnStream(req, urlObj, res) {
  const requestedTurnId = (urlObj.searchParams.get('turnId') || '').trim();
  const requestedTabId = (urlObj.searchParams.get('tabId') || '').trim();
  const rawSince = Number.parseInt(urlObj.searchParams.get('since') || '0', 10);
  const sinceSeq = Number.isFinite(rawSince) && rawSince > 0 ? rawSince : 0;

  const targetTurn = requestedTurnId
    ? execRegistry.turnById(requestedTurnId)
    : requestedTabId
    ? execRegistry.latestTurnOfTab(requestedTabId)
    : execRegistry.latestTurn();

  if (!targetTurn) {
    sendJson(res, 404, { error: 'Không tìm thấy lượt chạy yêu cầu trên server.' });
    return;
  }

  subscribeToTurn(targetTurn, req, res, sinceSeq);
}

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
  const editFromMessageId =
    typeof body.editFromMessageId === 'string' ? body.editFromMessageId.trim().slice(0, 64) : '';

  if (editFromMessageId) {
    const runningOld = execRegistry.latestTurnOfTab(tabId);
    if (runningOld && !runningOld.completed) {
      stopSingleTurn(runningOld, 'user_stop');
      const waitDeadline = Date.now() + 5000;
      while (!runningOld.completed && Date.now() < waitDeadline) {
        await new Promise((r) => setTimeout(r, 40));
      }
    }
    if (runningOld && runningOld.persistencePromise) {
      await runningOld.persistencePromise.catch(() => {});
    }
  }

  const admission = execRegistry.beginSetup(tabId);
  if (!admission.ok) {
    if (admission.code === 'tab_busy') {
      sendJson(res, 409, {
        error: 'Tab này đang có tiến trình agy chạy. Vui lòng chờ hoàn tất hoặc bấm Dừng.',
        activeTurnId: admission.turn ? admission.turn.turnId : null,
        tabId,
        ...execRegistry.runtimeSnapshot(),
      });
      return;
    }
    sendJson(res, 409, {
      error: `Đã đạt giới hạn tối đa ${execRegistry.maxTotalSlots} tiến trình chạy đồng thời để bảo vệ RAM Termux. Vui lòng chờ một Tab hoàn tất hoặc bấm Dừng.`,
      maxConcurrentTurns: execRegistry.maxTotalSlots,
      ...execRegistry.runtimeSnapshot(),
    });
    return;
  }

  try {
    const fromNotificationAction = Boolean(body && body.fromNotificationAction);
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

    let resolvedSubagent = null;
    let subagentTaskText = rawUserInput;
    let nextActiveSubagentHandle = tabMeta.activeSubagentHandle || '';
    const explicitHandle = typeof body.subagentHandle === 'string' ? body.subagentHandle.trim() : '';
    const directive = subagentsStore.parseMentionDirective(rawUserInput);

    if (body.unpinSubagent === true || (directive && directive.type === 'unpin')) {
      const previousPinned = nextActiveSubagentHandle;
      nextActiveSubagentHandle = '';
      subagentTaskText = directive ? directive.taskPrompt : rawUserInput;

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
          { activeSubagentHandle: '' },
          editFromMessageId ? { editFromMessageId } : {}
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

        execRegistry.registerTurn(quickTurnRecord);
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
        nextActiveSubagentHandle = '';
      }
    }

    const isSubagent = Boolean(resolvedSubagent);

    let turnCtx;
    try {
      turnCtx = await tabsStore.prepareChatTurnContext(tabId, {
        editFromMessageId,
        requestedSessionId,
        isSubagent,
        subagentHandle: isSubagent ? resolvedSubagent.handle : '',
      });
    } catch (ctxErr) {
      sendJson(res, ctxErr.statusCode || 400, { error: ctxErr.message });
      return;
    }

    if (!isSubagent) {
      sessionId = turnCtx.effectiveSessionId || '';
    }
    const supersedeNote = turnCtx.supersededPromptText
      ? `[LƯU Ý: Người dùng vừa chỉnh sửa yêu cầu ngay trước đó. Hãy BỎ QUA yêu cầu cũ "${turnCtx.supersededPromptText}" cùng mọi phản hồi dở dang cho nó; chỉ xử lý yêu cầu đã chỉnh sửa bên dưới.]\n\n`
      : '';
    const isEditTurn = Boolean(editFromMessageId);

    const saProfile = isSubagent
      ? resolveSubagentExecutionProfile(resolvedSubagent, {
          fallbackCwd: targetCwd,
          tabModel: model,
          tabMode: mode,
          tabEffort: effort,
        })
      : null;

    const executionCwd = saProfile ? saProfile.cwd : targetCwd;
    const isChatbot = Boolean(saProfile && saProfile.isChatbot);
    const disableSlashCommands = Boolean(saProfile && saProfile.disableSlashCommands);
    let subagentMeta = null;
    let subagentSessionId = '';
    let effectivePromptForAgy = '';
    let displayPrompt = directive && directive.type === 'unpin' ? subagentTaskText : rawUserInput;

    const effectiveModelForTier = saProfile ? saProfile.model : model;
    const effectiveEffortForTier = saProfile ? saProfile.effort : effort;
    const turnTier = getModelTier(effectiveModelForTier, effectiveEffortForTier);

    const tierRes = execRegistry.assignTier(tabId, turnTier);
    if (!tierRes.ok) {
      const otherTier = turnTier === TIER_HEAVY ? TIER_LIGHT : TIER_HEAVY;
      sendJson(res, 409, {
        error: `Đã full ${SLOT_LIMITS[turnTier]}/${SLOT_LIMITS[turnTier]} slot model ${tierLabel(turnTier)} (${effectiveModelForTier}). Hãy chờ một lượt model ${tierLabel(turnTier)} xong, bấm Dừng, hoặc chuyển sang model ${tierLabel(otherTier)}.`,
        code: 'tier_slots_full',
        tier: turnTier,
        model: effectiveModelForTier,
        maxConcurrentTurns: execRegistry.maxTotalSlots,
        ...execRegistry.runtimeSnapshot(),
      });
      return;
    }

    if (isSubagent && saProfile) {
      model = saProfile.model;
      mode = saProfile.mode;
      effort = saProfile.effort;
    }

    // Dựng khối chỉ dẫn phối hợp đa Agent song song (nếu có peer đang sửa cùng workspace)
    const coordSection = agentCoord.buildPromptCoordinationSection({
      tabId,
      cwd: executionCwd,
      mode,
      isChatbot,
      cliPath: COORD_CLI_PATH,
      openSameCwdTabs: tabsStore.countOpenTabsInCwd(executionCwd),
    });

    if (isSubagent && saProfile) {
      const existingSaEntry =
        tabMeta.subagentSessions && typeof tabMeta.subagentSessions === 'object'
          ? tabMeta.subagentSessions[resolvedSubagent.handle]
          : null;
      subagentSessionId = typeof turnCtx.effectiveSessionId === 'string' ? turnCtx.effectiveSessionId.trim() : '';
      const isResumedSaSession = Boolean(subagentSessionId);

      let tabContextSummary = '';
      if (resolvedSubagent.includeTabContext && isEditTurn && !isResumedSaSession) {
        tabContextSummary = turnCtx.priorBranchSeed || '';
      } else if (resolvedSubagent.includeTabContext) {
        tabContextSummary = isResumedSaSession
          ? await tabsStore.getContextDeltaForSubagent(
              tabId,
              resolvedSubagent.handle,
              existingSaEntry ? existingSaEntry.updatedAt : 0,
              3500
            )
          : await tabsStore.getRecentContextSummary(tabId, 6000);
      }

      const attachmentAndCoord = [promptPrefix, coordSection].filter(Boolean).join('\n\n');
      effectivePromptForAgy = subagentsStore.buildSubagentPrompt({
        subagent: resolvedSubagent,
        userPrompt: supersedeNote + subagentTaskText,
        tabContextSummary,
        attachmentBlock: attachmentAndCoord,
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
        tag: saProfile.tag,
        model,
      };
    } else {
      if (!displayPrompt.trim() && verifiedAttachments.length > 0) {
        displayPrompt = 'Hãy phân tích tệp đính kèm này.';
      }
      // Giữ promptPrefix ở vị trí đầu tiên để tương thích tuyệt đối với preview đính kèm,
      // và đặt displayPrompt ở dòng cuối cùng.
      const prefixBlocks = [promptPrefix, coordSection, turnCtx.priorBranchSeed].filter(Boolean);
      if (turnCtx.priorBranchSeed) {
        const headWithoutSeed = [promptPrefix, coordSection].filter(Boolean).join('\n\n');
        effectivePromptForAgy =
          `${headWithoutSeed ? headWithoutSeed + '\n\n' : ''}${turnCtx.priorBranchSeed}\n\n---\n[YÊU CẦU MỚI NHẤT CỦA NGƯỜI DÙNG]\n${supersedeNote}${displayPrompt}`;
      } else if (prefixBlocks.length > 0) {
        effectivePromptForAgy = `${prefixBlocks.join('\n\n')}\n\n${supersedeNote}${displayPrompt}`;
      } else {
        effectivePromptForAgy = `${supersedeNote}${displayPrompt}`;
      }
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
        ...(!isSubagent && !turnCtx.effectiveSessionId && (isEditTurn || turnCtx.sessionStrategy !== 'normal')
          ? { clearSessionId: true }
          : {}),
      },
      isEditTurn ? { editFromMessageId } : {}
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
      fromNotificationAction,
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

    execRegistry.registerTurn(turnRecord);
    subscribeToTurn(turnRecord, req, res, 0);

    // Đăng ký vào bộ điều phối đa Agent (nếu đây là lượt coding có quyền sửa file)
    agentCoord.registerTurn({
      turnId,
      tabId,
      tabTitle: updatedTabMeta ? updatedTabMeta.title : '',
      subagentMeta,
      cwd: executionCwd,
      mode,
      model,
      displayPrompt,
      isChatbot,
    });

    const coordSummaryNow = agentCoord.getActiveSummaryForTab(tabId);

    const targetWorkerSessionId = isSubagent ? subagentSessionId : sessionId;
    const targetSubagentHandle = isSubagent ? resolvedSubagent.handle : '';
    const desiredConfig = {
      tabId,
      subagentHandle: targetSubagentHandle,
      cwd: executionCwd,
      model,
      mode,
      effort,
      disableSlashCommands,
      sessionId: targetWorkerSessionId,
    };

    if (freeTgpt.isFreeModel(model)) {
    emitTurnEvent(turnRecord, {
      type: 'status', phase: 'init', reusedWorker: false,
      sessionId: isSubagent ? '' : sessionId,
      subagentSessionId: isSubagent ? subagentSessionId : '',
      activeSubagentHandle: nextActiveSubagentHandle,
      startedAt: turnRecord.startedAt,
      tabTitle: updatedTabMeta ? updatedTabMeta.title : '',
      subagent: subagentMeta, userMessageId, coord: coordSummaryNow,
    });
    /* [CARBON-CHECK: v1.1.1] */ freeTgpt.runFreeTgptTurn({ turnRecord, prompt: effectivePromptForAgy || displayPrompt, cwd: executionCwd, model, tabsStore, execRegistry, emitTurnEvent });
    return;
  }

  let worker = agyRunner.findReusableWorker(desiredConfig);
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
      agyRunner.destroyMatchingIdleWorkers(
        (w) =>
          Boolean(targetWorkerSessionId && w.sessionId && w.sessionId === targetWorkerSessionId) ||
          (w.tabId === tabId && (w.subagentHandle || '') === targetSubagentHandle),
        'config_changed'
      );

      if (!agyRunner.reserveWarmWorkerSlot(turnTier)) {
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
          coord: coordSummaryNow,
        });

        runOneShotTurn({
          turnRecord,
          rawPrompt: effectivePromptForAgy,
          targetCwd: executionCwd,
          mode,
          model,
          effort,
          disableSlashCommands,
          sessionId: targetWorkerSessionId,
          isFallback: false,
        });
        return;
      }

      try {
        worker = agyRunner.createPersistentWorker(desiredConfig);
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
          coord: coordSummaryNow,
        });
        emitTurnEvent(turnRecord, {
          type: 'stderr',
          text: `Không thể tạo persistent worker (${spawnErr.message}), chuyển sang fallback -p...`,
        });
        runOneShotTurn({
          turnRecord,
          rawPrompt: effectivePromptForAgy,
          targetCwd: executionCwd,
          mode,
          model,
          effort,
          disableSlashCommands,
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
      const destroyed = agyRunner.destroySingleWorker(worker, reason);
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
      agyRunner.destroySingleWorker(worker, 'persistent_error_fallback');
      emitTurnEvent(turnRecord, {
        type: 'stderr',
        text: `${reasonText} — tự động fallback sang chế độ -p${effectiveSessionId ? ' --resume' : ''}...`,
      });
      runOneShotTurn({
        turnRecord,
        rawPrompt: effectivePromptForAgy,
        targetCwd: executionCwd,
        mode,
        model,
        effort,
        disableSlashCommands,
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
        if (!turn.stoppedByUser) {
          agyRunner.refreshWorkerIdleTimer(worker);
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
      coord: coordSummaryNow,
    });

    if (coordSummaryNow && coordSummaryNow.peerCount > 0) {
      const peerNames = coordSummaryNow.peers.map((p) => p.agentLabel).join(', ');
      emitTurnEvent(turnRecord, {
        type: 'coord',
        kind: 'active_peers',
        text: `🤝 Đang phối hợp song song cùng workspace với: ${peerNames}`,
        coord: coordSummaryNow,
      });
    }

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
    execRegistry.endSetup(tabId);
  }
}

async function handlePostStop(req, res) {
  const body = await readJsonBody(req).catch(() => ({}));
  const turnId = typeof body.turnId === 'string' ? body.turnId.trim() : '';
  const tabId = typeof body.tabId === 'string' ? body.tabId.trim() : '';

  const targetTurn = turnId
    ? execRegistry.turnById(turnId)
    : tabId
    ? execRegistry.latestTurnOfTab(tabId)
    : execRegistry.latestTurn();

  if (targetTurn) {
    const { stoppedTurn, terminatedProcess } = stopSingleTurn(targetTurn, 'user_stop');
    sendJson(res, 200, {
      ok: true,
      stopped: stoppedTurn,
      workerReset: terminatedProcess,
      tabId: targetTurn.tabId,
      ...execRegistry.runtimeSnapshot(),
    });
    return;
  }

  sendJson(res, 200, {
    ok: true,
    stopped: false,
    workerReset: false,
    ...execRegistry.runtimeSnapshot(),
  });
}

// ===== /BTW EPHEMERAL SIDE QUESTION =====
function handleGetBtw(urlObj, res) {
  const requestedTabId = (urlObj.searchParams.get('tabId') || '').trim();
  const tabMeta = requestedTabId
    ? tabsStore.getTabMeta(requestedTabId)
    : tabsStore.getActiveOrDefaultTab();
  if (!tabMeta) {
    sendJson(res, 404, { error: 'Không tìm thấy Tab yêu cầu.' });
    return;
  }
  const activeJob = execRegistry.btwOfTab(tabMeta.id);
  sendJson(res, 200, {
    ok: true,
    tabId: tabMeta.id,
    runningBtwId: activeJob ? activeJob.btwId : '',
    items: btwRamStore.getHistory(tabMeta.id),
    slots: execRegistry.slotSnapshot(),
  });
}

function handleDeleteBtw(urlObj, res) {
  const requestedTabId = (urlObj.searchParams.get('tabId') || '').trim();
  const tabMeta = requestedTabId
    ? tabsStore.getTabMeta(requestedTabId)
    : tabsStore.getActiveOrDefaultTab();
  if (!tabMeta) {
    sendJson(res, 404, { error: 'Không tìm thấy Tab yêu cầu.' });
    return;
  }
  stopBtwJobsMatching((j) => j.tabId === tabMeta.id);
  btwRamStore.clearTab(tabMeta.id);
  sendJson(res, 200, {
    ok: true,
    tabId: tabMeta.id,
    items: [],
    slots: execRegistry.slotSnapshot(),
  });
}

async function handlePostBtwStop(req, res) {
  const body = await readJsonBody(req).catch(() => ({}));
  const btwId = typeof body.btwId === 'string' ? body.btwId.trim() : '';
  const tabId = typeof body.tabId === 'string' ? body.tabId.trim() : '';

  const stoppedCount = stopBtwJobsMatching((j) => {
    if (btwId) return j.btwId === btwId;
    if (tabId) return j.tabId === tabId;
    return false;
  });

  sendJson(res, 200, {
    ok: true,
    stopped: stoppedCount > 0,
    slots: execRegistry.slotSnapshot(),
  });
}

async function /* [CARBON-CHECK: v1.1.2] */ handlePostBtw(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendJson(res, err.statusCode || 400, { error: err.message });
    return;
  }

  const requestedTabId = typeof body.tabId === 'string' && body.tabId.trim() ? body.tabId.trim() : '';
  const tabMeta = requestedTabId
    ? tabsStore.getTabMeta(requestedTabId)
    : tabsStore.getActiveOrDefaultTab();
  if (!tabMeta) {
    sendJson(res, 404, { error: 'Không tìm thấy Tab hội thoại yêu cầu.' });
    return;
  }

  const tabId = tabMeta.id;
  const rawQuestionInput =
    typeof body.question === 'string' && body.question.trim()
      ? body.question
      : typeof body.prompt === 'string'
      ? body.prompt
      : '';
  const parsedCmd = parseBtwCommand(rawQuestionInput);
  const question = (parsedCmd.isBtw ? parsedCmd.question : String(rawQuestionInput || '').replace(/\0/g, '').trim()).slice(
    0,
    12000
  );

  if (!question) {
    sendJson(res, 400, { error: 'Vui lòng nhập câu hỏi bên lề sau lệnh /btw.' });
    return;
  }

  let explicitModel = '';
  if (typeof body.model === 'string' && body.model.trim()) {
    const trimmedM = body.model.trim();
    if (trimmedM !== 'Auto') {
      const mCheck = validateModelId(trimmedM);
      if (!mCheck.ok) {
        sendJson(res, 400, { error: mCheck.error });
        return;
      }
      explicitModel = mCheck.id;
    } else {
      explicitModel = 'Auto';
    }
  }

  const usedByTier = execRegistry.slotUsage();
  const btwCfg = resolveBtwExecutionConfig({
    explicitModel,
    tabModel: tabMeta.model || 'Auto',
    slotUsage: usedByTier,
    slotLimits: SLOT_LIMITS,
    availableModels: getAvailableModelsSnapshot(),
  });
    const useFreeBtw = !process.env.POCKET_AGY_BIN
      && process.env.POCKET_AGY_BTW_FREE !== '0'
      && (
        freeTgpt.isFreeModel(explicitModel)
        || !explicitModel
        || explicitModel === 'Auto'
        || explicitModel === tabMeta.model
      );
    if (useFreeBtw) {
      btwCfg.model = freeTgpt.isFreeModel(explicitModel) ? explicitModel : 'free/btw';
      btwCfg.tier = TIER_LIGHT;
    }

  const btwId = `btw_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
  const startedAt = Date.now();
  const job = {
    btwId,
    tabId,
    tier: btwCfg.tier,
    child: null,
    stoppedByUser: false,
    completed: false,
    killTimer: null,
    timeoutTimer: null,
  };

  const admitRes = execRegistry.admitBtw(job);
  if (!admitRes.ok) {
    if (admitRes.code === 'btw_already_running') {
      sendJson(res, 409, {
        error: 'Tab này đang trả lời một câu hỏi /btw. Vui lòng chờ vài giây hoặc bấm Dừng trong hộp /btw.',
        code: 'btw_already_running',
        btwId: admitRes.job.btwId,
        slots: execRegistry.slotSnapshot(),
      });
      return;
    }
    if (admitRes.code === 'max_concurrent_turns') {
      sendJson(res, 409, {
        error: `Đã đạt giới hạn tối đa ${execRegistry.maxTotalSlots} tiến trình chạy đồng thời để bảo vệ RAM Termux.`,
        code: 'max_concurrent_turns',
        maxConcurrentTurns: execRegistry.maxTotalSlots,
        slots: execRegistry.slotSnapshot(),
      });
      return;
    }
    sendJson(res, 409, {
      error: `Đã full ${SLOT_LIMITS[btwCfg.tier]}/${SLOT_LIMITS[btwCfg.tier]} slot model ${tierLabel(btwCfg.tier)}. Vui lòng chờ một tiến trình hoàn tất rồi hỏi lại /btw.`,
      code: 'tier_slots_full',
      tier: btwCfg.tier,
      slots: execRegistry.slotSnapshot(),
    });
    return;
  }

  const rawCwd = typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : tabMeta.cwd;
  let execCwd = rawCwd;
  try {
    if (!execCwd || !fs.existsSync(execCwd) || !fs.statSync(execCwd).isDirectory()) {
      execCwd = ensureChatSandboxDir();
    }
  } catch {
    execCwd = ensureChatSandboxDir();
  }

  let fullBtwPrompt = '';
  let whileMainBusy = false;
  try {
    const liveMainTurn = execRegistry.runningTurn(tabId);
    whileMainBusy = Boolean(liveMainTurn);
    const liveTurnSummary = summarizeLiveTurnForBtw(liveMainTurn);
    const recentHistorySummary = await tabsStore.getRecentContextSummary(tabId, 5500);
    const recentBtwItems = btwRamStore.getHistory(tabId);

    fullBtwPrompt = buildBtwPrompt({
      question,
      tabTitle: tabMeta.title || '',
      cwd: execCwd,
      recentHistorySummary,
      liveTurnSummary,
      recentBtwItems,
    });
  } catch (prepErr) {
    execRegistry.removeBtw(btwId);
    sendJson(res, 500, { error: `Không thể khởi tạo ngữ cảnh /btw: ${prepErr.message}` });
    return;
  }

  let fullAnswer = '';
  let lastStepIndex = null;
  let errorNotice = '';
  let lastStderrLine = '';
  let sseReady = false;
  let heartbeat = null;

  const sendSse = (payload) => {
    if (sseReady && !res.writableEnded && !res.destroyed) {
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    }
  };

  const cleanupBtwJob = () => {
    job.completed = true;
    if (heartbeat) {
      clearInterval(heartbeat);
      heartbeat = null;
    }
    if (job.timeoutTimer) {
      clearTimeout(job.timeoutTimer);
      job.timeoutTimer = null;
    }
    if (job.killTimer) {
      clearTimeout(job.killTimer);
      job.killTimer = null;
    }
    execRegistry.removeBtw(btwId);
  };

  const child = (useFreeBtw ? freeTgpt.spawnBtwProcess : agyRunner.spawnOneShotAgy)({
    tabId,
    rawPrompt: fullBtwPrompt,
    cwd: execCwd,
    mode: btwCfg.mode,
    model: btwCfg.model,
    effort: btwCfg.effort,
    disableSlashCommands: btwCfg.disableSlashCommands,
    onSpawnError(spawnErr) {
      cleanupBtwJob();
      sendJson(res, 500, { error: `Không thể khởi chạy tiến trình /btw: ${spawnErr.message}` });
    },
    onAgyEvent(parsed) {
      if (!parsed || typeof parsed !== 'object') return;
      if (parsed.event === 'step_update' && parsed.step_update) {
        const su = parsed.step_update;
        if (su.step_type === 'agent_response' && typeof su.text_delta === 'string' && su.text_delta.length > 0) {
          let chunkText = su.text_delta;
          if (
            lastStepIndex !== null &&
            su.step_index !== undefined &&
            su.step_index !== lastStepIndex &&
            fullAnswer.length > 0 &&
            !fullAnswer.endsWith('\n\n')
          ) {
            const sep = fullAnswer.endsWith('\n') ? '\n' : '\n\n';
            fullAnswer += sep;
            chunkText = sep + chunkText;
          }
          if (su.step_index !== undefined) lastStepIndex = su.step_index;
          fullAnswer += su.text_delta;
          sendSse({ type: 'delta', btwId, text: chunkText });
          return;
        }
        if (su.step_type === 'tool') {
          const toolName = su.tool_name || (su.tool_info && su.tool_info.name) || 'tool';
          const summary = summarizeToolParamsServer(su.tool_info && su.tool_info.parameters);
          sendSse({
            type: 'tool',
            btwId,
            state: su.state || 'ACTIVE',
            name: toolName,
            summary,
          });
        }
        return;
      }

      if (parsed.event === 'result' && parsed.result) {
        const r = parsed.result;
        if (!fullAnswer && typeof r.response === 'string' && r.response.trim()) {
          fullAnswer = r.response;
          sendSse({ type: 'delta', btwId, text: r.response });
        }
        if (r.status === 'ERROR' && r.error && !job.stoppedByUser) {
          if (r.finished_reason !== 'interrupted' && !/context canceled/i.test(r.error)) {
            errorNotice = String(r.error);
            sendSse({ type: 'error', btwId, error: errorNotice });
          }
        }
      }
    },
    onStderr(cleaned) {
      if (job.stoppedByUser || /context canceled/i.test(cleaned)) return;
      if (!errorNotice) lastStderrLine = cleaned.slice(0, 500);
    },
    onClose(code, _signal, procErr) {
      cleanupBtwJob();

      if (procErr && !job.stoppedByUser) {
        errorNotice = `Lỗi tiến trình /btw: ${procErr.message}`;
        sendSse({ type: 'error', btwId, error: errorNotice });
      } else if (code !== 0 && code !== null && !job.stoppedByUser && !fullAnswer.trim() && !errorNotice) {
        errorNotice = lastStderrLine || `Tiến trình /btw kết thúc với mã ${code}.`;
        sendSse({ type: 'error', btwId, error: errorNotice });
      }

      const elapsedMs = Math.max(0, Date.now() - startedAt);
      const savedEntry = btwRamStore.recordEntry(tabId, {
        id: btwId,
        question,
        answer: fullAnswer,
        error: errorNotice,
        model: btwCfg.model,
        tier: btwCfg.tier,
        elapsedMs,
        stoppedByUser: Boolean(job.stoppedByUser),
        whileMainBusy,
        createdAt: startedAt,
      });

      sendSse({
        type: 'done',
        btwId,
        code: code ?? 0,
        stoppedByUser: Boolean(job.stoppedByUser),
        elapsedMs,
        answer: fullAnswer,
        error: errorNotice,
        entry: savedEntry,
        slots: execRegistry.slotSnapshot(),
      });

      if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    },
  });

  if (!child) return;
  job.child = child;

  initSseStream(req, res);
  sseReady = true;

  heartbeat = setInterval(() => {
    if (!res.writableEnded && !res.destroyed) {
      res.write(': ping\n\n');
    } else {
      clearInterval(heartbeat);
      heartbeat = null;
    }
  }, SSE_HEARTBEAT_MS);
  heartbeat.unref();

  job.timeoutTimer = setTimeout(() => {
    if (!job.completed) {
      job.stoppedByUser = true;
      job.killTimer = terminateChildProcess(child, job.killTimer);
    }
  }, BTW_TIMEOUT_MS);
  job.timeoutTimer.unref();

  sendSse({
    type: 'btw_start',
    btwId,
    tabId,
    question,
    model: btwCfg.model,
    tier: btwCfg.tier,
    whileMainBusy,
    startedAt,
    slots: execRegistry.slotSnapshot(),
  });
}

// ===== RESET & RESTART =====
async function handlePostReset(req, res) {
  const body = await readJsonBody(req).catch(() => ({}));
  const requestedTabId = typeof body.tabId === 'string' && body.tabId.trim() ? body.tabId.trim() : '';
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

  const existingTurn = execRegistry.runningTurn(tabId);
  if (existingTurn) {
    const r = stopSingleTurn(existingTurn, 'user_reset');
    stoppedTurn = r.stoppedTurn;
    terminatedProcess = r.terminatedProcess;
  }
  execRegistry.forgetTab(tabId);
  if (stopBtwJobsMatching((j) => j.tabId === tabId) > 0) {
    terminatedProcess = true;
  }
  btwRamStore.clearTab(tabId);

  const allTabSessionIds = await tabsStore.getAllSessionIdsInTab(tabId);
  const ownedSessionIds = new Set(allTabSessionIds);
  terminatedProcess =
    agyRunner.destroyMatchingIdleWorkers(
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
      ...execRegistry.runtimeSnapshot(),
    });
  } catch (err) {
    sendJson(res, err.statusCode || 500, { error: err.message });
  }
}

async function handlePostServerRestart(req, res) {
  const body = await readJsonBody(req).catch(() => ({}));

  const preflight = runPreflightSyntaxCheck();
  if (!preflight.ok) {
    sendJson(res, 400, {
      ok: false,
      restarting: false,
      preflightFailed: true,
      checkedCount: preflight.checkedCount,
      errors: preflight.errors,
      error: `Đã chặn Restart do phát hiện lỗi cú pháp (${preflight.errors.length} lỗi). Server hiện tại vẫn giữ nguyên an toàn.`,
      details: preflight.summary,
    });
    return;
  }

  if (body && body.dryRun === true) {
    sendJson(res, 200, {
      ok: true,
      restarting: false,
      dryRun: true,
      checkedCount: preflight.checkedCount,
      summary: preflight.summary,
    });
    return;
  }

  sendJson(res, 200, {
    ok: true,
    restarting: true,
    checkedCount: preflight.checkedCount,
    previousBootId: SERVER_BOOT_ID,
    previousPid: process.pid,
  });

  if (supervisor.isSupervisedChild()) {
    setTimeout(async () => {
      isServerShuttingDown = true;
      await flushAllWrites().catch(() => {});
      stopAllActiveExecutions('server_shutdown');
      server.close(() => process.exit(supervisor.RESTART_EXIT_CODE));
      setTimeout(() => process.exit(supervisor.RESTART_EXIT_CODE), 1200).unref();
    }, 100).unref();
    return;
  }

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
        if (attempts > 55) launchNewServer();
        else setTimeout(waitPortClosed, 150);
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
    await flushAllWrites().catch(() => {});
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

    isServerShuttingDown = true;
    stopAllActiveExecutions('server_shutdown');
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1200).unref();
  }, 100).unref();
}

// ===== HTTP SERVER ROUTER =====
const server = http.createServer((req, res) => {
  res._req = req;
  let urlObj;
  try {
    urlObj = new URL(req.url || '/', `http://${HOST}:${PORT}`);
  } catch {
    sendJson(res, 400, { error: 'URL không hợp lệ.' });
    return;
  }

  const { pathname } = urlObj;
  const isGetOrHead = req.method === 'GET' || req.method === 'HEAD';

  // [CARBON-CHECK: P5-i18n-routes] Serve /i18n.js and lazy-loaded /locales/*.json
  if (isGetOrHead && pathname === '/i18n.js') {
    try {
      const content = fs.readFileSync(path.join(PUBLIC_DIR, 'i18n.js'));
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-cache' });
      return res.end(req.method === 'HEAD' ? undefined : content);
    } catch {
      return sendJson(res, 404, { ok: false, error: 'i18n.js not found' });
    }
  }
  if (isGetOrHead && /^\/locales\/(vi|en|zh|ja|es|ru)\.json$/.test(pathname)) {
    try {
      const content = fs.readFileSync(path.join(PUBLIC_DIR, pathname));
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
      return res.end(req.method === 'HEAD' ? undefined : content);
    } catch {
      return sendJson(res, 404, { ok: false, error: 'Locale not found' });
    }
  }

  // [CARBON-CHECK: P5-lan-api] LAN PIN Guard (bypasses 127.0.0.1) & QR endpoints
  if (req.method === 'GET' && pathname === '/api/lan/status') {
    return sendJson(res, 200, { ok: true, ...lanSecurity.getStatus(req) });
  }
  if (req.method === 'POST' && pathname === '/api/lan/verify') {
    return readJsonBody(req).then((b) => {
      const v = lanSecurity.verifyPin(req, b && b.pin);
      if (!v.ok) return sendJson(res, 403, v);
      if (v.cookie) res.setHeader('Set-Cookie', v.cookie);
      return sendJson(res, 200, { ok: true, ...lanSecurity.getStatus(req), authenticated: true });
    }).catch((e) => sendJson(res, 400, { ok: false, error: e.message }));
  }
  if (pathname.startsWith('/api/') && !lanSecurity.getStatus(req).authenticated) {
    return sendJson(res, 401, { ok: false, lanPinRequired: true, error: 'Yêu cầu nhập mã PIN mạng LAN.' });
  }
  if (req.method === 'POST' && pathname === '/api/lan/pin') {
    return readJsonBody(req).then((b) => {
      const r = lanSecurity.setPin({ enabled: Boolean(b && b.enabled), pin: b && b.pin });
      if (!r.ok) return sendJson(res, 400, r);
      if (r.pinEnabled) {
        const v = lanSecurity.verifyPin(req, b && b.pin);
        if (v.ok && v.cookie) res.setHeader('Set-Cookie', v.cookie);
      }

  // [CARBON-CHECK: P5-deep-sleep] Track only genuine user mutations/chat (ignore passive GET polling)
  if (
    req.method !== 'GET' &&
    req.method !== 'HEAD' &&
    pathname.startsWith('/api/') &&
    !pathname.startsWith('/api/lan/') &&
    pathname !== '/api/system/hardware'
  ) {
    lastActivityTs = Date.now();
  }
      return sendJson(res, 200, { ok: true, ...lanSecurity.getStatus(req) });
    }).catch((e) => sendJson(res, 400, { ok: false, error: e.message }));
  }

  // Static & PWA App Shell
  if (isGetOrHead && (pathname === '/' || pathname === '/index.html')) {
    uiManager.handleServeIndex(req, res, urlObj);
    return;
  }
  if (isGetOrHead && (pathname === '/marked.min.js' || pathname === '/public/marked.min.js')) {
    uiManager.serveCachedPublicFile(req, res, 'marked.min.js', { 'Cache-Control': 'public, max-age=86400' });
    return;
  }
  if (isGetOrHead && (pathname === '/app.css' || pathname === '/features.css' || pathname === '/app.js' || pathname === '/ui-customizer.js')) {
    uiManager.serveCachedPublicFile(req, res, pathname.slice(1));
    return;
  }
  if (isGetOrHead && pathname === '/public/features.css') {
    uiManager.serveCachedPublicFile(req, res, 'features.css');
    return;
  }
  if (isGetOrHead && (pathname === '/manifest.json' || pathname === '/manifest.webmanifest')) {
    uiManager.serveCachedPublicFile(req, res, 'manifest.json', {
      'Content-Type': 'application/manifest+json; charset=utf-8',
      'Cache-Control': 'no-cache',
    });
    return;
  }
  if (isGetOrHead && pathname === '/sw.js') {
    uiManager.serveCachedPublicFile(req, res, 'sw.js', {
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      'Service-Worker-Allowed': '/',
    });
    return;
  }
  if (
    isGetOrHead &&
    (pathname === '/icon-192.png' ||
      pathname === '/icon-512.png' ||
      pathname === '/icon-maskable-512.png' ||
      pathname === '/apple-touch-icon.png')
  ) {
    uiManager.serveCachedPublicFile(req, res, pathname.slice(1), {
      'Cache-Control': 'public, max-age=86400',
    });
    return;
  }
  if (isGetOrHead && pathname === '/favicon.ico') {
    uiManager.serveCachedPublicFile(req, res, 'icon-192.png', {
      'Cache-Control': 'public, max-age=86400',
    });
    return;
  }
  if (isGetOrHead && pathname.startsWith('/uploads/')) {
    uiManager.handleServeUploadedBackground(req, res, pathname);
    return;
  }

  // Custom UI & Skins
  if (isGetOrHead && pathname === '/api/ui/active.css') {
    uiManager.handleServeActiveCss(req, res, urlObj);
    return;
  }
  if (req.method === 'GET' && pathname === '/api/ui/reset-default') {
    uiManager.handleResetDefaultSkinRedirect(res);
    return;
  }
  if (req.method === 'GET' && pathname === '/api/ui') {
    sendJson(res, 200, uiManager.buildUiApiPayload());
    return;
  }
  if (req.method === 'POST' && pathname === '/api/ui/config') {
    uiManager.handlePostUiConfig(req, res);
    return;
  }
  if (req.method === 'POST' && pathname === '/api/ui/background') {
    uiManager.handlePostUiBackground(req, res);
    return;
  }
  if (req.method === 'DELETE' && pathname === '/api/ui/background') {
    uiManager.handleDeleteUiBackground(urlObj, res);
    return;
  }
  if (req.method === 'GET' && pathname === '/api/ui/skin') {
    uiManager.handleGetUiSkinContent(urlObj, res);
    return;
  }
  if (req.method === 'POST' && pathname === '/api/ui/skin') {
    uiManager.handlePostUiSkin(req, res);
    return;
  }
  if (req.method === 'POST' && pathname === '/api/ui/activate') {
    uiManager.handlePostUiActivate(req, res);
    return;
  }
  if (req.method === 'DELETE' && pathname === '/api/ui/skin') {
    uiManager.handleDeleteUiSkin(urlObj, res);
    return;
  }

  // Models & Subagents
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
  if (req.method === 'GET' && pathname === '/api/subagents') {
    sendJson(res, 200, subagentsStore.getSnapshot());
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
    subagentsStore
      .resetStarterSubagents()
      .then((snap) => sendJson(res, 200, { ok: true, ...snap }))
      .catch((err) => sendJson(res, 500, { error: err.message }));
    return;
  }

  // Tabs & Branching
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
  if (req.method === 'POST' && pathname === '/api/tabs/branch') {
    handlePostSwitchBranch(req, res);
    return;
  }
  if (req.method === 'POST' && pathname === '/api/tabs/fork') {
    handlePostForkTab(req, res);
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

  // Attachments
  if (req.method === 'POST' && pathname === '/api/attachments') {
    attachmentsStore.handleStreamUpload(req, res, urlObj);
    return;
  }
  if (isGetOrHead && pathname === '/api/attachments/file') {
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

  // Multi-Agent Peer Coordination API (/api/coord/*)
  if (req.method === 'GET' && pathname === '/api/coord/status') {
    const qTabId = urlObj.searchParams.get('tabId') || '';
    const qTabMeta = qTabId ? tabsStore.getTabMeta(qTabId) : null;
    const snap = agentCoord.getStatusSnapshot({
      tabId: qTabId,
      turnId: urlObj.searchParams.get('turnId') || '',
      cwd: urlObj.searchParams.get('cwd') || (qTabMeta ? qTabMeta.cwd : ''),
      markRead: urlObj.searchParams.get('markRead') === '1',
    });
    sendJson(res, 200, snap);
    return;
  }
  if (req.method === 'POST' && pathname === '/api/coord/sync') {
    readJsonBody(req)
      .then((body) => {
        const b = body || {};
        const bTabMeta = b.tabId ? tabsStore.getTabMeta(b.tabId) : null;
        const result = agentCoord.syncAgentIntent({
          ...b,
          cwd: b.cwd || (bTabMeta ? bTabMeta.cwd : ''),
        });
        sendJson(res, 200, result);
      })
      .catch((err) => sendJson(res, err.statusCode || 400, { ok: false, error: err.message }));
    return;
  }
  if (req.method === 'GET' && pathname === '/api/coord/wait') {
    const wTabId = urlObj.searchParams.get('tabId') || '';
    const wTabMeta = wTabId ? tabsStore.getTabMeta(wTabId) : null;
    agentCoord
      .waitForUpdates({
        tabId: wTabId,
        turnId: urlObj.searchParams.get('turnId') || '',
        cwd: urlObj.searchParams.get('cwd') || (wTabMeta ? wTabMeta.cwd : ''),
        sinceSeq: Number(urlObj.searchParams.get('since')) || 0,
        timeoutMs: Number(urlObj.searchParams.get('timeoutMs')) || 4000,
      })
      .then((snap) => sendJson(res, 200, snap))
      .catch((err) => sendJson(res, 500, { ok: false, error: err.message }));
    return;
  }

  // Turn Execution, SSE & /btw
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
  if (req.method === 'GET' && pathname === '/api/btw') {
    handleGetBtw(urlObj, res);
    return;
  }
  if (req.method === 'POST' && pathname === '/api/btw') {
    handlePostBtw(req, res);
    return;
  }
  if (req.method === 'POST' && pathname === '/api/btw/stop') {
    handlePostBtwStop(req, res);
    return;
  }
  if (req.method === 'DELETE' && pathname === '/api/btw') {
    handleDeleteBtw(urlObj, res);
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

  // Server Preflight & Restart
  if (req.method === 'GET' && pathname === '/api/server/preflight') {
    const preflight = runPreflightSyntaxCheck();
    sendJson(res, preflight.ok ? 200 : 400, preflight);
    return;
  }
  if (req.method === 'POST' && pathname === '/api/server/restart') {
    handlePostServerRestart(req, res);
    return;
  }

  // Clipboard & Notifications
  // [CARBON-CHECK: P2-api] GET/POST /api/system/hardware for RAM chip & Manual Override
    // [CARBON-CHECK: P3-api] GET /api/quota & POST /api/quota/refresh
    // [CARBON-CHECK: P4-api] Multi-Account Hot-Swap & Web OAuth endpoints
    // [CARBON-CHECK: P5-wakelock-api] GET/POST /api/system/wakelock
    if (req.method === 'GET' && pathname === '/api/system/wakelock') {
      return sendJson(res, 200, { ok: true, active: wakeLockActive, isTermux: !require('./lib/termux-bridge').isDesktopNoopMode() });
    }
    if (req.method === 'POST' && pathname === '/api/system/wakelock') {
      return readJsonBody(req).then((b) => {
        wakeLockActive = Boolean(b && b.active);
        if (!require('./lib/termux-bridge').isDesktopNoopMode()) {
          const bin = '/data/data/com.termux/files/usr/bin/' + (wakeLockActive ? 'termux-wake-lock' : 'termux-wake-unlock');
          try { if (fs.existsSync(bin)) spawn(bin, [], { stdio: 'ignore', detached: true }).unref(); } catch {}
        }
        return sendJson(res, 200, { ok: true, active: wakeLockActive });
      }).catch((e) => sendJson(res, 400, { ok: false, error: e.message }));
    }
    if (req.method === 'GET' && pathname === '/api/accounts') {
      return sendJson(res, 200, { ok: true, ...accountManager.getStatus() });
    }
    if (req.method === 'POST' && pathname === '/api/accounts/create') {
      return readJsonBody(req).then((b) => sendJson(res, 200, { ok: true, ...accountManager.createProfile({ label: b && b.label }) })).catch((e) => sendJson(res, 400, { ok: false, error: e.message }));
    }
    if (req.method === 'POST' && pathname === '/api/accounts/switch') {
      return readJsonBody(req).then((b) => accountManager.hotSwapAccount({ targetProfileId: b && b.profileId, agyRunner, quotaTracker, execRegistry })).then((st) => sendJson(res, 200, { ok: true, ...st })).catch((e) => sendJson(res, 400, { ok: false, error: e.message }));
    }
    if (req.method === 'POST' && pathname === '/api/accounts/oauth/start') {
      const st = accountManager.startOAuthLogin({ resolveAgyBin, buildChildEnv, onComplete: () => quotaTracker.refreshQuota({ reason: 'oauth_done', force: true }).catch(() => {}) });
      return sendJson(res, 200, { ok: true, ...st });
    }
    if (req.method === 'GET' && pathname === '/api/accounts/oauth/stream') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      const sendEvt = (ev) => { try { res.write(`data: ${JSON.stringify(ev)}\n\n`); } catch {} };
      const cur = accountManager.getStatus();
      sendEvt({ type: 'oauth_status', oauth: cur.oauth, activeProfileId: cur.activeProfileId });
      const unsub = typeof accountManager.subscribeOAuth === 'function'
        ? accountManager.subscribeOAuth((ev) => sendEvt(ev))
        : () => {};
      const hb = setInterval(() => { try { res.write(': ping\n\n'); } catch {} }, 15000);
      if (typeof hb.unref === 'function') hb.unref();
      req.on('close', () => { clearInterval(hb); try { unsub(); } catch {} });
      return;
    }
    if (req.method === 'POST' && pathname === '/api/accounts/oauth/callback') {
      return readJsonBody(req).then((b) => {
        const r = accountManager.submitOAuthCallback({ codeOrUrl: b && b.codeOrUrl, serverPort: boundPort });
        return sendJson(res, r && r.ok === false ? 400 : 200, r);
      }).catch((e) => sendJson(res, 400, { ok: false, error: e.message }));
    }
    if (req.method === 'GET' && pathname === '/api/quota/stream') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      const sendEvt = (ev) => { try { res.write(`data: ${JSON.stringify(ev)}\n\n`); } catch {} };
      sendEvt({ type: 'quota_update', quota: quotaTracker.getState(), refreshing: typeof quotaTracker.isRefreshing === 'function' ? quotaTracker.isRefreshing() : false });
      const unsub = typeof quotaTracker.subscribe === 'function' ? quotaTracker.subscribe((ev) => sendEvt(ev)) : () => {};
      const hb = setInterval(() => { try { res.write(': ping\n\n'); } catch {} }, 20000);
      if (typeof hb.unref === 'function') hb.unref();
      req.on('close', () => { clearInterval(hb); try { unsub(); } catch {} });
      return;
    }
    if (req.method === 'GET' && pathname === '/api/quota') {
      const st = quotaTracker.getState();
      if (!st.updatedAt && !isTestMockMode()) quotaTracker.refreshQuota({ reason: 'first_get' }).catch(() => {});
      return sendJson(res, 200, { ok: true, quota: st });
    }
    if (req.method === 'POST' && pathname === '/api/quota/refresh') {
      return quotaTracker.refreshQuota({ reason: 'manual_refresh', force: true })
        .then((st) => sendJson(res, 200, { ok: true, quota: st }))
        .catch((err) => sendJson(res, 500, { ok: false, error: err.message || 'Quota refresh failed' }));
    }
    if (req.method === 'GET' && pathname === '/api/system/hardware') {
      const profile = syncHardwareLimits();
      return sendJson(res, 200, { ok: true, profile, profiles: HARDWARE_PROFILES, slots: execRegistry.slotSnapshot() });
    }
    if (req.method === 'POST' && pathname === '/api/system/hardware') {
      return readJsonBody(req).then((body) => {
        const nextMode = String((body && body.overrideMode) || 'auto').trim().toLowerCase();
        if (nextMode !== 'auto' && !HARDWARE_PROFILES[nextMode]) {
          return sendJson(res, 400, { ok: false, error: 'Cấu hình override không hợp lệ.' });
        }
        const profile = syncHardwareLimits(nextMode);
        return sendJson(res, 200, { ok: true, profile, profiles: HARDWARE_PROFILES, slots: execRegistry.slotSnapshot() });
      }).catch((err) => sendJson(res, 400, { ok: false, error: err.message || 'Invalid JSON' }));
    }
    if (req.method === 'GET' && pathname === '/api/clipboard') {
    clipboardManager
      .getClipboard()
      .then(({ statusCode, ...payload }) => sendJson(res, statusCode || (payload.ok ? 200 : 500), payload))
      .catch((err) => sendJson(res, 500, { ok: false, error: err.message }));
    return;
  }
  if (req.method === 'POST' && pathname === '/api/clipboard') {
    readJsonBody(req)
      .then(async (body) => {
        if (!body || typeof body !== 'object' || typeof body.text !== 'string') {
          sendJson(res, 400, { ok: false, error: 'Thiếu chuỗi "text" để ghi vào Clipboard.' });
          return;
        }
        const { statusCode, ...payload } = await clipboardManager.setClipboard(body.text);
        sendJson(res, statusCode || (payload.ok ? 200 : 500), payload);
      })
      .catch((err) => sendJson(res, err.statusCode || 400, { ok: false, error: err.message }));
    return;
  }
  if (req.method === 'GET' && pathname === '/api/task-notify') {
    sendJson(res, 200, taskNotify.getStatus());
    return;
  }
  if (req.method === 'POST' && pathname === '/api/task-notify') {
    readJsonBody(req)
      .catch(() => ({}))
      .then(async (body) => sendJson(res, 200, await taskNotify.updateConfig(body)))
      .catch((err) => sendJson(res, err.statusCode || 500, { error: err.message }));
    return;
  }
  if (req.method === 'POST' && pathname === '/api/task-notify/test') {
    readJsonBody(req)
      .catch(() => ({}))
      .then(async (body) => {
        if (!taskNotify.isAvailable()) {
          sendJson(res, 503, {
            ok: false,
            error: 'Chưa cài đặt gói termux-api trên Termux (pkg install termux-api).',
          });
          return;
        }
        const activeTab = tabsStore.getActiveOrDefaultTab();
        const resNotify = await taskNotify.notifyTurnCompleted({
          tabId: (body && body.tabId) || (activeTab ? activeTab.id : ''),
          tabTitle: (body && body.tabTitle) || (activeTab ? activeTab.title : 'Kiểm thử'),
          displayPrompt: 'Kiểm tra thông báo hoàn thành tác vụ',
          markdown:
            'Thông báo Android (kèm 3 nút Chạy tiếp / Nhắn tiếp / Mở Tab), rung phản hồi và giọng nói TTS đã sẵn sàng!',
          elapsedSec: 9.5,
          hadActiveSubscriber: false,
          forceTest: true,
        });
        if (!resNotify.ok) {
          sendJson(res, 500, {
            ok: false,
            error: resNotify.error || 'Không thể hiển thị thông báo trên Android.',
          });
          return;
        }
        sendJson(res, 200, { ok: true, ...taskNotify.getStatus() });
      })
      .catch((err) => sendJson(res, err.statusCode || 500, { error: err.message }));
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
        sendJson(res, 200, await quickNotify.setEnabled(nextEnabled));
      })
      .catch((err) => sendJson(res, err.statusCode || 500, { error: err.message }));
    return;
  }

  sendJson(res, 404, { error: 'Không tìm thấy endpoint yêu cầu.' });
});

uiManager.preloadCoreAssets();

server.listen(PORT, HOST, () => {
  const addr = server.address();
  if (addr && typeof addr === 'object' && addr.port) {
    boundPort = addr.port;
    if (typeof lanSecurity.setPort === 'function') lanSecurity.setPort(boundPort);
  }
  try {
    fs.writeFileSync(path.join(DATA_DIR, 'server.pid'), String(process.pid), 'utf8');
  } catch {}
  console.log(
    `[Pocket AGY ${APP_VERSION_LABEL} (${APP_VERSION})] Web UI đang lắng nghe tại http://${HOST}:${boundPort} (bootId=${SERVER_BOOT_ID})`
  );
  fetchModelsFromCli().catch((err) => {
    console.warn(`[Pocket AGY] Nạp sẵn cache models ngầm không thành công: ${err.message}`);
  });
});

async function gracefulShutdown() {
  isServerShuttingDown = true;
  stopAllActiveExecutions('server_shutdown');
  await flushAllWrites().catch(() => {});
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2500).unref();
}

process.on('SIGINT', gracefulShutdown);
process.on('SIGTERM', gracefulShutdown);
