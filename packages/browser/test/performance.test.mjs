import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { createPerformanceController, performanceSnapshot } from "../browser-extension/performance.js";

const context = () => ({ lease: { id: "lease", ended: false }, runId: "run", operationId: "operation",
  signal: new AbortController().signal, target: { browserSessionId: "session", tabId: "1", pageVersion: 1 } });
function fixture(hook, execute = async () => { throw Error("No page snapshot supplied"); }) {
  const calls = [];
  const controller = createPerformanceController({
    async send(ctx, method, params, options) {
      calls.push({ ctx, method, params, options });
      return await hook?.(method, ctx, options) ?? { metrics: [] };
    },
    execute,
  });
  return { controller, calls };
}
async function snapshot({ entries = {}, resources = [], navigation, supported = [], hidden = false, interactionCount = 0, input = {} } = {}) {
  const observed = [];
  const sandbox = vm.createContext({
    URL, TextEncoder, Map, Math, Number, Promise,
    location: { href: "https://example.test/current?private=secret" },
    document: { visibilityState: hidden ? "hidden" : "visible" },
    performance: { interactionCount, getEntriesByType: (type) => type === "navigation" ? navigation ? [navigation] : [] : resources },
    PerformanceObserver: class {
      static supportedEntryTypes = supported;
      constructor() { observed.push(this); }
      observe(options) { this.options = options; }
      takeRecords() { return entries[this.options.type] ?? []; }
      disconnect() { this.disconnected = true; }
    },
    setTimeout(callback) { queueMicrotask(callback); },
  });
  const result = await vm.runInContext(`(${performanceSnapshot.toString()})(${JSON.stringify({ limit: 100, maxBytes: 262144, ...input })})`, sandbox);
  return { result: JSON.parse(JSON.stringify(result)), observed };
}

test("one-shot timing projects safe URLs, provisional LCP/INP and maximum CLS session windows", async () => {
  const { result, observed } = await snapshot({
    supported: ["largest-contentful-paint", "layout-shift", "event"], hidden: true, interactionCount: 100,
    navigation: { name: "https://user:password@example.test/?token=SECRET", duration: 700, loadEventEnd: 700, type: "navigate", secret: "SECRET" },
    resources: [{ name: "https://user:password@example.test/app.js?token=SECRET", duration: 10, transferSize: 500 }],
    entries: {
      "largest-contentful-paint": [{ startTime: 80 }, { startTime: 120, element: "PRIVATE_NODE", url: "PRIVATE_IMAGE" }],
      "layout-shift": [{ startTime: 100, value: 0.3 }, { startTime: 300, value: 0.2 }, { startTime: 1400, value: 0.6 }, { startTime: 1450, value: 5, hadRecentInput: true }],
      event: [{ interactionId: 1, duration: 50 }, { interactionId: 1, duration: 200 }, { interactionId: 2, duration: 80 }, { interactionId: 3, duration: 40 }, { interactionId: 4, duration: 30 }, { interactionId: 0, duration: 500 }],
    },
  });
  assert.equal(result.navigation.url, "https://example.test/");
  assert.equal(result.resources[0].url, "https://example.test/app.js");
  assert.equal(result.vitals.lcp.value, 120);
  assert.equal(result.vitals.cls.value, 0.6);
  assert.equal(result.vitals.inp.value, 40);
  assert.ok(Object.values(result.vitals).every((metric) => metric.status === "provisional"));
  assert.equal(result.coverage.complete, false);
  assert.equal(result.coverage.visibility, "hidden");
  assert.ok(observed.every((observer) => observer.disconnected));
  assert.equal(observed.find((observer) => observer.options.type === "event").options.durationThreshold, 16);
  assert.doesNotMatch(JSON.stringify(result), /SECRET|PRIVATE|password|user:/);
});

test("missing Web Vitals remain unavailable and resource output obeys byte and count budgets", async () => {
  const { result } = await snapshot({ resources: Array.from({ length: 100 }, (_, index) => ({
    name: `https://example.test/${"long".repeat(200)}/${index}`, duration: 100,
  })), input: { limit: 20, maxBytes: 4096 } });
  assert.ok(Object.values(result.vitals).every((metric) => metric.status === "unavailable"));
  assert.equal(result.truncated, true);
  assert.ok(result.resources.length < 20);
  assert.ok(new TextEncoder().encode(JSON.stringify(result)).byteLength <= 4096);
});

test("metrics retains pre-enabled CDP collection and disables only its own temporary enable", async () => {
  let enabled = false;
  const f = fixture((method) => {
    if (method === "Performance.enable") enabled = true;
    if (method === "Performance.getMetrics") return { metrics: enabled ? [
      { name: "TaskDuration", value: 0.5 }, { name: "Page body secret", value: 123 },
    ] : [] };
  });
  const result = await f.controller.metrics(context());
  assert.deepEqual(result.metrics, [{ name: "TaskDuration", value: 0.5 }]);
  assert.equal(f.calls.at(-1).method, "Performance.disable");
  const preEnabled = fixture((method) => method === "Performance.getMetrics" ? { metrics: [{ name: "Nodes", value: 15 }] } : undefined);
  await preEnabled.controller.metrics(context());
  assert.deepEqual(preEnabled.calls.map((call) => call.method), ["Performance.getMetrics"]);
});


test("INP stays unavailable when buffered events cannot identify the required percentile", async () => {
  const { result, observed } = await snapshot({ supported: ["event"], interactionCount: 500,
    entries: { event: [{ interactionId: 1, duration: 150 }] } });
  assert.deepEqual(result.vitals.inp, { status: "unavailable", reason: "insufficient_buffered_history" });
  assert.ok(observed.every((observer) => observer.disconnected));
});

test("timing rejects invalid input before execution and enforces its returned byte budget", async () => {
  const executed = [];
  const f = fixture(undefined, async (...args) => {
    executed.push(args);
    return { resources: [{ url: "https://example.test/" + "x".repeat(4096) }] };
  });
  const ctx = context();
  await assert.rejects(f.controller.timing(ctx, { limit: 501 }), { code: "INVALID_ARGUMENT" });
  await assert.rejects(f.controller.timing(ctx, { maxBytes: 4095 }), { code: "INVALID_ARGUMENT" });
  await assert.rejects(f.controller.timing(ctx, { futureOption: true }), { code: "INVALID_ARGUMENT" });
  assert.equal(executed.length, 0);
  await assert.rejects(f.controller.timing(ctx, { maxBytes: 4096 }), { code: "PROTOCOL_MISMATCH" });
  assert.equal(executed.length, 1);
  assert.equal(executed[0][1], performanceSnapshot);
  assert.deepEqual(executed[0][2], { limit: 100, maxBytes: 4096 });
});

test("timing rechecks the controlled Run after its current-document query", async () => {
  const ctx = context();
  const f = fixture(undefined, async () => { ctx.lease.ended = true; return { resources: [] }; });
  await assert.rejects(f.controller.timing(ctx), { code: "INVALID_TARGET" });
});

test("temporary metrics collection disables after native failure or Run end", async () => {
  for (const failure of ["native", "ended"]) {
    const ctx = context();
    let enabled = false;
    const nativeError = Error("metrics acknowledgement lost");
    const f = fixture((method) => {
      if (method === "Performance.enable") enabled = true;
      if (method === "Performance.getMetrics" && enabled) {
        if (failure === "native") throw nativeError;
        ctx.lease.ended = true;
        return { metrics: [{ name: "Nodes", value: 15 }] };
      }
    });
    await assert.rejects(f.controller.metrics(ctx), (cause) => failure === "native"
      ? cause === nativeError : cause.code === "INVALID_TARGET");
    assert.deepEqual(f.calls.map((call) => call.method), ["Performance.getMetrics", "Performance.enable",
      "Performance.getMetrics", "Performance.disable"]);
    assert.deepEqual(f.calls.at(-1).options, { cleanup: true });
  }
});
