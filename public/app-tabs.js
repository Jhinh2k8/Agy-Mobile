'use strict';

(function (global) {
  global.__POCKET_AGY_MODULES = global.__POCKET_AGY_MODULES || {};
  global.__POCKET_AGY_MODULES.createTabs = function createTabs(ctx) {
    const {
      get_pendingTabConfigSnapshot, executeTurnStreamForTab, ensureBtwHistoryLoaded, renderBtwOverlay,
      STORAGE_KEYS, INITIAL_MSG_WINDOW, MSG_WINDOW_STEP, els,
      state, inFlightConfigByTab, formatCompactTokens, formatRelativeTime,
      syncStickySubagentUi, setCachedTabMessages, getTabRenderLimit, getModelContextLimit,
      showToast, updateTokenDisplay, syncSlotPollTimer, renderSlotChip,
      syncComposerActionState, syncHeaderSummary, flushPendingTabConfigPatch, renderQuickPrompts,
      renderPendingAttachments, hideSlashMenu, scrollToBottom, autoResizeTextarea,
      appendUserMessageDom, createAssistantMessageDom, stopCurrentTabRun, setTabsDrawerOpen,
    } = ctx;

  // ===== QUẢN LÝ ĐA TAB & NGĂN LƯU TRỮ TRÊN SERVER =====
  function applyServerTabsIndex(data) {
    if (!data || typeof data !== 'object') return;
    if (data.slots) renderSlotChip(data.slots);
    if (Array.isArray(data.tabs)) {
      state.tabs = data.tabs.map((t) => {
        const pendingCfg = t && t.id ? inFlightConfigByTab.get(t.id) : null;
        if (!pendingCfg) return t;
        return {
          ...t,
          cwd: pendingCfg.cwd,
          model: pendingCfg.model,
          mode: pendingCfg.mode,
          effort: pendingCfg.effort,
        };
      });
    }
    if (Array.isArray(data.runningTabIds)) {
      state.runningTabIds = new Set(data.runningTabIds);
      for (const localTid of state.tabRunners.keys()) {
        state.runningTabIds.add(localTid);
      }
      syncSlotPollTimer();
    }
    renderTabBar();
    if (els.tabsModalBackdrop.classList.contains('open')) {
      renderTabsArchiveList();
    }
  }

  let openTabsDelegated = false;
  function ensureOpenTabsDelegation() {
    if (openTabsDelegated || !els.openTabsStrip) return;
    openTabsDelegated = true;
    els.openTabsStrip.addEventListener('click', (e) => {
      const closeBtn = e.target && e.target.closest ? e.target.closest('.tab-pill-close') : null;
      if (closeBtn) {
        e.stopPropagation();
        const pill = closeBtn.closest('.tab-pill');
        const tid = pill && pill.dataset ? pill.dataset.tabId : '';
        if (tid) archiveOrRestoreTab(tid, true);
        return;
      }
      const pill = e.target && e.target.closest ? e.target.closest('.tab-pill') : null;
      const tid = pill && pill.dataset ? pill.dataset.tabId : '';
      if (tid && state.activeTabId !== tid) {
        switchTab(tid);
      }
    });
    els.openTabsStrip.addEventListener('dblclick', (e) => {
      const pill = e.target && e.target.closest ? e.target.closest('.tab-pill') : null;
      const tid = pill && pill.dataset ? pill.dataset.tabId : '';
      if (!tid) return;
      e.stopPropagation();
      const tab = state.tabs.find((t) => t.id === tid);
      if (tab) promptRenameTab(tab);
    });
  }

  function renderTabBar() {
    ensureOpenTabsDelegation();
    els.openTabsStrip.innerHTML = '';
    const openTabs = state.tabs.filter((t) => !t.archived);
    els.tabsCountBadge.textContent = String(state.tabs.length || 1);

    openTabs.forEach((tab) => {
      const isActive = tab.id === state.activeTabId;
      const isRunning = state.runningTabIds.has(tab.id) || state.tabRunners.has(tab.id);

      const pill = document.createElement('div');
      pill.className = 'tab-pill' + (isActive ? ' active' : '');
      pill.dataset.tabId = tab.id;
      pill.title = `${tab.title}\n${tab.cwd} · ${formatCompactTokens(tab.contextTokens || 0)} tokens`;

      if (tab.pinned) {
        const pinSpan = document.createElement('span');
        pinSpan.textContent = '📌';
        pinSpan.style.fontSize = '10.5px';
        pill.appendChild(pinSpan);
      }

      if (isRunning) {
        const spinner = document.createElement('span');
        spinner.className = 'tab-run-spinner';
        pill.appendChild(spinner);
      }

      const titleSpan = document.createElement('span');
      titleSpan.className = 'tab-pill-title';
      titleSpan.textContent = tab.title || 'Tab mới';
      pill.appendChild(titleSpan);

      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'tab-pill-close';
      closeBtn.textContent = '✕';
      closeBtn.title = 'Đóng Tab vào kho lưu trữ (📚)';

      pill.appendChild(closeBtn);
      els.openTabsStrip.appendChild(pill);
    });
  }

  function renderTabsArchiveList() {
    els.tabsArchiveList.innerHTML = '';
    const q = (els.tabsSearchInput.value || '').trim().toLowerCase();
    const filter = state.tabsDrawerFilter;

    const filtered = state.tabs.filter((t) => {
      if (filter === 'open' && t.archived) return false;
      if (filter === 'archived' && !t.archived) return false;
      if (!q) return true;
      const hay = `${t.title || ''} ${t.cwd || ''} ${t.sessionId || ''} ${t.model || ''}`.toLowerCase();
      return hay.includes(q);
    });

    if (filtered.length === 0) {
      const empty = document.createElement('div');
      empty.style.cssText = 'text-align:center;color:#8f9bb3;font-size:13px;padding:18px 8px;';
      empty.textContent = 'Không có Tab nào khớp bộ lọc hiện tại.';
      els.tabsArchiveList.appendChild(empty);
      return;
    }

    filtered.forEach((tab) => {
      const isCurrent = tab.id === state.activeTabId && !tab.archived;
      const isRunning = state.runningTabIds.has(tab.id) || state.tabRunners.has(tab.id);

      const card = document.createElement('div');
      card.className = 'archive-tab-card' + (isCurrent ? ' active' : '');

      const top = document.createElement('div');
      top.className = 'archive-tab-top';

      const titleEl = document.createElement('div');
      titleEl.className = 'archive-tab-title';
      titleEl.textContent = `${tab.pinned ? '📌 ' : ''}${tab.title || 'Tab mới'}`;

      const stateBadge = document.createElement('span');
      stateBadge.className = 'skin-badge ' + (tab.archived ? 'html' : 'json');
      stateBadge.textContent = isRunning ? '⏳ Đang chạy' : (tab.archived ? 'Kho lưu trữ' : 'Đang mở');

      top.appendChild(titleEl);
      top.appendChild(stateBadge);

      const meta = document.createElement('div');
      meta.className = 'archive-tab-meta';
      const sidPart = tab.sessionId ? `#${tab.sessionId.slice(0, 8)}` : 'Chưa có phiên';
      meta.textContent = `🪙 ${formatCompactTokens(tab.contextTokens || 0)} · ${sidPart} · ${tab.cwd} · ${formatRelativeTime(tab.updatedAt)}`;

      const actions = document.createElement('div');
      actions.className = 'archive-tab-actions';

      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'btn-xs primary';
      openBtn.textContent = tab.archived ? '↩️ Khôi phục & Mở' : 'Mở Tab';
      openBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        setTabsDrawerOpen(false);
        switchTab(tab.id);
      });

      const renameBtn = document.createElement('button');
      renameBtn.type = 'button';
      renameBtn.className = 'btn-xs';
      renameBtn.textContent = '✏️ Đổi tên';
      renameBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        promptRenameTab(tab);
      });

      const pinBtn = document.createElement('button');
      pinBtn.type = 'button';
      pinBtn.className = 'btn-xs';
      pinBtn.textContent = tab.pinned ? 'Bỏ ghim' : '📌 Ghim';
      pinBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        await patchTabOnServer({ id: tab.id, pinned: !tab.pinned });
      });

      const archBtn = document.createElement('button');
      archBtn.type = 'button';
      archBtn.className = 'btn-xs';
      archBtn.textContent = tab.archived ? '↩️ Bỏ lưu trữ' : '📥 Lưu trữ';
      archBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        archiveOrRestoreTab(tab.id, !tab.archived);
      });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn-xs danger';
      delBtn.textContent = '🗑️ Xóa vĩnh viễn';
      delBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (!window.confirm(`Xóa vĩnh viễn Tab "${tab.title}" và toàn bộ lịch sử tin nhắn của Tab này?`)) {
          return;
        }
        await deleteTabOnServer(tab.id);
      });

      actions.appendChild(openBtn);
      actions.appendChild(renameBtn);
      actions.appendChild(pinBtn);
      actions.appendChild(archBtn);
      actions.appendChild(delBtn);

      card.appendChild(top);
      card.appendChild(meta);
      card.appendChild(actions);
      card.addEventListener('click', () => {
        setTabsDrawerOpen(false);
        switchTab(tab.id);
      });

      els.tabsArchiveList.appendChild(card);
    });
  }

  async function patchTabOnServer(payload) {
    if (get_pendingTabConfigSnapshot()) {
      await flushPendingTabConfigPatch();
    }
    try {
      const res = await fetch('/api/tabs', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (res.ok) {
        applyServerTabsIndex(data);
        syncHeaderSummary();
        return data;
      }
      showToast(data.error || 'Không thể cập nhật Tab');
    } catch {
      showToast('Lỗi kết nối khi cập nhật Tab');
    }
    return null;
  }

  async function promptRenameTab(tab) {
    const nextName = window.prompt('Nhập tên mới cho Tab:', tab.title || '');
    if (nextName === null) return;
    const trimmed = nextName.trim();
    if (!trimmed) return;
    await patchTabOnServer({ id: tab.id, title: trimmed, manualRename: true });
    showToast('Đã đổi tên Tab');
  }

  async function archiveOrRestoreTab(tabId, archiveFlag) {
    const wasActive = tabId === state.activeTabId;
    const data = await patchTabOnServer({
      id: tabId,
      archived: Boolean(archiveFlag),
      activate: !archiveFlag,
    });
    if (!data) return;

    if (archiveFlag && wasActive && data.activeTabId && data.activeTabId !== tabId) {
      await switchTab(data.activeTabId);
      showToast('Đã cất Tab vào kho lưu trữ 📚');
    } else if (!archiveFlag) {
      await switchTab(tabId);
      showToast('Đã khôi phục Tab');
    }
  }

  async function deleteTabOnServer(tabId) {
    const localRunner = state.tabRunners.get(tabId);
    if (localRunner) {
      localRunner.abortLocalOnly();
      state.tabRunners.delete(tabId);
    }
    const btwSt = state.btwByTab.get(tabId);
    if (btwSt && btwSt.activeStream && btwSt.activeStream.abortCtrl) {
      btwSt.activeStream.abortCtrl.abort();
    }
    state.btwByTab.delete(tabId);
    state.messagesByTab.delete(tabId);
    state.renderLimitByTab.delete(tabId);

    try {
      const res = await fetch(`/api/tabs?id=${encodeURIComponent(tabId)}`, { method: 'DELETE' });
      const data = await res.json();
      if (!res.ok) {
        showToast(data.error || 'Không thể xóa Tab');
        return;
      }
      applyServerTabsIndex(data);
      if (data.activeDetail && data.activeDetail.tab) {
        const nextId = data.activeDetail.tab.id;
        setCachedTabMessages(nextId, Array.isArray(data.activeDetail.messages) ? data.activeDetail.messages : []);
        await switchTab(nextId, true);
      } else if (data.activeTabId) {
        await switchTab(data.activeTabId);
      }
      showToast('Đã xóa vĩnh viễn Tab');
    } catch {
      showToast('Lỗi kết nối khi xóa Tab');
    }
  }

  async function createNewTab() {
    if (get_pendingTabConfigSnapshot()) {
      await flushPendingTabConfigPatch();
    }
    try {
      const res = await fetch('/api/tabs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          cwd: state.cwd,
          model: state.model,
          mode: state.mode,
          effort: state.effort,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        showToast(data.error || 'Không thể tạo Tab mới');
        return;
      }
      applyServerTabsIndex(data);
      setCachedTabMessages(data.tab.id, []);
      await switchTab(data.tab.id, true);
      els.promptInput.focus();
      showToast('Đã mở Tab mới (0 / ' + formatCompactTokens(getModelContextLimit(data.tab.model)) + ')');
    } catch {
      showToast('Lỗi kết nối khi tạo Tab mới');
    }
  }

  async function switchTab(tabId, skipNetworkIfCached = false) {
    if (!tabId) return;
    if (get_pendingTabConfigSnapshot()) {
      await flushPendingTabConfigPatch();
    }

    if (state.editing && state.editing.tabId !== tabId) {
      exitEditMode({ clearComposer: true });
    }

    for (const runner of state.tabRunners.values()) {
      runner.detachDom();
    }

    state.activeTabId = tabId;
    try {
      localStorage.setItem(STORAGE_KEYS.activeTabId, tabId);
    } catch {
      // ignore
    }

    els.tokenPopover.classList.remove('open');
    renderTabBar();
    syncHeaderSummary();

    let messages = state.messagesByTab.get(tabId);
    let serverActiveTurn = null;

    if (!skipNetworkIfCached || !messages) {
      try {
        const res = await fetch(`/api/tabs?id=${encodeURIComponent(tabId)}&activate=1`, { cache: 'no-store' });
        if (res.ok) {
          const data = await res.json();
          applyServerTabsIndex(data);
          messages = Array.isArray(data.messages) ? data.messages : [];
          setCachedTabMessages(tabId, messages);
          serverActiveTurn = data.activeTurn || null;
        }
      } catch {
        messages = messages || [];
      }
    }

    if (state.activeTabId !== tabId) return;

    renderMessagesForActiveTab(messages || []);
    syncHeaderSummary();
    renderQuickPrompts();
    if (els.btwOverlayBackdrop.classList.contains('open')) {
      ensureBtwHistoryLoaded(tabId).then(() => renderBtwOverlay());
    }

    const existingRunner = state.tabRunners.get(tabId);
    if (existingRunner) {
      existingRunner.attachDomToActiveViewport();
      syncComposerActionState();
      scrollToBottom(true);
    } else if (serverActiveTurn && !serverActiveTurn.completed) {
      executeTurnStreamForTab({
        tabId,
        isNewPrompt: false,
        promptText: serverActiveTurn.prompt,
        resumeTurnMeta: serverActiveTurn,
      });
    }
  }

  /**
   * Cửa sổ hóa render tin nhắn dài (`INITIAL_MSG_WINDOW = 40`) + `content-visibility: auto`
   * giúp mở các cuộc hội thoại dài hàng trăm lượt mượt tức thì trên điện thoại.
   */
  function renderMessagesForActiveTab(messages, { scrollBottom = true } = {}) {
    els.messagesList.innerHTML = '';
    if (!messages || messages.length === 0) {
      els.emptyState.style.display = 'flex';
      return;
    }
    els.emptyState.style.display = 'none';

    const tabId = state.activeTabId;
    const limit = getTabRenderLimit(tabId);
    const startIdx = Math.max(0, messages.length - limit);

    if (startIdx > 0) {
      const olderBtn = document.createElement('button');
      olderBtn.type = 'button';
      olderBtn.className = 'load-older-msgs-btn';
      olderBtn.textContent = `🔼 Xem thêm ${startIdx} tin nhắn trước đó`;
      olderBtn.addEventListener('click', () => {
        const prevHeight = els.chatViewport.scrollHeight;
        const prevTop = els.chatViewport.scrollTop;
        state.renderLimitByTab.set(tabId, limit + MSG_WINDOW_STEP);
        renderMessagesForActiveTab(messages, { scrollBottom: false });
        const existingRunner = state.tabRunners.get(tabId);
        if (existingRunner) {
          existingRunner.attachDomToActiveViewport();
        }
        els.chatViewport.scrollTop = Math.max(0, els.chatViewport.scrollHeight - prevHeight + prevTop);
      });
      els.messagesList.appendChild(olderBtn);
    }

    for (let i = startIdx; i < messages.length; i += 1) {
      const rec = messages[i];
      const cvAuto = i < messages.length - 4;
      if (rec.role === 'user') {
        appendUserMessageDom(rec.text, rec.attachments || [], i, cvAuto);
      } else {
        createAssistantMessageDom(rec, i, cvAuto);
      }
    }

    decorateMessageActions(tabId, messages);
    if (scrollBottom) {
      scrollToBottom(true);
    }
  }

  // ===== SỬA & GỬI LẠI (✏️) · CHUYỂN NHÁNH (◀ 1/2 ▶) · TÁCH NHÁNH (🌿) =====
  function decorateMessageActions(tabId, messagesOverride) {
    if (!tabId || state.activeTabId !== tabId) return;
    const msgs = messagesOverride || state.messagesByTab.get(tabId) || [];
    const items = Array.from(els.messagesList.children).filter((el) => el.classList.contains('msg-item'));

    items.forEach((item, domPos) => {
      const old = item.querySelector(':scope > .msg-actions');
      if (old) old.remove();
      item.classList.remove('edit-target', 'edit-dimmed');
      delete item.dataset.msgId;

      const realIdx = item.dataset.msgIndex !== undefined ? Number(item.dataset.msgIndex) : domPos;
      const rec = msgs[realIdx];
      if (!rec || !rec.id) return;
      const isUserItem = item.classList.contains('user');
      if ((rec.role === 'user') !== isUserItem) return;
      item.dataset.msgId = rec.id;

      const bar = document.createElement('div');
      bar.className = 'msg-actions';

      if (rec.branchInfo && rec.branchInfo.total > 1) {
        const info = rec.branchInfo;
        const nav = document.createElement('span');
        nav.className = 'branch-nav';
        nav.title = 'Chuyển giữa các phiên bản của tin nhắn này';

        const prevBtn = document.createElement('button');
        prevBtn.type = 'button';
        prevBtn.className = 'branch-nav-btn';
        prevBtn.textContent = '◀';
        prevBtn.disabled = info.index <= 0;
        prevBtn.addEventListener('click', () => switchBranchUi(info.forkKey, -1));

        const lab = document.createElement('span');
        lab.className = 'branch-nav-label';
        lab.textContent = `${info.index + 1}/${info.total}`;

        const nextBtn = document.createElement('button');
        nextBtn.type = 'button';
        nextBtn.className = 'branch-nav-btn';
        nextBtn.textContent = '▶';
        nextBtn.disabled = info.index >= info.total - 1;
        nextBtn.addEventListener('click', () => switchBranchUi(info.forkKey, 1));

        nav.appendChild(prevBtn);
        nav.appendChild(lab);
        nav.appendChild(nextBtn);
        bar.appendChild(nav);
      }

      if (rec.role === 'user') {
        const editBtn = document.createElement('button');
        editBtn.type = 'button';
        editBtn.className = 'msg-action-btn';
        editBtn.textContent = '✏️ Sửa';
        editBtn.title = 'Sửa tin nhắn này và gửi lại (tự dừng tiến trình đang chạy)';
        editBtn.addEventListener('click', () => enterEditMode(realIdx));
        bar.appendChild(editBtn);
      } else {
        const forkBtn = document.createElement('button');
        forkBtn.type = 'button';
        forkBtn.className = 'msg-action-btn';
        forkBtn.textContent = '🌿 Tách nhánh';
        forkBtn.title = 'Tạo Tab mới kế thừa hội thoại tới hết câu trả lời này';
        forkBtn.addEventListener('click', () => forkFromMessage(rec.id));
        bar.appendChild(forkBtn);
      }

      item.appendChild(bar);
    });

    const ed = state.editing;
    if (ed && ed.tabId === tabId) {
      const targetIdx = msgs.findIndex((m) => m.id === ed.messageId);
      if (targetIdx >= 0) {
        items.forEach((item, domPos) => {
          const rIdx = item.dataset.msgIndex !== undefined ? Number(item.dataset.msgIndex) : domPos;
          if (rIdx === targetIdx) item.classList.add('edit-target');
          else if (rIdx > targetIdx) item.classList.add('edit-dimmed');
        });
      }
    }
  }

  async function syncTabMessagesFromServer(tabId, { allowWhileRunning = false } = {}) {
    if (!tabId) return;
    const seq = (state.msgSyncSeqByTab.get(tabId) || 0) + 1;
    state.msgSyncSeqByTab.set(tabId, seq);
    try {
      const res = await fetch(`/api/tabs?id=${encodeURIComponent(tabId)}`, { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      if (!Array.isArray(data.messages)) return;
      if (state.msgSyncSeqByTab.get(tabId) !== seq) return;
      const running = state.tabRunners.has(tabId);
      if (running && !allowWhileRunning) return;

      setCachedTabMessages(tabId, data.messages);
      if (state.activeTabId !== tabId) return;

      const itemCount = Array.from(els.messagesList.children).filter((el) => el.classList.contains('msg-item')).length;
      const visibleBase = Math.min(data.messages.length, getTabRenderLimit(tabId));
      const expected = visibleBase + (running ? 1 : 0);
      if (!running && itemCount !== expected) {
        renderMessagesForActiveTab(data.messages);
      } else {
        decorateMessageActions(tabId, data.messages);
      }
    } catch {
      // ignore
    }
  }

  function exitEditMode({ clearComposer = false } = {}) {
    const had = state.editing;
    state.editing = null;
    els.editBanner.classList.remove('visible');
    if (clearComposer && had) {
      els.promptInput.value = '';
      state.pendingAttachments = [];
      renderPendingAttachments();
      autoResizeTextarea();
      updateTokenDisplay();
    }
    if (had && state.activeTabId) decorateMessageActions(state.activeTabId);
    syncComposerActionState();
  }

  async function enterEditMode(index) {
    const tabId = state.activeTabId;
    if (!tabId) return;
    const readRec = () => (state.messagesByTab.get(tabId) || [])[index];

    let rec = readRec();
    if (!rec || !rec.id) {
      await syncTabMessagesFromServer(tabId, { allowWhileRunning: true });
      rec = readRec();
    }
    if (!rec || rec.role !== 'user' || !rec.id) {
      showToast('Không thể sửa tin nhắn này lúc này');
      return;
    }

    if (state.tabRunners.has(tabId)) {
      showToast('⏹ Đang dừng tiến trình để sửa tin nhắn...');
      await stopCurrentTabRun();
      const deadline = Date.now() + 6000;
      while (state.tabRunners.has(tabId) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 60));
      }
      if (state.tabRunners.has(tabId)) {
        showToast('Tiến trình chưa dừng hẳn, thử lại sau giây lát');
        return;
      }
      await syncTabMessagesFromServer(tabId);
      rec = readRec();
      if (!rec || rec.role !== 'user' || !rec.id) {
        showToast('Không thể sửa tin nhắn này lúc này');
        return;
      }
    }
    if (state.activeTabId !== tabId) return;

    const allMsgs = state.messagesByTab.get(tabId) || [];
    const neededWindow = allMsgs.length - index;
    if (neededWindow > getTabRenderLimit(tabId)) {
      state.renderLimitByTab.set(tabId, neededWindow + 4);
      renderMessagesForActiveTab(allMsgs, { scrollBottom: false });
    }

    state.editing = {
      tabId,
      messageId: rec.id,
      index,
      originalText: rec.text || '',
    };

    els.promptInput.value = rec.text || '';
    state.pendingAttachments = (Array.isArray(rec.attachments) ? rec.attachments : [])
      .filter((a) => a && a.id)
      .map((a, i) => ({
        tempId: `edit_${Date.now()}_${i}`,
        uploading: false,
        abortCtrl: null,
        id: a.id,
        name: a.name || 'file',
        size: a.size || 0,
        mime: a.mime || 'application/octet-stream',
        isImage: Boolean(a.isImage),
        previewUrl: a.previewUrl || '',
        cwdCopied: Boolean(a.cwdCopied),
        fromEdit: true,
      }));
    renderPendingAttachments();
    hideSlashMenu();
    autoResizeTextarea();
    updateTokenDisplay();
    syncStickySubagentUi();

    els.editBanner.classList.add('visible');
    decorateMessageActions(tabId);
    syncComposerActionState();
    els.promptInput.focus();
    try {
      els.promptInput.setSelectionRange(els.promptInput.value.length, els.promptInput.value.length);
    } catch {
      // ignore
    }
  }

  async function switchBranchUi(forkKey, direction) {
    const tabId = state.activeTabId;
    if (!tabId) return;
    if (state.tabRunners.has(tabId)) {
      showToast('Hãy dừng tiến trình đang chạy trước khi chuyển nhánh');
      return;
    }
    if (state.editing) exitEditMode({ clearComposer: true });
    try {
      const res = await fetch('/api/tabs/branch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tabId, forkKey, direction }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        showToast(data.error || 'Không thể chuyển nhánh');
        return;
      }
      applyServerTabsIndex(data);
      setCachedTabMessages(tabId, data.messages || []);
      if (state.activeTabId === tabId) {
        renderMessagesForActiveTab(data.messages || []);
        syncHeaderSummary();
      }
    } catch {
      showToast('Lỗi kết nối khi chuyển nhánh');
    }
  }

  async function forkFromMessage(messageId) {
    const tabId = state.activeTabId;
    if (!tabId || !messageId) return;
    try {
      const res = await fetch('/api/tabs/fork', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tabId, upToMessageId: messageId }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.tab) {
        showToast(data.error || 'Không thể tách nhánh');
        return;
      }
      applyServerTabsIndex(data);
      setCachedTabMessages(data.tab.id, Array.isArray(data.messages) ? data.messages : []);
      await switchTab(data.tab.id, true);
      showToast('🌿 Đã tách nhánh sang Tab mới — lượt đầu sẽ tự nạp ngữ cảnh kế thừa');
    } catch {
      showToast('Lỗi kết nối khi tách nhánh');
    }
  }

  async function resetCurrentTabSession() {
    const tabId = state.activeTabId;
    if (!tabId) return;

    if (state.editing) exitEditMode({ clearComposer: true });
    const runner = state.tabRunners.get(tabId);
    if (runner) {
      runner.markUserStopped();
    }

    try {
      const res = await fetch('/api/reset', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tabId }),
      });
      const data = await res.json();
      if (res.ok) {
        state.tabRunners.delete(tabId);
        state.runningTabIds.delete(tabId);
        const btwSt = state.btwByTab.get(tabId);
        if (btwSt && btwSt.activeStream && btwSt.activeStream.abortCtrl) {
          btwSt.activeStream.abortCtrl.abort();
        }
        state.btwByTab.delete(tabId);
        state.renderLimitByTab.delete(tabId);
        setCachedTabMessages(tabId, []);
        applyServerTabsIndex(data);
        renderMessagesForActiveTab([]);
        syncHeaderSummary();
        renderQuickPrompts();
        if (els.btwOverlayBackdrop.classList.contains('open')) {
          renderBtwOverlay();
        }
        showToast('Đã xóa lịch sử & tạo phiên mới cho Tab này');
        return;
      }
    } catch {
      // ignore
    }
    showToast('Không thể làm mới phiên lúc này');
  }

    return { applyServerTabsIndex, renderTabBar, renderTabsArchiveList, patchTabOnServer, createNewTab, switchTab, renderMessagesForActiveTab, syncTabMessagesFromServer, exitEditMode, resetCurrentTabSession };
  };
})(typeof window !== 'undefined' ? window : globalThis);
