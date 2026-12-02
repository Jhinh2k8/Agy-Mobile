'use strict';
const { validateDirectoryCwd } = require('./storage');

module.exports = function createChatHandlers(ctx) {
  const {
    sendJson, readJsonBody, emitTurnEvent, subscribeToTurn,
    resolveSubagentExecutionProfile, scheduleRewarmAfterStop, stopSingleTurn, runOneShotTurn,
    freeTgpt, fs, crypto, COORD_CLI_PATH,
    SLOT_LIMITS, execRegistry, tabsStore, subagentsStore,
    attachmentsStore, agyRunner, agentCoord, TIER_HEAVY,
    TIER_LIGHT, getModelTier, tierLabel, VALID_MODES,
    VALID_EFFORTS, validateModelId, serializeTurnSummary,
    evaluateRamAdmission, resolveModelAndThinking, getAvailableModelsSnapshot,
    isTestMockMode, syncHardwareLimits,
  } = ctx;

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

async function startChatTurn(rawBody, { req = null, res = null } = {}) {
  const body = rawBody && typeof rawBody === 'object' ? rawBody : {};

  const requestedTabId = typeof body.tabId === 'string' && body.tabId.trim() ? body.tabId.trim() : '';
  let tabMeta = requestedTabId
    ? tabsStore.getTabMeta(requestedTabId)
    : tabsStore.getActiveOrDefaultTab();

  if (requestedTabId && !tabMeta) {
    return { ok: false, statusCode: 404, error: 'Không tìm thấy Tab hội thoại yêu cầu.' };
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

  const admission = execRegistry.beginSetup(tabId, { isFree: Boolean(body && freeTgpt.isFreeModel(body.model)) });
  if (!admission.ok) {
    if (admission.code === 'tab_busy') {
      const msg = 'Tab này đang có tiến trình agy chạy. Vui lòng chờ hoàn tất hoặc bấm Dừng.';
      return {
        ok: false,
        statusCode: 409,
        error: msg,
        extra: {
          error: msg,
          code: 'tab_busy',
          activeTurnId: admission.turn ? admission.turn.turnId : null,
          tabId,
          ...execRegistry.runtimeSnapshot(),
        },
      };
    }
    const msg = `Đã đạt giới hạn tối đa ${execRegistry.maxTotalSlots} tiến trình chạy đồng thời để bảo vệ RAM Termux. Vui lòng chờ một Tab hoàn tất hoặc bấm Dừng.`;
    return {
      ok: false,
      statusCode: 409,
      error: msg,
      extra: {
        error: msg,
        code: 'max_concurrent_turns',
        maxConcurrentTurns: execRegistry.maxTotalSlots,
        ...execRegistry.runtimeSnapshot(),
      },
    };
  }

  try {
    const fromNotificationAction = Boolean(body && body.fromNotificationAction);
    const rawUserInput = typeof body.prompt === 'string' ? body.prompt.replace(/\0/g, '') : '';
    const { verifiedAttachments, promptPrefix } = attachmentsStore.resolveAttachmentsForPrompt(body.attachments);

    if (!rawUserInput.trim() && verifiedAttachments.length === 0) {
      return { ok: false, statusCode: 400, error: 'Nội dung prompt hoặc tệp đính kèm không được để trống.' };
    }

    const targetCwd = typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : tabMeta.cwd;
    const cwdCheck = await validateDirectoryCwd(targetCwd);
    if (!cwdCheck.ok) {
      return { ok: false, statusCode: 400, error: cwdCheck.error };
    }

    const tabMode = typeof body.mode === 'string' && VALID_MODES.has(body.mode) ? body.mode : tabMeta.mode;
    const tabEffort = typeof body.effort === 'string' && VALID_EFFORTS.has(body.effort) ? body.effort : tabMeta.effort;
    let tabModel = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : tabMeta.model;
    const requestedSessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
    let sessionId = requestedSessionId || (tabMeta.sessionId || '');

    if (tabModel !== 'Auto') {
      const mCheck = validateModelId(tabModel);
      if (!mCheck.ok) {
        return { ok: false, statusCode: 400, error: mCheck.error };
      }
      tabModel = mCheck.id;
    }

    let mode = tabMode;
    let effort = tabEffort;
    let model = tabModel;

    if (sessionId && (sessionId.startsWith('-') || !/^[a-zA-Z0-9._:-]+$/.test(sessionId))) {
      return { ok: false, statusCode: 400, error: 'Session ID không hợp lệ.' };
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
        if (req && res) subscribeToTurn(quickTurnRecord, req, res, 0);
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
        return { ok: true, turnRecord: quickTurnRecord };
      }
    } else if (explicitHandle) {
      resolvedSubagent = subagentsStore.findSubagent(explicitHandle);
      if (!resolvedSubagent) {
        return { ok: false, statusCode: 404, error: `Không tìm thấy Subagent @${explicitHandle.replace(/^@+/, '')}.` };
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
      return { ok: false, statusCode: ctxErr.statusCode || 400, error: ctxErr.message };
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

    if (!isSubagent && typeof resolveModelAndThinking === 'function') {
      const resolvedMT = resolveModelAndThinking({
        modelId: model,
        requestedEffort: effort,
        availableModels: typeof getAvailableModelsSnapshot === 'function' ? getAvailableModelsSnapshot() : [],
      });
      if (resolvedMT) {
        if (resolvedMT.model) model = resolvedMT.model;
        if (resolvedMT.effort) effort = resolvedMT.effort;
      }
    }

    const effectiveModelForTier = saProfile ? saProfile.model : model;
    const effectiveEffortForTier = saProfile ? saProfile.effort : effort;
    const turnTier = getModelTier(effectiveModelForTier, effectiveEffortForTier);
    const isFreeModelTurn = freeTgpt.isFreeModel(effectiveModelForTier);

    const tierRes = execRegistry.assignTier(tabId, turnTier, { isFree: isFreeModelTurn });
    if (!tierRes.ok) {
      const otherTier = turnTier === TIER_HEAVY ? TIER_LIGHT : TIER_HEAVY;
      const msg = `Đã full ${SLOT_LIMITS[turnTier]}/${SLOT_LIMITS[turnTier]} slot model ${tierLabel(turnTier)} (${effectiveModelForTier}). Hãy chờ một lượt model ${tierLabel(turnTier)} xong, bấm Dừng, hoặc chuyển sang model ${tierLabel(otherTier)}.`;
      return {
        ok: false,
        statusCode: 409,
        error: msg,
        extra: {
          error: msg,
          code: 'tier_slots_full',
          tier: turnTier,
          model: effectiveModelForTier,
          maxConcurrentTurns: execRegistry.maxTotalSlots,
          ...execRegistry.runtimeSnapshot(),
        },
      };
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
      isFree: isFreeModelTurn,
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
    if (req && res) subscribeToTurn(turnRecord, req, res, 0);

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
    freeTgpt.runFreeTgptTurn({ turnRecord, prompt: effectivePromptForAgy || displayPrompt, cwd: executionCwd, model, tabsStore, execRegistry, emitTurnEvent });
    return { ok: true, turnRecord };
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
      if (!isFreeModelTurn && !(typeof isTestMockMode === 'function' && isTestMockMode()) && typeof evaluateRamAdmission === 'function') {
        const inFlightSpawns = typeof execRegistry.recentSpawnCount === 'function' ? execRegistry.recentSpawnCount() : 0;
        let activeWorkers = typeof agyRunner.activeWorkerCount === 'function' ? agyRunner.activeWorkerCount() : 0;
        let ramCheck = evaluateRamAdmission({
          tier: turnTier,
          isFree: false,
          inFlightSpawns,
          activeWorkers,
          forceRefresh: true,
        });
        if (!ramCheck.allowed) {
          if (typeof syncHardwareLimits === 'function') {
            syncHardwareLimits(null, { forceRefresh: true });
          }
          activeWorkers = typeof agyRunner.activeWorkerCount === 'function' ? agyRunner.activeWorkerCount() : activeWorkers;
          ramCheck = evaluateRamAdmission({
            tier: turnTier,
            isFree: false,
            inFlightSpawns,
            activeWorkers,
            forceRefresh: true,
          });
        }
        if (!ramCheck.allowed) {
          const ramMsg = `RAM máy đang quá tải (${ramCheck.reason || 'low_memory_pressure'}), tạm hoãn khởi chạy worker mới để bảo vệ hệ thống.`;
          turnRecord.completed = true;
          turnRecord.finishedAt = Date.now();
          if (typeof execRegistry.releaseTurn === 'function') {
            execRegistry.releaseTurn(turnRecord);
          }
          return {
            ok: false,
            statusCode: 409,
            error: ramMsg,
            extra: {
              error: ramMsg,
              code: 'low_memory_pressure',
              tier: turnTier,
              memory: ramCheck.memory,
              ...execRegistry.runtimeSnapshot(),
            },
          };
        }
      }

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

        if (typeof execRegistry.recordSpawnStart === 'function') {
          execRegistry.recordSpawnStart(tabId);
        }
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
        return { ok: true, turnRecord };
      }

      try {
        if (typeof execRegistry.recordSpawnStart === 'function') {
          execRegistry.recordSpawnStart(tabId);
        }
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
        return { ok: true, turnRecord };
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
        scheduleRewarmAfterStop(worker, turnRecord, reason);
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
    return { ok: true, turnRecord };
  } finally {
    execRegistry.endSetup(tabId);
  }
}

async function handlePostChat(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendJson(res, err.statusCode || 400, { error: err.message });
    return;
  }
  const result = await startChatTurn(body, { req, res });
  if (!result.ok) {
    sendJson(res, result.statusCode || 400, result.extra || { error: result.error });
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

  return {
    handleGetTurnStatus,
    handleGetTurnStream,
    startChatTurn,
    handlePostChat,
    handlePostStop,
  };
};
