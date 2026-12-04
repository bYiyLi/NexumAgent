import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { nativeConfig, nativeFixture, select } from "./helpers/native.mjs";

function retainOwnedFacts(kind, view, facts) {
  if (!nativeConfig.coverageDir) return;
  const content = JSON.stringify({ runId: view.run.runId, runStatus: view.run.status,
    cleanup: { closed: view.run.cleanup?.closed ?? null, transferred: view.run.cleanup?.transferred ?? null,
      unconfirmedCount: view.run.cleanup?.unconfirmed?.length ?? null }, ...facts }, null, 2) + "\n";
  if (Buffer.byteLength(content) > 65536) throw Error("The owned performance/audit evidence exceeded its bound.");
  mkdirSync(nativeConfig.coverageDir, { recursive: true });
  writeFileSync(path.join(nativeConfig.coverageDir, `native-${kind}-${randomUUID()}.json`), content, { flag: "wx", mode: 0o600 });
}

test("native Phase55 timing and metrics contain actual current-page measurements without a CPU profile facade", { timeout: 120000 }, async t => {
  const f = await nativeFixture(t, {
    html: "<!doctype html><title>Native performance measurements</title><h1>Measured page</h1>",
    handleRequest(request, response) {
      if (!request.url.startsWith("/timing-resource")) return false;
      response.writeHead(200, { "Content-Type": "text/plain" });
      response.end("Measured native resource");
      return true;
    },
  });
  const view = await f.run(select + `
    await tab.playwright.evaluate('async()=>{await(await fetch("/timing-resource?token=PERFORMANCE_SECRET")).text();return true;}');
    const timing=await tab.performance.timing({limit:50,maxBytes:32768}),metrics=await tab.performance.metrics();
    return {tabId:tab.id,timing,metrics,profileAvailable:'profile' in tab.performance};
  `, { base: f.base });
  const { tabId, timing, metrics, profileAvailable } = view.result.data;
  retainOwnedFacts("performance", view, { tabId, profileAvailable,
    timing: { targetTabId: timing.target?.tabId, coverage: { scope: timing.coverage?.scope, complete: timing.coverage?.complete },
      resourceCount: timing.resources?.length, resources: timing.resources?.slice(0, 50).map(resource => ({
        ownedTimingResource: resource.url === f.base + "timing-resource", duration: resource.duration,
        startTime: resource.startTime, transferSize: resource.transferSize, initiatorType: resource.initiatorType })) },
    metrics: { targetTabId: metrics.target?.tabId, metricCount: metrics.metrics?.length,
      values: metrics.metrics?.slice(0, 64).map(metric => ({ name: metric.name, value: metric.value })) },
    timingRedacted: !/PERFORMANCE_SECRET|token=/.test(JSON.stringify(timing)) });
  assert.equal(profileAvailable, false);
  assert.equal(timing.target.tabId, tabId);
  assert.equal(timing.coverage.scope, "current-document");
  assert.equal(timing.coverage.complete, false);
  assert.ok(timing.resources.some(resource => resource.url === f.base + "timing-resource" && resource.duration >= 0));
  assert.doesNotMatch(JSON.stringify(timing), /PERFORMANCE_SECRET|token=/);
  assert.equal(metrics.target.tabId, tabId);
  assert.ok(metrics.metrics.some(metric => metric.name === "JSHeapUsedSize" && metric.value > 0));
  assert.deepEqual(view.run.cleanup.unconfirmed, []);
  assert.deepEqual((await f.cleanupFacts()).owned, []);
  t.diagnostic(JSON.stringify({ nativePerformance: true, resources: timing.resources.length, metricCount: metrics.metrics.length, profileAvailable }));
});

test("native Phase55 accessibility audit returns actual same-Run Refs for main and nested documents without page values", { timeout: 120000 }, async t => {
  const f = await nativeFixture(t, {
    html: `<!doctype html><title>Native accessibility audit</title><main><input id="audit-field" value="AUDIT_SECRET_VALUE"><input id="another-field"><iframe id="audit-frame" title="Audit frame" srcdoc="<!doctype html><title>Child audit</title><input id='child-audit-field'>"></iframe></main>`,
  });
  const view = await f.run(select + `
    await tab.playwright.frameLocator('#audit-frame').locator('#child-audit-field').waitFor({state:'visible'});
    const audit=await tab.audit.accessibility({runOnly:['wcag2a'],maxNodes:50,maxBytes:65536});
    const label=audit.issues.find(issue=>issue.id==='label');if(!label?.nodes.some(node=>node.ref))throw Error('The native label audit did not return a current Ref');
    const ref=label.nodes.find(node=>node.ref).ref;
    await tab.fill(ref,'Audit repaired');
    const changed=await tab.playwright.locator('input').evaluateAll('elements=>elements.map(element=>element.value)');
    const frameAudit=await tab.audit.accessibility({framePath:['#audit-frame'],runOnly:['wcag2a'],maxNodes:20,maxBytes:32768});
    const childLabel=frameAudit.issues.find(issue=>issue.id==='label'),childRef=childLabel?.nodes.find(node=>node.ref)?.ref;if(!childRef)throw Error('The native child audit did not return a current Ref');
    await(await tab.frame('#audit-frame')).fill(childRef,'Frame repaired');
    const childValue=await tab.playwright.frameLocator('#audit-frame').locator('#child-audit-field').evaluate('element=>element.value');
    const bounded=await tab.audit.accessibility({runOnly:['wcag2a'],maxNodes:1,maxBytes:8192});
    return {audit,frameAudit,bounded,changed,childValue};
  `, { base: f.base });
  const { audit, frameAudit, bounded, changed, childValue } = view.result.data;
  retainOwnedFacts("accessibility-audit", view, { engine: audit.engine, engineVersion: audit.engineVersion,
    mainCounts: audit.counts, frameCounts: frameAudit.counts, framePath: frameAudit.framePath,
    mainRefCount: audit.issues.flatMap(issue => issue.nodes).filter(node => node.ref).length,
    frameRefCount: frameAudit.issues.flatMap(issue => issue.nodes).filter(node => node.ref).length,
    frameRefsInExpectedFrame: frameAudit.issues.some(issue => issue.nodes.some(node => node.ref && node.framePath?.[0] === "#audit-frame")),
    boundedNodeCount: bounded.issues.flatMap(issue => issue.nodes).length,
    repairedMain: changed.includes("Audit repaired"), changedValueCount: changed.length, childValue,
    auditRedacted: !/AUDIT_SECRET_VALUE|<input|htmlSnippet/.test(JSON.stringify({ audit, frameAudit, bounded })) });
  assert.equal(audit.engine, "axe-core");
  assert.equal(audit.engineVersion, "4.14.1");
  assert.ok(audit.counts.violations > 0);
  assert.ok(changed.includes("Audit repaired"));
  assert.equal(childValue, "Frame repaired");
  assert.deepEqual(frameAudit.framePath, ["#audit-frame"]);
  assert.ok(frameAudit.issues.some(issue => issue.nodes.some(node => node.ref && node.framePath?.[0] === "#audit-frame")));
  assert.ok(bounded.issues.flatMap(issue => issue.nodes).length <= 1);
  assert.doesNotMatch(JSON.stringify({ audit, frameAudit, bounded }), /AUDIT_SECRET_VALUE|<input|htmlSnippet/);
  assert.deepEqual(view.run.cleanup.unconfirmed, []);
  assert.deepEqual((await f.cleanupFacts()).owned, []);
  t.diagnostic(JSON.stringify({ nativeAccessibility: true, engine: audit.engineVersion, violations: audit.counts.violations, frameViolations: frameAudit.counts.violations }));
});
