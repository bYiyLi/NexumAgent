import assert from "node:assert/strict";
import test from "node:test";
import Ajv from "ajv";
import { browserRoutes, createBrowserClient } from "../dist/client/index.js";
import { browserResultContract } from "../dist/extension/result-contracts.js";

const target = {
  browserId: "p1-browser", bootId: "p1-boot", browserSessionId: "p1-session",
  generation: 1, tabId: "42", controlEpoch: "p1-epoch", pageVersion: 7,
};
const { pageVersion: observedPageVersion, ...wireTarget } = target;
const info = {
  id: target.browserId, name: "P1 fixture", type: "extension", status: "online",
  bootId: target.bootId, browserSessionId: target.browserSessionId, generation: target.generation,
};
function fixture(handlers = {}) {
  const calls = [], methods = Object.create(null);
  for (const { path } of browserRoutes) {
    const parts = path.split(".");
    let node = methods;
    for (const name of parts.slice(0, -1)) node = node[name] ??= Object.create(null);
    node[parts.at(-1)] = async input => {
      calls.push({ path, input });
      if (handlers[path]) return handlers[path](input);
      if (path === "browsers.get") return { ...info };
      if (path === "tabs.get") return { id: target.tabId, target: { ...target } };
      return input;
    };
  }
  const client = createBrowserClient(methods);
  return { calls, client, tab: async () => (await client.browsers.get(info.id)).tabs.get(target.tabId) };
}

test("P1 SDK facades dispatch exact typed operations with the fixed Tab identity", async () => {
  const f = fixture(), tab = await f.tab();
  const operations = [
    ["network.requests", () => tab.network.requests({ limit: 2, url: "/api", method: "GET", resourceType: "Fetch" }), { options: { limit: 2, url: "/api", method: "GET", resourceType: "Fetch" } }],
    ["network.request", () => tab.network.request("req-1", { responseBody: true, maxBytes: 1024 }), { id: "req-1", options: { responseBody: true, maxBytes: 1024 } }],
    ["network.route", () => tab.network.route({ urlPattern: "https://example.test/api/*" }, { type: "abort", reason: "BlockedByClient" }), { matcher: { urlPattern: "https://example.test/api/*" }, action: { type: "abort", reason: "BlockedByClient" } }],
    ["network.unroute", () => tab.network.unroute("route-1"), { id: "route-1" }],
    ["network.har.start", () => tab.network.har.start({ maxEntries: 20 }), { options: { maxEntries: 20 } }],
    ["network.har.stop", () => tab.network.har.stop(), {}],
    ["storage.keys", () => tab.storage.local.keys({ limit: 2 }), { area: "local", options: { limit: 2 } }],
    ["storage.entries", () => tab.storage.session.entries({ origin: "https://example.test", maxBytes: 1024 }), { area: "session", options: { origin: "https://example.test", maxBytes: 1024 } }],
    ["storage.get", () => tab.storage.local.get("", { maxBytes: 1024 }), { area: "local", key: "", options: { maxBytes: 1024 } }],
    ["diagnostics.console", () => tab.diagnostics.console({ levels: ["warn"], includeText: true }), { options: { levels: ["warn"], includeText: true } }],
    ["diagnostics.errors", () => tab.diagnostics.errors({ cursor: "cursor-1", limit: 2 }), { options: { cursor: "cursor-1", limit: 2 } }],
    ["diagnostics.trace.start", () => tab.diagnostics.trace.start({ maxDurationMs: 1000, maxEvents: 50 }), { options: { maxDurationMs: 1000, maxEvents: 50 } }],
    ["diagnostics.trace.stop", () => tab.diagnostics.trace.stop(), {}],
    ["visual.capture", () => tab.visual.capture({ maxEdgePx: 1200 }), { options: { maxEdgePx: 1200 } }],
    ["visual.diff", () => tab.visual.diff("capture-1", { image: true, threshold: 3 }), { id: "capture-1", options: { image: true, threshold: 3 } }],
    ["visual.recording.start", () => tab.visual.recording.start({ durationMs: 1000, frameRate: 10 }), { options: { durationMs: 1000, frameRate: 10 } }],
    ["visual.recording.stop", () => tab.visual.recording.stop("recording-1"), { id: "recording-1" }],
  ];
  for (const [path, invoke, fields] of operations) {
    await invoke();
    assert.deepEqual(f.calls.at(-1), { path, input: { target: wireTarget, ...fields } });
  }
  for (const group of [tab.network, tab.network.har, tab.storage, tab.storage.local, tab.storage.session, tab.diagnostics, tab.diagnostics.trace, tab.visual, tab.visual.recording])
    assert.ok(Object.isFrozen(group));
  const before = f.calls.length;
  await assert.rejects(tab.network.requests({ includeCredentials: true }), { code: "INVALID_ARGUMENT" });
  await assert.rejects(tab.storage.local.entries({ clear: true }), { code: "INVALID_ARGUMENT" });
  await assert.rejects(tab.visual.recording.start({ systemAudio: true }), { code: "INVALID_ARGUMENT" });
  assert.equal(f.calls.length, before);
});

test("Cookie metadata requires an explicit current authorized Tab and rejects target substitution", async () => {
  const f = fixture(), selected = await f.client.browsers.get(info.id);
  await selected.cookies.list({ tabId: target.tabId, origin: "https://example.test", limit: 3 });
  assert.deepEqual(f.calls.slice(-2), [
    { path: "tabs.get", input: { target: { browserId: target.browserId, bootId: target.bootId, browserSessionId: target.browserSessionId, generation: 1 }, id: target.tabId } },
    { path: "cookies.list", input: { target: wireTarget, options: { origin: "https://example.test", limit: 3 } } },
  ]);
  const before = f.calls.length;
  await assert.rejects(selected.cookies.list({}), { code: "INVALID_ARGUMENT" });
  await assert.rejects(selected.cookies.list({ tabId: target.tabId, includeValues: true }), { code: "INVALID_ARGUMENT" });
  assert.equal(f.calls.length, before);
  const foreign = fixture({ "tabs.get": () => ({ id: target.tabId, target: { ...target, browserSessionId: "other-session" } }) });
  const foreignBrowser = await foreign.client.browsers.get(info.id);
  await assert.rejects(foreignBrowser.cookies.list({ tabId: target.tabId }), { code: "INVALID_ARGUMENT" });
  assert.equal(foreign.calls.some(call => call.path === "cookies.list"), false);
});

test("P1 route schemas reject unbounded, credential and unsupported mutation inputs", () => {
  const ajv = new Ajv({ strict: false, allErrors: true });
  const validate = path => ajv.compile(browserRoutes.find(route => route.path === path).inputSchema);
  const cases = [
    ["network.requests", { options: { limit: 101 } }],
    ["network.request", { id: "req", options: { maxBytes: 262145 } }],
    ["network.route", { matcher: { urlPattern: "*" }, action: { type: "fulfill", status: 200, allowOrigin: "*" } }],
    ["network.route", { matcher: { urlPattern: "*" }, action: { type: "abort", body: "invalid" } }],
    ["network.har.start", { options: { maxDurationMs: 120001 } }],
    ["storage.get", { area: "local", key: "secret\0key" }],
    ["storage.entries", { area: "local", options: { maxBytes: 262145 } }],
    ["cookies.list", { options: { includeValues: true } }],
    ["diagnostics.console", { options: { levels: ["verbose"] } }],
    ["diagnostics.errors", { options: { includeText: true, limit: 201 } }],
    ["diagnostics.trace.start", { options: { maxEvents: 5001 } }],
    ["visual.capture", { options: { maxEdgePx: 0 } }],
    ["visual.capture", { options: { maxEdgePx: 16385 } }],
    ["visual.diff", { id: "capture", options: { threshold: 256 } }],
    ["visual.recording.start", { options: { durationMs: 30001 } }],
    ["visual.recording.start", { options: { maxBytes: 33554433 } }],
  ];
  for (const [path, fields] of cases)
    assert.equal(validate(path)({ target, ...fields }), false, path + " must reject invalid input");
  assert.equal(validate("storage.get")({ target, area: "session", key: "" }), true);
  assert.equal(validate("network.route")({ target, matcher: { urlPattern: "https://example.test/*" }, action: { type: "fulfill", status: 200, headers: { "content-type": "text/plain" }, body: "ok" } }), true);
  assert.equal(validate("visual.recording.start")({ target, options: { durationMs: 100, frameRate: 1, maxWidth: 1, maxHeight: 1, maxBytes: 1024 } }), true);
});

test("visual binary results and materialized artifacts remain native values", async () => {
  const image = Uint8Array.of(137, 80, 78, 71);
  const artifact = { path: "/work/video.mp4", name: "video.mp4", mimeType: "video/mp4", size: 1234, sha256: "a".repeat(64) };
  const result = { artifact, mimeType: "video/mp4", bytes: 1234, durationMs: 1000, stopReason: "requested", droppedFrames: null, state: "closed" };
  const f = fixture({
    "visual.diff": () => ({ changed: true, changedPixels: 1, totalPixels: 100, pixelChangeRatio: .01, image, mimeType: "image/png" }),
    "visual.recording.stop": () => result,
    "network.har.stop": () => ({ ...artifact, name: "network.har", mimeType: "application/json" }),
  });
  const tab = await f.tab();
  assert.equal((await tab.visual.diff("capture", { image: true })).image, image);
  assert.equal(await tab.visual.recording.stop("recording"), result);
  assert.equal((await tab.network.har.stop()).name, "network.har");
});

test("P2 performance and accessibility facades preserve exact options and reject unsupported inputs", async () => {
  const f = fixture(), tab = await f.tab();
  const operations = [
    ["performance.timing", () => tab.performance.timing({ limit: 2, maxBytes: 4096 }), { options: { limit: 2, maxBytes: 4096 } }],
    ["performance.metrics", () => tab.performance.metrics(), {}],
    ["audit.accessibility", () => tab.audit.accessibility({ framePath: ["#frame"], runOnly: ["wcag2a"], maxNodes: 10, maxBytes: 1024, timeoutMs: 1000 }), { options: { framePath: ["#frame"], runOnly: ["wcag2a"], maxNodes: 10, maxBytes: 1024, timeoutMs: 1000 } }],
  ];
  for (const [path, invoke, fields] of operations) {
    await invoke();
    assert.deepEqual(f.calls.at(-1), { path, input: { target: wireTarget, ...fields } });
  }
  const before = f.calls.length;
  await assert.rejects(tab.audit.accessibility({ includeHtml: true }), { code: "INVALID_ARGUMENT" });
  assert.equal("profile" in tab.performance, false);
  assert.deepEqual(Object.keys(tab.performance).sort(), ["metrics", "timing"]);
  assert.equal(browserRoutes.some(route => route.path.startsWith("performance.profile.")), false);
  assert.equal(f.calls.length, before);
  const ajv = new Ajv({ strict: false });
  for (const [path, fields] of [
    ["performance.timing", { options: { limit: 501 } }],
    ["audit.accessibility", { options: { runOnly: [] } }],
    ["audit.accessibility", { options: { runOnly: ["wcag3"] } }],
    ["audit.accessibility", { options: { runOnly: ["wcag21aaa"] } }],
    ["audit.accessibility", { options: { framePath: Array(9).fill("iframe") } }],
    ["audit.accessibility", { options: { maxNodes: 1001 } }],
    ["audit.accessibility", { options: { timeoutMs: 0 } }],
  ]) assert.equal(ajv.compile(browserRoutes.find(route => route.path === path).inputSchema)({ target, ...fields }), false, path);
});

test("new result contracts describe binary semantics and reject credentials or unrecognized output fields", () => {
  const ajv = new Ajv({ strict: false });
  const validate = path => ajv.compile(browserResultContract(path).outputSchema);
  for (const route of browserRoutes.filter(route => /^(network|storage|cookies|diagnostics|visual|performance|audit)\./.test(route.path)))
    assert.ok(browserResultContract(route.path).description.startsWith(route.path + "："));
  assert.equal(browserResultContract("visual.diff").outputSchema, undefined);
  assert.match(browserResultContract("visual.diff").description, /PNG Uint8Array/);
  const metadata = { name: "session", domain: "example.test", path: "/", secure: true, httpOnly: true };
  assert.equal(validate("cookies.list")({ origin: "https://example.test", items: [metadata], truncated: false }), true);
  assert.equal(validate("cookies.list")({ origin: "https://example.test", items: [{ ...metadata, value: "secret" }], truncated: false }), false);
  const entry = { id: "1", level: "log", timestamp: 1000, argumentTypes: ["string"], textRedacted: true };
  assert.equal(validate("diagnostics.console")({ entries: [entry], nextCursor: "next", truncated: false, hasMore: false }), true);
  assert.equal(validate("diagnostics.console")({ entries: [{ ...entry, rawValue: "secret" }], nextCursor: "next", truncated: false, hasMore: false }), false);
  assert.equal(validate("diagnostics.trace.start")({ id: "trace", source: "browser-global", startedAt: 0, maxDurationMs: 100, maxEvents: 1, maxBytes: 1024 }), false);
  const artifact = { path: "/work/video.mp4", name: "video.mp4", mimeType: "video/mp4", size: 1234, sha256: "a".repeat(64) };
  assert.equal(validate("visual.recording.stop")({ artifact, mimeType: "video/mp4", bytes: 1234, durationMs: 100, stopReason: "requested", droppedFrames: null, state: "closed" }), true);
  const audit = {
    target, framePath: [], engine: "axe-core", engineVersion: "4.14.1", coverage: "complete", truncated: false, warnings: [],
    counts: { violations: 1, incomplete: 0, passes: 0, inapplicable: 0 }, elementCount: 1, affectedNodes: 1,
    issues: [{ id: "button-name", kind: "violations", impact: "critical", tags: ["wcag2a"], help: "Buttons must have discernible text", nodeCount: 1, nodes: [{ ref: "current-ref" }] }],
  };
  assert.equal(validate("audit.accessibility")(audit), true);
  assert.equal(validate("audit.accessibility")({ ...audit, issues: [{ ...audit.issues[0], html: "<button>secret</button>" }] }), false);
  assert.equal(validate("audit.accessibility")({ ...audit, issues: [{ ...audit.issues[0], nodes: [{ ref: "current-ref", backendNodeId: 99 }] }] }), false);
});
