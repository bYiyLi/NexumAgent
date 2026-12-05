import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { once } from "node:events";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import path from "node:path";
import WebSocket, { WebSocketServer } from "ws";
import { BrowserService } from "../dist/extension/service.js";
import { createExtensionConnection } from "../browser-extension/connection.js";
import { createBrowserRouter } from "../browser-extension/router.js";
import { BrowserActionError } from "../browser-extension/errors.js";
import {
  transportLimits,
  packBrowserValue,
  browserFrames,
} from "../browser-extension/transport.js";
const assetRevision = "a".repeat(64);
const remoteUrl = "ws://203.0.113.7:29130/nexum-browser/remote/v1";
const remoteToken = "nxbt1." + "1".repeat(32) + "." + "A".repeat(43);

test("Remote hello waits for an exact Agent greeting and never scans Local after rejection", async t => {
  const f = fixture(t, undefined, { connectionMode: "remote", remoteUrl, portCount: 1, authentication: { token: remoteToken } });
  await f.connection.start(); await until(() => f.sockets.length === 1);
  const socket = f.sockets[0]; socket.open();
  assert.equal(socket.url, remoteUrl);
  assert.equal(socket.sent.length, 0);
  socket.message(f.greeting()); await until(() => socket.sent.length === 1);
  assert.deepEqual(socket.sent[0].authentication, { token: remoteToken });
  socket.message({ v: 1, type: "error", code: "AUTHENTICATION_FAILED", message: "private server content" });
  await until(() => f.connection.state().phase === "offline");
  assert.equal(f.connection.state().lastFailure, "AUTHENTICATION_FAILED");
  await until(() => f.sockets.length >= 2);
  assert.ok(f.sockets.every(value => value.url === remoteUrl));
  assert.ok(!JSON.stringify(f.connection.state()).includes(remoteToken));
  assert.equal(f.calls.filter(value => value[0] === "bind").length, 0);
});

test("Remote Ready must confirm the true Agent, profile and exact credential without leaking authentication state", async t => {
  const f = fixture(t, undefined, { connectionMode: "remote", remoteUrl, authentication: { token: remoteToken } });
  await f.connection.start(); await until(() => f.sockets.length === 1);
  const socket = f.sockets[0]; socket.open(); socket.message(f.greeting()); await until(() => socket.sent.length === 1);
  socket.message({ ...f.ready(),
    agent: { ...f.ready().agent, token: remoteToken, verifier: "private-verifier" }, externalEnvironmentId: "actual-bitbrowser-env" });
  await until(() => f.connection.state().connected);
  assert.deepEqual(f.connection.state().agent, { id: "fixture-agent", profile: "development" });
  assert.equal(f.connection.state().credentialId, "1".repeat(32));
  assert.equal(f.connection.state().externalEnvironmentId, "actual-bitbrowser-env");
  assert.ok(!JSON.stringify(f.connection.state()).includes("authentication"));
  assert.ok(!JSON.stringify(f.connection.state()).includes(remoteToken));
  assert.ok(!JSON.stringify(f.connection.state()).includes("private-verifier"));
});

test("Remote Ready rejects missing Agent identity, wrong profile and another credential before any snapshots", async t => {
  for (const patch of [{ agent: undefined }, { agent: { id: "other", profile: "production" } },
    { agent: { id: "another-agent", profile: "development" } }, { credentialId: "2".repeat(32) }, { connectionMode: "local" }]) {
    const f = fixture(t, undefined, { connectionMode: "remote", remoteUrl, authentication: { token: remoteToken } });
    await f.connection.start(); await until(() => f.sockets.length === 1);
    const socket = f.sockets[0]; socket.open(); socket.message(f.greeting()); await until(() => socket.sent.length === 1);
    socket.message({ ...f.ready(), ...patch });
    await until(() => socket.readyState === 3);
    assert.equal(f.snapshots(), 0);
    assert.equal(f.connection.state().connected, false);
  }
});

test("Remote discovery scans only its configured port range and rediscovers a restarted Agent on another port", async t => {
  const f = fixture(t, undefined, { connectionMode: "remote", remoteUrl, portCount: 3, authentication: { token: remoteToken } });
  await f.connection.start(); await until(() => f.sockets.length === 1);
  f.sockets[0].close(); // A different process occupies/refuses the first candidate.
  await until(() => f.sockets.length === 2);
  const second = f.sockets[1]; second.open(); second.message(f.greeting()); await until(() => second.sent.length === 1);
  second.message(f.ready()); await until(() => f.connection.state().connected);
  assert.equal(new URL(f.connection.state().endpoint).port, "29131");
  second.close(); await until(() => f.sockets.length === 3);
  assert.equal(new URL(f.sockets[2].url).port, "29131"); // Prefer the last successful port first.
  f.sockets[2].close(); await until(() => f.sockets.length === 4);
  assert.equal(new URL(f.sockets[3].url).port, "29130");
  f.sockets[3].close(); await until(() => f.sockets.length === 5);
  const moved = f.sockets[4]; moved.open(); moved.message(f.greeting()); await until(() => moved.sent.length === 1);
  moved.message(f.ready()); await until(() => f.connection.state().connected);
  assert.equal(new URL(f.connection.state().endpoint).port, "29132");
  assert.ok(f.sockets.every(value => new URL(value.url).hostname === "203.0.113.7"));
  assert.deepEqual(f.sockets.map(value => new URL(value.url).port), ["29130", "29131", "29131", "29130", "29132"]);
});

test("LAN gets one second before other IPs race, and only the matching winner authenticates", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const turn = () => new Promise(resolve => setImmediate(resolve));
  const urls = ["ws://192.168.81.4:29130/nexum-browser/remote/v1", remoteUrl, "ws://127.0.0.1:29130/nexum-browser/remote/v1"];
  const f = fixture(t, undefined, { connectionMode: "remote", remoteUrls: urls, portCount: 2,
    pinnedAgent: { id: "fixture-agent", profile: "development" }, authentication: { token: remoteToken } });
  await f.connection.start(); await turn();
  assert.deepEqual(f.sockets.map(s => s.url), [urls[0]]);
  f.sockets[0].open();
  t.mock.timers.tick(999); await turn(); assert.equal(f.sockets.length, 1);
  t.mock.timers.tick(1); await turn();
  assert.deepEqual(f.sockets.map(s => s.url), urls);
  assert.equal(f.connection.state().parallelCount, 3);
  const wrong = f.sockets[1], winner = f.sockets[2];
  wrong.open(); wrong.message({ ...f.greeting(), agent: { id: "wrong-agent", profile: "development" } });
  winner.open(); winner.message(f.greeting()); await turn();
  assert.equal(wrong.sent.length, 0);
  assert.ok(f.sockets.filter(s => s !== winner).every(s => s.readyState === 3 && s.sent.length === 0));
  assert.equal(winner.sent.length, 1);
  winner.message(f.ready()); await turn();
  assert.equal(f.connection.state().connected, true);
  assert.equal(f.connection.state().endpoint, urls[2]);
});

test("a pre-greeting timeout fences late messages even before the browser confirms close", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const turn = () => new Promise(resolve => setImmediate(resolve));
  const f = fixture(t, undefined, { connectionMode: "remote", remoteUrl, portCount: 2, authentication: { token: remoteToken } });
  await f.connection.start(); await turn();
  const socket = f.sockets[0], close = socket.close.bind(socket);
  let closeRequests = 0; socket.close = () => { closeRequests++; };
  socket.open(); t.mock.timers.tick(3000); await turn();
  assert.equal(closeRequests, 1);
  assert.equal(f.connection.state().phase, "offline");
  assert.equal(f.connection.state().lastFailure, "HANDSHAKE_TIMEOUT");
  socket.message(f.greeting()); await turn(); assert.equal(socket.sent.length, 0);
  assert.equal(f.sockets.length, 1, "Unconfirmed closing probes consume the bounded socket budget and host lane.");
  socket.close = close; socket.close(); await turn();
});

test("a timed-out owner callback cannot send Token or accept a late Ready", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const turn = () => new Promise(resolve => setImmediate(resolve));
  const barrier = Promise.withResolvers(); let checking = false;
  const f = fixture(t, undefined, { connectionMode: "remote", remoteUrl, portCount: 1, authentication: { token: remoteToken },
    onRemoteAgent: async () => { checking = true; await barrier.promise; } });
  await f.connection.start(); await turn();
  const socket = f.sockets[0], close = socket.close.bind(socket);
  socket.open(); socket.message(f.greeting()); await turn(); assert.equal(checking, true);
  socket.close = () => {};
  t.mock.timers.tick(3000); await turn(); barrier.resolve(); await turn();
  socket.message(f.ready()); await turn();
  assert.equal(socket.sent.length, 0); assert.equal(f.connection.state().connected, false);
  socket.close = close; socket.close(); await turn();
});

test("parallel discovery stays bounded at four IPs and advances after a failed candidate", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const turn = () => new Promise(resolve => setImmediate(resolve));
  const urls = Array.from({ length: 16 }, (_, index) => `ws://10.0.0.${index + 1}:29130/nexum-browser/remote/v1`);
  const f = fixture(t, undefined, { connectionMode: "remote", remoteUrls: urls, portCount: 10, authentication: { token: remoteToken } });
  await f.connection.start(); await turn(); f.sockets[0].open();
  t.mock.timers.tick(1000); await turn();
  assert.equal(f.sockets.length, 4);
  for (const socket of f.sockets.slice(1)) socket.open();
  f.sockets[1].message({ ...f.greeting(), profile: "production" }); await turn();
  assert.equal(f.sockets.length, 5);
  assert.equal(f.sockets[4].url, urls[4], "An untried IP is not starved behind the failed IP's remaining ports.");
  assert.equal(f.sockets.filter(socket => socket.readyState !== 3).length, 4);
  assert.ok(f.sockets.every(socket => socket.sent.length === 0));
});

test("an unconfirmed loser close blocks winner authentication and later greetings stay fenced", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const turn = () => new Promise(resolve => setImmediate(resolve));
  const f = fixture(t, undefined, { connectionMode: "remote", portCount: 1,
    remoteUrls: [remoteUrl, "ws://127.0.0.1:29130"], authentication: { token: remoteToken } });
  await f.connection.start(); await turn();
  const loser = f.sockets[0], close = loser.close.bind(loser); loser.open();
  loser.close = () => {};
  t.mock.timers.tick(1000); await turn();
  const winner = f.sockets[1]; winner.open(); winner.message(f.greeting()); await turn();
  assert.equal(winner.sent.length, 0);
  t.mock.timers.tick(500); await turn();
  assert.equal(f.connection.state().lastFailure, "CLEANUP_UNCONFIRMED");
  loser.message(f.greeting()); winner.message(f.greeting()); await turn();
  assert.ok(f.sockets.every(socket => socket.sent.length === 0));
  loser.close = close; loser.close(); await turn();
});

test("stopping parallel discovery closes every probe and late messages cannot authenticate", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const turn = () => new Promise(resolve => setImmediate(resolve));
  const f = fixture(t, undefined, { connectionMode: "remote", portCount: 1,
    remoteUrls: [remoteUrl, "ws://127.0.0.1:29130"], authentication: { token: remoteToken } });
  await f.connection.start(); await turn(); f.sockets[0].open();
  t.mock.timers.tick(1000); await turn();
  assert.equal(f.sockets.length, 2);
  await f.connection.dispose();
  for (const socket of f.sockets) socket.message(f.greeting());
  await turn(); t.mock.timers.tick(30000); await turn();
  assert.ok(f.sockets.every(socket => socket.readyState === 3 && socket.sent.length === 0));
  assert.equal(f.sockets.length, 2);
});

test("real WebSocket discovery authenticates one winner and closes all losing peers", async t => {
  const peers = [], frames = [], timers = new Set();
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await once(server, "listening");
  t.after(async () => {
    for (const timer of timers) clearTimeout(timer);
    for (const peer of peers) peer.terminate();
    await new Promise(resolve => server.close(resolve));
  });
  class CandidateSocket extends WebSocket {
    constructor(endpoint) {
      super(`ws://127.0.0.1:${server.address().port}/${new URL(endpoint).hostname}`);
    }
  }
  const f = fixture(t, undefined, { WebSocket: CandidateSocket, connectionMode: "remote", portCount: 1,
    remoteUrls: ["ws://10.0.0.1:29130", "ws://10.0.0.2:29130", "ws://10.0.0.3:29130"], authentication: { token: remoteToken } });
  server.on("connection", (peer, request) => {
    peers.push(peer);
    const timer = setTimeout(() => {
      timers.delete(timer);
      if (peer.readyState === WebSocket.OPEN) peer.send(JSON.stringify(f.greeting()));
    }, request.url === "/10.0.0.1" ? 2500 : 0);
    timers.add(timer);
    peer.on("message", raw => {
      const frame = JSON.parse(raw); frames.push(frame);
      if (frame.type === "hello") peer.send(JSON.stringify(f.ready()));
    });
  });
  await f.connection.start(); await until(() => f.connection.state().connected);
  await delay(30);
  assert.equal(peers.length, 3);
  assert.equal(frames.filter(frame => frame.type === "hello").length, 1);
  assert.equal(peers.filter(peer => peer.readyState === WebSocket.OPEN).length, 1);
  assert.ok(!JSON.stringify(f.connection.state()).includes(remoteToken));
});

test("bounded Remote batches resume untried ports rather than starving them", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const turn = () => new Promise(resolve => setImmediate(resolve));
  const f = fixture(t, undefined, { connectionMode: "remote", remoteUrl, portCount: 10, authentication: { token: remoteToken }, random: () => 0.5 });
  await f.connection.start(); await turn();
  for (let index = 0; index < 3; index++) {
    assert.equal(Number(new URL(f.sockets[index].url).port), 29130 + index);
    f.sockets[index].open(); t.mock.timers.tick(index === 2 ? 2000 : 3000); await turn();
  }
  assert.equal(f.connection.state().phase, "offline");
  t.mock.timers.tick(1000); await turn();
  assert.equal(Number(new URL(f.sockets[3].url).port), 29133);
  assert.ok(f.sockets.every(socket => socket.sent.length === 0));
});

test("Remote wrong or missing discovery greetings disclose zero authentication frames", async t => {
  const invalid = [{ type: "ready" }, { agent: { id: "", profile: "development" } },
    { agent: { id: "wrong-profile", profile: "production" } }, { profile: "production" },
    { extensionId: "another-extension" }, { extensionVersion: "0.0.0" },
    { assetRevision: "b".repeat(64) }, { protocolVersion: 2 }];
  for (const patch of invalid) {
    const f = fixture(t, undefined, { connectionMode: "remote", remoteUrl, portCount: 1, authentication: { token: remoteToken } });
    await f.connection.start(); await until(() => f.sockets.length === 1);
    const socket = f.sockets[0]; socket.open(); socket.message({ ...f.greeting(), ...patch });
    await until(() => socket.readyState === 3);
    assert.equal(socket.sent.length, 0);
  }
});

test("Remote owner conflicts and stale discovery callbacks cannot send a Browser token", async t => {
  const f = fixture(t, undefined, { connectionMode: "remote", remoteUrl, portCount: 1, authentication: { token: remoteToken },
    onRemoteAgent: async () => { throw Object.assign(Error("private owner fact"), { code: "PROFILE_CONFLICT" }); } });
  await f.connection.start(); await until(() => f.sockets.length === 1);
  const rejected = f.sockets[0]; rejected.open(); rejected.message(f.greeting()); await until(() => rejected.readyState === 3);
  assert.equal(rejected.sent.length, 0);
  const barrier = Promise.withResolvers(); let checking = false;
  const delayed = fixture(t, undefined, { connectionMode: "remote", remoteUrl, portCount: 1, authentication: { token: remoteToken },
    onRemoteAgent: async () => { checking = true; await barrier.promise; } });
  await delayed.connection.start(); await until(() => delayed.sockets.length === 1);
  const socket = delayed.sockets[0]; socket.open(); socket.message(delayed.greeting()); await until(() => checking);
  socket.close(); barrier.resolve(); await until(() => socket.readyState === 3); await delay(10);
  assert.equal(socket.sent.length, 0);
});

test("a duplicate Remote greeting cannot race a pending owner check into disclosing authentication", async t => {
  const barrier = Promise.withResolvers(); let checks = 0;
  const f = fixture(t, undefined, { connectionMode: "remote", remoteUrl, portCount: 1, authentication: { token: remoteToken },
    onRemoteAgent: async () => { checks++; await barrier.promise; } });
  await f.connection.start(); await until(() => f.sockets.length === 1);
  const socket = f.sockets[0]; socket.open(); socket.message(f.greeting()); await until(() => checks === 1);
  socket.message({ ...f.greeting(), agent: { id: "late-agent", profile: "development" } });
  await until(() => socket.readyState === 3); barrier.resolve(); await delay(10);
  assert.equal(checks, 1);
  assert.equal(socket.sent.length, 0);
});

test("disposing while the Agent owner is being persisted fences its late Ready", async t => {
  const barrier = Promise.withResolvers();
  const f = fixture(t, undefined, { onReady: () => barrier.promise });
  await f.connection.start(); await until(() => f.sockets.length === 1);
  const socket = f.sockets[0]; socket.open(); socket.message(f.ready());
  const stopping = f.connection.dispose(); await delay(10); barrier.resolve(); await stopping; await delay(10);
  assert.equal(f.snapshots(), 0);
  assert.equal(f.connection.state().connected, false);
  assert.equal(f.calls.filter(value => value[0] === "bind").length, 0);
});

test("a second Ready cannot overwrite an in-progress authenticated owner binding", async t => {
  const barrier = Promise.withResolvers(); let owners = 0;
  const f = fixture(t, undefined, { onReady: async (_message, isCurrent) => {
    owners++; await barrier.promise; assert.equal(isCurrent(), false);
  } });
  await f.connection.start(); await until(() => f.sockets.length === 1);
  const socket = f.sockets[0]; socket.open(); socket.message(f.ready());
  socket.message({ ...f.ready(), agent: { id: "another-agent", profile: "development" } });
  await until(() => socket.readyState === 3);
  barrier.resolve(); await delay(10);
  assert.equal(owners, 1); assert.equal(f.snapshots(), 0);
  assert.equal(f.calls.filter(value => value[0] === "bind").length, 0);
});

test("disposing joins a disconnected lease's durable receipt before a new scope may reset its queue", async t => {
  const f = fixture(t), socket = await online(f);
  const original = f.chrome.storage.session.set, barrier = Promise.withResolvers(); let writing = false;
  f.chrome.storage.session.set = async value => {
    if (value.nexumClosedLeases) { writing = true; await barrier.promise; }
    await original(value);
  };
  socket.close(); await until(() => writing);
  let disposed = false;
  const stopping = f.connection.dispose().then(() => { disposed = true; });
  await delay(10); assert.equal(disposed, false);
  barrier.resolve(); await stopping;
  assert.equal(f.values.session.nexumClosedLeases[0].leaseId, "lease");
  f.values.session.nexumClosedLeases = [];
  await delay(10);
  assert.deepEqual(f.values.session.nexumClosedLeases, []);
});

test("failed lease receipt persistence blocks disposal and an explicit later cleanup can preserve it", async t => {
  const f = fixture(t), socket = await online(f);
  const original = f.chrome.storage.session.set; let failWrite = true;
  f.chrome.storage.session.set = async value => {
    if (value.nexumClosedLeases && failWrite) throw Error("storage unavailable");
    await original(value);
  };
  socket.close(); await until(() => f.calls.some(value => value[0] === "end"));
  await assert.rejects(f.connection.dispose(), /storage unavailable/);
  failWrite = false;
  await f.connection.dispose();
  assert.equal(f.values.session.nexumClosedLeases[0].leaseId, "lease");
});

test("a lease admission yielding across disposal is closed before scope teardown finishes", async t => {
  const f = fixture(t); await f.connection.start(); await until(() => f.sockets.length === 1);
  const socket = f.sockets[0]; socket.open(); socket.message(f.ready());
  await until(() => f.connection.state().connected);
  const barrier = Promise.withResolvers(); let admitted = false;
  f.router.openLease = async value => { admitted = true; await barrier.promise; return { leaseId: value.leaseId }; };
  socket.message(f.lease()); await until(() => admitted);
  let disposed = false; const stopping = f.connection.dispose().then(() => { disposed = true; });
  await delay(10); assert.equal(disposed, false);
  barrier.resolve(); await stopping;
  assert.equal(socket.sent.filter(value => value.type === "lease_opened").length, 0);
  assert.equal(f.values.session.nexumClosedLeases[0].leaseId, "lease");
});

test("the real connection preserves proven pre-input failure and uncertain dispatched writes", async t => {
  const f = fixture(t);
  let readonly = true, rejectWrite = false, writes = 0;
  const tab = { id: 1, active: true, windowId: 10, status: "complete", url: "https://example.test/" };
  Object.assign(f.chrome, {
    tabs: { get: async () => tab, query: async () => [tab] },
    debugger: {
      onEvent: event(), onDetach: event(),
      attach: async () => {}, detach: async () => {}, getTargets: async () => [],
      sendCommand: async (_source, method) => {
        if (method === "Runtime.evaluate") throw new Error("native response became unavailable");
        return {};
      },
    },
    scripting: { executeScript: async ({ args }) => {
      const input = args[0];
      if (input.command === "writeTarget") return [{ result: readonly
        ? { ok: false, error: { code: "INVALID_TARGET", message: "Readonly control.", dispatched: false, effect: "none" } }
        : { ok: true, value: { ref: "exact-ref", documentToken: "document", condition: { kind: "value", value: "typed" } } } }];
      if (input.command === "fill") {
        if (rejectWrite)
          return [{ result: { ok: false, error: { code: "STALE_REF", message: "The original control changed before the setter.", dispatched: false, effect: "none" } } }];
        writes++;
        return [{ result: { ok: false, error: { code: "INPUT_UNCONFIRMED", message: "The page rewrote the input.", dispatched: true, effect: "unknown" } } }];
      }
      return [{ result: { ok: true, value: null } }];
    } },
  });
  const actual = createBrowserRouter(f.chrome);
  for (const method of ["start", "bind", "openLease", "endLease", "dispatch", "dispose"])
    f.router[method] = actual[method].bind(actual);
  const socket = await online(f);
  const input = id => ({ ...f.action(id), method: "locator.fill", args: {
    locator: { target: f.target(), framePath: [], query: { kind: "selector", selector: "#field" } }, value: "typed",
  } });
  const result = async id => {
    await until(() => socket.sent.some(message => message.type === "action_result" && message.actionId === id));
    return socket.sent.find(message => message.type === "action_result" && message.actionId === id);
  };
  socket.message(input("preflight"));
  const before = await result("preflight");
  assert.equal(before.code, "INVALID_TARGET");
  assert.equal(before.dispatched, false);
  assert.equal(before.effect, "none");
  assert.equal(writes, 0);
  readonly = false;
  rejectWrite = true;
  socket.message(input("race"));
  const race = await result("race");
  assert.equal(race.code, "STALE_REF");
  assert.equal(race.dispatched, false);
  assert.equal(race.effect, "none");
  assert.equal(writes, 0);
  rejectWrite = false;
  socket.message(input("mutation"));
  const after = await result("mutation");
  assert.equal(after.code, "INPUT_UNCONFIRMED");
  assert.equal(after.dispatched, true);
  assert.equal(after.effect, "unknown");
  assert.equal(writes, 1);
  socket.message({ ...f.action("raw"), method: "cdp.send", args: { method: "Runtime.evaluate", params: { expression: "1" } } });
  const raw = await result("raw");
  assert.equal(raw.dispatched, true);
  assert.equal(raw.effect, "unknown");
  assert.equal(writes, 1);
});

function event() {
  const values = new Set();
  return {
    addListener: (fn) => values.add(fn),
    removeListener: (fn) => values.delete(fn),
    emit: (...args) => {
      for (const fn of values) fn(...args);
    },
  };
}
async function until(predicate) {
  const end = performance.now() + 3000;
  while (!predicate()) {
    assert.ok(performance.now() < end, "plugin did not reach expected state");
    await delay(2);
  }
}
function fixture(
  t,
  dispatch = async (input) => ({ method: input.method, input: input.args }),
  {
    WebSocket: NativeSocket,
    pingMs = 20000,
    offlineMs = 60000,
    extensionId = "extension",
    profile = "development",
    connectionMode = "local",
    remoteUrl,
    remoteUrls,
    lastEndpoint,
    portCount,
    authentication,
    pinnedAgent,
    onRemoteAgent,
    onReady,
    incognitoPermission = false,
    random,
  } = {},
) {
  const sockets = [],
    calls = [],
    values = { local: {}, session: {} },
    getCounts = { local: 0, session: 0 };
  class Socket extends EventTarget {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    readyState = 0;
    bufferedAmount = 0;
    sent = [];
    constructor(url) {
      super();
      this.url = url;
      sockets.push(this);
    }
    open() {
      this.readyState = 1;
      this.dispatchEvent(new Event("open"));
    }
    message(data) {
      this.dispatchEvent(
        new MessageEvent("message", {
          data:
            typeof data === "object" &&
            !(data instanceof Uint8Array) &&
            !(data instanceof ArrayBuffer)
              ? JSON.stringify(data)
              : data,
        }),
      );
    }
    send(value) {
      assert.equal(this.readyState, 1);
      this.sent.push(
        typeof value === "string" ? JSON.parse(value) : value.slice(),
      );
    }
    close(code = 1000) {
      if (code !== 1000 && (code < 3000 || code > 4999))
        throw new DOMException(
          "Invalid browser WebSocket close code",
          "InvalidAccessError",
        );
      if (this.readyState === 3) return;
      this.code = code;
      this.readyState = 3;
      queueMicrotask(() => this.dispatchEvent(new Event("close")));
    }
  }
  const chrome = {
    runtime: { id: extensionId, onStartup: event() },
    alarms: { onAlarm: event(), create() {}, async clear() {} },
    action: { async setBadgeText() {}, async setTitle() {} },
    storage: Object.fromEntries(
      ["local", "session"].map((scope) => [
        scope,
        {
          async get() {
            getCounts[scope]++;
            return { ...values[scope] };
          },
          async set(input) {
            Object.assign(values[scope], input);
          },
        },
      ]),
    ),
  };
  let bound,
    snapshots = 0;
  const router = {
    async incognitoAccess() { return incognitoPermission; },
    start() {
      calls.push(["start"]);
    },
    bind(value) {
      bound = value;
      calls.push(["bind", value]);
    },
    async snapshot() {
      snapshots++;
      return [{ id: "1", title: "Current", url: "https://example.com/" }];
    },
    async openLease(value) {
      calls.push(["open", value]);
      return { leaseId: value.leaseId };
    },
    async endLease(id) {
      calls.push(["end", id]);
      return { leaseId: id, closed: true };
    },
    async dispatch(input, signal) {
      calls.push(["dispatch", input]);
      return dispatch(input, signal);
    },
    async dispose() {
      calls.push(["dispose"]);
    },
  };
  const connection = createExtensionConnection({
    chrome,
    WebSocket: NativeSocket ?? Socket,
    router,
    profile,
    extensionVersion: "0.1.0",
    assetRevision,
    pingMs,
    offlineMs,
    connectionMode,
    remoteUrl,
    remoteUrls,
    lastEndpoint,
    portCount,
    authentication,
    pinnedAgent,
    ...(random ? { random } : {}),
    ...(onRemoteAgent ? { onRemoteAgent } : {}),
    ...(onReady ? { onReady } : {}),
  });
  t.after(() => connection.dispose());
  const ready = () => ({
    v: 1,
    type: "ready",
    profile,
    agent: { id: "fixture-agent", profile },
    connectionMode,
    ...(connectionMode === "remote" ? { credentialId: authentication.token.split(".")[1] } : {}),
    bootId: "boot",
    connectionId: "connection",
    browserId: "browser",
    browserSessionId: values.session.nexumBrowserSessionId,
    generation: 1,
    protocolVersion: 1,
    assetRevision,
    limits: transportLimits,
  });
  const greeting = () => ({ v: 1, type: "remote_agent", agent: { id: "fixture-agent", profile },
    profile, extensionId, extensionVersion: "0.1.0", assetRevision, protocolVersion: 1 });
  const binding = () => ({ v: 1, connectionId: "connection", generation: 1 });
  const target = () => ({
    bootId: "boot",
    browserId: "browser",
    browserSessionId: values.session.nexumBrowserSessionId,
    generation: 1,
    tabId: "1",
  });
  const lease = () => ({
    ...binding(),
    type: "lease_open",
    leaseId: "lease",
    runId: "run",
    operationId: "open",
    target: target(),
  });
  const action = (id = "action", args = {}) => ({
    ...binding(),
    type: "action",
    actionId: id,
    operationId: `operation-${id}`,
    runId: "run",
    leaseId: "lease",
    target: target(),
    method: "tab.title",
    args,
    budgetMs: 1000,
  });
  return {
    sockets,
    calls,
    values,
    getCounts,
    setIncognitoPermission(value) { incognitoPermission = value; },
    chrome,
    connection,
    router,
    ready,
    greeting,
    binding,
    target,
    lease,
    action,
    snapshots: () => snapshots,
    bound: () => bound,
  };
}
async function online(f) {
  await f.connection.start();
  await until(() => f.sockets.length === 1);
  const socket = f.sockets[0];
  socket.open();
  socket.message(f.ready());
  await until(() => socket.sent.some((v) => v.type === "tabs"));
  socket.message(f.lease());
  await until(() => socket.sent.some((v) => v.type === "lease_opened"));
  return socket;
}

test("startup signals during initialization create only one socket", async (t) => {
  const f = fixture(t),
    gate = Promise.withResolvers(),
    getLocal = f.chrome.storage.local.get;
  f.chrome.storage.local.get = async (...args) => {
    await gate.promise;
    return await getLocal(...args);
  };
  const started = f.connection.start();
  f.chrome.runtime.onStartup.emit();
  f.chrome.runtime.onStartup.emit();
  gate.resolve();
  await started;
  await until(() => f.sockets.length > 0);
  await delay(10);
  assert.equal(f.sockets.length, 1);
  assert.equal(f.calls.filter((value) => value[0] === "start").length, 1);
});

test("connection retries never bypass an invalid saved control identity", async (t) => {
  const f = fixture(t);
  f.values.session.nexumOwnedControls = [
    { target: { browserSessionId: "lost" } },
  ];
  await assert.rejects(f.connection.start(), { code: "PROFILE_CONFLICT" });
  f.chrome.runtime.onStartup.emit();
  await delay(20);
  assert.equal(f.sockets.length, 0);
  assert.equal(
    f.calls.some((value) => value[0] === "start"),
    false,
  );
});

test("a saved control from another browser session cannot start the router", async (t) => {
  const f = fixture(t);
  f.values.session.nexumBrowserSessionId = "current-session";
  f.values.session.nexumOwnedControls = [
    { target: { browserSessionId: "other-session" } },
  ];
  await assert.rejects(f.connection.start(), { code: "PROFILE_CONFLICT" });
  assert.equal(f.sockets.length, 0);
  assert.equal(
    f.calls.some((value) => value[0] === "start"),
    false,
  );
});

test("a closing socket starts lease cleanup before reconnecting and preserves late receipts", async (t) => {
  const aborted = Promise.withResolvers(),
    cleanup = Promise.withResolvers(),
    f = fixture(
      t,
      async (_input, signal) =>
        await new Promise((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              aborted.resolve();
              reject(signal.reason);
            },
            { once: true },
          );
        }),
    ),
    original = await online(f);
  f.router.endLease = async (id) => {
    f.calls.push(["end", id]);
    await cleanup.promise;
    return { leaseId: id, closed: true };
  };
  try {
    original.message(f.action("in-flight"));
    await until(() => f.calls.some((value) => value[0] === "dispatch"));
    original.readyState = 2;
    f.chrome.runtime.onStartup.emit();
    await delay(20);
    assert.equal(f.sockets.length, 1);
    original.close();
    await aborted.promise;
    await until(() => f.calls.some((value) => value[0] === "end"));
    await until(() => f.sockets.length === 2);
    assert.equal(f.connection.state().connected, false);
    const replacement = f.sockets[1];
    replacement.open();
    replacement.message({
      ...f.ready(),
      connectionId: "replacement",
      generation: 2,
    });
    await until(() => f.connection.state().connected);
    assert.equal(
      replacement.sent.some((value) => value.type === "lease_closed"),
      false,
    );
    cleanup.resolve();
    await until(() =>
      replacement.sent.some((value) => value.type === "lease_closed"),
    );
    const receipt = replacement.sent.find(
      (value) => value.type === "lease_closed",
    );
    assert.equal(receipt.originalGeneration, 1);
    assert.equal(receipt.generation, 2);
    assert.equal(receipt.connectionId, "replacement");
    original.dispatchEvent(new Event("close"));
    await delay(10);
    assert.equal(f.connection.state().connectionId, "replacement");
    assert.equal(f.calls.filter((value) => value[0] === "end").length, 1);
    assert.equal(f.calls.filter((value) => value[0] === "dispatch").length, 1);
  } finally {
    cleanup.resolve();
  }
});

test("concurrent lease closures preserve both saved receipts when storage writes are delayed", async (t) => {
  const f = fixture(t),
    socket = await online(f),
    releaseFirst = Promise.withResolvers(),
    firstStarted = Promise.withResolvers(),
    firstFinished = Promise.withResolvers(),
    secondFinished = Promise.withResolvers(),
    writes = [];
  const originalSet = f.chrome.storage.session.set;
  f.chrome.storage.session.set = async (value) => {
    if (!Object.hasOwn(value, "nexumClosedLeases"))
      return await originalSet(value);
    const index = writes.push(value);
    if (index === 1) {
      firstStarted.resolve();
      await releaseFirst.promise;
    }
    await originalSet(value);
    if (index === 1) firstFinished.resolve();
    if (index === 2) secondFinished.resolve();
  };
  socket.message({
    ...f.lease(),
    leaseId: "second-lease",
    runId: "second-run",
    operationId: "second-open",
  });
  await until(() =>
    socket.sent.some(
      (value) =>
        value.type === "lease_opened" && value.leaseId === "second-lease",
    ),
  );
  try {
    socket.close();
    await firstStarted.promise;
    await until(
      () => f.calls.filter((value) => value[0] === "end").length === 2,
    );
    await delay(20);
    const writesBeforeFirstCompleted = writes.length;
    releaseFirst.resolve();
    await Promise.all([firstFinished.promise, secondFinished.promise]);
    assert.equal(writesBeforeFirstCompleted, 1);
    assert.deepEqual(
      f.values.session.nexumClosedLeases.map((value) => value.leaseId).sort(),
      ["lease", "second-lease"],
    );
    const recovered = fixture(t);
    Object.assign(recovered.values.local, f.values.local);
    Object.assign(recovered.values.session, f.values.session);
    await recovered.connection.start();
    await until(() => recovered.sockets.length === 1);
    const replacement = recovered.sockets[0];
    replacement.open();
    replacement.message({
      ...recovered.ready(),
      connectionId: "replacement",
      generation: 2,
    });
    await until(
      () =>
        replacement.sent.filter((value) => value.type === "lease_closed")
          .length === 2,
    );
    const recoveredReceipts = replacement.sent.filter(
      (value) => value.type === "lease_closed",
    );
    assert.deepEqual(recoveredReceipts.map((value) => value.leaseId).sort(), [
      "lease",
      "second-lease",
    ]);
    assert.ok(
      recoveredReceipts.every(
        (value) =>
          value.originalGeneration === 1 &&
          value.generation === 2 &&
          value.connectionId === "replacement",
      ),
    );
  } finally {
    releaseFirst.resolve();
  }
});

test("a synchronous initial socket failure retries without restarting the router", async (t) => {
  let attempts = 0;
  const sockets = [];
  class FlakySocket extends EventTarget {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 3;
    readyState = 0;
    bufferedAmount = 0;
    sent = [];
    constructor() {
      super();
      if (++attempts === 1)
        throw Error("temporary socket initialization failure");
      sockets.push(this);
    }
    open() {
      this.readyState = 1;
      this.dispatchEvent(new Event("open"));
    }
    message(value) {
      this.dispatchEvent(
        new MessageEvent("message", { data: JSON.stringify(value) }),
      );
    }
    send(value) {
      this.sent.push(JSON.parse(value));
    }
    close() {
      this.readyState = 3;
      this.dispatchEvent(new Event("close"));
    }
  }
  const f = fixture(t, undefined, { WebSocket: FlakySocket });
  await f.connection.start();
  await until(() => attempts === 2);
  const socket = sockets[0];
  socket.open();
  socket.message(f.ready());
  await until(() => f.connection.state().connected);
  assert.equal(f.calls.filter((value) => value[0] === "start").length, 1);
  assert.equal(socket.sent.filter((value) => value.type === "hello").length, 1);
});

test("a bound host heartbeat wakes router delays and still receives a pong", async (t) => {
  const f = fixture(t);
  let wakes = 0;
  f.router.wake = () => wakes++;
  const socket = await online(f);
  socket.message({ ...f.binding(), type: "ping" });
  await until(() => wakes === 1);
  assert.equal(socket.sent.filter((value) => value.type === "pong").length, 1);
});

test("construction stays cold and the exact profile handshake precedes any atomic snapshots", async (t) => {
  const f = fixture(t);
  assert.deepEqual(f.getCounts, { local: 0, session: 0 });
  assert.equal(f.sockets.length, 0);
  assert.deepEqual(f.calls, []);
  await f.connection.start();
  await until(() => f.sockets.length === 1);
  const socket = f.sockets[0];
  assert.equal(socket.url, "ws://127.0.0.1:29030/nexum-browser/v1");
  socket.open();
  assert.equal(socket.sent.length, 1);
  const hello = socket.sent[0];
  assert.equal(hello.type, "hello");
  assert.equal(hello.profile, "development");
  assert.equal(hello.assetRevision, assetRevision);
  assert.equal(hello.browserProfileId, f.values.local.nexumBrowserProfileId);
  assert.equal(hello.browserSessionId, f.values.session.nexumBrowserSessionId);
  assert.equal(f.snapshots(), 0);
  socket.message(f.ready());
  await until(() => socket.sent.some((v) => v.type === "tabs"));
  const tabs = socket.sent.find((v) => v.type === "tabs");
  assert.equal(tabs.index, 0);
  assert.equal(tabs.total, 1);
  assert.equal(tabs.items.length, 1);
  assert.equal(tabs.generation, 1);
  const capabilities = socket.sent.find((v) => v.type === "capabilities");
  assert.ok(
    capabilities.items.every(
      (v) => typeof v.method === "string" && !Object.hasOwn(v, "supported"),
    ),
  );
});

test("packaged plugin CSP retains its ten local ports and permits secure remote WebSockets only", () => {
  const release = JSON.parse(
    readFileSync(new URL("../browser-extension/release-info.json", import.meta.url)),
  );
  for (const [profile, first] of [
    ["development", 29030],
    ["production", 29040],
  ]) {
    const info = release.profiles[profile];
    assert.equal(info.port, first);
    assert.equal(info.portEnd, first + 9);
    const manifest = JSON.parse(
      readFileSync(
        new URL(`../browser-extension/dist/${profile}/manifest.json`, import.meta.url),
      ),
    );
    assert.equal(
      manifest.content_security_policy.extension_pages,
      `script-src 'self'; object-src 'self'; connect-src 'self' ${Array.from({ length: 10 }, (_, index) => `ws://127.0.0.1:${first + index}`).join(" ")} ws: wss:;`,
    );
  }
});

test("development discovers an available port within its ten-port range", async (t) => {
  const f = fixture(t);
  await f.connection.start();
  for (let index = 0; index < 4; index++) {
    await until(() => f.sockets.length === index + 1);
    assert.equal(
      f.sockets[index].url,
      `ws://127.0.0.1:${29030 + index}/nexum-browser/v1`,
    );
    f.sockets[index].close();
  }
  await until(() => f.sockets.length === 5);
  const available = f.sockets[4];
  assert.equal(available.url, "ws://127.0.0.1:29034/nexum-browser/v1");
  available.open();
  available.message(f.ready());
  await until(() => f.connection.state().connected);
  assert.equal(f.sockets.length, 5);
  assert.equal(f.snapshots(), 1);
});

test("unavailable development ports never trigger production probing", async (t) => {
  const f = fixture(t);
  await f.connection.start();
  for (let index = 0; index < 10; index++) {
    await until(() => f.sockets.length === index + 1);
    assert.equal(
      f.sockets[index].url,
      `ws://127.0.0.1:${29030 + index}/nexum-browser/v1`,
    );
    f.sockets[index].close();
  }
  assert.equal(f.sockets.length, 10);
  const production = fixture(t, undefined, { profile: "production" });
  await production.connection.start();
  await until(() => production.sockets.length === 1);
  assert.equal(
    production.sockets[0].url,
    "ws://127.0.0.1:29040/nexum-browser/v1",
  );
  assert.throws(
    () =>
      createExtensionConnection({
        chrome: f.chrome,
        router: f.router,
        profile: "development",
        extensionVersion: "0.1.0",
        assetRevision,
        url: "ws://127.0.0.1:29040/nexum-browser/v1",
      }),
    { code: "PROFILE_MISMATCH" },
  );
});

test("server skips an occupied profile port and rejects an exhausted range", async (t) => {
  const work = realpathSync.native(
    mkdtempSync(path.join(tmpdir(), "nexum-browser-range-")),
  );
  const blocker = createServer();
  blocker.listen(0, "127.0.0.1");
  await once(blocker, "listening");
  const first = blocker.address().port;
  const attempted = [];
  const service = new BrowserService({
    agentId: "fixture-agent",
    profile: "development",
    port: first,
    portEnd: Math.min(first + 9, 65535),
    work,
    extensionId: "a".repeat(32),
    extensionVersion: "0.1.0",
    assetRevision,
    authorizePort(port) {
      attempted.push(port);
    },
  });
  t.after(async () => {
    await service.dispose();
    await new Promise((resolve) => blocker.close(resolve));
    rmSync(work, { recursive: true, force: true });
  });
  const exhausted = new BrowserService({
    agentId: "fixture-agent",
    profile: "development",
    port: first,
    work,
    extensionId: "a".repeat(32),
    extensionVersion: "0.1.0",
    assetRevision,
  });
  await assert.rejects(exhausted.start(new AbortController().signal), {
    code: "PORT_IN_USE",
  });
  await exhausted.dispose();
  await service.start(new AbortController().signal);
  assert.equal(attempted[0], first);
  assert.equal(attempted.at(-1), service.address.port);
  assert.ok(service.address.port > first);
  assert.ok(service.address.port <= Math.min(first + 9, 65535));
});

test("mismatching ready profile closes the channel without dispatching snapshots", async (t) => {
  const f = fixture(t);
  await f.connection.start();
  await until(() => f.sockets.length === 1);
  const socket = f.sockets[0];
  socket.open();
  socket.message({ ...f.ready(), profile: "production" });
  await until(() => socket.readyState === 3);
  assert.equal(socket.code, 4002);
  assert.equal(f.snapshots(), 0);
});

test("a ready from an old or mismatched Agent cannot publish plugin snapshots",async t=>{
  for(const revision of [undefined,"c".repeat(64)]){
    const f=fixture(t);
    await f.connection.start();
    await until(()=>f.sockets.length===1);
    const socket=f.sockets[0];
    socket.open();
    socket.message({...f.ready(),assetRevision:revision});
    await until(()=>socket.readyState===3);
    assert.equal(f.snapshots(),0);
    assert.equal(f.connection.state().connected,false);
    assert.equal(socket.sent.filter(value=>value.type==="tabs"||value.type==="capabilities").length,0);
    await f.connection.dispose();
  }
});

test("duplicate actions reuse their receipt and a same-ID different argument cannot be dispatched", async (t) => {
  const f = fixture(t),
    socket = await online(f),
    action = f.action("duplicate", { request: "first" });
  socket.message(action);
  await until(() => socket.sent.some((v) => v.type === "action_result"));
  socket.message(action);
  await until(
    () => socket.sent.filter((v) => v.type === "action_result").length === 2,
  );
  assert.equal(f.calls.filter((v) => v[0] === "dispatch").length, 1);
  socket.message({ ...action, args: { request: "rebound" } });
  await until(() => socket.readyState === 3);
  assert.equal(socket.code, 4002);
  assert.equal(f.calls.filter((v) => v[0] === "dispatch").length, 1);
});

for (const mode of ["protocol rejection", "silent peer expiry"])
  test(
    `the native Node WebSocket API closes ${mode} without an invalid-code exception`,
    { timeout: 15000 },
    async (t) => {
      const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
      await once(server, "listening");
      const closed = Promise.withResolvers();
      class NativeSocket extends globalThis.WebSocket {
        constructor(url) {
          assert.equal(url, "ws://127.0.0.1:29030/nexum-browser/v1");
          // Only the injected test transport selects an ephemeral local port;
          // the production profile's fixed-endpoint check is still exercised.
          super(`ws://127.0.0.1:${server.address().port}`);
        }
      }
      const f = fixture(t, undefined, {
        WebSocket: NativeSocket,
        pingMs: 10,
        offlineMs: mode === "silent peer expiry" ? 100 : 60000,
      });
      t.after(async () => {
        for (const socket of server.clients) socket.terminate();
        await new Promise((resolve) => server.close(resolve));
      });
      server.on("connection", (socket) => {
        socket.once("close", (code) => closed.resolve(code));
        socket.once("message", () => {
          socket.send(
            JSON.stringify({
              ...f.ready(),
              ...(mode === "protocol rejection"
                ? { profile: "production" }
                : {}),
            }),
          );
        });
      });
      await f.connection.start();
      assert.equal(
        await closed.promise,
        mode === "protocol rejection" ? 4002 : 4001,
      );
      if (mode === "protocol rejection") assert.equal(f.snapshots(), 0);
      else assert.ok(f.snapshots() > 0);
    },
  );

test("actual service and MV3 heartbeats retain their connection binding and a later action remains usable", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const work = realpathSync.native(
      mkdtempSync(path.join(tmpdir(), "nexum-browser-heartbeat-")),
    ),
    extensionId = "a".repeat(32),
    service = new BrowserService({
      agentId: "fixture-agent",
      work,
      port: 0,
      profile: "development",
      extensionId,
      extensionVersion: "0.1.0",
      assetRevision,
    }),
    incoming = [],
    outgoing = [];
  let f;
  t.after(async () => {
    await f?.connection.dispose();
    await service.dispose();
    await service.closed;
    rmSync(work, { recursive: true, force: true });
  });
  await service.start(new AbortController().signal);
  class ServiceSocket extends WebSocket {
    constructor(url) {
      assert.equal(url, "ws://127.0.0.1:29030/nexum-browser/v1");
      super(`ws://127.0.0.1:${service.address.port}/nexum-browser/v1`, {
        origin: `chrome-extension://${extensionId}`,
      });
      this.on("message", (raw, binary) => {
        if (!binary) incoming.push(JSON.parse(raw));
      });
    }
    send(data, ...args) {
      if (typeof data === "string") outgoing.push(JSON.parse(data));
      return super.send(data, ...args);
    }
  }
  f = fixture(t, undefined, { WebSocket: ServiceSocket, extensionId });
  await f.connection.start();
  await until(() => f.bound() && service.get(f.bound().browserId).tabsReady);
  const ready = f.bound(),
    peer = service.get(ready.browserId);
  for (let cycle = 1; cycle <= 2; cycle++) {
    t.mock.timers.tick(20000);
    await until(
      () => outgoing.filter((value) => value.type === "pong").length === cycle,
    );
    await until(
      () => incoming.filter((value) => value.type === "pong").length === cycle,
    );
    for (const message of incoming.filter((value) =>
      ["ping", "pong"].includes(value.type),
    )) {
      assert.equal(message.connectionId, ready.connectionId);
      assert.equal(message.generation, ready.generation);
    }
    assert.equal(f.connection.state().connected, true);
    assert.equal(service.get(ready.browserId), peer);
  }
  const value = await service.action(peer, {
    method: "tab.title",
    args: { observation: "after-heartbeats" },
    target: {
      bootId: ready.bootId,
      browserId: ready.browserId,
      browserSessionId: ready.browserSessionId,
      generation: ready.generation,
      tabId: "1",
    },
    runId: "run-heartbeat",
    operationId: "operation-heartbeat",
    leaseId: "lease-heartbeat",
    budgetMs: 1000,
    signal: new AbortController().signal,
  });
  assert.deepEqual(value, {
    method: "tab.title",
    input: { observation: "after-heartbeats" },
  });
  assert.equal(f.calls.filter((entry) => entry[0] === "dispatch").length, 1);
  assert.equal(f.connection.state().generation, ready.generation);
});

test("a pending binary action can be cancelled; its late stream is discarded while another action remains usable", async (t) => {
  const f = fixture(t),
    socket = await online(f),
    action = f.action("bytes", { data: null });
  const packed = await packBrowserValue(new Uint8Array([1, 2, 3]), {
      actionId: action.actionId,
      operationId: action.operationId,
      generation: action.generation,
    }),
    stream = packed.streams[0];
  action.attachments = [{ streamId: stream.meta.streamId, path: ["data"] }];
  socket.message(action);
  socket.message({
    ...f.binding(),
    type: "cancel_action",
    actionId: action.actionId,
    operationId: action.operationId,
  });
  await until(() =>
    socket.sent.some(
      (v) => v.type === "action_result" && v.actionId === "bytes",
    ),
  );
  assert.equal(f.calls.filter((v) => v[0] === "dispatch").length, 0);
  socket.message({
    v: 1,
    type: "binary_start",
    connectionId: "connection",
    ...stream.meta,
  });
  for (const frame of browserFrames(stream.meta, stream.bytes))
    socket.message(frame.buffer);
  socket.message({
    v: 1,
    type: "binary_end",
    connectionId: "connection",
    ...stream.meta,
  });
  socket.message(f.action("next"));
  await until(() =>
    socket.sent.some(
      (v) => v.type === "action_result" && v.actionId === "next",
    ),
  );
  assert.equal(socket.readyState, 1);
  assert.equal(f.calls.filter((v) => v[0] === "dispatch").length, 1);
});

test("complete byte inputs are hydrated before dispatch without blocking unrelated control messages", async (t) => {
  const f = fixture(t),
    socket = await online(f),
    action = f.action("hydrated", { data: null });
  const packed = await packBrowserValue(new Uint8Array([7, 8, 9, 10]), {
      actionId: action.actionId,
      operationId: action.operationId,
      generation: action.generation,
    }),
    stream = packed.streams[0];
  action.attachments = [{ streamId: stream.meta.streamId, path: ["data"] }];
  socket.message(action);
  socket.message({ ...f.binding(), type: "ping" });
  await until(() => socket.sent.some((v) => v.type === "pong"));
  assert.equal(f.calls.filter((v) => v[0] === "dispatch").length, 0);
  socket.message({
    v: 1,
    type: "binary_start",
    connectionId: "connection",
    ...stream.meta,
  });
  for (const frame of browserFrames(stream.meta, stream.bytes))
    socket.message(frame.buffer);
  socket.message({
    v: 1,
    type: "binary_end",
    connectionId: "connection",
    ...stream.meta,
  });
  await until(() => f.calls.some((v) => v[0] === "dispatch"));
  assert.deepEqual(
    [...f.calls.find((v) => v[0] === "dispatch")[1].args.data],
    [7, 8, 9, 10],
  );
});

test("cancellation during asynchronous stream hashing drops only that original stream", async (t) => {
  const f = fixture(t),
    socket = await online(f),
    action = f.action("digest-cancel", { data: null });
  const packed = await packBrowserValue(new Uint8Array(999).fill(7), {
      actionId: action.actionId,
      operationId: action.operationId,
      generation: action.generation,
    }),
    stream = packed.streams[0];
  action.attachments = [{ streamId: stream.meta.streamId, path: ["data"] }];
  const original = crypto.subtle.digest,
    own = Object.getOwnPropertyDescriptor(crypto.subtle, "digest"),
    gate = Promise.withResolvers(),
    entered = Promise.withResolvers();
  crypto.subtle.digest = function (algorithm, value) {
    if (value.byteLength === 999) {
      entered.resolve();
      return gate.promise.then(() => original.call(this, algorithm, value));
    }
    return original.call(this, algorithm, value);
  };
  try {
    socket.message(action);
    socket.message({
      v: 1,
      type: "binary_start",
      connectionId: "connection",
      ...stream.meta,
    });
    for (const frame of browserFrames(stream.meta, stream.bytes))
      socket.message(frame.buffer);
    socket.message({
      v: 1,
      type: "binary_end",
      connectionId: "connection",
      ...stream.meta,
    });
    await entered.promise;
    socket.message({
      ...f.binding(),
      type: "cancel_action",
      actionId: action.actionId,
      operationId: action.operationId,
    });
    await until(() =>
      socket.sent.some(
        (v) => v.type === "action_result" && v.actionId === action.actionId,
      ),
    );
    gate.resolve();
    await delay(5);
    socket.message(f.action("after-digest"));
    await until(() =>
      socket.sent.some(
        (v) => v.type === "action_result" && v.actionId === "after-digest",
      ),
    );
    assert.equal(socket.readyState, 1);
    assert.equal(f.calls.filter((v) => v[0] === "dispatch").length, 1);
  } finally {
    gate.resolve();
    if (own) Object.defineProperty(crypto.subtle, "digest", own);
    else delete crypto.subtle.digest;
  }
});

test("a valid native-timer-sized action budget does not disconnect the shared plugin channel", async (t) => {
  const f = fixture(t),
    socket = await online(f);
  socket.message(f.lease());
  await until(() => socket.sent.some((value) => value.type === "lease_opened"));
  socket.message({ ...f.action("long-budget"), budgetMs: 2147483647 });
  await until(() =>
    socket.sent.some(
      (value) =>
        value.type === "action_result" && value.actionId === "long-budget",
    ),
  );
  assert.equal(
    socket.sent.find(
      (value) =>
        value.type === "action_result" && value.actionId === "long-budget",
    ).ok,
    true,
  );
  assert.equal(socket.readyState, 1);
  socket.message({ ...f.binding(), type: "ping" });
  await until(() => socket.sent.some((value) => value.type === "pong"));
});

test("a proven pre-admission lease rejection returns a closed receipt without disconnecting healthy leases", async (t) => {
  const f = fixture(t),
    socket = await online(f);
  const receipts = new WeakMap(),
    original = f.router.openLease;
  f.router.openLease = (input) => {
    if (input.leaseId !== "rejected") return original(input);
    const cause = new Error("The native target is already owned.");
    receipts.set(cause, {
      leaseId: input.leaseId,
      runId: input.runId,
      operationId: input.operationId,
      originalGeneration: input.generation,
      closed: true,
      rejected: true,
      code: "TAB_ALREADY_CLAIMED",
      message: "The native target is already owned.",
    });
    throw cause;
  };
  f.router.rejectedLeaseOpen = (cause) => receipts.get(cause) ?? null;
  socket.message(f.lease());
  await until(() => socket.sent.some((value) => value.type === "lease_opened"));
  socket.message({
    ...f.lease(),
    leaseId: "rejected",
    operationId: "rejected-open",
  });
  await until(() =>
    socket.sent.some(
      (value) => value.type === "lease_closed" && value.leaseId === "rejected",
    ),
  );
  const rejected = socket.sent.find(
    (value) => value.type === "lease_closed" && value.leaseId === "rejected",
  );
  assert.equal(rejected.rejected, true);
  assert.equal(rejected.code, "TAB_ALREADY_CLAIMED");
  assert.equal(rejected.operationId, "rejected-open");
  assert.equal(
    f.values.session.nexumClosedLeases.some(
      (value) => value.leaseId === "rejected",
    ),
    true,
  );
  assert.equal(socket.readyState, 1);
  socket.message(f.action("healthy"));
  await until(() =>
    socket.sent.some(
      (value) => value.type === "action_result" && value.actionId === "healthy",
    ),
  );
  assert.equal(
    socket.sent.find(
      (value) => value.type === "action_result" && value.actionId === "healthy",
    ).ok,
    true,
  );
  assert.equal(
    f.calls.some((value) => value[0] === "end" && value[1] === "rejected"),
    false,
  );
});


test("failed candidate probes stay connecting until the endpoint scan is exhausted", async (t) => {
  const f = fixture(t);
  const badges = [];
  f.chrome.action.setBadgeText = async ({text}) => badges.push(text);
  await f.connection.start();
  await until(() => f.sockets.length === 1);
  f.sockets[0].close();
  await until(() => f.sockets.length === 2);
  assert.ok(badges.includes("…"));
  assert.ok(!badges.includes("OFF"));
  f.sockets[1].open();
  f.sockets[1].message(f.ready());
  await until(() => f.connection.state().connected);
  assert.equal(badges.at(-1), "");
});


test("the entire candidate scan retains a real handshake rejection and obeys backoff", async (t) => {
  const f=fixture(t);
  const titles=[];
  f.chrome.action.setTitle=async({title})=>titles.push(title);
  await f.connection.start();
  await until(()=>f.sockets.length===1);
  const first=f.sockets[0];
  first.open();
  first.message({v:1,type:"error",code:"PLUGIN_VERSION_MISMATCH",message:"untrusted endpoint payload"});
  await until(()=>f.sockets.length===2);
  for(let index=1;index<10;index++){
    const candidate=f.sockets[index];
    candidate.close();
    if(index<9)await until(()=>f.sockets.length===index+2);
  }
  await until(()=>f.connection.state().phase==="offline");
  assert.equal(f.connection.state().connected,false);
  assert.equal(f.connection.state().lastFailure,"PLUGIN_VERSION_MISMATCH");
  assert.match(titles.at(-1),/PLUGIN_VERSION_MISMATCH/);
  assert.match(titles.at(-1),/Reload the extension/);
  assert.doesNotMatch(titles.join(" "),/untrusted endpoint payload/);
  assert.deepEqual(f.sockets.map(s=>Number(new URL(s.url).port)),
    Array.from({length:10},(_,i)=>29030+i));
  f.chrome.runtime.onStartup.emit();
  await delay(20);
  assert.equal(f.sockets.length,10);
  await until(()=>f.sockets.length===11,3000);
  const replacement=f.sockets[10];
  replacement.open();replacement.message(f.ready());
  await until(()=>f.connection.state().connected);
  assert.equal(f.connection.state().phase,"connected");
  assert.equal(f.connection.state().lastFailure,undefined);
});

test("final profile and protocol rejections have safe actionable toolbar guidance", async t => {
  for (const [code, hint] of [
    ["PROFILE_MISMATCH", /same profile/],
    ["PROTOCOL_MISMATCH", /matching Agent Browser package/],
    ["PROFILE_CONFLICT", /conflicting browser connection/],
  ]) {
    const f = fixture(t);
    const titles = [];
    f.chrome.action.setTitle = async ({title}) => titles.push(title);
    await f.connection.start();
    await until(() => f.sockets.length === 1);
    f.sockets[0].open();
    f.sockets[0].message({v:1,type:"error",code,message:"private endpoint message"});
    for(let index=1; index<10; index++){
      await until(()=>f.sockets.length===index+1);
      f.sockets[index].close();
    }
    await until(()=>f.connection.state().phase==="offline");
    assert.equal(f.connection.state().lastFailure, code);
    assert.match(titles.at(-1), hint);
    assert.doesNotMatch(titles.join(" "), /private endpoint message/);
    await f.connection.dispose();
  }
});

test("attachment reception consumes the original action budget and late streams cannot restart it", async t=>{
  const f=fixture(t),socket=await online(f);
  const declare=async(id,budgetMs)=>{
    const action={...f.action(id,{data:null}),budgetMs};
    const packed=await packBrowserValue(new Uint8Array([1,2,3]),{
      actionId:action.actionId,operationId:action.operationId,generation:action.generation});
    const stream=packed.streams[0];
    action.attachments=[{streamId:stream.meta.streamId,path:["data"]}];
    socket.message(action);
    return {action,stream};
  };
  const finish=({stream})=>{
    socket.message({v:1,type:"binary_start",connectionId:"connection",...stream.meta});
    for(const frame of browserFrames(stream.meta,stream.bytes)) socket.message(frame.buffer);
    socket.message({v:1,type:"binary_end",connectionId:"connection",...stream.meta});
  };
  const first=await declare("remaining-budget",500);
  await delay(70);finish(first);
  await until(()=>socket.sent.some(v=>v.type==="action_result"&&v.actionId===first.action.actionId));
  const dispatched=f.calls.find(v=>v[0]==="dispatch"&&v[1].actionId===first.action.actionId)[1];
  assert.ok(dispatched.budgetMs>0&&dispatched.budgetMs<460,JSON.stringify(dispatched));
  const late=await declare("expired-stream",30);
  await delay(65);finish(late);
  await until(()=>socket.sent.some(v=>v.type==="action_result"&&v.actionId===late.action.actionId));
  const response=socket.sent.find(v=>v.type==="action_result"&&v.actionId===late.action.actionId);
  assert.equal(response.code,"TIMEOUT");assert.equal(response.dispatched,false);
  assert.ok(!f.calls.some(v=>v[0]==="dispatch"&&v[1].actionId===late.action.actionId));
  assert.equal(socket.readyState,1);
});

test('Remote discovery rejects the wrong pinned Agent before racing only approved addresses and ports', async t => {
  const urls = ['ws://10.0.0.2:29130/nexum-browser/remote/v1', 'ws://10.0.0.3:29130/nexum-browser/remote/v1'];
  const preferred = 'ws://10.0.0.3:29131/nexum-browser/remote/v1';
  let confirmedEndpoint;
  const f = fixture(t, undefined, { connectionMode: 'remote', remoteUrls: urls, lastEndpoint: preferred, portCount: 2,
    pinnedAgent: { id: 'fixture-agent', profile: 'development' }, authentication: { token: remoteToken },
    onReady: async (_message, _current, endpoint) => { confirmedEndpoint = endpoint; } });
  await f.connection.start(); await until(() => f.sockets.length === 1);
  assert.equal(f.sockets[0].url, preferred);
  const wrong = f.sockets[0]; wrong.open(); wrong.message({ ...f.greeting(), agent: { id: 'wrong-agent', profile: 'development' } });
  await until(() => f.sockets.length >= 3); assert.equal(wrong.sent.length, 0);
  f.sockets.find(socket => socket.url === urls[0]).close();
  const target = 'ws://10.0.0.2:29131/nexum-browser/remote/v1';
  await until(() => f.sockets.some(socket => socket.url === target));
  const accepted = f.sockets.find(socket => socket.url === target);
  accepted.open(); accepted.message(f.greeting()); await until(() => accepted.sent.length === 1);
  accepted.message(f.ready()); await until(() => f.connection.state().connected);
  assert.equal(confirmedEndpoint, target); assert.equal(f.connection.state().endpoint, target);
  assert.ok(f.sockets.every(socket => urls.some(base => new URL(base).hostname === new URL(socket.url).hostname)));
  assert.equal(f.sockets.reduce((count, socket) => count + socket.sent.filter(frame => frame.type === 'hello').length, 0), 1);
});

test('a stale last endpoint outside the configured address ranges cannot redirect a fresh Worker',async t=>{
  const f=fixture(t,undefined,{connectionMode:'remote',remoteUrls:[remoteUrl],lastEndpoint:'ws://unrelated.example:29130/nexum-browser/remote/v1',portCount:1,authentication:{token:remoteToken}});
  await f.connection.start();await until(()=>f.sockets.length===1);
  assert.equal(f.sockets[0].url,remoteUrl);
});

test("incognito-enabled or uncertain spanning connections retain only safe failure receipts",async t=>{
  const marker="https://private.example.test/synthetic-title?secret_path=review";
  for (const permission of [true,null,false]) {
    await t.test(String(permission),async t=>{
      const f=fixture(t,async()=>{throw new BrowserActionError("NATIVE_OPERATION_FAILED",marker)}, {incognitoPermission:permission});
      const socket=await online(f);
      socket.message(f.action("private-error"));
      await until(()=>socket.sent.some(value=>value.type==="action_result"));
      const receipt=socket.sent.find(value=>value.type==="action_result");
      assert.equal(receipt.code,"NATIVE_OPERATION_FAILED");
      if(permission!==false){
        assert.equal(receipt.diagnosticRestricted,true);
        assert.equal(Object.hasOwn(receipt,"value"),false);
        assert.equal(JSON.stringify(socket.sent).includes(marker),false);
      }else{
        assert.equal(receipt.diagnosticRestricted,undefined);
        assert.equal(JSON.stringify(socket.sent).includes(marker),true);
      }
    });
  }
});
test("permission changes before action dispatch fence the original connection and redact failure",async t=>{
  const f=fixture(t,undefined,{incognitoPermission:false});
  const socket=await online(f);
  f.setIncognitoPermission(true);
  socket.message(f.action("permission-changed"));
  await until(()=>socket.sent.some(value=>value.type==="action_result"));
  const receipt=socket.sent.find(value=>value.type==="action_result");
  assert.equal(receipt.code,"EXTENSION_OFFLINE");
  assert.equal(receipt.dispatched,false);
  assert.equal(receipt.effect,"none");
  assert.equal(receipt.diagnosticRestricted,true);
  assert.equal(f.calls.some(call=>call[0]==="dispatch"),false);
});
