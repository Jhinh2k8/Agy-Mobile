// Copyright (c) 2026 Jhinh2k8 (Pocket AGY). Non-Commercial Use Only.
'use strict';

/**
 * Pocket AGY v1.1 — Custom Background, Skins & Theme Customizer Module
 * Giao tiếp gọn nhẹ với `window.PocketAgyApp` (showToast, copyTextReliable, formatBytes, setServerBootId, closeOverlaysForModal).
 */
(function () {
  const app = window.PocketAgyApp || {};
  const showToast = (msg, dur) => (app.showToast ? app.showToast(msg, dur) : undefined);
  const copyTextReliable = (txt) => (app.copyTextReliable ? app.copyTextReliable(txt) : Promise.resolve(false));
  const formatBytes = (n) => (app.formatBytes ? app.formatBytes(n) : `${n} B`);

  const isSafeOrDefaultUrl = /[?&](safe|default)=1\b/.test(window.location.search);

  const BG_PRESET_CSS = {
    amoled: '#000000',
    aurora: 'radial-gradient(circle at 20% 18%, #134e5e 0%, transparent 52%), radial-gradient(circle at 82% 15%, #2b2d6e 0%, transparent 50%), linear-gradient(160deg, #070c18 0%, #0b192c 55%, #090d16 100%)',
    cyberpunk: 'radial-gradient(circle at 15% 20%, rgba(217, 70, 239, 0.38) 0%, transparent 45%), radial-gradient(circle at 85% 78%, rgba(6, 182, 212, 0.35) 0%, transparent 48%), linear-gradient(145deg, #10051d 0%, #1c0b2e 50%, #07192b 100%)',
    sunset: 'radial-gradient(circle at 75% 20%, rgba(244, 63, 94, 0.34) 0%, transparent 48%), linear-gradient(160deg, #180c1e 0%, #3a1633 52%, #1f1424 100%)',
    ocean: 'radial-gradient(circle at 25% 25%, rgba(14, 165, 233, 0.28) 0%, transparent 50%), linear-gradient(165deg, #03101c 0%, #082840 52%, #051824 100%)',
    forest: 'radial-gradient(circle at 75% 22%, rgba(16, 185, 129, 0.25) 0%, transparent 48%), linear-gradient(160deg, #05120e 0%, #0d2b22 52%, #071712 100%)',
  };

  const uiEls = {
    bgLayer: document.getElementById('customBgLayer'),
    bgDim: document.getElementById('customBgDim'),
    serverLink: document.getElementById('serverActiveSkinLink'),
    dynamicStyle: document.getElementById('dynamicUiStyle'),
    safeBanner: document.getElementById('safeModeBanner'),
    disableBannerBtn: document.getElementById('disableActiveSkinBannerBtn'),
    openTopBtn: document.getElementById('openUiModalBtn'),
    openSettingsBtn: document.getElementById('openUiFromSettingsBtn'),
    backdrop: document.getElementById('uiModalBackdrop'),
    closeBtn: document.getElementById('closeUiModalBtn'),
    tabs: document.getElementById('uiTabs'),
    paneBg: document.getElementById('uiPane_bg'),
    paneCode: document.getElementById('uiPane_code'),
    paneTweak: document.getElementById('uiPane_tweak'),
    presetGrid: document.getElementById('bgPresetGrid'),
    triggerBgUploadBtn: document.getElementById('triggerBgUploadBtn'),
    bgFileInput: document.getElementById('bgFileInput'),
    bgUrlInput: document.getElementById('bgUrlInput'),
    applyBgUrlBtn: document.getElementById('applyBgUrlBtn'),
    bgGallery: document.getElementById('bgGallery'),
    bgDimSlider: document.getElementById('bgDimSlider'),
    bgDimVal: document.getElementById('bgDimVal'),
    cardOpacitySlider: document.getElementById('cardOpacitySlider'),
    cardOpacityVal: document.getElementById('cardOpacityVal'),
    bgBlurSlider: document.getElementById('bgBlurSlider'),
    bgBlurVal: document.getElementById('bgBlurVal'),
    skinUploadZone: document.getElementById('skinUploadZone'),
    skinFileInput: document.getElementById('skinFileInput'),
    copyCssPromptBtn: document.getElementById('copyCssPromptBtn'),
    copyHtmlPromptBtn: document.getElementById('copyHtmlPromptBtn'),
    deactivateSkinBtn: document.getElementById('deactivateSkinBtn'),
    skinList: document.getElementById('skinList'),
    codeEditorDetails: document.getElementById('codeEditorDetails'),
    skinEditorName: document.getElementById('skinEditorName'),
    skinEditorCode: document.getElementById('skinEditorCode'),
    saveCodeAsSkinBtn: document.getElementById('saveCodeAsSkinBtn'),
    clearSkinEditorBtn: document.getElementById('clearSkinEditorBtn'),
    accentSwatches: document.getElementById('accentSwatches'),
    accentColorPicker: document.getElementById('accentColorPicker'),
    bubbleSwatches: document.getElementById('bubbleSwatches'),
    bubbleColorPicker: document.getElementById('bubbleColorPicker'),
    fontSizeSlider: document.getElementById('fontSizeSlider'),
    fontSizeVal: document.getElementById('fontSizeVal'),
    radiusSlider: document.getElementById('radiusSlider'),
    radiusVal: document.getElementById('radiusVal'),
    fullWidthToggle: document.getElementById('fullWidthToggle'),
    inlineCssInput: document.getElementById('inlineCssInput'),
    resetAllUiBtn: document.getElementById('resetAllUiBtn'),
    versionBadge: document.getElementById('appVersionBadge'),
  };

  let uiState = {
    activeSkinId: '',
    activeSkinType: '',
    activeSkinName: '',
    activeSkinCss: '',
    background: { mode: 'none', preset: 'aurora', imageUrl: '', dim: 42, cardOpacity: 84, blur: 10 },
    themeVars: { accent: '#3b82f6', userBubble: '#1d3557', fontSize: 15, radius: 14, fullWidth: false },
    inlineCss: '',
    skins: [],
    backgrounds: [],
  };
  let editingSkinId = '';
  let saveConfigTimer = null;

  function darkenHex(hex, amount = 0.14) {
    if (!/^#[0-9a-fA-F]{6}$/.test(hex)) return hex;
    const num = parseInt(hex.slice(1), 16);
    const r = Math.max(0, Math.round(((num >> 16) & 255) * (1 - amount)));
    const g = Math.max(0, Math.round(((num >> 8) & 255) * (1 - amount)));
    const b = Math.max(0, Math.round((num & 255) * (1 - amount)));
    return '#' + [r, g, b].map((x) => x.toString(16).padStart(2, '0')).join('');
  }

  function sanitizeCssUrlClient(rawUrl) {
    return String(rawUrl || '').replace(/["'()\\\r\n<>`\x00-\x1f]/g, '').trim();
  }

  function applyUiToDom() {
    const root = document.documentElement;
    const tv = uiState.themeVars || {};
    const bg = uiState.background || {};

    const accent = tv.accent || '#3b82f6';
    const bubble = tv.userBubble || '#1d3557';
    const fontSize = Number(tv.fontSize) || 15;
    const radius = Number.isFinite(Number(tv.radius)) ? Number(tv.radius) : 14;

    root.style.setProperty('--accent', accent);
    root.style.setProperty('--accent-hover', darkenHex(accent, 0.15));
    root.style.setProperty('--bg-user', bubble);
    root.style.setProperty('--ui-font-size', fontSize + 'px');
    root.style.setProperty('--radius-lg', radius + 'px');
    root.style.setProperty('--radius-md', Math.max(0, Math.round(radius * 0.72)) + 'px');
    root.style.setProperty('--radius-sm', Math.max(0, Math.round(radius * 0.56)) + 'px');
    root.style.setProperty('--ui-max-width', tv.fullWidth ? '100%' : '760px');

    const opacityRatio = Math.min(1, Math.max(0.2, (Number(bg.cardOpacity) || 84) / 100));
    const dimRatio = Math.min(0.92, Math.max(0, (Number(bg.dim) ?? 42) / 100));
    const blurPx = Math.max(0, Number(bg.blur) ?? 10);

    root.style.setProperty('--bg-surface-alpha', `rgba(22, 27, 37, ${opacityRatio.toFixed(2)})`);
    root.style.setProperty('--ui-bg-dim', dimRatio.toFixed(2));
    root.style.setProperty('--ui-blur', blurPx + 'px');
    document.body.classList.toggle('no-backdrop-blur', blurPx === 0);

    let hasBg = false;
    if (bg.mode === 'preset' && BG_PRESET_CSS[bg.preset]) {
      uiEls.bgLayer.style.backgroundImage = bg.preset === 'amoled' ? 'none' : BG_PRESET_CSS[bg.preset];
      uiEls.bgLayer.style.backgroundColor = bg.preset === 'amoled' ? '#000000' : '#090d16';
      hasBg = true;
    } else if ((bg.mode === 'image' || bg.mode === 'url') && bg.imageUrl) {
      const safeUrl = sanitizeCssUrlClient(bg.imageUrl);
      if (safeUrl) {
        uiEls.bgLayer.style.backgroundColor = '#090d16';
        uiEls.bgLayer.style.backgroundImage = `url("${safeUrl}")`;
        hasBg = true;
      } else {
        uiEls.bgLayer.style.backgroundImage = 'none';
      }
    } else {
      uiEls.bgLayer.style.backgroundImage = 'none';
      hasBg = false;
    }
    document.body.classList.toggle('has-custom-bg', hasBg);

    if (!isSafeOrDefaultUrl) {
      const combinedCss = [uiState.activeSkinCss || '', uiState.inlineCss || ''].filter(Boolean).join('\n\n');
      uiEls.dynamicStyle.textContent = combinedCss;
      if (uiEls.serverLink) uiEls.serverLink.disabled = true;
    } else if (uiEls.serverLink) {
      uiEls.serverLink.disabled = true;
      uiEls.dynamicStyle.textContent = '';
    }

    const showSafeBanner = Boolean(isSafeOrDefaultUrl && uiState.activeSkinId);
    uiEls.safeBanner.classList.toggle('visible', showSafeBanner);
  }

  function renderBgGallery() {
    uiEls.bgGallery.innerHTML = '';
    const list = Array.isArray(uiState.backgrounds) ? uiState.backgrounds : [];
    if (list.length === 0) return;

    list.forEach((item) => {
      const thumb = document.createElement('div');
      const safeItemUrl = sanitizeCssUrlClient(item.url);
      const isActive = uiState.background.mode === 'image' && uiState.background.imageUrl === item.url;
      thumb.className = 'bg-thumb' + (isActive ? ' active' : '');
      if (safeItemUrl) {
        thumb.style.backgroundImage = `url("${safeItemUrl}")`;
      }
      thumb.title = `${item.name} (${formatBytes(item.size)})`;

      thumb.addEventListener('click', () => {
        uiState.background.mode = 'image';
        uiState.background.imageUrl = item.url;
        applyUiToDom();
        syncUiControlsFromState();
        scheduleSaveUiConfig();
      });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'bg-thumb-del';
      delBtn.textContent = '✕';
      delBtn.title = 'Xóa ảnh này khỏi server';
      delBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        try {
          const res = await fetch(`/api/ui/background?id=${encodeURIComponent(item.id)}`, { method: 'DELETE' });
          const data = await res.json();
          if (res.ok) {
            uiState = { ...uiState, ...data };
            applyUiToDom();
            syncUiControlsFromState();
            showToast('Đã xóa ảnh nền');
          }
        } catch {
          showToast('Lỗi khi xóa ảnh nền');
        }
      });

      thumb.appendChild(delBtn);
      uiEls.bgGallery.appendChild(thumb);
    });
  }

  function renderSkinsList() {
    uiEls.skinList.innerHTML = '';
    const list = Array.isArray(uiState.skins) ? uiState.skins : [];
    uiEls.deactivateSkinBtn.style.display = uiState.activeSkinId ? 'inline-block' : 'none';

    if (list.length === 0) {
      const empty = document.createElement('div');
      empty.style.cssText = 'font-size:12.5px;color:#8f9bb3;text-align:center;padding:10px 6px;';
      empty.textContent = 'Chưa có file UI nào. Hãy chọn file .css / .html do AI tạo để tải lên!';
      uiEls.skinList.appendChild(empty);
      return;
    }

    list.forEach((skin) => {
      const isActive = uiState.activeSkinId === skin.id;
      const row = document.createElement('div');
      row.className = 'skin-item' + (isActive ? ' active' : '');

      const info = document.createElement('div');
      info.className = 'skin-info';

      const nameRow = document.createElement('div');
      nameRow.className = 'skin-name-row';

      const badge = document.createElement('span');
      badge.className = 'skin-badge ' + skin.type;
      badge.textContent = skin.type;

      const nameSpan = document.createElement('span');
      nameSpan.className = 'skin-name';
      nameSpan.textContent = skin.name;

      nameRow.appendChild(badge);
      nameRow.appendChild(nameSpan);

      const meta = document.createElement('div');
      meta.className = 'skin-meta';
      meta.textContent = `${formatBytes(skin.size)}${isActive ? ' · Đang kích hoạt' : ''}`;

      info.appendChild(nameRow);
      info.appendChild(meta);

      const actions = document.createElement('div');
      actions.className = 'skin-actions';

      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = 'btn-xs' + (isActive ? '' : ' primary');
      toggleBtn.textContent = isActive ? (skin.type === 'html' ? 'Mở UI' : 'Tắt') : 'Dùng';
      toggleBtn.addEventListener('click', () => {
        if (isActive && skin.type === 'html' && isSafeOrDefaultUrl) {
          window.location.href = '/';
          return;
        }
        activateSkinOnServer(isActive ? '' : skin.id, skin.type);
      });

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'btn-xs';
      editBtn.textContent = '✏️';
      editBtn.title = 'Xem / sửa mã nguồn';
      editBtn.addEventListener('click', async () => {
        try {
          const res = await fetch(`/api/ui/skin?id=${encodeURIComponent(skin.id)}`);
          const data = await res.json();
          if (res.ok && data.skin) {
            editingSkinId = data.skin.id;
            uiEls.skinEditorName.value = data.skin.name;
            uiEls.skinEditorCode.value = data.content || '';
            uiEls.codeEditorDetails.open = true;
            uiEls.skinEditorCode.focus();
            showToast('Đã nạp code vào khung chỉnh sửa bên dưới');
          }
        } catch {
          showToast('Không thể đọc nội dung file UI');
        }
      });

      const dlBtn = document.createElement('button');
      dlBtn.type = 'button';
      dlBtn.className = 'btn-xs';
      dlBtn.textContent = '⬇️';
      dlBtn.title = 'Tải file về máy';
      dlBtn.addEventListener('click', async () => {
        try {
          const res = await fetch(`/api/ui/skin?id=${encodeURIComponent(skin.id)}`);
          const data = await res.json();
          if (!res.ok) return;
          const blob = new Blob([data.content || ''], { type: 'text/plain;charset=utf-8' });
          const a = document.createElement('a');
          a.href = URL.createObjectURL(blob);
          a.download = skin.name;
          a.click();
          setTimeout(() => URL.revokeObjectURL(a.href), 2000);
        } catch {
          showToast('Lỗi khi tải file');
        }
      });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn-xs danger';
      delBtn.textContent = '✕';
      delBtn.title = 'Xóa khỏi server';
      delBtn.addEventListener('click', async () => {
        try {
          const res = await fetch(`/api/ui/skin?id=${encodeURIComponent(skin.id)}`, { method: 'DELETE' });
          const data = await res.json();
          if (res.ok) {
            if (editingSkinId === skin.id) editingSkinId = '';
            uiState = { ...uiState, ...data };
            applyUiToDom();
            syncUiControlsFromState();
            showToast('Đã xóa file giao diện');
          }
        } catch {
          showToast('Lỗi khi xóa file giao diện');
        }
      });

      actions.appendChild(toggleBtn);
      actions.appendChild(editBtn);
      actions.appendChild(dlBtn);
      actions.appendChild(delBtn);

      row.appendChild(info);
      row.appendChild(actions);
      uiEls.skinList.appendChild(row);
    });
  }

  function syncUiControlsFromState() {
    const bg = uiState.background || {};
    const tv = uiState.themeVars || {};

    uiEls.presetGrid.querySelectorAll('.preset-card').forEach((card) => {
      const m = card.dataset.mode;
      const p = card.dataset.preset || '';
      const active = m === 'none' ? bg.mode === 'none' : bg.mode === 'preset' && bg.preset === p;
      card.classList.toggle('active', active);
    });

    uiEls.bgUrlInput.value = bg.mode === 'url' ? (bg.imageUrl || '') : '';
    uiEls.bgDimSlider.value = String(bg.dim ?? 42);
    uiEls.bgDimVal.textContent = `${bg.dim ?? 42}%`;
    uiEls.cardOpacitySlider.value = String(bg.cardOpacity ?? 84);
    uiEls.cardOpacityVal.textContent = `${bg.cardOpacity ?? 84}%`;
    uiEls.bgBlurSlider.value = String(bg.blur ?? 10);
    uiEls.bgBlurVal.textContent = `${bg.blur ?? 10}px`;

    uiEls.accentColorPicker.value = tv.accent || '#3b82f6';
    uiEls.accentSwatches.querySelectorAll('.swatch-dot').forEach((dot) => {
      dot.classList.toggle('active', dot.dataset.color === (tv.accent || '').toLowerCase());
    });

    uiEls.bubbleColorPicker.value = tv.userBubble || '#1d3557';
    uiEls.bubbleSwatches.querySelectorAll('.swatch-dot').forEach((dot) => {
      dot.classList.toggle('active', dot.dataset.color === (tv.userBubble || '').toLowerCase());
    });

    uiEls.fontSizeSlider.value = String(tv.fontSize || 15);
    uiEls.fontSizeVal.textContent = `${tv.fontSize || 15}px`;
    uiEls.radiusSlider.value = String(tv.radius ?? 14);
    uiEls.radiusVal.textContent = `${tv.radius ?? 14}px`;
    uiEls.fullWidthToggle.checked = Boolean(tv.fullWidth);
    if (document.activeElement !== uiEls.inlineCssInput) {
      uiEls.inlineCssInput.value = uiState.inlineCss || '';
    }

    renderBgGallery();
    renderSkinsList();
  }

  function scheduleSaveUiConfig() {
    clearTimeout(saveConfigTimer);
    saveConfigTimer = setTimeout(async () => {
      try {
        const res = await fetch('/api/ui/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            background: uiState.background,
            themeVars: uiState.themeVars,
            inlineCss: uiState.inlineCss,
          }),
        });
        if (res.ok) {
          const data = await res.json();
          uiState = { ...uiState, ...data };
        }
      } catch {
        // ignore
      }
    }, 280);
  }

  async function activateSkinOnServer(skinId, skinTypeHint = '') {
    try {
      const res = await fetch('/api/ui/activate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ skinId }),
      });
      const data = await res.json();
      if (!res.ok) {
        showToast(data.error || 'Không thể kích hoạt giao diện');
        return;
      }
      uiState = { ...uiState, ...data };

      if (skinId && (skinTypeHint === 'html' || data.activeSkinType === 'html')) {
        showToast('Đang chuyển sang giao diện HTML mới...');
        setTimeout(() => { window.location.href = '/'; }, 250);
        return;
      }

      if (!skinId && isSafeOrDefaultUrl) {
        window.history.replaceState({}, '', '/');
      }

      applyUiToDom();
      syncUiControlsFromState();
      showToast(skinId ? `Đã bật: ${data.activeSkinName}` : 'Đã quay về giao diện gốc');
    } catch {
      showToast('Lỗi kết nối khi đổi giao diện');
    }
  }

  async function uploadSkinCode({ name, content, id = '' }) {
    try {
      const res = await fetch('/api/ui/skin', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, content, id, activate: true }),
      });
      const data = await res.json();
      if (!res.ok) {
        showToast(data.error || 'Lỗi lưu file giao diện');
        return;
      }
      uiState = { ...uiState, ...data };
      const saved = data.savedSkin;

      if (saved && saved.type === 'html') {
        showToast(`Đã lưu ${saved.name}! Đang mở giao diện mới...`);
        setTimeout(() => { window.location.href = '/'; }, 350);
        return;
      }

      applyUiToDom();
      syncUiControlsFromState();
      showToast(`Đã áp dụng giao diện: ${saved ? saved.name : name}`);
    } catch {
      showToast('Không thể tải file UI lên server');
    }
  }

  async function loadUiStateFromServer() {
    try {
      const res = await fetch('/api/ui');
      if (!res.ok) return;
      const data = await res.json();
      uiState = { ...uiState, ...data };
      if (data.serverBootId && app.setServerBootId) {
        app.setServerBootId(data.serverBootId);
      }
      if (data.versionLabel && uiEls.versionBadge) {
        uiEls.versionBadge.textContent = data.versionLabel;
      }
      applyUiToDom();
      syncUiControlsFromState();
    } catch {
      // ignore
    }
  }

  function setUiModalOpen(open) {
    uiEls.backdrop.classList.toggle('open', open);
    uiEls.backdrop.setAttribute('aria-hidden', String(!open));
    if (open) {
      if (app.closeOverlaysForModal) app.closeOverlaysForModal();
      syncUiControlsFromState();
    }
  }

  uiEls.openTopBtn.addEventListener('click', () => setUiModalOpen(true));
  uiEls.openSettingsBtn.addEventListener('click', () => setUiModalOpen(true));
  uiEls.closeBtn.addEventListener('click', () => setUiModalOpen(false));
  uiEls.backdrop.addEventListener('click', (e) => {
    if (e.target === uiEls.backdrop) setUiModalOpen(false);
  });

  uiEls.disableBannerBtn.addEventListener('click', async () => {
    await fetch('/api/ui/activate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ skinId: '' }),
    }).catch(() => {});
    window.location.href = '/';
  });

  uiEls.tabs.addEventListener('click', (e) => {
    const btn = e.target.closest('.ui-tab-btn');
    if (!btn) return;
    const tab = btn.dataset.tab;
    uiEls.tabs.querySelectorAll('.ui-tab-btn').forEach((b) => b.classList.toggle('active', b === btn));
    uiEls.paneBg.classList.toggle('active', tab === 'bg');
    uiEls.paneCode.classList.toggle('active', tab === 'code');
    uiEls.paneTweak.classList.toggle('active', tab === 'tweak');
  });

  uiEls.presetGrid.addEventListener('click', (e) => {
    const card = e.target.closest('.preset-card');
    if (!card) return;
    const mode = card.dataset.mode;
    if (mode === 'none') {
      uiState.background.mode = 'none';
    } else {
      uiState.background.mode = 'preset';
      uiState.background.preset = card.dataset.preset || 'aurora';
    }
    applyUiToDom();
    syncUiControlsFromState();
    scheduleSaveUiConfig();
  });

  uiEls.triggerBgUploadBtn.addEventListener('click', () => uiEls.bgFileInput.click());
  uiEls.bgFileInput.addEventListener('change', async () => {
    const file = uiEls.bgFileInput.files && uiEls.bgFileInput.files[0];
    uiEls.bgFileInput.value = '';
    if (!file) return;
    showToast('Đang tải ảnh nền lên server...');
    try {
      const res = await fetch('/api/ui/background', {
        method: 'POST',
        headers: {
          'Content-Type': file.type || 'image/jpeg',
          'X-Filename': encodeURIComponent(file.name || 'wallpaper.jpg'),
        },
        body: file,
      });
      const data = await res.json();
      if (!res.ok) {
        showToast(data.error || 'Tải ảnh thất bại');
        return;
      }
      uiState = { ...uiState, ...data };
      applyUiToDom();
      syncUiControlsFromState();
      showToast('Đã đặt ảnh nền mới!');
    } catch {
      showToast('Lỗi kết nối khi tải ảnh lên server');
    }
  });

  uiEls.applyBgUrlBtn.addEventListener('click', () => {
    const url = sanitizeCssUrlClient(uiEls.bgUrlInput.value);
    if (!url || !/^https?:\/\//i.test(url)) {
      showToast('Hãy dán đường dẫn ảnh hợp lệ (https://...)');
      return;
    }
    uiState.background.mode = 'url';
    uiState.background.imageUrl = url;
    applyUiToDom();
    syncUiControlsFromState();
    scheduleSaveUiConfig();
    showToast('Đã áp dụng ảnh nền từ URL');
  });

  uiEls.bgDimSlider.addEventListener('input', () => {
    uiState.background.dim = Number(uiEls.bgDimSlider.value);
    uiEls.bgDimVal.textContent = `${uiState.background.dim}%`;
    applyUiToDom();
    scheduleSaveUiConfig();
  });

  uiEls.cardOpacitySlider.addEventListener('input', () => {
    uiState.background.cardOpacity = Number(uiEls.cardOpacitySlider.value);
    uiEls.cardOpacityVal.textContent = `${uiState.background.cardOpacity}%`;
    applyUiToDom();
    scheduleSaveUiConfig();
  });

  uiEls.bgBlurSlider.addEventListener('input', () => {
    uiState.background.blur = Number(uiEls.bgBlurSlider.value);
    uiEls.bgBlurVal.textContent = `${uiState.background.blur}px`;
    applyUiToDom();
    scheduleSaveUiConfig();
  });

  uiEls.skinUploadZone.addEventListener('click', () => uiEls.skinFileInput.click());
  uiEls.skinFileInput.addEventListener('change', async () => {
    const file = uiEls.skinFileInput.files && uiEls.skinFileInput.files[0];
    uiEls.skinFileInput.value = '';
    if (!file) return;
    try {
      const content = await file.text();
      editingSkinId = '';
      await uploadSkinCode({ name: file.name, content });
    } catch {
      showToast('Không thể đọc file vừa chọn');
    }
  });

  uiEls.deactivateSkinBtn.addEventListener('click', () => activateSkinOnServer(''));

  uiEls.saveCodeAsSkinBtn.addEventListener('click', async () => {
    const name = uiEls.skinEditorName.value.trim() || 'custom-ui.css';
    const content = uiEls.skinEditorCode.value;
    if (!content.trim()) {
      showToast('Hãy dán nội dung code trước khi lưu');
      return;
    }
    await uploadSkinCode({ name, content, id: editingSkinId });
  });

  uiEls.clearSkinEditorBtn.addEventListener('click', () => {
    editingSkinId = '';
    uiEls.skinEditorName.value = 'new-theme.css';
    uiEls.skinEditorCode.value = '';
    showToast('Đã tạo khung soạn mới');
  });

  const AI_CSS_PROMPT = `Hãy viết cho tôi 1 file giao diện .css hoàn chỉnh cho ứng dụng web mobile "Pocket AGY" (v1.1).
Chỉ xuất ra nội dung CSS hợp lệ để tôi lưu thành file .css và upload lên ứng dụng.

Các biến :root và class có sẵn của Pocket AGY để bạn tùy biến:
- Biến gốc (:root):
  --bg-app, --bg-surface, --bg-elevated, --bg-input, --bg-user, --bg-code,
  --border, --border-subtle, --text-main, --text-muted, --text-dim,
  --accent, --accent-hover, --danger, --success, --warning,
  --radius-lg, --radius-md, --radius-sm
- Cấu trúc class chính:
  body, .app-shell, .top-bar, .top-bar-header, .top-bar-main,
  .brand-title, .version-pill, .session-pill, .header-tool-dock, .header-status-strip, .summary-line,
  .slot-chip, .token-badge-btn (.warn, .danger), .token-popover,
  .tab-bar-strip, .open-tabs-scroll, .tab-pill (.active), .tab-run-spinner,
  .chat-viewport, .msg-item.user, .user-bubble, .user-attachments-list,
  .msg-item.assistant, .assistant-card, .subagent-card-badge,
  details.agent-logs, .md-body, .code-block-wrap, .live-status-bar,
  .bottom-dock, .slash-menu-popup, .quick-bar, .subagent-quick-pill,
  .quick-pill, .pending-attachments-bar, .attachment-chip, .attach-btn, .prompt-input,
  .action-btn.send, .action-btn.stop

Phong cách tôi muốn: [MÔ TẢ PHONG CÁCH CỦA BẠN Ở ĐÂY]`;

  const AI_HTML_PROMPT = `Hãy viết cho tôi 1 file .html độc lập duy nhất (gồm cả HTML, CSS, JS nội tuyến) làm giao diện mobile hoàn chỉnh cho ứng dụng "Pocket AGY" (v1.1).
Kết nối đúng bộ API sẵn có trên cùng domain:

1. Thư viện Markdown cục bộ: <script src="/marked.min.js"><\/script>
2. Quản lý Đa Tab & Nhánh hội thoại:
   - GET /api/tabs?includeActive=1 | GET /api/tabs?id=<tabId>&activate=1
   - POST /api/tabs | PATCH /api/tabs | DELETE /api/tabs?id=<tabId>
   - POST /api/tabs/branch ({ tabId, forkKey, direction }) | POST /api/tabs/fork ({ tabId, upToMessageId })
3. Models, Subagents & Điều phối đa Agent:
   - GET /api/models(?refresh=1) | POST /api/models/custom | DELETE /api/models/custom?id=...
   - GET /api/subagents | POST /api/subagents | DELETE /api/subagents?id=...
   - GET /api/coord/status?tabId=...
4. Upload File Đính kèm (stream tới 50MB/file):
   - POST /api/attachments | DELETE /api/attachments?id=... | GET /api/attachments/stats | POST /api/attachments/cleanup
5. Chat SSE Đa luồng, /btw & Context Window Token:
   - POST /api/chat -> SSE ("status" | "agy" | "coord" | "stderr" | "error" | "done")
   - POST /api/btw | GET /api/btw?tabId=... | POST /api/btw/stop
   - GET /api/turn/status?tabId=<tabId> | GET /api/turn/stream?turnId=<turnId>&since=<lastSeq>
   - POST /api/stop ({ tabId, turnId }) | POST /api/reset ({ tabId }) | POST /api/server/restart
6. Luôn có 1 nút nhỏ gọi POST /api/ui/activate với body {"skinId":""} rồi chuyển về "/" để quay lại giao diện gốc (hoặc mở "/?default=1").

Phong cách giao diện tôi muốn: [MÔ TẢ Ý TƯỞNG GIAO DIỆN MỚI CỦA BẠN Ở ĐÂY]`;

  uiEls.copyCssPromptBtn.addEventListener('click', async () => {
    const ok = await copyTextReliable(AI_CSS_PROMPT);
    showToast(ok ? 'Đã chép Prompt tạo file .CSS!' : 'Không thể chép tự động');
  });

  uiEls.copyHtmlPromptBtn.addEventListener('click', async () => {
    const ok = await copyTextReliable(AI_HTML_PROMPT);
    showToast(ok ? 'Đã chép Prompt tạo Full UI .HTML!' : 'Không thể chép tự động');
  });

  uiEls.accentSwatches.addEventListener('click', (e) => {
    const dot = e.target.closest('.swatch-dot');
    if (!dot) return;
    uiState.themeVars.accent = dot.dataset.color;
    applyUiToDom();
    syncUiControlsFromState();
    scheduleSaveUiConfig();
  });

  uiEls.accentColorPicker.addEventListener('input', () => {
    uiState.themeVars.accent = uiEls.accentColorPicker.value;
    applyUiToDom();
    scheduleSaveUiConfig();
  });

  uiEls.bubbleSwatches.addEventListener('click', (e) => {
    const dot = e.target.closest('.swatch-dot');
    if (!dot) return;
    uiState.themeVars.userBubble = dot.dataset.color;
    applyUiToDom();
    syncUiControlsFromState();
    scheduleSaveUiConfig();
  });

  uiEls.bubbleColorPicker.addEventListener('input', () => {
    uiState.themeVars.userBubble = uiEls.bubbleColorPicker.value;
    applyUiToDom();
    scheduleSaveUiConfig();
  });

  uiEls.fontSizeSlider.addEventListener('input', () => {
    uiState.themeVars.fontSize = Number(uiEls.fontSizeSlider.value);
    uiEls.fontSizeVal.textContent = `${uiState.themeVars.fontSize}px`;
    applyUiToDom();
    scheduleSaveUiConfig();
  });

  uiEls.radiusSlider.addEventListener('input', () => {
    uiState.themeVars.radius = Number(uiEls.radiusSlider.value);
    uiEls.radiusVal.textContent = `${uiState.themeVars.radius}px`;
    applyUiToDom();
    scheduleSaveUiConfig();
  });

  uiEls.fullWidthToggle.addEventListener('change', () => {
    uiState.themeVars.fullWidth = uiEls.fullWidthToggle.checked;
    applyUiToDom();
    scheduleSaveUiConfig();
  });

  uiEls.inlineCssInput.addEventListener('input', () => {
    uiState.inlineCss = uiEls.inlineCssInput.value;
    applyUiToDom();
    scheduleSaveUiConfig();
  });

  uiEls.resetAllUiBtn.addEventListener('click', async () => {
    try {
      const res = await fetch('/api/ui/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resetDefault: true }),
      });
      const data = await res.json();
      if (res.ok) {
        uiState = { ...uiState, ...data };
        applyUiToDom();
        syncUiControlsFromState();
        showToast('Đã khôi phục giao diện mặc định');
      }
    } catch {
      showToast('Lỗi khi khôi phục mặc định');
    }
  });

  loadUiStateFromServer();
})();
