import test from "node:test";
import assert from "node:assert/strict";
import { publicPhoneState } from "../dist/core/phone-state.js";

const snapshot = () => ({
  observedAt: 1796198400000,
  foregroundApp: { id: "com.example" },
  focus: {
    resourceId: "com.example:id/input",
    className: "android.widget.EditText",
    editable: true,
    password: true,
  },
  keyboard: { visible: true, source: "android-accessibility-windows" },
  interactive: true,
  locked: false,
  coverage: { source: "android-native", complete: true, warnings: [] },
});
const device = {
  name: "Android",
  model: "Test",
  osVersion: "13",
  apiLevel: 33,
  accessibilityEnabled: true,
  permissions: { accessibility: true, notificationAccess: false },
  protocolVersion: "nexum-mobile/v1",
  sessionCount: 1,
};

test("public phone state preserves observed business facts and drops private identities at every level", () => {
  const native = snapshot();
  native.installationId = "private-installation";
  native.focus.text = "private-password-value";
  native.focus.leaseId = "private-lease";
  const result = publicPhoneState(
    {
      ...device,
      installationId: "private-installation",
      eventStreamId: "private-stream",
      sessionToken: "private-session",
      permissions: {
        ...device.permissions,
        installationId: "private-nested-install",
      },
      controls: { interactive: true, eventStreamId: "private-controls" },
      media: { bytes: 12, sessionToken: "private-media" },
    },
    native,
  );
  assert.equal(result.foregroundApp.id, "com.example");
  assert.equal(result.focus.password, true);
  assert.equal(result.keyboard.visible, true);
  assert.equal(result.media.bytes, 12);
  assert.equal(result.permissions.accessibility, true);
  assert.equal(result.coverage.complete, true);
  assert.ok(!JSON.stringify(result).includes("private-"));
  assert.ok(!("text" in result.focus));
});

test("empty or missing keyboard evidence remains null with an explicit stable reason", () => {
  const native = snapshot();
  native.keyboard = {
    visible: null,
    source: "android-accessibility-windows",
    reason: "keyboard_window_snapshot_empty",
  };
  native.coverage = {
    source: "android-native",
    complete: false,
    warnings: ["keyboard_window_snapshot_empty"],
  };
  const state = publicPhoneState(device, native);
  assert.equal(state.keyboard.visible, null);
  assert.equal(state.keyboard.reason, "keyboard_window_snapshot_empty");
  assert.equal(state.coverage.complete, false);
});

test("legacy Companion preserves public status while marking unobserved phone fields unknown", () => {
  const state = publicPhoneState({
    ...device,
    installationId: "private-install",
    controls: { interactive: false, companionForeground: true },
  });
  assert.equal(state.permissions.accessibility, true);
  assert.equal(state.interactive, false);
  assert.equal(state.foregroundApp, null);
  assert.equal(state.keyboard.visible, null);
  assert.equal(state.coverage.source, "companion-status-only");
  assert.equal(state.coverage.complete, false);
  assert.ok(!JSON.stringify(state).includes("private-install"));
});

test("malformed phone fields reject with redacted protocol error", () => {
  for (const invalid of [
    {
      ...snapshot(),
      keyboard: { visible: "false", source: "android-accessibility-windows" },
    },
    {
      ...snapshot(),
      keyboard: { visible: null, source: "android-accessibility-windows" },
    },
    { ...snapshot(), focus: { text: "private-password-value" } },
    {
      ...snapshot(),
      coverage: {
        source: "android-native",
        complete: true,
        warnings: ["private token value"],
      },
    },
  ])
    assert.throws(
      () => publicPhoneState(device, invalid),
      (error) =>
        error.code === "MOBILE_PROTOCOL_ERROR" &&
        !JSON.stringify(error).includes("private"),
    );
});
