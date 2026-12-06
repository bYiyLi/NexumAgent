import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { pageCommand } from "../browser-extension/page.js";

function documentFixture(size) {
  const document = {};
  const nodes = Array.from({ length: size }, () => ({
    nodeType: 1, tagName: "A", checked: true, ownerDocument: document, isConnected: true,
    parentElement: null, closest: () => null, getRootNode: () => document,
    getAttribute: () => null, hasAttribute: () => false,
    getBoundingClientRect: () => ({ x: 12, y: 18, width: 80, height: 24 }),
  }));
  document.querySelectorAll = () => nodes;
  const world = vm.createContext({ document, crypto, TextEncoder, Uint8Array,
    getComputedStyle: () => ({ display: "block", visibility: "visible" }) });
  const execute = vm.runInContext("(" + pageCommand.toString() + ")", world);
  const state = () => world[Symbol.for("nexum.browser.document.v1")];
  return { nodes, document, execute, state };
}

test("fixed references do not accumulate across 100 successive owners on the same document", async () => {
  const f = documentFixture(2000);
  const query = { kind: "selector", selector: "a" };
  let previous;
  for (let run = 1; run <= 100; run++) {
    const input = { leaseId: "run-" + run, pageVersion: 1, query };
    const result = await f.execute({ ...input, command: "all" });
    assert.equal(result.ok, true, JSON.stringify(result.error));
    assert.equal(result.value.length, 2000);
    assert.equal(f.state().refs.size, 2000);
    if (previous) {
      const stale = await f.execute({ ...input, command: "nativeNodes", ref: previous });
      assert.equal(stale.error.code, "STALE_REF");
    }
    previous = result.value[0].ref;
  }
});

test("native evaluation resolves a collection without consuming persistent references", async () => {
  const f = documentFixture(2000);
  const base = { leaseId: "run-evaluate", pageVersion: 1 };
  for (let i = 0; i < 100; i++) {
    assert.equal((await f.execute({ ...base, command: "initializeReferences" })).ok, true);
    const result = await f.execute({ ...base, command: "nativeNodes", multiple: true, query: {kind:"selector",selector:"a"} });
    assert.equal(result.length, 2000);
    assert.equal(f.state().refs.size, 0);
  }
});

test("10,001 serialized action refs are released without deleting public refs", async () => {
  const f = documentFixture(10001);
  const base = { leaseId: "run-action", pageVersion: 1 };
  const query = { kind: "selector", selector: "a" };
  f.document.querySelectorAll = () => [f.nodes[0]];
  const published = (await f.execute({ ...base, command: "all", query })).value[0].ref;
  for (let i = 1; i <= 10000; i++) {
    f.document.querySelectorAll = () => [f.nodes[i]];
    const action = { ...base, referenceAction: i };
    const resolved = await f.execute({ ...action, command: "checked", captureRef: true, query });
    assert.equal(resolved.ok, true, JSON.stringify(resolved.error));
    const ref = resolved.value.ref;
    assert.equal(f.state().refs.size, 1);
    assert.equal((await f.execute({ ...action, command: "nativeNodes", ref })), f.nodes[i]);
    const other = await f.execute({ ...base, referenceAction: i + 1, command: "nativeNodes", ref });
    assert.equal(other.error.code, "STALE_REF");
    await f.execute({ ...action, command: "releaseActionReferences" });
    assert.equal(f.state().transient, null);
    const stale = await f.execute({ ...action, command: "nativeNodes", ref });
    assert.equal(stale.error.code, "STALE_REF");
  }
  assert.equal(await f.execute({ ...base, command: "nativeNodes", ref: published }), f.nodes[0]);
});

test("late old owner and action cleanup cannot erase current references", async () => {
  const f = documentFixture(1);
  const clock = "d410843e-d043-4c0b-bb8e-eeb1d0454732";
  const first = { leaseId: "run-a:owner:"+clock+":1", pageVersion: 1 };
  const second = { leaseId: "run-b:owner:"+clock+":2", pageVersion: 1 };
  const query = {kind:"selector",selector:"a"};
  const a = await f.execute({ ...first, command:"all", query });
  await f.execute({ ...first, command:"releaseReferences" });
  assert.equal(f.state().refs.size,0);
  assert.equal((await f.execute({ ...first, command:"all",query })).error.code,"STALE_REF");
  const b = await f.execute({ ...second, command:"all",query });
  await f.execute({ ...first, command:"releaseReferences" });
  assert.equal((await f.execute({ ...first, command:"all",query })).error.code,"STALE_REF");
  assert.equal(await f.execute({ ...second,command:"nativeNodes",ref:b.value[0].ref }),f.nodes[0]);
  assert.equal((await f.execute({ ...second,command:"nativeNodes",ref:a.value[0].ref })).error.code,"STALE_REF");
});

test("real public reference exhaustion retains its exact capacity reason", async () => {
  const f = documentFixture(10001);
  const result = await f.execute({leaseId:"run-full",pageVersion:1,command:"all",query:{kind:"selector",selector:"a"}});
  assert.equal(result.error.code,"QUEUE_FULL");
  assert.equal(result.error.reason,"document_ref_budget_exhausted");
  assert.equal(f.state().refs.size,10000);
});
