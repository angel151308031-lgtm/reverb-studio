// Configuración compartida, presets y utilidades para Reverb Studio
(function (root) {
  'use strict';

  const PRESETS = [
    {
      id: 'room',
      name: 'Habitación',
      mix: 20,
      decay: 0.7,
      tone: 68,
      preDelay: 8,
      gain: 100
    },
    {
      id: 'studio',
      name: 'Estudio',
      mix: 28,
      decay: 1.3,
      tone: 68,
      preDelay: 15,
      gain: 100
    },
    {
      id: 'hall',
      name: 'Concierto',
      mix: 38,
      decay: 2.5,
      tone: 56,
      preDelay: 26,
      gain: 100
    },
    {
      id: 'cathedral',
      name: 'Catedral',
      mix: 48,
      decay: 4.4,
      tone: 46,
      preDelay: 40,
      gain: 100
    },
    {
      id: 'ethereal',
      name: 'Etéreo',
      mix: 58,
      decay: 4.0,
      tone: 38,
      preDelay: 24,
      gain: 100
    }
  ];

  const PRESET_IDS = new Set(PRESETS.map((p) => p.id));

  const DEFAULT_PARAMS = {
    preset: 'studio',
    mix: 28,
    decay: 1.3,
    tone: 68,
    preDelay: 15,
    gain: 100,
    bypass: false
  };

  function clamp(val, min, max) {
    const n = Number(val);
    if (!Number.isFinite(n)) return min;
    return Math.min(max, Math.max(min, n));
  }

  function sanitizeParams(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};

    const mix = Math.round(clamp(src.mix ?? DEFAULT_PARAMS.mix, 0, 100));
    const decay = Math.round(clamp(src.decay ?? DEFAULT_PARAMS.decay, 0.3, 8.0) * 10) / 10;
    const tone = Math.round(clamp(src.tone ?? DEFAULT_PARAMS.tone, 0, 100));
    const preDelay = Math.round(clamp(src.preDelay ?? DEFAULT_PARAMS.preDelay, 0, 120));
    const gain = Math.round(clamp(src.gain ?? DEFAULT_PARAMS.gain, 50, 150));
    const bypass = Boolean(src.bypass);

    let preset = 'custom';
    if (typeof src.preset === 'string' && PRESET_IDS.has(src.preset)) {
      const p = PRESETS.find((item) => item.id === src.preset);
      if (
        p &&
        p.mix === mix &&
        p.decay === decay &&
        p.tone === tone &&
        p.preDelay === preDelay &&
        p.gain === gain
      ) {
        preset = p.id;
      }
    } else {
      const match = PRESETS.find(
        (p) =>
          p.mix === mix &&
          p.decay === decay &&
          p.tone === tone &&
          p.preDelay === preDelay &&
          p.gain === gain
      );
      if (match) preset = match.id;
    }

    return { preset, mix, decay, tone, preDelay, gain, bypass };
  }

  function getPresetById(id) {
    return PRESETS.find((p) => p.id === id) || null;
  }

  function isRestrictedUrl(url) {
    if (!url || typeof url !== 'string') return true;
    const lower = url.toLowerCase();
    const blockedPrefixes = [
      'chrome://',
      'chrome-extension://',
      'edge://',
      'about:',
      'devtools://',
      'view-source:',
      'https://chrome.google.com/webstore',
      'https://chromewebstore.google.com'
    ];
    return blockedPrefixes.some((prefix) => lower.startsWith(prefix));
  }

  function extractDomain(url) {
    if (!url || typeof url !== 'string') return '';
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'file:') return 'Archivo local';
      return parsed.hostname || '';
    } catch (_) {
      return '';
    }
  }

  root.REVERB_CONFIG = {
    PRESETS,
    DEFAULT_PARAMS,
    clamp,
    sanitizeParams,
    getPresetById,
    isRestrictedUrl,
    extractDomain
  };
})(typeof globalThis !== 'undefined' ? globalThis : self);
