import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import vm from "node:vm";
import Ajv from "ajv";
import { browserResultContract } from "../dist/extension/result-contracts.js";
import { pageCommand } from "../browser-extension/page.js";
import { publicError } from "../browser-extension/errors.js";
import {
  createBrowserRouter,
  humanPointerPath,
  routeDefinitions,
} from "../browser-extension/router.js";
import {
  BrowserBinaryInbox,
  packBrowserValue,
  browserFrames,
  unpackBrowserValue,
} from "../browser-extension/transport.js";

function event() {
  const values = new Set();
  return {
    addListener: (fn) => values.add(fn),
    removeListener: (fn) => values.delete(fn),
    emit: (...args) => {
      for (const fn of [...values]) fn(...args);
    },
    get size() {
      return values.size;
    },
  };
}
const binding = {
  profile: "development",
  bootId: "boot",
  browserId: "browser",
  browserSessionId: "session",
  connectionId: "connection",
  generation: 1,
};
function fixture(t, config = {}) {
  const calls = [],
    attached = new Set(),
    emitted = [];
  const clickReceipts = new Map();
  let resolveReads = 0;
  const tabs = new Map([
    [
      1,
      {
        id: 1,
        windowId: 10,
        active: true,
        status: "complete",
        title: "One",
        url: "https://user:pass@example.com/path?secret=1#part",
        groupId: -1,
      },
    ],
    [
      2,
      {
        id: 2,
        windowId: 10,
        active: false,
        status: "complete",
        title: "Two",
        url: "https://example.com/two",
        groupId: -1,
      },
    ],
    [
      3,
      {
        id: 3,
        windowId: 20,
        active: false,
        status: "complete",
        title: "Three",
        url: "https://example.com/three",
        groupId: -1,
      },
    ],
  ]);
  const privateFixture = config.privateFixture === true;
  let privateAllowed = config.privateAllowed;
  const windowModes = new Map([[10, false], [20, true]]);
  if (privateFixture) for (const tab of tabs.values()) tab.incognito = windowModes.get(tab.windowId);
  const onUpdated = event(),
    onRemoved = event(),
    onCreated = event(),
    onActivated = event(),
    onCommitted = event(),
    onDOMContentLoaded = event(),
    onCompleted = event(),
    onHistoryStateUpdated = event(),
    onReferenceFragmentUpdated = event(),
    onEvent = event(),
    onDetach = event();
  let next = 4,
    attachGate,
    detachGate,
    documentSequence = 0;
  const chrome = {
    runtime: { id: "abcdefghijklmnopabcdefghijklmnop" },
    ...(privateFixture ? { extension: { isAllowedIncognitoAccess: async () => privateAllowed } } : {}),
    tabs: {
      onUpdated,
      onRemoved,
      onCreated,
      onActivated,
      async query(query) {
        calls.push(["tabs.query", query]);
        return [...tabs.values()]
          .filter(
            (v) =>
              (query.active === undefined || v.active === query.active) &&
              (query.windowId === undefined || v.windowId === query.windowId),
          )
          .map((v) => ({ ...v }));
      },
      async get(id) {
        calls.push(["tabs.get", id]);
        if (!tabs.has(id)) throw new Error("No such tab");
        return { ...tabs.get(id) };
      },
      async update(id, input) {
        calls.push(["tabs.update", id, input]);
        const tab = tabs.get(id);
        if (!tab) throw new Error("No such tab");
        Object.assign(tab, input);
        if (input.url) {
          const details = {
            tabId: id,
            frameId: 0,
            url: input.url,
            documentId: `doc-${++documentSequence}`,
          };
          onCommitted.emit(details);
          onCompleted.emit(details);
        }
        return { ...tab };
      },
      async create(input) {
        calls.push(["tabs.create", input]);
        const tab = {
          id: next++,
          windowId: input.windowId ?? 10,
          incognito: privateFixture ? windowModes.get(input.windowId ?? 10) : false,
          title: "New",
          groupId: -1,
          status: "complete",
          url: input.url ?? "chrome://newtab/",
          active: input.active,
        };
        tabs.set(tab.id, tab);
        onCreated.emit(tab);
        return { ...tab };
      },
      async remove(id) {
        calls.push(["tabs.remove", id]);
        if (config.removeHook)
          return config.removeHook({ id, tabs, attached, onDetach, onRemoved });
        tabs.delete(id);
        if (attached.delete(id)) onDetach.emit({ tabId: id }, "target_closed");
        onRemoved.emit(id);
      },
      async group(input) {
        calls.push(["tabs.group", input]);
        return 7;
      },
      async ungroup(ids) {
        calls.push(["tabs.ungroup", ids]);
      },
      async move(id, input) {
        calls.push(["tabs.move", id, input]);
        return { ...tabs.get(id), ...input };
      },
      async reload(id) {
        calls.push(["tabs.reload", id]);
        const details = {
          tabId: id,
          frameId: 0,
          url: tabs.get(id).url,
          documentId: `doc-${++documentSequence}`,
        };
        onCommitted.emit(details);
        onCompleted.emit(details);
      },
      async goBack(id) {
        calls.push(["tabs.goBack", id]);
      },
      async goForward(id) {
        calls.push(["tabs.goForward", id]);
      },
    },
    webNavigation: { onCommitted, onDOMContentLoaded, onCompleted, onHistoryStateUpdated, onReferenceFragmentUpdated },
    downloads: {
      onCreated: event(),
      onChanged: event(),
      onDeterminingFilename: event(),
      async search(query) {
        calls.push(["downloads.search", query]);
        return (config.nativeDownloads ?? []).filter(
          (item) => query.id === undefined || item.id === query.id,
        );
      },
    },
    debugger: {
      onEvent,
      onDetach,
      async getTargets() {
        return [...attached].map((tabId) => ({ tabId, attached: true }));
      },
      async attach(source, version) {
        calls.push(["debugger.attach", source, version]);
        if (attachGate) await attachGate.promise;
        attached.add(source.tabId);
      },
      async detach(source) {
        calls.push(["debugger.detach", source]);
        if (detachGate) await detachGate.promise;
        attached.delete(source.tabId);
        onDetach.emit(source, "target_closed");
      },
      async sendCommand(source, method, params) {
        calls.push(["debugger.sendCommand", source, method, params]);
        if (
          config.expectedNavigationUrl &&
          method === "Input.dispatchMouseEvent" &&
          params.type === "mouseReleased"
        ) {
          const details = {
            tabId: source.tabId,
            frameId: 0,
            url: config.expectedNavigationUrl,
            documentId: "input-navigated-document",
          };
          onCommitted.emit(details);
          onCompleted.emit(details);
        }
        if (method === "Page.getLayoutMetrics")
          return {
            cssVisualViewport: {
              pageX: 0,
              pageY: 0,
              clientWidth: 3840,
              clientHeight: 2160,
            },
          };
        if (method === "Page.captureScreenshot")
          return { data: config.screenshotData ?? Buffer.from([3, 7, 9]).toString("base64") };
        return { nativeMethod: method };
      },
    },
    scripting: {
      async executeScript(input) {
        calls.push(["scripting.executeScript", input]);
        if (input.func?.name === "manageLocalDownloadClick")
          return [{ frameId: 0, result: true }];
        const payload = input.args?.[0];
        if (payload?.command === "focus")
          return [{ frameId: 0, result: { ok: true, value: { ref: "focused-ref", documentToken: "fixture-document" } } }];
        if (payload?.command === "assertFocus")
          return [{ frameId: 0, result: { ok: true, value: true } }];
        if (payload?.command === "pointerEnvironment")
          return [{ frameId: 0, result: { ok: true, value: {
            visibility: tabs.get(input.target.tabId)?.active ? "visible" : "hidden", focused: true,
          } } }];
        if (
          config.expectationMatched !== undefined ||
          config.expectedNavigationUrl
        ) {
          const value =
            payload?.command === "resolve"
              ? (() => {
                  if (config.targetAppearsLater && resolveReads++ === 0)
                    return null;
                  const x = config.movingTarget
                    ? [65, 95, 95][Math.min(resolveReads++, 2)]
                    : 65;
                  return {
                    point: { x, y: 80 },
                    rect: { x: x - 20, y: 65, width: 40, height: 30 },
                    documentToken: "fixture-document",
                  };
                })()
              : payload?.command === "waitProbe"
                ? {
                    matched:
                      config.expectationMatched &&
                      calls.some(
                        (entry) =>
                          entry[0] === "debugger.sendCommand" &&
                          entry[2] === "Input.dispatchMouseEvent" &&
                          entry[3].type === "mouseReleased",
                      ),
                    documentToken: "fixture-document",
                    readyState: "complete",
                  }
                : payload?.command === "snapshot"
                  ? { url: "https://example.com/fixture", title: "Fixture", root: { role: "generic" } }
                  : undefined;
          if (value !== undefined)
            return [{ frameId: 0, result: { ok: true, value } }];
        }
        if (payload?.command === "inputReceipt") {
          if (payload.action === "arm") {
            clickReceipts.set(payload.token, {
              tabId: input.target.tabId,
              before: calls.filter(
                (entry) =>
                  entry[0] === "debugger.sendCommand" &&
                  entry[1].tabId === input.target.tabId &&
                  entry[2] === "Input.dispatchMouseEvent" &&
                  entry[3].type === "mouseReleased",
              ).length,
            });
          }
          const receipt = clickReceipts.get(payload.token);
          const count =
            calls.filter(
              (entry) =>
                entry[0] === "debugger.sendCommand" &&
                entry[1].tabId === receipt?.tabId &&
                entry[2] === "Input.dispatchMouseEvent" &&
                entry[3].type === "mouseReleased",
            ).length - (receipt?.before ?? 0);
          if (payload.action === "drop") clickReceipts.delete(payload.token);
          return [{
            frameId: 0,
            result: {
              ok: true,
              value:
                payload.action === "arm"
                  ? { armed: true, documentToken: "fixture-document" }
                  : { observed: config.missingClickReceipt ? 0 : count },
            },
          }];
        }
        return [
          {
            frameId: 0,
            result: {
              ok: true,
              value:
                input.args[0].command === "all"
                  ? [{ kind: "ref", ref: "actual-ref", pageVersion: 1 }]
                  : input.args[0].command === "count"
                    ? 3
                    : input.args[0].command === "devicePixelRatio"
                      ? Object.hasOwn(config, "devicePixelRatio")
                        ? config.devicePixelRatio
                        : 1
                      : null,
            },
          },
        ];
      },
    },
    history: {
      async search(input) {
        calls.push(["history.search", input]);
        return [
          { url: "https://example.com/one", title: "One", lastVisitTime: 20 },
          { url: "https://example.com/two", title: "Two", lastVisitTime: 10 },
        ];
      },
    },
    windows: {
      async getAll(input) {
        calls.push(["windows.getAll", input]);
        return privateFixture ? [...windowModes.entries()].map(([id, incognito]) => ({ id, incognito, type: "normal", focused: id === 20, state: "normal", ...(input.populate ? { tabs: [...tabs.values()].filter(t => t.windowId === id) } : {}) })) : [
          { id: 10, incognito: false, type: "normal", focused: true, state: "normal", tabs: [...tabs.values()] },
        ];
      },
    },
    bookmarks: {
      async create(input) {
        calls.push(["bookmarks.create", input]);
        return { id: "bookmark", ...input };
      },
    },
  };
  if (privateFixture) {
    chrome.windows.get = async id => {
      if (!windowModes.has(id)) throw Error("No such window");
      return { id, incognito: windowModes.get(id), type: "normal", focused: id === 20, state: "normal",
        tabs: [...tabs.values()].filter(tab => tab.windowId === id) };
    };
    chrome.windows.getCurrent = async () => chrome.windows.get(20);
    chrome.windows.create = async input => {
      calls.push(["windows.create", input]);
      const id = Math.max(...windowModes.keys()) + 1;
      windowModes.set(id, input.incognito === true);
      const tab = await chrome.tabs.create({ windowId: id, url: input.url, active: true });
      return { id, incognito: input.incognito === true, focused: true, state: "normal", tabs: [tab] };
    };
  }
  const router = createBrowserRouter(chrome, {
    emit: (value) => emitted.push(value),
    ...(config.clock ? { clock: config.clock } : {}),
    ...(config.persistOwned ? { persistOwned: config.persistOwned } : {}),
    ...(config.visual ? { visual: config.visual } : {}),
  });
  t.after(async () => {
    attachGate?.resolve();
    detachGate?.resolve();
    await router.dispose().catch(() => {});
  });
  const target = (id = "1") => ({
    ...binding,
    ...(id === null ? {} : { tabId: id, pageVersion: router.version(id) }),
  });
  const open = (leaseId, id = "1", runId = leaseId) =>
    router.openLease({ ...binding, leaseId, runId, target: target(id) });
  const call = (
    method,
    args = {},
    {
      leaseId = "lease",
      id = "1",
      runId = leaseId,
      signal,
      budgetMs = 1000,
    } = {},
  ) =>
    router.dispatch(
      {
        ...binding,
        actionId: crypto.randomUUID(),
        operationId: crypto.randomUUID(),
        runId,
        leaseId,
        method,
        target: target(id),
        args: { ...(args.locator ? {} : { target: target(id) }), ...args },
        budgetMs,
      },
      signal,
    );
  return {
    router,
    chrome,
    calls,
    attached,
    emitted,
    target,
    open,
    call,
    setPrivateAllowed: value => { privateAllowed = value; },
    setAttachGate: (value) => {
      attachGate = value;
    },
    setDetachGate: (value) => {
      detachGate = value;
    },
  };
}

test("bound wakeups release delayed worker timers without skipping deadlines or cancellation", async (t) => {
  const f = fixture(t);
  const nativeSetTimeout = globalThis.setTimeout;
  let intercepted = 0;
  globalThis.setTimeout = (callback, milliseconds, ...args) => {
    if (milliseconds === 37) {
      intercepted++;
      return nativeSetTimeout(callback, 10000, ...args);
    }
    return nativeSetTimeout(callback, milliseconds, ...args);
  };
  try {
    const earlyController = new AbortController(),
      earlyReason = new Error("finish the early-wakeup observation");
    let earlyFinished = false;
    const earlyWait = f.router
      .delay(
        {
          started: performance.now(),
          budgetMs: 10000,
          signal: earlyController.signal,
        },
        5000,
      )
      .then(() => {
        earlyFinished = true;
      });
    f.router.wake();
    await Promise.resolve();
    assert.equal(
      earlyFinished,
      false,
      "an early heartbeat must not shorten a wait",
    );
    earlyController.abort(earlyReason);
    await assert.rejects(earlyWait, (error) => error === earlyReason);

    const controller = new AbortController();
    let finished = false;
    const wait = f.router
      .delay(
        {
          started: performance.now(),
          budgetMs: 1000,
          signal: controller.signal,
        },
        37,
      )
      .then(() => {
        finished = true;
      });
    await delay(65);
    assert.equal(
      finished,
      false,
      "the simulated worker timer must remain paused",
    );
    f.router.wake();
    await wait;
    assert.equal(finished, true);
    assert.equal(intercepted, 1);

    const cancelled = new AbortController(),
      reason = new Error("cancel the actual wait"),
      pending = f.router.delay(
        {
          started: performance.now(),
          budgetMs: 1000,
          signal: cancelled.signal,
        },
        37,
      );
    cancelled.abort(reason);
    await assert.rejects(pending, (error) => error === reason);
    f.router.wake();
  } finally {
    globalThis.setTimeout = nativeSetTimeout;
  }
});

test("bound wakeups also notify the visual deadline controller", async (t) => {
  let wakes = 0;
  const f = fixture(t, { visual: { wake: () => wakes++ } });
  f.router.wake();
  assert.equal(wakes, 1);
});

test("native visual hooks receive the current run/target, precede pointer input and hold lease cleanup until their actual release", async (t) => {
  const events = [],
    gate = Promise.withResolvers();
  t.after(() => gate.resolve());
  const visual = {
    async start(value) {
      events.push(["start", value]);
    },
    async beforeAction(value) {
      events.push(["beforeAction", value]);
      return { degraded: false };
    },
    async beforePointer(value) {
      events.push(["beforePointer", value]);
      return { degraded: false };
    },
    async markDeliverable(value) {
      events.push(["deliverable", value]);
      return { degraded: false };
    },
    async nameSession(value) {
      events.push(["name", value]);
      return { degraded: false };
    },
    async releaseTab(value) {
      events.push(["release", value]);
      await gate.promise;
      return { degraded: false };
    },
    async dispose() {
      events.push(["dispose"]);
    },
  };
  const f = fixture(t, { visual });
  f.router.start();
  f.router.bind(binding);
  f.open("lease");
  await f.router.startVisual("session", []);
  const native = f.chrome.debugger.sendCommand;
  f.chrome.debugger.sendCommand = async (...args) => {
    events.push(["native", args[1]]);
    return native(...args);
  };
  await f.call("cua.click", { x: 10, y: 20 });
  // Native pointer paths may contain multiple intermediate steps. The last
  // visual event, rather than the first, reaches the actual requested point.
  const pointerSteps = events.filter((entry) => entry[0] === "beforePointer");
  const pointer = pointerSteps.at(-1)[1];
  assert.equal(pointer.runId, "lease");
  assert.equal(pointer.leaseId, "lease");
  assert.equal(pointer.target.tabId, "1");
  assert.equal(pointer.target.pageVersion, 1);
  assert.deepEqual(pointer.point, { x: 10, y: 20 });
  assert.equal(pointerSteps[0][1].wait, false);
  assert.equal(pointerSteps[0][1].visualPrepared, true);
  assert.ok(
    events.findIndex((entry) => entry[0] === "beforePointer") <
      events.findIndex(
        (entry) =>
          entry[0] === "native" && entry[1] === "Input.dispatchMouseEvent",
      ),
  );
  await f.call("browsers.nameSession", { name: "Native task" }, { id: null });
  await f.call("tab.markDeliverable");
  assert.equal(
    events.find((entry) => entry[0] === "deliverable")[1].target
      .browserSessionId,
    "session",
  );
  let closed = false;
  const closing = f.router.endLease("lease").then(() => (closed = true));
  await delay(2);
  assert.equal(closed, false);
  assert.throws(() => f.open("another"), { code: "TAB_ALREADY_CLAIMED" });
  const release = events.find((entry) => entry[0] === "release")[1];
  assert.equal(release.signal, undefined);
  assert.equal(release.result, false);
  gate.resolve();
  await closing;
  assert.equal(closed, true);
});

test("a failed decorative hook cannot replay or suppress a native action, while an unapplied explicit deliverable is an error", async (t) => {
  const visual = {
    async beforeAction() {
      throw Error("unavailable");
    },
    async beforePointer() {
      throw Error("unavailable");
    },
    async markDeliverable() {
      return { degraded: true };
    },
    async releaseTab() {
      return { degraded: false };
    },
    async dispose() {},
  };
  const f = fixture(t, { visual });
  f.router.start();
  f.router.bind(binding);
  f.open("lease");
  await f.call("cua.click", { x: 10, y: 20 });
  assert.equal(
    f.calls.filter(
      (entry) =>
        entry[0] === "debugger.sendCommand" &&
        entry[2] === "Input.dispatchMouseEvent" &&
        entry[3].type === "mousePressed",
    ).length,
    1,
  );
  assert.ok(f.emitted.some((entry) => entry.event === "visual_degraded"));
  await assert.rejects(f.call("tab.markDeliverable"), {
    code: "CAPABILITY_NOT_ALLOWED",
  });
});

test("dev logs enable the actual Runtime domain, normalize Chrome warning and filter since by native emission timestamp", async (t) => {
  const f = fixture(t);
  f.router.start();
  f.router.bind(binding);
  f.open("lease");
  await f.call("dev.logs");
  assert.ok(
    f.calls.some(
      (value) =>
        value[0] === "debugger.sendCommand" && value[2] === "Runtime.enable",
    ),
  );
  f.chrome.debugger.onEvent.emit({ tabId: 1 }, "Runtime.consoleAPICalled", {
    type: "warning",
    timestamp: 1000,
    args: [{ value: "old warning" }],
  });
  f.chrome.debugger.onEvent.emit({ tabId: 1 }, "Runtime.consoleAPICalled", {
    type: "warning",
    timestamp: 2000,
    args: [{ value: "new warning" }],
  });
  const logs = await f.call("dev.logs", {
    options: { levels: ["warn"], since: 1500 },
  });
  assert.deepEqual(logs, [
    {
      level: "warn",
      message: "new warning",
      timestamp: new Date(2000).toISOString(),
    },
  ]);
  assert.equal(
    (
      await f.call("dev.logs", {
        options: { levels: ["warning"], since: 1500 },
      })
    ).length,
    1,
  );
});

test("router construction is cold; complete native snapshots strip discovery secrets and native IDs stay configuration-local", async (t) => {
  const f = fixture(t);
  assert.equal(f.chrome.tabs.onUpdated.size, 0);
  assert.deepEqual(f.calls, []);
  f.router.start();
  f.router.bind(binding);
  f.open("lease", null);
  const snapshot = await f.router.snapshot();
  assert.equal(snapshot.length, 3);
  assert.equal(snapshot[0].url, "https://example.com/path");
  const created = await f.call(
    "tabs.new",
    { url: "https://example.com/new", options: { active: false } },
    { id: null },
  );
  assert.equal(created.id, "4");
  assert.equal(created.target.browserSessionId, "session");
  assert.deepEqual(f.calls.find((v) => v[0] === "tabs.create")[1], {
    url: "https://example.com/new",
    active: false,
    windowId: 10,
  });
  await assert.rejects(
    f.router.dispatch({
      ...binding,
      target: { ...f.target(), generation: 2 },
      leaseId: "lease",
      runId: "lease",
      method: "tabs.list",
      args: {},
      budgetMs: 100,
    }),
    { code: "STALE_REF" },
  );
});

test("run locks reject conflicting management changes before any group mutation and preserve prior reservations", async (t) => {
  const f = fixture(t);
  f.router.start();
  f.router.bind(binding);
  f.open("one", "1");
  f.open("two", "2");
  assert.throws(() => f.open("third", "1"), { code: "TAB_ALREADY_CLAIMED" });
  await assert.rejects(
    f.call(
      "management.tabs.group",
      { options: { tabIds: ["2", "1"] } },
      { leaseId: "two", id: null },
    ),
    { code: "TAB_ALREADY_CLAIMED" },
  );
  assert.equal(
    f.calls.some((v) => v[0] === "tabs.group"),
    false,
  );
  assert.throws(() => f.open("third", "2"), { code: "TAB_ALREADY_CLAIMED" });
  await f.router.endLease("one");
  await assert.rejects(
    f.call(
      "management.tabs.group",
      { options: { tabIds: ["2", "3"] } },
      { leaseId: "two", id: null },
    ),
    { code: "INVALID_TARGET" },
  );
  const group = await f.call(
    "management.tabs.group",
    { options: { tabIds: ["1", "2"] } },
    { leaseId: "two", id: null },
  );
  assert.deepEqual(group, { groupId: "7" });
  assert.deepEqual(
    f.calls.find((v) => v[0] === "tabs.group")[1].tabIds,
    [1, 2],
  );
});

test("management audit captures original metadata, exact changed IDs and failed or unknown native outcomes without retaining credentials", async (t) => {
  const f = fixture(t);
  f.router.start();
  f.router.bind(binding);
  f.open("lease");
  await f.chrome.tabs.update(1, {
    pinned: false,
    index: 2,
    mutedInfo: { muted: true },
  });
  const changed = await f.call("management.tabs.update", {
    id: "1",
    options: { pinned: true },
  });
  assert.equal(changed.pinned, true);
  assert.equal(changed.index, 2);
  assert.equal(changed.muted, true);
  let audit = await f.call("management.getAuditTrail", {}, { id: null });
  const entry = audit.changes[0];
  assert.deepEqual(entry.changedIds, ["1"]);
  assert.equal(entry.outcome, "confirmed");
  assert.equal(entry.before.tabs[0].pinned, false);
  assert.equal(entry.before.tabs[0].index, 2);
  assert.equal(entry.before.tabs[0].muted, true);
  assert.equal(entry.before.tabs[0].url, "https://example.com/path");
  const update = f.chrome.tabs.update;
  f.chrome.tabs.update = async (id, value) => {
    const result = await update(id, value);
    if (value.pinned !== undefined) throw Error("untrusted-native-error-input");
    return result;
  };
  await assert.rejects(
    f.call("management.tabs.update", { id: "1", options: { pinned: false } }),
    /untrusted-native-error-input/,
  );
  await assert.rejects(
    f.call("management.tabs.move", { id: "99", options: { index: 0 } }),
    /No such tab/,
  );
  audit = await f.call("management.getAuditTrail", {}, { id: null });
  assert.deepEqual(
    audit.changes.map((value) => value.outcome),
    ["failed", "unknown", "confirmed"],
  );
  assert.deepEqual(audit.changes[0].changedIds, []);
  assert.deepEqual(audit.changes[1].changedIds, []);
  assert.equal(audit.changes[1].before.tabs[0].pinned, true);
  for (const secret of [
    "user:pass",
    "secret=1",
    "#part",
    "untrusted-native-error-input",
  ])
    assert.equal(JSON.stringify(audit).includes(secret), false);
  for (const url of [
    "https://user:pass@example.com/bookmark?secret=1#part",
    "data:text/html,private-body",
    "file:///private/local-file",
  ]) {
    f.chrome.bookmarks.get = async () => [
      {
        id: "owned",
        parentId: "folder",
        index: 1,
        title: "Original bookmark",
        url,
      },
    ];
    f.chrome.bookmarks.remove = async () => {};
    await f.call("management.bookmarks.remove", { id: "owned" }, { id: null });
    const removed = await f.call(
      "management.getAuditTrail",
      { options: { limit: 1 } },
      { id: null },
    );
    assert.equal(removed.changes[0].outcome, "confirmed");
    assert.deepEqual(removed.changes[0].changedIds, ["owned"]);
    assert.equal(
      removed.changes[0].before.bookmarks[0].url,
      url.startsWith("https:") ? "https://example.com/bookmark" : undefined,
    );
  }
});

test("management audit redacted tab snapshots satisfy their result schema without weakening raw tab results", async (t) => {
  const f = fixture(t);
  f.router.start();
  f.router.bind(binding);
  f.open("lease", null);
  const ajv = new Ajv({ strict: true });
  const auditValid = ajv.compile(browserResultContract("management.getAuditTrail").outputSchema);
  const tabValid = ajv.compile(browserResultContract("management.tabs.get").outputSchema);
  const listValid = ajv.compile(browserResultContract("tabs.list").outputSchema);
  const rawTab = await f.chrome.tabs.get(1);
  let snapshotUrl;
  f.chrome.windows.get = async () => ({ id: 10, width: 800, height: 600, tabs: [{ ...rawTab, url: snapshotUrl }] });
  f.chrome.windows.update = async (id, options) => ({ id, ...options });
  for (const url of [
    "https://user:pass@example.com/path?secret=1#part",
    "data:text/html,private-body",
    "blob:https://example.com/private-id",
    "file:///private/local-file",
    undefined,
    "",
    "not a URL",
  ]) {
    snapshotUrl = url;
    await f.call("management.windows.update", { id: "10", options: { width: 840 } }, { id: null });
    const audit = await f.call("management.getAuditTrail", { options: { limit: 1 } }, { id: null });
    assert.ok(auditValid(audit), JSON.stringify(auditValid.errors));
    const tab = audit.changes[0].before.tabs[0];
    assert.equal(Object.hasOwn(tab, "url"), url?.startsWith("https:") === true);
    if (Object.hasOwn(tab, "url")) assert.equal(tab.url, "https://example.com/path");
    for (const secret of ["user:pass", "secret=1", "#part", "private-body", "private-id", "local-file"])
      assert.equal(JSON.stringify(audit).includes(secret), false);
    const missingIdentity = structuredClone(audit);
    delete missingIdentity.changes[0].before.tabs[0].tabId;
    assert.equal(auditValid(missingIdentity), false);
    const invalidUrl = structuredClone(audit);
    invalidUrl.changes[0].before.tabs[0].url = 42;
    assert.equal(auditValid(invalidUrl), false);
    const undeclaredField = structuredClone(audit);
    undeclaredField.changes[0].before.tabs[0].rawUrl = "private";
    assert.equal(auditValid(undeclaredField), false);
  }
  const tab = await f.call("management.tabs.get", { id: "1" }, { id: null });
  assert.ok(tabValid(tab));
  delete tab.url;
  assert.equal(tabValid(tab), false);
  assert.equal(listValid([{ id: "1" }]), false);
});

test("pending management effects stay unknown until their native result arrives, while cancellation during observation cannot dispatch a late mutation", async (t) => {
  const f = fixture(t);
  f.router.start();
  f.router.bind(binding);
  f.open("lease");
  f.open("observer", null);
  const entered = Promise.withResolvers(),
    finish = Promise.withResolvers(),
    observed = Promise.withResolvers(),
    resume = Promise.withResolvers();
  const update = f.chrome.tabs.update,
    get = f.chrome.tabs.get;
  let mutations = 0;
  f.chrome.tabs.update = async (id, value) => {
    if (value.pinned !== undefined) {
      mutations++;
      entered.resolve();
      await finish.promise;
    }
    return update(id, value);
  };
  const stop = new AbortController();
  const pending = f.call(
    "management.tabs.update",
    { id: "1", options: { pinned: true } },
    { signal: stop.signal },
  );
  const rejected = assert.rejects(pending, { name: "AbortError" });
  try {
    await entered.promise;
    const first = await f.call(
      "management.getAuditTrail",
      {},
      { leaseId: "observer", id: null },
    );
    assert.equal(first.changes.length, 1);
    assert.equal(first.changes[0].outcome, "unknown");
    const entryId = first.changes[0].id;
    stop.abort();
    finish.resolve();
    await rejected;
    const settled = await f.call(
      "management.getAuditTrail",
      {},
      { leaseId: "observer", id: null },
    );
    assert.equal(settled.changes.length, 1);
    assert.equal(settled.changes[0].id, entryId);
    assert.equal(settled.changes[0].outcome, "confirmed");
    assert.equal((await get(1)).pinned, true);
    f.chrome.tabs.get = async (id) => {
      observed.resolve();
      await resume.promise;
      return get(id);
    };
    const stopBefore = new AbortController();
    const blocked = f.call(
      "management.tabs.update",
      { id: "1", options: { pinned: false } },
      { signal: stopBefore.signal },
    );
    const cancelled = assert.rejects(blocked, { name: "AbortError" });
    await observed.promise;
    stopBefore.abort();
    resume.resolve();
    await cancelled;
    assert.equal(mutations, 1);
    const after = await f.call(
      "management.getAuditTrail",
      {},
      { leaseId: "observer", id: null },
    );
    assert.equal(after.changes[0].outcome, "failed");
    assert.deepEqual(after.changes[0].changedIds, []);
    await assert.rejects(
      f.router.dispatch(
        {
          ...binding,
          actionId: "observer-rejected",
          operationId: "op-observer-rejected",
          runId: "lease",
          leaseId: "lease",
          method: "management.tabs.update",
          target: f.target(null),
          args: { id: "1", options: { pinned: false } },
          budgetMs: 1000,
        },
        undefined,
        () => {
          throw Error("The dispatch observer rejected the call.");
        },
      ),
      /dispatch observer rejected/,
    );
    assert.equal(mutations, 1);
    const rejectedBeforeNative = await f.call(
      "management.getAuditTrail",
      {},
      { leaseId: "observer", id: null },
    );
    assert.equal(rejectedBeforeNative.changes[0].outcome, "failed");
    f.chrome.tabs.get = async (id) => {
      await delay(25);
      return get(id);
    };
    await assert.rejects(
      f.call(
        "management.tabs.update",
        { id: "1", options: { pinned: false } },
        { budgetMs: 5 },
      ),
      { code: "TIMEOUT" },
    );
    assert.equal(mutations, 1);
    const expiredBeforeNative = await f.call(
      "management.getAuditTrail",
      {},
      { leaseId: "observer", id: null },
    );
    assert.equal(expiredBeforeNative.changes[0].outcome, "failed");
  } finally {
    finish.resolve();
    resume.resolve();
    await rejected;
  }
});

test("management audit pages stay stable across new changes and report retention gaps on reads without another mutation", async (t) => {
  let clock = 1000000000;
  const f = fixture(t, { clock: () => clock });
  f.router.start();
  f.router.bind(binding);
  f.open("lease", null);
  for (let i = 0; i < 1005; i++)
    await f.call(
      "management.bookmarks.create",
      { options: { title: "Bounded audit" } },
      { id: null },
    );
  const first = await f.call(
    "management.getAuditTrail",
    { options: { limit: 2 } },
    { id: null },
  );
  assert.equal(first.truncated, true);
  assert.deepEqual(
    first.changes.map((value) => value.id),
    ["change_1005", "change_1004"],
  );
  await f.call(
    "management.bookmarks.create",
    { options: { title: "After first page" } },
    { id: null },
  );
  const next = await f.call(
    "management.getAuditTrail",
    { options: { limit: 2, cursor: first.nextCursor } },
    { id: null },
  );
  assert.deepEqual(
    next.changes.map((value) => value.id),
    ["change_1003", "change_1002"],
  );
  for (const cursor of ["", "-1", "1e2", "01", " ", "9007199254740992", 1])
    await assert.rejects(
      f.call("management.getAuditTrail", { options: { cursor } }, { id: null }),
      { code: "INVALID_ARGUMENT" },
    );
  const reopened = fixture(t, { clock: () => clock });
  reopened.router.start();
  reopened.router.bind(binding);
  reopened.open("other", null);
  await reopened.call(
    "management.bookmarks.create",
    { options: { title: "Another native history" } },
    { leaseId: "other", id: null },
  );
  await assert.rejects(
    reopened.call(
      "management.getAuditTrail",
      { options: { cursor: first.nextCursor } },
      { leaseId: "other", id: null },
    ),
    { code: "STALE_REF" },
  );
  clock += 7 * 86400000 + 1;
  const expired = await f.call("management.getAuditTrail", {}, { id: null });
  assert.deepEqual(expired.changes, []);
  assert.equal(expired.truncated, true);
  assert.equal(expired.nextCursor, undefined);
});

test("management snapshots honor the existing byte retention budget and refuse an oversized before state before changing the browser", async (t) => {
  const f = fixture(t);
  f.router.start();
  f.router.bind(binding);
  f.open("lease");
  const get = f.chrome.tabs.get;
  let title = "T".repeat(128 * 1024);
  f.chrome.tabs.get = async (id) => ({ ...(await get(id)), title });
  for (let i = 0; i < 90; i++)
    await f.call("management.tabs.update", {
      id: "1",
      options: { pinned: !!(i % 2) },
    });
  const audit = await f.call("management.getAuditTrail", {}, { id: null });
  assert.equal(audit.truncated, true);
  assert.ok(audit.changes.length > 0 && audit.changes.length < 90);
  assert.ok(
    Buffer.byteLength(JSON.stringify(audit.changes)) <= 10 * 1024 * 1024,
  );
  const before = f.calls.filter(
    (value) => value[0] === "tabs.update" && value[2].pinned !== undefined,
  ).length;
  title = "T".repeat(11 * 1024 * 1024);
  await assert.rejects(
    f.call("management.tabs.update", { id: "1", options: { pinned: true } }),
    { code: "OUTPUT_TOO_LARGE" },
  );
  assert.equal(
    f.calls.filter(
      (value) => value[0] === "tabs.update" && value[2].pinned !== undefined,
    ).length,
    before,
  );
  const refused = await f.call(
    "management.getAuditTrail",
    { options: { limit: 1 } },
    { id: null },
  );
  assert.equal(refused.changes[0].outcome, "failed");
  assert.deepEqual(refused.changes[0].before, {});
});

test("an attached native control stays owned until actual detach confirms cleanup; late attach cannot reopen a stopped lease", async (t) => {
  const f = fixture(t);
  f.router.start();
  f.router.bind(binding);
  f.open("lease");
  const result = await f.call("cdp.send", {
    method: "Network.getCookies",
    params: {},
  });
  assert.equal(result.nativeMethod, "Network.getCookies");
  assert.equal(f.calls.filter((v) => v[0] === "debugger.attach").length, 1);
  const gate = Promise.withResolvers();
  f.setDetachGate(gate);
  let closed = false;
  const closing = f.router.endLease("lease").then((v) => {
    closed = true;
    return v;
  });
  await delay(5);
  assert.equal(closed, false);
  assert.throws(() => f.open("other"), { code: "TAB_ALREADY_CLAIMED" });
  gate.resolve();
  assert.equal((await closing).closed, true);
  assert.equal(f.attached.size, 0);
  assert.throws(() => f.open("lease"), { code: "INVALID_TARGET" });
  f.open("late");
  const attach = Promise.withResolvers();
  f.setAttachGate(attach);
  f.setDetachGate(undefined);
  const pending = f.call(
    "cdp.send",
    { method: "Runtime.enable" },
    { leaseId: "late" },
  );
  await delay(0);
  const stop = f.router.endLease("late");
  attach.resolve();
  // Native attach was already dispatched when cancellation arrived. The
  // control effect is unknown until detach, even though Runtime.enable itself
  // must never be dispatched after the lease has stopped.
  await assert.rejects(pending, { code: "UNKNOWN_RESULT" });
  assert.equal((await stop).closed, true);
  assert.equal(f.attached.size, 0);
  assert.equal(
    f.calls.filter(
      (v) => v[0] === "debugger.sendCommand" && v[2] === "Runtime.enable",
    ).length,
    0,
  );
});

test("a held native dialog command can be cancelled and releases the real debugger before its old callback settles", async (t) => {
  const f = fixture(t);
  f.router.start();
  f.router.bind(binding);
  f.open("lease");
  const entered = Promise.withResolvers(),
    native = Promise.withResolvers(),
    original = f.chrome.debugger.sendCommand;
  let pageEnabled = false;
  f.chrome.debugger.sendCommand = async (source, method, params) => {
    if (method === "Page.enable") pageEnabled = true;
    if (method === "Runtime.evaluate") {
      entered.resolve();
      return native.promise;
    }
    return original(source, method, params);
  };
  const stop = new AbortController(),
    request = f.call(
      "tab.evaluate",
      { expression: "() => prompt('Test native dialog')" },
      { signal: stop.signal },
    );
  const rejected = assert.rejects(request, (cause) => cause.message === "cancel native dialog");
  try {
    await Promise.race([
      entered.promise,
      delay(1000).then(() => { throw Error("The native dialog command did not start."); }),
    ]);
    assert.equal(pageEnabled, true, "Page events must be enabled before a page can create a dialog");
    stop.abort(Error("cancel native dialog"));
    const close = f.router.endLease("lease");
    const receipt = await Promise.race([
      close,
      delay(600).then(() => { throw Error("Cancellation waited for a native command held by the dialog."); }),
    ]);
    assert.equal(receipt.closed, true);
    assert.equal(f.attached.size, 0, "the native debugger must have detached");
    await rejected;
  } finally {
    native.resolve({ result: { value: null } });
    await rejected.catch(() => {});
  }
});

test("native Page dialog is observed and dismissed during run cleanup before debugger detach", async (t) => {
  const f = fixture(t);
  f.router.start();
  f.router.bind(binding);
  f.open("lease");
  const entered = Promise.withResolvers(),
    native = Promise.withResolvers(),
    send = f.chrome.debugger.sendCommand,
    detach = f.chrome.debugger.detach;
  let pageEnabled = false,
    dialogOpen = false,
    dismisses = 0;
  f.chrome.debugger.sendCommand = async (source, method, params) => {
    if (method === "Page.enable") pageEnabled = true;
    if (method === "Runtime.evaluate") {
      assert.equal(pageEnabled, true);
      dialogOpen = true;
      f.chrome.debugger.onEvent.emit(source, "Page.javascriptDialogOpening", {
        type: "prompt",
        message: "Test native dialog",
      });
      entered.resolve();
      return native.promise;
    }
    if (method === "Page.handleJavaScriptDialog") {
      assert.equal(params.accept, false, "run cancellation must not accept a pending prompt");
      dismisses++;
      dialogOpen = false;
      f.chrome.debugger.onEvent.emit(source, "Page.javascriptDialogClosed", {});
      native.resolve({ result: { value: null } });
      return {};
    }
    return send(source, method, params);
  };
  f.chrome.debugger.detach = async (source) => {
    assert.equal(dialogOpen, false, "the native dialog must be dismissed before detach");
    return detach(source);
  };
  const stop = new AbortController(),
    pending = f.call(
      "tab.evaluate",
      { expression: "() => prompt('Test native dialog')" },
      { signal: stop.signal },
    ),
    rejected = assert.rejects(pending, (cause) => cause.message === "cancel with prompt");
  await entered.promise;
  const visible = await f.call("tab.getJsDialog");
  assert.equal(visible.type, "prompt");
  assert.equal(visible.message, "Test native dialog");
  stop.abort(Error("cancel with prompt"));
  const receipt = await Promise.race([
    f.router.endLease("lease"),
    delay(600).then(() => { throw Error("The native modal prevented lease cleanup."); }),
  ]);
  await rejected;
  assert.equal(receipt.closed, true);
  assert.equal(dismisses, 1);
  assert.equal(f.attached.size, 0);
});

test("ending or handing off a held native network call releases input before detach and keeps the target owned until actual cleanup", async (t) => {
  for (const mode of ["end", "handoff"])
    await t.test(mode, async (t) => {
      const f = fixture(t);
      f.router.start();
      f.router.bind(binding);
      f.open("lease");
      f.open("other", "2");
      await f.call(
        "cdp.send",
        { method: "Runtime.enable" },
        { leaseId: "other", id: "2" },
      );
      await f.call("tab.keyboardDown", { key: "Shift" });
      await f.call("cdp.send", {
        method: "Input.dispatchMouseEvent",
        params: { type: "mousePressed", button: "left", x: 10, y: 20 },
      });
      const entered = Promise.withResolvers(),
        network = Promise.withResolvers(),
        detachEntered = Promise.withResolvers(),
        detachGate = Promise.withResolvers();
      const send = f.chrome.debugger.sendCommand,
        detach = f.chrome.debugger.detach;
      f.chrome.debugger.sendCommand = async (source, method, params) => {
        const value = await send(source, method, params);
        if (method !== "Network.loadNetworkResource") return value;
        entered.resolve();
        return network.promise;
      };
      f.chrome.debugger.detach = async (source) => {
        if (source.tabId === 1) {
          detachEntered.resolve();
          await detachGate.promise;
        }
        await detach(source);
        if (source.tabId === 1)
          network.reject(Error("Native debugger detached"));
      };
      const pending = f.call("cdp.send", {
        method: "Network.loadNetworkResource",
        params: {},
      });
      const rejected = assert.rejects(
        pending,
        (cause) => cause.code === "UNKNOWN_RESULT",
      );
      let closing;
      try {
        await entered.promise;
        let closed = false;
        closing = (
          mode === "end"
            ? f.router.endLease("lease")
            : f.call("tab.markHandoff")
        ).then((value) => {
          closed = true;
          return value;
        });
        await Promise.race([
          detachEntered.promise,
          delay(500).then(() => {
            throw Error(
              "Native detach was blocked behind the request it must stop.",
            );
          }),
        ]);
        assert.equal(closed, false);
        assert.throws(() => f.open("replacement"), {
          code: "TAB_ALREADY_CLAIMED",
        });
        assert.ok(
          f.calls.some(
            (value) =>
              value[0] === "debugger.sendCommand" &&
              value[2] === "Input.dispatchKeyEvent" &&
              value[3].type === "keyUp" &&
              value[3].key === "Shift",
          ),
        );
        assert.ok(
          f.calls.some(
            (value) =>
              value[0] === "debugger.sendCommand" &&
              value[2] === "Input.dispatchMouseEvent" &&
              value[3].type === "mouseReleased",
          ),
        );
        detachGate.resolve();
        await closing;
        await rejected;
        assert.equal(f.attached.has(1), false);
        assert.equal(f.attached.has(2), true);
        f.open("replacement");
        assert.equal(
          f.emitted.some((value) => value.event === "user_takeover"),
          false,
        );
        assert.equal(
          f.calls.some((value) => value[0] === "tabs.remove"),
          false,
        );
      } finally {
        detachGate.resolve();
        network.reject(Error("Owned fixture cleanup"));
        await rejected;
        await closing?.catch(() => {});
      }
    });
});

test("lease expiry closes native network control even when Chrome never settles its detached command", async (t) => {
  const f = fixture(t);
  f.router.start();
  f.router.bind(binding);
  f.open("lease");
  await f.call("tab.keyboardDown", { key: "Shift" });
  const entered = Promise.withResolvers();
  const native = Promise.withResolvers();
  const send = f.chrome.debugger.sendCommand;
  f.chrome.debugger.sendCommand = async (source, method, params) => {
    if (method === "Network.loadNetworkResource") {
      entered.resolve();
      return native.promise;
    }
    return send(source, method, params);
  };
  const stop = new AbortController();
  const pending = f.call(
    "cdp.send",
    { method: "Network.loadNetworkResource", params: {} },
    { signal: stop.signal },
  );
  const rejected = assert.rejects(
    pending,
    (cause) => cause.message === "Run deadline exceeded",
  );
  let closing;
  try {
    await entered.promise;
    stop.abort(Error("Run deadline exceeded"));
    closing = f.router.endLease("lease");
    await Promise.race([
      closing,
      delay(700).then(() => {
        throw Error("The lease remained blocked by Chrome's already-cancelled native request.");
      }),
    ]);
    await rejected;
    assert.equal(f.attached.size, 0);
    assert.ok(
      f.calls.some(
        (value) =>
          value[0] === "debugger.sendCommand" &&
          value[2] === "Input.dispatchKeyEvent" &&
          value[3].type === "keyUp" &&
          value[3].key === "Shift",
      ),
    );
    assert.equal(
      f.emitted.some((value) => value.event === "user_takeover"),
      false,
    );
  } finally {
    native.reject(Error("Late Chrome native response"));
    await rejected.catch(() => {});
    await closing?.catch(() => {});
  }
});

test("both ordinary close entries confirm native input/stream/viewport cleanup, close only their target and keep another attached tab usable", async (t) => {
  for (const method of ["tab.close", "management.tabs.close"])
    await t.test(method, async (t) => {
      const f = fixture(t);
      f.router.start();
      f.router.bind(binding);
      f.open("lease", "1");
      f.open("lease", "2");
      await f.call("cdp.send", { method: "Runtime.enable" }, { id: "2" });
      await f.call("cdp.send", {
        method: "Input.dispatchKeyEvent",
        params: { type: "keyDown", key: "Shift" },
      });
      await f.call("cdp.send", {
        method: "Input.dispatchMouseEvent",
        params: { type: "mousePressed", button: "left", x: 10, y: 20 },
      });
      await f.call("tab.setViewport", { size: { width: 900, height: 600 } });
      const original = f.chrome.debugger.sendCommand;
      let allowClose = false;
      f.chrome.debugger.sendCommand = async (...args) => {
        const result = await original(...args);
        if (args[1] === "Page.printToPDF")
          return { stream: "owned-native-stream" };
        if (args[1] === "IO.read") throw Error("Native stream read failed");
        if (args[1] === "IO.close" && !allowClose)
          throw Error("Native stream close unconfirmed");
        return result;
      };
      const plan = await f.call("content.plan", {
        method: "tab.exportFile",
        options: { format: "pdf" },
      });
      await assert.rejects(
        f.call("tab.exportFile", {
          planId: plan.id,
          options: { format: "pdf" },
        }),
        /close unconfirmed/,
      );
      allowClose = true;
      await f.call(
        method,
        method === "tab.close" ? {} : { id: "1" },
        method === "tab.close" ? {} : { id: null },
      );
      const remove = f.calls.findIndex((value) => value[0] === "tabs.remove");
      for (const native of ["IO.close", "Emulation.clearDeviceMetricsOverride"])
        assert.ok(
          f.calls.some(
            (value, index) =>
              index < remove &&
              value[0] === "debugger.sendCommand" &&
              value[1].tabId === 1 &&
              value[2] === native,
          ),
        );
      assert.ok(
        f.calls.some(
          (value, index) =>
            index < remove &&
            value[0] === "debugger.sendCommand" &&
            value[2] === "Input.dispatchKeyEvent" &&
            value[3].type === "keyUp",
        ),
      );
      assert.ok(
        f.calls.some(
          (value, index) =>
            index < remove &&
            value[0] === "debugger.sendCommand" &&
            value[2] === "Input.dispatchMouseEvent" &&
            value[3].type === "mouseReleased",
        ),
      );
      assert.equal(await f.call("tab.title", {}, { id: "2" }), "Two");
      assert.equal(f.attached.has(2), true);
      assert.equal(f.attached.has(1), false);
      assert.equal(
        f.emitted.some((value) => value.event === "user_takeover"),
        false,
      );
      await assert.rejects(f.call("tab.title"), { code: "INVALID_TARGET" });
    });
});

test("failed native close rolls back only its marker and cannot swallow a later real detach or release the original owner", async (t) => {
  const f = fixture(t, {
    removeHook: async () => {
      throw Error("Native removal refused");
    },
  });
  f.router.start();
  f.router.bind(binding);
  f.open("lease", "1");
  f.open("lease", "2");
  await f.call("cdp.send", { method: "Runtime.enable" });
  await assert.rejects(f.call("tab.close"), /removal refused/);
  assert.equal(await f.call("tab.title"), "One");
  assert.throws(() => f.open("other", "1"), { code: "TAB_ALREADY_CLAIMED" });
  f.attached.delete(1);
  f.chrome.debugger.onDetach.emit({ tabId: 1 }, "target_closed");
  await assert.rejects(f.call("tab.title", {}, { id: "2" }), {
    code: "USER_TAKEOVER",
  });
});

test("an unconfirmed native key release prevents removal and keeps the original target owned until cleanup can really succeed", async (t) => {
  const f = fixture(t);
  f.router.start();
  f.router.bind(binding);
  f.open("lease");
  await f.call("cdp.send", {
    method: "Input.dispatchKeyEvent",
    params: { type: "keyDown", key: "Shift" },
  });
  const original = f.chrome.debugger.sendCommand;
  let blocked = true;
  f.chrome.debugger.sendCommand = async (...args) => {
    if (
      blocked &&
      args[1] === "Input.dispatchKeyEvent" &&
      args[2].type === "keyUp"
    )
      throw Error("Native key release is unconfirmed");
    return original(...args);
  };
  await assert.rejects(f.call("tab.close"), /release is unconfirmed/);
  assert.equal(
    f.calls.some((value) => value[0] === "tabs.remove"),
    false,
  );
  assert.throws(() => f.open("other"), { code: "TAB_ALREADY_CLAIMED" });
  assert.equal(await f.call("tab.title"), "One");
  blocked = false;
  await f.call("tab.close");
  assert.equal(f.calls.filter((value) => value[0] === "tabs.remove").length, 1);
});

test("a user cancellation concurrent with an owned close still revokes the run; delayed expected target_closed after success does not", async (t) => {
  await t.test("real user cancellation", async (t) => {
    const f = fixture(t, {
      removeHook: async ({ id, tabs, attached, onDetach, onRemoved }) => {
        attached.delete(id);
        onDetach.emit({ tabId: id }, "canceled_by_user");
        tabs.delete(id);
        onRemoved.emit(id);
      },
    });
    f.router.start();
    f.router.bind(binding);
    f.open("lease", "1");
    f.open("lease", "2");
    await f.call("cdp.send", { method: "Runtime.enable" });
    await assert.rejects(f.call("tab.close"), { code: "USER_TAKEOVER" });
    await assert.rejects(f.call("tab.title", {}, { id: "2" }), {
      code: "USER_TAKEOVER",
    });
  });
  await t.test("late target closed", async (t) => {
    let late;
    const f = fixture(t, {
      removeHook: async ({ id, tabs, attached, onDetach, onRemoved }) => {
        tabs.delete(id);
        attached.delete(id);
        onRemoved.emit(id);
        late = () => onDetach.emit({ tabId: id }, "target_closed");
      },
    });
    f.router.start();
    f.router.bind(binding);
    f.open("lease", "1");
    f.open("lease", "2");
    await f.call("cdp.send", { method: "Runtime.enable" });
    await f.call("tab.close");
    late();
    assert.equal(await f.call("tab.title", {}, { id: "2" }), "Two");
    assert.equal(
      f.emitted.some((value) => value.event === "user_takeover"),
      false,
    );
  });
});

test("cancelled screenshot reads do not block actual debugger release or deliver late images", async (t) => {
  for (const method of ["Page.getLayoutMetrics", "Page.captureScreenshot"])
    await t.test(method, async (t) => {
      const f = fixture(t);
      f.router.start();
      f.router.bind(binding);
      f.open("lease");
      const entered = Promise.withResolvers(),
        native = Promise.withResolvers(),
        detach = Promise.withResolvers();
      const send = f.chrome.debugger.sendCommand;
      f.chrome.debugger.sendCommand = async (source, command, params) => {
        if (command === method) {
          entered.resolve();
          return native.promise;
        }
        return send(source, command, params);
      };
      f.setDetachGate(detach);
      const stop = new AbortController();
      const request = f.call("tab.screenshot", {}, {
        signal: stop.signal,
        budgetMs: 5000,
      });
      const rejected = assert.rejects(request, {
        message: "Screenshot deadline reached",
      });
      let closing;
      try {
        await Promise.race([
          entered.promise,
          delay(1500).then(() => { throw Error("Native screenshot stage did not start"); }),
        ]);
        stop.abort(Error("Screenshot deadline reached"));
        let closed = false;
        closing = f.router.endLease("lease").then((receipt) => {
          closed = true;
          return receipt;
        });
        await Promise.race([
          rejected,
          delay(1000).then(() => { throw Error("Screenshot still waits for the native reply after cancellation"); }),
        ]);
        const originalStages = f.emitted
          .filter((event) => event.event === "screenshot_stage" && event.runId === "lease")
          .map((event) => event.stage);
        assert.deepEqual(originalStages, method === "Page.getLayoutMetrics"
          ? ["ready", "layout"]
          : ["ready", "layout", "capture"]);
        // A cancelled observation is not proof of debugger detachment.
        assert.equal(closed, false);
        assert.equal(f.attached.size, 1);
        assert.throws(() => f.open("other"), { code: "TAB_ALREADY_CLAIMED" });
        detach.resolve();
        const receipt = await Promise.race([
          closing,
          delay(1000).then(() => { throw Error("Screenshot blocked lease closure"); }),
        ]);
        assert.equal(receipt.closed, true);
        assert.equal(f.attached.size, 0);
        // The next Run may use the same tab only after the original receipt.
        f.open("next");
        f.chrome.debugger.sendCommand = send;
        assert.deepEqual(
          await f.call("tab.screenshot", {}, { leaseId: "next" }),
          new Uint8Array([3, 7, 9]),
        );
        // The old read can finish after a fresh lease. It cannot affect its
        // target, publish an old screenshot, or dispatch a late capture.
        const captureCount = f.calls.filter(
          (entry) => entry[0] === "debugger.sendCommand" && entry[2] === "Page.captureScreenshot",
        ).length;
        native.resolve(method === "Page.getLayoutMetrics"
          ? { cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 20, clientHeight: 20 } }
          : { data: Buffer.from([1, 2, 3]).toString("base64") });
        await delay(0);
        assert.equal(
          f.calls.filter((entry) => entry[0] === "debugger.sendCommand" && entry[2] === "Page.captureScreenshot").length,
          captureCount,
        );
        assert.equal(f.attached.size, 1);
        assert.deepEqual(
          f.emitted.filter((event) => event.event === "screenshot_stage" && event.runId === "next")
            .map((event) => event.stage),
          ["ready", "layout", "capture", "decode", "complete"],
        );
        assert.equal(f.emitted.some((event) =>
          event.event === "screenshot_stage" && event.runId === "lease" && event.stage === "complete"), false);
        assert.equal((await f.router.endLease("next")).closed, true);
        assert.equal(f.attached.size, 0);
      } finally {
        native.resolve({ data: "" });
        detach.resolve();
        await rejected.catch(() => {});
        await closing?.catch(() => {});
      }
    });
});

test("native screenshot defaults produce byte results, locator collections preserve exact query scope, and user detach fences old writes", async (t) => {
  const f = fixture(t);
  f.router.start();
  f.router.bind(binding);
  f.open("lease");
  const bytes = await f.call("tab.screenshot");
  assert.deepEqual([...bytes], [3, 7, 9]);
  const capture = f.calls.find(
    (v) => v[0] === "debugger.sendCommand" && v[2] === "Page.captureScreenshot",
  )[3];
  assert.equal(capture.format, "jpeg");
  assert.equal(capture.quality, 75);
  assert.equal(capture.clip.scale, 1);
  const locator = {
    target: f.target(),
    framePath: [],
    query: { kind: "selector", selector: "button" },
  };
  const rows = await f.call("locator.all", { locator });
  assert.deepEqual(rows[0].framePath, []);
  assert.equal(rows[0].query.kind, "ref");
  assert.equal(rows[0].target.tabId, "1");
  f.chrome.debugger.onDetach.emit({ tabId: 1 }, "canceled_by_user");
  await assert.rejects(
    f.call("cua.type", { options: { text: "must not reach browser" } }),
    { code: "USER_TAKEOVER" },
  );
  assert.equal(
    f.emitted.some((v) => v.event === "user_takeover"),
    true,
  );
});

test("serialized element screenshot clips preserve document scroll and reject a missing target", async () => {
  const node = {
    getBoundingClientRect: () => ({ x: 150, y: 200, width: 160, height: 100 }),
  };
  const document = {
    elementFromPoint: (x, y) => (x >= 0 && y >= 0 ? node : null),
  };
  const context = vm.createContext({
    document,
    crypto,
    TextEncoder,
    Uint8Array,
    scrollX: 850,
    scrollY: 1100,
  });
  const execute = async (point) =>
    JSON.parse(
      JSON.stringify(
        await vm.runInContext(
          `(${pageCommand.toString()})(${JSON.stringify({ command: "elementScreenshot", pageVersion: 1, leaseId: "scroll-test", ...point })})`,
          context,
        ),
      ),
    );
  assert.deepEqual(await execute({ x: 200, y: 250 }), {
    ok: true,
    value: { x: 1000, y: 1300, width: 160, height: 100 },
  });
  const missing = await execute({ x: -1, y: -1 });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, "INVALID_TARGET");
});

test("a last locator with no matches remains empty and can observe later matches", async () => {
  const nodes = [
    { textContent: "first", closest: () => null },
    { textContent: "last", closest: () => null },
  ];
  let matches = [];
  const document = { querySelectorAll: () => matches };
  const context = vm.createContext({
    document,
    crypto,
    TextEncoder,
    Uint8Array,
  });
  const read = async (at, command) => {
    const input = {
      command,
      pageVersion: 1,
      leaseId: "position-regression",
      locator: {
        query: {
          kind: "position",
          query: { kind: "selector", selector: ".item" },
          at,
        },
      },
    };
    return JSON.parse(
      JSON.stringify(
        await vm.runInContext(
          `(${pageCommand.toString()})(${JSON.stringify(input)})`,
          context,
        ),
      ),
    );
  };
  assert.deepEqual(await read("last", "count"), { ok: true, value: 0 });
  assert.deepEqual(await read("last", "isVisible"), { ok: true, value: false });
  assert.deepEqual(await read("first", "count"), { ok: true, value: 0 });
  matches = nodes;
  assert.deepEqual(await read(4, "count"), { ok: true, value: 0 });
  assert.deepEqual(await read("first", "allTextContents"), {
    ok: true,
    value: ["first"],
  });
  assert.deepEqual(await read("last", "allTextContents"), {
    ok: true,
    value: ["last"],
  });
});

test("locator unions retain document order and remove duplicates", async () => {
  const nodes = ["first", "second"].map((textContent, index) => ({
    textContent,
    index,
    closest: () => null,
    compareDocumentPosition(other) {
      return this.index < other.index ? 4 : 2;
    },
  }));
  const document = {
    querySelectorAll(selector) {
      if (selector === ".first") return [nodes[0]];
      if (selector === ".second") return [nodes[1]];
      return nodes;
    },
  };
  const context = vm.createContext({
    document,
    crypto,
    TextEncoder,
    Uint8Array,
    Node: {
      DOCUMENT_POSITION_DISCONNECTED: 1,
      DOCUMENT_POSITION_PRECEDING: 2,
      DOCUMENT_POSITION_FOLLOWING: 4,
    },
  });
  const read = async (left, right) => {
    const input = {
      command: "allTextContents",
      pageVersion: 1,
      leaseId: "union-order-regression",
      locator: {
        query: {
          kind: "or",
          left: { kind: "selector", selector: left },
          right: { kind: "selector", selector: right },
        },
      },
    };
    return JSON.parse(
      JSON.stringify(
        await vm.runInContext(
          `(${pageCommand.toString()})(${JSON.stringify(input)})`,
          context,
        ),
      ),
    );
  };
  assert.deepEqual(await read(".second", ".first"), {
    ok: true,
    value: ["first", "second"],
  });
  assert.deepEqual(await read(".second", ".all"), {
    ok: true,
    value: ["first", "second"],
  });
});

test("open-shadow locator preflight uses the outer and inner real hit and preserves the pending reason", async () => {
  const document = {};
  const make = (tagName,id,root) => ({tagName,id,nodeType:1,isConnected:true,
    ownerDocument:document,children:[],parentElement:null,
    closest:()=>null,getRootNode:()=>root,getAttribute:()=>null,hasAttribute:()=>false,
    contains(node){return node===this;},scrollIntoView(){},
    getBoundingClientRect(){return {x:0,y:0,width:80,height:30};}});
  const host=make("DIV","host",document), outer=make("DIV","outer",document);
  const shadow={mode:"open",host};host.shadowRoot=shadow;
  const button=make("BUTTON","button",shadow), inner=make("DIV","inner",shadow);
  shadow.querySelectorAll=selector=>selector==="*"?[button,inner]:selector==="#button"?[button]:[];
  document.querySelectorAll=selector=>selector==="*"?[host,outer]:[];
  let outerHit=host, innerHit=button;
  document.elementFromPoint=()=>outerHit;shadow.elementFromPoint=()=>innerHit;
  const scope=vm.createContext({document,crypto,TextEncoder,Uint8Array,Element:class {},getComputedStyle:()=>({display:"block",visibility:"visible"})});
  const execute=vm.runInContext(`(${pageCommand.toString()})`,scope);
  const args={command:"resolve",pageVersion:1,leaseId:"shadow",query:{kind:"selector",selector:"#button"},reportPendingReason:true};
  const read=async()=>JSON.parse(JSON.stringify(await execute(args)));
  let found=await read();assert.equal(found.ok,true);assert.equal(found.value.tagName,"BUTTON");assert.ok(found.value.ref);
  outerHit=outer;assert.deepEqual(await read(),{ok:true,value:{pendingReason:"element_blocked"}});
  outerHit=host;innerHit=inner;assert.deepEqual(await read(),{ok:true,value:{pendingReason:"element_blocked"}});
  innerHit=button;host.inert=true;assert.deepEqual(await read(),{ok:true,value:{pendingReason:"element_not_actionable"}});
  host.inert=false;host.shadowRoot=null;shadow.mode="closed";
  assert.deepEqual(await read(),{ok:true,value:{pendingReason:"element_not_found"}});
  const stale=await execute({...args,ref:found.value.ref});assert.equal(stale.error.code,"STALE_REF");
});

test("semantic reference batches bind only connected accessible native elements to the current page and Run lease", async () => {
  const document = {};
  const make = (ownerDocument = document, connected = true, root = document) => ({
    nodeType: 1,
    ownerDocument,
    isConnected: connected,
    parentElement: null,
    closest: () => null,
    getRootNode: () => root,
    getBoundingClientRect: () => ({ x: 12, y: 18, width: 80, height: 24 }),
  });
  const button = make();
  const detached = make(document, false);
  const foreign = make({});
  const closedRoot = { mode: "closed", host: {} };
  const closed = make(document, true, closedRoot);
  const owned = make();
  owned.closest = () => ({ getAttribute: () => "v1" });
  const scope = vm.createContext({
    document,
    crypto: globalThis.crypto,
    TextEncoder,
    Uint8Array,
    getComputedStyle: () => ({ display: "block", visibility: "visible" }),
  });
  const execute = vm.runInContext("(" + pageCommand.toString() + ")", scope);
  const first = await execute(
    { command: "captureRefs", pageVersion: 7, leaseId: "run-a:epoch" },
    button,
    detached,
    foreign,
    closed,
    owned,
  );
  assert.equal(first.ok, true);
  assert.equal(first.value.length, 5);
  assert.match(first.value[0].ref, /^r_run-a:epoch_7_/);
  for (const unavailable of first.value.slice(1))
    assert.equal(unavailable.reason, "node_unavailable");
  const repeated = await execute(
    { command: "captureRefs", pageVersion: 7, leaseId: "run-a:epoch" },
    button,
  );
  assert.equal(repeated.value[0].ref, first.value[0].ref);
  const nextLease = await execute(
    { command: "captureRefs", pageVersion: 7, leaseId: "run-b:epoch" },
    button,
  );
  assert.notEqual(nextLease.value[0].ref, first.value[0].ref);
  const staleLease = await execute({
    command: "nativeNodes",
    pageVersion: 7,
    leaseId: "run-b:epoch",
    ref: first.value[0].ref,
  });
  assert.equal(staleLease.error.code, "STALE_REF");
  const nextDocument = await execute({
    command: "nativeNodes",
    pageVersion: 8,
    leaseId: "run-a:epoch",
    ref: first.value[0].ref,
  });
  assert.equal(nextDocument.error.code, "STALE_REF");
  const state = vm.runInContext(
    "globalThis[Symbol.for('nexum.browser.document.v1')]",
    scope,
  );
  for (let i = state.refs.size; i < 10000; i++)
    state.refs.set("occupied-" + i, button);
  const exhausted = await execute(
    { command: "captureRefs", pageVersion: 8, leaseId: "run-a:epoch" },
    make(),
    make(),
  );
  assert.equal(exhausted.value[0].reason, "reference_budget_exhausted");
  assert.equal(exhausted.value[1].reason, "reference_budget_exhausted");
});

test("label queries inspect only label-bearing candidates and fixed refs do not enumerate a document", async () => {
  let unrelatedReads=0, scans=0;
  const document={};
  const make=(label)=>({nodeType:1,tagName:"INPUT",ownerDocument:document,isConnected:true,
    getRootNode:()=>document,closest:()=>null,getAttribute:name=>name==="aria-label"?label:null,
    hasAttribute:name=>name==="aria-label"&&!!label,
    get innerText(){unrelatedReads++;return "irrelevant";}});
  const target=make("Actual field"),all=Array.from({length:5000},()=>make(null));all.push(target);
  document.querySelectorAll=selector=>{scans++;return selector==="*"?all:[];};
  const scope=vm.createContext({document,crypto,TextEncoder,Uint8Array});
  const execute=vm.runInContext(`(${pageCommand.toString()})`,scope);
  const base={pageVersion:1,leaseId:"label-review"};
  const query={kind:"label",matcher:{kind:"text",value:"Actual field",exact:true}};
  const found=await execute({...base,command:"all",query});
  assert.equal(found.ok,true);assert.equal(found.value.length,1);assert.equal(unrelatedReads,0);
  const before=scans;
  const fixed=await execute({...base,command:"count",query:found.value[0]});
  assert.equal(fixed.value,1);assert.equal(scans,before);
  target.ownerDocument={};
  const stale=await execute({...base,command:"count",query:found.value[0]});
  assert.equal(stale.error.code,"STALE_REF");
});

test("locator enabled state includes native and inherited aria disabled state", async () => {
  const element = ({
    nativeDisabled = false,
    ownDisabled = false,
    aria = null,
    parent = null,
  } = {}) => ({
    disabled: ownDisabled,
    parentElement: parent,
    closest: () => null,
    matches: (selector) => selector === ":disabled" && nativeDisabled,
    getAttribute: (name) => (name === "aria-disabled" ? aria : null),
    getRootNode: () => ({}),
  });
  const disabledGroup = element({ aria: "TRUE" });
  const cases = {
    "#fieldset-input": [element({ nativeDisabled: true })],
    "#aria-child": [element({ parent: disabledGroup })],
    "#aria-override": [element({ aria: "false", parent: disabledGroup })],
    "#ordinary": [element()],
  };
  const context = vm.createContext({
    document: { querySelectorAll: (selector) => cases[selector] || [] },
    crypto,
    TextEncoder,
    Uint8Array,
  });
  for (const [selector, expected] of [
    ["#fieldset-input", false],
    ["#aria-child", false],
    ["#aria-override", true],
    ["#ordinary", true],
  ]) {
    const input = {
      command: "isEnabled",
      pageVersion: 1,
      leaseId: "disabled-regression",
      locator: { query: { kind: "selector", selector } },
    };
    const actual = JSON.parse(
      JSON.stringify(
        await vm.runInContext(
          `(${pageCommand.toString()})(${JSON.stringify(input)})`,
          context,
        ),
      ),
    );
    assert.deepEqual(actual, { ok: true, value: expected }, selector);
  }
});

test("text locators normalize string whitespace, include button values and ignore scripts", async () => {
  const text = (tagName, textContent, extra = {}) => ({
    tagName,
    textContent,
    children: [],
    closest: () => null,
    ...extra,
  });
  const paragraph = text("P", "  Hello\n    world ");
  const button = text("INPUT", "", {
    type: "submit",
    value: "Submit   report",
  });
  const script = text("SCRIPT", "private script text", {
    nodeType: 1,
    childNodes: [{ nodeType: 3, nodeValue: "private script text" }],
  });
  const parent = text("SECTION", "Visible only private script text", {
    children: [script],
    childNodes: [{ nodeType: 3, nodeValue: "Visible only " }, script],
  });
  const card = text("ARTICLE", "Total\n    pending");
  const document = {
    querySelectorAll(selector) {
      return selector === ".card"
        ? [card]
        : [paragraph, button, parent, script, card];
    },
  };
  const context = vm.createContext({
    document,
    crypto,
    TextEncoder,
    Uint8Array,
  });
  const count = async (query) => {
    const input = {
      command: "count",
      pageVersion: 1,
      leaseId: "text-regression",
      locator: { query },
    };
    const result = JSON.parse(
      JSON.stringify(
        await vm.runInContext(
          `(${pageCommand.toString()})(${JSON.stringify(input)})`,
          context,
        ),
      ),
    );
    assert.equal(result.ok, true);
    return result.value;
  };
  const string = (value, exact = true) => ({
    kind: "text",
    matcher: { kind: "text", value, exact },
  });
  assert.deepEqual(
    await Promise.all([
      count(string("Hello world")),
      count(string("Submit report")),
      count(string("private script text")),
      count({
        kind: "text",
        matcher: { kind: "regexp", source: "^\\s+Hello", flags: "" },
      }),
      count({
        kind: "filter",
        query: { kind: "selector", selector: ".card" },
        hasText: { kind: "text", value: "total pending", exact: false },
      }),
    ]),
    [1, 1, 0, 1, 1],
  );
});

test("screenshot limits use physical pixels at native and fractional device scales", async (t) => {
  for (const pixelRatio of [0.5, 1, 1.25, 2]) {
    const f = fixture(t, { devicePixelRatio: pixelRatio });
    f.router.start();
    f.router.bind(binding);
    f.open("lease");
    await f.call("tab.screenshot", {
      options: {
        clip: { x: 0, y: 0, width: 80, height: 60 },
        maxEdgePx: 120,
      },
    });
    const capture = f.calls.find(
      (v) =>
        v[0] === "debugger.sendCommand" && v[2] === "Page.captureScreenshot",
    )[3];
    assert.equal(capture.clip.scale, Math.min(1, 120 / (80 * pixelRatio)));
    const nativeScale = f.calls.find(
      (v) =>
        v[0] === "scripting.executeScript" &&
        v[1].args[0].command === "devicePixelRatio",
    )[1];
    assert.equal(nativeScale.world, "ISOLATED");
  }
});

test("screenshot has no Browser-specific pixel or longest-edge ceiling and preserves explicit scale validation", async (t) => {
  for (const [pixelRatio, width, expected] of [
    [2, 12000, null],
    [0.5, 12000, null],
    [0, 80, "INVALID_TARGET"],
    [NaN, 80, "INVALID_TARGET"],
  ]) {
    const f = fixture(t, { devicePixelRatio: pixelRatio });
    f.router.start();
    f.router.bind(binding);
    f.open("lease");
    const capture = f.call("tab.screenshot", {
      options: {
        clip: { x: 0, y: 0, width, height: width },
        maxEdgePx: 24000,
      },
    });
    if (expected) await assert.rejects(capture, { code: expected });
    else await capture;
    assert.equal(
      f.calls.some(
        (v) =>
          v[0] === "debugger.sendCommand" && v[2] === "Page.captureScreenshot",
      ),
      expected === null,
    );
  }
});

test("screenshot returns native bytes above the old JPEG byte ceiling without Browser-side truncation", async (t) => {
  const original = Buffer.alloc(10 * 1024 * 1024 + 1, 37);
  const f = fixture(t, { screenshotData: original.toString("base64") });
  f.router.start();
  f.router.bind(binding);
  f.open("lease");
  const bytes = await f.call("tab.screenshot");
  assert.equal(bytes.byteLength, original.byteLength);
  assert.ok(Buffer.from(bytes).equals(original));
});

test("binary data crosses exact subviews with bounded chunks, validates hash and rejects out-of-order or unrelated streams", async () => {
  const binding = {
    actionId: "action",
    operationId: "operation",
    generation: 1,
  };
  const original = new Uint8Array(140000);
  original.fill(7);
  original[70000] = 9;
  const packed = await packBrowserValue(
    { picture: original.subarray(3, 139997), long: "x".repeat(600000) },
    binding,
  );
  assert.ok(packed.valueStream);
  const inbox = new BrowserBinaryInbox();
  for (const { meta, bytes } of packed.streams) {
    inbox.begin(meta, (candidate) => candidate.actionId === binding.actionId);
    for (const frame of browserFrames(meta, bytes)) {
      assert.ok(frame.byteLength <= 65536 + 4100);
      inbox.push(frame);
    }
    await inbox.end(meta);
  }
  const copied = unpackBrowserValue(
    packed.value,
    packed.attachments,
    packed.valueStream,
    inbox,
    binding,
  );
  assert.deepEqual(copied.picture, original.subarray(3, 139997));
  assert.equal(copied.long.length, 600000);
  const one = await packBrowserValue(new Uint8Array([1, 2, 3]), binding),
    stream = one.streams[0];
  const bad = new BrowserBinaryInbox();
  bad.begin(stream.meta, () => true);
  const chunk = [...browserFrames(stream.meta, stream.bytes)][0];
  bad.push(chunk);
  assert.throws(() => bad.push(chunk), { code: "PROTOCOL_MISMATCH" });
  await assert.rejects(bad.end({ ...stream.meta, sha256: "0".repeat(64) }), {
    code: "PROTOCOL_MISMATCH",
  });
  const unrelated = new BrowserBinaryInbox();
  assert.throws(() => unrelated.begin(stream.meta, () => false), {
    code: "PROTOCOL_MISMATCH",
  });
  assert.equal(
    new Set(routeDefinitions.map((v) => v.method)).size,
    routeDefinitions.length,
  );
  assert.ok(routeDefinitions.every((v) => typeof v.handle === "function"));
});

test("same-run leases extend targets and local handoff releases one tab only after real cleanup", async (t) => {
  const f = fixture(t);
  f.router.start();
  f.router.bind(binding);
  f.open("lease", "1");
  f.open("lease", "2");
  await f.call("cdp.send", { method: "Runtime.enable" }, { id: "1" });
  await f.call("cdp.send", { method: "Runtime.enable" }, { id: "2" });
  const gate = Promise.withResolvers();
  f.setDetachGate(gate);
  let done = false;
  const handoff = f.call("tab.markHandoff").then((value) => {
    done = true;
    return value;
  });
  await delay(5);
  assert.equal(done, false);
  assert.throws(() => f.open("other", "1"), { code: "TAB_ALREADY_CLAIMED" });
  gate.resolve();
  const result = await handoff;
  assert.equal(result.released, true);
  assert.equal(result.target.tabId, "1");
  assert.equal(f.attached.has(1), false);
  assert.equal(f.attached.has(2), true);
  f.open("other", "1");
  assert.throws(() => f.open("lease", "1"), { code: "INVALID_TARGET" });
  await assert.rejects(f.call("tab.title"), { code: "INVALID_TARGET" });
  assert.equal(await f.call("tab.title", {}, { id: "2" }), "Two");
});

test("confirmed lifecycle cancellation keeps the original waiter result", async (t) => {
  for (const mode of ["handoff", "close", "end"])
    await t.test(mode, async (t) => {
      const f = fixture(t);
      f.router.start();
      f.router.bind(binding);
      f.open("lease", "1");
      f.open("lease", "2");
      const waiter = await f.call("waiters.arm", { event: "download", timeoutMs: 5000 });
      const other = await f.call("waiters.arm", { event: "navigation", waitUntil: "commit", timeoutMs: 5000 }, { id: "2" });
      const pending = f.call("waiters.get", { id: waiter.id }, { budgetMs: 5000 });
      const rejected = assert.rejects(pending, { code: "WAITER_GONE", effect: "none" });
      void rejected.catch(() => {});
      const otherPending = f.call("waiters.get", { id: other.id }, { id: "2", budgetMs: 5000 });
      void otherPending.catch(() => {});
      if (mode === "end") {
        const otherRejected = assert.rejects(otherPending, { code: "WAITER_GONE" });
        assert.equal((await f.router.endLease("lease")).closed, true);
        await otherRejected;
      } else {
        await f.call(mode === "handoff" ? "tab.markHandoff" : "tab.close");
        f.chrome.webNavigation.onCommitted.emit({ tabId: 2, frameId: 0, url: "https://example.com/other" });
        assert.equal((await otherPending).url, "https://example.com/other");
        assert.equal(await f.call("tab.title", {}, { id: "2" }), "Two");
        await assert.rejects(f.call("tab.title"), { code: "INVALID_TARGET" });
      }
      await rejected;
    });
});

test("handoff preserves an event already observed by an in-flight waiter without restoring control", async (t) => {
  const f = fixture(t);
  f.router.start();
  f.router.bind(binding);
  f.open("lease");
  const waiter = await f.call("waiters.arm", { event: "navigation", waitUntil: "commit", timeoutMs: 5000 });
  const pending = f.call("waiters.get", { id: waiter.id });
  void pending.catch(() => {});
  f.chrome.webNavigation.onCommitted.emit({ tabId: 1, frameId: 0, url: "https://example.com/observed" });
  await f.call("tab.markHandoff");
  assert.equal((await pending).url, "https://example.com/observed");
  await assert.rejects(f.call("tab.title"), { code: "INVALID_TARGET" });
});

test("an independent action abort still stops an unresolved waiter observation", async (t) => {
  const f = fixture(t);
  f.router.start();
  f.router.bind(binding);
  f.open("lease");
  const waiter = await f.call("waiters.arm", { event: "navigation", waitUntil: "commit", timeoutMs: 5000 });
  const stop = new AbortController();
  const cause = new Error("Independent observation cancelled");
  const pending = f.call("waiters.get", { id: waiter.id }, { signal: stop.signal });
  const rejected = assert.rejects(pending, (error) => error === cause);
  stop.abort(cause);
  f.chrome.webNavigation.onCommitted.emit({ tabId: 1, frameId: 0, url: "https://example.com/late" });
  await rejected;
  assert.equal((await f.call("waiters.get", { id: waiter.id })).url, "https://example.com/late");
  assert.equal(await f.call("tab.title"), "One");
});

test("user context reads require the actual reserved tab and preserve other-run, handoff and closed-target fences", async (t) => {
  const f = fixture(t);
  f.router.start();
  f.router.bind(binding);
  f.open("lease", "1");
  f.open("other", "2");
  const original = f.chrome.scripting.executeScript;
  f.chrome.scripting.executeScript = async (input) => {
    if (input.args[0].command === "content")
      return [{ result: { ok: true, value: "Actual reserved text" } }];
    return original(input);
  };
  const context = await f.call("user.getTabContext", { tab: "1" });
  assert.equal(context.text, "Actual reserved text");
  assert.equal(context.title, "One");
  await assert.rejects(f.call("user.getTabContext", { tab: "2" }), {
    code: "INVALID_TARGET",
  });
  await assert.rejects(
    f.call("user.getTabContext", { tab: "2" }, { id: "2" }),
    { code: "TAB_ALREADY_CLAIMED" },
  );
  await f.call("tab.markHandoff");
  await assert.rejects(f.call("user.getTabContext", { tab: "1" }), {
    code: "INVALID_TARGET",
  });
  f.open("lease", "3");
  await f.call("tab.close", {}, { id: "3" });
  await assert.rejects(
    f.call("user.getTabContext", { tab: "3" }, { id: "3" }),
    { code: "INVALID_TARGET" },
  );
});

test("a raw filechooser timeout closes its last native interception and lease closure waits for actual cleanup", async (t) => {
  const f = fixture(t);
  f.router.start();
  f.router.bind(binding);
  f.open("lease");
  const gate = Promise.withResolvers(),
    started = Promise.withResolvers(),
    original = f.chrome.debugger.sendCommand;
  f.chrome.debugger.sendCommand = async (...args) => {
    if (args[1] === "Page.setInterceptFileChooserDialog" && !args[2].enabled) {
      started.resolve();
      await gate.promise;
    }
    return original(...args);
  };
  const waiter = await f.call("waiters.arm", {
    event: "filechooser",
    timeoutMs: 15,
  });
  await assert.rejects(f.call("waiters.get", { id: waiter.id }), {
    code: "TIMEOUT",
  });
  await started.promise;
  let closed = false;
  const closing = f.router.endLease("lease").then(() => (closed = true));
  await delay(2);
  assert.equal(closed, false);
  assert.throws(() => f.open("another"), { code: "TAB_ALREADY_CLAIMED" });
  gate.resolve();
  await closing;
  assert.equal(closed, true);
  assert.ok(
    f.calls.some(
      (value) =>
        value[0] === "debugger.sendCommand" &&
        value[2] === "Page.setInterceptFileChooserDialog" &&
        value[3].enabled === false,
    ),
  );
});

test("expired chooser cleanup serializes before a newer arm so a late disable cannot undo its confirmed readiness", async (t) => {
  const f = fixture(t);
  f.router.start();
  f.router.bind(binding);
  f.open("lease");
  const gate = Promise.withResolvers(),
    started = Promise.withResolvers(),
    original = f.chrome.debugger.sendCommand;
  let first = true;
  f.chrome.debugger.sendCommand = async (...args) => {
    if (
      first &&
      args[1] === "Page.setInterceptFileChooserDialog" &&
      !args[2].enabled
    ) {
      first = false;
      started.resolve();
      await gate.promise;
    }
    return original(...args);
  };
  const old = await f.call("waiters.arm", {
    event: "filechooser",
    timeoutMs: 10,
  });
  await assert.rejects(f.call("waiters.get", { id: old.id }), {
    code: "TIMEOUT",
  });
  await started.promise;
  let ready = false;
  const next = f
    .call("waiters.arm", { event: "filechooser", timeoutMs: 1000 })
    .then((value) => {
      ready = true;
      return value;
    });
  await delay(2);
  assert.equal(ready, false);
  gate.resolve();
  const current = await next;
  const intercepts = () =>
    f.calls.filter(
      (value) =>
        value[0] === "debugger.sendCommand" &&
        value[2] === "Page.setInterceptFileChooserDialog",
    );
  assert.deepEqual(
    intercepts().map((value) => value[3].enabled),
    [true, false, true],
  );
  await f.call("waiters.cancel", { id: current.id });
  assert.equal(intercepts().at(-1)[3].enabled, false);
});

test("navigation waiter is armed before action, buffers early events, and get does not prevent the triggering command", async (t) => {
  const f = fixture(t);
  f.router.start();
  f.router.bind(binding);
  f.open("lease");
  const info = await f.call("waiters.arm", {
    event: "navigation",
    waitUntil: "commit",
    timeoutMs: 1000,
  });
  const pending = f.call("waiters.get", { id: info.id });
  const result = await f.call("tab.navigate", {
    url: "https://example.com/next",
  });
  assert.equal(result.changed, true);
  const eventValue = await pending;
  assert.equal(eventValue.url, "https://example.com/next");
  assert.deepEqual(await f.call("waiters.get", { id: info.id }), eventValue);
  assert.deepEqual(await f.call("waiters.cancel", { id: info.id }), {
    cancelled: true,
  });
  const early = await f.call("waiters.arm", {
    event: "navigation",
    waitUntil: "commit",
    timeoutMs: 1000,
  });
  f.chrome.webNavigation.onCommitted.emit({
    tabId: 1,
    frameId: 0,
    documentId: "another",
    url: "https://example.com/early",
  });
  assert.equal(
    (await f.call("waiters.get", { id: early.id })).url,
    "https://example.com/early",
  );
  f.open("other", "2");
  await assert.rejects(
    f.call("waiters.get", { id: early.id }, { leaseId: "other", id: "2" }),
    { code: "WAITER_GONE" },
  );
});

test("history navigation accepts a completed restored document when DOMContentLoaded is omitted", async (t) => {
  const f = fixture(t);
  f.router.start(); f.router.bind(binding); f.open("lease");
  const url = "https://example.com/restored";
  const native = f.chrome.webNavigation;
  f.chrome.tabs.goBack = async () => {
    native.onCommitted.emit({ tabId: 1, frameId: 0, documentId: "restored", url, documentLifecycle: "active" });
    native.onCompleted.emit({ tabId: 1, frameId: 0, documentId: "restored", url, documentLifecycle: "active" });
  };
  const result = await f.call("tab.goBack", { options: { waitUntil: "domcontentloaded", timeoutMs: 500 } });
  assert.equal(result.ok, true);
  assert.equal(result.changed, true);
});

test("navigation completion ignores subframes, stale documents and mismatched URLs, and does not weaken load waits", async (t) => {
  const f = fixture(t);
  f.router.start(); f.router.bind(binding); f.open("lease");
  const native = f.chrome.webNavigation, url = "https://example.com/current";
  const info = await f.call("waiters.arm", { event: "navigation", waitUntil: "domcontentloaded", url, timeoutMs: 1000 });
  native.onCommitted.emit({ tabId: 1, frameId: 0, documentId: "current", url });
  native.onCompleted.emit({ tabId: 1, frameId: 0, documentId: "old", url });
  native.onCompleted.emit({ tabId: 1, frameId: 2, documentId: "current", url });
  native.onCompleted.emit({ tabId: 2, frameId: 0, documentId: "current", url });
  native.onCompleted.emit({ tabId: 1, frameId: 0, documentId: "current", url: url + "/other" });
  await assert.rejects(f.call("waiters.get", { id: info.id }, { budgetMs: 25 }), { code: "TIMEOUT" });
  native.onCompleted.emit({ tabId: 1, frameId: 0, documentId: "current", url });
  assert.equal((await f.call("waiters.get", { id: info.id })).url, url);
  const load = await f.call("waiters.arm", { event: "navigation", waitUntil: "load", timeoutMs: 1000 });
  native.onDOMContentLoaded.emit({ tabId: 1, frameId: 0, documentId: "current", url });
  await assert.rejects(f.call("waiters.get", { id: load.id }, { budgetMs: 25 }), { code: "TIMEOUT" });
  native.onCompleted.emit({ tabId: 1, frameId: 0, documentId: "current", url });
  assert.equal((await f.call("waiters.get", { id: load.id })).url, url);
});

test("same-document history completion uses the matching native ready document without replacing its references", async (t) => {
  const f = fixture(t);
  f.router.start(); f.router.bind(binding); f.open("lease");
  const native = f.chrome.webNavigation, url = "https://example.com/restored#section";
  native.onCommitted.emit({ tabId: 1, frameId: 0, documentId: "same", url: "https://example.com/restored" });
  const version = f.router.version("1");
  const get = f.chrome.tabs.get;
  f.chrome.tabs.get = async id => ({ ...await get(id), ...(id === 1 ? { url, status: "complete" } : {}) });
  f.chrome.tabs.goBack = async () => native.onReferenceFragmentUpdated.emit({ tabId: 1, frameId: 0, documentId: "same", url });
  const result = await f.call("tab.goBack", { options: { waitUntil: "domcontentloaded", timeoutMs: 500 } });
  assert.equal(result.ok, true);
  assert.equal(f.router.version("1"), version);
  assert.equal(result.changed, false);
});

test("filechooser readiness, original download events and cancellation keep identity without guessing local files", async (t) => {
  const downloads = [
    {
      id: 12,
      url: "https://example.com/file",
      startTime: new Date().toISOString(),
      filename: "/tmp/actual-download",
      state: "in_progress",
      exists: true,
    },
  ];
  const f = fixture(t, { nativeDownloads: downloads });
  f.router.start();
  f.router.bind(binding);
  f.open("lease");
  const chooser = await f.call("waiters.arm", {
    event: "filechooser",
    timeoutMs: 1000,
  });
  assert.equal(
    f.calls.some(
      (v) =>
        v[0] === "debugger.sendCommand" &&
        v[2] === "Page.setInterceptFileChooserDialog" &&
        v[3].enabled === true,
    ),
    true,
  );
  f.chrome.debugger.onEvent.emit({ tabId: 1 }, "Page.fileChooserOpened", {
    backendNodeId: 87,
    mode: "selectMultiple",
  });
  const chosen = await f.call("waiters.get", { id: chooser.id });
  assert.equal(chosen.multiple, true);
  assert.match(chosen.chooserId, /^chooser_/);
  await f.call("waiters.cancel", { id: chooser.id });
  assert.equal(
    f.calls.some(
      (v) =>
        v[0] === "debugger.sendCommand" &&
        v[2] === "Page.setInterceptFileChooserDialog" &&
        v[3].enabled === false,
    ),
    true,
  );
  const download = await f.call("waiters.arm", {
    event: "download",
    timeoutMs: 1000,
  });
  f.chrome.debugger.onEvent.emit({ tabId: 1 }, "Page.downloadWillBegin", {
    guid: "download-guid",
    url: "https://example.com/file",
    suggestedFilename: "file.txt",
  });
  f.chrome.downloads.onCreated.emit(downloads[0]);
  const started = await f.call("waiters.get", { id: download.id });
  assert.equal(started.downloadId, "download-guid");
  await assert.rejects(
    f.call("downloads.path", { downloadId: started.downloadId }),
    { code: "CAPABILITY_NOT_ALLOWED" },
  );
  downloads[0].state = "complete";
  await assert.rejects(
    f.call("downloads.path", { downloadId: started.downloadId }),
    { code: "CAPABILITY_NOT_ALLOWED" },
  );
  assert.equal(
    f.calls.some((call) => call[0] === "downloads.search"),
    false,
  );
  const cancelled = await f.call("waiters.arm", {
    event: "download",
    timeoutMs: 1000,
  });
  const get = f.call("waiters.get", { id: cancelled.id });
  const rejection = assert.rejects(get, { code: "WAITER_GONE" });
  await f.call("waiters.cancel", { id: cancelled.id });
  await rejection;
  assert.deepEqual(await f.call("waiters.cancel", { id: cancelled.id }), {
    cancelled: true,
  });
});

test("browser downloads list includes normal records from different directories", async (t) => {
  const f = fixture(t, {
    nativeDownloads: [
      {
        id: 1,
        filename: "/Downloads/report.csv",
        state: "complete",
        startTime: "2026-01-01T00:00:00Z",
        fileSize: 42,
        url: "data:text/plain,private-file-content",
      },
      {
        id: 2,
        filename: "/Other/archive.zip",
        state: "in_progress",
        startTime: "2026-01-01T00:00:01Z",
        fileSize: -1,
      },
    ],
  });
  f.router.start();
  f.router.bind(binding);
  f.open("lease");
  const rows = await f.call(
    "browsers.downloads",
    { options: { limit: 50 } },
    { id: null },
  );
  assert.deepEqual(
    rows.map((item) => item.filename),
    ["/Downloads/report.csv", "/Other/archive.zip"],
  );
  assert.equal(rows[0].state, "complete");
  assert.equal(rows[1].state, "in_progress");
  assert.equal(JSON.stringify(rows).includes("private-file-content"), false);
  assert.deepEqual(f.calls.find((call) => call[0] === "downloads.search")[1], {
    limit: 50,
    orderBy: ["-startTime"],
  });
  const all = await f.call(
    "browsers.downloads",
    { options: { limit: 0 } },
    { id: null },
  );
  assert.equal(all.length, 2);
  assert.deepEqual(
    f.calls.filter((call) => call[0] === "downloads.search").at(-1)[1],
    {
      limit: 0,
      orderBy: ["-startTime"],
    },
  );
});

test("a same-URL native download before or after an owned event never authorizes an unrelated local file", async (t) => {
  for (const order of ["before", "after"]) {
    const foreign = {
      id: 91,
      url: "https://example.com/private-export",
      finalUrl: "https://example.com/private-export",
      startTime: new Date().toISOString(),
      filename: "/private/unrelated-user-export",
      state: "complete",
      exists: true,
    };
    const f = fixture(t, { nativeDownloads: [foreign] });
    f.router.start();
    f.router.bind(binding);
    f.open("lease");
    await f.call("cdp.send", { method: "Page.enable" });
    if (order === "before") f.chrome.downloads.onCreated.emit(foreign);
    f.chrome.debugger.onEvent.emit({ tabId: 1 }, "Page.downloadWillBegin", {
      guid: "owned-original-guid",
      url: foreign.url,
      suggestedFilename: "private-export",
    });
    if (order === "after") f.chrome.downloads.onCreated.emit(foreign);
    f.chrome.debugger.onEvent.emit({ tabId: 1 }, "Page.downloadProgress", {
      guid: "owned-original-guid",
      state: "completed",
      receivedBytes: 123,
      totalBytes: 123,
    });
    const rows = await f.call("tab.downloads");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, "owned-original-guid");
    assert.equal(rows[0].state, "complete");
    assert.equal(Object.hasOwn(rows[0], "filename"), false);
    assert.equal(Object.hasOwn(rows[0], "nativeRecordId"), false);
    await assert.rejects(f.call("downloads.path", { downloadId: rows[0].id }), {
      code: "CAPABILITY_NOT_ALLOWED",
    });
    assert.equal(
      f.calls.some((call) => call[0] === "downloads.search"),
      false,
    );
  }
});

test("an awaited attachment binds the exact browser download ID and leaves unrelated responses unchanged", async (t) => {
  const downloads = [
    { id: 91, filename: "/downloads/unrelated.bin", state: "complete" },
  ];
  const f = fixture(t, { nativeDownloads: downloads });
  f.router.start();
  f.router.bind(binding);
  f.open("lease");
  const waiter = await f.call("waiters.arm", {
    event: "download",
    timeoutMs: 1000,
  });
  const source = { tabId: 1 };
  f.chrome.debugger.onEvent.emit(source, "Fetch.requestPaused", {
    requestId: "html",
    responseStatusCode: 200,
    request: { url: "https://example.com/page" },
    responseHeaders: [{ name: "Content-Type", value: "text/html" }],
  });
  await delay(0);
  assert.ok(
    f.calls.some(
      (call) =>
        call[2] === "Fetch.continueRequest" && call[3].requestId === "html",
    ),
  );
  let unrelatedSuggestion = "not-called";
  f.chrome.downloads.onDeterminingFilename.emit(downloads[0], (value) => {
    unrelatedSuggestion = value;
  });
  assert.equal(unrelatedSuggestion, undefined);

  f.chrome.debugger.onEvent.emit(source, "Fetch.requestPaused", {
    requestId: "previously-in-flight",
    responseStatusCode: 200,
    request: { url: "https://example.com/old.bin" },
    responseHeaders: [
      { name: "Content-Disposition", value: "attachment; filename=old.bin" },
    ],
  });
  f.chrome.debugger.onEvent.emit(source, "Fetch.requestPaused", {
    requestId: "attachment",
    request: { url: "https://example.com/report.bin" },
  });
  await delay(0);
  assert.ok(
    f.calls.some(
      (call) =>
        call[2] === "Fetch.continueRequest" &&
        call[3].requestId === "previously-in-flight",
    ),
  );
  f.chrome.debugger.onEvent.emit(source, "Fetch.requestPaused", {
    requestId: "attachment",
    responseStatusCode: 200,
    request: { url: "https://example.com/report.bin" },
    responseHeaders: [
      { name: "Content-Type", value: "application/octet-stream" },
      {
        name: "Content-Disposition",
        value: 'attachment; filename="report.bin"',
      },
    ],
  });
  await delay(0);
  const continued = f.calls.find(
    (call) =>
      call[2] === "Fetch.continueResponse" &&
      call[3].requestId === "attachment",
  );
  assert.ok(continued);
  const disposition = continued[3].responseHeaders.find(
    (header) => header.name === "Content-Disposition",
  ).value;
  const filename = /filename="([^"]+)"/.exec(disposition)?.[1];
  assert.match(filename, /^report-nexum-[0-9a-f]{32}\.bin$/);
  downloads.push({
    id: 72,
    filename: `/downloads/Nexum/${filename}`,
    state: "in_progress",
    fileSize: 3,
  });
  let originalSuggestion = "not-called";
  f.chrome.downloads.onDeterminingFilename.emit(downloads[1], (value) => {
    originalSuggestion = value;
  });
  assert.deepEqual(originalSuggestion, {
    filename: `Nexum/${filename}`,
    conflictAction: "uniquify",
  });
  f.chrome.debugger.onEvent.emit(source, "Page.downloadWillBegin", {
    guid: "owned-download-guid",
    url: "https://example.com/report.bin",
    suggestedFilename: filename,
  });
  const receipt = await f.call("waiters.get", { id: waiter.id });
  assert.equal(receipt.downloadId, "owned-download-guid");
  let completed = false;
  const path = f
    .call("downloads.path", { downloadId: receipt.downloadId })
    .then((value) => {
      completed = true;
      return value;
    });
  await delay(10);
  assert.equal(completed, false);
  downloads[1].state = "complete";
  f.chrome.debugger.onEvent.emit(source, "Page.downloadProgress", {
    guid: "owned-download-guid",
    state: "completed",
    receivedBytes: 3,
    totalBytes: 3,
  });
  assert.deepEqual(await path, {
    path: `/downloads/Nexum/${filename}`,
    ownedDownloadMarker: /-nexum-([0-9a-f]{32})/.exec(filename)[1],
    expectedSize: 3,
  });
  assert.deepEqual(
    f.calls
      .filter((call) => call[0] === "downloads.search")
      .map((call) => call[1]),
    [{ id: 72 }],
  );
  // The marker changes the basename; matching the original filename would
  // miss the exact record even though the browser completed the download.
  const own = (await f.call("tab.downloads")).find(row=>row.id===receipt.downloadId);
  assert.equal(own.nativeRecordId, 72);
  assert.equal(own.suggestedFilename, filename);
  const exactRecord = await f.call("browsers.downloads", {options:{id:own.nativeRecordId}}, {id:null});
  assert.equal(exactRecord.length,1);
  assert.equal(exactRecord[0].id,72);
  assert.equal(exactRecord[0].filename, `/downloads/Nexum/${filename}`);
  assert.equal(exactRecord[0].filename.includes("report.bin"),false);
  assert.deepEqual(f.calls.filter(call=>call[0]==="downloads.search").at(-1)[1],{orderBy:["-startTime"],id:72});
  assert.deepEqual(await f.call("browsers.downloads",{options:{id:999}},{id:null}),[]);
  downloads[1].fileSize = -1;
  assert.deepEqual(
    await f.call("downloads.path", { downloadId: receipt.downloadId }),
    { path: `/downloads/Nexum/${filename}`, ownedDownloadMarker: /-nexum-([0-9a-f]{32})/.exec(filename)[1] },
  );
  downloads[1].fileSize = -2;
  await assert.rejects(
    f.call("downloads.path", { downloadId: receipt.downloadId }),
    { code: "PROTOCOL_MISMATCH" },
  );
  downloads[1].fileSize = 3;
  downloads[1].state = "interrupted";
  await assert.rejects(f.call("downloads.path",{downloadId:receipt.downloadId}),
    {code:"FILE_UNAVAILABLE",reason:"download_interrupted"});
  downloads.splice(1,1);
  await assert.rejects(f.call("downloads.path",{downloadId:receipt.downloadId}),
    {code:"FILE_UNAVAILABLE",reason:"download_record_missing"});
  await f.call("waiters.cancel", { id: waiter.id });
  assert.ok(f.calls.some((call) => call[2] === "Fetch.disable"));
});

test("an existing raw Fetch session is not taken over by a download waiter", async (t) => {
  const f = fixture(t);
  f.router.start();
  f.router.bind(binding);
  f.open("lease");
  await f.call("cdp.send", { method: "Fetch.enable", params: {} });
  const waiter = await f.call("waiters.arm", {
    event: "download",
    timeoutMs: 1000,
  });
  assert.equal(f.calls.filter((call) => call[2] === "Fetch.enable").length, 1);
  f.chrome.debugger.onEvent.emit({ tabId: 1 }, "Fetch.requestPaused", {
    requestId: "user-owned",
    responseStatusCode: 200,
    responseHeaders: [
      { name: "Content-Disposition", value: "attachment; filename=a.bin" },
    ],
    request: { url: "https://example.com/a.bin" },
  });
  await delay(0);
  assert.equal(
    f.calls.some((call) => call[3]?.requestId === "user-owned"),
    false,
  );
  await f.call("cdp.send", { method: "Fetch.disable", params: {} });
  assert.equal(f.calls.filter((call) => call[2] === "Fetch.enable").length, 2);
  await f.call("waiters.cancel", { id: waiter.id });
});

test("an uncertain download interception is disabled before a later waiter is armed", async (t) => {
  const f = fixture(t);
  f.router.start();
  f.router.bind(binding);
  f.open("lease");
  const nativeSend = f.chrome.debugger.sendCommand;
  let failures = 2;
  f.chrome.debugger.sendCommand = async (source, method, params) => {
    if (method === "Fetch.disable" && failures-- > 0) {
      f.calls.push(["debugger.sendCommand", source, method, params]);
      throw new Error("native cleanup is not confirmed");
    }
    return await nativeSend(source, method, params);
  };
  const first = await f.call("waiters.arm", {
    event: "download",
    timeoutMs: 1000,
  });
  await assert.rejects(f.call("waiters.cancel", { id: first.id }));
  const next = await f.call("waiters.arm", {
    event: "download",
    timeoutMs: 1000,
  });
  const commands = f.calls
    .filter((call) => call[2] === "Fetch.enable" || call[2] === "Fetch.disable")
    .map((call) => call[2]);
  assert.deepEqual(commands, [
    "Fetch.enable",
    "Fetch.disable",
    "Fetch.disable",
    "Fetch.disable",
    "Fetch.enable",
  ]);
  await f.call("waiters.cancel", { id: next.id });
});

test("download metadata never includes a data URL body", async (t) => {
  const f = fixture(t);
  f.router.start();
  f.router.bind(binding);
  f.open("lease");
  await f.call("cdp.send", { method: "Page.enable" });
  f.chrome.debugger.onEvent.emit({ tabId: 1 }, "Page.downloadWillBegin", {
    guid: "data-guid",
    url: "data:application/octet-stream;base64,c2VjcmV0",
    suggestedFilename: "data.bin",
  });
  const downloads = await f.call("tab.downloads");
  assert.equal(downloads.length, 1);
  assert.equal(Object.hasOwn(downloads[0], "url"), false);
  assert.equal(JSON.stringify(downloads).includes("c2VjcmV0"), false);
  const previous = await f.call("cdp.readEvents", {
    options: { afterSequence: 0 },
  });
  f.chrome.debugger.onEvent.emit({ tabId: 1 }, "Page.downloadWillBegin", {
    guid: "large-data-guid",
    url: "data:application/octet-stream;base64," + "A".repeat(2 * 1024 * 1024),
    suggestedFilename: "large.bin",
  });
  const remaining = await f.call("cdp.readEvents", {
    options: { afterSequence: previous.cursor },
  });
  assert.equal(remaining.truncated, true);
  assert.equal(remaining.events.length, 0);
  const bounded = await f.call("tab.downloads");
  assert.equal(bounded.length, 2);
  assert.ok(JSON.stringify(bounded).length < 2048);
});

test("cancelling an in-flight local-download watcher waits for its actual disarm", async (t) => {
  const f = fixture(t),
    entered = Promise.withResolvers(),
    gate = Promise.withResolvers(),
    nativeScript = f.chrome.scripting.executeScript;
  f.chrome.scripting.executeScript = async (input) => {
    if (input.func?.name !== "manageLocalDownloadClick")
      return await nativeScript(input);
    f.calls.push(["scripting.executeScript", input]);
    if (input.args[0].action === "arm") {
      entered.resolve();
      await gate.promise;
    }
    return [{ frameId: 0, result: true }];
  };
  f.router.start();
  f.router.bind(binding);
  f.open("lease");
  const waiter = await f.call("waiters.arm", {
    event: "download",
    timeoutMs: 1000,
  });
  const click = f.call("cdp.send", {
    method: "Input.dispatchMouseEvent",
    params: {
      type: "mousePressed",
      x: 10,
      y: 10,
      button: "left",
      clickCount: 1,
    },
  });
  await entered.promise;
  let cancelled = false;
  const cancel = f.call("waiters.cancel", { id: waiter.id }).then(() => {
    cancelled = true;
  });
  await delay(20);
  assert.equal(cancelled, false);
  gate.resolve();
  await Promise.all([click, cancel]);
  const disarm = f.calls.findIndex(
    (call) =>
      call[0] === "scripting.executeScript" &&
      call[1].args[0].action === "disarm",
  );
  const dispatched = f.calls.findIndex(
    (call) =>
      call[2] === "Input.dispatchMouseEvent" && call[3].type === "mousePressed",
  );
  assert.ok(disarm >= 0 && dispatched > disarm);
});

test("a duplicated marked identity is never used to read either browser file", async (t) => {
  const f = fixture(t);
  f.router.start();
  f.router.bind(binding);
  f.open("lease");
  await f.call("waiters.arm", { event: "download", timeoutMs: 1000 });
  const source = { tabId: 1 };
  f.chrome.debugger.onEvent.emit(source, "Fetch.requestPaused", {
    requestId: "attachment",
    request: { url: "https://example.com/report.bin" },
  });
  await delay(0);
  f.chrome.debugger.onEvent.emit(source, "Fetch.requestPaused", {
    requestId: "attachment",
    responseStatusCode: 200,
    request: { url: "https://example.com/report.bin" },
    responseHeaders: [
      { name: "Content-Disposition", value: "attachment; filename=report.bin" },
    ],
  });
  await delay(0);
  const disposition = f.calls.find(
    (call) => call[2] === "Fetch.continueResponse",
  )[3].responseHeaders[0].value;
  const filename = /filename="([^"]+)"/.exec(disposition)[1];
  for (const id of [72, 73])
    f.chrome.downloads.onDeterminingFilename.emit({ id, filename }, () => {});
  f.chrome.debugger.onEvent.emit(source, "Page.downloadWillBegin", {
    guid: "ambiguous-download-guid",
    url: "https://example.com/report.bin",
    suggestedFilename: filename,
  });
  assert.equal((await f.call("tab.downloads"))[0].nativeRecordId, undefined);
  await assert.rejects(
    f.call("downloads.path", { downloadId: "ambiguous-download-guid" }),
    {
      code: "CAPABILITY_NOT_ALLOWED",
    },
  );
  assert.equal(
    f.calls.some((call) => call[0] === "downloads.search"),
    false,
  );
});

test("attachment intent is committed before native attach and worker recovery detaches only journaled native controls", async (t) => {
  const snapshots = [],
    f = fixture(t, {
      persistOwned: async (items) => {
        snapshots.push(structuredClone(items));
      },
    });
  f.router.start();
  f.router.bind(binding);
  f.open("lease");
  const nativeAttach = f.chrome.debugger.attach;
  f.chrome.debugger.attach = async (...args) => {
    assert.equal(snapshots.at(-1)[0].tabId, 1);
    return nativeAttach(...args);
  };
  await f.call("cdp.send", { method: "Runtime.enable" });
  const saved = snapshots.at(-1);
  f.attached.add(9);
  const recoverySnapshots = [],
    recovered = createBrowserRouter(f.chrome, {
      persistOwned: async (items) =>
        recoverySnapshots.push(structuredClone(items)),
    });
  recovered.start();
  const result = await recovered.recoverOwnedControls(saved);
  assert.equal(result.length, 1);
  assert.equal(result[0].receipt.closed, true);
  assert.equal(f.attached.has(1), false);
  assert.equal(f.attached.has(9), true);
  assert.deepEqual(recoverySnapshots.at(-1), []);
  await recovered.dispose();
});

test("native pointer trajectory uses curved eased intermediate positions and ends at the requested location", () => {
  const start = { x: 32, y: 72 },
    end = { x: 600, y: 410 },
    path = humanPointerPath(start, end);
  assert.ok(path.length >= 12 && path.length <= 28);
  assert.deepEqual({ x: path.at(-1).x, y: path.at(-1).y }, end);
  assert.ok(path.slice(0, -1).every((point) => point.delayMs > 0));
  assert.equal(path.at(-1).delayMs, 0);
  const distance = (a, b) => Math.hypot(b.x - a.x, b.y - a.y);
  assert.ok(distance(start, path[0]) < distance(path[9], path[10]));
  assert.ok(distance(path.at(-2), end) < distance(path[9], path[10]));
  assert.ok(
    path.some((point) =>
      Math.abs((point.x - start.x) * (end.y - start.y) -
      (point.y - start.y) * (end.x - start.x)) > 100,
    ),
    "the native path has an actual curved component",
  );
  assert.deepEqual(humanPointerPath(end, end), [{ ...end, delayMs: 0 }]);
  // Inactive tabs can take seconds to acknowledge each native event. Retain
  // a curved multi-point path while bounding the number of CDP round trips.
  const background = humanPointerPath(start, end, 3);
  assert.equal(background.length, 3);
  assert.deepEqual({ x: background.at(-1).x, y: background.at(-1).y }, end);
  assert.ok(background.slice(0, -1).every((point) => point.delayMs > 0));
  assert.ok(background.some((point) =>
    Math.abs((point.x - start.x) * (end.y - start.y) -
      (point.y - start.y) * (end.x - start.x)) > 100));
  const backgroundClick = humanPointerPath(start, end, 2);
  assert.equal(backgroundClick.length, 2);
  assert.deepEqual({ x: backgroundClick.at(-1).x,
    y: backgroundClick.at(-1).y }, end);
  assert.ok(backgroundClick[0].delayMs > 0);
  assert.ok(Math.abs((backgroundClick[0].x - start.x) * (end.y - start.y) -
    (backgroundClick[0].y - start.y) * (end.x - start.x)) > 100);
});

test("high-level mouse input dispatches real intermediate events before click and during held-button drag", async (t) => {
  const f = fixture(t);
  f.router.start();
  f.router.bind(binding);
  f.open("lease");
  await f.call("cua.click", { options: { x: 470, y: 330 } });
  const inputEvents = () => f.calls
    .filter((item) => item[0] === "debugger.sendCommand" && item[2] === "Input.dispatchMouseEvent")
    .map((item) => item[3]);
  const clicked = inputEvents();
  assert.ok(clicked.length > 10);
  assert.ok(clicked.slice(0, -2).every((item) => item.type === "mouseMoved"));
  assert.equal(clicked.at(-3).x, 470);
  assert.equal(clicked.at(-3).y, 330);
  assert.equal(clicked.at(-2).type, "mousePressed");
  assert.equal(clicked.at(-1).type, "mouseReleased");
  const beforeDrag = clicked.length;
  await f.call("cua.drag", { options: { path: [{ x: 470, y: 330 }, { x: 630, y: 480 }] } });
  const drag = inputEvents().slice(beforeDrag);
  const pressIndex = drag.findIndex((item) => item.type === "mousePressed"),
    releaseIndex = drag.findIndex((item) => item.type === "mouseReleased");
  assert.ok(pressIndex >= 0 && releaseIndex > pressIndex + 3);
  assert.ok(drag.slice(pressIndex + 1, releaseIndex).every((item) =>
    item.type === "mouseMoved" && item.button === "left" && item.buttons === 1,
  ));
  assert.equal(drag[releaseIndex].x, 630);
  assert.equal(drag[releaseIndex].y, 480);
  const beforeRaw = inputEvents().length;
  await f.call("cdp.send", { method: "Input.dispatchMouseEvent", params: { type: "mouseMoved", x: 700, y: 500 } });
  assert.equal(inputEvents().length, beforeRaw + 1, "raw CDP events are not interpolated");
  const beforeScroll = inputEvents().length;
  await f.call("cua.scroll", { options: { x: 120, y: 160, scrollX: 0, scrollY: 320 } });
  const scroll = inputEvents().slice(beforeScroll);
  assert.ok(scroll.length > 5);
  assert.ok(scroll.slice(0, -1).every((event) => event.type === "mouseMoved"));
  assert.deepEqual(
    { type: scroll.at(-1).type, x: scroll.at(-1).x, y: scroll.at(-1).y },
    { type: "mouseWheel", x: 120, y: 160 },
  );
});

test("native pointer sequences serialize per target while event arms can buffer before readiness returns", async (t) => {
  const f = fixture(t);
  f.router.start();
  f.router.bind(binding);
  f.open("lease");
  const gate = Promise.withResolvers(),
    entered = Promise.withResolvers(),
    send = f.chrome.debugger.sendCommand;
  f.chrome.debugger.sendCommand = async (source, method, params) => {
    if (
      method === "Input.dispatchMouseEvent" &&
      params.type === "mouseMoved" &&
      params.x === 1
    ) {
      entered.resolve();
      await gate.promise;
    }
    return send(source, method, params);
  };
  const first = f.call("cua.click", { options: { x: 1, y: 1 } });
  await entered.promise;
  const second = f.call("cua.click", { options: { x: 2, y: 2 } });
  await delay(5);
  assert.equal(
    f.calls.some(
      (v) =>
        v[0] === "debugger.sendCommand" &&
        v[2] === "Input.dispatchMouseEvent" &&
        v[3].x === 2,
    ),
    false,
  );
  gate.resolve();
  await Promise.all([first, second]);
  const pointer = f.calls
    .filter(
      (v) =>
        v[0] === "debugger.sendCommand" && v[2] === "Input.dispatchMouseEvent",
    )
    .map((v) => [v[3].x, v[3].type]);
  const firstPress = pointer.findIndex(([x, type]) => x === 1 && type === "mousePressed");
  assert.ok(firstPress >= 2, "the first click travels through intermediate native positions");
  assert.ok(pointer.slice(0, firstPress).every(([, type]) => type === "mouseMoved"));
  assert.deepEqual(pointer.slice(firstPress), [
    [1, "mousePressed"],
    [1, "mouseReleased"],
    [2, "mouseMoved"],
    [2, "mousePressed"],
    [2, "mouseReleased"],
  ]);
  const armGate = Promise.withResolvers(),
    armEntered = Promise.withResolvers();
  f.chrome.debugger.sendCommand = async (source, method, params) => {
    const result = await send(source, method, params);
    if (method === "Page.enable") {
      f.chrome.debugger.onEvent.emit(source, "Page.downloadWillBegin", {
        guid: "early-guid",
        url: "https://example.com/early",
        suggestedFilename: "early.txt",
      });
      armEntered.resolve();
      await armGate.promise;
    }
    return result;
  };
  let armed = false;
  const pending = f
    .call("waiters.arm", { event: "download", timeoutMs: 1000 })
    .then((value) => {
      armed = true;
      return value;
    });
  await armEntered.promise;
  assert.equal(armed, false);
  armGate.resolve();
  const info = await pending;
  assert.equal(
    (await f.call("waiters.get", { id: info.id })).downloadId,
    "early-guid",
  );
});

test("native mutations across two tabs share one browser input sequence", async (t) => {
  const f = fixture(t);
  f.router.start();
  f.router.bind(binding);
  f.open("lease");
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers(),
    send = f.chrome.debugger.sendCommand;
  f.chrome.debugger.sendCommand = async (source, method, params) => {
    if (
      source.tabId === 1 &&
      method === "Input.dispatchMouseEvent" &&
      params.type === "mousePressed"
    ) {
      entered.resolve();
      await release.promise;
    }
    return send(source, method, params);
  };
  const first = f.call("cua.click", { options: { x: 60, y: 80 } }, { id: "1", budgetMs: 5000 });
  await entered.promise;
  const second = f.call("cua.click", { options: { x: 90, y: 100 } }, { id: "2", budgetMs: 5000 });
  await delay(20);
  assert.equal(
    f.calls.some((v) =>
      v[0] === "debugger.sendCommand" &&
      v[1].tabId === 2 &&
      v[2] === "Input.dispatchMouseEvent"
    ),
    false,
    "a second tab must not send native input while the first is pressing",
  );
  release.resolve();
  await Promise.all([first, second]);
  const presses = f.calls
    .filter((v) => v[0] === "debugger.sendCommand" &&
      v[2] === "Input.dispatchMouseEvent" &&
      v[3].type === "mousePressed")
    .map((v) => v[1].tabId);
  assert.deepEqual(presses, [1, 2]);
});

test("a missing trusted click receipt never replays native input or reports success", async (t) => {
  const f = fixture(t, { missingClickReceipt: true });
  f.router.start();
  f.router.bind(binding);
  f.open("lease");
  await assert.rejects(
    f.call("cua.click", { options: { x: 40, y: 70 } }, { budgetMs: 3000 }),
    { code: "INPUT_UNCONFIRMED", effect: "unknown" },
  );
  const native = f.calls.filter((v) =>
    v[0] === "debugger.sendCommand" &&
    v[2] === "Input.dispatchMouseEvent"
  );
  assert.equal(native.filter((v) => v[3].type === "mousePressed").length, 1);
  assert.equal(native.filter((v) => v[3].type === "mouseReleased").length, 1);
});

test("locator click with an expected page condition returns a verified snapshot", async (t) => {
  const f = fixture(t, { expectationMatched: true });
  f.router.start();
  f.router.bind(binding);
  f.open("lease");
  const result = await f.call(
    "locator.click",
    {
      locator: {
        target: f.target(),
        framePath: [],
        query: { kind: "selector", selector: "#save" },
      },
      options: {
        expect: { kind: "text", value: "Saved", timeoutMs: 500 },
      },
    },
    { budgetMs: 3000 },
  );
  assert.equal(result.matched, true);
  assert.equal(result.snapshot.url, "https://example.com/fixture");
  assert.equal(
    f.calls.filter((x) => x[0] === "debugger.sendCommand" &&
      x[2] === "Input.dispatchMouseEvent" &&
      x[3].type === "mousePressed").length,
    1,
  );
});

test("the locator waits for two stable layout observations before sending input", async (t) => {
  const f = fixture(t, { expectationMatched: true, movingTarget: true });
  f.router.start();
  f.router.bind(binding);
  f.open("lease");
  await f.call("locator.click", {
    locator: {
      target: f.target(),
      framePath: [],
      query: { kind: "selector", selector: "#moving" },
    },
  }, { budgetMs: 3000 });
  const samples = f.calls.filter((x) =>
    x[0] === "scripting.executeScript" &&
    x[1].args[0].command === "resolve");
  assert.equal(samples.length, 3);
  const native = f.calls.find((x) =>
    x[0] === "debugger.sendCommand" &&
    x[2] === "Input.dispatchMouseEvent" &&
    x[3].type === "mousePressed");
  assert.equal(native[3].x, 95);
});

test("a locator that appears later can still scroll on its first match", async (t) => {
  const f = fixture(t, { expectationMatched: true, targetAppearsLater: true });
  f.router.start();
  f.router.bind(binding);
  f.open("lease");
  await f.call("locator.click", {
    locator: {target: f.target(), framePath: [],
      query: {kind: "selector", selector: "#late-target"}},
  }, {budgetMs: 3000});
  const samples = f.calls.filter((call) =>
    call[0] === "scripting.executeScript" &&
    call[1].args[0].command === "resolve");
  assert.ok(samples.length >= 3);
  assert.equal(samples[0][1].args[0].noScroll, undefined);
  assert.equal(samples[1][1].args[0].noScroll, undefined,
    "a missing target cannot suppress the first real scroll");
  assert.equal(samples.at(-1)[1].args[0].noScroll, true);
  assert.ok(f.calls.some((call) => call[0] === "debugger.sendCommand" &&
    call[2] === "Input.dispatchMouseEvent" && call[3].type === "mousePressed"));
});

test("navigation expectation is armed before input and captures a fast document change", async (t) => {
  const url = "https://example.com/next";
  const f = fixture(t, { expectedNavigationUrl: url });
  f.router.start();
  f.router.bind(binding);
  f.open("lease");
  const outcome = await f.call(
    "locator.click",
    {
      locator: {
        target: f.target(),
        framePath: [],
        query: { kind: "selector", selector: "#navigate" },
      },
      options: {
        expect: { kind: "navigation", url, waitUntil: "load", timeoutMs: 1000 },
      },
    },
    { budgetMs: 3500 },
  );
  assert.equal(outcome.matched, true);
  const native = f.calls.filter((x) => x[0] === "debugger.sendCommand");
  assert.ok(native.findIndex((x) => x[2] === "Page.enable") <
    native.findIndex((x) =>
      x[2] === "Input.dispatchMouseEvent" && x[3].type === "mousePressed"
    ));
  assert.equal(native.filter((x) =>
    x[2] === "Input.dispatchMouseEvent" && x[3].type === "mousePressed").length, 1);
});

test("a click whose expected business condition is absent never replays the action", async (t) => {
  const f = fixture(t, { expectationMatched: false });
  f.router.start();
  f.router.bind(binding);
  f.open("lease");
  await assert.rejects(
    f.call(
      "locator.click",
      {
        locator: {
          target: f.target(),
          framePath: [],
          query: { kind: "selector", selector: "#save" },
        },
        options: {
          expect: { kind: "text", value: "Saved", timeoutMs: 180 },
        },
      },
      { budgetMs: 3000 },
    ),
    { code: "EXPECTATION_UNCONFIRMED", effect: "unknown" },
  );
  assert.equal(
    f.calls.filter((x) => x[0] === "debugger.sendCommand" &&
      x[2] === "Input.dispatchMouseEvent" &&
      x[3].type === "mousePressed").length,
    1,
  );
});

test("the isolated page receipt accepts only the current trusted pointer event and clears its listener", async () => {
  const listeners = new Map();
  const document = {
    addEventListener(type, listener) {
      listeners.set(type, listener);
    },
    removeEventListener(type, listener) {
      if (listeners.get(type) === listener) listeners.delete(type);
    },
  };
  const scope = vm.createContext({
    document,
    crypto: globalThis.crypto,
    setTimeout,
    clearTimeout,
  });
  const execute = vm.runInContext(`(${pageCommand.toString()})`, scope);
  const base = {
    command: "inputReceipt",
    pageVersion: 1,
    leaseId: "fixture",
    token: "receipt-1",
    x: 140,
    y: 90,
    button: 0,
    expiresAt: Date.now() + 2000,
  };
  assert.equal((await execute({ ...base, action: "arm" })).value.armed, true);
  const click = listeners.get("click");
  assert.equal(typeof click, "function");
  click({ isTrusted: false, button: 0, clientX: 140, clientY: 90 });
  click({ isTrusted: true, button: 0, clientX: 200, clientY: 90 });
  click({ isTrusted: true, button: 2, clientX: 140, clientY: 90 });
  assert.equal((await execute({ ...base, action: "peek" })).value.observed, 0);
  click({ isTrusted: true, button: 0, clientX: 140, clientY: 90 });
  assert.equal((await execute({ ...base, action: "peek" })).value.observed, 1);
  assert.equal((await execute({ ...base, action: "drop" })).value.observed, 1);
  assert.equal(listeners.size, 0);
});

test("a locator receipt rejects trusted clicks on another element at the same point", async () => {
  const listeners = new Map();
  const expected = { isConnected: true, contains(node) { return node === this; } };
  const other = { isConnected: true };
  const document = {
    elementFromPoint: () => expected,
    addEventListener(type, callback) { listeners.set(type, callback); },
    removeEventListener(type, callback) {
      if (listeners.get(type) === callback) listeners.delete(type);
    },
  };
  expected.ownerDocument = document;
  other.ownerDocument = document;
  const scope = vm.createContext({document, crypto: globalThis.crypto,
    setTimeout, clearTimeout});
  const execute = vm.runInContext(`(${pageCommand.toString()})`, scope);
  const base = {command: "inputReceipt", pageVersion: 1,
    leaseId: "fixture", token: "same-point", x: 120, y: 70, button: 0,
    expiresAt: Date.now() + 2000};
  await execute({...base, action: "peek"});
  const state = scope[Symbol.for("nexum.browser.document.v1")];
  const expectedRef = `r_fixture_1_${state.token}_1`;
  state.refs.set(expectedRef, expected);
  assert.equal((await execute({...base, expectedRef, action: "arm"})).value.armed, true);
  const click = listeners.get("click");
  const event = (target) => ({isTrusted: true, button: 0,
    clientX: 120, clientY: 70, composedPath: () => [target, document]});
  click(event(other));
  assert.equal((await execute({...base, action: "peek"})).value.observed, 0);
  click(event(expected));
  assert.equal((await execute({...base, action: "peek"})).value.observed, 1);
  await execute({...base, action: "drop"});
  document.elementFromPoint = () => other;
  assert.equal((await execute({...base, expectedRef, action: "arm"})).value.armed, false);
  assert.equal(listeners.size, 0);
});

test("native keyboard chords release only their own keys after cancellation and raw CDP held input is closed with its original lease", async (t) => {
  const f = fixture(t);
  f.router.start();
  f.router.bind(binding);
  f.open("lease");
  await f.call("tab.keyboardDown", { key: "Control" });
  await f.call("cua.keypress", { options: { keys: ["Control", "a"] } });
  const keys = () =>
    f.calls
      .filter(
        (value) =>
          value[0] === "debugger.sendCommand" &&
          value[2] === "Input.dispatchKeyEvent",
      )
      .map((value) => value[3]);
  assert.equal(
    keys().some((value) => value.type === "keyUp" && value.key === "Control"),
    false,
  );
  assert.equal(
    keys().find((value) => value.key === "a" && value.type === "keyDown")
      .modifiers,
    2,
  );
  assert.equal(
    keys().find((value) => value.key === "a" && value.type === "keyDown").text,
    undefined,
  );
  const entered = Promise.withResolvers(),
    original = f.chrome.debugger.sendCommand;
  f.chrome.debugger.sendCommand = async (source, method, params) => {
    const result = await original(source, method, params);
    if (
      method === "Input.dispatchKeyEvent" &&
      params.key === "b" &&
      params.type === "keyDown"
    )
      entered.resolve();
    return result;
  };
  const stop = new AbortController();
  const pending = f.call(
    "cua.keypress",
    { options: { keys: ["Shift", "b"], duration: 30 } },
    { signal: stop.signal },
  );
  const rejected = assert.rejects(pending, { name: "AbortError" });
  await entered.promise;
  stop.abort();
  await rejected;
  for (const key of ["b", "Shift"])
    assert.equal(
      keys().some((value) => value.key === key && value.type === "keyUp"),
      true,
    );
  await f.call("cdp.send", {
    method: "Input.dispatchKeyEvent",
    params: {
      type: "rawKeyDown",
      key: "ArrowDown",
      code: "ArrowDown",
      windowsVirtualKeyCode: 40,
    },
  });
  await f.call("cdp.send", {
    method: "Input.dispatchMouseEvent",
    params: { type: "mousePressed", button: "right", x: 12, y: 23 },
  });
  await f.router.endLease("lease");
  for (const key of ["Control", "ArrowDown"])
    assert.equal(
      keys().some((value) => value.key === key && value.type === "keyUp"),
      true,
    );
  assert.equal(
    f.calls.some(
      (value) =>
        value[0] === "debugger.sendCommand" &&
        value[2] === "Input.dispatchMouseEvent" &&
        value[3].type === "mouseReleased" &&
        value[3].button === "right",
    ),
    true,
  );
  assert.equal(f.attached.size, 0);
});

function axTextFixture(t) {
  const f = fixture(t);
  let name = "Original action",
    value = "Original value",
    nodes,
    capture;
  const native = f.chrome.debugger.sendCommand;
  f.chrome.debugger.sendCommand = async (source, method, params) => {
    if (method === "Accessibility.getFullAXTree")
      return {
        nodes: nodes ?? [
          {
            nodeId: "root",
            backendDOMNodeId: 10,
            role: { value: "RootWebArea" },
          },
          {
            nodeId: "button",
            backendDOMNodeId: 20,
            role: { value: "button" },
            name: { value: name },
          },
          {
            nodeId: "input",
            backendDOMNodeId: 30,
            role: { value: "textbox" },
            name: { value: "Observed value" },
            value: { value },
          },
          ...Array.from({ length: 10 }, (_, index) => ({
            nodeId: "stable" + index,
            backendDOMNodeId: 100 + index,
            role: { value: "StaticText" },
            name: { value: `Stable observation ${index}` },
          })),
        ],
      };
    if (method === "Page.captureScreenshot" && capture) await capture();
    return native(source, method, params);
  };
  f.router.start();
  f.router.bind(binding);
  f.open("lease");
  return {
    ...f,
    change(next) {
      if (Object.hasOwn(next, "name")) name = next.name;
      if (Object.hasOwn(next, "value")) value = next.value;
      if (Object.hasOwn(next, "nodes")) nodes = next.nodes;
      if (Object.hasOwn(next, "capture")) capture = next.capture;
    },
  };
}

test("AX text compares native values, keeps per-tab baselines and starts a full state after document or lease changes", async (t) => {
  const f = axTextFixture(t);
  const first = await f.call("ax.get");
  assert.match(await f.call("ax.get"), /No accessibility changes\./);
  assert.match(first, /Title: "One"/);
  assert.match(first, /Original value/);
  f.change({ name: "Changed action", value: "Changed value" });
  await f.call("ax.get", { mode: "screenshot" });
  await f.call("ax.snapshot");
  const delta = await f.call("ax.get");
  assert.match(delta, /^AX diff\n/);
  assert.match(delta, /Changed:\n~/);
  assert.match(delta, /Changed action/);
  assert.match(delta, /Changed value/);
  assert.doesNotMatch(delta, /Stable observation/);
  assert.match(
    await f.call("ax.get", { options: { disableDiffing: true } }),
    /^AX full\n/,
  );
  const observed = await f.chrome.debugger.sendCommand(
    { tabId: 1 },
    "Accessibility.getFullAXTree",
    {},
  );
  f.change({ nodes: [...observed.nodes].reverse() });
  assert.match(
    await f.call("ax.get"),
    /^AX full\n/,
    "A reordered native observation must not become a false unchanged tree.",
  );
  f.open("lease", "2");
  assert.match(await f.call("ax.get", {}, { id: "2" }), /^AX full\n/);
  assert.match(await f.call("ax.get"), /No accessibility changes\./);
  f.chrome.webNavigation.onCommitted.emit({
    tabId: 1,
    frameId: 0,
    documentId: "fresh-AX-document",
    url: "https://example.com/next",
  });
  assert.match(await f.call("ax.get"), /^AX full\n/);
  await f.router.endLease("lease");
  f.open("next");
  assert.match(await f.call("ax.get", {}, { leaseId: "next" }), /^AX full\n/);
  f.change({ nodes: [] });
  await f.call("ax.get", {}, { leaseId: "next" });
  assert.match(
    await f.call("ax.get", {}, { leaseId: "next" }),
    /No accessibility changes\./,
    "An empty native tree still reports an unchanged observation explicitly.",
  );
});

test("failed, cancelled, expired and stale combined AX observations never consume the previous text baseline", async (t) => {
  for (const mode of ["failed", "cancelled", "expired", "stale"])
    await t.test(mode, async (t) => {
      const f = axTextFixture(t);
      await f.call("ax.get");
      const stop = new AbortController();
      f.change({
        name: "Not yet observed action",
        async capture() {
          if (mode === "failed") throw new Error("Native capture failed");
          if (mode === "cancelled") stop.abort(new Error("Capture cancelled"));
          if (mode === "expired") await delay(20);
          if (mode === "stale")
            f.chrome.webNavigation.onCommitted.emit({
              tabId: 1,
              frameId: 0,
              documentId: "replaced-during-capture",
              url: "https://example.com/replaced",
            });
        },
      });
      await assert.rejects(
        f.call(
          "ax.get",
          { mode: "both" },
          { signal: stop.signal, budgetMs: mode === "expired" ? 5 : 1000 },
        ),
        mode === "stale"
          ? { code: "STALE_REF" }
          : mode === "expired"
            ? { code: "TIMEOUT" }
            : mode === "failed"
              ? /Native capture failed/
              : /Capture cancelled/,
      );
      const next = await f.call("ax.get");
      assert.match(next, mode === "stale" ? /^AX full\n/ : /^AX diff\n/);
      assert.match(next, /Not yet observed action/);
    });
});

test("AX text rejects oversized values and truncated trees without advancing its bounded baseline cache", async (t) => {
  const f = axTextFixture(t);
  await f.call("ax.get");
  f.change({ value: "x".repeat(60001) });
  await assert.rejects(f.call("ax.get"), { code: "OUTPUT_TOO_LARGE" });
  f.change({ value: "Original value" });
  assert.match(await f.call("ax.get"), /No accessibility changes\./);
  f.change({
    nodes: Array.from({ length: 20 }, (_, index) => ({
      nodeId: String(index),
      backendDOMNodeId: 1000 + index,
      role: { value: "StaticText" },
      name: { value: "x".repeat(4000) },
    })),
  });
  await assert.rejects(f.call("ax.get"), { code: "OUTPUT_TOO_LARGE" });
  f.change({ nodes: undefined });
  assert.match(await f.call("ax.get"), /No accessibility changes\./);
  for (let index = 0; index < 16; index++) {
    const created = await f.call(
      "tabs.new",
      { url: `https://example.com/baseline-${index}` },
      { id: null },
    );
    f.open("lease", created.id);
    await f.router.dispatch({
      ...binding,
      actionId: crypto.randomUUID(),
      operationId: crypto.randomUUID(),
      runId: "lease",
      leaseId: "lease",
      method: "ax.get",
      target: created.target,
      args: {},
      budgetMs: 1000,
    });
  }
  assert.match(await f.call("ax.get"), /^AX full\n/);
});

test("native AX indices retain the exact backend node and document and never rebind old numeric observations", async (t) => {
  const f = fixture(t);
  f.router.start();
  f.router.bind(binding);
  f.open("lease");
  const original = f.chrome.debugger.sendCommand;
  f.chrome.debugger.sendCommand = async (source, method, params) => {
    const result = await original(source, method, params);
    if (method === "Accessibility.getFullAXTree")
      return {
        nodes: [
          {
            nodeId: "root",
            backendDOMNodeId: 10,
            role: { value: "RootWebArea" },
            childIds: ["button"],
          },
          {
            nodeId: "button",
            backendDOMNodeId: 20,
            role: { value: "button" },
            name: { value: "Save" },
          },
        ],
      };
    if (method === "DOM.getBoxModel")
      return { model: { border: [10, 20, 30, 20, 30, 40, 10, 40] } };
    if (method === "DOM.resolveNode")
      return { object: { objectId: `native-${params.backendNodeId}` } };
    if (method === "Runtime.callFunctionOn") return { result: { value: true } };
    return result;
  };
  const first = await f.call("ax.snapshot");
  const index = first.nodes.find((node) => node.name === "Save").index;
  assert.equal(
    (await f.call("ax.snapshot")).nodes.find((node) => node.name === "Save")
      .index,
    index,
  );
  await f.call("ax.click", { element: index });
  assert.equal(
    f.calls.some(
      (value) =>
        value[0] === "debugger.sendCommand" &&
        value[2] === "DOM.getBoxModel" &&
        value[3].backendNodeId === 20,
    ),
    true,
  );
  assert.equal(
    f.calls.some(
      (value) =>
        value[0] === "debugger.sendCommand" &&
        value[2] === "Input.dispatchMouseEvent" &&
        value[3].type === "mousePressed" &&
        value[3].x === 20 &&
        value[3].y === 30,
    ),
    true,
  );
  await f.call("ax.setValue", { elementIndex: index, value: "actual input" });
  assert.equal(
    f.calls.some(
      (value) =>
        value[0] === "debugger.sendCommand" &&
        value[2] === "Runtime.releaseObject" &&
        value[3].objectId === "native-20",
    ),
    true,
  );
  const both = await f.call("ax.get", { mode: "both" });
  assert.match(both.state, /button "Save"/);
  assert.deepEqual([...both.screenshot], [3, 7, 9]);
  f.open("other", "2");
  await assert.rejects(
    f.call("ax.click", { element: index }, { leaseId: "other", id: "2" }),
    { code: "STALE_REF" },
  );
  f.chrome.webNavigation.onCommitted.emit({
    tabId: 1,
    frameId: 0,
    documentId: "new-doc",
    url: "https://example.com/new",
  });
  await assert.rejects(f.call("ax.click", { element: index }), {
    code: "STALE_REF",
  });
  const replacement = await f.call("ax.snapshot");
  assert.ok(
    replacement.nodes.find((node) => node.name === "Save").index > index,
  );
  assert.deepEqual(
    f.calls
      .filter((value) => value[0] === "scripting.executeScript")
      .map((value) => value[1].args[0].command),
    [
      "readyState",
      "pointerEnvironment",
      "inputReceipt",
      "inputReceipt",
      "inputReceipt",
      "readyState",
    ],
    "AX node identity stays native; default screenshots need no additional pixel-ratio probe.",
  );
});

test("load-state waits distinguish DOM readiness from load and require the actual main-frame network-idle event", async (t) => {
  const f = fixture(t);
  f.router.start();
  f.router.bind(binding);
  f.open("lease");
  let readyState = "interactive";
  f.chrome.scripting.executeScript = async (input) => {
    f.calls.push(["scripting.executeScript", input]);
    return [{ result: { ok: true, value: readyState } }];
  };
  await f.call("playwright.waitForLoadState", {
    options: { state: "domcontentloaded" },
  });
  let loaded = false;
  const load = f
    .call("playwright.waitForLoadState", { options: { state: "load" } })
    .then(() => {
      loaded = true;
    });
  await delay(5);
  assert.equal(loaded, false);
  readyState = "complete";
  await load;
  const original = f.chrome.debugger.sendCommand,
    armed = Promise.withResolvers();
  f.chrome.debugger.sendCommand = async (source, method, params) => {
    const result = await original(source, method, params);
    if (method === "Page.getFrameTree")
      return { frameTree: { frame: { id: "main-frame" } } };
    if (method === "Page.setLifecycleEventsEnabled") armed.resolve();
    return result;
  };
  let idle = false;
  const wait = f
    .call("playwright.waitForLoadState", { options: { state: "networkidle" } })
    .then(() => {
      idle = true;
    });
  await armed.promise;
  f.chrome.debugger.onEvent.emit({ tabId: 1 }, "Page.lifecycleEvent", {
    name: "networkIdle",
    frameId: "child-frame",
  });
  await delay(5);
  assert.equal(idle, false);
  f.chrome.debugger.onEvent.emit({ tabId: 1 }, "Page.lifecycleEvent", {
    name: "networkIdle",
    frameId: "main-frame",
  });
  await wait;
  assert.equal(idle, true);
});

test("load-state waits survive a native document transition but reject an empty result from a settled page", async (t) => {
  const f = fixture(t);
  f.router.start();
  f.router.bind(binding);
  f.open("lease");
  const get = f.chrome.tabs.get;
  let loading = true,
    reads = 0;
  f.chrome.tabs.get = async (id) => ({
    ...(await get(id)),
    status: loading ? "loading" : "complete",
  });
  f.chrome.scripting.executeScript = async () => {
    reads++;
    if (reads === 1) return [];
    loading = false;
    return [{ result: { ok: true, value: "interactive" } }];
  };
  await f.call("playwright.waitForLoadState", {
    options: { state: "domcontentloaded" },
  });
  assert.equal(reads, 2);
  f.chrome.scripting.executeScript = async () => [];
  await assert.rejects(
    f.call("playwright.waitForLoadState", { options: { state: "load" } }),
    { code: "INVALID_TARGET" },
  );
});

test("load-state waits do not accept the old ready document before a pending navigation commits and remain cancellable", async (t) => {
  const f = fixture(t);
  f.router.start();
  f.router.bind(binding);
  f.open("lease");
  const get = f.chrome.tabs.get,
    observed = Promise.withResolvers();
  let pending = true,
    reads = 0,
    loaded = false;
  f.chrome.tabs.get = async (id) => {
    const tab = await get(id);
    if (pending) {
      observed.resolve();
      return { ...tab, pendingUrl: "https://example.com/next" };
    }
    return tab;
  };
  f.chrome.scripting.executeScript = async () => {
    observed.resolve();
    reads++;
    return [{ result: { ok: true, value: "complete" } }];
  };
  const loading = f
    .call("playwright.waitForLoadState", { options: { state: "load" } })
    .then(() => {
      loaded = true;
    });
  await observed.promise;
  await delay(0);
  assert.equal(loaded, false);
  assert.equal(reads, 0);
  pending = false;
  await loading;
  assert.equal(reads, 1);
  pending = true;
  const entered = Promise.withResolvers();
  f.chrome.tabs.get = async (id) => {
    entered.resolve();
    return { ...(await get(id)), pendingUrl: "https://example.com/later" };
  };
  const stop = new AbortController(),
    waiting = f.call(
      "playwright.waitForLoadState",
      { options: { state: "load" } },
      { signal: stop.signal },
    );
  const rejected = assert.rejects(waiting, { name: "AbortError" });
  await entered.promise;
  stop.abort();
  await rejected;
  assert.equal(reads, 1);
});

test("native name-only WebMCP discovery is supported but invocation requires explicit name binding", async (t) => {
  const f = fixture(t);
  f.router.start();
  f.router.bind(binding);
  f.open("lease");
  const original = f.chrome.debugger.sendCommand;
  const tool = {
    name: "submit",
    description: "A real pre-toolId protocol descriptor",
    frameId: "main-frame",
    inputSchema: { type: "object" },
  };
  let invokes = 0;
  f.chrome.debugger.sendCommand = async (source, method, params) => {
    const result = await original(source, method, params);
    if (method === "WebMCP.enable")
      f.chrome.debugger.onEvent.emit(source, "WebMCP.toolsAdded", {
        tools: [tool],
      });
    if (method === "WebMCP.invokeTool") {
      invokes++;
      assert.deepEqual(params, {
        frameId: "main-frame", toolName: "submit", input: {},
      });
      const invocationId = "name-invocation-" + invokes;
      queueMicrotask(() => f.chrome.debugger.onEvent.emit(source, "WebMCP.toolResponded", {
        invocationId, status: "Completed", output: "ok",
      }));
      return { invocationId };
    }
    return result;
  };
  const info = await f.call("capabilities.tabGet", { id: "webmcp" });
  assert.equal(info.supported, true);
  const discovered = (await f.call("webmcp.fetchTools")).tools[0];
  assert.equal(discovered.invocationBinding, "name");
  const input = { name: "submit", args: {}, tool: discovered };
  await assert.rejects(f.call("webmcp.invokeTool", input), {
    code: "CAPABILITY_NOT_ALLOWED",
  });
  assert.equal(invokes, 0);
  assert.equal(await f.call("webmcp.invokeTool", { ...input, binding: "name" }), "ok");
  // Even an identical replacement invalidates the previous observation.
  f.chrome.debugger.onEvent.emit({ tabId: 1 }, "WebMCP.toolsRemoved", {
    tools: [{ name: tool.name, frameId: tool.frameId }],
  });
  f.chrome.debugger.onEvent.emit({ tabId: 1 }, "WebMCP.toolsAdded", { tools: [tool] });
  await assert.rejects(f.call("webmcp.invokeTool", { ...input, binding: "name" }), {
    code: "STALE_REGISTRATION",
  });
  assert.equal(invokes, 1);
});

test("WebMCP discovery binds exact native registration IDs and cancellation targets only the original invocation", async (t) => {
  const f = fixture(t);
  f.router.start();
  f.router.bind(binding);
  f.open("lease");
  let nativeToolId = "registration-one",
    shouldComplete = true,
    invocationSequence = 0;
  const original = f.chrome.debugger.sendCommand,
    invoked = Promise.withResolvers();
  const nativeTool = () => ({
    toolId: nativeToolId,
    frameId: "main-frame",
    name: "submit",
    description: "Submit the visible form",
    inputSchema: {
      type: "object",
      properties: { value: { type: "string" } },
      required: ["value"],
    },
  });
  f.chrome.debugger.sendCommand = async (source, method, params) => {
    const result = await original(source, method, params);
    if (method === "WebMCP.enable")
      f.chrome.debugger.onEvent.emit(source, "WebMCP.toolsAdded", {
        tools: [nativeTool()],
      });
    if (method === "WebMCP.invokeTool") {
      assert.equal(params.toolName, undefined);
      assert.equal(params.toolId, nativeToolId);
      const invocationId = `invocation-${++invocationSequence}`;
      if (shouldComplete)
        queueMicrotask(() =>
          f.chrome.debugger.onEvent.emit(source, "WebMCP.toolResponded", {
            invocationId,
            status: "Completed",
            output: { value: params.input.value },
          }),
        );
      invoked.resolve(invocationId);
      return { invocationId };
    }
    return result;
  };
  const discovery = await f.call("webmcp.fetchTools"),
    observed = discovery.tools[0];
  assert.equal(
    (await f.call("capabilities.tabGet", { id: "webmcp" })).supported,
    true,
  );
  assert.equal(
    (await f.call("webmcp.fetchTools")).registrationRevision,
    discovery.registrationRevision,
  );
  assert.equal(observed.registrationRevision, discovery.registrationRevision);
  assert.deepEqual(
    await f.call("webmcp.invokeTool", {
      name: "submit",
      args: { value: "one" },
      tool: {
        ...observed,
        inputSchema: {
          required: ["value"],
          properties: { value: { type: "string" } },
          type: "object",
        },
      },
    }),
    { value: "one" },
  );
  f.chrome.debugger.onEvent.emit({ tabId: 1 }, "WebMCP.toolsRemoved", {
    tools: [{ toolId: nativeToolId }],
  });
  nativeToolId = "registration-two";
  f.chrome.debugger.onEvent.emit({ tabId: 1 }, "WebMCP.toolsAdded", {
    tools: [nativeTool()],
  });
  const before = invocationSequence;
  await assert.rejects(
    f.call("webmcp.invokeTool", {
      name: "submit",
      args: { value: "stale" },
      tool: observed,
    }),
    { code: "STALE_REGISTRATION" },
  );
  assert.equal(invocationSequence, before);
  const replacement = (await f.call("webmcp.listTools"))[0];
  assert.notEqual(
    replacement.registrationRevision,
    observed.registrationRevision,
  );
  shouldComplete = false;
  const stop = new AbortController(),
    pending = f.call(
      "webmcp.invokeTool",
      { name: "submit", args: { value: "two" }, tool: replacement },
      { signal: stop.signal },
    );
  const rejected = assert.rejects(pending, { name: "AbortError" });
  while (invocationSequence < 2) await delay(0);
  stop.abort();
  await rejected;
  assert.equal(
    f.calls.some(
      (value) =>
        value[0] === "debugger.sendCommand" &&
        value[2] === "WebMCP.cancelInvocation" &&
        value[3].invocationId === "invocation-2",
    ),
    true,
  );
  f.chrome.webNavigation.onCommitted.emit({
    tabId: 1,
    frameId: 0,
    documentId: "replacement",
    url: "https://example.com/replacement",
  });
  await assert.rejects(
    f.call("webmcp.invokeTool", {
      name: "submit",
      args: { value: "old-doc" },
      tool: replacement,
    }),
    { code: "STALE_REGISTRATION" },
  );
  f.open("unavailable", "2");
  f.chrome.debugger.sendCommand = async (source, method, params) => {
    if (method === "WebMCP.enable")
      throw new Error("WebMCP.enable method wasn't found");
    return original(source, method, params);
  };
  await assert.rejects(
    f.call("webmcp.listTools", {}, { leaseId: "unavailable", id: "2" }),
    { code: "CAPABILITY_NOT_ALLOWED" },
  );
});

test("WebMCP committed navigation settles the original invocation as unknown across native acknowledgement and response races", async (t) => {
  for (const phase of ["pending", "before-ack", "completed-event-race"]) await t.test(phase, async t => {
    const f = fixture(t);
    f.router.start(); f.router.bind(binding); f.open("lease");
    const entered = Promise.withResolvers(), acknowledgement = Promise.withResolvers();
    const native = f.chrome.debugger.sendCommand;
    let invokes = 0;
    f.chrome.debugger.sendCommand = async (source, method, params) => {
      const result = await native(source, method, params);
      if (method === "WebMCP.enable") f.chrome.debugger.onEvent.emit(source, "WebMCP.toolsAdded", { tools: [
        { toolId: "owned-registration", frameId: "main-frame", name: "owned", description: "Owned test tool", inputSchema: { type: "object" } },
      ] });
      if (method === "WebMCP.invokeTool") {
        const invocationId = `owned-invocation-${++invokes}`;
        entered.resolve();
        if (invokes === 1 && phase === "before-ack") await acknowledgement.promise;
        if (invokes === 2) queueMicrotask(() => f.chrome.debugger.onEvent.emit(source, "WebMCP.toolResponded", {
          invocationId, status: "Completed", output: "fresh-document-result",
        }));
        return { invocationId };
      }
      return result;
    };
    const tool = (await f.call("webmcp.fetchTools")).tools[0];
    const original = f.call("webmcp.invokeTool", { name: "owned", args: {}, tool });
    const rejected = assert.rejects(original, { code: "UNKNOWN_RESULT", dispatched: true, effect: "unknown" });
    await entered.promise;
    if (phase !== "before-ack") await delay(0);
    if (phase === "completed-event-race") f.chrome.debugger.onEvent.emit({ tabId: 1 }, "WebMCP.toolResponded", {
      invocationId: "owned-invocation-1", status: "Completed", output: "must-not-return-after-commit",
    });
    f.chrome.webNavigation.onCommitted.emit({ tabId: 1, frameId: 0, documentId: "replacement-document", url: "https://example.com/replacement" });
    acknowledgement.resolve();
    await rejected;
    f.chrome.debugger.onEvent.emit({ tabId: 1 }, "WebMCP.toolResponded", {
      invocationId: "owned-invocation-1", status: "Completed", output: "late-old-result",
    });
    await assert.rejects(f.call("webmcp.invokeTool", { name: "owned", args: {}, tool }), { code: "STALE_REGISTRATION" });
    assert.equal(invokes, 1, "Navigation and stale bindings must not replay the tool.");
    const current = (await f.call("webmcp.fetchTools")).tools[0];
    assert.equal(await f.call("webmcp.invokeTool", { name: "owned", args: {}, tool: current }), "fresh-document-result");
    assert.equal(invokes, 2, "Only the explicitly requested new-document invocation may run.");
    assert.equal((await f.router.endLease("lease")).closed, true);
  });
});

test("WebMCP same-document and unrelated subframe navigation keep the accepted invocation active", async t => {
  const f = fixture(t);
  f.router.start(); f.router.bind(binding); f.open("lease");
  const entered = Promise.withResolvers(), native = f.chrome.debugger.sendCommand;
  f.chrome.debugger.sendCommand = async (source, method, params) => {
    const result = await native(source, method, params);
    if (method === "WebMCP.enable") f.chrome.debugger.onEvent.emit(source, "WebMCP.toolsAdded", { tools: [
      { toolId: "stable-registration", frameId: "main-frame", name: "owned", description: "Owned test tool", inputSchema: { type: "object" } },
    ] });
    if (method === "WebMCP.invokeTool") { entered.resolve(); return { invocationId: "stable-invocation" }; }
    return result;
  };
  const tool = (await f.call("webmcp.fetchTools")).tools[0];
  const pending = f.call("webmcp.invokeTool", { name: "owned", args: {}, tool });
  await entered.promise; await delay(0);
  f.chrome.webNavigation.onHistoryStateUpdated.emit({ tabId: 1, frameId: 0, url: "https://example.com/path#same-document" });
  f.chrome.webNavigation.onCommitted.emit({ tabId: 1, frameId: 1, documentId: "unrelated-child", url: "https://example.com/child" });
  f.chrome.debugger.onEvent.emit({ tabId: 1 }, "WebMCP.toolResponded", { invocationId: "stable-invocation", status: "Completed", output: "same-document-result" });
  assert.equal(await pending, "same-document-result");
  assert.equal((await f.call("webmcp.fetchTools")).tools[0].documentRevision, tool.documentRevision);
});

test("WebMCP handoff and resume cannot revive an old control epoch or its late response", async t => {
  const f = fixture(t);
  f.router.start(); f.router.bind(binding); f.open("lease");
  const old = (await f.call("tabs.get", { id: "1" })).target;
  const invoke = (target, method, args = {}) => f.router.dispatch({
    ...binding, actionId: crypto.randomUUID(), operationId: crypto.randomUUID(), leaseId: "lease", runId: "lease",
    target, method, args: { target, ...args }, budgetMs: 1000,
  });
  const entered = Promise.withResolvers(), native = f.chrome.debugger.sendCommand;
  let invokes = 0;
  f.chrome.debugger.sendCommand = async (source, method, params) => {
    const result = await native(source, method, params);
    if (method === "WebMCP.enable") f.chrome.debugger.onEvent.emit(source, "WebMCP.toolsAdded", { tools: [
      { toolId: "epoch-registration", frameId: "main-frame", name: "owned", description: "Owned test tool", inputSchema: { type: "object" } },
    ] });
    if (method === "WebMCP.invokeTool") {
      const invocationId = `epoch-invocation-${++invokes}`;
      entered.resolve();
      if (invokes === 2) queueMicrotask(() => f.chrome.debugger.onEvent.emit(source, "WebMCP.toolResponded", { invocationId, status: "Completed", output: "new-epoch-result" }));
      return { invocationId };
    }
    return result;
  };
  const tool = (await invoke(old, "webmcp.fetchTools")).tools[0];
  const original = invoke(old, "webmcp.invokeTool", { name: "owned", args: {}, tool });
  const rejected = assert.rejects(original, { code: "UNKNOWN_RESULT", effect: "unknown" });
  await entered.promise; await delay(0);
  await invoke(old, "tab.markHandoff"); await rejected;
  f.chrome.webNavigation.getAllFrames = async ({ tabId }) => [{ frameId: 0, documentId: "same-native-document", url: (await f.chrome.tabs.get(tabId)).url }];
  const resumed = await invoke(old, "tab.resumeUserControl");
  assert.notEqual(resumed.target.controlEpoch, old.controlEpoch);
  await assert.rejects(invoke(old, "webmcp.invokeTool", { name: "owned", args: {}, tool }), { code: "STALE_REF" });
  const current = (await invoke(resumed.target, "webmcp.fetchTools")).tools[0];
  f.chrome.debugger.onEvent.emit({ tabId: 1 }, "WebMCP.toolResponded", { invocationId: "epoch-invocation-1", status: "Completed", output: "late-old-epoch" });
  assert.equal(await invoke(resumed.target, "webmcp.invokeTool", { name: "owned", args: {}, tool: current }), "new-epoch-result");
  assert.equal(invokes, 2);
});

test("file batches are fully validated before one exact native input mutation and chooser observations cannot target replacements", async (t) => {
  const f = fixture(t);
  f.router.start();
  f.router.bind(binding);
  f.open("lease");
  let multiple = true;
  const original = f.chrome.debugger.sendCommand;
  f.chrome.debugger.sendCommand = async (source, method, params) => {
    const result = await original(source, method, params);
    if (method === "DOM.describeNode")
      return {
        node: {
          backendNodeId: 87,
          nodeName: "INPUT",
          attributes: ["type", "file", ...(multiple ? ["multiple", ""] : [])],
        },
      };
    return result;
  };
  const arm = await f.call("waiters.arm", {
    event: "filechooser",
    timeoutMs: 1000,
  });
  f.chrome.debugger.onEvent.emit({ tabId: 1 }, "Page.fileChooserOpened", {
    backendNodeId: 87,
    mode: "selectMultiple",
  });
  const chooser = await f.call("waiters.get", { id: arm.id });
  const file = {
    path: "/tmp/private-prepared/one.txt",
    name: "one.txt",
    mimeType: "text/plain",
  };
  const calls = () =>
    f.calls.filter(
      (value) =>
        value[0] === "debugger.sendCommand" &&
        value[2] === "DOM.setFileInputFiles",
    );
  await assert.rejects(
    f.call("fileChoosers.setFiles", {
      ...chooser,
      files: [file, { path: "relative.txt", name: "two.txt" }],
    }),
    { code: "INVALID_ARGUMENT" },
  );
  assert.equal(calls().length, 0);
  await f.call("fileChoosers.setFiles", {
    ...chooser,
    files: [
      file,
      { ...file, path: "/tmp/private-prepared/two.txt", name: "two.txt" },
    ],
  });
  assert.equal(calls().length, 1);
  assert.deepEqual(calls()[0][3], {
    backendNodeId: 87,
    files: [file.path, "/tmp/private-prepared/two.txt"],
  });
  await assert.rejects(
    f.call("fileChoosers.setFiles", { ...chooser, files: [] }),
    { code: "STALE_REF" },
  );
  const single = await f.call("waiters.arm", {
    event: "filechooser",
    timeoutMs: 1000,
  });
  f.chrome.debugger.onEvent.emit({ tabId: 1 }, "Page.fileChooserOpened", {
    backendNodeId: 87,
    mode: "selectSingle",
  });
  const observed = await f.call("waiters.get", { id: single.id });
  multiple = false;
  await assert.rejects(
    f.call("fileChoosers.setFiles", { ...observed, files: [file, file] }),
    { code: "INVALID_ARGUMENT" },
  );
  assert.equal(calls().length, 1);
  f.chrome.webNavigation.onCommitted.emit({
    tabId: 1,
    frameId: 0,
    documentId: "new-upload-doc",
    url: "https://example.com/new",
  });
  await assert.rejects(
    f.call("fileChoosers.setFiles", { ...observed, files: [] }),
    { code: "STALE_REF" },
  );
  assert.equal(calls().length, 1);
});

test("tab.setFiles resolves the opaque ref in the exact extension isolated world and releases only its temporary native object", async (t) => {
  const f = fixture(t);
  f.router.start();
  f.router.bind(binding);
  f.open("lease");
  const original = f.chrome.debugger.sendCommand;
  f.chrome.scripting.executeScript = async (input) => {
    f.calls.push(["scripting.executeScript", input]);
    return [{ result: { ok: true, value: { multiple: false } } }];
  };
  f.chrome.debugger.sendCommand = async (source, method, params) => {
    const result = await original(source, method, params);
    if (method === "Runtime.enable")
      for (const context of [
        {
          id: 3,
          origin: "https://page.example",
          auxData: { isDefault: true, frameId: "main" },
        },
        {
          id: 4,
          origin: `chrome-extension://${f.chrome.runtime.id}`,
          auxData: { isDefault: false, frameId: "main" },
        },
      ])
        f.chrome.debugger.onEvent.emit(
          source,
          "Runtime.executionContextCreated",
          { context },
        );
    if (method === "Page.getFrameTree")
      return { frameTree: { frame: { id: "main" } } };
    if (method === "Runtime.evaluate") {
      assert.equal(params.contextId, 4);
      assert.match(params.expression, /nexum.browser.document.v1/);
      assert.match(params.expression, /r_lease_1_original/);
      return { result: { objectId: "original-file-node", subtype: "node" } };
    }
    if (method === "DOM.describeNode") {
      assert.deepEqual(params, { objectId: "original-file-node" });
      return {
        node: {
          backendNodeId: 87,
          nodeName: "INPUT",
          attributes: ["type", "file"],
        },
      };
    }
    return result;
  };
  const result = await f.call("tab.setFiles", {
    ref: "r_lease_1_original",
    files: [{ path: "/tmp/private-prepared/one.txt", name: "one.txt" }],
  });
  assert.equal(result.ok, true);
  assert.equal(
    f.calls.filter(
      (value) =>
        value[0] === "debugger.sendCommand" &&
        value[2] === "DOM.setFileInputFiles",
    ).length,
    1,
  );
  assert.equal(
    f.calls.some(
      (value) =>
        value[0] === "debugger.sendCommand" &&
        value[2] === "Runtime.releaseObject" &&
        value[3].objectId === "original-file-node",
    ),
    true,
  );
});

test("worker recovery releases journaled native input without replay and a real user detach preserves unknown input effects", async (t) => {
  const snapshots = [],
    f = fixture(t, {
      persistOwned: async (records) => snapshots.push(structuredClone(records)),
    });
  f.router.start();
  f.router.bind(binding);
  f.open("lease");
  const original = f.chrome.debugger.sendCommand;
  f.chrome.debugger.sendCommand = async (source, method, params) => {
    if (method === "Input.dispatchKeyEvent" && params.type === "keyDown") {
      assert.equal(snapshots.at(-1)[0].keys[0].params.key, "Shift");
      assert.equal(
        Object.hasOwn(snapshots.at(-1)[0].keys[0].params, "text"),
        false,
      );
    }
    return original(source, method, params);
  };
  await f.call("tab.keyboardDown", { key: "Shift" });
  const saved = snapshots.at(-1),
    before = f.calls.length;
  const recovered = createBrowserRouter(f.chrome);
  recovered.start();
  const receipts = await recovered.recoverOwnedControls(saved);
  assert.equal(receipts[0].receipt.closed, true);
  assert.equal(receipts[0].receipt.unconfirmedControls, undefined);
  const recoveryInput = f.calls
    .slice(before)
    .filter(
      (value) =>
        value[0] === "debugger.sendCommand" &&
        value[2] === "Input.dispatchKeyEvent",
    );
  assert.equal(recoveryInput.length, 1);
  assert.equal(recoveryInput[0][3].type, "keyUp");
  assert.equal(recoveryInput[0][3].key, "Shift");
  await recovered.dispose();
  const g = fixture(t, {
    persistOwned: async (records) => snapshots.push(structuredClone(records)),
  });
  g.router.start();
  g.router.bind(binding);
  g.open("lease");
  await g.call("tab.keyboardDown", { key: "Shift" });
  g.attached.delete(1);
  const count = g.calls.length;
  g.chrome.debugger.onDetach.emit({ tabId: 1 }, "canceled_by_user");
  const receipt = await g.router.endLease("lease");
  assert.equal(receipt.closed, true);
  assert.equal(receipt.unconfirmedControls, true);
  assert.equal(
    g.calls
      .slice(count)
      .some(
        (value) =>
          value[0] === "debugger.attach" || value[0] === "debugger.sendCommand",
      ),
    false,
  );
  assert.deepEqual(snapshots.at(-1), []);
});

test("browser viewport resolves and claims the actual selected tab and valid long event waiters retain only their own timer", async (t) => {
  const f = fixture(t);
  f.router.start();
  f.router.bind(binding);
  f.open("lease", null);
  const viewport = await f.call(
    "viewport.set",
    { options: { width: 1000, height: 700 } },
    { id: null },
  );
  assert.equal(viewport.target.tabId, "1");
  assert.equal(
    f.calls.some(
      (value) =>
        value[0] === "debugger.sendCommand" &&
        value[1].tabId === 1 &&
        value[2] === "Emulation.setDeviceMetricsOverride",
    ),
    true,
  );
  assert.throws(() => f.open("other", "1"), { code: "TAB_ALREADY_CLAIMED" });
  const waiter = await f.call("waiters.arm", {
    event: "download",
    timeoutMs: 2147483647,
  });
  assert.ok(waiter.expiresAt > Date.now() + 86400000);
  await f.call("waiters.cancel", { id: waiter.id });
  await f.call("tab.resetViewport");
  await f.router.endLease("lease");
  assert.equal(f.attached.size, 0);
});

test("only the actual synchronous pre-admission failure can prove a rejected lease closed, never an existing target expansion", async (t) => {
  const f = fixture(t);
  f.router.start();
  f.router.bind(binding);
  f.open("owner", "1");
  f.open("other", "2");
  let failure;
  try {
    f.router.openLease({
      ...binding,
      leaseId: "new",
      runId: "new-run",
      operationId: "new-open",
      target: f.target("1"),
    });
  } catch (cause) {
    failure = cause;
  }
  const receipt = f.router.rejectedLeaseOpen(failure);
  assert.equal(receipt.rejected, true);
  assert.equal(receipt.closed, true);
  assert.equal(receipt.code, "TAB_ALREADY_CLAIMED");
  assert.equal(receipt.operationId, "new-open");
  assert.equal(f.calls.length, 0);
  assert.equal(
    f.router.rejectedLeaseOpen(Object.assign(new Error("fake"), receipt)),
    null,
  );
  let expansion;
  try {
    f.router.openLease({
      ...binding,
      leaseId: "other",
      runId: "other",
      operationId: "expand",
      target: f.target("1"),
    });
  } catch (cause) {
    expansion = cause;
  }
  assert.equal(expansion.code, "TAB_ALREADY_CLAIMED");
  assert.equal(f.router.rejectedLeaseOpen(expansion), null);
  assert.equal(
    await f.call("tab.title", {}, { leaseId: "other", id: "2" }),
    "Two",
  );
});

test("a natively rejected raw mouse move preserves the last finite release coordinates and does not prevent lease cleanup", async (t) => {
  const f = fixture(t);
  f.router.start();
  f.router.bind(binding);
  f.open("lease");
  const original = f.chrome.debugger.sendCommand;
  f.chrome.debugger.sendCommand = async (source, method, params) => {
    const result = await original(source, method, params);
    if (
      method === "Input.dispatchMouseEvent" &&
      (!Number.isFinite(params.x) || !Number.isFinite(params.y))
    )
      throw new Error("Invalid native mouse coordinates");
    return result;
  };
  await f.call("cdp.send", {
    method: "Input.dispatchMouseEvent",
    params: { type: "mousePressed", button: "left", x: 10, y: 20 },
  });
  await f.call("cdp.send", {
    method: "Input.dispatchMouseEvent",
    params: { type: "mouseMoved", x: 30, y: 40 },
  });
  await assert.rejects(
    f.call("cdp.send", {
      method: "Input.dispatchMouseEvent",
      params: { type: "mouseMoved", x: 999 },
    }),
    /Invalid native mouse coordinates/,
  );
  assert.equal(
    f.calls.some(
      (value) =>
        value[0] === "debugger.sendCommand" &&
        value[2] === "Input.dispatchMouseEvent" &&
        value[3].type === "mouseMoved" &&
        value[3].x === 999,
    ),
    true,
  );
  const receipt = await f.router.endLease("lease");
  assert.equal(receipt.closed, true);
  const released = f.calls.find(
    (value) =>
      value[0] === "debugger.sendCommand" &&
      value[2] === "Input.dispatchMouseEvent" &&
      value[3].type === "mouseReleased",
  );
  assert.equal(released[3].x, 30);
  assert.equal(released[3].y, 40);
  assert.equal(f.attached.size, 0);
  f.open("next-owner");
});

test("AX secondary actions are exposed from the exact native observation, checked again before input, and confirmed by native state", async (t) => {
  const f = fixture(t);
  f.router.start();
  f.router.bind(binding);
  f.open("lease");
  let expanded = false;
  const node = () => ({
    nodeId: "details",
    backendDOMNodeId: 20,
    role: { value: "button" },
    name: { value: "Details" },
    properties: [{ name: "expanded", value: { value: expanded } }],
  });
  const original = f.chrome.debugger.sendCommand;
  f.chrome.debugger.sendCommand = async (source, method, params) => {
    const result = await original(source, method, params);
    if (
      [
        "Accessibility.getFullAXTree",
        "Accessibility.getPartialAXTree",
      ].includes(method)
    )
      return { nodes: [node()] };
    if (method === "DOM.getBoxModel")
      return { model: { border: [0, 0, 40, 0, 40, 20, 0, 20] } };
    if (
      method === "Input.dispatchMouseEvent" &&
      params.type === "mouseReleased"
    )
      expanded = !expanded;
    return result;
  };
  assert.match(await f.call("ax.get"), /actions: Expand/);
  const index = (await f.call("ax.snapshot")).nodes[0].index;
  await assert.rejects(
    f.call("ax.performSecondaryAction", {
      elementIndex: index,
      action: "Collapse",
    }),
    { code: "INVALID_ARGUMENT" },
  );
  assert.equal(
    f.calls.some(
      (call) =>
        call[0] === "debugger.sendCommand" &&
        call[2] === "Input.dispatchMouseEvent",
    ),
    false,
  );
  await f.call("ax.performSecondaryAction", {
    elementIndex: index,
    action: "Expand",
  });
  assert.equal(expanded, true);
  await assert.rejects(
    f.call("ax.performSecondaryAction", {
      elementIndex: index,
      action: "Expand",
    }),
    { code: "STALE_REF" },
  );
  assert.match(await f.call("ax.get"), /actions: Collapse/);
  await f.call("ax.performSecondaryAction", {
    elementIndex: index,
    action: "Collapse",
  });
  assert.equal(expanded, false);
});

test("capability metadata uses current native permissions and target probes and does not report unavailable native APIs as supported", async (t) => {
  const f = fixture(t);
  f.router.start();
  f.router.bind(binding);
  f.open("lease", null);
  let granted = true,
    canEmulate = true,
    debuggerDenied = false;
  f.chrome.permissions = {
    async contains(input) {
      assert.deepEqual(input.permissions, ["tabs", "tabGroups", "bookmarks"]);
      return granted;
    },
  };
  f.chrome.tabGroups = {
    async query() {
      return [];
    },
  };
  f.chrome.bookmarks.search = async () => [];
  const original = f.chrome.debugger.sendCommand;
  f.chrome.debugger.sendCommand = async (source, method, params) => {
    if (debuggerDenied && method === "Runtime.enable")
      throw new Error("native error contains secret page text");
    if (method === "WebMCP.enable")
      throw new Error("WebMCP.enable method wasn't found");
    const response = await original(source, method, params);
    return method === "Emulation.canEmulate"
      ? { result: canEmulate }
      : response;
  };
  const available = await f.call(
    "capabilities.browserGet",
    { id: "management" },
    { id: null },
  );
  assert.equal(available.supported, true);
  granted = false;
  const denied = await f.call(
    "capabilities.browserGet",
    { id: "management" },
    { id: null },
  );
  assert.equal(denied.supported, false);
  assert.notEqual(denied.revision, available.revision);
  assert.equal(
    (await f.call("capabilities.browserGet", { id: "viewport" }, { id: null }))
      .supported,
    true,
  );
  canEmulate = false;
  assert.equal(
    (await f.call("capabilities.browserGet", { id: "viewport" }, { id: null }))
      .supported,
    false,
  );
  const list = await f.call("capabilities.tabList");
  assert.equal(list.find((value) => value.id === "cdp").supported, true);
  assert.equal(list.find((value) => value.id === "webmcp").supported, false);
  assert.equal(
    list.find((value) => value.id === "pageAssets").supported,
    false,
  );
  debuggerDenied = true;
  const blocked = await f.call("capabilities.tabGet", { id: "cdp" });
  assert.equal(blocked.supported, false);
  assert.equal(blocked.reason.includes("secret"), false);
  await assert.rejects(f.call("capabilities.tabGet", { id: "invented" }), {
    code: "CAPABILITY_NOT_ALLOWED",
  });
});

test("resuming explicit handoff publishes a new control epoch without reviving old facades, event tokens or foreign native control", async (t) => {
  const f = fixture(t);
  f.router.start();
  f.router.bind(binding);
  f.open("lease", "1");
  f.open("lease", "2");
  const old = (await f.call("tabs.get", { id: "1" })).target;
  assert.equal(typeof old.controlEpoch, "string");
  const invoke = (target, method, args = {}) =>
    f.router.dispatch({
      ...binding,
      actionId: crypto.randomUUID(),
      operationId: crypto.randomUUID(),
      leaseId: "lease",
      runId: "lease",
      target,
      method,
      args: { target, ...args },
      budgetMs: 1000,
    });
  assert.equal(await invoke(old, "tab.title"), "One");
  await assert.rejects(f.call("tab.title"), { code: "STALE_REF" });
  const waiter = await invoke(old, "waiters.arm", {
    event: "download",
    timeoutMs: 1000,
  });
  f.chrome.debugger.onEvent.emit({ tabId: 1 }, "Page.downloadWillBegin", {
    guid: "before-resume",
    url: "https://example.com/file",
    suggestedFilename: "old.txt",
  });
  assert.equal(
    (await invoke(old, "waiters.get", { id: waiter.id })).target.controlEpoch,
    old.controlEpoch,
  );
  const cursor = await invoke(old, "cdp.cursor");
  await invoke(old, "tab.markHandoff");
  assert.equal(await f.call("tab.title", {}, { id: "2" }), "Two");
  f.attached.add(1);
  await assert.rejects(invoke(old, "tab.resumeUserControl"), {
    code: "CDP_DISCONNECTED",
  });
  f.attached.delete(1);
  f.open("other", "1");
  await assert.rejects(invoke(old, "tab.resumeUserControl"), {
    code: "TAB_ALREADY_CLAIMED",
  });
  await f.router.endLease("other");
  f.chrome.webNavigation.getAllFrames = async ({ tabId }) => [
    {
      frameId: 0,
      documentId: "current-native-document",
      url: (await f.chrome.tabs.get(tabId)).url,
    },
  ];
  const resumed = await invoke(old, "tab.resumeUserControl");
  assert.equal(resumed.resumed, true);
  assert.notEqual(resumed.target.controlEpoch, old.controlEpoch);
  assert.equal(resumed.document.documentId, "current-native-document");
  assert.equal(f.attached.has(1), false);
  await assert.rejects(invoke(old, "tab.title"), { code: "STALE_REF" });
  await assert.rejects(
    invoke({ ...old, controlEpoch: undefined }, "tab.title"),
    { code: "STALE_REF" },
  );
  const fresh = (await f.call("tabs.get", { id: "1" })).target;
  assert.equal(fresh.controlEpoch, resumed.target.controlEpoch);
  assert.equal(await invoke(fresh, "tab.title"), "One");
  await assert.rejects(invoke(fresh, "waiters.get", { id: waiter.id }), {
    code: "WAITER_GONE",
  });
  await assert.rejects(invoke(fresh, "cdp.events", { cursor }), {
    code: "STALE_REF",
  });
  assert.deepEqual(await invoke(fresh, "tab.downloads"), []);
  await assert.rejects(
    invoke(fresh, "downloads.path", { downloadId: "before-resume" }),
    { code: "FILE_UNAVAILABLE" },
  );
});

test("implicit select labels exclude the control's own options; explicit and ARIA labels still work", async () => {
  const text = (nodeValue) => ({ nodeType: 3, nodeValue });
  const make = (attributes = {}) => ({
    nodeType: 1, tagName: "SELECT", textContent: "SmallMedium",
    childNodes: [{nodeType:1, childNodes:[text("Small"),text("Medium")]}],
    closest: () => null,
    getAttribute: (key) => attributes[key] ?? null,
    hasAttribute: (key) => Object.hasOwn(attributes,key),
  });
  const implicit = make(), explicit = make(), aria = make({"aria-label":"ARIA size"});
  implicit.labels = [{childNodes:[text("Size "),implicit],textContent:"Size SmallMedium"}];
  explicit.labels = [{childNodes:[text("Explicit size")],textContent:"Explicit size"}];
  const document = {querySelectorAll: () => [implicit,explicit,aria],getElementById:()=>null};
  const scope = vm.createContext({document,crypto,TextEncoder,Uint8Array});
  const count = async (value) => JSON.parse(JSON.stringify(await vm.runInContext(
    `(${pageCommand.toString()})(${JSON.stringify({command:"count",pageVersion:1,leaseId:"label",locator:{query:{kind:"label",matcher:{kind:"text",value,exact:true}}}})})`,scope)));
  for (const name of ["Size","Explicit size","ARIA size"])
    assert.deepEqual(await count(name), {ok:true,value:1});
  assert.deepEqual(await count("Size SmallMedium"), {ok:true,value:0});
});


test("tab creation accepts an explicit blank page but rejects privileged URL schemes", async (t) => {
  const f=fixture(t);
  f.router.start();f.router.bind(binding);f.open("lease",null);
  const blank=await f.call("tabs.new",{url:"about:blank",options:{active:false}},{id:null});
  assert.equal(blank.id,"4");
  assert.deepEqual(f.calls.find(v=>v[0]==="tabs.create")[1],{url:"about:blank",active:false,windowId:10});
  await assert.rejects(f.call("tabs.new",{url:"chrome://settings/"},{id:null}),{code:"INVALID_ARGUMENT"});
  assert.equal(f.calls.filter(v=>v[0]==="tabs.create").length,1);
});

test("two run targets downloading the same URL keep distinct proven native record IDs", async(t)=>{
  const downloads=[];
  const f=fixture(t,{nativeDownloads:downloads});
  f.router.start();f.router.bind(binding);
  const url="https://example.com/shared.bin";
  const cases=[{leaseId:"run-a",id:"1",nativeId:71,guid:"guid-a"},{leaseId:"run-b",id:"2",nativeId:72,guid:"guid-b"}];
  for(const item of cases)f.open(item.leaseId,item.id);
  await Promise.all(cases.map(item=>f.call("waiters.arm",{event:"download",timeoutMs:1000},item)));
  for(const item of cases) {
    const source={tabId:Number(item.id)};
    const requestId="request-"+item.id;
    f.chrome.debugger.onEvent.emit(source,"Fetch.requestPaused",{requestId,request:{url}});
    await delay(0);
    f.chrome.debugger.onEvent.emit(source,"Fetch.requestPaused",{requestId,request:{url},responseStatusCode:200,responseHeaders:[{name:"Content-Disposition",value:"attachment; filename=shared.bin"}]});
    await delay(0);
    const response=f.calls.find(call=>call[2]==="Fetch.continueResponse"&&call[3].requestId===requestId);
    assert.ok(response);
    const filename=/filename="([^"]+)"/.exec(response[3].responseHeaders[0].value)[1];
    item.filename=filename;
    const native={id:item.nativeId,filename:"/downloads/Nexum/"+filename,state:"complete",fileSize:3};
    downloads.push(native);
    f.chrome.debugger.onEvent.emit(source,"Page.downloadWillBegin",{guid:item.guid,url,suggestedFilename:filename});
    // A page event alone does not prove the native DownloadItem identity.
    assert.equal((await f.call("tab.downloads",{},item))[0].nativeRecordId,undefined);
    f.chrome.downloads.onCreated.emit(native);
    assert.equal((await f.call("tab.downloads",{},item))[0].nativeRecordId,item.nativeId);
    f.chrome.downloads.onChanged.emit({ id:item.nativeId,filename:{current:native.filename} });
    f.chrome.downloads.onDeterminingFilename.emit(native,()=>{});
    f.chrome.debugger.onEvent.emit(source,"Page.downloadProgress",{guid:item.guid,state:"completed",receivedBytes:3,totalBytes:3});
  }
  assert.notEqual(cases[0].filename,cases[1].filename);
  for(const item of cases){
    const rows=await f.call("tab.downloads",{},item);
    assert.equal(rows.length,1);
    assert.equal(rows[0].id,item.guid);
    assert.equal(rows[0].nativeRecordId,item.nativeId);
    const own=await f.call("downloads.path",{downloadId:item.guid},item);
    assert.equal(own.path,"/downloads/Nexum/"+item.filename);
    const foreign=cases.find(other=>other!==item);
    await assert.rejects(f.call("downloads.path",{downloadId:foreign.guid},item),
      {code:"FILE_UNAVAILABLE",reason:"download_not_owned"});
  }
  await f.router.endLease("run-a");
  assert.equal((await f.call("tab.downloads",{},cases[1]))[0].nativeRecordId,72);
});

test("blank new tab navigation does not attach to the protected old document", async (t) => {
  const f = fixture(t);
  f.router.start();
  f.router.bind(binding);
  f.open("lease", null);
  const newTab = await f.call("tabs.new", {}, { id: null });
  const originalAttach = f.chrome.debugger.attach;
  f.chrome.debugger.attach = async (source, version) => {
    const tab = await f.chrome.tabs.get(source.tabId);
    if (tab.url.startsWith("chrome:")) throw new Error("Cannot access a chrome:// URL");
    return originalAttach(source, version);
  };
  await f.router.dispatch({ ...binding, actionId:crypto.randomUUID(), operationId:crypto.randomUUID(),
    runId:"lease",leaseId:"lease",method:"tab.navigate",target:newTab.target,
    args:{target:newTab.target,url:"https://example.com/blank-test"},budgetMs:3000 });
  assert.equal((await f.chrome.tabs.get(Number(newTab.id))).url,"https://example.com/blank-test");
  assert.ok(!f.calls.some(v=>v[0]==="debugger.attach" && v[1].tabId===Number(newTab.id)));
});

test("a native modal after mouse release is observed without waiting for blocked page script", async (t) => {
  const f = fixture(t, { missingClickReceipt:true });
  f.router.start();
  f.router.bind(binding);
  f.open("lease");
  const send = f.chrome.debugger.sendCommand;
  const nativeRelease = Promise.withResolvers();
  f.chrome.debugger.sendCommand = async (source,method,params) => {
    const result = await send(source,method,params);
    if(method==="Input.dispatchMouseEvent" && params.type==="mouseReleased") {
      f.chrome.debugger.onEvent.emit(source,"Page.javascriptDialogOpening",{type:"confirm",message:"Confirm",url:"https://example.com",hasBrowserHandler:true});
      return nativeRelease.promise;
    }
    if(method==="Page.handleJavaScriptDialog") {
      f.chrome.debugger.onEvent.emit(source,"Page.javascriptDialogClosed",{});
      nativeRelease.resolve({});
    }
    return result;
  };
  await f.call("cua.click",{options:{x:40,y:70}},{budgetMs:3000});
  const dialog=await f.call("tab.getJsDialog");
  assert.equal(dialog.type,"confirm");
  await f.call("dialogs.dismiss",{dialogId:dialog.dialogId,pageVersion:dialog.pageVersion});
  assert.equal(f.calls.filter(v=>v[0]==="debugger.sendCommand" && v[2]==="Input.dispatchMouseEvent" && v[3].type==="mouseReleased").length,1);
  assert.ok(!f.calls.some(v=>v[0]==="scripting.executeScript" && v[1].args?.[0]?.command==="inputReceipt" && v[1].args[0].action==="peek"));
});

test("a background click returns its synchronous prompt before clearing the scoped focus override", async t => {
  const snapshots = [], release = Promise.withResolvers(), focus = Promise.withResolvers();
  const pausedVisualWork = [];
  let dialogOpen = false, releases = 0;
  const f = fixture(t, { persistOwned: async records => snapshots.push(structuredClone(records)), visual: {
    beforeAction: async () => { if (dialogOpen) pausedVisualWork.push("beforeAction"); return {}; },
    beforePointer: async () => ({}), feedback: async () => ({}),
    trackTab: async () => { if (dialogOpen) pausedVisualWork.push("trackTab"); return {}; },
    afterAction: async () => { if (dialogOpen) pausedVisualWork.push("afterAction"); return {}; },
    releaseTab: async () => ({}),
  } });
  const native = f.chrome.debugger.sendCommand;
  f.chrome.debugger.sendCommand = async (source, method, params) => {
    if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") {
      releases++;
      dialogOpen = true;
      f.chrome.debugger.onEvent.emit(source, "Page.javascriptDialogOpening", { type: "prompt", message: "Background prompt" });
      return release.promise;
    }
    if (method === "Emulation.setFocusEmulationEnabled" && params.enabled === false && dialogOpen)
      return focus.promise;
    if (method === "Page.handleJavaScriptDialog") {
      dialogOpen = false;
      f.chrome.debugger.onEvent.emit(source, "Page.javascriptDialogClosed", {});
      release.resolve({}); focus.resolve({});
    }
    return native(source, method, params);
  };
  f.router.start(); f.router.bind(binding); f.open("lease", "2");
  try {
    await Promise.race([
      f.call("cua.click", { options: { x: 40, y: 70 } }, { id: "2", budgetMs: 3000 }),
      delay(400).then(() => { throw Error("The prompt click waited for focus cleanup before the caller could accept it."); }),
    ]);
    assert.equal(dialogOpen, true);
    assert.ok(snapshots.at(-1).some(record => record.tabId === 2 && record.focusEmulation === true));
    const dialog = await f.call("tab.getJsDialog", {}, { id: "2" });
    await f.call("dialogs.accept", { dialogId: dialog.dialogId, pageVersion: dialog.pageVersion, text: "中文" }, { id: "2" });
    assert.equal(dialogOpen, false);
    assert.equal(snapshots.at(-1).some(record => record.focusEmulation), false);
    await f.call("cua.click", { options: { x: 40, y: 70 } }, { id: "2", budgetMs: 3000 });
    assert.equal(dialogOpen, true);
    await f.router.endLease("lease");
    assert.equal(dialogOpen, false);
    assert.ok(f.calls.some(call => call[0] === "debugger.sendCommand" && call[2] === "Page.handleJavaScriptDialog" && call[3].accept === false));
    assert.equal(releases, 2);
    assert.deepEqual(pausedVisualWork, []);
    assert.equal(snapshots.at(-1).some(record => record.buttons?.length), false);
  } finally {
    dialogOpen = false; release.resolve({}); focus.resolve({});
  }
});

test("click receipt observation returns promptly when a dialog opens after native release acknowledgement", async (t) => {
  const f = fixture(t, { missingClickReceipt:true });
  f.router.start(); f.router.bind(binding); f.open("lease");
  const execute = f.chrome.scripting.executeScript;
  const send = f.chrome.debugger.sendCommand;
  const paused = Promise.withResolvers();
  let emitted = false;
  f.chrome.scripting.executeScript = async (input) => {
    if (input.args?.[0]?.command === "inputReceipt" && input.args[0].action === "peek" && !emitted) {
      emitted = true;
      f.chrome.debugger.onEvent.emit({ tabId: input.target.tabId }, "Page.javascriptDialogOpening", { type:"confirm", message:"Late confirm", url:"https://example.com", hasBrowserHandler:true });
      return paused.promise;
    }
    return execute(input);
  };
  f.chrome.debugger.sendCommand = async (source,method,params) => {
    const result=await send(source,method,params);
    if (method === "Page.handleJavaScriptDialog") {
      f.chrome.debugger.onEvent.emit(source,"Page.javascriptDialogClosed",{});
      paused.resolve([{result:{ok:true,value:{observed:1}}}]);
    }
    return result;
  };
  await Promise.race([f.call("cua.click",{options:{x:40,y:70}},{budgetMs:3000}),delay(1500).then(()=>{throw Error("Click waited behind a modal during receipt observation");})]);
  assert.equal(emitted,true);
  const dialog=await f.call("tab.getJsDialog");
  assert.equal(dialog.message,"Late confirm");
  await f.call("dialogs.dismiss",{dialogId:dialog.dialogId,pageVersion:dialog.pageVersion});
  assert.equal(f.calls.filter(v=>v[0]==="debugger.sendCommand" && v[2]==="Input.dispatchMouseEvent" && v[3].type==="mouseReleased").length,1);
});

test("native navigation from a new tab does not prepare visuals on the protected document", async (t) => {
  const observed=[];
  const f=fixture(t,{visual:{beforeAction:async(ctx)=>{observed.push(["before",ctx.target.tabId]);},trackTab:async(ctx)=>{observed.push(["track",ctx.target.tabId,(await f.chrome.tabs.get(Number(ctx.target.tabId))).url]);}}});
  f.router.start();f.router.bind(binding);f.open("lease",null);
  const tab=await f.call("tabs.new",{},{id:null});
  observed.length=0;
  await f.router.dispatch({...binding,actionId:crypto.randomUUID(),operationId:crypto.randomUUID(),runId:"lease",leaseId:"lease",method:"tab.navigate",target:tab.target,args:{target:tab.target,url:"https://example.com/after"},budgetMs:3000});
  assert.equal((await f.chrome.tabs.get(Number(tab.id))).url,"https://example.com/after");
  assert.ok(!observed.some(v=>v[0]==="before"));
  assert.ok(observed.some(v=>v[0]==="track"&&v[2]==="https://example.com/after"));
});
test("aborted native pointer movement releases the mutation queue without replaying old input", async (t) => {
  const f=fixture(t);f.router.start();f.router.bind(binding);f.open("lease");
  const entered=Promise.withResolvers(),blocked=Promise.withResolvers();
  const send=f.chrome.debugger.sendCommand;
  let held=false;
  f.chrome.debugger.sendCommand=async(source,method,params)=>{
    if(!held&&source.tabId===1&&method==="Input.dispatchMouseEvent"&&params.type==="mouseMoved"){held=true;entered.resolve();return blocked.promise;}
    return send(source,method,params);
  };
  const stop=new AbortController();
  const pending=f.call("cua.click",{options:{x:40,y:70}},{signal:stop.signal,budgetMs:3000});
  const rejected=assert.rejects(pending);
  try {
    await Promise.race([entered.promise,delay(1000).then(()=>{throw Error("pointer command not entered")})]);
    stop.abort(Error("cancel old native pointer"));await rejected;
    const next=await Promise.race([f.call("tabs.new",{},{id:null,budgetMs:3000}),delay(1000).then(()=>{throw Error("old pointer held the native mutation queue")})]);
    assert.ok(next.id);
    assert.ok(!f.calls.some(v=>v[0]==="debugger.sendCommand"&&v[2]==="Input.dispatchMouseEvent"&&v[3].type==="mousePressed"));
  } finally {blocked.resolve({});await rejected.catch(()=>{});}
});

test("deadline checks reject expired probes before scheduling timers or accepting late success", async t => {
  const f=fixture(t);
  const native=globalThis.setTimeout;
  const invalid=[];
  globalThis.setTimeout=(callback,ms,...args)=>{
    if (!Number.isFinite(ms)||ms<0||ms>2147483647) invalid.push(ms);
    return native(callback,ms,...args);
  };
  try {
    for (const matched of [false,true]) {
      let probes=0;
      await assert.rejects(f.router.poll({started:performance.now(),budgetMs:12},
        async()=>{probes++;await delay(28);return matched;}),{code:"TIMEOUT"});
      assert.equal(probes,1);
    }
    await assert.rejects(f.router.delay({started:performance.now()-30,budgetMs:5},0),{code:"TIMEOUT"});
    f.router.start();f.router.bind(binding);f.open("lease");
    await assert.rejects(f.call("playwright.waitForTimeout",{timeoutMs:100},{budgetMs:15}),{code:"TIMEOUT"});
    assert.deepEqual(invalid,[]);
  } finally {globalThis.setTimeout=native;}
});

test("late navigation events cannot win a stalled event timer; observing a live waiter can time out independently", async t=>{
  const f=fixture(t);f.router.start();f.router.bind(binding);f.open("lease");
  const waiter=await f.call("waiters.arm",{event:"navigation",timeoutMs:1000,waitUntil:"load"});
  await assert.rejects(f.call("waiters.get",{id:waiter.id},{budgetMs:15}),{code:"TIMEOUT"});
  f.chrome.webNavigation.onCompleted.emit({tabId:1,frameId:0,url:"https://example.com/next",documentId:"next"});
  assert.equal((await f.call("waiters.get",{id:waiter.id})).url,"https://example.com/next");
  const native=globalThis.setTimeout;
  // Hold only the native timer corresponding to this short event wait.
  let held=0;
  globalThis.setTimeout=(callback,ms,...args)=>{
    if (ms>=25 && ms<=35) {held++;return native(callback,10000,...args);}
    return native(callback,ms,...args);
  };
  try {
    const stale=await f.call("waiters.arm",{event:"navigation",timeoutMs:30,waitUntil:"load"});
    await delay(55);
    f.chrome.webNavigation.onCompleted.emit({tabId:1,frameId:0,url:"https://example.com/late",documentId:"late"});
    await assert.rejects(f.call("waiters.get",{id:stale.id}),{code:"TIMEOUT"});
    assert.ok(held>=1);
    await f.call("waiters.cancel",{id:stale.id});
  } finally {globalThis.setTimeout=native;}
});

test("an expired native queue item returns without overtaking its unfinished predecessor", async t=>{
  const f=fixture(t);f.router.start();f.router.bind(binding);f.open("lease");
  const original=f.chrome.tabs.update;
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  let mutations=0;
  f.chrome.tabs.update=async(id,input)=>{
    if (Object.hasOwn(input,"pinned")) {
      mutations++;
      if (mutations===1) {entered.resolve();await release.promise;}
    }
    return original(id,input);
  };
  const first=f.call("management.tabs.update",{id:"1",options:{pinned:true}},{budgetMs:3000});
  const firstObserved=first.catch(()=>{});
  try {
    await entered.promise;
    const late=f.call("management.tabs.update",{id:"1",options:{pinned:false}},{budgetMs:30});
    await assert.rejects(Promise.race([late,delay(500).then(()=>{throw Error("expired queued action did not settle");})]),{code:"TIMEOUT"});
    assert.equal(mutations,1);
    release.resolve();await first;
    await f.call("management.tabs.update",{id:"1",options:{pinned:false}});
    assert.equal(mutations,2);
  } finally {release.resolve();await firstObserved;f.chrome.tabs.update=original;}
});

test("expiry while persisting native attachment intent removes the unissued intent", async (t) => {
  const snapshots = [], entered = Promise.withResolvers(), gate = Promise.withResolvers();
  const f = fixture(t, { persistOwned: async (items) => {
    snapshots.push(structuredClone(items));
    if (items.length && !snapshots.some((entry, i) => i < snapshots.length - 1 && entry.length)) {
      entered.resolve();
      await gate.promise;
    }
  }});
  f.router.start();
  f.router.bind(binding);
  f.open("lease");
  const action = f.call("cdp.send", { method: "Runtime.enable" }, { budgetMs: 50 });
  const failed = assert.rejects(action, { code: "TIMEOUT" });
  try {
    await entered.promise;
    await delay(70);
  } finally {
    gate.resolve();
  }
  await failed;
  assert.equal(f.calls.some(call => call[0] === "debugger.attach"), false);
  assert.deepEqual(snapshots.at(-1), []);
  assert.deepEqual([...f.attached], []);
});


test("background actions keep the selected user tab and send only the destination move", async (t) => {
  const f = fixture(t);
  f.router.start(); f.router.bind(binding); f.open("lease");
  assert.equal(await f.call("visibility.get", {}, { id: null }), false);
  await f.call("cua.click", { options: { x: 620, y: 420 } }, { id: "2" });
  const moves = f.calls.filter(item => item[0] === "debugger.sendCommand" &&
    item[1].tabId === 2 && item[2] === "Input.dispatchMouseEvent" && item[3].type === "mouseMoved");
  assert.equal(moves.length, 1);
  assert.deepEqual({ x: moves[0][3].x, y: moves[0][3].y }, { x: 620, y: 420 });
  assert.equal(f.calls.some(item => item[0] === "tabs.update" && item[2].active === true), false);
  const receipt = f.emitted.find(item => item.event === "interaction_receipt");
  assert.equal(receipt.outcome, "confirmed");
  assert.equal(receipt.nativeEvents, 3);
  assert.ok(receipt.timeline.some(item => item.stage === "click-confirmed"));
});

test("new tabs are background by default and explicit activation remains available", async (t) => {
  const f = fixture(t);
  f.router.start(); f.router.bind(binding); f.open("lease");
  await f.call("tabs.new", { url: "https://example.com/new" }, { id: null });
  await f.call("tabs.new", { url: "https://example.com/shown", options: { active: true } }, { id: null });
  const created = f.calls.filter(item => item[0] === "tabs.create");
  assert.equal(created[0][1].active, false);
  assert.equal(created[1][1].active, true);
});

test("keyboard target feedback moves only the visual pointer before existing fill", async (t) => {
  const events = [];
  const f = fixture(t, { visual: {
    beforeAction: async () => ({}),
    beforePointer: async value => events.push(value),
    feedback: async () => ({}),
    releaseTab: async () => ({}),
  } });
  const native = f.chrome.scripting.executeScript;
  f.chrome.scripting.executeScript = async input => {
    if (input.args?.[0].command === "writeTarget")
      return [{ result: { ok: true, value: { ref: "input-ref", documentToken: "input-document",
        condition: { kind: "value", value: "typed value" } } } }];
    if (input.args?.[0].command === "postcondition")
      return [{ result: { ok: true, value: true } }];
    if (["keyboardTarget", "resolve"].includes(input.args?.[0].command))
      return [{ result: { ok: true, value: { point: { x: 150, y: 110 }, rect: {x:140,y:100,width:20,height:20}, ref: "input-ref" } } }];
    return native(input);
  };
  f.router.start(); f.router.bind(binding); f.open("lease");
  await f.call("tab.fill", { ref: "input-ref", text: "typed value" });
  assert.deepEqual(events.at(-1).point, { x: 150, y: 110 });
  assert.equal(events.at(-1).phase, "typing");
  assert.equal(events.at(-1).wait, false);
  assert.equal(f.calls.some(item => item[0] === "debugger.sendCommand" && item[2] === "Input.dispatchMouseEvent"), false);
});


test("background input focus emulation is journaled before enabling and restored after the actual click", async (t) => {
  const snapshots = [];
  const f = fixture(t, { persistOwned: async records => snapshots.push(structuredClone(records)) });
  f.router.start(); f.router.bind(binding); f.open("lease");
  const native = f.chrome.debugger.sendCommand;
  f.chrome.debugger.sendCommand = async (source, method, params) => {
    if (method === "Emulation.setFocusEmulationEnabled" && params.enabled)
      assert.ok(snapshots.at(-1).some(record => record.tabId === 2 && record.focusEmulation === true));
    return native(source, method, params);
  };
  await f.call("cua.click", { options: { x: 510, y: 360 } }, { id: "2" });
  const commands = f.calls.filter(call => call[0] === "debugger.sendCommand");
  const enabled = commands.findIndex(call => call[2] === "Emulation.setFocusEmulationEnabled" && call[3].enabled);
  const input = commands.findIndex(call => call[2] === "Input.dispatchMouseEvent");
  const disabled = commands.findIndex(call => call[2] === "Emulation.setFocusEmulationEnabled" && call[3].enabled === false);
  assert.ok(enabled >= 0 && enabled < input && disabled > input);
  assert.equal(commands.filter(call => call[2] === "Input.dispatchMouseEvent" && call[3].type === "mouseMoved").length, 1);
  assert.equal(f.calls.some(call => call[0] === "tabs.update" && call[2].active), false);
  assert.equal(snapshots.at(-1).some(record => record.focusEmulation), false);
});

test("cancelled background input restores focus emulation without waiting on the expired action signal", async (t) => {
  const f = fixture(t);
  f.router.start(); f.router.bind(binding); f.open("lease");
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(() => release.resolve());
  const native = f.chrome.debugger.sendCommand;
  f.chrome.debugger.sendCommand = async (source, method, params) => {
    if (method === "Input.dispatchMouseEvent" && params.type === "mouseMoved") {
      entered.resolve(); await release.promise;
    }
    return native(source, method, params);
  };
  const stop = new AbortController();
  const action = f.call("cua.move", { options: { x: 500, y: 300 } }, { id: "2", signal: stop.signal });
  const rejected = assert.rejects(action, /cancel background input/);
  await entered.promise; stop.abort(new Error("cancel background input")); await rejected;
  assert.ok(f.calls.some(call => call[0] === "debugger.sendCommand" &&
    call[2] === "Emulation.setFocusEmulationEnabled" && call[3].enabled === false));
  release.resolve();
});

test("failed focus restoration retains the journal intent and Worker recovery clears only that owned override", async (t) => {
  const snapshots = [];
  const f = fixture(t, { persistOwned: async records => snapshots.push(structuredClone(records)) });
  f.router.start(); f.router.bind(binding); f.open("lease");
  const native = f.chrome.debugger.sendCommand;
  let rejectRestore = true;
  f.chrome.debugger.sendCommand = async (source, method, params) => {
    if (rejectRestore && method === "Emulation.setFocusEmulationEnabled" && params.enabled === false)
      throw new Error("restoration rejected");
    return native(source, method, params);
  };
  await assert.rejects(f.call("cua.move", { options: { x: 400, y: 300 } }, { id: "2" }), { code: "CDP_DISCONNECTED" });
  const saved = snapshots.at(-1);
  assert.ok(saved.some(record => record.tabId === 2 && record.focusEmulation === true));
  rejectRestore = false;
  f.attached.add(9);
  const recovered = createBrowserRouter(f.chrome);
  recovered.start();
  const before = f.calls.length;
  const receipts = await recovered.recoverOwnedControls(saved);
  assert.equal(receipts[0].receipt.closed, true);
  const restored = f.calls.slice(before).filter(call => call[0] === "debugger.sendCommand" &&
    call[2] === "Emulation.setFocusEmulationEnabled");
  assert.deepEqual(restored.map(call => [call[1].tabId, call[3].enabled]), [[2, false]]);
  assert.equal(f.attached.has(9), true);
  await recovered.dispose();
});

test("managed input leaves a successful same-lease raw focus override under its caller's control", async (t) => {
  const f = fixture(t);
  f.router.start(); f.router.bind(binding); f.open("lease");
  await f.call("cdp.send", { method: "Emulation.setFocusEmulationEnabled", params: { enabled: true } }, { id: "2" });
  await f.call("cua.move", { options: { x: 420, y: 240 } }, { id: "2" });
  const overrides = f.calls.filter(call => call[0] === "debugger.sendCommand" &&
    call[2] === "Emulation.setFocusEmulationEnabled");
  assert.deepEqual(overrides.map(call => call[3].enabled), [true]);
  await f.call("cdp.send", { method: "Emulation.setFocusEmulationEnabled", params: { enabled: false } }, { id: "2" });
});


test("Worker recovery releases held input before clearing background focus and keeps failed cleanup durable", async (t) => {
  for (const failKeyRelease of [false, true]) await t.test(failKeyRelease ? "failed native release" : "confirmed native release", async (t) => {
    const snapshots = [];
    const f = fixture(t, { persistOwned: async records => snapshots.push(structuredClone(records)) });
    f.router.start(); f.router.bind(binding); f.open("lease", "2");
    await f.call("cdp.send", { method: "Runtime.enable" }, { id: "2" });
    const saved = structuredClone(snapshots.at(-1));
    Object.assign(saved[0], {
      focusEmulation: true,
      buttons: [{ source: { tabId: 2 }, params: { x: 80, y: 60, button: "left" } }],
      keys: [{ source: { tabId: 2 }, params: { key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16 } }],
    });
    let durable = structuredClone(saved);
    const recovered = createBrowserRouter(f.chrome, { persistOwned: async records => { durable = structuredClone(records); } });
    recovered.start();
    const cleanup = [];
    const native = f.chrome.debugger.sendCommand;
    let rejectKey = failKeyRelease;
    f.chrome.debugger.sendCommand = async (source, method, params) => {
      if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") cleanup.push("mouseReleased");
      if (method === "Input.dispatchKeyEvent" && params.type === "keyUp") {
        cleanup.push("keyUp");
        if (rejectKey) throw new Error("native key release rejected");
      }
      if (method === "Emulation.setFocusEmulationEnabled" && params.enabled === false) cleanup.push("focusRestored");
      return native(source, method, params);
    };
    if (failKeyRelease) {
      await assert.rejects(recovered.recoverOwnedControls(saved), { code: "CDP_DISCONNECTED" });
      assert.deepEqual(cleanup, ["mouseReleased", "keyUp"]);
      assert.equal(durable[0].focusEmulation, true);
      assert.equal(durable[0].keys.length, 1);
      assert.equal(durable[0].buttons.length, 1);
      assert.equal(f.attached.has(2), true);
      rejectKey = false;
      cleanup.length = 0;
      const receipt = await recovered.endLease("lease");
      assert.equal(receipt.closed, true);
    } else {
      const receipts = await recovered.recoverOwnedControls(saved);
      assert.equal(receipts[0].receipt.closed, true);
    }
    assert.deepEqual(cleanup, ["mouseReleased", "keyUp", "focusRestored"]);
    assert.deepEqual(durable, []);
    await recovered.dispose();
  });
});


test("background keyboard focus is prepared before the exact target is focused and verified", async (t) => {
  const f = fixture(t);
  f.router.start(); f.router.bind(binding); f.open("lease");
  await f.call("locator.press", { locator: { query: { kind: "selector", selector: "#field" } }, value: "x" }, { id: "2" });
  const enabled = f.calls.findIndex(item => item[0] === "debugger.sendCommand" && item[2] === "Emulation.setFocusEmulationEnabled" && item[3].enabled);
  const focused = f.calls.findIndex(item => item[0] === "scripting.executeScript" && item[1].args[0].command === "focus");
  const verified = f.calls.findIndex(item => item[0] === "scripting.executeScript" && item[1].args[0].command === "assertFocus");
  const input = f.calls.findIndex(item => item[0] === "debugger.sendCommand" && item[2] === "Input.dispatchKeyEvent");
  assert.ok(enabled >= 0 && enabled < focused && focused < verified && verified < input);
});

test("native incognito discovery, targeted creation, permission denial and revocation preserve normal targets", async t => {
  const f=fixture(t,{privateFixture:true,privateAllowed:false});
  f.router.start(); f.router.bind(binding); f.open("lease",null);
  const list=()=>f.call("tabs.list",{},{id:null});
  const windows=()=>f.call("management.windows.getAll",{options:{populate:true}},{id:null});
  const create=()=>f.call("management.windows.create",{options:{incognito:true,url:"https://example.com/private"}},{id:null});
  assert.deepEqual((await f.router.snapshot()).map(t=>t.id),["1","2"]);
  assert.deepEqual((await list()).map(t=>t.id),["1","2"]);
  assert.deepEqual((await windows()).map(w=>w.id),["10"]);
  await assert.rejects(create(),{code:"CAPABILITY_NOT_ALLOWED"});
  await assert.rejects(f.call("tabs.new",{url:"https://example.com",options:{windowId:"20"}},{id:null}),{code:"CAPABILITY_NOT_ALLOWED"});
  assert.equal(f.calls.some(c=>c[0]==="windows.create"||c[0]==="tabs.create"),false);
  f.setPrivateAllowed(true);
  const snapshot=await f.router.snapshot();
  assert.deepEqual(snapshot.map(t=>[t.id,t.incognito,t.windowId]),[["1",false,"10"],["2",false,"10"],["3",true,"20"]]);
  assert.equal((await list()).find(t=>t.id==="3").incognito,true);
  assert.equal((await windows()).find(w=>w.id==="20").tabs[0].incognito,true);
  const query=await f.call("management.tabs.query",{options:{incognito:true}},{id:null});
  assert.deepEqual(query.map(t=>t.tabId),["3"]);
  const w=await create();
  assert.equal(w.incognito,true);
  assert.equal(w.tabs[0].incognito,true);
  const tab=await f.call("tabs.new",{url:"https://example.com/new",options:{windowId:w.id}},{id:null});
  assert.equal(tab.incognito,true);
  assert.equal(tab.windowId,w.id);
  const ordinary=await f.call("tabs.new",{url:"https://example.com/ordinary"},{id:null});
  assert.equal(ordinary.incognito,false);
  assert.equal(ordinary.windowId,"10");
  await assert.rejects(f.call("management.tabs.move",{id:tab.id,options:{windowId:"10",index:0}},{id:null}),{code:"INVALID_ARGUMENT"});
  const facade=(await f.call("tabs.get",{id:"3"},{id:null})).target;
  const invoke=(method,args={})=>f.router.dispatch({...binding,actionId:crypto.randomUUID(),operationId:crypto.randomUUID(),runId:"lease",leaseId:"lease",method,target:facade,args:{target:facade,...args},budgetMs:1000});
  assert.equal(await invoke("tab.title"),"Three");
  f.setPrivateAllowed(false);
  await assert.rejects(invoke("tab.title"),{code:"CAPABILITY_NOT_ALLOWED"});
  await assert.rejects(invoke("tab.navigate",{url:"https://example.com/other"}),{code:"CAPABILITY_NOT_ALLOWED"});
  assert.ok((await f.router.snapshot()).every(t=>t.incognito===false));
  f.setPrivateAllowed(undefined);
  await assert.rejects(create(),{code:"CAPABILITY_NOT_ALLOWED"});
  assert.ok((await list()).every(t=>t.incognito===false));
});

test("incognito management audit omits private title and URL",async t=>{
  const f=fixture(t,{privateFixture:true,privateAllowed:true});
  f.router.start(); f.router.bind(binding); f.open("lease",null);
  await f.call("management.tabs.update",{id:"3",options:{pinned:true}},{id:null});
  const result=await f.call("management.getAuditTrail",{options:{limit:1}},{id:null});
  assert.equal(result.changes[0].before.tabs[0].incognito,true);
  assert.equal(result.changes[0].before.tabs[0].title,"");
  assert.equal(Object.hasOwn(result.changes[0].before.tabs[0],"url"),false);
  const valid=new Ajv({strict:true}).compile(browserResultContract("management.getAuditTrail").outputSchema);
  assert.ok(valid(result),JSON.stringify(valid.errors));
});

test("incognito creation denial and invalid destinations never mark a native mutation dispatched", async t => {
  const f = fixture(t, { privateFixture: true, privateAllowed: false });
  f.router.start(); f.router.bind(binding); f.open("lease", null);
  const invoke = async (method, args) => {
    let dispatched = false;
    try {
      await f.router.dispatch({ ...binding, actionId: crypto.randomUUID(), operationId: crypto.randomUUID(),
        runId: "lease", leaseId: "lease", method, target: f.target(null), args, budgetMs: 1000 },
        undefined, () => { dispatched = true; });
      assert.fail("Expected the preflight to reject");
    } catch (error) { return publicError(error, dispatched); }
  };
  for (const [method,args] of [
    ["management.windows.create",{options:{incognito:true,url:"https://example.com/private"}}],
    ["tabs.new",{url:"https://example.com/private",options:{windowId:"20"}}],
  ]) {
    const receipt = await invoke(method,args);
    assert.equal(receipt.code,"CAPABILITY_NOT_ALLOWED");
    assert.equal(receipt.dispatched,false);
    assert.equal(receipt.effect,"none");
  }
  f.setPrivateAllowed(true);
  const receipt = await invoke("management.tabs.move",{id:"3",options:{windowId:"10",index:0}});
  assert.equal(receipt.code,"INVALID_ARGUMENT");
  assert.equal(receipt.dispatched,false);
  assert.equal(receipt.effect,"none");
  assert.equal(f.calls.some(call=>["windows.create","tabs.create","tabs.move"].includes(call[0])),false);
});

test("ordinary tab creation falls back from missing current window and ignores private or popup windows", async t => {
  const f = fixture(t,{privateFixture:true,privateAllowed:true});
  f.router.start();f.router.bind(binding);f.open("lease",null);
  for (const current of [async()=>{throw Error("No current window")},async()=>({id:99,type:"popup",incognito:false})]) {
    f.chrome.windows.getCurrent=current;
    f.chrome.windows.getAll=async options=>{
      assert.deepEqual(options.windowTypes,["normal"]);
      return [{id:99,type:"popup",incognito:false},{id:20,type:"normal",incognito:true},{id:10,type:"normal",incognito:false}];
    };
    const created=await f.call("tabs.new",{url:"https://example.com/ordinary"},{id:null});
    assert.equal(created.windowId,"10");
    assert.equal(created.incognito,false);
  }
  f.chrome.windows.getAll=async()=>[{id:20,type:"normal",incognito:true}];
  const count=f.calls.filter(call=>call[0]==="tabs.create").length;
  await assert.rejects(f.call("tabs.new",{url:"https://example.com/no-fallback"},{id:null}),{code:"INVALID_TARGET"});
  assert.equal(f.calls.filter(call=>call[0]==="tabs.create").length,count);
});

test("confirmed external incognito tab removal settles only its waiter and retains the ordinary tab",async t=>{
  const f=fixture(t,{privateFixture:true,privateAllowed:true});
  f.router.start();f.router.bind(binding);f.open("lease",null);
  const ordinary=(await f.call("tabs.get",{id:"1"},{id:null})).target;
  const privateTab=(await f.call("tabs.get",{id:"3"},{id:null})).target;
  const invoke=(target,method,args={})=>f.router.dispatch({...binding,actionId:crypto.randomUUID(),operationId:crypto.randomUUID(),
    runId:"lease",leaseId:"lease",target,method,args:{target,...args},budgetMs:2000});
  const waiter=await invoke(privateTab,"waiters.arm",{event:"download",timeoutMs:3000});
  const pending=assert.rejects(invoke(privateTab,"waiters.get",{id:waiter.id}),{code:"TARGET_GONE"});
  await delay(10);
  await f.chrome.tabs.remove(3);
  await pending;
  await assert.rejects(invoke(privateTab,"tab.title"),{code:"TARGET_GONE"});
  assert.equal(await invoke(ordinary,"tab.title"),"One");
  assert.equal(f.emitted.some(event=>event.event==="user_takeover"),false);
  assert.equal(f.emitted.filter(event=>event.event==="tab_closed"&&event.target.tabId==="3").length,1);
  assert.deepEqual((await f.router.snapshot()).map(tab=>tab.id),["1","2"]);
  const result=await f.router.endLease("lease");
  assert.equal(result.closed,true);
  assert.equal(result.unconfirmedControls,undefined);
});
