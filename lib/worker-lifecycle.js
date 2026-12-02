'use strict';

module.exports = function createWorkerLifecycle(ctx) {
  const {
    syncHardwareLimits, freeTgpt, execRegistry, tabsStore,
    agyRunner, quotaTracker, getModelTier, isTestMockMode,
    terminateChildProcess, emitTurnEvent,
  } = ctx;

function rewarmWorkerForSlot({ tabId, subagentHandle, cwd, model, mode, effort, disableSlashCommands = false }) {
  // Skip AGY warm worker for free/*
  if (freeTgpt.isFreeModel(model)) return false;
  const hpNow = syncHardwareLimits();
  if (
    !hpNow.warmPoolEnabled ||
    (hpNow.memory && hpNow.memory.pressureLevel && hpNow.memory.pressureLevel !== 'ok') ||
    (hpNow.memory && hpNow.memory.lowMemoryPressure) ||
    (hpNow.maxIdleWarmWorkers !== undefined && hpNow.maxIdleWarmWorkers <= 0)
  ) {
    return false;
  }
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

function scheduleRewarmAfterStop(worker, turnRecord, reason = 'user_stop') {
  if (reason === 'orchestrator_stop' || reason === 'low_memory_pressure') return;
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

  return {
    rewarmWorkerForSlot,
    scheduleRewarmAfterStop,
    stopSingleTurn,
    stopBtwJobsMatching,
    stopAllActiveExecutions,
    runOneShotTurn,
  };
};
