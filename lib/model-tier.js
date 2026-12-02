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
  if (/(?:^|[-_/:.])orchestrator(?:$|[-_/:.])/i.test(id)) return TIER_HEAVY;
  const match = id.match(/-(minimal|low|medium|high|xhigh|max)$/);
  if (match) return SUFFIX_TO_TIER[match[1]];

  const eff = typeof effort === 'string' ? effort.trim().toLowerCase() : '';
  if (eff === 'low' || eff === 'medium' || eff === 'minimal') return TIER_LIGHT;
  if (eff === 'high' || eff === 'xhigh' || eff === 'max') return TIER_HEAVY;
  // Default gemini-4-hydrogen & gemini-3.8-flash to light tier when no heavy suffix/effort
  if (id === 'gemini-3.8-flash' || id.includes('gemini-4-hydrogen') || id.startsWith('ggai/gemini-3.8-flash')) return TIER_LIGHT;
  return TIER_HEAVY;
}

function tierLabel(tier) {
  return tier === TIER_LIGHT ? 'nhẹ' : 'mạnh';
}

const DEFAULT_LIGHT_MODEL = 'gemini-4-hydrogen-low';
const GEMINI4_HEAVY_FAMILIES = ['gemini-4-carbon', 'gemini-4-neon', 'gemini-4-argon'];
const GGAI_DUAL_ENGINE_MODEL = 'gemini-3.8-flash';

// Dynamic RAM/Swap Scanner (6 tiers, Vivo V60 Lite 8GB Baseline = 2/2)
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
  '1/2': {
    id: 'mobile_4gb',
    label: '4GB Eco (1/2)',
    maxHeavySlots: 1,
    maxLightSlots: 2,
    warmPoolEnabled: false,
    maxIdleWarmWorkers: 0,
    warmPerTier: { heavy: 0, light: 0 },
    idleTimeoutMs: 5 * 60 * 1000,
    allowLightBorrowHeavy: true,
  },
  '1/3': {
    id: 'mobile_6gb',
    label: '6GB / No-Swap (1/3)',
    maxHeavySlots: 1,
    maxLightSlots: 3,
    warmPoolEnabled: true,
    maxIdleWarmWorkers: 1,
    warmPerTier: { heavy: 1, light: 1 },
    idleTimeoutMs: 10 * 60 * 1000,
    allowLightBorrowHeavy: true,
  },
  '2/6': {
    id: 'vivo_8gb_baseline',
    label: '8GB+Swap Baseline (2/6)',
    maxHeavySlots: 2,
    maxLightSlots: 6,
    warmPoolEnabled: true,
    maxIdleWarmWorkers: 2,
    warmPerTier: { heavy: 1, light: 2 },
    idleTimeoutMs: 12 * 60 * 1000,
    allowLightBorrowHeavy: true,
  },
  '3/6': {
    id: 'mobile_12gb',
    label: '12GB High (3/6)',
    maxHeavySlots: 3,
    maxLightSlots: 6,
    warmPoolEnabled: true,
    maxIdleWarmWorkers: 3,
    warmPerTier: { heavy: 2, light: 3 },
    idleTimeoutMs: 15 * 60 * 1000,
    allowLightBorrowHeavy: true,
  },
  '4/8': {
    id: 'mobile_16gb',
    label: '16GB+ Flagship (4/8)',
    maxHeavySlots: 4,
    maxLightSlots: 8,
    warmPoolEnabled: true,
    maxIdleWarmWorkers: 4,
    warmPerTier: { heavy: 2, light: 4 },
    idleTimeoutMs: 20 * 60 * 1000,
    allowLightBorrowHeavy: true,
  },
  '6/8': {
    id: 'pc_desktop',
    label: 'PC Mode (6/8)',
    maxHeavySlots: 6,
    maxLightSlots: 8,
    warmPoolEnabled: true,
    maxIdleWarmWorkers: 6,
    warmPerTier: { heavy: 3, light: 6 },
    idleTimeoutMs: 30 * 60 * 1000,
    allowLightBorrowHeavy: true,
  },
};

const LEGACY_PROFILE_ALIASES = {
  '1/1': '1/2',
  '2/2': '2/6',
  '3/3': '3/6',
  '4/4': '4/8',
  '6/6': '6/8',
};

const ESTIMATED_WORKER_RAM_MB = { heavy: 215, light: 185, free: 25 };
const RAM_FLOOR_MB = { warn: 850, critical: 550, spawnHeadroom: 450 };

function normalizeProfileKey(key) {
  const k = String(key || '').trim().toLowerCase();
  if (k === 'auto') return 'auto';
  if (HARDWARE_PROFILES[k]) return k;
  if (LEGACY_PROFILE_ALIASES[k]) return LEGACY_PROFILE_ALIASES[k];
  return '';
}

let _memCache = null;
let _memCacheTs = 0;
function scanSystemMemory({ meminfoText = null, forceRefresh = false } = {}) {
  const now = Date.now();
  if (!meminfoText && !forceRefresh && _memCache && (now - _memCacheTs < 5000)) {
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
  const swapUsedMb = Math.max(0, swapTotalMb - swapFreeMb);
  const swapUsedPercent = swapTotalMb > 0 ? Math.min(100, Math.round((swapUsedMb / swapTotalMb) * 100)) : 0;
  const usedMb = Math.max(0, totalMb - availMb);
  const usedPercent = totalMb > 0 ? Math.min(100, Math.round((usedMb / totalMb) * 100)) : 0;
  const hasProcMem = Boolean(parseKb('MemTotal'));
  const canTrustLowMem = hasProcMem || process.platform !== 'darwin';

  let pressureLevel = 'ok';
  let warnMemoryPressure = false;
  let lowMemoryPressure = false;
  if ((!isTestMockMode() || typeof meminfoText === 'string') && canTrustLowMem && availMb > 0) {
    if (availMb < RAM_FLOOR_MB.critical || (swapTotalMb >= 512 && swapUsedPercent >= 90 && availMb < 900)) {
      pressureLevel = 'critical';
      warnMemoryPressure = true;
      lowMemoryPressure = true;
    } else if (availMb < RAM_FLOOR_MB.warn || (swapTotalMb >= 512 && swapUsedPercent >= 80 && availMb < 1400)) {
      pressureLevel = 'warn';
      warnMemoryPressure = true;
      lowMemoryPressure = false;
    }
  }

  const res = {
    totalMb,
    availMb,
    usedMb,
    usedPercent,
    swapTotalMb,
    swapFreeMb,
    swapUsedMb,
    swapUsedPercent,
    pressureLevel,
    warnMemoryPressure,
    lowMemoryPressure,
  };
  if (!meminfoText) { _memCache = res; _memCacheTs = now; }
  return res;
}

function evaluateRamAdmission({
  tier = 'light',
  isFree = false,
  inFlightSpawns = 0,
  activeWorkers = 0,
  meminfoText = null,
  forceRefresh = true,
} = {}) {
  const mem = scanSystemMemory({ meminfoText, forceRefresh });
  if (isTestMockMode() && !meminfoText) {
    return { allowed: true, pressureLevel: 'ok', projectedAvailMb: mem.availMb, memory: mem };
  }
  if (activeWorkers === 0) {
    return { allowed: true, pressureLevel: mem.pressureLevel, projectedAvailMb: mem.availMb, memory: mem };
  }
  if (isFree) {
    if (mem.availMb > 0 && mem.availMb < 220) {
      return {
        allowed: false,
        reason: 'low_memory_pressure',
        pressureLevel: mem.pressureLevel,
        projectedAvailMb: mem.availMb,
        memory: mem,
      };
    }
    return { allowed: true, pressureLevel: mem.pressureLevel, projectedAvailMb: mem.availMb, memory: mem };
  }

  const workerCost = ESTIMATED_WORKER_RAM_MB[tier] || 185;
  const projectedAvailMb = mem.availMb - (Math.max(0, inFlightSpawns) * 185) - workerCost;
  if (mem.availMb > 0 && (mem.lowMemoryPressure || projectedAvailMb < RAM_FLOOR_MB.spawnHeadroom)) {
    return {
      allowed: false,
      reason: 'low_memory_pressure',
      pressureLevel: mem.pressureLevel,
      projectedAvailMb,
      memory: mem,
    };
  }
  return { allowed: true, pressureLevel: mem.pressureLevel, projectedAvailMb, memory: mem };
}

function resolveHardwareProfile({ overrideMode = 'auto', meminfoText = null, isDesktopPc = null, forceRefresh = false } = {}) {
  const mem = scanSystemMemory({ meminfoText, forceRefresh });
  const normOverride = normalizeProfileKey(overrideMode) || 'auto';
  if (normOverride !== 'auto' && HARDWARE_PROFILES[normOverride]) {
    const base = HARDWARE_PROFILES[normOverride];
    return {
      ...base,
      warmPerTier: { ...base.warmPerTier },
      effectiveHeavySlots: base.maxHeavySlots,
      effectiveLightSlots: base.maxLightSlots,
      tierKey: normOverride,
      overrideMode: normOverride,
      memory: mem,
    };
  }
  if (isTestMockMode() && !meminfoText && isDesktopPc === null) {
    return {
      id: 'test_mock_baseline',
      label: 'Test Mock Baseline (2/2)',
      maxHeavySlots: 2,
      maxLightSlots: 2,
      effectiveHeavySlots: 2,
      effectiveLightSlots: 2,
      warmPoolEnabled: true,
      maxIdleWarmWorkers: 2,
      warmPerTier: { heavy: 2, light: 2 },
      idleTimeoutMs: 60 * 60 * 1000,
      allowLightBorrowHeavy: false,
      tierKey: '2/2',
      overrideMode: 'auto',
      memory: mem,
    };
  }
  const desktop = typeof isDesktopPc === 'boolean' ? isDesktopPc : detectRuntimeEnvironment().isDesktopPc;
  let tierKey = '2/6';
  if (desktop) {
    tierKey = '6/8';
  } else if (mem.totalMb <= 4500) {
    tierKey = '1/2';
  } else if (mem.totalMb <= 6400) {
    tierKey = '1/3';
  } else if (mem.totalMb <= 9500) {
    const hasSwap = mem.swapTotalMb >= 512 || mem.swapFreeMb >= 256;
    tierKey = hasSwap ? '2/6' : '1/3';
  } else if (mem.totalMb <= 13500) {
    tierKey = '3/6';
  } else {
    tierKey = '4/8';
  }

  const base = HARDWARE_PROFILES[tierKey];
  let effectiveHeavySlots = base.maxHeavySlots;
  let effectiveLightSlots = base.maxLightSlots;
  let warmPoolEnabled = base.warmPoolEnabled;
  let maxIdleWarmWorkers = base.maxIdleWarmWorkers;

  if (normOverride === 'auto' && mem.availMb > 0 && (!isTestMockMode() || meminfoText)) {
    if (mem.pressureLevel === 'critical') {
      effectiveHeavySlots = Math.min(base.maxHeavySlots, 1);
      effectiveLightSlots = Math.min(base.maxLightSlots, 2);
      warmPoolEnabled = false;
      maxIdleWarmWorkers = 0;
    } else if (mem.pressureLevel === 'warn') {
      maxIdleWarmWorkers = 0;
      effectiveLightSlots = Math.min(base.maxLightSlots, Math.max(2, Math.floor((mem.availMb - 450) / 185) + 1));
    }
  }

  return {
    ...base,
    warmPerTier: { ...base.warmPerTier },
    effectiveHeavySlots,
    effectiveLightSlots,
    warmPoolEnabled,
    maxIdleWarmWorkers,
    tierKey,
    overrideMode: 'auto',
    memory: mem,
  };
}

module.exports = {
  HARDWARE_PROFILES,
  LEGACY_PROFILE_ALIASES,
  normalizeProfileKey,
  ESTIMATED_WORKER_RAM_MB,
  RAM_FLOOR_MB,
  scanSystemMemory,
  evaluateRamAdmission,
  resolveHardwareProfile,
  isTestMockMode,
  TIER_HEAVY,
  TIER_LIGHT,
  DEFAULT_LIGHT_MODEL,
  GEMINI4_HEAVY_FAMILIES,
  GGAI_DUAL_ENGINE_MODEL,
  getModelTier,
  tierLabel,
};
