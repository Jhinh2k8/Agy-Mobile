// Copyright (c) 2026 Jhinh2k8 (Pocket AGY). Non-Commercial Use Only.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

/**
 * Kiểm tra cú pháp một đoạn mã JS (CommonJS hoặc Browser Script) bằng V8 vm.Script.
 * Giữ nguyên chính xác số dòng & cột (kể cả dòng 1 có shebang #!).
 */
function checkJsSyntax(sourceCode, displayPath, { isCommonJs = true } = {}) {
  const withoutBom = String(sourceCode || '').replace(/^\uFEFF/, '');
  const normalizedShebang = withoutBom.replace(/^#![^\r\n]*/, (m) => '//' + ' '.repeat(Math.max(0, m.length - 2)));

  const codeToCompile = isCommonJs
    ? `(function (exports, require, module, __filename, __dirname) {\n${normalizedShebang}\n});`
    : normalizedShebang;
  const lineOffset = isCommonJs ? 1 : 0;

  try {
    new vm.Script(codeToCompile, { filename: displayPath });
    return null;
  } catch (err) {
    const stackStr = String((err && err.stack) || (err && err.message) || err);
    const stackLines = stackStr.split('\n');
    let lineNum = null;

    for (const sl of stackLines) {
      const idx = sl.indexOf(`${displayPath}:`);
      if (idx !== -1) {
        const after = sl.slice(idx + displayPath.length + 1);
        const m = after.match(/^(\d+)/);
        if (m) {
          lineNum = Math.max(1, Number(m[1]) - lineOffset);
          break;
        }
      }
    }

    const srcLines = withoutBom.split(/\r?\n/);
    let snippet = '';
    if (lineNum !== null && srcLines.length > 0) {
      const clampedLine = Math.min(lineNum, srcLines.length);
      lineNum = clampedLine;
      const offending = srcLines[clampedLine - 1] ?? '';
      snippet = offending.length > 160 ? `${offending.slice(0, 160)}…` : offending;
    }

    const locationLabel = lineNum !== null ? `${displayPath}:${lineNum}` : displayPath;
    const message = (err && err.message) ? err.message : 'Lỗi cú pháp không xác định';

    return {
      file: displayPath,
      line: lineNum,
      message,
      snippet,
      formatted: snippet
        ? `${locationLabel} — SyntaxError: ${message}\n  > ${snippet}`
        : `${locationLabel} — SyntaxError: ${message}`,
    };
  }
}

/**
 * Quét kiểm tra toàn diện cú pháp trước khi cho phép Quick Restart:
 * 1. server.js + toàn bộ lib/*.js (CommonJS)
 * 2. Toàn bộ public/*.js hiện có (app.js, ui-customizer.js, sw.js...)
 * 3. public/manifest.json (JSON hợp lệ, nếu có)
 * 4. Các khối <script> nội tuyến trong public/index.html (tránh treo trắng trang sau restart)
 */
function runPreflightSyntaxCheck({ rootDir } = {}) {
  const baseDir = path.resolve(
    rootDir || process.env.POCKET_AGY_PREFLIGHT_ROOT || path.join(__dirname, '..')
  );
  const errors = [];
  let checkedCount = 0;

  const serverPath = path.join(baseDir, 'server.js');
  if (!fs.existsSync(serverPath)) {
    errors.push({
      file: 'server.js',
      line: null,
      message: 'Không tìm thấy file server.js',
      snippet: '',
      formatted: 'server.js — Không tìm thấy file thực thi chính.',
    });
  } else {
    checkedCount += 1;
    const err = checkJsSyntax(fs.readFileSync(serverPath, 'utf8'), 'server.js', { isCommonJs: true });
    if (err) errors.push(err);
  }

  const libDir = path.join(baseDir, 'lib');
  if (fs.existsSync(libDir)) {
    const libFiles = fs
      .readdirSync(libDir)
      .filter((f) => f.endsWith('.js'))
      .sort();
    for (const fname of libFiles) {
      const full = path.join(libDir, fname);
      if (!fs.statSync(full).isFile()) continue;
      checkedCount += 1;
      const rel = `lib/${fname}`;
      const err = checkJsSyntax(fs.readFileSync(full, 'utf8'), rel, { isCommonJs: true });
      if (err) errors.push(err);
    }
  }

  const publicDir = path.join(baseDir, 'public');
  if (fs.existsSync(publicDir)) {
    const pubJsFiles = fs
      .readdirSync(publicDir)
      .filter((f) => f.endsWith('.js') && f !== 'marked.min.js')
      .sort();
    for (const fname of pubJsFiles) {
      const full = path.join(publicDir, fname);
      if (!fs.statSync(full).isFile()) continue;
      checkedCount += 1;
      const rel = `public/${fname}`;
      const err = checkJsSyntax(fs.readFileSync(full, 'utf8'), rel, { isCommonJs: false });
      if (err) errors.push(err);
    }
  }

  const manifestPath = path.join(baseDir, 'public', 'manifest.json');
  if (fs.existsSync(manifestPath)) {
    checkedCount += 1;
    try {
      JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch (err) {
      errors.push({
        file: 'public/manifest.json',
        line: null,
        message: err.message,
        snippet: '',
        formatted: `public/manifest.json — JSON không hợp lệ: ${err.message}`,
      });
    }
  }

  const indexPath = path.join(baseDir, 'public', 'index.html');
  if (!fs.existsSync(indexPath)) {
    errors.push({
      file: 'public/index.html',
      line: null,
      message: 'Không tìm thấy file giao diện public/index.html',
      snippet: '',
      formatted: 'public/index.html — Không tìm thấy file giao diện chính.',
    });
  } else {
    const html = fs.readFileSync(indexPath, 'utf8');
    const scriptRegex = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
    let match;
    let blockIdx = 0;
    while ((match = scriptRegex.exec(html)) !== null) {
      blockIdx += 1;
      checkedCount += 1;
      const beforeBlock = html.slice(0, match.index);
      const startLineInHtml = beforeBlock.split(/\r?\n/).length;
      const scriptCode = match[1];
      const err = checkJsSyntax(scriptCode, `public/index.html#script_${blockIdx}`, { isCommonJs: false });
      if (err) {
        const htmlLine = err.line !== null ? startLineInHtml + err.line - 1 : null;
        const loc = htmlLine !== null ? `public/index.html:${htmlLine}` : `public/index.html#script_${blockIdx}`;
        errors.push({
          file: 'public/index.html',
          line: htmlLine,
          message: err.message,
          snippet: err.snippet,
          formatted: err.snippet
            ? `${loc} — SyntaxError trong <script>: ${err.message}\n  > ${err.snippet}`
            : `${loc} — SyntaxError trong <script>: ${err.message}`,
        });
      }
    }
  }

  return {
    ok: errors.length === 0,
    checkedCount,
    errors,
    summary:
      errors.length === 0
        ? `Đã kiểm tra ${checkedCount} mục cú pháp an toàn.`
        : errors.map((e) => e.formatted).join('\n\n'),
  };
}

if (require.main === module) {
  const res = runPreflightSyntaxCheck();
  console.log(res.summary);
  if (!res.ok) process.exit(1);
}

// [CARBON-CHECK: P1-env] Cross-Platform Detector (Termux Android vs Desktop PC)
function detectRuntimeEnvironment(env = process.env) {
  const hasTermuxDir = fs.existsSync('/data/data/com.termux') || fs.existsSync('/system/build.prop');
  const hasTermuxEnv = Boolean(env.TERMUX_VERSION || env.ANDROID_ROOT || env.ANDROID_DATA || env.POCKET_AGY_FORCE_TERMUX === '1');
  const forcedDesktop = env.POCKET_AGY_FORCE_DESKTOP === '1';
  const isTermuxAndroid = !forcedDesktop && (hasTermuxDir || hasTermuxEnv);
  return { isTermuxAndroid, isDesktopPc: !isTermuxAndroid, platform: process.platform, arch: process.arch };
}
const RUNTIME_ENV = detectRuntimeEnvironment();

module.exports = {
  detectRuntimeEnvironment,
  IS_TERMUX_ANDROID: RUNTIME_ENV.isTermuxAndroid,
  IS_DESKTOP_PC: RUNTIME_ENV.isDesktopPc,
  checkJsSyntax,
  runPreflightSyntaxCheck,
};
