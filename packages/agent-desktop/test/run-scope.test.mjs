import assert from "node:assert/strict";
import test from "node:test";
import { DesktopRunScope, heldInput, overlapsHeldInput, reconcileHeldInput } from "../dist/extension/run-scope.js";

test("a managed Desktop Run confirms closure only after reverse input cleanup completes", async () => {
  let finish;
  let attempts = 0;
  const scope = new DesktopRunScope("run_test", async current => {
    attempts++;
    await new Promise(resolve => { finish = resolve; });
    for (const [key] of [...current.held].reverse()) current.held.delete(key);
  });
  const held = heldInput({ command: "key-down", args: { combo: "cmd+shift" } }, "session_a");
  assert.equal(held.key, "key:meta+shift");
  assert.equal(held.release.command, "key-up");
  scope.held.set(held.key, held);
  let closed = false;
  scope.closed.then(() => { closed = true; });
  const first = scope.dispose();
  assert.strictEqual(scope.dispose(), first);
  await Promise.resolve();
  assert.equal(closed, false);
  finish();
  await first;
  await scope.closed;
  assert.equal(attempts, 1);
  assert.equal(scope.held.size, 0);
});

test("unconfirmed input cleanup preserves held diagnostics and rejects resource closure", async () => {
  const scope = new DesktopRunScope("run_test", async () => { throw new Error("release failed"); });
  scope.held.set("mouse:left", heldInput({ command: "mouse-down", args: { xy: "5,8" } }, "session_a"));
  await assert.rejects(scope.dispose(), /release failed/);
  await assert.rejects(scope.closed, /release failed/);
  assert.equal(scope.held.size, 1);
  assert.equal(scope.held.get("mouse:left").release.options.headed, true);
});

test("ordered Batch outcomes keep a key held again after an earlier release", () => {
  const inputs = ["key-down", "key-up", "key-down"].map(command => ({ command, args: { combo: "ctrl+a" } }));
  const result = { kind: "envelope", envelope: { version: "2.7", command: "batch", ok: true,
    data: { results: inputs.map((_, index) => ({ index, ok: true })) } } };
  const original = new Map();
  const confirmed = reconcileHeldInput(original, inputs, "session_a", result);
  assert.deepEqual([...confirmed.keys()], ["key:a+ctrl"]);
  assert.equal(confirmed.get("key:a+ctrl").release.command, "key-up");
  assert.equal(original.size, 0);
});

test("Batch reconciliation retains uncertain effects and excludes unexecuted input", () => {
  const inputs = [
    { command: "key-down", args: { combo: "ctrl+a" } },
    { command: "key-up", args: { combo: "ctrl+a" } },
    { command: "mouse-down", args: { xy: "5,8" } },
  ];
  const unknown = { kind: "envelope", envelope: { version: "2.7", command: "batch", ok: false, data: { results: [
    { index: 0, ok: true }, { index: 1, ok: false, error: { disposition: { delivery: "unknown" } } },
  ] } } };
  assert.deepEqual([...reconcileHeldInput(new Map(), inputs, "session_a", unknown).keys()], ["key:a+ctrl"]);
  const notDelivered = { kind: "envelope", envelope: { version: "2.7", command: "key-down", ok: false,
    error: { disposition: { delivery: "not_delivered" } } } };
  assert.equal(reconcileHeldInput(new Map(), [inputs[0]], "session_a", notDelivered).size, 0);
  const uncertainDown = { kind: "envelope", envelope: { version: "2.7", command: "key-down", ok: false,
    error: { disposition: { delivery: "unknown" } } } };
  assert.equal(reconcileHeldInput(new Map(), [inputs[0]], "session_a", uncertainDown).size, 1);
});

test("held input ownership detects key aliases, implicit shift and mouse modifiers", () => {
  const key = combo => heldInput({ command: "key-down", args: { combo } }, "session_a");
  assert.equal(key("command+a").key, key("cmd+a").key);
  assert.equal(key("win+a").key, key("super+a").key);
  assert.equal(key("control+a").key, key("ctrl+a").key);
  assert.equal(key("A").key, key("shift+a").key);
  assert(overlapsHeldInput(key("ctrl+a"), key("control+b")));
  const mouse = heldInput({ command: "mouse-down", args: { button: "left", modifiers: ["option"] } }, "session_a");
  assert(overlapsHeldInput(key("alt"), mouse));
  assert(!overlapsHeldInput(key("ctrl"), mouse));
});
