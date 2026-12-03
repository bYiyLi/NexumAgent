import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import {
  AndroidEventPump,
  androidEventTypes,
  companionEventSession,
} from "../dist/extension/event-source.js";
import { createAndroidExtension } from "../dist/extension/index.js";

// Contract doubles exercise Node ordering and lifecycle; Native/SQLite acceptance is separate.
const identity = {
  installationId: "11111111-1111-4111-8111-111111111111",
  streamId: "22222222-2222-4222-8222-222222222222",
};
const sourceId = "event-source-one";
const event = (sequence, type = "user.present") => ({
  sequence,
  type,
  eventId: `event-${sequence}`,
  occurredAt: 1000 + sequence,
  payload: {},
});
function position(overrides = {}) {
  return {
    streamId: identity.streamId,
    nextSequence: 0,
    ackedSequence: 0,
    droppedBeforeSequence: 0,
    droppedCount: 0,
    droppedReason: "upstream_unavailable",
    durable: true,
    retentionMs: 86400000,
    capacity: 256,
    ...overrides,
  };
}
function harness(t, options = {}) {
  const log = [];
  const closed = Promise.withResolvers();
  const polled = Promise.withResolvers();
  let nativeAck = options.ackedSequence ?? 0;
  let accepted = options.accepted ?? 0;
  let lease;
  let claimId;
  let publisherDenied = false;
  let lookupFailure = options.lookupFailure;
  let observedPosition = position(options.position);
  const authorize = (context, access) =>
    context?.authorize?.({ type: "connection", value: "adb:dynamic", access });
  const session = {
    device: {
      id: "adb:dynamic",
      platform: "android",
      driverId: "android-companion",
    },
    generation: 1,
    closed: closed.promise,
    eventSourceClosed: false,
    async start() {},
    async close() {
      session.eventSourceClosed = true;
      lease = undefined;
      closed.resolve();
    },
    async eventSourceIdentity(context) {
      authorize(context, "read");
      return identity;
    },
    eventSourceTargets() {
      return [
        { type: "connection", value: "adb:dynamic", access: "read" },
        { type: "connection", value: "adb:dynamic", access: "write" },
      ];
    },
    async claimEventLease(input, context) {
      authorize(context, "write");
      if (input.lookupOnly) {
        log.push(["lookup", input.cancelIfAbsent]);
        if (lookupFailure) throw lookupFailure;
        return (
          lease ?? {
            active: false,
            streamId: identity.streamId,
            cancelled: input.cancelIfAbsent === true,
          }
        );
      }
      log.push(["claim"]);
      claimId = input.claimId;
      lease = {
        ...position(options.position),
        active: true,
        leaseId: "private-lease",
        claimId,
        leaseTimeoutMs: 60000,
        remainingMs: options.claimRemainingMs ?? 60000,
        ackedSequence: nativeAck,
      };
      options.onClaim?.();
      if (options.claimError) throw options.claimError;
      return lease;
    },
    async pollEventLease(input, context) {
      context.signal?.throwIfAborted();
      authorize(context, "read");
      log.push(["poll", input.sinceSequence]);
      polled.resolve();
      const batch = options.poll
        ? await options.poll(input, context)
        : {
            ...position(options.position),
            ackedSequence: nativeAck,
            events: (options.events ?? []).filter(
              (item) => item.sequence > input.sinceSequence,
            ),
          };
      observedPosition = batch;
      return batch;
    },
    async acknowledgeEventLease(input, context) {
      context.signal?.throwIfAborted();
      authorize(context, "write");
      log.push(["native-ack", input.sequence]);
      await options.beforeAck?.(input);
      nativeAck = input.sequence;
      await options.afterAck?.(input);
      return { streamId: identity.streamId, ackedSequence: nativeAck };
    },
    async renewEventLease(input, context) {
      context.signal?.throwIfAborted();
      authorize(context, "write");
      log.push(["renew"]);
      if (options.renew) return options.renew(input, context, lease);
      lease = {
        ...lease,
        ...observedPosition,
        ackedSequence: nativeAck,
        remainingMs: 60000,
      };
      return lease;
    },
    async releaseEventLease(input, context) {
      authorize(context, "write");
      log.push(["release"]);
      assert.equal(input.leaseId, lease?.leaseId);
      lease = undefined;
      return { streamId: identity.streamId, released: true };
    },
  };
  const publisher = {
    sourceId,
    acceptedThroughSequence: accepted,
    authorize(target) {
      log.push(["publisher-authorize", target.access]);
      if (publisherDenied)
        throw Object.assign(new Error("revoked"), {
          code: "permission_denied",
        });
    },
    async publish(input) {
      log.push(["publish", structuredClone(input)]);
      if (options.publish) return options.publish(input);
      accepted = input.sequence;
      return {
        receiptId: `receipt-${accepted}`,
        status: "accepted",
        acceptedThroughSequence: accepted,
      };
    },
    async reportGap(input) {
      log.push(["gap", structuredClone(input)]);
      if (options.reportGap) return options.reportGap(input);
      accepted = input.toSequence;
      return {
        receiptId: `gap-${accepted}`,
        status: "accepted",
        acceptedThroughSequence: accepted,
      };
    },
    async checkpoint(input) {
      log.push(["checkpoint", input.producedThroughSequence]);
      await options.checkpoint?.(input);
    },
  };
  const pump = new AndroidEventPump(session, identity, options.now);
  const lifecycle = new AbortController();
  pump.bind(publisher, lifecycle.signal, (details) =>
    log.push(["report", details.state]),
  );
  t.after(async () => {
    options.cleanup?.();
    await pump.dispose();
  });
  return {
    log,
    pump,
    session,
    publisher,
    polled,
    lifecycle,
    denyPublisher: () => {
      publisherDenied = true;
    },
    allowPublisher: () => {
      publisherDenied = false;
    },
    setLookupFailure: (error) => {
      lookupFailure = error;
    },
  };
}

async function eventually(check, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() >= deadline)
      throw new Error("the expected event source state was not observed");
    await delay(1);
  }
}

test("event catalog declares all current Native metadata without text bodies", () => {
  assert.equal(Object.keys(androidEventTypes).length, 19);
  assert.ok(
    Object.values(androidEventTypes).every(
      (definition) => definition.schemaDialect === "draft7",
    ),
  );
  const notification = androidEventTypes["notification.posted"].inputSchema;
  assert.deepEqual(Object.keys(notification.properties).sort(), [
    "notificationId",
    "notificationKeyHash",
    "ongoing",
    "packageName",
  ]);
  assert.equal(notification.additionalProperties, false);
});

test("Native ACK follows durable gap/event acceptance and actual release confirms closed", async (t) => {
  const h = harness(t, {
    position: {
      nextSequence: 5,
      ackedSequence: 2,
      droppedBeforeSequence: 4,
      droppedCount: 2,
      droppedReason: "upstream_overflow",
    },
    ackedSequence: 2,
    events: [event(5)],
  });
  await h.pump.start();
  await eventually(() =>
    h.log.some(([kind, sequence]) => kind === "native-ack" && sequence === 5),
  );
  const commits = h.log.filter(([kind]) =>
    ["gap", "publish", "native-ack", "checkpoint"].includes(kind),
  );
  assert.deepEqual(
    commits.map(([kind, value]) => [
      kind,
      typeof value === "object" ? (value.sequence ?? value.toSequence) : value,
    ]),
    [
      ["checkpoint", 5],
      ["gap", 2],
      ["gap", 4],
      ["native-ack", 4],
      ["publish", 5],
      ["native-ack", 5],
    ],
  );
  assert.equal(h.pump.status().state, "active");
  await h.pump.dispose();
  await h.pump.closed;
  assert.deepEqual(
    h.log.filter(([kind]) => ["lookup", "release"].includes(kind)),
    [["lookup", true], ["release"]],
  );
  assert.equal(h.pump.status().state, "closed");
});

test("new registration's durable checkpoint restores a Native ACK gap", async (t) => {
  const h = harness(t, {
    accepted: 7,
    position: { nextSequence: 7 },
    ackedSequence: 2,
  });
  await h.pump.start();
  await eventually(() =>
    h.log.some(([kind, sequence]) => kind === "native-ack" && sequence === 7),
  );
  assert.deepEqual(
    h.log.filter(([kind]) => kind === "native-ack"),
    [["native-ack", 7]],
  );
  assert.equal(
    h.log.some(([kind]) => kind === "publish"),
    false,
  );
  await h.pump.dispose();
});

test("unknown Native ACK without a commit is retried only after observing the old watermark", async (t) => {
  let attempts = 0;
  const h = harness(t, {
    accepted: 7,
    ackedSequence: 2,
    position: { nextSequence: 7 },
    async beforeAck() {
      if (attempts++ === 0)
        throw Object.assign(new Error("ACK response unknown before commit"), {
          code: "UNKNOWN_RESULT",
        });
    },
  });
  await h.pump.start();
  await eventually(
    () =>
      h.log.filter(([kind]) => kind === "native-ack").length === 2 &&
      h.pump.status().state === "active",
  );
  assert.deepEqual(
    h.log.filter(([kind]) => kind === "native-ack"),
    [
      ["native-ack", 7],
      ["native-ack", 7],
    ],
  );
  const calls = h.log.map(([kind]) => kind);
  const first = calls.indexOf("native-ack"),
    retry = calls.lastIndexOf("native-ack");
  assert.ok(calls.slice(first + 1, retry).includes("poll"));
});

test("unknown Native ACK that committed is confirmed by poll without a duplicate dispatch", async (t) => {
  let attempts = 0;
  const h = harness(t, {
    accepted: 7,
    ackedSequence: 2,
    position: { nextSequence: 7 },
    async afterAck() {
      if (attempts++ === 0)
        throw Object.assign(new Error("ACK response lost after commit"), {
          code: "UNKNOWN_RESULT",
        });
    },
  });
  await h.pump.start();
  await eventually(
    () =>
      h.log.filter(([kind]) => kind === "poll").length >= 2 &&
      h.pump.status().state === "active",
  );
  assert.deepEqual(
    h.log.filter(([kind]) => kind === "native-ack"),
    [["native-ack", 7]],
  );
});

test("stop waits for an in-flight Core acceptance and never ACKs after cancellation", async (t) => {
  const publishing = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const h = harness(t, {
    position: { nextSequence: 1 },
    events: [event(1)],
    cleanup: () => publishing.resolve(),
    async publish() {
      entered.resolve();
      await publishing.promise;
      return {
        receiptId: "receipt-one",
        status: "accepted",
        acceptedThroughSequence: 1,
      };
    },
  });
  const start = h.pump.start();
  await start;
  await entered.promise;
  const stopping = h.pump.dispose();
  let closed = false;
  void h.pump.closed.then(() => {
    closed = true;
  });
  await Promise.resolve();
  assert.equal(closed, false);
  assert.equal(
    h.log.some(([kind]) => kind === "native-ack" || kind === "release"),
    false,
  );
  publishing.resolve();
  await start;
  await stopping;
  assert.equal(
    h.log.some(([kind]) => kind === "native-ack"),
    false,
  );
  assert.equal(closed, true);
});

test("an unknown Core publish never acknowledges the Native journal", async (t) => {
  const h = harness(t, {
    position: { nextSequence: 1 },
    events: [event(1)],
    async publish() {
      throw Object.assign(new Error("response lost after commit"), {
        code: "UNKNOWN_RESULT",
      });
    },
  });
  await h.pump.start();
  await eventually(() => ["paused", "closed"].includes(h.pump.status().state));
  assert.equal(
    h.log.some(([kind]) => kind === "native-ack"),
    false,
  );
  await h.pump.dispose();
});

test("a higher Core receipt waterline does not skip unverified Native items", async (t) => {
  let publishes = 0;
  const h = harness(t, {
    position: { nextSequence: 2 },
    events: [event(1), event(2)],
    async publish(input) {
      publishes++;
      if (input.sequence === 2)
        throw Object.assign(new Error("second item conflicts"), {
          code: "event_identity_conflict",
        });
      return {
        receiptId: "receipt-one",
        status: "duplicate",
        acceptedThroughSequence: 2,
      };
    },
  });
  await h.pump.start();
  await within(h.pump.closed);
  assert.equal(publishes, 2);
  assert.equal(h.pump.status().acceptedThroughSequence, 1);
  assert.equal(
    h.log.some(([kind]) => kind === "native-ack"),
    false,
  );
  await h.pump.dispose();
});

test("slow durable imports renew the same lease in segments using the current publisher grant", async (t) => {
  let clock = 0;
  const events = Array.from({ length: 14 }, (_, index) => event(index + 1));
  const h = harness(t, {
    now: () => clock,
    position: { nextSequence: 14 },
    events,
    async publish(input) {
      clock += 5000;
      return {
        receiptId: `receipt-${input.sequence}`,
        status: "accepted",
        acceptedThroughSequence: input.sequence,
      };
    },
  });
  await h.pump.start();
  try {
    await eventually(() =>
      h.log.some(
        ([kind, sequence]) => kind === "native-ack" && sequence === 14,
      ),
    );
    assert.equal(clock, 70000);
    assert.ok(
      h.log.findIndex(([kind]) => kind === "checkpoint") <
        h.log.findIndex(([kind]) => kind === "publish"),
    );
    assert.equal(h.log.filter(([kind]) => kind === "renew").length, 3);
    for (const [index, [kind]] of h.log.entries()) {
      if (kind === "renew")
        assert.deepEqual(h.log[index - 1], ["publisher-authorize", "write"]);
    }
    assert.deepEqual(
      h.log.filter(([kind]) => kind === "native-ack"),
      [["native-ack", 14]],
    );
    assert.equal(h.pump.status().state, "active");
  } finally {
    await h.pump.dispose();
  }
});

test("a Companion without renewal support is rejected before creating a source", async (t) => {
  const h = harness(t);
  delete h.session.renewEventLease;
  assert.throws(() => companionEventSession(h.session), {
    code: "MOBILE_CAPABILITY_UNAVAILABLE",
  });
  assert.equal(
    h.log.some(([kind]) => kind === "claim"),
    false,
  );
  await h.pump.dispose();
});

test("claim remaining time uses request start rather than response arrival", async (t) => {
  let clock = 0;
  const h = harness(t, {
    now: () => clock,
    claimRemainingMs: 35000,
    onClaim() {
      clock = 10000;
    },
  });
  await h.pump.start();
  try {
    await eventually(() => h.log.some(([kind]) => kind === "poll"));
    const renew = h.log.findIndex(([kind]) => kind === "renew");
    const poll = h.log.findIndex(([kind]) => kind === "poll");
    assert.ok(renew >= 0 && renew < poll);
    assert.equal(h.log.filter(([kind]) => kind === "renew").length, 1);
  } finally {
    await h.pump.dispose();
  }
});

test("revoked current authorization prevents renewal and all later Native ACKs", async (t) => {
  let clock = 0;
  let h;
  h = harness(t, {
    now: () => clock,
    position: { nextSequence: 1 },
    events: [event(1)],
    async publish(input) {
      clock = 25000;
      h.denyPublisher();
      return {
        receiptId: "receipt-one",
        status: "accepted",
        acceptedThroughSequence: input.sequence,
      };
    },
  });
  await h.pump.start();
  await within(h.pump.closed);
  assert.equal(
    h.log.some(([kind]) => kind === "renew" || kind === "native-ack"),
    false,
  );
  await h.pump.dispose();
  assert.equal(h.log.filter(([kind]) => kind === "release").length, 1);
});

for (const code of ["MOBILE_OPERATION_TIMEOUT", "MOBILE_EVENT_LEASE_EXPIRED"]) {
  test(`unconfirmed renewal (${code}) never authorizes a Native ACK`, async (t) => {
    let clock = 0;
    const h = harness(t, {
      now: () => clock,
      position: { nextSequence: 1 },
      events: [event(1)],
      async publish(input) {
        clock = code === "MOBILE_EVENT_LEASE_EXPIRED" ? 70000 : 25000;
        return {
          receiptId: "receipt-one",
          status: "accepted",
          acceptedThroughSequence: input.sequence,
        };
      },
      async renew() {
        throw Object.assign(new Error("renewal was not confirmed"), { code });
      },
    });
    await h.pump.start();
    await eventually(() =>
      ["paused", "closed"].includes(h.pump.status().state),
    );
    assert.ok(h.log.filter(([kind]) => kind === "renew").length >= 1);
    assert.equal(
      h.log.some(([kind]) => kind === "native-ack"),
      false,
    );
    await h.pump.dispose();
    await h.pump.closed;
  });
}

test("a renewal's newer observed watermark keeps the Core checkpoint ahead of an older held batch", async (t) => {
  let clock = 0;
  const h = harness(t, {
    now: () => clock,
    position: { nextSequence: 1 },
    events: [event(1)],
    async publish(input) {
      clock = 25000;
      return {
        receiptId: "receipt-one",
        status: "accepted",
        acceptedThroughSequence: input.sequence,
      };
    },
    async renew(_input, _context, lease) {
      return { ...lease, nextSequence: 2, remainingMs: 60000 };
    },
  });
  await h.pump.start();
  try {
    await eventually(() =>
      h.log.some(([kind, sequence]) => kind === "native-ack" && sequence === 1),
    );
    assert.equal(h.pump.status().acceptedThroughSequence, 1);
    assert.equal(h.pump.status().producedThroughSequence, 2);
    assert.deepEqual(h.log.filter(([kind]) => kind === "checkpoint").at(-1), [
      "checkpoint",
      2,
    ]);
    assert.deepEqual(
      h.log.filter(([kind]) => kind === "native-ack"),
      [["native-ack", 1]],
    );
  } finally {
    await h.pump.dispose();
  }
});

test("a renewal cannot silently replace the current lease nonce", async (t) => {
  let clock = 0;
  const h = harness(t, {
    now: () => clock,
    position: { nextSequence: 1 },
    events: [event(1)],
    async publish(input) {
      clock = 25000;
      return {
        receiptId: "receipt-one",
        status: "accepted",
        acceptedThroughSequence: input.sequence,
      };
    },
    async renew(_input, _context, lease) {
      return {
        ...lease,
        leaseId: "replaced-private-lease",
        remainingMs: 60000,
      };
    },
  });
  await h.pump.start();
  await within(h.pump.closed);
  assert.equal(
    h.log.some(([kind]) => kind === "native-ack"),
    false,
  );
  await h.pump.dispose();
});

test("unknown claim cleanup requires a cancellation fence and remains retryable when unknown", async (t) => {
  const h = harness(t, {
    claimError: Object.assign(new Error("claim reply lost"), {
      code: "MOBILE_OPERATION_TIMEOUT",
    }),
    lookupFailure: Object.assign(new Error("lookup reply lost"), {
      code: "MOBILE_OPERATION_TIMEOUT",
    }),
  });
  await assert.rejects(h.pump.start());
  await assert.rejects(h.pump.dispose(), {
    code: "MOBILE_CLOSE_FAILED",
    effect: "unknown",
  });
  let closed = false;
  void h.pump.closed.then(() => {
    closed = true;
  });
  await Promise.resolve();
  assert.equal(closed, false);
  h.setLookupFailure(undefined);
  await h.pump.dispose();
  await h.pump.closed;
  assert.equal(closed, true);
  assert.equal(h.log.filter(([kind]) => kind === "release").length, 1);
});

test("startup rejects a same-stream rewind before checkpoint or readiness", async (t) => {
  const h = harness(t, { accepted: 5, position: { nextSequence: 4 } });
  await assert.rejects(h.pump.start(), { code: "MOBILE_PROTOCOL_ERROR" });
  assert.equal(
    h.log.some(([kind]) =>
      ["checkpoint", "poll", "publish", "native-ack"].includes(kind),
    ),
    false,
  );
  await h.pump.dispose();
  await h.pump.closed;
  assert.equal(h.log.filter(([kind]) => kind === "release").length, 1);
});

test("business authorization revocation does not block capability cleanup", async (t) => {
  const h = harness(t);
  await h.pump.start();
  h.denyPublisher();
  await h.pump.dispose();
  await h.pump.closed;
  assert.equal(h.log.at(-2)[0], "release");
  assert.equal(h.pump.status().state, "closed");
});

test("unknown gap acceptance retries its original range before observing a newer Native floor", async (t) => {
  const thirdGap = Promise.withResolvers();
  let polls = 0;
  let gaps = 0;
  const h = harness(t, {
    async poll() {
      const floor = polls++ === 0 ? 0 : polls === 2 ? 2 : 3;
      return {
        ...position({
          nextSequence: floor,
          droppedBeforeSequence: floor,
          droppedCount: floor,
        }),
        events: [],
      };
    },
    async reportGap(input) {
      gaps++;
      if (gaps === 1)
        throw Object.assign(new Error("gap receipt lost"), {
          code: "UNKNOWN_RESULT",
        });
      if (gaps === 3) thirdGap.resolve();
      return {
        receiptId: `gap-${input.toSequence}`,
        status: gaps === 2 ? "duplicate" : "accepted",
        acceptedThroughSequence: input.toSequence,
      };
    },
  });
  await h.pump.start();
  try {
    await Promise.race([
      thirdGap.promise,
      new Promise((_, reject) => {
        const timer = setTimeout(
          () => reject(new Error("gap retry did not complete")),
          5000,
        );
        timer.unref();
      }),
    ]);
    const gaps = h.log
      .filter(([kind]) => kind === "gap")
      .map(([, input]) => input);
    assert.deepEqual(gaps, [
      { fromSequence: 1, toSequence: 2, reason: "upstream_unavailable" },
      { fromSequence: 1, toSequence: 2, reason: "upstream_unavailable" },
      { fromSequence: 3, toSequence: 3, reason: "upstream_unavailable" },
    ]);
    const first = h.log.findIndex(([kind]) => kind === "gap");
    const retry = h.log.findIndex(
      ([kind], index) => kind === "gap" && index > first,
    );
    assert.equal(
      h.log.slice(first + 1, retry).some(([kind]) => kind === "poll"),
      false,
    );
  } finally {
    await h.pump.dispose();
  }
});

async function within(promise, timeoutMs = 6000) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("the event source did not settle")),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

test("a permanent Core conflict in a later batch stops once and releases the lease", async (t) => {
  let polls = 0;
  let publishes = 0;
  const h = harness(t, {
    async poll() {
      if (polls++ === 0) return { ...position(), events: [] };
      return { ...position({ nextSequence: 1 }), events: [event(1)] };
    },
    async publish() {
      publishes++;
      throw Object.assign(new Error("immutable event identity conflict"), {
        code: "event_identity_conflict",
      });
    },
  });
  await h.pump.start();
  try {
    await within(h.pump.closed);
    assert.equal(publishes, 1);
    assert.equal(polls, 2);
    assert.equal(
      h.log.some(([kind]) => kind === "native-ack"),
      false,
    );
    assert.equal(h.log.filter(([kind]) => kind === "release").length, 1);
    assert.equal(h.pump.status().state, "closed");
    assert.equal(h.pump.status().lastErrorCode, "event_identity_conflict");
  } finally {
    await h.pump.dispose();
  }
});

test("unknown Core failures retry the same pending event only three times before cleanup", async (t) => {
  let polls = 0;
  const attempts = [];
  const h = harness(t, {
    async poll() {
      if (polls++ === 0) return { ...position(), events: [] };
      return { ...position({ nextSequence: 1 }), events: [event(1)] };
    },
    async publish(input) {
      attempts.push(structuredClone(input));
      throw Object.assign(new Error("database result unknown"), {
        code: "event_operation_failed",
      });
    },
  });
  await h.pump.start();
  try {
    await within(h.pump.closed);
    assert.equal(attempts.length, 3);
    assert.deepEqual(attempts[1], attempts[0]);
    assert.deepEqual(attempts[2], attempts[0]);
    assert.equal(polls, 2);
    assert.equal(
      h.log.some(([kind]) => kind === "native-ack"),
      false,
    );
    assert.equal(h.log.filter(([kind]) => kind === "release").length, 1);
    assert.equal(h.pump.status().lastErrorCode, "event_operation_failed");
  } finally {
    await h.pump.dispose();
  }
});

function extensionHarness(t, options = {}) {
  const h = harness(t, options);
  const instance = new AbortController();
  let nextId = 0;
  let connectionId;
  const retained = new Map();
  const lifecycle = [];
  const grants = [];
  const corePage = {
    events: [],
    gaps: [{ fromSequence: 1, toSequence: 3, reason: "upstream_unavailable" }],
    retainedFloor: 0,
    lossCount: 3,
    ackCursor: "caller-bound-cursor",
  };
  const resources = (callSignal) => ({
    async register({ kind, value }) {
      const id = `res_${String(++nextId).padStart(32, "0")}`;
      const controller = new AbortController();
      const abort = () => {
        controller.abort();
        void value.dispose().catch(() => {});
      };
      callSignal?.addEventListener("abort", abort, { once: true });
      const record = {
        id,
        kind,
        value,
        signal: controller.signal,
        report() {},
        abort,
        closedAt: null,
        details: {},
        controller,
      };
      record.report = (details) => {
        record.details = details;
      };
      retained.set(id, record);
      void value.closed.then(() => {
        record.closedAt = Date.now();
      });
      lifecycle.push(["register", kind]);
      if (kind === "mobile-session") connectionId = id;
      return record;
    },
    async handoff(id) {
      callSignal?.removeEventListener("abort", retained.get(id).abort);
      lifecycle.push(["handoff", id]);
    },
    async describe(id) {
      const record = retained.get(id);
      if (!record) throw new Error("not found");
      return record;
    },
  });
  const host = {
    config: { adbPath: "/trusted/adb" },
    signal: instance.signal,
    authorize(target) {
      grants.push(["host", target]);
    },
    resources: resources(),
    events: {
      async register(input) {
        lifecycle.push(["publisher", input]);
        return h.publisher;
      },
    },
  };
  const makeCall = () => {
    const controller = new AbortController();
    return {
      signal: controller.signal,
      controller,
      deadline: Date.now() + 10000,
      operationId: "op-current",
      authorize(target) {
        grants.push(["call", target]);
      },
      resources: resources(controller.signal),
      events: {
        sources: {
          async list() {
            return [{ sourceId, state: "closed" }];
          },
        },
        async poll(input) {
          assert.equal(Object.values(input).some(value => value === undefined), false,
            "Core consumer requests must contain only actual JSON values");
          lifecycle.push(["core-poll", input]);
          return corePage;
        },
        async ack(input) {
          lifecycle.push(["core-ack", input]);
        },
      },
    };
  };
  const extension = createAndroidExtension(
    host,
    new Map([
      [
        "android-companion",
        {
          prepare() {
            return h.session;
          },
          async discover() {
            return [h.session.device];
          },
        },
      ],
    ]),
  );
  t.after(async () => {
    options.cleanup?.();
    await extension.dispose();
  });
  return {
    ...h,
    extension,
    makeCall,
    lifecycle,
    grants,
    corePage,
    retained,
    get connectionId() {
      return connectionId;
    },
  };
}

test("subscription uses call-owned cold resource and hands off only after actual startup", async (t) => {
  const h = extensionHarness(t);
  await h.extension.methods["devices.connect"].handle(
    { deviceId: "adb:dynamic", driverId: "android-companion" },
    h.makeCall(),
  );
  const call = h.makeCall();
  const subscription = await h.extension.methods["events.subscribe"].handle(
    { connectionId: h.connectionId },
    call,
  );
  assert.deepEqual(Object.keys(subscription).sort(), [
    "sourceId",
    "state",
    "subscriptionId",
  ]);
  const lifecycle = h.lifecycle.filter(([kind]) =>
    ["register", "publisher", "handoff"].includes(kind),
  );
  assert.deepEqual(
    lifecycle.map(([kind, value]) => [
      kind,
      kind === "publisher" ? value.resourceId : value,
    ]),
    [
      ["register", "mobile-session"],
      ["register", "android-event-source"],
      ["publisher", subscription.subscriptionId],
      ["handoff", subscription.subscriptionId],
    ],
  );
  assert.equal(
    lifecycle[2][1].key,
    `companion:${identity.installationId}:${identity.streamId}`,
  );
  assert.equal(lifecycle[2][1].eventTypes.length, 19);
  call.controller.abort();
  assert.equal(
    (
      await h.extension.methods["events.status"].handle(
        { connectionId: h.connectionId },
        h.makeCall(),
      )
    ).state,
    "active",
  );
  const page = await h.extension.methods["events.poll"].handle(
    { connectionId: h.connectionId, cursor: "current-cursor" },
    h.makeCall(),
  );
  assert.deepEqual(page.gaps, h.corePage.gaps);
  await assert.rejects(
    h.extension.methods["events.ack"].handle(
      { connectionId: h.connectionId, sequence: 1 },
      h.makeCall(),
    ),
    { code: "MOBILE_INVALID_ARGUMENT" },
  );
  await h.extension.methods["events.ack"].handle(
    { connectionId: h.connectionId, cursor: "caller-bound-cursor" },
    h.makeCall(),
  );
  await h.extension.methods["events.unsubscribe"].handle(
    {
      connectionId: h.connectionId,
      subscriptionId: subscription.subscriptionId,
    },
    h.makeCall(),
  );
  await h.extension.dispose();
});

test("producer readiness hands off while an older backlog import is still pending", async (t) => {
  const publishing = Promise.withResolvers();
  const entered = Promise.withResolvers();
  let coreAccepted = 0;
  let coreProduced = 0;
  const h = extensionHarness(t, {
    position: { nextSequence: 1 },
    events: [event(1)],
    cleanup: () => publishing.resolve(),
    async checkpoint({ producedThroughSequence }) {
      coreProduced = producedThroughSequence;
    },
    async publish(input) {
      entered.resolve();
      await publishing.promise;
      coreAccepted = input.sequence;
      return {
        receiptId: "receipt-one",
        status: "accepted",
        acceptedThroughSequence: input.sequence,
      };
    },
  });
  await h.extension.methods["devices.connect"].handle(
    { deviceId: "adb:dynamic", driverId: "android-companion" },
    h.makeCall(),
  );
  const call = h.makeCall();
  const subscribing = h.extension.methods["events.subscribe"].handle(
    { connectionId: h.connectionId },
    call,
  );
  try {
    const subscription = await within(subscribing, 1000);
    await within(entered.promise);
    assert.ok(
      h.lifecycle.some(
        ([kind, id]) =>
          kind === "handoff" && id === subscription.subscriptionId,
      ),
    );
    assert.equal(coreProduced, 1);
    assert.equal(coreAccepted, 0);
    assert.equal(
      h.log.some(([kind]) => kind === "native-ack"),
      false,
    );
    call.controller.abort();
    call.authorize = () => {
      throw new Error("the original invocation has ended");
    };
    assert.equal(h.retained.get(subscription.subscriptionId).closedAt, null);
    assert.equal(
      (
        await h.extension.methods["events.status"].handle(
          { connectionId: h.connectionId },
          h.makeCall(),
        )
      ).state,
      "active",
    );
    publishing.resolve();
    await eventually(() =>
      h.log.some(([kind, sequence]) => kind === "native-ack" && sequence === 1),
    );
    await h.extension.methods["events.unsubscribe"].handle(
      {
        connectionId: h.connectionId,
        subscriptionId: subscription.subscriptionId,
      },
      h.makeCall(),
    );
  } finally {
    publishing.resolve();
    await subscribing.catch(() => {});
    await h.extension.dispose();
    await h.pump.dispose();
  }
});

test("cancellation before handoff closes the claimed lease and prevents new reads", async (t) => {
  const checkpointing = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const h = extensionHarness(t, {
    position: { nextSequence: 1 },
    events: [event(1)],
    cleanup: () => checkpointing.resolve(),
    async checkpoint() {
      entered.resolve();
      await checkpointing.promise;
    },
  });
  await h.extension.methods["devices.connect"].handle(
    { deviceId: "adb:dynamic", driverId: "android-companion" },
    h.makeCall(),
  );
  const call = h.makeCall();
  const subscribing = h.extension.methods["events.subscribe"].handle(
    { connectionId: h.connectionId },
    call,
  );
  await within(entered.promise);
  call.controller.abort();
  checkpointing.resolve();
  await assert.rejects(subscribing);
  const resource = [...h.retained.values()].find(
    (entry) => entry.kind === "android-event-source",
  );
  await resource.value.closed;
  assert.notEqual(resource.closedAt, null);
  assert.equal(
    h.lifecycle.some(([kind]) => kind === "handoff"),
    false,
  );
  assert.equal(
    h.log.some(([kind]) => ["poll", "publish", "native-ack"].includes(kind)),
    false,
  );
  assert.equal(h.log.filter(([kind]) => kind === "release").length, 1);
  await h.extension.dispose();
  await h.pump.dispose();
});

test("handoff failure releases the ready producer rather than leaving a background lease", async (t) => {
  const h = extensionHarness(t);
  await h.extension.methods["devices.connect"].handle(
    { deviceId: "adb:dynamic", driverId: "android-companion" },
    h.makeCall(),
  );
  const call = h.makeCall();
  call.resources.handoff = async () => {
    throw new Error("handoff did not commit");
  };
  await assert.rejects(
    h.extension.methods["events.subscribe"].handle(
      { connectionId: h.connectionId },
      call,
    ),
    /handoff did not commit/,
  );
  const resource = [...h.retained.values()].find(
    (entry) => entry.kind === "android-event-source",
  );
  await resource.value.closed;
  assert.notEqual(resource.closedAt, null);
  assert.equal(h.log.filter(([kind]) => kind === "release").length, 1);
  assert.equal(
    h.log.some(([kind]) => kind === "native-ack"),
    false,
  );
  await h.extension.dispose();
  await h.pump.dispose();
});

test("source cursor consumption survives disconnected phones and performs no ADB authorization", async (t) => {
  const h = extensionHarness(t);
  const call = h.makeCall();
  const page = await h.extension.methods["events.poll"].handle(
    { sourceId, cursor: "cursor", limit: 20 },
    call,
  );
  assert.deepEqual(page, { ...h.corePage, sourceId });
  assert.deepEqual(
    await h.extension.methods["events.ack"].handle(
      { sourceId, cursor: "caller-bound-cursor" },
      call,
    ),
    { sourceId, acknowledged: true },
  );
  assert.equal(
    (await h.extension.methods["events.status"].handle({ sourceId }, call))
      .state,
    "closed",
  );
  assert.deepEqual(h.grants, []);
  await assert.rejects(
    h.extension.methods["events.poll"].handle(
      { sourceId, connectionId: "other" },
      call,
    ),
    { code: "MOBILE_INVALID_ARGUMENT" },
  );
  await assert.rejects(
    h.extension.methods["events.poll"].handle(
      { sourceId, sinceSequence: 3 },
      call,
    ),
    { code: "MOBILE_INVALID_ARGUMENT" },
  );
  await assert.rejects(
    h.extension.methods["events.ack"].handle({ sourceId, sequence: 3 }, call),
    { code: "MOBILE_INVALID_ARGUMENT" },
  );
  await h.extension.dispose();
  await h.pump.dispose();
});
