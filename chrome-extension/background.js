// N8 Commentary extension service worker.
//
// It connects to the desktop (the native host) as soon as Chrome starts,
// the extension is installed or reloaded, or this worker starts, and keeps
// the port open; the host waits for Commentary itself, so F7 works whenever
// Commentary runs, without opening the popup. An open native port keeps
// this worker alive. If the host exits, the worker reconnects with backoff
// (1 s doubling to 60 s) and a one-minute alarm as a backstop.
// The popup is a view: it receives the model over a port on every change.
const PROTOCOL_VERSION = 2;
const HOST = 'dev.n8builds.commentary';
const RETRY_ALARM = 'n8-reconnect';
const MAX_RETRY_MS = 60000;

let bridge = null;
let bridgeReady = null;
let pendingCueTarget = null;
let target = null;
let connection = 'disarmed';
let bridgeError = '';
let service = { running: false, obsConnected: false, phase: 'stopped', message: 'Start N8 Commentary from Traybay.' };
let retryDelay = 1000;
let retryTimer = null;
const popups = new Set();

const sameTarget = (a, b) => a && b && a.tabId === b.tabId && a.videoId === b.videoId;
// The desktop names its keys (Commentary settings cueKey, toggleKey).
const cueKey = () => service.keys?.cue || 'F7';

async function publish() {
  const ready = connection === 'armed' && !bridgeError;
  await chrome.action.setBadgeText({ text: ready ? 'ON' : bridgeError ? '!' : '' });
  await chrome.action.setBadgeBackgroundColor({ color: bridgeError ? '#8c4655' : '#216d51' });
  await chrome.action.setTitle({ title: 'N8 Commentary - ' + (bridgeError || service.message || cueKey() + ' to cue') });
  await chrome.storage.session.set({ bridgeStatus: { connection, bridgeError, service } });
  if (popups.size) {
    const model = await buildModel();
    for (const port of popups) {
      try { port.postMessage({ type: 'model', model }); } catch { popups.delete(port); }
    }
  }
}

async function activeVideo(requireFocus = false) {
  if (requireFocus && chrome.windows) {
    const window = await chrome.windows.getLastFocused();
    if (!window?.focused) return null;
  }
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  let url;
  try { url = new URL(tab?.url); } catch { return null; }
  const videoId = url.searchParams.get('v');
  if (url.origin !== 'https://www.youtube.com' || url.pathname !== '/watch' || !videoId) return null;
  return { tabId: tab.id, videoId, title: (tab.title || 'YouTube video').replace(/ - YouTube$/, '') };
}

async function sendToPlayer(selected, action) {
  let result;
  try {
    result = await chrome.tabs.sendMessage(selected.tabId, { action, videoId: selected.videoId }, { frameId: 0 });
  } catch {
    throw new Error('YouTube tab unavailable. Reload it, then press ' + cueKey() + ' to cue.');
  }
  if (!result || typeof result.playing !== 'boolean') throw new Error(result?.error || 'YouTube did not confirm playback.');
  if (result.error) throw new Error(result.error);
  return result;
}

function scheduleReconnect() {
  clearTimeout(retryTimer);
  retryTimer = setTimeout(() => { retryTimer = null; ensureConnected(); }, retryDelay);
  retryDelay = Math.min(MAX_RETRY_MS, retryDelay * 2);
  // Survives this worker being stopped while no port keeps it alive.
  chrome.alarms?.create(RETRY_ALARM, { delayInMinutes: 1 });
}

function ensureConnected() {
  if (!bridge) void connectBridge().catch(() => {});
}

function connectBridge() {
  if (bridge) return bridgeReady;
  let port;
  try {
    port = chrome.runtime.connectNative(HOST);
  } catch (error) {
    bridgeError = 'Desktop bridge unavailable: ' + error.message;
    void publish();
    scheduleReconnect();
    return Promise.reject(error);
  }
  bridge = port;
  let resolve, reject;
  bridgeReady = new Promise((yes, no) => { resolve = yes; reject = no; });
  const promise = bridgeReady;
  function disconnected(reason) {
    if (bridge !== port) return;
    bridge = null;
    bridgeReady = null;
    target = null;
    pendingCueTarget = null;
    connection = 'disarmed';
    bridgeError = reason || '';
    service = { running: false, obsConnected: false, phase: 'stopped', message: bridgeError || 'Start N8 Commentary from Traybay.' };
    reject(new Error(service.message));
    void publish();
    scheduleReconnect();
  }
  port.onDisconnect.addListener(() => {
    const message = chrome.runtime.lastError?.message || '';
    disconnected(/not found|forbidden|not allowed/i.test(message) ? 'Desktop bridge not installed for this extension. Run install.ps1 in n8commentary.' : message);
  });
  port.onMessage.addListener(async message => {
    if (bridge !== port) return;
    if (message.type === 'ready') {
      if (message.protocolVersion !== PROTOCOL_VERSION) { disconnected('Desktop/extension versions do not match. Repair Commentary.'); port.disconnect(); return; }
      retryDelay = 1000;
      chrome.alarms?.clear(RETRY_ALARM);
      bridgeError = '';
      service.running = true;
      resolve(port);
    } else if (message.type === 'status') {
      service = { ...message, running: !['stopped', 'stopping', 'error'].includes(message.state) || (message.state === 'error' && message.browserConnected !== false), phase: message.phase || message.state };
      bridgeError = message.error || '';
      target = message.target || null;
      if ((message.cueValid && sameTarget(message.target, pendingCueTarget)) || (!message.busy && !message.target)) pendingCueTarget = null;
      connection = message.armed && !bridgeError ? 'armed' : message.busy ? 'connecting' : 'disarmed';
      await publish();
    } else if (message.type === 'player') {
      let result;
      try {
        if (message.action === 'current') {
          const candidate = await activeVideo(true);
          if (!candidate) throw new Error('Focus a YouTube video and press ' + cueKey() + ' to cue.');
          result = { ...await sendToPlayer(candidate, 'status'), target: candidate };
          pendingCueTarget = candidate;
        } else {
          if (!sameTarget(message.target, target) && !sameTarget(message.target, pendingCueTarget)) throw new Error('Selected video changed. Press ' + cueKey() + ' to cue.');
          if (!['status', 'pause', 'play'].includes(message.action)) throw new Error('Unsupported player command.');
          result = await sendToPlayer(message.target, message.action);
        }
      } catch (error) {
        result = { error: error.message };
      }
      if (bridge === port) port.postMessage({ type: 'result', id: message.id, result });
    }
  });
  // The host answers "ready" only once Commentary runs; until then its
  // status says it is waiting (not a failure). A previous error stays until
  // the host reports something newer.
  port.postMessage({ type: 'hello', protocolVersion: PROTOCOL_VERSION });
  return promise;
}

// The popup's model: the service's status plus what only the browser knows
// (the cued video's playback, whether the active tab can be cued).
async function buildModel() {
  let playback, playbackError;
  if (target) {
    try {
      playback = await sendToPlayer(target, 'status');
    } catch (error) {
      playbackError = error.message;
      if (bridge && service.running && service.cueValid) bridge.postMessage({ type: 'invalidate', error: playbackError });
    }
  }
  const candidate = await activeVideo();
  return {
    target, playback, playbackError, connection, bridgeError, service,
    canSelect: Boolean(candidate), activeIsSelected: Boolean(sameTarget(candidate, target)),
    bridgeConnected: Boolean(bridge && service.running)
  };
}

async function handleRequest({ action }) {
  if (action === 'ui') { ensureConnected(); return buildModel(); }
  if (action === 'cue') {
    const candidate = await activeVideo(true);
    if (!candidate) throw new Error('Open a YouTube video to cue it.');
    await sendToPlayer(candidate, 'status');
    const port = await connectBridge();
    pendingCueTarget = candidate;
    port.postMessage({ type: 'cue', target: candidate });
    return {};
  }
  if (action === 'disarm') {
    const port = await connectBridge();
    port.postMessage({ type: 'disarm' });
    return {};
  }
  if (action === 'reconnect') {
    retryDelay = 1000;
    if (bridge) {
      bridge.postMessage({ type: 'status' });
    } else {
      await connectBridge();
    }
    return {};
  }
  if (action === 'goToVideo') {
    if (!target) throw new Error('No cued video.');
    const tab = await chrome.tabs.get(target.tabId);
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
    return {};
  }
  if (action === 'toggle') {
    const port = await connectBridge();
    port.postMessage({ type: 'toggle' });
    return {};
  }
  if (!['status', 'pause', 'play'].includes(action)) throw new Error('Unknown action.');
  if (!target) throw new Error('Press ' + cueKey() + ' to cue a video first.');
  const result = await sendToPlayer(target, action);
  void publish();
  return result;
}

chrome.runtime.onMessage.addListener((request, sender, respond) => {
  if (sender.url !== chrome.runtime.getURL('popup.html')) return false;
  handleRequest(request).then(respond, error => respond({ error: error.message }));
  return true;
});

chrome.runtime.onConnect.addListener(port => {
  if (port.name !== 'popup' || port.sender?.url !== chrome.runtime.getURL('popup.html')) { port.disconnect(); return; }
  popups.add(port);
  port.onDisconnect.addListener(() => popups.delete(port));
  ensureConnected();
  void buildModel().then(model => port.postMessage({ type: 'model', model }));
});

chrome.tabs.onRemoved.addListener(tabId => {
  if (target?.tabId === tabId && bridge) bridge.postMessage({ type: 'invalidate', error: 'Cued tab closed. Press ' + cueKey() + ' on another video.' });
});

chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (target?.tabId === tabId && (change.url || change.status === 'loading') && bridge) {
    bridge.postMessage({ type: 'invalidate', error: 'Video page changed. Press ' + cueKey() + ' to cue again.' });
  }
});

chrome.runtime.onStartup?.addListener(ensureConnected);
chrome.runtime.onInstalled?.addListener(ensureConnected);
chrome.alarms?.onAlarm.addListener(alarm => { if (alarm.name === RETRY_ALARM) ensureConnected(); });
// The worker itself (re)started: connect now.
ensureConnected();
