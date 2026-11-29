'use strict';

module.exports = function createChatHandlers(ctx) {
  const {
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

  return {
    handleGetTurnStatus,
    handleGetTurnStream,
    handlePostChat,
    handlePostStop,
  };
};
