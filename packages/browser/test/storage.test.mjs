import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { createStorageController } from "../browser-extension/storage.js";

class Store {
  constructor(entries = []) { this.entries = new Map(entries); }
  get length() { return this.entries.size; }
  key(index) { return [...this.entries.keys()][index] ?? null; }
  getItem(key) { return this.entries.get(key) ?? null; }
}
function fixture() {
  const calls = [], controller = createStorageController(), stop = new AbortController();
  const local = new Store([["theme", "dark"], ["layout", '{ "columns": 2 }'], ["auth_token", "DO_NOT_RETURN"]]);
  const session = new Store([["tab", "private-to-tab"]]);
  let doc = { documentId: "native-doc-1", url: "https://example.test/app?token=DO_NOT_RETURN#secret", documentLifecycle: "active" };
  let afterInjection, holdInjection, afterCookies;
  let cookies = [{ name: "sid", value: "DO_NOT_RETURN", domain: "example.test", path: "/app", httpOnly: true, secure: true, sameSite: "Lax", expires: 2000000000, session: false, size: 20, priority: "Medium" }];
  const ctx = {
    started: performance.now(), budgetMs: 30000, signal: stop.signal,
    lease: { id: "lease-1" }, runId: "run-1", target: { tabId: "17", browserId: "browser", browserSessionId: "session", generation: 1, controlEpoch: "epoch-1" },
    chrome: {
      webNavigation: { async getFrame(input) { calls.push(["getFrame", input]); return { ...doc, documentId: doc.documentId + (input.tabId === 18 ? "-tab2" : "") }; } },
      scripting: { async executeScript(input) {
        calls.push(["executeScript", input]);
        if (holdInjection) await holdInjection;
        const captured = { ...doc, documentId: doc.documentId + (input.target.tabId === 18 ? "-tab2" : "") };
        const sandbox = vm.createContext({ input: input.args[0], TextEncoder, URL, location: { origin: new URL(captured.url).origin }, localStorage: local, sessionStorage: session });
        const result = vm.runInContext(`(${input.func.toString()})(input)`, sandbox);
        afterInjection?.();
        return [{ frameId: 0, documentId: captured.documentId, result: JSON.parse(JSON.stringify(result)) }];
      } },
    },
    router: { async send(current, method, params) { calls.push([method, params]); const result = { cookies }; afterCookies?.(); return result; } },
  };
  return { ctx, calls, controller, local, session, stop,
    setDocument: value => { doc = { ...doc, ...value }; },
    setAfterInjection: value => { afterInjection = value; },
    setHoldInjection: value => { holdInjection = value; },
    setAfterCookies: value => { afterCookies = value; },
    setCookies: value => { cookies = value; },
  };
}

test("storage reads bind exact native document and isolated main frame without mutating page state", async () => {
  const f = fixture();
  const result = await f.controller.read(f.ctx, "local", "entries");
  assert.deepEqual(result, { origin: "https://example.test", area: "local", items: [
    { key: "theme", value: "dark" }, { key: "layout", value: '{ "columns": 2 }' },
    { key: "[redacted]", value: "[redacted]", keyRedacted: true, valueRedacted: true },
  ], truncated: false });
  assert.equal(JSON.stringify(result).includes("DO_NOT_RETURN"), false);
  const injection = f.calls.find(call => call[0] === "executeScript")[1];
  assert.deepEqual(injection.target, { tabId: 17, documentIds: ["native-doc-1"] });
  assert.equal(injection.world, "ISOLATED");
  assert.equal(injection.allFrames, undefined);
  assert.deepEqual([...f.local.entries], [["theme", "dark"], ["layout", '{ "columns": 2 }'], ["auth_token", "DO_NOT_RETURN"]]);
});

test("local and session stores remain separate, including an empty key and missing key", async () => {
  const f = fixture(); f.session.entries.set("", "empty-key");
  assert.deepEqual(await f.controller.read(f.ctx, "session", "keys"), { origin: "https://example.test", area: "session", items: ["tab", ""], truncated: false });
  assert.equal((await f.controller.read(f.ctx, "session", "get", { key: "" })).value, "empty-key");
  assert.deepEqual(await f.controller.read(f.ctx, "local", "get", { key: "missing" }), { origin: "https://example.test", area: "local", key: "missing", value: null, found: false, truncated: false });
});

test("storage redacts credential keys, nested JSON secrets, bearer/JWT and credential URLs before leaving page", async () => {
  const f = fixture();
  f.local.entries = new Map([
    ["settings", '{"theme":"dark","credentials":{"token":"DO_NOT_RETURN"}}'],
    ["header", "Bearer DO_NOT_RETURN"], ["link", "https://user:DO_NOT_RETURN@example.test/path?api_key=DO_NOT_RETURN#DO_NOT_RETURN"],
    ["text", "token=DO_NOT_RETURN"], ["password", "DO_NOT_RETURN"],
    ["nested-string", JSON.stringify({ message: '{"token":"DO_NOT_RETURN"}' })],
    ["basic", "Basic DO_NOT_RETURN"], ["key-prefix", "sk-DO_NOT_RETURN"],
    ["github-key", "ghp_DO_NOT_RETURN"], ["cookies", "Cookie: sid=DO_NOT_RETURN; theme=dark"],
  ]);
  const result = await f.controller.read(f.ctx, "local", "entries");
  assert.equal(JSON.stringify(result).includes("DO_NOT_RETURN"), false);
  assert.equal(result.items.find(item => item.key === "link").value, "https://example.test/path");
  assert.equal(result.items.find(item => item.key === "header").value, "[redacted]");
  const secret = await f.controller.read(f.ctx, "local", "get", { key: "password" });
  assert.deepEqual(secret, { origin: "https://example.test", area: "local", key: "[redacted]", value: "[redacted]", found: true, keyRedacted: true, valueRedacted: true, truncated: false });
});

test("storage pagination has a bounded cursor tied to its lease, document, store and operation", async () => {
  const f = fixture();
  const first = await f.controller.read(f.ctx, "local", "keys", { limit: 1 });
  assert.equal(first.truncated, true); assert.match(first.nextCursor, /^storage_/);
  assert.equal(first.nextCursor.includes("theme"), false);
  const second = await f.controller.read(f.ctx, "local", "keys", { limit: 1, cursor: first.nextCursor });
  assert.deepEqual(second.items, ["layout"]);
  const third = await f.controller.read(f.ctx, "local", "keys", { limit: 1, cursor: second.nextCursor });
  assert.deepEqual(third.items, ["[redacted]"]); assert.equal(third.nextCursor, undefined); assert.equal(third.truncated, false);
  await assert.rejects(f.controller.read(f.ctx, "session", "keys", { cursor: first.nextCursor }), { code: "STALE_REF" });
  await assert.rejects(f.controller.read({ ...f.ctx, lease: { id: "lease-2" }, runId: "run-2" }, "local", "keys", { cursor: first.nextCursor }), { code: "STALE_REF" });
  f.controller.release(f.ctx.lease);
  await assert.rejects(f.controller.read(f.ctx, "local", "keys", { cursor: first.nextCursor }), { code: "STALE_REF" });
});

test("navigation during injection or between cursor pages cannot mix native documents", async () => {
  const f = fixture();
  const first = await f.controller.read(f.ctx, "local", "keys", { limit: 1 });
  f.setDocument({ documentId: "native-doc-2" });
  await assert.rejects(f.controller.read(f.ctx, "local", "keys", { cursor: first.nextCursor }), { code: "STALE_REF" });
  f.setAfterInjection(() => f.setDocument({ documentId: "native-doc-3" }));
  await assert.rejects(f.controller.read(f.ctx, "local", "get", { key: "theme" }), { code: "STALE_REF" });
});

test("cursor storage is bounded and releasing a different tab preserves this tab's continuation", async () => {
  const f = fixture();
  const first = await f.controller.read(f.ctx, "local", "keys", { limit: 1 });
  const other = { ...f.ctx, target: { ...f.ctx.target, tabId: "18" } };
  const otherFirst = await f.controller.read(other, "local", "keys", { limit: 1 });
  f.controller.release(f.ctx.lease, 17);
  await assert.rejects(f.controller.read(f.ctx, "local", "keys", { cursor: first.nextCursor }), { code: "STALE_REF" });
  assert.deepEqual((await f.controller.read(other, "local", "keys", { cursor: otherFirst.nextCursor, limit: 1 })).items, ["layout"]);
  const bounded = await f.controller.read(f.ctx, "local", "keys", { limit: 1 });
  for (let index = 0; index < 64; index++) await f.controller.read(f.ctx, "local", "keys", { limit: 1 });
  await assert.rejects(f.controller.read(f.ctx, "local", "keys", { cursor: bounded.nextCursor }), { code: "STALE_REF" });
  const latest = await f.controller.read(f.ctx, "local", "keys", { limit: 1 });
  f.controller.release(f.ctx.lease, 17);
  await assert.rejects(f.controller.read(f.ctx, "local", "keys", { cursor: latest.nextCursor }), { code: "STALE_REF" });
});

test("cross-origin requests and protected documents are rejected before storage injection", async () => {
  const f = fixture();
  await assert.rejects(f.controller.read(f.ctx, "local", "keys", { origin: "https://other.test" }), { code: "PERMISSION_DENIED" });
  assert.equal(f.calls.some(call => call[0] === "executeScript"), false);
  f.setDocument({ url: "chrome://settings/" });
  await assert.rejects(f.controller.read(f.ctx, "local", "keys"), { code: "PERMISSION_DENIED" });
});

test("oversized values are explicitly unavailable, and public results obey UTF-8 byte budget", async () => {
  const f = fixture();
  f.local.entries = new Map([["large", "界".repeat(1000)], ["small", "kept"]]);
  const direct = await f.controller.read(f.ctx, "local", "get", { key: "large", maxBytes: 512 });
  assert.equal(direct.value, null); assert.equal(direct.valueUnavailable, "byte_budget"); assert.equal(direct.truncated, true);
  const page = await f.controller.read(f.ctx, "local", "entries", { maxBytes: 512 });
  assert.equal(Buffer.byteLength(JSON.stringify(page)) <= 512, true);
  assert.equal(page.truncated, true);
  assert.equal(page.items.some(item => item.key === "large" && item.valueUnavailable === "byte_budget"), true);
});

test("storage native collection mutation invalidates continuation instead of silently skipping items", async () => {
  const f = fixture();
  const first = await f.controller.read(f.ctx, "local", "keys", { limit: 1 });
  f.local.entries.set("new", "value");
  await assert.rejects(f.controller.read(f.ctx, "local", "keys", { cursor: first.nextCursor }), { code: "STALE_REF" });
});

test("invalid options fail before native read and accessor input is not invoked", async () => {
  const f = fixture();
  let called = false;
  for (const input of [{ limit: 0 }, { limit: 501 }, { maxBytes: 511 }, { maxBytes: 262145 }, { cursor: "forged" }, { origin: "https://example.test/path" }])
    await assert.rejects(f.controller.read(f.ctx, "local", "keys", input), { code: "INVALID_ARGUMENT" });
  await assert.rejects(f.controller.read(f.ctx, "local", "get", { get key() { called = true; return "token"; } }), { code: "INVALID_ARGUMENT" });
  assert.equal(called, false); assert.deepEqual(f.calls, []);
});

test("cancellation stops waiting for a suspended isolated read and never publishes a late result", async () => {
  const f = fixture(); let release;
  f.setHoldInjection(new Promise(resolve => { release = resolve; }));
  const pending = f.controller.read(f.ctx, "local", "keys");
  await new Promise(resolve => setTimeout(resolve, 0));
  f.stop.abort(new Error("stop"));
  await assert.rejects(pending, /stop/);
  release();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(f.calls.filter(call => call[0] === "getFrame").length, 1);
});

test("cookie metadata uses only the selected main URL and never reads or returns cookie values", async () => {
  const f = fixture();
  const raw = { name: "id", domain: "example.test", path: "/", secure: true, httpOnly: false,
    partitionKey: { topLevelSite: "https://site.test/path?secret=ignored", hasCrossSiteAncestor: true } };
  Object.defineProperty(raw, "value", { get() { throw new Error("value must not be read"); } });
  f.setCookies([raw]);
  const result = await f.controller.cookies(f.ctx);
  assert.deepEqual(result, { origin: "https://example.test", items: [{ name: "id", domain: "example.test", path: "/", secure: true, httpOnly: false,
    partitionKey: { topLevelSite: "https://site.test", hasCrossSiteAncestor: true } }], truncated: false });
  assert.deepEqual(f.calls.find(call => call[0] === "Network.getCookies")[1], { urls: ["https://example.test/app?token=DO_NOT_RETURN#secret"] });
  assert.equal(JSON.stringify(result).includes("value"), false);
  assert.equal(JSON.stringify(result).includes("DO_NOT_RETURN"), false);
});

test("cookie cursor and document checks prevent scope widening and navigation mixtures", async () => {
  const f = fixture();
  f.setCookies([0, 1].map(i => ({ name: "id" + i, value: "SECRET", domain: "example.test", path: "/", secure: false, httpOnly: false })));
  const first = await f.controller.cookies(f.ctx, { limit: 1 });
  assert.equal(first.truncated, true);
  const second = await f.controller.cookies(f.ctx, { limit: 1, cursor: first.nextCursor });
  assert.equal(second.items[0].name, "id1"); assert.equal(second.nextCursor, undefined);
  await assert.rejects(f.controller.cookies(f.ctx, { origin: "https://other.test" }), { code: "PERMISSION_DENIED" });
  f.setAfterCookies(() => f.setDocument({ documentId: "new-document" }));
  await assert.rejects(f.controller.cookies(f.ctx), { code: "STALE_REF" });
});
