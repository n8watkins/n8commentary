// N8 Commentary popup: a view of the worker's model, pushed over a port on
// every change (no polling), plus buttons that send one action each.
const $ = id => document.getElementById(id);

// Every controller operation has its own label; nothing is guessed.
const OPERATION_LABELS = {
  idle: 'Ready to cue',
  cueing: 'Cueing video…',
  cued: 'Video cued',
  watching: 'Watching',
  'entering-reaction': 'Switching to reacting…',
  reacting: 'Reacting',
  'returning-watch': 'Switching to watching…',
  'resume-pending': 'Starting playback…'
};

let model = null;
let busy = false;
let actionError = '';

$('version').textContent = 'v' + chrome.runtime.getManifest().version;

function keys(service) {
  return { cue: service.keys?.cue || 'F7', toggle: service.keys?.toggle || 'F8' };
}

function statusLabel(m, service) {
  if (m.bridgeError || m.playbackError) return 'Needs attention';
  if (!m.bridgeConnected) return service.running === false ? 'Commentary stopped' : 'Disconnected';
  if (!service.obsConnected) return 'Waiting for OBS';
  if (service.cueValid || service.busy) return OPERATION_LABELS[service.operation] || 'Working…';
  return 'Ready to cue';
}

function helpText(m, service, key) {
  if (!m.bridgeConnected) return 'Start N8 Commentary from N8 Tray. This popup connects by itself.';
  if (!service.obsConnected) return 'Waiting for the OBS WebSocket server.';
  if (service.busy) return 'OBS is switching scenes.';
  if (service.armed) return service.nextAction;
  if (service.cueValid) return 'Registering ' + key.toggle + '…';
  return m.canSelect ? 'Press ' + key.cue + ' (or Cue video) to cue the video in this tab.' : 'Open a YouTube video, then press ' + key.cue + '.';
}

function render() {
  if (!model) return;
  const m = model;
  const service = m.service || {};
  const key = keys(service);
  const ready = service.armed && !m.bridgeError && !m.playbackError;
  const problem = actionError || m.bridgeError || m.playbackError || '';
  const label = statusLabel(m, service);
  const help = helpText(m, service, key);

  $('state-dot').className = 'dot ' + (problem ? 'error' : ready ? 'armed' : service.busy ? 'connecting' : 'disarmed');
  $('connection-title').textContent = label;
  $('connection-title').title = service.message || help;
  $('connection-help').textContent = help;
  $('obs-status').textContent = !m.bridgeConnected ? 'OBS' : service.obsConnected ? 'OBS connected, scene' : 'OBS offline';
  $('scene-status').textContent = service.obsConnected ? service.scene || 'Checking…' : 'Unavailable';
  $('scene-status').title = service.scene || '';

  const title = m.target?.title || 'Press ' + key.cue + ' on a YouTube video to cue it.';
  $('video-title').textContent = title;
  $('video-title').title = m.target?.title || '';
  $('video-title').className = m.target ? '' : 'empty';
  $('playback').textContent = !m.target ? 'Not cued' : !m.playback ? 'Unavailable' : m.playback.playing ? 'Playing' : 'Paused';

  const canAct = m.bridgeConnected && service.obsConnected;
  $('select').textContent = 'Cue video · ' + key.cue;
  $('select').disabled = busy || service.busy || !m.canSelect || !canAct;
  $('select').title = m.canSelect ? 'Pause this video, switch OBS to reacting, and cue it for ' + key.toggle : 'Open a YouTube video to cue it';
  $('play-toggle').disabled = busy || service.busy || !m.playback;
  $('play-label').textContent = m.playback?.playing ? 'Pause video' : 'Play video';
  $('play-icon').innerHTML = m.playback?.playing ? '<path d="M4 3h3v10H4zM9 3h3v10H9z"/>' : '<path d="M5 3 L13 8 L5 13 Z"/>';
  $('go-video').disabled = busy || !m.target;

  const reactNext = service.operation === 'watching' || service.operation === 'entering-reaction';
  $('scene-toggle').textContent = (reactNext ? 'React · ' : 'Watch · ') + key.toggle;
  $('scene-toggle').disabled = busy || service.busy || !service.cueValid || !service.hotkeyReady || !service.obsConnected;
  $('arm-toggle').disabled = busy || !service.enabled;
  $('arm-toggle').title = 'Release the cue and ' + key.toggle + '; ' + key.cue + ' cues again';
  $('session-state').textContent = service.cueValid ? (reactNext ? 'Next: react' : 'Next: watch') : '';
  $('key-hint').textContent = key.cue + ' cue · ' + key.toggle + ' watch/react';
  $('reconnect').disabled = busy;

  $('notice').hidden = !service.notice;
  $('notice').textContent = service.notice || '';
  $('error').hidden = !problem;
  $('error').textContent = problem;
  $('announcement').textContent = [label, help, problem].filter(Boolean).join('. ');
}

async function send(action) {
  if (busy) return;
  busy = true;
  render();
  try {
    const result = await chrome.runtime.sendMessage({ action });
    // A successful action clears the last action's error.
    actionError = result?.error || '';
  } catch (error) {
    actionError = error.message;
  } finally {
    busy = false;
    render();
  }
}

document.querySelectorAll('[data-action]').forEach(button => button.addEventListener('click', () => send(button.dataset.action)));
$('play-toggle').addEventListener('click', () => send(model?.playback?.playing ? 'pause' : 'play'));

const port = chrome.runtime.connect({ name: 'popup' });
port.onMessage.addListener(message => {
  if (message.type !== 'model') return;
  model = message.model;
  render();
});
port.onDisconnect.addListener(() => {
  actionError = 'The extension restarted. Close and reopen this popup.';
  render();
});
