import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { nativeConfig, nativeFixture, select } from "./helpers/native.mjs";

function retainOwnedFacts(kind, view, facts) {
  if (!nativeConfig.coverageDir) return;
  const content = JSON.stringify({ runId: view.run.runId, runStatus: view.run.status,
    cleanup: { closed: view.run.cleanup?.closed ?? null, transferred: view.run.cleanup?.transferred ?? null,
      unconfirmedCount: view.run.cleanup?.unconfirmed?.length ?? null }, ...facts }, null, 2) + "\n";
  if (Buffer.byteLength(content) > 32768) throw Error("The owned storage/diagnostics evidence exceeded its bound.");
  mkdirSync(nativeConfig.coverageDir, { recursive: true });
  writeFileSync(path.join(nativeConfig.coverageDir, `native-${kind}-${randomUUID()}.json`), content, { flag: "wx", mode: 0o600 });
}

const html = `<!doctype html><meta charset="utf-8"><title>Phase55 storage and diagnostics</title>
<h1 id="ready">Phase55 storage and diagnostics</h1><script>
localStorage.setItem('theme','dark');localStorage.setItem('layout','two columns');
localStorage.setItem('auth_token','STORAGE_PRIVATE_VALUE');sessionStorage.setItem('tab-setting','this tab');
document.cookie='phase55-cookie=COOKIE_PRIVATE_VALUE; Path=/; SameSite=Lax';
document.querySelector('#ready').dataset.ready='yes';
</script>`;

test("native Phase55 storage and cookie metadata stay document-bound and redact values", { timeout: 120000 }, async t => {
  const f = await nativeFixture(t, { html });
  const view = await f.run(select + `
    await tab.playwright.locator('#ready[data-ready=yes]').waitFor({state:'visible'});
    const localKeys=await tab.storage.local.keys();
    const localEntries=await tab.storage.local.entries();
    const localGet=await tab.storage.local.get('theme');
    const secretGet=await tab.storage.local.get('auth_token');
    const sessionKeys=await tab.storage.session.keys();
    const sessionEntries=await tab.storage.session.entries();
    const sessionGet=await tab.storage.session.get('tab-setting');
    const first=await tab.storage.local.keys({limit:1});
    const second=await tab.storage.local.keys({cursor:first.nextCursor,limit:1});
    let denied;
    try{await tab.storage.local.entries({origin:'https://different.example'});denied='unexpected';}catch(cause){denied=cause.code;}
    const cookies=await selected.cookies.list({tabId:tab.id});
    await tab.reload();
    let stale;
    try{await tab.storage.local.keys({cursor:first.nextCursor});stale='unexpected';}catch(cause){stale=cause.code;}
    return {localKeys,localEntries,localGet,secretGet,sessionKeys,sessionEntries,sessionGet,first,second,denied,cookies,stale};
  `, { base: f.base });
  const data = view.result.data;
  retainOwnedFacts("storage-metadata", view, {
    localKeyCount: data.localKeys.items.length, themeKeyObserved: data.localKeys.items.includes("theme"),
    redactedKeyObserved: data.localKeys.items.includes("[redacted]"),
    themeEntry: data.localEntries.items.find(item => item.key === "theme")?.value, themeValue: data.localGet.value,
    secretValueRedacted: data.secretGet.value === "[redacted]", sessionKeyCount: data.sessionKeys.items.length,
    expectedSessionKeyObserved: data.sessionKeys.items.includes("tab-setting"),
    expectedSessionEntry: data.sessionEntries.items.find(item => item.key === "tab-setting")?.value,
    expectedSessionValue: data.sessionGet.value,
    pagination: { firstCount: data.first.items.length, hasNext: Boolean(data.first.nextCursor), secondCount: data.second.items.length },
    denied: data.denied, stale: data.stale, cookieCount: data.cookies.items.length,
    expectedCookieObserved: data.cookies.items.some(cookie => cookie.name === "phase55-cookie"),
    cookieValuesExcluded: data.cookies.items.every(cookie => !Object.hasOwn(cookie, "value")),
    storageRedacted: !/STORAGE_PRIVATE_VALUE|COOKIE_PRIVATE_VALUE/.test(JSON.stringify(data)) });
  assert.ok(data.localKeys.items.includes("theme"));
  assert.ok(data.localKeys.items.includes("[redacted]"));
  assert.equal(data.localEntries.items.find(item => item.key === "theme").value, "dark");
  assert.equal(data.localGet.value, "dark");
  assert.equal(data.secretGet.value, "[redacted]");
  assert.deepEqual(data.sessionKeys.items, ["tab-setting"]);
  assert.equal(data.sessionEntries.items[0].value, "this tab");
  assert.equal(data.sessionGet.value, "this tab");
  assert.ok(data.first.nextCursor);
  assert.equal(data.second.items.length, 1);
  assert.equal(data.denied, "PERMISSION_DENIED");
  assert.equal(data.stale, "STALE_REF");
  assert.ok(data.cookies.items.some(cookie => cookie.name === "phase55-cookie"));
  assert.ok(data.cookies.items.every(cookie => !Object.hasOwn(cookie, "value")));
  assert.doesNotMatch(JSON.stringify(data), /STORAGE_PRIVATE_VALUE|COOKIE_PRIVATE_VALUE/);
  assert.deepEqual(view.run.cleanup.unconfirmed, []);
  assert.deepEqual((await f.cleanupFacts()).owned, []);
});

test("native Phase55 diagnostics and target trace return bounded current-tab evidence", { timeout: 120000 }, async t => {
  const f = await nativeFixture(t, { html });
  const view = await f.run(select + `
    await tab.cdp.send('Runtime.disable',{});
    await tab.cdp.send('Runtime.evaluate',{expression:"(()=>{console.info('PRE_SUBSCRIBE_PRIVATE');return true;})()",returnByValue:true});
    await tab.playwright.waitForTimeout(25);
    await tab.diagnostics.console({includeText:true});
    await tab.diagnostics.errors({includeText:true});
    const descriptor=await tab.diagnostics.trace.start({maxDurationMs:10000,maxEvents:100,maxBytes:65536});
    const other=await selected.tabs.new(context.input.base+'?other');
    await other.diagnostics.console({includeText:true});
    await other.evaluate("(()=>{console.info('OTHER_TAB_PRIVATE');return true;})()");
    await other.close();
    await tab.evaluate("(()=>{console.info('main diagnostic token=LOG_PRIVATE_VALUE');setTimeout(()=>{throw new Error('ERROR_PRIVATE_VALUE')},0);return true;})()");
    await tab.playwright.waitForTimeout(100);
    const consolePage=await tab.diagnostics.console({includeText:true});
    const errors=await tab.diagnostics.errors({includeText:true});
    const artifact=await tab.diagnostics.trace.stop();
    const bytes=await (await import('node:fs/promises')).readFile(artifact.path);
    const {File}=await import('node:buffer');
    return {descriptor,consolePage,errors,artifact,trace:JSON.parse(bytes.toString('utf8')),
      file:new File([bytes],artifact.name,{type:artifact.mimeType})};
  `, { base: f.base });
  const data = view.result.data;
  retainOwnedFacts("diagnostics-trace-summary", view, { source: data.descriptor.source,
    consoleCount: data.consolePage.entries.length, mainDiagnosticObserved: data.consolePage.entries.some(entry => entry.text?.includes("main diagnostic")),
    consoleRedacted: !/OTHER_TAB_PRIVATE|LOG_PRIVATE_VALUE|PRE_SUBSCRIBE_PRIVATE/.test(JSON.stringify(data.consolePage)),
    errorCount: data.errors.entries.length, currentErrorCount: data.errors.entries.filter(entry => entry.revoked !== true).length,
    errorsRedacted: !/ERROR_PRIVATE_VALUE/.test(JSON.stringify(data.errors)),
    traceEventCount: data.trace.traceEvents.length,
    consoleEventCount: data.trace.traceEvents.filter(event => event.name === "Runtime.consoleAPICalled").length,
    exceptionEventCount: data.trace.traceEvents.filter(event => event.name === "Runtime.exceptionThrown").length,
    metadata: { source: data.trace.metadata.source, browserGlobalTrace: data.trace.metadata.browserGlobalTrace, cpuProfile: data.trace.metadata.cpuProfile },
    traceRedacted: !/PRIVATE|https?:\/\//.test(JSON.stringify(data.trace)),
    artifact: { mimeType: data.artifact.mimeType, size: data.artifact.size, sha256: data.artifact.sha256 } });
  assert.equal(data.descriptor.source, "target-cdp-events");
  assert.ok(data.consolePage.entries.some(entry => entry.text?.includes("main diagnostic")));
  assert.ok(data.errors.entries.some(entry => entry.revoked !== true));
  assert.doesNotMatch(JSON.stringify(data.consolePage), /OTHER_TAB_PRIVATE|LOG_PRIVATE_VALUE|PRE_SUBSCRIBE_PRIVATE/);
  assert.doesNotMatch(JSON.stringify(data.errors), /ERROR_PRIVATE_VALUE/);
  assert.ok(data.trace.traceEvents.some(event => event.name === "Runtime.consoleAPICalled"));
  assert.ok(data.trace.traceEvents.some(event => event.name === "Runtime.exceptionThrown"));
  assert.equal(data.trace.metadata.source, "target-cdp-events");
  assert.equal(data.trace.metadata.browserGlobalTrace, false);
  assert.equal(data.trace.metadata.cpuProfile, false);
  assert.doesNotMatch(JSON.stringify(data.trace), /PRIVATE|https?:\/\//);
  const bytes = readFileSync(data.artifact.path);
  assert.equal(data.artifact.mimeType, "application/json");
  assert.equal(data.artifact.size, bytes.length);
  assert.equal(data.artifact.sha256, createHash("sha256").update(bytes).digest("hex"));
  assert.ok(bytes.length <= 65536);
  const rendered = await f.encoder.render(view.result, f.resultScope(), view.run);
  assert.ok(rendered.content.some(item => item.type === "resource_link" && item.mimeType === "application/json"));
  assert.deepEqual(view.run.cleanup.unconfirmed, []);
  assert.deepEqual((await f.cleanupFacts()).owned, []);
});
