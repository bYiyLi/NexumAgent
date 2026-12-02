import assert from "node:assert/strict";
import { createServer } from "node:net";
import { verifyState } from "../../dist/core/verification.js";
import {
  AndroidAdbDriver,
  deviceSerial,
} from "../../dist/drivers/android-adb/index.js";
import {
  CompanionTransport,
  companionProtocol,
} from "../../dist/drivers/android-companion/transport.js";

// 真实设备协议验收：仅操作 Nexum Link 配对 UI 和本次独占的 ADB Forward。
// 凭据只在进程内存中使用；不打印 Token、Session ID、Serial、UI Tree 或原始异常。
const adbPath = process.env.NEXUM_ANDROID_ADB;
assert.ok(adbPath, "Set NEXUM_ANDROID_ADB to the approved ADB executable");
const adb = new AndroidAdbDriver({ adbPath });
const companionApp = "com.nexum.mobile.companion";
const checks = [];
const pairAttempts = [];
const knownSessions = new Map();
const cleanupFailures = [];
let operation = "initialization";
let selected;
let serial;
let adbSession;
let transport;
let forwardsBefore;
let local;
let forwardOwned = false;
let forwardAllocationUnknown = false;
let forwardBaselineRestored = false;
let pairingToken;
let sessionToken;
let claimOutcome = "not_attempted";
let failure;
let failureOperation;
const context = (name) => {
  operation = name;
  return {
    deadline: Date.now() + 30_000,
    operationId: `phase56-companion-pairing-${name}`,
  };
};
const all = (tree) => tree.flatMap((item) => [item, ...all(item.children)]);
const credential = (value) =>
  typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
const differentCredential = (value) =>
  `${value[0] === "A" ? "B" : "A"}${value.slice(1)}`;
const errorCode = (error) =>
  typeof error?.code === "string" && /^[A-Z][A-Z0-9_]{0,95}$/.test(error.code)
    ? error.code
    : "ACCEPTANCE_ASSERTION_FAILED";
const errorEffect = (error) =>
  ["no_effect", "unknown", "confirmed"].includes(error?.effect)
    ? error.effect
    : undefined;

async function forwards() {
  return (await adb.runner.run(["forward", "--list"], context("read-forwards")))
    .toString()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .sort();
}

function ownedMapping(rows) {
  return rows.some((line) => {
    const [mappedSerial, from, to] = line.split(/\s+/);
    return mappedSerial === serial && from === local && to === "tcp:18765";
  });
}

async function allocatePort() {
  const reservation = createServer();
  try {
    await new Promise((resolve, reject) => {
      reservation.once("error", reject);
      reservation.listen(0, "127.0.0.1", resolve);
    });
    const address = reservation.address();
    assert.ok(address && typeof address !== "string");
    return address.port;
  } finally {
    if (reservation.listening)
      await new Promise((resolve, reject) =>
        reservation.close((error) => (error ? reject(error) : resolve())),
      );
  }
}

async function allowOwnPairing() {
  await adb.runner.shell(
    serial,
    ["am", "start", "-W", "-n", `${companionApp}/.MainActivity`],
    context("launch-own-pairing-activity"),
    true,
  );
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
    context("wait-own-pairing-ui"),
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
    assert.equal(buttons.length, 1, "Own pairing UI must be unambiguous");
    try {
      const receipt = await adbSession.tapNode(
        { nodeId: buttons[0].id, observationId: view.observationId },
        context("allow-own-pairing-window"),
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

async function pairOnce(value, name) {
  const attempt = { operation: name, outcome: "unknown" };
  pairAttempts.push(attempt);
  let reply;
  try {
    // 每个预定测试只调用一次；响应未知时绝不重发 pair。
    reply = await transport.call(
      "pair",
      {},
      undefined,
      context(name),
      true,
      value,
    );
  } catch (error) {
    attempt.outcome =
      error.effect === "no_effect" ? "rejected_no_effect" : "unknown";
    attempt.errorCode = errorCode(error);
    attempt.effect = errorEffect(error);
    throw error;
  }
  if (credential(reply.sessionToken)) {
    knownSessions.set(reply.sessionToken, "open");
    attempt.outcome = "created";
  }
  assert.ok(
    credential(reply.sessionToken),
    "Pair response must return a valid session credential",
  );
  return reply.sessionToken;
}

async function expectPairingRejected(call) {
  let rejected;
  try {
    await call();
  } catch (error) {
    rejected = error;
  }
  assert.ok(rejected, "Invalid or replayed authorization must be rejected");
  assert.equal(rejected.code, "MOBILE_COMPANION_PAIRING_REQUIRED");
  assert.equal(rejected.effect, "no_effect");
}

async function closeKnownSession(token, name) {
  knownSessions.set(token, "close_unknown");
  const result = await transport.call("close", {}, token, context(name), true);
  assert.equal(
    result.closed,
    true,
    "Native close must explicitly confirm closure",
  );
  knownSessions.set(token, "closed");
}

try {
  assert.equal(companionProtocol, "nexum-mobile/v1");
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
  const port = await allocatePort();
  local = `tcp:${port}`;
  assert.ok(
    !forwardsBefore.some((line) => line.split(/\s+/)[1] === local),
    "Candidate forwarding port must be absent from the baseline",
  );
  forwardAllocationUnknown = true;
  try {
    await adb.runner.run(
      ["-s", serial, "forward", "--no-rebind", local, "tcp:18765"],
      context("create-owned-no-rebind-forward"),
      true,
    );
  } catch (error) {
    if (error.effect === "no_effect") forwardAllocationUnknown = false;
    throw error;
  }
  forwardOwned = true;
  forwardAllocationUnknown = false;
  assert.ok(
    ownedMapping(await forwards()),
    "Owned Forward mapping must be confirmed",
  );
  transport = new CompanionTransport(port);
  adbSession = await adb.connect(
    { deviceId: selected.id },
    context("adb-helper"),
  );
  await allowOwnPairing();
  claimOutcome = "unknown";
  const claim = await adb.runner.shell(
    serial,
    [
      "content",
      "query",
      "--uri",
      "content://com.nexum.mobile.companion.pairing/token",
    ],
    context("claim-once-pairing-credential"),
    true,
  );
  pairingToken = claim
    .toString()
    .match(/\btoken=([A-Za-z0-9_-]{43})(?:\s|$)/)?.[1];
  assert.ok(
    credential(pairingToken),
    "One-time shell claim must return a valid credential",
  );
  claimOutcome = "claimed_once";
  checks.push("owned-ui-one-time-shell-claim", "owned-no-rebind-forward");

  const wrongPairingToken = differentCredential(pairingToken);
  assert.ok(wrongPairingToken !== pairingToken);
  await expectPairingRejected(() =>
    pairOnce(wrongPairingToken, "reject-wrong-pairing-credential"),
  );
  checks.push("wrong-pairing-credential-rejected-no-effect");

  sessionToken = await pairOnce(pairingToken, "valid-pair-once");
  const initialDevice = await transport.call(
    "device",
    {},
    sessionToken,
    context("valid-session-device"),
  );
  assert.ok(
    Number.isSafeInteger(initialDevice.sessionCount) &&
      initialDevice.sessionCount >= 1,
  );
  assert.ok(
    Number.isSafeInteger(initialDevice.apiLevel) && initialDevice.apiLevel > 0,
  );
  assert.equal(initialDevice.protocolVersion, companionProtocol);
  checks.push("valid-pairing-credential-creates-readable-session");

  await expectPairingRejected(() =>
    pairOnce(pairingToken, "reject-pairing-credential-replay"),
  );
  const afterReplay = await transport.call(
    "device",
    {},
    sessionToken,
    context("valid-session-after-pair-replay"),
  );
  assert.equal(afterReplay.sessionCount, initialDevice.sessionCount);
  checks.push("consumed-pairing-credential-replay-rejected-no-effect");
  pairingToken = undefined;

  const wrongSessionToken = differentCredential(sessionToken);
  assert.ok(wrongSessionToken !== sessionToken);
  await expectPairingRejected(() =>
    transport.call(
      "device",
      {},
      wrongSessionToken,
      context("reject-wrong-session-credential"),
    ),
  );
  const stillReadable = await transport.call(
    "device",
    {},
    sessionToken,
    context("valid-session-after-wrong-credential"),
  );
  assert.equal(stillReadable.sessionCount, initialDevice.sessionCount);
  assert.equal(stillReadable.protocolVersion, companionProtocol);
  checks.push(
    "wrong-session-credential-rejected",
    "valid-session-survives-rejected-authorization",
  );

  await closeKnownSession(sessionToken, "first-native-close");
  await closeKnownSession(sessionToken, "second-idempotent-native-close");
  checks.push("native-close-twice-idempotent");
  await expectPairingRejected(() =>
    transport.call(
      "device",
      {},
      sessionToken,
      context("old-session-device-rejected"),
    ),
  );
  checks.push("closed-session-credential-rejected-no-effect");
} catch (error) {
  failure = error;
  failureOperation = operation;
} finally {
  // Close 为原生幂等端点；只重试本次已知凭据的清理，不重试未知 pair。
  for (const [token, state] of knownSessions) {
    if (state === "closed") continue;
    try {
      await closeKnownSession(token, "cleanup-known-native-session");
    } catch (error) {
      cleanupFailures.push({
        code: errorCode(error),
        effect: errorEffect(error),
        operation,
      });
    }
  }
  if (adbSession) {
    try {
      await adbSession.close();
      await adbSession.closed;
    } catch (error) {
      cleanupFailures.push({
        code: errorCode(error),
        effect: errorEffect(error),
        operation: "close-adb-helper",
      });
    }
  }
  if (forwardOwned) {
    try {
      const rows = await forwards();
      if (rows.some((line) => line.split(/\s+/)[1] === local)) {
        assert.ok(
          ownedMapping(rows),
          "Changed Forward mapping must not be removed",
        );
        await adb.runner.run(
          ["-s", serial, "forward", "--remove", local],
          context("remove-owned-forward"),
          true,
        );
      }
      forwardOwned = false;
    } catch (error) {
      cleanupFailures.push({
        code: errorCode(error),
        effect: errorEffect(error),
        operation,
      });
    }
  }
  if (forwardsBefore) {
    try {
      forwardBaselineRestored =
        (await forwards()).join("\n") === forwardsBefore.join("\n");
      assert.ok(
        forwardBaselineRestored,
        "Complete original Forward baseline must be restored",
      );
      checks.push("exact-forward-baseline-restored");
    } catch (error) {
      cleanupFailures.push({
        code: errorCode(error),
        effect: errorEffect(error),
        operation,
      });
    }
  }
}
const unknownPairResults = pairAttempts.filter(
  (attempt) => attempt.outcome === "unknown",
).length;
const nativeClosureConfirmed =
  unknownPairResults === 0 &&
  [...knownSessions.values()].every((state) => state === "closed");
const passed =
  !failure &&
  cleanupFailures.length === 0 &&
  nativeClosureConfirmed &&
  forwardBaselineRestored &&
  !forwardAllocationUnknown;
const result = {
  driver: "android-companion",
  acceptance: "one-time-pairing-and-session-authorization",
  platform: selected?.platform,
  protocol: companionProtocol,
  claimOutcome,
  pairAttempts,
  nativeClosureConfirmed,
  unknownPairResults,
  confirmedCreatedSessionCount: knownSessions.size,
  cleanup: {
    forwardBaselineRestored,
    forwardAllocationUnknown,
    failures: cleanupFailures,
  },
  checks,
  ...(failure
    ? {
        failure: {
          code: errorCode(failure),
          effect: errorEffect(failure),
          operation: failureOperation,
        },
      }
    : {}),
  passed,
};
pairingToken = undefined;
sessionToken = undefined;
knownSessions.clear();
console[passed ? "log" : "error"](JSON.stringify(result));
if (!passed)
  throw new Error(
    "Companion pairing acceptance failed; inspect the sanitized main and cleanup evidence above",
  );
