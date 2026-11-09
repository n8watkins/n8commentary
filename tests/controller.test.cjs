"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { CommentaryController } = require("../controller.cjs");

const target = { tabId: 7, videoId: "fixture" };
const settle = () => new Promise(resolve => setImmediate(resolve));

// A fake OBS connection: requests answer from the fixture's state, and
// switchScene records the switch. emit("event", ...) plays an OBS event.
function fixture() {
  let playing = true;
  let scene = "watching";
  let failure = null;
  let playerFailure = null;
  let collection = "Test";
  const events = [];
  const obs = new EventEmitter();
  obs.connected = true;
  obs.request = async type => {
    if (type === "GetSceneCollectionList") return { currentSceneCollectionName: collection };
    if (type === "GetSceneList") return { scenes: [{ sceneName: "watching" }, { sceneName: "reacting" }] };
    return { currentProgramSceneName: scene };
  };
  obs.switchScene = async (next, check) => {
    check();
    events.push("switch:" + next);
    if (obs.switchDelay) await obs.switchDelay();
    if (failure) { const message = failure; failure = null; throw new Error(message); }
    scene = next;
    events.push("transition-ended");
  };
  const c = new CommentaryController({
    config: { sceneCollection: "Test", watchingScene: "watching", reactingScene: "reacting" },
    obs,
    player: async action => {
      events.push(action);
      if (playerFailure) throw new Error(playerFailure);
      const wasPlaying = playing;
      if (action === "pause") playing = false;
      if (action === "play") playing = true;
      return { playing, wasPlaying };
    }
  });
  return {
    c, events, obs,
    get playing() { return playing; },
    get scene() { return scene; },
    setPlaying: value => { playing = value; },
    setScene: value => { scene = value; },
    setCollection: value => { collection = value; },
    failSwitch: message => { failure = message; },
    failPlayer: message => { playerFailure = message; },
    ready: async () => {
      obs.emit("connected");
      await settle();
      c.attach();
      await c.cue(target);
      c.setHotkey(true);
      events.length = 0;
    }
  };
}

test("F7 confirms pause then reacts; first F8 waits for watching transition then plays", async () => {
  const f = fixture();
  f.obs.emit("connected");
  await settle();
  f.c.attach();
  await f.c.cue(target);
  assert.deepEqual(f.events, ["status", "pause", "switch:reacting", "transition-ended"]);
  assert.equal(f.c.operation, "cued");
  assert.equal(f.playing, false);
  assert.equal(f.c.snapshot().armed, false);
  f.c.setHotkey(true);
  f.events.length = 0;
  await f.c.toggle();
  assert.deepEqual(f.events, ["status", "switch:watching", "transition-ended", "play"]);
  assert.equal(f.playing, true);
});

test("watch/react round trip preserves a manually paused watching video", async () => {
  const f = fixture();
  await f.ready();
  await f.c.toggle();
  f.setPlaying(false);
  f.events.length = 0;
  await f.c.toggle();
  await f.c.toggle();
  assert.equal(f.playing, false);
  assert.ok(!f.events.includes("play"));
});

test("failed reaction transition retries reaction instead of resuming playback", async () => {
  const f = fixture();
  await f.ready();
  await f.c.toggle();
  f.events.length = 0;
  f.failSwitch("transition refused");
  await f.c.toggle();
  assert.equal(f.c.operation, "entering-reaction");
  assert.equal(f.c.snapshot().armed, false);
  assert.equal(f.playing, false);
  await f.c.toggle();
  assert.equal(f.scene, "reacting");
  assert.ok(!f.events.includes("play"));
  await f.c.toggle();
  assert.equal(f.playing, true);
});

test("failed return to watching never plays before a successful transition", async () => {
  const f = fixture();
  await f.ready();
  f.failSwitch("transition timeout");
  await f.c.toggle();
  assert.equal(f.playing, false);
  assert.equal(f.c.operation, "returning-watch");
  await f.c.toggle();
  assert.equal(f.scene, "watching");
  assert.equal(f.playing, true);
});

test("failed player command invalidates readiness and prevents further scene changes", async () => {
  const f = fixture();
  await f.ready();
  f.failPlayer("YouTube tab unavailable");
  await f.c.toggle();
  assert.equal(f.c.snapshot().armed, false);
  assert.equal(f.c.cueValid, false);
  assert.match(f.c.error, /F7/);
  assert.equal(f.scene, "reacting");
});

test("an OBS scene change event outside a transition invalidates the cue", async () => {
  const f = fixture();
  await f.ready();
  f.obs.emit("event", { type: "CurrentProgramSceneChanged", data: { sceneName: "watching" } });
  assert.equal(f.c.cueValid, false);
  assert.match(f.c.error, /scene changed/);
});

test("scene events during our own transition do not invalidate it", async () => {
  const f = fixture();
  await f.ready();
  f.obs.switchDelay = async () => { f.obs.emit("event", { type: "CurrentProgramSceneChanged", data: { sceneName: "watching" } }); };
  await f.c.toggle();
  assert.equal(f.c.cueValid, true);
  assert.equal(f.c.operation, "watching");
});

test("desktop disarm stays disabled through reconnection and hotkey acknowledgments", async () => {
  const f = fixture();
  await f.ready();
  f.c.disarm();
  f.obs.emit("connected");
  await settle();
  f.c.setHotkey(true);
  assert.equal(f.c.snapshot().armed, false);
  assert.equal(f.c.enabled, false);
  assert.equal(f.c.target, null);
  assert.equal(f.c.snapshot().cueWanted, true);
});

test("invalid new candidate cannot replace existing cue", async () => {
  const f = fixture();
  await f.ready();
  f.failPlayer("Ad is playing");
  await assert.rejects(f.c.cue({ tabId: 8, videoId: "new" }), /Ad/);
  assert.equal(f.c.target.tabId, 7);
  assert.equal(f.scene, "reacting");
  assert.equal(f.c.snapshot().armed, true);
  assert.match(f.c.notice, /Ad/);
});

test("disconnect clears cue and explicit F7 is required after reconnection", async () => {
  const f = fixture();
  await f.ready();
  f.c.detach();
  f.c.attach();
  f.obs.emit("connected");
  await settle();
  assert.equal(f.c.target, null);
  assert.equal(f.c.snapshot().armed, false);
});

test("disarm during transition cancels subsequent playback", async () => {
  const f = fixture();
  await f.ready();
  let release, entered;
  const barrier = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  f.obs.switchScene = async (next, check) => { entered(); await barrier; check(); };
  const toggling = f.c.toggle();
  await started;
  f.c.disarm();
  release();
  await toggling;
  assert.equal(f.playing, false);
  assert.equal(f.c.error, "");
  assert.equal(f.c.snapshot().armed, false);
});

test("F7 can recover disabled session and always explicitly prepares playback", async () => {
  const f = fixture();
  await f.ready();
  f.c.disarm();
  f.setPlaying(false);
  await f.c.cue(target);
  f.c.setHotkey(true);
  await f.c.toggle();
  assert.equal(f.playing, true);
});

test("F8 during a transition is queued and runs when it finishes; a second press is not stacked", async () => {
  const f = fixture();
  await f.ready();
  let release;
  const barrier = new Promise(resolve => { release = resolve; });
  f.obs.switchDelay = () => barrier;
  const first = f.c.toggle();
  await settle();
  await f.c.toggle();
  assert.equal(f.c.queued, "toggle");
  assert.match(f.c.notice, /F8 queued/);
  await f.c.toggle();
  assert.match(f.c.notice, /already queued/);
  f.obs.switchDelay = null;
  release();
  await first;
  // The queued press runs right after: watching, then back to reacting.
  for (let i = 0; i < 20 && f.c.operation !== "reacting"; i++) await settle();
  assert.equal(f.c.operation, "reacting");
  assert.equal(f.c.queued, null);
  assert.equal(f.playing, false);
  assert.deepEqual(f.events.filter(e => e.startsWith("switch:")), ["switch:watching", "switch:reacting"]);
});

test("F7 during a transition is queued too", async () => {
  const f = fixture();
  await f.ready();
  let release;
  const barrier = new Promise(resolve => { release = resolve; });
  f.obs.switchDelay = () => barrier;
  const toggling = f.c.toggle();
  await settle();
  let asked = 0;
  await f.c.pressCue(async () => { asked++; return { tabId: 9, videoId: "next" }; });
  assert.equal(f.c.queued, "cue");
  assert.equal(asked, 0);
  f.obs.switchDelay = null;
  release();
  await toggling;
  for (let i = 0; i < 20 && f.c.target?.tabId !== 9; i++) await settle();
  assert.equal(asked, 1);
  assert.equal(f.c.target.tabId, 9);
  assert.equal(f.c.operation, "cued");
});

test("F8 that cannot act says why instead of doing nothing", async () => {
  const f = fixture();
  f.obs.emit("connected");
  await settle();
  f.c.attach();
  await f.c.toggle();
  assert.match(f.c.notice, /F8: Press F7/);
});

test("an OBS outage releases F8 but keeps the cue, which is checked again on reconnect", async () => {
  const f = fixture();
  await f.ready();
  f.obs.connected = false;
  f.obs.emit("disconnected", "OBS disconnected (1006).");
  assert.equal(f.c.snapshot().hotkeyWanted, false);
  assert.equal(f.c.snapshot().state, "error");
  assert.equal(f.c.cueValid, true);
  f.obs.connected = true;
  f.obs.emit("connected");
  await settle();
  await settle();
  assert.equal(f.c.error, "");
  assert.equal(f.c.snapshot().hotkeyWanted, true);
  assert.ok(f.events.includes("status"));
});

test("a cue whose video is gone after an outage is dropped on reconnect", async () => {
  const f = fixture();
  await f.ready();
  f.obs.emit("disconnected", "OBS disconnected (1006).");
  f.failPlayer("YouTube tab unavailable");
  f.obs.emit("connected");
  await settle();
  await settle();
  assert.equal(f.c.cueValid, false);
  assert.match(f.c.error, /F7/);
});

test("the wrong scene collection is a setup error until OBS reports the right one", async () => {
  const f = fixture();
  f.setCollection("Other");
  f.obs.emit("connected");
  await settle();
  assert.equal(f.c.obsConnected, false);
  assert.match(f.c.error, /scene collection/);
  f.setCollection("Test");
  f.obs.emit("event", { type: "CurrentSceneCollectionChanged", data: { sceneCollectionName: "Test" } });
  await settle();
  await settle();
  assert.equal(f.c.obsConnected, true);
  assert.equal(f.c.error, "");
});
