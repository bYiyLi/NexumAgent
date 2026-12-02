import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { verifyState } from "../../dist/core/verification.js";
import {
  AndroidAdbDriver,
  deviceSerial,
} from "../../dist/drivers/android-adb/index.js";
import { AndroidCompanionDriver } from "../../dist/drivers/android-companion/index.js";

// 真实传输故障只移除本次会话自己的 Forward；不断开设备、不重启 ADB Server。
// 只有清理可重试，故障期间的动作只调用一次；恢复后用自有计数器核对结果。
const adbPath = process.env.NEXUM_ANDROID_ADB;
assert.ok(adbPath, "Set NEXUM_ANDROID_ADB to the approved ADB executable");
const adb = new AndroidAdbDriver({ adbPath });
const companion = new AndroidCompanionDriver({ adbPath });
const fixtureApp = "com.nexum.mobile.testapp";
const companionApp = "com.nexum.mobile.companion";
const checks = [];
const restorationFailures = [];
const cleanupFailures = [];
let operation = "initialization";
let selected;
let serial;
let adbSession;
let oldSession;
let newSession;
let forwardsBefore;
let faultMapping;
let removalConfirmed = false;
let removalUnknown = false;
let restorationConfirmed = false;
let restorationUnknown = false;
let oldClosedResolved = false;
let newClosedResolved = false;
let oldCleanupConfirmed = false;
let newCleanupConfirmed = false;
let firstCloseRejected = false;
let closedStayedPending = false;
let attemptedActions = 0;
let unknownActionEffect;
let readbackCounter;
let forwardBaselineRestored = false;
let failure;
let failureOperation;
const context = (name) => {
  operation = name;
  return {
    deadline: Date.now() + 30_000,
    operationId: `phase56-companion-disconnection-${name}`,
  };
};
const all = (tree) => tree.flatMap((item) => [item, ...all(item.children)]);
const node = (view, suffix) =>
  all(view.tree).find(
    (item) => item.resourceId === `${fixtureApp}:id/${suffix}`,
  );
const same = (left, right) => left.join("\n") === right.join("\n");
const errorCode = (error) =>
  typeof error?.code === "string" && /^[A-Z][A-Z0-9_]{0,95}$/.test(error.code)
    ? error.code
    : "ACCEPTANCE_ASSERTION_FAILED";
const errorEffect = (error) =>
  ["no_effect", "unknown", "confirmed"].includes(error?.effect)
    ? error.effect
    : undefined;
const failureRecord = (error, name = operation) => ({
  code: errorCode(error),
  effect: errorEffect(error),
  operation: name,
});

async function forwards() {
  return (await adb.runner.run(["forward", "--list"], context("read-forwards")))
    .toString()
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/).join(" "))
    .filter(Boolean)
    .sort();
}

const launch = (component) =>
  adb.runner.shell(
    serial,
    ["am", "start", "-W", "-n", component],
    context("launch-owned-activity"),
    true,
  );

async function allowPairing() {
  await launch(`${companionApp}/.MainActivity`);
  await verifyState(
    (call) => adbSession.observe(call),
    (view) =>
      view.foregroundApp?.id === companionApp &&
      all(view.tree).some(
        (item) =>
          item.text === "允许配对" &&
          item.visible &&
          item.enabled &&
          item.clickable,
      ),
    context("own-pairing-ui-visible"),
  );
  for (let attempt = 0; attempt < 4; attempt++) {
    const view = await adbSession.observe(context("own-pairing-ui-observe"));
    assert.equal(view.foregroundApp?.id, companionApp);
    const buttons = all(view.tree).filter(
      (item) =>
        item.text === "允许配对" &&
        item.visible &&
        item.enabled &&
        item.clickable,
    );
    assert.equal(buttons.length, 1);
    try {
      const receipt = await adbSession.tapNode(
        { nodeId: buttons[0].id, observationId: view.observationId },
        context("allow-own-pairing"),
      );
      assert.equal(receipt.status, "completed");
      return;
    } catch (error) {
      if (
        error.code !== "MOBILE_STALE_OBSERVATION" ||
        error.effect !== "no_effect" ||
        attempt === 3
      )
        throw error;
    }
  }
}

async function closedWithin(session, timeoutMs) {
  return await Promise.race([
    session.closed.then(() => true),
    delay(timeoutMs).then(() => false),
  ]);
}

async function closeAndConfirm(session, name) {
  operation = name;
  await session.close();
  assert.ok(
    await closedWithin(session, 1_000),
    "Successful cleanup must resolve the closed promise",
  );
  if (session === oldSession) oldCleanupConfirmed = true;
  if (session === newSession) newCleanupConfirmed = true;
}

async function restoreOldForward() {
  assert.ok(faultMapping, "Only an identified owned mapping may be restored");
  const [, local, remote] = faultMapping.split(" ");
  const current = (await forwards()).filter(
    (line) => line.split(" ")[1] === local,
  );
  assert.ok(current.length <= 1, "A forwarding endpoint must be unambiguous");
  if (current.length) {
    assert.ok(
      current[0] === faultMapping,
      "A foreign mapping must not be replaced or removed",
    );
    assert.ok(
      !restorationUnknown &&
        ((!removalConfirmed && !removalUnknown) || restorationConfirmed),
      "An occupied endpoint not confirmed as our restoration must be preserved",
    );
    return;
  }
  assert.ok(
    !restorationUnknown,
    "Unknown restoration must not be blindly retried",
  );
  restorationUnknown = true;
  try {
    await adb.runner.run(
      ["-s", serial, "forward", "--no-rebind", local, remote],
      context("restore-only-owned-forward-no-rebind"),
      true,
    );
  } catch (error) {
    if (error.effect === "no_effect") restorationUnknown = false;
    throw error;
  }
  restorationConfirmed = true;
  restorationUnknown = false;
  const restored = (await forwards()).filter(
    (line) => line.split(" ")[1] === local,
  );
  assert.ok(
    restored.length === 1 && restored[0] === faultMapping,
    "Restoration must retain the exact original owned mapping",
  );
}

async function expectNoEffectRejection(call, code) {
  let rejected;
  try {
    await call();
  } catch (error) {
    rejected = error;
  }
  assert.ok(rejected, "Old session or node reference must be rejected");
  assert.equal(rejected.code, code);
  assert.equal(rejected.effect, "no_effect");
}

try {
  const devices = (await adb.discover(context("discover"))).filter(
    (device) => device.status === "online",
  );
  selected = process.env.NEXUM_ANDROID_DEVICE_ID
    ? devices.find(
        (device) => device.id === process.env.NEXUM_ANDROID_DEVICE_ID,
      )
    : devices.length === 1
      ? devices[0]
      : undefined;
  assert.ok(selected, "Select a single approved Android test device");
  serial = deviceSerial(selected.id);
  forwardsBefore = await forwards();
  adbSession = await adb.connect(
    { deviceId: selected.id },
    context("adb-helper"),
  );
  await allowPairing();
  oldSession = companion.prepare({ deviceId: selected.id });
  oldSession.closed.then(() => {
    oldClosedResolved = true;
  });
  await oldSession.start(context("pair-original-session"));
  const initialStatus = await oldSession.deviceStatus(
    context("original-session-status"),
  );
  assert.equal(
    initialStatus.sessionCount,
    1,
    "This fault acceptance requires a single native test session",
  );
  const pairedForwards = await forwards();
  const added = pairedForwards.filter((line) => !forwardsBefore.includes(line));
  assert.equal(added.length, 1, "Pairing must create exactly one new mapping");
  assert.ok(
    forwardsBefore.every((line) => pairedForwards.includes(line)),
    "Pairing must preserve every existing mapping",
  );
  const [mappedSerial, local, remote] = added[0].split(" ");
  assert.ok(
    mappedSerial === serial &&
      /^tcp:\d+$/.test(local) &&
      remote === "tcp:18765",
    "The added mapping must belong to this test device and Companion",
  );
  faultMapping = added[0];
  await adb.runner.shell(
    serial,
    ["am", "force-stop", fixtureApp],
    context("reset-own-fixture"),
    true,
  );
  await launch(`${fixtureApp}/.TestActivity`);
  const baseline = await verifyState(
    (call) => oldSession.observe(call),
    (view) =>
      view.foregroundApp?.id === fixtureApp &&
      node(view, "counter")?.text === "Count: 0",
    context("original-accessibility-fixture-zero"),
  );
  assert.equal(baseline.coverage.source, "android-accessibility");
  const increment = node(baseline, "increment");
  assert.ok(increment?.clickable && increment.visible);
  const oldReference = {
    nodeId: increment.id,
    observationId: baseline.observationId,
  };
  checks.push(
    "sole-owned-session-and-forward",
    "real-accessibility-counter-zero",
  );

  assert.ok(
    (await forwards()).includes(faultMapping),
    "Only the confirmed owned mapping may be removed",
  );
  removalUnknown = true;
  try {
    await adb.runner.run(
      ["-s", serial, "forward", "--remove", local],
      context("remove-only-owned-forward-for-fault"),
      true,
    );
  } catch (error) {
    if (error.effect === "no_effect") removalUnknown = false;
    throw error;
  }
  removalConfirmed = true;
  removalUnknown = false;
  assert.ok(
    same(await forwards(), forwardsBefore),
    "Fault injection must preserve the exact original mappings",
  );
  checks.push("fault-removed-only-owned-forward");

  let failedAction;
  attemptedActions++;
  try {
    // 不重复此动作；错误不能证明设备侧副作用，最终以真实计数器回读核对。
    await oldSession.tapNode(
      oldReference,
      context("single-tap-during-missing-forward"),
    );
  } catch (error) {
    failedAction = error;
  }
  assert.ok(failedAction, "The disconnected action must fail");
  assert.ok(
    ["MOBILE_COMPANION_NOT_READY", "MOBILE_OPERATION_TIMEOUT"].includes(
      failedAction.code,
    ),
    "The action must fail at the transport boundary",
  );
  assert.equal(failedAction.effect, "unknown");
  unknownActionEffect = failedAction.effect;
  assert.equal(attemptedActions, 1);
  checks.push("single-disconnected-action-effect-unknown");

  let closeError;
  try {
    operation = "close-with-forward-still-missing";
    await oldSession.close();
  } catch (error) {
    closeError = error;
  }
  firstCloseRejected = !!closeError;
  assert.ok(
    firstCloseRejected,
    "Disconnected close must not claim native closure",
  );
  assert.ok(
    ["MOBILE_COMPANION_NOT_READY", "MOBILE_OPERATION_TIMEOUT"].includes(
      closeError.code,
    ),
  );
  closedStayedPending = !(await closedWithin(oldSession, 200));
  assert.ok(
    closedStayedPending && !oldClosedResolved,
    "Closed must remain pending without native closure confirmation",
  );
  checks.push("disconnected-close-rejected", "closed-promise-remained-pending");

  await restoreOldForward();
  checks.push("same-owned-forward-restored-with-no-rebind");
  await closeAndConfirm(oldSession, "cleanup-retry-original-native-close");
  assert.ok(oldClosedResolved);
  assert.ok(
    same(await forwards(), forwardsBefore),
    "Confirmed old-session cleanup must restore the baseline",
  );
  checks.push("cleanup-only-retry-confirmed-original-native-closure");

  await allowPairing();
  newSession = companion.prepare({ deviceId: selected.id });
  newSession.closed.then(() => {
    newClosedResolved = true;
  });
  await newSession.start(context("pair-new-session-after-confirmed-cleanup"));
  const newStatus = await newSession.deviceStatus(
    context("new-session-status"),
  );
  assert.equal(
    newStatus.sessionCount,
    1,
    "The original native session must not survive confirmed cleanup",
  );
  await launch(`${fixtureApp}/.TestActivity`);
  const verified = await verifyState(
    (call) => newSession.observe(call),
    (view) =>
      view.foregroundApp?.id === fixtureApp &&
      node(view, "counter")?.text === "Count: 0",
    context("unknown-action-real-counter-readback"),
  );
  assert.equal(verified.coverage.source, "android-accessibility");
  readbackCounter = 0;
  assert.equal(attemptedActions, 1);
  checks.push(
    "new-session-count-one",
    "unknown-action-not-executed-and-not-replayed",
  );
  await expectNoEffectRejection(
    () =>
      newSession.tapNode(
        oldReference,
        context("old-node-in-new-session-rejected"),
      ),
    "MOBILE_STALE_OBSERVATION",
  );
  await expectNoEffectRejection(
    () =>
      oldSession.observe(context("closed-original-session-observe-rejected")),
    "MOBILE_SESSION_CLOSED",
  );
  await expectNoEffectRejection(
    () =>
      oldSession.tapNode(
        oldReference,
        context("closed-original-session-write-rejected"),
      ),
    "MOBILE_SESSION_CLOSED",
  );
  checks.push("old-node-and-closed-session-rejected-no-effect");
  await closeAndConfirm(newSession, "close-new-session");
} catch (error) {
  failure = error;
  failureOperation = operation;
} finally {
  if (oldSession && !oldClosedResolved) {
    let mayClose = !faultMapping;
    if (faultMapping) {
      try {
        await restoreOldForward();
        mayClose = true;
      } catch (error) {
        restorationFailures.push(failureRecord(error));
      }
    }
    // 无法确认映射属于本次恢复时，不调用可能删除它的 Driver close。
    if (mayClose) {
      try {
        await closeAndConfirm(oldSession, "final-cleanup-original-session");
      } catch (error) {
        cleanupFailures.push(failureRecord(error));
      }
    }
  }
  if (newSession && !newClosedResolved) {
    try {
      await closeAndConfirm(newSession, "final-cleanup-new-session");
    } catch (error) {
      cleanupFailures.push(failureRecord(error));
    }
  }
  if (adbSession) {
    try {
      await closeAndConfirm(adbSession, "close-adb-helper");
    } catch (error) {
      cleanupFailures.push(failureRecord(error));
    }
  }
  if (forwardsBefore) {
    try {
      forwardBaselineRestored = same(await forwards(), forwardsBefore);
      assert.ok(
        forwardBaselineRestored,
        "Final cleanup must preserve the complete original Forward baseline",
      );
      checks.push("exact-forward-baseline-restored");
    } catch (error) {
      cleanupFailures.push(failureRecord(error));
    }
  }
}
const nativeClosureConfirmed =
  !!oldSession && oldCleanupConfirmed && (!newSession || newCleanupConfirmed);
const passed =
  !failure &&
  restorationFailures.length === 0 &&
  cleanupFailures.length === 0 &&
  nativeClosureConfirmed &&
  forwardBaselineRestored &&
  !restorationUnknown;
const result = {
  driver: "android-companion",
  platform: selected?.platform,
  acceptance: "owned-forward-disconnection-and-cleanup-recovery",
  action: {
    attempts: attemptedActions,
    effect: unknownActionEffect,
    readbackCounter,
    replayed: false,
  },
  disconnectedClosure: {
    rejected: firstCloseRejected,
    closedPromiseStayedPending: closedStayedPending,
  },
  faultInjection: { removalConfirmed, outcomeUnknown: removalUnknown },
  restoration: {
    sameMappingConfirmed: restorationConfirmed,
    outcomeUnknown: restorationUnknown,
    failures: restorationFailures,
  },
  cleanup: {
    nativeClosureConfirmed,
    oldClosed: oldClosedResolved,
    newClosed: newClosedResolved,
    oldNativeCloseConfirmed: oldCleanupConfirmed,
    newNativeCloseConfirmed: newCleanupConfirmed,
    forwardBaselineRestored,
    failures: cleanupFailures,
  },
  checks,
  ...(failure ? { failure: failureRecord(failure, failureOperation) } : {}),
  passed,
};
console[passed ? "log" : "error"](JSON.stringify(result));
if (!passed)
  throw new Error(
    "Companion disconnection acceptance failed; main, restoration, and cleanup evidence are separate above",
  );
