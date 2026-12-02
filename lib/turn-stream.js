'use strict';

module.exports = function createTurnStream(ctx) {
  const {
    isShuttingDown, SSE_HEARTBEAT_MS, MAX_TURN_BUFFER_BYTES, execRegistry,
    tabsStore, quickNotify, taskNotify, agentCoord,
    extractContextUsageFromStep, readLatestUsageFromTranscriptSync,
    quotaTracker, freeTgpt, isTestMockMode, repoBenchmark,
    onTurnProgress, onTurnCompleted,
  } = ctx;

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

  if (
    payload.type !== 'done' &&
    (
      payload.type === 'error' ||
      (payload.type === 'agy' && payload.data && (payload.data.event === 'step_update' || payload.data.event === 'result'))
    ) &&
    typeof onTurnProgress === 'function'
  ) {
    try {
      onTurnProgress(turnRecord, payload);
    } catch {
      // ignore orchestrator progress callback error
    }
  }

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
    if (typeof onTurnCompleted === 'function') {
      try {
        onTurnCompleted(turnRecord);
      } catch {
        // ignore orchestrator completion callback error
      }
    }
    turnRecord.persistencePromise = persistCompletedTurnToTab(turnRecord);
    Promise.resolve(turnRecord.persistencePromise).finally(() => {
      const evTimer = setTimeout(() => {
        if (turnRecord.subscribers.size === 0) {
          turnRecord.events = [];
          turnRecord.bufferedBytes = 0;
        }
      }, 45000);
      if (typeof evTimer.unref === 'function') evTimer.unref();
    });
    if (
      !isShuttingDown() &&
      !turnRecord.skipSaveOnReset &&
      !(typeof isTestMockMode === 'function' && isTestMockMode()) &&
      repoBenchmark &&
      typeof repoBenchmark.recordTurnSample === 'function'
    ) {
      try {
        const acc = turnRecord.acc || {};
        const tb = acc.tokenBreakdown || {};
        repoBenchmark.recordTurnSample({
          elapsedMs: Math.max(0, (turnRecord.finishedAt || Date.now()) - (turnRecord.startedAt || Date.now())),
          toolCount: Array.isArray(acc.logsOrder) ? acc.logsOrder.length : 0,
          inputTokens: Number(tb.inputTokens) || 0,
          outputTokens: Number(tb.outputTokens) || 0,
          cacheReadTokens: Number(tb.cacheReadTokens) || 0,
          thinkingTokens: Number(tb.thinkingTokens) || 0,
          contextTokens: Number(acc.contextTokens) || 0,
          model: turnRecord.model || '',
          effort: turnRecord.effort || '',
        });
      } catch {
        // ignore passive benchmark error
      }
    }
    execRegistry.pruneFinished();
    if (
      !isShuttingDown() &&
      !turnRecord.skipSaveOnReset &&
      quotaTracker &&
      typeof quotaTracker.refreshQuota === 'function' &&
      !(typeof isTestMockMode === 'function' && isTestMockMode()) &&
      !(freeTgpt && typeof freeTgpt.isFreeModel === 'function' && freeTgpt.isFreeModel(turnRecord.model))
    ) {
      quotaTracker.refreshQuota({ reason: 'turn_done' }).catch(() => {});
    }

    for (const sub of Array.from(turnRecord.subscribers)) {
      removeTurnSubscriber(turnRecord, sub);
      if (!sub.res.writableEnded && !sub.res.destroyed) {
        sub.res.end();
      }
    }

    if (!isShuttingDown() && !turnRecord.stoppedByUser && !turnRecord.skipSaveOnReset) {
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

  return {
    initSseStream,
    removeTurnSubscriber,
    extractSessionIdFromPayload,
    summarizeToolParamsServer,
    upsertServerLog,
    accumulateTurnStateOnServer,
    persistCompletedTurnToTab,
    emitTurnEvent,
    subscribeToTurn,
  };
};
