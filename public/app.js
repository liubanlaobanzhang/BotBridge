let snapshot = null;
let currentSettings = null;
let logs = [];
let wxChats = [];
let personas = [];
let selectedPersonaKey = 'agy';
let authStatus = null;
let pending2fa = null;
let sseSource = null;
let agyModels = [];

// F-06: 自动为所有同源写请求附带 X-CSRF-Token 头
function getCsrfToken() {
  try {
    const parts = (document.cookie || '').split(';');
    for (const part of parts) {
      const idx = part.indexOf('=');
      if (idx <= 0) continue;
      if (part.slice(0, idx).trim() === 'bot_csrf') {
        return decodeURIComponent(part.slice(idx + 1).trim());
      }
    }
  } catch {}
  return authStatus?.csrfToken || '';
}

(function installCsrfFetchWrapper() {
  const nativeFetch = window.fetch.bind(window);
  window.fetch = function(input, init) {
    const urlStr = typeof input === 'string' ? input : (input && input.url ? input.url : '');
    const method = ((init && init.method) || (input && input.method) || 'GET').toUpperCase();
    const isSameOriginApi =
      urlStr.startsWith('/api/') ||
      (window.location && urlStr.startsWith(window.location.origin + '/api/'));
    if (isSameOriginApi && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
      const headers = new Headers((init && init.headers) || undefined);
      const token = getCsrfToken();
      if (token && !headers.has('X-CSRF-Token')) {
        headers.set('X-CSRF-Token', token);
      }
      return nativeFetch(input, { ...(init || {}), headers });
    }
    return nativeFetch(input, init);
  };
})();

// 统一委托绑定静态 HTML 控件（零内联 onclick/onchange，满足严格 CSP script-src 'self'）
document.addEventListener('click', (ev) => {
  const target = ev.target instanceof Element ? ev.target : null;
  if (!target) return;

  const backdrop = target.getAttribute('data-backdrop-close');
  if (backdrop === 'wx-discover') {
    window.closeWxDiscoverModal();
    return;
  }

  const btn = target.closest('[data-switch-tab], [data-anchor-target], [data-save-visual-msg], [data-action]');
  if (!btn) return;

  const tabTarget = btn.getAttribute('data-switch-tab');
  const anchorTarget = btn.getAttribute('data-anchor-target');
  if (tabTarget) {
    switchTab(tabTarget);
    if (anchorTarget) window.scrollToAnchor(anchorTarget);
    return;
  }
  if (anchorTarget) {
    window.scrollToAnchor(anchorTarget, btn);
    return;
  }

  const saveMsg = btn.getAttribute('data-save-visual-msg');
  if (saveMsg) {
    void window.saveVisualSettings(saveMsg);
    return;
  }

  const action = btn.getAttribute('data-action');
  switch (action) {
    case 'open-wx-discover':
      window.openWxDiscoverModal();
      break;
    case 'close-wx-discover':
      window.closeWxDiscoverModal();
      break;
    case 'load-memory-scopes':
      void window.loadMemoryScopes();
      break;
    case 'toggle-memory-global':
      void window.toggleMemoryGlobal();
      break;
    case 'toggle-memory-approval':
      void window.toggleMemoryApproval();
      break;
    case 'add-memory-entry':
      void window.addMemoryEntry();
      break;
    case 'save-raw-diary':
      void window.saveRawDiary();
      break;
    case 'load-pending-memories':
      void window.loadPendingMemories();
      break;
    case 'run-dreaming-now':
      void window.runDreamingNow();
      break;
    case 'switch-mem-wiki-tab':
      window.switchMemoryWikiTab(btn.getAttribute('data-wiki-tab') || 'index');
      break;
    case 'revoke-scope-memories':
      void window.revokeScopeMemories();
      break;
  }
});

document.addEventListener('change', (ev) => {
  const el = ev.target instanceof Element ? ev.target : null;
  if (!el) return;
  if (el.getAttribute('data-action') === 'change-memory-scope') {
    void window.loadMemoryScope(el.value);
  }
});

window.switchSettingsMode = function(mode) {
  if (mode === 'json') {
    switchTab('settings');
    if (currentSettings) {
      document.getElementById('settings-editor').value = JSON.stringify(currentSettings, null, 2);
    }
    window.scrollToAnchor('sec-sys-json');
  } else {
    switchTab('settings');
    window.scrollToAnchor('sec-eng-agy');
  }
};

window.activateAnchorSection = function(sectionId, btnEl) {
  let resolvedId = sectionId;
  let thSubtab = null;
  if (resolvedId === 'sec-th-decision') resolvedId = 'sec-eng-decision';
  else if (resolvedId === 'sec-th-memory') resolvedId = 'sec-mem-params';
  else if (resolvedId === 'sec-th-chats') {
    resolvedId = 'sec-th-members';
    thSubtab = 'chats';
  }
  const target = document.getElementById(resolvedId);
  if (!target) return;
  const layout = target.closest('.anchor-layout');
  if (layout) {
    layout.querySelectorAll(':scope > .anchor-content > .anchor-section').forEach(sec => {
      sec.hidden = sec.id !== resolvedId;
    });
    const nav = btnEl ? btnEl.closest('.anchor-nav') : layout.querySelector('.anchor-nav');
    if (nav) {
      nav.querySelectorAll('.anchor-link').forEach(a => {
        a.classList.remove('active');
        a.removeAttribute('aria-current');
      });
      const activeBtn = btnEl || Array.from(nav.querySelectorAll('.anchor-link')).find(a =>
        a.getAttribute('data-anchor-target') === resolvedId
      );
      if (activeBtn) {
        activeBtn.classList.add('active');
        activeBtn.setAttribute('aria-current', 'page');
      }
    }
  } else {
    target.hidden = false;
  }
  if (resolvedId === 'sec-th-members') {
    if (thSubtab && typeof window.switchThresholdSubtab === 'function') {
      window.switchThresholdSubtab(thSubtab);
    }
    if (typeof window.renderChatThresholdEditor === 'function') window.renderChatThresholdEditor();
    if (typeof window.populateMemberGroupSelect === 'function') window.populateMemberGroupSelect();
    if (typeof window.loadThresholdMembers === 'function') window.loadThresholdMembers(false);
  }
  if (resolvedId === 'sec-sys-stickers' && typeof window.loadStickers === 'function') {
    void window.loadStickers();
  }
  if (resolvedId === 'sec-eng-live') {
    if (typeof window.populateVoiceTestChats === 'function') window.populateVoiceTestChats();
    if (typeof window.syncVoiceProviderUi === 'function') window.syncVoiceProviderUi();
    if (typeof window.syncAllEffortPickers === 'function') window.syncAllEffortPickers();
  }
  if (resolvedId === 'sec-sys-json' && currentSettings) {
    const ed = document.getElementById('settings-editor');
    if (ed && document.activeElement !== ed) {
      ed.value = JSON.stringify(currentSettings, null, 2);
    }
  }
  if (typeof window.syncSettingsSaveBarVisibility === 'function') {
    window.syncSettingsSaveBarVisibility();
  }
};
window.scrollToAnchor = window.activateAnchorSection;

window.openWxDiscoverModal = function() {
  const modal = document.getElementById('wx-discover-modal');
  if (!modal) return;
  modal.classList.add('open');
  if (!wxChats || wxChats.length === 0) {
    const btn = document.getElementById('btn-load-wx-chats');
    if (btn && !btn.disabled) btn.click();
  }
};

window.closeWxDiscoverModal = function() {
  const modal = document.getElementById('wx-discover-modal');
  if (modal) modal.classList.remove('open');
};

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    window.closeWxDiscoverModal();
  }
});

const AGY_EFFORT_ORDER = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];
const AGY_EFFORT_LABELS = {
  none: 'none (关闭)',
  low: 'low (低)',
  medium: 'medium (中)',
  high: 'high (高)',
  xhigh: 'xhigh (极高)',
  max: 'max (最高)',
};

function isOrchestratorModel(m) {
  return /orchestrator/i.test(m?.id || '') || /orchestrator/i.test(m?.label || '');
}

function parseAgyModelId(id) {
  const raw = String(id || '').trim();
  const idx = raw.lastIndexOf('-');
  if (idx > 0) {
    const suffix = raw.slice(idx + 1).toLowerCase();
    if (AGY_EFFORT_ORDER.includes(suffix)) {
      return { baseId: raw.slice(0, idx), effort: suffix };
    }
  }
  return { baseId: raw, effort: '' };
}

function stripEffortFromLabel(label) {
  return String(label || '')
    .replace(/\s*\((none|low|medium|high|xhigh|max)\)\s*$/i, '')
    .trim();
}

function getGroupedAgyModels() {
  const map = new Map();
  for (const m of agyModels) {
    if (!m || !m.id || isOrchestratorModel(m)) continue;
    const { baseId, effort } = parseAgyModelId(m.id);
    let group = map.get(baseId);
    if (!group) {
      group = { baseId, label: stripEffortFromLabel(m.label) || baseId, efforts: [] };
      map.set(baseId, group);
    }
    if (effort && !group.efforts.includes(effort)) {
      group.efforts.push(effort);
    }
  }
  for (const group of map.values()) {
    group.efforts.sort((a, b) => AGY_EFFORT_ORDER.indexOf(a) - AGY_EFFORT_ORDER.indexOf(b));
  }
  return Array.from(map.values());
}

function getDefaultEffortForGroup(group, preferred) {
  if (!group || group.efforts.length === 0) return '';
  if (preferred && group.efforts.includes(preferred)) return preferred;
  if (group.efforts.includes('low')) return 'low';
  return group.efforts[0];
}

const EFFORT_SHORT_LABELS = {
  '': '默认',
  none: '关闭',
  minimal: '极低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最高',
};

function makeSvgIcon(pathD, viewBox = '0 0 24 24', size = 18) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', viewBox);
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', pathD);
  svg.appendChild(path);
  return svg;
}

function cleanModelOptionLabel(opt) {
  if (!opt) return '';
  const raw = String(opt.textContent || opt.value || '').trim();
  return raw.replace(/\s*\([^()]+\)\s*$/, '').trim() || raw;
}

function getEffortShortLabel(opt) {
  if (!opt) return '-';
  const key = String(opt.value || '').toLowerCase();
  if (Object.prototype.hasOwnProperty.call(EFFORT_SHORT_LABELS, key)) {
    return EFFORT_SHORT_LABELS[key];
  }
  return String(opt.textContent || opt.value || '-').trim();
}

const codexPickerInstances = new WeakMap();
const supportsNativePopover = typeof HTMLElement !== 'undefined' && 'showPopover' in HTMLElement.prototype;

function closeCodexPopover(pop) {
  if (!pop) return;
  pop.classList.remove('is-open');
  if (supportsNativePopover) {
    try {
      if (pop.matches(':popover-open')) pop.hidePopover();
    } catch {}
  }
  const trig = pop._codexTrigger;
  if (trig) trig.setAttribute('aria-expanded', 'false');
}

function closeAllCodexPopovers(exceptPop = null) {
  document.querySelectorAll('.codex-popover').forEach((pop) => {
    if (pop === exceptPop) return;
    if (pop.classList.contains('is-open') || (supportsNativePopover && pop.matches(':popover-open'))) {
      closeCodexPopover(pop);
    }
  });
}

function positionCodexPopover(triggerEl, popoverEl) {
  if (!triggerEl || !popoverEl) return;
  const r = triggerEl.getBoundingClientRect();
  const margin = 12;
  const popW = Math.min(280, Math.max(240, window.innerWidth - margin * 2));
  popoverEl.style.width = popW + 'px';
  // Measure actual height cleanly; open ABOVE trigger by default
  const popH = popoverEl.offsetHeight || 140;
  let left = r.right - popW;
  left = Math.max(margin, Math.min(window.innerWidth - popW - margin, left));
  let top = r.top - popH - 8;
  if (top < margin && (window.innerHeight - r.bottom - margin) > (r.top - margin)) {
    top = r.bottom + 8;
  }
  top = Math.max(margin, Math.min(window.innerHeight - popH - margin, top));
  popoverEl.style.left = Math.round(left) + 'px';
  popoverEl.style.top = Math.round(top) + 'px';
}

document.addEventListener('pointerdown', (ev) => {
  const target = ev.target;
  document.querySelectorAll('.codex-popover').forEach((pop) => {
    const isOpen = pop.classList.contains('is-open') || (supportsNativePopover && pop.matches(':popover-open'));
    if (!isOpen) return;
    const trig = pop._codexTrigger;
    if (pop.contains(target) || (trig && trig.contains(target))) return;
    closeCodexPopover(pop);
  });
});

document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape') {
    const hasOpen = Array.from(document.querySelectorAll('.codex-popover')).some((pop) =>
      pop.classList.contains('is-open') || (supportsNativePopover && pop.matches(':popover-open'))
    );
    if (hasOpen) {
      ev.stopPropagation();
      closeAllCodexPopovers();
    }
  }
}, true);

window.addEventListener('resize', () => closeAllCodexPopovers(), { passive: true });
window.addEventListener('scroll', (ev) => {
  const target = ev.target;
  if (target instanceof Element && target.closest('.codex-popover')) return;
  closeAllCodexPopovers();
}, { capture: true, passive: true });

window.mountCodexPicker = function({
  modelSelect = null,
  effortSelect,
  customInput = null,
  hostEl,
  mode = 'row',
  rowTitle = '',
  rowDesc = '',
  defaultEffort = 'low',
  staticModelLabel = '',
}) {
  if (!effortSelect || !hostEl) return null;
  let inst = codexPickerInstances.get(effortSelect);
  if (!inst) {
    effortSelect.classList.add('effort-select-native');
    if (modelSelect) modelSelect.classList.add('effort-select-native');

    const root = document.createElement('div');
    root.className = mode === 'row' ? 'codex-setting-row' : 'codex-pill-wrap';

    let rowTitleEl = null;
    let rowDescEl = null;
    if (mode === 'row') {
      const copy = document.createElement('div');
      copy.className = 'codex-setting-copy';
      rowTitleEl = document.createElement('div');
      rowTitleEl.className = 'codex-setting-title';
      rowTitleEl.textContent = rowTitle || '模型与思考强度';
      copy.appendChild(rowTitleEl);
      if (rowDesc) {
        rowDescEl = document.createElement('div');
        rowDescEl.className = 'codex-setting-desc';
        rowDescEl.textContent = rowDesc;
        copy.appendChild(rowDescEl);
      }
      root.appendChild(copy);
    }

    const card = document.createElement('div');
    card.className = 'codex-card';

    // Main slider view
    const mainView = document.createElement('div');
    mainView.className = 'codex-main-view';

    const top = document.createElement('div');
    top.className = 'codex-top';

    const boltBtn = document.createElement('button');
    boltBtn.type = 'button';
    boltBtn.className = 'codex-icon-btn';
    boltBtn.title = '切换至最低思考强度';
    boltBtn.setAttribute('aria-label', '最低思考强度');
    boltBtn.appendChild(makeSvgIcon('M13 2 3 14h9l-1 8 10-12h-9l1-8z', '0 0 24 24', 15));

    const titleEl = document.createElement('div');
    titleEl.className = 'codex-effort-title';

    const resetBtn = document.createElement('button');
    resetBtn.type = 'button';
    resetBtn.className = 'codex-icon-btn';
    resetBtn.title = '恢复默认思考强度';
    resetBtn.setAttribute('aria-label', '恢复默认思考强度');
    resetBtn.appendChild(makeSvgIcon('M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5', '0 0 24 24', 14));

    top.append(boltBtn, titleEl, resetBtn);

    const modelRow = document.createElement('div');
    modelRow.className = 'codex-model-row';
    let modelBtn = null;
    let modelBtnText = null;
    let modelStaticEl = null;
    if (modelSelect || customInput) {
      modelBtn = document.createElement('button');
      modelBtn.type = 'button';
      modelBtn.className = 'codex-model-btn';
      modelBtnText = document.createElement('span');
      modelBtn.append(modelBtnText, makeSvgIcon('m9 18 6-6-6-6', '0 0 24 24', 13));
      modelRow.appendChild(modelBtn);
    } else if (staticModelLabel) {
      modelStaticEl = document.createElement('div');
      modelStaticEl.className = 'codex-model-static';
      modelStaticEl.textContent = staticModelLabel;
      modelRow.appendChild(modelStaticEl);
    }

    const sliderRow = document.createElement('div');
    sliderRow.className = 'codex-slider-row';

    const track = document.createElement('div');
    track.className = 'codex-track';
    const fill = document.createElement('div');
    fill.className = 'codex-track-fill';
    const dotsWrap = document.createElement('div');
    dotsWrap.className = 'codex-track-dots';
    const thumb = document.createElement('button');
    thumb.type = 'button';
    thumb.className = 'codex-thumb';
    thumb.setAttribute('role', 'slider');
    thumb.setAttribute('aria-label', '思考强度滑块');
    track.append(fill, dotsWrap, thumb);

    const maxBtn = document.createElement('button');
    maxBtn.type = 'button';
    maxBtn.className = 'codex-max-btn';
    maxBtn.title = '切换至最高思考强度';
    maxBtn.setAttribute('aria-label', '最高思考强度');
    maxBtn.appendChild(makeSvgIcon('M18.178 8c5.096 0 5.096 8 0 8-5.095 0-7.133-8-12.739-8-4.585 0-4.585 8 0 8 5.606 0 7.644-8 12.74-8z', '0 0 24 24', 15));

    sliderRow.append(track, maxBtn);
    mainView.append(top, modelRow, sliderRow);

    // Inline model list view inside popover card (matching minimalist screenshot)
    const modelPanel = document.createElement('div');
    modelPanel.className = 'codex-model-panel';
    const backBtn = document.createElement('button');
    backBtn.type = 'button';
    backBtn.className = 'codex-model-header-btn';
    backBtn.title = '返回思考强度滑块';
    backBtn.append(document.createTextNode('推荐模型'));
    const modelList = document.createElement('div');
    modelList.className = 'codex-model-list';
    modelPanel.append(backBtn, modelList);

    if (customInput) {
      const customBox = document.createElement('div');
      customBox.className = 'codex-custom-box';
      const customLbl = document.createElement('label');
      customLbl.className = 'codex-custom-label';
      if (customInput.id) customLbl.setAttribute('for', customInput.id);
      customLbl.textContent = '自定义模型 ID（可选）';
      const customRow = document.createElement('div');
      customRow.className = 'codex-custom-row';
      const doneBtn = document.createElement('button');
      doneBtn.type = 'button';
      doneBtn.className = 'compact primary';
      doneBtn.textContent = '完成';
      doneBtn.addEventListener('click', () => {
        card.classList.remove('is-picking-model');
        inst.sync();
        if (popoverEl && (popoverEl.classList.contains('is-open') || (supportsNativePopover && popoverEl.matches(':popover-open')))) {
          positionCodexPopover(pillTrigger, popoverEl);
        }
      });
      customRow.append(customInput, doneBtn);
      customBox.append(customLbl, customRow);
      modelPanel.appendChild(customBox);

      customInput.addEventListener('input', () => {
        inst.sync();
      });
      customInput.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') {
          ev.preventDefault();
          card.classList.remove('is-picking-model');
          inst.sync();
        }
      });
    }

    card.append(mainView, modelPanel);

    const pillTrigger = document.createElement('button');
    pillTrigger.type = 'button';
    pillTrigger.className = 'codex-pill-trigger';
    pillTrigger.setAttribute('aria-expanded', 'false');
    const pillModelEl = document.createElement('span');
    pillModelEl.className = 'codex-pill-model';
    const pillEffortEl = document.createElement('span');
    pillEffortEl.className = 'codex-pill-effort';
    pillTrigger.append(pillModelEl, pillEffortEl, makeSvgIcon('m6 9 6 6 6-6', '0 0 24 24', 14));

    const popoverEl = document.createElement('div');
    popoverEl.className = 'codex-popover';
    if (supportsNativePopover) {
      popoverEl.setAttribute('popover', 'manual');
    }
    popoverEl._codexTrigger = pillTrigger;
    popoverEl.appendChild(card);

    pillTrigger.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const isOpen = popoverEl.classList.contains('is-open') || (supportsNativePopover && popoverEl.matches(':popover-open'));
      closeAllCodexPopovers(popoverEl);
      if (isOpen) {
        closeCodexPopover(popoverEl);
        return;
      }
      card.classList.remove('is-picking-model');
      inst.sync();
      popoverEl.classList.add('is-open');
      if (supportsNativePopover) {
        try { popoverEl.showPopover(); } catch {}
      }
      pillTrigger.setAttribute('aria-expanded', 'true');
      positionCodexPopover(pillTrigger, popoverEl);
      requestAnimationFrame(() => positionCodexPopover(pillTrigger, popoverEl));
    });

    if (mode === 'row') {
      const rightWrap = document.createElement('div');
      rightWrap.className = 'codex-pill-wrap';
      rightWrap.append(pillTrigger, popoverEl);
      root.appendChild(rightWrap);
    } else {
      root.append(pillTrigger, popoverEl);
    }

    hostEl.appendChild(root);

    const getOptions = () => Array.from(effortSelect.options);

    const getDisplayedModelName = () => {
      const customVal = customInput ? String(customInput.value || '').trim() : '';
      if (customVal) return customVal;
      if (modelSelect) {
        const mOpt = modelSelect.options[Math.max(0, modelSelect.selectedIndex)];
        return cleanModelOptionLabel(mOpt) || '选择模型';
      }
      return inst.staticModelLabel || '模型';
    };

    const setGeometry = (fraction, totalCount, previewIdx) => {
      const f = Math.max(0, Math.min(1, fraction));
      const pct = `calc(15px + (100% - 30px) * ${f})`;
      thumb.style.left = pct;
      fill.style.width = `calc(${pct} + 15px)`;
      dotsWrap.querySelectorAll('.codex-dot').forEach((d, i) => {
        const dotF = totalCount <= 1 ? 0.5 : i / (totalCount - 1);
        d.classList.toggle('is-covered', dotF <= f + 0.001);
      });
      const opts = getOptions();
      const idx = previewIdx !== undefined ? previewIdx : effortSelect.selectedIndex;
      const curOpt = opts[Math.max(0, Math.min(opts.length - 1, idx))];
      const label = curOpt ? getEffortShortLabel(curOpt) : '-';
      titleEl.textContent = label;
      maxBtn.classList.toggle('is-active', opts.length > 0 && idx === opts.length - 1);
      const hasCustom = Boolean(customInput && String(customInput.value || '').trim());
      pillEffortEl.textContent = opts.length > 0 && !hasCustom ? label : (hasCustom && !modelSelect ? label : '');
    };

    const commitIndex = (idx) => {
      const opts = getOptions();
      if (!opts.length || effortSelect.disabled) return;
      const clamped = Math.max(0, Math.min(opts.length - 1, idx));
      const nextVal = opts[clamped].value;
      if (effortSelect.value !== nextVal) {
        effortSelect.value = nextVal;
        effortSelect.dispatchEvent(new Event('change', { bubbles: true }));
      } else {
        inst.sync();
      }
    };

    const fractionFromClientX = (clientX) => {
      const r = track.getBoundingClientRect();
      const usable = Math.max(1, r.width - 30);
      return Math.max(0, Math.min(1, (clientX - r.left - 15) / usable));
    };

    let dragging = false;
    const onPointerDown = (ev) => {
      const opts = getOptions();
      if (effortSelect.disabled || opts.length <= 1) return;
      ev.preventDefault();
      dragging = true;
      track.classList.add('is-dragging');
      try { track.setPointerCapture(ev.pointerId); } catch {}
      const f = fractionFromClientX(ev.clientX);
      const nearest = Math.round(f * (opts.length - 1));
      setGeometry(f, opts.length, nearest);
    };
    const onPointerMove = (ev) => {
      if (!dragging) return;
      const opts = getOptions();
      if (opts.length <= 1) return;
      const f = fractionFromClientX(ev.clientX);
      const nearest = Math.round(f * (opts.length - 1));
      setGeometry(f, opts.length, nearest);
    };
    const onPointerUp = (ev) => {
      if (!dragging) return;
      dragging = false;
      track.classList.remove('is-dragging');
      try { track.releasePointerCapture(ev.pointerId); } catch {}
      const opts = getOptions();
      if (opts.length <= 1) return;
      const f = fractionFromClientX(ev.clientX);
      const nearest = Math.round(f * (opts.length - 1));
      commitIndex(nearest);
      inst.sync();
    };
    track.addEventListener('pointerdown', onPointerDown);
    track.addEventListener('pointermove', onPointerMove);
    track.addEventListener('pointerup', onPointerUp);
    track.addEventListener('pointercancel', onPointerUp);

    thumb.addEventListener('keydown', (ev) => {
      const opts = getOptions();
      if (effortSelect.disabled || opts.length <= 1) return;
      const cur = Math.max(0, effortSelect.selectedIndex);
      if (ev.key === 'ArrowRight' || ev.key === 'ArrowUp') { ev.preventDefault(); commitIndex(cur + 1); }
      else if (ev.key === 'ArrowLeft' || ev.key === 'ArrowDown') { ev.preventDefault(); commitIndex(cur - 1); }
      else if (ev.key === 'Home') { ev.preventDefault(); commitIndex(0); }
      else if (ev.key === 'End') { ev.preventDefault(); commitIndex(opts.length - 1); }
    });

    boltBtn.addEventListener('click', () => commitIndex(0));
    maxBtn.addEventListener('click', () => {
      const opts = getOptions();
      if (opts.length) commitIndex(opts.length - 1);
    });
    resetBtn.addEventListener('click', () => {
      const opts = getOptions();
      if (!opts.length) return;
      let idx = opts.findIndex((o) => o.value === inst.defaultEffort);
      if (idx < 0) idx = opts.findIndex((o) => o.value === '');
      if (idx < 0) idx = 0;
      commitIndex(idx);
    });

    if (modelBtn && (modelSelect || customInput)) {
      modelBtn.addEventListener('click', () => {
        inst.rebuildModelList();
        card.classList.add('is-picking-model');
        requestAnimationFrame(() => positionCodexPopover(pillTrigger, popoverEl));
      });
      backBtn.addEventListener('click', () => {
        card.classList.remove('is-picking-model');
        requestAnimationFrame(() => positionCodexPopover(pillTrigger, popoverEl));
      });
      if (modelSelect) {
        modelSelect.addEventListener('change', () => inst.sync());
      }
    }
    effortSelect.addEventListener('change', () => inst.sync());

    inst = {
      root,
      card,
      defaultEffort,
      staticModelLabel,
      rowTitleEl,
      rowDescEl,
      rebuildModelList() {
        modelList.textContent = '';
        if (!modelSelect) return;
        const hasCustom = Boolean(customInput && String(customInput.value || '').trim());
        Array.from(modelSelect.options).forEach((opt) => {
          const btn = document.createElement('button');
          btn.type = 'button';
          const isSel = !hasCustom && opt.value === modelSelect.value;
          btn.className = 'codex-model-option' + (isSel ? ' is-selected' : '');
          btn.title = opt.value;
          const lbl = document.createElement('span');
          lbl.className = 'codex-model-opt-label';
          lbl.textContent = cleanModelOptionLabel(opt);
          btn.appendChild(lbl);
          if (isSel) {
            const check = makeSvgIcon('M20 6 9 17l-5-5', '0 0 24 24', 15);
            btn.appendChild(check);
          }
          btn.addEventListener('click', () => {
            if (customInput && customInput.value) {
              customInput.value = '';
              customInput.dispatchEvent(new Event('input', { bubbles: true }));
            }
            if (modelSelect.value !== opt.value) {
              modelSelect.value = opt.value;
              modelSelect.dispatchEvent(new Event('change', { bubbles: true }));
            }
            card.classList.remove('is-picking-model');
            inst.sync();
            requestAnimationFrame(() => positionCodexPopover(pillTrigger, popoverEl));
          });
          modelList.appendChild(btn);
        });
      },
      sync() {
        const opts = getOptions();
        const count = opts.length;
        const disabled = Boolean(effortSelect.disabled || count <= 1);
        thumb.disabled = Boolean(effortSelect.disabled || count === 0);
        boltBtn.disabled = disabled;
        maxBtn.disabled = disabled;
        resetBtn.disabled = Boolean(effortSelect.disabled || count === 0);

        const sig = opts.map((o) => `${o.value}:${o.textContent}`).join('|');
        if (dotsWrap.dataset.sig !== sig) {
          dotsWrap.dataset.sig = sig;
          dotsWrap.textContent = '';
          if (count > 1) {
            for (let i = 0; i < count; i++) {
              const d = document.createElement('span');
              d.className = 'codex-dot';
              const dotF = i / (count - 1);
              d.style.left = `calc(15px + (100% - 30px) * ${dotF})`;
              dotsWrap.appendChild(d);
            }
          }
        }

        const idx = count > 0 ? Math.max(0, effortSelect.selectedIndex) : 0;
        const f = count <= 1 ? 0.5 : idx / (count - 1);
        setGeometry(f, count, idx);
        thumb.setAttribute('aria-valuemin', '0');
        thumb.setAttribute('aria-valuemax', String(Math.max(0, count - 1)));
        thumb.setAttribute('aria-valuenow', String(idx));
        const curOpt = opts[idx];
        thumb.setAttribute('aria-valuetext', curOpt ? getEffortShortLabel(curOpt) : '-');

        const mName = getDisplayedModelName();
        pillModelEl.textContent = mName;
        if (modelBtnText) modelBtnText.textContent = mName;
        if (modelStaticEl && inst.staticModelLabel) modelStaticEl.textContent = inst.staticModelLabel;
      },
    };
    codexPickerInstances.set(effortSelect, inst);
  }
  if (staticModelLabel) inst.staticModelLabel = staticModelLabel;
  if (rowDesc && inst.rowDescEl) inst.rowDescEl.textContent = rowDesc;
  inst.sync();
  return inst;
};

window.syncEffortSegmented = function(selectEl) {
  if (!selectEl || selectEl.tagName !== 'SELECT') return;
  const host = selectEl.parentElement;
  if (!host) return;
  const id = selectEl.id;
  if (id === 'agy-effort') {
    window.mountCodexPicker({
      modelSelect: document.getElementById('agy-model-select'),
      effortSelect: selectEl,
      customInput: document.getElementById('agy-model-custom'),
      hostEl: document.getElementById('agy-codex-mount') || host,
      mode: 'row',
      rowTitle: '基座模型',
      defaultEffort: 'low',
    });
    return;
  }
  if (id === 'live-thinking') {
    window.mountCodexPicker({
      modelSelect: document.getElementById('live-model-preset'),
      effortSelect: selectEl,
      customInput: document.getElementById('live-model-custom'),
      hostEl: document.getElementById('live-codex-mount') || host,
      mode: 'row',
      rowTitle: 'Gemini Live 模型',
      defaultEffort: 'minimal',
    });
    return;
  }
  if (id === 'wb-cfg-default-effort') {
    window.mountCodexPicker({
      modelSelect: document.getElementById('wb-cfg-default-model'),
      effortSelect: selectEl,
      hostEl: document.getElementById('wb-cfg-codex-mount') || host,
      mode: 'row',
      rowTitle: '审批预填默认模型',
      rowDesc: '打开审批弹窗时默认选中的模型与思考强度',
      defaultEffort: 'low',
    });
    return;
  }
  if (id === 'mem-dream-effort') {
    const prov = document.getElementById('mem-dream-provider')?.value === 'agy' ? 'Antigravity CLI 副槽位' : 'AI Studio API';
    const customM = (document.getElementById('mem-dream-model')?.value || '').trim();
    window.mountCodexPicker({
      effortSelect: selectEl,
      hostEl: host,
      mode: 'row',
      rowTitle: 'Dreaming 思考强度',
      defaultEffort: '',
      staticModelLabel: customM || prov,
    });
    return;
  }
  const staticLbl = id === 'ais-thinking'
    ? (document.getElementById('ais-model')?.value || 'AI Studio API')
    : '';
  window.mountCodexPicker({
    effortSelect: selectEl,
    hostEl: host,
    mode: 'row',
    rowTitle: '思考强度',
    defaultEffort: 'low',
    staticModelLabel: staticLbl,
  });
};

window.syncAllEffortPickers = function() {
  ['agy-effort', 'ais-thinking', 'live-thinking', 'mem-dream-effort', 'wb-cfg-default-effort'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) window.syncEffortSegmented(el);
  });
};

['ais-model', 'mem-dream-provider', 'mem-dream-model'].forEach((id) => {
  const el = document.getElementById(id);
  if (!el) return;
  el.addEventListener('input', () => window.syncAllEffortPickers());
  el.addEventListener('change', () => window.syncAllEffortPickers());
});

function syncAgyEffortSelect(preferredEffort) {
  const sel = document.getElementById('agy-model-select');
  const effSel = document.getElementById('agy-effort');
  const effWrap = document.getElementById('agy-effort-wrap');
  if (!sel || !effSel) return;
  const baseId = sel.value;
  const groups = getGroupedAgyModels();
  const group = groups.find(g => g.baseId === baseId);
  if (group && group.efforts.length === 0) {
    effSel.textContent = '';
    if (effWrap) effWrap.style.display = 'none';
  } else {
    const list = group && group.efforts.length > 0 ? group.efforts : ['low', 'medium', 'high', 'xhigh'];
    const chosen = list.includes(preferredEffort) ? preferredEffort : (list.includes('low') ? 'low' : list[0]);
    effSel.textContent = '';
    for (const e of list) {
      const opt = document.createElement('option');
      opt.value = e;
      opt.textContent = AGY_EFFORT_LABELS[e] || e;
      effSel.appendChild(opt);
    }
    effSel.value = chosen;
    if (effWrap) effWrap.style.display = '';
    window.syncEffortSegmented(effSel);
  }
  updateAgyResolvedPreview();
}

function updateAgyResolvedPreview() {
  const el = document.getElementById('agy-resolved-model-preview');
  if (!el) return;
  const custom = (document.getElementById('agy-model-custom')?.value || '').trim();
  if (custom) {
    el.textContent = `当前生效模型 ID（自定义）: ${custom}`;
    return;
  }
  const baseId = document.getElementById('agy-model-select')?.value || '';
  const effWrap = document.getElementById('agy-effort-wrap');
  const eff = effWrap && effWrap.style.display !== 'none' ? (document.getElementById('agy-effort')?.value || '') : '';
  const fullId = baseId && eff ? `${baseId}-${eff}` : baseId;
  el.textContent = fullId ? `当前组合模型 ID: ${fullId}` : '';
}

function renderAgyModelOptions(selectedId, preferredEffort) {
  const sel = document.getElementById('agy-model-select');
  const customInput = document.getElementById('agy-model-custom');
  if (!sel) return;
  const cur = selectedId || currentSettings?.agy?.model || 'gemini-helium-low';
  const parsed = parseAgyModelId(cur);
  const groups = getGroupedAgyModels();
  const matched = groups.find(g => g.baseId === parsed.baseId);
  const renderGroups = groups.slice();
  if (!matched && parsed.baseId && !isOrchestratorModel({ id: parsed.baseId, label: parsed.baseId })) {
    renderGroups.unshift({
      baseId: parsed.baseId,
      label: `${parsed.baseId} (当前)`,
      efforts: parsed.effort ? [parsed.effort] : [],
    });
  }
  sel.textContent = '';
  for (const g of renderGroups) {
    const opt = document.createElement('option');
    opt.value = g.baseId;
    opt.textContent = `${g.label} (${g.baseId})`;
    sel.appendChild(opt);
  }
  if (customInput && cur && !matched && groups.length > 0 && isOrchestratorModel({ id: cur, label: cur })) {
    customInput.value = cur;
  } else {
    sel.value = parsed.baseId;
  }
  syncAgyEffortSelect(parsed.effort || preferredEffort || currentSettings?.agy?.effort || 'low');
}

document.getElementById('agy-model-select')?.addEventListener('change', () => {
  const curEff = document.getElementById('agy-effort')?.value || '';
  syncAgyEffortSelect(curEff);
});
document.getElementById('agy-effort')?.addEventListener('change', updateAgyResolvedPreview);
document.getElementById('agy-model-custom')?.addEventListener('input', updateAgyResolvedPreview);

async function loadAgyModels(force = false) {
  const btn = document.getElementById('btn-refresh-agy-models');
  if (btn && force) {
    btn.disabled = true;
    btn.textContent = '拉取中...';
  }
  try {
    const res = await fetch('/api/agy/models' + (force ? '?refresh=1' : ''));
    const data = await res.json();
    if (data.ok && Array.isArray(data.items)) {
      agyModels = data.items.filter(m => !isOrchestratorModel(m));
      renderAgyModelOptions(currentSettings?.agy?.model, currentSettings?.agy?.effort);
      if (force) toast(`已刷新 ${agyModels.length} 个 Antigravity CLI 可用模型`);
    } else if (force) {
      toast('刷新模型列表失败: ' + (data.error || '未知错误'));
    }
  } catch (err) {
    if (force) toast('刷新模型列表失败: ' + err.message);
  } finally {
    if (btn && force) {
      btn.disabled = false;
      btn.textContent = '刷新模型列表';
    }
  }
}

// --- Base64URL helpers for WebAuthn Passkey ---
function b64uToBuf(b64u) {
  const pad = '='.repeat((4 - (b64u.length % 4)) % 4);
  const b64 = (b64u + pad).replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
}

function bufToB64u(buf) {
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.byteLength; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function toast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show');
  setTimeout(() => el.classList.remove('show'), 2800);
}

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/`/g, '&#96;');
}

function formatDisplayName(name, fallbackId) {
  const raw = String(name ?? '');
  const stripped = raw.replace(/[\s\u200B-\u200F\u202A-\u202E\u2060-\u206F\u3164\uFEFF\uFFA0]+/g, '');
  if (stripped.length > 0) return raw.trim();
  const id = String(fallbackId ?? '').trim();
  return id ? `空白昵称 (${id.slice(0, 12)})` : '空白昵称';
}

function fmtTime(ts) {
  if (!ts) return '-';
  return new Date(ts).toLocaleTimeString('zh-CN', { hour12: false });
}

function fmtNum(n) {
  return Number(n || 0).toLocaleString('zh-CN');
}

function fmtResetTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return '重置: ' + d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
}

function fmtContextRatio(lastInputTokens) {
  if (!lastInputTokens || lastInputTokens <= 0) return '-';
  const ctxWin = Number(currentSettings?.context?.contextWindowTokens) || 1000000;
  const pct = (lastInputTokens / ctxWin) * 100;
  return `${pct.toFixed(1)}%`;
}

function fmtDuration(ms) {
  const v = Number(ms);
  if (!Number.isFinite(v) || v <= 0) return '-';
  if (v < 1000) return `${Math.round(v)} ms`;
  return `${(v / 1000).toFixed(2)} s`;
}

function avgDuration(totalMs, count) {
  const c = Number(count || 0);
  const t = Number(totalMs || 0);
  if (c <= 0 || t <= 0) return null;
  return t / c;
}

// --- Theme Toggle (two-state smart system-sync per Modern Web Guidance) ---
const themeMeta = document.querySelector('meta[name="color-scheme"]');
const themeColorMeta = document.getElementById('meta-theme-color');
const themeMedia = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;

function getSystemScheme() {
  return themeMedia && themeMedia.matches ? 'dark' : 'light';
}

function getRenderedScheme() {
  const val = themeMeta?.content;
  if (val === 'light' || val === 'dark') return val;
  return getSystemScheme();
}

function syncThemeMetaAndUi() {
  const rendered = getRenderedScheme();
  if (themeColorMeta) themeColorMeta.content = rendered === 'dark' ? '#0F1512' : '#F6F7F5';
  const btn = document.getElementById('btn-theme-toggle');
  if (btn) {
    const nextLabel = rendered === 'dark' ? '切换到浅色模式' : '切换到深色模式';
    btn.setAttribute('aria-label', nextLabel);
    btn.title = nextLabel;
  }
}

document.getElementById('btn-theme-toggle')?.addEventListener('click', () => {
  const target = getRenderedScheme() === 'dark' ? 'light' : 'dark';
  const sys = getSystemScheme();
  try {
    if (target === sys) {
      localStorage.removeItem('color-scheme');
      if (themeMeta) themeMeta.content = 'light dark';
    } else {
      localStorage.setItem('color-scheme', target);
      if (themeMeta) themeMeta.content = target;
    }
  } catch {
    if (themeMeta) themeMeta.content = target === sys ? 'light dark' : target;
  }
  syncThemeMetaAndUi();
});

if (themeMedia) {
  themeMedia.addEventListener('change', () => syncThemeMetaAndUi());
}

window.addEventListener('storage', (e) => {
  if (e.key !== 'color-scheme') return;
  const val = e.newValue === 'light' || e.newValue === 'dark' ? e.newValue : 'light dark';
  if (themeMeta) themeMeta.content = val;
  syncThemeMetaAndUi();
});

syncThemeMetaAndUi();

// --- State-aware sticky header fallback for browsers without scroll-state queries ---
(function initStickyHeaderFallback() {
  const sentinel = document.getElementById('topbar-sentinel');
  const header = document.getElementById('topbar-sticky');
  if (!sentinel || !header || !('IntersectionObserver' in window)) return;
  if (window.CSS && CSS.supports && CSS.supports('container-type', 'scroll-state')) return;
  const obs = new IntersectionObserver((entries) => {
    const e = entries[0];
    header.classList.toggle('is-stuck', !e.isIntersecting);
  }, { threshold: 0 });
  obs.observe(sentinel);
})();

// --- Runtime Details Popover wiring + non-anchor-positioning fallback ---
(function initRuntimePopover() {
  const trigger = document.getElementById('btn-runtime-popover');
  const pop = document.getElementById('runtime-popover');
  if (!trigger || !pop) return;
  pop.addEventListener('toggle', (ev) => {
    const isOpen = ev.newState === 'open';
    trigger.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
    if (isOpen && (!window.CSS || !CSS.supports || !CSS.supports('position-area', 'block-end'))) {
      const t = trigger.getBoundingClientRect();
      const p = pop.getBoundingClientRect();
      const below = t.bottom + 10 + p.height <= window.innerHeight;
      const top = below ? t.bottom + 10 : Math.max(8, t.top - p.height - 10);
      const left = Math.max(12, Math.min(t.right - p.width, window.innerWidth - p.width - 12));
      pop.style.top = `${top}px`;
      pop.style.left = `${left}px`;
    }
  });
})();

// --- Smart Sticky-Bottom Log Scroll State (full-logs only; mini-logs is newest-on-top) ---
const logScrollState = {
  'full-logs': { stickToBottom: true, unread: 0, programmatic: false },
};

function updateLogJumpBtn(id) {
  const state = logScrollState[id];
  const btn = document.getElementById('jump-' + id);
  if (!state || !btn) return;
  if (state.stickToBottom) {
    btn.hidden = true;
  } else {
    btn.hidden = false;
    btn.textContent = state.unread > 0 ? `↓ ${state.unread} 条新日志` : '↓ 回到底部';
  }
}

function scrollLogToBottom(id, resetUnread = true) {
  const el = document.getElementById(id);
  const state = logScrollState[id];
  if (!el || !state || el.clientHeight === 0) return;
  state.programmatic = true;
  el.scrollTop = el.scrollHeight;
  if (resetUnread) state.unread = 0;
  state.stickToBottom = true;
  updateLogJumpBtn(id);
  requestAnimationFrame(() => {
    state.programmatic = false;
  });
}

['full-logs'].forEach((id) => {
  const el = document.getElementById(id);
  const btn = document.getElementById('jump-' + id);
  if (el) {
    el.addEventListener('scroll', () => {
      const state = logScrollState[id];
      if (!state || state.programmatic || el.clientHeight === 0) return;
      const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 44;
      if (nearBottom) {
        state.stickToBottom = true;
        state.unread = 0;
      } else {
        state.stickToBottom = false;
      }
      updateLogJumpBtn(id);
    }, { passive: true });
  }
  if (btn) {
    btn.addEventListener('click', () => scrollLogToBottom(id, true));
  }
});

const mainTabButtons = Array.from(document.querySelectorAll('.tabs > .tab[data-tab]'));
const mainTabsContainer = document.querySelector('.tabs');
function updateTabsScrollFade() {
  if (!mainTabsContainer) return;
  const atEnd = mainTabsContainer.scrollLeft + mainTabsContainer.clientWidth >= mainTabsContainer.scrollWidth - 4;
  mainTabsContainer.classList.toggle('scrolled-end', atEnd);
}
if (mainTabsContainer) {
  mainTabsContainer.addEventListener('scroll', updateTabsScrollFade, { passive: true });
  window.addEventListener('resize', updateTabsScrollFade, { passive: true });
  requestAnimationFrame(updateTabsScrollFade);
}

function switchTab(name, focusSelected = false) {
  if (!name) return;
  let legacyAnchor = null;
  if (name === 'engine') { name = 'settings'; legacyAnchor = 'sec-eng-agy'; }
  else if (name === 'thresholds') { name = 'settings'; legacyAnchor = 'sec-eng-decision'; }
  else if (name === 'system') { name = 'settings'; legacyAnchor = 'sec-sys-wx'; }
  mainTabButtons.forEach(b => {
    const isSel = b.dataset.tab === name;
    b.classList.toggle('active', isSel);
    b.setAttribute('aria-selected', isSel ? 'true' : 'false');
    b.tabIndex = isSel ? 0 : -1;
    if (isSel) {
      if (typeof b.scrollIntoView === 'function') {
        try { b.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' }); } catch {}
      }
      if (focusSelected) b.focus();
    }
  });
  document.querySelectorAll('.tab-pane').forEach(p => p.classList.toggle('active', p.id === 'tab-' + name));
  if (name === 'sessions') {
    requestAnimationFrame(() => {
      const idx = findSessionSlideIndexByChatId(activeSessionChatId);
      scrollToSessionIndex(idx >= 0 ? idx : 0, false);
    });
  }
  if (name === 'logs' && logScrollState['full-logs'].stickToBottom) {
    requestAnimationFrame(() => scrollLogToBottom('full-logs', true));
  }
  if (name === 'memory' && typeof window.loadMemoryScopes === 'function') {
    window.loadMemoryScopes();
  }
  if (name === 'workbench') {
    if (typeof renderWorkbench === 'function') renderWorkbench();
    if (typeof fillWorkbenchSettingsForm === 'function') fillWorkbenchSettingsForm();
    if (typeof loadWorkbenchSystemPrompt === 'function') void loadWorkbenchSystemPrompt();
  }
  if (name === 'stats') {
    if (typeof window.refreshStatsTab === 'function') {
      void window.refreshStatsTab(true);
    }
  }
  if (name === 'settings') {
    if (legacyAnchor) window.activateAnchorSection(legacyAnchor);
    if (typeof window.renderChatThresholdEditor === 'function') window.renderChatThresholdEditor();
    if (typeof window.populateMemberGroupSelect === 'function') window.populateMemberGroupSelect();
    const memSec = document.getElementById('sec-th-members');
    if (memSec && !memSec.hidden && typeof window.loadThresholdMembers === 'function') {
      window.loadThresholdMembers(false);
    }
    const jsonSec = document.getElementById('sec-sys-json');
    if (jsonSec && !jsonSec.hidden && currentSettings) {
      const ed = document.getElementById('settings-editor');
      if (ed && document.activeElement !== ed) {
        ed.value = JSON.stringify(currentSettings, null, 2);
      }
    }
    if (typeof window.syncSettingsSaveBarVisibility === 'function') {
      window.syncSettingsSaveBarVisibility();
    }
  }
}

mainTabButtons.forEach((btn, idx) => {
  btn.tabIndex = btn.classList.contains('active') ? 0 : -1;
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  btn.addEventListener('keydown', (e) => {
    let nextIdx = -1;
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % mainTabButtons.length;
    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + mainTabButtons.length) % mainTabButtons.length;
    if (nextIdx >= 0) {
      e.preventDefault();
      const target = mainTabButtons[nextIdx];
      switchTab(target.dataset.tab, true);
    }
  });
});

function renderAuthStatus() {
  if (!authStatus) return;
  const dot = document.getElementById('dot-auth');
  const txt = document.getElementById('txt-auth');
  const btnLogout = document.getElementById('btn-logout');
  const secText = document.getElementById('sec-status-text');

  if (authStatus.bypassedByLocal) {
    dot.className = 'dot ok';
    txt.textContent = '本地连接免密';
    btnLogout.style.display = 'none';
  } else if (authStatus.authenticated) {
    dot.className = 'dot ok';
    const expStr = authStatus.expiresAt ? fmtTime(authStatus.expiresAt) : '3h';
    txt.textContent = `远程已验证 (过期 ${expStr})`;
    btnLogout.style.display = 'inline-flex';
  } else {
    dot.className = 'dot warn';
    txt.textContent = '等待远程验证';
    btnLogout.style.display = 'none';
  }

  secText.textContent =
    `当前来源: ${authStatus.isLocal ? '本地回环 (自动免密)' : `远程 (${authStatus.clientIp})`} | ` +
    `管理密码: ${authStatus.passwordSet ? '已设置' : '未设置'} | ` +
    `已绑定 Passkey: ${authStatus.passkeyCount} 个 | ` +
    `Token 有效期: ${Math.round((authStatus.tokenTtlSeconds || 10800) / 3600)} 小时`;

  const pkList = document.getElementById('passkey-list');
  const keys = authStatus.passkeys || [];
  pkList.textContent = '';
  if (!keys.length) {
    const empty = document.createElement('div');
    empty.className = 'subtext';
    empty.style.marginTop = '8px';
    empty.textContent = authStatus.remoteLoginBlockedNoPasskey
      ? '尚未绑定 Passkey：远程密码登录当前已 fail-closed 拦截，请先从本机/SSH 隧道绑定 Passkey'
      : '尚未绑定 Passkey（绑定后远程登录将启用两步验证）';
    pkList.appendChild(empty);
  } else {
    for (const k of keys) {
      const row = document.createElement('div');
      row.className = 'passkey-item';
      const info = document.createElement('div');
      const strong = document.createElement('strong');
      strong.textContent = k.name || '';
      const tm = document.createElement('span');
      tm.className = 'subtext';
      tm.style.marginLeft = '8px';
      tm.textContent = fmtTime(k.createdAt);
      info.append(strong, tm);

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'danger';
      delBtn.style.padding = '3px 10px';
      delBtn.style.fontSize = '12px';
      delBtn.textContent = '删除';
      delBtn.addEventListener('click', () => {
        void window.deletePasskey(encodeURIComponent(k.id));
      });

      row.append(info, delBtn);
      pkList.appendChild(row);
    }
  }
}

function redirectToLogin() {
  const next = (window.location.pathname || '/') + (window.location.search || '');
  const target = next && next !== '/login' ? `/login?next=${encodeURIComponent(next)}` : '/login';
  window.location.replace(target);
}

function renderHeader() {
  if (!snapshot) return;
  const dotBot = document.getElementById('dot-bot');
  const txtBot = document.getElementById('txt-bot');
  dotBot.className = 'dot ' + (snapshot.running ? 'ok' : 'warn');
  txtBot.textContent = snapshot.running ? '监听运行中' : '已暂停';

  const dotWx = document.getElementById('dot-wx');
  const txtWx = document.getElementById('txt-wx');
  dotWx.className = 'dot ' + (snapshot.wxConnected ? 'ok' : 'err');
  txtWx.textContent = snapshot.wxConnected
    ? `wx 已连接 (${snapshot.me?.nickname || '已登录'})`
    : 'wx 未连接';

  const dotBackend = document.getElementById('dot-backend');
  const backend = snapshot.activeBackend || 'agy';
  dotBackend.className = 'dot ' + (backend === 'dsh' ? 'warn' : 'ok');
  document.getElementById('txt-model').textContent = backend === 'dsh'
    ? `替班中 (DeepSeek Harness): ${snapshot.activeModelLabel}`
    : backend === 'aistudio'
      ? `AI Studio API: ${snapshot.activeModelLabel}`
      : `Antigravity CLI: ${snapshot.agyModel} ${snapshot.agySandbox ? '(Sandbox 禁终端)' : ''}`;

  const selBackend = document.getElementById('backend-select');
  if (selBackend && document.activeElement !== selBackend) {
    selBackend.value = backend;
  }

  const lnSep = document.getElementById('sep-latenight');
  const lnBadge = document.getElementById('badge-latenight');
  if (snapshot.lateNightActive) {
    if (lnSep) lnSep.style.display = 'inline';
    lnBadge.style.display = 'inline-flex';
    lnBadge.style.color = 'var(--accent)';
    document.getElementById('txt-latenight').textContent = `深夜巡检 (${snapshot.lateNightWindow})`;
  } else {
    if (lnSep) lnSep.style.display = 'none';
    lnBadge.style.display = 'none';
  }

  const dotDec = document.getElementById('dot-dec');
  const txtDec = document.getElementById('txt-dec');
  if (snapshot.decisionReady) {
    dotDec.className = 'dot ok';
    txtDec.textContent = `Decision: ${snapshot.decisionModel}`;
  } else {
    dotDec.className = 'dot warn';
    txtDec.textContent = snapshot.decisionProvider === 'gemini-decision'
      ? 'Decision: 未填 Key (agy 兜底)'
      : 'Decision: agy 模式';
  }

  const dotRuntime = document.getElementById('dot-runtime');
  if (dotRuntime) {
    const hasWarn = backend === 'dsh' || !snapshot.decisionReady || !snapshot.wxConnected;
    dotRuntime.className = 'dot ' + (!snapshot.wxConnected ? 'err' : hasWarn ? 'warn' : 'ok');
  }

  const popHot = document.getElementById('pop-hotmount');
  if (popHot) popHot.textContent = snapshot.agyHotMountEnabled ? '已开启' : '已关闭';
  const popPool = document.getElementById('pop-fastpool');
  if (popPool) popPool.textContent = `${snapshot.fastReplyPoolReady ?? 0} / ${snapshot.fastReplyPoolSize ?? 0} 就绪`;
  const popMem = document.getElementById('pop-memory');
  if (popMem) popMem.textContent = snapshot.memoryEnabled ? '运行中' : '已暂停';
  const popLn = document.getElementById('pop-latenight-win');
  if (popLn) popLn.textContent = snapshot.lateNightWindow || '未启用';

  const btnToggle = document.getElementById('btn-toggle');
  const toggleLabel = snapshot.running ? '暂停监听' : '启动监听';
  const labelSpan = btnToggle.querySelector('.btn-label');
  if (labelSpan) labelSpan.textContent = toggleLabel;
  else btnToggle.textContent = toggleLabel;
  btnToggle.className = snapshot.running ? 'danger is-running' : 'primary';
  btnToggle.setAttribute('aria-label', toggleLabel);
  btnToggle.title = toggleLabel;
}

function renderUsage() {
  const panel = document.getElementById('usage-panel');
  const sub = document.getElementById('usage-subtitle');
  const metaStrip = document.getElementById('usage-meta-strip');
  if (!snapshot) return;

  const acc = snapshot.accountUsage || { groups: [], fetchedAt: null, error: null };
  const bot = snapshot.botUsage || {};

  if (acc.error) {
    sub.textContent = `账户额度刷新异常: ${acc.error}`;
    sub.style.color = 'var(--red)';
  } else {
    sub.textContent = '实时引擎配置、近期回复延迟与账户剩余额度';
    sub.style.color = '';
  }

  if (metaStrip) {
    const rawLabel = String(snapshot.activeModelLabel || '-').trim();
    const labelMatch = rawLabel.match(/^(.*?)\s*\[([^\]]+)\]$/);
    const engineName = labelMatch ? labelMatch[1].trim() : rawLabel;
    const engineId = labelMatch ? labelMatch[2].trim() : '';

    const poolReady = Number(snapshot.fastReplyPoolReady ?? 0);
    const poolSize = Number(snapshot.fastReplyPoolSize ?? 0);
    const poolDotCls = poolSize > 0 ? (poolReady >= poolSize ? 'ok' : 'warn') : '';

    const lnActive = Boolean(snapshot.lateNightActive);
    const updatedText = acc.error
      ? '刷新异常'
      : acc.fetchedAt
        ? fmtTime(acc.fetchedAt)
        : '待拉取';

    metaStrip.innerHTML = `
      <div class="runtime-cell">
        <span class="runtime-cell-label">当前主引擎</span>
        <span class="runtime-cell-val" title="${escapeHtml(rawLabel)}">
          <span class="val-text">${escapeHtml(engineName)}</span>
        </span>
        ${engineId ? `<span class="runtime-cell-sub" title="${escapeHtml(engineId)}">${escapeHtml(engineId)}</span>` : ''}
      </div>
      <div class="runtime-cell">
        <span class="runtime-cell-label">Antigravity 状态</span>
        <span class="runtime-cell-val">
          <span class="dot ${snapshot.agyHotMountEnabled ? 'ok' : ''}"></span>
          <span class="val-text">${snapshot.agyHotMountEnabled ? '正常' : '异常'}</span>
        </span>
      </div>
      <div class="runtime-cell">
        <span class="runtime-cell-label">备用线程</span>
        <span class="runtime-cell-val">
          <span class="dot ${poolDotCls}"></span>
          <span class="val-text">${poolSize-poolReady} / ${poolSize}</span>
        </span>
      </div>
      <div class="runtime-cell">
        <span class="runtime-cell-label">长期记忆</span>
        <span class="runtime-cell-val">
          <span class="dot ${snapshot.memoryEnabled ? 'ok' : ''}"></span>
          <span class="val-text">${snapshot.memoryEnabled ? '开启' : '已暂停'}</span>
        </span>
      </div>
      <div class="runtime-cell">
        <span class="runtime-cell-label">深夜巡检</span>
        <span class="runtime-cell-val ${lnActive ? 'is-active' : ''}">
          <span class="dot ${lnActive ? 'ok' : ''}"></span>
          <span class="val-text">${escapeHtml(snapshot.lateNightWindow || '未启用')}</span>
        </span>
      </div>
      <div class="runtime-cell">
        <span class="runtime-cell-label">更新时间</span>
        <span class="runtime-cell-val ${acc.error ? 'is-err' : ''}">
          <span class="val-text">${escapeHtml(updatedText)}</span>
        </span>
      </div>
    `;
  }

  const cols = [];

  // 1. 最近 10 次平均回复用时核心统计列（Decision 保持今日累计平均）
  function recentWindowAvg(list) {
    if (!Array.isArray(list)) return { avg: null, n: 0 };
    const valid = list.filter(v => Number.isFinite(v) && v > 0).slice(-10);
    if (!valid.length) return { avg: null, n: 0 };
    const sum = valid.reduce((a, b) => a + b, 0);
    return { avg: sum / valid.length, n: valid.length };
  }

  const totalRecent = recentWindowAvg(bot.recentReplyDurationsMs);
  const agyRecent = recentWindowAvg(bot.recentAgyReplyDurationsMs);
  const aisRecent = recentWindowAvg(bot.recentAiStudioReplyDurationsMs);
  const dshRecent = recentWindowAvg(bot.recentDshReplyDurationsMs);
  const decAvg = avgDuration(bot.decisionTotalDurationMs, bot.decisionDurationCount);
  const allTpsRecent = recentWindowAvg(bot.recentOutputTps);
  const agyTpsRecent = recentWindowAvg(bot.recentAgyOutputTps);
  const aisTpsRecent = recentWindowAvg(bot.recentAiStudioOutputTps);
  const dshTpsRecent = recentWindowAvg(bot.recentDshOutputTps);
  const liveTpsVal = Number.isFinite(bot.latestOutputTps) && bot.latestOutputTps > 0
    ? bot.latestOutputTps
    : allTpsRecent.avg;
  const backendShort = { agy: 'AGY', aistudio: 'AI Studio', dsh: 'DSH' };
  const liveTpsSource = bot.latestOutputTpsBackend
    ? `${backendShort[bot.latestOutputTpsBackend] || bot.latestOutputTpsBackend}${bot.latestOutputTpsAt ? ` | ${fmtTime(bot.latestOutputTpsAt)}` : ''}`
    : '等待输出样本';
  const fmtTps = (v) => (Number.isFinite(v) && v > 0 ? `${v.toFixed(1)} tok/s` : '-');

  cols.push(`
    <div class="telemetry-col">
      <div class="telemetry-label">Gemini 最近 10 次平均回复用时</div>
      <div class="telemetry-hero accent">${fmtDuration(totalRecent.avg)}</div>
      <div class="telemetry-rows">
        <div class="telemetry-kv"><span>DeepSeek 平均用时 (近 ${dshRecent.n} 次)</span><strong>${fmtDuration(dshRecent.avg)}</strong></div>
        <div class="telemetry-kv"><span>Decision 今日平均耗时</span><strong>${fmtDuration(decAvg)}</strong></div>
      </div>
    </div>
  `);

  cols.push(`
    <div class="telemetry-col">
      <div class="telemetry-label">实时输出速度 (TPS)</div>
      <div class="telemetry-hero accent">${fmtTps(liveTpsVal)}</div>
      <div class="telemetry-rows">
        <div class="telemetry-kv"><span>近 ${allTpsRecent.n} 次综合均速</span><strong>${fmtTps(allTpsRecent.avg)}</strong></div>
        <div class="telemetry-kv"><span>AGY / DSH / AI Studio</span><strong>${agyTpsRecent.avg ? agyTpsRecent.avg.toFixed(1) : '-'} / ${dshTpsRecent.avg ? dshTpsRecent.avg.toFixed(1) : '-'} / ${aisTpsRecent.avg ? aisTpsRecent.avg.toFixed(1) : '-'}</strong></div>
        <div class="telemetry-kv"><span>最近更新</span><strong>${escapeHtml(liveTpsSource)}</strong></div>
      </div>
    </div>
  `);

  if (typeof updateLiveStatsKpis === 'function') {
    updateLiveStatsKpis();
  }

  // 2. 账户剩余额度分组
  for (const g of acc.groups || []) {
    const rows = (g.buckets || []).map(b => {
      const pct = Math.max(0, Math.min(100, Math.round((b.remainingFraction ?? 0) * 100)));
      const cls = pct <= 10 ? 'err' : pct <= 30 ? 'warn' : '';
      return `
        <div style="margin-top:10px;">
          <div class="telemetry-kv" style="font-size:var(--text-sm);">
            <span>${escapeHtml(b.window === '5h' ? '5 小时剩余额度' : b.window === 'weekly' ? '每周剩余额度' : b.name)}</span>
            <strong>${pct}%</strong>
          </div>
          <div class="quota-bar-bg"><div class="quota-bar-fill ${cls}" style="width:${pct}%"></div></div>
          ${b.resetTime ? `<div class="subtext" style="margin-top:3px;font-size:var(--text-xs);">${escapeHtml(fmtResetTime(b.resetTime))}</div>` : ''}
        </div>
      `;
    }).join('');
    cols.push(`
      <div class="telemetry-col">
        <div class="telemetry-label">${escapeHtml(g.name)}</div>
        ${rows}
      </div>
    `);
  }

  // 3. 今日消耗与 Token 统计（本地自然日 00:00 自动归零）
  cols.push(`
    <div class="telemetry-col">
      <div class="telemetry-label">本机器人今日调用  ${bot.usageDate ? ` (${escapeHtml(bot.usageDate)})` : ''}</div>
      <div class="telemetry-rows" style="margin-top:8px;">
        <div class="telemetry-kv"><span>Antigravity</span><strong>${fmtNum(bot.agyCalls)} 次 | ${fmtNum(bot.agyTotalTokens)} tok</strong></div>
        <div class="telemetry-kv"><span>DeepSeek Harness</span><strong>${fmtNum(bot.dshCalls)} 次 | ${fmtNum(bot.dshTotalTokens)} tok${bot.dshWorkbuddyCredits ? ` | ${bot.dshWorkbuddyCredits} cr` : ''}</strong></div>
        <div class="telemetry-kv"><span>Decision</span><strong>${fmtNum(bot.decisionCalls)}/10,000 次 | ${fmtNum(bot.decisionInputTokens)} tok</strong></div>
      </div>
    </div>
  `);

  panel.innerHTML = cols.join('');
}

// --- Horizontal Centered-Focus Session Carousel Controller ---
let activeSessionChatId = null;
let sessionCarouselScrolling = false;
let sessionCarouselScrollTimer = null;
let sessionCarouselRafId = 0;
let sessionPendingRerender = false;
let sessionTargetIndex = null;
let lastAnnouncedChatId = null;
let sessionResizeTimer = null;

function getSessionSlides() {
  const track = document.getElementById('session-grid');
  if (!track) return [];
  return Array.from(track.querySelectorAll('.session-slide'));
}

function findSessionSlideIndexByChatId(chatId) {
  if (!chatId) return -1;
  const slides = getSessionSlides();
  return slides.findIndex(el => el.dataset.chatId === chatId);
}

function getCenteredSlideIndex() {
  const track = document.getElementById('session-grid');
  const slides = getSessionSlides();
  if (!track || !slides.length) return -1;
  if (track.clientWidth === 0) {
    const idx = findSessionSlideIndexByChatId(activeSessionChatId);
    return idx >= 0 ? idx : 0;
  }
  const trackRect = track.getBoundingClientRect();
  const centerX = trackRect.left + trackRect.width / 2;
  let bestIdx = 0;
  let bestDist = Infinity;
  slides.forEach((slide, idx) => {
    const r = slide.getBoundingClientRect();
    const dist = Math.abs(r.left + r.width / 2 - centerX);
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = idx;
    }
  });
  return bestIdx;
}

function updateSessionCarouselFocus(announce = false, explicitIndex = null) {
  const slides = getSessionSlides();
  const markersNav = document.getElementById('session-markers');
  const controls = document.getElementById('session-carousel-controls');
  const prevBtn = document.getElementById('btn-sess-prev');
  const nextBtn = document.getElementById('btn-sess-next');
  const statusEl = document.getElementById('session-carousel-status');

  const hasMulti = slides.length > 1;
  if (controls) controls.hidden = !hasMulti;
  if (markersNav) markersNav.hidden = !hasMulti;

  if (!slides.length) return;

  let activeIdx = explicitIndex !== null ? explicitIndex : getCenteredSlideIndex();
  activeIdx = Math.max(0, Math.min(slides.length - 1, activeIdx));
  const activeSlide = slides[activeIdx];
  activeSessionChatId = activeSlide.dataset.chatId || null;

  slides.forEach((slide, idx) => {
    slide.classList.toggle('is-focused', idx === activeIdx);
  });

  if (markersNav) {
    markersNav.querySelectorAll('.carousel-marker').forEach((btn, idx) => {
      btn.setAttribute('aria-current', idx === activeIdx ? 'true' : 'false');
    });
  }

  if (prevBtn && nextBtn) {
    const prevWasFocused = document.activeElement === prevBtn;
    const nextWasFocused = document.activeElement === nextBtn;
    prevBtn.disabled = activeIdx <= 0;
    nextBtn.disabled = activeIdx >= slides.length - 1;
    if (prevWasFocused && prevBtn.disabled && !nextBtn.disabled) nextBtn.focus({ preventScroll: true });
    if (nextWasFocused && nextBtn.disabled && !prevBtn.disabled) prevBtn.focus({ preventScroll: true });
  }

  if (announce && statusEl && activeSessionChatId && activeSessionChatId !== lastAnnouncedChatId) {
    lastAnnouncedChatId = activeSessionChatId;
    const name = activeSlide.dataset.chatName || activeSessionChatId;
    statusEl.textContent = `当前聚焦会话 ${activeIdx + 1} / ${slides.length}：${name}`;
  }
}

function scrollToSessionIndex(index, smooth = true) {
  const track = document.getElementById('session-grid');
  const slides = getSessionSlides();
  if (!track || !slides.length) return;
  const clamped = Math.max(0, Math.min(slides.length - 1, index));
  const slide = slides[clamped];
  activeSessionChatId = slide.dataset.chatId || null;
  sessionTargetIndex = clamped;
  updateSessionCarouselFocus(false, clamped);

  if (track.clientWidth === 0) return;
  const targetLeft = Math.max(0, slide.offsetLeft - (track.clientWidth - slide.offsetWidth) / 2);
  const prefersReduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const useSmooth = smooth && !prefersReduced;
  if (useSmooth && Math.abs(track.scrollLeft - targetLeft) > 2) {
    sessionCarouselScrolling = true;
    track.scrollTo({ left: targetLeft, behavior: 'smooth' });
    scheduleSessionScrollSettle();
  } else {
    track.classList.add('is-restoring');
    track.scrollLeft = targetLeft;
    sessionTargetIndex = null;
    requestAnimationFrame(() => {
      track.classList.remove('is-restoring');
      updateSessionCarouselFocus(true, clamped);
    });
  }
}

function finishSessionCarouselScroll() {
  sessionCarouselScrolling = false;
  const settledIdx = sessionTargetIndex !== null ? getCenteredSlideIndex() : getCenteredSlideIndex();
  sessionTargetIndex = null;
  updateSessionCarouselFocus(true, settledIdx);
  if (sessionPendingRerender) {
    sessionPendingRerender = false;
    renderSessions();
  }
}

function scheduleSessionScrollSettle() {
  if (sessionCarouselScrollTimer) clearTimeout(sessionCarouselScrollTimer);
  sessionCarouselScrollTimer = setTimeout(finishSessionCarouselScroll, 180);
}

(function initSessionCarouselControls() {
  const track = document.getElementById('session-grid');
  const prevBtn = document.getElementById('btn-sess-prev');
  const nextBtn = document.getElementById('btn-sess-next');
  if (!track) return;

  if (prevBtn) {
    prevBtn.addEventListener('click', () => {
      const base = sessionTargetIndex !== null ? sessionTargetIndex : getCenteredSlideIndex();
      scrollToSessionIndex(base - 1, true);
    });
  }
  if (nextBtn) {
    nextBtn.addEventListener('click', () => {
      const base = sessionTargetIndex !== null ? sessionTargetIndex : getCenteredSlideIndex();
      scrollToSessionIndex(base + 1, true);
    });
  }

  // Capture-phase click-to-focus on blurred side cards
  track.addEventListener('click', (e) => {
    const slide = e.target.closest('.session-slide');
    if (!slide || !track.contains(slide)) return;
    if (!slide.classList.contains('is-focused')) {
      e.preventDefault();
      e.stopPropagation();
      scrollToSessionIndex(Number(slide.dataset.index || 0), true);
    }
  }, true);

  // Track-level keyboard arrow navigation (never intercepts inputs/selects/buttons)
  track.addEventListener('keydown', (e) => {
    if (e.target !== track) return;
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      const base = sessionTargetIndex !== null ? sessionTargetIndex : getCenteredSlideIndex();
      scrollToSessionIndex(base - 1, true);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      const base = sessionTargetIndex !== null ? sessionTargetIndex : getCenteredSlideIndex();
      scrollToSessionIndex(base + 1, true);
    }
  });

  // Live marker/focus sync throttled by rAF + settle detection
  track.addEventListener('scroll', () => {
    if (track.classList.contains('is-restoring') || track.clientWidth === 0) return;
    sessionCarouselScrolling = true;
    if (sessionTargetIndex === null && !sessionCarouselRafId) {
      sessionCarouselRafId = requestAnimationFrame(() => {
        sessionCarouselRafId = 0;
        if (!track.classList.contains('is-restoring')) {
          updateSessionCarouselFocus(false);
        }
      });
    }
    if (!('onscrollend' in window)) {
      scheduleSessionScrollSettle();
    }
  }, { passive: true });

  if ('onscrollend' in window) {
    track.addEventListener('scrollend', () => {
      if (track.classList.contains('is-restoring')) return;
      if (sessionCarouselScrollTimer) clearTimeout(sessionCarouselScrollTimer);
      finishSessionCarouselScroll();
    });
  }

  window.addEventListener('resize', () => {
    if (sessionResizeTimer) clearTimeout(sessionResizeTimer);
    sessionResizeTimer = setTimeout(() => {
      const pane = document.getElementById('tab-sessions');
      if (!pane || !pane.classList.contains('active')) return;
      const idx = findSessionSlideIndexByChatId(activeSessionChatId);
      scrollToSessionIndex(idx >= 0 ? idx : 0, false);
    }, 120);
  });
})();

function renderSessions() {
  const grid = document.getElementById('session-grid');
  const markersNav = document.getElementById('session-markers');
  const controls = document.getElementById('session-carousel-controls');
  const countEl = document.getElementById('tab-sessions-count');
  const totalCount = snapshot?.sessions?.length || 0;
  if (countEl) countEl.textContent = String(totalCount);

  if (sessionCarouselScrolling) {
    sessionPendingRerender = true;
    return;
  }

  if (!snapshot || !totalCount) {
    grid.classList.add('is-empty');
    grid.innerHTML = '<div class="card" style="width:100%;max-width:620px;margin:0;">暂无已解析的监听会话，请在 settings.json 中配置 watchChats。</div>';
    if (markersNav) { markersNav.innerHTML = ''; markersNav.hidden = true; }
    if (controls) controls.hidden = true;
    activeSessionChatId = null;
    return;
  }
  grid.classList.remove('is-empty');

  // Ensure activeSessionChatId points to an existing session
  if (!activeSessionChatId || !snapshot.sessions.some(s => s.chatId === activeSessionChatId)) {
    activeSessionChatId = snapshot.sessions[0].chatId;
  }

  // Preserve horizontal scroll, draft inputs, focus, and 6h summary scroll positions across 1s countdown re-renders
  const prevTrackLeft = grid.scrollLeft;
  const draftMap = new Map();
  grid.querySelectorAll('input[id^="send-"]').forEach(inp => {
    if (inp.value) draftMap.set(inp.id, inp.value);
  });
  const activeId = document.activeElement && grid.contains(document.activeElement) ? document.activeElement.id : '';
  const activeSelStart = activeId && typeof document.activeElement.selectionStart === 'number' ? document.activeElement.selectionStart : null;
  const summaryScrollMap = new Map();
  grid.querySelectorAll('.summary-band[data-chat-id]').forEach(box => {
    if (box.scrollTop > 0) summaryScrollMap.set(box.dataset.chatId, box.scrollTop);
  });

  const compactionEnabled = currentSettings?.context?.enableCompaction !== false;
  const maxComp = currentSettings?.context?.maxCompactionsBeforeReset ?? 3;
  const maxTurns = currentSettings?.context?.maxTurnsBeforeCompact ?? 25;
  const ctxWin = Number(currentSettings?.context?.contextWindowTokens) || 1000000;
  const now = Date.now();

  grid.textContent = '';
  snapshot.sessions.forEach((s, idx) => {
    const cfg = snapshot.watchChats.find(c => c.chatId === s.chatId) || {};
    const remainingSec = s.activeUntil && s.activeUntil > now
      ? Math.ceil((s.activeUntil - now) / 1000)
      : 0;
    const maxChime = cfg.maxChimeInsPerWindow ?? 3;
    const isPaused = cfg.enabled === false;
    const idleMin = cfg.idleResetMinutes ?? currentSettings?.context?.idleResetMinutes ?? 0;
    const idleMinTok = cfg.idleResetMinInputTokens ?? currentSettings?.context?.idleResetMinInputTokens ?? 122918;
    const idleMinPct = ((idleMinTok / ctxWin) * 100).toFixed(1);
    const threadModel = cfg.modelOverride || '';
    const parsedThread = threadModel ? parseAgyModelId(threadModel) : { baseId: '', effort: '' };
    const groupedModels = getGroupedAgyModels();
    const threadGroup = parsedThread.baseId ? groupedModels.find(g => g.baseId === parsedThread.baseId) : null;
    const threadEfforts = threadGroup ? threadGroup.efforts : (parsedThread.effort ? [parsedThread.effort] : []);
    const activeThreadEffort = parsedThread.effort || cfg.effortOverride || (threadEfforts.includes('low') ? 'low' : threadEfforts[0] || '');
    const sessionAvgMs = s.avgReplyDurationMs ?? avgDuration(s.totalReplyDurationMs, s.replyDurationCount);
    const statusClass = isPaused ? 'paused' : s.busy ? 'busy' : '';
    const statusText = isPaused ? '已暂停' : s.busy ? '正在生成回复' : '正常';
    const isFocused = s.chatId === activeSessionChatId;

    const slide = document.createElement('div');
    slide.className = 'session-slide' + (isFocused ? ' is-focused' : '');
    slide.setAttribute('role', 'group');
    slide.setAttribute('aria-roledescription', 'slide');
    slide.setAttribute('aria-label', `${idx + 1} / ${totalCount}：${s.chatName || ''}`);
    slide.dataset.chatId = s.chatId;
    slide.dataset.chatName = s.chatName || '';
    slide.dataset.index = String(idx);

    const card = document.createElement('article');
    card.className = 'session-card' + (isPaused ? ' paused' : '');
    const split = document.createElement('div');
    split.className = 'session-card-split';

    const colMain = document.createElement('div');
    colMain.className = 'session-col-main';

    // Head
    const head = document.createElement('div');
    head.className = 'session-head';
    const titleWrap = document.createElement('div');
    titleWrap.style.minWidth = '0';
    const h3 = document.createElement('h3');
    h3.className = 'session-title';
    h3.textContent = formatDisplayName(s.chatName, s.chatId);
    const subId = document.createElement('div');
    subId.className = 'subtext mono';
    subId.textContent = s.chatId;
    titleWrap.append(h3, subId);

    const statusBadge = document.createElement('div');
    statusBadge.className = 'session-status' + (statusClass ? ' ' + statusClass : '');
    const dot = document.createElement('span');
    dot.className = 'dot ' + (isPaused ? 'warn' : s.busy ? '' : 'ok');
    if (s.busy) dot.style.background = 'var(--blue)';
    const stSpan = document.createElement('span');
    stSpan.textContent = statusText;
    statusBadge.append(dot, stSpan);
    head.append(titleWrap, statusBadge);
    colMain.appendChild(head);

    // Shift notice
    const metaNotice = document.createElement('div');
    metaNotice.className = 'meta-line';
    if (s.pendingShiftNotice) {
      const sp = document.createElement('span');
      sp.style.color = 'var(--amber)';
      sp.style.fontWeight = '600';
      sp.textContent = '待首条消息表明替班';
      metaNotice.appendChild(sp);
    }
    colMain.appendChild(metaNotice);

    // Model override controls
    const ctrlRow = document.createElement('div');
    ctrlRow.className = 'control-row';
    const ctrlLbl = document.createElement('span');
    ctrlLbl.textContent = '本线程模型';
    const ctrlWrap = document.createElement('div');
    ctrlWrap.className = 'model-override-controls';

    const modelSel = document.createElement('select');
    modelSel.setAttribute('aria-label', `为 ${s.chatName || ''} 选择基座模型`);
    const defOpt = document.createElement('option');
    defOpt.value = '';
    defOpt.textContent = `跟随全局 (${snapshot.agyModel || '默认'})`;
    defOpt.selected = !parsedThread.baseId;
    modelSel.appendChild(defOpt);
    for (const g of groupedModels) {
      const o = document.createElement('option');
      o.value = g.baseId;
      o.textContent = `${g.label} (${g.baseId})`;
      o.selected = parsedThread.baseId === g.baseId;
      modelSel.appendChild(o);
    }
    if (parsedThread.baseId && !threadGroup) {
      const o = document.createElement('option');
      o.value = parsedThread.baseId;
      o.textContent = `${parsedThread.baseId} (当前)`;
      o.selected = true;
      modelSel.appendChild(o);
    }
    modelSel.addEventListener('change', () => {
      void window.setThreadModelBase(encodeURIComponent(s.chatId), modelSel.value);
    });
    ctrlWrap.appendChild(modelSel);

    if (parsedThread.baseId && threadEfforts.length > 0) {
      const effSel = document.createElement('select');
      effSel.className = 'thread-effort-select';
      effSel.setAttribute('aria-label', `为 ${s.chatName || ''} 选择思考强度`);
      for (const ef of threadEfforts) {
        const o = document.createElement('option');
        o.value = ef;
        o.textContent = AGY_EFFORT_LABELS[ef] || ef;
        o.selected = activeThreadEffort === ef;
        effSel.appendChild(o);
      }
      effSel.addEventListener('change', () => {
        void window.setThreadModelEffort(encodeURIComponent(s.chatId), parsedThread.baseId, effSel.value);
      });
      ctrlWrap.appendChild(effSel);
    }
    ctrlRow.append(ctrlLbl, ctrlWrap);
    colMain.appendChild(ctrlRow);

    // Group active window inset band
    if (s.type === 'group') {
      const band = document.createElement('div');
      band.className = 'inset-band' + (remainingSec > 0 ? ' active' : '');
      const leftSpan = document.createElement('span');
      if (remainingSec > 0) {
        leftSpan.append('活跃互动窗口剩余 ');
        const b = document.createElement('strong');
        b.textContent = `${remainingSec} s`;
        leftSpan.append(b, '（巡检已暂停）');
      } else {
        leftSpan.textContent = '休眠巡检中（等待群友 @ 或巡检触发）';
      }
      const rightSpan = document.createElement('span');
      rightSpan.append('窗口插话: ');
      const b2 = document.createElement('strong');
      b2.textContent = `${s.chimeInCount} / ${maxChime}`;
      rightSpan.appendChild(b2);
      band.append(leftSpan, rightSpan);
      colMain.appendChild(band);
    }

    // Metric strip
    const metricStrip = document.createElement('div');
    metricStrip.className = 'metric-strip';
    const metrics = [
      { label: '平均用时', val: fmtDuration(sessionAvgMs), accent: true },
      { label: '上次用时', val: fmtDuration(s.lastReplyDurationMs) },
      { label: '上下文占用', val: fmtContextRatio(s.lastInputTokens) },
      { label: '当前轮数', val: compactionEnabled ? `${s.turnCount} / ${maxTurns}` : String(s.turnCount) },
      { label: '累计回复', val: String(s.totalReplies) },
      { label: '压缩次数', val: compactionEnabled ? `${s.compactionCount} / ${maxComp}` : '已禁用' },
    ];
    for (const m of metrics) {
      const cell = document.createElement('div');
      cell.className = 'metric-cell';
      const l = document.createElement('div');
      l.className = 'label';
      l.textContent = m.label;
      const v = document.createElement('div');
      v.className = 'val' + (m.accent ? ' accent' : '');
      v.textContent = m.val;
      cell.append(l, v);
      metricStrip.appendChild(cell);
    }
    colMain.appendChild(metricStrip);

    // Meta line
    const igCfg = currentSettings?.imageGen || {};
    const igEnabledChat = igCfg.enabled !== false && cfg.imageGenEnabled !== false;
    const igLimit = typeof cfg.imageGenDailyLimit === 'number'
      ? cfg.imageGenDailyLimit
      : (s.type === 'group' ? (igCfg.defaultGroupDailyLimit ?? 5) : (igCfg.defaultDirectDailyLimit ?? 0));
    const igUsed = s.imageGenCountToday ?? 0;
    const metaLine = document.createElement('div');
    metaLine.className = 'meta-line';
    const m1 = document.createElement('span'); m1.textContent = `字符: ${fmtNum(s.charCount)}`;
    const m2 = document.createElement('span'); m2.textContent = `上次回复: ${fmtTime(s.lastReplyAt)}`;
    const m3 = document.createElement('span'); m3.textContent = `空闲换新: ${idleMin > 0 ? `${idleMin} 分钟 (占用 > ${idleMinPct}%)` : '关闭'}`;
    const m4 = document.createElement('span');
    m4.textContent = !igEnabledChat
      ? '生图: 已关闭'
      : s.imageGenBusy
        ? `生图中 (${igUsed}/${igLimit > 0 ? igLimit : '无限'})`
        : `今日生图: ${igUsed}/${igLimit > 0 ? igLimit : '无限'}`;
    metaLine.append(m1, m2, m3, m4);
    colMain.appendChild(metaLine);

    // Card actions
    const actionsRow = document.createElement('div');
    actionsRow.className = 'card-actions';

    const btnToggle = document.createElement('button');
    btnToggle.type = 'button';
    btnToggle.className = 'compact';
    btnToggle.textContent = isPaused ? '恢复监听' : '暂停线程';
    btnToggle.addEventListener('click', () => {
      void window.toggleChat(encodeURIComponent(s.chatId), isPaused);
    });

    const btnCompact = document.createElement('button');
    btnCompact.type = 'button';
    btnCompact.className = 'compact';
    btnCompact.textContent = '手动压缩';
    btnCompact.disabled = !compactionEnabled || isPaused || s.busy || (!s.conversationId && !s.dshSessionId && !s.aiStudioInteractionId);
    if (!compactionEnabled) btnCompact.title = '已在设置中禁用上下文压缩';
    btnCompact.addEventListener('click', () => {
      void window.compactChat(encodeURIComponent(s.chatId));
    });

    const btnRotate = document.createElement('button');
    btnRotate.type = 'button';
    btnRotate.className = 'compact';
    btnRotate.textContent = '总结换新';
    btnRotate.disabled = isPaused || s.busy;
    btnRotate.addEventListener('click', () => {
      void window.rotateChat(encodeURIComponent(s.chatId));
    });

    const btnResetIg = document.createElement('button');
    btnResetIg.type = 'button';
    btnResetIg.className = 'compact';
    btnResetIg.textContent = '清零生图';
    btnResetIg.disabled = !igEnabledChat && igUsed === 0;
    btnResetIg.title = '清零该会话今日图片生成计数';
    btnResetIg.addEventListener('click', async () => {
      try {
        const res = await fetch(`/api/chats/${encodeURIComponent(s.chatId)}/image-gen/reset`, { method: 'POST' });
        const data = await res.json();
        if (!data.ok) throw new Error(data.error || '清零失败');
        if (data.snapshot) applySnapshot(data.snapshot);
        toast('已清零该会话今日生图次数');
      } catch (err) {
        toast('清零生图次数失败: ' + (err.message || err));
      }
    });

    const btnRemove = document.createElement('button');
    btnRemove.type = 'button';
    btnRemove.className = 'danger compact';
    btnRemove.textContent = '移除';
    btnRemove.addEventListener('click', () => {
      void window.removeChat(encodeURIComponent(s.chatId), s.chatName || s.chatId);
    });

    actionsRow.append(btnToggle, btnCompact, btnRotate, btnResetIg, btnRemove);
    colMain.appendChild(actionsRow);

    // Manual send row
    const sendRow = document.createElement('div');
    sendRow.className = 'send-row';
    const sendInp = document.createElement('input');
    sendInp.type = 'text';
    sendInp.id = `send-${s.chatId}`;
    sendInp.setAttribute('aria-label', `向 ${s.chatName || ''} 发送测试消息`);
    sendInp.placeholder = '以猫猫身份手动发送测试消息...';
    const sendBtn = document.createElement('button');
    sendBtn.type = 'button';
    sendBtn.className = 'compact';
    sendBtn.textContent = '发送';
    sendBtn.addEventListener('click', () => {
      void window.sendManual(encodeURIComponent(s.chatId), s.chatId);
    });
    sendRow.append(sendInp, sendBtn);
    colMain.appendChild(sendRow);

    // Summary aside
    const aside = document.createElement('aside');
    aside.className = 'session-col-summary';
    aside.setAttribute('aria-label', `${s.chatName || ''} 最近 6 小时总结`);
    const sumHead = document.createElement('div');
    sumHead.className = 'summary-pane-head';
    const sumTitle = document.createElement('span');
    sumTitle.className = 'summary-pane-title';
    sumTitle.textContent = '最近 6 小时总结';
    const sumTime = document.createElement('span');
    sumTime.className = 'summary-pane-time';
    sumTime.textContent = s.lastSummary ? fmtTime(s.lastSummaryAt) : '暂无';
    sumHead.append(sumTitle, sumTime);

    const sumBand = document.createElement('div');
    sumBand.className = 'summary-band';
    sumBand.dataset.chatId = s.chatId;
    if (s.lastSummary) {
      sumBand.textContent = s.lastSummary;
    } else {
      const emp = document.createElement('span');
      emp.className = 'summary-empty';
      emp.textContent = '暂无最近 6 小时总结，触发轮换或点击「总结换新」后将展示在此处。';
      sumBand.appendChild(emp);
    }
    aside.append(sumHead, sumBand);

    split.append(colMain, aside);
    card.appendChild(split);
    slide.appendChild(card);
    grid.appendChild(slide);
  });

  // Render quick-jump marker buttons using pure DOM API
  if (markersNav) {
    markersNav.textContent = '';
    snapshot.sessions.forEach((s, idx) => {
      const cfg = snapshot.watchChats.find(c => c.chatId === s.chatId) || {};
      const isPaused = cfg.enabled === false;
      const dotCls = isPaused ? 'warn' : s.busy ? '' : 'ok';
      const isCurrent = s.chatId === activeSessionChatId;

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'carousel-marker';
      btn.dataset.index = String(idx);
      btn.setAttribute('aria-current', isCurrent ? 'true' : 'false');
      btn.title = `切换到 ${formatDisplayName(s.chatName, s.chatId)}`;
      btn.addEventListener('click', () => scrollToSessionIndex(idx, true));

      const dotEl = document.createElement('span');
      dotEl.className = 'dot ' + dotCls;
      if (s.busy) dotEl.style.background = 'var(--blue)';
      const nameEl = document.createElement('span');
      nameEl.className = 'marker-name';
      nameEl.textContent = formatDisplayName(s.chatName, s.chatId);
      const idxEl = document.createElement('span');
      idxEl.className = 'marker-idx';
      idxEl.textContent = `${idx + 1}/${totalCount}`;

      btn.append(dotEl, nameEl, idxEl);
      markersNav.appendChild(btn);
    });
  }

  // Restore draft values, focus, and summary scroll positions
  draftMap.forEach((val, id) => {
    const inp = document.getElementById(id);
    if (inp) inp.value = val;
  });
  summaryScrollMap.forEach((top, cid) => {
    const box = Array.from(grid.querySelectorAll('.summary-band[data-chat-id]')).find(b => b.dataset.chatId === cid);
    if (box) box.scrollTop = top;
  });

  const activeIdx = findSessionSlideIndexByChatId(activeSessionChatId);
  grid.classList.add('is-restoring');
  if (grid.clientWidth > 0 && activeIdx >= 0) {
    const slide = grid.querySelectorAll('.session-slide')[activeIdx];
    const centeredLeft = Math.max(0, slide.offsetLeft - (grid.clientWidth - slide.offsetWidth) / 2);
    grid.scrollLeft = centeredLeft;
  }
  updateSessionCarouselFocus(false, activeIdx >= 0 ? activeIdx : 0);
  requestAnimationFrame(() => {
    grid.classList.remove('is-restoring');
  });

  if (activeId) {
    const target = document.getElementById(activeId);
    if (target) {
      target.focus({ preventScroll: true });
      if (activeSelStart !== null && typeof target.setSelectionRange === 'function') {
        try { target.setSelectionRange(activeSelStart, activeSelStart); } catch {}
      }
    }
  }
}

function renderAlertsAndApprovals() {
  if (!snapshot) return;
  const alerts = snapshot.securityAlerts || [];
  const alertsCard = document.getElementById('alerts-card');
  const alertsList = document.getElementById('alerts-list');
  if (!alerts.length) {
    alertsCard.style.display = 'none';
  } else {
    alertsCard.style.display = 'block';
    const kindLabel = (k) => {
      if (k === 'executable_blocked') return '可执行文件拦截';
      if (k === 'unsafe_link_blocked') return '外链安全拦截';
      if (k === 'disallowed_tool_blocked') return '高危工具阻断';
      if (k === 'active_attachment_blocked') return '高危回传拦截';
      if (k === 'sandbox_violation') return '沙箱越界清洗';
      if (k === 'auth_lockout') return '登录安全锁定';
      if (k === 'workbench_alert') return '工作台授权提醒';
      if (k === 'workbench_sandbox_expiring') return '工作台沙箱即将到期';
      return '触碰权限墙';
    };
    alertsList.textContent = '';
    for (const a of alerts.slice(0, 15)) {
      const row = document.createElement('div');
      row.className = 'passkey-item';
      row.style.borderColor = 'var(--red-border)';

      const left = document.createElement('div');
      const tag = document.createElement('span');
      tag.className = 'log-tag error';
      tag.style.marginRight = '6px';
      tag.textContent = kindLabel(a.kind);
      left.appendChild(tag);
      if (a.chatName) {
        const cn = document.createElement('strong');
        cn.style.marginRight = '6px';
        cn.textContent = `[${a.chatName}]`;
        left.appendChild(cn);
      }
      const msgSpan = document.createElement('span');
      msgSpan.textContent = a.message || '';
      left.appendChild(msgSpan);
      if (a.detail) {
        const det = document.createElement('div');
        det.className = 'subtext';
        det.style.marginTop = '3px';
        det.textContent = a.detail;
        left.appendChild(det);
      }

      const right = document.createElement('span');
      right.className = 'subtext';
      right.style.flexShrink = '0';
      right.textContent = fmtTime(a.timestamp);

      row.append(left, right);
      alertsList.appendChild(row);
    }
  }
}

function renderLogItems(container, list, options = {}) {
  if (!container) return;
  const id = container.id;
  const state = logScrollState[id];
  const prevTop = container.scrollTop;
  const isVisible = container.clientHeight > 0;

  container.textContent = '';
  if (!list.length) {
    const empty = document.createElement('div');
    empty.style.padding = '14px';
    empty.style.color = 'var(--muted)';
    empty.textContent = '暂无日志记录';
    container.appendChild(empty);
    if (state) {
      state.stickToBottom = true;
      state.unread = 0;
      updateLogJumpBtn(id);
    }
    return;
  }

  const items = options.reverse ? list.slice().reverse() : list;
  const frag = document.createDocumentFragment();
  for (const e of items) {
    const dur = e.detail && typeof e.detail.durationSec === 'number'
      ? ` (${e.detail.durationSec.toFixed(2)} s)`
      : '';
    const row = document.createElement('div');
    row.className = 'log-item';

    const tm = document.createElement('span');
    tm.className = 'log-time';
    tm.textContent = fmtTime(e.timestamp);

    const tag = document.createElement('span');
    const safeLevel = ['info', 'warn', 'error', 'message', 'decision', 'compaction'].includes(e.level) ? e.level : 'info';
    tag.className = `log-tag ${safeLevel}`;
    tag.textContent = safeLevel;

    row.append(tm, tag);
    if (e.chatName) {
      const ch = document.createElement('span');
      ch.className = 'log-chat';
      ch.textContent = `[${e.chatName}]`;
      row.appendChild(ch);
    }
    const msg = document.createElement('span');
    msg.className = 'log-msg';
    msg.textContent = String(e.summary || '').replace(/\s*\u00b7\s*/g, ' | ');
    if (dur) {
      const ds = document.createElement('span');
      ds.className = 'subtext';
      ds.style.marginLeft = '6px';
      ds.style.color = 'var(--accent)';
      ds.style.fontWeight = '600';
      ds.textContent = dur;
      msg.appendChild(ds);
    }
    row.appendChild(msg);
    frag.appendChild(row);
  }
  container.appendChild(frag);

  if (!state || options.reverse) return;
  if (options.forceBottom) {
    state.stickToBottom = true;
    state.unread = 0;
    if (isVisible) {
      scrollLogToBottom(id, true);
    } else {
      updateLogJumpBtn(id);
    }
    return;
  }
  if (state.stickToBottom) {
    if (isVisible) {
      scrollLogToBottom(id, true);
    } else {
      updateLogJumpBtn(id);
    }
  } else {
    if (isVisible) {
      state.programmatic = true;
      container.scrollTop = prevTop;
      requestAnimationFrame(() => { state.programmatic = false; });
    }
    if (options.addedCount) state.unread += options.addedCount;
    updateLogJumpBtn(id);
  }
}

function renderLogs(options = {}) {
  const filter = document.getElementById('log-filter').value;
  const filtered = logs.filter(e => {
    if (filter === 'all') return true;
    if (filter === 'error') return e.level === 'error' || e.level === 'warn';
    return e.level === filter;
  });
  renderLogItems(document.getElementById('full-logs'), filtered, options);
  renderLogItems(document.getElementById('mini-logs'), logs.slice(-50), { reverse: true });
}

function syncCompactionInputsState() {
  const enabled = document.getElementById('ctx-enable-compaction')?.checked !== false;
  ['ctx-max-turns', 'ctx-max-chars', 'ctx-max-comp'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.disabled = !enabled;
  });
}
document.getElementById('ctx-enable-compaction')?.addEventListener('change', syncCompactionInputsState);

function syncDecisionFormFromSettings(settings) {
  const agy = settings?.agy || {};
  document.getElementById('agy-model-custom').value = '';
  renderAgyModelOptions(agy.model || 'gemini-helium-low', agy.effort || 'low');
  document.getElementById('agy-print-timeout').value = String(agy.printTimeoutSeconds ?? 90);
  document.getElementById('agy-dec-timeout').value = String(agy.decisionTimeoutSeconds ?? 30);
  document.getElementById('agy-bin-path').value = agy.binPath || '';
  document.getElementById('agy-sandbox-dir').value = agy.sandboxDir || '.agy-sandbox';
  document.getElementById('agy-sandbox').checked = agy.sandbox !== false;
  document.getElementById('agy-disable-term').checked = agy.disableTerminal !== false;
  document.getElementById('agy-disable-slash').checked = agy.disableSlashCommands !== false;
  document.getElementById('agy-hot-mount').checked = agy.hotMount !== false;
  document.getElementById('agy-shared-server').checked = agy.useSharedServer !== false;
  document.getElementById('agy-mcp-allow').value = (agy.allowedMcpTools || []).join('\n');
  document.getElementById('agy-mcp-deny').value = (agy.deniedMcpTools || []).join('\n');

  const d = settings?.decision || {};
  document.getElementById('dec-provider').value = d.provider || 'gemini-decision';
  const decKeyInp = document.getElementById('dec-apikey');
  decKeyInp.value = '';
  decKeyInp.placeholder = d.apiKeyConfigured ? '已配置（留空保持原密钥不变）' : '输入 Gemini API Key';
  document.getElementById('dec-model').value = d.model || 'gemini-decision-1';
  document.getElementById('dec-proxy').value = d.proxyUrl || '';
  document.getElementById('dec-chime-th').value = String(d.chimeInThreshold ?? 0.6);
  document.getElementById('dec-search-th').value = String(d.webSearchThreshold ?? 0.65);
  document.getElementById('dec-test-timeout').value = String(d.testTimeoutMs ?? 5000);
  document.getElementById('dec-enable-search').checked = d.enableWebSearchDecision !== false;
  document.getElementById('dec-fallback-agy').checked = d.fallbackToAgy !== false;
  const decIncImgEl = document.getElementById('dec-include-images');
  if (decIncImgEl) decIncImgEl.checked = d.includeImages === true;

  const a = settings?.aiStudio || {};
  document.getElementById('ais-model').value = a.model || 'gemini-4-hydrogen';
  document.getElementById('ais-thinking').value = a.thinkingLevel || 'low';
  document.getElementById('ais-timeout').value = String(a.timeoutSeconds ?? 60);
  document.getElementById('ais-enabled').checked = a.enabled !== false;
  const aisKeyInp = document.getElementById('ais-apikey');
  aisKeyInp.value = '';
  aisKeyInp.placeholder = a.apiKeyConfigured ? '已配置（留空保持原密钥不变）' : '输入 AI Studio API Key';
  document.getElementById('ais-proxy').value = a.proxyUrl || '';

  const live = settings?.geminiLive || {};
  document.getElementById('live-enabled').checked = live.enabled === true;
  document.getElementById('live-model-preset').value = live.model === 'gemini-4-live' ? 'gemini-4-live' : 'gemini-live-1';
  document.getElementById('live-model-custom').value = live.customModel || '';
  document.getElementById('live-surface').value = live.surface || 'auto';
  document.getElementById('live-thinking').value = live.thinkingLevel || 'minimal';
  document.getElementById('live-modality').value = live.responseModality || 'AUDIO';
  document.getElementById('live-voice').value = live.voice || 'Fola';
  document.getElementById('live-language').value = live.language || 'zh-CN';
  document.getElementById('live-vad').value = live.vadMode || 'auto';
  document.getElementById('live-timeout').value = String(live.timeoutSeconds ?? 30);
  document.getElementById('live-token-ttl').value = String(live.ephemeralTokenTtlSeconds ?? 1800);
  document.getElementById('live-google-search').checked = live.enableGoogleSearch === true;
  document.getElementById('live-input-transcription').checked = live.enableInputTranscription !== false;
  document.getElementById('live-output-transcription').checked = live.enableOutputTranscription !== false;
  const liveKeyInp = document.getElementById('live-apikey');
  liveKeyInp.value = '';
  liveKeyInp.placeholder = live.apiKeyConfigured
    ? '已配置（留空保持原密钥不变）'
    : '留空则复用上方 AI Studio / Decision 的 API Key';
  document.getElementById('live-proxy').value = live.proxyUrl || '';

  const dsh = settings?.dshFallback || {};
  document.getElementById('dsh-enabled').checked = Boolean(dsh.enabled);
  document.getElementById('dsh-auto-failover').checked = dsh.autoFailoverOnExhausted !== false;
  document.getElementById('dsh-auto-recover').checked = Boolean(dsh.autoRecoverToAgy);
  document.getElementById('dsh-provider').value = dsh.provider || 'workbuddy';
  document.getElementById('dsh-model').value = dsh.model || 'deepseek-v4.1-flash';
  document.getElementById('dsh-effort').value = dsh.effort || 'low';
  document.getElementById('dsh-display-name').value = dsh.displayName || '';
  document.getElementById('dsh-timeout').value = String(dsh.timeoutSeconds ?? 90);
  document.getElementById('dsh-bin-path').value = dsh.dshBinPath || '';
  document.getElementById('dsh-plugin-path').value = dsh.workbuddyPluginPath || '';

  const ctx = settings?.context || {};
  document.getElementById('ctx-enable-compaction').checked = ctx.enableCompaction !== false;
  document.getElementById('ctx-max-turns').value = String(ctx.maxTurnsBeforeCompact ?? 25);
  document.getElementById('ctx-max-chars').value = String(ctx.maxCharsBeforeCompact ?? 30000);
  document.getElementById('ctx-max-comp').value = String(ctx.maxCompactionsBeforeReset ?? 3);
  syncCompactionInputsState();
  document.getElementById('ctx-summary-h').value = String(ctx.summaryLookbackHours ?? 6);
  document.getElementById('ctx-retain-h').value = String(ctx.historyRetentionHours ?? 24);
  document.getElementById('ctx-idle-min').value = String(ctx.idleResetMinutes ?? 0);
  document.getElementById('ctx-idle-tok').value = String(ctx.idleResetMinInputTokens ?? 122918);
  document.getElementById('ctx-window').value = String(ctx.contextWindowTokens ?? 1000000);
  document.getElementById('ctx-mention-bg').value = String(ctx.mentionContextMessages ?? 8);
  document.getElementById('ctx-empty-mention-bg').value = String(ctx.emptyMentionContextMessages ?? 3);
  document.getElementById('ctx-group-bg').value = String(ctx.groupBackgroundMessages ?? 6);
  document.getElementById('ctx-quote-enabled').checked = ctx.enableQuoteContext !== false;
  document.getElementById('ctx-quote-before').value = String(ctx.quoteContextBefore ?? 5);
  document.getElementById('ctx-quote-after').value = String(ctx.quoteContextAfter ?? 5);
  document.getElementById('ctx-periodic-max').value = String(ctx.periodicBufferMaxMessages ?? 30);
  document.getElementById('ctx-queued-max').value = String(ctx.queuedMergeMaxMessages ?? 12);
  document.getElementById('ctx-summary-max').value = String(ctx.summaryMaxMessages ?? 150);
  document.getElementById('ctx-direct-fast-bg').value = String(ctx.fastReplyDirectContextMessages ?? 6);

  const ln = settings?.lateNight || {};
  document.getElementById('ln-enabled').checked = ln.enabled !== false;
  document.getElementById('ln-start').value = ln.startTime || '00:45';
  document.getElementById('ln-end').value = ln.endTime || '06:00';
  document.getElementById('ln-interval').value = String(ln.intervalSeconds ?? 10);
  document.getElementById('ln-threshold').value = String(ln.chimeInThreshold ?? 0.55);

  const pc = settings?.periodicChimeIn || {};
  document.getElementById('pc-enabled').checked = pc.enabled !== false;
  document.getElementById('pc-interval').value = String(pc.intervalSeconds ?? 30);
  document.getElementById('pc-threshold').value = String(pc.threshold ?? 0.65);

  const q = settings?.quota || {};
  document.getElementById('quota-interval').value = String(q.pollIntervalSeconds ?? 300);
  const qExEl = document.getElementById('quota-exhausted-th');
  if (qExEl) qExEl.value = String(q.exhaustedThreshold ?? 0.001);

  const conc = settings?.concurrency || {};
  document.getElementById('conc-enabled').checked = conc.enabled !== false;
  document.getElementById('conc-quote-busy').checked = conc.quoteWhenBusy !== false;
  document.getElementById('conc-sync-main').checked = conc.syncFastReplyToMain !== false;
  document.getElementById('conc-pool-size').value = String(conc.fastReplyPoolSize ?? 1);
  document.getElementById('conc-stale-sec').value = String(conc.staleQueueTimeoutSeconds ?? 20);
  document.getElementById('conc-stale-msgs').value = String(conc.staleQueueMinNewMessages ?? 5);

  const mem = settings?.memory || {};
  document.getElementById('mem-enabled').checked = mem.enabled === true;
  document.getElementById('mem-daily-organize').checked = mem.dreamingEnabled !== undefined ? mem.dreamingEnabled : mem.dailyOrganizeEnabled !== false;
  const memReqApprEl = document.getElementById('mem-require-approval');
  if (memReqApprEl) memReqApprEl.checked = mem.requireApprovalForAutoExtract !== false;
  const memAllowGroupEl = document.getElementById('mem-allow-group-auto');
  if (memAllowGroupEl) memAllowGroupEl.checked = mem.allowGroupAutoMemory === true;
  const memEmbEl = document.getElementById('mem-embedding-enabled');
  if (memEmbEl) memEmbEl.checked = mem.embeddingEnabled !== false;
  const memCrossEl = document.getElementById('mem-allow-cross-group');
  if (memCrossEl) memCrossEl.checked = mem.allowDirectCrossGroupRead !== false;
  const memDisableLtEl = document.getElementById('mem-disable-long-term');
  if (memDisableLtEl) memDisableLtEl.checked = mem.disableLongTermMemory === true;
  const memDreamHourEl = document.getElementById('mem-dream-hour');
  if (memDreamHourEl) memDreamHourEl.value = String(mem.dreamingHour ?? 4);
  const memDreamMinEl = document.getElementById('mem-dream-minute');
  if (memDreamMinEl) memDreamMinEl.value = String(mem.dreamingMinute ?? 0);
  const memDreamProvEl = document.getElementById('mem-dream-provider');
  if (memDreamProvEl) memDreamProvEl.value = mem.dreamingProvider || 'aistudio';
  const memDreamModelEl = document.getElementById('mem-dream-model');
  if (memDreamModelEl) memDreamModelEl.value = mem.dreamingModel || '';
  const memDreamEffortEl = document.getElementById('mem-dream-effort');
  if (memDreamEffortEl) memDreamEffortEl.value = mem.dreamingEffort || '';
  const memDirectIdleEl = document.getElementById('mem-direct-idle-sec');
  if (memDirectIdleEl) memDirectIdleEl.value = String(mem.directIdleExtractSeconds ?? 75);
  currentMemoryRequireApproval = mem.requireApprovalForAutoExtract !== false;
  currentMemoryAllowGroupAuto = mem.allowGroupAutoMemory === true;
  if (typeof updateMemoryApprovalUi === 'function') updateMemoryApprovalUi();
  document.getElementById('mem-scan-interval').value = String(mem.scanIntervalSeconds ?? 120);
  document.getElementById('mem-secondary-threshold').value = String(mem.secondaryMemorizeThreshold ?? 0.43);
  document.getElementById('mem-threshold').value = String(mem.memorizeThreshold ?? 0.67);
  document.getElementById('mem-secondary-ttl-hours').value = String(mem.secondaryTtlHours ?? 72);
  document.getElementById('mem-max-chat').value = String(mem.maxEntriesPerChat ?? 100);
  document.getElementById('mem-max-global').value = String(mem.maxGlobalEntries ?? 100);
  document.getElementById('mem-core-inject').value = String(mem.coreInjectCount ?? 10);
  document.getElementById('mem-recall-k').value = String(mem.recallTopK ?? 4);
  document.getElementById('mem-provider').value = mem.autoExtractProvider || 'aistudio_first';

  const wx = settings?.wx || {};
  document.getElementById('wx-bin-path').value = wx.binPath || '';
  document.getElementById('wx-server-url').value = wx.serverUrl || '';
  document.getElementById('wx-account').value = wx.account || '';
  document.getElementById('wx-reconnect').value = String(wx.reconnectDelayMs ?? 3000);
  document.getElementById('wx-send-wait').value = String(wx.sendWaitSeconds ?? 30);
  const wxAutoDaemonEl = document.getElementById('wx-auto-start-daemon');
  if (wxAutoDaemonEl) wxAutoDaemonEl.checked = wx.autoStartDaemon === true;

  const wu = settings?.webUi || {};
  const au = wu.auth || {};
  document.getElementById('webui-host').value = wu.host || '127.0.0.1';
  document.getElementById('webui-port').value = String(wu.port ?? 3721);
  document.getElementById('auth-ttl').value = String(au.tokenTtlSeconds ?? 10800);
  document.getElementById('auth-enabled').checked = au.enabled !== false;
  document.getElementById('auth-bypass-local').checked = au.bypassLocal === true;
  document.getElementById('auth-passkey-2fa').checked = au.requirePasskey2FA !== false;

  const bot = settings?.bot || {};
  document.getElementById('bot-max-logs').value = String(bot.maxLogEntries ?? 300);
  document.getElementById('bot-autostart').checked = bot.autoStart !== false;

  const m = settings?.media || {};
  document.getElementById('media-enabled').checked = m.enabled !== false;
  document.getElementById('media-stickers').checked = m.enableStickers !== false;
  document.getElementById('media-images').checked = m.enableImages !== false;
  document.getElementById('media-voice').checked = m.enableVoice !== false;
  document.getElementById('media-files').checked = m.enableFiles !== false;
  document.getElementById('media-ffmpeg').value = m.ffmpegPath || '';
  document.getElementById('media-wait').value = String(m.downloadWaitSeconds ?? 20);
  document.getElementById('media-cache').value = String(m.maxCacheFiles ?? 100);
  const mRetEl = document.getElementById('media-retention-days');
  if (mRetEl) mRetEl.value = String(m.cacheRetentionDays ?? 14);

  const ig = settings?.imageGen || {};
  const igEn = document.getElementById('ig-enabled');
  if (igEn) igEn.checked = ig.enabled !== false;
  const igTh = document.getElementById('ig-detect-threshold');
  if (igTh) igTh.value = String(ig.detectThreshold ?? 0.72);
  const igModel = document.getElementById('ig-model-override');
  if (igModel) igModel.value = ig.modelOverride || '';
  const igEffort = document.getElementById('ig-effort-override');
  if (igEffort) igEffort.value = ig.effortOverride || '';
  const igTimeout = document.getElementById('ig-timeout-seconds');
  if (igTimeout) igTimeout.value = String(ig.timeoutSeconds ?? 120);
  const igMaxConc = document.getElementById('ig-max-concurrent');
  if (igMaxConc) igMaxConc.value = String(ig.maxConcurrent ?? 2);
  const igQual = document.getElementById('ig-quality');
  if (igQual) igQual.value = ig.imageQuality === 'original' ? 'original' : 'standard';
  const igGrpLim = document.getElementById('ig-default-group-limit');
  if (igGrpLim) igGrpLim.value = String(ig.defaultGroupDailyLimit ?? 5);
  const igDirLim = document.getElementById('ig-default-direct-limit');
  if (igDirLim) igDirLim.value = String(ig.defaultDirectDailyLimit ?? 0);

  const ls = settings?.linkSafety || {};
  const lsEnabled = document.getElementById('link-safety-enabled');
  if (lsEnabled) lsEnabled.checked = ls.enabled !== false;
  const lsCurl = document.getElementById('link-curl-timeout');
  if (lsCurl) lsCurl.value = String(ls.curlTimeoutSeconds ?? 8);
  const lsProv = document.getElementById('link-scanner-provider');
  if (lsProv) lsProv.value = ls.scannerProvider || 'none';
  const lsScanT = document.getElementById('link-scanner-timeout');
  if (lsScanT) lsScanT.value = String(ls.scannerTimeoutSeconds ?? 15);
  const lsProxy = document.getElementById('link-proxy');
  if (lsProxy) lsProxy.value = ls.proxyUrl || '';
  const lsGsb = document.getElementById('link-gsb-key');
  if (lsGsb) {
    lsGsb.value = '';
    lsGsb.placeholder = ls.googleSafeBrowsingApiKeyConfigured ? '已配置（留空保持原密钥不变）' : '输入 Google Safe Browsing Key';
  }
  const lsCfAcc = document.getElementById('link-cf-account');
  if (lsCfAcc) lsCfAcc.value = ls.cloudflareAccountId || '';
  const lsCfTok = document.getElementById('link-cf-token');
  if (lsCfTok) {
    lsCfTok.value = '';
    lsCfTok.placeholder = ls.cloudflareApiTokenConfigured ? '已配置（留空保持原 Token 不变）' : '输入 Cloudflare API Token';
  }
  const lsCfVis = document.getElementById('link-cf-vis');
  if (lsCfVis) lsCfVis.value = ls.cloudflareVisibility || 'public';
  syncLinkScannerFields();

  const um = settings?.usageMonitor || {};
  const umEn = document.getElementById('um-enabled');
  if (umEn) umEn.checked = um.enabled === true;
  const umAutoRoots = document.getElementById('um-auto-sandbox-roots');
  if (umAutoRoots) umAutoRoots.checked = um.autoIncludeSandboxRoots !== false;
  const umBotOnly = document.getElementById('um-bot-only');
  if (umBotOnly) umBotOnly.checked = um.botOnly !== false;
  const umMode = document.getElementById('um-mode');
  if (umMode) umMode.value = um.mode === 'standalone' || um.mode === 'cli' ? um.mode : 'auto';
  const umUrl = document.getElementById('um-standalone-url');
  if (umUrl) umUrl.value = um.standaloneUrl || 'http://127.0.0.1:8787';
  const umTok = document.getElementById('um-standalone-token');
  if (umTok) {
    umTok.value = '';
    umTok.placeholder = um.standaloneTokenConfigured ? '已配置（留空保持原令牌不变）' : '如未启用 --token 可留空';
  }
  const umTtl = document.getElementById('um-cache-ttl');
  if (umTtl) umTtl.value = String(um.cacheTtlSeconds ?? 15);
  const umTimeout = document.getElementById('um-timeout-ms');
  if (umTimeout) umTimeout.value = String(um.timeoutMs ?? 12000);
  const umPluginDir = document.getElementById('um-plugin-dir');
  if (umPluginDir) umPluginDir.value = um.pluginDir || '';

  initThresholdDraftsFromSettings(settings);
  window.renderChatThresholdEditor();
  window.populateMemberGroupSelect();
  if (typeof window.syncVoiceReplyForm === 'function') window.syncVoiceReplyForm();
  if (typeof window.syncAllRangeSliders === 'function') window.syncAllRangeSliders();
  if (typeof window.syncAllEffortPickers === 'function') window.syncAllEffortPickers();
  if (typeof window.setSettingsDirty === 'function') window.setSettingsDirty(false);
}

function parseLines(id) {
  return document.getElementById(id).value
    .split(/\r?\n/)
    .map(s => s.trim())
    .filter(Boolean);
}

function numOr(id, fallback) {
  const v = Number(document.getElementById(id).value);
  return Number.isFinite(v) ? v : fallback;
}

window.saveVisualSettings = async function(successMsg) {
  try {
    const base = JSON.parse(JSON.stringify(currentSettings || {}));
    const customModel = document.getElementById('agy-model-custom').value.trim();
    const selectedBase = document.getElementById('agy-model-select').value || 'gemini-helium';
    const effWrap = document.getElementById('agy-effort-wrap');
    const selectedEffort = effWrap && effWrap.style.display !== 'none'
      ? (document.getElementById('agy-effort').value || 'low')
      : '';
    let chosenModel = '';
    let chosenEffort = selectedEffort || base.agy?.effort || 'low';
    if (customModel) {
      chosenModel = customModel;
      const p = parseAgyModelId(customModel);
      if (p.effort) chosenEffort = p.effort;
    } else {
      chosenModel = selectedEffort ? `${selectedBase}-${selectedEffort}` : selectedBase;
    }

    base.agy = {
      ...(base.agy || {}),
      // 保留服务端只读路径，禁止客户端覆写 (F-07)
      binPath: currentSettings?.agy?.binPath ?? base.agy?.binPath,
      sandboxDir: currentSettings?.agy?.sandboxDir ?? base.agy?.sandboxDir,
      model: chosenModel,
      effort: chosenEffort,
      sandbox: currentSettings?.agy?.sandbox ?? document.getElementById('agy-sandbox').checked,
      disableTerminal: currentSettings?.agy?.disableTerminal ?? document.getElementById('agy-disable-term').checked,
      disableSlashCommands: document.getElementById('agy-disable-slash').checked,
      hotMount: document.getElementById('agy-hot-mount').checked,
      useSharedServer: currentSettings?.agy?.useSharedServer ?? document.getElementById('agy-shared-server').checked,
      printTimeoutSeconds: numOr('agy-print-timeout', 90),
      decisionTimeoutSeconds: numOr('agy-dec-timeout', 30),
      allowedMcpTools: parseLines('agy-mcp-allow'),
      deniedMcpTools: parseLines('agy-mcp-deny'),
    };

    base.decision = {
      ...(base.decision || {}),
      provider: document.getElementById('dec-provider').value,
      apiKey: document.getElementById('dec-apikey').value.trim(),
      model: document.getElementById('dec-model').value.trim() || 'gemini-decision-1',
      proxyUrl: document.getElementById('dec-proxy').value.trim(),
      testTimeoutMs: numOr('dec-test-timeout', 5000),
      chimeInThreshold: numOr('dec-chime-th', 0.6),
      webSearchThreshold: numOr('dec-search-th', 0.65),
      enableWebSearchDecision: document.getElementById('dec-enable-search').checked,
      fallbackToAgy: document.getElementById('dec-fallback-agy').checked,
      includeImages: Boolean(document.getElementById('dec-include-images')?.checked),
    };

    const aisModel = document.getElementById('ais-model').value.trim() || 'gemini-4-hydrogen';
    base.aiStudio = {
      ...(base.aiStudio || {}),
      enabled: document.getElementById('ais-enabled').checked,
      model: aisModel,
      thinkingLevel: document.getElementById('ais-thinking').value,
      apiKey: document.getElementById('ais-apikey').value.trim(),
      proxyUrl: document.getElementById('ais-proxy').value.trim(),
      timeoutSeconds: numOr('ais-timeout', 60),
      displayName: `${aisModel} (AI Studio)`,
    };

    const liveModel = document.getElementById('live-model-preset').value || 'gemini-live-1';
    const liveCustomModel = document.getElementById('live-model-custom').value.trim();
    const liveResolvedModel = liveCustomModel || liveModel;
    base.geminiLive = {
      ...(base.geminiLive || {}),
      enabled: document.getElementById('live-enabled').checked,
      model: liveModel,
      customModel: liveCustomModel,
      surface: document.getElementById('live-surface').value || 'auto',
      thinkingLevel: document.getElementById('live-thinking').value || 'minimal',
      responseModality: document.getElementById('live-modality').value || 'AUDIO',
      voice: document.getElementById('live-voice').value.trim() || 'Fola',
      language: document.getElementById('live-language').value.trim() || 'zh-CN',
      vadMode: document.getElementById('live-vad').value || 'auto',
      timeoutSeconds: numOr('live-timeout', 30),
      ephemeralTokenTtlSeconds: numOr('live-token-ttl', 1800),
      enableGoogleSearch: document.getElementById('live-google-search').checked,
      enableInputTranscription: document.getElementById('live-input-transcription').checked,
      enableOutputTranscription: document.getElementById('live-output-transcription').checked,
      apiKey: document.getElementById('live-apikey').value.trim(),
      proxyUrl: document.getElementById('live-proxy').value.trim(),
      displayName: `${liveResolvedModel} (Gemini Live)`,
    };

    base.dshFallback = {
      ...(base.dshFallback || {}),
      enabled: document.getElementById('dsh-enabled').checked,
      autoFailoverOnExhausted: document.getElementById('dsh-auto-failover').checked,
      autoRecoverToAgy: document.getElementById('dsh-auto-recover').checked,
      provider: document.getElementById('dsh-provider').value.trim() || 'workbuddy',
      model: document.getElementById('dsh-model').value.trim() || 'deepseek-v4.1-flash',
      effort: document.getElementById('dsh-effort').value.trim(),
      displayName: document.getElementById('dsh-display-name').value.trim() || 'DeepSeek-V4.1-Flash (WorkBuddy)',
      timeoutSeconds: numOr('dsh-timeout', 90),
      dshBinPath: currentSettings?.dshFallback?.dshBinPath ?? base.dshFallback?.dshBinPath,
      workbuddyPluginPath: currentSettings?.dshFallback?.workbuddyPluginPath ?? base.dshFallback?.workbuddyPluginPath,
    };

    base.context = {
      ...(base.context || {}),
      enableCompaction: document.getElementById('ctx-enable-compaction').checked,
      maxTurnsBeforeCompact: numOr('ctx-max-turns', 25),
      maxCharsBeforeCompact: numOr('ctx-max-chars', 30000),
      maxCompactionsBeforeReset: numOr('ctx-max-comp', 3),
      summaryLookbackHours: numOr('ctx-summary-h', 6),
      historyRetentionHours: numOr('ctx-retain-h', 24),
      idleResetMinutes: numOr('ctx-idle-min', 30),
      idleResetMinInputTokens: numOr('ctx-idle-tok', 122918),
      contextWindowTokens: numOr('ctx-window', 1000000),
      mentionContextMessages: Math.max(0, Math.floor(numOr('ctx-mention-bg', 8))),
      emptyMentionContextMessages: Math.max(0, Math.floor(numOr('ctx-empty-mention-bg', 3))),
      groupBackgroundMessages: Math.max(0, Math.floor(numOr('ctx-group-bg', 6))),
      enableQuoteContext: document.getElementById('ctx-quote-enabled').checked,
      quoteContextBefore: Math.max(0, Math.floor(numOr('ctx-quote-before', 5))),
      quoteContextAfter: Math.max(0, Math.floor(numOr('ctx-quote-after', 5))),
      periodicBufferMaxMessages: Math.max(1, Math.floor(numOr('ctx-periodic-max', 30))),
      queuedMergeMaxMessages: Math.max(1, Math.floor(numOr('ctx-queued-max', 12))),
      summaryMaxMessages: Math.max(10, Math.floor(numOr('ctx-summary-max', 150))),
      fastReplyDirectContextMessages: Math.max(0, Math.floor(numOr('ctx-direct-fast-bg', 6))),
    };

    base.lateNight = {
      ...(base.lateNight || {}),
      enabled: document.getElementById('ln-enabled').checked,
      startTime: document.getElementById('ln-start').value.trim() || '00:45',
      endTime: document.getElementById('ln-end').value.trim() || '06:00',
      intervalSeconds: numOr('ln-interval', 10),
      chimeInThreshold: numOr('ln-threshold', 0.55),
    };
    delete base.lateNight.debounceMs;

    base.periodicChimeIn = {
      ...(base.periodicChimeIn || {}),
      enabled: document.getElementById('pc-enabled').checked,
      intervalSeconds: numOr('pc-interval', 30),
      threshold: numOr('pc-threshold', 0.65),
    };

    base.quota = {
      ...(base.quota || {}),
      pollIntervalSeconds: numOr('quota-interval', 300),
      exhaustedThreshold: numOr('quota-exhausted-th', 0.001),
    };

    base.concurrency = {
      ...(base.concurrency || {}),
      enabled: document.getElementById('conc-enabled').checked,
      fastReplyPoolSize: Math.max(0, Math.min(4, Math.floor(numOr('conc-pool-size', 1)))),
      staleQueueTimeoutSeconds: Math.max(0, numOr('conc-stale-sec', 20)),
      staleQueueMinNewMessages: Math.max(0, Math.floor(numOr('conc-stale-msgs', 5))),
      quoteWhenBusy: document.getElementById('conc-quote-busy').checked,
      syncFastReplyToMain: document.getElementById('conc-sync-main').checked,
    };

    const memHighThreshold = numOr('mem-threshold', 0.67);
    const memLowThreshold = numOr('mem-secondary-threshold', 0.43);
    const memSecondaryTtl = numOr('mem-secondary-ttl-hours', 72);
    if (memLowThreshold < 0 || memLowThreshold > 1 || memHighThreshold < 0 || memHighThreshold > 1) {
      toast('记忆阈值必须在 0~1 之间');
      return;
    }
    if (memLowThreshold > memHighThreshold) {
      toast('低档阈值 (二级记忆) 不能大于高档阈值 (长期记忆)');
      return;
    }
    if (!Number.isFinite(memSecondaryTtl) || memSecondaryTtl < 1) {
      toast('二级记忆有效期（小时）必须 >= 1');
      return;
    }

    base.memory = {
      ...(base.memory || {}),
      enabled: document.getElementById('mem-enabled').checked,
      dailyOrganizeEnabled: document.getElementById('mem-daily-organize').checked,
      dreamingEnabled: document.getElementById('mem-daily-organize').checked,
      requireApprovalForAutoExtract: document.getElementById('mem-require-approval')
        ? document.getElementById('mem-require-approval').checked
        : base.memory?.requireApprovalForAutoExtract !== false,
      allowGroupAutoMemory: document.getElementById('mem-allow-group-auto')
        ? document.getElementById('mem-allow-group-auto').checked
        : base.memory?.allowGroupAutoMemory === true,
      embeddingEnabled: document.getElementById('mem-embedding-enabled')
        ? document.getElementById('mem-embedding-enabled').checked
        : base.memory?.embeddingEnabled !== false,
      allowDirectCrossGroupRead: document.getElementById('mem-allow-cross-group')
        ? document.getElementById('mem-allow-cross-group').checked
        : base.memory?.allowDirectCrossGroupRead !== false,
      disableLongTermMemory: document.getElementById('mem-disable-long-term')
        ? document.getElementById('mem-disable-long-term').checked
        : base.memory?.disableLongTermMemory === true,
      dreamingHour: Math.max(0, Math.min(23, Math.floor(numOr('mem-dream-hour', 4)))),
      dreamingMinute: Math.max(0, Math.min(59, Math.floor(numOr('mem-dream-minute', 0)))),
      dreamingProvider: (document.getElementById('mem-dream-provider')?.value === 'agy' ? 'agy' : 'aistudio'),
      dreamingModel: (document.getElementById('mem-dream-model')?.value || '').trim() || undefined,
      dreamingEffort: (document.getElementById('mem-dream-effort')?.value || '').trim(),
      directIdleExtractSeconds: Math.max(15, Math.min(600, Math.floor(numOr('mem-direct-idle-sec', 75)))),
      scanIntervalSeconds: Math.max(15, Math.floor(numOr('mem-scan-interval', 120))),
      memorizeThreshold: memHighThreshold,
      secondaryMemorizeThreshold: memLowThreshold,
      secondaryTtlHours: memSecondaryTtl,
      maxEntriesPerChat: Math.max(10, Math.floor(numOr('mem-max-chat', 100))),
      maxGlobalEntries: Math.max(10, Math.floor(numOr('mem-max-global', 100))),
      coreInjectCount: Math.max(0, Math.floor(numOr('mem-core-inject', 10))),
      recallTopK: Math.max(0, Math.floor(numOr('mem-recall-k', 4))),
      autoExtractProvider: document.getElementById('mem-provider').value || 'aistudio_first',
    };

    base.wx = {
      ...(base.wx || {}),
      binPath: currentSettings?.wx?.binPath ?? base.wx?.binPath,
      serverUrl: document.getElementById('wx-server-url').value.trim(),
      account: document.getElementById('wx-account').value.trim(),
      reconnectDelayMs: numOr('wx-reconnect', 3000),
      sendWaitSeconds: numOr('wx-send-wait', 30),
      autoStartDaemon: Boolean(document.getElementById('wx-auto-start-daemon')?.checked),
    };

    base.webUi = {
      ...(base.webUi || {}),
      host: document.getElementById('webui-host').value.trim() || '127.0.0.1',
      port: numOr('webui-port', 3721),
      auth: {
        ...(currentSettings?.webUi?.auth || base.webUi?.auth || {}),
      },
    };

    base.bot = {
      ...(base.bot || {}),
      autoStart: document.getElementById('bot-autostart').checked,
      maxLogEntries: numOr('bot-max-logs', 300),
    };

    base.media = {
      ...(base.media || {}),
      enabled: document.getElementById('media-enabled').checked,
      enableStickers: document.getElementById('media-stickers').checked,
      enableImages: document.getElementById('media-images').checked,
      enableVoice: document.getElementById('media-voice').checked,
      enableFiles: document.getElementById('media-files').checked,
      ffmpegPath: currentSettings?.media?.ffmpegPath ?? base.media?.ffmpegPath,
      downloadWaitSeconds: numOr('media-wait', 20),
      maxCacheFiles: Math.max(0, Math.floor(numOr('media-cache', 100))),
      cacheRetentionDays: Math.max(1, numOr('media-retention-days', 14)),
    };

    base.linkSafety = {
      ...(base.linkSafety || {}),
      enabled: document.getElementById('link-safety-enabled')?.checked !== false,
      curlTimeoutSeconds: Math.max(2, Math.min(30, numOr('link-curl-timeout', 8))),
      scannerProvider: document.getElementById('link-scanner-provider')?.value || 'none',
      scannerTimeoutSeconds: Math.max(3, Math.min(60, numOr('link-scanner-timeout', 15))),
      proxyUrl: (document.getElementById('link-proxy')?.value || '').trim(),
      googleSafeBrowsingApiKey: (document.getElementById('link-gsb-key')?.value || '').trim(),
      cloudflareAccountId: (document.getElementById('link-cf-account')?.value || '').trim(),
      cloudflareApiToken: (document.getElementById('link-cf-token')?.value || '').trim(),
      cloudflareVisibility: document.getElementById('link-cf-vis')?.value === 'unlisted' ? 'unlisted' : 'public',
    };

    const umEnEl = document.getElementById('um-enabled');
    if (umEnEl) {
      base.usageMonitor = {
        ...(base.usageMonitor || {}),
        enabled: umEnEl.checked,
        mode: document.getElementById('um-mode')?.value || 'auto',
        standaloneUrl: (document.getElementById('um-standalone-url')?.value || 'http://127.0.0.1:8787').trim(),
        standaloneToken: (document.getElementById('um-standalone-token')?.value || '').trim(),
        pluginDir: currentSettings?.usageMonitor?.pluginDir ?? base.usageMonitor?.pluginDir,
        cacheTtlSeconds: Math.max(3, Math.min(300, Math.floor(numOr('um-cache-ttl', 15)))),
        timeoutMs: Math.max(2000, Math.min(60000, Math.floor(numOr('um-timeout-ms', 12000)))),
        autoIncludeSandboxRoots: document.getElementById('um-auto-sandbox-roots')?.checked !== false,
        botOnly: document.getElementById('um-bot-only')?.checked !== false,
      };
    }

    const vrProvEl = document.getElementById('vr-provider');
    if (vrProvEl) {
      base.voiceReply = {
        ...(base.voiceReply || {}),
        enabled: Boolean(document.getElementById('vr-enabled')?.checked),
        sendTranscriptText: Boolean(document.getElementById('vr-send-transcript')?.checked),
        provider: vrProvEl.value || 'gemini_live',
        ttsModel: document.getElementById('vr-tts-model')?.value || 'gemini-3.8-flash-lite-tts',
        ttsVoice: (document.getElementById('vr-tts-voice')?.value || 'Kore').trim(),
        ttsStyle: (document.getElementById('vr-tts-style')?.value || '').trim(),
        maxChars: Number(document.getElementById('vr-max-chars')?.value) || 180,
        keepAliveMinutes: Number(document.getElementById('vr-keepalive')?.value) || 30,
      };
    }

    const igEnEl = document.getElementById('ig-enabled');
    if (igEnEl) {
      base.imageGen = {
        ...(base.imageGen || {}),
        enabled: Boolean(igEnEl.checked),
        detectThreshold: Math.max(0.05, Math.min(0.99, numOr('ig-detect-threshold', 0.72))),
        modelOverride: (document.getElementById('ig-model-override')?.value || '').trim(),
        effortOverride: (document.getElementById('ig-effort-override')?.value || '').trim(),
        timeoutSeconds: Math.max(30, Math.min(600, Math.floor(numOr('ig-timeout-seconds', 120)))),
        maxConcurrent: Math.max(1, Math.min(8, Math.floor(numOr('ig-max-concurrent', 2)))),
        imageQuality: document.getElementById('ig-quality')?.value === 'original' ? 'original' : 'standard',
        defaultGroupDailyLimit: Math.max(0, Math.floor(numOr('ig-default-group-limit', 5))),
        defaultDirectDailyLimit: Math.max(0, Math.floor(numOr('ig-default-direct-limit', 0))),
      };
    }

    // 合并单会话覆盖阈值与群聊单成员阈值草稿
    const chatThError = applyThresholdDraftsToSettings(base);
    if (chatThError) {
      toast(chatThError);
      return;
    }

    const res = await fetch('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(base),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error);
    currentSettings = data.settings;
    snapshot = data.snapshot;
    document.getElementById('settings-editor').value = JSON.stringify(data.settings, null, 2);
    syncDecisionFormFromSettings(data.settings);
    renderHeader();
    renderUsage();
    renderSessions();
    toast(successMsg || '全部设置已保存并热重载');
  } catch (err) {
    toast('保存失败: ' + err.message);
  }
};

function renderPersonaSelector(keepKey) {
  const sel = document.getElementById('persona-select');
  if (!personas.length) return;
  if (keepKey && personas.some(p => p.key === keepKey)) {
    selectedPersonaKey = keepKey;
  } else if (!personas.some(p => p.key === selectedPersonaKey)) {
    selectedPersonaKey = personas[0].key;
  }
  sel.textContent = '';
  for (const p of personas) {
    const opt = document.createElement('option');
    opt.value = p.key;
    opt.textContent = String(p.label || '').replace(/\s*\u00b7\s*/g, ' / ');
    sel.appendChild(opt);
  }
  sel.value = selectedPersonaKey;
  const cur = personas.find(p => p.key === selectedPersonaKey) || personas[0];
  document.getElementById('persona-path').textContent = cur.filePath || '';
  document.getElementById('persona-editor').value = cur.content || '';
}

async function loadInitial() {
  const res = await fetch('/api/snapshot');
  if (res.status === 401) {
    redirectToLogin();
    return false;
  }
  const data = await res.json();
  snapshot = data.snapshot;
  currentSettings = data.settings;
  logs = data.logs || [];
  personas = data.personas || [];
  document.getElementById('settings-editor').value = JSON.stringify(data.settings, null, 2);
  syncDecisionFormFromSettings(data.settings);
  renderPersonaSelector('agy');
  renderHeader();
  renderAlertsAndApprovals();
  renderWorkbench();
  fillWorkbenchSettingsForm();
  void loadWorkbenchSystemPrompt();
  renderUsage();
  renderSessions();
  renderLogs({ forceBottom: true });
  void loadAgyModels(false).then(() => { renderSessions(); renderAlertsAndApprovals(); renderWorkbench(); fillWorkbenchSettingsForm(); });
  return true;
}

function connectSSE() {
  if (sseSource) {
    sseSource.close();
    sseSource = null;
  }
  sseSource = new EventSource('/api/events');
  sseSource.addEventListener('state', (ev) => {
    snapshot = JSON.parse(ev.data);
    renderHeader();
    renderAlertsAndApprovals();
    renderWorkbench();
    renderUsage();
    renderSessions();
  });
  sseSource.addEventListener('log', (ev) => {
    logs.push(JSON.parse(ev.data));
    if (logs.length > 400) logs.shift();
    renderLogs({ addedCount: 1 });
  });
  sseSource.addEventListener('workbench_trace', (ev) => {
    try {
      const run = JSON.parse(ev.data);
      if (run && run.runId) {
        onWorkbenchTraceUpdate(run);
      }
    } catch {}
  });
}

async function bootstrap() {
  const res = await fetch('/api/auth/status');
  authStatus = await res.json();
  renderAuthStatus();
  if (!authStatus.authenticated) {
    redirectToLogin();
    return;
  }
  const ok = await loadInitial();
  if (ok) connectSSE();
}

document.getElementById('btn-logout').addEventListener('click', async () => {
  await fetch('/api/auth/logout', { method: 'POST' });
  if (sseSource) sseSource.close();
  redirectToLogin();
});

document.getElementById('btn-set-pwd').addEventListener('click', async () => {
  const currentPassword = document.getElementById('sec-cur-pwd').value;
  const newPassword = document.getElementById('sec-new-pwd').value;
  try {
    if (authStatus?.passwordSet && !currentPassword) {
      toast('修改密码请输入当前密码');
      return;
    }
    const body = { newPassword };
    if (authStatus?.passwordSet) body.currentPassword = currentPassword;
    const res = await fetch('/api/auth/password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error);
    authStatus = data.status;
    document.getElementById('sec-cur-pwd').value = '';
    document.getElementById('sec-new-pwd').value = '';
    renderAuthStatus();
    toast('管理密码已更新（旧远程 Token 已全部失效）');
  } catch (err) {
    toast('设置失败: ' + err.message);
  }
});

document.getElementById('btn-reg-passkey').addEventListener('click', async () => {
  if (!window.PublicKeyCredential || !navigator.credentials) {
    toast('当前浏览器或非 HTTPS/localhost 环境不支持 Passkey');
    return;
  }
  try {
    const optRes = await fetch('/api/auth/passkey/register/options', { method: 'POST' });
    const optData = await optRes.json();
    if (!optData.ok) throw new Error(optData.error);

    const opts = optData.options;
    const publicKey = {
      ...opts,
      challenge: b64uToBuf(opts.challenge),
      user: { ...opts.user, id: b64uToBuf(opts.user.id) },
      excludeCredentials: (opts.excludeCredentials || []).map(c => ({
        ...c,
        id: b64uToBuf(c.id),
      })),
    };
    const cred = await navigator.credentials.create({ publicKey });
    const response = {
      id: cred.id,
      rawId: bufToB64u(cred.rawId),
      type: cred.type,
      response: {
        attestationObject: bufToB64u(cred.response.attestationObject),
        clientDataJSON: bufToB64u(cred.response.clientDataJSON),
        transports: cred.response.getTransports ? cred.response.getTransports() : undefined,
      },
      clientExtensionResults: cred.getClientExtensionResults?.() || {},
    };
    const name = document.getElementById('sec-pk-name').value.trim();
    const verRes = await fetch('/api/auth/passkey/register/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ challengeId: optData.challengeId, name, response }),
    });
    const verData = await verRes.json();
    if (!verData.ok) throw new Error(verData.error);
    authStatus = verData.status;
    document.getElementById('sec-pk-name').value = '';
    renderAuthStatus();
    toast(`Passkey「${verData.passkey.name}」绑定成功`);
  } catch (err) {
    toast('Passkey 注册失败: ' + (err.message || err));
  }
});

window.deletePasskey = async function(encodedId) {
  if (!window.confirm('确定删除该 Passkey 吗？')) return;
  const res = await fetch(`/api/auth/passkey/${encodedId}`, { method: 'DELETE' });
  const data = await res.json();
  if (data.ok) {
    authStatus = data.status;
    renderAuthStatus();
    toast('Passkey 已删除');
  } else {
    toast('删除失败: ' + data.error);
  }
};

// 活跃窗口与临时授权倒计时每秒刷新（确保归零瞬间执行最后一次重绘以切回休眠巡检状态）
let hadActiveCountdown = false;
setInterval(() => {
  const now = Date.now();
  const hasActiveCountdown = Boolean(snapshot?.sessions?.some(s =>
    Boolean(s.activeUntil && s.activeUntil > now)
  ));
  const domHasActiveBand = Boolean(document.querySelector('#sessions-grid .inset-band.active'));
  if (hasActiveCountdown || hadActiveCountdown || domHasActiveBand) {
    hadActiveCountdown = hasActiveCountdown;
    renderSessions();
  }
}, 1000);

document.getElementById('btn-clear-alerts').addEventListener('click', async () => {
  const res = await fetch('/api/alerts/clear', { method: 'POST' });
  const data = await res.json();
  if (data.ok) {
    snapshot = data.snapshot;
    renderAlertsAndApprovals();
    toast('安全告警已清空');
  }
});

document.getElementById('btn-toggle').addEventListener('click', async () => {
  const url = snapshot?.running ? '/api/bot/stop' : '/api/bot/start';
  const res = await fetch(url, { method: 'POST' });
  const data = await res.json();
  if (data.ok) {
    snapshot = data.snapshot;
    renderHeader();
    toast(snapshot.running ? '已启动监听' : '已暂停监听');
  } else {
    toast('操作失败: ' + data.error);
  }
});

document.getElementById('btn-refresh').addEventListener('click', async () => {
  const res = await fetch('/api/bot/refresh-wx', { method: 'POST' });
  const data = await res.json();
  if (data.ok) {
    snapshot = data.snapshot;
    renderHeader();
    renderUsage();
    renderSessions();
    toast('已刷新 wx 状态');
  }
});

document.getElementById('btn-refresh-usage').addEventListener('click', async () => {
  const btn = document.getElementById('btn-refresh-usage');
  btn.disabled = true;
  btn.textContent = '刷新中...';
  try {
    const res = await fetch('/api/usage/refresh', { method: 'POST' });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error);
    snapshot = data.snapshot;
    renderHeader();
    renderUsage();
    toast('账户剩余额度已更新');
  } catch (err) {
    toast('刷新失败: ' + err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '刷新剩余额度';
  }
});

document.getElementById('btn-switch-backend').addEventListener('click', async () => {
  const target = document.getElementById('backend-select').value;
  const btn = document.getElementById('btn-switch-backend');
  btn.disabled = true;
  btn.textContent = '切换并迁移上下文中...';
  try {
    const res = await fetch('/api/backend/switch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ backend: target }),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error);
    snapshot = data.snapshot;
    renderHeader();
    renderUsage();
    renderSessions();
    const label = target === 'dsh' ? 'DeepSeek Harness' : target === 'aistudio' ? 'AI Studio API' : 'Antigravity CLI';
    toast(`已切换至 ${label}，上下文已压缩迁移`);
  } catch (err) {
    toast('切换失败: ' + err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '切换主引擎';
    renderHeader();
  }
});

document.getElementById('log-filter').addEventListener('change', () => renderLogs({ forceBottom: true }));

document.getElementById('btn-clear-logs').addEventListener('click', async () => {
  await fetch('/api/logs/clear', { method: 'POST' });
  logs = [];
  renderLogs({ forceBottom: true });
  toast('日志已清空');
});

document.querySelectorAll('.btn-save-all-visual').forEach((btn) => {
  btn.addEventListener('click', () => {
    void saveVisualSettings('全部设置已保存并热重载');
  });
});

// --- Link Safety conditional field visibility ---
function syncLinkScannerFields() {
  const prov = document.getElementById('link-scanner-provider')?.value || 'none';
  const gsbWrap = document.getElementById('link-gsb-wrap');
  const cfAcc = document.getElementById('link-cf-account-wrap');
  const cfTok = document.getElementById('link-cf-token-wrap');
  const cfVis = document.getElementById('link-cf-vis-wrap');
  if (gsbWrap) gsbWrap.style.display = prov === 'google_safe_browsing' ? '' : 'none';
  const showCf = prov === 'cloudflare_url_scanner';
  if (cfAcc) cfAcc.style.display = showCf ? '' : 'none';
  if (cfTok) cfTok.style.display = showCf ? '' : 'none';
  if (cfVis) cfVis.style.display = showCf ? '' : 'none';
}
document.getElementById('link-scanner-provider')?.addEventListener('change', syncLinkScannerFields);

// --- Manual Cache Cleanup ---
document.getElementById('btn-run-cache-cleanup')?.addEventListener('click', async () => {
  const btn = document.getElementById('btn-run-cache-cleanup');
  if (btn) { btn.disabled = true; btn.textContent = '清理中...'; }
  try {
    const res = await fetch('/api/cache/cleanup', { method: 'POST' });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || '清理失败');
    const mb = ((data.freedBytes || 0) / (1024 * 1024)).toFixed(2);
    toast(`已清理 ${data.deletedFiles} 个过期文件、${data.deletedDirs} 个空目录（释放 ${mb} MB，保留 ${data.retentionDays} 天）`);
  } catch (err) {
    toast('清理缓存失败: ' + err.message);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '立即清理过期缓存'; }
  }
});

// --- Per-Chat & Per-Member Threshold Drafts ---
const MEMBER_TH_FIELDS = [
  { key: 'chimeInThreshold', label: '活跃插话' },
  { key: 'periodicChimeInThreshold', label: '白天巡检' },
  { key: 'lateNightChimeInThreshold', label: '深夜巡检' },
  { key: 'webSearchThreshold', label: '联网搜索' },
  { key: 'memorizeThreshold', label: '长期记忆' },
  { key: 'secondaryMemorizeThreshold', label: '二级记忆' },
];
let chatThresholdDrafts = {}; // chatId -> override fields
let memberThresholdDrafts = {}; // chatId -> { [wxid]: { displayName?, ...fields } }
let memberDirectoryCache = {}; // chatId -> Array<{ id, displayName, aliases }>

function initThresholdDraftsFromSettings(settings) {
  chatThresholdDrafts = {};
  memberThresholdDrafts = {};
  const chats = Array.isArray(settings?.watchChats) ? settings.watchChats : [];
  for (const c of chats) {
    if (!c || !c.chatId) continue;
    chatThresholdDrafts[c.chatId] = {
      activeWindowSeconds: c.activeWindowSeconds ?? '',
      maxChimeInsPerWindow: c.maxChimeInsPerWindow ?? '',
      debounceMs: c.debounceMs ?? '',
      recentContextMessages: c.recentContextMessages ?? '',
      emptyMentionContextMessages: c.emptyMentionContextMessages ?? '',
      periodicChimeInIntervalSeconds: c.periodicChimeInIntervalSeconds ?? '',
      periodicChimeInThreshold: c.periodicChimeInThreshold ?? '',
      idleResetMinutes: c.idleResetMinutes ?? '',
      idleResetMinInputTokens: c.idleResetMinInputTokens ?? '',
      imageGenEnabled: typeof c.imageGenEnabled === 'boolean' ? String(c.imageGenEnabled) : '',
      imageGenDailyLimit: c.imageGenDailyLimit ?? '',
    };
    const mt = c.memberThresholds && typeof c.memberThresholds === 'object' ? c.memberThresholds : {};
    memberThresholdDrafts[c.chatId] = JSON.parse(JSON.stringify(mt));
  }
}

function applyThresholdDraftsToSettings(base) {
  const chats = Array.isArray(base?.watchChats) ? base.watchChats : [];
  const parseOptNum = (v) => {
    const s = String(v ?? '').trim();
    if (!s) return undefined;
    const n = Number(s);
    return Number.isFinite(n) ? n : NaN;
  };
  for (const c of chats) {
    if (!c || !c.chatId) continue;
    const cd = chatThresholdDrafts[c.chatId];
    if (cd) {
      const keys = [
        'activeWindowSeconds',
        'maxChimeInsPerWindow',
        'debounceMs',
        'recentContextMessages',
        'emptyMentionContextMessages',
        'periodicChimeInIntervalSeconds',
        'periodicChimeInThreshold',
        'idleResetMinutes',
        'idleResetMinInputTokens',
        'imageGenDailyLimit',
      ];
      for (const k of keys) {
        const parsed = parseOptNum(cd[k]);
        if (Number.isNaN(parsed)) return `会话「${c.name || c.chatId}」的 ${k} 必须是数字`;
        if (parsed === undefined) delete c[k];
        else {
          if (k === 'periodicChimeInThreshold' && (parsed < 0 || parsed > 1)) {
            return `会话「${c.name || c.chatId}」的白天巡检阈值必须在 0~1 之间`;
          }
          if (k === 'emptyMentionContextMessages' && parsed < 0) {
            return `会话「${c.name || c.chatId}」的空@前文条数必须 >= 0`;
          }
          if (k === 'imageGenDailyLimit' && parsed < 0) {
            return `会话「${c.name || c.chatId}」的每日生图上限必须 >= 0`;
          }
          c[k] = k === 'emptyMentionContextMessages' || k === 'imageGenDailyLimit' ? Math.floor(parsed) : parsed;
        }
      }
      if (cd.imageGenEnabled === 'true') c.imageGenEnabled = true;
      else if (cd.imageGenEnabled === 'false') c.imageGenEnabled = false;
      else delete c.imageGenEnabled;
    }
    const md = memberThresholdDrafts[c.chatId];
    if (md && typeof md === 'object') {
      const clean = {};
      for (const [uid, ov] of Object.entries(md)) {
        if (!uid || !ov || typeof ov !== 'object') continue;
        const entry = {};
        let hasVal = false;
        for (const f of MEMBER_TH_FIELDS) {
          const parsed = parseOptNum(ov[f.key]);
          if (Number.isNaN(parsed)) return `成员 ${ov.displayName || uid} 的「${f.label}」阈值必须是 0~1 的数字`;
          if (parsed !== undefined) {
            if (parsed < 0 || parsed > 1) return `成员 ${ov.displayName || uid} 的「${f.label}」阈值必须在 0~1 之间`;
            entry[f.key] = parsed;
            hasVal = true;
          }
        }
        if (entry.secondaryMemorizeThreshold !== undefined && entry.memorizeThreshold !== undefined && entry.secondaryMemorizeThreshold > entry.memorizeThreshold) {
          return `成员 ${ov.displayName || uid} 的二级记忆阈值不能大于长期记忆阈值`;
        }
        if (hasVal) {
          if (ov.displayName) entry.displayName = String(ov.displayName);
          clean[uid] = entry;
        }
      }
      if (Object.keys(clean).length > 0) c.memberThresholds = clean;
      else delete c.memberThresholds;
    }
  }
  return null;
}

const CHAT_TH_INPUT_MAP = [
  ['th-chat-active-win', 'activeWindowSeconds'],
  ['th-chat-max-chime', 'maxChimeInsPerWindow'],
  ['th-chat-debounce', 'debounceMs'],
  ['th-chat-recent-ctx', 'recentContextMessages'],
  ['th-chat-empty-mention-ctx', 'emptyMentionContextMessages'],
  ['th-chat-pc-interval', 'periodicChimeInIntervalSeconds'],
  ['th-chat-pc-th', 'periodicChimeInThreshold'],
  ['th-chat-idle-min', 'idleResetMinutes'],
  ['th-chat-idle-tok', 'idleResetMinInputTokens'],
  ['th-chat-image-gen-enabled', 'imageGenEnabled'],
  ['th-chat-image-gen-limit', 'imageGenDailyLimit'],
];

window.renderChatThresholdEditor = function() {
  const sel = document.getElementById('th-chat-select');
  if (!sel) return;
  const chats = Array.isArray(currentSettings?.watchChats) ? currentSettings.watchChats : [];
  const prev = sel.value;
  sel.textContent = '';
  if (!chats.length) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = '暂无监听会话';
    sel.appendChild(opt);
    return;
  }
  for (const c of chats) {
    const opt = document.createElement('option');
    opt.value = c.chatId;
    opt.textContent = `${formatDisplayName(c.name, c.chatId)} (${c.type === 'group' ? '群聊' : '私聊'})`;
    sel.appendChild(opt);
  }
  if (prev && chats.some(c => c.chatId === prev)) sel.value = prev;
  const curId = sel.value;
  const draft = chatThresholdDrafts[curId] || {};
  for (const [elId, field] of CHAT_TH_INPUT_MAP) {
    const el = document.getElementById(elId);
    if (el) el.value = draft[field] !== undefined && draft[field] !== '' ? String(draft[field]) : '';
  }
};

document.getElementById('th-chat-select')?.addEventListener('change', () => {
  window.renderChatThresholdEditor();
});
for (const [elId, field] of CHAT_TH_INPUT_MAP) {
  const el = document.getElementById(elId);
  if (!el) continue;
  const handler = (e) => {
    const chatId = document.getElementById('th-chat-select')?.value;
    if (!chatId) return;
    if (!chatThresholdDrafts[chatId]) chatThresholdDrafts[chatId] = {};
    chatThresholdDrafts[chatId][field] = e.target.value;
  };
  el.addEventListener('input', handler);
  if (el.tagName === 'SELECT') el.addEventListener('change', handler);
}
document.getElementById('btn-th-chat-clear')?.addEventListener('click', () => {
  const chatId = document.getElementById('th-chat-select')?.value;
  if (!chatId) return;
  chatThresholdDrafts[chatId] = {};
  window.renderChatThresholdEditor();
  toast('已清空当前会话覆写草稿，点击保存后生效');
});

function getInheritedPlaceholder(chatId, fieldKey) {
  const chat = (currentSettings?.watchChats || []).find(c => c.chatId === chatId);
  const d = currentSettings?.decision || {};
  const pc = currentSettings?.periodicChimeIn || {};
  const ln = currentSettings?.lateNight || {};
  const mem = currentSettings?.memory || {};
  if (fieldKey === 'chimeInThreshold') return `默认 ${d.chimeInThreshold ?? 0.6}`;
  if (fieldKey === 'periodicChimeInThreshold') return `默认 ${chat?.periodicChimeInThreshold ?? pc.threshold ?? d.chimeInThreshold ?? 0.65}`;
  if (fieldKey === 'lateNightChimeInThreshold') return `默认 ${ln.chimeInThreshold ?? d.chimeInThreshold ?? 0.55}`;
  if (fieldKey === 'webSearchThreshold') return `默认 ${d.webSearchThreshold ?? 0.65}`;
  if (fieldKey === 'memorizeThreshold') return `默认 ${mem.memorizeThreshold ?? 0.67}`;
  if (fieldKey === 'secondaryMemorizeThreshold') return `默认 ${mem.secondaryMemorizeThreshold ?? 0.43}`;
  return '继承默认';
}

window.populateMemberGroupSelect = function() {
  const sel = document.getElementById('th-member-group-select');
  if (!sel) return;
  const groups = (currentSettings?.watchChats || []).filter(c => c.type === 'group' && c.chatId);
  const prev = sel.value;
  sel.textContent = '';
  if (!groups.length) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = '暂无监听群聊';
    sel.appendChild(opt);
    return;
  }
  for (const g of groups) {
    const opt = document.createElement('option');
    opt.value = g.chatId;
    opt.textContent = formatDisplayName(g.name, g.chatId);
    sel.appendChild(opt);
  }
  if (prev && groups.some(g => g.chatId === prev)) sel.value = prev;
};

function renderThresholdMembersList() {
  const container = document.getElementById('th-members-list');
  const groupId = document.getElementById('th-member-group-select')?.value;
  if (!container) return;
  if (!groupId) {
    container.innerHTML = '<div class="subtext" style="padding:12px;">请先选择监听中的群聊</div>';
    return;
  }
  const query = (document.getElementById('th-member-search')?.value || '').trim().toLowerCase();
  const onlyCustom = Boolean(document.getElementById('th-member-only-custom')?.checked);
  const drafts = memberThresholdDrafts[groupId] || {};
  const dir = memberDirectoryCache[groupId] || [];
  const mergedMap = new Map();
  for (const m of dir) {
    mergedMap.set(m.id, { id: m.id, displayName: m.displayName || m.id, aliases: m.aliases || [] });
  }
  for (const [uid, ov] of Object.entries(drafts)) {
    if (!mergedMap.has(uid)) {
      mergedMap.set(uid, { id: uid, displayName: ov?.displayName || uid, aliases: [] });
    }
  }

  const allItems = Array.from(mergedMap.values()).map(m => {
    const ov = drafts[m.id] || {};
    const hasOverride = MEMBER_TH_FIELDS.some(f => ov[f.key] !== undefined && String(ov[f.key]).trim() !== '');
    return { ...m, ov, hasOverride };
  });
  const customCount = allItems.filter(i => i.hasOverride).length;
  const summaryEl = document.getElementById('th-members-summary');
  if (summaryEl) {
    summaryEl.textContent = `已自定义 ${customCount} 人 | 群成员共 ${allItems.length} 人`;
  }

  const items = allItems.filter(item => {
    if (onlyCustom && !item.hasOverride) return false;
    if (!query) return true;
    const hay = [item.displayName, item.id, ...(item.aliases || [])].join(' ').toLowerCase();
    return hay.includes(query);
  });

  items.sort((a, b) => {
    if (a.hasOverride !== b.hasOverride) return a.hasOverride ? -1 : 1;
    return formatDisplayName(a.displayName, a.id).localeCompare(formatDisplayName(b.displayName, b.id), 'zh-CN');
  });

  container.textContent = '';
  if (!items.length) {
    const empty = document.createElement('div');
    empty.className = 'subtext';
    empty.style.padding = '12px';
    empty.textContent = onlyCustom
      ? '暂无已自定义阈值的成员，可取消勾选「仅显示已自定义」或搜索昵称添加覆盖'
      : '未匹配到群成员（可点击「刷新群成员」或展开上方手动添加 wxid）';
    container.appendChild(empty);
    return;
  }

  for (const item of items) {
    const row = document.createElement('div');
    row.className = 'member-th-row member-th-row-compact' + (item.hasOverride ? ' has-override' : '');
    row.dataset.uid = item.id;

    const head = document.createElement('div');
    head.className = 'member-th-head';
    const info = document.createElement('div');
    const nameSpan = document.createElement('span');
    nameSpan.className = 'member-th-name';
    nameSpan.textContent = formatDisplayName(item.displayName, item.id);
    info.appendChild(nameSpan);
    if (item.aliases && item.aliases.length) {
      const aliasSpan = document.createElement('span');
      aliasSpan.className = 'subtext';
      aliasSpan.style.marginLeft = '8px';
      aliasSpan.textContent = `曾用名: ${item.aliases.slice(0, 3).join('/')}`;
      info.appendChild(aliasSpan);
    }
    const idDiv = document.createElement('div');
    idDiv.className = 'subtext mono';
    idDiv.textContent = item.id;
    info.appendChild(idDiv);

    const resetBtn = document.createElement('button');
    resetBtn.type = 'button';
    resetBtn.className = 'compact';
    resetBtn.textContent = '恢复继承';
    resetBtn.addEventListener('click', () => window.resetMemberThreshold(groupId, item.id));
    head.append(info, resetBtn);

    const gridEl = document.createElement('div');
    gridEl.className = 'member-th-grid';
    for (const f of MEMBER_TH_FIELDS) {
      const val = item.ov[f.key] !== undefined && item.ov[f.key] !== null ? String(item.ov[f.key]) : '';
      const fieldDiv = document.createElement('div');
      fieldDiv.className = 'member-th-field';
      const lbl = document.createElement('span');
      lbl.className = 'subtext';
      lbl.textContent = f.label;
      const inp = document.createElement('input');
      inp.type = 'text';
      inp.value = val;
      inp.placeholder = getInheritedPlaceholder(groupId, f.key);
      inp.dataset.groupId = groupId;
      inp.dataset.uid = item.id;
      inp.dataset.uname = item.displayName || '';
      inp.dataset.field = f.key;
      inp.addEventListener('input', () => window.onMemberThresholdInput(inp));
      fieldDiv.append(lbl, inp);
      gridEl.appendChild(fieldDiv);
    }

    row.append(head, gridEl);
    container.appendChild(row);
  }
}

window.onMemberThresholdInput = function(el) {
  const groupId = el.dataset.groupId;
  const uid = el.dataset.uid;
  const uname = el.dataset.uname;
  const field = el.dataset.field;
  if (!groupId || !uid || !field) return;
  if (!memberThresholdDrafts[groupId]) memberThresholdDrafts[groupId] = {};
  if (!memberThresholdDrafts[groupId][uid]) memberThresholdDrafts[groupId][uid] = { displayName: uname };
  const val = el.value.trim();
  if (val === '') {
    delete memberThresholdDrafts[groupId][uid][field];
  } else {
    memberThresholdDrafts[groupId][uid][field] = val;
    if (uname) memberThresholdDrafts[groupId][uid].displayName = uname;
  }
  const row = el.closest('.member-th-row');
  if (row) {
    const ov = memberThresholdDrafts[groupId][uid];
    const hasAny = MEMBER_TH_FIELDS.some(f => ov[f.key] !== undefined && String(ov[f.key]).trim() !== '');
    row.classList.toggle('has-override', hasAny);
  }
};

window.resetMemberThreshold = function(groupId, uid) {
  if (memberThresholdDrafts[groupId]) {
    delete memberThresholdDrafts[groupId][uid];
  }
  renderThresholdMembersList();
  toast('已恢复该成员继承默认阈值，点击保存后生效');
};

window.loadThresholdMembers = async function(force = false) {
  const groupId = document.getElementById('th-member-group-select')?.value;
  const container = document.getElementById('th-members-list');
  const btn = document.getElementById('btn-th-members-refresh');
  if (!groupId) {
    renderThresholdMembersList();
    return;
  }
  if (!force && memberDirectoryCache[groupId]) {
    renderThresholdMembersList();
    return;
  }
  if (btn) { btn.disabled = true; btn.textContent = '拉取中...'; }
  if (container && !memberDirectoryCache[groupId]) {
    container.innerHTML = '<div class="subtext" style="padding:12px;">正在拉取群成员列表...</div>';
  }
  try {
    const res = await fetch(`/api/sessions/${encodeURIComponent(groupId)}/members${force ? '?refresh=1' : ''}`);
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || '拉取失败');
    memberDirectoryCache[groupId] = Array.isArray(data.items) ? data.items : [];
    if (force) toast(`已刷新 ${memberDirectoryCache[groupId].length} 位群成员`);
    renderThresholdMembersList();
  } catch (err) {
    if (container) {
      container.textContent = '';
      const errDiv = document.createElement('div');
      errDiv.className = 'subtext';
      errDiv.style.padding = '12px';
      errDiv.style.color = 'var(--red)';
      errDiv.textContent = `拉取群成员失败: ${err.message}`;
      container.appendChild(errDiv);
    }
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '刷新群成员'; }
  }
};

document.getElementById('th-member-group-select')?.addEventListener('change', () => {
  void window.loadThresholdMembers(false);
});
document.getElementById('btn-th-members-refresh')?.addEventListener('click', () => {
  void window.loadThresholdMembers(true);
});
document.getElementById('th-member-search')?.addEventListener('input', renderThresholdMembersList);
document.getElementById('th-member-only-custom')?.addEventListener('change', renderThresholdMembersList);
document.getElementById('btn-th-member-add')?.addEventListener('click', () => {
  const groupId = document.getElementById('th-member-group-select')?.value;
  const uid = (document.getElementById('th-member-manual-id')?.value || '').trim();
  const uname = (document.getElementById('th-member-manual-name')?.value || '').trim() || uid;
  if (!groupId || !uid) {
    toast('请选择群聊并填写成员 wxid');
    return;
  }
  if (!memberThresholdDrafts[groupId]) memberThresholdDrafts[groupId] = {};
  if (!memberThresholdDrafts[groupId][uid]) {
    memberThresholdDrafts[groupId][uid] = { displayName: uname };
  } else if (uname) {
    memberThresholdDrafts[groupId][uid].displayName = uname;
  }
  if (!memberDirectoryCache[groupId]) memberDirectoryCache[groupId] = [];
  if (!memberDirectoryCache[groupId].some(m => m.id === uid)) {
    memberDirectoryCache[groupId].unshift({ id: uid, displayName: uname, aliases: [] });
  }
  document.getElementById('th-member-manual-id').value = '';
  document.getElementById('th-member-manual-name').value = '';
  renderThresholdMembersList();
  toast(`已添加成员 ${uname}，请填写阈值后保存`);
});

document.getElementById('btn-refresh-agy-models').addEventListener('click', () => {
  void loadAgyModels(true);
});

document.getElementById('btn-format-json').addEventListener('click', () => {
  try {
    const parsed = JSON.parse(document.getElementById('settings-editor').value);
    document.getElementById('settings-editor').value = JSON.stringify(parsed, null, 2);
    toast('JSON 已格式化');
  } catch (err) {
    toast('JSON 语法错误: ' + err.message);
  }
});

document.getElementById('btn-save-settings').addEventListener('click', async () => {
  try {
    const parsed = JSON.parse(document.getElementById('settings-editor').value);
    const res = await fetch('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(parsed),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error);
    currentSettings = data.settings;
    snapshot = data.snapshot;
    syncDecisionFormFromSettings(data.settings);
    renderHeader();
    renderSessions();
    toast('settings.json 已保存并热重载');
  } catch (err) {
    toast('保存失败: ' + err.message);
  }
});

document.getElementById('btn-toggle-key').addEventListener('click', () => {
  const inp = document.getElementById('dec-apikey');
  const btn = document.getElementById('btn-toggle-key');
  if (inp.type === 'password') {
    inp.type = 'text';
    btn.textContent = '隐藏';
  } else {
    inp.type = 'password';
    btn.textContent = '显示';
  }
});

document.getElementById('btn-save-decision')?.addEventListener('click', () => {
  void saveVisualSettings('Gemini Decision 配置已保存并热重载');
});

document.getElementById('btn-save-aistudio')?.addEventListener('click', () => {
  void saveVisualSettings('AI Studio API 配置已保存并热重载');
});

document.getElementById('btn-save-live')?.addEventListener('click', () => {
  void saveVisualSettings('Gemini Live 预留配置已保存并热重载');
});

document.getElementById('btn-test-live').addEventListener('click', async () => {
  const btn = document.getElementById('btn-test-live');
  const oldText = btn.textContent;
  btn.disabled = true;
  btn.textContent = '探测中...';
  try {
    const res = await fetch('/api/gemini-live/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        apiKey: document.getElementById('live-apikey').value.trim(),
        proxyUrl: document.getElementById('live-proxy').value.trim(),
        model: document.getElementById('live-model-preset').value,
        customModel: document.getElementById('live-model-custom').value.trim(),
        surface: document.getElementById('live-surface').value,
        thinkingLevel: document.getElementById('live-thinking').value,
        vadMode: document.getElementById('live-vad').value,
      }),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error);
    const meta = data.inputTokenLimit ? `，上下文上限 ${data.inputTokenLimit}` : '';
    toast(`Gemini Live 连通成功！${data.model} [${data.surface}] (${data.durationMs}ms)${meta}`);
  } catch (err) {
    toast('测试失败: ' + err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = oldText;
  }
});

document.getElementById('btn-test-aistudio').addEventListener('click', async () => {
  const btn = document.getElementById('btn-test-aistudio');
  const oldText = btn.textContent;
  btn.disabled = true;
  btn.textContent = '测试中...';
  try {
    const res = await fetch('/api/aistudio/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        apiKey: document.getElementById('ais-apikey').value.trim(),
        proxyUrl: document.getElementById('ais-proxy').value.trim(),
        model: document.getElementById('ais-model').value.trim(),
      }),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error);
    toast(`AI Studio 连通成功！${data.model} (${data.durationMs}ms) 回复: ${data.reply}`);
  } catch (err) {
    toast('测试失败: ' + err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = oldText;
  }
});

document.getElementById('btn-test-decision').addEventListener('click', async () => {
  const btn = document.getElementById('btn-test-decision');
  const oldText = btn.textContent;
  btn.disabled = true;
  btn.textContent = '测试中 (5s)...';
  try {
    const res = await fetch('/api/decision/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        apiKey: document.getElementById('dec-apikey').value.trim(),
        proxyUrl: document.getElementById('dec-proxy').value.trim(),
        model: document.getElementById('dec-model').value.trim(),
      }),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error);
    const proxyInfo = data.proxyUsed ? ` / 代理 ${data.proxyUsed}` : ' / 直连';
    toast(`连通成功！${data.model} (${data.durationMs}ms${proxyInfo})，测试联网概率 ${(data.sampleProb * 100).toFixed(1)}%`);
  } catch (err) {
    toast('测试失败: ' + err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = oldText;
  }
});

document.getElementById('persona-select').addEventListener('change', (e) => {
  selectedPersonaKey = e.target.value;
  const cur = personas.find(p => p.key === selectedPersonaKey);
  if (cur) {
    document.getElementById('persona-path').textContent = cur.filePath || '';
    document.getElementById('persona-editor').value = cur.content || '';
  }
});

document.getElementById('btn-add-model-persona').addEventListener('click', () => {
  const modelId = window.prompt('输入要绑定专属人设的模型 ID（例如 deepseek-v4.1-flash 或 gemini-helium-low）：');
  if (!modelId || !modelId.trim()) return;
  const key = modelId.trim();
  if (!personas.some(p => p.key === key)) {
    const safe = key.replace(/[^a-zA-Z0-9._-]/g, '_');
    personas.push({
      key,
      label: `自定义模型 / ${key}`,
      filePath: `prompts/persona-${safe}.md`,
      content: `# Role: ${key} 专属人设\n\n请在这里编写该模型的角色设定与说话风格...`,
    });
  }
  renderPersonaSelector(key);
  toast(`已切换到「${key}」，编辑后点击「保存当前人设」即可自动写入配置`);
});

document.getElementById('btn-save-persona').addEventListener('click', async () => {
  try {
    const content = document.getElementById('persona-editor').value;
    const res = await fetch('/api/persona', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: selectedPersonaKey, content }),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error);
    if (data.personas) personas = data.personas;
    if (data.settings) {
      currentSettings = data.settings;
      document.getElementById('settings-editor').value = JSON.stringify(data.settings, null, 2);
    }
    renderPersonaSelector(selectedPersonaKey);
    if (selectedPersonaKey === 'workbench' && typeof loadWorkbenchSystemPrompt === 'function') {
      void loadWorkbenchSystemPrompt();
    }
    toast(`人设 [${selectedPersonaKey}] 已保存并热重载（新会话生效）`);
  } catch (err) {
    toast('保存失败: ' + err.message);
  }
});

function renderWxChats() {
  const q = document.getElementById('wx-chat-search').value.trim().toLowerCase();
  const filtered = wxChats.filter(c =>
    !q || (c.displayName || '').toLowerCase().includes(q) || (c.id || '').toLowerCase().includes(q)
  );
  const box = document.getElementById('wx-chat-list');
  box.textContent = '';
  if (!filtered.length) {
    const empty = document.createElement('div');
    empty.style.padding = '12px';
    empty.style.color = 'var(--muted)';
    empty.style.fontSize = '12px';
    empty.textContent = '无匹配会话';
    box.appendChild(empty);
    return;
  }
  const watchList = currentSettings?.watchChats || [];
  const countById = new Map();
  for (const w of watchList) {
    countById.set(w.chatId, (countById.get(w.chatId) || 0) + 1);
  }

  // F-05: 彻底使用 DOM API + textContent + addEventListener 闭包绑定，杜绝内联 onclick 存储型 XSS
  for (const c of filtered.slice(0, 80)) {
    const count = countById.get(c.id) || 0;
    const added = count > 0;
    const dup = count > 1;
    const displayName = c.displayName || c.id;
    const chatKind = c.kind === 'group' ? 'group' : 'direct';

    const row = document.createElement('div');
    row.className = 'wx-chat-item';

    const left = document.createElement('div');
    left.style.minWidth = '0';

    const nameDiv = document.createElement('div');
    nameDiv.style.fontWeight = '500';
    nameDiv.style.overflow = 'hidden';
    nameDiv.style.textOverflow = 'ellipsis';
    nameDiv.style.whiteSpace = 'nowrap';
    nameDiv.textContent = displayName;
    if (added) {
      const pill = document.createElement('span');
      pill.className = 'pill-ok';
      pill.style.marginLeft = '6px';
      pill.textContent = `已引入${dup ? ` (重复 ${count} 条)` : ''}`;
      nameDiv.appendChild(pill);
    }

    const subDiv = document.createElement('div');
    subDiv.className = 'subtext';
    subDiv.textContent = `${c.id} (${chatKind === 'group' ? '群聊' : '私聊'})`;

    left.append(nameDiv, subDiv);

    const actions = document.createElement('div');
    actions.className = 'actions';
    actions.style.flexShrink = '0';

    const btn = document.createElement('button');
    btn.type = 'button';
    if (added) {
      btn.className = 'danger';
      btn.textContent = '删除';
      btn.addEventListener('click', () => {
        void window.removeChatFromPicker(encodeURIComponent(c.id), displayName);
      });
    } else {
      btn.textContent = '添加';
      btn.addEventListener('click', () => {
        void window.addWatchChat(c.id, displayName, chatKind);
      });
    }
    actions.appendChild(btn);

    row.append(left, actions);
    box.appendChild(row);
  }
}

document.getElementById('btn-load-wx-chats').addEventListener('click', async () => {
  const res = await fetch('/api/wx/chats');
  const data = await res.json();
  if (data.ok) {
    wxChats = data.items || [];
    renderWxChats();
    toast(`已加载 ${wxChats.length} 个微信会话`);
  } else {
    toast('加载失败: ' + data.error);
  }
});

document.getElementById('wx-chat-search').addEventListener('input', renderWxChats);

window.addWatchChat = async function(chatId, name, type) {
  try {
    const obj = JSON.parse(JSON.stringify(currentSettings || {}));
    if (!Array.isArray(obj.watchChats)) obj.watchChats = [];
    if (obj.watchChats.some(c => c.chatId === chatId)) {
      toast('该会话已在监听列表中');
      return;
    }
    obj.watchChats.push(type === 'group' ? {
      name,
      chatId,
      type: 'group',
      enabled: true,
      replyQuoteOnMention: true,
      activeWindowSeconds: 60,
      maxChimeInsPerWindow: 3,
      debounceMs: 2000,
      recentContextMessages: 10
    } : {
      name,
      chatId,
      type: 'direct',
      enabled: true,
      debounceMs: 5000,
      recentContextMessages: 10
    });
    const res = await fetch('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(obj),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error);
    currentSettings = data.settings;
    snapshot = data.snapshot;
    document.getElementById('settings-editor').value = JSON.stringify(data.settings, null, 2);
    renderSessions();
    renderWxChats();
    toast(`已添加并启用监听线程：${name}`);
  } catch (err) {
    toast('添加失败: ' + err.message);
  }
};

window.removeChatFromPicker = async function(encodedId, chatName) {
  await window.removeChat(encodedId, chatName);
  renderWxChats();
};

window.setThreadModelBase = async function(encodedId, baseId) {
  if (!baseId) {
    await window.setThreadModel(encodedId, '', '');
    return;
  }
  const group = getGroupedAgyModels().find(g => g.baseId === baseId);
  const chatId = decodeURIComponent(encodedId);
  const cfg = snapshot?.watchChats?.find(c => c.chatId === chatId) || {};
  const prevParsed = cfg.modelOverride ? parseAgyModelId(cfg.modelOverride) : { effort: '' };
  const chosenEffort = getDefaultEffortForGroup(group, prevParsed.effort || cfg.effortOverride || currentSettings?.agy?.effort || 'low');
  const fullId = chosenEffort ? `${baseId}-${chosenEffort}` : baseId;
  await window.setThreadModel(encodedId, fullId, chosenEffort);
};

window.setThreadModelEffort = async function(encodedId, baseId, effort) {
  if (!baseId) {
    await window.setThreadModel(encodedId, '', '');
    return;
  }
  const fullId = effort ? `${baseId}-${effort}` : baseId;
  await window.setThreadModel(encodedId, fullId, effort || '');
};

window.setThreadModel = async function(encodedId, modelOverride, effortOverride = '') {
  const res = await fetch(`/api/sessions/${encodedId}/model`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ modelOverride, effortOverride }),
  });
  const data = await res.json();
  if (data.ok) {
    currentSettings = data.settings;
    snapshot = data.snapshot;
    document.getElementById('settings-editor').value = JSON.stringify(data.settings, null, 2);
    renderSessions();
    toast(`已更新该线程专属模型: ${modelOverride || '跟随全局'}`);
  } else {
    toast('更新模型失败: ' + data.error);
  }
};

window.toggleChat = async function(encodedId, nextEnabled) {
  const res = await fetch(`/api/sessions/${encodedId}/toggle`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: nextEnabled }),
  });
  const data = await res.json();
  if (data.ok) {
    currentSettings = data.settings;
    snapshot = data.snapshot;
    document.getElementById('settings-editor').value = JSON.stringify(data.settings, null, 2);
    renderSessions();
    toast(nextEnabled ? '已恢复该聊天监听线程' : '已暂停并回收该聊天监听线程');
  } else {
    toast('操作失败: ' + data.error);
  }
};

window.removeChat = async function(encodedId, chatName) {
  if (!window.confirm(`确定要移除「${chatName}」的监听线程吗？（历史聊天记录文件会保留，后续可随时重新添加）`)) {
    return;
  }
  const res = await fetch(`/api/sessions/${encodedId}`, { method: 'DELETE' });
  const data = await res.json();
  if (data.ok) {
    currentSettings = data.settings;
    snapshot = data.snapshot;
    document.getElementById('settings-editor').value = JSON.stringify(data.settings, null, 2);
    renderSessions();
    toast(`已移除「${chatName}」并终止其独立线程`);
  } else {
    toast('移除失败: ' + data.error);
  }
};

window.compactChat = async function(encodedId) {
  const res = await fetch(`/api/sessions/${encodedId}/compact`, { method: 'POST' });
  const data = await res.json();
  toast(data.ok ? '已触发会话压缩' : '压缩失败: ' + data.error);
};

window.rotateChat = async function(encodedId) {
  const res = await fetch(`/api/sessions/${encodedId}/rotate`, { method: 'POST' });
  const data = await res.json();
  toast(data.ok ? '已生成近 6 小时总结并切换新会话' : '操作失败: ' + data.error);
};

window.sendManual = async function(encodedId, rawId) {
  const input = document.getElementById('send-' + rawId);
  const text = input?.value?.trim();
  if (!text) return;
  const res = await fetch(`/api/sessions/${encodedId}/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  });
  const data = await res.json();
  if (data.ok) {
    input.value = '';
    toast('消息已发送');
  } else {
    toast('发送失败: ' + data.error);
  }
};

let currentMemoryScope = 'global';
let currentMemoryEnabled = false;
let currentMemoryRequireApproval = true;
let currentMemoryAllowGroupAuto = false;
let currentMemoryWikiTab = 'index';
let currentMemoryWikiKey = 'index';
let currentMemoryPages = [];
let currentMemoryAllEntries = [];

function updateMemoryApprovalUi() {
  const titleEl = document.getElementById('mem-approval-title');
  const subEl = document.getElementById('mem-approval-subtext');
  const btn = document.getElementById('btn-mem-approval-toggle');
  if (titleEl) {
    titleEl.textContent = currentMemoryRequireApproval
      ? '待审记忆候选队列（在线提取审批：开）'
      : '待审记忆候选队列（在线提取审批：关）';
  }
  if (subEl) {
    if (currentMemoryRequireApproval) {
      subEl.textContent = '已开启审批：私聊与群聊在线提取均需管理员确认（可查看 ADD/UPDATE/DELETE Diff）；疑似指令与 global 永远硬拦截';
    } else {
      subEl.textContent = '已关闭审批：私聊与群聊普通事实按 Mem0 规则直写本会话 Wiki；命中疑似指令注入风险与 global 仍永远强制拦截';
    }
  }
  if (btn) {
    btn.textContent = currentMemoryRequireApproval ? '审批：开' : '审批：关';
    btn.className = currentMemoryRequireApproval ? 'compact primary' : 'compact';
    btn.setAttribute('aria-pressed', currentMemoryRequireApproval ? 'true' : 'false');
    btn.title = currentMemoryRequireApproval
      ? '点击关闭在线记忆提取审批'
      : '点击开启在线记忆提取审批';
  }
}

window.switchMemoryWikiTab = function(tab) {
  currentMemoryWikiTab = tab || 'index';
  const tabsWrap = document.getElementById('mem-wiki-tabs');
  if (tabsWrap) {
    for (const btn of tabsWrap.querySelectorAll('button[data-wiki-tab]')) {
      const isCur = btn.getAttribute('data-wiki-tab') === currentMemoryWikiTab;
      btn.className = isCur ? 'compact primary' : 'compact';
    }
  }
  const chipsWrap = document.getElementById('mem-wiki-page-chips');
  const entriesList = document.getElementById('mem-entries-list');
  const rawWrap = document.getElementById('mem-raw-wrap');
  const dreamPanel = document.getElementById('mem-dreaming-panel');

  if (currentMemoryWikiTab === 'dreaming') {
    if (chipsWrap) chipsWrap.textContent = '';
    if (entriesList) entriesList.hidden = true;
    if (rawWrap) rawWrap.hidden = true;
    if (dreamPanel) dreamPanel.hidden = false;
    void window.loadDreamingLogs();
    return;
  }

  if (dreamPanel) dreamPanel.hidden = true;
  if (entriesList) entriesList.hidden = false;
  if (rawWrap) rawWrap.hidden = false;

  if (currentMemoryWikiTab === 'index') {
    currentMemoryWikiKey = 'index';
    if (chipsWrap) chipsWrap.textContent = '';
    void window.loadWikiPage('index', 'index');
    return;
  }
  if (currentMemoryWikiTab === 'recent') {
    currentMemoryWikiKey = 'recent';
    if (chipsWrap) chipsWrap.textContent = '';
    void window.loadWikiPage('recent', 'recent');
    return;
  }

  const matched = currentMemoryPages.filter((p) => p.kind === currentMemoryWikiTab);
  if (chipsWrap) {
    chipsWrap.textContent = '';
    if (matched.length === 0) {
      const empty = document.createElement('span');
      empty.className = 'subtext';
      empty.textContent = currentMemoryWikiTab === 'person' ? '当前会话暂无人物档案页面。' : '当前会话暂无话题背景页面。';
      chipsWrap.appendChild(empty);
    } else {
      if (!matched.some((p) => p.key === currentMemoryWikiKey)) {
        currentMemoryWikiKey = matched[0].key;
      }
      for (const p of matched) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = p.key === currentMemoryWikiKey ? 'compact primary' : 'compact';
        chip.textContent = `${p.title} (${p.entryCount})`;
        chip.addEventListener('click', () => {
          currentMemoryWikiKey = p.key;
          window.switchMemoryWikiTab(currentMemoryWikiTab);
        });
        chipsWrap.appendChild(chip);
      }
      void window.loadWikiPage(currentMemoryWikiTab, currentMemoryWikiKey);
      return;
    }
  }
  renderMemoryEntriesList(currentMemoryAllEntries);
  const rawEl = document.getElementById('mem-raw-editor');
  if (rawEl) rawEl.value = '';
  const rawTitle = document.getElementById('mem-raw-title');
  if (rawTitle) rawTitle.textContent = '当前分类暂无 Markdown 页面';
};

window.loadWikiPage = async function(kind, key) {
  try {
    const res = await fetch(
      `/api/memory/${encodeURIComponent(currentMemoryScope)}/page/${encodeURIComponent(kind)}/${encodeURIComponent(key)}`,
    );
    const data = await res.json();
    if (!data.ok) {
      toast('读取 Wiki 页面失败: ' + data.error);
      return;
    }
    const pathEl = document.getElementById('mem-file-path');
    if (pathEl) pathEl.textContent = data.filePath || '';
    const rawEl = document.getElementById('mem-raw-editor');
    if (rawEl) rawEl.value = data.rawMarkdown || '';
    const rawTitle = document.getElementById('mem-raw-title');
    if (rawTitle) {
      rawTitle.textContent = `原始 Markdown 编辑：${kind}/${key}.md`;
    }
    if (kind === 'index') {
      renderMemoryEntriesList(currentMemoryAllEntries);
    } else {
      renderMemoryEntriesList(data.entries || [], data.relations || []);
    }
  } catch (e) {
    toast('读取 Wiki 页面失败: ' + e.message);
  }
};

window.runDreamingNow = async function() {
  const btn = document.getElementById('btn-mem-dream-now');
  if (btn) btn.disabled = true;
  try {
    const scope = currentMemoryScope === 'global' ? undefined : currentMemoryScope;
    toast(scope ? '正在执行当前会话 Dreaming 巩固...' : '正在执行全会话 Dreaming 巩固...');
    const res = await fetch('/api/memory/dreaming/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(scope ? { scope } : {}),
    });
    const data = await res.json();
    if (data.ok) {
      toast('Dreaming 巩固已完成');
      window.switchMemoryWikiTab('dreaming');
      await window.loadMemoryScopes(false);
    } else {
      toast('Dreaming 失败: ' + data.error);
    }
  } catch (e) {
    toast('Dreaming 异常: ' + e.message);
  } finally {
    if (btn) btn.disabled = false;
  }
};

window.loadDreamingLogs = async function() {
  const panel = document.getElementById('mem-dreaming-panel');
  if (!panel) return;
  try {
    const res = await fetch('/api/memory/dreaming/logs?limit=20');
    const data = await res.json();
    if (!data.ok) return;
    const runs = data.runs || [];
    panel.textContent = '';
    if (!runs.length) {
      const empty = document.createElement('div');
      empty.className = 'subtext';
      empty.textContent = '暂无 Dreaming 做梦巩固记录，可点击右上角「立即做梦 (Dreaming)」手动执行一次。';
      panel.appendChild(empty);
      return;
    }
    for (const run of runs) {
      const card = document.createElement('div');
      card.className = 'card';
      card.style.marginBottom = '12px';

      const hdr = document.createElement('div');
      hdr.className = 'sheet-header';
      hdr.style.marginBottom = '8px';
      const title = document.createElement('strong');
      title.style.fontSize = 'var(--text-sm)';
      title.textContent = `${run.startedAt} | ${run.trigger === 'manual' ? '手动触发' : '定时巩固'} | ${run.provider}${run.model ? ` (${run.model})` : ''}`;
      const idEl = document.createElement('span');
      idEl.className = 'subtext mono';
      idEl.textContent = run.runId;
      hdr.append(title, idEl);
      card.appendChild(hdr);

      for (const s of run.scopes || []) {
        const sRow = document.createElement('div');
        sRow.className = 'list-row';
        sRow.style.flexDirection = 'column';
        sRow.style.alignItems = 'stretch';
        sRow.style.gap = '6px';

        const top = document.createElement('div');
        top.style.display = 'flex';
        top.style.justifyContent = 'space-between';
        top.style.alignItems = 'center';
        top.style.gap = '8px';
        const info = document.createElement('div');
        info.style.fontSize = 'var(--text-body)';
        info.textContent = `${s.scopeLabel} | 审阅 ${s.historyMessagesReviewed} 条 | +${s.added} ~${s.updated} -${s.deleted} ↑${s.promoted} 过期${s.expiredPurged} 拦截${s.pendingFlagged}`;
        const right = document.createElement('div');
        if (s.rolledBackAt) {
          const rbBadge = document.createElement('span');
          rbBadge.className = 'subtext';
          rbBadge.textContent = `已于 ${s.rolledBackAt} 回滚`;
          right.appendChild(rbBadge);
        } else {
          const rbBtn = document.createElement('button');
          rbBtn.type = 'button';
          rbBtn.className = 'danger compact';
          rbBtn.textContent = '一键回滚';
          rbBtn.addEventListener('click', () => void window.rollbackDreamingScope(run.runId, s.scope, s.scopeLabel));
          right.appendChild(rbBtn);
        }
        top.append(info, right);
        sRow.appendChild(top);

        if (s.changes && s.changes.length > 0) {
          const det = document.createElement('details');
          const sum = document.createElement('summary');
          sum.className = 'subtext';
          sum.style.cursor = 'pointer';
          sum.textContent = `展开变更明细（${s.changes.length} 项）`;
          det.appendChild(sum);
          const ul = document.createElement('ul');
          ul.style.margin = '6px 0 0 18px';
          ul.style.padding = '0';
          ul.style.fontSize = 'var(--text-xs, 12px)';
          for (const ch of s.changes) {
            const li = document.createElement('li');
            li.textContent = `[${ch.op}] ${ch.summary}`;
            ul.appendChild(li);
          }
          det.appendChild(ul);
          sRow.appendChild(det);
        }
        card.appendChild(sRow);
      }
      panel.appendChild(card);
    }
  } catch (e) {
    toast('加载 Dreaming 记录失败: ' + e.message);
  }
};

window.rollbackDreamingScope = async function(runId, scope, label) {
  if (!window.confirm(`确定要将「${label}」的 Wiki 记忆回滚到此次 Dreaming (${runId}) 执行前的快照吗？`)) return;
  const res = await fetch(`/api/memory/dreaming/${encodeURIComponent(runId)}/rollback`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ scope }),
  });
  const data = await res.json();
  if (data.ok) {
    toast(`已将「${label}」回滚至做梦前快照`);
    await window.loadDreamingLogs();
    await window.loadMemoryScopes(false);
  } else {
    toast('回滚失败: ' + data.error);
  }
};

window.loadMemoryScopes = async function(refreshTab = true) {
  try {
    const res = await fetch('/api/memory/scopes');
    const data = await res.json();
    if (!data.ok) return;
    currentMemoryEnabled = Boolean(data.enabled);
    currentMemoryRequireApproval = data.requireApprovalForAutoExtract !== false;
    currentMemoryAllowGroupAuto = data.allowGroupAutoMemory === true;
    const btn = document.getElementById('btn-mem-toggle');
    const banner = document.getElementById('mem-status-banner');
    if (btn) {
      btn.textContent = currentMemoryEnabled ? '暂停长期记忆' : '启用长期记忆';
      btn.className = currentMemoryEnabled ? 'compact' : 'compact primary';
    }
    if (banner) {
      const apprText = currentMemoryRequireApproval ? '审批：开' : '审批：关';
      banner.textContent = `当前状态: ${currentMemoryEnabled ? '运行中（分层 Wiki + 混合检索 + Dreaming）' : '已暂停（不读写、不注入）'} | ${apprText}`;
    }
    updateMemoryApprovalUi();
    const sel = document.getElementById('mem-scope-select');
    const scopes = data.scopes || [];
    sel.textContent = '';
    for (const s of scopes) {
      const lt = typeof s.longTermCount === 'number' ? s.longTermCount : s.count;
      const sec = typeof s.secondaryCount === 'number' ? s.secondaryCount : 0;
      const countText = sec > 0 ? `长期 ${lt} / 近期 ${sec}` : `${s.count} 条`;
      const opt = document.createElement('option');
      opt.value = s.scope;
      opt.textContent = `${s.label} [${countText}]`;
      sel.appendChild(opt);
    }
    if (!scopes.some(s => s.scope === currentMemoryScope)) {
      currentMemoryScope = 'global';
    }
    sel.value = currentMemoryScope;
    if (refreshTab) {
      await window.loadMemoryScope(currentMemoryScope);
    }
    await window.loadPendingMemories();
  } catch (e) {
    toast('加载记忆库失败: ' + e.message);
  }
};

window.loadPendingMemories = async function() {
  const box = document.getElementById('mem-pending-list');
  if (!box) return;
  try {
    const res = await fetch('/api/memory/pending');
    const data = await res.json();
    if (!data.ok) return;
    const items = data.items || [];
    box.textContent = '';
    if (!items.length) {
      const empty = document.createElement('div');
      empty.className = 'subtext';
      empty.textContent = currentMemoryRequireApproval
        ? '当前暂无待管理员审批的记忆候选。'
        : '当前已关闭在线提取审批，暂无待审候选（仅命中疑似指令风险的候选会进入此处）。';
      box.appendChild(empty);
      return;
    }
    for (const c of items) {
      const row = document.createElement('div');
      row.className = 'list-row';
      const info = document.createElement('div');
      info.style.flex = '1';

      const op = c.operation || 'ADD';
      const line1 = document.createElement('div');
      line1.style.fontSize = 'var(--text-body)';
      line1.style.lineHeight = '1.5';
      const opBadge = document.createElement('span');
      opBadge.className = op === 'DELETE' ? 'log-tag error' : op === 'UPDATE' ? 'log-tag compaction' : 'log-tag warn';
      opBadge.style.marginRight = '6px';
      opBadge.textContent = `${op} | ${c.scopeLabel || c.scope}`;
      line1.append(opBadge, document.createTextNode(c.content || ''));

      if (c.previousContent && (op === 'UPDATE' || op === 'DELETE')) {
        const diffEl = document.createElement('div');
        diffEl.className = 'subtext';
        diffEl.style.marginTop = '4px';
        diffEl.textContent = op === 'DELETE'
          ? `拟删除原记忆：${c.previousContent}`
          : `原记忆：${c.previousContent} → 新记忆：${c.content}`;
        info.append(line1, diffEl);
      } else {
        info.append(line1);
      }

      const line2 = document.createElement('div');
      line2.className = 'subtext';
      line2.style.marginTop = '4px';
      const metaParts = [c.id, `类型: ${c.kind || 'fact'}`, `层级: ${c.tier || 'secondary'}`, c.createdAt || ''];
      if (c.authorId) metaParts.push(`发送者: ${c.authorId}`);
      if (c.tags && c.tags.length) metaParts.push(`标签: ${c.tags.join(', ')}`);
      line2.textContent = metaParts.filter(Boolean).join(' | ');
      info.append(line2);

      const btns = document.createElement('div');
      btns.style.display = 'flex';
      btns.style.gap = '6px';
      btns.style.alignItems = 'center';

      const approveBtn = document.createElement('button');
      approveBtn.type = 'button';
      approveBtn.className = 'primary compact';
      approveBtn.textContent = op === 'DELETE' ? '批准删除' : '批准生效';
      approveBtn.addEventListener('click', () => void window.approvePendingMemory(c.id));

      const rejectBtn = document.createElement('button');
      rejectBtn.type = 'button';
      rejectBtn.className = 'danger compact';
      rejectBtn.textContent = '拒绝';
      rejectBtn.addEventListener('click', () => void window.rejectPendingMemory(c.id));

      btns.append(approveBtn, rejectBtn);
      row.append(info, btns);
      box.appendChild(row);
    }
  } catch (e) {
    toast('加载待审记忆失败: ' + e.message);
  }
};

window.approvePendingMemory = async function(pendingId) {
  const res = await fetch(`/api/memory/pending/${encodeURIComponent(pendingId)}/approve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  const data = await res.json();
  if (data.ok) {
    await window.loadMemoryScopes();
    toast('已批准该候选变更并应用到 Wiki');
  } else {
    toast('批准失败: ' + data.error);
  }
};

window.rejectPendingMemory = async function(pendingId) {
  const res = await fetch(`/api/memory/pending/${encodeURIComponent(pendingId)}/reject`, {
    method: 'POST',
  });
  const data = await res.json();
  if (data.ok) {
    await window.loadPendingMemories();
    toast('已拒绝该候选记忆');
  } else {
    toast('拒绝失败: ' + data.error);
  }
};

window.revokeScopeMemories = async function() {
  if (!window.confirm(`确定要批量撤销当前作用域「${currentMemoryScope}」下的所有记忆条目吗？`)) return;
  const res = await fetch(`/api/memory/${encodeURIComponent(currentMemoryScope)}/revoke`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  const data = await res.json();
  if (data.ok) {
    await window.loadMemoryScopes();
    toast(`已批量撤销 ${data.removed || 0} 条记忆`);
  } else {
    toast('撤销失败: ' + data.error);
  }
};

function renderMemoryEntriesList(entries, relations) {
  const list = document.getElementById('mem-entries-list');
  if (!list) return;
  list.textContent = '';

  if (Array.isArray(relations) && relations.length > 0) {
    const relCard = document.createElement('div');
    relCard.className = 'subtext';
    relCard.style.marginBottom = '10px';
    relCard.textContent = '关系网络：' + relations.map((r) => `与 ${r.targetName}：${r.relation}`).join(' ｜ ');
    list.appendChild(relCard);
  }

  if (!entries || !entries.length) {
    const empty = document.createElement('div');
    empty.className = 'subtext';
    empty.textContent = '当前视图暂无记忆条目。';
    list.appendChild(empty);
    return;
  }
  for (const e of entries) {
    const isSecondary = (e.tier || 'long_term') === 'secondary';
    const row = document.createElement('div');
    row.className = 'list-row';

    const info = document.createElement('div');
    info.style.flex = '1';

    const contentDiv = document.createElement('div');
    contentDiv.style.fontSize = 'var(--text-body)';
    contentDiv.style.lineHeight = '1.55';
    const tierBadge = document.createElement('span');
    tierBadge.className = isSecondary ? 'log-tag compaction' : 'log-tag message';
    tierBadge.style.marginRight = '6px';
    tierBadge.textContent = isSecondary ? '近期' : (e.pageKind === 'person' ? '人物' : '话题');
    contentDiv.append(tierBadge, document.createTextNode(e.content || ''));

    const metaDiv = document.createElement('div');
    metaDiv.className = 'subtext';
    metaDiv.style.marginTop = '4px';
    const idSpan = document.createElement('span');
    idSpan.className = 'mono';
    idSpan.textContent = e.id || '';
    metaDiv.appendChild(idSpan);
    const metaRest = [
      `权重 ${e.weight}`,
      e.updatedAt || '',
      isSecondary && e.expiresAt ? `有效期至 ${e.expiresAt}` : '',
      e.subject ? `对象: ${e.subject}` : '',
      e.approvedBy ? `来源: ${e.approvedBy}` : '',
      e.tags && e.tags.length ? `标签: ${e.tags.join(', ')}` : '',
    ].filter(Boolean).join(' | ');
    metaDiv.appendChild(document.createTextNode(' | ' + metaRest));

    info.append(contentDiv, metaDiv);

    const btns = document.createElement('div');
    btns.style.display = 'flex';
    btns.style.gap = '6px';
    btns.style.alignItems = 'center';

    if (isSecondary) {
      const promBtn = document.createElement('button');
      promBtn.type = 'button';
      promBtn.className = 'compact';
      promBtn.textContent = '转长期';
      promBtn.addEventListener('click', () => void window.promoteMemoryEntry(e.id));
      btns.appendChild(promBtn);
    }
    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'danger compact';
    delBtn.textContent = '删除';
    delBtn.addEventListener('click', () => void window.deleteMemoryEntry(e.id));
    btns.appendChild(delBtn);

    row.append(info, btns);
    list.appendChild(row);
  }
}

window.loadMemoryScope = async function(scope) {
  currentMemoryScope = scope || 'global';
  const res = await fetch(`/api/memory/${encodeURIComponent(currentMemoryScope)}`);
  const data = await res.json();
  if (!data.ok) {
    toast('读取记忆 Wiki 失败: ' + data.error);
    return;
  }
  currentMemoryPages = Array.isArray(data.pages) ? data.pages : [];
  currentMemoryAllEntries = Array.isArray(data.entries) ? data.entries : [];
  document.getElementById('mem-file-path').textContent = data.filePath || '';
  document.getElementById('mem-raw-editor').value = data.rawMarkdown || '';
  window.switchMemoryWikiTab(currentMemoryWikiTab);
};

window.toggleMemoryGlobal = async function() {
  const next = !currentMemoryEnabled;
  const res = await fetch('/api/memory/toggle', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: next }),
  });
  const data = await res.json();
  if (data.ok) {
    currentSettings = data.settings;
    snapshot = data.snapshot;
    document.getElementById('settings-editor').value = JSON.stringify(data.settings, null, 2);
    syncDecisionFormFromSettings(data.settings);
    renderUsage();
    await window.loadMemoryScopes();
    toast(next ? '已启用长期记忆 (diary.md)' : '已暂停长期记忆功能');
  } else {
    toast('切换失败: ' + data.error);
  }
};

window.toggleMemoryApproval = async function() {
  const next = !currentMemoryRequireApproval;
  const res = await fetch('/api/memory/approval-toggle', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ requireApprovalForAutoExtract: next }),
  });
  const data = await res.json();
  if (data.ok) {
    currentSettings = data.settings;
    snapshot = data.snapshot;
    document.getElementById('settings-editor').value = JSON.stringify(data.settings, null, 2);
    syncDecisionFormFromSettings(data.settings);
    await window.loadMemoryScopes();
    toast(next ? '已开启记忆自动提炼审批（需管理员确认入库）' : '已关闭记忆自动提炼审批（普通事实直写本会话 diary.md，疑似指令仍待审）');
  } else {
    toast('切换审批开关失败: ' + data.error);
  }
};

window.addMemoryEntry = async function() {
  const contentEl = document.getElementById('mem-add-content');
  const subjectEl = document.getElementById('mem-add-subject');
  const tagsEl = document.getElementById('mem-add-tags');
  const weightEl = document.getElementById('mem-add-weight');
  const tierEl = document.getElementById('mem-add-tier');
  const content = contentEl.value.trim();
  if (!content) {
    toast('请先填写记忆内容');
    return;
  }
  const tier = tierEl ? tierEl.value : 'long_term';
  const res = await fetch(`/api/memory/${encodeURIComponent(currentMemoryScope)}/entries`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      content,
      subject: subjectEl.value.trim(),
      tags: tagsEl.value.trim(),
      weight: Number(weightEl.value) || (tier === 'secondary' ? 2 : 3),
      tier,
    }),
  });
  const data = await res.json();
  if (data.ok) {
    contentEl.value = '';
    subjectEl.value = '';
    tagsEl.value = '';
    await window.loadMemoryScopes();
    toast(data.promoted ? '已升级为长期记忆' : data.action === 'updated' ? '已合并更新相似记忆条目' : '已写入 diary.md');
  } else {
    toast('添加失败: ' + data.error);
  }
};

window.promoteMemoryEntry = async function(entryId) {
  const res = await fetch(`/api/memory/${encodeURIComponent(currentMemoryScope)}/entries/${encodeURIComponent(entryId)}/promote`, {
    method: 'POST',
  });
  const data = await res.json();
  if (data.ok) {
    await window.loadMemoryScopes();
    toast('已转为长期记忆');
  } else {
    toast('升级失败: ' + data.error);
  }
};

window.deleteMemoryEntry = async function(entryId) {
  const res = await fetch(`/api/memory/${encodeURIComponent(currentMemoryScope)}/entries/${encodeURIComponent(entryId)}`, {
    method: 'DELETE',
  });
  const data = await res.json();
  if (data.ok) {
    await window.loadMemoryScopes();
    toast('已删除该记忆条目');
  } else {
    toast('删除失败: ' + data.error);
  }
};

window.saveRawDiary = async function() {
  const rawMarkdown = document.getElementById('mem-raw-editor').value;
  let url = `/api/memory/${encodeURIComponent(currentMemoryScope)}/raw`;
  if (currentMemoryWikiTab === 'index') {
    url = `/api/memory/${encodeURIComponent(currentMemoryScope)}/page/index/index`;
  } else if (currentMemoryWikiTab === 'recent') {
    url = `/api/memory/${encodeURIComponent(currentMemoryScope)}/page/recent/recent`;
  } else if ((currentMemoryWikiTab === 'person' || currentMemoryWikiTab === 'topic') && currentMemoryWikiKey) {
    url = `/api/memory/${encodeURIComponent(currentMemoryScope)}/page/${encodeURIComponent(currentMemoryWikiTab)}/${encodeURIComponent(currentMemoryWikiKey)}`;
  }
  const res = await fetch(url, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ rawMarkdown }),
  });
  const data = await res.json();
  if (data.ok) {
    await window.loadMemoryScopes();
    toast('当前 Wiki 页面已保存');
  } else {
    toast('保存失败: ' + data.error);
  }
};

// ============================================================================
// 机器人工作台（Workbench）控制台交互与实时渲染（零内联 onclick，严格 XSS 防护）
// ============================================================================

const seenWorkbenchRequestIds = new Set();
let workbenchFilesCache = {};
let workbenchInitialRendered = false;
const workbenchRunsCache = new Map();
const wbTraceExpandedKeys = new Set();
let selectedWorkbenchRunId = '';
let workbenchTraceLoadingId = '';

function isWorkbenchTraceDialogOpen() {
  const dlg = document.getElementById('wb-trace-dialog');
  return Boolean(dlg && dlg.open);
}

function openWorkbenchTraceDialog(runId) {
  const dlg = document.getElementById('wb-trace-dialog');
  if (!dlg) return;
  if (runId) {
    selectedWorkbenchRunId = runId;
  }
  syncWorkbenchTraceRunSelect();
  const cached = selectedWorkbenchRunId ? workbenchRunsCache.get(selectedWorkbenchRunId) : null;
  renderWorkbenchTraceViewer(cached || null);
  if (!dlg.open) {
    dlg.showModal();
  }
  if (selectedWorkbenchRunId) {
    void fetchWorkbenchRunDetail(selectedWorkbenchRunId, true);
  }
}

function createWorkbenchTaskBar(item, isActive = false) {
  const btn = document.createElement('button');
  btn.type = 'button';
  const status = isActive ? 'running' : (item.status || 'completed');
  btn.className = `wb-task-bar is-${status}`;
  btn.addEventListener('click', () => {
    openWorkbenchTraceDialog(item.runId);
  });

  const main = document.createElement('div');
  main.className = 'wb-task-bar-main';

  const dot = document.createElement('span');
  dot.className = 'wb-task-dot';
  dot.setAttribute('aria-hidden', 'true');
  main.appendChild(dot);

  const stLabel =
    status === 'running'
      ? '运行中'
      : status === 'completed'
        ? '已完成'
        : status === 'aborted'
          ? '已强停'
          : '异常';

  const cached = item.runId ? workbenchRunsCache.get(item.runId) : null;
  const thinkingCount = typeof item.thinkingCount === 'number'
    ? item.thinkingCount
    : Array.isArray(cached?.steps)
      ? cached.steps.filter((s) => s.kind === 'thinking').length
      : 0;
  const commandCount = typeof item.commandCount === 'number'
    ? item.commandCount
    : Array.isArray(cached?.steps)
      ? cached.steps.filter((s) => s.kind === 'command_exec').length
      : 0;
  const timeStr = item.startedAt ? fmtTime(item.startedAt) : '--:--:--';
  const chatName = item.chatName || item.chatId || '-';
  const modelLabel = item.model || '-';

  const title = document.createElement('span');
  title.className = 'wb-task-bar-title';
  title.textContent = `[${stLabel}] ${timeStr} | ${formatDisplayName(chatName, item.chatId)} | ${modelLabel} (${thinkingCount} 思维链 / ${commandCount} 命令)`;
  main.appendChild(title);

  const meta = document.createElement('div');
  meta.className = 'wb-task-bar-meta';
  const hint = document.createElement('span');
  hint.className = 'wb-task-bar-hint';
  hint.textContent = '查看思维链与命令 ↗';
  meta.appendChild(hint);

  btn.append(main, meta);
  return btn;
}

function renderWorkbenchTaskBars() {
  const container = document.getElementById('wb-task-bars-section');
  if (!container) return;
  container.textContent = '';

  const wb = snapshot?.workbench || {};
  const grants = wb.grants || [];
  const activeRuns = wb.activeRuns || [];
  const recentRuns = wb.recentRuns || [];

  const grantedChatIds = new Set(grants.map((g) => g.chatId));
  const shownActiveRunIds = new Set(
    activeRuns.filter((r) => grantedChatIds.has(r.chatId)).map((r) => r.runId)
  );
  const orphanRunning = activeRuns.filter((r) => !grantedChatIds.has(r.chatId));
  const seenRecentIds = new Set(shownActiveRunIds);
  const otherRuns = [];

  for (const r of recentRuns) {
    if (seenRecentIds.has(r.runId)) continue;
    seenRecentIds.add(r.runId);
    otherRuns.push(r);
  }

  // Merge any cached SSE runs that are not yet reflected in snapshot
  for (const r of workbenchRunsCache.values()) {
    if (seenRecentIds.has(r.runId)) continue;
    seenRecentIds.add(r.runId);
    otherRuns.unshift({
      runId: r.runId,
      chatId: r.chatId,
      chatName: r.chatName,
      model: r.model,
      effort: r.effort,
      status: r.status,
      startedAt: r.startedAt,
      durationSeconds: r.durationSeconds,
      promptPreview: r.promptPreview,
      thinkingCount: (r.steps || []).filter((x) => x.kind === 'thinking').length,
      commandCount: (r.steps || []).filter((x) => x.kind === 'command_exec').length,
    });
  }

  if (orphanRunning.length > 0) {
    const hdr = document.createElement('div');
    hdr.className = 'wb-task-bars-header';
    hdr.textContent = '运行中任务（点击横条查看实时思维链与命令）';
    container.appendChild(hdr);
    for (const r of orphanRunning) {
      container.appendChild(createWorkbenchTaskBar(r, true));
    }
  }

  if (otherRuns.length > 0) {
    const hdr = document.createElement('div');
    hdr.className = 'wb-task-bars-header';
    hdr.textContent = '近期任务记录（点击横条查看思维链与命令执行视图）';
    container.appendChild(hdr);
    for (const r of otherRuns.slice(0, 12)) {
      container.appendChild(createWorkbenchTaskBar(r, r.status === 'running'));
    }
  }
}

function onWorkbenchTraceUpdate(run) {
  if (!run || !run.runId) return;
  workbenchRunsCache.set(run.runId, run);
  const autoFollow = document.getElementById('wb-trace-autofollow')?.checked !== false;
  if (!selectedWorkbenchRunId || (autoFollow && run.status === 'running')) {
    selectedWorkbenchRunId = run.runId;
  }
  syncWorkbenchTraceRunSelect();
  renderWorkbenchTaskBars();
  if (isWorkbenchTraceDialogOpen() && selectedWorkbenchRunId === run.runId) {
    renderWorkbenchTraceViewer(run);
  }
}

async function fetchWorkbenchRunDetail(runId, force = false) {
  if (!runId) return;
  if (!force && workbenchRunsCache.has(runId) && workbenchRunsCache.get(runId)?.status !== 'running') {
    if (isWorkbenchTraceDialogOpen()) {
      renderWorkbenchTraceViewer(workbenchRunsCache.get(runId));
    }
    return;
  }
  if (workbenchTraceLoadingId === runId && !force) return;
  workbenchTraceLoadingId = runId;
  try {
    const res = await fetch(`/api/workbench/runs/${encodeURIComponent(runId)}`);
    const data = await res.json();
    if (data.ok && data.run) {
      workbenchRunsCache.set(runId, data.run);
      if (selectedWorkbenchRunId === runId && isWorkbenchTraceDialogOpen()) {
        renderWorkbenchTraceViewer(data.run);
      }
    }
  } catch {
    // ignore transient load error
  } finally {
    if (workbenchTraceLoadingId === runId) workbenchTraceLoadingId = '';
  }
}

function syncWorkbenchTraceRunSelect() {
  const sel = document.getElementById('wb-trace-run-select');
  if (!sel) return;
  const summaries = snapshot?.workbench?.recentRuns || [];
  const merged = [];
  const seen = new Set();
  for (const s of summaries) {
    seen.add(s.runId);
    merged.push(s);
  }
  for (const r of workbenchRunsCache.values()) {
    if (!seen.has(r.runId)) {
      merged.unshift({
        runId: r.runId,
        chatName: r.chatName,
        model: r.model,
        effort: r.effort,
        status: r.status,
        startedAt: r.startedAt,
        thinkingCount: (r.steps || []).filter((x) => x.kind === 'thinking').length,
        commandCount: (r.steps || []).filter((x) => x.kind === 'command_exec').length,
      });
    }
  }

  sel.textContent = '';
  if (!merged.length) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = '暂无工作台运行记录';
    sel.appendChild(opt);
    return;
  }

  const autoFollow = document.getElementById('wb-trace-autofollow')?.checked !== false;
  if (!selectedWorkbenchRunId || !merged.some((m) => m.runId === selectedWorkbenchRunId)) {
    selectedWorkbenchRunId = merged[0].runId;
  } else if (autoFollow && merged[0].status === 'running') {
    selectedWorkbenchRunId = merged[0].runId;
  }

  const statusTextMap = {
    running: '运行中',
    completed: '已完成',
    failed: '异常',
    aborted: '已强停',
  };
  for (const m of merged) {
    const opt = document.createElement('option');
    opt.value = m.runId;
    const st = statusTextMap[m.status] || m.status;
    opt.textContent = `[${st}] ${fmtTime(m.startedAt)} | ${formatDisplayName(m.chatName, m.chatId)} | ${m.model} (${m.thinkingCount || 0} 思维链 / ${m.commandCount || 0} 命令)`;
    if (m.runId === selectedWorkbenchRunId) opt.selected = true;
    sel.appendChild(opt);
  }
  sel.value = selectedWorkbenchRunId;
}

function renderWorkbenchTraceViewer(run) {
  const metaEl = document.getElementById('wb-trace-meta');
  const listEl = document.getElementById('wb-trace-timeline');
  if (!metaEl || !listEl) return;

  if (!run) {
    metaEl.style.display = 'none';
    listEl.textContent = '';
    const empty = document.createElement('div');
    empty.className = 'subtext';
    empty.style.padding = '12px 0';
    empty.textContent = '暂无工作台运行记录；批准并执行任务后，将在此实时流式展示完整思维链与沙箱命令输出';
    listEl.appendChild(empty);
    return;
  }

  // 1. 运行元信息条
  metaEl.style.display = 'flex';
  metaEl.textContent = '';
  const addPill = (text, cls = 'wb-pill') => {
    const sp = document.createElement('span');
    sp.className = cls;
    sp.textContent = text;
    metaEl.appendChild(sp);
  };
  const stLabel =
    run.status === 'running'
      ? '运行中 | 实时流式'
      : run.status === 'completed'
        ? '已完成'
        : run.status === 'aborted'
          ? '已强停'
          : '执行异常';
  addPill(stLabel, run.status === 'failed' || run.status === 'aborted' ? 'wb-pill warn' : 'wb-pill accent');
  addPill(`私聊：${run.chatName}`);
  addPill(`模型：${run.model}`);
  addPill(`外网：${run.allowNetwork ? '受控开启' : '完全断网'}`);
  if (run.durationSeconds !== undefined && run.durationSeconds !== null) {
    addPill(`耗时：${Number(run.durationSeconds).toFixed(1)}s`);
  }
  if (run.usage) {
    const u = run.usage;
    addPill(`Tokens：入 ${u.input_tokens ?? 0} / 出 ${u.output_tokens ?? 0} / 思考 ${u.thinking_tokens ?? 0}`);
  }
  if (Array.isArray(run.deliverables) && run.deliverables.length > 0) {
    addPill(`已回传附件：${run.deliverables.map((d) => d.displayName).join('、')}`, 'wb-pill accent');
  }
  if (run.error) {
    addPill(`异常：${run.error.slice(0, 120)}`, 'wb-pill warn');
  }

  // 2. 步骤时间线
  const filter = document.getElementById('wb-trace-filter')?.value || 'all';
  const steps = (run.steps || []).filter((s) => filter === 'all' || s.kind === filter);
  const wasAtBottom = listEl.scrollHeight - listEl.scrollTop - listEl.clientHeight < 48;

  listEl.textContent = '';
  if (!steps.length) {
    const empty = document.createElement('div');
    empty.className = 'subtext';
    empty.style.padding = '12px 0';
    empty.textContent = run.status === 'running' ? '正在等待 Agent 输出思维链与工具调用...' : '当前筛选条件下暂无步骤';
    listEl.appendChild(empty);
    return;
  }

  const makeSubFold = (key, label, content, opts = {}) => {
    const sub = document.createElement('details');
    sub.className = 'wb-trace-subfold';
    if (opts.isError) sub.classList.add('is-error');
    sub.open = wbTraceExpandedKeys.has(key);
    sub.addEventListener('toggle', () => {
      if (sub.open) wbTraceExpandedKeys.add(key);
      else wbTraceExpandedKeys.delete(key);
    });
    const sum = document.createElement('summary');
    sum.textContent = label;
    sub.appendChild(sum);
    if (opts.isCmd) {
      const cmdBox = document.createElement('div');
      cmdBox.className = 'wb-trace-cmd-line';
      cmdBox.textContent = content;
      sub.appendChild(cmdBox);
    } else {
      const pre = document.createElement('pre');
      pre.className = opts.preClass || 'wb-trace-pre';
      pre.textContent = content;
      sub.appendChild(pre);
    }
    return sub;
  };

  for (let idx = 0; idx < steps.length; idx++) {
    const s = steps[idx];
    const stepKey = `${run.runId}:${s.id || idx}`;
    const details = document.createElement('details');
    details.className = 'wb-trace-step';
    if (s.kind === 'thinking') {
      details.classList.add('is-thinking');
    } else if (s.kind === 'command_exec') {
      details.classList.add('is-command');
      if (s.status === 'error') details.classList.add('is-error');
    } else if (s.kind === 'tool_call') {
      details.classList.add('is-tool');
    } else if (s.kind === 'agent_response') {
      details.classList.add('is-response');
    }
    // 默认全部折叠，仅保留用户在当前会话中手动展开的条目
    details.open = wbTraceExpandedKeys.has(stepKey);
    details.addEventListener('toggle', () => {
      if (details.open) wbTraceExpandedKeys.add(stepKey);
      else wbTraceExpandedKeys.delete(stepKey);
    });

    const summary = document.createElement('summary');
    const left = document.createElement('span');
    const tag = document.createElement('span');
    tag.className = `log-tag ${s.status === 'error' ? 'error' : s.kind === 'thinking' ? 'decision' : 'info'}`;
    tag.style.marginRight = '8px';
    tag.textContent =
      s.kind === 'thinking'
        ? '思维链'
        : s.kind === 'command_exec'
          ? '沙箱命令'
          : s.kind === 'tool_call'
            ? '工具调用'
            : s.kind === 'agent_response'
              ? 'Agent 输出'
              : '系统';
    left.appendChild(tag);

    const titleSpan = document.createElement('span');
    titleSpan.textContent = s.title || s.toolName || s.kind;
    left.appendChild(titleSpan);

    const right = document.createElement('span');
    right.className = 'subtext';
    const metaParts = [fmtTime(s.timestamp)];
    if (s.kind === 'command_exec') {
      metaParts.push(s.status === 'running' ? '执行中...' : `exit ${s.exitCode ?? '-'}`);
    }
    if (typeof s.durationMs === 'number') {
      metaParts.push(`${(s.durationMs / 1000).toFixed(2)}s`);
    }
    right.textContent = metaParts.join(' | ');

    summary.append(left, right);
    details.appendChild(summary);

    // 思维链正文 / Agent 输出 / 系统说明
    if (s.content) {
      const pre = document.createElement('pre');
      pre.className = s.kind === 'thinking' || s.kind === 'agent_response' ? 'wb-trace-pre is-thinking-text' : 'wb-trace-pre';
      pre.textContent = s.content;
      details.appendChild(pre);
    }

    // 沙箱命令正文 + stdout + stderr（子项默认折叠）
    if (s.kind === 'command_exec') {
      if (s.command) {
        const cmdBox = document.createElement('div');
        cmdBox.className = 'wb-trace-cmd-line';
        cmdBox.textContent = `[${s.cwd || '/workspace'}]$ ${s.command}`;
        details.appendChild(cmdBox);
      }
      if (s.stdout) {
        details.appendChild(makeSubFold(`${stepKey}:stdout`, `stdout（${s.stdout.length} 字符）`, s.stdout));
      }
      if (s.stderr) {
        details.appendChild(
          makeSubFold(`${stepKey}:stderr`, `stderr（${s.stderr.length} 字符）`, s.stderr, {
            isError: true,
            preClass: 'wb-trace-pre is-stderr',
          })
        );
      }
    }

    // 工具参数与工具返回（子项默认折叠）
    if (s.kind === 'tool_call') {
      if (s.toolParameters && Object.keys(s.toolParameters).length > 0) {
        let paramText = '';
        try {
          paramText = JSON.stringify(s.toolParameters, null, 2);
        } catch {
          paramText = String(s.toolParameters);
        }
        details.appendChild(makeSubFold(`${stepKey}:params`, '工具调用参数', paramText));
      }
      if (s.toolOutput) {
        details.appendChild(makeSubFold(`${stepKey}:output`, `工具返回（${s.toolOutput.length} 字符）`, s.toolOutput));
      }
    }

    listEl.appendChild(details);
  }

  if (run.status === 'running' && wasAtBottom) {
    listEl.scrollTop = listEl.scrollHeight;
  }
}

function formatRemainingDuration(expiresAt) {
  const diff = Math.max(0, Number(expiresAt || 0) - Date.now());
  const totalSec = Math.floor(diff / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}小时${m}分`;
  if (m > 0) return `${m}分${s}秒`;
  return `${s}秒`;
}

function formatBytesHuman(bytes) {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function populateWorkbenchModelEffortPair(modelSel, effortSel, initialFullModel, initialEffort) {
  if (!modelSel || !effortSel) return;
  const fallbackFull = initialFullModel || currentSettings?.workbench?.defaultModel || snapshot?.agyModel || 'gemini-helium-low';
  const parsed = parseAgyModelId(fallbackFull);
  const groups = getGroupedAgyModels();
  const renderGroups = groups.slice();
  if (parsed.baseId && !renderGroups.some((g) => g.baseId === parsed.baseId)) {
    renderGroups.unshift({
      baseId: parsed.baseId,
      label: parsed.baseId,
      efforts: parsed.effort ? [parsed.effort] : ['low', 'medium', 'high'],
    });
  }

  modelSel.textContent = '';
  for (const g of renderGroups) {
    const opt = document.createElement('option');
    opt.value = g.baseId;
    opt.textContent = g.label && g.label !== g.baseId ? `${g.label} (${g.baseId})` : g.baseId;
    if (g.baseId === parsed.baseId) opt.selected = true;
    modelSel.appendChild(opt);
  }
  if (parsed.baseId) modelSel.value = parsed.baseId;

  const syncEfforts = (preferred) => {
    const curBase = modelSel.value;
    const grp = renderGroups.find((g) => g.baseId === curBase);
    const efforts = grp && grp.efforts.length > 0 ? grp.efforts : [];
    effortSel.textContent = '';
    if (efforts.length === 0) {
      effortSel.disabled = true;
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = '固定强度';
      effortSel.appendChild(opt);
    } else {
      effortSel.disabled = false;
      const chosen = getDefaultEffortForGroup(grp, preferred);
      for (const ef of efforts) {
        const opt = document.createElement('option');
        opt.value = ef;
        opt.textContent = AGY_EFFORT_LABELS[ef] || ef;
        if (ef === chosen) opt.selected = true;
        effortSel.appendChild(opt);
      }
      effortSel.value = chosen;
    }
    const isInlineWbCfg = effortSel.id === 'wb-cfg-default-effort';
    if (typeof window.mountCodexPicker === 'function') {
      window.mountCodexPicker({
        modelSelect: modelSel,
        effortSelect: effortSel,
        hostEl: isInlineWbCfg ? (document.getElementById('wb-cfg-codex-mount') || effortSel.parentElement) : effortSel.parentElement,
        mode: isInlineWbCfg ? 'row' : 'pill',
        rowTitle: '审批预填默认模型',
        rowDesc: '打开审批弹窗时默认选中的模型与思考强度',
        defaultEffort: currentSettings?.workbench?.defaultEffort || 'low',
      });
    }
  };

  syncEfforts(initialEffort || parsed.effort || currentSettings?.workbench?.defaultEffort || 'low');

  if (!modelSel.dataset.wbEffortPaired) {
    modelSel.dataset.wbEffortPaired = '1';
    modelSel.addEventListener('change', () => {
      syncEfforts(effortSel.value);
    });
  }
}

function resolveWorkbenchSelectedModel(modelSel, effortSel) {
  const baseId = (modelSel?.value || '').trim();
  const eff = effortSel && !effortSel.disabled ? (effortSel.value || '').trim() : '';
  const fullModel = baseId && eff ? `${baseId}-${eff}` : baseId;
  return { model: fullModel, effort: eff || parseAgyModelId(fullModel).effort || 'low' };
}

async function runWorkbenchPasskeyStepUp(purpose) {
  if (!window.PublicKeyCredential || !navigator.credentials) {
    throw new Error('当前浏览器或非 HTTPS 环境不支持 Passkey 二次验证');
  }
  const optRes = await fetch('/api/workbench/passkey/options', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ purpose }),
  });
  const optData = await optRes.json();
  if (!optData.ok) {
    throw new Error(optData.error || '获取 Passkey 验证挑战失败');
  }
  const opts = optData.options;
  const publicKey = {
    ...opts,
    challenge: b64uToBuf(opts.challenge),
    allowCredentials: (opts.allowCredentials || []).map((c) => ({
      ...c,
      id: b64uToBuf(c.id),
    })),
  };
  const cred = await navigator.credentials.get({ publicKey });
  if (!cred) {
    throw new Error('已取消 Passkey 验证');
  }
  const assertion = {
    id: cred.id,
    rawId: bufToB64u(cred.rawId),
    type: cred.type,
    response: {
      authenticatorData: bufToB64u(cred.response.authenticatorData),
      clientDataJSON: bufToB64u(cred.response.clientDataJSON),
      signature: bufToB64u(cred.response.signature),
      userHandle: cred.response.userHandle ? bufToB64u(cred.response.userHandle) : undefined,
    },
    clientExtensionResults: cred.getClientExtensionResults?.() || {},
  };
  return {
    passkeyChallengeId: optData.challengeId,
    passkeyResponse: assertion,
  };
}

function playWorkbenchAlertSound() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(784, ctx.currentTime);
    osc.frequency.exponentialRampToValueAtTime(1046.5, ctx.currentTime + 0.14);
    gain.gain.setValueAtTime(0.08, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.25);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.26);
  } catch {}
}

function maybeNotifyNewWorkbenchRequests(pending) {
  const notifyCfg = currentSettings?.workbench?.notify || {};
  const newlyArrived = [];
  for (const req of pending) {
    if (!seenWorkbenchRequestIds.has(req.id)) {
      seenWorkbenchRequestIds.add(req.id);
      if (workbenchInitialRendered) {
        newlyArrived.push(req);
      }
    }
  }
  workbenchInitialRendered = true;
  if (!newlyArrived.length) return;

  if (notifyCfg.soundAlertEnabled) {
    playWorkbenchAlertSound();
  }
  if (notifyCfg.browserNotificationEnabled && 'Notification' in window && Notification.permission === 'granted') {
    const latest = newlyArrived[0];
    try {
      new Notification(`工作台授权提醒：${latest.chatName}`, {
        body: `${latest.senderName}: ${latest.triggerSummary || '请求工作台处理文件/写稿'}`,
      });
    } catch {}
  }
}

function renderWorkbench() {
  if (!snapshot) return;
  const wb = snapshot.workbench || {
    enabled: true,
    pendingRequests: [],
    activeGrants: [],
    activeRuns: [],
    sandboxes: [],
    auditLogs: [],
    recentErrors: [],
  };
  const pending = wb.pendingRequests || [];
  const grants = wb.activeGrants || [];
  const runs = wb.activeRuns || [];
  const sandboxes = wb.sandboxes || [];
  const audits = wb.auditLogs || [];
  const recentErrors = wb.recentErrors || [];
  const expiringSandboxes = sandboxes.filter((s) => s.pendingExpiryNotice);

  maybeNotifyNewWorkbenchRequests(pending);

  // 1. 导航徽章与顶部高优先级工作台授权/异常提醒横幅
  const badge = document.getElementById('tab-workbench-count');
  if (badge) {
    const count = pending.length + expiringSandboxes.length + recentErrors.length;
    badge.textContent = String(count);
    badge.style.background = recentErrors.length > 0 ? 'var(--red)' : count > 0 ? 'var(--accent)' : '';
    badge.style.color = count > 0 ? '#fff' : '';
  }

  const banner = document.getElementById('workbench-alert-banner');
  const bannerTitle = document.getElementById('wb-banner-title');
  const bannerDesc = document.getElementById('wb-banner-desc');
  if (banner && bannerTitle && bannerDesc) {
    if (pending.length > 0 || expiringSandboxes.length > 0 || recentErrors.length > 0) {
      banner.style.display = 'flex';
      banner.classList.toggle('is-error', pending.length === 0 && recentErrors.length > 0);
      if (pending.length > 0) {
        const first = pending[0];
        bannerTitle.style.color = 'var(--accent)';
        bannerTitle.textContent = `工作台授权提醒（${pending.length} 条待审批${recentErrors.length > 0 ? ` | ${recentErrors.length} 条异常` : ''}）`;
        bannerDesc.textContent = `私聊「${formatDisplayName(first.chatName, first.chatId)}」(${first.senderName})：${first.triggerSummary || '请求工作台处理文件'} | Decision 外网建议：${first.networkRecommended ? '开' : '关'} (${Math.round((first.networkProb || 0) * 100)}%)`;
      } else if (recentErrors.length > 0) {
        const err0 = recentErrors[0];
        bannerTitle.style.color = 'var(--red)';
        bannerTitle.textContent = `工作台执行异常报告（${recentErrors.length} 条）`;
        bannerDesc.textContent = `私聊「${err0.chatName}」(${err0.model})：${err0.error}`;
      } else {
        const sb = expiringSandboxes[0];
        bannerTitle.style.color = 'var(--accent)';
        bannerTitle.textContent = `沙箱即将到期续期提醒（${expiringSandboxes.length} 个）`;
        bannerDesc.textContent = `私聊「${sb.chatName}」的工作区在任务期间已满 6 小时，请前往工作台决定是否续期`;
      }
    } else {
      banner.style.display = 'none';
      banner.classList.remove('is-error');
    }
  }

  // 1b. 工作台执行异常报告卡片
  const errCard = document.getElementById('wb-errors-card');
  const errList = document.getElementById('wb-errors-list');
  if (errCard && errList) {
    if (!recentErrors.length) {
      errCard.style.display = 'none';
    } else {
      errCard.style.display = 'block';
      errList.textContent = '';
      for (const e of recentErrors.slice(0, 15)) {
        const row = document.createElement('div');
        row.className = 'passkey-item';
        row.style.borderColor = 'var(--red-border)';
        const left = document.createElement('div');
        const tag = document.createElement('span');
        tag.className = 'log-tag error';
        tag.style.marginRight = '6px';
        tag.textContent = e.isSecurityViolation ? '安全拦截' : '执行异常';
        left.appendChild(tag);
        const cn = document.createElement('strong');
        cn.style.marginRight = '6px';
        cn.textContent = `[${e.chatName}] (${e.model})`;
        left.appendChild(cn);
        const msg = document.createElement('span');
        msg.textContent = e.error || '';
        left.appendChild(msg);
        const right = document.createElement('span');
        right.className = 'subtext';
        right.style.flexShrink = '0';
        right.textContent = fmtTime(e.timestamp);
        row.append(left, right);
        errList.appendChild(row);
      }
    }
  }

  // 2. 待审批授权队列
  const pendingEl = document.getElementById('wb-pending-list');
  if (pendingEl) {
    pendingEl.textContent = '';
    if (!pending.length) {
      const empty = document.createElement('div');
      empty.className = 'subtext';
      empty.style.padding = '8px 0';
      empty.textContent = '当前没有待审批的工作台申请';
      pendingEl.appendChild(empty);
    } else {
      const wbCfg = currentSettings?.workbench || {};
      for (const req of pending) {
        const card = document.createElement('div');
        card.className = 'wb-req-card';

        const header = document.createElement('div');
        header.style.display = 'flex';
        header.style.justifyContent = 'space-between';
        header.style.alignItems = 'center';
        header.style.flexWrap = 'wrap';
        header.style.gap = '8px';

        const titleWrap = document.createElement('div');
        const strong = document.createElement('strong');
        strong.textContent = `私聊「${formatDisplayName(req.chatName, req.chatId)}」 | ${req.senderName}`;
        titleWrap.appendChild(strong);

        const pills = document.createElement('div');
        pills.style.display = 'flex';
        pills.style.gap = '6px';
        pills.style.flexWrap = 'wrap';
        const p1 = document.createElement('span');
        p1.className = 'wb-pill accent';
        p1.textContent = `识别置信度 ${Math.round((req.decisionProb || 0) * 100)}%`;
        pills.appendChild(p1);
        if (req.hasOfficeAttachment) {
          const pAtt = document.createElement('span');
          pAtt.className = 'wb-pill accent';
          pAtt.textContent = `含文档附件 (${(req.attachmentNames || []).join(', ') || '附件'})`;
          pills.appendChild(pAtt);
        }
        const pNet = document.createElement('span');
        pNet.className = req.networkRecommended ? 'wb-pill warn' : 'wb-pill';
        pNet.textContent = `Decision 建议外网：${req.networkRecommended ? '开' : '关'} (${Math.round((req.networkProb || 0) * 100)}%)`;
        pills.appendChild(pNet);
        const pExp = document.createElement('span');
        pExp.className = 'wb-pill';
        pExp.textContent = `申请过期剩余 ${formatRemainingDuration(req.expiresAt)}`;
        pills.appendChild(pExp);

        header.append(titleWrap, pills);
        card.appendChild(header);

        const summary = document.createElement('div');
        summary.style.marginTop = '8px';
        summary.style.fontSize = 'var(--text-sm)';
        summary.textContent = `请求摘要：${req.triggerSummary || '-'}`;
        card.appendChild(summary);

        if (Array.isArray(req.recentMessages) && req.recentMessages.length > 0) {
          const details = document.createElement('details');
          details.style.marginTop = '6px';
          const sum = document.createElement('summary');
          sum.className = 'subtext';
          sum.style.cursor = 'pointer';
          sum.textContent = `查看最近上下文 (${req.recentMessages.length} 条)`;
          details.appendChild(sum);
          const pre = document.createElement('pre');
          pre.style.whiteSpace = 'pre-wrap';
          pre.style.fontSize = '12px';
          pre.style.margin = '6px 0 0';
          pre.style.padding = '8px';
          pre.style.background = 'var(--panel)';
          pre.style.borderRadius = '6px';
          pre.textContent = req.recentMessages.join('\n');
          details.appendChild(pre);
          card.appendChild(details);
        }

        const controls = document.createElement('div');
        controls.className = 'wb-req-controls';

        // 模型与思考强度（完全复用监听会话内本线程模型的分组联动逻辑）
        const mWrap = document.createElement('div');
        const mLbl = document.createElement('div');
        mLbl.className = 'subtext';
        mLbl.textContent = '指定模型';
        const mSel = document.createElement('select');
        mWrap.append(mLbl, mSel);

        const eWrap = document.createElement('div');
        const eLbl = document.createElement('div');
        eLbl.className = 'subtext';
        eLbl.textContent = '思考强度';
        const eSel = document.createElement('select');
        eWrap.append(eLbl, eSel);

        populateWorkbenchModelEffortPair(mSel, eSel, wbCfg.defaultModel || snapshot.agyModel, wbCfg.defaultEffort);

        // 临时提升时间（分钟）+ 快捷档位
        const dWrap = document.createElement('div');
        const dLbl = document.createElement('div');
        dLbl.className = 'subtext';
        dLbl.textContent = '临时提升时间（分钟）';
        const dInput = document.createElement('input');
        dInput.type = 'number';
        dInput.min = '1';
        dInput.max = '1440';
        dInput.value = String(wbCfg.defaultDurationMinutes || 30);
        const presets = document.createElement('div');
        presets.className = 'wb-preset-row';
        for (const mins of [15, 30, 60, 120]) {
          const pb = document.createElement('button');
          pb.type = 'button';
          pb.className = 'compact';
          pb.textContent = `${mins}m`;
          pb.addEventListener('click', () => { dInput.value = String(mins); });
          presets.appendChild(pb);
        }
        dWrap.append(dLbl, dInput, presets);

        // 硬性轮数上限
        const tWrap = document.createElement('div');
        const tLbl = document.createElement('div');
        tLbl.className = 'subtext';
        tLbl.textContent = '硬性轮数上限';
        const tInput = document.createElement('input');
        tInput.type = 'number';
        tInput.min = '1';
        tInput.max = '50';
        tInput.value = String(wbCfg.defaultMaxTurns || 5);
        tWrap.append(tLbl, tInput);

        // 受控外网开关（由 Decision 自动预选）
        const nWrap = document.createElement('div');
        nWrap.className = 'check-row';
        const nChk = document.createElement('input');
        nChk.type = 'checkbox';
        nChk.checked = Boolean(req.networkRecommended);
        const nLbl = document.createElement('label');
        nLbl.textContent = '允许受控外网';
        nLbl.addEventListener('click', () => { nChk.checked = !nChk.checked; });
        nWrap.append(nChk, nLbl);

        // 批准 / 拒绝按钮
        const actWrap = document.createElement('div');
        actWrap.style.display = 'flex';
        actWrap.style.gap = '8px';
        const btnOk = document.createElement('button');
        btnOk.type = 'button';
        btnOk.className = 'primary';
        btnOk.textContent = 'Passkey 验证并批准';
        btnOk.addEventListener('click', async () => {
          btnOk.disabled = true;
          try {
            const stepUp = await runWorkbenchPasskeyStepUp(`approve:${req.id}`);
            const resolved = resolveWorkbenchSelectedModel(mSel, eSel);
            const res = await fetch(`/api/workbench/requests/${encodeURIComponent(req.id)}/approve`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                model: resolved.model,
                effort: resolved.effort,
                durationMinutes: Number(dInput.value) || 30,
                maxTurns: Number(tInput.value) || 5,
                allowNetwork: nChk.checked,
                ...stepUp,
              }),
            });
            const data = await res.json();
            if (!data.ok) throw new Error(data.error || '审批失败');
            if (data.snapshot) snapshot = data.snapshot;
            renderWorkbench();
            toast(`Passkey 验证通过！已批准「${req.chatName}」(${resolved.model})，正在自动补跑任务`);
          } catch (err) {
            toast('批准失败: ' + err.message);
            btnOk.disabled = false;
          }
        });

        const btnNo = document.createElement('button');
        btnNo.type = 'button';
        btnNo.className = 'danger';
        btnNo.textContent = '拒绝';
        btnNo.addEventListener('click', async () => {
          btnNo.disabled = true;
          try {
            const res = await fetch(`/api/workbench/requests/${encodeURIComponent(req.id)}/reject`, {
              method: 'POST',
            });
            const data = await res.json();
            if (!data.ok) throw new Error(data.error || '拒绝失败');
            if (data.snapshot) snapshot = data.snapshot;
            renderWorkbench();
            toast(`已拒绝「${req.chatName}」的工作台申请`);
          } catch (err) {
            toast('操作失败: ' + err.message);
            btnNo.disabled = false;
          }
        });

        actWrap.append(btnOk, btnNo);
        controls.append(mWrap, eWrap, dWrap, tWrap, nWrap, actWrap);
        card.appendChild(controls);
        pendingEl.appendChild(card);
      }
    }
  }

  // 3. 生效中授权窗口 & 正在运行的任务
  const grantsEl = document.getElementById('wb-grants-list');
  if (grantsEl) {
    grantsEl.textContent = '';
    if (!grants.length && !runs.length) {
      const empty = document.createElement('div');
      empty.className = 'subtext';
      empty.style.padding = '8px 0';
      empty.textContent = '当前没有生效中的临时提权窗口';
      grantsEl.appendChild(empty);
    } else {
      const runMap = new Map(runs.map((r) => [r.chatId, r]));
      for (const g of grants) {
        const activeRun = runMap.get(g.chatId);
        const row = document.createElement('div');
        row.className = 'passkey-item';
        row.style.flexWrap = 'wrap';
        row.style.gap = '10px';

        const left = document.createElement('div');
        const title = document.createElement('strong');
        title.textContent = `私聊「${g.chatName}」`;
        left.appendChild(title);

        const meta = document.createElement('div');
        meta.className = 'subtext';
        meta.style.marginTop = '4px';
        meta.textContent = `模型：${g.model} (${g.effort}) | 受控外网：${g.allowNetwork ? '开' : '关'} | 轮数：${g.usedTurns}/${g.maxTurns} | 剩余时间：${formatRemainingDuration(g.expiresAt)}`;
        left.appendChild(meta);

        if (activeRun) {
          const runLine = document.createElement('div');
          runLine.style.marginTop = '4px';
          runLine.style.fontSize = 'var(--text-xs)';
          runLine.style.color = 'var(--accent)';
          runLine.textContent = `运行中（已执行 ${activeRun.commandCount} 条沙箱命令）${activeRun.currentCommand ? ` | 当前：${activeRun.currentCommand}` : ''}`;
          left.appendChild(runLine);
        }

        const right = document.createElement('div');
        right.style.display = 'flex';
        right.style.gap = '8px';
        right.style.flexWrap = 'wrap';

        if (activeRun) {
          const btnAbort = document.createElement('button');
          btnAbort.type = 'button';
          btnAbort.className = 'danger compact';
          btnAbort.textContent = '一键强停';
          btnAbort.addEventListener('click', async () => {
            const res = await fetch(`/api/workbench/runs/${encodeURIComponent(g.chatId)}/abort`, { method: 'POST' });
            const data = await res.json();
            toast(data.ok ? '已发送强停信号 (SIGKILL)' : '强停失败: ' + data.error);
          });
          right.appendChild(btnAbort);
        }

        const btnExt = document.createElement('button');
        btnExt.type = 'button';
        btnExt.className = 'compact';
        btnExt.textContent = '续期 +30m/+3轮';
        btnExt.addEventListener('click', async () => {
          btnExt.disabled = true;
          try {
            const passkeyProof = await runWorkbenchPasskeyStepUp(`extend_grant:${g.chatId}`);
            const res = await fetch(`/api/workbench/grants/${encodeURIComponent(g.chatId)}/extend`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ extraMinutes: 30, extraTurns: 3, ...passkeyProof }),
            });
            const data = await res.json();
            toast(data.ok ? '已通过 Passkey 验证并为窗口续期 +30 分钟 / +3 轮' : '续期失败: ' + data.error);
          } catch (err) {
            toast('续期失败: ' + (err?.message || String(err)));
          } finally {
            btnExt.disabled = false;
          }
        });

        const btnRev = document.createElement('button');
        btnRev.type = 'button';
        btnRev.className = 'danger compact';
        btnRev.textContent = '提前收回';
        btnRev.addEventListener('click', async () => {
          const res = await fetch(`/api/workbench/grants/${encodeURIComponent(g.chatId)}/revoke`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ abortRunning: Boolean(activeRun) }),
          });
          const data = await res.json();
          toast(data.ok ? '已提前收回工作台授权' : '收回失败: ' + data.error);
        });

        right.append(btnExt, btnRev);
        row.append(left, right);
        if (activeRun) {
          const barWrap = document.createElement('div');
          barWrap.style.flex = '1 1 100%';
          barWrap.style.marginTop = '4px';
          barWrap.appendChild(createWorkbenchTaskBar(activeRun, true));
          row.appendChild(barWrap);
        }
        grantsEl.appendChild(row);
      }
    }
  }

  // 刷新手动授权私聊下拉和模型下拉
  const manChatSel = document.getElementById('wb-manual-chat');
  const manModelSel = document.getElementById('wb-manual-model');
  if (manChatSel && snapshot.watchChats) {
    const prevVal = manChatSel.value;
    manChatSel.textContent = '';
    const directChats = snapshot.watchChats.filter((c) => c.type === 'direct');
    if (!directChats.length) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = '暂无已配置私聊';
      manChatSel.appendChild(opt);
    } else {
      for (const c of directChats) {
        const opt = document.createElement('option');
        opt.value = c.chatId;
        opt.textContent = `${c.name || c.chatId}${c.enabled ? '' : ' (已暂停)'}`;
        if (c.chatId === prevVal) opt.selected = true;
        manChatSel.appendChild(opt);
      }
    }
  }
  const manEffortSel = document.getElementById('wb-manual-effort');
  if (manModelSel && manEffortSel && (manModelSel.options.length === 0 || (agyModels.length > 0 && manModelSel.dataset.wbModelsCount !== String(agyModels.length)))) {
    const prevBase = manModelSel.value;
    const prevEff = manEffortSel.value;
    const initFull = prevBase && prevEff ? `${prevBase}-${prevEff}` : (currentSettings?.workbench?.defaultModel || snapshot.agyModel);
    populateWorkbenchModelEffortPair(manModelSel, manEffortSel, initFull, prevEff || currentSettings?.workbench?.defaultEffort);
    manModelSel.dataset.wbModelsCount = String(agyModels.length);
  }

  // 3b. 同步任务横条列表与弹窗下拉框（仅弹窗打开时拉取/渲染详情）
  renderWorkbenchTaskBars();
  syncWorkbenchTraceRunSelect();
  if (isWorkbenchTraceDialogOpen()) {
    if (selectedWorkbenchRunId) {
      const cachedRun = workbenchRunsCache.get(selectedWorkbenchRunId);
      if (cachedRun) {
        renderWorkbenchTraceViewer(cachedRun);
      } else {
        void fetchWorkbenchRunDetail(selectedWorkbenchRunId, false);
      }
    } else {
      renderWorkbenchTraceViewer(null);
    }
  }

  // 4. 6 小时独立隔离沙箱列表与文件浏览
  const sbEl = document.getElementById('wb-sandboxes-list');
  if (sbEl) {
    sbEl.textContent = '';
    if (!sandboxes.length) {
      const empty = document.createElement('div');
      empty.className = 'subtext';
      empty.style.padding = '8px 0';
      empty.textContent = '当前暂无活跃的工作台沙箱（产生任务后自动创建并滑动保留 6 小时）';
      sbEl.appendChild(empty);
    } else {
      for (const sb of sandboxes) {
        const box = document.createElement('div');
        box.className = 'wb-req-card';
        box.style.borderColor = sb.pendingExpiryNotice ? 'var(--red-border)' : 'var(--border)';

        const top = document.createElement('div');
        top.style.display = 'flex';
        top.style.justifyContent = 'space-between';
        top.style.alignItems = 'center';
        top.style.flexWrap = 'wrap';
        top.style.gap = '8px';

        const left = document.createElement('div');
        const title = document.createElement('strong');
        title.textContent = `沙箱「${sb.chatName}」`;
        left.appendChild(title);

        if (sb.pendingExpiryNotice) {
          const warnTag = document.createElement('span');
          warnTag.className = 'wb-pill warn';
          warnTag.style.marginLeft = '8px';
          warnTag.textContent = sb.graceExpiresAt
            ? `已到期宽限中（剩余 ${formatRemainingDuration(sb.graceExpiresAt)}）`
            : '任务结束后将进入续期提示';
          left.appendChild(warnTag);
        }

        const sub = document.createElement('div');
        sub.className = 'subtext';
        sub.style.marginTop = '4px';
        sub.textContent = `文件数：${sb.fileCount} | 总大小：${formatBytesHuman(sb.totalBytes)} | 状态：${sb.busy ? '使用中' : '空闲'} | 计划清理剩余：${formatRemainingDuration(sb.pendingExpiryNotice && sb.graceExpiresAt ? sb.graceExpiresAt : sb.expiresAt)}`;
        left.appendChild(sub);

        const acts = document.createElement('div');
        acts.style.display = 'flex';
        acts.style.gap = '8px';
        acts.style.flexWrap = 'wrap';

        const btnFiles = document.createElement('button');
        btnFiles.type = 'button';
        btnFiles.className = 'compact';
        btnFiles.textContent = '浏览/刷新文件';
        btnFiles.addEventListener('click', async () => {
          const res = await fetch(`/api/workbench/sandboxes/${encodeURIComponent(sb.chatId)}/files`);
          const data = await res.json();
          if (data.ok) {
            workbenchFilesCache[sb.chatId] = data.files || [];
            renderWorkbench();
          } else {
            toast('拉取沙箱文件失败: ' + data.error);
          }
        });

        const btnRenew = document.createElement('button');
        btnRenew.type = 'button';
        btnRenew.className = sb.pendingExpiryNotice ? 'primary compact' : 'compact';
        btnRenew.textContent = '续期 +6h';
        btnRenew.addEventListener('click', async () => {
          btnRenew.disabled = true;
          try {
            const passkeyProof = await runWorkbenchPasskeyStepUp(`renew_sandbox:${sb.chatId}`);
            const res = await fetch(`/api/workbench/sandboxes/${encodeURIComponent(sb.chatId)}/renew`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ ...passkeyProof }),
            });
            const data = await res.json();
            toast(data.ok ? `已通过 Passkey 验证并为「${sb.chatName}」沙箱续期` : '续期失败: ' + data.error);
          } catch (err) {
            toast('续期失败: ' + (err?.message || String(err)));
          } finally {
            btnRenew.disabled = false;
          }
        });

        const btnClear = document.createElement('button');
        btnClear.type = 'button';
        btnClear.className = 'danger compact';
        btnClear.textContent = '立即清空';
        btnClear.disabled = Boolean(sb.busy);
        btnClear.addEventListener('click', async () => {
          const res = await fetch(`/api/workbench/sandboxes/${encodeURIComponent(sb.chatId)}`, {
            method: 'DELETE',
          });
          const data = await res.json();
          if (data.ok) {
            delete workbenchFilesCache[sb.chatId];
            toast(`已清空「${sb.chatName}」的工作台沙箱`);
          } else {
            toast('清空失败: ' + data.error);
          }
        });

        acts.append(btnFiles, btnRenew, btnClear);
        top.append(left, acts);
        box.appendChild(top);

        const cachedFiles = workbenchFilesCache[sb.chatId];
        if (Array.isArray(cachedFiles)) {
          const fl = document.createElement('div');
          fl.className = 'wb-file-list';
          if (!cachedFiles.length) {
            const emptyF = document.createElement('div');
            emptyF.className = 'wb-file-row subtext';
            emptyF.textContent = '工作区当前为空';
            fl.appendChild(emptyF);
          } else {
            for (const f of cachedFiles) {
              const fr = document.createElement('div');
              fr.className = 'wb-file-row';
              const fLeft = document.createElement('span');
              fLeft.textContent = `${f.relativePath} (${formatBytesHuman(f.size)})`;
              const fLink = document.createElement('a');
              fLink.href = `/api/workbench/sandboxes/${encodeURIComponent(sb.chatId)}/files/download?path=${encodeURIComponent(f.relativePath)}`;
              fLink.textContent = '下载';
              fLink.style.color = 'var(--accent)';
              fLink.style.textDecoration = 'none';
              fr.append(fLeft, fLink);
              fl.appendChild(fr);
            }
          }
          box.appendChild(fl);
        }

        sbEl.appendChild(box);
      }
    }
  }

  // 5. 实时工作台审计流
  const auditEl = document.getElementById('wb-audit-list');
  if (auditEl) {
    auditEl.textContent = '';
    if (!audits.length) {
      const empty = document.createElement('div');
      empty.style.padding = '12px';
      empty.className = 'subtext';
      empty.textContent = '暂无工作台审计记录';
      auditEl.appendChild(empty);
    } else {
      for (const a of audits.slice(0, 80)) {
        const row = document.createElement('div');
        row.className = 'log-item';
        const ts = document.createElement('span');
        ts.className = 'log-time';
        ts.textContent = fmtTime(a.timestamp);
        const tag = document.createElement('span');
        tag.className = `log-tag ${a.ok === false || a.kind === 'network_blocked' ? 'error' : a.kind === 'sandbox_expiring' ? 'warn' : 'info'}`;
        tag.textContent = a.kind;
        const msg = document.createElement('span');
        msg.className = 'log-msg';
        msg.textContent = `[${a.chatName}] ${a.summary}${a.detail ? ` — ${a.detail}` : ''}`;
        row.append(ts, tag, msg);
        auditEl.appendChild(row);
      }
    }
  }
}

function fillWorkbenchSettingsForm() {
  if (!currentSettings) return;
  const wb = currentSettings.workbench || {};
  const notify = wb.notify || {};
  const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v ?? ''; };
  const setChk = (id, v) => { const el = document.getElementById(id); if (el) el.checked = Boolean(v); };

  setChk('wb-cfg-enabled', wb.enabled !== false);
  setChk('wb-cfg-admin-auto', wb.allowAdminAutoApprove === true);
  setVal('wb-cfg-detect-th', wb.detectThreshold ?? 0.65);
  setVal('wb-cfg-net-th', wb.networkRecommendThreshold ?? 0.6);
  setVal('wb-cfg-attach-debounce', wb.directAttachmentDebounceMs ?? 3000);
  populateWorkbenchModelEffortPair(
    document.getElementById('wb-cfg-default-model'),
    document.getElementById('wb-cfg-default-effort'),
    wb.defaultModel || currentSettings.agy?.model,
    wb.defaultEffort,
  );
  setVal('wb-cfg-default-min', wb.defaultDurationMinutes ?? 30);
  setVal('wb-cfg-default-turns', wb.defaultMaxTurns ?? 5);
  setVal('wb-cfg-pending-exp', wb.pendingExpireMinutes ?? 30);
  setVal('wb-cfg-retention-h', wb.sandboxRetentionHours ?? 6);
  setVal('wb-cfg-grace-min', wb.expiryGraceMinutes ?? 30);
  setVal('wb-cfg-turn-timeout', wb.turnTimeoutSeconds ?? 300);
  setVal('wb-cfg-cmd-timeout', wb.commandTimeoutSeconds ?? 60);
  setVal('wb-cfg-max-mem', wb.maxMemoryMb ?? 1024);
  setVal('wb-cfg-max-procs', wb.maxProcesses ?? 64);
  setVal('wb-cfg-max-file', wb.maxSingleFileMb ?? 50);
  setVal('wb-cfg-max-sb', wb.maxSandboxMb ?? 300);
  setVal('wb-cfg-net-mode', wb.networkMode || 'public_only');
  setVal('wb-cfg-domains', Array.isArray(wb.allowedDomains) ? wb.allowedDomains.join('\n') : '');

  setChk('wb-notify-browser', notify.browserNotificationEnabled === true);
  setChk('wb-notify-sound', notify.soundAlertEnabled === true);
  setVal('wb-notify-url', notify.consolePublicUrl || '');
  setChk('wb-notify-tg-enabled', notify.telegramEnabled === true);
  const tgTok = document.getElementById('wb-notify-tg-token');
  if (tgTok) {
    tgTok.value = '';
    tgTok.placeholder = notify.telegramBotTokenConfigured ? '已配置（留空保持不变）' : '123456:ABC-...';
  }
  setVal('wb-notify-tg-chat', notify.telegramChatId || '');
  setVal('wb-notify-tg-proxy', notify.telegramProxyUrl || '');
  setChk('wb-notify-sc-enabled', notify.serverChanEnabled === true);
  const scKey = document.getElementById('wb-notify-sc-key');
  if (scKey) {
    scKey.value = '';
    scKey.placeholder = notify.serverChanKeyConfigured ? '已配置（留空保持不变）' : 'SCT...';
  }

  // 按私聊开关工作台
  const chatWrap = document.getElementById('wb-cfg-chat-toggles');
  if (chatWrap) {
    chatWrap.textContent = '';
    const directs = (currentSettings.watchChats || []).filter((c) => c.type === 'direct');
    if (!directs.length) {
      const span = document.createElement('span');
      span.className = 'subtext';
      span.textContent = '暂无已配置的私聊会话';
      chatWrap.appendChild(span);
    } else {
      for (const c of directs) {
        const lbl = document.createElement('label');
        lbl.className = 'check-row';
        lbl.style.minHeight = '32px';
        const chk = document.createElement('input');
        chk.type = 'checkbox';
        chk.dataset.wbChatId = c.chatId;
        chk.checked = c.workbenchEnabled !== false;
        const txt = document.createElement('span');
        txt.textContent = formatDisplayName(c.name, c.chatId);
        lbl.append(chk, txt);
        chatWrap.appendChild(lbl);
      }
    }
  }
  if (typeof window.syncAllRangeSliders === 'function') window.syncAllRangeSliders();
  if (typeof window.syncAllEffortPickers === 'function') window.syncAllEffortPickers();
}

async function saveWorkbenchSettings() {
  if (!currentSettings) return;
  const next = JSON.parse(JSON.stringify(currentSettings));
  const numVal = (id, fb) => {
    const el = document.getElementById(id);
    const n = el ? Number(el.value) : NaN;
    return Number.isFinite(n) ? n : fb;
  };
  const strVal = (id) => {
    const el = document.getElementById(id);
    return el ? String(el.value || '').trim() : '';
  };
  const chkVal = (id) => Boolean(document.getElementById(id)?.checked);

  if (chkVal('wb-notify-browser') && 'Notification' in window && Notification.permission === 'default') {
    try { await Notification.requestPermission(); } catch {}
  }

  const domains = strVal('wb-cfg-domains')
    .split(/[\r\n,;]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  const resolvedDefault = resolveWorkbenchSelectedModel(
    document.getElementById('wb-cfg-default-model'),
    document.getElementById('wb-cfg-default-effort'),
  );
  next.workbench = {
    ...(next.workbench || {}),
    enabled: chkVal('wb-cfg-enabled'),
    allowAdminAutoApprove: chkVal('wb-cfg-admin-auto'),
    detectThreshold: numVal('wb-cfg-detect-th', 0.65),
    networkRecommendThreshold: numVal('wb-cfg-net-th', 0.6),
    directAttachmentDebounceMs: numVal('wb-cfg-attach-debounce', 3000),
    defaultModel: resolvedDefault.model || next.agy?.model || 'gemini-helium-low',
    defaultEffort: resolvedDefault.effort || 'low',
    defaultDurationMinutes: numVal('wb-cfg-default-min', 30),
    defaultMaxTurns: numVal('wb-cfg-default-turns', 5),
    pendingExpireMinutes: numVal('wb-cfg-pending-exp', 30),
    sandboxRetentionHours: numVal('wb-cfg-retention-h', 6),
    expiryGraceMinutes: numVal('wb-cfg-grace-min', 30),
    turnTimeoutSeconds: numVal('wb-cfg-turn-timeout', 300),
    commandTimeoutSeconds: numVal('wb-cfg-cmd-timeout', 60),
    maxMemoryMb: numVal('wb-cfg-max-mem', 1024),
    maxProcesses: numVal('wb-cfg-max-procs', 64),
    maxSingleFileMb: numVal('wb-cfg-max-file', 50),
    maxSandboxMb: numVal('wb-cfg-max-sb', 300),
    networkMode: strVal('wb-cfg-net-mode') === 'allowlist' ? 'allowlist' : 'public_only',
    allowedDomains: domains,
    notify: {
      ...(next.workbench?.notify || {}),
      browserNotificationEnabled: chkVal('wb-notify-browser'),
      soundAlertEnabled: chkVal('wb-notify-sound'),
      consolePublicUrl: strVal('wb-notify-url'),
      telegramEnabled: chkVal('wb-notify-tg-enabled'),
      telegramBotToken: strVal('wb-notify-tg-token'),
      telegramChatId: strVal('wb-notify-tg-chat'),
      telegramProxyUrl: strVal('wb-notify-tg-proxy'),
      serverChanEnabled: chkVal('wb-notify-sc-enabled'),
      serverChanKey: strVal('wb-notify-sc-key'),
    },
  };

  // 同步私聊单独工作台开关
  const chatChecks = document.querySelectorAll('#wb-cfg-chat-toggles input[data-wb-chat-id]');
  const toggleMap = new Map();
  chatChecks.forEach((chk) => {
    toggleMap.set(chk.dataset.wbChatId, chk.checked);
  });
  if (Array.isArray(next.watchChats)) {
    for (const c of next.watchChats) {
      if (c.type === 'direct' && toggleMap.has(c.chatId)) {
        c.workbenchEnabled = toggleMap.get(c.chatId);
      }
    }
  }

  const res = await fetch('/api/settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(next),
  });
  const data = await res.json();
  if (!data.ok) {
    toast('保存工作台设置失败: ' + data.error);
    return;
  }
  currentSettings = data.settings;
  if (data.snapshot) snapshot = data.snapshot;
  document.getElementById('settings-editor').value = JSON.stringify(currentSettings, null, 2);
  fillWorkbenchSettingsForm();
  renderWorkbench();
  toast('工作台设置已保存并热重载');
}

document.getElementById('wb-trace-run-select')?.addEventListener('change', (ev) => {
  const id = ev.target?.value || '';
  selectedWorkbenchRunId = id;
  if (id) {
    void fetchWorkbenchRunDetail(id, true);
  } else {
    renderWorkbenchTraceViewer(null);
  }
});

document.getElementById('wb-trace-filter')?.addEventListener('change', () => {
  const run = selectedWorkbenchRunId ? workbenchRunsCache.get(selectedWorkbenchRunId) : null;
  renderWorkbenchTraceViewer(run || null);
});

document.getElementById('btn-wb-trace-refresh')?.addEventListener('click', () => {
  if (selectedWorkbenchRunId) {
    void fetchWorkbenchRunDetail(selectedWorkbenchRunId, true);
    toast('已刷新工作台思维链与命令轨迹');
  }
});

document.getElementById('btn-wb-trace-close')?.addEventListener('click', () => {
  document.getElementById('wb-trace-dialog')?.close();
});

// Fallback light-dismiss for browsers without <dialog closedby="any">
const attachDialogLightDismissFallback = (dlg) => {
  if (!dlg || ('closedBy' in HTMLDialogElement.prototype)) return;
  const isOutsideDialog = (e) => {
    const r = dlg.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  let pressedOutside = false;
  dlg.addEventListener('pointerdown', (e) => {
    pressedOutside = isOutsideDialog(e);
  });
  dlg.addEventListener('pointerup', (e) => {
    if (pressedOutside && isOutsideDialog(e)) dlg.close();
  });
};

attachDialogLightDismissFallback(document.getElementById('wb-trace-dialog'));

const wbSettingsDialogEl = document.getElementById('wb-settings-dialog');
attachDialogLightDismissFallback(wbSettingsDialogEl);

document.getElementById('btn-wb-open-settings')?.addEventListener('click', () => {
  fillWorkbenchSettingsForm();
  if (wbSettingsDialogEl && !wbSettingsDialogEl.open) {
    wbSettingsDialogEl.showModal();
  }
});

document.getElementById('btn-wb-settings-close')?.addEventListener('click', () => {
  wbSettingsDialogEl?.close();
});

document.getElementById('btn-wb-refresh')?.addEventListener('click', async () => {
  const res = await fetch('/api/workbench/state');
  const data = await res.json();
  if (data.ok && snapshot) {
    snapshot.workbench = data.workbench;
    renderWorkbench();
    toast('工作台状态已刷新');
  }
});

document.getElementById('btn-wb-save-settings')?.addEventListener('click', () => {
  void saveWorkbenchSettings();
});

document.getElementById('btn-wb-test-notify')?.addEventListener('click', async () => {
  const res = await fetch('/api/workbench/notify/test', { method: 'POST' });
  const data = await res.json();
  if (!data.ok) {
    toast('测试推送失败: ' + data.error);
    return;
  }
  const results = data.results || [];
  if (!results.length) {
    toast('尚未勾选启用 Telegram 或方糖推送');
    return;
  }
  const msg = results.map((r) => `${r.channel}:${r.ok ? '成功' : (r.error || '失败')}`).join(' | ');
  toast('外推测试结果: ' + msg);
});

document.getElementById('btn-wb-clear-errors')?.addEventListener('click', async () => {
  const res = await fetch('/api/workbench/errors/clear', { method: 'POST' });
  const data = await res.json();
  if (data.ok && snapshot) {
    snapshot.workbench = data.workbench;
    renderWorkbench();
    toast('已清空工作台异常报告');
  }
});

document.getElementById('btn-wb-manual-grant')?.addEventListener('click', async () => {
  const chatId = document.getElementById('wb-manual-chat')?.value || '';
  if (!chatId) {
    toast('请先选择一个私聊会话');
    return;
  }
  const btn = document.getElementById('btn-wb-manual-grant');
  if (btn) btn.disabled = true;
  try {
    const stepUp = await runWorkbenchPasskeyStepUp(`manual_grant:${chatId}`);
    const resolved = resolveWorkbenchSelectedModel(
      document.getElementById('wb-manual-model'),
      document.getElementById('wb-manual-effort'),
    );
    const res = await fetch('/api/workbench/grants/manual', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chatId,
        model: resolved.model,
        effort: resolved.effort,
        durationMinutes: Number(document.getElementById('wb-manual-minutes')?.value) || 30,
        maxTurns: Number(document.getElementById('wb-manual-turns')?.value) || 5,
        allowNetwork: Boolean(document.getElementById('wb-manual-net')?.checked),
        triggerNow: Boolean(document.getElementById('wb-manual-trigger')?.checked),
        ...stepUp,
      }),
    });
    const data = await res.json();
    if (data.ok) {
      if (data.snapshot) snapshot = data.snapshot;
      renderWorkbench();
      toast(`Passkey 验证通过！已主动开启工作台 (${resolved.model})`);
    } else {
      toast('手动授权失败: ' + data.error);
    }
  } catch (err) {
    toast('Passkey 验证或授权失败: ' + err.message);
  } finally {
    if (btn) btn.disabled = false;
  }
});

let wbSysPromptMaxChars = 24000;

function updateWorkbenchSystemPromptCount() {
  const ed = document.getElementById('wb-sysprompt-editor');
  const cnt = document.getElementById('wb-sysprompt-count');
  if (!ed || !cnt) return;
  const len = String(ed.value || '').length;
  cnt.textContent = `${len} / ${wbSysPromptMaxChars}`;
  cnt.style.color = len > wbSysPromptMaxChars ? 'var(--danger)' : '';
}

async function loadWorkbenchSystemPrompt(showToast = false) {
  try {
    const res = await fetch('/api/workbench/system-prompt');
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || '加载失败');
    wbSysPromptMaxChars = Number(data.maxChars) || 24000;
    const chk = document.getElementById('wb-sysprompt-enabled');
    const pathEl = document.getElementById('wb-sysprompt-path');
    const ed = document.getElementById('wb-sysprompt-editor');
    if (chk) chk.checked = data.enabled !== false;
    if (pathEl) pathEl.textContent = data.filePath || 'prompts/workbench-system.md';
    if (ed) ed.value = data.content || '';
    updateWorkbenchSystemPromptCount();
    if (showToast) toast('已刷新工作台系统提示词');
  } catch (err) {
    if (showToast) toast('加载工作台系统提示词失败: ' + err.message);
  }
}

async function saveWorkbenchSystemPrompt() {
  const btn = document.getElementById('btn-wb-sysprompt-save');
  const ed = document.getElementById('wb-sysprompt-editor');
  const chk = document.getElementById('wb-sysprompt-enabled');
  if (!ed) return;
  const content = ed.value;
  if (content.length > wbSysPromptMaxChars) {
    toast(`系统提示词超过 ${wbSysPromptMaxChars} 字符上限，请精简后再保存`);
    return;
  }
  if (btn) btn.disabled = true;
  try {
    const res = await fetch('/api/workbench/system-prompt', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content,
        enabled: chk ? Boolean(chk.checked) : true,
      }),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || '保存失败');
    if (data.personas) {
      personas = data.personas;
      renderPersonaSelector(selectedPersonaKey);
    }
    if (data.settings) {
      currentSettings = data.settings;
      const se = document.getElementById('settings-editor');
      if (se) se.value = JSON.stringify(data.settings, null, 2);
    }
    updateWorkbenchSystemPromptCount();
    toast(`工作台系统提示词已保存并热重载（${data.enabled !== false ? '已启用' : '已停用'}）`);
  } catch (err) {
    toast('保存工作台系统提示词失败: ' + err.message);
  } finally {
    if (btn) btn.disabled = false;
  }
}

document.getElementById('wb-sysprompt-editor')?.addEventListener('input', updateWorkbenchSystemPromptCount);
document.getElementById('btn-wb-sysprompt-refresh')?.addEventListener('click', () => {
  void loadWorkbenchSystemPrompt(true);
});
document.getElementById('btn-wb-sysprompt-save')?.addEventListener('click', () => {
  void saveWorkbenchSystemPrompt();
});

// --- 系统维护：服务重启（Passkey 二次验证 + 重启后自动重连刷新） ---
document.getElementById('btn-pop-open-restart')?.addEventListener('click', () => {
  const pop = document.getElementById('runtime-popover');
  try { pop?.hidePopover?.(); } catch {}
  switchTab('system');
  window.scrollToAnchor('sec-sys-restart');
});

async function runSystemPasskeyStepUp(purpose) {
  if (!authStatus || !authStatus.passkeyCount) {
    return null;
  }
  if (!window.PublicKeyCredential || !navigator.credentials) {
    throw new Error('当前浏览器或非 HTTPS 环境不支持 Passkey 二次验证');
  }
  const optRes = await fetch('/api/system/passkey/options', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ purpose }),
  });
  const optData = await optRes.json();
  if (!optData.ok) throw new Error(optData.error || '无法生成 Passkey 验证挑战');
  const opts = optData.options;
  const publicKey = {
    ...opts,
    challenge: b64uToBuf(opts.challenge),
    allowCredentials: (opts.allowCredentials || []).map((c) => ({
      ...c,
      id: b64uToBuf(c.id),
    })),
  };
  const cred = await navigator.credentials.get({ publicKey });
  return {
    passkeyChallengeId: optData.challengeId,
    passkeyResponse: {
      id: cred.id,
      rawId: bufToB64u(cred.rawId),
      type: cred.type,
      response: {
        authenticatorData: bufToB64u(cred.response.authenticatorData),
        clientDataJSON: bufToB64u(cred.response.clientDataJSON),
        signature: bufToB64u(cred.response.signature),
        userHandle: cred.response.userHandle ? bufToB64u(cred.response.userHandle) : undefined,
      },
      clientExtensionResults: cred.getClientExtensionResults?.() || {},
    },
  };
}

function setRestartStatus(msg, isActive) {
  const el = document.getElementById('sys-restart-status');
  if (!el) return;
  if (!msg) {
    el.style.display = 'none';
    el.textContent = '';
    el.classList.remove('active');
    return;
  }
  el.style.display = 'flex';
  el.textContent = msg;
  el.classList.toggle('active', Boolean(isActive));
}

function pollUntilServerBack() {
  const startedAt = Date.now();
  const maxWaitMs = 60000;
  setRestartStatus('猫窝主程序正在重启，正在等待服务恢复（自动重连中）...', true);
  if (sseSource) {
    try { sseSource.close(); } catch {}
    sseSource = null;
  }
  const tick = async () => {
    if (Date.now() - startedAt > maxWaitMs) {
      setRestartStatus('等待服务恢复超时（60 秒），请手动刷新页面或查看日志', false);
      return;
    }
    try {
      const res = await fetch('/api/auth/status', { cache: 'no-store' });
      if (res.ok) {
        setRestartStatus('服务已恢复，正在刷新页面...', true);
        toast('服务已重启恢复，即将刷新');
        setTimeout(() => window.location.reload(), 400);
        return;
      }
    } catch {}
    setTimeout(tick, 1500);
  };
  setTimeout(tick, 2500);
}

async function triggerSystemRestart(target) {
  const label = target === 'bot' ? '猫窝主程序 (gemini-wechat)' : '微信守护进程 (wx-serve)';
  const btnBot = document.getElementById('btn-sys-restart-bot');
  const btnWx = document.getElementById('btn-sys-restart-wx');
  const ok = window.confirm(`确认重启「${label}」吗？${target === 'bot' ? '重启期间页面将短暂断开并在恢复后自动刷新。' : ''}`);
  if (!ok) return;

  if (btnBot) btnBot.disabled = true;
  if (btnWx) btnWx.disabled = true;
  try {
    const stepUp = await runSystemPasskeyStepUp(`system_restart:${target}`);
    setRestartStatus(`正在发送重启指令：${label}...`, true);
    const body = { target, confirm: true, ...(stepUp || {}) };
    const res = await fetch('/api/system/restart', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || '重启失败');
    if (target === 'bot') {
      pollUntilServerBack();
    } else {
      setRestartStatus(`已重启 wx-serve：${data.output || '完成'}`, false);
      toast('wx-serve 已重启，正在刷新状态');
      if (btnBot) btnBot.disabled = false;
      if (btnWx) btnWx.disabled = false;
    }
  } catch (err) {
    setRestartStatus(`重启失败：${err.message || err}`, false);
    toast('重启失败: ' + (err.message || err));
    if (btnBot) btnBot.disabled = false;
    if (btnWx) btnWx.disabled = false;
  }
}

document.getElementById('btn-sys-restart-bot')?.addEventListener('click', () => {
  void triggerSystemRestart('bot');
});
document.getElementById('btn-sys-restart-wx')?.addEventListener('click', () => {
  void triggerSystemRestart('wx');
});

// --- 统计选项卡（本地静态 ECharts v5 + 4h / 1d / 7d 切换 + 主题自适应） ---
let currentStatsRange = '4h';
let lastStatsData = null;
const statsCharts = {
  reply: null,
  decision: null,
  volume: null,
};

function isDarkThemeActive() {
  const meta = document.querySelector('meta[name="color-scheme"]');
  const content = meta ? meta.content : 'light dark';
  if (content === 'dark') return true;
  if (content === 'light') return false;
  return Boolean(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
}

function getStatsPalette() {
  const dark = isDarkThemeActive();
  return dark
    ? {
        text: '#E6EFEA',
        muted: '#9EB0A6',
        border: '#27342E',
        surface: '#161E1A',
        accent: '#34D399',
        blue: '#60A5FA',
        amber: '#FBBF24',
        violet: '#A78BFA',
        split: 'rgba(158, 176, 166, 0.14)',
      }
    : {
        text: '#151B18',
        muted: '#48544E',
        border: '#E2E7E3',
        surface: '#FFFFFF',
        accent: '#127A4E',
        blue: '#1D4ED8',
        amber: '#B45309',
        violet: '#6D28D9',
        split: 'rgba(72, 84, 78, 0.12)',
      };
}

function formatStatsLabel(ts, range) {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  if (range === '7d') {
    const mo = String(d.getMonth() + 1).padStart(2, '0');
    const da = String(d.getDate()).padStart(2, '0');
    return `${mo}-${da} ${hh}:00`;
  }
  return `${hh}:${mm}`;
}

function ensureStatsChart(key, elId) {
  if (typeof window.echarts === 'undefined') return null;
  const el = document.getElementById(elId);
  if (!el) return null;
  if (!statsCharts[key]) {
    statsCharts[key] = window.echarts.init(el);
  }
  return statsCharts[key];
}

function updateLiveStatsKpis() {
  const bot = snapshot?.botUsage || {};
  const tpsEl = document.getElementById('stats-kpi-tps');
  const tpsSubEl = document.getElementById('stats-kpi-tps-sub');
  const imgEl = document.getElementById('stats-kpi-image-gen');
  if (imgEl) imgEl.textContent = String(bot.imageGenCalls || 0);
  if (!tpsEl) return;

  const recentList = Array.isArray(bot.recentOutputTps)
    ? bot.recentOutputTps.filter((n) => Number.isFinite(n) && n > 0)
    : [];
  const recentAvg = recentList.length
    ? recentList.reduce((a, b) => a + b, 0) / recentList.length
    : null;
  const rangeAvg = lastStatsData?.summary?.avgOutputTps ?? null;
  const liveTps = Number.isFinite(bot.latestOutputTps) && bot.latestOutputTps > 0
    ? bot.latestOutputTps
    : recentAvg ?? rangeAvg;

  tpsEl.textContent = Number.isFinite(liveTps) && liveTps > 0 ? `${liveTps.toFixed(1)} tok/s` : '-';
  if (tpsSubEl) {
    const parts = [];
    const labelMap = { agy: 'AGY', aistudio: 'AI Studio', dsh: 'DSH' };
    if (bot.latestOutputTpsBackend) {
      parts.push(labelMap[bot.latestOutputTpsBackend] || bot.latestOutputTpsBackend);
    }
    if (recentAvg !== null) parts.push(`近${recentList.length}次 ${recentAvg.toFixed(1)}`);
    if (rangeAvg !== null && Number.isFinite(rangeAvg)) parts.push(`区间 ${rangeAvg.toFixed(1)}`);
    tpsSubEl.textContent = parts.length ? parts.join(' | ') : '等待输出样本';
  }
}

function renderStatsCharts(data) {
  if (!data) return;
  const pal = getStatsPalette();
  const s = data.summary || {};
  const setKpi = (id, text) => {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  };
  setKpi('stats-kpi-reply', s.avgReplySec !== null && s.avgReplySec !== undefined ? `${s.avgReplySec.toFixed(2)} s` : '-');
  setKpi('stats-kpi-decision', s.decisionAvgMs !== null && s.decisionAvgMs !== undefined ? `${s.decisionAvgMs} ms` : '-');
  setKpi('stats-kpi-reply-count', String(s.replyCount || 0));
  setKpi('stats-kpi-total-calls', String(s.totalCalls || 0));
  updateLiveStatsKpis();

  const sub = document.getElementById('stats-subtitle');
  if (sub) {
    const rangeText = data.range === '7d' ? '近 7 天' : data.range === '1d' ? '近 1 天' : '近 4 小时';
    sub.textContent = `${rangeText} | 粒度 ${data.bucketMinutes} 分钟 | 更新于 ${fmtTime(data.generatedAt)}`;
  }

  const pts = Array.isArray(data.points) ? data.points : [];
  const labels = pts.map((p) => formatStatsLabel(p.ts, data.range));
  const commonGrid = { left: 48, right: 20, top: 36, bottom: 48 };
  const commonAxis = {
    axisLine: { lineStyle: { color: pal.border } },
    axisLabel: { color: pal.muted, fontSize: 11 },
    splitLine: { lineStyle: { color: pal.split } },
  };
  const commonZoom = [
    { type: 'inside', xAxisIndex: 0 },
    { type: 'slider', xAxisIndex: 0, height: 18, bottom: 8, textStyle: { color: pal.muted } },
  ];

  const cReply = ensureStatsChart('reply', 'chart-reply-latency');
  if (cReply) {
    cReply.setOption({
      animationDuration: 260,
      tooltip: {
        trigger: 'axis',
        backgroundColor: pal.surface,
        borderColor: pal.border,
        textStyle: { color: pal.text, fontSize: 12 },
      },
      legend: { top: 0, textStyle: { color: pal.muted, fontSize: 12 } },
      grid: commonGrid,
      xAxis: { type: 'category', data: labels, ...commonAxis },
      yAxis: { type: 'value', name: '秒', nameTextStyle: { color: pal.muted }, ...commonAxis },
      dataZoom: commonZoom,
      series: [
        { name: '总平均', type: 'line', smooth: 0.25, connectNulls: false, showSymbol: false, lineStyle: { width: 2.5, color: pal.accent }, itemStyle: { color: pal.accent }, data: pts.map((p) => p.avgReplySec) },
        { name: 'Antigravity CLI', type: 'line', smooth: 0.25, connectNulls: false, showSymbol: false, lineStyle: { width: 1.8, type: 'dashed', color: pal.blue }, itemStyle: { color: pal.blue }, data: pts.map((p) => p.agyAvgReplySec) },
        { name: 'AI Studio', type: 'line', smooth: 0.25, connectNulls: false, showSymbol: false, lineStyle: { width: 1.8, color: pal.violet }, itemStyle: { color: pal.violet }, data: pts.map((p) => p.aiStudioAvgReplySec) },
        { name: 'DSH', type: 'line', smooth: 0.25, connectNulls: false, showSymbol: false, lineStyle: { width: 1.8, color: pal.amber }, itemStyle: { color: pal.amber }, data: pts.map((p) => p.dshAvgReplySec) },
      ],
    }, true);
  }

  const cSpeed = ensureStatsChart('speed', 'chart-output-speed');
  if (cSpeed) {
    cSpeed.setOption({
      animationDuration: 260,
      tooltip: {
        trigger: 'axis',
        backgroundColor: pal.surface,
        borderColor: pal.border,
        textStyle: { color: pal.text, fontSize: 12 },
      },
      legend: { top: 0, textStyle: { color: pal.muted, fontSize: 12 } },
      grid: commonGrid,
      xAxis: { type: 'category', data: labels, ...commonAxis },
      yAxis: { type: 'value', name: 'tok/s', nameTextStyle: { color: pal.muted }, ...commonAxis },
      dataZoom: commonZoom,
      series: [
        { name: '总平均', type: 'line', smooth: 0.25, connectNulls: false, showSymbol: false, lineStyle: { width: 2.5, color: pal.accent }, itemStyle: { color: pal.accent }, data: pts.map((p) => p.avgOutputTps) },
        { name: 'Antigravity CLI', type: 'line', smooth: 0.25, connectNulls: false, showSymbol: false, lineStyle: { width: 1.8, type: 'dashed', color: pal.blue }, itemStyle: { color: pal.blue }, data: pts.map((p) => p.agyAvgOutputTps) },
        { name: 'AI Studio', type: 'line', smooth: 0.25, connectNulls: false, showSymbol: false, lineStyle: { width: 1.8, color: pal.violet }, itemStyle: { color: pal.violet }, data: pts.map((p) => p.aiStudioAvgOutputTps) },
        { name: 'DSH', type: 'line', smooth: 0.25, connectNulls: false, showSymbol: false, lineStyle: { width: 1.8, color: pal.amber }, itemStyle: { color: pal.amber }, data: pts.map((p) => p.dshAvgOutputTps) },
      ],
    }, true);
  }

  const cDec = ensureStatsChart('decision', 'chart-decision-latency');
  if (cDec) {
    cDec.setOption({
      animationDuration: 260,
      tooltip: {
        trigger: 'axis',
        backgroundColor: pal.surface,
        borderColor: pal.border,
        textStyle: { color: pal.text, fontSize: 12 },
      },
      grid: { left: 56, right: 20, top: 24, bottom: 48 },
      xAxis: { type: 'category', data: labels, ...commonAxis },
      yAxis: { type: 'value', name: 'ms', nameTextStyle: { color: pal.muted }, ...commonAxis },
      dataZoom: commonZoom,
      series: [
        {
          name: 'Decision 平均耗时 (ms)',
          type: 'line',
          smooth: 0.25,
          connectNulls: false,
          showSymbol: false,
          lineStyle: { width: 2.2, color: pal.blue },
          itemStyle: { color: pal.blue },
          areaStyle: { color: pal.blue, opacity: 0.14 },
          data: pts.map((p) => p.decisionAvgMs),
          markLine: s.decisionAvgMs !== null && s.decisionAvgMs !== undefined
            ? { silent: true, symbol: 'none', lineStyle: { color: pal.amber, type: 'dashed' }, data: [{ yAxis: s.decisionAvgMs, name: '均值' }] }
            : undefined,
        },
      ],
    }, true);
  }

  const cVol = ensureStatsChart('volume', 'chart-call-volume');
  if (cVol) {
    cVol.setOption({
      animationDuration: 260,
      tooltip: {
        trigger: 'axis',
        axisPointer: { type: 'shadow' },
        backgroundColor: pal.surface,
        borderColor: pal.border,
        textStyle: { color: pal.text, fontSize: 12 },
      },
      legend: { top: 0, textStyle: { color: pal.muted, fontSize: 12 } },
      grid: commonGrid,
      xAxis: { type: 'category', data: labels, ...commonAxis },
      yAxis: { type: 'value', name: '次', minInterval: 1, nameTextStyle: { color: pal.muted }, ...commonAxis },
      dataZoom: commonZoom,
      series: [
        { name: 'Antigravity CLI 调用', type: 'bar', stack: 'calls', itemStyle: { color: pal.accent }, data: pts.map((p) => p.agyCalls) },
        { name: 'AI Studio', type: 'bar', stack: 'calls', itemStyle: { color: pal.violet }, data: pts.map((p) => p.aiStudioCalls) },
        { name: 'DSH 替班', type: 'bar', stack: 'calls', itemStyle: { color: pal.amber }, data: pts.map((p) => p.dshCalls) },
        { name: 'Decision 判定', type: 'bar', stack: 'calls', itemStyle: { color: pal.blue }, data: pts.map((p) => p.decisionCalls) },
      ],
    }, true);
  }
}

let currentAgyMonRange = '7d';
let lastAgyMonData = null;

function fmtCompactTokens(n) {
  const v = Number(n) || 0;
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}K`;
  return String(Math.round(v));
}

function fmtUsd(n) {
  const v = Number(n) || 0;
  if (v >= 10) return `$${v.toFixed(2)}`;
  if (v >= 0.01) return `$${v.toFixed(3)}`;
  return `$${v.toFixed(4)}`;
}

function appendTextCell(tr, text, align = 'left', muted = false) {
  const td = document.createElement('td');
  td.style.padding = '6px 4px';
  td.style.textAlign = align;
  td.style.borderBottom = '1px solid var(--border)';
  if (muted) td.style.color = 'var(--muted)';
  td.textContent = text;
  tr.appendChild(td);
}

function renderAgyMonitorPanel(data) {
  if (!data) return;
  const emptyEl = document.getElementById('agy-mon-empty');
  const bodyEl = document.getElementById('agy-mon-body');
  const emptyTitle = document.getElementById('agy-mon-empty-title');
  const emptyDesc = document.getElementById('agy-mon-empty-desc');
  const scanDirsEl = document.getElementById('agy-mon-scan-dirs');
  const envPreviewEl = document.getElementById('um-isolated-env-preview');
  const mixedWarnEl = document.getElementById('agy-mon-mixed-warning');
  const mixedWarnTextEl = document.getElementById('agy-mon-mixed-warning-text');
  const mixedEnvEl = document.getElementById('agy-mon-mixed-env');
  const subEl = document.getElementById('agy-mon-subtitle');
  const fbEl = document.getElementById('agy-mon-fallback-note');

  const envSnippet = data.diagnostics?.recommendedIsolatedEnvText || data.diagnostics?.recommendedExtraScanDirsJson || '[]';
  if (scanDirsEl) scanDirsEl.textContent = envSnippet;
  if (envPreviewEl) envPreviewEl.textContent = envSnippet;

  const rangeMap = { today: '今日', '24h': '近 24 小时', '7d': '近 7 天', '14d': '近 14 天', '30d': '近 30 天', all: '全部' };
  const sourceMap = { standalone: 'Standalone 服务', cli: 'CLI 离线扫描', none: '未连接' };
  const scopeLabel = data.diagnostics?.botOnly !== false ? '仅机器人流量' : '全本机流量';

  if (!data.enabled) {
    if (emptyEl) emptyEl.hidden = false;
    if (bodyEl) bodyEl.hidden = true;
    if (emptyTitle) emptyTitle.textContent = '尚未启用 AGY 深度用量监控对接';
    if (emptyDesc) emptyDesc.textContent = '前往「设置 → 安全与运维 → AGY 用量监控对接」开启，支持本机 Standalone 服务或无守护 cli-usage.mjs 离线扫描。';
    if (subEl) subEl.textContent = '当前未启用，不会发起任何外部请求或子进程扫描';
    return;
  }

  if (!data.available) {
    if (emptyEl) emptyEl.hidden = false;
    if (bodyEl) bodyEl.hidden = true;
    if (emptyTitle) emptyTitle.textContent = 'AGY 用量监控暂不可用';
    if (emptyDesc) emptyDesc.textContent = data.diagnostics?.error || '未能连接 Standalone 服务且未检测到可用的 cli-usage.mjs。';
    if (subEl) subEl.textContent = `${rangeMap[data.range] || data.range} | ${scopeLabel} | 来源: ${sourceMap[data.source] || data.source}`;
    return;
  }

  if (emptyEl) emptyEl.hidden = true;
  if (bodyEl) bodyEl.hidden = false;
  if (subEl) {
    subEl.textContent = `${rangeMap[data.range] || data.range} | ${scopeLabel} | 来源: ${sourceMap[data.source] || data.source}${data.cached ? ' (缓存)' : ''} | 更新于 ${fmtTime(data.fetchedAt)}`;
  }
  if (mixedWarnEl) {
    if (data.diagnostics?.mixedTrafficWarning) {
      if (mixedWarnTextEl) mixedWarnTextEl.textContent = data.diagnostics.mixedTrafficWarning;
      if (mixedEnvEl) mixedEnvEl.textContent = envSnippet;
      mixedWarnEl.hidden = false;
    } else {
      mixedWarnEl.hidden = true;
    }
  }
  if (fbEl) {
    if (data.diagnostics?.fallbackNote) {
      fbEl.textContent = data.diagnostics.fallbackNote;
      fbEl.hidden = false;
    } else {
      fbEl.hidden = true;
    }
  }

  const s = data.summary || {};
  const setKpi = (id, text) => {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  };
  setKpi('agymon-kpi-tokens', fmtCompactTokens(s.totalTokens));
  setKpi('agymon-kpi-cache', s.cacheHitPct !== null && s.cacheHitPct !== undefined ? `${s.cacheHitPct.toFixed(1)}%` : '-');
  setKpi('agymon-kpi-cost', fmtUsd(s.costUsd));
  setKpi('agymon-kpi-tps', s.avgTps !== null && s.avgTps !== undefined ? `${s.avgTps.toFixed(1)} tok/s` : '-');
  setKpi('agymon-kpi-ttft', s.avgTtftSec !== null && s.avgTtftSec !== undefined ? `${s.avgTtftSec.toFixed(2)} s` : '-');
  setKpi('agymon-kpi-calls', `${s.calls || 0} / ${s.sessions || 0}`);

  const pal = getStatsPalette();
  const commonAxis = {
    axisLine: { lineStyle: { color: pal.border } },
    axisLabel: { color: pal.muted, fontSize: 11 },
    splitLine: { lineStyle: { color: pal.split } },
  };

  const trend = Array.isArray(data.trend) ? data.trend : [];
  const cTrend = ensureStatsChart('agymonTrend', 'chart-agymon-trend');
  if (cTrend) {
    cTrend.setOption({
      animationDuration: 260,
      tooltip: { trigger: 'axis', backgroundColor: pal.surface, borderColor: pal.border, textStyle: { color: pal.text, fontSize: 12 } },
      legend: { top: 0, textStyle: { color: pal.muted, fontSize: 12 } },
      grid: { left: 56, right: 56, top: 34, bottom: 28 },
      xAxis: { type: 'category', data: trend.map((p) => p.label), ...commonAxis },
      yAxis: [
        { type: 'value', name: 'Token', nameTextStyle: { color: pal.muted }, ...commonAxis },
        { type: 'value', name: 'USD', nameTextStyle: { color: pal.muted }, ...commonAxis, splitLine: { show: false } },
      ],
      series: [
        { name: '总 Token', type: 'bar', itemStyle: { color: pal.accent }, data: trend.map((p) => p.totalTokens || 0) },
        { name: '等值成本 ($)', type: 'line', yAxisIndex: 1, smooth: 0.25, showSymbol: false, lineStyle: { width: 2, color: pal.amber }, itemStyle: { color: pal.amber }, data: trend.map((p) => p.costUsd || 0) },
      ],
    }, true);
  }

  const models = Array.isArray(data.models) ? data.models : [];
  const topModels = models.slice(0, 8).reverse();
  const cModels = ensureStatsChart('agymonModels', 'chart-agymon-models');
  if (cModels) {
    cModels.setOption({
      animationDuration: 260,
      tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' }, backgroundColor: pal.surface, borderColor: pal.border, textStyle: { color: pal.text, fontSize: 12 } },
      legend: { top: 0, textStyle: { color: pal.muted, fontSize: 12 } },
      grid: { left: 112, right: 20, top: 34, bottom: 24 },
      xAxis: { type: 'value', ...commonAxis },
      yAxis: { type: 'category', data: topModels.map((m) => m.shortName || m.label), ...commonAxis },
      series: [
        { name: '输入', type: 'bar', stack: 'tok', itemStyle: { color: pal.blue }, data: topModels.map((m) => m.inputTokens || 0) },
        { name: '缓存读取', type: 'bar', stack: 'tok', itemStyle: { color: pal.accent }, data: topModels.map((m) => m.cacheReadTokens || 0) },
        { name: '思考', type: 'bar', stack: 'tok', itemStyle: { color: pal.violet }, data: topModels.map((m) => m.thinkingTokens || 0) },
        { name: '输出', type: 'bar', stack: 'tok', itemStyle: { color: pal.amber }, data: topModels.map((m) => m.responseTokens || 0) },
      ],
    }, true);
  }

  const mBody = document.querySelector('#agy-mon-models-table tbody');
  if (mBody) {
    mBody.innerHTML = '';
    if (models.length === 0) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 6;
      td.style.padding = '12px 4px';
      td.style.color = 'var(--muted)';
      td.textContent = '当前时间范围内暂无模型记录';
      tr.appendChild(td);
      mBody.appendChild(tr);
    } else {
      models.forEach((m) => {
        const tr = document.createElement('tr');
        appendTextCell(tr, m.shortName || m.label);
        appendTextCell(tr, String(m.calls || 0), 'right');
        appendTextCell(tr, fmtCompactTokens(m.totalTokens), 'right');
        appendTextCell(tr, m.cacheHitPct !== null && m.cacheHitPct !== undefined ? `${m.cacheHitPct.toFixed(1)}%` : '-', 'right');
        const speedText = `${m.avgTps !== null && m.avgTps !== undefined ? m.avgTps.toFixed(1) : '-'} / ${m.avgTtftSec !== null && m.avgTtftSec !== undefined ? `${m.avgTtftSec.toFixed(2)}s` : '-'}`;
        appendTextCell(tr, speedText, 'right', true);
        appendTextCell(tr, fmtUsd(m.costUsd), 'right');
        mBody.appendChild(tr);
      });
    }
  }

  const sessions = Array.isArray(data.sessions) ? data.sessions : [];
  const sBody = document.querySelector('#agy-mon-sessions-table tbody');
  if (sBody) {
    sBody.innerHTML = '';
    if (sessions.length === 0) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 6;
      td.style.padding = '12px 4px';
      td.style.color = 'var(--muted)';
      td.textContent = '当前时间范围内暂无会话记录';
      tr.appendChild(td);
      sBody.appendChild(tr);
    } else {
      sessions.forEach((sess) => {
        const tr = document.createElement('tr');
        let label = sess.title || sess.shortId || sess.cascadeId;
        if (sess.wechatChatName) {
          const prefix = sess.isWorkbench ? '[工作台] ' : sess.wechatChatType === 'group' ? '[群] ' : '[私] ';
          label = `${prefix}${sess.wechatChatName}`;
        }
        appendTextCell(tr, label);
        appendTextCell(tr, sess.primaryModel || '--', 'left', true);
        appendTextCell(tr, String(sess.stepCount || 0), 'right');
        appendTextCell(tr, fmtCompactTokens(sess.totalTokens), 'right');
        appendTextCell(tr, sess.cacheHitPct !== null && sess.cacheHitPct !== undefined ? `${sess.cacheHitPct.toFixed(1)}%` : '-', 'right');
        appendTextCell(tr, fmtUsd(sess.costUsd), 'right');
        sBody.appendChild(tr);
      });
    }
  }
}

window.refreshAgyMonitorPanel = async function (force = false, resizeAfter = false) {
  try {
    const res = await fetch(
      `/api/metrics/agy-monitor?range=${encodeURIComponent(currentAgyMonRange)}${force ? '&force=1' : ''}`,
      { cache: 'no-store' },
    );
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || '加载 AGY 遥测失败');
    lastAgyMonData = data;
    renderAgyMonitorPanel(data);
    if (resizeAfter) {
      requestAnimationFrame(() => {
        try { statsCharts.agymonTrend?.resize(); } catch {}
        try { statsCharts.agymonModels?.resize(); } catch {}
      });
    }
  } catch (err) {
    renderAgyMonitorPanel({
      enabled: true,
      available: false,
      source: 'none',
      range: currentAgyMonRange,
      diagnostics: { error: err.message || String(err), recommendedExtraScanDirsJson: '[]' },
    });
  }
};

document.querySelectorAll('[data-agymon-range]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const r = btn.getAttribute('data-agymon-range') || '7d';
    currentAgyMonRange = r;
    document.querySelectorAll('[data-agymon-range]').forEach((b) => {
      b.classList.toggle('primary', b.getAttribute('data-agymon-range') === r);
    });
    void window.refreshAgyMonitorPanel(false, true);
  });
});

document.getElementById('btn-agymon-refresh')?.addEventListener('click', () => {
  void window.refreshAgyMonitorPanel(true, true);
});

document.getElementById('btn-um-test')?.addEventListener('click', async () => {
  const out = document.getElementById('um-test-result');
  if (out) {
    out.style.display = 'block';
    out.textContent = '正在探测 AGY 用量监控连接...';
  }
  try {
    const res = await fetch('/api/metrics/agy-monitor/test', { method: 'POST', cache: 'no-store' });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || '探测失败');
    const envPreviewEl = document.getElementById('um-isolated-env-preview');
    if (envPreviewEl && data.recommendedIsolatedEnvText) {
      envPreviewEl.textContent = data.recommendedIsolatedEnvText;
    }
    if (out) {
      out.style.display = 'block';
      if (data.available) {
        const srcText = data.source === 'standalone' ? 'Standalone HTTP' : 'CLI 离线扫描';
        const warnSuffix = data.mixedTrafficWarning ? ` | 警告: ${data.mixedTrafficWarning}` : '';
        out.textContent = `连接成功 | 来源: ${srcText} | 耗时: ${data.latencyMs}ms | 近 7 天调用: ${data.calls} 次 / 会话: ${data.sessions} 个${data.fallbackNote ? ` (${data.fallbackNote})` : ''}${warnSuffix}`;
      } else {
        out.textContent = `未连接: ${data.error || '无可用数据源'}`;
      }
    }
  } catch (err) {
    if (out) {
      out.style.display = 'block';
      out.textContent = `探测出错: ${err.message || err}`;
    }
  }
});

window.refreshStatsTab = async function (resizeAfter = false) {
  try {
    const res = await fetch(`/api/metrics/timeseries?range=${encodeURIComponent(currentStatsRange)}`, { cache: 'no-store' });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || '加载统计数据失败');
    lastStatsData = data;
    renderStatsCharts(data);
    if (resizeAfter) {
      requestAnimationFrame(() => {
        Object.values(statsCharts).forEach((c) => { try { c?.resize(); } catch {} });
      });
    }
  } catch (err) {
    toast('加载统计失败: ' + (err.message || err));
  }
  void window.refreshAgyMonitorPanel(false, resizeAfter);
};

document.querySelectorAll('[data-stats-range]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const r = btn.getAttribute('data-stats-range') || '4h';
    currentStatsRange = r;
    document.querySelectorAll('[data-stats-range]').forEach((b) => {
      b.classList.toggle('primary', b.getAttribute('data-stats-range') === r);
    });
    void window.refreshStatsTab(true);
  });
});

document.getElementById('btn-stats-refresh')?.addEventListener('click', () => {
  void window.refreshStatsTab(true);
});

window.addEventListener('resize', () => {
  if (document.getElementById('tab-stats')?.classList.contains('active')) {
    Object.values(statsCharts).forEach((c) => { try { c?.resize(); } catch {} });
  }
});

// 监听 meta color-scheme 变化自动重绘 ECharts 深浅主题
const metaSchemeEl = document.querySelector('meta[name="color-scheme"]');
if (metaSchemeEl && typeof MutationObserver !== 'undefined') {
  new MutationObserver(() => {
    if (document.getElementById('tab-stats')?.classList.contains('active')) {
      if (lastStatsData) renderStatsCharts(lastStatsData);
      if (lastAgyMonData) renderAgyMonitorPanel(lastAgyMonData);
    }
  }).observe(metaSchemeEl, { attributes: true, attributeFilter: ['content'] });
}

// --- 表情包库管理 ---
let stickerItems = [];

function populateStickerTestChats() {
  const sel = document.getElementById('stk-test-chat');
  if (!sel) return;
  const chats = (currentSettings?.watchChats || []).filter((c) => c.enabled !== false);
  const prev = sel.value;
  sel.textContent = '';
  for (const c of chats) {
    const opt = document.createElement('option');
    opt.value = c.chatId;
    opt.textContent = `${formatDisplayName(c.name, c.chatId)} (${c.type === 'group' ? '群聊' : '私聊'})`;
    sel.appendChild(opt);
  }
  if (prev && chats.some((c) => c.chatId === prev)) sel.value = prev;
}

function renderStickersGrid() {
  const grid = document.getElementById('stk-grid');
  if (!grid) return;
  grid.textContent = '';
  if (!stickerItems.length) {
    const empty = document.createElement('div');
    empty.className = 'subtext';
    empty.textContent = '表情包库为空：可点击「同步微信收藏」或上传本地图片/GIF 入库。';
    grid.appendChild(empty);
    return;
  }
  for (const item of stickerItems) {
    const card = document.createElement('div');
    card.className = 'quota-box';
    card.style.display = 'flex';
    card.style.flexDirection = 'column';
    card.style.gap = '8px';

    const top = document.createElement('div');
    top.style.display = 'flex';
    top.style.gap = '10px';
    top.style.alignItems = 'center';

    const imgWrap = document.createElement('div');
    imgWrap.style.cssText = 'width:56px;height:56px;border-radius:8px;overflow:hidden;border:1px solid var(--border);flex-shrink:0;background:var(--panel-2);display:flex;align-items:center;justify-content:center;';
    if (item.previewFile) {
      const img = document.createElement('img');
      img.src = `/api/stickers/${encodeURIComponent(item.id)}/preview`;
      img.alt = item.description || '';
      img.style.cssText = 'width:100%;height:100%;object-fit:contain;';
      imgWrap.appendChild(img);
    } else {
      const ph = document.createElement('span');
      ph.className = 'subtext';
      ph.textContent = '无预览';
      imgWrap.appendChild(ph);
    }

    const meta = document.createElement('div');
    meta.style.minWidth = '0';
    meta.style.flex = '1';
    const title = document.createElement('div');
    title.style.cssText = 'font-size:12px;font-weight:600;word-break:break-all;';
    title.textContent = `${item.source === 'uploaded' ? '上传' : '微信收藏'} | 已用 ${item.usedCount || 0} 次`;
    const idEl = document.createElement('div');
    idEl.className = 'subtext mono';
    idEl.style.cssText = 'font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
    idEl.textContent = item.id;
    meta.append(title, idEl);
    top.append(imgWrap, meta);

    const descInput = document.createElement('input');
    descInput.type = 'text';
    descInput.value = item.description || '';
    descInput.placeholder = '表情包描述';

    const moodInput = document.createElement('input');
    moodInput.type = 'text';
    moodInput.value = item.mood || '';
    moodInput.placeholder = '情绪（如 开心/吃瓜/无语）';

    const tagsInput = document.createElement('input');
    tagsInput.type = 'text';
    tagsInput.value = (item.tags || []).join(', ');
    tagsInput.placeholder = '标签，逗号分隔';

    const enableLabel = document.createElement('label');
    enableLabel.className = 'check-row';
    enableLabel.style.minHeight = '28px';
    const enableCb = document.createElement('input');
    enableCb.type = 'checkbox';
    enableCb.checked = item.enabled !== false;
    const enableTxt = document.createElement('span');
    enableTxt.textContent = '启用给模型使用';
    enableLabel.append(enableCb, enableTxt);

    const btnRow = document.createElement('div');
    btnRow.style.cssText = 'display:flex;gap:6px;flex-wrap:wrap;';

    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'compact primary';
    saveBtn.textContent = '保存';
    saveBtn.addEventListener('click', async () => {
      try {
        const res = await fetch(`/api/stickers/${encodeURIComponent(item.id)}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            description: descInput.value.trim(),
            mood: moodInput.value.trim(),
            tags: tagsInput.value,
            enabled: enableCb.checked,
          }),
        });
        const data = await res.json();
        if (!data.ok) throw new Error(data.error);
        stickerItems = data.items || [];
        renderStickersGrid();
        toast('已保存表情包标签');
      } catch (err) {
        toast('保存失败: ' + err.message);
      }
    });

    const testBtn = document.createElement('button');
    testBtn.type = 'button';
    testBtn.className = 'compact';
    testBtn.textContent = '测试发送';
    testBtn.addEventListener('click', async () => {
      const chatId = document.getElementById('stk-test-chat')?.value || '';
      if (!chatId) { toast('请先选择目标会话'); return; }
      try {
        const res = await fetch(`/api/stickers/${encodeURIComponent(item.id)}/test-send`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chatId }),
        });
        const data = await res.json();
        if (!data.ok) throw new Error(data.error);
        stickerItems = data.items || [];
        renderStickersGrid();
        toast('测试表情包已发送');
      } catch (err) {
        toast('发送失败: ' + err.message);
      }
    });

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'compact danger';
    delBtn.textContent = '删除';
    delBtn.addEventListener('click', async () => {
      if (!window.confirm('确认从本地表情包库删除此条目？')) return;
      try {
        const res = await fetch(`/api/stickers/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
        const data = await res.json();
        if (!data.ok) throw new Error(data.error);
        stickerItems = data.items || [];
        renderStickersGrid();
        toast('已删除表情包');
      } catch (err) {
        toast('删除失败: ' + err.message);
      }
    });

    btnRow.append(saveBtn, testBtn, delBtn);
    card.append(top, descInput, moodInput, tagsInput, enableLabel, btnRow);
    grid.appendChild(card);
  }
}

window.loadStickers = async function () {
  populateStickerTestChats();
  try {
    const res = await fetch('/api/stickers', { cache: 'no-store' });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || '读取失败');
    const cfg = data.settings || {};
    const elEn = document.getElementById('stk-enabled');
    const elAt = document.getElementById('stk-autotag');
    const elCd = document.getElementById('stk-cooldown');
    const elMx = document.getElementById('stk-max-reply');
    if (elEn) elEn.checked = cfg.enabled !== false;
    if (elAt) elAt.checked = cfg.autoTagOnImport !== false;
    if (elCd) elCd.value = String(cfg.cooldownSeconds ?? 60);
    if (elMx) elMx.value = String(cfg.maxPerReply ?? 1);
    stickerItems = data.items || [];
    renderStickersGrid();
  } catch (err) {
    toast('加载表情包库失败: ' + err.message);
  }
};

document.getElementById('btn-stk-save-cfg')?.addEventListener('click', async () => {
  try {
    const payload = {
      stickers: {
        enabled: Boolean(document.getElementById('stk-enabled')?.checked),
        autoTagOnImport: Boolean(document.getElementById('stk-autotag')?.checked),
        cooldownSeconds: Number(document.getElementById('stk-cooldown')?.value) || 0,
        maxPerReply: Number(document.getElementById('stk-max-reply')?.value) || 1,
      },
    };
    const res = await fetch('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error);
    currentSettings = data.settings;
    toast('表情包策略已保存并热重载');
  } catch (err) {
    toast('保存失败: ' + err.message);
  }
});

document.getElementById('btn-stk-sync')?.addEventListener('click', async (ev) => {
  const btn = ev.currentTarget;
  btn.disabled = true;
  try {
    const res = await fetch('/api/stickers/sync', { method: 'POST' });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error);
    stickerItems = data.items || [];
    renderStickersGrid();
    toast(`同步完成：微信共 ${data.totalWx} 个，新增 ${data.imported} 个，自动打标 ${data.tagged} 个`);
  } catch (err) {
    toast('同步失败: ' + err.message);
  } finally {
    btn.disabled = false;
  }
});

document.getElementById('btn-stk-upload')?.addEventListener('click', async (ev) => {
  const btn = ev.currentTarget;
  const fileInput = document.getElementById('stk-upload-file');
  const file = fileInput?.files?.[0];
  if (!file) { toast('请先选择一张本地图片或 GIF'); return; }
  btn.disabled = true;
  try {
    const dataBase64 = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.addEventListener('load', () => resolve(String(reader.result || '')));
      reader.addEventListener('error', () => reject(new Error('读取文件失败')));
      reader.readAsDataURL(file);
    });
    const res = await fetch('/api/stickers/upload', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        filename: file.name,
        mimeType: file.type,
        dataBase64,
        description: document.getElementById('stk-upload-desc')?.value || '',
        tags: document.getElementById('stk-upload-tags')?.value || '',
      }),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error);
    stickerItems = data.items || [];
    renderStickersGrid();
    fileInput.value = '';
    document.getElementById('stk-upload-desc').value = '';
    document.getElementById('stk-upload-tags').value = '';
    toast('上传并入库成功');
  } catch (err) {
    toast('上传失败: ' + err.message);
  } finally {
    btn.disabled = false;
  }
});

// --- 微信语音条回复配置与测试 ---
window.populateVoiceTestChats = function () {
  const sel = document.getElementById('vr-test-chat');
  if (!sel) return;
  const chats = (currentSettings?.watchChats || []).filter((c) => c.enabled !== false);
  const prev = sel.value;
  sel.textContent = '';
  for (const c of chats) {
    const opt = document.createElement('option');
    opt.value = c.chatId;
    opt.textContent = `${formatDisplayName(c.name, c.chatId)} (${c.type === 'group' ? '群聊' : '私聊'})`;
    sel.appendChild(opt);
  }
  if (prev && chats.some((c) => c.chatId === prev)) sel.value = prev;
};

window.syncVoiceProviderUi = function () {
  const sel = document.getElementById('vr-provider');
  const prov = sel?.value === 'gemini_tts' ? 'gemini_tts' : 'gemini_live';
  document.querySelectorAll('.voice-engine-option[data-vr-provider]').forEach((btn) => {
    const isSel = btn.getAttribute('data-vr-provider') === prov;
    btn.setAttribute('aria-checked', isSel ? 'true' : 'false');
    btn.tabIndex = isSel ? 0 : -1;
  });
  const livePane = document.getElementById('vr-pane-live');
  const ttsPane = document.getElementById('vr-pane-tts');
  if (livePane) livePane.hidden = prov !== 'gemini_live';
  if (ttsPane) ttsPane.hidden = prov !== 'gemini_tts';
  const testLiveBtn = document.getElementById('btn-test-live');
  if (testLiveBtn) testLiveBtn.hidden = prov !== 'gemini_live';
};

document.querySelectorAll('.voice-engine-option[data-vr-provider]').forEach((btn, idx, list) => {
  const pick = (val) => {
    const sel = document.getElementById('vr-provider');
    if (!sel) return;
    if (sel.value !== val) {
      sel.value = val;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    } else {
      window.syncVoiceProviderUi();
    }
  };
  btn.addEventListener('click', () => {
    pick(btn.getAttribute('data-vr-provider') || 'gemini_live');
  });
  btn.addEventListener('keydown', (ev) => {
    if (ev.key === 'ArrowRight' || ev.key === 'ArrowDown') {
      ev.preventDefault();
      const next = list[(idx + 1) % list.length];
      pick(next.getAttribute('data-vr-provider') || 'gemini_live');
      next.focus();
    } else if (ev.key === 'ArrowLeft' || ev.key === 'ArrowUp') {
      ev.preventDefault();
      const prev = list[(idx - 1 + list.length) % list.length];
      pick(prev.getAttribute('data-vr-provider') || 'gemini_live');
      prev.focus();
    }
  });
});

document.getElementById('vr-provider')?.addEventListener('change', () => {
  window.syncVoiceProviderUi();
});

window.syncVoiceReplyForm = function () {
  const vr = currentSettings?.voiceReply || {};
  const setChecked = (id, v) => { const el = document.getElementById(id); if (el) el.checked = Boolean(v); };
  const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = String(v); };
  setChecked('vr-enabled', vr.enabled === true);
  setChecked('vr-send-transcript', vr.sendTranscriptText === true);
  setVal('vr-provider', vr.provider === 'gemini_tts' ? 'gemini_tts' : 'gemini_live');
  setVal('vr-tts-model', vr.ttsModel === 'gemini-3.8-flash-tts' ? 'gemini-3.8-flash-tts' : 'gemini-3.8-flash-lite-tts');
  setVal('vr-tts-voice', vr.ttsVoice || 'Kore');
  setVal('vr-tts-style', vr.ttsStyle ?? '自然亲切、轻松活泼的中文女声，语速适中');
  setVal('vr-max-chars', vr.maxChars ?? 180);
  setVal('vr-keepalive', vr.keepAliveMinutes ?? 30);

  window.populateVoiceTestChats();
  window.syncVoiceProviderUi();
};

document.getElementById('btn-vr-save')?.addEventListener('click', async () => {
  try {
    const payload = {
      voiceReply: {
        enabled: Boolean(document.getElementById('vr-enabled')?.checked),
        sendTranscriptText: Boolean(document.getElementById('vr-send-transcript')?.checked),
        provider: document.getElementById('vr-provider')?.value || 'gemini_live',
        ttsModel: document.getElementById('vr-tts-model')?.value || 'gemini-3.8-flash-lite-tts',
        ttsVoice: (document.getElementById('vr-tts-voice')?.value || 'Kore').trim(),
        ttsStyle: (document.getElementById('vr-tts-style')?.value || '').trim(),
        maxChars: Number(document.getElementById('vr-max-chars')?.value) || 180,
        keepAliveMinutes: Number(document.getElementById('vr-keepalive')?.value) || 30,
      },
    };
    const res = await fetch('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error);
    currentSettings = data.settings;
    toast('语音回复配置已保存并热重载');
  } catch (err) {
    toast('保存失败: ' + err.message);
  }
});

document.getElementById('btn-vr-test-send')?.addEventListener('click', async (ev) => {
  const btn = ev.currentTarget;
  const chatId = document.getElementById('vr-test-chat')?.value || '';
  const text = (document.getElementById('vr-test-text')?.value || '').trim();
  if (!chatId || !text) {
    toast('请选择目标会话并输入测试文本');
    return;
  }
  btn.disabled = true;
  try {
    const res = await fetch('/api/voice/test-send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chatId, text }),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error);
    toast(`语音测试已发送 (${data.provider}, ${data.durationMs}ms, ${Math.round(data.bytes / 1024)}KB)`);
  } catch (err) {
    toast('发送失败: ' + err.message);
  } finally {
    btn.disabled = false;
  }
});

// --- 统一设置中心：脏状态保存栏、滑块同步、搜索与子弹窗切换 ---
let settingsDirty = false;

window.syncSettingsSaveBarVisibility = function() {
  const bar = document.getElementById('settings-save-bar');
  if (!bar) return;
  const activeSec = document.querySelector('#tab-settings .anchor-section:not([hidden])');
  const isStandalone = activeSec?.getAttribute('data-standalone-settings') === 'true';
  bar.classList.toggle('is-dirty', Boolean(settingsDirty && !isStandalone));
};

window.setSettingsDirty = function(dirty) {
  settingsDirty = Boolean(dirty);
  window.syncSettingsSaveBarVisibility();
};

window.syncAllRangeSliders = function() {
  document.querySelectorAll('input[type="range"][data-range-for]').forEach((slider) => {
    const targetId = slider.getAttribute('data-range-for');
    if (!targetId) return;
    const numEl = document.getElementById(targetId);
    const pctEl = document.querySelector(`[data-pct-for="${targetId}"]`);
    if (!numEl) return;
    const v = Number(numEl.value);
    if (Number.isFinite(v)) {
      const clamped = Math.max(Number(slider.min || 0), Math.min(Number(slider.max || 1), v));
      slider.value = String(clamped);
      if (pctEl) pctEl.textContent = `${Math.round(clamped * 100)}%`;
    }
  });
};

document.querySelectorAll('input[type="range"][data-range-for]').forEach((slider) => {
  const targetId = slider.getAttribute('data-range-for');
  if (!targetId) return;
  const numEl = document.getElementById(targetId);
  const pctEl = document.querySelector(`[data-pct-for="${targetId}"]`);
  slider.addEventListener('input', () => {
    if (numEl) {
      numEl.value = slider.value;
      numEl.dispatchEvent(new Event('input', { bubbles: true }));
    }
    if (pctEl) pctEl.textContent = `${Math.round(Number(slider.value) * 100)}%`;
  });
  numEl?.addEventListener('input', () => {
    const v = Number(numEl.value);
    if (Number.isFinite(v)) {
      const clamped = Math.max(Number(slider.min || 0), Math.min(Number(slider.max || 1), v));
      slider.value = String(clamped);
      if (pctEl) pctEl.textContent = `${Math.round(clamped * 100)}%`;
    }
  });
});

(function bindSettingsDirtyTracking() {
  const root = document.getElementById('tab-settings');
  if (!root) return;
  const ignoredIds = new Set([
    'settings-search-input',
    'th-member-search',
    'th-member-only-custom',
    'th-member-group-select',
    'th-member-manual-id',
    'th-member-manual-name',
    'th-chat-select',
    'vr-test-chat',
    'vr-test-text',
    'stk-test-chat',
  ]);
  const onEdit = (ev) => {
    const el = ev.target instanceof Element ? ev.target : null;
    if (!el) return;
    if (el.id && ignoredIds.has(el.id)) return;
    if (el.closest('[data-standalone-settings="true"]')) return;
    if (!el.matches('input, select, textarea')) return;
    window.setSettingsDirty(true);
  };
  root.addEventListener('input', onEdit);
  root.addEventListener('change', onEdit);
})();

document.getElementById('btn-settings-save-dirty')?.addEventListener('click', () => {
  void window.saveVisualSettings('设置已保存并热重载');
});

document.getElementById('btn-settings-discard')?.addEventListener('click', () => {
  if (!currentSettings) return;
  syncDecisionFormFromSettings(currentSettings);
  window.setSettingsDirty(false);
  toast('已撤销未保存的更改');
});

document.getElementById('btn-th-chat-clear')?.addEventListener('click', () => {
  window.setSettingsDirty(true);
});

// 统一设置侧边栏搜索过滤
document.getElementById('settings-search-input')?.addEventListener('input', (ev) => {
  const q = String(ev.target?.value || '').trim().toLowerCase();
  const nav = document.querySelector('#tab-settings .anchor-nav');
  if (!nav) return;
  const groupHasVisible = new Map();
  nav.querySelectorAll('.anchor-link[data-anchor-target]').forEach((btn) => {
    const targetId = btn.getAttribute('data-anchor-target');
    const group = btn.getAttribute('data-nav-group') || '';
    const secEl = targetId ? document.getElementById(targetId) : null;
    const text = (btn.textContent || '') + ' ' + (secEl?.textContent || '');
    const match = !q || text.toLowerCase().includes(q);
    btn.hidden = !match;
    if (match && group) groupHasVisible.set(group, true);
  });
  nav.querySelectorAll('.anchor-group-label[data-nav-group]').forEach((lbl) => {
    const group = lbl.getAttribute('data-nav-group') || '';
    lbl.hidden = Boolean(q && !groupHasVisible.get(group));
  });
});

// 会话与成员微调分段切换
window.switchThresholdSubtab = function(tabName) {
  const target = tabName === 'members' ? 'members' : 'chats';
  document.querySelectorAll('#sec-th-members [data-th-subtab]').forEach((btn) => {
    const isSel = btn.getAttribute('data-th-subtab') === target;
    btn.classList.toggle('active', isSel);
    btn.setAttribute('aria-selected', isSel ? 'true' : 'false');
  });
  document.querySelectorAll('#sec-th-members [data-th-subpane]').forEach((pane) => {
    pane.hidden = pane.getAttribute('data-th-subpane') !== target;
  });
  if (target === 'members' && typeof window.loadThresholdMembers === 'function') {
    void window.loadThresholdMembers(false);
  }
};
document.querySelectorAll('#sec-th-members [data-th-subtab]').forEach((btn) => {
  btn.addEventListener('click', () => window.switchThresholdSubtab(btn.getAttribute('data-th-subtab')));
});

// 工作台设置弹窗内部 3 分段 Tab 切换
document.querySelectorAll('#wb-settings-dialog [data-wb-cfg-tab]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const target = btn.getAttribute('data-wb-cfg-tab');
    document.querySelectorAll('#wb-settings-dialog [data-wb-cfg-tab]').forEach((b) => {
      const isSel = b.getAttribute('data-wb-cfg-tab') === target;
      b.classList.toggle('active', isSel);
      b.setAttribute('aria-selected', isSel ? 'true' : 'false');
    });
    document.querySelectorAll('#wb-settings-dialog [data-wb-cfg-pane]').forEach((pane) => {
      pane.classList.toggle('active', pane.getAttribute('data-wb-cfg-pane') === target);
    });
  });
});

window.syncAllEffortPickers();
bootstrap();

