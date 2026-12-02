// Copyright (c) 2026 Jhinh2k8 (Pocket AGY). Non-Commercial Use Only.
'use strict';

(function (global) {
  global.__POCKET_AGY_MODULES = global.__POCKET_AGY_MODULES || {};

  global.__POCKET_AGY_MODULES.createV125Manager = function createV125Manager(ctx) {
    const { els, showToast, formatBytes, formatRelativeTime } = ctx || {};

    let activeSettingsTab = 'quota';
    let reposLoadedOnce = false;
    let isLoadingRepos = false;

    function el(tag, className, text) {
      const node = document.createElement(tag);
      if (className) node.className = className;
      if (text !== undefined && text !== null) node.textContent = String(text);
      return node;
    }

    function fmtSize(bytes) {
      if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '0 B';
      if (typeof formatBytes === 'function') return formatBytes(bytes);
      if (bytes < 1024) return `${bytes} B`;
      if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
      return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
    }

    function fmtTime(ts) {
      if (!ts) return '';
      if (typeof formatRelativeTime === 'function') return formatRelativeTime(ts);
      try {
        return new Date(ts).toLocaleString();
      } catch {
        return String(ts);
      }
    }

    async function fetchJson(url, options) {
      const res = await fetch(url, Object.assign({ cache: 'no-store' }, options || {}));
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg = (data && data.error) || `HTTP ${res.status}`;
        const err = new Error(msg);
        err.status = res.status;
        err.data = data;
        throw err;
      }
      return data;
    }

    function switchSettingsTab(tabKey) {
      const valid = ['quota', 'repos', 'system', 'ui'];
      const target = valid.includes(tabKey) ? tabKey : 'quota';
      activeSettingsTab = target;

      if (els.settingsTabsBar) {
        const btns = els.settingsTabsBar.querySelectorAll('[data-settingstab]');
        btns.forEach((btn) => {
          btn.classList.toggle('active', btn.getAttribute('data-settingstab') === target);
        });
      }

      const paneMap = {
        quota: els.settingsPaneQuota,
        repos: els.settingsPaneRepos,
        system: els.settingsPaneSystem,
        ui: els.settingsPaneUi,
      };
      Object.keys(paneMap).forEach((key) => {
        const pane = paneMap[key];
        if (pane) pane.classList.toggle('active', key === target);
      });

      if (target === 'repos' && !reposLoadedOnce) {
        loadAllReposData();
      }
    }

    // ===== 1. REPOS, PLUGINS & BINARIES =====
    function renderEnvironment(data) {
      if (!data) return;
      const summary = data.summary || {};
      if (els.v125ReposSummary) {
        els.v125ReposSummary.textContent =
          `Plugins: ${summary.activePlugins || 0}/${summary.totalPlugins || 0} bật | Repos: ${summary.totalRepos || 0} | Binaries: ${summary.totalBinaries || 0}`;
      }

      // Plugins
      if (els.v125PluginsList) {
        els.v125PluginsList.replaceChildren();
        const plugins = Array.isArray(data.plugins) ? data.plugins : [];
        if (plugins.length === 0) {
          els.v125PluginsList.appendChild(el('div', 'v125-empty', 'Chưa có plugin nào trong thư mục plugins.'));
        } else {
          plugins.forEach((p) => {
            const card = el('div', 'v125-card');
            const head = el('div', 'v125-card-head');
            const title = el('div', 'v125-card-title', `${p.enabled ? '🟢' : '⚪'} ${p.name}${p.version ? ` (v${p.version})` : ''}`);
            const actions = el('div', 'v125-card-actions');

            const toggleBtn = el('button', `btn-xs ${p.enabled ? '' : 'primary'}`, p.enabled ? 'Tắt' : 'Bật');
            toggleBtn.type = 'button';
            toggleBtn.addEventListener('click', () => handleTogglePlugin(p.name, !p.enabled, toggleBtn));

            const rmBtn = el('button', 'btn-xs danger', 'Xóa');
            rmBtn.type = 'button';
            rmBtn.addEventListener('click', () => handleRemoveItem('plugin', p.name, p.path, rmBtn));

            actions.append(toggleBtn, rmBtn);
            head.append(title, actions);

            const meta = el(
              'div',
              'v125-card-meta',
              `Rules: ${p.rulesCount || 0} · MCP: ${p.mcpCount || 0} · Hooks: ${p.hooksCount || 0} · ${fmtSize(p.sizeBytes)}`
            );
            const pathLine = el('div', 'v125-card-path', p.path || '');
            card.append(head, meta, pathLine);
            els.v125PluginsList.appendChild(card);
          });
        }
      }

      // Git Repos
      if (els.v125GitReposList) {
        els.v125GitReposList.replaceChildren();
        const repos = Array.isArray(data.repos) ? data.repos : [];
        if (repos.length === 0) {
          els.v125GitReposList.appendChild(el('div', 'v125-empty', 'Không phát hiện Git repo nào.'));
        } else {
          repos.forEach((r) => {
            const card = el('div', 'v125-card');
            const head = el('div', 'v125-card-head');
            const title = el(
              'div',
              'v125-card-title',
              `${r.isProtected ? '🛡️ ' : '📁 '}${r.name}${r.branch ? ` [${r.branch}]` : ''}`
            );
            const actions = el('div', 'v125-card-actions');

            const pullBtn = el('button', 'btn-xs', '⬇ Pull');
            pullBtn.type = 'button';
            if (r.dirtyCount > 0) {
              pullBtn.disabled = true;
              pullBtn.title = `Có ${r.dirtyCount} thay đổi chưa commit`;
            }
            pullBtn.addEventListener('click', () => handleUpdateRepo(r.name, r.path, pullBtn));

            actions.appendChild(pullBtn);
            if (!r.isProtected) {
              const rmBtn = el('button', 'btn-xs danger', 'Xóa');
              rmBtn.type = 'button';
              rmBtn.addEventListener('click', () => handleRemoveItem('repo', r.name, r.path, rmBtn));
              actions.appendChild(rmBtn);
            }
            head.append(title, actions);

            const meta = el(
              'div',
              'v125-card-meta',
              `Dirty: ${r.dirtyCount || 0} · ${fmtSize(r.sizeBytes)}${r.isProtected ? ' · Được bảo vệ' : ''}`
            );
            const pathLine = el('div', 'v125-card-path', r.path || '');
            card.append(head, meta, pathLine);
            els.v125GitReposList.appendChild(card);
          });
        }
      }

      // Binaries
      if (els.v125BinariesList) {
        els.v125BinariesList.replaceChildren();
        const bins = Array.isArray(data.binaries) ? data.binaries : [];
        if (bins.length === 0) {
          els.v125BinariesList.appendChild(el('div', 'v125-empty', 'Không có binary nào được theo dõi.'));
        } else {
          bins.forEach((b) => {
            const row = el('div', 'v125-card v125-card-compact');
            const status = el('span', b.exists ? 'v125-badge-usable' : 'v125-badge-caution', b.exists ? '✅ Có sẵn' : '⚠️ Thiếu');
            const name = el('strong', '', ` ${b.name} `);
            const p = el('span', 'v125-card-path', b.path || '');
            row.append(status, name, p);
            els.v125BinariesList.appendChild(row);
          });
        }
      }
    }

    async function handleTogglePlugin(name, enabled, btn) {
      if (btn) btn.disabled = true;
      try {
        const res = await fetchJson('/api/repos/toggle', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name, enabled }),
        });
        if (res.environment) renderEnvironment(res.environment);
        else await loadEnvironment();
        await loadHistory();
        await loadBenchmarksOverview();
        if (showToast) showToast(`${enabled ? '✅ Đã bật' : '⚪ Đã tắt'} plugin ${name}`);
      } catch (err) {
        if (showToast) showToast(`Lỗi toggle plugin: ${err.message}`);
      } finally {
        if (btn) btn.disabled = false;
      }
    }

    async function handleUpdateRepo(name, targetPath, btn) {
      if (btn) {
        btn.disabled = true;
        btn.textContent = '⏳...';
      }
      try {
        await fetchJson('/api/repos/update', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name, path: targetPath }),
        });
        await loadEnvironment();
        await loadHistory();
        if (showToast) showToast(`✅ Đã git pull ${name}`);
      } catch (err) {
        if (showToast) showToast(`Lỗi pull ${name}: ${err.message}`);
      } finally {
        if (btn) {
          btn.disabled = false;
          btn.textContent = '⬇ Pull';
        }
      }
    }

    async function handleRemoveItem(type, name, targetPath, btn) {
      const ok = window.confirm(`Bạn có chắc muốn xóa ${type} "${name}"?\n(${targetPath})`);
      if (!ok) return;
      const reason = window.prompt('Lý do xóa (tùy chọn):', '') || '';
      if (btn) btn.disabled = true;
      try {
        await fetchJson('/api/repos/remove', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type, name, path: targetPath, reason }),
        });
        await loadEnvironment();
        await loadHistory();
        if (showToast) showToast(`🗑️ Đã xóa ${type} ${name}`);
      } catch (err) {
        if (showToast) showToast(`Không thể xóa: ${err.message}`);
      } finally {
        if (btn) btn.disabled = false;
      }
    }

    // ===== 2. HISTORY & REINSTALL =====
    function renderHistory(data) {
      if (!els.v125HistoryList) return;
      els.v125HistoryList.replaceChildren();
      const entries = (data && Array.isArray(data.entries)) ? data.entries : [];
      if (entries.length === 0) {
        els.v125HistoryList.appendChild(el('div', 'v125-empty', 'Chưa có lịch sử thao tác nào.'));
        return;
      }

      entries.forEach((entry) => {
        const card = el('div', 'v125-card');
        const head = el('div', 'v125-card-head');
        const label = `${entry.action || 'event'} · ${entry.type || ''} ${entry.name || ''}`.trim();
        const title = el('div', 'v125-card-title', label);
        head.appendChild(title);

        if (entry.action === 'remove' && entry.id) {
          const reinstallBtn = el('button', 'btn-xs primary', '♻️ Cài lại');
          reinstallBtn.type = 'button';
          reinstallBtn.addEventListener('click', () => handleReinstall(entry, reinstallBtn));
          head.appendChild(reinstallBtn);
        }

        const timeStr = fmtTime(entry.ts || entry.timestamp);
        const meta = el(
          'div',
          'v125-card-meta',
          `${timeStr}${entry.reason ? ` · Lý do: ${entry.reason}` : ''}`
        );
        card.append(head, meta);
        if (entry.path) {
          card.appendChild(el('div', 'v125-card-path', entry.path));
        }
        els.v125HistoryList.appendChild(card);
      });
    }

    async function handleReinstall(entry, btn) {
      const ok = window.confirm(
        `Xác nhận cài lại "${entry.name}" từ lịch sử?\nHệ thống sẽ kiểm tra tương thích trước khi cài đặt.`
      );
      if (!ok) return;
      if (btn) {
        btn.disabled = true;
        btn.textContent = '⏳...';
      }
      try {
        await fetchJson('/api/repos/reinstall', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ historyId: entry.id, confirm: true }),
        });
        await loadEnvironment();
        await loadHistory();
        if (showToast) showToast(`✅ Đã cài lại ${entry.name}`);
      } catch (err) {
        if (showToast) showToast(`Không thể cài lại: ${err.message}`);
      } finally {
        if (btn) {
          btn.disabled = false;
          btn.textContent = '♻️ Cài lại';
        }
      }
    }

    // ===== 3. MARKETPLACE & COMPATIBILITY FILTER =====
    function renderMarketplace(data) {
      if (!els.v125MarketList) return;
      els.v125MarketList.replaceChildren();
      if (els.v125MarketStatusNote) {
        if (data && data.rateLimited) {
          els.v125MarketStatusNote.textContent = '⚠️ GitHub API bị giới hạn tốc độ — đang hiển thị Catalog nội bộ.';
        } else {
          const count = (data && Array.isArray(data.items)) ? data.items.length : 0;
          els.v125MarketStatusNote.textContent = `Hiển thị ${count} mục (chỉ kiểm tra & gợi ý lệnh, không tự động cài).`;
        }
      }

      const items = (data && Array.isArray(data.items)) ? data.items : [];
      if (items.length === 0) {
        els.v125MarketList.appendChild(el('div', 'v125-empty', 'Không tìm thấy repo/plugin phù hợp.'));
        return;
      }

      items.forEach((item) => {
        const compat = item.compatibility || {};
        const status = compat.status || (compat.blocked ? 'blocked' : 'usable');
        const card = el('div', 'v125-card');
        const head = el('div', 'v125-card-head');
        const title = el('div', 'v125-card-title', item.name || item.fullName || 'Unknown');

        let badgeClass = 'v125-badge-usable';
        let badgeText = '✅ Khả dụng';
        if (status === 'blocked' || compat.blocked === true) {
          badgeClass = 'v125-badge-blocked';
          badgeText = '🚫 Đã chặn';
        } else if (status === 'caution') {
          badgeClass = 'v125-badge-caution';
          badgeText = '⚠️ Cần lưu ý';
        }
        const badge = el('span', badgeClass, badgeText);
        head.append(title, badge);
        card.appendChild(head);

        if (item.description) {
          card.appendChild(el('div', 'v125-card-meta', item.description));
        }

        const reasons = Array.isArray(compat.reasons) ? compat.reasons : [];
        if (reasons.length > 0) {
          card.appendChild(el('div', 'v125-card-meta', `Lý do: ${reasons.join('; ')}`));
        }

        // Blocked items MUST NOT show any install button or install hint
        if (!compat.blocked && status !== 'blocked' && compat.installHint) {
          const hint = el('div', 'v125-card-path', `Lệnh gợi ý: ${compat.installHint}`);
          card.appendChild(hint);
        }

        els.v125MarketList.appendChild(card);
      });
    }

    async function handleMarketplaceSearch() {
      const q = els.v125MarketSearchInput ? els.v125MarketSearchInput.value.trim() : '';
      const includeGh = els.v125MarketGithubToggle ? (els.v125MarketGithubToggle.checked ? '1' : '0') : '1';
      if (els.v125MarketSearchBtn) els.v125MarketSearchBtn.disabled = true;
      try {
        const url = q
          ? `/api/marketplace/search?q=${encodeURIComponent(q)}&github=${includeGh}`
          : '/api/marketplace';
        const data = await fetchJson(url);
        renderMarketplace(data);
      } catch (err) {
        if (showToast) showToast(`Lỗi tìm kiếm Marketplace: ${err.message}`);
      } finally {
        if (els.v125MarketSearchBtn) els.v125MarketSearchBtn.disabled = false;
      }
    }

    // ===== 4. BENCHMARK & A/B CHECK =====
    function renderBenchmarksOverview(data) {
      if (!data) return;
      if (els.v125BenchPluginSelect) {
        const prev = els.v125BenchPluginSelect.value;
        els.v125BenchPluginSelect.replaceChildren();
        const allOpt = el('option', '', '-- Tất cả / Theo mốc --');
        allOpt.value = '';
        els.v125BenchPluginSelect.appendChild(allOpt);
        const plugins = Array.isArray(data.enabledPlugins) ? data.enabledPlugins : [];
        plugins.forEach((name) => {
          const opt = el('option', '', name);
          opt.value = name;
          els.v125BenchPluginSelect.appendChild(opt);
        });
        if (prev) els.v125BenchPluginSelect.value = prev;
      }

      if (els.v125BenchSnapshotsList) {
        els.v125BenchSnapshotsList.replaceChildren();
        const snaps = Array.isArray(data.snapshots) ? data.snapshots : [];
        if (snaps.length === 0) {
          els.v125BenchSnapshotsList.appendChild(el('div', 'v125-empty', 'Chưa có mốc snapshot hiệu năng nào.'));
        } else {
          snaps.slice(0, 10).forEach((s) => {
            const row = el('div', 'v125-card v125-card-compact');
            const title = el('div', 'v125-card-title', `📸 ${s.label || 'Snapshot'}${s.target ? ` (${s.target})` : ''}`);
            const meta = el('div', 'v125-card-meta', fmtTime(s.ts || s.timestamp));
            row.append(title, meta);
            els.v125BenchSnapshotsList.appendChild(row);
          });
        }
      }
    }

    function fmtDelta(val, lowerIsBetter) {
      if (val === null || val === undefined || !Number.isFinite(val)) return { text: '--', cls: '' };
      const sign = val > 0 ? '+' : '';
      const text = `${sign}${val.toFixed(1)}%`;
      const isGood = lowerIsBetter ? val < 0 : val > 0;
      const isBad = lowerIsBetter ? val > 0 : val < 0;
      return { text, cls: isGood ? 'v125-delta-good' : (isBad ? 'v125-delta-bad' : '') };
    }

    function renderBenchmarkComparison(data) {
      if (!els.v125BenchResultBox || !data) return;
      els.v125BenchResultBox.replaceChildren();

      if (data.lowSampleWarning) {
        els.v125BenchResultBox.appendChild(
          el('div', 'v125-badge-caution', '⚠️ Số mẫu còn ít (< 3 lượt), kết quả chỉ mang tính tham khảo.')
        );
      }

      const b = data.before || {};
      const a = data.after || {};
      const d = data.deltaPct || {};

      const grid = el('div', 'v125-bench-grid');
      const headers = ['Chỉ số', `Trước (${b.sampleCount || 0})`, `Sau (${a.sampleCount || 0})`, 'Delta %'];
      headers.forEach((h) => grid.appendChild(el('div', 'v125-bench-hdr', h)));

      const rows = [
        ['Thời gian TB', `${Math.round(b.avgElapsedMs || 0)} ms`, `${Math.round(a.avgElapsedMs || 0)} ms`, fmtDelta(d.elapsedMs, true)],
        ['Input Tokens', `${Math.round(b.avgInputTokens || 0)}`, `${Math.round(a.avgInputTokens || 0)}`, fmtDelta(d.inputTokens, true)],
        ['Output Tokens', `${Math.round(b.avgOutputTokens || 0)}`, `${Math.round(a.avgOutputTokens || 0)}`, fmtDelta(d.outputTokens, true)],
        ['Cache Hit %', `${(b.cacheHitPct || 0).toFixed(1)}%`, `${(a.cacheHitPct || 0).toFixed(1)}%`, fmtDelta(d.cacheHitPct, false)],
        ['Số Tool TB', `${(b.avgToolCount || 0).toFixed(1)}`, `${(a.avgToolCount || 0).toFixed(1)}`, fmtDelta(d.toolCount, true)],
      ];

      rows.forEach(([label, v1, v2, delta]) => {
        grid.appendChild(el('div', 'v125-bench-cell', label));
        grid.appendChild(el('div', 'v125-bench-cell', v1));
        grid.appendChild(el('div', 'v125-bench-cell', v2));
        grid.appendChild(el('div', `v125-bench-cell ${delta.cls}`, delta.text));
      });

      els.v125BenchResultBox.appendChild(grid);
    }

    async function handleBenchCompare() {
      const plugin = els.v125BenchPluginSelect ? els.v125BenchPluginSelect.value : '';
      if (els.v125BenchCompareBtn) els.v125BenchCompareBtn.disabled = true;
      try {
        const data = await fetchJson(`/api/benchmarks/compare?plugin=${encodeURIComponent(plugin)}`);
        renderBenchmarkComparison(data);
      } catch (err) {
        if (showToast) showToast(`Lỗi so sánh hiệu năng: ${err.message}`);
      } finally {
        if (els.v125BenchCompareBtn) els.v125BenchCompareBtn.disabled = false;
      }
    }

    async function handleBenchSnapshot() {
      const target = els.v125BenchPluginSelect ? els.v125BenchPluginSelect.value : '';
      const label = window.prompt('Tên mốc hiệu năng (VD: Trước khi bật plugin X):', 'Manual Snapshot');
      if (label === null) return;
      if (els.v125BenchSnapshotBtn) els.v125BenchSnapshotBtn.disabled = true;
      try {
        await fetchJson('/api/benchmarks/snapshot', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ label: label.trim() || 'Snapshot', target }),
        });
        await loadBenchmarksOverview();
        if (showToast) showToast('📸 Đã lưu mốc hiệu năng');
      } catch (err) {
        if (showToast) showToast(`Lỗi lưu snapshot: ${err.message}`);
      } finally {
        if (els.v125BenchSnapshotBtn) els.v125BenchSnapshotBtn.disabled = false;
      }
    }

    async function handleBenchAbCheck() {
      const pluginName = els.v125BenchPluginSelect ? els.v125BenchPluginSelect.value : '';
      if (!pluginName) {
        if (showToast) showToast('Hãy chọn 1 plugin cụ thể để chạy A/B Check');
        return;
      }
      if (els.v125BenchAbBtn) {
        els.v125BenchAbBtn.disabled = true;
        els.v125BenchAbBtn.textContent = '⏳ Đang đo...';
      }
      try {
        const data = await fetchJson('/api/benchmarks/ab', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pluginName }),
        });
        if (els.v125BenchResultBox) {
          els.v125BenchResultBox.replaceChildren();
          const deltaStr = data.deltaPct !== null && data.deltaPct !== undefined ? `${data.deltaPct}%` : '--';
          els.v125BenchResultBox.appendChild(
            el(
              'div',
              'v125-card',
              `⚖️ A/B Check (${data.pluginName}): Trước ${data.beforeMs}ms → Sau ${data.afterMs}ms (Delta: ${deltaStr}) · Đã khôi phục trạng thái gốc.`
            )
          );
        }
        if (showToast) showToast(`✅ Hoàn tất A/B Check cho ${pluginName}`);
      } catch (err) {
        if (showToast) showToast(`A/B Check thất bại: ${err.message}`);
      } finally {
        if (els.v125BenchAbBtn) {
          els.v125BenchAbBtn.disabled = false;
          els.v125BenchAbBtn.textContent = '⚖️ A/B Check';
        }
      }
    }

    // ===== 5. SYSTEM CLEANUP =====
    async function handleSystemCleanup() {
      if (els.v125SystemCleanupBtn) {
        els.v125SystemCleanupBtn.disabled = true;
        els.v125SystemCleanupBtn.textContent = '⏳ Đang dọn...';
      }
      try {
        const data = await fetchJson('/api/system/cleanup', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ maxAgeDays: 7 }),
        });
        const details = data.details || {};
        const msg = `✅ Đã dọn ${data.removedCount || 0} mục (${fmtSize(data.freedBytes || 0)}) · tmp:${details.tmpFilesRemoved || 0}, spills:${details.spillsRemoved || 0}, attach:${details.attachmentsRemoved || 0}`;
        if (els.v125SystemCleanupStatus) els.v125SystemCleanupStatus.textContent = msg;
        if (showToast) showToast(msg);
      } catch (err) {
        if (els.v125SystemCleanupStatus) els.v125SystemCleanupStatus.textContent = `❌ Lỗi dọn rác: ${err.message}`;
        if (showToast) showToast(`Lỗi dọn rác: ${err.message}`);
      } finally {
        if (els.v125SystemCleanupBtn) {
          els.v125SystemCleanupBtn.disabled = false;
          els.v125SystemCleanupBtn.textContent = '🧹 Dọn rác hệ thống';
        }
      }
    }

    // ===== LOADERS =====
    async function loadEnvironment() {
      const data = await fetchJson('/api/repos');
      renderEnvironment(data);
    }

    async function loadHistory() {
      const data = await fetchJson('/api/repos/history?limit=30');
      renderHistory(data);
    }

    async function loadMarketplaceCatalog() {
      const data = await fetchJson('/api/marketplace');
      renderMarketplace(data);
    }

    async function loadBenchmarksOverview() {
      const data = await fetchJson('/api/benchmarks');
      renderBenchmarksOverview(data);
    }

    async function loadAllReposData() {
      if (isLoadingRepos) return;
      isLoadingRepos = true;
      if (els.v125ReposRefreshBtn) els.v125ReposRefreshBtn.disabled = true;
      try {
        await Promise.all([
          loadEnvironment(),
          loadHistory(),
          loadMarketplaceCatalog(),
          loadBenchmarksOverview(),
        ]);
        reposLoadedOnce = true;
      } catch (err) {
        if (showToast) showToast(`Lỗi tải dữ liệu Repo/Hiệu năng: ${err.message}`);
      } finally {
        isLoadingRepos = false;
        if (els.v125ReposRefreshBtn) els.v125ReposRefreshBtn.disabled = false;
      }
    }

    // ===== EVENT BINDINGS =====
    if (els.settingsTabsBar) {
      els.settingsTabsBar.addEventListener('click', (e) => {
        const btn = e.target && e.target.closest ? e.target.closest('[data-settingstab]') : null;
        if (!btn) return;
        switchSettingsTab(btn.getAttribute('data-settingstab'));
      });
    }
    if (els.v125ReposRefreshBtn) els.v125ReposRefreshBtn.addEventListener('click', () => loadAllReposData());
    if (els.v125MarketSearchBtn) els.v125MarketSearchBtn.addEventListener('click', () => handleMarketplaceSearch());
    if (els.v125MarketSearchInput) {
      els.v125MarketSearchInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          handleMarketplaceSearch();
        }
      });
    }
    if (els.v125BenchCompareBtn) els.v125BenchCompareBtn.addEventListener('click', () => handleBenchCompare());
    if (els.v125BenchSnapshotBtn) els.v125BenchSnapshotBtn.addEventListener('click', () => handleBenchSnapshot());
    if (els.v125BenchAbBtn) els.v125BenchAbBtn.addEventListener('click', () => handleBenchAbCheck());
    if (els.v125SystemCleanupBtn) els.v125SystemCleanupBtn.addEventListener('click', () => handleSystemCleanup());

    return {
      switchSettingsTab,
      loadAllReposData,
      getActiveSettingsTab: () => activeSettingsTab,
    };
  };
})(window);
