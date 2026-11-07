"use strict";
const test = require("node:test"), assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
function fixture({ badHello = false, badResult = false } = {}) {
  let socket;
  const requests = [];
  class FakeSocket {
    constructor() { socket = this; this.listeners = {}; setImmediate(() => this.emit(badHello ? "{broken" : {op:0,d:{rpcVersion:1}})); }
    addEventListener(name, fn) { this.listeners[name] = fn; }
    emit(message) { this.listeners.message({data: typeof message === "string" ? message : JSON.stringify(message)}); }
    close() { this.closed = true; }
    send(raw) {
      const message = JSON.parse(raw);
      if (message.op === 6) requests.push(message.d.requestType);
      setImmediate(() => {
        if (message.op === 1) this.emit({op:2,d:{negotiatedRpcVersion:1}});
        else this.emit({op:7,d:{requestId:message.d.requestId,requestStatus:badResult ? null : {result:true},responseData:{currentProgramSceneName:"watching"}}});
      });
    }
  }
  const context = {module:{exports:{}},WebSocket:FakeSocket,process:{env:{APPDATA:"fixture"}},setTimeout,clearTimeout,Buffer,
    require: name => name === "node:fs" ? {readFileSync:()=>JSON.stringify({server_port:4455})} : require(name)};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,"../obs.cjs"),"utf8"),context);
  return {withObs:context.module.exports.withObs,socket:()=>socket,requests};
}
test("malformed OBS handshake rejects safely and closes transport", async () => {
  const f=fixture({badHello:true});
  await assert.rejects(f.withObs(async()=>assert.fail("must not enter session")),/invalid protocol/);
  assert.equal(f.socket().closed,true);
});
test("malformed OBS request status is contained as an operation failure", async () => {
  const f=fixture({badResult:true});
  await assert.rejects(f.withObs(obs=>obs.request("GetCurrentProgramScene")),/invalid request result/);
  assert.equal(f.socket().closed,true);
});
test("unsolicited invalid OBS data poisons later requests rather than throwing from listener", async () => {
  const f=fixture();
  await assert.rejects(f.withObs(async obs=>{
    f.socket().emit({op:7,d:null});
    await obs.request("GetCurrentProgramScene");
  }),/invalid protocol/);
});

test("switching to the already-live scene succeeds without waiting for a nonexistent transition", async () => {
  const f=fixture();
  await f.withObs(obs=>obs.switchScene("watching"));
  assert.deepEqual(f.requests,["GetCurrentProgramScene"]);
});
