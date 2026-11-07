const PROTOCOL_VERSION = 2;
let bridge, bridgeReady, pendingCueTarget;
let target = null;
let connection = 'disarmed';
let bridgeError = '';
let service = { running: false, obsConnected: false, phase: 'stopped', message: 'Start N8 Commentary from your tray.' };
let retryAfter = 0;
const sameTarget = (a, b) => a && b && a.tabId === b.tabId && a.videoId === b.videoId;

async function publish() {
  const ready = connection === 'armed' && !bridgeError;
  await chrome.action.setBadgeText({ text: ready ? 'ON' : bridgeError ? '!' : '' });
  await chrome.action.setBadgeBackgroundColor({ color: bridgeError ? '#8c4655' : '#216d51' });
  await chrome.action.setTitle({ title: 'N8 Commentary - ' + (bridgeError || service.message || 'F7 to cue') });
  await chrome.storage.session.set({ bridgeStatus: { connection, bridgeError, service } });
}
async function activeVideo(requireFocus = false) {
  if (requireFocus && chrome.windows) {
    const window = await chrome.windows.getLastFocused();
    if (!window?.focused) return null;
  }
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  let url; try { url = new URL(tab?.url); } catch { return null; }
  const videoId = url.searchParams.get('v');
  if (url.origin !== 'https://www.youtube.com' || url.pathname !== '/watch' || !videoId) return null;
  return { tabId: tab.id, videoId, title: (tab.title || 'YouTube video').replace(/ - YouTube$/, '') };
}
async function sendToPlayer(selected, action) {
  let result;
  try { result = await chrome.tabs.sendMessage(selected.tabId, { action, videoId: selected.videoId }, { frameId: 0 }); }
  catch { throw new Error('YouTube tab unavailable. Reload it, then press F7 to cue.'); }
  if (!result || typeof result.playing !== 'boolean') throw new Error(result?.error || 'YouTube did not confirm playback.');
  if (result.error) throw new Error(result.error);
  return result;
}
function connectBridge() {
  if (bridge) return bridgeReady;
  const port = chrome.runtime.connectNative('com.n8tray.commentary');
  bridge = port;
  let resolve, reject;
  bridgeReady = new Promise((yes, no) => { resolve = yes; reject = no; });
  const promise = bridgeReady;
  const timer = setTimeout(() => { disconnected('Desktop bridge did not respond. Start or repair Commentary.'); port.disconnect(); }, 5000);
  function disconnected(reason) {
    if (bridge !== port) return;
    clearTimeout(timer); bridge = undefined; bridgeReady = undefined; target = null; pendingCueTarget = null;
    connection = 'disarmed'; bridgeError = reason || bridgeError || '';
    service = { running: false, obsConnected: false, phase: 'stopped', message: bridgeError || 'Start N8 Commentary from your tray.' };
    retryAfter = Date.now() + 3000; reject(new Error(service.message)); void publish();
  }
  port.onDisconnect.addListener(() => disconnected(chrome.runtime.lastError?.message));
  port.onMessage.addListener(async message => {
    if (bridge !== port) return;
    if (message.type === 'ready') {
      if (message.protocolVersion !== PROTOCOL_VERSION) { disconnected('Desktop/extension versions do not match. Repair Commentary.'); port.disconnect(); return; }
      clearTimeout(timer); bridgeError = ''; service.running = true; resolve(port);
    } else if (message.type === 'status') {
      service = { ...message, running: !['stopped', 'stopping'].includes(message.state), phase: message.phase || message.state };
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
          if (!candidate) throw new Error('Focus a YouTube video and press F7 to cue.');
          result = { ...await sendToPlayer(candidate, 'status'), target: candidate };
          pendingCueTarget = candidate;
        } else {
          if (!sameTarget(message.target, target) && !sameTarget(message.target, pendingCueTarget)) throw new Error('Selected video changed. Press F7 to cue.');
          if (!['status', 'pause', 'play'].includes(message.action)) throw new Error('Unsupported player command.');
          result = await sendToPlayer(message.target, message.action);
        }
      } catch (error) { result = { error: error.message }; }
      if (bridge === port) port.postMessage({ type: 'result', id: message.id, result });
    }
  });
  port.postMessage({ type: 'hello', protocolVersion: PROTOCOL_VERSION });
  return promise;
}
async function handleRequest({ action }) {
  if (action === 'ui' || action === 'popupOpen') {
    if (!bridge && Date.now() >= retryAfter) void connectBridge().catch(() => {});
    let playback, playbackError;
    if (target) {
      try { playback = await sendToPlayer(target, 'status'); }
      catch (error) {
        playbackError = error.message;
        if (bridge && service.running && service.cueValid) bridge.postMessage({ type: 'invalidate', error: playbackError });
      }
    }
    const candidate = await activeVideo();
    return { target, playback, playbackError, connection, bridgeError, service,
      canSelect: Boolean(candidate), activeIsSelected: Boolean(sameTarget(candidate, target)), bridgeConnected: Boolean(bridge && service.running) };
  }
  if (action === 'cue' || action === 'select' || action === 'arm') {
    const candidate = await activeVideo(true);
    if (!candidate) throw new Error('Open a YouTube video to cue it.');
    await sendToPlayer(candidate, 'status');
    const port = await connectBridge();
    pendingCueTarget = candidate;
    port.postMessage({ type: 'cue', target: candidate });
    return { text: 'Cueing video…' };
  }
  if (action === 'disarm') {
    const port = await connectBridge(); port.postMessage({ type: 'disarm' });
    return { text: 'F8 disabled. Press F7 to cue again.' };
  }
  if (action === 'reconnect') {
    retryAfter = 0;
    const port = await connectBridge(); port.postMessage({ type: 'status' });
    return { text: 'Connection checked. Press F7 if a new cue is needed.' };
  }
  if (action === 'goToVideo') {
    if (!target) throw new Error('No cued video.');
    const tab = await chrome.tabs.get(target.tabId);
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
    return {};
  }
  if (action === 'toggle') { const port = await connectBridge(); port.postMessage({ type: 'toggle' }); return {}; }
  if (!['status', 'pause', 'play'].includes(action)) throw new Error('Unknown action.');
  if (!target) throw new Error('Press F7 to cue a video first.');
  return sendToPlayer(target, action);
}
chrome.runtime.onMessage.addListener((request, sender, respond) => {
  if (sender.url !== chrome.runtime.getURL('popup.html')) return false;
  handleRequest(request).then(respond, error => respond({ error: error.message }));
  return true;
});
chrome.tabs.onRemoved.addListener(tabId => {
  if (target?.tabId === tabId && bridge) bridge.postMessage({ type: 'invalidate', error: 'Cued tab closed. Press F7 on another video.' });
});
chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (target?.tabId === tabId && (change.url || change.status === 'loading') && bridge) {
    bridge.postMessage({ type: 'invalidate', error: 'Video page changed. Press F7 to cue again.' });
  }
});
