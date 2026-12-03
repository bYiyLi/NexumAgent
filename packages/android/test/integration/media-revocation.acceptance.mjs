import assert from "node:assert/strict";
import { request } from "node:http";
import { randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import {
  AndroidAdbDriver,
  deviceSerial,
} from "../../dist/drivers/android-adb/index.js";
import { AndroidCompanionDriver } from "../../dist/drivers/android-companion/index.js";
import {
  CompanionTransport,
  companionProtocol,
} from "../../dist/drivers/android-companion/transport.js";

// 只操作已获授权的测试设备与自有 Activity；不强停 App 或重启 ADB。
const adbPath = process.env.NEXUM_ANDROID_ADB;
assert.ok(adbPath, "Set NEXUM_ANDROID_ADB to the approved ADB executable");
const context = () => ({
  deadline: Date.now() + 30000,
  operationId: "phase56-media-revocation-acceptance",
});
const driver = new AndroidAdbDriver({ adbPath });
const ready = (await driver.discover()).filter(
  (device) => device.status === "online",
);
const selected = process.env.NEXUM_ANDROID_DEVICE_ID
  ? ready.find((device) => device.id === process.env.NEXUM_ANDROID_DEVICE_ID)
  : ready.length === 1
    ? ready[0]
    : undefined;
assert.ok(selected, "Select one approved online Android test device");
const serial = deviceSerial(selected.id);
const adb = await driver.connect({ deviceId: selected.id });
const forwardList = async () =>
  (await driver.runner.run(["forward", "--list"], context()))
    .toString()
    .trim()
    .split("\n")
    .filter(Boolean)
    .sort();
const baseline = await forwardList();
const flatten = (tree) =>
  tree.flatMap((node) => [node, ...flatten(node.children)]);
const launch = (activity) =>
  driver.runner.shell(
    serial,
    ["am", "start", "-W", "-n", activity],
    context(),
    true,
  );
async function tapText(texts) {
  const view = await adb.observe(context());
  const target = flatten(view.tree).find((node) => texts.includes(node.text));
  assert.ok(
    target,
    `Expected consent or own Companion control ${texts.join("/")}`,
  );
  await adb.tapNode(
    { nodeId: target.id, observationId: view.observationId },
    context(),
  );
}
async function until(read, accept, message, timeoutMs = 5000) {
  const end = Date.now() + timeoutMs;
  let value;
  do {
    value = await read();
    if (accept(value)) return value;
    await pause(100);
  } while (Date.now() < end);
  assert.fail(`${message}: ${JSON.stringify(value)}`);
}
async function bounded(pending, timeoutMs, message) {
  let timer;
  try {
    return await Promise.race([
      pending,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

let port;
let transport;
let token;
let rawRequest;
let rawResponse;
let reconnected;
let evidence;
try {
  const allocated = (
    await driver.runner.run(
      ["-s", serial, "forward", "--no-rebind", "tcp:0", "tcp:18765"],
      context(),
      true,
    )
  )
    .toString()
    .trim();
  assert.match(
    allocated,
    /^\d+$/,
    "ADB must report this test's allocated port",
  );
  port = Number(allocated);
  transport = new CompanionTransport(port);
  await launch("com.nexum.mobile.companion/.MainActivity");
  await tapText(["允许配对"]);
  const pairing = (
    await driver.runner.shell(
      serial,
      [
        "content",
        "query",
        "--uri",
        "content://com.nexum.mobile.companion.pairing/token",
      ],
      context(),
    )
  ).toString();
  const pairingToken = pairing.match(
    /\btoken=([A-Za-z0-9_-]{32,256})(?:\s|$)/,
  )?.[1];
  assert.ok(pairingToken, "The device must issue a one-use pairing credential");
  const paired = await transport.call(
    "pair",
    {},
    undefined,
    context(),
    true,
    pairingToken,
  );
  token = paired.sessionToken;
  assert.ok(
    typeof token === "string" && /^[A-Za-z0-9_-]{43}$/.test(token),
    "Pairing must return a valid session credential",
  );
  const call = (route, input = {}) =>
    transport.call(route, input, token, context());
  assert.equal(
    (await call("device")).sessionCount,
    1,
    "Native UI revocation requires an isolated test session",
  );
  const prepared = await call("media/prepare", {
    durationMs: 12000,
    audio: false,
  });
  const recordingId = prepared.recordingId;
  await tapText(["开始已准备的屏幕录制"]);
  await tapText(["立即开始", "Start now", "开始录制"]);
  await until(
    () => call("media/status", { recordingId }),
    (state) => state.state === "recording",
    "Recording did not start",
  );
  await launch("com.nexum.mobile.testapp/.TestActivity");
  const screen = await call("ui");
  let direction = false;
  const completed = await until(
    async () => {
      const state = await call("media/status", { recordingId });
      if (state.state === "recording") {
        const { width, height } = screen.display;
        await call("actions", {
          type: "swipe",
          startX: Math.floor(width / 2),
          endX: Math.floor(width / 2),
          startY: Math.floor(height * (direction ? 0.5 : 0.8)),
          endY: Math.floor(height * (direction ? 0.8 : 0.5)),
          durationMs: 250,
        });
        direction = !direction;
      }
      return state;
    },
    (state) => ["completed", "failed", "cleanup_pending"].includes(state.state),
    "Recording did not finalize",
    25000,
  );
  assert.equal(completed.state, "completed", JSON.stringify(completed));

  const responseReady = Promise.withResolvers();
  const transferClosed = Promise.withResolvers();
  let received = 0;
  let interrupted = false;
  let ended = false;
  const body = JSON.stringify({
    protocolVersion: companionProtocol,
    requestId: randomUUID(),
    timeoutMs: 30000,
    authorization: { operationId: "phase56-native-ui-revocation" },
    input: { recordingId },
  });
  rawRequest = request(
    {
      hostname: "127.0.0.1",
      port,
      path: `/${companionProtocol}/media/download`,
      method: "POST",
      agent: false,
      headers: {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(body),
        Authorization: `Bearer ${token}`,
      },
    },
    (response) => {
      rawResponse = response;
      response.pause();
      response.on("data", (chunk) => {
        received += chunk.length;
      });
      response.on("aborted", () => {
        interrupted = true;
      });
      response.on("error", () => {
        interrupted = true;
      });
      response.on("end", () => {
        ended = true;
      });
      response.once("close", () => transferClosed.resolve());
      response.pause();
      responseReady.resolve(response);
    },
  );
  rawRequest.on("error", (error) => {
    interrupted = true;
    responseReady.reject(error);
    transferClosed.resolve();
  });
  rawRequest.end(body);
  const response = await bounded(
    responseReady.promise,
    5000,
    "Download response headers did not arrive",
  );
  assert.equal(response.statusCode, 200);
  const expectedBytes = Number(response.headers["content-length"]);
  assert.ok(Number.isSafeInteger(expectedBytes) && expectedBytes > 0);
  await launch("com.nexum.mobile.companion/.MainActivity");
  const active = await until(
    () => call("media/status", { recordingId }),
    (state) => state.activeTransfers > 0,
    "The paused download must still own a native transfer lease",
  );
  await tapText(["断开全部连接"]);
  await until(
    async () => {
      try {
        await call("device");
        return false;
      } catch (error) {
        if (error.code === "MOBILE_COMPANION_PAIRING_REQUIRED") return true;
        throw error;
      }
    },
    Boolean,
    "The device UI did not revoke the native session",
  );
  response.resume();
  await bounded(transferClosed.promise, 5000, "Revoked download did not close");
  assert.equal(
    interrupted,
    true,
    "Native revocation must interrupt the HTTP body",
  );
  assert.equal(
    ended,
    false,
    "Revoked download must not finish as a complete MP4",
  );
  assert.ok(
    received < expectedBytes,
    "Revocation must occur before the whole recording is transferred",
  );
  await tapText(["允许配对"]);
  reconnected = await new AndroidCompanionDriver({ adbPath }).connect(
    { deviceId: selected.id },
    context(),
  );
  const after = await reconnected.deviceStatus(context());
  assert.equal(
    after.sessionCount,
    1,
    "The revoked session must have been removed",
  );
  assert.deepEqual(
    after.media,
    {
      fileCount: 0,
      bytes: 0,
      currentState: "none",
      activeTransfers: 0,
    },
    "Native UI revocation must release the capture, private files and transfer leases",
  );
  const next = await reconnected.prepareRecording(
    { durationMs: 1000 },
    context(),
  );
  assert.equal(next.state, "awaiting_consent");
  assert.equal(
    (
      await reconnected.discardRecording(
        { recordingId: next.recordingId },
        context(),
      )
    ).discarded,
    true,
  );
  const afterDiscard = await reconnected.deviceStatus(context());
  assert.deepEqual(
    afterDiscard.media,
    after.media,
    "Preparing and discarding another capture must release its resources",
  );
  await reconnected.close();
  evidence = {
    passed: true,
    metadata: completed.metadata,
    activeTransfersBeforeRevocation: active.activeTransfers,
    interrupted: true,
    receivedBytes: received,
    expectedBytes,
    privateCacheEmpty: true,
    mediaAfterRevocation: after.media,
    mediaAfterPrepareDiscard: afterDiscard.media,
    nativeSessionCountAfterReconnect: after.sessionCount,
    rePairPrepareDiscard: true,
  };
} finally {
  rawResponse?.destroy();
  rawRequest?.destroy();
  await reconnected?.close();
  if (transport && token) await transport.call("close", {}, token, context());
  if (port) {
    const owned = (await forwardList()).some((line) => {
      const [device, local, remote] = line.trim().split(/\s+/);
      return (
        device === serial && local === `tcp:${port}` && remote === "tcp:18765"
      );
    });
    if (owned)
      await driver.runner.run(
        ["-s", serial, "forward", "--remove", `tcp:${port}`],
        context(),
        true,
      );
  }
  await adb.close();
  assert.deepEqual(
    await forwardList(),
    baseline,
    "Only this test's forwards may be removed",
  );
}
console.log(JSON.stringify({ ...evidence, forwardBaselineRestored: true }));
