'use strict';
// [CARBON-CHECK: P4-account-manager] Multi-Account Atomic Hot-Swap & Web OAuth Interceptor
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');

const CRED_FILES = ['gemini-credentials.json', 'state.json'];
const ANSI_RE = /\x1B\[[0-9;?]*[ -/]*[@-~]|\x1B\][^\x07\x1B]*(?:\x07|\x1B\\)/g;
const OAUTH_URL_RE = /https:\/\/accounts\.google\.com\/[^\s"'<>]+/i;
const OAUTH_URL_COMPLETE_RE = /https:\/\/accounts\.google\.com\/[^\s"'<>]+(?=[\s"'<>])/i;

function stripAnsiLocal(text) {
  return String(text || '').replace(ANSI_RE, '');
}

function extractOAuthUrl(text) {
  const m = stripAnsiLocal(text).match(OAUTH_URL_RE);
  return m ? m[0] : null;
}

function writeJsonAtomicLocal(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

function copyCredFileAtomic(srcPath, destPath) {
  if (!fs.existsSync(srcPath)) return false;
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const tmp = `${destPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  fs.copyFileSync(srcPath, tmp);
  try { fs.chmodSync(tmp, 0o600); } catch {}
  fs.renameSync(tmp, destPath);
  return true;
}

function createAccountManager({ geminiDir = path.join(os.homedir(), '.gemini'), accountsRoot = path.join(os.homedir(), '.pocket-agy', 'accounts') } = {}) {
  const indexFile = path.join(accountsRoot, 'index.json');
  let swapping = false;
  let oauthSession = null;
  const oauthListeners = new Set();

  function emitOAuthEvent(ev) {
    for (const fn of Array.from(oauthListeners)) {
      try { fn(ev); } catch {}
    }
  }

  function subscribeOAuth(fn) {
    if (typeof fn !== 'function') return () => {};
    oauthListeners.add(fn);
    return () => oauthListeners.delete(fn);
  }

  function loadIndex() {
    try {
      if (fs.existsSync(indexFile)) return JSON.parse(fs.readFileSync(indexFile, 'utf8'));
    } catch {}
    return { activeProfileId: 'acc_default', profiles: [{ id: 'acc_default', label: 'Tài khoản chính (Default)', updatedAt: Date.now() }] };
  }

  function saveIndex(idx) {
    writeJsonAtomicLocal(indexFile, idx);
    return idx;
  }

  function backupCurrentToProfile(profileId) {
    const profDir = path.join(accountsRoot, profileId);
    fs.mkdirSync(profDir, { recursive: true });
    let copied = false;
    for (const f of CRED_FILES) {
      copied = copyCredFileAtomic(path.join(geminiDir, f), path.join(profDir, f)) || copied;
    }
    return copied;
  }

  const initIdx = loadIndex();
  if (!fs.existsSync(path.join(accountsRoot, initIdx.activeProfileId, 'gemini-credentials.json')) && fs.existsSync(path.join(geminiDir, 'gemini-credentials.json'))) {
    backupCurrentToProfile(initIdx.activeProfileId);
    saveIndex(initIdx);
  }

  function getStatus() {
    const idx = loadIndex();
    const profiles = (idx.profiles || []).map((p) => ({
      ...p,
      hasCredentials: fs.existsSync(path.join(accountsRoot, p.id, 'gemini-credentials.json')),
    }));
    return {
      activeProfileId: idx.activeProfileId,
      swapping,
      profiles,
      oauth: oauthSession ? { running: true, authUrl: oauthSession.authUrl || null, startedAt: oauthSession.startedAt } : { running: false, authUrl: null },
      familyNote: 'Lưu ý: Dùng Gmail độc lập ngoài Google Family Group để có bể Quota riêng.',
    };
  }

  function createProfile({ label }) {
    const idx = loadIndex();
    const id = `acc_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const cleanLabel = String(label || '').trim() || ('Account ' + (idx.profiles.length + 1));
    fs.mkdirSync(path.join(accountsRoot, id), { recursive: true });
    idx.profiles.push({ id, label: cleanLabel, updatedAt: Date.now() });
    saveIndex(idx);
    return getStatus();
  }

  // [CARBON-CHECK: P4-hot-swap] 5-Step Atomic Multi-Account Hot-Swap (Preserves config/plugins)
  async function hotSwapAccount({ targetProfileId, agyRunner, quotaTracker, onRewarm, execRegistry }) {
    if (swapping) throw new Error('Account swap already in progress');
    if (execRegistry && typeof execRegistry.activeTurnCount === 'function' && execRegistry.activeTurnCount() > 0) {
      throw new Error('Đang có lượt chat chạy — vui lòng chờ xong hoặc bấm Dừng trước khi đổi tài khoản.');
    }
    const idx = loadIndex();
    const target = idx.profiles.find((p) => p.id === targetProfileId);
    if (!target) throw new Error('Profile not found');
    if (idx.activeProfileId === targetProfileId) return getStatus();

    swapping = true; // Step 1: Pause incoming queue
    try {
      if (oauthSession && oauthSession.child) {
        const stale = oauthSession;
        oauthSession = null;
        if (stale.urlTimer) clearTimeout(stale.urlTimer);
        try { stale.child.kill('SIGTERM'); } catch {}
      }
      if (agyRunner && typeof agyRunner.flushIdleWarmWorkers === 'function') {
        agyRunner.flushIdleWarmWorkers('account_hot_swap'); // Step 2: Flush warm pool
      }
      if (idx.activeProfileId) backupCurrentToProfile(idx.activeProfileId); // Step 3a: Backup current
      const targetDir = path.join(accountsRoot, targetProfileId);
      for (const f of CRED_FILES) {
        const src = path.join(targetDir, f);
        const dst = path.join(geminiDir, f);
        if (fs.existsSync(src)) {
          copyCredFileAtomic(src, dst);
        } else if (fs.existsSync(dst)) {
          // Clear previous account credentials so tokens never bleed into a fresh/unlogged profile
          try { fs.unlinkSync(dst); } catch {}
        }
      }
      idx.activeProfileId = targetProfileId;
      target.updatedAt = Date.now();
      saveIndex(idx);
    } finally {
      swapping = false;
    }
    if (typeof onRewarm === 'function') { try { onRewarm(); } catch {} } // Step 4: Re-warm
    if (quotaTracker && typeof quotaTracker.refreshQuota === 'function') {
      quotaTracker.refreshQuota({ reason: 'account_switch', force: true }).catch(() => {}); // Step 5: Sync Quota
    }
    return getStatus();
  }

  // [CARBON-CHECK: P4-oauth-sse] SSE OAuth URL Interceptor & Stdin/Loopback Callback
  function startOAuthLogin({ resolveAgyBin, buildChildEnv, onAuthUrl, onComplete }) {
    if (oauthSession && oauthSession.child) {
      const prev = oauthSession;
      oauthSession = null;
      if (prev.urlTimer) clearTimeout(prev.urlTimer);
      try { prev.child.kill('SIGTERM'); } catch {}
    }
    const bin = typeof resolveAgyBin === 'function' ? resolveAgyBin() : '/root/.local/bin/agy';
    const env = typeof buildChildEnv === 'function' ? buildChildEnv() : process.env;
    const child = spawn(bin, ['login'], { stdio: ['pipe', 'pipe', 'pipe'], env });
    const session = { child, authUrl: null, startedAt: Date.now(), buffer: '', urlTimer: null };
    oauthSession = session;

    const finalizeUrl = (url) => {
      if (!url || oauthSession !== session || session.authUrl) return;
      if (session.urlTimer) { clearTimeout(session.urlTimer); session.urlTimer = null; }
      session.authUrl = url;
      emitOAuthEvent({ type: 'oauth_url', url });
      if (typeof onAuthUrl === 'function') { try { onAuthUrl(url); } catch {} }
    };

    const scanChunk = (chunk) => {
      if (oauthSession !== session || session.authUrl) return;
      session.buffer = (session.buffer + stripAnsiLocal(chunk.toString('utf8'))).slice(-8192);
      const complete = session.buffer.match(OAUTH_URL_COMPLETE_RE);
      if (complete) {
        finalizeUrl(complete[0]);
        return;
      }
      const partial = extractOAuthUrl(session.buffer);
      if (partial) {
        if (session.urlTimer) clearTimeout(session.urlTimer);
        session.urlTimer = setTimeout(() => {
          finalizeUrl(extractOAuthUrl(session.buffer));
        }, 350);
        if (typeof session.urlTimer.unref === 'function') session.urlTimer.unref();
      }
    };

    if (child.stdout) child.stdout.on('data', scanChunk);
    if (child.stderr) child.stderr.on('data', scanChunk);

    child.on('close', (code) => {
      if (session.urlTimer) { clearTimeout(session.urlTimer); session.urlTimer = null; }
      const isCurrent = oauthSession === session;
      if (isCurrent) {
        if (code === 0) {
          const idx = loadIndex();
          backupCurrentToProfile(idx.activeProfileId);
        }
        oauthSession = null;
        emitOAuthEvent({ type: 'oauth_done', code });
        if (typeof onComplete === 'function') { try { onComplete(code); } catch {} }
      }
    });

    child.on('error', (err) => {
      if (session.urlTimer) { clearTimeout(session.urlTimer); session.urlTimer = null; }
      if (oauthSession === session) {
        oauthSession = null;
        emitOAuthEvent({ type: 'oauth_error', error: err && err.message ? err.message : 'OAuth spawn error' });
      }
    });

    emitOAuthEvent({ type: 'oauth_status', oauth: { running: true, authUrl: null, startedAt: session.startedAt } });
    return getStatus();
  }

  function submitOAuthCallback({ codeOrUrl, serverPort } = {}) {
    const raw = String(codeOrUrl || '').trim();
    if (!raw) throw new Error('Empty callback input');

    if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//i.test(raw)) {
      let parsed = null;
      try { parsed = new URL(raw); } catch { throw new Error('URL callback không hợp lệ.'); }
      const targetPort = Number(parsed.port) || (parsed.protocol === 'https:' ? 443 : 80);
      if (serverPort && targetPort === Number(serverPort)) {
        throw new Error('URL callback không được trỏ vào chính cổng Pocket AGY.');
      }
      if (parsed.protocol === 'http:') {
        try { http.get(raw, () => {}).on('error', () => {}); } catch {}
      }
    }

    let toStdin = raw;
    const codeMatch = raw.match(/[?&]code=([^&#\s]+)/i);
    if (codeMatch) {
      try { toStdin = decodeURIComponent(codeMatch[1]); } catch { toStdin = codeMatch[1]; }
    }

    if (oauthSession && oauthSession.child && oauthSession.child.stdin && !oauthSession.child.killed) {
      try { oauthSession.child.stdin.write(raw + '\n'); } catch {}
      if (toStdin !== raw) {
        try { oauthSession.child.stdin.write(toStdin + '\n'); } catch {}
      }
    }
    return { ok: true, status: getStatus() };
  }

  return { getStatus, createProfile, hotSwapAccount, startOAuthLogin, submitOAuthCallback, subscribeOAuth, isSwapping: () => swapping, extractOAuthUrl };
}

module.exports = { createAccountManager, extractOAuthUrl, CRED_FILES };
