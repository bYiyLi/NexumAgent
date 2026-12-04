import assert from "node:assert/strict";
import test from "node:test";
import { writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { nativeFixture, select, nativeConfig } from "./helpers/native.mjs";

// Intentionally excluded from the ordinary interaction group. Execute this file
// only after verifying ownership of an isolated Xvfb DISPLAY on Linux: AX paste
// writes that display's real clipboard. Never run it on a user's desktop, and
// never read or back up a user's clipboard to make this fixture runnable.
test("native V2 AX paste follows explicit and confirmed editable targets in an isolated Xvfb clipboard", { timeout: 180000 }, async (t) => {
  assert.equal(process.platform, "linux", "BLOCKED: this paste fixture requires the explicitly owned Linux Xvfb display.");
  assert.equal(nativeConfig.headful, true);
  assert.match(process.env.DISPLAY ?? "", /^:\d+(?:\.\d+)?$/, "BLOCKED: select the verified isolated Xvfb DISPLAY explicitly.");
  const f = await nativeFixture(t, {
    html: `<!doctype html><title>V2 isolated AX paste pointer targets</title><style>body{margin:12px}input,textarea{display:block;box-sizing:border-box;width:240px;height:38px;margin:20px 0}</style>
    <input id="explicit" aria-label="Explicit paste field"><textarea id="implicit" aria-label="Focused paste field"></textarea><script>
    window.mouseEvents=[];window.pasteEvents=[];window.inputEvents=[];
    for(const type of ['pointermove','pointerdown','pointerup','mousemove','mousedown','mouseup','click'])document.addEventListener(type,event=>mouseEvents.push({type,trusted:event.isTrusted}),true);
    document.addEventListener('paste',event=>pasteEvents.push({trusted:event.isTrusted,target:event.target.id}),true);
    document.addEventListener('input',event=>inputEvents.push({trusted:event.isTrusted,target:event.target.id,inputType:event.inputType??null}),true);
    </script>`,
  });
  const view = await f.run(select + `
    await selected.tabs.select(tab.id);
    const snapshot=await tab.ax.snapshot();
    /** @param {string} name */
    const index=name=>{const node=snapshot.nodes.find(node=>node.role==='textbox'&&node.name===name);if(!node)throw Error('The actual AX textbox was not observed: '+name);return node.index;};
    /** @type {Array<{selector:string,point:unknown,rect:unknown}>} */
    const observations=[];
    /** @param {string} selector */
    const record=async(selector)=>{await tab.playwright.waitForTimeout(550);const point=await tab.playwright.evaluate('()=>{const layer=document.querySelector("[data-nexum-visual-layer]");if(!layer)return null;const matrix=new DOMMatrixReadOnly(layer.style.transform);return {x:matrix.m41,y:matrix.m42};}');const rect=await tab.playwright.locator(selector).evaluate('element=>{const r=element.getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height};}');observations.push({selector,point,rect});};
    await tab.ax.paste(index('Explicit paste field'),'Explicit AX paste',{format:'text'});await record('#explicit');
    const explicit=await tab.playwright.evaluate('()=>({value:document.querySelector("#explicit").value,focused:document.activeElement?.id,mouseEvents:window.mouseEvents,pasteEvents:window.pasteEvents,inputEvents:window.inputEvents})');
    await tab.ax.pressKey(index('Focused paste field'),'End');
    await tab.cua.move({x:600,y:320});await tab.playwright.waitForTimeout(550);
    const focusedBefore=await tab.playwright.evaluate('()=>{window.mouseEvents=[];window.pasteEvents=[];window.inputEvents=[];return document.activeElement?.id;}');
    await tab.ax.paste(null,'Focused AX paste',{format:'text'});await record('#implicit');
    const implicit=await tab.playwright.evaluate('()=>({value:document.querySelector("#implicit").value,focused:document.activeElement?.id,mouseEvents:window.mouseEvents,pasteEvents:window.pasteEvents,inputEvents:window.inputEvents})');
    if(implicit===null||typeof implicit!=='object'||Array.isArray(implicit)||
      !('focused' in implicit)||typeof implicit.focused!=='string'||
      !('value' in implicit)||typeof implicit.value!=='string'||
      !('mouseEvents' in implicit)||!Array.isArray(implicit.mouseEvents)||
      !('pasteEvents' in implicit)||!Array.isArray(implicit.pasteEvents)||
      !('inputEvents' in implicit)||!Array.isArray(implicit.inputEvents))throw Error('The actual focused paste facts have an invalid shape');
    return {observations,explicit,implicit:{...implicit,focusedBefore}};
  `, { base: f.base }, { timeoutMs: 150000 });
  const { observations, explicit, implicit } = view.result.data;
  if (nativeConfig.coverageDir) writeFileSync(
    path.join(nativeConfig.coverageDir, `native-v2-ax-paste-${randomUUID()}.json`),
    JSON.stringify({ runId: view.run.runId, cleanup: view.run.cleanup,
      clipboardScope: { platform: process.platform, display: process.env.DISPLAY },
      observations,
      explicit: { value: explicit.value, focused: explicit.focused, mouseEvents: explicit.mouseEvents,
        pasteEvents: explicit.pasteEvents, inputEvents: explicit.inputEvents },
      implicit: { value: implicit.value, focused: implicit.focused, focusedBefore: implicit.focusedBefore,
        mouseEvents: implicit.mouseEvents, pasteEvents: implicit.pasteEvents, inputEvents: implicit.inputEvents } }, null, 2) + "\n",
    { mode: 0o600 });
  assert.equal(observations.length, 2);
  for (const { selector, point, rect } of observations)
    assert.ok(point && point.x >= rect.x && point.x <= rect.x + rect.width && point.y >= rect.y && point.y <= rect.y + rect.height,
      JSON.stringify({ selector, point, rect }));
  for (const [facts, target, value] of [[explicit, "explicit", "Explicit AX paste"], [implicit, "implicit", "Focused AX paste"]]) {
    assert.equal(facts.value, value);
    assert.equal(facts.focused, target);
    assert.deepEqual(facts.mouseEvents, []);
    assert.equal(facts.pasteEvents.length, 1);
    assert.deepEqual(facts.pasteEvents[0], { trusted: true, target });
    assert.ok(facts.inputEvents.some(event => event.trusted && event.target === target && event.inputType === "insertFromPaste"));
  }
  assert.equal(implicit.focusedBefore, "implicit");
  assert.deepEqual(view.run.cleanup.unconfirmed, []);
  assert.deepEqual((await f.cleanupFacts()).owned, []);
  t.diagnostic(JSON.stringify({ pasteTargets: observations.length, extraMouseEvents: 0,
    trustedPastes: explicit.pasteEvents.length + implicit.pasteEvents.length,
    clipboardScope: { platform: process.platform, display: process.env.DISPLAY } }));
});
