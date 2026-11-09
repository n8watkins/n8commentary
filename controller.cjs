"use strict";
// Cue state and the F7/F8 logic. OBS is one persistent connection (obs.cjs)
// whose events keep the scene and readiness current; nothing is polled.
// A press that arrives during a transition is queued (one press) and runs
// when the transition finishes, with a notice saying so.

const RECONNECTING = "Connecting to the OBS WebSocket server...";

class CommentaryController {
  constructor({ config, obs, player, publish = () => {} }) {
    this.config = config;
    // The keys come from settings (cueKey, toggleKey); every message names them.
    this.keys = { cue: config.cueKey || "F7", toggle: config.toggleKey || "F8" };
    this.obs = obs;
    this.player = player;
    this.publish = publish;
    this.target = null;
    this.resumeTarget = null;
    this.browserConnected = false;
    this.obsConnected = false;
    this.hotkeyReady = false;
    this.cueReady = false;
    this.busy = false;
    this.stopping = false;
    this.epoch = 0;
    this.scene = null;
    this.error = "";
    this.errorKind = "";
    this.notice = "";
    this.enabled = false;
    this.cueValid = false;
    this.operation = "idle";
    this.resumeOnWatch = false;
    this.disarmReason = "";
    this.queued = null;
    this.validating = null;
    if (obs) this.watch(obs);
  }

  // OBS events drive readiness: (re)connected means validate the scene
  // collection and scenes; a program scene change outside our own
  // transition invalidates the cue; a lost connection is shown at once.
  watch(obs) {
    obs.on("connected", () => { void this.revalidate(); });
    obs.on("disconnected", reason => this.obsLost(reason));
    obs.on("unavailable", reason => this.obsLost(reason));
    obs.on("exit", () => this.obsLost("OBS is closing."));
    obs.on("event", event => this.obsEvent(event));
  }

  // A WebSocket outage is not an OBS exit: F8 is released (it cannot act)
  // but the cue is kept, and checked again when the connection is back.
  obsLost(reason) {
    if (this.stopping) return;
    this.obsConnected = false;
    this.hotkeyReady = false;
    this.error = reason || RECONNECTING;
    this.errorKind = "connection";
    this.update();
  }

  obsEvent(event) {
    if (this.stopping) return;
    if (event.type === "CurrentProgramSceneChanged") {
      this.scene = event.data.sceneName || this.scene;
      if (!this.busy) this.checkScene();
      this.update();
    } else if (["CurrentSceneCollectionChanged", "SceneListChanged", "SceneNameChanged", "SceneRemoved"].includes(event.type)) {
      void this.revalidate();
    }
  }

  // The scene OBS should be showing for the current operation.
  expectedScene() {
    if (this.operation === "watching") return this.config.watchingScene;
    if (this.operation === "cued" || this.operation === "reacting") return this.config.reactingScene;
    return null;
  }

  checkScene() {
    if (!this.cueValid || !this.target) return;
    const expected = this.expectedScene();
    if (expected && this.scene && this.scene !== expected) this.invalidate("OBS scene changed. Press " + this.keys.cue + " to cue again.");
  }

  async revalidate() {
    if (this.stopping) return;
    if (this.validating) return this.validating;
    this.validating = (async () => {
      try {
        await this.validate(this.obs);
        const { currentProgramSceneName } = await this.obs.request("GetCurrentProgramScene");
        if (this.stopping) return;
        this.scene = currentProgramSceneName;
        this.obsConnected = true;
        if (this.errorKind === "connection" || this.errorKind === "setup") { this.error = ""; this.errorKind = ""; }
        if (!this.busy) this.checkScene();
        // A cue kept through an outage counts only once its video answers.
        if (this.cueValid && this.target && !this.busy) {
          const epoch = this.epoch;
          try { await this.player("status", this.target); }
          catch (error) { if (epoch === this.epoch && !this.busy && !this.stopping) this.invalidate(error.message + " Press " + this.keys.cue + " to cue."); }
        }
      } catch (error) {
        if (this.stopping) return;
        this.obsConnected = false;
        this.hotkeyReady = false;
        this.error = error.message;
        this.errorKind = this.obs.connected ? "setup" : "connection";
      } finally {
        this.validating = null;
        this.update();
      }
    })();
    return this.validating;
  }

  snapshot() {
    const available = this.browserConnected && this.obsConnected && !this.stopping;
    const wanted = available && this.enabled && this.cueValid && !!this.target;
    const armed = wanted && this.hotkeyReady && !this.error && !this.busy;
    const nextAction = this.keys.toggle + (this.operation === "watching" || this.operation === "entering-reaction" ? " to react" : " to watch");
    const state = this.stopping ? "stopping" : this.error ? "error" : this.busy ? "busy" : armed ? "armed" : wanted ? "arming" : !this.obsConnected ? "starting" : "waiting";
    let message;
    if (this.error) message = this.error;
    else if (this.busy) message = "Preparing " + (this.operation === "cueing" ? "video" : "scene") + "...";
    else if (armed) message = (this.operation === "cued" ? "Cued. " : "") + nextAction;
    else if (wanted) message = "Registering " + this.keys.toggle + "...";
    else if (!this.obsConnected) message = RECONNECTING;
    else if (!this.browserConnected) message = "Waiting for the Chrome extension to connect.";
    else message = this.keys.cue + " in Chrome cues the YouTube video in front.";
    return {
      state, phase: state, message, text: message, armed, hotkeyWanted: wanted,
      cueWanted: available, cueReady: this.cueReady, hotkeyReady: this.hotkeyReady,
      obsConnected: this.obsConnected, browserConnected: this.browserConnected,
      target: this.target, scene: this.scene, error: this.error, enabled: this.enabled,
      cueValid: this.cueValid, operation: this.operation, busy: this.busy, nextAction,
      keys: this.keys, queued: this.queued || "", notice: this.notice || "", disarmReason: this.disarmReason || ""
    };
  }

  update() { this.publish(this.snapshot()); }

  attach() {
    this.browserConnected = true;
    this.update();
  }

  detach() {
    this.browserConnected = false;
    this.cueReady = false;
    this.disarm("disconnected");
  }

  disarm(reason = "disabled") {
    this.epoch++;
    this.enabled = false;
    this.cueValid = false;
    this.target = null;
    this.resumeTarget = null;
    this.resumeOnWatch = false;
    this.operation = "idle";
    this.hotkeyReady = false;
    this.error = "";
    this.errorKind = "";
    this.queued = null;
    this.disarmReason = reason;
    this.update();
  }

  invalidate(message = "Video changed. Press " + this.keys.cue + " to cue.") {
    this.disarm("invalidated");
    this.error = message;
    this.errorKind = "video";
    this.update();
  }

  stop() {
    this.stopping = true;
    this.disarm("stopped");
  }

  // A key conflict is an error until the key registers after all.
  setHotkey(ready, error) {
    this.hotkeyReady = !!ready;
    if (error) { this.error = error; this.errorKind = "hotkey"; }
    else if (ready && this.errorKind === "hotkey") { this.error = ""; this.errorKind = ""; }
    this.update();
  }

  setCueHotkey(ready, error) {
    this.cueReady = !!ready;
    if (error) { this.error = error; this.errorKind = "hotkey"; }
    else if (ready && this.errorKind === "hotkey") { this.error = ""; this.errorKind = ""; }
    this.update();
  }

  async validate(obs) {
    const { currentSceneCollectionName } = await obs.request("GetSceneCollectionList");
    if (currentSceneCollectionName !== this.config.sceneCollection) throw new Error("Select the " + this.config.sceneCollection + " scene collection in OBS.");
    const { scenes } = await obs.request("GetSceneList");
    for (const name of [this.config.watchingScene, this.config.reactingScene]) {
      if (!scenes.some(scene => scene.sceneName === name)) throw new Error("OBS scene missing: " + name + ". Check Commentary settings.");
    }
  }

  // A press while a transition runs is remembered (one press) and runs as
  // soon as it finishes; a second press while one waits is not stacked.
  queue(kind, label) {
    if (this.queued === kind) {
      this.notice = label + " is already queued.";
    } else {
      this.queued = kind;
      this.notice = label + " queued: it runs when the current transition finishes.";
    }
    this.update();
  }

  runQueued() {
    const kind = this.queued;
    if (!kind || this.busy || this.stopping) return;
    this.queued = null;
    this.notice = "";
    setImmediate(() => {
      if (kind === "toggle") void this.toggle();
      else if (kind === "cue" && this.cueRequest) void this.cueRequest();
    });
  }

  // F7 from the supervisor: getTarget asks Chrome for the focused video.
  async pressCue(getTarget) {
    if (this.stopping) return;
    this.cueRequest = () => this.pressCue(getTarget);
    if (this.busy) { this.queue("cue", this.keys.cue); return; }
    try {
      const target = await getTarget();
      await this.cue(target);
    } catch (error) {
      if (!this.stopping && !this.error && !/cancelled|disarmed or disconnected/i.test(error.message)) this.notice = error.message;
      this.update();
    }
  }

  async cue(target) {
    if (this.stopping) throw new Error("Commentary is stopping.");
    if (this.busy) throw new Error("Commentary is busy. Try " + this.keys.cue + " again after the transition.");
    if (!this.browserConnected) throw new Error("Connect the Chrome extension first.");
    if (!target || !Number.isInteger(target.tabId) || typeof target.videoId !== "string" || !target.videoId) throw new Error("Open a YouTube video and press " + this.keys.cue + ".");
    this.busy = true;
    let replacing = false;
    let epoch = this.epoch;
    const check = () => { if (epoch !== this.epoch || this.stopping) throw new Error("Cue cancelled."); };
    try {
      // Invalid candidates leave an existing cue untouched.
      await this.player("status", target);
      check();
      await this.validate(this.obs);
      check();
      epoch = ++this.epoch;
      replacing = true;
      this.target = target;
      this.enabled = false;
      this.cueValid = false;
      this.resumeOnWatch = false;
      this.resumeTarget = null;
      this.operation = "cueing";
      this.update();
      const paused = await this.player("pause", target);
      check();
      if (paused.playing) throw new Error("YouTube did not confirm pause.");
      await this.obs.switchScene(this.config.reactingScene, check);
      check();
      this.scene = this.config.reactingScene;
      this.obsConnected = true;
      this.cueValid = true;
      this.enabled = true;
      this.resumeOnWatch = true;
      this.operation = "cued";
      this.error = "";
      this.errorKind = "";
      this.notice = "";
    } catch (error) {
      if (epoch === this.epoch && !this.stopping) {
        if (replacing) { this.error = error.message; this.errorKind = "cue"; this.cueValid = false; this.enabled = false; }
        else this.notice = error.message;
      }
      throw error;
    } finally {
      this.busy = false;
      this.update();
      this.runQueued();
    }
  }

  // Why F8 cannot act right now, or "" when it can.
  toggleBlocker() {
    if (this.stopping) return "Commentary is stopping.";
    if (!this.obsConnected) return "OBS is not connected.";
    if (!this.browserConnected) return "The Chrome extension is not connected.";
    if (!this.enabled || !this.cueValid || !this.target) return "Press " + this.keys.cue + " on a YouTube video first.";
    if (!this.hotkeyReady) return this.keys.toggle + " is not registered yet.";
    return "";
  }

  async toggle() {
    if (this.busy) { this.queue("toggle", this.keys.toggle); return; }
    const blocker = this.toggleBlocker();
    if (blocker) { this.notice = this.keys.toggle + ": " + blocker; this.update(); return; }
    this.busy = true;
    this.notice = "";
    const epoch = this.epoch;
    const check = () => { if (epoch !== this.epoch || this.stopping) throw new Error("Commentary action cancelled."); };
    const player = async action => {
      try {
        const result = await this.player(action, this.target);
        check();
        return result;
      } catch (error) {
        if (epoch === this.epoch) this.invalidate(error.message + " Press " + this.keys.cue + " to cue.");
        throw error;
      }
    };
    try {
      await this.validate(this.obs);
      check();
      const scene = (await this.obs.request("GetCurrentProgramScene")).currentProgramSceneName;
      check();
      if (![this.config.watchingScene, this.config.reactingScene].includes(scene)) throw new Error("OBS scene changed. Press " + this.keys.cue + " to cue.");
      if (this.operation === "watching" || this.operation === "entering-reaction") {
        const firstAttempt = this.operation === "watching";
        const paused = await player("pause");
        if (paused.playing) throw new Error("YouTube is still playing.");
        if (firstAttempt) this.resumeOnWatch = !!paused.wasPlaying;
        this.operation = "entering-reaction";
        this.update();
        await this.obs.switchScene(this.config.reactingScene, check);
        check();
        this.scene = this.config.reactingScene;
        this.operation = "reacting";
      } else {
        await player("status");
        this.operation = "returning-watch";
        this.update();
        await this.obs.switchScene(this.config.watchingScene, check);
        check();
        this.scene = this.config.watchingScene;
        this.operation = "resume-pending";
        if (this.resumeOnWatch) {
          const result = await player("play");
          if (!result.playing) throw new Error("YouTube did not confirm playback.");
        }
        this.resumeOnWatch = false;
        this.operation = "watching";
      }
      this.error = "";
      this.errorKind = "";
    } catch (error) {
      if (epoch === this.epoch && !this.stopping) { this.error = error.message; this.errorKind = "transition"; }
    } finally {
      this.busy = false;
      this.update();
      this.runQueued();
    }
  }
}

module.exports = { CommentaryController };
