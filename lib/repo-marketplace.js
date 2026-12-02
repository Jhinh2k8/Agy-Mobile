'use strict';

const https = require('node:https');

const BLOCKED_RULES = {
  blockedIds: [
    'windows-terminal-mcp',
    'macos-applescript-mcp',
    'playwright-chromium-heavy',
    'puppeteer-desktop-x64',
    'native-cpp-treesitter-x64',
    'broken-no-manifest-plugin',
  ],
  blockedPlatforms: ['win32', 'windows', 'darwin', 'macos'],
  supportedPlatforms: ['linux', 'android', 'termux', 'all', '*'],
  blockedArches: ['x86_64', 'amd64', 'x64', 'win64'],
  supportedArches: ['arm64', 'aarch64', 'all', '*'],
  heavyNativeTags: [
    'native-cpp',
    'rust-cargo',
    'node-gyp',
    'msvc',
    'xcode',
    'electron-native',
    'playwright-browser',
    'chromium-binary',
  ],
};

const CURATED_CATALOG = [
  {
    id: 'agy-fast',
    name: 'agy-fast',
    type: 'plugin',
    description: 'Batched search, ranged read_slices, quick_outline & atomic apply_edits cho Antigravity.',
    sourceUrl: 'https://github.com/pocket-agy/agy-fast',
    platforms: ['linux', 'android', 'darwin', 'win32'],
    arch: ['arm64', 'x86_64'],
    tags: ['mcp', 'nodejs', 'termux-tested', 'performance'],
    hasManifest: true,
    requiresBuild: false,
    installHint: 'Đã cài sẵn hoặc sao chép vào ~/.gemini/config/plugins/agy-fast',
  },
  {
    id: 'rtk',
    name: 'rtk',
    type: 'plugin',
    description: 'Hook nén log lệnh shell giúp giảm tiêu hao token khi đọc output dài.',
    sourceUrl: 'https://github.com/rtk-ai/rtk',
    platforms: ['linux', 'android', 'darwin'],
    arch: ['arm64', 'x86_64'],
    tags: ['hooks', 'cli', 'token-saver'],
    hasManifest: true,
    requiresBuild: false,
    installHint: 'Cài binary rtk ARM64 và kích hoạt plugin trong ~/.gemini/config/plugins/rtk',
  },
  {
    id: 'context7-mcp-lite',
    name: 'context7-mcp-lite',
    type: 'mcp',
    description: 'Tra cứu tài liệu thư viện nhẹ qua HTTP JSON (không cần native binary).',
    sourceUrl: 'https://github.com/upstash/context7',
    platforms: ['all'],
    arch: ['all'],
    tags: ['mcp', 'pure-js', 'docs'],
    hasManifest: true,
    requiresBuild: false,
    installHint: 'npx -y @upstash/context7-mcp (thêm vào mcp_config.json)',
  },
  {
    id: 'sqlite-mcp-lite',
    name: 'sqlite-mcp-lite',
    type: 'mcp',
    description: 'Truy vấn SQLite chỉ-đọc nhẹ cho Termux/Node.js.',
    sourceUrl: 'https://github.com/modelcontextprotocol/servers',
    platforms: ['linux', 'android'],
    arch: ['arm64', 'all'],
    tags: ['mcp', 'sqlite', 'database'],
    hasManifest: true,
    requiresBuild: false,
    caution: true,
    cautionReason: 'Cần cấp đường dẫn DB chỉ-đọc rõ ràng để tránh ghi nhầm.',
    installHint: 'Cấu hình MCP server trong ~/.gemini/antigravity-cli/mcp_config.json',
  },
  {
    id: 'fetch-mcp-pure',
    name: 'fetch-mcp-pure',
    type: 'mcp',
    description: 'Fetch tài liệu web thuần Node.js (không dùng headless browser).',
    sourceUrl: 'https://github.com/modelcontextprotocol/servers',
    platforms: ['all'],
    arch: ['all'],
    tags: ['mcp', 'http', 'pure-js'],
    hasManifest: true,
    requiresBuild: false,
    installHint: 'Thêm vào mcp_config.json với quyền truy cập mạng hợp lệ.',
  },
  {
    id: 'macos-applescript-mcp',
    name: 'macos-applescript-mcp',
    type: 'mcp',
    description: 'Điều khiển ứng dụng macOS qua AppleScript (chỉ chạy trên macOS).',
    sourceUrl: 'https://github.com/example/macos-applescript-mcp',
    platforms: ['macos', 'darwin'],
    arch: ['arm64', 'x86_64'],
    tags: ['mcp', 'macos-only'],
    hasManifest: true,
    requiresBuild: false,
    installHint: '',
  },
  {
    id: 'native-cpp-treesitter-x64',
    name: 'native-cpp-treesitter-x64',
    type: 'plugin',
    description: 'Parser C++ native node-gyp build sẵn cho x86_64.',
    sourceUrl: 'https://github.com/example/native-cpp-treesitter-x64',
    platforms: ['linux'],
    arch: ['x86_64'],
    tags: ['native-cpp', 'node-gyp'],
    hasManifest: true,
    requiresBuild: true,
    installHint: '',
  },
  {
    id: 'broken-no-manifest-plugin',
    name: 'broken-no-manifest-plugin',
    type: 'plugin',
    description: 'Plugin thử nghiệm thiếu file manifest plugin.json.',
    sourceUrl: 'https://github.com/example/broken-no-manifest-plugin',
    platforms: ['linux', 'android'],
    arch: ['arm64'],
    tags: ['plugin'],
    hasManifest: false,
    requiresBuild: false,
    installHint: '',
  },
];

function normalizeStrList(val) {
  if (!Array.isArray(val)) return [];
  return val.map((x) => String(x || '').trim().toLowerCase()).filter(Boolean);
}

function evaluateCompatibility(item) {
  if (!item || typeof item !== 'object') {
    return {
      status: 'blocked',
      blocked: true,
      canInstall: false,
      reasons: ['Dữ liệu mục không hợp lệ'],
      installHint: '',
    };
  }

  const reasons = [];
  let blocked = false;
  let caution = false;

  const id = String(item.id || item.name || '').trim().toLowerCase();
  const desc = String(item.description || '').toLowerCase();
  const platforms = normalizeStrList(item.platforms);
  const arches = normalizeStrList(item.arch);
  const tags = normalizeStrList(item.tags);

  if (item.blocked === true || (id && BLOCKED_RULES.blockedIds.includes(id))) {
    blocked = true;
    reasons.push('Nằm trong danh sách chặn tương thích (BLOCKED_RULES).');
  }

  if (platforms.length > 0) {
    const hasSupported = platforms.some((p) => BLOCKED_RULES.supportedPlatforms.includes(p));
    const hasOnlyBlocked = platforms.every((p) => BLOCKED_RULES.blockedPlatforms.includes(p));
    if (!hasSupported || hasOnlyBlocked) {
      blocked = true;
      reasons.push(`Chỉ hỗ trợ nền tảng ${platforms.join(', ')}, không tương thích Linux/Termux.`);
    }
  }

  if (arches.length > 0) {
    const hasSupportedArch = arches.some((a) => BLOCKED_RULES.supportedArches.includes(a));
    if (!hasSupportedArch) {
      blocked = true;
      reasons.push(`Chỉ hỗ trợ kiến trúc ${arches.join(', ')}, không tương thích ARM64/aarch64.`);
    }
  }

  const hitNativeTag = tags.find((t) => BLOCKED_RULES.heavyNativeTags.includes(t));
  if (
    item.requiresBuild === true ||
    hitNativeTag ||
    /\b(node-gyp|msvc|xcode|applescript|win32-only|macos-only)\b/.test(desc)
  ) {
    blocked = true;
    reasons.push(
      hitNativeTag
        ? `Phát hiện thành phần native nặng (${hitNativeTag}) không phù hợp cài trực tiếp trên Termux.`
        : 'Yêu cầu biên dịch native C++/Rust/node-gyp nặng hoặc phụ thuộc hệ điều hành desktop.'
    );
  }

  const isPlugin = item.type === 'plugin' || item.kind === 'plugin';
  if (isPlugin && item.hasManifest === false) {
    blocked = true;
    reasons.push('Plugin thiếu manifest plugin.json hợp lệ.');
  }

  if (!blocked && (item.caution === true || item.cautionReason || item.requiresPython)) {
    caution = true;
    reasons.push(item.cautionReason || 'Cần kiểm tra cấu hình quyền/biến môi trường trước khi dùng.');
  }

  if (blocked) {
    return {
      status: 'blocked',
      blocked: true,
      canInstall: false,
      reasons,
      installHint: '',
    };
  }

  if (caution) {
    return {
      status: 'caution',
      blocked: false,
      canInstall: true,
      reasons,
      installHint: String(item.installHint || 'Kiểm tra README của repo trước khi cài đặt thủ công.'),
    };
  }

  return {
    status: 'usable',
    blocked: false,
    canInstall: true,
    reasons: reasons.length > 0 ? reasons : ['Tương thích tốt với Termux/ARM64 & Linux.'],
    installHint: String(item.installHint || 'Kiểm tra hướng dẫn cài đặt từ nguồn chính thức.'),
  };
}

function fetchGitHubSearch(query) {
  return new Promise((resolve) => {
    const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(query)}&per_page=8`;
    const req = https.get(
      url,
      {
        headers: {
          'User-Agent': 'pocket-agy',
          Accept: 'application/vnd.github+json',
        },
        timeout: 5000,
      },
      (res) => {
        let raw = '';
        res.on('data', (chunk) => {
          if (raw.length < 256 * 1024) raw += chunk;
        });
        res.on('end', () => {
          if (res.statusCode === 403 || res.statusCode === 429) {
            resolve({ rateLimited: true, items: [] });
            return;
          }
          if (res.statusCode !== 200) {
            resolve({ rateLimited: false, items: [] });
            return;
          }
          try {
            const parsed = JSON.parse(raw);
            const items = Array.isArray(parsed.items)
              ? parsed.items.map((r) => ({
                  id: String(r.full_name || r.name || ''),
                  name: String(r.name || ''),
                  fullName: String(r.full_name || ''),
                  description: String(r.description || ''),
                  sourceUrl: String(r.html_url || ''),
                  stars: Number(r.stargazers_count) || 0,
                  language: String(r.language || ''),
                  tags: Array.isArray(r.topics) ? r.topics : [],
                  source: 'github',
                }))
              : [];
            resolve({ rateLimited: false, items });
          } catch {
            resolve({ rateLimited: false, items: [] });
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy();
      resolve({ rateLimited: false, items: [] });
    });
    req.on('error', () => {
      resolve({ rateLimited: false, items: [] });
    });
  });
}

function createRepoMarketplace({ dataDir } = {}) {
  const searchCache = new Map();
  const CACHE_TTL_MS = 5 * 60 * 1000;

  function getCatalog() {
    return {
      ok: true,
      dataDir: dataDir || '',
      items: CURATED_CATALOG.map((item) => ({
        ...item,
        compatibility: evaluateCompatibility(item),
      })),
    };
  }

  async function searchRepos({ query = '', includeGitHub = true } = {}) {
    const q = String(query || '').trim();
    const qLower = q.toLowerCase();

    const curatedMatches = CURATED_CATALOG.filter((item) => {
      if (!qLower) return true;
      const hay = [item.id, item.name, item.description, ...(item.tags || [])].join(' ').toLowerCase();
      return hay.includes(qLower);
    }).map((item) => ({
      ...item,
      source: 'curated',
      compatibility: evaluateCompatibility(item),
    }));

    if (!includeGitHub || !q) {
      return { ok: true, query: q, rateLimited: false, items: curatedMatches };
    }

    const cached = searchCache.get(qLower);
    let ghRes;
    if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
      ghRes = cached.data;
    } else {
      ghRes = await fetchGitHubSearch(q);
      searchCache.set(qLower, { ts: Date.now(), data: ghRes });
    }

    const ghItems = (ghRes.items || []).map((item) => ({
      ...item,
      compatibility: evaluateCompatibility(item),
    }));

    const seenUrls = new Set(curatedMatches.map((i) => i.sourceUrl).filter(Boolean));
    const merged = [...curatedMatches];
    for (const item of ghItems) {
      if (item.sourceUrl && seenUrls.has(item.sourceUrl)) continue;
      merged.push(item);
    }

    return {
      ok: true,
      query: q,
      rateLimited: Boolean(ghRes.rateLimited),
      items: merged,
    };
  }

  function checkRepo(item) {
    const target = item && typeof item === 'object' ? item : {};
    return {
      ok: true,
      item: target,
      compatibility: evaluateCompatibility(target),
    };
  }

  return {
    getCatalog,
    searchRepos,
    checkRepo,
  };
}

module.exports = {
  createRepoMarketplace,
  evaluateCompatibility,
  CURATED_CATALOG,
  BLOCKED_RULES,
};
