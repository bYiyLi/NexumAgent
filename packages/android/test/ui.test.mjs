import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import {
  findNode,
  findNodes,
  findNodesInObservation,
  tapText,
  scrollUntil,
} from "../dist/core/ui.js";
import { MobileError } from "../dist/core/errors.js";

let revision = 0;
const node = (text, properties = {}) => ({
  id: `node-${++revision}`,
  text,
  visible: true,
  enabled: true,
  clickable: true,
  bounds: { x: 0, y: 0, width: 100, height: 20, coordinateUnit: "px" },
  children: [],
  ...properties,
});
const observation = (tree) => ({
  observationId: `view-${++revision}`,
  deviceId: "test-device",
  sessionGeneration: revision,
  observedAt: Date.now(),
  foregroundApp: { id: "com.example", platform: "android" },
  display: { width: 100, height: 200, coordinateUnit: "px" },
  tree,
  coverage: { complete: true, warnings: [], source: "test-fixture" },
});
const receipt = () => ({
  actionId: "scroll",
  deviceId: "test-device",
  status: "completed",
  effect: "unknown",
  driver: "test-fixture",
  startedAt: Date.now(),
});

test("findNodes matches text and resource id while excluding invisible, disabled and off-screen nodes", () => {
  const view = observation([
    node("target", { resourceId: "com.example:id/item" }),
    node("target", { visible: false }),
    node("target", { enabled: false }),
    node("target", { bounds: { x: 0, y: 300, width: 100, height: 20 } }),
    node("target", { visible: undefined }),
  ]);
  const found = findNodesInObservation(view, {
    text: "target",
    resourceId: "com.example:id/item",
  });
  assert.equal(found.length, 1);
  assert.equal(found[0].observationId, view.observationId);
  found[0].node.text = "changed clone";
  assert.equal(view.tree[0].text, "target");
});

test("find uniquely selects or returns explicit ambiguity and absence", async () => {
  await assert.rejects(
    findNode(
      { observe: async () => observation([node("same"), node("same")]) },
      { text: "same" },
    ),
    { code: "MOBILE_AMBIGUOUS_TARGET" },
  );
  assert.deepEqual(
    await findNodes(
      { observe: async () => observation([node("other")]) },
      { text: "absent" },
    ),
    [],
  );
  await assert.rejects(
    findNode({ observe: async () => observation([]) }, { text: "absent" }),
    { code: "MOBILE_NODE_NOT_FOUND" },
  );
});

test("tapText uses the matched node's closest clickable ancestor and preserves observation reference", async () => {
  const label = node("Open", { clickable: false });
  const button = node("", { children: [label] });
  const view = observation([button]);
  const taps = [];
  await tapText(
    {
      observe: async () => view,
      tapNode: async (reference) => {
        taps.push(reference);
        return receipt();
      },
    },
    { text: "Open" },
  );
  assert.deepEqual(taps, [
    { nodeId: button.id, observationId: view.observationId },
  ]);
});

test("tapText rejects ambiguous targets before action and never retries a stale reference", async () => {
  let taps = 0;
  await assert.rejects(
    tapText(
      {
        observe: async () => observation([node("same"), node("same")]),
        tapNode: async () => {
          taps++;
          return receipt();
        },
      },
      { text: "same" },
    ),
    { code: "MOBILE_AMBIGUOUS_TARGET" },
  );
  await assert.rejects(
    tapText(
      {
        observe: async () => observation([node("one")]),
        tapNode: async () => {
          taps++;
          throw new MobileError("MOBILE_STALE_OBSERVATION", "Changed");
        },
      },
      { text: "one" },
    ),
    { code: "MOBILE_STALE_OBSERVATION" },
  );
  assert.equal(taps, 1);
});

test("bounded scroll searches fresh observations and finds a target after two completed gestures", async () => {
  let scrolls = 0;
  const result = await scrollUntil(
    {
      observe: async () =>
        observation([node(scrolls === 2 ? "target" : `row-${scrolls}`)]),
      scroll: async (direction) => {
        assert.equal(direction, "down");
        scrolls++;
        return receipt();
      },
    },
    { text: "target", direction: "down" },
  );
  assert.equal(result.scrolls, 2);
  assert.equal(result.node.text, "target");
});

test("scroll stagnation ignores fresh random node IDs and stops after two unchanged gestures", async () => {
  let scrolls = 0;
  await assert.rejects(
    scrollUntil(
      {
        observe: async () => observation([node("unchanged")]),
        scroll: async () => {
          scrolls++;
          return receipt();
        },
      },
      { text: "absent", direction: "down" },
    ),
    { code: "MOBILE_SCROLL_STALLED", effect: "unknown" },
  );
  assert.equal(scrolls, 2);
});

test("scroll limits preserve no-effect before any action and unknown after dispatched scrolling", async () => {
  let scrolls = 0;
  const control = {
    observe: async () => observation([node(`row-${scrolls}`)]),
    scroll: async () => {
      scrolls++;
      return receipt();
    },
  };
  await assert.rejects(
    scrollUntil(control, { text: "absent", direction: "down", maxScrolls: 0 }),
    { code: "MOBILE_NODE_NOT_FOUND", effect: "no_effect" },
  );
  assert.equal(scrolls, 0);
  await assert.rejects(
    scrollUntil(control, { text: "absent", direction: "down", maxScrolls: 1 }),
    { code: "MOBILE_NODE_NOT_FOUND", effect: "unknown" },
  );
  assert.equal(scrolls, 1);
});

test("an unknown gesture result stops search without retrying", async () => {
  let attempts = 0;
  await assert.rejects(
    scrollUntil(
      {
        observe: async () => observation([]),
        scroll: async () => {
          attempts++;
          return { ...receipt(), status: "unknown" };
        },
      },
      { text: "absent", direction: "down" },
    ),
    { code: "MOBILE_ACTION_EFFECT_UNKNOWN", effect: "unknown" },
  );
  assert.equal(attempts, 1);
});

test("scroll cancellation after gesture preserves unknown effect", async () => {
  const controller = new AbortController();
  let attempts = 0;
  await assert.rejects(
    scrollUntil(
      {
        observe: async () => observation([node("row")]),
        scroll: async () => {
          attempts++;
          controller.abort();
          return receipt();
        },
      },
      { text: "absent", direction: "down" },
      { signal: controller.signal },
    ),
    { code: "MOBILE_CANCELLED", effect: "unknown" },
  );
  assert.equal(attempts, 1);
});

test("observation beyond deadline cannot produce scroll success", async () => {
  let attempts = 0;
  await assert.rejects(
    scrollUntil(
      {
        observe: async () => {
          await delay(10);
          return observation([node("target")]);
        },
        scroll: async () => {
          attempts++;
          return receipt();
        },
      },
      { text: "target", direction: "down", timeoutMs: 1 },
    ),
    { code: "MOBILE_SCROLL_BUDGET_EXCEEDED", effect: "no_effect" },
  );
  assert.equal(attempts, 0);
});

test("invalid selectors and scroll budgets are rejected before observation", async () => {
  const control = {
    observe: async () => {
      assert.fail("Must not observe");
    },
    scroll: async () => receipt(),
  };
  await assert.rejects(findNodes(control, {}), {
    code: "MOBILE_INVALID_ARGUMENT",
  });
  await assert.rejects(
    scrollUntil(control, { text: "x", direction: "down", maxScrolls: 51 }),
    { code: "MOBILE_INVALID_ARGUMENT" },
  );
  await assert.rejects(
    scrollUntil(control, { text: "x", direction: "down", timeoutMs: 60001 }),
    { code: "MOBILE_INVALID_ARGUMENT" },
  );
});

test("unexpected action transport failure stays unknown after one attempt", async () => {
  let attempts = 0;
  await assert.rejects(
    scrollUntil(
      {
        observe: async () => observation([]),
        scroll: async () => {
          attempts++;
          throw new Error("Transport closed");
        },
      },
      { text: "absent", direction: "down" },
    ),
    { code: "MOBILE_SCROLL_INTERRUPTED", effect: "unknown" },
  );
  assert.equal(attempts, 1);
});

test("scroll search freezes the foreground app before each gesture and after readback", async () => {
  let observations = 0;
  let attempts = 0;
  const changedBeforeAction = {
    observe: async () => ({
      ...observation([node("row")]),
      foregroundApp: {
        id: ++observations === 1 ? "com.example" : "com.foreign",
        platform: "android",
      },
    }),
    scroll: async () => {
      attempts++;
      return receipt();
    },
  };
  await assert.rejects(
    scrollUntil(changedBeforeAction, { text: "absent", direction: "down" }),
    { code: "MOBILE_FOREGROUND_APP_CHANGED", effect: "no_effect" },
  );
  assert.equal(attempts, 0);
  const changedAfterAction = {
    observe: async () => ({
      ...observation([node(attempts ? "target" : "row")]),
      foregroundApp: {
        id: attempts ? "com.foreign" : "com.example",
        platform: "android",
      },
    }),
    scroll: async () => {
      attempts++;
      return receipt();
    },
  };
  await assert.rejects(
    scrollUntil(changedAfterAction, { text: "target", direction: "down" }),
    { code: "MOBILE_FOREGROUND_APP_CHANGED", effect: "unknown" },
  );
  assert.equal(attempts, 1);
});

test("unknown foreground cannot start scroll search", async () => {
  let attempts = 0;
  await assert.rejects(
    scrollUntil(
      {
        observe: async () => ({
          ...observation([node("target")]),
          foregroundApp: undefined,
        }),
        scroll: async () => {
          attempts++;
          return receipt();
        },
      },
      { text: "target", direction: "down" },
    ),
    { code: "MOBILE_FOREGROUND_APP_UNKNOWN", effect: "no_effect" },
  );
  assert.equal(attempts, 0);
});

test("UIAutomator native password flags prevent secret text access during scroll fingerprinting", async () => {
  let attempts = 0;
  const secure = () => {
    const value = node("", { password: false, native: { password: true } });
    Object.defineProperty(value, "text", {
      get() {
        throw new Error("Password text was read");
      },
    });
    return value;
  };
  await assert.rejects(
    scrollUntil(
      {
        observe: async () => observation([secure()]),
        scroll: async () => {
          attempts++;
          return receipt();
        },
      },
      { resourceId: "com.example:id/absent", direction: "down" },
    ),
    { code: "MOBILE_SCROLL_STALLED", effect: "unknown" },
  );
  assert.equal(attempts, 2);
});
