import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNetServer, connect as connectNet } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "ws";
import { extensionId } from "../browser-extension/build.mjs";
import { nativeConfig, nativeFixture, select } from "./helpers/native.mjs";

const remotePath = "/nexum-browser/remote/v1";
const clientCode = `const {createBrowserClient}=await import('@nexum-hub/browser');const client=createBrowserClient(browser);`;
const pageHtml = `<!doctype html><title>Remote native control</title>
<style>input,textarea,button{display:block;margin:24px;width:260px;min-height:32px}</style>
<h1>Remote native control</h1><input id="first" aria-label="First field"><textarea id="second" aria-label="Second field"></textarea>
<button id="save" onclick="document.querySelector('#result').textContent='Saved'">Save once</button><output id="result">Ready</output>
<button id="effect" onclick="window.effects++;fetch('/remote-effect');document.querySelector('#result').textContent='Effect confirmed on page'">Single effect</button>
<script>window.effects=0;window.inputFacts=[];window.mouseFacts=[];
for(const type of ['input','keydown','keyup'])document.addEventListener(type,event=>inputFacts.push({type,target:event.target.id,trusted:event.isTrusted}),true);
for(const type of ['mousemove','mousedown','mouseup','click'])document.addEventListener(type,event=>mouseFacts.push({type,target:event.target.id,trusted:event.isTrusted}),true);</script>`;

async function until(check, message, timeout = 20000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await delay(50);
  }
  assert.fail(message);
}

async function bounded(work, timeout, message) {
  let timer;
  try {
    return await Promise.race([Promise.resolve().then(work), new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error(message)), timeout);
    })]);
  } finally { clearTimeout(timer); }
}

// Destroy is an intent. Only the real close event (or an already closed
// endpoint) confirms that an owned TCP/Inspector connection has finished.
async function closeConnection(socket) {
  if (socket.closed === true || socket.readyState === WebSocket.CLOSED) return { closed: true };
  let onClose;
  const closed = new Promise(resolve => { onClose = resolve; socket.once("close", onClose); });
  try {
    if (typeof socket.terminate === "function") socket.terminate();
    else socket.destroy();
    await bounded(() => closed, 2000, "Owned connection did not emit close.");
    return { closed: true };
  } finally { socket.removeListener("close", onClose); }
}

// Reserve a real contiguous range. Accepted sockets belong to this fixture;
// cleanup destroys them before server.close, including deliberate blocked ports.
async function reserveRange(t, count) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const servers = [], sockets = new Map(), closing = new Set(), closingServers = new Map();
    const open = async port => {
      const server = createNetServer(socket => {
        sockets.set(socket, server); socket.on("close", () => sockets.delete(socket));
        if (closing.has(server)) socket.destroy();
      });
      server.on("error", () => {});
      await new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", resolve); });
      return server;
    };
    try {
      servers.push(await open(0));
      const start = servers[0].address().port;
      if (start + count - 1 > 65535) throw Error("The ephemeral range exceeds the port limit.");
      for (let index = 1; index < count; index++) servers.push(await open(start + index));
      const close = async index => {
        const server = servers[index];
        if (!server) return;
        if (closingServers.has(server)) return closingServers.get(server);
        closing.add(server);
        const finished = (async () => {
          const closed = new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
          // Stop accepting first, then close both accepted and half-open peers.
          await Promise.all([bounded(() => closed, 2000, "Owned port server did not confirm close."),
            ...[...sockets].filter(([, owner]) => owner === server).map(([socket]) => closeConnection(socket))]);
          return { closed: true };
        })();
        closingServers.set(server, finished);
        return finished;
      };
      t.after(async () => {
        const facts = await Promise.all(servers.map((_server, index) => close(index)));
        assert.equal(sockets.size, 0, "Owned accepted sockets must actually close.");
        return { servers: facts.length, closed: true, sockets: sockets.size };
      });
      return { start, count, servers, release: close,
        async block(index) {
          assert.ok(!servers[index]?.listening);
          servers[index] = await open(start + index);
          servers[index].on("connection", socket => socket.destroy());
        } };
    } catch (error) {
      const cleanup = await Promise.allSettled([
        ...[...sockets.keys()].map(closeConnection),
        ...servers.filter(server => server.listening).map(server => bounded(() => new Promise(resolve => server.close(resolve)), 2000, "Failed reservation did not close.")),
      ]);
      const failures = cleanup.filter(item => item.status === "rejected");
      if (failures.length) throw new AggregateError(failures.map(item => item.reason), "Failed port reservation retained unconfirmed resources.");
      if (error.code !== "EADDRINUSE" && !error.message.includes("port limit")) throw error;
    }
  }
  assert.fail("BLOCKED: no isolated contiguous native test port range could be reserved.");
}

// Only this test process forwards the configured public range to the fixture
// Agent's internal range. It preserves all HTTP/WS bytes and never parses or
// retains authentication, greeting, action or result frames.
function proxyRange(t, external, internalStart) {
  let held = false, closing = false, closedTunnels = 0;
  const tunnels = new Set(), attempts = [];
  const resume = pair => {
    if (!pair.connected || pair.forwarding || pair.client.destroyed || pair.upstream.destroyed) return;
    pair.forwarding = true; pair.client.pipe(pair.upstream); pair.client.resume();
  };
  external.servers.forEach((server, offset) => server.on("connection", client => {
    if (closing) { client.destroy(); return; }
    if (attempts.length < 200) attempts.push(offset);
    const upstream = connectNet({ host: "127.0.0.1", port: internalStart + offset });
    const pair = { client, upstream, connected: false, forwarding: false };
    tunnels.add(pair);
    const close = () => { client.destroy(); upstream.destroy(); };
    const closed = () => {
      if (client.closed && upstream.closed && tunnels.delete(pair)) closedTunnels++;
    };
    client.on("error", close); upstream.on("error", close);
    client.on("close", () => { close(); closed(); }); upstream.on("close", () => { close(); closed(); });
    upstream.once("connect", () => {
      pair.connected = true;
      upstream.pipe(client);
      if (!held) resume(pair);
      else client.pause();
    });
  }));
  const disconnect = async () => {
    held = false;
    await Promise.all([...tunnels].flatMap(({ client, upstream }) => [closeConnection(client), closeConnection(upstream)]));
  };
  t.after(async () => {
    closing = true;
    await disconnect();
    assert.equal(tunnels.size, 0, "Both ends of every owned tunnel must actually close.");
    return { closed: true, tunnels: tunnels.size, closedTunnels };
  });
  return { attempts,
    holdBrowserReplies() { held = true; for (const pair of tunnels) { pair.forwarding = false; pair.client.unpipe(pair.upstream); pair.client.pause(); } },
    releaseBrowserReplies() {
      if (!held) return;
      held = false;
      for (const pair of tunnels) resume(pair);
    },
    disconnect,
  };
}

async function cdp(t, endpoint) {
  const socket = new WebSocket(endpoint), pending = new Map(), listeners = new Set();
  t.after(() => closeConnection(socket));
  let serial = 0;
  socket.on("error", () => {});
  socket.on("message", raw => {
    const message = JSON.parse(raw), item = pending.get(message.id);
    if (item) { pending.delete(message.id); clearTimeout(item.timer); message.error ? item.reject(Error(message.error.message)) : item.resolve(message.result); }
    // WS frame-sent/received payloads are never retained or returned.
    else if (message.method === "Network.webSocketCreated")
      for (const listener of listeners) listener(message);
  });
  socket.on("close", () => { for (const item of pending.values()) { clearTimeout(item.timer); item.reject(Error("Owned Chrome Inspector closed.")); } pending.clear(); });
  await once(socket, "open", { signal: AbortSignal.timeout(5000) });
  const call = (method, params = {}, timeout = 15000) => new Promise((resolve, reject) => {
    const id = ++serial, timer = setTimeout(() => { pending.delete(id); reject(Error(`Owned Chrome ${method} timed out.`)); }, timeout);
    pending.set(id, { resolve, reject, timer });
    socket.send(JSON.stringify({ id, method, params }));
  });
  return { call, listen: listener => listeners.add(listener),
    async evaluate(expression, timeout = 15000) {
      const result = await call("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, timeout);
      assert.equal(result.exceptionDetails, undefined, "The owned Options/fixture evaluation must succeed.");
      return result.result.value;
    } };
}

async function ownedInspector(t, { stderr, extension }) {
  const port = await until(() => stderr().match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/)?.[1], "BLOCKED: owned Chrome Inspector is unavailable.");
  const list = async () => (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(3000) })).json();
  const version = await (await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(3000) })).json();
  const id = extensionId(JSON.parse(readFileSync(path.join(extension, "manifest.json"), "utf8")).key);
  const optionsUrl = `chrome-extension://${id}/options.html`, workerUrl = `chrome-extension://${id}/worker.js`;
  const browser = await cdp(t, version.webSocketDebuggerUrl);
  const { targetId } = await browser.call("Target.createTarget", { url: optionsUrl, background: false });
  const target = await until(async () => (await list()).find(item => item.id === targetId && item.url === optionsUrl), "BLOCKED: actual extension Options target was not created.");
  const options = await cdp(t, target.webSocketDebuggerUrl);
  await until(() => options.evaluate(`location.href===${JSON.stringify(optionsUrl)}&&document.readyState==='complete'`), "BLOCKED: actual Options document did not load.");
  await browser.call("Target.activateTarget", { targetId });
  await until(() => options.evaluate("document.hasFocus()&&document.visibilityState==='visible'"), "BLOCKED: owned Options input needs an observed foreground document.");
  const workerTarget = await until(async () => (await list()).find(item => item.type === "service_worker" && item.url === workerUrl), "BLOCKED: exact fixture Worker is unavailable.");
  const worker = await cdp(t, workerTarget.webSocketDebuggerUrl), candidateUrls = [];
  worker.listen(({ method, params }) => {
    if (method === "Network.webSocketCreated" && candidateUrls.length < 100) candidateUrls.push(params.url);
  });
  await worker.call("Network.enable");
  const clickUi = async id => {
    await options.evaluate(`(()=>{const e=document.getElementById(${JSON.stringify(id)});if(!e||e.disabled)throw Error('Options control unavailable');e.scrollIntoView({behavior:'instant',block:'center'});return true;})()`);
    const point = await until(() => options.evaluate(`(()=>{const e=document.getElementById(${JSON.stringify(id)}),r=e.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2,hit=document.elementFromPoint(x,y);return !e.disabled&&x>=0&&y>=0&&x<innerWidth&&y<innerHeight&&hit&&(hit===e||e.contains(hit))?{x,y}:null;})()`), "BLOCKED: the owned Options button did not become hittable.");
    await options.call("Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
    await options.call("Input.dispatchMouseEvent", { type: "mousePressed", ...point, button: "left", clickCount: 1 });
    await options.call("Input.dispatchMouseEvent", { type: "mouseReleased", ...point, button: "left", clickCount: 1 });
  };
  return { version: version.Browser, candidateUrls, browser, options, optionsUrl,
    async generateWithUi(address, portCount) {
      await until(() => options.evaluate("!document.querySelector('#save-settings').disabled"), "The real Options form did not become ready.");
      await options.evaluate("(()=>{globalThis.__nexumRemoteUiFacts=[];for(const type of ['click','input'])document.addEventListener(type,event=>{if(['mode-remote','remote-url','remote-port-count','generate-credential'].includes(event.target.id)&&__nexumRemoteUiFacts.length<20)__nexumRemoteUiFacts.push({type,target:event.target.id,trusted:event.isTrusted});},true);return true;})()");
      await clickUi("mode-remote");
      for (const [id, value] of [["remote-url", address], ["remote-port-count", String(portCount)]]) {
        await options.evaluate(`(()=>{document.getElementById(${JSON.stringify(id)}).focus();return true;})()`);
        await options.call("Input.dispatchKeyEvent", { type: "keyDown", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: process.platform === "darwin" ? 4 : 2, commands: ["SelectAll"] });
        await options.call("Input.dispatchKeyEvent", { type: "keyUp", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: 0 });
        await options.call("Input.insertText", { text: value });
      }
      assert.equal(await options.evaluate("document.querySelector('#remote-token').value.length===0"), true, "The test must never type or read a raw Token.");
      if (!await options.evaluate("document.querySelector('#advanced-credentials').open"))
        await clickUi("advanced-credentials");
      await clickUi("generate-credential");
      // The button is clicked exactly once. Lost/failed acknowledgment ends
      // this check; credential generation is never replayed by the harness.
      let text;
      try {
        text = await until(() => options.evaluate("document.querySelector('#registration-panel').hidden?'':document.querySelector('#registration-material').value"), "The real Options Generate action did not display its nonsecret registration.");
      } catch (error) {
        const facts = await options.evaluate("(()=>({feedback:document.querySelector('#options-feedback').textContent,remote:document.querySelector('#mode-remote').checked,address:document.querySelector('#remote-url').value,portCount:document.querySelector('#remote-port-count').value,generateDisabled:document.querySelector('#generate-credential').disabled,registrationHidden:document.querySelector('#registration-panel').hidden,tokenBlank:document.querySelector('#remote-token').value.length===0,focused:document.hasFocus(),visibility:document.visibilityState,events:globalThis.__nexumRemoteUiFacts??[]}))()");
        error.message += " Safe owned form state: " + JSON.stringify(facts);
        throw error;
      }
      assert.equal(text.includes("nxbt1."), false, "Options registration must contain no raw Token.");
      const registration = JSON.parse(text);
      assert.deepEqual(Object.keys(registration).sort(), ["browserProfileId", "id", "verifier"]);
      return registration;
    },
    async connectedUi(expectedEndpoint) {
      return until(() => options.evaluate(`(()=>{const state=document.querySelector('#connection-status').dataset.state,endpoint=document.querySelector('#connection-endpoint').textContent;return state==='connected'&&endpoint===${JSON.stringify(expectedEndpoint)}?{state,endpoint,mode:document.querySelector('#connection-mode').textContent,range:document.querySelector('#remote-range-summary').textContent,tokenBlank:document.querySelector('#remote-token').value.length===0,events:globalThis.__nexumRemoteUiFacts??[]}:null;})()`), "The real Options UI did not display the authenticated actual port.");
    },
    async captureUi() {
      assert.equal(await options.evaluate("document.querySelector('#remote-token').value.length===0"), true, "No Token may be present in the captured UI.");
      await options.evaluate("window.scrollTo(0,0);true");
      const screenshot = await options.call("Page.captureScreenshot", { format: "png", fromSurface: true });
      return Buffer.from(screenshot.data, "base64");
    },
    async cleanupCounts() {
      return options.evaluate("chrome.storage.session.get('nexumOwnedControls').then(s=>{const rows=s.nexumOwnedControls??[];return {owned:rows.length,keys:rows.reduce((n,r)=>n+(r.keys?.length??0),0),buttons:rows.reduce((n,r)=>n+(r.buttons?.length??0),0),streams:rows.reduce((n,r)=>n+(r.streams?.length??0),0)};})");
    },
    async request(type, payload = {}) {
      const response = await options.evaluate(`(async()=>{if(location.href!==${JSON.stringify(optionsUrl)})throw Error('Unexpected Options origin');return await chrome.runtime.sendMessage(${JSON.stringify({ ...payload, type })});})()`);
      assert.equal(response?.ok, true, `The actual Options request ${type} was not acknowledged: ${response?.error?.code ?? "no reply"}. No mutation was replayed.`);
      assert.equal(JSON.stringify(response).includes("nxbt1."), false, "Options must never return a raw Browser Access Token.");
      return response.value;
    },
    async page(url) {
      const target = await until(async () => (await list()).find(item => item.type === "page" && item.url === url), "The exact owned fixture page is unavailable.");
      return cdp(t, target.webSocketDebuggerUrl);
    } };
}

async function secondProfile(t, f) {
  // node:test after hooks run in registration order. This profile therefore
  // owns a separate root and extension copy; the primary fixture may close
  // and delete its work before our child-close hook runs.
  const root = mkdtempSync(path.join(tmpdir(), "nexum-native-remote-profile-b-")), home = path.join(root, "home"), userData = path.join(root, "chrome");
  let child, closed;
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      try { await bounded(() => closed, 4000, "Owned Profile B did not close after SIGTERM."); } catch { /* Escalate only this owned process below. */ }
      if (child.exitCode === null && child.signalCode === null) process.kill(-child.pid, "SIGKILL");
    }
    if (closed) await bounded(() => closed, 2000, "Owned Profile B did not confirm process close.");
    rmSync(root, { recursive: true, force: true });
    return { processClosed: true, rootRemoved: true };
  });
  mkdirSync(home, { recursive: true }); mkdirSync(userData);
  const extension = path.join(root, "extension"), base = new URL("profile-b", f.base).href;
  cpSync(f.extension, extension, { recursive: true });
  let stderr = "";
  child = spawn(nativeConfig.binary, [`--user-data-dir=${userData}`, `--load-extension=${extension}`, `--disable-extensions-except=${extension}`,
    ...(nativeConfig.headful ? [] : ["--headless=new"]), "--no-first-run", "--no-default-browser-check", "--disable-background-networking", "--disable-component-update", "--disable-default-apps", "--disable-sync", "--use-mock-keychain", "--password-store=basic", "--remote-debugging-port=0", "--remote-debugging-address=127.0.0.1", base],
  { detached: true, stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, HOME: home, USERPROFILE: home, XDG_DATA_HOME: path.join(home, ".local", "share") } });
  child.stderr.on("data", value => { stderr = (stderr + value.toString()).slice(-32768); });
  child.on("error", () => {});
  closed = new Promise(resolve => child.once("close", resolve));
  return { base, inspector: await ownedInspector(t, { stderr: () => stderr, extension }) };
}

test("native Remote IP port discovery, settings and revocation preserve actual browser control", { timeout: 240000 }, async t => {
  const cleanups = [];
  let closePromise;
  const owned = { after(cleanup) { cleanups.push(cleanup); } };
  const closeOwned = () => closePromise ??= (async () => {
    const facts = [], unconfirmed = [];
    await Promise.all([...cleanups].reverse().map(async (cleanup, index) => {
      try { facts.push({ resource: index, ...await bounded(cleanup, 6500, "Owned Remote cleanup exceeded its deadline.") }); }
      catch (error) { unconfirmed.push({ resource: index, error: String(error.message) }); }
    }));
    const report = { facts, unconfirmed };
    if (nativeConfig.coverageDir) {
      try { writeFileSync(path.join(nativeConfig.coverageDir, "remote-fixture-owned-close.json"), JSON.stringify(report, null, 2) + "\n", { mode: 0o600, flag: "wx" }); }
      catch (error) {
        unconfirmed.push({ resource: "close-evidence", error: String(error.code ?? error.name) });
        t.diagnostic("Owned Remote close evidence could not be persisted; cleanup remains unconfirmed.");
      }
    }
    return report;
  })();
  // Registered before nativeFixture: held proxy bytes and Inspector clients
  // must close before the shared fixture starts its Agent/resource afterhook.
  t.after(async () => { assert.deepEqual((await closeOwned()).unconfirmed, []); });
  let observedEffects = 0, armedResponse;
  const f = await nativeFixture(t, { html: pageHtml, publicBootstrap: true,
    handleRequest(request, response) {
      if (request.url === "/remote-arm") { armedResponse = response; return true; }
      if (request.url !== "/remote-effect") return false;
      observedEffects++; response.writeHead(204); response.end(); return true;
    } });
  const extension = f.extension;
  try {
  let inspector = await ownedInspector(owned, { stderr: f.stderr, extension });
  const candidateHistory = [inspector.candidateUrls];
  const protectedOptions = (await f.run(select + `if(await tab.evaluate('true')!==true)throw Error('Ordinary fixture evaluation did not succeed');const ownOptionsItem=(await selected.tabs.list()).find(candidate=>candidate.url===context.input.optionsUrl);if(!ownOptionsItem)throw Error('Own Options tab missing');try{const target=await selected.tabs.get(ownOptionsItem.id);await target.evaluate('true');return {exposed:true};}catch(error){return {code:error.code};}`, { base: f.base, optionsUrl: inspector.optionsUrl })).result.data;
  assert.notEqual(protectedOptions.exposed, true, "Public Browser control must not evaluate the extension's own trusted Options context.");
  assert.equal(protectedOptions.code, "CAPABILITY_NOT_ALLOWED", "The own-extension rejection must be a deliberate authority failure, not a connection problem.");
  const initial = (await f.run(clientCode + "return await client.remote.configure({enabled:false});")).result.data;
  assert.deepEqual(initial.agent, { id: "browser-agent", profile: "development" });
  assert.equal(initial.enabled, false); assert.equal(initial.listening, false);
  const internal = await reserveRange(owned, 3), external = await reserveRange(owned, 3);
  internal.servers[0].on("connection", socket => socket.destroy());
  await internal.release(1); await internal.release(2);
  const transport = proxyRange(owned, external, internal.start);
  const publicUrl = `ws://127.0.0.1:${external.start}${remotePath}`;
  const activeUrl = offset => `ws://127.0.0.1:${external.start + offset}${remotePath}`;
  const configure = async () => {
    const result = await f.run(clientCode + "return await client.remote.configure({enabled:true,publicUrl:context.input.url,port:context.input.port,portCount:context.input.count});", { url: publicUrl, port: internal.start, count: internal.count });
    const status = result.result.data;
    assert.equal(status.listening, true); assert.equal(status.publicUrl, publicUrl);
    assert.equal(status.portStart, internal.start); assert.equal(status.portEnd, internal.start + 2);
    assert.equal(status.portCount, 3); assert.equal(status.publicPortEnd, external.start + 2);
    return status;
  };
  const register = async (registration, environmentId) => {
    assert.deepEqual(Object.keys(registration).sort(), ["browserProfileId", "id", "verifier"]);
    const result = await f.run(clientCode + "return await client.remote.credentials.register({...context.input.registration,externalEnvironmentId:context.input.environmentId});", { registration, environmentId });
    assert.equal(result.result.data.id, registration.id);
    assert.equal(result.result.data.externalEnvironmentId, environmentId);
    assert.equal(result.result.data.verifier, undefined);
    return result.result.data;
  };
  const peers = async () => (await f.run(clientCode + "return await client.browsers.list();")).result.data;
  const remotePeer = id => until(async () => (await peers()).find(peer => peer.metadata?.connectionMode === "remote" && peer.metadata?.credentialId === id), "The actual Chrome did not authenticate over the configured Remote IP port range.");

  const firstStatus = await configure();
  assert.equal(firstStatus.port, internal.start + 1, "A real occupied start port must move the listener to the next candidate.");
  assert.equal(firstStatus.activeUrl, activeUrl(1));
  // The UI receives only the configured base and count. It cannot use the
  // observed active port as a shortcut around genuine remote discovery.
  const registration = await inspector.generateWithUi(`127.0.0.1:${external.start}`, 3);
  await register(registration, "native-profile-a");
  const firstPeer = await remotePeer(registration.id);
  assert.deepEqual({ agentId: firstPeer.metadata.agentId, profile: firstPeer.metadata.agentProfile, environment: firstPeer.metadata.externalEnvironmentId },
    { agentId: "browser-agent", profile: "development", environment: "native-profile-a" });
  const state = await until(async () => { const value=await inspector.request("nexum.connection.get"); return value.connection.connected ? value : null; }, "Options did not confirm the actual authenticated connection.");
  assert.equal(state.settings.mode, "remote"); assert.equal(state.settings.hasToken, true);
  assert.equal(state.settings.remoteUrl, publicUrl); assert.equal(state.settings.portCount, 3);
  assert.equal(state.connection.endpoint, activeUrl(1));
  assert.ok(transport.attempts.includes(0) && transport.attempts.includes(1), "Chrome must try the occupied base and then discover the live offset.");
  const allowedCandidates = Array.from({ length: 3 }, (_, offset) => activeUrl(offset));
  assert.ok(inspector.candidateUrls.includes(activeUrl(0)) && inspector.candidateUrls.includes(activeUrl(1)), "Actual Chrome Network discovery must include both configured candidates.");
  assert.equal(inspector.candidateUrls.every(url => allowedCandidates.includes(url)), true, "Remote discovery must stay within its explicit IP port range.");
  assert.equal(state.connection.connected, true);
  assert.deepEqual(state.connection.agent, initial.agent);
  const ui = await inspector.connectedUi(activeUrl(1));
  assert.equal(ui.mode, "Remote Agent"); assert.equal(ui.tokenBlank, true);
  assert.ok(ui.range.includes(String(external.start)) && ui.range.includes(String(external.start + 2)));
  for (const [type, target] of [["click", "mode-remote"], ["input", "remote-url"], ["input", "remote-port-count"], ["click", "generate-credential"]])
    assert.ok(ui.events.some(event => event.type === type && event.target === target && event.trusted), `The real Options ${target} ${type} must be trusted.`);
  const uiScreenshot = await inspector.captureUi();
  assert.ok(uiScreenshot.length > 1000, "The actual Options UI screenshot must contain native image bytes.");
  const artifacts = {};
  if (nativeConfig.coverageDir) {
    artifacts.options = path.join(nativeConfig.coverageDir, "remote-options-connected.png");
    writeFileSync(artifacts.options, uiScreenshot, { mode: 0o600 });
    artifacts.optionsFacts = path.join(nativeConfig.coverageDir, "remote-options-facts.json");
    writeFileSync(artifacts.optionsFacts, JSON.stringify({ state: ui, settings: state.settings,
      initialAgent: initial.agent, initialStatus: firstStatus }, null, 2) + "\n", { mode: 0o600 });
  }

  const result = await f.run(select + `
    const snapshot=await tab.semanticSnapshot(),save=snapshot.nodes.find(node=>node.attributes?.id==='save');
    if(!save?.ref)throw Error('The real observation did not return a Save Ref');
    await tab.click(save.ref,{expect:{kind:'text',value:'Saved',timeoutMs:1000}});
    await tab.evaluate('window.mouseFacts=[]');
    const observations=[];
    for(const [selector,value] of [['#first','Remote A'],['#second','Remote notes']]){
      const field=tab.playwright.locator(selector);
      const receipt=await field.fill(value,{expect:{kind:'value',value}});
      // fill preserves its DOM write contract. Exercise actual native keys
      // separately, so synthetic fill events cannot masquerade as typing.
      await field.press('ControlOrMeta+A');
      await field.pressSequentially(value);
      const nativeValue=await field.evaluate('element=>element.value');
      await tab.playwright.waitForTimeout(550);
      const position=await tab.playwright.evaluate("()=>{const e=document.querySelector('[data-nexum-visual-layer]');if(!e)return null;const m=new DOMMatrixReadOnly(e.style.transform);return {x:m.m41,y:m.m42};}");
      const rect=await tab.playwright.locator(selector).evaluate('e=>{const r=e.getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height};}');
      observations.push({selector,matched:receipt.matched,nativeValue,position,rect});
    }
    return {tabId:tab.id,browserId:selected.browserId,observations,values:await tab.evaluate("({first:document.querySelector('#first').value,second:document.querySelector('#second').value,result:document.querySelector('#result').textContent})"),inputs:await tab.evaluate('window.inputFacts'),mouse:await tab.evaluate('window.mouseFacts')};
  `, { base: f.base });
  const data = result.result.data;
  if (nativeConfig.coverageDir) {
    artifacts.pageState = path.join(nativeConfig.coverageDir, "remote-page-state-and-events.json");
    writeFileSync(artifacts.pageState, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  }
  assert.equal(data.browserId, firstPeer.id);
  assert.deepEqual(data.values, { first: "Remote A", second: "Remote notes", result: "Saved" });
  assert.deepEqual(data.mouse, [], "Keyboard visualization must cause no extra page mouse events.");
  for (const target of ["first", "second"]) {
    assert.ok(data.inputs.some(event => event.type === "input" && event.target === target && event.trusted), `Native typing must produce a trusted input event in ${target}.`);
    assert.ok(data.inputs.some(event => event.type === "keydown" && event.target === target && event.trusted), `Native typing must produce a trusted key event in ${target}.`);
  }
  for (const observation of data.observations) {
    const { position: point, rect } = observation;
    assert.equal(observation.matched, true);
    assert.equal(observation.nativeValue, observation.selector === "#first" ? "Remote A" : "Remote notes", "Actual native typing must produce the complete target value.");
    assert.ok(point && point.x >= rect.x && point.x <= rect.x + rect.width && point.y >= rect.y && point.y <= rect.y + rect.height, "The Remote keyboard pointer must finish inside the actual target.");
  }
  const proof = await f.run(select + "return await tab.writeObservation({screenshot:true});", { base: f.base });
  const rendered = await f.encoder.render(proof.result, f.resultScope(), proof.run), image = rendered.content.find(item => item.type === "image");
  assert.ok(rendered.content.some(item => item.type === "text" && item.text.includes("Remote native control")), "The Remote observation must deliver semantic text beside the screenshot.");
  assert.ok(image?.data, "The real Remote observation must deliver a native screenshot.");
  const screenshot = Buffer.from(image.data, "base64");
  assert.ok(screenshot.length > 1000);
  if (nativeConfig.coverageDir) {
    artifacts.page = path.join(nativeConfig.coverageDir, "remote-page-observation.jpg");
    writeFileSync(artifacts.page, screenshot, { mode: 0o600 });
  }

  const second = await secondProfile(owned, f);
  const secondGenerated = await second.inspector.request("nexum.connection.generate", { remoteUrl: publicUrl, portCount: 3 });
  assert.notEqual(secondGenerated.registration.browserProfileId, registration.browserProfileId);
  await register(secondGenerated.registration, "native-profile-b");
  const secondPeer = await remotePeer(secondGenerated.registration.id);
  assert.notEqual(secondPeer.id, firstPeer.id);
  assert.equal(secondPeer.metadata.externalEnvironmentId, "native-profile-b");
  const secondResult = await f.run(clientCode + `const selected=await client.browsers.get(context.input.browserId);const item=(await selected.tabs.list()).find(item=>item.url===context.input.url);if(!item)throw Error('Second real profile missing');const tab=await selected.tabs.get(item.id);const before=await tab.playwright.locator('#first').evaluate('e=>e.value');await tab.playwright.locator('#first').fill('Profile B',{expect:{kind:'value',value:'Profile B'}});return {before,after:await tab.playwright.locator('#first').evaluate('e=>e.value')};`, { browserId: secondPeer.id, url: second.base });
  assert.deepEqual(secondResult.result.data, { before: "", after: "Profile B" });
  assert.equal((await f.run(select + "return await tab.playwright.locator('#first').evaluate('e=>e.value');", { base: f.base })).result.data, "Remote A");

  // Stop only browser->Agent bytes after Ready. The Agent's action still reaches
  // Chrome, but its receipt cannot. Observe the actual page side effect over
  // HTTP before cutting the tunnel; no frame payloads are decoded or replayed.
  const effectPage = await inspector.page(f.base);
  const pending = await f.start(select + `
    const nativeTab=await selected.management.tabs.get(tab.id);
    if(typeof nativeTab.windowId!=='string')throw Error('Owned Profile A window identity is unavailable');
    await selected.management.windows.update(nativeTab.windowId,{state:'normal',focused:true});
    let nativeWindow;const focusDeadline=Date.now()+3000;
    do{nativeWindow=(await selected.management.windows.getAll()).find(window=>window.id===nativeTab.windowId);if(nativeWindow?.state==='normal'&&nativeWindow.focused===true)break;await new Promise(resolve=>setTimeout(resolve,25));}while(Date.now()<focusDeadline);
    if(nativeWindow?.state!=='normal'||nativeWindow.focused!==true)throw Error('Owned Profile A native window did not become focused and normal');
    const preparedWindow={id:nativeWindow.id,state:nativeWindow.state,focused:nativeWindow.focused};
    await tab.playwright.locator('#effect').waitFor({state:'visible',timeoutMs:1000});
    const armResponse=await fetch(context.input.armUrl);
    if(armResponse.status!==204)throw Error('The owned Remote arm barrier did not authorize the click');
    try{await tab.playwright.locator('#effect').click();return {unexpectedSuccess:true,preparedWindow};}
    catch(error){return {code:error.code,effect:error.effect??error.details?.effect,dispatched:error.dispatched??error.details?.dispatched,preparedWindow};}
  `, { base: f.base, armUrl: f.base + "remote-arm" }, { timeoutMs: 30000 });
  let stopped, phaseError;
  const settleOriginal = async () => {
    const deadline = Date.now() + 5000;
    do {
      const view = await bounded(() => f.observe(pending.run.runId, 0), Math.max(1, deadline - Date.now()), "Original Remote Run observation timed out.");
      stopped = view;
      if (view.run.endedAt !== null) return view;
      await delay(25);
    } while (Date.now() < deadline);
    throw Error("The original Remote action did not settle within its diagnostic deadline.");
  };
  try {
    // The direct HTTP barrier proves only this Run's ready lease, confirmed
    // native focus and visible wait. It does not prove a click was dispatched.
    await until(() => armedResponse, "The managed Run did not reach the armed lease barrier.", 5000);
    transport.holdBrowserReplies(); armedResponse.writeHead(204); armedResponse.end();
    await until(() => observedEffects === 1, "The native side effect was not observed before deliberate transport loss.", 20000);
    await transport.disconnect();
    await settleOriginal();
  } catch (error) { phaseError = error; throw error; }
  finally {
    // Release only the original buffered reply. No new business Run or click
    // is created, and an absent/unknown effect is never inferred from timeout.
    transport.releaseBrowserReplies();
    if (armedResponse && !armedResponse.writableEnded) { armedResponse.writeHead(503); armedResponse.end(); }
    let observationError, pageFacts, nativeFacts;
    if (!stopped || stopped.run.endedAt === null) {
      try { await settleOriginal(); } catch (error) { observationError = String(error.message); }
    }
    try {
      pageFacts = await effectPage.evaluate("(()=>{const layer=document.querySelector('[data-nexum-visual-layer]'),m=layer?new DOMMatrixReadOnly(layer.style.transform):null;return {effects:window.effects,bluepoint:m?{x:m.m41,y:m.m42}:null,mouse:(window.mouseFacts??[]).map(({type,target,trusted})=>({type,target,trusted}))};})()", 2000);
    } catch (error) { pageFacts = { unavailable: String(error.message) }; }
    try { nativeFacts = await bounded(() => f.cleanupFacts({ visualTabId: data.tabId }), 7000, "Owned native cleanup observation timed out."); }
    catch (error) { nativeFacts = { unavailable: String(error.message) }; }
    const outcome = stopped?.result?.data;
    const report = { runId: pending.run.runId, status: stopped?.run.status ?? null,
      endedAt: stopped?.run.endedAt ?? null, phaseFailed: !!phaseError, observationError: observationError ?? null,
      error: stopped?.run.error ? { code: stopped.run.error.code ?? null,
        effect: stopped.run.error.effect ?? stopped.run.error.details?.effect ?? null,
        dispatched: stopped.run.error.dispatched ?? stopped.run.error.details?.dispatched ?? null } : null,
      outcome: outcome ? { code: outcome.code ?? null, effect: outcome.effect ?? null, dispatched: outcome.dispatched ?? null,
        unexpectedSuccess: outcome.unexpectedSuccess ?? false, preparedWindow: outcome.preparedWindow ?? null } : null,
      operations: (stopped?.operations?.items ?? []).map(item => ({ method: item.method, status: item.status,
        code: item.error?.code ?? null, effect: item.error?.effect ?? item.error?.details?.effect ?? null,
        dispatched: item.error?.dispatched ?? item.error?.details?.dispatched ?? null })),
      httpEffects: observedEffects, page: pageFacts, cleanup: stopped?.run.cleanup ?? null,
      native: { unavailable: nativeFacts.unavailable ?? null, owned: nativeFacts.owned ?? null,
        visual: nativeFacts.visual ? { position: nativeFacts.visual.position, hasCurrent: nativeFacts.visual.hasCurrent } : null } };
    if (nativeConfig.coverageDir) {
      artifacts.unknownOutcome = path.join(nativeConfig.coverageDir, "remote-unknown-outcome-and-cleanup.json");
      try { writeFileSync(artifacts.unknownOutcome, JSON.stringify(report, null, 2) + "\n", { mode: 0o600, flag: "wx" }); }
      catch (error) {
        t.diagnostic(`Original Remote Run evidence could not be persisted (${String(error.code ?? error.name)}).`);
        if (!phaseError) throw error;
      }
    }
  }
  assert.equal(stopped.run.status, "succeeded", "The managed script must retain the caught, explicit unknown result.");
  assert.equal(stopped.result?.data?.code, "UNKNOWN_RESULT", "This fixture must observe the actual connection-loss contract.");
  assert.equal(stopped.result?.data?.effect, "unknown", "A dispatched action with no receipt must retain unknown.");
  assert.equal(stopped.result.data.dispatched, true);
  await remotePeer(registration.id); await remotePeer(secondGenerated.registration.id);
  const afterReconnect = (await f.run(select + "return await tab.evaluate('window.effects');", { base: f.base })).result.data;
  assert.equal(afterReconnect, 1); assert.equal(observedEffects, 1, "Reconnect must never replay the dispatched side effect.");
  const pointerBeforeRestart = (await f.cleanupFacts({ visualTabId: data.tabId })).visual;
  assert.ok(pointerBeforeRestart?.position && [pointerBeforeRestart.position.x, pointerBeforeRestart.position.y].every(Number.isFinite));
  assert.equal(pointerBeforeRestart.hasCurrent, false);

  const offline = (await f.run(clientCode + "return await client.remote.configure({enabled:false});")).result.data;
  assert.equal(offline.listening, false); assert.equal(offline.port, null); assert.equal(offline.activeUrl, null);
  await until(async () => !(await peers()).some(peer => peer.metadata?.connectionMode === "remote"), "Remote peers did not close before the port-pool restart.");
  await internal.release(0); await internal.block(1);
  const restartedStatus = await configure();
  assert.equal(restartedStatus.port, internal.start); assert.equal(restartedStatus.activeUrl, activeUrl(0));
  await f.restartWorker();
  inspector = await ownedInspector(owned, { stderr: f.stderr, extension });
  candidateHistory.push(inspector.candidateUrls);
  const rediscovered = await remotePeer(registration.id);
  assert.equal(rediscovered.id, firstPeer.id, "Listener and Worker restart must preserve the physical browser Profile identity.");
  await remotePeer(secondGenerated.registration.id);
  const rediscoveredState = await until(async () => { const value=await inspector.request("nexum.connection.get");return value.connection.connected ? value : null; }, "The actual Worker did not rediscover the changed live port.");
  assert.equal(rediscoveredState.settings.remoteUrl, publicUrl); assert.equal(rediscoveredState.settings.portCount, 3);
  assert.equal(rediscoveredState.connection.endpoint, activeUrl(0));
  const pointerAfterRestart = (await f.cleanupFacts({ visualTabId: data.tabId })).visual;
  assert.deepEqual(pointerAfterRestart?.position, pointerBeforeRestart.position, "The same native document must retain its last actual blue pointer position across rediscovery and Worker restart.");
  assert.equal(pointerAfterRestart?.hasCurrent, false);
  assert.deepEqual((await f.run(select + "return await tab.evaluate(\"({value:document.querySelector('#first').value,effects:window.effects})\");", { base: f.base })).result.data, { value: "Remote A", effects: 1 });

  const listed = (await f.run(clientCode + "return await client.remote.credentials.list();")).result.data;
  assert.ok(listed.some(item => item.id === registration.id) && listed.some(item => item.id === secondGenerated.registration.id));
  assert.equal(/nxbt1\.|verifier/.test(JSON.stringify(listed)), false, "Credential listing must contain no raw Token or verifier.");
  const revoked = (await f.run(clientCode + "return await client.remote.credentials.revoke(context.input.id);", { id: registration.id })).result.data;
  assert.equal(revoked.revoked, true); assert.equal(revoked.id, registration.id);
  assert.ok(revoked.closingBrowsers >= 1, "Revocation must request closure of the real matching Remote peer.");
  await until(async () => !(await peers()).some(peer => peer.metadata?.credentialId === registration.id), "Revoked Remote Chrome remained discoverable.");
  await delay(1200);
  assert.equal((await peers()).some(peer => peer.metadata?.credentialId === registration.id), false, "Revoked credentials must not reconnect.");
  assert.ok((await peers()).some(peer => peer.id === secondPeer.id), "Another Profile's connection must survive credential revocation.");
  const disabled = (await f.run(clientCode + "return await client.remote.configure({enabled:false});")).result.data;
  assert.equal(disabled.enabled, false); assert.equal(disabled.listening, false);
  await until(async () => (await peers()).filter(peer => peer.metadata?.connectionMode === "remote").length === 0, "Disabled Remote listener retained a discoverable Remote peer.");
  const finalState = await inspector.request("nexum.connection.get");
  assert.equal(finalState.settings.mode, "remote");
  assert.equal(finalState.connection.connected, false, "Remote must remain offline instead of silently scanning Local.");
  const allCandidateUrls = candidateHistory.flat();
  assert.ok(allCandidateUrls.length >= 2, "The final discovery check must include actual Chrome candidates.");
  assert.equal(allCandidateUrls.every(url => allowedCandidates.includes(url)), true, "Revocation and listener shutdown must never fall back to Local discovery.");
  assert.deepEqual((await f.cleanupFacts()).owned, []);
  assert.deepEqual(await second.inspector.cleanupCounts(), { owned: 0, keys: 0, buttons: 0, streams: 0 });
  t.diagnostic(JSON.stringify({ browser: inspector.version, secondBrowser: second.inspector.version, transport: "ws-ip-port-range", internalStart: internal.start, externalStart: external.start, portCount: 3, initialActualPort: firstStatus.port, rediscoveredActualPort: restartedStatus.port,
    candidateOffsets: transport.attempts, candidateUrls: allCandidateUrls, profileIsolation: true, unknownNotReplayed: true,
    pointerBeforeRestart: pointerBeforeRestart.position, pointerAfterRestart: pointerAfterRestart.position,
    screenshotBytes: screenshot.length, screenshotSha256: createHash("sha256").update(screenshot).digest("hex"),
    uiScreenshotBytes: uiScreenshot.length, uiScreenshotSha256: createHash("sha256").update(uiScreenshot).digest("hex"), artifacts,
    revokeCloseRequests: revoked.closingBrowsers, revokeUnconfirmedControls: revoked.unconfirmedControls,
    osInputApiUsed: false, deployment: "isolated-test-process-only" }));
  } finally { await closeOwned(); }
});
