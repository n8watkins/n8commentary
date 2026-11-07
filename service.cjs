"use strict";
const fs = require("node:fs"), path = require("node:path"), net = require("node:net");
const { randomUUID, randomBytes, timingSafeEqual } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { root, loadConfig, getPipeName } = require("./config.cjs");
const { lineDecoder } = require("./protocol.cjs");
const { withObs } = require("./obs.cjs");
const { CommentaryController } = require("./controller.cjs");
const protocolVersion = 2;
const parentPid = Number(process.argv[2]);
if (!Number.isInteger(parentPid) || parentPid <= 0) throw new Error("Start Commentary through n8commentary.ps1.");
const directory = path.join(root, "runtime"), logDir = path.join(root, "logs");
fs.mkdirSync(directory, { recursive: true }); fs.mkdirSync(logDir, { recursive: true });
// Capabilities must never inherit access from a broadly readable development folder.
if (process.platform === "win32") {
  const encodedPath = Buffer.from(directory, "utf8").toString("base64");
  const protect = `$ErrorActionPreference='Stop'; $p=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedPath}')); $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User; $acl=New-Object Security.AccessControl.DirectorySecurity; $acl.SetOwner($sid); $acl.SetAccessRuleProtection($true,$false); foreach($id in @($sid,[Security.Principal.SecurityIdentifier]::new('S-1-5-18'))) { $rule=[Security.AccessControl.FileSystemAccessRule]::new($id,'FullControl','ContainerInherit,ObjectInherit','None','Allow'); $acl.AddAccessRule($rule) }; [IO.Directory]::SetAccessControl($p,$acl)`;
  execFileSync("powershell.exe", ["-NoProfile", "-EncodedCommand", Buffer.from(protect, "utf16le").toString("base64")], { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
} else fs.chmodSync(directory, 0o700);
const statePath = path.join(directory, "state.json"), endpointPath = path.join(directory, "endpoint.json");
// Replace rather than truncate an older endpoint that might have inherited a
// broader ACL before runtime protection was installed.
fs.rmSync(endpointPath, { force: true });
const instanceId = randomUUID(), pipeName = getPipeName() + "-" + randomBytes(12).toString("hex");
const supervisorToken = randomBytes(32).toString("hex"), browserToken = randomBytes(32).toString("hex");
let browser, shuttingDown = false, healthBusy = false, cueBusy = false;
const pending = new Map(), clients = new Set();
function log(text) {
  const file = path.join(logDir, "controller.log");
  try { if (fs.statSync(file).size > 1024 * 1024) fs.renameSync(file, file + ".1"); } catch {}
  fs.appendFileSync(file, new Date().toISOString() + " " + text + "\n");
}
function write(socket, message) { if (socket && !socket.destroyed && socket.writable) socket.write(JSON.stringify(message) + "\n"); }
function publish(snapshot, extra = {}) {
  if (shuttingDown && extra.state !== "stopped") return;
  const state = { schemaVersion: 2, protocolVersion, version: "0.5.0", pid: parentPid, controllerPid: process.pid, instanceId, updatedAt: new Date().toISOString(), ...snapshot, ...extra };
  const temp = statePath + "." + process.pid + ".tmp";
  fs.writeFileSync(temp, JSON.stringify(state)); fs.renameSync(temp, statePath);
  write(browser, { type: "status", ...state });
}
function cancelPlayers() {
  for (const item of pending.values()) { clearTimeout(item.timer); item.reject(new Error("Commentary was disarmed or disconnected.")); }
  pending.clear();
}
function player(action, target) {
  if (!browser || browser.destroyed) return Promise.reject(new Error("The Chrome extension is disconnected."));
  const id = randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error("Chrome did not confirm " + action + ".")); }, 3000);
    pending.set(id, { resolve, reject, timer, action }); write(browser, { type: "player", id, action, target });
  });
}
const controller = new CommentaryController({ config: loadConfig(), withObs, player, publish });
async function cueCurrent() {
  if (cueBusy || controller.busy || shuttingDown) return;
  cueBusy = true;
  try { const result = await player("current", null); await controller.cue(result.target); }
  catch (error) { if (!shuttingDown) { if (!/cancelled|disarmed or disconnected/i.test(error.message)) controller.notice = error.message; controller.update(); } }
  finally { cueBusy = false; }
}
function shutdown(reason = "requested") {
  if (shuttingDown) return; shuttingDown = true;
  controller.stop(); cancelPlayers();
  publish(controller.snapshot(), { state: "stopped", phase: "stopped", message: reason === "obs-closed" ? "OBS closed. Commentary stopped." : "Commentary stopped.", text: "F7/F8 are released.", stopReason: reason });
  for (const client of clients) client.end();
  try { const old = JSON.parse(fs.readFileSync(endpointPath, "utf8")); if (old.instanceId === instanceId) fs.unlinkSync(endpointPath); } catch {}
  server.close(); log("Stopped: " + reason); setTimeout(() => process.exit(0), 150);
}
function authorized(message, token) {
  if (message.protocolVersion !== protocolVersion || typeof message.token !== "string") return false;
  const supplied = Buffer.from(message.token); const expected = Buffer.from(token);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}
function refuse(socket, message) { write(socket, { type: "status", protocolVersion, state: "error", armed: false, error: message, message }); socket.end(); }
const server = net.createServer(socket => {
  if (clients.size >= 32) { socket.destroy(); return; }
  clients.add(socket); socket.setTimeout(5000, () => socket.destroy()); socket.on("error", () => {});
  socket.on("close", () => { clients.delete(socket); if (browser === socket) { browser = null; cancelPlayers(); controller.detach(); } });
  socket.on("data", lineDecoder(message => {
    if (shuttingDown || !message || typeof message !== "object") return;
    if (message.type === "attach") {
      if (!authorized(message, browserToken)) { refuse(socket, "Native adapter authentication or protocol mismatch. Repair Commentary."); return; }
      if (browser && browser !== socket) { refuse(socket, "Another Chrome connection is already using Commentary. Close the other browser or restart Commentary."); return; }
      browser = socket; socket.setTimeout(0); controller.attach(); write(socket, { type: "ready", protocolVersion, version: "0.5.0" }); controller.update(); return;
    }
    if (message.type === "control") {
      if (socket === browser || !authorized(message, supervisorToken)) { refuse(socket, "Unauthorized supervisor command."); return; }
      if (message.action === "toggle") void controller.toggle();
      else if (message.action === "cue") {
        if (message.foregroundChrome === true) void cueCurrent();
        else { controller.notice = "Bring the YouTube video to the front, then press F7."; controller.update(); }
      }
      else if (message.action === "hotkey") controller.setHotkey(message.ready, message.error);
      else if (message.action === "cueHotkey") controller.setCueHotkey(message.ready, message.error);
      else if (message.action === "disarm") { cancelPlayers(); controller.disarm("disabled"); }
      else if (message.action === "stop") shutdown(message.reason || "requested");
      socket.end(); return;
    }
    if (socket !== browser) { refuse(socket, "Authenticate before sending commands."); return; }
    if (message.type === "cue") void controller.cue(message.target).catch(error => { if (!controller.error && !/cancelled|disarmed or disconnected/i.test(error.message)) controller.notice = error.message; controller.update(); });
    else if (message.type === "toggle") void controller.toggle();
    else if (message.type === "disarm") { cancelPlayers(); controller.disarm("disabled"); }
    else if (message.type === "invalidate") { cancelPlayers(); controller.invalidate(message.error || "Video changed. Press F7 to cue."); }
    else if (message.type === "status") controller.update();
    else if (message.type === "result") {
      const item = pending.get(message.id);
      if (item) {
        clearTimeout(item.timer); pending.delete(message.id);
        if (message.result?.error) item.reject(new Error(message.result.error));
        else if (!message.result || typeof message.result.playing !== "boolean") item.reject(new Error("Chrome returned an invalid playback state."));
        else if (item.action === "current" && (!Number.isInteger(message.result.target?.tabId) || typeof message.result.target?.videoId !== "string")) item.reject(new Error("Open a YouTube video to cue."));
        else item.resolve(message.result);
      }
    }
  }, () => socket.destroy()));
});
server.on("error", error => { log("Controller could not listen: " + error.code); process.exit(1); });
server.listen("\\\\.\\pipe\\" + pipeName, () => {
  fs.writeFileSync(endpointPath, JSON.stringify({ protocolVersion, pipe: pipeName, controllerPid: process.pid, instanceId, supervisorToken, browserToken }), { mode: 0o600 });
  controller.update(); log("Controller started: " + process.pid);
});
setInterval(async () => {
  try { process.kill(parentPid, 0); } catch { shutdown("supervisor-exited"); return; }
  if (healthBusy || shuttingDown) return;
  healthBusy = true; try { await controller.health(); } catch (error) { controller.error = error.message; controller.update(); } finally { healthBusy = false; }
}, 1500);
process.stdin.resume(); process.stdin.on("end", () => shutdown("supervisor-exited")); process.on("SIGTERM", () => shutdown("requested"));
