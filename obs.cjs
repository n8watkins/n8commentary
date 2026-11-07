const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");

const hash = value => createHash("sha256").update(value).digest("base64");

async function withObs(run) {
  const config = JSON.parse(fs.readFileSync(path.join(process.env.APPDATA,
    "obs-studio", "plugin_config", "obs-websocket", "config.json"), "utf8").replace(/^\uFEFF/, ""));
  const socket = new WebSocket("ws://127.0.0.1:" + (config.server_port || 4455));
  let pending;
  let videoEnds = 0;
  let fatalError;
  let expectedTransition;
  function rejectPending(error) {
    pending?.finish(error);
  }
  function exchange(matches, send) {
    if (fatalError) return Promise.reject(fatalError);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => rejectPending(new Error("OBS did not respond in time.")), 3000);
      pending = { matches, finish(error, data) {
        clearTimeout(timer);
        pending = undefined;
        if (error) reject(error);
        else resolve(data);
      }};
      if (send) {
        try { socket.send(JSON.stringify(send)); }
        catch (error) { rejectPending(error); }
      }
    });
  }
  socket.addEventListener("message", event => {
    try {
      if (typeof event.data !== "string" || event.data.length > 1024 * 1024) throw new Error("Invalid OBS response size.");
      const message = JSON.parse(event.data);
      if (!message || !Number.isInteger(message.op) || !message.d || typeof message.d !== "object") throw new Error("Invalid OBS response shape.");
      if (message.op === 5 && message.d.eventType === "SceneTransitionVideoEnded" && (!expectedTransition || message.d.eventData?.transitionName === expectedTransition)) videoEnds++;
      if (pending?.matches(message)) pending.finish(null, message.d);
    } catch {
      fatalError = new Error("OBS returned an invalid protocol message. Check its WebSocket service.");
      rejectPending(fatalError); socket.close();
    }
  });
  socket.addEventListener("error", () => { fatalError ||= new Error("Could not connect to the OBS WebSocket server."); rejectPending(fatalError); });
  socket.addEventListener("close", event => { fatalError ||= new Error("OBS disconnected (" + event.code + ")."); rejectPending(fatalError); });
  async function request(requestType, requestData) {
    const requestId = randomUUID();
    const response = await exchange(message => message.op === 7 && message.d.requestId === requestId,
      { op: 6, d: { requestId, requestType, requestData } });
    if (!response.requestStatus || typeof response.requestStatus.result !== "boolean") throw new Error("OBS returned an invalid request result.");
    if (!response.requestStatus.result) {
      throw new Error(response.requestStatus.comment || requestType + " failed.");
    }
    return response.responseData;
  }

  try {
    const hello = await exchange(message => message.op === 0);
    const identify = { rpcVersion: 1, eventSubscriptions: 16 };
    if (hello.authentication) {
      const { salt, challenge } = hello.authentication;
      identify.authentication = hash(hash(config.server_password + salt) + challenge);
    }
    await exchange(message => message.op === 2, { op: 1, d: identify });
    return await run({
      request,
      async switchScene(sceneName, check = () => {}) {
        check();
        const current = await request("GetCurrentProgramScene");
        check();
        // OBS does not emit a transition event when the target is already live.
        if (current.currentProgramSceneName === sceneName) return;
        const { transitionKind, transitionName } = await request("GetCurrentSceneTransition");
        expectedTransition = transitionName;
        const before = videoEnds;
        check();
        await request("SetCurrentProgramScene", { sceneName });
        if (transitionKind !== "cut_transition") {
          const deadline = Date.now() + 8000;
          while (videoEnds === before && Date.now() < deadline) { check(); if (fatalError) throw fatalError; await delay(25); }
          if (videoEnds === before) throw new Error("OBS did not confirm the transition finished.");
        }
        const { currentProgramSceneName } = await request("GetCurrentProgramScene");
        if (currentProgramSceneName !== sceneName) throw new Error("OBS did not reach " + sceneName + ".");
      }
    });
  } finally {
    socket.close();
  }
}

module.exports = { withObs };
