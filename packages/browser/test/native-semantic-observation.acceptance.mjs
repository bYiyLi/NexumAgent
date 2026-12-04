import assert from "node:assert/strict";
import test from "node:test";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { nativeFixture, select, nativeConfig } from "./helpers/native.mjs";

// These summaries describe this file's fixed test HTML, never an arbitrary
// page or complete Run result. Redaction regressions are retained as booleans.
/** @param {string} stage @param {unknown} facts */
const retainObservationFacts = (stage, facts) => {
  if (!nativeConfig.coverageDir) return;
  const content = JSON.stringify({ stage, facts }, null, 2) + "\n";
  if (Buffer.byteLength(content) > 262144) throw Error("The owned observation evidence exceeded its bound.");
  writeFileSync(path.join(nativeConfig.coverageDir, `native-observation-${stage}-${randomUUID()}.json`),
    content, { flag: "wx", mode: 0o600 });
};

const html = `<!doctype html><html><head><title>Semantic user management</title></head><body>
<nav><a href="/users?token=URL_SECRET#secret" aria-current="page">Users</a></nav>
<main id="user-management"><h1>Users</h1><form id="search-form">
<label for="username">Username</label><input id="username" name="username" placeholder="Enter username" value="initial" required>
<label for="status">Status</label><select id="status" name="status"><option value="all">All</option><option value="active">Active</option><option value="disabled">Disabled</option></select>
<input id="remember" type="checkbox"><input id="password" type="password" value="PASSWORD_SECRET"><input id="hidden" type="hidden" value="HIDDEN_SECRET"><input id="api-token" value="TOKEN_SECRET">
<button type="button" id="search-btn" disabled>Search</button></form>
<div aria-hidden="true"><button id="aria-hidden-action">Retained hidden action</button></div><div inert><button id="inert-action">Retained inert action</button></div>
<div class="flex items-center px-4"><button data-testid="add-user" onclick="document.querySelector('#ref-result').textContent='clicked'">Add user</button></div><output id="ref-result"></output>
<table id="user-table"><thead><tr><th>Username</th><th>Action</th></tr></thead><tbody>
<tr data-user-id="101" class="user-row flex" data-auth-token="ATTR_SECRET"><td>Alice</td><td><button id="edit-a">Edit</button></td></tr>
<tr data-user-id="102" class="user-row"><td>Bob</td><td><button>Edit</button></td></tr></tbody></table>
<div hidden>HIDDEN_TEXT</div><details><summary>Details</summary><p>CLOSED_DETAIL</p></details>
<div id="editor" contenteditable="true">Editable text</div><div id="open-shadow"></div><div id="closed-shadow"></div>
<iframe id="cross-frame"></iframe><iframe id="inner"></iframe>
</main><script>
document.querySelector('#cross-frame').src=location.origin.replace('127.0.0.1','localhost')+'/cross';
const inner=document.querySelector('#inner');inner.addEventListener('load',()=>{inner.contentDocument.querySelector('#nested-frame').srcdoc='<!doctype html><title>Nested</title><button id="nested-action" onclick="document.body.dataset.clicked=&quot;yes&quot;">Nested action</button>';});inner.srcdoc='<!doctype html><title>Inner</title><button id="inner-action" onclick="document.body.dataset.clicked=&quot;yes&quot;">Inner action</button><iframe id="nested-frame"></iframe>';
document.querySelector('#username').value='live-value'; document.querySelector('#status').value='active'; document.querySelector('#remember').checked=true;
document.querySelector('#open-shadow').attachShadow({mode:'open'}).innerHTML='<button id="shadow-action">Shadow action</button>';
document.querySelector('#closed-shadow').attachShadow({mode:'closed'}).innerHTML='<button id="closed-secret">CLOSED_SHADOW_SECRET</button>';
</script></body></html>`;

test("native semantic observation fuses DOM and AX, current state, frame/shadow boundaries and native image", {timeout:120000}, async t => {
  const f = await nativeFixture(t,{html,handleRequest(req,res){if(req.url!=="/cross")return false;res.writeHead(200,{"Content-Type":"text/html; charset=utf-8"});res.end('<!doctype html><title>Cross frame</title><button id="cross-action" onclick="document.body.dataset.clicked=\'yes\'">Cross action</button>');return true;}});
  const result = await f.run(select + `
    await tab.playwright.frameLocator('iframe#cross-frame').getByRole('button',{name:'Cross action',exact:true}).waitFor({state:'visible'});
    await tab.playwright.frameLocator('iframe#inner').frameLocator('iframe#nested-frame').getByRole('button',{name:'Nested action',exact:true}).waitFor({state:'visible'});
    const snapshot=await tab.semanticSnapshot();
    const {formatSemanticObservation}=await import('@nexum-hub/browser');
    const byId=id=>snapshot.nodes.find(node=>node.attributes?.id===id);
    const addUser=snapshot.nodes.find(node=>node.attributes?.['data-testid']==='add-user');
    const actualBounds=await tab.evaluate("(()=>{const r=document.querySelector('[data-testid=add-user]').getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height}})()");
    await tab.click(addUser.ref);
    const mainClick=await tab.evaluate("document.querySelector('#ref-result').textContent");
    const innerAction=byId('inner-action'),innerFrame=await tab.frame(innerAction.framePath[0]);
    await innerFrame.click(innerAction.ref);
    const innerClick=await innerFrame.locator('body').getAttribute('data-clicked');
    const crossAction=byId('cross-action'),crossFrame=await tab.frame(crossAction.framePath[0]);
    await crossFrame.click(crossAction.ref);
    const crossClick=await crossFrame.locator('body').getAttribute('data-clicked');
    const nestedAction=byId('nested-action');
    const nestedFrame=tab.playwright.frameLocator(nestedAction.framePath[0]).frameLocator(nestedAction.framePath[1]);
    await nestedFrame.locator({kind:'ref',ref:nestedAction.ref,pageVersion:snapshot.target.pageVersion}).click();
    const nestedClick=await nestedFrame.locator('body').getAttribute('data-clicked');
    return {snapshot,text:formatSemanticObservation(snapshot),actualBounds,mainClick,innerClick,crossClick,nestedClick};
  `,{base:f.base});
  const {snapshot,text,actualBounds,mainClick,innerClick,crossClick,nestedClick} = result.result.data;
  const sentinelValues = ["PASSWORD_SECRET", "HIDDEN_SECRET", "TOKEN_SECRET", "URL_SECRET", "ATTR_SECRET", "HIDDEN_TEXT", "CLOSED_DETAIL", "CLOSED_SHADOW_SECRET"];
  const serializedSnapshot = JSON.stringify(snapshot);
  if (nativeConfig.coverageDir && !sentinelValues.some(value => text.includes(value))) {
    if (Buffer.byteLength(text) > 262144) throw Error("The owned semantic text evidence exceeded its bound.");
    writeFileSync(path.join(nativeConfig.coverageDir, `native-observation-semantics-${randomUUID()}.txt`),
      text, { mode: 0o600 });
  }
  retainObservationFacts("semantic-and-frame-refs", { runId: result.run.runId, cleanup: result.run.cleanup,
    target: snapshot.target, title: snapshot.title, url: snapshot.url, warnings: snapshot.warnings,
    mainClick, innerClick, crossClick, nestedClick, actualBounds,
    sentinelLeaks: Object.fromEntries(sentinelValues.map(value => [value, serializedSnapshot.includes(value)])),
    nodes: snapshot.nodes.map(node => ({ id: node.attributes?.id, testId: node.attributes?.["data-testid"],
      tag: node.tag, role: node.role, actionable: node.actionable, ref: node.ref, bounds: node.bounds,
      frameSelector: node.frameSelector, framePath: node.framePath, states: { disabled: node.states?.disabled,
        checked: node.states?.checked, contenteditable: node.states?.contenteditable,
        valueRedacted: node.states?.valueRedacted, hrefRedacted: node.states?.hrefRedacted } })) });
  t.diagnostic(text.slice(0,5000));
  assert.equal(snapshot.title,"Semantic user management");
  assert.equal(snapshot.url,f.base);
  const byId = id=>snapshot.nodes.find(n=>n.attributes?.id===id);
  assert.equal(byId("username").states.value,"live-value");
  assert.equal(byId("username").name,"Username");
  assert.equal(byId("status").states.value,"active");
  assert.equal(byId("remember").states.checked,true);
  assert.equal(byId("search-btn").states.disabled,true);
  assert.equal(byId("search-btn").actionable,true);
  for(const id of ["aria-hidden-action","inert-action"]){
    assert.ok(byId(id),`${id} must retain its semantic row`);
    assert.equal(byId(id).actionable,undefined);
    assert.equal(byId(id).ref,undefined);
  }
  assert.equal(byId("password").states.valueRedacted,true);
  assert.equal(byId("api-token").states.valueRedacted,true);
  assert.equal(byId("editor").states.contenteditable,true);
  assert.equal(byId("edit-a").role,"button");
  assert.equal(byId("inner-action").role,"button");
  assert.equal(byId("cross-action").role,"button");
  assert.equal(byId("inner-action").actionable,true);
  assert.equal(byId("cross-action").actionable,true);
  assert.ok(byId("inner-action").ref);
  assert.ok(byId("cross-action").ref);
  assert.deepEqual(byId("inner-action").framePath,[byId("inner").frameSelector]);
  assert.deepEqual(byId("cross-action").framePath,[byId("cross-frame").frameSelector]);
  assert.match(byId("cross-frame").frameSelector,/cross-frame/);
  assert.equal(snapshot.nodes.find(n=>n.tag==="a").states.hrefRedacted,true);
  assert.ok(snapshot.nodes.some(n=>n.tag==="#shadow-root"&&n.attributes?.mode==="closed"));
  assert.ok(snapshot.warnings.includes("shadow_content_unavailable"));
  assert.match(byId("inner").frameSelector,/inner/);
  const nestedAction=byId("nested-action");
  assert.equal(nestedAction.actionable,true);
  assert.ok(nestedAction.ref);
  assert.deepEqual(nestedAction.framePath,[byId("inner").frameSelector,byId("nested-frame").frameSelector]);
  const addUser=snapshot.nodes.find(n=>n.attributes?.["data-testid"]==="add-user");
  assert.equal(addUser.actionable,true);
  assert.ok(addUser.ref);
  assert.ok(addUser.bounds.width>0&&addUser.bounds.height>0);
  for(const key of ["x","y","width","height"])assert.ok(Math.abs(addUser.bounds[key]-actualBounds[key])<1,`native bounds mismatch for ${key}`);
  assert.ok(snapshot.nodes.some(n=>n.tag==="#shadow-root"&&n.attributes?.mode==="open"));
  assert.notEqual(byId("shadow-action").locatorSupported,false);
  assert.ok(!snapshot.warnings.includes("shadow_locator_unsupported"));
  assert.doesNotMatch(JSON.stringify(snapshot),/PASSWORD_SECRET|HIDDEN_SECRET|TOKEN_SECRET|URL_SECRET|ATTR_SECRET|HIDDEN_TEXT|CLOSED_DETAIL|CLOSED_SHADOW_SECRET/);
  assert.match(text,/tr\.user-row.*data-user-id="101"/);
  assert.match(text,/button.*"Add user".*data-testid="add-user"/);
  assert.doesNotMatch(text,/px-4|items-center|backendNodeId/);
  assert.match(text,/Page Version:/);
  assert.match(text,/ref=/);
  assert.match(text,/frame-path=/);
  assert.equal(mainClick,"clicked");
  assert.equal(innerClick,"yes");
  assert.equal(crossClick,"yes");
  assert.equal(nestedClick,"yes");
  const crossRun=await f.run(select+`
    try{await tab.click(context.input.ref);return 'unexpected-success';}catch(cause){return cause.code;}
  `,{base:f.base,ref:addUser.ref});
  retainObservationFacts("cross-run-ref", { runId: crossRun.run.runId, cleanup: crossRun.run.cleanup,
    actualCode: crossRun.result.data });
  assert.equal(crossRun.result.data,"STALE_REF");
  const action = await f.run(select+`const row=tab.playwright.getByRole('row').filter({hasText:'Alice'});const edit=row.getByRole('button',{name:'Edit',exact:true});return {count:await edit.count(),frameCount:await tab.playwright.frameLocator('iframe#inner').getByRole('button',{name:'Inner action',exact:true}).count()};`,{base:f.base});
  retainObservationFacts("locator-counts", { runId: action.run.runId, cleanup: action.run.cleanup,
    count: action.result.data.count, frameCount: action.result.data.frameCount });
  assert.deepEqual(action.result.data,{count:1,frameCount:1});
  let continuation=await f.start(select+`
    const before=await tab.semanticSnapshot();
    const oldRef=before.nodes.find(node=>node.attributes?.['data-testid']==='add-user').ref;
    await tab.requestUserTakeover('user_requested');
    const fresh=await selected.tabs.get(tab.id);
    let stale;
    try{await fresh.click(oldRef);stale='unexpected-success';}catch(cause){stale=cause.code;}
    const after=await fresh.semanticSnapshot();
    await fresh.click(after.nodes.find(node=>node.attributes?.['data-testid']==='add-user').ref);
    return {stale,before:before.target.controlEpoch,after:after.target.controlEpoch,effect:await fresh.evaluate("document.querySelector('#ref-result').textContent")};
  `,{base:f.base});
  const continuationDeadline=Date.now()+60000;
  while(!continuation.wait){
    assert.ok(Date.now()<continuationDeadline && continuation.run.endedAt===null,JSON.stringify(continuation.run));
    continuation=await f.observe(continuation.run.runId);
  }
  await f.input(continuation.run.runId,continuation.wait.waitId,{confirmed:true});
  while(continuation.run.endedAt===null){
    assert.ok(Date.now()<continuationDeadline,JSON.stringify(continuation.run));
    continuation=await f.observe(continuation.run.runId);
  }
  retainObservationFacts("control-epoch", { runId: continuation.run.runId, status: continuation.run.status,
    cleanup: continuation.run.cleanup, stale: continuation.result?.data?.stale,
    before: continuation.result?.data?.before, after: continuation.result?.data?.after,
    effect: continuation.result?.data?.effect });
  assert.equal(continuation.run.status,'succeeded',JSON.stringify(continuation.run.error));
  assert.equal(continuation.result.data.stale,'STALE_REF');
  assert.notEqual(continuation.result.data.before,continuation.result.data.after);
  assert.equal(continuation.result.data.effect,'clicked');
  const staleRef=await f.run(select+`
    const current=await tab.semanticSnapshot();
    const ref=current.nodes.find(node=>node.attributes?.["data-testid"]==="add-user").ref;
    const navigation=await tab.reload();
    let stale;
    try{await tab.click(ref);stale='unexpected-success';}catch(cause){stale=cause.code;}
    return {stale,before:current.target.pageVersion,after:navigation.target.pageVersion};
  `,{base:f.base});
  retainObservationFacts("navigation-ref", { runId: staleRef.run.runId, cleanup: staleRef.run.cleanup,
    stale: staleRef.result.data.stale, before: staleRef.result.data.before, after: staleRef.result.data.after });
  assert.equal(staleRef.result.data.stale,"STALE_REF");
  assert.ok(staleRef.result.data.after>staleRef.result.data.before);
  const named = async (screenshot) => {
    let view = await f.start(undefined,{browserId:f.browserId,tabId:snapshot.target.tabId,screenshot},{scriptName:"browser/observe.js",waitMs:1000});
    const deadline=Date.now()+60000;
    while(view.run.endedAt===null){assert.ok(Date.now()<deadline);view=await f.observe(view.run.runId,100);}
    assert.equal(view.run.status,"succeeded",JSON.stringify(view.run.error));
    return view;
  };
  const textOnly=await named(false);
  retainObservationFacts("named-text", { runId: textOnly.run.runId, cleanup: textOnly.run.cleanup,
    contentTypes: textOnly.result.content.map(item => item.type),
    semanticDOMPresent: textOnly.result.content.some(item => item.type === "text" && item.text.includes("Semantic DOM")) });
  assert.deepEqual(textOnly.result.content.map(x=>x.type),["text"]);
  assert.match(textOnly.result.content[0].text,/Semantic DOM/);
  const combined=await named(true);
  const deliveredText = combined.result.content.find(item => item.type === "text")?.text;
  if (nativeConfig.coverageDir && typeof deliveredText === "string" && !sentinelValues.some(value => deliveredText.includes(value))) {
    if (Buffer.byteLength(deliveredText) > 262144) throw Error("The owned delivered text evidence exceeded its bound.");
    writeFileSync(path.join(nativeConfig.coverageDir, `native-observation-delivery-${randomUUID()}.txt`),
      deliveredText, { mode: 0o600 });
  }
  retainObservationFacts("named-combined", { runId: combined.run.runId, cleanup: combined.run.cleanup,
    contentTypes: combined.result.content.map(item => item.type),
    actualValuePresent: combined.result.content.some(item => item.type === "text" && item.text.includes("live-value")) });
  assert.deepEqual(combined.result.content.map(x=>x.type),["text","image"]);
  assert.match(combined.result.content[0].text,/live-value/);
  const rendered=await f.encoder.render(combined.result,f.resultScope(),combined.run);
  const image=rendered.content.find(x=>x.type==="image");
  if (nativeConfig.coverageDir && image?.data) {
    const bytes = Buffer.from(image.data, "base64");
    if (bytes.length > 8388608) throw Error("The owned delivered image evidence exceeded its bound.");
    const file = path.join(nativeConfig.coverageDir, `native-observation-delivery-${randomUUID()}.jpg`);
    writeFileSync(file, bytes, { mode: 0o600 });
    retainObservationFacts("named-image", { runId: combined.run.runId, mimeType: image.mimeType,
      file: path.basename(file), bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
  }
  assert.ok(image?.data);assert.equal(image.mimeType,"image/jpeg");
});

test("native observation filters, diff and off-page annotations retain actual refs and image pixels", {timeout:120000}, async t=>{
  const f=await nativeFixture(t,{html:`<!doctype html><title>Native observation projection</title><style>body{margin:30px}button{width:120px;height:32px;background:white;color:black}iframe{display:block;width:300px;height:100px}</style><main id="scope"><h1>Scoped page</h1><div><button id="inside">Inside</button></div></main><button id="outside">Outside</button><button style="position:fixed;left:-20px;top:5px;width:50px">Clipped main</button><iframe id="child" srcdoc="&lt;button id='child-action'&gt;Child action&lt;/button&gt;&lt;button style='position:absolute;left:250px;top:55px;width:180px'&gt;Clipped frame&lt;/button&gt;"></iframe>`});
  const view=await f.run(select+`
    await tab.playwright.frameLocator('#child').getByRole('button',{name:'Child action'}).waitFor({state:'visible'});
    const scoped=await tab.semanticSnapshot({scope:'#scope',interactiveOnly:true});
    const first=await tab.semanticSnapshot({diff:true});
    await tab.playwright.locator('#inside').evaluate('node=>{node.textContent="Updated inside";}');
    const second=await tab.semanticSnapshot({diff:true});
    const annotated=await tab.semanticSnapshot({screenshot:true,annotate:true});
    const annotationFacts={coverage:annotated.coverage,warnings:annotated.warnings,candidates:annotated.nodes.filter(node=>node.actionable).slice(0,16).map(node=>({name:node.name,ref:node.ref,bounds:node.bounds,framePath:node.framePath})),layout:await tab.evaluate('({width:innerWidth,height:innerHeight,scrollX,scrollY,buttons:[...document.querySelectorAll("button")].map(node=>{const r=node.getBoundingClientRect(),x=r.x+Math.min(.5,r.width/4),y=r.y+Math.min(.5,r.height/4);return {name:node.textContent,bounds:{x:r.x,y:r.y,width:r.width,height:r.height},cornerHit:document.elementFromPoint(x,y)?.id,cornerTag:document.elementFromPoint(x,y)?.tagName,radius:getComputedStyle(node).borderRadius}})})')};
    const firstLabel=annotated.annotations[0];
    const pixel=await tab.evaluate('async input=>{const bitmap=await createImageBitmap(new Blob([new Uint8Array(input.bytes)],{type:"image/jpeg"}));const canvas=new OffscreenCanvas(bitmap.width,bitmap.height);const ctx=canvas.getContext("2d");ctx.drawImage(bitmap,0,0);const scaleX=bitmap.width/innerWidth,scaleY=bitmap.height/innerHeight;const label=input.label;const x=label.bounds.x+2,y=label.bounds.y>=18?label.bounds.y-16:label.bounds.y+2;const color=[...ctx.getImageData(Math.floor(x*scaleX),Math.floor(y*scaleY),1,1).data];bitmap.close();return {width:canvas.width,height:canvas.height,color};}',{bytes:Array.from(annotated.screenshot),label:firstLabel});
    const plain=await tab.snapshot({scope:'#scope',interactiveOnly:true,maxBytes:2048});
    const maxDepth=await tab.snapshot({maxDepth:0});
    let conflict;try{await tab.snapshot({scope:'#scope',root:scoped.nodes.find(node=>node.ref).ref});}catch(error){conflict=error.code;}
    return {scoped,firstMode:first.mode,second,annotations:annotated.annotations,annotationFacts,pixel,plain,maxDepth,conflict,domLabels:await tab.evaluate('document.querySelectorAll("[data-nexum-annotation]").length')};
  `,{base:f.base});
  const data=view.result.data;
  retainObservationFacts("projection-and-pixels", { runId: view.run.runId, cleanup: view.run.cleanup,
    scopedNodeIds: data.scoped.nodes.map(node => ({ id: node.attributes?.id, ref: node.ref })),
    firstMode: data.firstMode, secondMode: data.second.mode,
    changedNames: data.second.diff?.changed?.map(change => change.after.name),
    annotations: data.annotations, annotationFacts: data.annotationFacts, pixel: data.pixel,
    conflict: data.conflict, domLabels: data.domLabels,
    maxDepthChildren: data.maxDepth.root.children.length,
    plainNames: data.plain.root.children.map(node => node.name) });
  t.diagnostic(JSON.stringify({annotations:data.annotations,annotationFacts:data.annotationFacts,pixel:data.pixel}).slice(0,16000));
  assert.ok(data.scoped.nodes.some(node=>node.attributes?.id==="inside"&&node.ref));
  assert.ok(!data.scoped.nodes.some(node=>node.attributes?.id==="outside"||node.attributes?.id==="child-action"));
  assert.equal(data.firstMode,"full");
  assert.equal(data.second.mode,"diff");
  assert.ok(data.second.diff.changed.some(change=>change.after.name==="Updated inside"));
  assert.ok(data.annotations.length>=3);
  assert.ok(!data.annotations.some(annotation=>annotation.name?.startsWith("Clipped")));
  assert.ok(data.annotations.some(annotation=>annotation.name==="Child action"&&annotation.framePath.length===1));
  assert.ok(data.pixel.width>100&&data.pixel.height>100);
  assert.ok(data.pixel.color[2]>data.pixel.color[0]+50,JSON.stringify(data.pixel));
  assert.equal(data.domLabels,0);
  assert.equal(data.conflict,"INVALID_ARGUMENT");
  assert.equal(data.maxDepth.root.children.length,0);
  assert.ok(data.plain.root.children.some(node=>node.name==="Updated inside"));
  assert.ok(!data.plain.root.children.some(node=>node.name==="Outside"));
  assert.deepEqual(view.run.cleanup.unconfirmed,[]);
  t.diagnostic(JSON.stringify({annotations:data.annotations,pixel:data.pixel}));
});
