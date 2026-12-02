'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { writeJsonAtomic, readJsonSafeSync, isPathInside } = require('./storage');

const execFileAsync = promisify(execFile);

const PROTECTED_PATHS = [
  '/root/pocket-agy',
  '/root/.gemini/gemini-credentials.json',
  '/root/.pocket-agy/accounts',
];

const MAX_HISTORY_ENTRIES = 100;
const BINARY_NAMES = ['agy', 'rtk', 'tgpt', ',web', ',agy', ',quota', 'atest', ',env'];

function safeRealpath(target) {
  try {
    return fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

async function getDirSizeBytesBoundedAsync(dirPath, maxEntries = 400, maxDepth = 5) {
  let total = 0;
  let count = 0;
  async function walk(curr, depth) {
    if (depth > maxDepth || count >= maxEntries) return;
    let entries;
    try {
      entries = await fs.promises.readdir(curr, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (count >= maxEntries) break;
      count += 1;
      const full = path.join(curr, ent.name);
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        if (ent.name === 'node_modules' || ent.name === '.git') continue;
        await walk(full, depth + 1);
      } else if (ent.isFile()) {
        try {
          const st = await fs.promises.stat(full);
          total += st.size || 0;
        } catch {}
      }
    }
  }
  await walk(dirPath, 0);
  return total;
}

function countDirEntries(dirPath, filterFn = null) {
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    return filterFn ? entries.filter(filterFn).length : entries.length;
  } catch {
    return 0;
  }
}

function readPluginMetadata(pluginDir) {
  const candidates = [
    path.join(pluginDir, 'plugin.json'),
    path.join(pluginDir, '.claude-plugin', 'plugin.json'),
    path.join(pluginDir, 'package.json'),
  ];
  let version = '';
  let sourceUrl = '';
  let mcpFromManifest = 0;
  for (const file of candidates) {
    const parsed = readJsonSafeSync(file, null);
    if (parsed && typeof parsed === 'object') {
      if (!version && typeof parsed.version === 'string') version = parsed.version;
      if (!sourceUrl) {
        if (typeof parsed.repository === 'string') sourceUrl = parsed.repository;
        else if (parsed.repository && typeof parsed.repository.url === 'string') sourceUrl = parsed.repository.url;
        else if (typeof parsed.homepage === 'string') sourceUrl = parsed.homepage;
      }
      if (parsed.mcpServers && typeof parsed.mcpServers === 'object') {
        mcpFromManifest = Math.max(mcpFromManifest, Object.keys(parsed.mcpServers).length);
      }
    }
  }
  const rulesCount = countDirEntries(path.join(pluginDir, 'rules'), (e) => e.isFile());
  const mcpCount = Math.max(mcpFromManifest, countDirEntries(path.join(pluginDir, 'mcp'), (e) => e.isFile() || e.isDirectory()));
  const hooksCount = countDirEntries(path.join(pluginDir, 'hooks'), (e) => e.isFile());
  return { version, sourceUrl, rulesCount, mcpCount, hooksCount };
}

function findBinaryInfo(binName, agyBin) {
  if (binName === 'agy' && agyBin) {
    const exists = fs.existsSync(agyBin);
    if (exists) return { name: binName, path: agyBin, exists: true };
  }
  const searchDirs = Array.from(
    new Set([
      '/root/.local/bin',
      '/usr/local/bin',
      '/usr/bin',
      ...(String(process.env.PATH || '').split(path.delimiter).filter(Boolean)),
    ])
  );
  for (const dir of searchDirs) {
    const candidate = path.join(dir, binName);
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return { name: binName, path: candidate, exists: true };
      }
    } catch {}
  }
  return { name: binName, path: '', exists: false };
}

function createRepoManager({
  dataDir,
  pluginsDir = '/root/.gemini/config/plugins',
  reposRoot = '/root',
  agyBin = '/root/.local/bin/agy',
  marketplace = null,
  benchmark = null,
} = {}) {
  const historyFile = path.join(dataDir, 'repo-history.json');
  let enabledPluginsCache = null;
  let cachedRepos = null;
  let cachedBinaries = null;

  function loadHistoryEntries() {
    const saved = readJsonSafeSync(historyFile, { entries: [] });
    return saved && Array.isArray(saved.entries) ? saved.entries : [];
  }

  async function appendHistoryEntry(entry) {
    const entries = loadHistoryEntries();
    const record = {
      id: `hist_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
      ts: Date.now(),
      ...entry,
    };
    entries.unshift(record);
    if (entries.length > MAX_HISTORY_ENTRIES) entries.length = MAX_HISTORY_ENTRIES;
    await writeJsonAtomic(historyFile, { entries });
    return record;
  }

  function validateRemovablePath(targetPath) {
    if (typeof targetPath !== 'string' || !targetPath.trim()) {
      return { ok: false, error: 'Đường dẫn không hợp lệ.' };
    }
    const raw = targetPath.trim();
    if (raw.includes('\0') || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(raw)) {
      return { ok: false, error: 'Đường dẫn chứa ký tự không an toàn.' };
    }
    const resolvedPre = path.resolve(raw);
    for (const prot of PROTECTED_PATHS) {
      const realProt = safeRealpath(prot);
      if (
        resolvedPre === prot ||
        isPathInside(resolvedPre, prot) ||
        resolvedPre === realProt ||
        isPathInside(resolvedPre, realProt)
      ) {
        return { ok: false, error: `Đường dẫn được bảo vệ: ${prot}` };
      }
    }
    if (!fs.existsSync(raw)) {
      return { ok: false, error: 'Đường dẫn không tồn tại.' };
    }

    let realTarget;
    try {
      realTarget = fs.realpathSync(raw);
    } catch {
      return { ok: false, error: 'Không thể phân giải đường dẫn thực.' };
    }

    const realPluginsDir = safeRealpath(pluginsDir);
    const realReposRoot = safeRealpath(reposRoot);

    if (realTarget === realPluginsDir || realTarget === realReposRoot) {
      return { ok: false, error: 'Không được phép xóa thư mục gốc.' };
    }

    for (const prot of PROTECTED_PATHS) {
      const realProt = safeRealpath(prot);
      if (realTarget === realProt || isPathInside(realTarget, realProt) || isPathInside(realProt, realTarget)) {
        return { ok: false, error: `Đường dẫn được bảo vệ: ${prot}` };
      }
    }

    const insidePlugins = isPathInside(realTarget, realPluginsDir);
    const insideRepos = isPathInside(realTarget, realReposRoot);
    if (!insidePlugins && !insideRepos) {
      return { ok: false, error: 'Đường dẫn nằm ngoài phạm vi pluginsDir/reposRoot.' };
    }

    return { ok: true, realPath: realTarget };
  }

  async function queryAgyPlugins() {
    if (!agyBin || !fs.existsSync(agyBin)) return new Map();
    try {
      const { stdout } = await execFileAsync(agyBin, ['plugin', 'list', '--json'], { timeout: 8000 });
      const parsed = JSON.parse(String(stdout || '[]'));
      const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed.plugins) ? parsed.plugins : [];
      const map = new Map();
      for (const item of list) {
        if (item && item.name) {
          map.set(String(item.name), {
            enabled: item.enabled !== false,
            version: typeof item.version === 'string' ? item.version : '',
            sourceUrl: typeof item.source === 'string' ? item.source : (typeof item.url === 'string' ? item.url : ''),
          });
        }
      }
      return map;
    } catch {
      return new Map();
    }
  }

  async function scanPluginsList() {
    const agyMap = await queryAgyPlugins();
    const plugins = [];
    const seenPlugins = new Set();

    let pluginEntries = [];
    try {
      pluginEntries = await fs.promises.readdir(pluginsDir, { withFileTypes: true });
    } catch {
      pluginEntries = [];
    }

    for (const ent of pluginEntries) {
      if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
      const pPath = path.join(pluginsDir, ent.name);
      const meta = readPluginMetadata(pPath);
      const cliInfo = agyMap.get(ent.name);
      const enabled = cliInfo ? cliInfo.enabled : !fs.existsSync(path.join(pPath, '.disabled'));
      seenPlugins.add(ent.name);
      plugins.push({
        name: ent.name,
        enabled,
        version: meta.version || (cliInfo && cliInfo.version) || '',
        path: pPath,
        rulesCount: meta.rulesCount,
        mcpCount: meta.mcpCount,
        hooksCount: meta.hooksCount,
        sourceUrl: meta.sourceUrl || (cliInfo && cliInfo.sourceUrl) || '',
        sizeBytes: await getDirSizeBytesBoundedAsync(pPath),
      });
    }

    for (const [name, cliInfo] of agyMap.entries()) {
      if (seenPlugins.has(name)) continue;
      plugins.push({
        name,
        enabled: cliInfo.enabled,
        version: cliInfo.version || '',
        path: path.join(pluginsDir, name),
        rulesCount: 0,
        mcpCount: 0,
        hooksCount: 0,
        sourceUrl: cliInfo.sourceUrl || '',
        sizeBytes: 0,
      });
    }

    enabledPluginsCache = plugins.filter((p) => p.enabled).map((p) => p.name);
    return plugins;
  }

  async function inspectSingleGitRepo(ent) {
    const rPath = path.join(reposRoot, ent.name);
    const [bRes, sRes, uRes, sizeBytes] = await Promise.all([
      execFileAsync('git', ['-C', rPath, 'rev-parse', '--abbrev-ref', 'HEAD'], { timeout: 4000 }).catch(() => null),
      execFileAsync('git', ['-C', rPath, 'status', '--porcelain'], { timeout: 4000 }).catch(() => null),
      execFileAsync('git', ['-C', rPath, 'config', '--get', 'remote.origin.url'], { timeout: 4000 }).catch(() => null),
      getDirSizeBytesBoundedAsync(rPath),
    ]);

    const branch = bRes ? String(bRes.stdout || '').trim() : '';
    const dirtyCount = sRes
      ? String(sRes.stdout || '').split('\n').filter((l) => l.trim().length > 0).length
      : 0;
    const remoteUrl = uRes ? String(uRes.stdout || '').trim() : '';

    const realRepo = safeRealpath(rPath);
    const isProtected = PROTECTED_PATHS.some((p) => {
      const realProt = safeRealpath(p);
      return realRepo === realProt || isPathInside(realRepo, realProt);
    });

    return {
      name: ent.name,
      path: rPath,
      branch,
      dirtyCount,
      isProtected,
      remoteUrl,
      sizeBytes,
    };
  }

  async function scanGitRepos() {
    let repoEntries = [];
    try {
      repoEntries = await fs.promises.readdir(reposRoot, { withFileTypes: true });
    } catch {
      repoEntries = [];
    }

    const gitEntries = [];
    for (const ent of repoEntries) {
      if (!ent.isDirectory()) continue;
      if (fs.existsSync(path.join(reposRoot, ent.name, '.git'))) {
        gitEntries.push(ent);
      }
    }

    const repos = [];
    const BATCH_SIZE = 4;
    for (let i = 0; i < gitEntries.length; i += BATCH_SIZE) {
      const batch = gitEntries.slice(i, i + BATCH_SIZE);
      const res = await Promise.all(batch.map((ent) => inspectSingleGitRepo(ent)));
      repos.push(...res);
    }
    cachedRepos = repos;
    return repos;
  }

  function buildEnvironmentPayload(plugins, repos, binaries) {
    const activePlugins = plugins.filter((p) => p.enabled).length;
    return {
      ok: true,
      scannedAt: Date.now(),
      plugins,
      repos,
      binaries,
      summary: {
        activePlugins,
        totalPlugins: plugins.length,
        totalRepos: repos.length,
        totalBinaries: binaries.filter((b) => b.exists).length,
      },
    };
  }

  async function scanEnvironment() {
    const [plugins, repos] = await Promise.all([scanPluginsList(), scanGitRepos()]);
    const binaries = BINARY_NAMES.map((b) => findBinaryInfo(b, agyBin));
    cachedBinaries = binaries;
    return buildEnvironmentPayload(plugins, repos, binaries);
  }

  async function togglePlugin({ name, enabled } = {}) {
    const cleanName = String(name || '').trim();
    if (!cleanName || !/^[a-zA-Z0-9._-]+$/.test(cleanName)) {
      throw Object.assign(new Error('Tên plugin không hợp lệ.'), { statusCode: 400 });
    }
    const nextEnabled = Boolean(enabled);
    await execFileAsync(agyBin, ['plugin', nextEnabled ? 'enable' : 'disable', cleanName], { timeout: 8000 });

    if (Array.isArray(enabledPluginsCache)) {
      const set = new Set(enabledPluginsCache);
      if (nextEnabled) set.add(cleanName);
      else set.delete(cleanName);
      enabledPluginsCache = Array.from(set);
    }

    const historyEntry = await appendHistoryEntry({
      action: nextEnabled ? 'enable' : 'disable',
      type: 'plugin',
      name: cleanName,
    });
    const plugins = await scanPluginsList();
    const repos = cachedRepos || (await scanGitRepos());
    const binaries = cachedBinaries || (cachedBinaries = BINARY_NAMES.map((b) => findBinaryInfo(b, agyBin)));
    const environment = buildEnvironmentPayload(plugins, repos, binaries);
    return { ok: true, name: cleanName, enabled: nextEnabled, historyEntry, environment };
  }

  async function updateRepo({ name, path: targetPath } = {}) {
    const rawPath = String(targetPath || (name ? path.join(reposRoot, String(name)) : '')).trim();
    if (!rawPath || rawPath.includes('\0') || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(rawPath)) {
      throw Object.assign(new Error('Đường dẫn repo không hợp lệ.'), { statusCode: 400 });
    }
    if (!fs.existsSync(rawPath)) {
      throw Object.assign(new Error('Thư mục repo không tồn tại.'), { statusCode: 404 });
    }
    const realPath = fs.realpathSync(rawPath);
    const realReposRoot = safeRealpath(reposRoot);
    if (!isPathInside(realPath, realReposRoot) || !fs.existsSync(path.join(realPath, '.git'))) {
      throw Object.assign(new Error('Đường dẫn không phải Git repo hợp lệ.'), { statusCode: 400 });
    }

    const statusRes = await execFileAsync('git', ['-C', realPath, 'status', '--porcelain'], { timeout: 4000 });
    if (String(statusRes.stdout || '').trim()) {
      throw Object.assign(new Error('Repo đang có thay đổi chưa commit (dirty), không thể cập nhật.'), { statusCode: 409 });
    }

    const pullRes = await execFileAsync('git', ['-C', realPath, 'pull', '--ff-only'], { timeout: 15000 });
    const output = String(pullRes.stdout || pullRes.stderr || '').trim();
    const repoName = String(name || path.basename(realPath));
    const historyEntry = await appendHistoryEntry({
      action: 'update',
      type: 'repo',
      name: repoName,
      path: realPath,
    });
    return { ok: true, name: repoName, path: realPath, output, historyEntry };
  }

  async function removeItem({ type, name, path: targetPath, reason = '' } = {}) {
    if (type !== 'plugin' && type !== 'repo') {
      throw Object.assign(new Error('Loại item phải là plugin hoặc repo.'), { statusCode: 400 });
    }
    const cleanName = String(name || '').trim();
    const candidatePath = targetPath
      ? String(targetPath).trim()
      : cleanName
      ? path.join(type === 'plugin' ? pluginsDir : reposRoot, cleanName)
      : '';

    const validation = validateRemovablePath(candidatePath);
    if (!validation.ok) {
      throw Object.assign(new Error(validation.error), { statusCode: 403 });
    }

    let version = '';
    let sourceUrl = '';
    if (type === 'plugin') {
      const meta = readPluginMetadata(validation.realPath);
      version = meta.version;
      sourceUrl = meta.sourceUrl;
      if (cleanName && /^[a-zA-Z0-9._-]+$/.test(cleanName)) {
        try {
          await execFileAsync(agyBin, ['plugin', 'disable', cleanName], { timeout: 5000 });
        } catch {}
      }
    } else {
      try {
        const uRes = await execFileAsync('git', ['-C', validation.realPath, 'config', '--get', 'remote.origin.url'], { timeout: 4000 });
        sourceUrl = String(uRes.stdout || '').trim();
      } catch {}
    }

    fs.rmSync(validation.realPath, { recursive: true, force: true });
    if (type === 'plugin' && Array.isArray(enabledPluginsCache)) {
      enabledPluginsCache = enabledPluginsCache.filter((n) => n !== cleanName);
    }

    const itemName = cleanName || path.basename(validation.realPath);
    const historyEntry = await appendHistoryEntry({
      action: 'remove',
      type,
      name: itemName,
      path: validation.realPath,
      reason: String(reason || '').trim().slice(0, 300),
      version,
      sourceUrl,
      installTarget: sourceUrl || itemName,
    });

    return {
      ok: true,
      removed: { type, name: itemName, path: validation.realPath },
      historyEntry,
    };
  }

  function getHistory({ limit = 50 } = {}) {
    const n = Math.max(1, Math.min(100, Number(limit) || 50));
    const entries = loadHistoryEntries().slice(0, n);
    return { ok: true, entries };
  }

  async function reinstallFromHistory({ historyId, confirm = false } = {}) {
    if (confirm !== true) {
      throw Object.assign(new Error('Yêu cầu xác nhận confirm=true trước khi cài lại.'), { statusCode: 400 });
    }
    const entries = loadHistoryEntries();
    const entry = entries.find((e) => e && e.id === historyId);
    if (!entry) {
      throw Object.assign(new Error('Không tìm thấy mục lịch sử yêu cầu.'), { statusCode: 404 });
    }

    if (marketplace && typeof marketplace.evaluateCompatibility === 'function') {
      const compat = marketplace.evaluateCompatibility({
        name: entry.name,
        sourceUrl: entry.sourceUrl || '',
        url: entry.sourceUrl || '',
        type: entry.type,
      });
      if (compat && compat.blocked === true) {
        throw Object.assign(
          new Error((compat.reasons && compat.reasons.join('; ')) || 'Mục này bị chặn bởi quy tắc tương thích.'),
          { statusCode: 403 }
        );
      }
    }

    const installTarget = String(entry.sourceUrl || entry.installTarget || entry.name || '').trim();
    const isValidHttps = /^https:\/\/[^\s"'`$;|&<>]+$/.test(installTarget);
    const isValidSlug = /^[a-zA-Z0-9._/@:-]+$/.test(installTarget) && !installTarget.includes('..');
    if (!installTarget || (!isValidHttps && !isValidSlug)) {
      throw Object.assign(new Error('Nguồn cài đặt lại không hợp lệ hoặc không an toàn.'), { statusCode: 400 });
    }

    if (entry.type === 'plugin') {
      await execFileAsync(agyBin, ['plugin', 'install', installTarget], { timeout: 30000 });
    } else if (entry.type === 'repo') {
      if (!isValidHttps) {
        throw Object.assign(new Error('Repo không có URL https:// hợp lệ để clone lại.'), { statusCode: 400 });
      }
      const targetName = String(entry.name || '').replace(/[^a-zA-Z0-9._-]/g, '');
      if (!targetName) {
        throw Object.assign(new Error('Tên repo không hợp lệ.'), { statusCode: 400 });
      }
      const destDir = path.join(reposRoot, targetName);
      if (fs.existsSync(destDir)) {
        throw Object.assign(new Error(`Thư mục đích đã tồn tại: ${destDir}`), { statusCode: 409 });
      }
      await execFileAsync('git', ['clone', installTarget, destDir], { timeout: 30000 });
    } else {
      throw Object.assign(new Error('Loại mục lịch sử không hỗ trợ cài lại.'), { statusCode: 400 });
    }

    const historyEntry = await appendHistoryEntry({
      action: 'reinstall',
      type: entry.type,
      name: entry.name,
      sourceUrl: entry.sourceUrl || '',
      installTarget,
      fromHistoryId: entry.id,
    });

    return {
      ok: true,
      restored: { type: entry.type, name: entry.name, target: installTarget },
      historyEntry,
    };
  }

  function getEnabledPluginNamesSync() {
    if (Array.isArray(enabledPluginsCache)) return enabledPluginsCache.slice();
    try {
      const entries = fs.readdirSync(pluginsDir, { withFileTypes: true });
      const out = [];
      for (const ent of entries) {
        if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
        if (!fs.existsSync(path.join(pluginsDir, ent.name, '.disabled'))) {
          out.push(ent.name);
        }
      }
      return out;
    } catch {
      return [];
    }
  }

  return {
    validateRemovablePath,
    scanEnvironment,
    togglePlugin,
    updateRepo,
    removeItem,
    getHistory,
    reinstallFromHistory,
    getEnabledPluginNamesSync,
    benchmarkRef: benchmark || null,
  };
}

module.exports = { createRepoManager, PROTECTED_PATHS };
