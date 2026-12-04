import { requireValue, record } from "./errors.js";

const encoder = new TextEncoder();
const integer = (value, low, high) => Number.isInteger(value) && value >= low && value <= high;

/** A one-shot, current-document query. Every buffered observer is disconnected. */
export async function performanceSnapshot(input) {
  let urlTruncated = false;
  const safeUrl = (value) => {
    try {
      const url = new URL(String(value).slice(0, 4096), location.href);
      const safe = /^https?:$/.test(url.protocol) ? `${url.origin}${url.pathname}` : `${url.protocol}[redacted]`;
      if (safe.length > 1024) urlTruncated = true;
      return safe.slice(0, 1024);
    } catch { return "[redacted]"; }
  };
  const numeric = (source, keys) => {
    const result = {};
    for (const key of keys) if (Number.isFinite(source[key]) && source[key] >= 0) result[key] = source[key];
    return result;
  };
  const timingKeys = ["startTime", "duration", "workerStart", "redirectStart", "redirectEnd", "fetchStart", "domainLookupStart", "domainLookupEnd", "connectStart", "secureConnectionStart", "connectEnd", "requestStart", "responseStart", "responseEnd", "transferSize", "encodedBodySize", "decodedBodySize"];
  const project = (entry) => ({ url: safeUrl(entry.name), ...numeric(entry, timingKeys) });
  const navigation = performance.getEntriesByType("navigation")[0];
  const resources = performance.getEntriesByType("resource");
  const result = {
    navigation: navigation ? { ...project(navigation),
      ...numeric(navigation, ["domInteractive", "domContentLoadedEventStart", "domContentLoadedEventEnd", "domComplete", "loadEventStart", "loadEventEnd", "redirectCount"]),
      type: ["navigate", "reload", "back_forward", "prerender"].includes(navigation.type) ? navigation.type : "unknown" } : null,
    resources: [],
    vitals: {},
    coverage: { scope: "current-document", complete: false, lifecycle: "snapshot", visibility: document.visibilityState === "hidden" ? "hidden" : "visible", warnings: ["buffered_history_may_be_incomplete", "vitals_are_provisional"] },
    truncated: resources.length > input.limit,
  };
  const supported = globalThis.PerformanceObserver?.supportedEntryTypes ?? [];
  for (const [name, type] of [["lcp", "largest-contentful-paint"], ["cls", "layout-shift"], ["inp", "event"]]) {
    if (!supported.includes(type)) {
      result.vitals[name] = { status: "unavailable", reason: "entry_type_unsupported" };
      continue;
    }
    let observer;
    const entries = [];
    const collect = (items) => {
      for (const entry of items) {
        if (entries.length >= 2000) { result.truncated = true; break; }
        entries.push(numeric(entry, ["startTime", "duration", "renderTime", "loadTime", "value", "interactionId", "hadRecentInput"]));
        if (type === "layout-shift") entries.at(-1).hadRecentInput = entry.hadRecentInput === true;
      }
    };
    try {
      observer = new PerformanceObserver((list) => collect(list.getEntries()));
      observer.observe({ type, buffered: true, ...(type === "event" ? { durationThreshold: 16 } : {}) });
      // observe(buffered:true) fills this observer's buffer synchronously.
      // Read it directly so hidden-page timer throttling cannot retain an
      // observer after the current query or control lease has ended.
      collect(observer.takeRecords());
      let value;
      let unavailableReason = "not_observed";
      if (name === "lcp" && entries.length)
        value = Math.max(...entries.map((entry) => entry.renderTime || entry.loadTime || entry.startTime || 0));
      if (name === "cls" && entries.length) {
        let windowStart = -Infinity;
        let previous = -Infinity;
        let windowValue = 0;
        value = 0;
        for (const entry of entries.sort((a, b) => a.startTime - b.startTime)) {
          if (entry.hadRecentInput || !Number.isFinite(entry.value)) continue;
          if (entry.startTime - previous >= 1000 || entry.startTime - windowStart > 5000) {
            windowStart = entry.startTime;
            windowValue = 0;
          }
          previous = entry.startTime;
          windowValue += entry.value;
          value = Math.max(value, windowValue);
        }
      }
      if (name === "inp") {
        const interactions = new Map();
        for (const entry of entries) if (entry.interactionId > 0 && Number.isFinite(entry.duration))
          interactions.set(entry.interactionId, Math.max(interactions.get(entry.interactionId) ?? 0, entry.duration));
        const durations = [...interactions.values()].sort((a, b) => b - a);
        if (durations.length) {
          const count = Math.max(interactions.size, Number.isFinite(performance.interactionCount) ? performance.interactionCount : 0);
          const rank = Math.floor(count / 50);
          if (rank < durations.length) value = durations[rank];
          else unavailableReason = "insufficient_buffered_history";
        }
      }
      result.vitals[name] = Number.isFinite(value)
        ? { status: "provisional", value, unit: name === "cls" ? "score" : "ms", observedEntries: entries.length }
        : { status: "unavailable", reason: unavailableReason };
    } catch {
      result.vitals[name] = { status: "unavailable", reason: "observation_unavailable" };
    } finally { observer?.disconnect(); }
  }
  const bytes = (value) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
  for (const entry of resources.slice(0, input.limit)) {
    const value = project(entry);
    result.resources.push(value);
    if (bytes(result) > input.maxBytes) { result.resources.pop(); result.truncated = true; break; }
  }
  if (urlTruncated) result.truncated = true;
  return result;
}

/** Current-target performance snapshots without persistent page observers. */
export function createPerformanceController({ send, execute }) {
  const current = (ctx) => {
    ctx.signal?.throwIfAborted();
    requireValue(ctx.lease && !ctx.lease.ended && !ctx.lease.revoked && typeof ctx.runId === "string" && typeof ctx.target.tabId === "string",
      "INVALID_TARGET", "Performance diagnostics require a current controlled tab.");
  };
  return Object.freeze({
    async timing(ctx, options = {}) {
      current(ctx);
      record(options, ["limit", "maxBytes"]);
      const limit = options.limit ?? 100;
      const maxBytes = options.maxBytes ?? 256 * 1024;
      requireValue(integer(limit, 1, 500) && integer(maxBytes, 4096, 1024 * 1024));
      const value = await execute(ctx, performanceSnapshot, { limit, maxBytes });
      current(ctx);
      requireValue(value && typeof value === "object" && encoder.encode(JSON.stringify(value)).byteLength <= maxBytes,
        "PROTOCOL_MISMATCH", "The performance snapshot exceeded its bounded result contract.");
      return { target: { ...ctx.target }, ...value };
    },
    async metrics(ctx) {
      current(ctx);
      let enabled = false;
      try {
        let reply = await send(ctx, "Performance.getMetrics", {});
        if (!reply.metrics?.length) {
          enabled = true;
          await send(ctx, "Performance.enable", { timeDomain: "timeTicks" });
          reply = await send(ctx, "Performance.getMetrics", {});
        }
        requireValue(Array.isArray(reply.metrics), "PROTOCOL_MISMATCH", "Chrome did not return performance metrics.");
        current(ctx);
        return { target: { ...ctx.target }, metrics: reply.metrics.slice(0, 128)
          .filter((metric) => typeof metric.name === "string" && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(metric.name) && Number.isFinite(metric.value))
          .map(({ name, value }) => ({ name, value })), truncated: reply.metrics.length > 128 };
      } finally { if (enabled) await send(ctx, "Performance.disable", {}, { cleanup: true }); }
    },
  });
}
