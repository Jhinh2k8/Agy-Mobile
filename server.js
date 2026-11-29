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
function ensureChatSandboxDir() {
  ensureDirSync(CHAT_SANDBOX_DIR);
  return CHAT_SANDBOX_DIR;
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

const createTurnStream = require('./lib/turn-stream');
const {
  initSseStream,
  removeTurnSubscriber,
  extractSessionIdFromPayload,
  summarizeToolParamsServer,
  upsertServerLog,
  accumulateTurnStateOnServer,
  persistCompletedTurnToTab,
  emitTurnEvent,
  subscribeToTurn,
} = createTurnStream({
  isShuttingDown: () => isServerShuttingDown,
  SSE_HEARTBEAT_MS,
  MAX_TURN_BUFFER_BYTES,
  execRegistry,
  tabsStore,
  quickNotify,
  taskNotify,
  agentCoord,
  extractContextUsageFromStep,
  readLatestUsageFromTranscriptSync,
});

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
const createModelsSubagentsHandlers = require('./lib/handlers-models-subagents');
const {
  getAvailableModelsSnapshot,
  fetchModelsFromCli,
  handleGetModels,
  handlePostCustomModel,
  handleDeleteCustomModel,
  handlePostSubagent,
  handleDeleteSubagent,
} = createModelsSubagentsHandlers({
  fs, path, crypto, spawn, freeTgpt,
  getModelTier, tierLabel, isTestMockMode,
  VALID_MODES, VALID_EFFORTS, isSafeId, validateModelId,
  resolveModelAndThinking, stripAnsi, terminateChildProcess,
  DATA_DIR, CHAT_SANDBOX_DIR, AGY_BIN_PATH, LOCAL_BIN_DIR,
  sendJson, readJsonBody, resolveAgyBin, buildChildEnv,
  execRegistry, tabsStore, subagentsStore, agyRunner, uiManager,
  ensureChatSandboxDir, resolveSubagentExecutionProfile,
  stopSingleTurn, stopBtwJobsMatching,
});

const createTabsHandlers = require('./lib/handlers-tabs');
const {
  serializeTurnSummary,
  handleGetTabs,
  handlePostCreateTab,
  handlePatchTab,
  handlePostImportTab,
  handlePostSwitchBranch,
  handlePostForkTab,
  handleDeleteTab,
} = createTabsHandlers({
  fs, path, crypto, freeTgpt,
  HOST, PORT, DATA_DIR, CHAT_SANDBOX_DIR, SERVER_BOOT_ID,
  TIER_HEAVY, TIER_LIGHT, getModelTier, tierLabel, isTestMockMode,
  APP_VERSION, APP_VERSION_LABEL, VALID_MODES, VALID_EFFORTS,
  ensureDirSync, isSafeId, flushAllWrites,
  extractContextUsageFromStep, readLatestUsageFromTranscriptSync,
  validateModelId, resolveModelAndThinking, stripAnsi, terminateChildProcess,
  sendJson, readJsonBody, resolveAgyBin, buildChildEnv,
  execRegistry, tabsStore, subagentsStore, attachmentsStore,
  quickNotify, taskNotify, clipboardManager, btwRamStore,
  uiManager, agyRunner, agentCoord, quotaTracker, accountManager, lanSecurity,
  ensureChatSandboxDir, getAvailableModelsSnapshot, fetchModelsFromCli,
  resolveSubagentExecutionProfile, syncHardwareLimits, rewarmWorkerForSlot,
  scheduleRewarmAfterStop, stopSingleTurn, stopBtwJobsMatching, stopAllActiveExecutions,
});

const createChatHandlers = require('./lib/handlers-chat');
const {
  handleGetTurnStatus,
  handleGetTurnStream,
  handlePostChat,
  handlePostStop,
} = createChatHandlers({
  sendJson,
  readJsonBody,
  emitTurnEvent,
  subscribeToTurn,
  resolveSubagentExecutionProfile,
  scheduleRewarmAfterStop,
  stopSingleTurn,
  runOneShotTurn,
  freeTgpt,
  fs,
  crypto,
  COORD_CLI_PATH,
  SLOT_LIMITS,
  execRegistry,
  tabsStore,
  subagentsStore,
  attachmentsStore,
  agyRunner,
  agentCoord,
  TIER_HEAVY,
  TIER_LIGHT,
  getModelTier,
  tierLabel,
  VALID_MODES,
  VALID_EFFORTS,
  validateModelId,
  serializeTurnSummary,
});

const createBtwHandlers = require('./lib/handlers-btw');
const {
  handleGetBtw,
  handleDeleteBtw,
  handlePostBtwStop,
  handlePostBtw,
} = createBtwHandlers({
  fs, path, crypto, spawn, freeTgpt,
  HOST, PORT, DATA_DIR, CHAT_SANDBOX_DIR, AGY_BIN_PATH, LOCAL_BIN_DIR,
  SERVER_BOOT_ID, MAX_TURN_BUFFER_BYTES, SSE_HEARTBEAT_MS, BTW_TIMEOUT_MS, SLOT_LIMITS,
  TIER_HEAVY, TIER_LIGHT, getModelTier, tierLabel, isTestMockMode,
  VALID_MODES, VALID_EFFORTS, ensureDirSync, isSafeId, validateModelId,
  resolveModelAndThinking, stripAnsi, terminateChildProcess,
  parseBtwCommand, resolveBtwExecutionConfig, summarizeLiveTurnForBtw, buildBtwPrompt,
  sendJson, readJsonBody, resolveAgyBin, buildChildEnv,
  initSseStream, extractSessionIdFromPayload, summarizeToolParamsServer,
  upsertServerLog, emitTurnEvent, subscribeToTurn,
  execRegistry, tabsStore, subagentsStore, attachmentsStore,
  quickNotify, taskNotify, clipboardManager, btwRamStore,
  uiManager, agyRunner, agentCoord, quotaTracker, accountManager, lanSecurity,
  ensureChatSandboxDir, getAvailableModelsSnapshot, fetchModelsFromCli,
  resolveSubagentExecutionProfile, syncHardwareLimits, rewarmWorkerForSlot,
  scheduleRewarmAfterStop, stopSingleTurn, stopBtwJobsMatching,
  stopAllActiveExecutions, runOneShotTurn, serializeTurnSummary,
});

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
