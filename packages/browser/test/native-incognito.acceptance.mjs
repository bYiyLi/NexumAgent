import assert from "node:assert/strict";
import test from "node:test";
import { once, on } from "node:events";
import { readFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "ws";
import { extensionId } from "../browser-extension/build.mjs";
import { nativeFixture } from "./helpers/native.mjs";

// Only the test-owned Chrome instance is addressed here. Chrome's native
// Extensions settings page implements this exact developerPrivate operation.
// No product code modifies a user's permission or browser profile.
async function setIncognitoPermission(fixture, allowed) {
  const port = fixture.stderr().match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/)?.[1];
  assert.ok(port, "The isolated fixture's DevTools endpoint is missing.");
  const manifest = JSON.parse(readFileSync(path.join(fixture.extension, "manifest.json"), "utf8"));
  const id = extensionId(manifest.key);
  const origin = "http://127.0.0.1:" + port;
  const address = "chrome://extensions/?id=" + id;
  const target = await (await fetch(origin + "/json/new?" + encodeURIComponent(address), {
    method: "PUT", signal: AbortSignal.timeout(3000),
  })).json();
  assert.equal(target.type, "page");
  const endpoint = new URL(target.webSocketDebuggerUrl);
  assert.equal(endpoint.protocol, "ws:");
  assert.equal(endpoint.hostname, "127.0.0.1");
  assert.equal(endpoint.port, port);
  const socket = new WebSocket(endpoint);
  socket.on("error", () => {});
  try {
    await once(socket, "open", { signal: AbortSignal.timeout(3000) });
    const replies = on(socket, "message", { signal: AbortSignal.timeout(25000) });
    try {
      socket.send(JSON.stringify({
        id: 1, method: "Runtime.evaluate", params: {
          expression: `(async()=>{
            const until=Date.now()+5000;
            while(!globalThis.chrome?.developerPrivate?.updateExtensionConfiguration && Date.now()<until)
              await new Promise(resolve=>setTimeout(resolve,50));
            if(location.protocol!=="chrome:"||location.hostname!=="extensions")throw Error("Not the owned extensions settings page");
            // The test-only unpacked extension must survive Chrome reloading it.
            await chrome.developerPrivate.updateProfileConfiguration({inDeveloperMode:true});
            if(!(await chrome.developerPrivate.getProfileConfiguration()).inDeveloperMode)throw Error("Owned test profile developer mode was not enabled");
            await chrome.developerPrivate.updateExtensionConfiguration({extensionId:${JSON.stringify(id)},incognitoAccess:${JSON.stringify(allowed)}});
            let info=await chrome.developerPrivate.getExtensionInfo(${JSON.stringify(id)});
            const reloadUntil=Date.now()+15000;
            while(info.state!=="ENABLED"&&Date.now()<reloadUntil){await new Promise(resolve=>setTimeout(resolve,100));info=await chrome.developerPrivate.getExtensionInfo(${JSON.stringify(id)});}
            return {allowed:info.incognitoAccess?.isActive,state:info.state,disableReasons:info.disableReasons,manifestErrors:(info.manifestErrors??[]).map(x=>x.message),runtimeErrors:(info.runtimeErrors??[]).map(x=>x.message)};
          })()`,
          awaitPromise: true, returnByValue: true,
        },
      }));
      for await (const [bytes] of replies) {
        const reply = JSON.parse(bytes);
        if (reply.id !== 1) continue;
        assert.equal(reply.result?.result?.value?.allowed, allowed, JSON.stringify(reply));
        assert.equal(reply.result?.result?.value?.state,"ENABLED",JSON.stringify(reply.result.result.value));
        break;
      }
    } finally { await replies.return(); }
  } finally {
    socket.terminate();
    await fetch(origin + "/json/close/" + encodeURIComponent(target.id), {
      signal: AbortSignal.timeout(3000),
    }).catch(() => {});
  }
  // Opening the owned extension UI wakes its service worker after Chrome
  // reloads the extension to apply the new native permission.
  const popup = await (await fetch(origin + "/json/new?" + encodeURIComponent(`chrome-extension://${id}/${manifest.action.default_popup}`), {method:"PUT",signal:AbortSignal.timeout(3000)})).json();
  assert.equal(popup.type,"page");
  // The subsequent owned Browser handshake is the permission proof.
  // Do not race Runtime.evaluate against the popup navigation.
  await delay(1000);
  await fetch(origin + "/json/close/" + encodeURIComponent(popup.id), {signal:AbortSignal.timeout(3000)}).catch(()=>{});
}

// Test-only native removal, outside the SDK action route. Verify the exact
// isolated worker, window and every URL before closing anything.
async function closeOwnedPrivateWindow(f, id, expectedUrls) {
  const port=f.stderr().match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/)?.[1];
  assert.ok(port);
  const manifest=JSON.parse(readFileSync(path.join(f.extension,"manifest.json"),"utf8"));
  const workerUrl="chrome-extension://"+extensionId(manifest.key)+"/worker.js";
  const targets=await(await fetch("http://127.0.0.1:"+port+"/json/list",{signal:AbortSignal.timeout(3000)})).json();
  const worker=targets.find(item=>item.type==="service_worker"&&item.url===workerUrl);
  assert.ok(worker,"The isolated extension worker is missing");
  const endpoint=new URL(worker.webSocketDebuggerUrl);
  assert.equal(endpoint.protocol,"ws:");assert.equal(endpoint.hostname,"127.0.0.1");assert.equal(endpoint.port,port);
  const socket=new WebSocket(endpoint);socket.on("error",()=>{});
  try {
    await once(socket,"open",{signal:AbortSignal.timeout(3000)});
    const replies=on(socket,"message",{signal:AbortSignal.timeout(10000)});
    try {
      const expression="(async()=>{const id="+JSON.stringify(Number(id))+",expected="+JSON.stringify(expectedUrls)+";const w=await chrome.windows.get(id,{populate:true});if(w.incognito!==true||w.tabs.length!==expected.length||!w.tabs.every(t=>t.incognito===true&&expected.includes(t.url)))throw Error('Wrong isolated window');await chrome.windows.remove(id);return true})()";
      socket.send(JSON.stringify({id:1,method:"Runtime.evaluate",params:{expression,awaitPromise:true,returnByValue:true}}));
      for await(const [bytes] of replies){const reply=JSON.parse(bytes);if(reply.id!==1)continue;assert.equal(reply.result?.result?.value,true,JSON.stringify(reply));break;}
    } finally {await replies.return();}
  } finally {socket.terminate();}
}
async function awaitPending(f,state,method){
  const deadline=Date.now()+15000;
  while(!state.operations?.items?.some(op=>op.method===method&&!op.endedAt)){
    assert.ok(state.run.endedAt===null&&Date.now()<deadline,JSON.stringify(state.run));
    state=await f.observe(state.run.runId);
  }
  return state;
}
async function awaitFinished(f,state){
  const deadline=Date.now()+30000;
  while(state.run.endedAt===null){assert.ok(Date.now()<deadline,JSON.stringify(state.run));state=await f.observe(state.run.runId);}
  assert.equal(state.run.status,"succeeded",JSON.stringify(state.run.error));
  return state.result.data;
}
const prefix = `const {createBrowserClient}=await import("@nexum-hub/browser");const client=createBrowserClient(browser);`;
const selected = prefix + `const selected=await client.browsers.get(context.input.fixtureBrowserId);`;
async function waitPermission(f, expected) {
  const until = Date.now() + 25000;
  let latest;
  while (Date.now() < until) {
    const view = await f.run(prefix + `return (await client.browsers.list()).map(({id,generation,metadata})=>({id,generation,mode:metadata?.connectionMode,allowed:metadata?.incognitoAllowed??null}));`);
    latest=view.result.data;
    const match=latest.find(item=>item.id===f.browserId&&item.allowed===expected);
    if(match)return match;
    await delay(100);
  }
  assert.fail("The matching extension never published the actual native incognito permission: "+JSON.stringify({expected,browserId:f.browserId,latest}));
}

for(const mode of ["remote","local"]) test("native MV3 incognito lifecycle and storage isolation ("+mode+")", { timeout: 180000 }, async t => {
  const f = await nativeFixture(t, {
    publicBootstrap:mode==="local",
    html: "<!doctype html><title>Native incognito fixture</title><label>Test input<input id='text'></label><button id='go' onclick=\"document.querySelector('#out').textContent=document.querySelector('#text').value\">Apply</button><output id='out'></output>",
  });
  const initial=await waitPermission(f, false);
  assert.equal(initial.mode,mode);
  const denied = await f.run(selected + `try{await selected.windows.create({incognito:true,url:context.input.base+"private"});return {code:"unexpected"};}catch(error){return {code:error.code,dispatched:error.dispatched,effect:error.effect};}`, {base:f.base});
  assert.deepEqual(denied.result.data,{code:"CAPABILITY_NOT_ALLOWED",dispatched:false,effect:"none"});
  await setIncognitoPermission(f, true);
  const authorized=await waitPermission(f, true);
  assert.equal(authorized.mode,mode);
  assert.ok(authorized.generation>initial.generation);
  const result = await f.run(selected + `
    const normalInfo=(await selected.tabs.list()).find(tab=>tab.url===context.input.base);
    if(!normalInfo||normalInfo.incognito!==false)throw Error("The ordinary fixture tab was not observed");
    const normal=await selected.tabs.get(normalInfo.id);
    await normal.playwright.evaluate("()=>{document.cookie='fixture=ordinary; path=/';localStorage.setItem('fixture','ordinary');sessionStorage.setItem('fixture','ordinary');return true}");
    const win=await selected.windows.create({incognito:true,url:context.input.base+"private",focused:true});
    if(win.incognito!==true)throw Error("The browser did not create an incognito window");
    const created=await selected.tabs.new(context.input.base+"private-second",{windowId:win.id,active:true});
    let discovered;
    const until=Date.now()+5000;
    do {discovered=(await selected.tabs.list()).find(t=>t.id===created.id&&t.incognito===true);if(!discovered)await new Promise(resolve=>setTimeout(resolve,50));}while(!discovered&&Date.now()<until);
    if(!discovered)throw Error("The private tab was not discovered");
    const privateTab=await selected.tabs.get(created.id);
    await privateTab.playwright.waitForLoadState({state:"domcontentloaded"});
    const before=await privateTab.playwright.evaluate("()=>({cookie:document.cookie,local:localStorage.getItem('fixture'),session:sessionStorage.getItem('fixture')})");
    await privateTab.playwright.evaluate("()=>{document.cookie='fixture=private; path=/';localStorage.setItem('fixture','private');sessionStorage.setItem('fixture','private');return true}");
    await privateTab.playwright.locator("#text").fill("Private input");
    await privateTab.playwright.locator("#go").click();
    const text=await privateTab.playwright.locator("#out").textContent();
    const image=await privateTab.screenshot();
    const screenshot={size:image.length,signature:Array.from(image.slice(0,8))};
    const privateAfter=await privateTab.playwright.evaluate("()=>({cookie:document.cookie,local:localStorage.getItem('fixture'),session:sessionStorage.getItem('fixture')})");
    const normalAfter=await normal.playwright.evaluate("()=>({cookie:document.cookie,local:localStorage.getItem('fixture'),session:sessionStorage.getItem('fixture')})");
    const listed=await selected.tabs.query({incognito:true});
    const normalCreated=await selected.tabs.new(context.input.base+"ordinary-default",{active:false});
    let normalCreatedInfo;
    const end=Date.now()+5000;
    do{normalCreatedInfo=(await selected.tabs.list()).find(t=>t.id===normalCreated.id);if(!normalCreatedInfo)await new Promise(resolve=>setTimeout(resolve,50));}while(!normalCreatedInfo&&Date.now()<end);
    await normalCreated.close();
    return {browserId:context.input.fixtureBrowserId,privateId:created.id,normalId:normalInfo.id,windowId:win.id,screenshot,discovered,listed:listed.map(t=>({id:t.tabId,incognito:t.incognito,windowId:t.windowId})),text,before,privateAfter,normalAfter,ordinaryDefault:normalCreatedInfo?.incognito};
  `, {base:f.base});
  const value = result.result.data;
  assert.equal(value.browserId, f.browserId);
  assert.equal(value.discovered.incognito, true);
  assert.equal(value.discovered.windowId, value.windowId);
  assert.ok(value.listed.some(t=>t.id===value.privateId&&t.incognito===true&&t.windowId===value.windowId));
  assert.equal(value.text, "Private input");
  assert.ok(value.screenshot.size>100);
  assert.ok(value.screenshot.signature[0]===255&&value.screenshot.signature[1]===216||JSON.stringify(value.screenshot.signature)===JSON.stringify([137,80,78,71,13,10,26,10]),"The native screenshot must contain image bytes");
  assert.deepEqual(value.before, {cookie:"",local:null,session:null});
  assert.deepEqual(value.privateAfter, {cookie:"fixture=private",local:"private",session:"private"});
  assert.deepEqual(value.normalAfter, {cookie:"fixture=ordinary",local:"ordinary",session:"ordinary"});
  assert.equal(value.ordinaryDefault, false);
  assert.deepEqual(result.run.cleanup.unconfirmed, []);
  // Exercise the actual Core continuation and reject handles from its old epoch.
  let handoff=await f.start(selected+`
    const ordinary=await selected.tabs.get(context.input.normalId);
    const tab=await selected.tabs.get(context.input.privateId);
    await ordinary.playwright.evaluate("()=>document.title");
    const oldLocator=tab.playwright.locator("#text");
    await tab.requestUserTakeover("user_requested");
    const errors={};
    try{await tab.title();}catch(error){errors.oldTab=error.code;}
    try{await oldLocator.fill("must not run");}catch(error){errors.oldLocator=error.code;}
    const fresh=await selected.tabs.get(context.input.privateId);
    await fresh.playwright.locator("#text").fill("Fresh private epoch");
    return {errors,value:await fresh.playwright.evaluate("()=>document.querySelector('#text').value"),normal:await ordinary.title()};
  `,{normalId:value.normalId,privateId:value.privateId});
  const handoffDeadline=Date.now()+15000;
  while(!handoff.wait){assert.ok(handoff.run.endedAt===null&&Date.now()<handoffDeadline,JSON.stringify(handoff.run));handoff=await f.observe(handoff.run.runId);}
  await f.input(handoff.run.runId,handoff.wait.waitId,{confirmed:true});
  const handoffResult=await awaitFinished(f,handoff);
  assert.deepEqual(handoffResult,{errors:{oldTab:"STALE_REF",oldLocator:"STALE_REF"},value:"Fresh private epoch",normal:"Native incognito fixture"});

  // Close the final private window while the private locator is pending.
  let closing=await f.start(selected+`
    const normal=await selected.tabs.get(context.input.normalId);
    const tab=await selected.tabs.get(context.input.privateId);
    await normal.playwright.evaluate("()=>document.title");
    let pendingCode,oldCode;
    try{await tab.playwright.locator("#absent").waitFor({state:"visible",timeoutMs:30000});pendingCode="unexpected";}catch(error){pendingCode=error.code;}
    try{await tab.title();oldCode="unexpected";}catch(error){oldCode=error.code;}
    return {pendingCode,oldCode,ordinary:await normal.title()};
  `,{normalId:value.normalId,privateId:value.privateId});
  closing=await awaitPending(f,closing,"locator.waitFor");
  await closeOwnedPrivateWindow(f,value.windowId,[f.base+"private",f.base+"private-second"]);
  const closed=await awaitFinished(f,closing);
  assert.deepEqual(closed,{pendingCode:"TARGET_GONE",oldCode:"TARGET_GONE",ordinary:"Native incognito fixture"});
  const reopened=await f.run(selected+`
    const windows=await selected.windows.getAll({populate:true});
    if(windows.some(w=>w.incognito===true))throw Error("Private windows remain after native close");
    const win=await selected.windows.create({incognito:true,url:context.input.base+"revocation",focused:true});
    const until=Date.now()+5000;let item;
    do{item=(await selected.tabs.list()).find(t=>t.windowId===win.id&&t.incognito===true);if(!item)await new Promise(r=>setTimeout(r,50));}while(!item&&Date.now()<until);
    if(!item)throw Error("Reopened private tab was not discovered");
    const tab=await selected.tabs.get(item.id);
    await tab.playwright.waitForLoadState({state:"domcontentloaded"});
    return {id:item.id,storage:await tab.playwright.evaluate("()=>({cookie:document.cookie,local:localStorage.getItem('fixture'),session:sessionStorage.getItem('fixture')})")};
  `,{base:f.base});
  assert.deepEqual(reopened.result.data.storage,{cookie:"",local:null,session:null});
  const revokedId=reopened.result.data.id;
  let revoking=await f.start(selected+`
    const tab=await selected.tabs.get(context.input.id);
    let pendingCode,oldCode;
    try{await tab.playwright.locator("#absent").waitFor({state:"visible",timeoutMs:30000});pendingCode="unexpected";}catch(error){pendingCode=error.code;}
    try{await tab.title();oldCode="unexpected";}catch(error){oldCode=error.code;}
    return {pendingCode,oldCode};
  `,{id:revokedId});
  revoking=await awaitPending(f,revoking,"locator.waitFor");
  await setIncognitoPermission(f,false);
  const unauthorized=await waitPermission(f,false);
  assert.equal(unauthorized.mode,mode);
  assert.ok(unauthorized.generation>authorized.generation);
  const interrupted=await awaitFinished(f,revoking);
  assert.ok(["UNKNOWN_RESULT","EXTENSION_OFFLINE","TARGET_GONE","INVALID_TARGET"].includes(interrupted.pendingCode),JSON.stringify(interrupted));
  assert.ok(["UNKNOWN_RESULT","EXTENSION_OFFLINE","TARGET_GONE","INVALID_TARGET","STALE_REF"].includes(interrupted.oldCode),JSON.stringify(interrupted));
  const after=await f.run(selected + `const tabs=await selected.tabs.list();let gone;try{await selected.tabs.get(context.input.id);gone=false;}catch(error){gone=error.code;}return {privateVisible:tabs.some(t=>t.incognito===true),normalVisible:tabs.some(t=>t.incognito===false),gone};`, {id:revokedId});
  assert.deepEqual(after.result.data,{privateVisible:false,normalVisible:true,gone:"TARGET_GONE"});
  t.diagnostic(JSON.stringify({mode,nativePermission:[false,true,false],normalAndPrivateIsolated:true,typedAndClicked:true,screenshotBytes:value.screenshot.size,ordinaryDefault:true,handoff:handoffResult.errors,closed,interrupted,revokedTarget:after.result.data.gone}));
});
