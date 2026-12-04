import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "ws";
import { nativeFixture, select } from "./helpers/native.mjs";

// Observe the isolated fixture's actual extension events without enabling a
// second Fetch owner. Managed Fetch events are consumed before cdp.readEvents.
async function observeFetchPauses(t, f) {
  const port = f.stderr().match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/)?.[1];
  assert.ok(port, "The isolated fixture's DevTools endpoint must be available.");
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) })).json();
  const worker = targets.find(item => item.type === "service_worker" && item.url?.endsWith("/worker.js"));
  assert.ok(worker, "The isolated fixture's extension Worker must be available.");
  const socket = new WebSocket(worker.webSocketDebuggerUrl), pending = new Map();
  let serial = 0;
  t.after(() => socket.terminate());
  socket.on("error", () => {});
  socket.on("message", bytes => {
    const message = JSON.parse(bytes), task = pending.get(message.id);
    if (!task) return;
    clearTimeout(task.timer); pending.delete(message.id);
    message.error ? task.reject(new Error(message.error.message)) : task.resolve(message.result);
  });
  await once(socket, "open", { signal: AbortSignal.timeout(2000) });
  const evaluate = expression => new Promise((resolve, reject) => {
    const id = ++serial, timer = setTimeout(() => { pending.delete(id); reject(new Error("The isolated Network observation timed out.")); }, 3000);
    pending.set(id, { resolve, reject, timer });
    socket.send(JSON.stringify({ id, method: "Runtime.evaluate", params: { expression, returnByValue: true } }));
  });
  const installed = await evaluate(`(()=>{const prefix=${JSON.stringify(f.base + "controlled")};globalThis.__nexumNetworkAcceptanceFacts=[];globalThis.__nexumNetworkAcceptanceObserver=(source,method,params)=>{if(method!=='Fetch.requestPaused'||!params.request?.url?.startsWith(prefix))return;const facts=globalThis.__nexumNetworkAcceptanceFacts;if(facts.length<20)facts.push({resourceType:params.resourceType,method:params.request.method,childSession:!!source.sessionId,responseStage:params.responseStatusCode!==undefined||params.responseErrorReason!==undefined,networkId:params.networkId});};chrome.debugger.onEvent.addListener(globalThis.__nexumNetworkAcceptanceObserver);return true;})()`);
  assert.equal(installed.exceptionDetails, undefined);
  assert.equal(installed.result.value, true);
  return async () => {
    const reply = await evaluate("(()=>{chrome.debugger.onEvent.removeListener(globalThis.__nexumNetworkAcceptanceObserver);delete globalThis.__nexumNetworkAcceptanceObserver;const facts=globalThis.__nexumNetworkAcceptanceFacts;delete globalThis.__nexumNetworkAcceptanceFacts;return facts;})()");
    socket.terminate();
    assert.equal(reply.exceptionDetails, undefined);
    return reply.result.value;
  };
}

test("native Network capture and HAR return redacted request details and real artifact bytes", { timeout: 120000 }, async t => {
  const f = await nativeFixture(t, {
    html: "<!doctype html><title>Network capture acceptance</title><h1>Network capture</h1>",
    handleRequest(request, response) {
      if (!request.url?.startsWith("/network-data")) return false;
      let body = "";
      request.on("data", data => body += data);
      request.on("end", () => {
        assert.match(body, /REQUEST_SECRET/);
        response.writeHead(200, { "Content-Type": "application/json", "Set-Cookie": "session=COOKIE_SECRET; SameSite=Lax" });
        response.end(JSON.stringify({ visible: "native network response", token: "RESPONSE_SECRET" }));
      });
      return true;
    },
  });
  const view = await f.run(select + `
    await tab.network.requests();
    const capture=await tab.network.har.start({maxEntries:20,maxBytes:65536,maxDurationMs:10000});
    const actual=await tab.evaluate("fetch('/network-data?token=URL_SECRET',{method:'POST',headers:{'Content-Type':'application/json','Authorization':'Bearer HEADER_SECRET'},body:JSON.stringify({visible:'request',password:'REQUEST_SECRET'})}).then(response=>response.json()).then(value=>value.visible)");
    let observedRequest;
    for(let i=0;i<50;i++){
      const page=await tab.network.requests({url:'/network-data'});
      observedRequest=page.requests.find(request=>request.state==='complete');
      if(observedRequest)break;
      await tab.playwright.waitForTimeout(50);
    }
    if(!observedRequest)throw new Error('The actual native Network request was not observed complete');
    const details=await tab.network.request(observedRequest.id,{requestBody:true,responseBody:true,maxBytes:65536});
    const har=await tab.network.har.stop();
    return {capture,actual,details,har};
  `, { base: f.base });
  const data = view.result.data;
  assert.equal(data.actual, "native network response");
  assert.equal(data.details.state, "complete");
  assert.equal(data.details.status, 200);
  assert.match(data.details.requestBody.text, /request/);
  assert.match(data.details.responseBody.text, /native network response/);
  assert.doesNotMatch(JSON.stringify(data.details), /URL_SECRET|HEADER_SECRET|COOKIE_SECRET|REQUEST_SECRET|RESPONSE_SECRET/);
  assert.equal(data.har.mimeType, "application/json");
  const bytes = readFileSync(data.har.path);
  assert.equal(bytes.byteLength, data.har.size);
  assert.equal(createHash("sha256").update(bytes).digest("hex"), data.har.sha256);
  const har = JSON.parse(bytes.toString("utf8"));
  assert.equal(har.log.version, "1.2");
  assert.ok(har.log.entries.some(entry => entry.request.url.endsWith("/network-data") && entry.response.status === 200));
  assert.doesNotMatch(bytes.toString("utf8"), /URL_SECRET|HEADER_SECRET|COOKIE_SECRET|REQUEST_SECRET|RESPONSE_SECRET/);
  assert.deepEqual(view.run.cleanup.unconfirmed, []);
  assert.deepEqual((await f.cleanupFacts()).owned, []);
  const stale = await f.run(select + `try{await tab.network.request(context.input.requestId);return 'unexpected-success';}catch(error){return error.code;}`, { base: f.base, requestId: data.details.id });
  assert.equal(stale.result.data, "STALE_REF");
  t.diagnostic(JSON.stringify({ bodyRedacted: true, harBytes: bytes.byteLength, harSha256: data.har.sha256, cleanupConfirmed: true }));
});

test("native Network route abort and same-Origin fulfill preserve unroute and Run cleanup", { timeout: 120000 }, async t => {
  let originalRequests = 0;
  const f = await nativeFixture(t, {
    html: "<!doctype html><title>Network route acceptance</title><h1>Network route</h1><a href='/download' download='native.bin'>Download native</a>",
    handleRequest(request, response) {
      if (!request.url?.startsWith("/controlled")) return false;
      originalRequests++;
      response.writeHead(200, { "Content-Type": "text/plain" }).end("original native response");
      return true;
    },
  });
  const readFetchPauses = await observeFetchPauses(t, f);
  const view = await f.run(select + `
    const fulfilled=await tab.network.route({urlPattern:context.input.base+'controlled*',method:'GET',resourceType:'Fetch'},
      {type:'fulfill',status:201,headers:{'Content-Type':'text/plain'},body:'Nexum native fulfill 你好'});
    const mocked=await tab.evaluate("fetch('/controlled?case=fulfill').then(async response=>({status:response.status,text:await response.text()}))");
    const waiting=tab.playwright.waitForEvent('download');
    await tab.playwright.getByRole('link',{name:'Download native',exact:true}).click();
    const download=await waiting;
    const downloadPath=await download.path();
    const mockedAfterDownload=await tab.evaluate("fetch('/controlled?case=after-download').then(response=>response.text())");
    const removed=await tab.network.unroute(fulfilled.id);
    const actual=await tab.evaluate("fetch('/controlled?case=original').then(response=>response.text())");
    const aborted=await tab.network.route({urlPattern:context.input.base+'controlled*'},{type:'abort',reason:'BlockedByClient'});
    const blocked=await tab.evaluate("fetch('/controlled?case=abort').then(()=>false,()=>true)");
    await tab.network.unroute(aborted.id);
    const observed=await tab.network.requests({url:'/controlled',limit:20});
    return {mocked,mockedAfterDownload,downloadPath,removed,actual,blocked,observed};
  `, { base: f.base });
  t.diagnostic(JSON.stringify({ networkRoute: { mocked: view.result.data.mocked,
    mockedAfterDownload: view.result.data.mockedAfterDownload, removed: view.result.data.removed,
    actual: view.result.data.actual, blocked: view.result.data.blocked, originalRequests, pauses: await readFetchPauses(),
    observed: view.result.data.observed.requests.map(({method,resourceType,state,status})=>({method,resourceType,state,status})) } }));
  assert.deepEqual(view.result.data.mocked, { status: 201, text: "Nexum native fulfill 你好" });
  assert.equal(view.result.data.mockedAfterDownload, "Nexum native fulfill 你好");
  assert.deepEqual(readFileSync(view.result.data.downloadPath), f.downloadBytes);
  assert.deepEqual(view.result.data.removed, { removed: true });
  assert.equal(view.result.data.actual, "original native response");
  assert.equal(view.result.data.blocked, true);
  assert.equal(originalRequests, 1);
  assert.deepEqual(view.run.cleanup.unconfirmed, []);
  assert.deepEqual((await f.cleanupFacts()).owned, []);
});

test("native Network cancellation releases active Fetch routes without late fulfill", { timeout: 120000 }, async t => {
  const armed = Promise.withResolvers();
  let originalRequests = 0;
  const f = await nativeFixture(t, {
    html: "<!doctype html><title>Network cancellation acceptance</title><h1>Network cleanup</h1>",
    handleRequest(request, response) {
      if (request.url === "/network-armed") { response.writeHead(204).end(); armed.resolve(); return true; }
      if (request.url === "/network-late") { originalRequests++; response.writeHead(200, { "Content-Type": "text/plain" }).end("original after cancellation"); return true; }
      return false;
    },
  });
  const pending = await f.start(select + `
    await tab.network.route({urlPattern:context.input.base+'network-late'},{type:'fulfill',status:200,body:'MUST_NOT_FULFILL_AFTER_CANCEL'});
    await tab.evaluate("fetch('/network-armed').then(()=>true)");
    await tab.waitFor({kind:'text',value:'NEVER_NETWORK_CANCEL',timeoutMs:60000});
    return true;
  `, { base: f.base }, { timeoutMs: 90000 });
  await Promise.race([armed.promise, delay(15000).then(() => { throw Error("The actual Network route was not armed."); })]);
  await f.cancel(pending.run.runId);
  let stopped = await f.observe(pending.run.runId);
  const deadline = Date.now() + 15000;
  while (stopped.run.endedAt === null) {
    assert.ok(Date.now() < deadline, "The Network route did not confirm cleanup after cancellation.");
    stopped = await f.observe(pending.run.runId);
  }
  assert.equal(stopped.run.status, "cancelled");
  assert.deepEqual(stopped.run.cleanup.unconfirmed, []);
  assert.deepEqual((await f.cleanupFacts()).owned, []);
  const after = await f.run(select + `return await tab.evaluate("fetch('/network-late').then(response=>response.text())");`, { base: f.base });
  assert.equal(after.result.data, "original after cancellation");
  assert.equal(originalRequests, 1);
});

test("native Network navigation removes old document routes while retaining scoped request capture", { timeout: 120000 }, async t => {
  let originalRequests = 0;
  const f = await nativeFixture(t, {
    html: "<!doctype html><title>Network navigation acceptance</title><h1>Network navigation</h1>",
    handleRequest(request, response) {
      if (request.url !== "/navigation-data") return false;
      originalRequests++;
      response.writeHead(200, { "Content-Type": "text/plain" }).end("original after navigation");
      return true;
    },
  });
  const view = await f.run(select + `
    const rule=await tab.network.route({urlPattern:context.input.base+'navigation-data'},{type:'fulfill',status:200,body:'OLD_DOCUMENT_ROUTE'});
    await tab.navigate(context.input.base+'?new-document');
    const text=await tab.evaluate("fetch('/navigation-data').then(response=>response.text())");
    const old=await tab.network.unroute(rule.id);
    return {text,old,requests:await tab.network.requests({url:'/navigation-data'})};
  `, { base: f.base });
  assert.equal(view.result.data.text, "original after navigation");
  assert.deepEqual(view.result.data.old, { removed: false });
  assert.ok(view.result.data.requests.requests.length >= 1);
  assert.equal(originalRequests, 1);
  assert.deepEqual(view.run.cleanup.unconfirmed, []);
  assert.deepEqual((await f.cleanupFacts()).owned, []);
});
