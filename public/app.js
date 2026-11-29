// Copyright (c) 2026 Jhinh2k8 (Pocket AGY). Non-Commercial Use Only.
'use strict';

/**
 * Pocket AGY v1.1 — Main Frontend Controller
 * Hợp nhất logic Đa Tab, Cây Nhánh (Edit/Fork), Subagent, /btw, Điều phối đa Agent & Tối ưu Mobile/PWA.
 */
(function () {
  const STORAGE_KEYS = {
    cwd: 'pocket_agy_cwd',
    model: 'pocket_agy_model',
    modelsList: 'pocket_agy_models_list',
    mode: 'pocket_agy_mode',
    effort: 'pocket_agy_effort',
    sessionId: 'pocket_agy_session_id',
    quickPrompts: 'pocket_agy_quick_prompts',
    messages: 'pocket_agy_messages',
    activeTabId: 'pocket_agy_active_tab_id',
    copyAttachToCwd: 'pocket_agy_copy_attach_cwd',
    legacyMigrated: 'pocket_agy_v2_tabs_migrated',
  };

  const MAX_CLIENT_ATTACHMENT_BYTES = 50 * 1024 * 1024; // 50MB/file
  const INITIAL_MSG_WINDOW = 40;
  const MSG_WINDOW_STEP = 40;
  const MAX_INACTIVE_CACHED_TABS = 6;
  const DEFAULT_MODELS = [{ id: 'Auto', label: 'Auto (Mặc định)', maxContextTokens: 1048576 }];

  const DEFAULT_QUICK_PROMPTS = [
    'Tóm tắt cấu trúc dự án này',
    'Kiểm tra git status và git diff',
    'Tìm lỗi tiềm ẩn và đề xuất cách sửa',
    'Chạy test và giải thích kết quả',
    'Tiếp tục',
  ];

  const SLASH_COMMANDS = [
    { cmd: '/btw', desc: 'Hỏi nhanh bên lề (chạy song song khi đang bận, 0 tốn Context Tab)', isBtw: true },
    { cmd: '/compact', desc: 'Nén gọn lịch sử hội thoại để giải phóng Context Window' },
    { cmd: '/plan', desc: 'Lập kế hoạch chi tiết từng bước trước khi thực thi' },
    { cmd: '/boost', desc: 'Suy luận sâu đa chiều, lập chiến lược & kiểm chứng kỹ' },
    { cmd: '/goal', desc: 'Chạy tự chủ bền bỉ cho tới khi đạt trọn vẹn mục tiêu' },
    { cmd: '/learn', desc: 'Ghi nhớ quy tắc / kinh nghiệm vừa xử lý cho các phiên sau' },
    { cmd: '/grill-me', desc: 'Phỏng vấn tương tác để chốt thiết kế trước khi code' },
    { cmd: '/teamwork', desc: 'Phối hợp nhóm tác tử tự chủ cho dự án lớn' },
    { cmd: '/browser', desc: 'Tương tác hoặc kiểm thử giao diện web trên trình duyệt' },
    { cmd: '/schedule', desc: 'Đặt lịch chạy định kỳ hoặc hẹn giờ tác vụ' },
  ];

  // ===== Cấu hình Marked an toàn chống XSS & hỗ trợ nút Copy trên khối code =====
  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  if (window.marked) {
    const renderer = new window.marked.Renderer();

    renderer.html = function (token) {
      const raw = typeof token === 'string' ? token : (token && token.text) || '';
      return escapeHtml(raw);
    };

    renderer.link = function (tokenOrHref, _titleArg, textArg) {
      let href = '';
      let text = '';
      if (tokenOrHref && typeof tokenOrHref === 'object') {
        href = tokenOrHref.href || '';
        text = this.parser ? this.parser.parseInline(tokenOrHref.tokens || []) : escapeHtml(tokenOrHref.text || '');
      } else {
        href = tokenOrHref || '';
        text = textArg || '';
      }
      const safeHref = /^(https?:|mailto:|#)/i.test(href.trim()) ? escapeHtml(href.trim()) : '#';
      return '<a href="' + safeHref + '" target="_blank" rel="noopener noreferrer">' + text + '</a>';
    };

    renderer.code = function (tokenOrCode, infostring) {
      let codeText = '';
      let lang = '';
      if (tokenOrCode && typeof tokenOrCode === 'object') {
        codeText = tokenOrCode.text || '';
        lang = (tokenOrCode.lang || '').trim().split(/\s+/)[0];
      } else {
        codeText = tokenOrCode || '';
        lang = (infostring || '').trim().split(/\s+/)[0];
      }
      const langLabel = escapeHtml(lang || 'code');
      return (
        '<div class="code-block-wrap">' +
          '<div class="code-block-bar">' +
            '<span>' + langLabel + '</span>' +
            '<button type="button" class="copy-code-btn">Copy</button>' +
          '</div>' +
          '<pre><code>' + escapeHtml(codeText) + '</code></pre>' +
        '</div>'
      );
    };

    window.marked.setOptions({
      renderer,
      gfm: true,
      breaks: true,
    });
  }

  function renderMarkdownSafe(mdText) {
    if (!mdText) return '';
    if (window.marked && typeof window.marked.parse === 'function') {
      try {
        return window.marked.parse(mdText);
      } catch {
        // Fallback bên dưới
      }
    }
    return '<p>' + escapeHtml(mdText).replace(/\n/g, '<br/>') + '</p>';
  }

  function emptyBreakdown() {
    return {
      contextTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0,
    };
  }

  /**
   * Công thức chuẩn từ wire protocol của agy:
   * contextTokens = (u.cache_read_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.input_tokens || 0) + (u.output_tokens || 0)
   * Cập nhật GHI ĐÈ theo bước mới nhất có usage, TUYỆT ĐỐI KHÔNG cộng dồn!
   */
  function extractContextUsage(u) {
    if (!u || typeof u !== 'object') return null;
    const hasAny =
      u.cache_read_tokens !== undefined ||
      u.cache_creation_input_tokens !== undefined ||
      u.input_tokens !== undefined ||
      u.output_tokens !== undefined ||
      u.total_tokens !== undefined;
    if (!hasAny) return null;

    const cacheReadTokens = Math.max(0, Math.round(Number(u.cache_read_tokens) || 0));
    const cacheCreationTokens = Math.max(0, Math.round(Number(u.cache_creation_input_tokens) || 0));
    const inputTokens = Math.max(0, Math.round(Number(u.input_tokens) || 0));
    const outputTokens = Math.max(0, Math.round(Number(u.output_tokens) || 0));
    const thinkingTokens = Math.max(0, Math.round(Number(u.thinking_tokens) || 0));

    let contextTokens = cacheReadTokens + cacheCreationTokens + inputTokens + outputTokens;
    if (contextTokens === 0 && typeof u.total_tokens === 'number' && u.total_tokens > 0) {
      contextTokens = Math.max(0, Math.round(u.total_tokens));
    }
    if (contextTokens <= 0) return null;

    return {
      contextTokens,
      cacheReadTokens,
      cacheCreationTokens,
      inputTokens,
      outputTokens,
      thinkingTokens,
    };
  }

  function formatCompactTokens(n) {
    const num = Math.max(0, Math.round(Number(n) || 0));
    if (num === 0) return '0';
    if (num === 1048576 || num === 1000000) return '1M';
    if (num >= 1000000) {
      if (num % 1048576 === 0) return num / 1048576 + 'M';
      return (num / 1000000).toFixed(1).replace(/\.0$/, '') + 'M';
    }
    if (num >= 1000) {
      return (num / 1000).toFixed(1).replace(/\.0$/, '') + 'k';
    }
    return String(num);
  }

  function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / (1024 * 1024)).toFixed(2) + ' MB';
  }

  function formatRelativeTime(epochMs) {
    const diffSec = Math.max(0, Math.floor((Date.now() - (Number(epochMs) || Date.now())) / 1000));
    if (diffSec < 60) return 'vừa xong';
    if (diffSec < 3600) return Math.floor(diffSec / 60) + ' phút trước';
    if (diffSec < 86400) return Math.floor(diffSec / 3600) + ' giờ trước';
    return Math.floor(diffSec / 86400) + ' ngày trước';
  }

  function formatElapsedSeconds(ms) {
    const sec = Math.max(0, ms) / 1000;
    if (sec < 60) return sec.toFixed(1) + 's';
    const mins = Math.floor(sec / 60);
    const rem = (sec - mins * 60).toFixed(0).padStart(2, '0');
    return `${mins}m${rem}s`;
  }

  /**
   * Trình đọc luồng SSE dùng chung cho cả tiến trình chính (`/api/chat`, `/api/turn/stream`) và `/btw`.
   */
  async function readSseFrames(response, onPayload, onActivity) {
    if (!response.body) throw new Error('Trình duyệt không hỗ trợ ReadableStream.');
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let sseBuffer = '';

    const emitFrame = (rawFrame) => {
      const lines = rawFrame.split('\n');
      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        const rawJson = line.slice(5).trim();
        if (!rawJson) continue;
        let payload = null;
        try {
          payload = JSON.parse(rawJson);
        } catch {
          continue;
        }
        if (payload) onPayload(payload);
      }
    };

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (onActivity) onActivity();
      sseBuffer += decoder.decode(value, { stream: true });

      let sepIdx;
      while ((sepIdx = sseBuffer.indexOf('\n\n')) !== -1) {
        const frame = sseBuffer.slice(0, sepIdx);
        sseBuffer = sseBuffer.slice(sepIdx + 2);
        emitFrame(frame);
      }
    }

    sseBuffer += decoder.decode();
    if (sseBuffer.trim()) {
      emitFrame(sseBuffer);
    }
  }

  // ===== Phần tử DOM =====
  const els = {
    statusDot: document.getElementById('statusDot'),
    sessionBadge: document.getElementById('sessionBadge'),
    summaryLine: document.getElementById('summaryLine'),
    tokenBadgeBtn: document.getElementById('tokenBadgeBtn'),
    tokenBadgeCompact: document.getElementById('tokenBadgeCompact'),
    tokenBadgeFull: document.getElementById('tokenBadgeFull'),
    tokenPopover: document.getElementById('tokenPopover'),
    closeTokenPopoverBtn: document.getElementById('closeTokenPopoverBtn'),
    tokenProgressFill: document.getElementById('tokenProgressFill'),
    tokPopTotal: document.getElementById('tokPopTotal'),
    tokPopCacheRead: document.getElementById('tokPopCacheRead'),
    tokPopInput: document.getElementById('tokPopInput'),
    tokPopOutput: document.getElementById('tokPopOutput'),
    tokPopThinking: document.getElementById('tokPopThinking'),
    tokPopDraftRow: document.getElementById('tokPopDraftRow'),
    tokPopDraft: document.getElementById('tokPopDraft'),
    tokPopPercent: document.getElementById('tokPopPercent'),
    sendCompactNowBtn: document.getElementById('sendCompactNowBtn'),
    fillCompactBtn: document.getElementById('fillCompactBtn'),
    tabBarStrip: document.getElementById('tabBarStrip'),
    openTabsStrip: document.getElementById('openTabsStrip'),
    newTabBtn: document.getElementById('newTabBtn'),
    openTabsDrawerBtn: document.getElementById('openTabsDrawerBtn'),
    tabsCountBadge: document.getElementById('tabsCountBadge'),
    tabsModalBackdrop: document.getElementById('tabsModalBackdrop'),
    closeTabsModalBtn: document.getElementById('closeTabsModalBtn'),
    tabsSearchInput: document.getElementById('tabsSearchInput'),
    tabsFilterGroup: document.getElementById('tabsFilterGroup'),
    newTabInDrawerBtn: document.getElementById('newTabInDrawerBtn'),
    tabsArchiveList: document.getElementById('tabsArchiveList'),
    openSubagentModalTopBtn: document.getElementById('openSubagentModalTopBtn'),
    openSubagentsFromSettingsBtn: document.getElementById('openSubagentsFromSettingsBtn'),
    openCustomModelsBtn: document.getElementById('openCustomModelsBtn'),
    subagentModalBackdrop: document.getElementById('subagentModalBackdrop'),
    closeSubagentModalBtn: document.getElementById('closeSubagentModalBtn'),
    saModalTabs: document.getElementById('saModalTabs'),
    saPaneAgents: document.getElementById('saPane_agents'),
    saPaneModels: document.getElementById('saPane_models'),
    subagentsList: document.getElementById('subagentsList'),
    saTagFilterGroup: document.getElementById('saTagFilterGroup'),
    resetStarterSubagentsBtn: document.getElementById('resetStarterSubagentsBtn'),
    saEditIdInput: document.getElementById('saEditIdInput'),
    saTagInput: document.getElementById('saTagInput'),
    saTagPicker: document.getElementById('saTagPicker'),
    saChatbotFastNote: document.getElementById('saChatbotFastNote'),
    saHandleInput: document.getElementById('saHandleInput'),
    saNameInput: document.getElementById('saNameInput'),
    saModelSelect: document.getElementById('saModelSelect'),
    saModeEffortGrid: document.getElementById('saModeEffortGrid'),
    saModeFieldWrap: document.getElementById('saModeFieldWrap'),
    saModeSelect: document.getElementById('saModeSelect'),
    saEffortLabel: document.getElementById('saEffortLabel'),
    saThinkingHintBadge: document.getElementById('saThinkingHintBadge'),
    saEffortSelect: document.getElementById('saEffortSelect'),
    saSystemPromptInput: document.getElementById('saSystemPromptInput'),
    saIncludeContextToggle: document.getElementById('saIncludeContextToggle'),
    saveSubagentBtn: document.getElementById('saveSubagentBtn'),
    clearSubagentFormBtn: document.getElementById('clearSubagentFormBtn'),
    customModelIdInput: document.getElementById('customModelIdInput'),
    customModelLabelInput: document.getElementById('customModelLabelInput'),
    customModelMaxTokensInput: document.getElementById('customModelMaxTokensInput'),
    addCustomModelBtn: document.getElementById('addCustomModelBtn'),
    customModelsList: document.getElementById('customModelsList'),
    toggleSettingsArea: document.getElementById('toggleSettingsArea'),
    toggleSettingsBtn: document.getElementById('toggleSettingsBtn'),
    settingsChevron: document.getElementById('settingsChevron'),
    settingsPanel: document.getElementById('settingsPanel'),
    newSessionTopBtn: document.getElementById('newSessionTopBtn'),
    newSessionPanelBtn: document.getElementById('newSessionPanelBtn'),
    restartServerBtn: document.getElementById('restartServerBtn'),
    slotChip: document.getElementById('slotChip'),
    slotHeavy: document.getElementById('slotHeavy'),
    slotLight: document.getElementById('slotLight'),
    cwdInput: document.getElementById('cwdInput'),
    cwdChips: document.getElementById('cwdChips'),
    modelSelect: document.getElementById('modelSelect'),
    refreshModelsBtn: document.getElementById('refreshModelsBtn'),
    refreshIcon: document.getElementById('refreshIcon'),
    modelSubagentHint: document.getElementById('modelSubagentHint'),
    modelSubagentHintText: document.getElementById('modelSubagentHintText'),
    applyModelToSubagentBtn: document.getElementById('applyModelToSubagentBtn'),
    unpinSubagentFromSettingsBtn: document.getElementById('unpinSubagentFromSettingsBtn'),
    modeSelect: document.getElementById('modeSelect'),
    effortSelect: document.getElementById('effortSelect'),
    attachmentsStatsText: document.getElementById('attachmentsStatsText'),
    cleanupAttachmentsBtn: document.getElementById('cleanupAttachmentsBtn'),
    copyAttachToCwdToggle: document.getElementById('copyAttachToCwdToggle'),
    taskNotifyBox: document.getElementById('taskNotifyBox'),
    lanSecurityStatusText: document.getElementById('lanSecurityStatusText'),
  toggleLanQrBtn: document.getElementById('toggleLanQrBtn'),
  lanPinInput: document.getElementById('lanPinInput'),
  saveLanPinBtn: document.getElementById('saveLanPinBtn'),
  disableLanPinBtn: document.getElementById('disableLanPinBtn'),
  lanQrBox: document.getElementById('lanQrBox'),
  pwaBootBanner: document.getElementById('pwaBootBanner'),
  pwaAutoBootBtn: document.getElementById('pwaAutoBootBtn'),
  wakeLockRow: document.getElementById('wakeLockRow'),
  wakeLockStatusText: document.getElementById('wakeLockStatusText'),
  toggleWakeLockBtn: document.getElementById('toggleWakeLockBtn'),
  accountSelect: document.getElementById('accountSelect'),
  addAccountBtn: document.getElementById('addAccountBtn'),
  startOAuthBtn: document.getElementById('startOAuthBtn'),
  oauthFlowBox: document.getElementById('oauthFlowBox'),
  openOAuthUrlBtn: document.getElementById('openOAuthUrlBtn'),
  oauthCallbackInput: document.getElementById('oauthCallbackInput'),
  submitOAuthBtn: document.getElementById('submitOAuthBtn'),
  quotaChipBadge: document.getElementById('quotaChipBadge'),
  quotaGeminiText: document.getElementById('quotaGeminiText'),
  quotaThirdPartyText: document.getElementById('quotaThirdPartyText'),
  quotaFallbackBanner: document.getElementById('quotaFallbackBanner'),
  refreshQuotaBtn: document.getElementById('refreshQuotaBtn'),
  ramChipBadge: document.getElementById('ramChipBadge'),
  hwProfileStatusText: document.getElementById('hwProfileStatusText'),
  hwOverrideSelect: document.getElementById('hwOverrideSelect'),
  taskNotifyStatusText: document.getElementById('taskNotifyStatusText'),
    testTaskNotifyBtn: document.getElementById('testTaskNotifyBtn'),
    toggleTaskNotifyBtn: document.getElementById('toggleTaskNotifyBtn'),
    taskNotifyOptionsRow: document.getElementById('taskNotifyOptionsRow'),
    taskNotifyVibrateToggle: document.getElementById('taskNotifyVibrateToggle'),
    taskNotifyTtsToggle: document.getElementById('taskNotifyTtsToggle'),
    taskNotifyMinSecSelect: document.getElementById('taskNotifyMinSecSelect'),
    quickNotifyBox: document.getElementById('quickNotifyBox'),
    quickNotifyStatusText: document.getElementById('quickNotifyStatusText'),
    toggleQuickNotifyBtn: document.getElementById('toggleQuickNotifyBtn'),
    pwaInstallBox: document.getElementById('pwaInstallBox'),
    pwaStatusText: document.getElementById('pwaStatusText'),
    installPwaBtn: document.getElementById('installPwaBtn'),
    chatViewport: document.getElementById('chatViewport'),
    emptyState: document.getElementById('emptyState'),
    messagesList: document.getElementById('messagesList'),
    scrollBottomBtn: document.getElementById('scrollBottomBtn'),
    slashMenuPopup: document.getElementById('slashMenuPopup'),
    quickBar: document.getElementById('quickBar'),
    pendingAttachmentsBar: document.getElementById('pendingAttachmentsBar'),
    editBanner: document.getElementById('editBanner'),
    editBannerLabel: document.getElementById('editBannerLabel'),
    cancelEditBtn: document.getElementById('cancelEditBtn'),
    stickySubagentBar: document.getElementById('stickySubagentBar'),
    stickySubagentLabel: document.getElementById('stickySubagentLabel'),
    stickyThinkingSelect: document.getElementById('stickyThinkingSelect'),
    unpinSubagentBtn: document.getElementById('unpinSubagentBtn'),
    attachFileBtn: document.getElementById('attachFileBtn'),
    pasteClipboardBtn: document.getElementById('pasteClipboardBtn'),
    chatAttachmentInput: document.getElementById('chatAttachmentInput'),
    promptInput: document.getElementById('promptInput'),
    stopMainTurnMiniBtn: document.getElementById('stopMainTurnMiniBtn'),
    sendOrStopBtn: document.getElementById('sendOrStopBtn'),
    btwOverlayBackdrop: document.getElementById('btwOverlayBackdrop'),
    btwOverlayCard: document.getElementById('btwOverlayCard'),
    btwLiveParallelBadge: document.getElementById('btwLiveParallelBadge'),
    clearBtwHistoryBtn: document.getElementById('clearBtwHistoryBtn'),
    closeBtwOverlayBtn: document.getElementById('closeBtwOverlayBtn'),
    btwHistoryViewport: document.getElementById('btwHistoryViewport'),
    btwEmptyHint: document.getElementById('btwEmptyHint'),
    btwHistoryList: document.getElementById('btwHistoryList'),
    btwPromptInput: document.getElementById('btwPromptInput'),
    btwSendOrStopBtn: document.getElementById('btwSendOrStopBtn'),
    toast: document.getElementById('toast'),
  };

  function loadQuickPrompts() {
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.quickPrompts);
      if (!raw) return DEFAULT_QUICK_PROMPTS.slice();
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed.filter((x) => typeof x === 'string' && x.trim());
      }
    } catch {
      // ignore
    }
    return DEFAULT_QUICK_PROMPTS.slice();
  }

  function saveQuickPrompts() {
    try {
      localStorage.setItem(STORAGE_KEYS.quickPrompts, JSON.stringify(state.quickPrompts));
    } catch {
      // ignore
    }
  }

  // ===== Trạng thái ứng dụng Đa Tab =====
  const state = {
    activeTabId: localStorage.getItem(STORAGE_KEYS.activeTabId) || '',
    tabs: [],
    messagesByTab: new Map(), // LRU giới hạn RAM trên mobile
    renderLimitByTab: new Map(), // Cửa sổ hóa render tin nhắn dài
    tabRunners: new Map(),
    btwByTab: new Map(),
    runningTabIds: new Set(),
    slots: null,
    tabsDrawerFilter: 'all',
    subagentsTagFilter: 'all',
    cwd: localStorage.getItem(STORAGE_KEYS.cwd) || '/root/pocket-agy',
    model: localStorage.getItem(STORAGE_KEYS.model) || 'Auto',
    mode: localStorage.getItem(STORAGE_KEYS.mode) || 'auto',
    effort: localStorage.getItem(STORAGE_KEYS.effort) || 'Default',
    sessionId: '',
    contextTokens: 0,
    tokenBreakdown: emptyBreakdown(),
    modelsList: DEFAULT_MODELS.slice(),
    customModels: [],
    subagents: [],
    pendingAttachments: [],
    copyAttachToCwd: localStorage.getItem(STORAGE_KEYS.copyAttachToCwd) === '1',
    quickPrompts: loadQuickPrompts(),
    editingQuickPrompts: false,
    editing: null,
    msgSyncSeqByTab: new Map(),
    wakeLockSentinel: null,
    stickToBottom: true,
    slashMenuItems: [],
    slashActiveIndex: 0,
    serverBootId: '',
    pendingBootstrapPatch: null,
  };

  function setCachedTabMessages(tabId, msgs) {
    if (!tabId) return;
    if (state.messagesByTab.has(tabId)) {
      state.messagesByTab.delete(tabId);
    }
    state.messagesByTab.set(tabId, Array.isArray(msgs) ? msgs : []);

    if (state.messagesByTab.size <= MAX_INACTIVE_CACHED_TABS + 2) return;
    let inactiveCount = 0;
    for (const k of state.messagesByTab.keys()) {
      if (k !== state.activeTabId && !state.tabRunners.has(k) && !state.runningTabIds.has(k)) {
        inactiveCount += 1;
      }
    }
    if (inactiveCount <= MAX_INACTIVE_CACHED_TABS) return;
    for (const k of state.messagesByTab.keys()) {
      if (inactiveCount <= MAX_INACTIVE_CACHED_TABS) break;
      if (k !== state.activeTabId && !state.tabRunners.has(k) && !state.runningTabIds.has(k)) {
        state.messagesByTab.delete(k);
        inactiveCount -= 1;
      }
    }
  }

  function getTabRenderLimit(tabId) {
    return state.renderLimitByTab.get(tabId) || INITIAL_MSG_WINDOW;
  }

  function getModelContextLimit(modelId) {
    const target = modelId || 'Auto';
    const found = state.modelsList.find((m) => m && m.id === target);
    if (found && Number(found.maxContextTokens) > 0) {
      return Math.round(Number(found.maxContextTokens));
    }
    if (/claude/i.test(target)) return 200000;
    return 1048576;
  }

  function isActiveTabStreaming() {
    return Boolean(state.activeTabId && state.tabRunners.has(state.activeTabId));
  }

  function parseClientBtwCommand(rawText) {
    if (typeof rawText !== 'string') {
      return { isBtw: false, question: '', hasQuestion: false };
    }
    const m = rawText.match(/^\s*\/btw(?:\s+([\s\S]*))?$/i);
    if (!m) {
      return { isBtw: false, question: '', hasQuestion: false };
    }
    const question = (m[1] || '').trim();
    return { isBtw: true, question, hasQuestion: question.length > 0 };
  }

  function getTabBtwState(tabId) {
    const tid = tabId || state.activeTabId;
    if (!tid) return { items: [], loaded: false, activeStream: null };
    let st = state.btwByTab.get(tid);
    if (!st) {
      st = { items: [], loaded: false, activeStream: null };
      state.btwByTab.set(tid, st);
    }
    return st;
  }

  function isActiveTabBtwStreaming() {
    if (!state.activeTabId) return false;
    const st = state.btwByTab.get(state.activeTabId);
    return Boolean(st && st.activeStream);
  }

  function hasAnyStreamingTab() {
    return state.tabRunners.size > 0 || state.runningTabIds.size > 0;
  }

  async function acquireScreenWakeLock() {
    if (!hasAnyStreamingTab() || document.visibilityState !== 'visible') return;
    if (!navigator.wakeLock || typeof navigator.wakeLock.request !== 'function') return;
    if (state.wakeLockSentinel && !state.wakeLockSentinel.released) return;
    try {
      const sentinel = await navigator.wakeLock.request('screen');
      state.wakeLockSentinel = sentinel;
      sentinel.addEventListener('release', () => {
        if (state.wakeLockSentinel === sentinel) {
          state.wakeLockSentinel = null;
        }
      });
    } catch {
      // ignore
    }
  }

  function releaseScreenWakeLock(force = false) {
    if (!force && hasAnyStreamingTab() && document.visibilityState === 'visible') return;
    const sentinel = state.wakeLockSentinel;
    state.wakeLockSentinel = null;
    if (sentinel && typeof sentinel.release === 'function') {
      sentinel.release().catch(() => {});
    }
  }

  let toastTimer = null;
  function showToast(msg, durationMs = 2200) {
    els.toast.textContent = msg;
    els.toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => els.toast.classList.remove('show'), durationMs);
  }

  async function copyTextReliable(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        // fallback
      }
    }
    const temp = document.createElement('textarea');
    temp.value = text;
    temp.style.position = 'fixed';
    temp.style.opacity = '0';
    document.body.appendChild(temp);
    temp.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    document.body.removeChild(temp);
    if (ok) return true;

    try {
      const res = await fetch('/api/clipboard', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: String(text ?? '') }),
      });
      if (res.ok) {
        const data = await res.json().catch(() => ({}));
        if (data && data.ok) return true;
      }
    } catch {
      // ignore
    }
    return false;
  }

  // Xuất API chung đồng bộ ngay lập tức cho `/ui-customizer.js`
  window.PocketAgyApp = {
    showToast,
    copyTextReliable,
    formatBytes,
    setServerBootId(id) {
      state.serverBootId = id || '';
    },
    closeOverlaysForModal() {
      toggleSettings(false);
      els.tokenPopover.classList.remove('open');
    },
  };

  function getCurrentTabMeta() {
    return state.tabs.find((t) => t.id === state.activeTabId) || null;
  }

  function getActiveStickySubagent(tabObj) {
    const tab = tabObj || getCurrentTabMeta();
    if (!tab || !tab.activeSubagentHandle) return null;
    return state.subagents.find((s) => s.handle === tab.activeSubagentHandle) || null;
  }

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

  // ===== HIỂN THỊ TOKEN KIỂU GOOGLE AI STUDIO TRÊN HEADER =====
  function updateTokenDisplay() {
    const tab = getCurrentTabMeta();
    const stickySa = getActiveStickySubagent(tab);
    const saSess = stickySa && tab && tab.subagentSessions ? tab.subagentSessions[stickySa.handle] : null;
    const baseTokens = stickySa
      ? (saSess ? Number(saSess.contextTokens) || 0 : 0)
      : (tab ? Number(tab.contextTokens) || 0 : Number(state.contextTokens) || 0);
    const bd = stickySa
      ? (saSess && saSess.tokenBreakdown ? saSess.tokenBreakdown : emptyBreakdown())
      : (tab && tab.tokenBreakdown ? tab.tokenBreakdown : state.tokenBreakdown || emptyBreakdown());
    const activeModel =
      stickySa && stickySa.model && stickySa.model !== 'Auto'
        ? stickySa.model
        : (tab ? tab.model : state.model);
    const limit = getModelContextLimit(activeModel);

    const rawInputText = els.promptInput.value || '';
    const isBtwDraft = parseClientBtwCommand(rawInputText).isBtw;
    const draftTokens = !isBtwDraft && rawInputText.length > 0 ? Math.ceil(rawInputText.length / 3.8) : 0;
    const displayedTokens = baseTokens + draftTokens;
    const approxPrefix = draftTokens > 0 ? '~' : '';

    const compactLimit = formatCompactTokens(limit);
    if (displayedTokens === 0) {
      els.tokenBadgeCompact.textContent = `0 / ${compactLimit}`;
      els.tokenBadgeFull.textContent = `0 / ${compactLimit}`;
    } else {
      els.tokenBadgeCompact.textContent = `${approxPrefix}${formatCompactTokens(displayedTokens)} / ${compactLimit}`;
      els.tokenBadgeFull.textContent = `${approxPrefix}${displayedTokens.toLocaleString('en-US')} / ${limit.toLocaleString('en-US')}`;
    }

    const ratio = limit > 0 ? displayedTokens / limit : 0;
    const isDanger = displayedTokens > 200000 || ratio > 0.85;
    const isWarn = !isDanger && (displayedTokens > 130000 || ratio > 0.65);

    els.tokenBadgeBtn.classList.toggle('danger', isDanger);
    els.tokenBadgeBtn.classList.toggle('warn', isWarn);

    const pct = Math.min(100, Math.max(0, ratio * 100));
    els.tokenProgressFill.style.width = `${pct.toFixed(1)}%`;
    els.tokenProgressFill.classList.toggle('danger', isDanger);
    els.tokenProgressFill.classList.toggle('warn', isWarn);

    els.tokPopTotal.textContent = `${baseTokens.toLocaleString('en-US')} / ${limit.toLocaleString('en-US')}`;
    const cacheExtra =
      bd.cacheCreationTokens > 0
        ? ` (+${bd.cacheCreationTokens.toLocaleString('en-US')} tạo cache)`
        : '';
    els.tokPopCacheRead.textContent = `${(bd.cacheReadTokens || 0).toLocaleString('en-US')}${cacheExtra}`;
    els.tokPopInput.textContent = (bd.inputTokens || 0).toLocaleString('en-US');
    els.tokPopOutput.textContent = (bd.outputTokens || 0).toLocaleString('en-US');
    els.tokPopThinking.textContent = (bd.thinkingTokens || 0).toLocaleString('en-US');

    if (draftTokens > 0) {
      els.tokPopDraftRow.style.display = 'flex';
      els.tokPopDraft.textContent = `+${draftTokens.toLocaleString('en-US')}`;
    } else {
      els.tokPopDraftRow.style.display = 'none';
    }

    const warnNote = isDanger
      ? ' · Sắp chạm ngưỡng 256k!'
      : (isWarn ? ' · Nên cân nhắc /compact' : '');
    els.tokPopPercent.textContent = `${(ratio * 100).toFixed(1)}%${warnNote}`;
  }

  // ===== SMART SLOT POLLING (TIẾT KIỆM PIN MOBILE — TẮT POLL KHI RẢNH) =====
  let slotPollTimer = null;

  function shouldKeepSlotPolling() {
    if (document.hidden) return false;
    if (hasAnyStreamingTab() || isActiveTabBtwStreaming()) return true;
    const s = state.slots;
    return Boolean(s && ((s.heavy && s.heavy.used > 0) || (s.light && s.light.used > 0)));
  }

  function syncSlotPollTimer() {
    const need = shouldKeepSlotPolling();
    if (need && !slotPollTimer) {
      slotPollTimer = setInterval(() => {
        if (!shouldKeepSlotPolling()) {
          clearInterval(slotPollTimer);
          slotPollTimer = null;
          return;
        }
        refreshSlotChip();
      }, 5000);
    } else if (!need && slotPollTimer) {
      clearInterval(slotPollTimer);
      slotPollTimer = null;
    }
  }

  function renderSlotChip(slots) {
    if (!slots || !slots.heavy || !slots.light) return;
    state.slots = slots;
    const paint = (el, icon, s) => {
      const used = Number(s.used) || 0;
      const max = Number(s.max) || 0;
      const isFull = max > 0 && used >= max;
      el.textContent = `${icon} ${used}/${max}`;
      el.classList.toggle('busy', used > 0 && !isFull);
      el.classList.toggle('full', isFull);
    };
    paint(els.slotHeavy, '🔥', slots.heavy);
    paint(els.slotLight, '🍃', slots.light);
    const totalUsed = (Number(slots.heavy.used) || 0) + (Number(slots.light.used) || 0);
    const anyFull =
      (slots.heavy.max > 0 && slots.heavy.used >= slots.heavy.max) ||
      (slots.light.max > 0 && slots.light.used >= slots.light.max);
    els.slotChip.classList.toggle('any-busy', totalUsed > 0);
    els.slotChip.classList.toggle('any-full', anyFull);
    syncSlotPollTimer();
  }

  async function refreshSlotChip() {
    if (document.hidden) return;
    try {
      const r = await fetch('/api/turn/status', { cache: 'no-store' });
      if (r.ok) {
        const d = await r.json();
        if (d && d.slots) renderSlotChip(d.slots);
      }
    } catch {
      // ignore offline
    }
  }

  // ===== ĐỒNG BỘ HEADER, COMPOSER & CÀI ĐẶT =====
  function syncComposerActionState() {
    const streamingHere = isActiveTabStreaming();
    const btwDraft = parseClientBtwCommand(els.promptInput.value);
    const btwStreamingHere = isActiveTabBtwStreaming();
    els.statusDot.classList.toggle('busy', hasAnyStreamingTab() || btwStreamingHere);
    syncSlotPollTimer();

    if (els.btwLiveParallelBadge) {
      els.btwLiveParallelBadge.classList.toggle('visible', streamingHere);
    }

    if (btwDraft.isBtw) {
      els.sendOrStopBtn.className = 'action-btn btw';
      els.sendOrStopBtn.textContent = btwDraft.hasQuestion ? 'Hỏi /btw' : 'Mở /btw';
      els.sendOrStopBtn.disabled = btwDraft.hasQuestion ? btwStreamingHere : false;
      els.stopMainTurnMiniBtn.classList.toggle('visible', streamingHere);
      els.stopMainTurnMiniBtn.disabled = false;
      if (streamingHere) acquireScreenWakeLock();
      else releaseScreenWakeLock();
      return;
    }

    els.stopMainTurnMiniBtn.classList.remove('visible');

    if (streamingHere) {
      els.sendOrStopBtn.className = 'action-btn stop';
      els.sendOrStopBtn.textContent = 'Dừng';
      els.sendOrStopBtn.disabled = false;
      acquireScreenWakeLock();
    } else {
      els.sendOrStopBtn.className = 'action-btn send';
      els.sendOrStopBtn.textContent = state.editing ? 'Gửi lại' : 'Gửi';
      const uploadingAny = state.pendingAttachments.some((a) => a.uploading);
      const hasReadyAttach = state.pendingAttachments.some((a) => !a.uploading && a.id);
      els.sendOrStopBtn.disabled = uploadingAny || (!els.promptInput.value.trim() && !hasReadyAttach);
      releaseScreenWakeLock();
    }
  }

  function syncHeaderSummary() {
    const tab = getCurrentTabMeta();
    if (tab) {
      state.cwd = tab.cwd || state.cwd;
      state.model = tab.model || state.model;
      state.mode = tab.mode || state.mode;
      state.effort = tab.effort || state.effort;
      state.sessionId = tab.sessionId || '';
      state.contextTokens = Number(tab.contextTokens) || 0;
      state.tokenBreakdown = tab.tokenBreakdown || emptyBreakdown();
    }

    const stickySa = getActiveStickySubagent(tab);
    const stickyIsChat = isChatbotSubagent(stickySa);
    if (stickySa) {
      const saSess = tab && tab.subagentSessions ? tab.subagentSessions[stickySa.handle] : null;
      const sidShort = saSess && saSess.sessionId ? ' #' + saSess.sessionId.slice(0, 6) : '';
      const icon = stickyIsChat ? '💬' : '🛠️';
      els.sessionBadge.textContent = `${icon} @${stickySa.handle}${sidShort}`;
      els.sessionBadge.title =
        saSess && saSess.sessionId
          ? `Đang ghim @${stickySa.handle} [${stickyIsChat ? 'Chatbot' : 'Coding'}] · Session: ${saSess.sessionId}`
          : `Đang ghim @${stickySa.handle} [${stickyIsChat ? 'Chatbot' : 'Coding'}] (phiên mới)`;
    } else if (state.sessionId) {
      els.sessionBadge.textContent = '#' + state.sessionId.slice(0, 8);
      els.sessionBadge.title = 'Session ID: ' + state.sessionId;
    } else {
      els.sessionBadge.textContent = 'Phiên mới';
      els.sessionBadge.title = 'Chưa có phiên';
    }
    els.sessionBadge.classList.toggle('is-subagent', Boolean(stickySa && !stickyIsChat));
    els.sessionBadge.classList.toggle('is-chatbot', Boolean(stickySa && stickyIsChat));
    els.sessionBadge.classList.toggle('is-active-session', Boolean(!stickySa && state.sessionId));

    const normalizedCwd = String(state.cwd || '/root/pocket-agy').replace(/\/+$/, '') || '/';
    const cwdParts = normalizedCwd.split('/').filter(Boolean);
    const compactCwd =
      normalizedCwd.length <= 18
        ? normalizedCwd
        : (cwdParts.length >= 2 ? `…/${cwdParts[cwdParts.length - 1]}` : '…' + normalizedCwd.slice(-16));
    const rawEffectiveModel =
      stickySa && stickySa.model && stickySa.model !== 'Auto'
        ? stickySa.model
        : (state.model || 'Auto');
    const shortModel = String(rawEffectiveModel).replace(/^openrouter\//i, '');
    const modePart = state.mode && state.mode !== 'auto' ? ` · ${state.mode}` : '';
    const effortPart = stickyIsChat
      ? ` · ${stickySa.effort && stickySa.effort !== 'Default' ? stickySa.effort : 'low'}`
      : (state.effort && state.effort !== 'Default' ? ` · ${state.effort}` : '');
    els.summaryLine.textContent = stickyIsChat
      ? `💬 Chatbot nhẹ · ${shortModel}${effortPart}`
      : `📁 ${compactCwd} · ${shortModel}${modePart}${effortPart}`;
    els.summaryLine.title = stickyIsChat
      ? `Chế độ Chatbot nhẹ (@${stickySa.handle}) · model: ${rawEffectiveModel}${effortPart} (Chạm để đóng/mở cài đặt)`
      : `${state.cwd} · mode: ${state.mode} · model: ${
          stickySa ? `@${stickySa.handle} (${rawEffectiveModel})` : rawEffectiveModel
        }${effortPart} (Chạm để đóng/mở cài đặt)`;

    if (document.activeElement !== els.cwdInput) {
      els.cwdInput.value = state.cwd;
    }
    if (['plan', 'accept-edits', 'auto'].includes(state.mode)) {
      els.modeSelect.value = state.mode;
    }
    if (['Default', 'low', 'medium', 'high', 'xhigh', 'max'].includes(state.effort)) {
      els.effortSelect.value = state.effort;
    }
    const hasModelOption = Array.from(els.modelSelect.options).some((opt) => opt.value === state.model);
    if (hasModelOption) {
      els.modelSelect.value = state.model;
    } else if (state.model) {
      renderModelOptions(state.modelsList);
    }

    els.cwdChips.querySelectorAll('.chip').forEach((chip) => {
      chip.classList.toggle('active', chip.dataset.cwd === state.cwd);
    });

    updateTokenDisplay();
    syncStickySubagentUi();
    syncComposerActionState();
  }

  let metaPatchTimer = null;
  let configPatchSeq = 0;
  let pendingTabConfigSnapshot = null;
  const inFlightConfigByTab = new Map();

  async function flushPendingTabConfigPatch() {
    if (metaPatchTimer !== null) {
      clearTimeout(metaPatchTimer);
      metaPatchTimer = null;
    }
    if (!pendingTabConfigSnapshot) return null;
    const snapshot = pendingTabConfigSnapshot;
    pendingTabConfigSnapshot = null;

    try {
      const res = await fetch('/api/tabs', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: snapshot.id,
          cwd: snapshot.cwd,
          model: snapshot.model,
          mode: snapshot.mode,
          effort: snapshot.effort,
        }),
      });
      const data = await res.json().catch(() => ({}));
      const latestPending = inFlightConfigByTab.get(snapshot.id);
      if (latestPending && latestPending.seq === snapshot.seq) {
        inFlightConfigByTab.delete(snapshot.id);
      }
      if (!res.ok) {
        showToast(data.error || 'Không thể lưu cài đặt Tab');
        return null;
      }
      if (!inFlightConfigByTab.has(snapshot.id) && data && Array.isArray(data.tabs)) {
        applyServerTabsIndex(data);
        syncHeaderSummary();
      }
      return data;
    } catch {
      const latestPending = inFlightConfigByTab.get(snapshot.id);
      if (latestPending && latestPending.seq === snapshot.seq) {
        inFlightConfigByTab.delete(snapshot.id);
      }
      return null;
    }
  }

  function applyActiveTabConfigPatch(patch = {}, { immediate = true } = {}) {
    if (patch.cwd !== undefined) {
      state.cwd = String(patch.cwd).trim() || '/root/pocket-agy';
      try {
        localStorage.setItem(STORAGE_KEYS.cwd, state.cwd);
      } catch {}
    }
    if (patch.model !== undefined) {
      state.model = String(patch.model).trim() || 'Auto';
      try {
        localStorage.setItem(STORAGE_KEYS.model, state.model);
      } catch {}
    }
    if (patch.mode !== undefined && ['plan', 'accept-edits', 'auto'].includes(patch.mode)) {
      state.mode = patch.mode;
      try {
        localStorage.setItem(STORAGE_KEYS.mode, state.mode);
      } catch {}
    }
    if (patch.effort !== undefined && ['Default', 'low', 'medium', 'high', 'xhigh', 'max'].includes(patch.effort)) {
      state.effort = patch.effort;
      try {
        localStorage.setItem(STORAGE_KEYS.effort, state.effort);
      } catch {}
    }

    const tab = getCurrentTabMeta();
    if (!tab) {
      state.pendingBootstrapPatch = {
        ...(state.pendingBootstrapPatch || {}),
        ...(patch.cwd !== undefined ? { cwd: state.cwd } : {}),
        ...(patch.model !== undefined ? { model: state.model } : {}),
        ...(patch.mode !== undefined ? { mode: state.mode } : {}),
        ...(patch.effort !== undefined ? { effort: state.effort } : {}),
      };
      syncHeaderSummary();
      return Promise.resolve(null);
    }

    tab.cwd = state.cwd;
    tab.model = state.model;
    tab.mode = state.mode;
    tab.effort = state.effort;

    configPatchSeq += 1;
    const snapshot = {
      seq: configPatchSeq,
      id: tab.id,
      cwd: state.cwd,
      model: state.model,
      mode: state.mode,
      effort: state.effort,
    };
    pendingTabConfigSnapshot = snapshot;
    inFlightConfigByTab.set(tab.id, snapshot);

    syncHeaderSummary();

    if (metaPatchTimer !== null) {
      clearTimeout(metaPatchTimer);
      metaPatchTimer = null;
    }
    if (immediate) {
      return flushPendingTabConfigPatch();
    }
    metaPatchTimer = setTimeout(() => {
      flushPendingTabConfigPatch();
    }, 250);
    return Promise.resolve(null);
  }

  function toggleSettings(forceState) {
    const nextOpen =
      typeof forceState === 'boolean'
        ? forceState
        : !els.settingsPanel.classList.contains('open');
    els.settingsPanel.classList.toggle('open', nextOpen);
    els.toggleSettingsBtn.setAttribute('aria-expanded', String(nextOpen));
    els.toggleSettingsBtn.classList.toggle('active', nextOpen);
    els.summaryLine.classList.toggle('active', nextOpen);
    els.settingsChevron.textContent = nextOpen ? '▴' : '▾';
    if (nextOpen) {
      els.tokenPopover.classList.remove('open');
      refreshAttachmentsStats();
    }
  }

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

  function renderTabBar() {
    els.openTabsStrip.innerHTML = '';
    const openTabs = state.tabs.filter((t) => !t.archived);
    els.tabsCountBadge.textContent = String(state.tabs.length || 1);

    openTabs.forEach((tab) => {
      const isActive = tab.id === state.activeTabId;
      const isRunning = state.runningTabIds.has(tab.id) || state.tabRunners.has(tab.id);

      const pill = document.createElement('div');
      pill.className = 'tab-pill' + (isActive ? ' active' : '');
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

      pill.addEventListener('click', () => {
        if (state.activeTabId !== tab.id) {
          switchTab(tab.id);
        }
      });

      pill.addEventListener('dblclick', (e) => {
        e.stopPropagation();
        promptRenameTab(tab);
      });

      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'tab-pill-close';
      closeBtn.textContent = '✕';
      closeBtn.title = 'Đóng Tab vào kho lưu trữ (📚)';
      closeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        archiveOrRestoreTab(tab.id, true);
      });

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
    if (pendingTabConfigSnapshot) {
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
    if (pendingTabConfigSnapshot) {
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
    if (pendingTabConfigSnapshot) {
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

  // ===== QUICK PROMPTS + SUBAGENT CHIPS =====
  function renderQuickPrompts() {
    els.quickBar.innerHTML = '';
    els.quickBar.classList.toggle('editing', state.editingQuickPrompts);

    const curTab = getCurrentTabMeta();
    const curBtwSt = state.activeTabId ? state.btwByTab.get(state.activeTabId) : null;
    const btwCount = curBtwSt ? curBtwSt.items.length + (curBtwSt.activeStream ? 1 : 0) : 0;
    const btwQuickBtn = document.createElement('button');
    btwQuickBtn.type = 'button';
    btwQuickBtn.className = 'btw-quick-pill' + (curBtwSt && curBtwSt.activeStream ? ' has-active' : '');
    const btwLbl = document.createElement('span');
    btwLbl.textContent = curBtwSt && curBtwSt.activeStream ? '⏳ /btw' : '💬 /btw';
    btwQuickBtn.appendChild(btwLbl);
    if (btwCount > 0) {
      const cntSpan = document.createElement('span');
      cntSpan.className = 'btw-quick-count';
      cntSpan.textContent = String(btwCount);
      btwQuickBtn.appendChild(cntSpan);
    }
    btwQuickBtn.title = 'Hỏi nhanh bên lề (/btw) — Không ngắt tiến trình đang chạy & không làm phình Context Window';
    btwQuickBtn.addEventListener('click', () => {
      const curDraft = els.promptInput.value;
      const parsedBtw = parseClientBtwCommand(curDraft);
      if (parsedBtw.isBtw) {
        handleBtwFromMainComposer();
        return;
      }
      let prefill = '';
      if (curDraft.trim() && !curDraft.trim().startsWith('/') && !curDraft.trim().startsWith('@')) {
        prefill = curDraft.trim();
        els.promptInput.value = '';
        autoResizeTextarea();
        updateTokenDisplay();
        syncComposerActionState();
      }
      setBtwOverlayOpen(true, { focusInput: true, prefill });
    });
    els.quickBar.appendChild(btwQuickBtn);

    state.subagents.forEach((sa) => {
      const saTag = resolveSubagentTag(sa);
      const isChat = saTag === 'chatbot';
      const saBtn = document.createElement('button');
      saBtn.type = 'button';
      saBtn.className =
        `subagent-quick-pill tag-${saTag}` +
        (curTab && curTab.activeSubagentHandle === sa.handle ? ' active' : '');
      saBtn.dataset.handle = sa.handle;

      const labelSpan = document.createElement('span');
      labelSpan.textContent = `${isChat ? '💬' : '🛠️'} @${sa.handle}`;
      const tagBadge = document.createElement('span');
      tagBadge.className = 'quick-sa-tag';
      tagBadge.textContent = isChat ? 'Chat' : 'Code';

      saBtn.appendChild(labelSpan);
      saBtn.appendChild(tagBadge);
      saBtn.title = `[${isChat ? 'Chatbot nhẹ' : 'Coding Agent'}] ${sa.name} (${sa.model}) — Chạm để ghim / bỏ ghim`;
      saBtn.addEventListener('click', () => insertSubagentPrefix(sa.handle));
      els.quickBar.appendChild(saBtn);
    });

    state.quickPrompts.forEach((promptText, idx) => {
      const wrap = document.createElement('div');
      wrap.className = 'quick-pill-wrap';

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'quick-pill';
      btn.textContent = promptText;
      btn.addEventListener('click', () => {
        const cur = els.promptInput.value;
        els.promptInput.value =
          cur && !cur.endsWith(' ') && !cur.endsWith('\n')
            ? cur + ' ' + promptText
            : cur + promptText;
        autoResizeTextarea();
        updateTokenDisplay();
        syncComposerActionState();
        els.promptInput.focus();
      });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'quick-del';
      delBtn.textContent = '✕';
      delBtn.title = 'Xóa nút lệnh nhanh này';
      delBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        state.quickPrompts.splice(idx, 1);
        saveQuickPrompts();
        renderQuickPrompts();
      });

      wrap.appendChild(btn);
      wrap.appendChild(delBtn);
      els.quickBar.appendChild(wrap);
    });

    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'quick-manage-btn';
    addBtn.textContent = '+ Thêm';
    addBtn.addEventListener('click', () => {
      const candidate = window.prompt('Nhập nội dung nút lệnh nhanh mới:', els.promptInput.value.trim());
      if (candidate && candidate.trim()) {
        state.quickPrompts.push(candidate.trim());
        saveQuickPrompts();
        renderQuickPrompts();
      }
    });
    els.quickBar.appendChild(addBtn);

    if (state.quickPrompts.length > 0) {
      const editToggle = document.createElement('button');
      editToggle.type = 'button';
      editToggle.className = 'quick-manage-btn';
      editToggle.textContent = state.editingQuickPrompts ? 'Xong' : 'Sửa';
      editToggle.addEventListener('click', () => {
        state.editingQuickPrompts = !state.editingQuickPrompts;
        renderQuickPrompts();
      });
      els.quickBar.appendChild(editToggle);
    }
  }

  // ===== UPLOAD FILE ĐÍNH KÈM (📎 STREAMING 50MB/FILE) =====
  function renderPendingAttachments() {
    els.pendingAttachmentsBar.innerHTML = '';
    els.pendingAttachmentsBar.classList.toggle('visible', state.pendingAttachments.length > 0);

    state.pendingAttachments.forEach((att) => {
      const chip = document.createElement('div');
      chip.className = 'attachment-chip' + (att.uploading ? ' uploading' : '');

      if (att.isImage && att.previewUrl) {
        const img = document.createElement('img');
        img.className = 'attachment-thumb';
        img.src = att.previewUrl;
        img.alt = att.name;
        chip.appendChild(img);
      } else {
        const icon = document.createElement('span');
        icon.textContent = att.uploading ? '⏳' : '📎';
        chip.appendChild(icon);
      }

      const nameSpan = document.createElement('span');
      nameSpan.className = 'attachment-name';
      nameSpan.textContent = att.name;
      nameSpan.title = `${att.name} (${formatBytes(att.size)})`;
      chip.appendChild(nameSpan);

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'attachment-remove-btn';
      removeBtn.textContent = '✕';
      removeBtn.title = 'Gỡ tệp đính kèm này';
      removeBtn.addEventListener('click', async () => {
        if (att.abortCtrl) att.abortCtrl.abort();
        state.pendingAttachments = state.pendingAttachments.filter((x) => x.tempId !== att.tempId);
        renderPendingAttachments();
        syncComposerActionState();
        if (att.id && !att.fromEdit) {
          await fetch(`/api/attachments?id=${encodeURIComponent(att.id)}`, { method: 'DELETE' }).catch(() => {});
          refreshAttachmentsStats();
        }
      });

      chip.appendChild(removeBtn);
      els.pendingAttachmentsBar.appendChild(chip);
    });
  }

  async function uploadFilesToServer(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return;

    for (const file of files) {
      if (file.size > MAX_CLIENT_ATTACHMENT_BYTES) {
        showToast(`File "${file.name}" vượt quá giới hạn 50MB!`);
        continue;
      }
      if (file.size === 0) {
        showToast(`File "${file.name}" bị trống (0 byte).`);
        continue;
      }

      const tempId = 'tmp_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
      const abortCtrl = new AbortController();
      const entry = {
        tempId,
        uploading: true,
        abortCtrl,
        id: '',
        name: file.name || 'attachment.bin',
        size: file.size,
        mime: file.type || 'application/octet-stream',
        isImage: /^image\/(png|jpeg|jpg|webp|gif|avif)$/i.test(file.type || ''),
        previewUrl: '',
      };

      state.pendingAttachments.push(entry);
      renderPendingAttachments();
      syncComposerActionState();

      try {
        const headers = {
          'Content-Type': file.type || 'application/octet-stream',
          'X-Filename': encodeURIComponent(file.name || 'attachment.bin'),
        };
        if (state.copyAttachToCwd && state.cwd) {
          headers['X-Copy-To-Cwd'] = '1';
          headers['X-Cwd'] = encodeURIComponent(state.cwd);
        }

        const res = await fetch('/api/attachments', {
          method: 'POST',
          headers,
          body: file,
          signal: abortCtrl.signal,
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.attachment) {
          state.pendingAttachments = state.pendingAttachments.filter((x) => x.tempId !== tempId);
          showToast(data.error || `Lỗi tải file ${file.name}`);
        } else {
          entry.uploading = false;
          entry.abortCtrl = null;
          entry.id = data.attachment.id;
          entry.name = data.attachment.name;
          entry.size = data.attachment.size;
          entry.mime = data.attachment.mime;
          entry.isImage = Boolean(data.attachment.isImage);
          entry.previewUrl = data.attachment.previewUrl || '';
          entry.cwdCopied = Boolean(data.attachment.cwdCopied);
        }
      } catch {
        state.pendingAttachments = state.pendingAttachments.filter((x) => x.tempId !== tempId);
        if (!abortCtrl.signal.aborted) {
          showToast(`Mất kết nối khi tải file ${file.name}`);
        }
      }

      renderPendingAttachments();
      syncComposerActionState();
    }
    refreshAttachmentsStats();
  }

  async function refreshAttachmentsStats() {
    try {
      const res = await fetch('/api/attachments/stats', { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      els.attachmentsStatsText.textContent = `📎 Kho đính kèm: ${data.count || 0} file · ${data.formattedSize || formatBytes(data.totalBytes || 0)}`;
    } catch {
      // ignore
    }
  }

  // ===== MENU NỔI GỢI Ý LỆNH `/` & `@SUBAGENT` =====
  function hideSlashMenu() {
    state.slashMenuItems = [];
    els.slashMenuPopup.classList.remove('open');
    els.slashMenuPopup.innerHTML = '';
  }

  function updateSlashMenuFromInput() {
    const val = els.promptInput.value;
    const slashMatch = val.match(/^\/([a-zA-Z0-9_-]*)$/);
    const mentionMatch = val.match(/^@([a-zA-Z0-9_-]*)$/);

    let items = [];
    if (slashMatch) {
      const q = slashMatch[1].toLowerCase();
      items = SLASH_COMMANDS.filter((c) => c.cmd.slice(1).toLowerCase().startsWith(q)).map((c) => ({
        token: c.cmd,
        desc: c.desc,
        isSubagent: false,
        isBtw: Boolean(c.isBtw),
      }));
    } else if (mentionMatch) {
      const q = mentionMatch[1].toLowerCase();
      const stickyNow = getActiveStickySubagent();
      if (stickyNow && 'off'.startsWith(q)) {
        items.push({
          token: '@off',
          desc: `Thoát @${stickyNow.handle} đang ghim · Quay về AI chính của Tab`,
          isSubagent: true,
          unpinAction: true,
        });
      }
      state.subagents
        .filter((s) => s.handle.toLowerCase().startsWith(q))
        .forEach((s) => {
          const isChat = resolveSubagentTag(s) === 'chatbot';
          items.push({
            token: '@' + s.handle,
            handle: s.handle,
            desc: `[${isChat ? '💬 Chatbot' : '🛠️ Coding'}] ${s.name} · ${s.model}`,
            isSubagent: true,
          });
        });
    }

    if (!items.length) {
      hideSlashMenu();
      return;
    }

    state.slashMenuItems = items;
    state.slashActiveIndex = 0;
    els.slashMenuPopup.innerHTML = '';

    items.forEach((item, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'slash-menu-item' + (idx === 0 ? ' active' : '');

      const keySpan = document.createElement('span');
      keySpan.className =
        'slash-cmd-key' +
        (item.isSubagent ? ' subagent' : '') +
        (item.isBtw ? ' btw' : '');
      keySpan.textContent = item.token;

      const descSpan = document.createElement('span');
      descSpan.className = 'slash-cmd-desc';
      descSpan.textContent = item.desc;

      btn.appendChild(keySpan);
      btn.appendChild(descSpan);
      btn.addEventListener('click', () => applySlashMenuSelection(idx));
      els.slashMenuPopup.appendChild(btn);
    });

    els.slashMenuPopup.classList.add('open');
  }

  function applySlashMenuSelection(idx) {
    const chosen = state.slashMenuItems[idx];
    if (!chosen) return;
    hideSlashMenu();
    if (chosen.unpinAction) {
      els.promptInput.value = '';
      setStickySubagentForCurrentTab('');
    } else if (chosen.isSubagent && chosen.handle) {
      els.promptInput.value = '';
      setStickySubagentForCurrentTab(chosen.handle);
    } else {
      els.promptInput.value = chosen.token + ' ';
    }
    autoResizeTextarea();
    updateTokenDisplay();
    syncComposerActionState();
    els.promptInput.focus();
  }

  // ===== CUỘN & DỰNG TIN NHẮN =====
  function isNearBottom() {
    const el = els.chatViewport;
    return el.scrollHeight - el.scrollTop - el.clientHeight < 75;
  }

  function scrollToBottom(force = false) {
    if (force || state.stickToBottom) {
      els.chatViewport.scrollTop = els.chatViewport.scrollHeight;
      state.stickToBottom = true;
      els.scrollBottomBtn.classList.remove('visible');
    }
  }

  function autoResizeTextarea() {
    const ta = els.promptInput;
    ta.style.height = 'auto';
    ta.style.height = Math.min(ta.scrollHeight, 136) + 'px';
  }

  function appendUserMessageDom(text, attachments = [], msgIndex = undefined, cvAuto = false) {
    els.emptyState.style.display = 'none';
    const item = document.createElement('div');
    item.className = 'msg-item user' + (cvAuto ? ' cv-auto' : '');
    if (msgIndex !== undefined) {
      item.dataset.msgIndex = String(msgIndex);
    }

    const bubble = document.createElement('div');
    bubble.className = 'user-bubble';

    if (Array.isArray(attachments) && attachments.length > 0) {
      const attWrap = document.createElement('div');
      attWrap.className = 'user-attachments-list';
      attachments.forEach((att) => {
        const link = document.createElement('a');
        link.className = 'user-attachment-item';
        const href =
          typeof att.previewUrl === 'string' && att.previewUrl.startsWith('/api/attachments/file')
            ? att.previewUrl
            : '#';
        link.href = href;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';

        if (att.isImage && href !== '#') {
          const img = document.createElement('img');
          img.className = 'user-attachment-thumb';
          img.loading = 'lazy';
          img.src = href;
          img.alt = att.name || 'image';
          link.appendChild(img);
        } else {
          const ic = document.createElement('span');
          ic.textContent = '📎';
          link.appendChild(ic);
        }

        const label = document.createElement('span');
        label.textContent = `${att.name || 'file'} (${formatBytes(att.size || 0)})`;
        link.appendChild(label);
        attWrap.appendChild(link);
      });
      bubble.appendChild(attWrap);
    }

    const textNode = document.createElement('div');
    textNode.textContent = text || '';
    bubble.appendChild(textNode);

    item.appendChild(bubble);
    els.messagesList.appendChild(item);
    return item;
  }

  function createAssistantMessageDom(initialRecord, msgIndex = undefined, cvAuto = false) {
    els.emptyState.style.display = 'none';

    const item = document.createElement('div');
    item.className = 'msg-item assistant' + (cvAuto ? ' cv-auto' : '');
    if (msgIndex !== undefined) {
      item.dataset.msgIndex = String(msgIndex);
    }

    const card = document.createElement('div');
    card.className = 'assistant-card';

    const subagentBadge = document.createElement('div');
    subagentBadge.className = 'subagent-card-badge';
    subagentBadge.style.display = 'none';

    const details = document.createElement('details');
    details.className = 'agent-logs';
    details.style.display = 'none';

    const summary = document.createElement('summary');
    const summaryLabel = document.createElement('span');
    summaryLabel.textContent = 'Nhật ký suy luận & công cụ';
    summary.appendChild(summaryLabel);

    const logEntries = document.createElement('div');
    logEntries.className = 'log-entries';

    details.appendChild(summary);
    details.appendChild(logEntries);

    const mdBody = document.createElement('div');
    mdBody.className = 'md-body';

    const noticeBox = document.createElement('div');
    noticeBox.className = 'msg-notice';
    noticeBox.style.display = 'none';

    const metaBar = document.createElement('div');
    metaBar.className = 'msg-meta';
    metaBar.style.display = 'none';

    const liveStatusBar = document.createElement('div');
    liveStatusBar.className = 'live-status-bar';
    liveStatusBar.dataset.phase = 'init';
    liveStatusBar.style.display = 'none';

    const liveLeft = document.createElement('div');
    liveLeft.className = 'live-status-left';

    const liveSpinner = document.createElement('span');
    liveSpinner.className = 'live-status-spinner';

    const liveLabel = document.createElement('span');
    liveLabel.className = 'live-status-label';
    liveLabel.textContent = 'Đang khởi tạo...';

    const warmBadge = document.createElement('span');
    warmBadge.className = 'live-warm-badge';
    warmBadge.textContent = '⚡ Warm';

    const coordBadge = document.createElement('span');
    coordBadge.className = 'live-coord-badge';

    liveLeft.appendChild(liveSpinner);
    liveLeft.appendChild(liveLabel);
    liveLeft.appendChild(warmBadge);
    liveLeft.appendChild(coordBadge);

    const liveTimer = document.createElement('span');
    liveTimer.className = 'live-status-timer';
    liveTimer.textContent = '0.0s';

    liveStatusBar.appendChild(liveLeft);
    liveStatusBar.appendChild(liveTimer);

    card.appendChild(subagentBadge);
    card.appendChild(details);
    card.appendChild(mdBody);
    card.appendChild(noticeBox);
    card.appendChild(metaBar);
    item.appendChild(card);
    item.appendChild(liveStatusBar);
    els.messagesList.appendChild(item);

    const stepRows = new Map();
    let timerInterval = null;
    let startedAtEpochMs = 0;
    let isChatbotCard = false;
    let hasImportantLog = false;

    const syncLogsVisibility = () => {
      const hasAnyRow = logEntries.childElementCount > 0;
      details.style.display = hasAnyRow && (!isChatbotCard || hasImportantLog) ? 'block' : 'none';
    };

    const uiHandle = {
      setSubagentBadge(saMeta) {
        if (!saMeta || !saMeta.handle) {
          isChatbotCard = false;
          card.classList.remove('is-chatbot-card');
          subagentBadge.style.display = 'none';
          syncLogsVisibility();
          return;
        }
        const tag = resolveSubagentTag(saMeta);
        isChatbotCard = tag === 'chatbot';
        card.classList.toggle('is-chatbot-card', isChatbotCard);
        subagentBadge.className = 'subagent-card-badge ' + (isChatbotCard ? 'tag-chatbot' : 'tag-coding');
        subagentBadge.textContent = `${isChatbotCard ? '💬' : '🛠️'} @${saMeta.handle} · ${
          isChatbotCard ? 'Chatbot' : 'Coding'
        } · ${saMeta.model || 'Auto'}`;
        subagentBadge.style.display = 'inline-flex';
        syncLogsVisibility();
      },
      startLiveStatus(initialLabel = 'Đang khởi tạo...', customStartEpochMs = 0) {
        startedAtEpochMs = customStartEpochMs > 0 ? customStartEpochMs : Date.now();
        liveStatusBar.dataset.phase = 'init';
        liveLabel.textContent = initialLabel;
        liveTimer.textContent = formatElapsedSeconds(Date.now() - startedAtEpochMs);
        liveStatusBar.style.display = 'flex';
        clearInterval(timerInterval);
        timerInterval = setInterval(() => {
          if (!document.hidden) {
            liveTimer.textContent = formatElapsedSeconds(Date.now() - startedAtEpochMs);
          }
        }, 200);
      },
      setStartedAtEpoch(epochMs) {
        if (typeof epochMs === 'number' && epochMs > 0) {
          startedAtEpochMs = epochMs;
          liveTimer.textContent = formatElapsedSeconds(Date.now() - startedAtEpochMs);
        }
      },
      setLivePhase(phase, labelText) {
        liveStatusBar.dataset.phase = phase;
        if (labelText) liveLabel.textContent = labelText;
      },
      setWarmWorker(isWarm) {
        warmBadge.classList.toggle('visible', Boolean(isWarm));
      },
      setCoordPeers(coordObj) {
        const count = coordObj && Number(coordObj.peerCount) > 0 ? Number(coordObj.peerCount) : 0;
        if (count > 0) {
          coordBadge.textContent = `🤝 ${count} Peer`;
          coordBadge.title = Array.isArray(coordObj.peers)
            ? 'Đang phối hợp cùng: ' + coordObj.peers.map((p) => p.agentLabel).join(', ')
            : 'Đang phối hợp đa Agent cùng workspace';
          coordBadge.classList.add('visible');
        } else {
          coordBadge.classList.remove('visible');
        }
      },
      stopLiveStatus() {
        clearInterval(timerInterval);
        timerInterval = null;
        liveStatusBar.style.display = 'none';
      },
      setSummary(text) {
        summaryLabel.textContent = text;
        syncLogsVisibility();
      },
      upsertLog(key, text, statusClass = 'done') {
        let row = key != null ? stepRows.get(key) : null;
        if (!row) {
          row = document.createElement('div');
          logEntries.appendChild(row);
          if (key != null) stepRows.set(key, row);
        }
        row.className = 'log-row ' + statusClass;
        row.textContent = text;
        if (
          statusClass === 'error' ||
          /^tool_|^stderr_|^proc_err_|^coord_/.test(String(key || '')) ||
          /^[⏳❌✅🤝⚠️🔗📨]\s*/.test(String(text || ''))
        ) {
          hasImportantLog = true;
        }
        syncLogsVisibility();
      },
      renderText(markdown, showCursor = false) {
        if (!markdown && showCursor) {
          mdBody.innerHTML = '<span class="typing-cursor"></span>';
          return;
        }
        mdBody.innerHTML = renderMarkdownSafe(markdown) + (showCursor ? '<span class="typing-cursor"></span>' : '');
      },
      setNotice(msg) {
        if (!msg) {
          noticeBox.style.display = 'none';
          return;
        }
        noticeBox.textContent = msg;
        noticeBox.style.display = 'block';
      },
      setMeta(text) {
        if (!text) {
          metaBar.style.display = 'none';
          return;
        }
        metaBar.textContent = text;
        metaBar.style.display = 'flex';
      },
    };

    if (initialRecord) {
      if (initialRecord.subagent) uiHandle.setSubagentBadge(initialRecord.subagent);
      if (Array.isArray(initialRecord.logs) && initialRecord.logs.length > 0) {
        initialRecord.logs.forEach((lg, idx) => {
          uiHandle.upsertLog(lg.key || 'saved_' + idx, lg.text, lg.statusClass || 'done');
        });
        uiHandle.setSummary(`Nhật ký suy luận & công cụ (${initialRecord.logs.length} mục)`);
      }
      if (initialRecord.text) uiHandle.renderText(initialRecord.text, false);
      if (initialRecord.notice) uiHandle.setNotice(initialRecord.notice);
      if (initialRecord.meta) uiHandle.setMeta(initialRecord.meta);
    }

    return uiHandle;
  }

  function summarizeToolParams(params) {
    if (!params || typeof params !== 'object') return '';
    const priorityKeys = ['CommandLine', 'Path', 'DirectoryPath', 'TargetFile', 'Pattern', 'Query', 'query', 'Url'];
    for (const k of priorityKeys) {
      if (typeof params[k] === 'string' && params[k].trim()) {
        const val = params[k].trim();
        return val.length > 90 ? val.slice(0, 87) + '...' : val;
      }
    }
    try {
      const compact = JSON.stringify(params);
      if (compact === '{}') return '';
      return compact.length > 90 ? compact.slice(0, 87) + '...' : compact;
    } catch {
      return '';
    }
  }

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
      if (!t) return;
      Object.assign(t, patch);
      if (state.activeTabId === tabId) syncHeaderSummary();
      renderTabBar();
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

  function renderBtwOverlay({ scrollToLatest = true } = {}) {
    const tid = state.activeTabId;
    const st = tid ? getTabBtwState(tid) : { items: [], activeStream: null };
    const items = st.items || [];
    const live = st.activeStream;

    els.btwHistoryList.innerHTML = '';
    const hasAny = items.length > 0 || Boolean(live);
    els.btwEmptyHint.style.display = hasAny ? 'none' : 'block';

    const appendQaCard = (entry, isLive = false) => {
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

      els.btwHistoryList.appendChild(card);
    };

    items.forEach((it) => appendQaCard(it, false));
    if (live) appendQaCard(live, true);

    syncBtwOverlayControls();
    renderQuickPrompts();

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

  // ===== GỬI LỆNH MỚI TRÊN TAB HIỆN TẠI =====
  async function sendPrompt(overridePromptText) {
    const tabId = state.activeTabId;
    if (!tabId) return;

    const candidateRaw = typeof overridePromptText === 'string' ? overridePromptText : els.promptInput.value;
    if (parseClientBtwCommand(candidateRaw).isBtw) {
      await handleBtwFromMainComposer(overridePromptText);
      return;
    }

    if (state.tabRunners.has(tabId)) return;
    if (state.pendingAttachments.some((a) => a.uploading)) {
      showToast('Vui lòng chờ tải xong file đính kèm...');
      return;
    }

    const rawPrompt = typeof overridePromptText === 'string' ? overridePromptText : els.promptInput.value;
    const readyAttachments = state.pendingAttachments
      .filter((a) => !a.uploading && a.id)
      .map((a) => ({
        id: a.id,
        name: a.name,
        size: a.size,
        mime: a.mime,
        isImage: a.isImage,
        previewUrl: a.previewUrl,
      }));

    if (!rawPrompt.trim() && readyAttachments.length === 0) return;

    if (/^\s*@(main|default|off|none|tab|reset-agent)\s*$/i.test(rawPrompt) && readyAttachments.length === 0) {
      hideSlashMenu();
      if (typeof overridePromptText !== 'string') {
        els.promptInput.value = '';
        autoResizeTextarea();
      }
      await setStickySubagentForCurrentTab('');
      syncComposerActionState();
      return;
    }

    hideSlashMenu();
    els.tokenPopover.classList.remove('open');
    toggleSettings(false);

    state.cwd = els.cwdInput.value.trim() || '/root/pocket-agy';
    state.model = els.modelSelect.value || 'Auto';
    state.mode = els.modeSelect.value || 'auto';
    state.effort = els.effortSelect.value || 'Default';

    try {
      localStorage.setItem(STORAGE_KEYS.cwd, state.cwd);
      localStorage.setItem(STORAGE_KEYS.model, state.model);
      localStorage.setItem(STORAGE_KEYS.mode, state.mode);
      localStorage.setItem(STORAGE_KEYS.effort, state.effort);
    } catch {}

    const curTab = getCurrentTabMeta();
    if (curTab) {
      curTab.cwd = state.cwd;
      curTab.model = state.model;
      curTab.mode = state.mode;
      curTab.effort = state.effort;
    }

    if (typeof overridePromptText !== 'string') {
      els.promptInput.value = '';
      autoResizeTextarea();
    }
    state.pendingAttachments = [];
    renderPendingAttachments();
    state.stickToBottom = true;

    let matchedSubagentMeta = null;
    let displayPromptRaw = rawPrompt;
    const unpinPrefixMatch = rawPrompt.match(/^\s*@(main|default|off|none|tab|reset-agent)\s+([\s\S]+)$/i);
    const mention = !unpinPrefixMatch ? rawPrompt.match(/^\s*@([a-zA-Z0-9_-]{1,32})(?:\s+[\s\S]*)?$/) : null;

    if (unpinPrefixMatch) {
      if (curTab) curTab.activeSubagentHandle = '';
      displayPromptRaw = unpinPrefixMatch[2];
    } else if (mention) {
      const sa = state.subagents.find((s) => s.handle === mention[1].toLowerCase());
      if (sa) {
        if (curTab) curTab.activeSubagentHandle = sa.handle;
        matchedSubagentMeta = {
          id: sa.id,
          handle: sa.handle,
          name: sa.name,
          tag: resolveSubagentTag(sa),
          model: sa.model && sa.model !== 'Auto' ? sa.model : state.model,
        };
      } else if (curTab && curTab.activeSubagentHandle) {
        const stickySa = state.subagents.find((s) => s.handle === curTab.activeSubagentHandle);
        if (stickySa) {
          matchedSubagentMeta = {
            id: stickySa.id,
            handle: stickySa.handle,
            name: stickySa.name,
            tag: resolveSubagentTag(stickySa),
            model: stickySa.model && stickySa.model !== 'Auto' ? stickySa.model : state.model,
          };
        }
      }
    } else if (curTab && curTab.activeSubagentHandle) {
      const stickySa = state.subagents.find((s) => s.handle === curTab.activeSubagentHandle);
      if (stickySa) {
        matchedSubagentMeta = {
          id: stickySa.id,
          handle: stickySa.handle,
          name: stickySa.name,
          tag: resolveSubagentTag(stickySa),
          model: stickySa.model && stickySa.model !== 'Auto' ? stickySa.model : state.model,
        };
      } else {
        curTab.activeSubagentHandle = '';
      }
    }

    syncHeaderSummary();

    const displayPrompt = displayPromptRaw.trim() ? displayPromptRaw : 'Hãy phân tích tệp đính kèm này.';

    const editCtx = state.editing && state.editing.tabId === tabId ? state.editing : null;
    let cachedMsgs = state.messagesByTab.get(tabId) || [];
    if (editCtx) {
      const cutIdx = cachedMsgs.findIndex((m) => m.id === editCtx.messageId);
      cachedMsgs = cutIdx >= 0 ? cachedMsgs.slice(0, cutIdx) : cachedMsgs;
      setCachedTabMessages(tabId, cachedMsgs);
      exitEditMode({ clearComposer: false });
      renderMessagesForActiveTab(cachedMsgs);
    }

    appendUserMessageDom(displayPrompt, readyAttachments, cachedMsgs.length, false);
    cachedMsgs.push({
      role: 'user',
      text: displayPrompt,
      attachments: readyAttachments,
      subagent: matchedSubagentMeta,
    });
    setCachedTabMessages(tabId, cachedMsgs);

    await executeTurnStreamForTab({
      tabId,
      isNewPrompt: true,
      promptText: displayPrompt,
      resumeTurnMeta: matchedSubagentMeta ? { isSubagent: true, subagent: matchedSubagentMeta } : null,
      requestBody: {
        tabId,
        prompt: rawPrompt,
        cwd: state.cwd,
        model: state.model,
        mode: state.mode,
        effort: state.effort,
        sessionId: (curTab && curTab.sessionId) || state.sessionId || '',
        attachments: readyAttachments.map((a) => ({ id: a.id })),
        ...(editCtx ? { editFromMessageId: editCtx.messageId } : {}),
      },
    });
  }

  async function stopCurrentTabRun() {
    const tabId = state.activeTabId;
    if (!tabId) return;
    const runner = state.tabRunners.get(tabId);
    if (!runner) return;

    els.sendOrStopBtn.disabled = true;
    els.sendOrStopBtn.textContent = 'Đang dừng...';
    try {
      await fetch('/api/stop', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tabId, turnId: runner.turnId }),
      });
    } catch {
      runner.markUserStopped();
    }
    setTimeout(() => {
      if (state.tabRunners.get(tabId) === runner) {
        runner.markUserStopped();
      }
    }, 2800);
  }

  // ===== KHỞI ĐỘNG ỨNG DỤNG & ĐỒNG BỘ KHO TAB TRÊN SERVER =====
  async function bootstrapTabsFromServer() {
    try {
      const res = await fetch('/api/tabs?includeActive=1', { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();

      if (data.isFreshBootstrap && !localStorage.getItem(STORAGE_KEYS.legacyMigrated) && data.activeTabId) {
        localStorage.setItem(STORAGE_KEYS.legacyMigrated, '1');
        let legacyMsgs = [];
        try {
          legacyMsgs = JSON.parse(localStorage.getItem(STORAGE_KEYS.messages) || '[]');
        } catch {
          legacyMsgs = [];
        }
        const legacySid = localStorage.getItem(STORAGE_KEYS.sessionId) || '';
        if (Array.isArray(legacyMsgs) && legacyMsgs.length > 0) {
          const impRes = await fetch('/api/tabs/import', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              id: data.activeTabId,
              messages: legacyMsgs,
              sessionId: legacySid,
              cwd: state.cwd,
              model: state.model,
              mode: state.mode,
              effort: state.effort,
            }),
          });
          if (impRes.ok) {
            const impData = await impRes.json();
            applyServerTabsIndex(impData);
            state.activeTabId = impData.activeTabId;
            setCachedTabMessages(impData.activeTabId, impData.messages || []);
            renderMessagesForActiveTab(impData.messages || []);
            syncHeaderSummary();
            return;
          }
        }
      }

      applyServerTabsIndex(data);

      const urlParams = new URLSearchParams(window.location.search);
      const deepLinkTabId = (urlParams.get('tab') || '').trim();
      const matchedDeepTab = deepLinkTabId ? state.tabs.find((t) => t.id === deepLinkTabId) : null;
      if (deepLinkTabId) {
        urlParams.delete('tab');
        const qs = urlParams.toString();
        window.history.replaceState({}, '', window.location.pathname + (qs ? `?${qs}` : ''));
      }

      const savedTabPref = localStorage.getItem(STORAGE_KEYS.activeTabId) || '';
      const validSavedOpenTab = state.tabs.find((t) => t.id === savedTabPref && !t.archived);
      const targetTabId = matchedDeepTab
        ? matchedDeepTab.id
        : validSavedOpenTab
        ? validSavedOpenTab.id
        : data.activeTabId;

      if (matchedDeepTab && matchedDeepTab.archived) {
        await fetch('/api/tabs', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: matchedDeepTab.id, archived: false, activate: true }),
        }).catch(() => {});
      }

      if (data.activeDetail && data.activeDetail.tab && data.activeDetail.tab.id === targetTabId) {
        state.activeTabId = targetTabId;
        setCachedTabMessages(targetTabId, data.activeDetail.messages || []);
        renderTabBar();
        renderMessagesForActiveTab(data.activeDetail.messages || []);
        syncHeaderSummary();
      } else if (targetTabId) {
        await switchTab(targetTabId);
      }

      if (state.pendingBootstrapPatch) {
        const earlyPatch = state.pendingBootstrapPatch;
        state.pendingBootstrapPatch = null;
        await applyActiveTabConfigPatch(earlyPatch, { immediate: true });
      }

      if (state.activeTabId) {
        const stRes = await fetch(`/api/turn/status?tabId=${encodeURIComponent(state.activeTabId)}`, { cache: 'no-store' });
        if (stRes.ok) {
          const stData = await stRes.json();
          if (stData && stData.slots) renderSlotChip(stData.slots);
          if (Array.isArray(stData.runningTabIds)) {
            state.runningTabIds = new Set(stData.runningTabIds);
            renderTabBar();
          }
          if (stData.hasTurn && stData.turn && !stData.turn.completed) {
            executeTurnStreamForTab({
              tabId: state.activeTabId,
              isNewPrompt: false,
              promptText: stData.turn.prompt,
              resumeTurnMeta: stData.turn,
            });
          }
        }
      }
    } catch {
      // ignore offline startup
    }
  }

  // ===== KHỞI ĐỘNG LẠI SERVER TỪ WEB UI (CÓ CHỐT CHẶN KIỂM TRA CÚ PHÁP) =====
  async function triggerServerRestart() {
    const confirmed = window.confirm(
      'Khởi động lại tiến trình node server.js ngay bây giờ?\n(Hệ thống sẽ kiểm tra cú pháp toàn bộ code trước; nếu có lỗi sẽ giữ nguyên Server cũ an toàn)'
    );
    if (!confirmed) return;

    const prevBootId = state.serverBootId;
    els.restartServerBtn.disabled = true;
    els.restartServerBtn.textContent = '⏳ Đang kiểm tra & khởi động lại...';
    showToast('🔍 Đang kiểm tra cú pháp & khởi động lại Server...', 8000);

    let restartRes = null;
    let restartData = null;
    try {
      restartRes = await fetch('/api/server/restart', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      restartData = await restartRes.json().catch(() => null);
    } catch {
      // Kết nối có thể đóng ngay lúc server thực sự restart
    }

    if (restartRes && !restartRes.ok) {
      els.restartServerBtn.disabled = false;
      els.restartServerBtn.textContent = '🔄 Khởi động lại Server';
      const errHeadline = (restartData && restartData.error) || 'Không thể khởi động lại Server.';
      const errDetails = (restartData && restartData.details) || '';
      showToast('❌ Đã chặn Restart do lỗi cú pháp (Server cũ vẫn an toàn)!', 4500);

      const askFix = window.confirm(
        `🛡️ ĐÃ CHẶN RESTART ĐỂ BẢO VỆ SERVER KHÔNG BỊ SẬP!\n\n${errHeadline}\n\n${errDetails}\n\nBấm OK để dán thẳng chi tiết lỗi này vào ô chat cho Agent sửa ngay:`
      );
      if (askFix) {
        els.promptInput.value = `Hãy sửa lỗi cú pháp sau để tôi khởi động lại Server an toàn:\n\`\`\`\n${errDetails || errHeadline}\n\`\`\``;
        toggleSettings(false);
        autoResizeTextarea();
        updateTokenDisplay();
        syncComposerActionState();
        els.promptInput.focus();
      }
      return;
    }

    let alive = false;
    for (let i = 0; i < 35; i += 1) {
      await new Promise((r) => setTimeout(r, 450));
      try {
        const checkRes = await fetch('/api/ui', { cache: 'no-store' });
        if (checkRes.ok) {
          const uiData = await checkRes.json();
          if (!prevBootId || (uiData.serverBootId && uiData.serverBootId !== prevBootId) || i >= 3) {
            state.serverBootId = uiData.serverBootId || '';
            alive = true;
            break;
          }
        }
      } catch {
        // Chờ cổng mới mở lại
      }
    }

    els.restartServerBtn.disabled = false;
    els.restartServerBtn.textContent = '🔄 Khởi động lại Server';

    if (alive) {
      showToast('✅ Server đã khởi động lại thành công!', 3000);
      loadModels(false);
      loadSubagentsFromServer();
      bootstrapTabsFromServer();
    } else {
      showToast('⚠️ Server chưa phản hồi lại. Hãy kiểm tra Termux.', 4000);
    }
  }

  // ===== SỰ KIỆN MODAL TABS & MODAL SUBAGENTS =====
  function setTabsDrawerOpen(open) {
    els.tabsModalBackdrop.classList.toggle('open', open);
    els.tabsModalBackdrop.setAttribute('aria-hidden', String(!open));
    if (open) {
      toggleSettings(false);
      els.tokenPopover.classList.remove('open');
      fetch('/api/tabs', { cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => {
          if (d) applyServerTabsIndex(d);
          renderTabsArchiveList();
        })
        .catch(() => renderTabsArchiveList());
    }
  }

  function setSubagentModalOpen(open, initialPane = 'agents') {
    els.subagentModalBackdrop.classList.toggle('open', open);
    els.subagentModalBackdrop.setAttribute('aria-hidden', String(!open));
    if (open) {
      toggleSettings(false);
      els.tokenPopover.classList.remove('open');
      switchSubagentModalPane(initialPane);
      renderSubagentsList();
      renderCustomModelsList();
    }
  }

  function switchSubagentModalPane(paneName) {
    els.saModalTabs.querySelectorAll('.ui-tab-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.satab === paneName);
    });
    els.saPaneAgents.classList.toggle('active', paneName === 'agents');
    els.saPaneModels.classList.toggle('active', paneName === 'models');
  }

  // ===== VÒNG ĐỜI HIỂN THỊ TRANG (TIẾT KIỆM PIN KHI KHÓA MÀN HÌNH / CHUYỂN APP) =====
  function syncPageVisibilityLifecycle() {
    const hidden = document.hidden;
    document.body.classList.toggle('page-hidden', hidden);
    if (hidden) {
      releaseScreenWakeLock(true);
    } else {
      if (hasAnyStreamingTab()) acquireScreenWakeLock();
      refreshSlotChip();
    }
    syncSlotPollTimer();
  }
  document.addEventListener('visibilitychange', syncPageVisibilityLifecycle);

  // Copy code button delegation
  els.messagesList.addEventListener('click', async (e) => {
    const copyBtn = e.target.closest('.copy-code-btn');
    if (!copyBtn) return;
    const wrap = copyBtn.closest('.code-block-wrap');
    const codeEl = wrap ? wrap.querySelector('pre code') : null;
    if (!codeEl) return;

    const ok = await copyTextReliable(codeEl.textContent || '');
    if (ok) {
      copyBtn.textContent = 'Đã chép ✓';
      copyBtn.classList.add('copied');
      setTimeout(() => {
        copyBtn.textContent = 'Copy';
        copyBtn.classList.remove('copied');
      }, 1600);
    }
  });

  // Token Popover events
  els.tokenBadgeBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const nextOpen = !els.tokenPopover.classList.contains('open');
    if (nextOpen) {
      toggleSettings(false);
      updateTokenDisplay();
    }
    els.tokenPopover.classList.toggle('open', nextOpen);
  });

  els.closeTokenPopoverBtn.addEventListener('click', () => {
    els.tokenPopover.classList.remove('open');
  });

  document.addEventListener('click', (e) => {
    if (
      els.tokenPopover.classList.contains('open') &&
      !els.tokenPopover.contains(e.target) &&
      !els.tokenBadgeBtn.contains(e.target)
    ) {
      els.tokenPopover.classList.remove('open');
    }
    if (
      els.slashMenuPopup.classList.contains('open') &&
      !els.slashMenuPopup.contains(e.target) &&
      e.target !== els.promptInput
    ) {
      hideSlashMenu();
    }
  });

  els.fillCompactBtn.addEventListener('click', () => {
    els.tokenPopover.classList.remove('open');
    els.promptInput.value = '/compact';
    autoResizeTextarea();
    updateTokenDisplay();
    syncComposerActionState();
    els.promptInput.focus();
  });

  els.sendCompactNowBtn.addEventListener('click', () => {
    els.tokenPopover.classList.remove('open');
    if (isActiveTabStreaming()) {
      els.promptInput.value = '/compact';
      autoResizeTextarea();
      showToast('Tab đang bận — đã điền sẵn /compact vào ô nhập');
      return;
    }
    sendPrompt('/compact');
  });

  // Tabs Bar & Archive Drawer events
  els.newTabBtn.addEventListener('click', () => createNewTab());
  els.newTabInDrawerBtn.addEventListener('click', () => {
    setTabsDrawerOpen(false);
    createNewTab();
  });
  els.openTabsDrawerBtn.addEventListener('click', () => setTabsDrawerOpen(true));
  els.closeTabsModalBtn.addEventListener('click', () => setTabsDrawerOpen(false));
  els.tabsModalBackdrop.addEventListener('click', (e) => {
    if (e.target === els.tabsModalBackdrop) setTabsDrawerOpen(false);
  });
  els.tabsSearchInput.addEventListener('input', () => renderTabsArchiveList());
  els.tabsFilterGroup.addEventListener('click', (e) => {
    const btn = e.target.closest('.filter-pill-btn');
    if (!btn) return;
    state.tabsDrawerFilter = btn.dataset.filter || 'all';
    els.tabsFilterGroup.querySelectorAll('.filter-pill-btn').forEach((b) => {
      b.classList.toggle('active', b === btn);
    });
    renderTabsArchiveList();
  });

  // Subagents & Custom Models Modal events
  els.openSubagentModalTopBtn.addEventListener('click', () => setSubagentModalOpen(true, 'agents'));
  els.openSubagentsFromSettingsBtn.addEventListener('click', () => setSubagentModalOpen(true, 'agents'));
  els.openCustomModelsBtn.addEventListener('click', () => setSubagentModalOpen(true, 'models'));
  els.closeSubagentModalBtn.addEventListener('click', () => setSubagentModalOpen(false));
  els.subagentModalBackdrop.addEventListener('click', (e) => {
    if (e.target === els.subagentModalBackdrop) setSubagentModalOpen(false);
  });
  els.saModalTabs.addEventListener('click', (e) => {
    const btn = e.target.closest('.ui-tab-btn');
    if (!btn) return;
    switchSubagentModalPane(btn.dataset.satab || 'agents');
  });

  els.saTagFilterGroup.addEventListener('click', (e) => {
    const btn = e.target.closest('.filter-pill-btn');
    if (!btn) return;
    state.subagentsTagFilter = btn.dataset.satag || 'all';
    els.saTagFilterGroup.querySelectorAll('.filter-pill-btn').forEach((b) => {
      b.classList.toggle('active', b === btn);
    });
    renderSubagentsList();
  });

  els.saTagPicker.addEventListener('click', (e) => {
    const btn = e.target.closest('.sa-tag-option');
    if (!btn) return;
    const chosenTag = btn.dataset.tag === 'chatbot' ? 'chatbot' : 'coding';
    if (els.saTagInput.value !== chosenTag) {
      syncSubagentFormByTag(chosenTag, { applyDefaults: true });
    }
  });

  els.saModelSelect.addEventListener('change', () => {
    const isChat = els.saTagInput.value === 'chatbot';
    const info = inspectClientModelThinking(els.saModelSelect.value);
    if (info.isAuto) {
      syncSubagentThinkingControls({ preferredEffort: isChat ? 'Default' : els.saEffortSelect.value });
    } else if (!info.supportsThinking) {
      syncSubagentThinkingControls({ preferredEffort: 'Default' });
    } else if (info.hasVariantSuffix && info.suffixThinking) {
      syncSubagentThinkingControls({
        preferredEffort: isChat
          ? info.suffixThinking
          : (els.saEffortSelect.value === 'Default' ? 'Default' : info.suffixThinking),
      });
    } else {
      syncSubagentThinkingControls({ preferLowest: isChat });
    }
  });

  els.saEffortSelect.addEventListener('change', () => {
    syncSubagentThinkingControls({ preferredEffort: els.saEffortSelect.value });
  });

  els.saThinkingHintBadge.addEventListener('click', () => {
    if (!els.saThinkingHintBadge.classList.contains('clickable')) return;
    syncSubagentThinkingControls({ preferLowest: true });
    showToast(`⚡ Đã đặt mức thinking thấp nhất: ${els.saEffortSelect.value}`);
  });

  els.stickyThinkingSelect.addEventListener('change', async () => {
    const stickySa = getActiveStickySubagent();
    if (!stickySa) return;
    const chosenEffort = els.stickyThinkingSelect.value || 'Default';
    const isChat = resolveSubagentTag(stickySa) === 'chatbot';
    let nextModel = stickySa.model || 'Auto';
    if (nextModel !== 'Auto' && chosenEffort !== 'Default') {
      const info = inspectClientModelThinking(nextModel);
      if (info.hasVariantSuffix && info.variantsByLevel[chosenEffort]) {
        nextModel = info.variantsByLevel[chosenEffort];
      }
    }
    els.stickyThinkingSelect.disabled = true;
    try {
      const res = await fetch('/api/subagents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: stickySa.id,
          handle: stickySa.handle,
          tag: isChat ? 'chatbot' : 'coding',
          name: stickySa.name,
          model: nextModel,
          mode: isChat ? 'plan' : (stickySa.mode || 'auto'),
          effort: chosenEffort,
          includeTabContext: Boolean(stickySa.includeTabContext),
          systemPrompt: stickySa.systemPrompt || '',
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        showToast(data.error || 'Không thể đổi mức thinking');
        syncStickySubagentUi();
        return;
      }
      state.subagents = data.subagents || [];
      renderSubagentsList();
      renderQuickPrompts();
      syncHeaderSummary();
      showToast(`🧠 Đã đổi mức thinking @${stickySa.handle} → ${data.subagent ? data.subagent.effort : chosenEffort}`);
    } catch {
      showToast('Lỗi kết nối khi đổi mức thinking');
      syncStickySubagentUi();
    } finally {
      els.stickyThinkingSelect.disabled = false;
    }
  });

  els.clearSubagentFormBtn.addEventListener('click', () => {
    clearSubagentForm();
    showToast('Đã làm mới form Subagent');
  });

  els.saveSubagentBtn.addEventListener('click', async () => {
    const selectedTag = els.saTagInput.value === 'chatbot' ? 'chatbot' : 'coding';
    const payload = {
      id: els.saEditIdInput.value.trim(),
      handle: els.saHandleInput.value.trim(),
      tag: selectedTag,
      name: els.saNameInput.value.trim(),
      model: els.saModelSelect.value || 'Auto',
      mode: selectedTag === 'chatbot' ? 'plan' : (els.saModeSelect.value || 'auto'),
      effort: els.saEffortSelect.value || 'Default',
      includeTabContext: els.saIncludeContextToggle.checked,
      systemPrompt: els.saSystemPromptInput.value.trim(),
    };
    try {
      const res = await fetch('/api/subagents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) {
        showToast(data.error || 'Không thể lưu Subagent');
        return;
      }
      state.subagents = data.subagents || [];
      clearSubagentForm();
      renderSubagentsList();
      renderQuickPrompts();
      syncHeaderSummary();
      const savedTagLabel = data.subagent && data.subagent.tag === 'chatbot' ? '💬 Chatting' : '🛠️ Coding';
      showToast(`Đã lưu ${savedTagLabel} @${data.subagent.handle} (thinking: ${data.subagent.effort})`);
    } catch {
      showToast('Lỗi kết nối khi lưu Subagent');
    }
  });

  els.resetStarterSubagentsBtn.addEventListener('click', async () => {
    try {
      const res = await fetch('/api/subagents/reset-defaults', { method: 'POST' });
      const data = await res.json();
      if (res.ok) {
        state.subagents = data.subagents || [];
        renderSubagentsList();
        renderQuickPrompts();
        showToast('Đã khôi phục các Subagent mẫu (@coder, @reviewer, @researcher, @chat)');
      }
    } catch {
      showToast('Không thể khôi phục Subagent mẫu');
    }
  });

  els.addCustomModelBtn.addEventListener('click', async () => {
    const id = els.customModelIdInput.value.trim();
    const label = els.customModelLabelInput.value.trim();
    const maxTokRaw = els.customModelMaxTokensInput.value.trim();
    if (!id) {
      showToast('Vui lòng nhập Model ID');
      return;
    }
    try {
      const res = await fetch('/api/models/custom', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id,
          label,
          maxContextTokens: maxTokRaw ? Number(maxTokRaw) : null,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        showToast(data.error || 'Model ID không hợp lệ');
        return;
      }
      els.customModelIdInput.value = '';
      els.customModelLabelInput.value = '';
      els.customModelMaxTokensInput.value = '';
      state.customModels = data.customModels || [];
      renderModelOptions(data.models || DEFAULT_MODELS);
      applyActiveTabConfigPatch({ model: data.model.id }, { immediate: true });
      renderCustomModelsList();
      showToast(`Đã thêm và chọn model: ${data.model.id}`);
    } catch {
      showToast('Lỗi kết nối khi lưu model tùy chỉnh');
    }
  });

  // Attachments & Hybrid Clipboard events
  els.attachFileBtn.addEventListener('click', () => els.chatAttachmentInput.click());
  els.chatAttachmentInput.addEventListener('change', () => {
    const files = els.chatAttachmentInput.files;
    if (files && files.length > 0) uploadFilesToServer(files);
    els.chatAttachmentInput.value = '';
  });

  async function handlePasteFromClipboard() {
    if (els.pasteClipboardBtn.disabled) return;
    const wasInputFocused = document.activeElement === els.promptInput;
    els.pasteClipboardBtn.disabled = true;

    try {
      let browserReadOk = false;
      let clipText = '';

      if (navigator.clipboard && typeof navigator.clipboard.read === 'function') {
        try {
          const items = await navigator.clipboard.read();
          for (const item of items) {
            const imgMime = item.types.find((t) => /^image\/(png|jpe?g|webp|gif)$/i.test(t));
            if (imgMime) {
              const blob = await item.getType(imgMime);
              const ext = imgMime.split('/')[1].toLowerCase().replace('jpeg', 'jpg');
              const clipFile = new File([blob], `clipboard_${Date.now()}.${ext}`, { type: imgMime });
              await uploadFilesToServer([clipFile]);
              showToast('📋 Đã đính kèm ảnh chụp từ Clipboard!');
              return;
            }
            if (!clipText && item.types.includes('text/plain')) {
              const textBlob = await item.getType('text/plain');
              clipText = await textBlob.text();
              browserReadOk = true;
            }
          }
        } catch {}
      }

      if (!browserReadOk && navigator.clipboard && typeof navigator.clipboard.readText === 'function') {
        try {
          clipText = await navigator.clipboard.readText();
          browserReadOk = true;
        } catch {}
      }

      if (!browserReadOk || !clipText) {
        try {
          const res = await fetch('/api/clipboard', { cache: 'no-store' });
          const data = await res.json().catch(() => ({}));
          if (res.ok && data && data.ok && typeof data.text === 'string') {
            if (data.text) clipText = data.text;
            browserReadOk = true;
          } else if (!browserReadOk && data && data.error) {
            showToast('⚠️ ' + data.error, 4200);
            return;
          }
        } catch {
          if (!browserReadOk) {
            showToast('⚠️ Không thể đọc Clipboard từ trình duyệt lẫn Server');
            return;
          }
        }
      }

      if (!clipText) {
        showToast('📋 Clipboard hiện đang trống');
        return;
      }

      const input = els.promptInput;
      const curVal = input.value || '';
      const start = typeof input.selectionStart === 'number' ? input.selectionStart : curVal.length;
      const end = typeof input.selectionEnd === 'number' ? input.selectionEnd : curVal.length;
      const before = curVal.slice(0, start);
      const after = curVal.slice(end);
      const needBreak = before.length > 0 && !/[\s\n]$/.test(before);
      const sep = needBreak ? (clipText.includes('\n') ? '\n' : ' ') : '';
      const inserted = sep + clipText;

      input.value = before + inserted + after;
      const nextPos = before.length + inserted.length;
      try {
        input.setSelectionRange(nextPos, nextPos);
      } catch {}
      if (wasInputFocused) input.focus();

      autoResizeTextarea();
      updateSlashMenuFromInput();
      updateTokenDisplay();
      syncStickySubagentUi();
      syncComposerActionState();
      showToast(`📋 Đã dán ${clipText.length.toLocaleString('en-US')} ký tự từ Clipboard`);
    } finally {
      els.pasteClipboardBtn.disabled = false;
    }
  }

  els.pasteClipboardBtn.addEventListener('click', () => handlePasteFromClipboard());

  els.promptInput.addEventListener('paste', (e) => {
    if (e.clipboardData && e.clipboardData.files && e.clipboardData.files.length > 0) {
      e.preventDefault();
      uploadFilesToServer(e.clipboardData.files);
    }
  });

  els.copyAttachToCwdToggle.checked = state.copyAttachToCwd;
  els.copyAttachToCwdToggle.addEventListener('change', () => {
    state.copyAttachToCwd = els.copyAttachToCwdToggle.checked;
    try {
      localStorage.setItem(STORAGE_KEYS.copyAttachToCwd, state.copyAttachToCwd ? '1' : '0');
    } catch {}
  });

  els.cleanupAttachmentsBtn.addEventListener('click', async () => {
    els.cleanupAttachmentsBtn.disabled = true;
    try {
      const res = await fetch('/api/attachments/cleanup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ maxAgeDays: 0 }),
      });
      const data = await res.json();
      if (res.ok) {
        state.pendingAttachments = [];
        renderPendingAttachments();
        syncComposerActionState();
        els.attachmentsStatsText.textContent = `📎 Kho đính kèm: ${data.count || 0} file · ${data.formattedSize || '0 B'}`;
        showToast(`Đã dọn ${data.deletedCount || 0} file (${data.formattedFreed || '0 B'})`);
      }
    } catch {
      showToast('Không thể dọn kho đính kèm');
    } finally {
      els.cleanupAttachmentsBtn.disabled = false;
    }
  });

  // Task Notify & Quick Notify controls
  let taskNotifyState = {
    available: true,
    enabled: false,
    vibrate: true,
    tts: false,
    minDurationSec: 8,
  };

  // [CARBON-CHECK: P5-lan-ui] LAN-Only PIN Lock & Pure SVG QR UI
  let lanState = null;
  let lanLockOverlayEl = null;
  function ensureLanLockOverlay(show) {
    if (!show) {
      if (lanLockOverlayEl) { lanLockOverlayEl.remove(); lanLockOverlayEl = null; }
      return;
    }
    if (lanLockOverlayEl) return;
    const ov = document.createElement('div');
    lanLockOverlayEl = ov;
    ov.dataset.lanLock = '1';
    ov.style.cssText = 'position:fixed;inset:0;z-index:9999;background:rgba(10,14,24,0.94);backdrop-filter:blur(6px);display:flex;align-items:center;justify-content:center;padding:20px;';
    const card = document.createElement('div');
    card.style.cssText = 'width:100%;max-width:340px;background:#111827;border:1px solid rgba(148,163,184,0.28);border-radius:14px;padding:18px;display:flex;flex-direction:column;gap:10px;color:#e2e8f0;';
    const h = document.createElement('div');
    h.style.cssText = 'font-size:15px;font-weight:700;';
    h.textContent = '🔐 Pocket AGY — Khóa PIN LAN';
    const p = document.createElement('div');
    p.style.cssText = 'font-size:12px;color:#94a3b8;';
    p.textContent = 'Thiết bị truy cập qua mạng LAN cần nhập mã PIN để mở khóa.';
    const inp = document.createElement('input');
    inp.type = 'password';
    inp.inputMode = 'numeric';
    inp.placeholder = 'Nhập mã PIN (4-16 ký tự)';
    inp.style.cssText = 'padding:10px 12px;border-radius:8px;border:1px solid rgba(148,163,184,0.35);background:#0f172a;color:#f8fafc;font-size:14px;';
    const err = document.createElement('div');
    err.style.cssText = 'font-size:12px;color:#f87171;min-height:16px;';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = '🔓 Mở khóa';
    btn.style.cssText = 'padding:10px 12px;border-radius:8px;border:none;background:#2563eb;color:#fff;font-weight:600;cursor:pointer;';
    const submit = async () => {
      const pin = inp.value.trim();
      if (!pin) { err.textContent = 'Vui lòng nhập PIN.'; return; }
      btn.disabled = true;
      err.textContent = '';
      try {
        const r = await fetch('/api/lan/verify', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pin }),
        });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) { err.textContent = d.error || 'Mã PIN không đúng.'; btn.disabled = false; return; }
        ov.remove();
        lanLockOverlayEl = null;
        window.location.reload();
      } catch {
        err.textContent = 'Không thể kết nối server.';
        btn.disabled = false;
      }
    };
    btn.addEventListener('click', submit);
    inp.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') submit(); });
    card.append(h, p, inp, err, btn);
    ov.appendChild(card);
    document.body.appendChild(ov);
    inp.focus();
  }
  function renderLanUi(d) {
    if (!d) return;
    lanState = d;
    const needAuth = Boolean(d.pinEnabled && !d.isLocal && !d.authenticated);
    ensureLanLockOverlay(needAuth);
    const url = (d.lanUrls && d.lanUrls[0]) || 'http://127.0.0.1:3000';
    if (els.lanSecurityStatusText) {
      els.lanSecurityStatusText.textContent = `📡 LAN (${url}): ${d.pinEnabled ? (needAuth ? '🔐 Cần nhập PIN' : '🔐 Đã khóa PIN') : 'Đang mở (Bypass 127.0.0.1)'}`;
    }
    if (els.saveLanPinBtn) {
      els.saveLanPinBtn.textContent = needAuth ? '🔓 Mở khóa PIN' : '💾 Lưu PIN';
    }
    if (els.disableLanPinBtn) {
      els.disableLanPinBtn.style.display = needAuth ? 'none' : '';
    }
    if (els.lanQrBox && d.qrSvg) {
      els.lanQrBox.innerHTML = d.qrSvg;
      const info = document.createElement('div');
      info.style.fontSize = '12px';
      const title = document.createElement('div');
      const b = document.createElement('b');
      b.textContent = 'Quét kết nối LAN:';
      title.appendChild(b);
      const urlDiv = document.createElement('div');
      urlDiv.style.cssText = 'color:#38bdf8;word-break:break-all;';
      urlDiv.textContent = url;
      info.append(title, urlDiv);
      els.lanQrBox.appendChild(info);
    }
  }
  async function fetchLanStatus() {
    try { const r = await fetch('/api/lan/status', { cache: 'no-store' }); if (r.ok) renderLanUi(await r.json()); } catch {}
  }
  if (els.toggleLanQrBtn) els.toggleLanQrBtn.addEventListener('click', () => {
    if (els.lanQrBox) els.lanQrBox.style.display = els.lanQrBox.style.display === 'none' ? 'flex' : 'none';
  });
  if (els.saveLanPinBtn) els.saveLanPinBtn.addEventListener('click', async () => {
    const pin = els.lanPinInput ? els.lanPinInput.value.trim() : '';
    const isVerify = lanState && !lanState.isLocal && !lanState.authenticated;
    try {
      const r = await fetch(isVerify ? '/api/lan/verify' : '/api/lan/pin', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(isVerify ? { pin } : { enabled: true, pin }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) { (typeof showToast === 'function' ? showToast : window.alert)(d.error || 'Lỗi PIN LAN'); return; }
      if (els.lanPinInput) els.lanPinInput.value = '';
      if (isVerify) { window.location.reload(); return; }
      renderLanUi(d);
      if (typeof showToast === 'function') showToast('Đã lưu mã PIN LAN');
    } catch {}
  });
  if (els.disableLanPinBtn) els.disableLanPinBtn.addEventListener('click', async () => {
    try {
      const r = await fetch('/api/lan/pin', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: false }) });
      if (r.ok) { renderLanUi(await r.json()); if (typeof showToast === 'function') showToast('Đã tắt khóa PIN LAN'); }
    } catch {}
  });
  fetchLanStatus();

  // [CARBON-CHECK: P5-pwa-wakelock-ui] /health PWA Auto-Boot & Termux Wake-Lock toggle
  let wakeLockOn = false;
  let pwaBootPollIv = null;
  let pwaBootPollStop = null;
  function renderWakeLockUi(d) {
    if (!d) return;
    if (d.isTermux === false && els.wakeLockRow) { els.wakeLockRow.style.display = 'none'; return; }
    wakeLockOn = Boolean(d.active);
    if (els.wakeLockStatusText) els.wakeLockStatusText.textContent = wakeLockOn ? '🔒 Wake-Lock: 🟢 Đang giữ thức' : '🔒 Wake-Lock: Đang tắt (Tiết kiệm pin)';
    if (els.toggleWakeLockBtn) els.toggleWakeLockBtn.textContent = wakeLockOn ? '✕ Tắt Wake-Lock' : '⚡ Bật Wake-Lock';
  }
  async function syncWakeLock(toggle = false) {
    try {
      const r = await fetch('/api/system/wakelock', toggle ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ active: !wakeLockOn }) } : { cache: 'no-store' });
      if (r.ok) renderWakeLockUi(await r.json());
    } catch {}
  }
  if (els.toggleWakeLockBtn) els.toggleWakeLockBtn.addEventListener('click', () => syncWakeLock(true));
  async function checkPwaHealth() {
    if (document.hidden) return;
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 1800);
    try {
      const r = await fetch('/health', { signal: ctrl.signal, cache: 'no-store' });
      clearTimeout(t);
      if (r.ok && els.pwaBootBanner) els.pwaBootBanner.style.display = 'none';
    } catch {
      clearTimeout(t);
      if (els.pwaBootBanner) els.pwaBootBanner.style.display = 'flex';
    }
  }
  if (els.pwaAutoBootBtn) els.pwaAutoBootBtn.addEventListener('click', async () => {
    const cmd = ',web --bg';
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) await navigator.clipboard.writeText(cmd);
    } catch {}
    els.pwaAutoBootBtn.textContent = '⏳ Đã copy ,web --bg — Đang chờ...';
    if (typeof showToast === 'function') showToast('Đã copy ",web --bg" — dán chạy trong Termux, trang sẽ tự tải lại!');
    if (pwaBootPollIv) { clearInterval(pwaBootPollIv); pwaBootPollIv = null; }
    if (pwaBootPollStop) { clearTimeout(pwaBootPollStop); pwaBootPollStop = null; }
    pwaBootPollIv = setInterval(async () => {
      await checkPwaHealth();
      if (els.pwaBootBanner && els.pwaBootBanner.style.display === 'none') {
        clearInterval(pwaBootPollIv);
        pwaBootPollIv = null;
        window.location.reload();
      }
    }, 1200);
    pwaBootPollStop = setTimeout(() => {
      if (pwaBootPollIv) { clearInterval(pwaBootPollIv); pwaBootPollIv = null; }
      pwaBootPollStop = null;
      if (els.pwaAutoBootBtn) els.pwaAutoBootBtn.textContent = '📋 Copy ,web --bg & Chờ Server';
    }, 30000);
  });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) checkPwaHealth(); });
  syncWakeLock(false);
  checkPwaHealth();

  // [CARBON-CHECK: P4-ui] Multi-Account Hot-Swap & Web OAuth UI
  let activeAccountId = '';
  let oauthEventSource = null;
  let oauthPollTimer = null;

  function stopOAuthWatch() {
    if (oauthEventSource) { try { oauthEventSource.close(); } catch {} oauthEventSource = null; }
    if (oauthPollTimer) { clearTimeout(oauthPollTimer); oauthPollTimer = null; }
  }

  function updateOAuthUrlBtn(authUrl) {
    if (!els.openOAuthUrlBtn) return;
    if (authUrl) {
      els.openOAuthUrlBtn.href = authUrl;
      els.openOAuthUrlBtn.style.pointerEvents = '';
      els.openOAuthUrlBtn.style.opacity = '1';
      els.openOAuthUrlBtn.textContent = '🌐 Mở Link Google OAuth';
    } else {
      els.openOAuthUrlBtn.href = '#';
      els.openOAuthUrlBtn.style.pointerEvents = 'none';
      els.openOAuthUrlBtn.style.opacity = '0.6';
      els.openOAuthUrlBtn.textContent = '⏳ Đang chờ link OAuth...';
    }
  }

  function startOAuthWatch() {
    if (oauthEventSource) return;
    if (typeof EventSource === 'function') {
      try {
        const es = new EventSource('/api/accounts/oauth/stream');
        oauthEventSource = es;
        es.onmessage = (ev) => {
          try {
            const msg = JSON.parse(ev.data);
            if (msg.type === 'oauth_status' && msg.oauth) {
              if (msg.oauth.authUrl) updateOAuthUrlBtn(msg.oauth.authUrl);
              if (!msg.oauth.running) { stopOAuthWatch(); fetchAccountsStatus(); }
            } else if (msg.type === 'oauth_url' && msg.url) {
              updateOAuthUrlBtn(msg.url);
            } else if (msg.type === 'oauth_done') {
              stopOAuthWatch();
              fetchAccountsStatus();
              fetchQuotaStatus(true);
              if (typeof showToast === 'function') {
                showToast(msg.code === 0 ? '✅ Đăng nhập OAuth thành công!' : '⚠️ Phiên OAuth đã kết thúc');
              }
            } else if (msg.type === 'oauth_error') {
              stopOAuthWatch();
              if (typeof showToast === 'function') showToast('Lỗi OAuth: ' + (msg.error || 'không rõ'));
            }
          } catch {}
        };
        es.onerror = () => {
          if (oauthEventSource === es) { try { es.close(); } catch {} oauthEventSource = null; }
          scheduleOAuthPoll(0);
        };
        return;
      } catch {}
    }
    scheduleOAuthPoll(0);
  }

  function scheduleOAuthPoll(attempt) {
    if (oauthPollTimer) clearTimeout(oauthPollTimer);
    if (attempt >= 15) return;
    oauthPollTimer = setTimeout(async () => {
      try {
        const r = await fetch('/api/accounts', { cache: 'no-store' });
        if (r.ok) {
          const d = await r.json();
          renderAccountsUi(d);
          if (d && d.oauth && d.oauth.running && !d.oauth.authUrl) {
            scheduleOAuthPoll(attempt + 1);
          }
        }
      } catch {}
    }, 2000);
  }

  function renderAccountsUi(d) {
    if (!d || !Array.isArray(d.profiles)) return;
    if (els.accountSelect) {
      els.accountSelect.innerHTML = '';
      for (const p of d.profiles) {
        const opt = document.createElement('option');
        opt.value = String(p.id || '');
        opt.textContent = `${p.label || p.id}${p.hasCredentials ? ' ✓' : ' (Chưa login)'}`;
        els.accountSelect.appendChild(opt);
      }
      if (d.activeProfileId) {
        activeAccountId = d.activeProfileId;
        els.accountSelect.value = d.activeProfileId;
      }
    }
    if (els.oauthFlowBox && d.oauth) {
      const running = Boolean(d.oauth.running);
      els.oauthFlowBox.style.display = running ? 'flex' : 'none';
      updateOAuthUrlBtn(running ? d.oauth.authUrl : '');
      if (running) startOAuthWatch();
      else stopOAuthWatch();
    }
  }

  async function fetchAccountsStatus() {
    try { const r = await fetch('/api/accounts', { cache: 'no-store' }); if (r.ok) renderAccountsUi(await r.json()); } catch {}
  }

  if (els.accountSelect) els.accountSelect.addEventListener('change', async () => {
    const nextId = els.accountSelect.value;
    try {
      const r = await fetch('/api/accounts/switch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ profileId: nextId }) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) {
        if (activeAccountId) els.accountSelect.value = activeAccountId;
        if (typeof showToast === 'function') showToast(d.error || 'Không thể đổi tài khoản lúc này');
        return;
      }
      renderAccountsUi(d);
      fetchQuotaStatus(true);
      if (typeof showToast === 'function') showToast('Đã chuyển tài khoản thành công');
    } catch {
      if (activeAccountId) els.accountSelect.value = activeAccountId;
    }
  });

  if (els.createAccountBtn) els.createAccountBtn.addEventListener('click', async () => {
    const lbl = window.prompt('Tên tài khoản mới (Lưu ý: Dùng Gmail độc lập ngoài Google Family Group):');
    if (!lbl || !lbl.trim()) return;
    try {
      const r = await fetch('/api/accounts/create', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ label: lbl.trim() }) });
      const d = await r.json().catch(() => ({}));
      if (r.ok) { renderAccountsUi(d); if (typeof showToast === 'function') showToast('Đã tạo hồ sơ tài khoản mới'); }
      else if (typeof showToast === 'function') showToast(d.error || 'Không thể tạo tài khoản');
    } catch {}
  });

  if (els.startOAuthBtn) els.startOAuthBtn.addEventListener('click', async () => {
    stopOAuthWatch();
    updateOAuthUrlBtn('');
    try {
      const r = await fetch('/api/accounts/oauth/start', { method: 'POST' });
      const d = await r.json().catch(() => ({}));
      if (r.ok) {
        renderAccountsUi(d);
        if (els.oauthFlowBox) els.oauthFlowBox.style.display = 'flex';
        startOAuthWatch();
      } else if (typeof showToast === 'function') {
        showToast(d.error || 'Không thể khởi chạy OAuth');
      }
    } catch {}
  });

  if (els.submitOAuthBtn) els.submitOAuthBtn.addEventListener('click', async () => {
    const val = els.oauthCallbackInput ? els.oauthCallbackInput.value.trim() : '';
    if (!val) return;
    try {
      const r = await fetch('/api/accounts/oauth/callback', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ codeOrUrl: val }) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || d.ok === false) {
        if (typeof showToast === 'function') showToast(d.error || 'Mã OAuth không hợp lệ');
        return;
      }
      if (els.oauthCallbackInput) els.oauthCallbackInput.value = '';
      if (typeof showToast === 'function') showToast('Đã gửi callback OAuth, đang xác nhận...');
      setTimeout(() => { fetchAccountsStatus(); fetchQuotaStatus(true); }, 1500);
    } catch {}
  });
  fetchAccountsStatus();

  // [CARBON-CHECK: P3-ui] Real-Time SSE Quota UI & 1s Live Countdown (Page Visibility paused)
  let latestQuotaState = null;
  let quotaRefreshing = false;
  let quotaBootRetries = 0;
  let quotaRetryTimer = null;
  let quotaAutoResetTs = 0;
  let quotaEventSource = null;
  let quotaReconnectTimer = null;

  function fmtQuotaCd(ts) {
    if (!ts) return '';
    const diff = ts - Date.now();
    if (diff <= 0) return ' (Ready!)';
    const totalSec = Math.floor(diff / 1000);
    const d = Math.floor(totalSec / 86400);
    const h = Math.floor((totalSec % 86400) / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    const pad = (n) => String(n).padStart(2, '0');
    if (d > 0) return ` (${d}d ${h}h ${pad(m)}m)`;
    if (h > 0) return ` (${h}h ${pad(m)}m ${pad(s)}s)`;
    return ` (${m}m ${pad(s)}s)`;
  }

  function fmtCycle(c) {
    if (!c) return '--%';
    if (c.disabled) return 'off';
    return (c.remainingPct ?? '--') + '%' + fmtQuotaCd(c.targetTimestamp);
  }

  function fmtUpdatedClock(ts) {
    if (!ts) return '';
    try {
      const dt = new Date(ts);
      const pad = (n) => String(n).padStart(2, '0');
      return ` · ${pad(dt.getHours())}:${pad(dt.getMinutes())}:${pad(dt.getSeconds())}`;
    } catch { return ''; }
  }

  function renderQuotaUi() {
    const q = latestQuotaState;
    if (els.refreshQuotaBtn) {
      els.refreshQuotaBtn.disabled = quotaRefreshing;
      els.refreshQuotaBtn.textContent = quotaRefreshing ? '⏳ Đang đồng bộ...' : '↻ Cập nhật Quota';
    }
    if (!q || !q.gemini) return;
    const gMin = q.geminiMinPct ?? '--';
    const cMin = q.thirdPartyMinPct ?? '--';
    const gDelta = q.delta && q.delta.gemini ? `(${q.delta.gemini > 0 ? '+' : ''}${q.delta.gemini}%)` : '';
    if (els.quotaChipBadge) {
      const spin = quotaRefreshing ? ' ⏳' : '';
      els.quotaChipBadge.textContent = `🔋 G:${gMin}%${gDelta} | C:${cMin}%${spin}`;
      els.quotaChipBadge.style.borderColor = q.geminiExhausted ? 'rgba(239,68,68,0.75)' : (q.geminiLowWarning ? 'rgba(245,158,11,0.75)' : '');
    }
    const clock = fmtUpdatedClock(q.updatedAt);
    if (els.quotaGeminiText) {
      els.quotaGeminiText.textContent = `🔋 Gemini: 5h ${fmtCycle(q.gemini.fiveHour)} | Week ${fmtCycle(q.gemini.weekly)}${clock}`;
    }
    if (els.quotaThirdPartyText) {
      els.quotaThirdPartyText.textContent = `🧩 Claude/GPT: 5h ${fmtCycle(q.thirdParty.fiveHour)} | Week ${fmtCycle(q.thirdParty.weekly)}`;
    }
    if (els.quotaFallbackBanner) {
      els.quotaFallbackBanner.style.display = q.fallbackSuggestion ? 'block' : 'none';
      els.quotaFallbackBanner.textContent = q.fallbackSuggestion ? ('⚠️ ' + q.fallbackSuggestion.message) : '';
    }

    // Tu dong refresh 1 lan khi dong ho reset ve Ready! (cooldown 60s)
    const now = Date.now();
    const targets = [
      q.gemini.fiveHour && q.gemini.fiveHour.targetTimestamp,
      q.gemini.weekly && q.gemini.weekly.targetTimestamp,
      q.thirdParty.fiveHour && q.thirdParty.fiveHour.targetTimestamp,
      q.thirdParty.weekly && q.thirdParty.weekly.targetTimestamp,
    ].filter((t) => typeof t === 'number' && t > 0);
    if (!document.hidden && !quotaRefreshing && targets.some((t) => t <= now) && (now - quotaAutoResetTs > 60000)) {
      quotaAutoResetTs = now;
      fetchQuotaStatus(true);
    }
  }

  function connectQuotaStream() {
    if (quotaEventSource || typeof EventSource !== 'function') return;
    try {
      const es = new EventSource('/api/quota/stream');
      quotaEventSource = es;
      es.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data);
          if (typeof msg.refreshing === 'boolean') quotaRefreshing = msg.refreshing;
          if (msg.quota) {
            latestQuotaState = msg.quota;
            if (msg.quota.geminiMinPct !== null) {
              quotaBootRetries = 0;
              if (quotaRetryTimer) { clearTimeout(quotaRetryTimer); quotaRetryTimer = null; }
            }
          }
          renderQuotaUi();
        } catch {}
      };
      es.onerror = () => {
        if (quotaEventSource === es) { try { es.close(); } catch {} quotaEventSource = null; }
        if (!quotaReconnectTimer) {
          quotaReconnectTimer = setTimeout(() => {
            quotaReconnectTimer = null;
            if (!document.hidden) connectQuotaStream();
          }, 5000);
        }
      };
    } catch {}
  }

  async function fetchQuotaStatus(manual = false) {
    if (manual) {
      quotaBootRetries = 0;
      quotaRefreshing = true;
      if (quotaRetryTimer) { clearTimeout(quotaRetryTimer); quotaRetryTimer = null; }
      renderQuotaUi();
    }
    try {
      const r = await fetch(manual ? '/api/quota/refresh' : '/api/quota', { method: manual ? 'POST' : 'GET', cache: 'no-store' });
      if (r.ok) {
        const d = await r.json();
        if (d && d.quota) {
          latestQuotaState = d.quota;
          if (d.quota.geminiMinPct !== null) {
            quotaBootRetries = 0;
            if (quotaRetryTimer) { clearTimeout(quotaRetryTimer); quotaRetryTimer = null; }
          } else if (!manual && quotaBootRetries < 3) {
            quotaBootRetries += 1;
            if (quotaRetryTimer) clearTimeout(quotaRetryTimer);
            quotaRetryTimer = setTimeout(() => {
              quotaRetryTimer = null;
              if (!document.hidden) fetchQuotaStatus(false);
            }, 3800 * quotaBootRetries);
          }
        }
      }
    } catch {} finally {
      if (manual) quotaRefreshing = false;
      renderQuotaUi();
    }
  }

  if (els.refreshQuotaBtn) els.refreshQuotaBtn.addEventListener('click', () => fetchQuotaStatus(true));
  connectQuotaStream();
  fetchQuotaStatus(false);
  setInterval(() => { if (!document.hidden && latestQuotaState) renderQuotaUi(); }, 1000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      connectQuotaStream();
      renderQuotaUi();
    }
  });

  // [CARBON-CHECK: P2-ui] Live RAM/Swap Header Chip & Manual Override (Page Visibility paused)
  function applyHardwareProfileUi(d) {
    if (!d || !d.profile) return;
    const p = d.profile, m = p.memory || {};
    const aG = m.availMb ? (m.availMb / 1024).toFixed(1) : '--', tG = m.totalMb ? (m.totalMb / 1024).toFixed(1) : '--';
    if (els.ramChipBadge) {
      els.ramChipBadge.textContent = `🧠 ${aG}/${tG}G (${p.tierKey || '2/2'})`;
      els.ramChipBadge.style.borderColor = m.lowMemoryPressure ? 'rgba(239,68,68,0.6)' : '';
    }
    if (els.hwProfileStatusText) els.hwProfileStatusText.textContent = `🧠 ${p.label} | Free ${m.availMb || 0}MB RAM / ${m.swapFreeMb || 0}MB Swap`;
    if (els.hwOverrideSelect && p.overrideMode) els.hwOverrideSelect.value = p.overrideMode;
  }
  async function refreshHardwareStatus() {
    if (document.hidden) return;
    try { const r = await fetch('/api/system/hardware', { cache: 'no-store' }); if (r.ok) applyHardwareProfileUi(await r.json()); } catch {}
  }
  if (els.hwOverrideSelect) {
    els.hwOverrideSelect.addEventListener('change', async () => {
      try { const r = await fetch('/api/system/hardware', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ overrideMode: els.hwOverrideSelect.value }) }); if (r.ok) applyHardwareProfileUi(await r.json()); } catch {}
    });
  }
  refreshHardwareStatus();
  setInterval(() => { if (!document.hidden) refreshHardwareStatus(); }, 25000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshHardwareStatus(); });

  // [CARBON-CHECK: P1-env] Hide Termux-specific controls when running on Desktop PC
  function applyTaskNotifyUi(data) {
    if (!data || data.available === false) {
      if (data && data.isDesktopPc) {
        if (els.toggleTaskNotifyBtn) els.toggleTaskNotifyBtn.style.display = 'none';
        if (els.testTaskNotifyBtn) els.testTaskNotifyBtn.style.display = 'none';
        if (els.taskNotifyOptionsRow) els.taskNotifyOptionsRow.style.display = 'none';
        if (els.taskNotifyStatusText) els.taskNotifyStatusText.textContent = '🖥️ PC Mode (Termux:API off)';
        return;
      }
      els.taskNotifyStatusText.textContent = '🔔 Báo khi xong việc: Cần cài gói termux-api';
      els.toggleTaskNotifyBtn.textContent = 'Chưa có Termux:API';
      els.toggleTaskNotifyBtn.disabled = true;
      els.toggleTaskNotifyBtn.className = 'btn-xs';
      els.testTaskNotifyBtn.disabled = true;
      els.taskNotifyOptionsRow.style.display = 'none';
      return;
    }
    taskNotifyState = { ...taskNotifyState, ...data };
    els.toggleTaskNotifyBtn.disabled = false;
    els.testTaskNotifyBtn.disabled = false;
    els.taskNotifyOptionsRow.style.display = 'flex';
    els.taskNotifyVibrateToggle.checked = Boolean(data.vibrate);
    els.taskNotifyTtsToggle.checked = Boolean(data.tts);
    const minStr = String(data.minDurationSec ?? 8);
    if (Array.from(els.taskNotifyMinSecSelect.options).some((o) => o.value === minStr)) {
      els.taskNotifyMinSecSelect.value = minStr;
    }

    if (data.enabled) {
      const modes = ['Thông báo'];
      if (data.vibrate) modes.push('Rung');
      if (data.tts) modes.push('Giọng nói');
      els.taskNotifyStatusText.textContent = `🔔 Báo khi xong việc: 🟢 Bật (${modes.join(' + ')})`;
      els.toggleTaskNotifyBtn.textContent = '✕ Tắt';
      els.toggleTaskNotifyBtn.className = 'btn-xs danger';
    } else {
      els.taskNotifyStatusText.textContent = '🔔 Báo khi xong việc: Đang tắt (bật để thoát đi lướt app khác thoải mái)';
      els.toggleTaskNotifyBtn.textContent = '🔔 Bật báo xong';
      els.toggleTaskNotifyBtn.className = 'btn-xs primary';
    }
  }

  async function loadTaskNotifyStatus() {
    try {
      const res = await fetch('/api/task-notify', { cache: 'no-store' });
      if (!res.ok) return;
      applyTaskNotifyUi(await res.json());
    } catch {}
  }

  async function saveTaskNotifyPatch(patch, toastMsg = '') {
    try {
      const res = await fetch('/api/task-notify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        showToast(data.error || 'Không thể lưu cài đặt thông báo');
        return;
      }
      applyTaskNotifyUi(data);
      if (toastMsg) showToast(toastMsg);
    } catch {
      showToast('Lỗi kết nối tới Server');
    }
  }

  els.toggleTaskNotifyBtn.addEventListener('click', () => {
    const nextEnable = !taskNotifyState.enabled;
    saveTaskNotifyPatch(
      { enabled: nextEnable },
      nextEnable ? '✅ Đã bật thông báo khi Agent làm xong việc!' : 'Đã tắt thông báo hoàn thành tác vụ'
    );
  });

  els.taskNotifyVibrateToggle.addEventListener('change', () => {
    saveTaskNotifyPatch(
      { vibrate: els.taskNotifyVibrateToggle.checked },
      els.taskNotifyVibrateToggle.checked ? '📳 Đã bật rung khi hoàn thành' : 'Đã tắt rung'
    );
  });

  els.taskNotifyTtsToggle.addEventListener('change', () => {
    saveTaskNotifyPatch(
      { tts: els.taskNotifyTtsToggle.checked },
      els.taskNotifyTtsToggle.checked ? '🔊 Đã bật giọng nói tiếng Việt báo cáo khi xong!' : '🔇 Đã tắt đọc giọng nói'
    );
  });

  els.taskNotifyMinSecSelect.addEventListener('change', () => {
    const sec = Number(els.taskNotifyMinSecSelect.value) || 0;
    saveTaskNotifyPatch(
      { minDurationSec: sec },
      sec === 0 ? 'Sẽ báo cho mọi lượt chạy hoàn tất' : `Sẽ báo khi tác vụ ≥ ${sec}s hoặc khi đóng Web`
    );
  });

  els.testTaskNotifyBtn.addEventListener('click', async () => {
    els.testTaskNotifyBtn.disabled = true;
    els.testTaskNotifyBtn.textContent = '⏳...';
    try {
      const curTab = getCurrentTabMeta();
      const res = await fetch('/api/task-notify/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tabId: state.activeTabId || '',
          tabTitle: curTab ? curTab.title : 'Pocket AGY',
        }),
      });
      const data = await res.json().catch(() => ({}));
      showToast(res.ok ? '🔔 Đã đẩy thông báo thử lên điện thoại!' : (data.error || 'Không thể gửi thông báo thử'));
    } catch {
      showToast('Lỗi kết nối khi gửi thông báo thử');
    } finally {
      els.testTaskNotifyBtn.disabled = false;
      els.testTaskNotifyBtn.textContent = '🔔 Thử';
    }
  });

  let quickNotifyEnabled = false;

  function applyQuickNotifyUi(data) {
    if (!data || data.available === false) {
      if (data && data.isDesktopPc) {
        if (els.toggleQuickNotifyBtn) els.toggleQuickNotifyBtn.style.display = 'none';
        if (els.quickNotifyStatusText) els.quickNotifyStatusText.textContent = '🖥️ PC Mode (Quick Notify off)';
        return;
      }
      els.quickNotifyStatusText.textContent = '📲 Giao lệnh nhanh: Cần cài gói termux-api';
      els.toggleQuickNotifyBtn.textContent = 'Chưa có Termux:API';
      els.toggleQuickNotifyBtn.disabled = true;
      els.toggleQuickNotifyBtn.className = 'btn-xs';
      return;
    }
    quickNotifyEnabled = Boolean(data.enabled);
    els.toggleQuickNotifyBtn.disabled = false;
    if (quickNotifyEnabled) {
      els.quickNotifyStatusText.textContent = data.running
        ? '📲 Thanh giao lệnh nhanh: ⏳ Đang xử lý lệnh...'
        : '📲 Thanh giao lệnh nhanh: 🟢 Đang ghim trên thanh thông báo';
      els.toggleQuickNotifyBtn.textContent = '✕ Tắt ghim';
      els.toggleQuickNotifyBtn.className = 'btn-xs danger';
    } else {
      els.quickNotifyStatusText.textContent = '📲 Giao lệnh nhanh: Chạm để ghim ô nhập lên thanh thông báo';
      els.toggleQuickNotifyBtn.textContent = '⚡ Ghim lên thông báo';
      els.toggleQuickNotifyBtn.className = 'btn-xs primary';
    }
  }

  async function loadQuickNotifyStatus() {
    try {
      const res = await fetch('/api/quick-notify', { cache: 'no-store' });
      if (!res.ok) return;
      applyQuickNotifyUi(await res.json());
    } catch {}
  }

  els.toggleQuickNotifyBtn.addEventListener('click', async () => {
    const targetEnable = !quickNotifyEnabled;
    els.toggleQuickNotifyBtn.disabled = true;
    els.toggleQuickNotifyBtn.textContent = targetEnable ? '⏳ Đang ghim...' : '⏳ Đang tắt...';
    try {
      const res = await fetch('/api/quick-notify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: targetEnable }),
      });
      const data = await res.json();
      if (!res.ok) {
        showToast(data.error || 'Không thể bật/tắt thanh giao lệnh nhanh');
        loadQuickNotifyStatus();
        return;
      }
      applyQuickNotifyUi(data);
      showToast(data.enabled ? '✅ Đã ghim thanh giao lệnh lên Thông báo điện thoại!' : 'Đã ẩn thanh giao lệnh nhanh');
      if (data.enabled) {
        fetch('/api/tabs', { cache: 'no-store' })
          .then((r) => (r.ok ? r.json() : null))
          .then((d) => {
            if (d) applyServerTabsIndex(d);
          })
          .catch(() => {});
      }
    } catch {
      showToast('Lỗi kết nối tới Server');
      els.toggleQuickNotifyBtn.disabled = false;
    }
  });

  const onToggleSettingsClick = () => {
    toggleSettings();
    if (els.settingsPanel.classList.contains('open')) {
      loadTaskNotifyStatus();
      loadQuickNotifyStatus();
      syncPwaInstallUi();
    }
  };
  els.toggleSettingsArea.addEventListener('click', onToggleSettingsClick);
  els.summaryLine.addEventListener('click', onToggleSettingsClick);
  els.toggleSettingsBtn.addEventListener('click', onToggleSettingsClick);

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

  els.promptInput.addEventListener('input', () => {
    autoResizeTextarea();
    updateSlashMenuFromInput();
    updateTokenDisplay();
    syncStickySubagentUi();
    syncComposerActionState();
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

  els.chatViewport.addEventListener('scroll', () => {
    const near = isNearBottom();
    state.stickToBottom = near;
    els.scrollBottomBtn.classList.toggle('visible', !near);
  });

  els.scrollBottomBtn.addEventListener('click', () => scrollToBottom(true));

  // ===== KHỞI TẠO NHANH TỨC THÌ =====
  document.body.classList.toggle('page-hidden', document.hidden);
  restoreCachedModelsSync();
  syncHeaderSummary();
  renderQuickPrompts();

  refreshSlotChip();
  loadModels(false);
  loadSubagentsFromServer();
  bootstrapTabsFromServer();
  refreshAttachmentsStats();
  loadTaskNotifyStatus();
  loadQuickNotifyStatus();
  syncPwaInstallUi();
})();
