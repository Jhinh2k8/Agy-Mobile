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
const {
  TIER_HEAVY,
  TIER_LIGHT,
  getModelTier,
  tierLabel,
  HARDWARE_PROFILES,
  normalizeProfileKey,
  evaluateRamAdmission,
  resolveHardwareProfile,
  isTestMockMode,
} = require('./lib/model-tier');
const { createQuotaTracker } = require('./lib/quota-tracker');
const { createAccountManager } = require('./lib/account-manager');
const { createLanSecurityManager } = require('./lib/lan-security');
const termuxBridge = require('./lib/termux-bridge');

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
  writeJsonAtomicSync,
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
const { createOrchestratorEngine } = require('./lib/orchestrator');
const { createRepoManager } = require('./lib/repo-manager');
const { createRepoMarketplace } = require('./lib/repo-marketplace');
const { createRepoBenchmark } = require('./lib/repo-benchmark');
const { runSystemCleanup } = require('./lib/system-cleanup');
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
const MAX_TURN_BUFFER_BYTES = 4 * 1024 * 1024;
const MAX_HEAVY_SLOTS = Math.max(0, Math.min(4, Number(process.env.POCKET_AGY_MAX_HEAVY_SLOTS) || 2));
const MAX_LIGHT_SLOTS = Math.max(0, Math.min(4, Number(process.env.POCKET_AGY_MAX_LIGHT_SLOTS) || 2));
const SLOT_LIMITS = { [TIER_HEAVY]: MAX_HEAVY_SLOTS, [TIER_LIGHT]: MAX_LIGHT_SLOTS };
const MAX_WARM_PER_TIER = 2;
const MAX_ARCHIVED_TURNS_IN_RAM = 12;
const BTW_TIMEOUT_MS = 90 * 1000;

let isServerShuttingDown = false;
let boundPort = PORT;
let resolvedAgyBinCache = '';

ensureDirSync(DATA_DIR);

/**
 * Gửi JSON (tự động nén Gzip bất đồng bộ cho payload lớn >= 4KB nếu trình duyệt hỗ trợ Accept-Encoding: gzip).
 */
function sendJson(res, statusCode, payload) {
  if (res.writableEnded || res.destroyed) return;
  const rawBuf = Buffer.from(JSON.stringify(payload), 'utf8');
  const req = res._req || null;
  const shouldGzip = rawBuf.length >= 4096 && req && acceptsGzip(req);

  const writeRaw = () => {
    if (res.writableEnded || res.destroyed) return;
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...(rawBuf.length >= 4096 ? { Vary: 'Accept-Encoding' } : {}),
      'Content-Length': rawBuf.length,
    });
    res.end(rawBuf);
  };

  if (!shouldGzip) {
    writeRaw();
    return;
  }

  zlib.gzip(rawBuf, { level: 3 }, (err, gzBuf) => {
    if (res.writableEnded || res.destroyed) return;
    if (err || !gzBuf) {
      writeRaw();
      return;
    }
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      Vary: 'Accept-Encoding',
      'Content-Encoding': 'gzip',
      'Content-Length': gzBuf.length,
    });
    res.end(gzBuf);
  });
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

// Hardware profile manager & Low-RAM Anti-Conflict Guard
const HW_CONFIG_FILE = path.join(DATA_DIR, 'hardware-profile.json');
let currentHwOverride = 'auto';
try {
  if (fs.existsSync(HW_CONFIG_FILE)) {
    const saved = JSON.parse(fs.readFileSync(HW_CONFIG_FILE, 'utf8'));
    if (saved && saved.overrideMode) currentHwOverride = String(saved.overrideMode);
  }
} catch {}

function syncHardwareLimits(forceOverride = null, { forceRefresh = false } = {}) {
  if (forceOverride !== null) {
    currentHwOverride = normalizeProfileKey(forceOverride) || 'auto';
    try {
      writeJsonAtomicSync(HW_CONFIG_FILE, { overrideMode: currentHwOverride });
    } catch {}
  }
  const effectiveMode = isTestMockMode() && forceOverride === null ? 'auto' : currentHwOverride;
  const hp = resolveHardwareProfile({ overrideMode: effectiveMode, forceRefresh });
  if (typeof execRegistry.setSlotLimits === 'function') {
    execRegistry.setSlotLimits({
      heavy: hp.effectiveHeavySlots ?? hp.maxHeavySlots,
      light: hp.effectiveLightSlots ?? hp.maxLightSlots,
      allowLightBorrowHeavy: Boolean(hp.allowLightBorrowHeavy),
      exemptFree: !isTestMockMode(),
    });
  }
  if (typeof agyRunner.setWarmPoolLimits === 'function') {
    agyRunner.setWarmPoolLimits({
      enabled: hp.warmPoolEnabled && !hp.memory.lowMemoryPressure && hp.memory.pressureLevel !== 'warn',
      perTier: Math.max(hp.maxHeavySlots, hp.maxLightSlots),
      perTierMap: hp.warmPerTier || { heavy: hp.maxHeavySlots, light: hp.maxLightSlots },
      total: (hp.effectiveHeavySlots ?? hp.maxHeavySlots) + (hp.effectiveLightSlots ?? hp.maxLightSlots),
      maxIdle: hp.maxIdleWarmWorkers,
      idleTimeoutMs: hp.idleTimeoutMs,
    });
  }
  if (
    hp.memory &&
    (hp.memory.lowMemoryPressure ||
      hp.memory.warnMemoryPressure ||
      hp.memory.pressureLevel === 'warn' ||
      hp.memory.pressureLevel === 'critical') &&
    typeof agyRunner.flushIdleWarmWorkers === 'function'
  ) {
    agyRunner.flushIdleWarmWorkers('memory_pressure_' + (hp.memory.pressureLevel || 'low'));
  }
  return hp;
}
const initialHp = syncHardwareLimits();
let lastPressureLevel = (initialHp && initialHp.memory && initialHp.memory.pressureLevel) || 'ok';
const ramWatchdogTimer = setInterval(() => {
  if (isTestMockMode()) return;
  const hasActive = typeof execRegistry.activeTurnCount === 'function' && execRegistry.activeTurnCount() > 0;
  const hasIdle = typeof agyRunner.idleWorkerCount === 'function' && agyRunner.idleWorkerCount() > 0;
  if (!hasActive && !hasIdle) return;
  const hp = syncHardwareLimits(null, { forceRefresh: true });
  const nextLevel = (hp && hp.memory && hp.memory.pressureLevel) || 'ok';
  if (lastPressureLevel === 'critical' && (nextLevel === 'ok' || nextLevel === 'warn')) {
    if (orchestrator && typeof orchestrator.drainQueue === 'function') {
      orchestrator.drainQueue().catch(() => {});
    }
  }
  lastPressureLevel = nextLevel;
}, 15000);
if (typeof ramWatchdogTimer.unref === 'function') ramWatchdogTimer.unref();
// Event-Driven Quota Sync (boot, turn_done, account_switch, manual)
const quotaTracker = createQuotaTracker({ dataDir: DATA_DIR, resolveAgyBin, buildChildEnv });
// Multi-Account & OAuth Manager
const accountManager = createAccountManager({
  accountsRoot: process.env.POCKET_AGY_ACCOUNTS_DIR || (process.env.POCKET_AGY_DATA_DIR ? path.join(DATA_DIR, 'accounts') : undefined),
  geminiDir: process.env.POCKET_AGY_GEMINI_DIR || undefined,
});
// LAN-Only PIN Lock & Pure SVG QR Manager
const lanSecurity = createLanSecurityManager({ dataDir: DATA_DIR, port: PORT });
// v1.2.5 Repo Manager, Marketplace & Benchmark
const repoMarketplace = createRepoMarketplace({ dataDir: DATA_DIR });
const repoManager = createRepoManager({
  dataDir: DATA_DIR,
  agyBin: resolveAgyBin(),
  marketplace: repoMarketplace,
});
const repoBenchmark = createRepoBenchmark({
  dataDir: DATA_DIR,
  getEnabledPlugins: () => repoManager.getEnabledPluginNamesSync(),
  execRegistry,
  repoManager,
  agyBin: resolveAgyBin(),
});
// 30-min Deep-Sleep idle warm-pool flush & Wake-Lock state
let lastActivityTs = Date.now();
let wakeLockActive = false;
const deepSleepTimer = setInterval(() => {
  const anyActive = typeof execRegistry.activeTurnCount === 'function' ? execRegistry.activeTurnCount() > 0 : false;
  if (!anyActive && Date.now() - lastActivityTs >= 30 * 60 * 1000 && typeof agyRunner.flushIdleWarmWorkers === 'function') {
    agyRunner.flushIdleWarmWorkers('deep_sleep_30m');
  }
}, 60000);
if (typeof deepSleepTimer.unref === 'function') deepSleepTimer.unref();
if (!isTestMockMode()) {
  const bq = setTimeout(() => { quotaTracker.refreshQuota({ reason: 'server_boot' }).catch(() => {}); }, 1200);
  if (typeof bq.unref === 'function') bq.unref();
}

let orchestrator = null;
const sharedCtx = {
  isShuttingDown: () => isServerShuttingDown,
  SSE_HEARTBEAT_MS, MAX_TURN_BUFFER_BYTES, execRegistry, tabsStore, quickNotify,
  taskNotify, agentCoord, extractContextUsageFromStep, readLatestUsageFromTranscriptSync, syncHardwareLimits,
  freeTgpt, agyRunner, quotaTracker, getModelTier, evaluateRamAdmission, resolveModelAndThinking, isTestMockMode, repoBenchmark,
  terminateChildProcess, fs, spawn, stripAnsi, sendJson,
  readJsonBody, resolveAgyBin, buildChildEnv, subagentsStore, resolveSubagentExecutionProfile,
  isSafeId, validateModelId, btwRamStore, crypto, COORD_CLI_PATH,
  SLOT_LIMITS, attachmentsStore, TIER_HEAVY, TIER_LIGHT, tierLabel,
  VALID_MODES, VALID_EFFORTS, BTW_TIMEOUT_MS, parseBtwCommand, resolveBtwExecutionConfig,
  summarizeLiveTurnForBtw, buildBtwPrompt, ensureChatSandboxDir,
  onSlotFreed: () => {
    if (orchestrator && typeof orchestrator.drainQueue === 'function') {
      orchestrator.drainQueue().catch(() => {});
    }
  },
  onTurnProgress: (turnRecord, payload) => {
    if (orchestrator) orchestrator.onTurnProgress(turnRecord, payload);
  },
  onTurnCompleted: (turnRecord) => {
    if (orchestrator) orchestrator.onTurnCompleted(turnRecord);
  },
};

const createTurnStream = require('./lib/turn-stream');
const turnStream = createTurnStream(sharedCtx);
const {
  initSseStream, removeTurnSubscriber, extractSessionIdFromPayload,
  summarizeToolParamsServer, upsertServerLog, accumulateTurnStateOnServer,
  persistCompletedTurnToTab, emitTurnEvent, subscribeToTurn,
} = turnStream;
Object.assign(sharedCtx, turnStream);

const createWorkerLifecycle = require('./lib/worker-lifecycle');
const workerLifecycle = createWorkerLifecycle(sharedCtx);
const {
  rewarmWorkerForSlot, scheduleRewarmAfterStop, stopSingleTurn,
  stopBtwJobsMatching, stopAllActiveExecutions, runOneShotTurn,
} = workerLifecycle;
Object.assign(sharedCtx, workerLifecycle);

const createModelsSubagentsHandlers = require('./lib/handlers-models-subagents');
const modelsSubagentsHandlers = createModelsSubagentsHandlers(sharedCtx);
const {
  getAvailableModelsSnapshot, fetchModelsFromCli, handleGetModels,
  handlePostCustomModel, handleDeleteCustomModel, handlePostSubagent,
  handleDeleteSubagent,
} = modelsSubagentsHandlers;
Object.assign(sharedCtx, modelsSubagentsHandlers);

const createTabsHandlers = require('./lib/handlers-tabs');
const tabsHandlers = createTabsHandlers(sharedCtx);
const {
  serializeTurnSummary, handleGetTabs, handlePostCreateTab,
  handlePatchTab, handlePostImportTab, handlePostSwitchBranch,
  handlePostForkTab, handleDeleteTab,
} = tabsHandlers;
Object.assign(sharedCtx, tabsHandlers);

const createChatHandlers = require('./lib/handlers-chat');
const chatHandlers = createChatHandlers(sharedCtx);
const {
  handleGetTurnStatus, handleGetTurnStream, startChatTurn, handlePostChat,
  handlePostStop,
} = chatHandlers;
Object.assign(sharedCtx, chatHandlers);

orchestrator = createOrchestratorEngine({
  execRegistry,
  tabsStore,
  subagentsStore,
  agentCoord,
  startChatTurn,
  stopSingleTurn,
  dataDir: DATA_DIR,
});

const createBtwHandlers = require('./lib/handlers-btw');
const btwHandlers = createBtwHandlers(sharedCtx);
const {
  handleGetBtw, handleDeleteBtw, handlePostBtwStop,
  handlePostBtw,
} = btwHandlers;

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

  // Serve /i18n.js and lazy-loaded /locales/*.json
  if (isGetOrHead && pathname === '/i18n.js') {
    uiManager.serveCachedPublicFile(req, res, 'i18n.js', { 'Cache-Control': 'no-cache' });
    return;
  }
  if (isGetOrHead && /^\/locales\/(vi|en|zh|ja|es|ru)\.json$/.test(pathname)) {
    uiManager.serveCachedPublicFile(req, res, pathname.slice(1), { 'Cache-Control': 'no-cache' });
    return;
  }

  if (isGetOrHead && pathname === '/health') {
    const payload = JSON.stringify({
      ok: true,
      bootId: SERVER_BOOT_ID,
      uptimeSec: Math.floor(process.uptime()),
    });
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Length': Buffer.byteLength(payload),
    });
    return res.end(req.method === 'HEAD' ? undefined : payload);
  }

  // LAN PIN Guard (bypasses 127.0.0.1) & QR endpoints
  if (req.method === 'GET' && pathname === '/api/lan/status') {
    return sendJson(res, 200, { ok: true, ...lanSecurity.getStatus(req) });
  }
  if (req.method === 'POST' && pathname === '/api/lan/verify') {
    return readJsonBody(req).then((b) => {
      const v = lanSecurity.verifyPin(req, b && b.pin);
      if (!v.ok) return sendJson(res, v.locked ? 429 : 403, v);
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
      return sendJson(res, 200, { ok: true, ...lanSecurity.getStatus(req) });
    }).catch((e) => sendJson(res, 400, { ok: false, error: e.message }));
  }

  // Track only genuine user mutations/chat (ignore passive GET polling)
  if (
    req.method !== 'GET' &&
    req.method !== 'HEAD' &&
    pathname.startsWith('/api/') &&
    !pathname.startsWith('/api/lan/') &&
    pathname !== '/api/system/hardware'
  ) {
    lastActivityTs = Date.now();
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
  if (isGetOrHead && (pathname === '/app.css' || pathname === '/features.css' || pathname === '/app.js' || pathname === '/ui-customizer.js' || /^\/app-[a-z0-9-]+\.js$/.test(pathname))) {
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

  // Multi-Agent Orchestrator v2 API (/api/orchestrator/*)
  if (req.method === 'GET' && pathname === '/api/orchestrator/state') {
    const qCwd = urlObj.searchParams.get('cwd') || '';
    sendJson(res, 200, orchestrator.getState({ cwd: qCwd }));
    return;
  }
  if (req.method === 'GET' && pathname === '/api/orchestrator/stream') {
    const qCwd = urlObj.searchParams.get('cwd') || '';
    initSseStream(req, res);
    let closed = false;
    let throttleTimer = null;

    const pushSnapshot = () => {
      if (closed || res.writableEnded || res.destroyed) return;
      try {
        const snap = orchestrator.getState({ cwd: qCwd });
        res.write(`data: ${JSON.stringify({ type: 'snapshot', state: snap })}\n\n`);
      } catch {}
    };

    const scheduleThrottled = () => {
      if (closed || throttleTimer) return;
      throttleTimer = setTimeout(() => {
        throttleTimer = null;
        pushSnapshot();
      }, 250);
      if (typeof throttleTimer.unref === 'function') throttleTimer.unref();
    };

    pushSnapshot();

    const unsubOrch = orchestrator.subscribe((evt) => {
      if (evt && evt.kind === 'progress') {
        scheduleThrottled();
      } else {
        if (throttleTimer) {
          clearTimeout(throttleTimer);
          throttleTimer = null;
        }
        pushSnapshot();
      }
    });
    const unsubCoord = agentCoord.subscribe(() => {
      scheduleThrottled();
    });

    const hbTimer = setInterval(() => {
      if (closed || res.writableEnded || res.destroyed) return;
      try {
        res.write(': ping\n\n');
      } catch {}
    }, 15000);
    if (typeof hbTimer.unref === 'function') hbTimer.unref();

    const cleanup = () => {
      if (closed) return;
      closed = true;
      unsubOrch();
      unsubCoord();
      clearInterval(hbTimer);
      if (throttleTimer) {
        clearTimeout(throttleTimer);
        throttleTimer = null;
      }
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
    return;
  }
  if (req.method === 'POST' && pathname === '/api/orchestrator/dispatch') {
    readJsonBody(req)
      .then((body) => orchestrator.dispatchRun(body || {}))
      .then((result) => sendJson(res, 200, result))
      .catch((err) => sendJson(res, err.statusCode || 400, { ok: false, error: err.message }));
    return;
  }
  if (req.method === 'POST' && pathname === '/api/orchestrator/stop') {
    readJsonBody(req)
      .then((body) => sendJson(res, 200, orchestrator.stopTask(body || {})))
      .catch((err) => sendJson(res, err.statusCode || 400, { ok: false, error: err.message }));
    return;
  }
  if (req.method === 'POST' && pathname === '/api/orchestrator/retry') {
    readJsonBody(req)
      .then((body) => orchestrator.retryTask(body || {}))
      .then((result) => sendJson(res, 200, result))
      .catch((err) => sendJson(res, err.statusCode || 400, { ok: false, error: err.message }));
    return;
  }
  if (req.method === 'POST' && pathname === '/api/orchestrator/followup') {
    readJsonBody(req)
      .then((body) => orchestrator.followupTab(body || {}))
      .then((result) => sendJson(res, 200, result))
      .catch((err) => sendJson(res, err.statusCode || 400, { ok: false, error: err.message }));
    return;
  }
  if (req.method === 'POST' && pathname === '/api/orchestrator/clear') {
    readJsonBody(req)
      .then((body) => sendJson(res, 200, orchestrator.clearCompletedRuns(body || {})))
      .catch((err) => sendJson(res, err.statusCode || 400, { ok: false, error: err.message }));
    return;
  }

  // v1.2.5 Repo Manager, Marketplace, Benchmarks & System Cleanup
  if (req.method === 'GET' && pathname === '/api/repos') {
    repoManager.scanEnvironment()
      .then((r) => sendJson(res, 200, r))
      .catch((err) => sendJson(res, err.statusCode || 500, { ok: false, error: err.message }));
    return;
  }
  if (req.method === 'GET' && pathname === '/api/repos/history') {
    const limit = Number(urlObj.searchParams.get('limit')) || 50;
    sendJson(res, 200, repoManager.getHistory({ limit }));
    return;
  }
  if (req.method === 'POST' && pathname === '/api/repos/toggle') {
    readJsonBody(req)
      .then((body) => repoManager.togglePlugin(body || {}))
      .then((r) => sendJson(res, 200, r))
      .catch((err) => sendJson(res, err.statusCode || 400, { ok: false, error: err.message }));
    return;
  }
  if (req.method === 'POST' && pathname === '/api/repos/update') {
    readJsonBody(req)
      .then((body) => repoManager.updateRepo(body || {}))
      .then((r) => sendJson(res, 200, r))
      .catch((err) => sendJson(res, err.statusCode || 400, { ok: false, error: err.message }));
    return;
  }
  if (req.method === 'POST' && pathname === '/api/repos/remove') {
    readJsonBody(req)
      .then((body) => repoManager.removeItem(body || {}))
      .then((r) => sendJson(res, 200, r))
      .catch((err) => sendJson(res, err.statusCode || 400, { ok: false, error: err.message }));
    return;
  }
  if (req.method === 'POST' && pathname === '/api/repos/reinstall') {
    readJsonBody(req)
      .then((body) => repoManager.reinstallFromHistory(body || {}))
      .then((r) => sendJson(res, 200, r))
      .catch((err) => sendJson(res, err.statusCode || 400, { ok: false, error: err.message }));
    return;
  }
  if (req.method === 'GET' && pathname === '/api/marketplace') {
    sendJson(res, 200, repoMarketplace.getCatalog());
    return;
  }
  if (req.method === 'GET' && pathname === '/api/marketplace/search') {
    const q = urlObj.searchParams.get('q') || '';
    const gh = urlObj.searchParams.get('github');
    const includeGitHub = gh !== '0' && gh !== 'false';
    repoMarketplace.searchRepos({ query: q, includeGitHub })
      .then((r) => sendJson(res, 200, r))
      .catch((err) => sendJson(res, err.statusCode || 500, { ok: false, error: err.message }));
    return;
  }
  if (req.method === 'POST' && pathname === '/api/marketplace/check') {
    readJsonBody(req)
      .then((body) => sendJson(res, 200, repoMarketplace.checkRepo(body || {})))
      .catch((err) => sendJson(res, err.statusCode || 400, { ok: false, error: err.message }));
    return;
  }
  if (req.method === 'GET' && pathname === '/api/benchmarks') {
    sendJson(res, 200, repoBenchmark.getOverview());
    return;
  }
  if (req.method === 'GET' && pathname === '/api/benchmarks/compare') {
    const pluginName = urlObj.searchParams.get('plugin') || '';
    const pivotTs = Number(urlObj.searchParams.get('pivotTs')) || 0;
    sendJson(res, 200, repoBenchmark.compare({ pluginName, pivotTs }));
    return;
  }
  if (req.method === 'POST' && pathname === '/api/benchmarks/snapshot') {
    readJsonBody(req)
      .then((body) => repoBenchmark.takeSnapshot(body || {}))
      .then((r) => sendJson(res, 200, r))
      .catch((err) => sendJson(res, err.statusCode || 400, { ok: false, error: err.message }));
    return;
  }
  if (req.method === 'POST' && pathname === '/api/benchmarks/ab') {
    readJsonBody(req)
      .then((body) => repoBenchmark.runAbCheck(body || {}))
      .then((r) => sendJson(res, 200, r))
      .catch((err) => sendJson(res, err.statusCode || 400, { ok: false, error: err.message }));
    return;
  }
  if (req.method === 'POST' && pathname === '/api/system/cleanup') {
    readJsonBody(req)
      .then((body) => runSystemCleanup({
        dataDir: DATA_DIR,
        attachmentsStore,
        maxAgeDays: body && body.maxAgeDays !== undefined ? Number(body.maxAgeDays) : 7,
      }))
      .then((r) => sendJson(res, 200, r))
      .catch((err) => sendJson(res, err.statusCode || 400, { ok: false, error: err.message }));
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
  // GET/POST /api/system/hardware for RAM chip & Manual Override
    // GET /api/quota & POST /api/quota/refresh
    // Multi-Account Hot-Swap & Web OAuth endpoints
    // GET/POST /api/system/wakelock
    if (req.method === 'GET' && pathname === '/api/system/wakelock') {
      return sendJson(res, 200, { ok: true, active: wakeLockActive, isTermux: !termuxBridge.isDesktopNoopMode() });
    }
    if (req.method === 'POST' && pathname === '/api/system/wakelock') {
      return readJsonBody(req).then((b) => {
        wakeLockActive = Boolean(b && b.active);
        if (!termuxBridge.isDesktopNoopMode()) {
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
      initSseStream(req, res);
      let closed = false;
      const sendEvt = (ev) => {
        if (closed || res.writableEnded || res.destroyed) return;
        try { res.write(`data: ${JSON.stringify(ev)}\n\n`); } catch {}
      };
      const cur = accountManager.getStatus();
      sendEvt({ type: 'oauth_status', oauth: cur.oauth, activeProfileId: cur.activeProfileId });
      const unsub = typeof accountManager.subscribeOAuth === 'function'
        ? accountManager.subscribeOAuth((ev) => sendEvt(ev))
        : () => {};
      const hb = setInterval(() => {
        if (!closed && !res.writableEnded && !res.destroyed) {
          try { res.write(': ping\n\n'); } catch {}
        }
      }, 15000);
      if (typeof hb.unref === 'function') hb.unref();
      const cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(hb);
        try { unsub(); } catch {}
      };
      req.on('close', cleanup);
      res.on('close', cleanup);
      return;
    }
    if (req.method === 'POST' && pathname === '/api/accounts/oauth/callback') {
      return readJsonBody(req).then((b) => {
        const r = accountManager.submitOAuthCallback({ codeOrUrl: b && b.codeOrUrl, serverPort: boundPort });
        return sendJson(res, r && r.ok === false ? 400 : 200, r);
      }).catch((e) => sendJson(res, 400, { ok: false, error: e.message }));
    }
    if (req.method === 'GET' && pathname === '/api/quota/stream') {
      initSseStream(req, res);
      let closed = false;
      const sendEvt = (ev) => {
        if (closed || res.writableEnded || res.destroyed) return;
        try { res.write(`data: ${JSON.stringify(ev)}\n\n`); } catch {}
      };
      sendEvt({ type: 'quota_update', quota: quotaTracker.getState(), refreshing: typeof quotaTracker.isRefreshing === 'function' ? quotaTracker.isRefreshing() : false });
      const unsub = typeof quotaTracker.subscribe === 'function' ? quotaTracker.subscribe((ev) => sendEvt(ev)) : () => {};
      const hb = setInterval(() => {
        if (!closed && !res.writableEnded && !res.destroyed) {
          try { res.write(': ping\n\n'); } catch {}
        }
      }, 20000);
      if (typeof hb.unref === 'function') hb.unref();
      const cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(hb);
        try { unsub(); } catch {}
      };
      req.on('close', cleanup);
      res.on('close', cleanup);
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
      const profile = syncHardwareLimits(null, { forceRefresh: true });
      const warmPool = {
        idle: typeof agyRunner.idleWorkerCount === 'function' ? agyRunner.idleWorkerCount() : 0,
        active: typeof agyRunner.activeWorkerCount === 'function' ? agyRunner.activeWorkerCount() : 0,
      };
      return sendJson(res, 200, { ok: true, profile, profiles: HARDWARE_PROFILES, slots: execRegistry.slotSnapshot(), warmPool });
    }
    if (req.method === 'POST' && pathname === '/api/system/hardware') {
      return readJsonBody(req).then((body) => {
        const nextMode = String((body && body.overrideMode) || 'auto').trim().toLowerCase();
        const normalized = normalizeProfileKey(nextMode);
        if (!normalized) {
          return sendJson(res, 400, { ok: false, error: 'Cấu hình override không hợp lệ.' });
        }
        const profile = syncHardwareLimits(normalized, { forceRefresh: true });
        if (orchestrator && typeof orchestrator.drainQueue === 'function') {
          orchestrator.drainQueue().catch(() => {});
        }
        const warmPool = {
          idle: typeof agyRunner.idleWorkerCount === 'function' ? agyRunner.idleWorkerCount() : 0,
          active: typeof agyRunner.activeWorkerCount === 'function' ? agyRunner.activeWorkerCount() : 0,
        };
        return sendJson(res, 200, { ok: true, profile, profiles: HARDWARE_PROFILES, slots: execRegistry.slotSnapshot(), warmPool });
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
