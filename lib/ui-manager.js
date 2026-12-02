// Copyright (c) 2026 Jhinh2k8 (Pocket AGY). Non-Commercial Use Only.
'use strict';

/**
 * Quản lý Tài nguyên Tĩnh (có RAM Cache + Pre-Gzip + ETag 304) & Hệ thống Custom UI / Hình nền / Skin.
 */

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { APP_VERSION, APP_VERSION_LABEL, ensureDirSync, isPathInside, writeJsonAtomicSync } = require('./storage');

const MAX_BG_UPLOAD_BYTES = 25 * 1024 * 1024; // 25MB cho ảnh/GIF hình nền

const BG_MIME_TO_EXT = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/avif': '.avif',
};

const EXT_TO_BG_MIME = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
};

const PUBLIC_ASSET_MIMES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const COMPRESSIBLE_EXTS = new Set(['.html', '.css', '.js', '.json', '.webmanifest', '.svg']);

const DEFAULT_UI_STATE = {
  activeSkinId: '',
  background: {
    mode: 'none',
    preset: 'aurora',
    imageUrl: '',
    dim: 42,
    cardOpacity: 84,
    blur: 10,
  },
  themeVars: {
    accent: '#3b82f6',
    userBubble: '#1d3557',
    fontSize: 15,
    radius: 14,
    fullWidth: false,
  },
  inlineCss: '',
  skins: [],
  backgrounds: [],
};

function clampNum(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function sanitizeHexColor(val, fallback) {
  if (typeof val === 'string' && /^#[0-9a-fA-F]{6}$/.test(val.trim())) {
    return val.trim().toLowerCase();
  }
  return fallback;
}

function sanitizeCssImageUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return '';
  const cleaned = rawUrl.trim().replace(/["'()\\\r\n<>`\x00-\x1f]/g, '').slice(0, 2000);
  if (!cleaned) return '';
  if (cleaned.startsWith('/uploads/') || /^https?:\/\//i.test(cleaned)) {
    return cleaned;
  }
  return '';
}

function normalizeUiState(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const bg = src.background && typeof src.background === 'object' ? src.background : {};
  const tv = src.themeVars && typeof src.themeVars === 'object' ? src.themeVars : {};

  const validBgModes = new Set(['none', 'preset', 'image', 'url']);
  const validPresets = new Set(['amoled', 'aurora', 'cyberpunk', 'sunset', 'ocean', 'forest']);

  const skins = Array.isArray(src.skins)
    ? src.skins
        .filter((s) => s && typeof s.id === 'string' && typeof s.filename === 'string' && path.basename(s.filename) === s.filename)
        .map((s) => ({
          id: s.id,
          name: typeof s.name === 'string' && s.name.trim() ? s.name.trim().slice(0, 120) : s.filename,
          type: ['css', 'html', 'json'].includes(s.type) ? s.type : 'css',
          filename: s.filename,
          size: Number(s.size) || 0,
          createdAt: s.createdAt || new Date().toISOString(),
        }))
    : [];

  const backgrounds = Array.isArray(src.backgrounds)
    ? src.backgrounds
        .filter((b) => b && typeof b.id === 'string' && typeof b.filename === 'string' && path.basename(b.filename) === b.filename)
        .map((b) => ({
          id: b.id,
          name: typeof b.name === 'string' && b.name.trim() ? b.name.trim().slice(0, 120) : b.filename,
          url: `/uploads/${b.filename}`,
          filename: b.filename,
          size: Number(b.size) || 0,
          createdAt: b.createdAt || new Date().toISOString(),
        }))
    : [];

  const activeSkinId =
    typeof src.activeSkinId === 'string' && skins.some((s) => s.id === src.activeSkinId)
      ? src.activeSkinId
      : '';

  return {
    activeSkinId,
    background: {
      mode: validBgModes.has(bg.mode) ? bg.mode : 'none',
      preset: validPresets.has(bg.preset) ? bg.preset : 'aurora',
      imageUrl: sanitizeCssImageUrl(bg.imageUrl),
      dim: clampNum(bg.dim, 0, 92, DEFAULT_UI_STATE.background.dim),
      cardOpacity: clampNum(bg.cardOpacity, 20, 100, DEFAULT_UI_STATE.background.cardOpacity),
      blur: clampNum(bg.blur, 0, 28, DEFAULT_UI_STATE.background.blur),
    },
    themeVars: {
      accent: sanitizeHexColor(tv.accent, DEFAULT_UI_STATE.themeVars.accent),
      userBubble: sanitizeHexColor(tv.userBubble, DEFAULT_UI_STATE.themeVars.userBubble),
      fontSize: clampNum(tv.fontSize, 13, 19, DEFAULT_UI_STATE.themeVars.fontSize),
      radius: clampNum(tv.radius, 0, 26, DEFAULT_UI_STATE.themeVars.radius),
      fullWidth: Boolean(tv.fullWidth),
    },
    inlineCss: typeof src.inlineCss === 'string' ? src.inlineCss.slice(0, 200000) : '',
    skins,
    backgrounds,
  };
}

function buildHtmlSkinRescueSnippet(skinName) {
  const safeTitle = JSON.stringify(skinName || 'Custom HTML UI');
  return `
<script>
(function(){
  if (window.__pocketAgyRescueMounted) return;
  window.__pocketAgyRescueMounted = true;
  if (sessionStorage.getItem('pocket_agy_hide_rescue') === '1') return;
  function mount() {
    var host = document.createElement('div');
    host.id = 'pocket-agy-rescue-host';
    host.style.cssText = 'all:initial;position:fixed;right:10px;top:calc(8px + env(safe-area-inset-top, 0px));z-index:2147483647;pointer-events:auto;';
    var root = host.attachShadow ? host.attachShadow({ mode: 'open' }) : host;
    var wrap = document.createElement('div');
    wrap.style.cssText = 'font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;font-size:12px;display:flex;align-items:center;gap:4px;background:rgba(15,19,26,0.88);color:#e2e8f0;border:1px solid rgba(96,165,250,0.45);border-radius:999px;padding:4px 8px;box-shadow:0 4px 14px rgba(0,0,0,0.5);backdrop-filter:blur(8px);';
    var resetBtn = document.createElement('button');
    resetBtn.type = 'button';
    resetBtn.textContent = '↩ UI Gốc';
    resetBtn.title = 'Đang chạy: ' + ${safeTitle} + ' — Bấm để quay về giao diện mặc định';
    resetBtn.style.cssText = 'all:unset;cursor:pointer;color:#93c5fd;font-weight:600;padding:2px 5px;font-size:11.5px;';
    resetBtn.onclick = function() {
      fetch('/api/ui/activate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ skinId: '' })
      }).finally(function() {
        window.location.href = '/';
      });
    };
    var hideBtn = document.createElement('button');
    hideBtn.type = 'button';
    hideBtn.textContent = '✕';
    hideBtn.title = 'Ẩn nút này tạm thời (vào /?default=1 nếu muốn mở lại cài đặt gốc)';
    hideBtn.style.cssText = 'all:unset;cursor:pointer;color:#94a3b8;padding:1px 4px;font-size:11px;border-left:1px solid rgba(148,163,184,0.25);';
    hideBtn.onclick = function() {
      sessionStorage.setItem('pocket_agy_hide_rescue', '1');
      host.remove();
    };
    wrap.appendChild(resetBtn);
    wrap.appendChild(hideBtn);
    root.appendChild(wrap);
    (document.body || document.documentElement).appendChild(host);
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mount);
  } else {
    mount();
  }
})();
</script>`;
}

function acceptsGzip(req) {
  const hdr = req && req.headers && req.headers['accept-encoding'];
  return typeof hdr === 'string' && /\bgzip\b/i.test(hdr);
}

function readRawBody(req, maxBytes = MAX_BG_UPLOAD_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;

    req.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        reject(
          Object.assign(
            new Error(`Dung lượng file tải lên vượt quá giới hạn ${Math.round(maxBytes / 1024 / 1024)}MB.`),
            { statusCode: 413 }
          )
        );
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function createUiManager({ publicDir, dataDir, serverBootId, sendJson, readJsonBody }) {
  const bgDir = path.join(dataDir, 'backgrounds');
  const skinsDir = path.join(dataDir, 'skins');
  const uiStateFile = path.join(dataDir, 'ui-state.json');

  ensureDirSync(bgDir);
  ensureDirSync(skinsDir);

  let uiStateCache = null;
  let activeSkinCache = { skinId: '', mtimeMs: -1, bundle: null };
  let activeSkinHtmlCache = { skinId: '', mtimeMs: -1, skipRescue: false, rawBuf: null, gzipBuf: null };
  const publicAssetCache = new Map(); // filename -> { mtimeMs, size, etag, rawBuf, gzipBuf }

  function getUiState() {
    if (uiStateCache) return uiStateCache;
    try {
      if (fs.existsSync(uiStateFile)) {
        const raw = JSON.parse(fs.readFileSync(uiStateFile, 'utf8'));
        uiStateCache = normalizeUiState(raw);
        return uiStateCache;
      }
    } catch {
      // Fallback cấu hình mặc định
    }
    uiStateCache = normalizeUiState(DEFAULT_UI_STATE);
    return uiStateCache;
  }

  function saveUiState(nextState) {
    ensureDirSync(bgDir);
    ensureDirSync(skinsDir);
    const normalized = normalizeUiState(nextState);
    writeJsonAtomicSync(uiStateFile, normalized);
    uiStateCache = normalized;
    activeSkinCache = { skinId: '', mtimeMs: -1, bundle: null };
    activeSkinHtmlCache = { skinId: '', mtimeMs: -1, skipRescue: false, rawBuf: null, gzipBuf: null };
    return normalized;
  }

  function buildActiveSkinBundle(stateObj) {
    const result = {
      skinMeta: null,
      skinCss: '',
      skinJsonConfig: null,
    };
    if (!stateObj.activeSkinId) return result;
    const skin = stateObj.skins.find((s) => s.id === stateObj.activeSkinId);
    if (!skin) return result;

    result.skinMeta = skin;
    if (skin.type === 'html') {
      return result;
    }

    const skinPath = path.join(skinsDir, skin.filename);
    try {
      const st = fs.statSync(skinPath);
      if (
        activeSkinCache.bundle &&
        activeSkinCache.skinId === skin.id &&
        activeSkinCache.mtimeMs === st.mtimeMs
      ) {
        return activeSkinCache.bundle;
      }

      const rawContent = fs.readFileSync(skinPath, 'utf8');
      if (skin.type === 'css') {
        result.skinCss = rawContent;
      } else if (skin.type === 'json') {
        const parsed = JSON.parse(rawContent);
        if (parsed && typeof parsed === 'object') {
          result.skinJsonConfig = parsed;
          const varLines = [];
          if (parsed.vars && typeof parsed.vars === 'object') {
            for (const [k, v] of Object.entries(parsed.vars)) {
              if (/^--[a-zA-Z0-9_-]+$/.test(k) && typeof v === 'string' && !/[{};<>]/.test(v)) {
                varLines.push(`  ${k}: ${v};`);
              }
            }
          }
          const rootBlock = varLines.length ? `:root {\n${varLines.join('\n')}\n}\n` : '';
          const extraCss = typeof parsed.customCss === 'string' ? parsed.customCss : '';
          result.skinCss = rootBlock + extraCss;
        }
      }
      activeSkinCache = { skinId: skin.id, mtimeMs: st.mtimeMs, bundle: result };
    } catch {
      // ignore missing/corrupt skin file
    }
    return result;
  }

  function buildUiApiPayload() {
    const st = getUiState();
    const bundle = buildActiveSkinBundle(st);
    return {
      ...st,
      version: APP_VERSION,
      versionLabel: APP_VERSION_LABEL,
      activeSkinType: bundle.skinMeta ? bundle.skinMeta.type : '',
      activeSkinName: bundle.skinMeta ? bundle.skinMeta.name : '',
      activeSkinCss: bundle.skinCss,
      activeSkinJson: bundle.skinJsonConfig,
      serverBootId,
      serverPid: process.pid,
    };
  }

  /**
   * Đọc & cache tài nguyên tĩnh từ `public/` theo `(mtimeMs, size)` kèm nén sẵn Gzip & ETag.
   */
  function serveCachedPublicFile(req, res, filename, extraHeaders = {}) {
    const isLocaleJson = typeof filename === 'string' && /^locales\/(vi|en|zh|ja|es|ru)\.json$/.test(filename);
    if (
      !filename ||
      typeof filename !== 'string' ||
      filename.includes('..') ||
      filename.includes('\\') ||
      filename.includes('\0') ||
      (!isLocaleJson && path.basename(filename) !== filename)
    ) {
      sendJson(res, 400, { error: 'Tên tài nguyên không hợp lệ.' });
      return;
    }
    const ext = path.extname(filename).toLowerCase();
    const mime = PUBLIC_ASSET_MIMES[ext];
    if (!mime) {
      sendJson(res, 404, { error: 'Tài nguyên không được hỗ trợ.' });
      return;
    }

    const fullPath = path.join(publicDir, filename);
    if (!isPathInside(fullPath, publicDir)) {
      sendJson(res, 400, { error: 'Đường dẫn tài nguyên không hợp lệ.' });
      return;
    }

    fs.stat(fullPath, (statErr, stats) => {
      if (statErr || !stats.isFile()) {
        sendJson(res, 404, { error: `Không tìm thấy tài nguyên ${filename}.` });
        return;
      }

      const sendFromEntry = (entry) => {
        const ifNoneMatch = req.headers && req.headers['if-none-match'];
        if (ifNoneMatch && ifNoneMatch === entry.etag) {
          res.writeHead(304, {
            ETag: entry.etag,
            'Cache-Control': extraHeaders['Cache-Control'] || 'no-cache',
          });
          res.end();
          return;
        }

        const useGzip = Boolean(entry.gzipBuf && acceptsGzip(req));
        const bodyBuf = useGzip ? entry.gzipBuf : entry.rawBuf;
        const headers = {
          'Content-Type': mime,
          'Cache-Control': 'no-cache',
          'X-Content-Type-Options': 'nosniff',
          ETag: entry.etag,
          ...(entry.gzipBuf ? { Vary: 'Accept-Encoding' } : {}),
          ...extraHeaders,
          ...(useGzip ? { 'Content-Encoding': 'gzip' } : {}),
          'Content-Length': bodyBuf.length,
        };

        res.writeHead(200, headers);
        if (req.method === 'HEAD') {
          res.end();
          return;
        }
        res.end(bodyBuf);
      };

      const cached = publicAssetCache.get(filename);
      if (cached && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size) {
        sendFromEntry(cached);
        return;
      }

      fs.readFile(fullPath, (readErr, rawBuf) => {
        if (readErr) {
          sendJson(res, 404, { error: `Không thể đọc tài nguyên ${filename}.` });
          return;
        }
        const etag = `W/"${stats.size.toString(16)}-${Math.trunc(stats.mtimeMs).toString(16)}"`;
        let gzipBuf = null;
        if (COMPRESSIBLE_EXTS.has(ext) && rawBuf.length >= 512) {
          try {
            const compressed = zlib.gzipSync(rawBuf, { level: 6 });
            if (compressed.length < rawBuf.length) {
              gzipBuf = compressed;
            }
          } catch {
            gzipBuf = null;
          }
        }
        const entry = {
          mtimeMs: stats.mtimeMs,
          size: stats.size,
          etag,
          rawBuf,
          gzipBuf,
        };
        publicAssetCache.set(filename, entry);
        sendFromEntry(entry);
      });
    });
  }

  function preloadCoreAssets() {
    const coreFiles = [
      'index.html',
      'app.css',
      'features.css',
      'app.js',
      'i18n.js',
      'ui-customizer.js',
      'marked.min.js',
      'app-markdown.js',
      'app-thinking.js',
      'app-tabs.js',
      'app-orchestrator.js',
      'app-v125.js',
      'app-models-subagents.js',
      'app-stream.js',
      'app-btw.js',
      'app-pwa.js',
    ];
    for (const f of coreFiles) {
      const fullPath = path.join(publicDir, f);
      fs.stat(fullPath, (err, stats) => {
        if (err || !stats.isFile()) return;
        fs.readFile(fullPath, (rErr, rawBuf) => {
          if (rErr || !rawBuf) return;
          const ext = path.extname(f).toLowerCase();
          let gzipBuf = null;
          if (COMPRESSIBLE_EXTS.has(ext) && rawBuf.length >= 512) {
            try {
              const c = zlib.gzipSync(rawBuf, { level: 6 });
              if (c.length < rawBuf.length) gzipBuf = c;
            } catch {}
          }
          publicAssetCache.set(f, {
            mtimeMs: stats.mtimeMs,
            size: stats.size,
            etag: `W/"${stats.size.toString(16)}-${Math.trunc(stats.mtimeMs).toString(16)}"`,
            rawBuf,
            gzipBuf,
          });
        });
      });
    }
  }

  function handleServeIndex(req, res, urlObj) {
    const forceDefault =
      urlObj &&
      (urlObj.searchParams.get('default') === '1' || urlObj.searchParams.get('safe') === '1');
    const skipRescue = urlObj && urlObj.searchParams.get('norescue') === '1';

    const uiState = getUiState();
    if (!forceDefault && uiState.activeSkinId) {
      const activeSkin = uiState.skins.find((s) => s.id === uiState.activeSkinId);
      if (activeSkin && activeSkin.type === 'html') {
        const customHtmlPath = path.join(skinsDir, activeSkin.filename);
        if (fs.existsSync(customHtmlPath)) {
          const sendHtmlSkin = (rawBuf, gzipBuf) => {
            const useGzip = Boolean(gzipBuf && acceptsGzip(req));
            const outBuf = useGzip ? gzipBuf : rawBuf;
            res.writeHead(200, {
              'Content-Type': 'text/html; charset=utf-8',
              'Cache-Control': 'no-cache',
              Vary: 'Accept-Encoding',
              ...(useGzip ? { 'Content-Encoding': 'gzip' } : {}),
              'Content-Length': outBuf.length,
            });
            if (req.method === 'HEAD') {
              res.end();
              return;
            }
            res.end(outBuf);
          };

          fs.stat(customHtmlPath, (statErr, st) => {
            if (statErr || !st.isFile()) {
              serveCachedPublicFile(req, res, 'index.html');
              return;
            }
            if (
              activeSkinHtmlCache.rawBuf &&
              activeSkinHtmlCache.skinId === activeSkin.id &&
              activeSkinHtmlCache.mtimeMs === st.mtimeMs &&
              activeSkinHtmlCache.skipRescue === Boolean(skipRescue)
            ) {
              sendHtmlSkin(activeSkinHtmlCache.rawBuf, activeSkinHtmlCache.gzipBuf);
              return;
            }
            fs.readFile(customHtmlPath, 'utf8', (err, htmlText) => {
              if (err) {
                serveCachedPublicFile(req, res, 'index.html');
                return;
              }
              let finalHtml = htmlText;
              if (!skipRescue) {
                const snippet = buildHtmlSkinRescueSnippet(activeSkin.name);
                const bodyCloseIdx = finalHtml.toLowerCase().lastIndexOf('</body>');
                if (bodyCloseIdx !== -1) {
                  finalHtml = `${finalHtml.slice(0, bodyCloseIdx)}${snippet}\n${finalHtml.slice(bodyCloseIdx)}`;
                } else {
                  finalHtml += snippet;
                }
              }
              const rawBuf = Buffer.from(finalHtml, 'utf8');
              let gzipBuf = null;
              if (rawBuf.length >= 1024) {
                try {
                  const gz = zlib.gzipSync(rawBuf, { level: 6 });
                  if (gz.length < rawBuf.length) gzipBuf = gz;
                } catch {}
              }
              activeSkinHtmlCache = {
                skinId: activeSkin.id,
                mtimeMs: st.mtimeMs,
                skipRescue: Boolean(skipRescue),
                rawBuf,
                gzipBuf,
              };
              sendHtmlSkin(rawBuf, gzipBuf);
            });
          });
          return;
        }
      }
    }

    serveCachedPublicFile(req, res, 'index.html');
  }

  function handleServeUploadedBackground(req, res, pathname) {
    let rawName = '';
    try {
      rawName = decodeURIComponent(pathname.slice('/uploads/'.length));
    } catch {
      sendJson(res, 400, { error: 'Tên file không hợp lệ.' });
      return;
    }
    if (!rawName || path.basename(rawName) !== rawName || rawName.includes('..')) {
      sendJson(res, 400, { error: 'Tên file không hợp lệ.' });
      return;
    }
    const ext = path.extname(rawName).toLowerCase();
    const mime = EXT_TO_BG_MIME[ext];
    if (!mime) {
      sendJson(res, 404, { error: 'Định dạng file không được hỗ trợ.' });
      return;
    }
    const filePath = path.join(bgDir, rawName);
    fs.stat(filePath, (statErr, stats) => {
      if (statErr || !stats.isFile()) {
        sendJson(res, 404, { error: 'Không tìm thấy ảnh nền.' });
        return;
      }
      res.writeHead(200, {
        'Content-Type': mime,
        'Content-Length': stats.size,
        'Cache-Control': 'public, max-age=604800, immutable',
        'X-Content-Type-Options': 'nosniff',
      });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      const stream = fs.createReadStream(filePath);
      stream.on('error', () => {
        if (!res.writableEnded) res.end();
      });
      stream.pipe(res);
    });
  }

  function handleServeActiveCss(req, res, urlObj) {
    if (urlObj && urlObj.searchParams.get('safe') === '1') {
      res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('/* safe mode */');
      return;
    }
    const st = getUiState();
    const bundle = buildActiveSkinBundle(st);
    const combined = [bundle.skinCss || '', st.inlineCss || ''].filter(Boolean).join('\n\n');
    const buf = Buffer.from(combined, 'utf8');
    res.writeHead(200, {
      'Content-Type': 'text/css; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Length': buf.length,
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    res.end(buf);
  }

  async function handlePostUiConfig(req, res) {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      sendJson(res, err.statusCode || 400, { error: err.message });
      return;
    }

    const cur = getUiState();
    const next = {
      ...cur,
      background: body.background ? { ...cur.background, ...body.background } : cur.background,
      themeVars: body.themeVars ? { ...cur.themeVars, ...body.themeVars } : cur.themeVars,
      inlineCss: typeof body.inlineCss === 'string' ? body.inlineCss : cur.inlineCss,
      activeSkinId: typeof body.activeSkinId === 'string' ? body.activeSkinId : cur.activeSkinId,
    };

    if (body.resetDefault === true) {
      next.activeSkinId = '';
      next.background = { ...DEFAULT_UI_STATE.background };
      next.themeVars = { ...DEFAULT_UI_STATE.themeVars };
      next.inlineCss = '';
    }

    saveUiState(next);
    sendJson(res, 200, buildUiApiPayload());
  }

  async function handlePostUiBackground(req, res) {
    const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    const rawFilenameHeader = String(req.headers['x-filename'] || 'background.jpg');
    let originalName = 'background';
    try {
      originalName = decodeURIComponent(rawFilenameHeader).replace(/[^\w.\- ()\u00C0-\u1EF9]/g, '_');
    } catch {
      originalName = 'background';
    }

    const ext = BG_MIME_TO_EXT[contentType] || path.extname(originalName).toLowerCase();
    if (!EXT_TO_BG_MIME[ext]) {
      sendJson(res, 400, {
        error: 'Chỉ hỗ trợ ảnh JPG, PNG, WEBP, GIF hoặc AVIF.',
      });
      return;
    }

    let buf;
    try {
      buf = await readRawBody(req, MAX_BG_UPLOAD_BYTES);
    } catch (err) {
      sendJson(res, err.statusCode || 400, { error: err.message });
      return;
    }

    if (!buf || buf.length === 0) {
      sendJson(res, 400, { error: 'File ảnh tải lên bị trống.' });
      return;
    }

    ensureDirSync(bgDir);
    const id = `bg_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const filename = `${id}${ext}`;
    const fullPath = path.join(bgDir, filename);

    try {
      await fs.promises.writeFile(fullPath, buf);
    } catch (err) {
      sendJson(res, 500, { error: `Không thể lưu ảnh trên server: ${err.message}` });
      return;
    }

    const cur = getUiState();
    const bgItem = {
      id,
      name: originalName.slice(0, 100),
      url: `/uploads/${filename}`,
      filename,
      size: buf.length,
      createdAt: new Date().toISOString(),
    };

    const next = {
      ...cur,
      backgrounds: [bgItem, ...cur.backgrounds],
      background: {
        ...cur.background,
        mode: 'image',
        imageUrl: bgItem.url,
      },
    };

    saveUiState(next);
    sendJson(res, 200, buildUiApiPayload());
  }

  function handleDeleteUiBackground(urlObj, res) {
    const id = urlObj.searchParams.get('id') || '';
    const cur = getUiState();
    const found = cur.backgrounds.find((b) => b.id === id);
    if (!found) {
      sendJson(res, 404, { error: 'Không tìm thấy ảnh nền cần xóa.' });
      return;
    }

    const filePath = path.join(bgDir, found.filename);
    fs.promises.unlink(filePath).catch(() => {});

    const remaining = cur.backgrounds.filter((b) => b.id !== id);
    const isCurrent = cur.background.mode === 'image' && cur.background.imageUrl === found.url;
    const next = {
      ...cur,
      backgrounds: remaining,
      background: isCurrent
        ? {
            ...cur.background,
            mode: remaining.length > 0 ? 'image' : 'none',
            imageUrl: remaining.length > 0 ? remaining[0].url : '',
          }
        : cur.background,
    };

    saveUiState(next);
    sendJson(res, 200, buildUiApiPayload());
  }

  async function handlePostUiSkin(req, res) {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      sendJson(res, err.statusCode || 400, { error: err.message });
      return;
    }

    const rawName = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : 'custom-ui.css';
    const content = typeof body.content === 'string' ? body.content : '';
    const updateId = typeof body.id === 'string' ? body.id.trim() : '';
    const activate = body.activate !== false;

    if (!content.trim()) {
      sendJson(res, 400, { error: 'Nội dung file code giao diện không được để trống.' });
      return;
    }

    let ext = path.extname(rawName).toLowerCase();
    if (!['.css', '.html', '.htm', '.json'].includes(ext)) {
      const trimmed = content.trim();
      if (/^<!doctype html|^<html/i.test(trimmed)) {
        ext = '.html';
      } else if (trimmed.startsWith('{')) {
        ext = '.json';
      } else {
        ext = '.css';
      }
    }
    if (ext === '.htm') ext = '.html';
    const skinType = ext.slice(1);

    if (skinType === 'json') {
      try {
        JSON.parse(content);
      } catch (jsonErr) {
        sendJson(res, 400, { error: `File JSON không hợp lệ: ${jsonErr.message}` });
        return;
      }
    }

    ensureDirSync(skinsDir);
    const cur = getUiState();
    const existing = updateId ? cur.skins.find((s) => s.id === updateId) : null;

    const id = existing ? existing.id : `skin_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const filename = `${id}.${skinType}`;
    const fullPath = path.join(skinsDir, filename);

    if (existing && existing.filename !== filename) {
      fs.promises.unlink(path.join(skinsDir, existing.filename)).catch(() => {});
    }

    const byteSize = Buffer.byteLength(content, 'utf8');
    try {
      fs.writeFileSync(fullPath, content, 'utf8');
    } catch (err) {
      sendJson(res, 500, { error: `Không thể lưu file giao diện: ${err.message}` });
      return;
    }

    const displayName =
      rawName.endsWith(`.${skinType}`) || (skinType === 'html' && rawName.endsWith('.htm'))
        ? rawName.slice(0, 100)
        : `${rawName.slice(0, 90)}.${skinType}`;

    const skinItem = {
      id,
      name: displayName,
      type: skinType,
      filename,
      size: byteSize,
      createdAt: new Date().toISOString(),
    };

    const nextSkins = existing
      ? cur.skins.map((s) => (s.id === id ? skinItem : s))
      : [skinItem, ...cur.skins];

    saveUiState({
      ...cur,
      skins: nextSkins,
      activeSkinId: activate ? id : cur.activeSkinId,
    });

    sendJson(res, 200, {
      ...buildUiApiPayload(),
      savedSkin: skinItem,
    });
  }

  function handleGetUiSkinContent(urlObj, res) {
    const id = urlObj.searchParams.get('id') || '';
    const cur = getUiState();
    const found = cur.skins.find((s) => s.id === id);
    if (!found) {
      sendJson(res, 404, { error: 'Không tìm thấy file giao diện yêu cầu.' });
      return;
    }
    const fullPath = path.join(skinsDir, found.filename);
    fs.readFile(fullPath, 'utf8', (err, content) => {
      if (err) {
        sendJson(res, 500, { error: `Không thể đọc file giao diện: ${err.message}` });
        return;
      }
      sendJson(res, 200, { skin: found, content });
    });
  }

  async function handlePostUiActivate(req, res) {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      sendJson(res, err.statusCode || 400, { error: err.message });
      return;
    }

    const targetId = typeof body.skinId === 'string' ? body.skinId.trim() : '';
    const cur = getUiState();
    if (targetId && !cur.skins.some((s) => s.id === targetId)) {
      sendJson(res, 404, { error: 'Không tìm thấy bản giao diện cần kích hoạt.' });
      return;
    }

    saveUiState({
      ...cur,
      activeSkinId: targetId,
    });

    sendJson(res, 200, buildUiApiPayload());
  }

  function handleDeleteUiSkin(urlObj, res) {
    const id = urlObj.searchParams.get('id') || '';
    const cur = getUiState();
    const found = cur.skins.find((s) => s.id === id);
    if (!found) {
      sendJson(res, 404, { error: 'Không tìm thấy bản giao diện cần xóa.' });
      return;
    }

    fs.promises.unlink(path.join(skinsDir, found.filename)).catch(() => {});

    saveUiState({
      ...cur,
      skins: cur.skins.filter((s) => s.id !== id),
      activeSkinId: cur.activeSkinId === id ? '' : cur.activeSkinId,
    });
    sendJson(res, 200, buildUiApiPayload());
  }

  function handleResetDefaultSkinRedirect(res) {
    const cur = getUiState();
    saveUiState({ ...cur, activeSkinId: '' });
    res.writeHead(302, { Location: '/' });
    res.end();
  }

  return {
    acceptsGzip,
    preloadCoreAssets,
    serveCachedPublicFile,
    buildUiApiPayload,
    handleServeIndex,
    handleServeUploadedBackground,
    handleServeActiveCss,
    handlePostUiConfig,
    handlePostUiBackground,
    handleDeleteUiBackground,
    handleGetUiSkinContent,
    handlePostUiSkin,
    handlePostUiActivate,
    handleDeleteUiSkin,
    handleResetDefaultSkinRedirect,
  };
}

module.exports = {
  PUBLIC_ASSET_MIMES,
  acceptsGzip,
  createUiManager,
};
