'use strict';
// [CARBON-CHECK: P4-account-manager] Multi-Account Atomic Hot-Swap & Web OAuth Interceptor
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const CRED_FILES = ['gemini-credentials.json', 'state.json'];
const OAUTH_URL_RE = /https:\/\/accounts\.google\.com\/[^\s"'<>]+/i;

function extractOAuthUrl(text) {
  const m = String(text || '').match(OAUTH_URL_RE);
  return m ? m[0] : null;
}

function copyCredFileAtomic(srcPath, destPath) {
  if (!fs.existsSync(srcPath)) return false;
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const tmp = destPath + '.tmp.' + process.pid;
  fs.copyFileSync(srcPath, tmp);
  try { fs.chmodSync(tmp, 0o600); } catch {}
  fs.renameSync(tmp, destPath);
  return true;
}

function createAccountManager({ geminiDir = path.join(os.homedir(), '.gemini'), accountsRoot = path.join(os.homedir(), '.pocket-agy', 'accounts') } = {}) {
  const indexFile = path.join(accountsRoot, 'index.json');
  let swapping = false;
  let oauthSession = null;

  function loadIndex() {
    try {
      if (fs.existsSync(indexFile)) return JSON.parse(fs.readFileSync(indexFile, 'utf8'));
    } catch {}
    return { activeProfileId: 'acc_default', profiles: [{ id: 'acc_default', label: 'Tài khoản chính (Default)', updatedAt: Date.now() }] };
  }

  function saveIndex(idx) {
    fs.mkdirSync(accountsRoot, { recursive: true });
    fs.writeFileSync(indexFile, JSON.stringify(idx, null, 2), 'utf8');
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
    const id = 'acc_' + Date.now().toString(36);
    const cleanLabel = String(label || '').trim() || ('Account ' + (idx.profiles.length + 1));
    fs.mkdirSync(path.join(accountsRoot, id), { recursive: true });
    idx.profiles.push({ id, label: cleanLabel, updatedAt: Date.now() });
    saveIndex(idx);
    return getStatus();
  }

  // [CARBON-CHECK: P4-hot-swap] 5-Step Atomic Multi-Account Hot-Swap (Preserves config/plugins)
  async function hotSwapAccount({ targetProfileId, agyRunner, quotaTracker, onRewarm }) {
    if (swapping) throw new Error('Account swap already in progress');
    const idx = loadIndex();
    const target = idx.profiles.find((p) => p.id === targetProfileId);
    if (!target) throw new Error('Profile not found');
    swapping = true; // Step 1: Pause incoming queue
    try {
      if (agyRunner && typeof agyRunner.flushIdleWarmWorkers === 'function') {
        agyRunner.flushIdleWarmWorkers('account_hot_swap'); // Step 2: Flush warm pool
      }
      if (idx.activeProfileId) backupCurrentToProfile(idx.activeProfileId); // Step 3a: Backup current
      const targetDir = path.join(accountsRoot, targetProfileId);
      for (const f of CRED_FILES) {
        const src = path.join(targetDir, f), dst = path.join(geminiDir, f);
        if (fs.existsSync(src)) copyCredFileAtomic(src, dst);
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
      try { oauthSession.child.kill('SIGTERM'); } catch {}
    }
    const bin = typeof resolveAgyBin === 'function' ? resolveAgyBin() : '/root/.local/bin/agy';
    const env = typeof buildChildEnv === 'function' ? buildChildEnv() : process.env;
    const child = spawn(bin, ['login'], { stdio: ['pipe', 'pipe', 'pipe'], env });
    oauthSession = { child, authUrl: null, startedAt: Date.now() };
    const scanChunk = (chunk) => {
      const url = extractOAuthUrl(chunk.toString());
      if (url && oauthSession && !oauthSession.authUrl) {
        oauthSession.authUrl = url;
        if (typeof onAuthUrl === 'function') onAuthUrl(url);
      }
    };
    if (child.stdout) child.stdout.on('data', scanChunk);
    if (child.stderr) child.stderr.on('data', scanChunk);
    child.on('close', (code) => {
      const idx = loadIndex();
      backupCurrentToProfile(idx.activeProfileId);
      oauthSession = null;
      if (typeof onComplete === 'function') onComplete(code);
    });
    child.on('error', () => { oauthSession = null; });
    return getStatus();
  }

  function submitOAuthCallback({ codeOrUrl }) {
    const raw = String(codeOrUrl || '').trim();
    if (!raw) throw new Error('Empty callback input');
    if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//i.test(raw)) {
      try { http.get(raw, () => {}).on('error', () => {}); } catch {}
    }
    let toStdin = raw;
    const codeMatch = raw.match(/[?&]code=([^&#\s]+)/i);
    if (codeMatch && (!oauthSession || !raw.startsWith('http'))) toStdin = decodeURIComponent(codeMatch[1]);
    if (oauthSession && oauthSession.child && oauthSession.child.stdin && !oauthSession.child.killed) {
      try { oauthSession.child.stdin.write(raw + '\n'); } catch {}
      if (toStdin !== raw) { try { oauthSession.child.stdin.write(toStdin + '\n'); } catch {} }
    }
    return { ok: true, status: getStatus() };
  }

  return { getStatus, createProfile, hotSwapAccount, startOAuthLogin, submitOAuthCallback, isSwapping: () => swapping, extractOAuthUrl };
}

module.exports = { createAccountManager, extractOAuthUrl };
