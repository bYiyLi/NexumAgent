import test from "node:test";
import assert from "node:assert/strict";
import {
  AndroidSystemControls,
  parseSystemStatus,
  systemCapabilities,
} from "../dist/system/index.js";
import { MobileError } from "../dist/core/errors.js";
import { deviceId } from "../dist/drivers/android-adb/process.js";
import {
  deviceGeneration,
  deviceLockKey,
  withDeviceLock,
} from "../dist/core/locks.js";

const denied = () => ({
  status: "permission_required",
  basis: ["device_owner_required"],
  requiredPermissions: ["android.device_owner"],
});
const unavailable = () => ({
  status: "unsupported",
  basis: ["global_locale_public_write_unavailable"],
});
function state() {
  return {
    observedAt: Date.now(),
    language: {
      tags: ["en-US"],
      source: "android-locale-manager",
      write: unavailable(),
    },
    timezone: { id: "Etc/UTC", automatic: true, write: denied() },
    proxy: {
      kind: "none",
      host: null,
      port: null,
      pacConfigured: false,
      exclusionCount: 0,
      write: denied(),
    },
    location: {
      hardware: false,
      enabled: false,
      coarseGranted: false,
      fineGranted: false,
      write: unavailable(),
    },
    telephony: {
      hardware: false,
      carrierPrivileges: null,
      esimHardware: false,
      esimEnabled: null,
      writeEmbeddedSubscriptionsGranted: false,
      writeApnSettingsGranted: false,
    },
    management: { deviceOwner: false, profileOwner: false, ownAdmin: false },
    kiosk: {
      mode: "none",
      allowlisted: false,
      foreground: false,
      sessionOwned: false,
      write: denied(),
    },
    controls: {
      overlayPermission: false,
      interactive: true,
      keepAwakeMaximumMs: 600000,
    },
    coverage: { complete: false, warnings: ["carrier_privileges_unavailable"] },
  };
}
const response = () => ({
  performed: true,
  verified: true,
  effect: "confirmed",
  state: state(),
});
let serial = 0;
function client(request) {
  return new AndroidSystemControls(
    deviceId("system-unit-" + ++serial),
    request,
  );
}

test("system parser projects only bounded business facts and preserves unknown probes", () => {
  const raw = state();
  raw.installationId = "private-installation";
  raw.proxy.pacUrl = "https://private.invalid/?token=private-pac";
  raw.telephony.iccid = "private-subscription";
  raw.telephony.apnPassword = "private-apn";
  raw.management.sessionToken = "private-session";
  raw.proxy.kind = "unknown";
  raw.proxy.pacConfigured = null;
  raw.management.deviceOwner = null;
  raw.kiosk.foreground = null;
  const parsed = parseSystemStatus(raw);
  assert.equal(parsed.telephony.carrierPrivileges, null);
  assert.equal(parsed.management.deviceOwner, null);
  assert.equal(parsed.kiosk.foreground, null);
  assert.equal(parsed.proxy.pacConfigured, null);
  assert.ok(!JSON.stringify(parsed).includes("private-"));
  parsed.language.tags.push("fr");
  assert.deepEqual(raw.language.tags, ["en-US"]);
});

test("system parser rejects malformed state, accessors and credential-shaped proxy hosts", () => {
  for (const change of [
    (value) => {
      value.location.enabled = "false";
    },
    (value) => {
      value.proxy = {
        ...value.proxy,
        kind: "direct",
        host: "user:private@host",
        port: 8080,
      };
    },
    (value) => {
      value.proxy = {
        ...value.proxy,
        kind: "direct",
        host: "host",
        port: null,
      };
    },
    (value) => {
      value.timezone.write.basis = ["private value"];
    },
    (value) => {
      value.language.tags = ["en\nprivate"];
    },
    (value) => {
      value.coverage.warnings = ["private token"];
    },
    (value) => {
      Object.defineProperty(value.management, "deviceOwner", {
        get() {
          throw new Error("Private getter must not run");
        },
      });
    },
  ]) {
    const value = state();
    change(value);
    assert.throws(
      () => parseSystemStatus(value),
      (error) =>
        error.code === "MOBILE_PROTOCOL_ERROR" &&
        !JSON.stringify(error).includes("private"),
    );
  }
});

test("unknown observations cannot claim complete coverage even when Native omitted its warning", () => {
  for (const change of [
    (value) => {
      value.proxy.kind = "unknown";
    },
    (value) => {
      value.kiosk.mode = "unknown";
    },
    (value) => {
      value.management.deviceOwner = null;
    },
    (value) => {
      value.kiosk.foreground = null;
    },
    (value) => {
      value.location.hardware = null;
    },
    (value) => {
      value.telephony.esimHardware = true;
      value.telephony.esimEnabled = null;
    },
  ]) {
    const value = state();
    value.coverage = { complete: true, warnings: [] };
    change(value);
    assert.equal(parseSystemStatus(value).coverage.complete, false);
  }
  const absentHardware = state();
  absentHardware.coverage = { complete: true, warnings: [] };
  absentHardware.location.enabled = null;
  assert.equal(parseSystemStatus(absentHardware).coverage.complete, true);
});

test("an observed numeric IPv6 proxy host remains metadata without widening the write contract", () => {
  const value = state();
  value.proxy = {
    ...value.proxy,
    kind: "direct",
    host: "2001:db8::1",
    port: 8080,
  };
  assert.equal(parseSystemStatus(value).proxy.host, "2001:db8::1");
  const control = client(async () =>
    assert.fail("Must not dispatch an unsupported write input"),
  );
  assert.throws(
    () => control.connectProxy({ host: "2001:db8::1", port: 8080 }),
    { code: "MOBILE_INVALID_ARGUMENT" },
  );
});

test("capability summaries retain status-only limits and missing roles instead of claiming writes", () => {
  const capabilities = systemCapabilities(parseSystemStatus(state()));
  assert.equal(
    capabilities.find((entry) => entry.id === "SYS-02").status,
    "unsupported",
  );
  assert.equal(
    capabilities.find((entry) => entry.id === "SYS-03").status,
    "degraded",
  );
  assert.equal(
    capabilities.find((entry) => entry.id === "SYS-04").status,
    "degraded",
  );
  assert.equal(
    capabilities.find((entry) => entry.id === "SYS-05").status,
    "unsupported",
  );
  assert.equal(
    capabilities.find((entry) => entry.id === "SYS-06").status,
    "permission_required",
  );
  assert.equal(
    capabilities.find((entry) => entry.id === "ACT-06").status,
    "degraded",
  );
  assert.equal(
    capabilities.find((entry) => entry.id === "SYS-05").constraints.statusOnly,
    true,
  );
});

test("system status checks each current authorization and pre-call cancellation before I/O", async () => {
  let calls = 0;
  const control = client(async (endpoint, input, context, write) => {
    calls++;
    assert.equal(endpoint, "system/status");
    assert.deepEqual(input, {});
    assert.equal(write, false);
    assert.ok(
      context.deadline > Date.now() && context.deadline <= Date.now() + 30000,
    );
    return state();
  });
  const targets = [];
  await control.status({ authorize: (target) => targets.push(target) });
  assert.deepEqual(
    targets.map((target) => target.type),
    ["connection", "resource"],
  );
  assert.equal(targets[0].access, "system.status.read");
  await assert.rejects(
    control.status({
      authorize: () => {
        throw Object.assign(new Error("Denied"), { code: "PERMISSION_DENIED" });
      },
    }),
    { code: "PERMISSION_DENIED" },
  );
  await assert.rejects(control.status({ signal: AbortSignal.abort() }), {
    code: "MOBILE_CANCELLED",
  });
  await assert.rejects(control.status({ deadline: Infinity }), {
    code: "MOBILE_INVALID_ARGUMENT",
  });
  assert.equal(calls, 1);
});

test("system writes reject invalid fields, credentials and arbitrary kiosk targets before I/O", async () => {
  const control = client(async () => assert.fail("Must not dispatch"));
  for (const input of [
    { id: "not-a-timezone" },
    { id: "UTC", appId: "foreign.app" },
    { id: "UTC\nprivate" },
  ])
    assert.throws(() => control.setTimezone(input), {
      code: "MOBILE_INVALID_ARGUMENT",
    });
  for (const input of [
    { host: "user:private@proxy.invalid", port: 8080 },
    { host: "proxy.invalid", port: 0 },
    { host: "proxy.invalid", port: 8080, password: "private-value" },
    { host: "proxy.invalid", port: 8080, credentialReference: "file:private" },
    { host: "proxy.invalid", port: 8080, pacUrl: "https://proxy.invalid" },
    { host: "proxy.invalid", port: 8080, exclusions: ["$(private)"] },
  ])
    assert.throws(
      () => control.connectProxy(input),
      (error) =>
        error.code === "MOBILE_INVALID_ARGUMENT" &&
        !JSON.stringify(error).includes("private"),
    );
});

test("system mutators use fixed routes and distinct sensitive access with bounded plain input", async () => {
  const calls = [];
  const targets = [];
  const control = client(async (endpoint, input, context, write) => {
    calls.push({ endpoint, input, write });
    assert.ok(context.signal);
    return response();
  });
  const context = { authorize: (target) => targets.push(target) };
  await control.setTimezone({ id: "Etc/UTC" }, context);
  await control.connectProxy(
    {
      host: "proxy.invalid",
      port: 8080,
      exclusions: ["localhost", "*.example.invalid"],
    },
    context,
  );
  await control.disconnectProxy(context);
  await control.enableKiosk(context);
  await control.disableKiosk(context);
  assert.deepEqual(calls, [
    { endpoint: "system/timezone/set", input: { id: "Etc/UTC" }, write: true },
    {
      endpoint: "system/proxy/connect",
      input: {
        host: "proxy.invalid",
        port: 8080,
        exclusions: ["localhost", "*.example.invalid"],
      },
      write: true,
    },
    { endpoint: "system/proxy/disconnect", input: {}, write: true },
    { endpoint: "system/kiosk/enable", input: {}, write: true },
    { endpoint: "system/kiosk/disable", input: {}, write: true },
  ]);
  assert.deepEqual(
    new Set(targets.map((target) => target.access)),
    new Set([
      "system.timezone.write",
      "system.proxy.write",
      "system.kiosk.write",
    ]),
  );
});

test("proxy exclusions reject accessors, iterators and sparse entries before dispatch", () => {
  const control = client(async () => assert.fail("Must not dispatch"));
  const accessor = ["localhost"];
  Object.defineProperty(accessor, "0", {
    get() {
      throw new Error("Must not read");
    },
  });
  const iterator = ["localhost"];
  iterator[Symbol.iterator] = function* () {
    yield "user:private@proxy.invalid";
  };
  const every = ["localhost"];
  every.every = () => true;
  const sparse = new Array(1);
  for (const exclusions of [accessor, iterator, every, sparse])
    assert.throws(
      () =>
        control.connectProxy({ host: "proxy.invalid", port: 8080, exclusions }),
      { code: "MOBILE_INVALID_ARGUMENT" },
    );
});

test("system writes serialize on the existing physical device lock and recheck revoked authority", async () => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const serial = "system-shared-lock";
  const key = deviceLockKey(serial);
  const lock = withDeviceLock(key, {}, async () => {
    entered.resolve();
    await release.promise;
  });
  await entered.promise;
  let calls = 0;
  let allowed = true;
  const control = new AndroidSystemControls(deviceId(serial), async () => {
    calls++;
    return response();
  });
  const before = deviceGeneration(key);
  const writing = control.setTimezone(
    { id: "Etc/UTC" },
    {
      authorize: () => {
        if (!allowed)
          throw Object.assign(new Error("Revoked"), {
            code: "PERMISSION_DENIED",
          });
      },
    },
  );
  allowed = false;
  release.resolve();
  await lock;
  await assert.rejects(writing, { code: "PERMISSION_DENIED" });
  assert.equal(calls, 0);
  assert.equal(deviceGeneration(key), before);
});

test("write inputs are immutable while waiting and successful dispatch invalidates old nodes", async () => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const serial = "system-input-lock";
  const key = deviceLockKey(serial);
  const lock = withDeviceLock(key, {}, async () => {
    entered.resolve();
    await release.promise;
  });
  await entered.promise;
  const input = {
    host: "proxy.invalid",
    port: 8080,
    exclusions: ["localhost"],
  };
  let delivered;
  const control = new AndroidSystemControls(
    deviceId(serial),
    async (_route, value) => {
      delivered = value;
      return response();
    },
  );
  const before = deviceGeneration(key);
  const writing = control.connectProxy(input);
  input.host = "foreign.invalid";
  input.exclusions.push("foreign.invalid");
  release.resolve();
  await lock;
  await writing;
  assert.deepEqual(delivered, {
    host: "proxy.invalid",
    port: 8080,
    exclusions: ["localhost"],
  });
  assert.equal(deviceGeneration(key), before + 1);
});

test("Native permission refusal stays no-effect and uncertain writes are never retried", async () => {
  let calls = 0;
  const refusal = client(async () => {
    calls++;
    throw new MobileError(
      "MOBILE_PERMISSION_REQUIRED",
      "Device owner is required.",
    );
  });
  await assert.rejects(refusal.disconnectProxy(), {
    code: "MOBILE_PERMISSION_REQUIRED",
    effect: "no_effect",
  });
  const unknown = client(async () => {
    calls++;
    throw new Error("private transport details");
  });
  await assert.rejects(
    unknown.disableKiosk(),
    (error) =>
      error.effect === "unknown" && !JSON.stringify(error).includes("private"),
  );
  assert.equal(calls, 2);
});

test("malformed and late action replies retain unknown effects without another dispatch", async () => {
  for (const make of [
    () => ({ ...response(), verified: false }),
    () => ({ ...response(), effect: "no_effect" }),
    () => ({ ...response(), state: {} }),
  ]) {
    let calls = 0;
    const control = client(async () => {
      calls++;
      return make();
    });
    await assert.rejects(control.enableKiosk(), {
      code: "MOBILE_PROTOCOL_ERROR",
      effect: "unknown",
    });
    assert.equal(calls, 1);
  }
  const controller = new AbortController();
  let calls = 0;
  const control = client(async () => {
    calls++;
    controller.abort();
    return response();
  });
  await assert.rejects(
    control.setTimezone({ id: "Etc/UTC" }, { signal: controller.signal }),
    { code: "MOBILE_CANCELLED", effect: "unknown" },
  );
  assert.equal(calls, 1);
});
