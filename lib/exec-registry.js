// Copyright (c) 2026 Jhinh2k8 (Pocket AGY). Non-Commercial Use Only.
'use strict';

/**
 * Sổ đăng ký thực thi DUY NHẤT cho mọi tiến trình agy do server khởi chạy:
 *   - lượt chat (main / @subagent / quick-unpin)  -> kind 'turn'
 *   - câu hỏi bên lề /btw                          -> kind 'btw'
 *
 * Quy tắc cốt lõi:
 *   - Mỗi Tab tối đa 1 lượt chat (đang khởi tạo hoặc đang chạy) và tối đa 1 /btw.
 *   - Slot theo hạng model = lượt chat (đang chạy + đang khởi tạo đã biết hạng) + /btw.
 */
function createExecRegistry({ slotLimits, tiers, maxArchivedTurns = 24 }) {
  const tierList = tiers || Object.keys(slotLimits);
  const turnsByTab = new Map(); // tabId -> turnRecord mới nhất của Tab
  const turnsById = new Map(); // turnId -> turnRecord (giữ ngắn để nối lại SSE)
  const setups = new Map(); // tabId -> { tier: string|null, isFree: boolean }
  const btwJobs = new Map(); // btwId -> job
  const oneShotJobs = new Map(); // turnId -> job
  const recentSpawns = []; // { tabId, ts }
  const MAX_FREE_SLOTS = 6;
  const SPAWN_WINDOW_MS = 4000;
  let latestTurnRef = null;
  let allowLightBorrowHeavy = false;
  let exemptFree = false;

  // Dynamic Heavy/Light slot scaler
  let maxTotalSlots = tierList.reduce((sum, t) => sum + (slotLimits[t] || 0), 0);
  function setSlotLimits({
    heavy,
    light,
    maxHeavySlots,
    maxLightSlots,
    allowLightBorrowHeavy: nextBorrow,
    exemptFree: nextExempt,
  } = {}) {
    const rawH = heavy ?? maxHeavySlots;
    const rawL = light ?? maxLightSlots;
    const h = rawH === null || rawH === undefined ? NaN : Number(rawH);
    const l = rawL === null || rawL === undefined ? NaN : Number(rawL);
    if (Number.isFinite(h) && h >= 1 && slotLimits.heavy !== undefined) slotLimits.heavy = Math.min(12, Math.floor(h));
    if (Number.isFinite(l) && l >= 1 && slotLimits.light !== undefined) slotLimits.light = Math.min(12, Math.floor(l));
    if (typeof nextBorrow === 'boolean') allowLightBorrowHeavy = nextBorrow;
    if (typeof nextExempt === 'boolean') exemptFree = nextExempt;
    maxTotalSlots = tierList.reduce((sum, t) => sum + (slotLimits[t] || 0), 0);
    return { ...slotLimits, maxTotalSlots, allowLightBorrowHeavy, exemptFree };
  }

  // ---------- Truy vấn ----------
  const runningTurn = (tabId) => {
    const t = turnsByTab.get(tabId);
    return t && !t.completed ? t : null;
  };
  const latestTurnOfTab = (tabId) => turnsByTab.get(tabId) || null;
  const latestTurn = () => latestTurnRef;
  const turnById = (turnId) => turnsById.get(turnId) || null;
  const isTabBusy = (tabId) => setups.has(tabId) || Boolean(runningTurn(tabId));

  const btwOfTab = (tabId) => {
    for (const job of btwJobs.values()) {
      if (job.tabId === tabId && !job.completed) return job;
    }
    return null;
  };

  function runningTabIds() {
    const ids = [];
    for (const [tabId, t] of turnsByTab) {
      if (t && !t.completed) ids.push(tabId);
    }
    return ids;
  }

  function runningTurns() {
    const list = [];
    for (const t of turnsByTab.values()) {
      if (t && !t.completed) list.push(t);
    }
    return list;
  }

  function agyActiveCount() {
    let count = 0;
    for (const s of setups.values()) {
      if (!(exemptFree && s && s.isFree)) count += 1;
    }
    for (const [tabId, t] of turnsByTab) {
      if (t && !t.completed && !setups.has(tabId) && !(exemptFree && t.isFree)) count += 1;
    }
    for (const job of btwJobs.values()) {
      if (job && !job.completed && !(exemptFree && job.isFree)) count += 1;
    }
    return count;
  }

  function freeActiveCount(excludeTabId = '') {
    let count = 0;
    for (const [tabId, s] of setups) {
      if (tabId !== excludeTabId && s && s.isFree) count += 1;
    }
    for (const [tabId, t] of turnsByTab) {
      if (tabId !== excludeTabId && t && !t.completed && !setups.has(tabId) && t.isFree) count += 1;
    }
    for (const job of btwJobs.values()) {
      if (job && !job.completed && job.isFree) count += 1;
    }
    return count;
  }

  function activeTurnCount() {
    let count = setups.size;
    for (const [tabId, t] of turnsByTab) {
      if (t && !t.completed && !setups.has(tabId)) count += 1;
    }
    for (const job of btwJobs.values()) {
      if (job && !job.completed) count += 1;
    }
    return count;
  }

  /** Số slot đang dùng theo hạng; bỏ qua lượt chat của excludeTabId (không tự đếm chính mình) nhưng VẪN đếm /btw. */
  function slotUsage(excludeTabId = '') {
    const used = {};
    for (const tier of tierList) used[tier] = 0;
    for (const [tabId, t] of turnsByTab) {
      if (t && !t.completed && tabId !== excludeTabId && used[t.tier] !== undefined) {
        if (exemptFree && t.isFree) continue;
        used[t.tier] += 1;
      }
    }
    for (const [tabId, setupEntry] of setups) {
      const tier = setupEntry && typeof setupEntry === 'object' ? setupEntry.tier : setupEntry;
      const isFree = Boolean(setupEntry && typeof setupEntry === 'object' && setupEntry.isFree);
      if (tabId === excludeTabId || !tier || used[tier] === undefined) continue;
      if (exemptFree && isFree) continue;
      if (runningTurn(tabId)) continue;
      used[tier] += 1;
    }
    for (const job of btwJobs.values()) {
      if (job && !job.completed && used[job.tier] !== undefined) {
        if (exemptFree && job.isFree) continue;
        used[job.tier] += 1;
      }
    }
    return used;
  }

  function slotSnapshot() {
    const used = slotUsage();
    const snap = {};
    for (const tier of tierList) snap[tier] = { used: used[tier], max: slotLimits[tier] };
    return snap;
  }

  function hasFreeSlot(tier, excludeTabId = '') {
    const used = slotUsage(excludeTabId);
    if (tier === 'light' && allowLightBorrowHeavy === true) {
      return (
        used.light < slotLimits.light ||
        (used.heavy < slotLimits.heavy && used.heavy + used.light < maxTotalSlots)
      );
    }
    return used[tier] < slotLimits[tier];
  }

  /** Mốc dùng chung cho mọi response JSON: { runningTabIds, slots } */
  const runtimeSnapshot = () => ({ runningTabIds: runningTabIds(), slots: slotSnapshot() });

  // ---------- Lượt chat ----------
  function beginSetup(tabId, { isFree = false } = {}) {
    if (isTabBusy(tabId)) return { ok: false, code: 'tab_busy', turn: runningTurn(tabId) };
    const freeFlag = Boolean(isFree);
    if (exemptFree && freeFlag) {
      if (freeActiveCount() >= MAX_FREE_SLOTS) {
        return { ok: false, code: 'max_concurrent_turns' };
      }
    } else if (agyActiveCount() >= maxTotalSlots) {
      return { ok: false, code: 'max_concurrent_turns' };
    }
    setups.set(tabId, { tier: null, isFree: freeFlag });
    return { ok: true };
  }

  function assignTier(tabId, tier, { isFree = false } = {}) {
    const setupEntry = setups.get(tabId);
    if (!setupEntry) return { ok: false, code: 'no_setup' };
    const effectiveFree = Boolean(isFree || (typeof setupEntry === 'object' && setupEntry.isFree));
    if (typeof setupEntry === 'object') {
      setupEntry.isFree = effectiveFree;
    }
    if (exemptFree && effectiveFree) {
      if (freeActiveCount(tabId) >= MAX_FREE_SLOTS) {
        return { ok: false, code: 'tier_slots_full', tier };
      }
      if (typeof setupEntry === 'object') setupEntry.tier = tier;
      else setups.set(tabId, { tier, isFree: true });
      return { ok: true, tier };
    }
    if (!hasFreeSlot(tier, tabId)) return { ok: false, code: 'tier_slots_full', tier };
    if (typeof setupEntry === 'object') setupEntry.tier = tier;
    else setups.set(tabId, { tier, isFree: false });
    return { ok: true, tier };
  }

  const endSetup = (tabId) => setups.delete(tabId);

  function registerTurn(turnRecord) {
    turnsByTab.set(turnRecord.tabId, turnRecord);
    turnsById.set(turnRecord.turnId, turnRecord);
    latestTurnRef = turnRecord;
  }

  function forgetTab(tabId) {
    turnsByTab.delete(tabId);
    setups.delete(tabId);
    if (latestTurnRef && latestTurnRef.tabId === tabId) {
      latestTurnRef = null;
    }
  }

  function pruneFinished() {
    if (turnsById.size <= maxArchivedTurns) return;
    const keep = new Set();
    for (const t of turnsByTab.values()) if (t) keep.add(t.turnId);
    if (latestTurnRef) keep.add(latestTurnRef.turnId);
    for (const [tid, rec] of turnsById) {
      if (turnsById.size <= maxArchivedTurns) break;
      if (rec.completed && !keep.has(tid)) turnsById.delete(tid);
    }
  }

  // ---------- One-shot Jobs ----------
  const registerOneShot = (job) => oneShotJobs.set(job.turnId, job);
  const removeOneShot = (turnId) => oneShotJobs.delete(turnId);
  const liveOneShotJobs = () => Array.from(oneShotJobs.values()).filter((j) => j && !j.completed);

  // ---------- /btw ----------
  function admitBtw(job) {
    const existing = btwOfTab(job.tabId);
    if (existing) return { ok: false, code: 'btw_already_running', job: existing };
    const isFree = Boolean(job && job.isFree);
    if (exemptFree && isFree) {
      if (freeActiveCount() >= MAX_FREE_SLOTS) return { ok: false, code: 'max_concurrent_turns' };
      btwJobs.set(job.btwId, job);
      return { ok: true };
    }
    if (agyActiveCount() >= maxTotalSlots) return { ok: false, code: 'max_concurrent_turns' };
    if (!hasFreeSlot(job.tier)) return { ok: false, code: 'tier_slots_full', tier: job.tier };
    btwJobs.set(job.btwId, job);
    return { ok: true };
  }

  const removeBtw = (btwId) => btwJobs.delete(btwId);
  const liveBtwJobs = () => Array.from(btwJobs.values()).filter((j) => j && !j.completed);

  // ---------- In-flight Spawn Window (4000ms) ----------
  function pruneRecentSpawns(now = Date.now()) {
    while (recentSpawns.length > 0 && now - recentSpawns[0].ts > SPAWN_WINDOW_MS) {
      recentSpawns.shift();
    }
  }

  function recordSpawnStart(tabId = '') {
    const now = Date.now();
    pruneRecentSpawns(now);
    recentSpawns.push({ tabId: String(tabId || ''), ts: now });
  }

  function recentSpawnCount() {
    pruneRecentSpawns();
    return recentSpawns.length;
  }

  return {
    get maxTotalSlots() { return maxTotalSlots; },
    get allowLightBorrowHeavy() { return allowLightBorrowHeavy; },
    get exemptFree() { return exemptFree; },
    slotLimits,
    setSlotLimits,
    runningTurn,
    latestTurnOfTab,
    latestTurn,
    turnById,
    isTabBusy,
    btwOfTab,
    runningTabIds,
    runningTurns,
    activeTurnCount,
    slotUsage,
    slotSnapshot,
    hasFreeSlot,
    runtimeSnapshot,
    beginSetup,
    assignTier,
    endSetup,
    registerTurn,
    forgetTab,
    pruneFinished,
    registerOneShot,
    removeOneShot,
    liveOneShotJobs,
    admitBtw,
    removeBtw,
    liveBtwJobs,
    recordSpawnStart,
    recentSpawnCount,
  };
}

module.exports = { createExecRegistry };
