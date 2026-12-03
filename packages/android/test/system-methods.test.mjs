import test from "node:test";
import assert from "node:assert/strict";
import { registerSystemMethods } from "../dist/extension/system-methods.js";

function harness() {
  const methods = {};
  const accesses = [];
  const writes = [];
  let revoked = false;
  const state = {
    language: { tags: ["en-US"], write: { status: "unsupported" } },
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
    management: { deviceOwner: false, profileOwner: false },
  };
  const session = {
    systemStatus: async () => state,
    setSystemTimezone: async (input, context) =>
      writes.push({ name: "timezone", input, context }),
    connectSystemProxy: async (input, context) =>
      writes.push({ name: "proxy", input, context }),
    disconnectSystemProxy: async (context) =>
      writes.push({ name: "proxy-disconnect", context }),
    enableSystemKiosk: async (context) =>
      writes.push({ name: "kiosk-enable", context }),
    disableSystemKiosk: async (context) =>
      writes.push({ name: "kiosk-disable", context }),
  };
  registerSystemMethods(
    (name, description, inputSchema, handle) => {
      methods[name] = { description, inputSchema, handle };
    },
    {
      session: (id, access) => {
        if (revoked)
          throw Object.assign(new Error("Revoked"), {
            code: "PERMISSION_DENIED",
          });
        accesses.push({ id, access });
        return session;
      },
      context: (call) => call,
    },
  );
  return {
    methods,
    accesses,
    writes,
    state,
    session,
    revoke: () => {
      revoked = true;
    },
  };
}

test("system public schemas are constrained and expose no undeveloped or credential-shaped action", () => {
  const h = harness();
  assert.equal(Object.keys(h.methods).length, 13);
  for (const method of Object.values(h.methods)) {
    assert.equal(method.inputSchema.type, "object");
    assert.equal(method.inputSchema.additionalProperties, false);
    assert.ok(method.inputSchema.required.includes("connectionId"));
    for (const forbidden of [
      "appId",
      "deviceId",
      "password",
      "username",
      "activationCode",
      "pacUrl",
      "shell",
      "credentialReference",
    ])
      assert.equal(method.inputSchema.properties[forbidden], undefined);
  }
  for (const absent of [
    "device.language.set",
    "device.profile.update",
    "device.esim.activate",
    "device.apn.set",
    "device.location.set",
  ])
    assert.equal(h.methods[absent], undefined);
  assert.equal(
    h.methods["device.proxy.connect"].inputSchema.properties.port.maximum,
    65535,
  );
});

test("read projections preserve real limits and require the current authorized session", async () => {
  const h = harness();
  assert.deepEqual(
    await h.methods["device.language.get"].handle({ connectionId: "own" }, {}),
    h.state.language,
  );
  assert.deepEqual(
    await h.methods["device.timezone.get"].handle({ connectionId: "own" }, {}),
    h.state.timezone,
  );
  const esim = await h.methods["device.esim.status"].handle(
    { connectionId: "own" },
    {},
  );
  assert.equal(esim.hardware, false);
  assert.equal(esim.enabled, null);
  assert.equal(esim.mutationExposed, false);
  const apn = await h.methods["device.apn.status"].handle(
    { connectionId: "own" },
    {},
  );
  assert.equal(apn.writeApnSettingsGranted, false);
  assert.ok(!("apns" in apn) && !("subscriptions" in esim));
  h.revoke();
  await assert.rejects(
    async () =>
      h.methods["device.system.status"].handle({ connectionId: "own" }, {}),
    { code: "PERMISSION_DENIED" },
  );
});

test("write adapters bind current connection, distinct access and exact implemented inputs", async () => {
  const h = harness();
  const context = { operationId: "current-call" };
  await h.methods["device.timezone.set"].handle(
    { connectionId: "own", id: "Etc/UTC", deviceId: "cannot-override" },
    context,
  );
  await h.methods["device.proxy.connect"].handle(
    {
      connectionId: "own",
      host: "proxy.invalid",
      port: 8080,
      password: "must-not-forward",
    },
    context,
  );
  await h.methods["device.kiosk.enable"].handle(
    { connectionId: "own", appId: "cannot-forward" },
    context,
  );
  assert.deepEqual(h.writes, [
    { name: "timezone", input: { id: "Etc/UTC" }, context },
    { name: "proxy", input: { host: "proxy.invalid", port: 8080 }, context },
    { name: "kiosk-enable", context },
  ]);
  assert.deepEqual(h.accesses, [
    { id: "own", access: "system.timezone.write" },
    { id: "own", access: "system.proxy.write" },
    { id: "own", access: "system.kiosk.write" },
  ]);
});

test("missing native operations return explicit unavailable rather than invoking a stub", async () => {
  const h = harness();
  delete h.session.connectSystemProxy;
  await assert.rejects(
    async () =>
      h.methods["device.proxy.connect"].handle(
        { connectionId: "own", host: "proxy.invalid", port: 8080 },
        {},
      ),
    { code: "MOBILE_CAPABILITY_UNAVAILABLE" },
  );
  delete h.session.systemStatus;
  await assert.rejects(
    async () =>
      h.methods["device.kiosk.enable"].handle({ connectionId: "own" }, {}),
    { code: "MOBILE_CAPABILITY_UNAVAILABLE" },
  );
  assert.deepEqual(h.writes, []);
});
