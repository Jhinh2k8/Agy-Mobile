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
      setCachedTabMessages,
      switchTab,
      executeTurnStreamForTab,
      resolveSubagentTag,
    } = ctx;

    let refreshTimer = null;
    let isRefreshing = false;
    let draftWorkers = [
      { subagentHandle: '', prompt: '' },
      { subagentHandle: '', prompt: '' },
    ];

    function stopAutoRefresh() {
      if (refreshTimer) {
        clearInterval(refreshTimer);
        refreshTimer = null;
      }
    }

    function startAutoRefresh() {
      stopAutoRefresh();
      refreshTimer = setInterval(() => {
        if (!document.hidden && els.orchestratorModalBackdrop.classList.contains('open')) {
          refreshOrchestratorBoard();
        }
      }, 2500);
    }

    function setOrchestratorModalOpen(open) {
      els.orchestratorModalBackdrop.classList.toggle('open', open);
      els.orchestratorModalBackdrop.setAttribute('aria-hidden', String(!open));
      if (open) {
        toggleSettings(false);
        els.tokenPopover.classList.remove('open');
        if (els.orchCwdLabel) {
          els.orchCwdLabel.textContent = `📁 ${state.cwd || '/root/pocket-agy'}`;
        }
        renderDraftWorkers();
        refreshOrchestratorBoard();
        startAutoRefresh();
      } else {
        stopAutoRefresh();
      }
    }

    function renderDraftWorkers() {
      const container = els.orchWorkersDraftList;
      if (!container) return;
      container.innerHTML = '';

      const subagents = Array.isArray(state.subagents) ? state.subagents : [];

      draftWorkers.forEach((row, idx) => {
        const wrap = document.createElement('div');
        wrap.className = 'inline-row';
        wrap.style.marginBottom = '8px';
        wrap.style.gap = '6px';
        wrap.style.alignItems = 'center';

        const saSelect = document.createElement('select');
        saSelect.className = 'input-control';
        saSelect.style.width = '135px';
        saSelect.style.flexShrink = '0';
        saSelect.style.minHeight = '36px';
        saSelect.style.padding = '4px 6px';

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

        const promptInput = document.createElement('input');
        promptInput.type = 'text';
        promptInput.className = 'input-control';
        promptInput.placeholder = `Nhiệm vụ cho Worker #${idx + 1}...`;
        promptInput.value = row.prompt || '';
        promptInput.style.minHeight = '36px';
        promptInput.style.padding = '6px 10px';
        promptInput.addEventListener('input', () => {
          row.prompt = promptInput.value;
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

        wrap.appendChild(saSelect);
        wrap.appendChild(promptInput);
        wrap.appendChild(delBtn);
        container.appendChild(wrap);
      });
    }

    function addDraftWorkerRow() {
      if (draftWorkers.length >= 8) {
        showToast('Tối đa 8 worker trong 1 lần fan-out');
        return;
      }
      draftWorkers.push({ subagentHandle: '', prompt: '' });
      renderDraftWorkers();
    }

    async function launchParallelWorkers() {
      const jobs = draftWorkers
        .map((w, idx) => ({
          idx,
          subagentHandle: (w.subagentHandle || '').trim(),
          prompt: (w.prompt || '').trim(),
        }))
        .filter((j) => j.prompt.length > 0);

      if (jobs.length === 0) {
        showToast('Hãy nhập ít nhất 1 nhiệm vụ để chạy song song');
        return;
      }

      els.orchLaunchBtn.disabled = true;
      const prevText = els.orchLaunchBtn.textContent;
      els.orchLaunchBtn.textContent = `⏳ Đang tạo ${jobs.length} Worker...`;

      const createdRuns = [];
      try {
        for (const job of jobs) {
          const shortTitle = job.prompt.length > 26 ? `${job.prompt.slice(0, 24)}…` : job.prompt;
          const titlePrefix = job.subagentHandle ? `@${job.subagentHandle}` : `W${job.idx + 1}`;
          const tabTitle = `[${titlePrefix}] ${shortTitle}`;

          const res = await fetch('/api/tabs', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              title: tabTitle,
              cwd: state.cwd,
              model: state.model,
              mode: state.mode,
              effort: state.effort,
            }),
          });
          const data = await res.json();
          if (!res.ok || !data.tab || !data.tab.id) {
            throw new Error((data && data.error) || 'Không thể tạo tab worker');
          }
          applyServerTabsIndex(data);

          const tabId = data.tab.id;
          const rawPrompt = job.subagentHandle ? `@${job.subagentHandle} ${job.prompt}` : job.prompt;
          const saObj = job.subagentHandle
            ? (state.subagents || []).find((s) => s.handle === job.subagentHandle)
            : null;
          const subagentMeta = saObj
            ? {
                id: saObj.id,
                handle: saObj.handle,
                name: saObj.name,
                tag: resolveSubagentTag(saObj),
                model: saObj.model && saObj.model !== 'Auto' ? saObj.model : state.model,
              }
            : null;

          setCachedTabMessages(tabId, [
            {
              role: 'user',
              text: job.prompt,
              attachments: [],
              subagent: subagentMeta,
            },
          ]);

          createdRuns.push({
            tabId,
            promptText: job.prompt,
            rawPrompt,
            subagentMeta,
          });
        }

        // Khởi chạy toàn bộ stream song song
        createdRuns.forEach((run) => {
          executeTurnStreamForTab({
            tabId: run.tabId,
            isNewPrompt: true,
            promptText: run.promptText,
            resumeTurnMeta: run.subagentMeta ? { isSubagent: true, subagent: run.subagentMeta } : null,
            requestBody: {
              tabId: run.tabId,
              prompt: run.rawPrompt,
              cwd: state.cwd,
              model: state.model,
              mode: state.mode,
              effort: state.effort,
              sessionId: '',
              attachments: [],
            },
          }).catch(() => {});
        });

        draftWorkers = [
          { subagentHandle: '', prompt: '' },
          { subagentHandle: '', prompt: '' },
        ];
        renderDraftWorkers();
        showToast(`🚀 Đã khởi chạy song song ${createdRuns.length} Worker`);
        setTimeout(() => refreshOrchestratorBoard(), 400);
      } catch (err) {
        showToast(err.message || 'Lỗi khi khởi chạy worker');
      } finally {
        els.orchLaunchBtn.disabled = false;
        els.orchLaunchBtn.textContent = prevText;
      }
    }

    async function stopWorkerTurn(tabId, turnId) {
      if (!tabId) return;
      try {
        await fetch('/api/stop', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ tabId, turnId: turnId || '' }),
        });
        const localRunner = state.tabRunners.get(tabId);
        if (localRunner && typeof localRunner.markUserStopped === 'function') {
          localRunner.markUserStopped();
        }
        showToast('⏹ Đã gửi lệnh dừng Worker');
        setTimeout(() => refreshOrchestratorBoard(), 300);
      } catch {
        showToast('Lỗi khi dừng Worker');
      }
    }

    function renderConflicts(conflicts) {
      const box = els.orchConflictsBox;
      if (!box) return;
      if (!Array.isArray(conflicts) || conflicts.length === 0) {
        box.style.display = 'none';
        box.innerHTML = '';
        return;
      }
      box.style.display = 'block';
      box.innerHTML = '';
      const title = document.createElement('div');
      title.style.fontWeight = '600';
      title.style.marginBottom = '4px';
      title.textContent = `⚠️ Phát hiện ${conflicts.length} cảnh báo xung đột file:`;
      box.appendChild(title);

      for (const c of conflicts.slice(0, 6)) {
        const item = document.createElement('div');
        item.style.fontSize = '12px';
        item.style.opacity = '0.92';
        const files = Array.isArray(c.files) ? c.files.join(', ') : '';
        item.textContent = `• ${c.type || 'conflict'}: ${c.peerLabel || c.tabId || ''} (${files})`;
        box.appendChild(item);
      }
    }

    function renderPeersList(snapshot) {
      const container = els.orchPeersList;
      if (!container) return;
      container.innerHTML = '';

      const activePeers = Array.isArray(snapshot.activePeers) ? snapshot.activePeers : [];
      const recentPeers = Array.isArray(snapshot.recentPeers) ? snapshot.recentPeers : [];
      const seenTabIds = new Set(activePeers.map((p) => p.tabId).filter(Boolean));

      // Gộp thêm các tab đang chạy cục bộ/server chưa kịp vào activePeers (VD: plan/chatbot)
      const extraRunningTabs = (state.tabs || []).filter(
        (t) => t && !seenTabIds.has(t.id) && (state.runningTabIds.has(t.id) || state.tabRunners.has(t.id))
      );

      if (activePeers.length === 0 && extraRunningTabs.length === 0 && recentPeers.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'skin-empty-note';
        empty.textContent = 'Chưa có Worker/Agent nào đang chạy trong workspace này.';
        container.appendChild(empty);
        return;
      }

      const appendPeerCard = (item, statusKind) => {
        const card = document.createElement('div');
        card.className = 'skin-item';
        card.style.marginBottom = '6px';

        const info = document.createElement('div');
        info.className = 'skin-item-info';

        const titleRow = document.createElement('div');
        titleRow.className = 'skin-item-name';
        const badge = statusKind === 'active' ? '🟢 Đang chạy' : '⚪ Vừa xong';
        titleRow.textContent = `${badge} · ${item.agentLabel || item.title || 'Agent'}`;
        info.appendChild(titleRow);

        const metaParts = [];
        if (item.promptSummary) metaParts.push(`"${item.promptSummary}"`);
        if (item.planNote) metaParts.push(`Kế hoạch: ${item.planNote}`);
        const files = Array.from(new Set([...(item.claimedFiles || []), ...(item.editedFiles || [])]));
        if (files.length > 0) metaParts.push(`Files: ${files.slice(0, 4).join(', ')}${files.length > 4 ? '…' : ''}`);

        if (metaParts.length > 0) {
          const desc = document.createElement('div');
          desc.className = 'skin-item-meta';
          desc.textContent = metaParts.join(' · ');
          info.appendChild(desc);
        }

        const actions = document.createElement('div');
        actions.className = 'skin-item-actions';

        if (item.tabId) {
          const openBtn = document.createElement('button');
          openBtn.type = 'button';
          openBtn.className = 'btn-xs';
          openBtn.textContent = '👁️ Mở Tab';
          openBtn.addEventListener('click', () => {
            setOrchestratorModalOpen(false);
            switchTab(item.tabId);
          });
          actions.appendChild(openBtn);
        }

        if (statusKind === 'active' && item.tabId) {
          const stopBtn = document.createElement('button');
          stopBtn.type = 'button';
          stopBtn.className = 'btn-xs danger';
          stopBtn.textContent = '⏹ Dừng';
          stopBtn.addEventListener('click', () => stopWorkerTurn(item.tabId, item.turnId));
          actions.appendChild(stopBtn);
        }

        card.appendChild(info);
        card.appendChild(actions);
        container.appendChild(card);
      };

      activePeers.forEach((p) => appendPeerCard(p, 'active'));
      extraRunningTabs.forEach((t) =>
        appendPeerCard(
          {
            tabId: t.id,
            agentLabel: t.title || 'Tab đang chạy',
            promptSummary: `${t.model || 'Auto'} · ${t.mode || 'auto'}`,
          },
          'active'
        )
      );
      recentPeers.slice(0, 4).forEach((p) => appendPeerCard(p, 'recent'));
    }

    function renderBoardMessages(messages) {
      const container = els.orchBoardMessages;
      if (!container) return;
      container.innerHTML = '';

      if (!Array.isArray(messages) || messages.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'skin-empty-note';
        empty.textContent = 'Bảng tin điều phối trống. Các agent hoặc bạn có thể gửi chỉ thị tại đây.';
        container.appendChild(empty);
        return;
      }

      messages
        .slice()
        .reverse()
        .forEach((m) => {
          const row = document.createElement('div');
          row.className = 'skin-item';
          row.style.marginBottom = '5px';
          row.style.padding = '7px 10px';

          const info = document.createElement('div');
          info.className = 'skin-item-info';

          const head = document.createElement('div');
          head.className = 'skin-item-name';
          head.style.fontSize = '12px';
          const timeStr = m.createdAt ? formatRelativeTime(m.createdAt) : '';
          head.textContent = `💬 ${m.fromAgent || 'Agent'}${timeStr ? ` · ${timeStr}` : ''}`;

          const body = document.createElement('div');
          body.className = 'skin-item-meta';
          body.style.whiteSpace = 'pre-wrap';
          body.textContent = m.text || '';

          info.appendChild(head);
          info.appendChild(body);
          row.appendChild(info);
          container.appendChild(row);
        });
    }

    async function refreshOrchestratorBoard() {
      if (isRefreshing) return;
      isRefreshing = true;
      try {
        const cwd = encodeURIComponent(state.cwd || '/root/pocket-agy');
        const res = await fetch(`/api/coord/status?cwd=${cwd}`);
        const data = await res.json();
        if (!res.ok || !data.ok) return;
        renderConflicts(data.conflicts || []);
        renderPeersList(data);
        renderBoardMessages(data.recentMessages || []);
      } catch {
        // ignore transient poll errors
      } finally {
        isRefreshing = false;
      }
    }

    async function sendBoardDirective() {
      const text = (els.orchMsgInput && els.orchMsgInput.value ? els.orchMsgInput.value : '').trim();
      if (!text) return;
      els.orchSendMsgBtn.disabled = true;
      try {
        const res = await fetch('/api/coord/sync', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            cwd: state.cwd,
            tabId: state.activeTabId || '',
            kind: 'orchestrator',
            message: `[Orchestrator UI] ${text}`,
          }),
        });
        const data = await res.json();
        if (!res.ok) {
          showToast(data.error || 'Không gửi được chỉ thị');
          return;
        }
        els.orchMsgInput.value = '';
        renderConflicts(data.conflicts || []);
        renderPeersList(data);
        renderBoardMessages(data.recentMessages || []);
      } catch {
        showToast('Lỗi kết nối khi gửi chỉ thị');
      } finally {
        els.orchSendMsgBtn.disabled = false;
      }
    }

    return {
      setOrchestratorModalOpen,
      addDraftWorkerRow,
      launchParallelWorkers,
      refreshOrchestratorBoard,
      sendBoardDirective,
    };
  };
})(window);
