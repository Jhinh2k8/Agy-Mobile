// Copyright (c) 2026 Jhinh2k8 (Pocket AGY). Non-Commercial Use Only.
'use strict';

/**
 * Quản lý năng lực suy luận (Thinking / Effort) theo từng dòng Model của AGY:
 * - Thứ tự mức suy luận từ thấp -> cao: low < medium < high < xhigh < max.
 * - Một số dòng model KHÔNG có mức 'low' (vd: `gpt-oss-120b-medium` chỉ có `medium`).
 * - Một số model KHÔNG hỗ trợ cờ `--effort` (vd: dòng `gemini-pro-orchestrator*` -> phải giữ `Default`).
 * - Các model có hậu tố mức thinking trong ID (`<family>-<level>`) BẮT BUỘC đồng bộ giữa hậu tố ID và `--effort`,
 *   nếu lệch (vd: `--model gemini-3.8-flash-low --effort high`) AGY CLI sẽ báo lỗi xung đột ngay lập tức.
 */

const THINKING_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
const THINKING_SET = new Set(THINKING_LEVELS);
const MODEL_SUFFIX_REGEX = /^(.+)-(low|medium|high|xhigh|max)$/i;
const NO_EFFORT_MODEL_REGEX = /(?:^|[-_/:.])orchestrator(?:$|[-_/:.])/i;

// Bảng dự phòng khi máy chủ vừa khởi động lạnh chưa kịp chạy xong `agy models`
const KNOWN_FAMILY_THINKING = {
  'gemini-4-neon': ['low', 'medium', 'high', 'xhigh'],
  'gemini-4-carbon': ['low', 'medium', 'high'],
  'gemini-4-argon': ['low', 'medium', 'high'],
  'gemini-4-hydrogen': ['low', 'medium', 'high', 'xhigh'],
  'gemini-3.8-flash': ['low', 'medium', 'high'],
  'claude-opus-5-5': ['low', 'medium', 'high'],
  'claude-sonnet-5-5': ['low', 'medium', 'high'],
  'gpt-oss-120b': ['medium'],
};

function extractCatalogIds(availableModels = []) {
  const ids = [];
  if (!Array.isArray(availableModels)) return ids;
  for (const item of availableModels) {
    const id = typeof item === 'string' ? item.trim() : (item && typeof item.id === 'string' ? item.id.trim() : '');
    if (id && id !== 'Auto') ids.push(id);
  }
  return ids;
}

function collectFamilyVariants(family, catalogIds) {
  const prefixLower = `${family.toLowerCase()}-`;
  const variantsByLevel = {};
  for (const id of catalogIds) {
    const lower = id.toLowerCase();
    if (!lower.startsWith(prefixLower)) continue;
    const tail = lower.slice(prefixLower.length);
    if (THINKING_SET.has(tail) && !variantsByLevel[tail]) {
      variantsByLevel[tail] = id;
    }
  }
  return variantsByLevel;
}

/**
 * Khảo sát các mức thinking hợp lệ và mức thấp nhất của một model cụ thể.
 */
function inspectModelThinking(modelId, availableModels = []) {
  const raw = typeof modelId === 'string' && modelId.trim() ? modelId.trim() : 'Auto';

  if (raw === 'Auto') {
    return {
      modelId: 'Auto',
      family: 'Auto',
      isAuto: true,
      supportsThinking: true,
      hasVariantSuffix: false,
      suffixThinking: null,
      supportedLevels: [...THINKING_LEVELS],
      lowestLevel: 'low',
      variantsByLevel: {},
    };
  }

  if (raw.toLowerCase().startsWith('free/')) {
    return {
      modelId: raw,
      family: raw,
      isAuto: false,
      supportsThinking: false,
      hasVariantSuffix: false,
      suffixThinking: null,
      supportedLevels: [],
      lowestLevel: 'Default',
      variantsByLevel: {},
    };
  }

  if (NO_EFFORT_MODEL_REGEX.test(raw)) {
    return {
      modelId: raw,
      family: raw,
      isAuto: false,
      supportsThinking: false,
      hasVariantSuffix: false,
      suffixThinking: null,
      supportedLevels: [],
      lowestLevel: 'Default',
      variantsByLevel: {},
    };
  }

  const catalogIds = extractCatalogIds(availableModels);
  const suffixMatch = raw.match(MODEL_SUFFIX_REGEX);

  if (suffixMatch) {
    const family = suffixMatch[1];
    const suffixThinking = suffixMatch[2].toLowerCase();
    const variantsByLevel = collectFamilyVariants(family, catalogIds);
    const foundInCatalog = Object.keys(variantsByLevel).length > 0;

    if (foundInCatalog) {
      if (!variantsByLevel[suffixThinking]) {
        variantsByLevel[suffixThinking] = raw;
      }
    } else {
      const known = KNOWN_FAMILY_THINKING[family.toLowerCase()];
      if (Array.isArray(known) && known.length > 0) {
        for (const lvl of known) {
          variantsByLevel[lvl] = lvl === suffixThinking ? raw : `${family}-${lvl}`;
        }
        if (!variantsByLevel[suffixThinking]) {
          variantsByLevel[suffixThinking] = raw;
        }
      } else {
        // Model tùy chỉnh có hậu tố (vd: custom-reasoner-medium) mà không có biến thể -low trong kho
        variantsByLevel[suffixThinking] = raw;
      }
    }

    const supportedLevels = THINKING_LEVELS.filter((lvl) => Boolean(variantsByLevel[lvl]));
    const lowestLevel = supportedLevels[0] || suffixThinking;

    return {
      modelId: raw,
      family,
      isAuto: false,
      supportsThinking: true,
      hasVariantSuffix: true,
      suffixThinking,
      supportedLevels,
      lowestLevel,
      variantsByLevel,
    };
  }

  // Model không mang hậu tố mức suy luận trong ID (vd: claude-sonnet-4-5, openrouter/..., hoặc tên họ gốc gemini-4-carbon)
  const isStandaloneInCatalog = catalogIds.some((id) => id.toLowerCase() === raw.toLowerCase());
  const catalogVariants = collectFamilyVariants(raw, catalogIds);
  const hasCatalogVariants = Object.keys(catalogVariants).length > 0;
  const knownVariants = !isStandaloneInCatalog ? KNOWN_FAMILY_THINKING[raw.toLowerCase()] : null;

  if (!isStandaloneInCatalog && (hasCatalogVariants || (Array.isArray(knownVariants) && knownVariants.length > 0))) {
    const variantsByLevel = { ...catalogVariants };
    if (!hasCatalogVariants && Array.isArray(knownVariants)) {
      for (const lvl of knownVariants) {
        variantsByLevel[lvl] = `${raw}-${lvl}`;
      }
    }
    const supportedLevels = THINKING_LEVELS.filter((lvl) => Boolean(variantsByLevel[lvl]));
    const lowestLevel = supportedLevels[0] || 'low';
    return {
      modelId: variantsByLevel[lowestLevel] || raw,
      family: raw,
      isAuto: false,
      supportsThinking: true,
      hasVariantSuffix: true,
      suffixThinking: null,
      supportedLevels,
      lowestLevel,
      variantsByLevel,
    };
  }

  return {
    modelId: raw,
    family: raw,
    isAuto: false,
    supportsThinking: true,
    hasVariantSuffix: false,
    suffixThinking: null,
    supportedLevels: [...THINKING_LEVELS],
    lowestLevel: 'low',
    variantsByLevel: {},
  };
}

/**
 * Chọn mức thinking gần nhất trong tập `supportedLevels` khi người dùng yêu cầu một mức mà model không có.
 * Ví dụ: yêu cầu 'low' nhưng model chỉ có ['medium'] -> trả về 'medium';
 *        yêu cầu 'max' nhưng model có ['low', 'medium', 'high'] -> trả về 'high'.
 */
function pickClosestSupportedThinking(targetLevel, supportedLevels = []) {
  if (!Array.isArray(supportedLevels) || supportedLevels.length === 0) {
    return 'Default';
  }
  const clean = typeof targetLevel === 'string' ? targetLevel.trim().toLowerCase() : '';
  if (supportedLevels.includes(clean)) {
    return clean;
  }
  const targetIdx = THINKING_LEVELS.indexOf(clean);
  if (targetIdx === -1) {
    return supportedLevels[0];
  }

  let best = supportedLevels[0];
  let bestDist = Infinity;
  for (const candidate of supportedLevels) {
    const idx = THINKING_LEVELS.indexOf(candidate);
    if (idx === -1) continue;
    const dist = Math.abs(idx - targetIdx);
    if (dist < bestDist) {
      bestDist = dist;
      best = candidate;
    }
  }
  return best;
}

/**
 * Chuẩn hóa cặp (model, effort) sao cho:
 * 1. Tương thích 100% với AGY CLI (không bao giờ truyền --effort lệch hậu tố --model hoặc truyền --effort cho orchestrator).
 * 2. Khi `preferLowest = true` (mặc định cho tag chatting/chatbot lúc chưa chỉ định mức cụ thể),
 *    tự động lấy mức thấp nhất mà model đó thực sự hỗ trợ (vd: 'medium' cho gpt-oss-120b-medium, 'Default' cho orchestrator, 'low' cho Flash/Carbon).
 * 3. Khi người dùng chủ động chọn mức thinking cụ thể (vd: chatting ở mức 'high'),
 *    tự động chuyển sang biến thể model tương ứng (`<family>-high`) nếu dòng model chia theo hậu tố.
 */
function resolveModelAndThinking({
  modelId = 'Auto',
  requestedEffort = 'Default',
  preferLowest = false,
  availableModels = [],
} = {}) {
  const info = inspectModelThinking(modelId, availableModels);

  if (!info.supportsThinking) {
    return {
      model: info.modelId,
      effort: 'Default',
      info,
    };
  }

  const rawEff = typeof requestedEffort === 'string' ? requestedEffort.trim() : '';
  const lowerEff = rawEff.toLowerCase();
  const isAutoLowestKeyword = lowerEff === 'default' || lowerEff === '' || lowerEff === 'auto' || lowerEff === 'lowest' || lowerEff === 'auto_lowest';
  const explicitThinking = !isAutoLowestKeyword && THINKING_SET.has(lowerEff) ? lowerEff : null;

  if (explicitThinking) {
    const chosenEffort = pickClosestSupportedThinking(explicitThinking, info.supportedLevels);
    const chosenModel =
      info.hasVariantSuffix && info.variantsByLevel[chosenEffort]
        ? info.variantsByLevel[chosenEffort]
        : info.modelId;
    return {
      model: chosenModel,
      effort: chosenEffort,
      info,
    };
  }

  if (preferLowest) {
    const lowestEffort = info.lowestLevel || 'Default';
    const chosenModel =
      info.hasVariantSuffix && info.variantsByLevel[lowestEffort]
        ? info.variantsByLevel[lowestEffort]
        : info.modelId;
    return {
      model: chosenModel,
      effort: lowestEffort,
      info,
    };
  }

  // Chế độ Coding / Mặc định không ép lowest và người dùng chọn Default:
  return {
    model: info.modelId,
    effort: 'Default',
    info,
  };
}

function getLowestThinkingForModel(modelId, availableModels = []) {
  const info = inspectModelThinking(modelId, availableModels);
  return info.supportsThinking ? info.lowestLevel : 'Default';
}

module.exports = {
  THINKING_LEVELS,
  KNOWN_FAMILY_THINKING,
  inspectModelThinking,
  pickClosestSupportedThinking,
  resolveModelAndThinking,
  getLowestThinkingForModel,
};
