"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const { spawn, execFileSync } = require("node:child_process");
const { nativeFrame, nativeDecoder, lineDecoder } = require("../protocol.cjs");

const windowsOnly = { skip: process.platform !== "win32" };
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, timeout = 6000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = fn();
    if (value) return value;
    await delay(20);
  }
  throw new Error("Timed out waiting for test state.");
}

// A stub OBS connection: connects at once, answers requests from a scene
// variable, and switches scenes after STUB_SWITCH_MS. STUB_OBS_CRASH makes
// it throw outside any handler, like an unexpected bug would.
const STUB_OBS = `"use strict";
const { EventEmitter } = require("node:events");
let scene = "watching";
class ObsConnection extends EventEmitter {
  start() {
    this.connected = true;
    if (process.env.STUB_OBS_CRASH) setTimeout(() => { throw new Error("stub OBS crash"); }, 50);
    setImmediate(() => this.emit("connected"));
  }
  stop() { this.connected = false; }
  async request(type) {
    if (type === "GetSceneCollectionList") return { currentSceneCollectionName: "Test" };
    if (type === "GetSceneList") return { scenes: [{ sceneName: "watching" }, { sceneName: "reacting" }] };
    return { currentProgramSceneName: scene };
  }
  async switchScene(next, check) {
    check();
    await new Promise(resolve => setTimeout(resolve, Number(process.env.STUB_SWITCH_MS || 0)));
    scene = next;
  }
}
exports.ObsConnection = ObsConnection;
`;

function startService(env = {}, prepare = () => {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "n8commentary-test-"));
  fs.mkdirSync(path.join(temp, "config"));
  for (const name of ["service.cjs", "host.cjs", "config.cjs", "controller.cjs", "protocol.cjs", "release.json"]) {
    fs.copyFileSync(path.join(__dirname, "..", name), path.join(temp, name));
  }
  fs.writeFileSync(path.join(temp, "config/settings.example.json"), JSON.stringify({ sceneCollection: "Test", watchingScene: "watching", reactingScene: "reacting", obsExecutable: "fake", obsStartupTimeoutSeconds: 1 }));
  fs.writeFileSync(path.join(temp, "obs.cjs"), STUB_OBS);
  prepare(temp);
  const service = spawn(process.execPath, [path.join(temp, "service.cjs"), String(process.pid)], { windowsHide: true, stdio: ["pipe", "ignore", "pipe"], env: { ...process.env, ...env } });
  const run = { temp, service, errors: "" };
  service.stderr.on("data", chunk => { run.errors += chunk; });
  run.statePath = path.join(temp, "runtime/state.json");
  run.state = () => JSON.parse(fs.readFileSync(run.statePath, "utf8"));
  run.ready = async () => {
    const endpointPath = path.join(temp, "runtime/endpoint.json");
    await until(() => { if (service.exitCode !== null) throw new Error(run.errors); return fs.existsSync(endpointPath); });
    run.endpoint = JSON.parse(fs.readFileSync(endpointPath, "utf8"));
    run.pipe = "\\\\.\\pipe\\" + run.endpoint.pipe;
    return run;
  };
  run.control = message => new Promise((resolve, reject) => {
    const socket = net.connect(run.pipe, () => socket.end(JSON.stringify({ type: "control", protocolVersion: 2, token: run.endpoint.supervisorToken, ...message }) + "\n"));
    socket.on("error", reject);
    socket.on("close", resolve);
  });
  run.cleanup = async () => {
    if (service.exitCode === null) { service.kill(); await new Promise(resolve => service.once("close", resolve)); }
    fs.rmSync(temp, { recursive: true, force: true });
  };
  return run;
}

// A fake Chrome side on the pipe: attaches with the browser token and
// answers player requests like the extension (tracks playing).
function fakeBrowser(run) {
  const browser = { messages: [], playing: true };
  browser.socket = net.connect(run.pipe, () => browser.socket.write(JSON.stringify({ type: "attach", protocolVersion: 2, token: run.endpoint.browserToken }) + "\n"));
  browser.socket.on("data", lineDecoder(message => {
    browser.messages.push(message);
    if (message.type !== "player") return;
    const wasPlaying = browser.playing;
    if (message.action === "pause") browser.playing = false;
    if (message.action === "play") browser.playing = true;
    browser.socket.write(JSON.stringify({ type: "result", id: message.id, result: { playing: browser.playing, wasPlaying, target: { tabId: 1, videoId: "fixture" } } }) + "\n");
  }, () => {}));
  browser.send = message => browser.socket.write(JSON.stringify(message) + "\n");
  return browser;
}

test("authenticated desktop service and adapter cue, toggle, reject wrong roles, and stop cleanly", { ...windowsOnly, timeout: 20000 }, async () => {
  const run = startService();
  let host, second;
  try {
    await run.ready();
    const encodedRuntime = Buffer.from(path.join(run.temp, "runtime"), "utf8").toString("base64");
    const inspectAcl = `$p=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedRuntime}')); $acl=[IO.Directory]::GetAccessControl($p); $ids=@($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]) | ForEach-Object { $_.IdentityReference.Value }); $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value; if(-not $acl.AreAccessRulesProtected -or $ids.Count -ne 2 -or $ids -notcontains $sid -or $ids -notcontains 'S-1-5-18'){exit 1}`;
    execFileSync("powershell.exe", ["-NoProfile", "-EncodedCommand", Buffer.from(inspectAcl, "utf16le").toString("base64")], { windowsHide: true, stdio: "ignore" });
    host = spawn(process.execPath, [path.join(run.temp, "host.cjs")], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    const messages = [];
    let playing = true;
    host.stdout.on("data", nativeDecoder(message => {
      messages.push(message);
      if (message.type === "player") {
        const wasPlaying = playing;
        if (message.action === "pause") playing = false;
        if (message.action === "play") playing = true;
        host.stdin.write(nativeFrame({ type: "result", id: message.id, result: { playing, wasPlaying, target: { tabId: 1, videoId: "fixture" } } }));
      }
    }, error => { throw error; }));
    host.stdin.write(nativeFrame({ type: "hello", protocolVersion: 2 }));
    await until(() => messages.some(m => m.type === "ready"));
    await until(() => messages.some(m => m.type === "status" && !m.armed && m.browserConnected));
    // The native host names its pid, so Traybay can say what it uses (under Chrome).
    assert.equal(messages.filter(m => m.type === "status" && m.browserConnected).at(-1).hostPid, host.pid);
    host.stdin.write(nativeFrame({ type: "cue", target: { tabId: 1, videoId: "fixture" } }));
    await until(() => messages.some(m => m.state === "arming"));
    await run.control({ action: "hotkey", ready: true });
    await until(() => messages.some(m => m.armed));
    second = net.connect(run.pipe, () => second.write(JSON.stringify({ type: "attach", protocolVersion: 2, token: run.endpoint.browserToken }) + "\n"));
    let secondReply = "";
    second.on("data", chunk => { secondReply += chunk; });
    await until(() => secondReply.includes("Another Chrome connection"));
    assert.equal(playing, false);
    await run.control({ action: "toggle" });
    await until(() => messages.some(m => m.type === "player" && m.action === "play"));
    assert.equal(playing, true);
    // Browser role capability cannot impersonate the supervisor, and an
    // unauthenticated process cannot stop or attach to the controller.
    const rejected = command => new Promise((resolve, reject) => {
      let reply = "";
      const socket = net.connect(run.pipe, () => socket.write(JSON.stringify(command) + "\n"));
      socket.on("data", data => { reply += data; });
      socket.on("error", reject);
      socket.on("end", () => { socket.destroy(); resolve(reply); });
    });
    assert.match(await rejected({ type: "control", action: "stop" }), /Unauthorized/);
    assert.match(await rejected({ type: "control", action: "stop", protocolVersion: 2, token: run.endpoint.browserToken }), /Unauthorized/);
    assert.match(await rejected({ type: "supervise", protocolVersion: 2, token: run.endpoint.browserToken }), /Unauthorized/);
    assert.match(await rejected({ type: "attach", protocolVersion: 1, token: run.endpoint.browserToken }), /mismatch/);
    assert.equal(run.service.exitCode, null);
    await run.control({ action: "disarm" });
    await until(() => run.state().target === null);
    await run.control({ action: "cue", foregroundChrome: true });
    await until(() => run.state().operation === "cued");
    assert.equal(playing, false);
    assert.ok(messages.some(m => m.type === "player" && m.action === "current" && m.target === null));
    assert.ok(messages.every(m => !m.token && !m.browserToken && !m.supervisorToken));
    await run.control({ action: "stop", reason: "obs-closed" });
    await until(() => run.service.exitCode !== null);
    const state = run.state();
    assert.equal(state.state, "stopped");
    assert.equal(state.stopReason, "obs-closed");
    assert.equal(state.armed, false);
    assert.equal(state.target, null);
    assert.equal(run.service.exitCode, 0, run.errors);
    assert.equal(run.errors, "");
    // The host stays for Chrome and reports that Commentary stopped.
    await until(() => messages.some(m => m.type === "status" && /Start N8 Commentary/.test(m.message || "")));
    assert.equal(host.exitCode, null);
  } finally {
    second?.destroy();
    if (host && host.exitCode === null) { host.kill(); await new Promise(resolve => host.once("close", resolve)); }
    await run.cleanup();
  }
});

test("the supervisor link is one connection: status is pushed and presses go back on it", { ...windowsOnly, timeout: 20000 }, async () => {
  const run = startService({ STUB_SWITCH_MS: "300" });
  let link, browser;
  try {
    await run.ready();
    const pushed = [];
    link = net.connect(run.pipe, () => link.write(JSON.stringify({ type: "supervise", protocolVersion: 2, token: run.endpoint.supervisorToken }) + "\n"));
    link.on("data", lineDecoder(message => pushed.push(message), () => {}));
    const send = message => link.write(JSON.stringify({ type: "control", ...message }) + "\n");
    await until(() => pushed.some(m => m.type === "status" && m.obsConnected));
    browser = fakeBrowser(run);
    await until(() => pushed.some(m => m.cueWanted));
    send({ action: "cueHotkey", ready: true });
    send({ action: "cue", foregroundChrome: true });
    await until(() => pushed.some(m => m.hotkeyWanted));
    send({ action: "hotkey", ready: true });
    await until(() => pushed.some(m => m.armed && m.operation === "cued"));
    // Two presses in quick succession: the second arrives mid-transition and
    // is queued, not dropped.
    send({ action: "toggle" });
    await delay(50);
    send({ action: "toggle" });
    await until(() => pushed.some(m => m.queued === "toggle"));
    await until(() => pushed.some(m => m.operation === "reacting" && !m.busy && !m.queued), 8000);
    assert.equal(browser.playing, false);
    assert.ok(pushed.some(m => m.operation === "watching"));
    // Every push is a change: no two consecutive identical statuses.
    const keys = pushed.filter(m => m.type === "status").map(m => JSON.stringify({ ...m, updatedAt: "" }));
    for (let i = 1; i < keys.length; i++) assert.notEqual(keys[i], keys[i - 1]);
  } finally {
    link?.destroy();
    browser?.socket.destroy();
    await run.cleanup();
  }
});

test("status is written only when it changes", { ...windowsOnly, timeout: 15000 }, async () => {
  const run = startService();
  try {
    await run.ready();
    await until(() => fs.existsSync(run.statePath) && run.state().obsConnected);
    const before = fs.statSync(run.statePath).mtimeMs;
    await delay(2500);
    assert.equal(fs.statSync(run.statePath).mtimeMs, before);
  } finally {
    await run.cleanup();
  }
});

test("a reader holding state.json open does not crash the controller", { ...windowsOnly, timeout: 20000 }, async () => {
  const run = startService();
  let holder;
  try {
    await run.ready();
    await until(() => fs.existsSync(run.statePath));
    // Opened like Get-Content does: sharing read and write, not delete, so
    // a rename over it fails with EPERM while it is open.
    const escaped = run.statePath.replace(/'/g, "''");
    holder = spawn("powershell.exe", ["-NoProfile", "-Command", `$f=[IO.File]::Open('${escaped}','Open','Read','ReadWrite'); [Console]::Out.WriteLine('held'); Start-Sleep -Seconds 3; $f.Close()`], { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    let held = "";
    holder.stdout.on("data", chunk => { held += chunk; });
    await until(() => held.includes("held"), 10000);
    for (let i = 0; i < 6; i++) {
      await run.control({ action: "hotkey", ready: i % 2 === 0, error: "change " + i });
      await delay(80);
    }
    assert.equal(run.service.exitCode, null, run.errors);
    await new Promise(resolve => holder.once("close", resolve));
    await until(() => run.state().error === "change 5", 5000);
    const log = fs.readFileSync(path.join(run.temp, "logs/controller.log"), "utf8");
    assert.match(log, /Could not save status \(EPERM\); retrying/);
    assert.match(log, /Status saved again/);
    assert.equal(log.match(/Could not save status/g).length, 1);
  } finally {
    holder?.kill();
    await run.cleanup();
  }
});

test("a crash is logged with its reason, and stale temporary state files are removed", { ...windowsOnly, timeout: 15000 }, async () => {
  const stale = "state.json.31360.tmp";
  const run = startService({ STUB_OBS_CRASH: "1" }, temp => {
    fs.mkdirSync(path.join(temp, "runtime"));
    fs.writeFileSync(path.join(temp, "runtime", stale), "{}");
  });
  try {
    await until(() => run.service.exitCode !== null, 10000);
    assert.equal(run.service.exitCode, 1);
    assert.match(run.errors, /uncaught exception: stub OBS crash/);
    const log = fs.readFileSync(path.join(run.temp, "logs/controller.log"), "utf8");
    assert.match(log, /Crash \(uncaught exception\): Error: stub OBS crash/);
    assert.equal(fs.existsSync(path.join(run.temp, "runtime", stale)), false);
  } finally {
    await run.cleanup();
  }
});

test("the native host waits while Commentary is stopped and attaches again when it starts", { ...windowsOnly, timeout: 30000 }, async () => {
  const run = startService();
  let host, second;
  try {
    await run.ready();
    host = spawn(process.execPath, [path.join(run.temp, "host.cjs")], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    const messages = [];
    host.stdout.on("data", nativeDecoder(message => messages.push(message), error => { throw error; }));
    host.stdin.write(nativeFrame({ type: "hello", protocolVersion: 2 }));
    await until(() => messages.filter(m => m.type === "ready").length === 1);
    await run.control({ action: "stop", reason: "requested" });
    await until(() => run.service.exitCode !== null);
    await until(() => messages.some(m => m.type === "status" && m.state === "stopped" && /Start N8 Commentary/.test(m.message)));
    assert.equal(host.exitCode, null, "the host keeps the Chrome port open");
    // Commentary starts again: the host attaches within its 2 s check.
    second = spawn(process.execPath, [path.join(run.temp, "service.cjs"), String(process.pid)], { windowsHide: true, stdio: ["pipe", "ignore", "pipe"] });
    await until(() => messages.filter(m => m.type === "ready").length === 2, 10000);
    assert.ok(messages.slice(-3).some(m => m.type === "status" && m.browserConnected));
  } finally {
    for (const child of [host, second]) if (child && child.exitCode === null) { child.kill(); await new Promise(resolve => child.once("close", resolve)); }
    await run.cleanup();
  }
});
