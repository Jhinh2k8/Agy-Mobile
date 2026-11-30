'use strict';

(function (global) {
  global.__POCKET_AGY_MODULES = global.__POCKET_AGY_MODULES || {};
  global.__POCKET_AGY_MODULES.createModelsSubagents = function createModelsSubagents(ctx) {
    const {
      STORAGE_KEYS, DEFAULT_MODELS, els, state,
      escapeHtml, getModelContextLimit, showToast, getCurrentTabMeta,
      inspectClientModelThinking, resolveSubagentTag, resolveClientEffectiveThinking, setStickySubagentForCurrentTab,
      updateTokenDisplay, syncComposerActionState, syncHeaderSummary, applyActiveTabConfigPatch,
      renderQuickPrompts, hideSlashMenu, setSubagentModalOpen,
    } = ctx;

  // ===== NẠP MODELS, CUSTOM MODELS & SUBAGENTS =====
  function renderModelOptions(modelsArray) {
    const list = Array.isArray(modelsArray) && modelsArray.length > 0 ? modelsArray : DEFAULT_MODELS;
    state.modelsList = list;

    const prevSaModel = els.saModelSelect.value || 'Auto';
    els.modelSelect.innerHTML = '';
    els.saModelSelect.innerHTML = '';

    const saAutoOpt = document.createElement('option');
    saAutoOpt.value = 'Auto';
    saAutoOpt.textContent = 'Auto (Theo Tab hiện tại / Mặc định)';
    els.saModelSelect.appendChild(saAutoOpt);

    let foundSaved = false;
    let foundSaSaved = prevSaModel === 'Auto';
    for (const item of list) {
      if (!item || typeof item.id !== 'string') continue;
      const opt = document.createElement('option');
      opt.value = item.id;
      const customTag = item.custom ? ' ★' : '';
      opt.textContent =
        item.id === 'Auto'
          ? item.label
          : (item.label && item.label !== item.id ? `${item.label} (${item.id})${customTag}` : `${item.id}${customTag}`);
      if (item.id === state.model) foundSaved = true;
      els.modelSelect.appendChild(opt);

      if (item.id !== 'Auto') {
        const saOpt = document.createElement('option');
        saOpt.value = item.id;
        saOpt.textContent = opt.textContent;
        if (item.id === prevSaModel) foundSaSaved = true;
        els.saModelSelect.appendChild(saOpt);
      }
    }

    if (!foundSaved && state.model) {
      const customOpt = document.createElement('option');
      customOpt.value = state.model;
      customOpt.textContent = state.model;
      els.modelSelect.appendChild(customOpt);
    }

    if (!foundSaSaved && prevSaModel) {
      const extraSaOpt = document.createElement('option');
      extraSaOpt.value = prevSaModel;
      extraSaOpt.textContent = prevSaModel;
      els.saModelSelect.appendChild(extraSaOpt);
    }

    els.modelSelect.value = state.model || 'Auto';
    els.saModelSelect.value = prevSaModel || 'Auto';
    syncSubagentThinkingControls();
    updateTokenDisplay();
  }

  function restoreCachedModelsSync() {
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.modelsList);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.length > 0) {
          renderModelOptions(parsed);
          return;
        }
      }
    } catch {
      // ignore
    }
    renderModelOptions(DEFAULT_MODELS);
  }

  async function loadModels(forceRefresh = false) {
    if (forceRefresh) els.refreshModelsBtn.disabled = true;
    els.refreshIcon.classList.add('spinning');
    try {
      const url = forceRefresh ? '/api/models?refresh=1' : '/api/models';
      const res = await fetch(url);
      const data = await res.json();
      const list = Array.isArray(data.models) && data.models.length > 0 ? data.models : DEFAULT_MODELS;
      if (Array.isArray(data.customModels)) {
        state.customModels = data.customModels;
        renderCustomModelsList();
      }
      renderModelOptions(list);
      try {
        localStorage.setItem(STORAGE_KEYS.modelsList, JSON.stringify(list));
      } catch {
        // ignore
      }
      if (forceRefresh) {
        showToast(res.ok ? 'Đã làm mới danh sách model' : (data.error || 'Lỗi tải model'));
      }
    } catch {
      if (forceRefresh) showToast('Không thể kết nối máy chủ để tải model');
    } finally {
      els.refreshModelsBtn.disabled = false;
      els.refreshIcon.classList.remove('spinning');
    }
  }

  async function loadSubagentsFromServer() {
    try {
      const res = await fetch('/api/subagents');
      if (!res.ok) return;
      const data = await res.json();
      if (Array.isArray(data.subagents)) state.subagents = data.subagents;
      if (Array.isArray(data.customModels)) state.customModels = data.customModels;
      renderSubagentsList();
      renderCustomModelsList();
      renderQuickPrompts();
    } catch {
      // ignore
    }
  }

  function renderCustomModelsList() {
    els.customModelsList.innerHTML = '';
    if (!state.customModels.length) {
      const empty = document.createElement('div');
      empty.style.cssText = 'font-size:12.5px;color:#8f9bb3;text-align:center;padding:10px 6px;';
      empty.textContent = 'Chưa có model tự thêm nào.';
      els.customModelsList.appendChild(empty);
      return;
    }

    state.customModels.forEach((cm) => {
      const row = document.createElement('div');
      row.className = 'skin-item' + (state.model === cm.id ? ' active' : '');

      const info = document.createElement('div');
      info.className = 'skin-info';

      const nameEl = document.createElement('div');
      nameEl.className = 'skin-name';
      nameEl.textContent = `${cm.label} (${cm.id})`;

      const metaEl = document.createElement('div');
      metaEl.className = 'skin-meta';
      const ctxLim = cm.maxContextTokens || cm.effectiveMaxContextTokens || getModelContextLimit(cm.id);
      metaEl.textContent = `Trần Context: ${Number(ctxLim).toLocaleString('en-US')} tokens`;

      info.appendChild(nameEl);
      info.appendChild(metaEl);

      const actions = document.createElement('div');
      actions.className = 'skin-actions';

      const useBtn = document.createElement('button');
      useBtn.type = 'button';
      useBtn.className = 'btn-xs primary';
      useBtn.textContent = 'Chọn';
      useBtn.addEventListener('click', () => {
        applyActiveTabConfigPatch({ model: cm.id }, { immediate: true });
        renderCustomModelsList();
        showToast(`Đã chọn model: ${cm.id}`);
      });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn-xs danger';
      delBtn.textContent = '✕';
      delBtn.title = 'Xóa model tự thêm này';
      delBtn.addEventListener('click', async () => {
        try {
          const res = await fetch(`/api/models/custom?id=${encodeURIComponent(cm.id)}`, { method: 'DELETE' });
          const data = await res.json();
          if (res.ok) {
            state.customModels = data.customModels || [];
            const wasSelected = state.model === cm.id;
            renderModelOptions(data.models || DEFAULT_MODELS);
            if (wasSelected) {
              applyActiveTabConfigPatch({ model: 'Auto' }, { immediate: true });
            } else {
              syncHeaderSummary();
            }
            renderCustomModelsList();
            showToast('Đã xóa model tùy chỉnh');
          }
        } catch {
          showToast('Lỗi khi xóa model tùy chỉnh');
        }
      });

      actions.appendChild(useBtn);
      actions.appendChild(delBtn);
      row.appendChild(info);
      row.appendChild(actions);
      els.customModelsList.appendChild(row);
    });
  }

  function ensureSaModelOptionExists(modelId) {
    if (!modelId) return;
    if (!Array.from(els.saModelSelect.options).some((opt) => opt.value === modelId)) {
      const extra = document.createElement('option');
      extra.value = modelId;
      extra.textContent = modelId;
      els.saModelSelect.appendChild(extra);
    }
  }

  function syncSubagentThinkingControls({ preferLowest = false, preferredEffort = null } = {}) {
    const isChat = els.saTagInput.value === 'chatbot';
    const curModel = els.saModelSelect.value || 'Auto';
    const info = inspectClientModelThinking(curModel);
    const prevEffort = preferredEffort !== null ? preferredEffort : (els.saEffortSelect.value || 'Default');

    els.saEffortSelect.innerHTML = '';
    els.saThinkingHintBadge.classList.remove('clickable');

    if (!info.supportsThinking || info.supportedLevels.length === 0) {
      const opt = document.createElement('option');
      opt.value = 'Default';
      opt.textContent = 'Mặc định (Model không chia mức thinking)';
      els.saEffortSelect.appendChild(opt);
      els.saEffortSelect.value = 'Default';
      els.saEffortSelect.disabled = true;
      els.saThinkingHintBadge.textContent = 'Không chia mức thinking';
      if (isChat) {
        els.saChatbotFastNote.innerHTML =
          `⚡ <strong>Chế độ Chatting:</strong> Sandbox rỗng 0ms quét code · Model <code>${escapeHtml(info.modelId)}</code> không chia mức thinking riêng nên chạy trực tiếp ở mức mặc định.`;
      }
      return;
    }

    els.saEffortSelect.disabled = false;

    if (info.isAuto) {
      const defOpt = document.createElement('option');
      defOpt.value = 'Default';
      defOpt.textContent = isChat ? '⚡ Tự động thấp nhất theo Model Tab' : 'Default (Theo Tab / Mặc định)';
      els.saEffortSelect.appendChild(defOpt);
      info.supportedLevels.forEach((lvl) => {
        const opt = document.createElement('option');
        opt.value = lvl;
        opt.textContent = isChat && lvl === info.lowestLevel ? `${lvl} (thấp nhất chuẩn)` : lvl;
        els.saEffortSelect.appendChild(opt);
      });

      let nextVal = prevEffort;
      if (preferLowest && preferredEffort === null) {
        nextVal = isChat ? 'Default' : 'high';
      }
      if (!Array.from(els.saEffortSelect.options).some((o) => o.value === nextVal)) {
        nextVal = 'Default';
      }
      els.saEffortSelect.value = nextVal;
      els.saThinkingHintBadge.textContent = isChat ? 'Tự dò theo Model Tab' : '';
      if (isChat) {
        els.saChatbotFastNote.innerHTML =
          '⚡ <strong>Chế độ Chatting:</strong> Sandbox rỗng 0ms quét code, khóa <code>plan</code> · Tự kiểm tra mức thinking thấp nhất của model đang dùng trên Tab (hoặc chọn cứng <code>low / medium / high...</code> bên dưới).';
      }
      return;
    }

    if (!isChat) {
      const defOpt = document.createElement('option');
      defOpt.value = 'Default';
      defOpt.textContent = info.suffixThinking ? `Default (theo model: ${info.suffixThinking})` : 'Default';
      els.saEffortSelect.appendChild(defOpt);
    }

    info.supportedLevels.forEach((lvl) => {
      const opt = document.createElement('option');
      opt.value = lvl;
      opt.textContent = lvl === info.lowestLevel ? `${lvl} (⚡ thấp nhất)` : lvl;
      els.saEffortSelect.appendChild(opt);
    });

    let chosenEffort;
    if (preferLowest) {
      chosenEffort = info.lowestLevel;
    } else if (!isChat && (prevEffort === 'Default' || !prevEffort)) {
      chosenEffort = 'Default';
    } else if (info.supportedLevels.includes(prevEffort)) {
      chosenEffort = prevEffort;
    } else if (info.suffixThinking && info.supportedLevels.includes(info.suffixThinking)) {
      chosenEffort = info.suffixThinking;
    } else {
      chosenEffort = info.lowestLevel;
    }

    els.saEffortSelect.value = chosenEffort;

    const effectiveChosen = chosenEffort === 'Default' ? info.suffixThinking : chosenEffort;
    if (effectiveChosen && info.hasVariantSuffix && info.variantsByLevel[effectiveChosen]) {
      const targetVariant = info.variantsByLevel[effectiveChosen];
      ensureSaModelOptionExists(targetVariant);
      if (els.saModelSelect.value !== targetVariant) {
        els.saModelSelect.value = targetVariant;
      }
    }

    if (info.supportedLevels.length === 1) {
      els.saThinkingHintBadge.textContent = `Chỉ có: ${info.lowestLevel}`;
    } else if (effectiveChosen && effectiveChosen !== info.lowestLevel) {
      els.saThinkingHintBadge.textContent = `⚡ Đặt thấp nhất (${info.lowestLevel})`;
      els.saThinkingHintBadge.classList.add('clickable');
    } else {
      els.saThinkingHintBadge.textContent = `Thấp nhất: ${info.lowestLevel} ✓`;
    }

    if (isChat) {
      const noLowNote = !info.supportedLevels.includes('low')
        ? `Model này không có <code>low</code>, mức thấp nhất là <strong>${info.lowestLevel}</strong>.`
        : `Mức thấp nhất của model là <strong>${info.lowestLevel}</strong>.`;
      els.saChatbotFastNote.innerHTML =
        `⚡ <strong>Chế độ Chatting:</strong> Sandbox rỗng 0ms quét code, khóa <code>plan</code> · ${noLowNote} Bạn vẫn có thể chọn mức thinking cao hơn (${info.supportedLevels.join(' / ')}) ngay bên dưới.`;
    }
  }

  function syncSubagentFormByTag(nextTag, { applyDefaults = false } = {}) {
    const tag = nextTag === 'chatbot' ? 'chatbot' : 'coding';
    const isChat = tag === 'chatbot';
    els.saTagInput.value = tag;
    els.saTagPicker.querySelectorAll('.sa-tag-option').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tag === tag);
    });
    els.saChatbotFastNote.classList.toggle('visible', isChat);
    els.saModeFieldWrap.style.display = isChat ? 'none' : '';
    els.saModeEffortGrid.style.gridTemplateColumns = isChat ? '1fr' : '';
    els.saEffortLabel.textContent = isChat ? 'Mức Thinking cho Chatting' : 'Mức Thinking (Effort)';
    els.saHandleInput.placeholder = isChat ? 'vd: @chat' : 'vd: @coder';
    els.saNameInput.placeholder = isChat ? 'vd: Bạn tám chuyện / Trợ lý nhanh' : 'vd: Chuyên gia Code';

    if (applyDefaults) {
      if (isChat) {
        els.saModeSelect.value = 'plan';
        els.saIncludeContextToggle.checked = false;
        syncSubagentThinkingControls({ preferLowest: true });
      } else {
        els.saModeSelect.value = 'auto';
        els.saIncludeContextToggle.checked = true;
        const curInfo = inspectClientModelThinking(els.saModelSelect.value);
        const codingDefaultEff = curInfo.isAuto
          ? 'high'
          : (curInfo.suffixThinking || (curInfo.supportedLevels.includes('high') ? 'high' : 'Default'));
        syncSubagentThinkingControls({ preferredEffort: codingDefaultEff });
      }
    } else {
      syncSubagentThinkingControls();
    }
  }

  function renderSubagentsList() {
    els.subagentsList.innerHTML = '';
    const filterTag = state.subagentsTagFilter || 'all';
    const visibleSubagents = state.subagents.filter((sa) => {
      if (filterTag === 'all') return true;
      return resolveSubagentTag(sa) === filterTag;
    });

    if (!visibleSubagents.length) {
      const empty = document.createElement('div');
      empty.style.cssText = 'font-size:12.5px;color:#8f9bb3;text-align:center;padding:10px 6px;';
      empty.textContent = state.subagents.length
        ? 'Không có Subagent nào thuộc nhóm tag đang lọc.'
        : 'Chưa có Subagent nào. Hãy tạo mới bên dưới hoặc bấm Khôi phục mẫu.';
      els.subagentsList.appendChild(empty);
      return;
    }

    visibleSubagents.forEach((sa) => {
      const saTag = resolveSubagentTag(sa);
      const isChat = saTag === 'chatbot';
      const row = document.createElement('div');
      row.className = 'skin-item';

      const info = document.createElement('div');
      info.className = 'skin-info';

      const nameRow = document.createElement('div');
      nameRow.className = 'skin-name-row';

      const badge = document.createElement('span');
      badge.className = 'skin-badge ' + (isChat ? 'json' : 'html');
      badge.textContent = '@' + sa.handle;

      const roleTag = document.createElement('span');
      roleTag.className = 'sa-role-tag ' + saTag;
      roleTag.textContent = isChat ? '💬 Chatting' : '🛠️ Coding';

      const nameSpan = document.createElement('span');
      nameSpan.className = 'skin-name';
      nameSpan.textContent = sa.name;

      nameRow.appendChild(badge);
      nameRow.appendChild(roleTag);
      nameRow.appendChild(nameSpan);

      const effPreview = resolveClientEffectiveThinking(sa, state.model);
      const thinkingText =
        sa.model === 'Auto' && sa.effort === 'Default' && isChat
          ? `auto-thấp-nhất (${effPreview.effort})`
          : effPreview.effort;
      const meta = document.createElement('div');
      meta.className = 'skin-meta';
      meta.textContent = isChat
        ? `⚡ Sandbox nhẹ · model: ${sa.model} · thinking: ${thinkingText}${sa.includeTabContext ? ' · kèm ngữ cảnh Tab' : ''}`
        : `model: ${sa.model} · ${sa.mode} · thinking: ${sa.effort}${sa.includeTabContext ? ' · kèm ngữ cảnh Tab' : ''}`;

      info.appendChild(nameRow);
      info.appendChild(meta);

      const actions = document.createElement('div');
      actions.className = 'skin-actions';

      const curTab = getCurrentTabMeta();
      const isPinnedHere = Boolean(curTab && curTab.activeSubagentHandle === sa.handle);

      const invokeBtn = document.createElement('button');
      invokeBtn.type = 'button';
      invokeBtn.className = 'btn-xs' + (isPinnedHere ? '' : ' primary');
      invokeBtn.textContent = isPinnedHere ? 'Bỏ ghim' : '📌 Ghim';
      invokeBtn.addEventListener('click', () => {
        setSubagentModalOpen(false);
        setStickySubagentForCurrentTab(isPinnedHere ? '' : sa.handle);
        els.promptInput.focus();
      });

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'btn-xs';
      editBtn.textContent = '✏️';
      editBtn.title = 'Sửa Subagent này';
      editBtn.addEventListener('click', () => {
        els.saEditIdInput.value = sa.id;
        els.saHandleInput.value = '@' + sa.handle;
        els.saNameInput.value = sa.name;
        ensureSaModelOptionExists(sa.model || 'Auto');
        els.saModelSelect.value = sa.model || 'Auto';
        els.saModeSelect.value = sa.mode || (isChat ? 'plan' : 'auto');
        syncSubagentFormByTag(saTag, { applyDefaults: false });
        syncSubagentThinkingControls({ preferredEffort: sa.effort || 'Default' });
        els.saIncludeContextToggle.checked = isChat ? Boolean(sa.includeTabContext) : (sa.includeTabContext !== false);
        els.saSystemPromptInput.value = sa.systemPrompt || '';
        els.saHandleInput.focus();
        showToast(`Đang chỉnh sửa @${sa.handle}`);
      });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn-xs danger';
      delBtn.textContent = '✕';
      delBtn.title = 'Xóa Subagent';
      delBtn.addEventListener('click', async () => {
        if (!window.confirm(`Xóa Subagent @${sa.handle}?`)) return;
        try {
          const res = await fetch(`/api/subagents?id=${encodeURIComponent(sa.id)}`, { method: 'DELETE' });
          const data = await res.json();
          if (res.ok) {
            state.subagents = data.subagents || [];
            state.tabs.forEach((t) => {
              if (t.activeSubagentHandle === sa.handle) t.activeSubagentHandle = '';
            });
            if (els.saEditIdInput.value === sa.id) clearSubagentForm();
            renderSubagentsList();
            renderQuickPrompts();
            syncHeaderSummary();
            showToast(`Đã xóa @${sa.handle}`);
          }
        } catch {
          showToast('Lỗi khi xóa Subagent');
        }
      });

      actions.appendChild(invokeBtn);
      actions.appendChild(editBtn);
      actions.appendChild(delBtn);
      row.appendChild(info);
      row.appendChild(actions);
      els.subagentsList.appendChild(row);
    });
  }

  function clearSubagentForm() {
    els.saEditIdInput.value = '';
    els.saHandleInput.value = '';
    els.saNameInput.value = '';
    els.saModelSelect.value = 'Auto';
    syncSubagentFormByTag('coding', { applyDefaults: true });
    els.saSystemPromptInput.value = '';
  }

  function insertSubagentPrefix(handle) {
    const curTab = getCurrentTabMeta();
    const isAlreadyPinned = Boolean(curTab && curTab.activeSubagentHandle === handle);
    hideSlashMenu();
    setStickySubagentForCurrentTab(isAlreadyPinned ? '' : handle);
    updateTokenDisplay();
    syncComposerActionState();
    els.promptInput.focus();
  }

    return { renderModelOptions, restoreCachedModelsSync, loadModels, loadSubagentsFromServer, renderCustomModelsList, syncSubagentThinkingControls, syncSubagentFormByTag, renderSubagentsList, clearSubagentForm, insertSubagentPrefix };
  };
})(typeof window !== 'undefined' ? window : globalThis);
