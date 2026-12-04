import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { nativeConfig, nativeFixture, select } from "./helpers/native.mjs";

test("native writes verify the original control and preserve unknown effects without repeating input", { timeout: 120000 }, async t => {
  const f = await nativeFixture(t, { html: `<!doctype html><title>Action verification</title>
    <input id="field" aria-label="Field" oninput="window.effects=(window.effects||0)+1">
    <input id="rewritten" aria-label="Rewritten" oninput="window.rewrites=(window.rewrites||0)+1;this.value=this.value.toUpperCase()">
    <input id="replaced" aria-label="Replaced" oninput="window.replacements=(window.replacements||0)+1;const replacement=this.cloneNode();replacement.removeAttribute('oninput');replacement.value=this.value;this.replaceWith(replacement)">
    <input id="checkbox" type="checkbox" aria-label="Enabled">
    <select id="choice" aria-label="Choice"><option value="a">Alpha</option><option value="b">Beta</option></select>
    <button id="save" onclick="document.querySelector('#status').textContent='Saved'">Save</button><p id="status">Ready</p>` });
  const result = await f.run(select + `
    const field=tab.playwright.getByLabel("Field",{exact:true});
    const value=await field.fill("typed",{expect:{kind:"value",value:"typed"}});
    const checkbox=await tab.playwright.getByLabel("Enabled",{exact:true}).check({expect:{kind:"checked",checked:true}});
    const selection=await tab.playwright.getByLabel("Choice",{exact:true}).selectOption({label:"Beta"},{expect:{kind:"selected",values:["b"]}});
    const failure=async action=>{try{await action();return {unexpected:true};}catch(error){return {code:error.code,effect:error.effect??error.details?.effect,dispatched:error.dispatched??error.details?.dispatched};}};
    const rewritten=await failure(()=>tab.playwright.getByLabel("Rewritten",{exact:true}).fill("lower"));
    const replaced=await failure(()=>tab.playwright.getByLabel("Replaced",{exact:true}).fill("same value"));
    const missing=await failure(()=>field.fill("once",{timeoutMs:2000,expect:{kind:"text",value:"Never appears",timeoutMs:100}}));
    const observed=await tab.semanticSnapshot();const save=observed.nodes.find(node=>node.attributes?.id==="save");
    const saved=await tab.click(save.ref,{expect:{kind:"text",value:"Saved",timeoutMs:1000}});
    return {matched:[value.matched,checkbox.matched,selection.matched],rewritten,replaced,missing,saved:saved.ok,
      actual:await tab.evaluate("({effects:window.effects,rewrites:window.rewrites,replacements:window.replacements,value:document.querySelector('#field').value,checked:document.querySelector('#checkbox').checked,choice:document.querySelector('#choice').value,status:document.querySelector('#status').textContent})")};
  `, { base: f.base }, { timeoutMs: 90000 });
  const data = result.result.data;
  if (nativeConfig.coverageDir) {
    const facts = { runId: result.run.runId, runStatus: result.run.status,
      cleanup: { closed: result.run.cleanup?.closed ?? null, transferred: result.run.cleanup?.transferred ?? null,
        unconfirmedCount: result.run.cleanup?.unconfirmed?.length ?? null },
      matched: data.matched, rewritten: data.rewritten, replaced: data.replaced, missing: data.missing, saved: data.saved,
      actual: { effects: data.actual?.effects, rewrites: data.actual?.rewrites, replacements: data.actual?.replacements,
        value: data.actual?.value, checked: data.actual?.checked, choice: data.actual?.choice, status: data.actual?.status } };
    const content = JSON.stringify(facts, null, 2) + "\n";
    if (Buffer.byteLength(content) > 16384) throw Error("The owned action-verification evidence exceeded its bound.");
    mkdirSync(nativeConfig.coverageDir, { recursive: true });
    writeFileSync(path.join(nativeConfig.coverageDir, `native-action-verification-${randomUUID()}.json`), content, { flag: "wx", mode: 0o600 });
  }
  assert.deepEqual(data.matched, [true, true, true]);
  assert.equal(data.rewritten.code, "INPUT_UNCONFIRMED");
  assert.equal(data.replaced.code, "INPUT_UNCONFIRMED");
  assert.equal(data.missing.code, "EXPECTATION_UNCONFIRMED");
  assert.equal(data.saved, true);
  assert.deepEqual(data.actual, { effects: 2, rewrites: 1, replacements: 1, value: "once", checked: true, choice: "b", status: "Saved" });
  assert.deepEqual(result.run.cleanup.unconfirmed, []);
});
