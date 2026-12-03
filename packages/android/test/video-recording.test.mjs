import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { finished } from "node:stream/promises";
import {
  VideoRecordingService,
  maximumVideoBytes,
} from "../dist/recording/video.js";
import { MobileError } from "../dist/core/errors.js";
import { registerVideoMethods } from "../dist/extension/video-methods.js";

const context = { authorize() {} };
const fixtureVideo = Buffer.concat([
  Buffer.from([0, 0, 0, 24]),
  Buffer.from("ftypisom-fixture-video-payload"),
]);
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
function fixture() {
  const closure = Promise.withResolvers();
  const calls = [],
    resources = [],
    reports = [];
  let input,
    active = false,
    state = "awaiting_consent",
    transferredSink;
  const nativeId = randomUUID();
  const facts = () => ({
    recordingId: nativeId,
    state,
    durationLimitMs: input.durationMs,
    audio: input.audio,
    maximumBytes: maximumVideoBytes,
    serviceAttached: state === "recording",
    activeTransfers: 0,
    token: "PRIVATE_FIXTURE_TOKEN",
    port: 12345,
    installationId: "PRIVATE_FIXTURE_INSTALLATION",
    ...(state === "completed"
      ? {
          metadata: {
            mimeType: "video/mp4",
            durationMs: 1000,
            width: 640,
            height: 1280,
            hasAudio: input.audio,
            bytes: fixtureVideo.length,
            path: "/private/native/capture.mp4",
          },
        }
      : { metadata: {} }),
  });
  const session = {
    device: { id: "fixture-android-device", driverId: "android-companion" },
    closed: closure.promise,
    async prepareRecording(value, call) {
      call?.authorize?.({
        type: "connection",
        value: this.device.id,
        access: "write",
      });
      calls.push("prepare");
      input = value;
      active = true;
      return facts();
    },
    async recordingStatus(value, call) {
      assert.equal(value.recordingId, nativeId);
      call?.authorize?.({
        type: "connection",
        value: this.device.id,
        access: "read",
      });
      calls.push("status");
      return facts();
    },
    async stopRecording(value, call) {
      assert.equal(value.recordingId, nativeId);
      call?.authorize?.({
        type: "connection",
        value: this.device.id,
        access: "write",
      });
      calls.push("stop");
      state = "completed";
      return facts();
    },
    async discardRecording(value, call) {
      assert.equal(value.recordingId, nativeId);
      assert.equal(call.authorize, undefined);
      assert.equal(call.signal, undefined);
      assert.ok(call.deadline > Date.now());
      calls.push("discard");
      active = false;
      return { recordingId: nativeId, discarded: true };
    },
    async downloadRecording(value, call) {
      assert.equal(value.recordingId, nativeId);
      call?.authorize?.({
        type: "connection",
        value: this.device.id,
        access: "read",
      });
      calls.push("download");
      transferredSink = value.sink;
      const done = finished(value.sink, { cleanup: true });
      value.sink.end(fixtureVideo);
      await done;
      return {
        mimeType: "video/mp4",
        bytes: fixtureVideo.length,
        sha256: hash(fixtureVideo),
      };
    },
    async close() {
      calls.push("session.close");
      active = false;
      closure.resolve();
    },
  };
  const managed = {
    async register({ kind, value }) {
      calls.push("register");
      assert.equal(kind, "android-video-recording");
      assert.equal(active, false);
      assert.ok(value.closed instanceof Promise);
      const controller = new AbortController();
      const ref = {
        id: `res_${randomUUID().replaceAll("-", "")}`,
        kind,
        value,
        signal: controller.signal,
        report(details) {
          reports.push(details);
        },
        controller,
      };
      resources.push(ref);
      return ref;
    },
    async handoff(id) {
      assert.equal(id, resources.at(-1).id);
      calls.push("handoff");
      return { resourceId: id };
    },
  };
  return {
    session,
    calls,
    closure,
    managed,
    resources,
    reports,
    nativeId,
    facts,
    get active() {
      return active;
    },
    get transferredSink() {
      return transferredSink;
    },
    complete() {
      state = "completed";
    },
    setState(value) {
      state = value;
    },
  };
}
async function settled(promise) {
  let closed = false;
  void promise.then(() => {
    closed = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  return closed;
}

test("video prepare registers a cold actual controller before Native work and hands off after awaiting consent", async () => {
  const f = fixture(),
    videos = new VideoRecordingService();
  const value = await videos.prepare(f.session, {}, context, f.managed);
  assert.deepEqual(f.calls, ["register", "prepare", "handoff"]);
  assert.equal(value.state, "awaiting_consent");
  assert.equal(value.durationLimitMs, 10000);
  assert.equal(value.audio, false);
  assert.equal(value.maximumBytes, maximumVideoBytes);
  assert.notEqual(value.recordingId, f.nativeId);
  assert.equal(value.recordingId, f.resources[0].value.id);
  const output = JSON.stringify({ value, reports: f.reports });
  for (const privateValue of [
    f.nativeId,
    "PRIVATE_FIXTURE",
    "12345",
    "/private/native",
  ])
    assert.equal(output.includes(privateValue), false);
  assert.equal(await settled(f.resources[0].value.closed), false);
  await videos.discard(f.session, value.recordingId, context);
  assert.equal(await settled(f.resources[0].value.closed), true);
  assert.equal(f.calls.includes("session.close"), false);
});

test("Local Client uses the same service with a real local controller lifetime", async () => {
  const f = fixture(),
    videos = new VideoRecordingService();
  const value = await videos.prepare(f.session, { durationMs: 1000 });
  assert.equal(value.state, "awaiting_consent");
  assert.deepEqual(f.calls, ["prepare"]);
  await videos.dispose();
  assert.deepEqual(f.calls, ["prepare", "discard"]);
  assert.equal(f.active, false);
});

test("invalid options, missing Companion support and pre-cancel perform no Native I/O", async () => {
  const f = fixture(),
    videos = new VideoRecordingService();
  for (const input of [
    { durationMs: 999 },
    { durationMs: 30001 },
    { durationMs: null },
    { audio: null },
    { audio: "true" },
    { unknown: true },
  ])
    await assert.rejects(videos.prepare(f.session, input, context, f.managed), {
      code: "MOBILE_INVALID_ARGUMENT",
    });
  const input = {};
  Object.defineProperty(input, "audio", {
    enumerable: true,
    get() {
      throw Error("accessor executed");
    },
  });
  await assert.rejects(videos.prepare(f.session, input, context, f.managed), {
    code: "MOBILE_INVALID_ARGUMENT",
  });
  await assert.rejects(
    videos.prepare({ device: f.session.device }, {}, context, f.managed),
    { code: "MOBILE_CAPABILITY_UNAVAILABLE" },
  );
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    videos.prepare(
      f.session,
      {},
      { ...context, signal: controller.signal },
      f.managed,
    ),
    { code: "MOBILE_CANCELLED" },
  );
  assert.deepEqual(f.calls, []);
});

test("one session cannot race two registrations and options are frozen before registration awaits", async () => {
  const f = fixture(),
    videos = new VideoRecordingService();
  const entered = Promise.withResolvers(),
    ready = Promise.withResolvers();
  const register = f.managed.register;
  f.managed.register = async (value) => {
    entered.resolve();
    await ready.promise;
    return register(value);
  };
  const input = { durationMs: 1000, audio: false };
  const preparing = videos.prepare(f.session, input, context, f.managed);
  await entered.promise;
  input.durationMs = 30000;
  input.audio = true;
  await assert.rejects(videos.prepare(f.session, {}, context, f.managed), {
    code: "MOBILE_DEVICE_BUSY",
  });
  ready.resolve();
  const value = await preparing;
  assert.equal(value.durationLimitMs, 1000);
  assert.equal(value.audio, false);
  await videos.dispose();
});

test("prepare resource cancellation before start closes the cold controller without work", async () => {
  const f = fixture(),
    videos = new VideoRecordingService();
  const register = f.managed.register;
  f.managed.register = async (input) => {
    const ref = await register(input);
    ref.controller.abort();
    return ref;
  };
  await assert.rejects(videos.prepare(f.session, {}, context, f.managed), {
    code: "MOBILE_CANCELLED",
    effect: "no_effect",
  });
  assert.deepEqual(f.calls, ["register"]);
  assert.equal(await settled(f.resources[0].value.closed), true);
});

test("current authorization and session ownership are checked independently for every operation", async () => {
  const f = fixture(),
    videos = new VideoRecordingService();
  const value = await videos.prepare(f.session, {}, context, f.managed);
  const before = f.calls.length;
  const other = fixture();
  await assert.rejects(
    async () => videos.status(other.session, value.recordingId, context),
    { code: "MOBILE_RECORDING_NOT_FOUND" },
  );
  const denied = Object.assign(new Error("denied"), { code: "forbidden" });
  for (const action of ["status", "stop", "download", "discard"])
    await assert.rejects(
      async () =>
        videos[action](f.session, value.recordingId, {
          authorize() {
            throw denied;
          },
        }),
      (error) => error === denied,
    );
  assert.equal(f.calls.length, before);
  await videos.dispose();
});

test("prepare handoff releases the original invocation but later methods use fresh authorization", async () => {
  const f = fixture(),
    videos = new VideoRecordingService();
  const previous = new AbortController();
  const value = await videos.prepare(
    f.session,
    {},
    { ...context, signal: previous.signal },
    f.managed,
  );
  previous.abort();
  assert.equal(
    (await videos.status(f.session, value.recordingId, context)).state,
    "awaiting_consent",
  );
  const stopped = await videos.stop(f.session, value.recordingId, context);
  assert.equal(stopped.state, "completed");
  assert.equal(await settled(f.resources[0].value.closed), false);
  await videos.discard(f.session, value.recordingId, context);
});

test("cancellation or deadline after Native stop preserves its dispatched effect", async (t) => {
  for (const mode of ["cancel", "deadline"])
    await t.test(mode, async (t) => {
      const f = fixture(),
        videos = new VideoRecordingService();
      const value = await videos.prepare(f.session, {}, context, f.managed);
      const controller = new AbortController();
      let clock = Date.now();
      t.mock.method(Date, "now", () => clock);
      const stop = f.session.stopRecording;
      f.session.stopRecording = async (...args) => {
        const result = await stop.apply(f.session, args);
        if (mode === "cancel") controller.abort();
        else clock += 100;
        return result;
      };
      await assert.rejects(
        videos.stop(f.session, value.recordingId, {
          ...context,
          signal: controller.signal,
          deadline: clock + 50,
        }),
        {
          code:
            mode === "cancel" ? "MOBILE_CANCELLED" : "MOBILE_DEADLINE_EXCEEDED",
          effect: "unknown",
        },
      );
      assert.equal(f.calls.filter((call) => call === "stop").length, 1);
      await videos.dispose();
    });
});

test("explicit audio requires its current grant at prepare and download I/O", async () => {
  const f = fixture(),
    videos = new VideoRecordingService(),
    grants = [];
  const value = await videos.prepare(
    f.session,
    { durationMs: 1000, audio: true },
    {
      authorize(target) {
        grants.push(target);
      },
    },
    f.managed,
  );
  assert.ok(
    grants.filter((target) => target.access === "recordings.video.audio")
      .length >= 2,
  );
  f.complete();
  const denied = Object.assign(new Error("audio revoked"), {
    code: "forbidden",
  });
  await assert.rejects(
    async () =>
      videos.download(f.session, value.recordingId, {
        authorize(target) {
          if (target.access === "recordings.video.audio") throw denied;
        },
      }),
    (error) => error === denied,
  );
  assert.equal(f.calls.includes("download"), false);
  await videos.discard(f.session, value.recordingId, context);
});

test("download verifies exact bounded stream bytes and preserves Native media until explicit discard", async () => {
  const f = fixture(),
    videos = new VideoRecordingService();
  const value = await videos.prepare(f.session, {}, context, f.managed);
  await assert.rejects(videos.download(f.session, value.recordingId, context), {
    code: "MOBILE_RECORDING_NOT_READY",
  });
  f.complete();
  const file = await videos.download(f.session, value.recordingId, context);
  assert.deepEqual(file.data, fixtureVideo);
  assert.equal(file.bytes, fixtureVideo.length);
  assert.equal(file.mimeType, "video/mp4");
  assert.equal(file.sha256, hash(fixtureVideo));
  assert.equal(f.transferredSink.closed, true);
  assert.equal(f.active, true);
  assert.equal(await settled(f.resources[0].value.closed), false);
  await videos.discard(f.session, value.recordingId, context);
});

test("invalid ftyp, changed byte count and mismatched digest are rejected before returning a file", async () => {
  for (const mode of ["header", "length", "digest"]) {
    const f = fixture(),
      videos = new VideoRecordingService();
    const value = await videos.prepare(f.session, {}, context, f.managed);
    f.complete();
    f.session.downloadRecording = async ({ sink }) => {
      const data = Buffer.from(fixtureVideo);
      if (mode === "header") data.fill(0, 4, 8);
      const done = finished(sink, { cleanup: true });
      sink.end(data);
      await done;
      return {
        mimeType: "video/mp4",
        bytes: data.length + (mode === "length" ? 1 : 0),
        sha256: mode === "digest" ? "0".repeat(64) : hash(data),
      };
    };
    await assert.rejects(
      videos.download(f.session, value.recordingId, context),
      { code: "MOBILE_RECORDING_INVALID_MEDIA", effect: "no_effect" },
    );
    await videos.dispose();
  }
});

test("oversized streamed data is rejected at the writable budget boundary", async () => {
  const f = fixture(),
    videos = new VideoRecordingService();
  const value = await videos.prepare(f.session, {}, context, f.managed);
  f.complete();
  f.session.downloadRecording = async ({ sink }) => {
    const done = finished(sink, { cleanup: true });
    sink.end(Buffer.alloc(fixtureVideo.length + 1));
    await done;
    return {
      mimeType: "video/mp4",
      bytes: fixtureVideo.length + 1,
      sha256: "0".repeat(64),
    };
  };
  await assert.rejects(videos.download(f.session, value.recordingId, context), {
    code: "MOBILE_OUTPUT_LIMIT",
  });
  await videos.dispose();
});

test("an unexpected audio track is not delivered after audio=false prepare", async () => {
  const f = fixture(),
    videos = new VideoRecordingService();
  const value = await videos.prepare(f.session, {}, context, f.managed);
  f.complete();
  f.session.recordingStatus = async () => {
    const value = f.facts();
    value.metadata.hasAudio = true;
    return value;
  };
  await assert.rejects(videos.download(f.session, value.recordingId, context), {
    code: "MOBILE_PROTOCOL_ERROR",
  });
  assert.equal(f.calls.includes("download"), false);
  await videos.dispose();
});

test("discard aborts and waits for an in-flight transfer before Native cleanup and physical closed", async () => {
  const f = fixture(),
    videos = new VideoRecordingService();
  const value = await videos.prepare(f.session, {}, context, f.managed);
  f.complete();
  const entered = Promise.withResolvers();
  let sinkClosed = false;
  f.session.downloadRecording = async ({ sink }, call) => {
    const done = finished(sink, { cleanup: true });
    void done.catch(() => {});
    const abort = () =>
      sink.destroy(new MobileError("MOBILE_CANCELLED", "fixture cancel"));
    call.signal.addEventListener("abort", abort, { once: true });
    sink.once("close", () => {
      sinkClosed = true;
    });
    sink.write(fixtureVideo.subarray(0, 12));
    entered.resolve();
    try {
      await done;
    } finally {
      call.signal.removeEventListener("abort", abort);
    }
    return { mimeType: "video/mp4", bytes: 12, sha256: "0".repeat(64) };
  };
  const download = videos.download(f.session, value.recordingId, context);
  void download.catch(() => {});
  await entered.promise;
  const discard = f.session.discardRecording;
  f.session.discardRecording = async (...input) => {
    assert.equal(sinkClosed, true);
    return discard.apply(f.session, input);
  };
  const result = await videos.discard(f.session, value.recordingId, context);
  await assert.rejects(download, { code: "MOBILE_CANCELLED" });
  assert.equal(result.state, "closed");
  assert.equal(await settled(f.resources[0].value.closed), true);
});

test("unknown prepare and malformed successful identity remain unconfirmed until the same session really closes", async () => {
  for (const mode of ["unknown", "missing_identity"]) {
    const f = fixture(),
      videos = new VideoRecordingService();
    f.session.prepareRecording = async () => {
      f.calls.push("prepare");
      if (mode === "unknown")
        throw new MobileError("MOBILE_OPERATION_TIMEOUT", "lost response", {
          effect: "unknown",
        });
      return { state: "awaiting_consent" };
    };
    await assert.rejects(videos.prepare(f.session, {}, context, f.managed), {
      code: "MOBILE_CLEANUP_FAILED",
      effect: "unknown",
    });
    const resource = f.resources[0].value;
    assert.equal(
      (await videos.status(f.session, resource.id, context)).state,
      "cleanup_pending",
    );
    assert.equal(await settled(resource.closed), false);
    await assert.rejects(videos.dispose(), { code: "MOBILE_CLEANUP_FAILED" });
    assert.equal(f.calls.filter((call) => call === "prepare").length, 1);
    assert.equal(f.calls.includes("discard"), false);
    assert.equal(f.calls.includes("session.close"), false);
    await f.session.close();
    await resource.closed;
    await videos.dispose();
  }
});

test("known prepare refusal with no_effect closes the registered cold resource", async () => {
  const f = fixture(),
    videos = new VideoRecordingService();
  f.session.prepareRecording = async () => {
    throw new MobileError("MOBILE_DEVICE_BUSY", `private ${f.nativeId}`, {
      effect: "no_effect",
    });
  };
  await assert.rejects(
    videos.prepare(f.session, {}, context, f.managed),
    (error) =>
      error.code === "MOBILE_DEVICE_BUSY" &&
      error.effect === "no_effect" &&
      !String(error).includes(f.nativeId),
  );
  assert.equal(await settled(f.resources[0].value.closed), true);
  assert.equal(f.calls.includes("discard"), false);
});

test("failed cleanup preserves pending closed and retries only the same known capture", async () => {
  const f = fixture(),
    videos = new VideoRecordingService();
  const value = await videos.prepare(f.session, {}, context, f.managed);
  const discard = f.session.discardRecording;
  let attempts = 0;
  f.session.discardRecording = async (...input) => {
    if (++attempts === 1)
      throw new MobileError(
        "MOBILE_OPERATION_TIMEOUT",
        `private ${f.nativeId}`,
        { effect: "unknown" },
      );
    return discard.apply(f.session, input);
  };
  await assert.rejects(videos.discard(f.session, value.recordingId, context), {
    code: "MOBILE_CLEANUP_FAILED",
    effect: "unknown",
  });
  assert.equal(await settled(f.resources[0].value.closed), false);
  assert.equal(
    (await videos.status(f.session, value.recordingId, context)).state,
    "cleanup_pending",
  );
  await videos.discard(f.session, value.recordingId, context);
  assert.equal(await settled(f.resources[0].value.closed), true);
  assert.equal(attempts, 2);
  assert.equal(f.calls.filter((call) => call === "prepare").length, 1);
});

test("expired known capture and actual session closure are valid cleanup proofs", async () => {
  for (const mode of ["not_found", "session_closed"]) {
    const f = fixture(),
      videos = new VideoRecordingService();
    const value = await videos.prepare(f.session, {}, context, f.managed);
    if (mode === "not_found")
      f.session.discardRecording = async () => {
        throw new MobileError("MOBILE_RECORDING_NOT_FOUND", "expired");
      };
    else await f.session.close();
    if (mode === "not_found")
      await videos.discard(f.session, value.recordingId, context);
    await f.resources[0].value.closed;
    await videos.dispose();
    assert.equal(await settled(f.resources[0].value.closed), true);
  }
});

test("handoff failure and call cancellation after prepare discard only the owned capture", async () => {
  for (const mode of ["handoff_failed", "cancelled"]) {
    const f = fixture(),
      videos = new VideoRecordingService(),
      controller = new AbortController();
    f.managed.handoff = async () => {
      if (mode === "cancelled") controller.abort();
      else
        throw Object.assign(Error("handoff rejected"), { code: "forbidden" });
    };
    await assert.rejects(
      videos.prepare(
        f.session,
        {},
        { ...context, signal: controller.signal },
        f.managed,
      ),
      (error) =>
        error.code ===
        (mode === "cancelled" ? "MOBILE_CANCELLED" : "forbidden"),
    );
    assert.equal(await settled(f.resources[0].value.closed), true);
    assert.equal(f.calls.filter((call) => call === "discard").length, 1);
    assert.equal(f.calls.includes("session.close"), false);
  }
});

test("Native error messages and private facts do not cross public status or stop boundaries", async () => {
  const f = fixture(),
    videos = new VideoRecordingService();
  const value = await videos.prepare(f.session, {}, context, f.managed);
  for (const [action, method] of [
    ["status", "recordingStatus"],
    ["stop", "stopRecording"],
  ]) {
    f.session[method] = async () => {
      throw new MobileError("MOBILE_OPERATION_TIMEOUT", f.nativeId, {
        cause: f.nativeId,
        effect: "unknown",
      });
    };
    await assert.rejects(
      videos[action](f.session, value.recordingId, context),
      (error) =>
        error.code === "MOBILE_OPERATION_TIMEOUT" &&
        !String(error).includes(f.nativeId) &&
        error.cause === undefined,
    );
  }
  await videos.dispose();
});

test("resource cancellation fences new Native work synchronously", async () => {
  const f = fixture(),
    videos = new VideoRecordingService();
  const value = await videos.prepare(f.session, {}, context, f.managed);
  f.complete();
  const before = f.calls.length;
  f.resources[0].controller.abort();
  await assert.rejects(
    async () => videos.download(f.session, value.recordingId, context),
    { code: "MOBILE_RECORDING_CLEANUP_PENDING" },
  );
  await f.resources[0].value.closed;
  assert.deepEqual(f.calls.slice(before), ["discard"]);
});

test("permission or pairing errors cannot substitute for actual capture cleanup", async () => {
  for (const code of [
    "MOBILE_COMPANION_PAIRING_REQUIRED",
    "MOBILE_PERMISSION_REQUIRED",
    "MOBILE_SESSION_CLOSED",
  ]) {
    const f = fixture(),
      videos = new VideoRecordingService();
    const value = await videos.prepare(f.session, {}, context, f.managed);
    f.session.discardRecording = async () => {
      throw new MobileError(code, "fixture refusal");
    };
    await assert.rejects(
      videos.discard(f.session, value.recordingId, context),
      { code: "MOBILE_CLEANUP_FAILED" },
    );
    assert.equal(await settled(f.resources[0].value.closed), false);
    await f.session.close();
    await f.resources[0].value.closed;
    await videos.dispose();
  }
});

test("a rejected session close is not closure proof and known capture cleanup can still be retried", async () => {
  const f = fixture(),
    videos = new VideoRecordingService();
  const value = await videos.prepare(f.session, {}, context, f.managed);
  const discard = f.session.discardRecording;
  f.closure.reject(new Error("fixture unconfirmed close"));
  f.session.discardRecording = async () => {
    throw new MobileError("MOBILE_COMPANION_NOT_READY", "fixture offline");
  };
  await assert.rejects(videos.dispose(), { code: "MOBILE_CLEANUP_FAILED" });
  assert.equal(await settled(f.resources[0].value.closed), false);
  f.session.discardRecording = discard;
  await videos.discard(f.session, value.recordingId, context);
  await f.resources[0].value.closed;
});

test("Extension video methods use the same business and native file output with bounded reservation", async () => {
  const f = fixture(),
    videos = new VideoRecordingService(),
    methods = {},
    files = [],
    budgets = [];
  const service = {
    session(connectionId) {
      assert.equal(connectionId, "connection");
      return f.session;
    },
    context() {
      return context;
    },
  };
  registerVideoMethods(
    (name, description, schema, handle) => {
      methods[name] = { description, schema, handle };
    },
    service,
    videos,
  );
  assert.deepEqual(Object.keys(methods).sort(), [
    "recordings.video.discard",
    "recordings.video.download",
    "recordings.video.prepare",
    "recordings.video.status",
    "recordings.video.stop",
  ]);
  const call = {
    resources: f.managed,
    storage: {
      async reserve(bytes) {
        budgets.push(bytes);
        return {
          release() {
            budgets.push("released");
          },
        };
      },
    },
    output: {
      file(value) {
        files.push(value);
        return { kind: "native-file-intent" };
      },
    },
  };
  const value = await methods["recordings.video.prepare"].handle(
    { connectionId: "connection", durationMs: 1000 },
    call,
  );
  f.complete();
  const result = await methods["recordings.video.download"].handle(
    { connectionId: "connection", recordingId: value.recordingId },
    call,
  );
  assert.deepEqual(result, { kind: "native-file-intent" });
  assert.equal(files[0].mimeType, "video/mp4");
  assert.equal(files[0].name, "nexum-recording.mp4");
  assert.deepEqual(files[0].data, fixtureVideo);
  assert.deepEqual(budgets, [maximumVideoBytes, "released"]);
  await methods["recordings.video.discard"].handle(
    { connectionId: "connection", recordingId: value.recordingId },
    call,
  );
});
