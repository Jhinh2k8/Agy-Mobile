// Copyright (c) 2026 Jhinh2k8 (Pocket AGY). Non-Commercial Use Only.
'use strict';

const { TERMUX_BINS, hasTermuxBin, execTermuxBin } = require('./termux-bridge');

const DEFAULT_MAX_CLIPBOARD_BYTES = 2 * 1024 * 1024; // 2MB bảo vệ RAM

function createClipboardManager(options = {}) {
  const getBin =
    options.getBin || process.env.POCKET_AGY_CLIPBOARD_GET_BIN || TERMUX_BINS.clipGet;
  const setBin =
    options.setBin || process.env.POCKET_AGY_CLIPBOARD_SET_BIN || TERMUX_BINS.clipSet;
  const defaultTimeoutMs = Number(options.timeoutMs) || 2800;
  const maxBytes = Number(options.maxBytes) || DEFAULT_MAX_CLIPBOARD_BYTES;

  const isGetAvailable = () => hasTermuxBin(getBin);
  const isSetAvailable = () => hasTermuxBin(setBin);

  async function getClipboard({ timeoutMs = defaultTimeoutMs } = {}) {
    if (!isGetAvailable()) {
      return {
        ok: false,
        available: false,
        timedOut: false,
        text: '',
        statusCode: 503,
        error: 'Chưa cài đặt gói termux-api trên Termux (pkg install termux-api).',
      };
    }

    const res = await execTermuxBin(getBin, [], {
      collectStdout: true,
      maxStdoutBytes: maxBytes,
      timeoutMs,
    });

    if (res.timedOut) {
      return {
        ok: false,
        available: true,
        timedOut: true,
        text: '',
        statusCode: 504,
        error:
          'Android chặn đọc Clipboard chạy nền. Hãy mở Web UI qua http://localhost:3000 hoặc cấp quyền "Hiển thị trên ứng dụng khác" cho Termux:API.',
      };
    }

    if (res.oversize) {
      return {
        ok: false,
        available: true,
        timedOut: false,
        text: '',
        statusCode: 413,
        error: 'Nội dung Clipboard vượt quá giới hạn an toàn 2MB.',
      };
    }

    if (!res.ok) {
      return {
        ok: false,
        available: true,
        timedOut: false,
        text: '',
        statusCode: res.code === 1 ? 500 : 502,
        error: res.error || `termux-clipboard-get thoát với mã ${res.code}`,
      };
    }

    return {
      ok: true,
      available: true,
      timedOut: false,
      text: res.stdout,
      statusCode: 200,
    };
  }

  /**
   * Ghi Clipboard qua stdin (chống lỗi getopts khi văn bản bắt đầu bằng dấu '-' và không bị giới hạn ARG_MAX).
   */
  async function setClipboard(rawText, { timeoutMs = defaultTimeoutMs } = {}) {
    const text = String(rawText ?? '');
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      return {
        ok: false,
        available: isSetAvailable(),
        timedOut: false,
        statusCode: 413,
        error: 'Nội dung ghi vào Clipboard vượt quá giới hạn 2MB.',
      };
    }

    if (!isSetAvailable()) {
      return {
        ok: false,
        available: false,
        timedOut: false,
        statusCode: 503,
        error: 'Chưa cài đặt gói termux-api trên Termux (pkg install termux-api).',
      };
    }

    const res = await execTermuxBin(setBin, [], {
      stdinText: text,
      timeoutMs,
    });

    if (res.timedOut) {
      return {
        ok: false,
        available: true,
        timedOut: true,
        statusCode: 504,
        error: 'Quá thời gian khi ghi vào Termux Clipboard.',
      };
    }

    if (!res.ok) {
      return {
        ok: false,
        available: true,
        timedOut: false,
        statusCode: res.code === 1 ? 500 : 502,
        error: res.error || `termux-clipboard-set thoát với mã ${res.code}`,
      };
    }

    return {
      ok: true,
      available: true,
      timedOut: false,
      statusCode: 200,
    };
  }

  return {
    isGetAvailable,
    isSetAvailable,
    getClipboard,
    setClipboard,
  };
}

module.exports = {
  createClipboardManager,
};
