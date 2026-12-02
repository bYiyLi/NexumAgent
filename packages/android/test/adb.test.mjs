import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  AndroidAdbDriver,
  AdbCommandRunner,
  deviceId,
  deviceSerial,
  parseAdbDevices,
  quoteShellArgument,
} from "../dist/drivers/android-adb/index.js";
import { parseUiAutomator } from "../dist/drivers/android-adb/xml.js";
import { withDeviceLock } from "../dist/core/locks.js";
import { MobileRecorder } from "../dist/recording/index.js";

const xml =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes" ?><hierarchy rotation="0"><node text="Count &amp; 0" resource-id="sample:id/increment" class="android.widget.Button" package="sample" content-desc="Increment" clickable="true" enabled="true" bounds="[0,0][200,100]" /></hierarchy>';

async function fakeAdb(t, behavior = "normal") {
  const root = await mkdtemp(path.join(tmpdir(), "nexum-mobile-unit-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const executable = path.join(root, "adb.mjs");
  const logPath = path.join(root, "calls.jsonl");
  const xmlPath = path.join(root, "hierarchy.xml");
  await writeFile(xmlPath, xml);
  await writeFile(
    executable,
    `#!${process.execPath}
import {appendFileSync, readFileSync, writeFileSync} from "node:fs";
const args=process.argv.slice(2);
appendFileSync(${JSON.stringify(logPath)},JSON.stringify(args)+"\\n");
const command=args.at(-1);
if (${JSON.stringify(behavior)} === "overflow") { process.stdout.write("x".repeat(4096)); }
else if (${JSON.stringify(behavior)} === "hang" || (${JSON.stringify(behavior)} === "action-hang" && command.includes("'input'"))) { setInterval(()=>{},1000); }
else if (args[0] === "devices") console.log("List of devices attached\\nunit-device device model:Test_Device");
else if (command === "get-state") console.log("device");
else if (command === "'getprop'") console.log("[ro.product.model]: [Test Device]\\n[ro.build.version.release]: [13]\\n[ro.build.version.sdk]: [33]\\n[ro.product.cpu.abi]: [x86_64]");
else if (command === "'wm' 'size'") console.log("Physical size: 1080x2160");
else if (command.startsWith("'cat'")) process.stdout.write(readFileSync(${JSON.stringify(xmlPath)}));
else if (command.startsWith("'uiautomator'")) console.log("UI hierarchy dumped");
else if (${JSON.stringify(behavior)} === "scroll-target" && command.startsWith("'input' 'swipe'")) writeFileSync(${JSON.stringify(xmlPath)},readFileSync(${JSON.stringify(xmlPath)},"utf8").replace("sample:id/increment","sample:id/bottom"));
`,
    { mode: 0o700 },
  );
  return {
    executable,
    logPath,
    xmlPath,
    async calls() {
      return (await readFile(logPath, "utf8"))
        .trim()
        .split("\n")
        .map(JSON.parse);
    },
  };
}

test("device discovery retains unauthorized and offline transports with reversible identifiers", () => {
  const devices = parseAdbDevices(
    "List of devices attached\n192.0.2.1:5555\tdevice product:unit model:Android_Test\nusb-test\tunauthorized\nemulator-5554 offline\n",
  );
  assert.equal(devices.length, 3);
  assert.equal(devices[0].transport, "tcpip");
  assert.equal(devices[0].name, "Android Test");
  assert.equal(deviceSerial(devices[0].id), "192.0.2.1:5555");
  assert.equal(devices[1].status, "unauthorized");
  assert.equal(devices[2].status, "offline");
  assert.throws(() => deviceSerial("adb:"), {
    code: "MOBILE_DEVICE_NOT_FOUND",
  });
  assert.throws(() => deviceSerial("adb:===="), {
    code: "MOBILE_DEVICE_NOT_FOUND",
  });
});

test("UIAutomator parser preserves decoded text and rejects DTD, invalid entities and broken nesting", () => {
  const nodes = parseUiAutomator(xml, 4);
  assert.equal(nodes[0].text, "Count & 0");
  assert.deepEqual(nodes[0].bounds, {
    x: 0,
    y: 0,
    width: 200,
    height: 100,
    coordinateUnit: "px",
  });
  assert.equal(nodes[0].id, "4:1");
  assert.deepEqual(parseUiAutomator('<hierarchy rotation="0" />', 5), []);
  for (const invalid of [
    xml.replace("&amp;", "&unknown;"),
    "<!DOCTYPE hierarchy><hierarchy></hierarchy>",
    xml.replace("/>", ">"),
    xml.replace("[200,100]", "[9007199254740992,100]"),
  ]) {
    assert.throws(() => parseUiAutomator(invalid, 1), {
      code: "MOBILE_INVALID_UI_TREE",
    });
  }
});

const clippedBounds = [
  "[0,2036][1080,2034]",
  "[63,2057][1038,2034]",
  "[100,20][90,120]",
  "[100,20][100,120]",
  "[100,20][200,20]",
];

function clippedHierarchy() {
  const nodes = clippedBounds.map(
    (bounds, index) =>
      `<node text="Clipped ${index}" resource-id="sample:id/clipped${index}" class="android.widget.Button" clickable="true" enabled="true" visible-to-user="true" bounds="${bounds}" />`,
  );
  return `<hierarchy rotation="0">${nodes.join("")}<node text="Visible" resource-id="sample:id/visible" class="android.widget.Button" clickable="true" enabled="true" bounds="[0,0][200,100]" /></hierarchy>`;
}

test("UIAutomator preserves clipped reversed and empty bounds as invisible nodes without clickable area", () => {
  const nodes = parseUiAutomator(clippedHierarchy(), 5);
  assert.equal(nodes.length, clippedBounds.length + 1);
  for (const node of nodes.slice(0, clippedBounds.length)) {
    assert.equal(node.visible, false);
    assert.equal(node.clickable, false);
    assert.equal(node.bounds.width, 0);
    assert.equal(node.bounds.height, 0);
  }
  assert.equal(nodes.at(-1).visible, true);
  assert.equal(nodes.at(-1).clickable, true);
  assert.deepEqual(nodes.at(-1).bounds, {
    x: 0,
    y: 0,
    width: 200,
    height: 100,
    coordinateUnit: "px",
  });
});

test("node tap rejects clipped reversed and empty nodes before input dispatch", async (t) => {
  const fake = await fakeAdb(t);
  await writeFile(fake.xmlPath, clippedHierarchy());
  const session = await new AndroidAdbDriver({
    adbPath: fake.executable,
  }).connect({ deviceId: deviceId("unit-device") });
  t.after(() => session.close());
  const observation = await session.observe();
  for (const node of observation.tree.slice(0, clippedBounds.length)) {
    await assert.rejects(
      session.tapNode({
        nodeId: node.id,
        observationId: observation.observationId,
      }),
      { code: "MOBILE_INVALID_TARGET", effect: "no_effect" },
    );
  }
  assert.equal(
    (await fake.calls()).filter((args) => args.at(-1).includes("'input'"))
      .length,
    0,
  );
});

test("remote arguments are quoted including spaces, shell substitutions and single quotes", () => {
  assert.equal(
    quoteShellArgument("a b;$(touch /tmp/forbidden)'"),
    `'a b;$(touch /tmp/forbidden)'"'"''`,
  );
  assert.throws(() => quoteShellArgument("text\0"), {
    code: "MOBILE_INVALID_ARGUMENT",
  });
});

test("UIAutomator password metadata prevents recording and dispatch of retained text", async () => {
  const tree = parseUiAutomator(
    '<hierarchy rotation="0"><node text="" resource-id="sample:id/password" class="android.widget.EditText" package="sample" password="true" focused="true" enabled="true" bounds="[0,0][200,100]" /></hierarchy>',
    1,
  );
  assert.equal(tree[0].native.password, true);
  const secret = "unit-private-input";
  let dispatched = false;
  const session = {
    device: { id: "unit-device", platform: "android" },
    async observe() {
      return {
        observationId: "unit-observation",
        deviceId: "unit-device",
        sessionGeneration: 1,
        observedAt: Date.now(),
        display: { width: 1080, height: 2160, coordinateUnit: "px" },
        coverage: { complete: false, warnings: [], source: "uiautomator" },
        tree,
      };
    },
    async act() {
      dispatched = true;
      throw new Error("The password action must be blocked before dispatch.");
    },
  };
  const recorder = new MobileRecorder({ session });
  await assert.rejects(
    recorder.step(
      { type: "type", text: secret, clearFirst: true },
      { retainNonSensitiveText: true },
    ),
    { code: "MOBILE_SENSITIVE_RECORDING", effect: "no_effect" },
  );
  assert.equal(dispatched, false);
  const recording = recorder.snapshot();
  assert.equal(recording.steps.length, 0);
  assert.equal(JSON.stringify(recording).includes(secret), false);
});

test("bounded process output and pre-aborted calls leave no successful action claim", async (t) => {
  const fake = await fakeAdb(t, "overflow");
  const runner = new AdbCommandRunner({
    adbPath: fake.executable,
    maxOutputBytes: 100,
  });
  await assert.rejects(runner.run(["devices"]), {
    code: "MOBILE_OUTPUT_LIMIT",
    effect: "no_effect",
  });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    runner.run(["devices"], { signal: controller.signal }, true),
    { code: "MOBILE_CANCELLED", effect: "no_effect" },
  );
  assert.equal((await fake.calls()).length, 1);
});

test("cancelled lock wait never executes and releases the next waiter", async () => {
  const firstReady = Promise.withResolvers();
  const releaseFirst = Promise.withResolvers();
  const first = withDeviceLock("unit-lock", undefined, async () => {
    firstReady.resolve();
    await releaseFirst.promise;
  });
  await firstReady.promise;
  const controller = new AbortController();
  let cancelledRan = false;
  const cancelled = withDeviceLock(
    "unit-lock",
    { signal: controller.signal },
    async () => {
      cancelledRan = true;
    },
  );
  controller.abort();
  await assert.rejects(cancelled, { code: "MOBILE_CANCELLED" });
  let nextRan = false;
  const next = withDeviceLock("unit-lock", undefined, async () => {
    nextRan = true;
  });
  releaseFirst.resolve();
  await Promise.all([first, next]);
  assert.equal(cancelledRan, false);
  assert.equal(nextRan, true);
});

test("observe removes temporary hierarchy and another ADB executable targeting the same device invalidates old nodes", async (t) => {
  const fake = await fakeAdb(t);
  const otherAdb = await fakeAdb(t);
  const driver = new AndroidAdbDriver({ adbPath: fake.executable });
  const first = await driver.connect({ deviceId: deviceId("unit-device") });
  const second = await new AndroidAdbDriver({
    adbPath: otherAdb.executable,
  }).connect({ deviceId: deviceId("unit-device") });
  t.after(() => Promise.all([first.close(), second.close()]));
  assert.equal(first.device.osVersion, "13");
  assert.equal(first.device.name, "Test Device");
  const observed = await first.observe();
  assert.equal(observed.coverage.source, "uiautomator");
  const calls = await fake.calls();
  assert.equal(
    calls.filter((args) =>
      args.at(-1).startsWith("'rm' '-f' '/data/local/tmp/nexum-mobile-"),
    ).length,
    1,
  );
  const receipt = await second.act({
    type: "tap",
    x: 50,
    y: 50,
    coordinateUnit: "px",
  });
  assert.equal(receipt.status, "completed");
  assert.equal(receipt.effect, "unknown");
  await assert.rejects(
    first.tapNode({
      nodeId: observed.tree[0].id,
      observationId: observed.observationId,
    }),
    { code: "MOBILE_STALE_OBSERVATION" },
  );
  await first.close();
  await first.closed;
  await assert.rejects(first.observe(), { code: "MOBILE_SESSION_CLOSED" });
});

test("different ADB executable paths serialize writes to the same physical transport", async (t) => {
  const hangingAdb = await fakeAdb(t, "action-hang");
  const otherAdb = await fakeAdb(t);
  const first = await new AndroidAdbDriver({
    adbPath: hangingAdb.executable,
  }).connect({ deviceId: deviceId("unit-lock-device") });
  const second = await new AndroidAdbDriver({
    adbPath: otherAdb.executable,
  }).connect({ deviceId: deviceId("unit-lock-device") });
  t.after(() => Promise.all([first.close(), second.close()]));
  const firstAction = first.act(
    { type: "tap", x: 1, y: 1, coordinateUnit: "px" },
    { deadline: Date.now() + 200 },
  );
  const nextAction = second.act({
    type: "tap",
    x: 1,
    y: 1,
    coordinateUnit: "px",
  });
  const [previous, next] = await Promise.all([firstAction, nextAction]);
  assert.equal(previous.status, "unknown");
  assert.equal(next.status, "completed");
  assert.ok(next.startedAt >= previous.completedAt);
});

test("cancel after ADB input dispatch reports unknown effect and waits for process close", async (t) => {
  const fake = await fakeAdb(t, "action-hang");
  const driver = new AndroidAdbDriver({ adbPath: fake.executable });
  const session = await driver.connect({ deviceId: deviceId("unit-device") });
  t.after(() => session.close());
  const receipt = await session.act(
    { type: "tap", x: 1, y: 1, coordinateUnit: "px" },
    { deadline: Date.now() + 200 },
  );
  assert.equal(receipt.status, "unknown");
  assert.equal(receipt.effect, "unknown");
  assert.equal(receipt.error.code, "MOBILE_CANCELLED");
});

test("node tap rejects external UI changes after a fresh locked hierarchy read without dispatching input", async (t) => {
  const fake = await fakeAdb(t);
  const session = await new AndroidAdbDriver({
    adbPath: fake.executable,
  }).connect({ deviceId: deviceId("unit-device") });
  t.after(() => session.close());
  const observation = await session.observe();
  await writeFile(fake.xmlPath, xml.replace("Count &amp; 0", "Count &amp; 1"));
  await assert.rejects(
    session.tapNode({
      nodeId: observation.tree[0].id,
      observationId: observation.observationId,
    }),
    { code: "MOBILE_STALE_OBSERVATION", effect: "no_effect" },
  );
  const calls = await fake.calls();
  assert.equal(
    calls.filter((args) => args.at(-1).includes("'uiautomator'")).length,
    2,
  );
  assert.equal(
    calls.filter((args) => args.at(-1).includes("'input'")).length,
    0,
  );
});

test("invalid coordinates, Unicode and unsupported keys are rejected before input dispatch", async (t) => {
  const fake = await fakeAdb(t);
  const session = await new AndroidAdbDriver({
    adbPath: fake.executable,
  }).connect({ deviceId: deviceId("unit-device") });
  t.after(() => session.close());
  for (const action of [
    { type: "tap", x: 1080, y: 0, coordinateUnit: "px" },
    { type: "type", text: "中文" },
    { type: "pressKey", key: "KEYCODE_POWER;id" },
  ]) {
    await assert.rejects(session.act(action), {
      code: "MOBILE_INVALID_ARGUMENT",
      effect: "no_effect",
    });
  }
  assert.equal(
    (await fake.calls()).filter((args) => args.at(-1).includes("'input'"))
      .length,
    0,
  );
});

test("ADB atomic scroll search can return the initial target without nested-lock deadlock", async (t) => {
  const fake = await fakeAdb(t);
  const session = await new AndroidAdbDriver({
    adbPath: fake.executable,
  }).connect({ deviceId: deviceId("unit-scroll-device") });
  t.after(() => session.close());
  const result = await session.scrollUntil(
    { resourceId: "sample:id/increment", direction: "down", maxScrolls: 1 },
    { deadline: Date.now() + 3000 },
  );
  assert.equal(result.scrolls, 0);
  assert.equal(result.node.resourceId, "sample:id/increment");
  assert.ok(
    !(await fake.calls()).some((args) => args.at(-1).includes("'input'")),
  );
});

test("ADB atomic scroll search dispatches one bounded swipe then reads the changed hierarchy", async (t) => {
  const fake = await fakeAdb(t, "scroll-target");
  const session = await new AndroidAdbDriver({
    adbPath: fake.executable,
  }).connect({ deviceId: deviceId("unit-scroll-target-device") });
  t.after(() => session.close());
  const result = await session.scrollUntil(
    { resourceId: "sample:id/bottom", direction: "down", maxScrolls: 2 },
    { deadline: Date.now() + 5000 },
  );
  assert.equal(result.scrolls, 1);
  assert.equal(result.node.resourceId, "sample:id/bottom");
  assert.deepEqual(
    (await fake.calls())
      .map((args) => args.at(-1))
      .filter((command) => command.startsWith("'input'")),
    ["'input' 'swipe' '540' '1728' '540' '432' '300'"],
  );
});

test("UIAutomator known password values redact text and labels while missing classification stays unknown", () => {
  const tree = parseUiAutomator(
    '<hierarchy rotation="0"><node text="private-password" content-desc="private-label" password="true" class="android.widget.EditText" bounds="[0,0][100,40]" /><node text="ordinary" content-desc="ordinary-label" password="false" class="android.widget.EditText" bounds="[0,40][100,80]" /><node text="unknown-field" content-desc="unknown-label" class="android.widget.EditText" bounds="[0,80][100,120]" /></hierarchy>',
    1,
  );
  assert.equal(tree[0].password, true);
  assert.equal(tree[0].native.password, true);
  assert.equal(tree[0].text, "");
  assert.equal(tree[0].label, "");
  assert.ok(
    !JSON.stringify(tree).includes("private-password") &&
      !JSON.stringify(tree).includes("private-label"),
  );
  assert.equal(tree[1].password, false);
  assert.equal(tree[1].native.password, false);
  assert.equal(tree[1].text, "ordinary");
  assert.equal(tree[2].password, undefined);
  assert.equal(tree[2].native.password, undefined);
  assert.equal(tree[2].text, "unknown-field");
});
