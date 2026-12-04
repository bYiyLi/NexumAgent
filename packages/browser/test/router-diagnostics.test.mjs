import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createBrowserRouter } from "../browser-extension/router.js";

function event() {
  const listeners = new Set();
  return { addListener: listener => listeners.add(listener), removeListener: listener => listeners.delete(listener),
    emit: (...args) => { for (const listener of listeners) listener(...args); } };
}
const binding = { bootId: "boot", browserId: "browser", browserSessionId: "session", connectionId: "connection", generation: 1 };

function fixture(t, config = {}) {
  const commands = [], snapshots = [], attached = new Set(config.attached ?? (config.recovering ? [1] : []));
  const onEvent = event(), onCommitted = event(), onDetach = event(), onRemoved = event();
  const closedTabs = new Set();
  let target = { ...binding, tabId: "1", pageVersion: 1 };
  const chrome = {
    runtime: { id: "abcdefghijklmnopabcdefghijklmnop" },
    tabs: {
      onRemoved,
      get: async id => {
        if (closedTabs.has(id)) throw new Error("No tab with id " + id);
        return { id, title: `Page ${id}`, active: true, windowId: 10, status: "complete", url: "https://example.test/page" };
      },
      query: async () => [{ id: 1, active: true, windowId: 10, status: "complete", url: "https://example.test/page" }],
      remove: async tabId => {
        commands.push({ method: "remove", tabId }); closedTabs.add(tabId); attached.delete(tabId);
        onRemoved.emit(tabId); onDetach.emit({ tabId }, "target_closed");
      },
    },
    webNavigation: { onCommitted },
    debugger: {
      onEvent, onDetach,
      attach: async ({ tabId }) => { attached.add(tabId); commands.push({ method: "attach", tabId }); },
      detach: async ({ tabId }) => { attached.delete(tabId); commands.push({ method: "detach", tabId }); },
      getTargets: async () => [...attached].map(tabId => ({ tabId, attached: true })),
      sendCommand: async (source, method, params = {}) => {
        commands.push({ source, method, params });
        const value = await config.send?.(source, method, params, snapshots);
        if (value !== undefined) return value;
        if (method === "Page.startScreenRecording") return { stream: "record-start" };
        if (method === "Page.stopScreenRecording") return { stream: "record-stop" };
        if (method === "IO.read") return { data: "", eof: true };
        return {};
      },
    },
    scripting: { executeScript: async () => [{ frameId: 0, result: { ok: true, value: "complete" } }] },
  };
  const router = createBrowserRouter(chrome, { persistOwned: async records => snapshots.push(structuredClone(records)) });
  router.start(); router.bind(binding);
  t.after(() => router.dispose());
  const open = () => router.openLease({ ...binding, leaseId: "lease", runId: "run", operationId: "open", target });
  const call = async (method, args = {}, config = {}) => {
    const result = await router.dispatch({ ...binding, leaseId: "lease", runId: "run", actionId: crypto.randomUUID(),
      operationId: crypto.randomUUID(), target: config.target ?? target, method, args, budgetMs: config.budgetMs ?? 5000 }, config.signal);
    if (method === "tabs.get") target = result.target;
    return result;
  };
  const initialize = async () => { open(); await call("tabs.get", { id: "1" }); };
  return { router, chrome, commands, snapshots, attached, target: () => target, initialize, call,
    nativeEvent: (method, params) => onEvent.emit({ tabId: 1 }, method, params),
    detach: reason => { attached.delete(1); onDetach.emit({ tabId: 1 }, reason); },
    navigation: () => onCommitted.emit({ tabId: 1, frameId: 0, documentId: "new-document", url: "https://example.test/next" }) };
}

test("recording native starts are preceded by durable intents and Worker recovery closes each control once", async t => {
  const f = fixture(t, { send(_source, method, _params, snapshots) {
    if (method === "Page.startScreenRecording") assert.ok(snapshots.at(-1).some(record => record.screenRecording));
  } });
  await f.initialize();
  await f.call("visual.recording.start", { options: { durationMs: 1000 } });
  const saved = structuredClone(f.snapshots.at(-1));
  assert.ok(saved.some(record => record.screenRecording));
  await f.router.endLease("lease");
  const recovery = fixture(t, { recovering: true });
  const receipts = await recovery.router.recoverOwnedControls(saved);
  assert.equal(receipts[0].receipt.closed, true);
  assert.equal(receipts[0].receipt.unconfirmedControls, undefined);
  assert.equal(recovery.commands.filter(command => command.method === "Page.stopScreenRecording").length, 1);
  const closedStreams = recovery.commands.filter(command => command.method === "IO.close").map(command => command.params.handle);
  assert.deepEqual(closedStreams.sort(), ["record-start", "record-stop"]);
  assert.equal(closedStreams.length, new Set(closedStreams).size);
  assert.ok(recovery.snapshots.at(-1).every(record => !record.screenRecording && !record.streams.length));
  await recovery.router.endLease("lease");
  assert.equal(recovery.commands.filter(command => command.method === "Page.stopScreenRecording").length, 1);
});

test("raw Fetch and typed routes reject conflicting owners in both directions", async t => {
  const f = fixture(t); await f.initialize();
  await f.call("cdp.send", { method: "Fetch.enable", params: {} });
  const before = f.commands.length;
  await assert.rejects(f.call("network.route", { matcher: { urlPattern: "https://example.test/*" }, action: { type: "abort" } }), { code: "CAPABILITY_NOT_ALLOWED" });
  assert.equal(f.commands.length, before);
  await f.call("cdp.send", { method: "Fetch.disable", params: {} });
  await f.call("network.route", { matcher: { urlPattern: "https://example.test/*" }, action: { type: "abort" } });
  const owned = f.commands.length;
  await assert.rejects(f.call("cdp.send", { method: "Fetch.disable", params: {} }), { code: "CAPABILITY_NOT_ALLOWED" });
  assert.equal(f.commands.length, owned);
});

test("typed recording never stops a raw recording", async t => {
  const f = fixture(t); await f.initialize();
  await f.call("cdp.send", { method: "Page.startScreenRecording", params: {} });
  const before = f.commands.filter(command => command.method === "Page.stopScreenRecording").length;
  await assert.rejects(f.call("visual.recording.start", { options: { durationMs: 1000 } }), { code: "INVALID_TARGET" });
  assert.equal(f.commands.filter(command => command.method === "Page.stopScreenRecording").length, before);
  await f.call("cdp.send", { method: "Page.stopScreenRecording", params: {} });
});

test("raw Runtime enable remains shared while disable cannot interrupt managed console capture", async t => {
  const f = fixture(t); await f.initialize();
  await f.call("diagnostics.console", { options: { includeText: true } });
  await f.call("cdp.send", { method: "Runtime.enable", params: {} });
  const before = f.commands.length;
  await assert.rejects(f.call("cdp.send", { method: "Runtime.disable", params: {} }), { code: "CAPABILITY_NOT_ALLOWED" });
  assert.equal(f.commands.length, before);
  f.nativeEvent("Runtime.consoleAPICalled", { type: "log", timestamp: Date.now(), args: [{ type: "string", value: "after rejected disable" }] });
  const result = await f.call("diagnostics.console", { options: { includeText: true } });
  assert.equal(result.entries.at(-1)?.text, "after rejected disable", JSON.stringify({ result, commands: f.commands }));
});

test("Fetch cleanup failure retains the journal and never reports a physically closed lease", async t => {
  let fail = true;
  const f = fixture(t, { send(_source, method) { if (method === "Fetch.disable" && fail) throw new Error("Fetch cleanup unavailable"); } });
  await f.initialize();
  await f.call("network.route", { matcher: { urlPattern: "https://example.test/*" }, action: { type: "abort" } });
  await assert.rejects(f.router.endLease("lease"), { code: "CDP_DISCONNECTED" });
  assert.equal(f.attached.has(1), true);
  assert.ok(f.snapshots.at(-1).some(record => record.tabId === 1 && record.attachmentIntent));
  fail = false;
  const closed = await f.router.endLease("lease");
  assert.equal(closed.closed, true);
  assert.equal(f.attached.size, 0);
});

test("cancelled metrics still disable the Performance domain through its original native attachment", async t => {
  const stop = new AbortController();
  let reads = 0;
  const f = fixture(t, { send(_source, method) {
    if (method === "Performance.getMetrics") {
      if (++reads === 1) return { metrics: [] };
      stop.abort(new Error("cancel metrics observation"));
      return { metrics: [{ name: "TaskDuration", value: 1 }] };
    }
  } });
  await f.initialize();
  await assert.rejects(f.call("performance.metrics", {}, { signal: stop.signal }), /cancel metrics observation/);
  assert.equal(f.commands.filter(command => command.method === "Performance.enable").length, 1);
  assert.equal(f.commands.filter(command => command.method === "Performance.disable").length, 1);
  assert.equal(f.commands.find(command => command.method === "Performance.disable").source.tabId, 1);
  assert.equal(f.attached.has(1), true);
});

test("external detach abandons local diagnostics and reports unconfirmed controls without sending cleanup to the lost target", async t => {
  const f = fixture(t); await f.initialize();
  await f.call("visual.recording.start", { options: { durationMs: 1000 } });
  f.detach("canceled_by_user");
  const before = f.commands.length;
  const result = await f.router.endLease("lease");
  assert.equal(result.closed, true);
  assert.equal(result.unconfirmedControls, true);
  await delay(70);
  assert.equal(f.commands.length, before);
  assert.deepEqual(f.snapshots.at(-1), []);
});

test("managed tab closure stops diagnostics before remove and leaves the Run usable on its other tab", async t => {
  const f = fixture(t); await f.initialize();
  await f.call("visual.recording.start", { options: { durationMs: 1000 } });
  await f.call("tab.close");
  const removed = f.commands.findIndex(command => command.method === "remove");
  assert.ok(f.commands.findIndex(command => command.method === "Page.stopScreenRecording") < removed);
  await f.call("tabs.get", { id: "2" }, { target: { ...binding, tabId: "2", pageVersion: 1 } });
  assert.equal(await f.call("tab.title"), "Page 2");
  const result = await f.router.endLease("lease");
  assert.equal(result.closed, true);
  assert.equal(result.unconfirmedControls, undefined);
});

test("Run end dismisses an observed modal before awaiting native diagnostic cleanup", async t => {
  const native = Promise.withResolvers();
  let dialogOpen = false;
  const f = fixture(t, { async send(_source, method) {
    if (method === "Page.stopScreenRecording" && dialogOpen) await native.promise;
    if (method === "Page.handleJavaScriptDialog") {
      dialogOpen = false; native.resolve();
      f.nativeEvent("Page.javascriptDialogClosed", {});
    }
  } });
  await f.initialize();
  await f.call("visual.recording.start", { options: { durationMs: 1000 } });
  dialogOpen = true;
  f.nativeEvent("Page.javascriptDialogOpening", { type: "prompt", message: "Pending diagnostic modal" });
  try {
    const closed = await Promise.race([
      f.router.endLease("lease"),
      delay(400).then(() => { throw Error("Diagnostic cleanup waited behind its own observed modal."); }),
    ]);
    assert.equal(closed.closed, true);
    assert.equal(dialogOpen, false);
    assert.ok(f.commands.findIndex(command => command.method === "Page.handleJavaScriptDialog") <
      f.commands.findIndex(command => command.method === "Page.stopScreenRecording"));
  } finally { dialogOpen = false; native.resolve(); }
});
