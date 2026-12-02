'use strict';

// Anti-AI Regression Guardrails for Pocket AGY (zero external deps, runs in <1s)
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const readText = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function stripLeadingComments(src) {
  let s = src.replace(/^\uFEFF/, '');
  if (s.startsWith('#!')) s = s.slice(s.indexOf('\n') + 1);
  while (true) {
    s = s.replace(/^[ \t\r\n]+/, '');
    if (s.startsWith('//')) {
      const nl = s.indexOf('\n');
      s = nl === -1 ? '' : s.slice(nl + 1);
    } else if (s.startsWith('/*')) {
      const end = s.indexOf('*/');
      if (end === -1) break;
      s = s.slice(end + 2);
    } else {
      break;
    }
  }
  return s;
}

const checks = [];
function guard(name, fn) {
  checks.push({ name, fn });
}

// 1) 'use strict' position & duplicate local require() hygiene
guard('1. Strict-mode & không trùng require() trong server.js và lib/*.js', () => {
  const files = ['server.js', ...fs.readdirSync(path.join(ROOT, 'lib')).filter((f) => f.endsWith('.js')).map((f) => path.join('lib', f))];
  for (const rel of files) {
    const src = readText(rel);
    if (/['"]use strict['"];/.test(src)) {
      const trimmed = stripLeadingComments(src);
      assert.ok(
        trimmed.startsWith("'use strict';") || trimmed.startsWith('"use strict";'),
        `${rel}: 'use strict'; bị đẩy xuống dưới câu lệnh khác (sẽ mất tác dụng!)`
      );
    }
    const seen = new Map();
    const lines = src.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      // Chỉ kiểm tra top-level require không thụt lề để tránh các inline lazy require trong hàm
      if (/^[ \t]/.test(line)) continue;
      const m = line.match(/require\(['"](\.[^'"]+)['"]\)/);
      if (m) {
        const mod = m[1];
        assert.ok(!seen.has(mod), `${rel}: require('${mod}') bị lặp ở dòng ${seen.get(mod)} và ${i + 1}`);
        seen.set(mod, i + 1);
      }
    }
  }
});

// 2) Security middleware & Deep-Sleep ordering in server.js
guard('2. Thứ tự LAN PIN Guard & Deep-Sleep trong HTTP router (server.js)', () => {
  const src = readText('server.js');
  const routerStart = src.indexOf("const isGetOrHead = req.method === 'GET' || req.method === 'HEAD';");
  assert.ok(routerStart !== -1, 'Không tìm thấy đầu HTTP router (isGetOrHead) trong server.js');
  const router = src.slice(routerStart);

  const statusIdx = router.indexOf("'/api/lan/status'");
  const verifyIdx = router.indexOf("'/api/lan/verify'");
  const guardIdx = router.indexOf('!lanSecurity.getStatus(req).authenticated');
  assert.ok(statusIdx !== -1 && verifyIdx !== -1 && guardIdx !== -1, 'Thiếu route LAN status/verify hoặc LAN PIN Guard');
  assert.ok(statusIdx < guardIdx && verifyIdx < guardIdx, 'LAN status/verify phải đứng TRƯỚC LAN PIN Guard');

  const protectedRoutes = [
    '/api/chat',
    '/api/tabs',
    '/api/subagents',
    '/api/btw',
    '/api/reset',
    '/api/stop',
    '/api/server/restart',
    '/api/accounts',
    '/api/quota',
    '/api/system/hardware',
    '/api/clipboard',
    '/api/orchestrator/state',
    '/api/orchestrator/dispatch',
    '/api/repos',
    '/api/marketplace',
    '/api/benchmarks',
    '/api/system/cleanup',
  ];
  for (const route of protectedRoutes) {
    const rIdx = router.indexOf(`'${route}'`);
    if (rIdx !== -1) {
      assert.ok(rIdx > guardIdx, `LỖ HỔNG BYPASS PIN: Route ${route} đang đứng TRƯỚC LAN PIN Guard!`);
    }
  }

  // Không được đặt lastActivityTs = Date.now() trần không kèm guard method !== 'GET'
  const healthIdx = router.indexOf("pathname === '/health'");
  assert.ok(healthIdx !== -1 && healthIdx < guardIdx, 'GET /health phải đứng TRƯỚC LAN PIN Guard');

  const tsPos = router.indexOf('lastActivityTs = Date.now()');
  assert.ok(tsPos !== -1, 'Thiếu cập nhật lastActivityTs trong HTTP router');
  const beforeTs = router.slice(Math.max(0, tsPos - 260), tsPos);
  assert.ok(beforeTs.includes("req.method !== 'GET'"), 'lastActivityTs đang bị reset bởi các GET polling (sẽ vô hiệu hóa Deep-Sleep 30p)');

  const lanPinIdx = router.indexOf("'/api/lan/pin'");
  assert.ok(lanPinIdx !== -1 && lanPinIdx < tsPos, 'Thiếu route /api/lan/pin trước lastActivityTs');
  const betweenLanPinAndTs = router.slice(lanPinIdx, tsPos);
  assert.ok(betweenLanPinAndTs.includes('sendJson(res, 200'), 'lastActivityTs đang bị lồng bên trong nhánh POST /api/lan/pin!');

  const dsStart = src.indexOf('const deepSleepTimer = setInterval(');
  assert.ok(dsStart !== -1, 'Thiếu deepSleepTimer trong server.js');
  const dsCode = src.slice(dsStart, dsStart + 500);
  assert.ok(
    dsCode.includes('activeTurnCount()') && !dsCode.includes('heavyActive') && !dsCode.includes('lightActive'),
    'deepSleepTimer phải dùng execRegistry.activeTurnCount() thay vì heavyActive/lightActive'
  );
  assert.ok(
    src.includes('writeJsonAtomicSync') && !/\bwriteJsonAtomic\s*\(/.test(src),
    'server.js phải dùng writeJsonAtomicSync thay vì writeJsonAtomic chưa import'
  );
});

// 3) Free model prompt priority & spinner-safe idle timeout
guard('3. Prompt Subagent cho free/* & 120s idle timeout chống Braille spinner', () => {
  const serverSrc = readText('server.js') + '\n' + readText('lib/handlers-chat.js');
  assert.ok(
    !serverSrc.includes('prompt: displayPrompt || effectivePromptForAgy'),
    'server.js: Đang truyền ngược displayPrompt || effectivePromptForAgy cho free/* (sẽ mất System Prompt Subagent!)'
  );
  assert.ok(
    serverSrc.includes('prompt: effectivePromptForAgy || displayPrompt'),
    'server.js: Phải truyền effectivePromptForAgy || displayPrompt cho freeTgpt.runFreeTgptTurn'
  );

  const freeSrc = readText('lib/free-tgpt.js');
  assert.ok(freeSrc.includes('turnRecord.isSubagent') && freeSrc.includes('[VAI TRÒ CHATBOT:'), 'lib/free-tgpt.js: Thiếu nhận diện isSubagent hoặc [VAI TRÒ CHATBOT:');
  assert.ok(!freeSrc.includes("child.stdout.on('data', resetIdle)"), 'lib/free-tgpt.js: Không được gắn resetIdle lên raw stdout (Braille spinner sẽ phá timeout 120s)');

  const btwSrc = readText('lib/handlers-btw.js');
  assert.ok(btwSrc.includes('isTestMockMode()') && !btwSrc.includes('!process.env.POCKET_AGY_BIN'), 'lib/handlers-btw.js phải dùng isTestMockMode() thay vì kiểm tra thô !process.env.POCKET_AGY_BIN');
  const spawnErrIdx = btwSrc.indexOf('onSpawnError(spawnErr)');
  assert.ok(spawnErrIdx !== -1 && btwSrc.slice(spawnErrIdx, spawnErrIdx + 120).includes('if (job.completed) return;'), 'lib/handlers-btw.js: onSpawnError thiếu guard if (job.completed) return;');
});

// 4) Frontend asset wiring, SW version sync, intent safety & locales JSON
guard('4. Nối dây script public/, đồng bộ CACHE_NAME SW, intent Termux & locales JSON', () => {
  const html = readText('public/index.html');
  const sw = readText('public/sw.js');

  const publicJs = fs.readdirSync(path.join(ROOT, 'public')).filter((f) => f.endsWith('.js') && f !== 'sw.js');
  for (const file of publicJs) {
    assert.ok(
      new RegExp(`src=["']/${file.replace('.', '\\.')}["']`).test(html),
      `public/index.html quên nhúng <script src="/${file}">`
    );
    assert.ok(
      sw.includes(`'/${file}'`) || sw.includes(`"/${file}"`),
      `public/sw.js PRECACHE_ASSETS thiếu '/${file}'`
    );
  }

  const swVer = sw.match(/const\s+CACHE_NAME\s*=\s*['"]pocket-agy-shell-(v\d+\.\d+(?:\.\d+)?)['"]/);
  const titleVer = html.match(/<title>[^<]*?(v\d+\.\d+(?:\.\d+)?)[^<]*?<\/title>/);
  assert.ok(swVer && titleVer, 'Không tìm thấy phiên bản vX.Y(.Z) trong sw.js hoặc <title> index.html');
  assert.strictEqual(swVer[1], titleVer[1], `Lệch phiên bản cache SW (${swVer[1]}) và <title> HTML (${titleVer[1]})`);

  assert.ok(
    !/^\s*const\s+\w+\s*=\s*new\s+URL\(event\.request\.url\)/m.test(sw),
    'public/sw.js: Không được gọi new URL(event.request.url) ngoài try/catch'
  );
  assert.ok(sw.includes("'/api/'") && sw.includes("'/health'"), 'public/sw.js phải bypass /api/ và /health');
  assert.ok(
    !/href=["']intent:[^"']*com\.termux/i.test(html),
    'public/index.html không được dùng href="intent:...com.termux" (Chrome Android sẽ đá sang CH Play!)'
  );

  const localesDir = path.join(ROOT, 'public', 'locales');
  if (fs.existsSync(localesDir)) {
    const jsonFiles = fs.readdirSync(localesDir).filter((f) => f.endsWith('.json'));
    assert.ok(jsonFiles.length > 0, 'public/locales không có file JSON nào');
    for (const jf of jsonFiles) {
      const parsed = JSON.parse(fs.readFileSync(path.join(localesDir, jf), 'utf8'));
      assert.ok(parsed && typeof parsed === 'object' && Object.keys(parsed).length > 0, `Locale rỗng/lỗi: public/locales/${jf}`);
      assert.ok(typeof parsed.bootServerNow === 'string' && parsed.bootServerNow.includes(',web --bg'), `public/locales/${jf}: bootServerNow chưa đồng bộ theo ,web --bg`);
    }
  }

  const i18nJs = readText('public/i18n.js');
  assert.ok(i18nJs.includes("'accountLabelText'") && i18nJs.includes("'pwaBootBannerText'"), 'public/i18n.js thiếu mapping accountLabelText hoặc pwaBootBannerText');
  const appJsForI18n = readText('public/app.js');
  for (const key of ['refreshQuota', 'setPinBtn', 'openGoogleLogin', 'bootServerNow']) {
    assert.ok(appJsForI18n.includes(`tI18n('${key}'`), `public/app.js phải dùng tI18n('${key}', ...) để không ghi đè ngôn ngữ`);
  }
});

// 5) Termux shell script syntax & anti-injection check
guard('5. Cú pháp bash -n & chống Command Injection trong *.sh', () => {
  const shFiles = fs.readdirSync(ROOT).filter((f) => f.endsWith('.sh'));
  for (const sh of shFiles) {
    const res = spawnSync('bash', ['-n', path.join(ROOT, sh)], { encoding: 'utf8' });
    assert.strictEqual(res.status, 0, `${sh} lỗi cú pháp bash:\n${res.stderr}`);
    const content = readText(sh);
    assert.ok(
      !/bash\s+-c\s+"[^"]*\$\*/.test(content),
      `${sh}: Phát hiện lỗi Command Injection / vỡ quote dùng $* trong bash -c "..." (hãy dùng bash -c '... "$@"' _ "$@")`
    );
    if (sh === 'setup-termux.sh') {
      assert.ok(
        content.includes('LOG_FILE="${TMPDIR:-/tmp}/pocket-agy.log"') && !content.includes('LOG_FILE="/tmp/pocket-agy.log"'),
        'setup-termux.sh phải dùng ${TMPDIR:-/tmp}/pocket-agy.log thay vì /tmp cứng'
      );
    }
  }
});

// 6) Pure SVG QR ISO/IEC 18004 geometric & format-info invariant check
guard('6. Ma trận QR SVG chuẩn ISO/IEC 18004 (Finder, Timing, Dark Module, 30 bit Format)', () => {
  const { generateQrSvg } = require('../lib/lan-security');
  const samples = [
    'http://192.168.1.99:3000',
    'http://10.0.0.5:3000/?q=tiếng-việt-rất-dài-kiểm-tra-cắt-byte-utf8-an-toàn-123456',
  ];
  const size = 29;
  const q = 4;
  const fmtBits = 0b111011111000100;

  for (const text of samples) {
    const svg = generateQrSvg(text);
    assert.ok(svg.includes(`viewBox="0 0 ${size + q * 2} ${size + q * 2}"`), 'QR thiếu quiet zone 4 module (viewBox 37x37)');
    const mat = Array.from({ length: size }, () => new Uint8Array(size));
    const re = /M(\d+),(\d+)h1v1h-1z/g;
    let m;
    let darkCount = 0;
    while ((m = re.exec(svg)) !== null) {
      const c = Number(m[1]) - q;
      const r = Number(m[2]) - q;
      assert.ok(r >= 0 && r < size && c >= 0 && c < size, `Module nằm đè vào quiet zone tại (${r},${c})`);
      mat[r][c] = 1;
      darkCount++;
    }
    assert.ok(darkCount > 200 && darkCount < 650, `Số module đen QR bất thường: ${darkCount}`);

    // Kiểm tra 3 Finder Pattern + viền trắng 1px
    for (const [r0, c0] of [[0, 0], [0, size - 7], [size - 7, 0]]) {
      for (let dr = -1; dr <= 7; dr++) {
        for (let dc = -1; dc <= 7; dc++) {
          const r = r0 + dr;
          const c = c0 + dc;
          if (r < 0 || c < 0 || r >= size || c >= size) continue;
          const in7 = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
          const exp = in7 && (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4)) ? 1 : 0;
          assert.strictEqual(mat[r][c], exp, `Sai Finder pattern tại (${r},${c})`);
        }
      }
    }
    // Alignment pattern (22, 22)
    for (let dr = -2; dr <= 2; dr++) {
      for (let dc = -2; dc <= 2; dc++) {
        const exp = (Math.abs(dr) === 2 || Math.abs(dc) === 2 || (!dr && !dc)) ? 1 : 0;
        assert.strictEqual(mat[22 + dr][22 + dc], exp, `Sai Alignment pattern tại (${22 + dr},${22 + dc})`);
      }
    }
    // Timing patterns
    for (let i = 8; i < size - 8; i++) {
      const exp = i % 2 === 0 ? 1 : 0;
      assert.strictEqual(mat[6][i], exp, `Sai Timing ngang tại (6,${i})`);
      assert.strictEqual(mat[i][6], exp, `Sai Timing dọc tại (${i},6)`);
    }
    // Dark module (21, 8)
    assert.strictEqual(mat[size - 8][8], 1, 'Dark module bắt buộc (21,8) bị ghi đè!');
    // Cả 2 bản sao 15-bit Format Info (MSB -> LSB)
    for (let k = 0; k < 15; k++) {
      const exp = (fmtBits >> (14 - k)) & 1;
      const [r1, c1] = k < 6 ? [8, k] : (k === 6 ? [8, 7] : (k === 7 ? [8, 8] : (k === 8 ? [7, 8] : [14 - k, 8])));
      const [r2, c2] = k < 7 ? [size - 1 - k, 8] : [8, size - 15 + k];
      assert.strictEqual(mat[r1][c1], exp, `Sai Format Info copy 1 bit k=${k} tại (${r1},${c1})`);
      assert.strictEqual(mat[r2][c2], exp, `Sai Format Info copy 2 bit k=${k} tại (${r2},${c2})`);
    }
  }
});

// 7) LAN PIN authentication, cookie parsing & dynamic port
guard('7. Contract khóa PIN LAN, chống giả mạo cookie & đồng bộ port', () => {
  const { createLanSecurityManager } = require('../lib/lan-security');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-lan-'));
  try {
    const m = createLanSecurityManager({ dataDir: tmp, port: 3000 });
    assert.strictEqual(m.setPin({ enabled: true, pin: '12' }).ok, false, 'Phải chặn PIN < 4 ký tự');
    assert.strictEqual(m.setPin({ enabled: true, pin: '2468' }).ok, true, 'Phải nhận PIN hợp lệ');
    assert.strictEqual(m.verifyPin({}, '0000').ok, false, 'Phải từ chối PIN sai');
    const v = m.verifyPin({}, '2468');
    assert.ok(v.ok && v.cookie.includes('HttpOnly'), 'verifyPin phải cấp cookie HttpOnly');
    const cookiePair = v.cookie.split(';')[0];

    assert.strictEqual(m.getStatus({ socket: { remoteAddress: '127.0.0.1' }, headers: {} }).authenticated, true);
    assert.strictEqual(m.getStatus({ socket: { remoteAddress: '::ffff:127.0.0.1' }, headers: {} }).authenticated, true);
    assert.strictEqual(m.getStatus({ socket: { remoteAddress: '192.168.1.44' }, headers: {} }).authenticated, false);
    assert.strictEqual(m.getStatus({ socket: { remoteAddress: '192.168.1.44' }, headers: { cookie: `other=${cookiePair}` } }).authenticated, false, 'Không được chấp nhận substring cookie giả!');
    assert.strictEqual(m.getStatus({ socket: { remoteAddress: '192.168.1.44' }, headers: { cookie: `a=1; ${cookiePair}; b=2` } }).authenticated, true);

    m.setPort(4321);
    assert.ok(m.getStatus({ socket: { remoteAddress: '127.0.0.1' }, headers: {} }).primaryUrl.endsWith(':4321'), 'setPort phải cập nhật primaryUrl');

    const attackerReq = { socket: { remoteAddress: '192.168.1.77' }, headers: {} };
    const peerReq = { socket: { remoteAddress: '192.168.1.88' }, headers: {} };
    for (let i = 1; i <= 4; i++) {
      const rFail = m.verifyPin(attackerReq, '9999');
      assert.strictEqual(rFail.ok, false);
      assert.ok(!rFail.locked, `Lần sai thứ ${i} chưa được khóa`);
    }
    const r5 = m.verifyPin(attackerReq, '9999');
    assert.strictEqual(r5.ok, false);
    assert.strictEqual(r5.locked, true, 'Lần sai thứ 5 phải khóa IP trong 5 phút');
    const r6RightPin = m.verifyPin(attackerReq, '2468');
    assert.strictEqual(r6RightPin.ok, false);
    assert.strictEqual(r6RightPin.locked, true, 'Đang bị khóa phải chặn kể cả khi nhập đúng PIN');
    assert.strictEqual(m.verifyPin(peerReq, '2468').ok, true, 'IP khác không được bị khóa lây');
    assert.strictEqual(m.setPin({ enabled: true, pin: '2468' }).ok, true);
    assert.strictEqual(m.verifyPin(attackerReq, '2468').ok, true, 'setPin phải xóa bộ đếm khóa cũ');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// 8) Multi-Account token isolation, active-turn block & SSRF guard
guard('8. Cô lập Multi-Account (không nhiễm chéo token), chặn swap khi bận & chống SSRF', async () => {
  const { createAccountManager, extractOAuthUrl, CRED_FILES } = require('../lib/account-manager');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-acc-'));
  try {
    const gemDir = path.join(root, 'gemini');
    const accDir = path.join(root, 'accounts');
    fs.mkdirSync(gemDir, { recursive: true });
    for (const f of CRED_FILES) {
      fs.writeFileSync(path.join(gemDir, f), JSON.stringify({ owner: 'A', file: f }));
    }

    const mgr = createAccountManager({ geminiDir: gemDir, accountsRoot: accDir });
    const s1 = mgr.createProfile({ label: 'Gmail B' });
    const s2 = mgr.createProfile({ label: 'Gmail C' });
    assert.notStrictEqual(s2.profiles[1].id, s2.profiles[2].id, 'createProfile bị trùng ID trong cùng 1ms');
    const idB = s1.profiles[1].id;

    let blocked = false;
    try {
      await mgr.hotSwapAccount({ targetProfileId: idB, execRegistry: { activeTurnCount: () => 1 } });
    } catch { blocked = true; }
    assert.strictEqual(blocked, true, 'Phải chặn hotSwapAccount khi đang có turn chạy');

    await mgr.hotSwapAccount({ targetProfileId: idB, execRegistry: { activeTurnCount: () => 0 } });
    for (const f of CRED_FILES) {
      assert.strictEqual(fs.existsSync(path.join(gemDir, f)), false, `NHIỄM CHÉO TOKEN: ${f} của nick cũ chưa bị xóa khi swap sang nick mới!`);
    }

    await mgr.hotSwapAccount({ targetProfileId: 'acc_default', execRegistry: { activeTurnCount: () => 0 } });
    const back = JSON.parse(fs.readFileSync(path.join(gemDir, CRED_FILES[0]), 'utf8'));
    assert.strictEqual(back.owner, 'A', 'Không khôi phục được token tài khoản A');

    let ssrf = false;
    try { mgr.submitOAuthCallback({ codeOrUrl: 'http://127.0.0.1:3000/api/reset', serverPort: 3000 }); } catch { ssrf = true; }
    assert.strictEqual(ssrf, true, 'Phải chặn SSRF gọi ngược vào cổng server Pocket AGY');

    const cleanUrl = extractOAuthUrl('\x1b[36mhttps://accounts.google.com/o/oauth2/v2/auth?scope=email\x1b[0m\r\n');
    assert.strictEqual(cleanUrl, 'https://accounts.google.com/o/oauth2/v2/auth?scope=email', 'extractOAuthUrl phải lọc sạch mã ANSI');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// 9) Quota parser fuzzing & force:true supersedes stale inFlight
guard('9. Fuzz parser Quota (chống bẫy tên tháng) & force:true thắng inFlight cũ', async () => {
  const { parseResetTimestamp, parseQuotaUsageOutput, createQuotaTracker } = require('../lib/quota-tracker');
  const base = 1700000000000;

  for (const trap of ['15 Mar', '12 Dec', '5 May', '20 Apr', '5ms', 'disabled', '']) {
    assert.strictEqual(parseResetTimestamp(trap, base), null, `Bẫy parser: "${trap}" phải trả về null`);
  }
  assert.strictEqual(parseResetTimestamp('2h30m', base), base + 9000000);
  assert.strictEqual(parseResetTimestamp('1d 2h 5m', base), base + 86400000 + 7200000 + 300000);
  assert.strictEqual(parseResetTimestamp('2026-11-30T14:00:00Z', base), Date.parse('2026-11-30T14:00:00Z'));
  assert.strictEqual(parseResetTimestamp('2026-11-30 14:00 UTC', base), Date.parse('2026-11-30T14:00:00Z'));
  assert.strictEqual(parseResetTimestamp('2026-11-30 14:00 +07:00', base), Date.parse('2026-11-30T14:00:00+07:00'));

  const parsedAnsi = parseQuotaUsageOutput('\x1b[32mQuota:\x1b[0m\nGemini Models Five Hour Limit Remaining 42% 2h30m\n', base);
  assert.strictEqual(parsedAnsi.geminiMinPct, 42, 'parseQuotaUsageOutput phải đọc được output có mã ANSI');
  assert.strictEqual(parsedAnsi.gemini.fiveHour.targetTimestamp, base + 9000000);

  // Output that cua agy -p /usage (khong co chu "Quota:", Five Hour = disabled)
  const realOut1 = [
    'Gemini Models   Weekly Limit Remaining  85%      2026-12-04T08:05:35Z',
    'Gemini Models   Five Hour Limit Remaining       disabled',
    'Claude and GPT models   Weekly Limit Remaining  0%      2026-12-04T15:14:45Z',
    'Claude and GPT models   Five Hour Limit Remaining       disabled',
  ].join('\n');
  const pReal = parseQuotaUsageOutput(realOut1, base);
  assert.strictEqual(pReal.geminiMinPct, 85, 'disabled KHONG duoc lam geminiMinPct bien thanh 0%!');
  assert.strictEqual(pReal.geminiExhausted, false, '85% Weekly + disabled 5h khong duoc bao can!');
  assert.strictEqual(pReal.gemini.fiveHour.disabled, true);
  assert.strictEqual(pReal.thirdPartyMinPct, 0);
  assert.strictEqual(pReal.thirdPartyExhausted, true);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-qt-'));
  try {
    const slowBin = path.join(tmp, 'slow.js');
    const fastBin = path.join(tmp, 'fast.js');
    fs.writeFileSync(slowBin, `#!${process.execPath}\nsetTimeout(() => console.log('Quota: Gemini Models Five Hour Limit Remaining 11%'), 260);\n`, { mode: 0o755 });
    fs.writeFileSync(fastBin, `#!${process.execPath}\nconsole.log('Quota: Gemini Models Five Hour Limit Remaining 88%');\n`, { mode: 0o755 });
    let curBin = slowBin;
    const qt = createQuotaTracker({ dataDir: tmp, resolveAgyBin: () => curBin });
    const p1 = qt.refreshQuota({ reason: 'unit_test', force: true });
    curBin = fastBin;
    const p2 = qt.refreshQuota({ reason: 'unit_test', force: true });
    const r2 = await p2;
    await p1;
    assert.strictEqual(r2.geminiMinPct, 88);
    assert.strictEqual(qt.getState().geminiMinPct, 88, 'Lượt /usage cũ đã ghi đè lên kết quả của force:true mới hơn!');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const tsSrc = readText('lib/turn-stream.js');
  assert.ok(
    tsSrc.includes("quotaTracker.refreshQuota({ reason: 'turn_done' })") &&
      tsSrc.includes('isFreeModel') &&
      tsSrc.includes('isTestMockMode'),
    "lib/turn-stream.js phải kích hoạt quotaTracker.refreshQuota({ reason: 'turn_done' }) khi xong lượt (trừ free/* và mock mode)"
  );
});

// 10) Dynamic slots getter, isTestMockMode, warm-pool null guard & frontend XSS/battery checks
guard('10. Dynamic maxTotalSlots, isTestMockMode, WarmPool null-guard & chống XSS/hao pin UI', () => {
  const { createExecRegistry } = require('../lib/exec-registry');
  const { isTestMockMode } = require('../lib/model-tier');
  const { createAgyRunner } = require('../lib/agy-runner');

  const reg = createExecRegistry({ slotLimits: { heavy: 2, light: 2 } });
  const desc = Object.getOwnPropertyDescriptor(reg, 'maxTotalSlots');
  assert.ok(desc && typeof desc.get === 'function', 'execRegistry.maxTotalSlots phải là dynamic getter');
  reg.setSlotLimits({ heavy: 1, light: 2 });
  assert.strictEqual(reg.maxTotalSlots, 3);
  reg.setSlotLimits({ heavy: null, light: undefined });
  assert.strictEqual(reg.maxTotalSlots, 3, 'setSlotLimits không được biến null/undefined thành 0');

  const prevBin = process.env.POCKET_AGY_BIN;
  const prevTm = process.env.POCKET_AGY_TEST_MODE;
  const prevNodeEnv = process.env.NODE_ENV;
  try {
    delete process.env.POCKET_AGY_TEST_MODE;
    delete process.env.NODE_ENV;
    process.env.POCKET_AGY_BIN = '/usr/local/bin/agy';
    assert.strictEqual(isTestMockMode(), false, 'Đường dẫn agy thật không được kích hoạt test mode');
    process.env.POCKET_AGY_BIN = '/tmp/mock-agy.js';
    assert.strictEqual(isTestMockMode(), true, 'Mock script phải kích hoạt test mode');
    delete process.env.POCKET_AGY_BIN;
    process.env.POCKET_AGY_TEST_MODE = '1';
    assert.strictEqual(isTestMockMode(), true);
  } finally {
    if (prevBin === undefined) delete process.env.POCKET_AGY_BIN; else process.env.POCKET_AGY_BIN = prevBin;
    if (prevTm === undefined) delete process.env.POCKET_AGY_TEST_MODE; else process.env.POCKET_AGY_TEST_MODE = prevTm;
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prevNodeEnv;
  }

  const runner = createAgyRunner({ resolveAgyBin: () => '/bin/true', buildChildEnv: () => process.env });
  const lim1 = runner.setWarmPoolLimits({ enabled: true, perTier: 3, total: 6 });
  const lim2 = runner.setWarmPoolLimits({ enabled: true, perTier: null, total: null });
  assert.strictEqual(lim1.maxWarmPerTier, 3);
  assert.strictEqual(lim2.maxWarmPerTier, 3, 'setWarmPoolLimits bị lỗi Number(null) === 0');
  assert.strictEqual(lim2.maxWarmWorkers, 6, 'setWarmPoolLimits bị lỗi Number(null) === 0');

  const appJs = readText('public/app.js');
  const p4Start = appJs.indexOf('function renderAccountsUi(');
  const p3Start = appJs.indexOf('function renderQuotaUi(', p4Start);
  const p2Start = appJs.indexOf('function applyHardwareProfileUi(', p3Start);
  assert.ok(p4Start !== -1 && p3Start !== -1 && p2Start !== -1, 'Thiếu block renderAccountsUi, renderQuotaUi hoặc applyHardwareProfileUi trong public/app.js');
  const p4Code = appJs.slice(p4Start, p3Start);
  assert.ok(!p4Code.includes('accountSelect.innerHTML = d.profiles'), 'Stored XSS regression ở accountSelect.innerHTML!');
  const p3Code = appJs.slice(p3Start, p2Start);
  assert.ok(p3Code.includes('quotaBootRetries'), 'Thiếu giới hạn retry trong fetchQuotaStatus (nguy cơ lặp vô hạn hao pin!)');
  assert.ok(
    appJs.includes('els.addAccountBtn.addEventListener') && !appJs.includes('els.createAccountBtn'),
    'public/app.js phải gắn sự kiện cho els.addAccountBtn thay vì els.createAccountBtn'
  );

  const { createAgentCoordinator } = require('../lib/agent-coord');
  const coord = createAgentCoordinator();
  coord.registerTurn({ turnId: 'gt1', tabId: 'gtab1', cwd: '/tmp/guard-orch-ws', mode: 'auto', displayPrompt: 'T1' });
  coord.registerTurn({ turnId: 'gt2', tabId: 'gtab2', cwd: '/tmp/guard-orch-ws', mode: 'auto', displayPrompt: 'T2' });
  coord.recordToolStep('gt1', {
    step_type: 'tool',
    tool_name: 'mcp_agy-fast_fast_apply_edits',
    tool_info: { parameters: { edits: [{ path: 'lib/shared.js' }] } },
  });
  coord.recordToolStep('gt2', {
    step_type: 'tool',
    tool_name: 'edit_file',
    tool_info: { parameters: { Path: 'lib/shared.js' } },
  });
  const globalSnap = coord.getStatusSnapshot({ cwd: '/tmp/guard-orch-ws' });
  assert.ok(
    globalSnap.conflicts.some((c) => c.kind === 'concurrent_write_conflict' && c.file === 'lib/shared.js'),
    'agent-coord phải phát hiện ghi qua apply_edits và trả conflicts toàn workspace khi không truyền tabId'
  );
});

// 11) Repo Manager Whitelist, Symlink Escape, History & Blocked Reinstall
guard('11. Chốt bảo vệ Repo Manager (chống .., symlink thoát thư mục, protected paths & lịch sử cài lại)', async () => {
  const { createRepoManager } = require('../lib/repo-manager');
  const { evaluateCompatibility } = require('../lib/repo-marketplace');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-repo-'));
  try {
    const dataDir = path.join(root, 'data');
    const pluginsDir = path.join(root, 'plugins');
    const reposRoot = path.join(root, 'repos');
    const outsideDir = path.join(root, 'outside-secret');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(pluginsDir, { recursive: true });
    fs.mkdirSync(reposRoot, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const validPlugin = path.join(pluginsDir, 'demo-plugin');
    fs.mkdirSync(validPlugin, { recursive: true });
    fs.writeFileSync(path.join(validPlugin, 'plugin.json'), JSON.stringify({ name: 'demo-plugin', version: '1.0.0' }));

    const escapeLink = path.join(reposRoot, 'escape-link');
    fs.symlinkSync(outsideDir, escapeLink, 'dir');

    const mgr = createRepoManager({
      dataDir,
      pluginsDir,
      reposRoot,
      agyBin: '/nonexistent/agy',
      marketplace: { evaluateCompatibility },
    });

    assert.strictEqual(mgr.validateRemovablePath('/root/pocket-agy').ok, false, 'Phải chặn xóa /root/pocket-agy');
    assert.strictEqual(mgr.validateRemovablePath('/root/.gemini/gemini-credentials.json').ok, false, 'Phải chặn xóa gemini-credentials.json');
    assert.strictEqual(mgr.validateRemovablePath('/root/.pocket-agy/accounts').ok, false, 'Phải chặn xóa /root/.pocket-agy/accounts');
    assert.strictEqual(mgr.validateRemovablePath(`${pluginsDir}/../outside-secret`).ok, false, 'Phải chặn .. thoát thư mục');
    assert.strictEqual(mgr.validateRemovablePath(escapeLink).ok, false, 'Phải chặn symlink thoát ra ngoài reposRoot');
    assert.strictEqual(mgr.validateRemovablePath(pluginsDir).ok, false, 'Phải chặn xóa chính pluginsDir');
    assert.strictEqual(mgr.validateRemovablePath(validPlugin).ok, true, 'Phải cho phép xóa plugin hợp lệ trong pluginsDir');

    const rmRes = await mgr.removeItem({ type: 'plugin', name: 'demo-plugin', path: validPlugin, reason: 'guard_test' });
    assert.strictEqual(rmRes.ok, true);
    assert.strictEqual(fs.existsSync(validPlugin), false, 'Plugin hợp lệ phải bị xóa sau removeItem');
    const hist = mgr.getHistory();
    assert.strictEqual(hist.entries[0].action, 'remove');
    assert.strictEqual(hist.entries[0].name, 'demo-plugin');

    // Chèn bản ghi lịch sử thuộc blocklist và xác minh reinstall bị chặn 403
    const brokenHist = await mgr.removeItem({
      type: 'plugin',
      name: 'macos-applescript-mcp',
      path: (() => {
        const p = path.join(pluginsDir, 'macos-applescript-mcp');
        fs.mkdirSync(p, { recursive: true });
        return p;
      })(),
      reason: 'test_blocked_reinstall',
    });
    let reinstallBlockedErr = null;
    try {
      await mgr.reinstallFromHistory({ historyId: brokenHist.historyEntry.id, confirm: true });
    } catch (e) {
      reinstallBlockedErr = e;
    }
    assert.ok(reinstallBlockedErr && reinstallBlockedErr.statusCode === 403, 'Phải chặn cài lại repo/plugin nằm trong blocklist (403)');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// 12) Compatibility Blocklist & Benchmark Aggregator
guard('12. Bộ lọc chặn Marketplace không tương thích & tổng hợp Benchmark Trước/Sau an toàn', () => {
  const { evaluateCompatibility } = require('../lib/repo-marketplace');
  const { aggregateComparison } = require('../lib/repo-benchmark');

  const winOnly = evaluateCompatibility({ id: 'win-tool', name: 'win-tool', platforms: ['win32'], type: 'mcp' });
  assert.strictEqual(winOnly.blocked, true);
  assert.strictEqual(winOnly.canInstall, false);

  const nativeHeavy = evaluateCompatibility({ id: 'heavy-cpp', name: 'heavy-cpp', platforms: ['linux'], arch: ['arm64'], tags: ['node-gyp'], requiresBuild: true });
  assert.strictEqual(nativeHeavy.blocked, true);
  assert.strictEqual(nativeHeavy.canInstall, false);

  const noManifest = evaluateCompatibility({ id: 'no-man', name: 'no-man', type: 'plugin', hasManifest: false, platforms: ['linux'], arch: ['arm64'] });
  assert.strictEqual(noManifest.blocked, true);
  assert.strictEqual(noManifest.canInstall, false);

  const usable = evaluateCompatibility({ id: 'agy-fast', name: 'agy-fast', type: 'plugin', hasManifest: true, platforms: ['linux', 'android'], arch: ['arm64'] });
  assert.strictEqual(usable.blocked, false);
  assert.strictEqual(usable.canInstall, true);

  const samples = [
    { ts: 100, elapsedMs: 2000, inputTokens: 1000, outputTokens: 200, cacheReadTokens: 0, toolCount: 4, enabledPlugins: [] },
    { ts: 200, elapsedMs: 1000, inputTokens: 500, outputTokens: 100, cacheReadTokens: 500, toolCount: 2, enabledPlugins: ['agy-fast'] },
  ];
  const cmp = aggregateComparison(samples, { pluginName: 'agy-fast' });
  assert.strictEqual(cmp.mode, 'plugin_presence');
  assert.strictEqual(cmp.before.avgElapsedMs, 2000);
  assert.strictEqual(cmp.after.avgElapsedMs, 1000);
  assert.strictEqual(cmp.deltaPct.elapsedMs, -50);
  assert.strictEqual(cmp.deltaPct.cacheHitPct, null, 'Mẫu số 0 phải trả null thay vì NaN/Infinity');
  assert.strictEqual(cmp.lowSampleWarning, true, 'Dưới 3 mẫu mỗi nhóm phải bật lowSampleWarning');
});

// 13) Hardware RAM/Swap 6-tier Asymmetric, RAM Admission, WarmPool Idle Cap & Borrowing
guard('13. Hardware RAM/Swap 6-tier bất đối xứng, RAM Admission, WarmPool Idle Cap & Borrowing', () => {
  const {
    HARDWARE_PROFILES,
    normalizeProfileKey,
    scanSystemMemory,
    evaluateRamAdmission,
    resolveHardwareProfile,
    getModelTier,
  } = require('../lib/model-tier');
  const { inspectModelThinking } = require('../lib/model-thinking');
  const { createExecRegistry } = require('../lib/exec-registry');
  const { createAgyRunner } = require('../lib/agy-runner');

  for (const key of ['1/2', '1/3', '2/6', '3/6', '4/8', '6/8']) {
    assert.ok(HARDWARE_PROFILES[key], `Thiếu bậc bất đối xứng ${key} trong HARDWARE_PROFILES`);
  }
  assert.strictEqual(normalizeProfileKey('2/2'), '2/6', 'Alias cũ 2/2 phải map về 2/6');
  assert.strictEqual(normalizeProfileKey('6/6'), '6/8', 'Alias cũ 6/6 phải map về 6/8');

  const mem8g = [
    'MemTotal:       7800000 kB',
    'MemAvailable:   2400000 kB',
    'SwapTotal:      8388608 kB',
    'SwapFree:       5000000 kB',
  ].join('\n');
  const prof8g = resolveHardwareProfile({ overrideMode: 'auto', meminfoText: mem8g, isDesktopPc: false });
  assert.strictEqual(prof8g.tierKey, '2/6');
  assert.strictEqual(prof8g.maxHeavySlots, 2);
  assert.strictEqual(prof8g.maxLightSlots, 6);
  assert.strictEqual(prof8g.maxIdleWarmWorkers, 2);

  const memOk = scanSystemMemory({
    meminfoText: 'MemTotal: 7800000 kB\nMemAvailable: 1200000 kB\nSwapTotal: 8388608 kB\nSwapFree: 7000000 kB',
  });
  assert.strictEqual(memOk.pressureLevel, 'ok');

  const memWarnRam = scanSystemMemory({
    meminfoText: 'MemTotal: 7800000 kB\nMemAvailable: 700000 kB\nSwapTotal: 8388608 kB\nSwapFree: 7000000 kB',
  });
  assert.strictEqual(memWarnRam.pressureLevel, 'warn');

  const memWarnZram = scanSystemMemory({
    meminfoText: 'MemTotal: 7800000 kB\nMemAvailable: 1000000 kB\nSwapTotal: 1048576 kB\nSwapFree: 100000 kB',
  });
  assert.strictEqual(memWarnZram.pressureLevel, 'warn');

  const memCritical = scanSystemMemory({
    meminfoText: 'MemTotal: 7800000 kB\nMemAvailable: 400000 kB\nSwapTotal: 8388608 kB\nSwapFree: 5000000 kB',
  });
  assert.strictEqual(memCritical.pressureLevel, 'critical');
  assert.strictEqual(memCritical.lowMemoryPressure, true);

  const memLowHeadroom = 'MemTotal: 7800000 kB\nMemAvailable: 900000 kB\nSwapTotal: 8388608 kB\nSwapFree: 5000000 kB';
  const admBlocked = evaluateRamAdmission({
    tier: 'light',
    isFree: false,
    inFlightSpawns: 2,
    activeWorkers: 1,
    meminfoText: memLowHeadroom,
  });
  assert.strictEqual(admBlocked.allowed, false, 'Phải chặn khi projectedAvailMb < 450MB và activeWorkers > 0');

  const memTiny = 'MemTotal: 7800000 kB\nMemAvailable: 300000 kB\nSwapTotal: 8388608 kB\nSwapFree: 5000000 kB';
  const admFloor = evaluateRamAdmission({
    tier: 'heavy',
    isFree: false,
    inFlightSpawns: 2,
    activeWorkers: 0,
    meminfoText: memTiny,
  });
  assert.strictEqual(admFloor.allowed, true, 'Phải luôn cho phép khi activeWorkers === 0 (emergency 1-slot floor)');

  const admFreeOk = evaluateRamAdmission({
    tier: 'light',
    isFree: true,
    inFlightSpawns: 2,
    activeWorkers: 2,
    meminfoText: memTiny,
  });
  assert.strictEqual(admFreeOk.allowed, true, 'Phải cho phép free/* khi availMb >= 220MB');

  const admFreeLow = evaluateRamAdmission({
    tier: 'light',
    isFree: true,
    inFlightSpawns: 0,
    activeWorkers: 2,
    meminfoText: 'MemTotal: 7800000 kB\nMemAvailable: 180000 kB\nSwapTotal: 8388608 kB\nSwapFree: 5000000 kB',
  });
  assert.strictEqual(admFreeLow.allowed, false, 'Phải chặn free/* khi availMb < 220MB và activeWorkers > 0');

  assert.strictEqual(getModelTier('gemini-pro-orchestrator-neon', 'low'), 'heavy');
  assert.strictEqual(inspectModelThinking('free/gpt-oss').supportsThinking, false);

  const reg = createExecRegistry({ slotLimits: { heavy: 2, light: 2 }, tiers: ['heavy', 'light'] });
  reg.setSlotLimits({ allowLightBorrowHeavy: true, exemptFree: true });
  reg.registerTurn({ turnId: 'h1', tabId: 'th1', tier: 'heavy', isFree: false, completed: false });
  reg.registerTurn({ turnId: 'l1', tabId: 'tl1', tier: 'light', isFree: false, completed: false });
  reg.registerTurn({ turnId: 'l2', tabId: 'tl2', tier: 'light', isFree: false, completed: false });

  assert.strictEqual(reg.beginSetup('tl3').ok, true);
  assert.strictEqual(reg.assignTier('tl3', 'light').ok, true, 'Light phải mượn được heavy slot trống khi allowLightBorrowHeavy=true');
  reg.endSetup('tl3');
  reg.registerTurn({ turnId: 'l3', tabId: 'tl3', tier: 'light', isFree: false, completed: false });

  assert.strictEqual(reg.beginSetup('tl4').ok, false, 'Đầy 4/4 agy slots phải từ chối turn agy mới');
  assert.strictEqual(reg.beginSetup('tfree', { isFree: true }).ok, true, 'free/* không được chiếm slot agy khi exemptFree=true');
  assert.strictEqual(reg.assignTier('tfree', 'light', { isFree: true }).ok, true);
  reg.endSetup('tfree');

  const runner = createAgyRunner({
    resolveAgyBin: () => '/bin/true',
    buildChildEnv: () => ({}),
    getAttachmentsDir: () => os.tmpdir(),
  });
  const wp1 = runner.setWarmPoolLimits({
    enabled: true,
    perTierMap: { heavy: 1, light: 2 },
    total: 4,
    maxIdle: 2,
    idleTimeoutMs: 720000,
  });
  assert.strictEqual(wp1.maxWarmPerTierMap.heavy, 1);
  assert.strictEqual(wp1.maxWarmPerTierMap.light, 2);
  assert.strictEqual(wp1.maxIdleWarmWorkers, 2);
  assert.strictEqual(wp1.workerIdleTimeoutMs, 720000);

  const wp2 = runner.setWarmPoolLimits({
    enabled: true,
    perTier: null,
    perTierMap: null,
    total: undefined,
    maxIdle: null,
    idleTimeoutMs: undefined,
  });
  assert.strictEqual(wp2.maxWarmPerTierMap.heavy, 1);
  assert.strictEqual(wp2.maxWarmPerTierMap.light, 2);
  assert.strictEqual(wp2.maxWarmWorkers, 4);
  assert.strictEqual(wp2.maxIdleWarmWorkers, 2);
  assert.strictEqual(wp2.workerIdleTimeoutMs, 720000);
});

(async () => {
  const t0 = Date.now();
  console.log('=== Pocket AGY Anti-AI Guardrails (13 chốt chặn) ===');
  let passed = 0;
  for (const c of checks) {
    try {
      await c.fn();
      console.log(`  ✓ ${c.name}`);
      passed++;
    } catch (err) {
      console.error(`  ✗ THẤT BẠI: ${c.name}`);
      console.error('   ', err && err.message ? err.message : err);
      process.exit(1);
    }
  }
  console.log(`✅ PASS ${passed}/${checks.length} guardrails trong ${Date.now() - t0}ms`);
})();
