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
module.exports = { TIER_HEAVY, TIER_LIGHT, DEFAULT_LIGHT_MODEL, GEMINI4_HEAVY_FAMILIES, GGAI_DUAL_ENGINE_MODEL, getModelTier, tierLabel };
