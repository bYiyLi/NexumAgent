import { BrowserActionError, requireValue, nativeId } from "./errors.js";
import { requireBudget, narrowerBudget, deadlineTimer } from "./deadline.js";
import { framePage } from "./frames.js";
import { pageCommand } from "./page.js";

const engineVersion = "4.14.1";
const defaultTags = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
const tags = new Set([...defaultTags, "wcag2aaa", "best-practice"]);
const encoder = new TextEncoder();

/** Runs in the selected isolated document. Native elements stay in this world. */
export async function auditDocument(options) {
  const state = globalThis[Symbol.for("nexum.browser.accessibility.audit")];
  if (!state?.engine) throw new Error("AUDIT_ENGINE_UNAVAILABLE");
  let elementCount = 0, frameCount = 0;
  const roots = [document];
  while (roots.length) {
    const walker = document.createTreeWalker(roots.pop(), 1);
    let node;
    while ((node = walker.nextNode())) {
      if (++elementCount > 10000) throw new Error("AUDIT_DOM_BUDGET");
      if (node.shadowRoot?.mode === "open") roots.push(node.shadowRoot);
      if (node.tagName === "IFRAME" || node.tagName === "FRAME") frameCount++;
    }
  }
  const engine = state.engine;
  engine.configure({ noHtml: true });
  const rules = new Map(engine.getRules().map(rule => [rule.ruleId, rule]));
  const result = await engine.run(document, {
    runOnly: { type: "tag", values: options.runOnly },
    iframes: false, preload: false, elementRef: true,
    selectors: false, ancestry: false, xpath: false,
    resultTypes: ["violations", "incomplete"],
  });
  const elements = [], indexes = new Map(), issues = [];
  let affectedNodes = 0, omittedNodes = 0, emittedNodes = 0;
  for (const kind of ["violations", "incomplete"]) {
    for (const issue of result[kind] ?? []) {
      const rule = rules.get(issue.id);
      if (!rule) continue;
      const nodeIndexes = [];
      for (const entry of issue.nodes ?? []) {
        affectedNodes++;
        const element = entry.element;
        if (!element?.isConnected || element.ownerDocument !== document) {
          omittedNodes++;
          continue;
        }
        if (emittedNodes >= options.maxNodes) { omittedNodes++; continue; }
        let index = indexes.get(element);
        if (index === undefined) {
          index = elements.length;
          indexes.set(element, index);
          elements.push(element);
        }
        nodeIndexes.push(index);
        emittedNodes++;
      }
      issues.push({
        id: issue.id, kind,
        impact: ["minor", "moderate", "serious", "critical"].includes(issue.impact) ? issue.impact : null,
        tags: rule.tags.filter(tag => /^(?:wcag\d+a*|best-practice|cat\.[a-z-]+)$/.test(tag)),
        help: rule.help,
        ...(typeof rule.helpUrl === "string" && rule.helpUrl.startsWith("https://dequeuniversity.com/") ? { helpUrl: rule.helpUrl } : {}),
        nodeCount: issue.nodes?.length ?? 0,
        nodeIndexes,
      });
    }
  }
  return { elements, metadata: {
    engineVersion: engine.version, issues, elementCount, frameCount, affectedNodes, omittedNodes,
    returnedNodes: elements.length,
    counts: Object.fromEntries(["violations", "incomplete", "passes", "inapplicable"].map(kind => [kind, result[kind]?.length ?? 0])),
  } };
}

function cleanupAudit(token) {
  const slot = Symbol.for("nexum.browser.accessibility.audit");
  const state = globalThis[slot];
  if (state?.token !== token) return false;
  try { state.engine?.teardown(); }
  finally {
    if (globalThis.axe === state.engine) {
      if (state.hadOwn) globalThis.axe = state.previous;
      else delete globalThis.axe;
    }
    delete globalThis[slot];
  }
  return true;
}

function boundAudit(result, maxBytes) {
  if (encoder.encode(JSON.stringify(result)).byteLength <= maxBytes) return result;
  result.coverage = "partial";
  result.truncated = true;
  result.warnings = [...new Set([...result.warnings, "audit_byte_budget_exhausted"])];
  const issues = result.issues;
  let low = 0, high = issues.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    result.issues = issues.slice(0, middle);
    if (encoder.encode(JSON.stringify(result)).byteLength <= maxBytes) low = middle;
    else high = middle - 1;
  }
  result.issues = issues.slice(0, low);
  requireValue(encoder.encode(JSON.stringify(result)).byteLength <= maxBytes,
    "OUTPUT_TOO_LARGE", "The accessibility audit budget cannot hold its metadata.");
  return result;
}

/** One-shot audit. The third argument is the router's admitted native Chrome handle. */
export async function auditAccessibility(ctx, args = {}, chrome) {
  requireValue(chrome?.debugger?.sendCommand && chrome?.runtime?.getURL,
    "PROTOCOL_MISMATCH", "Accessibility audit needs the admitted native browser handle.");
  const options = args.options ?? args;
  const framePath = options.framePath ?? [];
  const runOnly = options.runOnly ?? defaultTags;
  const maxNodes = options.maxNodes ?? 100;
  const maxBytes = options.maxBytes ?? 256 * 1024;
  requireValue(Array.isArray(framePath) && framePath.length <= 8 && framePath.every(value => typeof value === "string" && value.length > 0 && value.length <= 8192));
  requireValue(Array.isArray(runOnly) && runOnly.length > 0 && runOnly.length <= tags.size && runOnly.every(value => tags.has(value)));
  requireValue(Number.isInteger(maxNodes) && maxNodes >= 1 && maxNodes <= 1000);
  requireValue(Number.isInteger(maxBytes) && maxBytes >= 1024 && maxBytes <= 1024 * 1024);
  const scoped = narrowerBudget(ctx, options.timeoutMs);
  requireValue(ctx.lease.pending instanceof Map, "PROTOCOL_MISMATCH", "The audit has no Run cleanup ledger.");
  const tabId = nativeId(ctx.target.tabId);
  const target = ctx.router.target(ctx.target.tabId, ctx.lease);
  const pageVersion = ctx.router.version(ctx.target.tabId);
  const referenceLease = ctx.router.referenceLease(ctx);
  const verify = () => {
    const current = ctx.router.target(ctx.target.tabId, ctx.lease);
    requireValue(current.browserSessionId === target.browserSessionId && current.generation === target.generation &&
      current.controlEpoch === target.controlEpoch && ctx.router.version(ctx.target.tabId) === pageVersion &&
      ctx.router.referenceLease(ctx) === referenceLease,
      "STALE_REF", "The accessibility audit document or Run control changed.");
  };
  const response = await fetch(chrome.runtime.getURL("axe-core.js"), { signal: scoped.signal });
  requireValue(response.ok, "CAPABILITY_NOT_ALLOWED", "The packaged accessibility engine is unavailable.");
  const source = await response.text();
  requireValue(source.length > 0 && encoder.encode(source).byteLength <= 1024 * 1024,
    "PROTOCOL_MISMATCH", "The packaged accessibility engine has invalid size.");
  requireBudget(scoped);
  await ctx.router.attach(scoped);
  const token = crypto.randomUUID();
  const execute = async ({ frameId, executionContextId }) => {
    const child = ctx.router.frameSource(ctx, frameId);
    const nativeTarget = { tabId, ...(child ? { sessionId: child[0] } : {}) };
    // These native promises intentionally retain their actual lifetime after
    // cancellation. endLease observes the same task before claiming closure.
    const send = (method, params) => chrome.debugger.sendCommand(nativeTarget, method, params);
    let resultObject;
    let installed = false;
    try {
      verify();
      const injected = await send("Runtime.evaluate", { contextId: executionContextId, objectGroup: token,
        expression: `(()=>{const slot=Symbol.for("nexum.browser.accessibility.audit");if(globalThis[slot])throw Error("AUDIT_BUSY");const state={token:${JSON.stringify(token)},previous:globalThis.axe,hadOwn:Object.hasOwn(globalThis,"axe")};globalThis[slot]=state;try{\n${source}\nstate.engine=globalThis.axe;if(state.engine?.version!==${JSON.stringify(engineVersion)})throw Error("AUDIT_ENGINE_VERSION");return true;}catch(cause){if(state.hadOwn)globalThis.axe=state.previous;else delete globalThis.axe;delete globalThis[slot];throw cause;}})()`,
        returnByValue: true,
      });
      requireValue(!injected.exceptionDetails && injected.result?.value === true,
        "CAPABILITY_NOT_ALLOWED", "The packaged accessibility engine could not initialize in the selected document.");
      installed = true;
      requireBudget(scoped);
      const audit = await send("Runtime.callFunctionOn", { executionContextId, objectGroup: token,
        functionDeclaration: auditDocument.toString(), arguments: [{ value: { runOnly, maxNodes } }],
        awaitPromise: true, returnByValue: false,
      });
      resultObject = audit.result?.objectId ?? audit.exceptionDetails?.exception?.objectId;
      const description = audit.exceptionDetails?.exception?.description ?? audit.exceptionDetails?.text ?? "";
      requireValue(!audit.exceptionDetails && audit.result?.objectId,
        description.includes("AUDIT_DOM_BUDGET") ? "OUTPUT_TOO_LARGE" : "INVALID_TARGET",
        description.includes("AUDIT_DOM_BUDGET") ? "The document exceeds the accessibility audit element budget." : "The accessibility audit did not complete in the selected document.");
      requireBudget(scoped);
      verify();
      const projection = await send("Runtime.callFunctionOn", { objectId: resultObject,
        functionDeclaration: "function(){return this.metadata}", returnByValue: true,
      });
      const metadata = projection.result?.value;
      requireValue(!projection.exceptionDetails && metadata?.engineVersion === engineVersion &&
        Array.isArray(metadata.issues) && Number.isInteger(metadata.returnedNodes) &&
        metadata.returnedNodes >= 0 && metadata.returnedNodes <= maxNodes,
        "PROTOCOL_MISMATCH", "The native accessibility audit returned invalid metadata.");
      const refs = [];
      for (let start = 0; start < metadata.returnedNodes; start += 32) {
        const bound = await send("Runtime.callFunctionOn", { objectId: resultObject,
          functionDeclaration: `function(request,start,end){return (${pageCommand.toString()})(request,...this.elements.slice(start,end));}`,
          arguments: [{ value: { command: "captureRefs", pageVersion, leaseId: referenceLease } },
            { value: start }, { value: Math.min(start + 32, metadata.returnedNodes) }],
          awaitPromise: true, returnByValue: true,
        });
        requireValue(!bound.exceptionDetails && bound.result?.value?.ok && Array.isArray(bound.result.value.value) &&
          bound.result.value.value.length === Math.min(32, metadata.returnedNodes - start),
          "STALE_REF", "The audit nodes could not bind to the current document references.");
        refs.push(...bound.result.value.value);
      }
      verify();
      const warnings = [];
      if (metadata.frameCount) warnings.push("child_frames_not_audited");
      if (metadata.omittedNodes) warnings.push("audit_node_budget_exhausted");
      if (refs.some(entry => !entry.ref)) warnings.push("audit_ref_unavailable");
      const issues = metadata.issues.map(({ nodeIndexes, ...issue }) => ({ ...issue,
        nodes: nodeIndexes.map(index => ({ ...(refs[index]?.ref ? { ref: refs[index].ref } :
          { refUnavailable: refs[index]?.reason ?? "node_unavailable" }),
          ...(framePath.length ? { framePath: [...framePath] } : {}),
        })),
      }));
      return boundAudit({ target: { ...target, pageVersion }, framePath: [...framePath], engine: "axe-core", engineVersion,
        coverage: warnings.length ? "partial" : "complete", truncated: metadata.omittedNodes > 0,
        warnings, counts: metadata.counts, elementCount: metadata.elementCount,
        affectedNodes: metadata.affectedNodes, issues,
      }, maxBytes);
    } finally {
      const cleanup = [];
      if (resultObject) cleanup.push(send("Runtime.releaseObject", { objectId: resultObject }));
      cleanup.push(send("Runtime.releaseObjectGroup", { objectGroup: token }));
      if (installed) cleanup.push(send("Runtime.callFunctionOn", { executionContextId,
        functionDeclaration: cleanupAudit.toString(), arguments: [{ value: token }], returnByValue: true,
      }).then(result => requireValue(!result.exceptionDetails && result.result?.value === true,
        "CDP_DISCONNECTED", "The accessibility audit cleanup is not confirmed.")));
      const settled = await Promise.allSettled(cleanup);
      const failed = settled.find(entry => entry.status === "rejected");
      if (failed) {
        ctx.lease.unconfirmedControls = true;
        throw new BrowserActionError("CDP_DISCONNECTED", "The accessibility audit cleanup is not confirmed.");
      }
    }
  };
  const work = (async () => {
    if (framePath.length) return framePage(scoped, { command: "readyState" }, framePath, execute);
    await ctx.router.page(scoped, { command: "readyState" });
    const tree = await ctx.router.send(scoped, "Page.getFrameTree", {});
    const frameId = tree.frameTree?.frame?.id;
    requireValue(typeof frameId === "string", "PROTOCOL_MISMATCH", "The audit has no native document frame.");
    const executionContextId = await ctx.router.frameContext(scoped, frameId, "extension");
    return execute({ frameId, executionContextId });
  })();
  ctx.lease.pending.set(work, { tabId: String(tabId), actionId: ctx.actionId, nativeAuditTabId: tabId });
  void work.finally(() => ctx.lease.pending.delete(work)).catch(() => {});
  let onAbort;
  const cancelled = new Promise((_, reject) => {
    onAbort = () => reject(scoped.signal.reason);
    scoped.signal?.addEventListener("abort", onAbort, { once: true });
    if (scoped.signal?.aborted) onAbort();
  });
  const expired = Promise.withResolvers();
  const timer = deadlineTimer(scoped.started + scoped.budgetMs,
    () => expired.reject(new BrowserActionError("TIMEOUT", "The accessibility audit deadline expired; native cleanup remains tracked.")));
  try {
    const result = await Promise.race([work, cancelled, expired.promise]);
    requireBudget(scoped);
    return result;
  } finally {
    timer.clear();
    scoped.signal?.removeEventListener("abort", onAbort);
  }
}
