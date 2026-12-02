#!/usr/bin/env node
'use strict';

/**
 * Bộ kiểm thử tự động toàn diện cho Pocket AGY (Static Syntax + DOM ID Cross-check + Live E2E).
 * Chạy hoàn toàn độc lập trên PORT=3199 (và PORT=3198 cho bài test restart cô lập)
 * với POCKET_AGY_DATA_DIR=/tmp/pocket-agy-e2e — TUYỆT ĐỐI KHÔNG ĐỤNG TỚI CỔNG 3000.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const vm = require('node:vm');
const zlib = require('node:zlib');
const { spawn, execFileSync } = require('node:child_process');

const ROOT_DIR = path.resolve(__dirname, '..');
const SERVER_JS = path.join(ROOT_DIR, 'server.js');
const LIB_DIR = path.join(ROOT_DIR, 'lib');
const COORD_CLI_JS = path.join(LIB_DIR, 'agent-coord-cli.js');
const INDEX_HTML = path.join(ROOT_DIR, 'public', 'index.html');
const APP_CSS = path.join(ROOT_DIR, 'public', 'app.css');
const FEATURES_CSS = path.join(ROOT_DIR, 'public', 'features.css');
const APP_JS = path.join(ROOT_DIR, 'public', 'app.js');
const UI_CUSTOMIZER_JS = path.join(ROOT_DIR, 'public', 'ui-customizer.js');

const TEST_PORT = Number(process.env.E2E_PORT) || 3199;
const BASE_URL = `http://127.0.0.1:${TEST_PORT}`;
const E2E_DIR = TEST_PORT === 3199 ? '/tmp/pocket-agy-e2e' : `/tmp/pocket-agy-e2e-${TEST_PORT}`;
const WORK_CWD = path.join(E2E_DIR, 'workspace');
const MOCK_AGY_PATH = path.join(E2E_DIR, 'mock-agy.js');
const INVOCATIONS_LOG = path.join(E2E_DIR, 'invocations.jsonl');

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitUntil(checkFn, timeoutMs = 4000, stepMs = 50) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const result = await checkFn();
      if (result) return result;
    } catch {}
    await sleep(stepMs);
  }
  return null;
}

async function reqJson(method, urlPath, body, extraHeaders = {}, baseUrl = BASE_URL) {
  const headers = { ...extraHeaders };
  let payloadBuf = null;
  if (body !== undefined && body !== null) {
    if (Buffer.isBuffer(body)) {
      payloadBuf = body;
    } else {
      payloadBuf = Buffer.from(JSON.stringify(body), 'utf8');
      if (!headers['Content-Type']) headers['Content-Type'] = 'application/json';
    }
    headers['Content-Length'] = payloadBuf.length;
  }

  return new Promise((resolve, reject) => {
    const u = new URL(urlPath, baseUrl);
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        method,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const wireBuf = Buffer.concat(chunks);
          const decodedBuf =
            res.headers['content-encoding'] === 'gzip' && wireBuf.length > 0
              ? zlib.gunzipSync(wireBuf)
              : wireBuf;
          const raw = decodedBuf.toString('utf8');
          let json = null;
          try {
            json = raw ? JSON.parse(raw) : null;
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, headers: res.headers, raw, rawBytes: wireBuf.length, json });
        });
      }
    );
    req.on('error', reject);
    if (payloadBuf) req.write(payloadBuf);
    req.end();
  });
}

async function collectSseEvents(method, urlPath, body) {
  const payloadBuf = body ? Buffer.from(JSON.stringify(body), 'utf8') : null;
  return new Promise((resolve, reject) => {
    const u = new URL(urlPath, BASE_URL);
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        method,
        headers: payloadBuf
          ? {
              'Content-Type': 'application/json',
              'Content-Length': payloadBuf.length,
            }
          : {},
      },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          raw += chunk;
        });
        res.on('end', () => {
          const events = [];
          for (const frame of raw.split('\n\n')) {
            for (const line of frame.split('\n')) {
              if (line.startsWith('data:')) {
                try {
                  events.push(JSON.parse(line.slice(5).trim()));
                } catch {}
              }
            }
          }
          let errJson = null;
          if (res.statusCode !== 200) {
            try {
              errJson = JSON.parse(raw);
            } catch {}
          }
          resolve({ status: res.statusCode, events, errJson, raw });
        });
      }
    );
    req.on('error', reject);
    if (payloadBuf) req.write(payloadBuf);
    req.end();
  });
}

function createMockAgyScript() {
  const code = `#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const readline = require('node:readline');

const args = process.argv.slice(2);
const logFile = ${JSON.stringify(INVOCATIONS_LOG)};

function recordCall(extra = {}) {
  fs.appendFileSync(logFile, JSON.stringify({ pid: process.pid, args, cwd: process.cwd(), ...extra }) + '\\n');
}

if (args[0] === 'models') {
  console.log('Fetching available models...');
  console.log('gemini-2.5-pro    Gemini 2.5 Pro');
  console.log('claude-sonnet-4-5 Claude Sonnet 4.5');
  process.exit(0);
}

const isStreamJsonInput = args.includes('--input-format') && args[args.indexOf('--input-format') + 1] === 'stream-json';
const resumeIdx = args.indexOf('--resume');
const resumedSid = resumeIdx !== -1 ? args[resumeIdx + 1] : '';
const sessionId = resumedSid || ('conv_' + Math.random().toString(36).slice(2, 10));

async function emitTurnForPrompt(promptText) {
  recordCall({ mode: isStreamJsonInput ? 'persistent' : 'oneshot', promptPreview: String(promptText).slice(0, 300), promptFull: String(promptText).slice(0, 8000) });

  const slowMatch = String(promptText).match(/\\[SLOW_(\\d+)MS\\]/);
  const delayMs = slowMatch ? Number(slowMatch[1]) : 15;

  const writeEvt = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');

  writeEvt({
    event: 'init',
    conversation_id: sessionId,
    init: { model: 'gemini-2.5-pro', permission_mode: 'auto' },
  });

  // Bước 1: usage giả lập ban đầu (để test KHÔNG cộng dồn với bước 2!)
  writeEvt({
    event: 'step_update',
    conversation_id: sessionId,
    step_update: {
      step_index: 1,
      step_type: 'thinking',
      state: 'DONE',
      thought: 'Phân tích yêu cầu...',
      usage: {
        cache_read_tokens: 100000,
        cache_creation_input_tokens: 0,
        input_tokens: 2000,
        output_tokens: 500,
        total_tokens: 2500,
        thinking_tokens: 300,
      },
    },
  });

  await new Promise((r) => setTimeout(r, delayMs));

  // Bước 2: usage bước hoàn thành mới nhất -> kỳ vọng contextTokens = 150000 + 8000 + 20000 + 514 = 178514
  const replyText = 'Phản hồi kiểm thử cho: ' + String(promptText).split('\\n').pop().slice(0, 120);
  writeEvt({
    event: 'step_update',
    conversation_id: sessionId,
    step_update: {
      step_index: 2,
      step_type: 'agent_response',
      state: 'DONE',
      text_delta: replyText,
      usage: {
        cache_read_tokens: 150000,
        cache_creation_input_tokens: 8000,
        input_tokens: 20000,
        output_tokens: 514,
        total_tokens: 20514,
        thinking_tokens: 120,
      },
    },
  });

  writeEvt({
    event: 'result',
    conversation_id: sessionId,
    result: {
      status: 'OK',
      conversation_id: sessionId,
      response: replyText,
      usage: {
        total_tokens: 23014,
      },
    },
  });
}

if (isStreamJsonInput) {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', async (line) => {
    if (!line.trim()) return;
    const parsed = JSON.parse(line);
    const content = (parsed.message && parsed.message.content) || '';
    await emitTurnForPrompt(content);
  });
} else {
  const pArg = args.find((a) => a.startsWith('-p='));
  if (pArg) {
    emitTurnForPrompt(pArg.slice(3)).then(() => process.exit(0));
  } else {
    let stdinText = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => { stdinText += c; });
    process.stdin.on('end', () => {
      emitTurnForPrompt(stdinText).then(() => process.exit(0));
    });
  }
}
`;
  fs.writeFileSync(MOCK_AGY_PATH, code, { mode: 0o755 });
}

async function waitForServerReady(baseUrl, timeoutMs = 8000) {
  const ready = await waitUntil(async () => {
    const r = await reqJson('GET', '/api/ui', null, {}, baseUrl);
    return r.status === 200 ? r.json : null;
  }, timeoutMs, 50);
  if (ready) return ready;
  throw new Error(`Server tại ${baseUrl} không sẵn sàng sau ${timeoutMs}ms.`);
}

async function runPhase1StaticChecks() {
  console.log('1️⃣ [Phase 1] Kiểm tra cú pháp Backend, <script> vm.Script & đối chiếu 100% getElementById...');

  const jsFiles = [
    SERVER_JS,
    ...fs.readdirSync(LIB_DIR).filter((f) => f.endsWith('.js')).map((f) => path.join(LIB_DIR, f)),
  ];
  for (const file of jsFiles) {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  }
  console.log(`   ✓ node --check xanh cho ${jsFiles.length} file backend.`);

  const { getModelTier } = require(path.join(LIB_DIR, 'model-tier.js'));
  const { formatMarkdownForCard, buildVietnameseTtsSummary } = require(path.join(LIB_DIR, 'task-notify.js'));
  assert.ok(!formatMarkdownForCard('- dòng gạch đầu').startsWith('-'), 'Phải đổi dấu - đầu dòng tránh lỗi getopts');
  const ttsSample = buildVietnameseTtsSummary({
    tabTitle: 'Sửa giao diện',
    subagentHandle: 'coder',
    markdown: 'Đã hoàn tất nâng cấp tại [server.js](file:///root/pocket-agy/server.js).\n```js\nconst a = 1;\n```',
    isError: false,
  });
  assert.ok(ttsSample.includes('Agent coder') && !ttsSample.includes('const a = 1') && !ttsSample.includes('file://'), 'TTS phải lọc sạch code block và file://');
  for (const id of ['gemini-3.8-flash-low', 'gemini-3.8-flash-medium', 'claude-opus-5-5-low', 'claude-opus-5-5-medium']) {
    assert.equal(getModelTier(id), 'light', `${id} phải là hạng nhẹ`);
  }
  for (const id of ['claude-opus-5-5-high', 'gemini-4-neon-xhigh', 'Auto', 'gemini-pro-orchestrator']) {
    assert.equal(getModelTier(id), 'heavy', `${id} phải là hạng mạnh`);
  }
  assert.equal(getModelTier('Auto', 'low'), 'light');
  assert.equal(getModelTier('Auto', 'high'), 'heavy');
  assert.equal(getModelTier('claude-opus-5-5-high', 'low'), 'heavy', 'Hậu tố ID ưu tiên hơn --effort');
  console.log('   ✓ Phân hạng model nhẹ (low/medium) / mạnh (high/xhigh/Auto) OK.');

  const {
    inspectModelThinking,
    resolveModelAndThinking,
    getLowestThinkingForModel,
  } = require(path.join(LIB_DIR, 'model-thinking.js'));
  assert.equal(getLowestThinkingForModel('gpt-oss-120b-medium'), 'medium', 'gpt-oss-120b không có low, thấp nhất phải là medium');
  assert.equal(getLowestThinkingForModel('gemini-pro-orchestrator'), 'Default', 'orchestrator không chia mức thinking riêng');
  assert.equal(getLowestThinkingForModel('gemini-4-carbon-high'), 'low', 'gemini-4-carbon thấp nhất phải là low');
  const customHighOnlyCatalog = [{ id: 'reasoner-x1-high' }, { id: 'reasoner-x1-xhigh' }];
  const highOnlyInfo = inspectModelThinking('reasoner-x1-xhigh', customHighOnlyCatalog);
  assert.deepEqual(highOnlyInfo.supportedLevels, ['high', 'xhigh']);
  assert.equal(highOnlyInfo.lowestLevel, 'high', 'Model chỉ có high/xhigh thì thấp nhất phải là high');
  const resolvedOss = resolveModelAndThinking({
    modelId: 'gpt-oss-120b-medium',
    requestedEffort: 'low',
    preferLowest: true,
  });
  assert.deepEqual(
    { model: resolvedOss.model, effort: resolvedOss.effort },
    { model: 'gpt-oss-120b-medium', effort: 'medium' },
    'Không được ép --effort low gây xung đột cho gpt-oss-120b-medium'
  );
  const resolvedOrch = resolveModelAndThinking({
    modelId: 'gemini-pro-orchestrator',
    requestedEffort: 'low',
    preferLowest: true,
  });
  assert.deepEqual(
    { model: resolvedOrch.model, effort: resolvedOrch.effort },
    { model: 'gemini-pro-orchestrator', effort: 'Default' },
    'Orchestrator phải giữ Default (không truyền --effort)'
  );
  const resolvedChatHigh = resolveModelAndThinking({
    modelId: 'gemini-3.8-flash-low',
    requestedEffort: 'high',
    preferLowest: true,
  });
  assert.deepEqual(
    { model: resolvedChatHigh.model, effort: resolvedChatHigh.effort },
    { model: 'gemini-3.8-flash-high', effort: 'high' },
    'Chọn chatting ở mức high phải đồng bộ luôn hậu tố model sang -high tránh xung đột CLI'
  );
  console.log('   ✓ Unit test model-thinking (tự dò mức thấp nhất + đồng bộ biến thể khi chọn thinking tùy ý) OK.');

  const {
    parseBtwCommand,
    resolveBtwExecutionConfig,
    summarizeLiveTurnForBtw,
    buildBtwPrompt,
    createBtwRamStore,
  } = require(path.join(LIB_DIR, 'btw-helper.js'));
  assert.deepEqual(parseBtwCommand('/btw'), { isBtw: true, question: '', hasQuestion: false });
  assert.deepEqual(parseBtwCommand('  /BTW   Hàm này làm gì?  '), {
    isBtw: true,
    question: 'Hàm này làm gì?',
    hasQuestion: true,
  });
  assert.equal(parseBtwCommand('/btwrong test').isBtw, false, 'Không được khớp nhầm lệnh bắt đầu bằng /btw liền chữ');
  const btwAutoLightCfg = resolveBtwExecutionConfig({ tabModel: 'claude-opus-5-5-high' });
  assert.equal(btwAutoLightCfg.tier, 'light', 'Khi Tab dùng model nặng, /btw mặc định chuyển sang hạng nhẹ để tránh nghẽn slot');
  assert.equal(btwAutoLightCfg.mode, 'plan');
  assert.equal(btwAutoLightCfg.disableSlashCommands, true);
  const liveSnap = summarizeLiveTurnForBtw({
    completed: false,
    displayPrompt: ' Tối ưu hóa truy vấn SQL ',
    acc: {
      logsOrder: ['t1'],
      logsMap: new Map([['t1', { text: '✅ [read_file] db.js', statusClass: 'done' }]]),
      fullMarkdown: 'Đang kiểm tra index...',
    },
  });
  assert.ok(liveSnap.includes('Tối ưu hóa truy vấn SQL') && liveSnap.includes('db.js'));
  const sampleBtwPrompt = buildBtwPrompt({
    question: 'Tên file vừa đọc là gì?',
    tabTitle: 'Tối ưu DB',
    liveTurnSummary: liveSnap,
  });
  assert.ok(sampleBtwPrompt.endsWith('Tên file vừa đọc là gì?'), 'Dòng cuối của buildBtwPrompt phải là nguyên văn câu hỏi');
  const ramBtw = createBtwRamStore({ maxPerTab: 2 });
  ramBtw.recordEntry('t1', { question: 'q1', answer: 'a1' });
  ramBtw.recordEntry('t1', { question: 'q2', answer: 'a2' });
  ramBtw.recordEntry('t1', { question: 'q3', answer: 'a3' });
  assert.equal(ramBtw.getHistory('t1').length, 2, 'Kho RAM /btw phải tự cắt giới hạn maxPerTab');
  console.log('   ✓ Unit test btw-helper (parseBtwCommand, chọn slot nhẹ, liveTurnSummary, RAM store) OK.');

  const { createAgentCoordinator } = require(path.join(LIB_DIR, 'agent-coord.js'));
  const coordEvents = [];
  const unitCoord = createAgentCoordinator({ onEvent: (e) => coordEvents.push(e) });
  assert.equal(unitCoord.registerTurn({ turnId: 'plan_t', tabId: 'tab_p', cwd: '/tmp/ws', mode: 'plan' }), null, 'mode=plan không tính là coding peer gây nhiễu');
  unitCoord.registerTurn({ turnId: 'u_t1', tabId: 'tab_a', tabTitle: 'Backend', cwd: '/tmp/ws', mode: 'auto', displayPrompt: 'Sửa auth' });
  unitCoord.registerTurn({ turnId: 'u_t2', tabId: 'tab_b', tabTitle: 'API', cwd: '/tmp/ws/sub', mode: 'auto', displayPrompt: 'Thêm route' });
  assert.ok(coordEvents.some((e) => e.type === 'peer_joined'), 'Workspace con/cha chồng lấp phải kích hoạt peer_joined');
  unitCoord.recordToolStep('u_t1', { step_type: 'tool', tool_name: 'read_file', tool_info: { parameters: { Path: '/tmp/ws/shared.js' } } });
  unitCoord.recordToolStep('u_t2', { step_type: 'tool', tool_name: 'edit_file', tool_info: { parameters: { Path: '/tmp/ws/shared.js' } } });
  assert.ok(coordEvents.some((e) => e.type === 'peer_message' && e.message.kind === 'link_update'), 'Sửa file peer khác vừa đọc phải bắn link_update');
  unitCoord.recordToolStep('u_t1', { step_type: 'tool', tool_name: 'write_file', tool_info: { parameters: { Path: '/tmp/ws/shared.js' } } });
  assert.ok(coordEvents.some((e) => e.type === 'file_conflict'), 'Hai agent cùng ghi 1 file phải phát hiện file_conflict tức thì');
  unitCoord.finishTurn('u_t2', { stoppedByUser: false });
  const snapAfterFinish = unitCoord.getStatusSnapshot({ tabId: 'tab_a', turnId: 'u_t1' });
  assert.equal(snapAfterFinish.recentPeers.length, 1, 'Agent vừa xong phải lưu vào recentPeers để peer còn chạy biết file đã đổi');
  console.log('   ✓ Unit test agent-coord (chồng lấp workspace, phát hiện xung đột write-write & link read-write) OK.');

  const html = fs.readFileSync(INDEX_HTML, 'utf8');
  const appCss = fs.readFileSync(APP_CSS, 'utf8');
  const css = fs.readFileSync(FEATURES_CSS, 'utf8');
  for (const [cssName, cssContent] of [['app.css', appCss], ['features.css', css]]) {
    const openB = (cssContent.match(/\{/g) || []).length;
    const closeB = (cssContent.match(/\}/g) || []).length;
    assert.equal(openB, closeB, `${cssName} lệch dấu ngoặc nhọn { }`);
  }

  // Kiểm tra toàn bộ thẻ <script> nội tuyến + các module JS frontend bằng vm.Script
  const scriptRegex = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
  let match;
  let scriptBlockCount = 0;
  const allInlineJs = [];
  while ((match = scriptRegex.exec(html)) !== null) {
    scriptBlockCount += 1;
    const code = match[1];
    allInlineJs.push(code);
    new vm.Script(code, { filename: `index.html#script_${scriptBlockCount}` });
  }
  assert.ok(scriptBlockCount >= 1, 'Phải tìm thấy khối <script> bảo vệ safe-mode trong public/index.html');
  const appJsCode = fs.readFileSync(APP_JS, 'utf8');
  const uiCustomizerCode = fs.readFileSync(UI_CUSTOMIZER_JS, 'utf8');
  new vm.Script(appJsCode, { filename: 'public/app.js' });
  new vm.Script(uiCustomizerCode, { filename: 'public/ui-customizer.js' });
  console.log(`   ✓ Đã kiểm tra cú pháp ${scriptBlockCount} khối <script> nội tuyến + app.js + ui-customizer.js bằng vm.Script.`);

  // Kiểm tra file PWA: manifest.json, sw.js & các icon PNG chuẩn
  const manifestPath = path.join(ROOT_DIR, 'public', 'manifest.json');
  const swPath = path.join(ROOT_DIR, 'public', 'sw.js');
  assert.ok(fs.existsSync(manifestPath), 'Thiếu public/manifest.json');
  assert.ok(fs.existsSync(swPath), 'Thiếu public/sw.js');
  const manifestObj = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(manifestObj.version, '1.2.5');
  assert.equal(manifestObj.display, 'standalone');
  assert.ok(Array.isArray(manifestObj.icons) && manifestObj.icons.length >= 3);
  new vm.Script(fs.readFileSync(swPath, 'utf8'), { filename: 'public/sw.js' });
  for (const iconFile of ['icon-192.png', 'icon-512.png', 'icon-maskable-512.png', 'apple-touch-icon.png']) {
    const iconBuf = fs.readFileSync(path.join(ROOT_DIR, 'public', iconFile));
    assert.equal(iconBuf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', `${iconFile} phải là PNG hợp lệ`);
  }
  console.log('   ✓ Tài nguyên PWA v1.2.5 (manifest.json, sw.js, bộ icon PNG 192/512/maskable) hợp lệ.');

  // Đối chiếu 100% getElementById trên toàn bộ JS frontend với id trong HTML
  const htmlIds = new Set();
  const idAttrRegex = /\bid\s*=\s*["']([^"']+)["']/g;
  while ((match = idAttrRegex.exec(html)) !== null) {
    htmlIds.add(match[1]);
  }

  const combinedJs = [...allInlineJs, appJsCode, uiCustomizerCode].join('\n');
  const getByIdRegex = /getElementById\(\s*(['"`])([^'"`]+)\1\s*\)/g;
  const referencedIds = [];
  const missingIds = [];
  while ((match = getByIdRegex.exec(combinedJs)) !== null) {
    const refId = match[2];
    referencedIds.push(refId);
    if (!htmlIds.has(refId)) {
      missingIds.push(refId);
    }
  }
  assert.ok(html.includes('id="slotChip"') && combinedJs.includes('renderSlotChip'), 'Header phải có chip slot mạnh/nhẹ');
  assert.ok(
    html.includes('class="top-bar-main"') &&
      html.includes('class="header-tool-dock"') &&
      html.includes('class="header-status-strip"') &&
      html.includes('class="header-telemetry"'),
    'Header phải tách 2 tầng gọn gàng (.top-bar-main + .header-status-strip) chống tràn đè chữ trên mobile'
  );
  assert.ok(
    !css.includes('.slot-chip:not(.any-busy) { display: none; }'),
    'Chip slot mạnh/nhẹ phải hiển thị ổn định ở thanh trạng thái thay vì bị ẩn trên mobile'
  );
  assert.ok(referencedIds.length >= 60, 'Số lượng getElementById được quét quá ít bất thường.');
  assert.deepEqual(missingIds, [], `Phát hiện getElementById không khớp id HTML: ${missingIds.join(', ')}`);
  assert.ok(
    !combinedJs.includes('scheduleSaveActiveTabConfig'),
    'Phải thay thế hoàn toàn scheduleSaveActiveTabConfig cũ gây lỗi ghi đè ngược model từ tab'
  );
  assert.ok(
    combinedJs.includes('applyActiveTabConfigPatch') && combinedJs.includes('window.PocketAgyApp'),
    'Phải dùng applyActiveTabConfigPatch & cầu nối window.PocketAgyApp đồng bộ giữa app.js và ui-customizer.js'
  );
  assert.ok(
    html.includes('id="btwOverlayBackdrop"') &&
      html.includes('id="stopMainTurnMiniBtn"') &&
      combinedJs.includes("cmd: '/btw'"),
    'Giao diện phải tích hợp đầy đủ hộp nổi /btw, nút dừng phụ khi gõ /btw và gợi ý lệnh /btw'
  );
  console.log(`   ✓ 100% (${referencedIds.length}/${referencedIds.length}) lời gọi getElementById khớp hoàn toàn với id trong HTML.`);
}

async function runPhase2LiveE2E() {
  console.log(`2️⃣ [Phase 2] Khởi chạy Server E2E cô lập trên PORT=${TEST_PORT}...`);
  fs.rmSync(E2E_DIR, { recursive: true, force: true });
  fs.mkdirSync(WORK_CWD, { recursive: true });
  createMockAgyScript();

  // Tạo mock Termux Clipboard cô lập (không chạm vào Clipboard thật trên điện thoại khi chạy test!)
  const mockClipFile = path.join(E2E_DIR, 'mock-clipboard.txt');
  const mockClipGetBin = path.join(E2E_DIR, 'mock-clip-get.js');
  const mockClipSetBin = path.join(E2E_DIR, 'mock-clip-set.js');
  const mockNotifLog = path.join(E2E_DIR, 'mock-notify.jsonl');
  const mockNotifBin = path.join(E2E_DIR, 'mock-termux-notif.js');
  const mockVibrateBin = path.join(E2E_DIR, 'mock-termux-vibrate.js');
  const mockTtsBin = path.join(E2E_DIR, 'mock-termux-tts.js');

  for (const [binPath, kind] of [
    [mockNotifBin, 'notif'],
    [mockVibrateBin, 'vibrate'],
  ]) {
    fs.writeFileSync(
      binPath,
      `#!/usr/bin/env node\nconst fs = require('node:fs');\nfs.appendFileSync(${JSON.stringify(mockNotifLog)}, JSON.stringify({ kind: ${JSON.stringify(kind)}, args: process.argv.slice(2), stdin: '' }) + '\\n');\n`,
      { mode: 0o755 }
    );
  }
  fs.writeFileSync(
    mockTtsBin,
    `#!/usr/bin/env node\nconst fs = require('node:fs');\nconst stdin = fs.readFileSync(0, 'utf8');\nfs.appendFileSync(${JSON.stringify(mockNotifLog)}, JSON.stringify({ kind: 'tts', args: process.argv.slice(2), stdin }) + '\\n');\n`,
    { mode: 0o755 }
  );
  fs.writeFileSync(
    mockClipGetBin,
    `#!/usr/bin/env node\nconst fs = require('node:fs');\nconst f = ${JSON.stringify(mockClipFile)};\nif (fs.existsSync(f)) {\n  const val = fs.readFileSync(f, 'utf8');\n  if (val === '__SIMULATE_HANG__') { setTimeout(() => {}, 10000); return; }\n  process.stdout.write(val);\n}\n`,
    { mode: 0o755 }
  );
  fs.writeFileSync(
    mockClipSetBin,
    `#!/usr/bin/env node\nconst fs = require('node:fs');\nif (process.argv.length > 2) { process.stderr.write('unexpected argv'); process.exit(2); }\nlet data = '';\nprocess.stdin.setEncoding('utf8');\nprocess.stdin.on('data', (c) => { data += c; });\nprocess.stdin.on('end', () => { fs.writeFileSync(${JSON.stringify(mockClipFile)}, data, 'utf8'); });\n`,
    { mode: 0o755 }
  );

  const serverChild = spawn(process.execPath, [SERVER_JS], {
    cwd: ROOT_DIR,
    env: {
      ...process.env,
      POCKET_AGY_SUPERVISED: '',
      PORT: String(TEST_PORT),
      POCKET_AGY_DATA_DIR: E2E_DIR,
      POCKET_AGY_BIN: MOCK_AGY_PATH,
      POCKET_AGY_CLIPBOARD_GET_BIN: mockClipGetBin,
      POCKET_AGY_CLIPBOARD_SET_BIN: mockClipSetBin,
      POCKET_AGY_NOTIF_BIN: mockNotifBin,
      POCKET_AGY_VIBRATE_BIN: mockVibrateBin,
      POCKET_AGY_TTS_BIN: mockTtsBin,
      POCKET_AGY_MAX_ATTACHMENT_BYTES: String(2 * 1024 * 1024), // 2MB để test vượt ngưỡng nhanh gọn
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    const bootUi = await waitForServerReady(BASE_URL);
    assert.ok(bootUi.serverBootId, 'Thiếu serverBootId từ /api/ui');
    assert.equal(bootUi.version, '1.2.5', '/api/ui phải báo cáo version 1.2.5');
    assert.equal(bootUi.versionLabel, 'v1.2.5', '/api/ui phải báo cáo versionLabel v1.2.5');

    // 1. Kiểm tra tương thích ngược hệ thống /api/ui/*, nén Gzip + ETag 304 và static files
    const idxRes = await reqJson('GET', '/', null, { 'Accept-Encoding': 'gzip' });
    assert.equal(idxRes.status, 200);
    assert.equal(idxRes.headers['content-encoding'], 'gzip', 'GET / phải trả nén gzip cho mobile');
    assert.ok(idxRes.raw.includes('tokenBadgeBtn'));

    const appJsGzip = await reqJson('GET', '/app.js', null, { 'Accept-Encoding': 'gzip' });
    assert.equal(appJsGzip.status, 200);
    assert.equal(appJsGzip.headers['content-encoding'], 'gzip');
    assert.ok(appJsGzip.headers.etag, 'Static file phải có ETag');
    assert.ok(appJsGzip.rawBytes < Buffer.byteLength(appJsGzip.raw, 'utf8') * 0.55, 'Gzip phải giảm ít nhất ~45% dung lượng mạng');

    const appJs304 = await reqJson('GET', '/app.js', null, { 'If-None-Match': appJsGzip.headers.etag });
    assert.equal(appJs304.status, 304, 'Khi khớp ETag phải trả 304 Not Modified (0 byte tải lại)');
    assert.equal(appJs304.rawBytes, 0);

    const appCssRes = await reqJson('GET', '/app.css');
    const uiCustRes = await reqJson('GET', '/ui-customizer.js');
    assert.equal(appCssRes.status, 200);
    assert.equal(uiCustRes.status, 200);

    const featCssRes = await reqJson('GET', '/features.css');
    assert.equal(featCssRes.status, 200);

    const uiCfgRes = await reqJson('POST', '/api/ui/config', {
      background: { mode: 'url', imageUrl: 'https://example.com/bg.jpg" onload="evil()' },
      themeVars: { accent: '#10b981' },
    });
    assert.equal(uiCfgRes.status, 200);
    assert.ok(!uiCfgRes.json.background.imageUrl.includes('"'), 'Phải lọc sạch dấu nháy kép trong URL CSS');

    const skinRes = await reqJson('POST', '/api/ui/skin', {
      name: 'dollar-test.html',
      content: '<html><body>Price is $& and $$100</body></html>',
      activate: true,
    });
    assert.equal(skinRes.status, 200);
    const customIdx = await reqJson('GET', '/');
    assert.ok(customIdx.raw.includes('Price is $& and $$100'), 'Không được lỗi ký tự $ khi chèn rescue snippet');
    assert.ok(customIdx.raw.includes('pocket-agy-rescue-host'));
    await reqJson('POST', '/api/ui/activate', { skinId: '' });

    console.log('   ✓ Tương thích /api/ui/*, lọc CSS URL & chống lỗi $ trong HTML skin OK.');

    // 2. Quản lý Đa Tab: tạo, đổi tên, ghim, lưu trữ, khôi phục, xóa, chống Path Traversal
    const initTabs = await reqJson('GET', '/api/tabs?includeActive=1');
    assert.equal(initTabs.status, 200);
    assert.equal(initTabs.json.tabs.length, 1);
    const tab1Id = initTabs.json.activeTabId;
    assert.equal(initTabs.json.tabs[0].contextTokens, 0, 'Tab mới phải bắt đầu ở 0 contextTokens');

    const traversalRes = await reqJson('GET', '/api/tabs?id=../ui-state');
    assert.equal(traversalRes.status, 400, 'Phải chặn Path Traversal trên tabId');

    const createTab2 = await reqJson('POST', '/api/tabs', { cwd: WORK_CWD, model: 'Auto', mode: 'auto' });
    assert.equal(createTab2.status, 200);
    const tab2Id = createTab2.json.tab.id;

    const createTab3 = await reqJson('POST', '/api/tabs', { cwd: WORK_CWD });
    const tab3Id = createTab3.json.tab.id;

    const patchTab2 = await reqJson('PATCH', '/api/tabs', {
      id: tab2Id,
      title: 'Tab Kiểm Thử <script>alert(1)</script>',
      pinned: true,
      archived: true,
    });
    assert.equal(patchTab2.status, 200);
    assert.equal(patchTab2.json.tab.pinned, true);
    assert.equal(patchTab2.json.tab.archived, true);

    const restoreTab2 = await reqJson('PATCH', '/api/tabs', { id: tab2Id, archived: false });
    assert.equal(restoreTab2.json.tab.archived, false);

    const delTab3 = await reqJson('DELETE', `/api/tabs?id=${encodeURIComponent(tab3Id)}`);
    assert.equal(delTab3.status, 200);
    assert.ok(!fs.existsSync(path.join(E2E_DIR, 'tabs', `${tab3Id}.json`)), 'Xóa vĩnh viễn phải xóa cả file <tabId>.json');

    console.log('   ✓ Tạo / Đổi tên / Ghim / Lưu trữ / Khôi phục / Xóa vĩnh viễn Tab OK.');

    // 3. Kiểm tra tính toán contextTokens (bao gồm cache_read_tokens, KHÔNG cộng dồn) & --add-dir
    const longQuestion = 'Hãy giải thích kiến trúc bất đồng bộ của dự án Pocket AGY trên thiết bị di động thật chi tiết';
    const chat1 = await collectSseEvents('POST', '/api/chat', {
      tabId: tab1Id,
      prompt: longQuestion,
      cwd: WORK_CWD,
      model: 'Auto',
      mode: 'auto',
      effort: 'Default',
    });
    assert.equal(chat1.status, 200);
    const doneEvt1 = chat1.events.find((e) => e.type === 'done');
    assert.ok(doneEvt1, 'Phải nhận được sự kiện done');
    assert.equal(doneEvt1.tabId, tab1Id, 'Mọi sự kiện SSE phải gắn đúng tabId');
    assert.equal(
      doneEvt1.contextTokens,
      178514,
      'contextTokens phải bằng 150000 + 8000 + 20000 + 514 = 178514 (ghi đè bước cuối, không cộng dồn bước 1)'
    );

    const tab1Detail = await reqJson('GET', `/api/tabs?id=${encodeURIComponent(tab1Id)}`);
    assert.equal(tab1Detail.json.tab.contextTokens, 178514);
    assert.equal(tab1Detail.json.tab.tokenBreakdown.cacheReadTokens, 150000);
    assert.equal(tab1Detail.json.tab.tokenBreakdown.cacheCreationTokens, 8000);
    assert.ok(tab1Detail.json.tab.title.length <= 36, 'Tự đặt tiêu đề Tab cắt gọn ~36 ký tự');
    assert.equal(tab1Detail.json.messages.length, 2, 'Server phải tự lưu cả tin nhắn user và assistant');
    const mainSessionId = tab1Detail.json.tab.sessionId;
    assert.ok(mainSessionId.startsWith('conv_'), 'Phải lưu sessionId vào Tab');

    // Kiểm tra --add-dir có được truyền cho tiến trình agy
    const invLines = fs.readFileSync(INVOCATIONS_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(invLines.length >= 1);
    const addDirIdx = invLines[0].args.indexOf('--add-dir');
    assert.ok(addDirIdx !== -1, 'Bắt buộc truyền --add-dir vào agy');
    assert.equal(invLines[0].args[addDirIdx + 1], path.join(E2E_DIR, 'attachments'));

    console.log('   ✓ Công thức contextTokens (178,514 có cache_read_tokens), tự lưu Tab & --add-dir OK.');

    // 4. Kiểm tra tự lưu ngầm khi trình duyệt ngắt kết nối giữa chừng
    await new Promise((resolve, reject) => {
      const bodyBuf = Buffer.from(
        JSON.stringify({
          tabId: tab2Id,
          prompt: '[SLOW_250MS] Chạy ngầm khi tắt trình duyệt',
          cwd: WORK_CWD,
        }),
        'utf8'
      );
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: TEST_PORT,
          path: '/api/chat',
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Content-Length': bodyBuf.length },
        },
        (res) => {
          res.once('data', () => {
            // Đóng cứng kết nối trình duyệt ngay khi vừa mở stream!
            res.destroy();
            resolve();
          });
        }
      );
      req.on('error', () => resolve());
      req.write(bodyBuf);
      req.end();
    });

    // Chờ lượt chạy ngầm hoàn tất trên server sau khi trình duyệt đã ngắt socket
    await waitUntil(async () => {
      const st = await reqJson('GET', `/api/turn/status?tabId=${encodeURIComponent(tab2Id)}`);
      return st.json && st.json.hasTurn && st.json.turn && st.json.turn.completed;
    }, 4000, 50);

    const tab2AfterDisconnect = await reqJson('GET', `/api/tabs?id=${encodeURIComponent(tab2Id)}`);
    assert.equal(tab2AfterDisconnect.json.messages.length, 2, 'Đóng trình duyệt giữa chừng thì Server vẫn phải tự lưu câu trả lời khi xong');
    assert.ok(tab2AfterDisconnect.json.messages[1].text.includes('Chạy ngầm khi tắt trình duyệt'));

    console.log('   ✓ Tự lưu kết quả ngầm trên Server khi trình duyệt đã đóng hoàn toàn OK.');

    // 5. Giới hạn 2 slot model mạnh (Auto) & Cô lập dừng theo Tab
    const extraTabRes = await reqJson('POST', '/api/tabs', { cwd: WORK_CWD });
    const extraTabId = extraTabRes.json.tab.id;

    const pSlow1 = collectSseEvents('POST', '/api/chat', {
      tabId: tab1Id,
      prompt: '[SLOW_450MS] Luồng song song 1',
      cwd: WORK_CWD,
      sessionId: mainSessionId,
    });
    const pSlow2 = collectSseEvents('POST', '/api/chat', {
      tabId: tab2Id,
      prompt: '[SLOW_550MS] Luồng song song 2',
      cwd: WORK_CWD,
    });

    await waitUntil(async () => {
      const st = await reqJson('GET', `/api/turn/status?tabId=${encodeURIComponent(tab1Id)}`);
      return st.json && st.json.runningTabIds && st.json.runningTabIds.length === 2;
    }, 2000, 30);

    const statusWhileRunning = await reqJson('GET', `/api/turn/status?tabId=${encodeURIComponent(tab1Id)}`);
    assert.equal(statusWhileRunning.json.runningTabIds.length, 2, 'runningTabIds phải ghi nhận cả 2 Tab đang chạy');

    // Lượt thứ 3 đồng thời phải bị chặn 409 để bảo vệ RAM Termux
    const thirdConcurrent = await reqJson('POST', '/api/chat', {
      tabId: extraTabId,
      prompt: 'Luồng thứ 3 vượt ngưỡng',
      cwd: WORK_CWD,
    });
    assert.equal(thirdConcurrent.status, 409, 'Vượt quá 2 slot model mạnh phải trả mã 409');

    // Dừng riêng Tab 2 -> KHÔNG được làm chết tiến trình đang chạy của Tab 1!
    const stopTab2Res = await reqJson('POST', '/api/stop', { tabId: tab2Id });
    assert.equal(stopTab2Res.status, 200);
    assert.equal(stopTab2Res.json.stopped, true);

    const [resSlow1, resSlow2] = await Promise.all([pSlow1, pSlow2]);
    const slow1Done = resSlow1.events.find((e) => e.type === 'done');
    const slow2Done = resSlow2.events.find((e) => e.type === 'done');
    assert.equal(slow1Done.stoppedByUser, false, 'Dừng Tab 2 tuyệt đối không được giết tiến trình của Tab 1');
    assert.equal(slow2Done.stoppedByUser, true, 'Tab 2 phải dừng theo yêu cầu');

    console.log('   ✓ Giới hạn 2 slot mạnh (409) & cô lập Stop theo từng Tab OK.');

    // 5b. Slot theo hạng model: 2 mạnh (high/Auto) + 2 nhẹ (low/medium), hết slot -> báo full, không xếp hàng
    const tierTabIds = [];
    for (let i = 0; i < 6; i++) {
      const created = await reqJson('POST', '/api/tabs', { cwd: WORK_CWD });
      tierTabIds.push(created.json.tab.id);
    }
    const [tH1, tH2, tL1, tL2, tHx, tLx] = tierTabIds;
    const chatBody = (tabId, model, tag) => ({ tabId, model, prompt: `[SLOW_1500MS] ${tag}`, cwd: WORK_CWD });

    const pH1 = collectSseEvents('POST', '/api/chat', chatBody(tH1, 'Auto', 'mạnh 1'));
    const pH2 = collectSseEvents('POST', '/api/chat', chatBody(tH2, 'claude-opus-5-5-high', 'mạnh 2'));
    const pL1 = collectSseEvents('POST', '/api/chat', chatBody(tL1, 'gemini-3.8-flash-medium', 'nhẹ 1'));
    await waitUntil(async () => {
      const st = await reqJson('GET', `/api/turn/status?tabId=${encodeURIComponent(tH1)}`);
      return st.json && st.json.slots && st.json.slots.heavy.used === 2 && st.json.slots.light.used === 1;
    }, 2000, 30);

    const heavy3 = await reqJson('POST', '/api/chat', chatBody(tHx, 'gemini-4-neon-xhigh', 'mạnh 3'));
    assert.equal(heavy3.status, 409, 'Slot mạnh thứ 3 phải full');
    assert.equal(heavy3.json.code, 'tier_slots_full');
    assert.equal(heavy3.json.tier, 'heavy');
    assert.match(heavy3.json.error, /full/i);

    // Model nhẹ vẫn chạy được dù 2 slot mạnh đã đầy
    const pL2 = collectSseEvents('POST', '/api/chat', chatBody(tL2, 'claude-opus-5-5-low', 'nhẹ 2'));
    await waitUntil(async () => {
      const st = await reqJson('GET', `/api/turn/status?tabId=${encodeURIComponent(tH1)}`);
      return st.json && st.json.slots && st.json.slots.heavy.used === 2 && st.json.slots.light.used === 2;
    }, 2000, 30);

    const slotStatus = await reqJson('GET', `/api/turn/status?tabId=${encodeURIComponent(tH1)}`);
    assert.deepEqual(slotStatus.json.slots, { heavy: { used: 2, max: 2 }, light: { used: 2, max: 2 } });
    assert.equal(slotStatus.json.maxConcurrentTurns, 4);
    const tabsIndexWhileBusy = await reqJson('GET', '/api/tabs');
    assert.deepEqual(tabsIndexWhileBusy.json.slots, slotStatus.json.slots, '/api/tabs phải kèm slots để UI vẽ chip header');

    const fifth = await reqJson('POST', '/api/chat', chatBody(tLx, 'gemini-3.8-flash-low', 'thứ 5'));
    assert.equal(fifth.status, 409, 'Lượt thứ 5 (đủ 4 slot) phải bị chặn');

    for (const tid of [tH1, tH2, tL1, tL2]) {
      await reqJson('POST', '/api/stop', { tabId: tid });
    }
    await Promise.all([pH1, pH2, pL1, pL2]);

    const afterFree = await reqJson('GET', `/api/turn/status?tabId=${encodeURIComponent(tH1)}`);
    assert.deepEqual(afterFree.json.slots, { heavy: { used: 0, max: 2 }, light: { used: 0, max: 2 } });
    console.log('   ✓ Slot theo hạng 2 mạnh + 2 nhẹ (low/medium nhẹ, high/xhigh/Auto mạnh), hết slot báo full OK.');

    // 5c. Bấm Dừng xong server tự dựng lại worker ấm -> tin nhắn kế tiếp không phải khởi động lại model
    const rewarmTabA = (await reqJson('POST', '/api/tabs', { cwd: WORK_CWD })).json.tab.id;
    await collectSseEvents('POST', '/api/chat', { tabId: rewarmTabA, prompt: 'Mở đầu phiên', cwd: WORK_CWD });
    const sessionBeforeStop = (await reqJson('GET', `/api/tabs?id=${encodeURIComponent(rewarmTabA)}`)).json.tab.sessionId;
    assert.ok(sessionBeforeStop.startsWith('conv_'), 'Tab phải có sessionId trước khi Dừng');

    const pStopA = collectSseEvents('POST', '/api/chat', { tabId: rewarmTabA, prompt: '[SLOW_3000MS] sẽ bị dừng', cwd: WORK_CWD });
    await sleep(400);
    await reqJson('POST', '/api/stop', { tabId: rewarmTabA });
    await pStopA;
    await sleep(1200);
    const afterStopA = await collectSseEvents('POST', '/api/chat', { tabId: rewarmTabA, prompt: 'Tin nhắn ngay sau khi Dừng', cwd: WORK_CWD });
    const afterStopADone = afterStopA.events.find((e) => e.type === 'done');
    assert.equal(afterStopADone.reusedWorker, true, 'Sau khi Dừng, worker ấm (--resume) phải được dựng lại sẵn cho Tab đã có phiên');
    const sessionAfterStop = (await reqJson('GET', `/api/tabs?id=${encodeURIComponent(rewarmTabA)}`)).json.tab.sessionId;
    assert.equal(sessionAfterStop, sessionBeforeStop, 'Phiên của Tab phải giữ nguyên sau khi Dừng rồi chat tiếp');

    // Tab mới tinh: gửi xong hủy ngay (chưa có phiên) vẫn phải có worker sẵn cho tin kế tiếp
    const rewarmTabB = (await reqJson('POST', '/api/tabs', { cwd: WORK_CWD })).json.tab.id;
    const pStopB = collectSseEvents('POST', '/api/chat', { tabId: rewarmTabB, prompt: '[SLOW_3000MS] hủy ngay', cwd: WORK_CWD });
    await sleep(300);
    await reqJson('POST', '/api/stop', { tabId: rewarmTabB });
    await pStopB;
    await sleep(1200);
    const afterStopB = await collectSseEvents('POST', '/api/chat', { tabId: rewarmTabB, prompt: 'Gửi lại sau khi hủy', cwd: WORK_CWD });
    const afterStopBDone = afterStopB.events.find((e) => e.type === 'done');
    assert.equal(afterStopBDone.reusedWorker, true, 'Hủy ngay sau khi gửi (chưa có phiên) vẫn phải dựng lại worker ấm cho Tab');

    // Xóa Tab / không chạy nền vô ích: Dừng rồi xóa Tab thì không được dựng worker mới
    const rewarmTabC = (await reqJson('POST', '/api/tabs', { cwd: WORK_CWD })).json.tab.id;
    const pStopC = collectSseEvents('POST', '/api/chat', { tabId: rewarmTabC, prompt: '[SLOW_3000MS] dừng rồi xóa', cwd: WORK_CWD });
    await sleep(300);
    await reqJson('POST', '/api/stop', { tabId: rewarmTabC });
    await reqJson('DELETE', `/api/tabs?id=${encodeURIComponent(rewarmTabC)}`);
    await pStopC;
    console.log('   ✓ Dừng xong tự dựng lại worker ấm (có phiên / chưa có phiên), chat tiếp không cold start OK.');

    // 6. Custom Models (Regex chặn injection) & Subagent (Sticky + Warm Worker Pool + phiên riêng cô lập)
    const badModel1 = await reqJson('POST', '/api/models/custom', { id: '-inject-flag' });
    assert.equal(badModel1.status, 400);
    const badModel2 = await reqJson('POST', '/api/models/custom', { id: 'bad model;rm' });
    assert.equal(badModel2.status, 400);

    const addCustomModel = await reqJson('POST', '/api/models/custom', {
      id: 'openrouter/deepseek-r1:free',
      label: 'DeepSeek R1',
      maxContextTokens: 163840,
    });
    assert.equal(addCustomModel.status, 200);

    const modelsGet = await reqJson('GET', '/api/models');
    const foundCustom = modelsGet.json.models.find((m) => m.id === 'openrouter/deepseek-r1:free');
    assert.ok(foundCustom && foundCustom.custom === true && foundCustom.maxContextTokens === 163840);

    const saGet = await reqJson('GET', '/api/subagents');
    assert.ok(saGet.json.subagents.some((s) => s.handle === 'coder' && s.tag === 'coding'));
    assert.ok(saGet.json.subagents.some((s) => s.handle === 'reviewer' && s.tag === 'coding'));
    assert.ok(saGet.json.subagents.some((s) => s.handle === 'researcher' && s.tag === 'coding'));
    assert.ok(saGet.json.subagents.some((s) => s.handle === 'chat' && s.tag === 'chatbot'));

    const badSaTag = await reqJson('POST', '/api/subagents', {
      handle: '@badtag',
      tag: 'invalid_role',
      name: 'Sai tag',
    });
    assert.equal(badSaTag.status, 400, 'Phải chặn tag Subagent không hợp lệ');

    // Kiểm thử Agent tag="chatbot": pre-warm ngay khi ghim + chạy trong chat-sandbox rỗng + cờ --disable-slash-commands + --mode plan + --effort low
    const pinChatPatch = await reqJson('PATCH', '/api/tabs', {
      id: tab1Id,
      activeSubagentHandle: 'chat',
    });
    assert.equal(pinChatPatch.status, 200);
    await sleep(180);

    const chatbotTurn = await collectSseEvents('POST', '/api/chat', {
      tabId: tab1Id,
      prompt: 'Chào bạn hiền, nay trời đẹp nhỉ!',
      cwd: WORK_CWD,
    });
    assert.equal(chatbotTurn.status, 200);
    const chatbotDone = chatbotTurn.events.find((e) => e.type === 'done');
    assert.ok(chatbotDone && chatbotDone.subagent, 'Phải trả về thông tin subagent cho lượt @chat');
    assert.equal(chatbotDone.subagent.handle, 'chat');
    assert.equal(chatbotDone.subagent.tag, 'chatbot', 'Subagent @chat phải mang tag="chatbot"');
    assert.equal(chatbotDone.reusedWorker, true, 'Ghim @chat trước khi gửi phải dựng sẵn worker ấm (0ms cold start ngay tin đầu)');

    const invsAfterChatbot = fs.readFileSync(INVOCATIONS_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const chatbotInv = invsAfterChatbot[invsAfterChatbot.length - 1];
    assert.equal(chatbotInv.cwd, path.join(E2E_DIR, 'chat-sandbox'), 'Agent chatbot phải chạy trong thư mục chat-sandbox rỗng cô lập');
    assert.ok(chatbotInv.args.includes('--disable-slash-commands'), 'Agent chatbot phải bật --disable-slash-commands để cắt quét skills/slash');
    const cbModeIdx = chatbotInv.args.indexOf('--mode');
    assert.ok(cbModeIdx !== -1 && chatbotInv.args[cbModeIdx + 1] === 'plan', 'Agent chatbot phải khóa --mode plan');
    const cbEffIdx = chatbotInv.args.indexOf('--effort');
    assert.ok(cbEffIdx !== -1 && chatbotInv.args[cbEffIdx + 1] === 'low', 'Agent chatbot mặc định phải ép --effort low');
    assert.ok(!chatbotInv.promptPreview.includes('TÓM TẮT NGỮ CẢNH GẦN NHẤT CỦA TAB'), 'Agent chatbot mặc định không nhồi ngữ cảnh code của Tab');

    const tab1AfterChatbot = await reqJson('GET', `/api/tabs?id=${encodeURIComponent(tab1Id)}`);
    assert.equal(tab1AfterChatbot.json.tab.cwd, WORK_CWD, 'Chạy @chat trong sandbox không được làm đổi cwd gốc của Tab');

    // 6b. Kiểm thử Tag "chatting" nâng cao:
    // (1) Model không có low (gpt-oss-120b-medium) -> tự động set mức thấp nhất là medium thay vì low
    const addOssChat = await reqJson('POST', '/api/subagents', {
      handle: '@chat_oss',
      tag: 'chatting',
      name: 'Chat GPT-OSS',
      model: 'gpt-oss-120b-medium',
    });
    assert.equal(addOssChat.status, 200);
    assert.equal(addOssChat.json.subagent.tag, 'chatbot', 'Tag alias "chatting" phải chuẩn hóa hợp lệ');
    assert.equal(addOssChat.json.subagent.model, 'gpt-oss-120b-medium');
    assert.equal(addOssChat.json.subagent.effort, 'medium', 'Model không có low phải tự nhận mức thấp nhất là medium');

    const ossChatTurn = await collectSseEvents('POST', '/api/chat', {
      tabId: tab1Id,
      prompt: '@chat_oss Chào từ model không có low',
      cwd: WORK_CWD,
    });
    assert.equal(ossChatTurn.status, 200);
    const invsAfterOss = fs.readFileSync(INVOCATIONS_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const ossInv = invsAfterOss[invsAfterOss.length - 1];
    const ossModelIdx = ossInv.args.indexOf('--model');
    const ossEffIdx = ossInv.args.indexOf('--effort');
    assert.equal(ossInv.args[ossModelIdx + 1], 'gpt-oss-120b-medium');
    assert.equal(ossInv.args[ossEffIdx + 1], 'medium', 'Phải truyền --effort medium khớp với mức thấp nhất của gpt-oss-120b');

    // (2) Model không hỗ trợ --effort (gemini-pro-orchestrator) -> tự giữ Default, không truyền --effort
    const addOrchChat = await reqJson('POST', '/api/subagents', {
      handle: '@chat_orch',
      tag: 'chatting',
      name: 'Chat Orchestrator',
      model: 'gemini-pro-orchestrator',
    });
    assert.equal(addOrchChat.status, 200);
    assert.equal(addOrchChat.json.subagent.effort, 'Default');
    const orchChatTurn = await collectSseEvents('POST', '/api/chat', {
      tabId: tab1Id,
      prompt: '@chat_orch Chào từ orchestrator',
      cwd: WORK_CWD,
    });
    assert.equal(orchChatTurn.status, 200);
    const invsAfterOrch = fs.readFileSync(INVOCATIONS_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const orchInv = invsAfterOrch[invsAfterOrch.length - 1];
    assert.equal(orchInv.args.includes('--effort'), false, 'Orchestrator không được truyền cờ --effort');

    // (3) Cho phép chọn mức thinking cao (vd: chatting ở mức high) -> tự đồng bộ model sang biến thể -high
    const upgradeChatHigh = await reqJson('POST', '/api/subagents', {
      handle: '@chat',
      tag: 'chatting',
      name: 'Trò chuyện sâu sắc',
      model: 'gemini-3.8-flash-low',
      effort: 'high',
    });
    assert.equal(upgradeChatHigh.status, 200);
    assert.equal(upgradeChatHigh.json.subagent.model, 'gemini-3.8-flash-high', 'Đổi thinking của @chat sang high phải đồng bộ luôn biến thể model -high');
    assert.equal(upgradeChatHigh.json.subagent.effort, 'high');

    const highChatTurn = await collectSseEvents('POST', '/api/chat', {
      tabId: tab1Id,
      prompt: '@chat Bàn luận triết học ở mức thinking high',
      cwd: WORK_CWD,
    });
    assert.equal(highChatTurn.status, 200);
    const invsAfterHighChat = fs.readFileSync(INVOCATIONS_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const highChatInv = invsAfterHighChat[invsAfterHighChat.length - 1];
    assert.equal(highChatInv.cwd, path.join(E2E_DIR, 'chat-sandbox'), 'Chatting ở mức high vẫn chạy trong sandbox rỗng nhanh nhẹ');
    assert.equal(highChatInv.args[highChatInv.args.indexOf('--model') + 1], 'gemini-3.8-flash-high');
    assert.equal(highChatInv.args[highChatInv.args.indexOf('--effort') + 1], 'high', 'Chatting phải chạy đúng ở mức --effort high người dùng chọn');
    console.log('   ✓ Tag Chatting tự dò mức thinking thấp nhất theo từng model & cho phép chọn mức thinking (vd: high) OK.');

    await collectSseEvents('POST', '/api/chat', { tabId: tab1Id, prompt: '@off', cwd: WORK_CWD });

    const addSa = await reqJson('POST', '/api/subagents', {
      handle: '@auditor',
      name: 'Kiểm toán viên',
      model: 'openrouter/deepseek-r1:free',
      mode: 'plan',
      effort: 'high',
      includeTabContext: true,
      systemPrompt: 'Kiểm tra an toàn hệ thống.',
    });
    assert.equal(addSa.status, 200);

    const subagentChat = await collectSseEvents('POST', '/api/chat', {
      tabId: tab1Id,
      prompt: '@auditor Rà soát lại cấu hình bảo mật',
      cwd: WORK_CWD,
      sessionId: mainSessionId,
    });
    assert.equal(subagentChat.status, 200);
    const saDone = subagentChat.events.find((e) => e.type === 'done');
    assert.equal(saDone.subagent.handle, 'auditor');
    assert.equal(saDone.activeSubagentHandle, 'auditor', 'Gọi @subagent phải tự động ghim Sticky cho Tab');
    assert.ok(saDone.subagentSessionId.startsWith('conv_'), 'Subagent phải có sessionId riêng để giữ ấm');

    // Xác minh tiến trình Subagent chạy persistent stream-json, KHÔNG truyền --resume <sessionId_chính> và KHÔNG ghi đè sessionId của Tab 1
    const allInvs1 = fs.readFileSync(INVOCATIONS_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const saInv1 = allInvs1[allInvs1.length - 1];
    assert.equal(saInv1.mode, 'persistent', 'Subagent phải dùng persistent warm worker (không tự tắt sau 1 câu)');
    assert.ok(!saInv1.args.includes('--resume'), 'Lượt đầu của Subagent TUYỆT ĐỐI KHÔNG truyền --resume của phiên chính');
    assert.ok(saInv1.args.includes('--add-dir'), 'Subagent vẫn phải có --add-dir');

    const tab1AfterSa = await reqJson('GET', `/api/tabs?id=${encodeURIComponent(tab1Id)}`);
    assert.equal(tab1AfterSa.json.tab.sessionId, mainSessionId, 'Subagent không được làm hỏng sessionId chính của Tab');
    assert.equal(tab1AfterSa.json.tab.activeSubagentHandle, 'auditor', 'Tab phải ghi nhớ activeSubagentHandle = auditor');
    assert.equal(tab1AfterSa.json.tab.subagentSessions.auditor.sessionId, saDone.subagentSessionId);

    // Lượt 2 trên Tab 1 KHÔNG gõ @auditor + gửi sessionId rỗng "" -> phải tự định tuyến tiếp vào @auditor VÀ tái sử dụng đúng Warm Worker PID!
    const subagentChat2 = await collectSseEvents('POST', '/api/chat', {
      tabId: tab1Id,
      prompt: 'Kiểm tra tiếp phần phân quyền mà không cần gõ lại @auditor',
      cwd: WORK_CWD,
      sessionId: '',
    });
    assert.equal(subagentChat2.status, 200);
    const saDone2 = subagentChat2.events.find((e) => e.type === 'done');
    assert.equal(saDone2.subagent.handle, 'auditor', 'Tin nhắn tiếp theo phải tự động vào Sticky Subagent @auditor');
    assert.equal(saDone2.reusedWorker, true, 'Lượt 2 của Subagent phải tái sử dụng Warm Worker (0ms cold start)');

    const allInvs2 = fs.readFileSync(INVOCATIONS_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const saInv2 = allInvs2[allInvs2.length - 1];
    assert.equal(saInv2.pid, saInv1.pid, 'Phải dùng lại đúng PID tiến trình agy đang mở sẵn');

    // Gỡ ghim bằng lệnh @off -> phản hồi tức thì, quay về phiên chính của Tab
    const unpinChat = await collectSseEvents('POST', '/api/chat', {
      tabId: tab1Id,
      prompt: '@off',
      cwd: WORK_CWD,
    });
    assert.equal(unpinChat.status, 200);
    const unpinDone = unpinChat.events.find((e) => e.type === 'done');
    assert.equal(unpinDone.activeSubagentHandle, '');

    const tab1AfterUnpin = await reqJson('GET', `/api/tabs?id=${encodeURIComponent(tab1Id)}`);
    assert.equal(tab1AfterUnpin.json.tab.activeSubagentHandle, '');
    assert.equal(tab1AfterUnpin.json.tab.sessionId, mainSessionId, 'Phiên chính của Tab vẫn nguyên vẹn sau khi thoát Subagent');

    // Kiểm tra Bug 2: Đổi model/mode/effort từ Settings (PATCH /api/tabs) -> lưu bền vững, chặn model xấu & đổi cờ --model cho lượt kế tiếp
    const badTabModelPatch = await reqJson('PATCH', '/api/tabs', {
      id: tab1Id,
      model: '-bad-flag',
    });
    assert.equal(badTabModelPatch.status, 400, 'PATCH /api/tabs phải chặn model ID bắt đầu bằng dấu -');

    const badTabModelPatch2 = await reqJson('PATCH', '/api/tabs', {
      id: tab1Id,
      model: 'invalid model;rm',
    });
    assert.equal(badTabModelPatch2.status, 400, 'PATCH /api/tabs phải chặn model ID chứa khoảng trắng / ký tự lạ');

    const switchModelPatch = await reqJson('PATCH', '/api/tabs', {
      id: tab1Id,
      model: 'claude-sonnet-4-5',
      mode: 'plan',
      effort: 'high',
    });
    assert.equal(switchModelPatch.status, 200);
    assert.equal(switchModelPatch.json.tab.model, 'claude-sonnet-4-5');
    assert.equal(switchModelPatch.json.tab.mode, 'plan');
    assert.equal(switchModelPatch.json.tab.effort, 'high');

    // Gửi lượt tiếp theo trên Tab 1 (chỉ gửi tabId + prompt để xác minh server đọc đúng model từ Tab Settings + chạy --model claude-sonnet-4-5 --resume)
    const chatAfterModelChange = await collectSseEvents('POST', '/api/chat', {
      tabId: tab1Id,
      prompt: 'Trả lời bằng model vừa đổi trong Settings',
    });
    assert.equal(chatAfterModelChange.status, 200);
    const allInvsAfterSwitch = fs.readFileSync(INVOCATIONS_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const modelSwitchInv = allInvsAfterSwitch[allInvsAfterSwitch.length - 1];
    const mIdx = modelSwitchInv.args.indexOf('--model');
    assert.ok(mIdx !== -1 && modelSwitchInv.args[mIdx + 1] === 'claude-sonnet-4-5', 'Phải truyền --model claude-sonnet-4-5 vào agy');
    const effIdx = modelSwitchInv.args.indexOf('--effort');
    assert.ok(effIdx !== -1 && modelSwitchInv.args[effIdx + 1] === 'high', 'Phải truyền --effort high vào agy');
    const rIdx = modelSwitchInv.args.indexOf('--resume');
    assert.ok(rIdx !== -1 && modelSwitchInv.args[rIdx + 1] === mainSessionId, 'Đổi model trên Tab vẫn phải giữ nguyên --resume phiên chính');

    // Khi Subagent để model = Auto (@reviewer), nó phải kế thừa đúng model claude-sonnet-4-5 của Tab
    const autoSaChat = await collectSseEvents('POST', '/api/chat', {
      tabId: tab1Id,
      prompt: '@reviewer Kiểm tra nhanh cấu hình model kế thừa',
    });
    assert.equal(autoSaChat.status, 200);
    const allInvsAutoSa = fs.readFileSync(INVOCATIONS_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const autoSaInv = allInvsAutoSa[allInvsAutoSa.length - 1];
    const saModelIdx = autoSaInv.args.indexOf('--model');
    assert.ok(
      saModelIdx !== -1 && autoSaInv.args[saModelIdx + 1] === 'claude-sonnet-4-5',
      'Subagent có model=Auto phải kế thừa model đã chọn trong Settings của Tab'
    );
    await collectSseEvents('POST', '/api/chat', { tabId: tab1Id, prompt: '@off' });

    await reqJson('DELETE', `/api/subagents?handle=auditor`);
    await reqJson('DELETE', `/api/models/custom?id=${encodeURIComponent('openrouter/deepseek-r1:free')}`);

    console.log('   ✓ Custom Model, Sticky Subagent, Warm Worker Pool & @off unpin OK.');

    // 7. Stream Upload File Đính kèm, chống ghi đè .agy-uploads, hủy .part khi lỗi/vượt trần & dọn dẹp
    const sampleImgBuf = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    const up1 = await reqJson('POST', '/api/attachments', sampleImgBuf, {
      'Content-Type': 'image/png',
      'X-Filename': encodeURIComponent('../evil/photo test.png'),
      'X-Copy-To-Cwd': '1',
      'X-Cwd': encodeURIComponent(WORK_CWD),
    });
    assert.equal(up1.status, 200);
    assert.equal(up1.json.attachment.name, 'photo test.png', 'Phải lọc sạch ../ bằng path.basename');
    assert.equal(up1.json.attachment.cwdCopied, true);

    // Upload trùng tên lần 2 -> kiểm tra chống ghi đè trong .agy-uploads
    const up2 = await reqJson('POST', '/api/attachments', sampleImgBuf, {
      'Content-Type': 'image/png',
      'X-Filename': encodeURIComponent('photo test.png'),
      'X-Copy-To-Cwd': '1',
      'X-Cwd': encodeURIComponent(WORK_CWD),
    });
    assert.equal(up2.status, 200);
    const cwdUploadedFiles = fs.readdirSync(path.join(WORK_CWD, '.agy-uploads'));
    assert.equal(cwdUploadedFiles.length, 2, 'Phải chống ghi đè tên file trong <cwd>/.agy-uploads/');

    // Kiểm tra header chống XSS khi tải file không phải ảnh (.html)
    const upHtml = await reqJson('POST', '/api/attachments', Buffer.from('<script>alert(1)</script>'), {
      'Content-Type': 'text/html',
      'X-Filename': 'xss.html',
    });
    assert.equal(upHtml.status, 200);
    const serveHtmlAtt = await reqJson('GET', upHtml.json.attachment.previewUrl);
    assert.equal(serveHtmlAtt.status, 200);
    assert.ok(String(serveHtmlAtt.headers['content-disposition']).startsWith('attachment;'), 'File .html đính kèm phải ép attachment chống XSS');

    // Kiểm tra gửi kèm đính kèm vào /api/chat -> đường dẫn tuyệt đối được ghép vào prompt gửi cho agy
    const chatWithAtt = await collectSseEvents('POST', '/api/chat', {
      tabId: extraTabId,
      prompt: 'Xem file ảnh này giúp tôi',
      cwd: WORK_CWD,
      attachments: [{ id: up1.json.attachment.id }],
    });
    assert.equal(chatWithAtt.status, 200);
    const invsAfterAtt = fs.readFileSync(INVOCATIONS_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(
      invsAfterAtt[invsAfterAtt.length - 1].promptPreview.includes(path.join(E2E_DIR, 'attachments')),
      'Server phải ghép đường dẫn thực tế của file đính kèm vào đầu prompt'
    );

    // Kiểm tra vượt giới hạn dung lượng khi stream (không gửi Content-Length trước để test đếm byte trực tiếp)
    const oversizeStatus = await new Promise((resolve) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: TEST_PORT,
          path: '/api/attachments',
          method: 'POST',
          headers: {
            'Content-Type': 'application/octet-stream',
            'X-Filename': 'too-big.bin',
          },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode));
        }
      );
      req.on('error', () => resolve(413));
      // Gửi 2.4MB (> giới hạn test 2MB)
      const chunk = Buffer.alloc(600 * 1024, 0x61);
      for (let i = 0; i < 4; i++) req.write(chunk);
      req.end();
    });
    assert.equal(oversizeStatus, 413, 'Stream vượt ngưỡng phải trả lỗi 413');

    // Kiểm tra đứt kết nối giữa chừng khi đang upload -> không được để sót file .part
    await new Promise((resolve) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port: TEST_PORT,
        path: '/api/attachments',
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Filename': 'aborted-midway.bin',
          'Content-Length': String(500000),
        },
      });
      req.on('error', () => {});
      req.write(Buffer.alloc(32768, 0x42));
      setTimeout(() => {
        req.destroy();
        resolve();
      }, 40);
    });
    await sleep(120);

    // Không được còn bất kỳ file .part nào trong kho đính kèm
    const attSubDirs = fs.readdirSync(path.join(E2E_DIR, 'attachments'));
    for (const d of attSubDirs) {
      const files = fs.readdirSync(path.join(E2E_DIR, 'attachments', d));
      assert.ok(!files.some((f) => f.includes('.part.')), 'File .part phải bị unlink ngay khi lỗi hoặc đứt kết nối');
    }

    // Xóa lẻ 1 file & dọn sạch kho 1 chạm
    const delOneAtt = await reqJson('DELETE', `/api/attachments?id=${encodeURIComponent(up2.json.attachment.id)}`);
    assert.equal(delOneAtt.status, 200);

    const statsBeforeClean = await reqJson('GET', '/api/attachments/stats');
    assert.equal(statsBeforeClean.json.count, 2);

    const cleanAll = await reqJson('POST', '/api/attachments/cleanup', { maxAgeDays: 0 });
    assert.equal(cleanAll.status, 200);
    assert.equal(cleanAll.json.count, 0);

    console.log('   ✓ Stream Upload đính kèm, chống ghi đè, tự hủy .part & dọn dẹp 1 chạm OK.');

    // 8. Kiểm tra PWA Endpoints, Clipboard 2 chiều (chống lỗi cờ '-' & chống treo nền) và Preflight Syntax Check
    const mfRes = await reqJson('GET', '/manifest.json');
    assert.equal(mfRes.status, 200);
    assert.ok(String(mfRes.headers['content-type']).includes('application/manifest+json'));
    assert.equal(mfRes.json.display, 'standalone');

    const swRes = await reqJson('GET', '/sw.js');
    assert.equal(swRes.status, 200);
    assert.equal(swRes.headers['service-worker-allowed'], '/');
    assert.ok(String(swRes.headers['cache-control']).includes('no-store'));

    for (const pwaAsset of ['/icon-192.png', '/icon-512.png', '/icon-maskable-512.png', '/apple-touch-icon.png', '/favicon.ico']) {
      const assetRes = await reqJson('GET', pwaAsset);
      assert.equal(assetRes.status, 200, `Asset PWA ${pwaAsset} phải trả về 200`);
      assert.ok(String(assetRes.headers['content-type']).includes('image/png'));
    }

    // Clipboard: chuỗi bắt đầu bằng dấu '-' (bẫy getopts của termux-clipboard-set) + tiếng Việt đa dòng
    const trickyClipText = '-n -e --evil-flag\nĐoạn lỗi từ trình duyệt cần gửi cho @coder 🚀';
    const setClipRes = await reqJson('POST', '/api/clipboard', { text: trickyClipText });
    assert.equal(setClipRes.status, 200);
    assert.equal(setClipRes.json.ok, true);

    const getClipRes = await reqJson('GET', '/api/clipboard');
    assert.equal(getClipRes.status, 200);
    assert.equal(getClipRes.json.ok, true);
    assert.equal(getClipRes.json.text, trickyClipText);

    const badSetClip = await reqJson('POST', '/api/clipboard', { wrongField: 123 });
    assert.equal(badSetClip.status, 400);

    // Giả lập Android chặn nền làm treo termux-clipboard-get -> phải tự ngắt timeout trả 504 gọn gàng
    fs.writeFileSync(mockClipFile, '__SIMULATE_HANG__', 'utf8');
    const hangClipRes = await reqJson('GET', '/api/clipboard');
    assert.equal(hangClipRes.status, 504);
    assert.equal(hangClipRes.json.timedOut, true);

    // Preflight Syntax Check & dryRun restart
    const preflightOk = await reqJson('GET', '/api/server/preflight');
    assert.equal(preflightOk.status, 200);
    assert.equal(preflightOk.json.ok, true);
    assert.ok(preflightOk.json.checkedCount >= 12);

    const dryRunRestart = await reqJson('POST', '/api/server/restart', { dryRun: true });
    assert.equal(dryRunRestart.status, 200);
    assert.equal(dryRunRestart.json.restarting, false);
    assert.equal(dryRunRestart.json.dryRun, true);

    console.log('   ✓ PWA routes, Clipboard 2 chiều (stdin an toàn + chống treo 504) & Preflight dryRun OK.');

    // 9. Kiểm thử Thông báo hoàn thành tác vụ + Rung + TTS tiếng Việt + lọc theo ngưỡng minDurationSec
    const tnInit = await reqJson('GET', '/api/task-notify');
    assert.equal(tnInit.status, 200);
    assert.equal(tnInit.json.available, true);
    assert.equal(tnInit.json.enabled, false, 'Mặc định trên kho mới phải tắt cho tới khi bật');

    // Bật thông báo với ngưỡng 20s -> lệnh nhanh 15ms khi đang mở trình duyệt KHÔNG được bắn thông báo làm phiền
    const tnSet20 = await reqJson('POST', '/api/task-notify', {
      enabled: true,
      vibrate: true,
      tts: true,
      minDurationSec: 20,
    });
    assert.equal(tnSet20.status, 200);
    assert.equal(tnSet20.json.enabled, true);
    assert.equal(tnSet20.json.tts, true);

    const shortChat = await collectSseEvents('POST', '/api/chat', {
      tabId: extraTabId,
      prompt: 'Lệnh siêu ngắn đang nhìn màn hình',
      cwd: WORK_CWD,
    });
    assert.equal(shortChat.status, 200);
    await sleep(350);
    assert.ok(!fs.existsSync(mockNotifLog), 'Lượt chạy ngắn đang mở trình duyệt (< 20s) không được rung làm phiền');

    // Đổi sang ngưỡng 0s (Mọi lượt xong) -> phải bắn đủ Notification (kèm 3 nút bấm) + Vibrate + TTS qua stdin
    await reqJson('POST', '/api/task-notify', { minDurationSec: 0 });
    const notifyChat = await collectSseEvents('POST', '/api/chat', {
      tabId: extraTabId,
      prompt: 'Tác vụ cần báo cáo qua thông báo & giọng nói',
      cwd: WORK_CWD,
    });
    assert.equal(notifyChat.status, 200);

    const notifEvents = (await waitUntil(() => {
      if (!fs.existsSync(mockNotifLog)) return null;
      const evts = fs
        .readFileSync(mockNotifLog, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l));
      return evts.length >= 3 ? evts : null;
    }, 3500, 50)) || [];

    assert.ok(notifEvents.length >= 3, 'Phải ghi nhận đủ 3 cuộc gọi (notif + vibrate + tts)');
    const cardCall = notifEvents.find((e) => e.kind === 'notif');
    const vibCall = notifEvents.find((e) => e.kind === 'vibrate');
    const ttsCall = notifEvents.find((e) => e.kind === 'tts');

    assert.ok(cardCall, 'Phải gọi termux-notification');
    assert.ok(cardCall.args.includes('--button1') && cardCall.args.includes('▶ Chạy tiếp'), 'Phải có nút ▶ Chạy tiếp');
    assert.ok(cardCall.args.includes('--button2') && cardCall.args.includes('💬 Nhắn tiếp'), 'Phải có nút 💬 Nhắn tiếp ($REPLY)');
    assert.ok(cardCall.args.includes('--button3') && cardCall.args.includes('🌐 Mở Tab'), 'Phải có nút 🌐 Mở Tab');
    assert.ok(vibCall && vibCall.args.includes('240'), 'Phải gọi termux-vibrate -d 240');
    assert.ok(ttsCall && ttsCall.args.includes('vi') && ttsCall.stdin.length > 10, 'Phải truyền văn bản tiếng Việt qua stdin cho termux-tts-speak');

    // Kiểm tra nút gửi thử POST /api/task-notify/test
    const testBtnRes = await reqJson('POST', '/api/task-notify/test', { tabId: extraTabId, tabTitle: 'Tab Test' });
    assert.equal(testBtnRes.status, 200);
    assert.equal(testBtnRes.json.ok, true);

    console.log('   ✓ Thông báo hoàn thành tác vụ (3 nút bấm + Rung + Giọng nói TTS tiếng Việt + lọc ngưỡng thông minh) OK.');

    // Tắt lại task-notify để kiểm chứng riêng /btw không bắn thông báo và chạy song song chuẩn xác
    await reqJson('POST', '/api/task-notify', { enabled: false });

    // 10. Kiểm thử lệnh /btw (Hỏi nhanh bên lề): chạy SONG SONG ngay khi Tab đang bận code nặng, nhận ngữ cảnh live turn, 0 tốn Context/lịch sử chính
    const beforeBtwDetail = await reqJson('GET', `/api/tabs?id=${encodeURIComponent(extraTabId)}`);
    assert.equal(beforeBtwDetail.status, 200);
    const msgCountBeforeParallel = beforeBtwDetail.json.messages.length;
    const sidBeforeParallel = beforeBtwDetail.json.tab.sessionId;
    const ctxBeforeParallel = beforeBtwDetail.json.tab.contextTokens;

    const emptyBtwBad = await reqJson('POST', '/api/btw', { tabId: extraTabId, prompt: '/btw   ' });
    assert.equal(emptyBtwBad.status, 400, 'Gửi /btw rỗng lên POST /api/btw phải báo 400');

    // Khởi chạy lượt code chính tốn 500ms trên extraTab
    const slowMainPromise = collectSseEvents('POST', '/api/chat', {
      tabId: extraTabId,
      prompt: '[SLOW_500MS] Đang refactor hệ thống thanh toán Stripe phức tạp',
      cwd: WORK_CWD,
    });

    await sleep(90);

    // NGAY TRONG LÚC extraTab đang bận chạy lượt chính -> bắn lệnh /btw trên chính extraTab!
    const parallelBtw = await collectSseEvents('POST', '/api/btw', {
      tabId: extraTabId,
      prompt: '/btw Tác vụ chính trên tab đang làm gì vậy?',
      cwd: WORK_CWD,
    });
    assert.equal(parallelBtw.status, 200, '/btw phải chạy song song thành công (HTTP 200) ngay cả khi Tab đang bận stream!');
    const btwStartEvt = parallelBtw.events.find((e) => e.type === 'btw_start');
    const btwDoneEvt = parallelBtw.events.find((e) => e.type === 'done');
    assert.ok(btwStartEvt && btwStartEvt.whileMainBusy === true, 'Phải nhận diện đúng whileMainBusy=true');
    assert.equal(btwStartEvt.tier, 'light', '/btw phải ưu tiên chạy ở slot nhẹ (🍃)');
    assert.ok(
      btwDoneEvt && btwDoneEvt.answer.includes('Tác vụ chính trên tab đang làm gì vậy?'),
      'Phải nhận đủ câu trả lời stream từ /btw'
    );

    const slowMainDone = await slowMainPromise;
    assert.equal(slowMainDone.status, 200, 'Tiến trình chính của Tab phải hoàn tất nguyên vẹn, không bị /btw làm gián đoạn');

    // Kiểm tra invocations.jsonl: lượt gọi /btw phải có --mode plan, --disable-slash-commands, KHÔNG có --resume, và chứa ngữ cảnh lượt đang chạy!
    const allInvocationsAfterBtw = fs
      .readFileSync(INVOCATIONS_LOG, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    const btwInvocation = allInvocationsAfterBtw.find(
      (inv) => typeof inv.promptPreview === 'string' && inv.promptPreview.includes('[CHẾ ĐỘ /BTW')
    );
    assert.ok(btwInvocation, 'Phải tìm thấy lệnh gọi one-shot riêng của /btw');
    assert.equal(btwInvocation.mode, 'oneshot');
    assert.ok(btwInvocation.args.includes('--disable-slash-commands'), '/btw phải bật --disable-slash-commands');
    assert.ok(
      btwInvocation.args.includes('--mode') && btwInvocation.args[btwInvocation.args.indexOf('--mode') + 1] === 'plan',
      '/btw phải khóa --mode plan an toàn'
    );
    assert.ok(!btwInvocation.args.includes('--resume'), '/btw tuyệt đối KHÔNG được truyền --resume làm bẩn phiên chính');

    // Kiểm tra kho lịch sử chính của Tab: chỉ tăng đúng 2 tin nhắn (user + assistant của lượt chính), KHÔNG có dấu vết của /btw!
    const afterBtwDetail = await reqJson('GET', `/api/tabs?id=${encodeURIComponent(extraTabId)}`);
    assert.equal(afterBtwDetail.status, 200);
    assert.equal(
      afterBtwDetail.json.messages.length,
      msgCountBeforeParallel + 2,
      '/btw tuyệt đối không được ghi tin nhắn vào lịch sử chính của Tab'
    );
    assert.ok(
      !afterBtwDetail.json.messages.some((m) => String(m.text || '').includes('Tác vụ chính trên tab đang làm gì vậy?')),
      'Nội dung hỏi đáp /btw không được xuất hiện trong messages của Tab'
    );
    if (sidBeforeParallel) {
      assert.equal(afterBtwDetail.json.tab.sessionId, sidBeforeParallel, '/btw không được làm lệch sessionId của Tab');
    }
    assert.ok(afterBtwDetail.json.tab.contextTokens >= ctxBeforeParallel);

    // Lịch sử /btw tạm thời trong RAM phải lấy lại được qua GET /api/btw (phục vụ gõ `/btw` không tham số)
    const getBtwHist = await reqJson('GET', `/api/btw?tabId=${encodeURIComponent(extraTabId)}`);
    assert.equal(getBtwHist.status, 200);
    assert.equal(getBtwHist.json.items.length, 1);
    assert.equal(getBtwHist.json.items[0].whileMainBusy, true);

    // Kiểm thử hủy riêng tiến trình /btw đang chạy chậm (POST /api/btw/stop) mà không chạm gì tới Tab
    const slowBtwPromise = collectSseEvents('POST', '/api/btw', {
      tabId: extraTabId,
      question: '[SLOW_2500MS] Câu hỏi bên lề rất dài cần bấm Dừng',
      cwd: WORK_CWD,
    });
    await sleep(100);
    const stopBtwRes = await reqJson('POST', '/api/btw/stop', { tabId: extraTabId });
    assert.equal(stopBtwRes.status, 200);
    assert.equal(stopBtwRes.json.stopped, true);
    const slowBtwStopped = await slowBtwPromise;
    const stoppedDoneEvt = slowBtwStopped.events.find((e) => e.type === 'done');
    assert.ok(stoppedDoneEvt && stoppedDoneEvt.stoppedByUser === true, 'Phải đánh dấu stoppedByUser=true khi dừng /btw');

    // Xóa lịch sử /btw qua DELETE /api/btw
    const delBtwRes = await reqJson('DELETE', `/api/btw?tabId=${encodeURIComponent(extraTabId)}`);
    assert.equal(delBtwRes.status, 200);
    const getBtwAfterDel = await reqJson('GET', `/api/btw?tabId=${encodeURIComponent(extraTabId)}`);
    assert.equal(getBtwAfterDel.json.items.length, 0);

    console.log('   ✓ Lệnh /btw bên lề (chạy song song lúc đang code, 0 tốn Context/lịch sử chính, dừng riêng & RAM history) OK.');

    // ===== Sửa & Gửi lại (Hybrid) + chuyển nhánh ◀ 1/2 ▶ + Tách nhánh 🌿 =====
    const readInvocations = () =>
      fs.readFileSync(INVOCATIONS_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const findInvocation = (needle) => readInvocations().filter((r) => String(r.promptFull || '').includes(needle));
    const chatOn = (tabId, prompt, extra = {}) =>
      collectSseEvents('POST', '/api/chat', { tabId, prompt, cwd: WORK_CWD, model: 'Auto', mode: 'auto', effort: 'Default', ...extra });
    const doneOf = (r) => r.events.find((e) => e.type === 'done');
    const detailOf = async (tabId) => (await reqJson('GET', `/api/tabs?id=${encodeURIComponent(tabId)}`)).json;

    const editTab = (await reqJson('POST', '/api/tabs', { cwd: WORK_CWD, model: 'Auto', mode: 'auto' })).json.tab.id;
    const r1 = await chatOn(editTab, 'EDT_Q1 câu hỏi đầu');
    const sidMain = doneOf(r1).sessionId;
    assert.ok(sidMain, 'Lượt đầu phải có sessionId');
    await chatOn(editTab, 'EDT_Q2 câu hai (sẽ bị sửa)');
    let det = await detailOf(editTab);
    assert.equal(det.messages.length, 4);
    const [mU1, mA1, mU2] = det.messages;
    assert.ok(mU1.id && mA1.id && mU2.id, 'Tin nhắn phải có id ổn định');
    assert.equal(mU1.branchInfo, null, 'Chưa rẽ nhánh thì không có branchInfo');

    // Case 2: sửa lượt cuối -> giữ nguyên phiên (--resume), kèm chú thích bỏ qua yêu cầu cũ
    const rEdit2 = await chatOn(editTab, 'EDT_Q2b câu hai đã sửa', { editFromMessageId: mU2.id });
    assert.equal(rEdit2.status, 200);
    assert.equal(doneOf(rEdit2).sessionId, sidMain, 'Sửa lượt cuối phải giữ nguyên phiên agy (Prompt Cache)');
    const supInv = findInvocation('EDT_Q2b');
    assert.ok(supInv.length >= 1 && supInv[0].promptFull.includes('BỎ QUA yêu cầu cũ'), 'Phải báo model bỏ qua yêu cầu cũ');
    det = await detailOf(editTab);
    assert.equal(det.messages.length, 4, 'Nhánh mới thay thế phần đuôi: u1,a1,u2b,a2b');
    assert.equal(det.messages[2].text.startsWith('EDT_Q2b'), true);
    assert.equal(det.messages[2].branchInfo.total, 2);
    assert.equal(det.messages[2].branchInfo.index, 1);

    // Chuyển nhánh về bản cũ & ngược lại
    const swBack = await reqJson('POST', '/api/tabs/branch', { tabId: editTab, forkKey: det.messages[2].branchInfo.forkKey, direction: -1 });
    assert.equal(swBack.status, 200);
    assert.equal(swBack.json.messages[2].text.startsWith('EDT_Q2 '), true, 'Chuyển nhánh phải trả về bản cũ');
    assert.equal(swBack.json.messages[2].branchInfo.index, 0);
    assert.equal(swBack.json.messages.length, 4);
    const swFwd = await reqJson('POST', '/api/tabs/branch', { tabId: editTab, forkKey: swBack.json.messages[2].branchInfo.forkKey, direction: 1 });
    assert.equal(swFwd.json.messages[2].text.startsWith('EDT_Q2b'), true);
    const swBad = await reqJson('POST', '/api/tabs/branch', { tabId: '../x' });
    assert.equal(swBad.status, 400);

    // Case 3: sửa giữa lịch sử (có lượt sau) -> mở phiên mới + nạp ngữ cảnh trước điểm sửa
    await chatOn(editTab, 'EDT_Q3 câu ba');
    det = await detailOf(editTab);
    assert.equal(det.messages.length, 6);
    const rRewind = await chatOn(editTab, 'EDT_Q2c sửa giữa lịch sử', { editFromMessageId: det.messages[2].id });
    const rwInv = findInvocation('EDT_Q2c');
    assert.ok(rwInv.length >= 1 && rwInv[0].promptFull.includes('NGỮ CẢNH HỘI THOẠI TRƯỚC ĐÓ'), 'Phải nạp seed ngữ cảnh');
    assert.notEqual(doneOf(rRewind).sessionId, sidMain, 'Sửa giữa lịch sử phải mở phiên agy mới');
    det = await detailOf(editTab);
    assert.equal(det.messages.length, 4);
    assert.equal(det.messages[2].branchInfo.total, 3, 'Ba phiên bản tại điểm rẽ');

    // Case 1: sửa tin nhắn đầu -> phiên sạch hoàn toàn, không seed
    const rRoot = await chatOn(editTab, 'EDT_ROOT làm lại từ đầu', { editFromMessageId: det.messages[0].id });
    const rootInv = findInvocation('EDT_ROOT');
    assert.ok(rootInv.length >= 1 && !rootInv[0].promptFull.includes('NGỮ CẢNH HỘI THOẠI'), 'Sửa tin đầu không được kèm seed');
    det = await detailOf(editTab);
    assert.equal(det.messages.length, 2);
    assert.equal(det.messages[0].branchInfo.total, 2);
    assert.ok(det.tab.sessionId && det.tab.sessionId !== sidMain);
    const badEdit = await chatOn(editTab, 'x', { editFromMessageId: 'msg_khong_ton_tai' });
    assert.equal(badEdit.status, 404, 'editFromMessageId không tồn tại phải 404');
    const badEdit2 = await chatOn(editTab, 'x', { editFromMessageId: det.messages[1].id });
    assert.equal(badEdit2.status, 400, 'Chỉ cho sửa tin nhắn của user');

    // Tách nhánh 🌿 sang Tab mới + lượt đầu tự nạp ngữ cảnh kế thừa
    det = await detailOf(editTab);
    const forkRes = await reqJson('POST', '/api/tabs/fork', { tabId: editTab, upToMessageId: det.messages[1].id });
    assert.equal(forkRes.status, 200);
    assert.equal(forkRes.json.messages.length, 2);
    assert.equal(forkRes.json.tab.sessionId, '');
    assert.equal(forkRes.json.tab.forkedFrom.tabId, editTab);
    assert.ok(forkRes.json.tab.title.startsWith('🌿'));
    assert.notEqual(forkRes.json.messages[0].id, det.messages[0].id, 'Tab nhánh phải cấp id mới');
    const forkTabId = forkRes.json.tab.id;
    await chatOn(forkTabId, 'FORK_NEXT tiếp tục ở nhánh');
    const forkInv = findInvocation('FORK_NEXT');
    assert.ok(forkInv.length >= 1 && forkInv[0].promptFull.includes('NGỮ CẢNH HỘI THOẠI TRƯỚC ĐÓ'), 'Tab fork lượt đầu phải nạp seed');
    assert.equal((await detailOf(editTab)).messages.length, 2, 'Tab gốc không bị ảnh hưởng bởi fork');

    // Sửa 1 chạm khi model đang chạy: server tự dừng lượt cũ rồi rẽ nhánh mới
    const liveTab = (await reqJson('POST', '/api/tabs', { cwd: WORK_CWD, model: 'Auto', mode: 'auto' })).json.tab.id;
    await chatOn(liveTab, 'LIVE_BASE khởi động');
    const slowOld = chatOn(liveTab, 'LIVE_SLOW [SLOW_3000MS] đang chạy dở');
    await sleep(600);
    const midDet = await detailOf(liveTab);
    const slowUser = midDet.messages.find((m) => m.role === 'user' && m.text.startsWith('LIVE_SLOW'));
    assert.ok(slowUser && slowUser.id, 'Tin nhắn đang chạy phải có id ngay để sửa');
    const swWhileRunning = await reqJson('POST', '/api/tabs/branch', { tabId: liveTab, direction: -1, forkKey: '__root__' });
    assert.equal(swWhileRunning.status, 409, 'Không cho chuyển nhánh khi Tab đang chạy');
    const liveEdit = await chatOn(liveTab, 'LIVE_FIXED đã sửa lại', { editFromMessageId: slowUser.id });
    assert.equal(liveEdit.status, 200, 'Sửa khi đang chạy phải tự dừng & gửi lại thành công');
    const slowOldRes = await slowOld;
    assert.ok(doneOf(slowOldRes) && doneOf(slowOldRes).stoppedByUser === true, 'Lượt cũ phải bị dừng');
    const liveDet = await detailOf(liveTab);
    assert.equal(liveDet.messages.length, 4);
    assert.equal(liveDet.messages[2].text.startsWith('LIVE_FIXED'), true);
    assert.equal(liveDet.messages[2].branchInfo.total, 2);
    const oldBranch = await reqJson('POST', '/api/tabs/branch', { tabId: liveTab, forkKey: liveDet.messages[2].branchInfo.forkKey, direction: -1 });
    assert.equal(oldBranch.json.messages[2].text.startsWith('LIVE_SLOW'), true, 'Nhánh cũ phải giữ phần trả lời dở dang');
    assert.equal(oldBranch.json.messages.length, 4, 'Phần trả lời dở của lượt bị dừng được lưu vào đúng nhánh cũ');

    // Xác minh file lưu trữ Tab v2 đã loại bỏ mảng messages trùng lặp trên đĩa
    await waitUntil(() => {
      const p = path.join(E2E_DIR, 'tabs', `${editTab}.json`);
      if (!fs.existsSync(p)) return false;
      const doc = JSON.parse(fs.readFileSync(p, 'utf8'));
      return doc && doc.version === 2;
    }, 2000, 30);
    const rawTabDocOnDisk = JSON.parse(fs.readFileSync(path.join(E2E_DIR, 'tabs', `${editTab}.json`), 'utf8'));
    assert.equal(rawTabDocOnDisk.version, 2);
    assert.equal('messages' in rawTabDocOnDisk, false, 'File Tab v2 không được ghi trùng lặp mảng messages bên cạnh nodes');

    console.log('   ✓ Sửa & Gửi lại (giữ phiên / seed giữa lịch sử / phiên sạch), chuyển nhánh ◀▶, Tách nhánh 🌿 & sửa 1 chạm khi đang chạy OK.');

    // ===== 12. Điều phối giao tiếp & phát hiện xung đột giữa 2 Agent chạy song song trên cùng Workspace =====
    const coordWs = path.join(E2E_DIR, 'shared-project');
    fs.mkdirSync(coordWs, { recursive: true });
    const coordTab1 = (await reqJson('POST', '/api/tabs', { cwd: coordWs, model: 'Auto', mode: 'auto', title: 'Agent Storage' })).json.tab.id;
    const coordTab2 = (await reqJson('POST', '/api/tabs', { cwd: coordWs, model: 'Auto', mode: 'auto', title: 'Agent Router' })).json.tab.id;

    const pCoord1 = collectSseEvents('POST', '/api/chat', {
      tabId: coordTab1,
      prompt: 'COORD_P1 [SLOW_3800MS] Tách module lưu trữ dữ liệu dùng chung',
      cwd: coordWs,
      mode: 'auto',
    });
    await sleep(120);

    const pCoord2 = collectSseEvents('POST', '/api/chat', {
      tabId: coordTab2,
      prompt: 'COORD_P2 [SLOW_3800MS] Tối ưu router HTTP trong server',
      cwd: coordWs,
      mode: 'auto',
    });
    await sleep(140);

    const runCoordCli = (cliArgs) => {
      const cleanEnv = { ...process.env, POCKET_AGY_COORD_URL: `${BASE_URL}/api/coord` };
      delete cleanEnv.POCKET_AGY_TAB_ID;
      delete cleanEnv.POCKET_AGY_TURN_ID;
      const out = execFileSync(process.execPath, [COORD_CLI_JS, ...cliArgs, '--json'], {
        cwd: coordWs,
        env: cleanEnv,
        encoding: 'utf8',
      });
      return JSON.parse(out);
    };

    const sync1 = runCoordCli(['sync', '--tab', coordTab1, '--plan', 'Tách writeJsonAtomic sang lib/storage.js', '--files', 'lib/storage.js,server.js']);
    assert.equal(sync1.ok, true);
    assert.equal(sync1.hasConcurrentPeers, true, 'Agent 1 phải thấy Agent 2 đang chạy song song');
    assert.equal(sync1.activePeers.length, 1);
    assert.equal(sync1.activePeers[0].tabId, coordTab2);

    const sync2 = runCoordCli(['sync', '--tab', coordTab2, '--plan', 'Cập nhật bảng định tuyến server.js', '--files', 'server.js,lib/ui-manager.js']);
    assert.equal(sync2.ok, true);
    assert.ok(
      sync2.conflicts.some((c) => c.kind === 'concurrent_write_conflict' && c.file === 'server.js' && c.peerTabId === coordTab1),
      'Agent 2 phải được cảnh báo ngay lập tức về xung đột cùng sửa server.js với Agent 1'
    );
    assert.ok(
      sync2.unreadMessages.some((m) => m.fromTabId === coordTab1 && m.text.includes('writeJsonAtomic')),
      'Agent 2 phải nhận được kế hoạch đồng bộ từ Agent 1'
    );

    // Agent 1 đọc thông báo kế hoạch của Agent 2 trước, sau đó gọi wait chặn chờ tin nhắn trao đổi trực tiếp
    const status1BeforeWait = runCoordCli(['status', '--tab', coordTab1]);
    assert.ok(
      status1BeforeWait.unreadMessages.some((m) => m.fromTabId === coordTab2 && m.text.includes('Cập nhật bảng định tuyến')),
      'Agent 1 phải đọc được kế hoạch vừa khai báo của Agent 2'
    );

    // Gửi tin nhắn trực tiếp từ Agent 2 sang Agent 1 & kiểm chứng wait đánh thức tức thì qua EventEmitter
    const waitStartMs = Date.now();
    const waitPromise = reqJson('GET', `/api/coord/wait?tabId=${encodeURIComponent(coordTab1)}&timeoutMs=3000`);
    await sleep(40);
    runCoordCli(['send', '--tab', coordTab2, '--to', coordTab1, 'Mình sửa phần cuối server.js, bạn export hàm ở đầu file để link nhé!']);
    const waitSnap = await waitPromise;
    assert.equal(waitSnap.status, 200);
    assert.ok(Date.now() - waitStartMs < 1500, 'wait phải thức dậy ngay khi có tin nhắn mới thay vì chờ hết timeout');
    assert.ok(
      waitSnap.json.unreadMessages.some((m) => m.fromTabId === coordTab2 && m.text.includes('link nhé')),
      'Lệnh wait phải đánh thức tức thì khi nhận tin nhắn phối hợp từ Agent đối tác'
    );

    const [resCoord1, resCoord2] = await Promise.all([pCoord1, pCoord2]);
    assert.equal(resCoord1.status, 200);
    assert.equal(resCoord2.status, 200);

    const coordSseOnTab1 = resCoord1.events.filter((e) => e.type === 'coord');
    assert.ok(
      coordSseOnTab1.some((e) => e.kind === 'peer_joined') &&
        coordSseOnTab1.some((e) => e.kind === 'message' && e.text.includes('link nhé')),
      'Luồng SSE của Tab 1 phải đẩy trực tiếp sự kiện phối hợp đa Agent lên giao diện'
    );

    const coord2Inv = findInvocation('COORD_P2');
    assert.ok(
      coord2Inv.length >= 1 &&
        coord2Inv[0].promptFull.includes('PHỐI HỢP ĐA AGENT ĐANG CHẠY SONG SONG TRÊN CÙNG WORKSPACE') &&
        coord2Inv[0].promptFull.includes(coordTab1),
      'Server phải tự động tiêm khối chỉ dẫn phối hợp đa Agent kèm thông tin của Agent 1 vào prompt của Agent 2'
    );

    console.log('   ✓ Điều phối đa Agent song song (tự tiêm prompt, sync kế hoạch, phát hiện xung đột file, gửi/nhận tin nhắn & SSE) OK.');

    // ===== 13. Orchestrator v2 Engine (Reuse Tab, Slot Queue, Follow-up, Stop, Clear & CLI runs) =====
    const orchWs = path.join(E2E_DIR, 'orch-project');
    fs.mkdirSync(orchWs, { recursive: true });
    await reqJson('POST', '/api/subagents', {
      handle: 'orchw1',
      tag: 'coding',
      name: 'Orch Worker 1',
      model: 'Auto',
      mode: 'auto',
      effort: 'Default',
      systemPrompt: 'Worker 1 cho E2E Orchestrator v2',
    });
    const orchReuseTab = (
      await reqJson('POST', '/api/tabs', {
        cwd: orchWs,
        model: 'Auto',
        mode: 'auto',
        title: 'Orch Persistent W1',
        activeSubagentHandle: 'orchw1',
      })
    ).json.tab.id;

    const dispatchRes = await reqJson('POST', '/api/orchestrator/dispatch', {
      goal: 'E2E Orchestrator v2',
      cwd: orchWs,
      tasks: [
        {
          subagentHandle: 'orchw1',
          reuseSubagentTab: true,
          prompt: 'ORCH_T1 [SLOW_1200MS] Sửa backend',
          files: ['lib/be.js'],
          model: 'Auto',
          mode: 'auto',
        },
        {
          prompt: 'ORCH_T2 [SLOW_1200MS] Sửa frontend',
          files: ['public/fe.js'],
          model: 'Auto',
          mode: 'auto',
        },
        {
          prompt: 'ORCH_T3 [SLOW_1200MS] Task xếp hàng chờ slot',
          files: ['lib/be2.js'],
          model: 'Auto',
          mode: 'auto',
        },
      ],
    });
    assert.equal(dispatchRes.status, 200);
    assert.equal(dispatchRes.json.ok, true);
    const orchRunId = dispatchRes.json.run.id;
    const dispatchedTasks = dispatchRes.json.run.tasks;
    assert.equal(dispatchedTasks.length, 3);
    assert.equal(dispatchedTasks[0].tabStrategy, 'reuse_subagent', 'Task @orchw1 phải tái sử dụng tab có sẵn');
    assert.equal(dispatchedTasks[0].tabId, orchReuseTab);
    assert.equal(dispatchedTasks[0].status, 'running');
    assert.equal(dispatchedTasks[1].status, 'running');
    assert.equal(dispatchedTasks[2].status, 'queued', 'Task thứ 3 (heavy slot 2/2 đã đầy) phải xếp hàng queued');

    const orchState1 = await reqJson('GET', `/api/orchestrator/state?cwd=${encodeURIComponent(orchWs)}`);
    assert.equal(orchState1.status, 200);
    assert.ok(orchState1.json.runs.some((r) => r.id === orchRunId));
    assert.ok(
      orchState1.json.coord.activePeers.some((p) => p.tabId === orchReuseTab && p.claimedFiles.includes('lib/be.js')),
      'Orchestrator phải pre-claim files vào coord cho task đang chạy'
    );

    const stopQueuedRes = await reqJson('POST', '/api/orchestrator/stop', {
      runId: orchRunId,
      taskId: dispatchedTasks[2].id,
    });
    assert.equal(stopQueuedRes.status, 200);
    assert.equal(stopQueuedRes.json.stoppedCount, 1, 'Phải dừng được task đang queued');

    const finishedOrchRun = await waitUntil(async () => {
      const st = await reqJson('GET', `/api/orchestrator/state?cwd=${encodeURIComponent(orchWs)}`);
      const r = st.json.runs.find((x) => x.id === orchRunId);
      return r && r.tasks[0].status === 'done' && r.tasks[1].status === 'done' ? r : null;
    }, 6000, 50);
    assert.ok(finishedOrchRun, '2 task đang chạy của Orchestrator phải hoàn tất');

    const followupRes = await reqJson('POST', '/api/orchestrator/followup', {
      tabId: orchReuseTab,
      subagentHandle: 'orchw1',
      cwd: orchWs,
      prompt: 'ORCH_FOLLOWUP Kiểm tra lại kết quả',
    });
    assert.equal(followupRes.status, 200);
    assert.equal(followupRes.json.run.tasks[0].tabId, orchReuseTab);
    const followupRunId = followupRes.json.run.id;
    await waitUntil(async () => {
      const st = await reqJson('GET', `/api/orchestrator/state?cwd=${encodeURIComponent(orchWs)}`);
      const r = st.json.runs.find((x) => x.id === followupRunId);
      return r && r.tasks[0].status === 'done';
    }, 3600, 50);

    const cliRuns = runCoordCli(['runs', '--cwd', orchWs]);
    assert.equal(cliRuns.ok, true);
    assert.ok(cliRuns.runs.length >= 2, 'agent-coord-cli.js runs phải trả danh sách runs từ Orchestrator');

    const clearRes = await reqJson('POST', '/api/orchestrator/clear', {
      cwd: orchWs,
      clearRuns: true,
      clearBoard: true,
    });
    assert.equal(clearRes.status, 200);
    assert.equal(clearRes.json.state.runs.length, 0, 'clearRuns phải dọn sạch các run đã hoàn tất');

    console.log('   ✓ Orchestrator v2 (reuse_subagent, slot queue, pre-claim, stop, followup, CLI runs & clear) OK.');

    // ===== 14. v1.2.5 Repo Manager, Marketplace Blocklist, Benchmarks & System Cleanup =====
    const reposRes = await reqJson('GET', '/api/repos');
    assert.equal(reposRes.status, 200);
    assert.equal(reposRes.json.ok, true);
    assert.ok(Array.isArray(reposRes.json.plugins) && Array.isArray(reposRes.json.repos) && Array.isArray(reposRes.json.binaries));

    const histRes = await reqJson('GET', '/api/repos/history');
    assert.equal(histRes.status, 200);
    assert.equal(histRes.json.ok, true);
    assert.ok(Array.isArray(histRes.json.entries));

    const rmProtected = await reqJson('POST', '/api/repos/remove', {
      type: 'repo',
      name: 'pocket-agy',
      path: '/root/pocket-agy',
    });
    assert.ok(rmProtected.status === 400 || rmProtected.status === 403, 'Phải chặn API xóa /root/pocket-agy');

    const marketRes = await reqJson('GET', '/api/marketplace');
    assert.equal(marketRes.status, 200);
    assert.equal(marketRes.json.ok, true);
    assert.ok(marketRes.json.items.some((i) => i.compatibility && i.compatibility.blocked === true), 'Catalog phải có quy tắc chặn repo không tương thích');

    const checkBlocked = await reqJson('POST', '/api/marketplace/check', {
      id: 'win-only-test',
      name: 'win-only-test',
      platforms: ['win32'],
      type: 'mcp',
    });
    assert.equal(checkBlocked.status, 200);
    assert.equal(checkBlocked.json.compatibility.blocked, true);
    assert.equal(checkBlocked.json.compatibility.canInstall, false);

    const benchOverview = await reqJson('GET', '/api/benchmarks');
    assert.equal(benchOverview.status, 200);
    assert.equal(benchOverview.json.ok, true);
    const benchCmp = await reqJson('GET', '/api/benchmarks/compare?plugin=agy-fast');
    assert.equal(benchCmp.status, 200);
    assert.equal(benchCmp.json.ok, true);

    const cleanupRes = await reqJson('POST', '/api/system/cleanup', { maxAgeDays: 7 });
    assert.equal(cleanupRes.status, 200);
    assert.equal(cleanupRes.json.ok, true);
    assert.ok(cleanupRes.json.details && typeof cleanupRes.json.removedCount === 'number');

    console.log('   ✓ v1.2.5 APIs (repos, history, protected remove guard, marketplace blocklist, benchmarks & system cleanup) OK.');
  } finally {
    serverChild.kill('SIGTERM');
    await sleep(200);
    fs.rmSync(E2E_DIR, { recursive: true, force: true });
  }
}

async function runPhase3IsolatedRestartCheck() {
  const restartPort = TEST_PORT - 1;
  const restartUrl = `http://127.0.0.1:${restartPort}`;
  const restartDataDir = TEST_PORT === 3199 ? '/tmp/pocket-agy-e2e-restart' : `/tmp/pocket-agy-e2e-restart-${TEST_PORT}`;
  console.log(`3️⃣ [Phase 3] Kiểm thử cô lập POST /api/server/restart trên PORT=${restartPort} (KHÔNG đụng cổng 3000)...`);

  fs.rmSync(restartDataDir, { recursive: true, force: true });
  fs.mkdirSync(restartDataDir, { recursive: true });

  // Tạo thư mục mã nguồn giả lập riêng cho bài test chặn lỗi cú pháp khi Restart (không đụng code thật!)
  const mockPreflightRoot = path.join(restartDataDir, 'preflight-root');
  fs.mkdirSync(path.join(mockPreflightRoot, 'lib'), { recursive: true });
  fs.mkdirSync(path.join(mockPreflightRoot, 'public'), { recursive: true });
  fs.writeFileSync(path.join(mockPreflightRoot, 'server.js'), "'use strict';\nconst broken = {;\n", 'utf8');
  fs.writeFileSync(path.join(mockPreflightRoot, 'lib', 'helper.js'), "'use strict';\nmodule.exports = 1;\n", 'utf8');
  fs.writeFileSync(
    path.join(mockPreflightRoot, 'public', 'index.html'),
    '<!doctype html><html><body><script>function oops( {</script></body></html>',
    'utf8'
  );

  const firstChild = spawn(process.execPath, [SERVER_JS], {
    cwd: ROOT_DIR,
    env: {
      ...process.env,
      POCKET_AGY_SUPERVISED: '',
      PORT: String(restartPort),
      POCKET_AGY_DATA_DIR: restartDataDir,
      POCKET_AGY_PREFLIGHT_ROOT: mockPreflightRoot,
    },
    stdio: 'ignore',
  });

  let spawnedNewPid = 0;
  try {
    const uiBefore = await waitForServerReady(restartUrl);
    const boot1 = uiBefore.serverBootId;
    const pid1 = uiBefore.serverPid;

    // 3a. Khi có SyntaxError (ở cả server.js lẫn <script> index.html) -> PHẢI chặn Restart (HTTP 400) & giữ nguyên PID sống!
    const blockedRestart = await reqJson('POST', '/api/server/restart', {}, {}, restartUrl);
    assert.equal(blockedRestart.status, 400, 'Phải trả 400 khi phát hiện lỗi cú pháp');
    assert.equal(blockedRestart.json.restarting, false);
    assert.equal(blockedRestart.json.preflightFailed, true);
    assert.equal(blockedRestart.json.errors.length, 2, 'Phải bắt được cả lỗi server.js lẫn <script> trong index.html');
    assert.ok(blockedRestart.json.details.includes('server.js:2'), 'Phải chỉ rõ dòng lỗi server.js:2');

    const uiStillAlive = await reqJson('GET', '/api/ui', null, {}, restartUrl);
    assert.equal(uiStillAlive.status, 200);
    assert.equal(uiStillAlive.json.serverPid, pid1, 'Server cũ phải giữ nguyên PID không bị sập khi chặn Restart');
    assert.equal(uiStillAlive.json.serverBootId, boot1);
    console.log('   ✓ Chốt chặn Syntax Check hoạt động chuẩn: chặn Restart khi lỗi cú pháp & giữ sống Server cũ.');

    // Sửa lại code giả lập thành hợp lệ -> cho phép Restart bình thường
    fs.writeFileSync(path.join(mockPreflightRoot, 'server.js'), "'use strict';\nconst ok = { ready: true };\n", 'utf8');
    fs.writeFileSync(
      path.join(mockPreflightRoot, 'public', 'index.html'),
      '<!doctype html><html><body><script>function ok() { return 1; }</script></body></html>',
      'utf8'
    );

    const restartRes = await reqJson('POST', '/api/server/restart', {}, {}, restartUrl);
    assert.equal(restartRes.status, 200);
    assert.equal(restartRes.json.restarting, true);

    const uiAfter = await waitUntil(async () => {
      const probe = await reqJson('GET', '/api/ui', null, {}, restartUrl);
      return probe.status === 200 && probe.json && probe.json.serverBootId !== boot1 ? probe.json : null;
    }, 8000, 50);

    assert.ok(uiAfter, 'Server mới phải tự bật lại thành công sau khi gọi /api/server/restart');
    assert.notEqual(uiAfter.serverPid, pid1);
    spawnedNewPid = Number(uiAfter.serverPid) || 0;
    // Tiến trình cha (supervisor) phải còn sống -> proot --kill-on-exit của lệnh ,web không dọn mất server mới.
    assert.equal(firstChild.exitCode, null, 'Supervisor (tiến trình cha) phải còn sống sau restart');
    assert.notEqual(spawnedNewPid, firstChild.pid, 'Server thật phải chạy ở tiến trình con của supervisor');
    console.log(`   ✓ Khởi động lại cô lập thành công qua supervisor (PID ${pid1} -> PID ${spawnedNewPid}).`);

    // Restart lần 2 liên tiếp vẫn phải bật lại được
    const restartRes2 = await reqJson('POST', '/api/server/restart', {}, {}, restartUrl);
    assert.equal(restartRes2.status, 200);
    const uiAfter2 = await waitUntil(async () => {
      const probe = await reqJson('GET', '/api/ui', null, {}, restartUrl);
      return probe.status === 200 && probe.json && probe.json.serverBootId !== uiAfter.serverBootId ? probe.json : null;
    }, 8000, 50);
    assert.ok(uiAfter2, 'Restart lần 2 liên tiếp phải bật lại thành công');
    spawnedNewPid = Number(uiAfter2.serverPid) || spawnedNewPid;
    console.log(`   ✓ Restart liên tiếp lần 2 OK (PID -> ${spawnedNewPid}).`);
  } finally {
    try {
      firstChild.kill('SIGTERM');
    } catch {}
    if (spawnedNewPid > 0) {
      try {
        process.kill(spawnedNewPid, 'SIGTERM');
      } catch {}
    }
    let pidFromFile = 0;
    try {
      pidFromFile = Number(fs.readFileSync(path.join(restartDataDir, 'server.pid'), 'utf8').trim() || 0);
    } catch {}
    if (pidFromFile > 0 && pidFromFile !== spawnedNewPid) {
      try {
        process.kill(pidFromFile, 'SIGTERM');
      } catch {}
    }
    await sleep(200);
    fs.rmSync(restartDataDir, { recursive: true, force: true });
  }
}

(async () => {
  try {
    await runPhase1StaticChecks();
    await runPhase2LiveE2E();
    await runPhase3IsolatedRestartCheck();
    console.log('\n🎉 TOÀN BỘ BÀI KIỂM THỬ STATIC, DOM & E2E ĐỀU XANH 100%!');
  } catch (err) {
    console.error('\n❌ KIỂM THỬ THẤT BẠI:', err);
    process.exit(1);
  }
})();
