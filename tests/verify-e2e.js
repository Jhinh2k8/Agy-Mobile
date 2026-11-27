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
const { spawn, execFileSync } = require('node:child_process');

const ROOT_DIR = path.resolve(__dirname, '..');
const SERVER_JS = path.join(ROOT_DIR, 'server.js');
const LIB_DIR = path.join(ROOT_DIR, 'lib');
const INDEX_HTML = path.join(ROOT_DIR, 'public', 'index.html');
const FEATURES_CSS = path.join(ROOT_DIR, 'public', 'features.css');

const TEST_PORT = 3199;
const BASE_URL = `http://127.0.0.1:${TEST_PORT}`;
const E2E_DIR = '/tmp/pocket-agy-e2e';
const WORK_CWD = path.join(E2E_DIR, 'workspace');
const MOCK_AGY_PATH = path.join(E2E_DIR, 'mock-agy.js');
const INVOCATIONS_LOG = path.join(E2E_DIR, 'invocations.jsonl');

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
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
          const raw = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = raw ? JSON.parse(raw) : null;
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, headers: res.headers, raw, json });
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
  recordCall({ mode: isStreamJsonInput ? 'persistent' : 'oneshot', promptPreview: String(promptText).slice(0, 300) });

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
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await reqJson('GET', '/api/ui', null, {}, baseUrl);
      if (r.status === 200) return r.json;
    } catch {}
    await sleep(100);
  }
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

  const html = fs.readFileSync(INDEX_HTML, 'utf8');
  const css = fs.readFileSync(FEATURES_CSS, 'utf8');
  const openBraces = (css.match(/\{/g) || []).length;
  const closeBraces = (css.match(/\}/g) || []).length;
  assert.equal(openBraces, closeBraces, 'features.css lệch dấu ngoặc nhọn { }');

  // Kiểm tra toàn bộ thẻ <script> nội tuyến bằng vm.Script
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
  assert.ok(scriptBlockCount >= 2, 'Phải tìm thấy các khối <script> trong public/index.html');
  console.log(`   ✓ Đã kiểm tra cú pháp ${scriptBlockCount} khối <script> bằng vm.Script.`);

  // Đối chiếu 100% getElementById với id trong HTML
  const htmlIds = new Set();
  const idAttrRegex = /\bid\s*=\s*["']([^"']+)["']/g;
  while ((match = idAttrRegex.exec(html)) !== null) {
    htmlIds.add(match[1]);
  }

  const combinedJs = allInlineJs.join('\n');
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
  assert.ok(html.includes('id="slotChip"') && html.includes('renderSlotChip'), 'Header phải có chip slot mạnh/nhẹ');
  assert.ok(referencedIds.length >= 60, 'Số lượng getElementById được quét quá ít bất thường.');
  assert.deepEqual(missingIds, [], `Phát hiện getElementById không khớp id HTML: ${missingIds.join(', ')}`);
  assert.ok(
    !combinedJs.includes('scheduleSaveActiveTabConfig'),
    'Phải thay thế hoàn toàn scheduleSaveActiveTabConfig cũ gây lỗi ghi đè ngược model từ tab'
  );
  assert.ok(
    combinedJs.includes('applyActiveTabConfigPatch'),
    'Phải dùng applyActiveTabConfigPatch để đồng bộ nguyên tử state + tab trước syncHeaderSummary'
  );
  console.log(`   ✓ 100% (${referencedIds.length}/${referencedIds.length}) lời gọi getElementById khớp hoàn toàn với id trong HTML.`);
}

async function runPhase2LiveE2E() {
  console.log(`2️⃣ [Phase 2] Khởi chạy Server E2E cô lập trên PORT=${TEST_PORT}...`);
  fs.rmSync(E2E_DIR, { recursive: true, force: true });
  fs.mkdirSync(WORK_CWD, { recursive: true });
  createMockAgyScript();

  const serverChild = spawn(process.execPath, [SERVER_JS], {
    cwd: ROOT_DIR,
    env: {
      ...process.env,
      POCKET_AGY_SUPERVISED: '',
      PORT: String(TEST_PORT),
      POCKET_AGY_DATA_DIR: E2E_DIR,
      POCKET_AGY_BIN: MOCK_AGY_PATH,
      POCKET_AGY_MAX_ATTACHMENT_BYTES: String(2 * 1024 * 1024), // 2MB để test vượt ngưỡng nhanh gọn
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    const bootUi = await waitForServerReady(BASE_URL);
    assert.ok(bootUi.serverBootId, 'Thiếu serverBootId từ /api/ui');

    // 1. Kiểm tra tương thích ngược hệ thống /api/ui/* và static files
    const idxRes = await reqJson('GET', '/');
    assert.equal(idxRes.status, 200);
    assert.ok(idxRes.raw.includes('tokenBadgeBtn'));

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
    for (let w = 0; w < 40; w++) {
      const st = await reqJson('GET', `/api/turn/status?tabId=${encodeURIComponent(tab2Id)}`);
      if (st.json && st.json.hasTurn && st.json.turn && st.json.turn.completed) {
        break;
      }
      await sleep(100);
    }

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

    await sleep(90);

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
    await sleep(250);

    const heavy3 = await reqJson('POST', '/api/chat', chatBody(tHx, 'gemini-4-neon-xhigh', 'mạnh 3'));
    assert.equal(heavy3.status, 409, 'Slot mạnh thứ 3 phải full');
    assert.equal(heavy3.json.code, 'tier_slots_full');
    assert.equal(heavy3.json.tier, 'heavy');
    assert.match(heavy3.json.error, /full/i);

    // Model nhẹ vẫn chạy được dù 2 slot mạnh đã đầy
    const pL2 = collectSseEvents('POST', '/api/chat', chatBody(tL2, 'claude-opus-5-5-low', 'nhẹ 2'));
    await sleep(250);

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
    assert.ok(saGet.json.subagents.some((s) => s.handle === 'coder'));
    assert.ok(saGet.json.subagents.some((s) => s.handle === 'reviewer'));
    assert.ok(saGet.json.subagents.some((s) => s.handle === 'researcher'));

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
  } finally {
    serverChild.kill('SIGTERM');
    await sleep(200);
    fs.rmSync(E2E_DIR, { recursive: true, force: true });
  }
}

async function runPhase3IsolatedRestartCheck() {
  const restartPort = 3198;
  const restartUrl = `http://127.0.0.1:${restartPort}`;
  const restartDataDir = '/tmp/pocket-agy-e2e-restart';
  console.log(`3️⃣ [Phase 3] Kiểm thử cô lập POST /api/server/restart trên PORT=${restartPort} (KHÔNG đụng cổng 3000)...`);

  fs.rmSync(restartDataDir, { recursive: true, force: true });
  fs.mkdirSync(restartDataDir, { recursive: true });

  const firstChild = spawn(process.execPath, [SERVER_JS], {
    cwd: ROOT_DIR,
    env: {
      ...process.env,
      POCKET_AGY_SUPERVISED: '',
      PORT: String(restartPort),
      POCKET_AGY_DATA_DIR: restartDataDir,
    },
    stdio: 'ignore',
  });

  let spawnedNewPid = 0;
  try {
    const uiBefore = await waitForServerReady(restartUrl);
    const boot1 = uiBefore.serverBootId;
    const pid1 = uiBefore.serverPid;

    const restartRes = await reqJson('POST', '/api/server/restart', {}, {}, restartUrl);
    assert.equal(restartRes.status, 200);
    assert.equal(restartRes.json.restarting, true);

    let uiAfter = null;
    for (let i = 0; i < 40; i++) {
      await sleep(200);
      try {
        const probe = await reqJson('GET', '/api/ui', null, {}, restartUrl);
        if (probe.status === 200 && probe.json && probe.json.serverBootId !== boot1) {
          uiAfter = probe.json;
          break;
        }
      } catch {}
    }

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
    let uiAfter2 = null;
    for (let i = 0; i < 40; i++) {
      await sleep(200);
      try {
        const probe = await reqJson('GET', '/api/ui', null, {}, restartUrl);
        if (probe.status === 200 && probe.json && probe.json.serverBootId !== uiAfter.serverBootId) {
          uiAfter2 = probe.json;
          break;
        }
      } catch {}
    }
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
