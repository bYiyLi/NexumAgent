import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";
import { browserRoutes, createBrowserClient } from "../dist/client/index.js";
import { prepareNativeCoverage, retainNativeFailureDiagnostics, traceNativeClient } from "./helpers/native-coverage.mjs";
import { collectNativeCoverage } from "../tools/collect-native-coverage.mjs";
import nativeCoverageReporter from "../tools/native-coverage-reporter.mjs";
import { mergeNativeCoverage } from "../tools/merge-native-coverage.mjs";

test("failed native Runs retain only referenced in-fixture logs within the shared byte budget", t => {
  const root = mkdtempSync(path.join(tmpdir(), "nexum-native-failure-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fixture = path.join(root, "fixture"), logs = path.join(fixture, "logs/errors"), evidence = path.join(root, "evidence");
  mkdirSync(logs, { recursive: true });
  const outside = path.join(root, "outside.log"), linked = path.join(logs, "linked.log"), genuine = path.join(logs, "genuine.log"), large = path.join(logs, "large.log");
  writeFileSync(outside, "outside-fixture-private");
  symlinkSync(outside, linked);
  writeFileSync(genuine, "actual native stack\n");
  writeFileSync(large, "bounded stack ".repeat(10000));
  const old = process.env.NEXUM_BROWSER_NATIVE_COVERAGE_DIR;
  process.env.NEXUM_BROWSER_NATIVE_COVERAGE_DIR = evidence;
  t.after(() => old === undefined ? delete process.env.NEXUM_BROWSER_NATIVE_COVERAGE_DIR : process.env.NEXUM_BROWSER_NATIVE_COVERAGE_DIR = old);
  const records = [];
  const error = logPath => ({ code: "NATIVE_OPERATION_FAILED", details: { logPath } });
  const file = retainNativeFailureDiagnostics(fixture, { run: { runId: "run-current", error: error(linked) }, operations: { items: [
    { method: "other-run", originRunId: "run-other", error: error(genuine) },
    { method: "tab.semanticSnapshot", originRunId: "run-current", error: error(genuine) },
    { method: "tab.evaluate", originRunId: "run-current", error: error(large) },
  ] } }, entry => records.push(entry));
  const retained = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(retained.runId, "run-current");
  assert.deepEqual(retained.entries.map(entry => entry.method), ["tab.semanticSnapshot", "tab.evaluate"]);
  assert.equal(retained.entries.reduce((count, entry) => count + entry.bytes, 0), 32768);
  assert.equal(retained.entries[1].truncated, true);
  assert.equal(records[0].kind, "diagnostic");
  assert.doesNotMatch(JSON.stringify(retained), /outside-fixture-private/);
  assert.equal(retainNativeFailureDiagnostics(fixture, { run: { runId: "success" }, operations: { items: [] } }), undefined);
});

test("selected native runs use the latest actual case and never borrow earlier member calls", t => {
  const root = mkdtempSync(path.join(tmpdir(), "nexum-native-merge-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ledger = JSON.parse(readFileSync(new URL("../implementation.json", import.meta.url), "utf8"));
  const scenario = ledger.nativeScenarios[ledger.publicMembers.find(member => member.id === "X103").nativeCases[0]];
  const create = (name, status, members) => {
    const directory = path.join(root, name);
    mkdirSync(path.join(directory, "traces"), { recursive: true });
    writeFileSync(path.join(directory, "source.json"), JSON.stringify({ sourceSha256: "candidate-a", group: "observation", filter: "actual-selected-filter", files: [scenario.file], platform: "darwin", arch: "arm64" }));
    writeFileSync(path.join(directory, "events.jsonl"), JSON.stringify({ kind: "test", name: scenario.test, file: "/fixture/" + scenario.file, status }) + "\n");
    const traces = [{ kind: "fixture", platform: "darwin", arch: "arm64", node: "v24.22.1", headful: true, clientSha256: "client-a" }, { kind: "browser", browserVersion: "Chrome/160", assetRevision: "asset-a", extensionVersion: "0.0.1" }, ...members.map(member => ({ kind: "sdk", test: scenario.test, member, outcome: "succeeded" }))];
    writeFileSync(path.join(directory, "traces/actual.jsonl"), traces.map(entry => JSON.stringify(entry)).join("\n") + "\n");
    return directory;
  };
  const older = create("older", "passed", ["tab.semanticSnapshot", "tab.writeObservation"]);
  const failure = create("failure", "failed", []);
  let merged = mergeNativeCoverage([older, failure]);
  assert.equal(merged.buckets.length, 1);
  assert.equal(merged.buckets[0].members.find(member => member.id === "X103").status, "scenario_failed");
  assert.equal(merged.buckets[0].failedCases.length, 1);
  assert.equal(merged.buckets[0].failedCases[0].runDirectory, failure);
  assert.equal(merged.buckets[0].selectedRuns[1].source.filter, "actual-selected-filter");
  assert.deepEqual(merged.buckets[0].selectedRuns.map(run => run.source.sourceSha256), ["candidate-a", "candidate-a"]);
  const later = create("later", "passed", ["tab.semanticSnapshot"]);
  merged = mergeNativeCoverage([older, failure, later]);
  assert.equal(merged.buckets[0].failedCases.length, 0);
  assert.equal(merged.buckets[0].members.find(member => member.id === "X103").successfulCalls, 1);
  assert.equal(merged.buckets[0].members.find(member => member.id === "X104").status, "member_not_observed");
  assert.ok(merged.buckets[0].memberNotObserved.some(member => member.id === "X104"));
  assert.equal(merged.statuses, undefined);
});

test("native evidence keeps platforms, headful modes and browser versions in independent buckets", t => {
  const root = mkdtempSync(path.join(tmpdir(), "nexum-native-identities-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const create = (name, platform, browserVersion, headful = true) => {
    const directory = path.join(root, name);
    mkdirSync(path.join(directory, "traces"), { recursive: true });
    writeFileSync(path.join(directory, "source.json"), JSON.stringify({ sourceSha256: name, group: "core", filter: null, platform, arch: "arm64" }));
    writeFileSync(path.join(directory, "events.jsonl"), "");
    writeFileSync(path.join(directory, "traces/actual.jsonl"), [{ kind: "fixture", platform, arch: "arm64", node: "v24.22.1", headful, clientSha256: "client-a" }, { kind: "browser", browserVersion, assetRevision: "asset-a", extensionVersion: "0.0.1" }].map(entry => JSON.stringify(entry)).join("\n") + "\n");
    return directory;
  };
  const mac = create("mac", "darwin", "Chrome/160");
  const linux = create("linux", "linux", "Chrome/160");
  const upgraded = create("upgraded", "darwin", "Chrome/161");
  const headless = create("headless", "darwin", "Chrome/160", false);
  const report = mergeNativeCoverage([mac, linux, upgraded, headless]);
  assert.equal(report.buckets.length, 4);
  assert.equal(report.crossIdentityAggregation, "rejected");
  assert.equal(report.statuses, undefined);
  assert.throws(() => collectNativeCoverage([mac, linux]), /Mixed native identities/);
  const trace = path.join(mac, "traces/actual.jsonl");
  writeFileSync(trace, readFileSync(trace, "utf8") + JSON.stringify({ kind: "browser", browserVersion: "Chrome/161", assetRevision: "asset-a", extensionVersion: "0.0.1" }) + "\n");
  assert.throws(() => mergeNativeCoverage([mac]), /Mixed browser\/asset versions/);
  assert.throws(() => mergeNativeCoverage([linux, linux]), /same run twice/);
});

test("native evidence cannot combine changed source, Node, Host overrides or experimental browser features", t => {
  const root = mkdtempSync(path.join(tmpdir(), "nexum-native-source-identities-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const create = (name, { sourceSha256 = "candidate-a", node = "v24.22.1", coreDist, webmcpTesting = false } = {}) => {
    const directory = path.join(root, name);
    mkdirSync(path.join(directory, "traces"), { recursive: true });
    writeFileSync(path.join(directory, "source.json"), JSON.stringify({ sourceSha256, platform: "darwin", arch: "arm64", configuration: { coreDist, webmcpTesting } }));
    writeFileSync(path.join(directory, "events.jsonl"), "");
    writeFileSync(path.join(directory, "traces/actual.jsonl"), [
      { kind: "fixture", platform: "darwin", arch: "arm64", node, headful: true, clientSha256: "client-a" },
      { kind: "browser", browserVersion: "Chrome/159", assetRevision: "asset-a" },
    ].map(entry => JSON.stringify(entry)).join("\n") + "\n");
    return directory;
  };
  const original = create("original"), same = create("same");
  assert.equal(mergeNativeCoverage([original, same]).buckets.length, 1);
  for (const [name, changed] of [
    ["source", { sourceSha256: "candidate-b" }], ["node", { node: "v22.22.0" }],
    ["host", { coreDist: "/fixture/previous-host" }], ["feature", { webmcpTesting: true }],
  ]) {
    const other = create(name, changed);
    assert.equal(mergeNativeCoverage([original, other]).buckets.length, 2, name);
    assert.throws(() => collectNativeCoverage([original, other]), /Mixed native identities/, name);
  }
});

test("native coverage failure diagnostics retain bounded causes without assertion values or credentials", async () => {
  const secret = "NEXUM_REDACTION_SENTINEL_9f7c2e6413a84f55b8d2a6c0197e3f40";
  const error = Object.assign(new Error(`Native failure at https://user:${secret}@example.invalid/path?token=${secret} with Bearer ${secret}`), { code: "INPUT_UNCONFIRMED", cause: new Error("inner setup failure"), actual: secret });
  async function* events() { yield { type: "test:fail", data: { name: "native example", file: "/fixture/test.mjs", details: { error } } }; }
  const output = [];
  for await (const line of nativeCoverageReporter(events())) output.push(JSON.parse(line));
  assert.equal(output[0].status, "failed");
  assert.equal(output[0].error.code, "INPUT_UNCONFIRMED");
  assert.match(output[0].error.stack, /Native failure/);
  assert.equal(output[0].error.cause.message, "inner setup failure");
  assert.equal(JSON.stringify(output).includes(secret), false, "The explicit secret must not survive in any diagnostic field.");
  for (const value of [output[0].error.message, output[0].error.stack]) {
    assert.match(value, /https:\/\/example\.invalid\/path\?REDACTED/);
    assert.doesNotMatch(value, /https:\/\/user:/);
    assert.doesNotMatch(value, /[?&]token=/);
    assert.match(value, /Bearer \[REDACTED\]/);
  }
  assert.equal(output[0].error.actual, undefined);
});

test("native member tracing forwards frozen facades, unwraps Locator arguments and records actual outcomes", async () => {
  const events = [];
  let seen;
  const locator = Object.freeze({
    and(other) { assert.equal(other, locator); return this; },
    filter(options) { assert.equal(options.has, locator); return this; },
    async count() { return 3; },
    async click() { throw Object.assign(new Error("private test message"), { code: "STALE_REF" }); },
  });
  const tab = Object.freeze({
    id: "private-test-tab",
    playwright: Object.freeze({ locator() { return locator; } }),
    async getJsDialog() { return Object.freeze({ type: "confirm", async dismiss() {} }); },
  });
  const browser = Object.freeze({
    tabs: Object.freeze({ async get() { return tab; } }),
    user: Object.freeze({ async claimTab(value) { seen = value; return tab; } }),
  });
  const client = traceNativeClient(Object.freeze({ browsers: Object.freeze({ async get() { return browser; } }) }), entry => events.push(entry));
  const selected = await client.browsers.get("private-browser-id");
  const selectedTab = await selected.tabs.get("private-tab-id");
  assert.equal(selectedTab.id, tab.id);
  const target = selectedTab.playwright.locator("#private-selector");
  assert.equal(await target.and(target).filter({ has: target }).count(), 3);
  await assert.rejects(target.click(), { code: "STALE_REF" });
  const descriptor = { id: "test-tab" };
  await selected.user.claimTab(descriptor);
  assert.equal(seen, descriptor);
  const dialog = await selectedTab.getJsDialog();
  assert.equal(dialog.type, "confirm");
  await dialog.dismiss();
  assert.ok(events.some(event => event.member === "locator.and" && event.outcome === "succeeded"));
  assert.ok(events.some(event => event.member === "locator.count" && event.outcome === "succeeded"));
  assert.ok(events.some(event => event.member === "locator.click" && event.outcome === "failed" && event.code === "STALE_REF"));
  assert.ok(events.some(event => event.member === "dialog.type" && event.detail === "confirm"));
  assert.doesNotMatch(JSON.stringify(events), /private/);
});

test("native coverage instruments only the private package copy and records its actual factory results", async t => {
  const root = mkdtempSync(path.join(tmpdir(), "nexum-native-coverage-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const previous = process.env.NEXUM_BROWSER_NATIVE_COVERAGE_DIR;
  process.env.NEXUM_BROWSER_NATIVE_COVERAGE_DIR = path.join(root, "evidence");
  t.after(() => previous === undefined ? delete process.env.NEXUM_BROWSER_NATIVE_COVERAGE_DIR : process.env.NEXUM_BROWSER_NATIVE_COVERAGE_DIR = previous);
  mkdirSync(path.join(root, "dist/client"), { recursive: true });
  writeFileSync(path.join(root, "package.json"), '{"type":"module"}');
  writeFileSync(path.join(root, "dist/client/index.js"), "export function createBrowserClient(){return Object.freeze({browsers:Object.freeze({async list(){return [{id:'private'}];}})});}");
  prepareNativeCoverage(root, "actual test fixture");
  const { createBrowserClient } = await import(pathToFileURL(path.join(root, "dist/client/index.js")).href);
  assert.deepEqual(await createBrowserClient().browsers.list(), [{ id: "private" }]);
  const { readdirSync } = await import("node:fs");
  const trace = readFileSync(path.join(root, "evidence", readdirSync(path.join(root, "evidence"))[0]), "utf8");
  assert.match(trace, /"member":"client.browsers.list","outcome":"succeeded"/);
  assert.doesNotMatch(trace, /private/);
});

test("native WebMCP tracing keeps fetched tool data cloneable while tracking bound invocation", async t => {
  for (const tools of [[], [{ name: "owned_echo", documentRevision: "document", registrationRevision: "registration", inputSchema: { type: "object" } }]]) {
    await t.test(tools.length ? "registered tools" : "domain without registrations", async () => {
      const events = [];
      const descriptor = Object.freeze({ documentRevision: "document", registrationRevision: "registration",
        tools: Object.freeze(tools), async invokeTool(name, args) { return { name, args }; } });
      const tab = Object.freeze({ webmcp: Object.freeze({ async fetchTools() { return descriptor; } }) });
      const selected = Object.freeze({ tabs: Object.freeze({ async get() { return tab; } }) });
      const client = traceNativeClient(Object.freeze({ browsers: Object.freeze({ async get() { return selected; } }) }), entry => events.push(entry));
      const actual = await (await (await client.browsers.get("browser")).tabs.get("1")).webmcp.fetchTools();
      const result = { documentRevision: actual.documentRevision, registrationRevision: actual.registrationRevision, tools: actual.tools };
      assert.equal(Array.isArray(result.tools), true);
      assert.deepEqual(structuredClone(result), { documentRevision: "document", registrationRevision: "registration", tools });
      assert.deepEqual(JSON.parse(JSON.stringify(result)), structuredClone(result));
      assert.deepEqual(await actual.invokeTool("owned_echo", { value: "owned" }), { name: "owned_echo", args: { value: "owned" } });
      assert.ok(events.some(entry => entry.member === "webMcpTools.tools" && entry.outcome === "observed"));
      assert.ok(events.some(entry => entry.member === "webMcpTools.invokeTool" && entry.outcome === "succeeded"));
    });
  }
});

test("native tracing preserves actual SDK Locator brands in cross-realm combination options", async () => {
  const calls = [], events = [], methods = Object.create(null);
  const target = { browserId: "browser", bootId: "boot", browserSessionId: "session", generation: 1, tabId: "1" };
  for (const { path: method } of browserRoutes) {
    const parts = method.split(".");
    let container = methods;
    for (const key of parts.slice(0, -1)) container = container[key] ??= Object.create(null);
    container[parts.at(-1)] = async input => {
      calls.push({ method, input });
      if (method === "browsers.get") return { ...target, id: "browser", name: "Fixture", type: "extension", status: "online" };
      if (method === "tabs.get") return { id: "1", target };
      if (method === "locator.count") return 1;
    };
  }
  const client = traceNativeClient(createBrowserClient(methods), entry => events.push(entry));
  const tab = await (await client.browsers.get("browser")).tabs.get("1");
  const result = await runInNewContext(`(async () => {
    const root = pw.locator('#root'), child = pw.getByTestId('child'), absent = pw.getByText('absent');
    const options = Object.freeze({has:child,hasNot:absent});
    await root.and(child).or(absent).count();
    await root.filter(options).count();
    await root.locator('button', options).count();
    let forged, crossFrame;
    try { root.and({}); } catch (error) { forged = error.code; }
    try { root.filter({has:pw.frameLocator('iframe').getByText('child')}); } catch (error) { crossFrame = error.code; }
    return {forged,crossFrame,originalOptions:Object.isFrozen(options)&&options.has===child&&options.hasNot===absent};
  })()`, { pw: tab.playwright });
  assert.equal(result.forged, "INVALID_ARGUMENT");
  assert.equal(result.crossFrame, "INVALID_ARGUMENT");
  assert.equal(result.originalOptions, true);
  const queries = calls.filter(call => call.method === "locator.count").map(call => call.input.locator.query);
  assert.deepEqual(queries[0], { kind: "or",
    left: { kind: "and", left: { kind: "selector", selector: "#root" }, right: { kind: "testId", value: "child" } },
    right: { kind: "text", matcher: { kind: "text", value: "absent" } },
  });
  for (const query of queries.slice(1)) {
    assert.equal(query.kind, "filter");
    assert.deepEqual(query.has, { kind: "testId", value: "child" });
    assert.deepEqual(query.hasNot, { kind: "text", matcher: { kind: "text", value: "absent" } });
  }
  for (const member of ["locator.and", "locator.or", "locator.filter", "locator.locator"])
    assert.ok(events.some(entry => entry.member === member && entry.outcome === "succeeded"), member);
  assert.ok(events.some(entry => entry.member === "locator.and" && entry.outcome === "failed" && entry.code === "INVALID_ARGUMENT"));
});

test("native member coverage requires a completed matching scenario and an actual member trace", t => {
  const root = mkdtempSync(path.join(tmpdir(), "nexum-native-report-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, "traces"));
  const ledger = JSON.parse(readFileSync(new URL("../implementation.json", import.meta.url), "utf8"));
  const name = ledger.nativeScenarios[ledger.publicMembers.find(member => member.id === "X103").nativeCases[0]].test;
  const file = "/fixture/packages/browser/" + ledger.nativeScenarios[ledger.publicMembers.find(member => member.id === "X103").nativeCases[0]].file;
  writeFileSync(path.join(root, "events.jsonl"), JSON.stringify({ kind: "test", name, file, status: "passed" }) + "\n");
  writeFileSync(path.join(root, "traces/fixture.jsonl"), JSON.stringify({ kind: "sdk", test: name, member: "tab.semanticSnapshot", outcome: "succeeded" }) + "\n");
  let report = collectNativeCoverage(root);
  assert.equal(report.members.find(member => member.id === "X103").status, "passed_in_run");
  assert.equal(report.members.find(member => member.id === "X104").status, "member_not_observed");
  writeFileSync(path.join(root, "events.jsonl"), JSON.stringify({ kind: "test", name, file, status: "failed" }) + "\n");
  report = collectNativeCoverage(root);
  assert.equal(report.members.find(member => member.id === "X103").status, "scenario_failed");
  writeFileSync(path.join(root, "events.jsonl"), JSON.stringify({ kind: "test", name, file: "/another/test.mjs", status: "passed" }) + "\n");
  assert.equal(collectNativeCoverage(root).members.find(member => member.id === "X103").status, "not_run");
});

test("installation members require their own LAN scenario and cannot borrow manual Remote traces", t => {
  const root = mkdtempSync(path.join(tmpdir(), "nexum-installation-coverage-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, "traces"));
  const ledger = JSON.parse(readFileSync(new URL("../implementation.json", import.meta.url), "utf8"));
  const manual = ledger.nativeScenarios["native-remote-ip-control"];
  const installation = ledger.nativeScenarios["native-installation-lan"];
  for (const id of ["X151", "X152"]) {
    const member = ledger.publicMembers.find(value => value.id === id);
    assert.deepEqual(member.nativeCases, ["native-installation-lan"]);
    assert.equal(member.nativeAcceptance, "not_run");
  }
  const members = ["client.remote.installation", "client.remote.installation.reset"];
  const write = (scenario, observed) => {
    writeFileSync(path.join(root, "events.jsonl"), JSON.stringify({ kind: "test", name: scenario.test, file: "/fixture/" + scenario.file, status: "passed" }) + "\n");
    writeFileSync(path.join(root, "traces/actual.jsonl"), observed.map(member => JSON.stringify({ kind: "sdk", test: scenario.test, member, outcome: "succeeded" })).join("\n") + "\n");
    return collectNativeCoverage(root).members.filter(member => ["X151", "X152"].includes(member.id));
  };
  assert.deepEqual(write(manual, members).map(member => member.status), ["not_run", "not_run"]);
  assert.deepEqual(write(installation, []).map(member => member.status), ["member_not_observed", "member_not_observed"]);
  assert.deepEqual(write(installation, members).map(member => member.status), ["passed_in_run", "passed_in_run"]);
});
