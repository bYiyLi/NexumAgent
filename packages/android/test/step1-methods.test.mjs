import test from "node:test";
import assert from "node:assert/strict";
import { registerDeviceMethods } from "../dist/extension/device-methods.js";
import { registerUIMethods } from "../dist/extension/ui-methods.js";
import { registerAndroidMethods } from "../dist/extension/android-methods.js";

function harness(session = {}) {
  const methods = {};
  const accessed = [];
  let denied = false;
  const service = {
    session: (id, access) => {
      accessed.push({ id, access });
      if (denied)
        throw Object.assign(new Error("Denied"), { code: "PERMISSION_DENIED" });
      return { device: { id: "own-device" }, ...session };
    },
    context: (call) => call,
  };
  return {
    methods,
    accessed,
    service,
    deny: () => {
      denied = true;
    },
    register: (name, description, inputSchema, handle) => {
      methods[name] = { description, inputSchema, handle };
    },
  };
}
const view = () => ({
  observationId: "view",
  tree: [
    {
      id: "node",
      text: "target",
      visible: true,
      enabled: true,
      clickable: true,
      bounds: { x: 0, y: 0, width: 20, height: 20 },
      children: [],
    },
  ],
  display: { width: 100, height: 200 },
});

test("device methods obtain device identity from the authorized session and forward current context", async () => {
  const h = harness();
  const calls = [];
  const android = Object.fromEntries(
    ["health", "diagnose", "time", "timezone"].map((method) => [
      method,
      async (input, context) => {
        calls.push({ method, input, context });
        return { method };
      },
    ]),
  );
  registerDeviceMethods(h.register, h.service, android);
  const context = { operationId: "operation" };
  await h.methods["devices.health"].handle(
    { connectionId: "connection", deviceId: "cannot-override" },
    context,
  );
  assert.deepEqual(calls, [
    { method: "health", input: { deviceId: "own-device" }, context },
  ]);
  assert.deepEqual(h.accessed, [
    { id: "connection", access: "devices.health" },
  ]);
  for (const method of Object.values(h.methods)) {
    assert.equal(method.inputSchema.additionalProperties, false);
    assert.deepEqual(method.inputSchema.required, ["connectionId"]);
    assert.equal(method.inputSchema.properties.deviceId, undefined);
  }
});

test("UI methods register constrained selectors, use current authority and return fresh references", async () => {
  let observations = 0;
  const h = harness({
    observe: async () => {
      observations++;
      return view();
    },
  });
  registerUIMethods(h.register, h.service);
  const found = await h.methods["ui.find"].handle(
    { connectionId: "connection", text: "target" },
    {},
  );
  assert.equal(found.nodeId, "node");
  assert.equal(found.observationId, "view");
  assert.equal(observations, 1);
  assert.ok(
    h.methods["ui.findNodes"].inputSchema.anyOf.some((branch) =>
      branch.required.includes("text"),
    ),
  );
  assert.equal(
    h.methods["ui.scrollUntil"].inputSchema.properties.maxScrolls.maximum,
    50,
  );
  h.deny();
  await assert.rejects(
    async () =>
      h.methods["ui.findNodes"].handle(
        { connectionId: "connection", text: "target" },
        {},
      ),
    { code: "PERMISSION_DENIED" },
  );
  assert.equal(observations, 1);
});

test("scrollUntil refuses a driver missing atomic scroll search", async () => {
  const h = harness();
  registerUIMethods(h.register, h.service);
  await assert.rejects(
    async () =>
      h.methods["ui.scrollUntil"].handle(
        { connectionId: "connection", text: "target", direction: "down" },
        {},
      ),
    { code: "MOBILE_CAPABILITY_UNAVAILABLE" },
  );
});

test("Android permission and Deep Link routes forward bounded public input and authorized identity", async () => {
  const h = harness();
  const calls = [];
  const android = Object.fromEntries(
    ["permissionState", "resolveDeepLink", "inspectDeepLinks"].map((method) => [
      method,
      async (input, context) => {
        calls.push({ method, input, context });
        return {};
      },
    ]),
  );
  registerAndroidMethods(h.register, h.service, android);
  const context = { operationId: "read" };
  await h.methods["apps.permissionState"].handle(
    {
      connectionId: "connection",
      appId: "com.example",
      permission: "android.permission.CAMERA",
    },
    context,
  );
  await h.methods["apps.resolveDeepLink"].handle(
    {
      connectionId: "connection",
      appId: "com.example",
      uri: "custom://screen",
    },
    context,
  );
  await h.methods["apps.inspectDeepLinks"].handle(
    { connectionId: "connection", appId: "com.example" },
    context,
  );
  assert.deepEqual(
    calls.map((call) => call.input.deviceId),
    ["own-device", "own-device", "own-device"],
  );
  assert.ok(calls.every((call) => call.context === context));
  assert.deepEqual(
    calls.map((call) => call.method),
    ["permissionState", "resolveDeepLink", "inspectDeepLinks"],
  );
  for (const name of [
    "apps.permissionState",
    "apps.resolveDeepLink",
    "apps.inspectDeepLinks",
  ])
    assert.equal(h.methods[name].inputSchema.additionalProperties, false);
});
