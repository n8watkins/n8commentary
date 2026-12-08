"use strict";
// Chrome's native messaging host for N8 Commentary. It stays running for as
// long as Chrome keeps the port open: while Commentary is stopped it checks
// for the controller every 2 s and attaches the moment it starts, and when
// Commentary stops it goes back to waiting. So the extension is connected
// whenever Commentary runs, without opening the popup.
// The browser never receives the local IPC capability (the tokens).
const net = require("node:net");
const fs = require("node:fs");
const path = require("node:path");
const { controllerRoot } = require("./config.cjs");
const { nativeFrame, nativeDecoder, lineDecoder } = require("./protocol.cjs");

const protocolVersion = 2;
const WAIT_MS = 2000;
const ALLOWED = ["cue", "toggle", "disarm", "invalidate", "status", "result"];
const send = message => process.stdout.write(nativeFrame(message));
let socket = null;
let ended = false;
let greeted = false;
let waitTimer = null;
let waitingSent = false;

function finish(error) {
  if (ended) return;
  ended = true;
  clearTimeout(waitTimer);
  if (error) send({ type: "status", protocolVersion, state: "error", phase: "error", armed: false, obsConnected: false, browserConnected: false, error, message: error });
  socket?.destroy();
  process.stdin.pause();
  setTimeout(() => process.exit(0), 100);
}

// Commentary is not running (yet): say so once, then keep checking.
function waitForController() {
  socket = null;
  if (ended) return;
  if (!waitingSent) {
    waitingSent = true;
    send({ type: "status", protocolVersion, state: "stopped", phase: "stopped", running: false, armed: false, obsConnected: false, browserConnected: false, error: "", message: "Start N8 Commentary from Traybay." });
  }
  clearTimeout(waitTimer);
  waitTimer = setTimeout(attach, WAIT_MS);
}

function readEndpoint() {
  try {
    const endpoint = JSON.parse(fs.readFileSync(path.join(controllerRoot, "runtime/endpoint.json"), "utf8"));
    if (endpoint.protocolVersion !== protocolVersion) return null;
    if (!/^[a-f0-9]{64}$/.test(endpoint.browserToken) || !/^n8commentary-controller-[a-f0-9-]+$/.test(endpoint.pipe)) return null;
    return endpoint;
  } catch {
    return null;
  }
}

function attach() {
  if (ended || socket) return;
  const endpoint = readEndpoint();
  if (!endpoint) { waitForController(); return; }
  const connection = net.connect("\\\\.\\pipe\\" + endpoint.pipe, () => {
    connection.write(JSON.stringify({ type: "attach", protocolVersion, token: endpoint.browserToken, pid: process.pid }) + "\n");
  });
  socket = connection;
  connection.on("data", lineDecoder(message => {
    if (message?.type === "ready") waitingSent = false;
    send(message);
  }, () => finish("Invalid desktop response. Restart Commentary.")));
  // A stale endpoint (Commentary gone) or a closed controller: wait again.
  connection.on("error", () => { if (socket === connection) waitForController(); });
  connection.on("close", () => { if (socket === connection) waitForController(); });
}

const helloTimer = setTimeout(() => finish("Reload the extension: Commentary requires protocol 2."), 5000);
process.stdin.on("data", nativeDecoder(message => {
  if (!greeted) {
    if (message?.type !== "hello" || message.protocolVersion !== protocolVersion) { finish("Extension/desktop version mismatch. Reload or repair Commentary."); return; }
    greeted = true;
    clearTimeout(helloTimer);
    attach();
    return;
  }
  if (!ALLOWED.includes(message?.type)) { finish("Unsupported extension command. Reload Commentary."); return; }
  if (socket?.writable) socket.write(JSON.stringify(message) + "\n");
}, () => finish("Invalid extension message. Reload Commentary.")));
process.stdin.on("end", () => finish());
process.stdout.on("error", () => finish());
