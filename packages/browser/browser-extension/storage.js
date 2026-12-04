import { BrowserActionError, requireValue, record, nativeId } from "./errors.js";
import { requireBudget } from "./deadline.js";

const encoder = new TextEncoder();
const maxCursors = 64;
const byteLength = value => encoder.encode(JSON.stringify(value)).byteLength;

function options(input, get = false) {
  record(input, get ? ["key", "origin", "maxBytes"] : ["origin", "cursor", "limit", "maxBytes"]);
  const limit = input.limit ?? 100, maxBytes = input.maxBytes ?? 65536;
  requireValue(Number.isInteger(limit) && limit >= 1 && limit <= 500);
  requireValue(Number.isInteger(maxBytes) && maxBytes >= 512 && maxBytes <= 262144);
  if (input.cursor !== undefined) requireValue(typeof input.cursor === "string" && /^storage_[\da-f-]{36}$/.test(input.cursor));
  if (input.origin !== undefined) {
    let parsed;
    try { parsed = new URL(input.origin); } catch { throw new BrowserActionError("INVALID_ARGUMENT", "Use an exact HTTP(S) origin."); }
    requireValue(["http:", "https:"].includes(parsed.protocol) && parsed.origin === input.origin,
      "INVALID_ARGUMENT", "Use an exact HTTP(S) origin.");
  }
  if (get) requireValue(typeof input.key === "string" && !input.key.includes("\0") && encoder.encode(input.key).byteLength <= 4096);
  return { ...input, limit, maxBytes };
}

async function stopped(ctx, invoke) {
  requireBudget(ctx);
  if (!ctx.signal) return invoke();
  let abort;
  try {
    return await Promise.race([
      Promise.resolve().then(() => { requireBudget(ctx); return invoke(); }),
      new Promise((resolve, reject) => {
        abort = () => reject(ctx.signal.reason ?? new BrowserActionError("CANCELLED", "The storage read was cancelled."));
        ctx.signal.addEventListener("abort", abort, { once: true });
        if (ctx.signal.aborted) abort();
      }),
    ]);
  } finally { if (abort) ctx.signal.removeEventListener("abort", abort); }
}

async function document(ctx) {
  const frame = await stopped(ctx, () => ctx.chrome.webNavigation.getFrame({ tabId: nativeId(ctx.target.tabId), frameId: 0 }));
  requireBudget(ctx);
  requireValue(typeof frame?.documentId === "string" && frame.documentId.length > 0 && frame.documentId.length <= 512,
    "STALE_REF", "The exact native storage document is unavailable.");
  requireValue(frame.documentLifecycle === undefined || frame.documentLifecycle === "active",
    "STALE_REF", "The storage document is not the active native document.");
  let url;
  try { url = new URL(frame.url); } catch { throw new BrowserActionError("PERMISSION_DENIED", "The current document has no readable HTTP(S) origin."); }
  requireValue(["http:", "https:"].includes(url.protocol), "PERMISSION_DENIED", "Storage reads require a current HTTP(S) document.");
  // The native query uses the verified URL. Only origin leaves this module;
  // the URL, credentials, query and fragment are never returned to the caller.
  return { documentId: frame.documentId, origin: url.origin, url: url.href };
}

function identity(ctx, doc, kind) {
  return JSON.stringify([ctx.lease.id, ctx.runId, ctx.target.browserId, ctx.target.browserSessionId,
    ctx.target.generation, ctx.target.controlEpoch, ctx.target.tabId, doc.documentId, doc.origin, kind]);
}

/** Injected only into the exact main document in this extension's isolated world.
 * Values are bounded and redacted before they cross the page/extension boundary. */
export function readStoragePage(input) {
  const bytes = value => new TextEncoder().encode(JSON.stringify(value)).byteLength;
  const sensitive = /(?:pass(?:word|code|wd)?|secret|token|credential|authorization|api[-_]?key|session[-_]?id|csrf|xsrf|otp|one[-_]?time|cvv|cvc|card[-_]?(?:number|security)|cc[-_]?(?:number|csc)|cookie)/i;
  const redactText = value => {
    return value
      .replace(/https?:\/\/[^\s"'<>]+/gi, source => {
        try {
          const url = new URL(source), parts = url.pathname.split("/");
          for (let i = 0; i < parts.length; i++)
            if ((i && sensitive.test(parts[i - 1])) || /^[a-zA-Z0-9_-]{24,}$/.test(parts[i])) parts[i] = "[redacted]";
          return url.origin + parts.join("/");
        } catch { return "[redacted URL]"; }
      })
      .replace(/\b(?:set[-_]?cookie|cookie)\s*:\s*[^\r\n]*/gi, "Cookie: [redacted]")
      .replace(/\b(?:Bearer|Basic)\s+[^\s,;"'}]+/gi, "[redacted]")
      .replace(/\b(?:sk|pk|ghp|gho|github_pat|xox[baprs])[-_][a-zA-Z0-9_-]{8,}/g, "[redacted]")
      .replace(/\beyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\b/g, "[redacted]")
      .replace(/\b(pass(?:word|code|wd)?|secret|token|credential|authorization|cookie|api[-_]?key|session[-_]?id|csrf|xsrf|otp|cvv|cvc)(["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;}]+)/gi, "$1$2[redacted]");
  };
  const clean = (value, depth = 0) => {
    if (typeof value === "string") return redactText(value);
    if (value === null || typeof value === "number" || typeof value === "boolean") return value;
    if (depth >= 6) return "[omitted: depth]";
    if (Array.isArray(value)) return value.slice(0, 100).map(item => clean(item, depth + 1));
    const result = Object.create(null);
    for (const key of Object.keys(value).slice(0, 100)) {
      if (sensitive.test(key)) result["[redacted]"] = "[redacted]";
      else result[key] = clean(value[key], depth + 1);
    }
    return result;
  };
  const entry = (key, raw) => {
    if (sensitive.test(key)) return { key: "[redacted]", value: raw === null ? null : "[redacted]", keyRedacted: true, ...(raw === null ? {} : { valueRedacted: true }) };
    if (raw === null) return { key, value: null };
    // Oversized values never cross the isolated-world result boundary.
    if (raw.length > input.maxBytes) return { key, value: null, valueUnavailable: "byte_budget" };
    let value;
    try {
      const parsed = JSON.parse(raw), cleaned = clean(parsed);
      value = JSON.stringify(cleaned) === JSON.stringify(parsed) ? raw : JSON.stringify(cleaned);
    } catch { value = redactText(raw); }
    return { key, value, ...(value !== raw ? { valueRedacted: true } : {}) };
  };
  try {
    if (location.origin !== input.origin) return { ok: false, code: "STALE_REF" };
    const storage = input.area === "local" ? localStorage : sessionStorage;
    if (input.operation === "get") {
      const raw = storage.getItem(input.key), item = entry(input.key, raw);
      const result = { origin: input.origin, area: input.area, ...item, found: raw !== null, truncated: item.valueUnavailable !== undefined };
      if (bytes(result) > input.maxBytes) { result.value = null; result.valueUnavailable = "byte_budget"; result.truncated = true; }
      if (bytes(result) > input.maxBytes) return { ok: false, code: "OUTPUT_TOO_LARGE" };
      return { ok: true, value: result };
    }
    const totalLength = storage.length;
    if (input.expectedLength !== undefined && input.expectedLength !== totalLength) return { ok: false, code: "STALE_REF" };
    const items = [];
    const overhead = bytes({ origin: input.origin, area: input.area, items: [], truncated: true, nextCursor: "x".repeat(48) }) + 64;
    let used = overhead, offset = input.offset, omitted = false, scanned = 0;
    while (offset < totalLength && items.length < input.limit && scanned++ < 10000) {
      const key = storage.key(offset);
      if (typeof key !== "string") { offset++; omitted = true; continue; }
      let item = input.operation === "keys" ? (sensitive.test(key) ? "[redacted]" : key) : entry(key, storage.getItem(key));
      let size = bytes(item) + 1;
      if (size + used > input.maxBytes && input.operation === "entries" && typeof item.value === "string") {
        item = { key: item.key, value: null, valueUnavailable: "byte_budget", ...(item.keyRedacted ? { keyRedacted: true } : {}) };
        size = bytes(item) + 1;
      }
      if (size + used > input.maxBytes) {
        if (items.length) break;
        offset++; omitted = true; continue;
      }
      items.push(item); offset++; used += size;
      if (item?.valueUnavailable) omitted = true;
    }
    const changed = storage.length !== totalLength;
    return { ok: true, value: { origin: input.origin, area: input.area, items,
      truncated: omitted || changed || offset < totalLength, offset, totalLength, changed } };
  } catch {
    return { ok: false, code: "PERMISSION_DENIED" };
  }
}

/** Read-only operations need no native long-lived resource. Cursor state is
 * bounded, retains no unredacted values and is owned by the existing lease. */
export function createStorageController() {
  const cursors = new WeakMap();
  const state = lease => {
    let value = cursors.get(lease);
    if (!value) { value = new Map(); cursors.set(lease, value); }
    return value;
  };
  const resume = (ctx, input, key) => {
    if (!input.cursor) return { offset: 0 };
    const value = state(ctx.lease).get(input.cursor);
    requireValue(value?.identity === key, "STALE_REF", "The storage cursor belongs to another Run or document.");
    return value;
  };
  const next = (ctx, key, value) => {
    const token = `storage_${crypto.randomUUID()}`, current = state(ctx.lease);
    current.set(token, { identity: key, tabId: ctx.target.tabId, ...value });
    if (current.size > maxCursors) current.delete(current.keys().next().value);
    return token;
  };
  const same = (before, after) => requireValue(before.documentId === after.documentId && before.origin === after.origin,
    "STALE_REF", "The native storage document changed during the read.");
  return {
    async read(ctx, area, operation, input = {}) {
      requireValue(["local", "session"].includes(area) && ["keys", "entries", "get"].includes(operation));
      input = options(input, operation === "get");
      const before = await document(ctx);
      requireValue(input.origin === undefined || input.origin === before.origin,
        "PERMISSION_DENIED", "The requested storage origin is not the current document origin.");
      const key = identity(ctx, before, `${area}:${operation}`), cursor = resume(ctx, input, key);
      const results = await stopped(ctx, () => ctx.chrome.scripting.executeScript({
        target: { tabId: nativeId(ctx.target.tabId), documentIds: [before.documentId] },
        world: "ISOLATED", func: readStoragePage,
        args: [{ ...input, area, operation, origin: before.origin, offset: cursor.offset, expectedLength: cursor.totalLength }],
      }));
      requireBudget(ctx);
      requireValue(results?.length === 1 && results[0]?.documentId === before.documentId && results[0]?.frameId === 0,
        "STALE_REF", "The storage read did not return the exact native main document.");
      const result = results[0].result;
      requireValue(result?.ok === true, ["STALE_REF", "OUTPUT_TOO_LARGE"].includes(result?.code) ? result.code : "PERMISSION_DENIED",
        "The current document storage could not be read within its constraints.");
      same(before, await document(ctx));
      const value = result.value;
      if (operation === "get") return value;
      const response = { origin: before.origin, area, items: value.items, truncated: value.truncated };
      if (!value.changed && value.offset < value.totalLength)
        response.nextCursor = next(ctx, key, { offset: value.offset, totalLength: value.totalLength });
      requireValue(byteLength(response) <= input.maxBytes, "OUTPUT_TOO_LARGE", "The storage result exceeds its byte budget.");
      return response;
    },
    async cookies(ctx, input = {}) {
      input = options(input);
      const before = await document(ctx);
      requireValue(input.origin === undefined || input.origin === before.origin,
        "PERMISSION_DENIED", "The requested cookie origin is not the current document origin.");
      const key = identity(ctx, before, `cookies:${before.url}`), cursor = resume(ctx, input, key);
      const result = await stopped(ctx, () => ctx.router.send(ctx, "Network.getCookies", { urls: [before.url] }));
      requireBudget(ctx);
      same(before, await document(ctx));
      requireValue(Array.isArray(result?.cookies), "PROTOCOL_MISMATCH", "The native cookie metadata result is invalid.");
      requireValue(cursor.totalLength === undefined || cursor.totalLength === result.cookies.length,
        "STALE_REF", "The live cookie collection changed during pagination.");
      const response = { origin: before.origin, items: [], truncated: false };
      let offset = cursor.offset, omitted = false;
      while (offset < result.cookies.length && response.items.length < input.limit && offset < cursor.offset + 10000) {
        const item = result.cookies[offset], cookie = {};
        for (const field of ["name", "domain", "path"])
          if (typeof item[field] === "string" && encoder.encode(item[field]).byteLength <= 4096) cookie[field] = item[field];
        requireValue(typeof cookie.name === "string" && typeof cookie.domain === "string" && typeof cookie.path === "string",
          "PROTOCOL_MISMATCH", "The native cookie identity is invalid.");
        cookie.secure = item.secure === true; cookie.httpOnly = item.httpOnly === true;
        for (const field of ["expires", "size"]) if (Number.isFinite(item[field])) cookie[field] = item[field];
        for (const field of ["session", "partitionKeyOpaque"]) if (typeof item[field] === "boolean") cookie[field] = item[field];
        if (["Strict", "Lax", "None"].includes(item.sameSite)) cookie.sameSite = item.sameSite;
        if (["Low", "Medium", "High"].includes(item.priority)) cookie.priority = item.priority;
        if (item.partitionKey && typeof item.partitionKey.topLevelSite === "string") {
          let origin;
          try { origin = new URL(item.partitionKey.topLevelSite).origin; } catch { origin = undefined; }
          if (origin && origin !== "null") cookie.partitionKey = { topLevelSite: origin, hasCrossSiteAncestor: item.partitionKey.hasCrossSiteAncestor === true };
        }
        const overhead = byteLength({ ...response, items: [...response.items, cookie], truncated: true, nextCursor: "x".repeat(48) });
        if (overhead > input.maxBytes) {
          if (response.items.length) break;
          offset++; omitted = true; continue;
        }
        response.items.push(cookie); offset++;
      }
      response.truncated = omitted || offset < result.cookies.length;
      if (offset < result.cookies.length) response.nextCursor = next(ctx, key, { offset, totalLength: result.cookies.length });
      return response;
    },
    release(lease, tabId) {
      if (tabId === undefined) cursors.delete(lease);
      else for (const [token, value] of cursors.get(lease) ?? [])
        if (String(value.tabId) === String(tabId)) cursors.get(lease).delete(token);
    },
  };
}
