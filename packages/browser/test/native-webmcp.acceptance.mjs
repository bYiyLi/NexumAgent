import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "ws";
import { nativeFixture, select, nativeConfig } from "./helpers/native.mjs";

const html = `<!doctype html><title>Owned native WebMCP lifecycle</title><h1>Owned native WebMCP lifecycle</h1><script>
window.webMcpState={available:typeof document.modelContext?.registerTool==='function',ready:false,calls:[]};
window.webMcpRegistration=new AbortController();
const note=(kind,id)=>{window.webMcpState.calls.push({kind,id});return fetch('/webmcp-event?kind='+encodeURIComponent(kind)+'&id='+encodeURIComponent(id),{keepalive:true}).catch(()=>{});};
if(new URL(location.href).searchParams.has('replacement-document'))void note('document-ready','navigation-in-flight');
const tool=(name,execute)=>({name,description:'Owned native acceptance '+name,inputSchema:{type:'object'},execute});
if(window.webMcpState.available)Promise.all([
  document.modelContext.registerTool(tool('nexum_echo',async({value})=>{await note('echo',value);return 'echo:'+value;}),{signal:window.webMcpRegistration.signal}),
  document.modelContext.registerTool(tool('nexum_delayed',async({id})=>{await note('started',id);await new Promise(resolve=>setTimeout(resolve,180));await note('completed',id);return 'delayed:'+id;}),{signal:window.webMcpRegistration.signal}),
  document.modelContext.registerTool(tool('nexum_slow',async({id,cooperative},{signal})=>{
    await note('started',id);
    document.documentElement.setAttribute('data-webmcp-started',id);
    await new Promise((resolve,reject)=>{
      const timer=setTimeout(resolve,1200);
      const aborted=()=>{void note('aborted',id);if(cooperative){clearTimeout(timer);reject(new DOMException('Owned execution cancelled','AbortError'));}};
      signal.addEventListener('abort',aborted,{once:true});if(signal.aborted)aborted();
    });
    document.documentElement.setAttribute('data-webmcp-completed',id);
    await note('completed',id);return 'slow:'+id;
  }),{signal:window.webMcpRegistration.signal}),
  document.modelContext.registerTool(tool('nexum_size',async({bytes})=>'x'.repeat(bytes)),{signal:window.webMcpRegistration.signal})
]).then(()=>{window.webMcpState.ready=true;},error=>{window.webMcpState.error=String(error.message);});
</script>`;

const discover = select + `
const registrationDeadline=Date.now()+5000;let registration;
do{registration=await tab.playwright.evaluate('() => window.webMcpState');if(!registration.available||registration.ready||registration.error)break;await new Promise(resolve=>setTimeout(resolve,15));}while(Date.now()<registrationDeadline);
const capability=(await tab.capabilities.list()).find(item=>item.id==='webmcp');
if(!capability.supported)return {mode:'unsupported',capability,registration};
if(!registration.available)return {mode:'domain-only',capability,registration};
if(!registration.ready||registration.error)throw Error('Owned WebMCP registration failed: '+registration.error);
let tools;const discoveryDeadline=Date.now()+5000;
do{tools=await tab.webmcp.listTools();if(tools.length===4)break;await new Promise(resolve=>setTimeout(resolve,15));}while(Date.now()<discoveryDeadline);
if(tools.length!==4)throw Error('The native WebMCP domain did not discover all owned tools');
const binding=tools.some(tool=>tool.invocationBinding==='name')?{binding:'name'}:undefined;
const invoke=(name,args)=>tab.webmcp.invokeTool(name,args,binding);
`;

// RunScope queues ordinary reads as well as mutations behind invokeTool.
// locator.waitFor is exempt in both the Node scope and native router queues.
const waitUntilStarted = `
await tab.playwright.locator('html[data-webmcp-started="'+context.input.id+'"]:not([data-webmcp-completed="'+context.input.id+'"])').waitFor({state:'attached',timeoutMs:5000});
`;

async function fixture(t) {
  const events = [];
  const f = await nativeFixture(t, {
    html,
    handleRequest(req, res) {
      const url = new URL(req.url, "http://owned.invalid");
      if (url.searchParams.has("replacement-document"))
        events.push({ kind: "navigation", id: "navigation-in-flight" });
      if (url.pathname !== "/webmcp-event") return false;
      events.push({ kind: url.searchParams.get("kind"), id: url.searchParams.get("id") });
      res.writeHead(204);
      res.end();
      return true;
    },
  });
  const probe = await f.run(discover + "return {mode:'registered',capability,registration,tools};", { base: f.base });
  const data = probe.result.data;
  t.diagnostic(JSON.stringify({ webMcpMode: data.mode, capability: data.capability, pageApi: data.registration.available }));
  if (nativeConfig.webmcpTesting)
    assert.equal(data.mode, "registered", "Opt-in WebMCP acceptance requires real native registrations");
  if (data.mode !== "registered") {
    if (data.mode === "unsupported") {
      assert.equal(data.capability.supported, false);
      assert.ok(data.capability.reason);
      const rejected = await f.run(select + `try{await tab.webmcp.listTools();return null;}catch(error){return error.code;}`, { base: f.base });
      assert.equal(rejected.result.data, "CAPABILITY_NOT_ALLOWED");
    } else assert.equal(data.registration.available, false);
    return null;
  }
  return { f, events };
}

async function waitForEvent(events, kind, id) {
  const deadline = Date.now() + 7000;
  while (!events.some(event => event.kind === kind && event.id === id)) {
    assert.ok(Date.now() < deadline, `Missing native tool event ${kind} for ${id}`);
    await delay(15);
  }
}

async function finish(f, initial) {
  let view = initial;
  const deadline = Date.now() + 15000;
  while (view.run.endedAt === null) {
    assert.ok(Date.now() < deadline, JSON.stringify({ run: view.run, operations: view.operations }));
    view = await f.observe(view.run.runId, 50);
  }
  return view;
}

async function waitForArmedLog(f, initial, marker) {
  assert.match(initial.run.runId, /^[A-Za-z0-9_-]+$/);
  const log = path.join(f.root, "logs", "runs", initial.run.runId, "console.log");
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try { if (readFileSync(log, "utf8").includes(marker)) return; }
    catch (cause) { if (cause.code !== "ENOENT") throw cause; }
    await delay(15);
  }
  assert.fail("The actual readonly in-flight precondition was not observed.");
}

// Navigate this fixture through its actual isolated native page channel. The
// public tab.navigate shares RunScope's queue with the unresolved invocation.
async function navigateNative(f, url, beforeSend) {
  assert.equal(url, f.base + "?replacement-document");
  const port = f.stderr().match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/)?.[1];
  assert.ok(port, "The isolated fixture's DevTools endpoint is unavailable.");
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) })).json();
  const pages = targets.filter(target => target.type === "page" && target.url === f.base);
  assert.equal(pages.length, 1, "Native navigation requires the exact owned fixture page.");
  const socket = new WebSocket(pages[0].webSocketDebuggerUrl);
  socket.on("error", () => {});
  let timer;
  try {
    await once(socket, "open", { signal: AbortSignal.timeout(2000) });
    beforeSend();
    const response = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(Error("The actual native navigation acknowledgement timed out.")), 5000);
      socket.on("message", bytes => {
        const message = JSON.parse(bytes);
        if (message.id === 1) resolve(message);
      });
      socket.once("error", reject);
    });
    socket.send(JSON.stringify({ id: 1, method: "Page.navigate", params: { url } }));
    const reply = await response;
    assert.equal(reply.error, undefined, JSON.stringify(reply.error));
    assert.equal(reply.result?.errorText, undefined, reply.result?.errorText);
    assert.equal(typeof reply.result?.frameId, "string");
  } finally { clearTimeout(timer); socket.terminate(); }
}

function saveNavigationEvidence(t, originalRunId, events, state) {
  const directory = nativeConfig.coverageDir;
  if (!directory) return;
  assert.ok(path.isAbsolute(directory), "Native navigation evidence needs an explicit absolute coverage directory.");
  assert.match(originalRunId, /^[A-Za-z0-9_-]{1,256}$/);
  const kinds = new Set(["started", "navigation", "document-ready", "aborted", "completed"]);
  const actual = events.filter(event => event.id === "navigation-in-flight" && kinds.has(event.kind));
  const evidence = { originalRunId, armed: state.armed, nativeAck: state.nativeAck,
    documentReady: state.documentReady, runSettled: state.runSettled,
    events: actual.slice(0, 32).map(event => ({ kind: event.kind, id: "navigation-in-flight" })),
    truncated: actual.length > 32 };
  const content = JSON.stringify(evidence, null, 2) + "\n";
  assert.ok(Buffer.byteLength(content) <= 16 * 1024, "Native navigation evidence exceeded its byte bound.");
  mkdirSync(directory, { recursive: true });
  const file = path.join(directory, `native-webmcp-navigation-${randomUUID()}.json`);
  writeFileSync(file, content, { flag: "wx", mode: 0o600 });
  t.diagnostic(`Native WebMCP navigation evidence: ${file}`);
}

test("native WebMCP asynchronous completion, exact registration replacement and output budget use real results", { timeout: 120000 }, async t => {
  const available = await fixture(t);
  if (!available) return;
  const { f, events } = available;
  const result = await f.run(discover + `
    const started=Date.now();const delayed=await invoke('nexum_delayed',{id:'delayed-result'});const elapsed=Date.now()-started;
    const before=await tab.webmcp.fetchTools();const echo=await invoke('nexum_echo',{value:'original'});
    const small=await invoke('nexum_size',{bytes:1024*1024-32});
    let oversized;try{await invoke('nexum_size',{bytes:1024*1024+32});oversized='unexpected-success';}catch(error){oversized=error.code;}
    await tab.playwright.evaluate("async() => {window.webMcpRegistration.abort();window.webMcpRegistration=new AbortController();await document.modelContext.registerTool({name:'nexum_echo',description:'Owned replacement',inputSchema:{type:'object'},execute:async({value})=>'replacement:'+value},{signal:window.webMcpRegistration.signal});return true;}");
    let current;const deadline=Date.now()+5000;do{current=await tab.webmcp.listTools();if(current.length===1&&current[0].registrationRevision!==before.registrationRevision)break;await new Promise(resolve=>setTimeout(resolve,15));}while(Date.now()<deadline);
    let stale;try{await before.invokeTool('nexum_echo',{value:'must-not-run'});stale='unexpected-success';}catch(error){stale=error.code;}
    const replacement=await tab.webmcp.invokeTool('nexum_echo',{value:'current'},current[0].invocationBinding==='name'?{binding:'name'}:undefined);
    return {delayed,elapsed,echo,smallBytes:small.length,oversized,stale,replacement};
  `, { base: f.base });
  assert.equal(result.result.data.delayed, "delayed:delayed-result");
  assert.ok(result.result.data.elapsed >= 150);
  assert.equal(result.result.data.echo, "echo:original");
  assert.equal(result.result.data.smallBytes, 1024 * 1024 - 32);
  assert.equal(result.result.data.oversized, "OUTPUT_TOO_LARGE");
  assert.equal(result.result.data.stale, "STALE_REGISTRATION");
  assert.equal(result.result.data.replacement, "replacement:current");
  assert.equal(events.filter(event => event.kind === "started" && event.id === "delayed-result").length, 1);
  assert.equal(events.filter(event => event.kind === "completed" && event.id === "delayed-result").length, 1);
  assert.equal(events.filter(event => event.id === "must-not-run").length, 0);
  assert.deepEqual(result.run.cleanup.unconfirmed, []);
});

for (const cooperative of [true, false]) {
  test(`native WebMCP Run cancellation ${cooperative ? "aborts actual work" : "discards a late actual completion"}`, { timeout: 120000 }, async t => {
    const available = await fixture(t);
    if (!available) return;
    const { f, events } = available;
    const id = cooperative ? "cooperative-cancel" : "late-cancel";
    let pending = await f.start(discover + "return await invoke('nexum_slow',{id:context.input.id,cooperative:context.input.cooperative});", { base: f.base, id, cooperative });
    try {
      await waitForEvent(events, "started", id);
      f.cancel(pending.run.runId);
      pending = await finish(f, pending);
      assert.equal(pending.run.status, "cancelled");
      assert.deepEqual(pending.run.cleanup.unconfirmed, []);
      await waitForEvent(events, "aborted", id);
      if (!cooperative) await waitForEvent(events, "completed", id);
      else await delay(1400);
      assert.equal(events.filter(event => event.kind === "started" && event.id === id).length, 1);
      assert.equal(events.filter(event => event.kind === "completed" && event.id === id).length, cooperative ? 0 : 1);
      const after = await f.run(discover + "return await invoke('nexum_echo',{value:'fresh-run'});", { base: f.base });
      assert.equal(after.result.data, "echo:fresh-run");
      assert.deepEqual((await f.cleanupFacts()).owned, []);
      t.diagnostic(JSON.stringify({ cancelledTool: id, events: events.filter(event => event.id === id) }));
    } finally {
      if (pending.run.endedAt === null) f.cancel(pending.run.runId);
    }
  });
}

test("native WebMCP in-flight navigation ends the original invocation and rejects its old binding", { timeout: 120000 }, async t => {
  const available = await fixture(t);
  if (!available) return;
  const { f, events } = available;
  const marker = "NEXUM_WEBMCP_NAVIGATION_ARMED";
  let result = await f.start(discover + `
    const observed=await tab.webmcp.fetchTools();
    const pending=invoke('nexum_slow',{id:context.input.id,cooperative:true}).then(value=>({value}),error=>({code:error.code,effect:error.effect}));
    ${waitUntilStarted}
    console.log(context.input.marker);
    const outcome=await pending;
    let stale;try{await observed.invokeTool('nexum_echo',{value:'old-document'});stale='unexpected-success';}catch(error){stale=error.code;}
    return {outcome,stale,url:await tab.url()};
  `, { base: f.base, id: "navigation-in-flight", marker });
  const originalRunId = result.run.runId;
  const evidence = { armed: false, nativeAck: false, documentReady: false, runSettled: false };
  try {
    await waitForEvent(events, "started", "navigation-in-flight");
    await waitForArmedLog(f, result, marker);
    evidence.armed = true;
    await navigateNative(f, f.base + "?replacement-document", () => {
      assert.equal(events.filter(event => event.kind === "completed" && event.id === "navigation-in-flight").length, 0);
    });
    evidence.nativeAck = true;
    await waitForEvent(events, "document-ready", "navigation-in-flight");
    evidence.documentReady = true;
    const ordered = events.filter(event => event.id === "navigation-in-flight").map(event => event.kind);
    assert.ok(ordered.indexOf("started") < ordered.indexOf("navigation"), JSON.stringify(ordered));
    assert.ok(ordered.indexOf("navigation") < ordered.indexOf("document-ready"), JSON.stringify(ordered));
    assert.equal(ordered.filter(kind => kind === "navigation").length, 1);
    assert.equal(ordered.filter(kind => kind === "completed").length, 0);
    result = await finish(f, result);
    evidence.runSettled = result.run.endedAt !== null;
    assert.equal(result.run.status, "succeeded", JSON.stringify(result.run));
    assert.ok(result.result.data.outcome.code, JSON.stringify(result.result.data));
    assert.equal(result.result.data.outcome.value, undefined);
    assert.equal(result.result.data.stale, "STALE_REGISTRATION");
    assert.equal(result.result.data.url, f.base + "?replacement-document");
    assert.equal(events.filter(event => event.kind === "started" && event.id === "navigation-in-flight").length, 1);
    assert.equal(events.filter(event => event.kind === "completed" && event.id === "navigation-in-flight").length, 0);
    assert.deepEqual(result.run.cleanup.unconfirmed, []);
    t.diagnostic(JSON.stringify({ inFlightNavigation: result.result.data, sourceHttpEvents: ordered }));
  } finally {
    try { saveNavigationEvidence(t, originalRunId, events, evidence); }
    finally { if (result.run.endedAt === null) f.cancel(result.run.runId); }
  }
});

test("native WebMCP normal Run completion drains an accepted invocation exactly once before clean closure", { timeout: 120000 }, async t => {
  const available = await fixture(t);
  if (!available) return;
  const { f, events } = available;
  const result = await f.run(discover + `
    const pending=invoke('nexum_slow',{id:context.input.id,cooperative:true});void pending.catch(()=>{});
    ${waitUntilStarted}
    return {returnedBeforeTool:true};
  `, { base: f.base, id: "lease-close" });
  assert.deepEqual(result.result.data, { returnedBeforeTool: true });
  // HostRunner drains all accepted managed operations after root return before
  // releasing the Lease. Explicit cancellation is exercised by the cases above.
  await waitForEvent(events, "completed", "lease-close");
  assert.equal(events.filter(event => event.kind === "started" && event.id === "lease-close").length, 1);
  assert.equal(events.filter(event => event.kind === "completed" && event.id === "lease-close").length, 1);
  assert.equal(events.filter(event => event.kind === "aborted" && event.id === "lease-close").length, 0);
  assert.deepEqual(events.filter(event => event.id === "lease-close").map(event => event.kind), ["started", "completed"]);
  assert.deepEqual(result.run.cleanup.unconfirmed, []);
  assert.deepEqual((await f.cleanupFacts()).owned, []);
  t.diagnostic(JSON.stringify({ drainedInvocation: "lease-close", sourceHttpEvents: events.filter(event => event.id === "lease-close") }));
});

// CDP specifies that invokeTool replies before its tool events. The existing
// component test covers deliberately reordered transport delivery. These native
// cases retain the browser's actual event order and never synthesize tool events.

test("native WebMCP Worker interruption preserves an unconfirmed result without replaying its invocation", { timeout: 120000 }, async t => {
  const available = await fixture(t);
  if (!available) return;
  const { f, events } = available;
  let pending = await f.start(discover + `
    try{return {value:await invoke('nexum_slow',{id:'interrupted-invocation',cooperative:false})};}
    catch(error){return {code:error.code,effect:error.effect};}
  `, { base: f.base });
  try {
    await waitForEvent(events, "started", "interrupted-invocation");
    await f.restartWorker();
    pending = await finish(f, pending);
    assert.equal(pending.run.status, "succeeded", JSON.stringify(pending.run));
    assert.equal(pending.result.data.code, "UNKNOWN_RESULT");
    assert.equal(pending.result.data.effect, "unknown");
    assert.equal(pending.result.data.value, undefined);
    await delay(1400);
    assert.equal(events.filter(event => event.kind === "started" && event.id === "interrupted-invocation").length, 1);
    const after = await f.run(discover + "return await invoke('nexum_echo',{value:'after-interruption'});", { base: f.base });
    assert.equal(after.result.data, "echo:after-interruption");
    assert.deepEqual((await f.cleanupFacts()).owned, []);
    t.diagnostic(JSON.stringify({ interruptedInvocation: pending.result.data, cleanup: pending.run.cleanup }));
  } finally {
    if (pending.run.endedAt === null) f.cancel(pending.run.runId);
  }
});
