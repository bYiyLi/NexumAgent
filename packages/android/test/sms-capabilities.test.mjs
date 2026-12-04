import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { pathToFileURL } from "node:url";
const moduleURL = process.env.NEXUM_ANDROID_SMS_TEST_DIST
  ? pathToFileURL(
      path.join(process.env.NEXUM_ANDROID_SMS_TEST_DIST, "sms/capabilities.js"),
    )
  : new URL("../dist/sms/capabilities.js", import.meta.url);
const { publicSmsCapabilities, readSmsCapabilities } = await import(
  moduleURL.href
);
function raw() {
  return {
    schemaVersion: 1,
    observedAt: 1_800_000_000_000,
    source: "android-native",
    gatewayEnabled: false,
    hardware: {
      messaging: true,
      subscriptions: true,
      detection: "android-feature",
    },
    permissions: { send: true, read: true, receive: true, phoneState: true },
    subscriptions: {
      status: "available",
      items: [{ id: 1, simSlot: 0 }],
      defaultSmsSubscriptionId: 1,
    },
  };
}
test("SMS unit projection strips Native extras, SIM labels, phone number and message text", () => {
  const value = raw();
  value.installationId = "private-installation";
  value.message = "private-message";
  value.hardware.phoneNumber = "private-number";
  value.permissions.token = "private-token";
  value.subscriptions.items[0].iccid = "private-iccid";
  value.subscriptions.items[0].displayName = "private-sim-label";
  const result = publicSmsCapabilities(value);
  assert.equal(result.gatewayEnabled, false);
  assert.equal(result.operationApproval, "unavailable");
  assert.deepEqual(result.subscriptions.items, [{ id: 1, simSlot: 0 }]);
  assert.doesNotMatch(JSON.stringify(result), /private-/);
  assert.deepEqual(result.operations.send, {
    status: "configuration_required",
    reason: "sms_gateway_disabled",
  });
});
test("SMS unit absent hardware remains unsupported even with a retained enabled gateway", () => {
  const value = raw();
  value.hardware.messaging = false;
  value.hardware.subscriptions = false;
  value.gatewayEnabled = true;
  value.subscriptions = {
    status: "unsupported",
    items: [],
    defaultSmsSubscriptionId: null,
    reason: "subscription_feature_absent",
  };
  const result = publicSmsCapabilities(value);
  assert.deepEqual(result.operations.send, {
    status: "unsupported",
    reason: "messaging_feature_absent",
  });
  assert.equal(result.operations.read.status, "unsupported");
});
test("SMS unit legacy unknown capability remains unknown", () => {
  const value = raw();
  value.hardware.messaging = null;
  value.hardware.detection = "legacy-telephony-manager";
  assert.deepEqual(publicSmsCapabilities(value).operations.send, {
    status: "unavailable",
    reason: "messaging_capability_unknown",
  });
});
test("SMS unit Android permission states and trusted action approval are separate", () => {
  const value = raw();
  value.gatewayEnabled = true;
  value.permissions.send = false;
  value.permissions.read = false;
  let result = publicSmsCapabilities(value);
  assert.deepEqual(result.operations.send, {
    status: "permission_required",
    reason: "send_sms_permission_required",
  });
  assert.deepEqual(result.operations.read, {
    status: "permission_required",
    reason: "read_sms_permission_required",
  });
  value.permissions.send = true;
  value.permissions.read = true;
  value.operationApproval = "approved";
  value.operations = { send: { status: "available" } };
  result = publicSmsCapabilities(value);
  assert.equal(result.operationApproval, "unavailable");
  assert.deepEqual(result.operations.send, {
    status: "configuration_required",
    reason: "trusted_action_approval_unavailable",
  });
  assert.equal(
    result.operations.read.reason,
    "trusted_action_approval_unavailable",
  );
});
test("SMS unit subscription metadata cannot claim invalid/default/duplicate SIM identity", () => {
  for (const mutate of [
    (v) => {
      v.subscriptions.items.push({ id: 1, simSlot: 1 });
    },
    (v) => {
      v.subscriptions.items[0].simSlot = -1;
    },
    (v) => {
      v.subscriptions.items[0].id = 2_147_483_648;
    },
    (v) => {
      v.subscriptions.defaultSmsSubscriptionId = 99;
    },
    (v) => {
      v.subscriptions.items = new Array(17).fill({ id: 1, simSlot: 0 });
    },
    (v) => {
      v.subscriptions.status = "permission_required";
      v.subscriptions.reason = "read_phone_state_permission_required";
    },
    (v) => {
      v.permissions.phoneState = false;
    },
    (v) => {
      v.hardware.subscriptions = false;
    },
    (v) => {
      v.subscriptions.status = "unavailable";
      v.subscriptions.reason = "arbitrary-private-text";
    },
  ]) {
    const value = raw();
    mutate(value);
    assert.throws(() => publicSmsCapabilities(value), {
      code: "MOBILE_PROTOCOL_ERROR",
    });
  }
});
test("SMS unit no active SIM has a specific blocked result", () => {
  const value = raw();
  value.gatewayEnabled = true;
  value.subscriptions.items = [];
  value.subscriptions.defaultSmsSubscriptionId = null;
  assert.deepEqual(publicSmsCapabilities(value).operations.send, {
    status: "configuration_required",
    reason: "no_active_sms_subscription",
  });
});
test("SMS unit subscription permission loss stays unavailable without stale metadata", () => {
  const value = raw();
  value.gatewayEnabled = true;
  value.subscriptions = {
    status: "unavailable",
    items: [],
    defaultSmsSubscriptionId: null,
    reason: "subscription_permission_changed",
  };
  assert.deepEqual(publicSmsCapabilities(value).operations.send, {
    status: "unavailable",
    reason: "subscription_permission_changed",
  });
});
test("SMS unit public method checks current authority and cancellation before probe", async () => {
  let probes = 0;
  const session = {
    device: { id: "test-device" },
    smsCapabilities: async () => {
      probes++;
      return raw();
    },
  };
  const targets = [];
  const result = await readSmsCapabilities(session, {
    authorize: (target) => targets.push(target),
  });
  assert.equal(result.source, "android-native");
  assert.equal(probes, 1);
  assert.deepEqual(targets, [
    { type: "connection", value: "test-device", access: "sms.capabilities" },
  ]);
  await assert.rejects(
    readSmsCapabilities(session, {
      authorize: () => {
        throw Object.assign(new Error("Denied"), { code: "PERMISSION_DENIED" });
      },
    }),
    { code: "PERMISSION_DENIED" },
  );
  await assert.rejects(
    readSmsCapabilities(session, { signal: AbortSignal.abort() }),
    { code: "MOBILE_CANCELLED" },
  );
  assert.equal(probes, 1);
  await assert.rejects(readSmsCapabilities({ device: { id: "test-device" } }), {
    code: "MOBILE_CAPABILITY_UNAVAILABLE",
  });
});
test("SMS unit cancellation during the read never returns the late observation", async () => {
  const controller = new AbortController();
  const session = {
    device: { id: "test-device" },
    smsCapabilities: async () => {
      controller.abort();
      return raw();
    },
  };
  await assert.rejects(
    readSmsCapabilities(session, { signal: controller.signal }),
    { code: "MOBILE_CANCELLED" },
  );
});
test("SMS unit malformed required capability facts are rejected", () => {
  for (const value of [null, undefined, [], true]) {
    assert.throws(() => publicSmsCapabilities(value), {
      code: "MOBILE_PROTOCOL_ERROR",
    });
  }
  for (const mutate of [
    (v) => {
      v.schemaVersion = 2;
    },
    (v) => {
      delete v.observedAt;
    },
    (v) => {
      v.observedAt = Infinity;
    },
    (v) => {
      v.hardware.messaging = "true";
    },
    (v) => {
      v.permissions.read = "yes";
    },
    (v) => {
      v.source = "mock";
    },
    (v) => {
      v.subscriptions.items = {};
    },
    (v) => {
      v.subscriptions.status = "available";
      v.subscriptions.reason = "subscription_feature_absent";
    },
  ]) {
    const value = raw();
    mutate(value);
    assert.throws(() => publicSmsCapabilities(value), {
      code: "MOBILE_PROTOCOL_ERROR",
    });
  }
});

test("SMS unit shared slots and unknown slots preserve valid subscription IDs", () => {
  const value = raw();
  value.subscriptions.items = [
    { id: 1, simSlot: 0 },
    { id: 2, simSlot: 0 },
    { id: 3, simSlot: null },
  ];
  const result = publicSmsCapabilities(value);
  assert.deepEqual(result.subscriptions.items, value.subscriptions.items);
  assert.equal(result.subscriptions.status, "available");
});
