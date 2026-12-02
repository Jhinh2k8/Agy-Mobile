'use strict';

(function (global) {
  global.__POCKET_AGY_MODULES = global.__POCKET_AGY_MODULES || {};
  global.__POCKET_AGY_MODULES.createPwa = function createPwa(ctx) {
    const {
      els, state, isActiveTabStreaming, parseClientBtwCommand,
      isActiveTabBtwStreaming, showToast, copyTextReliable, getActiveStickySubagent,
      inspectClientModelThinking, resolveSubagentTag, syncStickySubagentUi, setStickySubagentForCurrentTab,
      updateTokenDisplay, refreshSlotChip, syncComposerActionState, syncHeaderSummary,
      flushPendingTabConfigPatch, applyActiveTabConfigPatch, toggleSettings, exitEditMode,
      resetCurrentTabSession, loadModels, renderSubagentsList, renderQuickPrompts,
      hideSlashMenu, updateSlashMenuFromInput, applySlashMenuSelection, isNearBottom,
      scrollToBottom, autoResizeTextarea, autoResizeBtwTextarea, syncBtwOverlayControls,
      setBtwOverlayOpen, runBtwQuestion, stopActiveTabBtw, clearCurrentTabBtwHistory,
      handleBtwFromMainComposer, sendPrompt, stopCurrentTabRun, triggerServerRestart,
    } = ctx;

  // ===== HỖ TRỢ PWA FULLSCREEN =====
  let deferredPwaPrompt = null;

  function isStandalonePwaMode() {
    return Boolean(
      (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) ||
        window.navigator.standalone === true
    );
  }

  function syncPwaInstallUi() {
    if (!els.pwaInstallBox || !els.pwaStatusText || !els.installPwaBtn) return;
    if (isStandalonePwaMode()) {
      els.pwaStatusText.textContent = '📱 PWA Fullscreen: 🟢 Đang chạy chế độ App độc lập (ẩn thanh địa chỉ)';
      els.installPwaBtn.style.display = 'none';
      return;
    }
    els.installPwaBtn.style.display = '';
    if (deferredPwaPrompt) {
      els.pwaStatusText.textContent = '📱 App Fullscreen (PWA): Sẵn sàng cài đặt 1 chạm lên màn hình chính';
      els.installPwaBtn.textContent = '📲 Cài ngay 1 chạm';
      els.installPwaBtn.className = 'btn-xs primary';
      return;
    }
    if (window.location.hostname === '127.0.0.1') {
      els.pwaStatusText.textContent = '📱 App Fullscreen (PWA): Mở qua localhost để Chrome đóng gói App ẩn thanh URL';
      els.installPwaBtn.textContent = '↗ Mở localhost';
      els.installPwaBtn.className = 'btn-xs primary';
      return;
    }
    els.pwaStatusText.textContent = '📱 App Fullscreen (PWA): Menu trình duyệt (⋮) → Thêm vào màn hình chính';
    els.installPwaBtn.textContent = 'ℹ️ Hướng dẫn';
    els.installPwaBtn.className = 'btn-xs';
  }

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPwaPrompt = e;
    syncPwaInstallUi();
  });

  window.addEventListener('appinstalled', () => {
    deferredPwaPrompt = null;
    syncPwaInstallUi();
    showToast('🎉 Đã cài đặt ứng dụng Pocket AGY lên màn hình chính!', 4000);
  });

  els.installPwaBtn.addEventListener('click', async () => {
    if (deferredPwaPrompt) {
      const promptEvt = deferredPwaPrompt;
      deferredPwaPrompt = null;
      try {
        await promptEvt.prompt();
        await promptEvt.userChoice;
      } catch {}
      syncPwaInstallUi();
      return;
    }
    if (window.location.hostname === '127.0.0.1') {
      const portPart = window.location.port ? `:${window.location.port}` : '';
      window.location.href = `http://localhost${portPart}${window.location.pathname}${window.location.search}`;
      return;
    }
    showToast('Bấm Menu (⋮) góc trên trình duyệt → chọn "Cài đặt ứng dụng" hoặc "Thêm vào màn hình chính"!', 4500);
  });

  if ('serviceWorker' in navigator && !/[?&](safe|default)=1\b/.test(window.location.search)) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {});
    });
  }

  els.newSessionTopBtn.addEventListener('click', () => resetCurrentTabSession());
  els.newSessionPanelBtn.addEventListener('click', () => {
    resetCurrentTabSession();
    toggleSettings(false);
  });

  els.restartServerBtn.addEventListener('click', () => triggerServerRestart());

  els.slotChip.addEventListener('click', async () => {
    await refreshSlotChip();
    const s = state.slots;
    if (s && s.heavy && s.light) {
      showToast(
        `Slot chạy đồng thời — 🔥 Mạnh: ${s.heavy.used}/${s.heavy.max} · 🍃 Nhẹ: ${s.light.used}/${s.light.max}`,
        2500
      );
    }
  });

  els.cwdInput.addEventListener('input', () => {
    const nextCwd = els.cwdInput.value.trim() || '/root/pocket-agy';
    applyActiveTabConfigPatch({ cwd: nextCwd }, { immediate: false });
  });

  els.cwdInput.addEventListener('blur', () => {
    els.cwdInput.value = state.cwd;
    flushPendingTabConfigPatch();
  });

  els.cwdChips.addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    const target = chip.dataset.cwd;
    if (!target) return;
    els.cwdInput.value = target;
    applyActiveTabConfigPatch({ cwd: target }, { immediate: true });
    showToast('Đã chọn ' + target);
  });

  els.modelSelect.addEventListener('change', () => {
    const chosen = els.modelSelect.value || 'Auto';
    applyActiveTabConfigPatch({ model: chosen }, { immediate: true });
    const stickySa = getActiveStickySubagent();
    if (stickySa && stickySa.model && stickySa.model !== 'Auto' && stickySa.model !== chosen) {
      showToast(`Đã lưu Model Tab: ${chosen} (đang ghim @${stickySa.handle} dùng ${stickySa.model})`);
    } else {
      showToast(`Đã chọn model: ${chosen}`);
    }
  });

  els.applyModelToSubagentBtn.addEventListener('click', async () => {
    const stickySa = getActiveStickySubagent();
    if (!stickySa) return;
    const targetModel = state.model || 'Auto';
    const targetInfo = inspectClientModelThinking(targetModel);
    const isChat = resolveSubagentTag(stickySa) === 'chatbot';
    const nextEffort =
      targetModel === 'Auto'
        ? (isChat ? 'Default' : stickySa.effort)
        : (!targetInfo.supportsThinking
            ? 'Default'
            : (targetInfo.suffixThinking || (isChat ? targetInfo.lowestLevel : stickySa.effort)));
    els.applyModelToSubagentBtn.disabled = true;
    try {
      const res = await fetch('/api/subagents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: stickySa.id,
          handle: stickySa.handle,
          tag: resolveSubagentTag(stickySa),
          name: stickySa.name,
          model: targetModel,
          mode: stickySa.mode,
          effort: nextEffort,
          includeTabContext: Boolean(stickySa.includeTabContext),
          systemPrompt: stickySa.systemPrompt || '',
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        showToast(data.error || 'Không thể cập nhật model cho Subagent');
        return;
      }
      state.subagents = data.subagents || [];
      renderSubagentsList();
      renderQuickPrompts();
      syncHeaderSummary();
      showToast(`✅ Đã cập nhật @${stickySa.handle} sang model: ${targetModel}`);
    } catch {
      showToast('Lỗi kết nối khi cập nhật Subagent');
    } finally {
      els.applyModelToSubagentBtn.disabled = false;
    }
  });

  els.unpinSubagentFromSettingsBtn.addEventListener('click', () => {
    setStickySubagentForCurrentTab('');
  });

  els.refreshModelsBtn.addEventListener('click', () => loadModels(true));

  els.modeSelect.addEventListener('change', () => {
    const chosen = els.modeSelect.value || 'auto';
    applyActiveTabConfigPatch({ mode: chosen }, { immediate: true });
    showToast(`Đã chọn mode: ${chosen}`);
  });

  els.effortSelect.addEventListener('change', () => {
    const chosen = els.effortSelect.value || 'Default';
    applyActiveTabConfigPatch({ effort: chosen }, { immediate: true });
    showToast(`Đã chọn effort: ${chosen}`);
  });

  els.cancelEditBtn.addEventListener('click', () => exitEditMode({ clearComposer: true }));

  let promptInputRaf = 0;
  els.promptInput.addEventListener('input', () => {
    updateSlashMenuFromInput();
    syncStickySubagentUi();
    syncComposerActionState();
    if (!promptInputRaf) {
      promptInputRaf = requestAnimationFrame(() => {
        promptInputRaf = 0;
        autoResizeTextarea();
        updateTokenDisplay();
      });
    }
  });

  els.promptInput.addEventListener('keydown', (e) => {
    if (els.slashMenuPopup.classList.contains('open') && state.slashMenuItems.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        state.slashActiveIndex = (state.slashActiveIndex + 1) % state.slashMenuItems.length;
        els.slashMenuPopup.querySelectorAll('.slash-menu-item').forEach((el, i) => {
          el.classList.toggle('active', i === state.slashActiveIndex);
        });
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        state.slashActiveIndex = (state.slashActiveIndex - 1 + state.slashMenuItems.length) % state.slashMenuItems.length;
        els.slashMenuPopup.querySelectorAll('.slash-menu-item').forEach((el, i) => {
          el.classList.toggle('active', i === state.slashActiveIndex);
        });
        return;
      }
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey)) {
        e.preventDefault();
        applySlashMenuSelection(state.slashActiveIndex);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        hideSlashMenu();
        return;
      }
    }

    if (e.key === 'Escape' && state.editing) {
      e.preventDefault();
      exitEditMode({ clearComposer: true });
      return;
    }

    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      sendPrompt();
      return;
    }

    if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.isComposing) {
      if (parseClientBtwCommand(els.promptInput.value).isBtw) {
        e.preventDefault();
        handleBtwFromMainComposer();
      }
    }
  });

  els.unpinSubagentBtn.addEventListener('click', () => {
    setStickySubagentForCurrentTab('');
    els.promptInput.focus();
  });

  els.stopMainTurnMiniBtn.addEventListener('click', () => {
    if (isActiveTabStreaming()) stopCurrentTabRun();
  });

  els.sendOrStopBtn.addEventListener('click', () => {
    if (parseClientBtwCommand(els.promptInput.value).isBtw) {
      handleBtwFromMainComposer();
      return;
    }
    if (isActiveTabStreaming()) {
      stopCurrentTabRun();
    } else {
      sendPrompt();
    }
  });

  // Sự kiện hộp nổi /btw
  els.closeBtwOverlayBtn.addEventListener('click', () => setBtwOverlayOpen(false));
  els.clearBtwHistoryBtn.addEventListener('click', () => clearCurrentTabBtwHistory());
  els.btwOverlayBackdrop.addEventListener('click', (e) => {
    if (e.target === els.btwOverlayBackdrop) setBtwOverlayOpen(false);
  });

  els.btwPromptInput.addEventListener('input', () => {
    autoResizeBtwTextarea();
    syncBtwOverlayControls();
  });

  els.btwPromptInput.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      setBtwOverlayOpen(false);
      els.promptInput.focus();
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (!isActiveTabBtwStreaming() && els.btwPromptInput.value.trim()) {
        const q = els.btwPromptInput.value.trim();
        els.btwPromptInput.value = '';
        autoResizeBtwTextarea();
        syncBtwOverlayControls();
        runBtwQuestion(q, state.activeTabId);
      }
    }
  });

  els.btwSendOrStopBtn.addEventListener('click', () => {
    if (isActiveTabBtwStreaming()) {
      stopActiveTabBtw();
      return;
    }
    const q = els.btwPromptInput.value.trim();
    if (!q) return;
    els.btwPromptInput.value = '';
    autoResizeBtwTextarea();
    syncBtwOverlayControls();
    runBtwQuestion(q, state.activeTabId);
  });

  els.btwHistoryList.addEventListener('click', async (e) => {
    const copyCodeBtn = e.target.closest('.copy-code-btn');
    if (copyCodeBtn) {
      const wrap = copyCodeBtn.closest('.code-block-wrap');
      const codeEl = wrap ? wrap.querySelector('pre code') : null;
      if (!codeEl) return;
      const ok = await copyTextReliable(codeEl.textContent || '');
      if (ok) {
        copyCodeBtn.textContent = 'Đã chép ✓';
        copyCodeBtn.classList.add('copied');
        setTimeout(() => {
          copyCodeBtn.textContent = 'Copy';
          copyCodeBtn.classList.remove('copied');
        }, 1600);
      }
      return;
    }

    const copyAnsBtn = e.target.closest('.btw-copy-ans-btn');
    if (copyAnsBtn) {
      const ansText = copyAnsBtn.dataset.answer || '';
      if (!ansText) return;
      const ok = await copyTextReliable(ansText);
      if (ok) {
        copyAnsBtn.textContent = '✓ Đã chép';
        setTimeout(() => {
          copyAnsBtn.textContent = '📋 Chép';
        }, 1500);
      }
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && els.btwOverlayBackdrop.classList.contains('open')) {
      e.preventDefault();
      setBtwOverlayOpen(false);
      els.promptInput.focus();
    }
  });

  let chatScrollRaf = 0;
  els.chatViewport.addEventListener('scroll', () => {
    if (chatScrollRaf) return;
    chatScrollRaf = requestAnimationFrame(() => {
      chatScrollRaf = 0;
      const near = isNearBottom();
      state.stickToBottom = near;
      els.scrollBottomBtn.classList.toggle('visible', !near);
    });
  }, { passive: true });

  els.scrollBottomBtn.addEventListener('click', () => scrollToBottom(true));

    return { syncPwaInstallUi };
  };
})(typeof window !== 'undefined' ? window : globalThis);
