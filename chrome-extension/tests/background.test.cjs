"use strict";
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

const selected = { tabId: 42, videoId: 'selected', title: 'Video' };
const settle = () => new Promise(resolve => setImmediate(resolve));

// Loads background.js into a fake chrome. Timers are recorded, not run,
// so reconnect backoff can be checked and driven step by step.
function fixture() {
  let request, removed, updated, connectListener;
  const listeners = { startup: [], installed: [], alarm: [] };
  const ports = [];
  const sent = [];
  const playerCommands = [];
  const timers = [];
  const alarms = [];
  const chrome = {
    runtime: {
      getURL: p => 'chrome-extension://fixture/' + p,
      onMessage: { addListener: f => { request = f; } },
      onConnect: { addListener: f => { connectListener = f; } },
      onStartup: { addListener: f => listeners.startup.push(f) },
      onInstalled: { addListener: f => listeners.installed.push(f) },
      connectNative: () => {
        const port = {
          onMessage: { addListener: f => { port.message = f; } },
          onDisconnect: { addListener: f => { port.closed = f; } },
          postMessage: m => sent.push(m),
          disconnect: () => port.closed()
        };
        ports.push(port);
        return port;
      }
    },
    alarms: { create: (name, info) => alarms.push({ name, ...info }), clear: name => alarms.push({ cleared: name }), onAlarm: { addListener: f => listeners.alarm.push(f) } },
    storage: { session: { set: async () => {} } },
    action: { setBadgeText: async d => { chrome.badge = d.text; }, setBadgeBackgroundColor: async () => {}, setTitle: async () => {} },
    tabs: {
      query: async () => [{ id: 42, url: 'https://www.youtube.com/watch?v=selected', title: 'Video - YouTube' }],
      sendMessage: async (id, m) => { playerCommands.push({ id, ...m }); return { playing: m.action === 'play', videoId: m.videoId }; },
      onRemoved: { addListener: f => { removed = f; } },
      onUpdated: { addListener: f => { updated = f; } },
      get: async id => ({ id, windowId: 9 }),
      update: async id => { chrome.activated = id; }
    },
    windows: { getLastFocused: async () => ({ focused: true }), update: async () => { chrome.focused = true; } }
  };
  const setTimer = (fn, ms) => { const timer = { fn, ms, cleared: false }; timers.push(timer); return timer; };
  const clearTimer = timer => { if (timer) timer.cleared = true; };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../background.js'), 'utf8'), { chrome, URL, Date, setTimeout: setTimer, clearTimeout: clearTimer });
  const port = () => ports[ports.length - 1];
  const call = action => new Promise(resolve => request({ action }, { url: chrome.runtime.getURL('popup.html') }, resolve));
  const status = extra => port().message({ type: 'status', protocolVersion: 2, state: 'waiting', obsConnected: true, browserConnected: true, ...extra });
  return {
    chrome, sent, playerCommands, call, status, port, ports, timers, alarms, listeners,
    removed: () => removed, updated: () => updated,
    openPopup: () => {
      const models = [];
      const popup = { name: 'popup', sender: { url: chrome.runtime.getURL('popup.html') }, postMessage: m => models.push(m), onDisconnect: { addListener: f => { popup.closed = f; } }, disconnect() {} };
      connectListener(popup);
      return { models, close: () => popup.closed() };
    },
    connect: async () => { await port().message({ type: 'ready', protocolVersion: 2 }); await status({}); },
    ready: async () => status({ state: 'armed', armed: true, cueValid: true, enabled: true, target: selected })
  };
}

test('connects to the desktop as soon as the worker starts, without the popup', () => {
  const f = fixture();
  assert.equal(f.ports.length, 1);
  assert.equal(f.sent[0].type, 'hello');
  assert.equal(f.sent[0].protocolVersion, 2);
  assert.equal(f.listeners.startup.length, 1);
  assert.equal(f.listeners.installed.length, 1);
});

test('Chrome start and install connect again only when not connected', async () => {
  const f = fixture();
  f.listeners.startup[0]();
  f.listeners.installed[0]();
  assert.equal(f.ports.length, 1);
  f.port().closed();
  f.listeners.startup[0]();
  assert.equal(f.ports.length, 2);
});

test('reconnects with backoff when the host goes away, and resets it once ready', async () => {
  const f = fixture();
  const retries = () => f.timers.filter(t => !t.cleared && t.ms >= 1000);
  f.port().closed();
  assert.equal(retries().at(-1).ms, 1000);
  assert.ok(f.alarms.some(a => a.name === 'n8-reconnect' && a.delayInMinutes === 1));
  retries().at(-1).fn();
  assert.equal(f.ports.length, 2);
  f.port().closed();
  assert.equal(retries().at(-1).ms, 2000);
  retries().at(-1).fn();
  await f.connect();
  assert.ok(f.alarms.some(a => a.cleared === 'n8-reconnect'));
  f.port().closed();
  assert.equal(retries().at(-1).ms, 1000);
});

test('the reconnect alarm reconnects a worker that was stopped meanwhile', () => {
  const f = fixture();
  f.port().closed();
  f.listeners.alarm[0]({ name: 'n8-reconnect' });
  assert.equal(f.ports.length, 2);
});

test('the popup gets the model pushed on open and on every status change', async () => {
  const f = fixture();
  const popup = f.openPopup();
  await settle(); await settle();
  assert.equal(popup.models.length, 1);
  await f.connect();
  await f.ready();
  await settle(); await settle();
  assert.ok(popup.models.length >= 3);
  assert.equal(popup.models.at(-1).model.service.armed, true);
  assert.equal(popup.models.at(-1).model.target.tabId, 42);
  popup.close();
  const before = popup.models.length;
  await f.status({ state: 'waiting' });
  await settle(); await settle();
  assert.equal(popup.models.length, before);
});

test('opening the popup never selects, pauses or arms', async () => {
  const f = fixture();
  await f.connect();
  f.openPopup();
  await f.call('ui');
  await settle();
  assert.equal(f.playerCommands.length, 0);
  assert.equal(f.sent.length, 1);
});

test('explicit cue validates video and sends cue command', async () => {
  const f = fixture();
  await f.connect();
  assert.equal((await f.call('cue')).error, undefined);
  assert.equal(f.playerCommands.at(-1).action, 'status');
  assert.equal(f.sent.at(-1).type, 'cue');
  assert.equal(f.sent.at(-1).target.tabId, 42);
});

test('desktop disable cannot be undone by extension auto-arming', async () => {
  const f = fixture();
  await f.connect();
  await f.ready();
  const before = f.sent.length;
  await f.status({ armed: false, target: null, enabled: false, cueValid: false });
  await f.call('ui');
  assert.equal(f.sent.length, before);
  assert.equal(f.chrome.badge, '');
  assert.equal((await f.call('ui')).target, null);
});

test('error overrides armed flag and clears green badge', async () => {
  const f = fixture();
  await f.connect();
  await f.status({ armed: true, error: 'Video unavailable', target: selected });
  assert.equal((await f.call('ui')).connection, 'disarmed');
  assert.equal(f.chrome.badge, '!');
});

test('a waiting host (Commentary stopped) is not an error', async () => {
  const f = fixture();
  await f.port().message({ type: 'status', protocolVersion: 2, state: 'stopped', running: false, error: '', message: 'Start N8 Commentary from N8 Tray.' });
  const ui = await f.call('ui');
  assert.equal(ui.bridgeError, '');
  assert.equal(ui.bridgeConnected, false);
  assert.equal(ui.service.running, false);
  assert.equal(f.chrome.badge, '');
});

test('F7 current request requires Chrome focus and validates candidate', async () => {
  const f = fixture();
  await f.connect();
  await f.port().message({ type: 'player', id: 'current', action: 'current', target: null });
  assert.equal(f.sent.at(-1).result.target.tabId, 42);
  f.chrome.windows.getLastFocused = async () => ({ focused: false });
  await f.port().message({ type: 'player', id: 'current2', action: 'current', target: null });
  assert.match(f.sent.at(-1).result.error, /Focus/);
});

test('unsupported tab cannot cue or replace current target', async () => {
  const f = fixture();
  await f.connect();
  await f.ready();
  f.chrome.tabs.query = async () => [{ id: 99, url: 'https://example.com' }];
  const before = f.sent.length;
  assert.match((await f.call('cue')).error, /YouTube/);
  assert.equal(f.sent.length, before);
  const ui = await f.call('ui');
  assert.equal(ui.canSelect, false);
  assert.equal(ui.target.tabId, 42);
});

test('navigation and tab closure invalidate without selecting another tab', async () => {
  const f = fixture();
  await f.connect();
  await f.ready();
  f.updated()(42, { url: 'https://www.youtube.com/watch?v=new' });
  assert.equal(f.sent.at(-1).type, 'invalidate');
  f.removed()(42);
  assert.equal(f.sent.at(-1).type, 'invalidate');
  assert.ok(!f.sent.some(m => m.type === 'cue'));
});

test('host cannot command an unrelated target', async () => {
  const f = fixture();
  await f.connect();
  await f.ready();
  await f.port().message({ type: 'player', id: 'bad', target: { tabId: 99, videoId: 'wrong' }, action: 'play' });
  assert.match(f.sent.at(-1).result.error, /changed/);
  assert.equal(f.playerCommands.length, 0);
});

test('reconnect refreshes existing connection without cueing or changing scenes', async () => {
  const f = fixture();
  await f.connect();
  await f.ready();
  await f.call('reconnect');
  assert.equal(f.sent.at(-1).type, 'status');
  assert.equal(f.playerCommands.length, 0);
});

test('go to video focuses the cued tab and window', async () => {
  const f = fixture();
  await f.connect();
  await f.ready();
  await f.call('goToVideo');
  assert.equal(f.chrome.activated, 42);
  assert.equal(f.chrome.focused, true);
});

test('protocol mismatch is actionable and never ready', async () => {
  const f = fixture();
  await f.port().message({ type: 'ready', protocolVersion: 1 });
  const ui = await f.call('ui');
  assert.equal(ui.bridgeConnected, false);
  assert.match(ui.bridgeError, /versions do not match/);
});

test('the manifest key pins the extension ID that install.ps1 registers', () => {
  const { createHash } = require('node:crypto');
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '../manifest.json'), 'utf8'));
  const release = JSON.parse(fs.readFileSync(path.join(__dirname, '../../release.json'), 'utf8'));
  const digest = createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest('hex').slice(0, 32);
  const id = [...digest].map(c => String.fromCharCode(97 + parseInt(c, 16))).join('');
  assert.equal(id, release.extensionId);
  assert.ok(manifest.permissions.includes('alarms'));
  for (const size of ['16', '32', '48', '128']) assert.ok(fs.existsSync(path.join(__dirname, '..', manifest.icons[size])), size);
});
