// Copyright (c) 2026 Jhinh2k8 (Pocket AGY). Non-Commercial Use Only.
'use strict';
const crypto = require('node:crypto');

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const APP_VERSION = '1.2.5';
const APP_VERSION_LABEL = 'v1.2.5';

const writeStates = new Map(); // resolvedPath -> { running, pending, activePromise }
const ensuredDirs = new Set();
const flushHooks = new Set();
const transcriptUsageCache = new Map(); // sessionId -> { filePath, size, mtimeMs, usage }
const MAX_TRANSCRIPT_CACHE = 64;
let tmpCounter = 0;

const VALID_MODES = new Set(['plan', 'accept-edits', 'auto']);
const VALID_EFFORTS = new Set(['Default', 'low', 'medium', 'high', 'xhigh', 'max']);

const DEFAULT_CONTEXT_LIMIT = 1048576; // ~1M cho Gemini / Auto
const CLAUDE_CONTEXT_LIMIT = 200000; // 200k cho dòng model Claude

function ensureDirSync(dirPath) {
  const resolved = path.resolve(dirPath);
  fs.mkdirSync(resolved, { recursive: true });
  ensuredDirs.add(resolved);
}

async function ensureDir(dirPath) {
  const resolved = path.resolve(dirPath);
  if (ensuredDirs.has(resolved)) return;
  await fs.promises.mkdir(resolved, { recursive: true });
  ensuredDirs.add(resolved);
}

function isSafeId(val, maxLen = 64) {
  if (typeof val !== 'string') return false;
  const trimmed = val.trim();
  if (!trimmed || trimmed.length > maxLen) return false;
  if (path.basename(trimmed) !== trimmed || trimmed.includes('..')) return false;
  return /^[a-zA-Z0-9_-]+$/.test(trimmed);
}

function isPathInside(childPath, parentDir) {
  const resolvedParent = path.resolve(parentDir);
  const resolvedChild = path.resolve(childPath);
  return (
    resolvedChild !== resolvedParent &&
    resolvedChild.startsWith(resolvedParent + path.sep)
  );
}

function sanitizeFilename(rawName, fallback = 'attachment.bin') {
  let decoded = typeof rawName === 'string' ? rawName : '';
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    // Giữ nguyên nếu chuỗi không phải URI-encoded hợp lệ
  }

  const base = path.basename(decoded.replace(/\\/g, '/'));
  let cleaned = base
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/[^\w.\- ()\u00C0-\u1EF9]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '');

  if (!cleaned || cleaned === '.' || cleaned === '..') {
    cleaned = fallback;
  }

  const ext = path.extname(cleaned);
  const stem = ext ? cleaned.slice(0, -ext.length) : cleaned;
  const safeStem = (stem || 'file').slice(0, 80);
  const safeExt = ext.slice(0, 20);
  return `${safeStem}${safeExt}`;
}

function readJsonSafeSync(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw.trim()) return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

async function readJsonSafe(filePath, fallback) {
  try {
    const raw = await fs.promises.readFile(filePath, 'utf8');
    if (!raw.trim()) return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

async function performAtomicWrite(resolvedPath, serialized) {
  const dir = path.dirname(resolvedPath);
  if (!ensuredDirs.has(dir)) {
    await fs.promises.mkdir(dir, { recursive: true });
    ensuredDirs.add(dir);
  }

  tmpCounter = (tmpCounter + 1) % 1000000;
  const tmpPath = `${resolvedPath}.tmp.${process.pid}.${Date.now()}_${tmpCounter}`;
  try {
    try {
      await fs.promises.writeFile(tmpPath, serialized, 'utf8');
    } catch (firstErr) {
      if (firstErr && firstErr.code === 'ENOENT') {
        ensuredDirs.delete(dir);
        await fs.promises.mkdir(dir, { recursive: true });
        ensuredDirs.add(dir);
        await fs.promises.writeFile(tmpPath, serialized, 'utf8');
      } else {
        throw firstErr;
      }
    }
    await fs.promises.rename(tmpPath, resolvedPath);
  } catch (err) {
    await fs.promises.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

/**
 * Ghi file JSON nguyên tử có gộp hàng đợi (Write Coalescing):
 * - Nếu 10 yêu cầu ghi cùng 1 file đến trong lúc ổ đĩa/proot đang bận ghi bản trước,
 *   tự gộp 9 bản trung gian và chỉ serialize + ghi ĐÚNG bản mới nhất xuống đĩa.
 * - Mọi Promise của các lượt gọi được gộp chỉ resolve sau khi bản mới nhất đã rename an toàn.
 */
function writeJsonAtomic(filePath, data, { compact = false } = {}) {
  const resolvedPath = path.resolve(filePath);
  let st = writeStates.get(resolvedPath);
  if (!st) {
    st = { running: false, pending: null, activePromise: null };
    writeStates.set(resolvedPath, st);
  }

  return new Promise((resolve, reject) => {
    if (!st.pending) {
      st.pending = { data, compact, waiters: [{ resolve, reject }] };
    } else {
      st.pending.data = data;
      st.pending.compact = compact;
      st.pending.waiters.push({ resolve, reject });
    }

    if (st.running) return;
    st.running = true;

    st.activePromise = (async () => {
      while (st.pending) {
        const batch = st.pending;
        st.pending = null;
        try {
          const payload = typeof batch.data === 'function' ? batch.data() : batch.data;
          const serialized = batch.compact
            ? JSON.stringify(payload)
            : JSON.stringify(payload, null, 2);
          await performAtomicWrite(resolvedPath, serialized);
          for (const w of batch.waiters) w.resolve();
        } catch (err) {
          for (const w of batch.waiters) w.reject(err);
        }
      }
    })().finally(() => {
      st.running = false;
      st.activePromise = null;
      if (!st.pending) {
        writeStates.delete(resolvedPath);
      }
    });
  });
}

function registerFlushHook(fn) {
  if (typeof fn === 'function') {
    flushHooks.add(fn);
  }
  return () => flushHooks.delete(fn);
}

async function flushAllWrites() {
  for (const hook of flushHooks) {
    try {
      await hook();
    } catch {
      // ignore hook errors during shutdown
    }
  }
  const pending = [];
  for (const st of writeStates.values()) {
    if (st.activePromise) pending.push(st.activePromise);
  }
  if (pending.length > 0) {
    await Promise.allSettled(pending);
  }
}

function emptyTokenBreakdown() {
  return {
    contextTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
  };
}

function normalizeTokenBreakdown(raw, fallbackContextTokens = 0) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const cacheReadTokens = Math.max(0, Math.round(Number(src.cacheReadTokens) || 0));
  const cacheCreationTokens = Math.max(0, Math.round(Number(src.cacheCreationTokens) || 0));
  const inputTokens = Math.max(0, Math.round(Number(src.inputTokens) || 0));
  const outputTokens = Math.max(0, Math.round(Number(src.outputTokens) || 0));
  const thinkingTokens = Math.max(0, Math.round(Number(src.thinkingTokens) || 0));
  const sum = cacheReadTokens + cacheCreationTokens + inputTokens + outputTokens;
  const explicit = Math.max(0, Math.round(Number(src.contextTokens ?? fallbackContextTokens) || 0));
  return {
    contextTokens: sum > 0 ? sum : explicit,
    cacheReadTokens,
    cacheCreationTokens,
    inputTokens,
    outputTokens,
    thinkingTokens,
  };
}

/**
 * Công thức chuẩn từ wire protocol của `agy --output-format stream-json`:
 * total_tokens của agy KHÔNG bao gồm cache_read_tokens.
 * contextTokens = (u.cache_read_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.input_tokens || 0) + (u.output_tokens || 0)
 * Lưu ý: Cập nhật GHI ĐÈ theo bước model mới nhất có dữ liệu usage, KHÔNG cộng dồn!
 */
function extractContextUsageFromStep(u) {
  if (!u || typeof u !== 'object') return null;

  const hasAnyTokenField =
    u.cache_read_tokens !== undefined ||
    u.cache_creation_input_tokens !== undefined ||
    u.input_tokens !== undefined ||
    u.output_tokens !== undefined ||
    u.total_tokens !== undefined;

  if (!hasAnyTokenField) return null;

  const cacheReadTokens = Math.max(0, Math.round(Number(u.cache_read_tokens) || 0));
  const cacheCreationTokens = Math.max(0, Math.round(Number(u.cache_creation_input_tokens) || 0));
  const inputTokens = Math.max(0, Math.round(Number(u.input_tokens) || 0));
  const outputTokens = Math.max(0, Math.round(Number(u.output_tokens) || 0));
  const thinkingTokens = Math.max(0, Math.round(Number(u.thinking_tokens) || 0));

  let contextTokens = cacheReadTokens + cacheCreationTokens + inputTokens + outputTokens;
  if (contextTokens === 0 && typeof u.total_tokens === 'number' && u.total_tokens > 0) {
    contextTokens = Math.max(0, Math.round(u.total_tokens));
  }

  if (contextTokens <= 0) return null;

  return {
    contextTokens,
    cacheReadTokens,
    cacheCreationTokens,
    inputTokens,
    outputTokens,
    thinkingTokens,
  };
}

function resolveModelContextLimit(modelId, customModels = []) {
  const target = typeof modelId === 'string' && modelId.trim() ? modelId.trim() : 'Auto';
  if (Array.isArray(customModels)) {
    const found = customModels.find((m) => m && m.id === target);
    if (found && Number(found.maxContextTokens) > 0) {
      return Math.round(Number(found.maxContextTokens));
    }
  }
  if (/claude/i.test(target)) {
    return CLAUDE_CONTEXT_LIMIT;
  }
  return DEFAULT_CONTEXT_LIMIT;
}

/**
 * Đọc nhanh 64KB cuối của transcript.jsonl từ kho phiên cục bộ của agy (kèm cache theo size+mtimeMs).
 */
function readLatestUsageFromTranscriptSync(sessionId) {
  if (typeof sessionId !== 'string') return null;
  const cleanId = sessionId.trim();
  if (!/^[a-zA-Z0-9_-]{8,80}$/.test(cleanId)) return null;

  const home = os.homedir() || '/root';
  const primary = path.join(home, '.gemini', 'antigravity-cli', 'brain', cleanId, '.system_generated', 'logs', 'transcript.jsonl');
  const secondary = path.join('/root', '.gemini', 'antigravity-cli', 'brain', cleanId, '.system_generated', 'logs', 'transcript.jsonl');
  const candidates = primary === secondary ? [primary] : [primary, secondary];

  for (const filePath of candidates) {
    let fd = null;
    try {
      const st = fs.statSync(filePath);
      if (!st.isFile() || st.size <= 0) continue;

      const cached = transcriptUsageCache.get(cleanId);
      if (cached && cached.filePath === filePath && cached.size === st.size && cached.mtimeMs === st.mtimeMs) {
        return cached.usage ? { ...cached.usage } : null;
      }

      const tailBytes = Math.min(st.size, 65536);
      const buf = Buffer.allocUnsafe(tailBytes);
      fd = fs.openSync(filePath, 'r');
      fs.readSync(fd, buf, 0, tailBytes, st.size - tailBytes);
      fs.closeSync(fd);
      fd = null;

      let foundUsage = null;
      const lines = buf.toString('utf8').split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i].trim();
        if (!line || !line.startsWith('{')) continue;
        try {
          const obj = JSON.parse(line);
          if (obj && obj.source === 'MODEL') {
            const snap = extractContextUsageFromStep(obj);
            if (snap) {
              foundUsage = snap;
              break;
            }
          }
        } catch {
          // Bỏ qua dòng đầu bị cắt nửa khi đọc từ cuối file
        }
      }

      if (transcriptUsageCache.size >= MAX_TRANSCRIPT_CACHE) {
        const oldestKey = transcriptUsageCache.keys().next().value;
        if (oldestKey) transcriptUsageCache.delete(oldestKey);
      }
      transcriptUsageCache.set(cleanId, {
        filePath,
        size: st.size,
        mtimeMs: st.mtimeMs,
        usage: foundUsage,
      });
      if (foundUsage) return { ...foundUsage };
    } catch {
      // ignore missing transcript
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {}
      }
    }
  }
  return null;
}

function writeJsonAtomicSync(filePath, data, { compact = false, mode } = {}) {
  const resolvedPath = path.resolve(filePath);
  ensureDirSync(path.dirname(resolvedPath));
  const tmp = `${resolvedPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  const serialized = compact ? JSON.stringify(data) : JSON.stringify(data, null, 2);
  try {
    const opts = typeof mode === 'number' ? { encoding: 'utf8', mode } : 'utf8';
    fs.writeFileSync(tmp, serialized, opts);
    if (typeof mode === 'number') {
      try { fs.chmodSync(tmp, mode); } catch {}
    }
    fs.renameSync(tmp, resolvedPath);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

async function validateDirectoryCwd(rawCwd) {
  const clean = typeof rawCwd === 'string' ? rawCwd.trim() : '';
  if (!clean) {
    return { ok: false, error: 'Thư mục làm việc không tồn tại: (trống)' };
  }
  try {
    const st = await fs.promises.stat(clean);
    if (!st.isDirectory()) {
      return { ok: false, error: `Đường dẫn cwd không phải là thư mục: ${clean}` };
    }
    return { ok: true, cwd: clean };
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { ok: false, error: `Thư mục làm việc không tồn tại: ${clean}` };
    }
    return { ok: false, error: `Không thể truy cập thư mục: ${clean}` };
  }
}

module.exports = {
  APP_VERSION,
  APP_VERSION_LABEL,
  VALID_MODES,
  VALID_EFFORTS,
  DEFAULT_CONTEXT_LIMIT,
  CLAUDE_CONTEXT_LIMIT,
  ensureDirSync,
  ensureDir,
  isSafeId,
  isPathInside,
  sanitizeFilename,
  readJsonSafeSync,
  readJsonSafe,
  writeJsonAtomic,
  writeJsonAtomicSync,
  registerFlushHook,
  flushAllWrites,
  emptyTokenBreakdown,
  normalizeTokenBreakdown,
  extractContextUsageFromStep,
  resolveModelContextLimit,
  readLatestUsageFromTranscriptSync,
  validateDirectoryCwd,
};
