// Copyright (c) 2026 Jhinh2k8 (Pocket AGY). Non-Commercial Use Only.
'use strict';

const fs = require('node:fs');
const { spawn } = require('node:child_process');

const READ_TOOLS = 'read_directory,read_file,grep,glob,web_search_exa,web_fetch';
const SAFE_CODE_TOOLS = 'read_directory,read_file,grep,glob,write_file,edit_file,web_search_exa,web_fetch';
const SAFE_PREPROMPT = 'Ban dang chay o che do Safe Assistant trong Pocket AGY (KHONG co quyen shell/terminal). Tuyet doi KHONG co gang chay lenh shell hay agent-coord-cli.js. Chi doc/sua dung file lien quan den yeu cau cua nguoi dung, lam ngan gon va tra loi bang tieng Viet.';

const FREE_TGPT_MODELS = [
  { id: 'free/auto', label: '🆓 Free · Auto (Xoay vòng 0 Key)', provider: 'opencode', rotate: 'opencode,powerbrain,fx,aitopia,isou', maxContextTokens: 128000 },
  { id: 'free/deepseek-v4', label: '🆓 Free · DeepSeek-V4-Flash (Chat thuần)', provider: 'opencode', maxContextTokens: 128000 },
  { id: 'free/deepseek-reader', label: '🔍 Free · DeepSeek Reader (Đọc code + Web)', provider: 'opencode', tools: READ_TOOLS, maxContextTokens: 128000 },
  { id: 'free/deepseek-coder-safe', label: '✏️ Free · DeepSeek Coder Safe (Sửa file, cấm Shell)', provider: 'opencode', tools: SAFE_CODE_TOOLS, autoApproveEdits: true, maxContextTokens: 128000 },
  { id: 'free/gpt-5', label: '🆓 Free · GPT-5 (PowerBrain)', provider: 'powerbrain', maxContextTokens: 128000 },
  { id: 'free/glm-5.2', label: '🆓 Free · GLM-5.2 (FX.sh)', provider: 'fx', maxContextTokens: 128000 },
  { id: 'free/isou-web', label: '🆓 Free · Isou (Tìm kiếm Web)', provider: 'isou', maxContextTokens: 64000 },
  { id: 'free/gpt-4o-mini', label: '🆓 Free · GPT-4o-mini (Aitopia)', provider: 'aitopia', maxContextTokens: 128000 },
];

const MODEL_MAP = new Map(FREE_TGPT_MODELS.map((m) => [m.id, m]));

function isFreeModel(modelId) {
  return typeof modelId === 'string' && MODEL_MAP.has(modelId.trim());
}

function getFreeModelList() {
  return FREE_TGPT_MODELS.map(({ id, label, maxContextTokens }) => ({ id, label, maxContextTokens, custom: false }));
}

function resolveTgptBin() {
  return fs.existsSync('/usr/local/bin/tgpt') ? '/usr/local/bin/tgpt' : 'tgpt';
}

function stripAnsi(str) {
  return String(str || '')
    .replace(/\x1B\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/[\u2800-\u28FF]\s*Loading[ \t]*/g, '')
    .replace(/[\u2800-\u28FF]\s*Running\s+[a-zA-Z0-9_-]+[ \t]*/g, '')
    .replace(/\r[ \t]*(?=\r|\n|$)/g, '')
    .replace(/\r/g, '');
}

async function runFreeTgptTurn({ turnRecord, prompt, cwd, model, tabsStore, execRegistry, emitTurnEvent }) {
  const spec = MODEL_MAP.get(String(model || '').trim());
  const job = { turnId: turnRecord.turnId, tabId: turnRecord.tabId, child: null, stoppedByUser: Boolean(turnRecord.stoppedByUser), completed: false, killTimer: null };
  execRegistry.registerOneShot(job);

  const cleanupJob = () => {
    if (job.killTimer) { clearTimeout(job.killTimer); job.killTimer = null; }
    execRegistry.removeOneShot(turnRecord.turnId);
  };

  if (!spec) {
    job.completed = true; cleanupJob();
    emitTurnEvent(turnRecord, { type: 'error', error: 'Không tìm thấy model free: ' + model });
    emitTurnEvent(turnRecord, { type: 'done', code: 1, signal: null, stoppedByUser: false, fallback: false });
    return;
  }

  const modeTag = spec.autoApproveEdits ? 'free-coder-safe' : (spec.tools ? 'free-reader' : 'free-chat');
  emitTurnEvent(turnRecord, { type: 'agy', data: { event: 'init', init: { model: spec.id, permission_mode: modeTag } } });

  const cleanPrompt = String(prompt || '').trim() || 'Xin chào';

  let historyText = '';
  if (tabsStore && typeof tabsStore.getRecentContextSummary === 'function' && turnRecord.tabId) {
    try {
      let rawHist = await tabsStore.getRecentContextSummary(turnRecord.tabId, 3800);
      if (rawHist) {
        const curTag = '[Người dùng]:\n' + cleanPrompt.slice(0, 1400);
        if (rawHist.endsWith(curTag)) {
          rawHist = rawHist.slice(0, rawHist.length - curTag.length).replace(/\n\n---\n\n$/, '').trim();
        }
        historyText = rawHist.trim();
      }
    } catch {}
  }

  if (job.stoppedByUser || turnRecord.stoppedByUser) {
    job.completed = true; cleanupJob();
    emitTurnEvent(turnRecord, { type: 'done', code: 0, signal: null, stoppedByUser: true, fallback: false });
    return;
  }

  const finalPromptRaw = historyText
    ? `[Lịch sử hội thoại gần nhất trong phiên này]:\n${historyText}\n\n[Tin nhắn mới của người dùng - hãy trả lời trực tiếp tin nhắn này dựa theo ngữ cảnh trên]:\n${cleanPrompt}`
    : cleanPrompt;
  const safePrompt = finalPromptRaw.startsWith('-') ? ' ' + finalPromptRaw : finalPromptRaw;

  const args = spec.tools ? ['--provider', spec.provider] : ['-q', '--provider', spec.provider];
  if (spec.rotate) args.push('--rotate', spec.rotate);
  if (spec.tools) args.push('-t', spec.tools, '-y', '--preprompt', SAFE_PREPROMPT);
  args.push(safePrompt);

  const safeCwd = cwd && fs.existsSync(cwd) ? cwd : process.cwd();
  let fullText = '';
  let stderrBuf = '';
  let stdoutLineBuf = '';
  let child;

  const emitAnswerText = (delta) => {
    let out = delta;
    if (!fullText) out = out.replace(/^\s+/, '');
    if (!out) return;
    fullText += out;
    emitTurnEvent(turnRecord, {
      type: 'agy',
      data: { event: 'step_update', step_update: { step_index: 1, step_type: 'agent_response', state: 'ACTIVE', text_delta: out } },
    });
  };

  const isInternalLine = (line) => {
    const t = line.trim();
    if (/^Fell back to [a-zA-Z0-9_-]+$/i.test(t)) return 'skip';
    if (spec.tools && t.startsWith('Used Tool ')) return 'tool';
    return null;
  };

  const mightBeInternalPrefix = (str) => {
    const t = str.trimStart();
    if (!t) return false;
    if (t.startsWith('Fell back to') || 'Fell back to '.startsWith(t)) return true;
    if (spec.tools && (t.startsWith('Used Tool') || 'Used Tool '.startsWith(t))) return true;
    return false;
  };

  const flushLineBuffer = (forceAll) => {
    while (true) {
      const nl = stdoutLineBuf.indexOf('\n');
      if (nl !== -1) {
        const line = stdoutLineBuf.slice(0, nl);
        stdoutLineBuf = stdoutLineBuf.slice(nl + 1);
        const kind = isInternalLine(line);
        if (kind === 'skip') continue;
        if (kind === 'tool') {
          emitTurnEvent(turnRecord, { type: 'raw', text: '🔧 ' + line.trim() });
          continue;
        }
        if (line.trim() || fullText) emitAnswerText(line + '\n');
        continue;
      }
      if (!stdoutLineBuf) break;
      if (!forceAll && mightBeInternalPrefix(stdoutLineBuf)) break;
      const kind = isInternalLine(stdoutLineBuf);
      if (forceAll && kind === 'skip') {
        stdoutLineBuf = '';
      } else if (forceAll && kind === 'tool') {
        emitTurnEvent(turnRecord, { type: 'raw', text: '🔧 ' + stdoutLineBuf.trim() });
        stdoutLineBuf = '';
      } else if (forceAll || stdoutLineBuf.length >= 16) {
        emitAnswerText(stdoutLineBuf);
        stdoutLineBuf = '';
      }
      break;
    }
  };

  try {
    child = spawn(resolveTgptBin(), args, {
      cwd: safeCwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, NO_COLOR: '1', TERM: 'dumb' },
    });
    job.child = child;
  } catch (err) {
    job.completed = true; cleanupJob();
    emitTurnEvent(turnRecord, { type: 'error', error: 'Không thể chạy tgpt: ' + err.message });
    emitTurnEvent(turnRecord, { type: 'done', code: 1, signal: null, stoppedByUser: false, fallback: false });
    return;
  }

  child.on('error', (err) => {
    if (job.completed) return;
    job.completed = true; cleanupJob();
    emitTurnEvent(turnRecord, { type: 'error', error: 'Lỗi tgpt: ' + err.message });
    emitTurnEvent(turnRecord, { type: 'done', code: 1, signal: null, stoppedByUser: false, fallback: false });
  });

  child.stdout.on('data', (chunk) => {
    if (job.stoppedByUser || turnRecord.stoppedByUser) return;
    const text = stripAnsi(chunk.toString('utf8'));
    if (!text) return;
    stdoutLineBuf += text;
    flushLineBuffer(false);
  });

  child.stderr.on('data', (chunk) => {
    const cleaned = stripAnsi(chunk.toString('utf8')).trim();
    if (!cleaned || /^Fell back to /i.test(cleaned)) return;
    stderrBuf += (stderrBuf ? '\n' : '') + cleaned;
    if (spec.tools) emitTurnEvent(turnRecord, { type: 'raw', text: cleaned });
  });

  child.on('close', (code, signal) => {
    if (job.completed) return;
    job.completed = true;
    const stoppedByUser = Boolean(job.stoppedByUser || turnRecord.stoppedByUser);
    if (!stoppedByUser) flushLineBuffer(true);
    cleanupJob();
    const hasError = !stoppedByUser && (code !== 0 || (!fullText.trim() && stderrBuf));
    if (hasError) {
      const msg = stderrBuf || 'Provider ' + spec.provider + ' lỗi (mã ' + code + '). Hãy thử model Free khác.';
      emitTurnEvent(turnRecord, { type: 'error', error: msg });
      emitTurnEvent(turnRecord, { type: 'agy', data: { event: 'result', result: { status: 'ERROR', error: msg, response: fullText } } });
    } else {
      emitTurnEvent(turnRecord, { type: 'agy', data: { event: 'result', result: { status: 'OK', response: fullText } } });
    }
    emitTurnEvent(turnRecord, { type: 'done', code: code ?? 0, signal: signal || null, stoppedByUser, fallback: false });
  });
}

module.exports = { FREE_TGPT_MODELS, isFreeModel, getFreeModelList, runFreeTgptTurn };
