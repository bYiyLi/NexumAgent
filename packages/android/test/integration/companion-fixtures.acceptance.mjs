import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  createAndroidCompanionClient,
  verifyState,
} from "../../dist/client/index.js";
import {
  AndroidAdbDriver,
  deviceSerial,
} from "../../dist/drivers/android-adb/index.js";

// 主能力只走公开 Client；ADB 只负责配对、公开授权 UI 与只读基线。
// 通知验收只检查固定自有通知的元数据，不读取或输出通知内容。
const adbPath = process.env.NEXUM_ANDROID_ADB;
assert.ok(adbPath, "Set NEXUM_ANDROID_ADB to the approved ADB executable");
const adb = new AndroidAdbDriver({ adbPath });
const client = createAndroidCompanionClient({
  adbPath,
  context: { operationId: "phase56-own-fixtures" },
});
const fixtureApp = "com.nexum.mobile.testapp";
const companionApp = "com.nexum.mobile.companion";
const ownLabel = "Nexum Link";
const fixtureLabel = "Nexum Mobile Test";
const ownListener = `${companionApp}/${companionApp}.MobileNotificationListener`;
const ownAccessibility = `${companionApp}/${companionApp}.MobileAccessibilityService`;
const postPermission = "android.permission.POST_NOTIFICATIONS";
const noticeId = 5602;
const noticeKeys = [
  "notificationId",
  "notificationKeyHash",
  "ongoing",
  "packageName",
];
// 固定非敏感假标记；只用于内存比较，任何结果或异常输出都不包含这些值。
const passwordMarkers = [
  "NEXUM_TEST_ONLY_FAKE_PASSWORD_VALUE_56",
  "NEXUM_TEST_ONLY_FAKE_PASSWORD_HINT_56",
  "NEXUM_TEST_ONLY_FAKE_PASSWORD_LABEL_56",
];
const checks = [];
const privacyEvidence = {};
const restorationFailures = [];
const cleanupFailures = [];
let operation = "initialization";
let serial;
let selected;
let adbSession;
let device;
let forwardsBefore;
let listenersBefore;
let accessibilityBefore;
let postBefore;
let ownNoticeMayExist = false;
let noticeCleared = false;
let listenerRestored = false;
let postRestored = false;
let clientDisposed = false;
let forwardsRestored = false;
let postedSequence;
let removedSequence;
let acknowledgedSequence;
let postedHash;
let matchingOwnHash = false;
let lastSettingsStructure;
let failure;
let failureOperation;
const context = (name) => {
  operation = name;
  return {
    deadline: Date.now() + 30_000,
    operationId: `phase56-own-fixtures-${name}`,
  };
};
const all = (tree) => tree.flatMap((item) => [item, ...all(item.children)]);
const label = (item) => (item.text || item.label || "").trim();
const ownNode = (view, suffix) =>
  all(view.tree).find(
    (item) => item.resourceId === `${fixtureApp}:id/${suffix}`,
  );
const same = (left, right) => left.join("\n") === right.join("\n");
const visible = (item) =>
  item.visible &&
  item.enabled &&
  item.bounds?.width > 0 &&
  item.bounds?.height > 0;
const settingsNode = (item) =>
  visible(item) &&
  [
    "com.android.settings",
    "com.android.permissioncontroller",
    "android",
  ].includes(item.native?.packageName);
const safeError = (error, at = operation) => ({
  operation: at,
  code:
    typeof error?.code === "string" && /^[A-Z][A-Z0-9_]{0,95}$/.test(error.code)
      ? error.code
      : "ACCEPTANCE_ASSERTION_FAILED",
  ...(["no_effect", "unknown", "confirmed"].includes(error?.effect)
    ? { effect: error.effect }
    : {}),
});

function paths(tree, parents = []) {
  return tree.flatMap((item) => {
    const path = [...parents, item];
    return [{ item, path }, ...paths(item.children, path)];
  });
}
const clickable = (path) =>
  [...path].reverse().find((item) => visible(item) && item.clickable);

async function eventually(read, matches, message, timeoutMs = 12_000) {
  const deadline = Date.now() + timeoutMs;
  do {
    const value = await read();
    if (matches(value)) return value;
    await delay(120);
  } while (Date.now() < deadline);
  assert.fail(message);
}

async function forwards() {
  return (await adb.runner.run(["forward", "--list"], context("read-forwards")))
    .toString()
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/).join(" "))
    .filter(Boolean)
    .sort();
}

async function secureServices(key) {
  assert.ok(
    [
      "enabled_notification_listeners",
      "enabled_accessibility_services",
    ].includes(key),
  );
  const value = (
    await adb.runner.shell(
      serial,
      ["settings", "get", "secure", key],
      context("read-complete-service-baseline"),
    )
  )
    .toString()
    .trim();
  if (!value || value === "null") return [];
  return [
    ...new Set(
      value.split(":").map((component) => {
        assert.ok(
          /^[A-Za-z][A-Za-z0-9_.]*\/\.?[A-Za-z][A-Za-z0-9_.$]*$/.test(
            component,
          ),
        );
        const [app, name] = component.split("/");
        return `${app}/${name.startsWith(".") ? app : ""}${name}`;
      }),
    ),
  ].sort();
}

async function readPostPermission() {
  const user = (
    await adb.runner.shell(
      serial,
      ["am", "get-current-user"],
      context("read-current-user"),
    )
  )
    .toString()
    .trim();
  assert.ok(/^\d+$/.test(user));
  const dump = (
    await adb.runner.shell(
      serial,
      ["dumpsys", "package", fixtureApp],
      context("read-own-post-permission"),
    )
  ).toString();
  const start = dump.search(new RegExp(`^    User ${user}:`, "m"));
  assert.ok(
    start >= 0,
    "Own package permission state must identify the current Android user",
  );
  const block = dump.slice(start).split(/\n    User \d+:/)[0];
  const line = block
    .split(/\r?\n/)
    .find((item) => item.trim().startsWith(`${postPermission}:`));
  const granted = line?.match(/\bgranted=(true|false)\b/)?.[1];
  assert.ok(
    granted !== undefined,
    "Own POST_NOTIFICATIONS state must be readable",
  );
  return granted === "true";
}

async function tapAdbObserved(view, target, name) {
  assert.ok(
    target && visible(target) && target.clickable,
    "A unique known system UI target must be clickable",
  );
  try {
    const receipt = await adbSession.tapNode(
      { nodeId: target.id, observationId: view.observationId },
      context(name),
    );
    assert.equal(receipt.status, "completed");
    return true;
  } catch (error) {
    if (
      error.code === "MOBILE_STALE_OBSERVATION" &&
      error.effect === "no_effect"
    )
      return false;
    throw error;
  }
}

async function pairOwnClient() {
  await adb.runner.shell(
    serial,
    ["am", "start", "-W", "-n", `${companionApp}/.MainActivity`],
    context("launch-own-pairing"),
    true,
  );
  await eventually(
    () => adbSession.observe(context("observe-own-pairing")),
    (view) =>
      view.foregroundApp?.id === companionApp &&
      all(view.tree).some((item) => label(item) === "允许配对"),
    "Own pairing Activity must be visible",
  );
  let pairedButton = false;
  for (let attempt = 0; attempt < 4 && !pairedButton; attempt++) {
    const view = await adbSession.observe(context("fresh-own-pairing"));
    assert.equal(view.foregroundApp?.id, companionApp);
    const matches = all(view.tree).filter(
      (item) => visible(item) && item.clickable && label(item) === "允许配对",
    );
    assert.equal(matches.length, 1);
    pairedButton = await tapAdbObserved(view, matches[0], "allow-own-pairing");
  }
  assert.ok(pairedButton);
  operation = "connect-public-companion-client";
  device = await client.devices.connect({
    deviceId: selected.id,
    driverId: "android-companion",
  });
}

async function expectFixture(matches, name) {
  operation = name;
  return await verifyState(
    () => device.observe(),
    (view) => view.foregroundApp?.id === fixtureApp && matches(view),
    context(name),
    { timeoutMs: 10_000, intervalMs: 100 },
  );
}

async function openFixture(uri = "nexum-test://fixture/verify") {
  operation = "public-app-bound-deep-link";
  const receipt = await device.apps.openDeepLink({ appId: fixtureApp, uri });
  assert.equal(receipt.dispatched, true);
}

async function fixtureTarget(suffix) {
  for (let scroll = 0; scroll <= 6; scroll++) {
    operation = "observe-owned-fixture-target";
    const view = await device.observe();
    assert.equal(view.foregroundApp?.id, fixtureApp);
    const target = ownNode(view, suffix);
    const bounds = target?.bounds;
    if (
      target &&
      visible(target) &&
      bounds &&
      bounds.y >= 0 &&
      bounds.y + bounds.height <= view.display.height &&
      bounds.x >= 0 &&
      bounds.x + bounds.width <= view.display.width
    )
      return { view, target };
    assert.ok(
      scroll < 6,
      "Own fixture target must become visible within bounded scrolling",
    );
    operation = "public-fixture-scroll";
    const receipt = await device.actions.scroll({
      direction: bounds && bounds.y < 0 ? "up" : "down",
      distance: Math.floor(view.display.height * 0.35),
    });
    assert.equal(receipt.status, "completed");
  }
}

async function tapFixture(suffix, name) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const { view, target } = await fixtureTarget(suffix);
    assert.ok(target.clickable);
    operation = name;
    try {
      const receipt = await device.ui.tapNode({
        nodeId: target.id,
        observationId: view.observationId,
      });
      assert.equal(receipt.status, "completed");
      return;
    } catch (error) {
      if (
        error.code !== "MOBILE_STALE_OBSERVATION" ||
        error.effect !== "no_effect" ||
        attempt === 3
      )
        throw error;
    }
  }
}

const point = ({ view, target }) => {
  assert.equal(view.display.coordinateUnit, "px");
  const { x, y, width, height } = target.bounds;
  return {
    x: Math.floor(x + width / 2),
    y: Math.floor(y + height / 2),
    coordinateUnit: "px",
  };
};

function listenerPage(view, enabled, ownDialogPreviouslySeen) {
  const entries = paths(view.tree);
  const ownHeader = entries.some(
    ({ item }) => settingsNode(item) && label(item).includes(ownLabel),
  );
  const dialogIds = new Set([
    "com.android.settings:id/allow_button",
    "com.android.settings:id/deny_button",
    "android:id/button1",
    "android:id/button2",
  ]);
  const ownWarningButtons =
    entries.some(
      ({ item }) =>
        item.native?.packageName === "com.android.settings" &&
        item.resourceId === "com.android.settings:id/allow_button",
    ) &&
    entries.some(
      ({ item }) =>
        item.native?.packageName === "com.android.settings" &&
        item.resourceId === "com.android.settings:id/deny_button",
    );
  const ownDialog = ownHeader || (ownDialogPreviouslySeen && ownWarningButtons);
  const confirm = entries.filter(
    ({ item }) =>
      ["com.android.settings", "android"].includes(item.native?.packageName) &&
      (enabled
        ? item.resourceId === "com.android.settings:id/allow_button"
        : item.resourceId === "android:id/button1") &&
      (enabled ? /^(允许|Allow)$/i : /^(停用|Turn off)$/i).test(label(item)),
  );
  if (ownDialog && confirm.length) {
    assert.equal(
      confirm.length,
      1,
      "Own listener confirmation must be unambiguous",
    );
    const target = clickable(confirm[0].path);
    if (
      target &&
      target.bounds.y >= 0 &&
      target.bounds.y + target.bounds.height <= view.display.height
    )
      return { kind: "confirmation", target };
    const buttonBounds = confirm[0].item.bounds;
    if (
      buttonBounds?.height > 0 &&
      buttonBounds.y >= 0 &&
      buttonBounds.y + buttonBounds.height <= view.display.height
    )
      return { kind: "unknown-confirmation" };
    const scroll = entries.find(
      ({ item }) =>
        settingsNode(item) &&
        item.scrollable &&
        item.className?.endsWith("ScrollView"),
    );
    if (enabled && ownWarningButtons && scroll)
      return { kind: "confirmation-scroll", target: scroll.item };
    return { kind: "unknown-confirmation" };
  }
  if (
    ownHeader &&
    entries.some(
      ({ item }) => settingsNode(item) && dialogIds.has(item.resourceId),
    )
  )
    return { kind: "unknown-confirmation" };
  // API 33 主开关有固定标题和 switch_widget；另外四个 CheckBox 过滤项不属于授权开关。
  const mainLabels = entries.filter(
    ({ item }) =>
      settingsNode(item) &&
      /^(授予通知使用权|Allow notification access)$/i.test(label(item)),
  );
  if (ownHeader && mainLabels.length) {
    assert.equal(
      mainLabels.length,
      1,
      "Own listener main permission label must be unique",
    );
    const row = clickable(mainLabels[0].path);
    assert.ok(row, "Own listener main permission row must be clickable");
    const widgets = all([row]).filter(
      (item) =>
        settingsNode(item) && item.resourceId === "android:id/switch_widget",
    );
    assert.equal(
      widgets.length,
      1,
      "Own listener permission row must contain the exact main switch",
    );
    assert.ok(!widgets[0].className?.includes("CheckBox"));
    return { kind: "switch", target: row, checked: widgets[0].checked };
  }
  // entity_header_title 不是列表行，避免详情页加载时误点 App 信息头部。
  const ownRows = entries.filter(
    ({ item }) =>
      settingsNode(item) &&
      label(item) === ownLabel &&
      ["android:id/title", "com.android.settings:id/title"].includes(
        item.resourceId,
      ),
  );
  assert.ok(ownRows.length <= 1, "Own listener list row must be unique");
  if (ownRows.length)
    return { kind: "list", target: clickable(ownRows[0].path) };
  return { kind: "unknown" };
}

async function setOwnListener(enabled) {
  const before = await secureServices("enabled_notification_listeners");
  const others = (items) =>
    items.filter((component) => component !== ownListener);
  assert.ok(
    same(others(before), others(listenersBefore)),
    "Other notification listener authorizations must remain unchanged",
  );
  if (before.includes(ownListener) === enabled) return;
  await adb.runner.shell(
    serial,
    [
      "am",
      "start",
      "-W",
      "-a",
      "android.settings.ACTION_NOTIFICATION_LISTENER_SETTINGS",
    ],
    context("open-public-notification-access-settings"),
    true,
  );
  const deadline = Date.now() + 30_000;
  let navigationSent = false;
  let toggleSent = false;
  let confirmSent = false;
  let staleAttempts = 0;
  let ownDialogSeen = false;
  let dialogScrolls = 0;
  let last;
  do {
    const current = await secureServices("enabled_notification_listeners");
    assert.ok(
      same(others(current), others(listenersBefore)),
      "Settings must preserve all other notification listener authorizations",
    );
    if (current.includes(ownListener) === enabled) return;
    const view = await adbSession.observe(
      context("inspect-own-notification-listener-settings"),
    );
    const page = listenerPage(view, enabled, ownDialogSeen);
    if (["confirmation", "confirmation-scroll"].includes(page.kind))
      ownDialogSeen = true;
    const nodes = all(view.tree);
    lastSettingsStructure = {
      operation,
      page: page.kind,
      desiredEnabled: enabled,
      nodeCount: nodes.length,
      ownLabelCount: nodes.filter(
        (item) => settingsNode(item) && label(item) === ownLabel,
      ).length,
      ...(typeof page.checked === "boolean"
        ? { ownSwitchChecked: page.checked }
        : {}),
    };
    const structure = JSON.stringify(lastSettingsStructure);
    if (structure !== last) {
      console.error(structure);
      last = structure;
    }
    if (page.kind === "confirmation-scroll" && !confirmSent) {
      assert.ok(
        dialogScrolls < 3,
        "Own notification warning must expose its Allow button within bounded scrolling",
      );
      const bounds = page.target.bounds;
      const top = Math.max(0, bounds.y);
      const bottom = Math.min(view.display.height, bounds.y + bounds.height);
      assert.ok(bottom - top > 100);
      const left = Math.max(0, bounds.x);
      const right = Math.min(view.display.width, bounds.x + bounds.width);
      assert.ok(right - left > 100);
      const x = Math.floor((left + right) / 2);
      const receipt = await adbSession.act(
        {
          type: "swipe",
          startX: x,
          endX: x,
          startY: Math.floor(top + (bottom - top) * 0.8),
          endY: Math.floor(top + (bottom - top) * 0.25),
          coordinateUnit: "px",
          durationMs: 250,
        },
        context("scroll-only-confirmed-own-listener-warning"),
      );
      assert.equal(receipt.status, "completed");
      dialogScrolls++;
      continue;
    }
    let name;
    if (page.kind === "list" && !navigationSent)
      name = "open-own-notification-listener-details";
    else if (page.kind === "switch" && !toggleSent && page.checked !== enabled)
      name = enabled
        ? "enable-own-notification-listener"
        : "disable-own-notification-listener";
    else if (page.kind === "confirmation" && !confirmSent)
      name = enabled
        ? "confirm-own-notification-listener-allow"
        : "confirm-own-notification-listener-disable";
    if (name) {
      const sent = await tapAdbObserved(view, page.target, name);
      if (!sent) {
        staleAttempts++;
        assert.ok(staleAttempts <= 4);
      } else if (page.kind === "list") navigationSent = true;
      else if (page.kind === "switch") toggleSent = true;
      else confirmSent = true;
    }
    await delay(100);
  } while (Date.now() < deadline);
  assert.fail(
    "Own listener authorization did not change through known public Settings UI",
  );
}

async function ensurePostGranted() {
  if (await readPostPermission()) return;
  await openFixture();
  await expectFixture(
    (view) => !!ownNode(view, "fixture_notification_request"),
    "permission-request-fixture",
  );
  await tapFixture(
    "fixture_notification_request",
    "request-only-own-post-permission",
  );
  const deadline = Date.now() + 12_000;
  let sent = false;
  let staleAttempts = 0;
  do {
    if (await readPostPermission()) return;
    const view = await adbSession.observe(
      context("inspect-own-notification-permission-dialog"),
    );
    const nodes = all(view.tree);
    const ownDialog = nodes.some(
      (item) =>
        item.native?.packageName === "com.android.permissioncontroller" &&
        label(item).includes(fixtureLabel),
    );
    const allow = nodes.filter(
      (item) =>
        visible(item) &&
        item.clickable &&
        item.native?.packageName === "com.android.permissioncontroller" &&
        item.resourceId ===
          "com.android.permissioncontroller:id/permission_allow_button" &&
        /^(允许|Allow)$/i.test(label(item)),
    );
    if (ownDialog && allow.length && !sent) {
      assert.equal(allow.length, 1);
      sent = await tapAdbObserved(
        view,
        allow[0],
        "allow-only-own-post-notifications",
      );
      if (!sent) {
        staleAttempts++;
        assert.ok(staleAttempts <= 4);
      }
    }
    await delay(100);
  } while (Date.now() < deadline);
  assert.fail(
    "The own POST_NOTIFICATIONS prompt must grant permission through known Android UI",
  );
}

function ownNotification(event) {
  return (
    ["notification.posted", "notification.removed"].includes(event.type) &&
    event.payload?.packageName === fixtureApp &&
    event.payload?.notificationId === noticeId
  );
}

function validateOwnMetadata(event) {
  const payload = event.payload;
  assert.ok(
    same(Object.keys(payload).sort(), noticeKeys),
    "Own notification payload must match the exact metadata-only whitelist",
  );
  assert.equal(payload.packageName, fixtureApp);
  assert.equal(payload.notificationId, noticeId);
  assert.equal(payload.ongoing, false);
  assert.ok(
    typeof payload.notificationKeyHash === "string" &&
      /^[a-f0-9]{64}$/.test(payload.notificationKeyHash),
  );
  assert.ok(Number.isSafeInteger(event.sequence) && event.sequence > 0);
}

function assertKnownPasswordPrivacy(view, source) {
  assert.equal(view.foregroundApp?.id, fixtureApp);
  assert.equal(view.coverage.source, source);
  const target = ownNode(view, "fixture_password_input");
  privacyEvidence[source] = {
    present: !!target,
    editable: target?.editable === true,
    classifiedPassword: target?.password === true,
    markersHidden:
      !!target &&
      passwordMarkers.every(
        (marker) => !JSON.stringify(target).includes(marker),
      ),
  };
  assert.ok(
    target?.editable === true,
    "The real fixture password EditText must be observable",
  );
  assert.equal(
    target.password,
    true,
    "The known fixture field must be explicitly classified as password",
  );
  const serialized = JSON.stringify(target);
  assert.ok(
    passwordMarkers.every((marker) => !serialized.includes(marker)),
    "Known password text, hint and label must not expose fixture markers",
  );
  for (const field of [target.text, target.hintText, target.label])
    assert.ok(
      field === undefined ||
        field === null ||
        (typeof field === "string" &&
          passwordMarkers.every((marker) => !field.includes(marker))),
      "Known password value fields must be redacted",
    );
}

async function ownEvent(type, since) {
  return await eventually(
    async () => {
      operation = "public-poll-own-notification-metadata";
      const batch = await device.events.poll({ sinceSequence: since });
      assert.equal(batch.durable, true);
      assert.ok(Array.isArray(batch.events));
      assert.ok(
        Number.isSafeInteger(batch.nextSequence) && batch.nextSequence >= since,
      );
      assert.equal(batch.truncated, false);
      const own = batch.events.filter(ownNotification);
      for (const event of own) validateOwnMetadata(event);
      return own.find((event) => event.type === type && event.sequence > since);
    },
    (event) => !!event,
    "The own notification metadata event must reach the real journal",
  );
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
  assert.ok(selected, "Select a single approved Android test device");
  serial = deviceSerial(selected.id);
  forwardsBefore = await forwards();
  listenersBefore = await secureServices("enabled_notification_listeners");
  accessibilityBefore = await secureServices("enabled_accessibility_services");
  assert.ok(
    accessibilityBefore.includes(ownAccessibility),
    "Own accessibility must already be enabled",
  );
  postBefore = await readPostPermission();
  adbSession = await adb.connect(
    { deviceId: selected.id },
    context("adb-ui-helper"),
  );
  await pairOwnClient();
  checks.push("public-companion-client-connected");
  operation = "stop-only-own-fixture";
  await device.apps.stop({ appId: fixtureApp });
  const tag = randomUUID();
  await openFixture(`nexum-test://fixture/verify?tag=${tag}`);
  const valid = await expectFixture(
    (view) =>
      ownNode(view, "fixture_deep_link_state")?.text ===
        "Deep link: verified" &&
      ownNode(view, "fixture_deep_link_path")?.text === "Path: /verify" &&
      ownNode(view, "fixture_deep_link_tag")?.text === `Tag: ${tag}`,
    "verify-app-bound-deep-link-uuid",
  );
  assert.equal(valid.coverage.source, "android-accessibility");
  checks.push("app-bound-deep-link-canonical-uuid-readback");
  const fakeSecret = "NEXUM_TEST_ONLY_NOT_A_REAL_SECRET";
  await openFixture(
    `nexum-test://fixture/verify?tag=${tag}&unknown=${fakeSecret}`,
  );
  const rejected = await expectFixture(
    (view) =>
      ownNode(view, "fixture_deep_link_state")?.text ===
        "Deep link: rejected" &&
      ownNode(view, "fixture_deep_link_tag")?.text === "Tag: none",
    "reject-unknown-deep-link-query",
  );
  assert.ok(
    all(rejected.tree).every((item) => !label(item).includes(fakeSecret)),
    "Rejected URI input must not be echoed",
  );
  checks.push("unknown-deep-link-query-rejected-without-echo");
  await openFixture();
  await expectFixture(
    (view) =>
      ownNode(view, "fixture_long_press_count")?.text === "Long presses: 0" &&
      ownNode(view, "fixture_double_tap_count")?.text === "Double taps: 0",
    "gesture-zero-baseline",
  );
  const longTarget = await fixtureTarget("fixture_long_press_target");
  operation = "public-real-long-press-once";
  assert.equal(
    (await device.actions.longPress({ ...point(longTarget), durationMs: 800 }))
      .status,
    "completed",
  );
  await expectFixture(
    (view) =>
      ownNode(view, "fixture_long_press_count")?.text === "Long presses: 1" &&
      ownNode(view, "fixture_double_tap_count")?.text === "Double taps: 0",
    "long-press-exactly-once-readback",
  );
  checks.push("real-long-press-exactly-once");
  const doubleTarget = await fixtureTarget("fixture_double_tap_target");
  operation = "public-real-double-tap-once";
  assert.equal(
    (await device.actions.doubleTap(point(doubleTarget))).status,
    "completed",
  );
  await expectFixture(
    (view) =>
      ownNode(view, "fixture_long_press_count")?.text === "Long presses: 1" &&
      ownNode(view, "fixture_double_tap_count")?.text === "Double taps: 1",
    "double-tap-exactly-once-readback",
  );
  checks.push("real-double-tap-exactly-once");

  const privateNative = await fixtureTarget("fixture_password_input");
  operation = "native-accessibility-known-password-privacy";
  assertKnownPasswordPrivacy(privateNative.view, "android-accessibility");
  checks.push("accessibility-known-password-text-hint-label-masked");
  const privateAdb = await adbSession.observe(
    context("adb-uiautomator-known-password-privacy"),
  );
  assertKnownPasswordPrivacy(privateAdb, "uiautomator");
  checks.push("uiautomator-known-password-text-hint-label-masked");

  await setOwnListener(true);
  await eventually(
    () => device.phoneState(),
    (status) =>
      status.permissions?.notificationAccess === true &&
      status.permissions?.notificationListenerConnected === true,
    "Own notification listener must be genuinely connected",
  );
  await ensurePostGranted();
  assert.equal(await readPostPermission(), true);
  await openFixture();
  await expectFixture(
    (view) =>
      ownNode(view, "fixture_notification_permission")?.text ===
      "Notification permission: granted",
    "notification-permission-real-readback",
  );
  checks.push(
    "own-listener-authorized-and-connected",
    "own-post-permission-granted-through-normal-ui",
  );
  await tapFixture(
    "fixture_notification_cancel",
    "clear-only-own-fixed-notification-before-test",
  );
  operation = "public-native-event-cursor-before-own-post";
  const initial = await device.events.poll();
  assert.ok(Number.isSafeInteger(initial.nextSequence));
  ownNoticeMayExist = true;
  await tapFixture(
    "fixture_notification_post",
    "post-only-own-fixed-notification",
  );
  await expectFixture(
    (view) =>
      ownNode(view, "fixture_notification_status")?.text ===
      "Notification action: posted",
    "own-post-api-state-readback",
  );
  const posted = await ownEvent("notification.posted", initial.nextSequence);
  postedSequence = posted.sequence;
  postedHash = posted.payload.notificationKeyHash;
  checks.push("own-notification-posted-metadata-only-whitelist");
  await tapFixture(
    "fixture_notification_cancel",
    "cancel-only-own-fixed-notification",
  );
  const removed = await ownEvent("notification.removed", postedSequence);
  removedSequence = removed.sequence;
  matchingOwnHash = removed.payload.notificationKeyHash === postedHash;
  assert.ok(
    matchingOwnHash,
    "Posted and removed events must identify the same own notification",
  );
  ownNoticeMayExist = false;
  noticeCleared = true;
  checks.push("same-own-notification-removed-metadata-only-whitelist");
  operation = "public-ack-only-observed-own-event-prefix";
  const ack = await device.events.ack({ sequence: removedSequence });
  assert.equal(ack.ackedSequence, removedSequence);
  acknowledgedSequence = ack.ackedSequence;
  const afterAck = await device.events.poll();
  assert.ok(
    afterAck.ackedSequence >= removedSequence &&
      afterAck.nextSequence >= removedSequence,
  );
  assert.ok(afterAck.events.every((event) => event.sequence > removedSequence));
  checks.push("public-notification-poll-ack-readback");
} catch (error) {
  failure = error;
  failureOperation = operation;
} finally {
  if (device && ownNoticeMayExist) {
    try {
      await openFixture();
      await tapFixture(
        "fixture_notification_cancel",
        "cleanup-only-own-fixed-notification",
      );
      await expectFixture(
        (view) =>
          ownNode(view, "fixture_notification_status")?.text ===
          "Notification action: cancelled",
        "cleanup-own-notification-cancel-readback",
      );
      if (!Number.isSafeInteger(postedSequence) || !postedHash) {
        const unknown = new Error(
          "Own notification cancellation was requested, but its posted identity was not observed",
        );
        unknown.code = "NOTIFICATION_CLEANUP_UNCONFIRMED";
        unknown.effect = "unknown";
        throw unknown;
      }
      const removed = await ownEvent("notification.removed", postedSequence);
      assert.ok(
        removed.payload.notificationKeyHash === postedHash,
        "Cleanup must confirm removal of the same own notification",
      );
      noticeCleared = true;
      ownNoticeMayExist = false;
    } catch (error) {
      cleanupFailures.push(safeError(error));
    }
  }
  if (typeof postBefore === "boolean") {
    try {
      if ((await readPostPermission()) !== postBefore) {
        assert.ok(
          device,
          "Public Client must be available to restore its own fixture permission",
        );
        if (postBefore) await ensurePostGranted();
        else {
          operation = "public-restore-only-own-post-permission-denied";
          const receipt = await device.apps.revokePermission({
            appId: fixtureApp,
            permission: postPermission,
          });
          assert.equal(receipt.granted, false);
        }
      }
      postRestored = (await readPostPermission()) === postBefore;
      assert.ok(postRestored);
      checks.push("original-own-post-permission-restored");
    } catch (error) {
      restorationFailures.push(safeError(error));
    }
  }
  if (listenersBefore) {
    try {
      await setOwnListener(listenersBefore.includes(ownListener));
      listenerRestored = same(
        await secureServices("enabled_notification_listeners"),
        listenersBefore,
      );
      assert.ok(
        listenerRestored,
        "The complete original notification listener set must be restored",
      );
      assert.ok(
        same(
          await secureServices("enabled_accessibility_services"),
          accessibilityBefore,
        ),
        "All original accessibility authorizations must remain unchanged",
      );
      checks.push("complete-original-listener-and-accessibility-sets-restored");
    } catch (error) {
      restorationFailures.push(safeError(error));
    }
  }
  try {
    await client.dispose();
    clientDisposed = true;
  } catch (error) {
    cleanupFailures.push(safeError(error, "dispose-public-client"));
  }
  if (adbSession) {
    try {
      await adbSession.close();
      await adbSession.closed;
    } catch (error) {
      cleanupFailures.push(safeError(error, "close-adb-helper"));
    }
  }
  if (forwardsBefore) {
    try {
      forwardsRestored = same(await forwards(), forwardsBefore);
      assert.ok(
        forwardsRestored,
        "The complete original Forward baseline must be restored",
      );
      checks.push("exact-forward-baseline-restored");
    } catch (error) {
      cleanupFailures.push(safeError(error));
    }
  }
}
const passed =
  !failure &&
  restorationFailures.length === 0 &&
  cleanupFailures.length === 0 &&
  listenerRestored &&
  postRestored &&
  noticeCleared &&
  clientDisposed &&
  forwardsRestored;
const result = {
  entry: "createAndroidCompanionClient",
  acceptance: "own-gestures-deep-link-and-notification-metadata",
  notificationCapability: "metadata_only",
  checks,
  privacy: privacyEvidence,
  events: {
    postedSequence,
    removedSequence,
    acknowledgedSequence,
    sameOwnNotificationHash: matchingOwnHash,
  },
  restoration: {
    postPermissionRestored: postRestored,
    listenerSetRestored: listenerRestored,
    failures: restorationFailures,
  },
  cleanup: {
    ownNoticeCleared: noticeCleared,
    ownNoticeMayStillExist: ownNoticeMayExist,
    clientDisposed,
    forwardsRestored,
    failures: cleanupFailures,
  },
  ...(failure
    ? { failure: safeError(failure, failureOperation), lastSettingsStructure }
    : {}),
  passed,
};
postedHash = undefined;
console[passed ? "log" : "error"](JSON.stringify(result));
if (!passed)
  throw new Error(
    "Own fixture acceptance failed; inspect the sanitized main, restoration, and cleanup evidence above",
  );
