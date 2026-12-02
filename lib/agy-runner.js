// Copyright (c) 2026 Jhinh2k8 (Pocket AGY). Non-Commercial Use Only.
'use strict';

/**
 * Bộ điều phối tiến trình `agy` hợp nhất:
 *   - Tách dòng UTF-8 an toàn (`attachLineReader`) dùng chung cho mọi luồng stdout/stderr
 *   - Xây dựng tham số CLI chuẩn (`buildAgyCliArgs`)
 *   - Quản lý Warm Worker Pool phân hạng model (mạnh/nhẹ)
 *   - Thực thi tiến trình One-shot dùng chung cho cả Fallback / Đầy worker / `/btw`
 */

const { spawn } = require('node:child_process');
const { StringDecoder } = require('node:string_decoder');
const { getModelTier } = require('./model-tier');
const { ensureDirSync } = require('./storage');

const ANSI_REGEX = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;
const MAX_INLINE_PROMPT_BYTES = 100 * 1024; // 100KB (< MAX_ARG_STRLEN 128KB của Linux)

function stripAnsi(str) {
  return String(str || '').replace(ANSI_REGEX, '');
}

function attachLineReader(stream, onLine) {
  const decoder = new StringDecoder('utf8');
  let buffer = '';

  stream.on('data', (chunk) => {
    buffer += decoder.write(chunk);
    let idx;
    while ((idx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      onLine(line);
    }
  });

  return function flushRemaining() {
    const rest = buffer + decoder.end();
    buffer = '';
    if (rest.trim()) {
      for (const ln of rest.split('\n')) {
        onLine(ln);
      }
    }
  };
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
      // Tiến trình có thể vừa thoát
    }

    if (!killTimer) {
      killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
        }
      }, 2000);
      killTimer.unref();
    }
  }

  return killTimer;
}

function buildAgyCliArgs({
  persistent = false,
  rawPrompt = '',
  mode = 'auto',
  model = 'Auto',
  effort = 'Default',
  sessionId = '',
  attachmentsDir = '',
  disableSlashCommands = false,
}) {
  const args = [];
  let useStdinForPrompt = false;

  if (persistent) {
    args.push('--input-format', 'stream-json');
  } else {
    useStdinForPrompt = Buffer.byteLength(rawPrompt, 'utf8') > MAX_INLINE_PROMPT_BYTES;
    if (useStdinForPrompt) {
      args.push('--input-format', 'text');
    } else {
      args.push(`-p=${rawPrompt}`);
    }
  }

  args.push('--output-format', 'stream-json');
  args.push('--mode', mode);
  if (attachmentsDir) {
    args.push('--add-dir', attachmentsDir);
  }
  if (disableSlashCommands) {
    args.push('--disable-slash-commands');
  }
  if (model && model !== 'Auto') {
    args.push('--model', model);
  }
  if (effort && effort !== 'Default') {
    args.push('--effort', effort);
  }
  if (sessionId) {
    args.push('--resume', sessionId);
  }

  return { args, useStdinForPrompt };
}

function createAgyRunner({
  resolveAgyBin,
  buildChildEnv,
  getAttachmentsDir,
  maxWarmWorkers = 3,
  maxWarmPerTier = 2,
  workerIdleTimeoutMs = 60 * 60 * 1000,
}) {
  const persistentWorkers = [];
  let maxWarmPerTierMap = null;
  let maxIdleWarmWorkers = maxWarmWorkers;

  function getTierCap(tier) {
    if (maxWarmPerTierMap && tier && Number.isFinite(maxWarmPerTierMap[tier])) {
      return maxWarmPerTierMap[tier];
    }
    return maxWarmPerTier;
  }

  function trimExcessIdleWorkers(reason = 'warm_pool_resized') {
    const idleByOldest = persistentWorkers
      .filter((w) => !w.currentTurn)
      .sort((a, b) => (a.lastUsedAt || a.createdAt || 0) - (b.lastUsedAt || b.createdAt || 0));
    const tierCounts = new Map();
    const tierIdleCounts = new Map();
    let idleCount = idleByOldest.length;
    for (const w of persistentWorkers) {
      if (w.tier) {
        tierCounts.set(w.tier, (tierCounts.get(w.tier) || 0) + 1);
        if (!w.currentTurn) tierIdleCounts.set(w.tier, (tierIdleCounts.get(w.tier) || 0) + 1);
      }
    }
    for (const w of idleByOldest) {
      const tc = w.tier ? (tierCounts.get(w.tier) || 0) : 0;
      const tic = w.tier ? (tierIdleCounts.get(w.tier) || 0) : 0;
      const tierCap = getTierCap(w.tier);
      if (
        persistentWorkers.length > maxWarmWorkers ||
        idleCount > maxIdleWarmWorkers ||
        (w.tier && (tc > tierCap || tic > tierCap))
      ) {
        if (destroySingleWorker(w, reason)) {
          idleCount -= 1;
          if (w.tier) {
            tierCounts.set(w.tier, Math.max(0, tc - 1));
            tierIdleCounts.set(w.tier, Math.max(0, tic - 1));
          }
        }
      }
    }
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
    }, workerIdleTimeoutMs);
    worker.idleTimer.unref();
    if (!worker.currentTurn) {
      trimExcessIdleWorkers('idle_cap_trim');
    }
  }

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
    if (
      worker.currentTurn &&
      (reason === 'user_stop' ||
        reason === 'user_reset' ||
        reason === 'server_shutdown' ||
        reason === 'tab_deleted')
    ) {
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

  // Dynamic Warm Pool limits & idle-only soft flush
  let warmPoolEnabled = true;
  function flushIdleWarmWorkers(reason = 'low_memory_pressure') {
    return destroyMatchingIdleWorkers(() => true, reason);
  }
  function setWarmPoolLimits({ enabled = true, perTier, perTierMap, total, maxIdle, idleTimeoutMs } = {}) {
    warmPoolEnabled = Boolean(enabled);
    if (perTier !== undefined && perTier !== null && Number.isFinite(Number(perTier)) && Number(perTier) >= 0) {
      maxWarmPerTier = Math.min(12, Math.floor(Number(perTier)));
    }
    if (perTierMap !== undefined && perTierMap !== null && typeof perTierMap === 'object') {
      const nextMap = { ...(maxWarmPerTierMap || {}) };
      for (const k of ['heavy', 'light']) {
        const v = perTierMap[k];
        if (v !== undefined && v !== null && Number.isFinite(Number(v)) && Number(v) >= 0) {
          nextMap[k] = Math.min(12, Math.floor(Number(v)));
        }
      }
      maxWarmPerTierMap = nextMap;
    }
    if (total !== undefined && total !== null && Number.isFinite(Number(total)) && Number(total) >= 0) {
      maxWarmWorkers = Math.min(24, Math.floor(Number(total)));
    }
    if (maxIdle !== undefined && maxIdle !== null && Number.isFinite(Number(maxIdle)) && Number(maxIdle) >= 0) {
      maxIdleWarmWorkers = Math.min(24, Math.floor(Number(maxIdle)));
    }
    if (idleTimeoutMs !== undefined && idleTimeoutMs !== null && Number.isFinite(Number(idleTimeoutMs))) {
      workerIdleTimeoutMs = Math.max(60000, Math.min(3600000, Math.floor(Number(idleTimeoutMs))));
    }
    if (!warmPoolEnabled) {
      flushIdleWarmWorkers('warm_pool_disabled');
    } else {
      trimExcessIdleWorkers('warm_pool_resized');
    }
    return {
      warmPoolEnabled,
      maxWarmPerTier,
      maxWarmPerTierMap,
      maxWarmWorkers,
      maxIdleWarmWorkers,
      workerIdleTimeoutMs,
    };
  }

  function reserveWarmWorkerSlot(tier) {
    const tierCap = getTierCap(tier);
    if (!warmPoolEnabled || maxWarmWorkers <= 0 || tierCap <= 0) return false;
    for (let guard = 0; guard < 16; guard += 1) {
      const sameTierCount = persistentWorkers.filter((w) => w.tier === tier).length;
      const tierFull = sameTierCount >= tierCap;
      const totalFull = persistentWorkers.length >= maxWarmWorkers;
      if (!tierFull && !totalFull) return true;

      const idleCandidates = persistentWorkers.filter(
        (w) => !w.currentTurn && (!tierFull || w.tier === tier)
      );
      if (idleCandidates.length === 0) return false;
      idleCandidates.sort((a, b) => (a.lastUsedAt || 0) - (b.lastUsedAt || 0));
      destroySingleWorker(idleCandidates[0], 'lru_evict');
    }
    return false;
  }

  function hasWorkerForSlot(tabId, subagentHandle = '') {
    return persistentWorkers.some(
      (w) => w.tabId === tabId && (w.subagentHandle || '') === (subagentHandle || '')
    );
  }

  function canReusePersistentWorker(
    worker,
    { tabId = '', subagentHandle = '', cwd, model, mode, effort, disableSlashCommands = false, sessionId }
  ) {
    if (!worker || worker.currentTurn) return false;
    const { child } = worker;
    if (!child || child.exitCode !== null || child.signalCode !== null) return false;
    if (!child.stdin || child.stdin.destroyed || !child.stdin.writable) return false;
    if (sessionId) {
      if (!worker.sessionId || worker.sessionId !== sessionId) return false;
    } else if (!(worker.unusedNewSession && tabId && worker.tabId === tabId)) {
      return false;
    }
    if ((worker.subagentHandle || '') !== (subagentHandle || '')) return false;

    return (
      worker.cwd === cwd &&
      worker.model === model &&
      worker.mode === mode &&
      worker.effort === effort &&
      Boolean(worker.disableSlashCommands) === Boolean(disableSlashCommands)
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

  function createPersistentWorker({
    tabId,
    subagentHandle = '',
    cwd,
    model,
    mode,
    effort,
    disableSlashCommands = false,
    sessionId,
  }) {
    const attachmentsDir = getAttachmentsDir();
    ensureDirSync(attachmentsDir);

    const { args } = buildAgyCliArgs({
      persistent: true,
      mode,
      model,
      effort,
      sessionId,
      attachmentsDir,
      disableSlashCommands,
    });

    const child = spawn(resolveAgyBin(), args, {
      cwd,
      env: buildChildEnv({ tabId }),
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
      disableSlashCommands: Boolean(disableSlashCommands),
      tier: getModelTier(model, effort),
      unusedNewSession: !sessionId,
      sessionId: sessionId || '',
      lastUsedAt: Date.now(),
      initInfo: null,
      currentTurn: null,
      idleTimer: null,
      killTimer: null,
    };

    persistentWorkers.push(worker);
    child.stdin.on('error', () => {});

    const flushStdout = attachLineReader(child.stdout, (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed = null;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        if (worker.currentTurn) {
          worker.currentTurn.onRaw(stripAnsi(trimmed));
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
    });

    const flushStderr = attachLineReader(child.stderr, (line) => {
      const cleaned = stripAnsi(line).split('\r').pop().trim();
      if (!cleaned) return;
      if (worker.currentTurn) {
        worker.currentTurn.onStderr(cleaned);
      }
    });

    let finalized = false;
    const finalizeWorkerExit = (code, signal, procErr) => {
      if (finalized) return;
      finalized = true;

      flushStdout();
      flushStderr();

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

    child.on('error', (err) => finalizeWorkerExit(null, null, err));
    child.on('close', (code, signal) => finalizeWorkerExit(code, signal, null));

    return worker;
  }

  /**
   * Khởi chạy một tiến trình one-shot `agy` độc lập (dùng chung cho One-Shot Turn, Fallback và `/btw`).
   */
  function spawnOneShotAgy({
    tabId = '',
    turnId = '',
    rawPrompt,
    cwd,
    mode = 'auto',
    model = 'Auto',
    effort = 'Default',
    sessionId = '',
    disableSlashCommands = false,
    onAgyEvent,
    onRaw,
    onStderr,
    onClose,
    onSpawnError,
  }) {
    const attachmentsDir = getAttachmentsDir();
    ensureDirSync(attachmentsDir);

    const { args, useStdinForPrompt } = buildAgyCliArgs({
      persistent: false,
      rawPrompt,
      mode,
      model,
      effort,
      sessionId,
      attachmentsDir,
      disableSlashCommands,
    });

    let child;
    try {
      child = spawn(resolveAgyBin(), args, {
        cwd,
        env: buildChildEnv({ tabId, turnId }),
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      if (typeof onSpawnError === 'function') onSpawnError(err);
      return null;
    }

    child.stdin.on('error', () => {});
    if (useStdinForPrompt) {
      child.stdin.end(rawPrompt, 'utf8');
    } else {
      child.stdin.end();
    }

    const flushStdout = attachLineReader(child.stdout, (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const parsed = JSON.parse(trimmed);
        if (typeof onAgyEvent === 'function') onAgyEvent(parsed);
      } catch {
        if (typeof onRaw === 'function') onRaw(stripAnsi(trimmed));
      }
    });

    const flushStderr = attachLineReader(child.stderr, (line) => {
      const cleaned = stripAnsi(line).split('\r').pop().trim();
      if (!cleaned) return;
      if (typeof onStderr === 'function') onStderr(cleaned);
    });

    let finished = false;
    const finalize = (code, signal, procErr) => {
      if (finished) return;
      finished = true;
      flushStdout();
      flushStderr();
      if (typeof onClose === 'function') {
        onClose(code, signal, procErr);
      }
    };

    child.on('error', (err) => finalize(1, null, err));
    child.on('close', (code, signal) => finalize(code, signal, null));

    return child;
  }

  return {
    stripAnsi,
    terminateChildProcess,
    refreshWorkerIdleTimer,
    destroySingleWorker,
    destroyMatchingIdleWorkers,
    destroyAllPersistentWorkers,
    setWarmPoolLimits,
    flushIdleWarmWorkers,
    reserveWarmWorkerSlot,
    hasWorkerForSlot,
    findReusableWorker,
    createPersistentWorker,
    spawnOneShotAgy,
    getWarmWorkersCount: () => persistentWorkers.length,
    activeWorkerCount: () => persistentWorkers.filter((w) => Boolean(w.currentTurn)).length,
    idleWorkerCount: () => persistentWorkers.filter((w) => !w.currentTurn).length,
  };
}

module.exports = {
  ANSI_REGEX,
  stripAnsi,
  terminateChildProcess,
  createAgyRunner,
};
