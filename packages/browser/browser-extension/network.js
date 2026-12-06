import { BrowserActionError, nativeId, publicUrl, record, requireValue, text } from "./errors.js";

const encoder = new TextEncoder();
const secret = /(?:pass(?:word|code|wd)?|secret|token|credential|authorization|api[-_]?key|session[-_]?id|csrf|xsrf|otp|cookie|cvv|cvc|card[-_]?(?:number|security))/i;
const maxEntries = 1000;
const maxEntryBytes = 64 * 1024;
const maxStateBytes = 2 * 1024 * 1024;
const bodyBudget = 1024 * 1024;
const bodyLimit = 256 * 1024;
const reasonSet = new Set(["Failed", "Aborted", "TimedOut", "AccessDenied", "BlockedByClient"]);
const byteLength = (value) => encoder.encode(value).byteLength;
const sourceKey = (source, requestId) => `${source.sessionId ?? ""}\0${requestId}`;
const number = (value, fallback = 0) => Number.isFinite(value) ? value : fallback;
function bounded(value, maximum = 4096) {
  if (typeof value !== "string") return "";
  const bytes = encoder.encode(value);
  if (bytes.byteLength <= maximum) return value;
  const marker = "[truncated]";
  if (maximum < marker.length) return marker.slice(0, maximum);
  return new TextDecoder().decode(bytes.subarray(0, maximum - marker.length), { stream: true }) + marker;
}
function integer(value, fallback, minimum, maximum) {
  const result = value === undefined ? fallback : value;
  requireValue(Number.isSafeInteger(result) && result >= minimum && result <= maximum);
  return result;
}
function url(value) {
  const source = typeof value === "string" ? value : "";
  let safe = "";
  try {
    const parsed = new URL(source);
    safe = ["http:", "https:"].includes(parsed.protocol) ? bounded(publicUrl(source), 8192) : `${parsed.protocol}[redacted]`;
  } catch { /* Unparseable URLs expose no original payload. */ }
  return { url: safe, urlRedacted: safe !== source };
}
function redactText(value) {
  return value
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9+/_=.-]+/gi, "$1 [redacted]")
    .replace(/((?:password|passwd|passcode|secret|access[_-]?token|refresh[_-]?token|token|api[_-]?key|authorization|session[_-]?id|csrf|xsrf|cookie)\s*["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*(?:"|$)|'(?:\\.|[^'\\])*(?:'|$)|[^\r\n;&<,}]+)/gi, "$1[redacted]")
    .replace(/(<(?:password|secret|token|api[_-]?key|authorization|cookie)>)[\s\S]*?(<\/[^>]+>)/gi, "$1[redacted]$2")
    .replace(/https?:\/\/[^\s<>"']+/gi, value => publicUrl(value));
}
export function redactNetworkHeaders(headers = {}) {
  const result = Object.create(null);
  if (!headers || typeof headers !== "object") return result;
  const pairs = Array.isArray(headers) ? headers.map(entry => [entry?.name, entry?.value]) : Object.entries(headers);
  for (const [name, value] of pairs.slice(0, 100)) {
    if (typeof name !== "string" || typeof value !== "string") continue;
    const key = bounded(name, 256);
    result[key] = secret.test(name) ? "[redacted]" :
      /^(?:location|referer|referrer)$/i.test(key) ? bounded(url(value).url) : bounded(redactText(value));
  }
  return result;
}
function contentType(headers) {
  const value = Object.entries(headers ?? {}).find(([key]) => key.toLowerCase() === "content-type")?.[1];
  return bounded(typeof value === "string" ? value.split(";", 1)[0].trim().toLowerCase() : "", 256);
}
function textual(mime) {
  return /^text\//i.test(mime) || /^application\/(?:json|[^;]+\+json|xml|[^;]+\+xml|javascript|x-javascript|x-www-form-urlencoded|graphql)$/i.test(mime);
}
function redactBody(value, mime) {
  if (/json/i.test(mime)) {
    try {
      const input = JSON.parse(value);
      let remaining = 10000;
      const visit = (item, depth = 0) => {
        if (--remaining < 0 || depth > 32) return "[redacted: budget]";
        if (typeof item === "string") return redactText(item);
        if (Array.isArray(item)) return item.map(value => visit(value, depth + 1));
        if (item && typeof item === "object") {
          const result = Object.create(null);
          for (const [key, value] of Object.entries(item)) result[key] = secret.test(key) ? "[redacted]" : visit(value, depth + 1);
          return result;
        }
        return item;
      };
      return JSON.stringify(visit(input));
    } catch { /* A truncated JSON body still receives conservative text redaction. */ }
  }
  if (mime === "application/x-www-form-urlencoded") {
    const fields = new URLSearchParams(value);
    for (const [key, entry] of fields) fields.set(key, secret.test(key) ? "[redacted]" : redactText(entry));
    return fields.toString();
  }
  return redactText(value);
}
function glob(pattern) {
  text(pattern, 2048);
  // A bitset NFA has no regex backtracking, including adversarial *a*a... patterns.
  const tokens = [...pattern.replace(/\*+/g, "*")], literals = new Map();
  let stars = 0n, any = 0n;
  for (const [index, character] of tokens.entries()) {
    const bit = 1n << BigInt(index);
    if (character === "*") stars |= bit;
    else if (character === "?") any |= bit;
    else literals.set(character, (literals.get(character) ?? 0n) | bit);
  }
  const accepted = 1n << BigInt(tokens.length);
  return { test(value) {
    if (typeof value !== "string" || byteLength(value) > 32768) return false;
    let active = 1n;
    active |= (active & stars) << 1n;
    for (const character of value) {
      active = ((active & (any | (literals.get(character) ?? 0n))) << 1n) | (active & stars);
      active |= (active & stars) << 1n;
      if (!active) return false;
    }
    return (active & accepted) !== 0n;
  } };
}
function method(value) {
  if (value === undefined) return undefined;
  text(value, 32);
  requireValue(/^[A-Za-z]+$/.test(value));
  return value.toUpperCase();
}
function resourceType(value) {
  if (value === undefined) return undefined;
  text(value, 64);
  requireValue(/^[A-Za-z]+$/.test(value));
  return value;
}
function summary(entry) {
  const result = {
    id: entry.id, url: entry.url, urlRedacted: entry.urlRedacted,
    method: entry.method, resourceType: entry.resourceType, state: entry.state, startedAt: entry.startedAt,
  };
  for (const key of ["status", "mimeType", "encodedDataLength", "error"]) if (entry[key] !== undefined) result[key] = entry[key];
  return result;
}
function hash(value) {
  let result = 2166136261;
  for (const character of value) result = Math.imul(result ^ character.charCodeAt(0), 16777619) >>> 0;
  return result.toString(16);
}
function nativeFailure(message) {
  return new BrowserActionError("CDP_DISCONNECTED", message, { dispatched: true, effect: "unknown" });
}
function harRecord(entry) {
  const elapsed = Math.max(0, (entry.finishedTimestamp ?? entry.timestamp) - entry.timestamp) * 1000;
  const headers = object => Object.entries(object ?? {}).map(([name, value]) => ({ name, value }));
  return {
    startedDateTime: new Date(entry.startedAt).toISOString(), time: elapsed,
    request: { method: entry.method, url: entry.url, httpVersion: entry.protocol ?? "", headers: headers(entry.requestHeaders), queryString: [], cookies: [], headersSize: -1, bodySize: -1 },
    response: { status: entry.status ?? 0, statusText: "", httpVersion: entry.protocol ?? "", headers: headers(entry.responseHeaders), cookies: [], content: { size: entry.encodedDataLength ?? 0, mimeType: entry.mimeType ?? "application/octet-stream" }, redirectURL: "", headersSize: -1, bodySize: entry.encodedDataLength ?? -1 },
    cache: {}, timings: { send: 0, wait: elapsed, receive: 0 },
    _nexum: { id: entry.id, state: entry.state, urlRedacted: entry.urlRedacted },
  };
}

/** State belongs to the existing Run lease. Fetch ownership is shared with the router's download synchronizer. */
export function createNetworkController({ chrome, syncFetch, persist = async () => {}, clock = Date.now } = {}) {
  requireValue(typeof syncFetch === "function");
  const requireNative = () => requireValue(typeof chrome?.debugger?.sendCommand === "function",
    "CAPABILITY_NOT_ALLOWED", "Native Chrome Network commands are unavailable on this target.");
  const leases = new WeakMap();
  const statesFor = lease => {
    let states = leases.get(lease);
    if (!states) leases.set(lease, states = new Map());
    return states;
  };
  const stateFor = (lease, tabId) => leases.get(lease)?.get(tabId);
  const alive = (lease, state) => !lease.ended && !lease.revoked && !state.closing && lease.attached?.has(state.tabId) && !lease.externallyDetached?.has(state.tabId);
  function captureHar(state, entry) {
    const capture = state.har;
    if (!capture || clock() > capture.expiresAt || entry.sequence <= capture.startSequence || entry.startedAt < capture.startedAt || entry.startedAt > capture.expiresAt) return;
    const previous = capture.entries.get(entry.id);
    if (!previous && capture.entries.size >= capture.maxEntries) { capture.truncated = true; return; }
    const value = harRecord(entry), bytes = byteLength(JSON.stringify(value));
    const nextBytes = capture.bytes - (previous?.bytes ?? 0) + bytes;
    // Reserve space for HAR envelope/metadata before retaining any entry.
    if (nextBytes > capture.maxBytes - 512) { capture.truncated = true; return; }
    capture.bytes = nextBytes;
    capture.entries.set(entry.id, { value, bytes });
  }
  function trim(state, changed) {
    state.bytes -= changed.bytes ?? 0;
    changed.bytes = byteLength(JSON.stringify({ ...summary(changed), requestHeaders: changed.requestHeaders, responseHeaders: changed.responseHeaders }));
    if (changed.bytes > maxEntryBytes) {
      changed.requestHeaders = Object.create(null);
      changed.responseHeaders = Object.create(null);
      changed.bytes = byteLength(JSON.stringify(summary(changed)));
      state.truncated = true;
    }
    state.bytes += changed.bytes;
    captureHar(state, changed);
    while (state.entries.size > maxEntries || state.bytes > maxStateBytes) {
      const [id, entry] = state.entries.entries().next().value;
      state.entries.delete(id);
      if (state.active.get(entry.nativeKey) === entry) state.active.delete(entry.nativeKey);
      state.discardedThrough = Math.max(state.discardedThrough, entry.sequence);
      state.truncated = true;
      state.bytes -= entry.bytes;
    }
  }
  async function ensure(ctx) {
    ctx.signal?.throwIfAborted();
    requireNative();
    const tabId = nativeId(ctx.target.tabId);
    requireValue(!ctx.lease.rawNetwork?.has(tabId), "CAPABILITY_NOT_ALLOWED", "A typed Network capture cannot replace an active raw Network owner.");
    await ctx.router.attach(ctx);
    const states = statesFor(ctx.lease);
    let state = states.get(tabId);
    if (!state) {
      state = { tabId, epoch: crypto.randomUUID(), sequence: 0, routeSequence: 0, discardedThrough: 0,
        entries: new Map(), active: new Map(), routes: new Map(), pending: new Set(), bodyBytes: 0, routeBytes: 0, bytes: 0,
        truncated: false, closing: false, enabled: false, enabledIntent: true };
      states.set(tabId, state);
      try {
        await ctx.router.send(ctx, "Network.enable", {
          maxTotalBufferSize: 8 * 1024 * 1024, maxResourceBufferSize: 1024 * 1024, maxPostDataSize: 0,
        });
        state.enabled = true;
      } catch (cause) {
        // Keep the enable intent until actual cleanup; a failed acknowledgement is not proof of no enable.
        throw cause;
      }
    }
    requireValue(alive(ctx.lease, state), "USER_TAKEOVER", "This Network capture no longer owns the current Run target.");
    requireValue(state.enabled, "CDP_DISCONNECTED", "The original Network enable has not been confirmed.");
    return state;
  }
  function requestEntry(ctx, id) {
    text(id, 256);
    const state = stateFor(ctx.lease, nativeId(ctx.target.tabId)), entry = state?.entries.get(id);
    requireValue(state && entry && alive(ctx.lease, state), "STALE_REF", "The request is no longer retained by this Run.");
    return { state, entry };
  }
  function requestRecord(state, source, params) {
    if (typeof params.requestId !== "string" || params.requestId.length > 256 || !params.request || typeof params.request.url !== "string") return;
    const nativeKey = sourceKey(source, params.requestId), previous = state.active.get(nativeKey);
    if (previous) {
      previous.bodyUnavailable = true;
      if (params.redirectResponse) {
        previous.state = "redirect";
        previous.finishedTimestamp = number(params.timestamp, previous.timestamp);
        previous.status = number(params.redirectResponse.status);
        previous.responseHeaders = redactNetworkHeaders(params.redirectResponse.headers);
        previous.mimeType = bounded(params.redirectResponse.mimeType, 256);
      }
      trim(state, previous);
    }
    const sequence = ++state.sequence;
    const entry = {
      id: `request_${state.epoch}_${sequence}`, sequence, nativeKey,
      nativeId: params.requestId, source: { tabId: source.tabId, ...(source.sessionId ? { sessionId: source.sessionId } : {}) },
      ...url(params.request.url), method: bounded(params.request.method, 32),
      resourceType: bounded(params.type || "Other", 64), state: "pending",
      startedAt: number(params.wallTime, clock() / 1000) * 1000,
      timestamp: number(params.timestamp),
      requestHeaders: redactNetworkHeaders(params.request.headers),
      requestBodyType: contentType(params.request.headers), hasPostData: params.request.hasPostData === true || typeof params.request.postData === "string",
      // Raw request body is deliberately never retained from the event.
    };
    state.entries.set(entry.id, entry);
    state.active.set(nativeKey, entry);
    trim(state, entry);
  }
  async function readBody(ctx, state, entry, direction, maximum) {
    const mime = direction === "request" ? entry.requestBodyType : entry.mimeType;
    const base = { mimeType: mime || "application/octet-stream" };
    if (direction === "response" && entry.state !== "complete") return { ...base, unavailableReason: "not_finished" };
    if (!textual(base.mimeType)) return { ...base, unavailableReason: "binary" };
    if (entry.bodyUnavailable || (direction === "request" && !entry.hasPostData)) return { ...base, unavailableReason: "not_available" };
    const remaining = Math.min(maximum, bodyBudget - state.bodyBytes);
    if (remaining <= 0) return { ...base, unavailableReason: "budget_exhausted" };
    let value;
    try {
      value = await ctx.router.send(ctx, direction === "request" ? "Network.getRequestPostData" : "Network.getResponseBody",
        { requestId: entry.nativeId }, entry.source.sessionId ? { sessionId: entry.source.sessionId } : undefined);
    } catch (cause) {
      ctx.signal?.throwIfAborted();
      // Body eviction/unavailability is a fact about this original request, never a reason to replay it.
      return { ...base, unavailableReason: "not_available" };
    }
    ctx.signal?.throwIfAborted();
    requireValue(alive(ctx.lease, state) && state.active.get(entry.nativeKey) === entry && !entry.bodyUnavailable,
      "STALE_REF", "The original request changed while its body was being read.");
    const source = direction === "request" ? value?.postData : value?.body;
    if (typeof source !== "string") return { ...base, unavailableReason: "not_available" };
    let bytes;
    if (direction === "response" && value.base64Encoded === true) {
      requireValue(source.length <= 2 * 1024 * 1024 && /^[A-Za-z0-9+/]*={0,2}$/.test(source), "OUTPUT_TOO_LARGE", "The native response body exceeds its bounded capture.");
      try { bytes = Uint8Array.from(atob(source), character => character.charCodeAt(0)); }
      catch { throw new BrowserActionError("PROTOCOL_MISMATCH", "The native response body is not valid Base64."); }
    } else {
      requireValue(byteLength(source) <= 2 * 1024 * 1024, "OUTPUT_TOO_LARGE", "The native response body exceeds its bounded capture.");
      bytes = encoder.encode(source);
    }
    const selected = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    const sanitized = redactBody(selected, base.mimeType);
    // Redaction can expand short values, so enforce the output budget again.
    const output = bounded(sanitized, remaining);
    state.bodyBytes += Math.max(Math.min(bytes.byteLength, remaining), byteLength(output));
    return { ...base, size: bytes.byteLength, text: output, truncated: bytes.byteLength > remaining || output !== sanitized, redacted: sanitized !== selected };
  }
  function routeAction(action, origin) {
    record(action, ["type", "reason", "status", "headers", "body"]);
    if (action.type === "abort") {
      requireValue(action.status === undefined && action.headers === undefined && action.body === undefined && (action.reason === undefined || reasonSet.has(action.reason)));
      return { type: "abort", reason: action.reason ?? "BlockedByClient" };
    }
    requireValue(action.type === "fulfill" && action.reason === undefined);
    integer(action.status, undefined, 200, 599);
    const body = action.body ?? "";
    requireValue(typeof body === "string" && byteLength(body) <= bodyLimit);
    requireValue(![204, 205, 304].includes(action.status) || body === "");
    const headers = action.headers === undefined ? {} : record(action.headers);
    requireValue(Object.keys(headers).length <= 100);
    const responseHeaders = [];
    for (const [name, value] of Object.entries(headers)) {
      text(name, 256); requireValue(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name));
      requireValue(typeof value === "string" && byteLength(value) <= 4096 && !/[\0\r\n]/.test(value));
      // Typed fulfill does not expose a credential/CORS mutation escape hatch.
      requireValue(!/^(?:access-control-|set-cookie$|authorization$|proxy-authorization$|connection$|transfer-encoding$|content-length$)/i.test(name),
        "PERMISSION_DENIED", "This fulfill header would change credential, transport or cross-Origin policy.");
      if (name.toLowerCase() === "location") {
        let target;
        try { target = new URL(value, origin); } catch { requireValue(false); }
        requireValue(target.origin === origin, "PERMISSION_DENIED", "Fulfill redirects must retain the exact page Origin.");
      }
      responseHeaders.push({ name, value });
    }
    const bytes = encoder.encode(body);
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return { type: "fulfill", status: action.status, responseHeaders, body: btoa(binary), origin };
  }
  const controller = {
    async requests(ctx, options = {}) {
      record(options, ["cursor", "limit", "url", "method", "resourceType"]);
      const state = await ensure(ctx), limit = integer(options.limit, 50, 1, 100);
      const filter = { url: options.url === undefined ? "" : text(options.url, 2048), method: method(options.method), resourceType: resourceType(options.resourceType) };
      const fingerprint = hash(JSON.stringify(filter));
      let after = 0;
      if (options.cursor !== undefined) {
        const parts = text(options.cursor, 256).split(":");
        requireValue(parts.length === 3 && parts[0] === state.epoch && parts[2] === fingerprint && /^(0|[1-9][0-9]*)$/.test(parts[1]),
          "STALE_REF", "The request cursor belongs to another capture or filter.");
        after = Number(parts[1]);
        requireValue(Number.isSafeInteger(after) && after <= state.sequence);
      }
      const matches = [...state.entries.values()].filter(entry => entry.sequence > after &&
        (!filter.url || entry.url.includes(filter.url)) && (!filter.method || entry.method === filter.method) &&
        (!filter.resourceType || entry.resourceType === filter.resourceType));
      const page = matches.slice(0, limit), last = page.at(-1)?.sequence ?? state.sequence;
      return { requests: page.map(summary), truncated: state.truncated || after < state.discardedThrough,
        nextCursor: `${state.epoch}:${matches.length > limit ? last : state.sequence}:${fingerprint}` };
    },
    async request(ctx, id, options = {}) {
      record(options, ["requestBody", "responseBody", "maxBytes"]);
      requireValue((options.requestBody === undefined || typeof options.requestBody === "boolean") && (options.responseBody === undefined || typeof options.responseBody === "boolean"));
      const maximum = integer(options.maxBytes, 65536, 1, bodyLimit), { state, entry } = requestEntry(ctx, id);
      const result = { ...summary(entry), requestHeaders: { ...entry.requestHeaders }, ...(entry.responseHeaders ? { responseHeaders: { ...entry.responseHeaders } } : {}) };
      if (options.requestBody) result.requestBody = await readBody(ctx, state, entry, "request", maximum);
      if (options.responseBody) result.responseBody = await readBody(ctx, state, entry, "response", maximum);
      return result;
    },
    async route(ctx, matcher, action) {
      requireNative();
      requireValue(typeof chrome?.tabs?.get === "function", "CAPABILITY_NOT_ALLOWED", "The native Network target cannot confirm its page Origin.");
      record(matcher, ["urlPattern", "method", "resourceType"]);
      const match = { url: glob(matcher.urlPattern), method: method(matcher.method), resourceType: resourceType(matcher.resourceType) };
      const tabId = nativeId(ctx.target.tabId);
      requireValue(!ctx.lease.rawFetch?.has(tabId), "CAPABILITY_NOT_ALLOWED", "A typed Network route cannot replace an active raw Fetch owner.");
      const tab = await chrome.tabs.get(tabId);
      let origin;
      try { const current = new URL(tab.url); if (["http:", "https:"].includes(current.protocol)) origin = current.origin; } catch { /* Reject below. */ }
      requireValue(origin, "INVALID_TARGET", "Network routes require a current HTTP(S) page Origin.");
      const normalized = routeAction(action, origin), state = await ensure(ctx);
      requireValue(state.routes.size < 64, "QUEUE_FULL", "The current Run's Network route budget is full.", "network_route_limit");
      const routeBytes = byteLength(JSON.stringify({ matcher, action: normalized }));
      requireValue(state.routeBytes + routeBytes <= bodyBudget, "QUEUE_FULL", "The current Run's Network route payload budget is full.", "network_route_bytes_limit");
      const id = `route_${state.epoch}_${++state.routeSequence}`;
      ctx.dispatched?.();
      state.routes.set(id, { id, match, action: normalized, origin, bytes: routeBytes });
      state.routeBytes += routeBytes;
      await persist();
      try { await syncFetch(ctx.lease, tabId); }
      catch (cause) { state.routes.delete(id); state.routeBytes -= routeBytes; throw cause; }
      ctx.signal?.throwIfAborted();
      return { id };
    },
    async unroute(ctx, id) {
      text(id, 256);
      const tabId = nativeId(ctx.target.tabId), state = stateFor(ctx.lease, tabId);
      const entry = state?.routes.get(id);
      if (state?.routes.has(id)) ctx.dispatched?.();
      const removed = state?.routes.delete(id) ?? false;
      if (removed) { state.routeBytes -= entry.bytes; await persist(); await syncFetch(ctx.lease, tabId); }
      return { removed };
    },
    async harStart(ctx, options = {}) {
      record(options, ["maxEntries", "maxBytes", "maxDurationMs"]);
      const maximum = integer(options.maxEntries, 500, 1, maxEntries);
      const bytes = integer(options.maxBytes, maxStateBytes, 1024, 4 * 1024 * 1024);
      const duration = integer(options.maxDurationMs, 30000, 100, 120000);
      const state = await ensure(ctx);
      requireValue(!state.har, "INVALID_ARGUMENT", "This Run target already has a HAR capture.");
      const id = `har_${crypto.randomUUID()}`;
      state.har = { id, startSequence: state.sequence, startedAt: clock(), expiresAt: clock() + duration,
        maxEntries: maximum, maxBytes: bytes, entries: new Map(), bytes: 0, truncated: false };
      return { id };
    },
    async harStop(ctx) {
      const state = stateFor(ctx.lease, nativeId(ctx.target.tabId));
      requireValue(state?.har && alive(ctx.lease, state), "INVALID_TARGET", "This Run target has no active HAR capture.");
      const capture = state.har;
      const entries = [...capture.entries.values()].map(entry => entry.value);
      const exported = { log: { version: "1.2", creator: { name: "Nexum Browser", version: "0.0.1" }, entries },
        _nexum: { redacted: true, truncated: capture.truncated, captureId: capture.id,
          startedAt: capture.startedAt, endedAt: Math.min(clock(), capture.expiresAt) } };
      const output = JSON.stringify(exported);
      requireValue(byteLength(output) <= capture.maxBytes, "OUTPUT_TOO_LARGE", "The HAR metadata exceeds its export budget.");
      state.har = undefined;
      return { text: output, name: "network.har", mimeType: "application/json" };
    },
    event(lease, source, event, params = {}) {
      const state = stateFor(lease, source.tabId);
      if (!state || !alive(lease, state)) return;
      if (event === "Network.requestWillBeSent") return requestRecord(state, source, params);
      const entry = state.active.get(sourceKey(source, params.requestId));
      if (!entry) return;
      if (event === "Network.responseReceived" && params.response) {
        entry.status = number(params.response.status);
        entry.mimeType = bounded(params.response.mimeType, 256);
        entry.protocol = bounded(params.response.protocol, 64);
        entry.responseHeaders = redactNetworkHeaders(params.response.headers);
      } else if (event === "Network.loadingFinished") {
        entry.state = "complete";
        entry.encodedDataLength = Math.max(0, number(params.encodedDataLength));
        entry.finishedTimestamp = number(params.timestamp, entry.timestamp);
      } else if (event === "Network.loadingFailed") {
        entry.state = "failed";
        entry.error = params.canceled ? "cancelled" : bounded(redactText(params.errorText ?? "Native request failed"), 512);
        entry.finishedTimestamp = number(params.timestamp, entry.timestamp);
      }
      trim(state, entry);
    },
    hasCapture(lease, tabId) { return !!stateFor(lease, tabId); },
    hasRoutes(lease, tabId) {
      const state = stateFor(lease, tabId);
      return !!state && !state.closing && !lease.ended && !lease.revoked && state.routes.size > 0;
    },
    patterns(lease, tabId) { return controller.hasRoutes(lease, tabId) ? [{ urlPattern: "*", requestStage: "Request" }] : []; },
    async paused(lease, source, params) {
      const state = stateFor(lease, source.tabId);
      if (!state || !alive(lease, state) || params.responseStatusCode !== undefined || params.responseErrorReason !== undefined) return false;
      const request = params.request;
      if (!request || typeof request.url !== "string" || typeof params.requestId !== "string") return false;
      // Chrome can report a page fetch as XHR here while Network identifies it
      // as Fetch. Match the same resource type exposed by requests(), using only
      // the protocol's exact current-Run/session request identity when available.
      const observed = typeof params.networkId === "string" ? state.active.get(sourceKey(source, params.networkId)) : undefined;
      const type = observed?.state === "pending" && observed.method === request.method ? observed.resourceType : params.resourceType;
      const route = [...state.routes.values()].reverse().find(route => route.match.url.test(request.url) &&
        (!route.match.method || route.match.method === request.method) && (!route.match.resourceType || route.match.resourceType === type));
      if (!route) return false;
      if (route.action.type === "fulfill") {
        let origin;
        try { origin = new URL(request.url).origin; } catch { return false; }
        if (origin !== route.origin) return false;
      }
      // Exactly one terminal command is sent. An unknown result must never fall through to continueRequest.
      const task = Promise.resolve().then(async () => {
        if (!alive(lease, state) || state.routes.get(route.id) !== route) return false;
        const action = route.action;
        try {
          if (action.type === "abort") await chrome.debugger.sendCommand(source, "Fetch.failRequest", { requestId: params.requestId, errorReason: action.reason });
          else await chrome.debugger.sendCommand(source, "Fetch.fulfillRequest", { requestId: params.requestId, responseCode: action.status, responseHeaders: action.responseHeaders, body: action.body });
        } catch { throw nativeFailure("The Network route outcome is unknown; its request was not replayed."); }
        return true;
      });
      state.pending.add(task);
      try { return await task; }
      finally { state.pending.delete(task); }
    },
    async release(lease, tabId) {
      const state = stateFor(lease, tabId);
      if (!state) return;
      state.closing = true;
      state.routes.clear();
      state.routeBytes = 0;
      state.har = undefined;
      if (lease.attached?.has(tabId) && !lease.externallyDetached?.has(tabId)) {
        // Fetch.disable is owned by the shared synchronizer. Never reattach during cleanup.
        await syncFetch(lease, tabId);
        if (state.enabledIntent) {
          try { await chrome.debugger.sendCommand({ tabId }, "Network.disable", {}); }
          catch { throw nativeFailure("The Network capture has not confirmed native cleanup."); }
        }
      } else if (state.enabledIntent || state.pending.size) lease.unconfirmedControls = true;
      // Late terminal acknowledgements cannot issue more commands after this point.
      leases.get(lease)?.delete(tabId);
    },
    async navigation(lease, tabId) {
      const state = stateFor(lease, tabId);
      if (!state) return;
      state.routes.clear();
      state.routeBytes = 0;
      await syncFetch(lease, tabId);
    },
  };
  return controller;
}
