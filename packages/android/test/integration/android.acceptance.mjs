import assert from "node:assert/strict";
import { verifyState } from "../../dist/core/verification.js";
import {
  AndroidAdbDriver,
  deviceSerial,
} from "../../dist/drivers/android-adb/index.js";

const adbPath = process.env.NEXUM_ANDROID_ADB;
assert.ok(adbPath, "Set NEXUM_ANDROID_ADB to the approved ADB executable");
const adb = new AndroidAdbDriver({ adbPath });
const devices = (await adb.discover()).filter(
  (device) => device.status === "online",
);
const selected = process.env.NEXUM_ANDROID_DEVICE_ID
  ? devices.find((device) => device.id === process.env.NEXUM_ANDROID_DEVICE_ID)
  : devices.length === 1
    ? devices[0]
    : undefined;
assert.ok(selected, "Select a single approved Android test device");
const mode = process.env.NEXUM_ANDROID_DRIVER ?? "adb";
const forwardsBefore = (
  await adb.runner.run(["forward", "--list"], deadlineForSetup())
).toString();
function deadlineForSetup() {
  return { deadline: Date.now() + 10000 };
}
const serial = deviceSerial(selected.id);
const all = (tree) => tree.flatMap((node) => [node, ...all(node.children)]);
const node = (observation, suffix) =>
  all(observation.tree).find(
    (item) => item.resourceId === `com.nexum.mobile.testapp:id/${suffix}`,
  );
const onScreen = (view, target) =>
  !!target?.visible &&
  !!target.bounds &&
  target.bounds.width > 0 &&
  target.bounds.height > 0 &&
  target.bounds.x < view.display.width &&
  target.bounds.y < view.display.height &&
  target.bounds.x + target.bounds.width > 0 &&
  target.bounds.y + target.bounds.height > 0;
const deadline = () => ({
  deadline: Date.now() + 30000,
  operationId: "phase56-device-acceptance",
});
const launch = (id) =>
  adb.runner.shell(serial, ["am", "start", "-W", "-n", id], deadline(), true);
const adbSession = await adb.connect({ deviceId: selected.id }, deadline());
let session = adbSession;
try {
  if (mode === "companion") {
    await launch("com.nexum.mobile.companion/.MainActivity");
    const screen = await adbSession.observe(deadline());
    const allow = all(screen.tree).find((item) => item.text === "允许配对");
    assert.ok(allow, "Companion pairing button must be visible");
    await adbSession.tapNode(
      { nodeId: allow.id, observationId: screen.observationId },
      deadline(),
    );
    const { AndroidCompanionDriver } =
      await import("../../dist/drivers/android-companion/index.js");
    session = await new AndroidCompanionDriver({ adbPath }).connect(
      { deviceId: selected.id },
      deadline(),
    );
  }
  const tapFresh = async (suffix) => {
    for (let attempt = 0; attempt < 4; attempt++) {
      const view = await session.observe(deadline());
      const target = node(view, suffix);
      assert.ok(target, "Own Activity target must be visible");
      try {
        return {
          before: view,
          target,
          receipt: await session.tapNode(
            { nodeId: target.id, observationId: view.observationId },
            deadline(),
          ),
        };
      } catch (error) {
        if (
          error.code !== "MOBILE_STALE_OBSERVATION" ||
          error.effect !== "no_effect" ||
          attempt === 3
        )
          throw error;
      }
    }
  };
  await adb.runner.shell(
    serial,
    ["am", "force-stop", "com.nexum.mobile.testapp"],
    deadline(),
    true,
  );
  await launch("com.nexum.mobile.testapp/.TestActivity");
  let before = await session.observe(deadline());
  const reset = node(before, "reset");
  assert.ok(reset, "Own test Activity must be foreground");
  await tapFresh("reset");
  before = await verifyState(
    (call) => session.observe(call),
    (view) => node(view, "counter")?.text === "Count: 0",
    deadline(),
  );
  const increment = node(before, "increment");
  assert.ok(increment);
  const { receipt } = await tapFresh("increment");
  assert.equal(receipt.status, "completed");
  const after = await verifyState(
    (call) => session.observe(call),
    (view) => node(view, "counter")?.text === "Count: 1",
    deadline(),
  );
  assert.equal(
    node(after, "counter")?.text,
    "Count: 1",
    "Click must increment exactly once",
  );
  await assert.rejects(
    session.tapNode(
      { nodeId: increment.id, observationId: before.observationId },
      deadline(),
    ),
    { code: "MOBILE_STALE_OBSERVATION" },
  );
  const input = node(after, "input");
  assert.ok(input?.bounds);
  const { x, y, width, height } = input.bounds;
  await session.act(
    {
      type: "tap",
      x: Math.round(x + width / 2),
      y: Math.round(y + height / 2),
      coordinateUnit: "px",
    },
    deadline(),
  );
  const text = mode === "companion" ? "Nexum 中文 56" : "Nexum 56 %s";
  const typed = await session.act(
    {
      type: "type",
      text,
      ...(mode === "companion" ? { clearFirst: true } : {}),
    },
    deadline(),
  );
  assert.equal(typed.status, "completed");
  const written = await verifyState(
    (call) => session.observe(call),
    (view) =>
      node(view, "input")?.text === text &&
      node(view, "echo")?.text === `Text: ${text}`,
    deadline(),
  );
  assert.equal(node(written, "input")?.text, text);
  assert.equal(node(written, "echo")?.text, `Text: ${text}`);
  await session.act({ type: "global", action: "back" }, deadline());
  let scrolled = await session.observe(deadline());
  assert.ok(!onScreen(scrolled, node(scrolled, "bottom_target")));
  for (
    let count = 0;
    count < 10 && !onScreen(scrolled, node(scrolled, "bottom_target"));
    count++
  ) {
    const display = scrolled.display;
    await session.act(
      {
        type: "swipe",
        startX: Math.floor(display.width / 2),
        startY: Math.floor(display.height * 0.84),
        endX: Math.floor(display.width / 2),
        endY: Math.floor(display.height * 0.4),
        coordinateUnit: "px",
        durationMs: 250,
      },
      deadline(),
    );
    scrolled = await session.observe(deadline());
  }
  assert.equal(node(scrolled, "bottom_target")?.text, "Scroll target reached");
  assert.ok(onScreen(scrolled, node(scrolled, "bottom_target")));
  const image = await session.screenshot(deadline());
  assert.equal(image.mimeType, "image/png");
  assert.ok(image.width > 0 && image.height > 0 && image.data.length > 100);
  const cancel = new AbortController();
  cancel.abort();
  await assert.rejects(session.observe({ signal: cancel.signal }), {
    code: "MOBILE_CANCELLED",
  });
  await session.close();
  await session.closed;
  assert.equal(
    (await adb.runner.run(["forward", "--list"], deadline())).toString(),
    forwardsBefore,
    "Only owned forwarding must be removed",
  );
  await assert.rejects(session.observe(), { code: "MOBILE_SESSION_CLOSED" });
  console.log(
    JSON.stringify({
      driver: mode,
      platform: selected.platform,
      osVersion: session.device.osVersion,
      source: after.coverage.source,
      checks: [
        "click-once",
        "stale-node",
        "input-roundtrip",
        "scroll-state",
        "screenshot",
        "pre-cancel",
        "closed",
      ],
      screenshot: {
        width: image.width,
        height: image.height,
        bytes: image.data.length,
      },
      passed: true,
    }),
  );
} finally {
  await session.close();
  await adbSession.close();
}
