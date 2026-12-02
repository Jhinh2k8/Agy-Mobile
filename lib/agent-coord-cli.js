#!/usr/bin/env node
// Copyright (c) 2026 Jhinh2k8 (Pocket AGY). Non-Commercial Use Only.
'use strict';

/**
 * CLI siêu nhẹ (<25ms) để các Agent đang chạy song song giao tiếp trực tiếp với nhau:
 *   node lib/agent-coord-cli.js status [--tab <tabId>] [--cwd <dir>] [--json]
 *   node lib/agent-coord-cli.js sync   --tab <tabId> [--plan "..."] [--files "a.js,b.js"] [--msg "..."]
 *   node lib/agent-coord-cli.js send   --tab <tabId> [--to <peerTabId|*>] "<message>"
 *   node lib/agent-coord-cli.js wait   --tab <tabId> [--since <seq>] [--timeout-ms 4000]
 */

const { requestLocalJson } = require('./termux-bridge');

function parseArgs(argv) {
  const subcmd = (argv[2] || 'status').trim().toLowerCase();
  const opts = {
    subcmd,
    tabId: process.env.POCKET_AGY_TAB_ID || '',
    turnId: process.env.POCKET_AGY_TURN_ID || '',
    cwd: process.cwd(),
    plan: '',
    files: [],
    to: '*',
    msg: '',
    since: 0,
    timeoutMs: 4000,
    goal: '',
    tasksJson: '',
    json: false,
  };

  const positional = [];
  for (let i = 3; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--tab' && argv[i + 1]) {
      opts.tabId = argv[++i].trim();
    } else if (a === '--turn' && argv[i + 1]) {
      opts.turnId = argv[++i].trim();
    } else if (a === '--cwd' && argv[i + 1]) {
      opts.cwd = argv[++i].trim();
    } else if (a === '--plan' && argv[i + 1]) {
      opts.plan = argv[++i];
    } else if (a === '--files' && argv[i + 1]) {
      opts.files = argv[++i]
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (a === '--to' && argv[i + 1]) {
      opts.to = argv[++i].trim();
    } else if ((a === '--msg' || a === '--message') && argv[i + 1]) {
      opts.msg = argv[++i];
    } else if (a === '--since' && argv[i + 1]) {
      opts.since = Number(argv[++i]) || 0;
    } else if (a === '--timeout-ms' && argv[i + 1]) {
      opts.timeoutMs = Number(argv[++i]) || 4000;
    } else if (a === '--goal' && argv[i + 1]) {
      opts.goal = argv[++i];
    } else if (a === '--tasks-json' && argv[i + 1]) {
      opts.tasksJson = argv[++i];
    } else if (a === '--json') {
      opts.json = true;
    } else {
      positional.push(a);
    }
  }

  if (!opts.msg && positional.length > 0) {
    opts.msg = positional.join(' ').trim();
  }
  return opts;
}

function resolveCoordEndpoint() {
  const rawUrl = process.env.POCKET_AGY_COORD_URL || '';
  if (rawUrl) {
    try {
      const u = new URL(rawUrl);
      return {
        host: u.hostname || '127.0.0.1',
        port: Number(u.port) || 3000,
        basePath: u.pathname.replace(/\/+$/, '') || '/api/coord',
      };
    } catch {
      // fallback below
    }
  }
  return {
    host: process.env.HOST || '127.0.0.1',
    port: Number(process.env.PORT) || 3000,
    basePath: '/api/coord',
  };
}

function printHumanSnapshot(snap) {
  if (!snap || !snap.ok) {
    console.log('[AgentCoord] Không lấy được trạng thái điều phối.');
    return;
  }

  const peers = Array.isArray(snap.activePeers) ? snap.activePeers : [];
  const recents = Array.isArray(snap.recentPeers) ? snap.recentPeers : [];
  const conflicts = Array.isArray(snap.conflicts) ? snap.conflicts : [];
  const unread = Array.isArray(snap.unreadMessages) ? snap.unreadMessages : [];

  if (peers.length === 0 && recents.length === 0 && conflicts.length === 0 && unread.length === 0) {
    console.log(`[AgentCoord] Hiện KHÔNG có agent nào khác đang sửa song song trên ${snap.cwd} (seq=${snap.latestSeq || 0}).`);
    return;
  }

  console.log(`[AgentCoord] Workspace: ${snap.cwd} | seq=${snap.latestSeq || 0}`);
  if (peers.length > 0) {
    console.log(`🤝 Đang chạy song song (${peers.length}):`);
    for (const p of peers) {
      const touched = [...new Set([...(p.claimedFiles || []), ...(p.editedFiles || [])])];
      console.log(
        `  - ${p.agentLabel} [tab=${p.tabId}]: "${p.promptSummary}"` +
          (p.planNote ? `\n    Kế hoạch: ${p.planNote}` : '') +
          (touched.length ? `\n    File đang giữ/sửa: ${touched.join(', ')}` : '')
      );
    }
  }

  if (recents.length > 0) {
    console.log(`🕒 Vừa hoàn tất trong 2 phút qua (${recents.length}):`);
    for (const r of recents) {
      const edited = r.editedFiles || [];
      console.log(
        `  - ${r.agentLabel} [tab=${r.tabId}] đã sửa: ${edited.join(', ') || '(không ghi file)'}` +
          (r.planNote ? ` | Ghi chú: ${r.planNote}` : '')
      );
    }
  }

  if (conflicts.length > 0) {
    console.log(`⚠️ CẢNH BÁO XUNG ĐỘT / LIÊN KẾT FILE (${conflicts.length}):`);
    for (const c of conflicts) {
      console.log(`  ! [${c.kind}] "${c.file}" với ${c.peerAgent} (tab=${c.peerTabId}) — Hãy read_file lại và thống nhất trước khi sửa!`);
    }
  }

  if (unread.length > 0) {
    console.log(`📨 Tin nhắn mới từ Peer (${unread.length}):`);
    for (const m of unread) {
      console.log(`  • [#${m.seq}] ${m.fromAgent} (tab=${m.fromTabId}) -> ${m.toTabId}: ${m.text}`);
    }
  }
}

async function main() {
  const opts = parseArgs(process.argv);
  const ep = resolveCoordEndpoint();
  const orchBasePath = ep.basePath.replace(/\/coord\/?$/, '/orchestrator');

  if (opts.subcmd === 'dispatch') {
    let tasks = [];
    if (opts.tasksJson) {
      try {
        tasks = JSON.parse(opts.tasksJson);
      } catch (e) {
        throw new Error(`Invalid --tasks-json: ${e.message}`);
      }
    }
    const res = await requestLocalJson(
      'POST',
      `${orchBasePath}/dispatch`,
      { goal: opts.goal, cwd: opts.cwd, tasks },
      { host: ep.host, port: ep.port, timeoutMs: 25000 }
    );
    if (!res.data || !res.data.ok) {
      const errText = (res.data && res.data.error) || `HTTP ${res.status}`;
      process.stderr.write(`[Orchestrator] Dispatch thất bại: ${errText}\n`);
      process.exitCode = 1;
    }
    if (opts.json) {
      process.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    } else if (res.data && res.data.ok) {
      const r = res.data.run;
      console.log(r ? `[Orchestrator] Dispatched ${r.id} (${r.status}) — ${(r.tasks || []).length} tasks` : JSON.stringify(res.data));
    }
    return;
  }

  if (opts.subcmd === 'runs') {
    const qs = new URLSearchParams({ cwd: opts.cwd });
    const res = await requestLocalJson(
      'GET',
      `${orchBasePath}/state?${qs.toString()}`,
      null,
      { host: ep.host, port: ep.port, timeoutMs: 8000 }
    );
    if (opts.json) {
      process.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    } else {
      const runs = (res.data && res.data.runs) || [];
      console.log(`[Orchestrator] ${runs.length} runs on ${opts.cwd}`);
      for (const r of runs.slice(0, 10)) {
        const taskList = Array.isArray(r.tasks) ? r.tasks : [];
        const counts = { running: 0, queued: 0, done: 0, error: 0 };
        for (const t of taskList) {
          if (t.status === 'running') counts.running += 1;
          else if (t.status === 'queued') counts.queued += 1;
          else if (t.status === 'done') counts.done += 1;
          else if (t.status === 'error' || t.status === 'interrupted') counts.error += 1;
        }
        const summary = `running:${counts.running} queued:${counts.queued} done:${counts.done} error:${counts.error}`;
        console.log(`  - ${r.id} [${r.status}] "${r.goal}" (${taskList.length} tasks: ${summary})`);
      }
    }
    return;
  }

  if (opts.subcmd === 'sync' || opts.subcmd === 'claim' || opts.subcmd === 'send') {
    const res = await requestLocalJson(
      'POST',
      `${ep.basePath}/sync`,
      {
        tabId: opts.tabId,
        turnId: opts.turnId,
        cwd: opts.cwd,
        plan: opts.plan,
        files: opts.files,
        message: opts.msg,
        toTabId: opts.to,
        kind: opts.subcmd === 'send' ? 'message' : 'sync',
      },
      { host: ep.host, port: ep.port, timeoutMs: 8000 }
    );
    if (opts.json) {
      process.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    } else {
      printHumanSnapshot(res.data);
    }
    return;
  }

  if (opts.subcmd === 'wait') {
    const qs = new URLSearchParams({
      tabId: opts.tabId,
      turnId: opts.turnId,
      cwd: opts.cwd,
      since: String(opts.since || 0),
      timeoutMs: String(opts.timeoutMs || 4000),
    });
    const res = await requestLocalJson(
      'GET',
      `${ep.basePath}/wait?${qs.toString()}`,
      null,
      { host: ep.host, port: ep.port, timeoutMs: Math.min(20000, (opts.timeoutMs || 4000) + 3000) }
    );
    if (opts.json) {
      process.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    } else {
      printHumanSnapshot(res.data);
    }
    return;
  }

  // Mặc định: status / check / inbox
  const qs = new URLSearchParams({
    tabId: opts.tabId,
    turnId: opts.turnId,
    cwd: opts.cwd,
    markRead: '1',
  });
  const res = await requestLocalJson(
    'GET',
    `${ep.basePath}/status?${qs.toString()}`,
    null,
    { host: ep.host, port: ep.port, timeoutMs: 6000 }
  );
  if (opts.json) {
    process.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
  } else {
    printHumanSnapshot(res.data);
  }
}

main().catch((err) => {
  process.stderr.write(`[AgentCoord] Không kết nối được máy chủ điều phối: ${err.message}\n`);
  process.exitCode = 0; // Không chặn luồng làm việc nếu chạy độc lập ngoài server
});
