'use strict';
// [CARBON-CHECK: P3-quota-tracker] Event-Driven /usage Quota Parser & Smart Fallback Engine
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { isTestMockMode } = require('./model-tier');

const ANSI_RE = /\x1B\[[0-9;?]*[ -/]*[@-~]|\x1B\][^\x07\x1B]*(?:\x07|\x1B\\)/g;

function writeJsonAtomicLocal(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

function parseResetTimestamp(dateStr, nowMs = Date.now()) {
  const raw = String(dateStr || '').trim();
  if (!raw || /^disabled$/i.test(raw)) return null;
  if (/\d{4}-\d{2}-\d{2}T/.test(raw)) {
    const d = Date.parse(raw);
    if (Number.isFinite(d)) return d;
  }
  const isoMatch = raw.match(/(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}(?::\d{2})?)\s+(Z|UTC|GMT|([+-]\d{2})(?::?(\d{2}))?)/i);
  if (isoMatch) {
    const timePart = isoMatch[2].length === 5 ? isoMatch[2] + ':00' : isoMatch[2];
    const tzRaw = String(isoMatch[3] || '').toUpperCase();
    const tz = (tzRaw === 'Z' || tzRaw === 'UTC' || tzRaw === 'GMT') ? 'Z' : (isoMatch[4] + ':' + (isoMatch[5] || '00'));
    const ts = Date.parse(`${isoMatch[1]}T${timePart}${tz}`);
    if (Number.isFinite(ts)) return ts;
  }
  let offsetMs = 0;
  const d = raw.match(/(\d+)\s*(?:days?|d)(?![a-z])/i);
  const h = raw.match(/(\d+)\s*(?:hours?|hrs?|h)(?![a-z])/i);
  const m = raw.match(/(\d+)\s*(?:minutes?|mins?|m)(?![a-z])/i);
  if (d) offsetMs += Number(d[1]) * 86400000;
  if (h) offsetMs += Number(h[1]) * 3600000;
  if (m) offsetMs += Number(m[1]) * 60000;
  return offsetMs > 0 ? nowMs + offsetMs : null;
}

function parseQuotaUsageOutput(text, nowMs = Date.now()) {
  const raw = String(text || '').replace(ANSI_RE, '');
  const parseLine = (poolPattern, cyclePattern) => {
    const re = new RegExp(poolPattern + '\\s+' + cyclePattern + '\\s+(disabled|(\\d+)%)(?:\\s+([^\\r\\n]+))?', 'i');
    const m = raw.match(re);
    if (!m) return { remainingPct: null, disabled: false, resetAtText: '', targetTimestamp: null };
    const isDis = /^disabled$/i.test(m[1]);
    const pct = isDis ? null : Number(m[2]);
    const resetText = String(m[3] || '').trim();
    return {
      remainingPct: !isDis && Number.isFinite(pct) ? pct : null,
      disabled: isDis,
      resetAtText: resetText,
      targetTimestamp: parseResetTimestamp(resetText, nowMs),
    };
  };
  const gemini = {
    weekly: parseLine('Gemini Models', 'Weekly Limit Remaining'),
    fiveHour: parseLine('Gemini Models', 'Five Hour Limit Remaining'),
  };
  const thirdParty = {
    weekly: parseLine('Claude and GPT models', 'Weekly Limit Remaining'),
    fiveHour: parseLine('Claude and GPT models', 'Five Hour Limit Remaining'),
  };
  const gemEff = [gemini.weekly, gemini.fiveHour]
    .filter((c) => !c.disabled && typeof c.remainingPct === 'number')
    .map((c) => c.remainingPct);
  const tpEff = [thirdParty.weekly, thirdParty.fiveHour]
    .filter((c) => !c.disabled && typeof c.remainingPct === 'number')
    .map((c) => c.remainingPct);
  const geminiMinPct = gemEff.length ? Math.min(...gemEff) : null;
  const thirdPartyMinPct = tpEff.length ? Math.min(...tpEff) : null;
  const geminiExhausted = geminiMinPct !== null && geminiMinPct <= 0;
  const geminiLowWarning = geminiMinPct !== null && geminiMinPct > 0 && geminiMinPct < 10;
  const thirdPartyExhausted = thirdPartyMinPct !== null && thirdPartyMinPct <= 0;

  let fallbackSuggestion = null;
  if (geminiExhausted || geminiLowWarning) {
    const level = geminiExhausted ? 'exhausted' : 'warning';
    const alt = !thirdPartyExhausted ? 'Claude Sonnet / GPT-OSS, GGAI (gemini-3.8-flash) hoặc Free TGPT' : 'GGAI (gemini-3.8-flash), Free TGPT hoặc Đổi tài khoản nhanh';
    fallbackSuggestion = {
      level,
      minPct: geminiMinPct,
      message: geminiExhausted
        ? `Bể Gemini đã cạn (0%). Gợi ý chuyển sang ${alt}.`
        : `Bể Gemini sắp cạn (còn ${geminiMinPct}%). Gợi ý ưu tiên ${alt}.`,
    };
  }
  return { updatedAt: nowMs, gemini, thirdParty, geminiMinPct, thirdPartyMinPct, geminiExhausted, geminiLowWarning, thirdPartyExhausted, fallbackSuggestion };
}

function hasQuotaRows(parsed) {
  if (!parsed) return false;
  return (
    parsed.geminiMinPct !== null ||
    parsed.thirdPartyMinPct !== null ||
    Boolean(parsed.gemini && (parsed.gemini.weekly.disabled || parsed.gemini.fiveHour.disabled)) ||
    Boolean(parsed.thirdParty && (parsed.thirdParty.weekly.disabled || parsed.thirdParty.fiveHour.disabled))
  );
}

// [CARBON-CHECK: P3-quota-manager] Persistent Event-Driven Quota Manager (4 triggers + SSE Live Push)
function createQuotaTracker({ dataDir, resolveAgyBin, buildChildEnv }) {
  const stateFile = path.join(dataDir, 'quota-state.json');
  let currentState = null;
  let inFlight = null;
  let activeChild = null;
  let activeGen = 0;
  const listeners = new Set();

  try {
    if (fs.existsSync(stateFile)) currentState = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  } catch {}

  function emit(ev) {
    for (const fn of Array.from(listeners)) {
      try { fn(ev); } catch {}
    }
  }

  function subscribe(fn) {
    if (typeof fn !== 'function') return () => {};
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  function saveState(next) {
    const prevG = currentState && typeof currentState.geminiMinPct === 'number' ? currentState.geminiMinPct : null;
    const prevC = currentState && typeof currentState.thirdPartyMinPct === 'number' ? currentState.thirdPartyMinPct : null;
    next.delta = {
      gemini: prevG !== null && typeof next.geminiMinPct === 'number' ? next.geminiMinPct - prevG : 0,
      thirdParty: prevC !== null && typeof next.thirdPartyMinPct === 'number' ? next.thirdPartyMinPct - prevC : 0,
    };
    currentState = next;
    try {
      writeJsonAtomicLocal(stateFile, next);
    } catch {}
    emit({ type: 'quota_update', quota: currentState, refreshing: false });
    return currentState;
  }

  function refreshQuota({ reason = 'manual', force = false } = {}) {
    if (isTestMockMode() && reason !== 'unit_test') {
      return Promise.resolve(currentState || parseQuotaUsageOutput(''));
    }
    if (inFlight && !force) return inFlight;

    const now = Date.now();
    if (!force && currentState && currentState.updatedAt && (now - currentState.updatedAt < 8000)) {
      return Promise.resolve(currentState);
    }

    if (force && activeChild) {
      const staleChild = activeChild;
      activeChild = null;
      try { staleChild.kill('SIGTERM'); } catch {}
      const kt = setTimeout(() => { try { if (!staleChild.killed) staleChild.kill('SIGKILL'); } catch {} }, 1500);
      if (typeof kt.unref === 'function') kt.unref();
    }

    const myGen = ++activeGen;
    emit({ type: 'quota_refreshing', refreshing: true, reason });

    const p = new Promise((resolve) => {
      const bin = typeof resolveAgyBin === 'function' ? resolveAgyBin() : '/root/.local/bin/agy';
      const env = typeof buildChildEnv === 'function' ? buildChildEnv() : process.env;
      let out = '';
      let done = false;
      let killTimer = null;

      const finish = (txt) => {
        if (done) return;
        done = true;
        if (killTimer) { clearTimeout(killTimer); killTimer = null; }
        const isCurrent = myGen === activeGen;
        if (isCurrent) {
          inFlight = null;
          activeChild = null;
        }
        const cleaned = String(txt || '').replace(ANSI_RE, '');
        if (cleaned) {
          const parsed = parseQuotaUsageOutput(cleaned);
          if (hasQuotaRows(parsed)) {
            parsed.lastReason = reason;
            if (isCurrent) return resolve(saveState(parsed));
            return resolve(currentState || parsed);
          }
        }
        if (isCurrent) emit({ type: 'quota_refreshing', refreshing: false, reason });
        resolve(currentState || parseQuotaUsageOutput(''));
      };

      try {
        const child = spawn(bin, ['-p', '/usage'], { stdio: ['ignore', 'pipe', 'pipe'], env });
        activeChild = child;
        const timer = setTimeout(() => {
          try { child.kill('SIGTERM'); } catch {}
          killTimer = setTimeout(() => { try { if (!child.killed) child.kill('SIGKILL'); } catch {} }, 2000);
          if (typeof killTimer.unref === 'function') killTimer.unref();
          finish(out);
        }, 25000);
        if (typeof timer.unref === 'function') timer.unref();
        if (child.stdout) child.stdout.on('data', (d) => { out += d.toString('utf8'); });
        if (child.stderr) child.stderr.on('data', (d) => { out += d.toString('utf8'); });
        child.on('close', () => { clearTimeout(timer); finish(out); });
        child.on('error', () => { clearTimeout(timer); finish(''); });
      } catch {
        finish('');
      }
    });

    inFlight = p;
    return p;
  }

  return {
    getState: () => currentState || parseQuotaUsageOutput(''),
    refreshQuota,
    parseQuotaUsageOutput,
    subscribe,
    isRefreshing: () => Boolean(inFlight),
  };
}

module.exports = { parseResetTimestamp, parseQuotaUsageOutput, createQuotaTracker };
