'use strict';
// [CARBON-CHECK: P5-lan-security] LAN-Only PIN Lock (5-try Lockout) & Pure SVG ISO QR Generator
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

function getLanUrls(port = 3000) {
  const nets = os.networkInterfaces() || {};
  const urls = [];
  for (const list of Object.values(nets)) {
    for (const ni of list || []) {
      if (ni && ni.family === 'IPv4' && !ni.internal) urls.push(`http://${ni.address}:${port}`);
    }
  }
  return urls.length ? urls : [`http://127.0.0.1:${port}`];
}

function generateQrSvg(text) {
  const bytes = Buffer.from(String(text || '').slice(0, 53), 'utf8');
  const size = 29, dataCap = 55, ecLen = 15;
  const exp = new Uint8Array(512), log = new Uint8Array(256);
  let x = 1;
  for (let i = 0; i < 255; i++) { exp[i] = x; log[x] = i; x = (x << 1) ^ (x & 128 ? 0x11d : 0); }
  for (let i = 255; i < 512; i++) exp[i] = exp[i - 255];
  const mul = (a, b) => (a && b ? exp[log[a] + log[b]] : 0);
  let gen = [1];
  for (let i = 0; i < ecLen; i++) {
    const next = new Array(gen.length + 1).fill(0);
    for (let j = 0; j < gen.length; j++) { next[j] ^= gen[j]; next[j + 1] ^= mul(gen[j], exp[i]); }
    gen = next;
  }
  const bits = [];
  const pushBits = (v, n) => { for (let i = n - 1; i >= 0; i--) bits.push((v >> i) & 1); };
  pushBits(4, 4); pushBits(bytes.length, 8);
  for (const b of bytes) pushBits(b, 8);
  pushBits(0, Math.min(4, dataCap * 8 - bits.length));
  while (bits.length % 8) bits.push(0);
  const data = [];
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0; for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j]; data.push(b);
  }
  const pads = [0xec, 0x11];
  for (let i = 0; data.length < dataCap; i++) data.push(pads[i % 2]);
  const ec = new Array(ecLen).fill(0);
  for (const b of data) {
    const f = b ^ ec.shift(); ec.push(0);
    for (let i = 0; i < ecLen; i++) ec[i] ^= mul(gen[i + 1], f);
  }
  const allBits = [];
  for (const b of data.concat(ec)) pushBits.call({ push: (v) => allBits.push(v) }, b, 8);
  for (const b of ec) pushBits(b, 8);
  const m = Array.from({ length: size }, () => new Int8Array(size).fill(-1));
  const setBox = (r0, c0, s, fn) => {
    for (let r = 0; r < s; r++) for (let c = 0; c < s; c++) if (r0 + r >= 0 && r0 + r < size && c0 + c >= 0 && c0 + c < size) m[r0 + r][c0 + c] = fn(r, c);
  };
  for (const [r, c] of [[0, 0], [0, size - 7], [size - 7, 0]]) {
    setBox(r - 1, c - 1, 9, () => 0);
    setBox(r, c, 7, (dr, dc) => (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4) ? 1 : 0));
  }
  setBox(20, 20, 5, (dr, dc) => (dr === 0 || dr === 4 || dc === 0 || dc === 4 || (dr === 2 && dc === 2) ? 1 : 0));
  for (let i = 8; i < size - 8; i++) { if (m[6][i] < 0) m[6][i] = (i + 1) % 2; if (m[i][6] < 0) m[i][6] = (i + 1) % 2; }
  m[size - 8][8] = 1;
  const fmt = 0x77c4;
  const fCoords1 = [[8,0],[8,1],[8,2],[8,3],[8,4],[8,5],[8,7],[8,8],[7,8],[5,8],[4,8],[3,8],[2,8],[1,8],[0,8]];
  for (let i = 0; i < 15; i++) {
    const bit = (fmt >> (14 - i)) & 1;
    m[fCoords1[i][0]][fCoords1[i][1]] = bit;
    if (i < 7) m[size - 1 - i][8] = bit; else m[8][size - 15 + i] = bit;
  }
  let bi = 0, up = true;
  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col--;
    for (let s = 0; s < size; s++) {
      const r = up ? size - 1 - s : s;
      for (let dc = 0; dc < 2; dc++) {
        const c = col - dc;
        if (m[r][c] < 0) {
          const b = bi < bits.length ? bits[bi++] : 0;
          m[r][c] = b ^ ((r + c) % 2 === 0 ? 1 : 0);
        }
      }
    }
    up = !up;
  }
  let d = '';
  for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) if (m[r][c] === 1) d += `M${c + 2},${r + 2}h1v1h-1z`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 33 33" width="128" height="128" style="background:#fff;border-radius:8px;"><path d="${d}" fill="#0f172a"/></svg>`;
}

function isLocalRequest(req) {
  const ip = String((req && req.socket && req.socket.remoteAddress) || '');
  return !ip || ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

function createLanSecurityManager({ dataDir, port = 3000 }) {
  const cfgFile = path.join(dataDir, 'lan-security.json');
  const attempts = new Map();
  let cfg = { enabled: false, pinHash: '', secret: crypto.randomBytes(16).toString('hex') };
  try { if (fs.existsSync(cfgFile)) cfg = { ...cfg, ...JSON.parse(fs.readFileSync(cfgFile, 'utf8')) }; } catch {}
  const save = () => { try { fs.mkdirSync(dataDir, { recursive: true }); fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2), { mode: 0o600 }); } catch {} };
  const hashPin = (p) => crypto.createHash('sha256').update(String(p) + ':' + cfg.secret).digest('hex');
  const expectedToken = () => crypto.createHmac('sha256', cfg.secret).update(cfg.pinHash || 'none').digest('hex');

  function getStatus(req) {
    const local = isLocalRequest(req);
    const urls = getLanUrls(port);
    return {
      isLocal: local,
      pinEnabled: Boolean(cfg.enabled && cfg.pinHash),
      authenticated: local || !cfg.enabled || !cfg.pinHash || hasValidCookie(req),
      lanUrls: urls,
      qrSvg: generateQrSvg(urls[0]),
    };
  }
  function hasValidCookie(req) {
    const c = String((req && req.headers && req.headers.cookie) || '');
    return c.includes('pocket_agy_lan=' + expectedToken());
  }
  function setPin({ enabled, pin }) {
    if (!enabled) { cfg.enabled = false; save(); return { ok: true, pinEnabled: false }; }
    const clean = String(pin || '').trim();
    if (!/^\d{4,6}$/.test(clean)) throw new Error('Mã PIN phải gồm 4 đến 6 chữ số.');
    cfg.pinHash = hashPin(clean);
    cfg.enabled = true;
    save();
    return { ok: true, pinEnabled: true };
  }
  function verifyPin(req, pin) {
    const ip = String((req && req.socket && req.socket.remoteAddress) || 'lan');
    const now = Date.now();
    const rec = attempts.get(ip) || { count: 0, lockedUntil: 0 };
    if (rec.lockedUntil > now) {
      const waitSec = Math.ceil((rec.lockedUntil - now) / 1000);
      return { ok: false, locked: true, error: `Nhập sai quá 5 lần. Khóa tạm ${waitSec}s.` };
    }
    if (hashPin(String(pin || '').trim()) === cfg.pinHash) {
      attempts.delete(ip);
      return { ok: true, cookie: `pocket_agy_lan=${expectedToken()}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800` };
    }
    rec.count += 1;
    if (rec.count >= 5) { rec.lockedUntil = now + 5 * 60 * 1000; rec.count = 0; }
    attempts.set(ip, rec);
    return { ok: false, error: rec.lockedUntil > now ? 'Sai 5 lần! Đã khóa tạm 5 phút.' : `Mã PIN không đúng (Còn ${5 - rec.count} lần thử).` };
  }
  return { getStatus, setPin, verifyPin, isLocalRequest };
}

module.exports = { createLanSecurityManager, generateQrSvg, getLanUrls, isLocalRequest };
