import test from "node:test";
import assert from "node:assert/strict";
import { AndroidCompanionSession } from "../dist/drivers/android-companion/index.js";
import { deviceId } from "../dist/drivers/android-adb/process.js";
import {
  parseEventIdentity,
  parseEventPosition,
  parseEventLeaseLookup,
  parseEventBatch,
  parseEventAck,
  parseEventRelease,
} from "../dist/drivers/android-companion/events.js";

const streamId = "11111111-1111-4111-8111-111111111111";
const installationId = "22222222-2222-4222-8222-222222222222";
const claimId = "33333333-3333-4333-8333-333333333333";
const leaseId = "44444444-4444-4444-8444-444444444444";
const eventId = "55555555-5555-4555-8555-555555555555";
const position = (extra = {}) => ({
  streamId,
  nextSequence: 3,
  ackedSequence: 1,
  droppedBeforeSequence: 0,
  droppedCount: 0,
  droppedReason: "upstream_unavailable",
  retentionMs: 86400000,
  capacity: 256,
  durable: true,
  ...extra,
});
const activeLease = (extra = {}) => ({
  ...position(),
  active: true,
  claimId,
  leaseId,
  leaseTimeoutMs: 60000,
  remainingMs: 59900,
  ...extra,
});
const event = (extra = {}) => ({
  eventId,
  sequence: 2,
  type: "app.entered",
  occurredAt: 1730000000000,
  payload: { packageName: "com.nexum.mobile.testapp" },
  ...extra,
});
const protocol = { code: "MOBILE_PROTOCOL_ERROR" };

test("event identity requires Native lease capability and installation/stream UUIDs", () => {
  assert.deepEqual(
    parseEventIdentity({
      installationId,
      eventStreamId: streamId,
      capabilities: ["events.lease"],
    }),
    { installationId, streamId },
  );
  assert.throws(
    () =>
      parseEventIdentity({
        installationId,
        eventStreamId: streamId,
        capabilities: ["events.poll"],
      }),
    { code: "MOBILE_CAPABILITY_UNAVAILABLE" },
  );
  assert.throws(
    () =>
      parseEventIdentity({
        installationId: "dynamic-device",
        eventStreamId: streamId,
        capabilities: ["events.lease"],
      }),
    protocol,
  );
});

test("event positions retain explicit legacy unknown-loss reason", () => {
  const p = position({ droppedBeforeSequence: 2, droppedCount: 2 });
  assert.deepEqual(parseEventPosition(p, streamId), p);
  assert.throws(() => parseEventPosition(p, installationId), {
    code: "MOBILE_EVENT_STREAM_MISMATCH",
  });
  for (const changed of [
    { nextSequence: Number.MAX_SAFE_INTEGER + 1 },
    { ackedSequence: 4 },
    { droppedBeforeSequence: 4 },
    { droppedCount: 4 },
    { droppedReason: "silent" },
    { durable: false },
    { capacity: 1024 },
    { retentionMs: 0 },
  ])
    assert.throws(
      () => parseEventPosition(position(changed), streamId),
      protocol,
    );
});

test("claim response binds exact stream/claim and does not invent an absent lease", () => {
  assert.equal(
    parseEventLeaseLookup(activeLease(), { streamId, claimId }).leaseId,
    leaseId,
  );
  assert.throws(
    () =>
      parseEventLeaseLookup(activeLease({ claimId: installationId }), {
        streamId,
        claimId,
      }),
    protocol,
  );
  assert.throws(
    () =>
      parseEventLeaseLookup(activeLease({ remainingMs: 60001 }), {
        streamId,
        claimId,
      }),
    protocol,
  );
  assert.throws(
    () =>
      parseEventLeaseLookup(
        { active: false, streamId, cancelled: false },
        { streamId, claimId },
      ),
    protocol,
  );
  assert.deepEqual(
    parseEventLeaseLookup(
      { active: false, streamId, cancelled: false },
      { streamId, claimId, lookupOnly: true },
    ),
    { active: false, streamId, cancelled: false },
  );
});

test("unknown claim cleanup only accepts a true absent cancellation fence", () => {
  const input = { streamId, claimId, lookupOnly: true, cancelIfAbsent: true };
  assert.throws(
    () =>
      parseEventLeaseLookup(
        { active: false, streamId, cancelled: false },
        input,
      ),
    protocol,
  );
  assert.throws(
    () =>
      parseEventLeaseLookup(
        { active: false, streamId, cancelled: "true" },
        input,
      ),
    protocol,
  );
  assert.deepEqual(
    parseEventLeaseLookup({ active: false, streamId, cancelled: true }, input),
    { active: false, streamId, cancelled: true },
  );
});

test("event batch retains source order and metadata without fabricating missing events", () => {
  const raw = {
    ...position(),
    events: [
      event(),
      event({
        sequence: 3,
        eventId: installationId,
        type: "power.connected",
        payload: {},
      }),
    ],
  };
  const parsed = parseEventBatch(raw, streamId, 1);
  assert.equal(parsed.events.length, 2);
  assert.equal(parsed.events[0].sequence, 2);
  assert.deepEqual(parsed.events[0].payload, {
    packageName: "com.nexum.mobile.testapp",
  });
  assert.throws(
    () =>
      parseEventBatch({ ...raw, events: raw.events.toReversed() }, streamId, 1),
    protocol,
  );
  assert.throws(
    () =>
      parseEventBatch(
        { ...raw, events: [event({ sequence: 1 })] },
        streamId,
        1,
      ),
    protocol,
  );
  assert.throws(
    () =>
      parseEventBatch(
        { ...raw, events: [event({ sequence: 4 })] },
        streamId,
        1,
      ),
    protocol,
  );
});

test("event batch enforces per-payload and page budgets plus plain JSON", () => {
  for (const changed of [
    { payload: [] },
    { payload: { text: "a".repeat(16385) } },
    { occurredAt: NaN },
    { eventId: "not-an-id" },
    { type: "user instruction goes here" },
    { payload: { value: Infinity } },
  ])
    assert.throws(
      () =>
        parseEventBatch(
          { ...position(), events: [event(changed)] },
          streamId,
          1,
        ),
      protocol,
    );
  assert.throws(
    () =>
      parseEventBatch(
        { ...position(), events: Array(257).fill(event()) },
        streamId,
        1,
      ),
    protocol,
  );
  let nested = {};
  for (let i = 0; i < 18; i++) nested = { next: nested };
  assert.throws(
    () =>
      parseEventBatch(
        { ...position(), events: [event({ payload: nested })] },
        streamId,
        1,
      ),
    protocol,
  );
});

test("lease ACK and release require the expected stream and actual confirmation", () => {
  assert.deepEqual(parseEventAck({ streamId, ackedSequence: 3 }, streamId), {
    streamId,
    ackedSequence: 3,
  });
  assert.throws(
    () =>
      parseEventAck({ streamId: installationId, ackedSequence: 3 }, streamId),
    protocol,
  );
  assert.throws(
    () => parseEventAck({ streamId, ackedSequence: -1 }, streamId),
    protocol,
  );
  assert.deepEqual(parseEventRelease({ streamId, released: true }, streamId), {
    streamId,
    released: true,
  });
  assert.throws(
    () => parseEventRelease({ streamId, released: false }, streamId),
    protocol,
  );
});

test("public lease input validation rejects before current authorization or I/O", async () => {
  let authorized = 0;
  const context = {
    authorize() {
      authorized++;
    },
  };
  const session = new AndroidCompanionSession(
    { adbPath: "/approved/adb" },
    deviceId("test-device"),
  );
  const invalid = { code: "MOBILE_INVALID_ARGUMENT" };
  await assert.rejects(
    session.claimEventLease({ streamId, claimId: "bad" }, context),
    invalid,
  );
  await assert.rejects(
    session.claimEventLease(
      { streamId, claimId, cancelIfAbsent: true },
      context,
    ),
    invalid,
  );
  await assert.rejects(
    session.claimEventLease({ streamId, claimId, lookupOnly: "true" }, context),
    invalid,
  );
  await assert.rejects(
    session.pollEventLease({ streamId, leaseId, sinceSequence: -1 }, context),
    invalid,
  );
  await assert.rejects(
    session.acknowledgeEventLease(
      { streamId, leaseId, sequence: NaN },
      context,
    ),
    invalid,
  );
  await assert.rejects(
    session.releaseEventLease({ streamId, leaseId, unsafe: true }, context),
    invalid,
  );
  assert.equal(authorized, 0);
  assert.equal(session.eventSourceClosed, false);
  await session.close();
  assert.equal(session.eventSourceClosed, true);
});
