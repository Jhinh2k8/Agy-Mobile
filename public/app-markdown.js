'use strict';

(function (global) {
  global.__POCKET_AGY_MODULES = global.__POCKET_AGY_MODULES || {};
  global.__POCKET_AGY_MODULES.createMarkdown = function createMarkdown(ctx) {
  // ===== Cấu hình Marked an toàn chống XSS & hỗ trợ nút Copy trên khối code =====
  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  if (window.marked) {
    const renderer = new window.marked.Renderer();

    renderer.html = function (token) {
      const raw = typeof token === 'string' ? token : (token && token.text) || '';
      return escapeHtml(raw);
    };

    renderer.link = function (tokenOrHref, _titleArg, textArg) {
      let href = '';
      let text = '';
      if (tokenOrHref && typeof tokenOrHref === 'object') {
        href = tokenOrHref.href || '';
        text = this.parser ? this.parser.parseInline(tokenOrHref.tokens || []) : escapeHtml(tokenOrHref.text || '');
      } else {
        href = tokenOrHref || '';
        text = textArg || '';
      }
      const safeHref = /^(https?:|mailto:|#)/i.test(href.trim()) ? escapeHtml(href.trim()) : '#';
      return '<a href="' + safeHref + '" target="_blank" rel="noopener noreferrer">' + text + '</a>';
    };

    renderer.code = function (tokenOrCode, infostring) {
      let codeText = '';
      let lang = '';
      if (tokenOrCode && typeof tokenOrCode === 'object') {
        codeText = tokenOrCode.text || '';
        lang = (tokenOrCode.lang || '').trim().split(/\s+/)[0];
      } else {
        codeText = tokenOrCode || '';
        lang = (infostring || '').trim().split(/\s+/)[0];
      }
      const langLabel = escapeHtml(lang || 'code');
      return (
        '<div class="code-block-wrap">' +
          '<div class="code-block-bar">' +
            '<span>' + langLabel + '</span>' +
            '<button type="button" class="copy-code-btn">Copy</button>' +
          '</div>' +
          '<pre><code>' + escapeHtml(codeText) + '</code></pre>' +
        '</div>'
      );
    };

    window.marked.setOptions({
      renderer,
      gfm: true,
      breaks: true,
    });
  }

  function renderMarkdownSafe(mdText) {
    if (!mdText) return '';
    if (window.marked && typeof window.marked.parse === 'function') {
      try {
        return window.marked.parse(mdText);
      } catch {
        // Fallback bên dưới
      }
    }
    return '<p>' + escapeHtml(mdText).replace(/\n/g, '<br/>') + '</p>';
  }

  function emptyBreakdown() {
    return {
      contextTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0,
    };
  }

  /**
   * Công thức chuẩn từ wire protocol của agy:
   * contextTokens = (u.cache_read_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.input_tokens || 0) + (u.output_tokens || 0)
   * Cập nhật GHI ĐÈ theo bước mới nhất có usage, TUYỆT ĐỐI KHÔNG cộng dồn!
   */
  function extractContextUsage(u) {
    if (!u || typeof u !== 'object') return null;
    const hasAny =
      u.cache_read_tokens !== undefined ||
      u.cache_creation_input_tokens !== undefined ||
      u.input_tokens !== undefined ||
      u.output_tokens !== undefined ||
      u.total_tokens !== undefined;
    if (!hasAny) return null;

    const cacheReadTokens = Math.max(0, Math.round(Number(u.cache_read_tokens) || 0));
    const cacheCreationTokens = Math.max(0, Math.round(Number(u.cache_creation_input_tokens) || 0));
    const inputTokens = Math.max(0, Math.round(Number(u.input_tokens) || 0));
    const outputTokens = Math.max(0, Math.round(Number(u.output_tokens) || 0));
    const thinkingTokens = Math.max(0, Math.round(Number(u.thinking_tokens) || 0));

    let contextTokens = cacheReadTokens + cacheCreationTokens + inputTokens + outputTokens;
    if (contextTokens === 0 && typeof u.total_tokens === 'number' && u.total_tokens > 0) {
      contextTokens = Math.max(0, Math.round(u.total_tokens));
    }
    if (contextTokens <= 0) return null;

    return {
      contextTokens,
      cacheReadTokens,
      cacheCreationTokens,
      inputTokens,
      outputTokens,
      thinkingTokens,
    };
  }

  function formatCompactTokens(n) {
    const num = Math.max(0, Math.round(Number(n) || 0));
    if (num === 0) return '0';
    if (num === 1048576 || num === 1000000) return '1M';
    if (num >= 1000000) {
      if (num % 1048576 === 0) return num / 1048576 + 'M';
      return (num / 1000000).toFixed(1).replace(/\.0$/, '') + 'M';
    }
    if (num >= 1000) {
      return (num / 1000).toFixed(1).replace(/\.0$/, '') + 'k';
    }
    return String(num);
  }

  function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / (1024 * 1024)).toFixed(2) + ' MB';
  }

  function formatRelativeTime(epochMs) {
    const diffSec = Math.max(0, Math.floor((Date.now() - (Number(epochMs) || Date.now())) / 1000));
    if (diffSec < 60) return 'vừa xong';
    if (diffSec < 3600) return Math.floor(diffSec / 60) + ' phút trước';
    if (diffSec < 86400) return Math.floor(diffSec / 3600) + ' giờ trước';
    return Math.floor(diffSec / 86400) + ' ngày trước';
  }

  function formatElapsedSeconds(ms) {
    const sec = Math.max(0, ms) / 1000;
    if (sec < 60) return sec.toFixed(1) + 's';
    const mins = Math.floor(sec / 60);
    const rem = (sec - mins * 60).toFixed(0).padStart(2, '0');
    return `${mins}m${rem}s`;
  }

  /**
   * Trình đọc luồng SSE dùng chung cho cả tiến trình chính (`/api/chat`, `/api/turn/stream`) và `/btw`.
   */
  async function readSseFrames(response, onPayload, onActivity) {
    if (!response.body) throw new Error('Trình duyệt không hỗ trợ ReadableStream.');
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let sseBuffer = '';

    const emitFrame = (rawFrame) => {
      const lines = rawFrame.split('\n');
      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        const rawJson = line.slice(5).trim();
        if (!rawJson) continue;
        let payload = null;
        try {
          payload = JSON.parse(rawJson);
        } catch {
          continue;
        }
        if (payload) onPayload(payload);
      }
    };

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (onActivity) onActivity();
      sseBuffer += decoder.decode(value, { stream: true });

      let sepIdx;
      while ((sepIdx = sseBuffer.indexOf('\n\n')) !== -1) {
        const frame = sseBuffer.slice(0, sepIdx);
        sseBuffer = sseBuffer.slice(sepIdx + 2);
        emitFrame(frame);
      }
    }

    sseBuffer += decoder.decode();
    if (sseBuffer.trim()) {
      emitFrame(sseBuffer);
    }
  }

    return { escapeHtml, renderMarkdownSafe, emptyBreakdown, extractContextUsage, formatCompactTokens, formatBytes, formatRelativeTime, formatElapsedSeconds, readSseFrames };
  };
})(typeof window !== 'undefined' ? window : globalThis);
