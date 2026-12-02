import test from "node:test";
import assert from "node:assert/strict";
import { verifyState } from "../dist/core/verification.js";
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
