import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import vm from "node:vm";
import test from "node:test";
import {
  commandNativeDispatchProbe,
  installNativeDispatchProbe,
} from "./helpers/native-dispatch.mjs";

function fixture(t, original) {
  const key = `nexum.browser.test.dispatch.${randomUUID()}`;
  const marker = `nexum-dispatch:${randomUUID()}`;
  const namespace = { sendCommand: original };
  const installed = installNativeDispatchProbe(key, marker, namespace);
  assert.equal(installed.installed, true, JSON.stringify(installed));
  t.after(() => {
    if (globalThis[Symbol.for(key)])
      commandNativeDispatchProbe(key, { action: "restore" });
  });
  return {
    key,
    marker,
    namespace,
    command: command => commandNativeDispatchProbe(key, command),
    snapshot: () => commandNativeDispatchProbe(key, { action: "snapshot" }),
  };
}

function assertCounts(actual, expected) {
  assert.deepEqual(actual, {
    calls: 0,
    fulfilled: 0,
    rejected: 0,
    pending: 0,
    syncThrow: 0,
    ...expected,
  });
  assert.equal(
    actual.calls,
    actual.fulfilled + actual.rejected + actual.pending + actual.syncThrow,
  );
}

test("native dispatch probe forwards the exact receiver, arguments and original Promise", async t => {
  const pending = Promise.withResolvers();
  const receiver = { name: "native binding receiver" };
  const target = { tabId: 41, sessionId: "owned-child-target" };
  const params = { type: "mouseMoved", x: 120, y: 80 };
  const seen = [];
  const f = fixture(t, function (...args) {
    seen.push({ receiver: this, args });
    return pending.promise;
  });
  const result = Reflect.apply(f.namespace.sendCommand, receiver, [
    target,
    "Input.dispatchMouseEvent",
    params,
  ]);
  assert.equal(result, pending.promise);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].receiver, receiver);
  assert.equal(seen[0].args[0], target);
  assert.equal(seen[0].args[1], "Input.dispatchMouseEvent");
  assert.equal(seen[0].args[2], params);
  assertCounts(f.snapshot().totals, { calls: 1, pending: 1 });
  const value = { nativeReply: true };
  pending.resolve(value);
  assert.equal(await result, value);
  await Promise.resolve();
  const snapshot = f.snapshot();
  assertCounts(snapshot.totals, { calls: 1, fulfilled: 1 });
  assertCounts(snapshot.methods.find(item => item.method === "Input.dispatchMouseEvent"), {
    calls: 1,
    fulfilled: 1,
    method: "Input.dispatchMouseEvent",
  });
  assert.equal(snapshot.input[0].method, "Input.dispatchMouseEvent");
  assert.equal(snapshot.input[0].type, "mouseMoved");
});

test("native dispatch probe keeps asynchronous rejection and synchronous throws visible", async t => {
  const pending = Promise.withResolvers();
  const rejection = Error("native asynchronous failure");
  const synchronous = Error("native synchronous failure");
  const returnedValue = { synchronousReply: true };
  const f = fixture(t, (_target, method) => {
    if (method === "Input.insertText") return pending.promise;
    if (method === "Input.dispatchKeyEvent") throw synchronous;
    return returnedValue;
  });
  const result = f.namespace.sendCommand({ tabId: 1 }, "Input.insertText", { text: "safe fixture" });
  assert.equal(result, pending.promise);
  assert.throws(
    () => f.namespace.sendCommand({ tabId: 1 }, "Input.dispatchKeyEvent", { type: "keyDown" }),
    error => error === synchronous,
  );
  assert.equal(f.namespace.sendCommand({ tabId: 1 }, "Page.enable", {}), returnedValue);
  assertCounts(f.snapshot().totals, { calls: 3, pending: 1, syncThrow: 1, fulfilled: 1 });
  pending.reject(rejection);
  await assert.rejects(result, error => error === rejection);
  await Promise.resolve();
  assertCounts(f.snapshot().totals, { calls: 3, rejected: 1, syncThrow: 1, fulfilled: 1 });
});

test("native dispatch probe preserves callback-style undefined without inventing acknowledgement", async t => {
  const originalReply = { callbackReply: true };
  let received;
  const callback = value => { received = value; };
  const f = fixture(t, (_target, _method, _params, complete) => {
    complete(originalReply);
    return undefined;
  });
  const returned = f.namespace.sendCommand({ tabId: 8 }, "Page.enable", {}, callback);
  assert.equal(returned, undefined);
  assert.equal(received, originalReply);
  await Promise.resolve();
  assertCounts(f.snapshot().totals, { calls: 1, pending: 1 });
});

test("native dispatch probe filters per-tab scopes and counts direct cleanup calls", async t => {
  const f = fixture(t, () => Promise.resolve(undefined));
  f.command({ action: "begin", label: "foreground:0", tabId: "11" });
  f.namespace.sendCommand({ tabId: 11 }, "Input.dispatchMouseEvent", { type: "mousePressed" });
  f.namespace.sendCommand({ tabId: 22 }, "Input.dispatchMouseEvent", { type: "mouseMoved" });
  f.namespace.sendCommand({ tabId: 11, sessionId: "owned-frame" }, "Input.dispatchKeyEvent", { type: "keyDown" });
  f.command({ action: "end", label: "foreground:0" });
  f.command({ action: "begin", label: "background:0", tabId: "22" });
  f.namespace.sendCommand({ tabId: 22 }, "Input.insertText", { text: "fixture input" });
  f.command({ action: "end", label: "background:0" });
  f.command({ action: "begin", label: "cleanup", tabId: null });
  f.namespace.sendCommand({ tabId: 99 }, "Input.dispatchKeyEvent", { type: "keyUp" });
  f.command({ action: "end", label: "cleanup" });
  await Promise.resolve();
  const snapshot = f.snapshot();
  assertCounts(snapshot.totals, { calls: 5, fulfilled: 5 });
  const foreground = snapshot.scopes.find(scope => scope.label === "foreground:0");
  const background = snapshot.scopes.find(scope => scope.label === "background:0");
  const cleanup = snapshot.scopes.find(scope => scope.label === "cleanup");
  assert.equal(foreground.tabId, "11");
  assertCounts(foreground.totals, { calls: 2, fulfilled: 2 });
  assertCounts(background.totals, { calls: 1, fulfilled: 1 });
  assertCounts(cleanup.totals, { calls: 1, fulfilled: 1 });
  assert.equal(cleanup.input[0].type, "keyUp");
});

test("native dispatch probe identifies its observation call and never retains input data", async t => {
  const forwarded = [];
  const f = fixture(t, (...args) => {
    forwarded.push(args);
    return Promise.resolve(undefined);
  });
  f.command({ action: "begin", label: "foreground:0", tabId: "7" });
  const textParams = { text: "PASSWORD_SECRET_FIXTURE", key: "KEY_SECRET_FIXTURE" };
  f.namespace.sendCommand({ tabId: 7 }, "Input.insertText", textParams);
  f.namespace.sendCommand({ tabId: 7 }, "Runtime.evaluate", {
    expression: `"${f.marker}:EXPRESSION_SECRET_FIXTURE"`,
  });
  f.namespace.sendCommand({ tabId: 7 }, "Runtime.evaluate", {
    expression: "OTHER_EXPRESSION_SECRET_FIXTURE",
  });
  f.namespace.sendCommand({ tabId: 7 }, "Runtime.evaluate:METHOD_SECRET_FIXTURE", {
    type: "TYPE_SECRET_FIXTURE",
  });
  f.command({ action: "end", label: "foreground:0" });
  await Promise.resolve();
  const snapshot = f.snapshot();
  assertCounts(snapshot.totals, { calls: 4, fulfilled: 4 });
  assertCounts(snapshot.probe, { calls: 1, fulfilled: 1 });
  assertCounts(snapshot.scopes[0].probe, { calls: 1, fulfilled: 1 });
  assert.equal(forwarded[0][2], textParams);
  assert.equal(forwarded[3][1], "Runtime.evaluate:METHOD_SECRET_FIXTURE");
  assert.doesNotMatch(JSON.stringify(snapshot), /SECRET_FIXTURE/);
  assert.ok(!JSON.stringify(snapshot).includes(f.marker));
});

test("native dispatch probe restores the descriptor and leaves a later replacement intact", t => {
  const key = `nexum.browser.test.dispatch.${randomUUID()}`;
  const original = () => "native result";
  const namespace = {};
  Object.defineProperty(namespace, "sendCommand", {
    value: original,
    enumerable: false,
    writable: true,
    configurable: true,
  });
  const descriptor = Object.getOwnPropertyDescriptor(namespace, "sendCommand");
  try {
    assert.equal(installNativeDispatchProbe(key, "marker", namespace).installed, true);
    assert.notEqual(namespace.sendCommand, original);
    assert.equal(commandNativeDispatchProbe(key, { action: "restore" }).restored, true);
    assert.deepEqual(Object.getOwnPropertyDescriptor(namespace, "sendCommand"), descriptor);
    assert.equal(globalThis[Symbol.for(key)], undefined);
    assert.equal(installNativeDispatchProbe(key, "marker", namespace).installed, true);
    const replacement = () => "another owner";
    namespace.sendCommand = replacement;
    const result = commandNativeDispatchProbe(key, { action: "restore" });
    assert.equal(result.restored, false);
    assert.equal(namespace.sendCommand, replacement);
    assert.equal(globalThis[Symbol.for(key)], undefined);
  } finally {
    if (globalThis[Symbol.for(key)]) commandNativeDispatchProbe(key, { action: "restore" });
  }
});

test("native dispatch probe refuses a non-writable native method without altering it", () => {
  const key = `nexum.browser.test.dispatch.${randomUUID()}`;
  const original = () => undefined;
  const namespace = Object.freeze({ sendCommand: original });
  const result = installNativeDispatchProbe(key, "marker", namespace);
  assert.equal(result.installed, false);
  assert.equal(namespace.sendCommand, original);
  assert.equal(globalThis[Symbol.for(key)], undefined);
});

test("native dispatch probe functions execute without module closures in a separate Worker realm", () => {
  const key = `nexum.browser.test.dispatch.${randomUUID()}`;
  const namespace = { sendCommand: () => "native reply" };
  const original = namespace.sendCommand;
  const context = vm.createContext({ namespace, key, marker: "isolated-marker" });
  vm.runInContext(`
    const install = (${installNativeDispatchProbe.toString()});
    const command = (${commandNativeDispatchProbe.toString()});
    globalThis.installed = install(key, marker, namespace);
  `, context);
  try {
    assert.equal(context.installed.installed, true);
    assert.equal(namespace.sendCommand({ tabId: 1 }, "Input.dispatchMouseEvent", { type: "mouseMoved" }), "native reply");
    const snapshot = JSON.parse(vm.runInContext("JSON.stringify(command(key, {action:'snapshot'}))", context));
    assertCounts(snapshot.totals, { calls: 1, fulfilled: 1 });
    assert.equal(vm.runInContext("command(key, {action:'restore'}).restored", context), true);
    assert.equal(namespace.sendCommand, original);
  } finally {
    vm.runInContext("if (globalThis[Symbol.for(key)]) command(key, {action:'restore'})", context);
  }
});

test("native dispatch probe marks method and scope overflow while forwarding every call", t => {
  let calls = 0;
  const f = fixture(t, () => ++calls);
  for (let index = 0; index < 65; index++)
    assert.equal(f.namespace.sendCommand({ tabId: 1 }, `Page.fixture${index}`, {}), index + 1);
  for (let index = 0; index < 33; index++) {
    const label = `foreground:${index}`;
    f.command({ action: "begin", label, tabId: "1" });
    f.namespace.sendCommand({ tabId: 1 }, "Input.dispatchMouseEvent", { type: "mouseMoved" });
    f.command({ action: "end", label });
  }
  const snapshot = f.snapshot();
  assert.equal(calls, 98);
  assert.equal(snapshot.overflow, true);
  assert.ok(snapshot.methods.length <= 64);
  assert.ok(snapshot.scopes.length <= 32);
});

test("native dispatch probe bounds input-type combinations independently of the method budget", t => {
  let calls = 0;
  const f = fixture(t, () => ++calls);
  const types = ["mouseMoved", "mousePressed", "mouseReleased", "mouseWheel", "rawKeyDown", "keyDown", "keyUp", "char"];
  for (let method = 0; method < 9; method++) {
    for (const type of types)
      f.namespace.sendCommand({ tabId: 1 }, `Input.fixture${method}`, { type });
  }
  const snapshot = f.snapshot();
  assert.equal(calls, 72);
  assert.equal(snapshot.methods.length, 9);
  assert.equal(snapshot.input.length, 64);
  assert.equal(snapshot.overflow, true);
});

test("native dispatch probe call budget never blocks the original Chrome API", t => {
  let calls = 0;
  const f = fixture(t, () => ++calls);
  for (let index = 0; index < 200001; index++)
    f.namespace.sendCommand({ tabId: 1 }, "Input.dispatchMouseEvent", { type: "mouseMoved" });
  const snapshot = f.snapshot();
  assert.equal(calls, 200001);
  assert.equal(snapshot.overflow, true);
  assert.ok(snapshot.input.length <= 64);
});
