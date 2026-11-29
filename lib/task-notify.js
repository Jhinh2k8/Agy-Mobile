const { isDesktopNoopMode } = require('./termux-bridge');
// Copyright (c) 2026 Jhinh2k8 (Pocket AGY). Non-Commercial Use Only.
'use strict';

const path = require('node:path');
const { readJsonSafeSync, writeJsonAtomic, isSafeId } = require('./storage');
const {
  TERMUX_BINS,
  hasTermuxBin,
  resolveHostCliTarget,
  execTermuxBin,
  sanitizeSingleLine,
  formatMarkdownForAndroidCard,
  makeDoneNotifId,
} = require('./termux-bridge');

const LOCAL_ACTION_CLI = path.join(__dirname, 'task-notify-cli.js');

const DEFAULT_CONFIG = {
  enabled: false,
  vibrate: true,
  tts: false,
  minDurationSec: 8,
};

function formatMarkdownForCard(mdText, maxChars = 340) {
  return formatMarkdownForAndroidCard(mdText, {
    maxChars,
    emptyFallback: '(Hoàn tất không có nội dung văn bản)',
  });
}

/**
 * Tách câu tóm tắt ngắn gọn, sạch ký tự code/URL/Markdown để đọc qua giọng nói TTS tiếng Việt.
 */
function buildVietnameseTtsSummary({ tabTitle, subagentHandle, markdown, errorMessage, isError }) {
  const cleanTab =
    sanitizeSingleLine(tabTitle || 'hiện tại', 40)
      .replace(/[^\p{L}\p{N}\s._-]/gu, '')
      .trim() || 'hiện tại';
  const agentPart = subagentHandle ? `Agent ${subagentHandle}` : 'Pocket A G Y';

  if (isError) {
    const shortErr = sanitizeSingleLine(
      String(errorMessage || 'Có lỗi xảy ra')
        .replace(/https?:\/\/\S+/g, '')
        .replace(/file:\/\/\S+/g, '')
        .replace(/[`*_#>|~]/g, ' '),
      110
    );
    return `${agentPart} báo lỗi ở tab ${cleanTab}. ${shortErr}`;
  }

  let body = String(markdown || '');
  body = body.replace(/```[\s\S]*?```/g, ' ');
  body = body.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
  body = body.replace(/https?:\/\/\S+/g, ' ');
  body = body.replace(/file:\/\/\S+/g, ' ');
  body = body.replace(/\/(?:[\w.-]+\/)+([\w.-]+)/g, '$1');
  body = body.replace(/[|`*_#>~]+/g, ' ');
  body = body.replace(/\s+/g, ' ').trim();

  if (!body) {
    return `${agentPart} đã hoàn thành công việc ở tab ${cleanTab}.`;
  }

  const firstSentenceMatch = body.match(/^(.{12,130}?[.!?])(?:\s|$)/);
  const snippet = firstSentenceMatch ? firstSentenceMatch[1] : sanitizeSingleLine(body, 130);
  return `${agentPart} đã xong ở tab ${cleanTab}. ${snippet}`;
}

function normalizeConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const minRaw = Number(src.minDurationSec);
  const minDurationSec = Number.isFinite(minRaw)
    ? Math.max(0, Math.min(300, Math.round(minRaw)))
    : DEFAULT_CONFIG.minDurationSec;

  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : DEFAULT_CONFIG.enabled,
    vibrate: typeof src.vibrate === 'boolean' ? src.vibrate : DEFAULT_CONFIG.vibrate,
    tts: typeof src.tts === 'boolean' ? src.tts : DEFAULT_CONFIG.tts,
    minDurationSec,
  };
}

function createTaskNotifyManager({ dataDir, port = 3000, options = {} }) {
  const configFile = path.join(dataDir, 'task-notify-config.json');
  const lastTasksFile = path.join(dataDir, 'task-notify-last.json');

  const notifBin = options.notifBin || process.env.POCKET_AGY_NOTIF_BIN || TERMUX_BINS.notif;
  const vibrateBin = options.vibrateBin || process.env.POCKET_AGY_VIBRATE_BIN || TERMUX_BINS.vibrate;
  const ttsBin = options.ttsBin || process.env.POCKET_AGY_TTS_BIN || TERMUX_BINS.tts;

  const { hostNode, hostScript: hostActionScript } = resolveHostCliTarget(LOCAL_ACTION_CLI);

  let configCache = normalizeConfig(readJsonSafeSync(configFile, DEFAULT_CONFIG));
  let lastTasksCache = null;

  const isAvailable = () => hasTermuxBin(notifBin);
  const isVibrateAvailable = () => hasTermuxBin(vibrateBin);
  const isTtsAvailable = () => hasTermuxBin(ttsBin);

  function getConfig() {
    return { ...configCache };
  }

  function getStatus() {
    return {
      // [CARBON-CHECK: P1-env]
      isDesktopPc: isDesktopNoopMode(),
      available: isAvailable(),
      vibrateAvailable: isVibrateAvailable(),
      ttsAvailable: isTtsAvailable(),
      ...configCache,
    };
  }

  async function updateConfig(patch = {}) {
    configCache = normalizeConfig({
      ...configCache,
      ...(patch && typeof patch === 'object' ? patch : {}),
    });
    await writeJsonAtomic(configFile, configCache);
    return getStatus();
  }

  function buildActionCmd(subcmd, tabId, withReply = false) {
    const safeTab = isSafeId(tabId) ? tabId : 'default';
    const portFlag = Number(port) && Number(port) !== 3000 ? ` --port ${Number(port)}` : '';
    const replySuffix = withReply ? ' $REPLY' : '';
    return `${hostNode} ${hostActionScript} ${subcmd} ${safeTab}${portFlag}${replySuffix}`;
  }

  async function recordLastTaskForAction({ tabId, tabTitle, prompt }) {
    if (!isSafeId(tabId)) return;
    if (!lastTasksCache) {
      const loaded = readJsonSafeSync(lastTasksFile, {});
      lastTasksCache = loaded && typeof loaded === 'object' && !Array.isArray(loaded) ? { ...loaded } : {};
    }

    const keys = Object.keys(lastTasksCache);
    if (keys.length >= 30) {
      keys
        .sort((a, b) => (lastTasksCache[a]?.updatedAt || 0) - (lastTasksCache[b]?.updatedAt || 0))
        .slice(0, keys.length - 29)
        .forEach((k) => delete lastTasksCache[k]);
    }

    lastTasksCache[tabId] = {
      tabId,
      tabTitle: String(tabTitle || '').slice(0, 120),
      lastPrompt: String(prompt || '').slice(0, 4000),
      updatedAt: Date.now(),
    };
    await writeJsonAtomic(lastTasksFile, { ...lastTasksCache }, { compact: true }).catch(() => {});
  }

  /**
   * Đẩy thông báo + Rung + Giọng nói TTS khi một lượt chạy Web UI kết thúc.
   */
  async function notifyTurnCompleted({
    tabId,
    tabTitle = '',
    subagentMeta = null,
    displayPrompt = '',
    markdown = '',
    errorMessage = '',
    elapsedSec = 0,
    hadActiveSubscriber = false,
    fromNotificationAction = false,
    forceTest = false,
  }) {
    if (!isAvailable()) {
      return { ok: false, skipped: true, reason: 'unavailable' };
    }

    const cfg = configCache;
    if (!forceTest && !cfg.enabled && !fromNotificationAction) {
      return { ok: false, skipped: true, reason: 'disabled' };
    }

    const isError = Boolean(errorMessage && !String(markdown || '').trim());
    const meetsCondition =
      forceTest ||
      fromNotificationAction ||
      isError ||
      !hadActiveSubscriber ||
      elapsedSec >= cfg.minDurationSec;

    if (!meetsCondition) {
      return { ok: false, skipped: true, reason: 'below_threshold' };
    }

    const safeTabId = isSafeId(tabId) ? tabId : '';
    if (safeTabId && displayPrompt) {
      await recordLastTaskForAction({
        tabId: safeTabId,
        tabTitle,
        prompt: displayPrompt,
      });
    }

    const notifId = forceTest ? 'pocket_agy_test' : makeDoneNotifId(safeTabId || 'main');
    const agentBadge = subagentMeta && subagentMeta.handle ? `@${subagentMeta.handle} · ` : '';
    const shortTab = sanitizeSingleLine(tabTitle || 'Hội thoại', 34);
    const durStr = elapsedSec > 0 ? `${elapsedSec.toFixed(1)}s` : 'xong';

    const title = isError
      ? `⚠️ Pocket AGY lỗi (${durStr}) · ${agentBadge}${shortTab}`
      : `✅ Pocket AGY xong (${durStr}) · ${agentBadge}${shortTab}`;

    const bodyPreview = isError
      ? `💬 ${sanitizeSingleLine(displayPrompt, 70)}\n❌ ${sanitizeSingleLine(errorMessage, 220)}`
      : formatMarkdownForCard(markdown, 340);

    const notifArgs = [
      '--id', notifId,
      '--priority', 'high',
      '--title', title,
      '--content', bodyPreview,
    ];

    if (safeTabId) {
      notifArgs.push(
        '--action', buildActionCmd('open', safeTabId),
        '--button1', isError ? '🔄 Thử lại' : '▶ Chạy tiếp',
        '--button1-action', buildActionCmd(isError ? 'retry' : 'continue', safeTabId),
        '--button2', '💬 Nhắn tiếp',
        '--button2-action', buildActionCmd('reply', safeTabId, true),
        '--button3', '🌐 Mở Tab',
        '--button3-action', buildActionCmd('open', safeTabId)
      );
    } else if (hasTermuxBin(TERMUX_BINS.openUrl)) {
      const openUrl = `http://localhost:${Number(port) || 3000}/`;
      notifArgs.push('--action', `${TERMUX_BINS.openUrl} ${openUrl}`);
    }

    const tasks = [execTermuxBin(notifBin, notifArgs, { timeoutMs: 10000 })];

    if (cfg.vibrate && isVibrateAvailable()) {
      const durationMs = isError ? '400' : '240';
      tasks.push(execTermuxBin(vibrateBin, ['-d', durationMs], { timeoutMs: 5000 }));
    }

    if (cfg.tts && isTtsAvailable()) {
      const speech = buildVietnameseTtsSummary({
        tabTitle: shortTab,
        subagentHandle: subagentMeta && subagentMeta.handle ? subagentMeta.handle : '',
        markdown,
        errorMessage,
        isError,
      });
      tasks.push(
        execTermuxBin(ttsBin, ['-l', 'vi', '-n', 'VN'], {
          stdinText: speech,
          timeoutMs: 12000,
        })
      );
    }

    const [notifRes] = await Promise.all(tasks);
    return {
      ok: Boolean(notifRes && notifRes.ok),
      skipped: false,
      notifId,
      error: notifRes && !notifRes.ok ? notifRes.error : '',
    };
  }

  return {
    isAvailable,
    isVibrateAvailable,
    isTtsAvailable,
    getConfig,
    getStatus,
    updateConfig,
    notifyTurnCompleted,
  };
}

module.exports = {
  createTaskNotifyManager,
  formatMarkdownForCard,
  buildVietnameseTtsSummary,
};
