import { BrowserActionError } from "./errors.js";

const hostKey = endpoint => { const url = new URL(endpoint); return `${url.protocol}//${url.hostname}`; };
const rejectionCodes = new Set(["PROFILE_MISMATCH", "PLUGIN_VERSION_MISMATCH", "PROTOCOL_MISMATCH", "PROFILE_CONFLICT", "AUTHENTICATION_FAILED"]);

/** Bounded, unauthenticated discovery. Only the returned winner can send Hello. */
export function createRemoteDiscovery({ WebSocket: Socket, endpoints, preferredUrl, validate, progress }) {
  const ordered = () => preferredUrl && endpoints.includes(preferredUrl)
    ? [preferredUrl, ...endpoints.filter(endpoint => endpoint !== preferredUrl)] : [...endpoints];
  let pending = ordered(), cancel, disposed = false, wake;
  const closing = new Set();
  const drain = async () => {
    if (!closing.size) return;
    let timer;
    try {
      await Promise.race([
        Promise.all([...closing].map(probe => probe.closed)),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new BrowserActionError(
          "CLEANUP_UNCONFIRMED", "Browser discovery sockets have not confirmed closing.")), 500); }),
      ]);
    } finally { clearTimeout(timer); }
  };
  return Object.freeze({
    hasPending() { return pending.length > 0; },
    reset(endpoint) { preferredUrl = endpoint; pending = ordered(); },
    async discover() {
      await drain();
      if (disposed) throw new BrowserActionError("EXTENSION_OFFLINE", "Browser discovery stopped.");
      if (!pending.length) pending = ordered();
      const active = new Set(), primary = hostKey(pending[0]);
      let parallel = false, finished = false, failure = "EXTENSION_OFFLINE", fallbackTimer, batchTimer;
      const remember = code => {
        if (rejectionCodes.has(code) || failure === "EXTENSION_OFFLINE") failure = code;
      };
      const report = () => {
        const probe = [...active].at(-1);
        if (probe) progress({ candidate: probe.endpoint, candidateIndex: endpoints.indexOf(probe.endpoint) + 1,
          candidateCount: endpoints.length, parallelCount: active.size });
      };
      const detach = probe => {
        clearTimeout(probe.timer);
        for (const [type, listener] of probe.listeners) probe.socket.removeEventListener(type, listener);
        probe.listeners.length = 0;
      };
      const retire = probe => {
        detach(probe);
        active.delete(probe);
        if (probe.socket.readyState !== Socket.CLOSED) {
          closing.add(probe);
          try { probe.socket.close(); } catch { /* The close observer still owns cleanup. */ }
        }
      };
      const result = await new Promise((resolve, reject) => {
        const finish = (winner, greeting, code) => {
          if (finished) return;
          finished = true;
          clearTimeout(fallbackTimer); clearTimeout(batchTimer);
          cancel = undefined; wake = undefined;
          // Preserve interrupted candidates for the next bounded scan batch.
          for (const probe of active) if (probe !== winner) {
            pending.push(probe.endpoint); retire(probe);
          }
          if (winner) {
            active.delete(winner); clearTimeout(winner.timer);
            // Until handoff, a second greeting or close invalidates this winner.
            winner.handingOff = true;
          }
          void drain().then(() => {
            if (winner && !disposed && !winner.invalid && winner.socket.readyState === Socket.OPEN) {
              detach(winner); winner.socket.removeEventListener("close", winner.onClose);
              winner.socket.removeEventListener("error", winner.ignoreError);
              resolve({ socket: winner.socket, endpoint: winner.endpoint, greeting });
            } else {
              if (winner) { retire(winner); pending.push(winner.endpoint); }
              reject(new BrowserActionError(code ?? failure, "No configured Browser endpoint completed discovery."));
            }
          }, cause => {
            if (winner) { retire(winner); pending.push(winner.endpoint); }
            reject(cause);
          });
        };
        const failed = (probe, code) => {
          if (probe.handingOff) { probe.invalid = true; return; }
          if (finished || !active.has(probe)) return;
          remember(code); retire(probe);
          if (!active.size) progress({ failure: code });
          else report();
          // A refused or rejected primary need not consume the full grace.
          parallel = true;
          queueMicrotask(pump);
        };
        const start = endpoint => {
          let socket;
          try { socket = new Socket(endpoint); }
          catch { remember("EXTENSION_OFFLINE"); parallel = true; return; }
          const probe = { socket, endpoint, listeners: [], timer: undefined, invalid: false };
          // Keep an error observer until a closing probe really closes. Some
          // WebSocket implementations emit error when CONNECTING is aborted.
          probe.ignoreError = () => {};
          socket.addEventListener("error", probe.ignoreError);
          probe.closed = new Promise(resolveClosed => {
            probe.onClose = () => {
              socket.removeEventListener("error", probe.ignoreError);
              closing.delete(probe); resolveClosed();
              failed(probe, "EXTENSION_OFFLINE");
              wake?.();
            };
            socket.addEventListener("close", probe.onClose, { once: true });
          });
          active.add(probe);
          socket.binaryType = "arraybuffer";
          const listen = (type, listener) => { probe.listeners.push([type, listener]); socket.addEventListener(type, listener); };
          probe.timer = setTimeout(() => failed(probe, "HANDSHAKE_TIMEOUT"), 1000);
          listen("open", () => {
            if (finished) return;
            clearTimeout(probe.timer);
            probe.timer = setTimeout(() => failed(probe, "HANDSHAKE_TIMEOUT"), 3000);
          });
          listen("message", event => {
            if (probe.handingOff) { probe.invalid = true; return; }
            if (finished || !active.has(probe)) return;
            try { finish(probe, validate(event)); }
            catch (cause) { failed(probe, rejectionCodes.has(cause?.code) ? cause.code : "PROTOCOL_MISMATCH"); }
          });
          listen("error", () => failed(probe, "EXTENSION_OFFLINE"));
          report();
        };
        const pump = () => {
          if (finished) return;
          while (active.size + closing.size < 4) {
            const busy = new Set([...active, ...closing].map(probe => hostKey(probe.endpoint)));
            const index = pending.findIndex(endpoint => !busy.has(hostKey(endpoint)) && (parallel || hostKey(endpoint) === primary));
            if (index < 0) break;
            start(pending.splice(index, 1)[0]);
          }
          if (!active.size && !closing.size && !pending.length) finish(undefined, undefined, failure);
        };
        wake = pump;
        cancel = () => finish(undefined, undefined, "EXTENSION_OFFLINE");
        fallbackTimer = setTimeout(() => { parallel = true; pump(); }, 1000);
        batchTimer = setTimeout(() => finish(undefined, undefined, failure === "EXTENSION_OFFLINE" ? "HANDSHAKE_TIMEOUT" : failure), 8000);
        pump();
      });
      return result;
    },
    async dispose() { disposed = true; cancel?.(); await drain(); },
  });
}
