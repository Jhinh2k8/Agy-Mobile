// Copyright (c) 2026 Jhinh2k8 (Pocket AGY). Non-Commercial Use Only.
'use strict';

/**
 * Phân hạng model theo mức suy nghĩ (effort) nằm ở hậu tố ID:
 *   -low, -medium            -> 'light' (nhẹ)
 *   -high, -xhigh, -max      -> 'heavy' (mạnh)
 * ID không có hậu tố (Auto, gemini-pro-orchestrator...) -> xét tham số --effort (low/medium => nhẹ),
 * còn lại coi là 'heavy' vì không biết model thật sự chạy ở mức nào.
 */

const TIER_HEAVY = 'heavy';
const TIER_LIGHT = 'light';

const SUFFIX_TO_TIER = {
  minimal: TIER_LIGHT,
  low: TIER_LIGHT,
  medium: TIER_LIGHT,
  high: TIER_HEAVY,
  xhigh: TIER_HEAVY,
  max: TIER_HEAVY,
};

function getModelTier(modelId, effort = '') {
  const id = typeof modelId === 'string' ? modelId.trim().toLowerCase() : '';
  if (id.startsWith('free/')) return TIER_LIGHT;
  const match = id.match(/-(minimal|low|medium|high|xhigh|max)$/);
  if (match) return SUFFIX_TO_TIER[match[1]];

  const eff = typeof effort === 'string' ? effort.trim().toLowerCase() : '';
  if (eff === 'low' || eff === 'medium' || eff === 'minimal') return TIER_LIGHT;
  if (eff === 'high' || eff === 'xhigh' || eff === 'max') return TIER_HEAVY;
  // [CARBON-CHECK: P1-models] Default gemini-4-hydrogen & ggai/gemini-3.8-flash to light tier when no heavy suffix/effort
  if (id.includes('gemini-4-hydrogen') || id.startsWith('ggai/gemini-3.8-flash')) return TIER_LIGHT;
  return TIER_HEAVY;
}

function tierLabel(tier) {
  return tier === TIER_LIGHT ? 'nhẹ' : 'mạnh';
}

const DEFAULT_LIGHT_MODEL = 'gemini-4-hydrogen-low';
const GEMINI4_HEAVY_FAMILIES = ['gemini-4-carbon', 'gemini-4-neon', 'gemini-4-argon'];
const GGAI_DUAL_ENGINE_MODEL = 'gemini-3.8-flash';

// [CARBON-CHECK: P2-ram-scanner] Dynamic RAM/Swap Scanner (6 tiers, Vivo V60 Lite 8GB Baseline = 2/2)
const fs = require('fs');
const os = require('os');
const { detectRuntimeEnvironment } = require('./preflight-check');

function isTestMockMode() {
  if (process.env.POCKET_AGY_TEST_MODE === '1' || process.env.NODE_ENV === 'test') return true;
  const bin = String(process.env.POCKET_AGY_BIN || '').trim();
  if (!bin) return false;
  return /(?:mock|fake|stub|fixture|test|\/tmp\/)/i.test(bin) || /\.(?:js|cjs|mjs|sh)$/i.test(bin);
}

const HARDWARE_PROFILES = {
  '1/1': { id: 'mobile_4gb', label: '4GB Eco (1/1)', maxHeavySlots: 1, maxLightSlots: 1, warmPoolEnabled: false },
  '1/2': { id: 'mobile_6gb', label: '6GB / No-Swap (1/2)', maxHeavySlots: 1, maxLightSlots: 2, warmPoolEnabled: true },
  '2/2': { id: 'vivo_8gb_baseline', label: '8GB+Swap Baseline (2/2)', maxHeavySlots: 2, maxLightSlots: 2, warmPoolEnabled: true },
  '3/3': { id: 'mobile_12gb', label: '12GB High (3/3)', maxHeavySlots: 3, maxLightSlots: 3, warmPoolEnabled: true },
  '4/4': { id: 'mobile_16gb', label: '16GB+ Flagship (4/4)', maxHeavySlots: 4, maxLightSlots: 4, warmPoolEnabled: true },
  '6/6': { id: 'pc_desktop', label: 'PC Mode (6/6)', maxHeavySlots: 6, maxLightSlots: 6, warmPoolEnabled: true },
};

let _memCache = null;
let _memCacheTs = 0;
function scanSystemMemory({ meminfoText = null, forceRefresh = false } = {}) {
  const now = Date.now();
  if (!meminfoText && !forceRefresh && _memCache && (now - _memCacheTs < 15000)) {
    return _memCache;
  }
  let raw = meminfoText;
  if (typeof raw !== 'string') {
    try { raw = fs.readFileSync('/proc/meminfo', 'utf8'); } catch { raw = ''; }
  }
  const parseKb = (key) => {
    const m = raw.match(new RegExp('^' + key + ':\\s+(\\d+)', 'm'));
    return m ? Math.round(Number(m[1]) / 1024) : 0;
  };
  const totalMb = parseKb('MemTotal') || Math.round(os.totalmem() / (1024 * 1024));
  const availMb = parseKb('MemAvailable') || parseKb('MemFree') || Math.round(os.freemem() / (1024 * 1024));
  const swapTotalMb = parseKb('SwapTotal');
  const swapFreeMb = parseKb('SwapFree');
  const usedMb = Math.max(0, totalMb - availMb);
  const usedPercent = totalMb > 0 ? Math.min(100, Math.round((usedMb / totalMb) * 100)) : 0;
  const hasProcMem = Boolean(parseKb('MemTotal'));
  const canTrustLowMem = hasProcMem || process.platform !== 'darwin';
  const lowMemoryPressure = !isTestMockMode() && canTrustLowMem && availMb > 0 && availMb < 260;
  const res = { totalMb, availMb, usedMb, usedPercent, swapTotalMb, swapFreeMb, lowMemoryPressure };
  if (!meminfoText) { _memCache = res; _memCacheTs = now; }
  return res;
}

function resolveHardwareProfile({ overrideMode = 'auto', meminfoText = null, isDesktopPc = null } = {}) {
  const mem = scanSystemMemory({ meminfoText });
  const normOverride = String(overrideMode || 'auto').trim().toLowerCase();
  if (normOverride !== 'auto' && HARDWARE_PROFILES[normOverride]) {
    return { ...HARDWARE_PROFILES[normOverride], tierKey: normOverride, overrideMode: normOverride, memory: mem };
  }
  if (isTestMockMode() && !meminfoText && isDesktopPc === null) {
    return { ...HARDWARE_PROFILES['2/2'], tierKey: '2/2', overrideMode: 'auto', memory: mem };
  }
  const desktop = typeof isDesktopPc === 'boolean' ? isDesktopPc : detectRuntimeEnvironment().isDesktopPc;
  let tierKey = '2/2';
  if (desktop) {
    tierKey = '6/6';
  } else if (mem.totalMb <= 4500) {
    tierKey = '1/1';
  } else if (mem.totalMb <= 6400) {
    tierKey = '1/2';
  } else if (mem.totalMb <= 9500) {
    const hasSwap = mem.swapTotalMb >= 512 || mem.swapFreeMb >= 256;
    tierKey = hasSwap ? '2/2' : '1/2';
  } else if (mem.totalMb <= 13500) {
    tierKey = '3/3';
  } else {
    tierKey = '4/4';
  }
  return { ...HARDWARE_PROFILES[tierKey], tierKey, overrideMode: 'auto', memory: mem };
}

module.exports = {
  HARDWARE_PROFILES,
  scanSystemMemory,
  resolveHardwareProfile, isTestMockMode, TIER_HEAVY, TIER_LIGHT, DEFAULT_LIGHT_MODEL, GEMINI4_HEAVY_FAMILIES, GGAI_DUAL_ENGINE_MODEL, getModelTier, tierLabel };
