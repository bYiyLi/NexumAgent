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

// 仅操作 Nexum 自有测试 Activity。输入和录制全部经过公开 Companion Client。
// ADB 只辅助动态发现、配对 UI，以及核对本次 Forward 的释放。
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
const companionApp = "com.nexum.mobile.companion";
const knownHint = "Enter test text";
const adb = new AndroidAdbDriver({ adbPath });
const client = createAndroidCompanionClient({
  adbPath,
  context: {
    deadline: Date.now() + timeoutMs,
    signal: AbortSignal.timeout(timeoutMs),
    operationId: "phase56-input-recording-acceptance",
  },
});
const context = () => ({
  deadline: Date.now() + 30_000,
  operationId: "phase56-input-recording-setup",
});
const all = (tree) => tree.flatMap((item) => [item, ...all(item.children)]);
const ownNode = (view, suffix) =>
  all(view.tree).find(
    (item) => item.resourceId === `${fixtureApp}:id/${suffix}`,
  );
const valueMetadata = (value) => ({
  utf8Bytes: Buffer.byteLength(value),
  sha256: createHash("sha256").update(value).digest("hex"),
});
const safeError = (error) => ({
  code:
    typeof error?.code === "string" && /^[A-Z0-9_]+$/.test(error.code)
      ? error.code
      : "ACCEPTANCE_FAILED",
  name:
    typeof error?.name === "string" && /^[A-Za-z]+$/.test(error.name)
      ? error.name
      : "Error",
  ...(["no_effect", "unknown", "confirmed"].includes(error?.effect)
    ? { effect: error.effect }
    : {}),
});
const forwards = async () =>
  (await adb.runner.run(["forward", "--list"], context()))
    .toString()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .sort();

let operation = "discover";
let failure;
let failureOperation;
let device;
let adbSession;
let recordingId;
let forwardsBefore;
let clientDisposed = false;
let helperClosed = false;
let forwardBaselineRestored = false;
let lastObserved;
let recordingEvidence;
const checks = [];
const states = {};
const cleanupErrors = [];

async function expectInput(expected, label) {
  operation = label;
  const view = await verifyState(
    async () => {
      const observed = await device.observe();
      const input = ownNode(observed, "input");
      const effective = input?.showingHintText === true ? "" : input?.text;
      lastObserved = {
        ownApp: observed.foregroundApp?.id === fixtureApp,
        source: observed.coverage.source,
        focused: input?.focused === true,
        showingHintText: input?.showingHintText,
        knownHint: input?.hintText === knownHint,
        rawTextIsKnownHint: input?.text === knownHint,
        ...(typeof effective === "string"
          ? { value: valueMetadata(effective) }
          : {}),
        echoMatchesExpected:
          ownNode(observed, "echo")?.text === `Text: ${expected}`,
      };
      return observed;
    },
    (observed) => {
      const input = ownNode(observed, "input");
      const focused = all(observed.tree).filter(
        (node) =>
          node.focused &&
          node.editable &&
          node.enabled !== false &&
          node.visible !== false,
      );
      const effective = input?.showingHintText === true ? "" : input?.text;
      return (
        observed.foregroundApp?.id === fixtureApp &&
        observed.coverage.source === "android-accessibility" &&
        input?.editable === true &&
        input.focused === true &&
        input.password !== true &&
        input.native?.password !== true &&
        (input.password === false || input.native?.password === false) &&
        focused.length === 1 &&
        focused[0].id === input.id &&
        input.hintText === knownHint &&
        input.showingHintText === (expected === "") &&
        (expected !== "" || input.text === "" || input.text === knownHint) &&
        effective === expected &&
        ownNode(observed, "echo")?.text === `Text: ${expected}`
      );
    },
    context(),
    { timeoutMs: 8_000, intervalMs: 100 },
  );
  states[label] = { ...lastObserved };
  return view;
}

function verifiedStep(step, label) {
  assert.equal(step.receipt?.status, "completed", `${label} must complete`);
  assert.equal(step.receipt.effect, "confirmed", `${label} must be verified`);
  assert.equal(
    step.receipt.verification?.matched,
    true,
    `${label} must match its observed state`,
  );
  assert.match(
    step.beforeFingerprint,
    /^sha256:[a-f0-9]{64}$/,
    `${label} requires a before fingerprint`,
  );
  assert.match(
    step.afterFingerprint,
    /^sha256:[a-f0-9]{64}$/,
    `${label} requires an after fingerprint`,
  );
  assert.notEqual(
    step.beforeFingerprint,
    step.afterFingerprint,
    `${label} must change the fixture echo`,
  );
  assert.equal(
    step.screenshot,
    undefined,
    "Screenshots are not implicitly retained",
  );
}

try {
  const devices = (await client.devices.discover()).filter(
    (candidate) => candidate.status === "online",
  );
  const selected = process.env.NEXUM_ANDROID_DEVICE_ID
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
  adbSession = await adb.connect({ deviceId: selected.id }, context());
  operation = "launch-owned-companion";
  await adb.runner.shell(
    serial,
    ["am", "start", "-W", "-n", `${companionApp}/.MainActivity`],
    context(),
    true,
  );
  operation = "observe-pairing-window";
  const pairing = await verifyState(
    (call) => adbSession.observe(call),
    (view) =>
      view.foregroundApp?.id === companionApp &&
      all(view.tree).some(
        (node) =>
          node.text === "允许配对" && node.native?.packageName === companionApp,
      ),
    context(),
    { timeoutMs: 8_000 },
  );
  const pairingButton = all(pairing.tree).find(
    (node) =>
      node.text === "允许配对" && node.native?.packageName === companionApp,
  );
  assert.ok(pairingButton, "Own Companion pairing control must be visible");
  operation = "allow-owned-companion-pairing";
  await adbSession.tapNode(
    { nodeId: pairingButton.id, observationId: pairing.observationId },
    context(),
  );
  operation = "connect-public-companion-client";
  device = await client.devices.connect({
    deviceId: selected.id,
    driverId: "android-companion",
  });
  checks.push("public-companion-client-connected");

  operation = "restart-owned-input-fixture";
  await device.apps.stop({ appId: fixtureApp });
  await device.apps.launch({ appId: fixtureApp });
  await verifyState(
    () => device.observe(),
    (view) =>
      view.foregroundApp?.id === fixtureApp &&
      ownNode(view, "input")?.editable === true,
    context(),
    { timeoutMs: 8_000 },
  );
  operation = "focus-owned-empty-input";
  const input = await device.ui.find({ resourceId: `${fixtureApp}:id/input` });
  assert.equal(
    (await device.actions.tapNode(input)).status,
    "completed",
    "Own input focus must be accepted once",
  );
  await expectInput("", "empty-input-shows-owned-hint");
  checks.push("owned-empty-focused-input-hint");

  operation = "default-type-without-hint-prefix";
  assert.equal(
    (await device.actions.type({ text: "Nexum input" })).status,
    "completed",
    "Default input action must complete",
  );
  await expectInput("Nexum input", "default-input-effective-value");
  checks.push("default-type-excludes-hint");
  operation = "default-type-appends-to-nonempty-input";
  assert.equal(
    (await device.actions.type({ text: " appended" })).status,
    "completed",
    "Omitted clearFirst must append to a nonempty input",
  );
  await expectInput(
    "Nexum input appended",
    "default-input-appends-to-existing-value",
  );
  checks.push("default-type-appends-existing-value");
  operation = "append-unicode-once";
  assert.equal(
    (await device.actions.type({ text: " 中文🙂", clearFirst: false })).status,
    "completed",
    "Unicode append must complete",
  );
  await expectInput(
    "Nexum input appended 中文🙂",
    "unicode-append-effective-value",
  );
  checks.push("unicode-appends-exactly-once");
  operation = "explicit-replace-input";
  assert.equal(
    (
      await device.actions.type({
        text: "replacement sample",
        clearFirst: true,
      })
    ).status,
    "completed",
    "Explicit replacement must complete",
  );
  await expectInput(
    "replacement sample",
    "explicit-replacement-effective-value",
  );
  checks.push("explicit-replace-removes-prior-value");
  operation = "clear-owned-input";
  assert.equal(
    (await device.actions.clearInput()).status,
    "completed",
    "Clear input must complete",
  );
  await expectInput("", "clear-restores-hint-and-empty-echo");
  checks.push("clear-input-restores-hint-empty-echo");

  operation = "seed-nonempty-input-before-recording";
  assert.equal(
    (
      await device.actions.type({
        text: "recording prefix ",
        clearFirst: true,
      })
    ).status,
    "completed",
    "Recording must start with a known nonempty input",
  );
  await expectInput("recording prefix ", "recording-nonempty-before-state");
  operation = "start-public-input-recording";
  const started = await device.recordings.start({
    includeScreenshots: false,
    maxSteps: 2,
  });
  recordingId = started.id;
  assert.equal(started.status, "recording", "Public recording must start");
  operation = "reject-recording-text-without-explicit-retention";
  await assert.rejects(
    device.recordings.step({
      recordingId,
      action: { type: "type", text: "non-sensitive retained sample" },
    }),
    { code: "MOBILE_SENSITIVE_RECORDING", effect: "no_effect" },
  );
  assert.equal(
    (await device.recordings.get({ recordingId })).steps.length,
    0,
    "Rejected recording input must not create a step",
  );
  await expectInput(
    "recording prefix ",
    "rejected-text-recording-does-not-dispatch",
  );
  checks.push("explicit-text-retention-gate-before-dispatch");

  operation = "reject-recognizable-secret-recording-before-dispatch";
  await assert.rejects(
    device.recordings.step({
      recordingId,
      action: { type: "type", text: "password=fixture-only-rejected" },
      retainNonSensitiveText: true,
    }),
    { code: "MOBILE_SENSITIVE_MEMORY", effect: "no_effect" },
  );
  assert.equal(
    (await device.recordings.get({ recordingId })).steps.length,
    0,
    "Rejected recognizable secret must not create a recording step",
  );
  await expectInput(
    "recording prefix ",
    "rejected-secret-format-does-not-dispatch",
  );
  checks.push("recognizable-secret-format-gate-before-dispatch");

  operation = "record-public-default-append";
  const typed = await device.recordings.step({
    recordingId,
    action: { type: "type", text: "non-sensitive retained sample" },
    retainNonSensitiveText: true,
  });
  verifiedStep(typed, "Recorded default Type");
  await expectInput(
    "recording prefix non-sensitive retained sample",
    "recorded-default-append-readback",
  );
  checks.push("public-recording-default-type-verified");
  operation = "record-public-clear";
  const cleared = await device.recordings.step({
    recordingId,
    action: { type: "clearInput" },
  });
  verifiedStep(cleared, "Recorded Clear");
  await expectInput("", "recorded-clear-hint-readback");
  checks.push("public-recording-clear-verified");
  operation = "stop-public-input-recording";
  const stopped = await device.recordings.stop({ recordingId });
  assert.equal(
    stopped.status,
    "stopped",
    "Verified input recording must stop cleanly",
  );
  assert.equal(
    stopped.steps.length,
    2,
    "Recording must contain exactly the selected input and clear actions",
  );
  assert.deepEqual(
    stopped.steps.map((step) => step.action.type),
    ["type", "clearInput"],
    "Recording must preserve the selected action order",
  );
  recordingEvidence = {
    status: stopped.status,
    steps: stopped.steps.map((step) => ({
      type: step.action.type,
      beforeFingerprint: step.beforeFingerprint,
      afterFingerprint: step.afterFingerprint,
      effect: step.receipt.effect,
      matched: step.receipt.verification?.matched,
    })),
    screenshotsRetained: false,
  };
  checks.push("input-recording-stopped-with-two-verified-steps");
  operation = "delete-owned-input-recording";
  assert.equal(
    (await device.recordings.delete({ recordingId })).deleted,
    true,
    "The owned recording must be deleted",
  );
  recordingId = undefined;
  assert.equal(
    (await device.recordings.list()).length,
    0,
    "No recording should remain in this client",
  );
  checks.push("recording-deleted");
  operation = "dispose-public-client";
  await client.dispose();
  clientDisposed = true;
  await assert.rejects(device.observe(), (error) =>
    [
      "MOBILE_CANCELLED",
      "MOBILE_CONNECTION_CLOSED",
      "MOBILE_SESSION_CLOSED",
    ].includes(error.code),
  );
  checks.push("public-client-disposed-and-session-closed");
} catch (error) {
  failure = error;
  failureOperation = operation;
} finally {
  if (device && recordingId && !clientDisposed) {
    try {
      await device.recordings.delete({ recordingId });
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
      helperClosed = true;
    } catch (error) {
      cleanupErrors.push({
        operation: "close-adb-helper",
        ...safeError(error),
      });
    }
  }
  if (forwardsBefore) {
    try {
      assert.deepEqual(
        await forwards(),
        forwardsBefore,
        "Cleanup must restore the exact complete Forward baseline",
      );
      forwardBaselineRestored = true;
      checks.push("exact-forward-baseline-restored");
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
  states,
  ...(recordingEvidence ? { recording: recordingEvidence } : {}),
  resources: { clientDisposed, helperClosed, forwardBaselineRestored },
  passed: !failure && cleanupErrors.length === 0,
};
if (failure || cleanupErrors.length) {
  console.error(
    JSON.stringify({
      ...evidence,
      operation: failureOperation ?? "cleanup",
      lastObserved,
      ...(failure ? { error: safeError(failure) } : {}),
      cleanupErrors,
    }),
  );
  process.exitCode = 1;
} else {
  console.log(JSON.stringify(evidence));
}
