import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { NativeAPI, nativeSymbolCoverage } from "../dist/native/api.js";
import { createNativeSDK, DesktopNativeError } from "../dist/client/native.js";

const matrix = JSON.parse(await readFile(new URL("../../../docs/agent-desktop/capability-matrix.json", import.meta.url)));
const invoke = (api, method, args, run = "run-a", session = "session-a", adapter = 1) =>
  api.execute({ method, args }, adapter, run, session, 1000);

test("all public Native symbols have an ownership-aware API route", () => {
  const expected = matrix.cAbi.functions.filter(row => row.exposure === "public-native").map(row => row.name ?? row.symbol);
  assert.equal(expected.length, 41);
  assert.equal(nativeSymbolCoverage.length, 41);
  assert.deepEqual(new Set(nativeSymbolCoverage.map(row => row.symbol)), new Set(expected));
});

test("Native handle use and cleanup stay bound to their Run, Session and Adapter", () => {
  let freed = 0;
  const api = new NativeAPI({
    ad_find_exact(_adapter, _window, query, out) { assert.equal(query.control.version, 1); out.ptr = 123n; return 0; },
    ad_free_handle() { freed++; return 0; },
  });
  const handle = invoke(api, "findExact", { window: {}, query: {} });
  for (const scope of [["run-b", "session-a", 1], ["run-a", "session-b", 1], ["run-a", "session-a", 2]]) {
    assert.throws(() => invoke(api, "freeHandle", { handle }, ...scope), /unavailable/);
  }
  api.releaseRun("run-b");
  assert.equal(freed, 0);
  api.releaseRun("run-a");
  assert.equal(freed, 1);
  api.close();
  assert.equal(freed, 1);
  assert.throws(() => invoke(api, "freeHandle", { handle }), /unavailable/);
});

test("Native pointer counts cannot claim memory beyond supplied arrays", () => {
  const api = new NativeAPI({});
  for (const key of [{ modifier_count: 1 }, { modifiers: [1], modifier_count: 2 }]) {
    assert.throws(() => invoke(api, "executeByRef", { ref: "@snapshot:e1", action: { kind: 14, key } }), /count differs/);
  }
  assert.throws(() => invoke(api, "findExact", { window: {}, query: { filter: { states: { count: 4 } } } }), /count differs/);
  assert.throws(() => invoke(api, "setClipboard", { text: "one\0two" }), /invalid string/);
  assert.throws(() => invoke(api, "drag", { headed: true, params: { from: { x: 0, y: 0 }, to: { x: 1, y: 1 }, duration_ms: 5001 } }), /deadline/);
  assert.throws(() => invoke(api, "executeByRef", { ref: "@snapshot:e1", action: { kind: 20, drag: { from: { x: 0, y: 0 }, to: { x: 1, y: 1 }, duration_ms: 1001 } } }), /deadline/);
});

test("Native client handle wrappers hide transport identity and become unusable after release", async () => {
  const seen = [];
  const native = createNativeSDK(async input => {
    seen.push(input);
    return { kind: "envelope", envelope: { ok: true, data: { value: input.native.method === "findExact" ? { nativeHandle: "hidden-ref" } : null } } };
  });
  const handle = await native.observation.findExact({ window: {}, query: {} });
  assert.equal(JSON.stringify(handle), "{}");
  await native.actions.freeHandle(handle);
  assert.equal(seen[1].native.args.handle.nativeHandle, "hidden-ref");
  await assert.rejects(native.actions.freeHandle(handle), /closed/);
});

test("Native screenshots unwrap standard Output metadata and keep the image output", async () => {
  const content = [{ type: "image", resource: "image-result" }];
  const native = createNativeSDK(async () => ({ content, structuredContent: {
    kind: "envelope", envelope: { ok: true, data: { value: { width: 12, height: 8, format: 0, scaleFactor: 1 } } },
  } }));
  assert.deepEqual(await native.screenshots.capture({}), { width: 12, height: 8, format: 0, scaleFactor: 1, content });
});

test("Native wait preserves its nested optional-count struct", () => {
  const api = new NativeAPI({
    ad_wait(_adapter, args) {
      assert.deepEqual(args.mode.pause, { value: 20, present: true });
      assert.deepEqual(args.predicate.count, { value: 0, present: false });
      assert.equal(args.scope.timeout_ms, 1000);
      return 0;
    },
  });
  assert.equal(invoke(api, "wait", { args: { mode: { pause: { present: true, value: 20 } } } }), null);
});

test("physical Native pointer calls require explicit Headed acknowledgment before FFI", () => {
  const entered = [];
  const api = new NativeAPI({
    ad_drag() { entered.push("drag"); return 0; },
    ad_mouse_event() { entered.push("mouseEvent"); return 0; },
    ad_mouse_event_with_modifiers() { entered.push("mouseEventWithModifiers"); return 0; },
    ad_mouse_wheel() { entered.push("mouseWheel"); return 0; },
  });
  const cases = [
    ["drag", { params: { from: { x: 1, y: 2 }, to: { x: 3, y: 4 }, duration_ms: 10 } }],
    ["mouseEvent", { event: { kind: 0, point: { x: 1, y: 2 } } }],
    ["mouseEventWithModifiers", { event: { kind: 3, point: { x: 1, y: 2 }, click_count: 1 }, modifiers: [] }],
    ["mouseWheel", { point: { x: 1, y: 2 }, deltaX: 0, deltaY: 1 }],
  ];
  for (const [method, args] of cases) {
    assert.throws(() => invoke(api, method, args), /explicit headed/);
    assert.throws(() => invoke(api, method, { ...args, headed: false }), /explicit headed/);
  }
  assert.equal(entered.length, 0);
  for (const [method, args] of cases) invoke(api, method, { ...args, headed: true });
  assert.deepEqual(entered, cases.map(([method]) => method));
});

test("missing Native action discriminants and pointer geometry cannot dispatch default actions", () => {
  const api = new NativeAPI({});
  for (const [method, args] of [
    ["executeByRef", { ref: "@snapshot:e1", action: {} }],
    ["executeByRef", { ref: "@snapshot:e1", action: { kind: 20 } }],
    ["windowOpExact", { window: {}, operation: {} }],
    ["mouseEvent", { headed: true, event: {} }],
    ["mouseEvent", { headed: true, event: { kind: 0, point: { x: 2 } } }],
    ["mouseWheel", { headed: true, point: {}, deltaX: 0, deltaY: 1 }],
    ["drag", { headed: true, params: {} }],
    ["drag", { headed: true, params: { from: { x: 2, y: 3 }, to: { x: 4 } } }],
  ]) assert.throws(() => invoke(api, method, args), /requires/);
});

test("Native screenshots consume the real Host OutputIntent result wrapper", async () => {
  const content = [{ kind: "image", value: { data: new Uint8Array([137, 80, 78, 71]), mimeType: "image/png" }, options: {} }];
  const metadata = { width: 728, height: 660, format: 0, scaleFactor: 1 };
  // Matches the OutputIntent returned inside a real Node Host Run before final result conversion.
  const response = { kind: "result", value: { content, structuredContent: {
    kind: "envelope", envelope: { version: "2.7", command: "native", ok: true, data: { value: metadata } },
  } }, options: {} };
  const native = createNativeSDK(async () => response);
  for (const capture of [() => native.screenshots.capture({}), () => native.screenshots.window({ window: {} })]) {
    const image = await capture();
    assert.deepEqual(image, { ...metadata, content });
    assert.strictEqual(image.content, content);
  }
});

test("Native result unwrapping rejects malformed Host and standard Output wrappers", async () => {
  const envelope = { kind: "envelope", envelope: { ok: true, data: { value: {} } } };
  for (const response of [
    null, undefined, [], { kind: "result" }, { kind: "result", value: null },
    { kind: "result", value: { content: [] } },
    { kind: "result", value: { content: "invalid", structuredContent: envelope } },
    { content: [], structuredContent: { kind: "envelope", envelope: null } },
    { content: [], structuredContent: { kind: "envelope", envelope: { ok: "yes" } } },
    { structuredContent: envelope },
  ]) {
    const native = createNativeSDK(async () => response);
    await assert.rejects(native.screenshots.capture({}), /invalid envelope/);
  }
});

test("Native Host Output wrappers retain upstream business errors", async () => {
  const error = { code: "PERM_DENIED", message: "Accessibility denied", disposition: { delivery: "not_delivered" } };
  const native = createNativeSDK(async () => ({ kind: "result", value: {
    content: [], structuredContent: { kind: "envelope", envelope: { ok: false, error } },
  }, options: {} }));
  await assert.rejects(native.screenshots.capture({}), cause => cause instanceof DesktopNativeError && cause.error === error);
});

test("Native Trace export retains file Output together with its original envelope", async () => {
  const content = [{ kind: "resource_link", value: { data: new Uint8Array([60, 104, 116, 109, 108, 62]), mimeType: "text/html", name: "trace.html" }, options: {} }];
  const trace = { version: "2.7", command: "trace", ok: true, data: { exported: true } };
  const native = createNativeSDK(async () => ({ kind: "result", value: {
    content, structuredContent: { kind: "envelope", envelope: { command: "native", ok: true, data: { value: trace } } },
  }, options: {} }));
  const exported = await native.trace.export({ outPath: "/tmp/trace.html" });
  assert.deepEqual(exported, { ...trace, content });
  assert.strictEqual(exported.content, content);
  assert.equal(Object.hasOwn(trace, "content"), false);
});
