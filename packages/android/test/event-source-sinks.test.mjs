import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { AndroidEventPump } from "../dist/extension/event-source.js";

// Ordering/authority peers only. Real Android/Core/Goal acceptance is a separate harness.
const identity = {
  installationId: "10000000-0000-4000-8000-000000000001",
  streamId: "20000000-0000-4000-8000-000000000001",
};
const record = (sequence) => ({
  eventId: `event-${sequence}`,
  sequence,
  type: "user.present",
  occurredAt: sequence,
  payload: {},
});
async function eventually(check, timeoutMs = 7000) {
  const until = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > until)
      throw new Error("The sink ordering condition did not settle");
    await delay(1);
  }
}
function harness(t, options = {}) {
  const log = [];
  const pollGate = Promise.withResolvers();
  const close = Promise.withResolvers();
  let nativeAck = options.nativeAck ?? 0;
  let accepted = options.accepted ?? 0;
  let lease;
  const events = options.events ?? [record(1)];
  const position = () => ({
    streamId: identity.streamId,
    nextSequence: options.nextSequence ?? events.at(-1)?.sequence ?? 0,
    ackedSequence: nativeAck,
    droppedBeforeSequence: options.droppedBeforeSequence ?? 0,
    droppedCount: options.droppedBeforeSequence ?? 0,
    droppedReason: "upstream_overflow",
    durable: true,
    retentionMs: 86400000,
    capacity: 256,
  });
  const authorize = (context, access) => {
    context.signal?.throwIfAborted();
    context.authorize?.({
      type: "connection",
      value: "adb:ordering-peer",
      access,
    });
  };
  const session = {
    device: {
      id: "adb:ordering-peer",
      platform: "android",
      driverId: "android-companion",
    },
    generation: 1,
    closed: close.promise,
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
      log.push(["claim"]);
      lease = {
        ...position(),
        active: true,
        leaseId: "private-lease",
        claimId: input.claimId,
        leaseTimeoutMs: 60000,
        remainingMs: 60000,
      };
      return lease;
    },
    async pollEventLease(input, context) {
      authorize(context, "read");
      await pollGate.promise;
      context.signal?.throwIfAborted();
      log.push(["poll", input.sinceSequence]);
      return {
        ...position(),
        events: events.filter(
          (event) =>
            event.sequence >
            Math.max(
              input.sinceSequence,
              nativeAck,
              options.droppedBeforeSequence ?? 0,
            ),
        ),
      };
    },
    async renewEventLease(input, context) {
      authorize(context, "write");
      assert.equal(input.leaseId, lease.leaseId);
      log.push(["renew"]);
      lease = { ...lease, ...position(), remainingMs: 60000 };
      return lease;
    },
    async acknowledgeEventLease(input, context) {
      authorize(context, "write");
      log.push(["ack-begin", input.sequence]);
      await options.beforeAck?.(input);
      context.signal?.throwIfAborted();
      assert.ok(accepted >= input.sequence);
      nativeAck = input.sequence;
      log.push(["native-ack", nativeAck]);
      return { streamId: identity.streamId, ackedSequence: nativeAck };
    },
    async releaseEventLease(input) {
      assert.equal(input.leaseId, lease.leaseId);
      log.push(["release"]);
      lease = undefined;
      return { streamId: identity.streamId, released: true };
    },
  };
  const publisher = {
    sourceId: "esrc_" + "a".repeat(64),
    acceptedThroughSequence: accepted,
    authorize(target) {
      log.push(["raw-authorize", target.access]);
      options.authorize?.(target);
    },
    async checkpoint(input) {
      log.push(["checkpoint", input.producedThroughSequence]);
    },
    async publish(input) {
      assert.equal(input.sequence, accepted + 1);
      accepted = input.sequence;
      log.push(["publish", accepted]);
      return {
        receiptId: `receipt-${accepted}`,
        status: "accepted",
        acceptedThroughSequence: accepted,
      };
    },
    async reportGap(input) {
      assert.equal(input.fromSequence, accepted + 1);
      accepted = input.toSequence;
      log.push(["raw-gap", input.toSequence]);
      return {
        receiptId: `gap-${accepted}`,
        status: "accepted",
        acceptedThroughSequence: accepted,
      };
    },
  };
  const pump = new AndroidEventPump(session, identity, options.now);
  const lifetime = new AbortController();
  pump.bind(publisher, lifetime.signal, (details) =>
    log.push(["state", details.state]),
  );
  t.after(async () => {
    options.cleanup?.();
    pollGate.resolve();
    await pump.dispose();
  });
  return {
    pump,
    log,
    session,
    resume: pollGate.resolve,
    get nativeAck() {
      return nativeAck;
    },
  };
}
function sink(log, name, options = {}) {
  let checkpoint = options.checkpoint ?? 0;
  return {
    get checkpoint() {
      return checkpoint;
    },
    async inputCheckpoint() {
      await options.beforeCheckpoint?.();
      return checkpoint;
    },
    async observe(event, tools) {
      log.push([name + ":observe", event.sequence]);
      await options.observe?.(event, tools);
      checkpoint = event.sequence;
    },
    async gap(through, reason, tools) {
      log.push([name + ":gap", through, reason]);
      await options.gap?.(through, reason, tools);
      checkpoint = through;
    },
    async caughtUp(through, tools) {
      log.push([name + ":caught-up", through]);
      await options.caughtUp?.(through, tools);
    },
    async rawClosed() {
      log.push([name + ":raw-closed"]);
      await options.rawClosed?.();
    },
  };
}

test("a cold reservation permits raw durable import but fences Native ACK until attached", async (t) => {
  const h = harness(t);
  await h.pump.start();
  const reservation = await h.pump.reserveSink();
  assert.equal(reservation.inputSourceId, "esrc_" + "a".repeat(64));
  assert.equal(reservation.observedThroughSequence, 1);
  h.resume();
  await eventually(() => h.log.some(([kind]) => kind === "publish"));
  assert.equal(h.nativeAck, 0);
  const derived = sink(h.log, "derived");
  await reservation.attach(derived);
  await eventually(() => h.nativeAck === 1);
  assert.equal(derived.checkpoint, 1);
  assert.ok(
    h.log.findIndex(([kind]) => kind === "derived:observe") <
      h.log.findIndex(([kind]) => kind === "native-ack"),
  );
  assert.equal(h.log.filter(([kind]) => kind === "claim").length, 1);
});

test("raw Core acceptance never skips a recoverable Native prefix required by a sink", async (t) => {
  const h = harness(t, { accepted: 2, events: [record(1), record(2)] });
  await h.pump.start();
  const reservation = await h.pump.reserveSink();
  const derived = sink(h.log, "recovering");
  await reservation.attach(derived);
  h.resume();
  await eventually(() => h.nativeAck === 2);
  assert.ok(
    h.log.some(([kind, sequence]) => kind === "poll" && sequence === 0),
  );
  assert.deepEqual(
    h.log
      .filter(([kind]) => kind === "recovering:observe")
      .map(([, sequence]) => sequence),
    [1, 2],
  );
  assert.equal(
    h.log.some(([kind]) => kind === "publish"),
    false,
  );
});

test("all sinks gate ACK and partial success is retried only for the lagging sink", async (t) => {
  const h = harness(t);
  await h.pump.start();
  const a = await h.pump.reserveSink(),
    b = await h.pump.reserveSink();
  const first = sink(h.log, "a");
  let ready = false;
  const second = sink(h.log, "b", {
    observe() {
      if (!ready)
        throw Object.assign(new Error("unknown derived commit"), {
          code: "UNKNOWN_RESULT",
        });
    },
  });
  await a.attach(first);
  await b.attach(second);
  h.resume();
  await eventually(() => h.pump.status().state === "paused");
  assert.equal(first.checkpoint, 1);
  assert.equal(second.checkpoint, 0);
  assert.equal(h.nativeAck, 0);
  ready = true;
  await eventually(() => h.nativeAck === 1);
  assert.equal(h.log.filter(([kind]) => kind === "a:observe").length, 1);
  assert.equal(h.log.filter(([kind]) => kind === "publish").length, 1);
  assert.equal(second.checkpoint, 1);
});

test("unavailable Native prefixes become explicit per-sink gaps before matching", async (t) => {
  const h = harness(t, {
    accepted: 4,
    nativeAck: 2,
    nextSequence: 4,
    droppedBeforeSequence: 3,
    events: [record(4)],
  });
  await h.pump.start();
  const reservation = await h.pump.reserveSink();
  const derived = sink(h.log, "restored");
  await reservation.attach(derived);
  h.resume();
  await eventually(() => h.nativeAck === 4);
  assert.deepEqual(
    h.log.filter(
      ([kind]) => kind.startsWith("restored:") && kind !== "restored:caught-up",
    ),
    [
      ["restored:gap", 2, "upstream_already_consumed"],
      ["restored:gap", 3, "upstream_overflow"],
      ["restored:observe", 4],
    ],
  );
});

test("a reservation waits for the already-dispatched ACK and sees its actual watermark", async (t) => {
  const gate = Promise.withResolvers();
  const h = harness(t, {
    beforeAck: () => gate.promise,
    cleanup: gate.resolve,
  });
  await h.pump.start();
  h.resume();
  await eventually(() => h.log.some(([kind]) => kind === "ack-begin"));
  let reserved = false;
  const pending = h.pump.reserveSink().then((value) => {
    reserved = true;
    return value;
  });
  await delay(5);
  assert.equal(reserved, false);
  gate.resolve();
  const reservation = await pending;
  assert.equal(reservation.nativeAckThroughSequence, 1);
  const derived = sink(h.log, "late");
  await reservation.attach(derived);
  await eventually(() => derived.checkpoint === 1);
  assert.ok(
    h.log.some(
      ([kind, through, reason]) =>
        kind === "late:gap" &&
        through === 1 &&
        reason === "upstream_already_consumed",
    ),
  );
  assert.equal(
    h.log.some(([kind]) => kind === "late:observe"),
    false,
  );
});

test("a reservation inserted after sink preparation invalidates that ACK attempt", async (t) => {
  const h = harness(t);
  await h.pump.start();
  const first = await h.pump.reserveSink();
  let second;
  const derived = sink(h.log, "first", {
    async caughtUp() {
      second ??= await h.pump.reserveSink();
    },
  });
  await first.attach(derived);
  h.resume();
  await eventually(() => second !== undefined);
  await delay(10);
  assert.equal(h.nativeAck, 0);
  await second.release();
  await eventually(() => h.nativeAck === 1);
});

test("a retired sink removes only its own reservation without closing the Native source", async (t) => {
  const h = harness(t);
  await h.pump.start();
  const reservation = await h.pump.reserveSink();
  await reservation.attach(
    sink(h.log, "retired", {
      beforeCheckpoint() {
        throw Object.assign(new Error("this derived publisher was revoked"), {
          code: "MOBILE_TRIGGER_SOURCE_RETIRED",
        });
      },
    }),
  );
  h.resume();
  await eventually(() => h.nativeAck === 1);
  assert.equal(h.pump.status().state, "active");
  assert.equal(
    h.log.some(([kind]) => kind === "release"),
    false,
  );
});

test("an invalid sink checkpoint cannot manufacture acknowledgement authority", async (t) => {
  const h = harness(t);
  await h.pump.start();
  const reservation = await h.pump.reserveSink();
  await reservation.attach({
    ...sink(h.log, "invalid"),
    async inputCheckpoint() {
      return Number.MAX_SAFE_INTEGER;
    },
  });
  h.resume();
  await eventually(() => h.pump.status().state === "paused");
  assert.equal(h.nativeAck, 0);
  await reservation.release();
  await eventually(() => h.nativeAck === 1);
});

test("raw closure notifies an in-flight sink and releases only the owned lease", async (t) => {
  const entered = Promise.withResolvers(),
    finish = Promise.withResolvers();
  const h = harness(t, { cleanup: finish.resolve });
  await h.pump.start();
  const reservation = await h.pump.reserveSink();
  await reservation.attach(
    sink(h.log, "joined", {
      async observe() {
        entered.resolve();
        await finish.promise;
      },
      rawClosed() {
        finish.resolve();
      },
    }),
  );
  h.resume();
  await entered.promise;
  await h.pump.dispose();
  await h.pump.closed;
  assert.equal(h.pump.status().state, "closed");
  assert.equal(h.nativeAck, 0);
  assert.equal(
    h.log.filter(([kind]) => kind === "joined:raw-closed").length,
    1,
  );
  assert.equal(h.log.filter(([kind]) => kind === "release").length, 1);
  assert.equal(h.session.eventSourceClosed, false);
});

test("slow derived publication can renew the same Native lease through the provided tools", async (t) => {
  let clock = 0;
  const h = harness(t, { events: [record(1), record(2)], now: () => clock });
  await h.pump.start();
  const reservation = await h.pump.reserveSink();
  await reservation.attach(
    sink(h.log, "slow", {
      async observe(_event, tools) {
        clock += 25000;
        await tools.confirmLease();
      },
    }),
  );
  h.resume();
  await eventually(() => h.nativeAck === 2);
  assert.equal(h.log.filter(([kind]) => kind === "renew").length, 2);
  assert.equal(h.log.filter(([kind]) => kind === "claim").length, 1);
  assert.ok(
    h.log.filter(
      ([kind, access]) => kind === "raw-authorize" && access === "write",
    ).length >= 4,
  );
});

test("a derived catch cannot turn a raw lease authorization denial into source retirement", async (t) => {
  let clock = 0,
    deny = false;
  const h = harness(t, {
    now: () => clock,
    authorize() {
      if (deny)
        throw Object.assign(new Error("raw source revoked"), {
          code: "permission_denied",
        });
    },
  });
  await h.pump.start();
  const reservation = await h.pump.reserveSink();
  await reservation.attach(
    sink(h.log, "masked", {
      async observe(_event, tools) {
        clock = 25000;
        deny = true;
        try {
          await tools.confirmLease();
        } catch {
          deny = false;
          throw Object.assign(new Error("derived observer stopped"), {
            code: "MOBILE_TRIGGER_SOURCE_RETIRED",
          });
        }
      },
    }),
  );
  h.resume();
  await eventually(() => h.pump.status().state === "closed");
  assert.equal(h.pump.status().lastErrorCode, "permission_denied");
  assert.equal(h.nativeAck, 0);
  assert.equal(h.log.filter(([kind]) => kind === "release").length, 1);
});

test("repeated unknown derivation remains paused and keeps the recoverable Native prefix", async (t) => {
  const h = harness(t);
  await h.pump.start();
  const reservation = await h.pump.reserveSink();
  let attempts = 0,
    ready = false;
  await reservation.attach(
    sink(h.log, "uncertain", {
      observe() {
        attempts++;
        if (!ready)
          throw Object.assign(new Error("derived transaction unknown"), {
            code: "UNKNOWN_RESULT",
          });
      },
    }),
  );
  h.resume();
  await eventually(() => attempts === 3);
  assert.equal(h.pump.status().state, "paused");
  assert.equal(h.nativeAck, 0);
  assert.equal(
    h.log.some(([kind]) => kind === "release"),
    false,
  );
  ready = true;
  await eventually(() => h.nativeAck === 1);
  assert.equal(h.log.filter(([kind]) => kind === "publish").length, 1);
});

test("cancellation while waiting for an ACK boundary never installs a late reservation", async (t) => {
  const gate = Promise.withResolvers();
  const h = harness(t, {
    beforeAck: () => gate.promise,
    cleanup: gate.resolve,
  });
  await h.pump.start();
  h.resume();
  await eventually(() => h.log.some(([kind]) => kind === "ack-begin"));
  const controller = new AbortController();
  const pending = h.pump.reserveSink({ signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { code: "MOBILE_CANCELLED" });
  gate.resolve();
  await eventually(() => h.nativeAck === 1);
  const reservations = [];
  for (let i = 0; i < 8; i++) reservations.push(await h.pump.reserveSink());
  await assert.rejects(h.pump.reserveSink(), { code: "MOBILE_OUTPUT_LIMIT" });
  for (const reservation of reservations) await reservation.release();
});
