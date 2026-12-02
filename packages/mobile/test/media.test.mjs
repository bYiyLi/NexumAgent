import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { Writable } from "node:stream";
import { receiveCompanionRecording } from "../dist/drivers/android-companion/media.js";
import { companionProtocol } from "../dist/drivers/android-companion/transport.js";

const token = "a".repeat(43);
const recordingId = "capture-1";
const media = Buffer.concat([
  Buffer.from([0, 0, 0, 24]),
  Buffer.from("ftypisom"),
  Buffer.alloc(256 * 1024),
]);

async function serve(t, handler) {
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    await handler(request, response, JSON.parse(body));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return server.address().port;
}

function headers(
  response,
  body,
  bytes = media,
  hash = createHash("sha256").update(bytes).digest("hex"),
) {
  response.writeHead(200, {
    "Content-Type": "video/mp4",
    "Content-Length": bytes.length,
    "X-Nexum-Request-Id": body.requestId,
    "X-Nexum-Protocol": companionProtocol,
    "X-Content-Sha256": hash,
  });
}

test("recording receiver streams exact bytes through a slow sink and verifies request binding and hash", async (t) => {
  const port = await serve(t, (request, response, body) => {
    assert.equal(request.url, "/nexum-mobile/v1/media/download");
    assert.equal(request.headers.authorization, `Bearer ${token}`);
    assert.equal(body.input.recordingId, recordingId);
    headers(response, body);
    response.end(media);
  });
  let bytes = 0;
  let peakBuffered = 0;
  const sink = new Writable({
    highWaterMark: 1024,
    write(chunk, _encoding, callback) {
      bytes += chunk.length;
      peakBuffered = Math.max(peakBuffered, this.writableLength);
      setTimeout(callback, 2);
    },
  });
  const result = await receiveCompanionRecording({
    port,
    token,
    recordingId,
    sink,
  });
  assert.equal(result.bytes, media.length);
  assert.equal(bytes, media.length);
  assert.equal(result.sha256, createHash("sha256").update(media).digest("hex"));
  assert.ok(peakBuffered <= 64 * 1024);
});

test("recording receiver rejects an oversized declared body before writing to sink", async (t) => {
  const port = await serve(t, (_request, response, body) => {
    headers(response, body);
    response.end(media);
  });
  let writes = 0;
  const sink = new Writable({
    write(_chunk, _encoding, callback) {
      writes++;
      callback();
    },
  });
  await assert.rejects(
    receiveCompanionRecording({
      port,
      token,
      recordingId,
      sink,
      maximumBytes: 100,
    }),
    { code: "MOBILE_PROTOCOL_ERROR" },
  );
  assert.equal(writes, 0);
  assert.equal(sink.destroyed, true);
});

test("recording receiver closes its destination on authentication rejection", async (t) => {
  const port = await serve(t, (_request, response) => {
    response.writeHead(401);
    response.end("{}");
  });
  const sink = new Writable({
    write(_chunk, _encoding, callback) {
      callback();
    },
  });
  await assert.rejects(
    receiveCompanionRecording({ port, token, recordingId, sink }),
    { code: "MOBILE_PROTOCOL_ERROR" },
  );
  assert.equal(sink.destroyed, true);
});

test("recording receiver rejects digest mismatch and destroys the destination stream", async (t) => {
  const port = await serve(t, (_request, response, body) => {
    headers(response, body, media, "0".repeat(64));
    response.end(media);
  });
  const sink = new Writable({
    write(_chunk, _encoding, callback) {
      callback();
    },
  });
  await assert.rejects(
    receiveCompanionRecording({ port, token, recordingId, sink }),
    { code: "MOBILE_RECORDING_INVALID_MEDIA" },
  );
  assert.equal(sink.destroyed, true);
});

test("recording receiver cancellation stops an active body without issuing another request", async (t) => {
  let requests = 0;
  const accepted = Promise.withResolvers();
  const port = await serve(t, (_request, response, body) => {
    requests++;
    headers(response, body);
    response.write(media.subarray(0, 128));
    accepted.resolve();
  });
  const controller = new AbortController();
  const sink = new Writable({
    write(_chunk, _encoding, callback) {
      callback();
    },
  });
  const pending = receiveCompanionRecording(
    { port, token, recordingId, sink },
    { signal: controller.signal },
  );
  await accepted.promise;
  controller.abort();
  await assert.rejects(pending, { code: "MOBILE_CANCELLED" });
  assert.equal(requests, 1);
  assert.equal(sink.destroyed, true);
});

test("recording receiver rejects credentials or path-shaped recording identifiers before I/O", async () => {
  const sink = new Writable({
    write(_chunk, _encoding, callback) {
      callback();
    },
  });
  await assert.rejects(
    receiveCompanionRecording({
      port: 1,
      token,
      recordingId: "../private",
      sink,
    }),
    { code: "MOBILE_INVALID_ARGUMENT" },
  );
});
