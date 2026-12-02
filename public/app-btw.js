'use strict';

(function (global) {
  global.__POCKET_AGY_MODULES = global.__POCKET_AGY_MODULES || {};
  global.__POCKET_AGY_MODULES.createBtw = function createBtw(ctx) {
    const {
      els, state, renderMarkdownSafe, formatElapsedSeconds,
      readSseFrames, isActiveTabStreaming, parseClientBtwCommand, getTabBtwState,
      isActiveTabBtwStreaming, showToast, getCurrentTabMeta, updateTokenDisplay,
      renderSlotChip, syncComposerActionState, toggleSettings, renderQuickPrompts,
      hideSlashMenu, autoResizeTextarea,
    } = ctx;

  // ===== HỘP NỔI HỎI NHANH BÊN LỀ (/BTW) =====
  function autoResizeBtwTextarea() {
    const ta = els.btwPromptInput;
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = Math.min(ta.scrollHeight, 96) + 'px';
  }

  function syncBtwOverlayControls() {
    const streamingBtw = isActiveTabBtwStreaming();
    const curTabId = state.activeTabId;
    const st = curTabId ? getTabBtwState(curTabId) : null;
    const hasHistory = Boolean(st && st.items.length > 0);

    els.clearBtwHistoryBtn.style.display = hasHistory && !streamingBtw ? '' : 'none';
    els.btwLiveParallelBadge.classList.toggle('visible', isActiveTabStreaming());

    if (streamingBtw) {
      els.btwSendOrStopBtn.className = 'action-btn stop';
      els.btwSendOrStopBtn.textContent = 'Dừng';
      els.btwSendOrStopBtn.disabled = false;
    } else {
      els.btwSendOrStopBtn.className = 'action-btn btw';
      els.btwSendOrStopBtn.textContent = 'Hỏi';
      els.btwSendOrStopBtn.disabled = !els.btwPromptInput.value.trim();
    }
  }

  async function ensureBtwHistoryLoaded(tabId) {
    const tid = tabId || state.activeTabId;
    if (!tid) return;
    const st = getTabBtwState(tid);
    if (st.loaded) return;
    try {
      const res = await fetch(`/api/btw?tabId=${encodeURIComponent(tid)}`, { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      if (data && Array.isArray(data.items)) {
        st.items = data.items;
        st.loaded = true;
      }
      if (data && data.slots) renderSlotChip(data.slots);
    } catch {
      // ignore offline
    }
  }

  let lastRenderedBtwSig = '';
  let liveBtwCard = null;

  function buildBtwQaCard(entry, isLive = false) {
    const card = document.createElement('div');
    card.className = 'btw-qa-card' + (isLive ? ' streaming' : '');

    const qRow = document.createElement('div');
    qRow.className = 'btw-q-row';
    const qTag = document.createElement('span');
    qTag.className = 'btw-q-tag';
    qTag.textContent = '/btw';
    const qText = document.createElement('span');
    qText.textContent = entry.question || '';
    qRow.appendChild(qTag);
    qRow.appendChild(qText);
    card.appendChild(qRow);

    if (isLive && entry.liveHint) {
      const stepEl = document.createElement('div');
      stepEl.className = 'btw-live-step';
      stepEl.textContent = entry.liveHint;
      card.appendChild(stepEl);
    }

    if (entry.answer || isLive) {
      const ansEl = document.createElement('div');
      ansEl.className = 'btw-a-body md-body';
      if (entry.answer) {
        ansEl.innerHTML = renderMarkdownSafe(entry.answer) + (isLive ? '<span class="typing-cursor"></span>' : '');
      } else if (isLive) {
        ansEl.innerHTML =
          '<span style="color:#94a3b8;font-size:13px;">Đang suy nghĩ câu trả lời bên lề...</span><span class="typing-cursor"></span>';
      }
      card.appendChild(ansEl);
    }

    if (entry.error) {
      const errEl = document.createElement('div');
      errEl.className = 'btw-a-error';
      errEl.textContent = '⚠️ ' + entry.error;
      card.appendChild(errEl);
    }

    if (!isLive) {
      const foot = document.createElement('div');
      foot.className = 'btw-qa-footer';
      const metaBits = [];
      if (entry.elapsedMs > 0) metaBits.push(formatElapsedSeconds(entry.elapsedMs));
      metaBits.push(entry.tier === 'heavy' ? '🔥 mạnh' : '🍃 nhẹ');
      if (entry.whileMainBusy) metaBits.push('⚡ hỏi lúc đang code');
      if (entry.stoppedByUser) metaBits.push('đã dừng');
      metaBits.push('0 ctx');

      const metaSpan = document.createElement('span');
      metaSpan.textContent = metaBits.join(' · ');
      foot.appendChild(metaSpan);

      if (entry.answer) {
        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'btw-copy-ans-btn';
        copyBtn.dataset.answer = entry.answer;
        copyBtn.textContent = '📋 Chép';
        foot.appendChild(copyBtn);
      }
      card.appendChild(foot);
    }

    return card;
  }

  function updateLiveBtwCard(card, entry) {
    let stepEl = card.querySelector('.btw-live-step');
    if (entry.liveHint) {
      if (!stepEl) {
        stepEl = document.createElement('div');
        stepEl.className = 'btw-live-step';
        const qRow = card.querySelector('.btw-q-row');
        if (qRow && qRow.nextSibling) card.insertBefore(stepEl, qRow.nextSibling);
        else card.appendChild(stepEl);
      }
      stepEl.textContent = entry.liveHint;
    } else if (stepEl) {
      stepEl.remove();
    }

    let ansEl = card.querySelector('.btw-a-body');
    if (!ansEl) {
      ansEl = document.createElement('div');
      ansEl.className = 'btw-a-body md-body';
      card.appendChild(ansEl);
    }
    if (entry.answer) {
      ansEl.innerHTML = renderMarkdownSafe(entry.answer) + '<span class="typing-cursor"></span>';
    } else {
      ansEl.innerHTML =
        '<span style="color:#94a3b8;font-size:13px;">Đang suy nghĩ câu trả lời bên lề...</span><span class="typing-cursor"></span>';
    }

    let errEl = card.querySelector('.btw-a-error');
    if (entry.error) {
      if (!errEl) {
        errEl = document.createElement('div');
        errEl.className = 'btw-a-error';
        card.appendChild(errEl);
      }
      errEl.textContent = '⚠️ ' + entry.error;
    } else if (errEl) {
      errEl.remove();
    }
  }

  function renderBtwOverlay({ scrollToLatest = true } = {}) {
    const tid = state.activeTabId;
    const st = tid ? getTabBtwState(tid) : { items: [], activeStream: null };
    const items = st.items || [];
    const live = st.activeStream;

    const itemsSig = `${tid || ''}:${items.length}:${items.map((x) => x.id || '').join(',')}`;
    const hasAny = items.length > 0 || Boolean(live);
    els.btwEmptyHint.style.display = hasAny ? 'none' : 'block';

    let itemsRebuilt = false;
    if (itemsSig !== lastRenderedBtwSig) {
      els.btwHistoryList.innerHTML = '';
      liveBtwCard = null;
      items.forEach((it) => els.btwHistoryList.appendChild(buildBtwQaCard(it, false)));
      lastRenderedBtwSig = itemsSig;
      itemsRebuilt = true;
    }

    if (live) {
      if (!liveBtwCard || !liveBtwCard.isConnected) {
        liveBtwCard = buildBtwQaCard(live, true);
        els.btwHistoryList.appendChild(liveBtwCard);
      } else {
        updateLiveBtwCard(liveBtwCard, live);
      }
    } else if (liveBtwCard) {
      liveBtwCard.remove();
      liveBtwCard = null;
    }

    syncBtwOverlayControls();
    if (itemsRebuilt || !live) {
      renderQuickPrompts();
    }

    if (scrollToLatest) {
      els.btwHistoryViewport.scrollTop = els.btwHistoryViewport.scrollHeight;
    }
  }

  async function setBtwOverlayOpen(open, { focusInput = true, prefill = '' } = {}) {
    els.btwOverlayBackdrop.classList.toggle('open', Boolean(open));
    els.btwOverlayBackdrop.setAttribute('aria-hidden', String(!open));

    if (open) {
      hideSlashMenu();
      els.tokenPopover.classList.remove('open');
      toggleSettings(false);
      if (prefill) {
        els.btwPromptInput.value = prefill;
        autoResizeBtwTextarea();
      }
      await ensureBtwHistoryLoaded(state.activeTabId);
      renderBtwOverlay({ scrollToLatest: true });
      if (focusInput) {
        setTimeout(() => els.btwPromptInput.focus(), 20);
      }
    } else {
      syncComposerActionState();
    }
  }

  async function runBtwQuestion(rawQuestion, explicitTabId) {
    const tabId = explicitTabId || state.activeTabId;
    if (!tabId) return;
    const parsed = parseClientBtwCommand(rawQuestion);
    const question = parsed.isBtw ? parsed.question : String(rawQuestion || '').trim();
    if (!question) {
      await setBtwOverlayOpen(true, { focusInput: true });
      return;
    }

    const st = getTabBtwState(tabId);
    if (st.activeStream) {
      showToast('⏳ Đang trả lời câu hỏi /btw hiện tại, vui lòng chờ giây lát...');
      await setBtwOverlayOpen(true, { focusInput: false });
      return;
    }

    const abortCtrl = new AbortController();
    const liveState = {
      btwId: '',
      question,
      answer: '',
      error: '',
      liveHint: '⏳ Đang gửi câu hỏi bên lề...',
      abortCtrl,
    };
    st.activeStream = liveState;
    st.loaded = true;

    await setBtwOverlayOpen(true, { focusInput: false });
    syncComposerActionState();

    const curTab = state.tabs.find((t) => t.id === tabId) || getCurrentTabMeta();
    let renderScheduled = false;
    const scheduleLivePaint = () => {
      if (renderScheduled || document.hidden) return;
      renderScheduled = true;
      requestAnimationFrame(() => {
        renderScheduled = false;
        if (state.activeTabId === tabId && els.btwOverlayBackdrop.classList.contains('open')) {
          renderBtwOverlay({ scrollToLatest: true });
        }
      });
    };

    try {
      const res = await fetch('/api/btw', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tabId,
          question,
          cwd: (curTab && curTab.cwd) || state.cwd,
        }),
        signal: abortCtrl.signal,
      });

      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        if (errData && errData.slots) renderSlotChip(errData.slots);
        liveState.error = errData.error || `Không thể chạy /btw (HTTP ${res.status})`;
        st.items.push({
          id: 'btw_err_' + Date.now(),
          tabId,
          question,
          answer: '',
          error: liveState.error,
          tier: 'light',
          elapsedMs: 0,
          stoppedByUser: false,
          whileMainBusy: isActiveTabStreaming(),
          createdAt: Date.now(),
        });
        return;
      }

      let recordedFromServer = false;
      await readSseFrames(res, (evt) => {
        if (evt.slots) renderSlotChip(evt.slots);
        if (evt.type === 'btw_start') {
          liveState.btwId = evt.btwId || '';
          liveState.liveHint = evt.whileMainBusy
            ? '⚡ Đang trả lời song song (không ngắt lượt chính)...'
            : '⏳ Đang trả lời bên lề...';
          scheduleLivePaint();
        } else if (evt.type === 'tool') {
          liveState.liveHint =
            evt.state === 'ACTIVE'
              ? `🔍 Đang đọc nhanh [${evt.name}] ${evt.summary || ''}`
              : '✍️ Đang tổng hợp câu trả lời...';
          scheduleLivePaint();
        } else if (evt.type === 'delta' && typeof evt.text === 'string') {
          liveState.answer += evt.text;
          liveState.liveHint = '';
          scheduleLivePaint();
        } else if (evt.type === 'error' && evt.error) {
          liveState.error = evt.error;
          scheduleLivePaint();
        } else if (evt.type === 'done' && evt.entry) {
          st.items.push(evt.entry);
          while (st.items.length > 10) st.items.shift();
          recordedFromServer = true;
        }
      });

      if (!recordedFromServer && (liveState.answer || liveState.error)) {
        st.items.push({
          id: liveState.btwId || 'btw_local_' + Date.now(),
          tabId,
          question,
          answer: liveState.answer,
          error: liveState.error,
          tier: 'light',
          elapsedMs: 0,
          stoppedByUser: abortCtrl.signal.aborted,
          whileMainBusy: isActiveTabStreaming(),
          createdAt: Date.now(),
        });
      }
    } catch (err) {
      if (!abortCtrl.signal.aborted) {
        st.items.push({
          id: 'btw_net_' + Date.now(),
          tabId,
          question,
          answer: liveState.answer || '',
          error: `Mất kết nối khi gọi /btw: ${err.message || 'lỗi mạng'}`,
          tier: 'light',
          elapsedMs: 0,
          stoppedByUser: false,
          whileMainBusy: isActiveTabStreaming(),
          createdAt: Date.now(),
        });
      } else if (liveState.answer) {
        st.items.push({
          id: liveState.btwId || 'btw_stop_' + Date.now(),
          tabId,
          question,
          answer: liveState.answer,
          error: '',
          tier: 'light',
          elapsedMs: 0,
          stoppedByUser: true,
          whileMainBusy: isActiveTabStreaming(),
          createdAt: Date.now(),
        });
      }
    } finally {
      if (st.activeStream === liveState) st.activeStream = null;
      syncComposerActionState();
      if (state.activeTabId === tabId) {
        renderBtwOverlay({ scrollToLatest: true });
        if (els.btwOverlayBackdrop.classList.contains('open')) {
          els.btwPromptInput.focus();
        }
      }
    }
  }

  async function stopActiveTabBtw() {
    const tabId = state.activeTabId;
    if (!tabId) return;
    const st = state.btwByTab.get(tabId);
    const live = st && st.activeStream;
    if (!live) return;

    els.btwSendOrStopBtn.disabled = true;
    els.btwSendOrStopBtn.textContent = 'Đang dừng...';
    try {
      await fetch('/api/btw/stop', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tabId, btwId: live.btwId || '' }),
      });
    } catch {
      if (live.abortCtrl) live.abortCtrl.abort();
    }
    setTimeout(() => {
      if (st.activeStream === live && live.abortCtrl) {
        live.abortCtrl.abort();
      }
    }, 1800);
  }

  async function clearCurrentTabBtwHistory() {
    const tabId = state.activeTabId;
    if (!tabId) return;
    const st = getTabBtwState(tabId);
    st.items = [];
    renderBtwOverlay({ scrollToLatest: false });
    try {
      await fetch(`/api/btw?tabId=${encodeURIComponent(tabId)}`, { method: 'DELETE' });
    } catch {}
    showToast('Đã xóa lịch sử /btw tạm thời của Tab này');
  }

  async function handleBtwFromMainComposer(overrideRaw) {
    const raw = typeof overrideRaw === 'string' ? overrideRaw : els.promptInput.value;
    const parsed = parseClientBtwCommand(raw);
    if (!parsed.isBtw) return false;

    hideSlashMenu();
    if (typeof overrideRaw !== 'string') {
      els.promptInput.value = '';
      autoResizeTextarea();
      updateTokenDisplay();
      syncComposerActionState();
    }

    if (!parsed.hasQuestion) {
      await setBtwOverlayOpen(true, { focusInput: true });
    } else {
      await runBtwQuestion(parsed.question, state.activeTabId);
    }
    return true;
  }

    return { autoResizeBtwTextarea, syncBtwOverlayControls, ensureBtwHistoryLoaded, renderBtwOverlay, setBtwOverlayOpen, runBtwQuestion, stopActiveTabBtw, clearCurrentTabBtwHistory, handleBtwFromMainComposer };
  };
})(typeof window !== 'undefined' ? window : globalThis);
