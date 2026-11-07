"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const { spawn, execFileSync } = require("node:child_process");
const { nativeFrame, nativeDecoder } = require("../protocol.cjs");
const delay = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, timeout = 6000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const value = fn(); if (value) return value; await delay(20); }
  throw new Error("Timed out waiting for test state.");
}

test("authenticated desktop service and adapter cue, toggle, reject wrong roles, and stop cleanly", { skip: process.platform !== "win32", timeout: 15000 }, async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "n8commentary-test-"));
  let service, host, second;
  try {
    fs.mkdirSync(path.join(temp, "config"));
    for (const name of ["service.cjs", "host.cjs", "config.cjs", "controller.cjs", "protocol.cjs"]) fs.copyFileSync(path.join(__dirname, "..", name), path.join(temp, name));
    fs.writeFileSync(path.join(temp, "config/settings.example.json"), JSON.stringify({ sceneCollection: "Test", watchingScene: "watching", reactingScene: "reacting", obsExecutable: "fake", obsStartupTimeoutSeconds: 1 }));
    fs.writeFileSync(path.join(temp, "obs.cjs"), `let scene='watching'; exports.withObs=async run=>run({request:async type=>type==='GetSceneCollectionList'?{currentSceneCollectionName:'Test'}:type==='GetSceneList'?{scenes:[{sceneName:'watching'},{sceneName:'reacting'}]}:{currentProgramSceneName:scene},switchScene:async(next,check)=>{check();scene=next;}});`);
    service = spawn(process.execPath, [path.join(temp, "service.cjs"), String(process.pid)], { windowsHide: true, stdio: ["pipe", "ignore", "pipe"] });
    let serviceErrors = ""; service.stderr.on("data", b => serviceErrors += b);
    const endpointPath = path.join(temp, "runtime/endpoint.json");
    await until(() => { if (service.exitCode !== null) throw new Error(serviceErrors); return fs.existsSync(endpointPath); });
    const endpoint = JSON.parse(fs.readFileSync(endpointPath, "utf8"));
    const encodedRuntime = Buffer.from(path.join(temp,"runtime"),"utf8").toString("base64");
    const inspectAcl = `$p=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedRuntime}')); $acl=[IO.Directory]::GetAccessControl($p); $ids=@($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]) | ForEach-Object { $_.IdentityReference.Value }); $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value; if(-not $acl.AreAccessRulesProtected -or $ids.Count -ne 2 -or $ids -notcontains $sid -or $ids -notcontains 'S-1-5-18'){exit 1}`;
    execFileSync("powershell.exe",["-NoProfile","-EncodedCommand",Buffer.from(inspectAcl,"utf16le").toString("base64")],{windowsHide:true,stdio:"ignore"});
    const pipe = "\\\\.\\pipe\\" + endpoint.pipe;
    const control = message => new Promise((resolve, reject) => {
      const socket = net.connect(pipe, () => socket.end(JSON.stringify({ type: "control", protocolVersion: 2, token: endpoint.supervisorToken, ...message }) + "\n"));
      socket.on("error", reject); socket.on("close", resolve);
    });
    host = spawn(process.execPath, [path.join(temp, "host.cjs")], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    const messages = []; let playing = true;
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
    assert.ok(messages.some(m => m.type === "status" && !m.armed && m.browserConnected));
    host.stdin.write(nativeFrame({ type: "cue", target: { tabId: 1, videoId: "fixture" } }));
    await until(() => messages.some(m => m.state === "arming"));
    await control({ action: "hotkey", ready: true });
    await until(() => messages.some(m => m.armed));
    second = net.connect(pipe, () => second.write(JSON.stringify({type:"attach", protocolVersion:2, token:endpoint.browserToken}) + "\n"));
    let secondReply = ""; second.on("data", b => secondReply += b);
    await until(() => secondReply.includes("Another Chrome connection"));
    assert.equal(playing, false);
    await control({ action: "toggle" });
    await until(() => messages.some(m => m.type === "player" && m.action === "play")); assert.equal(playing, true);
    // Browser role capability cannot impersonate the supervisor, and an
    // unauthenticated process cannot stop or attach to the controller.
    const rejected = command => new Promise((resolve, reject) => {
      let reply = "";
      const socket = net.connect(pipe, () => socket.write(JSON.stringify(command) + "\n"));
      socket.on("data", data => reply += data); socket.on("error", reject); socket.on("end", () => { socket.destroy(); resolve(reply); });
    });
    assert.match(await rejected({type:"control",action:"stop"}), /Unauthorized/);
    assert.match(await rejected({type:"control",action:"stop",protocolVersion:2,token:endpoint.browserToken}), /Unauthorized/);
    assert.match(await rejected({type:"attach",protocolVersion:1,token:endpoint.browserToken}), /mismatch/);
    assert.equal(service.exitCode, null);
    await control({action:"disarm"});
    await until(() => JSON.parse(fs.readFileSync(path.join(temp,"runtime/state.json"),"utf8")).target === null);
    await control({action:"cue",foregroundChrome:true});
    await until(() => JSON.parse(fs.readFileSync(path.join(temp,"runtime/state.json"),"utf8")).operation === "cued");
    assert.equal(playing,false);
    assert.ok(messages.some(m=>m.type==='player' && m.action==='current' && m.target===null));
    assert.ok(messages.every(m=>!m.token && !m.browserToken && !m.supervisorToken));
    await control({ action: "stop", reason: "obs-closed" });
    await until(() => service.exitCode !== null);
    const state = JSON.parse(fs.readFileSync(path.join(temp, "runtime/state.json"), "utf8"));
    assert.equal(state.state, "stopped"); assert.equal(state.stopReason, "obs-closed"); assert.equal(state.armed, false);
    assert.equal(service.exitCode, 0, serviceErrors); assert.equal(serviceErrors, "");
    await until(() => host.exitCode !== null);
  } finally {
    second?.destroy();
    for (const child of [host, service]) if (child && child.exitCode === null) { child.kill(); await new Promise(resolve => child.once("close", resolve)); }
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
