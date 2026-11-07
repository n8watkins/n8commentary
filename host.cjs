"use strict";
// The browser never receives the local IPC capability.
const net = require("node:net"), fs = require("node:fs"), path = require("node:path");
const { controllerRoot } = require("./config.cjs");
const { nativeFrame, nativeDecoder, lineDecoder } = require("./protocol.cjs");
const protocolVersion = 2;
const send = message => process.stdout.write(nativeFrame(message));
let socket, ended = false, greeted = false;
function finish(message) {
  if (ended) return; ended = true;
  if (message) send({ type: "status", protocolVersion, state: "stopped", phase: "stopped", armed: false, obsConnected: false, browserConnected: false, error: message, message });
  socket?.destroy(); process.stdin.pause(); setTimeout(() => process.exit(0), 100);
}
const helloTimer = setTimeout(() => finish("Reload the extension: Commentary requires protocol 2."), 5000);
process.stdin.on("data", nativeDecoder(message => {
  if (!greeted) {
    if (message?.type !== "hello" || message.protocolVersion !== protocolVersion) { finish("Extension/desktop version mismatch. Reload or repair Commentary."); return; }
    greeted = true; clearTimeout(helloTimer);
    try {
      const endpoint = JSON.parse(fs.readFileSync(path.join(controllerRoot, "runtime/endpoint.json"), "utf8"));
      if (endpoint.protocolVersion !== protocolVersion || !/^[a-f0-9]{64}$/.test(endpoint.browserToken) || !/^n8commentary-controller-[a-f0-9-]+$/.test(endpoint.pipe)) throw new Error("endpoint");
      socket = net.connect("\\\\.\\pipe\\" + endpoint.pipe, () => socket.write(JSON.stringify({ type: "attach", protocolVersion, token: endpoint.browserToken }) + "\n"));
      socket.on("data", lineDecoder(send, () => finish("Invalid desktop response. Restart Commentary.")));
      socket.on("error", () => finish("Start N8 Commentary from N8 Tray first.")); socket.on("close", () => finish());
    } catch { finish("Start or repair N8 Commentary before connecting the extension."); }
    return;
  }
  if (!["cue", "toggle", "disarm", "invalidate", "status", "result"].includes(message?.type)) { finish("Unsupported extension command. Reload Commentary."); return; }
  if (socket?.writable) socket.write(JSON.stringify(message) + "\n");
}, () => finish("Invalid extension message. Reload Commentary.")));
process.stdin.on("end", () => finish()); process.stdout.on("error", () => finish());
