import assert from "node:assert/strict";
import test from "node:test";
import { createBrowserRouter } from "../browser-extension/router.js";

const extensionId = "abcdefghijklmnopabcdefghijklmnop";
const ownUrl = `chrome-extension://${extensionId}/options.html`;
const binding = { bootId: "boot", browserId: "browser", browserSessionId: "session", connectionId: "connection", generation: 1 };
const denied = { code: "CAPABILITY_NOT_ALLOWED" };
function event() {
  const listeners = new Set();
  return { addListener: value => listeners.add(value), removeListener: value => listeners.delete(value),
    emit: (...args) => { for (const listener of listeners) listener(...args); } };
}

function fixture(t, config = {}) {
  const calls = [], attached = new Set();
  const tabs = new Map([[1, { id: 1, url: "https://example.test/", title: "Page", active: true, status: "complete", windowId: 1 }],
    [2, { id: 2, url: ownUrl, title: "Options", active: false, status: "complete", windowId: 1 }]]);
  const onEvent = event(), onDetach = event(), onCommitted = event(), onRemoved = event();
  let reads = 0, sequence = 2;
  const chrome = {
    runtime: { id: extensionId },
    tabs: {
      onRemoved, onUpdated: event(), onCreated: event(), onActivated: event(),
      async get(id) { await config.get?.({ id, reads: ++reads, tabs, calls }); return { ...tabs.get(id) }; },
      async query() { return [...tabs.values()].map(tab => ({ ...tab })); },
      async update(id, input) { calls.push({ method: "tabs.update", id, input }); Object.assign(tabs.get(id), input); return { ...tabs.get(id) }; },
      async create(input) { calls.push({ method: "tabs.create", input }); const tab = { ...tabs.get(1), ...input, id: ++sequence }; tabs.set(tab.id, tab); return tab; },
      async remove(id) { calls.push({ method: "tabs.remove", id }); tabs.delete(id); onRemoved.emit(id); },
      async move(id) { calls.push({ method: "tabs.move", id }); return { ...tabs.get(id) }; },
    },
    webNavigation: { onCommitted, async getFrame(input) {
      return config.getFrame?.({ input, tabs }) ?? { documentId: "document", url: tabs.get(input.tabId).url };
    } },
    debugger: {
      onEvent, onDetach,
      async attach(source) { calls.push({ method: "attach", source }); await config.attach?.({ source, tabs }); attached.add(source.tabId); },
      async detach(source) { calls.push({ method: "detach", source }); attached.delete(source.tabId); onDetach.emit(source, "target_closed"); },
      async getTargets() { return [...attached].map(tabId => ({ tabId, attached: true })); },
      async sendCommand(source, method, params = {}) {
        calls.push({ source, method, params });
        const result = await config.send?.({ source, method, params, tabs });
        return result ?? (method === "Runtime.evaluate" ? { result: { value: "ordinary page" } } : {});
      },
    },
    scripting: {
      async executeScript(input) { calls.push({ method: "executeScript", input }); return [{ frameId: 0, result: { ok: true, value: 1 } }]; },
    },
  };
  const router = createBrowserRouter(chrome, { persistOwned: config.persistOwned, visual: config.visual });
  router.start(); router.bind(binding);
  router.openLease({ ...binding, leaseId: "lease", runId: "run", target: { ...binding } });
  t.after(() => router.dispose());
  const call = (method, args = {}, id = "1") => router.dispatch({ ...binding,
    leaseId: "lease", runId: "run", actionId: crypto.randomUUID(), operationId: crypto.randomUUID(),
    target: router.target(id), method, args, budgetMs: 5000 });
  return { router, chrome, tabs, calls, attached, call, onCommitted };
}

test("own current, pending, and blob-origin pages cannot evaluate or inject", async t => {
  for (const value of [{ url: ownUrl }, { pendingUrl: ownUrl }, { url: `blob:chrome-extension://${extensionId}/document` },
    { url: `CHROME-EXTENSION://${extensionId.toUpperCase()}/options.html` }]) {
    const f = fixture(t);
    Object.assign(f.tabs.get(1), value);
    await assert.rejects(f.call("tab.evaluate", { expression: "true" }), denied);
    assert.equal(f.calls.filter(call => ["attach", "Runtime.evaluate", "executeScript"].includes(call.method)).length, 0);
  }
});

test("metadata discovery and synchronous lease admission do not grant control over Options", async t => {
  const f = fixture(t);
  assert.equal((await f.call("tabs.get", { id: "2" }, undefined)).url, ownUrl);
  const opened = f.router.openLease({ ...binding, leaseId: "metadata", runId: "metadata", target: f.router.target("2") });
  assert.equal(opened.leaseId, "metadata");
  await assert.rejects(f.router.dispatch({ ...binding, leaseId: "metadata", runId: "metadata", target: f.router.target("2"),
    actionId: "metadata-evaluate", operationId: "metadata-evaluate", method: "tab.evaluate", args: { expression: "true" }, budgetMs: 1000 }), denied);
  assert.equal(f.attached.size, 0);
});

test("explicit claims and management mutations check their actual tab", async t => {
  const f = fixture(t);
  for (const [method, args] of [["user.claimTab", { id: "2" }], ["tabs.select", { id: "2" }],
    ["management.tabs.update", { id: "2", pinned: true }], ["management.tabs.move", { id: "2", index: 0 }]])
    await assert.rejects(f.call(method, args, undefined), denied);
  assert.equal(f.calls.filter(call => call.method.startsWith("tabs.")).length, 0);
});

test("explicit creation and navigation to own extension fail before native dispatch", async t => {
  const f = fixture(t);
  for (const [method, args] of [["tabs.new", { url: ownUrl }], ["tabs.createTemporary", { url: ownUrl }],
    ["tab.navigate", { url: ownUrl }], ["cdp.send", { method: "Page.navigate", params: { url: ownUrl } }],
    ["cdp.send", { method: "Target.createTarget", params: { url: ownUrl } }]])
    await assert.rejects(f.call(method, args), denied);
  assert.equal(f.calls.length, 0);
});

test("raw deferred document scripts cannot be registered before a later Options navigation", async t => {
  const f = fixture(t);
  for (const [method, params] of [["Page.addScriptToEvaluateOnNewDocument", { source: "true" }],
    ["Page.addScriptToEvaluateOnLoad", { scriptSource: "true" }], ["Page.reload", { scriptToEvaluateOnLoad: "true" }]])
    await assert.rejects(f.call("cdp.send", { method, params }), denied);
  assert.equal(f.calls.length, 0);
});

test("ordinary pages, other extension origins, and immediate CDP evaluation retain behavior", async t => {
  const f = fixture(t);
  assert.equal(await f.call("tab.evaluate", { expression: "true" }), "ordinary page");
  f.tabs.get(1).url = "chrome-extension://ponmlkjihgfedcbaponmlkjihgfedcba/page.html";
  assert.equal(await f.call("tab.evaluate", { expression: "true" }), "ordinary page");
  assert.equal(f.calls.filter(call => call.method === "Runtime.evaluate").length, 2);
});

test("an already attached tab is checked again after navigation to Options", async t => {
  const f = fixture(t);
  await f.call("cdp.send", { method: "Runtime.enable", params: {} });
  f.tabs.get(1).pendingUrl = ownUrl;
  await assert.rejects(f.call("tab.evaluate", { expression: "true" }), denied);
  assert.equal(f.calls.filter(call => call.method === "Runtime.evaluate").length, 0);
});

test("navigation while native attach is pending rejects execution and releases that attachment", async t => {
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  const f = fixture(t, { async attach() { entered.resolve(); await resume.promise; } });
  const action = f.call("tab.evaluate", { expression: "true" });
  await entered.promise;
  f.tabs.get(1).url = ownUrl;
  resume.resolve();
  await assert.rejects(action, denied);
  assert.equal(f.calls.filter(call => ["Page.enable", "Runtime.evaluate"].includes(call.method)).length, 0);
  assert.equal(f.attached.size, 0);
  assert.equal(f.calls.filter(call => call.method === "detach").length, 1);
});

test("queued execution rechecks the actual page when its turn begins", async t => {
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  const f = fixture(t, { async send({ method }) { if (method === "Runtime.evaluate") { entered.resolve(); await resume.promise; } } });
  const first = f.call("tab.evaluate", { expression: "true" });
  await entered.promise;
  const second = f.call("tab.evaluate", { expression: "true" });
  f.tabs.get(1).pendingUrl = ownUrl;
  resume.resolve();
  assert.equal(await first, "ordinary page");
  await assert.rejects(second, denied);
  assert.equal(f.calls.filter(call => call.method === "Runtime.evaluate").length, 1);
});

test("owned key release and debugger detach remain available after Options navigation", async t => {
  const f = fixture(t);
  await f.call("cdp.send", { method: "Input.dispatchKeyEvent", params: { type: "keyDown", key: "Shift", code: "ShiftLeft" } });
  f.tabs.get(1).url = ownUrl;
  await assert.rejects(f.call("cdp.send", { method: "Runtime.evaluate", params: { expression: "true" } }), denied);
  const receipt = await f.router.endLease("lease");
  assert.equal(receipt.closed, true);
  assert.ok(f.calls.some(call => call.method === "Input.dispatchKeyEvent" && call.params.type === "keyUp"));
  assert.equal(f.attached.size, 0);
});

test("storage's direct injection checks current and pending URLs after its native frame lookup", async t => {
  const f = fixture(t, { getFrame({ tabs }) {
    const previous = tabs.get(1).url;
    tabs.get(1).pendingUrl = ownUrl;
    return { documentId: "document", url: previous };
  } });
  await assert.rejects(f.call("storage.keys", { area: "local" }), denied);
  assert.equal(f.calls.filter(call => call.method === "executeScript").length, 0);
});

test("metadata reads do not decorate an own extension document", async t => {
  const visualCalls = [];
  const f = fixture(t, { visual: { trackTab: async () => visualCalls.push("track"),
    beforeAction: async () => visualCalls.push("before"), dispose: async () => {} } });
  assert.equal(await f.call("tab.title", {}, "2"), "Options");
  assert.equal(await f.call("tab.url", {}, "2"), ownUrl);
  assert.deepEqual(visualCalls, []);
});

test("a navigation after Page.enable is checked before the requested CDP command", async t => {
  const f = fixture(t, { send({ method, tabs }) { if (method === "Page.enable") tabs.get(1).pendingUrl = ownUrl; } });
  await assert.rejects(f.call("tab.evaluate", { expression: "true" }), denied);
  assert.equal(f.calls.filter(call => call.method === "Runtime.evaluate").length, 0);
});
