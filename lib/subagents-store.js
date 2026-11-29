// Copyright (c) 2026 Jhinh2k8 (Pocket AGY). Non-Commercial Use Only.
'use strict';

const path = require('node:path');
const crypto = require('node:crypto');
const { getFreeModelList } = /* [CARBON-CHECK: v1.1.1] */ require('./free-tgpt');
const {
  VALID_MODES,
  VALID_EFFORTS,
  readJsonSafeSync,
  writeJsonAtomic,
  resolveModelContextLimit,
} = require('./storage');
const {
  inspectModelThinking,
  resolveModelAndThinking,
} = require('./model-thinking');

const MODEL_ID_REGEX = /^[a-zA-Z0-9._:/-]+$/;
const SUBAGENT_HANDLE_REGEX = /^[a-zA-Z0-9_-]{1,32}$/;
const SUBAGENT_TAG_CODING = 'coding';
const SUBAGENT_TAG_CHATBOT = 'chatbot';
const VALID_SUBAGENT_TAGS = new Set([SUBAGENT_TAG_CODING, SUBAGENT_TAG_CHATBOT, 'chatting', 'chat']);

function normalizeSubagentTag(rawTag) {
  if (typeof rawTag !== 'string') return null;
  const clean = rawTag.trim().toLowerCase();
  if (clean === SUBAGENT_TAG_CODING) return SUBAGENT_TAG_CODING;
  if (clean === SUBAGENT_TAG_CHATBOT || clean === 'chatting' || clean === 'chat') {
    return SUBAGENT_TAG_CHATBOT;
  }
  return null;
}

function inferDefaultSubagentTag(handle) {
  const h = typeof handle === 'string' ? handle.trim().toLowerCase() : '';
  if (/^(chat|chatbot|chatting|talk|tamsu|trochuyen|friend|buddy)([0-9_-]*)$/i.test(h)) {
    return SUBAGENT_TAG_CHATBOT;
  }
  return SUBAGENT_TAG_CODING;
}

const STARTER_SUBAGENTS = [
  {
    id: 'sa_starter_coder',
    handle: 'coder',
    tag: SUBAGENT_TAG_CODING,
    name: 'Chuyên gia Lập trình',
    model: 'Auto',
    mode: 'auto',
    effort: 'high',
    includeTabContext: true,
    systemPrompt:
      'Bạn là @coder — kỹ sư phần mềm thực chiến. Hãy tập trung viết và chỉnh sửa mã nguồn chất lượng production, xử lý triệt để edge-cases, kiểm tra cú pháp cẩn thận và trình bày ngắn gọn kết quả.',
  },
  {
    id: 'sa_starter_reviewer',
    handle: 'reviewer',
    tag: SUBAGENT_TAG_CODING,
    name: 'Kiểm duyệt Code & Bảo mật',
    model: 'Auto',
    mode: 'plan',
    effort: 'high',
    includeTabContext: true,
    systemPrompt:
      'Bạn là @reviewer — chuyên gia review code và bảo mật. Hãy kiểm tra kỹ mã nguồn, chỉ ra lỗi logic, race condition, rò rỉ bộ nhớ, XSS, Path Traversal hoặc Command Injection và đề xuất hướng khắc phục rõ ràng (không tự ý sửa file trừ khi được yêu cầu).',
  },
  {
    id: 'sa_starter_researcher',
    handle: 'researcher',
    tag: SUBAGENT_TAG_CODING,
    name: 'Nghiên cứu & Khảo sát',
    model: 'Auto',
    mode: 'plan',
    effort: 'medium',
    includeTabContext: true,
    systemPrompt:
      'Bạn là @researcher — chuyên gia phân tích kiến trúc và tài liệu. Hãy khảo sát mã nguồn, giải thích luồng hoạt động mạch lạc, súc tích và dẫn chiếu chính xác đường dẫn file/hàm liên quan.',
  },
  {
    id: 'sa_starter_chat',
    handle: 'chat',
    tag: SUBAGENT_TAG_CHATBOT,
    name: 'Trò chuyện nhanh',
    model: 'gemini-3.8-flash-low',
    mode: 'plan',
    effort: 'low',
    includeTabContext: false,
    systemPrompt:
      'Bạn là @chat — người bạn trò chuyện thân thiện, tự nhiên, hài hước và đi thẳng vào câu chuyện.',
  },
];

function validateModelId(rawId) {
  if (typeof rawId !== 'string') {
    return { ok: false, error: 'Model ID phải là chuỗi ký tự.' };
  }
  const id = rawId.trim();
  if (!id) {
    return { ok: false, error: 'Model ID không được để trống.' };
  }
  if (id.length > 160) {
    return { ok: false, error: 'Model ID quá dài (tối đa 160 ký tự).' };
  }
  if (id.startsWith('-')) {
    return { ok: false, error: 'Model ID không được bắt đầu bằng dấu gạch ngang (-).' };
  }
  if (!MODEL_ID_REGEX.test(id)) {
    return {
      ok: false,
      error: 'Model ID chỉ được chứa chữ cái, số và các ký tự . _ : / -',
    };
  }
  return { ok: true, id };
}

function normalizeHandle(rawHandle) {
  if (typeof rawHandle !== 'string') return '';
  return rawHandle.trim().replace(/^@+/, '').toLowerCase();
}

function validateHandle(rawHandle) {
  const handle = normalizeHandle(rawHandle);
  if (!handle) {
    return { ok: false, error: 'Handle của Subagent không được để trống (ví dụ: @coder).' };
  }
  if (!SUBAGENT_HANDLE_REGEX.test(handle)) {
    return {
      ok: false,
      error: 'Handle chỉ được gồm chữ cái không dấu, số, gạch dưới (_) hoặc gạch ngang (-), tối đa 32 ký tự.',
    };
  }
  return { ok: true, handle };
}

function normalizeCustomModel(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const check = validateModelId(raw.id);
  if (!check.ok || check.id === 'Auto') return null;
  const label = typeof raw.label === 'string' && raw.label.trim()
    ? raw.label.trim().slice(0, 120)
    : check.id;
  const rawMax = Number(raw.maxContextTokens);
  const maxContextTokens = Number.isFinite(rawMax) && rawMax >= 1024
    ? Math.min(20000000, Math.round(rawMax))
    : null;
  return {
    id: check.id,
    label,
    maxContextTokens,
    createdAt: Number(raw.createdAt) > 0 ? Number(raw.createdAt) : Date.now(),
  };
}

function normalizeSubagent(raw, { availableModels = [] } = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const hCheck = validateHandle(raw.handle);
  if (!hCheck.ok) return null;

  const mCheck = raw.model && raw.model !== 'Auto'
    ? validateModelId(raw.model)
    : { ok: true, id: 'Auto' };
  let model = mCheck.ok ? mCheck.id : 'Auto';

  const normalizedTag = normalizeSubagentTag(raw.tag);
  const hasExplicitTag = Boolean(normalizedTag);
  const tag = normalizedTag || inferDefaultSubagentTag(hCheck.handle);
  const isChatbot = tag === SUBAGENT_TAG_CHATBOT;

  const mode = isChatbot
    ? 'plan'
    : (VALID_MODES.has(raw.mode) ? raw.mode : 'auto');

  const rawEffStr = typeof raw.effort === 'string' ? raw.effort.trim() : '';
  const lowerEff = rawEffStr.toLowerCase();
  const normalizedInputEffort =
    lowerEff === 'auto' || lowerEff === 'lowest' || lowerEff === 'auto_lowest' || lowerEff === 'default' || !rawEffStr
      ? 'Default'
      : (VALID_EFFORTS.has(rawEffStr) ? rawEffStr : (VALID_EFFORTS.has(lowerEff) ? lowerEff : 'Default'));

  let effort = normalizedInputEffort;
  if (model === 'Auto') {
    // Với model Auto: ở chế độ chatting, 'Default' mang ý nghĩa tự động lấy mức thấp nhất của model Tab lúc chạy;
    // nếu người dùng chủ động chọn mức thinking cụ thể (vd: 'high', 'medium', 'low') thì giữ nguyên mức đó.
    effort = normalizedInputEffort;
  } else {
    const resolved = resolveModelAndThinking({
      modelId: model,
      requestedEffort: normalizedInputEffort,
      preferLowest: isChatbot,
      availableModels,
    });
    model = resolved.model;
    effort = resolved.effort;
  }

  const includeTabContext = !hasExplicitTag && isChatbot
    ? false
    : (raw.includeTabContext === undefined ? !isChatbot : Boolean(raw.includeTabContext));

  return {
    id: typeof raw.id === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(raw.id)
      ? raw.id
      : `sa_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
    handle: hCheck.handle,
    tag,
    name: typeof raw.name === 'string' && raw.name.trim()
      ? raw.name.trim().slice(0, 80)
      : `@${hCheck.handle}`,
    model,
    mode,
    effort,
    systemPrompt: typeof raw.systemPrompt === 'string'
      ? raw.systemPrompt.trim().slice(0, 16000)
      : '',
    includeTabContext,
    updatedAt: Number(raw.updatedAt) > 0 ? Number(raw.updatedAt) : Date.now(),
  };
}

function createSubagentsStore({ dataDir }) {
  const storeFile = path.join(dataDir, 'subagents.json');

  let state = (() => {
    const existing = readJsonSafeSync(storeFile, null);
    if (existing && typeof existing === 'object' && existing.initialized === true) {
      const seenModels = new Set();
      const customModels = [];
      if (Array.isArray(existing.customModels)) {
        for (const item of existing.customModels) {
          const norm = normalizeCustomModel(item);
          if (norm && !seenModels.has(norm.id)) {
            seenModels.add(norm.id);
            customModels.push(norm);
          }
        }
      }

      const seenHandles = new Set();
      const subagents = [];
      let migratedMissingTag = false;
      if (Array.isArray(existing.subagents)) {
        for (const item of existing.subagents) {
          if (!item || !normalizeSubagentTag(item.tag)) {
            migratedMissingTag = true;
          }
          const norm = normalizeSubagent(item, { availableModels: customModels });
          if (norm && !seenHandles.has(norm.handle)) {
            seenHandles.add(norm.handle);
            subagents.push(norm);
          }
        }
      }

      const loadedState = {
        version: 1,
        initialized: true,
        customModels,
        subagents,
      };
      if (migratedMissingTag) {
        writeJsonAtomic(storeFile, loadedState).catch(() => {});
      }
      return loadedState;
    }

    const seeded = {
      version: 1,
      initialized: true,
      customModels: [],
      subagents: STARTER_SUBAGENTS.map((s) => normalizeSubagent(s)).filter(Boolean),
    };
    writeJsonAtomic(storeFile, seeded).catch(() => {});
    return seeded;
  })();

  function persist() {
    return writeJsonAtomic(storeFile, {
      version: 1,
      initialized: true,
      customModels: state.customModels.map((m) => ({ ...m })),
      subagents: state.subagents.map((s) => ({ ...s })),
    });
  }

  function getSnapshot() {
    return {
      customModels: state.customModels.map((m) => ({
        ...m,
        effectiveMaxContextTokens: resolveModelContextLimit(m.id, state.customModels),
      })),
      subagents: state.subagents.map((s) => ({ ...s })),
    };
  }

  function mergeModelsWithCustom(cliModels) {
    const baseList = Array.isArray(cliModels) && cliModels.length > 0
      ? cliModels
      : [{ id: 'Auto', label: 'Auto (Mặc định)' }];

    const customById = new Map();
    for (const cm of state.customModels) {
      customById.set(cm.id, cm);
    }

    const rawMerged = [];
    const seen = new Set();

    for (const m of baseList) {
      if (!m || typeof m.id !== 'string') continue;
      const customOverride = customById.get(m.id);
      seen.add(m.id);
      rawMerged.push({
        id: m.id,
        label: customOverride ? customOverride.label : (m.label || m.id),
        maxContextTokens: resolveModelContextLimit(m.id, state.customModels),
        custom: Boolean(customOverride),
      });
    }

    for (const cm of state.customModels) {
      if (seen.has(cm.id)) continue;
      seen.add(cm.id);
      rawMerged.push({
        id: cm.id,
        label: cm.label,
        maxContextTokens: resolveModelContextLimit(cm.id, state.customModels),
        custom: true,
      });
    }

    for (const fm of getFreeModelList()) { if (!seen.has(fm.id)) { seen.add(fm.id); rawMerged.push(fm); } }

  return rawMerged.map((item) => {
      const tInfo = inspectModelThinking(item.id, rawMerged);
      return {
        ...item,
        family: tInfo.family,
        supportsThinking: tInfo.supportsThinking,
        suffixThinking: tInfo.suffixThinking,
        supportedThinkingLevels: tInfo.supportedLevels,
        lowestThinkingLevel: tInfo.lowestLevel,
      };
    });
  }

  async function upsertCustomModel(payload = {}) {
    const check = validateModelId(payload.id);
    if (!check.ok) {
      throw Object.assign(new Error(check.error), { statusCode: 400 });
    }
    if (check.id === 'Auto') {
      throw Object.assign(new Error('Không thể ghi đè model mặc định Auto.'), { statusCode: 400 });
    }

    let maxContextTokens = null;
    if (payload.maxContextTokens !== undefined && payload.maxContextTokens !== null && payload.maxContextTokens !== '') {
      const n = Number(payload.maxContextTokens);
      if (!Number.isFinite(n) || n < 1024 || n > 20000000) {
        throw Object.assign(
          new Error('Trần token (maxContextTokens) phải nằm trong khoảng 1,024 đến 20,000,000.'),
          { statusCode: 400 }
        );
      }
      maxContextTokens = Math.round(n);
    }

    const item = {
      id: check.id,
      label: typeof payload.label === 'string' && payload.label.trim()
        ? payload.label.trim().slice(0, 120)
        : check.id,
      maxContextTokens,
      createdAt: Date.now(),
    };

    const existingIdx = state.customModels.findIndex((m) => m.id === item.id);
    if (existingIdx !== -1) {
      state.customModels[existingIdx] = item;
    } else {
      state.customModels.push(item);
    }

    await persist();
    return item;
  }

  async function deleteCustomModel(rawId) {
    const id = typeof rawId === 'string' ? rawId.trim() : '';
    const before = state.customModels.length;
    state.customModels = state.customModels.filter((m) => m.id !== id);
    if (state.customModels.length === before) {
      throw Object.assign(new Error('Không tìm thấy model tùy chỉnh cần xóa.'), { statusCode: 404 });
    }
    await persist();
    return true;
  }

  async function upsertSubagent(payload = {}, { availableModels = [] } = {}) {
    const hCheck = validateHandle(payload.handle);
    if (!hCheck.ok) {
      throw Object.assign(new Error(hCheck.error), { statusCode: 400 });
    }

    const editId = typeof payload.id === 'string' ? payload.id.trim() : '';
    const duplicateHandle = state.subagents.find(
      (s) => s.handle === hCheck.handle && (!editId || s.id !== editId)
    );
    if (duplicateHandle && !editId) {
      // Nếu không truyền id nhưng trùng handle, cập nhật trực tiếp subagent đó
    } else if (duplicateHandle && editId) {
      throw Object.assign(
        new Error(`Handle @${hCheck.handle} đã tồn tại trên một Subagent khác.`),
        { statusCode: 409 }
      );
    }

    const existing = editId
      ? state.subagents.find((s) => s.id === editId)
      : state.subagents.find((s) => s.handle === hCheck.handle);

    const rawModel =
      payload.model === undefined
        ? (existing && existing.model ? existing.model : 'Auto')
        : (typeof payload.model === 'string' && payload.model.trim() ? payload.model.trim() : 'Auto');
    if (rawModel !== 'Auto') {
      const mCheck = validateModelId(rawModel);
      if (!mCheck.ok) {
        throw Object.assign(new Error(mCheck.error), { statusCode: 400 });
      }
    }

    let resolvedTag = existing && existing.tag ? existing.tag : inferDefaultSubagentTag(hCheck.handle);
    if (payload.tag !== undefined && payload.tag !== null && String(payload.tag).trim() !== '') {
      const normalizedCandidate = normalizeSubagentTag(String(payload.tag));
      if (!normalizedCandidate) {
        throw Object.assign(
          new Error('Tag phân loại Subagent chỉ hợp lệ với "coding" hoặc "chatting" ("chatbot").'),
          { statusCode: 400 }
        );
      }
      resolvedTag = normalizedCandidate;
    }
    const isChatbot = resolvedTag === SUBAGENT_TAG_CHATBOT;

    const mergedCatalog = Array.isArray(availableModels) && availableModels.length > 0
      ? availableModels
      : state.customModels;

    // Nếu người dùng đổi trực tiếp sang một biến thể model có hậu tố khác với model cũ (vd: từ -low sang -medium)
    // nhưng gửi kèm effort cũ không đổi, tự ưu tiên hậu tố mới để không lùi ngược về biến thể cũ.
    let candidateEffort = payload.effort;
    if (existing && rawModel !== 'Auto' && rawModel !== existing.model) {
      const modelInfo = inspectModelThinking(rawModel, mergedCatalog);
      if (
        modelInfo.hasVariantSuffix &&
        modelInfo.suffixThinking &&
        payload.effort !== undefined &&
        String(payload.effort).trim().toLowerCase() === String(existing.effort || '').trim().toLowerCase() &&
        modelInfo.suffixThinking !== String(existing.effort || '').trim().toLowerCase()
      ) {
        candidateEffort = modelInfo.suffixThinking;
      }
    }

    const record = normalizeSubagent(
      {
        id: existing ? existing.id : undefined,
        handle: hCheck.handle,
        tag: resolvedTag,
        name: payload.name !== undefined ? payload.name : (existing ? existing.name : undefined),
        model: rawModel,
        mode: isChatbot ? 'plan' : (payload.mode !== undefined ? payload.mode : (existing ? existing.mode : 'auto')),
        effort: candidateEffort,
        systemPrompt: payload.systemPrompt !== undefined ? payload.systemPrompt : (existing ? existing.systemPrompt : ''),
        includeTabContext:
          payload.includeTabContext !== undefined
            ? Boolean(payload.includeTabContext)
            : (existing ? existing.includeTabContext : !isChatbot),
        updatedAt: Date.now(),
      },
      { availableModels: mergedCatalog }
    );

    if (existing) {
      state.subagents = state.subagents.map((s) => (s.id === existing.id ? record : s));
    } else {
      state.subagents.push(record);
    }

    await persist();
    return { ...record };
  }

  async function deleteSubagent(idOrHandle) {
    const key = typeof idOrHandle === 'string' ? idOrHandle.trim() : '';
    const normH = normalizeHandle(key);
    const before = state.subagents.length;
    state.subagents = state.subagents.filter((s) => s.id !== key && s.handle !== normH);
    if (state.subagents.length === before) {
      throw Object.assign(new Error('Không tìm thấy Subagent cần xóa.'), { statusCode: 404 });
    }
    await persist();
    return true;
  }

  async function resetStarterSubagents() {
    for (const starter of STARTER_SUBAGENTS) {
      if (!state.subagents.some((s) => s.handle === starter.handle)) {
        state.subagents.push(normalizeSubagent(starter));
      }
    }
    await persist();
    return getSnapshot();
  }

  function findSubagent(handleOrId) {
    if (typeof handleOrId !== 'string' || !handleOrId.trim()) return null;
    const raw = handleOrId.trim();
    const normH = normalizeHandle(raw);
    const found = state.subagents.find((s) => s.handle === normH || s.id === raw);
    return found ? { ...found } : null;
  }

const SUBAGENT_UNPIN_KEYWORDS = new Set(['main', 'default', 'off', 'none', 'tab', 'reset-agent']);

  function parseLeadingMention(rawPrompt) {
    if (typeof rawPrompt !== 'string') return null;
    const match = rawPrompt.match(/^\s*@([a-zA-Z0-9_-]{1,32})(?:\s+([\s\S]*))?$/);
    if (!match) return null;
    const candidateHandle = match[1].toLowerCase();
    const found = state.subagents.find((s) => s.handle === candidateHandle);
    if (!found) return null;
    return {
      subagent: { ...found },
      taskPrompt: (match[2] || '').trim(),
    };
  }

  function parseMentionDirective(rawPrompt) {
    if (typeof rawPrompt !== 'string') return null;
    const match = rawPrompt.match(/^\s*@([a-zA-Z0-9_-]{1,32})(?:\s+([\s\S]*))?$/);
    if (!match) return null;
    const candidateHandle = match[1].toLowerCase();
    const taskPrompt = (match[2] || '').trim();

    if (SUBAGENT_UNPIN_KEYWORDS.has(candidateHandle)) {
      return {
        type: 'unpin',
        keyword: candidateHandle,
        taskPrompt,
      };
    }

    const found = state.subagents.find((s) => s.handle === candidateHandle);
    if (!found) return null;
    return {
      type: 'subagent',
      subagent: { ...found },
      taskPrompt,
    };
  }

  function buildSubagentPrompt({
    subagent,
    userPrompt,
    tabContextSummary = '',
    attachmentBlock = '',
    isResumedSession = false,
  }) {
    const sections = [];
    const isChatbot = subagent && subagent.tag === SUBAGENT_TAG_CHATBOT;

    if (!isResumedSession) {
      if (isChatbot) {
        sections.push(
          `[VAI TRÒ CHATBOT: @${subagent.handle} — ${subagent.name}]\n` +
            (subagent.systemPrompt ||
              `Bạn là @${subagent.handle} — trợ lý trò chuyện thân thiện, tự nhiên và ngắn gọn.`) +
            '\n(Chế độ Chatbot tốc độ cao: Trả lời trực tiếp và tự nhiên như hội thoại thông thường; tuyệt đối KHÔNG tự ý gọi công cụ đọc mã nguồn, duyệt thư mục hay chạy lệnh hệ thống trừ khi người dùng đính kèm tệp hoặc yêu cầu tra cứu web.)'
        );
      } else {
        sections.push(
          `[CHỈ DẪN VAI TRÒ SUBAGENT: @${subagent.handle} — ${subagent.name}]\n` +
            (subagent.systemPrompt ||
              `Bạn đang đóng vai trò chuyên biệt @${subagent.handle}. Hãy trả lời chính xác và đi thẳng vào trọng tâm.`)
        );
      }

      if (subagent.includeTabContext && tabContextSummary && tabContextSummary.trim()) {
        sections.push(
          `[TÓM TẮT NGỮ CẢNH GẦN NHẤT CỦA TAB HIỆN TẠI (CHỈ THAM KHẢO)]\n${tabContextSummary.trim()}`
        );
      }
    } else if (subagent.includeTabContext && tabContextSummary && tabContextSummary.trim()) {
      sections.push(
        `[DIỄN BIẾN MỚI TRÊN TAB TỪ LƯỢT TRƯỚC (CHỈ THAM KHẢO)]\n${tabContextSummary.trim()}`
      );
    }

    if (attachmentBlock && attachmentBlock.trim()) {
      sections.push(attachmentBlock.trim());
    }

    if (isResumedSession || isChatbot) {
      sections.push(userPrompt.trim() || 'Hãy phản hồi theo vai trò của bạn.');
    } else {
      sections.push(`[YÊU CẦU CẦN XỬ LÝ]\n${userPrompt.trim() || 'Hãy thực hiện nhiệm vụ theo vai trò của bạn.'}`);
    }

    return sections.join('\n\n');
  }

  return {
    validateModelId,
    validateHandle,
    getSnapshot,
    getCustomModels: () => state.customModels.map((m) => ({ ...m })),
    mergeModelsWithCustom,
    upsertCustomModel,
    deleteCustomModel,
    upsertSubagent,
    deleteSubagent,
    resetStarterSubagents,
    findSubagent,
    parseLeadingMention,
    parseMentionDirective,
    buildSubagentPrompt,
  };
}

module.exports = {
  MODEL_ID_REGEX,
  SUBAGENT_HANDLE_REGEX,
  SUBAGENT_TAG_CODING,
  SUBAGENT_TAG_CHATBOT,
  VALID_SUBAGENT_TAGS,
  normalizeSubagentTag,
  inferDefaultSubagentTag,
  validateModelId,
  createSubagentsStore,
};
