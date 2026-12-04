import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { createVisualController, visualPage } from "../browser-extension/visual.js";

const slot = 'globalThis[Symbol.for("nexum.browser.visual.v1")]';
const plain = value => JSON.parse(JSON.stringify(value));
function event() {
  const listeners = new Set();
  return {
    addListener(fn) { listeners.add(fn); },
    removeListener(fn) { listeners.delete(fn); },
    emit(...args) { for (const fn of listeners) fn(...args); },
  };
}
function pageFixture() {
  const frames = new Map();
  const events = new Map();
  let tick = 0, next = 0;
  class Node {
    constructor(tag) { this.tagName = tag; this.children = []; this.attributes = {}; this.style = {}; }
    setAttribute(key, value) { this.attributes[key] = value; }
    hasAttribute(key) { return Object.hasOwn(this.attributes, key); }
    append(node) { node.parent = this; this.children.push(node); }
    remove() { if (this.parent) this.parent.children = this.parent.children.filter(value => value !== this); }
    getContext() { return { fill() {}, stroke() {}, beginPath() {}, closePath() {}, arc() {},
      moveTo() {}, lineTo() {}, drawImage() {} }; }
    toDataURL() { return "data:image/png;base64,fixture"; }
  }
  const root = new Node("html"), head = new Node("head");
  const sandbox = vm.createContext({
    document: { visibilityState: "hidden", head, documentElement: root,
      createElement: tag => new Node(tag), querySelectorAll: () => [] },
    Date, Symbol, Set, Map, Promise, Math, Blob, Uint8Array, AbortController,
    setTimeout, clearTimeout, performance: { now: () => tick },
    matchMedia: () => ({ matches: false }),
    requestAnimationFrame(fn) { const id = ++next; frames.set(id, fn); return id; },
    cancelAnimationFrame(id) { frames.delete(id); },
    addEventListener(name, fn) {
      if (!events.has(name)) events.set(name, new Set());
      events.get(name).add(fn);
    },
  });
  return {
    root, sandbox, frames,
    emit(name, event) { for (const fn of events.get(name) ?? []) fn(event); },
    execute(input) { return vm.runInContext("(" + visualPage.toString() + ")(" + JSON.stringify(input) + ")", sandbox); },
    read(expression) { return vm.runInContext(expression, sandbox); },
    advance(ms) {
      tick += ms;
      const [id, callback] = frames.entries().next().value ?? [];
      if (callback) { frames.delete(id); callback(tick); }
    },
  };
}
function context(tabId = 1, extra = {}) {
  return {
    leaseId: "new-lease", runId: "new-run", operationId: "new-operation",
    createdByRun: false, deadline: Date.now() + 5000,
    signal: new AbortController().signal,
    target: { tabId: String(tabId), browserId: "new-browser", browserSessionId: "new-session",
      generation: 1, bootId: "new-boot", controlEpoch: "new-epoch", pageVersion: 1 },
    ...extra,
  };
}
function controllerFixture() {
  const documents = new Map([[1, "doc-1"], [2, "doc-2"], [3, "doc-3"]]);
  const pages = new Map([...documents.keys()].map(id => [id, pageFixture()]));
  const calls = [], saved = [];
  const chrome = {
    tabs: {
      onRemoved: event(), onUpdated: event(),
      async query() { return [...documents.keys()].map(id => ({ id })); },
      async get(tabId) { calls.push(["tab", tabId]); assert.ok(documents.has(tabId));
        return { id: tabId, windowId: 1, groupId: -1, active: false }; },
    },
    webNavigation: {
      async getFrame({ tabId, frameId }) { calls.push(["frame", tabId, frameId]);
        return documents.has(tabId) ? { documentId: documents.get(tabId) } : null; },
    },
    scripting: {
      async insertCSS(args) { calls.push(["css", args]); },
      async removeCSS(args) { calls.push(["removeCSS", args]); },
      async executeScript(args) {
        calls.push(["execute", args]);
        assert.equal(args.world, "ISOLATED");
        assert.deepEqual(args.target.documentIds, [documents.get(args.target.tabId)]);
        const result = await pages.get(args.target.tabId).execute(args.args[0]);
        return [{ result }];
      },
    },
  };
  const controller = createVisualController(chrome, { persist: async value => saved.push(plain(value)) });
  return { controller, documents, pages, chrome, calls, saved };
}

test("scope isolation freezes the last painted position, removes operation history and fences late animation", async () => {
  const page = pageFixture();
  page.sandbox.document.visibilityState = "visible";
  const old = { token: "old-token", operationId: "old-operation", deadline: Date.now() + 5000 };
  const move = await page.execute({ ...old, command: "move", moveSequence: 1,
    point: { x: 750, y: 350 }, waitForArrival: false });
  assert.equal(move.started, true);
  page.advance(140);
  const layer = page.root.children[0], position = layer.style.transform;
  const isolated = await page.execute({ command: "isolate", expectedToken: old.token, deadline: Date.now() + 250 });
  assert.equal(isolated.ok, true);
  assert.equal(page.frames.size, 0);
  assert.equal(page.read(slot + ".current"), null);
  assert.equal(page.read(slot + '.closed.has("old-token")'), true);
  assert.deepEqual(plain(page.read(slot + ".pinned.timeline")), []);
  assert.deepEqual(Object.keys(page.read(slot + ".pinned")).sort(), ["icon", "layer", "timeline", "x", "y"]);
  page.advance(500);
  assert.equal(layer.style.transform, position);
  assert.deepEqual(plain(await page.execute({ ...old, command: "move", moveSequence: 2,
    point: { x: 900, y: 600 } })), { ok: false, reason: "VISUAL_TARGET_RELEASED" });
  await page.execute({ token: "new-token", operationId: "new-operation", command: "active",
    deadline: Date.now() + 1000 });
  assert.equal(layer.style.transform, position);
  assert.deepEqual(plain(page.read(slot + ".current.timeline")), []);
  assert.equal(page.read(slot + ".current.operationId"), "new-operation");
});

test("isolation cannot revive a late favicon preparation or invent an unpainted default position", async () => {
  const page = pageFixture();
  const pending = page.execute({ token: "old", operationId: "old-operation", command: "active",
    deadline: Date.now() + 5000 });
  const result = await page.execute({ command: "isolate", expectedToken: "old", deadline: Date.now() + 250 });
  assert.deepEqual(plain(result), { ok: true });
  assert.deepEqual(plain(await pending), { ok: false, reason: "VISUAL_TARGET_RELEASED" });
  assert.equal(page.root.children.length, 0);
  assert.equal(page.read(slot + ".current"), null);
  const expired = pageFixture();
  let now = 0;
  expired.sandbox.Date = { now: () => now };
  const icon = expired.execute({ token: "expired", operationId: "expired", command: "active", deadline: 50 });
  now = 100;
  assert.equal((await icon).ok, false);
  assert.equal(expired.root.children.length, 0);
});

test("an expired isolate command cannot erase a newer pointer", async () => {
  const page = pageFixture();
  await page.execute({ token: "new", operationId: "new-operation", command: "move",
    deadline: Date.now() + 5000, point: { x: 150, y: 220 }, moveSequence: 1 });
  assert.equal((await page.execute({ command: "isolate", deadline: Date.now() - 1 })).ok, false);
  assert.equal(page.read(slot + ".current.token"), "new");
  assert.equal(page.root.children[0].style.transform, "translate3d(150px,220px,0)");
});

test("a late old-owner isolate cannot clear a newer scope's active pointer", async () => {
  const page = pageFixture();
  await page.execute({ token: "scope-b", operationId: "operation-b", command: "move",
    deadline: Date.now() + 5000, point: { x: 250, y: 310 }, moveSequence: 1 });
  const result = await page.execute({ command: "isolate", expectedToken: "scope-a",
    deadline: Date.now() + 250 });
  assert.deepEqual(plain(result), { ok: false, reason: "VISUAL_OWNER_CHANGED" });
  assert.equal(page.read(slot + ".current.token"), "scope-b");
  assert.equal(page.root.children[0].style.transform, "translate3d(250px,310px,0)");
});

test("pagehide freezes old animation before another scope can act and pageshow never resumes it", async () => {
  const page = pageFixture();
  page.sandbox.document.visibilityState = "visible";
  const input = { token: "same-lease", operationId: "old-operation", target: { browserSessionId: "scope-a" },
    deadline: Date.now() + 5000, animationDeadline: Date.now() + 5000 };
  await page.execute({ ...input, command: "move", moveSequence: 1,
    point: { x: 900, y: 600 }, waitForArrival: false });
  page.advance(130);
  const actual = page.root.children[0].style.transform;
  const retainedCallback = [...page.frames.values()][0];
  page.emit("pagehide", { persisted: true });
  assert.equal(page.frames.size, 0);
  assert.equal(page.read(slot + ".current"), null);
  assert.deepEqual(plain(page.read(slot + ".pinned.timeline")), []);
  page.emit("pageshow", { persisted: true });
  retainedCallback?.();
  page.advance(500);
  assert.equal(page.root.children[0].style.transform, actual);
  assert.equal((await page.execute({ ...input, command: "feedback", phase: "click-confirmed" })).ok, false);
  assert.equal((await page.execute({ ...input, command: "move", moveSequence: 2,
    point: { x: 950, y: 650 } })).ok, false);
  // Page navigation does not end a Run's lease. Its next operation remains valid.
  assert.equal((await page.execute({ ...input, operationId: "new-operation", command: "active" })).ok, true);
  assert.equal(page.root.children[0].style.transform, actual);
});

test("a new browser session keeps cached document coordinates but cannot inherit or revive old scope history", async () => {
  const page = pageFixture(), deadline = Date.now() + 5000;
  await page.execute({ token: "a", operationId: "a-op", target: { browserSessionId: "scope-a" },
    command: "move", deadline, point: { x: 370, y: 210 }, moveSequence: 1 });
  await page.execute({ token: "a", command: "release", retain: true });
  assert.equal(page.read(slot + ".pinned.timeline.length"), 2);
  await page.execute({ token: "b", operationId: "b-op", target: { browserSessionId: "scope-b" },
    command: "active", deadline });
  assert.equal(page.root.children[0].style.transform, "translate3d(370px,210px,0)");
  assert.deepEqual(plain(page.read(slot + ".current.timeline")), []);
  for (const command of ["active", "move", "restore"]) {
    const result = await page.execute({ token: "a-late", operationId: "a-late-op",
      target: { browserSessionId: "scope-a" }, command, recover: true, deadline,
      point: { x: 900, y: 800 }, moveSequence: 1 });
    assert.equal(result.ok, false);
    assert.equal(page.read(slot + ".browserSessionId"), "scope-b");
    assert.equal(page.read(slot + ".current.token"), "b");
  }
  await page.execute({ token: "a", target: { browserSessionId: "scope-a" }, command: "release" });
  assert.equal(page.read(slot + ".browserSessionId"), "scope-b");
  assert.equal(page.read(slot + ".current.token"), "b");
});

test("a returned BFCache document preserves only its point after current-document scope isolation", async () => {
  const f = controllerFixture(), cached = f.pages.get(1);
  await f.controller.start({ browserSessionId: "new-session" });
  await f.controller.beforePointer({ ...context(), point: { x: 430, y: 260 }, moveSequence: 1 });
  await f.controller.releaseTab(context());
  cached.emit("pagehide", { persisted: true });
  f.documents.set(1, "doc-next");
  f.pages.set(1, pageFixture());
  f.chrome.tabs.onUpdated.emit(1, { status: "complete" });
  for (let n = 0; n < 20 && f.saved.at(-1)?.[0]?.documentId !== "doc-next"; n++)
    await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.saved.at(-1)[0].documentId, "doc-next");
  await f.controller.dispose();
  const positions = await f.controller.isolatePointers();
  assert.ok(positions.every(value => value.documentId === "doc-next"));
  const next = createVisualController(f.chrome);
  next.restoreStaticPointers(positions);
  await next.start({ browserSessionId: "scope-b" });
  f.documents.set(1, "doc-1");
  f.pages.set(1, cached);
  cached.emit("pageshow", { persisted: true });
  await next.beforeAction(context(1, { target: { ...context().target, browserSessionId: "scope-b" } }));
  assert.equal(cached.root.children[0].style.transform, "translate3d(430px,260px,0)");
  assert.equal(cached.read(slot + ".browserSessionId"), "scope-b");
  assert.deepEqual(plain(cached.read(slot + ".current.timeline")), []);
  await next.dispose();
});

test("retired renderer sessions stay bounded and never evict a still-live old scope", async () => {
  const page = pageFixture(), deadline = Date.now() + 5000;
  for (let n = 0; n < 270; n++) {
    const result = await page.execute({ token: "token-" + n, operationId: "op-" + n,
      target: { browserSessionId: "scope-" + n }, command: "active", deadline });
    assert.equal(result.ok, n <= 256);
  }
  assert.equal(page.read(slot + ".retiredSessions.size"), 256);
  assert.equal((await page.execute({ token: "late-a", operationId: "late-a",
    target: { browserSessionId: "scope-0" }, command: "active", deadline })).ok, false);
  assert.equal(page.read(slot + ".browserSessionId"), "scope-256");
});

for (const entry of ["beforeAction", "trackTab", "markDeliverable"]) {
  test(entry + " uses only a same-document static position on its first actual action", async () => {
    const f = controllerFixture();
    f.controller.restoreStaticPointers([{ tabId: 1, documentId: "doc-1",
      position: { x: 230, y: 185 }, runId: "old-run", target: { secret: "old-target" } }]);
    assert.deepEqual(f.calls, []);
    await f.controller.start({ browserSessionId: "new-session" });
    assert.deepEqual(f.calls, []);
    assert.deepEqual(await f.controller[entry](context()), { degraded: false });
    assert.equal(f.pages.get(1).root.children[0].style.transform, "translate3d(230px,185px,0)");
    await f.controller.dispose();
    const positions = await f.controller.isolatePointers();
    assert.deepEqual(positions, [{ tabId: 1, documentId: "doc-1", position: { x: 230, y: 185 } }]);
    assert.doesNotMatch(JSON.stringify(positions), /old-run|old-target|lease|operation|timeline/);
    const isolatedInput = f.calls.filter(([name, args]) => name === "execute" &&
      args.args[0].command === "isolate").at(-1)[1].args[0];
    assert.deepEqual(Object.keys(isolatedInput).sort(), ["command", "deadline", "expectedToken"]);
    assert.ok(!Object.hasOwn(isolatedInput, "runId") && !Object.hasOwn(isolatedInput, "target"));
  });
}

test("same-scope Worker marker position and timeline take priority over the static cross-scope cache", async () => {
  const f = controllerFixture();
  f.controller.restoreStaticPointers([{ tabId: 1, documentId: "doc-1", position: { x: 1, y: 2 } }]);
  await f.pages.get(1).execute({ token: "saved", operationId: "saved-operation", command: "move",
    deadline: Date.now() + 5000, point: { x: 440, y: 270 }, moveSequence: 1 });
  await f.pages.get(1).execute({ token: "saved", command: "release", retain: true });
  const timeline = plain(f.pages.get(1).read(slot + ".pinned.timeline"));
  const marker = { tabId: 1, browserSessionId: "new-session", documentId: "doc-1",
    target: context().target, leaseId: "saved-lease", runId: "saved-run", operationId: "saved-operation",
    position: { x: 440, y: 270 } };
  await f.controller.start({ browserSessionId: "new-session", markers: [marker] });
  assert.equal(f.pages.get(1).root.children[0].style.transform, "translate3d(440px,270px,0)");
  assert.deepEqual(plain(f.pages.get(1).read(slot + ".pinned.timeline")), timeline);
  await f.controller.beforeAction(context());
  assert.equal(f.pages.get(1).root.children[0].style.transform, "translate3d(440px,270px,0)");
  assert.deepEqual(plain(f.pages.get(1).read(slot + ".current.timeline")), timeline);
  await f.controller.dispose();
});

test("repeated scope switches without actions retain only checked plain coordinates", async () => {
  const f = controllerFixture();
  f.controller.restoreStaticPointers([
    { tabId: 1, documentId: "doc-1", position: { x: 210, y: 180 }, operationId: "must-not-survive" },
    { tabId: 2, documentId: "replaced", position: { x: 400, y: 400 } },
    { tabId: 3, documentId: "doc-3", position: { x: 100, y: 100 } },
    { tabId: 4, documentId: "missing", position: { x: 10, y: 10 } },
    { tabId: 5, documentId: "invalid", position: { x: Infinity, y: 2 } },
  ]);
  f.documents.delete(3);
  await f.controller.start({ browserSessionId: "new-session" });
  await f.controller.dispose();
  assert.deepEqual(await f.controller.isolatePointers(),
    [{ tabId: 1, documentId: "doc-1", position: { x: 210, y: 180 } }]);
  const next = controllerFixture();
  next.controller.restoreStaticPointers(await f.controller.isolatePointers());
  await next.controller.start({ browserSessionId: "next-session" });
  await next.controller.dispose();
  assert.deepEqual(await next.controller.isolatePointers(),
    [{ tabId: 1, documentId: "doc-1", position: { x: 210, y: 180 } }]);
});

test("a temporarily unavailable document cannot erase the last checked static coordinate", async () => {
  for (const next of ["action", "isolation"]) {
    const f = controllerFixture();
    f.controller.restoreStaticPointers([{ tabId: 1, documentId: "doc-1", position: { x: 280, y: 190 } }]);
    await f.controller.start({ browserSessionId: "new-session" });
    const getFrame = f.chrome.webNavigation.getFrame;
    let unavailable = true;
    f.chrome.webNavigation.getFrame = async args => unavailable ? null : await getFrame(args);
    await f.controller.trackTab(context());
    unavailable = false;
    if (next === "action") {
      await f.controller.beforeAction(context());
      assert.equal(f.pages.get(1).root.children[0].style.transform, "translate3d(280px,190px,0)");
    }
    await f.controller.dispose();
    assert.deepEqual(await f.controller.isolatePointers(),
      [{ tabId: 1, documentId: "doc-1", position: { x: 280, y: 190 } }]);
  }
});

test("navigation between pointer isolation and its native receipt discards the position", async () => {
  const f = controllerFixture();
  f.controller.restoreStaticPointers([{ tabId: 1, documentId: "doc-1", position: { x: 300, y: 200 } }]);
  await f.controller.start({ browserSessionId: "new-session" });
  await f.controller.beforeAction(context());
  await f.controller.dispose();
  const execute = f.chrome.scripting.executeScript;
  f.chrome.scripting.executeScript = async args => {
    const result = await execute(args);
    if (args.args[0].command === "isolate") f.documents.set(1, "new-native-document");
    return result;
  };
  assert.deepEqual(await f.controller.isolatePointers(), []);
});

test("an unconfirmed same-document isolate rejects the switch and retains an explicit cleanup retry", async () => {
  const f = controllerFixture();
  await f.controller.start({ browserSessionId: "new-session" });
  await f.controller.beforePointer({ ...context(), point: { x: 210, y: 175 }, moveSequence: 1 });
  await f.controller.dispose();
  const execute = f.chrome.scripting.executeScript;
  f.chrome.scripting.executeScript = async args => {
    if (args.args[0].command === "isolate") throw Error("native isolate unavailable");
    return await execute(args);
  };
  await assert.rejects(f.controller.isolatePointers(), error =>
    error.code === "EXTENSION_OFFLINE" && error.reason === "visual_isolation_unconfirmed");
  assert.equal(f.pages.get(1).read(slot + ".pinned.timeline.length"), 2);
  f.chrome.scripting.executeScript = execute;
  const getFrame = f.chrome.webNavigation.getFrame;
  f.chrome.webNavigation.getFrame = async () => null;
  await assert.rejects(f.controller.isolatePointers(), error =>
    error.code === "EXTENSION_OFFLINE" && error.reason === "visual_isolation_unconfirmed");
  f.chrome.webNavigation.getFrame = getFrame;
  assert.deepEqual(await f.controller.isolatePointers(),
    [{ tabId: 1, documentId: "doc-1", position: { x: 210, y: 175 } }]);
  assert.deepEqual(plain(f.pages.get(1).read(slot + ".pinned.timeline")), []);
});

test("every old marker is isolated even when the returned coordinate cache reaches its budget", async () => {
  const f = controllerFixture();
  for (let tabId = 1; tabId <= 257; tabId++) {
    f.documents.set(tabId, "doc-" + tabId);
    if (!f.pages.has(tabId)) f.pages.set(tabId, pageFixture());
  }
  await f.controller.start({ browserSessionId: "new-session" });
  for (let tabId = 1; tabId <= 257; tabId++) await f.controller.beforeAction(context(tabId));
  await f.controller.beforePointer({ ...context(257), point: { x: 190, y: 150 }, moveSequence: 1 });
  await f.controller.dispose();
  assert.equal(f.pages.get(257).read(slot + ".pinned.timeline.length"), 2);
  assert.equal((await f.controller.isolatePointers()).length, 256);
  assert.equal(f.calls.filter(([name, args]) => name === "execute" && args.args[0].command === "isolate").length, 257);
  assert.deepEqual(plain(f.pages.get(257).read(slot + ".pinned.timeline")), []);
});

test("a completed old-controller isolation is idempotent after the next scope is already drawing", async () => {
  const f = controllerFixture();
  await f.controller.start({ browserSessionId: "new-session" });
  await f.controller.beforePointer({ ...context(), point: { x: 200, y: 170 }, moveSequence: 1 });
  await f.controller.dispose();
  const saved = await f.controller.isolatePointers();
  const next = createVisualController(f.chrome);
  next.restoreStaticPointers(saved);
  await next.start({ browserSessionId: "scope-b" });
  const input = context(1, { leaseId: "b-lease", runId: "b-run", operationId: "b-operation",
    target: { ...context().target, browserSessionId: "scope-b" }, point: { x: 350, y: 290 }, moveSequence: 1 });
  await next.beforePointer(input);
  const before = f.calls.length;
  assert.deepEqual(await f.controller.isolatePointers(), saved);
  assert.equal(f.calls.length, before);
  assert.equal(f.pages.get(1).root.children[0].style.transform, "translate3d(350px,290px,0)");
  await next.releaseTab(input);
  const timeline = plain(f.pages.get(1).read(slot + ".pinned.timeline"));
  await f.controller.isolatePointers();
  assert.deepEqual(plain(f.pages.get(1).read(slot + ".pinned.timeline")), timeline);
  await next.dispose();
});

test("a timed-out old isolate cannot run late after an explicit retry and new scope", async () => {
  const f = controllerFixture();
  await f.controller.start({ browserSessionId: "new-session" });
  await f.controller.beforePointer({ ...context(), point: { x: 130, y: 140 }, moveSequence: 1 });
  await f.controller.dispose();
  const execute = f.chrome.scripting.executeScript, gate = Promise.withResolvers();
  let delayed;
  f.chrome.scripting.executeScript = args => {
    if (args.args[0].command === "isolate" && !delayed) { delayed = args; return gate.promise; }
    return execute(args);
  };
  await assert.rejects(f.controller.isolatePointers(), { code: "EXTENSION_OFFLINE" });
  await f.controller.isolatePointers();
  const next = createVisualController(f.chrome);
  await next.start({ browserSessionId: "scope-b" });
  const input = context(1, { leaseId: "b-lease", runId: "b-run", operationId: "b-operation",
    target: { ...context().target, browserSessionId: "scope-b" }, point: { x: 300, y: 240 }, moveSequence: 1 });
  await next.beforePointer(input);
  gate.resolve(await execute(delayed));
  await Promise.resolve();
  assert.equal(f.pages.get(1).root.children[0].style.transform, "translate3d(300px,240px,0)");
  assert.equal(f.pages.get(1).read(slot + ".current.operationId"), "b-operation");
  await next.dispose();
});

test("static positions never restore across a changed document or after a closed tab", async () => {
  const f = controllerFixture();
  f.controller.restoreStaticPointers([{ tabId: 1, documentId: "old-document", position: { x: 900, y: 700 } }]);
  await f.controller.start({ browserSessionId: "new-session" });
  await f.controller.beforeAction(context());
  assert.equal(f.pages.get(1).root.children[0].style.transform, "translate3d(32px,72px,0)");
  await f.controller.releaseTab(context());
  f.chrome.tabs.onRemoved.emit(1);
  f.documents.delete(1);
  await f.controller.dispose();
  assert.deepEqual(await f.controller.isolatePointers(), []);
});

test("static restoration is cold and scope isolation requires confirmed disposal", async () => {
  const f = controllerFixture();
  await assert.rejects(f.controller.isolatePointers(), { code: "INVALID_TARGET" });
  await f.controller.start({ browserSessionId: "new-session" });
  assert.throws(() => f.controller.restoreStaticPointers([]), { code: "INVALID_TARGET" });
  await f.controller.dispose();
});
