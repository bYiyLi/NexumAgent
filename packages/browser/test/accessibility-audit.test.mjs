import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { auditAccessibility, auditDocument } from "../browser-extension/accessibility-audit.js";

function fixture(t, settings = {}) {
  const calls = [];
  const stop = new AbortController();
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  let pageVersion = 2;
  const target = { browserId: "browser", bootId: "boot", browserSessionId: "session", generation: 1, tabId: "1", controlEpoch: "epoch" };
  const pending = new Map();
  const chrome = {
    runtime: { getURL: name => `chrome-extension://fixture/${name}` },
    debugger: { async sendCommand(source, method, params) {
      calls.push({ source, method, params });
      if (method === "Runtime.evaluate") {
        if (settings.holdInjection) { entered.resolve(); await gate.promise; }
        return { result: { value: true } };
      }
      if (method === "Runtime.callFunctionOn" && params.functionDeclaration.includes("function auditDocument")) {
        entered.resolve();
        if (settings.holdAudit) await gate.promise;
        if (settings.navigate) pageVersion++;
        if (settings.domBudget) return { exceptionDetails: { text: "AUDIT_DOM_BUDGET" } };
        return { result: { objectId: "audit-result" } };
      }
      if (method === "Runtime.callFunctionOn" && params.functionDeclaration.includes("this.metadata"))
        return { result: { value: settings.metadata ?? {
          engineVersion: "4.14.1", returnedNodes: 2, elementCount: 8, frameCount: settings.frames ?? 0, affectedNodes: 2, omittedNodes: 0,
          counts: { violations: 1, incomplete: 0, passes: 2, inapplicable: 3 },
          issues: [{ id: "label", kind: "violations", impact: "serious", tags: ["wcag2a"], help: "Form elements must have labels", nodeCount: 2, nodeIndexes: [0, 1] }],
        } } };
      if (method === "Runtime.callFunctionOn" && params.functionDeclaration.startsWith("function(request,start,end)"))
        return { result: { value: { ok: true, value: [{ ref: "actual-ref-1" }, settings.refUnavailable ? { reason: "reference_budget_exhausted" } : { ref: "actual-ref-2" }] } } };
      if (method === "Runtime.callFunctionOn" && params.functionDeclaration.includes("function cleanupAudit"))
        return settings.cleanupFails ? { exceptionDetails: { text: "Page-sensitive exception" } } : { result: { value: true } };
      return {};
    } },
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    calls.push({ method: "asset", url });
    return new Response("globalThis.axe={version:'4.14.1'};");
  };
  t.after(() => { globalThis.fetch = originalFetch; gate.resolve(); });
  const ctx = { target, lease: { pending }, actionId: "audit-action", signal: stop.signal, started: performance.now(), budgetMs: 10000,
    router: {
      target: () => ({ ...target, pageVersion }), version: () => pageVersion, referenceLease: () => "lease:epoch",
      attach: async () => {}, page: async (_ctx, args) => { calls.push({ method: "page", command: args.command }); return "complete"; },
      send: async (_ctx, method) => { assert.equal(method, "Page.getFrameTree"); return { frameTree: { frame: { id: "main" } } }; },
      frameContext: async (_ctx, frameId, world) => { assert.equal(frameId, "main"); assert.equal(world, "extension"); return 41; },
      frameSource: () => undefined,
    },
  };
  return { ctx, chrome, calls, stop, entered, gate, pending };
}

test("audit projects static rules and same-world actual Refs without exporting raw page data", async t => {
  const f = fixture(t, { frames: 1, refUnavailable: true });
  const result = await auditAccessibility(f.ctx, {}, f.chrome);
  assert.equal(result.engineVersion, "4.14.1");
  assert.equal(result.coverage, "partial");
  assert.deepEqual(result.warnings, ["child_frames_not_audited", "audit_ref_unavailable"]);
  assert.deepEqual(result.issues[0].nodes, [{ ref: "actual-ref-1" }, { refUnavailable: "reference_budget_exhausted" }]);
  assert.equal(f.calls[0].url, "chrome-extension://fixture/axe-core.js");
  assert.ok(f.calls.some(call => call.method === "page" && call.command === "readyState"));
  const bind = f.calls.find(call => call.params?.functionDeclaration?.startsWith("function(request,start,end)"));
  assert.deepEqual(bind.params.arguments[0].value, { command: "captureRefs", pageVersion: 2, leaseId: "lease:epoch" });
  assert.equal(f.calls.find(call => call.method === "Runtime.evaluate").params.contextId, 41);
  assert.ok(f.calls.some(call => call.method === "Runtime.releaseObject" && call.params.objectId === "audit-result"));
  assert.equal(f.pending.size, 0);
});

test("audit cancellation retains actual native work until it settles and cleans the engine", async t => {
  const f = fixture(t, { holdAudit: true });
  const operation = auditAccessibility(f.ctx, {}, f.chrome);
  const rejected = assert.rejects(operation, /cancel audit/);
  await f.entered.promise;
  f.stop.abort(new Error("cancel audit"));
  await rejected;
  assert.equal(f.pending.size, 1);
  assert.equal(f.calls.some(call => call.params?.functionDeclaration?.includes("this.metadata")), false);
  const physicalWork = [...f.pending.keys()][0];
  f.gate.resolve();
  await Promise.allSettled([physicalWork]);
  assert.equal(f.pending.size, 0);
  assert.equal(f.calls.some(call => call.params?.functionDeclaration?.includes("this.metadata")), false);
  assert.ok(f.calls.some(call => call.params?.functionDeclaration?.includes("function cleanupAudit")));
});

test("cancel during engine injection does not start a later audit", async t => {
  const f = fixture(t, { holdInjection: true });
  const operation = auditAccessibility(f.ctx, {}, f.chrome);
  const rejected = assert.rejects(operation, /cancel injection/);
  await f.entered.promise;
  f.stop.abort(new Error("cancel injection"));
  await rejected;
  const physicalWork = [...f.pending.keys()][0];
  f.gate.resolve();
  await Promise.allSettled([physicalWork]);
  assert.equal(f.calls.some(call => call.params?.functionDeclaration?.includes("function auditDocument")), false);
  assert.ok(f.calls.some(call => call.params?.functionDeclaration?.includes("function cleanupAudit")));
});

test("audit cleanup exceptions remain unconfirmed instead of claiming native closure", async t => {
  const f = fixture(t, { cleanupFails: true });
  await assert.rejects(auditAccessibility(f.ctx, {}, f.chrome), { code: "CDP_DISCONNECTED" });
  assert.equal(f.ctx.lease.unconfirmedControls, true);
  assert.equal(f.pending.size, 0);
});

test("audit rejects a changed document before creating references", async t => {
  const f = fixture(t, { navigate: true });
  await assert.rejects(auditAccessibility(f.ctx, {}, f.chrome), { code: "STALE_REF" });
  assert.equal(f.calls.some(call => call.params?.functionDeclaration?.startsWith("function(request,start,end)")), false);
  assert.ok(f.calls.some(call => call.method === "Runtime.releaseObject"));
});

test("audit output obeys the byte budget and reports truncation", async t => {
  const f = fixture(t);
  const issue = { id: "label", kind: "violations", impact: "serious", tags: ["wcag2a"], help: "Static help".repeat(100), nodeCount: 1, nodeIndexes: [0] };
  f.chrome.debugger.sendCommand = new Proxy(f.chrome.debugger.sendCommand, { apply: async (fn, receiver, args) => {
    if (args[1] === "Runtime.callFunctionOn" && args[2].functionDeclaration.includes("this.metadata"))
      return { result: { value: { engineVersion: "4.14.1", returnedNodes: 0, elementCount: 4, frameCount: 0, affectedNodes: 4, omittedNodes: 4,
        counts: { violations: 4, incomplete: 0, passes: 0, inapplicable: 0 }, issues: Array.from({ length: 4 }, () => ({ ...issue, nodeIndexes: [] })) } } };
    return Reflect.apply(fn, receiver, args);
  } });
  const result = await auditAccessibility(f.ctx, { maxBytes: 1024 }, f.chrome);
  assert.equal(result.truncated, true);
  assert.equal(result.coverage, "partial");
  assert.ok(new TextEncoder().encode(JSON.stringify(result)).byteLength <= 1024);
});

function engineScope({ count = 2, maxNodes = 1, duplicateIssue = false } = {}) {
  const document = { createTreeWalker: () => { let index = 0; return { nextNode: () => ++index <= count ? { tagName: "INPUT" } : null }; } };
  const elements = Array.from({ length: 2 }, () => ({ isConnected: true, ownerDocument: document, value: "PASSWORD_SECRET" }));
  const calls = [];
  const engine = { version: "4.14.1", configure: value => calls.push(value),
    getRules: () => [{ ruleId: "label", help: "Form elements must have labels", helpUrl: "https://dequeuniversity.com/rules/axe/4.14/label", tags: ["wcag2a", "cat.forms"] }],
    run: async (_document, options) => {
      calls.push(options);
      const issue = { id: "label", impact: "serious", html: "PASSWORD_SECRET", nodes: elements.map(element => ({ element, html: "PASSWORD_SECRET", failureSummary: "PASSWORD_SECRET", any: [{ data: "PASSWORD_SECRET" }] })) };
      return { violations: duplicateIssue ? [issue, issue] : [issue], incomplete: [], passes: [], inapplicable: [] };
    },
  };
  const sandbox = { document, Map, Object, Symbol };
  sandbox[Symbol.for("nexum.browser.accessibility.audit")] = { engine };
  const execute = vm.runInNewContext(`(${auditDocument.toString()})`, sandbox);
  return { execute: () => execute({ runOnly: ["wcag2a"], maxNodes }), calls };
}

test("in-page audit disables network/frame preload and exports only fixed metadata with a node budget", async () => {
  const f = engineScope();
  const result = await f.execute();
  assert.equal(result.elements.length, 1);
  assert.equal(result.metadata.omittedNodes, 1);
  assert.doesNotMatch(JSON.stringify(result.metadata), /PASSWORD_SECRET|failureSummary|html/);
  assert.equal(f.calls[0].noHtml, true);
  assert.equal(f.calls[1].preload, false);
  assert.equal(f.calls[1].iframes, false);
  assert.equal(f.calls[1].elementRef, true);
});

test("in-page audit rejects a large DOM before running axe", async () => {
  const f = engineScope({ count: 10001 });
  await assert.rejects(f.execute(), /AUDIT_DOM_BUDGET/);
  assert.deepEqual(f.calls, []);
});


test("audit deadline preserves the still-running native promise until real cleanup", async t => {
  const f = fixture(t, { holdAudit: true });
  const operation = auditAccessibility(f.ctx, { timeoutMs: 20 }, f.chrome);
  const rejected = assert.rejects(operation, { code: "TIMEOUT" });
  await f.entered.promise;
  await rejected;
  assert.equal(f.pending.size, 1);
  const physicalWork = [...f.pending.keys()][0];
  f.gate.resolve();
  await Promise.allSettled([physicalWork]);
  assert.equal(f.pending.size, 0);
  assert.equal(f.calls.some(call => call.params?.functionDeclaration?.includes("this.metadata")), false);
  assert.ok(f.calls.some(call => call.params?.functionDeclaration?.includes("function cleanupAudit")));
});

test("audit rejects unsupported tags before any engine injection", async t => {
  const f = fixture(t);
  await assert.rejects(auditAccessibility(f.ctx, { runOnly: ["wcag22aaa"] }, f.chrome), { code: "INVALID_ARGUMENT" });
  assert.deepEqual(f.calls, []);
});


test("node budget also bounds repeated element associations across rules", async () => {
  const f = engineScope({ maxNodes: 2, duplicateIssue: true });
  const result = await f.execute();
  assert.equal(result.elements.length, 2);
  assert.equal(result.metadata.issues.reduce((sum, issue) => sum + issue.nodeIndexes.length, 0), 2);
  assert.equal(result.metadata.omittedNodes, 2);
});
