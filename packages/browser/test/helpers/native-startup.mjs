import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

// This fixed query is the only code eligible for startup mismatch waiting.
// No browser input or page mutation is admitted to this retry path.
export const nativeStartupProbeCode = 'const {createBrowserClient}=await import("@nexum-hub/browser");const client=createBrowserClient(browser),browsers=await client.browsers.list(),matches=[];for(const peer of browsers){const tabs=(await(await client.browsers.get(peer.id)).tabs.list()).filter(tab=>tab.url===context.input.base);if(tabs.length)matches.push({browserId:peer.id,tabs});}return {browsers,matches};';

// Recovery must remain attached to the already confirmed physical Profile.
// A second Profile may expose the same URL prefix; a same-document hash in
// the original Profile remains a valid owned page after Worker restart.
export const nativeRestartProbeCode = 'const {createBrowserClient}=await import("@nexum-hub/browser");const client=createBrowserClient(browser);const peer=(await client.browsers.list()).find(item=>item.id===context.input.fixtureBrowserId);if(!peer)return null;const selected=await client.browsers.get(peer.id);return (await selected.tabs.list()).some(tab=>tab.url?.startsWith(context.input.base))?peer.id:null;';

// Startup failure evidence must not include peer metadata, URLs, storage values,
// arbitrary error text or full handshake messages.
export function nativeStartupTimeoutFacts(view, diagnostics) {
  const uuid = value => typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value) ? value : null;
  const code = value => typeof value === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(value) ? value : null;
  const integer = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
  const items = value => Array.isArray(value) ? value : [];
  const identifier = (value, prefix) => typeof value === "string" && new RegExp(`^${prefix}_[A-Za-z0-9_-]{1,96}$`).test(value) ? value : null;
  const browsers = items(view?.result?.data?.browsers), matches = items(view?.result?.data?.matches);
  return {
    lastProbe: view ? {
      runId: identifier(view.run?.runId, "run"),
      status: ["succeeded", "failed", "cancelled", "timed_out"].includes(view.run?.status) ? view.run.status : "unknown",
      code: code(view.run?.error?.code ?? view.result?.data?.nativeFailure?.code),
      publicPeerCount: Math.min(browsers.length, 1024), ownedMatchCount: Math.min(matches.length, 1024),
      browserIds: browsers.slice(0, 16).map(peer => uuid(peer?.id)).filter(Boolean),
      operations: items(view.operations?.items).slice(0, 32).map(operation => ({
        method: ["browsers.list", "browsers.get", "tabs.list"].includes(operation?.method) ? operation.method : "other",
        status: ["succeeded", "failed", "cancelled", "running"].includes(operation?.status) ? operation.status : "unknown",
        code: code(operation?.error?.code),
      })),
    } : null,
    connectionDiagnostics: items(diagnostics).slice(-20).map(entry => ({
      event: ["protocol_rejected", "closed"].includes(entry?.event) ? entry.event : "unknown",
      browserId: uuid(entry?.browserId), generation: integer(entry?.generation), code: code(entry?.code),
      closeCode: integer(entry?.closeCode),
      operationIds: items(entry?.operationIds).slice(0, 8).map(value => identifier(value, "op")).filter(Boolean),
    })),
  };
}

export async function runNativeStartupProbe(execute, { base, deadline, now = Date.now, pause = delay, onMismatch = () => {}, onProbe = () => {}, onTimeout = () => {}, lastProbe }) {
  let lastFailure;
  while (now() < deadline) {
    const view = await execute(nativeStartupProbeCode, { base }, { timeoutMs: Math.max(1, deadline - now()) });
    lastProbe = view;
    onProbe(view);
    const failure = view.run?.error ?? view.result?.data?.nativeFailure;
    if (failure?.code === "PLUGIN_VERSION_MISMATCH") {
      lastFailure = failure;
      onMismatch(view);
      const remaining = deadline - now();
      if (remaining > 0) await pause(Math.min(100, remaining));
      continue;
    }
    assert.equal(view.run.status, "succeeded", JSON.stringify(view.run.error));
    assert.equal(view.result?.data?.nativeFailure, undefined, JSON.stringify({ failure, operations: view.operations }));
    return view;
  }
  const error = Object.assign(new Error("The isolated native startup did not complete before its original deadline.", { cause: lastFailure }), { code: "NATIVE_STARTUP_TIMEOUT" });
  // Diagnostic failures cannot mask the original deadline or replay the probe.
  // The callback gets one bounded, abortable read-only inspection opportunity.
  const controller = new AbortController();
  let timer;
  try {
    await Promise.race([
      Promise.resolve().then(() => onTimeout({ lastProbe, signal: controller.signal })).catch(() => {}),
      new Promise(resolve => { timer = setTimeout(() => { controller.abort(); resolve(); }, 2000); }),
    ]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
  throw error;
}
