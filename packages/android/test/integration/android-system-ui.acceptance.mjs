import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  createAndroidAdbClient,
  createAndroidCompanionClient,
  verifyState,
} from "../../dist/client/index.js";
import { AndroidAdbDriver } from "../../dist/drivers/android-adb/index.js";
import { AndroidDeviceServices } from "../../dist/drivers/android-adb/services.js";

// 只操作自有测试 Activity 和明确指定的自有 POST_NOTIFICATIONS 权限。
// ADB 用于动态发现与 Forward 收尾证据，业务操作全部经过公开 Client。
const adbPath = process.env.NEXUM_ANDROID_ADB;
assert.ok(adbPath, "Set NEXUM_ANDROID_ADB to the approved ADB executable");
const appId = "com.nexum.mobile.testapp";
const companionApp = "com.nexum.mobile.companion";
const permission = "android.permission.POST_NOTIFICATIONS";
const adb = new AndroidAdbDriver({ adbPath });
const timeoutMs = 180_000;
const call = {
  deadline: Date.now() + timeoutMs,
  signal: AbortSignal.timeout(timeoutMs),
  operationId: "phase56-system-ui-acceptance",
};
const setup = createAndroidAdbClient({ adbPath, context: call });
const client = createAndroidCompanionClient({ adbPath, context: call });
const checks = [];
const cleanup = [];
let operation = "discover";
let selected;
let device;
let initialPermission;
let forwardsBefore;
let failure;
const context = () => ({
  deadline: Date.now() + 20_000,
  operationId: "phase56-system-ui-setup",
});
const nodes = (tree) => tree.flatMap((node) => [node, ...nodes(node.children)]);
const own = (view, id) =>
  nodes(view.tree).find((node) => node.resourceId === `${appId}:id/${id}`);
const code = (error) =>
  typeof error?.code === "string" && /^[A-Z][A-Z0-9_]{0,95}$/.test(error.code)
    ? error.code
    : "ACCEPTANCE_FAILED";
const forwards = async () =>
  (await adb.runner.run(["forward", "--list"], context()))
    .toString()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .sort();
async function phoneState(matches) {
  const deadline = Date.now() + 8000;
  do {
    const state = await device.phoneState();
    assert.ok(
      !("installationId" in state) &&
        !("eventStreamId" in state) &&
        !("sessionToken" in state),
    );
    if (matches(state)) return state;
    await delay(100);
  } while (Date.now() < deadline);
  assert.fail("The expected own-Activity phone metadata was not observed");
}

try {
  const devices = (await client.devices.discover()).filter(
    (item) => item.status === "online",
  );
  selected = process.env.NEXUM_ANDROID_DEVICE_ID
    ? devices.find((item) => item.id === process.env.NEXUM_ANDROID_DEVICE_ID)
    : devices.length === 1
      ? devices[0]
      : undefined;
  assert.ok(selected, "Select one approved online Android test device");
  forwardsBefore = await forwards();
  const helper = await setup.devices.connect({ deviceId: selected.id });
  operation = "pair-own-companion";
  await helper.apps.launch({ appId: companionApp });
  assert.equal((await helper.observe()).foregroundApp?.id, companionApp);
  await helper.ui.tapText({ text: "允许配对" });
  device = await client.devices.connect({ deviceId: selected.id });

  operation = "device-health-and-time";
  assert.equal((await device.health()).transportState, "online");
  assert.notEqual((await device.diagnose()).status, "blocked");
  const time = await device.time();
  assert.ok(Number.isSafeInteger(time.epochMs) && time.epochMs > 0);
  assert.equal(time.resolutionMs, 1000);
  const timezone = await device.timezone();
  assert.ok(timezone.id.length > 0);
  checks.push({
    check: "public-device-health-diagnose-time-timezone",
    passed: true,
  });

  operation = "public-find-and-tap-text";
  await device.apps.launch({ appId });
  await verifyState(
    () => device.observe(),
    (view) => view.foregroundApp?.id === appId,
  );
  const resetText = own(await device.observe(), "reset")?.text;
  assert.equal(resetText?.toLowerCase(), "reset counter");
  await device.ui.tapText({ text: resetText });
  await verifyState(
    () => device.observe(),
    (view) => own(view, "counter")?.text === "Count: 0",
  );
  assert.equal(
    (await device.ui.findNodes({ resourceId: `${appId}:id/increment` })).length,
    1,
  );
  assert.deepEqual(
    await device.ui.findNodes({ resourceId: `${appId}:id/not_present` }),
    [],
  );
  const incrementText = own(await device.observe(), "increment")?.text;
  assert.equal(incrementText?.toLowerCase(), "increment");
  await device.ui.tapText({ text: incrementText });
  await verifyState(
    () => device.observe(),
    (view) => own(view, "counter")?.text === "Count: 1",
  );
  checks.push({
    check: "public-find-nodes-and-tap-text-count-once",
    passed: true,
  });

  operation = "native-focus-and-keyboard";
  const input = await device.ui.find({ resourceId: `${appId}:id/input` });
  await device.ui.tapNode(input);
  const keyboardShown = await phoneState(
    (state) =>
      state.foregroundApp?.id === appId &&
      state.focus?.resourceId === `${appId}:id/input` &&
      state.focus.editable === true &&
      state.keyboard.visible === true,
  );
  assert.equal(keyboardShown.focus.password, false);
  assert.equal(typeof keyboardShown.interactive, "boolean");
  assert.equal(typeof keyboardShown.locked, "boolean");
  assert.ok(
    !("text" in keyboardShown.focus) && !("hintText" in keyboardShown.focus),
  );
  await device.actions.global({ action: "back" });
  await phoneState(
    (state) =>
      state.foregroundApp?.id === appId && state.keyboard.visible === false,
  );
  checks.push({
    check: "real-foreground-focus-and-keyboard-visible-hidden",
    passed: true,
  });

  operation = "public-scroll-search-and-budgets";
  const result = await device.ui.scrollUntil({
    resourceId: `${appId}:id/bottom_target`,
    direction: "down",
    maxScrolls: 20,
    timeoutMs: 60_000,
  });
  assert.equal(result.node.resourceId, `${appId}:id/bottom_target`);
  await assert.rejects(
    device.ui.scrollUntil({
      text: "phase56-absent-target",
      direction: "down",
      maxScrolls: 0,
    }),
    { code: "MOBILE_NODE_NOT_FOUND", effect: "no_effect" },
  );
  await assert.rejects(
    device.ui.scrollUntil({
      text: "phase56-absent-target",
      direction: "down",
      maxScrolls: 10,
      timeoutMs: 15_000,
    }),
    { code: "MOBILE_SCROLL_STALLED", effect: "unknown" },
  );
  checks.push({
    check: "public-scroll-find-zero-budget-and-stagnation",
    passed: true,
    scrollsToTarget: result.scrolls,
  });

  operation = "public-deep-link-inspection-and-resolution";
  const inspection = await device.apps.inspectDeepLinks({ appId });
  assert.ok(
    inspection.filters.some(
      (filter) =>
        filter.component === `${appId}/.FixtureActivity` &&
        filter.schemes.includes("nexum-test") &&
        filter.authorities.some((authority) => authority.host === "fixture") &&
        filter.paths.some(
          (rule) => rule.type === "literal" && rule.value === "/verify",
        ),
    ),
  );
  assert.equal(inspection.coverage.complete, false);
  const tag = randomUUID();
  const uri = `nexum-test://fixture/verify?tag=${tag}`;
  const matches = await device.apps.resolveDeepLink({ uri, appId });
  assert.equal(matches.length, 1);
  assert.equal(matches[0].component, `${appId}/.FixtureActivity`);
  await device.apps.openDeepLink({ uri, appId });
  await verifyState(
    () => device.observe(),
    (view) =>
      view.foregroundApp?.id === appId &&
      (own(view, "fixture_deep_link_tag")?.text ?? "").includes(tag),
  );
  checks.push({
    check: "public-deep-link-declarations-resolution-and-state-readback",
    passed: true,
    coverageComplete: false,
  });

  operation = "public-own-runtime-permission-roundtrip";
  initialPermission = (await device.apps.permissionState({ appId, permission }))
    .granted;
  await device.apps.grantPermission({ appId, permission });
  assert.equal(
    (await device.apps.permissionState({ appId, permission })).granted,
    true,
  );
  await device.apps.revokePermission({ appId, permission });
  assert.equal(
    (await device.apps.permissionState({ appId, permission })).granted,
    false,
  );
  checks.push({
    check: "public-own-permission-grant-revoke-and-readback",
    passed: true,
  });
} catch (error) {
  failure = {
    operation,
    code: code(error),
    ...(["no_effect", "unknown", "confirmed"].includes(error?.effect)
      ? { effect: error.effect }
      : {}),
  };
} finally {
  if (initialPermission !== undefined && selected) {
    try {
      const services = new AndroidDeviceServices({
        adbPath,
        allowedDeviceRoots: [],
      });
      const input = { deviceId: selected.id, appId, permission };
      const current = await services.permissionState(input, context());
      if (current.granted !== initialPermission)
        await services.setPermission(
          { ...input, granted: initialPermission },
          context(),
        );
      assert.equal(
        (await services.permissionState(input, context())).granted,
        initialPermission,
      );
      cleanup.push({ check: "own-runtime-permission-restored", passed: true });
    } catch (error) {
      cleanup.push({
        check: "own-runtime-permission-restored",
        passed: false,
        code: code(error),
      });
    }
  }
  for (const value of [client, setup]) {
    try {
      await value.dispose();
      cleanup.push({ check: "client-disposed", passed: true });
    } catch (error) {
      cleanup.push({
        check: "client-disposed",
        passed: false,
        code: code(error),
      });
    }
  }
  if (forwardsBefore) {
    try {
      assert.deepEqual(await forwards(), forwardsBefore);
      cleanup.push({ check: "forward-baseline-restored", passed: true });
    } catch (error) {
      cleanup.push({
        check: "forward-baseline-restored",
        passed: false,
        code: code(error),
      });
    }
  }
}
const passed = !failure && cleanup.every((check) => check.passed);
console.log(
  JSON.stringify({ passed, checks, cleanup, ...(failure ? { failure } : {}) }),
);
if (!passed) process.exitCode = 1;
