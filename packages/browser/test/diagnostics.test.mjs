import test from "node:test";
import assert from "node:assert/strict";
import { createDiagnosticsController, diagnosticText, diagnosticUrl } from "../browser-extension/diagnostics.js";

function fixture(options = {}) {
  const calls = [], snapshots = [], timers = new Map(), cleared = [];
  const lease = { id: "lease", runId: "run" };
  const target = { bootId: "boot", browserId: "browser", browserSessionId: "session", generation: 1,
    controlEpoch: "epoch", tabId: "1", pageVersion: 1 };
  let now = 0, wallNow = 1000, timerId = 0, failPersist = false;
  const controller = createDiagnosticsController({
    send: async (ctx, method, params) => {
      calls.push({ method, params });
      await options.onSend?.(ctx, method, params);
      return {};
    },
    persist: async () => {
      if (failPersist) throw new Error("persist failed");
      snapshots.push([...lease.diagnosticIntents ?? []].map(([id, value]) => [id, { ...value }]));
    },
    clock: () => now,
    wallClock: () => wallNow,
    setTimer: (fn, duration) => { const id = timerId++; timers.set(id, { fn, duration }); return id; },
    clearTimer: id => { cleared.push(id); timers.delete(id); },
  });
  const ctx = { lease, target, signal: new AbortController().signal, router: { target: () => ({ ...target }) } };
  const event = (method, params, source = { tabId: 1 }, owner = lease, current = { ...target }) =>
    controller.event(owner, source, method, { timestamp: wallNow, ...params }, current);
  return { controller, ctx, lease, target, event, calls, snapshots, timers, cleared,
    setNow(value) { now = value; }, setWallClock(value) { wallNow = value; }, failPersist(value) { failPersist = value; } };
}

test("diagnostics default buffers retain metadata without console values or object previews", async () => {
  const f = fixture();
  await f.controller.console(f.ctx);
  f.event("Runtime.consoleAPICalled", {
    type: "warning", timestamp: 1234,
    args: [{ type: "string", value: "PRIVATE_INPUT_VALUE" },
      { type: "object", description: "SECRET_OBJECT", preview: { properties: [{ name: "password", value: "secret" }] } }],
    stackTrace: { callFrames: [{ url: "https://user:pass@example.com/app.js?token=SECRET#private", lineNumber: 3, columnNumber: 4, functionName: "SECRET_FN" }] },
  });
  const result = await f.controller.console(f.ctx);
  assert.equal(result.entries[0].level, "warn");
  assert.equal(result.entries[0].timestamp, 1234);
  assert.deepEqual(result.entries[0].argumentTypes, ["string", "object"]);
  assert.equal(result.entries[0].textRedacted, true);
  assert.equal(result.entries[0].location.url, "https://example.com/app.js");
  assert.ok(!JSON.stringify(result).includes("PRIVATE_INPUT_VALUE"));
  assert.ok(!JSON.stringify(result).includes("SECRET"));
  assert.deepEqual(f.calls, [{ method: "Runtime.enable", params: {} }]);
  assert.deepEqual(f.snapshots[0], [[1, { runtimeEnabled: true, traceActive: false }]]);
});

test("explicit new console text is redacted and previously omitted text cannot be recovered", async () => {
  const f = fixture();
  await f.controller.console(f.ctx);
  f.event("Runtime.consoleAPICalled", { type: "log", args: [{ type: "string", value: "NOT_RETAINED" }] });
  await f.controller.console(f.ctx, { includeText: true });
  f.event("Runtime.consoleAPICalled", { type: "info", args: [
    { type: "string", value: 'hello password="P4SS" token=SECRET Bearer ABCDEF https://u:p@example.com/path?api_key=VALUE#fragment' },
    { type: "object", description: "MUST_NOT_EXPAND" },
  ] });
  const result = await f.controller.console(f.ctx, { includeText: true });
  assert.equal(result.entries[0].text, undefined);
  assert.match(result.entries[1].text, /^hello /);
  for (const secret of ["NOT_RETAINED", "P4SS", "SECRET", "ABCDEF", "VALUE", "fragment", "MUST_NOT_EXPAND"])
    assert.ok(!JSON.stringify(result).includes(secret));
  assert.equal(result.entries[1].textRedacted, true);
  const hidden = await f.controller.console(f.ctx);
  assert.equal(hidden.entries[1].text, undefined);
  assert.equal(hidden.entries[1].textRedacted, true);
});

test("error summaries omit exception objects, sanitize stack locations and record revocation as a new event", async () => {
  const f = fixture();
  await f.controller.errors(f.ctx, { includeText: true });
  f.event("Runtime.exceptionThrown", { timestamp: 1004, exceptionDetails: {
    exceptionId: 7, text: "Uncaught token=PRIVATE", exception: { description: "PRIVATE_EXCEPTION_OBJECT" },
    stackTrace: { callFrames: [{ url: "https://example.com/code.js?password=PRIVATE", lineNumber: 8, columnNumber: 2, functionName: "PRIVATE_FUNCTION" }] },
  } });
  const first = await f.controller.errors(f.ctx, { includeText: true });
  assert.equal(first.entries[0].exceptionId, 7);
  assert.equal(first.entries[0].stack[0].url, "https://example.com/code.js");
  assert.ok(!JSON.stringify(first).includes("PRIVATE"));
  f.event("Runtime.exceptionRevoked", { exceptionId: 7, reason: "PRIVATE_REASON" });
  const next = await f.controller.errors(f.ctx, { cursor: first.nextCursor });
  assert.equal(next.entries.length, 1);
  assert.equal(next.entries[0].revoked, true);
  assert.equal(next.entries[0].exceptionId, 7);
  assert.ok(!JSON.stringify(next).includes("PRIVATE"));
});

test("Runtime replay cannot opt old console or exception text into the new subscription", async () => {
  let f;
  f = fixture({ onSend: async () => {
    f.event("Runtime.consoleAPICalled", { timestamp: 900, type: "log", args: [{ type: "string", value: "PREVIOUS_RUN_CONSOLE" }] });
    f.event("Runtime.exceptionThrown", { timestamp: 900, exceptionDetails: { exceptionId: 1, text: "PREVIOUS_RUN_ERROR" } });
  } });
  const initial = await f.controller.console(f.ctx, { includeText: true });
  assert.deepEqual(initial.entries, []);
  await f.controller.errors(f.ctx, { includeText: true });
  f.setWallClock(1001);
  f.event("Runtime.consoleAPICalled", { type: "log", args: [{ type: "string", value: "NEW_CONSOLE" }] });
  f.event("Runtime.exceptionThrown", { exceptionDetails: { exceptionId: 2, text: "NEW_ERROR" } });
  const consolePage = await f.controller.console(f.ctx, { includeText: true });
  const errors = await f.controller.errors(f.ctx, { includeText: true });
  assert.equal(consolePage.entries[0].text, "NEW_CONSOLE");
  assert.equal(errors.entries[0].text, "NEW_ERROR");
  assert.ok(!JSON.stringify({ consolePage, errors }).includes("PREVIOUS_RUN"));
});

test("diagnostics cursors page exactly and reject another Run, channel, document and control epoch", async () => {
  const f = fixture();
  await f.controller.console(f.ctx);
  for (let i = 0; i < 5; i++) f.event("Runtime.consoleAPICalled", { type: i === 4 ? "error" : "log", args: [] });
  const first = await f.controller.console(f.ctx, { limit: 2 });
  assert.deepEqual(first.entries.map(e => e.id), ["1", "2"]);
  assert.equal(first.hasMore, true);
  const second = await f.controller.console(f.ctx, { cursor: first.nextCursor, limit: 2 });
  assert.deepEqual(second.entries.map(e => e.id), ["3", "4"]);
  const filtered = await f.controller.console(f.ctx, { cursor: second.nextCursor, levels: ["info"] });
  assert.equal(filtered.entries.length, 0);
  assert.equal(filtered.hasMore, false);
  assert.equal((await f.controller.console(f.ctx, { cursor: filtered.nextCursor })).entries.length, 0);
  await assert.rejects(f.controller.errors(f.ctx, { cursor: first.nextCursor }), { code: "STALE_REF" });
  const other = { ...f.ctx, lease: { id: "other", runId: "other" } };
  await assert.rejects(f.controller.console(other, { cursor: first.nextCursor }), { code: "STALE_REF" });
  f.target.pageVersion++;
  f.event("Runtime.consoleAPICalled", { type: "log", args: [] });
  await assert.rejects(f.controller.console(f.ctx, { cursor: first.nextCursor }), { code: "STALE_REF" });
  assert.equal((await f.controller.console(f.ctx)).entries.length, 1);
  f.target.controlEpoch = "new-epoch";
  await assert.rejects(f.controller.console(f.ctx, { cursor: first.nextCursor }), { code: "STALE_REF" });
});

test("bounded diagnostics report discarded history and reject unbounded or unknown input", async () => {
  const f = fixture();
  await f.controller.console(f.ctx);
  for (let i = 0; i < 1005; i++) f.event("Runtime.consoleAPICalled", { type: "log", args: [] });
  const result = await f.controller.console(f.ctx, { limit: 200 });
  assert.equal(result.entries.length, 200);
  assert.equal(result.truncated, true);
  assert.equal(result.entries[0].id, "6");
  for (const input of [{ limit: 0 }, { limit: 201 }, { levels: ["all"] }, { includeText: 1 }, { extra: true }])
    await assert.rejects(f.controller.console(f.ctx, input), { code: "INVALID_ARGUMENT" });
  await assert.rejects(f.controller.console(f.ctx, { cursor: "invalid" }), { code: "INVALID_ARGUMENT" });
});

test("target event trace produces a real bounded Chrome Trace document without other targets or page content", async () => {
  const f = fixture();
  const descriptor = await f.controller.traceStart(f.ctx, { maxDurationMs: 1000, maxBytes: 2048 });
  assert.equal(descriptor.source, "target-cdp-events");
  f.setNow(4);
  f.event("Page.frameStartedLoading", { frameId: "FRAME_ID" });
  f.event("Runtime.consoleAPICalled", { type: "error", args: [{ type: "string", value: "PRIVATE_CONSOLE" }] });
  f.event("Runtime.exceptionThrown", { exceptionDetails: { exceptionId: 5, text: "PRIVATE_ERROR" } });
  f.event("Page.frameNavigated", { frame: { url: "https://secret.example/token/PRIVATE_URL" } }, { tabId: 2 });
  f.event("Page.frameNavigated", {}, { tabId: 1 }, { id: "other" });
  f.event("Page.frameNavigated", {}, { tabId: 1, sessionId: "other-frame" });
  f.event("Tracing.dataCollected", { value: [{ PRIVATE_GLOBAL: true }] });
  const artifact = await f.controller.traceStop(f.ctx);
  assert.equal(artifact.mimeType, "application/json");
  assert.equal(artifact.name, "nexum-target-trace.json");
  const trace = JSON.parse(artifact.text);
  assert.deepEqual(trace.traceEvents.map(e => e.name), ["Page.frameStartedLoading", "Runtime.consoleAPICalled", "Runtime.exceptionThrown"]);
  assert.equal(trace.metadata.source, "target-cdp-events");
  assert.equal(trace.metadata.browserGlobalTrace, false);
  assert.equal(trace.metadata.cpuProfile, false);
  assert.equal(trace.traceEvents[0].ts, 4000);
  assert.ok(!artifact.text.includes("PRIVATE"));
  assert.ok(!f.calls.some(c => c.method.startsWith("Tracing.") || c.method.startsWith("Profiler.")));
  assert.equal(f.timers.size, 0);
  assert.equal(f.lease.diagnosticIntents.get(1).traceActive, false);
});

test("trace duration and budget stop actual collection and retain only a bounded result", async () => {
  const f = fixture();
  await f.controller.traceStart(f.ctx, { maxEvents: 1, maxBytes: 1024 });
  f.event("Page.loadEventFired", {});
  f.event("Page.domContentEventFired", {});
  f.event("Page.frameStartedLoading", {});
  await assert.rejects(f.controller.traceStart(f.ctx), { code: "RESOURCE_BUSY" });
  const artifact = await f.controller.traceStop(f.ctx), trace = JSON.parse(artifact.text);
  assert.equal(trace.traceEvents.length, 1);
  assert.equal(trace.metadata.truncated, true);
  assert.equal(trace.metadata.stopReason, "budget");
  assert.equal(trace.metadata.droppedEvents, 1);
  assert.ok(Buffer.byteLength(artifact.text) <= 1024);
  assert.equal(f.timers.size, 0);
  await f.controller.traceStart(f.ctx, { maxDurationMs: 100 });
  const timer = [...f.timers.values()][0];
  f.setNow(100);
  timer.fn();
  f.event("Page.loadEventFired", {});
  const ended = JSON.parse((await f.controller.traceStop(f.ctx)).text);
  assert.equal(ended.metadata.stopReason, "duration");
  assert.equal(ended.traceEvents.length, 0);
});

test("release and recovered intent clear timers and late events, with durable cleanup errors preserved", async () => {
  const f = fixture();
  await f.controller.traceStart(f.ctx);
  assert.equal(f.timers.size, 1);
  f.failPersist(true);
  await assert.rejects(f.controller.release(f.lease, 1), /persist failed/);
  assert.equal(f.timers.size, 0);
  assert.ok(f.lease.diagnosticIntents.has(1));
  f.event("Runtime.consoleAPICalled", { type: "log", args: [] });
  f.failPersist(false);
  await f.controller.recover(f.lease, 1);
  assert.equal(f.lease.diagnosticIntents.has(1), false);
  await assert.rejects(f.controller.traceStop(f.ctx), { code: "INVALID_TARGET" });
  assert.equal((await f.controller.console(f.ctx)).entries.length, 0);
});

test("releasing or recovering a target without diagnostics resources does not write its journal", async () => {
  const f = fixture();
  f.failPersist(true);
  await f.controller.release(f.lease, 1);
  await f.controller.recover(f.lease, 1);
  assert.deepEqual(f.snapshots, []);
  assert.deepEqual(f.calls, []);
  assert.equal(f.lease.diagnosticIntents, undefined);
});

test("concurrent trace starts reserve one recorder and release cannot revive delayed native enable", async () => {
  const gate = Promise.withResolvers();
  const f = fixture({ onSend: () => gate.promise });
  const first = f.controller.traceStart(f.ctx);
  await assert.rejects(f.controller.traceStart(f.ctx), { code: "RESOURCE_BUSY" });
  await f.controller.release(f.lease, 1);
  gate.resolve();
  await assert.rejects(first, { code: "STALE_REF" });
  assert.equal(f.timers.size, 0);
  assert.equal(f.lease.diagnosticIntents.has(1), false);
});

test("cancellation after native enable retains cleanup intent without returning a false success", async () => {
  const abort = new AbortController();
  const f = fixture({ onSend: async () => abort.abort() });
  f.ctx.signal = abort.signal;
  await assert.rejects(f.controller.traceStart(f.ctx), { name: "AbortError" });
  assert.equal(f.timers.size, 0);
  assert.ok(f.lease.diagnosticIntents.has(1));
  await f.controller.release(f.lease, 1);
  assert.equal(f.lease.diagnosticIntents.has(1), false);
});

test("diagnostic sanitizers remove common credentials and credential-bearing URL paths", () => {
  assert.equal(diagnosticUrl("https://u:p@example.com/reset/token/long-private-key?key=x#secret"), "https://example.com/reset/token/[redacted]");
  const result = diagnosticText('password="one" token=two api_key=three Bearer four sk-abcde12345678 eyJabc.defgh.ijkl');
  for (const value of ["one", "two", "three", "four", "abcde12345678", "eyJabc"])
    assert.ok(!result.includes(value));
  assert.equal(diagnosticText("headers Cookie: SESSION=PRIVATE; pref=PRIVATE_TOO"), "headers Cookie: [redacted]");
  assert.ok(!diagnosticText('document.cookie="SESSION=PRIVATE"').includes("PRIVATE"));
});
