'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { writeJsonAtomic, readJsonSafeSync } = require('./storage');

const MAX_SAMPLES = 200;
const MAX_SNAPSHOTS = 30;

function safeDeltaPct(beforeVal, afterVal) {
  if (!Number.isFinite(beforeVal) || beforeVal <= 0 || !Number.isFinite(afterVal)) {
    return null;
  }
  return Math.round(((afterVal - beforeVal) / beforeVal) * 1000) / 10;
}

function computeGroupMetrics(group) {
  const list = Array.isArray(group) ? group : [];
  const sampleCount = list.length;
  if (sampleCount === 0) {
    return {
      sampleCount: 0,
      avgElapsedMs: 0,
      avgInputTokens: 0,
      avgOutputTokens: 0,
      avgCacheReadTokens: 0,
      cacheHitPct: 0,
      avgToolCount: 0,
    };
  }

  let sumElapsed = 0;
  let sumInput = 0;
  let sumOutput = 0;
  let sumCacheRead = 0;
  let sumTools = 0;

  for (const s of list) {
    sumElapsed += Number(s.elapsedMs) || 0;
    sumInput += Number(s.inputTokens) || 0;
    sumOutput += Number(s.outputTokens) || 0;
    sumCacheRead += Number(s.cacheReadTokens) || 0;
    sumTools += Number(s.toolCount) || 0;
  }

  const denom = Math.max(1, sumInput + sumCacheRead);
  return {
    sampleCount,
    avgElapsedMs: Math.round(sumElapsed / sampleCount),
    avgInputTokens: Math.round(sumInput / sampleCount),
    avgOutputTokens: Math.round(sumOutput / sampleCount),
    avgCacheReadTokens: Math.round(sumCacheRead / sampleCount),
    cacheHitPct: Math.round((sumCacheRead / denom) * 1000) / 10,
    avgToolCount: Math.round((sumTools / sampleCount) * 10) / 10,
  };
}

function aggregateComparison(samples, { pluginName = '', pivotTs = 0 } = {}) {
  const list = Array.isArray(samples) ? samples.slice() : [];
  const cleanPlugin = String(pluginName || '').trim();
  const cleanPivot = Number(pivotTs) || 0;

  let mode = 'all';
  let beforeGroup = [];
  let afterGroup = [];

  if (cleanPivot > 0) {
    mode = 'pivot';
    beforeGroup = list.filter((s) => (Number(s.ts) || 0) < cleanPivot);
    afterGroup = list.filter((s) => (Number(s.ts) || 0) >= cleanPivot);
  } else if (cleanPlugin) {
    mode = 'plugin_presence';
    beforeGroup = list.filter(
      (s) => !Array.isArray(s.enabledPlugins) || !s.enabledPlugins.includes(cleanPlugin)
    );
    afterGroup = list.filter(
      (s) => Array.isArray(s.enabledPlugins) && s.enabledPlugins.includes(cleanPlugin)
    );
  } else {
    mode = 'all';
    if (list.length >= 2) {
      const mid = Math.floor(list.length / 2);
      beforeGroup = list.slice(0, mid);
      afterGroup = list.slice(mid);
    } else {
      beforeGroup = [];
      afterGroup = list;
    }
  }

  const before = computeGroupMetrics(beforeGroup);
  const after = computeGroupMetrics(afterGroup);

  return {
    ok: true,
    pluginName: cleanPlugin,
    pivotTs: cleanPivot,
    mode,
    before,
    after,
    deltaPct: {
      elapsedMs: safeDeltaPct(before.avgElapsedMs, after.avgElapsedMs),
      inputTokens: safeDeltaPct(before.avgInputTokens, after.avgInputTokens),
      outputTokens: safeDeltaPct(before.avgOutputTokens, after.avgOutputTokens),
      cacheHitPct: safeDeltaPct(before.cacheHitPct, after.cacheHitPct),
      toolCount: safeDeltaPct(before.avgToolCount, after.avgToolCount),
    },
    lowSampleWarning: before.sampleCount < 3 || after.sampleCount < 3,
  };
}

function measureCmdLatency(bin, args, timeoutMs = 5000) {
  return new Promise((resolve) => {
    const start = Date.now();
    execFile(bin, args, { timeout: timeoutMs }, (err) => {
      resolve({
        ok: !err,
        elapsedMs: Math.max(1, Date.now() - start),
      });
    });
  });
}

function createRepoBenchmark({
  dataDir,
  getEnabledPlugins = null,
  execRegistry = null,
  repoManager = null,
  agyBin = '/root/.local/bin/agy',
} = {}) {
  const benchFile = dataDir ? path.join(dataDir, 'repo-benchmarks.json') : '';
  const initial = benchFile ? readJsonSafeSync(benchFile, { samples: [], snapshots: [] }) : { samples: [], snapshots: [] };
  const store = {
    samples: Array.isArray(initial.samples) ? initial.samples.slice(-MAX_SAMPLES) : [],
    snapshots: Array.isArray(initial.snapshots) ? initial.snapshots.slice(-MAX_SNAPSHOTS) : [],
  };

  function persist() {
    if (!benchFile) return;
    writeJsonAtomic(benchFile, store).catch(() => {});
  }

  function readEnabledPluginsSafe() {
    if (typeof getEnabledPlugins === 'function') {
      try {
        const res = getEnabledPlugins();
        return Array.isArray(res) ? res : [];
      } catch {
        return [];
      }
    }
    if (repoManager && typeof repoManager.getEnabledPluginNamesSync === 'function') {
      return repoManager.getEnabledPluginNamesSync();
    }
    return [];
  }

  function recordTurnSample(sample) {
    if (!sample || typeof sample !== 'object') return null;
    const entry = {
      ts: Number(sample.ts) || Date.now(),
      elapsedMs: Math.max(0, Number(sample.elapsedMs) || 0),
      toolCount: Math.max(0, Number(sample.toolCount) || 0),
      inputTokens: Math.max(0, Number(sample.inputTokens) || 0),
      outputTokens: Math.max(0, Number(sample.outputTokens) || 0),
      cacheReadTokens: Math.max(0, Number(sample.cacheReadTokens) || 0),
      thinkingTokens: Math.max(0, Number(sample.thinkingTokens) || 0),
      contextTokens: Math.max(0, Number(sample.contextTokens) || 0),
      model: String(sample.model || ''),
      effort: String(sample.effort || ''),
      enabledPlugins: Array.isArray(sample.enabledPlugins)
        ? sample.enabledPlugins
        : readEnabledPluginsSafe(),
    };
    store.samples.push(entry);
    if (store.samples.length > MAX_SAMPLES) {
      store.samples = store.samples.slice(-MAX_SAMPLES);
    }
    persist();
    return entry;
  }

  function getOverview() {
    return {
      ok: true,
      sampleCount: store.samples.length,
      snapshots: store.snapshots,
      enabledPlugins: readEnabledPluginsSafe(),
      latestSummary: aggregateComparison(store.samples),
    };
  }

  function compare({ pluginName = '', pivotTs = 0 } = {}) {
    return aggregateComparison(store.samples, { pluginName, pivotTs });
  }

  async function takeSnapshot({ label = '', target = '' } = {}) {
    const enabledPlugins = readEnabledPluginsSafe();
    const binToMeasure = fs.existsSync(agyBin) ? agyBin : process.execPath;
    const argsToMeasure = binToMeasure === agyBin ? ['--version'] : ['-e', 'process.exit(0)'];
    const probe = await measureCmdLatency(binToMeasure, argsToMeasure, 5000);

    const snapshot = {
      id: `snap_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      ts: Date.now(),
      label: String(label || `Snapshot (${enabledPlugins.length} plugins)`),
      target: String(target || ''),
      cliStartupMs: probe.elapsedMs,
      cliOk: probe.ok,
      enabledPlugins,
      enabledCount: enabledPlugins.length,
      sampleCount: store.samples.length,
    };

    store.snapshots.push(snapshot);
    if (store.snapshots.length > MAX_SNAPSHOTS) {
      store.snapshots = store.snapshots.slice(-MAX_SNAPSHOTS);
    }
    persist();
    return { ok: true, snapshot };
  }

  async function runAbCheck({ pluginName } = {}) {
    const name = String(pluginName || '').trim();
    if (!name) {
      const err = new Error('Thiếu tên plugin cần đo A/B');
      err.statusCode = 400;
      throw err;
    }
    if (execRegistry && typeof execRegistry.activeTurnCount === 'function' && execRegistry.activeTurnCount() > 0) {
      const err = new Error('Không thể chạy A/B check khi đang có lượt chat hoạt động');
      err.statusCode = 409;
      throw err;
    }
    if (!repoManager || typeof repoManager.togglePlugin !== 'function') {
      const err = new Error('repoManager chưa sẵn sàng để bật/tắt plugin');
      err.statusCode = 500;
      throw err;
    }

    const enabledList = readEnabledPluginsSafe();
    const wasEnabled = enabledList.includes(name);
    const binToMeasure = fs.existsSync(agyBin) ? agyBin : process.execPath;
    const argsToMeasure = binToMeasure === agyBin ? ['--version'] : ['-e', 'process.exit(0)'];

    const beforeProbe = await measureCmdLatency(binToMeasure, argsToMeasure, 5000);
    let afterProbe = beforeProbe;

    try {
      await repoManager.togglePlugin({ name, enabled: !wasEnabled });
      afterProbe = await measureCmdLatency(binToMeasure, argsToMeasure, 5000);
    } finally {
      try {
        await repoManager.togglePlugin({ name, enabled: wasEnabled });
      } catch {
        // best-effort restore
      }
    }

    return {
      ok: true,
      pluginName: name,
      beforeMs: beforeProbe.elapsedMs,
      afterMs: afterProbe.elapsedMs,
      deltaPct: safeDeltaPct(beforeProbe.elapsedMs, afterProbe.elapsedMs),
      restored: true,
    };
  }

  return {
    recordTurnSample,
    getOverview,
    compare,
    takeSnapshot,
    runAbCheck,
  };
}

module.exports = {
  createRepoBenchmark,
  aggregateComparison,
};
