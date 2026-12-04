import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { pageCommand } from "../browser-extension/page.js";
import { BrowserActionError } from "../browser-extension/errors.js";
import { requireBudget } from "../browser-extension/deadline.js";
import { createBrowserRouter } from "../browser-extension/router.js";

function fixture(config = {}) {
  const commands = [], writes = [], listeners = new Map();
  let windowReads = 0;
  const native = createBrowserRouter({
    tabs: { async get(id) { assert.equal(id, 1); return { id: 1, windowId: 1 }; } },
    windows: { async get(id) { assert.equal(id, 1); windowReads++; return { id: 1, focused: true }; } },
  });
  const document = { readyState: "complete", addEventListener: (type, fn) => listeners.set(type, fn),
    removeEventListener: type => listeners.delete(type) };
  let node, version = 1;
  class Input {
    constructor(tagName = "INPUT") {
      Object.assign(this, { nodeType: 1, tagName, ownerDocument: document,
        isConnected: true, children: [], textContent: "", type: "text", _value: "" });
    }
    get value() { return this._value; }
    set value(value) { writes.push(value); this._value = config.rewrite ? value.toUpperCase() : value; }
    get selectedOptions() { return this.options.filter(option => option.selected); }
    getRootNode() { return document; }
    closest() { return null; }
    matches() { return false; }
    getAttribute() { return null; }
    hasAttribute() { return false; }
    contains(other) { return this === other; }
    getBoundingClientRect() { return { x: 10, y: 20, width: 100, height: 30 }; }
    scrollIntoView() {}
    dispatchEvent(event) {
      if (event.type === "input") config.onInput?.(this);
      if (event.type === "change" && config.navigate) version++;
    }
  }
  node = new Input(config.tagName);
  if (config.options) node.options = config.options.map(option => ({ ...option }));
  if (config.checkable) { node.type = "checkbox"; node.checked = false; }
  document.querySelectorAll = selector => selector === "*" || selector === "#field" ? [node] : [];
  document.elementFromPoint = () => node;
  const scope = vm.createContext({ document, crypto, TextEncoder, Uint8Array, Element: Input,
    HTMLInputElement: Input, HTMLTextAreaElement: Input, Event: class { constructor(type) { this.type = type; } },
    location: { href: "https://example.test/" }, setTimeout, clearTimeout,
    getComputedStyle: () => ({ display: "block", visibility: "visible" }) });
  const execute = vm.runInContext(`(${pageCommand.toString()})`, scope);
  const controller = new AbortController();
  const ctx = { started: performance.now(), budgetMs: 60, target: { tabId: "1" },
    lease: { id: "run" }, signal: controller.signal, actionId: "action", operationId: "operation" };
  const router = {
    version: () => version,
    target: () => ({ tabId: "1", pageVersion: version }),
    prepareKeyboardPointer: async () => {},
    prepareInputFocus: async () => {},
    prepareMousePress: value => native.prepareMousePress(value),
    attach: async () => {},
    feedback: () => {},
    recordInteraction: () => {},
    dialog: () => null,
    actionResult: () => ({ ok: true, operationId: "operation", changed: false }),
    delay: async () => {},
    raceClickDialog: async (_ctx, _version, work) => ({ kind: "reply", value: await work() }),
    armWaiter: async () => { commands.push({ command: "armNavigation" }); return { id: "navigation" }; },
    getWaiter: async () => { assert.ok(writes.length); return {}; },
    cancelWaiter: async () => { commands.push({ command: "cancelNavigation" }); },
    waitForCondition: async (_ctx, input) => {
      commands.push({ command: "businessExpectation", condition: input.condition });
      if (config.businessFails) throw new BrowserActionError("TIMEOUT", "Expected page text missing.");
      return { matched: true, snapshot: { root: {} } };
    },
    poll: async (_ctx, predicate) => {
      for (;;) {
        requireBudget(ctx);
        if (await predicate()) return;
        await new Promise(resolve => setTimeout(resolve, 1));
      }
    },
    page: async (_ctx, input) => {
      commands.push(input);
      if (input.command === "snapshot") return { root: {} };
      if (config.readFailure && input.command === "postcondition") throw new BrowserActionError("CDP_DISCONNECTED", "Disconnected.", { dispatched: true, effect: "unknown" });
      const result = JSON.parse(JSON.stringify(await execute({ pageVersion: version, leaseId: "run", ...input })));
      if (!result.ok) throw new BrowserActionError(result.error.code, result.error.message, result.error);
      return result.value;
    },
    send: async (_ctx, method, input) => {
      if (method !== "Input.dispatchMouseEvent") return {};
      if (input.type === "mouseReleased") {
        node.checked = !node.checked;
        writes.push(node.checked);
        listeners.get("click")?.({ isTrusted: true, button: 0, clientX: input.x, clientY: input.y,
          composedPath: () => [node, document] });
      }
      return {};
    },
  };
  ctx.router = router;
  const locator = { query: { kind: "selector", selector: "#field" }, framePath: [] };
  return { ctx, router, commands, writes, controller, node, locator, windowReads: () => windowReads,
    read: input => router.page(ctx, input),
    handle: async (method, args = {}) => {
      ctx.method = method;
      const { routeDefinitions } = await import("../browser-extension/router.js");
      return routeDefinitions.find(route => route.method === method).handle(ctx, { locator, ...args });
    } };
}

test("fill captures the original Ref, mutates once and rereads it before business verification", async () => {
  const f = fixture();
  const result = await f.handle("locator.fill", { value: "typed", options: { expect: { kind: "text", value: "Saved" } } });
  assert.equal(result.matched, true);
  assert.deepEqual(f.writes, ["typed"]);
  const mutation = f.commands.find(command => command.command === "fill");
  const local = f.commands.find(command => command.command === "postcondition");
  assert.equal(local.ref, mutation.ref);
  assert.equal(local.expectedDocumentToken, mutation.expectedDocumentToken);
  assert.equal(mutation.locator, undefined);
  assert.ok(f.commands.indexOf(local) < f.commands.findIndex(command => command.command === "businessExpectation"));
});

test("readonly preflight has no effect, while a page-rewritten value reports unknown without replay", async () => {
  const readonly = fixture();
  readonly.node.readOnly = true;
  await assert.rejects(readonly.handle("locator.fill", { value: "typed" }), { code: "INVALID_TARGET", effect: "none", dispatched: false });
  assert.deepEqual(readonly.writes, []);
  const rewritten = fixture({ rewrite: true });
  await assert.rejects(rewritten.handle("locator.fill", { value: "typed" }), { code: "INPUT_UNCONFIRMED", effect: "unknown", dispatched: true });
  assert.deepEqual(rewritten.writes, ["typed"]);
});

test("a replaced original target cannot borrow a matching replacement's state", async () => {
  const f = fixture({ onInput: node => { node.isConnected = false; } });
  await assert.rejects(f.handle("locator.fill", { value: "typed" }), { code: "INPUT_UNCONFIRMED", effect: "unknown" });
  assert.deepEqual(f.writes, ["typed"]);
});

test("an unmatched element expectation or business expectation never repeats a completed write", async () => {
  const element = fixture();
  await assert.rejects(element.handle("locator.fill", { value: "typed", options: { expect: { kind: "value", value: "later" } } }),
    { code: "EXPECTATION_UNCONFIRMED", effect: "unknown" });
  assert.deepEqual(element.writes, ["typed"]);
  const business = fixture({ businessFails: true });
  await assert.rejects(business.handle("locator.fill", { value: "typed", options: { expect: { kind: "text", value: "Saved" } } }),
    { code: "EXPECTATION_UNCONFIRMED", effect: "unknown" });
  assert.deepEqual(business.writes, ["typed"]);
});

test("select readback compares the original options and returns a verified expectation", async () => {
  const f = fixture({ tagName: "SELECT", options: [{ value: "a", label: "Alpha" }, { value: "b", label: "Beta" }] });
  const result = await f.handle("locator.selectOption", { value: { label: "Beta" }, options: { expect: { kind: "selected", values: ["b"] } } });
  assert.equal(result.matched, true);
  assert.deepEqual(f.node.selectedOptions.map(option => option.value), ["b"]);
  assert.ok(f.commands.filter(command => command.command === "postcondition").every(command => command.ref));
  assert.deepEqual(await f.handle("locator.selectOption", { value: "a" }), ["a"]);
});

test("check actuates once and verifies the exact captured checkbox", async () => {
  const f = fixture({ checkable: true });
  await f.handle("locator.check", { options: { expect: { kind: "checked", checked: true } } });
  assert.deepEqual(f.writes, [true]);
  const result = await f.handle("locator.check");
  assert.equal(result, null);
  assert.deepEqual(f.writes, [true]);
  assert.equal(f.windowReads(), 1, "Only the actual checkbox actuation needs a confirmed native window.");
});

test("cancellation and disconnect during readback preserve uncertainty and never replay input", async () => {
  const cancelled = fixture();
  const stop = new Error("user stopped input");
  cancelled.node.dispatchEvent = () => cancelled.controller.abort(stop);
  await assert.rejects(cancelled.handle("locator.fill", { value: "typed" }), error => error === stop);
  assert.deepEqual(cancelled.writes, ["typed"]);
  const disconnected = fixture({ readFailure: true });
  await assert.rejects(disconnected.handle("locator.fill", { value: "typed" }), { code: "INPUT_UNCONFIRMED", effect: "unknown" });
  assert.deepEqual(disconnected.writes, ["typed"]);
});

test("navigation expectation is armed before the write and cleared after its original local receipt", async () => {
  const f = fixture({ navigate: true });
  const result = await f.handle("locator.fill", { value: "typed", options: { expect: { kind: "navigation" } } });
  assert.equal(result.matched, true);
  assert.ok(f.commands.findIndex(command => command.command === "armNavigation") < f.commands.findIndex(command => command.command === "fill"));
  assert.equal(f.commands.at(-1).command, "cancelNavigation");
  assert.deepEqual(f.writes, ["typed"]);
});
