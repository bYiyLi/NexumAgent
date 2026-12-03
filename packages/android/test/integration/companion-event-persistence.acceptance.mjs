import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import {
  AndroidAdbDriver,
  deviceSerial,
} from "../../dist/drivers/android-adb/index.js";
import { AndroidCompanionDriver } from "../../dist/drivers/android-companion/index.js";
import {
  createOwnAccessibility,
  ownAccessibilityService,
} from "./helpers/own-accessibility.mjs";

// 真实设备验收。只重启自有 Companion，不读取私有 SQLite 文件。
// force-stop 可能真实撤销自有服务授权，最终仅通过公开 Settings UI 恢复自身原授权。
// ACK 是设备所有者的队列前缀确认，本用例只确认到已核对的自有 App 事件。
const adbPath = process.env.NEXUM_ANDROID_ADB;
assert.ok(adbPath, "Set NEXUM_ANDROID_ADB to the approved ADB executable");
const adb = new AndroidAdbDriver({ adbPath });
const companion = new AndroidCompanionDriver({ adbPath });
const companionApp = "com.nexum.mobile.companion";
const fixtureApp = "com.nexum.mobile.testapp";
const ownService = ownAccessibilityService;
const checks = [];
let identity;
const sessions = new Set();
const cleanupFailures = [];
const restorationFailures = [];
const processRestarts = [];
let operation = "initialization";
let serial;
let selected;
let adbSession;
let session;
let sessionReady = false;
let forwardsBefore;
let servicesBefore;
let ownAccessibility;
let failure;
let failureOperation;
let persistencePassed = false;
let accessibilityRestored = false;
let authorizationPreserved = false;
let forwardsRestored = false;
let eventSequence;
let replayCursor;
let acknowledgedSequence;
let finalCursor;

const context = (name) => {
  operation = name;
  return {
    deadline: Date.now() + 30_000,
    operationId: `phase56-event-persistence-${name}`,
  };
};
const all = (tree) => tree.flatMap((node) => [node, ...all(node.children)]);
const same = (left, right) => left.join("\n") === right.join("\n");
const code = (error, fallback) =>
  typeof error?.code === "string" && /^[A-Z][A-Z0-9_]{0,95}$/.test(error.code)
    ? error.code
    : fallback;
const launch = (app, activity) =>
  adb.runner.shell(
    serial,
    ["am", "start", "-W", "-n", `${app}/${activity}`],
    context("launch-owned-activity"),
    true,
  );

async function eventually(read, matches, message, timeoutMs = 10_000) {
  const end = Date.now() + timeoutMs;
  do {
    const value = await read();
    if (matches(value)) return value;
    await delay(150);
  } while (Date.now() < end);
  assert.fail(message);
}

async function forwards() {
  return (await adb.runner.run(["forward", "--list"], context("read-forwards")))
    .toString()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .sort();
}

async function enabledServices() {
  return await ownAccessibility.enabledServices();
}

function validateBatch(batch, since = 0) {
  assert.equal(batch.durable, true);
  assert.ok(Array.isArray(batch.events));
  assert.equal(batch.capacity, 256);
  assert.ok(batch.events.length <= batch.capacity);
  assert.ok(Number.isSafeInteger(batch.nextSequence));
  assert.ok(Number.isSafeInteger(batch.ackedSequence));
  assert.ok(batch.nextSequence >= since);
  assert.ok(
    batch.ackedSequence >= 0 && batch.ackedSequence <= batch.nextSequence,
  );
  let previous = since;
  for (const event of batch.events) {
    assert.ok(
      Number.isSafeInteger(event.sequence) && event.sequence > previous,
    );
    assert.ok(event.sequence <= batch.nextSequence);
    assert.equal(typeof event.eventId, "string");
    assert.ok(event.eventId.length > 0);
    assert.equal(typeof event.type, "string");
    assert.ok(event.payload && typeof event.payload === "object");
    previous = event.sequence;
  }
  return batch;
}

async function pairOwnedSession() {
  await launch(companionApp, ".MainActivity");
  await eventually(
    () => adbSession.observe(context("wait-own-pairing-ui")),
    (view) =>
      view.foregroundApp?.id === companionApp &&
      all(view.tree).some(
        (item) =>
          item.text === "允许配对" &&
          item.visible &&
          item.enabled &&
          item.clickable,
      ),
    "Own Companion pairing Activity must become visible",
  );
  for (let attempt = 0; attempt < 4; attempt++) {
    const view = await adbSession.observe(context("observe-own-pairing-ui"));
    assert.equal(view.foregroundApp?.id, companionApp);
    const matches = all(view.tree).filter(
      (item) =>
        item.text === "允许配对" &&
        item.visible &&
        item.enabled &&
        item.clickable,
    );
    assert.equal(matches.length, 1, "Own pairing button must be unambiguous");
    try {
      const receipt = await adbSession.tapNode(
        { nodeId: matches[0].id, observationId: view.observationId },
        context("allow-owned-pairing"),
      );
      assert.equal(receipt.status, "completed");
      break;
    } catch (error) {
      if (
        error.code !== "MOBILE_STALE_OBSERVATION" ||
        error.effect !== "no_effect" ||
        attempt === 3
      )
        throw error;
    }
  }
  sessionReady = false;
  session = companion.prepare({ deviceId: selected.id });
  sessions.add(session);
  await session.start(context("pair-owned-session"));
  sessionReady = true;
  return session;
}

async function closeOwnedSession() {
  if (!session) return;
  await session.close();
  await session.closed;
  session = undefined;
  sessionReady = false;
  assert.ok(
    same(await forwards(), forwardsBefore),
    "Session closure must restore the exact forward baseline",
  );
}

async function restartOwnedCompanion() {
  assert.equal(
    session,
    undefined,
    "Close the native session before stopping its process",
  );
  const beforeStop = await enabledServices();
  await adb.runner.shell(
    serial,
    ["am", "force-stop", companionApp],
    context("force-stop-own-companion"),
    true,
  );
  const afterStop = await enabledServices();
  const otherServices = (services) =>
    services.filter((component) => component !== ownService);
  const otherServicesPreserved = same(
    otherServices(afterStop),
    otherServices(servicesBefore),
  );
  const restart = {
    restartNumber: processRestarts.length + 1,
    ownAccessibilityBeforeStop: beforeStop.includes(ownService),
    ownAccessibilityAfterStop: afterStop.includes(ownService),
    ownAuthorizationRevokedByThisStop:
      beforeStop.includes(ownService) && !afterStop.includes(ownService),
    otherServicesPreserved,
  };
  processRestarts.push(restart);
  assert.ok(
    otherServicesPreserved,
    "Force-stop must preserve every other service authorization",
  );
  await pairOwnedSession();
  const afterPair = await enabledServices();
  restart.ownAccessibilityAfterPair = afterPair.includes(ownService);
  restart.otherServicesPreserved = same(
    otherServices(afterPair),
    otherServices(servicesBefore),
  );
  assert.ok(
    restart.otherServicesPreserved,
    "Re-pairing must preserve every other service authorization",
  );
  const status = await session.deviceStatus(
    context("native-status-after-restart"),
  );
  assert.equal(status.installationId, identity.installationId);
  assert.equal(status.eventStreamId, identity.eventStreamId);
  restart.installationIdentityStable = true;
  restart.eventStreamIdentityStable = true;
  checks.push(
    `native-private-identity-survived-process-restart-${restart.restartNumber}`,
  );
  restart.pairedAccessibilityEnabled = status.accessibilityEnabled;
  restart.pairedMode =
    status.accessibilityEnabled === true ? "accessibility" : "headless";
  if (!afterPair.includes(ownService)) {
    assert.equal(status.accessibilityEnabled, false);
    assert.equal(status.permissions?.accessibility, false);
    assert.ok(status.capabilities?.includes("events.poll"));
  }
}

async function restoreOwnAccessibilityObservation() {
  if (!sessionReady) {
    restorationFailures.push({
      code: "RESTORATION_SESSION_UNAVAILABLE",
      operation: "restore-own-observation",
    });
    return;
  }
  await launch(fixtureApp, ".TestActivity");
  const end = Date.now() + 15_000;
  let pendingCode = "MOBILE_PERMISSION_REQUIRED";
  do {
    try {
      const view = await session.observe(
        context("restore-own-accessibility-observation"),
      );
      if (
        view.coverage.source === "android-accessibility" &&
        view.foregroundApp?.id === fixtureApp &&
        all(view.tree).some(
          (item) => item.resourceId === `${fixtureApp}:id/counter`,
        )
      ) {
        accessibilityRestored = true;
        checks.push("own-accessibility-observation-restored");
        return;
      }
      pendingCode = "RESTORATION_OBSERVATION_NOT_READY";
    } catch (error) {
      if (
        error.code !== "MOBILE_PERMISSION_REQUIRED" &&
        error.code !== "MOBILE_COMPANION_NOT_READY"
      )
        throw error;
      pendingCode = code(error, "RESTORATION_OBSERVATION_NOT_READY");
    }
    await delay(250);
  } while (Date.now() < end);
  restorationFailures.push({
    code: pendingCode,
    operation: "restore-own-accessibility-observation",
    status: "pending_service_rebind",
  });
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
  ownAccessibility = createOwnAccessibility({
    runner: adb.runner,
    serial,
    getAdbSession: () => adbSession,
    context,
    getOperation: () => operation,
  });
  forwardsBefore = await forwards();
  servicesBefore = await enabledServices();
  assert.ok(
    servicesBefore.includes(ownService),
    "Own Accessibility Service must already be enabled",
  );
  adbSession = await adb.connect(
    { deviceId: selected.id },
    context("adb-helper"),
  );
  await pairOwnedSession();
  const initialStatus = await session.deviceStatus(
    context("initial-native-status"),
  );
  assert.equal(initialStatus.accessibilityEnabled, true);
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  assert.match(initialStatus.installationId, uuid);
  assert.match(initialStatus.eventStreamId, uuid);
  identity = {
    installationId: initialStatus.installationId,
    eventStreamId: initialStatus.eventStreamId,
  };
  const baseline = validateBatch(
    await session.events({}, context("initial-event-cursor")),
  );
  await launch(fixtureApp, ".TestActivity");
  const captured = await eventually(
    async () =>
      validateBatch(
        await session.events(
          { sinceSequence: baseline.nextSequence },
          context("read-own-transition"),
        ),
        baseline.nextSequence,
      ),
    (batch) =>
      batch.events.some(
        (event) =>
          event.type === "app.entered" &&
          event.payload.packageName === fixtureApp,
      ),
    "A real own-Activity transition must reach the native event journal",
  );
  assert.equal(captured.truncated, false);
  const target = captured.events.find(
    (event) =>
      event.type === "app.entered" && event.payload.packageName === fixtureApp,
  );
  assert.deepEqual(Object.keys(target.payload), ["packageName"]);
  eventSequence = target.sequence;
  checks.push("real-own-app-entered-read-without-ack");
  await closeOwnedSession();
  await restartOwnedCompanion();
  // force-stop 可能真实撤销自有服务授权；先保留该系统结果，持久性读取使用 Headless 通道。
  const replay = validateBatch(
    await session.events({}, context("read-after-first-process-restart")),
  );
  assert.ok(replay.nextSequence >= captured.nextSequence);
  const replayed = replay.events.find(
    (event) => event.eventId === target.eventId,
  );
  assert.ok(
    replayed,
    "The unacknowledged event must survive a real Companion process restart",
  );
  assert.deepEqual(replayed, target);
  replayCursor = replay.nextSequence;
  checks.push(
    "sqlite-event-identity-payload-and-sequence-survived-restart",
    "event-cursor-did-not-regress",
  );
  const ack = await session.acknowledgeEvents(
    { sequence: target.sequence },
    context("ack-only-verified-event-prefix"),
  );
  assert.equal(ack.ackedSequence, target.sequence);
  acknowledgedSequence = ack.ackedSequence;
  const acknowledged = validateBatch(
    await session.events({}, context("read-after-ack")),
  );
  assert.ok(
    acknowledged.events.every((event) => event.sequence > acknowledgedSequence),
  );
  await closeOwnedSession();
  await restartOwnedCompanion();
  const final = validateBatch(
    await session.events({}, context("read-after-second-process-restart")),
  );
  assert.equal(final.ackedSequence, acknowledgedSequence);
  assert.ok(final.nextSequence >= acknowledged.nextSequence);
  assert.ok(
    final.events.every((event) => event.sequence > acknowledgedSequence),
  );
  assert.ok(!final.events.some((event) => event.eventId === target.eventId));
  finalCursor = final.nextSequence;
  persistencePassed = true;
  checks.push(
    "ack-watermark-survived-restart",
    "acknowledged-event-remained-deleted",
  );
} catch (error) {
  failure = error;
  failureOperation = operation;
} finally {
  if (servicesBefore) {
    try {
      const restoration =
        await ownAccessibility.restoreOriginalAuthorization(servicesBefore);
      authorizationPreserved = same(await enabledServices(), servicesBefore);
      assert.ok(
        authorizationPreserved,
        "The complete original authorization set must be restored",
      );
      checks.push("complete-original-authorization-set-restored");
      if (restoration.enabledThroughSettings)
        checks.push(
          "force-stop-revoked-own-service-restored-through-public-settings",
        );
      await restoreOwnAccessibilityObservation();
    } catch (error) {
      restorationFailures.push({
        code: code(error, "RESTORATION_ASSERTION_FAILED"),
        operation,
      });
    }
  }
  for (const owned of sessions) {
    try {
      await owned.close();
      await owned.closed;
    } catch (error) {
      cleanupFailures.push({
        code: code(error, "SESSION_CLEANUP_FAILED"),
        operation: "close-owned-session",
      });
    }
  }
  if (adbSession) {
    try {
      await adbSession.close();
      await adbSession.closed;
    } catch (error) {
      cleanupFailures.push({
        code: code(error, "ADB_CLEANUP_FAILED"),
        operation: "close-adb-helper",
      });
    }
  }
  if (forwardsBefore) {
    try {
      forwardsRestored = same(await forwards(), forwardsBefore);
      assert.ok(
        forwardsRestored,
        "All pre-existing forward mappings must be preserved exactly",
      );
      checks.push("exact-forward-baseline-restored");
    } catch (error) {
      cleanupFailures.push({
        code: code(error, "FORWARD_BASELINE_CHANGED"),
        operation: "final-forward-baseline",
      });
    }
  }
  if (servicesBefore) {
    try {
      authorizationPreserved = same(await enabledServices(), servicesBefore);
      assert.ok(
        authorizationPreserved,
        "Final authorization must match the complete original set",
      );
      checks.push(
        "complete-original-authorization-set-preserved-after-cleanup",
      );
    } catch (error) {
      restorationFailures.push({
        code: code(error, "AUTHORIZATION_SET_CHANGED"),
        operation: "final-authorization-baseline",
      });
    }
  }
}

const passed =
  !failure &&
  persistencePassed &&
  accessibilityRestored &&
  authorizationPreserved &&
  forwardsRestored &&
  cleanupFailures.length === 0 &&
  restorationFailures.length === 0;
const evidence = {
  driver: "android-companion",
  acceptance: "event-persistence-across-process-restart",
  passed,
  eventPersistencePassed: persistencePassed,
  processRestarts,
  checks,
  events: {
    capturedSequence: eventSequence,
    replayCursor,
    acknowledgedSequence,
    finalCursor,
  },
  restoration: {
    authorizationPreserved,
    accessibilityObservationRestored: accessibilityRestored,
    failures: restorationFailures,
  },
  cleanup: {
    forwardBaselineRestored: forwardsRestored,
    failures: cleanupFailures,
  },
  failure: failure
    ? {
        code: code(failure, "ACCEPTANCE_ASSERTION_FAILED"),
        operation: failureOperation,
      }
    : undefined,
};
// 输出仅包含检查状态、固定操作名与数值游标，不输出地址、Token、事件正文或原始异常。
if (!passed) {
  console.error(JSON.stringify(evidence));
  throw new Error(
    "Companion event persistence acceptance is incomplete; inspect the sanitized evidence above",
  );
}
console.log(JSON.stringify(evidence));
