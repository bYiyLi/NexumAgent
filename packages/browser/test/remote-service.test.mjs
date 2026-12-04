import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { createServer, createConnection } from "node:net";
import { mkdtemp, realpath, readFile, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import WebSocket from "ws";
import { SourceTextModule, SyntheticModule, createContext } from "node:vm";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import { BrowserService } from "../dist/extension/service.js";
import { RemoteAccess, remoteSocketPath } from "../dist/extension/remote-access.js";

const extensionId = "a".repeat(32), assetRevision = "b".repeat(64), agentId = "remote-service-fixture-agent";
const publicUrl = `ws://192.0.2.15:42000${remoteSocketPath}`;
const active = () => new AbortController().signal;
const noAuthorize = () => {};
async function freePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}
async function closeServer(server) { if (server.listening) await new Promise((resolve) => server.close(resolve)); }
async function reserveRange(t, count) {
  for (let attempt = 0; attempt < 30; attempt++) {
    const port = await freePort(), servers = [];
    if (port + count - 1 > 65535) continue;
    try {
      for (let offset = 0; offset < count; offset++) {
        const server = createServer();
        server.on("error", () => {});
        servers.push(server);
        server.listen(port + offset, "127.0.0.1");
        await once(server, "listening");
      }
      t.after(async () => { for (const server of servers) await closeServer(server); });
      return { port, servers };
    } catch { for (const server of servers) await closeServer(server); }
  }
  throw Error("No contiguous private fixture range was available");
}
function token(id = randomBytes(16).toString("hex")) {
  const value = `nxbt1.${id}.${randomBytes(32).toString("base64url")}`;
  return { token: value, registration: { id, verifier: createHash("sha256").update(value).digest("hex"), browserProfileId: "remote-profile" } };
}
async function fixture(t, { corrupt = false, enabled = true, configure } = {}) {
  const work = await realpath(await mkdtemp(path.join(tmpdir(), "nexum-browser-remote-service-")));
  const access = new RemoteAccess(work, agentId, "development");
  if (corrupt) {
    await mkdir(path.dirname(access.filename), { recursive: true, mode: 0o700 });
    await writeFile(access.filename, "{broken", { mode: 0o600 });
  }
  await access.load(noAuthorize, active());
  const authorized = [], service = new BrowserService({ work, agentId, port: 0, profile: "development", extensionId,
    extensionVersion: "0.1.0", assetRevision, remote: access, authorizePort: (port) => authorized.push(port) });
  const sockets = [], services = [service];
  await service.start(active());
  if (enabled && !corrupt) await service.configureRemote({ enabled: true, publicUrl, port: await freePort(), portCount: 1, ...configure }, noAuthorize, active());
  t.after(async () => {
    for (const socket of sockets) socket.terminate();
    for (const owned of [...services].reverse()) { await owned.dispose(); await owned.closed; }
    await rm(work, { recursive: true, force: true });
  });
  return { work, access, service, sockets, services, authorized };
}
function hello(value, profileId = "remote-profile", extra = {}) {
  return { v: 1, type: "hello", profile: "development", extensionId, extensionVersion: "0.1.0", assetRevision,
    protocol: { min: 1, max: 1 }, browserProfileId: profileId, browserSessionId: "browser-session",
    clientInstanceId: "worker-one", attemptSequence: 1, metadata: { name: "Remote fixture", versionSource: "unknown" },
    ...(value === undefined ? {} : { authentication: { token: value } }), ...extra };
}
async function connect(f, { local = false, headers = {}, urlPath, origin = `chrome-extension://${extensionId}`, proxyProtocol } = {}) {
  const port = local ? f.service.address.port : f.service.remoteStatus().port;
  const endpoint = new URL(f.service.remoteStatus().activeUrl ?? publicUrl);
  const proxy = proxyProtocol === null ? {} : proxyProtocol !== undefined ? { "X-Forwarded-Proto": proxyProtocol }
    : endpoint.protocol === "wss:" ? { "X-Forwarded-Proto": "https" } : {};
  const socket = new WebSocket(`ws://127.0.0.1:${port}${urlPath ?? (local ? "/nexum-browser/v1" : remoteSocketPath)}`,
    { ...(origin === null ? {} : { origin }), headers: { ...(local ? {} : { Host: endpoint.host, ...proxy }), ...headers } });
  f.sockets.push(socket);
  socket.on("error", () => {});
  const messages = [], waiters = [];
  socket.on("message", (raw, binary) => {
    if (binary) return;
    const value = JSON.parse(raw);
    messages.push(value);
    const waiter = waiters.find((item) => item.type === value.type);
    if (waiter) { waiters.splice(waiters.indexOf(waiter), 1); clearTimeout(waiter.timer); waiter.resolve(value); }
  });
  const result = await new Promise((resolve, reject) => {
    socket.once("open", () => resolve({ opened: true }));
    socket.once("unexpected-response", (_request, response) => { response.resume(); resolve({ opened: false, statusCode: response.statusCode }); });
    socket.once("error", reject);
  });
  return { socket, messages, ...result,
    send: (value) => socket.send(JSON.stringify(value)),
    next(type) {
      const found = messages.find((value) => value.type === type);
      if (found) return Promise.resolve(found);
      return new Promise((resolve, reject) => {
        const waiter = { type, resolve, timer: setTimeout(() => reject(Error(`No ${type} response`)), 2000) };
        waiters.push(waiter);
      });
    },
  };
}
async function authenticated(f, credential = token(), extra = {}) {
  await f.service.registerRemoteCredential(credential.registration, noAuthorize, active());
  const peer = await connect(f);
  assert.equal(peer.opened, true);
  assert.deepEqual(await peer.next("remote_agent"), { v: 1, type: "remote_agent", agent: { id: agentId, profile: "development" },
    profile: "development", extensionId, extensionVersion: "0.1.0", assetRevision, protocolVersion: 1 });
  peer.send(hello(credential.token, credential.registration.browserProfileId, extra));
  const ready = await peer.next("ready");
  return { ...peer, ready, credential, bound: (value) => peer.send({ v: 1, ...value, connectionId: ready.connectionId, generation: ready.generation }) };
}
async function until(check) {
  const deadline = Date.now() + 2500;
  while (!check()) { assert.ok(Date.now() < deadline, "Browser state did not settle"); await delay(5); }
}

test("Remote defaults off without creating configuration, while Local exposes the real Agent identity", async (t) => {
  const f = await fixture(t, { enabled: false });
  assert.equal(f.service.remoteStatus().enabled, false);
  assert.equal(f.service.remoteStatus().listening, false);
  assert.equal(f.service.remoteStatus().port, null);
  assert.equal(f.service.remoteStatus().activeUrl, null);
  assert.deepEqual([f.service.remoteStatus().portStart, f.service.remoteStatus().portEnd, f.service.remoteStatus().portCount], [29130, 29139, 10]);
  assert.deepEqual(f.authorized, [0]);
  await assert.rejects(readFile(f.access.filename), { code: "ENOENT" });
  const local = await connect(f, { local: true });
  local.send(hello(undefined, "local-profile"));
  const ready = await local.next("ready");
  assert.deepEqual(ready.agent, { id: agentId, profile: "development" });
  assert.equal(ready.connectionMode, "local");
  assert.equal(local.messages.some(value => value.type === "remote_agent"), false);
  assert.deepEqual(f.service.list()[0].metadata.agentId, agentId);
});

test("Remote IP upgrade validates each mapped Host, Origin, exact path and optional WS proxy facts", async (t) => {
  const f = await fixture(t);
  for (const change of [
    { headers: { Host: "evil.example.test" } }, { origin: null }, { origin: "https://page.example.test" },
    { urlPath: "/nexum-browser/v1" }, { urlPath: remoteSocketPath + "?token=not-accepted" },
    { headers: { "X-Forwarded-Proto": "https" } }, { headers: { "X-Forwarded-Proto": "https,http" } },
    { headers: { "X-Forwarded-Host": "evil.example.test" } },
    { headers: { Forwarded: "proto=https" } }, { headers: { "X-Original-URL": remoteSocketPath } },
  ]) assert.equal((await connect(f, change)).statusCode, 403);
  const accepted = await connect(f, { headers: { "X-Forwarded-Host": new URL(publicUrl).host, "X-Forwarded-Proto": "http", "X-Forwarded-For": "192.0.2.1" } });
  assert.equal(accepted.opened, true);
  assert.equal(f.service.list().length, 0);
  assert.equal((await accepted.next("remote_agent")).agent.id, agentId);
});

test("Optional WSS mode still requires the proxy HTTPS fact and normalized default Host", async t => {
  const f = await fixture(t, { configure: { publicUrl: "wss://browser.example.test:443" } });
  assert.equal(f.service.remoteStatus().activeUrl, `wss://browser.example.test${remoteSocketPath}`);
  assert.equal((await connect(f, { proxyProtocol: null })).statusCode, 403);
  assert.equal((await connect(f, { proxyProtocol: "http" })).statusCode, 403);
  assert.equal((await connect(f, { headers: { Host: "browser.example.test:443" } })).statusCode, 403);
  const peer = await connect(f);
  assert.equal(peer.opened, true);
  assert.equal((await peer.next("remote_agent")).agent.id, agentId);
});

test("Remote scans occupied candidates, maps the actual Host and rediscovers a different port after restart", async t => {
  const f = await fixture(t, { enabled: false }), range = await reserveRange(t, 3), authorization = [];
  await closeServer(range.servers[1]);
  await closeServer(range.servers[2]);
  const status = await f.service.configureRemote({ enabled: true, publicUrl: "192.0.2.15:42000", port: range.port, portCount: 3 },
    target => { if (target.type === "connection") authorization.push(target.value); }, active());
  assert.deepEqual(authorization, [`127.0.0.1:${range.port}`, `127.0.0.1:${range.port + 1}`]);
  assert.deepEqual([status.portStart, status.portEnd, status.portCount, status.port], [range.port, range.port + 2, 3, range.port + 1]);
  assert.equal(status.publicUrl, publicUrl);
  assert.equal(status.activeUrl, `ws://192.0.2.15:42001${remoteSocketPath}`);
  assert.equal(status.publicPortEnd, 42002);
  assert.equal((await connect(f, { headers: { Host: "192.0.2.15:42000" } })).statusCode, 403);
  assert.equal((await connect(f, { headers: { Host: "192.0.2.15:42002" } })).statusCode, 403);
  const credential = token(), before = await authenticated(f, credential);
  const saved = JSON.parse(await readFile(f.access.filename, "utf8"));
  assert.deepEqual(saved.configuration, { enabled: true, publicUrl, port: range.port, portCount: 3 });
  assert.equal(Object.hasOwn(saved.configuration, "actualPort"), false);
  await f.service.dispose();
  await f.service.closed;
  const replacementBlocker = createServer(); replacementBlocker.listen(range.port + 1, "127.0.0.1");
  await once(replacementBlocker, "listening");
  t.after(() => closeServer(replacementBlocker));
  const restored = new RemoteAccess(f.work, agentId, "development");
  await restored.load(noAuthorize, active());
  f.service = new BrowserService({ ...f.service.options, remote: restored });
  f.services.push(f.service);
  await f.service.start(active());
  assert.equal(f.service.remoteStatus().port, range.port + 2);
  assert.equal(f.service.remoteStatus().activeUrl, `ws://192.0.2.15:42002${remoteSocketPath}`);
  assert.equal((await connect(f, { headers: { Host: "192.0.2.15:42001" } })).statusCode, 403);
  const fresh = await connect(f);
  assert.deepEqual((await fresh.next("remote_agent")).agent, { id: agentId, profile: "development" });
  fresh.send(hello(credential.token, credential.registration.browserProfileId, { clientInstanceId: "restored-worker", attemptSequence: 2 }));
  const ready = await fresh.next("ready");
  assert.equal(ready.browserId, before.ready.browserId);
  assert.deepEqual(ready.agent, (await fresh.next("remote_agent")).agent);
  assert.deepEqual(JSON.parse(await readFile(restored.filename, "utf8")).configuration, saved.configuration);
});

test("Remote candidate authorization failure stops scanning and preserves the durable endpoint", async t => {
  const f = await fixture(t), range = await reserveRange(t, 3), before = f.service.remoteStatus();
  const body = await readFile(f.access.filename), attempted = [];
  await assert.rejects(f.service.configureRemote({ enabled: true, publicUrl, port: range.port, portCount: 3 }, target => {
    if (target.type !== "connection") return;
    attempted.push(target.value);
    if (target.value === `127.0.0.1:${range.port + 1}`) throw Object.assign(Error("Fixture denied candidate"), { code: "PERMISSION_DENIED" });
  }, active()), { code: "PERMISSION_DENIED" });
  assert.deepEqual(attempted, [`127.0.0.1:${range.port}`, `127.0.0.1:${range.port + 1}`]);
  assert.deepEqual(f.service.remoteStatus(), before);
  assert.deepEqual(await readFile(f.access.filename), body);
});

test("Local rejects Remote authentication and forwarded requests without allocating Browser identity", async (t) => {
  const f = await fixture(t), credential = token();
  assert.equal((await connect(f, { local: true, headers: { "X-Forwarded-Proto": "https" } })).statusCode, 403);
  const peer = await connect(f, { local: true });
  peer.send(hello(credential.token));
  assert.equal((await peer.next("error")).code, "PROTOCOL_MISMATCH");
  assert.equal(f.service.list().length, 0);
  await assert.rejects(readFile(path.join(f.work, ".nexum-browser/profiles.json")), { code: "ENOENT" });
});

test("Remote refuses unauthenticated, wrong-profile, oversized and binary first frames without persisting profiles", async (t) => {
  const f = await fixture(t), credential = token();
  await f.service.registerRemoteCredential(credential.registration, noAuthorize, active());
  for (const frame of [hello(undefined), hello(token().token), hello(credential.token, "another-profile"),
    hello(credential.token, "remote-profile", { metadata: { filler: "x".repeat(17000) } }),
    { v: 1, type: "action", method: "remote.credentials.list" },
    { v: 1, type: "binary_start", streamId: "not-authenticated" }, Buffer.from([1, 2, 3])]) {
    const peer = await connect(f);
    if (Buffer.isBuffer(frame)) peer.socket.send(frame); else peer.send(frame);
    const error = await peer.next("error");
    assert.equal(error.code, "AUTHENTICATION_FAILED");
    assert.equal(JSON.stringify(peer.messages).includes(credential.token), false);
    assert.equal(f.service.list().length, 0);
  }
  await assert.rejects(readFile(path.join(f.work, ".nexum-browser/profiles.json")), { code: "ENOENT" });
});

test("A Browser Access Token cannot invoke Agent SDK management through the authenticated socket", async (t) => {
  const f = await fixture(t), peer = await authenticated(f);
  peer.bound({ type: "action", method: "remote.credentials.revoke", args: { id: peer.credential.registration.id } });
  assert.equal((await peer.next("error")).code, "PROTOCOL_MISMATCH");
  const metadata = f.service.listRemoteCredentials();
  assert.equal(metadata.length, 1);
  assert.equal(metadata[0].revokedAt, undefined);
});

test("Remote authentication binds owner environment metadata and preserves the Agent-owned Browser identity", async (t) => {
  const f = await fixture(t), credential = token();
  credential.registration.externalEnvironmentId = "bitbrowser-explicit-environment";
  const peer = await authenticated(f, credential, { metadata: { name: "Muse", agentId: "spoofed-agent", externalEnvironmentId: "spoofed-environment" } });
  assert.deepEqual(peer.ready.agent, { id: agentId, profile: "development" });
  assert.equal(peer.ready.connectionMode, "remote");
  assert.equal(peer.ready.credentialId, credential.registration.id);
  assert.equal(peer.ready.externalEnvironmentId, "bitbrowser-explicit-environment");
  const metadata = f.service.list()[0].metadata;
  assert.equal(metadata.agentId, agentId);
  assert.equal(metadata.agentProfile, "development");
  assert.equal(metadata.externalEnvironmentId, "bitbrowser-explicit-environment");
  assert.equal(JSON.stringify([metadata, peer.ready, f.service.listRemoteCredentials()]).includes(credential.registration.verifier), false);
  assert.equal((await readFile(f.access.filename, "utf8")).includes(credential.token), false);
});

test("Remote unauthenticated quota leaves Local discovery available", async (t) => {
  const f = await fixture(t);
  for (let index = 0; index < 8; index++) assert.equal((await connect(f)).opened, true);
  assert.equal((await connect(f)).statusCode, 403);
  const local = await connect(f, { local: true });
  local.send(hello(undefined, "local-after-unauthed"));
  assert.equal((await local.next("ready")).connectionMode, "local");
  assert.equal(f.service.list().length, 1);
});

test("Remote revocation closes only its credential and reports dispatched actions as unknown without replay", async (t) => {
  const f = await fixture(t), peer = await authenticated(f);
  peer.bound({ type: "tabs", snapshotId: "one", index: 0, total: 1, items: [{ id: "1", pageVersion: 1 }] });
  await until(() => f.service.get(peer.ready.browserId).tabsReady);
  const target = { browserId: peer.ready.browserId, bootId: peer.ready.bootId,
    browserSessionId: peer.ready.browserSessionId, generation: peer.ready.generation, tabId: "1" };
  const pending = f.service.action(f.service.get(peer.ready.browserId), { method: "tab.title", args: { target }, target,
    runId: "run-one", operationId: "operation-one", leaseId: "lease-one", budgetMs: 5000, signal: active() });
  const rejected = assert.rejects(pending, (cause) => cause.code === "UNKNOWN_RESULT" && cause.dispatched && cause.effect === "unknown");
  await peer.next("action");
  const result = await f.service.revokeRemoteCredential(peer.credential.registration.id, noAuthorize, active());
  await rejected;
  assert.deepEqual(result, { id: peer.credential.registration.id, revoked: true, closingBrowsers: 1, unconfirmedControls: true });
  assert.equal(peer.messages.filter((value) => value.type === "action").length, 1);
  assert.equal(f.service.list().length, 0);
  const old = await connect(f); old.send(hello(peer.credential.token));
  assert.equal((await old.next("error")).code, "AUTHENTICATION_FAILED");
  const rotated = token(peer.credential.registration.id), fresh = await authenticated(f, rotated, { clientInstanceId: "worker-two", attemptSequence: 2 });
  assert.equal(fresh.ready.browserId, peer.ready.browserId);
  assert.ok(fresh.ready.generation > peer.ready.generation);
});

test("Remote refuses a credential invalidated while its hello is awaiting durable Profile mapping", async (t) => {
  const f = await fixture(t), credential = token();
  await f.service.registerRemoteCredential(credential.registration, noAuthorize, active());
  const authenticate = f.access.authenticate.bind(f.access), current = f.access.current.bind(f.access);
  let valid = true;
  f.access.authenticate = (...args) => { const result = authenticate(...args); queueMicrotask(() => { valid = false; }); return result; };
  f.access.current = (binding) => valid && current(binding);
  const peer = await connect(f); peer.send(hello(credential.token));
  assert.equal((await peer.next("error")).code, "AUTHENTICATION_FAILED");
  assert.equal(peer.messages.some((value) => value.type === "ready"), false);
  assert.equal(f.service.list().length, 0);
});

test("A fully occupied Remote range leaves the previous endpoint and Local listener intact", async (t) => {
  const f = await fixture(t), peer = await authenticated(f), before = f.service.remoteStatus();
  const occupied = await reserveRange(t, 3);
  const body = await readFile(f.access.filename);
  await assert.rejects(f.service.configureRemote({ enabled: true, publicUrl, port: occupied.port, portCount: 3 }, noAuthorize, active()), { code: "PORT_IN_USE" });
  assert.deepEqual(f.service.remoteStatus(), before);
  assert.deepEqual(await readFile(f.access.filename), body);
  assert.equal(f.service.get(peer.ready.browserId).connectionMode, "remote");
  const local = await connect(f, { local: true }); local.send(hello(undefined, "local-after-port-conflict"));
  assert.equal((await local.next("ready")).connectionMode, "local");
});

test("Remote startup configuration errors fail closed without disabling Local Browser", async (t) => {
  const f = await fixture(t, { corrupt: true });
  assert.equal(f.service.remoteStatus().error, "REMOTE_CONFIGURATION_UNAVAILABLE");
  assert.equal(f.service.remoteStatus().listening, false);
  const local = await connect(f, { local: true }); local.send(hello(undefined, "local-with-corrupt-remote"));
  assert.equal((await local.next("ready")).connectionMode, "local");
  await assert.rejects(f.service.configureRemote({ enabled: false }, noAuthorize, active()), { code: "REMOTE_CONFIGURATION_UNAVAILABLE" });
});

test("A Remote upgrade from the previous public endpoint cannot authenticate after endpoint replacement", async (t) => {
  const f = await fixture(t), credential = token();
  await f.service.registerRemoteCredential(credential.registration, noAuthorize, active());
  const old = await connect(f), closed = once(old.socket, "close");
  const nextUrl = `ws://192.0.2.16:42000${remoteSocketPath}`;
  await f.service.configureRemote({ enabled: true, publicUrl: nextUrl }, noAuthorize, active());
  await closed;
  assert.equal(old.messages.some((value) => value.type === "ready"), false);
  assert.equal((await connect(f, { headers: { Host: new URL(publicUrl).host } })).statusCode, 403);
  const fresh = await connect(f, { headers: { Host: new URL(nextUrl).host } });
  fresh.send(hello(credential.token));
  assert.equal((await fresh.next("ready")).connectionMode, "remote");
  await f.service.configureRemote({ enabled: true, publicUrl }, noAuthorize, active());
  assert.equal(old.messages.some((value) => value.type === "ready"), false);
});

test("Published credential revocation blocks new commands and a previously queued binary send before peer invalidation", async (t) => {
  const f = await fixture(t), remote = await authenticated(f), peer = f.service.get(remote.ready.browserId);
  remote.bound({ type: "tabs", snapshotId: "one", index: 0, total: 1, items: [{ id: "1", pageVersion: 1 }] });
  await until(() => peer.tabsReady);
  const target = { browserId: remote.ready.browserId, bootId: remote.ready.bootId,
    browserSessionId: remote.ready.browserSessionId, generation: remote.ready.generation, tabId: "1" };
  const nativeSend = peer.socket.send.bind(peer.socket);
  let release, binaryFrames = 0;
  peer.socket.send = (body, ...args) => {
    if (typeof body === "string" && JSON.parse(body).type === "action") {
      const callback = args.at(-1);
      return nativeSend(body, (cause) => { if (cause) callback(cause); else release = () => callback(); });
    }
    if (Buffer.isBuffer(body)) binaryFrames++;
    return nativeSend(body, ...args);
  };
  const input = { method: "tab.title", args: { target, payload: Buffer.alloc(150000, 7) }, target,
    runId: "run-one", operationId: "operation-one", leaseId: "lease-one", budgetMs: 5000, signal: active() };
  const pending = f.service.action(peer, input);
  const rejected = assert.rejects(pending, (cause) => cause.code === "UNKNOWN_RESULT" && cause.dispatched && cause.effect === "unknown");
  await remote.next("action");
  await until(() => typeof release === "function");
  // Hold the service's outgoing acknowledgement while the actual verifier
  // store atomically publishes its revocation. Peer invalidation has not run.
  await f.access.revoke(remote.credential.registration.id, noAuthorize, active());
  assert.throws(() => f.service.action(peer, { ...input, operationId: "must-not-send" }), { code: "AUTHENTICATION_FAILED" });
  assert.equal(f.service.list().length, 0);
  release();
  await rejected;
  assert.equal(binaryFrames, 0);
  assert.equal(remote.messages.filter((value) => value.type === "action").length, 1);
  await f.service.revokeRemoteCredential(remote.credential.registration.id, noAuthorize, active());
});

test("Disabling Remote closes an unfinished ordinary HTTP connection without stopping Local", async (t) => {
  const f = await fixture(t), socket = createConnection({ host: "127.0.0.1", port: f.service.remoteStatus().port });
  socket.on("error", () => {});
  t.after(() => socket.destroy());
  await once(socket, "connect");
  socket.resume();
  socket.write(`POST ${remoteSocketPath} HTTP/1.1\r\nHost: browser.example.test\r\nContent-Length: 100000000\r\n\r\nx`);
  await delay(20);
  const started = performance.now();
  await f.service.configureRemote({ enabled: false }, noAuthorize, active());
  assert.ok(performance.now() - started < 2000, "Remote disable waited for an untrusted HTTP body");
  await until(() => socket.destroyed);
  const local = await connect(f, { local: true }); local.send(hello(undefined, "local-after-http-close"));
  assert.equal((await local.next("ready")).agent.id, agentId);
});

test("Cancelled Remote configuration closes its prebound candidate without publishing configuration", async (t) => {
  const f = await fixture(t, { enabled: false }), controller = new AbortController(), port = await freePort();
  let checks = 0;
  await assert.rejects(f.service.configureRemote({ enabled: true, publicUrl, port }, (target) => {
    if (target.type === "path" && target.value === f.access.filename && target.access === "write" && ++checks === 2) controller.abort();
  }, controller.signal), { name: "AbortError" });
  assert.equal(f.service.remoteStatus().enabled, false);
  assert.equal(f.service.remoteStatus().listening, false);
  await assert.rejects(readFile(f.access.filename), { code: "ENOENT" });
  const replacement = createServer(); replacement.listen(port, "127.0.0.1"); await once(replacement, "listening");
  await new Promise((resolve) => replacement.close(resolve));
});

// Exercise the current TypeScript implementation, independently of stale dist.
// Every HTTP/WebSocket transport below is an EventEmitter: no socket is opened.
const lanHosts = ["10.22.0.7", "192.168.44.8", "fd12::9"];
const lanSocketPath = "/nexum-browser/remote/v1";
const lanEndpoints = ["ws://10.22.0.7:41000", "ws://192.168.44.8:42000", "ws://[fd12::9]:43000"]
  .map(value => value + lanSocketPath);
const plain = value => JSON.parse(JSON.stringify(value));

async function memoryLanFixture(t, { hosts = lanHosts, profile = "development", startupEnabled = false,
  installation = true, legacy = false, bindResult, deferClose, authorizeHost } = {}) {
  const work = await realpath(await mkdtemp(path.join(tmpdir(), "nexum-remote-lan-memory-")));
  const events = [], servers = [], webSockets = [], pendingCloses = [], pendingBinds = [];
  let service;
  t.after(async () => {
    for (const finish of pendingBinds.splice(0)) finish();
    for (const finish of pendingCloses.splice(0)) finish();
    try {
      if (service) { await service.dispose(); await service.closed; }
      assert.ok(servers.every(server => server.closed), "Every fake HTTP server must confirm close");
      assert.ok(webSockets.every(server => server.closed), "Every fake WebSocket server must confirm close");
    } finally { await rm(work, { recursive: true, force: true }); }
  });
  class MemorySocket extends EventEmitter {
    constructor(remoteAddress = "10.9.8.7") { super(); this.remoteAddress = remoteAddress; this.closed = false; this.responses = []; }
    setTimeout() { return this; }
    end(value) { this.responses.push(String(value)); this.destroy(); }
    destroy() { if (!this.closed) { this.closed = true; this.emit("close"); } }
  }
  class MemoryWebSocket extends EventEmitter {
    static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
    constructor(tcp) { super(); this.tcp = tcp; this.readyState = MemoryWebSocket.OPEN; this.bufferedAmount = 0; this.messages = []; }
    send(value, callback) { this.messages.push(JSON.parse(String(value))); callback?.(); }
    close() { if (this.readyState === MemoryWebSocket.CLOSED) return; this.readyState = MemoryWebSocket.CLOSED; this.tcp.destroy(); this.emit("close"); }
    terminate() { this.close(); }
  }
  const finishClose = (owner, callback, kind) => {
    const finish = () => { owner.closed = true; events.push({ kind, host: owner.host, port: owner.port }); owner.emit("close"); callback?.(); };
    if (deferClose?.(owner)) pendingCloses.push(finish);
    else queueMicrotask(finish);
  };
  class MemoryHttpServer extends EventEmitter {
    constructor() { super(); this.listening = false; this.closed = false; this.tcp = new Set(); servers.push(this); }
    setTimeout() { return this; }
    listen(port, host) {
      Object.assign(this, { host, port }); events.push({ kind: "bind", host, port });
      const outcome = bindResult?.({ host, port, server: this });
      const finish = () => {
        if (outcome?.code) this.emit("error", Object.assign(Error("Fake bind rejected"), { code: outcome.code }));
        else { this.listening = true; this.emit("listening"); }
      };
      if (outcome?.hold) pendingBinds.push(finish);
      else queueMicrotask(finish);
      return this;
    }
    address() { return this.listening ? { address: this.host, port: this.port } : null; }
    close(callback) { this.listening = false; events.push({ kind: "http-close-request", host: this.host, port: this.port }); finishClose(this, callback, "http-closed"); return this; }
    closeAllConnections() { for (const socket of this.tcp) socket.destroy(); }
  }
  class MemoryWebSocketServer extends EventEmitter {
    constructor() { super(); this.clients = new Set(); this.closed = false; this.upgrades = 0; webSockets.push(this); }
    handleUpgrade(_request, socket, _head, accept) {
      this.upgrades++;
      const ws = new MemoryWebSocket(socket); this.clients.add(ws);
      ws.once("close", () => { this.clients.delete(ws); if (this.finish && !this.clients.size) this.finish(); });
      accept(ws);
    }
    close(callback) {
      // Link fake WSS identity to its immediately preceding HTTP binding.
      const server = servers[webSockets.indexOf(this)];
      Object.assign(this, { host: server.host, port: server.port });
      this.finish = () => { this.finish = undefined; finishClose(this, callback, "wss-closed"); };
      if (!this.clients.size) this.finish();
    }
  }
  const context = createContext({ Buffer, URL, AbortController, AbortSignal, DOMException,
    TextEncoder, TextDecoder, setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask, process });
  const modules = new Map();
  const sourceRoot = new URL("../src/", import.meta.url);
  async function moduleFor(specifier, referencing) {
    let identifier = specifier.startsWith(".") ? new URL(specifier, referencing.identifier).href : specifier;
    if (identifier.startsWith("file:")) identifier = pathToFileURL(fileURLToPath(identifier).replace(/\.js$/, ".ts")).href;
    if (modules.has(identifier)) return modules.get(identifier);
    const loading = (async () => {
    let module;
    if (identifier.startsWith("file:")) {
      const filename = fileURLToPath(identifier).replace(/\.js$/, ".ts");
      assert.ok(filename.startsWith(fileURLToPath(sourceRoot)), "Only current Browser source modules are loaded");
      const source = await readFile(filename, "utf8");
      const output = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
      module = new SourceTextModule(output, { context, identifier, initializeImportMeta(meta) { meta.url = identifier; },
        async importModuleDynamically(name, parent) {
          const imported = await moduleFor(name, parent);
          if (imported.status === "unlinked") await imported.link(moduleFor);
          if (imported.status === "linked") await imported.evaluate();
          return imported;
        } });
    } else {
      let namespace;
      if (identifier === "node:http") namespace = { createServer: () => new MemoryHttpServer() };
      else if (identifier === "ws") namespace = { WebSocketServer: MemoryWebSocketServer, WebSocket: MemoryWebSocket };
      else if (identifier === "node:dgram") namespace = { createSocket() { throw Error("A real UDP probe is forbidden in memory transport tests"); } };
      else { assert.ok(identifier.startsWith("node:"), "Unexpected runtime dependency"); namespace = await import(identifier); }
      module = new SyntheticModule(Object.keys(namespace), function () {
        for (const [name, value] of Object.entries(namespace)) this.setExport(name, value);
      }, { context, identifier });
    }
    return module;
    })();
    modules.set(identifier, loading);
    return loading;
  }
  async function sourceModule(relative) {
    const module = await moduleFor(new URL(relative, sourceRoot).href);
    if (module.status === "unlinked") await module.link(moduleFor);
    if (module.status === "linked") await module.evaluate();
    return module.namespace;
  }
  const implementation = await sourceModule("extension/service.ts");
  const remote = await sourceModule("extension/remote-access.ts");
  assert.equal(remote.remoteSocketPath, lanSocketPath);
  let store;
  if (installation) {
    const bootstrap = await sourceModule("extension/installation-bootstrap.ts");
    store = new bootstrap.InstallationBootstrapStore(work, agentId, profile);
    await store.prepare({ endpoints: lanEndpoints, portCount: 2 }, noAuthorize, active());
    if (!startupEnabled) await store.configure({ enabled: false }, noAuthorize, active());
  }
  const access = new remote.RemoteAccess(work, agentId, profile, store);
  await access.load(noAuthorize, active());
  service = new implementation.BrowserService({ work, agentId, profile, port: profile === "development" ? 29030 : 29040,
    extensionId, extensionVersion: "0.1.0", assetRevision, remote: access,
    ...(legacy ? {} : { remoteHosts: hosts }),
    authorizePort(port) { events.push({ kind: "authorize-local", port }); },
    authorizeRemoteListen(host, port) { events.push({ kind: "authorize-host", host, port }); authorizeHost?.(host, port); } });
  await service.start(active());
  const authorization = target => {
    if (target.type === "connection") events.push({ kind: "authorize-connection", value: target.value });
  };
  function upgrade(server, { host = "192.168.44.8:42000", remoteAddress = "10.9.8.7", method = "GET",
    pathname = lanSocketPath, origin = "chrome-extension://" + extensionId, headers = {} } = {}) {
    const wss = webSockets[servers.indexOf(server)], before = wss.upgrades;
    const socket = new MemorySocket(remoteAddress);
    server.tcp.add(socket); socket.once("close", () => server.tcp.delete(socket)); server.emit("connection", socket);
    server.emit("upgrade", { method, url: pathname, headers: { host, origin, ...headers } }, socket, Buffer.alloc(0));
    const ws = wss.upgrades === before + 1 ? [...wss.clients].find(value => value.tcp === socket) : undefined;
    return { socket, rejected: socket.responses.some(value => value.startsWith("HTTP/1.1 403")),
      accepted: wss.upgrades === before + 1 && ws?.readyState === MemoryWebSocket.OPEN, ws };
  }
  return { service, access, store, work, events, servers, webSockets, pendingCloses, pendingBinds,
    authorization, upgrade, options: service.options, persisted: () => readFile(store?.filename ?? access.filename) };
}

test("Remote LAN memory authorizes every private and loopback host before same-port binds", async t => {
  const f = await memoryLanFixture(t);
  f.events.length = 0;
  const status = await f.service.configureRemote({ enabled: true, endpoints: lanEndpoints, port: 29130, portCount: 2 }, f.authorization, active());
  const firstBind = f.events.findIndex(value => value.kind === "bind");
  assert.deepEqual(f.events.slice(0, firstBind).filter(value => value.kind === "authorize-host").map(({ host, port }) => ({ host, port })),
    [...lanHosts, "127.0.0.1"].map(host => ({ host, port: 29130 })));
  assert.deepEqual(f.events.slice(0, firstBind).filter(value => value.kind === "authorize-connection").map(value => value.value),
    ["10.22.0.7:29130", "192.168.44.8:29130", "[fd12::9]:29130", "127.0.0.1:29130"]);
  assert.deepEqual(f.events.filter(value => value.kind === "bind").map(({ host, port }) => ({ host, port })),
    [...lanHosts, "127.0.0.1"].map(host => ({ host, port: 29130 })));
  assert.equal(f.events.some(value => value.kind === "authorize-local"), false, "New Remote groups must not reuse Local-only authorization");
  assert.deepEqual(plain(status.publicUrls), lanEndpoints);
  assert.deepEqual(plain(status.activeUrls), lanEndpoints);
  assert.equal(status.publicUrl, lanEndpoints[0]); assert.equal(status.activeUrl, lanEndpoints[0]);
  await f.service.dispose(); await f.service.closed;
  assert.ok(f.servers.every(value => value.closed)); assert.ok(f.webSockets.every(value => value.closed));
});

test("Remote LAN memory rolls back every partial bind close before advancing the whole group", async t => {
  const f = await memoryLanFixture(t, {
    bindResult: ({ host, port }) => host === lanHosts[1] && port === 29130 ? { code: "EADDRINUSE" } : undefined,
    deferClose: owner => owner.port === 29130,
  });
  f.events.length = 0;
  const pending = f.service.configureRemote({ enabled: true, endpoints: lanEndpoints, port: 29130, portCount: 2 }, f.authorization, active());
  let settled = false;
  void pending.then(() => { settled = true; }, () => { settled = true; });
  await until(() => f.pendingCloses.length === 4);
  assert.equal(f.events.some(value => value.kind === "bind" && value.port === 29131), false);
  assert.equal(f.events.some(value => value.kind === "authorize-host" && value.port === 29131), false);
  assert.equal(f.servers.filter(value => value.port === 29130).some(value => value.closed), false,
    "A close request is not a confirmed close");
  for (const finish of f.pendingCloses.splice(0, 3)) finish();
  await delay(0);
  assert.equal(f.pendingCloses.length, 1);
  assert.equal(settled, false, "The candidate must still await its final close callback");
  assert.equal(f.events.some(value => value.kind === "authorize-host" && value.port === 29131), false);
  assert.equal(f.events.some(value => value.kind === "bind" && value.port === 29131), false);
  f.pendingCloses.shift()();
  const status = await pending;
  const closed = f.events.map((value, index) => ({ ...value, index })).filter(value =>
    value.port === 29130 && ["http-closed", "wss-closed"].includes(value.kind));
  const nextBind = f.events.findIndex(value => value.kind === "bind" && value.port === 29131);
  assert.equal(closed.length, 4); assert.ok(closed.every(value => value.index < nextBind));
  assert.deepEqual(f.events.filter(value => value.kind === "bind" && value.port === 29131).map(value => value.host),
    [...lanHosts, "127.0.0.1"]);
  assert.equal(status.port, 29131);
  assert.deepEqual(plain(status.activeUrls), ["ws://10.22.0.7:41001", "ws://192.168.44.8:42001", "ws://[fd12::9]:43001"]
    .map(value => value + lanSocketPath));
  assert.equal(status.publicUrl, lanEndpoints[0]); assert.equal(status.activeUrl, status.activeUrls[0]);
});

test("Remote LAN memory closes every occupied candidate without scanning past the configured range", async t => {
  const f = await memoryLanFixture(t, {
    bindResult: ({ host }) => host === lanHosts[1] ? { code: "EADDRINUSE" } : undefined,
  });
  const before = await f.persisted(); f.events.length = 0;
  await assert.rejects(f.service.configureRemote({ enabled: true, endpoints: lanEndpoints, port: 29130, portCount: 3 },
    f.authorization, active()), error => error.code === "PORT_IN_USE");
  assert.deepEqual(f.events.filter(value => value.kind === "bind").map(value => value.port),
    [29130, 29130, 29131, 29131, 29132, 29132]);
  assert.ok(f.servers.filter(value => value.port >= 29130).every(value => value.closed));
  assert.ok(f.webSockets.filter(value => value.port >= 29130).every(value => value.closed));
  assert.deepEqual(await f.persisted(), before); assert.equal(f.service.address.port, 29030);
});

for (const code of ["EACCES", "EPERM"]) {
  test("Remote LAN memory does not scan after " + code + " and closes the partial group", async t => {
    const f = await memoryLanFixture(t, {
      bindResult: ({ host, port }) => host === lanHosts[1] && port === 29130 ? { code } : undefined,
    });
    const before = await f.persisted(), status = plain(f.service.remoteStatus());
    f.events.length = 0;
    await assert.rejects(f.service.configureRemote({ enabled: true, endpoints: lanEndpoints, port: 29130, portCount: 3 },
      f.authorization, active()), error => error.code === code);
    assert.deepEqual(f.events.filter(value => value.kind === "bind").map(value => value.port), [29130, 29130]);
    assert.ok(f.servers.filter(value => value.port === 29130).every(value => value.closed));
    assert.ok(f.webSockets.filter(value => value.port === 29130).every(value => value.closed));
    assert.deepEqual(await f.persisted(), before);
    assert.deepEqual(plain(f.service.remoteStatus()), status);
    assert.equal(f.service.address.port, 29030);
  });
}

for (const boundary of ["operation", "host"]) {
  test("Remote LAN memory completes all authorization before any bind or scan when " + boundary + " denies", async t => {
    const deny = () => { throw Object.assign(Error("Fake authority rejected"), { code: "PERMISSION_DENIED" }); };
    const f = await memoryLanFixture(t, {
      authorizeHost: (host, port) => { if (boundary === "host" && host === lanHosts[1] && port === 29130) deny(); },
    });
    const before = await f.persisted(); f.events.length = 0;
    await assert.rejects(f.service.configureRemote({ enabled: true, endpoints: lanEndpoints, port: 29130, portCount: 3 }, target => {
      f.authorization(target);
      if (boundary === "operation" && target.type === "connection" && target.value === "127.0.0.1:29130") deny();
    }, active()), error => error.code === "PERMISSION_DENIED");
    assert.deepEqual(f.events.filter(value => value.kind === "bind"), []);
    assert.equal(f.events.some(value => value.port === 29131), false);
    assert.deepEqual(await f.persisted(), before);
    assert.equal(f.service.address.port, 29030);
  });
}

test("Remote LAN memory rejects upgrades until the complete group is ready", async t => {
  const f = await memoryLanFixture(t, {
    bindResult: ({ host, port }) => host === "127.0.0.1" && port === 29130 ? { hold: true } : undefined,
  });
  const pending = f.service.configureRemote({ enabled: true, endpoints: lanEndpoints, port: 29130, portCount: 2 }, f.authorization, active());
  await until(() => f.pendingBinds.length === 1);
  const server = f.servers.find(value => value.host === lanHosts[0] && value.port === 29130);
  assert.equal(server.listening, true);
  assert.equal(f.upgrade(server).rejected, true);
  assert.equal(f.webSockets[f.servers.indexOf(server)].upgrades, 0);
  f.pendingBinds.shift()(); await pending;
  const accepted = f.upgrade(server);
  assert.equal(accepted.accepted, true);
  assert.equal(accepted.ws.messages[0].type, "remote_agent");
});

test("Remote LAN memory validates a second mapped Host and keeps Local source and proxy isolation", async t => {
  const f = await memoryLanFixture(t);
  await f.service.configureRemote({ enabled: true, endpoints: [...lanEndpoints, "wss://browser.example.test"], port: 29130, portCount: 2 }, f.authorization, active());
  const server = f.servers.find(value => value.host === lanHosts[1] && value.port === 29130);
  for (const change of [
    { host: "192.168.44.8:42001" }, { host: "10.22.0.7:42000" }, { host: "[fd12::9]:43001" },
    { origin: "https://page.example.test" }, { origin: undefined, headers: { origin: undefined } },
    { pathname: lanSocketPath + "?token=fixture" }, { pathname: "/nexum-browser/v1" }, { method: "POST" },
    { headers: { "x-forwarded-proto": "https" } }, { headers: { "x-forwarded-proto": "http,https" } },
    { headers: { "x-forwarded-host": "10.22.0.7:41000" } }, { headers: { forwarded: "proto=http" } },
    { headers: { "x-original-url": lanSocketPath } },
  ]) assert.equal(f.upgrade(server, change).rejected, true, JSON.stringify(change));
  const accepted = f.upgrade(server, { remoteAddress: "192.168.100.9",
    headers: { "x-forwarded-proto": "http", "x-forwarded-host": "192.168.44.8:42000", "x-forwarded-for": "10.8.8.8" } });
  assert.equal(accepted.accepted, true); assert.equal(accepted.ws.messages[0].type, "remote_agent");
  assert.equal(f.upgrade(server, { host: "[fd12::9]:43000", remoteAddress: "fd99::1" }).accepted, true);
  const proxy = { host: "browser.example.test", headers: { "x-forwarded-proto": "https" } };
  assert.equal(f.upgrade(server, { ...proxy, remoteAddress: "127.0.0.1" }).rejected, true,
    "Proxy facts cannot authorize a private binding even from a loopback source");
  const loopback = f.servers.find(value => value.host === "127.0.0.1" && value.port === 29130);
  assert.equal(f.upgrade(loopback, { ...proxy, remoteAddress: "10.9.8.7" }).rejected, true,
    "LAN source addresses cannot impersonate the reverse proxy");
  assert.equal(f.upgrade(loopback, { ...proxy, remoteAddress: "::ffff:127.0.0.1" }).accepted, true);
  const local = f.servers.find(value => value.port === 29030);
  const localOptions = { host: "127.0.0.1:29030", pathname: "/nexum-browser/v1", remoteAddress: "127.0.0.1" };
  assert.equal(f.upgrade(local, { ...localOptions, remoteAddress: "192.168.100.9" }).rejected, true);
  for (const headers of [{ "x-forwarded-proto": "http" }, { "x-forwarded-host": "127.0.0.1:29030" },
    { "x-forwarded-for": "127.0.0.1" }, { forwarded: "for=127.0.0.1" }, { "x-original-url": "/nexum-browser/v1" }])
    assert.equal(f.upgrade(local, { ...localOptions, headers }).rejected, true);
  assert.equal(f.upgrade(local, { ...localOptions, remoteAddress: "::ffff:127.0.0.1" }).accepted, true);
  assert.equal(f.service.list().length, 0, "A validated upgrade alone must not allocate authenticated Browser identity");
});

test("direct LAN Remote permits authenticated loopback fallback only on its local binding", async t => {
  const f = await memoryLanFixture(t);
  await f.service.configureRemote({ enabled: true, endpoints: lanEndpoints, port: 29130, portCount: 2 }, f.authorization, active());
  const local = f.servers.find(value => value.host === "127.0.0.1" && value.port === 29130);
  const lan = f.servers.find(value => value.host === lanHosts[0] && value.port === 29130);
  const request = { host: "127.0.0.1:29130", remoteAddress: "127.0.0.1" };
  for (const change of [
    { remoteAddress: "10.9.8.7" }, { host: "127.0.0.1:29131" },
    { origin: "https://example.test" }, { pathname: "/nexum-browser/v1" },
    { headers: { "x-forwarded-proto": "https" } },
  ]) assert.equal(f.upgrade(local, { ...request, ...change }).rejected, true);
  assert.equal(f.upgrade(lan, request).rejected, true);
  const peer = f.upgrade(local, request);
  assert.equal(peer.accepted, true);
  assert.equal(peer.ws.messages[0].type, "remote_agent");
  assert.equal(f.service.list().length, 0, "The Remote greeting grants no Browser identity or control.");
  peer.ws.emit("message", Buffer.from(JSON.stringify(hello(undefined))), false);
  await until(() => peer.ws.readyState === 3);
  assert.equal(peer.ws.messages.at(-1).code, "AUTHENTICATION_FAILED");
  assert.equal(f.service.list().length, 0);
});

test("Remote LAN memory rolls back a ready candidate on persistence denial and preserves the old group", async t => {
  const f = await memoryLanFixture(t);
  await f.service.configureRemote({ enabled: true, endpoints: lanEndpoints, port: 29130, portCount: 2 }, f.authorization, active());
  const before = await f.persisted(), status = plain(f.service.remoteStatus());
  let rejectedUpgrade;
  await assert.rejects(f.service.configureRemote({ enabled: true, endpoints: [lanEndpoints[1]], port: 29132, portCount: 2 }, target => {
    f.authorization(target);
    if (target.type === "path" && target.access === "write") {
      const candidate = f.servers.find(value => value.port === 29132 && value.host === lanHosts[0]);
      rejectedUpgrade = f.upgrade(candidate).rejected;
      throw Object.assign(Error("Fake publication authority rejected"), { code: "PERMISSION_DENIED" });
    }
  }, active()), error => error.code === "PERMISSION_DENIED");
  assert.equal(rejectedUpgrade, true, "A bound but unpublished replacement must refuse upgrades");
  assert.ok(f.servers.filter(value => value.port === 29132).every(value => value.closed));
  assert.ok(f.webSockets.filter(value => value.port === 29132).every(value => value.closed));
  assert.ok(f.servers.filter(value => value.port === 29130).every(value => value.listening));
  assert.deepEqual(await f.persisted(), before); assert.deepEqual(plain(f.service.remoteStatus()), status);
});

test("Remote LAN memory leaves Local usable when the actual private address list is empty", async t => {
  const f = await memoryLanFixture(t, { hosts: [], startupEnabled: true });
  const status = f.service.remoteStatus();
  assert.equal(status.error, "REMOTE_LISTENER_UNAVAILABLE"); assert.equal(status.listening, false);
  assert.equal(f.servers.length, 1); assert.equal(f.service.address.port, 29030);
  await assert.rejects(f.service.configureRemote({ enabled: true, endpoints: lanEndpoints }, f.authorization, active()),
    error => error.code === "REMOTE_LISTENER_UNAVAILABLE");
  const local = f.upgrade(f.servers[0], { host: "127.0.0.1:29030", pathname: "/nexum-browser/v1",
    remoteAddress: "127.0.0.1" });
  assert.equal(local.accepted, true);
  local.ws.emit("message", Buffer.from(JSON.stringify(hello(undefined, "memory-local-without-lan"))), false);
  await until(() => local.ws.messages.some(value => value.type === "ready"));
  const ready = local.ws.messages.find(value => value.type === "ready");
  assert.equal(ready.connectionMode, "local"); assert.equal(ready.agent.id, agentId);
});

test("Remote LAN memory permits an explicit NoLAN WSS proxy and preserves it when direct IP is rejected", async t => {
  const f = await memoryLanFixture(t, { hosts: [] });
  f.events.length = 0;
  const status = await f.service.configureRemote({ enabled: true, endpoints: ["wss://browser.example.test"], port: 29130, portCount: 2 },
    f.authorization, active());
  assert.deepEqual(f.events.filter(value => value.kind === "bind").map(({ host, port }) => ({ host, port })),
    [{ host: "127.0.0.1", port: 29130 }]);
  const server = f.servers.find(value => value.port === 29130);
  assert.equal(f.upgrade(server, { host: "browser.example.test", headers: { "x-forwarded-proto": "https" } }).rejected, true);
  const proxy = f.upgrade(server, { host: "browser.example.test", remoteAddress: "127.0.0.1", headers: { "x-forwarded-proto": "https" } });
  assert.equal(proxy.accepted, true); assert.equal(proxy.ws.messages[0].type, "remote_agent");
  const before = await f.persisted(); f.events.length = 0;
  await assert.rejects(f.service.configureRemote({ enabled: true, endpoints: [lanEndpoints[0]], port: 29130, portCount: 2 },
    f.authorization, active()), error => error.code === "REMOTE_LISTENER_UNAVAILABLE");
  assert.deepEqual(f.events, []); assert.equal(server.listening, true);
  assert.deepEqual(await f.persisted(), before); assert.deepEqual(plain(f.service.remoteStatus()), plain(status));
  assert.equal(f.upgrade(server, { host: "browser.example.test", remoteAddress: "127.0.0.1", headers: { "x-forwarded-proto": "https" } }).accepted, true);
});

for (const profile of ["development", "production"]) {
  test("Remote LAN memory rejects out-of-profile direct IP ranges before persistence for " + profile, async t => {
    const f = await memoryLanFixture(t, { profile }), before = await f.persisted();
    const port = profile === "development" ? 29140 : 29150;
    f.events.length = 0;
    await assert.rejects(f.service.configureRemote({ enabled: true, endpoints: [lanEndpoints[0]], port, portCount: 1 },
      f.authorization, active()), error => error.code === "INVALID_ARGUMENT");
    assert.deepEqual(f.events, []); assert.deepEqual(await f.persisted(), before);
    assert.equal(f.service.address.port, profile === "development" ? 29030 : 29040);
  });
}

for (const endpoint of ["ws://browser.example.test:41000", "wss://browser.example.test", "wss://10.22.0.7", "ws://127.0.0.1:41000"]) {
  test("Remote LAN memory preserves loopback proxy compatibility outside the profile pool for " + endpoint, async t => {
    const f = await memoryLanFixture(t); f.events.length = 0;
    const status = await f.service.configureRemote({ enabled: true, endpoints: [endpoint], port: 33000, portCount: 1 }, f.authorization, active());
    assert.deepEqual(f.events.filter(value => value.kind === "bind").map(({ host, port }) => ({ host, port })),
      [{ host: "127.0.0.1", port: 33000 }]);
    const server = f.servers.find(value => value.port === 33000), url = new URL(status.activeUrl);
    if (url.protocol === "wss:") {
      assert.equal(f.upgrade(server, { host: url.host, remoteAddress: "127.0.0.1" }).rejected, true);
      assert.equal(f.upgrade(server, { host: url.host, remoteAddress: "127.0.0.1", headers: { "x-forwarded-proto": "http" } }).rejected, true);
    }
    const headers = { "x-forwarded-proto": url.protocol === "wss:" ? "https" : "http" };
    assert.equal(f.upgrade(server, { host: url.host, remoteAddress: "192.168.77.2", headers }).rejected, true);
    const accepted = f.upgrade(server, { host: url.host, remoteAddress: "127.0.0.1", headers });
    assert.equal(accepted.accepted, true); assert.equal(accepted.ws.messages[0].type, "remote_agent");
  });
}

test("Remote LAN memory keeps undefined remoteHosts on its legacy loopback listener", async t => {
  const f = await memoryLanFixture(t, { legacy: true }); f.events.length = 0;
  await f.service.configureRemote({ enabled: true, endpoints: lanEndpoints, port: 29130, portCount: 2 }, f.authorization, active());
  assert.equal(f.options.remoteHosts, undefined);
  assert.deepEqual(f.events.filter(value => value.kind === "bind").map(value => value.host), ["127.0.0.1"]);
});
