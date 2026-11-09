"use strict";
// One persistent OBS WebSocket (v5) connection for the controller's whole
// life. It subscribes to the events Commentary acts on, reconnects with
// backoff when OBS or its WebSocket server goes away, and multiplexes
// requests by id. It replaces opening, authenticating and closing a new
// connection every 1.5 s.
const fs = require("node:fs");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { createHash, randomUUID } = require("node:crypto");

const hash = value => createHash("sha256").update(value).digest("base64");

// Event subscription bits: General (ExitStarted), Config (scene collection
// changes), Scenes (program scene and scene list changes) and Transitions
// (SceneTransitionVideoEnded).
const EVENT_SUBSCRIPTIONS = (1 << 0) | (1 << 1) | (1 << 2) | (1 << 4);
const REQUEST_TIMEOUT_MS = 3000;
const TRANSITION_TIMEOUT_MS = 8000;
const MAX_MESSAGE_LENGTH = 1024 * 1024;

// The WebSocket port and password come from OBS's own settings, read on
// every connection attempt (never logged or sent anywhere else).
function readObsSettings() {
  const file = path.join(process.env.APPDATA || "", "obs-studio", "plugin_config", "obs-websocket", "config.json");
  const settings = JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, ""));
  return { port: settings.server_port || 4455, password: settings.server_password || "" };
}

class ObsConnection extends EventEmitter {
  constructor(options = {}) {
    super();
    this.readSettings = options.readSettings || readObsSettings;
    this.WebSocket = options.WebSocket || globalThis.WebSocket;
    this.minDelayMs = options.minDelayMs ?? 500;
    this.maxDelayMs = options.maxDelayMs ?? 10000;
    this.requestTimeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
    this.transitionTimeoutMs = options.transitionTimeoutMs ?? TRANSITION_TIMEOUT_MS;
    this.socket = null;
    this.connected = false;
    this.stopped = true;
    this.attempt = 0;
    this.retryTimer = null;
    this.pending = new Map();
    this.waiters = new Set();
    this.lastError = "";
  }

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    this.connect();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.drop(new Error("OBS connection closed."));
  }

  connect() {
    if (this.stopped || this.socket) return;
    let settings;
    try {
      settings = this.readSettings();
    } catch {
      this.fail("Turn on the OBS WebSocket server (Tools > WebSocket Server Settings).");
      return;
    }
    let socket;
    try {
      socket = new this.WebSocket("ws://127.0.0.1:" + settings.port);
    } catch {
      this.fail("Could not connect to the OBS WebSocket server.");
      return;
    }
    this.socket = socket;
    const handshake = setTimeout(() => this.close(socket, "OBS did not answer the WebSocket handshake."), this.requestTimeoutMs);
    socket.addEventListener("message", event => {
      if (this.socket !== socket) return;
      let message;
      try {
        if (typeof event.data !== "string" || event.data.length > MAX_MESSAGE_LENGTH) throw new Error("size");
        message = JSON.parse(event.data);
        if (!message || !Number.isInteger(message.op) || !message.d || typeof message.d !== "object") throw new Error("shape");
      } catch {
        this.close(socket, "OBS returned an invalid protocol message. Check its WebSocket server.");
        return;
      }
      this.handle(socket, message, settings, handshake);
    });
    socket.addEventListener("error", () => this.close(socket, "Could not connect to the OBS WebSocket server."));
    socket.addEventListener("close", event => {
      clearTimeout(handshake);
      const reason = event && event.code === 4009 ? "OBS rejected the WebSocket password." : "OBS disconnected (" + (event ? event.code : "closed") + ").";
      this.close(socket, reason);
    });
  }

  handle(socket, message, settings, handshake) {
    const { op, d } = message;
    if (op === 0) {
      const identify = { rpcVersion: 1, eventSubscriptions: EVENT_SUBSCRIPTIONS };
      if (d.authentication) {
        const { salt, challenge } = d.authentication;
        identify.authentication = hash(hash(settings.password + salt) + challenge);
      }
      this.send(socket, { op: 1, d: identify });
    } else if (op === 2) {
      clearTimeout(handshake);
      this.connected = true;
      this.attempt = 0;
      this.lastError = "";
      this.emit("connected");
    } else if (op === 5) {
      const event = { type: d.eventType, data: d.eventData || {} };
      for (const waiter of [...this.waiters]) waiter.offer(event);
      if (event.type === "ExitStarted") this.emit("exit");
      this.emit("event", event);
    } else if (op === 7) {
      const item = this.pending.get(d.requestId);
      if (!item) return;
      this.pending.delete(d.requestId);
      clearTimeout(item.timer);
      if (!d.requestStatus || typeof d.requestStatus.result !== "boolean") item.reject(new Error("OBS returned an invalid request result."));
      else if (!d.requestStatus.result) item.reject(new Error(d.requestStatus.comment || item.type + " failed."));
      else item.resolve(d.responseData || {});
    }
  }

  send(socket, message) {
    try {
      socket.send(JSON.stringify(message));
    } catch {
      this.close(socket, "OBS disconnected.");
    }
  }

  // Ends one connection: rejects everything waiting on it, then schedules
  // the next attempt (500 ms, doubling up to 10 s) unless stopped.
  close(socket, reason) {
    if (this.socket !== socket) return;
    this.drop(new Error(reason));
    try { socket.close(); } catch { /* already closed */ }
    this.fail(reason);
  }

  drop(error) {
    const socket = this.socket;
    const wasConnected = this.connected;
    this.socket = null;
    this.connected = false;
    for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(error); }
    this.pending.clear();
    for (const waiter of [...this.waiters]) waiter.cancel(error);
    if (socket) { try { socket.close(); } catch { /* already closed */ } }
    if (wasConnected) this.emit("disconnected", error.message);
  }

  fail(reason) {
    if (reason !== this.lastError) this.emit("unavailable", reason);
    this.lastError = reason;
    if (this.stopped || this.retryTimer) return;
    const delay = Math.min(this.maxDelayMs, this.minDelayMs * 2 ** this.attempt);
    this.attempt++;
    this.retryTimer = setTimeout(() => { this.retryTimer = null; this.connect(); }, delay);
  }

  request(requestType, requestData) {
    if (!this.connected || !this.socket) return Promise.reject(new Error(this.lastError || "OBS is not connected."));
    const requestId = randomUUID();
    const socket = this.socket;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error("OBS did not respond in time."));
      }, this.requestTimeoutMs);
      this.pending.set(requestId, { resolve, reject, timer, type: requestType });
      this.send(socket, { op: 6, d: { requestId, requestType, requestData } });
    });
  }

  // Resolves with the first event that matches, registered before the
  // request that causes it so the event cannot be missed.
  waitForEvent(matches, timeoutMs, timeoutMessage) {
    let waiter;
    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.waiters.delete(waiter); reject(new Error(timeoutMessage)); }, timeoutMs);
      waiter = {
        offer: event => { if (matches(event)) { clearTimeout(timer); this.waiters.delete(waiter); resolve(event); } },
        cancel: error => { clearTimeout(timer); this.waiters.delete(waiter); reject(error); }
      };
      this.waiters.add(waiter);
    });
    return { promise, cancel: () => waiter.cancel(new Error("cancelled")) };
  }

  async switchScene(sceneName, check = () => {}) {
    check();
    const current = await this.request("GetCurrentProgramScene");
    check();
    // OBS does not emit a transition event when the target is already live.
    if (current.currentProgramSceneName === sceneName) return;
    const { transitionKind, transitionName } = await this.request("GetCurrentSceneTransition");
    check();
    const ended = transitionKind === "cut_transition" ? null : this.waitForEvent(
      event => event.type === "SceneTransitionVideoEnded" && (!transitionName || event.data.transitionName === transitionName),
      this.transitionTimeoutMs, "OBS did not confirm the transition finished.");
    ended?.promise.catch(() => {});
    try {
      await this.request("SetCurrentProgramScene", { sceneName });
    } catch (error) {
      ended?.cancel();
      throw error;
    }
    if (ended) await ended.promise;
    check();
    const after = await this.request("GetCurrentProgramScene");
    if (after.currentProgramSceneName !== sceneName) throw new Error("OBS did not reach " + sceneName + ".");
  }
}

// One-shot use (check-setup.cjs): connect, run, disconnect. The first
// failed attempt rejects instead of retrying.
function withObs(run, options = {}) {
  return new Promise((resolve, reject) => {
    const obs = new ObsConnection(options);
    obs.once("connected", () => {
      Promise.resolve().then(() => run(obs)).then(resolve, reject).finally(() => obs.stop());
    });
    obs.once("unavailable", reason => { obs.stop(); reject(new Error(reason)); });
    obs.start();
  });
}

module.exports = { ObsConnection, withObs, readObsSettings, EVENT_SUBSCRIPTIONS };
