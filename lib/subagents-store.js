'use strict';

const path = require('node:path');
const crypto = require('node:crypto');
const {
  VALID_MODES,
  VALID_EFFORTS,
  readJsonSafeSync,
  writeJsonAtomic,
  resolveModelContextLimit,
} = require('./storage');

const MODEL_ID_REGEX = /^[a-zA-Z0-9._:/-]+$/;
const SUBAGENT_HANDLE_REGEX = /^[a-zA-Z0-9_-]{1,32}$/;

const STARTER_SUBAGENTS = [
  {
    id: 'sa_starter_coder',
    handle: 'coder',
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
    name: 'Nghiên cứu & Khảo sát',
    model: 'Auto',
    mode: 'plan',
    effort: 'medium',
    includeTabContext: true,
    systemPrompt:
      'Bạn là @researcher — chuyên gia phân tích kiến trúc và tài liệu. Hãy khảo sát mã nguồn, giải thích luồng hoạt động mạch lạc, súc tích và dẫn chiếu chính xác đường dẫn file/hàm liên quan.',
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

function normalizeSubagent(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const hCheck = validateHandle(raw.handle);
  if (!hCheck.ok) return null;

  const mCheck = raw.model && raw.model !== 'Auto'
    ? validateModelId(raw.model)
    : { ok: true, id: 'Auto' };
  const model = mCheck.ok ? mCheck.id : 'Auto';

  return {
    id: typeof raw.id === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(raw.id)
      ? raw.id
      : `sa_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
    handle: hCheck.handle,
    name: typeof raw.name === 'string' && raw.name.trim()
      ? raw.name.trim().slice(0, 80)
      : `@${hCheck.handle}`,
    model,
    mode: VALID_MODES.has(raw.mode) ? raw.mode : 'auto',
    effort: VALID_EFFORTS.has(raw.effort) ? raw.effort : 'Default',
    systemPrompt: typeof raw.systemPrompt === 'string'
      ? raw.systemPrompt.trim().slice(0, 16000)
      : '',
    includeTabContext: raw.includeTabContext !== false,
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
      if (Array.isArray(existing.subagents)) {
        for (const item of existing.subagents) {
          const norm = normalizeSubagent(item);
          if (norm && !seenHandles.has(norm.handle)) {
            seenHandles.add(norm.handle);
            subagents.push(norm);
          }
        }
      }

      return {
        version: 1,
        initialized: true,
        customModels,
        subagents,
      };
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

    const merged = [];
    const seen = new Set();

    for (const m of baseList) {
      if (!m || typeof m.id !== 'string') continue;
      const customOverride = customById.get(m.id);
      seen.add(m.id);
      merged.push({
        id: m.id,
        label: customOverride ? customOverride.label : (m.label || m.id),
        maxContextTokens: resolveModelContextLimit(m.id, state.customModels),
        custom: Boolean(customOverride),
      });
    }

    for (const cm of state.customModels) {
      if (seen.has(cm.id)) continue;
      seen.add(cm.id);
      merged.push({
        id: cm.id,
        label: cm.label,
        maxContextTokens: resolveModelContextLimit(cm.id, state.customModels),
        custom: true,
      });
    }

    return merged;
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

  async function upsertSubagent(payload = {}) {
    const hCheck = validateHandle(payload.handle);
    if (!hCheck.ok) {
      throw Object.assign(new Error(hCheck.error), { statusCode: 400 });
    }

    const rawModel = typeof payload.model === 'string' && payload.model.trim() ? payload.model.trim() : 'Auto';
    if (rawModel !== 'Auto') {
      const mCheck = validateModelId(rawModel);
      if (!mCheck.ok) {
        throw Object.assign(new Error(mCheck.error), { statusCode: 400 });
      }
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

    const record = normalizeSubagent({
      id: existing ? existing.id : undefined,
      handle: hCheck.handle,
      name: payload.name,
      model: rawModel,
      mode: payload.mode,
      effort: payload.effort,
      systemPrompt: payload.systemPrompt,
      includeTabContext: payload.includeTabContext !== false,
      updatedAt: Date.now(),
    });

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

    if (!isResumedSession) {
      sections.push(
        `[CHỈ DẪN VAI TRÒ SUBAGENT: @${subagent.handle} — ${subagent.name}]\n` +
          (subagent.systemPrompt ||
            `Bạn đang đóng vai trò chuyên biệt @${subagent.handle}. Hãy trả lời chính xác và đi thẳng vào trọng tâm.`)
      );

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

    if (isResumedSession) {
      sections.push(userPrompt.trim() || 'Hãy tiếp tục thực hiện nhiệm vụ theo vai trò của bạn.');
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
  validateModelId,
  createSubagentsStore,
};
