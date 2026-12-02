'use strict';
const { validateDirectoryCwd } = require('./storage');

module.exports = function createBtwHandlers(ctx) {
  const {
    fs, crypto, freeTgpt, SSE_HEARTBEAT_MS,
    BTW_TIMEOUT_MS, SLOT_LIMITS, TIER_LIGHT, tierLabel,
    validateModelId, terminateChildProcess, parseBtwCommand, resolveBtwExecutionConfig,
    summarizeLiveTurnForBtw, buildBtwPrompt, sendJson, readJsonBody,
    initSseStream, summarizeToolParamsServer, execRegistry, tabsStore,
    btwRamStore, agyRunner, ensureChatSandboxDir, getAvailableModelsSnapshot,
    stopBtwJobsMatching, isTestMockMode,
  } = ctx;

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

async function handlePostBtw(req, res) {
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
    const useFreeBtw = !(typeof isTestMockMode === 'function' && isTestMockMode())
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
    isFree: Boolean(useFreeBtw),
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
  const cwdCheck = await validateDirectoryCwd(rawCwd);
  const execCwd = cwdCheck.ok ? cwdCheck.cwd : ensureChatSandboxDir();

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
  let timedOut = false;
  let toolStepCount = 0;
  let hasRetriedEmptyFree = false;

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
    if (typeof ctx.onSlotFreed === 'function') ctx.onSlotFreed();
  };

  const resetBtwTimeout = (targetChild) => {
    if (job.timeoutTimer) {
      clearTimeout(job.timeoutTimer);
      job.timeoutTimer = null;
    }
    job.timeoutTimer = setTimeout(() => {
      if (!job.completed) {
        timedOut = true;
        errorNotice = `Quá thời gian chờ /btw (${Math.round(BTW_TIMEOUT_MS / 1000)}s) — model đọc source quá lâu hoặc provider bị treo.`;
        sendSse({ type: 'error', btwId, error: errorNotice });
        job.killTimer = terminateChildProcess(targetChild, job.killTimer);
      }
    }, BTW_TIMEOUT_MS);
    if (typeof job.timeoutTimer.unref === 'function') job.timeoutTimer.unref();
  };

  const spawnBtwAttempt = ({ retryFree = false } = {}) => {
    const spawnFn = useFreeBtw ? freeTgpt.spawnBtwProcess : agyRunner.spawnOneShotAgy;
    return spawnFn({
      tabId,
      rawPrompt: fullBtwPrompt,
      cwd: execCwd,
      mode: btwCfg.mode,
      model: btwCfg.model,
      effort: btwCfg.effort,
      disableSlashCommands: btwCfg.disableSlashCommands,
      ...(retryFree ? { providerOverride: 'powerbrain', rotateOverride: 'powerbrain,fx,aitopia' } : {}),
      onSpawnError(spawnErr) {
        if (job.completed) return;
        cleanupBtwJob();
        if (!sseReady) {
          sendJson(res, 500, { error: `Không thể khởi chạy tiến trình /btw: ${spawnErr.message}` });
        } else {
          errorNotice = `Không thể khởi chạy tiến trình /btw: ${spawnErr.message}`;
          sendSse({ type: 'error', btwId, error: errorNotice });
          sendSse({ type: 'done', btwId, code: 1, stoppedByUser: false, elapsedMs: Math.max(0, Date.now() - startedAt), answer: fullAnswer, error: errorNotice, slots: execRegistry.slotSnapshot() });
          if (!res.writableEnded && !res.destroyed) res.end();
        }
      },
      onAgyEvent(parsed) {
        if (!parsed || typeof parsed !== 'object') return;
        if (parsed.event === 'step_update' && parsed.step_update) {
          const su = parsed.step_update;
          if (su.step_type === 'agent_response' && typeof su.text_delta === 'string' && su.text_delta.length > 0) {
            if (job.child && !job.completed) resetBtwTimeout(job.child);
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
            toolStepCount += 1;
            if (job.child && !job.completed) resetBtwTimeout(job.child);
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
          if (r.status === 'ERROR' && r.error && !job.stoppedByUser && !timedOut) {
            if (r.finished_reason !== 'interrupted' && !/context canceled/i.test(r.error)) {
              if (useFreeBtw && !hasRetriedEmptyFree && !fullAnswer.trim()) {
                lastStderrLine = String(r.error).slice(0, 500);
              } else if (!errorNotice) {
                errorNotice = String(r.error);
                sendSse({ type: 'error', btwId, error: errorNotice });
              }
            }
          }
        }
      },
      onStderr(cleaned) {
        if (job.stoppedByUser || /context canceled/i.test(cleaned)) return;
        if (!errorNotice) lastStderrLine = cleaned.slice(0, 500);
      },
      onClose(code, _signal, procErr) {
        if (job.completed) return;
        if (useFreeBtw && !hasRetriedEmptyFree && !job.stoppedByUser && !timedOut && !fullAnswer.trim()) {
          hasRetriedEmptyFree = true;
          errorNotice = '';
          sendSse({
            type: 'tool',
            btwId,
            state: 'ACTIVE',
            name: 'retry_provider',
            summary: 'Provider đầu trả rỗng sau khi đọc source — đang tự chuyển provider dự phòng...',
          });
          const retryChild = spawnBtwAttempt({ retryFree: true });
          if (retryChild) {
            job.child = retryChild;
            resetBtwTimeout(retryChild);
            return;
          }
        }

        cleanupBtwJob();

        if (procErr && !job.stoppedByUser && !errorNotice) {
          errorNotice = `Lỗi tiến trình /btw: ${procErr.message}`;
          sendSse({ type: 'error', btwId, error: errorNotice });
        } else if (!job.stoppedByUser && !fullAnswer.trim() && !errorNotice) {
          errorNotice = lastStderrLine || (
            toolStepCount > 0
              ? 'Model /btw đã đọc source nhưng provider không trả về câu trả lời cuối (empty response). Hãy thử lại hoặc chọn model AGY.'
              : (code !== 0 && code !== null
                ? `Tiến trình /btw kết thúc với mã ${code}.`
                : 'Model /btw không trả về nội dung trả lời.')
          );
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
  };

  const child = spawnBtwAttempt({ retryFree: false });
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

  resetBtwTimeout(child);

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

  return {
    handleGetBtw,
    handleDeleteBtw,
    handlePostBtwStop,
    handlePostBtw,
  };
};
