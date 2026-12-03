import assert from "node:assert/strict";
import {
  createOwnAccessibility,
  ownAccessibilityService,
} from "./helpers/own-accessibility.mjs";
import { setTimeout as delay } from "node:timers/promises";
import { verifyState } from "../../dist/core/verification.js";
import {
  AndroidAdbDriver,
  deviceSerial,
} from "../../dist/drivers/android-adb/index.js";
import { AndroidCompanionDriver } from "../../dist/drivers/android-companion/index.js";

// 通过 Android 公开 Settings UI 临时撤销、恢复自有服务；从不写 secure settings。
// 原本必须已授权。恢复完整授权集合、关闭原会话与恢复 Forward 都是必验项。
const adbPath = process.env.NEXUM_ANDROID_ADB;
assert.ok(adbPath, "Set NEXUM_ANDROID_ADB to the approved ADB executable");
const adb = new AndroidAdbDriver({ adbPath });
const companion = new AndroidCompanionDriver({ adbPath });
const fixtureApp = "com.nexum.mobile.testapp";
const serviceApp = "com.nexum.mobile.companion";
const ownService = ownAccessibilityService;
const checks = [];
let operation = "initialization";
const context = (name, extra = {}) => {
  operation = name;
  return {
    deadline: Date.now() + 30_000,
    operationId: `phase56-companion-headless-${name}`,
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
const visible = (item) =>
  item.visible &&
  item.enabled &&
  item.bounds?.width > 0 &&
  item.bounds?.height > 0;
async function eventually(read, matches, message, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  do {
    const result = await read();
    if (matches(result)) return result;
    await delay(100);
  } while (Date.now() < deadline);
  assert.fail(message);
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
const launch = (component) =>
  adb.runner.shell(
    serial,
    ["am", "start", "-W", "-n", component],
    context("launch-owned-activity"),
    true,
  );
const forwards = async () =>
  (await adb.runner.run(["forward", "--list"], context("forwards")))
    .toString()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .sort();
let adbSession;
const { enabledServices, setOwnServiceEnabled, restoreOriginalAuthorization } =
  createOwnAccessibility({
    runner: adb.runner,
    serial,
    getAdbSession: () => adbSession,
    context,
    getOperation: () => operation,
  });
const sameServices = (left, right) => left.join("\n") === right.join("\n");
const forwardsBefore = await forwards();
const originalServices = await enabledServices();
assert.ok(
  originalServices.includes(ownService),
  "Nexum Accessibility Service must already be enabled before this test",
);
let session;
let mainFailure;
let mainFailureOperation;
let restored = false;
let headlessCursor;
const restorationFailures = [];
const cleanupFailures = [];

async function tapFresh(targetSession, find, name) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const view = await targetSession.observe(context(`${name}-observe`));
    const target = find(view);
    assert.ok(
      target && visible(target) && target.clickable,
      "An unambiguous visible clickable target is required",
    );
    try {
      const result = await targetSession.tapNode(
        ref(view, target),
        context(name),
      );
      assert.equal(result.status, "completed");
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

async function expectHeadlessRejection(call, acceptedCodes) {
  let rejected;
  try {
    await call();
  } catch (error) {
    rejected = error;
  }
  assert.ok(
    rejected,
    "Accessibility-dependent operation must be rejected in Headless mode",
  );
  assert.ok(
    acceptedCodes.includes(rejected.code),
    "Headless rejection must use a defined permission or stale-reference code",
  );
  assert.equal(rejected.effect, "no_effect");
}

try {
  adbSession = await adb.connect(
    { deviceId: selected.id },
    context("adb-helper"),
  );
  await launch(`${serviceApp}/.MainActivity`);
  await tapFresh(
    adbSession,
    (view) => all(view.tree).find((item) => item.text === "允许配对"),
    "open-owned-pairing-window",
  );
  session = await companion.connect(
    { deviceId: selected.id },
    context("pair-owned-session"),
  );
  const initialStatus = await session.deviceStatus(
    context("initial-service-status"),
  );
  assert.equal(initialStatus.permissions?.accessibility, true);
  assert.equal(initialStatus.accessibilityEnabled, true);
  const beforeEvents = await session.events({}, context("initial-events"));
  assert.ok(Number.isSafeInteger(beforeEvents.nextSequence));
  await adb.runner.shell(
    serial,
    ["am", "force-stop", fixtureApp],
    context("reset-own-fixture"),
    true,
  );
  await launch(`${fixtureApp}/.TestActivity`);
  const before = await verifyState(
    (call) => session.observe(call),
    (view) =>
      view.foregroundApp?.id === fixtureApp &&
      node(view, "counter")?.text === "Count: 0",
    context("own-fixture-accessibility-observe"),
  );
  assert.equal(before.coverage.source, "android-accessibility");
  const target = node(before, "increment");
  assert.ok(target);
  const oldReference = ref(before, target);
  checks.push("paired-accessibility-fixture-baseline");

  await setOwnServiceEnabled(false);
  assert.ok(
    sameServices(
      await enabledServices(),
      originalServices.filter((component) => component !== ownService),
    ),
    "Revocation must change only the Nexum service authorization",
  );
  const headlessStatus = await eventually(
    () => session.deviceStatus(context("headless-device-status")),
    (status) =>
      status.permissions?.accessibility === false &&
      status.accessibilityEnabled === false,
    "The existing paired session must report revoked Accessibility permission",
  );
  for (const available of ["events.poll", "events.ack", "events.system"])
    assert.ok(headlessStatus.capabilities?.includes(available));
  for (const unavailable of ["ui.tree", "actions.tapNode", "screen.screenshot"])
    assert.ok(!headlessStatus.capabilities?.includes(unavailable));
  const headlessEvents = await session.events(
    { sinceSequence: beforeEvents.nextSequence },
    context("headless-poll-events"),
  );
  assert.equal(headlessEvents.durable, true);
  assert.ok(Array.isArray(headlessEvents.events));
  assert.ok(Number.isSafeInteger(headlessEvents.nextSequence));
  assert.ok(headlessEvents.nextSequence >= beforeEvents.nextSequence);
  headlessCursor = headlessEvents.nextSequence;
  checks.push(
    "same-session-headless-device-status",
    "headless-events-poll-remains-available",
  );

  await expectHeadlessRejection(
    () => session.observe(context("headless-observe-denied")),
    ["MOBILE_PERMISSION_REQUIRED"],
  );
  await expectHeadlessRejection(
    () => session.screenshot(context("headless-screenshot-denied")),
    ["MOBILE_PERMISSION_REQUIRED"],
  );
  await expectHeadlessRejection(
    () => session.tapNode(oldReference, context("headless-old-node-denied")),
    ["MOBILE_PERMISSION_REQUIRED", "MOBILE_STALE_OBSERVATION"],
  );
  checks.push("headless-ui-screenshot-old-node-no-effect");

  await launch(`${fixtureApp}/.TestActivity`);
  const adbView = await verifyState(
    (call) => adbSession.observe(call),
    (view) =>
      view.foregroundApp?.id === fixtureApp &&
      node(view, "counter")?.text === "Count: 0",
    context("headless-adb-direct-observe"),
  );
  assert.equal(adbView.coverage.source, "uiautomator");
  checks.push(
    "adb-direct-fixture-observe-remains-available",
    "rejected-old-node-did-not-increment",
  );
} catch (error) {
  mainFailure = error;
  mainFailureOperation = operation;
} finally {
  try {
    await restoreOriginalAuthorization(originalServices);
    restored = true;
    checks.push("original-complete-authorization-set-restored");
    if (session) {
      await eventually(
        () => session.deviceStatus(context("restored-original-session-status")),
        (status) =>
          status.permissions?.accessibility === true &&
          status.accessibilityEnabled === true,
        "The original paired session must recover after Settings reauthorization",
      );
      await launch(`${fixtureApp}/.TestActivity`);
      const restoredView = await verifyState(
        (call) => session.observe(call),
        (view) =>
          view.foregroundApp?.id === fixtureApp && !!node(view, "counter"),
        context("restored-original-session-observe"),
      );
      assert.equal(restoredView.coverage.source, "android-accessibility");
      const counter = /^Count: (\d+)$/.exec(node(restoredView, "counter").text);
      assert.ok(counter, "Own restored fixture counter must be readable");
      const expected = Number(counter[1]) + 1;
      await tapFresh(
        session,
        (view) => node(view, "increment"),
        "restored-real-node-click",
      );
      await verifyState(
        (call) => session.observe(call),
        (view) => node(view, "counter")?.text === `Count: ${expected}`,
        context("restored-click-readback"),
      );
      const screenshot = await session.screenshot(
        context("restored-accessibility-screenshot"),
      );
      assert.equal(screenshot.mimeType, "image/png");
      assert.ok(
        screenshot.width > 0 &&
          screenshot.height > 0 &&
          screenshot.data.length > 100,
      );
      checks.push(
        "same-session-accessibility-restored",
        "restored-real-click-readback",
        "restored-accessibility-screenshot",
      );
    }
  } catch (error) {
    restorationFailures.push({
      code: error.code ?? "RESTORATION_ASSERTION_FAILED",
      operation,
    });
  }
  for (const owned of [session, adbSession]) {
    if (!owned) continue;
    try {
      await owned.close();
      await owned.closed;
    } catch (error) {
      cleanupFailures.push({ code: error.code ?? "CLEANUP_FAILED", operation });
    }
  }
  try {
    assert.ok(
      sameServices(await enabledServices(), originalServices),
      "Final authorization must still match the complete original set",
    );
    assert.ok(
      (await forwards()).join("\n") === forwardsBefore.join("\n"),
      "Final cleanup must restore the complete ADB Forward baseline",
    );
    checks.push(
      "final-authorization-set-unchanged",
      "exact-forward-baseline-restored",
    );
  } catch (error) {
    cleanupFailures.push({
      code: error.code ?? "CLEANUP_ASSERTION_FAILED",
      operation,
    });
  }
}
const passed =
  !mainFailure &&
  restorationFailures.length === 0 &&
  cleanupFailures.length === 0;
const result = {
  driver: "android-companion",
  platform: selected.platform,
  mode: "headless-public-settings-revocation",
  originalServiceCount: originalServices.length,
  originalAuthorizationRestored: restored,
  headlessEventCursor: headlessCursor,
  checks,
  ...(mainFailure
    ? {
        mainFailure: {
          code: mainFailure.code ?? "ACCEPTANCE_ASSERTION_FAILED",
          operation: mainFailureOperation,
        },
      }
    : {}),
  restorationFailures,
  cleanupFailures,
  passed,
};
console[passed ? "log" : "error"](JSON.stringify(result));
if (!passed)
  throw new Error(
    "Companion Headless acceptance failed; main, restoration, and cleanup results are reported separately above",
  );
