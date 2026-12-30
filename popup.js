// Lógica de interfaz de Reverb Studio (popup)
(function () {
  'use strict';

  const { PRESETS, DEFAULT_PARAMS, sanitizeParams } = globalThis.REVERB_CONFIG;

  const powerBtn = document.getElementById('powerBtn');
  const domainPill = document.getElementById('domainPill');
  const alertBanner = document.getElementById('alertBanner');
  const statusText = document.getElementById('statusText');
  const bypassBtn = document.getElementById('bypassBtn');
  const presetsGrid = document.getElementById('presetsGrid');
  const customTag = document.getElementById('customTag');
  const activeTabsInfo = document.getElementById('activeTabsInfo');
  const stopAllBtn = document.getElementById('stopAllBtn');
  const resetBtn = document.getElementById('resetBtn');
  const canvas = document.getElementById('visualizer');
  const ctx = canvas.getContext('2d');

  const sliders = {
    mix: { input: document.getElementById('mixSlider'), out: document.getElementById('mixValue'), fmt: (v) => `${v}%` },
    decay: { input: document.getElementById('decaySlider'), out: document.getElementById('decayValue'), fmt: (v) => `${Number(v).toFixed(1)} s` },
    tone: { input: document.getElementById('toneSlider'), out: document.getElementById('toneValue'), fmt: (v) => `${v}%` },
    preDelay: { input: document.getElementById('preDelaySlider'), out: document.getElementById('preDelayValue'), fmt: (v) => `${v} ms` },
    gain: { input: document.getElementById('gainSlider'), out: document.getElementById('gainValue'), fmt: (v) => `${v}%` }
  };

  let currentTab = null;
  let state = {
    active: false,
    restricted: false,
    domain: '',
    activeTabsCount: 0,
    params: sanitizeParams(DEFAULT_PARAMS)
  };

  // Visualizador interpolado a 60 FPS
  const BAR_COUNT = 24;
  let targetBars = new Array(BAR_COUNT).fill(0);
  let displayBars = new Array(BAR_COUNT).fill(0);
  let vizPort = null;
  let rafId = null;
  let lastSendTs = 0;
  let pendingSendTimer = null;

  function sendToBackground(payload) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage({ ...payload, target: 'background' }, (res) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message });
          return;
        }
        resolve(res || { ok: false, error: 'Sin respuesta del servicio de fondo.' });
      });
    });
  }

  function showAlert(message) {
    if (!message) {
      alertBanner.hidden = true;
      alertBanner.textContent = '';
      return;
    }
    alertBanner.textContent = message;
    alertBanner.hidden = false;
  }

  function buildPresetButtons() {
    presetsGrid.innerHTML = '';
    for (const preset of PRESETS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'preset-btn';
      btn.dataset.preset = preset.id;
      btn.textContent = preset.name;
      btn.title = `Aplicar preset ${preset.name}`;
      btn.addEventListener('click', () => applyPreset(preset));
      presetsGrid.appendChild(btn);
    }
  }

  function updateSliderTrack(input) {
    const min = Number(input.min);
    const max = Number(input.max);
    const val = Number(input.value);
    const pct = max > min ? ((val - min) / (max - min)) * 100 : 0;
    input.style.setProperty('--pct', `${pct}%`);
  }

  function renderControls() {
    const p = state.params;

    for (const [key, entry] of Object.entries(sliders)) {
      entry.input.value = String(p[key]);
      entry.out.textContent = entry.fmt(p[key]);
      updateSliderTrack(entry.input);
    }

    const buttons = presetsGrid.querySelectorAll('.preset-btn');
    for (const btn of buttons) {
      btn.classList.toggle('active', btn.dataset.preset === p.preset);
    }
    customTag.hidden = p.preset !== 'custom';
  }

  function renderState() {
    document.body.classList.toggle('state-on', state.active);
    document.body.classList.toggle('state-off', !state.active);
    document.body.classList.toggle('state-bypass', state.active && state.params.bypass);

    powerBtn.setAttribute('aria-pressed', String(state.active));
    powerBtn.disabled = state.restricted;

    domainPill.textContent = state.domain || (state.restricted ? 'Página interna' : 'Sin dominio');
    domainPill.title = state.domain || '';

    if (state.active) {
      statusText.textContent = state.params.bypass ? 'Solo seco' : 'Activo';
      bypassBtn.disabled = false;
      bypassBtn.classList.toggle('active', state.params.bypass);
      bypassBtn.textContent = state.params.bypass ? 'Con reverb' : 'Solo seco';
    } else {
      statusText.textContent = state.restricted ? 'No disponible' : 'Inactivo';
      bypassBtn.disabled = true;
      bypassBtn.classList.remove('active');
      bypassBtn.textContent = 'Solo seco';
    }

    if (state.activeTabsCount > 0) {
      const label = state.activeTabsCount === 1
        ? '1 pestaña activa'
        : `${state.activeTabsCount} pestañas activas`;
      activeTabsInfo.textContent = label;
      activeTabsInfo.classList.add('has-active');
      stopAllBtn.hidden = false;
    } else {
      activeTabsInfo.innerHTML = 'Atajo: <kbd>Alt+Shift+R</kbd>';
      activeTabsInfo.classList.remove('has-active');
      stopAllBtn.hidden = true;
    }

    renderControls();
    syncVisualizerConnection();
  }

  // --- Envío de parámetros (con throttle suave de ~40ms) ---

  function flushParamsUpdate() {
    if (pendingSendTimer) {
      clearTimeout(pendingSendTimer);
      pendingSendTimer = null;
    }
    lastSendTs = Date.now();
    if (!currentTab) return;

    sendToBackground({
      type: 'UPDATE_PARAMS',
      tabId: currentTab.id,
      domain: state.domain,
      params: state.params
    }).then((res) => {
      if (res && res.ok && typeof res.activeTabsCount === 'number') {
        state.activeTabsCount = res.activeTabsCount;
      }
    });
  }

  function scheduleParamsUpdate() {
    const now = Date.now();
    const elapsed = now - lastSendTs;
    if (elapsed >= 40) {
      flushParamsUpdate();
    } else if (!pendingSendTimer) {
      pendingSendTimer = setTimeout(flushParamsUpdate, 40 - elapsed);
    }
  }

  function applyPreset(preset) {
    state.params = sanitizeParams({
      preset: preset.id,
      mix: preset.mix,
      decay: preset.decay,
      tone: preset.tone,
      preDelay: preset.preDelay,
      gain: preset.gain,
      bypass: state.params.bypass
    });
    renderControls();
    flushParamsUpdate();
  }

  function handleSliderInput(key) {
    const entry = sliders[key];
    const num = Number(entry.input.value);
    const updated = { ...state.params, [key]: num, preset: 'custom' };
    state.params = sanitizeParams(updated);
    entry.out.textContent = entry.fmt(state.params[key]);
    updateSliderTrack(entry.input);

    // Actualizar resaltado de presets en vivo si coincide exactamente
    const buttons = presetsGrid.querySelectorAll('.preset-btn');
    for (const btn of buttons) {
      btn.classList.toggle('active', btn.dataset.preset === state.params.preset);
    }
    customTag.hidden = state.params.preset !== 'custom';

    scheduleParamsUpdate();
  }

  // --- Eventos principales ---

  async function togglePower() {
    if (!currentTab || state.restricted) return;
    showAlert('');
    powerBtn.disabled = true;

    if (state.active) {
      const res = await sendToBackground({
        type: 'STOP_TAB',
        tabId: currentTab.id
      });
      if (res && res.ok) {
        state.active = false;
        state.activeTabsCount = typeof res.activeTabsCount === 'number' ? res.activeTabsCount : Math.max(0, state.activeTabsCount - 1);
      } else {
        showAlert((res && res.error) || 'No se pudo detener el efecto.');
      }
    } else {
      const res = await sendToBackground({
        type: 'START_TAB',
        tabId: currentTab.id,
        url: currentTab.url,
        params: state.params
      });
      if (res && res.ok) {
        state.active = true;
        state.params = sanitizeParams(res.params);
        state.activeTabsCount = typeof res.activeTabsCount === 'number' ? res.activeTabsCount : 1;
      } else {
        showAlert((res && res.error) || 'No se pudo activar Reverb en esta pestaña.');
      }
    }

    powerBtn.disabled = state.restricted;
    renderState();
  }

  function toggleBypass() {
    if (!state.active) return;
    state.params = sanitizeParams({ ...state.params, bypass: !state.params.bypass });
    renderState();
    flushParamsUpdate();
  }

  async function handleReset() {
    showAlert('');
    if (!currentTab) return;
    const res = await sendToBackground({
      type: 'RESET_PARAMS',
      tabId: currentTab.id,
      domain: state.domain
    });
    if (res && res.ok) {
      state.params = sanitizeParams(res.params);
      renderState();
    }
  }

  async function handleStopAll() {
    showAlert('');
    const res = await sendToBackground({ type: 'STOP_ALL' });
    if (res && res.ok) {
      state.active = false;
      state.activeTabsCount = 0;
      renderState();
    }
  }

  // --- Visualizador de espectro ---

  function disconnectVisualizer() {
    if (vizPort) {
      try {
        vizPort.disconnect();
      } catch (_) {}
      vizPort = null;
    }
    targetBars.fill(0);
  }

  function syncVisualizerConnection() {
    if (!state.active || !currentTab) {
      disconnectVisualizer();
      return;
    }
    if (vizPort) return;

    try {
      vizPort = chrome.runtime.connect({ name: `visualizer:${currentTab.id}` });
      vizPort.onMessage.addListener((msg) => {
        if (!msg) return;
        if (msg.active && Array.isArray(msg.bars)) {
          for (let i = 0; i < BAR_COUNT; i++) {
            targetBars[i] = Number(msg.bars[i]) || 0;
          }
        } else {
          targetBars.fill(0);
        }
      });
      vizPort.onDisconnect.addListener(() => {
        void chrome.runtime.lastError;
        vizPort = null;
        targetBars.fill(0);
      });
    } catch (_) {
      vizPort = null;
    }
  }

  function drawVisualizer(ts) {
    const dpr = window.devicePixelRatio || 1;
    const width = canvas.clientWidth || 308;
    const height = canvas.clientHeight || 54;
    if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
    }

    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, width, height);

    const padX = 12;
    const gap = 4;
    const usableW = width - padX * 2;
    const barW = Math.max(3, (usableW - gap * (BAR_COUNT - 1)) / BAR_COUNT);
    const baselineY = height - 8;
    const maxBarH = height - 24;

    if (!state.active) {
      // Onda suave en reposo
      const phase = ts * 0.0018;
      ctx.beginPath();
      for (let i = 0; i < BAR_COUNT; i++) {
        const x = padX + i * (barW + gap) + barW / 2;
        const y = baselineY - 4 + Math.sin(phase + i * 0.45) * 2.1;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = 'rgba(100, 116, 139, 0.35)';
      ctx.lineWidth = 1.6;
      ctx.lineCap = 'round';
      ctx.stroke();
    } else {
      const grad = ctx.createLinearGradient(0, baselineY - maxBarH, 0, baselineY);
      if (state.params.bypass) {
        grad.addColorStop(0, '#cbd5e1');
        grad.addColorStop(1, '#475569');
      } else {
        grad.addColorStop(0, '#22d3ee');
        grad.addColorStop(0.65, '#818cf8');
        grad.addColorStop(1, 'rgba(99, 102, 241, 0.35)');
      }
      ctx.fillStyle = grad;

      for (let i = 0; i < BAR_COUNT; i++) {
        const target = targetBars[i];
        const prev = displayBars[i];
        const speed = target > prev ? 0.38 : 0.16;
        const next = prev + (target - prev) * speed;
        displayBars[i] = next;

        const barH = Math.max(2.5, next * maxBarH);
        const x = padX + i * (barW + gap);
        const y = baselineY - barH;
        const r = Math.min(barW / 2, barH / 2, 3);

        ctx.beginPath();
        ctx.roundRect(x, y, barW, barH, r);
        ctx.fill();
      }
    }

    ctx.restore();
    rafId = requestAnimationFrame(drawVisualizer);
  }

  // --- Inicialización ---

  async function init() {
    buildPresetButtons();

    powerBtn.addEventListener('click', togglePower);
    bypassBtn.addEventListener('click', toggleBypass);
    resetBtn.addEventListener('click', handleReset);
    stopAllBtn.addEventListener('click', handleStopAll);

    for (const key of Object.keys(sliders)) {
      sliders[key].input.addEventListener('input', () => handleSliderInput(key));
    }

    rafId = requestAnimationFrame(drawVisualizer);

    try {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      currentTab = tabs && tabs[0] ? tabs[0] : null;
    } catch (_) {
      currentTab = null;
    }

    if (!currentTab) {
      state.restricted = true;
      showAlert('No se pudo detectar la pestaña activa.');
      renderState();
      return;
    }

    const res = await sendToBackground({
      type: 'GET_TAB_STATE',
      tabId: currentTab.id,
      url: currentTab.url
    });

    if (res && res.ok) {
      state.active = Boolean(res.active);
      state.restricted = Boolean(res.restricted);
      state.domain = res.domain || '';
      state.activeTabsCount = Number(res.activeTabsCount) || 0;
      state.params = sanitizeParams(res.params);

      if (state.restricted) {
        showAlert('Chrome no permite procesar audio en páginas internas del navegador.');
      }
    } else {
      showAlert((res && res.error) || 'No se pudo cargar el estado de la extensión.');
    }

    renderState();
  }

  window.addEventListener('unload', () => {
    disconnectVisualizer();
    if (rafId) cancelAnimationFrame(rafId);
    if (pendingSendTimer) {
      clearTimeout(pendingSendTimer);
      pendingSendTimer = null;
    }
  });

  init();
})();
