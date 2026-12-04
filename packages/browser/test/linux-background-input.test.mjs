import assert from "node:assert/strict";
import test from "node:test";
import { createBrowserRouter } from "../browser-extension/router.js";
import { publicError } from "../browser-extension/errors.js";

const binding = { bootId: "boot", browserId: "browser", browserSessionId: "session", connectionId: "connection", generation: 1 };
const denied = { code: "CAPABILITY_NOT_ALLOWED", reason: "background_input_unavailable" };
const press = { type: "mousePressed", button: "left", x: 12, y: 24, clickCount: 1 };
function event() {
  const listeners = new Set();
  return { addListener: fn => listeners.add(fn), removeListener: fn => listeners.delete(fn),
    emit: (...args) => { for (const fn of listeners) fn(...args); } };
}
function fixture(t, options = {}) {
  const calls = [], emitted = [], attached = new Set();
  const tab = { id: 1, windowId: 7, active: true, status: "complete", url: "https://example.test/" };
  const window = { id: 7, focused: options.focused ?? false, state: "normal" };
  let clicks = 0, held = false, queries = 0;
  const chrome = {
    runtime: options.runtime ?? { id: "abcdefghijklmnopabcdefghijklmnop", async getPlatformInfo() { queries++; return { os: options.os ?? "linux" }; } },
    tabs: { onRemoved: event(), onUpdated: event(), onCreated: event(), onActivated: event(),
      async get() { return { ...tab }; }, async query() { return [{ ...tab }]; },
      async update() { throw new Error("A mouse press must not activate a tab"); } },
    windows: { async get(id) { assert.equal(id, 7); return options.getWindow ? options.getWindow(window) : { ...window }; },
      async update() { throw new Error("A mouse press must not focus a window"); } },
    debugger: { onEvent: event(), onDetach: event(),
      async attach({ tabId }) { attached.add(tabId); },
      async detach({ tabId }) { attached.delete(tabId); },
      async getTargets() { return [...attached].map(tabId => ({ tabId, attached: true })); },
      async sendCommand(source, method, params = {}) {
        calls.push({ source, method, params });
        if (method === "Input.dispatchMouseEvent") {
          if (params.type === "mousePressed") { held = true; window.focused = true; }
          if (params.type === "mouseReleased" && held) { held = false; clicks++; }
        }
        await options.send?.({ method, params, window });
        return {};
      } },
  };
  const router = createBrowserRouter(chrome, { emit: value => emitted.push(value) });
  router.start(); router.bind(binding);
  router.openLease({ ...binding, target: { ...binding }, leaseId: "lease", runId: "run" });
  router.page = async (_ctx, input) => input.command === "readyState" ? "complete"
    : input.command === "pointerEnvironment" ? { visibility: "hidden", focused: false }
    : input.command === "inputReceipt" ? input.action === "arm" ? { armed: true, documentToken: "document" } : { observed: clicks }
    : undefined;
  router.axPoint = async () => ({ x: 12, y: 24 });
  router.delay = async () => {};
  t.after(() => router.dispose());
  const call = (method, args = {}, config = {}) => router.dispatch({ ...binding,
    target: router.target("1"), leaseId: "lease", runId: "run", actionId: crypto.randomUUID(), operationId: crypto.randomUUID(),
    method, args, budgetMs: config.budgetMs ?? 1000 }, config.signal, config.onDispatch);
  const mouse = () => calls.filter(value => value.method === "Input.dispatchMouseEvent");
  const input = () => calls.filter(value => value.method.startsWith("Input."));
  const raw = (params, config) => call("cdp.send", { method: "Input.dispatchMouseEvent", params }, config);
  return { router, chrome, tab, window, calls, emitted, call, raw, mouse, input, clicks: () => clicks, queries: () => queries };
}

test("unfocused Linux click, double click, drag, and AX modifiers reject before any native input", async t => {
  for (const [method, args] of [["cua.click", { x: 12, y: 24 }], ["cua.doubleClick", { x: 12, y: 24 }],
    ["cua.drag", { path: [{ x: 12, y: 24 }, { x: 30, y: 40 }] }], ["ax.click", { element: 1, key: "Shift" }]])
    await t.test(method, async t => {
      const f = fixture(t);
      let dispatched = false;
      await assert.rejects(f.call(method, args, { onDispatch: () => { dispatched = true; } }), cause => {
        assert.deepEqual({ code: cause.code, reason: cause.reason }, denied);
        assert.equal(publicError(cause, dispatched).effect, "none");
        return true;
      });
      assert.deepEqual(f.input(), []);
      assert.equal(f.clicks(), 0);
      assert.equal(f.window.focused, false);
      await f.router.endLease("lease");
      assert.deepEqual(f.input(), [], "known rejection must not leave a phantom held button or modifier");
    });
});

test("raw mousePressed/mousedown shares the guard and never journals an unpressed button", async t => {
  const f = fixture(t);
  await assert.rejects(f.raw(press), denied);
  assert.deepEqual(f.input(), []);
  await f.router.endLease("lease");
  assert.deepEqual(f.input(), []);
  assert.equal(f.window.focused, false);
});

test("focused Linux permits real click, double click, drag, and raw press/release", async t => {
  for (const [method, args, presses] of [["cua.click", { x: 12, y: 24 }, 1], ["cua.doubleClick", { x: 12, y: 24 }, 2],
    ["cua.drag", { path: [{ x: 12, y: 24 }, { x: 30, y: 40 }] }, 1]])
    await t.test(method, async t => {
      const f = fixture(t, { focused: true });
      await f.call(method, args);
      assert.equal(f.mouse().filter(value => value.params.type === "mousePressed").length, presses);
      assert.equal(f.clicks(), presses);
      assert.equal(f.queries(), 0, "known focused native window needs no OS guess");
    });
  const f = fixture(t, { focused: true });
  await f.raw(press); await f.raw({ ...press, type: "mouseReleased" });
  assert.deepEqual(f.mouse().map(value => value.params.type), ["mousePressed", "mouseReleased"]);
});

test("known non-Linux background support stays unchanged despite unknown native window metadata", async t => {
  for (const os of ["mac", "win"])
    await t.test(os, async t => {
      const f = fixture(t, { os, getWindow: () => undefined });
      await f.call("cua.click", { x: 12, y: 24 });
      assert.equal(f.clicks(), 1);
      assert.equal(f.queries(), 1);
    });
});

test("a stalled window observation leaves non-Linux input budget and cannot replay after its late reply", async t => {
  const pending = Promise.withResolvers();
  const f = fixture(t, { os: "mac", getWindow: () => pending.promise });
  await f.call("cua.click", { x: 12, y: 24 }, { budgetMs: 160 });
  assert.equal(f.clicks(), 1);
  const count = f.input().length;
  pending.resolve({ ...f.window, focused: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.input().length, count);
  assert.equal(f.clicks(), 1);
});

test("unconfirmed Linux window or native OS cannot fabricate background support", async t => {
  for (const options of [{ getWindow: () => undefined }, { getWindow: () => ({ id: 99, focused: true }) },
    { getWindow: () => { throw new Error("Window unavailable"); } }, { runtime: {} }]) {
    const f = fixture(t, options);
    await assert.rejects(f.raw(press), denied);
    assert.deepEqual(f.input(), []);
  }
});

test("window list fallback checks the target's exact window, not a different focused window", async t => {
  const f = fixture(t);
  delete f.chrome.windows.get;
  f.chrome.windows.getAll = async () => [{ id: 99, focused: true }, { ...f.window }];
  await assert.rejects(f.call("cua.click", { x: 12, y: 24 }), denied);
  assert.deepEqual(f.input(), []);
});

test("each press rechecks focus after movement and preserves dispatched/unknown without a late click", async t => {
  const f = fixture(t, { focused: true, send({ method, params, window }) {
    if (method === "Input.dispatchMouseEvent" && params.type === "mouseMoved") window.focused = false;
  } });
  let dispatched = false;
  await assert.rejects(f.call("cua.click", { x: 12, y: 24 }, { onDispatch: () => { dispatched = true; } }), cause => {
    assert.deepEqual({ code: cause.code, reason: cause.reason }, denied);
    assert.deepEqual({ dispatched: publicError(cause, dispatched).dispatched, effect: publicError(cause, dispatched).effect },
      { dispatched: true, effect: "unknown" });
    return true;
  });
  assert.ok(f.mouse().length > 0);
  assert.ok(f.mouse().every(value => value.params.type === "mouseMoved"));
  assert.equal(f.clicks(), 0);
  await f.router.endLease("lease");
  assert.ok(f.mouse().every(value => value.params.type === "mouseMoved"));
});

test("held button release and terminating cleanup still work after a Linux window loses focus", async t => {
  for (const cleanup of [false, true]) {
    const f = fixture(t, { focused: true });
    await f.raw(press);
    f.window.focused = false;
    if (cleanup) await f.router.endLease("lease");
    else await f.raw({ ...press, type: "mouseReleased" });
    assert.deepEqual(f.mouse().map(value => value.params.type), ["mousePressed", "mouseReleased"]);
    assert.equal(f.window.focused, false);
  }
});

test("cancelled or stalled window metadata cannot later dispatch native input", async t => {
  for (const cancel of [false, true]) {
    const pending = Promise.withResolvers(), entered = Promise.withResolvers(), stop = new AbortController();
    const f = fixture(t, { getWindow() { entered.resolve(); return pending.promise; } });
    const action = f.call("cua.click", { x: 12, y: 24 }, { signal: stop.signal, budgetMs: cancel ? 1000 : 30 });
    await entered.promise;
    if (cancel) stop.abort(new Error("Stop before native input"));
    await assert.rejects(action, cancel ? /Stop before native input/ : denied);
    pending.resolve({ ...f.window, focused: true });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.input(), []);
    assert.equal(f.clicks(), 0);
    assert.equal(f.window.focused, false);
  }
});

test("a required native platform lookup obeys the original deadline without late native input", async t => {
  const pending = Promise.withResolvers();
  const f = fixture(t, { runtime: { getPlatformInfo: () => pending.promise } });
  await assert.rejects(f.call("cua.click", { x: 12, y: 24 }, { budgetMs: 30 }), { code: "TIMEOUT" });
  pending.resolve({ os: "linux" });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.input(), []);
  assert.equal(f.window.focused, false);
});
