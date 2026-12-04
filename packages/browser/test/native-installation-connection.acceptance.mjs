import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { accessSync, constants, cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createNetServer, isIP } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket, { WebSocketServer } from "ws";
import { extensionId } from "../browser-extension/build.mjs";
import { preparePlugin } from "../dist/extension/assets.js";
import { InstallationBootstrapStore } from "../dist/extension/installation-bootstrap.js";
import { isPrivateRemoteAddress } from "../dist/extension/network-addresses.js";
import { nativeConfig, nativeFixture } from "./helpers/native.mjs";

const remotePath = "/nexum-browser/remote/v1";
const bootstrapName = "nexum-agent-bootstrap.json";
const source = fileURLToPath(new URL("../", import.meta.url));
const agent = { id: "browser-agent", profile: "development" };
const clientCode = "const {createBrowserClient}=await import('@nexum-hub/browser');const client=createBrowserClient(browser);";
const page = `<!doctype html><title>Installation native fixture</title>
<label>First field<input id="first" aria-label="First field"></label>
<label>Second field<textarea id="second" aria-label="Second field"></textarea></label>
<button id="save" onclick="document.querySelector('#result').textContent='Saved';window.effects++">Save</button><output id="result">Ready</output>
<script>window.effects=0;window.inputs=[];for(const type of ['keydown','input'])document.addEventListener(type,e=>inputs.push({type,target:e.target.id,trusted:e.isTrusted}),true);</script>`;

async function until(check, message, timeout = 20000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { const value = await check(); if (value) return value; await delay(50); }
  assert.fail(message);
}
async function bounded(work, timeout, message) {
  let timer;
  try { return await Promise.race([Promise.resolve().then(work), new Promise((_, reject) => { timer = setTimeout(() => reject(Error(message)), timeout); })]); }
  finally { clearTimeout(timer); }
}
async function closeSocket(socket) {
  if (socket.closed === true || socket.readyState === WebSocket.CLOSED) return;
  const closed = once(socket, "close");
  if (typeof socket.terminate === "function") socket.terminate(); else socket.destroy();
  await bounded(() => closed, 2000, "An owned connection did not confirm close.");
}

function preflight() {
  const binary = realpathSync(nativeConfig.binary);
  assert.match(binary, /(?:Chrome for Testing|chrome-for-testing|chrome-(?:linux|mac|win)[^/\\]*[/\\].*chrome(?:\.exe)?$)/i,
    "BLOCKED: choose an explicit Chrome for Testing binary, never an installed user browser.");
  accessSync(binary, constants.X_OK);
  assert.equal(nativeConfig.headful, true, "BLOCKED: this acceptance requires isolated headful Chrome for Testing.");
  assert.equal(nativeConfig.keepNative, false, "Private installation material must be deleted with its owned fixture.");
  const hosts = [...new Set(Object.values(networkInterfaces()).flat().filter(item => item && !item.internal && !item.scopeid && isPrivateRemoteAddress(item.address)).map(item => item.address))].slice(0, 16);
  const lan = hosts.find(host => isIP(host) === 4);
  assert.ok(lan, "BLOCKED: no actual private IPv4 interface is available; loopback cannot stand in for LAN.");
  const build = path.join(source, "browser-extension", "dist", "development");
  assert.ok(readFileSync(path.join(build, bootstrapName), "utf8") === '{"version":1,"kind":"unconfigured"}\n',
    "The public build must not contain an installation credential.");
  for (const name of ["assets.js", "installation-bootstrap.js", "network-addresses.js", "service.js"])
    accessSync(path.join(source, "dist", "extension", name), constants.R_OK);
  return { binary, hosts, lan, port: 29130 };
}

// Binding is exclusive. EADDRINUSE is a blocked prerequisite, never permission
// to stop or borrow an existing listener. No other process is inspected/killed.
async function blockStartPort(owned, hosts, port) {
  const servers = [], sockets = new Set();
  const close = async () => {
    for (const socket of sockets) socket.destroy();
    await Promise.all(servers.filter(server => server.listening).map(server => bounded(() => new Promise(resolve => server.close(resolve)), 2000, "Owned occupied-port blocker did not close.")));
    assert.equal(sockets.size, 0);
  };
  owned.after(close);
  try {
    for (const host of ["127.0.0.1", ...hosts]) {
      const server = createNetServer(socket => { sockets.add(socket); socket.once("close", () => sockets.delete(socket)); socket.destroy(); });
      server.on("error", () => {}); servers.push(server);
      server.listen({ host, port, ipv6Only: isIP(host) === 6 });
      await once(server, "listening");
    }
  } catch (error) {
    await close();
    assert.fail(error.code === "EADDRINUSE" ? "BLOCKED: the isolated occupied-port prerequisite is already owned by another listener." : "BLOCKED: the owned LAN blocker could not bind.");
  }
}

// A hostile greeting fixture counts frames, never parses or retains their
// bytes. Its code identity is correct but its Agent pin is deliberately wrong.
async function wrongGreetingRange(owned, host, count, build) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const servers = [], sockets = new Set(), tcp = new Set();
    let closing = false;
    const facts = { connections: 0, clientFrames: 0 };
    const close = async () => {
      closing = true;
      const stopped = servers.map(({ server, wss }) => bounded(async () => {
        const httpClosed = server.listening ? new Promise(resolve => server.close(resolve)) : Promise.resolve();
        const wsClosed = new Promise(resolve => wss.close(resolve));
        await Promise.all([httpClosed, wsClosed]);
      }, 2500, "Owned wrong-greeting listener did not close."));
      await Promise.all([...sockets].map(closeSocket));
      await Promise.all([...tcp].map(closeSocket));
      await Promise.all(stopped);
      assert.equal(sockets.size + tcp.size, 0);
    };
    try {
      let start;
      for (let offset = 0; offset < count; offset++) {
        const server = createServer((_request, response) => { response.writeHead(404); response.end(); });
        const wss = new WebSocketServer({ server, path: remotePath, maxPayload: 16384, perMessageDeflate: false });
        server.on("error", () => {}); servers.push({ server, wss });
        server.on("connection", socket => { tcp.add(socket); socket.once("close", () => tcp.delete(socket)); if (closing) socket.destroy(); });
        wss.on("connection", socket => {
          if (closing) { socket.terminate(); return; }
          facts.connections++; sockets.add(socket); socket.on("error", () => {}); socket.once("close", () => sockets.delete(socket));
          socket.on("message", () => { facts.clientFrames++; });
          socket.send(JSON.stringify({ v: 1, type: "remote_agent", agent: { id: "wrong-native-fixture-agent", profile: "development" },
            profile: "development", extensionId: build.extensionId, extensionVersion: build.extensionVersion, assetRevision: build.assetRevision, protocolVersion: 1 }));
        });
        server.listen(offset ? start + offset : 0, host);
        await once(server, "listening");
        start ??= server.address().port;
        if (start + count - 1 > 65535) throw Object.assign(Error("range"), { code: "EADDRINUSE" });
      }
      owned.after(close);
      return { url: `ws://${host}:${start}${remotePath}`, facts };
    } catch (error) { await close(); if (error.code !== "EADDRINUSE") throw error; }
  }
  assert.fail("BLOCKED: an owned contiguous wrong-greeting range could not be reserved.");
}

async function cdp(owned, endpoint) {
  const socket = new WebSocket(endpoint), pending = new Map();
  let serial = 0;
  owned.after(() => closeSocket(socket)); socket.on("error", () => {});
  socket.on("message", bytes => {
    const reply = JSON.parse(bytes), item = pending.get(reply.id);
    if (!item) return;
    pending.delete(reply.id); clearTimeout(item.timer);
    reply.error ? item.reject(Error("Owned Inspector command failed.")) : item.resolve(reply.result);
  });
  socket.on("close", () => { for (const item of pending.values()) { clearTimeout(item.timer); item.reject(Error("Owned Inspector closed.")); } pending.clear(); });
  await once(socket, "open", { signal: AbortSignal.timeout(3000) });
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++serial, timer = setTimeout(() => { pending.delete(id); reject(Error(`Owned Inspector ${method} command timed out.`)); }, 5000);
    pending.set(id, { resolve, reject, timer }); socket.send(JSON.stringify({ id, method, params }));
  });
  return { call, async evaluate(expression) {
    const result = await call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    assert.equal(result.exceptionDetails, undefined, "The exact owned Options diagnostic failed.");
    return result.result.value;
  } };
}

// Inspector is confined to owned extension diagnostics. It never supplies page
// input, Browser protocol frames or a second business controller.
async function inspector(owned, stderr, extension) {
  const port = await until(() => stderr().match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/)?.[1], "BLOCKED: own Chrome Inspector unavailable.");
  const list = async () => (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(3000) })).json();
  const version = await (await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(3000) })).json();
  const id = extensionId(JSON.parse(readFileSync(path.join(extension, "manifest.json"), "utf8")).key);
  const browser = await cdp(owned, version.webSocketDebuggerUrl), url = `chrome-extension://${id}/options.html`;
  const { targetId } = await browser.call("Target.createTarget", { url, background: false });
  const target = await until(async () => (await list()).find(item => item.id === targetId && item.url === url), "Own Options target unavailable.");
  const options = await cdp(owned, target.webSocketDebuggerUrl);
  await until(() => options.evaluate(`location.href===${JSON.stringify(url)}&&document.readyState==='complete'`), "Own Options document unavailable.");
  await browser.call("Target.activateTarget", { targetId });
  await until(() => options.evaluate("document.hasFocus()&&document.visibilityState==='visible'"), "BLOCKED: own Options diagnostics need an observed foreground document.");
  const clickUi = async id => {
    await options.evaluate(`(()=>{const e=document.getElementById(${JSON.stringify(id)});if(!e||e.disabled)throw Error('Owned Options control unavailable');e.scrollIntoView({behavior:'instant',block:'center'});return true;})()`);
    const point = await until(() => options.evaluate(`(()=>{const e=document.getElementById(${JSON.stringify(id)}),r=e.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2,hit=document.elementFromPoint(x,y);return !e.disabled&&hit&&(hit===e||e.contains(hit))?{x,y}:null;})()`), "Owned Options control is not hittable.");
    for (const [type, fields] of [["mouseMoved", {}], ["mousePressed", { button: "left", clickCount: 1 }], ["mouseReleased", { button: "left", clickCount: 1 }]])
      await options.call("Input.dispatchMouseEvent", { type, ...point, ...fields });
  };
  return { version: version.Browser,
    async editAddresses(endpoints, portCount) {
      await browser.call("Target.activateTarget", { targetId });
      await until(() => options.evaluate("document.hasFocus()&&!document.querySelector('#save-settings').disabled"), "Owned Options must be focused and ready before editing.");
      for (const [id, text] of [["remote-url", endpoints.join("\n")], ["remote-port-count", String(portCount)]]) {
        await clickUi(id);
        const modifiers = process.platform === "darwin" ? 4 : 2;
        await options.call("Input.dispatchKeyEvent", { type: "keyDown", key: "a", code: "KeyA", modifiers, windowsVirtualKeyCode: 65,
          ...(process.platform === "darwin" ? { commands: ["SelectAll"] } : {}) });
        await options.call("Input.dispatchKeyEvent", { type: "keyUp", key: "a", code: "KeyA", modifiers: 0, windowsVirtualKeyCode: 65 });
        await options.call("Input.insertText", { text });
      }
      assert.equal(await options.evaluate("document.querySelector('#remote-token').value.length===0"), true);
      await clickUi("save-settings");
    },
    async reloadForm() {
      await options.call("Page.reload");
      return until(async () => {
        try { return await options.evaluate("document.readyState==='complete'&&!document.querySelector('#save-settings')?.disabled?{addresses:document.querySelector('#remote-url').value,portCount:Number(document.querySelector('#remote-port-count').value)}:null"); }
        catch { return null; }
      }, "Owned Options did not finish reloading.");
    },
    async restoreDefaults() { await clickUi("restore-agent-defaults"); },
    async state() {
      let phase = "local-metadata";
      try {
        const metadata = await options.evaluate(`(async()=>{const local=await chrome.storage.local.get(['nexumBrowserProfileId','nexumConnectionSettings']);return {profileId:local.nexumBrowserProfileId,credentialId:local.nexumConnectionSettings?.bootstrap?.credentialId};})()`);
        phase = "connection-get";
        const connection = await options.evaluate(`(async()=>{const reply=await chrome.runtime.sendMessage({type:'nexum.connection.get'});if(!reply?.ok)throw Error('Connection state unavailable');return reply.value;})()`);
        phase = "owned-count";
        const count = await options.evaluate(`(async()=>(await chrome.storage.session.get('nexumOwnedControls')).nexumOwnedControls?.length??0)()`);
        return { public: connection, ...metadata, owned: count };
      } catch (error) {
        error.message += " Owned state phase: " + phase;
        throw error;
      }
    } };
}

function secondProfile(owned, extension, base, binary) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "nexum-native-installation-b-")));
  const userData = path.join(root, "chrome"), home = path.join(root, "home"), copy = path.join(root, ".nexum-browser", "extension");
  let child, closed, stderr = "";
  const close = async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      try { await bounded(() => closed, 4000, "Owned Profile B did not close."); }
      catch {
        if (child.exitCode === null && child.signalCode === null) {
          if (process.platform === "win32") child.kill("SIGKILL"); else process.kill(-child.pid, "SIGKILL");
        }
      }
    }
    if (closed) await bounded(() => closed, 2000, "Owned Profile B process close remained unconfirmed.");
  };
  const launch = () => {
    stderr = "";
    child = spawn(binary, [`--user-data-dir=${userData}`, `--load-extension=${copy}`, `--disable-extensions-except=${copy}`,
      "--no-first-run", "--no-default-browser-check", "--disable-background-networking", "--disable-component-update", "--disable-default-apps", "--disable-sync", "--use-mock-keychain", "--password-store=basic", "--remote-debugging-port=0", "--remote-debugging-address=127.0.0.1", base],
    { detached: process.platform !== "win32", stdio: ["ignore", "ignore", "pipe"], env: process.platform === "win32" ? process.env : { ...process.env, HOME: home, USERPROFILE: home } });
    closed = new Promise(resolve => child.once("close", resolve)); child.on("error", () => {});
    child.stderr.on("data", value => { stderr = (stderr + value.toString()).slice(-32768); });
  };
  owned.after(async () => { await close(); rmSync(root, { recursive: true, force: true }); });
  mkdirSync(userData); mkdirSync(home); cpSync(extension, copy, { recursive: true });
  launch();
  return { root, extension: copy, base, stderr: () => stderr, async restart() { await close(); launch(); } };
}

const formRun = clientCode + `const selected=await client.browsers.get(context.input.browserId);const item=(await selected.tabs.list()).find(x=>x.url===context.input.url);if(!item)throw Error('Exact owned page missing');const tab=await selected.tabs.get(item.id);
await selected.tabs.select(tab.id);const native=await selected.management.tabs.get(tab.id);await selected.management.windows.update(native.windowId,{focused:true});
let prepared;const focusDeadline=Date.now()+3000;do{prepared=(await selected.management.windows.getAll()).find(w=>w.id===native.windowId);if(prepared?.focused)break;await new Promise(resolve=>setTimeout(resolve,50));}while(Date.now()<focusDeadline);
if(!prepared?.focused)throw Error('BLOCKED: the exact owned Profile window did not become focused before native input');
const snapshot=await tab.semanticSnapshot(),save=snapshot.nodes.find(x=>x.attributes?.id==='save');if(!save?.ref)throw Error('Owned Save Ref missing');
await tab.click(save.ref,{expect:{kind:'text',value:'Saved',timeoutMs:1000}});
for(const [selector,value] of [['#first',context.input.first],['#second',context.input.second]]){const field=tab.playwright.locator(selector);await field.fill(value,{expect:{kind:'value',value}});await field.press('ControlOrMeta+A');await field.pressSequentially(value);}
return {browserId:selected.browserId,tabId:tab.id,values:await tab.evaluate("({first:document.querySelector('#first').value,second:document.querySelector('#second').value,effects:window.effects})"),events:await tab.evaluate('window.inputs')};`;

const preflightOnly = process.argv.includes("--preflight-only");
test(preflightOnly ? "preflight only: private installation native prerequisites (no browser or listeners)"
  : "native private installation auto-connects two Profiles over LAN without manual registration", { timeout: 240000 }, async t => {
  const configuration = preflight();
  if (preflightOnly) {
    t.diagnostic(JSON.stringify({ preflightOnly: true, headful: true, lanInterfaces: configuration.hosts.length, chromeLaunches: 0, listenersOpened: 0 }));
    return;
  }
  const cleanups = [], owned = { after(cleanup) { cleanups.push(cleanup); } };
  // Close diagnostic sockets and Profile B before nativeFixture tears down its
  // own Core, primary Chrome and private directory (node:test hook order).
  t.after(async () => {
    const results = await Promise.allSettled([...cleanups].reverse().map(cleanup => bounded(cleanup, 7000, "Owned installation fixture cleanup timed out.")));
    assert.equal(results.filter(item => item.status === "rejected").length, 0, "An owned installation resource retained unconfirmed cleanup.");
  });
  await blockStartPort(owned, configuration.hosts, configuration.port);
  let initialBootstrap, build, hostile, extension;
  const f = await nativeFixture(t, { html: page, strictCleanup: true,
    onCleanup(facts) {
      if (nativeConfig.coverageDir) writeFileSync(path.join(nativeConfig.coverageDir, "installation-connection-cleanup.json"), JSON.stringify(facts, null, 2) + "\n", { mode: 0o600, flag: "wx" });
      t.diagnostic(JSON.stringify({ installationFinalCleanup: facts }));
    },
    async beforeFirstLaunch(value) {
    extension = value.extension;
    const privateFile = path.join(extension, bootstrapName);
    initialBootstrap = JSON.parse(readFileSync(privateFile, "utf8"));
    assert.ok(initialBootstrap.kind === "agent-installation", "Production must prepare an installation bootstrap.");
    assert.ok(initialBootstrap.agent?.id === agent.id && initialBootstrap.agent?.profile === agent.profile, "Private bootstrap must bind the actual fixture Agent.");
    assert.ok(typeof initialBootstrap.credential?.token === "string", "Production prepare must provide private installation material.");
    assert.ok(/^[a-f0-9]{32}$/.test(initialBootstrap.credential.id), "Installation credential metadata must contain a nonsecret ID.");
    if (process.platform !== "win32") assert.equal(lstatSync(privateFile).mode & 0o077, 0);
    build = JSON.parse(readFileSync(path.join(extension, "nexum-installation.json"), "utf8"));
    assert.ok(!build.files.includes(bootstrapName), "Instance material cannot enter the code asset descriptor.");
    hostile = await wrongGreetingRange(owned, configuration.lan, initialBootstrap.portCount, build);
    // Only this private test copy gets a hostile first endpoint. The production
    // Store's allowed URLs and generated credential remain untouched.
    const reachable = initialBootstrap.endpoints.find(endpoint => new URL(endpoint).hostname === configuration.lan);
    assert.ok(reachable, "The selected actual LAN interface must be advertised by production discovery.");
    writeFileSync(privateFile, JSON.stringify({ ...initialBootstrap, endpoints: [hostile.url, reachable] }) + "\n", { mode: 0o600 });
  } });
  const peers = async () => (await f.run(clientCode + "return await client.browsers.list();")).result.data;
  const status = (await f.run(clientCode + "return await client.remote.status();")).result.data;
  assert.equal(status.listening, true); assert.ok(status.port > configuration.port && status.port <= configuration.port + initialBootstrap.portCount - 1, "Occupied installation base must select a real offset.");
  const a = await inspector(owned, f.stderr, extension), second = secondProfile(owned, extension, new URL("profile-b", f.base).href, configuration.binary);
  const secondBuild = JSON.parse(readFileSync(path.join(second.extension, "nexum-installation.json"), "utf8"));
  assert.equal(secondBuild.assetRevision, build.assetRevision);
  for (const name of build.files) assert.ok(readFileSync(path.join(extension, name)).equals(readFileSync(path.join(second.extension, name))), "Both Profiles must load exactly the same code files.");
  assert.ok(JSON.parse(readFileSync(path.join(second.extension, bootstrapName), "utf8")).credential.token === initialBootstrap.credential.token, "Both private copies must carry the same installation credential.");
  const b = await inspector(owned, second.stderr, second.extension);
  const states = await until(async () => { const values = await Promise.all([a.state(), b.state()]); return values.every(x => x.public.connection.connected) ? values : null; }, "Both automatically bootstrapped Profiles did not connect.");
  assert.notEqual(states[0].profileId, states[1].profileId);
  for (const state of states) {
    assert.equal(state.public.settings.automaticCredential, true); assert.equal(state.public.settings.hasToken, true);
    assert.deepEqual(state.public.settings.pinnedAgent, agent); assert.deepEqual(state.public.connection.agent, agent);
    assert.equal(state.credentialId, initialBootstrap.credential.id);
    assert.ok(initialBootstrap.endpoints.some(endpoint => new URL(endpoint).hostname.replace(/^\[|\]$/g, "") === new URL(state.public.connection.endpoint).hostname.replace(/^\[|\]$/g, "")), "The actual connection must use an advertised LAN host.");
    assert.equal(Number(new URL(state.public.connection.endpoint).port), status.port);
  }
  assert.ok(hostile.facts.connections >= 2, "Both fresh Profiles must try the hostile first endpoint.");
  assert.equal(hostile.facts.clientFrames, 0, "Wrong Agent greeting must receive zero client frames, including authentication.");
  const both = await until(async () => { const values = (await peers()).filter(x => x.metadata?.credentialId === initialBootstrap.credential.id); return values.length === 2 ? values : null; }, "Shared installation did not retain two independent peers.");
  assert.notEqual(both[0].id, both[1].id);
  const browserFor = async url => {
    const result = await f.run(clientCode + "const found=[];for(const peer of await client.browsers.list()){const selected=await client.browsers.get(peer.id);if((await selected.tabs.list()).some(tab=>tab.url===context.input.url))found.push(peer.id);}return found;", { url });
    assert.equal(result.result.data.length, 1); return result.result.data[0];
  };
  const ids = [await browserFor(f.base), await browserFor(second.base)];
  for (let index = 0; index < 2; index++) {
    const value = (await f.run(formRun, { browserId: ids[index], url: index ? second.base : f.base, first: `Profile ${index} first`, second: `Profile ${index} notes` })).result.data;
    assert.deepEqual(value.values, { first: `Profile ${index} first`, second: `Profile ${index} notes`, effects: 1 });
    for (const target of ["first", "second"]) for (const type of ["keydown", "input"])
      assert.ok(value.events.some(event => event.target === target && event.type === type && event.trusted), "Each own page must confirm actual trusted typing.");
  }
  const credentials = (await f.run(clientCode + "return await client.remote.credentials.list();")).result.data;
  assert.equal(credentials.length, 1, "No manual per-Profile credential registration may be needed.");
  assert.equal(credentials[0].scope, "installation"); assert.equal(credentials[0].id, initialBootstrap.credential.id);
  const revoked = (await f.run(clientCode + "return await client.remote.credentials.revoke(context.input.id);", { id: initialBootstrap.credential.id })).result.data;
  assert.equal(revoked.revoked, true); assert.equal(revoked.closingBrowsers, 2); assert.equal(revoked.unconfirmedControls, false);
  await until(async () => (await peers()).length === 0, "Revocation did not close both actual peers.");
  await until(async () => !(await a.state()).public.connection.connected && !(await b.state()).public.connection.connected, "Both Chrome controllers did not observe disconnection.");
  for (const state of await Promise.all([a.state(), b.state()])) assert.equal(state.owned, 0);
  const restarted = await f.restartInstallation();
  assert.deepEqual(restarted, { stopped: "disabled", enabled: "enabled" });
  const restored = new InstallationBootstrapStore(f.work, agent.id, agent.profile);
  await restored.load(() => {}, AbortSignal.timeout(3000));
  assert.ok(restored.metadata()?.revokedAt, "A fresh Store must preserve the durable revocation.");
  for (const state of states) assert.equal(restored.authenticate(initialBootstrap.credential.token, state.profileId), undefined);
  await delay(500); assert.deepEqual(await peers(), [], "Restarting the real installation must not resurrect revoked peers.");
  const reset = (await f.run(clientCode + "return await client.remote.installation.reset();")).result.data;
  assert.notEqual(reset.id, initialBootstrap.credential.id);
  const refreshed = JSON.parse(readFileSync(path.join(extension, bootstrapName), "utf8"));
  assert.equal(refreshed.credential.id, reset.id); assert.ok(refreshed.credential.token !== initialBootstrap.credential.token, "Reset must rotate the private credential.");
  assert.equal(JSON.parse(readFileSync(path.join(extension, "nexum-installation.json"), "utf8")).assetRevision, build.assetRevision);
  const exported = await preparePlugin({ context: { agentId: agent.id, profile: agent.profile, paths: { work: second.root } }, authorize(target) {
    assert.equal(target.type, "path"); assert.ok(target.value.startsWith(second.root + path.sep));
  } }, AbortSignal.timeout(5000), refreshed);
  assert.equal(exported.assetRevision, build.assetRevision);
  assert.ok(JSON.parse(readFileSync(path.join(second.extension, bootstrapName), "utf8")).credential.token === refreshed.credential.token, "The refreshed private copy must match without printing the secret.");
  await f.restartWorker(); await second.restart();
  const newB = await inspector(owned, second.stderr, second.extension);
  const recovered = await until(async () => { const values = (await peers()).filter(x => x.metadata?.credentialId === reset.id); return values.length === 2 ? values : null; }, "Explicit Worker/Profile restart did not load reset private copies.");
  assert.deepEqual(recovered.map(x => x.id).sort(), [...ids].sort(), "Reset retains both independent physical Profile identities.");
  const afterA = await a.state(), afterB = await newB.state();
  assert.deepEqual([afterA.profileId, afterB.profileId], states.map(x => x.profileId));
  assert.equal(afterA.credentialId, reset.id); assert.equal(afterB.credentialId, reset.id);
  assert.equal(afterA.owned, 0); assert.equal(afterB.owned, 0);
  assert.equal(hostile.facts.clientFrames, 0);
  const defaults = afterB.public.settings, edited = [...defaults.remoteUrls].reverse();
  assert.ok(edited.length >= 2, "The private WS defaults must include LAN and same-machine candidates.");
  await newB.editAddresses(edited, 3);
  let editedState;
  try {
    await until(async () => { const state = await newB.state(); editedState = state.public; return state.public.connection.connected && state.public.settings.addressOverride && state.public.settings.portCount === 3 && JSON.stringify(state.public.settings.remoteUrls) === JSON.stringify(edited); }, "Trusted Options editing did not persist the ordered addresses and port range.");
  } catch (error) {
    error.message += " Safe Options state: " + JSON.stringify(editedState);
    throw error;
  }
  const reloaded = await newB.reloadForm();
  assert.deepEqual(reloaded, { addresses: edited.join("\n"), portCount: 3 });
  await newB.restoreDefaults();
  await until(async () => { const state = await newB.state(); return state.public.connection.connected && !state.public.settings.addressOverride && state.public.settings.portCount === defaults.portCount && JSON.stringify(state.public.settings.remoteUrls) === JSON.stringify(defaults.remoteUrls); }, "Restore Agent defaults did not restore the actual installation configuration.");
  const facts = { source: "real isolated headful Chrome for Testing", transport: "private-LAN-WS", browsers: [a.version, b.version],
    assetRevision: build.assetRevision, sameCodeRevision: true, automaticProfiles: 2, distinctBrowserProfileIds: true, distinctBrowserIds: true,
    sharedInstallationCredential: true, manualRegistrations: 0, occupiedBase: configuration.port, actualPort: status.port,
    wrongGreetingConnections: hostile.facts.connections, wrongGreetingClientFrames: hostile.facts.clientFrames,
    realPagesPassed: 2, revokedPeers: 2, storeRestartPreservedRevocation: true, resetPrivateCopies: 2, resetRecoveredPeers: 2,
    optionsForm: { trustedEdit: true, orderedAddresses: edited, editedPortCount: 3, reloadPreserved: true, defaultsRestored: true, defaultAddresses: defaults.remoteUrls, defaultPortCount: defaults.portCount },
    finalCleanup: "pending_after_hooks; read installation-connection-cleanup.json and terminal test status" };
  if (nativeConfig.coverageDir) writeFileSync(path.join(nativeConfig.coverageDir, "installation-connection-facts.json"), JSON.stringify(facts, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  t.diagnostic(JSON.stringify(facts));
});
