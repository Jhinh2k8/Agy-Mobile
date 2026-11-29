'use strict';

module.exports = function createTabsHandlers(ctx) {
  const {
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
  } = ctx;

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

  return {
    serializeTurnSummary,
    handleGetTabs,
    handlePostCreateTab,
    handlePatchTab,
    handlePostImportTab,
    handlePostSwitchBranch,
    handlePostForkTab,
    handleDeleteTab,
  };
};
