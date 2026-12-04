import assert from "node:assert/strict";
import test from "node:test";
import { nativeRestartProbeCode, nativeStartupProbeCode, nativeStartupTimeoutFacts, runNativeStartupProbe } from "./helpers/native-startup.mjs";

const mismatch = { run: { runId: "foreign", status: "succeeded" }, result: { data: { nativeFailure: { code: "PLUGIN_VERSION_MISMATCH", message: "Foreign extension asset revision" } } }, operations: { items: [{ method: "browsers.list", status: "failed" }] } };
const ready = { run: { runId: "own", status: "succeeded" }, result: { data: { browsers: [{ id: "own" }], matches: [{ browserId: "own", tabs: [{ url: "http://fixture/owned" }] }] } } };

test("native startup waits only a foreign version mismatch then returns the actual owned-page discovery", async () => {
  let time = 0;
  const calls = [], failures = [], results = [mismatch, ready];
  const result = await runNativeStartupProbe(async (script, input, options) => { calls.push({ script, input, options }); return results.shift(); }, { base: "http://fixture/owned", deadline: 30000, now: () => time, pause: async ms => { time += ms; }, onMismatch: view => failures.push(view) });
  assert.equal(result, ready);
  assert.equal(calls.length, 2);
  assert.equal(failures[0], mismatch);
  assert.ok(calls.every(call => call.script === nativeStartupProbeCode && call.input.base === "http://fixture/owned"));
  assert.ok(calls[1].options.timeoutMs < calls[0].options.timeoutMs);
  assert.doesNotMatch(nativeStartupProbeCode, /\.(?:click|fill|type|press|navigate|new|close|evaluate)\(/);
});

test("permanent native startup mismatch stops at the original deadline without input or unbounded retry", async () => {
  let time = 0, calls = 0;
  await assert.rejects(runNativeStartupProbe(async script => { assert.equal(script, nativeStartupProbeCode); calls++; return mismatch; }, { base: "http://fixture/owned", deadline: 250, now: () => time, pause: async ms => { time += ms; } }), { code: "NATIVE_STARTUP_TIMEOUT", cause: mismatch.result.data.nativeFailure });
  assert.equal(time, 250);
  assert.equal(calls, 3);
});

test("a non-mismatch startup failure is rejected immediately and never replayed", async () => {
  let calls = 0;
  const failure = { ...mismatch, result: { data: { nativeFailure: { code: "PERMISSION_DENIED" } } } };
  await assert.rejects(runNativeStartupProbe(async script => { calls++; assert.equal(script, nativeStartupProbeCode); return failure; }, { base: "http://fixture/owned", deadline: 30000, now: () => 0, pause: async () => { throw Error("A non-mismatch failure must not wait."); } }), /PERMISSION_DENIED/);
  assert.equal(calls, 1);
});

test("an empty-peer probe crossing the outer startup deadline retains its last view before throwing", async () => {
  let time = 249, calls = 0, retained;
  const empty = { run: { runId: "run_empty", status: "succeeded" }, result: { data: { browsers: [], matches: [] } } };
  const first = await runNativeStartupProbe(async () => { calls++; return empty; }, { base: "http://fixture/owned", deadline: 250, now: () => time });
  time = 250;
  await assert.rejects(runNativeStartupProbe(async () => { calls++; throw Error("Expired startup must not execute another Run."); }, {
    base: "http://fixture/owned", deadline: 250, now: () => time, lastProbe: first,
    async onTimeout({ lastProbe, signal }) { assert.equal(signal.aborted, false); retained = lastProbe; },
  }), { code: "NATIVE_STARTUP_TIMEOUT" });
  assert.equal(retained, empty);
  assert.equal(calls, 1);
});

test("startup timeout retains the last mismatch and never replaces the original failure with a diagnostic error", async () => {
  let time = 0, observed, retained;
  await assert.rejects(runNativeStartupProbe(async () => mismatch, {
    base: "http://fixture/owned", deadline: 50, now: () => time, pause: async ms => { time += ms; },
    onProbe(view) { observed = view; },
    onTimeout({ lastProbe }) { retained = lastProbe; throw Error("Synthetic diagnostic failure."); },
  }), { code: "NATIVE_STARTUP_TIMEOUT", cause: mismatch.result.data.nativeFailure });
  assert.equal(observed, mismatch);
  assert.equal(retained, mismatch);
  assert.equal(time, 50);
});

test("an unresponsive startup diagnostic is aborted within a fixed budget without replay", { timeout: 5000 }, async () => {
  let signal, calls = 0;
  await assert.rejects(runNativeStartupProbe(async () => { calls++; }, {
    base: "http://fixture/owned", deadline: 0, now: () => 0,
    onTimeout(input) { signal = input.signal; return new Promise(() => {}); },
  }), { code: "NATIVE_STARTUP_TIMEOUT" });
  assert.equal(signal.aborted, true);
  assert.equal(calls, 0);
});

test("startup timeout facts whitelist and bound protocol facts without copying secrets or page data", () => {
  const token = "nxbt1." + "a".repeat(32) + "." + "B".repeat(43), verifier = "c".repeat(64), agentToken = "nx_agt_SYNTHETIC_SECRET";
  const browserId = "fd959d22-8c3b-4f17-a51b-505b4862f1f2";
  const peer = { id: browserId, metadata: { token, verifier, agentToken }, url: token };
  const diagnostics = Array.from({ length: 30 }, () => ({ event: "closed", browserId, generation: 3, code: "STALE_CONNECTION", closeCode: 1000,
    operationIds: Array.from({ length: 12 }, (_, i) => `op_${i}`), token, verifier, agentToken }));
  const facts = nativeStartupTimeoutFacts({ run: { runId: "run_empty", status: "succeeded", token },
    result: { data: { browsers: new Array(2048).fill(peer), matches: [{ browserId, tabs: [{ url: token }] }], token, verifier } },
    operations: { items: new Array(40).fill({ method: "browsers.list", status: "succeeded", error: { code: "PLUGIN_VERSION_MISMATCH", message: agentToken }, token }) },
  }, diagnostics);
  assert.equal([token, verifier, agentToken].some(secret => JSON.stringify(facts).includes(secret)), false);
  assert.equal(facts.lastProbe.publicPeerCount, 1024);
  assert.equal(facts.lastProbe.browserIds.length, 16);
  assert.equal(facts.lastProbe.operations.length, 32);
  assert.equal(facts.connectionDiagnostics.length, 20);
  assert.equal(facts.connectionDiagnostics[0].operationIds.length, 8);
  assert.deepEqual(nativeStartupTimeoutFacts(undefined, undefined), { lastProbe: null, connectionDiagnostics: [] });
  const malformed = nativeStartupTimeoutFacts({ run: { runId: token, status: token, error: { code: verifier } }, result: { data: { browsers: [{ id: agentToken }] } } },
    [{ event: token, browserId: verifier, generation: token, code: agentToken, closeCode: -1, operationIds: [token] }]);
  assert.equal([token, verifier, agentToken].some(secret => JSON.stringify(malformed).includes(secret)), false);
  assert.equal(malformed.lastProbe.runId, null);
  assert.deepEqual(malformed.connectionDiagnostics[0], { event: "unknown", browserId: null, generation: null, code: null, closeCode: null, operationIds: [] });
});

const restartImport = 'const {createBrowserClient}=await import("@nexum-hub/browser");';
assert.ok(nativeRestartProbeCode.startsWith(restartImport));
const executeRestart = new (Object.getPrototypeOf(async function () {}).constructor)("createBrowserClient", "browser", "context", nativeRestartProbeCode.slice(restartImport.length));

for (const scenario of ["second-profile-first", "primary-profile-first", "primary-document-hash", "primary-missing", "primary-page-missing"]) {
  test(`native Worker recovery pins its confirmed Profile instead of another URL-prefix peer: ${scenario}`, async () => {
    const base = "http://127.0.0.1:43210/", expected = "primary-profile", other = "second-profile";
    const ordered = scenario === "primary-missing" ? [{ id: other }]
      : scenario === "primary-profile-first" ? [{ id: expected }, { id: other }] : [{ id: other }, { id: expected }];
    const urls = new Map([[other, [base + "?profile=B"]], [expected,
      scenario === "primary-page-missing" ? ["http://different.invalid/"]
        : [scenario === "primary-document-hash" ? base + "#same-document" : base]]]);
    const opened = [], methods = [], binding = {};
    const client = { browsers: {
      async list() { methods.push("list"); return ordered; },
      async get(id) { methods.push("get"); opened.push(id); return { tabs: { async list() { methods.push("tabs.list"); return urls.get(id).map(url => ({ url })); } } }; },
    } };
    const actual = await executeRestart(value => { assert.equal(value, binding); return client; }, binding, { input: { base, fixtureBrowserId: expected } });
    assert.equal(actual, ["primary-missing", "primary-page-missing"].includes(scenario) ? null : expected);
    assert.deepEqual(opened, scenario === "primary-missing" ? [] : [expected]);
    assert.ok(methods.every(method => ["list", "get", "tabs.list"].includes(method)));
  });
}
