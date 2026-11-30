'use strict';

(function (global) {
  global.__POCKET_AGY_MODULES = global.__POCKET_AGY_MODULES || {};
  global.__POCKET_AGY_MODULES.createThinking = function createThinking(ctx) {
    const {
      els, state, showToast, getCurrentTabMeta,
      getActiveStickySubagent, syncHeaderSummary, renderTabBar, patchTabOnServer,
      autoResizeTextarea,
    } = ctx;

  // ===== TƯ DUY MODEL (GỌN NHẸ — TÁI SỬ DỤNG DỮ LIỆU ĐÃ TÍNH SẴN TỪ SERVER) =====
  const UI_THINKING_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
  const UI_FAMILY_FALLBACK = {
    'gemini-4-neon': ['low', 'medium', 'high', 'xhigh'],
    'gemini-4-hydrogen': ['low', 'medium', 'high', 'xhigh'],
    'gpt-oss-120b': ['medium'],
  };

  function inspectClientModelThinking(modelId) {
    const raw = typeof modelId === 'string' && modelId.trim() ? modelId.trim() : 'Auto';
    if (raw === 'Auto') {
      return {
        modelId: 'Auto',
        family: 'Auto',
        isAuto: true,
        supportsThinking: true,
        hasVariantSuffix: false,
        suffixThinking: null,
        supportedLevels: UI_THINKING_LEVELS.slice(),
        lowestLevel: 'low',
        variantsByLevel: {},
      };
    }
    if (/(?:^|[-_/:.])orchestrator(?:$|[-_/:.])/i.test(raw)) {
      return {
        modelId: raw,
        family: raw,
        isAuto: false,
        supportsThinking: false,
        hasVariantSuffix: false,
        suffixThinking: null,
        supportedLevels: [],
        lowestLevel: 'Default',
        variantsByLevel: {},
      };
    }

    const catalogIds = (Array.isArray(state.modelsList) ? state.modelsList : [])
      .map((m) => (m && typeof m.id === 'string' ? m.id.trim() : ''))
      .filter((id) => id && id !== 'Auto');

    const collectVariants = (fam) => {
      const pref = fam.toLowerCase() + '-';
      const map = {};
      for (const id of catalogIds) {
        const lower = id.toLowerCase();
        if (!lower.startsWith(pref)) continue;
        const tail = lower.slice(pref.length);
        if (UI_THINKING_LEVELS.includes(tail) && !map[tail]) map[tail] = id;
      }
      return map;
    };

    const suffixMatch = raw.match(/^(.+)-(low|medium|high|xhigh|max)$/i);
    if (suffixMatch) {
      const family = suffixMatch[1];
      const suffixThinking = suffixMatch[2].toLowerCase();
      const variantsByLevel = collectVariants(family);
      if (Object.keys(variantsByLevel).length === 0) {
        const known = UI_FAMILY_FALLBACK[family.toLowerCase()] || ['low', 'medium', 'high'];
        known.forEach((lvl) => {
          variantsByLevel[lvl] = lvl === suffixThinking ? raw : `${family}-${lvl}`;
        });
      }
      if (!variantsByLevel[suffixThinking]) variantsByLevel[suffixThinking] = raw;
      const supportedLevels = UI_THINKING_LEVELS.filter((lvl) => Boolean(variantsByLevel[lvl]));
      return {
        modelId: raw,
        family,
        isAuto: false,
        supportsThinking: true,
        hasVariantSuffix: true,
        suffixThinking,
        supportedLevels,
        lowestLevel: supportedLevels[0] || suffixThinking,
        variantsByLevel,
      };
    }

    const isStandalone = catalogIds.some((id) => id.toLowerCase() === raw.toLowerCase());
    const famVariants = !isStandalone ? collectVariants(raw) : {};
    if (!isStandalone && (Object.keys(famVariants).length > 0 || UI_FAMILY_FALLBACK[raw.toLowerCase()])) {
      const variantsByLevel = { ...famVariants };
      if (Object.keys(variantsByLevel).length === 0) {
        UI_FAMILY_FALLBACK[raw.toLowerCase()].forEach((lvl) => {
          variantsByLevel[lvl] = `${raw}-${lvl}`;
        });
      }
      const supportedLevels = UI_THINKING_LEVELS.filter((lvl) => Boolean(variantsByLevel[lvl]));
      const lowestLevel = supportedLevels[0] || 'low';
      return {
        modelId: variantsByLevel[lowestLevel] || raw,
        family: raw,
        isAuto: false,
        supportsThinking: true,
        hasVariantSuffix: true,
        suffixThinking: null,
        supportedLevels,
        lowestLevel,
        variantsByLevel,
      };
    }

    const serverMeta = state.modelsList.find((m) => m && m.id === raw);
    if (serverMeta && Array.isArray(serverMeta.supportedThinkingLevels)) {
      return {
        modelId: raw,
        family: serverMeta.family || raw,
        isAuto: false,
        supportsThinking: serverMeta.supportsThinking !== false,
        hasVariantSuffix: false,
        suffixThinking: serverMeta.suffixThinking || null,
        supportedLevels: serverMeta.supportedThinkingLevels.slice(),
        lowestLevel: serverMeta.lowestThinkingLevel || 'low',
        variantsByLevel: {},
      };
    }

    return {
      modelId: raw,
      family: raw,
      isAuto: false,
      supportsThinking: true,
      hasVariantSuffix: false,
      suffixThinking: null,
      supportedLevels: UI_THINKING_LEVELS.slice(),
      lowestLevel: 'low',
      variantsByLevel: {},
    };
  }

  function resolveSubagentTag(saOrMeta) {
    if (!saOrMeta) return 'coding';
    const rawT = typeof saOrMeta.tag === 'string' ? saOrMeta.tag.trim().toLowerCase() : '';
    if (rawT === 'chatbot' || rawT === 'chatting' || rawT === 'chat') return 'chatbot';
    if (rawT === 'coding') return 'coding';
    if (saOrMeta.handle) {
      const found = state.subagents.find((s) => s.handle === saOrMeta.handle);
      if (found) {
        const ft = typeof found.tag === 'string' ? found.tag.trim().toLowerCase() : '';
        if (ft === 'chatbot' || ft === 'chatting' || ft === 'chat') return 'chatbot';
        if (ft === 'coding') return 'coding';
      }
      if (/^(chat|chatbot|chatting|talk|tamsu|trochuyen|friend|buddy)([0-9_-]*)$/i.test(saOrMeta.handle)) {
        return 'chatbot';
      }
    }
    return 'coding';
  }

  function isChatbotSubagent(sa) {
    return Boolean(sa && resolveSubagentTag(sa) === 'chatbot');
  }

  function resolveClientEffectiveThinking(sa, tabModelFallback = 'Auto') {
    if (!sa) {
      return {
        model: tabModelFallback || 'Auto',
        effort: 'Default',
        info: inspectClientModelThinking(tabModelFallback || 'Auto'),
      };
    }
    const isChat = resolveSubagentTag(sa) === 'chatbot';
    const baseModel = sa.model && sa.model !== 'Auto' ? sa.model : (tabModelFallback || 'Auto');
    const info = inspectClientModelThinking(baseModel);
    if (!info.supportsThinking) {
      return { model: info.modelId, effort: 'Default', info };
    }
    const rawEff = typeof sa.effort === 'string' ? sa.effort.trim().toLowerCase() : 'default';
    if (UI_THINKING_LEVELS.includes(rawEff)) {
      let chosen = info.supportedLevels.includes(rawEff) ? rawEff : info.lowestLevel;
      if (!info.supportedLevels.includes(rawEff) && info.supportedLevels.length > 0) {
        const targetIdx = UI_THINKING_LEVELS.indexOf(rawEff);
        let bestDist = Infinity;
        info.supportedLevels.forEach((cand) => {
          const dist = Math.abs(UI_THINKING_LEVELS.indexOf(cand) - targetIdx);
          if (dist < bestDist) {
            bestDist = dist;
            chosen = cand;
          }
        });
      }
      const resolvedModel = info.hasVariantSuffix && info.variantsByLevel[chosen] ? info.variantsByLevel[chosen] : info.modelId;
      return { model: resolvedModel, effort: chosen, info };
    }
    if (isChat) {
      const lowest = info.lowestLevel || 'Default';
      const resolvedModel = info.hasVariantSuffix && info.variantsByLevel[lowest] ? info.variantsByLevel[lowest] : info.modelId;
      return { model: resolvedModel, effort: lowest, info };
    }
    return { model: info.modelId, effort: 'Default', info };
  }

  function syncStickySubagentUi() {
    const tab = getCurrentTabMeta();
    const stickySa = getActiveStickySubagent(tab);
    const isChat = isChatbotSubagent(stickySa);

    if (stickySa) {
      const tabModel = tab ? tab.model : state.model;
      const effResolved = resolveClientEffectiveThinking(stickySa, tabModel);
      const effModel = effResolved.model;
      const saSess = tab && tab.subagentSessions ? tab.subagentSessions[stickySa.handle] : null;
      const sidNote = saSess && saSess.sessionId ? ` · ⚡ #${saSess.sessionId.slice(0, 6)}` : ' · ⚡ Giữ ấm';
      const tagLabel = isChat ? '💬 Chatting' : '🛠️ Coding';
      els.stickySubagentLabel.textContent = `${tagLabel} · @${stickySa.handle} · ${effModel}${sidNote}`;
      els.stickySubagentBar.classList.toggle('is-chatbot', isChat);
      els.stickySubagentBar.classList.add('visible');
      els.unpinSubagentBtn.textContent = `✕ Thoát @${stickySa.handle}`;
      els.promptInput.placeholder = isChat
        ? `Trò chuyện với @${stickySa.handle} (thinking: ${effResolved.effort})...`
        : `Giao việc tiếp cho @${stickySa.handle} (không cần gõ lại @${stickySa.handle})...`;

      const saModelInfo =
        stickySa.model && stickySa.model !== 'Auto'
          ? inspectClientModelThinking(stickySa.model)
          : effResolved.info;
      els.stickyThinkingSelect.innerHTML = '';
      if (!saModelInfo.supportsThinking || saModelInfo.supportedLevels.length === 0) {
        els.stickyThinkingSelect.style.display = 'none';
      } else {
        els.stickyThinkingSelect.style.display = '';
        if (stickySa.model === 'Auto') {
          const autoOpt = document.createElement('option');
          autoOpt.value = 'Default';
          autoOpt.textContent = isChat ? `🧠 Auto (${effResolved.effort})` : '🧠 Default';
          els.stickyThinkingSelect.appendChild(autoOpt);
        } else if (!isChat) {
          const defOpt = document.createElement('option');
          defOpt.value = 'Default';
          defOpt.textContent = saModelInfo.suffixThinking ? `🧠 ${saModelInfo.suffixThinking}` : '🧠 Default';
          els.stickyThinkingSelect.appendChild(defOpt);
        }
        saModelInfo.supportedLevels.forEach((lvl) => {
          const opt = document.createElement('option');
          opt.value = lvl;
          opt.textContent = lvl === saModelInfo.lowestLevel ? `🧠 ${lvl} ⚡` : `🧠 ${lvl}`;
          els.stickyThinkingSelect.appendChild(opt);
        });
        const desiredStickyVal =
          stickySa.model === 'Auto'
            ? (UI_THINKING_LEVELS.includes(String(stickySa.effort || '').toLowerCase()) ? stickySa.effort.toLowerCase() : 'Default')
            : (isChat
                ? effResolved.effort
                : (UI_THINKING_LEVELS.includes(String(stickySa.effort || '').toLowerCase()) ? stickySa.effort.toLowerCase() : 'Default'));
        if (Array.from(els.stickyThinkingSelect.options).some((o) => o.value === desiredStickyVal)) {
          els.stickyThinkingSelect.value = desiredStickyVal;
        }
      }
    } else {
      els.stickySubagentBar.classList.remove('visible', 'is-chatbot');
      els.stickyThinkingSelect.style.display = 'none';
      els.promptInput.placeholder = 'Nhập yêu cầu (/ lệnh, @subagent)...';
    }

    if (stickySa && stickySa.model && stickySa.model !== 'Auto' && stickySa.model !== state.model) {
      els.modelSubagentHintText.textContent =
        `📌 Tab đang ghim @${stickySa.handle} (đang ưu tiên model riêng: ${stickySa.model}). Model chọn ở trên được lưu cho AI chính của Tab.`;
      els.applyModelToSubagentBtn.textContent = `Đổi @${stickySa.handle} → ${state.model}`;
      els.unpinSubagentFromSettingsBtn.textContent = `Thoát @${stickySa.handle}`;
      els.modelSubagentHint.classList.add('visible');
    } else {
      els.modelSubagentHint.classList.remove('visible');
    }

    els.quickBar.querySelectorAll('.subagent-quick-pill').forEach((btn) => {
      btn.classList.toggle('active', Boolean(stickySa && btn.dataset.handle === stickySa.handle));
    });
  }

  async function setStickySubagentForCurrentTab(nextHandle, { silent = false } = {}) {
    const tab = getCurrentTabMeta();
    if (!tab) return;
    const clean = typeof nextHandle === 'string' ? nextHandle.trim().replace(/^@+/, '').toLowerCase() : '';
    tab.activeSubagentHandle = clean;

    if (clean) {
      const stripped = els.promptInput.value.replace(new RegExp('^\\s*@' + clean + '\\s*', 'i'), '');
      if (stripped !== els.promptInput.value) {
        els.promptInput.value = stripped;
        autoResizeTextarea();
      }
    }

    syncHeaderSummary();
    renderTabBar();

    if (!silent) {
      if (clean) {
        showToast(`📌 Đã ghim @${clean} — nhắn liên tiếp không cần gõ lại!`);
      } else {
        showToast('Đã thoát Subagent · Quay về AI chính của Tab');
      }
    }

    await patchTabOnServer({
      id: tab.id,
      activeSubagentHandle: clean,
    });
  }

    return { inspectClientModelThinking, resolveSubagentTag, isChatbotSubagent, resolveClientEffectiveThinking, syncStickySubagentUi, setStickySubagentForCurrentTab };
  };
})(typeof window !== 'undefined' ? window : globalThis);
