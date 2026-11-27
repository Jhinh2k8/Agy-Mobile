'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { StringDecoder } = require('node:string_decoder');

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const PUBLIC_INDEX = path.join(PUBLIC_DIR, 'index.html');
const PUBLIC_MARKED = path.join(PUBLIC_DIR, 'marked.min.js');
const DATA_DIR = process.env.POCKET_AGY_DATA_DIR || path.join(__dirname, 'data');
const BG_DIR = path.join(DATA_DIR, 'backgrounds');
const SKINS_DIR = path.join(DATA_DIR, 'skins');
const UI_STATE_FILE = path.join(DATA_DIR, 'ui-state.json');
const AGY_BIN_PATH = '/root/.local/bin/agy';
const LOCAL_BIN_DIR = '/root/.local/bin';

// Biểu thức lọc mã màu ANSI và ký tự điều khiển terminal từ CLI
const ANSI_REGEX = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;

const VALID_MODES = new Set(['plan', 'accept-edits', 'auto']);
const VALID_EFFORTS = new Set(['Default', 'low', 'medium', 'high', 'xhigh', 'max']);
const MAX_BODY_BYTES = 5 * 1024 * 1024; // 5MB cho JSON & code UI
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
const MAX_INLINE_PROMPT_BYTES = 100 * 1024; // 100KB (dưới ngưỡng MAX_ARG_STRLEN 128KB của Linux)
const WORKER_IDLE_TIMEOUT_MS = 30 * 60 * 1000; // Tự giải phóng worker nhàn rỗi sau 30 phút

// Cache RAM cho danh sách models và thư viện marked.min.js cục bộ
let modelsCache = null;
let modelsInFlight = null;
let markedJsCache = null;

// Quản lý tiến trình persistent worker và tiến trình fallback (-p)
let persistentWorker = null;
let activeFallbackJob = null;
let chatSetupInProgress = false;

/**
 * Xác định đường dẫn thực thi của agy (ưu tiên /root/.local/bin/agy, fallback về agy)
 */
function resolveAgyBin() {
  try {
    fs.accessSync(AGY_BIN_PATH, fs.constants.X_OK);
    return AGY_BIN_PATH;
  } catch {
    return 'agy';
  }
}

/**
 * Đảm bảo /root/.local/bin luôn nằm trong PATH để tránh lỗi ENOENT trong non-interactive shell
 */
function buildChildEnv() {
  const defaultPath = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
  const currentPath = process.env.PATH || defaultPath;
  const segments = currentPath.split(':').filter(Boolean);
  if (!segments.includes(LOCAL_BIN_DIR)) {
    segments.unshift(LOCAL_BIN_DIR);
  }
  return {
    ...process.env,
    PATH: segments.join(':'),
    NO_COLOR: '1',
  };
}

/**
 * Trả phản hồi JSON gọn nhẹ
 */
function sendJson(res, statusCode, payload) {
  if (res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body, 'utf8'),
  });
  res.end(body);
}

/**
 * Đọc JSON body từ request POST
 */
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;

    req.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Dữ liệu gửi lên vượt quá giới hạn 5MB.'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(Object.assign(new Error('JSON đầu vào không hợp lệ.'), { statusCode: 400 }));
      }
    });

    req.on('error', (err) => reject(err));
  });
}

/**
 * Kiểm tra xem có lượt chat nào đang chạy hay không
 */
function isTurnBusy() {
  return Boolean(
    chatSetupInProgress ||
    activeFallbackJob ||
    (persistentWorker && persistentWorker.currentTurn)
  );
}

/**
 * Chấm dứt tiến trình con bằng SIGTERM và ép SIGKILL sau 2 giây nếu chưa thoát
 */
function terminateChildProcess(child, existingKillTimer = null) {
  if (!child) return null;
  let killTimer = existingKillTimer;

  try {
    if (child.stdin && !child.stdin.destroyed) {
      child.stdin.end();
    }
  } catch {
    // ignore
  }

  if (child.exitCode === null && child.signalCode === null) {
    try {
      child.kill('SIGTERM');
    } catch {
      // Tiến trình có thể vừa kết thúc
    }

    if (!killTimer) {
      killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill('SIGKILL');
          } catch {
            // Bỏ qua nếu đã thoát
          }
        }
      }, 2000);
      killTimer.unref();
    }
  }

  return killTimer;
}

/**
 * Hủy persistent worker hiện tại (dùng khi đổi cấu hình, Phiên mới, Dừng, hoặc lỗi)
 */
function destroyPersistentWorker(reason = 'reset') {
  if (!persistentWorker) return false;
  const worker = persistentWorker;
  persistentWorker = null;

  if (worker.idleTimer) {
    clearTimeout(worker.idleTimer);
    worker.idleTimer = null;
  }

  if (worker.currentTurn) {
    if (reason === 'user_stop') {
      worker.currentTurn.stoppedByUser = true;
    } else if (reason === 'client_disconnect') {
      worker.currentTurn.clientDisconnected = true;
    }
  }

  worker.killTimer = terminateChildProcess(worker.child, worker.killTimer);
  return true;
}

/**
 * Dừng tiến trình fallback one-shot (nếu đang chạy)
 */
function stopFallbackJob(reason = 'stop') {
  if (!activeFallbackJob) return false;
  const job = activeFallbackJob;
  if (reason === 'user_stop') {
    job.stoppedByUser = true;
  } else if (reason === 'client_disconnect') {
    job.clientDisconnected = true;
  }
  job.killTimer = terminateChildProcess(job.child, job.killTimer);
  return true;
}

/**
 * Dừng mọi tác vụ đang hoạt động hoặc worker nền theo yêu cầu (Stop / Shutdown / Reset)
 */
function stopActiveExecution(reason = 'stop') {
  const hadActiveTurn = Boolean((persistentWorker && persistentWorker.currentTurn) || activeFallbackJob);
  const killedWorker = destroyPersistentWorker(reason);
  const killedFallback = stopFallbackJob(reason);
  return {
    stoppedTurn: hadActiveTurn,
    terminatedProcess: killedWorker || killedFallback,
  };
}

/**
 * Đặt lại bộ hẹn giờ tự giải phóng khi persistent worker nhàn rỗi lâu
 */
function refreshWorkerIdleTimer(worker) {
  if (!worker) return;
  if (worker.idleTimer) {
    clearTimeout(worker.idleTimer);
  }
  worker.idleTimer = setTimeout(() => {
    if (persistentWorker === worker && !worker.currentTurn) {
      destroyPersistentWorker('idle_timeout');
    }
  }, WORKER_IDLE_TIMEOUT_MS);
  worker.idleTimer.unref();
}

/**
 * Chạy `agy models`, lọc mã ANSI/spinner và tách thành mảng { id, label }
 */
function fetchModelsFromCli() {
  if (modelsInFlight) return modelsInFlight;

  modelsInFlight = new Promise((resolve, reject) => {
    const child = spawn(resolveAgyBin(), ['models'], {
      env: buildChildEnv(),
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const timeout = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }, 25000);
    timeout.unref();

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');

    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });

    child.on('error', (err) => {
      clearTimeout(timeout);
      modelsInFlight = null;
      reject(err);
    });

    child.on('close', (code) => {
      clearTimeout(timeout);
      modelsInFlight = null;

      if (timedOut) {
        reject(new Error('Quá thời gian chờ khi lấy danh sách model từ agy.'));
        return;
      }

      if (code !== 0 && !stdout.trim()) {
        const cleanErr = stderr.replace(ANSI_REGEX, '').trim();
        reject(new Error(cleanErr || `Lệnh agy models thoát với mã ${code}.`));
        return;
      }

      const parsedModels = [{ id: 'Auto', label: 'Auto (Mặc định)' }];
      const seen = new Set(['Auto']);

      const lines = stdout.split('\n');
      for (const rawLine of lines) {
        const withoutAnsi = rawLine.replace(ANSI_REGEX, '');
        const lastSegment = withoutAnsi.includes('\r')
          ? withoutAnsi.split('\r').pop()
          : withoutAnsi;
        const line = lastSegment.trim();

        if (!line) continue;
        if (/^fetching available models/i.test(line)) continue;
        if (/^(id|model)\s+(name|label)/i.test(line)) continue;
        if (/^[-=]{3,}$/.test(line)) continue;

        const match = line.match(/^(\S+)\s+(.+)$/);
        const id = match ? match[1].trim() : line;
        const label = match ? match[2].trim() : line;

        if (id && !seen.has(id)) {
          seen.add(id);
          parsedModels.push({ id, label: `${label} · ${id}` === `${id} · ${id}` ? id : label });
        }
      }

      modelsCache = parsedModels;
      resolve(parsedModels);
    });
  });

  return modelsInFlight;
}

/**
 * Nạp sẵn public/marked.min.js vào RAM để phục vụ dưới 1ms
 */
function preloadMarkedJs() {
  fs.readFile(PUBLIC_MARKED, (err, buf) => {
    if (!err && buf && buf.length > 0) {
      markedJsCache = buf;
    }
  });
}

/**
 * Đọc raw binary Buffer từ request POST (dùng cho upload ảnh nền lên tới 25MB)
 */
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
    req.on('error', (err) => reject(err));
  });
}

// ===== QUẢN LÝ CUSTOM BACKGROUND & CUSTOM UI TRÊN SERVER =====
const DEFAULT_UI_STATE = {
  activeSkinId: '',
  background: {
    mode: 'none', // 'none' | 'preset' | 'image' | 'url'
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

let uiStateCache = null;

function ensureUiDirs() {
  fs.mkdirSync(BG_DIR, { recursive: true });
  fs.mkdirSync(SKINS_DIR, { recursive: true });
}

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

  const activeSkinId = typeof src.activeSkinId === 'string' && skins.some((s) => s.id === src.activeSkinId)
    ? src.activeSkinId
    : '';

  return {
    activeSkinId,
    background: {
      mode: validBgModes.has(bg.mode) ? bg.mode : 'none',
      preset: validPresets.has(bg.preset) ? bg.preset : 'aurora',
      imageUrl: typeof bg.imageUrl === 'string' ? bg.imageUrl.trim().slice(0, 2000) : '',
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

function getUiState() {
  if (uiStateCache) return uiStateCache;
  ensureUiDirs();
  try {
    if (fs.existsSync(UI_STATE_FILE)) {
      const raw = JSON.parse(fs.readFileSync(UI_STATE_FILE, 'utf8'));
      uiStateCache = normalizeUiState(raw);
      return uiStateCache;
    }
  } catch {
    // Fallback về cấu hình mặc định nếu file JSON lỗi
  }
  uiStateCache = normalizeUiState(DEFAULT_UI_STATE);
  return uiStateCache;
}

function saveUiState(nextState) {
  ensureUiDirs();
  const normalized = normalizeUiState(nextState);
  const tmpFile = `${UI_STATE_FILE}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpFile, JSON.stringify(normalized, null, 2), 'utf8');
  fs.renameSync(tmpFile, UI_STATE_FILE);
  uiStateCache = normalized;
  return normalized;
}

/**
 * Biên dịch nội dung skin đang bật (.css hoặc .json) thành chuỗi CSS để áp dụng tức thì
 */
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

  const skinPath = path.join(SKINS_DIR, skin.filename);
  try {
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
    activeSkinType: bundle.skinMeta ? bundle.skinMeta.type : '',
    activeSkinName: bundle.skinMeta ? bundle.skinMeta.name : '',
    activeSkinCss: bundle.skinCss,
    activeSkinJson: bundle.skinJsonConfig,
  };
}

/**
 * Đoạn mã phao cứu hộ dùng Shadow DOM cô lập 100% với CSS bên ngoài khi chạy giao diện .html tùy chỉnh
 */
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

/**
 * Phục vụ trang giao diện chính:
 * - Nếu có ?default=1 hoặc ?safe=1 -> luôn phục vụ public/index.html gốc
 * - Nếu đang kích hoạt file .html Custom UI -> phục vụ file .html đó kèm nút cứu hộ Shadow DOM
 */
function handleServeIndex(req, res, urlObj) {
  const forceDefault =
    urlObj &&
    (urlObj.searchParams.get('default') === '1' || urlObj.searchParams.get('safe') === '1');
  const skipRescue = urlObj && urlObj.searchParams.get('norescue') === '1';

  const uiState = getUiState();
  if (!forceDefault && uiState.activeSkinId) {
    const activeSkin = uiState.skins.find((s) => s.id === uiState.activeSkinId);
    if (activeSkin && activeSkin.type === 'html') {
      const customHtmlPath = path.join(SKINS_DIR, activeSkin.filename);
      if (fs.existsSync(customHtmlPath)) {
        fs.readFile(customHtmlPath, 'utf8', (err, htmlText) => {
          if (err) {
            serveDefaultIndexFile(req, res);
            return;
          }
          let finalHtml = htmlText;
          if (!skipRescue) {
            const snippet = buildHtmlSkinRescueSnippet(activeSkin.name);
            if (/<\/body>/i.test(finalHtml)) {
              finalHtml = finalHtml.replace(/<\/body>/i, `${snippet}\n</body>`);
            } else {
              finalHtml += snippet;
            }
          }
          const buf = Buffer.from(finalHtml, 'utf8');
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-cache',
            'Content-Length': buf.length,
          });
          if (req.method === 'HEAD') {
            res.end();
            return;
          }
          res.end(buf);
        });
        return;
      }
    }
  }

  serveDefaultIndexFile(req, res);
}

function serveDefaultIndexFile(req, res) {
  fs.readFile(PUBLIC_INDEX, (err, content) => {
    if (err) {
      sendJson(res, 500, { error: 'Không tìm thấy file public/index.html.' });
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-cache',
      'Content-Length': content.length,
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    res.end(content);
  });
}

/**
 * Phục vụ ảnh nền đã upload tại GET /uploads/<filename>
 */
function handleServeUploadedBackground(req, res, pathname) {
  const rawName = decodeURIComponent(pathname.slice('/uploads/'.length));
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
  const filePath = path.join(BG_DIR, rawName);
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

/**
 * GET /api/ui/active.css -> Xuất stylesheet tổng hợp từ skin CSS/JSON đang bật + inlineCss
 */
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

/**
 * POST /api/ui/config -> Cập nhật cấu hình hình nền, màu sắc, cỡ chữ, inlineCss
 */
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

/**
 * POST /api/ui/background -> Upload binary ảnh/GIF trực tiếp lên server
 */
async function handlePostUiBackground(req, res) {
  const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  const rawFilenameHeader = String(req.headers['x-filename'] || 'background.jpg');
  let originalName = 'background';
  try {
    originalName = decodeURIComponent(rawFilenameHeader).replace(/[^\w.\- ()\u00C0-\u1EF9]/g, '_');
  } catch {
    originalName = 'background';
  }

  let ext = BG_MIME_TO_EXT[contentType] || path.extname(originalName).toLowerCase();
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

  ensureUiDirs();
  const id = `bg_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const filename = `${id}${ext}`;
  const fullPath = path.join(BG_DIR, filename);

  try {
    fs.writeFileSync(fullPath, buf);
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

/**
 * DELETE /api/ui/background?id=...
 */
function handleDeleteUiBackground(urlObj, res) {
  const id = urlObj.searchParams.get('id') || '';
  const cur = getUiState();
  const found = cur.backgrounds.find((b) => b.id === id);
  if (!found) {
    sendJson(res, 404, { error: 'Không tìm thấy ảnh nền cần xóa.' });
    return;
  }

  const filePath = path.join(BG_DIR, found.filename);
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    // ignore
  }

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

/**
 * POST /api/ui/skin -> Upload hoặc cập nhật file code giao diện (.css, .html, .json)
 */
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
  const skinType = ext.slice(1); // 'css' | 'html' | 'json'

  if (skinType === 'json') {
    try {
      JSON.parse(content);
    } catch (jsonErr) {
      sendJson(res, 400, { error: `File JSON không hợp lệ: ${jsonErr.message}` });
      return;
    }
  }

  ensureUiDirs();
  const cur = getUiState();
  let existing = updateId ? cur.skins.find((s) => s.id === updateId) : null;

  const id = existing ? existing.id : `skin_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const filename = `${id}.${skinType}`;
  const fullPath = path.join(SKINS_DIR, filename);

  if (existing && existing.filename !== filename) {
    try {
      const oldPath = path.join(SKINS_DIR, existing.filename);
      if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath);
    } catch {
      // ignore
    }
  }

  const byteSize = Buffer.byteLength(content, 'utf8');
  try {
    fs.writeFileSync(fullPath, content, 'utf8');
  } catch (err) {
    sendJson(res, 500, { error: `Không thể lưu file giao diện: ${err.message}` });
    return;
  }

  const displayName = rawName.endsWith(`.${skinType}`) || (skinType === 'html' && rawName.endsWith('.htm'))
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

  const next = {
    ...cur,
    skins: nextSkins,
    activeSkinId: activate ? id : cur.activeSkinId,
  };

  saveUiState(next);
  sendJson(res, 200, {
    ...buildUiApiPayload(),
    savedSkin: skinItem,
  });
}

/**
 * GET /api/ui/skin?id=... -> Xem hoặc tải lại nội dung file code UI đã lưu
 */
function handleGetUiSkinContent(urlObj, res) {
  const id = urlObj.searchParams.get('id') || '';
  const cur = getUiState();
  const found = cur.skins.find((s) => s.id === id);
  if (!found) {
    sendJson(res, 404, { error: 'Không tìm thấy file giao diện yêu cầu.' });
    return;
  }
  const fullPath = path.join(SKINS_DIR, found.filename);
  try {
    const content = fs.readFileSync(fullPath, 'utf8');
    sendJson(res, 200, { skin: found, content });
  } catch (err) {
    sendJson(res, 500, { error: `Không thể đọc file giao diện: ${err.message}` });
  }
}

/**
 * POST /api/ui/activate -> Kích hoạt một bản UI hoặc truyền { skinId: "" } để quay về mặc định
 */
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

/**
 * DELETE /api/ui/skin?id=... -> Xóa file giao diện khỏi server
 */
function handleDeleteUiSkin(urlObj, res) {
  const id = urlObj.searchParams.get('id') || '';
  const cur = getUiState();
  const found = cur.skins.find((s) => s.id === id);
  if (!found) {
    sendJson(res, 404, { error: 'Không tìm thấy bản giao diện cần xóa.' });
    return;
  }

  try {
    const fullPath = path.join(SKINS_DIR, found.filename);
    if (fs.existsSync(fullPath)) fs.unlinkSync(fullPath);
  } catch {
    // ignore
  }

  const next = {
    ...cur,
    skins: cur.skins.filter((s) => s.id !== id),
    activeSkinId: cur.activeSkinId === id ? '' : cur.activeSkinId,
  };

  saveUiState(next);
  sendJson(res, 200, buildUiApiPayload());
}

/**
 * Phục vụ thư viện Markdown cục bộ public/marked.min.js với Cache-Control 1 ngày
 */
function handleServeMarked(req, res) {
  const sendBuffer = (buf) => {
    res.writeHead(200, {
      'Content-Type': 'application/javascript; charset=utf-8',
      'Cache-Control': 'public, max-age=86400',
      'Content-Length': buf.length,
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    res.end(buf);
  };

  if (markedJsCache) {
    sendBuffer(markedJsCache);
    return;
  }

  fs.readFile(PUBLIC_MARKED, (err, content) => {
    if (err) {
      sendJson(res, 404, { error: 'Không tìm thấy file public/marked.min.js.' });
      return;
    }
    markedJsCache = content;
    sendBuffer(content);
  });
}

/**
 * GET /api/models(?refresh=1)
 */
async function handleGetModels(urlObj, res) {
  const forceRefresh = urlObj.searchParams.get('refresh') === '1';
  if (modelsCache && !forceRefresh) {
    sendJson(res, 200, { models: modelsCache, cached: true });
    return;
  }

  try {
    const models = await fetchModelsFromCli();
    sendJson(res, 200, { models, cached: false });
  } catch (err) {
    sendJson(res, 500, {
      error: err.message || 'Không thể tải danh sách models.',
      models: modelsCache || [{ id: 'Auto', label: 'Auto (Mặc định)' }],
    });
  }
}

/**
 * Khởi tạo một tiến trình agy persistent worker dùng --input-format stream-json --output-format stream-json
 */
function createPersistentWorker({ cwd, model, mode, effort, sessionId }) {
  const args = [
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--mode', mode,
  ];

  if (model && model !== 'Auto') {
    args.push('--model', model);
  }
  if (effort && effort !== 'Default') {
    args.push('--effort', effort);
  }
  if (sessionId) {
    args.push('--resume', sessionId);
  }

  const child = spawn(resolveAgyBin(), args, {
    cwd,
    env: buildChildEnv(),
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const worker = {
    child,
    cwd,
    model,
    mode,
    effort,
    sessionId: sessionId || '',
    initInfo: null,
    currentTurn: null,
    idleTimer: null,
    killTimer: null,
    stdoutBuffer: '',
    stderrBuffer: '',
    stdoutDecoder: new StringDecoder('utf8'),
    stderrDecoder: new StringDecoder('utf8'),
  };

  child.stdin.on('error', () => {
    // Tránh unhandled EPIPE nếu tiến trình con thoát sớm
  });

  const handleStdoutLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    let parsed = null;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      if (worker.currentTurn) {
        worker.currentTurn.onRaw(trimmed.replace(ANSI_REGEX, ''));
      }
      return;
    }

    if (parsed && typeof parsed === 'object') {
      const cid =
        parsed.conversation_id ||
        (parsed.step_update && parsed.step_update.conversation_id) ||
        (parsed.result && parsed.result.conversation_id);
      if (typeof cid === 'string' && cid.trim()) {
        worker.sessionId = cid.trim();
      }
      if (parsed.event === 'init' && parsed.init) {
        worker.initInfo = parsed.init;
      }
    }

    if (worker.currentTurn) {
      worker.currentTurn.onAgyEvent(parsed);
    }
  };

  const handleStderrLine = (line) => {
    const cleaned = line.replace(ANSI_REGEX, '').split('\r').pop().trim();
    if (!cleaned) return;
    if (worker.currentTurn) {
      worker.currentTurn.onStderr(cleaned);
    }
  };

  child.stdout.on('data', (chunk) => {
    worker.stdoutBuffer += worker.stdoutDecoder.write(chunk);
    let newlineIndex;
    while ((newlineIndex = worker.stdoutBuffer.indexOf('\n')) !== -1) {
      const line = worker.stdoutBuffer.slice(0, newlineIndex);
      worker.stdoutBuffer = worker.stdoutBuffer.slice(newlineIndex + 1);
      handleStdoutLine(line);
    }
  });

  child.stderr.on('data', (chunk) => {
    worker.stderrBuffer += worker.stderrDecoder.write(chunk);
    let newlineIndex;
    while ((newlineIndex = worker.stderrBuffer.indexOf('\n')) !== -1) {
      const line = worker.stderrBuffer.slice(0, newlineIndex);
      worker.stderrBuffer = worker.stderrBuffer.slice(newlineIndex + 1);
      handleStderrLine(line);
    }
  });

  let finalized = false;
  const finalizeWorkerExit = (code, signal, procErr) => {
    if (finalized) return;
    finalized = true;

    const restOut = worker.stdoutBuffer + worker.stdoutDecoder.end();
    worker.stdoutBuffer = '';
    if (restOut.trim()) {
      for (const ln of restOut.split('\n')) {
        handleStdoutLine(ln);
      }
    }

    const restErr = worker.stderrBuffer + worker.stderrDecoder.end();
    worker.stderrBuffer = '';
    if (restErr.trim()) {
      for (const ln of restErr.split('\n')) {
        handleStderrLine(ln);
      }
    }

    if (worker.idleTimer) {
      clearTimeout(worker.idleTimer);
      worker.idleTimer = null;
    }
    if (worker.killTimer) {
      clearTimeout(worker.killTimer);
      worker.killTimer = null;
    }
    if (persistentWorker === worker) {
      persistentWorker = null;
    }

    if (worker.currentTurn) {
      const turn = worker.currentTurn;
      worker.currentTurn = null;
      turn.onWorkerClosed(code, signal, procErr);
    }
  };

  child.on('error', (err) => {
    finalizeWorkerExit(null, null, err);
  });

  child.on('close', (code, signal) => {
    finalizeWorkerExit(code, signal, null);
  });

  return worker;
}

/**
 * Kiểm tra persistentWorker hiện tại có khớp cấu hình & phiên để tái sử dụng hay không
 */
function canReusePersistentWorker(worker, { cwd, model, mode, effort, sessionId }) {
  if (!worker || worker.currentTurn) return false;
  const { child } = worker;
  if (!child || child.exitCode !== null || child.signalCode !== null) return false;
  if (!child.stdin || child.stdin.destroyed || !child.stdin.writable) return false;
  if (!sessionId || !worker.sessionId || worker.sessionId !== sessionId) return false;

  return (
    worker.cwd === cwd &&
    worker.model === model &&
    worker.mode === mode &&
    worker.effort === effort
  );
}

/**
 * Chế độ Fallback: chạy tiến trình one-shot `agy -p=<prompt> [--resume <id>] --output-format stream-json`
 */
function runFallbackOneShotTurn({
  rawPrompt,
  targetCwd,
  mode,
  model,
  effort,
  sessionId,
  res,
  sendSse,
  heartbeat,
}) {
  const useStdinForPrompt = Buffer.byteLength(rawPrompt, 'utf8') > MAX_INLINE_PROMPT_BYTES;
  const args = [];

  if (useStdinForPrompt) {
    args.push('--input-format', 'text');
  } else {
    args.push(`-p=${rawPrompt}`);
  }

  args.push('--output-format', 'stream-json');
  args.push('--mode', mode);

  if (model && model !== 'Auto') {
    args.push('--model', model);
  }
  if (effort && effort !== 'Default') {
    args.push('--effort', effort);
  }
  if (sessionId) {
    args.push('--resume', sessionId);
  }

  let child;
  try {
    child = spawn(resolveAgyBin(), args, {
      cwd: targetCwd,
      env: buildChildEnv(),
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (err) {
    clearInterval(heartbeat);
    sendSse({ type: 'error', error: `Không thể khởi chạy agy (fallback): ${err.message}` });
    if (!res.writableEnded) res.end();
    return;
  }

  const job = {
    child,
    stoppedByUser: false,
    clientDisconnected: false,
    completed: false,
    killTimer: null,
  };
  activeFallbackJob = job;

  child.stdin.on('error', () => {});
  if (useStdinForPrompt) {
    child.stdin.end(rawPrompt, 'utf8');
  } else {
    child.stdin.end();
  }

  const stdoutDecoder = new StringDecoder('utf8');
  const stderrDecoder = new StringDecoder('utf8');
  let stdoutBuffer = '';
  let stderrBuffer = '';

  const processStdoutLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const parsed = JSON.parse(trimmed);
      if (
        job.stoppedByUser &&
        parsed &&
        parsed.event === 'result' &&
        parsed.result &&
        (parsed.result.finished_reason === 'interrupted' || /context canceled/i.test(parsed.result.error || ''))
      ) {
        return;
      }
      sendSse({ type: 'agy', data: parsed });
    } catch {
      sendSse({ type: 'raw', text: trimmed.replace(ANSI_REGEX, '') });
    }
  };

  const processStderrLine = (line) => {
    const cleaned = line.replace(ANSI_REGEX, '').split('\r').pop().trim();
    if (!cleaned) return;
    if (job.stoppedByUser && /context canceled/i.test(cleaned)) return;
    sendSse({ type: 'stderr', text: cleaned });
  };

  child.stdout.on('data', (chunk) => {
    stdoutBuffer += stdoutDecoder.write(chunk);
    let newlineIndex;
    while ((newlineIndex = stdoutBuffer.indexOf('\n')) !== -1) {
      const line = stdoutBuffer.slice(0, newlineIndex);
      stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
      processStdoutLine(line);
    }
  });

  child.stderr.on('data', (chunk) => {
    stderrBuffer += stderrDecoder.write(chunk);
    let newlineIndex;
    while ((newlineIndex = stderrBuffer.indexOf('\n')) !== -1) {
      const line = stderrBuffer.slice(0, newlineIndex);
      stderrBuffer = stderrBuffer.slice(newlineIndex + 1);
      processStderrLine(line);
    }
  });

  const onResClose = () => {
    if (!job.completed && !res.writableEnded) {
      stopFallbackJob('client_disconnect');
    }
  };
  res.on('close', onResClose);

  let finished = false;
  const cleanupFallback = () => {
    res.removeListener('close', onResClose);
    clearInterval(heartbeat);
    if (job.killTimer) {
      clearTimeout(job.killTimer);
      job.killTimer = null;
    }
    if (activeFallbackJob === job) {
      activeFallbackJob = null;
    }
  };

  child.on('error', (err) => {
    if (finished) return;
    finished = true;
    job.completed = true;
    cleanupFallback();
    sendSse({ type: 'error', error: `Lỗi tiến trình agy (fallback): ${err.message}` });
    if (!res.writableEnded) res.end();
  });

  child.on('close', (code, signal) => {
    if (finished) return;
    finished = true;
    job.completed = true;

    const restOut = stdoutBuffer + stdoutDecoder.end();
    stdoutBuffer = '';
    if (restOut.trim()) {
      for (const ln of restOut.split('\n')) {
        processStdoutLine(ln);
      }
    }

    const restErr = stderrBuffer + stderrDecoder.end();
    stderrBuffer = '';
    if (restErr.trim()) {
      for (const ln of restErr.split('\n')) {
        processStderrLine(ln);
      }
    }

    const stoppedByUser = job.stoppedByUser;
    cleanupFallback();

    sendSse({
      type: 'done',
      code,
      signal,
      stoppedByUser,
      fallback: true,
    });

    if (!res.writableEnded) {
      res.end();
    }
  });
}

/**
 * POST /api/chat -> Chạy lượt hội thoại trên persistent worker (tự fallback về -p + --resume nếu lỗi)
 */
async function handlePostChat(req, res) {
  if (isTurnBusy()) {
    sendJson(res, 409, {
      error: 'Đang có một tiến trình agy khác chạy. Vui lòng chờ hoàn tất hoặc bấm Dừng.',
    });
    return;
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendJson(res, err.statusCode || 400, { error: err.message });
    return;
  }

  if (isTurnBusy()) {
    sendJson(res, 409, {
      error: 'Đang có một tiến trình agy khác chạy. Vui lòng chờ hoàn tất hoặc bấm Dừng.',
    });
    return;
  }
  chatSetupInProgress = true;

  let rawPrompt = '';
  let targetCwd = '';
  let mode = 'plan';
  let effort = 'Default';
  let model = 'Auto';
  let sessionId = '';

  try {
    rawPrompt = typeof body.prompt === 'string' ? body.prompt.replace(/\0/g, '') : '';
    if (!rawPrompt.trim()) {
      sendJson(res, 400, { error: 'Nội dung prompt không được để trống.' });
      return;
    }

    targetCwd = typeof body.cwd === 'string' ? body.cwd.trim() : '';
    if (!targetCwd || !fs.existsSync(targetCwd)) {
      sendJson(res, 400, { error: `Thư mục làm việc không tồn tại: ${targetCwd || '(trống)'}` });
      return;
    }

    try {
      if (!fs.statSync(targetCwd).isDirectory()) {
        sendJson(res, 400, { error: `Đường dẫn cwd không phải là thư mục: ${targetCwd}` });
        return;
      }
    } catch {
      sendJson(res, 400, { error: `Không thể truy cập thư mục: ${targetCwd}` });
      return;
    }

    mode = typeof body.mode === 'string' && VALID_MODES.has(body.mode) ? body.mode : 'plan';
    effort = typeof body.effort === 'string' && VALID_EFFORTS.has(body.effort) ? body.effort : 'Default';
    model = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : 'Auto';
    sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';

    if (model !== 'Auto' && model.startsWith('-')) {
      sendJson(res, 400, { error: 'Tên model không hợp lệ.' });
      return;
    }
    if (sessionId && sessionId.startsWith('-')) {
      sendJson(res, 400, { error: 'Session ID không hợp lệ.' });
      return;
    }

    // Tắt thuật toán Nagle (TCP_NODELAY) để đẩy từng mảnh chữ SSE ra socket ngay lập tức
    if (req.socket && typeof req.socket.setNoDelay === 'function') {
      req.socket.setNoDelay(true);
    }
    if (res.socket && typeof res.socket.setNoDelay === 'function') {
      res.socket.setNoDelay(true);
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    // Đẩy khung mở luồng ngay tức thì để ReadableStream phía trình duyệt kích hoạt ở 0ms
    res.write(': stream-open\n\n');

    const sendSse = (payload) => {
      if (!res.writableEnded && !res.destroyed) {
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      }
    };

    const heartbeat = setInterval(() => {
      if (!res.writableEnded && !res.destroyed) {
        res.write(': ping\n\n');
      }
    }, 15000);
    heartbeat.unref();

    const desiredConfig = { cwd: targetCwd, model, mode, effort, sessionId };
    let worker = null;
    let reusedWorker = false;

    if (canReusePersistentWorker(persistentWorker, desiredConfig)) {
      worker = persistentWorker;
      reusedWorker = true;
      if (worker.idleTimer) {
        clearTimeout(worker.idleTimer);
        worker.idleTimer = null;
      }
    } else {
      if (persistentWorker) {
        destroyPersistentWorker('config_or_session_changed');
      }
      try {
        worker = createPersistentWorker(desiredConfig);
        persistentWorker = worker;
      } catch (spawnErr) {
        sendSse({
          type: 'stderr',
          text: `Không thể tạo persistent worker (${spawnErr.message}), chuyển sang fallback -p...`,
        });
        runFallbackOneShotTurn({
          rawPrompt,
          targetCwd,
          mode,
          model,
          effort,
          sessionId,
          res,
          sendSse,
          heartbeat,
        });
        return;
      }
    }

    const turn = {
      reusedWorker,
      stoppedByUser: false,
      clientDisconnected: false,
      completed: false,
      emittedOutput: false,
      onAgyEvent: null,
      onStderr: null,
      onRaw: null,
      onWorkerClosed: null,
    };

    const onResClose = () => {
      if (!turn.completed && !res.writableEnded) {
        destroyPersistentWorker('client_disconnect');
      }
    };
    res.on('close', onResClose);

    const detachTurnListeners = () => {
      res.removeListener('close', onResClose);
    };

    const triggerSeamlessFallback = (reasonText) => {
      if (turn.completed) return;
      turn.completed = true;
      detachTurnListeners();
      if (worker.currentTurn === turn) {
        worker.currentTurn = null;
      }
      const effectiveSessionId = worker.sessionId || sessionId;
      destroyPersistentWorker('persistent_error_fallback');
      sendSse({
        type: 'stderr',
        text: `${reasonText} — tự động fallback sang chế độ -p${effectiveSessionId ? ' --resume' : ''}...`,
      });
      runFallbackOneShotTurn({
        rawPrompt,
        targetCwd,
        mode,
        model,
        effort,
        sessionId: effectiveSessionId,
        res,
        sendSse,
        heartbeat,
      });
    };

    turn.onAgyEvent = (parsed) => {
      if (turn.completed) return;

      if (parsed.event === 'step_update' && parsed.step_update) {
        const su = parsed.step_update;
        if (
          (su.step_type === 'agent_response' && typeof su.text_delta === 'string' && su.text_delta.length > 0) ||
          su.step_type === 'tool'
        ) {
          turn.emittedOutput = true;
        }
      }

      if (parsed.event === 'result') {
        const r = parsed.result || {};
        const errMsg = typeof r.error === 'string' ? r.error : '';
        const isProtocolFailure =
          r.status === 'ERROR' &&
          !turn.emittedOutput &&
          !turn.stoppedByUser &&
          !turn.clientDisconnected &&
          /stream input|unmarshal|decode stream|missing the "event"/i.test(errMsg);

        if (isProtocolFailure) {
          triggerSeamlessFallback(`Lỗi giao thức stream-json (${errMsg})`);
          return;
        }

        const isUserInterruptedResult =
          turn.stoppedByUser &&
          (r.finished_reason === 'interrupted' || /context canceled/i.test(errMsg));

        if (!isUserInterruptedResult) {
          sendSse({ type: 'agy', data: parsed });
        }

        turn.completed = true;
        detachTurnListeners();
        clearInterval(heartbeat);

        if (worker.currentTurn === turn) {
          worker.currentTurn = null;
        }
        if (persistentWorker === worker && !turn.stoppedByUser && !turn.clientDisconnected) {
          refreshWorkerIdleTimer(worker);
        }

        sendSse({
          type: 'done',
          code: r.status === 'ERROR' ? 1 : 0,
          signal: null,
          stoppedByUser: Boolean(turn.stoppedByUser),
          persistent: true,
          reusedWorker,
        });

        if (!res.writableEnded) {
          res.end();
        }
        return;
      }

      sendSse({ type: 'agy', data: parsed });
    };

    turn.onStderr = (text) => {
      if (turn.completed) return;
      if (turn.stoppedByUser && /context canceled/i.test(text)) return;
      sendSse({ type: 'stderr', text });
    };

    turn.onRaw = (text) => {
      if (turn.completed) return;
      sendSse({ type: 'raw', text });
    };

    turn.onWorkerClosed = (code, signal, procErr) => {
      if (turn.completed) return;

      // Nếu worker chết đột ngột trước khi nhả chữ và không phải do người dùng bấm Dừng/ngắt kết nối -> fallback mượt
      if (!turn.emittedOutput && !turn.stoppedByUser && !turn.clientDisconnected) {
        const detail = procErr ? procErr.message : `mã thoát ${code ?? signal ?? 'unknown'}`;
        triggerSeamlessFallback(`Worker nền thoát đột ngột (${detail})`);
        return;
      }

      turn.completed = true;
      detachTurnListeners();
      clearInterval(heartbeat);

      if (procErr && !turn.stoppedByUser && !turn.clientDisconnected) {
        sendSse({ type: 'error', error: `Lỗi tiến trình agy: ${procErr.message}` });
      }

      sendSse({
        type: 'done',
        code,
        signal,
        stoppedByUser: turn.stoppedByUser,
        persistent: true,
        reusedWorker,
      });

      if (!res.writableEnded) {
        res.end();
      }
    };

    worker.currentTurn = turn;

    // Báo ngay trạng thái khởi tạo / tái sử dụng warm worker về UI
    sendSse({
      type: 'status',
      phase: reusedWorker ? 'thinking' : 'init',
      reusedWorker,
      sessionId: worker.sessionId || sessionId || '',
      init: reusedWorker ? worker.initInfo : null,
    });

    // Định dạng NDJSON chuẩn của agy --input-format stream-json:
    // {"event":"user","message":{"content":"<prompt>"}}
    const inputFrame = JSON.stringify({
      event: 'user',
      message: { content: rawPrompt },
    }) + '\n';

    try {
      worker.child.stdin.write(inputFrame, 'utf8', (writeErr) => {
        if (writeErr && !turn.completed && !turn.emittedOutput && !turn.stoppedByUser && !turn.clientDisconnected) {
          triggerSeamlessFallback(`Không ghi được stdin vào worker (${writeErr.message})`);
        }
      });
    } catch (syncWriteErr) {
      triggerSeamlessFallback(`Lỗi ghi stdin vào worker (${syncWriteErr.message})`);
    }
  } finally {
    chatSetupInProgress = false;
  }
}

/**
 * POST /api/stop -> Dừng lượt đang chạy VÀ hủy persistent worker để khởi động sạch ở lượt kế tiếp
 */
function handlePostStop(res) {
  const { stoppedTurn, terminatedProcess } = stopActiveExecution('user_stop');
  sendJson(res, 200, {
    ok: true,
    stopped: stoppedTurn,
    workerReset: terminatedProcess,
  });
}

/**
 * POST /api/reset -> Dùng khi bấm "Phiên mới" hoặc đổi cấu hình muốn giải phóng ngay tiến trình nền
 */
function handlePostReset(res) {
  const { stoppedTurn, terminatedProcess } = stopActiveExecution('user_reset');
  sendJson(res, 200, {
    ok: true,
    stopped: stoppedTurn,
    workerReset: terminatedProcess,
  });
}

const server = http.createServer((req, res) => {
  let urlObj;
  try {
    urlObj = new URL(req.url || '/', `http://${HOST}:${PORT}`);
  } catch {
    sendJson(res, 400, { error: 'URL không hợp lệ.' });
    return;
  }

  const { pathname } = urlObj;

  if ((req.method === 'GET' || req.method === 'HEAD') && (pathname === '/' || pathname === '/index.html')) {
    handleServeIndex(req, res, urlObj);
    return;
  }

  if ((req.method === 'GET' || req.method === 'HEAD') && pathname.startsWith('/uploads/')) {
    handleServeUploadedBackground(req, res, pathname);
    return;
  }

  if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/api/ui/active.css') {
    handleServeActiveCss(req, res, urlObj);
    return;
  }

  if (req.method === 'GET' && pathname === '/api/ui/reset-default') {
    const cur = getUiState();
    saveUiState({ ...cur, activeSkinId: '' });
    res.writeHead(302, { Location: '/' });
    res.end();
    return;
  }

  if (req.method === 'GET' && pathname === '/api/ui') {
    sendJson(res, 200, buildUiApiPayload());
    return;
  }

  if (req.method === 'POST' && pathname === '/api/ui/config') {
    handlePostUiConfig(req, res);
    return;
  }

  if (req.method === 'POST' && pathname === '/api/ui/background') {
    handlePostUiBackground(req, res);
    return;
  }

  if (req.method === 'DELETE' && pathname === '/api/ui/background') {
    handleDeleteUiBackground(urlObj, res);
    return;
  }

  if (req.method === 'GET' && pathname === '/api/ui/skin') {
    handleGetUiSkinContent(urlObj, res);
    return;
  }

  if (req.method === 'POST' && pathname === '/api/ui/skin') {
    handlePostUiSkin(req, res);
    return;
  }

  if (req.method === 'POST' && pathname === '/api/ui/activate') {
    handlePostUiActivate(req, res);
    return;
  }

  if (req.method === 'DELETE' && pathname === '/api/ui/skin') {
    handleDeleteUiSkin(urlObj, res);
    return;
  }

  if ((req.method === 'GET' || req.method === 'HEAD') && (pathname === '/marked.min.js' || pathname === '/public/marked.min.js')) {
    handleServeMarked(req, res);
    return;
  }

  if (req.method === 'GET' && pathname === '/favicon.ico') {
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.method === 'GET' && pathname === '/api/models') {
    handleGetModels(urlObj, res);
    return;
  }

  if (req.method === 'POST' && pathname === '/api/chat') {
    handlePostChat(req, res);
    return;
  }

  if (req.method === 'POST' && pathname === '/api/stop') {
    handlePostStop(res);
    return;
  }

  if (req.method === 'POST' && pathname === '/api/reset') {
    handlePostReset(res);
    return;
  }

  sendJson(res, 404, { error: 'Không tìm thấy endpoint yêu cầu.' });
});

// Nạp sẵn tài nguyên tĩnh và danh sách models ngầm ngay khi server khởi động (không chặn cổng lắng nghe)
preloadMarkedJs();

server.listen(PORT, HOST, () => {
  console.log(`[Pocket AGY] Web UI đang lắng nghe nội bộ tại http://${HOST}:${PORT}`);
  fetchModelsFromCli().catch((err) => {
    console.warn(`[Pocket AGY] Nạp sẵn cache models ngầm không thành công: ${err.message}`);
  });
});

function gracefulShutdown() {
  stopActiveExecution('server_shutdown');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2500).unref();
}

process.on('SIGINT', gracefulShutdown);
process.on('SIGTERM', gracefulShutdown);
