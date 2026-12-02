// Copyright (c) 2026 Jhinh2k8 (Pocket AGY). Non-Commercial Use Only.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  ensureDirSync,
  ensureDir,
  isSafeId,
  isPathInside,
  sanitizeFilename,
  readJsonSafeSync,
  writeJsonAtomic,
} = require('./storage');

const DEFAULT_MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024; // 50MB/file

const SAFE_INLINE_IMAGE_MIMES = new Map([
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.png', 'image/png'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
  ['.avif', 'image/avif'],
]);

function formatDateFolder(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function formatBytesHuman(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

async function copyFileNoOverwrite(srcPath, targetDir, desiredFilename) {
  await ensureDir(targetDir);
  const safeBase = sanitizeFilename(desiredFilename, 'upload.bin');
  const ext = path.extname(safeBase);
  const stem = ext ? safeBase.slice(0, -ext.length) : safeBase;

  for (let attempt = 0; attempt < 200; attempt++) {
    const candidateName = attempt === 0 ? safeBase : `${stem}_${attempt}${ext}`;
    const destPath = path.join(targetDir, candidateName);
    if (!isPathInside(destPath, targetDir)) {
      throw new Error('Đường dẫn sao chép không hợp lệ.');
    }
    try {
      await fs.promises.copyFile(srcPath, destPath, fs.constants.COPYFILE_EXCL);
      return destPath;
    } catch (err) {
      if (err && err.code === 'EEXIST') continue;
      throw err;
    }
  }

  const fallbackName = `${stem}_${Date.now()}${ext}`;
  const fallbackDest = path.join(targetDir, fallbackName);
  await fs.promises.copyFile(srcPath, fallbackDest);
  return fallbackDest;
}

function createAttachmentsStore({
  dataDir,
  maxFileBytes = DEFAULT_MAX_ATTACHMENT_BYTES,
  sendJson,
}) {
  const attachmentsDir = path.resolve(dataDir, 'attachments');
  const indexFile = path.join(dataDir, 'attachments-index.json');
  ensureDirSync(attachmentsDir);

  let recordsMap = (() => {
    const raw = readJsonSafeSync(indexFile, { version: 1, items: [] });
    const map = new Map();
    if (raw && Array.isArray(raw.items)) {
      for (const it of raw.items) {
        if (
          it &&
          isSafeId(it.id) &&
          typeof it.dateFolder === 'string' &&
          /^\d{4}-\d{2}-\d{2}$/.test(it.dateFolder) &&
          typeof it.storedFilename === 'string' &&
          path.basename(it.storedFilename) === it.storedFilename &&
          !it.storedFilename.includes('..')
        ) {
          const absPath = path.join(attachmentsDir, it.dateFolder, it.storedFilename);
          if (isPathInside(absPath, attachmentsDir)) {
            map.set(it.id, {
              id: it.id,
              name: typeof it.name === 'string' ? it.name.slice(0, 120) : it.storedFilename,
              storedFilename: it.storedFilename,
              dateFolder: it.dateFolder,
              absPath,
              cwdCopyPath: typeof it.cwdCopyPath === 'string' ? it.cwdCopyPath : '',
              mime: typeof it.mime === 'string' ? it.mime.slice(0, 80) : 'application/octet-stream',
              isImage: Boolean(it.isImage),
              size: Math.max(0, Number(it.size) || 0),
              createdAt: Number(it.createdAt) > 0 ? Number(it.createdAt) : Date.now(),
            });
          }
        }
      }
    }
    return map;
  })();

  function persistIndex() {
    const items = Array.from(recordsMap.values()).map((r) => ({
      id: r.id,
      name: r.name,
      storedFilename: r.storedFilename,
      dateFolder: r.dateFolder,
      cwdCopyPath: r.cwdCopyPath || '',
      mime: r.mime,
      isImage: r.isImage,
      size: r.size,
      createdAt: r.createdAt,
    }));
    return writeJsonAtomic(indexFile, { version: 1, items });
  }

  function toClientAttachment(rec) {
    return {
      id: rec.id,
      name: rec.name,
      size: rec.size,
      mime: rec.mime,
      isImage: rec.isImage,
      previewUrl: `/api/attachments/file?id=${encodeURIComponent(rec.id)}`,
      cwdCopied: Boolean(rec.cwdCopyPath),
      createdAt: rec.createdAt,
    };
  }

  /**
   * POST /api/attachments
   * Stream thẳng xuống ổ cứng qua req.pipe(fs.createWriteStream(partPath)) có đếm byte:
   * - Vượt 50MB hoặc đứt kết nối giữa chừng -> hủy stream và unlink ngay file .part
   * - Hoàn tất mới rename sang file chính thức
   */
  async function handleStreamUpload(req, res, urlObj) {
    const declaredLen = Number(req.headers['content-length']);
    if (Number.isFinite(declaredLen) && declaredLen > maxFileBytes) {
      if (!res.writableEnded && !res.destroyed) {
        const body = JSON.stringify({
          error: `Dung lượng file vượt quá giới hạn ${Math.round(maxFileBytes / (1024 * 1024))}MB.`,
        });
        res.writeHead(413, {
          'Content-Type': 'application/json; charset=utf-8',
          'Connection': 'close',
          'Content-Length': Buffer.byteLength(body, 'utf8'),
        });
        res.end(body);
      }
      req.resume();
      return;
    }

    const rawHeaderName = req.headers['x-filename'] || urlObj.searchParams.get('filename') || 'attachment.bin';
    const safeName = sanitizeFilename(String(rawHeaderName), 'attachment.bin');
    const ext = path.extname(safeName).toLowerCase();
    const headerMime = String(req.headers['content-type'] || '')
      .split(';')[0]
      .trim()
      .toLowerCase();

    const imageMime = SAFE_INLINE_IMAGE_MIMES.get(ext) || '';
    const isImage = Boolean(imageMime);
    const effectiveMime = imageMime || (headerMime && /^[a-z0-9.+/-]{1,80}$/.test(headerMime) ? headerMime : 'application/octet-stream');

    const copyToCwd =
      req.headers['x-copy-to-cwd'] === '1' ||
      urlObj.searchParams.get('copyToCwd') === '1';

    let requestedCwd = '';
    const rawCwdHeader = req.headers['x-cwd'] || urlObj.searchParams.get('cwd') || '';
    if (rawCwdHeader) {
      try {
        requestedCwd = decodeURIComponent(String(rawCwdHeader)).trim();
      } catch {
        requestedCwd = String(rawCwdHeader).trim();
      }
    }

    const dateFolder = formatDateFolder();
    const dayDir = path.join(attachmentsDir, dateFolder);
    await ensureDir(dayDir);

    const id = `att_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
    const storedFilename = `${id}_${safeName}`;
    const finalPath = path.join(dayDir, storedFilename);
    const partPath = path.join(dayDir, `${storedFilename}.part.${process.pid}.${crypto.randomBytes(2).toString('hex')}`);

    if (!isPathInside(finalPath, attachmentsDir) || !isPathInside(partPath, attachmentsDir)) {
      sendJson(res, 400, { error: 'Tên file đính kèm không hợp lệ.' });
      return;
    }

    let writeStream;
    try {
      writeStream = fs.createWriteStream(partPath, { flags: 'wx' });
    } catch (err) {
      sendJson(res, 500, { error: `Không thể tạo file tạm trên ổ cứng: ${err.message}` });
      return;
    }

    let bytesReceived = 0;
    let aborted = false;
    let reqEnded = false;
    let finalized = false;

    const unlinkPartQuiet = () => fs.promises.unlink(partPath).catch(() => {});

    const sendErrorOnce = (statusCode, message, forceClose = false) => {
      if (res.writableEnded || res.destroyed) return;
      if (forceClose) {
        const body = JSON.stringify({ error: message });
        res.writeHead(statusCode, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'Connection': 'close',
          'Content-Length': Buffer.byteLength(body, 'utf8'),
        });
        res.end(body);
        return;
      }
      sendJson(res, statusCode, { error: message });
    };

    const abortUpload = (reasonStatus, reasonMsg, closeConn = false) => {
      if (aborted) return;
      aborted = true;
      try {
        req.unpipe(writeStream);
      } catch {
        // ignore
      }
      writeStream.destroy();
      unlinkPartQuiet();
      if (reasonStatus && reasonMsg) {
        sendErrorOnce(reasonStatus, reasonMsg, closeConn);
      }
    };

    req.on('data', (chunk) => {
      bytesReceived += chunk.length;
      if (bytesReceived > maxFileBytes) {
        abortUpload(
          413,
          `Dung lượng file vượt quá giới hạn ${Math.round(maxFileBytes / (1024 * 1024))}MB.`,
          true
        );
        req.resume();
      }
    });

    req.on('end', () => {
      reqEnded = true;
    });

    req.on('aborted', () => {
      abortUpload(0, '');
    });

    req.on('close', () => {
      if (!reqEnded && !aborted) {
        abortUpload(0, '');
      }
    });

    req.on('error', (err) => {
      abortUpload(400, `Lỗi luồng tải lên: ${err.message}`);
    });

    writeStream.on('error', (err) => {
      if (!aborted) {
        abortUpload(500, `Lỗi ghi ổ cứng: ${err.message}`);
      }
    });

    writeStream.on('finish', async () => {
      if (finalized) return;
      finalized = true;

      if (aborted || !reqEnded) {
        await unlinkPartQuiet();
        return;
      }

      if (bytesReceived === 0) {
        await unlinkPartQuiet();
        sendErrorOnce(400, 'File đính kèm trống (0 byte).');
        return;
      }

      try {
        await fs.promises.rename(partPath, finalPath);
      } catch (renameErr) {
        await unlinkPartQuiet();
        sendErrorOnce(500, `Không thể hoàn tất lưu file đính kèm: ${renameErr.message}`);
        return;
      }

      let cwdCopyPath = '';
      if (copyToCwd && requestedCwd) {
        try {
          const stat = await fs.promises.stat(requestedCwd);
          if (stat.isDirectory()) {
            const uploadsTargetDir = path.join(requestedCwd, '.agy-uploads');
            cwdCopyPath = await copyFileNoOverwrite(finalPath, uploadsTargetDir, safeName);
          }
        } catch {
          // Vẫn giữ bản gốc trong data/attachments nếu cwd không cho phép ghi
        }
      }

      const record = {
        id,
        name: safeName,
        storedFilename,
        dateFolder,
        absPath: finalPath,
        cwdCopyPath,
        mime: effectiveMime,
        isImage,
        size: bytesReceived,
        createdAt: Date.now(),
      };

      recordsMap.set(id, record);
      await persistIndex();

      sendJson(res, 200, {
        ok: true,
        attachment: toClientAttachment(record),
      });
    });

    req.pipe(writeStream);
  }

  /**
   * GET /api/attachments/file?id=...
   * Phục vụ an toàn: chỉ ảnh raster mới hiển thị inline, mọi loại file khác (kể cả .html/.svg) ép tải về kèm CSP nghiêm ngặt chống XSS.
   */
  function handleServeAttachmentFile(req, res, urlObj) {
    const id = (urlObj.searchParams.get('id') || '').trim();
    if (!isSafeId(id)) {
      sendJson(res, 400, { error: 'Mã file đính kèm không hợp lệ.' });
      return;
    }

    const rec = recordsMap.get(id);
    if (!rec || !isPathInside(rec.absPath, attachmentsDir)) {
      sendJson(res, 404, { error: 'Không tìm thấy file đính kèm.' });
      return;
    }

    fs.stat(rec.absPath, (statErr, stats) => {
      if (statErr || !stats.isFile()) {
        sendJson(res, 404, { error: 'File đính kèm đã bị dọn dẹp hoặc không tồn tại.' });
        return;
      }

      const ext = path.extname(rec.storedFilename).toLowerCase();
      const safeImageMime = SAFE_INLINE_IMAGE_MIMES.get(ext);
      const headers = {
        'Content-Length': stats.size,
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; img-src 'self'",
        'Cache-Control': 'private, max-age=86400',
      };

      if (safeImageMime) {
        headers['Content-Type'] = safeImageMime;
      } else {
        headers['Content-Type'] = 'application/octet-stream';
        const asciiFallback = rec.name.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
        headers['Content-Disposition'] = `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(rec.name)}`;
      }

      res.writeHead(200, headers);
      if (req.method === 'HEAD') {
        res.end();
        return;
      }

      const stream = fs.createReadStream(rec.absPath);
      stream.on('error', () => {
        if (!res.writableEnded) res.end();
      });
      stream.pipe(res);
    });
  }

  async function deleteAttachment(id) {
    if (!isSafeId(id)) {
      throw Object.assign(new Error('Mã đính kèm không hợp lệ.'), { statusCode: 400 });
    }
    const rec = recordsMap.get(id);
    if (!rec) {
      throw Object.assign(new Error('Không tìm thấy file đính kèm cần xóa.'), { statusCode: 404 });
    }

    recordsMap.delete(id);
    if (isPathInside(rec.absPath, attachmentsDir)) {
      await fs.promises.unlink(rec.absPath).catch(() => {});
      const dayDir = path.dirname(rec.absPath);
      if (isPathInside(dayDir, attachmentsDir)) {
        await fs.promises.rmdir(dayDir).catch(() => {});
      }
    }

    await persistIndex();
    return true;
  }

  async function getStorageStats() {
    ensureDirSync(attachmentsDir);
    let count = 0;
    let totalBytes = 0;
    const stalePartCutoff = Date.now() - 30 * 60 * 1000;

    const entries = await fs.promises.readdir(attachmentsDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const subDir = path.join(attachmentsDir, entry.name);
      if (!isPathInside(subDir, attachmentsDir)) continue;
      const files = await fs.promises.readdir(subDir, { withFileTypes: true }).catch(() => []);
      for (const f of files) {
        if (!f.isFile()) continue;
        const full = path.join(subDir, f.name);
        const st = await fs.promises.stat(full).catch(() => null);
        if (!st) continue;
        if (f.name.includes('.part.')) {
          if (st.mtimeMs < stalePartCutoff) {
            await fs.promises.unlink(full).catch(() => {});
          }
          continue;
        }
        count += 1;
        totalBytes += st.size;
      }
    }

    return {
      count,
      totalBytes,
      formattedSize: formatBytesHuman(totalBytes),
      attachmentsDir,
    };
  }

  async function cleanupAttachments({ maxAgeDays = 0 } = {}) {
    ensureDirSync(attachmentsDir);
    const days = Math.max(0, Number(maxAgeDays) || 0);
    const cutoffMs = days > 0 ? Date.now() - days * 86400 * 1000 : Infinity;

    let deletedCount = 0;
    let freedBytes = 0;

    const entries = await fs.promises.readdir(attachmentsDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const subDir = path.join(attachmentsDir, entry.name);
      if (!isPathInside(subDir, attachmentsDir)) continue;
      const files = await fs.promises.readdir(subDir, { withFileTypes: true }).catch(() => []);
      for (const f of files) {
        if (!f.isFile()) continue;
        const full = path.join(subDir, f.name);
        const st = await fs.promises.stat(full).catch(() => null);
        if (!st) continue;
        // Không xóa file .part vừa mới mở trong vài phút gần đây (tránh xóa nhầm luồng đang tải lên)
        if (f.name.includes('.part.') && Date.now() - st.mtimeMs < 5 * 60 * 1000) {
          continue;
        }
        if (st.mtimeMs <= cutoffMs) {
          const ok = await fs.promises.unlink(full).then(() => true).catch(() => false);
          if (ok) {
            if (!f.name.includes('.part.')) {
              deletedCount += 1;
              freedBytes += st.size;
            }
          }
        }
      }
      await fs.promises.rmdir(subDir).catch(() => {});
    }

    for (const [id, rec] of Array.from(recordsMap.entries())) {
      const exists = await fs.promises.access(rec.absPath).then(() => true).catch(() => false);
      if (!exists) {
        recordsMap.delete(id);
      }
    }
    await persistIndex();

    const afterStats = await getStorageStats();
    return {
      ok: true,
      deletedCount,
      freedBytes,
      formattedFreed: formatBytesHuman(freedBytes),
      ...afterStats,
    };
  }

  function resolveAttachmentsForPrompt(rawAttachments) {
    if (!Array.isArray(rawAttachments) || rawAttachments.length === 0) {
      return { verifiedAttachments: [], promptPrefix: '' };
    }

    const verifiedAttachments = [];
    const lines = [];

    for (const item of rawAttachments.slice(0, 20)) {
      const id = item && typeof item.id === 'string' ? item.id.trim() : '';
      if (!isSafeId(id)) continue;
      const rec = recordsMap.get(id);
      if (!rec || !isPathInside(rec.absPath, attachmentsDir)) continue;
      if (!fs.existsSync(rec.absPath)) continue;

      verifiedAttachments.push(toClientAttachment(rec));
      const copyNote = rec.cwdCopyPath && fs.existsSync(rec.cwdCopyPath)
        ? ` | Bản sao trong workspace: ${rec.cwdCopyPath}`
        : '';
      lines.push(
        `- "${rec.name}" (${rec.mime}, ${formatBytesHuman(rec.size)}) -> Đường dẫn tuyệt đối: ${rec.absPath}${copyNote}`
      );
    }

    if (lines.length === 0) {
      return { verifiedAttachments: [], promptPrefix: '' };
    }

    const promptPrefix =
      `[TỆP ĐÍNH KÈM NGƯỜI DÙNG GỬI KÈM]\n` +
      `${lines.join('\n')}\n` +
      `(Lưu ý: Thư mục đính kèm đã được cấp quyền đọc. Hãy dùng công cụ read_file trên đường dẫn tuyệt đối ở trên để đọc nội dung hoặc xem hình ảnh khi xử lý yêu cầu.)`;

    return { verifiedAttachments, promptPrefix };
  }

  return {
    getAttachmentsDir: () => attachmentsDir,
    handleStreamUpload,
    handleServeAttachmentFile,
    deleteAttachment,
    getStorageStats,
    cleanupAttachments,
    resolveAttachmentsForPrompt,
  };
}

module.exports = {
  DEFAULT_MAX_ATTACHMENT_BYTES,
  createAttachmentsStore,
};
