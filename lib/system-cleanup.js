'use strict';

const fs = require('node:fs');
const path = require('node:path');

const TMP_MIN_AGE_MS = 5 * 60 * 1000;

async function cleanMatchingFilesInDir(dirPath, matchFn, minAgeMs) {
  let removed = 0;
  let freedBytes = 0;
  if (!dirPath) return { removed, freedBytes };

  const entries = await fs.promises.readdir(dirPath, { withFileTypes: true }).catch(() => []);
  const now = Date.now();
  for (const ent of entries) {
    if (!ent.isFile()) continue;
    if (typeof matchFn === 'function' && !matchFn(ent.name)) continue;
    const full = path.join(dirPath, ent.name);
    const st = await fs.promises.stat(full).catch(() => null);
    if (!st) continue;
    if (now - st.mtimeMs < minAgeMs) continue;
    const ok = await fs.promises.unlink(full).then(() => true).catch(() => false);
    if (ok) {
      removed += 1;
      freedBytes += st.size || 0;
    }
  }
  return { removed, freedBytes };
}

async function runSystemCleanup({
  dataDir,
  spillsDir = '/root/.gemini/cache/agy-fast/spills',
  attachmentsStore = null,
  maxAgeDays = 7,
} = {}) {
  const days = Math.max(1, Number(maxAgeDays) || 7);
  const spillMaxAgeMs = days * 86400 * 1000;

  let tmpFilesRemoved = 0;
  let tmpBytes = 0;
  if (dataDir) {
    const r1 = await cleanMatchingFilesInDir(dataDir, (name) => name.includes('.tmp.'), TMP_MIN_AGE_MS);
    const r2 = await cleanMatchingFilesInDir(path.join(dataDir, 'tabs'), (name) => name.includes('.tmp.'), TMP_MIN_AGE_MS);
    tmpFilesRemoved = r1.removed + r2.removed;
    tmpBytes = r1.freedBytes + r2.freedBytes;
  }

  let spillsRemoved = 0;
  let spillBytes = 0;
  if (spillsDir) {
    const rSpill = await cleanMatchingFilesInDir(spillsDir, null, spillMaxAgeMs);
    spillsRemoved = rSpill.removed;
    spillBytes = rSpill.freedBytes;
  }

  let attachmentsRemoved = 0;
  let attachmentBytes = 0;
  if (attachmentsStore && typeof attachmentsStore.cleanupAttachments === 'function') {
    try {
      const attRes = await attachmentsStore.cleanupAttachments({ maxAgeDays: days });
      if (attRes && typeof attRes === 'object') {
        attachmentsRemoved = Number(attRes.deletedCount || attRes.removedCount || 0) || 0;
        attachmentBytes = Number(attRes.freedBytes || 0) || 0;
      }
    } catch {}
  }

  const removedCount = tmpFilesRemoved + spillsRemoved + attachmentsRemoved;
  const freedBytes = tmpBytes + spillBytes + attachmentBytes;

  return {
    ok: true,
    removedCount,
    freedBytes,
    details: {
      tmpFilesRemoved,
      spillsRemoved,
      attachmentsRemoved,
    },
  };
}

module.exports = { runSystemCleanup };
