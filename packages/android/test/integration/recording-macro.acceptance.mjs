import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  createAndroidCompanionClient,
  verifyState,
} from "../../dist/client/index.js";
import {
  AndroidAdbDriver,
  deviceSerial,
} from "../../dist/drivers/android-adb/index.js";

// 仅操作已安装的 Nexum 自有 Companion 与测试 Activity。
// 动作录制、回放和图片读取走公开 Client，ADB 只辅助发现、配对 UI 和 Forward 清理核对。
const adbPath = process.env.NEXUM_ANDROID_ADB;
assert.ok(adbPath, "Set NEXUM_ANDROID_ADB to the approved ADB executable");
const timeoutMs = Number(process.env.NEXUM_ANDROID_TIMEOUT_MS ?? 120_000);
assert.ok(
  Number.isSafeInteger(timeoutMs) &&
    timeoutMs >= 10_000 &&
    timeoutMs <= 600_000,
  "NEXUM_ANDROID_TIMEOUT_MS must be between 10000 and 600000 milliseconds",
);
const fixtureApp = "com.nexum.mobile.testapp";
const companionActivity = "com.nexum.mobile.companion/.MainActivity";
const adb = new AndroidAdbDriver({ adbPath });
const client = createAndroidCompanionClient({
  adbPath,
  context: {
    deadline: Date.now() + timeoutMs,
    signal: AbortSignal.timeout(timeoutMs),
    operationId: "phase56-recording-macro-acceptance",
  },
});
const all = (tree) => tree.flatMap((item) => [item, ...all(item.children)]);
const ownNode = (view, suffix) =>
  all(view.tree).find(
    (item) => item.resourceId === `${fixtureApp}:id/${suffix}`,
  );
const counterValue = (view) => {
  const match = /^Count: (\d+)$/.exec(ownNode(view, "counter")?.text ?? "");
  return match ? Number(match[1]) : null;
};
const context = () => ({
  deadline: Date.now() + 30_000,
  operationId: "phase56-recording-macro-setup",
});
const forwards = async () =>
  (await adb.runner.run(["forward", "--list"], context()))
    .toString()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .sort();
const safeError = (error) => ({
  code: typeof error?.code === "string" ? error.code : "ACCEPTANCE_FAILED",
  name: typeof error?.name === "string" ? error.name : "Error",
  message:
    typeof error?.message === "string"
      ? error.message.slice(0, 512)
      : "The acceptance operation failed.",
  ...(typeof error?.effect === "string" ? { effect: error.effect } : {}),
});

let operation = "discover";
let failure;
let failureOperation;
let adbSession;
let device;
let selected;
let recordingId;
let forwardsBefore;
let clientDisposed = false;
let forwardBaselineRestored = false;
let observedCounter = null;
let imageEvidence;
let recordedEvidence;
let replayEvidence;
const counts = {};
const checks = [];
const cleanupErrors = [];

async function expectCounter(expected, label) {
  operation = label;
  return await verifyState(
    async () => {
      const view = await device.observe();
      if (view.foregroundApp?.id === fixtureApp)
        observedCounter = counterValue(view);
      return view;
    },
    (view) =>
      view.foregroundApp?.id === fixtureApp && counterValue(view) === expected,
    context(),
    { timeoutMs: 8_000, intervalMs: 100 },
  );
}

async function resetFixture(label) {
  operation = `${label}-restart-own-fixture`;
  await device.apps.stop({ appId: fixtureApp });
  await device.apps.launch({ appId: fixtureApp });
  await expectCounter(0, `${label}-initial-counter`);
  operation = `${label}-reset-own-counter`;
  const reset = await device.ui.find({ resourceId: `${fixtureApp}:id/reset` });
  const receipt = await device.actions.tapNode(reset);
  assert.equal(receipt.status, "completed", "Own reset must be accepted once");
  const view = await expectCounter(0, `${label}-reset-readback`);
  assert.equal(view.coverage.source, "android-accessibility");
  const input = ownNode(view, "input");
  assert.ok(input?.editable === true, "Own fixture input must be editable");
  // R.string.input_hint may be exposed as text for the empty EditText.
  assert.ok(
    input.text === "" || input.text === "Enter test text",
    "Own fixture input must be empty or expose only its known hint",
  );
  assert.ok(
    ownNode(view, "echo")?.text === "Text: ",
    "Own fixture echo must be empty after reset",
  );
  return view;
}

try {
  const devices = (await client.devices.discover()).filter(
    (candidate) => candidate.status === "online",
  );
  selected = process.env.NEXUM_ANDROID_DEVICE_ID
    ? devices.find(
        (candidate) => candidate.id === process.env.NEXUM_ANDROID_DEVICE_ID,
      )
    : devices.length === 1
      ? devices[0]
      : undefined;
  assert.ok(selected, "Select a single approved Android test device");
  const serial = deviceSerial(selected.id);
  operation = "capture-forward-baseline";
  forwardsBefore = await forwards();
  operation = "connect-adb-helper";
  adbSession = await adb.connect({ deviceId: selected.id }, context());
  operation = "launch-owned-companion";
  await adb.runner.shell(
    serial,
    ["am", "start", "-W", "-n", companionActivity],
    context(),
    true,
  );
  operation = "observe-pairing-window";
  const pairingView = await verifyState(
    (call) => adbSession.observe(call),
    (view) => all(view.tree).some((item) => item.text === "允许配对"),
    context(),
    { timeoutMs: 8_000 },
  );
  const pairingButton = all(pairingView.tree).find(
    (item) => item.text === "允许配对",
  );
  assert.ok(pairingButton, "Own Companion pairing control must be visible");
  operation = "allow-owned-companion-pairing";
  await adbSession.tapNode(
    { nodeId: pairingButton.id, observationId: pairingView.observationId },
    context(),
  );
  operation = "connect-public-companion-client";
  device = await client.devices.connect({
    deviceId: selected.id,
    driverId: "android-companion",
  });
  checks.push("public-companion-client-connected");

  await resetFixture("recording-fixture");
  operation = "observe-own-increment-coordinates";
  const before = await device.observe();
  assert.ok(
    before.foregroundApp?.id === fixtureApp,
    "Own fixture must be foreground before recording",
  );
  assert.equal(counterValue(before), 0);
  assert.equal(before.display.coordinateUnit, "px");
  const increment = ownNode(before, "increment");
  assert.ok(
    increment?.visible && increment.enabled && increment.clickable,
    "Own increment control must be visible, enabled and clickable",
  );
  assert.ok(increment.bounds, "Own increment control must have real bounds");
  const { x, y, width, height } = increment.bounds;
  assert.ok(width > 0 && height > 0, "Own increment bounds must be nonempty");
  const tap = {
    type: "tap",
    x: Math.floor(x + width / 2),
    y: Math.floor(y + height / 2),
    coordinateUnit: "px",
  };
  assert.ok(
    tap.x >= 0 &&
      tap.x < before.display.width &&
      tap.y >= 0 &&
      tap.y < before.display.height,
    "Own increment center must be inside the observed display",
  );
  counts.beforeRecording = counterValue(before);
  operation = "start-opt-in-screenshot-recording";
  const started = await device.recordings.start({
    includeScreenshots: true,
    maxSteps: 1,
  });
  recordingId = started.id;
  assert.equal(started.status, "recording");
  assert.equal(started.steps.length, 0);
  assert.ok(typeof recordingId === "string" && recordingId.length > 0);
  operation = "record-one-owned-tap";
  const recorded = await device.recordings.step({ recordingId, action: tap });
  assert.equal(recorded.receipt?.status, "completed");
  assert.match(recorded.beforeFingerprint, /^sha256:[a-f0-9]{64}$/);
  assert.match(recorded.afterFingerprint, /^sha256:[a-f0-9]{64}$/);
  assert.notEqual(
    recorded.beforeFingerprint,
    recorded.afterFingerprint,
    "The recorded before/after state must show the actual counter change",
  );
  operation = "stop-recording";
  const stopped = await device.recordings.stop({ recordingId });
  assert.equal(stopped.status, "stopped");
  assert.equal(stopped.steps.length, 1);
  assert.deepEqual(stopped.steps[0].action, tap);
  assert.equal(stopped.steps[0].beforeFingerprint, recorded.beforeFingerprint);
  assert.equal(stopped.steps[0].afterFingerprint, recorded.afterFingerprint);
  counts.afterRecording = counterValue(
    await expectCounter(1, "recorded-tap-exactly-once-readback"),
  );
  checks.push(
    "record-one-tap",
    "recorded-state-changed",
    "counter-one-after-record",
  );

  operation = "read-retained-real-png";
  const image = await device.recordings.screenshot({
    recordingId,
    stepIndex: 0,
  });
  assert.equal(image.mimeType, "image/png");
  assert.ok(image.data instanceof Uint8Array && image.data.byteLength > 100);
  const bytes = Buffer.from(image.data);
  assert.ok(
    bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
    "The retained recording image must have a PNG signature",
  );
  assert.equal(bytes.toString("ascii", 12, 16), "IHDR");
  const pngWidth = bytes.readUInt32BE(16);
  const pngHeight = bytes.readUInt32BE(20);
  assert.ok(pngWidth > 0 && pngHeight > 0);
  assert.equal(image.width, pngWidth);
  assert.equal(image.height, pngHeight);
  assert.equal(stopped.steps[0].screenshot?.byteLength, bytes.byteLength);
  assert.equal(stopped.steps[0].screenshot?.width, pngWidth);
  assert.equal(stopped.steps[0].screenshot?.height, pngHeight);
  assert.ok(!Object.hasOwn(stopped.steps[0].screenshot, "data"));
  imageEvidence = {
    mimeType: image.mimeType,
    width: pngWidth,
    height: pngHeight,
    bytes: bytes.byteLength,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
  recordedEvidence = {
    stepCount: stopped.steps.length,
    beforeFingerprint: recorded.beforeFingerprint,
    afterFingerprint: recorded.afterFingerprint,
    screenshotRetainedByExplicitChoice: true,
  };
  checks.push("retained-real-png", "public-recording-json-has-image-metadata");

  // 冷启动并执行相同的自有 Reset，恢复计数、输入、滚动与焦点初始状态。
  await resetFixture("replay-fixture");
  counts.beforeReplay = observedCounter;
  operation = "replay-once-with-state-verification";
  const replay = await device.macros.replay({ recordingId });
  assert.equal(replay.status, "completed");
  assert.equal(replay.completedSteps, 1);
  assert.equal(replay.receipts.length, 1);
  assert.equal(replay.receipts[0].status, "completed");
  assert.equal(replay.receipts[0].verification?.matched, true);
  assert.equal(replay.receipts[0].effect, "confirmed");
  counts.afterReplay = counterValue(
    await expectCounter(1, "replay-counter-exactly-one-readback"),
  );
  replayEvidence = {
    status: replay.status,
    completedSteps: replay.completedSteps,
    receiptCount: replay.receipts.length,
    verificationMatched: replay.receipts[0].verification.matched,
  };
  checks.push(
    "restore-own-fixture",
    "macro-replay-once",
    "replay-after-state-matched",
  );

  operation = "reject-replay-from-mismatched-counter-state";
  const mismatch = await device.macros.replay({ recordingId });
  assert.equal(mismatch.status, "state_mismatch");
  assert.equal(mismatch.completedSteps, 0);
  assert.equal(mismatch.receipts.length, 0);
  counts.afterRejectedReplay = counterValue(
    await expectCounter(1, "mismatched-replay-counter-unchanged"),
  );
  checks.push(
    "mismatched-before-state-no-dispatch",
    "counter-unchanged-after-rejection",
  );

  operation = "delete-retained-recording";
  assert.equal((await device.recordings.delete({ recordingId })).deleted, true);
  assert.equal((await device.recordings.list()).length, 0);
  await assert.rejects(device.recordings.get({ recordingId }), {
    code: "MOBILE_RECORDING_NOT_FOUND",
  });
  recordingId = undefined;
  checks.push("recording-deleted");
  operation = "dispose-public-client-and-confirm-close";
  await client.dispose();
  clientDisposed = true;
  await assert.rejects(device.observe(), (error) =>
    [
      "MOBILE_CANCELLED",
      "MOBILE_CONNECTION_CLOSED",
      "MOBILE_SESSION_CLOSED",
    ].includes(error.code),
  );
  assert.ok(
    (await forwards()).join("\n") === forwardsBefore.join("\n"),
    "Client disposal must restore the exact complete Forward baseline",
  );
  forwardBaselineRestored = true;
  checks.push(
    "public-client-disposed",
    "owned-session-closed",
    "exact-forward-baseline-restored",
  );
} catch (error) {
  failure = error;
  failureOperation = operation;
} finally {
  if (device && recordingId && !clientDisposed) {
    try {
      await device.recordings.delete({ recordingId });
      recordingId = undefined;
    } catch (error) {
      cleanupErrors.push({
        operation: "delete-owned-recording",
        ...safeError(error),
      });
    }
  }
  if (!clientDisposed) {
    try {
      await client.dispose();
      clientDisposed = true;
    } catch (error) {
      cleanupErrors.push({
        operation: "dispose-owned-client",
        ...safeError(error),
      });
    }
  }
  if (adbSession) {
    try {
      await adbSession.close();
      await adbSession.closed;
    } catch (error) {
      cleanupErrors.push({
        operation: "close-adb-helper",
        ...safeError(error),
      });
    }
  }
  if (forwardsBefore) {
    try {
      assert.ok(
        (await forwards()).join("\n") === forwardsBefore.join("\n"),
        "Final cleanup must restore the exact complete Forward baseline",
      );
      forwardBaselineRestored = true;
    } catch (error) {
      cleanupErrors.push({
        operation: "verify-forward-baseline",
        ...safeError(error),
      });
    }
  }
}
const evidence = {
  driver: "android-companion",
  entry: "createAndroidCompanionClient",
  checks,
  counts,
  ...(recordedEvidence ? { recording: recordedEvidence } : {}),
  ...(imageEvidence ? { screenshot: imageEvidence } : {}),
  ...(replayEvidence ? { replay: replayEvidence } : {}),
  resources: { clientDisposed, forwardBaselineRestored },
  passed: !failure && cleanupErrors.length === 0,
};
if (failure || cleanupErrors.length) {
  console.error(
    JSON.stringify({
      ...evidence,
      operation: failureOperation ?? "cleanup",
      lastObservedCounter: observedCounter,
      ...(failure ? { error: safeError(failure) } : {}),
      cleanupErrors,
    }),
  );
  process.exitCode = 1;
} else {
  console.log(JSON.stringify(evidence));
}
