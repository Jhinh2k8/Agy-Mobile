// Copyright (c) 2026 Jhinh2k8 (Pocket AGY). Non-Commercial Use Only.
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
  registerFlushHook,
  emptyTokenBreakdown,
  normalizeTokenBreakdown,
  readLatestUsageFromTranscriptSync,
} = require('./storage');

const DEFAULT_TAB_TITLE = 'Tab mới';
const MAX_MESSAGES_PER_TAB = 200;
const MAX_TREE_NODES_PER_TAB = 600;
const MAX_MESSAGE_TEXT_CHARS = 250000;
const MAX_LOGS_PER_MESSAGE = 160;
const MAX_CACHED_TAB_TREES = 16;
const INDEX_DEBOUNCE_MS = 500;
const SAFE_HANDLE_REGEX = /^[a-z0-9_-]{1,32}$/;
const ROOT_FORK_KEY = '__root__';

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

function generateMessageId(prefix = 'msg') {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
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
  text = text.replace(/^@[a-zA-Z0-9_-]{1,32}\s+/, '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  if (text.length <= 36) return text;
  return `${text.slice(0, 35).trimEnd()}…`;
}

function normalizeSessionSnapshot(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const sessionId =
    typeof raw.sessionId === 'string' && !raw.sessionId.startsWith('-')
      ? raw.sessionId.trim().slice(0, 120)
      : '';
  const bd = normalizeTokenBreakdown(raw.tokenBreakdown, raw.contextTokens || 0);
  const activeSubagentHandle = normalizeSubagentHandleField(raw.activeSubagentHandle);
  const subagentSessions = normalizeSubagentSessionsMap(raw.subagentSessions);
  return {
    sessionId,
    contextTokens: bd.contextTokens,
    tokenBreakdown: bd,
    activeSubagentHandle,
    subagentSessions,
  };
}

function buildSnapshotFromTabMeta(tab) {
  if (!tab || typeof tab !== 'object') return null;
  const bd = normalizeTokenBreakdown(tab.tokenBreakdown, tab.contextTokens || 0);
  return {
    sessionId: typeof tab.sessionId === 'string' ? tab.sessionId.trim().slice(0, 120) : '',
    contextTokens: bd.contextTokens,
    tokenBreakdown: bd,
    activeSubagentHandle: normalizeSubagentHandleField(tab.activeSubagentHandle),
    subagentSessions: cloneSubagentSessionsMap(tab.subagentSessions),
  };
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
    const cleanTag = typeof raw.subagent.tag === 'string' ? raw.subagent.tag.trim().toLowerCase() : '';
    subagent = {
      ...(typeof raw.subagent.id === 'string' && raw.subagent.id ? { id: raw.subagent.id.slice(0, 64) } : {}),
      handle: raw.subagent.handle.slice(0, 32),
      name: typeof raw.subagent.name === 'string' ? raw.subagent.name.slice(0, 80) : raw.subagent.handle,
      ...(cleanTag === 'chatbot' || cleanTag === 'coding' ? { tag: cleanTag } : {}),
      model: typeof raw.subagent.model === 'string' ? raw.subagent.model.slice(0, 160) : 'Auto',
    };
  }

  const parentId =
    typeof raw.parentId === 'string' && raw.parentId.trim() && raw.parentId !== ROOT_FORK_KEY
      ? raw.parentId.trim().slice(0, 64)
      : null;

  const sessionSnapshot = normalizeSessionSnapshot(raw.sessionSnapshot);

  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id.slice(0, 64) : generateMessageId(),
    parentId,
    turnId: typeof raw.turnId === 'string' ? raw.turnId.slice(0, 80) : '',
    role,
    text,
    logs,
    attachments,
    subagent,
    notice: typeof raw.notice === 'string' ? raw.notice.slice(0, 4000) : '',
    meta: typeof raw.meta === 'string' ? raw.meta.slice(0, 300) : '',
    createdAt: Number(raw.createdAt) > 0 ? Number(raw.createdAt) : Date.now(),
    ...(sessionSnapshot ? { sessionSnapshot } : {}),
  };
}

function toClientMessage(node, branchInfo = null) {
  const { sessionSnapshot: _omitSnap, ...rest } = node;
  return {
    ...rest,
    attachments: Array.isArray(node.attachments) ? node.attachments.map((a) => ({ ...a })) : [],
    logs: Array.isArray(node.logs) ? node.logs.map((l) => ({ ...l })) : [],
    subagent: node.subagent ? { ...node.subagent } : null,
    branchInfo: branchInfo || null,
  };
}

function normalizeSessionOwnersMap(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [sid, msgId] of Object.entries(raw)) {
    if (
      typeof sid === 'string' &&
      sid.trim() &&
      !sid.startsWith('-') &&
      typeof msgId === 'string' &&
      msgId.trim()
    ) {
      out[sid.trim().slice(0, 120)] = msgId.trim().slice(0, 64);
    }
  }
  return out;
}

/**
 * Khôi phục cây hội thoại từ dữ liệu file Tab (tương thích ngược 100% với mảng `messages` tuyến tính cũ).
 */
function hydrateTabTreeDoc(tabId, rawDoc) {
  const src = rawDoc && typeof rawDoc === 'object' ? rawDoc : {};
  const rawTree = src.tree && typeof src.tree === 'object' ? src.tree : null;

  if (rawTree && Array.isArray(rawTree.nodes)) {
    const seenIds = new Set();
    const nodes = [];
    for (const item of rawTree.nodes) {
      const norm = normalizeMessageRecord(item);
      if (norm && !seenIds.has(norm.id)) {
        seenIds.add(norm.id);
        nodes.push(norm);
      }
    }
    for (const n of nodes) {
      if (n.parentId && !seenIds.has(n.parentId)) {
        n.parentId = null;
      }
    }
    const selectedChild = {};
    if (rawTree.selectedChild && typeof rawTree.selectedChild === 'object' && !Array.isArray(rawTree.selectedChild)) {
      for (const [fk, cid] of Object.entries(rawTree.selectedChild)) {
        if (typeof fk === 'string' && typeof cid === 'string' && seenIds.has(cid)) {
          selectedChild[fk.slice(0, 64)] = cid;
        }
      }
    }
    return {
      id: tabId,
      nodes,
      selectedChild,
      sessionOwners: normalizeSessionOwnersMap(src.sessionOwners),
    };
  }

  const rawList = Array.isArray(src.messages) ? src.messages : [];
  const seenIds = new Set();
  const nodes = [];
  const selectedChild = {};
  let prevId = null;

  for (const item of rawList) {
    const norm = normalizeMessageRecord(item);
    if (!norm) continue;
    if (seenIds.has(norm.id)) {
      norm.id = generateMessageId();
    }
    seenIds.add(norm.id);
    norm.parentId = prevId;
    selectedChild[prevId || ROOT_FORK_KEY] = norm.id;
    nodes.push(norm);
    prevId = norm.id;
  }

  return {
    id: tabId,
    nodes,
    selectedChild,
    sessionOwners: normalizeSessionOwnersMap(src.sessionOwners),
  };
}

function buildChildrenMap(nodes) {
  const byParent = new Map();
  for (const n of nodes) {
    const fk = n.parentId || ROOT_FORK_KEY;
    let list = byParent.get(fk);
    if (!list) {
      list = [];
      byParent.set(fk, list);
    }
    list.push(n);
  }
  return byParent;
}

function buildNodesByIdMap(nodes) {
  const byId = new Map();
  for (const n of nodes) byId.set(n.id, n);
  return byId;
}

/**
 * Duyệt đường dẫn nhánh đang chọn từ gốc tới lá, kèm metadata `branchInfo` cho các điểm có >= 2 nhánh (`◀ 1/2 ▶`).
 */
function computeActiveBranchMessages(treeDoc) {
  const nodes = treeDoc && Array.isArray(treeDoc.nodes) ? treeDoc.nodes : [];
  if (nodes.length === 0) return [];

  const byParent = buildChildrenMap(nodes);
  const selectedChild = (treeDoc && treeDoc.selectedChild) || {};
  const result = [];
  const visited = new Set();
  let curForkKey = ROOT_FORK_KEY;

  while (result.length < MAX_MESSAGES_PER_TAB * 2) {
    const children = byParent.get(curForkKey);
    if (!children || children.length === 0) break;

    const preferredId = selectedChild[curForkKey];
    let chosenIdx = preferredId ? children.findIndex((c) => c.id === preferredId) : -1;
    if (chosenIdx === -1) {
      chosenIdx = children.length - 1;
    }

    const chosenNode = children[chosenIdx];
    if (!chosenNode || visited.has(chosenNode.id)) break;
    visited.add(chosenNode.id);

    const branchInfo =
      children.length > 1
        ? {
            forkKey: curForkKey,
            index: chosenIdx,
            total: children.length,
            siblingIds: children.map((c) => c.id),
          }
        : null;

    result.push(toClientMessage(chosenNode, branchInfo));
    curForkKey = chosenNode.id;
  }

  return result;
}

function getLineageToNode(nodes, targetNodeId, prebuiltById = null) {
  if (!targetNodeId || !Array.isArray(nodes) || nodes.length === 0) return [];
  const byId = prebuiltById || buildNodesByIdMap(nodes);
  const curTarget = byId.get(targetNodeId);
  if (!curTarget) return [];

  const chain = [];
  const visited = new Set();
  let cursor = curTarget;
  while (cursor && !visited.has(cursor.id)) {
    visited.add(cursor.id);
    chain.push(cursor);
    cursor = cursor.parentId ? byId.get(cursor.parentId) || null : null;
  }
  chain.reverse();
  return chain;
}

function hasDescendantUserTurn(nodes, startNodeId) {
  const byParent = buildChildrenMap(nodes);
  const stack = [...(byParent.get(startNodeId) || [])];
  const visited = new Set([startNodeId]);
  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur || visited.has(cur.id)) continue;
    visited.add(cur.id);
    if (cur.role === 'user') return true;
    const kids = byParent.get(cur.id);
    if (kids && kids.length > 0) {
      for (const k of kids) stack.push(k);
    }
  }
  return false;
}

/**
 * Giới hạn kích thước cây tin nhắn an toàn cho RAM/đĩa, trả về luôn `activeMessages` để không phải tính lại 2 lần.
 */
function pruneAndProjectTabTreeDoc(treeDoc) {
  if (!treeDoc || !Array.isArray(treeDoc.nodes)) return [];

  let activePath = computeActiveBranchMessages(treeDoc);
  if (activePath.length > MAX_MESSAGES_PER_TAB) {
    const excess = activePath.length - MAX_MESSAGES_PER_TAB;
    const byId = buildNodesByIdMap(treeDoc.nodes);
    const newRootId = activePath[excess].id;
    const newRootNode = byId.get(newRootId);
    if (newRootNode) {
      newRootNode.parentId = null;
      treeDoc.selectedChild[ROOT_FORK_KEY] = newRootNode.id;
    }
    const droppedPrefixIds = new Set();
    for (let i = 0; i < excess; i += 1) droppedPrefixIds.add(activePath[i].id);
    treeDoc.nodes = treeDoc.nodes.filter((n) => !droppedPrefixIds.has(n.id));
    activePath = computeActiveBranchMessages(treeDoc);
  }

  if (treeDoc.nodes.length <= MAX_TREE_NODES_PER_TAB) {
    return activePath;
  }

  const activeIds = new Set(activePath.map((m) => m.id));
  const nonActive = treeDoc.nodes
    .filter((n) => !activeIds.has(n.id))
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

  const budget = Math.max(0, MAX_TREE_NODES_PER_TAB - activeIds.size);
  const keepIds = new Set(activeIds);
  for (let i = 0; i < Math.min(budget, nonActive.length); i += 1) {
    keepIds.add(nonActive[i].id);
  }

  const byId = buildNodesByIdMap(treeDoc.nodes);
  for (const id of Array.from(keepIds)) {
    let cur = byId.get(id);
    const guard = new Set();
    while (cur && cur.parentId && !guard.has(cur.id)) {
      guard.add(cur.id);
      keepIds.add(cur.parentId);
      cur = byId.get(cur.parentId);
    }
  }

  treeDoc.nodes = treeDoc.nodes.filter((n) => keepIds.has(n.id));
  for (const [fk, cid] of Object.entries(treeDoc.selectedChild)) {
    if (!keepIds.has(cid) || (fk !== ROOT_FORK_KEY && !keepIds.has(fk))) {
      delete treeDoc.selectedChild[fk];
    }
  }
  for (const [sid, ownerId] of Object.entries(treeDoc.sessionOwners || {})) {
    if (!keepIds.has(ownerId)) {
      delete treeDoc.sessionOwners[sid];
    }
  }
  return computeActiveBranchMessages(treeDoc);
}

/**
 * Chuẩn bị dữ liệu lưu file Tab:
 * Không ghi bản sao `messages` trùng lặp với `tree.nodes` -> giảm ~50% dung lượng JSON & thời gian I/O.
 */
function serializeTabTreeDoc(treeDoc) {
  const activeMessages = pruneAndProjectTabTreeDoc(treeDoc);
  return {
    docToSave: {
      id: treeDoc.id,
      version: 2,
      tree: {
        nodes: treeDoc.nodes,
        selectedChild: treeDoc.selectedChild,
      },
      sessionOwners: treeDoc.sessionOwners || {},
    },
    activeMessages,
  };
}

function emptyTabDocOnDisk(tabId) {
  return {
    id: tabId,
    version: 2,
    tree: { nodes: [], selectedChild: {} },
    sessionOwners: {},
  };
}

function buildPriorConversationSeed(priorMessages, maxChars = 22000) {
  if (!Array.isArray(priorMessages) || priorMessages.length === 0) return '';

  const formattedChunks = [];
  let usedChars = 0;
  let omittedCount = 0;

  for (let i = priorMessages.length - 1; i >= 0; i -= 1) {
    const m = priorMessages[i];
    if (!m) continue;
    const roleLabel =
      m.role === 'user'
        ? 'Người dùng'
        : m.subagent && m.subagent.handle
        ? `Trợ lý @${m.subagent.handle}`
        : 'Trợ lý AGY';

    const attNote =
      Array.isArray(m.attachments) && m.attachments.length > 0
        ? `[Đính kèm: ${m.attachments.map((a) => a.name || 'file').join(', ')}]\n`
        : '';
    const rawBody = (m.text || m.notice || '').trim();
    if (!rawBody && !attNote) continue;

    const perMsgCap = i >= priorMessages.length - 4 ? 4800 : 2200;
    const clippedBody =
      rawBody.length > perMsgCap ? `${rawBody.slice(0, perMsgCap).trimEnd()}\n...(đã rút gọn)...` : rawBody;
    const block = `[${roleLabel}]:\n${attNote}${clippedBody}`;

    if (usedChars + block.length > maxChars && formattedChunks.length > 0) {
      omittedCount = i + 1;
      break;
    }
    formattedChunks.push(block);
    usedChars += block.length + 8;
  }

  if (formattedChunks.length === 0) return '';
  formattedChunks.reverse();

  const omittedBanner =
    omittedCount > 0 ? `(Đã lược bớt ${omittedCount} tin nhắn cũ hơn ở đầu cuộc trò chuyện)\n\n` : '';

  return (
    `[NGỮ CẢNH HỘI THOẠI TRƯỚC ĐÓ TRONG NHÁNH NÀY]\n` +
    `Dưới đây là lịch sử cuộc trò chuyện tính tới thời điểm hiện tại của nhánh hội thoại này. Hãy nắm vững mạch ngữ cảnh để tiếp tục liền mạch và chỉ phản hồi cho yêu cầu mới nhất ở cuối:\n\n` +
    `${omittedBanner}${formattedChunks.join('\n\n---\n\n')}`
  );
}

function createTabsStore({ dataDir, defaultCwd = '/root/pocket-agy' }) {
  const indexFile = path.join(dataDir, 'tabs-index.json');
  const tabsDir = path.join(dataDir, 'tabs');
  ensureDirSync(tabsDir);

  const tabLocks = new Map();
  const treeCache = new Map(); // LRU cache: tabId -> treeDoc
  let indexDebounceTimer = null;
  let indexDirtyPending = false;
  let isFreshBootstrap = false;

  function cacheTreeDoc(tabId, treeDoc) {
    if (!tabId || !treeDoc) return;
    if (treeCache.has(tabId)) {
      treeCache.delete(tabId);
    } else if (treeCache.size >= MAX_CACHED_TAB_TREES) {
      const oldest = treeCache.keys().next().value;
      if (oldest) treeCache.delete(oldest);
    }
    treeCache.set(tabId, treeDoc);
  }

  function evictTreeDoc(tabId) {
    treeCache.delete(tabId);
  }

  function normalizeTabMeta(raw) {
    if (!raw || typeof raw !== 'object' || !isSafeId(raw.id)) return null;
    const now = Date.now();
    const breakdown = normalizeTokenBreakdown(raw.tokenBreakdown, raw.contextTokens);
    let forkedFrom = null;
    if (raw.forkedFrom && typeof raw.forkedFrom === 'object' && isSafeId(raw.forkedFrom.tabId)) {
      forkedFrom = {
        tabId: raw.forkedFrom.tabId,
        title: sanitizeShortTitle(raw.forkedFrom.title, ''),
      };
    }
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
      ...(forkedFrom ? { forkedFrom } : {}),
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
    let forkedFrom = null;
    if (opts.forkedFrom && typeof opts.forkedFrom === 'object' && isSafeId(opts.forkedFrom.tabId)) {
      forkedFrom = {
        tabId: opts.forkedFrom.tabId,
        title: sanitizeShortTitle(opts.forkedFrom.title, ''),
      };
    }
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
      ...(forkedFrom ? { forkedFrom } : {}),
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
    cacheTreeDoc(initialTab.id, { id: initialTab.id, nodes: [], selectedChild: {}, sessionOwners: {} });
    writeJsonAtomic(indexFile, initialState).catch(() => {});
    writeJsonAtomic(path.join(tabsDir, `${initialTab.id}.json`), emptyTabDocOnDisk(initialTab.id), { compact: true }).catch(() => {});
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
      ...(t.forkedFrom ? { forkedFrom: { ...t.forkedFrom } } : {}),
    };
  }

  function buildIndexPayload() {
    return {
      version: 1,
      activeTabId: state.activeTabId,
      tabs: state.tabs.map((t) => cloneTabMeta(t)),
    };
  }

  function persistIndex() {
    if (indexDebounceTimer !== null) {
      clearTimeout(indexDebounceTimer);
      indexDebounceTimer = null;
    }
    indexDirtyPending = false;
    return writeJsonAtomic(indexFile, buildIndexPayload);
  }

  function persistIndexDebounced() {
    indexDirtyPending = true;
    if (indexDebounceTimer !== null) return Promise.resolve();
    indexDebounceTimer = setTimeout(() => {
      indexDebounceTimer = null;
      if (indexDirtyPending) {
        indexDirtyPending = false;
        writeJsonAtomic(indexFile, buildIndexPayload).catch(() => {});
      }
    }, INDEX_DEBOUNCE_MS);
    indexDebounceTimer.unref();
    return Promise.resolve();
  }

  registerFlushHook(() => {
    if (indexDirtyPending) {
      return persistIndex();
    }
    return Promise.resolve();
  });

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
      cacheTreeDoc(fresh.id, { id: fresh.id, nodes: [], selectedChild: {}, sessionOwners: {} });
      writeJsonAtomic(getTabFilePath(fresh.id), emptyTabDocOnDisk(fresh.id), { compact: true }).catch(() => {});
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

  function countOpenTabsInCwd(targetCwd) {
    if (typeof targetCwd !== 'string' || !targetCwd.trim()) return 0;
    const normTarget = path.resolve(targetCwd.trim());
    let count = 0;
    for (const t of state.tabs) {
      if (!t.archived && path.resolve(t.cwd || defaultCwd) === normTarget) {
        count += 1;
      }
    }
    return count;
  }

  function getActiveOrDefaultTab() {
    ensureAtLeastOneOpenTab();
    return getTabMeta(state.activeTabId) || getTabMeta(state.tabs[0]?.id);
  }

  async function readTabTreeDocRaw(tabId) {
    const hit = treeCache.get(tabId);
    if (hit) {
      // Refresh vị trí LRU
      cacheTreeDoc(tabId, hit);
      return hit;
    }
    const filePath = getTabFilePath(tabId);
    const doc = await readJsonSafe(filePath, { id: tabId, messages: [] });
    const hydrated = hydrateTabTreeDoc(tabId, doc);
    cacheTreeDoc(tabId, hydrated);
    return hydrated;
  }

  async function readTabMessagesRaw(tabId) {
    const treeDoc = await readTabTreeDocRaw(tabId);
    return computeActiveBranchMessages(treeDoc);
  }

  async function writeTabTreeDoc(tabId, treeDoc) {
    const filePath = getTabFilePath(tabId);
    const { docToSave, activeMessages } = serializeTabTreeDoc(treeDoc);
    cacheTreeDoc(tabId, treeDoc);
    await writeJsonAtomic(filePath, docToSave, { compact: true });
    return activeMessages;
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
    cacheTreeDoc(nextMeta.id, { id: nextMeta.id, nodes: [], selectedChild: {}, sessionOwners: {} });
    await Promise.all([
      writeJsonAtomic(filePath, emptyTabDocOnDisk(nextMeta.id), { compact: true }),
      persistIndex(),
    ]);

    return {
      tab: cloneTabMeta(nextMeta),
      messages: [],
      ...getIndexSnapshot(),
    };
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
    let needImmediatePersist = false;
    if (activate) {
      if (target.archived) {
        target.archived = false;
        target.updatedAt = Date.now();
        needImmediatePersist = true;
      }
      if (state.activeTabId !== target.id) {
        state.activeTabId = target.id;
        needImmediatePersist = true;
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
    if (needImmediatePersist) {
      await persistIndex();
    } else if (indexDirty) {
      await persistIndexDebounced();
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
      typeof saPatch.sessionId === 'string' && !saPatch.sessionId.trim().startsWith('-')
        ? (saPatch.clearSession === true ? '' : (saPatch.sessionId.trim().slice(0, 120) || prev.sessionId))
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

  async function updateTabMeta(tabId, patch = {}, { debouncePersist = false } = {}) {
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
      const nextSid = patch.sessionId.trim().slice(0, 120);
      if (target.sessionId !== nextSid) {
        target.sessionId = nextSid;
        touched = true;
      }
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
    if (debouncePersist) {
      await persistIndexDebounced();
      return { tab: cloneTabMeta(target) };
    }

    await persistIndex();
    return {
      tab: cloneTabMeta(target),
      ...getIndexSnapshot(),
    };
  }

  async function autoTitleFromPrompt(tabId, promptText, { allowOverwriteAuto = false } = {}) {
    const target = state.tabs.find((t) => t.id === tabId);
    if (!target || target.titleLocked) return null;
    if (target.hasAutoTitled && !allowOverwriteAuto) return null;
    const candidate = deriveAutoTitleFromPrompt(promptText);
    if (!candidate) return null;
    target.title = candidate;
    target.hasAutoTitled = true;
    target.updatedAt = Date.now();
    await persistIndexDebounced();
    return target.title;
  }

  /**
   * Chuẩn bị chiến lược phiên & ngữ cảnh cho một lượt chat (hỗ trợ Edit & Resend Hybrid + Nhánh Fork + Chuyển nhánh).
   */
  async function prepareChatTurnContext(
    tabId,
    {
      editFromMessageId = '',
      requestedSessionId = '',
      isSubagent = false,
      subagentHandle = '',
    } = {}
  ) {
    const target = state.tabs.find((t) => t.id === tabId);
    if (!target) {
      throw Object.assign(new Error('Không tìm thấy Tab hội thoại yêu cầu.'), { statusCode: 404 });
    }

    const normHandle = isSubagent ? normalizeSubagentHandleField(subagentHandle) : '';
    const rawCurrentSid = isSubagent
      ? (normHandle && target.subagentSessions && target.subagentSessions[normHandle]
          ? target.subagentSessions[normHandle].sessionId || ''
          : '')
      : (requestedSessionId || target.sessionId || '');

    return withTabLock(tabId, async () => {
      const treeDoc = await readTabTreeDocRaw(tabId);
      const byId = buildNodesByIdMap(treeDoc.nodes);
      const activeMessages = computeActiveBranchMessages(treeDoc);
      const currentLeaf = activeMessages.length > 0 ? activeMessages[activeMessages.length - 1] : null;
      const owners = treeDoc.sessionOwners || {};

      const activeIdSet = new Set(activeMessages.map((m) => m.id));
      const isSessionOwnedByLeaf = (sid) => {
        if (!sid) return false;
        const recordedOwner = owners[sid];
        if (!recordedOwner) return true;
        return activeIdSet.has(recordedOwner);
      };

      const cleanEditId = typeof editFromMessageId === 'string' ? editFromMessageId.trim() : '';
      if (cleanEditId) {
        const origNode = byId.get(cleanEditId);
        if (!origNode) {
          throw Object.assign(new Error('Không tìm thấy tin nhắn cần chỉnh sửa trong lịch sử Tab.'), {
            statusCode: 404,
          });
        }
        if (origNode.role !== 'user') {
          throw Object.assign(new Error('Chỉ có thể chỉnh sửa và gửi lại từ tin nhắn của người dùng.'), {
            statusCode: 400,
          });
        }

        const lineage = getLineageToNode(treeDoc.nodes, origNode.id, byId);
        const priorNodes = lineage.slice(0, -1);
        const isRootEdit = origNode.parentId === null || priorNodes.length === 0;
        const hadLaterUserTurns = hasDescendantUserTurn(treeDoc.nodes, origNode.id);

        const activeIdx = activeMessages.findIndex((m) => m.id === origNode.id);
        const isLatestTurnOnActiveBranch =
          activeIdx !== -1 &&
          !activeMessages.slice(activeIdx + 1).some((m) => m.role === 'user');

        if (isRootEdit) {
          return {
            sessionStrategy: 'fresh_root_edit',
            isRootEdit: true,
            effectiveSessionId: '',
            priorBranchSeed: '',
            supersededPromptText: '',
            parentMessageId: null,
          };
        }

        const sameAgentKindAsOrig = Boolean(origNode.subagent) === Boolean(isSubagent) &&
          (!isSubagent || (origNode.subagent && origNode.subagent.handle === normHandle));

        if (
          !hadLaterUserTurns &&
          isLatestTurnOnActiveBranch &&
          sameAgentKindAsOrig &&
          rawCurrentSid &&
          isSessionOwnedByLeaf(rawCurrentSid)
        ) {
          return {
            sessionStrategy: 'supersede_last_turn',
            isRootEdit: false,
            effectiveSessionId: rawCurrentSid,
            priorBranchSeed: '',
            supersededPromptText: (origNode.text || '').trim().slice(0, 1200),
            parentMessageId: origNode.parentId,
          };
        }

        return {
          sessionStrategy: 'rewind_seed',
          isRootEdit: false,
          effectiveSessionId: '',
          priorBranchSeed: buildPriorConversationSeed(priorNodes),
          supersededPromptText: '',
          parentMessageId: origNode.parentId,
        };
      }

      let effectiveSessionId = rawCurrentSid;
      if (effectiveSessionId && !isSessionOwnedByLeaf(effectiveSessionId)) {
        effectiveSessionId = '';
      }

      if (!effectiveSessionId && activeMessages.length > 0) {
        const relevantPrior = isSubagent
          ? activeMessages.filter((m) => !m.subagent || m.subagent.handle === normHandle || !target.sessionId)
          : activeMessages;
        if (relevantPrior.length > 0) {
          return {
            sessionStrategy: 'seed_existing_history',
            isRootEdit: false,
            effectiveSessionId: '',
            priorBranchSeed: buildPriorConversationSeed(activeMessages),
            supersededPromptText: '',
            parentMessageId: currentLeaf ? currentLeaf.id : null,
          };
        }
      }

      return {
        sessionStrategy: 'normal',
        isRootEdit: false,
        effectiveSessionId,
        priorBranchSeed: '',
        supersededPromptText: '',
        parentMessageId: currentLeaf ? currentLeaf.id : null,
      };
    });
  }

  function applyMetaPatchToTarget(target, metaPatch) {
    if (!target || !metaPatch || typeof metaPatch !== 'object') return;
    if (metaPatch.clearSessionId === true) {
      target.sessionId = '';
      target.contextTokens = 0;
      target.tokenBreakdown = emptyTokenBreakdown();
    } else if (typeof metaPatch.sessionId === 'string' && metaPatch.sessionId && !metaPatch.sessionId.startsWith('-')) {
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

  async function appendMessage(tabId, messageObj, metaPatch = null, options = {}) {
    const target = state.tabs.find((t) => t.id === tabId);
    if (!target) return null;

    const normalizedMsg = normalizeMessageRecord(messageObj);
    if (!normalizedMsg) return null;

    const editFromMessageId =
      options && typeof options.editFromMessageId === 'string' ? options.editFromMessageId.trim() : '';
    const explicitParentId =
      options && typeof options.parentMessageId === 'string' ? options.parentMessageId.trim() : '';
    const isTurnCompletion = Boolean(options && options.isTurnCompletion);

    let savedClientView = null;
    let applyMetaToActiveTab = true;

    await withTabLock(tabId, async () => {
      const treeDoc = await readTabTreeDocRaw(tabId);
      const byId = buildNodesByIdMap(treeDoc.nodes);
      const activeBefore = computeActiveBranchMessages(treeDoc);
      const prevLeafId = activeBefore.length > 0 ? activeBefore[activeBefore.length - 1].id : null;

      if (editFromMessageId && normalizedMsg.role === 'user') {
        const origNode = byId.get(editFromMessageId);
        if (!origNode) {
          throw Object.assign(new Error('Không tìm thấy tin nhắn cần chỉnh sửa.'), { statusCode: 404 });
        }
        if (prevLeafId) {
          const prevLeafNode = byId.get(prevLeafId);
          if (prevLeafNode && !prevLeafNode.sessionSnapshot) {
            prevLeafNode.sessionSnapshot = buildSnapshotFromTabMeta(target);
          }
        }

        normalizedMsg.parentId = origNode.parentId || null;
        const forkKey = normalizedMsg.parentId || ROOT_FORK_KEY;
        treeDoc.nodes.push(normalizedMsg);
        byId.set(normalizedMsg.id, normalizedMsg);
        treeDoc.selectedChild[forkKey] = normalizedMsg.id;

        const lineage = getLineageToNode(treeDoc.nodes, normalizedMsg.id, byId);
        for (const anc of lineage) {
          treeDoc.selectedChild[anc.parentId || ROOT_FORK_KEY] = anc.id;
        }
      } else if (normalizedMsg.role === 'assistant' && normalizedMsg.turnId) {
        const existingIdx = treeDoc.nodes.findIndex(
          (m) => m.role === 'assistant' && m.turnId === normalizedMsg.turnId
        );
        const parentUserNode = explicitParentId ? byId.get(explicitParentId) : null;

        const parentStillActive =
          !explicitParentId || activeBefore.some((m) => m.id === explicitParentId);
        if (isTurnCompletion && !parentStillActive) {
          applyMetaToActiveTab = false;
        }

        const desiredParentId = parentUserNode ? parentUserNode.id : prevLeafId;
        normalizedMsg.parentId = desiredParentId || null;

        if (existingIdx !== -1) {
          normalizedMsg.parentId = treeDoc.nodes[existingIdx].parentId;
          treeDoc.nodes[existingIdx] = normalizedMsg;
        } else {
          treeDoc.nodes.push(normalizedMsg);
        }

        if (applyMetaToActiveTab && normalizedMsg.parentId) {
          treeDoc.selectedChild[normalizedMsg.parentId] = normalizedMsg.id;
        }
      } else {
        normalizedMsg.parentId =
          explicitParentId && byId.has(explicitParentId)
            ? explicitParentId
            : prevLeafId;
        treeDoc.nodes.push(normalizedMsg);
        treeDoc.selectedChild[normalizedMsg.parentId || ROOT_FORK_KEY] = normalizedMsg.id;
      }

      if (applyMetaToActiveTab && metaPatch) {
        applyMetaPatchToTarget(target, metaPatch);
      }

      if (normalizedMsg.role === 'assistant') {
        const snapBase = applyMetaToActiveTab ? buildSnapshotFromTabMeta(target) : null;
        if (snapBase) {
          normalizedMsg.sessionSnapshot = snapBase;
          if (!normalizedMsg.subagent && snapBase.sessionId) {
            treeDoc.sessionOwners[snapBase.sessionId] = normalizedMsg.id;
          } else if (
            normalizedMsg.subagent &&
            normalizedMsg.subagent.handle &&
            snapBase.subagentSessions &&
            snapBase.subagentSessions[normalizedMsg.subagent.handle]?.sessionId
          ) {
            const saSid = snapBase.subagentSessions[normalizedMsg.subagent.handle].sessionId;
            treeDoc.sessionOwners[saSid] = normalizedMsg.id;
          }
        } else if (metaPatch) {
          const isolatedTabCopy = cloneTabMeta(target);
          applyMetaPatchToTarget(isolatedTabCopy, metaPatch);
          normalizedMsg.sessionSnapshot = buildSnapshotFromTabMeta(isolatedTabCopy);
        }
      }

      const activeMessages = await writeTabTreeDoc(tabId, treeDoc);
      savedClientView =
        activeMessages.find((m) => m.id === normalizedMsg.id) || toClientMessage(normalizedMsg, null);
    });

    target.updatedAt = Date.now();
    isFreshBootstrap = false;
    await persistIndex();
    return savedClientView;
  }

  async function switchMessageBranch(tabId, { forkKey = '', targetMessageId = '', direction = 0 } = {}) {
    if (!isSafeId(tabId)) {
      throw Object.assign(new Error('Mã Tab không hợp lệ.'), { statusCode: 400 });
    }
    const target = state.tabs.find((t) => t.id === tabId);
    if (!target) {
      throw Object.assign(new Error('Không tìm thấy Tab yêu cầu.'), { statusCode: 404 });
    }

    let nextMessages = [];
    let switchedMessageId = '';

    await withTabLock(tabId, async () => {
      const treeDoc = await readTabTreeDocRaw(tabId);
      const byId = buildNodesByIdMap(treeDoc.nodes);
      const activeBefore = computeActiveBranchMessages(treeDoc);
      const prevLeaf = activeBefore.length > 0 ? activeBefore[activeBefore.length - 1] : null;

      if (prevLeaf) {
        const prevLeafNode = byId.get(prevLeaf.id);
        if (prevLeafNode) {
          prevLeafNode.sessionSnapshot = buildSnapshotFromTabMeta(target);
        }
      }

      const byParent = buildChildrenMap(treeDoc.nodes);
      let resolvedForkKey = typeof forkKey === 'string' && forkKey.trim() ? forkKey.trim() : '';

      if (!resolvedForkKey && targetMessageId) {
        const targetNode = byId.get(targetMessageId);
        if (!targetNode) {
          throw Object.assign(new Error('Không tìm thấy nhánh tin nhắn yêu cầu.'), { statusCode: 404 });
        }
        resolvedForkKey = targetNode.parentId || ROOT_FORK_KEY;
      }

      const siblings = byParent.get(resolvedForkKey || ROOT_FORK_KEY) || [];
      if (siblings.length === 0) {
        throw Object.assign(new Error('Không tìm thấy điểm rẽ nhánh hợp lệ.'), { statusCode: 404 });
      }

      let nextIdx = -1;
      if (targetMessageId) {
        nextIdx = siblings.findIndex((s) => s.id === targetMessageId);
      } else {
        const curSelectedId = treeDoc.selectedChild[resolvedForkKey || ROOT_FORK_KEY];
        let curIdx = curSelectedId ? siblings.findIndex((s) => s.id === curSelectedId) : siblings.length - 1;
        if (curIdx === -1) curIdx = siblings.length - 1;
        const step = Number(direction) < 0 ? -1 : 1;
        nextIdx = Math.max(0, Math.min(siblings.length - 1, curIdx + step));
      }

      if (nextIdx < 0 || nextIdx >= siblings.length) {
        throw Object.assign(new Error('Chỉ số nhánh chuyển đổi không hợp lệ.'), { statusCode: 400 });
      }

      const chosenSibling = siblings[nextIdx];
      switchedMessageId = chosenSibling.id;
      treeDoc.selectedChild[resolvedForkKey || ROOT_FORK_KEY] = chosenSibling.id;

      nextMessages = await writeTabTreeDoc(tabId, treeDoc);

      const postById = buildNodesByIdMap(treeDoc.nodes);
      const nextLeaf = nextMessages.length > 0 ? nextMessages[nextMessages.length - 1] : null;
      const nextLineage = nextLeaf ? getLineageToNode(treeDoc.nodes, nextLeaf.id, postById) : [];
      let restoredSnap = null;
      for (let i = nextLineage.length - 1; i >= 0; i -= 1) {
        if (nextLineage[i].sessionSnapshot) {
          restoredSnap = nextLineage[i].sessionSnapshot;
          break;
        }
      }

      const owners = treeDoc.sessionOwners || {};
      if (restoredSnap) {
        const nextActiveIds = new Set(nextMessages.map((m) => m.id));
        const canResumeMain =
          Boolean(restoredSnap.sessionId) &&
          (!owners[restoredSnap.sessionId] || nextActiveIds.has(owners[restoredSnap.sessionId]));
        target.sessionId = canResumeMain ? restoredSnap.sessionId : '';
        target.contextTokens = restoredSnap.contextTokens || 0;
        target.tokenBreakdown = normalizeTokenBreakdown(restoredSnap.tokenBreakdown, restoredSnap.contextTokens || 0);

        const nextSaMap = cloneSubagentSessionsMap(restoredSnap.subagentSessions);
        for (const saObj of Object.values(nextSaMap)) {
          if (saObj.sessionId && owners[saObj.sessionId] && !nextActiveIds.has(owners[saObj.sessionId])) {
            saObj.sessionId = '';
          }
        }
        target.subagentSessions = nextSaMap;
      } else {
        target.sessionId = '';
        target.contextTokens = 0;
        target.tokenBreakdown = emptyTokenBreakdown();
      }
    });

    target.updatedAt = Date.now();
    await persistIndex();

    return {
      tab: cloneTabMeta(target),
      messages: nextMessages,
      switchedMessageId,
      ...getIndexSnapshot(),
    };
  }

  async function forkTabConversation(
    sourceTabId,
    {
      upToMessageId = '',
      includeTargetMessage = true,
      title = '',
      activate = true,
    } = {}
  ) {
    if (!isSafeId(sourceTabId)) {
      throw Object.assign(new Error('Mã Tab nguồn không hợp lệ.'), { statusCode: 400 });
    }
    const sourceTab = state.tabs.find((t) => t.id === sourceTabId);
    if (!sourceTab) {
      throw Object.assign(new Error('Không tìm thấy Tab nguồn để tách nhánh.'), { statusCode: 404 });
    }

    let sourceLineage = [];
    let targetSourceMsg = null;

    await withTabLock(sourceTabId, async () => {
      const treeDoc = await readTabTreeDocRaw(sourceTabId);
      const byId = buildNodesByIdMap(treeDoc.nodes);
      const cleanUpTo = typeof upToMessageId === 'string' ? upToMessageId.trim() : '';
      if (cleanUpTo) {
        const foundNode = byId.get(cleanUpTo);
        if (!foundNode) {
          throw Object.assign(new Error('Không tìm thấy tin nhắn mốc để tách nhánh.'), { statusCode: 404 });
        }
        targetSourceMsg = toClientMessage(foundNode, null);
        const fullChain = getLineageToNode(treeDoc.nodes, foundNode.id, byId);
        sourceLineage = includeTargetMessage === false ? fullChain.slice(0, -1) : fullChain;
      } else {
        const activeList = computeActiveBranchMessages(treeDoc);
        sourceLineage = activeList.map((m) => byId.get(m.id)).filter(Boolean);
      }
    });

    const clonedNodes = [];
    const clonedSelectedChild = {};
    let prevClonedId = null;

    for (const srcNode of sourceLineage) {
      const prefix = srcNode.role === 'user' ? 'msg_u' : 'msg_a';
      const cloned = normalizeMessageRecord({
        ...srcNode,
        id: generateMessageId(prefix),
        parentId: prevClonedId,
        turnId: '',
        sessionSnapshot: null,
      });
      if (!cloned) continue;
      clonedSelectedChild[prevClonedId || ROOT_FORK_KEY] = cloned.id;
      clonedNodes.push(cloned);
      prevClonedId = cloned.id;
    }

    const baseCleanTitle = String(sourceTab.title || DEFAULT_TAB_TITLE).replace(/^(?:🌿\s*)+/, '').trim();
    const defaultForkTitle = sanitizeShortTitle(`🌿 ${baseCleanTitle || DEFAULT_TAB_TITLE}`);
    const customCleanTitle = typeof title === 'string' && title.trim() ? sanitizeShortTitle(title) : '';

    const forkedMeta = buildNewTabMeta({
      title: customCleanTitle || defaultForkTitle,
      titleLocked: Boolean(customCleanTitle),
      hasAutoTitled: clonedNodes.length > 0 || Boolean(customCleanTitle),
      cwd: sourceTab.cwd,
      model: sourceTab.model,
      mode: sourceTab.mode,
      effort: sourceTab.effort,
      activeSubagentHandle: sourceTab.activeSubagentHandle || '',
      sessionId: '',
      contextTokens: 0,
      forkedFrom: {
        tabId: sourceTab.id,
        title: sourceTab.title,
      },
    });

    state.tabs.push(forkedMeta);
    if (activate !== false) {
      state.activeTabId = forkedMeta.id;
    }

    const newTreeDoc = {
      id: forkedMeta.id,
      nodes: clonedNodes,
      selectedChild: clonedSelectedChild,
      sessionOwners: {},
    };
    const [activeMessages] = await Promise.all([
      writeTabTreeDoc(forkedMeta.id, newTreeDoc),
      persistIndex(),
    ]);

    return {
      tab: cloneTabMeta(forkedMeta),
      messages: activeMessages,
      sourceTabId: sourceTab.id,
      targetMessage: targetSourceMsg,
      ...getIndexSnapshot(),
    };
  }

  async function resetTabSession(tabId, opts = {}) {
    const target = state.tabs.find((t) => t.id === tabId);
    if (!target) {
      throw Object.assign(new Error('Không tìm thấy Tab để làm mới.'), { statusCode: 404 });
    }

    await withTabLock(tabId, async () => {
      const freshTree = { id: tabId, nodes: [], selectedChild: {}, sessionOwners: {} };
      cacheTreeDoc(tabId, freshTree);
      await writeJsonAtomic(getTabFilePath(tabId), emptyTabDocOnDisk(tabId), { compact: true });
    });

    target.sessionId = '';
    target.contextTokens = 0;
    target.tokenBreakdown = emptyTokenBreakdown();
    target.subagentSessions = {};
    delete target.forkedFrom;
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

    let finalMessages = [];
    await withTabLock(tabId, async () => {
      const existing = await readTabMessagesRaw(tabId);
      if (existing.length > 0) {
        finalMessages = existing;
        return;
      }
      const hydrated = hydrateTabTreeDoc(tabId, { id: tabId, messages: normalized });
      finalMessages = await writeTabTreeDoc(tabId, hydrated);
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
    evictTreeDoc(tabId);

    await withTabLock(tabId, async () => {
      evictTreeDoc(tabId);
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

  async function getAllSessionIdsInTab(tabId) {
    const ids = new Set();
    const t = state.tabs.find((x) => x.id === tabId);
    if (t) {
      if (t.sessionId) ids.add(t.sessionId);
      if (t.subagentSessions && typeof t.subagentSessions === 'object') {
        for (const sa of Object.values(t.subagentSessions)) {
          if (sa && sa.sessionId) ids.add(sa.sessionId);
        }
      }
    }
    if (isSafeId(tabId)) {
      try {
        const treeDoc = await withTabLock(tabId, () => readTabTreeDocRaw(tabId));
        for (const sid of Object.keys(treeDoc.sessionOwners || {})) {
          if (sid) ids.add(sid);
        }
      } catch {
        // ignore
      }
    }
    return Array.from(ids);
  }

  return {
    ROOT_FORK_KEY,
    getIndexSnapshot,
    getTabMeta,
    countOpenTabsInCwd,
    getActiveOrDefaultTab,
    createTab,
    getTabDetail,
    updateTabMeta,
    autoTitleFromPrompt,
    prepareChatTurnContext,
    appendMessage,
    switchMessageBranch,
    forkTabConversation,
    resetTabSession,
    importLegacySessionToTab,
    deleteTabPermanently,
    getRecentContextSummary,
    getContextDeltaForSubagent,
    clearDeletedSubagentFromTabs,
    getAllSessionIdsInTab,
  };
}

module.exports = {
  ROOT_FORK_KEY,
  createTabsStore,
  deriveAutoTitleFromPrompt,
  buildPriorConversationSeed,
};
