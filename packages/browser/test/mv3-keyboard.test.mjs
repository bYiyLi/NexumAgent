import test from "node:test";
import assert from "node:assert/strict";
import { pressKeys, keyDown, keyUp, keyToken, keyDescription } from "../browser-extension/keyboard.js";
import { createBrowserRouter, routeDefinitions } from "../browser-extension/router.js";
import { requireBudget } from "../browser-extension/deadline.js";

function fingerprint(t, platform) {
  for (const [name, value] of Object.entries({ platform, userAgentData: { platform } })) {
    const original = Object.getOwnPropertyDescriptor(globalThis.navigator, name);
    Object.defineProperty(globalThis.navigator, name, { configurable: true, value });
    t.after(() => original ? Object.defineProperty(globalThis.navigator, name, original) : delete globalThis.navigator[name]);
  }
}
function fixture(options = {}) {
  let queries = 0;
  const runtime = options.runtime ?? { async getPlatformInfo() { queries++; return options.getInfo ? options.getInfo() : { os: options.os ?? "mac" }; } };
  const native = createBrowserRouter({ runtime,
    tabs: { async get() { return { id: 1, windowId: 1 }; } },
    windows: { async get() { return { id: 1, focused: true }; } },
  });
  const sent = [],
    held = new Map(),
    ctx = {
      started: performance.now(), budgetMs: options.budgetMs ?? 1000, signal: options.signal,
      target: { tabId: "1" },
      lease: { keys: new Map([[1, held]]) },
      router: {
        nativePlatform: (value, optional) => native.nativePlatform(value, optional),
        prepareMousePress: value => native.prepareMousePress(value),
        heldKey(_ctx, key) {
          return held.get(keyToken(key));
        },
        async send(_ctx, method, params) {
          requireBudget(_ctx);
          sent.push({ method, params });
          if (method === "Input.dispatchKeyEvent" && params.type === "keyDown")
            held.set(keyToken(params), { source: {}, params });
          else if (method === "Input.dispatchKeyEvent") held.delete(keyToken(params));
          await options.send?.(_ctx, method, params);
        },
        async releaseKey(_ctx, key) {
          sent.push({
            method: "Input.dispatchKeyEvent",
            params: { type: "keyUp", ...key, modifiers: 0 },
          });
          held.delete(keyToken(key));
        },
      },
    };
  return { ctx, sent, held, runtime, queries: () => queries };
}

test("native macOS wins over Windows fingerprint for ControlOrMeta+A and SelectAll", async t => {
    fingerprint(t, "Win32");
    const {ctx,sent,held,queries} = fixture({os:"mac"});
    await pressKeys(ctx, ["ControlOrMeta", "A"]);
    const down = sent.filter((entry) => entry.params.type === "keyDown");
    assert.equal(down[0].params.key, "Meta");
    assert.equal(down[1].params.modifiers, 4);
    assert.deepEqual(down[1].params.commands, ["SelectAll"]);
    assert.equal(sent.filter((entry) => entry.params.commands).length, 1);
    assert.equal(held.size, 0);
    assert.ok(
      sent
        .filter((entry) => entry.params.type === "keyUp")
        .every((entry) => !entry.params.commands),
    );
    assert.equal(queries(), 1);
});

test("native Windows and Linux win over a Mac fingerprint without SelectAll", async t => {
  fingerprint(t, "MacIntel");
  for (const os of ["win", "linux"]) {
    const f = fixture({ os });
    await pressKeys(f.ctx, ["ControlOrMeta", "A"]);
    assert.equal(f.sent[0].params.key, "Control");
    assert.equal(f.sent[1].params.modifiers, 2);
    assert.ok(f.sent.every(value => value.params.commands === undefined));
    assert.equal(f.held.size, 0);
  }
});

test("unavailable native platform rejects the entire ambiguous chord before any key is sent", async () => {
  for (const options of [{ runtime: {} }, { getInfo() { throw new Error("Native query rejected"); } }, { getInfo: () => ({ os: "unknown" }) }]) {
    const f = fixture(options);
    await assert.rejects(pressKeys(f.ctx, ["Shift", "ControlOrMeta", "A"]),
      { code: "CAPABILITY_NOT_ALLOWED", reason: "native_platform_unavailable", dispatched: false, effect: "none" });
    assert.deepEqual(f.sent, []);
    assert.equal(f.held.size, 0);
  }
});

test("explicit Control and Meta remain usable without native platform metadata", async () => {
  const f = fixture({ runtime: {} });
  for (const key of ["Control", "Meta"]) {
    await pressKeys(f.ctx, [key, "A"]);
    assert.equal(f.sent.at(-4).params.key, key);
    assert.equal(f.held.size, 0);
  }
  assert.ok(f.sent.every(value => value.params.commands === undefined));
});

test("a fresh native Mac explicit Meta+A preserves SelectAll without consulting the fingerprint", async t => {
  fingerprint(t,"Win32");
  const f = fixture({os:"mac"});
  await pressKeys(f.ctx,["Meta","A"]);
  assert.deepEqual(f.sent.find(value=>value.params.key === "A" && value.params.type === "keyDown").params.commands,["SelectAll"]);
  assert.equal(f.queries(),1);
  assert.equal(f.held.size,0);
});

test("stalled optional Mac edit metadata leaves enough budget for explicit Meta+A and no late replay", async () => {
  const pending=Promise.withResolvers();
  const f=fixture({budgetMs:100,getInfo:()=>pending.promise});
  await pressKeys(f.ctx,["Meta","A"]);
  requireBudget(f.ctx);
  const before=f.sent.length;
  const down=f.sent.filter(value=>value.params.type === "keyDown");
  assert.deepEqual(down.map(value=>value.params.key),["Meta","A"]);
  assert.equal(down[1].params.commands,undefined);
  assert.equal(f.held.size,0);
  pending.resolve({os:"mac"});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.sent.length,before);
  f.ctx.started=performance.now();
  await pressKeys(f.ctx,["Meta","A"]);
  assert.deepEqual(f.sent.slice(before).find(value=>value.params.key === "A" && value.params.type === "keyDown").params.commands,["SelectAll"]);
  assert.equal(f.queries(),1);
});

test("native platform is cached across keyboard and mouse modifiers in the same runtime", async () => {
  const f = fixture({ os: "mac" });
  await keyDown(f.ctx, "ControlOrMeta");
  delete f.runtime.getPlatformInfo;
  await keyUp(f.ctx, "ControlOrMeta");
  await routeDefinitions.find(value => value.method === "cua.move").handle(f.ctx, { x: 10, y: 20, keys: ["ControlOrMeta"] });
  assert.equal(f.queries(), 1);
  assert.equal(f.sent.at(-1).params.modifiers, 4);
  assert.equal(f.held.size, 0);
});

test("ambiguous mouse modifiers fail before click, drag, move, or scroll sends input", async () => {
  const f = fixture({ runtime: {} });
  for (const [name,args] of [["cua.click", {x:10,y:20,modifiers:["ControlOrMeta"]}],
    ["cua.drag",{path:[{x:1,y:2},{x:3,y:4}],keys:["ControlOrMeta"]}],
    ["cua.move",{x:10,y:20,keys:["ControlOrMeta"]}],
    ["cua.scroll",{x:10,y:20,scrollX:0,scrollY:10,keypress:["ControlOrMeta"]}]]) {
    await assert.rejects(routeDefinitions.find(value => value.method === name).handle(f.ctx,args), {code:"CAPABILITY_NOT_ALLOWED"});
    assert.deepEqual(f.sent, []);
  }
});

test("mouse modifiers use native OS despite the opposite fingerprint throughout a drag", async t => {
  for (const [os,spoof,mask] of [["mac","Win32",4],["win","MacIntel",2],["linux","MacIntel",2]])
    await t.test(os, async t => {
      fingerprint(t,spoof);
      const f = fixture({os});
      await routeDefinitions.find(value=>value.method === "cua.drag").handle(f.ctx,
        {path:[{x:1,y:2},{x:3,y:4}],keys:["ControlOrMeta"]});
      assert.deepEqual(f.sent.map(value=>value.params.type),["mouseMoved","mousePressed","mouseMoved","mouseReleased"]);
      assert.ok(f.sent.every(value=>value.params.modifiers === mask));
      assert.equal(f.queries(),1);
    });
});

test("ambiguous keyboard shortcuts fail before focus or clipboard side effects", async () => {
  const f = fixture({runtime:{}}), effects=[];
  f.ctx.router.prepareInputFocus = async()=>effects.push("focus-emulation");
  f.ctx.router.axFocus = async()=>effects.push("focus");
  f.ctx.router.clipboardPage = async()=>effects.push("clipboard");
  for (const [name,args] of [["locator.press",{value:"ControlOrMeta+A"}],
    ["ax.pressKey",{key:"ControlOrMeta+A",elementIndex:1}],
    ["ax.paste",{elementIndex:1,text:"text"}],
    ["tab.press",{key:"ControlOrMeta+A"}],
    ["cua.keypress",{keys:["ControlOrMeta","A"]}]]) {
    await assert.rejects(routeDefinitions.find(value=>value.method === name).handle(f.ctx,args),{code:"CAPABILITY_NOT_ALLOWED"});
    assert.deepEqual(effects,[]);
    assert.deepEqual(f.sent,[]);
  }
});

test("raw CDP numeric mouse modifiers do not query or reinterpret native platform", async () => {
  const f = fixture({runtime:{}});
  const params={type:"mousePressed",x:4,y:5,button:"left",modifiers:4};
  await routeDefinitions.find(value=>value.method === "cdp.send").handle(f.ctx,{method:"Input.dispatchMouseEvent",params});
  assert.deepEqual(f.sent,[{method:"Input.dispatchMouseEvent",params}]);
});

test("cancelled chord releases only acquired descriptors without another platform lookup", async () => {
  const stop = new AbortController();
  const f = fixture({ os: "mac", signal: stop.signal, send(_ctx,_method,params) {
    if (params.key === "A") { stop.abort(new Error("Cancelled")); throw stop.signal.reason; }
  } });
  const previous = keyDescription("Shift");
  f.held.set(keyToken(previous), {source:{},params:previous});
  await assert.rejects(pressKeys(f.ctx,["ControlOrMeta","A"]), /Cancelled/);
  assert.equal(f.queries(),1);
  assert.deepEqual([...f.held.values()].map(value=>value.params.key),["Shift"]);
  assert.deepEqual(f.sent.filter(value=>value.params.type === "keyUp").map(value=>value.params.key),["A","Meta"]);
});

test("a stalled native platform query obeys deadline and cannot dispatch after it resolves", async () => {
  const pending = Promise.withResolvers();
  const f = fixture({ budgetMs: 20, getInfo: () => pending.promise });
  await assert.rejects(pressKeys(f.ctx,["ControlOrMeta","A"]), {code:"TIMEOUT"});
  pending.resolve({os:"mac"});
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(f.sent,[]);
});

test("native key names are case-sensitive and invalid names provide a bounded reason", () => {
  assert.equal(keyDescription("Backspace").key,"Backspace");
  assert.equal(keyDescription("F24").key,"F24");
  assert.equal(keyDescription("中").key,"中");
  assert.throws(()=>keyDescription("BACKSPACE"), {code:"INVALID_ARGUMENT",reason:"invalid_key",dispatched:false,effect:"none"});
  assert.throws(()=>keyDescription("ControlOrMeta"), {code:"CAPABILITY_NOT_ALLOWED",reason:"native_platform_unavailable"});
  assert.equal(keyDescription("ControlOrMeta","mac").key,"Meta");
});
