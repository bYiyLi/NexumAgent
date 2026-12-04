import assert from "node:assert/strict";
import test from "node:test";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { nativeFixture, select, nativeConfig } from "./helpers/native.mjs";

// Only call with the explicit facts of the owned pages below. Never retain an
// entire Run, arbitrary page state, storage, headers or credentials here.
/** @param {string} scenario @param {unknown} facts */
const retainInteractionFacts = (scenario, facts) => {
  if (!nativeConfig.coverageDir) return;
  const content = JSON.stringify({ scenario, facts }, null, 2) + "\n";
  if (Buffer.byteLength(content) > 262144) throw Error("The owned interaction evidence exceeded its bound.");
  writeFileSync(path.join(nativeConfig.coverageDir, `native-v2-${scenario}-${randomUUID()}.json`),
    content, { flag: "wx", mode: 0o600 });
};

const percentile = (samples, fraction) => {
  const sorted = samples.slice().sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)];
};

const getTab = `const {createBrowserClient}=await import('@nexum-hub/browser');const selected=await createBrowserClient(browser).browsers.get(context.input.fixtureBrowserId);const tab=await selected.tabs.get(context.input.tabId);`;

const visualPosition = `() => {const layer=document.querySelector('[data-nexum-visual-layer]');if(!layer)return null;const matrix=new DOMMatrixReadOnly(layer.style.transform);return {x:matrix.m41,y:matrix.m42,state:layer.getAttribute('data-nexum-visual-state')};}`;

function ownedMacWindowSampler(pid, title) {
  const child = spawn("/usr/bin/swift", [fileURLToPath(new URL("fixtures/macos-system-pointer.swift", import.meta.url)), String(pid), title], { stdio: ["pipe", "pipe", "pipe"] });
  const lines = createInterface({ input: child.stdout }), pending = new Map();
  let serial = 0;
  const closed = new Promise(resolve => child.once("close", resolve));
  const rejectPending = error => {
    for (const item of pending.values()) { clearTimeout(item.timer); item.reject(error); }
    pending.clear();
  };
  child.on("error", rejectPending);
  child.once("close", () => rejectPending(Error("The owned OS sampler exited.")));
  child.stdin.on("error", rejectPending);
  child.stderr.resume();
  lines.on("line", line => {
    const value = JSON.parse(line), item = pending.get(value.id);
    if (!item) return;
    pending.delete(value.id); clearTimeout(item.timer); item.resolve(value);
  });
  return {
    sample(reset = false) {
      if (child.exitCode !== null || child.signalCode !== null) return Promise.reject(Error("The owned OS sampler is no longer running."));
      return new Promise((resolve, reject) => {
        const id = ++serial, timer = setTimeout(() => { pending.delete(id); reject(Error("The owned macOS window sample timed out.")); }, 10000);
        pending.set(id, { resolve, reject, timer }); child.stdin.write(`${reset ? "reset" : "sample"} ${id}\n`);
      });
    },
    async close() {
      for (const item of pending.values()) { clearTimeout(item.timer); item.reject(Error("The owned sampler closed.")); }
      pending.clear(); child.stdin.end("stop\n");
      const exited = await Promise.race([closed.then(() => true), delay(3000).then(() => false)]);
      if (!exited) { child.kill("SIGTERM"); await Promise.race([closed, delay(3000)]); }
      lines.close();
      assert.ok(child.exitCode !== null || child.signalCode !== null, "The owned OS sampler must confirm process exit.");
    },
  };
}

test("native V2 pointer positions stay independent across tabs, Runs, same-document navigation and Worker recovery", { timeout: 180000 }, async (t) => {
  assert.equal(nativeConfig.headful, true);
  const f = await nativeFixture(t, { html: "<!doctype html><title>V2 document pointer memory</title><h1>Independent document pointer positions</h1>" });
  const first = await f.run(select + `
    await selected.tabs.select(tab.id);
    await tab.cua.move({x:140,y:150});
    await tab.playwright.waitForTimeout(550);
    const other=await selected.tabs.new(context.input.base+'?second-page',{active:false});
    await other.playwright.waitForURL(context.input.base+'?second-page');
    await other.cua.move({x:450,y:170});
    return {firstId:tab.id,secondId:other.id,selectedId:(await selected.tabs.selected())?.id};
  `, { base: f.base });
  const { firstId, secondId, selectedId } = first.result.data;
  const firstPosition = await f.cleanupFacts({ visualTabId: firstId });
  const secondPosition = await f.cleanupFacts({ visualTabId: secondId });
  retainInteractionFacts("document-initial", { runId: first.run.runId, cleanup: first.run.cleanup,
    firstId, secondId, selectedId, firstVisual: firstPosition.visual, secondVisual: secondPosition.visual });
  assert.equal(selectedId, firstId);
  assert.deepEqual(firstPosition.visual?.position, { x: 140, y: 150 });
  assert.deepEqual(secondPosition.visual?.position, { x: 450, y: 170 });
  const later = await f.run(getTab + `
    const before=await tab.playwright.evaluate(${JSON.stringify(visualPosition)});
    await selected.tabs.select(tab.id);
    await tab.cua.move({x:190,y:220});
    await tab.playwright.waitForTimeout(550);
    const after=await tab.playwright.evaluate(${JSON.stringify(visualPosition)});
    return {before,after};
  `, { tabId: firstId });
  retainInteractionFacts("document-return", { runId: later.run.runId, cleanup: later.run.cleanup,
    before: later.result.data.before, after: later.result.data.after });
  assert.deepEqual({ x: later.result.data.before.x, y: later.result.data.before.y }, { x: 140, y: 150 });
  assert.deepEqual({ x: later.result.data.after.x, y: later.result.data.after.y }, { x: 190, y: 220 });
  const trajectory = await f.cleanupFacts({ visualTabId: firstId });
  retainInteractionFacts("document-trajectory", { visual: trajectory.visual });
  assert.ok(trajectory.visual.timeline.some(event => event.phase === "moving" && event.x === 140 && event.y === 150), JSON.stringify(trajectory.visual));
  assert.deepEqual((await f.cleanupFacts({ visualTabId: secondId })).visual?.position, { x: 450, y: 170 });
  await f.run(getTab + `await tab.navigate(context.input.base+'#same-document');return true;`, { tabId: firstId, base: f.base });
  const sameDocument = await f.cleanupFacts({ visualTabId: firstId });
  retainInteractionFacts("document-same", { visual: sameDocument.visual });
  assert.deepEqual(sameDocument.visual?.position, { x: 190, y: 220 });
  await f.restartWorker();
  const recovered = await f.cleanupFacts({ visualTabId: secondId });
  retainInteractionFacts("document-worker", { visual: recovered.visual });
  assert.deepEqual(recovered.visual?.position, { x: 450, y: 170 });
  await f.run(getTab + `await tab.navigate(context.input.base+'?new-document');return true;`, { tabId: firstId, base: f.base });
  const newDocument = await f.cleanupFacts({ visualTabId: firstId });
  retainInteractionFacts("document-new", { visual: newDocument.visual });
  assert.deepEqual(newDocument.visual?.position, { x: 32, y: 72 });
  assert.deepEqual((await f.cleanupFacts()).owned, []);
});

const keyboardHtml = `<!doctype html><title>V2 keyboard pointer targets</title><style>body{margin:8px}input,textarea,[contenteditable]{display:block;box-sizing:border-box;width:220px;height:35px;margin:12px 0}iframe{width:360px;height:160px}</style>
<input id="field" aria-label="First field"><textarea id="notes" aria-label="Notes"></textarea><div id="editor" contenteditable="true" role="textbox" aria-label="Rich editor"></div><div id="shadow"></div><iframe id="outer"></iframe><script>
window.mouseEvents=[];for(const type of ['mousemove','mousedown','mouseup','click'])document.addEventListener(type,event=>mouseEvents.push({type,trusted:event.isTrusted}),true);
document.querySelector('#shadow').attachShadow({mode:'open'}).innerHTML='<label for="shadow-field">Shadow field</label><input id="shadow-field" style="width:220px;height:35px">';
document.querySelector('#outer').src=location.origin.replace('127.0.0.1','localhost')+'/outer';
</script><div style="height:1600px"></div><input id="offscreen" aria-label="Offscreen field">`;

test("native V2 keyboard visual follows fields, editors, shadow and nested frames without extra mouse input", { timeout: 180000 }, async (t) => {
  const f = await nativeFixture(t, {
    html: keyboardHtml,
    handleRequest(request, response) {
      if (!["/outer", "/inner"].includes(request.url)) return false;
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end(request.url === "/outer"
        ? `<html><body style="margin:8px"><iframe id="nested" style="width:300px;height:100px"></iframe><script>document.querySelector('#nested').src=location.origin.replace('localhost','127.0.0.1')+'/inner';</script></body></html>`
        : `<html><body style="margin:8px"><input id="nested-field" aria-label="Nested field" style="width:180px;height:35px"><script>window.mouseEvents=[];for(const type of ['mousemove','mousedown','mouseup','click'])document.addEventListener(type,event=>mouseEvents.push({type,trusted:event.isTrusted}),true);</script></body></html>`);
      return true;
    },
  });
  const view = await f.run(select + `
    await selected.tabs.select(tab.id);
    const observations=[];
    const record=async selector=>{await tab.playwright.waitForTimeout(550);const point=await tab.playwright.evaluate(${JSON.stringify(visualPosition)});const rect=await tab.playwright.locator(selector).evaluate('element=>{const r=element.getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height};}');observations.push({selector,point,rect});};
    await tab.playwright.locator('#field').fill('Field');await record('#field');
    await tab.playwright.locator('#notes').pressSequentially('Notes');await record('#notes');
    await tab.playwright.locator('#editor').fill('Editor');await record('#editor');
    await tab.playwright.locator('#shadow-field').pressSequentially('Shadow');await record('#shadow-field');
    const nested=tab.playwright.frameLocator('#outer').frameLocator('#nested');
    await nested.locator('#nested-field').fill('Nested');await tab.playwright.waitForTimeout(550);
    const outer=await tab.playwright.locator('#outer').evaluate('element=>{const r=element.getBoundingClientRect();return {x:r.x+element.clientLeft,y:r.y+element.clientTop};}');
    const inner=await tab.playwright.frameLocator('#outer').locator('#nested').evaluate('element=>{const r=element.getBoundingClientRect();return {x:r.x+element.clientLeft,y:r.y+element.clientTop};}');
    const rect=await nested.locator('#nested-field').evaluate('element=>{const r=element.getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height};}');
    observations.push({selector:'nested',point:await tab.playwright.evaluate(${JSON.stringify(visualPosition)}),rect:{...rect,x:outer.x+inner.x+rect.x,y:outer.y+inner.y+rect.y}});
    await nested.locator('#nested-field').press('End');await tab.cua.type({text:' raw'});await tab.playwright.waitForTimeout(550);
    observations.push({selector:'implicit-nested-focus',point:await tab.playwright.evaluate(${JSON.stringify(visualPosition)}),rect:{...rect,x:outer.x+inner.x+rect.x,y:outer.y+inner.y+rect.y}});
    await tab.playwright.locator('#field').press('End');
    await tab.cua.type({text:' raw'});await record('#field');
    await tab.playwright.locator('#offscreen').fill('Scrolled');await record('#offscreen');
    return {tabId:tab.id,observations,values:{field:await tab.playwright.locator('#field').evaluate('e=>e.value'),notes:await tab.playwright.locator('#notes').evaluate('e=>e.value'),editor:await tab.playwright.locator('#editor').textContent(),shadow:await tab.playwright.locator('#shadow-field').evaluate('e=>e.value'),nested:await nested.locator('#nested-field').evaluate('e=>e.value'),offscreen:await tab.playwright.locator('#offscreen').evaluate('e=>e.value')},mouseEvents:await tab.playwright.evaluate('()=>window.mouseEvents'),nestedMouseEvents:await nested.locator('body').evaluate('()=>window.mouseEvents')};
  `, { base: f.base }, { timeoutMs: 150000 });
  const data = view.result.data;
  retainInteractionFacts("keyboard-targets", { runId: view.run.runId, cleanup: view.run.cleanup,
    tabId: data.tabId, values: data.values, observations: data.observations,
    mouseEvents: data.mouseEvents, nestedMouseEvents: data.nestedMouseEvents });
  assert.deepEqual(data.values, { field: "Field raw", notes: "Notes", editor: "Editor", shadow: "Shadow", nested: "Nested raw", offscreen: "Scrolled" });
  assert.deepEqual(data.mouseEvents, []);
  assert.deepEqual(data.nestedMouseEvents, []);
  for (const { selector, point, rect } of data.observations) {
    assert.ok(point && point.x >= rect.x && point.x <= rect.x + rect.width && point.y >= rect.y && point.y <= rect.y + rect.height, JSON.stringify({ selector, point, rect }));
  }
  assert.deepEqual(view.run.cleanup.unconfirmed, []);
  t.diagnostic(JSON.stringify({ keyboardTargets: data.observations.length, extraMouseEvents: 0, values: data.values }));
  if (process.env.NEXUM_BROWSER_VISUAL_PROOF) {
    const proof = await f.run(getTab + `await tab.playwright.locator('#field').press('End');await tab.playwright.waitForTimeout(550);return await tab.writeObservation({screenshot:true});`, { tabId: data.tabId });
    const rendered = await f.encoder.render(proof.result, f.resultScope(), proof.run);
    const image = rendered.content.find(item => item.type === "image");
    assert.equal(image?.mimeType, "image/jpeg");
    assert.ok(image.data);
    writeFileSync(process.env.NEXUM_BROWSER_VISUAL_PROOF, Buffer.from(image.data, "base64"));
    t.diagnostic(JSON.stringify({ visualProof: process.env.NEXUM_BROWSER_VISUAL_PROOF, bytes: Buffer.from(image.data, "base64").length }));
  }
});

test("native V2 AX text actions follow their controls while a global shortcut preserves the pointer", { timeout: 180000 }, async (t) => {
  const f = await nativeFixture(t, {
    html: `<!doctype html><title>V2 AX keyboard pointer targets</title><style>body{margin:12px}input,textarea{display:block;box-sizing:border-box;width:240px;height:38px;margin:20px 0}</style>
    <input id="ax-value" aria-label="AX value field"><textarea id="ax-type" aria-label="AX typing field"></textarea><input id="ax-key" aria-label="AX key field" value="abcd"><script>
    window.mouseEvents=[];window.keyboardEvents=[];window.inputEvents=[];
    for(const type of ['pointermove','pointerdown','pointerup','mousemove','mousedown','mouseup','click'])document.addEventListener(type,event=>mouseEvents.push({type,trusted:event.isTrusted}),true);
    for(const type of ['keydown','keyup'])document.addEventListener(type,event=>keyboardEvents.push({type,key:event.key,trusted:event.isTrusted,target:event.target.id}),true);
    document.addEventListener('input',event=>inputEvents.push({type:event.type,trusted:event.isTrusted,target:event.target.id,inputType:event.inputType??null}),true);
    </script>`,
  });
  const view = await f.run(select + `
    await selected.tabs.select(tab.id);
    const snapshot=await tab.ax.snapshot();
    /** @param {string} name */
    const index=name=>{const node=snapshot.nodes.find(node=>node.role==='textbox'&&node.name===name);if(!node)throw Error('The actual AX textbox was not observed: '+name);return node.index;};
    const value=index('AX value field'),typing=index('AX typing field'),key=index('AX key field');
    /** @type {Array<{method:string,point:unknown,rect:unknown}>} */
    const observations=[];
    /** @param {string} method @param {string} selector */
    const record=async(method,selector)=>{await tab.playwright.waitForTimeout(550);observations.push({method,point:await tab.playwright.evaluate(${JSON.stringify(visualPosition)}),rect:await tab.playwright.locator(selector).evaluate('element=>{const r=element.getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height};}')});};
    await tab.ax.setValue(value,'AX value');await record('setValue','#ax-value');
    await tab.ax.typeText(typing,'AX typed');await record('typeText','#ax-type');
    await tab.ax.pressKey(key,'End');await record('pressKey End','#ax-key');
    await tab.ax.pressKey(key,'Backspace');await record('pressKey Backspace','#ax-key');
    const axFacts=await tab.playwright.evaluate('()=>({values:{value:document.querySelector("#ax-value").value,typing:document.querySelector("#ax-type").value,key:document.querySelector("#ax-key").value},mouseEvents:window.mouseEvents,keyboardEvents:window.keyboardEvents,inputEvents:window.inputEvents})');
    await tab.ax.setValue(value,'Shortcut selection');
    await tab.ax.pressKey(value,'End');
    await tab.cua.move({x:600,y:320});await tab.playwright.waitForTimeout(550);
    const before=await tab.playwright.evaluate(${JSON.stringify(visualPosition)});
    const focusedBefore=await tab.playwright.evaluate('()=>{window.mouseEvents=[];window.keyboardEvents=[];window.inputEvents=[];return document.activeElement?.id;}');
    await tab.cua.keypress({keys:['ControlOrMeta','A']});await tab.playwright.waitForTimeout(550);
    const after=await tab.playwright.evaluate(${JSON.stringify(visualPosition)});
    const shortcut=await tab.playwright.evaluate('()=>{const node=document.activeElement;return {focused:node?.id,value:node?.value,selectionStart:node?.selectionStart,selectionEnd:node?.selectionEnd,mouseEvents:window.mouseEvents,keyboardEvents:window.keyboardEvents,inputEvents:window.inputEvents};}');
    if(shortcut===null||typeof shortcut!=='object'||Array.isArray(shortcut)||
      !('focused' in shortcut)||typeof shortcut.focused!=='string'||
      !('value' in shortcut)||typeof shortcut.value!=='string'||
      !('selectionStart' in shortcut)||typeof shortcut.selectionStart!=='number'||!Number.isInteger(shortcut.selectionStart)||
      !('selectionEnd' in shortcut)||typeof shortcut.selectionEnd!=='number'||!Number.isInteger(shortcut.selectionEnd)||
      !('mouseEvents' in shortcut)||!Array.isArray(shortcut.mouseEvents)||
      !('keyboardEvents' in shortcut)||!Array.isArray(shortcut.keyboardEvents)||
      !('inputEvents' in shortcut)||!Array.isArray(shortcut.inputEvents))throw Error('The actual global shortcut facts have an invalid shape');
    return {observations,axFacts,shortcut:{...shortcut,focusedBefore,before,after}};
  `, { base: f.base }, { timeoutMs: 150000 });
  const { observations, axFacts, shortcut } = view.result.data;
  retainInteractionFacts("ax-global", { runId: view.run.runId, cleanup: view.run.cleanup,
    observations, values: axFacts.values, mouseEvents: axFacts.mouseEvents,
    keyboardEvents: axFacts.keyboardEvents, inputEvents: axFacts.inputEvents,
    shortcut: { focusedBefore: shortcut.focusedBefore, focused: shortcut.focused, value: shortcut.value,
      selectionStart: shortcut.selectionStart, selectionEnd: shortcut.selectionEnd,
      before: shortcut.before, after: shortcut.after, mouseEvents: shortcut.mouseEvents,
      keyboardEvents: shortcut.keyboardEvents, inputEvents: shortcut.inputEvents } });
  assert.deepEqual(axFacts.values, { value: "AX value", typing: "AX typed", key: "abc" });
  assert.deepEqual(axFacts.mouseEvents, []);
  assert.equal(observations.length, 4);
  for (const { method, point, rect } of observations)
    assert.ok(point && point.x >= rect.x && point.x <= rect.x + rect.width && point.y >= rect.y && point.y <= rect.y + rect.height,
      JSON.stringify({ method, point, rect }));
  assert.ok(axFacts.inputEvents.some(event => event.target === "ax-type" && event.trusted));
  assert.ok(axFacts.keyboardEvents.some(event => event.target === "ax-key" && event.type === "keydown" && event.key === "Backspace" && event.trusted));
  assert.ok(axFacts.keyboardEvents.every(event => event.trusted));
  assert.equal(shortcut.focusedBefore, "ax-value");
  assert.equal(shortcut.focused, "ax-value");
  assert.equal(shortcut.value, "Shortcut selection");
  assert.equal(shortcut.selectionStart, 0);
  assert.equal(shortcut.selectionEnd, shortcut.value.length);
  assert.deepEqual({ x: shortcut.before?.x, y: shortcut.before?.y }, { x: 600, y: 320 });
  assert.deepEqual({ x: shortcut.after?.x, y: shortcut.after?.y }, { x: 600, y: 320 });
  assert.deepEqual(shortcut.mouseEvents, []);
  assert.deepEqual(shortcut.inputEvents, []);
  assert.ok(shortcut.keyboardEvents.some(event => event.type === "keydown" && event.key.toLowerCase() === "a"));
  assert.ok(shortcut.keyboardEvents.every(event => event.trusted));
  assert.deepEqual(view.run.cleanup.unconfirmed, []);
  assert.deepEqual((await f.cleanupFacts()).owned, []);
  t.diagnostic(JSON.stringify({ axKeyboardTargets: observations.length, extraMouseEvents: 0,
    globalShortcutPointerPreserved: true, actualValues: axFacts.values }));
});

test("native V2 background click, double click, hover and drag preserve the selected tab and trusted event sequence", { timeout: 180000 }, async (t) => {
  const f = await nativeFixture(t, {
    html: `<!doctype html><title>V2 background actions</title><style>body{margin:8px}button{display:block;width:180px;height:45px}#pad{margin-top:30px;width:280px;height:90px;background:lightblue;touch-action:none}</style><button id="action">Background action</button><div id="pad">Drag surface</div><script>
    window.facts=[];window.clicks=0;window.doubles=0;window.dragMoves=0;window.dragEnded=false;
    for(const type of ['mousemove','mousedown','mouseup','click','dblclick'])document.addEventListener(type,event=>facts.push({type,trusted:event.isTrusted,buttons:event.buttons,x:event.clientX,y:event.clientY}),true);
    const action=document.querySelector('#action');action.onclick=()=>clicks++;action.ondblclick=()=>doubles++;
    const pad=document.querySelector('#pad');pad.onpointerdown=event=>{pad.setPointerCapture(event.pointerId);};pad.onpointermove=event=>{if(event.buttons===1)dragMoves++;};pad.onpointerup=()=>dragEnded=true;
    </script>`,
  });
  const result = await f.run(select + `
    await selected.tabs.select(tab.id);
    const target=await selected.tabs.new(context.input.base+'?background-actions');
    await target.playwright.waitForURL(context.input.base+'?background-actions');
    const selectedBefore=(await selected.tabs.selected())?.id;
    const snapshot=await target.semanticSnapshot();const button=snapshot.nodes.find(node=>node.attributes?.id==='action');if(!button?.ref)throw Error('The button has no actual Ref');
    await target.hover(button.ref);
    await target.playwright.locator('#action').click({timeoutMs:15000});
    await target.playwright.locator('#action').dblclick({timeoutMs:15000});
    const rect=await target.playwright.locator('#pad').evaluate('element=>{const r=element.getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height};}');
    await target.cua.drag({path:[{x:rect.x+25,y:rect.y+40},{x:rect.x+70,y:rect.y+25},{x:rect.x+150,y:rect.y+55},{x:rect.x+240,y:rect.y+40}]});
    return {selectedBefore,selectedAfter:(await selected.tabs.selected())?.id,originalId:tab.id,actual:await target.playwright.evaluate('()=>({clicks,doubles,dragMoves,dragEnded,facts,visibility:document.visibilityState})')};
  `, { base: f.base }, { timeoutMs: 150000 });
  const { selectedBefore, selectedAfter, originalId, actual } = result.result.data;
  retainInteractionFacts("background-events", { runId: result.run.runId, cleanup: result.run.cleanup,
    selectedBefore, selectedAfter, originalId, clicks: actual.clicks, doubles: actual.doubles,
    dragMoves: actual.dragMoves, dragEnded: actual.dragEnded, visibility: actual.visibility,
    events: actual.facts });
  assert.equal(selectedBefore, originalId);
  assert.equal(selectedAfter, originalId);
  assert.equal(actual.visibility, "hidden");
  assert.equal(actual.clicks, 3);
  assert.equal(actual.doubles, 1);
  assert.equal(actual.dragEnded, true);
  assert.ok(actual.dragMoves >= 3, JSON.stringify(actual));
  assert.ok(actual.facts.every(event => event.trusted), JSON.stringify(actual));
  const clickSequence = actual.facts.filter(event => ["mousedown", "mouseup", "click", "dblclick"].includes(event.type)).map(event => event.type);
  assert.deepEqual(clickSequence.slice(0, 10), ["mousedown", "mouseup", "click", "mousedown", "mouseup", "click", "mousedown", "mouseup", "click", "dblclick"]);
  assert.deepEqual(result.run.cleanup.unconfirmed, []);
  assert.deepEqual((await f.cleanupFacts()).owned, []);
  t.diagnostic(JSON.stringify({ background: true, trustedClicks: actual.clicks, trustedDragMoves: actual.dragMoves, selectedTabPreserved: true }));
});

test("native V2 cancellation stops a live visual trajectory and never reaches the following click", { timeout: 120000 }, async (t) => {
  const moving = Promise.withResolvers();
  const f = await nativeFixture(t, {
    html: `<!doctype html><title>V2 visual cancellation</title><button id="later" onclick="window.clicks++">Must stay unclicked</button><script>
    window.clicks=0;window.observeCancel=false;let reported=false;
    new MutationObserver(()=>{const layer=document.querySelector('[data-nexum-visual-layer]');if(observeCancel&&!reported&&layer?.getAttribute('data-nexum-visual-state')==='moving'){reported=true;fetch('/v2-moving');}}).observe(document.documentElement,{subtree:true,attributes:true,childList:true});
    </script>`,
    handleRequest(request, response) {
      if (request.url !== "/v2-moving") return false;
      response.writeHead(204).end();
      moving.resolve();
      return true;
    },
  });
  assert.equal(nativeConfig.headful, true, "Live visual cancellation needs a real foreground window.");
  console.log(JSON.stringify({ readyForNativeFocus: true, title: "V2 visual cancellation", url: f.base }));
  const setup = await f.run(select + `
    await selected.tabs.select(tab.id);
    const native=await selected.management.tabs.get(tab.id);
    let window;const deadline=Date.now()+45000;
    do{window=(await selected.management.windows.getAll()).find(item=>item.id===native.windowId);if(window?.focused)break;await new Promise(resolve=>setTimeout(resolve,250));}while(Date.now()<deadline);
    const document=await tab.evaluate('()=>({visibility:document.visibilityState,reducedMotion:matchMedia("(prefers-reduced-motion: reduce)").matches})');
    if(!window?.focused||document.visibility!=='visible'||document.reducedMotion)return {preparationFailed:true,window,document};
    await tab.cua.move({x:40,y:80});await tab.playwright.waitForTimeout(550);
    await tab.playwright.evaluate('()=>{window.observeCancel=true;return true;}');return {tabId:tab.id,window,document};`, { base: f.base }, { timeoutMs: 60000 });
  retainInteractionFacts("cancel-preparation", setup.result.data);
  assert.notEqual(setup.result.data.preparationFailed, true, "BLOCKED: live cancellation needs an observed focused, visible window without reduced motion: " + JSON.stringify(setup.result.data));
  const cancelTabId = setup.result.data.tabId;
  const pending = await f.start(getTab + `await tab.cua.move({x:650,y:220});await tab.playwright.locator('#later').click();return true;`, { tabId: cancelTabId });
  await Promise.race([moving.promise, delay(15000).then(() => { throw Error("The actual visual trajectory never started."); })]);
  f.cancel(pending.run.runId);
  let stopped = await f.observe(pending.run.runId);
  const deadline = Date.now() + 15000;
  while (stopped.run.endedAt === null) {
    assert.ok(Date.now() < deadline, "Cancelled input did not finish actual cleanup.");
    stopped = await f.observe(pending.run.runId);
  }
  retainInteractionFacts("cancel-outcome", { runId: stopped.run.runId, status: stopped.run.status,
    cleanup: stopped.run.cleanup });
  assert.equal(stopped.run.status, "cancelled");
  assert.deepEqual(stopped.run.cleanup.unconfirmed, []);
  const first = await f.cleanupFacts({ visualTabId: cancelTabId });
  await delay(600);
  const last = await f.cleanupFacts({ visualTabId: cancelTabId });
  retainInteractionFacts("cancel-position", { firstVisual: first.visual, lastVisual: last.visual,
    owned: last.owned });
  assert.equal(last.visual?.hasCurrent, false);
  assert.deepEqual(last.visual?.position, first.visual?.position);
  const actual = await f.run(getTab + `return await tab.playwright.evaluate('()=>window.clicks');`, { tabId: cancelTabId });
  retainInteractionFacts("cancel-effect", { runId: actual.run.runId, cleanup: actual.run.cleanup,
    actualClicks: actual.result.data });
  assert.equal(actual.result.data, 0);
  assert.deepEqual(last.owned, []);
  t.diagnostic(JSON.stringify({ cancelledVisualPosition: last.visual?.position, laterClicks: actual.result.data }));
});

for (const scenario of ["unfocused", "minimized"]) {
  test(`native V2 ${scenario} window retains its actual native state during trusted input`, { timeout: 180000 }, async (t) => {
    assert.equal(nativeConfig.headful, true);
    const title = `V2 ${scenario} native acceptance ${Date.now()}`;
    const minimizeUI = scenario === "minimized" && nativeConfig.minimizeUI === true;
    const systemWindow = scenario === "minimized" && process.platform === "darwin";
    // nativeFixture starts its owned local Chrome binary; this selects only
    // the test expectation, never the product's native-platform decision.
    const expectDenied = process.platform === "linux";
    const marker = "nexum-native-window-input-" + randomUUID();
    let windowSampler, minimizeReady = false;
    t.after(async () => { await windowSampler?.close(); });
    const f = await nativeFixture(t, {
      html: `<!doctype html><title>${title}</title><button id='action' data-clicks='0' onclick='this.dataset.clicks=String(Number(this.dataset.clicks)+1)'>Safe window action</button><script>
      window.pointerFacts=[];window.pointerOverflow=false;
      for(const type of ['mousemove','mousedown','mouseup','click'])document.addEventListener(type,event=>{if(pointerFacts.length<64)pointerFacts.push({type,trusted:event.isTrusted});else pointerOverflow=true;},true);
      </script>`,
      handleRequest(request, response) {
        if (request.url === "/owned-minimize-ready" && minimizeUI) {
          if (!minimizeReady) { minimizeReady = true; console.log(JSON.stringify({ readyForNativeMinimize: true, title, url: f.base })); }
          response.writeHead(200).end("ready");
          return true;
        }
        if (!systemWindow) return false;
        if (!request.url?.startsWith("/owned-window-state")) return false;
        void windowSampler.sample(request.url.includes("reset=1")).then(value => {
          response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(value));
        }, () => response.writeHead(503).end("unavailable"));
        return true;
      },
    });
    if (systemWindow) {
      windowSampler = ownedMacWindowSampler(f.processId, title);
      const first = await windowSampler.sample();
      assert.equal(first.targetWindowStatus, "observed", "The exact owned Chrome PID/title must be observed before the test.");
      assert.equal(first.targetPid, f.processId);
    }
    const sampler = await f.nativeDispatchSampler(marker);
    let result, proof;
    try {
    const installed = await sampler.command({ action: "begin", label: "background:0", tabId: null });
    assert.equal(installed.installed, true);
    assert.equal(installed.overflow, false);
    result = await f.run(select + `
      const native=await selected.management.tabs.get(tab.id);
      if(typeof native.windowId!=='string')throw Error('The owned native tab has no window identity');
      const windowId=native.windowId;
      const before=(await selected.management.windows.getAll()).find(window=>window.id===windowId);
      if(!before)throw Error('The owned native window was not observed');
      const readSystem=async(reset=false)=>await tab.playwright.evaluate('reset=>fetch("/owned-window-state"+(reset?"?reset=1":"")).then(response=>{if(!response.ok)throw Error("Owned OS observation unavailable");return response.json();})',reset);
      if(context.input.systemWindow)await readSystem();
      if(context.input.minimizeUI)await tab.playwright.evaluate('()=>fetch("/owned-minimize-ready").then(response=>{if(!response.ok)throw Error("Owned readiness unavailable");return true;})');
      let spare;
      try{
        if(context.input.scenario==='unfocused'){
          spare=await selected.tabs.new(context.input.base+'?spare-window',{active:false});
          await selected.management.windows.create({tabId:spare.id,focused:true});
        }
        /** @type {{state?:'minimized',focused?:boolean}} */
        const requested=context.input.scenario==='minimized'?{state:'minimized'}:{focused:false};
        const changed=context.input.minimizeUI?null:await selected.management.windows.update(windowId,requested);
        let prepared=before,systemBefore;const deadline=Date.now()+(context.input.minimizeUI?120000:3000);
        const matches=()=>context.input.systemWindow?systemBefore?.targetWindowStatus==='observed'&&systemBefore.targetPid===context.input.processId&&systemBefore.targetMinimized===true:context.input.scenario==='minimized'?prepared.state==='minimized':prepared.focused===false;
        do{const current=(await selected.management.windows.getAll()).find(window=>window.id===windowId);if(!current)throw Error('The owned native window disappeared');prepared=current;if(context.input.systemWindow)systemBefore=await readSystem();if(matches())break;await new Promise(resolve=>setTimeout(resolve,25));}while(Date.now()<deadline);
        if(!matches()||(context.input.expectDenied&&prepared.focused!==false))return {windowPreparationFailed:true,requested,changed,prepared,systemBefore};
        await tab.playwright.evaluate('()=>{window.pointerFacts=[];window.pointerOverflow=false;return true;}');
        if(context.input.systemWindow){systemBefore=await readSystem(true);if(!matches())return {windowPreparationFailed:true,requested,changed,prepared,systemBefore};}
        let error=null;
        try{await tab.playwright.locator('#action').click({timeoutMs:15000});}
        catch(cause){error={
          code:cause!==null&&typeof cause==='object'&&'code' in cause&&typeof cause.code==='string'?cause.code:null,
          reason:cause!==null&&typeof cause==='object'&&'reason' in cause&&typeof cause.reason==='string'?cause.reason:null,
          dispatched:cause!==null&&typeof cause==='object'&&'dispatched' in cause&&typeof cause.dispatched==='boolean'?cause.dispatched:null,
          effect:cause!==null&&typeof cause==='object'&&'effect' in cause&&typeof cause.effect==='string'?cause.effect:null,
        };}
        const after=(await selected.management.windows.getAll()).find(window=>window.id===windowId);
        const systemAfter=context.input.systemWindow?await readSystem():null;
        return {requested,changed,prepared,after,error,systemBefore,systemAfter,clicks:await tab.playwright.locator('#action').getAttribute('data-clicks'),page:await tab.playwright.evaluate('()=>({events:window.pointerFacts,overflow:window.pointerOverflow})')};
      }finally{
        try{await selected.management.windows.update(windowId,{state:before.state,focused:false});}
        finally{if(spare)await spare.close();}
      }
    `, { base: f.base, scenario, minimizeUI, expectDenied, systemWindow, processId: f.processId }, { timeoutMs: 160000 });
    await sampler.command({ action: "end", label: "background:0" });
    } finally {
      try { proof = await sampler.close(); }
      finally {
        const facts = result?.result.data;
        retainInteractionFacts(`window-${scenario}`, { runId: result?.run.runId, cleanup: result?.run.cleanup,
          manualUI: minimizeUI, expectDenied, localPlatform: process.platform, windowPreparationFailed: facts?.windowPreparationFailed,
          requested: facts?.requested,
          changed: facts?.changed && { id: facts.changed.id, focused: facts.changed.focused, state: facts.changed.state },
          prepared: facts?.prepared && { id: facts.prepared.id, focused: facts.prepared.focused, state: facts.prepared.state },
          after: facts?.after && { id: facts.after.id, focused: facts.after.focused, state: facts.after.state },
          clicks: facts?.clicks, error: facts?.error, page: facts?.page,
          systemBefore: facts?.systemBefore, systemAfter: facts?.systemAfter,
          sampler: { restored: proof?.restored ?? null, overflow: proof?.overflow ?? null, scopes: proof?.scopes } });
      }
    }
    t.diagnostic(JSON.stringify({ nativeWindowScenario: scenario, facts: result.result.data }));
    const data = result.result.data;
    assert.equal(data.windowPreparationFailed, undefined, JSON.stringify(data));
    assert.equal(proof.restored, true, "The original native debugger API must be restored.");
    assert.equal(proof.overflow, false);
    const scopes = proof.scopes.filter(scope => scope.label === "background:0");
    assert.equal(scopes.length, 1);
    assert.equal(scopes[0].tabId, null, "The fresh fixture must observe every native target, including cleanup.");
    assert.equal(data.page.overflow, false, "The owned page event record overflowed.");
    if (expectDenied) {
      assert.equal(data.error?.code, "CAPABILITY_NOT_ALLOWED");
      // Core intentionally omits untrusted package reasons. The component's
      // exact diagnostic is covered by the guard tests, not this SDK boundary.
      assert.equal(data.error?.reason, null);
      assert.equal(data.error.dispatched, false);
      assert.equal(data.error.effect, "none");
      assert.equal(data.clicks, "0");
      assert.deepEqual(data.page.events.filter(event => ["mousedown", "mouseup", "click"].includes(event.type)), []);
      assert.equal(scopes[0].methods.find(item => item.method === "Input.dispatchMouseEvent")?.calls ?? 0, 0,
        "A denied Linux action must dispatch zero native mouse events on every target.");
      assert.equal(scopes[0].input.reduce((count, item) => count + item.calls, 0), 0,
        "A denied Linux click must send no native input before its mouse press.");
    } else {
      assert.equal(data.error, null);
      assert.equal(data.clicks, "1");
      assert.ok(data.page.events.some(event => event.type === "click" && event.trusted));
    }
    assert.equal(data.after.focused, data.prepared.focused);
    assert.equal(data.after.state, data.prepared.state);
    if (systemWindow) {
      assert.equal(data.systemBefore.targetMinimized, true);
      assert.equal(data.systemAfter.targetMinimized, true, "The exact native macOS window must remain minimized after input.");
      assert.equal(data.systemAfter.targetPid, f.processId);
      const hardware = data.systemBefore.hidMoves !== data.systemAfter.hidMoves || data.systemBefore.hidDrags !== data.systemAfter.hidDrags;
      if (!hardware) {
        assert.equal(data.systemBefore.x, data.systemAfter.x);
        assert.equal(data.systemBefore.y, data.systemAfter.y);
        assert.equal(data.systemBefore.frontmostPid, data.systemAfter.frontmostPid);
        assert.equal(data.systemAfter.focusedWindowMatchesBaseline, true);
      }
    } else for (const [key, value] of Object.entries(data.requested)) assert.equal(data.after[key], value);
    assert.deepEqual(result.run.cleanup.unconfirmed, []);
    assert.deepEqual((await f.cleanupFacts()).owned, []);
  });
}

test("native V2 pointer latency records comparable foreground and background samples", { timeout: 360000 }, async (t) => {
  const marker = "nexum-native-dispatch-" + randomUUID();
  let sampler;
  const f = await nativeFixture(t, {
    handleRequest(request, response) {
      if (!request.url.startsWith("/" + marker + "/")) return false;
      const url = new URL(request.url, "http://127.0.0.1"), action = url.pathname.split("/").at(-1);
      const label = url.searchParams.get("label"), tabId = url.searchParams.get("tab");
      void (async () => {
        assert.ok(sampler, "The native dispatch sampler is not installed.");
        assert.ok(["begin", "end", "cleanup"].includes(action));
        const state = await sampler.command(action === "cleanup" ? { action: "begin", label: "cleanup", tabId: null } : { action, label, ...(action === "begin" ? { tabId } : {}) });
        assert.equal(state.installed, true, "The original Worker changed during native sampling.");
        assert.equal(state.overflow, false, "Native sampling overflowed; counts are unknown.");
        response.writeHead(200, { "Content-Type": "application/json" }).end('{"ok":true}');
      })().catch(() => { if (!response.headersSent) response.writeHead(500); response.end('{"ok":false}'); });
      return true;
    },
    html: `<!doctype html><title>V2 pointer latency</title><style>body{margin:0}button{position:absolute;width:100px;height:50px;top:130px}#left{left:40px}#right{left:600px}</style><button id="left">Left</button><button id="right">Right</button><script>
    window.facts=[];for(const type of ['mousemove','mousedown','mouseup','click'])document.addEventListener(type,event=>facts.push({type,trusted:event.isTrusted,x:event.clientX,y:event.clientY}),true);
    </script>`,
  });
  sampler = await f.nativeDispatchSampler(marker);
  let proof, result;
  try {
  result = await f.run(select + `
    await selected.tabs.select(tab.id);
    await selected.visibility.set(false);
    const background=await selected.tabs.new(context.input.base+'?performance-background',{active:false});
    await background.playwright.waitForURL(context.input.base+'?performance-background');
    const samples=[];
    const mark=async(target,action,label)=>{const url=context.input.counter+action+'?label='+encodeURIComponent(label)+'&tab='+encodeURIComponent(target.id);const value=await target.playwright.evaluate('async url=>{const response=await fetch(url);if(!response.ok)throw Error("Native counter marker failed");return await response.json();}',url);if(!value.ok)throw Error('Native counter marker failed');};
    for(const [mode,target] of [['foreground',tab],['background',background]]){
      // Keep all measured clicks at the same 560px distance. Preparation is
      // outside every sampler scope and elapsed-time sample in both variants.
      await target.cua.move({x:90,y:155});
      await target.playwright.waitForTimeout(550);
      for(let index=0;index<8;index++){
        await target.playwright.evaluate('() => {window.facts=[];return true;}');
        await mark(target,'begin',mode+':'+index);
        const began=Date.now();
        let error;try{await target.playwright.locator(index%2===0?'#right':'#left').click({timeoutMs:12000});}catch(cause){error=cause.code;}
        const elapsed=Date.now()-began;
        await mark(target,'end',mode+':'+index);
        const facts=await target.playwright.evaluate('() => window.facts');
        samples.push({mode,elapsed,error:error??null,moves:facts.filter(event=>event.type==='mousemove'&&event.trusted).length,clicks:facts.filter(event=>event.type==='click'&&event.trusted).length});
      }
    }
    await mark(tab,'cleanup','cleanup');
    return {samples,selectedId:(await selected.tabs.selected())?.id,originalId:tab.id};
  `, { base: f.base, counter: f.base + marker + "/" }, { timeoutMs: 330000 });
  await sampler.command({ action: "end", label: "cleanup" });
  } finally {
    let closeFailed = false, closeFailure;
    try { proof = await sampler.close(); }
    catch (error) { closeFailed = true; closeFailure = error; }
    // Persist after all measured scopes have ended, including partial/unknown
    // outcomes which the success-only structured reporter deliberately rejects.
    try {
      retainInteractionFacts("latency", { runId: result?.run.runId, cleanup: result?.run.cleanup,
        samples: result?.result?.data?.samples, selectedId: result?.result?.data?.selectedId,
        originalId: result?.result?.data?.originalId, samplerCloseFailed: closeFailed,
        restored: proof?.restored ?? null, overflow: proof?.overflow ?? null,
        scopes: proof?.scopes, totals: proof?.totals, methods: proof?.methods, input: proof?.input, probe: proof?.probe });
    } finally { if (closeFailed) throw closeFailure; }
  }
  assert.equal(proof.restored, true, "The original native API method was not restored; counts are unknown.");
  assert.equal(proof.overflow, false, "The native API sample overflowed; counts are unknown.");
  const { samples, selectedId, originalId } = result.result.data;
  assert.equal(samples.length, 16);
  for (const mode of ["foreground", "background"]) {
    const matching = samples.filter(sample => sample.mode === mode);
    const durations = matching.map(sample => sample.elapsed);
    const nativeApi = matching.map((_sample, index) => proof.scopes.find(scope => scope.label === mode + ":" + index));
    assert.ok(nativeApi.every(Boolean), "The sampler did not retain every exact target window.");
    t.diagnostic(JSON.stringify({ pointerLatency: mode, count: matching.length, p50Ms: percentile(durations, 0.5), p95Ms: percentile(durations, 0.95), nativeMoves: matching.map(sample => sample.moves), timeouts: matching.filter(sample => sample.error === "TIMEOUT").length, errors: matching.filter(sample => sample.error), samples: durations, nativeApi }));
  }
  t.diagnostic(JSON.stringify({ nativeDispatchSummary: { totals: proof.totals, methods: proof.methods, input: proof.input, probe: proof.probe, cleanup: proof.scopes.find(scope => scope.label === "cleanup"), restored: proof.restored, overflow: proof.overflow } }));
  assert.equal(selectedId, originalId);
  for (const sample of samples) { assert.equal(sample.error, null, JSON.stringify(sample)); assert.equal(sample.clicks, 1, JSON.stringify(sample)); }
  assert.deepEqual(result.run.cleanup.unconfirmed, []);
});
