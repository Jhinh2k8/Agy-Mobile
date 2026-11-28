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
  return TIER_HEAVY;
}

function tierLabel(tier) {
  return tier === TIER_LIGHT ? 'nhẹ' : 'mạnh';
}

module.exports = { TIER_HEAVY, TIER_LIGHT, getModelTier, tierLabel };
