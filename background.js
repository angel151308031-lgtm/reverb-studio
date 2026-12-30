// Service Worker principal de Reverb Studio (MV3)
// Coordina chrome.tabCapture, chrome.offscreen, persistencia por dominio, badges y atajos
importScripts('presets.js');

const { DEFAULT_PARAMS, sanitizeParams, isRestrictedUrl, extractDomain } = globalThis.REVERB_CONFIG;

const OFFSCREEN_URL = 'offscreen.html';
const MAX_STORED_DOMAINS = 200;

let creatingOffscreen = null;

// --- Gestión del documento Offscreen ---

async function hasOffscreenDocument() {
  if (typeof chrome.runtime.getContexts === 'function') {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)]
    });
    return contexts.length > 0;
  }
  return false;
}

async function ensureOffscreenDocument() {
  if (await hasOffscreenDocument()) return;

  if (creatingOffscreen) {
    await creatingOffscreen;
    return;
  }

  creatingOffscreen = chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: ['USER_MEDIA', 'AUDIO_PLAYBACK'],
    justification: 'Capture and process tab audio with Web Audio API reverb effect.'
  });

  try {
    await creatingOffscreen;
  } finally {
    creatingOffscreen = null;
  }
}

async function closeOffscreenIfEmpty(remaining) {
  if (typeof remaining === 'number' && remaining > 0) return;
  if (!(await hasOffscreenDocument())) return;

  try {
    const state = await sendToOffscreen({ type: 'GET_SESSIONS' });
    if (state && state.ok && Array.isArray(state.sessions) && state.sessions.length > 0) {
      return;
    }
  } catch (_) {}

  try {
    await chrome.offscreen.closeDocument();
  } catch (_) {}
}

function sendToOffscreen(payload) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ ...payload, target: 'offscreen' }, (response) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
        return;
      }
      resolve(response || { ok: false, error: 'Sin respuesta del procesador de audio.' });
    });
  });
}

async function getLiveSessions() {
  if (!(await hasOffscreenDocument())) return [];
  const res = await sendToOffscreen({ type: 'GET_SESSIONS' });
  if (!res || !res.ok || !Array.isArray(res.sessions)) return [];
  return res.sessions;
}

// --- Badges ---

async function updateBadge(tabId, active, bypass) {
  if (!Number.isFinite(tabId)) return;
  try {
    if (!active) {
      await chrome.action.setBadgeText({ tabId, text: '' });
      return;
    }
    if (bypass) {
      await chrome.action.setBadgeText({ tabId, text: 'DRY' });
      await chrome.action.setBadgeBackgroundColor({ tabId, color: '#64748b' });
      if (chrome.action.setBadgeTextColor) {
        await chrome.action.setBadgeTextColor({ tabId, color: '#f8fafc' });
      }
    } else {
      await chrome.action.setBadgeText({ tabId, text: 'ON' });
      await chrome.action.setBadgeBackgroundColor({ tabId, color: '#06b6d4' });
      if (chrome.action.setBadgeTextColor) {
        await chrome.action.setBadgeTextColor({ tabId, color: '#090d16' });
      }
    }
  } catch (_) {}
}

// --- Persistencia (global + por dominio) ---

function getStorage(keys) {
  return new Promise((resolve) => {
    chrome.storage.local.get(keys, (res) => {
      if (chrome.runtime.lastError) {
        resolve({});
        return;
      }
      resolve(res || {});
    });
  });
}

function setStorage(obj) {
  return new Promise((resolve) => {
    chrome.storage.local.set(obj, () => {
      void chrome.runtime.lastError;
      resolve();
    });
  });
}

async function loadParamsForDomain(domain) {
  const data = await getStorage(['globalParams', 'domainSettings']);
  const domainSettings = data.domainSettings && typeof data.domainSettings === 'object'
    ? data.domainSettings
    : {};

  if (domain && domainSettings[domain]) {
    return sanitizeParams(domainSettings[domain]);
  }
  if (data.globalParams) {
    return sanitizeParams(data.globalParams);
  }
  return sanitizeParams(DEFAULT_PARAMS);
}

async function saveParams(domain, params) {
  const clean = sanitizeParams(params);
  const data = await getStorage(['domainSettings']);
  const domainSettings = data.domainSettings && typeof data.domainSettings === 'object'
    ? { ...data.domainSettings }
    : {};

  if (domain) {
    // Reinsertar al final para mantener LRU simple
    delete domainSettings[domain];
    domainSettings[domain] = clean;
    const keys = Object.keys(domainSettings);
    if (keys.length > MAX_STORED_DOMAINS) {
      const overflow = keys.length - MAX_STORED_DOMAINS;
      for (let i = 0; i < overflow; i++) {
        delete domainSettings[keys[i]];
      }
    }
  }

  await setStorage({
    globalParams: clean,
    domainSettings
  });

  return clean;
}

// --- Acciones principales ---

async function getTabState(tabId, url) {
  const domain = extractDomain(url);
  const restricted = isRestrictedUrl(url);
  const sessions = await getLiveSessions();
  const activeSession = sessions.find((s) => s.tabId === tabId) || null;
  const savedParams = await loadParamsForDomain(domain);
  const params = activeSession ? sanitizeParams(activeSession.params) : savedParams;

  return {
    ok: true,
    tabId,
    domain,
    restricted,
    active: Boolean(activeSession),
    params,
    activeTabsCount: sessions.length
  };
}

async function startTabReverb(tabId, url, requestedParams) {
  if (!Number.isFinite(tabId)) {
    return { ok: false, error: 'Pestaña no válida.' };
  }

  if (isRestrictedUrl(url)) {
    return {
      ok: false,
      restricted: true,
      error: 'Chrome no permite procesar audio en páginas internas del navegador.'
    };
  }

  const domain = extractDomain(url);
  const params = requestedParams
    ? sanitizeParams(requestedParams)
    : await loadParamsForDomain(domain);

  // Evitar doble captura en la misma pestaña
  const sessions = await getLiveSessions();
  const existing = sessions.find((s) => s.tabId === tabId);
  if (existing) {
    await sendToOffscreen({ type: 'UPDATE_PARAMS', tabId, params });
    await saveParams(domain, params);
    await updateBadge(tabId, true, params.bypass);
    return {
      ok: true,
      tabId,
      domain,
      active: true,
      params,
      activeTabsCount: sessions.length
    };
  }

  let streamId;
  try {
    streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
  } catch (err) {
    return {
      ok: false,
      error: err && err.message
        ? 'No se pudo iniciar la captura: ' + err.message
        : 'No se pudo iniciar la captura de audio en esta pestaña.'
    };
  }

  await ensureOffscreenDocument();
  const res = await sendToOffscreen({
    type: 'START_CAPTURE',
    tabId,
    streamId,
    domain,
    params
  });

  if (!res || !res.ok) {
    await closeOffscreenIfEmpty();
    return {
      ok: false,
      error: (res && res.error) || 'No se pudo procesar el audio de esta pestaña.'
    };
  }

  await saveParams(domain, res.params);
  await updateBadge(tabId, true, res.params.bypass);

  return {
    ok: true,
    tabId,
    domain,
    active: true,
    params: res.params,
    activeTabsCount: Array.isArray(res.sessions) ? res.sessions.length : 1
  };
}

async function stopTabReverb(tabId) {
  if (!Number.isFinite(tabId)) {
    return { ok: false, error: 'Pestaña no válida.' };
  }

  let remaining = 0;
  if (await hasOffscreenDocument()) {
    const res = await sendToOffscreen({ type: 'STOP_CAPTURE', tabId });
    remaining = res && typeof res.remaining === 'number' ? res.remaining : 0;
    await closeOffscreenIfEmpty(remaining);
  }

  await updateBadge(tabId, false, false);
  return {
    ok: true,
    tabId,
    active: false,
    activeTabsCount: remaining
  };
}

async function stopAllReverb() {
  const sessions = await getLiveSessions();
  for (const s of sessions) {
    await updateBadge(s.tabId, false, false);
  }

  if (await hasOffscreenDocument()) {
    await sendToOffscreen({ type: 'STOP_ALL' });
    await closeOffscreenIfEmpty(0);
  }

  return {
    ok: true,
    active: false,
    activeTabsCount: 0
  };
}

async function updateTabParams(tabId, domain, rawParams) {
  const params = sanitizeParams(rawParams);
  let active = false;
  let activeTabsCount = 0;

  if (await hasOffscreenDocument()) {
    const sessions = await getLiveSessions();
    activeTabsCount = sessions.length;
    if (sessions.some((s) => s.tabId === tabId)) {
      active = true;
      await sendToOffscreen({ type: 'UPDATE_PARAMS', tabId, params });
      await updateBadge(tabId, true, params.bypass);
    }
  }

  await saveParams(domain, params);

  return {
    ok: true,
    tabId,
    active,
    params,
    activeTabsCount
  };
}

async function resetTabParams(tabId, domain) {
  const defaults = sanitizeParams(DEFAULT_PARAMS);
  return updateTabParams(tabId, domain, defaults);
}

// --- Listeners ---

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.target !== 'background') return false;

  switch (msg.type) {
    case 'GET_TAB_STATE':
      getTabState(Number(msg.tabId), msg.url)
        .then(sendResponse)
        .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
      return true;

    case 'START_TAB':
      startTabReverb(Number(msg.tabId), msg.url, msg.params)
        .then(sendResponse)
        .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
      return true;

    case 'STOP_TAB':
      stopTabReverb(Number(msg.tabId))
        .then(sendResponse)
        .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
      return true;

    case 'STOP_ALL':
      stopAllReverb()
        .then(sendResponse)
        .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
      return true;

    case 'UPDATE_PARAMS':
      updateTabParams(Number(msg.tabId), msg.domain, msg.params)
        .then(sendResponse)
        .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
      return true;

    case 'RESET_PARAMS':
      resetTabParams(Number(msg.tabId), msg.domain)
        .then(sendResponse)
        .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
      return true;

    case 'SESSION_ENDED':
      updateBadge(Number(msg.tabId), false, false)
        .then(() => closeOffscreenIfEmpty(msg.remaining))
        .catch(() => {});
      sendResponse({ ok: true });
      return false;

    default:
      return false;
  }
});

// Limpiar captura cuando se cierra la pestaña
chrome.tabs.onRemoved.addListener((tabId) => {
  hasOffscreenDocument().then((exists) => {
    if (!exists) return;
    sendToOffscreen({ type: 'STOP_CAPTURE', tabId }).then((res) => {
      closeOffscreenIfEmpty(res && res.remaining);
    });
  });
});

// Mantener el badge visible si la pestaña activa navega entre páginas o dominios
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status !== 'complete') return;
  getLiveSessions().then((sessions) => {
    const match = sessions.find((s) => s.tabId === tabId);
    if (match) {
      updateBadge(tabId, true, Boolean(match.params && match.params.bypass));
    }
  });
});

// Atajo global Alt+Shift+R
chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'toggle-reverb') return;

  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const tab = tabs && tabs[0];
  if (!tab || !Number.isFinite(tab.id)) return;

  const sessions = await getLiveSessions();
  const isActive = sessions.some((s) => s.tabId === tab.id);
  if (isActive) {
    await stopTabReverb(tab.id);
  } else {
    await startTabReverb(tab.id, tab.url, null);
  }
});
