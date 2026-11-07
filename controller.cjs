"use strict";
class CommentaryController {
  constructor({ config, withObs, player, publish = () => {} }) {
    Object.assign(this, { config, withObs, player, publish, target: null, resumeTarget: null,
      browserConnected: false, obsConnected: false, hotkeyReady: false, cueReady: false,
      busy: false, stopping: false, epoch: 0, scene: null, error: "", errorKind: "",
      enabled: false, cueValid: false, operation: "idle", resumeOnWatch: false });
  }
  snapshot() {
    const available = this.browserConnected && this.obsConnected && !this.stopping;
    const wanted = available && this.enabled && this.cueValid && !!this.target;
    const armed = wanted && this.hotkeyReady && !this.error && !this.busy;
    const nextAction = this.operation === "watching" || this.operation === "entering-reaction" ? "F8 to react" : "F8 to watch";
    const state = this.stopping ? "stopping" : this.error ? "error" : this.busy ? "busy" : armed ? "armed" : wanted ? "arming" : !this.obsConnected ? "starting" : "waiting";
    const message = this.error || (this.busy ? "Preparing " + (this.operation === "cueing" ? "video" : "scene") + "…" : armed ? (this.operation === "cued" ? "Cued — " : "") + nextAction : wanted ? "Registering F8…" : !this.obsConnected ? "Waiting for OBS WebSocket…" : !this.browserConnected ? "Open the Commentary extension to connect." : "F7 to cue the current YouTube video.");
    return { state, phase: state, message, text: message, armed, hotkeyWanted: wanted,
      cueWanted: available, cueReady: this.cueReady, hotkeyReady: this.hotkeyReady,
      obsConnected: this.obsConnected, browserConnected: this.browserConnected,
      target: this.target, scene: this.scene, error: this.error, enabled: this.enabled,
      cueValid: this.cueValid, operation: this.operation, busy: this.busy, nextAction,
      notice: this.notice || "", disarmReason: this.disarmReason || "" };
  }
  update() { this.publish(this.snapshot()); }
  attach() { this.browserConnected = true; this.update(); }
  detach() { this.browserConnected = false; this.cueReady = false; this.disarm("disconnected"); }
  disarm(reason = "disabled") {
    this.epoch++; this.enabled = false; this.cueValid = false; this.target = null;
    this.resumeTarget = null; this.resumeOnWatch = false; this.operation = "idle";
    this.hotkeyReady = false; this.error = ""; this.errorKind = ""; this.disarmReason = reason; this.update();
  }
  invalidate(message = "Video changed — press F7 to cue.") {
    this.disarm("invalidated"); this.error = message; this.errorKind = "video"; this.update();
  }
  stop() { this.stopping = true; this.disarm("stopped"); }
  setHotkey(ready, error) { this.hotkeyReady = !!ready; if (error) { this.error = error; this.errorKind = "hotkey"; } this.update(); }
  setCueHotkey(ready, error) { this.cueReady = !!ready; if (error) { this.error = error; this.errorKind = "hotkey"; } this.update(); }
  async validate(obs) {
    const { currentSceneCollectionName } = await obs.request("GetSceneCollectionList");
    if (currentSceneCollectionName !== this.config.sceneCollection) throw new Error("Select the " + this.config.sceneCollection + " scene collection in OBS.");
    const { scenes } = await obs.request("GetSceneList");
    for (const name of [this.config.watchingScene, this.config.reactingScene]) if (!scenes.some(s => s.sceneName === name)) throw new Error("OBS scene missing: " + name + ". Check Commentary settings.");
  }
  async health() {
    if (this.stopping || this.busy) return;
    const epoch = this.epoch;
    try {
      const scene = await this.withObs(async obs => { await this.validate(obs); return (await obs.request("GetCurrentProgramScene")).currentProgramSceneName; });
      if (epoch !== this.epoch || this.busy || this.stopping) return;
      this.scene = scene; this.obsConnected = true;
      if (this.errorKind === "connection") { this.error = ""; this.errorKind = ""; }
      if (this.cueValid && this.target) {
        try { await this.player("status", this.target); }
        catch (error) { if (epoch === this.epoch && !this.busy && !this.stopping) this.invalidate(error.message + " Press F7 to cue."); return; }
        if (epoch !== this.epoch || this.busy || this.stopping) return;
        const expected = this.operation === "watching" ? this.config.watchingScene : ["cued", "reacting"].includes(this.operation) ? this.config.reactingScene : null;
        if (expected && scene !== expected) this.invalidate("OBS scene changed — press F7 to cue again.");
      }
    } catch (error) {
      if (epoch !== this.epoch || this.busy || this.stopping) return;
      this.obsConnected = false; this.hotkeyReady = false; this.error = error.message; this.errorKind = "connection";
    }
    this.update();
  }
  async cue(target) {
    if (this.stopping || this.busy) throw new Error("Commentary is busy. Try F7 again after the transition.");
    if (!this.browserConnected) throw new Error("Connect the Chrome extension first.");
    if (!target || !Number.isInteger(target.tabId) || typeof target.videoId !== "string" || !target.videoId) throw new Error("Open a YouTube video and press F7.");
    this.busy = true;
    let replacing = false;
    let epoch = this.epoch;
    const check = () => { if (epoch !== this.epoch || this.stopping) throw new Error("Cue cancelled."); };
    try {
      // Invalid candidates leave an existing cue untouched.
      await this.player("status", target); check();
      await this.withObs(async obs => {
        await this.validate(obs); check();
        epoch = ++this.epoch;
        replacing = true;
        this.target = target; this.enabled = false; this.cueValid = false;
        this.resumeOnWatch = false; this.resumeTarget = null; this.operation = "cueing"; this.update();
        const paused = await this.player("pause", target); check();
        if (paused.playing) throw new Error("YouTube did not confirm pause.");
        await obs.switchScene(this.config.reactingScene, check); check();
        this.scene = this.config.reactingScene; this.obsConnected = true; this.cueValid = true;
        this.enabled = true; this.resumeOnWatch = true; this.operation = "cued";
        this.error = ""; this.errorKind = ""; this.notice = "";
      });
    } catch (error) {
      if (epoch === this.epoch && !this.stopping) {
        if (replacing) { this.error = error.message; this.errorKind = "cue"; this.cueValid = false; this.enabled = false; }
        else this.notice = error.message;
      }
      throw error;
    } finally { this.busy = false; this.update(); }
  }
  async toggle() {
    if (!this.enabled || !this.cueValid || !this.target || !this.browserConnected || !this.obsConnected || !this.hotkeyReady || this.busy || this.stopping) return;
    this.busy = true; const epoch = this.epoch;
    const check = () => { if (epoch !== this.epoch || this.stopping) throw new Error("Commentary action cancelled."); };
    const player = async action => {
      try { const result = await this.player(action, this.target); check(); return result; }
      catch (error) { if (epoch === this.epoch) this.invalidate(error.message + " Press F7 to cue."); throw error; }
    };
    try {
      await this.withObs(async obs => {
        await this.validate(obs); check();
        const scene = (await obs.request("GetCurrentProgramScene")).currentProgramSceneName; check();
        if (![this.config.watchingScene, this.config.reactingScene].includes(scene)) throw new Error("OBS scene changed — press F7 to cue.");
        if (this.operation === "watching" || this.operation === "entering-reaction") {
          const firstAttempt = this.operation === "watching";
          const paused = await player("pause");
          if (paused.playing) throw new Error("YouTube is still playing.");
          if (firstAttempt) this.resumeOnWatch = !!paused.wasPlaying;
          this.operation = "entering-reaction"; this.update();
          await obs.switchScene(this.config.reactingScene, check); check();
          this.scene = this.config.reactingScene; this.operation = "reacting";
        } else {
          await player("status");
          this.operation = "returning-watch"; this.update();
          await obs.switchScene(this.config.watchingScene, check); check();
          this.scene = this.config.watchingScene; this.operation = "resume-pending";
          if (this.resumeOnWatch) { const result = await player("play"); if (!result.playing) throw new Error("YouTube did not confirm playback."); }
          this.resumeOnWatch = false; this.operation = "watching";
        }
      });
      this.error = ""; this.errorKind = "";
    } catch (error) { if (epoch === this.epoch && !this.stopping) { this.error = error.message; this.errorKind = "transition"; } }
    finally { this.busy = false; this.update(); }
  }
}
module.exports = { CommentaryController };
