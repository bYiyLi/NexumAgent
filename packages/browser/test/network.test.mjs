import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { createNetworkController, redactNetworkHeaders } from "../browser-extension/network.js";

function fixture(options = {}) {
  const calls = [], controller = new AbortController();
  let now = 1700000000000, network;
  const lease = { id: "lease", runId: "run", attached: new Set([1]), externallyDetached: new Set(), rawFetch: new Set() };
  const command = async (source, method, params) => {
    calls.push({ source, method, params });
    if (options.command) return options.command(source, method, params);
    if (method === "Network.getRequestPostData") return { postData: '{"visible":"request", "password":"REQUEST_SECRET"}' };
    if (method === "Network.getResponseBody") return { body: '{"visible":"response", "token":"RESPONSE_SECRET"}', base64Encoded: false };
    return {};
  };
  const chrome = { tabs: { get: async () => ({ url: "https://example.test/page?credential=PAGE_SECRET" }) }, debugger: { sendCommand: command } };
  network = createNetworkController({ chrome,
    syncFetch: async (current, tabId) => {
      calls.push({ method: "syncFetch", active: network.hasRoutes(current, tabId), patterns: network.patterns(current, tabId) });
      await options.syncFetch?.(current, tabId);
    }, clock: () => now });
  const ctx = { lease, target: { tabId: "1" }, signal: controller.signal,
    router: { attach: async () => {}, send: (ctx, method, params, child) => command({ tabId: 1, ...child }, method, params) } };
  const emit = (method, params, source = { tabId: 1 }, current = lease) => network.event(current, source, method, params);
  const request = (id = "native-1", overrides = {}, source, current) => emit("Network.requestWillBeSent", {
    requestId: id, timestamp: now / 1000, wallTime: now / 1000, type: "Fetch",
    request: { url: "https://user:password@example.test/api?token=URL_SECRET#fragment", method: "POST", hasPostData: true,
      postData: "MUST_NOT_RETAIN", headers: { "Content-Type": "application/json", Authorization: "Bearer HEADER_SECRET", Cookie: "SESSION_SECRET", "X-Token": "TOKEN_SECRET", "X-Visible": "public" } },
    ...overrides,
  }, source, current);
  const response = (id = "native-1", mimeType = "application/json", source) => {
    emit("Network.responseReceived", { requestId: id, response: { status: 200, mimeType, protocol: "h2", headers: { "Content-Type": mimeType, "Set-Cookie": "COOKIE_SECRET", Location: "https://example.test/result?token=LOCATION_SECRET" } } }, source);
    emit("Network.loadingFinished", { requestId: id, timestamp: now / 1000 + .1, encodedDataLength: 80 }, source);
  };
  return { network, ctx, lease, calls, emit, request, response, abort: reason => controller.abort(reason), tick: milliseconds => now += milliseconds };
}
const noSecret = value => assert.doesNotMatch(JSON.stringify(value), /URL_SECRET|HEADER_SECRET|SESSION_SECRET|TOKEN_SECRET|COOKIE_SECRET|LOCATION_SECRET|MUST_NOT_RETAIN|REQUEST_SECRET|RESPONSE_SECRET/);
const paused = (url = "https://example.test/api", overrides = {}) => ({ requestId: "fetch-1", request: { url, method: "GET" }, resourceType: "Fetch", ...overrides });

test("Native Network acceptance parses the actual combined async Run scripts", () => {
  const parse = name => ts.createSourceFile(name, readFileSync(new URL(name, import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const helper = parse("./helpers/native.mjs"), source = parse("./native-network.acceptance.mjs");
  let select;
  function findSelect(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(helper) === "select" && ts.isNoSubstitutionTemplateLiteral(node.initializer)) select = node.initializer.text;
    ts.forEachChild(node, findSelect);
  }
  findSelect(helper);
  assert.equal(typeof select, "string", "The actual native selection script must be found");
  const AsyncFunction = Object.getPrototypeOf(async function() {}).constructor;
  let scripts = 0;
  function check(node) {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
        node.expression.expression.getText(source) === "f" && ["run", "start"].includes(node.expression.name.text)) {
      const code = node.arguments[0];
      assert.ok(ts.isBinaryExpression(code) && code.left.getText(source) === "select" && ts.isNoSubstitutionTemplateLiteral(code.right));
      const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
      assert.doesNotThrow(() => new AsyncFunction("browser", "context", select + code.right.text), `native-network.acceptance.mjs:${line}`);
      scripts++;
    }
    ts.forEachChild(node, check);
  }
  check(source);
  assert.equal(scripts, 6, "Every actual Network native Run must be parsed with its shared prelude");
});

test("Network construction preserves metadata-only targets while actual capture still requires native commands", async () => {
  const network = createNetworkController({ chrome: {}, syncFetch: async () => {} });
  const f = fixture();
  assert.equal(network.hasCapture(f.lease, 1), false);
  await assert.rejects(network.requests(f.ctx), { code: "CAPABILITY_NOT_ALLOWED" });
  await assert.rejects(network.route(f.ctx, { urlPattern: "*" }, { type: "abort" }), { code: "CAPABILITY_NOT_ALLOWED" });
});

test("Network capture is lazy, current-Run scoped, header/URL redacted and never reads bodies implicitly", async () => {
  const f = fixture();
  assert.equal(f.calls.length, 0);
  const initial = await f.network.requests(f.ctx);
  assert.deepEqual(initial.requests, []);
  assert.equal(f.calls[0].method, "Network.enable");
  f.request(); f.response();
  f.request("foreign", {}, { tabId: 2 });
  f.request("foreign-run", {}, { tabId: 1 }, {});
  const page = await f.network.requests(f.ctx);
  assert.equal(page.requests.length, 1);
  const item = page.requests[0];
  assert.equal(item.url, "https://example.test/api");
  assert.equal(item.urlRedacted, true);
  assert.equal(item.state, "complete");
  assert.equal(item.status, 200);
  assert.equal(item.encodedDataLength, 80);
  const details = await f.network.request(f.ctx, item.id);
  assert.equal(details.requestHeaders.Authorization, "[redacted]");
  assert.equal(details.responseHeaders["Set-Cookie"], "[redacted]");
  assert.equal(details.requestHeaders["X-Visible"], "public");
  assert.equal(details.requestBody, undefined);
  assert.equal(details.responseBody, undefined);
  assert.equal(f.calls.filter(c => /get(?:RequestPostData|ResponseBody)/.test(c.method)).length, 0);
  noSecret(details);
});

test("Typed Network capture cannot replace a raw Network owner", async () => {
  const f = fixture(); f.lease.rawNetwork = new Set([1]);
  await assert.rejects(f.network.requests(f.ctx), { code: "CAPABILITY_NOT_ALLOWED" });
  assert.equal(f.calls.length, 0);
});

test("Opaque data/file/blob URLs never expose implicit body payloads or local paths in metadata", async () => {
  const f = fixture(); await f.network.requests(f.ctx);
  for (const [index, value] of ['data:application/json,{"token":"DATA_URL_SECRET"}', 'file:///private/PATH_SECRET.txt', 'blob:https://example.test/BLOB_SECRET'].entries()) {
    f.request(String(index), { request: { url: value, method: "GET", headers: {} } });
  }
  const page = await f.network.requests(f.ctx);
  assert.deepEqual(page.requests.map(item => item.url), ["data:[redacted]", "file:[redacted]", "blob:[redacted]"]);
  assert.doesNotMatch(JSON.stringify(page), /DATA_URL_SECRET|PATH_SECRET|BLOB_SECRET/);
  assert.equal(f.calls.filter(c => /get(?:RequestPostData|ResponseBody)/.test(c.method)).length, 0);
  assert.equal(redactNetworkHeaders({ Location: 'data:text/plain,LOCATION_DATA_SECRET' }).Location, 'data:[redacted]');
});

test("Network pagination uses capture/filter identity and retained requests stay within a bounded ring", async () => {
  const f = fixture(); await f.network.requests(f.ctx);
  f.request("first");
  const original = await f.network.requests(f.ctx);
  f.request("second"); f.request("third");
  const next = await f.network.requests(f.ctx, { cursor: original.nextCursor, limit: 1 });
  assert.equal(next.requests.length, 1);
  assert.equal((await f.network.requests(f.ctx, { cursor: next.nextCursor })).requests.length, 1);
  await assert.rejects(f.network.requests(f.ctx, { cursor: next.nextCursor, method: "GET" }), { code: "STALE_REF" });
  const other = fixture(); await other.network.requests(other.ctx);
  await assert.rejects(other.network.requests(other.ctx, { cursor: next.nextCursor }), { code: "STALE_REF" });
  for (let i = 0; i < 1010; i++) f.request("load-" + i);
  const retained = await f.network.requests(f.ctx, { limit: 100 });
  assert.equal(retained.requests.length, 100);
  assert.equal(retained.truncated, true);
  await assert.rejects(f.network.request(f.ctx, original.requests[0].id), { code: "STALE_REF" });
  await assert.rejects(f.network.requests(f.ctx, { limit: 101 }), { code: "INVALID_ARGUMENT" });
});

test("Explicit text body reads redact secrets, enforce byte budgets, and never fetch binary or unfinished bodies", async () => {
  const f = fixture(); await f.network.requests(f.ctx); f.request();
  const id = (await f.network.requests(f.ctx)).requests[0].id;
  const pending = await f.network.request(f.ctx, id, { responseBody: true });
  assert.equal(pending.responseBody.unavailableReason, "not_finished");
  f.response();
  const details = await f.network.request(f.ctx, id, { requestBody: true, responseBody: true });
  assert.match(details.requestBody.text, /request/);
  assert.match(details.responseBody.text, /response/);
  assert.equal(details.responseBody.redacted, true);
  noSecret(details);
  const tiny = await f.network.request(f.ctx, id, { responseBody: true, maxBytes: 1 });
  assert.ok(new TextEncoder().encode(tiny.responseBody.text).byteLength <= 1);
  assert.equal(tiny.responseBody.truncated, true);
  f.request("binary"); f.response("binary", "image/png");
  const binary = (await f.network.requests(f.ctx)).requests.at(-1).id;
  const count = f.calls.length;
  assert.equal((await f.network.request(f.ctx, binary, { responseBody: true })).responseBody.unavailableReason, "binary");
  assert.equal(f.calls.length, count);
});

test("Body identities preserve child sessions and reject redirects/cancellation during a native read", async () => {
  let resolve;
  const f = fixture({ command: async (source, method) => {
    if (method === "Network.getResponseBody") return await new Promise(r => resolve = r);
    return {};
  } });
  await f.network.requests(f.ctx);
  const source = { tabId: 1, sessionId: "child-session" };
  f.request("same-id", {}, source); f.response("same-id", "application/json", source);
  const id = (await f.network.requests(f.ctx)).requests[0].id;
  const read = f.network.request(f.ctx, id, { responseBody: true });
  await Promise.resolve();
  assert.equal(f.calls.at(-1).source.sessionId, "child-session");
  f.request("same-id", { redirectResponse: { status: 302, headers: {} } }, source);
  resolve({ body: "new document body", base64Encoded: false });
  await assert.rejects(read, { code: "STALE_REF" });
  const freshId = (await f.network.requests(f.ctx)).requests.at(-1).id;
  f.response("same-id", "application/json", source);
  const cancelled = f.network.request(f.ctx, freshId, { responseBody: true });
  await Promise.resolve();
  const stopped = new Error("cancelled original body read");
  f.abort(stopped); resolve({ body: "late", base64Encoded: false });
  await assert.rejects(cancelled, stopped);
});

test("Typed Fetch routes share ownership, preserve exact Origin, and issue one abort or UTF-8 fulfill", async () => {
  const f = fixture();
  f.lease.rawFetch.add(1);
  await assert.rejects(f.network.route(f.ctx, { urlPattern: "*" }, { type: "abort" }), { code: "CAPABILITY_NOT_ALLOWED" });
  assert.equal(f.calls.length, 0);
  f.lease.rawFetch.clear();
  await assert.rejects(f.network.route(f.ctx, { urlPattern: "*" }, { type: "fulfill", status: 200, headers: { "Access-Control-Allow-Origin": "*" } }), { code: "PERMISSION_DENIED" });
  await assert.rejects(f.network.route(f.ctx, { urlPattern: "*" }, { type: "fulfill", status: 200, headers: { "Set-Cookie": "x=1" } }), { code: "PERMISSION_DENIED" });
  const route = await f.network.route(f.ctx, { urlPattern: "https://example.test/api*", method: "GET", resourceType: "Fetch" }, { type: "fulfill", status: 201, headers: { "Content-Type": "text/plain" }, body: "你好" });
  assert.equal(f.network.hasRoutes(f.lease, 1), true);
  assert.equal(await f.network.paused(f.lease, { tabId: 1 }, paused("https://else.test/api")), false);
  assert.equal(await f.network.paused(f.lease, { tabId: 1 }, paused("https://example.test/api", { responseStatusCode: 200 })), false);
  assert.equal(await f.network.paused(f.lease, { tabId: 1 }, paused("https://example.test/api?case=fulfill", { resourceType: "XHR" })), false);
  assert.equal(await f.network.paused(f.lease, { tabId: 1 }, paused("https://example.test/api?case=fulfill")), true);
  const fulfilled = f.calls.filter(c => c.method === "Fetch.fulfillRequest");
  assert.equal(fulfilled.length, 1);
  assert.equal(new TextDecoder().decode(Uint8Array.from(atob(fulfilled[0].params.body), c => c.charCodeAt(0))), "你好");
  const abort = await f.network.route(f.ctx, { urlPattern: "*" }, { type: "abort", reason: "Aborted" });
  assert.equal(await f.network.paused(f.lease, { tabId: 1 }, paused()), true);
  assert.equal(f.calls.at(-1).method, "Fetch.failRequest");
  assert.equal(f.calls.at(-1).params.errorReason, "Aborted");
  assert.deepEqual(await f.network.unroute(f.ctx, abort.id), { removed: true });
  assert.deepEqual(await f.network.unroute(f.ctx, route.id), { removed: true });
  assert.equal(f.calls.at(-1).active, false);
  assert.equal(f.calls.filter(c => c.method === "Fetch.enable" || c.method === "Fetch.disable").length, 0);
});

test("Fetch route resource types use the exact current Network request identity without conflating XHR and Fetch", async () => {
  const f = fixture();
  await f.network.route(f.ctx, { urlPattern: "https://example.test/api*", resourceType: "Fetch" }, { type: "fulfill", status: 201, body: "correlated fetch" });
  f.request("network-fetch", { request: { url: "https://example.test/api?case=fulfill", method: "GET", headers: {} } });
  const actual = paused("https://example.test/api?case=fulfill", { resourceType: "XHR", networkId: "network-fetch" });
  assert.equal(await f.network.paused(f.lease, { tabId: 1 }, { ...actual, networkId: undefined }), false);
  assert.equal(await f.network.paused(f.lease, { tabId: 1 }, { ...actual, networkId: "unrelated" }), false);
  assert.equal(await f.network.paused(f.lease, { tabId: 1, sessionId: "another-frame" }, actual), false);
  assert.equal(await f.network.paused(f.lease, { tabId: 1 }, actual), true);
  f.request("network-xhr", { type: "XHR", request: { url: "https://example.test/api?case=xhr", method: "GET", headers: {} } });
  assert.equal(await f.network.paused(f.lease, { tabId: 1 }, paused("https://example.test/api?case=xhr", { networkId: "network-xhr" })), false);
  assert.equal(f.calls.filter(call => call.method === "Fetch.fulfillRequest").length, 1);
});

test("A failed Fetch terminal acknowledgement never falls back to replay or continue, and cleanup does not reattach", async () => {
  let failDisable = true;
  const f = fixture({ command: async (source, method) => {
    if (method === "Fetch.failRequest") throw new Error("native outcome unknown");
    if (method === "Network.disable" && failDisable) throw new Error("disconnect");
    return {};
  } });
  await f.network.route(f.ctx, { urlPattern: "*" }, { type: "abort" });
  await assert.rejects(f.network.paused(f.lease, { tabId: 1 }, paused()), { code: "CDP_DISCONNECTED", effect: "unknown" });
  assert.equal(f.calls.filter(c => c.method === "Fetch.failRequest").length, 1);
  assert.equal(f.calls.filter(c => c.method === "Fetch.continueRequest").length, 0);
  await assert.rejects(f.network.release(f.lease, 1), { code: "CDP_DISCONNECTED" });
  assert.equal(f.network.hasCapture(f.lease, 1), true);
  failDisable = false; await f.network.release(f.lease, 1);
  assert.equal(f.network.hasCapture(f.lease, 1), false);
  const detached = fixture(); await detached.network.requests(detached.ctx);
  detached.lease.externallyDetached.add(1);
  const count = detached.calls.length;
  await detached.network.release(detached.lease, 1);
  assert.equal(detached.calls.length, count);
  assert.equal(detached.lease.unconfirmedControls, true);
});

test("Unroute/navigation/end prevent queued Fetch dispatch and capture release can close before a late native acknowledgement", async () => {
  let resolve;
  const f = fixture({ command: async (source, method) => method === "Fetch.fulfillRequest" ? new Promise(r => resolve = r) : {} });
  const rule = await f.network.route(f.ctx, { urlPattern: "*" }, { type: "abort" });
  const queued = f.network.paused(f.lease, { tabId: 1 }, paused());
  await f.network.unroute(f.ctx, rule.id);
  assert.equal(await queued, false);
  await f.network.route(f.ctx, { urlPattern: "*" }, { type: "fulfill", status: 200, body: "test" });
  const inFlight = f.network.paused(f.lease, { tabId: 1 }, paused());
  await Promise.resolve();
  f.lease.ended = true;
  await f.network.release(f.lease, 1);
  assert.equal(f.network.hasCapture(f.lease, 1), false);
  resolve({}); assert.equal(await inFlight, true);
  assert.equal(f.calls.filter(c => c.method === "Fetch.fulfillRequest").length, 1);
  assert.equal(f.calls.filter(c => c.method === "Fetch.continueRequest").length, 0);
  const nav = fixture(); await nav.network.route(nav.ctx, { urlPattern: "*" }, { type: "abort" });
  await nav.network.navigation(nav.lease, 1);
  assert.equal(nav.network.hasRoutes(nav.lease, 1), false);
});

test("HAR exports real bounded redacted JSON and freezes collection at its duration without retaining body data", async () => {
  const f = fixture(); await f.network.requests(f.ctx); f.request("before"); f.response("before");
  await f.network.harStart(f.ctx, { maxEntries: 1, maxBytes: 4096, maxDurationMs: 100 });
  f.tick(1); f.request("first"); f.response("first");
  f.request("overflow"); f.response("overflow");
  f.tick(101); f.request("after-expiry"); f.response("after-expiry");
  const artifact = await f.network.harStop(f.ctx);
  assert.equal(artifact.name, "network.har"); assert.equal(artifact.mimeType, "application/json");
  const har = JSON.parse(artifact.text);
  assert.equal(har.log.version, "1.2"); assert.equal(har.log.entries.length, 1);
  assert.equal(har._nexum.truncated, true);
  assert.equal(har.log.entries[0].response.status, 200);
  assert.equal(har.log.entries[0].request.postData, undefined);
  assert.equal(har.log.entries[0].response.content.text, undefined);
  assert.ok(new TextEncoder().encode(artifact.text).byteLength <= 4096);
  noSecret(har);
  await assert.rejects(f.network.harStop(f.ctx), { code: "INVALID_TARGET" });
  const freeze = fixture(); await freeze.network.harStart(freeze.ctx, { maxDurationMs: 100 });
  freeze.request(); freeze.tick(101); freeze.response();
  assert.equal(JSON.parse((await freeze.network.harStop(freeze.ctx)).text).log.entries[0]._nexum.state, "pending");
});

test("Total explicit body reads have a Run-target budget and tiny HAR budgets report truncation truthfully", async () => {
  const f = fixture({ command: async (source, method) => method === "Network.getResponseBody" ? { body: "x".repeat(262144), base64Encoded: false } : {} });
  await f.network.requests(f.ctx); f.request(); f.response("native-1", "text/plain");
  const id = (await f.network.requests(f.ctx)).requests[0].id;
  for (let i = 0; i < 4; i++) assert.equal((await f.network.request(f.ctx, id, { responseBody: true, maxBytes: 262144 })).responseBody.text.length, 262144);
  const count = f.calls.length;
  assert.equal((await f.network.request(f.ctx, id, { responseBody: true })).responseBody.unavailableReason, "budget_exhausted");
  assert.equal(f.calls.length, count);
  const har = fixture(); await har.network.harStart(har.ctx, { maxBytes: 1024 }); har.request(); har.response();
  const result = await har.network.harStop(har.ctx);
  assert.ok(new TextEncoder().encode(result.text).byteLength <= 1024);
  assert.equal(JSON.parse(result.text)._nexum.truncated, true);
});

test("Credential redaction checks original long header names and complete multiword values before byte truncation", async () => {
  const headers = redactNetworkHeaders({ ["A".repeat(260) + "-Api-Key"]: "LONG_HEADER_CREDENTIAL", "X-Metadata": '{"password":"ALPHA BRAVO CHARLIE"}', "X-Unterminated": 'token="ONE TWO THREE' });
  assert.doesNotMatch(JSON.stringify(headers), /LONG_HEADER_CREDENTIAL|ALPHA|BRAVO|CHARLIE|ONE|TWO|THREE/);
  const f = fixture({ command: async (source, method) => method === "Network.getResponseBody" ? { body: JSON.stringify({ password: "ALPHA BRAVO CHARLIE", tail: "x".repeat(1024) }), base64Encoded: false } : {} });
  await f.network.requests(f.ctx); f.request(); f.response();
  const id = (await f.network.requests(f.ctx)).requests[0].id;
  const result = await f.network.request(f.ctx, id, { responseBody: true, maxBytes: 64 });
  assert.equal(result.responseBody.redacted, true);
  assert.equal(result.responseBody.truncated, true);
  assert.doesNotMatch(result.responseBody.text, /ALPHA|BRAVO|CHARLIE/);
});

test("Glob routes use bounded nonbacktracking matching for hostile star patterns and support question wildcards", { timeout: 2000 }, async () => {
  const f = fixture();
  await f.network.route(f.ctx, { urlPattern: "*a".repeat(40) + "b" }, { type: "abort" });
  assert.equal(await f.network.paused(f.lease, { tabId: 1 }, paused("https://example.test/" + "a".repeat(8192))), false);
  const exact = await f.network.route(f.ctx, { urlPattern: "https://example.test/a?c*" }, { type: "abort" });
  assert.equal(await f.network.paused(f.lease, { tabId: 1 }, paused("https://example.test/abc/tail")), true);
  assert.equal(await f.network.paused(f.lease, { tabId: 1 }, paused("https://example.test/ac/tail")), false);
  await f.network.unroute(f.ctx, exact.id);
});

test("Native request identity reuse preserves prior confirmed states instead of inventing redirects", async () => {
  const f = fixture(); await f.network.requests(f.ctx); f.request(); f.response();
  const id = (await f.network.requests(f.ctx)).requests[0].id;
  f.request();
  assert.equal((await f.network.request(f.ctx, id)).state, "complete");
  assert.equal((await f.network.request(f.ctx, id, { responseBody: true })).responseBody.unavailableReason, "not_available");
});

test("Expanded redaction output is charged against the same Run-target total body budget", async () => {
  const body = JSON.stringify(Object.fromEntries(Array.from({ length: 10000 }, (_, index) => ["token" + index, "x"])));
  const f = fixture({ command: async (source, method) => method === "Network.getResponseBody" ? { body, base64Encoded: false } : {} });
  await f.network.requests(f.ctx); f.request(); f.response();
  const id = (await f.network.requests(f.ctx)).requests[0].id;
  let returned = 0, exhausted = false;
  for (let i = 0; i < 10; i++) {
    const value = (await f.network.request(f.ctx, id, { responseBody: true, maxBytes: 262144 })).responseBody;
    if (value.unavailableReason === "budget_exhausted") { exhausted = true; break; }
    returned += new TextEncoder().encode(value.text).byteLength;
  }
  assert.equal(exhausted, true);
  assert.ok(returned <= 1024 * 1024, String(returned));
});
