import assert from "node:assert/strict";
import test from "node:test";
import { createBrowserRouter, routeDefinitions } from "../browser-extension/router.js";
import { requireBudget } from "../browser-extension/deadline.js";

const route = name => routeDefinitions.find(value => value.method === name).handle;
function fixture({ visual = true, budgetMs = 1000, keyboardTarget } = {}) {
  const calls = [], pointers = [];
  const router = createBrowserRouter({ runtime: { getPlatformInfo: async () => ({ os: "mac" }) } }, { ...(visual ? { visual: {} } : {}) });
  const ctx = { router, started: performance.now(), budgetMs, signal: new AbortController().signal,
    lease: { id: "lease", keys: new Map() }, target: { tabId: "1" }, interaction: { timeline: [] } };
  router.prepareInputFocus = async () => calls.push("inputFocus");
  router.preparePointer = async (_ctx, point) => pointers.push(point);
  router.feedback = () => {};
  router.waitForLoadState = async () => { throw new Error("Visual targeting must not wait for full load"); };
  router.poll = async () => { throw new Error("Visual targeting must not poll actionability"); };
  router.attach = async () => { throw new Error("Visual targeting must not attach for page resolution"); };
  router.page = async (_ctx, input) => {
    requireBudget(ctx);
    calls.push(input.command);
    if (input.command === "writeTarget") return { ref: "fixed", documentToken: "document", condition: { kind: "value", value: "text" } };
    if (input.command === "keyboardTarget") return keyboardTarget?.(input) ?? { point: { x: 70, y: 55 } };
    if (input.command === "fill") return { verified: true };
    if (input.command === "focus") return { ref: "focused-node", documentToken: "focused-document", frameId: "frame" };
    if (input.command === "assertFocus" || input.command === "postcondition") return true;
    throw new Error(`Unexpected page command: ${input.command}`);
  };
  return { router, ctx, calls, pointers };
}

test("visual fill uses one fixed-node observation and never waits for a loading page", async () => {
  const f = fixture();
  await route("locator.fill")(f.ctx, { locator: { query: { kind: "selector", selector: "#field" } }, value: "text" });
  assert.deepEqual(f.calls, ["writeTarget", "keyboardTarget", "fill", "postcondition"]);
  assert.deepEqual(f.pointers, [{ x: 70, y: 55 }]);
});

test("an unavailable coordinate keeps the original fill target and input behavior", async () => {
  const f = fixture({ keyboardTarget() { throw Object.assign(new Error("No box"), { code: "INVALID_TARGET" }); } });
  await route("locator.fill")(f.ctx, { locator: { query: { kind: "selector", selector: "#field" } }, value: "text" });
  assert.ok(f.calls.includes("fill"));
  assert.deepEqual(f.pointers, []);
});

test("a stalled visual probe cannot consume the fill budget or publish a late pointer", async () => {
  const result = Promise.withResolvers();
  const f = fixture({ budgetMs: 400, keyboardTarget: () => result.promise });
  await route("locator.fill")(f.ctx, { ref: "field", value: "text" });
  assert.ok(f.calls.includes("fill"));
  requireBudget(f.ctx);
  result.resolve({ point: { x: 999, y: 999 } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.pointers, []);
});

test("locator typing observes its confirmed focused node after the original focus", async () => {
  let observed;
  const f = fixture({ keyboardTarget(input) { observed = input; return { point: { x: 40, y: 60 } }; } });
  f.router.send = async (_ctx, method) => f.calls.push(method);
  await route("locator.type")(f.ctx, { locator: { query: { kind: "selector", selector: "#field" }, framePath: ["#child"] }, value: "a" });
  assert.ok(f.calls.indexOf("focus") < f.calls.indexOf("keyboardTarget"));
  assert.equal(observed.ref, "focused-node");
  assert.equal(observed.expectedDocumentToken, "focused-document");
  assert.deepEqual(observed.framePath, ["#child"]);
  assert.ok(f.calls.every(method => method !== "Input.dispatchMouseEvent"));
});

test("AX focus and text input survive missing visual box without extra scroll or mouse input", async () => {
  for (const visual of [false, true]) {
    const f = fixture({ visual });
    f.router.axReference = () => ({ backendNodeId: 100 });
    f.router.axPoint = async () => { throw new Error("Pointer preflight must not run"); };
    f.router.send = async (_ctx, method) => {
      f.calls.push(method);
      if (method === "DOM.getBoxModel") throw Object.assign(new Error("No box"), { code: "INVALID_TARGET" });
      return {};
    };
    await route("ax.typeText")(f.ctx, { elementIndex: 1, text: "text" });
    assert.ok(f.calls.includes("DOM.focus"));
    assert.ok(f.calls.includes("Input.insertText"));
    assert.ok(f.calls.every(method => !["DOM.scrollIntoViewIfNeeded", "Input.dispatchMouseEvent"].includes(method)));
    assert.equal(f.calls.includes("DOM.getBoxModel"), visual);
  }
});

test("AX focus preserves original focus errors while visual box errors remain optional", async () => {
  const f = fixture();
  f.router.axReference = () => ({ backendNodeId: 100 });
  f.router.send = async (_ctx, method) => { throw Object.assign(new Error(method), { code: "FOCUS_FAILED" }); };
  await assert.rejects(f.router.axFocus(f.ctx, 1), { code: "FOCUS_FAILED" });
});

test("AX setValue uses its existing node box without extra focus, scroll, or mouse events", async () => {
  const f = fixture();
  f.router.axReference = () => ({ backendNodeId: 100 });
  f.router.send = async (_ctx, method) => { f.calls.push(method); return { model: { border: [10, 20, 30, 20, 30, 40, 10, 40] } }; };
  f.router.axNodeCommand = async (_ctx, index, input) => { f.calls.push(input.command); assert.equal(index, 1); };
  await route("ax.setValue")(f.ctx, { elementIndex: 1, value: "text" });
  assert.deepEqual(f.pointers, [{ x: 20, y: 30 }]);
  assert.deepEqual(f.calls, ["DOM.getBoxModel", "setValue"]);
});

test("AX paste follows its explicit target or confirmed editable focus without adding mouse events", async () => {
  for (const elementIndex of [1, null]) {
    const f = fixture();
    f.router.axReference = () => ({ backendNodeId: 100 });
    f.router.send = async (_ctx, method) => {
      f.calls.push(method);
      return method === "DOM.getBoxModel" ? { model: { border: [10, 20, 30, 20, 30, 40, 10, 40] } } : {};
    };
    f.router.clipboardPage = async (_ctx, input) => f.calls.push(`clipboard:${input.command}`);
    await route("ax.paste")(f.ctx, { elementIndex, text: "text" });
    assert.equal(f.pointers.length, 1);
    assert.equal(f.calls.includes("DOM.focus"), elementIndex !== null);
    assert.ok(f.calls.includes("clipboard:commit"));
    assert.ok(f.calls.includes("Input.dispatchKeyEvent"));
    assert.ok(f.calls.every(method => !["DOM.scrollIntoViewIfNeeded", "Input.dispatchMouseEvent"].includes(method)));
  }
});
