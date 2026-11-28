// Copyright (c) 2026 Jhinh2k8 (Pocket AGY). Non-Commercial Use Only.
'use strict';

const { spawn } = require('node:child_process');

/** Mã thoát đặc biệt: tiến trình server con xin supervisor bật lại bản mới. */
const RESTART_EXIT_CODE = 75;
const SUPERVISED_ENV_KEY = 'POCKET_AGY_SUPERVISED';
const FORCE_KILL_AFTER_MS = 6000;

function isSupervisedChild(env = process.env) {
  return env[SUPERVISED_ENV_KEY] === '1';
}

/**
 * Có nên chạy ở chế độ supervisor không?
 * - Bỏ qua nếu đang là tiến trình con được giám sát.
 * - Bỏ qua nếu đặt POCKET_AGY_NO_SUPERVISOR=1.
 */
function shouldRunSupervisor(env = process.env) {
  return !isSupervisedChild(env) && env.POCKET_AGY_NO_SUPERVISOR !== '1';
}

/**
 * Giữ tiến trình cha `node server.js` luôn sống để `proot --kill-on-exit` (lệnh ,web)
 * không dọn sạch cây tiến trình khi server tự restart.
 * Con thoát mã 75 -> bật lại; mọi mã khác -> supervisor thoát cùng mã.
 */
function runSupervisor(entryFile) {
  let child = null;
  let shuttingDown = false;
  let forceTimer = null;

  function launch() {
    child = spawn(process.execPath, [entryFile, ...process.argv.slice(2)], {
      cwd: process.cwd(),
      env: { ...process.env, [SUPERVISED_ENV_KEY]: '1' },
      stdio: 'inherit',
    });

    child.on('error', (err) => {
      console.error(`[Pocket AGY] Supervisor không chạy được server: ${err.message}`);
      process.exit(1);
    });

    child.on('exit', (code, signal) => {
      child = null;
      if (!shuttingDown && code === RESTART_EXIT_CODE) {
        console.log('[Pocket AGY] Supervisor: đang bật lại server...');
        setTimeout(launch, 200);
        return;
      }
      if (forceTimer) clearTimeout(forceTimer);
      process.exit(typeof code === 'number' ? code : signal ? 1 : 0);
    });
  }

  function forward(sig) {
    shuttingDown = true;
    if (!child) {
      process.exit(0);
      return;
    }
    try {
      child.kill(sig);
    } catch {
      // ignore
    }
    if (!forceTimer) {
      forceTimer = setTimeout(() => {
        try {
          if (child) child.kill('SIGKILL');
        } catch {
          // ignore
        }
        process.exit(1);
      }, FORCE_KILL_AFTER_MS);
      forceTimer.unref();
    }
  }

  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(sig, () => forward(sig));
  }

  launch();
}

module.exports = {
  RESTART_EXIT_CODE,
  SUPERVISED_ENV_KEY,
  isSupervisedChild,
  shouldRunSupervisor,
  runSupervisor,
};
