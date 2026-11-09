"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { nativeFrame, nativeDecoder, lineDecoder } = require("../protocol.cjs");

test("native protocol accepts fragmented and combined frames", () => {
  const messages = [];
  const decoder = nativeDecoder(message => messages.push(message), error => { throw error; });
  const data = Buffer.concat([nativeFrame({ type: "ready" }), nativeFrame({ type: "arm", title: "Café" })]);
  for (const byte of data) decoder(Buffer.from([byte]));
  assert.deepEqual(messages, [{ type: "ready" }, { type: "arm", title: "Café" }]);
});

test("native protocol rejects oversize length without allocating a body", () => {
  let error;
  const decoder = nativeDecoder(() => assert.fail(), e => { error = e; }, 16);
  const header = Buffer.alloc(4);
  header.writeUInt32LE(1000000);
  decoder(header);
  assert.match(error.message, /too large/);
});

test("IPC decoder preserves UTF8 across chunks and rejects oversized lines", () => {
  const messages = [];
  let error;
  const decoder = lineDecoder(message => messages.push(message), e => { error = e; }, 100);
  for (const byte of Buffer.from('{"title":"Café"}\n')) decoder(Buffer.from([byte]));
  assert.equal(messages[0].title, "Café");
  decoder(Buffer.from("x".repeat(101)));
  assert.match(error.message, /too large/);
});
