import assert from "node:assert/strict";
import { lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { on, once } from "node:events";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "ws";
import { extensionId } from "../browser-extension/build.mjs";
import { nativeConfig, nativeFixture, select } from "./helpers/native.mjs";

test(
  "native Tab focus hover keyboard and scroll aliases produce actual events, coordinates and fixed-ref rejection",
  { timeout: 60000 },
  async (t) => {
    const f = await nativeFixture(t, {
      html: '<!doctype html><title>Native Tab alias facts</title><style>body{height:3200px}button,input{display:block;margin:20px}</style><label for="field">Alias field</label><input id="field"><button id="hover">Alias hover</button><script>window.receipts=[];document.querySelector("#hover").addEventListener("mouseenter",event=>receipts.push({type:"mouseenter",trusted:event.isTrusted}));for(const type of ["keydown","keyup"])document.querySelector("#field").addEventListener(type,event=>receipts.push({type,key:event.key,shift:event.shiftKey,trusted:event.isTrusted}));</script>',
    });
    const view = await f.run(
      select +
        `
const snapshot=await tab.snapshot(),nodes=[];const visit=node=>{nodes.push(node);for(const child of node.children??[])visit(child);};visit(snapshot.root);
const field=nodes.find(node=>node.role==='textbox'&&node.name==='Alias field'),hover=nodes.find(node=>node.role==='button'&&node.name==='Alias hover');if(!field||!hover)throw Error('The actual alias refs were not observed');
const actions=[];actions.push(await tab.hover(hover.ref));const hovered=await tab.evaluate('document.querySelector("#hover").matches(":hover")');
actions.push(await tab.focus(field.ref));const focused=await tab.evaluate('document.activeElement.id');
actions.push(await tab.keyboardDown('Shift'));actions.push(await tab.keyboardUp('Shift'));
actions.push(await tab.scroll({x:0,y:240}));const position=await tab.evaluate('({x:scrollX,y:scrollY})'),receipts=await tab.evaluate('window.receipts');
await tab.evaluate('() => {document.querySelector("#field").remove();const replacement=document.createElement("input");replacement.id="field";replacement.dataset.kind="replacement";document.body.append(replacement);return true;}');
let stale;try{await tab.focus(field.ref);}catch(error){stale=error.code;}const replacementFocused=await tab.evaluate('document.activeElement.dataset.kind??null');
return {hovered,focused,position,receipts,actions,stale,replacementFocused,tabId:tab.id};`,
      { base: f.base },
    );
    const data = view.result.data;
    assert.equal(data.hovered, true);
    assert.equal(data.focused, "field");
    assert.deepEqual(data.position, { x: 0, y: 240 });
    assert.ok(
      data.receipts.some(
        (event) => event.type === "mouseenter" && event.trusted,
      ),
    );
    assert.deepEqual(
      data.receipts.filter((event) => event.type !== "mouseenter"),
      [
        { type: "keydown", key: "Shift", shift: true, trusted: true },
        { type: "keyup", key: "Shift", shift: false, trusted: true },
      ],
    );
    assert.equal(data.actions.length, 5);
    assert.equal(
      new Set(data.actions.map((action) => action.operationId)).size,
      5,
    );
    for (const action of data.actions) {
      assert.equal(action.ok, true);
      assert.equal(action.target.tabId, data.tabId);
      assert.ok(action.operationId);
    }
    assert.equal(data.stale, "STALE_REF");
    assert.equal(data.replacementFocused, null);
    assert.deepEqual(view.run.cleanup.unconfirmed, []);
    const native = await f.cleanupFacts();
    assert.deepEqual(native.owned, [], JSON.stringify(native));
    t.diagnostic(
      JSON.stringify({
        hovered: data.hovered,
        focused: data.focused,
        position: data.position,
        receipts: data.receipts,
        stale: data.stale,
        actions: data.actions.length,
      }),
    );
  },
);

const interactive = `<!doctype html><html><head><title>Native action families</title><style>body{margin:8px}#pad{width:240px;height:70px;background:lightblue;user-select:none}#scroll{width:240px;height:80px;overflow:auto}#inside{height:600px}#spacer{height:1500px}</style></head><body>
<label for="field">Action field</label><input id="field" value="initial"><button id="button" onclick="this.dataset.clicks=String(Number(this.dataset.clicks||0)+1)" ondblclick="this.dataset.doubles=String(Number(this.dataset.doubles||0)+1)">Action button</button>
<div id="pad">Native drag surface</div><div id="scroll" tabindex="0"><div id="inside">Scrollable native content</div></div><div id="spacer"></div>
<script>const pad=document.querySelector('#pad');pad.onpointerdown=event=>{pad.setPointerCapture(event.pointerId);pad.dataset.start=event.clientX;};pad.onpointerup=event=>{pad.dataset.end=event.clientX;pad.dataset.drags=String(Number(pad.dataset.drags||0)+1);};</script></body></html>`;

test("native AX and DOM scroll, Tab press and waitForTimeout produce observable effects", async (t) => {
  const f = await nativeFixture(t, { html: interactive });
  const result = await f.run(
    select +
      `
await tab.dom.scroll({x:0,y:180});
const domScroll=await tab.evaluate('scrollY');
await tab.evaluate('scrollTo(0,0)');
const point=await tab.evaluate("(()=>{const r=document.querySelector('#scroll').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()");
await tab.ax.scroll(point,'down',0.25);
await tab.playwright.locator('#scroll').evaluate('element => new Promise(resolve=>{if(element.scrollTop>0)return resolve(true);const done=()=>{element.removeEventListener("scroll",done);resolve(true);};element.addEventListener("scroll",done,{once:true});})');
const axScroll=await tab.evaluate("document.querySelector('#scroll').scrollTop");
const snapshot=await tab.snapshot(),nodes=[];const visit=node=>{nodes.push(node);for(const child of node.children??[])visit(child);};visit(snapshot.root);
const field=nodes.find(node=>node.role==='textbox'&&node.name==='Action field');if(!field)throw Error('The actual field ref was not observed');
await tab.focus(field.ref);await tab.fill(field.ref,'ABCDE');await tab.press('Home');
const start=await tab.evaluate("document.querySelector('#field').selectionStart");
await tab.press('End');const end=await tab.evaluate("document.querySelector('#field').selectionStart");
const began=Date.now();await tab.playwright.waitForTimeout(120);const elapsed=Date.now()-began;
return {domScroll,axScroll,start,end,elapsed};`,
    { base: f.base },
  );
  const data = result.result.data;
  assert.ok(data.domScroll > 0);
  assert.ok(data.axScroll > 0);
  assert.equal(data.start, 0);
  assert.equal(data.end, 5);
  assert.ok(data.elapsed >= 100, `wait returned after ${data.elapsed} ms`);
});

test("native enabled state respects fieldsets and inherited aria without dispatching disabled actions", async (t) => {
  const f = await nativeFixture(t, {
    html: `<!doctype html><title>Native disabled controls</title>
      <fieldset id="fieldset" disabled><legend><button id="legend">Legend exception</button></legend><input id="field"><button id="native">Disabled native</button></fieldset>
      <div id="group" aria-disabled="TRUE"><button id="aria">Disabled aria</button><button id="override" aria-disabled="false">Explicitly enabled</button></div>
      <button id="ordinary">Ordinary enabled</button>
      <script>window.receipts={native:0,aria:0,override:0};for(const id of Object.keys(receipts))document.getElementById(id).onclick=()=>receipts[id]++;</script>`,
  });
  const view = await f.run(
    select +
      `const locator=id=>tab.playwright.locator('#'+id);
const ids=['legend','field','native','aria','override','ordinary'];
const before=[];for(const id of ids)before.push(await locator(id).isEnabled());
const blocked=[];for(const id of ['native','aria']){let code=null;try{await locator(id).click({timeoutMs:350});}catch(error){code=error.code;}blocked.push(code);}
const afterBlocked=await tab.evaluate('window.receipts');
await locator('override').click({timeoutMs:2000});
await tab.evaluate("()=>{document.querySelector('#fieldset').disabled=false;document.querySelector('#group').setAttribute('aria-disabled','false');return true;}");
const after=[await locator('field').isEnabled(),await locator('native').isEnabled(),await locator('aria').isEnabled()];
await locator('native').click({timeoutMs:2000});await locator('aria').click({timeoutMs:2000});
return {before,blocked,afterBlocked,after,receipts:await tab.evaluate('window.receipts')};`,
    { base: f.base },
  );
  assert.deepEqual(view.result.data, {
    before: [true, false, false, false, true, true],
    blocked: ["TIMEOUT", "TIMEOUT"],
    afterBlocked: { native: 0, aria: 0, override: 0 },
    after: [true, true, true],
    receipts: { native: 1, aria: 1, override: 1 },
  });
  assert.deepEqual(view.run.cleanup.unconfirmed, []);
});

test("native text locators normalize whitespace and find button values without matching scripts", async (t) => {
  const f = await nativeFixture(t, {
    html: `<!doctype html><title>Native text matching</title>
      <p id="message">  Hello\n   <span>world</span>  </p>
      <input id="submit" type="button" value="Submit   report">
      <article class="card"> Total\n    <span>pending</span> </article>
      <script>window.submissions=0;window.hiddenText='private-script-only-sentinel';document.querySelector('#submit').onclick=()=>submissions++;</script>`,
  });
  const view = await f.run(
    select +
      `const pw=tab.playwright;
const message=pw.getByText('Hello world',{exact:true});
const button=pw.getByText('Submit report',{exact:true});
const counts={message:await message.count(),scoped:await pw.locator('body').getByText('Hello world',{exact:true}).count(),button:await button.count(),script:await pw.getByText('private-script-only-sentinel',{exact:true}).count(),regex:await pw.getByText(/^\\s+Hello/).count(),filtered:await pw.locator('article').filter({hasText:'total pending'}).count(),excluded:await pw.locator('article').filter({hasNotText:'total pending'}).count()};
await button.click({timeoutMs:2000});return {counts,submissions:await tab.evaluate('window.submissions')};`,
    { base: f.base },
  );
  assert.deepEqual(view.result.data, {
    counts: {
      message: 1,
      scoped: 1,
      button: 1,
      script: 0,
      regex: 1,
      filtered: 1,
      excluded: 0,
    },
    submissions: 1,
  });
  assert.deepEqual(view.run.cleanup.unconfirmed, []);
});

test("native requested click positions are hit-tested at the dispatched point and cannot click an overlay", async (t) => {
  const f = await nativeFixture(t, {
    html: `<!doctype html><title>Native requested click position</title><style>body{margin:0}#target{position:absolute;left:100px;top:100px;width:200px;height:100px;border:0;padding:0}#corner{position:absolute;left:100px;top:100px;width:50px;height:40px;z-index:2}#center{position:absolute;left:175px;top:135px;width:50px;height:30px;z-index:2}</style><button id="target">Observed positioned target</button><button id="corner">Corner cover</button><button id="center" hidden>Center cover</button><script>
      window.receipt={target:0,cover:0,doubles:0};
      document.querySelector('#target').onclick=event=>{const r=event.currentTarget.getBoundingClientRect();receipt.target++;receipt.x=event.clientX-r.x;receipt.y=event.clientY-r.y;receipt.trusted=event.isTrusted;};
      document.querySelector('#target').ondblclick=()=>receipt.doubles++;
      for(const cover of document.querySelectorAll('#corner,#center'))cover.onclick=()=>receipt.cover++;
    </script>`,
  });
  const blocked = await f.run(
    select +
      `let code=null;try{await tab.playwright.locator('#target').click({position:{x:20,y:20},timeoutMs:350});}catch(error){code=error.code;}return {code,receipt:await tab.evaluate('window.receipt')};`,
    { base: f.base },
  );
  assert.deepEqual(blocked.result.data, {
    code: "TIMEOUT",
    receipt: { target: 0, cover: 0, doubles: 0 },
  });
  const free = await f.run(
    select +
      `await tab.evaluate("()=>{document.querySelector('#corner').hidden=true;document.querySelector('#center').hidden=false;return true;}");const target=tab.playwright.locator('#target');await target.click({position:{x:20,y:20},timeoutMs:2000});await target.dblclick({position:{x:20,y:20},timeoutMs:2000});const nodes=[(await tab.snapshot()).root];let ref;while(nodes.length){const node=nodes.shift();if(node.name==='Observed positioned target'&&node.role==='button')ref=node.ref;nodes.push(...node.children??[]);}if(!ref)throw Error('The actual positioned target ref was not observed');await tab.click(ref,{position:{x:20,y:20},timeoutMs:2000});const errors=[];for(const position of [{x:-1,y:20},{x:200,y:20},{x:20,y:100}]){let code=null;try{await target.click({position,timeoutMs:350});}catch(error){code=error.code;}errors.push(code);}return {receipt:await tab.evaluate('window.receipt'),errors};`,
    { base: f.base },
  );
  assert.deepEqual(free.result.data, {
    receipt: { target: 4, cover: 0, doubles: 1, x: 20, y: 20, trusted: true },
    errors: ["INVALID_ARGUMENT", "INVALID_ARGUMENT", "INVALID_ARGUMENT"],
  });
});

test("native scaled frame click positions preserve child CSS offsets through a cross-site nested frame", async (t) => {
  const f = await nativeFixture(t, {
    handleRequest(req, res) {
      const url = new URL(req.url, "http://localhost");
      let html;
      if (url.pathname === "/") {
        const port = new URL("http://" + req.headers.host).port;
        html = `<!doctype html><title>Native scaled outer frame</title><style>body{margin:0}#outer{position:absolute;left:80px;top:60px;width:360px;height:220px;border:4px solid black;padding:6px;transform:scale(1.5,1.25);transform-origin:top left}</style><iframe id="outer" src="http://localhost:${port}/child"></iframe>`;
      } else if (url.pathname === "/child")
        html = `<!doctype html><style>body{margin:0}#inner{position:absolute;left:40px;top:40px;width:260px;height:160px;border:2px solid black;padding:4px;transform:scale(.8,1.1);transform-origin:top left}</style><iframe id="inner" src="/nested"></iframe>`;
      else if (url.pathname === "/nested")
        html = `<!doctype html><style>body{margin:0}#target{position:absolute;left:20px;top:10px;width:150px;height:80px;border:0;padding:0}</style><button id="target">Nested positioned target</button><script>window.receipt={clicks:0};document.querySelector('#target').onclick=event=>{const r=event.currentTarget.getBoundingClientRect();receipt={clicks:receipt.clicks+1,x:event.clientX-r.x,y:event.clientY-r.y,trusted:event.isTrusted,clientX:event.clientX,clientY:event.clientY,rect:r.toJSON(),scrollX,scrollY,devicePixelRatio};};</script>`;
      else return false;
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(html);
      return true;
    },
  });
  const result = await f.run(
    select +
      `const outer=tab.playwright.locator('#outer'),inner=tab.playwright.frameLocator('#outer').locator('#inner'),frame=tab.playwright.frameLocator('#outer').frameLocator('#inner'),target=frame.locator('#target');await target.waitFor({state:'visible',timeoutMs:5000});await target.click({position:{x:24,y:18},timeoutMs:5000});const geometry='element=>{const style=getComputedStyle(element);return {rect:element.getBoundingClientRect().toJSON(),offsetWidth:element.offsetWidth,offsetHeight:element.offsetHeight,clientLeft:element.clientLeft,clientTop:element.clientTop,paddingLeft:style.paddingLeft,paddingTop:style.paddingTop,scrollX,scrollY,devicePixelRatio};}';return {receipt:await target.evaluate('element=>window.receipt'),outer:await outer.evaluate(geometry),inner:await inner.evaluate(geometry)};`,
    { base: f.base },
  );
  const { receipt } = result.result.data;
  t.diagnostic(JSON.stringify(result.result.data));
  assert.equal(receipt.clicks, 1);
  assert.equal(receipt.trusted, true);
  assert.ok(Math.abs(receipt.x - 24) <= 1, JSON.stringify(receipt));
  assert.ok(Math.abs(receipt.y - 18) <= 1, JSON.stringify(receipt));
});

test("native navigation follows actual HTTP redirects for commit, DOMContentLoaded and load without repeating the request", async (t) => {
  const requests = [];
  const f = await nativeFixture(t, {
    html: '<!doctype html><title>Native redirect destination</title><h1 id="arrived">Actual redirect destination</h1>',
    handleRequest(req, res) {
      const url = new URL(req.url, "http://localhost");
      if (url.pathname !== "/redirect") return false;
      requests.push(url.searchParams.get("state"));
      res.writeHead(302, { location: "/landing" + url.search });
      res.end();
      return true;
    },
  });
  const result = await f.run(
    select +
      `
    const values=[];for(const waitUntil of ['commit','domcontentloaded','load']){
      await tab.navigate(context.input.base+'redirect?state='+waitUntil,{waitUntil,timeoutMs:3000});
      await tab.playwright.locator('#arrived').waitFor({state:'visible',timeoutMs:3000});
      values.push({waitUntil,url:await tab.url(),text:await tab.playwright.locator('#arrived').innerText()});
    }let strict=null;try{await tab.playwright.waitForURL(context.input.base+'redirect?state=load',{timeoutMs:250});}catch(error){strict=error.code;}return {values,strict};`,
    { base: f.base },
  );
  assert.deepEqual(
    result.result.data.values,
    ["commit", "domcontentloaded", "load"].map((waitUntil) => ({
      waitUntil,
      url: f.base + "landing?state=" + waitUntil,
      text: "Actual redirect destination",
    })),
  );
  assert.equal(result.result.data.strict, "TIMEOUT");
  assert.deepEqual(requests, ["commit", "domcontentloaded", "load"]);
});

test("native history navigation completes restored and same-document history at DOMContentLoaded and load", { timeout: 60000 }, async t => {
  const f = await nativeFixture(t, {
    html: '<!doctype html><title>Native history regression</title><h1 id="content">Original history document</h1><a href="/next" id="next">Next</a><a href="#section" id="fragment">Fragment</a><div id="section">Section</div>',
    handleRequest(req, res) {
      if (new URL(req.url, "http://localhost").pathname !== "/next") return false;
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end('<!doctype html><title>Native history next</title><h1>Next history document</h1>');
      return true;
    },
  });
  const view = await f.run(select + `
    const base=context.input.base,next=base+'next',receipts=[];
    await tab.playwright.waitForLoadState({state:'load',timeoutMs:5000});
    await tab.playwright.expectNavigation(()=>tab.playwright.locator('#next').click(),{url:next,timeoutMs:5000});
    for (const waitUntil of ['domcontentloaded','load','domcontentloaded','load']) {
      const back=await tab.goBack({waitUntil,timeoutMs:4000});
      receipts.push({direction:'back',waitUntil,ok:back.ok,url:await tab.url(),ready:await tab.evaluate('document.readyState')});
      const forward=await tab.forward({waitUntil,timeoutMs:4000});
      receipts.push({direction:'forward',waitUntil,ok:forward.ok,url:await tab.url(),ready:await tab.evaluate('document.readyState')});
    }
    await tab.goBack({waitUntil:'load',timeoutMs:4000});
    await tab.playwright.locator('#fragment').click({timeoutMs:3000});
    await tab.playwright.waitForURL(base+'#section',{timeoutMs:3000});
    const before=await tab.snapshot();
    await tab.goBack({waitUntil:'domcontentloaded',timeoutMs:4000});
    const fragmentBack={url:await tab.url(),version:(await tab.snapshot()).pageVersion};
    await tab.forward({waitUntil:'load',timeoutMs:4000});
    const fragmentForward={url:await tab.url(),version:(await tab.snapshot()).pageVersion};
    return {receipts,before:before.pageVersion,fragmentBack,fragmentForward};`, { base: f.base });
  const data = view.result.data;
  assert.equal(data.receipts.length, 8);
  for (const receipt of data.receipts) {
    assert.equal(receipt.ok, true);
    assert.equal(receipt.url, f.base + (receipt.direction === "forward" ? "next" : ""));
    assert.ok(["interactive", "complete"].includes(receipt.ready));
  }
  assert.deepEqual(data.fragmentBack, { url: f.base, version: data.before });
  assert.deepEqual(data.fragmentForward, { url: f.base + "#section", version: data.before });
  assert.deepEqual(view.run.cleanup.unconfirmed, []);
});

test("native cancelled locator wait permits a new Run to click the same document exactly once", { timeout: 60000 }, async t => {
  const f = await nativeFixture(t, { html: '<!doctype html><title>Cancellation recovery</title><button id="click" onclick="this.dataset.count=String(Number(this.dataset.count||0)+1)">Click fixture</button>' });
  const pending = await f.start(select + `await tab.semanticSnapshot(); await tab.playwright.locator('#absent').waitFor({state:'visible',timeoutMs:30000});`, { base: f.base });
  let view = pending;
  try {
    const until = performance.now() + 5000;
    while (!view.operations.items.some(op => op.method === "locator.waitFor" && !op.endedAt)) {
      assert.ok(performance.now() < until, "Original wait did not dispatch");
      view = await f.observe(pending.run.runId, 50);
      await delay(10);
    }
    f.cancel(pending.run.runId);
    const stopped = performance.now() + 10000;
    while (view.run.endedAt === null) {
      assert.ok(performance.now() < stopped, "Cancelled Run did not finish cleanup");
      view = await f.observe(pending.run.runId);
    }
    assert.equal(view.run.status, "cancelled");
    assert.deepEqual(view.run.cleanup.unconfirmed, []);
    const cancelledNative = await f.cleanupFacts();
    t.diagnostic(JSON.stringify({ cancelledNative }));
    const after = await f.run(select + `await tab.semanticSnapshot(); await tab.playwright.locator('#click').click({timeoutMs:4000});return {count:await tab.playwright.locator('#click').getAttribute('data-count')};`, { base: f.base });
    assert.deepEqual(after.result.data, { count: "1" });
    assert.deepEqual(after.run.cleanup.unconfirmed, []);
    const recoveredNative = await f.cleanupFacts();
    assert.deepEqual(cancelledNative.owned, [], JSON.stringify(cancelledNative));
    assert.deepEqual(recoveredNative.owned, [], JSON.stringify(recoveredNative));
  } finally {
    if (view.run.endedAt === null) f.cancel(pending.run.runId);
  }
});

test(
  "native clicks wait for unobstructed input, time out behind persistent overlays and never dispatch after cancellation",
  { timeout: 60000 },
  async (t) => {
    const blocked = Promise.withResolvers();
    const f = await nativeFixture(t, {
      html: `<!doctype html><title>Native click readiness</title><style>body{margin:0}#spacer{height:1800px}#cover{position:fixed;inset:0;z-index:999;background:white}#target{width:200px;height:50px}</style><div id="cover"></div><div id="spacer"></div><button id="target">Observed target</button><script>
      const target=document.querySelector('#target');target.onclick=event=>{target.dataset.clicks=String(Number(target.dataset.clicks||0)+1);target.dataset.trusted=String(event.isTrusted);};
      document.addEventListener('click',event=>{window.lastNativeClick={id:event.target.id,trusted:event.isTrusted};},true);
      addEventListener('scroll',()=>setTimeout(()=>{document.querySelector('#cover').remove();target.dataset.released='true';},350),{once:true});
      window.prepareBlockedClick=()=>{const cover=document.createElement('div');cover.id='cover';document.body.append(cover);window.scrollTo({top:0,behavior:'instant'});};
      window.observeBlockedClick=()=>addEventListener('scroll',()=>fetch('/blocked-preflight'),{once:true});
    </script>`,
      handleRequest(req, res) {
        if (req.url !== "/blocked-preflight") return false;
        res.writeHead(204);
        res.end();
        blocked.resolve();
        return true;
      },
    });
    const successful = await f.run(
      select +
        `await tab.playwright.locator('#target').click({timeoutMs:5000});return await tab.evaluate("(()=>({data:{...document.querySelector('#target').dataset},lastClick:window.lastNativeClick??null}))()");`,
      { base: f.base },
    );
    assert.deepEqual(successful.result.data.data, {
      clicks: "1",
      trusted: "true",
      released: "true",
    });
    assert.deepEqual(successful.result.data.lastClick, {
      id: "target",
      trusted: true,
    });
    const timeout = await f.run(
      select +
        `await tab.evaluate("window.prepareBlockedClick()");let code=null;try{await tab.playwright.locator('#target').click({timeoutMs:500});}catch(error){code=error.code;}return {code,clicks:await tab.evaluate("Number(document.querySelector('#target').dataset.clicks)")};`,
      { base: f.base },
    );
    assert.deepEqual(timeout.result.data, { code: "TIMEOUT", clicks: 1 });
    // Observe a native scroll from the pending preflight before cancelling its Run.
    await f.run(
      select +
        `await tab.evaluate("async()=>{window.scrollTo({top:0,behavior:'instant'});await new Promise(requestAnimationFrame);await new Promise(requestAnimationFrame);window.observeBlockedClick();return true;}");return null;`,
      { base: f.base },
    );
    let pending = await f.start(
      select +
        `await tab.playwright.locator('#target').click({timeoutMs:15000});return {unexpected:true};`,
      { base: f.base },
    );
    await blocked.promise;
    f.cancel(pending.run.runId);
    const until = performance.now() + 10000;
    while (pending.run.endedAt === null) {
      assert.ok(
        performance.now() < until,
        "Cancelled native click did not settle.",
      );
      pending = await f.observe(pending.run.runId);
    }
    assert.equal(pending.run.status, "cancelled");
    const after = await f.run(
      select +
        `await tab.evaluate("async()=>{document.querySelector('#cover').remove();await new Promise(requestAnimationFrame);await new Promise(requestAnimationFrame);return true;}");return await tab.evaluate("Number(document.querySelector('#target').dataset.clicks)");`,
      { base: f.base },
    );
    assert.equal(after.result.data, 1);
  },
);

test("native role queries exclude hidden layout copies and inaccessible subtrees while preserving visible descendants and layoutless roles", async (t) => {
  const f = await nativeFixture(t, {
    html: `<!doctype html><title>Native role accessibility</title><main>
      <button id="actual" data-role-candidate onclick="document.querySelector('#status').textContent='Actual native action'">Execute native action</button>
      <span role="button" data-role-candidate style="visibility:hidden">Execute native action</span>
      <div aria-hidden="true"><button data-role-candidate>Execute native action</button></div>
      <div style="display:none"><button data-role-candidate>Execute native action</button></div>
      <div inert><button data-role-candidate>Execute native action</button></div>
      <button hidden data-role-candidate>Execute native action</button>
      <div style="visibility:hidden"><button style="visibility:visible">Override native visibility</button></div>
      <span style="display:contents" role="button" aria-label="Layoutless native role"><span>Layoutless role content</span></span>
      <output id="status">Untouched</output></main>`,
  });
  const result = await f.run(
    select +
      `
    const observed=await tab.ax.snapshot();
    const action=tab.playwright.getByRole('button',{name:'Execute native action',exact:true});
    const count=await action.count(),scoped=await tab.playwright.locator('main').getByRole('button',{name:'Execute native action',exact:true}).count();
    const axCount=observed.nodes.filter(n=>n.role==='button'&&n.name==='Execute native action').length;
    if(count===1)await action.click();
    return {count,scoped,axCount,cssCount:await tab.playwright.locator('[data-role-candidate]').count(),override:await tab.playwright.getByRole('button',{name:'Override native visibility',exact:true}).count(),layoutless:await tab.playwright.getByRole('button',{name:'Layoutless native role',exact:true}).count(),value:await tab.evaluate("document.querySelector('#status').textContent")};`,
    { base: f.base },
  );
  assert.deepEqual(result.result.data, {
    count: 1,
    scoped: 1,
    axCount: 1,
    cssCount: 6,
    override: 1,
    layoutless: 1,
    value: "Actual native action",
  });
});

test("native role names prefer referenced labels over aria-label and match the browser accessibility tree", async (t) => {
  const f = await nativeFixture(t, {
    html: `<!doctype html><title>Native accessible names</title>
      <span id="verb">Save</span><span id="subject">report</span>
      <button aria-label="Discard report" aria-labelledby="verb missing subject" onclick="document.querySelector('#result').textContent='saved'">Other text</button>
      <button aria-label="Fallback name" aria-labelledby="absent">Other fallback</button>
      <output id="result">untouched</output>`,
  });
  const result = await f.run(
    select +
      `
const ax=await tab.ax.snapshot();
const names=ax.nodes.filter(node=>node.role==='button').map(node=>node.name);
const chosen=tab.playwright.getByRole('button',{name:'Save report',exact:true});
const count=await chosen.count(),misleading=await tab.playwright.getByRole('button',{name:'Discard report',exact:true}).count();
const fallback=await tab.playwright.getByRole('button',{name:'Fallback name',exact:true}).count();
if(count===1)await chosen.click();
return {names,count,misleading,fallback,result:await tab.evaluate("document.querySelector('#result').textContent")};`,
    { base: f.base },
  );
  assert.deepEqual(result.result.data, {
    names: ["Save report", "Fallback name"],
    count: 1,
    misleading: 0,
    fallback: 1,
    result: "saved",
  });
});

test("native AX, CUA and fixed DOM actions change real controls and preserve native input semantics", async (t) => {
  const f = await nativeFixture(t, { html: interactive });
  const result = await f.run(
    select +
      `
    const read=expression=>tab.evaluate(expression);
    const point=async selector=>read("(()=>{const r=document.querySelector("+JSON.stringify(selector)+").getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()");
    const snapshot=await tab.ax.snapshot(),field=snapshot.nodes.find(node=>node.role==='textbox'&&node.name==='Action field'),button=snapshot.nodes.find(node=>node.role==='button'&&node.name==='Action button');
    if(!field||!button)throw Error('The actual AX targets were not observed');
    await tab.ax.setValue(field.index,'Initial AX');
    await tab.ax.selectText(field.index,'Initial');
    const selection=await read("(()=>{const e=document.querySelector('#field');return e.value.slice(e.selectionStart,e.selectionEnd);})()");
    await tab.ax.pressKey(field.index,'End');await tab.ax.typeText(field.index,' tail');
    const axValue=await read("document.querySelector('#field').value");
    await tab.ax.click(button.index);await tab.ax.click(await point('#button'));
    const axImage=await tab.ax.get('both');
    await tab.cua.click(await point('#field'));await tab.cua.keypress({keys:['ControlOrMeta','A']});await tab.cua.type({text:'Native CUA'});
    await tab.cua.doubleClick(await point('#button'));
    const observedDrag=async expected=>{const until=Date.now()+3000;let actual;do{actual=await read("Number(document.querySelector('#pad').dataset.drags||0)");if(actual===expected)return;await tab.playwright.waitForTimeout(10);}while(Date.now()<until);throw Error('The actual native pointer gesture was not observed: '+JSON.stringify({expected,actual}));};
    const pad=await point('#pad');await tab.cua.drag({path:[{x:pad.x-50,y:pad.y},{x:pad.x,y:pad.y+5},{x:pad.x+50,y:pad.y}]});await observedDrag(1);
    await tab.ax.drag({x:pad.x-40,y:pad.y},{x:pad.x+40,y:pad.y});await observedDrag(2);
    const cuaValue=await read("document.querySelector('#field').value");
    const tree=await tab.dom.getVisibleTree(),domField=tree.nodes.find(node=>node.role==='textbox'&&node.name==='Action field'),domButton=tree.nodes.find(node=>node.role==='button'&&node.name==='Action button');
    if(!domField||!domButton)throw Error('The actual fixed DOM targets were not observed');
    await tab.dom.fill(domField.nodeId,'Native DOM');await tab.dom.click({node_id:domField.nodeId});await tab.dom.keypress({keys:['End']});await tab.dom.type({text:' tail'});await tab.dom.doubleClick({node_id:domButton.nodeId});await tab.dom.click({node_id:domButton.nodeId});
    const domValue=await read("document.querySelector('#field').value");
    await tab.dom.scroll({x:0,y:90});await tab.waitFor({kind:'selector',value:'#button',state:'visible'});await tab.scroll({x:0,y:-90});
    const center=await point('#scroll');await tab.cua.scroll({x:center.x,y:center.y,scrollX:0,scrollY:100});
    await tab.playwright.locator('#scroll').evaluate('element => new Promise(resolve=>{if(element.scrollTop>0)return resolve(true);const done=()=>{element.removeEventListener("scroll",done);resolve(true);};element.addEventListener("scroll",done,{once:true});})');
    const wheel=await read("document.querySelector('#scroll').scrollTop");
    await tab.ax.scroll(center,'down',0.25);
    return {selection,axValue,cuaValue,domValue,axState:axImage.state,axImageLength:axImage.screenshot.byteLength,drags:await read("Number(document.querySelector('#pad').dataset.drags)"),clicks:await read("Number(document.querySelector('#button').dataset.clicks)"),doubles:await read("Number(document.querySelector('#button').dataset.doubles)"),wheel};`,
    { base: f.base },
  );
  const data = result.result.data;
  assert.equal(data.selection, "Initial");
  assert.equal(data.axValue, "Initial AX tail");
  assert.equal(data.cuaValue, "Native CUA");
  assert.equal(data.domValue, "Native DOM tail");
  assert.match(data.axState, /Action field/);
  assert.ok(data.axImageLength > 1000);
  assert.equal(data.drags, 2);
  assert.ok(data.clicks >= 7);
  assert.equal(data.doubles, 2);
  assert.ok(data.wheel > 0);
});

test("native fixed refs, element geometry and three media entry points use actual image bytes and reject replaced observations", async (t) => {
  const image = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jB5kAAAAASUVORK5CYII=",
    "base64",
  );
  const f = await nativeFixture(t, {
    html: `<!doctype html><title>Native media actions</title><label for="text">Ref field</label><input id="text"><label for="choice">Ref choice</label><select id="choice"><option value="a">Option A</option><option value="b">Option B</option></select><button id="apply" onclick="document.querySelector('#answer').textContent=document.querySelector('#text').value">Apply ref</button><output id="answer">Waiting</output><img src="/media.png" alt="Native media image" style="display:block;width:80px;height:80px"><a href="/next" id="next">Next document</a>`,
    handleRequest(req, res) {
      if (req.url !== "/media.png") return false;
      res.writeHead(200, { "content-type": "image/png" });
      res.end(image);
      return true;
    },
  });
  const result = await f.run(
    select +
      `
    const snapshot=await tab.snapshot(),nodes=[];const visit=node=>{nodes.push(node);for(const child of node.children??[])visit(child);};visit(snapshot.root);
    const roles={'Ref field':'textbox','Ref choice':'combobox','Apply ref':'button'};const ref=name=>{const node=nodes.find(node=>node.name===name&&node.role===roles[name]);if(!node)throw Error('Native ref unavailable: '+name);return node.ref;};
    await tab.focus(ref('Ref field'));await tab.fill(ref('Ref field'),'Native fixed');await tab.press('End');await tab.keyboardDown('Shift');await tab.keyboardUp('Shift');await tab.hover(ref('Apply ref'));await tab.click(ref('Apply ref'));await tab.selectOption(ref('Ref choice'),'b');
    const answer=await tab.locator('#answer').innerText(),choice=await tab.evaluate("document.querySelector('#choice').value");const exported=await tab.content.export(),textContent=await tab.contentExport({format:'text'});
    const point=await tab.evaluate("(()=>{const r=document.querySelector('img').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()");
    const info=await tab.playwright.elementInfo({...point,includeNonInteractable:true}),shot=await tab.playwright.elementScreenshot({...point,includeNonInteractable:true});
    const tree=await tab.dom.getVisibleTree(),nativeImage=tree.nodes.find(node=>node.role==='img'&&node.name==='Native media image');if(!nativeImage)throw Error('The actual image NodeId was not observed');
    const cua=await tab.cua.downloadMedia(point),dom=await tab.dom.downloadMedia({node_id:nativeImage.nodeId}),locator=await tab.playwright.getByRole('img',{name:'Native media image'}).downloadMedia();
    await tab.playwright.expectNavigation(()=>tab.playwright.locator('#next').click(),{url:context.input.base+'next',timeoutMs:5000});await tab.playwright.waitForLoadState({state:'load'});const next=await tab.url();let stale;try{await tab.fill(ref('Ref field'),'must not write');}catch(error){stale=error.code;}
    await tab.goBack({waitUntil:'load'});const back=await tab.url();await tab.forward({waitUntil:'load'});const forward=await tab.url();await tab.navigate(context.input.base,{waitUntil:'domcontentloaded'});await tab.reload({waitUntil:'load'});await tab.waitFor({kind:'text',value:'Ref field'});
    return {answer,choice,exported,textContent,info,shotLength:shot.byteLength,cua,dom,locator,next,back,forward,stale};`,
    { base: f.base },
  );
  const data = result.result.data;
  assert.equal(data.answer, "Native fixed");
  assert.equal(data.choice, "b");
  assert.match(readFileSync(data.exported.path, "utf8"), /Native fixed/);
  assert.match(data.textContent.data, /Native fixed/);
  assert.equal(data.textContent.truncated, false);
  assert.equal(data.info.length, 1);
  assert.equal(data.info[0].tagName.toLowerCase(), "img");
  assert.ok(data.shotLength > 100);
  for (const key of ["cua", "dom", "locator"]) {
    assert.deepEqual(readFileSync(data[key].path), image);
    assert.equal(data[key].mimeType, "image/png");
  }
  assert.equal(data.next, f.base + "next");
  assert.equal(data.back, f.base);
  assert.equal(data.forward, f.base + "next");
  assert.equal(data.stale, "STALE_REF");
});

test("native beforeunload dialogs can be dismissed and CDP cursors read actual bounded ordered events", async (t) => {
  const f = await nativeFixture(t, {
    html: '<!doctype html><title>Native beforeunload</title><button onclick="window.nativeUserActivated=true">Activate unload protection</button><script>addEventListener("beforeunload",event=>{event.preventDefault();event.returnValue="Native unload protection";});</script>',
  });
  const result = await f.run(
    select +
      `
    await tab.navigate(context.input.base+'?unload-observed');
    await tab.playwright.getByRole('button',{name:'Activate unload protection'}).click();
    await tab.playwright.evaluate("() => {setTimeout(()=>{location.href='/leaving'},20);return true;}");
    let observed;const until=Date.now()+5000;while(Date.now()<until){observed=await tab.getJsDialog();if(observed)break;await tab.playwright.waitForTimeout(10);}if(!observed)throw Error('No actual beforeunload dialog was observed');
    const dialog={type:observed.type,message:observed.message};const opened=await tab.cdp.readEvents({afterSequence:0,methods:['Page.javascriptDialogOpening'],limit:20});const nativeMessage=opened.events.at(-1)?.params?.message;await observed.dismiss();const current=await tab.url(),remaining=(await tab.getJsDialog())!==undefined;
    await tab.cdp.send('Runtime.enable');const cursor=await tab.cdp.cursor();
    const evaluated=await tab.cdp.send('Runtime.evaluate',{expression:"console.log('Native ordered event'); 7",returnByValue:true});
    const events=await tab.cdp.events(cursor),again=await tab.cdp.events(cursor),read=await tab.cdp.readEvents({afterSequence:0,limit:100,methods:['Runtime.consoleAPICalled']});
    return {dialog,nativeMessage,current,remaining,evaluated,events,again,read,browserId:selected.browserId,tabId:tab.id};`,
    { base: f.base },
  );
  const data = result.result.data;
  assert.equal(data.dialog.type, "beforeunload");
  assert.equal(typeof data.dialog.message, "string");
  // Chromium may supply an empty beforeunload message; preserve the actual native field.
  assert.equal(data.dialog.message, data.nativeMessage);
  assert.equal(data.current, f.base + "?unload-observed");
  assert.equal(data.remaining, false);
  assert.equal(data.evaluated.result.value, 7);
  const observed = data.events.events.filter(
    (event) =>
      event.method === "Runtime.consoleAPICalled" &&
      event.params.args.some((arg) => arg.value === "Native ordered event"),
  );
  assert.equal(observed.length, 1);
  assert.equal(observed[0].source.browserId, data.browserId);
  assert.equal(observed[0].source.tabId, data.tabId);
  assert.equal(
    data.again.events.some((event) => event.sequence === observed[0].sequence),
    true,
  );
  assert.equal(
    data.read.events.some((event) => event.sequence === observed[0].sequence),
    true,
  );
  assert.ok(
    data.events.events.every(
      (event, index, events) =>
        index === 0 || event.sequence > events[index - 1].sequence,
    ),
  );
  assert.equal(typeof data.events.nextCursor, "string");
  assert.equal(data.events.truncated, false);
});

test("native descendant Locator and Frame query families retain their actual scope across nested documents", async (t) => {
  const nested =
    '<label for="n">Nested scoped label</label><input id="n" placeholder="Nested scoped placeholder" data-testid="nested-input"><button onclick="document.querySelector(\'#value\').textContent=document.querySelector(\'#n\').value">Nested scoped button</button><output id="value" data-testid="nested-value">Nested waiting</output>';
  const frame =
    '<label for="f">Frame scoped label</label><input id="f" placeholder="Frame scoped placeholder" data-testid="frame-input"><button onclick="document.querySelector(\'#value\').textContent=document.querySelector(\'#f\').value">Frame scoped button</button><output id="value" data-testid="frame-value">Frame waiting</output><iframe id="nested" srcdoc="' +
    nested.replaceAll("&", "&amp;").replaceAll('"', "&quot;") +
    '"></iframe>';
  const section = (id) =>
    `<section id="scope-${id}"><label for="input-${id}">Scoped label</label><input id="input-${id}" placeholder="Scoped placeholder" data-testid="scoped-input"><button>Scoped button</button><span data-testid="scoped-text">Scoped text</span></section>`;
  const f = await nativeFixture(t, {
    html:
      "<!doctype html><title>Native scoped query families</title>" +
      section("a") +
      section("b") +
      '<iframe id="outer" srcdoc="' +
      frame.replaceAll("&", "&amp;").replaceAll('"', "&quot;") +
      '"></iframe>',
  });
  const result = await f.run(
    select +
      `
    const scope=tab.playwright.locator('#scope-a');await scope.getByLabel('Scoped label',{exact:true}).fill('Only section A');
    const facts={label:await scope.getByLabel('Scoped label').evaluate('element=>element.value'),placeholder:await scope.getByPlaceholder('Scoped placeholder').evaluate('element=>element.value'),role:await scope.getByRole('button',{name:'Scoped button'}).count(),testId:await scope.getByTestId('scoped-input').getAttribute('id'),text:await scope.getByText('Scoped text',{exact:true}).innerText(),descendant:await scope.locator('input').count(),other:await tab.playwright.locator('#scope-b input').evaluate('element=>element.value')};
    const frame=await tab.frame('#outer');await frame.getByPlaceholder('Frame scoped placeholder').fill('Scoped Frame');const frameLabel=await frame.getByLabel('Frame scoped label').evaluate('element=>element.value');
    const snapshot=await frame.snapshot(),nodes=[];const visit=node=>{nodes.push(node);for(const child of node.children??[])visit(child);};visit(snapshot.root);const button=nodes.find(node=>node.role==='button'&&node.name==='Frame scoped button');await frame.click(button.ref);await frame.waitFor({kind:'text',value:'Scoped Frame'});
    const frameFacts={label:frameLabel,value:await frame.getByTestId('frame-value').innerText(),role:await frame.getByRole('button',{name:'Frame scoped button'}).count(),text:await frame.getByText('Scoped Frame',{exact:true}).innerText(),locator:await frame.locator('input').count()};
    const nested=frame.frameLocator('#nested');await nested.getByPlaceholder('Nested scoped placeholder').fill('Scoped nested Frame');await nested.getByRole('button',{name:'Nested scoped button'}).click();
    const nestedFacts={label:await nested.getByLabel('Nested scoped label').evaluate('element=>element.value'),value:await nested.getByTestId('nested-value').innerText(),text:await nested.getByText('Scoped nested Frame',{exact:true}).innerText(),locator:await nested.locator('input').count()};
    return {facts,frameFacts,nestedFacts};`,
    { base: f.base },
  );
  assert.deepEqual(result.result.data, {
    facts: {
      label: "Only section A",
      placeholder: "Only section A",
      role: 1,
      testId: "input-a",
      text: "Scoped text",
      descendant: 1,
      other: "",
    },
    frameFacts: {
      label: "Scoped Frame",
      value: "Scoped Frame",
      role: 1,
      text: "Scoped Frame",
      locator: 1,
    },
    nestedFacts: {
      label: "Scoped nested Frame",
      value: "Scoped nested Frame",
      text: "Scoped nested Frame",
      locator: 1,
    },
  });
});

test("native last locators observe empty and later matching elements without losing order", async (t) => {
  const f = await nativeFixture(t, {
    html: '<!doctype html><title>Native locator positions</title><p class="item">First item</p><p class="item">Last item</p>',
  });
  const view = await f.run(
    select +
      `const pending=tab.playwright.locator('.delayed').last(),items=tab.playwright.locator('.item'),reversed=items.last().or(items.first());
const before={count:await pending.count(),visible:await pending.isVisible(),firstEmpty:await tab.playwright.locator('.delayed').first().count(),outside:await items.nth(9).count(),first:await items.first().innerText(),last:await items.last().innerText(),union:await reversed.allTextContents(),unionFirst:await reversed.first().innerText(),unionLast:await reversed.last().innerText(),deduplicated:await items.or(items.first()).count()};
await tab.evaluate("() => { setTimeout(() => { const node=document.createElement('p'); node.className='delayed'; node.textContent='Arrived'; document.body.append(node); }, 400); return true; }");
await pending.waitFor({state:'visible',timeoutMs:5000});return {before,after:{count:await pending.count(),text:await pending.innerText()}};`,
    { base: f.base },
  );
  assert.deepEqual(view.result.data, {
    before: {
      count: 0,
      visible: false,
      firstEmpty: 0,
      outside: 0,
      first: "First item",
      last: "Last item",
      union: ["First item", "Last item"],
      unionFirst: "First item",
      unionLast: "Last item",
      deduplicated: 2,
    },
    after: { count: 1, text: "Arrived" },
  });
  assert.deepEqual(view.run.cleanup.unconfirmed, []);
  const native = await f.cleanupFacts();
  assert.deepEqual(native.owned, [], JSON.stringify(native));
});

test("native direct file refs, owned download aliases and waiter cancellation keep real identities", async (t) => {
  const downloadGrants = [];
  const f = await nativeFixture(t, {
    authorize(policy) {
      const target = policy.target;
      if (target?.type === "path" && target.value.includes(path.sep + "native-downloads" + path.sep)) {
        assert.equal(target.access, "read-owned-browser-download");
        assert.equal(path.basename(path.dirname(target.value)), "Nexum");
        downloadGrants.push(target.value);
      }
    },
  });
  const result = await f.run(
    select +
      `
    const snapshot=await tab.snapshot(),nodes=[];const visit=node=>{nodes.push(node);for(const child of node.children??[])visit(child);};visit(snapshot.root);const input=nodes.find(node=>node.role==='textbox'&&node.name==='Upload files');if(!input)throw Error('The native file ref was not observed');
    const attachedAction=await tab.setFiles(input.ref,[{name:'direct.txt',mimeType:'text/plain',data:new Uint8Array([78,65,84,73,86,69])}]);const attached=await tab.playwright.evaluate("async()=>{const file=document.querySelector('#upload').files[0];return {name:file.name,size:file.size,text:await file.text()};}");
    const pending=tab.playwright.waitForDownload();await tab.playwright.getByRole('link',{name:'Download native'}).click();const downloaded=await pending;const downloadPath=await downloaded.path();const records=await tab.downloads();const record=records.find(item=>item.url===context.input.base+'download');if(!record)throw Error('The actual download ID was not retained');const saved=await tab.saveDownload(record.id);
    const target=attachedAction.target;
    const choosing=tab.playwright.waitForFileChooser();await tab.playwright.locator('#upload').click();const chooser=await choosing;await chooser.setFiles([{data:new Uint8Array([65]),name:'alias.txt'}]);const multiple=chooser.isMultiple();const wait=await browser.waiters.arm({target,event:'navigation',timeoutMs:5000});const cancelled=await browser.waiters.cancel({id:wait.id});let error;try{await browser.waiters.get({id:wait.id});}catch(cause){error=cause.code;}
    return {attached,downloadPath,saved,record,multiple,cancelled,error};`,
    { base: f.base },
  );
  const data = result.result.data;
  assert.deepEqual(data.attached, {
    name: "direct.txt",
    size: 6,
    text: "NATIVE",
  });
  assert.deepEqual(readFileSync(data.downloadPath), f.downloadBytes);
  assert.deepEqual(readFileSync(data.saved.path), f.downloadBytes);
  assert.match(
    data.record.suggestedFilename,
    /^native-nexum-[0-9a-f]{32}\.bin$/,
  );
  const browserDirectory = path.join(f.root, "native-downloads", "Nexum");
  assert.deepEqual(readdirSync(browserDirectory), [
    data.record.suggestedFilename,
  ]);
  assert.deepEqual(
    readFileSync(path.join(browserDirectory, data.record.suggestedFilename)),
    f.downloadBytes,
  );
  assert.equal(data.record.state, "complete");
  assert.equal(typeof data.record.nativeRecordId, "number");
  assert.ok(downloadGrants.length > 0);
  assert.ok(downloadGrants.every((grant) => grant === path.join(browserDirectory, data.record.suggestedFilename)));
  assert.equal(data.multiple, true);
  assert.equal(data.cancelled.cancelled, true);
  assert.equal(data.error, "WAITER_GONE");
});

test("native browser download records expose completed file paths for MCP resources", async (t) => {
  const f = await nativeFixture(t, {
    html: `<!doctype html><title>Download history</title><button onclick="setTimeout(()=>{const a=document.createElement('a');a.href='/download';a.download='native.bin';a.click();},100)">Download later</button>`,
  });
  await f.run(
    select +
      `await tab.playwright.getByRole('button',{name:'Download later'}).click();return true;`,
    { base: f.base },
  );
  const view = await f.run(
    select +
      `let download;for(let i=0;i<100;i++){download=(await selected.downloads.list({limit:20})).find(value=>value.state==='complete'&&value.filename.endsWith('native.bin'));if(download)break;await new Promise(resolve=>setTimeout(resolve,100));}if(!download)throw Error('Completed browser download was not listed');const {File}=await import('node:buffer');return { ...download, file: new File([await (await import('node:fs/promises')).readFile(download.filename)], 'native.bin') };`,
    { base: f.base },
  );
  const rendered = await f.encoder.render(
      view.result,
      f.resultScope(),
      view.run,
    ),
    listed = rendered.structuredContent.data,
    link = rendered.content.find((item) => item.type === "resource_link");
  assert.equal(
    listed.filename,
    path.join(f.root, "native-downloads", "native.bin"),
  );
  assert.equal(listed.state, "complete");
  assert.ok(link?.uri);
  const resource = await f.encoder.readResource(link.uri, f.resultScope());
  assert.deepEqual(
    Buffer.from(resource.contents[0].blob, "base64"),
    f.downloadBytes,
  );
  assert.deepEqual(readFileSync(listed.filename), f.downloadBytes);
});

test("native same-URL download in another tab keeps its normal filename", async (t) => {
  const otherBytes = Buffer.from("independent browser download"),
    ownBytes = Buffer.from("download requested by the controlled tab"),
    observed = [];
  const f = await nativeFixture(t, {
    handleRequest(request, response) {
      if (request.url !== "/download") return false;
      const other = (request.headers.referer ?? "").includes("?other"),
        body = other ? otherBytes : ownBytes;
      observed.push(other ? "other" : "owned");
      response.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": "attachment; filename=native.bin",
        "Content-Length": body.length,
      });
      response.end(body);
      return true;
    },
  });
  const result = await f.run(
    select +
      `
    const other=await selected.tabs.new(context.input.base+'?other',{active:false});
    await other.playwright.waitForURL(context.input.base+'?other');
    const pending=tab.playwright.waitForDownload();
    await other.playwright.getByRole('link',{name:'Download native'}).click();
    await tab.playwright.getByRole('link',{name:'Download native'}).click();
    const own=await pending;return {path:await own.path()};`,
    { base: f.base },
  );
  assert.deepEqual(readFileSync(result.result.data.path), ownBytes);
  const ordinary = path.join(f.root, "native-downloads", "native.bin");
  let bytes;
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      bytes = readFileSync(ordinary);
      if (bytes.equals(otherBytes)) break;
    } catch {}
    await delay(100);
  }
  assert.deepEqual(bytes, otherBytes);
  assert.deepEqual(observed.sort(), ["other", "owned"]);
  assert.equal(
    readdirSync(path.join(f.root, "native-downloads", "Nexum")).length,
    1,
  );
});

test("native download started before a new wait keeps its original filename", async (t) => {
  let started = false;
  const responseAllowed = Promise.withResolvers();
  const original = Buffer.from("download started before the waiter");
  const f = await nativeFixture(t, {
    html: '<!doctype html><title>Earlier download</title><a href="/old" download="prior.bin">Earlier download</a>',
    handleRequest(request, response) {
      if (request.url === "/status") {
        response.writeHead(200, { "Content-Type": "text/plain" });
        response.end(started ? "started" : "pending");
        return true;
      }
      if (request.url !== "/old") return false;
      started = true;
      void responseAllowed.promise.then(() => {
        if (response.destroyed) return;
        response.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Disposition": "attachment; filename=prior.bin",
          "Content-Length": original.length,
        });
        response.end(original);
      });
      return true;
    },
  });
  let view, bytes, lastReadError = null, attempts = 0;
  try {
    view = await f.start(
      select +
      `
    await tab.playwright.getByRole('link',{name:'Earlier download'}).click();
    const started=await tab.evaluate("async () => { for (let i=0;i<50;i++) { if ((await (await fetch('/status')).text()) === 'started') return true; await new Promise(resolve=>setTimeout(resolve,20)); } return false; }");
    if(!started)throw Error('The earlier network request did not start');
    const download=await tab.playwright.waitForDownload({timeoutMs:5000});
    let error;try{await download.path();}catch(cause){error=cause.code;}
    return {error};`,
      { base: f.base },
    );
    // The request must predate the waiter, while its response must remain in
    // flight until arm-ready. A fixed sleep races slow headful CDP dispatch.
    const armDeadline = Date.now() + 15000;
    while (view.run.endedAt === null && !view.operations?.items?.some(operation =>
      operation.method === "waiters.arm" && operation.status === "succeeded")) {
      assert.ok(Date.now() < armDeadline, "The original Run did not confirm its download waiter.");
      view = await f.observe(view.run.runId);
    }
    assert.equal(started, true, "The earlier request must already be in flight.");
    assert.ok(view.operations?.items?.some(operation => operation.method === "waiters.arm" && operation.status === "succeeded"),
      "The response must not race ahead of the actual waiter receipt.");
    responseAllowed.resolve();
    const finishDeadline = Date.now() + 15000;
    while (view.run.endedAt === null) {
      assert.ok(Date.now() < finishDeadline, "The original download Run did not settle.");
      view = await f.observe(view.run.runId);
    }
    assert.equal(view.run.status, "succeeded", JSON.stringify(view.run.error));
    assert.equal(view.result.data.error, "CAPABILITY_NOT_ALLOWED");
    const filename = path.join(f.root, "native-downloads", "prior.bin");
    for (let attempt = 0; attempt < 50; attempt++) {
      attempts++;
      try {
        bytes = readFileSync(filename);
        if (bytes.equals(original)) break;
      } catch (error) { lastReadError = typeof error.code === "string" && /^[A-Z_]{1,64}$/.test(error.code) ? error.code : "unknown"; }
      await delay(100);
    }
    assert.deepEqual(bytes, original);
    assert.deepEqual(readdirSync(path.join(f.root, "native-downloads")), [
      "prior.bin",
    ]);
  } finally {
    responseAllowed.resolve();
    // Collect only after the original assertions: no extra page requests,
    // downloads, retries or time are added to the five-second file observation.
    if (nativeConfig.coverageDir) {
      const observationEndedAt = Date.now();
      const code = error => typeof error?.code === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(error.code) ? error.code : "unknown";
      const files = relative => {
        try {
          const entries = readdirSync(path.join(f.root, relative), { withFileTypes: true }).sort((a, b) => Number(b.name.endsWith(".crdownload")) - Number(a.name.endsWith(".crdownload")));
          return { status: "observed", count: entries.length, truncated: entries.length > 20, entries: entries.slice(0, 20).map(entry => {
            const item = { name: entry.name.slice(0, 96), type: entry.isFile() ? "file" : entry.isDirectory() ? "directory" : "other", partial: entry.name.endsWith(".crdownload") };
            if (entry.isFile()) {
              try { item.bytes = lstatSync(path.join(f.root, relative, entry.name)).size; }
              catch (error) { item.error = code(error); }
            }
            return item;
          }) };
        } catch (error) { return { status: "unknown", code: code(error) }; }
      };
      const cleanup = view?.run?.cleanup;
      const evidence = {
        kind: "nativeEarlierDownload", fixture: path.basename(f.root), retainedFixture: nativeConfig.keepNative === true,
        observationEndedAt,
        read: { attempts, lastError: lastReadError, matched: bytes?.equals(original) ?? false, bytes: bytes?.length ?? "unknown" },
        run: view ? { id: view.run.runId, status: view.run.status, cleanup: cleanup && Number.isSafeInteger(cleanup.closed) && Array.isArray(cleanup.unconfirmed) ? {
          closed: cleanup.closed, unconfirmedCount: cleanup.unconfirmed.length,
          unconfirmed: cleanup.unconfirmed.slice(0, 16).map(item => ({ id: typeof item.id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(item.id) ? item.id : "unknown", status: typeof item.status === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(item.status) ? item.status : "unknown", diagnostic: typeof item.diagnostic === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(item.diagnostic) ? item.diagnostic : "unknown" })),
        } : "unknown" } : "unknown",
        files: { downloads: files("native-downloads"), nexum: files(path.join("native-downloads", "Nexum")) },
        native: { status: "unknown" },
      };
      let socket;
      try {
        const port = f.stderr().match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/)?.[1];
        assert.ok(port);
        const manifest = JSON.parse(readFileSync(path.join(f.root, ".nexum-browser", "extension", "manifest.json"), "utf8"));
        const expectedId = extensionId(manifest.key);
        const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) })).json();
        const worker = targets.find(item => item.type === "service_worker" && item.url === `chrome-extension://${expectedId}/worker.js`);
        assert.ok(worker);
        socket = new WebSocket(worker.webSocketDebuggerUrl, { maxPayload: 16384 });
        socket.on("error", () => {});
        await once(socket, "open", { signal: AbortSignal.timeout(2000) });
        const replies = on(socket, "message", { signal: AbortSignal.timeout(2000) });
        try {
          const inspect = async (origin, root, windows) => {
            const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            const timestamp = value => value === undefined ? null : typeof value === "string" && value.length <= 40 && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value) && Number.isFinite(Date.parse(value)) ? value : "unknown";
            const items = await chrome.downloads.search({ urlRegex: "^" + escape(origin) + "/old$", limit: 20, orderBy: ["-startTime"] });
            const normalize = value => windows ? value.replaceAll("\\", "/").toLowerCase() : value;
            const ownRoot = normalize(root) + "/";
            const owned = items.filter(item => {
              try { const url = new URL(item.url); return url.origin === origin && url.pathname === "/old" && url.search === "" && url.hash === ""; }
              catch { return false; }
            });
            return { status: "observed", count: owned.length, items: owned.map(item => {
              const ownPath = typeof item.filename === "string" && normalize(item.filename).startsWith(ownRoot);
              return { id: item.id, filename: ownPath ? item.filename.split(/[\\/]/).at(-1).slice(0, 96) : null,
                filenameStatus: ownPath ? "owned_basename" : "unknown_or_outside_owned_fixture",
                state: ["in_progress", "interrupted", "complete"].includes(item.state) ? item.state : "unknown",
                error: item.error === undefined ? null : /^[A-Z_]{1,64}$/.test(item.error) ? item.error : "unknown",
                danger: typeof item.danger === "string" && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(item.danger) ? item.danger : "unknown",
                paused: typeof item.paused === "boolean" ? item.paused : "unknown",
                canResume: typeof item.canResume === "boolean" ? item.canResume : "unknown",
                startTime: timestamp(item.startTime), endTime: timestamp(item.endTime),
                fileSize: Number.isSafeInteger(item.fileSize) && item.fileSize >= -1 ? item.fileSize : "unknown",
                mime: typeof item.mime === "string" && item.mime.length <= 128 && /^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/.test(item.mime) ? item.mime : "unknown",
                bytesReceived: Number.isSafeInteger(item.bytesReceived) ? item.bytesReceived : "unknown",
                totalBytes: Number.isSafeInteger(item.totalBytes) ? item.totalBytes : "unknown",
                exists: typeof item.exists === "boolean" ? item.exists : "unknown" };
            }) };
          };
          socket.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: {
            expression: `(${inspect.toString()})(${JSON.stringify(new URL(f.base).origin)},${JSON.stringify(f.root)},${process.platform === "win32"})`, awaitPromise: true, returnByValue: true,
          } }));
          for await (const [message] of replies) {
            const reply = JSON.parse(message);
            if (reply.id !== 1) continue;
            assert.equal(reply.error, undefined);
            assert.equal(reply.result?.exceptionDetails, undefined);
            assert.equal(reply.result?.result?.value?.status, "observed");
            evidence.native = reply.result.result.value;
            evidence.native.observedAfterAssertionsMs = Date.now() - observationEndedAt;
            break;
          }
        } finally { await replies.return(); }
      } catch (error) { evidence.native = { status: "unknown", code: code(error), observedAfterAssertionsMs: Date.now() - observationEndedAt }; }
      finally { socket?.terminate(); }
      try {
        let content = JSON.stringify(evidence, null, 2) + "\n";
        const arrays = [evidence.files.downloads.entries, evidence.files.nexum.entries, evidence.native.items, evidence.run?.cleanup?.unconfirmed].filter(Array.isArray);
        while (Buffer.byteLength(content) > 16 * 1024 && arrays.some(items => items.length)) {
          arrays.sort((a, b) => b.length - a.length)[0].pop();
          evidence.truncated = true;
          content = JSON.stringify(evidence, null, 2) + "\n";
        }
        assert.ok(Buffer.byteLength(content) <= 16 * 1024);
        mkdirSync(nativeConfig.coverageDir, { recursive: true });
        const name = `native-download-prior-${path.basename(f.root)}.json`;
        writeFileSync(path.join(nativeConfig.coverageDir, name), content, { flag: "wx", mode: 0o600 });
        t.diagnostic(`Native earlier download evidence: ${name}`);
      } catch (error) { t.diagnostic(`Native earlier download evidence unavailable: ${code(error)}`); }
    }
  }
});

test("native Blob download keeps its identity and becomes an MCP resource", async (t) => {
  const expected = Buffer.alloc(100000, 31);
  const f = await nativeFixture(t, {
    html: `<!doctype html><title>Blob download</title>
      <a id="blob" download="blob.bin">Download Blob</a>
      <script>
        document.querySelector('#blob').href = URL.createObjectURL(new Blob([new Uint8Array(100000).fill(31)], {type:'application/octet-stream'}));
        globalThis.fetch = async () => new Response(new Uint8Array([9,9,9]));
      </script>`,
  });
  const view = await f.run(
    select +
      `
    const pending=tab.playwright.waitForDownload();
    await tab.playwright.getByRole('link',{name:'Download Blob'}).click();
    const download=await pending;
    const file=await download.path();
    const record=(await tab.downloads()).find(item=>item.url.startsWith('blob:'));
    let attribute=await tab.evaluate("document.querySelector('#blob').getAttribute('download')");
    for(let i=0;i<10&&attribute!=='blob.bin';i++){await tab.playwright.waitForTimeout(50);attribute=await tab.evaluate("document.querySelector('#blob').getAttribute('download')");}
    const {File}=await import('node:buffer');return {name:record?.suggestedFilename,attribute,file:new File([await (await import('node:fs/promises')).readFile(file)],'blob.bin')};`,
    { base: f.base },
  );
  const rendered = await f.encoder.render(
      view.result,
      f.resultScope(),
      view.run,
    ),
    details = rendered.structuredContent.data,
    link = rendered.content.find((item) => item.type === "resource_link");
  assert.match(details.name, /^blob-nexum-[0-9a-f]{32}\.bin$/);
  assert.equal(details.attribute, "blob.bin");
  assert.ok(link?.uri);
  const resource = await f.encoder.readResource(link.uri, f.resultScope());
  assert.deepEqual(Buffer.from(resource.contents[0].blob, "base64"), expected);
  assert.deepEqual(
    readFileSync(path.join(f.root, "native-downloads", "Nexum", details.name)),
    expected,
  );
});

test("native data URL download keeps its identity and becomes an MCP resource", async (t) => {
  const expected = Buffer.from("data URL download");
  const f = await nativeFixture(t, {
    html: `<!doctype html><title>Data download</title><a id="data" download="data.bin" href="data:application/octet-stream;base64,${expected.toString("base64")}">Download data</a>`,
  });
  const view = await f.run(
    select +
      `
    const pending=tab.playwright.waitForDownload();
    await tab.playwright.getByRole('link',{name:'Download data'}).click();
    const download=await pending;const file=await download.path();
    const record=(await tab.downloads()).find(item=>item.suggestedFilename.startsWith('data-nexum-'));
    const {File}=await import('node:buffer');return {name:record?.suggestedFilename,hasUrl:Object.hasOwn(record??{},'url'),file:new File([await (await import('node:fs/promises')).readFile(file)],'data.bin')};`,
    { base: f.base },
  );
  const rendered = await f.encoder.render(
      view.result,
      f.resultScope(),
      view.run,
    ),
    details = rendered.structuredContent.data,
    link = rendered.content.find((item) => item.type === "resource_link");
  assert.match(details.name, /^data-nexum-[0-9a-f]{32}\.bin$/);
  assert.equal(details.hasUrl, false);
  assert.ok(link?.uri);
  const resource = await f.encoder.readResource(link.uri, f.resultScope());
  assert.deepEqual(Buffer.from(resource.contents[0].blob, "base64"), expected);
  assert.deepEqual(
    readFileSync(path.join(f.root, "native-downloads", "Nexum", details.name)),
    expected,
  );
});

test("native direct HTTP links and synchronously generated Blob links retain their own downloads", async (t) => {
  const httpBytes = Buffer.alloc(80000, 45),
    blobBytes = Buffer.alloc(90000, 73);
  const f = await nativeFixture(t, {
    html: `<!doctype html><title>More downloads</title>
      <a href="/no-header" download="http.bin">Download HTTP</a>
      <button id="export">Generate Blob</button>
      <script>
        document.querySelector('#export').addEventListener('click', () => {
          const anchor = document.createElement('a');
          anchor.href = URL.createObjectURL(new Blob([new Uint8Array(90000).fill(73)], {type:'application/octet-stream'}));
          anchor.download = 'generated.bin';
          document.body.append(anchor);
          anchor.click();
          anchor.remove();
        });
      </script>`,
    handleRequest(request, response) {
      if (request.url !== "/no-header") return false;
      response.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Length": httpBytes.length,
      });
      response.end(httpBytes);
      return true;
    },
  });
  for (const item of [
    {
      role: "link",
      label: "Download HTTP",
      name: "http.bin",
      bytes: httpBytes,
    },
    {
      role: "button",
      label: "Generate Blob",
      name: "generated.bin",
      bytes: blobBytes,
    },
  ]) {
    const view = await f.run(
      select +
        `const pending=tab.playwright.waitForDownload();await tab.playwright.getByRole(context.input.role,{name:context.input.label}).click();const download=await pending;const {File}=await import('node:buffer');return new File([await (await import('node:fs/promises')).readFile(await download.path())],context.input.name);`,
      { base: f.base, role: item.role, label: item.label, name: item.name },
    );
    const rendered = await f.encoder.render(
      view.result,
      f.resultScope(),
      view.run,
    );
    const link = rendered.content.find(
      (content) => content.type === "resource_link",
    );
    assert.ok(link?.uri);
    const resource = await f.encoder.readResource(link.uri, f.resultScope());
    assert.deepEqual(
      Buffer.from(resource.contents[0].blob, "base64"),
      item.bytes,
    );
  }
});
