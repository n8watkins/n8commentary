"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { ObsConnection, withObs, EVENT_SUBSCRIPTIONS } = require("../obs.cjs");

const hash = value => createHash("sha256").update(value).digest("base64");
const settle = () => new Promise(resolve => setImmediate(resolve));
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

// A scripted OBS WebSocket server behind a fake WebSocket class.
function fixture(options = {}) {
  const sockets = [];
  const requests = [];
  const server = {
    scene: "watching",
    transitionKind: "fade_transition",
    authentication: options.authentication || null,
    failConnect: options.failConnect || 0,
    badHello: false,
    badResult: false,
    respond: true
  };
  class FakeSocket {
    constructor(url) {
      this.url = url;
      this.listeners = {};
      this.closed = false;
      sockets.push(this);
      setImmediate(() => {
        if (server.failConnect > 0) {
          server.failConnect--;
          this.fire("error", {});
          this.fire("close", { code: 1006 });
          return;
        }
        if (server.badHello) { this.fire("message", { data: "{broken" }); return; }
        this.emit({ op: 0, d: { rpcVersion: 1, authentication: server.authentication } });
      });
    }
    addEventListener(name, fn) { this.listeners[name] = fn; }
    fire(name, value) { if (this.listeners[name] && !(this.closed && name !== "close")) this.listeners[name](value); }
    emit(message) { this.fire("message", { data: typeof message === "string" ? message : JSON.stringify(message) }); }
    close() {
      if (this.closed) return;
      this.closed = true;
      setImmediate(() => this.listeners.close && this.listeners.close({ code: 1000 }));
    }
    send(raw) {
      const message = JSON.parse(raw);
      if (message.op === 1) { this.identify = message.d; setImmediate(() => this.emit({ op: 2, d: { negotiatedRpcVersion: 1 } })); return; }
      if (message.op !== 6) return;
      const { requestId, requestType, requestData } = message.d;
      requests.push(requestType);
      if (!server.respond) return;
      setImmediate(() => {
        let data = {};
        if (requestType === "GetCurrentProgramScene") data = { currentProgramSceneName: server.scene };
        if (requestType === "GetCurrentSceneTransition") data = { transitionKind: server.transitionKind, transitionName: "Fade" };
        if (requestType === "SetCurrentProgramScene") {
          server.scene = requestData.sceneName;
          if (server.transitionKind !== "cut_transition") {
            setTimeout(() => this.emit({ op: 5, d: { eventType: "SceneTransitionVideoEnded", eventData: { transitionName: "Fade" } } }), 20);
          }
        }
        this.emit({ op: 7, d: { requestId, requestStatus: server.badResult ? null : { result: true }, responseData: data } });
      });
    }
  }
  const make = extra => new ObsConnection({
    WebSocket: FakeSocket,
    readSettings: () => ({ port: 4455, password: "secret" }),
    minDelayMs: 5,
    maxDelayMs: 40,
    requestTimeoutMs: 200,
    transitionTimeoutMs: 200,
    ...extra
  });
  return { server, sockets, requests, make, current: () => sockets[sockets.length - 1] };
}

function connected(obs) {
  return new Promise(resolve => obs.once("connected", resolve));
}

test("identifies with the event subscriptions Commentary needs and answers the auth challenge", async () => {
  const f = fixture({ authentication: { salt: "salt", challenge: "challenge" } });
  const obs = f.make();
  obs.start();
  await connected(obs);
  assert.equal(f.current().url, "ws://127.0.0.1:4455");
  assert.equal(f.current().identify.eventSubscriptions, EVENT_SUBSCRIPTIONS);
  assert.equal(f.current().identify.authentication, hash(hash("secret" + "salt") + "challenge"));
  obs.stop();
});

test("keeps one connection: many requests, no reconnects", async () => {
  const f = fixture();
  const obs = f.make();
  obs.start();
  await connected(obs);
  const results = await Promise.all([obs.request("GetCurrentProgramScene"), obs.request("GetCurrentProgramScene"), obs.request("GetCurrentProgramScene")]);
  assert.deepEqual(results.map(r => r.currentProgramSceneName), ["watching", "watching", "watching"]);
  await obs.request("GetCurrentProgramScene");
  assert.equal(f.sockets.length, 1);
  obs.stop();
});

test("reports events to listeners", async () => {
  const f = fixture();
  const obs = f.make();
  obs.start();
  await connected(obs);
  const seen = [];
  obs.on("event", event => seen.push(event));
  let exit = false;
  obs.on("exit", () => { exit = true; });
  f.current().emit({ op: 5, d: { eventType: "CurrentProgramSceneChanged", eventData: { sceneName: "reacting" } } });
  f.current().emit({ op: 5, d: { eventType: "ExitStarted" } });
  assert.deepEqual(seen.map(e => e.type), ["CurrentProgramSceneChanged", "ExitStarted"]);
  assert.equal(seen[0].data.sceneName, "reacting");
  assert.equal(exit, true);
  obs.stop();
});

test("reconnects with backoff after OBS goes away, and the backoff resets once connected", async () => {
  const f = fixture({ failConnect: 3 });
  const obs = f.make();
  const reasons = [];
  obs.on("unavailable", reason => reasons.push(reason));
  obs.start();
  await connected(obs);
  assert.equal(f.sockets.length, 4);
  assert.equal(obs.attempt, 0);
  assert.match(reasons[0], /Could not connect/);
  let lost = "";
  obs.once("disconnected", reason => { lost = reason; });
  f.current().close();
  await connected(obs);
  assert.match(lost, /OBS disconnected/);
  assert.equal(f.sockets.length, 5);
  obs.stop();
});

test("stop ends the connection and no reconnect follows", async () => {
  const f = fixture();
  const obs = f.make();
  obs.start();
  await connected(obs);
  obs.stop();
  await wait(60);
  assert.equal(f.sockets.length, 1);
  assert.equal(f.sockets[0].closed, true);
  await assert.rejects(obs.request("GetCurrentProgramScene"), /not connected|closed/);
});

test("a malformed handshake closes the transport and is retried, never entered", async () => {
  const f = fixture();
  f.server.badHello = true;
  const obs = f.make();
  const reasons = [];
  obs.on("unavailable", reason => reasons.push(reason));
  obs.start();
  await wait(30);
  assert.match(reasons[0], /invalid protocol/);
  assert.equal(f.sockets[0].closed, true);
  assert.equal(obs.connected, false);
  f.server.badHello = false;
  await connected(obs);
  obs.stop();
});

test("a malformed request result is an operation failure, not a crash", async () => {
  const f = fixture();
  const obs = f.make();
  obs.start();
  await connected(obs);
  f.server.badResult = true;
  await assert.rejects(obs.request("GetCurrentProgramScene"), /invalid request result/);
  obs.stop();
});

test("pending requests fail at once when the connection drops", async () => {
  const f = fixture();
  const obs = f.make();
  obs.start();
  await connected(obs);
  f.server.respond = false;
  const request = obs.request("GetCurrentProgramScene");
  f.current().close();
  await assert.rejects(request, /OBS disconnected/);
  obs.stop();
});

test("switching to the already-live scene succeeds without waiting for a transition", async () => {
  const f = fixture();
  const obs = f.make();
  obs.start();
  await connected(obs);
  await obs.switchScene("watching");
  assert.deepEqual(f.requests, ["GetCurrentProgramScene"]);
  obs.stop();
});

test("a fade waits for SceneTransitionVideoEnded before confirming the scene", async () => {
  const f = fixture();
  const obs = f.make();
  obs.start();
  await connected(obs);
  const started = Date.now();
  await obs.switchScene("reacting");
  assert.ok(Date.now() - started >= 15);
  assert.deepEqual(f.requests, ["GetCurrentProgramScene", "GetCurrentSceneTransition", "SetCurrentProgramScene", "GetCurrentProgramScene"]);
  obs.stop();
});

test("a cut does not wait for a transition event", async () => {
  const f = fixture();
  f.server.transitionKind = "cut_transition";
  const obs = f.make();
  obs.start();
  await connected(obs);
  await obs.switchScene("reacting");
  assert.equal(f.server.scene, "reacting");
  obs.stop();
});

test("a transition that never ends times out with a clear error", async () => {
  const f = fixture();
  const obs = f.make({ transitionTimeoutMs: 5 });
  obs.start();
  await connected(obs);
  await assert.rejects(obs.switchScene("reacting"), /did not confirm the transition/);
  obs.stop();
});

test("withObs connects once for a one-shot check and rejects when OBS is unavailable", async () => {
  const f = fixture();
  class Failing { constructor() { this.listeners = {}; setImmediate(() => { this.listeners.error({}); this.listeners.close({ code: 1006 }); }); } addEventListener(n, fn) { this.listeners[n] = fn; } close() {} }
  await assert.rejects(withObs(async () => assert.fail("must not run"), { WebSocket: Failing, readSettings: () => ({ port: 1, password: "" }) }), /Could not connect/);
  const scene = await withObs(obs => obs.request("GetCurrentProgramScene"), { WebSocket: f.make().WebSocket, readSettings: () => ({ port: 4455, password: "" }) });
  assert.equal(scene.currentProgramSceneName, "watching");
  await settle();
});
