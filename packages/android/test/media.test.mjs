import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { createWriteStream, open, write, close } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { MobileError } from "../dist/core/errors.js";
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
  const result = await receiveCompanionRecording(
    { port, token, recordingId, sink },
    {
      authorize(target) {
        assert.deepEqual(target, {
          type: "url",
          value: `http://127.0.0.1:${port}/nexum-mobile/v1/media/download`,
          access: "read",
        });
      },
    },
  );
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

test(
  "recording receiver handles real file-open errors while HTTP headers are pending",
  { timeout: 5000 },
  async (t) => {
    const directory = await mkdtemp(
      join(tmpdir(), "nexum-recording-receiver-"),
    );
    t.after(() => rm(directory, { recursive: true, force: true }));
    const existing = join(directory, "existing.mp4");
    await writeFile(existing, "preserve");

    for (const destination of [
      existing,
      join(directory, "missing", "capture.mp4"),
    ]) {
      await t.test(
        destination === existing ? "EEXIST" : "ENOENT",
        async (t) => {
          const accepted = Promise.withResolvers();
          const peerClosed = Promise.withResolvers();
          let requests = 0;
          const port = await serve(t, (_request, response) => {
            requests++;
            response.once("close", peerClosed.resolve);
            // Hold response headers until the client tears down the failed transfer.
            accepted.resolve();
          });
          const sink = createWriteStream(destination, {
            flags: "wx",
            fs: {
              // Keep the real filesystem failure deterministic: it occurs only
              // after the real HTTP server has accepted the request.
              open(...args) {
                void accepted.promise.then(() => open(...args));
              },
              write,
              close,
            },
          });
          const pending = receiveCompanionRecording({
            port,
            token,
            recordingId,
            sink,
          });
          await accepted.promise;
          await assert.rejects(pending, {
            code: "MOBILE_RECORDING_TRANSFER_FAILED",
          });
          await peerClosed.promise;
          assert.equal(requests, 1);
          assert.equal(sink.destroyed, true);
          assert.equal(sink.closed, true);
          assert.equal(sink.listenerCount("error"), 0);
        },
      );
    }
    assert.equal(await readFile(existing, "utf8"), "preserve");
  },
);

test(
  "recording receiver aborts a pending HTTP request when its sink closes without an error",
  { timeout: 5000 },
  async (t) => {
    const accepted = Promise.withResolvers();
    const peerClosed = Promise.withResolvers();
    let requests = 0;
    const port = await serve(t, (_request, response) => {
      requests++;
      response.once("close", peerClosed.resolve);
      accepted.resolve();
    });
    const sink = new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
    });
    const pending = receiveCompanionRecording({
      port,
      token,
      recordingId,
      sink,
    });
    await accepted.promise;
    sink.destroy();
    await assert.rejects(pending, { code: "MOBILE_RECORDING_TRANSFER_FAILED" });
    await peerClosed.promise;
    assert.equal(requests, 1);
    assert.equal(sink.closed, true);
    assert.equal(sink.listenerCount("error"), 0);
  },
);

test("recording receiver rejects an already closed sink before HTTP I/O", async (t) => {
  let requests = 0;
  const port = await serve(t, () => {
    requests++;
  });
  const sink = new Writable({
    write(_chunk, _encoding, callback) {
      callback();
    },
  });
  await new Promise((resolve) => {
    sink.once("close", resolve);
    sink.destroy();
  });
  await assert.rejects(
    receiveCompanionRecording({ port, token, recordingId, sink }),
    {
      code: "MOBILE_RECORDING_TRANSFER_FAILED",
    },
  );
  assert.equal(requests, 0);
  assert.equal(sink.listenerCount("error"), 0);
});

test("recording receiver rejects a sink still being destroyed before HTTP I/O", async (t) => {
  let requests = 0;
  const port = await serve(t, () => {
    requests++;
  });
  const sink = new Writable({
    write(_chunk, _encoding, callback) {
      callback();
    },
    destroy(_error, callback) {
      setImmediate(callback);
    },
  });
  sink.destroy();
  assert.equal(sink.closed, false);
  await assert.rejects(
    receiveCompanionRecording({ port, token, recordingId, sink }),
    { code: "MOBILE_RECORDING_TRANSFER_FAILED" },
  );
  assert.equal(requests, 0);
  assert.equal(sink.closed, true);
  assert.equal(sink.listenerCount("error"), 0);
});

test(
  "recording receiver cancels before headers and waits for asynchronous sink failure during teardown",
  { timeout: 5000 },
  async (t) => {
    const accepted = Promise.withResolvers();
    const peerClosed = Promise.withResolvers();
    let requests = 0;
    const port = await serve(t, (_request, response) => {
      requests++;
      response.once("close", peerClosed.resolve);
      accepted.resolve();
    });
    const controller = new AbortController();
    const sink = new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
      destroy(_error, callback) {
        setImmediate(() => callback(new Error("Destination teardown failed.")));
      },
    });
    const pending = receiveCompanionRecording(
      { port, token, recordingId, sink },
      { signal: controller.signal },
    );
    await accepted.promise;
    controller.abort();
    await assert.rejects(pending, { code: "MOBILE_CANCELLED" });
    await peerClosed.promise;
    assert.equal(requests, 1);
    assert.equal(sink.destroyed, true);
    assert.equal(sink.closed, true);
    assert.equal(sink.listenerCount("error"), 0);
  },
);

test(
  "recording receiver denies the actual URL before HTTP I/O and handles a pending file-open error",
  { timeout: 5000 },
  async (t) => {
    let requests = 0;
    const port = await serve(t, () => {
      requests++;
    });
    const directory = await mkdtemp(
      join(tmpdir(), "nexum-recording-authorization-"),
    );
    t.after(() => rm(directory, { recursive: true, force: true }));
    const destination = join(directory, "existing.mp4");
    await writeFile(destination, "preserve");
    const sink = createWriteStream(destination, { flags: "wx" });
    let checks = 0;
    await assert.rejects(
      receiveCompanionRecording(
        { port, token, recordingId, sink },
        {
          authorize(target) {
            checks++;
            assert.deepEqual(target, {
              type: "url",
              value: `http://127.0.0.1:${port}/nexum-mobile/v1/media/download`,
              access: "read",
            });
            throw new MobileError(
              "MOBILE_AUTHORIZATION_DENIED",
              "Denied by this invocation.",
            );
          },
        },
      ),
      { code: "MOBILE_AUTHORIZATION_DENIED" },
    );
    assert.equal(checks, 1);
    assert.equal(requests, 0);
    assert.equal(sink.destroyed, true);
    assert.equal(sink.closed, true);
    assert.equal(sink.listenerCount("error"), 0);
    assert.equal(await readFile(destination, "utf8"), "preserve");
  },
);

test(
  "recording receiver handles a pending real file-open error when preflight rejects the call",
  { timeout: 5000 },
  async (t) => {
    let requests = 0;
    const port = await serve(t, () => {
      requests++;
    });
    const directory = await mkdtemp(
      join(tmpdir(), "nexum-recording-preflight-"),
    );
    t.after(() => rm(directory, { recursive: true, force: true }));
    const destination = join(directory, "existing.mp4");
    await writeFile(destination, "preserve");
    const cancelled = new AbortController();
    cancelled.abort();

    for (const scenario of [
      {
        name: "already cancelled",
        recordingId,
        context: { signal: cancelled.signal },
        code: "MOBILE_CANCELLED",
      },
      {
        name: "invalid recording identifier",
        recordingId: "../private",
        context: undefined,
        code: "MOBILE_INVALID_ARGUMENT",
      },
    ]) {
      await t.test(scenario.name, async () => {
        const sink = createWriteStream(destination, { flags: "wx" });
        await assert.rejects(
          receiveCompanionRecording(
            { port, token, recordingId: scenario.recordingId, sink },
            scenario.context,
          ),
          { code: scenario.code },
        );
        assert.equal(requests, 0);
        assert.equal(sink.destroyed, true);
        assert.equal(sink.closed, true);
        assert.equal(sink.listenerCount("error"), 0);
      });
    }
    assert.equal(await readFile(destination, "utf8"), "preserve");
  },
);
