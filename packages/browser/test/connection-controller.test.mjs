import test from "node:test";
import assert from "node:assert/strict";
import { createConnectionController } from "../browser-extension/connection-controller.js";
import { generateBrowserToken, connectionSettingsKey as key, connectionScopeKey as scopeKey } from "../browser-extension/connection-settings.js";
import { readAgentBootstrap } from "../browser-extension/bootstrap.js";

const url = "wss://a.example/nexum-browser/remote/v1";
function fixture({ local = {}, session = {}, autoReady = true, visualIsolationFailure = false, bootstrap, bootstrapError } = {}) {
  const log = [], messages = new Set(), connections = [];
  let trusted = false, cleanupFailure = false, failConfigWrite = false, cleanupBarrier, active = 0, maxActive = 0;
  const storage = Object.fromEntries([["local", local], ["session", session]].map(([area, values]) => [area, {
    async setAccessLevel(value) { assert.equal(value.accessLevel, "TRUSTED_CONTEXTS"); trusted = true; log.push("trusted"); },
    async get() { if (area === "local") assert.equal(trusted, true); return structuredClone(values); },
    async set(value) {
      if (area === "local") assert.equal(trusted, true);
      if (area === "local" && value[key] && failConfigWrite) throw Error("private-storage-detail");
      Object.assign(values, structuredClone(value));
    },
  }]));
  const chrome = { storage, runtime: { id: "extension", getURL: p => "chrome-extension://extension/" + p,
    onMessage: { addListener: fn => messages.add(fn), removeListener: fn => messages.delete(fn) } } };
  const controller = createConnectionController({ chrome, profile: "development", extensionVersion: "0.0.1", assetRevision: "a".repeat(64),
    loadBootstrap: async () => { if (bootstrapError) throw bootstrapError; return bootstrap; },
    createVisual() { return { restoreStaticPointers() {}, async start(value) {
      assert.equal(typeof value.browserSessionId, "string");
      assert.ok(Array.isArray(value.markers));
      log.push("restore-markers:" + value.browserSessionId);
    }, async dispose() {}, async isolatePointers() {
      log.push("isolate");
      if (visualIsolationFailure) throw Object.assign(Error("native visual isolation was not confirmed"), { code: "EXTENSION_OFFLINE" });
      return (session.nexumVisualMarkers ?? []).map(({ tabId, documentId, position }) => ({ tabId, documentId, position }));
    } }; },
    createRouter(_chrome, options) { return { start() {}, async recoverOwnedControls(rows) {
      await options.persistOwned([]); return rows.map(row => ({ lease: row, receipt: { closed: true, leaseId: row.leaseId } }));
    }, async dispose() {
      if (cleanupBarrier) await cleanupBarrier.promise;
      if (cleanupFailure) throw Object.assign(Error("native cleanup was not confirmed"), { code: "CDP_DISCONNECTED" });
      await options.persistOwned([]);
    } }; },
    createConnection(options) {
      let state = { phase: "offline", connected: false, connectionMode: options.connectionMode }, disposed = false;
      const entry = { options, seenReceipts: null, async start() {
        entry.seenReceipts = structuredClone(session.nexumClosedLeases ?? []);
        if (autoReady) await options.onReady({ agent: { id: "agent-a", profile: "development" } });
        active++; maxActive = Math.max(maxActive, active);
        state = { phase: autoReady ? "connected" : "connecting", connected: autoReady,
          connectionMode: options.connectionMode, agent: { id: "agent-a", profile: "development" } };
        log.push("start:" + options.connectionMode);
      }, state: () => state, publish() {}, async dispose() {
        if (disposed) return;
        await options.router.dispose();
        disposed = true; active--; state = { ...state, connected: false, phase: "offline" };
        log.push("dispose");
      } };
      connections.push(entry); return entry;
    } });
  return { controller, chrome, local, session, log, connections, maxActive: () => maxActive,
    visualIsolationFailure: value => { visualIsolationFailure = value; },
    cleanupFailure: value => { cleanupFailure = value; }, failConfigWrite: value => { failConfigWrite = value; },
    holdCleanup() { cleanupBarrier = Promise.withResolvers(); return cleanupBarrier; },
    async message(type, sender, extra = {}) {
      return new Promise(resolve => [...messages][0]({ type, ...extra }, sender, resolve));
    } };
}

test("default Local reads no secret before trusted storage and settings responses redact credentials", async () => {
  const f = fixture(); await f.controller.start();
  assert.equal(f.log[0], "trusted");
  assert.equal(f.connections[0].options.connectionMode, "local");
  assert.equal(f.connections[0].options.authentication, undefined);
  const result = await f.controller.request({ type: "nexum.connection.generate", remoteUrl: url });
  const raw = f.local[key].token;
  assert.match(raw, /^nxbt1\./);
  assert.ok(!JSON.stringify(result).includes(raw));
  assert.ok(!JSON.stringify(f.controller.state()).includes("verifier"));
  assert.deepEqual(Object.keys(result.registration), ["id", "verifier", "browserProfileId"]);
  assert.equal(f.connections.at(-1).options.authentication.token, raw);
  await f.controller.dispose();
});

test("scope switch waits for native cleanup and isolates old receipts and action metadata", async () => {
  const f = fixture(); await f.controller.start();
  const oldProfile = f.local.nexumBrowserProfileId, oldSession = f.session.nexumBrowserSessionId;
  f.session.nexumClosedLeases = [{ leaseId: "old-lease", runId: "old-run", closed: true }];
  f.session.nexumVisualMarkers = [{ tabId: 1, documentId: "native-doc", position: { x: 81, y: 93 }, runId: "old-run", operationId: "old-op" }];
  const barrier = f.holdCleanup();
  const switching = f.controller.request({ type: "nexum.connection.generate", remoteUrl: url });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.connections.length, 1);
  barrier.resolve(); await switching;
  assert.equal(f.local.nexumBrowserProfileId, oldProfile);
  assert.notEqual(f.session.nexumBrowserSessionId, oldSession);
  assert.deepEqual(f.connections[1].seenReceipts, []);
  assert.equal(f.session.nexumConnectionArchives[0].receipts[0].runId, "old-run");
  assert.deepEqual(f.session.nexumStaticPointerPositions, [{ tabId: 1, documentId: "native-doc", position: { x: 81, y: 93 } }]);
  assert.equal(f.maxActive(), 1);
  await f.controller.dispose();
});

test("cleanup failure blocks a new Agent and preserves owned journal without persisting a new credential", async () => {
  const f = fixture(); await f.controller.start();
  f.session.nexumOwnedControls = [{ leaseId: "held", tabId: 1 }]; f.cleanupFailure(true);
  await assert.rejects(f.controller.request({ type: "nexum.connection.generate", remoteUrl: url }), { code: "CDP_DISCONNECTED" });
  assert.equal(f.connections.length, 1); assert.equal(f.local[key], undefined);
  assert.equal(f.session.nexumOwnedControls[0].leaseId, "held");
  assert.equal(f.controller.state().connection.phase, "blocked");
  f.cleanupFailure(false); await f.controller.dispose();
});

test("same-scope Worker recovery preserves its Session while unattributed legacy receipts are never sent", async () => {
  const token = generateBrowserToken();
  const current = { mode: "remote", remoteUrl: url, token, revision: "known-scope" };
  const f = fixture({ local: { [key]: current, nexumBrowserProfileId: "physical-profile" },
    session: { [scopeKey]: { revision: current.revision, agentId: "agent-a" }, nexumBrowserSessionId: "same-session",
      nexumClosedLeases: [{ leaseId: "same-agent" }] } });
  await f.controller.start();
  assert.equal(f.session.nexumBrowserSessionId, "same-session");
  assert.deepEqual(f.connections[0].seenReceipts, [{ leaseId: "same-agent" }]);
  await f.controller.dispose();
  const legacy = fixture({ session: { nexumBrowserSessionId: "legacy-session", nexumClosedLeases: [{ leaseId: "unattributed" }] } });
  await legacy.controller.start();
  assert.deepEqual(legacy.connections[0].seenReceipts, []);
  assert.equal(legacy.session.nexumConnectionArchives[0].scope.revision, "legacy-unattributed");
  assert.equal(legacy.session.nexumConnectionArchives[0].receipts[0].leaseId, "unattributed");
  await legacy.controller.dispose();
});

test("matching settings revisions cannot attribute ownerless recovery receipts to the first responding Agent", async () => {
  const f = fixture({ local: { [key]: { mode: "local", revision: "saved-scope" } },
    session: { [scopeKey]: { revision: "saved-scope", mode: "local" }, nexumBrowserSessionId: "old-session",
      nexumClosedLeases: [{ leaseId: "owner-unknown", effect: "unknown" }] } });
  await f.controller.start();
  assert.deepEqual(f.connections[0].seenReceipts, []);
  assert.equal(f.session.nexumConnectionArchives[0].receipts[0].leaseId, "owner-unknown");
  assert.equal(f.session.nexumConnectionArchives[0].scope.agentId, undefined);
  assert.notEqual(f.session.nexumBrowserSessionId, "old-session");
  assert.equal(f.session[scopeKey].agentId, "agent-a");
  await f.controller.dispose();
});

test("discovery checks the existing Agent pin before allowing an authentication hello", async () => {
  const current = { mode: "remote", remoteUrl: url, token: generateBrowserToken(), portCount: 2, revision: "pinned-scope" };
  const f = fixture({ autoReady: false, local: { [key]: current },
    session: { [scopeKey]: { revision: current.revision, agentId: "agent-a" }, nexumBrowserSessionId: "same-session" } });
  await f.controller.start();
  const connection = f.connections[0];
  assert.equal(connection.options.portCount, 2);
  await assert.rejects(connection.options.onRemoteAgent({ agent: { id: "another-agent", profile: "development" } }), { code: "PROFILE_CONFLICT" });
  await connection.options.onRemoteAgent({ agent: { id: "agent-a", profile: "development" } });
  assert.equal(f.session[scopeKey].agentId, "agent-a");
  await assert.rejects(connection.options.onRemoteAgent({ agent: { id: "agent-a", profile: "development" } }, () => false), { code: "EXTENSION_OFFLINE" });
  await f.controller.dispose();
});

test("discovery waits for a disconnected socket's pending Agent pin before authorizing another Agent", async () => {
  const f = fixture({ autoReady: false }); await f.controller.start();
  const original = f.chrome.storage.session.set, barrier = Promise.withResolvers(); let writing = false, oldCurrent = true;
  f.chrome.storage.session.set = async value => {
    if (value[scopeKey]?.agentId === "agent-a") { writing = true; await barrier.promise; }
    await original(value);
  };
  const connection = f.connections[0];
  const oldReady = connection.options.onReady({ agent: { id: "agent-a", profile: "development" } }, () => oldCurrent);
  const rejectedOld = assert.rejects(oldReady, { code: "EXTENSION_OFFLINE" });
  while (!writing) await new Promise(resolve => setImmediate(resolve));
  oldCurrent = false;
  let settled = false;
  const greeting = connection.options.onRemoteAgent({ agent: { id: "agent-b", profile: "development" } });
  void greeting.finally(() => { settled = true; }).catch(() => {});
  const rejectedGreeting = assert.rejects(greeting, { code: "PROFILE_CONFLICT" });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false);
  barrier.resolve(); await rejectedOld; await rejectedGreeting;
  assert.equal(f.session[scopeKey].agentId, "agent-a");
  await f.controller.dispose();
});

test("changing a Remote port count rotates its scope while retaining the same address credential", async () => {
  const f = fixture(); await f.controller.start();
  await f.controller.request({ type: "nexum.connection.generate", remoteUrl: url, portCount: 2 });
  const token = f.local[key].token, oldSession = f.session.nexumBrowserSessionId;
  f.session.nexumClosedLeases = [{ leaseId: "old-port-scope", effect: "unknown" }];
  const state = await f.controller.request({ type: "nexum.connection.save", settings: { mode: "remote", remoteUrl: url, portCount: 3 } });
  assert.equal(state.settings.portCount, 3);
  assert.equal(f.local[key].token, token);
  assert.equal(f.connections.at(-1).options.portCount, 3);
  assert.equal(f.session[scopeKey].portCount, 3);
  assert.notEqual(f.session.nexumBrowserSessionId, oldSession);
  assert.deepEqual(f.connections.at(-1).seenReceipts, []);
  assert.equal(f.session.nexumConnectionArchives.at(-1).receipts[0].leaseId, "old-port-scope");
  await f.controller.dispose();
});

test("trusted Options messages alone may edit credentials or read explicit registration material", async () => {
  const f = fixture(); await f.controller.start();
  const options = { id: "extension", url: "chrome-extension://extension/options.html" };
  const popup = { id: "extension", url: "chrome-extension://extension/popup.html" };
  for (const sender of [{ ...options, tab: { id: 1, url: "https://page.example/" } }, { ...options, id: "other" },
    { ...options, url: options.url + "?spoof" }, { ...options, frameId: 1 }, { ...options, origin: "null" }, popup]) {
    const result = await f.message("nexum.connection.generate", sender, { remoteUrl: url });
    assert.equal(result.error.code, "FORBIDDEN");
  }
  const generated = await f.message("nexum.connection.generate", options, { remoteUrl: url });
  assert.equal(generated.ok, true);
  const status = await f.message("nexum.connection.get", popup);
  assert.equal(status.ok, true); assert.equal(status.value.settings.hasToken, true);
  assert.ok(!JSON.stringify(status).includes(f.local[key].token));
  assert.ok(!JSON.stringify(status).includes("verifier"));
  const tabOptions = await f.message("nexum.connection.registration", {
    ...options, origin: "chrome-extension://extension", frameId: 0, tab: { id: 4, url: options.url },
  });
  assert.equal(tabOptions.ok, true);
  assert.deepEqual(Object.keys(tabOptions.value), ["id", "verifier", "browserProfileId"]);
  await f.controller.dispose();
});

test("a failed durable settings write opens no new socket and preserves archived unknown evidence", async () => {
  const f = fixture(); await f.controller.start();
  f.session.nexumClosedLeases = [{ leaseId: "not-delivered", effect: "unknown" }];
  f.failConfigWrite(true);
  await assert.rejects(f.controller.request({ type: "nexum.connection.generate", remoteUrl: url }));
  assert.equal(f.connections.length, 1);
  assert.equal(f.session.nexumConnectionArchives[0].receipts[0].effect, "unknown");
  assert.equal(f.controller.state().connection.connected, false);
  assert.equal(f.controller.state().connection.lastFailure, "CONFIGURATION_FAILED");
  f.failConfigWrite(false); await f.controller.dispose();
});

test("two rapid saves serialize old cleanup and never leave two live connections", async () => {
  const f = fixture(); await f.controller.start();
  await Promise.all([f.controller.request({ type: "nexum.connection.generate", remoteUrl: url }),
    f.controller.request({ type: "nexum.connection.generate", remoteUrl: "wss://b.example/nexum-browser/remote/v1" })]);
  assert.equal(f.maxActive(), 1);
  assert.equal(f.local[key].remoteUrl, "wss://b.example/nexum-browser/remote/v1");
  await f.controller.dispose();
});

test("queued Ready ownership is rechecked inside the durable scope write", async () => {
  const f = fixture({ autoReady: false }); await f.controller.start();
  const original = f.chrome.storage.session.set, barrier = Promise.withResolvers(); let writing = false;
  f.chrome.storage.session.set = async value => {
    if (value[scopeKey]?.agentId === "agent-a") { writing = true; await barrier.promise; }
    await original(value);
  };
  const a = f.connections[0].options.onReady({ agent: { id: "agent-a", profile: "development" } });
  while (!writing) await new Promise(resolve => setImmediate(resolve));
  const b = f.connections[0].options.onReady({ agent: { id: "agent-b", profile: "development" } });
  const rejected = assert.rejects(b, { code: "PROFILE_CONFLICT" });
  barrier.resolve(); await a; await rejected;
  assert.equal(f.session[scopeKey].agentId, "agent-a");
  await f.controller.dispose();
});

test("a scope transition drains an old socket's pending owner write before installing the new scope", async () => {
  const f = fixture({ autoReady: false }); await f.controller.start();
  const original = f.chrome.storage.session.set, barrier = Promise.withResolvers(); let writing = false, current = true;
  f.chrome.storage.session.set = async value => {
    if (value[scopeKey]?.agentId === "agent-a") { writing = true; await barrier.promise; }
    await original(value);
  };
  const ready = f.connections[0].options.onReady({ agent: { id: "agent-a", profile: "development" } }, () => current);
  const rejected = assert.rejects(ready, { code: "EXTENSION_OFFLINE" });
  while (!writing) await new Promise(resolve => setImmediate(resolve));
  const changing = f.controller.request({ type: "nexum.connection.generate", remoteUrl: url });
  current = false; await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.connections.length, 1);
  barrier.resolve(); await rejected; await changing;
  await f.connections[1].options.onReady({ agent: { id: "agent-b", profile: "development" } });
  assert.equal(f.session[scopeKey].agentId, "agent-b");
  assert.equal(f.session[scopeKey].revision, f.local[key].revision);
  await f.controller.dispose();
});

test("invalid saved settings fail closed without silently selecting Local and may be explicitly replaced", async () => {
  const f = fixture({ local: { [key]: { mode: "unexpected", revision: "corrupt" } } });
  await f.controller.start();
  assert.equal(f.connections.length, 0);
  assert.equal(f.controller.state().settings.mode, "remote");
  assert.equal(f.controller.state().connection.phase, "blocked");
  await f.controller.request({ type: "nexum.connection.save", settings: { mode: "local" } });
  assert.equal(f.connections[0].options.connectionMode, "local");
  await f.controller.dispose();
});

test("Worker recovery isolates a mismatched visual scope even when its native journal is empty", async () => {
  const token = generateBrowserToken();
  const f = fixture({ local: { [key]: { mode: "remote", remoteUrl: url, token, revision: "new-scope" } },
    session: { [scopeKey]: { revision: "old-scope", agentId: "old-agent" }, nexumBrowserSessionId: "old-session",
      nexumOwnedControls: [], nexumVisualMarkers: [{ tabId: 4, documentId: "actual-doc", position: { x: 71, y: 82 }, runId: "old-run" }],
      nexumStaticPointerPositions: [] } });
  await f.controller.start();
  assert.ok(f.log.indexOf("isolate") < f.log.indexOf("start:remote"));
  assert.deepEqual(f.session.nexumStaticPointerPositions, [{ tabId: 4, documentId: "actual-doc", position: { x: 71, y: 82 } }]);
  assert.equal(f.session.nexumConnectionArchives[0].markers[0].runId, "old-run");
  assert.deepEqual(f.session.nexumVisualMarkers, []);
  await f.controller.dispose();
});

test("a blocked cold-start visual cleanup cannot be bypassed by saving a different Agent", async () => {
  const marker = { tabId: 4, documentId: "actual-doc", position: { x: 71, y: 82 }, runId: "old-run" };
  const f = fixture({ visualIsolationFailure: true,
    session: { [scopeKey]: { revision: "old-scope", agentId: "old-agent" }, nexumBrowserSessionId: "old-session",
      nexumOwnedControls: [], nexumVisualMarkers: [marker] } });
  await f.controller.start();
  assert.equal(f.controller.state().connection.lastFailure, "EXTENSION_OFFLINE");
  assert.equal(f.connections.length, 0);
  await assert.rejects(f.controller.request({ type: "nexum.connection.generate", remoteUrl: url }), { code: "EXTENSION_OFFLINE" });
  assert.equal(f.local[key], undefined);
  assert.equal(f.connections.length, 0);
  assert.deepEqual(f.session.nexumVisualMarkers, [marker]);
  assert.equal(f.session.nexumConnectionArchives, undefined);
  f.visualIsolationFailure(false);
  await f.controller.request({ type: "nexum.connection.generate", remoteUrl: url });
  assert.equal(f.connections.length, 1);
  assert.equal(f.connections[0].options.connectionMode, "remote");
  assert.equal(f.session.nexumConnectionArchives[0].markers[0].runId, "old-run");
  assert.deepEqual(f.session.nexumStaticPointerPositions, [{ tabId: 4, documentId: "actual-doc", position: { x: 71, y: 82 } }]);
  await f.controller.dispose();
});

test("an explicit save retries blocked recovery without requiring a replacement credential", async () => {
  const current = { mode: "remote", remoteUrl: url, token: generateBrowserToken(), revision: "current-scope" };
  const f = fixture({ local: { [key]: current }, visualIsolationFailure: true,
    session: { [scopeKey]: { revision: "old-scope" }, nexumBrowserSessionId: "old-session",
      nexumVisualMarkers: [{ tabId: 5, documentId: "native-doc", position: { x: 10, y: 20 } }] } });
  await f.controller.start();
  await assert.rejects(f.controller.request({ type: "nexum.connection.save", settings: { mode: "remote", remoteUrl: url } }),
    { code: "EXTENSION_OFFLINE" });
  assert.equal(f.connections.length, 0);
  assert.equal(f.local[key].token, current.token);
  f.visualIsolationFailure(false);
  const result = await f.controller.request({ type: "nexum.connection.save", settings: { mode: "remote", remoteUrl: url } });
  assert.equal(result.connection.connected, true);
  assert.equal(f.connections.length, 1);
  assert.equal(f.local[key].token, current.token);
  assert.notEqual(f.local[key].revision, current.revision);
  await f.controller.dispose();
});

test("clearing an active Remote credential remains unconfigured Remote without falling back to Local", async () => {
  const f = fixture(); await f.controller.start();
  await f.controller.request({ type: "nexum.connection.generate", remoteUrl: url });
  const count = f.connections.length;
  const result = await f.controller.request({ type: "nexum.connection.clear" });
  assert.equal(result.settings.mode, "remote");
  assert.equal(result.settings.hasToken, false);
  assert.equal(result.connection.connected, false);
  assert.equal(f.connections.length, count);
  await assert.rejects(f.controller.request({ type: "nexum.connection.registration" }), { code: "INVALID_ARGUMENT" });
  await f.controller.dispose();
});

test("malformed recovery state is retained and blocks startup rather than being silently dropped", async () => {
  const f = fixture({ session: { nexumClosedLeases: { leaseId: "unknown-old-receipt" } } });
  await f.controller.start();
  assert.equal(f.connections.length, 0);
  assert.equal(f.controller.state().connection.lastFailure, "PROFILE_CONFLICT");
  assert.deepEqual(f.session.nexumClosedLeases, { leaseId: "unknown-old-receipt" });
  await f.controller.dispose();
});

const privateBundle = async ({ id='agent-a', revision=1, endpoints=[url], portCount=2, token=generateBrowserToken(), revoked=false }={}) =>
  readAgentBootstrap({profile:'development',chrome:{runtime:{getURL:path=>'chrome-extension://fixture/'+path}},
    fetch:async()=>new Response(JSON.stringify({version:1,kind:'agent-installation',agent:{id,profile:'development'},
      credential:revoked?{id:token.split('.')[1]}:{id:token.split('.')[1],token},endpoints,portCount,revision,...(revoked?{revoked:true}:{})}))});

test('private installation boots Remote only and pins its Agent before authentication on every address',async()=>{
  const bootstrap=await privateBundle({endpoints:[url,'ws://10.0.0.2:29130/nexum-browser/remote/v1']});
  const f=fixture({bootstrap,autoReady:false});await f.controller.start();
  assert.equal(f.connections.length,1);const connection=f.connections[0];
  assert.equal(connection.options.connectionMode,'remote');assert.deepEqual(connection.options.remoteUrls,bootstrap.endpoints);
  await assert.rejects(connection.options.onRemoteAgent({agent:{id:'wrong-agent',profile:'development'}}),{code:'PROFILE_CONFLICT'});
  await assert.rejects(connection.options.onRemoteAgent({agent:{id:'agent-a',profile:'production'}}),{code:'PROFILE_CONFLICT'});
  await connection.options.onRemoteAgent({agent:bootstrap.agent});
  const endpoint='ws://10.0.0.2:29131/nexum-browser/remote/v1';
  await connection.options.onReady({agent:bootstrap.agent},()=>true,endpoint);
  assert.equal(f.local[key].lastEndpoint,endpoint);
  assert.ok(!JSON.stringify(f.controller.state()).includes(bootstrap.credential.token));
  assert.equal(f.controller.state().settings.automaticCredential,true);
  await f.controller.dispose();
});

test('same bundle Worker restart preserves edited addresses, Profile identity and Session',async()=>{
  const bootstrap=await privateBundle();const f=fixture({bootstrap});await f.controller.start();
  const profile=f.local.nexumBrowserProfileId;
  const edited=['ws://10.0.0.5:29130/nexum-browser/remote/v1','ws://10.0.0.6:29130/nexum-browser/remote/v1'];
  await f.controller.request({type:'nexum.connection.save',settings:{mode:'remote',remoteUrls:edited,portCount:3}});
  const sessionId=f.session.nexumBrowserSessionId;await f.controller.dispose();
  const restored=fixture({bootstrap,local:f.local,session:f.session});await restored.controller.start();
  assert.deepEqual(restored.connections[0].options.remoteUrls,edited);assert.equal(restored.local[key].token,bootstrap.credential.token);
  assert.equal(restored.local.nexumBrowserProfileId,profile);assert.equal(restored.session.nexumBrowserSessionId,sessionId);
  await restored.controller.dispose();
});

test('a new installation Agent cleans and archives the old scope without replacing Profile or static positions',async()=>{
  const a=await privateBundle();const f=fixture({bootstrap:a});await f.controller.start();await f.controller.dispose();
  const profile=f.local.nexumBrowserProfileId;
  f.session.nexumOwnedControls=[{leaseId:'old-lease',runId:'old-run'}];
  f.session.nexumClosedLeases=[{leaseId:'old-receipt',effect:'unknown'}];
  f.session.nexumVisualMarkers=[{tabId:7,documentId:'native-doc',position:{x:42,y:65}}];
  const b=await privateBundle({id:'agent-b'});const restored=fixture({bootstrap:b,local:f.local,session:f.session,autoReady:false});await restored.controller.start();
  assert.equal(restored.session[scopeKey].agentId,'agent-b');assert.equal(restored.local.nexumBrowserProfileId,profile);
  assert.deepEqual(restored.session.nexumStaticPointerPositions,[{tabId:7,documentId:'native-doc',position:{x:42,y:65}}]);
  assert.ok(restored.session.nexumConnectionArchives.some(entry=>entry.receipts.some(receipt=>receipt.effect==='unknown')));
  assert.deepEqual(restored.connections[0].seenReceipts,[]);
  await assert.rejects(restored.connections[0].options.onRemoteAgent({agent:a.agent}),{code:'PROFILE_CONFLICT'});
  await restored.connections[0].options.onRemoteAgent({agent:b.agent});await restored.controller.dispose();
});

test('revoked or unreadable private installation blocks all connection modes and never generates a credential',async()=>{
  const bootstrap=await privateBundle({revoked:true});const f=fixture({bootstrap});await f.controller.start();
  assert.equal(f.connections.length,0);assert.equal(f.controller.state().connection.lastFailure,'CREDENTIAL_REVOKED');
  assert.equal(f.local[key].token,undefined);
  await assert.rejects(f.controller.request({type:'nexum.connection.generate',remoteUrls:[url]}),{code:'INVALID_ARGUMENT'});
  await f.controller.request({type:'nexum.connection.save',settings:{mode:'local'}});
  assert.equal(f.connections.length,0);assert.equal(f.controller.state().connection.lastFailure,'CREDENTIAL_REVOKED');await f.controller.dispose();
  const unreadable=fixture({bootstrapError:Object.assign(Error('not exported'),{code:'CONFIGURATION_FAILED'})});await unreadable.controller.start();
  assert.equal(unreadable.connections.length,0);assert.equal(unreadable.controller.state().connection.phase,'blocked');await unreadable.controller.dispose();
});

test('new private bootstrap cannot cross unconfirmed native cleanup or overwrite its saved credential',async()=>{
  const a=await privateBundle();const f=fixture({bootstrap:a});await f.controller.start();await f.controller.dispose();
  f.session.nexumVisualMarkers=[{tabId:8,documentId:'doc',position:{x:5,y:9}}];
  const original=structuredClone(f.local[key]);const b=await privateBundle({id:'agent-b'});
  const restored=fixture({bootstrap:b,local:f.local,session:f.session,autoReady:false,visualIsolationFailure:true});await restored.controller.start();
  assert.equal(restored.connections.length,0);assert.equal(restored.controller.state().connection.phase,'blocked');
  assert.deepEqual(restored.local[key],original);assert.equal(restored.session[scopeKey].agentId,'agent-a');await restored.controller.dispose();
});

test('ordinary Options mutations cannot bypass a bootstrap IO failure or corrupted private saved settings',async()=>{
  for(const options of [
    {bootstrapError:Object.assign(Error('private unreadable bootstrap'),{code:'CONFIGURATION_FAILED'})},
    {bootstrap:await privateBundle(),local:{[key]:{mode:'remote',revision:'bad',remoteUrl:url,token:'invalid'}}},
  ]){
    const f=fixture(options);await f.controller.start();const original=structuredClone(f.local);
    assert.equal(f.connections.length,0);assert.equal(f.controller.state().connection.phase,'blocked');
    for(const message of [
      {type:'nexum.connection.save',settings:{mode:'local'}},
      {type:'nexum.connection.generate',remoteUrls:[url]},
      {type:'nexum.connection.clear'},
      {type:'nexum.connection.registration'},
    ])await assert.rejects(f.controller.request(message));
    assert.equal(f.connections.length,0);assert.deepEqual(f.local,original);await f.controller.dispose();
  }
});

test('no-LAN installation stays blocked Remote without deleting its saved credential and recovers on the next valid Worker',async()=>{
  const bootstrap=await privateBundle();const f=fixture({bootstrap});await f.controller.start();await f.controller.dispose();
  const original=structuredClone(f.local[key]);
  const unavailable={version:1,kind:'agent-installation-unavailable',agent:bootstrap.agent,revision:bootstrap.revision,code:'INSTALLATION_ADDRESS_UNAVAILABLE'};
  const offline=fixture({bootstrap:unavailable,local:f.local,session:f.session});await offline.controller.start();
  assert.equal(offline.connections.length,0);assert.deepEqual(offline.local[key],original);
  const state=offline.controller.state();assert.equal(state.settings.mode,'remote');assert.equal(state.settings.automaticCredential,true);
  assert.equal(state.connection.connectionMode,'remote');assert.equal(state.connection.phase,'blocked');assert.equal(state.connection.lastFailure,'INSTALLATION_ADDRESS_UNAVAILABLE');
  await assert.rejects(offline.controller.request({type:'nexum.connection.save',settings:{mode:'local'}}),{code:'INSTALLATION_ADDRESS_UNAVAILABLE'});
  await assert.rejects(offline.controller.request({type:'nexum.connection.generate',remoteUrls:[url]}),{code:'INSTALLATION_ADDRESS_UNAVAILABLE'});
  await offline.controller.dispose();
  const restored=fixture({bootstrap,local:f.local,session:f.session});await restored.controller.start();
  assert.equal(restored.connections[0].options.authentication.token,original.token);await restored.controller.dispose();
});

test('storage failures before bootstrap validation cannot be repaired into an unbound connection',async()=>{
  for(const method of ['get','setAccessLevel']){
    const f=fixture();const original=f.chrome.storage.local[method];let first=true;
    f.chrome.storage.local[method]=async(...args)=>{if(first){first=false;throw Error('initial storage unavailable');}return original(...args);};
    await f.controller.start();assert.equal(f.connections.length,0);assert.equal(f.controller.state().connection.phase,'blocked');
    await assert.rejects(f.controller.request({type:'nexum.connection.save',settings:{mode:'local'}}),{code:'CONFIGURATION_FAILED'});
    await assert.rejects(f.controller.request({type:'nexum.connection.generate',remoteUrls:[url]}),{code:'CONFIGURATION_FAILED'});
    assert.equal(f.connections.length,0);await f.controller.dispose();
  }
});

test('manual address and port overrides survive coincident future defaults until explicit restore',async()=>{
  const token=generateBrowserToken();const a=await privateBundle({token});const f=fixture({bootstrap:a});await f.controller.start();
  const b=['ws://10.0.0.9:29130/nexum-browser/remote/v1'];
  await f.controller.request({type:'nexum.connection.save',settings:{mode:'remote',remoteUrls:b,portCount:3}});
  assert.equal(f.local[key].addressOverride,true);await f.controller.dispose();
  const rev2=await privateBundle({token,revision:2,endpoints:b,portCount:3});
  const f2=fixture({bootstrap:rev2,local:f.local,session:f.session});await f2.controller.start();
  assert.equal(f2.local[key].addressOverride,true);await f2.controller.dispose();
  const c=['ws://10.0.0.10:29130/nexum-browser/remote/v1'];
  const rev3=await privateBundle({token,revision:3,endpoints:c,portCount:4});
  const f3=fixture({bootstrap:rev3,local:f.local,session:f.session});await f3.controller.start();
  assert.deepEqual(f3.local[key].remoteUrls,b);assert.equal(f3.local[key].portCount,3);assert.equal(f3.local[key].token,token);
  await f3.controller.request({type:'nexum.connection.defaults'});
  assert.deepEqual(f3.local[key].remoteUrls,[...c,"ws://127.0.0.1:29130/nexum-browser/remote/v1"]);assert.equal(f3.local[key].portCount,4);assert.equal(f3.local[key].addressOverride,false);
  assert.equal(f3.local[key].token,token);await f3.controller.dispose();
});
