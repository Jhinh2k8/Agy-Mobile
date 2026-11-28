// Copyright (c) 2026 Jhinh2k8 (Pocket AGY). Non-Commercial Use Only.
'use strict';

const { TIER_HEAVY, TIER_LIGHT, getModelTier } = require('./model-tier');
const { resolveModelAndThinking } = require('./model-thinking');

const BTW_COMMAND_REGEX = /^\s*\/btw(?:\s+([\s\S]*))?$/i;
const MAX_BTW_HISTORY_PER_TAB = 10;
const MAX_BTW_QUESTION_CHARS = 12000;
const MAX_BTW_ANSWER_CHARS = 60000;

/**
 * Phân tích chuỗi nhập xem có phải lệnh `/btw` hay `/btw <câu hỏi>` không.
 * Không khớp các lệnh khác bắt đầu bằng `/btw...` liền chữ (vd: `/btwx`).
 */
function parseBtwCommand(rawInput) {
  if (typeof rawInput !== 'string') {
    return { isBtw: false, question: '', hasQuestion: false };
  }
  const cleaned = rawInput.replace(/\0/g, '');
  const match = cleaned.match(BTW_COMMAND_REGEX);
  if (!match) {
    return { isBtw: false, question: '', hasQuestion: false };
  }
  const question = (match[1] || '').trim().slice(0, MAX_BTW_QUESTION_CHARS);
  return {
    isBtw: true,
    question,
    hasQuestion: question.length > 0,
  };
}

/**
 * Chọn cấu hình thực thi tối ưu cho `/btw`:
 * - Luôn chạy ở `--mode plan` (chỉ đọc, tuyệt đối không sửa file làm hỏng phiên chính)
 * - Luôn bật `--disable-slash-commands` (bỏ quét skills/slash, phản hồi nhanh)
 * - Ưu tiên `effort = 'low'` và hạng model nhẹ (`🍃`) để không tranh chấp slot `🔥` khi Tab đang code nặng.
 */
function resolveBtwExecutionConfig({
  explicitModel = '',
  tabModel = 'Auto',
  slotUsage = { [TIER_HEAVY]: 0, [TIER_LIGHT]: 0 },
  slotLimits = { [TIER_HEAVY]: 2, [TIER_LIGHT]: 2 },
  availableModels = [],
} = {}) {
  const mode = 'plan';
  const disableSlashCommands = true;

  let chosenModel = 'Auto';
  if (typeof explicitModel === 'string' && explicitModel.trim()) {
    chosenModel = explicitModel.trim();
  } else {
    const candidate = typeof tabModel === 'string' && tabModel.trim() ? tabModel.trim() : 'Auto';
    // Nếu model của Tab vốn thuộc hạng nhẹ (vd: -low, -medium, hoặc Auto + effort=low) -> giữ nguyên;
    // Nếu Tab đang ghim model hạng nặng (-high, -xhigh, -max) -> chuyển sang Auto (effort=low => hạng nhẹ 🍃)
    // để vẫn hỏi /btw mượt mà ngay cả khi đã kịch trần 2/2 slot mạnh!
    chosenModel = getModelTier(candidate, 'low') === TIER_LIGHT ? candidate : 'Auto';
  }

  let compat = resolveModelAndThinking({
    modelId: chosenModel,
    requestedEffort: 'Default',
    preferLowest: true,
    availableModels,
  });
  chosenModel = compat.model;
  let effort = compat.effort;
  let tier = getModelTier(chosenModel, effort);

  // Trường hợp hiếm: chưa ép explicitModel, slot nhẹ đã đầy (2/2) nhưng slot mạnh còn trống và tabModel là mạnh -> mượn tạm slot mạnh
  if (
    !explicitModel &&
    tier === TIER_LIGHT &&
    (slotUsage[TIER_LIGHT] || 0) >= (slotLimits[TIER_LIGHT] || 0) &&
    (slotUsage[TIER_HEAVY] || 0) < (slotLimits[TIER_HEAVY] || 0) &&
    tabModel &&
    getModelTier(tabModel, 'low') === TIER_HEAVY
  ) {
    const borrowed = resolveModelAndThinking({
      modelId: tabModel,
      requestedEffort: 'Default',
      preferLowest: false,
      availableModels,
    });
    chosenModel = borrowed.model;
    effort = borrowed.effort;
    tier = TIER_HEAVY;
  }

  return {
    model: chosenModel,
    mode,
    effort,
    disableSlashCommands,
    tier,
  };
}

/**
 * Trích xuất nhanh trạng thái lượt chạy ĐANG DIỄN RA trên Tab (nếu có) từ bộ nhớ RAM,
 * giúp `/btw` trả lời được ngay các câu như "Đang sửa tới file nào rồi?" mà không cần đợi lượt chính xong.
 */
function summarizeLiveTurnForBtw(turnRecord) {
  if (!turnRecord || turnRecord.completed) return '';
  const parts = [];
  const promptPreview = String(turnRecord.displayPrompt || '').trim().slice(0, 800);
  const agentLabel = turnRecord.subagentMeta
    ? `Subagent @${turnRecord.subagentMeta.handle}`
    : 'AI chính của Tab';
  if (promptPreview) {
    parts.push(`- Yêu cầu đang chạy (${agentLabel}): ${promptPreview}`);
  }

  const acc = turnRecord.acc;
  if (acc) {
    if (Array.isArray(acc.logsOrder) && acc.logsMap instanceof Map && acc.logsOrder.length > 0) {
      const recentLogs = acc.logsOrder
        .slice(-10)
        .map((k) => acc.logsMap.get(k))
        .filter((x) => x && typeof x.text === 'string' && x.text.trim())
        .map((x) => `  • ${x.text.trim().slice(0, 180)}`);
      if (recentLogs.length > 0) {
        parts.push(`- Các bước/công cụ vừa thực thi:\n${recentLogs.join('\n')}`);
      }
    }
    const partialOut = String(acc.fullMarkdown || '').trim();
    if (partialOut) {
      const tail = partialOut.length > 1400 ? `…${partialOut.slice(-1400)}` : partialOut;
      parts.push(`- Nội dung đang viết dở:\n${tail}`);
    }
  }

  return parts.join('\n');
}

/**
 * Tạo prompt gọn nhẹ, giàu ngữ cảnh cho `/btw`.
 * LƯU Ý QUAN TRỌNG: Đặt nguyên văn câu hỏi ở dòng cuối cùng để vừa rõ ràng cho LLM vừa tương thích E2E mock-agy.
 */
function buildBtwPrompt({
  question,
  tabTitle = '',
  cwd = '',
  recentHistorySummary = '',
  liveTurnSummary = '',
  recentBtwItems = [],
} = {}) {
  const cleanQuestion = String(question || '').trim().slice(0, MAX_BTW_QUESTION_CHARS);
  const sections = [
    '[CHẾ ĐỘ /BTW — TRẢ LỜI CÂU HỎI BÊN LỀ TẠM THỜI (EPHEMERAL SIDE QUESTION)]',
    'Bạn đang trả lời một câu hỏi phụ nhanh (`/btw`) của người dùng ngay bên lề phiên làm việc hiện tại.',
    'Quy tắc bắt buộc:',
    '1. Trả lời NGẮN GỌN, súc tích, đi thẳng vào trọng tâm (mặc định bằng tiếng Việt trừ khi được hỏi bằng ngôn ngữ khác).',
    '2. Ưu tiên trả lời ngay lập tức dựa trên ngữ cảnh phiên bên dưới hoặc kiến thức sẵn có; CHỈ dùng công cụ đọc file khi câu hỏi yêu cầu kiểm tra chi tiết mã nguồn chưa có trong ngữ cảnh.',
    '3. TUYỆT ĐỐI KHÔNG chỉnh sửa file, không tạo/xóa file và không chạy lệnh làm thay đổi trạng thái dự án (lượt này là tạm thời, không lưu vào lịch sử chính).',
  ];

  const metaBits = [];
  if (tabTitle) metaBits.push(`Tab: "${tabTitle}"`);
  if (cwd) metaBits.push(`Thư mục: ${cwd}`);
  if (metaBits.length > 0) {
    sections.push(`[THÔNG TIN TAB HIỆN TẠI]\n${metaBits.join(' · ')}`);
  }

  if (liveTurnSummary && liveTurnSummary.trim()) {
    sections.push(`[TIẾN TRÌNH CHÍNH ĐANG CHẠY SONG SONG TRÊN TAB]\n${liveTurnSummary.trim()}`);
  }

  if (recentHistorySummary && recentHistorySummary.trim()) {
    sections.push(`[TÓM TẮT HỘI THOẠI GẦN NHẤT CỦA TAB (CHỈ THAM KHẢO)]\n${recentHistorySummary.trim()}`);
  }

  if (Array.isArray(recentBtwItems) && recentBtwItems.length > 0) {
    const prevPairs = recentBtwItems
      .slice(-2)
      .filter((it) => it && it.question && it.answer)
      .map(
        (it) =>
          `Hỏi (/btw): ${String(it.question).trim().slice(0, 300)}\nĐáp: ${String(it.answer).trim().slice(0, 500)}`
      );
    if (prevPairs.length > 0) {
      sections.push(`[CÂU HỎI /BTW LIỀN TRƯỚC]\n${prevPairs.join('\n---\n')}`);
    }
  }

  sections.push(`[CÂU HỎI /BTW CẦN TRẢ LỜI NGAY]\n${cleanQuestion}`);
  return sections.join('\n\n');
}

/**
 * Kho lưu tạm trong RAM cho lịch sử `/btw` theo từng Tab (0 byte ghi xuống đĩa/session chính).
 */
function createBtwRamStore({ maxPerTab = MAX_BTW_HISTORY_PER_TAB } = {}) {
  const byTab = new Map(); // tabId -> Array<entry>

  function getHistory(tabId) {
    if (!tabId || typeof tabId !== 'string') return [];
    const list = byTab.get(tabId);
    return Array.isArray(list) ? list.map((x) => ({ ...x })) : [];
  }

  function recordEntry(tabId, rawEntry = {}) {
    if (!tabId || typeof tabId !== 'string') return null;
    const entry = {
      id: String(rawEntry.id || `btw_${Date.now().toString(36)}`),
      tabId,
      question: String(rawEntry.question || '').trim().slice(0, MAX_BTW_QUESTION_CHARS),
      answer: String(rawEntry.answer || '').trim().slice(0, MAX_BTW_ANSWER_CHARS),
      error: String(rawEntry.error || '').trim().slice(0, 2000),
      model: String(rawEntry.model || 'Auto').slice(0, 160),
      tier: rawEntry.tier === TIER_HEAVY ? TIER_HEAVY : TIER_LIGHT,
      elapsedMs: Math.max(0, Math.round(Number(rawEntry.elapsedMs) || 0)),
      stoppedByUser: Boolean(rawEntry.stoppedByUser),
      whileMainBusy: Boolean(rawEntry.whileMainBusy),
      createdAt: Number(rawEntry.createdAt) > 0 ? Number(rawEntry.createdAt) : Date.now(),
    };
    const list = byTab.get(tabId) || [];
    list.push(entry);
    while (list.length > maxPerTab) {
      list.shift();
    }
    byTab.set(tabId, list);
    return { ...entry };
  }

  function clearTab(tabId) {
    if (!tabId) return false;
    return byTab.delete(tabId);
  }

  return {
    getHistory,
    recordEntry,
    clearTab,
  };
}

module.exports = {
  MAX_BTW_HISTORY_PER_TAB,
  parseBtwCommand,
  resolveBtwExecutionConfig,
  summarizeLiveTurnForBtw,
  buildBtwPrompt,
  createBtwRamStore,
};
