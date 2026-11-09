"use strict";
// Framing for the two hops: Chrome native messaging (a 4-byte little-endian
// length, then JSON) and the controller pipe (one JSON object per line).
// Both decoders cap a message at 64 KB and stop at the first bad message.
const { StringDecoder } = require("node:string_decoder");

function nativeFrame(message) {
  const body = Buffer.from(JSON.stringify(message));
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length);
  return Buffer.concat([header, body]);
}

function nativeDecoder(onMessage, onError, limit = 65536) {
  let buffer = Buffer.alloc(0);
  let failed = false;
  return chunk => {
    if (failed) return;
    try {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 4) {
        const size = buffer.readUInt32LE(0);
        if (size > limit) throw new Error("Native message too large.");
        if (buffer.length < size + 4) break;
        const message = JSON.parse(buffer.subarray(4, size + 4).toString("utf8"));
        buffer = buffer.subarray(size + 4);
        onMessage(message);
      }
    } catch (error) {
      failed = true;
      onError(error);
    }
  };
}

function lineDecoder(onMessage, onError, limit = 65536) {
  let text = "";
  let failed = false;
  const decoder = new StringDecoder("utf8");
  return chunk => {
    if (failed) return;
    try {
      text += decoder.write(chunk);
      let end;
      while ((end = text.indexOf("\n")) !== -1) {
        if (end > limit) throw new Error("IPC message too large.");
        const line = text.slice(0, end);
        text = text.slice(end + 1);
        if (line) onMessage(JSON.parse(line));
      }
      if (text.length > limit) throw new Error("IPC message too large.");
    } catch (error) {
      failed = true;
      onError(error);
    }
  };
}

module.exports = { nativeFrame, nativeDecoder, lineDecoder };
