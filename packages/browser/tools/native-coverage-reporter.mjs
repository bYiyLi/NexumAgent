// Structured Node test outcomes, kept apart from SDK traces and page output.
function boundedDiagnostic(value, limit) {
  return String(value ?? "")
    .replace(/https?:\/\/[^\s)'"<>]+/gi, url => {
      try { const parsed = new URL(url); parsed.username = ""; parsed.password = ""; if (parsed.search) parsed.search = "?REDACTED"; parsed.hash = ""; return parsed.href; }
      catch { return "[redacted-url]"; }
    })
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+\/-]+/gi, "$1[REDACTED]")
    .replace(/\b(token|password|secret|authorization|cookie)\s*[:=]\s*[^\s,;]+/gi, "$1=[REDACTED]")
    .slice(0, limit);
}
function failureDetails(error, depth = 0) {
  if (error === undefined || error === null) return undefined;
  if (typeof error !== "object") return { message: boundedDiagnostic(error, 2000) };
  return {
    name: boundedDiagnostic(error.name, 100),
    code: boundedDiagnostic(error.code, 100),
    message: boundedDiagnostic(error.message, 2000),
    stack: boundedDiagnostic(error.stack, 8000),
    ...(depth < 2 && error.cause ? { cause: failureDetails(error.cause, depth + 1) } : {}),
  };
}
const keyboardCase = "native registered Locator state/metadata and held all() refs remain accurate through actual keyboard and DOM mutations";
function keyboardFacts(fact, context) {
  if (context?.name !== keyboardCase || !context.file?.replaceAll("\\", "/").endsWith("/test/native-client.acceptance.mjs") || Object.keys(fact).join() !== "nativeKeyboardEvidence") return;
  const events = fact.nativeKeyboardEvidence;
  const fields = new Set(["type", "trusted", "key", "code", "inputType", "selectionStart", "selectionEnd", "value"]);
  if (!Array.isArray(events) || events.length > 256) return;
  if (!events.every(value => value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).length === 8 && Object.keys(value).every(key => fields.has(key))
    && ["beforeinput", "input", "keydown", "keyup", "selectionchange"].includes(value.type)
    && typeof value.trusted === "boolean"
    && [value.key, value.code, value.inputType].every(item => item === null || typeof item === "string" && item.length <= 32)
    && [value.selectionStart, value.selectionEnd].every(item => Number.isInteger(item) && item >= 0 && item <= 64)
    && typeof value.value === "string" && value.value.length <= 64)) return;
  return { kind: "nativeKeyboardEvidence", test: context.name, file: context.file, events };
}
const latencyCase = "native V2 pointer latency records comparable foreground and background samples";
const countKeys = ["calls", "fulfilled", "pending", "rejected", "syncThrow"];
function apiCounts(value) {
  return value && countKeys.every(key => Number.isInteger(value[key]) && value[key] >= 0 && value[key] <= 200000)
    && value.calls === value.fulfilled + value.rejected + value.pending + value.syncThrow;
}
function apiGroup(value, label, tabId) {
  if (!value || Object.keys(value).sort().join() !== "input,label,methods,otherTargetCalls,probe,tabId,totals" || value.label !== label || value.tabId !== tabId
    || !apiCounts(value.totals) || Object.keys(value.totals).sort().join() !== countKeys.join()
    || !apiCounts(value.probe) || Object.keys(value.probe).sort().join() !== countKeys.join()
    || !Number.isInteger(value.otherTargetCalls) || value.otherTargetCalls < 0 || value.otherTargetCalls > 200000
    || !Array.isArray(value.methods) || value.methods.length > 64 || !Array.isArray(value.input) || value.input.length > 64) return false;
  if (!value.methods.every(entry => entry && Object.keys(entry).sort().join() === "calls,fulfilled,method,pending,rejected,syncThrow" && /^[A-Za-z][A-Za-z0-9]{0,63}\.[A-Za-z][A-Za-z0-9]{0,63}$/.test(entry.method) && apiCounts(entry))) return false;
  if (!value.input.every(entry => entry && Object.keys(entry).sort().join() === "calls,fulfilled,method,pending,rejected,syncThrow,type" && /^Input\.[A-Za-z][A-Za-z0-9]{0,63}$/.test(entry.method) && ["mouseMoved", "mousePressed", "mouseReleased", "mouseWheel", "rawKeyDown", "keyDown", "keyUp", "char", "none"].includes(entry.type) && apiCounts(entry))) return false;
  return countKeys.every(key => value.methods.reduce((sum, entry) => sum + entry[key], 0) === value.totals[key] && value.input.reduce((sum, entry) => sum + entry[key], 0) <= value.totals[key] && value.probe[key] <= value.totals[key]);
}
function dispatchSummary(fact, context) {
  if (context?.name !== latencyCase || !context.file?.replaceAll("\\", "/").endsWith("/test/native-interaction-v2.acceptance.mjs") || Object.keys(fact).join() !== "nativeDispatchSummary") return;
  const value = fact.nativeDispatchSummary;
  if (!value || Object.keys(value).sort().join() !== "cleanup,input,methods,overflow,probe,restored,totals" || value.restored !== true || value.overflow !== false
    || !apiGroup({ label: "all", tabId: null, otherTargetCalls: 0, totals: value.totals, methods: value.methods, input: value.input, probe: value.probe }, "all", null)
    || !apiGroup(value.cleanup, "cleanup", null)) return;
  return { kind: "nativeDispatchSummary", test: context.name, file: context.file, ...value };
}
function latencyFacts(fact, context) {
  if (context?.name !== latencyCase || !context.file?.replaceAll("\\", "/").endsWith("/test/native-interaction-v2.acceptance.mjs")) return;
  const fields = ["count", "errors", "nativeMoves", "p50Ms", "p95Ms", "pointerLatency", "samples", "timeouts"];
  const actualFields = Object.keys(fact ?? {}).sort().join();
  if (!fact || typeof fact !== "object" || ![fields.join(), [...fields, "nativeApi"].sort().join()].includes(actualFields) || !["foreground", "background"].includes(fact.pointerLatency) || fact.count !== 8) return;
  const duration = value => Number.isInteger(value) && value >= 0 && value <= 360000;
  const count = value => Number.isInteger(value) && value >= 0 && value <= 4096;
  if (!Array.isArray(fact.samples) || fact.samples.length !== 8 || !fact.samples.every(duration)
    || !Array.isArray(fact.nativeMoves) || fact.nativeMoves.length !== 8 || !fact.nativeMoves.every(count)
    || !duration(fact.p50Ms) || !duration(fact.p95Ms) || !Number.isInteger(fact.timeouts) || fact.timeouts < 0 || fact.timeouts > 8
    || !Array.isArray(fact.errors) || fact.errors.length > 8) return;
  const sorted = fact.samples.slice().sort((a, b) => a - b);
  if (fact.p50Ms !== sorted[3] || fact.p95Ms !== sorted[7]) return;
  if (!fact.errors.every(value => value && typeof value === "object" && Object.keys(value).sort().join() === "clicks,elapsed,error,mode,moves"
    && value.mode === fact.pointerLatency && duration(value.elapsed) && fact.samples.includes(value.elapsed)
    && count(value.moves) && count(value.clicks) && typeof value.error === "string" && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(value.error))) return;
  if (fact.timeouts !== fact.errors.filter(value => value.error === "TIMEOUT").length) return;
  if (fact.nativeApi !== undefined && (!Array.isArray(fact.nativeApi) || fact.nativeApi.length !== 8 || !fact.nativeApi.every((value, index) => typeof value?.tabId === "string" && /^\d{1,20}$/.test(value.tabId) && apiGroup(value, fact.pointerLatency + ":" + index, value.tabId)))) return;
  return { kind: "pointerLatency", test: context.name, file: context.file, ...fact };
}
export default async function* nativeCoverageReporter(events) {
  const contexts = new Map();
  for await (const event of events) {
    if (["test:start", "test:pass", "test:fail"].includes(event.type)) contexts.set(event.data.nesting ?? 0, { name: event.data.name, file: event.data.file });
    if (["test:pass", "test:fail"].includes(event.type) && event.data.details?.type !== "suite") {
      yield JSON.stringify({ kind: "test", name: event.data.name, file: event.data.file, status: event.data.skip ? "skipped" : event.type === "test:pass" ? "passed" : "failed", ...(event.type === "test:fail" ? { error: failureDetails(event.data.details?.error) } : {}) }) + "\n";
    }
    if (event.type === "test:stdout") {
      for (const line of event.data.message.split("\n")) {
        try {
          const ready = JSON.parse(line);
          if (ready.readyForNativeCancel || ready.readyForNativeMinimize || ready.readyForNativeScreenLock || ready.readyForNativeFocus) yield JSON.stringify({ kind: "ready", ...ready }) + "\n";
        } catch { /* Ordinary test stdout is outside the coverage contract. */ }
      }
    }
    if (event.type === "test:diagnostic") {
      const message = String(event.data.message ?? "");
      try {
        const fact = JSON.parse(message);
        const keyboard = message.length <= 131072 && keyboardFacts(fact, contexts.get(event.data.nesting ?? 0));
        if (keyboard) yield JSON.stringify(keyboard) + "\n";
        const latency = message.length <= 262144 && latencyFacts(fact, contexts.get(event.data.nesting ?? 0));
        if (latency) yield JSON.stringify(latency) + "\n";
        const summary = message.length <= 131072 && dispatchSummary(fact, contexts.get(event.data.nesting ?? 0));
        if (summary) yield JSON.stringify(summary) + "\n";
        if (fact.independentSystemPointer === true) yield JSON.stringify({ kind: "systemPointer", ...fact }) + "\n";
        if (fact.independentScreenLock === true) yield JSON.stringify({ kind: "screenLock", ...fact }) + "\n";
      } catch { /* Other diagnostics are not structured sampler facts. */ }
      if (message.startsWith("Actual native WebMCP rejection:")) yield JSON.stringify({ kind: "webmcp", mode: "unsupported", reason: message }) + "\n";
      if (message.startsWith("The native WebMCP protocol is reachable")) yield JSON.stringify({ kind: "webmcp", mode: "domain_only" }) + "\n";
      if (message.includes('"nativeWebMcpBinding"')) yield JSON.stringify({ kind: "webmcp", mode: "registered" }) + "\n";
    }
  }
}
