import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import WebSocket from "ws";

// Self-contained: installed in the exact isolated fixture Worker through its
// Inspector, never bundled into product bytes or exposed as a public API.
export function installNativeDispatchProbe(key, marker, suppliedNamespace) {
  const namespace = suppliedNamespace ?? globalThis.chrome?.debugger;
  const symbol = Symbol.for(key);
  if (!namespace || typeof namespace.sendCommand !== "function" || globalThis[symbol]) return { installed: false, reason: "SAMPLER_UNAVAILABLE" };
  const descriptor = Object.getOwnPropertyDescriptor(namespace, "sendCommand");
  if (descriptor && (!("value" in descriptor) || !descriptor.writable && !descriptor.configurable)) return { installed: false, reason: "NATIVE_API_NOT_WRITABLE" };
  const original = namespace.sendCommand;
  const counts = () => ({ calls: 0, fulfilled: 0, rejected: 0, pending: 0, syncThrow: 0 });
  const group = (label, tabId) => ({ label, tabId, totals: counts(), methods: new Map(), input: new Map(), probe: counts(), otherTargetCalls: 0 });
  const total = group("all", null), scopes = new Map();
  let current = null, overflow = false, restored = false;
  const bucket = (map, name, metadata) => {
    if (!map.has(name)) {
      if (map.size >= 64) { overflow = true; return null; }
      map.set(name, { ...metadata, ...counts() });
    }
    return map.get(name);
  };
  const types = new Set(["mouseMoved", "mousePressed", "mouseReleased", "mouseWheel", "rawKeyDown", "keyDown", "keyUp", "char"]);
  const observe = (scope, method, type, probe) => {
    const entries = [scope.totals, bucket(scope.methods, method, { method })];
    if (method.startsWith("Input.")) entries.push(bucket(scope.input, `${method}/${type}`, { method, type }));
    if (probe) entries.push(scope.probe);
    return entries.filter(Boolean);
  };
  function wrapped(...args) {
    const rawMethod = args[1];
    const method = typeof rawMethod === "string" && /^[A-Za-z][A-Za-z0-9]{0,63}\.[A-Za-z][A-Za-z0-9]{0,63}$/.test(rawMethod) ? rawMethod : "invalid.method";
    if (method === "invalid.method") overflow = true;
    const params = args[2];
    const type = types.has(params?.type) ? params.type : "none";
    // Only inspect the fixed probe token; never retain expressions or args.
    const probe = method === "Runtime.evaluate" && typeof params?.expression === "string" && params.expression.includes(marker);
    let entries = [];
    if (total.totals.calls < 200000) {
      entries = observe(total, method, type, probe);
      if (current) {
        if (current.tabId === null || String(args[0]?.tabId) === current.tabId) entries.push(...observe(current, method, type, probe));
        else current.otherTargetCalls++;
      }
      for (const entry of entries) { entry.calls++; entry.pending++; }
    } else overflow = true;
    const finish = state => { for (const entry of entries) { entry.pending--; entry[state]++; } };
    let result;
    try { result = Reflect.apply(original, this, args); }
    catch (error) { finish("syncThrow"); throw error; }
    if (result && typeof result.then === "function") {
      // Return the original Promise, including its original rejection. The
      // separate observer changes counters only and cannot replay an action.
      void result.then(() => finish("fulfilled"), () => finish("rejected"));
    } else if (result !== undefined) finish("fulfilled");
    return result;
  }
  const copy = value => ({ ...value, totals: { ...value.totals }, methods: [...value.methods.values()].map(entry => ({ ...entry })), input: [...value.input.values()].map(entry => ({ ...entry })), probe: { ...value.probe } });
  const snapshot = () => ({ installed: namespace.sendCommand === wrapped, overflow, ...copy(total), scopes: [...scopes.values()].map(copy) });
  const command = input => {
    if (!input || typeof input !== "object") throw Error("Invalid sampler command.");
    if (input.action === "snapshot") return snapshot();
    if (input.action === "begin") {
      if (current) throw Error("A sampler scope is already active.");
      if (scopes.size >= 32) { overflow = true; return snapshot(); }
      if (typeof input.label !== "string" || !/^(foreground|background):\d{1,3}$|^cleanup$/.test(input.label) || scopes.has(input.label) || input.tabId !== null && !/^\d{1,20}$/.test(String(input.tabId))) throw Error("Invalid sampler scope.");
      current = group(input.label, input.tabId === null ? null : String(input.tabId));
      scopes.set(input.label, current);
      return snapshot();
    }
    if (input.action === "end") {
      if (!current && overflow) return snapshot();
      if (!current || current.label !== input.label) throw Error("The sampler scope did not match.");
      current = null;
      return snapshot();
    }
    if (input.action === "restore") {
      if (namespace.sendCommand === wrapped) {
        if (descriptor) Object.defineProperty(namespace, "sendCommand", descriptor);
        else delete namespace.sendCommand;
        restored = namespace.sendCommand === original;
      }
      const result = { ...snapshot(), restored };
      delete globalThis[symbol];
      return result;
    }
    throw Error("Unknown sampler command.");
  };
  try {
    Object.defineProperty(namespace, "sendCommand", descriptor ? { ...descriptor, value: wrapped } : { value: wrapped, writable: true, enumerable: true, configurable: true });
    if (namespace.sendCommand !== wrapped) return { installed: false, reason: "NATIVE_API_NOT_WRITABLE" };
    globalThis[symbol] = { command };
    return { installed: true };
  } catch {
    if (namespace.sendCommand === wrapped) {
      try { if (descriptor) Object.defineProperty(namespace, "sendCommand", descriptor); else delete namespace.sendCommand; } catch {}
    }
    return { installed: false, reason: "NATIVE_API_NOT_WRITABLE" };
  }
}

export function commandNativeDispatchProbe(key, command) {
  const state = globalThis[Symbol.for(key)];
  if (!state) throw Error("The isolated Worker sampler is unavailable or restarted.");
  return state.command(command);
}

export async function openNativeDispatchSampler({ port, workerUrl, marker, closeOwnedBrowser }) {
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(3000) })).json();
  const workers = targets.filter(item => item.type === "service_worker" && item.url === workerUrl);
  assert.equal(workers.length, 1, "BLOCKED: the exact isolated fixture Worker must be unique.");
  const endpoint = new URL(workers[0].webSocketDebuggerUrl);
  assert.equal(endpoint.protocol, "ws:");
  assert.equal(endpoint.hostname, "127.0.0.1");
  assert.equal(endpoint.port, String(port));
  const socket = new WebSocket(endpoint);
  socket.on("error", () => {});
  await once(socket, "open", { signal: AbortSignal.timeout(5000) });
  let serial = 0, alive = true;
  const pending = new Map(), key = "nexum.nativeDispatch." + randomUUID();
  socket.on("message", bytes => {
    const value = JSON.parse(bytes);
    const reply = pending.get(value.id);
    if (reply) { pending.delete(value.id); reply.resolve(value); }
  });
  socket.on("close", () => { alive = false; for (const reply of pending.values()) reply.reject(Error("The isolated sampler Worker connection ended.")); pending.clear(); });
  const evaluate = async expression => {
    assert.ok(alive, "BLOCKED: the original sampler Worker ended; counts are unknown.");
    const id = ++serial, reply = Promise.withResolvers();
    pending.set(id, reply);
    const timeout = setTimeout(() => reply.reject(Error("The isolated sampler Inspector deadline expired.")), 5000);
    socket.send(JSON.stringify({ id, method: "Runtime.evaluate", params: { expression, returnByValue: true, awaitPromise: true } }));
    try {
      const value = await reply.promise;
      assert.ok(!value.error && !value.result?.exceptionDetails, "BLOCKED: the native API sampler could not confirm its state.");
      return value.result.result.value;
    } finally { clearTimeout(timeout); pending.delete(id); }
  };
  const command = input => evaluate(`(${commandNativeDispatchProbe.toString()})(${JSON.stringify(key)},${JSON.stringify(input)})`);
  try {
    const installed = await evaluate(`(${installNativeDispatchProbe.toString()})(${JSON.stringify(key)},${JSON.stringify(marker)})`);
    assert.equal(installed.installed, true, "BLOCKED: the real Chrome debugger API could not be observed without modifying product bytes.");
  } catch (error) { socket.terminate(); await closeOwnedBrowser(); throw error; }
  let closed = false;
  return {
    command,
    async close() {
      if (closed) throw Error("The sampler was already closed.");
      closed = true;
      try {
        const result = await command({ action: "restore" });
        if (!result.restored) await closeOwnedBrowser();
        return result;
      } catch (error) { await closeOwnedBrowser(); throw error; }
      finally { socket.close(); socket.terminate(); }
    },
  };
}
