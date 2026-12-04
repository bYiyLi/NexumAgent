import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { pageCommand } from "../browser-extension/page.js";
import { framePage } from "../browser-extension/frames.js";

function pageFixture() {
  const document = { visibilityState: "visible", hasFocus: () => true };
  const nodes = [];
  let hit;
  const effects = [];
  const make = (tagName, attributes = {}, root = document) => {
    const node = {
      nodeType: 1, tagName, ownerDocument: document, isConnected: true,
      parentElement: null, children: [], type: "text",
      getRootNode: () => root,
      getAttribute: name => attributes[name] ?? null,
      hasAttribute: name => Object.hasOwn(attributes, name),
      closest: () => null,
      contains(other) { return this === other; },
      matches: () => false,
      getBoundingClientRect: () => ({ x: 20, y: 40, width: 100, height: 30 }),
      scrollIntoView: () => effects.push("scroll"),
      focus: () => effects.push("focus"),
      dispatchEvent: () => effects.push("event"),
    };
    nodes.push(node);
    return node;
  };
  document.querySelectorAll = selector => selector === "*" ? nodes.filter(node => node.getRootNode() === document)
    : nodes.filter(node => selector === `${node.tagName.toLowerCase()}[id="${node.getAttribute("id")}"]`);
  document.elementFromPoint = () => hit;
  const scope = vm.createContext({
    document, crypto, TextEncoder, Uint8Array, Element: class {},
    innerWidth: 800, innerHeight: 600,
    getComputedStyle: node => ({ display: node.hidden ? "none" : "block", visibility: "visible" }),
  });
  const execute = vm.runInContext(`(${pageCommand.toString()})`, scope);
  const read = async (input = {}) => JSON.parse(JSON.stringify(await execute({
    command: "keyboardTarget", pageVersion: 1, leaseId: "keyboard", ...input,
  })));
  return { document, make, read, effects, setHit: node => { hit = node; } };
}

test("keyboard target observes exact editable focus without focus, scroll, input, or secret values", async () => {
  const f = pageFixture();
  const input = f.make("INPUT", { id: "field" });
  input.value = "PRIVATE_TYPED_VALUE";
  f.document.activeElement = input;
  f.setHit(input);
  const target = await f.read();
  assert.equal(target.ok, true);
  assert.deepEqual(target.value.point, { x: 70, y: 55 });
  assert.deepEqual(target.value.rect, { x: 20, y: 40, width: 100, height: 30 });
  assert.match(target.value.ref, /^r_keyboard_1_/);
  assert.equal(typeof target.value.documentToken, "string");
  assert.doesNotMatch(JSON.stringify(target), /PRIVATE_TYPED_VALUE/);
  assert.deepEqual(f.effects, []);
  assert.deepEqual(await f.read({ command: "pointerEnvironment" }), {
    ok: true, value: { visibility: "visible", focused: true },
  });
});

test("keyboard target enters an open shadow focus and respects the actual outer hit", async () => {
  const f = pageFixture();
  const host = f.make("DIV");
  const shadow = { mode: "open", host };
  host.shadowRoot = shadow;
  const editable = f.make("DIV", {}, shadow);
  editable.isContentEditable = true;
  shadow.activeElement = editable;
  shadow.querySelectorAll = () => [editable];
  shadow.elementFromPoint = () => editable;
  host.contains = node => node === host || node === editable;
  f.document.activeElement = host;
  f.setHit(host);
  assert.deepEqual((await f.read()).value.point, { x: 70, y: 55 });
  f.setHit(f.make("DIV"));
  assert.equal((await f.read()).value, null);
  assert.deepEqual(f.effects, []);
});

test("focused frame traversal returns only a selector verified against the exact native owner", async () => {
  const f = pageFixture();
  const frame = f.make("IFRAME", { id: "child" });
  f.document.activeElement = frame;
  const target = await f.read();
  assert.equal(target.value.frameSelector, 'iframe[id="child"]');
  assert.equal(target.value.point, undefined);
  f.make("IFRAME", { id: "child" });
  assert.equal((await f.read()).value, null);
});

test("implicit keyboard follow omits noneditable, readonly, hidden, blocked, and detached targets", async () => {
  const f = pageFixture();
  for (const tag of ["BODY", "BUTTON", "SELECT"]) {
    const node = f.make(tag);
    f.document.activeElement = node;
    f.setHit(node);
    assert.equal((await f.read()).value, null);
  }
  const input = f.make("TEXTAREA");
  f.document.activeElement = input;
  f.setHit(input);
  for (const property of ["readOnly", "hidden", "disabled"]) {
    input[property] = true;
    assert.equal((await f.read()).value, null);
    input[property] = false;
  }
  const parent = f.make("DIV", { "aria-hidden": "true" });
  input.parentElement = parent;
  assert.equal((await f.read()).value, null);
  input.parentElement = null;
  input.getBoundingClientRect = () => ({ x: 900, y: 40, width: 100, height: 30 });
  assert.equal((await f.read()).value, null);
  input.isConnected = false;
  assert.equal((await f.read()).value, null);
  assert.deepEqual(f.effects, []);
});

test("explicit keyboard targets retain existing uniqueness and fixed-reference checks", async () => {
  const f = pageFixture();
  const button = f.make("BUTTON", { id: "submit" });
  f.setHit(button);
  const query = { kind: "selector", selector: 'button[id="submit"]' };
  const target = await f.read({ query });
  assert.deepEqual(target.value.point, { x: 70, y: 55 });
  assert.equal((await f.read({ ref: target.value.ref, leaseId: "another-run" })).error.code, "STALE_REF");
  f.make("BUTTON", { id: "submit" });
  assert.equal((await f.read({ query })).error.code, "AMBIGUOUS_TARGET");
  assert.deepEqual(f.effects, []);
});

function frameFixture() {
  const calls = [], released = [];
  let focused = true, hit = true;
  const router = {
    enableFrameTargets: async () => {},
    send: async (_ctx, method) => {
      assert.equal(method, "Page.getFrameTree");
      return { frameTree: { frame: { id: "top" } } };
    },
    version: () => 1,
    referenceLease: () => "keyboard",
    noteFrameParent: () => {},
    releaseFrameObject: async (_ctx, frameId, objectId) => released.push({ frameId, objectId }),
    frameSend: async (_ctx, frameId, method, params) => {
      calls.push({ frameId, method, params });
      if (method === "Page.createIsolatedWorld") return { executionContextId: frameId === "top" ? 1 : 2 };
      if (method === "DOM.describeNode") return { node: { frameId: params.objectId === "top-owner" ? "child" : "nested" } };
      assert.equal(method, "Runtime.callFunctionOn");
      const command = params.arguments[0].value.command;
      if (command === "frameOwner") return { result: { subtype: "node", objectId: `${frameId}-owner` } };
      const value = command === "frameGeometry"
        ? frameId === "top" ? { x: 100, y: 50, scaleX: 2, scaleY: 2 } : { x: 20, y: 10, scaleX: 1, scaleY: 1 }
        : command === "frameHit" ? hit
        : command === "frameFocus" ? focused
        : { ref: "native-ref", documentToken: "native-document", point: { x: 5, y: 6 }, rect: { x: 0, y: 0, width: 30, height: 10 } };
      return { result: { value: { ok: true, value } } };
    },
  };
  const ctx = { router, target: { tabId: "1" }, started: performance.now(), budgetMs: 1000 };
  return {
    calls, released,
    read: (payload = {}) => framePage(ctx, { command: "keyboardTarget", ...payload }, ["#child", "#nested"]),
    setFocused: value => { focused = value; }, setHit: value => { hit = value; },
  };
}

test("keyboard frame geometry maps nested coordinates without paint waits or native pointer input", async () => {
  const f = frameFixture();
  const target = await f.read();
  assert.deepEqual(target.point, { x: 150, y: 82 });
  assert.deepEqual(target.framePoint, { x: 5, y: 6 });
  assert.deepEqual(target.rect, { x: 140, y: 70, width: 60, height: 20 });
  assert.equal(target.frameId, "nested");
  assert.equal(f.released.length, 2);
  assert.ok(f.calls.every(call => !call.method.startsWith("Input.")));
});

test("implicit frame follow stops when an ancestor loses focus or covers the target and releases handles", async () => {
  const f = frameFixture();
  f.setFocused(false);
  assert.equal(await f.read(), null);
  assert.equal(f.released.length, 2);
  const explicit = await f.read({ ref: "native-ref" });
  assert.deepEqual(explicit.point, { x: 150, y: 82 });
  f.setHit(false);
  assert.equal(await f.read({ ref: "native-ref" }), null);
  assert.equal(f.released.length, 6);
});
