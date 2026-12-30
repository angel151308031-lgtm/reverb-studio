// Documento offscreen: captura el audio de pestañas vía getUserMedia y procesa el DSP
(function () {
  'use strict';

  const { sanitizeParams } = globalThis.REVERB_CONFIG;
  const { TabReverbSession } = globalThis.ReverbEngine;

  // tabId -> { session, stream, params, domain }
  const sessions = new Map();
  let audioContext = null;

  function ensureAudioContext() {
    if (!audioContext || audioContext.state === 'closed') {
      const AudioCtx = globalThis.AudioContext || globalThis.webkitAudioContext;
      audioContext = new AudioCtx({ latencyHint: 'interactive' });
    }
    return audioContext;
  }

  async function maybeCloseAudioContext() {
    if (sessions.size > 0 || !audioContext) return;
    const ctx = audioContext;
    audioContext = null;
    try {
      await ctx.close();
    } catch (_) {}
  }

  function destroySession(tabId) {
    const entry = sessions.get(tabId);
    if (!entry) return false;
    sessions.delete(tabId);
    try {
      entry.session.destroy();
    } catch (_) {}
    return true;
  }

  function listSessions() {
    const result = [];
    for (const [tabId, entry] of sessions.entries()) {
      result.push({
        tabId,
        domain: entry.domain || '',
        params: entry.params
      });
    }
    return result;
  }

  function notifyBackgroundSessionEnded(tabId) {
    try {
      chrome.runtime.sendMessage(
        {
          target: 'background',
          type: 'SESSION_ENDED',
          tabId,
          remaining: sessions.size
        },
        () => {
          void chrome.runtime.lastError;
        }
      );
    } catch (_) {}
  }

  async function handleStartCapture(msg) {
    const tabId = Number(msg.tabId);
    const streamId = msg.streamId;
    const domain = typeof msg.domain === 'string' ? msg.domain : '';
    const params = sanitizeParams(msg.params);

    if (!Number.isFinite(tabId) || !streamId) {
      return { ok: false, error: 'Faltan parámetros para iniciar la captura de audio.' };
    }

    // Limpiar cualquier sesión previa de la misma pestaña
    destroySession(tabId);

    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          mandatory: {
            chromeMediaSource: 'tab',
            chromeMediaSourceId: streamId
          }
        },
        video: false
      });
    } catch (err) {
      return {
        ok: false,
        error: err && err.message ? err.message : 'No se pudo capturar el audio de esta pestaña.'
      };
    }

    const ctx = ensureAudioContext();
    try {
      if (ctx.state === 'suspended') {
        await ctx.resume();
      }
    } catch (_) {}

    const session = new TabReverbSession(ctx, stream, params);
    const entry = { session, stream, params: session.params, domain };
    sessions.set(tabId, entry);

    // Detectar si Chrome finaliza la captura (pestaña cerrada, navegación especial, etc.)
    for (const track of stream.getAudioTracks()) {
      track.addEventListener('ended', () => {
        if (sessions.get(tabId) !== entry) return;
        destroySession(tabId);
        maybeCloseAudioContext();
        notifyBackgroundSessionEnded(tabId);
      });
    }

    return {
      ok: true,
      tabId,
      params: session.params,
      sessions: listSessions()
    };
  }

  async function handleStopCapture(msg) {
    const tabId = Number(msg.tabId);
    destroySession(tabId);
    await maybeCloseAudioContext();
    return {
      ok: true,
      remaining: sessions.size,
      sessions: listSessions()
    };
  }

  async function handleStopAll() {
    const ids = Array.from(sessions.keys());
    for (const tabId of ids) {
      destroySession(tabId);
    }
    await maybeCloseAudioContext();
    return {
      ok: true,
      remaining: 0,
      sessions: []
    };
  }

  function handleUpdateParams(msg) {
    const tabId = Number(msg.tabId);
    const entry = sessions.get(tabId);
    if (!entry) {
      return { ok: false, error: 'Sesión no activa para esta pestaña.' };
    }
    const updated = entry.session.applyParams(msg.params, false);
    entry.params = updated;
    return {
      ok: true,
      tabId,
      params: updated
    };
  }

  // Enrutamiento estricto de mensajes destinados a offscreen
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg.target !== 'offscreen') return false;

    switch (msg.type) {
      case 'START_CAPTURE':
        handleStartCapture(msg)
          .then(sendResponse)
          .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
        return true;

      case 'STOP_CAPTURE':
        handleStopCapture(msg)
          .then(sendResponse)
          .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
        return true;

      case 'STOP_ALL':
        handleStopAll()
          .then(sendResponse)
          .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
        return true;

      case 'UPDATE_PARAMS':
        try {
          sendResponse(handleUpdateParams(msg));
        } catch (err) {
          sendResponse({ ok: false, error: String(err?.message || err) });
        }
        return false;

      case 'GET_SESSIONS':
        sendResponse({ ok: true, sessions: listSessions() });
        return false;

      default:
        return false;
    }
  });

  // Canal de visualizador en tiempo real (20 FPS) para el popup
  chrome.runtime.onConnect.addListener((port) => {
    if (!port || typeof port.name !== 'string' || !port.name.startsWith('visualizer:')) {
      return;
    }

    const tabId = Number(port.name.slice('visualizer:'.length));
    if (!Number.isFinite(tabId)) {
      port.disconnect();
      return;
    }

    let alive = true;
    const interval = setInterval(() => {
      if (!alive) return;
      const entry = sessions.get(tabId);
      if (!entry) {
        try {
          port.postMessage({ active: false, bars: new Array(24).fill(0), level: 0 });
        } catch (_) {
          alive = false;
          clearInterval(interval);
        }
        return;
      }

      const data = entry.session.getVisualizerData();
      try {
        port.postMessage({
          active: true,
          bypass: Boolean(entry.params.bypass),
          bars: data.bars,
          level: data.level
        });
      } catch (_) {
        alive = false;
        clearInterval(interval);
      }
    }, 50);

    port.onDisconnect.addListener(() => {
      alive = false;
      clearInterval(interval);
    });
  });
})();
