'use strict';
// Modular Lazy-Load Global i18n Engine (vi, en, zh, ja, es, ru)
(function () {
  const SUPPORTED = ['vi', 'en', 'zh', 'ja', 'es', 'ru'];
  const cache = {};
  function detectInitialLang() {
    try {
      const saved = localStorage.getItem('pocket_agy_lang');
      if (saved && SUPPORTED.includes(saved)) return saved;
    } catch {}
    const nav = String((navigator && navigator.language) || 'vi').toLowerCase().slice(0, 2);
    return SUPPORTED.includes(nav) ? nav : 'vi';
  }
  async function loadLocale(lang) {
    const code = SUPPORTED.includes(lang) ? lang : 'vi';
    if (!cache[code]) {
      try {
        const r = await fetch('/locales/' + code + '.json', { cache: 'no-cache' });
        if (r.ok) cache[code] = await r.json();
      } catch {}
    }
    return { code, dict: cache[code] || {} };
  }
  function applyDict(dict) {
    const map = [
      ['refreshQuotaBtn', 'refreshQuota'],
      ['accountLabelText', 'accountLabel'],
      ['addAccountBtn', 'addAccount'],
      ['startOAuthBtn', 'oauthBtn'],
      ['openOAuthUrlBtn', 'openGoogleLogin'],
      ['submitOAuthBtn', 'confirmBtn'],
      ['toggleLanQrBtn', 'qrBtn'],
      ['saveLanPinBtn', 'setPinBtn'],
      ['disableLanPinBtn', 'disablePinBtn'],
      ['pwaBootBannerText', 'serverOffline'],
      ['pwaAutoBootBtn', 'bootServerNow']
    ];
    for (const [id, key] of map) {
      const el = document.getElementById(id);
      if (el && dict[key]) el.textContent = dict[key];
    }
  }
  async function setLanguage(lang) {
    const { code, dict } = await loadLocale(lang);
    document.documentElement.lang = code;
    try { localStorage.setItem('pocket_agy_lang', code); } catch {}
    const sel = document.getElementById('langSelect');
    if (sel && sel.value !== code) sel.value = code;
    applyDict(dict);
    window.POCKET_AGY_I18N = { lang: code, dict, setLanguage };
    try { window.dispatchEvent(new CustomEvent('pocket-agy-i18n-change', { detail: { lang: code, dict } })); } catch {}
  }
  document.addEventListener('DOMContentLoaded', () => {
    const sel = document.getElementById('langSelect');
    if (sel) sel.addEventListener('change', () => setLanguage(sel.value));
    setLanguage(detectInitialLang());
  });
})();
