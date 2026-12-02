'use strict';

(function (global) {
  global.__POCKET_AGY_MODULES = global.__POCKET_AGY_MODULES || {};
  global.__POCKET_AGY_MODULES.createOrchestrator = function createOrchestrator(ctx) {
    const {
      els,
      state,
      showToast,
      toggleSettings,
      formatRelativeTime,
      applyServerTabsIndex,
      switchTab,
    } = ctx;

    let activeTab = 'dispatch';
    let latestState = null;
    let orchEventSource = null;
    let fallbackTimer = null;
    let reconnectTimer = null;
    let reconnectAttempts = 0;
    let isFetchingState = false;
    let lastWorkspaceTabsSig = '';
    const expandedPreviews = new Set();
    const expandedFollowups = new Set();

    let draftWorkers = [
      { subagentHandle: '', tabChoice: '__auto__', prompt: '', filesText: '' },
      { subagentHandle: '', tabChoice: '__auto__', prompt: '', filesText: '' },
    ];

    function setLiveBadge(mode) {
      const badge = els.orchLiveBadge;
      if (!badge) return;
      badge.className = `orch-live-badge ${mode}`;
      if (mode === 'live') badge.textContent = '● Live SSE';
      else if (mode === 'reconnecting') badge.textContent = '◐ Đang kết nối lại...';
      else badge.textContent = '○ Offline';
    }

    function stopFallbackPoll() {
      if (fallbackTimer) {
        clearInterval(fallbackTimer);
        fallbackTimer = null;
      }
    }

    function startFallbackPoll() {
      if (fallbackTimer) return;
      fallbackTimer = setInterval(() => {
        if (!document.hidden && els.orchestratorModalBackdrop.classList.contains('open')) {
          refreshOrchestratorBoard();
        }
      }, 4000);
    }

    function disconnectOrchestratorStream() {
      if (orchEventSource) {
        try { orchEventSource.close(); } catch {}
        orchEventSource = null;
      }
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      stopFallbackPoll();
      setLiveBadge('offline');
    }

    function connectOrchestratorStream() {
      if (document.hidden || !els.orchestratorModalBackdrop.classList.contains('open')) return;
      if (orchEventSource) {
        try { orchEventSource.close(); } catch {}
        orchEventSource = null;
      }
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }

      const cwdParam = encodeURIComponent(state.cwd || '');
      try {
        const es = new EventSource(`/api/orchestrator/stream?cwd=${cwdParam}`);
        orchEventSource = es;

        es.onopen = () => {
          reconnectAttempts = 0;
          setLiveBadge('live');
          stopFallbackPoll();
        };

        es.onmessage = (event) => {
          try {
            const payload = JSON.parse(event.data || '{}');
            if (payload && payload.type === 'snapshot' && payload.state) {
              applyOrchestratorState(payload.state);
              setLiveBadge('live');
            }
          } catch {}
        };

        es.onerror = () => {
          if (orchEventSource === es) {
            try { es.close(); } catch {}
            orchEventSource = null;
          }
          if (!els.orchestratorModalBackdrop.classList.contains('open') || document.hidden) {
            setLiveBadge('offline');
            return;
          }
          setLiveBadge('reconnecting');
          startFallbackPoll();
          const delay = Math.min(10000, 1500 * Math.pow(2, Math.min(reconnectAttempts, 3)));
          reconnectAttempts += 1;
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            connectOrchestratorStream();
          }, delay);
        };
      } catch {
        setLiveBadge('reconnecting');
        startFallbackPoll();
      }
    }

    document.addEventListener('visibilitychange', () => {
      if (!els.orchestratorModalBackdrop || !els.orchestratorModalBackdrop.classList.contains('open')) return;
      if (document.hidden) disconnectOrchestratorStream();
      else connectOrchestratorStream();
    });

    function switchOrchestratorTab(tabName) {
      const next = ['dispatch', 'monitor', 'board'].includes(tabName) ? tabName : 'dispatch';
      activeTab = next;
      if (els.orchModalTabs) {
        const btns = els.orchModalTabs.querySelectorAll('.ui-tab-btn');
        btns.forEach((b) => {
          b.classList.toggle('active', b.dataset.orchtab === next);
        });
      }
      if (els.orchPaneDispatch) els.orchPaneDispatch.classList.toggle('active', next === 'dispatch');
      if (els.orchPaneMonitor) els.orchPaneMonitor.classList.toggle('active', next === 'monitor');
      if (els.orchPaneBoard) els.orchPaneBoard.classList.toggle('active', next === 'board');
    }

    function setOrchestratorModalOpen(open) {
      els.orchestratorModalBackdrop.classList.toggle('open', open);
      els.orchestratorModalBackdrop.setAttribute('aria-hidden', String(!open));
      if (open) {
        toggleSettings(false);
        if (els.tokenPopover) els.tokenPopover.classList.remove('open');
        if (els.orchCwdLabel) {
          els.orchCwdLabel.textContent = `📁 ${state.cwd || '/root/pocket-agy'}`;
        }
        switchOrchestratorTab(activeTab);
        renderDraftWorkers();
        refreshOrchestratorBoard();
        connectOrchestratorStream();
      } else {
        disconnectOrchestratorStream();
      }
    }

    function buildTabOptions(selectEl, currentChoice) {
      selectEl.textContent = '';

      const autoOpt = document.createElement('option');
      autoOpt.value = '__auto__';
      autoOpt.textContent = '♻️ Tự dùng tab @handle';
      selectEl.appendChild(autoOpt);

      const newOpt = document.createElement('option');
      newOpt.value = '__new__';
      newOpt.textContent = '➕ Tab mới';
      selectEl.appendChild(newOpt);

      const tabs = (latestState && Array.isArray(latestState.workspaceTabs)) ? latestState.workspaceTabs : [];
      for (const t of tabs) {
        if (!t || !t.id) continue;
        const opt = document.createElement('option');
        opt.value = t.id;
        const prefix = t.activeSubagentHandle ? `@${t.activeSubagentHandle} · ` : '';
        const title = t.title || t.id;
        opt.textContent = `${prefix}${title.length > 26 ? `${title.slice(0, 24)}…` : title}`;
        selectEl.appendChild(opt);
      }

      if (currentChoice && Array.from(selectEl.options).some((o) => o.value === currentChoice)) {
        selectEl.value = currentChoice;
      } else {
        selectEl.value = '__auto__';
      }
    }

    function renderDraftWorkers() {
      const container = els.orchWorkersDraftList;
      if (!container) return;
      container.textContent = '';

      const subagents = Array.isArray(state.subagents) ? state.subagents : [];

      draftWorkers.forEach((row, idx) => {
        const card = document.createElement('div');
        card.className = 'orch-draft-card';

        const head = document.createElement('div');
        head.className = 'orch-draft-head';

        const saSelect = document.createElement('select');
        saSelect.className = 'input-control';
        saSelect.style.cssText = 'flex:1; min-width:115px; min-height:34px; padding:4px 6px; font-size:12px;';

        const defOpt = document.createElement('option');
        defOpt.value = '';
        defOpt.textContent = `Worker #${idx + 1}`;
        saSelect.appendChild(defOpt);

        for (const sa of subagents) {
          if (!sa || !sa.handle) continue;
          const opt = document.createElement('option');
          opt.value = sa.handle;
          opt.textContent = `@${sa.handle}`;
          saSelect.appendChild(opt);
        }
        saSelect.value = row.subagentHandle || '';
        saSelect.addEventListener('change', () => {
          row.subagentHandle = saSelect.value;
        });

        const tabSelect = document.createElement('select');
        tabSelect.className = 'input-control orch-draft-tab-select';
        tabSelect.style.cssText = 'flex:1.2; min-width:130px; min-height:34px; padding:4px 6px; font-size:12px;';
        buildTabOptions(tabSelect, row.tabChoice);
        tabSelect.addEventListener('change', () => {
          row.tabChoice = tabSelect.value;
        });

        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'btn-xs';
        delBtn.textContent = '✕';
        delBtn.title = 'Xóa worker này';
        delBtn.disabled = draftWorkers.length <= 1;
        delBtn.addEventListener('click', () => {
          if (draftWorkers.length <= 1) return;
          draftWorkers.splice(idx, 1);
          renderDraftWorkers();
        });

        head.appendChild(saSelect);
        head.appendChild(tabSelect);
        head.appendChild(delBtn);

        const promptArea = document.createElement('textarea');
        promptArea.className = 'orch-draft-textarea';
        promptArea.rows = 2;
        promptArea.placeholder = `Nhiệm vụ cho Worker #${idx + 1}...`;
        promptArea.value = row.prompt || '';
        promptArea.addEventListener('input', () => {
          row.prompt = promptArea.value;
        });

        const filesInput = document.createElement('input');
        filesInput.type = 'text';
        filesInput.className = 'input-control';
        filesInput.placeholder = 'Phạm vi file dự kiến (vd: lib/a.js, public/b.js — tùy chọn)';
        filesInput.value = row.filesText || '';
        filesInput.style.cssText = 'min-height:32px; padding:4px 8px; font-size:12px;';
        filesInput.addEventListener('input', () => {
          row.filesText = filesInput.value;
        });

        card.appendChild(head);
        card.appendChild(promptArea);
        card.appendChild(filesInput);
        container.appendChild(card);
      });
    }

    function refreshDraftTabSelectsOnly() {
      if (!els.orchWorkersDraftList) return;
      const selects = els.orchWorkersDraftList.querySelectorAll('.orch-draft-tab-select');
      selects.forEach((sel, idx) => {
        const row = draftWorkers[idx];
        buildTabOptions(sel, row ? row.tabChoice : '__auto__');
      });
    }

    function addDraftWorkerRow() {
      if (draftWorkers.length >= 8) {
        showToast('Tối đa 8 worker trong 1 lần fan-out');
        return;
      }
      draftWorkers.push({ subagentHandle: '', tabChoice: '__auto__', prompt: '', filesText: '' });
      renderDraftWorkers();
    }

    function applyPresetBeFe() {
      const subs = Array.isArray(state.subagents) ? state.subagents : [];
      const hasW1 = subs.some((s) => s && s.handle === 'worker1');
      const hasW2 = subs.some((s) => s && s.handle === 'worker2');
      draftWorkers = [
        {
          subagentHandle: hasW1 ? 'worker1' : '',
          tabChoice: '__auto__',
          prompt: 'Phụ trách Backend & API: kiểm tra/cập nhật logic xử lý, giữ nguyên API contract và chạy kiểm tra cú pháp.',
          filesText: 'server.js, lib/',
        },
        {
          subagentHandle: hasW2 ? 'worker2' : '',
          tabChoice: '__auto__',
          prompt: 'Phụ trách Frontend UI/UX: cập nhật giao diện, CSS và nối dây sự kiện khớp API contract.',
          filesText: 'public/index.html, public/app.js',
        },
      ];
      switchOrchestratorTab('dispatch');
      renderDraftWorkers();
    }

    async function launchParallelWorkers() {
      const reuseDefault = els.orchReuseTabToggle ? Boolean(els.orchReuseTabToggle.checked) : true;
      const tasks = draftWorkers
        .map((w, idx) => {
          const prompt = (w.prompt || '').trim();
          if (!prompt) return null;
          const files = (w.filesText || '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
          const subagentHandle = (w.subagentHandle || '').trim();
          const tabChoice = w.tabChoice || '__auto__';
          const shortTitle = prompt.length > 28 ? `${prompt.slice(0, 26)}…` : prompt;
          const prefix = subagentHandle ? `@${subagentHandle}` : `W${idx + 1}`;
          const subagents = Array.isArray(state.subagents) ? state.subagents : [];
          const matchedSa = subagentHandle ? subagents.find((s) => s && s.handle === subagentHandle) : null;
          const item = {
            title: `[${prefix}] ${shortTitle}`,
            subagentHandle,
            prompt,
            files,
            model: subagentHandle ? ((matchedSa && matchedSa.model) || '') : state.model,
            mode: state.mode,
            effort: subagentHandle ? ((matchedSa && matchedSa.effort) || '') : state.effort,
          };
          if (tabChoice === '__auto__') {
            item.reuseSubagentTab = reuseDefault;
          } else if (tabChoice === '__new__') {
            item.reuseSubagentTab = false;
          } else {
            item.tabId = tabChoice;
            item.reuseSubagentTab = false;
          }
          return item;
        })
        .filter(Boolean);

      if (tasks.length === 0) {
        showToast('Hãy nhập ít nhất 1 nhiệm vụ để khởi chạy');
        return;
      }

      const goal = els.orchGoalInput ? els.orchGoalInput.value.trim() : '';
      els.orchLaunchBtn.disabled = true;
      const prevText = els.orchLaunchBtn.textContent;
      els.orchLaunchBtn.textContent = `⏳ Đang khởi chạy ${tasks.length} Worker...`;

      try {
        const res = await fetch('/api/orchestrator/dispatch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ goal, cwd: state.cwd, tasks }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) {
          throw new Error((data && data.error) || 'Không thể khởi chạy Orchestrator');
        }
        if (data.tabsIndex && typeof applyServerTabsIndex === 'function') {
          applyServerTabsIndex(data.tabsIndex);
        }
        if (els.orchGoalInput) els.orchGoalInput.value = '';
        draftWorkers = [
          { subagentHandle: '', tabChoice: '__auto__', prompt: '', filesText: '' },
          { subagentHandle: '', tabChoice: '__auto__', prompt: '', filesText: '' },
        ];
        renderDraftWorkers();
        if (data.state) applyOrchestratorState(data.state);
        switchOrchestratorTab('monitor');
        showToast(`🚀 Đã giao ${tasks.length} task cho Orchestrator`);
      } catch (err) {
        showToast(err.message || 'Lỗi khi khởi chạy worker');
      } finally {
        els.orchLaunchBtn.disabled = false;
        els.orchLaunchBtn.textContent = prevText;
      }
    }

    async function stopTasks(payload, successMsg) {
      try {
        const res = await fetch('/api/orchestrator/stop', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) throw new Error((data && data.error) || 'Không thể dừng');
        if (data.state) applyOrchestratorState(data.state);
        showToast(successMsg || `⏹ Đã dừng ${data.stoppedCount || 0} task`);
      } catch (err) {
        showToast(err.message || 'Lỗi khi dừng Worker');
      }
    }

    function stopAllRuns() {
      return stopTasks({ cwd: state.cwd, all: true }, '⏹ Đã gửi lệnh dừng toàn bộ Worker');
    }

    async function retryTask(runId, taskId) {
      if (!runId || !taskId) return;
      try {
        const res = await fetch('/api/orchestrator/retry', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ runId, taskId }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) throw new Error((data && data.error) || 'Không thể chạy lại task');
        if (data.state) applyOrchestratorState(data.state);
        showToast('🔄 Đã xếp hàng chạy lại task');
      } catch (err) {
        showToast(err.message || 'Lỗi khi chạy lại task');
      }
    }

    async function sendTaskFollowup(tabId, subagentHandle, prompt) {
      const text = (prompt || '').trim();
      if (!tabId || !text) return;
      try {
        const res = await fetch('/api/orchestrator/followup', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ tabId, prompt: text, subagentHandle: subagentHandle || '', cwd: state.cwd }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) throw new Error((data && data.error) || 'Không thể gửi lệnh tiếp nối');
        if (data.tabsIndex && typeof applyServerTabsIndex === 'function') {
          applyServerTabsIndex(data.tabsIndex);
        }
        if (data.state) applyOrchestratorState(data.state);
        expandedFollowups.delete(tabId);
        showToast('💬 Đã gửi chỉ thị tiếp nối');
      } catch (err) {
        showToast(err.message || 'Lỗi khi gửi lệnh tiếp nối');
      }
    }

    async function clearFinishedRuns() {
      try {
        const res = await fetch('/api/orchestrator/clear', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ cwd: state.cwd, clearRuns: true }),
        });
        const data = await res.json().catch(() => ({}));
        if (data.state) applyOrchestratorState(data.state);
        showToast('🧹 Đã xóa lịch sử các đợt chạy đã xong');
      } catch {
        showToast('Không thể xóa lịch sử run');
      }
    }

    async function clearBoardMessages() {
      try {
        const res = await fetch('/api/orchestrator/clear', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ cwd: state.cwd, clearBoard: true }),
        });
        const data = await res.json().catch(() => ({}));
        if (data.state) applyOrchestratorState(data.state);
        showToast('🧹 Đã xóa bảng tin');
      } catch {
        showToast('Không thể xóa bảng tin');
      }
    }

    function formatDuration(startedAt, finishedAt) {
      if (!startedAt) return '';
      const end = finishedAt || Date.now();
      const sec = Math.max(0, Math.floor((end - startedAt) / 1000));
      if (sec < 60) return `${sec}s`;
      const m = Math.floor(sec / 60);
      const s = sec % 60;
      return `${m}m ${String(s).padStart(2, '0')}s`;
    }

    function renderConflicts(conflicts) {
      const box = els.orchConflictsBox;
      if (!box) return;
      const list = Array.isArray(conflicts) ? conflicts : [];
      if (list.length === 0) {
        box.style.display = 'none';
        box.textContent = '';
        return;
      }
      box.style.display = 'block';
      box.textContent = '';

      const title = document.createElement('div');
      title.style.cssText = 'font-weight:700; margin-bottom:4px;';
      title.textContent = `⚠️ Cảnh báo Xung đột / Đọc-Ghi chéo (${list.length})`;
      box.appendChild(title);

      for (const c of list) {
        const line = document.createElement('div');
        line.style.marginTop = '2px';
        const peer = c.peerAgent || 'Agent';
        const other = c.otherAgent ? ` ↔ ${c.otherAgent}` : '';
        line.textContent = `• [${c.kind || 'conflict'}] ${c.file || '(file)'} — ${peer}${other}`;
        box.appendChild(line);
      }
    }

    function createFileChipsRow(files) {
      const list = Array.isArray(files) ? files.filter(Boolean) : [];
      if (list.length === 0) return null;
      const row = document.createElement('div');
      row.style.marginTop = '4px';
      for (const f of list.slice(0, 6)) {
        const chip = document.createElement('span');
        chip.className = 'orch-file-chip';
        chip.textContent = f;
        row.appendChild(chip);
      }
      if (list.length > 6) {
        const more = document.createElement('span');
        more.className = 'orch-file-chip';
        more.textContent = `+${list.length - 6}`;
        row.appendChild(more);
      }
      return row;
    }

    function renderRunsList(runs) {
      const container = els.orchRunsList;
      if (!container) return;
      container.textContent = '';

      const list = Array.isArray(runs) ? runs : [];
      if (list.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'skin-item-meta';
        empty.textContent = 'Chưa có đợt chạy Orchestrator nào.';
        container.appendChild(empty);
        return;
      }

      for (const run of list) {
        const runCard = document.createElement('div');
        runCard.className = 'orch-run-card';

        const tasks = Array.isArray(run.tasks) ? run.tasks : [];
        const doneCount = tasks.filter((t) => t.status === 'done').length;

        const runHead = document.createElement('div');
        runHead.className = 'inline-row';
        runHead.style.cssText = 'justify-content:space-between; align-items:center; gap:6px; flex-wrap:wrap;';

        const runTitle = document.createElement('div');
        runTitle.style.cssText = 'font-size:12.5px; font-weight:700; color:#e2e8f0; min-width:0;';
        runTitle.textContent = run.goal ? `🎯 ${run.goal}` : `📦 Run ${run.id}`;

        const runMeta = document.createElement('div');
        runMeta.style.cssText = 'display:flex; align-items:center; gap:6px; flex-shrink:0;';

        const progBadge = document.createElement('span');
        progBadge.className = 'orch-slot-pill';
        progBadge.textContent = `${doneCount}/${tasks.length} task`;

        const runStatusPill = document.createElement('span');
        const statusCls = run.status === 'partial_error' ? 'error' : (run.status || 'queued');
        runStatusPill.className = `orch-status-pill ${statusCls}`;
        runStatusPill.textContent = run.status || 'queued';

        runMeta.appendChild(progBadge);
        runMeta.appendChild(runStatusPill);
        runHead.appendChild(runTitle);
        runHead.appendChild(runMeta);
        runCard.appendChild(runHead);

        for (const task of tasks) {
          const tCard = document.createElement('div');
          tCard.className = 'orch-task-card';

          const tHead = document.createElement('div');
          tHead.className = 'inline-row';
          tHead.style.cssText = 'justify-content:space-between; align-items:center; gap:6px; flex-wrap:wrap;';

          const tTitle = document.createElement('div');
          tTitle.style.cssText = 'font-size:12px; font-weight:600; color:#f1f5f9;';
          tTitle.textContent = task.title || `Task #${(task.index || 0) + 1}`;

          const tRight = document.createElement('div');
          tRight.style.cssText = 'display:flex; align-items:center; gap:5px; flex-shrink:0;';

          const dur = formatDuration(task.startedAt, task.finishedAt);
          if (dur) {
            const durEl = document.createElement('span');
            durEl.className = 'skin-item-meta';
            durEl.textContent = dur;
            tRight.appendChild(durEl);
          }

          const tPill = document.createElement('span');
          tPill.className = `orch-status-pill ${task.status || 'queued'}`;
          tPill.textContent = task.status || 'queued';
          tRight.appendChild(tPill);

          tHead.appendChild(tTitle);
          tHead.appendChild(tRight);
          tCard.appendChild(tHead);

          if (task.queuedReason && task.status === 'queued') {
            const qEl = document.createElement('div');
            qEl.className = 'skin-item-meta';
            qEl.style.marginTop = '3px';
            qEl.textContent = `⏳ ${task.queuedReason}`;
            tCard.appendChild(qEl);
          }

          if (task.lastStepText) {
            const stepEl = document.createElement('div');
            stepEl.className = 'skin-item-meta';
            stepEl.style.marginTop = '3px';
            stepEl.textContent = `🔧 ${task.lastStepText}${task.toolCount ? ` (${task.toolCount} tools)` : ''}`;
            tCard.appendChild(stepEl);
          }

          if (task.error) {
            const errEl = document.createElement('div');
            errEl.style.cssText = 'font-size:11.5px; color:#fca5a5; margin-top:3px;';
            errEl.textContent = `❌ ${task.error}`;
            tCard.appendChild(errEl);
          }

          const mergedFiles = [...new Set([...(task.editedFiles || []), ...(task.files || [])])];
          const filesRow = createFileChipsRow(mergedFiles);
          if (filesRow) tCard.appendChild(filesRow);

          if (task.resultPreview) {
            const isExp = expandedPreviews.has(task.id);
            const prevBox = document.createElement('div');
            prevBox.className = 'orch-preview-box';
            const text = task.resultPreview;
            prevBox.textContent = isExp || text.length <= 160 ? text : `${text.slice(0, 158)}…`;
            tCard.appendChild(prevBox);

            if (text.length > 160) {
              const togglePrevBtn = document.createElement('button');
              togglePrevBtn.type = 'button';
              togglePrevBtn.className = 'btn-xs';
              togglePrevBtn.style.marginTop = '4px';
              togglePrevBtn.textContent = isExp ? 'Thu gọn' : 'Xem thêm';
              togglePrevBtn.addEventListener('click', () => {
                if (expandedPreviews.has(task.id)) expandedPreviews.delete(task.id);
                else expandedPreviews.add(task.id);
                renderRunsList(latestState && latestState.runs);
              });
              tCard.appendChild(togglePrevBtn);
            }
          }

          const actions = document.createElement('div');
          actions.className = 'inline-row';
          actions.style.cssText = 'gap:5px; margin-top:6px; flex-wrap:wrap;';

          if (task.tabId) {
            const viewBtn = document.createElement('button');
            viewBtn.type = 'button';
            viewBtn.className = 'btn-xs';
            viewBtn.textContent = '👁️ Mở Tab';
            viewBtn.addEventListener('click', () => {
              setOrchestratorModalOpen(false);
              switchTab(task.tabId);
            });
            actions.appendChild(viewBtn);
          }

          if (task.status === 'queued' || task.status === 'running') {
            const stopBtn = document.createElement('button');
            stopBtn.type = 'button';
            stopBtn.className = 'btn-xs danger';
            stopBtn.textContent = '⏹ Dừng';
            stopBtn.addEventListener('click', () => stopTasks({ runId: run.id, taskId: task.id }, '⏹ Đã dừng task'));
            actions.appendChild(stopBtn);
          }

          if (task.status === 'error' || task.status === 'stopped' || task.status === 'interrupted') {
            const retryBtn = document.createElement('button');
            retryBtn.type = 'button';
            retryBtn.className = 'btn-xs';
            retryBtn.textContent = '🔄 Chạy lại';
            retryBtn.addEventListener('click', () => retryTask(run.id, task.id));
            actions.appendChild(retryBtn);
          }

          if (task.tabId && task.status !== 'queued' && task.status !== 'running') {
            const fBtn = document.createElement('button');
            fBtn.type = 'button';
            fBtn.className = 'btn-xs';
            fBtn.textContent = '💬 Gửi tiếp';
            fBtn.addEventListener('click', () => {
              if (expandedFollowups.has(task.tabId)) expandedFollowups.delete(task.tabId);
              else expandedFollowups.add(task.tabId);
              renderRunsList(latestState && latestState.runs);
            });
            actions.appendChild(fBtn);
          }

          tCard.appendChild(actions);

          if (task.tabId && expandedFollowups.has(task.tabId)) {
            const fRow = document.createElement('div');
            fRow.className = 'orch-followup-row';

            const fInput = document.createElement('input');
            fInput.type = 'text';
            fInput.className = 'input-control';
            fInput.placeholder = 'Nhập chỉ thị tiếp nối cho tab này...';
            fInput.style.cssText = 'min-height:32px; padding:4px 8px; font-size:12px;';

            const fSend = document.createElement('button');
            fSend.type = 'button';
            fSend.className = 'btn-xs primary';
            fSend.textContent = 'Gửi';
            fSend.style.flexShrink = '0';

            const submitFollowup = () => sendTaskFollowup(task.tabId, task.subagentHandle, fInput.value);
            fSend.addEventListener('click', submitFollowup);
            fInput.addEventListener('keydown', (e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                submitFollowup();
              }
            });

            fRow.appendChild(fInput);
            fRow.appendChild(fSend);
            tCard.appendChild(fRow);
          }

          runCard.appendChild(tCard);
        }

        container.appendChild(runCard);
      }
    }

    function renderPeersList(peers, runs) {
      const container = els.orchPeersList;
      if (!container) return;
      container.textContent = '';

      const runTabIds = new Set();
      for (const r of Array.isArray(runs) ? runs : []) {
        for (const t of Array.isArray(r.tasks) ? r.tasks : []) {
          if (t && t.tabId && (t.status === 'running' || t.status === 'queued')) {
            runTabIds.add(t.tabId);
          }
        }
      }

      const externalPeers = (Array.isArray(peers) ? peers : []).filter((p) => p && !runTabIds.has(p.tabId));
      if (externalPeers.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'skin-item-meta';
        empty.textContent = 'Không có Agent độc lập nào khác đang chạy ngoài Run.';
        container.appendChild(empty);
        return;
      }

      for (const p of externalPeers) {
        const card = document.createElement('div');
        card.className = 'orch-task-card';

        const top = document.createElement('div');
        top.className = 'inline-row';
        top.style.cssText = 'justify-content:space-between; align-items:center; gap:6px;';

        const name = document.createElement('div');
        name.style.cssText = 'font-weight:600; font-size:12px;';
        name.textContent = `${p.agentLabel || 'Agent'} (${p.tabId || ''})`;

        const btns = document.createElement('div');
        btns.style.cssText = 'display:flex; gap:5px;';

        if (p.tabId) {
          const openBtn = document.createElement('button');
          openBtn.type = 'button';
          openBtn.className = 'btn-xs';
          openBtn.textContent = '👁️ Mở Tab';
          openBtn.addEventListener('click', () => {
            setOrchestratorModalOpen(false);
            switchTab(p.tabId);
          });
          btns.appendChild(openBtn);

          const stopBtn = document.createElement('button');
          stopBtn.type = 'button';
          stopBtn.className = 'btn-xs danger';
          stopBtn.textContent = '⏹ Dừng';
          stopBtn.addEventListener('click', () => stopTasks({ tabId: p.tabId }, '⏹ Đã dừng Agent'));
          btns.appendChild(stopBtn);
        }

        top.appendChild(name);
        top.appendChild(btns);
        card.appendChild(top);

        if (p.lastStepText || p.promptSummary) {
          const desc = document.createElement('div');
          desc.className = 'skin-item-meta';
          desc.style.marginTop = '3px';
          desc.textContent = p.lastStepText ? `🔧 ${p.lastStepText}` : p.promptSummary;
          card.appendChild(desc);
        }

        const filesRow = createFileChipsRow(p.editedFiles);
        if (filesRow) card.appendChild(filesRow);

        container.appendChild(card);
      }
    }

    function syncMsgTargetSelect(workspaceTabs, activePeers) {
      const sel = els.orchMsgTargetSelect;
      if (!sel) return;
      const prev = sel.value || '*';
      sel.textContent = '';

      const allOpt = document.createElement('option');
      allOpt.value = '*';
      allOpt.textContent = '📢 Tất cả Agent (*)';
      sel.appendChild(allOpt);

      const seen = new Set();
      for (const p of Array.isArray(activePeers) ? activePeers : []) {
        if (!p || !p.tabId || seen.has(p.tabId)) continue;
        seen.add(p.tabId);
        const opt = document.createElement('option');
        opt.value = p.tabId;
        opt.textContent = `🟢 ${p.agentLabel || p.tabId}`;
        sel.appendChild(opt);
      }

      for (const t of Array.isArray(workspaceTabs) ? workspaceTabs : []) {
        if (!t || !t.id || seen.has(t.id)) continue;
        seen.add(t.id);
        const opt = document.createElement('option');
        opt.value = t.id;
        const prefix = t.activeSubagentHandle ? `@${t.activeSubagentHandle} · ` : '';
        opt.textContent = `${prefix}${t.title || t.id}`;
        sel.appendChild(opt);
      }

      if (Array.from(sel.options).some((o) => o.value === prev)) {
        sel.value = prev;
      } else {
        sel.value = '*';
      }
    }

    function renderBoardMessages(messages) {
      const box = els.orchBoardMessages;
      if (!box) return;
      box.textContent = '';

      const list = Array.isArray(messages) ? messages : [];
      if (list.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'skin-item-meta';
        empty.textContent = 'Chưa có tin nhắn điều phối nào trong workspace.';
        box.appendChild(empty);
        return;
      }

      for (const m of list.slice(-30)) {
        const item = document.createElement('div');
        item.className = 'orch-board-item';

        const meta = document.createElement('div');
        meta.className = 'inline-row';
        meta.style.cssText = 'justify-content:space-between; align-items:center; gap:6px; margin-bottom:3px;';

        const left = document.createElement('div');
        left.style.cssText = 'display:flex; align-items:center; gap:5px; flex-wrap:wrap;';

        const badge = document.createElement('span');
        const kind = m.kind || 'message';
        const pillCls = kind === 'conflict' ? 'error' : (kind === 'done_note' ? 'done' : 'running');
        badge.className = `orch-status-pill ${pillCls}`;
        badge.textContent = kind;

        const who = document.createElement('span');
        who.style.cssText = 'font-weight:600; color:#e2e8f0;';
        const target = m.toTabId && m.toTabId !== '*' ? ` → ${m.toTabId}` : ' → *';
        who.textContent = `[#${m.seq || '?'}] ${m.fromAgent || 'Agent'}${target}`;

        left.appendChild(badge);
        left.appendChild(who);

        const timeEl = document.createElement('span');
        timeEl.className = 'skin-item-meta';
        timeEl.textContent = m.createdAt ? formatRelativeTime(m.createdAt) : '';

        meta.appendChild(left);
        meta.appendChild(timeEl);

        const body = document.createElement('div');
        body.style.cssText = 'color:#cbd5e1; white-space:pre-wrap; word-break:break-word;';
        body.textContent = m.text || '';

        item.appendChild(meta);
        item.appendChild(body);

        const filesRow = createFileChipsRow(m.files);
        if (filesRow) item.appendChild(filesRow);

        box.appendChild(item);
      }
      box.scrollTop = box.scrollHeight;
    }

    function applyOrchestratorState(data) {
      if (!data || !data.ok) return;
      latestState = data;

      if (els.orchCwdLabel) {
        els.orchCwdLabel.textContent = `📁 ${data.cwd || state.cwd || '/root/pocket-agy'}`;
      }

      if (els.orchSlotsSummary && data.slots) {
        const h = data.slots.heavy || { used: 0, max: 2 };
        const l = data.slots.light || { used: 0, max: 6 };
        els.orchSlotsSummary.textContent = `🔥 ${h.used}/${h.max} · 🍃 ${l.used}/${l.max}`;
      }

      const runs = Array.isArray(data.runs) ? data.runs : [];
      const coord = data.coord || {};
      if (els.orchStatsStrip) {
        let running = 0;
        let queued = 0;
        let done = 0;
        for (const r of runs) {
          for (const t of Array.isArray(r.tasks) ? r.tasks : []) {
            if (t.status === 'running') running += 1;
            else if (t.status === 'queued') queued += 1;
            else if (t.status === 'done') done += 1;
          }
        }
        const conflictCount = Array.isArray(coord.conflicts) ? coord.conflicts.length : 0;
        els.orchStatsStrip.textContent = `${running} chạy · ${queued} chờ · ${done} xong${conflictCount ? ` · ⚠️ ${conflictCount}` : ''}`;
      }

      const tabsSig = (Array.isArray(data.workspaceTabs) ? data.workspaceTabs : [])
        .map((t) => `${t.id}:${t.activeSubagentHandle || ''}`)
        .join('|');
      if (tabsSig !== lastWorkspaceTabsSig) {
        lastWorkspaceTabsSig = tabsSig;
        refreshDraftTabSelectsOnly();
      }

      renderConflicts(coord.conflicts);
      renderRunsList(runs);
      renderPeersList(coord.activePeers, runs);
      syncMsgTargetSelect(data.workspaceTabs, coord.activePeers);
      renderBoardMessages(coord.recentMessages);
    }

    async function refreshOrchestratorBoard() {
      if (isFetchingState) return;
      isFetchingState = true;
      try {
        const res = await fetch(`/api/orchestrator/state?cwd=${encodeURIComponent(state.cwd || '')}`, {
          cache: 'no-store',
        });
        if (!res.ok) return;
        const data = await res.json();
        applyOrchestratorState(data);
      } catch {
        // Bỏ qua lỗi mạng tạm thời
      } finally {
        isFetchingState = false;
      }
    }

    async function sendBoardDirective() {
      const text = els.orchMsgInput ? els.orchMsgInput.value.trim() : '';
      if (!text) return;
      const toTabId = els.orchMsgTargetSelect ? (els.orchMsgTargetSelect.value || '*') : '*';
      try {
        const res = await fetch('/api/coord/sync', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            cwd: state.cwd,
            fromAgent: '👤 Orchestrator',
            toTabId,
            kind: 'message',
            text,
          }),
        });
        if (res.ok) {
          els.orchMsgInput.value = '';
          showToast('📨 Đã gửi chỉ thị lên bảng tin');
          refreshOrchestratorBoard();
        }
      } catch {
        showToast('Không thể gửi tin nhắn điều phối');
      }
    }

    return {
      setOrchestratorModalOpen,
      switchOrchestratorTab,
      addDraftWorkerRow,
      applyPresetBeFe,
      launchParallelWorkers,
      refreshOrchestratorBoard,
      stopAllRuns,
      clearFinishedRuns,
      clearBoardMessages,
      sendBoardDirective,
    };
  };
})(window);
