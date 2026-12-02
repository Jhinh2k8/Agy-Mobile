'use strict';

(function (global) {
  global.__POCKET_AGY_MODULES = global.__POCKET_AGY_MODULES || {};
  global.__POCKET_AGY_MODULES.createStream = function createStream(ctx) {
    const {
      state, emptyBreakdown, extractContextUsage, readSseFrames,
      setCachedTabMessages, acquireScreenWakeLock, renderSlotChip, syncComposerActionState,
      syncHeaderSummary, renderTabBar, syncTabMessagesFromServer, scrollToBottom,
      createAssistantMessageDom, summarizeToolParams,
    } = ctx;

  // ===== BỘ CHẠY STREAM CÔ LẬP THEO TỪNG TAB =====
  async function executeTurnStreamForTab({ tabId, isNewPrompt, promptText, requestBody, resumeTurnMeta }) {
    if (state.tabRunners.has(tabId)) return;

    const initialStartedAt =
      resumeTurnMeta && Number(resumeTurnMeta.startedAt) > 0
        ? Number(resumeTurnMeta.startedAt)
        : Date.now();

    const runner = {
      tabId,
      turnId: resumeTurnMeta && resumeTurnMeta.turnId ? resumeTurnMeta.turnId : '',
      prompt: promptText || (resumeTurnMeta && resumeTurnMeta.prompt) || '',
      startedAt: initialStartedAt,
      isSubagent: Boolean(resumeTurnMeta && resumeTurnMeta.isSubagent),
      subagentMeta: (resumeTurnMeta && resumeTurnMeta.subagent) || null,
      coordSummary: (resumeTurnMeta && resumeTurnMeta.coord) || null,
      lastSeq: 0,
      receivedDone: false,
      userStopped: false,
      localOnlyAborted: false,
      lastActivityAt: Date.now(),
      streamAbort: null,
      abortReason: '',
      wakeWaitResolver: null,
      statusProbeInFlight: false,
      fullMarkdown: '',
      lastResponseStepIndex: null,
      currentPhase: 'init',
      phaseLabel: isNewPrompt ? 'Đang khởi tạo...' : 'Đang đồng bộ phiên chạy ngầm...',
      summaryText: isNewPrompt ? '⏳ Đang khởi tạo...' : '🔄 Đang đồng bộ phiên chạy ngầm...',
      reusedWarmWorker: false,
      toolCount: 0,
      thinkingTokensTotal: 0,
      latestTurnContextTokens: 0,
      noticeMessage: '',
      stoppedFlag: false,
      dirtyWhileHidden: false,
      thoughtByStep: new Map(),
      logsOrder: [],
      logsMap: new Map(),
      domUi: null,
      renderTimer: null,
      lastRenderTs: 0,

      isViewingThisTab() {
        return state.activeTabId === tabId && Boolean(runner.domUi);
      },
      upsertRunnerLog(key, text, statusClass = 'done') {
        const k = String(key);
        if (!runner.logsMap.has(k)) {
          runner.logsOrder.push(k);
        }
        runner.logsMap.set(k, { key: k, text, statusClass });
        if (runner.isViewingThisTab()) {
          runner.domUi.upsertLog(k, text, statusClass);
        }
      },
      getLogsArray() {
        return runner.logsOrder.map((k) => runner.logsMap.get(k)).filter(Boolean);
      },
      attachDomToActiveViewport() {
        if (state.activeTabId !== tabId) return;
        if (runner.domUi) runner.domUi.stopLiveStatus();
        const curMsgs = state.messagesByTab.get(tabId) || [];
        const ui = createAssistantMessageDom(
          {
            subagent: runner.subagentMeta,
            logs: runner.getLogsArray(),
            text: '',
            notice: runner.noticeMessage,
          },
          curMsgs.length,
          false
        );
        ui.renderText(runner.fullMarkdown, true);
        ui.startLiveStatus(runner.phaseLabel, runner.startedAt);
        ui.setLivePhase(runner.currentPhase, runner.phaseLabel);
        ui.setWarmWorker(runner.reusedWarmWorker);
        ui.setCoordPeers(runner.coordSummary);
        ui.setSummary(runner.summaryText);
        runner.domUi = ui;
      },
      detachDom() {
        if (runner.renderTimer !== null) {
          clearTimeout(runner.renderTimer);
          runner.renderTimer = null;
        }
        if (runner.domUi) {
          runner.domUi.stopLiveStatus();
          runner.domUi = null;
        }
      },
      markUserStopped() {
        runner.userStopped = true;
        if (runner.streamAbort) {
          try {
            runner.streamAbort.abort();
          } catch {}
        }
      },
      abortLocalOnly() {
        runner.localOnlyAborted = true;
        runner.userStopped = true;
        runner.detachDom();
        if (runner.streamAbort) {
          try {
            runner.streamAbort.abort();
          } catch {}
        }
      },
    };

    state.tabRunners.set(tabId, runner);
    state.runningTabIds.add(tabId);
    renderTabBar();

    if (state.activeTabId === tabId) {
      runner.attachDomToActiveViewport();
      scrollToBottom(true);
    }
    syncComposerActionState();

    const updateTabMetaInMemory = (patch) => {
      const t = state.tabs.find((x) => x.id === tabId);
      if (!t || !patch) return;
      const visualChanged =
        (patch.title !== undefined && patch.title !== t.title) ||
        (patch.pinned !== undefined && patch.pinned !== t.pinned) ||
        (patch.archived !== undefined && patch.archived !== t.archived) ||
        (patch.activeSubagentHandle !== undefined && patch.activeSubagentHandle !== t.activeSubagentHandle);
      Object.assign(t, patch);
      if (state.activeTabId === tabId) syncHeaderSummary();
      if (visualChanged) renderTabBar();
    };

    const flushMarkdownNow = (showCursor = true) => {
      runner.renderTimer = null;
      runner.dirtyWhileHidden = false;
      runner.lastRenderTs = performance.now();
      if (runner.isViewingThisTab()) {
        runner.domUi.renderText(runner.fullMarkdown, showCursor);
        scrollToBottom(false);
      }
    };

    // Điều tiết tốc độ parse Markdown thích ứng theo độ dài văn bản & tạm nghỉ khi ẩn trang
    const scheduleMarkdownRender = (showCursor = true) => {
      if (!runner.isViewingThisTab()) return;
      if (document.hidden) {
        runner.dirtyWhileHidden = true;
        return;
      }
      const len = runner.fullMarkdown.length;
      const minInterval = len < 2500 ? 34 : (len < 10000 ? 72 : 130);
      const elapsed = performance.now() - runner.lastRenderTs;
      if (elapsed >= minInterval) {
        if (runner.renderTimer !== null) {
          clearTimeout(runner.renderTimer);
          runner.renderTimer = null;
        }
        flushMarkdownNow(showCursor);
        return;
      }
      if (runner.renderTimer === null) {
        runner.renderTimer = setTimeout(() => flushMarkdownNow(showCursor), minInterval - elapsed);
      }
    };

    const transitionLivePhase = (nextPhase, customLabel) => {
      runner.currentPhase = nextPhase;
      if (nextPhase === 'init') {
        runner.phaseLabel = customLabel || 'Đang khởi tạo...';
        runner.summaryText = '⏳ ' + runner.phaseLabel;
      } else if (nextPhase === 'thinking') {
        runner.phaseLabel = customLabel || 'Đang suy nghĩ...';
        runner.summaryText = '🧠 ' + runner.phaseLabel;
      } else if (nextPhase === 'writing') {
        runner.phaseLabel = customLabel || 'Đang viết...';
        runner.summaryText = '✍️ ' + runner.phaseLabel;
      }
      if (runner.isViewingThisTab()) {
        runner.domUi.setLivePhase(nextPhase, runner.phaseLabel);
        runner.domUi.setSummary(runner.summaryText);
      }
    };

    const finalizeLogSummary = () => {
      const parts = [];
      if (runner.reusedWarmWorker) parts.push('warm worker');
      if (runner.toolCount > 0) parts.push(`${runner.toolCount} công cụ`);
      if (runner.thinkingTokensTotal > 0) parts.push(`${runner.thinkingTokensTotal} thinking tokens`);
      const suffix = parts.length ? ` (${parts.join(' · ')})` : '';
      runner.summaryText = `Nhật ký suy luận & công cụ${suffix}`;
      if (runner.isViewingThisTab()) {
        runner.domUi.setSummary(runner.summaryText);
      }
    };

    const updateSubagentSessionInMemory = (handle, patch) => {
      const t = state.tabs.find((x) => x.id === tabId);
      if (!t || !handle) return;
      if (!t.subagentSessions || typeof t.subagentSessions !== 'object') {
        t.subagentSessions = {};
      }
      const prev = t.subagentSessions[handle] || {
        sessionId: '',
        contextTokens: 0,
        tokenBreakdown: emptyBreakdown(),
        updatedAt: 0,
      };
      t.subagentSessions[handle] = {
        ...prev,
        ...patch,
        updatedAt: Date.now(),
      };
      if (state.activeTabId === tabId) syncHeaderSummary();
    };

    const applyStepUsageSnapshot = (usageObj) => {
      const snap = extractContextUsage(usageObj);
      if (!snap) return;
      runner.latestTurnContextTokens = snap.contextTokens;
      if (!runner.isSubagent) {
        updateTabMetaInMemory({
          contextTokens: snap.contextTokens,
          tokenBreakdown: snap,
        });
      } else if (runner.subagentMeta && runner.subagentMeta.handle) {
        updateSubagentSessionInMemory(runner.subagentMeta.handle, {
          contextTokens: snap.contextTokens,
          tokenBreakdown: snap,
        });
      }
    };

    const handleAgyEvent = (evt) => {
      if (!evt || typeof evt !== 'object') return;

      if (!runner.isSubagent && evt.conversation_id) {
        updateTabMetaInMemory({ sessionId: evt.conversation_id });
      } else if (runner.isSubagent && runner.subagentMeta && evt.conversation_id) {
        updateSubagentSessionInMemory(runner.subagentMeta.handle, { sessionId: evt.conversation_id });
      }

      if (evt.event === 'init') {
        const initInfo = evt.init || {};
        const tabRef = state.tabs.find((x) => x.id === tabId);
        const usedModel =
          initInfo.model || (runner.subagentMeta && runner.subagentMeta.model) || (tabRef && tabRef.model) || 'Auto';
        const permMode = initInfo.permission_mode || (tabRef && tabRef.mode) || 'auto';
        runner.upsertRunnerLog(
          'init',
          `Khởi tạo phiên ${evt.conversation_id ? '#' + evt.conversation_id.slice(0, 8) + ' ' : ''}· model: ${usedModel} · mode: ${permMode}`,
          'done'
        );
        if (runner.currentPhase !== 'writing') {
          transitionLivePhase('thinking', 'Đang suy nghĩ...');
        }
        return;
      }

      if (evt.event === 'step_update' && evt.step_update) {
        const su = evt.step_update;
        if (!runner.isSubagent && su.conversation_id) {
          updateTabMetaInMemory({ sessionId: su.conversation_id });
        }

        const idx = su.step_index;
        const stepType = su.step_type || '';
        const stepState = su.state || '';

        if (su.usage) applyStepUsageSnapshot(su.usage);

        if (stepType === 'user_input') {
          if (runner.currentPhase === 'init') transitionLivePhase('thinking', 'Đang suy nghĩ...');
          return;
        }
        if (stepType === 'system_message') return;

        const thoughtDelta = su.thought_delta || su.thinking_delta || '';
        const fullThought = !thoughtDelta && typeof su.thought === 'string' ? su.thought : '';
        if (thoughtDelta || fullThought) {
          const stepKey = `thought_${idx ?? 0}`;
          const prev = runner.thoughtByStep.get(stepKey) || '';
          const merged = thoughtDelta ? prev + thoughtDelta : fullThought;
          runner.thoughtByStep.set(stepKey, merged);
          runner.upsertRunnerLog(stepKey, `🧠 ${merged}`, stepState === 'DONE' ? 'done' : 'active');
          if (runner.currentPhase !== 'writing') transitionLivePhase('thinking', 'Đang suy nghĩ...');
        }

        if (stepType === 'thinking' || stepType === 'thought') {
          const icon = stepState === 'DONE' ? '🧠' : '⏳';
          if (!runner.thoughtByStep.has(`thought_${idx ?? 0}`)) {
            runner.upsertRunnerLog(
              `step_${idx}`,
              `${icon} ${stepState === 'DONE' ? 'Đã suy nghĩ xong' : 'Đang suy nghĩ...'}`,
              stepState === 'DONE' ? 'done' : 'active'
            );
          }
          if (runner.currentPhase !== 'writing') transitionLivePhase('thinking', 'Đang suy nghĩ...');
          return;
        }

        if (stepType === 'agent_response') {
          if (typeof su.text_delta === 'string' && su.text_delta.length > 0) {
            if (
              runner.lastResponseStepIndex !== null &&
              idx !== undefined &&
              idx !== runner.lastResponseStepIndex &&
              runner.fullMarkdown.length > 0 &&
              !runner.fullMarkdown.endsWith('\n\n')
            ) {
              runner.fullMarkdown += runner.fullMarkdown.endsWith('\n') ? '\n' : '\n\n';
            }
            if (idx !== undefined) runner.lastResponseStepIndex = idx;
            runner.fullMarkdown += su.text_delta;

            if (su.text_delta.trim().length > 0 || runner.currentPhase !== 'writing') {
              transitionLivePhase('writing', 'Đang viết...');
            }
            scheduleMarkdownRender(true);
          }

          if (su.usage && typeof su.usage.thinking_tokens === 'number' && su.usage.thinking_tokens > 0) {
            runner.thinkingTokensTotal += su.usage.thinking_tokens;
            const dur = typeof su.duration_seconds === 'number' ? ` (${su.duration_seconds.toFixed(1)}s)` : '';
            runner.upsertRunnerLog(
              `thinking_usage_${idx}`,
              `🧠 Suy luận nội bộ: ${su.usage.thinking_tokens} tokens${dur}`,
              'done'
            );
          }
          return;
        }

        if (stepType === 'tool') {
          const toolName = su.tool_name || (su.tool_info && su.tool_info.name) || 'tool';
          const paramsSummary = summarizeToolParams(su.tool_info && su.tool_info.parameters);
          const dur = typeof su.duration_seconds === 'number' ? ` (${su.duration_seconds.toFixed(2)}s)` : '';
          const key = `tool_${idx ?? toolName}`;

          if (stepState === 'ACTIVE') {
            runner.toolCount += 1;
            runner.upsertRunnerLog(key, `⏳ [${toolName}] ${paramsSummary}`, 'active');
            transitionLivePhase('thinking', `Đang suy nghĩ · chạy ${toolName}...`);
          } else if (stepState === 'ERROR') {
            const errMsg =
              su.tool_info && su.tool_info.error && su.tool_info.error.message
                ? `\n   ↳ ${su.tool_info.error.message}`
                : '';
            runner.upsertRunnerLog(key, `❌ [${toolName}] ${paramsSummary}${dur}${errMsg}`, 'error');
            transitionLivePhase('thinking', 'Đang suy nghĩ...');
          } else {
            runner.upsertRunnerLog(key, `✅ [${toolName}] ${paramsSummary}${dur}`, 'done');
            transitionLivePhase('thinking', 'Đang suy nghĩ...');
          }
          return;
        }

        if (stepType) {
          runner.upsertRunnerLog(
            `other_${idx ?? Date.now()}`,
            `• ${stepType} (${stepState})`,
            stepState === 'ERROR' ? 'error' : 'done'
          );
        }
        return;
      }

      if (evt.event === 'result' && evt.result) {
        const r = evt.result;
        if (!runner.isSubagent && r.conversation_id) {
          updateTabMetaInMemory({ sessionId: r.conversation_id });
        }

        if (!runner.fullMarkdown && typeof r.response === 'string' && r.response.trim()) {
          runner.fullMarkdown = r.response;
          transitionLivePhase('writing', 'Đang viết...');
        }

        if (r.status === 'ERROR' && r.error) {
          if (
            r.finished_reason === 'interrupted' ||
            ((runner.stoppedFlag || runner.userStopped) && /context canceled/i.test(r.error))
          ) {
            runner.stoppedFlag = true;
          } else {
            runner.noticeMessage = r.error;
          }
        } else if (Array.isArray(r.denied_actions) && r.denied_actions.length > 0 && !runner.fullMarkdown.trim()) {
          const names = r.denied_actions.map((d) => d.display_name || d.action).join(', ');
          runner.noticeMessage = `Công cụ (${names}) cần quyền thực thi trong chế độ headless nên đã bị từ chối. Hãy thử đổi Mode sang "auto" hoặc cấu hình quyền trong settings.json.`;
        }

        if (runner.latestTurnContextTokens === 0 && r.usage) {
          applyStepUsageSnapshot(r.usage);
        }
      }
    };

    const handleSsePayload = (payload) => {
      runner.lastActivityAt = Date.now();

      if (typeof payload.turnId === 'string' && payload.turnId && runner.turnId !== payload.turnId) {
        runner.turnId = payload.turnId;
      }

      if (typeof payload.seq === 'number') {
        if (payload.seq <= runner.lastSeq) return;
        runner.lastSeq = payload.seq;
      }

      if (payload.type === 'status') {
        if (typeof payload.activeSubagentHandle === 'string') {
          updateTabMetaInMemory({ activeSubagentHandle: payload.activeSubagentHandle });
        }
        if (payload.subagent) {
          runner.isSubagent = true;
          runner.subagentMeta = payload.subagent;
          if (runner.isViewingThisTab()) runner.domUi.setSubagentBadge(payload.subagent);
          if (payload.subagentSessionId) {
            updateSubagentSessionInMemory(payload.subagent.handle, { sessionId: payload.subagentSessionId });
          }
        }
        if (!runner.isSubagent && payload.sessionId) {
          updateTabMetaInMemory({ sessionId: payload.sessionId });
        }
        if (payload.tabTitle) {
          updateTabMetaInMemory({ title: payload.tabTitle });
        }
        if (typeof payload.startedAt === 'number' && payload.startedAt > 0) {
          runner.startedAt = payload.startedAt;
          if (runner.isViewingThisTab()) runner.domUi.setStartedAtEpoch(payload.startedAt);
        }
        if (payload.coord) {
          runner.coordSummary = payload.coord;
          if (runner.isViewingThisTab()) runner.domUi.setCoordPeers(payload.coord);
        }
        if (payload.reusedWorker) {
          runner.reusedWarmWorker = true;
          if (runner.isViewingThisTab()) runner.domUi.setWarmWorker(true);
          runner.upsertRunnerLog('warm_worker', '⚡ Tái sử dụng tiến trình agy nền (bỏ qua khởi động lạnh)', 'done');
        }
        if (payload.phase === 'thinking' && runner.currentPhase === 'init') {
          transitionLivePhase('thinking', 'Đang suy nghĩ...');
        }
      } else if (payload.type === 'coord') {
        if (payload.coord) {
          runner.coordSummary = payload.coord;
        } else if (payload.kind === 'peer_joined') {
          const prevPeers = runner.coordSummary && Array.isArray(runner.coordSummary.peers) ? runner.coordSummary.peers : [];
          const nextPeers = payload.peer ? [...prevPeers, payload.peer] : prevPeers;
          runner.coordSummary = {
            peerCount: Math.max(1, nextPeers.length || ((runner.coordSummary && runner.coordSummary.peerCount) || 0) + 1),
            peers: nextPeers,
          };
        }
        if (runner.isViewingThisTab()) runner.domUi.setCoordPeers(runner.coordSummary);
        if (payload.text) {
          const key = payload.seq ? `coord_${payload.seq}` : `coord_${Date.now()}`;
          runner.upsertRunnerLog(key, payload.text, payload.kind === 'conflict' ? 'error' : 'active');
        }
      } else if (payload.type === 'agy') {
        handleAgyEvent(payload.data);
      } else if (payload.type === 'stderr' && payload.text) {
        const key = payload.seq ? `stderr_${payload.seq}` : `stderr_${Date.now()}`;
        runner.upsertRunnerLog(key, `⚠️ ${payload.text}`, 'error');
      } else if (payload.type === 'raw' && payload.text) {
        const key = payload.seq ? `raw_${payload.seq}` : `raw_${Date.now()}`;
        runner.upsertRunnerLog(key, payload.text, 'done');
      } else if (payload.type === 'error' && payload.error) {
        runner.noticeMessage = payload.error;
        const key = payload.seq ? `proc_err_${payload.seq}` : `proc_err_${Date.now()}`;
        runner.upsertRunnerLog(key, `❌ ${payload.error}`, 'error');
      } else if (payload.type === 'done') {
        runner.receivedDone = true;
        if (payload.reusedWorker) runner.reusedWarmWorker = true;
        if (typeof payload.activeSubagentHandle === 'string') {
          updateTabMetaInMemory({ activeSubagentHandle: payload.activeSubagentHandle });
        }
        if (!runner.isSubagent && payload.tokenBreakdown) {
          updateTabMetaInMemory({
            contextTokens: Number(payload.contextTokens) || payload.tokenBreakdown.contextTokens || 0,
            tokenBreakdown: payload.tokenBreakdown,
          });
        } else if (runner.isSubagent && runner.subagentMeta) {
          updateSubagentSessionInMemory(runner.subagentMeta.handle, {
            ...(payload.subagentSessionId ? { sessionId: payload.subagentSessionId } : {}),
            ...(payload.tokenBreakdown
              ? {
                  contextTokens: Number(payload.contextTokens) || payload.tokenBreakdown.contextTokens || 0,
                  tokenBreakdown: payload.tokenBreakdown,
                }
              : {}),
          });
        }
        if (!runner.isSubagent && payload.sessionId) {
          updateTabMetaInMemory({ sessionId: payload.sessionId });
        }
        if (payload.stoppedByUser) {
          runner.stoppedFlag = true;
          runner.upsertRunnerLog('stopped', '⏹ Đã dừng tiến trình theo yêu cầu người dùng.', 'error');
        } else if (payload.code !== 0 && payload.code !== null && !runner.fullMarkdown.trim() && !runner.noticeMessage) {
          runner.noticeMessage = `Tiến trình agy kết thúc với mã thoát ${payload.code}. Mở nhật ký bên trên để xem chi tiết.`;
        }
      }
    };

    const abortForReconnect = (reason) => {
      if (runner.receivedDone || runner.userStopped) return;
      if (runner.streamAbort) {
        runner.abortReason = reason || 'reconnect';
        try {
          runner.streamAbort.abort();
        } catch {}
      }
      if (runner.wakeWaitResolver) {
        const resolveWake = runner.wakeWaitResolver;
        runner.wakeWaitResolver = null;
        resolveWake();
      }
    };

    const waitForWakeOrTimeout = (ms) =>
      new Promise((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(t);
          if (runner.wakeWaitResolver === finish) runner.wakeWaitResolver = null;
          resolve();
        };
        const t = setTimeout(finish, ms);
        runner.wakeWaitResolver = finish;
      });

    const onAppWakeUp = async () => {
      if (document.visibilityState === 'hidden') return;
      acquireScreenWakeLock();
      if (runner.dirtyWhileHidden && runner.isViewingThisTab()) {
        flushMarkdownNow(!runner.receivedDone);
      }
      if (runner.receivedDone || runner.userStopped) return;

      if (runner.wakeWaitResolver) {
        const resolveWake = runner.wakeWaitResolver;
        runner.wakeWaitResolver = null;
        resolveWake();
      }

      if (runner.statusProbeInFlight) return;
      runner.statusProbeInFlight = true;
      try {
        const stRes = await fetch(`/api/turn/status?tabId=${encodeURIComponent(tabId)}`, { cache: 'no-store' });
        if (stRes.ok) {
          const stData = await stRes.json();
          if (stData && stData.slots) renderSlotChip(stData.slots);
          if (Array.isArray(stData.runningTabIds)) {
            state.runningTabIds = new Set(stData.runningTabIds);
            for (const localTid of state.tabRunners.keys()) state.runningTabIds.add(localTid);
            renderTabBar();
          }
          if (stData && stData.hasTurn && stData.turn) {
            if (!runner.turnId) runner.turnId = stData.turn.turnId;
            if (stData.turn.turnId === runner.turnId) {
              const idleMs = Date.now() - runner.lastActivityAt;
              const serverAhead = Number(stData.turn.lastSeq || 0) > runner.lastSeq;
              if (
                (stData.turn.completed && !runner.receivedDone && idleMs > 500) ||
                (serverAhead && idleMs > 1200) ||
                idleMs > 14000
              ) {
                abortForReconnect('stale_on_wakeup');
              }
            }
          }
        }
      } catch {
        // ignore
      } finally {
        runner.statusProbeInFlight = false;
      }
    };

    document.addEventListener('visibilitychange', onAppWakeUp);
    window.addEventListener('pageshow', onAppWakeUp);
    window.addEventListener('focus', onAppWakeUp);
    window.addEventListener('online', onAppWakeUp);

    const watchdogInterval = setInterval(() => {
      if (document.visibilityState === 'visible' && Date.now() - runner.lastActivityAt > 15000) {
        onAppWakeUp();
      }
    }, 7000);

    let usedInitialPost = false;
    let visibleRetryCount = 0;
    const MAX_VISIBLE_RETRIES = 10;

    try {
      if (!isNewPrompt) {
        runner.upsertRunnerLog('bg_resume', '🔄 Đã kết nối lại tiến trình đang chạy ngầm trên server', 'done');
      }

      while (!runner.receivedDone && !runner.userStopped) {
        const abortCtrl = new AbortController();
        runner.streamAbort = abortCtrl;
        runner.abortReason = '';

        try {
          let response;
          if (isNewPrompt && !usedInitialPost) {
            usedInitialPost = true;
            response = await fetch('/api/chat', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(requestBody),
              signal: abortCtrl.signal,
            });

            if (!response.ok) {
              let errText = `Lỗi HTTP ${response.status}`;
              try {
                const errJson = await response.json();
                if (errJson && errJson.error) errText = errJson.error;
              } catch {}
              runner.noticeMessage = errText;
              runner.upsertRunnerLog('http_err', `❌ ${errText}`, 'error');
              break;
            }
            syncTabMessagesFromServer(tabId, { allowWhileRunning: true });
          } else {
            if (!runner.turnId) {
              const stRes = await fetch(`/api/turn/status?tabId=${encodeURIComponent(tabId)}`, {
                cache: 'no-store',
                signal: abortCtrl.signal,
              });
              if (stRes.ok) {
                const stData = await stRes.json();
                if (stData && stData.hasTurn && stData.turn) {
                  runner.turnId = stData.turn.turnId;
                }
              }
            }

            if (!runner.turnId) {
              runner.noticeMessage = 'Không tìm thấy phiên chạy ngầm trên server để đồng bộ lại.';
              runner.upsertRunnerLog('missing_turn', `⚠️ ${runner.noticeMessage}`, 'error');
              break;
            }

            const streamUrl = `/api/turn/stream?turnId=${encodeURIComponent(runner.turnId)}&since=${runner.lastSeq}`;
            response = await fetch(streamUrl, {
              method: 'GET',
              cache: 'no-store',
              signal: abortCtrl.signal,
            });

            if (response.status === 404) {
              runner.noticeMessage = 'Phiên chạy ngầm không còn trên server.';
              runner.upsertRunnerLog('reconnect_404', `⚠️ ${runner.noticeMessage}`, 'error');
              break;
            }
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
          }

          visibleRetryCount = 0;
          runner.lastActivityAt = Date.now();
          await readSseFrames(response, handleSsePayload, () => {
            runner.lastActivityAt = Date.now();
          });

          if (runner.receivedDone || runner.userStopped) break;
        } catch {
          if (runner.userStopped) {
            runner.stoppedFlag = true;
            if (!runner.localOnlyAborted) {
              runner.upsertRunnerLog('aborted', '⏹ Đã dừng tiến trình theo yêu cầu người dùng.', 'error');
            }
            break;
          }
          if (runner.abortReason === 'stale_on_wakeup') continue;
        }

        if (runner.receivedDone || runner.userStopped) break;

        if (document.visibilityState === 'hidden') {
          await waitForWakeOrTimeout(15000);
          continue;
        }

        visibleRetryCount += 1;
        if (visibleRetryCount > MAX_VISIBLE_RETRIES) {
          runner.noticeMessage = 'Mất kết nối tới server Pocket AGY. Hãy kiểm tra Termux / node server.js.';
          runner.upsertRunnerLog('net_err', `❌ ${runner.noticeMessage}`, 'error');
          break;
        }

        runner.phaseLabel = `Đang đồng bộ lại luồng ngầm (lần ${visibleRetryCount})...`;
        if (runner.isViewingThisTab()) {
          runner.domUi.setLivePhase(runner.currentPhase === 'writing' ? 'writing' : 'thinking', runner.phaseLabel);
        }
        const delayMs = Math.min(400 * Math.pow(1.5, visibleRetryCount - 1), 3000);
        await waitForWakeOrTimeout(delayMs);
      }
    } finally {
      clearInterval(watchdogInterval);
      document.removeEventListener('visibilitychange', onAppWakeUp);
      window.removeEventListener('pageshow', onAppWakeUp);
      window.removeEventListener('focus', onAppWakeUp);
      window.removeEventListener('online', onAppWakeUp);

      if (runner.renderTimer !== null) {
        clearTimeout(runner.renderTimer);
        runner.renderTimer = null;
      }

      state.tabRunners.delete(tabId);
      state.runningTabIds.delete(tabId);
      renderTabBar();

      if (!runner.localOnlyAborted) {
        const turnSeconds = Math.max(0, (Date.now() - runner.startedAt) / 1000);
        const metaParts = [];
        if (runner.subagentMeta) metaParts.push(`@${runner.subagentMeta.handle}`);
        if (turnSeconds > 0) metaParts.push(`${turnSeconds.toFixed(1)}s`);
        if (runner.latestTurnContextTokens > 0) {
          metaParts.push(`${runner.latestTurnContextTokens.toLocaleString('vi-VN')} ctx tokens`);
        }
        if (runner.reusedWarmWorker) metaParts.push('⚡ Warm');
        if (runner.stoppedFlag) metaParts.push('Đã dừng');
        const metaSummary = metaParts.join(' · ');

        finalizeLogSummary();

        const assistantRecord = {
          role: 'assistant',
          text: runner.fullMarkdown,
          logs: runner.getLogsArray().map((x) => ({ text: x.text, statusClass: x.statusClass })),
          notice: runner.noticeMessage,
          meta: metaSummary,
          subagent: runner.subagentMeta || null,
        };

        const cachedMsgs = state.messagesByTab.get(tabId) || [];
        cachedMsgs.push(assistantRecord);
        setCachedTabMessages(tabId, cachedMsgs);

        if (runner.isViewingThisTab()) {
          runner.domUi.stopLiveStatus();
          if (runner.subagentMeta) runner.domUi.setSubagentBadge(runner.subagentMeta);
          runner.domUi.renderText(runner.fullMarkdown, false);
          runner.domUi.setNotice(runner.noticeMessage);
          runner.domUi.setMeta(metaSummary);
          scrollToBottom(false);
        } else {
          runner.detachDom();
        }
      }

      syncHeaderSummary();
      syncComposerActionState();
      if (!runner.localOnlyAborted) {
        syncTabMessagesFromServer(tabId);
      }
    }
  }

    return { executeTurnStreamForTab };
  };
})(typeof window !== 'undefined' ? window : globalThis);
