import test from "node:test";
import assert from "node:assert/strict";
import { verifyState } from "../dist/core/verification.js";
import { setTimeout as pause } from "node:timers/promises";
test("verification re-observes delayed device state and preserves a single action dispatch", async () => {
  let reads = 0;
  let writes = 0;
  const dispatch = () => writes++;
  dispatch();
  const result = await verifyState(
    async () => ({ observationId: String(++reads) }),
    (o) => o.observationId === "3",
    undefined,
    { timeoutMs: 1000, intervalMs: 1 },
  );
  assert.equal(result.observationId, "3");
  assert.equal(writes, 1);
  assert.equal(reads, 3);
});
test("verification timeout is bounded and cancellation stops read polling", async () => {
  await assert.rejects(
    verifyState(
      async () => ({}),
      () => false,
      undefined,
      { timeoutMs: 15, intervalMs: 1 },
    ),
    { code: "MOBILE_VERIFICATION_FAILED" },
  );
  const c = new AbortController();
  let reads = 0;
  await assert.rejects(
    verifyState(
      async () => {
        reads++;
        c.abort();
        return {};
      },
      () => false,
      { signal: c.signal },
      { timeoutMs: 100, intervalMs: 1 },
    ),
    { code: "MOBILE_CANCELLED" },
  );
  assert.equal(reads, 1);
});

test("verification rejects a matching observation that arrives after cancellation", async () => {
  const accepted = Promise.withResolvers();
  const response = Promise.withResolvers();
  const controller = new AbortController();
  let predicates = 0;
  const pending = verifyState(
    async () => {
      accepted.resolve();
      return await response.promise;
    },
    () => {
      predicates++;
      return true;
    },
    { signal: controller.signal },
  );
  await accepted.promise;
  controller.abort();
  response.resolve({ observationId: "late-success" });
  await assert.rejects(pending, {
    code: "MOBILE_CANCELLED",
    effect: "no_effect",
  });
  assert.equal(predicates, 0);
});

test("verification never accepts a late success after its own or caller deadline", async () => {
  for (const callerDeadline of [false, true]) {
    let reads = 0;
    let predicates = 0;
    await assert.rejects(
      verifyState(
        async () => {
          reads++;
          await pause(20);
          return { observationId: "late-success" };
        },
        () => {
          predicates++;
          return true;
        },
        callerDeadline ? { deadline: Date.now() + 5 } : undefined,
        { timeoutMs: callerDeadline ? 100 : 5, intervalMs: 1 },
      ),
      {
        code: callerDeadline
          ? "MOBILE_DEADLINE_EXCEEDED"
          : "MOBILE_VERIFICATION_FAILED",
        effect: "no_effect",
      },
    );
    assert.equal(reads, 1);
    assert.equal(predicates, 0);
  }
});

test("verification rechecks cancellation after a matching predicate", async () => {
  const controller = new AbortController();
  await assert.rejects(
    verifyState(
      async () => ({ observationId: "cancelled-by-matcher" }),
      () => {
        controller.abort();
        return true;
      },
      { signal: controller.signal },
    ),
    { code: "MOBILE_CANCELLED", effect: "no_effect" },
  );
});

test("verification rejects a predicate result that crosses its deadline", async (t) => {
  let clock = 1000;
  t.mock.method(Date, "now", () => clock);
  for (const callerDeadline of [false, true]) {
    clock = 1000;
    let predicates = 0;
    await assert.rejects(
      verifyState(
        async () => ({ observationId: "expired-in-matcher" }),
        () => {
          predicates++;
          clock += 6;
          return true;
        },
        callerDeadline ? { deadline: 1005 } : undefined,
        { timeoutMs: 5, intervalMs: 1 },
      ),
      {
        code: callerDeadline
          ? "MOBILE_DEADLINE_EXCEEDED"
          : "MOBILE_VERIFICATION_FAILED",
        effect: "no_effect",
      },
    );
    assert.equal(predicates, 1);
  }
});
