'use strict';
const { writeJsonAtomicSync } = require('./storage');

// LAN-Only PIN Lock (bypass 127.0.0.1) & Pure Node SVG QR Generator
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

function isLocalAddress(ip) {
  const s = String(ip || '').trim().toLowerCase();
  return !s || s === '127.0.0.1' || s === '::1' || s === '::ffff:127.0.0.1' || s === 'localhost';
}

function getLanIps() {
  const out = [];
  try {
    const ifs = os.networkInterfaces();
    for (const list of Object.values(ifs)) {
      for (const item of list || []) {
        if (item && item.family === 'IPv4' && !item.internal && item.address) {
          out.push(item.address);
        }
      }
    }
  } catch {}
  return out;
}

function safeEqualStr(a, b) {
  const ha = crypto.createHash('sha256').update(String(a || '')).digest();
  const hb = crypto.createHash('sha256').update(String(b || '')).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function parseCookies(cookieHeader) {
  const out = {};
  const raw = String(cookieHeader || '');
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

// Pure JS QR Code Version 3-L (29x29, up to 53 UTF-8 bytes) SVG generator — zero npm dependencies
function generateQrSvg(text) {
  const bytes = Array.from(Buffer.from(String(text || ''), 'utf8').subarray(0, 53));
  const bits = [];
  const pushBits = (v, n) => { for (let i = n - 1; i >= 0; i--) bits.push((v >> i) & 1); };
  pushBits(0b0100, 4);
  pushBits(bytes.length, 8);
  for (const b of bytes) pushBits(b, 8);
  pushBits(0, Math.min(4, 440 - bits.length));
  while (bits.length % 8) bits.push(0);

  const data = [];
  for (let i = 0; i < bits.length; i += 8) {
    let val = 0;
    for (let j = 0; j < 8; j++) val = (val << 1) | bits[i + j];
    data.push(val);
  }
  let padIdx = 0;
  while (data.length < 55) data.push(padIdx++ % 2 === 0 ? 0xEC : 0x11);

  // Reed-Solomon 15 EC codewords over GF(256) poly 0x11D
  const gfExp = new Uint8Array(512);
  const gfLog = new Uint8Array(256);
  for (let i = 0, x = 1; i < 255; i++) {
    gfExp[i] = x;
    gfLog[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11D;
  }
  for (let i = 255; i < 512; i++) gfExp[i] = gfExp[i - 255];
  const gfMul = (a, b) => (a && b) ? gfExp[gfLog[a] + gfLog[b]] : 0;

  let gen = [1];
  for (let i = 0; i < 15; i++) {
    const ng = new Array(gen.length + 1).fill(0);
    const root = gfExp[i];
    for (let j = 0; j < gen.length; j++) {
      ng[j] ^= gen[j];
      ng[j + 1] ^= gfMul(gen[j], root);
    }
    gen = ng;
  }
  const ec = new Array(15).fill(0);
  for (const b of data) {
    const f = b ^ ec.shift();
    ec.push(0);
    for (let i = 0; i < 15; i++) ec[i] ^= gfMul(gen[i + 1], f);
  }

  // Build final 70-byte (560-bit) codeword stream cleanly
  bits.length = 0;
  for (const b of data) pushBits(b, 8);
  for (const b of ec) pushBits(b, 8);

  const size = 29;
  const mod = Array.from({ length: size }, () => new Int8Array(size).fill(-1));
  const reserved = Array.from({ length: size }, () => new Uint8Array(size));
  const setMod = (r, c, v, res = false) => {
    if (r >= 0 && r < size && c >= 0 && c < size) {
      mod[r][c] = v;
      if (res) reserved[r][c] = 1;
    }
  };

  const placeFinder = (r0, c0) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = r0 + dr;
        const c = c0 + dc;
        if (r < 0 || c < 0 || r >= size || c >= size) continue;
        const in7 = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const dark = in7 && (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        setMod(r, c, dark ? 1 : 0, true);
      }
    }
  };
  placeFinder(0, 0);
  placeFinder(0, size - 7);
  placeFinder(size - 7, 0);

  // Alignment pattern for Version 3 at (22, 22)
  for (let dr = -2; dr <= 2; dr++) {
    for (let dc = -2; dc <= 2; dc++) {
      setMod(22 + dr, 22 + dc, (Math.abs(dr) === 2 || Math.abs(dc) === 2 || (!dr && !dc)) ? 1 : 0, true);
    }
  }

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setMod(6, i, i % 2 === 0 ? 1 : 0, true);
    setMod(i, 6, i % 2 === 0 ? 1 : 0, true);
  }

  // Dark module at (4*V + 9, 8) = (21, 8)
  setMod(size - 8, 8, 1, true);

  // Format info: Level L (01), Mask 0 (000) -> BCH + mask = 0b111011111000100 (MSB -> LSB)
  const fmtBits = 0b111011111000100;
  for (let k = 0; k < 15; k++) {
    const bit = (fmtBits >> (14 - k)) & 1;
    // Copy 1: around top-left finder
    if (k < 6) setMod(8, k, bit, true);
    else if (k === 6) setMod(8, 7, bit, true);
    else if (k === 7) setMod(8, 8, bit, true);
    else if (k === 8) setMod(7, 8, bit, true);
    else setMod(14 - k, 8, bit, true);

    // Copy 2: bottom-left (7 bits, skips dark module at size-8) & top-right (8 bits)
    if (k < 7) setMod(size - 1 - k, 8, bit, true);
    else setMod(8, size - 15 + k, bit, true);
  }

  // Data bit placement with Mask 0: (r + c) % 2 === 0
  let bi = 0;
  let up = true;
  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col--;
    for (let rowStep = 0; rowStep < size; rowStep++) {
      const r = up ? (size - 1 - rowStep) : rowStep;
      for (let dc = 0; dc < 2; dc++) {
        const c = col - dc;
        if (reserved[r][c]) continue;
        const b = bi < bits.length ? bits[bi++] : 0;
        mod[r][c] = b ^ ((r + c) % 2 === 0 ? 1 : 0);
      }
    }
    up = !up;
  }

  const q = 4;
  const dim = size + q * 2;
  let paths = '';
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (mod[r][c] === 1) paths += `M${c + q},${r + q}h1v1h-1z`;
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}" width="168" height="168" shape-rendering="crispEdges"><rect width="${dim}" height="${dim}" fill="#fff"/><path d="${paths}" fill="#000"/></svg>`;
}

function createLanSecurityManager({ dataDir, port = 3000 } = {}) {
  const cfgPath = path.join(dataDir, 'lan-security.json');
  const MAX_PIN_FAILS = 5;
  const PIN_LOCKOUT_MS = 5 * 60 * 1000;
  const failedAttempts = new Map();
  const qrSvgCache = new Map();
  let lanIpsCache = { ips: null, ts: 0 };
  const LAN_IPS_TTL_MS = 20000;
  let activePort = Number(port) || 3000;
  let state = { pinEnabled: false, pinHash: '', salt: crypto.randomBytes(12).toString('hex') };
  try {
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      if (parsed && typeof parsed === 'object') state = { ...state, ...parsed };
    }
  } catch {}

  function save() {
    try {
      writeJsonAtomicSync(cfgPath, state);
    } catch {}
  }

  function hashPin(pin) {
    return crypto.createHash('sha256').update(state.salt + ':' + String(pin || '')).digest('hex');
  }

  function expectedToken() {
    return crypto.createHmac('sha256', state.salt).update(state.pinHash || 'open').digest('hex').slice(0, 32);
  }

  function setPort(nextPort) {
    const n = Number(nextPort);
    if (Number.isFinite(n) && n > 0) {
      activePort = n;
      lanIpsCache = { ips: null, ts: 0 };
    }
  }

  function getCachedLanIps() {
    const now = Date.now();
    if (lanIpsCache.ips && now - lanIpsCache.ts < LAN_IPS_TTL_MS) {
      return lanIpsCache.ips;
    }
    const ips = getLanIps();
    lanIpsCache = { ips, ts: now };
    return ips;
  }

  function getCachedQrSvg(url) {
    if (qrSvgCache.has(url)) return qrSvgCache.get(url);
    const svg = generateQrSvg(url);
    if (qrSvgCache.size >= 16) {
      const oldestKey = qrSvgCache.keys().next().value;
      if (oldestKey !== undefined) qrSvgCache.delete(oldestKey);
    }
    qrSvgCache.set(url, svg);
    return svg;
  }

  function pruneFailedAttempts(now) {
    if (failedAttempts.size <= 500) return;
    for (const [k, v] of failedAttempts.entries()) {
      if (v && v.lockedUntil && now >= v.lockedUntil) {
        failedAttempts.delete(k);
      }
    }
    while (failedAttempts.size > 500) {
      const oldestKey = failedAttempts.keys().next().value;
      if (oldestKey === undefined) break;
      failedAttempts.delete(oldestKey);
    }
  }

  function setPin({ enabled, pin } = {}) {
    if (!enabled) {
      state.pinEnabled = false;
      state.pinHash = '';
      failedAttempts.clear();
      save();
      return { ok: true, pinEnabled: false };
    }
    const clean = String(pin || '').trim();
    if (clean.length < 4 || clean.length > 16) return { ok: false, error: 'PIN phải từ 4-16 ký tự.' };
    state.pinEnabled = true;
    state.pinHash = hashPin(clean);
    failedAttempts.clear();
    save();
    return { ok: true, pinEnabled: true };
  }

  function hasValidCookie(req) {
    const cookies = parseCookies(req && req.headers ? req.headers.cookie : '');
    if (!cookies.pocket_agy_lan) return false;
    return safeEqualStr(cookies.pocket_agy_lan, expectedToken());
  }

  function verifyPin(req, pin) {
    if (!state.pinEnabled) return { ok: true, cookie: '' };
    const now = Date.now();
    const ipKey = String((req && req.socket && req.socket.remoteAddress) || 'unknown').trim().toLowerCase();
    const entry = failedAttempts.get(ipKey);
    if (entry && entry.lockedUntil && now < entry.lockedUntil) {
      return {
        ok: false,
        locked: true,
        retryAfterSec: Math.ceil((entry.lockedUntil - now) / 1000),
        error: 'Nhập sai PIN quá 5 lần. Vui lòng thử lại sau ít phút.',
      };
    }
    if (!safeEqualStr(hashPin(String(pin || '').trim()), state.pinHash)) {
      const prevCount = entry && (!entry.lockedUntil || now < entry.lockedUntil) ? (entry.count || 0) : 0;
      const count = prevCount + 1;
      if (count >= MAX_PIN_FAILS) {
        failedAttempts.set(ipKey, { count, lockedUntil: now + PIN_LOCKOUT_MS });
        pruneFailedAttempts(now);
        return {
          ok: false,
          locked: true,
          retryAfterSec: 300,
          error: 'Nhập sai PIN quá 5 lần. Đã tạm khóa 5 phút.',
        };
      }
      failedAttempts.set(ipKey, { count, lockedUntil: 0 });
      pruneFailedAttempts(now);
      return {
        ok: false,
        remainingAttempts: MAX_PIN_FAILS - count,
        error: 'Mã PIN không đúng.',
      };
    }
    failedAttempts.delete(ipKey);
    return { ok: true, cookie: `pocket_agy_lan=${expectedToken()}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000` };
  }

  function getStatus(req) {
    const remoteIp = req && req.socket ? req.socket.remoteAddress : '127.0.0.1';
    const isLocal = isLocalAddress(remoteIp);
    const authenticated = !state.pinEnabled || isLocal || hasValidCookie(req);
    const ips = getCachedLanIps();
    const lanUrls = ips.map((ip) => `http://${ip}:${activePort}`);
    const primaryUrl = lanUrls[0] || `http://127.0.0.1:${activePort}`;
    const statusObj = {
      pinEnabled: Boolean(state.pinEnabled),
      isLocal,
      authenticated,
      lanUrls,
      primaryUrl,
    };
    Object.defineProperty(statusObj, 'qrSvg', {
      enumerable: true,
      get() {
        return getCachedQrSvg(primaryUrl);
      },
    });
    return statusObj;
  }

  return { setPort, setPin, verifyPin, getStatus, isLocalAddress };
}

module.exports = { createLanSecurityManager, isLocalAddress, getLanIps, generateQrSvg };
