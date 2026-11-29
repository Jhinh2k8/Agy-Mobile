'use strict';

module.exports = function createModelsSubagentsHandlers(ctx) {
  const {
    fs, path, crypto, spawn, freeTgpt,
    getModelTier, tierLabel, isTestMockMode,
    VALID_MODES, VALID_EFFORTS, isSafeId, validateModelId,
    resolveModelAndThinking, stripAnsi, terminateChildProcess,
    DATA_DIR, CHAT_SANDBOX_DIR, AGY_BIN_PATH, LOCAL_BIN_DIR,
    sendJson, readJsonBody, resolveAgyBin, buildChildEnv,
    execRegistry, tabsStore, subagentsStore, agyRunner, uiManager,
    ensureChatSandboxDir, resolveSubagentExecutionProfile,
    stopSingleTurn, stopBtwJobsMatching,
  } = ctx;

  let modelsCache = null;
  let modelsInFlight = null;

  function getAvailableModelsSnapshot() {
    return subagentsStore.mergeModelsWithCustom(modelsCache || []);
  }

function fetchModelsFromCli() {
  if (modelsInFlight) return modelsInFlight;

  modelsInFlight = new Promise((resolve, reject) => {
    const child = spawn(resolveAgyBin(), ['models'], {
      env: buildChildEnv(),
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const timeout = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {}
    }, 25000);
    timeout.unref();

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });

    child.on('error', (err) => {
      clearTimeout(timeout);
      modelsInFlight = null;
      reject(err);
    });

    child.on('close', (code) => {
      clearTimeout(timeout);
      modelsInFlight = null;

      if (timedOut) {
        reject(new Error('Quá thời gian chờ khi lấy danh sách model từ agy.'));
        return;
      }

      if (code !== 0 && !stdout.trim()) {
        const cleanErr = stripAnsi(stderr).trim();
        reject(new Error(cleanErr || `Lệnh agy models thoát với mã ${code}.`));
        return;
      }

      const parsedModels = [{ id: 'Auto', label: 'Auto (Mặc định)' }];
      const seen = new Set(['Auto']);

      for (const rawLine of stdout.split('\n')) {
        const withoutAnsi = stripAnsi(rawLine);
        const lastSegment = withoutAnsi.includes('\r')
          ? withoutAnsi.split('\r').pop()
          : withoutAnsi;
        const line = lastSegment.trim();

        if (!line) continue;
        if (/^fetching available models/i.test(line)) continue;
        if (/^(id|model)\s+(name|label)/i.test(line)) continue;
        if (/^[-=]{3,}$/.test(line)) continue;

        const match = line.match(/^(\S+)\s+(.+)$/);
        const id = match ? match[1].trim() : line;
        const label = match ? match[2].trim() : line;

        if (id && !seen.has(id)) {
          seen.add(id);
          parsedModels.push({ id, label: `${label} · ${id}` === `${id} · ${id}` ? id : label });
        }
      }

      modelsCache = parsedModels;
      resolve(parsedModels);
    });
  });

  return modelsInFlight;
}

async function handleGetModels(urlObj, res) {
  const forceRefresh = urlObj.searchParams.get('refresh') === '1';
  if (modelsCache && !forceRefresh) {
    sendJson(res, 200, {
      models: subagentsStore.mergeModelsWithCustom(modelsCache),
      customModels: subagentsStore.getCustomModels(),
      cached: true,
    });
    return;
  }

  try {
    const cliModels = await fetchModelsFromCli();
    sendJson(res, 200, {
      models: subagentsStore.mergeModelsWithCustom(cliModels),
      customModels: subagentsStore.getCustomModels(),
      cached: false,
    });
  } catch (err) {
    const fallbackBase = modelsCache || [{ id: 'Auto', label: 'Auto (Mặc định)' }];
    sendJson(res, 200, {
      warning: err.message || 'Không thể tải danh sách models từ CLI, đang dùng danh sách dự phòng.',
      models: subagentsStore.mergeModelsWithCustom(fallbackBase),
      customModels: subagentsStore.getCustomModels(),
      cached: true,
    });
  }
}

async function handlePostCustomModel(req, res) {
  try {
    const body = await readJsonBody(req);
    const saved = await subagentsStore.upsertCustomModel(body);
    const base = modelsCache || [{ id: 'Auto', label: 'Auto (Mặc định)' }];
    sendJson(res, 200, {
      ok: true,
      model: saved,
      models: subagentsStore.mergeModelsWithCustom(base),
      customModels: subagentsStore.getCustomModels(),
    });
  } catch (err) {
    sendJson(res, err.statusCode || 400, { error: err.message });
  }
}

async function handleDeleteCustomModel(urlObj, res) {
  const id = urlObj.searchParams.get('id') || '';
  try {
    await subagentsStore.deleteCustomModel(id);
    const base = modelsCache || [{ id: 'Auto', label: 'Auto (Mặc định)' }];
    sendJson(res, 200, {
      ok: true,
      models: subagentsStore.mergeModelsWithCustom(base),
      customModels: subagentsStore.getCustomModels(),
    });
  } catch (err) {
    sendJson(res, err.statusCode || 400, { error: err.message });
  }
}

async function handlePostSubagent(req, res) {
  try {
    const body = await readJsonBody(req);
    const saved = await subagentsStore.upsertSubagent(body, {
      availableModels: getAvailableModelsSnapshot(),
    });
    agyRunner.destroyMatchingIdleWorkers(
      (w) => w.subagentHandle === saved.handle,
      'subagent_config_updated'
    );

    try {
      const openPinnedTabs = tabsStore
        .getIndexSnapshot()
        .tabs.filter((t) => !t.archived && t.activeSubagentHandle === saved.handle)
        .slice(0, 2);
      for (const t of openPinnedTabs) {
        const prof = resolveSubagentExecutionProfile(saved, {
          fallbackCwd: t.cwd,
          tabModel: t.model,
          tabMode: t.mode,
          tabEffort: t.effort,
        });
        if (prof.cwd && fs.existsSync(prof.cwd)) {
          rewarmWorkerForSlot({
            tabId: t.id,
            subagentHandle: saved.handle,
            cwd: prof.cwd,
            model: prof.model,
            mode: prof.mode,
            effort: prof.effort,
            disableSlashCommands: prof.disableSlashCommands,
          });
        }
      }
    } catch {}

    sendJson(res, 200, {
      ok: true,
      subagent: saved,
      ...subagentsStore.getSnapshot(),
    });
  } catch (err) {
    sendJson(res, err.statusCode || 400, { error: err.message });
  }
}

async function handleDeleteSubagent(urlObj, res) {
  const target = urlObj.searchParams.get('id') || urlObj.searchParams.get('handle') || '';
  const existing = subagentsStore.findSubagent(target);
  try {
    await subagentsStore.deleteSubagent(target);
    const deletedHandle = existing ? existing.handle : target.replace(/^@+/, '').toLowerCase();
    if (deletedHandle) {
      agyRunner.destroyMatchingIdleWorkers((w) => w.subagentHandle === deletedHandle, 'subagent_deleted');
      await tabsStore.clearDeletedSubagentFromTabs(deletedHandle).catch(() => {});
    }
    sendJson(res, 200, {
      ok: true,
      ...subagentsStore.getSnapshot(),
    });
  } catch (err) {
    sendJson(res, err.statusCode || 400, { error: err.message });
  }
}

// ===== TABS API =====

  return {
    getAvailableModelsSnapshot,
    fetchModelsFromCli,
    handleGetModels,
    handlePostCustomModel,
    handleDeleteCustomModel,
    handlePostSubagent,
    handleDeleteSubagent,
  };
};
