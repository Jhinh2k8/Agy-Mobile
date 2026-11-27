'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const writeQueues = new Map();
let tmpCounter = 0;

const VALID_MODES = new Set(['plan', 'accept-edits', 'auto']);
const VALID_EFFORTS = new Set(['Default', 'low', 'medium', 'high', 'xhigh', 'max']);

const DEFAULT_CONTEXT_LIMIT = 1048576; // ~1M cho Gemini / Auto
const CLAUDE_CONTEXT_LIMIT = 200000; // 200k cho dòng model Claude

function ensureDirSync(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

async function ensureDir(dirPath) {
  await fs.promises.mkdir(dirPath, { recursive: true });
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

/**
 * Ghi file JSON nguyên tử (writeFile ra .tmp cùng thư mục rồi rename)
 * kèm hàng đợi tuần tự theo từng đường dẫn file để chống race condition / hỏng JSON.
 */
function writeJsonAtomic(filePath, data) {
  const resolvedPath = path.resolve(filePath);
  const serialized = JSON.stringify(data, null, 2);
  const prev = writeQueues.get(resolvedPath) || Promise.resolve();

  const nextTask = prev
    .catch(() => {})
    .then(async () => {
      const dir = path.dirname(resolvedPath);
      await fs.promises.mkdir(dir, { recursive: true });
      tmpCounter = (tmpCounter + 1) % 1000000;
      const tmpPath = `${resolvedPath}.tmp.${process.pid}.${Date.now()}_${tmpCounter}`;
      try {
        await fs.promises.writeFile(tmpPath, serialized, 'utf8');
        await fs.promises.rename(tmpPath, resolvedPath);
      } catch (err) {
        await fs.promises.unlink(tmpPath).catch(() => {});
        throw err;
      }
    });

  const tracked = nextTask.finally(() => {
    if (writeQueues.get(resolvedPath) === tracked) {
      writeQueues.delete(resolvedPath);
    }
  });

  writeQueues.set(resolvedPath, tracked);
  return tracked;
}

async function flushAllWrites() {
  const pending = Array.from(writeQueues.values());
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
 * Đọc nhanh 64KB cuối của transcript.jsonl từ kho phiên cục bộ của agy
 * để khôi phục ngay số token thực tế cho các Tab cũ / phiên import / lượt bị ngắt giữa chừng.
 */
function readLatestUsageFromTranscriptSync(sessionId) {
  if (typeof sessionId !== 'string') return null;
  const cleanId = sessionId.trim();
  if (!/^[a-zA-Z0-9_-]{8,80}$/.test(cleanId)) return null;

  const home = os.homedir() || '/root';
  const candidates = [
    path.join(home, '.gemini', 'antigravity-cli', 'brain', cleanId, '.system_generated', 'logs', 'transcript.jsonl'),
    path.join('/root', '.gemini', 'antigravity-cli', 'brain', cleanId, '.system_generated', 'logs', 'transcript.jsonl'),
  ];

  for (const filePath of candidates) {
    let fd = null;
    try {
      if (!fs.existsSync(filePath)) continue;
      const st = fs.statSync(filePath);
      if (!st.isFile() || st.size <= 0) continue;

      const tailBytes = Math.min(st.size, 65536);
      const buf = Buffer.alloc(tailBytes);
      fd = fs.openSync(filePath, 'r');
      fs.readSync(fd, buf, 0, tailBytes, st.size - tailBytes);
      fs.closeSync(fd);
      fd = null;

      const lines = buf.toString('utf8').split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i].trim();
        if (!line || !line.startsWith('{')) continue;
        try {
          const obj = JSON.parse(line);
          if (obj && obj.source === 'MODEL') {
            const snap = extractContextUsageFromStep(obj);
            if (snap) return snap;
          }
        } catch {
          // Bỏ qua dòng đầu bị cắt nửa khi đọc từ cuối file
        }
      }
    } catch {
      // ignore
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

module.exports = {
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
  flushAllWrites,
  emptyTokenBreakdown,
  normalizeTokenBreakdown,
  extractContextUsageFromStep,
  resolveModelContextLimit,
  readLatestUsageFromTranscriptSync,
};
