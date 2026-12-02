import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import {
  CompanionTransport,
  companionProtocol,
} from "../dist/drivers/android-companion/transport.js";
import { AndroidCompanionSession } from "../dist/drivers/android-companion/index.js";
import { deviceId } from "../dist/drivers/android-adb/process.js";

async function serverFor(t, handler) {
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    await handler(request, response, JSON.parse(body));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return new CompanionTransport(server.address().port);
}

function reply(response, body, result) {
  response.setHeader("Content-Type", "application/json");
  response.end(
    JSON.stringify({
      protocolVersion: companionProtocol,
      requestId: body.requestId,
      result,
    }),
  );
}

test("Companion transport binds protocol, request id, timeout and bearer without redirecting", async (t) => {
  let requests = 0;
  const transport = await serverFor(t, (request, response, body) => {
    requests++;
    assert.equal(request.url, "/nexum-mobile/v1/device");
    assert.equal(request.headers.authorization, "Bearer private-session");
    assert.equal(body.authorization.operationId, "op-test");
    assert.ok(body.timeoutMs > 0 && body.timeoutMs <= 1000);
    response.writeHead(302, { Location: "http://example.invalid/token" });
    response.end("{}");
  });
  await assert.rejects(
    transport.call("device", {}, "private-session", {
      operationId: "op-test",
      deadline: Date.now() + 1000,
    }),
    { code: "MOBILE_PROTOCOL_ERROR", effect: "no_effect" },
  );
  assert.equal(requests, 1);
});

test("Companion rejects mismatched request responses", async (t) => {
  const transport = await serverFor(t, (_request, response) => {
    response.end(
      JSON.stringify({
        protocolVersion: companionProtocol,
        requestId: "another-request",
        result: {},
      }),
    );
  });
  await assert.rejects(transport.call("ui", {}, "private-session"), {
    code: "MOBILE_PROTOCOL_ERROR",
  });
});

test("Companion transport uses current URL authorization before dispatch", async (t) => {
  let requests = 0;
  const transport = await serverFor(t, (_request, response, body) => {
    requests++;
    reply(response, body, { observed: true });
  });
  const targets = [];
  await transport.call("device", {}, "private-session", {
    authorize(target) {
      targets.push(target);
    },
  });
  assert.equal(requests, 1);
  assert.equal(targets[0].type, "url");
  assert.match(
    targets[0].value,
    /^http:\/\/127\.0\.0\.1:\d+\/nexum-mobile\/v1\/device$/,
  );
  assert.equal(targets[0].access, "read");
  const denied = new Error("Current authorization revoked");
  await assert.rejects(
    transport.call(
      "actions",
      {},
      "private-session",
      {
        authorize(target) {
          assert.equal(target.access, "write");
          throw denied;
        },
      },
      true,
    ),
    (error) => error === denied,
  );
  assert.equal(requests, 1);
});

test("Companion node tap checks current authority and closed state before cached nodes", async () => {
  const session = new AndroidCompanionSession(
    { adbPath: "/approved/adb" },
    deviceId("test-device"),
  );
  const denied = new Error("Current authorization revoked");
  await assert.rejects(
    session.tapNode(
      { nodeId: "old", observationId: "old" },
      {
        authorize() {
          throw denied;
        },
      },
    ),
    (error) => error === denied,
  );
  await session.close();
  await assert.rejects(
    session.tapNode({ nodeId: "old", observationId: "old" }),
    {
      code: "MOBILE_SESSION_CLOSED",
      effect: "no_effect",
    },
  );
});

test("Companion locked reads and searches report closed before the internal stop signal", async () => {
  const session = new AndroidCompanionSession(
    { adbPath: "/approved/adb" },
    deviceId("test-device"),
  );
  await session.close();
  for (const read of [
    () => session.observe(),
    () => session.phoneState(),
    () => session.scrollUntil({ text: "target", direction: "down" }),
  ]) {
    await assert.rejects(read(), {
      code: "MOBILE_SESSION_CLOSED",
      effect: "no_effect",
    });
  }
});

test("Companion cancellation after dispatch reports unknown and sends one action", async (t) => {
  const accepted = Promise.withResolvers();
  let requests = 0;
  const transport = await serverFor(t, () => {
    requests++;
    accepted.resolve();
  });
  const controller = new AbortController();
  const pending = transport.call(
    "actions",
    { type: "tap", x: 1, y: 1 },
    "private-session",
    { signal: controller.signal },
    true,
  );
  await accepted.promise;
  controller.abort();
  await assert.rejects(pending, { effect: "unknown" });
  assert.equal(requests, 1);
});

test("Companion native rejection keeps confirmed no-effect semantics", async (t) => {
  const transport = await serverFor(t, (_request, response, body) => {
    response.writeHead(403);
    response.end(
      JSON.stringify({
        protocolVersion: companionProtocol,
        requestId: body.requestId,
        error: {
          code: "MOBILE_PERMISSION_REQUIRED",
          message: "Enable Accessibility.",
          effect: "no_effect",
        },
      }),
    );
  });
  await assert.rejects(
    transport.call("actions", { type: "tap" }, "private-session", {}, true),
    {
      code: "MOBILE_PERMISSION_REQUIRED",
      effect: "no_effect",
      retryable: false,
    },
  );
});

test("Companion bounded response rejects before retaining excess data", async (t) => {
  const transport = await serverFor(t, (_request, response) => {
    response.end(" ".repeat(24 * 1024 * 1024 + 1));
  });
  await assert.rejects(transport.call("ui", {}, "private-session"), {
    code: "MOBILE_PROTOCOL_ERROR",
  });
});

test("Companion pairing refusal removes only the allocated forward", async () => {
  const calls = [];
  let local;
  const runner = {
    adbPath: "/approved/adb",
    async run(args) {
      calls.push(args);
      if (args.includes("--no-rebind")) local = args.at(-2);
      if (args.includes("--list"))
        return Buffer.from(
          local
            ? `test-device ${local} tcp:18765\nother-device tcp:43211 tcp:18765\n`
            : "",
        );
      return Buffer.alloc(0);
    },
    async shell() {
      return Buffer.from("No result found.");
    },
  };
  const session = new AndroidCompanionSession(runner, deviceId("test-device"));
  await assert.rejects(session.start(), {
    code: "MOBILE_COMPANION_PAIRING_REQUIRED",
  });
  await session.closed;
  assert.deepEqual(calls.at(-1), [
    "-s",
    "test-device",
    "forward",
    "--remove",
    local,
  ]);
});

test("Companion cleanup leaves replaced or foreign forward intact", async () => {
  const calls = [];
  let local;
  const runner = {
    adbPath: "/approved/adb",
    async run(args) {
      calls.push(args);
      if (args.includes("--no-rebind")) local = args.at(-2);
      if (args.includes("--list"))
        return Buffer.from(local ? `another-device ${local} tcp:18765\n` : "");
      return Buffer.alloc(0);
    },
    async shell() {
      return Buffer.from("No result found.");
    },
  };
  const session = new AndroidCompanionSession(runner, deviceId("test-device"));
  await assert.rejects(session.start(), {
    code: "MOBILE_COMPANION_PAIRING_REQUIRED",
  });
  await session.closed;
  assert.equal(
    calls.some((args) => args.includes("--remove")),
    false,
  );
});

test("Companion session preserves gesture uncertainty and retries only cleanup after unconfirmed close", async (t) => {
  let closeRequests = 0;
  let forwardRemoved = false;
  const server = createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw);
    const route = request.url.split("/").at(-1);
    if (route === "pair")
      return reply(response, body, {
        sessionToken: "a".repeat(43),
        generation: 1,
      });
    if (route === "device")
      return reply(response, body, {
        name: "Test Android",
        apiLevel: 33,
        accessibilityEnabled: true,
        capabilities: ["events.poll"],
      });
    if (route === "actions")
      return reply(response, body, {
        performed: false,
        dispatched: true,
        effect: "unknown",
      });
    if (route === "close") {
      closeRequests++;
      if (closeRequests === 1) {
        response.writeHead(408);
        return response.end(
          JSON.stringify({
            protocolVersion: companionProtocol,
            requestId: body.requestId,
            error: {
              code: "MOBILE_ACTION_EFFECT_UNKNOWN",
              effect: "unknown",
              message: "Cleanup pending.",
            },
          }),
        );
      }
      return reply(response, body, { closed: true });
    }
    throw new Error("Unexpected test route");
  });
  t.after(async () => {
    server.closeAllConnections();
    if (server.listening) await new Promise((resolve) => server.close(resolve));
  });
  let port;
  const runner = {
    adbPath: "/approved/adb",
    async run(args) {
      if (args.includes("--no-rebind")) {
        port = Number(args.at(-2).slice(4));
        await new Promise((resolve) =>
          server.listen(port, "127.0.0.1", resolve),
        );
      }
      if (args.includes("--list"))
        return Buffer.from(port ? `test-device tcp:${port} tcp:18765\n` : "");
      if (args.includes("--remove")) forwardRemoved = true;
      return Buffer.alloc(0);
    },
    async shell() {
      return Buffer.from(`Row: 0 token=${"b".repeat(43)}\n`);
    },
  };
  const session = new AndroidCompanionSession(runner, deviceId("test-device"));
  await session.start();
  const receipt = await session.act({
    type: "tap",
    x: 5,
    y: 5,
    coordinateUnit: "px",
  });
  assert.equal(receipt.status, "failed");
  assert.equal(receipt.effect, "unknown");
  let closed = false;
  session.closed.then(() => {
    closed = true;
  });
  await assert.rejects(session.close(), {
    code: "MOBILE_ACTION_EFFECT_UNKNOWN",
  });
  assert.equal(closed, false);
  assert.equal(forwardRemoved, false);
  await session.close();
  await session.closed;
  assert.equal(forwardRemoved, true);
  assert.equal(closeRequests, 2);
});

test("Companion rejects cancelled request before any HTTP action", async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    new CompanionTransport(9).call(
      "actions",
      {},
      "private-session",
      { signal: controller.signal },
      true,
    ),
    { code: "MOBILE_CANCELLED", effect: "no_effect" },
  );
});

test("Companion validates gestures and event cursors before transport dispatch", async () => {
  const session = new AndroidCompanionSession(
    { adbPath: "/approved/adb" },
    deviceId("test-device"),
  );
  for (const action of [
    { type: "longPress", x: 10, y: 10, coordinateUnit: "px", durationMs: 399 },
    { type: "doubleTap", x: NaN, y: 10, coordinateUnit: "px" },
    {
      type: "swipe",
      startX: 1,
      startY: 1,
      endX: 2,
      endY: 2,
      coordinateUnit: "px",
      durationMs: 5001,
    },
    { type: "scroll", direction: "down", distance: Infinity },
  ])
    await assert.rejects(session.act(action), {
      code: "MOBILE_INVALID_ARGUMENT",
      effect: "no_effect",
    });
  for (const sequence of [-1, NaN, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(session.events({ sinceSequence: sequence }), {
      code: "MOBILE_INVALID_ARGUMENT",
    });
    await assert.rejects(session.acknowledgeEvents({ sequence }), {
      code: "MOBILE_INVALID_ARGUMENT",
    });
  }
  await session.close();
});

test("Companion gestures, durable polling and acknowledgement use explicit native routes", async (t) => {
  const received = [];
  let searchScrolls = 0;
  const permissions = {
    accessibility: true,
    notificationAccess: false,
    notificationListenerConnected: false,
  };
  const server = createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw);
    const route = request.url.slice("/nexum-mobile/v1/".length);
    received.push({ route, input: body.input });
    if (route === "pair")
      return reply(response, body, {
        sessionToken: "a".repeat(43),
        generation: 1,
      });
    if (route === "device")
      return reply(response, body, {
        name: "Test Android",
        apiLevel: 33,
        accessibilityEnabled: true,
        permissions,
        capabilities: [
          "events.poll",
          "events.ack",
          "events.system",
          "actions.longPress",
          "actions.doubleTap",
          "actions.scroll",
        ],
      });
    if (route === "actions") {
      if (body.input.type === "scroll" && body.input.distance === undefined)
        searchScrolls++;
      return reply(response, body, {
        performed: true,
        dispatched: true,
        effect: "unknown",
      });
    }
    if (route === "ui")
      return reply(response, body, {
        observationId: `view-${received.length}`,
        sessionGeneration: received.length,
        observedAt: Date.now(),
        foregroundApp: { id: "com.example" },
        display: { width: 100, height: 200, coordinateUnit: "px" },
        tree: [
          {
            id: `node-${received.length}`,
            resourceId: searchScrolls
              ? "com.example:id/target"
              : "com.example:id/row",
            visible: true,
            enabled: true,
            bounds: { x: 0, y: 0, width: 100, height: 20 },
            children: [],
          },
        ],
        coverage: {
          source: "android-accessibility",
          complete: true,
          warnings: [],
        },
      });
    if (route === "events")
      return reply(response, body, {
        events: [],
        nextSequence: 3,
        ackedSequence: 0,
        durable: true,
        capacity: 256,
        retentionMs: 86400000,
        truncated: false,
      });
    if (route === "events/ack")
      return reply(response, body, { ackedSequence: body.input.sequence });
    if (route === "system/clipboard/get")
      return reply(response, body, { text: "dummy-clipboard" });
    if (route === "system/clipboard/set")
      return reply(response, body, {
        written: true,
        verified: true,
        text: "unexpected-private-value",
      });
    if (route === "system/keep-awake")
      return reply(response, body, {
        enabled: body.input.enabled,
        maximumMs: 600000,
      });
    if (route === "system/overlay")
      return reply(response, body, {
        visible: body.input.visible,
        offset: body.input.offset,
      });
    if (route === "close") return reply(response, body, { closed: true });
    throw new Error("Unexpected test route");
  });
  t.after(async () => {
    server.closeAllConnections();
    if (server.listening) await new Promise((resolve) => server.close(resolve));
  });
  let port;
  const runner = {
    adbPath: "/approved/adb",
    async run(args) {
      if (args.includes("--no-rebind")) {
        port = Number(args.at(-2).slice(4));
        await new Promise((resolve) =>
          server.listen(port, "127.0.0.1", resolve),
        );
      }
      return Buffer.from(
        args.includes("--list") && port
          ? `test-device tcp:${port} tcp:18765\n`
          : "",
      );
    },
    async shell() {
      return Buffer.from(`Row: 0 token=${"b".repeat(43)}\n`);
    },
  };
  const session = new AndroidCompanionSession(runner, deviceId("test-device"));
  await session.start();
  for (const action of [
    { type: "longPress", x: 10, y: 10, coordinateUnit: "px", durationMs: 600 },
    { type: "doubleTap", x: 10, y: 10, coordinateUnit: "px" },
    { type: "scroll", direction: "down", distance: 300 },
  ]) {
    const receipt = await session.act(action);
    assert.equal(receipt.effect, "unknown");
    assert.deepEqual(received.at(-1), { route: "actions", input: action });
  }
  const searched = await session.scrollUntil(
    { resourceId: "com.example:id/target", direction: "down", maxScrolls: 2 },
    { deadline: Date.now() + 3000 },
  );
  assert.equal(searched.scrolls, 1);
  assert.equal(searched.node.resourceId, "com.example:id/target");
  assert.equal(searchScrolls, 1);
  const batch = await session.events({ sinceSequence: 1 });
  assert.equal(batch.durable, true);
  assert.deepEqual(received.at(-1), {
    route: "events",
    input: { sinceSequence: 1 },
  });
  const authorizations = [];
  assert.deepEqual(
    await session.acknowledgeEvents(
      { sequence: 3 },
      { authorize: (target) => authorizations.push(target) },
    ),
    { ackedSequence: 3 },
  );
  assert.equal(authorizations.at(-1).access, "write");
  assert.deepEqual(received.at(-1), {
    route: "events/ack",
    input: { sequence: 3 },
  });
  assert.deepEqual((await session.deviceStatus()).permissions, permissions);
  const capabilities = await session.capabilities();
  assert.equal(
    capabilities.items.find((item) => item.id === "DEV-03").status,
    "available",
  );
  assert.equal(
    capabilities.items.find((item) => item.id === "OBS-04").constraints
      .clockResolutionMs,
    1000,
  );
  assert.equal(
    capabilities.items.find((item) => item.id === "ACT-02").status,
    "available",
  );
  assert.equal(
    capabilities.items.find((item) => item.id === "ACT-03").status,
    "available",
  );
  assert.equal(
    capabilities.items.find((item) => item.id === "EVT-06").status,
    "available",
  );
  assert.equal(
    capabilities.items.find((item) => item.id === "EVT-01").status,
    "permission_required",
  );
  assert.equal(
    capabilities.items.find((item) => item.id === "EVT-06").constraints
      .managedEventLease,
    false,
  );
  await assert.rejects(session.eventSourceIdentity(), {
    code: "MOBILE_CAPABILITY_UNAVAILABLE",
  });
  const controlAuthorizations = [];
  const controlContext = {
    authorize: (target) => controlAuthorizations.push(target),
  };
  assert.deepEqual(await session.getClipboard(controlContext), {
    text: "dummy-clipboard",
  });
  assert.equal(
    controlAuthorizations.filter((t) => t.type === "connection").at(-1).access,
    "clipboard.read",
  );
  assert.equal(controlAuthorizations.at(-1).type, "url");
  assert.equal(controlAuthorizations.at(-1).access, "read");
  assert.deepEqual(
    await session.setClipboard({ text: "dummy-clipboard" }, controlContext),
    { written: true, verified: true },
  );
  assert.equal(
    controlAuthorizations.filter((t) => t.type === "connection").at(-1).access,
    "clipboard.write",
  );
  assert.equal(controlAuthorizations.at(-1).type, "url");
  assert.equal(controlAuthorizations.at(-1).access, "write");
  assert.deepEqual(received.at(-1), {
    route: "system/clipboard/set",
    input: { text: "dummy-clipboard" },
  });
  assert.deepEqual(await session.setKeepAwake({ enabled: true }), {
    enabled: true,
    maximumMs: 600000,
  });
  assert.deepEqual(await session.setOverlay({ visible: true, offset: 120 }), {
    visible: true,
    offset: 120,
  });
  await assert.rejects(session.setOverlay({ visible: true, offset: -1 }), {
    code: "MOBILE_INVALID_ARGUMENT",
  });
  const credential = await session.inputCredential({
    expectedAppId: "com.nexum.test",
    text: "dummy-test-secret",
  });
  assert.equal(JSON.stringify(credential).includes("dummy-test-secret"), false);
  assert.deepEqual(received.at(-1), {
    route: "actions",
    input: {
      type: "inputCredential",
      expectedAppId: "com.nexum.test",
      text: "dummy-test-secret",
    },
  });
  await session.close();
  await assert.rejects(session.deviceStatus(), {
    code: "MOBILE_SESSION_CLOSED",
  });
});

test("Companion retains uncertain forwarding identity until absence is confirmed", async () => {
  let local;
  let mappingPresent = true;
  let removed = false;
  const runner = {
    adbPath: "/approved/adb",
    async run(args) {
      if (args.includes("--no-rebind")) {
        local = args.at(-2);
        throw Object.assign(new Error("ADB cancelled after allocation"), {
          name: "MobileError",
          code: "MOBILE_CANCELLED",
          effect: "unknown",
        });
      }
      if (args.includes("--list"))
        return Buffer.from(
          local && mappingPresent ? `test-device ${local} tcp:18765\n` : "",
        );
      if (args.includes("--remove")) removed = true;
      return Buffer.alloc(0);
    },
  };
  const session = new AndroidCompanionSession(runner, deviceId("test-device"));
  let closed = false;
  session.closed.then(() => {
    closed = true;
  });
  await assert.rejects(session.start(), {
    code: "MOBILE_CANCELLED",
    effect: "unknown",
  });
  await assert.rejects(session.close(), {
    code: "MOBILE_CLEANUP_FAILED",
    effect: "unknown",
  });
  assert.equal(closed, false);
  assert.equal(removed, false);
  mappingPresent = false;
  await session.close();
  await session.closed;
  assert.equal(removed, false);
});

test("Companion unknown allocation with confirmed absence closes without removing foreign mappings", async () => {
  let local;
  const runner = {
    adbPath: "/approved/adb",
    async run(args) {
      if (args.includes("--no-rebind")) {
        local = args.at(-2);
        throw Object.assign(new Error("ADB failed after start"), {
          code: "MOBILE_CANCELLED",
          effect: "unknown",
        });
      }
      assert.equal(args.includes("--remove"), false);
      return Buffer.from(local ? `foreign-device ${local} tcp:9999\n` : "");
    },
  };
  const session = new AndroidCompanionSession(runner, deviceId("test-device"));
  await assert.rejects(session.start(), { effect: "unknown" });
  await session.closed;
});
