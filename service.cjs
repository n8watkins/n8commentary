"use strict";
// The Commentary controller: cue state, F7/F8 logic and the OBS connection.
// It listens on a named pipe for two kinds of clients, each authenticated
// with its own 256-bit token from runtime\endpoint.json: the supervisor
// (n8commentary.ps1, one persistent connection that sends key presses and
// receives every status change) and the Chrome native host (host.cjs).
// Status is written to runtime\state.json only when it changes, for Traybay.
const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const { randomUUID, randomBytes, timingSafeEqual } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { root, loadConfig, getPipeName } = require("./config.cjs");
const { lineDecoder } = require("./protocol.cjs");
const { ObsConnection } = require("./obs.cjs");
const { CommentaryController } = require("./controller.cjs");

const protocolVersion = 2;
const parentPid = Number(process.argv[2]);
if (!Number.isInteger(parentPid) || parentPid <= 0) throw new Error("Start Commentary through n8commentary.ps1.");
const directory = path.join(root, "runtime");
const logDir = path.join(root, "logs");
const statePath = path.join(directory, "state.json");
const endpointPath = path.join(directory, "endpoint.json");
const version = readVersion();

function readVersion() {
  try { return JSON.parse(fs.readFileSync(path.join(root, "release.json"), "utf8")).desktopVersion || "unknown"; }
  catch { return "unknown"; }
}

function log(text) {
  try {
    const file = path.join(logDir, "controller.log");
    try { if (fs.statSync(file).size > 1024 * 1024) fs.renameSync(file, file + ".1"); } catch { /* no log yet */ }
    fs.appendFileSync(file, new Date().toISOString() + " " + text + "\n");
  } catch { /* logging must never take the controller down */ }
}

// A crash is logged with its stack before the process exits, so a stopped
// controller always leaves a reason behind (the supervisor also copies
// stderr into its own log).
let crashed = false;
function crash(kind, error) {
  if (crashed) return;
  crashed = true;
  log("Crash (" + kind + "): " + (error && error.stack ? error.stack : String(error)));
  try { process.stderr.write("Commentary controller " + kind + ": " + (error && error.message ? error.message : String(error)) + "\n"); } catch { /* stderr closed */ }
  process.exitCode = 1;
  setTimeout(() => process.exit(1), 50);
}
process.on("uncaughtException", error => crash("uncaught exception", error));
process.on("unhandledRejection", error => crash("unhandled rejection", error));

fs.mkdirSync(directory, { recursive: true });
fs.mkdirSync(logDir, { recursive: true });
// Capabilities must never inherit access from a broadly readable folder. The
// supervisor protects runtime\ in-process before starting the controller and
// says so; started any other way (tests), the controller does it itself.
if (process.platform === "win32" && process.env.N8_COMMENTARY_RUNTIME_PROTECTED !== "1") {
  const encodedPath = Buffer.from(directory, "utf8").toString("base64");
  const protect = `$ErrorActionPreference='Stop'; $p=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedPath}')); $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User; $acl=New-Object Security.AccessControl.DirectorySecurity; $acl.SetOwner($sid); $acl.SetAccessRuleProtection($true,$false); foreach($id in @($sid,[Security.Principal.SecurityIdentifier]::new('S-1-5-18'))) { $rule=[Security.AccessControl.FileSystemAccessRule]::new($id,'FullControl','ContainerInherit,ObjectInherit','None','Allow'); $acl.AddAccessRule($rule) }; [IO.Directory]::SetAccessControl($p,$acl)`;
  execFileSync("powershell.exe", ["-NoProfile", "-EncodedCommand", Buffer.from(protect, "utf16le").toString("base64")], { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
} else if (process.platform !== "win32") {
  fs.chmodSync(directory, 0o700);
}

// Leftovers of a write that was interrupted (a crash between write and
// rename) are removed; they hold nothing that is still current.
for (const name of fs.readdirSync(directory)) {
  if (/^state\.json\..+\.tmp$/.test(name)) fs.rmSync(path.join(directory, name), { force: true });
}

// Replace rather than truncate an older endpoint that might have inherited a
// broader ACL before runtime protection was installed.
fs.rmSync(endpointPath, { force: true });
const instanceId = randomUUID();
const pipeName = getPipeName() + "-" + randomBytes(12).toString("hex");
const supervisorToken = randomBytes(32).toString("hex");
const browserToken = randomBytes(32).toString("hex");
let browser = null;
// The native host's pid (Chrome starts it), so Traybay can say what it uses.
let hostPid = 0;
let supervisor = null;
// Started (or adopted) by Traybay with -NoTray: Traybay may force-stop it.
let managed = process.env.N8_COMMENTARY_MANAGED === "1";
let shuttingDown = false;
const pending = new Map();
const clients = new Set();

function write(socket, message) {
  if (socket && !socket.destroyed && socket.writable) socket.write(JSON.stringify(message) + "\n");
}

// Windows refuses to replace a file another process has open (Traybay reads
// state.json), so the rename is retried briefly. If it still fails the
// write is retried shortly after; a newer status replaces it anyway.
const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));
let lastWritten = "";
let pendingWrite = null;
let retryTimer = null;
let writeFailing = false;
function writeState(json) {
  pendingWrite = json;
  const temp = statePath + "." + process.pid + ".tmp";
  try {
    fs.writeFileSync(temp, json);
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(temp, statePath);
        break;
      } catch (error) {
        if (attempt >= 4 || !["EPERM", "EBUSY", "EACCES"].includes(error.code)) throw error;
        Atomics.wait(sleepBuffer, 0, 0, 15);
      }
    }
    lastWritten = json;
    pendingWrite = null;
    if (writeFailing) { writeFailing = false; log("Status saved again"); }
  } catch (error) {
    try { fs.rmSync(temp, { force: true }); } catch { /* best effort */ }
    if (!writeFailing) log("Could not save status (" + (error.code || error.message) + "); retrying");
    writeFailing = true;
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => { if (pendingWrite) writeState(pendingWrite); }, 250);
  }
}

let lastPublished = "";
let current = null;
function publish(snapshot, extra = {}) {
  if (shuttingDown && extra.state !== "stopped") return;
  const state = { schemaVersion: 2, protocolVersion, version, pid: parentPid, controllerPid: process.pid, hostPid, instanceId, managed, ...snapshot, ...extra };
  // Only a real change is written and pushed; nothing is rewritten on a timer.
  const key = JSON.stringify(state);
  if (key === lastPublished) return;
  lastPublished = key;
  const stamped = { ...state, updatedAt: new Date().toISOString() };
  current = stamped;
  const json = JSON.stringify(stamped);
  if (json !== lastWritten) writeState(json);
  write(browser, { type: "status", ...stamped });
  write(supervisor, { type: "status", ...stamped });
}

// A client that just connected (or asks again) gets the current status for
// itself; the others already have it.
function sendCurrent(socket) {
  if (current) write(socket, { type: "status", ...current });
}

function cancelPlayers() {
  for (const item of pending.values()) {
    clearTimeout(item.timer);
    item.reject(new Error("Commentary was disarmed or disconnected."));
  }
  pending.clear();
}

function player(action, target) {
  if (!browser || browser.destroyed) return Promise.reject(new Error("The Chrome extension is disconnected."));
  const id = randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error("Chrome did not confirm " + action + "."));
    }, 3000);
    pending.set(id, { resolve, reject, timer, action });
    write(browser, { type: "player", id, action, target });
  });
}

const obs = new ObsConnection();
const controller = new CommentaryController({ config: loadConfig(), obs, player, publish });

function shutdown(reason = "requested") {
  if (shuttingDown) return;
  shuttingDown = true;
  controller.stop();
  cancelPlayers();
  obs.stop();
  const message = reason === "obs-closed" ? "OBS closed. Commentary stopped." : "Commentary stopped.";
  publish(controller.snapshot(), { state: "stopped", phase: "stopped", message, text: controller.keys.cue + " and " + controller.keys.toggle + " are released.", stopReason: reason });
  for (const client of clients) client.end();
  try {
    const old = JSON.parse(fs.readFileSync(endpointPath, "utf8"));
    if (old.instanceId === instanceId) fs.unlinkSync(endpointPath);
  } catch { /* already gone */ }
  server.close();
  log("Stopped: " + reason);
  setTimeout(() => process.exit(0), 150);
}

function authorized(message, token) {
  if (message.protocolVersion !== protocolVersion || typeof message.token !== "string") return false;
  const supplied = Buffer.from(message.token);
  const expected = Buffer.from(token);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

function refuse(socket, message) {
  write(socket, { type: "status", protocolVersion, state: "error", armed: false, error: message, message });
  socket.end();
}

// Commands from the supervisor, on its persistent connection or a one-shot
// authenticated connection.
function control(message) {
  const action = message.action;
  if (action === "toggle") void controller.toggle();
  else if (action === "cue") {
    if (message.foregroundChrome === true) void controller.pressCue(async () => (await player("current", null)).target);
    else { controller.notice = "Bring the YouTube video to the front, then press " + controller.keys.cue + "."; controller.update(); }
  }
  else if (action === "hotkey") controller.setHotkey(message.ready, message.error);
  else if (action === "cueHotkey") controller.setCueHotkey(message.ready, message.error);
  else if (action === "disarm") { cancelPlayers(); controller.disarm("disabled"); }
  else if (action === "stop") shutdown(message.reason || "requested");
  else if (action === "mode") { managed = message.managed === true; controller.update(); }
}

function fromBrowser(message) {
  if (message.type === "cue") {
    void controller.cue(message.target).catch(error => {
      if (!controller.error && !/cancelled|disarmed or disconnected/i.test(error.message)) controller.notice = error.message;
      controller.update();
    });
  } else if (message.type === "toggle") void controller.toggle();
  else if (message.type === "disarm") { cancelPlayers(); controller.disarm("disabled"); }
  else if (message.type === "invalidate") { cancelPlayers(); controller.invalidate(message.error || "Video changed. Press " + controller.keys.cue + " to cue."); }
  else if (message.type === "status") sendCurrent(browser);
  else if (message.type === "result") {
    const item = pending.get(message.id);
    if (!item) return;
    clearTimeout(item.timer);
    pending.delete(message.id);
    if (message.result?.error) item.reject(new Error(message.result.error));
    else if (!message.result || typeof message.result.playing !== "boolean") item.reject(new Error("Chrome returned an invalid playback state."));
    else if (item.action === "current" && (!Number.isInteger(message.result.target?.tabId) || typeof message.result.target?.videoId !== "string")) item.reject(new Error("Open a YouTube video to cue."));
    else item.resolve(message.result);
  }
}

const server = net.createServer(socket => {
  if (clients.size >= 32) { socket.destroy(); return; }
  clients.add(socket);
  socket.setTimeout(5000, () => socket.destroy());
  socket.on("error", () => {});
  socket.on("close", () => {
    clients.delete(socket);
    if (browser === socket) { browser = null; hostPid = 0; cancelPlayers(); controller.detach(); }
    if (supervisor === socket) { supervisor = null; log("Supervisor link closed"); }
  });
  socket.on("data", lineDecoder(message => {
    if (shuttingDown || !message || typeof message !== "object") return;
    if (socket === supervisor) {
      if (message.type === "control") control(message);
      return;
    }
    if (socket === browser) { fromBrowser(message); return; }
    if (message.type === "attach") {
      if (!authorized(message, browserToken)) { refuse(socket, "Native adapter authentication or protocol mismatch. Repair Commentary."); return; }
      if (browser) { refuse(socket, "Another Chrome connection is already using Commentary. Close the other browser or restart Commentary."); return; }
      browser = socket;
      hostPid = Number.isInteger(message.pid) && message.pid > 0 ? message.pid : 0;
      socket.setTimeout(0);
      controller.attach();
      write(socket, { type: "ready", protocolVersion, version });
      sendCurrent(socket);
      return;
    }
    if (message.type === "supervise") {
      if (!authorized(message, supervisorToken)) { refuse(socket, "Unauthorized supervisor."); return; }
      if (supervisor && supervisor !== socket) supervisor.destroy();
      supervisor = socket;
      socket.setTimeout(0);
      log("Supervisor link open");
      sendCurrent(socket);
      return;
    }
    if (message.type === "control") {
      if (!authorized(message, supervisorToken)) { refuse(socket, "Unauthorized supervisor command."); return; }
      control(message);
      socket.end();
      return;
    }
    refuse(socket, "Authenticate before sending commands.");
  }, () => socket.destroy()));
});

server.on("error", error => { log("Controller could not listen: " + error.code); process.exit(1); });
server.listen("\\\\.\\pipe\\" + pipeName, () => {
  fs.writeFileSync(endpointPath, JSON.stringify({ protocolVersion, pipe: pipeName, controllerPid: process.pid, instanceId, supervisorToken, browserToken }), { mode: 0o600 });
  controller.update();
  obs.start();
  log("Controller started: " + process.pid + " (version " + version + ")");
});

// The supervisor holds this process's stdin; it closes when the supervisor
// exits for any reason, which is the only parent check needed.
process.stdin.resume();
process.stdin.on("end", () => shutdown("supervisor-exited"));
process.stdin.on("error", () => shutdown("supervisor-exited"));
process.on("SIGTERM", () => shutdown("requested"));
