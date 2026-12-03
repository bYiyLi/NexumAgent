import test from "node:test";
import assert from "node:assert/strict";
import { AndroidEventPump } from "../dist/extension/event-source.js";

// Node ordering contract doubles only; actual Native/SQLite/Goal acceptance is separate.
const identity = {
  installationId: "10000000-0000-4000-8000-000000000001",
  streamId: "20000000-0000-4000-8000-000000000001",
};
const leaseId = "30000000-0000-4000-8000-000000000001";
const record = (sequence) => ({
  eventId: `40000000-0000-4000-8000-${String(sequence).padStart(12, "0")}`,
  sequence,
  type: "user.present",
  occurredAt: sequence,
  payload: {},
});
const position = (nextSequence, ackedSequence = 0) => ({
  streamId: identity.streamId,
  nextSequence,
  ackedSequence,
  droppedBeforeSequence: 0,
  droppedCount: 0,
  droppedReason: "upstream_unavailable",
  durable: true,
  retentionMs: 86400000,
  capacity: 256,
});

async function bounded(promise, timeoutMs = 5000) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Checkpoint ordering contract timed out")),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

test("unknown renewed checkpoint is retried before pending publication even when no new renewal is due", async (t) => {
  let clock = 0,
    coreProduced = 0,
    coreAccepted = 0,
    nativeAck = 0;
  let lease,
    polls = 0,
    renewals = 0,
    checkpointThreeAttempts = 0;
  const log = [],
    completed = Promise.withResolvers();
  const controller = new AbortController();
  const authorize = (context, access) =>
    context?.authorize?.({ type: "connection", value: "adb:contract", access });
  const session = {
    device: {
      id: "adb:contract",
      driverId: "android-companion",
      platform: "android",
    },
    generation: 1,
    closed: new Promise(() => {}),
    eventSourceClosed: false,
    async claimEventLease(input, context) {
      authorize(context, "write");
      if (input.lookupOnly)
        return (
          lease ?? {
            active: false,
            streamId: identity.streamId,
            cancelled: input.cancelIfAbsent === true,
          }
        );
      lease = {
        ...position(2),
        active: true,
        leaseId,
        claimId: input.claimId,
        leaseTimeoutMs: 60000,
        remainingMs: 60000,
      };
      return lease;
    },
    async pollEventLease(input, context) {
      authorize(context, "read");
      polls++;
      log.push(["native-poll", input.sinceSequence]);
      const nextSequence = polls === 1 ? 2 : 3;
      return {
        ...position(nextSequence, nativeAck),
        events: Array.from({ length: nextSequence }, (_, i) =>
          record(i + 1),
        ).filter((entry) => entry.sequence > input.sinceSequence),
      };
    },
    async renewEventLease(input, context) {
      authorize(context, "write");
      assert.equal(input.leaseId, leaseId);
      renewals++;
      log.push(["native-renew", clock]);
      lease = { ...lease, ...position(3, nativeAck), remainingMs: 60000 };
      return lease;
    },
    async acknowledgeEventLease(input, context) {
      authorize(context, "write");
      assert.equal(
        coreProduced,
        3,
        "No ACK may use the unconfirmed observed watermark",
      );
      assert.ok(coreAccepted >= input.sequence);
      log.push(["native-ack", input.sequence]);
      nativeAck = input.sequence;
      if (nativeAck === 3) completed.resolve();
      return { streamId: identity.streamId, ackedSequence: nativeAck };
    },
    async releaseEventLease(input) {
      assert.equal(input.leaseId, leaseId);
      log.push(["native-release"]);
      lease = undefined;
      return { streamId: identity.streamId, released: true };
    },
  };
  const publisher = {
    sourceId: "source-checkpoint-contract",
    acceptedThroughSequence: 0,
    authorize(target) {
      log.push(["authorize", target.access]);
    },
    async checkpoint(input) {
      log.push(["checkpoint", input.producedThroughSequence]);
      if (
        input.producedThroughSequence === 3 &&
        ++checkpointThreeAttempts === 1
      ) {
        assert.equal(coreProduced, 2);
        assert.equal(coreAccepted, 1);
        throw Object.assign(
          new Error("Uncommitted checkpoint response is unknown"),
          { code: "UNKNOWN_RESULT" },
        );
      }
      if (input.producedThroughSequence === 3) {
        assert.equal(
          polls,
          1,
          "Pending checkpoint must settle before polling another batch",
        );
        assert.equal(
          renewals,
          1,
          "Retry must confirm checkpoint even though a new renewal is not yet due",
        );
      }
      coreProduced = input.producedThroughSequence;
      log.push(["checkpoint-committed", coreProduced]);
    },
    async publish(input) {
      log.push(["publish", input.sequence]);
      if (input.sequence >= 2)
        assert.equal(
          coreProduced,
          3,
          "Observed produced=3 must be confirmed before pending event 2",
        );
      coreAccepted = input.sequence;
      if (input.sequence === 1) clock = 25000;
      return {
        receiptId: `receipt-${input.sequence}`,
        status: "accepted",
        acceptedThroughSequence: coreAccepted,
      };
    },
    async reportGap() {
      throw new Error("This fixture has no missing prefix");
    },
  };
  const pump = new AndroidEventPump(session, identity, () => clock);
  pump.bind(publisher, controller.signal, () => {});
  t.after(() => pump.dispose());
  await pump.start();
  await bounded(completed.promise);
  assert.equal(checkpointThreeAttempts, 2);
  assert.equal(renewals, 1);
  assert.equal(coreAccepted, 3);
  assert.equal(nativeAck, 3);
  const committedThree = log.findIndex(
    ([name, value]) => name === "checkpoint-committed" && value === 3,
  );
  const publishedTwo = log.findIndex(
    ([name, value]) => name === "publish" && value === 2,
  );
  const acknowledged = log.findIndex(([name]) => name === "native-ack");
  assert.ok(
    committedThree >= 0 &&
      publishedTwo > committedThree &&
      acknowledged > committedThree,
  );
  await pump.dispose();
  await pump.closed;
  assert.equal(log.filter(([name]) => name === "native-release").length, 1);
});
