import { BrowserActionError, nativeId, record, requireValue } from "./errors.js";

const encoder = new TextEncoder();
const levels = new Set(["log", "debug", "info", "warn", "error"]);
const primitiveTypes = new Set(["undefined", "string", "number", "boolean", "symbol", "bigint", "object", "function"]);
const source = "target-cdp-events";
const traceMethods = new Set([
  "Page.frameNavigated", "Page.navigatedWithinDocument", "Page.frameStartedLoading",
  "Page.frameStoppedLoading", "Page.domContentEventFired", "Page.loadEventFired",
  "Page.javascriptDialogOpening", "Page.javascriptDialogClosed",
  "Runtime.consoleAPICalled", "Runtime.exceptionThrown", "Runtime.exceptionRevoked",
  "Runtime.executionContextsCleared",
]);
const secretName = /(?:pass(?:word|code|wd)?|secret|token|credential|authorization|cookie|api[-_]?key|session[-_]?id|csrf|xsrf|otp|one[-_]?time|cvv|cvc|card[-_]?(?:number|security)|cc[-_]?(?:number|csc))/i;

function bytes(value) { return encoder.encode(JSON.stringify(value)).byteLength; }
function integer(value, fallback, min, max) {
  const result = value ?? fallback;
  requireValue(Number.isSafeInteger(result) && result >= min && result <= max);
  return result;
}
function bounded(value, maximum = 4096) {
  return typeof value === "string" ? value.slice(0, maximum).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "") : "";
}
export function diagnosticUrl(value) {
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol)) return "[redacted]";
    const parts = url.pathname.split("/");
    for (let i = 0; i < parts.length; i++) {
      if ((i && secretName.test(parts[i - 1])) || /^[a-zA-Z0-9_-]{24,}$/.test(parts[i])) parts[i] = "[redacted]";
    }
    return bounded(url.origin + parts.join("/"), 2048);
  } catch { return "[redacted]"; }
}
export function diagnosticText(value) {
  const input = bounded(value);
  return input
    .replace(/https?:\/\/[^\s<>"']+/gi, diagnosticUrl)
    .replace(/\b(?:set[-_]?cookie|cookie)\s*:\s*[^\r\n]*/gi, "Cookie: [redacted]")
    .replace(/\b(?:Bearer|Basic)\s+[^\s,;"'}]+/gi, "[redacted]")
    .replace(/\b(?:sk|pk|ghp|gho|github_pat|xox[baprs])[-_][a-zA-Z0-9_-]{8,}/g, "[redacted]")
    .replace(/\beyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\b/g, "[redacted]")
    .replace(/\b(pass(?:word|code|wd)?|secret|token|credential|authorization|cookie|api[-_]?key|session[-_]?id|csrf|xsrf|otp|cvv|cvc)(["']?\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;}]+)/gi, "$1$2[redacted]");
}
function location(frame) {
  if (!frame || typeof frame !== "object") return undefined;
  return {
    url: diagnosticUrl(frame.url),
    lineNumber: Number.isSafeInteger(frame.lineNumber) && frame.lineNumber >= 0 ? frame.lineNumber : 0,
    columnNumber: Number.isSafeInteger(frame.columnNumber) && frame.columnNumber >= 0 ? frame.columnNumber : 0,
  };
}
function targetOf(ctx) {
  const result = ctx.router?.target?.(ctx.target.tabId, ctx.lease) ?? ctx.target;
  requireValue(result && typeof result.controlEpoch === "string", "INVALID_TARGET");
  return result;
}
function identity(target) {
  return JSON.stringify([target.bootId, target.browserId, target.browserSessionId,
    target.generation, String(target.tabId), target.controlEpoch]);
}
function guard(ctx) {
  ctx.signal?.throwIfAborted();
  requireValue(!ctx.lease?.ended && !ctx.lease?.revoked && !ctx.lease?.closed,
    "STALE_REF", "The diagnostics lease is no longer active.");
}
function pageVersion(target) {
  return Number.isSafeInteger(target.pageVersion) ? target.pageVersion : 1;
}
function bucket() { return { entries: [], bytes: 0, sequence: 0, discardedThrough: 0 }; }
function append(buffer, entry) {
  entry.id = String(++buffer.sequence);
  const size = bytes(entry);
  buffer.entries.push({ entry, size });
  buffer.bytes += size;
  while (buffer.entries.length > 1000 || buffer.bytes > 262144) {
    const removed = buffer.entries.shift();
    buffer.bytes -= removed.size;
    buffer.discardedThrough = Number(removed.entry.id);
  }
}
function syncPage(state, target) {
  if (state.pageVersion === pageVersion(target)) return;
  state.console = bucket();
  state.errors = bucket();
  state.pageVersion = pageVersion(target);
  state.scope = crypto.randomUUID();
}

/** Target-scoped protocol diagnostics. It never enables browser-global Tracing. */
export function createDiagnosticsController({
  send = (ctx, method, params) => ctx.router.send(ctx, method, params),
  persist = async () => {},
  clock = () => performance.now(),
  wallClock = () => Date.now(),
  setTimer = (callback, duration) => {
    const timer = setTimeout(callback, duration);
    timer.unref?.();
    return timer;
  },
  clearTimer = clearTimeout,
} = {}) {
  const states = new Map();
  const key = (lease, tabId) => `${lease.id}:${nativeId(String(tabId))}`;
  const intents = (lease) => (lease.diagnosticIntents ??= new Map());
  const intent = (state) => {
    intents(state.lease).set(state.tabId, {
      runtimeEnabled: state.runtimeEnabled || !!state.enabling,
      traceActive: state.trace?.active === true,
    });
  };
  function get(ctx) {
    guard(ctx);
    const target = targetOf(ctx), id = key(ctx.lease, target.tabId), scopeIdentity = identity(target);
    let state = states.get(id);
    if (state && state.identity !== scopeIdentity) {
      state.released = true;
      if (state.trace?.timer !== undefined) clearTimer(state.trace.timer);
      states.delete(id);
      state = undefined;
    }
    if (!state) {
      requireValue(states.size < 128, "QUEUE_FULL", "The diagnostics target budget is full.", "diagnostics_target_limit");
      state = {
        lease: ctx.lease, tabId: nativeId(String(target.tabId)), identity: scopeIdentity,
        scope: crypto.randomUUID(), pageVersion: pageVersion(target),
        observationSince: wallClock(),
        console: bucket(), errors: bucket(), consoleText: false, errorText: false,
        runtimeEnabled: false,
      };
      states.set(id, state);
    }
    syncPage(state, target);
    return state;
  }
  async function enable(ctx, state) {
    if (state.runtimeEnabled) return;
    if (!state.enabling) {
      const task = (async () => {
        // Persist observation intent before a native command can enable replayed events.
        intents(state.lease).set(state.tabId, { runtimeEnabled: true, traceActive: state.trace?.active === true });
        await persist();
        guard(ctx);
        requireValue(!state.released && identity(targetOf(ctx)) === state.identity, "STALE_REF",
          "The diagnostics control changed before observation started.");
        await send(ctx, "Runtime.enable", {});
        guard(ctx);
        requireValue(!state.released && identity(targetOf(ctx)) === state.identity, "STALE_REF",
          "The diagnostics control changed while observation was starting.");
        state.runtimeEnabled = true;
      })();
      state.enabling = task;
      void task.catch(() => {});
      void task.finally(() => { if (state.enabling === task) state.enabling = undefined; }).catch(() => {});
    }
    await state.enabling;
  }
  function list(state, kind, input) {
    record(input, kind === "console" ? ["cursor", "limit", "levels", "includeText"] : ["cursor", "limit", "includeText"]);
    requireValue(input.includeText === undefined || typeof input.includeText === "boolean");
    const limit = integer(input.limit, 100, 1, 200), buffer = state[kind];
    let after = 0;
    if (input.cursor !== undefined) {
      requireValue(typeof input.cursor === "string" && input.cursor.length <= 1024);
      let cursor;
      try { cursor = JSON.parse(input.cursor); } catch { throw new BrowserActionError("INVALID_ARGUMENT", "The diagnostics cursor is invalid."); }
      requireValue(cursor?.scope === state.scope && cursor?.kind === kind && cursor?.pageVersion === state.pageVersion,
        "STALE_REF", "The diagnostics cursor belongs to another document or Run.");
      after = integer(cursor.after, undefined, 0, buffer.sequence);
    }
    if (input.levels !== undefined)
      requireValue(Array.isArray(input.levels) && input.levels.length >= 1 && input.levels.length <= levels.size &&
        input.levels.every(level => levels.has(level)));
    const matching = buffer.entries.filter(({ entry }) => Number(entry.id) > after &&
      (!input.levels || input.levels.includes(entry.level)));
    const selected = matching.slice(0, limit), hasMore = matching.length > selected.length;
    const entries = selected.map(({ entry }) => {
      const result = { ...entry };
      if (!input.includeText) { delete result.text; result.textRedacted = true; }
      return result;
    });
    const next = hasMore ? Number(selected.at(-1).entry.id) : buffer.sequence;
    return {
      entries, nextCursor: JSON.stringify({ scope: state.scope, kind, pageVersion: state.pageVersion, after: next }),
      truncated: after < buffer.discardedThrough, hasMore,
    };
  }
  function textSubscription(state, kind, enabled) {
    const flag = kind === "console" ? "consoleText" : "errorText";
    const since = kind === "console" ? "consoleTextSince" : "errorTextSince";
    if (enabled && !state[flag]) state[since] = wallClock();
    if (!enabled) state[since] = undefined;
    state[flag] = enabled;
  }
  function finish(state, reason) {
    const trace = state.trace;
    if (!trace?.active) return;
    trace.active = false;
    trace.stoppedAt = clock();
    trace.stopReason = reason;
    clearTimer(trace.timer);
    trace.timer = undefined;
    intent(state);
    void persist().catch(() => {});
  }
  function traceEvent(state, method, params) {
    const trace = state.trace;
    if (!trace?.active || !traceMethods.has(method)) return;
    if (clock() - trace.startedAt >= trace.maxDurationMs) { finish(state, "duration"); return; }
    const args = {};
    if (method === "Runtime.consoleAPICalled") {
      args.level = params.type === "warning" ? "warn" : levels.has(params.type) ? params.type : "log";
      args.argumentTypes = (Array.isArray(params.args) ? params.args.slice(0, 32) : [])
        .map(arg => primitiveTypes.has(arg?.type) ? arg.type : "unknown");
    }
    if (method === "Runtime.exceptionThrown" || method === "Runtime.exceptionRevoked") {
      const id = params.exceptionDetails?.exceptionId ?? params.exceptionId;
      if (Number.isSafeInteger(id)) args.exceptionId = id;
    }
    if (method === "Page.javascriptDialogOpening" && ["alert", "confirm", "prompt", "beforeunload"].includes(params.type)) args.type = params.type;
    if (method === "Page.javascriptDialogClosed") args.accepted = params.result === true;
    const event = { name: method, cat: source, ph: "i", s: "t", pid: 1, tid: 1,
      ts: Math.max(0, Math.round((clock() - trace.startedAt) * 1000)), args };
    const size = bytes(event) + 1;
    if (trace.events.length >= trace.maxEvents || trace.bytes + size > trace.maxBytes) {
      trace.truncated = true;
      trace.droppedEvents++;
      finish(state, "budget");
      return;
    }
    trace.events.push(event);
    trace.bytes += size;
  }
  const api = {
    async console(ctx, input = {}) {
      const state = get(ctx);
      list(state, "console", input);
      textSubscription(state, "console", input.includeText === true);
      await enable(ctx, state);
      syncPage(state, targetOf(ctx));
      return list(state, "console", input);
    },
    async errors(ctx, input = {}) {
      const state = get(ctx);
      list(state, "errors", input);
      textSubscription(state, "errors", input.includeText === true);
      await enable(ctx, state);
      syncPage(state, targetOf(ctx));
      return list(state, "errors", input);
    },
    async traceStart(ctx, input = {}) {
      record(input, ["maxDurationMs", "maxEvents", "maxBytes"]);
      const state = get(ctx);
      requireValue(!state.trace && !state.traceStarting, "RESOURCE_BUSY", "Read or release the previous target trace before starting another.");
      const maxDurationMs = integer(input.maxDurationMs, 10000, 100, 30000),
        maxEvents = integer(input.maxEvents, 1000, 1, 5000),
        maxBytes = integer(input.maxBytes, 262144, 1024, 1048576);
      state.traceStarting = true;
      try {
        await enable(ctx, state);
        const trace = { id: crypto.randomUUID(), source, startedAt: clock(), active: true,
          maxDurationMs, maxEvents, maxBytes, bytes: 512, events: [], truncated: false, droppedEvents: 0 };
        state.trace = trace;
        intent(state);
        await persist();
        guard(ctx);
        requireValue(!state.released && identity(targetOf(ctx)) === state.identity, "STALE_REF",
          "The diagnostics control changed while the trace was starting.");
        trace.timer = setTimer(() => { finish(state, "duration"); }, maxDurationMs);
        return { id: trace.id, source, startedAt: trace.startedAt, maxDurationMs, maxEvents, maxBytes };
      } finally { state.traceStarting = false; }
    },
    async traceStop(ctx) {
      const state = get(ctx), trace = state.trace;
      requireValue(trace, "INVALID_TARGET", "There is no retained trace for this Run and target.");
      finish(state, "requested");
      const document = () => ({ traceEvents: trace.events, displayTimeUnit: "ms", metadata: {
          source, scope: "current-tab-main-session", cpuProfile: false, browserGlobalTrace: false,
          startedAt: trace.startedAt, stoppedAt: trace.stoppedAt, stopReason: trace.stopReason,
          truncated: trace.truncated, droppedEvents: trace.droppedEvents,
        } });
      let text = JSON.stringify(document());
      while (encoder.encode(text).byteLength > trace.maxBytes && trace.events.length) {
        trace.events.pop();
        trace.truncated = true;
        trace.droppedEvents++;
        text = JSON.stringify(document());
      }
      requireValue(encoder.encode(text).byteLength <= trace.maxBytes, "OUTPUT_TOO_LARGE",
        "The trace metadata exceeds its output budget.");
      const result = {
        text,
        name: "nexum-target-trace.json", mimeType: "application/json",
      };
      state.trace = undefined;
      intent(state);
      await persist();
      return result;
    },
    event(lease, nativeSource, method, params = {}, target) {
      if (!lease || lease.ended || lease.revoked || lease.closed || nativeSource?.sessionId ||
          !Number.isSafeInteger(nativeSource?.tabId) || nativeSource.tabId < 0) return;
      const state = states.get(key(lease, nativeSource.tabId));
      if (!state || !target || state.identity !== identity(target)) return;
      if (["Runtime.consoleAPICalled", "Runtime.exceptionThrown"].includes(method) &&
          (!Number.isFinite(params.timestamp) || params.timestamp < state.observationSince)) return;
      traceEvent(state, method, params);
      syncPage(state, target);
      if (method === "Runtime.consoleAPICalled") {
        const args = Array.isArray(params.args) ? params.args.slice(0, 32) : [];
        const types = args.map(arg => primitiveTypes.has(arg?.type) ? arg.type : "unknown");
        // Runtime.enable replays retained messages from before this subscription.
        // Native timestamps use epoch milliseconds, not the monotonic Trace clock.
        const retainText = state.consoleText && Number.isFinite(params.timestamp) && params.timestamp >= state.consoleTextSince;
        const values = retainText ? args.map(arg => {
          if (arg?.type === "string" && typeof arg.value === "string") return diagnosticText(arg.value);
          if (["number", "boolean"].includes(arg?.type) && ["number", "boolean"].includes(typeof arg.value)) return String(arg.value);
          return `[${primitiveTypes.has(arg?.type) ? arg.type : "unknown"}]`;
        }) : undefined;
        const original = retainText ? args.map(arg => typeof arg?.value === "string" ? bounded(arg.value) : String(arg?.value ?? `[${arg?.type}]`)).join(" ") : undefined;
        const text = values?.join(" ").slice(0, 4096);
        const entry = {
          level: params.type === "warning" ? "warn" : levels.has(params.type) ? params.type : "log",
          timestamp: Number.isFinite(params.timestamp) ? params.timestamp : Date.now(),
          argumentTypes: types, textRedacted: !retainText || text !== original,
          ...(retainText ? { text } : {}),
          ...(params.stackTrace?.callFrames?.[0] ? { location: location(params.stackTrace.callFrames[0]) } : {}),
        };
        append(state.console, entry);
      }
      if (method === "Runtime.exceptionThrown") {
        const details = params.exceptionDetails ?? {}, raw = bounded(details.text);
        const retainText = state.errorText && Number.isFinite(params.timestamp) && params.timestamp >= state.errorTextSince;
        const text = retainText ? diagnosticText(raw) : undefined;
        append(state.errors, {
          exceptionId: Number.isSafeInteger(details.exceptionId) ? details.exceptionId : 0,
          timestamp: Number.isFinite(params.timestamp) ? params.timestamp : Date.now(),
          textRedacted: !retainText || text !== raw,
          ...(retainText ? { text } : {}),
          stack: (Array.isArray(details.stackTrace?.callFrames) ? details.stackTrace.callFrames.slice(0, 16) : [])
            .map(location),
        });
      }
      if (method === "Runtime.exceptionRevoked") {
        if (Number.isSafeInteger(params.exceptionId)) append(state.errors, {
          exceptionId: params.exceptionId, timestamp: Date.now(),
          textRedacted: true, stack: [], revoked: true,
        });
      }
    },
    async release(lease, tabId) {
      const id = key(lease, tabId), state = states.get(id);
      const previous = lease.diagnosticIntents?.get(nativeId(String(tabId)));
      if (!state && previous === undefined) return;
      if (state) state.released = true;
      if (state?.trace?.timer !== undefined) clearTimer(state.trace.timer);
      states.delete(id);
      lease.diagnosticIntents?.delete(nativeId(String(tabId)));
      try { await persist(); }
      catch (cause) {
        if (previous) intents(lease).set(nativeId(String(tabId)), previous);
        throw cause;
      }
    },
    async recover(lease, tabId) { return api.release(lease, tabId); },
  };
  return api;
}
