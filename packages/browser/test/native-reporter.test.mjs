import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import nativeCoverageReporter from "../tools/native-coverage-reporter.mjs";

const name = "native registered Locator state/metadata and held all() refs remain accurate through actual keyboard and DOM mutations";
const event = { type: "input", trusted: true, key: null, code: null, inputType: "insertText", selectionStart: 1, selectionEnd: 1, value: "t" };
const latencyCase = "native V2 pointer latency records comparable foreground and background samples";
const latency = { pointerLatency: "foreground", count: 8, p50Ms: 400, p95Ms: 800, nativeMoves: [20, 21, 20, 21, 20, 21, 20, 21], timeouts: 0, errors: [], samples: [100, 200, 300, 400, 500, 600, 700, 800] };

test("native API count facts retain bounded method outcomes and separate probe and cleanup calls", async () => {
  const counts = calls => ({ calls, fulfilled: calls, pending: 0, rejected: 0, syncThrow: 0 });
  const group = (label, tabId) => ({ label, tabId, totals: counts(4), methods: [{ method: "Input.dispatchMouseEvent", ...counts(3) }, { method: "Runtime.evaluate", ...counts(1) }], input: ["mouseMoved", "mousePressed", "mouseReleased"].map(type => ({ method: "Input.dispatchMouseEvent", type, ...counts(1) })), probe: counts(1), otherTargetCalls: 0 });
  const scopes = Array.from({ length: 8 }, (_value, index) => group("foreground:" + index, "7"));
  const measured = { ...latency, nativeApi: scopes };
  const cleanup = group("cleanup", null);
  const summary = { nativeDispatchSummary: { totals: cleanup.totals, methods: cleanup.methods, input: cleanup.input, probe: cleanup.probe, cleanup, restored: true, overflow: false } };
  async function collect(facts) {
    async function* events() {
      yield { type: "test:pass", data: { nesting: 0, name: latencyCase, file: "/isolated/test/native-interaction-v2.acceptance.mjs" } };
      for (const fact of facts) yield { type: "test:diagnostic", data: { nesting: 0, message: JSON.stringify(fact) } };
    }
    const result = [];
    for await (const line of nativeCoverageReporter(events())) result.push(JSON.parse(line));
    return result.filter(item => ["pointerLatency", "nativeDispatchSummary"].includes(item.kind));
  }
  const valid = await collect([measured, summary]);
  assert.equal(valid.length, 2);
  assert.deepEqual(valid[0].nativeApi[0], scopes[0]);
  assert.equal(valid[1].cleanup.label, "cleanup");
  const invalid = structuredClone(measured);
  invalid.nativeApi[0].methods[0].text = "PRIVATE_INPUT";
  assert.equal((await collect([invalid])).length, 0);
  const wrongCounts = structuredClone(measured);
  wrongCounts.nativeApi[0].totals.calls++;
  assert.equal((await collect([wrongCounts])).length, 0);
  const unknown = structuredClone(summary);
  unknown.nativeDispatchSummary.restored = false;
  assert.equal((await collect([unknown])).length, 0);
});

test("pointer latency facts reject other cases, inconsistent percentiles and unbounded error text", async () => {
  async function collect(caseName, facts) {
    async function* events() {
      yield { type: "test:pass", data: { nesting: 0, name: caseName, file: "/isolated/test/native-interaction-v2.acceptance.mjs" } };
      yield { type: "test:diagnostic", data: { nesting: 0, message: JSON.stringify(facts) } };
    }
    const output = [];
    for await (const line of nativeCoverageReporter(events())) output.push(JSON.parse(line));
    return output.filter(item => item.kind === "pointerLatency");
  }
  assert.equal((await collect(latencyCase, latency)).length, 1);
  assert.equal((await collect("arbitrary page test", latency)).length, 0);
  const errored = { ...latency, timeouts: 1, errors: [{ mode: "foreground", elapsed: 100, error: "TIMEOUT", moves: 20, clicks: 0 }] };
  assert.equal((await collect(latencyCase, errored)).length, 1);
  for (const invalid of [
    { ...latency, samples: Array(9).fill(100) },
    { ...latency, p50Ms: 500 },
    { ...latency, timeouts: 1 },
    { ...latency, arbitraryPageText: "private" },
    { ...errored, errors: [{ ...errored.errors[0], error: "https://private.invalid/?token=private" }] },
  ]) assert.equal((await collect(latencyCase, invalid)).length, 0);
});

test("actual node:test preserves both foreground and background latency facts from the precise fixture case", t => {
  const root = mkdtempSync(path.join(tmpdir(), "nexum-latency-reporter-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, "test"));
  const file = path.join(root, "test/native-interaction-v2.acceptance.mjs"), config = path.join(root, "config.json");
  writeFileSync(config, JSON.stringify({ binary: process.execPath }));
  const background = { ...latency, pointerLatency: "background", nativeMoves: Array(8).fill(1) };
  writeFileSync(file, `import test from 'node:test';test(${JSON.stringify(latencyCase)},t=>{t.diagnostic(${JSON.stringify(JSON.stringify(latency))});t.diagnostic(${JSON.stringify(JSON.stringify(background))});});`);
  const environment = { ...process.env }; delete environment.NODE_TEST_CONTEXT;
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("../tools/native-configured-runner.mjs", import.meta.url)), config, "", file], { env: environment, encoding: "utf8", timeout: 15000 });
  assert.equal(run.status, 0, run.stderr + run.stdout);
  const facts = run.stdout.trim().split("\n").filter(Boolean).map(line => JSON.parse(line)).filter(item => item.kind === "pointerLatency");
  assert.deepEqual(facts.map(item => item.pointerLatency), ["foreground", "background"]);
  assert.deepEqual(facts[0].samples, latency.samples);
  assert.deepEqual(facts[1].nativeMoves, Array(8).fill(1));
});

test("native keyboard evidence rejects other cases, unknown fields and oversized fixture facts", async () => {
  async function collect(caseName, file, facts) {
    async function* events() {
      yield { type: "test:fail", data: { nesting: 0, name: caseName, file } };
      yield { type: "test:diagnostic", data: { nesting: 0, message: JSON.stringify(facts) } };
    }
    const output = [];
    for await (const line of nativeCoverageReporter(events())) output.push(JSON.parse(line));
    return output.filter(item => item.kind === "nativeKeyboardEvidence");
  }
  const file = "/isolated/test/native-client.acceptance.mjs";
  assert.equal((await collect(name, file, { nativeKeyboardEvidence: [event] })).length, 1);
  assert.equal((await collect("arbitrary page test", file, { nativeKeyboardEvidence: [event] })).length, 0);
  assert.equal((await collect(name, "/other/test.mjs", { nativeKeyboardEvidence: [event] })).length, 0);
  for (const facts of [
    { nativeKeyboardEvidence: [event], arbitraryPageText: "private" },
    { nativeKeyboardEvidence: [{ ...event, arbitraryPageText: "private" }] },
    { nativeKeyboardEvidence: Array(257).fill(event) },
    { nativeKeyboardEvidence: [{ ...event, value: "x".repeat(65) }] },
    { nativeKeyboardEvidence: [{ ...event, selectionStart: -1 }] },
  ]) assert.equal((await collect(name, file, facts)).length, 0);
});

test("actual node:test diagnostic ordering binds bounded keyboard facts to the exact completed case", t => {
  const root = mkdtempSync(path.join(tmpdir(), "nexum-reporter-diagnostic-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, "test"));
  const file = path.join(root, "test/native-client.acceptance.mjs"), config = path.join(root, "config.json");
  writeFileSync(config, JSON.stringify({ binary: process.execPath }));
  writeFileSync(file, `import test from 'node:test';test(${JSON.stringify(name)},t=>{t.diagnostic(${JSON.stringify(JSON.stringify({ nativeKeyboardEvidence: [event] }))});});test('unowned case',t=>{t.diagnostic(${JSON.stringify(JSON.stringify({ nativeKeyboardEvidence: [event] }))});});`);
  const environment = { ...process.env };
  delete environment.NODE_TEST_CONTEXT;
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("../tools/native-configured-runner.mjs", import.meta.url)), config, "", file], { env: environment, encoding: "utf8", timeout: 15000 });
  assert.equal(run.status, 0, run.stderr + run.stdout);
  const facts = run.stdout.trim().split("\n").filter(Boolean).map(line => JSON.parse(line)).filter(item => item.kind === "nativeKeyboardEvidence");
  assert.equal(facts.length, 1, run.stderr + run.stdout);
  assert.equal(facts[0].test, name);
  assert.deepEqual(facts[0].events, [event]);
});
