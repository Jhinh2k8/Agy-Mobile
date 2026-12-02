// Copyright (c) 2026 Jhinh2k8 (Pocket AGY). Non-Commercial Use Only.
'use strict';

/**
 * Trung tâm điều phối & giao tiếp giữa các Agent đang sửa code song song trên cùng Workspace:
 *   1. Tự động theo dõi mọi lượt chat coding đang chạy theo `cwd` (bỏ qua `/btw`, `chatbot` và `mode=plan`).
 *   2. Bắt trực tiếp sự kiện công cụ (`write_file`, `edit_file`, `read_file`...) từ luồng `step_update`
 *      để phát hiện tức thì xung đột ghi đè cùng file (Write-Write Conflict) hoặc lệ thuộc chéo (Read-Write Link).
 *   3. Cung cấp kênh nhắn tin & khai báo kế hoạch (`sync`, `send`, `status`, `wait`) giữa 2+ Agent
 *      để thống nhất interface, liên kết logic chung và phân vùng file trước khi sửa.
 *   4. Giữ lịch sử ngắn (`recentPeers`, 120s) của Agent vừa chạy xong để Agent còn đang chạy biết file nào vừa đổi trên đĩa.
 */

const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { isPathInside } = require('./storage');

const WRITE_TOOL_REGEX = /(?:write_file|edit_file|replace_file|multi_replace|create_file|delete_file|patch|rename|apply_edits)/i;
const READ_TOOL_REGEX = /(?:read_file|view_file|view_code|read_slices|quick_outline)/i;
const RECENT_PEER_TTL_MS = 120 * 1000;
const MESSAGE_TTL_MS = 15 * 60 * 1000;
const MAX_BOARD_MESSAGES = 60;

function normalizeWorkspacePath(rawCwd) {
  const trimmed = typeof rawCwd === 'string' && rawCwd.trim() ? rawCwd.trim() : process.cwd();
  return path.resolve(trimmed);
}

function workspacesOverlap(cwdA, cwdB) {
  if (!cwdA || !cwdB) return false;
  const a = normalizeWorkspacePath(cwdA);
  const b = normalizeWorkspacePath(cwdB);
  return a === b || isPathInside(a, b) || isPathInside(b, a);
}

function normalizeTrackedFilePath(rawFile, baseCwd) {
  if (typeof rawFile !== 'string') return '';
  let clean = rawFile.trim().replace(/^file:\/\//i, '');
  if (!clean) return '';
  // Bỏ neo dòng kiểu #L10-L20 nếu có
  clean = clean.replace(/#L\d+(?:-L?\d+)?$/i, '').trim();
  if (!clean) return '';
  return path.isAbsolute(clean) ? path.resolve(clean) : path.resolve(baseCwd, clean);
}

function toDisplayRelPath(absFile, baseCwd) {
  if (!absFile) return '';
  if (baseCwd && (absFile === baseCwd || isPathInside(absFile, baseCwd))) {
    return path.relative(baseCwd, absFile) || path.basename(absFile);
  }
  return absFile;
}

function extractToolTargetFiles(toolName, params) {
  if (!params || typeof params !== 'object') return [];
  const candidates = [
    params.Path,
    params.TargetFile,
    params.file_path,
    params.path,
    params.FilePath,
    params.Destination,
  ];
  const out = [];
  const pushClean = (val) => {
    if (typeof val === 'string' && val.trim()) {
      out.push(val.trim());
    }
  };
  for (const c of candidates) pushClean(c);
  if (Array.isArray(params.Paths)) {
    for (const p of params.Paths) pushClean(p);
  }
  if (Array.isArray(params.paths)) {
    for (const p of params.paths) pushClean(p);
  }
  if (Array.isArray(params.outlines)) {
    for (const p of params.outlines) pushClean(p);
  }
  if (Array.isArray(params.edits)) {
    for (const ed of params.edits) {
      if (ed && typeof ed.path === 'string') pushClean(ed.path);
    }
  }
  if (Array.isArray(params.slices)) {
    for (const sl of params.slices) {
      if (sl && typeof sl.path === 'string') pushClean(sl.path);
    }
  }
  if (Array.isArray(params.lineRanges)) {
    for (const lr of params.lineRanges) {
      if (typeof lr === 'string' && lr.trim()) {
        const cleanLr = lr.trim().replace(/:\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*$/, '');
        pushClean(cleanLr);
      }
    }
  }
  return out;
}

function createAgentCoordinator({ onEvent = null } = {}) {
  const activePeers = new Map(); // turnId -> peerRecord
  const recentPeers = new Map(); // turnId -> finishedPeerSnapshot
  const messages = []; // Array<boardMsg>
  let msgSeq = 0;
  const bus = new EventEmitter();
  bus.setMaxListeners(64);

  function notifyListeners(evt) {
    bus.emit('change', evt);
    if (typeof onEvent === 'function') {
      try {
        onEvent(evt);
      } catch {
        // ignore listener errors
      }
    }
  }

  function pruneStale() {
    const now = Date.now();
    for (const [tid, rec] of recentPeers) {
      if (now - rec.finishedAt > RECENT_PEER_TTL_MS) {
        recentPeers.delete(tid);
      }
    }
    while (messages.length > 0 && (messages.length > MAX_BOARD_MESSAGES || now - messages[0].createdAt > MESSAGE_TTL_MS)) {
      messages.shift();
    }
  }

  function isCodingTurnEligible({ mode, isChatbot, isBtw }) {
    if (isBtw || isChatbot) return false;
    return mode !== 'plan';
  }

  function findActivePeerByTabOrTurn({ tabId = '', turnId = '' } = {}) {
    if (turnId && activePeers.has(turnId)) return activePeers.get(turnId);
    if (tabId) {
      for (const p of activePeers.values()) {
        if (p.tabId === tabId) return p;
      }
    }
    return null;
  }

  function serializePeer(p, viewerCwd) {
    const refCwd = viewerCwd || p.cwd;
    return {
      turnId: p.turnId,
      tabId: p.tabId,
      tabTitle: p.tabTitle,
      agentLabel: p.agentLabel,
      subagentHandle: p.subagentHandle || '',
      cwd: p.cwd,
      mode: p.mode,
      model: p.model,
      promptSummary: p.promptSummary,
      planNote: p.planNote || '',
      lastStepText: p.lastStepText || '',
      claimedFiles: Array.from(p.claimedFiles).map((f) => toDisplayRelPath(f, refCwd)),
      editedFiles: Array.from(p.editedFiles).map((f) => toDisplayRelPath(f, refCwd)),
      readFilesCount: p.readFiles.size,
      startedAt: p.startedAt,
      elapsedMs: Math.max(0, (p.finishedAt || Date.now()) - p.startedAt),
      ...(p.finishedAt ? { finishedAt: p.finishedAt } : {}),
    };
  }

  function getActivePeersInWorkspace(cwd, excludeTurnId = '', excludeTabId = '') {
    pruneStale();
    const normCwd = normalizeWorkspacePath(cwd);
    const list = [];
    for (const p of activePeers.values()) {
      if (excludeTurnId && p.turnId === excludeTurnId) continue;
      if (excludeTabId && p.tabId === excludeTabId) continue;
      if (workspacesOverlap(normCwd, p.cwd)) {
        list.push(p);
      }
    }
    return list;
  }

  function getRecentPeersInWorkspace(cwd, sinceEpochMs = 0, excludeTabId = '') {
    pruneStale();
    const normCwd = normalizeWorkspacePath(cwd);
    const cutoff = sinceEpochMs > 0 ? sinceEpochMs - 5000 : Date.now() - RECENT_PEER_TTL_MS;
    const list = [];
    for (const p of recentPeers.values()) {
      if (excludeTabId && p.tabId === excludeTabId) continue;
      if (p.finishedAt >= cutoff && workspacesOverlap(normCwd, p.cwd)) {
        list.push(p);
      }
    }
    return list;
  }

  function computeConflictsForPeer(selfPeer, peersList, recentList = []) {
    if (!selfPeer) return [];
    const conflicts = [];
    const seenKeys = new Set();
    const myWriteSet = new Set([...selfPeer.claimedFiles, ...selfPeer.editedFiles]);

    for (const other of [...peersList, ...recentList]) {
      const otherWrites = new Set([...other.claimedFiles, ...other.editedFiles]);
      for (const f of myWriteSet) {
        if (otherWrites.has(f)) {
          const key = `write:${other.tabId}:${f}`;
          if (!seenKeys.has(key)) {
            seenKeys.add(key);
            conflicts.push({
              kind: other.finishedAt ? 'recent_peer_modified' : 'concurrent_write_conflict',
              file: toDisplayRelPath(f, selfPeer.cwd),
              absFile: f,
              peerTabId: other.tabId,
              peerTurnId: other.turnId,
              peerAgent: other.agentLabel,
            });
          }
        }
      }
      for (const f of selfPeer.readFiles) {
        if (other.editedFiles.has(f) && !myWriteSet.has(f)) {
          const key = `stale:${other.tabId}:${f}`;
          if (!seenKeys.has(key)) {
            seenKeys.add(key);
            conflicts.push({
              kind: 'peer_modified_read_file',
              file: toDisplayRelPath(f, selfPeer.cwd),
              absFile: f,
              peerTabId: other.tabId,
              peerTurnId: other.turnId,
              peerAgent: other.agentLabel,
            });
          }
        }
      }
    }
    return conflicts;
  }

  function computeWorkspaceConflicts(activeList = [], recentList = [], viewerCwd = '') {
    const conflicts = [];
    const seenKeys = new Set();
    const writesMap = new Map();
    const getWrites = (peer) => {
      let s = writesMap.get(peer);
      if (!s) {
        s = new Set([...peer.claimedFiles, ...peer.editedFiles]);
        writesMap.set(peer, s);
      }
      return s;
    };

    // 1. Write-Write conflicts between active peers
    for (let i = 0; i < activeList.length; i += 1) {
      const a = activeList[i];
      const aWrites = getWrites(a);
      for (let j = i + 1; j < activeList.length; j += 1) {
        const b = activeList[j];
        if (a.tabId === b.tabId) continue;
        const bWrites = getWrites(b);
        for (const f of aWrites) {
          if (!bWrites.has(f)) continue;
          const pairKey = [a.tabId, b.tabId].sort().join('|');
          const key = `ww:${pairKey}:${f}`;
          if (seenKeys.has(key)) continue;
          seenKeys.add(key);
          conflicts.push({
            kind: 'concurrent_write_conflict',
            file: toDisplayRelPath(f, viewerCwd || a.cwd),
            absFile: f,
            peerTabId: a.tabId,
            peerTurnId: a.turnId,
            peerAgent: a.agentLabel,
            otherTabId: b.tabId,
            otherAgent: b.agentLabel,
          });
        }
      }
    }

    // 2. Active peer vs Recent peer (recent_peer_modified)
    for (const a of activeList) {
      const aWrites = getWrites(a);
      for (const r of recentList) {
        if (a.tabId === r.tabId) continue;
        const rWrites = getWrites(r);
        for (const f of aWrites) {
          if (!rWrites.has(f)) continue;
          const key = `recent:${a.tabId}:${r.tabId}:${f}`;
          if (seenKeys.has(key)) continue;
          seenKeys.add(key);
          conflicts.push({
            kind: 'recent_peer_modified',
            file: toDisplayRelPath(f, viewerCwd || a.cwd),
            absFile: f,
            peerTabId: r.tabId,
            peerTurnId: r.turnId,
            peerAgent: r.agentLabel,
            otherTabId: a.tabId,
            otherAgent: a.agentLabel,
          });
        }
      }
    }

    // 3. Read-Write stale links (peer_modified_read_file)
    for (const reader of activeList) {
      const readerWrites = getWrites(reader);
      for (const writer of [...activeList, ...recentList]) {
        if (reader.tabId === writer.tabId) continue;
        for (const f of reader.readFiles) {
          if (writer.editedFiles.has(f) && !readerWrites.has(f)) {
            const key = `stale:${reader.tabId}:${writer.tabId}:${f}`;
            if (seenKeys.has(key)) continue;
            seenKeys.add(key);
            conflicts.push({
              kind: 'peer_modified_read_file',
              file: toDisplayRelPath(f, viewerCwd || reader.cwd),
              absFile: f,
              peerTabId: writer.tabId,
              peerTurnId: writer.turnId,
              peerAgent: writer.agentLabel,
              otherTabId: reader.tabId,
              otherAgent: reader.agentLabel,
            });
          }
        }
      }
    }

    return conflicts;
  }

  function postBoardMessage({
    cwd,
    fromTabId = '',
    fromTurnId = '',
    fromAgent = 'Agent',
    toTabId = '*',
    kind = 'sync',
    text = '',
    files = [],
  }) {
    pruneStale();
    const cleanText = String(text || '').trim().slice(0, 3000);
    if (!cleanText && (!Array.isArray(files) || files.length === 0)) return null;

    const normCwd = normalizeWorkspacePath(cwd);
    msgSeq += 1;
    const msg = {
      seq: msgSeq,
      id: `cmsg_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
      cwd: normCwd,
      fromTabId: String(fromTabId || ''),
      fromTurnId: String(fromTurnId || ''),
      fromAgent: String(fromAgent || 'Agent').slice(0, 60),
      toTabId: toTabId && toTabId !== 'all' ? String(toTabId) : '*',
      kind,
      text: cleanText,
      files: Array.isArray(files) ? files.slice(0, 25) : [],
      createdAt: Date.now(),
      readBy: new Set(fromTabId ? [fromTabId] : []),
    };
    messages.push(msg);

    const recipients = getActivePeersInWorkspace(normCwd, fromTurnId, fromTabId)
      .filter((p) => msg.toTabId === '*' || p.tabId === msg.toTabId);

    notifyListeners({
      type: 'peer_message',
      cwd: normCwd,
      message: {
        seq: msg.seq,
        id: msg.id,
        fromTabId: msg.fromTabId,
        fromAgent: msg.fromAgent,
        toTabId: msg.toTabId,
        kind: msg.kind,
        text: msg.text,
        files: msg.files,
        createdAt: msg.createdAt,
      },
      recipientTurnIds: recipients.map((r) => r.turnId),
      recipientTabIds: recipients.map((r) => r.tabId),
    });

    return msg;
  }

  function registerTurn({
    turnId,
    tabId,
    tabTitle = '',
    subagentMeta = null,
    cwd,
    mode = 'auto',
    model = 'Auto',
    displayPrompt = '',
    isChatbot = false,
  }) {
    if (!isCodingTurnEligible({ mode, isChatbot, isBtw: false })) return null;
    pruneStale();

    const normCwd = normalizeWorkspacePath(cwd);
    const agentLabel = subagentMeta && subagentMeta.handle
      ? `@${subagentMeta.handle}`
      : `Tab "${(tabTitle || tabId).slice(0, 28)}"`;

    const peer = {
      turnId,
      tabId,
      tabTitle: String(tabTitle || '').slice(0, 80),
      agentLabel,
      subagentHandle: subagentMeta && subagentMeta.handle ? subagentMeta.handle : '',
      cwd: normCwd,
      mode,
      model,
      promptSummary: String(displayPrompt || '').replace(/\s+/g, ' ').trim().slice(0, 260),
      planNote: '',
      lastStepText: '',
      claimedFiles: new Set(),
      editedFiles: new Set(),
      readFiles: new Set(),
      notifiedConflictKeys: new Set(),
      startedAt: Date.now(),
    };

    const existingPeers = getActivePeersInWorkspace(normCwd, turnId, tabId);
    activePeers.set(turnId, peer);

    if (existingPeers.length > 0) {
      notifyListeners({
        type: 'peer_joined',
        cwd: normCwd,
        joinedPeer: serializePeer(peer, normCwd),
        existingTurnIds: existingPeers.map((p) => p.turnId),
        existingTabIds: existingPeers.map((p) => p.tabId),
      });
    }

    return peer;
  }

  function recordToolStep(turnId, stepUpdate) {
    const peer = activePeers.get(turnId);
    if (!peer || !stepUpdate || stepUpdate.step_type !== 'tool') return;

    const toolName = String(stepUpdate.tool_name || (stepUpdate.tool_info && stepUpdate.tool_info.name) || '');
    const params = (stepUpdate.tool_info && stepUpdate.tool_info.parameters) || null;
    const rawTargets = extractToolTargetFiles(toolName, params);
    if (rawTargets.length === 0) return;

    const isWrite = WRITE_TOOL_REGEX.test(toolName);
    const isRead = !isWrite && READ_TOOL_REGEX.test(toolName);
    if (!isWrite && !isRead) return;

    const baseCwdForTool = params && typeof params.cwd === 'string' && params.cwd.trim() ? params.cwd.trim() : peer.cwd;
    const siblings = getActivePeersInWorkspace(peer.cwd, peer.turnId, peer.tabId);

    for (const rawFile of rawTargets) {
      const absPath = normalizeTrackedFilePath(rawFile, baseCwdForTool);
      if (!absPath) continue;

      peer.lastStepText = `${isWrite ? '✏️' : '📖'} ${toolName}: ${toDisplayRelPath(absPath, peer.cwd)}`.slice(0, 200);

      if (isRead) {
        peer.readFiles.add(absPath);
        continue;
      }

      peer.editedFiles.add(absPath);
      const relDisplay = toDisplayRelPath(absPath, peer.cwd);

      for (const other of siblings) {
        const otherTouching = other.editedFiles.has(absPath) || other.claimedFiles.has(absPath);
        const conflictKey = `${ absPath }::${ [peer.turnId, other.turnId].sort().join('|') }`;
        if (otherTouching && !peer.notifiedConflictKeys.has(conflictKey)) {
          peer.notifiedConflictKeys.add(conflictKey);
          other.notifiedConflictKeys.add(conflictKey);

          postBoardMessage({
            cwd: peer.cwd,
            fromTabId: peer.tabId,
            fromTurnId: peer.turnId,
            fromAgent: peer.agentLabel,
            toTabId: other.tabId,
            kind: 'conflict',
            text: `⚠️ Xung đột chỉnh sửa song song trên file "${relDisplay}" giữa ${peer.agentLabel} và ${other.agentLabel}. Hãy đọc lại file & đồng bộ logic trước khi ghi tiếp!`,
            files: [relDisplay],
          });

          notifyListeners({
            type: 'file_conflict',
            cwd: peer.cwd,
            file: relDisplay,
            absFile: absPath,
            peerA: serializePeer(peer, peer.cwd),
            peerB: serializePeer(other, peer.cwd),
          });
        } else if (!otherTouching && other.readFiles.has(absPath)) {
          const staleKey = `stale::${absPath}::${peer.turnId}->${other.turnId}`;
          if (!peer.notifiedConflictKeys.has(staleKey)) {
            peer.notifiedConflictKeys.add(staleKey);
            postBoardMessage({
              cwd: peer.cwd,
              fromTabId: peer.tabId,
              fromTurnId: peer.turnId,
              fromAgent: peer.agentLabel,
              toTabId: other.tabId,
              kind: 'link_update',
              text: `🔗 ${peer.agentLabel} vừa cập nhật "${relDisplay}" (file bên bạn đã đọc). Hãy read_file lại nếu cần liên kết hàm/export.`,
              files: [relDisplay],
            });
          }
        }
      }
    }
  }

  function finishTurn(turnId, { stoppedByUser = false } = {}) {
    const peer = activePeers.get(turnId);
    if (!peer) return;
    activePeers.delete(turnId);

    const finishedAt = Date.now();
    if (!stoppedByUser && (peer.editedFiles.size > 0 || peer.planNote)) {
      recentPeers.set(turnId, {
        ...peer,
        finishedAt,
      });
    }

    const remainingPeers = getActivePeersInWorkspace(peer.cwd, turnId, peer.tabId);
    if (remainingPeers.length > 0 && peer.editedFiles.size > 0) {
      const editedRel = Array.from(peer.editedFiles)
        .slice(0, 12)
        .map((f) => toDisplayRelPath(f, peer.cwd));
      postBoardMessage({
        cwd: peer.cwd,
        fromTabId: peer.tabId,
        fromTurnId: peer.turnId,
        fromAgent: peer.agentLabel,
        toTabId: '*',
        kind: 'done_note',
        text: `✅ ${peer.agentLabel} đã hoàn tất lượt sửa trên các file: ${editedRel.join(', ')}.${peer.planNote ? ` Ghi chú: ${peer.planNote}` : ''}`,
        files: editedRel,
      });
    }

    notifyListeners({
      type: 'peer_finished',
      cwd: peer.cwd,
      turnId,
      tabId: peer.tabId,
    });
  }

  function syncAgentIntent({
    tabId = '',
    turnId = '',
    cwd = '',
    plan = '',
    files = [],
    message = '',
    toTabId = '*',
    fromAgent = '',
    kind = 'sync',
  } = {}) {
    const selfPeer = findActivePeerByTabOrTurn({ tabId, turnId });
    const effectiveCwd = selfPeer ? selfPeer.cwd : normalizeWorkspacePath(cwd);
    const effectiveTabId = selfPeer ? selfPeer.tabId : String(tabId || '');
    const effectiveTurnId = selfPeer ? selfPeer.turnId : String(turnId || '');
    const customSender = typeof fromAgent === 'string' && fromAgent.trim() ? fromAgent.trim().slice(0, 60) : '';
    const senderLabel = selfPeer
      ? selfPeer.agentLabel
      : (customSender || (effectiveTabId ? `Tab ${effectiveTabId.slice(0, 8)}` : 'Agent'));

    const normalizedRelFiles = [];
    if (Array.isArray(files)) {
      for (const rawF of files) {
        const abs = normalizeTrackedFilePath(String(rawF || ''), effectiveCwd);
        if (!abs) continue;
        if (selfPeer) selfPeer.claimedFiles.add(abs);
        normalizedRelFiles.push(toDisplayRelPath(abs, effectiveCwd));
      }
    }

    if (selfPeer && typeof plan === 'string' && plan.trim()) {
      selfPeer.planNote = plan.trim().slice(0, 800);
    }

    const msgBody =
      typeof message === 'string' && message.trim()
        ? message.trim()
        : typeof plan === 'string' && plan.trim()
        ? `[Kế hoạch đồng bộ] ${plan.trim()}${normalizedRelFiles.length ? ` (File dự kiến: ${normalizedRelFiles.join(', ')})` : ''}`
        : '';

    let posted = null;
    if (msgBody || normalizedRelFiles.length > 0) {
      posted = postBoardMessage({
        cwd: effectiveCwd,
        fromTabId: effectiveTabId,
        fromTurnId: effectiveTurnId,
        fromAgent: senderLabel,
        toTabId,
        kind,
        text: msgBody || `Khai báo làm việc trên: ${normalizedRelFiles.join(', ')}`,
        files: normalizedRelFiles,
      });
    }

    return {
      posted: posted
        ? { id: posted.id, seq: posted.seq, text: posted.text, files: posted.files }
        : null,
      ...getStatusSnapshot({
        tabId: effectiveTabId,
        turnId: effectiveTurnId,
        cwd: effectiveCwd,
        markRead: true,
      }),
    };
  }

  function getStatusSnapshot({ tabId = '', turnId = '', cwd = '', markRead = false } = {}) {
    pruneStale();
    const selfPeer = findActivePeerByTabOrTurn({ tabId, turnId });
    const effectiveCwd = selfPeer
      ? selfPeer.cwd
      : (cwd ? normalizeWorkspacePath(cwd) : process.cwd());
    const effectiveTabId = selfPeer ? selfPeer.tabId : String(tabId || '');
    const effectiveTurnId = selfPeer ? selfPeer.turnId : String(turnId || '');

    const peers = getActivePeersInWorkspace(effectiveCwd, effectiveTurnId, effectiveTabId);
    const recents = getRecentPeersInWorkspace(
      effectiveCwd,
      selfPeer ? selfPeer.startedAt : Date.now() - 60000,
      effectiveTabId
    );
    const conflicts = selfPeer
      ? computeConflictsForPeer(selfPeer, peers, recents)
      : computeWorkspaceConflicts(peers, recents, effectiveCwd);

    const workspaceMsgs = messages.filter((m) => workspacesOverlap(effectiveCwd, m.cwd));
    const unread = [];
    for (const m of workspaceMsgs) {
      if (effectiveTabId && m.fromTabId === effectiveTabId) continue;
      if (m.toTabId !== '*' && m.toTabId !== effectiveTabId) continue;
      if (!effectiveTabId || !m.readBy.has(effectiveTabId)) {
        unread.push({
          seq: m.seq,
          id: m.id,
          fromTabId: m.fromTabId,
          fromAgent: m.fromAgent,
          toTabId: m.toTabId,
          kind: m.kind,
          text: m.text,
          files: m.files,
          createdAt: m.createdAt,
        });
        if (markRead && effectiveTabId) {
          m.readBy.add(effectiveTabId);
        }
      }
    }

    return {
      ok: true,
      cwd: effectiveCwd,
      latestSeq: msgSeq,
      hasConcurrentPeers: peers.length > 0,
      self: selfPeer ? serializePeer(selfPeer, effectiveCwd) : null,
      activePeers: peers.map((p) => serializePeer(p, effectiveCwd)),
      recentPeers: recents.map((p) => serializePeer(p, effectiveCwd)),
      conflicts,
      unreadMessages: unread,
      recentMessages: workspaceMsgs.slice(-15).map((m) => ({
        seq: m.seq,
        id: m.id,
        fromTabId: m.fromTabId,
        fromAgent: m.fromAgent,
        toTabId: m.toTabId,
        kind: m.kind,
        text: m.text,
        files: m.files,
        createdAt: m.createdAt,
      })),
    };
  }

  function waitForUpdates({ tabId = '', turnId = '', cwd = '', sinceSeq = 0, timeoutMs = 4000 } = {}) {
    const clampedTimeout = Math.max(100, Math.min(15000, Number(timeoutMs) || 4000));
    const initial = getStatusSnapshot({ tabId, turnId, cwd, markRead: false });
    const hasFreshUnread =
      sinceSeq > 0
        ? initial.unreadMessages.some((m) => m.seq > sinceSeq)
        : initial.unreadMessages.length > 0;
    if (hasFreshUnread) {
      return Promise.resolve(getStatusSnapshot({ tabId, turnId, cwd, markRead: true }));
    }

    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        bus.off('change', onBusChange);
        resolve(getStatusSnapshot({ tabId, turnId, cwd, markRead: true }));
      };

      const onBusChange = (evt) => {
        if (!evt || (evt.cwd && !workspacesOverlap(initial.cwd, evt.cwd))) return;
        if (evt.type === 'peer_message' && tabId && evt.message) {
          if (evt.message.fromTabId === tabId) return;
          if (evt.message.toTabId !== '*' && evt.message.toTabId !== tabId) return;
        }
        finish();
      };

      const timer = setTimeout(finish, clampedTimeout);
      timer.unref();
      bus.on('change', onBusChange);
    });
  }

  /**
   * Dựng khối chỉ dẫn phối hợp tự động gắn vào prompt khi có >= 2 Agent đang sửa cùng Workspace
   * (hoặc nhắc nhẹ 1 dòng khi có nhiều Tab đang mở cùng thư mục).
   */
  function buildPromptCoordinationSection({
    tabId,
    cwd,
    mode = 'auto',
    isChatbot = false,
    cliPath,
    openSameCwdTabs = 1,
  }) {
    if (!isCodingTurnEligible({ mode, isChatbot, isBtw: false })) return '';
    const normCwd = normalizeWorkspacePath(cwd);
    const peers = getActivePeersInWorkspace(normCwd, '', tabId);

    if (peers.length > 0) {
      const peerLines = peers.map((p) => {
        const filesTouched = Array.from(new Set([...p.claimedFiles, ...p.editedFiles]))
          .slice(0, 10)
          .map((f) => toDisplayRelPath(f, normCwd));
        const filesPart = filesTouched.length > 0 ? ` | File đang chạm: ${filesTouched.join(', ')}` : '';
        const planPart = p.planNote ? ` | Kế hoạch: ${p.planNote}` : '';
        return `- ${p.agentLabel} (tabId=${p.tabId}): "${p.promptSummary}"${planPart}${filesPart}`;
      });

      return (
        `[🤝 PHỐI HỢP ĐA AGENT ĐANG CHẠY SONG SONG TRÊN CÙNG WORKSPACE]\n` +
        `Hiện có ${peers.length} agent khác đang chỉnh sửa cùng thư mục "${normCwd}":\n` +
        `${peerLines.join('\n')}\n` +
        `Quy tắc phối hợp bắt buộc khi sửa code:\n` +
        `1. TRƯỚC KHI sửa file, chạy lệnh đồng bộ kế hoạch & kiểm tra xung đột:\n` +
        `   node "${cliPath}" sync --tab "${tabId}" --plan "<tóm tắt phần việc & hàm/API sẽ thêm/sửa>" --files "<file1,file2>"\n` +
        `2. Nếu hai bên có liên kết module/API hoặc chạm gần cùng file, hãy gửi tin nhắn trao đổi trực tiếp qua:\n` +
        `   node "${cliPath}" send --tab "${tabId}" "<nội dung thống nhất tên hàm, kiểu dữ liệu hoặc phân vùng file>"\n` +
        `   (và dùng \`node "${cliPath}" wait --tab "${tabId}" --timeout-ms 4000\` nếu cần chờ phản hồi).\n` +
        `3. Tái sử dụng helper/module chung thay vì viết trùng lặp; kiểm tra lại \`node "${cliPath}" status --tab "${tabId}"\` trước khi kết thúc.`
      );
    }

    if (openSameCwdTabs >= 2) {
      return (
        `[Lưu ý đa luồng: Đang có nhiều Tab mở cùng workspace "${normCwd}". ` +
        `Nếu bạn chuẩn bị sửa nhiều file lớn, hãy chạy \`node "${cliPath}" status --tab "${tabId}"\` để kiểm tra xem có agent ở Tab khác vừa tham gia sửa song song không.]`
      );
    }

    return '';
  }

  function getActiveSummaryForTab(tabId) {
    const selfPeer = findActivePeerByTabOrTurn({ tabId });
    if (!selfPeer) return null;
    const peers = getActivePeersInWorkspace(selfPeer.cwd, selfPeer.turnId, selfPeer.tabId);
    if (peers.length === 0) return null;
    return {
      peerCount: peers.length,
      peers: peers.map((p) => ({
        tabId: p.tabId,
        agentLabel: p.agentLabel,
        editedCount: p.editedFiles.size + p.claimedFiles.size,
      })),
    };
  }

  function clearBoardMessages(cwd = '') {
    const normCwd = cwd ? normalizeWorkspacePath(cwd) : '';
    let clearedCount = 0;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (!normCwd || workspacesOverlap(normCwd, messages[i].cwd)) {
        messages.splice(i, 1);
        clearedCount += 1;
      }
    }
    notifyListeners({ type: 'board_cleared', cwd: normCwd, clearedCount });
    return { clearedCount };
  }

  function subscribe(fn) {
    if (typeof fn !== 'function') return () => {};
    bus.on('change', fn);
    return () => bus.off('change', fn);
  }

  function getPeerEditedFiles(turnId, viewerCwd = '') {
    const peer = activePeers.get(turnId);
    if (!peer) return null;
    const refCwd = viewerCwd || peer.cwd;
    return Array.from(peer.editedFiles).map((f) => toDisplayRelPath(f, refCwd));
  }

  function updatePeerProgress(turnId, text) {
    const peer = activePeers.get(turnId);
    if (!peer || typeof text !== 'string') return;
    const clean = text.trim().slice(0, 240);
    if (clean) peer.lastStepText = clean;
  }

  return {
    isCodingTurnEligible,
    registerTurn,
    recordToolStep,
    finishTurn,
    syncAgentIntent,
    getStatusSnapshot,
    waitForUpdates,
    buildPromptCoordinationSection,
    getActiveSummaryForTab,
    clearBoardMessages,
    subscribe,
    getPeerEditedFiles,
    updatePeerProgress,
  };
}

module.exports = {
  createAgentCoordinator,
  normalizeWorkspacePath,
  workspacesOverlap,
};
