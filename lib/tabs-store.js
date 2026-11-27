'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  VALID_MODES,
  VALID_EFFORTS,
  ensureDirSync,
  isSafeId,
  isPathInside,
  readJsonSafeSync,
  readJsonSafe,
  writeJsonAtomic,
  emptyTokenBreakdown,
  normalizeTokenBreakdown,
  readLatestUsageFromTranscriptSync,
} = require('./storage');

const DEFAULT_TAB_TITLE = 'Tab mới';
const MAX_MESSAGES_PER_TAB = 200;
const MAX_MESSAGE_TEXT_CHARS = 250000;
const MAX_LOGS_PER_MESSAGE = 160;
const SAFE_HANDLE_REGEX = /^[a-z0-9_-]{1,32}$/;

function normalizeSubagentHandleField(raw) {
  if (typeof raw !== 'string') return '';
  const clean = raw.trim().replace(/^@+/, '').toLowerCase();
  return SAFE_HANDLE_REGEX.test(clean) ? clean : '';
}

function normalizeSubagentSessionsMap(rawMap) {
  if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) return {};
  const result = {};
  for (const [rawKey, entry] of Object.entries(rawMap)) {
    const handle = normalizeSubagentHandleField(rawKey);
    if (!handle || !entry || typeof entry !== 'object') continue;
    const sessionId =
      typeof entry.sessionId === 'string' && !entry.sessionId.startsWith('-')
        ? entry.sessionId.trim().slice(0, 120)
        : '';
    const bd = normalizeTokenBreakdown(entry.tokenBreakdown, entry.contextTokens || 0);
    result[handle] = {
      sessionId,
      contextTokens: bd.contextTokens,
      tokenBreakdown: bd,
      updatedAt: Number(entry.updatedAt) > 0 ? Number(entry.updatedAt) : Date.now(),
    };
  }
  return result;
}

function cloneSubagentSessionsMap(mapObj) {
  const out = {};
  if (!mapObj || typeof mapObj !== 'object') return out;
  for (const [k, v] of Object.entries(mapObj)) {
    if (!v || typeof v !== 'object') continue;
    out[k] = {
      sessionId: v.sessionId || '',
      contextTokens: Number(v.contextTokens) || 0,
      tokenBreakdown: { ...(v.tokenBreakdown || emptyTokenBreakdown()) },
      updatedAt: Number(v.updatedAt) || 0,
    };
  }
  return out;
}

function generateTabId() {
  return `tab_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
}

function generateMessageId() {
  return `msg_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
}

function sanitizeShortTitle(rawTitle, fallback = DEFAULT_TAB_TITLE) {
  if (typeof rawTitle !== 'string') return fallback;
  const cleaned = rawTitle.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return fallback;
  return cleaned.slice(0, 80);
}

function deriveAutoTitleFromPrompt(rawPrompt) {
  if (typeof rawPrompt !== 'string') return '';
  let text = rawPrompt.replace(/[\x00-\x1f\x7f]/g, ' ').trim();
  // Bỏ tiền tố @handle nếu người dùng gọi subagent ở đầu câu
  text = text.replace(/^@[a-zA-Z0-9_-]{1,32}\s+/, '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  if (text.length <= 36) return text;
  return `${text.slice(0, 35).trimEnd()}…`;
}

function normalizeMessageRecord(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const role = raw.role === 'user' ? 'user' : 'assistant';
  const text = typeof raw.text === 'string' ? raw.text.slice(0, MAX_MESSAGE_TEXT_CHARS) : '';
  const logs = Array.isArray(raw.logs)
    ? raw.logs.slice(-MAX_LOGS_PER_MESSAGE).map((lg) => ({
        text: typeof lg?.text === 'string' ? lg.text.slice(0, 4000) : '',
        statusClass: ['active', 'done', 'error'].includes(lg?.statusClass) ? lg.statusClass : 'done',
      }))
    : [];

  const attachments = Array.isArray(raw.attachments)
    ? raw.attachments.slice(0, 20).map((att) => ({
        id: typeof att?.id === 'string' ? att.id.slice(0, 80) : '',
        name: typeof att?.name === 'string' ? att.name.slice(0, 120) : 'file',
        size: Math.max(0, Number(att?.size) || 0),
        mime: typeof att?.mime === 'string' ? att.mime.slice(0, 80) : 'application/octet-stream',
        isImage: Boolean(att?.isImage),
        previewUrl: typeof att?.previewUrl === 'string' ? att.previewUrl.slice(0, 300) : '',
        cwdCopied: Boolean(att?.cwdCopied),
      }))
    : [];

  let subagent = null;
  if (raw.subagent && typeof raw.subagent === 'object' && typeof raw.subagent.handle === 'string') {
    subagent = {
      handle: raw.subagent.handle.slice(0, 32),
      name: typeof raw.subagent.name === 'string' ? raw.subagent.name.slice(0, 80) : raw.subagent.handle,
      model: typeof raw.subagent.model === 'string' ? raw.subagent.model.slice(0, 160) : 'Auto',
    };
  }

  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id.slice(0, 64) : generateMessageId(),
    turnId: typeof raw.turnId === 'string' ? raw.turnId.slice(0, 80) : '',
    role,
    text,
    logs,
    attachments,
    subagent,
    notice: typeof raw.notice === 'string' ? raw.notice.slice(0, 4000) : '',
    meta: typeof raw.meta === 'string' ? raw.meta.slice(0, 300) : '',
    createdAt: Number(raw.createdAt) > 0 ? Number(raw.createdAt) : Date.now(),
  };
}

function createTabsStore({ dataDir, defaultCwd = '/root/pocket-agy' }) {
  const indexFile = path.join(dataDir, 'tabs-index.json');
  const tabsDir = path.join(dataDir, 'tabs');
  ensureDirSync(tabsDir);

  const tabLocks = new Map();
  let isFreshBootstrap = false;

  function normalizeTabMeta(raw) {
    if (!raw || typeof raw !== 'object' || !isSafeId(raw.id)) return null;
    const now = Date.now();
    const breakdown = normalizeTokenBreakdown(raw.tokenBreakdown, raw.contextTokens);
    return {
      id: raw.id,
      title: sanitizeShortTitle(raw.title, DEFAULT_TAB_TITLE),
      titleLocked: Boolean(raw.titleLocked),
      hasAutoTitled: Boolean(raw.hasAutoTitled),
      sessionId: typeof raw.sessionId === 'string' && !raw.sessionId.startsWith('-')
        ? raw.sessionId.trim().slice(0, 120)
        : '',
      activeSubagentHandle: normalizeSubagentHandleField(raw.activeSubagentHandle),
      subagentSessions: normalizeSubagentSessionsMap(raw.subagentSessions),
      cwd: typeof raw.cwd === 'string' && raw.cwd.trim() ? raw.cwd.trim().slice(0, 500) : defaultCwd,
      model: typeof raw.model === 'string' && raw.model.trim() && !raw.model.trim().startsWith('-')
        ? raw.model.trim().slice(0, 160)
        : 'Auto',
      mode: VALID_MODES.has(raw.mode) ? raw.mode : 'auto',
      effort: VALID_EFFORTS.has(raw.effort) ? raw.effort : 'Default',
      pinned: Boolean(raw.pinned),
      archived: Boolean(raw.archived),
      contextTokens: breakdown.contextTokens,
      tokenBreakdown: breakdown,
      createdAt: Number(raw.createdAt) > 0 ? Number(raw.createdAt) : now,
      updatedAt: Number(raw.updatedAt) > 0 ? Number(raw.updatedAt) : now,
    };
  }

  function buildNewTabMeta(opts = {}) {
    const now = Date.now();
    const id = isSafeId(opts.id) ? opts.id : generateTabId();
    const breakdown = normalizeTokenBreakdown(opts.tokenBreakdown, opts.contextTokens || 0);
    const customTitle = typeof opts.title === 'string' && opts.title.trim()
      ? sanitizeShortTitle(opts.title)
      : DEFAULT_TAB_TITLE;
    return {
      id,
      title: customTitle,
      titleLocked: Boolean(opts.titleLocked),
      hasAutoTitled: Boolean(opts.hasAutoTitled),
      sessionId: typeof opts.sessionId === 'string' && !opts.sessionId.startsWith('-')
        ? opts.sessionId.trim().slice(0, 120)
        : '',
      activeSubagentHandle: normalizeSubagentHandleField(opts.activeSubagentHandle),
      subagentSessions: normalizeSubagentSessionsMap(opts.subagentSessions),
      cwd: typeof opts.cwd === 'string' && opts.cwd.trim() ? opts.cwd.trim().slice(0, 500) : defaultCwd,
      model: typeof opts.model === 'string' && opts.model.trim() && !opts.model.trim().startsWith('-')
        ? opts.model.trim().slice(0, 160)
        : 'Auto',
      mode: VALID_MODES.has(opts.mode) ? opts.mode : 'auto',
      effort: VALID_EFFORTS.has(opts.effort) ? opts.effort : 'Default',
      pinned: Boolean(opts.pinned),
      archived: Boolean(opts.archived),
      contextTokens: breakdown.contextTokens,
      tokenBreakdown: breakdown,
      createdAt: now,
      updatedAt: now,
    };
  }

  let state = (() => {
    const existing = readJsonSafeSync(indexFile, null);
    if (existing && Array.isArray(existing.tabs)) {
      const seen = new Set();
      const tabs = [];
      for (const item of existing.tabs) {
        const norm = normalizeTabMeta(item);
        if (norm && !seen.has(norm.id)) {
          seen.add(norm.id);
          tabs.push(norm);
        }
      }
      if (tabs.length > 0) {
        let activeTabId = typeof existing.activeTabId === 'string' ? existing.activeTabId : '';
        const openTabs = tabs.filter((t) => !t.archived);
        if (openTabs.length === 0) {
          const fresh = buildNewTabMeta();
          tabs.unshift(fresh);
          activeTabId = fresh.id;
        } else if (!openTabs.some((t) => t.id === activeTabId)) {
          activeTabId = openTabs[0].id;
        }
        return { version: 1, activeTabId, tabs };
      }
    }

    isFreshBootstrap = true;
    const initialTab = buildNewTabMeta();
    const initialState = {
      version: 1,
      activeTabId: initialTab.id,
      tabs: [initialTab],
    };
    writeJsonAtomic(indexFile, initialState).catch(() => {});
    writeJsonAtomic(path.join(tabsDir, `${initialTab.id}.json`), {
      id: initialTab.id,
      messages: [],
    }).catch(() => {});
    return initialState;
  })();

  function getTabFilePath(tabId) {
    if (!isSafeId(tabId)) {
      throw Object.assign(new Error('Mã Tab không hợp lệ.'), { statusCode: 400 });
    }
    const target = path.join(tabsDir, `${tabId}.json`);
    if (!isPathInside(target, tabsDir)) {
      throw Object.assign(new Error('Đường dẫn Tab không hợp lệ.'), { statusCode: 400 });
    }
    return target;
  }

  function withTabLock(tabId, fn) {
    const prev = tabLocks.get(tabId) || Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    const tracked = next.finally(() => {
      if (tabLocks.get(tabId) === tracked) {
        tabLocks.delete(tabId);
      }
    });
    tabLocks.set(tabId, tracked);
    return tracked;
  }

  function cloneTabMeta(t) {
    if (!t) return null;
    return {
      ...t,
      tokenBreakdown: { ...(t.tokenBreakdown || emptyTokenBreakdown()) },
      subagentSessions: cloneSubagentSessionsMap(t.subagentSessions),
    };
  }

  function persistIndex() {
    const snapshot = {
      version: 1,
      activeTabId: state.activeTabId,
      tabs: state.tabs.map((t) => cloneTabMeta(t)),
    };
    return writeJsonAtomic(indexFile, snapshot);
  }

  function getOrderedTabs() {
    const openPinned = [];
    const openNormal = [];
    const archivedList = [];
    for (const t of state.tabs) {
      const copy = cloneTabMeta(t);
      if (copy.archived) {
        archivedList.push(copy);
      } else if (copy.pinned) {
        openPinned.push(copy);
      } else {
        openNormal.push(copy);
      }
    }
    archivedList.sort((a, b) => b.updatedAt - a.updatedAt);
    return [...openPinned, ...openNormal, ...archivedList];
  }

  function ensureAtLeastOneOpenTab() {
    const openTabs = state.tabs.filter((t) => !t.archived);
    if (openTabs.length === 0) {
      const fresh = buildNewTabMeta();
      state.tabs.unshift(fresh);
      state.activeTabId = fresh.id;
      writeJsonAtomic(getTabFilePath(fresh.id), { id: fresh.id, messages: [] }).catch(() => {});
      return fresh;
    }
    if (!openTabs.some((t) => t.id === state.activeTabId)) {
      const pinnedFirst = openTabs.find((t) => t.pinned) || openTabs[0];
      state.activeTabId = pinnedFirst.id;
    }
    return null;
  }

  function getIndexSnapshot() {
    ensureAtLeastOneOpenTab();
    return {
      activeTabId: state.activeTabId,
      isFreshBootstrap,
      tabs: getOrderedTabs(),
    };
  }

  function getTabMeta(tabId) {
    if (!isSafeId(tabId)) return null;
    const found = state.tabs.find((t) => t.id === tabId);
    return found ? cloneTabMeta(found) : null;
  }

  function getActiveOrDefaultTab() {
    ensureAtLeastOneOpenTab();
    return getTabMeta(state.activeTabId) || getTabMeta(state.tabs[0]?.id);
  }

  async function createTab(opts = {}) {
    const baseTab = getActiveOrDefaultTab();
    const nextMeta = buildNewTabMeta({
      cwd: opts.cwd || (baseTab ? baseTab.cwd : defaultCwd),
      model: opts.model || (baseTab ? baseTab.model : 'Auto'),
      mode: opts.mode || (baseTab ? baseTab.mode : 'auto'),
      effort: opts.effort || (baseTab ? baseTab.effort : 'Default'),
      activeSubagentHandle: opts.activeSubagentHandle || '',
      title: opts.title,
      titleLocked: Boolean(opts.title && opts.titleLocked),
    });

    state.tabs.push(nextMeta);
    if (opts.activate !== false) {
      state.activeTabId = nextMeta.id;
    }

    const filePath = getTabFilePath(nextMeta.id);
    await Promise.all([
      writeJsonAtomic(filePath, { id: nextMeta.id, messages: [] }),
      persistIndex(),
    ]);

    return {
      tab: cloneTabMeta(nextMeta),
      messages: [],
      ...getIndexSnapshot(),
    };
  }

  async function readTabMessagesRaw(tabId) {
    const filePath = getTabFilePath(tabId);
    const doc = await readJsonSafe(filePath, { id: tabId, messages: [] });
    const rawList = Array.isArray(doc?.messages) ? doc.messages : [];
    const normalized = [];
    for (const item of rawList) {
      const norm = normalizeMessageRecord(item);
      if (norm) normalized.push(norm);
    }
    return normalized;
  }

  async function getTabDetail(tabId, { activate = false } = {}) {
    if (!isSafeId(tabId)) {
      throw Object.assign(new Error('Mã Tab không hợp lệ.'), { statusCode: 400 });
    }
    const target = state.tabs.find((t) => t.id === tabId);
    if (!target) {
      throw Object.assign(new Error('Không tìm thấy Tab yêu cầu.'), { statusCode: 404 });
    }

    let indexDirty = false;
    if (activate) {
      if (target.archived) {
        target.archived = false;
        target.updatedAt = Date.now();
        indexDirty = true;
      }
      if (state.activeTabId !== target.id) {
        state.activeTabId = target.id;
        indexDirty = true;
      }
    }

    if (target.sessionId && (!target.contextTokens || target.contextTokens === 0)) {
      const recovered = readLatestUsageFromTranscriptSync(target.sessionId);
      if (recovered) {
        target.tokenBreakdown = recovered;
        target.contextTokens = recovered.contextTokens;
        indexDirty = true;
      }
    }

    if (target.subagentSessions && typeof target.subagentSessions === 'object') {
      for (const saEntry of Object.values(target.subagentSessions)) {
        if (saEntry && saEntry.sessionId && (!saEntry.contextTokens || saEntry.contextTokens === 0)) {
          const recoveredSa = readLatestUsageFromTranscriptSync(saEntry.sessionId);
          if (recoveredSa) {
            saEntry.tokenBreakdown = recoveredSa;
            saEntry.contextTokens = recoveredSa.contextTokens;
            indexDirty = true;
          }
        }
      }
    }

    const messages = await withTabLock(tabId, () => readTabMessagesRaw(tabId));
    if (indexDirty) {
      await persistIndex();
    }

    return {
      tab: cloneTabMeta(target),
      messages,
      ...getIndexSnapshot(),
    };
  }

  function applySubagentSessionPatchToTarget(target, saPatch) {
    if (!target || !saPatch || typeof saPatch !== 'object') return false;
    const handle = normalizeSubagentHandleField(saPatch.handle);
    if (!handle) return false;
    if (!target.subagentSessions || typeof target.subagentSessions !== 'object') {
      target.subagentSessions = {};
    }
    const prev = target.subagentSessions[handle] || {
      sessionId: '',
      contextTokens: 0,
      tokenBreakdown: emptyTokenBreakdown(),
      updatedAt: 0,
    };

    const nextSid =
      typeof saPatch.sessionId === 'string' && saPatch.sessionId.trim() && !saPatch.sessionId.trim().startsWith('-')
        ? saPatch.sessionId.trim().slice(0, 120)
        : prev.sessionId;

    const nextBd =
      saPatch.tokenBreakdown !== undefined || saPatch.contextTokens !== undefined
        ? normalizeTokenBreakdown(
            saPatch.tokenBreakdown || prev.tokenBreakdown,
            saPatch.contextTokens ?? prev.contextTokens
          )
        : prev.tokenBreakdown || emptyTokenBreakdown();

    target.subagentSessions[handle] = {
      sessionId: nextSid,
      contextTokens: nextBd.contextTokens,
      tokenBreakdown: nextBd,
      updatedAt: Date.now(),
    };
    return true;
  }

  async function updateTabMeta(tabId, patch = {}) {
    if (!isSafeId(tabId)) {
      throw Object.assign(new Error('Mã Tab không hợp lệ.'), { statusCode: 400 });
    }
    const target = state.tabs.find((t) => t.id === tabId);
    if (!target) {
      throw Object.assign(new Error('Không tìm thấy Tab cần cập nhật.'), { statusCode: 404 });
    }

    let touched = false;

    if (typeof patch.title === 'string') {
      target.title = sanitizeShortTitle(patch.title, target.title);
      if (patch.manualRename !== false) {
        target.titleLocked = true;
      }
      touched = true;
    }

    if (typeof patch.cwd === 'string' && patch.cwd.trim()) {
      target.cwd = patch.cwd.trim().slice(0, 500);
      touched = true;
    }

    if (typeof patch.model === 'string' && patch.model.trim() && !patch.model.trim().startsWith('-')) {
      target.model = patch.model.trim().slice(0, 160);
      touched = true;
    }

    if (typeof patch.mode === 'string' && VALID_MODES.has(patch.mode)) {
      target.mode = patch.mode;
      touched = true;
    }

    if (typeof patch.effort === 'string' && VALID_EFFORTS.has(patch.effort)) {
      target.effort = patch.effort;
      touched = true;
    }

    if (typeof patch.sessionId === 'string' && !patch.sessionId.startsWith('-')) {
      target.sessionId = patch.sessionId.trim().slice(0, 120);
      touched = true;
    }

    if (patch.activeSubagentHandle !== undefined) {
      const nextHandle = patch.activeSubagentHandle === null || patch.activeSubagentHandle === ''
        ? ''
        : normalizeSubagentHandleField(String(patch.activeSubagentHandle));
      if (target.activeSubagentHandle !== nextHandle) {
        target.activeSubagentHandle = nextHandle;
        touched = true;
      }
    }

    if (patch.subagentSessionPatch) {
      if (applySubagentSessionPatchToTarget(target, patch.subagentSessionPatch)) {
        touched = true;
      }
    }

    if (typeof patch.pinned === 'boolean') {
      target.pinned = patch.pinned;
      touched = true;
    }

    if (typeof patch.archived === 'boolean') {
      target.archived = patch.archived;
      if (!patch.archived && patch.activate !== false) {
        state.activeTabId = target.id;
      }
      touched = true;
    }

    if (patch.tokenBreakdown !== undefined || patch.contextTokens !== undefined) {
      const nextBreakdown = normalizeTokenBreakdown(
        patch.tokenBreakdown || target.tokenBreakdown,
        patch.contextTokens ?? target.contextTokens
      );
      if (patch.contextTokens !== undefined && patch.tokenBreakdown === undefined) {
        nextBreakdown.contextTokens = Math.max(0, Math.round(Number(patch.contextTokens) || 0));
      }
      target.tokenBreakdown = nextBreakdown;
      target.contextTokens = nextBreakdown.contextTokens;
      touched = true;
    }

    if (patch.activate === true && !target.archived) {
      state.activeTabId = target.id;
    }

    if (touched) {
      target.updatedAt = Date.now();
    }

    ensureAtLeastOneOpenTab();
    await persistIndex();

    return {
      tab: cloneTabMeta(target),
      ...getIndexSnapshot(),
    };
  }

  async function autoTitleFromPrompt(tabId, promptText) {
    const target = state.tabs.find((t) => t.id === tabId);
    if (!target || target.titleLocked || target.hasAutoTitled) return null;
    const candidate = deriveAutoTitleFromPrompt(promptText);
    if (!candidate) return null;
    target.title = candidate;
    target.hasAutoTitled = true;
    target.updatedAt = Date.now();
    await persistIndex();
    return target.title;
  }

  async function appendMessage(tabId, messageObj, metaPatch = null) {
    const target = state.tabs.find((t) => t.id === tabId);
    if (!target) return null;

    const normalizedMsg = normalizeMessageRecord(messageObj);
    if (!normalizedMsg) return null;

    await withTabLock(tabId, async () => {
      const filePath = getTabFilePath(tabId);
      const currentMessages = await readTabMessagesRaw(tabId);

      // Chống ghi trùng cùng turnId + role assistant nếu gọi lặp
      if (normalizedMsg.turnId && normalizedMsg.role === 'assistant') {
        const existingIdx = currentMessages.findIndex(
          (m) => m.role === 'assistant' && m.turnId === normalizedMsg.turnId
        );
        if (existingIdx !== -1) {
          currentMessages[existingIdx] = normalizedMsg;
        } else {
          currentMessages.push(normalizedMsg);
        }
      } else {
        currentMessages.push(normalizedMsg);
      }

      const trimmed = currentMessages.slice(-MAX_MESSAGES_PER_TAB);
      await writeJsonAtomic(filePath, { id: tabId, messages: trimmed });
    });

    if (metaPatch && typeof metaPatch === 'object') {
      if (typeof metaPatch.sessionId === 'string' && metaPatch.sessionId && !metaPatch.sessionId.startsWith('-')) {
        target.sessionId = metaPatch.sessionId.trim().slice(0, 120);
      }
      if (metaPatch.tokenBreakdown || typeof metaPatch.contextTokens === 'number') {
        const bd = normalizeTokenBreakdown(metaPatch.tokenBreakdown, metaPatch.contextTokens);
        target.tokenBreakdown = bd;
        target.contextTokens = bd.contextTokens;
      }
      if (typeof metaPatch.cwd === 'string' && metaPatch.cwd.trim()) {
        target.cwd = metaPatch.cwd.trim().slice(0, 500);
      }
      if (typeof metaPatch.model === 'string' && metaPatch.model.trim() && !metaPatch.model.startsWith('-')) {
        target.model = metaPatch.model.trim().slice(0, 160);
      }
      if (typeof metaPatch.mode === 'string' && VALID_MODES.has(metaPatch.mode)) {
        target.mode = metaPatch.mode;
      }
      if (typeof metaPatch.effort === 'string' && VALID_EFFORTS.has(metaPatch.effort)) {
        target.effort = metaPatch.effort;
      }
      if (metaPatch.activeSubagentHandle !== undefined) {
        target.activeSubagentHandle = metaPatch.activeSubagentHandle === null || metaPatch.activeSubagentHandle === ''
          ? ''
          : normalizeSubagentHandleField(String(metaPatch.activeSubagentHandle));
      }
      if (metaPatch.subagentSessionPatch) {
        applySubagentSessionPatchToTarget(target, metaPatch.subagentSessionPatch);
      }
    }

    target.updatedAt = Date.now();
    isFreshBootstrap = false;
    await persistIndex();
    return normalizedMsg;
  }

  async function resetTabSession(tabId, opts = {}) {
    const target = state.tabs.find((t) => t.id === tabId);
    if (!target) {
      throw Object.assign(new Error('Không tìm thấy Tab để làm mới.'), { statusCode: 404 });
    }

    await withTabLock(tabId, async () => {
      const filePath = getTabFilePath(tabId);
      await writeJsonAtomic(filePath, { id: tabId, messages: [] });
    });

    target.sessionId = '';
    target.contextTokens = 0;
    target.tokenBreakdown = emptyTokenBreakdown();
    target.subagentSessions = {};
    if (opts && opts.clearSubagent === true) {
      target.activeSubagentHandle = '';
    }
    if (!target.titleLocked) {
      target.title = DEFAULT_TAB_TITLE;
    }
    target.hasAutoTitled = false;
    target.updatedAt = Date.now();

    await persistIndex();
    return {
      tab: cloneTabMeta(target),
      messages: [],
      ...getIndexSnapshot(),
    };
  }

  async function importLegacySessionToTab(tabId, payload = {}) {
    const target = state.tabs.find((t) => t.id === tabId);
    if (!target) {
      throw Object.assign(new Error('Không tìm thấy Tab để nhập dữ liệu.'), { statusCode: 404 });
    }

    const incoming = Array.isArray(payload.messages) ? payload.messages : [];
    const normalized = incoming.map(normalizeMessageRecord).filter(Boolean).slice(-MAX_MESSAGES_PER_TAB);

    await withTabLock(tabId, async () => {
      const existing = await readTabMessagesRaw(tabId);
      if (existing.length > 0) return; // Chỉ nhập nếu tab đang rỗng
      await writeJsonAtomic(getTabFilePath(tabId), { id: tabId, messages: normalized });
    });

    if (typeof payload.sessionId === 'string' && payload.sessionId && !payload.sessionId.startsWith('-')) {
      target.sessionId = payload.sessionId.trim().slice(0, 120);
      const recovered = readLatestUsageFromTranscriptSync(target.sessionId);
      if (recovered) {
        target.tokenBreakdown = recovered;
        target.contextTokens = recovered.contextTokens;
      }
    }
    if (typeof payload.cwd === 'string' && payload.cwd.trim()) {
      target.cwd = payload.cwd.trim().slice(0, 500);
    }
    if (typeof payload.model === 'string' && payload.model.trim() && !payload.model.startsWith('-')) {
      target.model = payload.model.trim().slice(0, 160);
    }
    if (typeof payload.mode === 'string' && VALID_MODES.has(payload.mode)) {
      target.mode = payload.mode;
    }
    if (typeof payload.effort === 'string' && VALID_EFFORTS.has(payload.effort)) {
      target.effort = payload.effort;
    }

    const firstUser = normalized.find((m) => m.role === 'user' && m.text.trim());
    if (firstUser && !target.titleLocked && !target.hasAutoTitled) {
      const autoTitle = deriveAutoTitleFromPrompt(firstUser.text);
      if (autoTitle) {
        target.title = autoTitle;
        target.hasAutoTitled = true;
      }
    }

    target.updatedAt = Date.now();
    isFreshBootstrap = false;
    await persistIndex();

    const finalMessages = await withTabLock(tabId, () => readTabMessagesRaw(tabId));
    return {
      tab: cloneTabMeta(target),
      messages: finalMessages,
      ...getIndexSnapshot(),
    };
  }

  async function deleteTabPermanently(tabId) {
    if (!isSafeId(tabId)) {
      throw Object.assign(new Error('Mã Tab không hợp lệ.'), { statusCode: 400 });
    }
    const idx = state.tabs.findIndex((t) => t.id === tabId);
    if (idx === -1) {
      throw Object.assign(new Error('Không tìm thấy Tab cần xóa.'), { statusCode: 404 });
    }

    state.tabs.splice(idx, 1);
    const filePath = getTabFilePath(tabId);

    await withTabLock(tabId, async () => {
      await fs.promises.unlink(filePath).catch(() => {});
    });

    ensureAtLeastOneOpenTab();
    await persistIndex();

    const activeDetail = await getTabDetail(state.activeTabId);
    return {
      deletedId: tabId,
      activeDetail,
      ...getIndexSnapshot(),
    };
  }

  async function getRecentContextSummary(tabId, maxChars = 6000) {
    if (!isSafeId(tabId)) return '';
    try {
      const messages = await withTabLock(tabId, () => readTabMessagesRaw(tabId));
      if (!messages.length) return '';
      const recent = messages.slice(-6);
      const chunks = [];
      for (const m of recent) {
        const speaker = m.role === 'user'
          ? 'Người dùng'
          : (m.subagent ? `Subagent @${m.subagent.handle}` : 'AGY');
        const snippet = (m.text || m.notice || '').trim().slice(0, 1400);
        if (snippet) {
          chunks.push(`[${speaker}]:\n${snippet}`);
        }
      }
      const joined = chunks.join('\n\n---\n\n');
      return joined.length > maxChars ? joined.slice(-maxChars) : joined;
    } catch {
      return '';
    }
  }

  async function getContextDeltaForSubagent(tabId, handle, sinceEpochMs = 0, maxChars = 3500) {
    if (!isSafeId(tabId) || !sinceEpochMs) return '';
    const normHandle = normalizeSubagentHandleField(handle);
    try {
      const messages = await withTabLock(tabId, () => readTabMessagesRaw(tabId));
      if (!messages.length) return '';
      const newerFromOthers = messages.filter((m) => {
        if (!m || Number(m.createdAt) <= sinceEpochMs) return false;
        if (m.subagent && m.subagent.handle === normHandle) return false;
        return true;
      });
      if (!newerFromOthers.length) return '';
      const chunks = [];
      for (const m of newerFromOthers.slice(-6)) {
        const speaker =
          m.role === 'user'
            ? 'Người dùng'
            : m.subagent
            ? `Subagent @${m.subagent.handle}`
            : 'AGY';
        const snippet = (m.text || m.notice || '').trim().slice(0, 1000);
        if (snippet) {
          chunks.push(`[${speaker}]:\n${snippet}`);
        }
      }
      const joined = chunks.join('\n\n---\n\n');
      return joined.length > maxChars ? joined.slice(-maxChars) : joined;
    } catch {
      return '';
    }
  }

  async function clearDeletedSubagentFromTabs(idOrHandle) {
    const normHandle = normalizeSubagentHandleField(idOrHandle);
    if (!normHandle) return false;
    let dirty = false;
    for (const t of state.tabs) {
      if (t.activeSubagentHandle === normHandle) {
        t.activeSubagentHandle = '';
        dirty = true;
      }
      if (t.subagentSessions && t.subagentSessions[normHandle]) {
        delete t.subagentSessions[normHandle];
        dirty = true;
      }
    }
    if (dirty) {
      await persistIndex();
    }
    return dirty;
  }

  return {
    getIndexSnapshot,
    getTabMeta,
    getActiveOrDefaultTab,
    createTab,
    getTabDetail,
    updateTabMeta,
    autoTitleFromPrompt,
    appendMessage,
    resetTabSession,
    importLegacySessionToTab,
    deleteTabPermanently,
    getRecentContextSummary,
    getContextDeltaForSubagent,
    clearDeletedSubagentFromTabs,
  };
}

module.exports = {
  createTabsStore,
  deriveAutoTitleFromPrompt,
};
