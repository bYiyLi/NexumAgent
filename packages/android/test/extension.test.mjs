import { inspectCompanionApk } from "../dist/client/installation.js";
import { createHash } from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  open,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createAndroidExtension } from "../dist/extension/index.js";
import { createAndroidClient } from "../dist/client/index.js";

function harness(options = {}) {
  const lifecycle = [];
  const grants = [];
  const instance = new AbortController();
  const resources = [];
  const sessionClosed = Promise.withResolvers();
  const node = {
    id: "node-1",
    text: "Count: 0",
    enabled: true,
    visible: true,
    bounds: { x: 0, y: 0, width: 100, height: 40, coordinateUnit: "px" },
    children: [],
  };
  const session = {
    device: { id: "adb:test", platform: "android", driverId: "android-adb" },
    generation: 1,
    closed: sessionClosed.promise,
    async start(context) {
      lifecycle.push("start");
      assert.equal(resources.length, 1);
      context.signal.throwIfAborted();
      if (options.startError) throw options.startError;
    },
    async close() {
      lifecycle.push("close");
      if (options.closeError) throw options.closeError;
      sessionClosed.resolve();
    },
    async capabilities() {
      return { platform: "android", driverId: "android-adb", items: [] };
    },
    async observe(context) {
      context.signal.throwIfAborted();
      return {
        observationId: "observation-1",
        deviceId: "adb:test",
        display: { width: 100, height: 200, coordinateUnit: "px" },
        tree: [node],
        coverage: { source: "uiautomator" },
      };
    },
    async screenshot() {
      return { data: new Uint8Array([1, 2, 3]), mimeType: "image/png" };
    },
    async act(action, context) {
      context.signal.throwIfAborted();
      lifecycle.push(action.type);
      return { status: "completed", effect: "unknown" };
    },
    async tapNode(reference, context) {
      context.signal.throwIfAborted();
      assert.equal(reference.nodeId, node.id);
      return { status: "completed", effect: "unknown" };
    },
  };
  Object.assign(session, options.sessionExtras ?? {});
  const driver = {
    async discover() {
      lifecycle.push("discover");
      return [session.device];
    },
    prepare() {
      lifecycle.push("prepare");
      return session;
    },
  };
  const host = {
    config: { adbPath: "/trusted/adb", ...options.config },
    signal: instance.signal,
    authorize(target) {
      grants.push(["host", target]);
    },
    resources: {
      async register({ value, kind }) {
        lifecycle.push("register");
        const controller = new AbortController();
        const ref = {
          id: "resource-1",
          value,
          kind,
          signal: controller.signal,
          report() {},
        };
        resources.push({ ref, controller });
        await options.registration?.promise;
        return ref;
      },
    },
  };
  let denyWrites = false;
  const makeCall = (controller = new AbortController()) => ({
    signal: controller.signal,
    operationId: "operation-1",
    deadline: Date.now() + 10000,
    authorize(target) {
      grants.push(["call", target]);
      if (denyWrites && target.access === "write") throw new Error("revoked");
    },
    output: {
      image(value) {
        return { imageIntent: value };
      },
      file(value) {
        return { fileIntent: value };
      },
    },
  });
  const extension = createAndroidExtension(
    host,
    new Map([["android-adb", driver]]),
    options.services,
  );
  return {
    extension,
    lifecycle,
    grants,
    resources,
    makeCall,
    revoke: () => {
      denyWrites = true;
    },
    node,
  };
}

async function connect(h) {
  return h.extension.methods["devices.connect"].handle(
    { deviceId: "adb:test" },
    h.makeCall(),
  );
}

test("extension construction is cold and shared session is registered before start", async () => {
  const h = harness();
  assert.deepEqual(h.lifecycle, []);
  const info = await connect(h);
  assert.deepEqual(h.lifecycle, ["prepare", "register", "start"]);
  assert.deepEqual(Object.keys(info).sort(), [
    "connectionId",
    "deviceId",
    "driverId",
    "generation",
    "state",
  ]);
  await h.extension.dispose();
  assert.equal(h.lifecycle.at(-1), "close");
  await h.resources[0].ref.value.closed;
});

test("every new write checks current invocation authority", async () => {
  const h = harness();
  const info = await connect(h);
  h.revoke();
  await assert.rejects(
    async () =>
      h.extension.methods["actions.tap"].handle(
        { connectionId: info.connectionId, x: 1, y: 2, coordinateUnit: "px" },
        h.makeCall(),
      ),
    /revoked/,
  );
  assert.equal(h.lifecycle.includes("tap"), false);
  await h.extension.dispose();
});

test("run cancellation leaves shared session alive and next run can observe", async () => {
  const h = harness();
  const info = await connect(h);
  const run = new AbortController();
  run.abort();
  await assert.rejects(
    async () =>
      h.extension.methods["screen.observe"].handle(info, h.makeCall(run)),
    /cancelled/,
  );
  assert.equal(h.lifecycle.includes("close"), false);
  const observation = await h.extension.methods["screen.observe"].handle(
    info,
    h.makeCall(),
  );
  assert.equal(observation.observationId, "observation-1");
  await h.extension.dispose();
});

test("screenshots go through the current native output API", async () => {
  const h = harness();
  const info = await connect(h);
  const output = await h.extension.methods["screen.screenshot"].handle(
    info,
    h.makeCall(),
  );
  assert.equal(output.imageIntent.mimeType, "image/png");
  assert.ok(output.imageIntent.data instanceof Uint8Array);
  await h.extension.dispose();
});

test("failed start still closes its pre-registered cold resource", async () => {
  const h = harness({ startError: new Error("start-failed") });
  await assert.rejects(() => connect(h), /start-failed/);
  assert.deepEqual(h.lifecycle, ["prepare", "register", "start", "close"]);
  await h.resources[0].ref.value.closed;
});

test("a failed physical close remains a disposal failure", async () => {
  const h = harness({ closeError: new Error("close-failed") });
  await connect(h);
  await assert.rejects(() => h.extension.dispose(), /not all closed/);
});

test("client routes only registered business methods and finds a fresh node", async () => {
  const h = harness();
  const methods = {};
  for (const [name, definition] of Object.entries(h.extension.methods)) {
    const [domain, method] = name.split(".");
    methods[domain] ??= {};
    methods[domain][method] = (input) => definition.handle(input, h.makeCall());
  }
  const client = createAndroidClient(methods);
  const device = await client.devices.connect({ deviceId: "adb:test" });
  const target = await device.ui.find({ text: "Count: 0" });
  assert.equal(target.observationId, "observation-1");
  assert.equal((await device.actions.tapNode(target)).effect, "unknown");
  assert.equal("session" in device, false);
  assert.equal("driver" in device, false);
  await device.disconnect();
});

test("client rejects ambiguous and missing node targets", async () => {
  const client = createAndroidClient({
    devices: { connect: async () => ({ connectionId: "r" }) },
    screen: {
      observe: async () => ({
        observationId: "o",
        tree: [
          { id: "a", text: "same", children: [] },
          { id: "b", text: "same", children: [] },
        ],
      }),
    },
  });
  const device = await client.devices.connect({ deviceId: "adb:test" });
  await assert.rejects(() => device.ui.find({ text: "same" }), {
    code: "MOBILE_AMBIGUOUS_TARGET",
  });
  await assert.rejects(() => device.ui.find({ text: "absent" }), {
    code: "MOBILE_NODE_NOT_FOUND",
  });
});

test("all extension I/O methods have constrained object schemas", () => {
  const h = harness();
  for (const method of Object.values(h.extension.methods)) {
    assert.equal(method.callStyle, "input-object");
    assert.equal(method.inputSchema.type, "object");
    assert.equal(method.inputSchema.additionalProperties, false);
    assert.ok(method.permissions.includes("path"));
  }
});

test("disposal during pending resource registration prevents later external startup", async () => {
  const registration = Promise.withResolvers();
  const h = harness({ registration });
  const connecting = connect(h);
  assert.equal(h.resources.length, 1);
  await h.extension.dispose();
  registration.resolve();
  await assert.rejects(() => connecting, { code: "MOBILE_EXTENSION_CLOSED" });
  assert.deepEqual(h.lifecycle, ["prepare", "register", "close"]);
  await h.resources[0].ref.value.closed;
});

test("Android service methods bind the connected device and check sensitive authority", async () => {
  const invoked = [];
  const h = harness({
    services: {
      async uninstallApp(input) {
        invoked.push(input);
        return { appId: input.appId, removed: true };
      },
    },
  });
  const info = await connect(h);
  const denied = h.makeCall();
  denied.authorize = (target) => {
    if (target.access === "apps.uninstall") throw new Error("uninstall-denied");
  };
  await assert.rejects(
    async () =>
      h.extension.methods["apps.uninstall"].handle(
        { ...info, appId: "com.example.test", deviceId: "untrusted" },
        denied,
      ),
    /uninstall-denied/,
  );
  assert.equal(invoked.length, 0);
  await h.extension.methods["apps.uninstall"].handle(
    { ...info, appId: "com.example.test", deviceId: "untrusted" },
    h.makeCall(),
  );
  assert.deepEqual(invoked, [
    { deviceId: "adb:test", appId: "com.example.test" },
  ]);
  await h.extension.dispose();
});

test("Android download preserves native file output and upload converts byte arrays", async () => {
  let uploaded;
  const h = harness({
    services: {
      async downloadFile(input) {
        assert.equal(input.deviceId, "adb:test");
        return {
          data: new Uint8Array([0, 255]),
          mimeType: "application/octet-stream",
          sha256: "digest",
        };
      },
      async uploadFile(input) {
        uploaded = input;
        return { path: input.path, size: input.data.length, sha256: "digest" };
      },
    },
  });
  const info = await connect(h);
  const file = await h.extension.methods["files.download"].handle(
    { ...info, path: "/allowed/test.bin" },
    h.makeCall(),
  );
  assert.ok(file.fileIntent.data instanceof Uint8Array);
  assert.equal(file.fileIntent.name, "test.bin");
  await h.extension.methods["files.upload"].handle(
    { ...info, path: "/allowed/test.bin", data: [0, 255] },
    h.makeCall(),
  );
  assert.deepEqual(uploaded.data, new Uint8Array([0, 255]));
  assert.equal(
    h.extension.methods["apps.openDeepLink"].permissions.includes("url"),
    true,
  );
  await h.extension.dispose();
});

test("scoped facade keeps its connection target when caller supplies an extra target", async () => {
  let received;
  const client = createAndroidClient({
    devices: { connect: async () => ({ connectionId: "bound-resource" }) },
    actions: {
      tap: async (input) => {
        received = input;
        return { effect: "unknown" };
      },
    },
  });
  const device = await client.devices.connect({ deviceId: "test" });
  await device.actions.tap({
    x: 1,
    y: 2,
    coordinateUnit: "px",
    connectionId: "foreign-resource",
  });
  assert.equal(received.connectionId, "bound-resource");
});

test("a later disposal attempt can finish previously unconfirmed cleanup", async () => {
  const options = { closeError: new Error("close-failed") };
  const h = harness(options);
  await connect(h);
  await assert.rejects(() => h.extension.dispose(), {
    code: "MOBILE_CLOSE_FAILED",
  });
  options.closeError = undefined;
  await h.extension.dispose();
  await h.resources[0].ref.value.closed;
  assert.equal(h.lifecycle.filter((value) => value === "close").length, 2);
});

test("Companion event endpoints retain cursors and separate acknowledgement authority", async () => {
  const seen = [];
  const h = harness({
    sessionExtras: {
      async events(input) {
        seen.push(["poll", input]);
        return { events: [], nextSequence: 7 };
      },
      async acknowledgeEvents(input) {
        seen.push(["ack", input]);
        return { acknowledgedSequence: input.sequence };
      },
      async deviceStatus() {
        return { permissions: { accessibility: true } };
      },
    },
  });
  const info = await connect(h);
  const batch = await h.extension.methods["events.poll"].handle(
    { ...info, sinceSequence: 6 },
    h.makeCall(),
  );
  assert.equal(batch.nextSequence, 7);
  await h.extension.methods["events.ack"].handle(
    { ...info, sequence: 7 },
    h.makeCall(),
  );
  assert.deepEqual(seen, [
    ["poll", { sinceSequence: 6 }],
    ["ack", { sequence: 7 }],
  ]);
  assert.ok(h.grants.some(([, target]) => target.access === "events.ack"));
  const state = await h.extension.methods["screen.phoneState"].handle(
    info,
    h.makeCall(),
  );
  assert.equal(state.permissions.accessibility, true);
  await h.extension.dispose();
});

test("ADB session reports Companion events unavailable before polling", async () => {
  const h = harness();
  const info = await connect(h);
  await assert.rejects(
    async () => h.extension.methods["events.poll"].handle(info, h.makeCall()),
    { code: "MOBILE_CAPABILITY_UNAVAILABLE" },
  );
  await h.extension.dispose();
});

test("clipboard and screen controls use distinct current authority and bounded schemas", async () => {
  const seen = [];
  const h = harness({
    sessionExtras: {
      async getClipboard() {
        seen.push("read");
        return { text: "clipboard-value" };
      },
      async setClipboard(input) {
        seen.push(["write", input]);
        return { changed: true };
      },
      async setKeepAwake(input) {
        seen.push(["awake", input]);
        return { enabled: input.enabled };
      },
      async setOverlay(input) {
        seen.push(["overlay", input]);
        return { visible: input.visible };
      },
    },
  });
  const info = await connect(h);
  const denied = h.makeCall();
  denied.authorize = (target) => {
    if (target.access === "clipboard.read")
      throw new Error("clipboard-read-denied");
  };
  await assert.rejects(
    async () => h.extension.methods["clipboard.get"].handle(info, denied),
    /clipboard-read-denied/,
  );
  assert.deepEqual(seen, []);
  assert.equal(
    (await h.extension.methods["clipboard.get"].handle(info, h.makeCall()))
      .text,
    "clipboard-value",
  );
  await h.extension.methods["clipboard.set"].handle(
    { ...info, text: "new-value" },
    h.makeCall(),
  );
  await h.extension.methods["actions.screen.keepAwake"].handle(
    { ...info, enabled: true },
    h.makeCall(),
  );
  await h.extension.methods["actions.overlay.show"].handle(
    { ...info, offset: 24 },
    h.makeCall(),
  );
  await h.extension.methods["actions.overlay.hide"].handle(info, h.makeCall());
  assert.deepEqual(seen, [
    "read",
    ["write", { text: "new-value" }],
    ["awake", { enabled: true }],
    ["overlay", { visible: true, offset: 24 }],
    ["overlay", { visible: false }],
  ]);
  assert.ok(h.grants.some(([, target]) => target.access === "clipboard.write"));
  assert.equal(
    h.extension.methods["clipboard.set"].inputSchema.properties.text.maxLength,
    65536,
  );
  await h.extension.dispose();
});

test("knowledge storage requires an explicit dataDirectory and retains exact path checks", async () => {
  const empty = harness();
  await assert.rejects(
    () =>
      empty.extension.methods["memory.list"].handle(
        { appId: "com.example.app" },
        empty.makeCall(),
      ),
    { code: "MOBILE_CONFIGURATION_REQUIRED" },
  );
  const root = await realpath(
    await mkdtemp(path.join(tmpdir(), "nexum-mobile-registry-memory-")),
  );
  try {
    const h = harness({ config: { dataDirectory: root } });
    const entry = {
      appId: "com.example.app",
      key: "navigation",
      summary: "Open settings from toolbar",
      verified: true,
      sensitivity: "non-sensitive",
    };
    await h.extension.methods["memory.save"].handle(entry, h.makeCall());
    const list = await h.extension.methods["memory.list"].handle(
      { appId: entry.appId },
      h.makeCall(),
    );
    assert.equal(list.length, 1);
    assert.equal(list[0].summary, entry.summary);
    assert.ok(
      h.grants.some(
        ([, target]) =>
          target.type === "path" &&
          target.value ===
            path.join(root, "memory", entry.appId, "navigation.json") &&
          target.access === "write",
      ),
    );
    await h.extension.methods["memory.remove"].handle(
      { appId: entry.appId, key: entry.key },
      h.makeCall(),
    );
    await h.extension.dispose();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("recording JSON exposes image metadata and native image route delivers retained bytes", async () => {
  let count = 0;
  const h = harness({
    sessionExtras: {
      async observe(context) {
        context.signal.throwIfAborted();
        return {
          observationId: "recording-image-observation",
          deviceId: "adb:test",
          tree: [{ ...h.node, text: `Count: ${count}`, children: [] }],
          coverage: { source: "uiautomator" },
        };
      },
      async act(action, context) {
        context.signal.throwIfAborted();
        h.lifecycle.push(action.type);
        count++;
        return { status: "completed", effect: "unknown" };
      },
    },
  });
  const info = await connect(h);
  const recording = await h.extension.methods["recordings.start"].handle(
    { ...info, includeScreenshots: true },
    h.makeCall(),
  );
  const step = await h.extension.methods["recordings.step"].handle(
    {
      ...info,
      recordingId: recording.id,
      action: { type: "tap", x: 1, y: 2, coordinateUnit: "px" },
    },
    h.makeCall(),
  );
  assert.equal(count, 1);
  assert.equal(step.receipt.verification.matched, true);
  assert.equal(step.screenshot.byteLength, 3);
  assert.equal("data" in step.screenshot, false);
  const image = await h.extension.methods["recordings.screenshot"].handle(
    { ...info, recordingId: recording.id, stepIndex: 0 },
    h.makeCall(),
  );
  assert.ok(image.imageIntent.data instanceof Uint8Array);
  await h.extension.methods["recordings.stop"].handle(
    { ...info, recordingId: recording.id },
    h.makeCall(),
  );
  count = 0;
  const replay = await h.extension.methods["macros.replay"].handle(
    { ...info, recordingId: recording.id },
    h.makeCall(),
  );
  assert.equal(replay.status, "completed");
  assert.equal(replay.receipts[0].verification.matched, true);
  assert.equal(count, 1);
  assert.equal(h.lifecycle.filter((value) => value === "tap").length, 2);
  await h.extension.dispose();
});

test("App Cards public route loads the current bundled App without local storage", async () => {
  const h = harness({
    sessionExtras: {
      async observe() {
        return { foregroundApp: { id: "com.android.settings" }, tree: [] };
      },
    },
  });
  try {
    const info = await connect(h);
    const result = await h.extension.methods["appCards.load"].handle(
      info,
      h.makeCall(),
    );
    assert.equal(result.appId, "com.android.settings");
    assert.equal(result.source, "bundled");
    assert.equal(result.untrusted, true);
    assert.match(result.revision, /^sha256:[a-f0-9]{64}$/);
  } finally {
    await h.extension.dispose();
  }
  assert.throws(
    () =>
      harness({
        config: { appCards: { localDirectory: "/unapproved/override" } },
      }),
    { code: "MOBILE_CONFIGURATION_REQUIRED" },
  );
});

test("credential public route accepts references and returns only operation status", async () => {
  const root = await realpath(
    await mkdtemp(path.join(tmpdir(), "nexum-mobile-registry-credential-")),
  );
  const credentialsDirectory = path.join(root, "credentials");
  await mkdir(credentialsDirectory);
  const credentialFile = path.join(
    credentialsDirectory,
    "com.example.app.json",
  );
  const secret = "test-only-generated-value";
  await writeFile(
    credentialFile,
    JSON.stringify({
      schemaVersion: 1,
      appId: "com.example.app",
      fields: { password: secret },
    }),
  );
  let typed;
  const h = harness({
    config: { dataDirectory: root },
    sessionExtras: {
      async observe() {
        return { foregroundApp: { id: "com.example.app" }, tree: [] };
      },
      async inputCredential(input) {
        typed = input;
        return { status: "completed", effect: "unknown" };
      },
    },
  });
  try {
    const info = await connect(h);
    const result = await h.extension.methods["credentials.inputField"].handle(
      {
        ...info,
        appId: "com.example.app",
        credentialsPath: credentialFile,
        field: "password",
      },
      h.makeCall(),
    );
    assert.equal(typed.text, secret);
    assert.equal(JSON.stringify(result).includes(secret), false);
    assert.deepEqual(Object.keys(result).sort(), [
      "appId",
      "effect",
      "field",
      "status",
    ]);
    assert.equal(
      "text" in
        h.extension.methods["credentials.inputField"].inputSchema.properties,
      false,
    );
    assert.ok(
      h.grants.some(
        ([, target]) =>
          target.value === credentialFile &&
          target.access === "credentials.read",
      ),
    );
  } finally {
    await h.extension.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("APK inspection hashes bounded regular files and rejects oversized artifacts before reading", async () => {
  const root = await mkdtemp(
    path.join(tmpdir(), "nexum-mobile-apk-inspection-"),
  );
  const file = path.join(root, "fixture.apk");
  const bytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4]);
  try {
    await writeFile(file, bytes);
    const result = await inspectCompanionApk({ apkPath: file });
    assert.equal(result.size, bytes.length);
    assert.equal(
      result.sha256,
      createHash("sha256").update(bytes).digest("hex"),
    );
    const oversized = await open(file, "w");
    try {
      await oversized.truncate(256 * 1024 * 1024 + 1);
    } finally {
      await oversized.close();
    }
    await assert.rejects(() => inspectCompanionApk({ apkPath: file }), {
      code: "MOBILE_INVALID_ARGUMENT",
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Android public interface has one package namespace and rejects prior platform configuration", async () => {
  const manifest = JSON.parse(
    await (
      await import("node:fs/promises")
    ).readFile(new URL("../package.json", import.meta.url), "utf8"),
  );
  assert.equal(manifest.name, "@nexum-hub/android");
  assert.equal(manifest.nexum.namespace, "android");
  const clientModule = await import("../dist/client/index.js");
  const extensionModule = await import("../dist/extension/index.js");
  assert.equal(typeof clientModule.createAndroidClient, "function");
  assert.equal(typeof extensionModule.createAndroidExtension, "function");
  assert.equal("createMobileClient" in clientModule, false);
  assert.equal("createMobileExtension" in extensionModule, false);
  assert.throws(
    () =>
      harness({
        config: {
          iosSimulator: {
            deviceId: "old-platform",
            endpoint: "http://127.0.0.1:8100",
          },
        },
      }),
    { code: "MOBILE_CONFIGURATION_REQUIRED" },
  );
  const h = harness();
  assert.deepEqual(
    h.extension.methods["devices.discover"].inputSchema.properties,
    {},
  );
  assert.deepEqual(
    h.extension.methods["devices.connect"].inputSchema.properties.driverId.enum,
    ["android-adb", "android-companion"],
  );
  assert.equal(
    h.extension.methods["actions.tap"].inputSchema.properties.coordinateUnit
      .const,
    "px",
  );
  await h.extension.dispose();
});
