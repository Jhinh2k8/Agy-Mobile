// Copyright (c) 2026 Jhinh2k8 (Pocket AGY). Non-Commercial Use Only.
'use strict';

const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { writeJsonAtomic, readJsonSafeSync } = require('./storage');
const { normalizeWorkspacePath, workspacesOverlap } = require('./agent-coord');
const { getModelTier } = require('./model-tier');

const MAX_SAVED_RUNS = 20;

function makeId(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
}

function recomputeRunStatus(run) {
  if (!run || !Array.isArray(run.tasks) || run.tasks.length === 0) {
    if (run) run.status = 'done';
    return 'done';
  }
  let hasRunning = false;
  let hasQueued = false;
  let hasError = false;
  let hasStopped = false;
  let hasDone = false;

  for (const t of run.tasks) {
    if (t.status === 'running') hasRunning = true;
    else if (t.status === 'queued') hasQueued = true;
    else if (t.status === 'error' || t.status === 'interrupted') hasError = true;
    else if (t.status === 'stopped') hasStopped = true;
    else if (t.status === 'done') hasDone = true;
  }

  if (hasRunning) {
    run.status = 'running';
    run.finishedAt = null;
  } else if (hasQueued) {
    run.status = 'queued';
    run.finishedAt = null;
  } else {
    if (hasError) run.status = 'partial_error';
    else if (hasStopped && !hasDone) run.status = 'stopped';
    else run.status = 'done';
    if (!run.finishedAt) run.finishedAt = Date.now();
  }
  return run.status;
}

function createOrchestratorEngine({
  execRegistry,
  tabsStore,
  subagentsStore,
  agentCoord,
  startChatTurn,
  stopSingleTurn,
  dataDir,
}) {
  const stateFile = path.join(dataDir, 'orchestrator-state.json');
  const bus = new EventEmitter();
  bus.setMaxListeners(64);

  const taskByTurnId = new Map(); // turnId -> { run, task }
  let runs = [];
  let draining = false;
  let drainAgain = false;
  let saveTimer = null;

  function loadInitialState() {
    const saved = readJsonSafeSync(stateFile, { runs: [] });
    const list = saved && Array.isArray(saved.runs) ? saved.runs : [];
    const now = Date.now();
    let changed = false;
    runs = list.slice(0, MAX_SAVED_RUNS).map((run) => {
      const tasks = Array.isArray(run.tasks) ? run.tasks : [];
      for (const t of tasks) {
        if (t && (t.status === 'running' || t.status === 'queued')) {
          t.status = 'interrupted';
          t.queuedReason = '';
          if (!t.finishedAt) t.finishedAt = now;
          changed = true;
        }
      }
      const nextRun = { ...run, tasks };
      recomputeRunStatus(nextRun);
      return nextRun;
    });
    if (changed) scheduleSave();
  }

  function scheduleSave() {
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      writeJsonAtomic(stateFile, { runs: runs.slice(0, MAX_SAVED_RUNS) }).catch(() => {});
    }, 120);
    if (typeof saveTimer.unref === 'function') saveTimer.unref();
  }

  function notify(kind = 'state', extra = {}) {
    bus.emit('change', { kind, ...extra });
  }

  function subscribe(fn) {
    if (typeof fn !== 'function') return () => {};
    bus.on('change', fn);
    return () => bus.off('change', fn);
  }

  function findTaskAndRun({ runId = '', taskId = '', turnId = '' } = {}) {
    if (turnId && taskByTurnId.has(turnId)) {
      return taskByTurnId.get(turnId);
    }
    for (const run of runs) {
      if (runId && run.id !== runId) continue;
      for (const task of run.tasks || []) {
        if (taskId && task.id === taskId) return { run, task };
        if (turnId && task.turnId === turnId) return { run, task };
      }
    }
    return null;
  }

  function resolveTaskEffectiveTier(task) {
    if (task && task.subagentHandle && subagentsStore && typeof subagentsStore.findSubagent === 'function') {
      const sa = subagentsStore.findSubagent(task.subagentHandle);
      if (sa) {
        const effectiveModel = sa.model && sa.model !== 'Auto' ? sa.model : (task.model || 'Auto');
        const effectiveEffort = sa.effort && sa.effort !== 'Default' ? sa.effort : (task.effort || 'Default');
        return getModelTier(effectiveModel, effectiveEffort);
      }
    }
    return getModelTier(task && task.model, task && task.effort);
  }

  function pickTabForTask(taskSpec, normCwd, claimedTabIds) {
    const requestedTabId = typeof taskSpec.tabId === 'string' ? taskSpec.tabId.trim() : '';
    if (requestedTabId) {
      const existing = tabsStore.getTabMeta(requestedTabId);
      if (existing && workspacesOverlap(existing.cwd, normCwd)) {
        return { tabStrategy: 'existing_tab', tabId: existing.id };
      }
    }

    const handle = String(taskSpec.subagentHandle || '').trim().replace(/^@+/, '');
    if (taskSpec.reuseSubagentTab !== false && handle) {
      const idxSnap = tabsStore.getIndexSnapshot();
      const candidates = (idxSnap.tabs || []).filter(
        (t) =>
          t.activeSubagentHandle === handle &&
          workspacesOverlap(t.cwd, normCwd) &&
          (!claimedTabIds || !claimedTabIds.has(t.id))
      );
      if (candidates.length > 0) {
        const idle = candidates.find((t) => !execRegistry.isTabBusy(t.id));
        const chosen = idle || candidates.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
        return { tabStrategy: 'reuse_subagent', tabId: chosen.id };
      }
    }

    return { tabStrategy: 'new_tab', tabId: '' };
  }

  async function dispatchRun({ goal = '', cwd = '', tasks = [] } = {}) {
    if (!Array.isArray(tasks) || tasks.length === 0) {
      throw Object.assign(new Error('Danh sách tasks không được để trống.'), { statusCode: 400 });
    }
    const normCwd = normalizeWorkspacePath(cwd);
    const now = Date.now();
    const runId = makeId('run');
    const cleanGoal = String(goal || '').trim().slice(0, 500) || String(tasks[0].title || tasks[0].prompt || 'Orchestrator Run').slice(0, 140);

    const builtTasks = [];
    const claimedTabIds = new Set();
    for (let i = 0; i < tasks.length; i += 1) {
      const spec = tasks[i] && typeof tasks[i] === 'object' ? tasks[i] : {};
      const prompt = String(spec.prompt || '').trim();
      if (!prompt) {
        throw Object.assign(new Error(`Task #${i + 1} thiếu nội dung prompt.`), { statusCode: 400 });
      }
      const subagentHandle = String(spec.subagentHandle || '').trim().replace(/^@+/, '');
      const title =
        String(spec.title || '').trim().slice(0, 160) ||
        (subagentHandle ? `[@${subagentHandle}] ${prompt.slice(0, 60)}` : prompt.slice(0, 80));
      const files = Array.isArray(spec.files)
        ? spec.files.map((f) => String(f || '').trim()).filter(Boolean).slice(0, 25)
        : [];
      const model = String(spec.model || '').trim() || 'Auto';
      const mode = String(spec.mode || '').trim() || 'auto';
      const effort = String(spec.effort || '').trim() || 'Default';

      const picked = pickTabForTask({ ...spec, subagentHandle }, normCwd, claimedTabIds);
      let tabId = picked.tabId;
      if (picked.tabStrategy === 'new_tab') {
        const created = await tabsStore.createTab({
          title,
          cwd: normCwd,
          model,
          mode,
          effort,
          activeSubagentHandle: subagentHandle,
          activate: false,
          titleLocked: Boolean(spec.title),
        });
        tabId = created.tab.id;
      }
      if (tabId) claimedTabIds.add(tabId);

      builtTasks.push({
        id: makeId('task'),
        index: i,
        title,
        subagentHandle,
        prompt,
        files,
        tabStrategy: picked.tabStrategy,
        tabId,
        turnId: '',
        model,
        mode,
        effort,
        status: 'queued',
        queuedReason: '',
        createdAt: now,
        startedAt: null,
        finishedAt: null,
        lastStepText: '',
        editedFiles: [],
        toolCount: 0,
        resultPreview: '',
        error: '',
      });
    }

    const run = {
      id: runId,
      goal: cleanGoal,
      cwd: normCwd,
      createdAt: now,
      updatedAt: now,
      finishedAt: null,
      status: 'queued',
      tasks: builtTasks,
    };

    runs.unshift(run);
    if (runs.length > MAX_SAVED_RUNS) runs.length = MAX_SAVED_RUNS;
    recomputeRunStatus(run);
    scheduleSave();
    notify('dispatch', { cwd: normCwd, runId });

    await drainQueue();

    return {
      ok: true,
      run,
      state: getState({ cwd: normCwd }),
      tabsIndex: {
        ...tabsStore.getIndexSnapshot(),
        ...execRegistry.runtimeSnapshot(),
      },
    };
  }

  function buildTaskPromptForChat(task) {
    let body = task.prompt;
    const filesNote =
      Array.isArray(task.files) && task.files.length > 0
        ? `[Phân vùng file từ Orchestrator: ${task.files.join(', ')}]\n`
        : '';

    if (task.subagentHandle) {
      const mentionPrefix = `@${task.subagentHandle}`;
      const trimmed = body.trimStart();
      if (trimmed.toLowerCase().startsWith(mentionPrefix.toLowerCase())) {
        const rest = trimmed.slice(mentionPrefix.length).trimStart();
        body = `${mentionPrefix} ${filesNote}${rest}`;
      } else {
        body = `${mentionPrefix} ${filesNote}${body}`;
      }
    } else if (filesNote) {
      body = `${filesNote}${body}`;
    }
    return body;
  }

  async function drainQueue() {
    if (draining) {
      drainAgain = true;
      return;
    }
    draining = true;
    try {
      do {
        drainAgain = false;
        const fifoRuns = runs.slice().reverse();
        const fullTiers = new Set();
        let anyChanged = false;

        outerLoop: for (const run of fifoRuns) {
          for (const task of run.tasks || []) {
            if (task.status !== 'queued') continue;

            if (execRegistry.isTabBusy(task.tabId)) {
              if (task.queuedReason !== 'Chờ tab hoàn tất') {
                task.queuedReason = 'Chờ tab hoàn tất';
                anyChanged = true;
              }
              continue;
            }

            const taskTier = resolveTaskEffectiveTier(task);
            if (fullTiers.has(taskTier)) {
              if (task.queuedReason !== 'Chờ slot trống') {
                task.queuedReason = 'Chờ slot trống';
                anyChanged = true;
              }
              continue;
            }

            if (Array.isArray(task.files) && task.files.length > 0) {
              agentCoord.syncAgentIntent({
                tabId: task.tabId,
                cwd: run.cwd,
                plan: task.title,
                files: task.files,
                kind: 'orchestrator_claim',
              });
            }

            const promptForChat = buildTaskPromptForChat(task);
            const res = await startChatTurn({
              tabId: task.tabId,
              cwd: run.cwd,
              prompt: promptForChat,
              model: task.model,
              mode: task.mode,
              effort: task.effort,
              ...(task.subagentHandle ? { subagentHandle: task.subagentHandle } : {}),
            });

            if (!res.ok) {
              if (res.statusCode === 409) {
                const code = res.extra && res.extra.code;
                if (code === 'tab_busy') {
                  if (task.queuedReason !== 'Chờ tab hoàn tất') {
                    task.queuedReason = 'Chờ tab hoàn tất';
                    anyChanged = true;
                  }
                  continue;
                }
                if (code === 'low_memory_pressure') {
                  if (task.queuedReason !== 'Chờ RAM trống') {
                    task.queuedReason = 'Chờ RAM trống';
                    anyChanged = true;
                  }
                  break outerLoop;
                }
                if (code === 'max_concurrent_turns') {
                  fullTiers.add('heavy');
                  fullTiers.add('light');
                } else {
                  fullTiers.add((res.extra && res.extra.tier) || taskTier);
                }
                if (task.queuedReason !== 'Chờ slot trống') {
                  task.queuedReason = 'Chờ slot trống';
                  anyChanged = true;
                }
                continue;
              }
              task.status = 'error';
              task.error = res.error || 'Không thể khởi chạy task.';
              task.queuedReason = '';
              task.finishedAt = Date.now();
              run.updatedAt = Date.now();
              recomputeRunStatus(run);
              anyChanged = true;
              continue;
            }

            task.status = 'running';
            task.turnId = res.turnRecord.turnId;
            task.startedAt = res.turnRecord.startedAt || Date.now();
            task.queuedReason = '';
            task.error = '';
            taskByTurnId.set(task.turnId, { run, task });

            if (Array.isArray(task.files) && task.files.length > 0) {
              agentCoord.syncAgentIntent({
                tabId: task.tabId,
                turnId: task.turnId,
                cwd: run.cwd,
                plan: task.title,
                files: task.files,
                kind: 'orchestrator_claim',
              });
            }

            run.updatedAt = Date.now();
            recomputeRunStatus(run);
            anyChanged = true;
          }
        }

        if (anyChanged) {
          scheduleSave();
          notify('queue_drained');
        }
      } while (drainAgain);
    } finally {
      draining = false;
    }
  }

  function onTurnProgress(turnRecord, payload) {
    if (!turnRecord) return;
    const hit = findTaskAndRun({ turnId: turnRecord.turnId });
    if (!hit) return;
    const { run, task } = hit;

    task.toolCount = (turnRecord.acc && turnRecord.acc.toolCount) || 0;
    const md = turnRecord.acc && turnRecord.acc.fullMarkdown ? turnRecord.acc.fullMarkdown.trim() : '';
    if (md) {
      task.resultPreview = md.length > 400 ? `…${md.slice(-399)}` : md;
    }

    if (payload && payload.type === 'error') {
      task.lastStepText = `❌ ${String(payload.error || '').slice(0, 180)}`;
    } else if (
      payload &&
      payload.type === 'agy' &&
      payload.data &&
      payload.data.event === 'step_update' &&
      payload.data.step_update
    ) {
      const su = payload.data.step_update;
      if (su.step_type === 'tool') {
        const tName = su.tool_name || (su.tool_info && su.tool_info.name) || 'tool';
        const stepState = su.state || su.step_state || '';
        const prefix = stepState === 'ERROR' ? '❌' : stepState === 'DONE' ? '✅' : '⏳';
        task.lastStepText = `${prefix} [${tName}]`;
      } else if (su.step_type === 'thought') {
        task.lastStepText = '🧠 Đang suy nghĩ...';
      } else if (su.step_type === 'agent_response') {
        task.lastStepText = '✍️ Đang phản hồi...';
      }
    }

    const editedFiles = typeof agentCoord.getPeerEditedFiles === 'function'
      ? agentCoord.getPeerEditedFiles(task.turnId, run.cwd)
      : null;
    if (Array.isArray(editedFiles)) {
      task.editedFiles = editedFiles;
    }
    if (task.lastStepText) {
      agentCoord.updatePeerProgress(task.turnId, task.lastStepText);
    }

    run.updatedAt = Date.now();
    notify('progress', { cwd: run.cwd, runId: run.id, taskId: task.id });
  }

  function onTurnCompleted(turnRecord) {
    if (!turnRecord) return;
    const hit = findTaskAndRun({ turnId: turnRecord.turnId });
    if (hit) {
      const { run, task } = hit;
      taskByTurnId.delete(turnRecord.turnId);

      const md = turnRecord.acc && turnRecord.acc.fullMarkdown ? turnRecord.acc.fullMarkdown.trim() : '';
      const notice = turnRecord.acc && turnRecord.acc.noticeMessage ? String(turnRecord.acc.noticeMessage) : '';
      task.toolCount = (turnRecord.acc && turnRecord.acc.toolCount) || task.toolCount || 0;
      if (md) {
        task.resultPreview = md.length > 400 ? `…${md.slice(-399)}` : md;
      }

      if (turnRecord.stoppedByUser) {
        task.status = 'stopped';
      } else if (notice && !md) {
        task.status = 'error';
        task.error = notice.slice(0, 400);
      } else {
        task.status = 'done';
      }
      task.finishedAt = turnRecord.finishedAt || Date.now();
      task.queuedReason = '';
      run.updatedAt = Date.now();
      recomputeRunStatus(run);
      scheduleSave();
      notify('completed', { cwd: run.cwd, runId: run.id, taskId: task.id });
    }

    drainQueue().catch(() => {});
  }

  function stopTask({ runId = '', taskId = '', tabId = '', all = false, cwd = '' } = {}) {
    const normCwd = cwd ? normalizeWorkspacePath(cwd) : '';
    let stoppedCount = 0;

    for (const run of runs) {
      if (runId && run.id !== runId) continue;
      if (all && normCwd && !workspacesOverlap(normCwd, run.cwd)) continue;
      let runTouched = false;

      for (const task of run.tasks || []) {
        if (taskId && task.id !== taskId) continue;
        if (tabId && task.tabId !== tabId) continue;
        if (!all && !runId && !taskId && !tabId) continue;

        if (task.status === 'queued') {
          task.status = 'stopped';
          task.queuedReason = '';
          task.finishedAt = Date.now();
          stoppedCount += 1;
          runTouched = true;
        } else if (task.status === 'running') {
          const turn =
            (task.turnId && execRegistry.turnById(task.turnId)) ||
            execRegistry.runningTurn(task.tabId);
          if (turn && !turn.completed && typeof stopSingleTurn === 'function') {
            stopSingleTurn(turn, 'orchestrator_stop');
          }
          task.status = 'stopped';
          task.queuedReason = '';
          task.finishedAt = Date.now();
          if (task.turnId) taskByTurnId.delete(task.turnId);
          stoppedCount += 1;
          runTouched = true;
        }
      }

      if (runTouched) {
        run.updatedAt = Date.now();
        recomputeRunStatus(run);
      }
    }

    if (stoppedCount > 0) {
      scheduleSave();
      notify('stopped', { cwd: normCwd, stoppedCount });
    }
    return { ok: true, stoppedCount, state: getState({ cwd: normCwd }) };
  }

  async function retryTask({ runId = '', taskId = '' } = {}) {
    const hit = findTaskAndRun({ runId, taskId });
    if (!hit) {
      throw Object.assign(new Error('Không tìm thấy task cần chạy lại.'), { statusCode: 404 });
    }
    const { run, task } = hit;
    if (task.status === 'running' || task.status === 'queued') {
      throw Object.assign(new Error('Task đang chạy hoặc đang chờ hàng đợi.'), { statusCode: 409 });
    }
    task.status = 'queued';
    task.error = '';
    task.queuedReason = '';
    task.startedAt = null;
    task.finishedAt = null;
    task.turnId = '';
    run.updatedAt = Date.now();
    recomputeRunStatus(run);
    scheduleSave();
    notify('retry', { cwd: run.cwd, runId: run.id, taskId: task.id });

    await drainQueue();
    return { ok: true, task, state: getState({ cwd: run.cwd }) };
  }

  async function followupTab({ tabId = '', prompt = '', subagentHandle = '', cwd = '' } = {}) {
    const cleanTabId = String(tabId || '').trim();
    const cleanPrompt = String(prompt || '').trim();
    if (!cleanTabId || !cleanPrompt) {
      throw Object.assign(new Error('Thiếu tabId hoặc nội dung prompt tiếp nối.'), { statusCode: 400 });
    }
    const tabMeta = tabsStore.getTabMeta(cleanTabId);
    if (!tabMeta) {
      throw Object.assign(new Error('Không tìm thấy Tab yêu cầu.'), { statusCode: 404 });
    }
    const handle = String(subagentHandle || tabMeta.activeSubagentHandle || '').trim().replace(/^@+/, '');
    return dispatchRun({
      goal: `Follow-up: ${cleanPrompt.slice(0, 90)}`,
      cwd: cwd || tabMeta.cwd,
      tasks: [
        {
          title: handle ? `[@${handle}] ${cleanPrompt.slice(0, 60)}` : cleanPrompt.slice(0, 80),
          tabId: cleanTabId,
          subagentHandle: handle,
          prompt: cleanPrompt,
          model: tabMeta.model || 'Auto',
          mode: tabMeta.mode || 'auto',
          effort: tabMeta.effort || 'Default',
        },
      ],
    });
  }

  function clearCompletedRuns({ cwd = '', clearRuns = true, clearBoard = false } = {}) {
    const normCwd = cwd ? normalizeWorkspacePath(cwd) : '';
    if (clearRuns !== false) {
      runs = runs.filter((r) => {
        if (normCwd && !workspacesOverlap(normCwd, r.cwd)) return true;
        return r.status === 'running' || r.status === 'queued';
      });
      scheduleSave();
    }
    if (clearBoard) {
      agentCoord.clearBoardMessages(normCwd);
    }
    notify('cleared', { cwd: normCwd });
    return { ok: true, state: getState({ cwd: normCwd }) };
  }

  function getState({ cwd = '' } = {}) {
    const normCwd = cwd ? normalizeWorkspacePath(cwd) : normalizeWorkspacePath(process.cwd());
    const coord = agentCoord.getStatusSnapshot({ cwd: normCwd, markRead: false });
    const filteredRuns = cwd
      ? runs.filter((r) => workspacesOverlap(normCwd, r.cwd))
      : runs.slice();

    const idxSnap = tabsStore.getIndexSnapshot();
    const workspaceTabs = (idxSnap.tabs || [])
      .filter((t) => workspacesOverlap(normCwd, t.cwd))
      .map((t) => ({
        id: t.id,
        title: t.title || t.id,
        activeSubagentHandle: t.activeSubagentHandle || '',
        model: t.model || 'Auto',
        mode: t.mode || 'auto',
        busy: execRegistry.isTabBusy(t.id),
        updatedAt: t.updatedAt || 0,
      }));

    return {
      ok: true,
      cwd: normCwd,
      slots: {
        ...execRegistry.slotSnapshot(),
        runningTabIds: execRegistry.runningTabIds(),
        maxTotalSlots: execRegistry.maxTotalSlots,
      },
      runs: filteredRuns,
      coord,
      workspaceTabs,
    };
  }

  loadInitialState();

  return {
    dispatchRun,
    drainQueue,
    onTurnProgress,
    onTurnCompleted,
    stopTask,
    retryTask,
    followupTab,
    clearCompletedRuns,
    getState,
    subscribe,
  };
}

module.exports = { createOrchestratorEngine };
