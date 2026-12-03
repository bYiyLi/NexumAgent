import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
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

// 真实 Native lease 验收；仅通过公开 Companion 协议和自有配对 Activity 操作。
// 本用例不确认新的 journal 条目：ACK 探测只使用开始时已确认的 prefix。
// 设置 NEXUM_ANDROID_EVENT_LEASE_REVOKE=1 时另验证自有 UI 的“断开全部连接”。
// 凭据、claim/lease ID、安装标识、Serial、事件正文及 Tree 均不输出。
const adbPath = process.env.NEXUM_ANDROID_ADB;
assert.ok(adbPath, "Set NEXUM_ANDROID_ADB to the approved ADB executable");
const revokeOption = process.env.NEXUM_ANDROID_EVENT_LEASE_REVOKE;
assert.ok(
  revokeOption === undefined || revokeOption === "0" || revokeOption === "1",
  "NEXUM_ANDROID_EVENT_LEASE_REVOKE must be 0 or 1",
);
const revokeRequested = revokeOption === "1";
const adb = new AndroidAdbDriver({ adbPath });
const companionApp = "com.nexum.mobile.companion";
const checks = [];
const pairAttempts = [];
const sessions = new Map();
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
let failure;
let failureOperation;
let createdLeaseCount = 0;
let revokeVerified = false;
let installationIdentityStable = false;
let streamIdentityStable = false;

const context = (name) => {
  operation = name;
  return {
    deadline: Date.now() + 30_000,
    operationId: `phase56-event-lease-${name}`,
  };
};
const all = (tree) => tree.flatMap((item) => [item, ...all(item.children)]);
const credential = (value) =>
  typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
const uuid = (value) =>
  typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
const code = (error) =>
  typeof error?.code === "string" && /^[A-Z][A-Z0-9_]{0,95}$/.test(error.code)
    ? error.code
    : "ACCEPTANCE_ASSERTION_FAILED";
const effect = (error) =>
  ["no_effect", "unknown", "confirmed"].includes(error?.effect)
    ? error.effect
    : undefined;
const call = (route, input, token, name, sideEffect = false) =>
  transport.call(route, input, token, context(name), sideEffect);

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

const ownButton = (node, text) =>
  node.native?.packageName === companionApp &&
  node.text === text &&
  node.visible &&
  node.enabled &&
  node.clickable &&
  node.bounds?.width > 0 &&
  node.bounds?.height > 0;

async function tapOwnButton(text, name) {
  await adb.runner.shell(
    serial,
    ["am", "start", "-W", "-n", `${companionApp}/.MainActivity`],
    context("launch-own-companion-ui"),
    true,
  );
  await verifyState(
    (ctx) => adbSession.observe(ctx),
    (view) =>
      view.foregroundApp?.id === companionApp &&
      all(view.tree).some((node) => ownButton(node, text)),
    context("wait-own-companion-ui"),
  );
  for (let attempt = 0; attempt < 4; attempt++) {
    const view = await adbSession.observe(context("observe-own-companion-ui"));
    assert.equal(view.foregroundApp?.id, companionApp);
    const matches = all(view.tree).filter((node) => ownButton(node, text));
    assert.equal(matches.length, 1, "Own button must be unambiguous");
    try {
      const receipt = await adbSession.tapNode(
        { nodeId: matches[0].id, observationId: view.observationId },
        context(name),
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

async function pairOwnSession(name) {
  await tapOwnButton("允许配对", "allow-own-pairing-window");
  const result = await adb.runner.shell(
    serial,
    [
      "content",
      "query",
      "--uri",
      "content://com.nexum.mobile.companion.pairing/token",
    ],
    context("claim-own-one-time-pairing-credential"),
    true,
  );
  let pairingToken = result
    .toString()
    .match(/\btoken=([A-Za-z0-9_-]{43})(?:\s|$)/)?.[1];
  assert.ok(credential(pairingToken));
  const attempt = { operation: name, outcome: "unknown" };
  pairAttempts.push(attempt);
  try {
    // Pair 响应未知时不重试；最终报告保留 unknown，不能假称全部 Native 资源关闭。
    const reply = await transport.call(
      "pair",
      {},
      undefined,
      context(name),
      true,
      pairingToken,
    );
    if (credential(reply.sessionToken)) {
      sessions.set(reply.sessionToken, "open");
      attempt.outcome = "created";
    }
    assert.ok(credential(reply.sessionToken));
    return reply.sessionToken;
  } catch (error) {
    if (error.effect === "no_effect") attempt.outcome = "rejected_no_effect";
    attempt.code = code(error);
    attempt.effect = effect(error);
    throw error;
  } finally {
    pairingToken = undefined;
  }
}

async function closeSession(token, name) {
  sessions.set(token, "close_unknown");
  const reply = await call("close", {}, token, name, true);
  assert.equal(reply.closed, true);
  sessions.set(token, "closed");
}

async function rejected(action, expectedCode) {
  let error;
  try {
    await action();
  } catch (caught) {
    error = caught;
  }
  assert.ok(error, "The unauthorized lease operation must be rejected");
  assert.equal(error.code, expectedCode);
  assert.equal(error.effect, "no_effect");
}

function position(reply, streamId) {
  assert.equal(reply.streamId, streamId);
  for (const field of [
    "ackedSequence",
    "nextSequence",
    "droppedBeforeSequence",
    "droppedCount",
  ])
    assert.ok(Number.isSafeInteger(reply[field]) && reply[field] >= 0);
  assert.ok(reply.ackedSequence <= reply.nextSequence);
  assert.ok(reply.droppedBeforeSequence <= reply.nextSequence);
  assert.equal(reply.durable, true);
  return reply;
}

function activeLease(reply, streamId, claimId) {
  position(reply, streamId);
  assert.equal(reply.active, true);
  assert.equal(reply.claimId, claimId);
  assert.ok(uuid(reply.leaseId));
  assert.equal(reply.leaseTimeoutMs, 60_000);
  assert.ok(
    Number.isSafeInteger(reply.remainingMs) &&
      reply.remainingMs >= 0 &&
      reply.remainingMs <= reply.leaseTimeoutMs,
  );
  return reply;
}

function batch(reply, streamId) {
  position(reply, streamId);
  assert.ok(Array.isArray(reply.events));
  assert.equal(reply.capacity, 256);
  assert.ok(reply.events.length <= reply.capacity);
  let previous = 0;
  for (const event of reply.events) {
    assert.ok(
      Number.isSafeInteger(event.sequence) && event.sequence > previous,
    );
    assert.ok(event.sequence <= reply.nextSequence);
    assert.ok(uuid(event.eventId));
    assert.equal(typeof event.type, "string");
    assert.ok(event.payload && typeof event.payload === "object");
    previous = event.sequence;
  }
  return reply;
}

async function claim(token, streamId, claimId, name) {
  const reply = activeLease(
    await call("events/lease/claim", { streamId, claimId }, token, name, true),
    streamId,
    claimId,
  );
  createdLeaseCount++;
  return reply;
}

async function release(token, lease, name) {
  const reply = await call(
    "events/lease/release",
    { streamId: lease.streamId, leaseId: lease.leaseId },
    token,
    name,
    true,
  );
  assert.equal(reply.released, true);
  assert.equal(reply.streamId, lease.streamId);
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
  assert.ok(!forwardsBefore.some((line) => line.split(/\s+/)[1] === local));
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
  assert.ok(ownedMapping(await forwards()));
  transport = new CompanionTransport(port);
  adbSession = await adb.connect(
    { deviceId: selected.id },
    context("adb-helper"),
  );
  checks.push("owned-no-rebind-forward");

  const tokenA = await pairOwnSession("pair-session-a-once");
  const tokenB = await pairOwnSession("pair-session-b-once");
  const deviceA = await call("device", {}, tokenA, "device-a-identity");
  const deviceB = await call("device", {}, tokenB, "device-b-identity");
  assert.ok(uuid(deviceA.installationId) && uuid(deviceA.eventStreamId));
  assert.ok(deviceA.capabilities?.includes("events.lease"));
  installationIdentityStable =
    deviceA.installationId === deviceB.installationId;
  streamIdentityStable = deviceA.eventStreamId === deviceB.eventStreamId;
  assert.ok(installationIdentityStable && streamIdentityStable);
  const streamId = deviceA.eventStreamId;
  checks.push("two-paired-sessions-share-stable-installation-and-stream");

  const firstClaim = randomUUID();
  const first = await claim(tokenA, streamId, firstClaim, "claim-first-lease");
  const replay = activeLease(
    await call(
      "events/lease/claim",
      { streamId, claimId: firstClaim },
      tokenA,
      "retry-exact-claim-without-renew",
      true,
    ),
    streamId,
    firstClaim,
  );
  assert.equal(replay.leaseId, first.leaseId);
  assert.ok(replay.remainingMs <= first.remainingMs);
  const acknowledgedPrefix = first.ackedSequence;
  checks.push("exact-claim-retry-preserves-nonce-without-renewal");

  await rejected(
    () =>
      call(
        "events/ack",
        { sequence: acknowledgedPrefix },
        tokenA,
        "reject-owner-ack-without-nonce",
        true,
      ),
    "MOBILE_EVENT_SOURCE_BUSY",
  );
  batch(
    await call(
      "events",
      { sinceSequence: acknowledgedPrefix },
      tokenB,
      "other-session-read-only-poll",
    ),
    streamId,
  );
  await rejected(
    () =>
      call(
        "events/ack",
        { sequence: acknowledgedPrefix },
        tokenB,
        "reject-other-session-ordinary-ack",
        true,
      ),
    "MOBILE_EVENT_SOURCE_BUSY",
  );
  for (const route of [
    "events/ack",
    "events/lease/renew",
    "events/lease/release",
  ]) {
    await rejected(
      () =>
        call(
          route,
          {
            streamId,
            leaseId: first.leaseId,
            ...(route === "events/ack" ? { sequence: acknowledgedPrefix } : {}),
          },
          tokenB,
          "reject-other-session-holder-nonce",
          true,
        ),
      "MOBILE_EVENT_SOURCE_BUSY",
    );
  }
  for (const route of ["events/lease/renew", "events/lease/release"]) {
    await rejected(
      () =>
        call(
          route,
          { streamId, leaseId: randomUUID() },
          tokenA,
          "reject-owner-forged-nonce",
          true,
        ),
      "MOBILE_EVENT_SOURCE_BUSY",
    );
  }
  checks.push(
    "same-session-ordinary-ack-rejected",
    "other-session-poll-readable-ack-and-lease-control-denied",
    "forged-nonce-renew-and-release-rejected",
  );
  const holderAcknowledgement = await call(
    "events/ack",
    { streamId, leaseId: first.leaseId, sequence: acknowledgedPrefix },
    tokenA,
    "valid-holder-acknowledges-only-existing-prefix",
    true,
  );
  assert.equal(holderAcknowledgement.streamId, streamId);
  assert.equal(holderAcknowledgement.ackedSequence, acknowledgedPrefix);
  checks.push("valid-holder-nonce-allows-ack-without-advancing-prefix");

  await release(tokenA, first, "release-first-lease");
  const secondClaim = randomUUID();
  const second = await claim(
    tokenA,
    streamId,
    secondClaim,
    "claim-second-lease",
  );
  assert.notEqual(second.leaseId, first.leaseId);
  for (const route of [
    "events/ack",
    "events/lease/renew",
    "events/lease/release",
  ]) {
    await rejected(
      () =>
        call(
          route,
          {
            streamId,
            leaseId: first.leaseId,
            ...(route === "events/ack" ? { sequence: acknowledgedPrefix } : {}),
          },
          tokenA,
          "reject-stale-nonce-after-new-claim",
          true,
        ),
      "MOBILE_EVENT_SOURCE_BUSY",
    );
  }
  const secondVerified = activeLease(
    await call(
      "events/lease/renew",
      { streamId, leaseId: second.leaseId },
      tokenA,
      "verify-current-lease-survives-stale-requests",
      true,
    ),
    streamId,
    secondClaim,
  );
  assert.equal(secondVerified.leaseId, second.leaseId);
  assert.equal(secondVerified.ackedSequence, acknowledgedPrefix);
  await release(tokenA, second, "release-second-lease");
  checks.push(
    "new-claim-uses-new-nonce",
    "stale-ack-renew-release-do-not-affect-current-lease",
  );

  const cancelledClaim = randomUUID();
  const cancelled = await call(
    "events/lease/claim",
    {
      streamId,
      claimId: cancelledClaim,
      lookupOnly: true,
      cancelIfAbsent: true,
    },
    tokenA,
    "cancel-absent-claim-before-late-arrival",
    true,
  );
  assert.equal(cancelled.active, false);
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.streamId, streamId);
  await rejected(
    () =>
      call(
        "events/lease/claim",
        { streamId, claimId: cancelledClaim },
        tokenA,
        "reject-late-cancelled-claim",
        true,
      ),
    "MOBILE_EVENT_LEASE_EXPIRED",
  );
  checks.push("absent-claim-cancellation-fences-late-normal-claim");

  const lookupClaim = randomUUID();
  const absent = await call(
    "events/lease/claim",
    { streamId, claimId: lookupClaim, lookupOnly: true },
    tokenA,
    "observe-absent-claim-without-cancellation",
  );
  assert.equal(absent.active, false);
  assert.equal(absent.cancelled, false);
  const third = await claim(
    tokenA,
    streamId,
    lookupClaim,
    "claim-after-read-only-lookup",
  );
  const found = activeLease(
    await call(
      "events/lease/claim",
      {
        streamId,
        claimId: lookupClaim,
        lookupOnly: true,
        cancelIfAbsent: true,
      },
      tokenA,
      "lookup-claim-that-already-created-lease",
      true,
    ),
    streamId,
    lookupClaim,
  );
  assert.equal(found.leaseId, third.leaseId);
  assert.ok(found.remainingMs <= third.remainingMs);
  await release(tokenA, found, "release-looked-up-active-claim");
  checks.push(
    "read-only-lookup-does-not-fence-new-claim",
    "active-claim-lookup-recovers-original-nonce-for-release",
  );

  const closing = await claim(
    tokenA,
    streamId,
    randomUUID(),
    "claim-before-session-close",
  );
  await closeSession(tokenA, "close-holder-session");
  await rejected(
    () =>
      call(
        "events/ack",
        { streamId, leaseId: closing.leaseId, sequence: acknowledgedPrefix },
        tokenA,
        "reject-closed-session-lease-ack",
        true,
      ),
    "MOBILE_COMPANION_PAIRING_REQUIRED",
  );
  const recoveredClaim = randomUUID();
  const recovered = await claim(
    tokenB,
    streamId,
    recoveredClaim,
    "other-session-claims-after-holder-close",
  );
  const finalBatch = batch(
    await call(
      "events",
      {
        streamId,
        leaseId: recovered.leaseId,
        sinceSequence: acknowledgedPrefix,
      },
      tokenB,
      "valid-holder-poll-after-session-close",
    ),
    streamId,
  );
  assert.equal(finalBatch.ackedSequence, acknowledgedPrefix);
  checks.push(
    "session-close-releases-lease",
    "closed-session-cannot-use-old-lease",
    "valid-holder-poll-preserves-original-ack-prefix",
  );

  if (revokeRequested) {
    const beforeRevoke = await call(
      "device",
      {},
      tokenB,
      "verify-only-owned-open-sessions-before-revoke",
    );
    const ownedOpenCount = [...sessions.values()].filter(
      (state) => state === "open",
    ).length;
    assert.equal(
      beforeRevoke.sessionCount,
      ownedOpenCount,
      "Revoke-all requires every current session to belong to this test",
    );
    await tapOwnButton("断开全部连接", "revoke-through-own-companion-ui");
    await rejected(
      () => call("device", {}, tokenB, "revoked-session-device-rejected"),
      "MOBILE_COMPANION_PAIRING_REQUIRED",
    );
    sessions.set(tokenB, "closed");
    const tokenC = await pairOwnSession("pair-after-explicit-ui-revoke");
    const afterRevoke = await call(
      "device",
      {},
      tokenC,
      "identity-after-explicit-ui-revoke",
    );
    assert.equal(afterRevoke.installationId, deviceA.installationId);
    assert.equal(afterRevoke.eventStreamId, streamId);
    const afterRevokeLease = await claim(
      tokenC,
      streamId,
      randomUUID(),
      "claim-after-explicit-ui-revoke",
    );
    await release(tokenC, afterRevokeLease, "release-after-explicit-ui-revoke");
    await closeSession(tokenC, "close-repaired-session");
    revokeVerified = true;
    checks.push(
      "explicit-own-ui-revoke-releases-lease-and-fences-old-session",
      "re-pair-after-revoke-preserves-installation-and-stream",
    );
  } else {
    await release(tokenB, recovered, "release-final-lease");
  }
} catch (error) {
  failure = error;
  failureOperation = operation;
} finally {
  // Close 幂等且仅使用本次已确认凭据。未知 pair 不重放，不声称已关闭。
  for (const [token, state] of sessions) {
    if (state === "closed") continue;
    try {
      await closeSession(token, "cleanup-known-session-and-owned-leases");
    } catch (error) {
      cleanupFailures.push({
        code: code(error),
        effect: effect(error),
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
        code: code(error),
        effect: effect(error),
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
        code: code(error),
        effect: effect(error),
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
        code: code(error),
        effect: effect(error),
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
  [...sessions.values()].every((state) => state === "closed");
const passed =
  !failure &&
  cleanupFailures.length === 0 &&
  nativeClosureConfirmed &&
  forwardBaselineRestored &&
  !forwardAllocationUnknown &&
  (!revokeRequested || revokeVerified);
const report = {
  acceptance: "native-event-stream-exclusive-ack-lease",
  protocol: companionProtocol,
  platform: selected?.platform,
  installationIdentityStable,
  streamIdentityStable,
  createdLeaseCount,
  journalNewEventsAcknowledged: false,
  revoke: { requested: revokeRequested, verified: revokeVerified },
  pairAttempts,
  confirmedCreatedSessionCount: sessions.size,
  unknownPairResults,
  nativeClosureConfirmed,
  cleanup: {
    forwardBaselineRestored,
    forwardAllocationUnknown,
    failures: cleanupFailures,
  },
  checks,
  ...(failure
    ? {
        failure: {
          code: code(failure),
          effect: effect(failure),
          operation: failureOperation,
        },
      }
    : {}),
  passed,
};
sessions.clear();
console[passed ? "log" : "error"](JSON.stringify(report));
if (!passed)
  throw new Error(
    "Companion event lease acceptance failed; inspect the sanitized main and cleanup evidence above",
  );
