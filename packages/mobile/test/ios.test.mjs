import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import test from "node:test";
import { IOSWdaDriver } from "../dist/drivers/ios-wda/index.js";
import { parseWdaSource } from "../dist/drivers/ios-wda/source.js";
import { wdaEndpoint } from "../dist/drivers/ios-wda/transport.js";
import { MobileRecorder } from "../dist/recording/index.js";
import {
  IOSSimulatorDriver,
  parseSimulatorDevices,
} from "../dist/drivers/ios-simulator/index.js";

const device = {
  id: "ios:test-device",
  platform: "ios",
  formFactor: "phone",
  name: "Contract fixture",
  transport: "usb",
  driverId: "ios-wda",
  status: "online",
};
const xml =
  '<?xml version="1.0"?><AppiumAUT><XCUIElementTypeApplication type="XCUIElementTypeApplication" name="Test"><XCUIElementTypeButton type="XCUIElementTypeButton" name="increment" label="Add &amp; verify" enabled="true" visible="true" x="10" y="20" width="100" height="40"/></XCUIElementTypeApplication></AppiumAUT>';
const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jIhoAAAAASUVORK5CYII=";

async function fixture(t, handle = () => undefined) {
  const calls = [];
  const server = createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    const call = {
      path: request.url,
      method: request.method,
      body: text ? JSON.parse(text) : undefined,
    };
    calls.push(call);
    if ((await handle(call, response)) === true) return;
    let value = null;
    if (call.path === "/status")
      value = { ready: true, os: { version: "18.0" } };
    else if (call.path === "/session") value = { sessionId: "test-session" };
    else if (call.path.endsWith("/source?format=xml")) value = xml;
    else if (call.path.endsWith("/window/size"))
      value = { width: 390, height: 844 };
    else if (call.path.endsWith("/screenshot")) value = png;
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ value }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { calls, endpoint: `http://127.0.0.1:${server.address().port}` };
}

test("WDA transport accepts explicit loopback origins and rejects remote or credential-bearing endpoints", () => {
  assert.equal(
    wdaEndpoint("http://127.0.0.1:8100").origin,
    "http://127.0.0.1:8100",
  );
  for (const endpoint of [
    "http://example.com",
    "http://localhost:8100",
    "https://127.0.0.1",
    "http://user:secret@127.0.0.1",
    "http://127.0.0.1/prefix",
    "http://127.0.0.1?token=secret",
  ]) {
    assert.throws(() => wdaEndpoint(endpoint), {
      code: "MOBILE_INVALID_ARGUMENT",
    });
  }
});

test("WDA XML stays in points and rejects external entities, duplicate attributes, malformed trees", () => {
  const tree = parseWdaSource(xml, "observation");
  const button = tree[0].children[0].children[0];
  assert.equal(button.label, "Add & verify");
  assert.deepEqual(button.bounds, {
    x: 10,
    y: 20,
    width: 100,
    height: 40,
    coordinateUnit: "pt",
  });
  for (const source of [
    '<!DOCTYPE a [<!ENTITY x SYSTEM "file:///etc/passwd">]><a/>',
    '<a x="1" x="2"/>',
    "<a><b></a>",
    "<a/>&secret;",
  ]) {
    assert.throws(() => parseWdaSource(source, "observation"), {
      code: "MOBILE_PROTOCOL_ERROR",
    });
  }
});

test("Simulator inventory distinguishes booted, shutdown, and unavailable iOS devices", () => {
  const entries = parseSimulatorDevices(
    JSON.stringify({
      devices: {
        "com.apple.CoreSimulator.SimRuntime.iOS-18-0": [
          {
            udid: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
            name: "iPhone",
            state: "Booted",
            isAvailable: true,
          },
          {
            udid: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
            name: "iPad",
            state: "Shutdown",
            isAvailable: true,
          },
          {
            udid: "cccccccc-cccc-cccc-cccc-cccccccccccc",
            name: "Old",
            state: "Booted",
            isAvailable: false,
          },
        ],
        "com.apple.CoreSimulator.SimRuntime.tvOS-18-0": [],
      },
    }),
  );
  assert.equal(entries.length, 3);
  assert.deepEqual(
    entries.map((entry) => entry.status),
    ["online", "offline", "offline"],
  );
  assert.equal(entries[0].transport, "simulator");
  assert.equal(entries[0].osVersion, "18.0");
  assert.throws(() => parseSimulatorDevices('{"devices":null}'), {
    code: "MOBILE_PROTOCOL_ERROR",
  });
});

test("WDA contract connects, observes, acts once, rejects stale nodes, and confirms session deletion", async (t) => {
  const { endpoint, calls } = await fixture(t);
  const driver = new IOSWdaDriver({ endpoint });
  const session = driver.prepare({ device });
  let closed = false;
  session.closed.then(() => {
    closed = true;
  });
  assert.equal(calls.length, 0);
  const accesses = [];
  const context = { authorize: (target) => accesses.push(target) };
  await session.start(context);
  assert.equal(session.device.osVersion, "18.0");
  const observation = await session.observe(context);
  assert.equal(observation.coverage.source, "wda-xctest");
  assert.equal(observation.display.coordinateUnit, "pt");
  const button = observation.tree[0].children[0].children[0];
  const receipt = await session.tapNode(
    { observationId: observation.observationId, nodeId: button.id },
    context,
  );
  assert.equal(receipt.effect, "unknown");
  const taps = calls.filter((call) => call.path.endsWith("/wda/tap"));
  assert.equal(taps.length, 1);
  assert.deepEqual(taps[0].body, { x: 60, y: 40 });
  await assert.rejects(
    session.tapNode({
      observationId: observation.observationId,
      nodeId: button.id,
    }),
    { code: "MOBILE_STALE_OBSERVATION" },
  );
  await assert.rejects(
    session.act({ type: "tap", x: 1, y: 1, coordinateUnit: "px" }),
    { code: "MOBILE_INVALID_ARGUMENT" },
  );
  await session.act({ type: "type", text: "你好 👋" });
  assert.deepEqual(
    calls.find((call) => call.path.endsWith("/wda/keys")).body.value,
    ["你", "好", " ", "👋"],
  );
  const screenshot = await session.screenshot();
  assert.equal(screenshot.mimeType, "image/png");
  assert.equal(screenshot.width, 1);
  assert.equal(screenshot.height, 1);
  assert.equal(closed, false);
  await session.close();
  await session.closed;
  assert.equal(closed, true);
  assert.equal(calls.filter((call) => call.method === "DELETE").length, 1);
  await session.close();
  assert.equal(calls.filter((call) => call.method === "DELETE").length, 1);
  assert.ok(
    accesses.some(
      (target) => target.type === "connection" && target.access === "write",
    ),
  );
  assert.ok(
    accesses.some(
      (target) => target.type === "url" && target.access === "read",
    ),
  );
});

test("WDA refuses to replace an existing session", async (t) => {
  const { endpoint, calls } = await fixture(t, (call, response) => {
    if (call.path !== "/status") return;
    response.end(
      JSON.stringify({ sessionId: "other-session", value: { ready: true } }),
    );
    return true;
  });
  await assert.rejects(new IOSWdaDriver({ endpoint }).connect({ device }), {
    code: "MOBILE_DEVICE_BUSY",
  });
  assert.equal(calls.length, 1);
});

test("WDA does not follow redirect responses or retry unknown action effects", async (t) => {
  const { endpoint, calls } = await fixture(t, (call, response) => {
    if (call.path.endsWith("/wda/tap")) {
      response.destroy();
      return true;
    }
    if (call.path.endsWith("/screenshot")) {
      response.writeHead(302, { location: "http://example.com" });
      response.end();
      return true;
    }
  });
  const session = await new IOSWdaDriver({ endpoint }).connect({ device });
  await assert.rejects(
    session.act({ type: "tap", x: 1, y: 1, coordinateUnit: "pt" }),
    { effect: "unknown" },
  );
  assert.equal(
    calls.filter((call) => call.path.endsWith("/wda/tap")).length,
    1,
  );
  await assert.rejects(session.screenshot(), { code: "MOBILE_WDA_NOT_READY" });
  await session.close();
});

test("WDA session creation uncertainty retains its closure evidence", async (t) => {
  const { endpoint, calls } = await fixture(t, (call, response) => {
    if (call.path === "/session") {
      response.destroy();
      return true;
    }
  });
  const session = new IOSWdaDriver({ endpoint }).prepare({ device });
  await assert.rejects(session.start(), { effect: "unknown" });
  await assert.rejects(session.close(), {
    code: "MOBILE_ACTION_EFFECT_UNKNOWN",
  });
  assert.equal(calls.filter((call) => call.path === "/session").length, 1);
  assert.equal(
    await Promise.race([
      session.closed.then(() => "closed"),
      Promise.resolve("retained"),
    ]),
    "retained",
  );
});

test("iOS node actions re-observe the native source before dispatch", async (t) => {
  let sourceReads = 0;
  const { endpoint, calls } = await fixture(t, (call, response) => {
    if (!call.path.endsWith("/source?format=xml")) return;
    sourceReads++;
    response.end(
      JSON.stringify({
        value:
          sourceReads === 1 ? xml : xml.replace("Add &amp; verify", "Changed"),
      }),
    );
    return true;
  });
  const session = await new IOSWdaDriver({ endpoint }).connect({ device });
  const observation = await session.observe();
  const button = observation.tree[0].children[0].children[0];
  await assert.rejects(
    session.tapNode({
      observationId: observation.observationId,
      nodeId: button.id,
    }),
    { code: "MOBILE_STALE_OBSERVATION" },
  );
  assert.equal(
    calls.filter((call) => call.path.endsWith("/wda/tap")).length,
    0,
  );
  await session.close();
});

test("Simulator sessions are cold until start and reject offline targets", async () => {
  const simulator = new IOSSimulatorDriver();
  let discovered = 0;
  simulator.discover = async () => {
    discovered++;
    return [
      {
        ...device,
        id: "ios-simulator:AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA",
        transport: "simulator",
        status: "offline",
      },
    ];
  };
  const session = simulator.prepare({
    deviceId: "ios-simulator:aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
    endpoint: "http://127.0.0.1:8100",
  });
  assert.equal(discovered, 0);
  await assert.rejects(session.start(), { code: "MOBILE_DEVICE_OFFLINE" });
  assert.equal(discovered, 1);
  await session.close();
  await session.closed;
});

test("WDA secure text controls block recorder Type before dispatch or retention", async () => {
  const source =
    '<AppiumAUT><XCUIElementTypeSecureTextField type="XCUIElementTypeSecureTextField" name="password" value="" focused="true" enabled="true" visible="true" x="10" y="20" width="100" height="40"/></AppiumAUT>';
  const tree = parseWdaSource(source, "secure-observation");
  const input = tree[0].children[0];
  assert.equal(input.editable, true);
  assert.equal(input.focused, true);
  assert.equal(input.native.password, true);
  const observation = {
    observationId: "secure-observation",
    deviceId: device.id,
    sessionGeneration: 1,
    observedAt: Date.now(),
    display: { width: 390, height: 844, coordinateUnit: "pt" },
    tree,
    coverage: { complete: false, warnings: [], source: "wda-xctest" },
  };
  let actions = 0;
  const recorder = new MobileRecorder({
    session: {
      device,
      async observe() {
        return observation;
      },
      async act() {
        actions++;
        throw new Error("A password action must not be dispatched.");
      },
    },
  });
  const text = "recording-test-private-value";
  await assert.rejects(
    recorder.step(
      { type: "type", text, clearFirst: true },
      { retainNonSensitiveText: true },
    ),
    { code: "MOBILE_SENSITIVE_RECORDING" },
  );
  assert.equal(actions, 0);
  const recording = recorder.snapshot();
  assert.equal(recording.steps.length, 0);
  assert.equal(JSON.stringify(recording).includes(text), false);
  const unknownFocus = parseWdaSource(
    source.replace(' focused="true"', ""),
    "unknown-focus",
  )[0].children[0];
  assert.equal(unknownFocus.focused, undefined);
  assert.equal(unknownFocus.native.password, true);
});
