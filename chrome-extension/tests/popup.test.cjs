"use strict";
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Loads popup.js against the element ids in popup.html and a fake port
// that pushes models, like the worker does.
function fixture() {
  const html = fs.readFileSync(path.join(__dirname, '../popup.html'), 'utf8');
  const elements = Object.fromEntries([...html.matchAll(/id="([^"]+)"/g)].map(m => [m[1], { handlers: {}, addEventListener(n, f) { this.handlers[n] = f; } }]));
  const buttons = [...html.matchAll(/<button\b[^>]*id="([^"]+)"[^>]*data-action="([^"]+)"[^>]*>/g)].map(m => { elements[m[1]].dataset = { action: m[2] }; return elements[m[1]]; });
  const calls = [];
  const replies = {};
  let push, disconnect;
  const model = {
    target: { title: 'Long title '.repeat(100), tabId: 1, videoId: 'v' }, playback: { playing: false }, canSelect: true, bridgeConnected: true,
    service: { running: true, obsConnected: true, armed: true, cueValid: true, enabled: true, hotkeyReady: true, operation: 'cued', scene: 'reacting', nextAction: 'F8 to watch' }
  };
  const chrome = {
    runtime: {
      getManifest: () => ({ version: '0.7.0' }),
      sendMessage: async req => { calls.push(req); return replies[req.action] || {}; },
      connect: info => { assert.equal(info.name, 'popup'); return { onMessage: { addListener: f => { push = f; } }, onDisconnect: { addListener: f => { disconnect = f; } } }; }
    }
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../popup.js'), 'utf8'), {
    document: { getElementById: id => { assert.ok(elements[id], 'Missing ' + id); return elements[id]; }, querySelectorAll: () => buttons },
    chrome
  });
  const show = m => push({ type: 'model', model: m });
  show(model);
  return { elements, calls, model, replies, show, disconnect: () => disconnect() };
}

test('cue state, version and full title tooltip are displayed from the pushed model', () => {
  const f = fixture();
  assert.equal(f.elements['connection-title'].textContent, 'Video cued');
  assert.equal(f.elements['connection-help'].textContent, 'F8 to watch');
  assert.equal(f.elements.version.textContent, 'v0.7.0');
  assert.equal(f.elements['video-title'].title, f.model.target.title);
  assert.equal(f.elements['scene-toggle'].textContent, 'Watch · F8');
});

test('every operation has its own label, and the watch/react button says which', () => {
  const f = fixture();
  const labels = { idle: 'Ready to cue', cued: 'Video cued', watching: 'Watching', reacting: 'Reacting', 'entering-reaction': 'Switching to reacting…', 'returning-watch': 'Switching to watching…', 'resume-pending': 'Starting playback…' };
  for (const [operation, label] of Object.entries(labels)) {
    f.show({ ...f.model, service: { ...f.model.service, operation } });
    assert.equal(f.elements['connection-title'].textContent, label, operation);
  }
  f.show({ ...f.model, service: { ...f.model.service, operation: 'watching' } });
  assert.equal(f.elements['scene-toggle'].textContent, 'React · F8');
});

test('all popup actions dispatch real commands', async () => {
  const f = fixture();
  for (const [id, action] of [['select', 'cue'], ['reconnect', 'reconnect'], ['go-video', 'goToVideo'], ['scene-toggle', 'toggle'], ['arm-toggle', 'disarm'], ['play-toggle', 'play']]) {
    await f.elements[id].handlers.click();
    assert.ok(f.calls.some(c => c.action === action), action);
  }
  f.show({ ...f.model, playback: { playing: true } });
  await f.elements['play-toggle'].handlers.click();
  assert.ok(f.calls.some(c => c.action === 'pause'));
});

test('an action error is shown, then cleared by the next successful action', async () => {
  const f = fixture();
  f.replies.cue = { error: 'Open a YouTube video to cue it.' };
  await f.elements.select.handlers.click();
  assert.equal(f.elements.error.hidden, false);
  assert.match(f.elements.error.textContent, /Open a YouTube video/);
  f.replies.cue = {};
  await f.elements.select.handlers.click();
  assert.equal(f.elements.error.hidden, true);
});

test('a queued press is shown as a notice, not an error', () => {
  const f = fixture();
  f.show({ ...f.model, service: { ...f.model.service, busy: true, notice: 'F8 queued: it runs when the current transition finishes.' } });
  assert.equal(f.elements.notice.hidden, false);
  assert.match(f.elements.notice.textContent, /queued/);
  assert.equal(f.elements.error.hidden, true);
});

test('cue unavailable off YouTube and readiness error cannot show green', () => {
  const f = fixture();
  f.show({ ...f.model, canSelect: false, bridgeError: 'Video changed' });
  assert.equal(f.elements.select.disabled, true);
  assert.equal(f.elements['connection-title'].textContent, 'Needs attention');
  assert.equal(f.elements['state-dot'].className, 'dot error');
});

test('Commentary stopped reads as stopped, with no OBS claim', () => {
  const f = fixture();
  f.show({ target: null, playback: null, canSelect: true, bridgeConnected: false, bridgeError: '', service: { running: false, obsConnected: false } });
  assert.equal(f.elements['connection-title'].textContent, 'Commentary stopped');
  assert.match(f.elements['connection-help'].textContent, /Start N8 Commentary/);
  assert.equal(f.elements['obs-status'].textContent, 'OBS');
  assert.equal(f.elements.select.disabled, true);
  assert.equal(f.elements['arm-toggle'].disabled, true);
});

test('the popup never polls: it has no timer', () => {
  const source = fs.readFileSync(path.join(__dirname, '../popup.js'), 'utf8');
  assert.doesNotMatch(source, /setInterval|setTimeout/);
});
