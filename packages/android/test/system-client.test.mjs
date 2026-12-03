import test from "node:test";
import assert from "node:assert/strict";
import {
  createAndroidClient,
  createAndroidCompanionClient,
} from "../dist/client/index.js";
import { AndroidCompanionDriver } from "../dist/drivers/android-companion/index.js";
import { MobileKnowledgeService } from "../dist/client/knowledge-service.js";
import { deviceId } from "../dist/drivers/android-adb/process.js";
import {
  AndroidSystemControls,
  projectSystemStatus,
} from "../dist/system/index.js";

const reads = [
  "device.system.status",
  "device.language.get",
  "device.timezone.get",
  "device.proxy.status",
  "device.kiosk.status",
  "device.location.status",
  "device.esim.status",
  "device.apn.status",
];
function state() {
  return {
    language: { tags: ["en-US"] },
    timezone: { id: "Etc/UTC", automatic: true },
    proxy: { kind: "none" },
    kiosk: { mode: "none" },
    location: { hardware: false },
    telephony: {
      hardware: false,
      esimHardware: false,
      esimEnabled: null,
      carrierPrivileges: null,
      writeEmbeddedSubscriptionsGranted: false,
      writeApnSettingsGranted: false,
    },
    management: { deviceOwner: false, profileOwner: false, ownAdmin: false },
  };
}
async function invokeAll(device) {
  await device.system.status();
  await device.system.language.get();
  await device.system.timezone.get();
  await device.system.proxy.status();
  await device.system.kiosk.status();
  await device.system.location.status();
  await device.system.esim.status();
  await device.system.apn.status();
  await device.system.timezone.set({
    id: "Etc/UTC",
    connectionId: "cannot-override",
  });
  await device.system.proxy.connect({
    host: "proxy.invalid",
    port: 8080,
    connectionId: "cannot-override",
  });
  await device.system.proxy.disconnect();
  await device.system.kiosk.enable();
  await device.system.kiosk.disable();
}

test("system facade maps all 13 raw paths under one device.system and retains the existing ADB timezone method", async () => {
  const calls = [];
  const source = {
    devices: {
      connect: async () => ({
        connectionId: "own",
        deviceId: "device",
        driverId: "android-companion",
        generation: 1,
        state: "ready",
      }),
    },
    screen: {
      timezone: async (input) => ({
        id: "Etc/UTC",
        source: "android-adb",
        input,
      }),
    },
    sms: { capabilities: async () => ({ enabled: false }) },
  };
  for (const name of [
    ...reads,
    "device.timezone.set",
    "device.proxy.connect",
    "device.proxy.disconnect",
    "device.kiosk.enable",
    "device.kiosk.disable",
  ]) {
    const parts = name.split(".");
    let node = source;
    for (const part of parts.slice(0, -1)) node = node[part] ??= {};
    node[parts.at(-1)] = async (input) => {
      calls.push({ name, input });
      return name;
    };
  }
  const device = await createAndroidClient(source).devices.connect({
    deviceId: "device",
  });
  await invokeAll(device);
  assert.deepEqual(
    calls.map((call) => call.name),
    [
      ...reads,
      "device.timezone.set",
      "device.proxy.connect",
      "device.proxy.disconnect",
      "device.kiosk.enable",
      "device.kiosk.disable",
    ],
  );
  assert.ok(calls.every((call) => call.input.connectionId === "own"));
  assert.equal((await device.timezone()).source, "android-adb");
  assert.deepEqual(await device.sms.capabilities(), { enabled: false });
  assert.equal(device.device, undefined);
  assert.equal(device.language, undefined);
  assert.ok(
    Object.isFrozen(device.system) && Object.isFrozen(device.system.proxy),
  );
});

test("ordinary Companion Client reuses the same session operations and read projections", async () => {
  const prepared = AndroidCompanionDriver.prototype.prepare;
  const credential = MobileKnowledgeService.prototype.credential;
  const closed = Promise.withResolvers();
  const calls = [];
  const value = state();
  const session = {
    device: { id: deviceId("system-local-unit") },
    generation: 1,
    closed: closed.promise,
    start: async () => {},
    close: async () => {
      closed.resolve();
    },
    systemStatus: async (context) => {
      calls.push({ name: "status", context });
      return value;
    },
    setSystemTimezone: async (input, context) => {
      calls.push({ name: "timezone", input, context });
      return {};
    },
    connectSystemProxy: async (input, context) => {
      calls.push({ name: "proxy", input, context });
      return {};
    },
    disconnectSystemProxy: async (context) => {
      calls.push({ name: "disconnect", context });
      return {};
    },
    enableSystemKiosk: async (context) => {
      calls.push({ name: "enable", context });
      return {};
    },
    disableSystemKiosk: async (context) => {
      calls.push({ name: "disable", context });
      return {};
    },
  };
  let client;
  try {
    AndroidCompanionDriver.prototype.prepare = () => session;
    let credentialCalls = 0;
    MobileKnowledgeService.prototype.credential = async (
      target,
      input,
      context,
    ) => {
      assert.equal(target, session);
      assert.deepEqual(Object.keys(input).sort(), [
        "appId",
        "credentialsPath",
        "field",
      ]);
      assert.equal(input.credentialsPath, "/approved/credentials.json");
      assert.equal(context.operationId, "current-system-call");
      credentialCalls++;
      return {
        appId: input.appId,
        field: input.field,
        status: "completed",
        effect: "confirmed",
      };
    };
    client = createAndroidCompanionClient({
      adbPath: "/approved/adb",
      context: { operationId: "current-system-call" },
    });
    const device = await client.devices.connect({
      deviceId: session.device.id,
    });
    await device.credentials.inputField({
      appId: "com.example",
      credentialsPath: "/approved/credentials.json",
      field: "password",
    });
    assert.equal(credentialCalls, 1);
    assert.deepEqual(
      await device.system.language.get(),
      projectSystemStatus("device.language.get", value),
    );
    assert.deepEqual(
      await device.system.esim.status(),
      projectSystemStatus("device.esim.status", value),
    );
    assert.deepEqual(
      await device.system.apn.status(),
      projectSystemStatus("device.apn.status", value),
    );
    calls.length = 0;
    await invokeAll(device);
    assert.equal(calls.filter((call) => call.name === "status").length, 8);
    assert.deepEqual(
      calls
        .slice(8)
        .map(({ name, input }) => ({ name, ...(input ? { input } : {}) })),
      [
        { name: "timezone", input: { id: "Etc/UTC" } },
        { name: "proxy", input: { host: "proxy.invalid", port: 8080 } },
        { name: "disconnect" },
        { name: "enable" },
        { name: "disable" },
      ],
    );
    assert.ok(
      calls.every(
        (call) =>
          call.context.operationId === "current-system-call" &&
          call.context.signal instanceof AbortSignal,
      ),
    );
    const controls = new AndroidSystemControls(session.device.id, async () =>
      assert.fail("Invalid ordinary Client input must not reach Native I/O"),
    );
    session.connectSystemProxy = (input, context) =>
      controls.connectProxy(input, context);
    session.setSystemTimezone = (input, context) =>
      controls.setTimezone(input, context);
    await assert.rejects(
      async () =>
        device.system.proxy.connect({
          host: "proxy.invalid",
          port: 8080,
          password: "private-value",
        }),
      { code: "MOBILE_INVALID_ARGUMENT" },
    );
    await assert.rejects(
      async () =>
        device.system.timezone.set({ id: "Etc/UTC", appId: "foreign.app" }),
      { code: "MOBILE_INVALID_ARGUMENT" },
    );
    await device.disconnect();
    await assert.rejects(device.system.status(), {
      code: "MOBILE_CONNECTION_CLOSED",
    });
  } finally {
    AndroidCompanionDriver.prototype.prepare = prepared;
    MobileKnowledgeService.prototype.credential = credential;
    await client?.dispose();
  }
});
