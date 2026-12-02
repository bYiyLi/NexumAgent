import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { verifyState } from "../../dist/core/verification.js";
import {
  AndroidAdbDriver,
  deviceSerial,
} from "../../dist/drivers/android-adb/index.js";
import { AndroidCompanionDriver } from "../../dist/drivers/android-companion/index.js";

// 此脚本只操作 Nexum 自有 Activity。需要已安装 APK、已启用自有无障碍服务。
// 不修改系统授权，不读取或记录凭据，剪贴板原值只在进程内保留并恢复。
const adbPath = process.env.NEXUM_ANDROID_ADB;
assert.ok(adbPath, "Set NEXUM_ANDROID_ADB to the approved ADB executable");
const adb = new AndroidAdbDriver({ adbPath });
const companion = new AndroidCompanionDriver({ adbPath });
const fixtureApp = "com.nexum.mobile.testapp";
const companionActivity = "com.nexum.mobile.companion/.MainActivity";
const fixtureActivity = `${fixtureApp}/.TestActivity`;
const fakeCredential = "NEXUM_TEST_ONLY_NOT_A_REAL_CREDENTIAL_56";
const fakeClipboard = "NEXUM_TEST_ONLY_CLIPBOARD_56";
const checks = [];
let currentOperation = "initialization";
const context = (operation, extra = {}) => {
  currentOperation = operation;
  return {
    deadline: Date.now() + 30_000,
    operationId: `phase56-companion-lifecycle-${operation}`,
    ...extra,
  };
};
const all = (tree) => tree.flatMap((item) => [item, ...all(item.children)]);
const node = (view, suffix) =>
  all(view.tree).find(
    (item) => item.resourceId === `${fixtureApp}:id/${suffix}`,
  );
const ref = (view, target) => ({
  nodeId: target.id,
  observationId: view.observationId,
});

async function eventually(read, matches, message, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  do {
    const value = await read();
    if (matches(value)) return value;
    await delay(100);
  } while (Date.now() < deadline);
  assert.fail(message);
}

function validateEvents(batch, sinceSequence) {
  assert.ok(Array.isArray(batch.events), "Events must be an array");
  assert.ok(Number.isSafeInteger(batch.nextSequence));
  assert.ok(Number.isSafeInteger(batch.ackedSequence));
  assert.ok(
    batch.nextSequence >= sinceSequence,
    "Event cursor must not regress",
  );
  assert.ok(batch.ackedSequence <= batch.nextSequence);
  assert.equal(batch.durable, true);
  assert.equal(batch.capacity, 256);
  assert.ok(batch.events.length <= batch.capacity);
  assert.equal(typeof batch.truncated, "boolean");
  assert.ok(Number.isSafeInteger(batch.droppedBeforeSequence));
  let previous = sinceSequence;
  const ids = new Set();
  for (const event of batch.events) {
    assert.ok(Number.isSafeInteger(event.sequence));
    assert.ok(
      event.sequence > previous,
      "Event sequences must strictly increase",
    );
    assert.ok(event.sequence <= batch.nextSequence);
    assert.equal(typeof event.eventId, "string");
    assert.ok(event.eventId.length > 0 && !ids.has(event.eventId));
    assert.equal(typeof event.type, "string");
    assert.ok(Number.isSafeInteger(event.occurredAt));
    assert.ok(event.payload && typeof event.payload === "object");
    ids.add(event.eventId);
    previous = event.sequence;
  }
}

const devices = (await adb.discover(context("discover"))).filter(
  (device) => device.status === "online",
);
const selected = process.env.NEXUM_ANDROID_DEVICE_ID
  ? devices.find((device) => device.id === process.env.NEXUM_ANDROID_DEVICE_ID)
  : devices.length === 1
    ? devices[0]
    : undefined;
assert.ok(selected, "Select a single approved Android test device");
const serial = deviceSerial(selected.id);
const launch = (activity) =>
  adb.runner.shell(
    serial,
    ["am", "start", "-W", "-n", activity],
    context("launch-owned-activity"),
    true,
  );
// 比较完整映射集合；任何已有映射消失或额外映射遗留都会失败。
const forwards = async () =>
  (await adb.runner.run(["forward", "--list"], context("forwards")))
    .toString()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .sort();
const wakeLockCount = async () => {
  const dump = (
    await adb.runner.shell(serial, ["dumpsys", "power"], context("wake-locks"))
  ).toString();
  assert.ok(
    /Wake Locks: size=\d+/.test(dump),
    "Power diagnostics must expose wake locks",
  );
  return (
    dump.match(/^\s+SCREEN_BRIGHT_WAKE_LOCK\s+['"]NexumMobile:screen['"]/gm) ??
    []
  ).length;
};
const forwardsBefore = await forwards();
const wakeLocksBefore = await wakeLockCount();
let adbSession;
let session;
let originalClipboard;
let clipboardDirty = false;
let failure;
let failureOperation;
let evidence;
const cleanupFailures = [];

async function tapFresh(targetSession, findTarget, operation) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const view = await targetSession.observe(context(`${operation}-observe`));
    const target = findTarget(view);
    assert.ok(
      target?.visible && target.bounds,
      "Owned Activity target must be visible",
    );
    try {
      const receipt = await targetSession.tapNode(
        ref(view, target),
        context(operation),
      );
      assert.equal(receipt.status, "completed");
      return receipt;
    } catch (error) {
      // 只有已确认未派发的旧节点可以重新观察后重试。
      if (
        error.code !== "MOBILE_STALE_OBSERVATION" ||
        error.effect !== "no_effect" ||
        attempt === 3
      )
        throw error;
    }
  }
}

async function pairOwnedSession() {
  await launch(companionActivity);
  await verifyState(
    (call) => adbSession.observe(call),
    (view) => all(view.tree).some((item) => item.text === "允许配对"),
    context("pairing-ui"),
  );
  await tapFresh(
    adbSession,
    (view) => all(view.tree).find((item) => item.text === "允许配对"),
    "open-pairing-window",
  );
  return await companion.connect(
    { deviceId: selected.id },
    context("pair-owned-session"),
  );
}

async function observeFixture(operation = "fixture") {
  return await verifyState(
    (call) => session.observe(call),
    (view) => view.foregroundApp?.id === fixtureApp && !!node(view, "counter"),
    context(operation),
  );
}

async function dismissFixtureKeyboard() {
  await observeFixture("keyboard-owned-foreground");
  const inputMethod = (
    await adb.runner.shell(
      serial,
      ["dumpsys", "input_method"],
      context("keyboard-visibility"),
    )
  ).toString();
  // 硬件键盘环境可能没有显示 IME；此时发送 Back 会退出测试 Activity。
  if (/\bmInputShown=true\b/.test(inputMethod)) {
    await session.act(
      { type: "global", action: "back" },
      context("hide-visible-keyboard"),
    );
    await observeFixture("keyboard-dismissed-fixture");
  }
}

async function restoreClipboard() {
  if (!clipboardDirty) return;
  assert.ok(typeof originalClipboard === "string");
  await launch(companionActivity);
  await eventually(
    () => session.deviceStatus(context("clipboard-restore-foreground")),
    (status) => status.controls?.companionForeground === true,
    "Companion must be foreground before restoring the clipboard",
  );
  const restored = await session.setClipboard(
    { text: originalClipboard },
    context("clipboard-restore"),
  );
  assert.ok(restored.written === true && restored.verified === true);
  const readback = await session.getClipboard(
    context("clipboard-restore-read"),
  );
  assert.ok(
    readback.text === originalClipboard,
    "Original clipboard must be restored",
  );
  clipboardDirty = false;
  originalClipboard = undefined;
}

try {
  adbSession = await adb.connect(
    { deviceId: selected.id },
    context("adb-helper"),
  );
  session = await pairOwnedSession();
  const initialStatus = await session.deviceStatus(context("device-status"));
  assert.equal(initialStatus.protocolVersion, "nexum-mobile/v1");
  assert.equal(initialStatus.permissions?.accessibility, true);
  assert.equal(initialStatus.accessibilityEnabled, true);
  assert.ok(Number.isSafeInteger(initialStatus.sessionCount));
  assert.ok(initialStatus.sessionCount >= 1);
  for (const capability of [
    "events.poll",
    "events.ack",
    "actions.inputCredential",
  ])
    assert.ok(initialStatus.capabilities?.includes(capability));
  checks.push("device-status-real-permissions");

  const initialEvents = await session.events({}, context("initial-events"));
  validateEvents(initialEvents, 0);
  const eventCursorBefore = initialEvents.nextSequence;
  await adb.runner.shell(
    serial,
    ["am", "force-stop", fixtureApp],
    context("reset-owned-fixture"),
    true,
  );
  await launch(fixtureActivity);
  let view = await observeFixture();
  assert.equal(view.coverage.source, "android-accessibility");
  const entered = await eventually(
    () =>
      session.events(
        { sinceSequence: eventCursorBefore },
        context("app-events"),
      ),
    (batch) => {
      validateEvents(batch, eventCursorBefore);
      assert.equal(
        batch.truncated,
        false,
        "Own transition must remain in the bounded queue",
      );
      return batch.events.some(
        (event) =>
          event.type === "app.entered" &&
          event.payload.packageName === fixtureApp,
      );
    },
    "Own Activity transition must emit a real app.entered event",
  );
  const eventCursorAfter = entered.nextSequence;
  assert.ok(eventCursorAfter > eventCursorBefore);
  // ACK 只到本次实际 poll 已观察到的游标；该队列作用域是配对设备 owner。
  const ack = await session.acknowledgeEvents(
    { sequence: eventCursorAfter },
    context("ack-observed-events"),
  );
  assert.equal(ack.ackedSequence, eventCursorAfter);
  const ackAgain = await session.acknowledgeEvents(
    { sequence: eventCursorBefore },
    context("ack-old-cursor"),
  );
  assert.equal(ackAgain.ackedSequence, eventCursorAfter);
  const afterAck = await session.events({}, context("events-after-ack"));
  validateEvents(afterAck, 0);
  assert.ok(afterAck.ackedSequence >= eventCursorAfter);
  assert.ok(afterAck.nextSequence >= eventCursorAfter);
  assert.ok(
    afterAck.events.every((event) => event.sequence > eventCursorAfter),
  );
  checks.push(
    "owned-app-event",
    "event-cursor-monotonic",
    "event-ack-idempotent",
  );

  await tapFresh(session, (screen) => node(screen, "reset"), "reset-counter");
  view = await verifyState(
    (call) => session.observe(call),
    (screen) => node(screen, "counter")?.text === "Count: 0",
    context("counter-reset-read"),
  );
  const oldTarget = node(view, "increment");
  assert.ok(oldTarget);
  const staleReference = ref(view, oldTarget);
  await session.observe(context("invalidate-old-observation"));
  await assert.rejects(session.tapNode(staleReference, context("stale-ref")), {
    code: "MOBILE_STALE_OBSERVATION",
    effect: "no_effect",
  });
  await tapFresh(
    session,
    (screen) => node(screen, "increment"),
    "increment-once",
  );
  view = await verifyState(
    (call) => session.observe(call),
    (screen) => node(screen, "counter")?.text === "Count: 1",
    context("increment-readback"),
  );
  checks.push("stale-reference-no-effect", "owned-click-once-readback");

  const input = node(view, "input");
  assert.ok(input?.bounds && input.editable);
  await session.act(
    {
      type: "tap",
      x: Math.round(input.bounds.x + input.bounds.width / 2),
      y: Math.round(input.bounds.y + input.bounds.height / 2),
      coordinateUnit: "px",
    },
    context("focus-owned-input"),
  );
  view = await verifyState(
    (call) => session.observe(call),
    (screen) => node(screen, "input")?.focused === true,
    context("focus-readback"),
  );
  const inputBefore = node(view, "input").text;
  await assert.rejects(
    session.inputCredential(
      { expectedAppId: "com.nexum.mobile.invalid", text: fakeCredential },
      context("reject-wrong-app"),
    ),
    { code: "MOBILE_CREDENTIAL_APP_MISMATCH", effect: "no_effect" },
  );
  view = await session.observe(context("rejected-input-readback"));
  assert.ok(
    node(view, "input")?.text === inputBefore,
    "Rejected input must not alter text",
  );
  const typed = await session.inputCredential(
    { expectedAppId: fixtureApp, text: fakeCredential },
    context("fake-input-owned-app"),
  );
  assert.equal(typed.status, "completed");
  await verifyState(
    (call) => session.observe(call),
    (screen) =>
      node(screen, "input")?.text === fakeCredential &&
      node(screen, "echo")?.text === `Text: ${fakeCredential}`,
    context("fake-input-readback"),
  );
  await dismissFixtureKeyboard();
  checks.push(
    "credential-wrong-app-no-effect",
    "fake-app-bound-input-readback",
  );

  const fixtureStatus = await session.deviceStatus(
    context("clipboard-background-status"),
  );
  assert.equal(
    fixtureStatus.controls?.clipboardRequiresCompanionForeground,
    true,
  );
  assert.equal(fixtureStatus.controls?.companionForeground, false);
  assert.ok(!fixtureStatus.capabilities?.includes("clipboard.get"));
  await assert.rejects(
    session.getClipboard(context("clipboard-background-denied")),
    {
      code: "MOBILE_PERMISSION_REQUIRED",
      effect: "no_effect",
    },
  );
  await launch(companionActivity);
  const clipboardStatus = await eventually(
    () => session.deviceStatus(context("clipboard-foreground-status")),
    (status) => status.controls?.companionForeground === true,
    "Companion must be foreground for clipboard access",
  );
  assert.ok(clipboardStatus.capabilities?.includes("clipboard.get"));
  assert.ok(clipboardStatus.capabilities?.includes("clipboard.set"));
  originalClipboard = (
    await session.getClipboard(context("clipboard-preserve"))
  ).text;
  assert.ok(
    typeof originalClipboard === "string" &&
      originalClipboard.length <= 16_384 &&
      !originalClipboard.includes("\0"),
    "Original text clipboard must be safely restorable before any write",
  );
  clipboardDirty = true;
  const clipboardWrite = await session.setClipboard(
    { text: fakeClipboard },
    context("clipboard-test-write"),
  );
  assert.ok(
    clipboardWrite.written === true && clipboardWrite.verified === true,
  );
  assert.deepEqual(Object.keys(clipboardWrite).sort(), ["verified", "written"]);
  const clipboardRead = await session.getClipboard(
    context("clipboard-test-read"),
  );
  assert.ok(
    clipboardRead.text === fakeClipboard,
    "Test clipboard must round-trip",
  );
  await restoreClipboard();
  checks.push(
    "clipboard-foreground-required",
    "clipboard-roundtrip-original-restored",
  );

  assert.equal(
    (await session.setKeepAwake({ enabled: true }, context("wake-enable")))
      .enabled,
    true,
  );
  await eventually(
    wakeLockCount,
    (count) => count === wakeLocksBefore + 1,
    "Owned wake lock must be visible in Android power diagnostics",
  );
  assert.equal(
    (await session.setKeepAwake({ enabled: false }, context("wake-disable")))
      .enabled,
    false,
  );
  await eventually(
    wakeLockCount,
    (count) => count === wakeLocksBefore,
    "Explicit disable must release the owned wake lock",
  );
  checks.push("keep-awake-enable-readback-disable");

  await launch(fixtureActivity);
  await dismissFixtureKeyboard();
  view = await observeFixture("cancel-fixture");
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(
    session.observe(context("pre-aborted-read", { signal: aborted.signal })),
    { code: "MOBILE_CANCELLED", effect: "no_effect" },
  );
  await assert.rejects(
    session.act(
      { type: "tap", x: 1, y: 1, coordinateUnit: "px" },
      context("pre-aborted-write", { signal: aborted.signal }),
    ),
    { code: "MOBILE_CANCELLED", effect: "no_effect" },
  );
  const activeCancel = new AbortController();
  const gestureDurationMs = 5_000;
  const gestureStartedAt = Date.now();
  // 位于自有测试画面下半部的长滑动；只派发一次，取消后不重试。
  const pendingGesture = session
    .act(
      {
        type: "swipe",
        startX: Math.floor(view.display.width / 2),
        startY: Math.floor(view.display.height * 0.8),
        endX: Math.floor(view.display.width / 2),
        endY: Math.floor(view.display.height * 0.65),
        coordinateUnit: "px",
        durationMs: gestureDurationMs,
      },
      context("cancel-active-gesture", { signal: activeCancel.signal }),
    )
    .then(
      (receipt) => ({ receipt }),
      (error) => ({ error }),
    );
  const cancelTimer = setTimeout(() => activeCancel.abort(), 250);
  let cancelled;
  try {
    cancelled = await pendingGesture;
  } finally {
    clearTimeout(cancelTimer);
  }
  assert.ok(
    cancelled.error,
    "Active cancellation must reject the pending gesture",
  );
  assert.equal(cancelled.error.code, "MOBILE_OPERATION_CANCELLED");
  assert.equal(cancelled.error.effect, "unknown");
  await observeFixture("observe-after-cancellation");
  // OS 已接收的手势可能继续，等其时间窗结束后再次回读，而不是宣称撤销了副作用。
  await delay(
    Math.max(0, gestureStartedAt + gestureDurationMs + 250 - Date.now()),
  );
  view = await observeFixture("observe-after-gesture-window");
  assert.equal(node(view, "counter")?.text, "Count: 1");
  assert.ok(node(view, "input")?.text === fakeCredential);
  checks.push("pre-abort-no-effect", "active-cancel-unknown-then-observe");

  const previousSession = session;
  const previousReference = ref(view, node(view, "increment"));
  const awakeOnClose = await session.setKeepAwake(
    { enabled: true },
    context("wake-before-close"),
  );
  assert.equal(awakeOnClose.enabled, true);
  await eventually(
    wakeLockCount,
    (count) => count === wakeLocksBefore + 1,
    "Close test must own an active wake lock",
  );
  await session.close();
  await session.closed;
  await eventually(
    wakeLockCount,
    (count) => count === wakeLocksBefore,
    "Session close must release the owned wake lock",
  );
  assert.ok(
    (await forwards()).join("\n") === forwardsBefore.join("\n"),
    "Close must restore the complete forward baseline",
  );
  await assert.rejects(session.observe(context("closed-read")), {
    code: "MOBILE_SESSION_CLOSED",
    effect: "no_effect",
  });
  session = undefined;
  checks.push(
    "close-releases-wake-lock",
    "close-restores-exact-forward-baseline",
  );

  session = await pairOwnedSession();
  const reconnectedStatus = await session.deviceStatus(
    context("reconnected-status"),
  );
  assert.equal(
    reconnectedStatus.sessionCount,
    initialStatus.sessionCount,
    "Reconnection must not leak the previous native session",
  );
  await launch(fixtureActivity);
  await observeFixture("reconnected-observe");
  await assert.rejects(
    session.tapNode(previousReference, context("old-session-ref")),
    {
      code: "MOBILE_STALE_OBSERVATION",
      effect: "no_effect",
    },
  );
  await assert.rejects(
    previousSession.tapNode(previousReference, context("old-session-write")),
    {
      code: "MOBILE_SESSION_CLOSED",
      effect: "no_effect",
    },
  );
  await session.close();
  await session.closed;
  session = undefined;
  checks.push("explicit-repair-after-close", "previous-session-node-rejected");
  evidence = {
    driver: "android-companion",
    platform: selected.platform,
    osVersion: previousSession.device.osVersion,
    source: view.coverage.source,
    events: {
      before: eventCursorBefore,
      observed: eventCursorAfter,
      acknowledged: ack.ackedSequence,
    },
    resources: {
      forwardBaselineRestored: true,
      wakeLockBaselineRestored: true,
    },
    checks,
    passed: true,
  };
} catch (error) {
  failure = error;
  failureOperation = currentOperation;
} finally {
  try {
    await restoreClipboard();
  } catch (error) {
    cleanupFailures.push(error);
  }
  if (session) {
    try {
      await session.close();
      await session.closed;
    } catch (error) {
      cleanupFailures.push(error);
    }
  }
  if (adbSession) {
    try {
      await adbSession.close();
      await adbSession.closed;
    } catch (error) {
      cleanupFailures.push(error);
    }
  }
  try {
    assert.ok(
      (await forwards()).join("\n") === forwardsBefore.join("\n"),
      "Final cleanup must restore every forward mapping",
    );
    await eventually(
      wakeLockCount,
      (count) => count === wakeLocksBefore,
      "Final cleanup must restore the wake-lock baseline",
    );
  } catch (error) {
    cleanupFailures.push(error);
  }
  originalClipboard = undefined;
}
if (failure || cleanupFailures.length) {
  console.error(
    JSON.stringify({
      driver: "android-companion",
      passed: false,
      checks,
      // 不输出异常对象、UI Tree、原剪贴板或 ADB Serial。
      errorCode:
        failure?.code ?? (failure ? "ACCEPTANCE_ASSERTION_FAILED" : undefined),
      operation: failureOperation,
      cleanupFailureCount: cleanupFailures.length,
      cleanupErrorCodes: cleanupFailures.map(
        (error) => error.code ?? "CLEANUP_ASSERTION_FAILED",
      ),
      clipboardOriginalRestoredOrUntouched: !clipboardDirty,
    }),
  );
  throw new Error(
    `Companion lifecycle acceptance failed at ${failureOperation ?? "cleanup"}; see the sanitized result above`,
  );
}
console.log(JSON.stringify(evidence));
