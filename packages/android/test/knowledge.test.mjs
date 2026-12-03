import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  realpath,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  LocalAppCards,
  MobileMemory,
  inputCredentialField,
} from "../dist/knowledge/index.js";
import {
  MobileRecorder,
  observationFingerprint,
  replayMacro,
} from "../dist/recording/index.js";

async function temporary(task) {
  const directory = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "nexum-mobile-knowledge-")),
  );
  try {
    return await task(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
function observation(count = 0, options = {}) {
  return {
    observationId: `observation-${Math.random()}`,
    deviceId: "device-1",
    sessionGeneration: 42,
    observedAt: Date.now(),
    foregroundApp: {
      id: options.appId ?? "com.nexum.test",
      platform: "android",
    },
    display: { width: 1080, height: 2160, coordinateUnit: "px" },
    coverage: { complete: true, warnings: [], source: "android-accessibility" },
    tree: [
      {
        id: "volatile-id",
        resourceId: "counter",
        className: "TextView",
        text: `Count: ${count}`,
        enabled: true,
        visible: true,
        children: [],
      },
    ],
  };
}
function sessionHarness(options = {}) {
  let count = options.count ?? 0;
  const calls = [];
  let observed = 0;
  const session = {
    device: { id: "device-1", platform: "android" },
    generation: 1,
    closed: Promise.resolve(),
    async observe() {
      calls.push("observe");
      return observation(count, {
        appId: options.appIds?.[observed++] ?? "com.nexum.test",
      });
    },
    async screenshot() {
      calls.push("screenshot");
      return {
        data: Uint8Array.of(1, 2, 3),
        mimeType: "image/png",
        width: 1080,
        height: 2160,
      };
    },
    async act(action) {
      calls.push({ action });
      count++;
      return {
        actionId: "act",
        deviceId: "device-1",
        startedAt: 1,
        status: options.unknown ? "unknown" : "completed",
        effect: "unknown",
        driver: "test",
      };
    },
    async inputCredential(input) {
      calls.push({ credential: input });
      if (options.credentialError) throw new Error(input.text);
      return { status: "completed", effect: "unknown" };
    },
  };
  return {
    session,
    calls,
    setCount(value) {
      count = value;
    },
  };
}
const context = { authorize() {} };

test("App Cards select only current foreground exact filename and local override wins", async () =>
  temporary(async (directory) => {
    const local = path.join(directory, "local"),
      bundled = path.join(directory, "bundled");
    await mkdir(local);
    await mkdir(bundled);
    await writeFile(path.join(local, "com.nexum.test.md"), "local card");
    await writeFile(path.join(bundled, "com.nexum.test.md"), "bundled card");
    await symlink("/unrelated/missing", path.join(local, "com.other.app.md"));
    const { session } = sessionHarness();
    const cards = new LocalAppCards({
      localDirectory: local,
      bundledDirectory: bundled,
    });
    const card = await cards.load(session, context);
    assert.equal(card.source, "local");
    assert.equal(card.content, "local card");
    assert.equal(card.untrusted, true);
    assert.match(card.revision, /^sha256:[a-f0-9]{64}$/);
    await rm(path.join(local, "com.nexum.test.md"));
    assert.equal((await cards.load(session, context)).source, "bundled");
  }));

test("App Cards reject symlink and oversized current card, preserving explicit user override failure", async () =>
  temporary(async (directory) => {
    const other = path.join(directory, "other.md");
    await writeFile(other, "test");
    const cards = new LocalAppCards({ bundledDirectory: directory });
    const { session } = sessionHarness();
    await symlink(other, path.join(directory, "com.nexum.test.md"));
    await assert.rejects(cards.load(session, context), {
      code: "MOBILE_UNSAFE_PATH",
    });
    await rm(path.join(directory, "com.nexum.test.md"));
    await writeFile(
      path.join(directory, "com.nexum.test.md"),
      "x".repeat(65537),
    );
    await assert.rejects(cards.load(session, context), {
      code: "MOBILE_OUTPUT_LIMIT",
    });
  }));

test("Memory saves only explicit verified non-sensitive App-scoped records and atomically replaces key", async () =>
  temporary(async (directory) => {
    const memory = new MobileMemory({ directory });
    const entry = {
      appId: "com.nexum.test",
      key: "settings",
      summary: "Open Settings from the toolbar.",
      verified: true,
      sensitivity: "non-sensitive",
    };
    await memory.save(entry, context);
    await memory.save({ ...entry, summary: "Use the gear button." }, context);
    assert.equal(
      (await memory.list({ appId: entry.appId }, context))[0].summary,
      "Use the gear button.",
    );
    assert.deepEqual(
      await memory.list({ appId: "com.other.app" }, context),
      [],
    );
    assert.deepEqual(
      (await readdir(path.join(directory, entry.appId))).filter((name) =>
        name.endsWith(".tmp"),
      ),
      [],
    );
    assert.deepEqual(
      await memory.remove({ appId: entry.appId, key: entry.key }, context),
      { removed: true },
    );
    assert.deepEqual(
      await memory.remove({ appId: entry.appId, key: entry.key }, context),
      { removed: false },
    );
  }));

test("Memory rejects sensitive content, unknown record fields, traversal and redirected App directory", async () =>
  temporary(async (directory) => {
    const memory = new MobileMemory({ directory });
    const entry = {
      appId: "com.nexum.test",
      key: "settings",
      summary: "Password: hidden",
      verified: true,
      sensitivity: "non-sensitive",
    };
    await assert.rejects(memory.save(entry, context), {
      code: "MOBILE_SENSITIVE_MEMORY",
    });
    await assert.rejects(
      memory.save({ ...entry, summary: "safe", verified: false }, context),
      { code: "MOBILE_INVALID_KNOWLEDGE" },
    );
    await assert.rejects(
      memory.save({ ...entry, summary: "safe", rawTree: [] }, context),
      { code: "MOBILE_INVALID_KNOWLEDGE" },
    );
    await assert.rejects(
      memory.save({ ...entry, summary: "safe", appId: "../outside" }, context),
      { code: "MOBILE_INVALID_ARGUMENT" },
    );
    await symlink(directory, path.join(directory, "com.nexum.test"));
    await assert.rejects(memory.save({ ...entry, summary: "safe" }, context), {
      code: "MOBILE_UNSAFE_PATH",
    });
    assert.deepEqual(await readdir(directory), ["com.nexum.test"]);
  }));

test("Credential field needs explicit authorization and atomically App-bound driver support before reading", async () => {
  const { session, calls } = sessionHarness();
  const input = {
    appId: "com.nexum.test",
    credentialsPath: "/does/not/exist",
    field: "password",
  };
  await assert.rejects(inputCredentialField(session, input), {
    code: "MOBILE_CREDENTIAL_APPROVAL_REQUIRED",
  });
  delete session.inputCredential;
  await assert.rejects(inputCredentialField(session, input, context), {
    code: "MOBILE_CREDENTIAL_INPUT_UNAVAILABLE",
  });
  assert.deepEqual(calls, []);
});

test("Credential file binds App and selected field, sends value directly and returns no secret", async () =>
  temporary(async (directory) => {
    const file = path.join(directory, "com.nexum.test.json");
    const secret = "Test-Private-Value";
    await writeFile(
      file,
      JSON.stringify({
        schemaVersion: 1,
        appId: "com.nexum.test",
        fields: { password: secret, username: "test" },
      }),
    );
    const { session, calls } = sessionHarness();
    const grants = [];
    const result = await inputCredentialField(
      session,
      { appId: "com.nexum.test", credentialsPath: file, field: "password" },
      { authorize: (target) => grants.push(target) },
      { credentialsDirectory: directory },
    );
    assert.deepEqual(result, {
      appId: "com.nexum.test",
      field: "password",
      status: "completed",
      effect: "unknown",
    });
    assert.equal(JSON.stringify(result).includes(secret), false);
    assert.deepEqual(calls.find((item) => item.credential)?.credential, {
      expectedAppId: "com.nexum.test",
      text: secret,
    });
    assert.equal(
      calls.some((item) => item.action),
      false,
    );
    assert.ok(
      grants.some(
        (item) => item.access === "credentials.read" && item.value === file,
      ),
    );
  }));

test("Credential input refuses changed foreground App and sanitizes device errors containing the secret", async () =>
  temporary(async (directory) => {
    const file = path.join(directory, "com.nexum.test.json");
    const secret = "Test-Private-Value";
    await writeFile(
      file,
      JSON.stringify({
        schemaVersion: 1,
        appId: "com.nexum.test",
        fields: { password: secret },
      }),
    );
    const input = {
      appId: "com.nexum.test",
      credentialsPath: file,
      field: "password",
    };
    const changed = sessionHarness({
      appIds: ["com.nexum.test", "com.other.app"],
    });
    await assert.rejects(
      inputCredentialField(changed.session, input, context, {
        credentialsDirectory: directory,
      }),
      { code: "MOBILE_CREDENTIAL_APP_MISMATCH" },
    );
    assert.equal(
      changed.calls.some((item) => item.credential),
      false,
    );
    const failing = sessionHarness({ credentialError: true });
    await assert.rejects(
      inputCredentialField(failing.session, input, context, {
        credentialsDirectory: directory,
      }),
      (error) =>
        error.code === "MOBILE_CREDENTIAL_INPUT_FAILED" &&
        !String(error).includes(secret) &&
        error.cause === undefined,
    );
  }));

test("state fingerprint ignores volatile identity and editable/password text but retains observable result state", () => {
  const first = observation(1),
    second = observation(1);
  second.observationId = "other";
  second.sessionGeneration = 99;
  second.tree[0].id = "other-node";
  assert.equal(observationFingerprint(first), observationFingerprint(second));
  assert.notEqual(
    observationFingerprint(first),
    observationFingerprint(observation(2)),
  );
  first.tree.push({
    id: "edit",
    editable: true,
    text: "private-one",
    children: [],
  });
  second.tree.push({
    id: "edit",
    editable: true,
    text: "private-two",
    children: [],
  });
  assert.equal(observationFingerprint(first), observationFingerprint(second));
});

test("recording captures action trajectory, keeps screenshots opt-in and returns isolated snapshots", async () => {
  const { session, calls } = sessionHarness();
  const recorder = new MobileRecorder({ session, maxSteps: 1 });
  const step = await recorder.step(
    { type: "tap", x: 1, y: 2, coordinateUnit: "px" },
    {},
    context,
  );
  assert.notEqual(step.beforeFingerprint, step.afterFingerprint);
  assert.equal(calls.includes("screenshot"), false);
  const first = recorder.snapshot();
  first.steps[0].action.x = 999;
  assert.equal(recorder.snapshot().steps[0].action.x, 1);
  await assert.rejects(
    recorder.step({ type: "tap", x: 1, y: 2, coordinateUnit: "px" }),
    { code: "MOBILE_OUTPUT_LIMIT" },
  );
  assert.equal(recorder.stop().status, "stopped");
  await assert.rejects(
    recorder.step({ type: "tap", x: 1, y: 2, coordinateUnit: "px" }),
    { code: "MOBILE_RECORDING_STOPPED" },
  );
});

test("recording refuses implicit text retention and bounds opted-in screenshot storage", async () => {
  const { session, calls } = sessionHarness();
  const recorder = new MobileRecorder({
    session,
    includeScreenshots: true,
    maxScreenshotBytes: 2,
  });
  await assert.rejects(recorder.step({ type: "type", text: "test" }), {
    code: "MOBILE_SENSITIVE_RECORDING",
  });
  assert.deepEqual(calls, []);
  await assert.rejects(
    recorder.step(
      { type: "tap", x: 1, y: 2, coordinateUnit: "px" },
      {},
      context,
    ),
    { code: "MOBILE_OUTPUT_LIMIT" },
  );
  assert.equal(recorder.snapshot().status, "failed");
  assert.equal(recorder.snapshot().steps.length, 1);
});

test("Macro replay verifies each before/after state and stops mismatched state before action", async () => {
  const original = sessionHarness();
  const recorder = new MobileRecorder({ session: original.session });
  await recorder.step(
    { type: "tap", x: 1, y: 2, coordinateUnit: "px" },
    {},
    context,
  );
  const macro = recorder.stop();
  const replay = sessionHarness();
  const grants = [];
  const result = await replayMacro(replay.session, macro, {
    authorize: (target) => grants.push(target),
  });
  assert.equal(result.status, "completed");
  assert.equal(result.completedSteps, 1);
  assert.equal(result.receipts[0].effect, "confirmed");
  assert.equal(result.receipts[0].verification.matched, true);
  assert.ok(grants.some((target) => target.access === "macro.replay"));
  const changed = sessionHarness({ count: 5 });
  assert.equal(
    (await replayMacro(changed.session, macro, context)).status,
    "state_mismatch",
  );
  assert.equal(
    changed.calls.some((item) => item.action),
    false,
  );
});

test("Macro replay does not retry unknown action effects and honors cancellation before I/O", async () => {
  const original = sessionHarness();
  const recorder = new MobileRecorder({ session: original.session });
  await recorder.step(
    { type: "tap", x: 1, y: 2, coordinateUnit: "px" },
    {},
    context,
  );
  const macro = recorder.stop();
  const uncertain = sessionHarness({ unknown: true });
  const result = await replayMacro(uncertain.session, macro, context);
  assert.equal(result.status, "unknown");
  assert.equal(uncertain.calls.filter((item) => item.action).length, 1);
  const cancelled = sessionHarness();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    replayMacro(cancelled.session, macro, { signal: controller.signal }),
    { code: "MOBILE_CANCELLED" },
  );
  assert.deepEqual(cancelled.calls, []);
});

test("recording stops with an unknown effect when the input never observably changes", async () => {
  const original = sessionHarness();
  original.session.observe = async () => ({
    ...observation(),
    tree: [
      {
        id: "input",
        editable: true,
        focused: true,
        native: { password: false },
        text: "unchanged input",
        children: [],
      },
    ],
  });
  const recorder = new MobileRecorder({ session: original.session });
  await assert.rejects(
    recorder.step(
      { type: "type", text: "non-sensitive test", clearFirst: true },
      { retainNonSensitiveText: true },
      { ...context, deadline: Date.now() + 60 },
    ),
    (error) => error.effect === "unknown",
  );
  const failed = recorder.snapshot();
  assert.equal(failed.status, "failed");
  assert.equal(failed.steps[0].receipt.effect, "unknown");
  assert.equal(failed.steps[0].receipt.status, "unknown");
  assert.equal(failed.steps[0].receipt.verification.matched, false);
  assert.equal(failed.steps[0].afterFingerprint, undefined);
  assert.equal(original.calls.filter((call) => call.action).length, 1);
});

test("recording rejects unknown secret fields and accessors before device work", async () => {
  const { session, calls } = sessionHarness();
  const recorder = new MobileRecorder({ session });
  await assert.rejects(
    recorder.step({
      type: "tap",
      x: 1,
      y: 2,
      coordinateUnit: "px",
      password: "private",
    }),
    { code: "MOBILE_INVALID_ARGUMENT" },
  );
  const action = { type: "tap", x: 1, y: 2, coordinateUnit: "px" };
  Object.defineProperty(action, "secret", {
    get() {
      throw new Error("accessor invoked");
    },
    enumerable: true,
  });
  await assert.rejects(recorder.step(action), {
    code: "MOBILE_INVALID_ARGUMENT",
  });
  assert.deepEqual(calls, []);
});

test("Macro replay owns immutable validated inputs while caller mutates the original recording", async () => {
  const original = sessionHarness();
  const recorder = new MobileRecorder({ session: original.session });
  await recorder.step(
    { type: "tap", x: 1, y: 2, coordinateUnit: "px" },
    {},
    context,
  );
  const macro = recorder.stop();
  const replay = sessionHarness();
  const ready = Promise.withResolvers();
  let first = true;
  const observe = replay.session.observe;
  replay.session.observe = async () => {
    if (first) {
      first = false;
      await ready.promise;
    }
    return observe();
  };
  const running = replayMacro(replay.session, macro, context);
  macro.steps[0].action = { type: "type", text: "password: private" };
  macro.steps[0].beforeFingerprint = "invalid";
  macro.steps[0].afterFingerprint = "invalid";
  ready.resolve();
  assert.equal((await running).status, "completed");
  assert.deepEqual(replay.calls.find((call) => call.action).action, {
    type: "tap",
    x: 1,
    y: 2,
    coordinateUnit: "px",
  });
});

test(
  "knowledge file reader rejects a FIFO promptly with a finite deadline",
  { skip: process.platform === "win32" },
  async () =>
    temporary(async (directory) => {
      const { execFileSync } = await import("node:child_process");
      const fifo = path.join(directory, "com.nexum.test.md");
      execFileSync("mkfifo", [fifo]);
      const source = new URL("../dist/knowledge/storage.js", import.meta.url)
        .href;
      const script = `import {readBoundedText} from ${JSON.stringify(source)};try{await readBoundedText(process.argv[1],1024,{deadline:Date.now()+100});process.exitCode=2;}catch(error){if(error.code!=='MOBILE_UNSAFE_PATH')throw error;}`;
      execFileSync(
        process.execPath,
        ["--input-type=module", "-e", script, fifo],
        { timeout: 1500, stdio: "pipe" },
      );
    }),
);

test("Macro Type verifies focused editable value even when unrelated feedback changed", async () => {
  const typedObservation = (value, feedback) => {
    const screen = observation();
    screen.tree = [
      {
        id: "input",
        resourceId: "edit",
        editable: true,
        focused: true,
        native: { password: false },
        text: value,
        children: [],
      },
      { id: "feedback", text: feedback, children: [] },
    ];
    return screen;
  };
  const original = sessionHarness();
  let changed = false;
  original.session.observe = async () =>
    typedObservation(
      changed ? "expected" : "before",
      changed ? "Input changed" : "Waiting",
    );
  original.session.act = async () => {
    changed = true;
    return { status: "completed", effect: "unknown" };
  };
  const recorder = new MobileRecorder({ session: original.session });
  await recorder.step(
    { type: "type", text: "expected", clearFirst: true },
    { retainNonSensitiveText: true },
    context,
  );
  const macro = recorder.stop();
  const wrong = sessionHarness();
  let dispatched = false;
  wrong.session.observe = async () =>
    typedObservation(
      dispatched ? "WRONG" : "before",
      dispatched ? "Input changed" : "Waiting",
    );
  wrong.session.act = async () => {
    dispatched = true;
    return { status: "completed", effect: "unknown" };
  };
  await assert.rejects(
    replayMacro(wrong.session, macro, {
      ...context,
      deadline: Date.now() + 60,
    }),
    (error) => error.effect === "unknown",
  );
  const correct = sessionHarness();
  dispatched = false;
  correct.session.observe = async () =>
    typedObservation(
      dispatched ? "expected" : "before",
      dispatched ? "Input changed" : "Waiting",
    );
  correct.session.act = async () => {
    dispatched = true;
    return { status: "completed", effect: "unknown" };
  };
  assert.equal(
    (await replayMacro(correct.session, macro, context)).status,
    "completed",
  );
});

test("recording never retains text directed at a password control", async () => {
  const { session, calls } = sessionHarness();
  session.observe = async () => {
    const screen = observation();
    screen.tree = [
      {
        id: "input",
        editable: true,
        focused: true,
        password: true,
        text: "",
        children: [],
      },
    ];
    return screen;
  };
  const recorder = new MobileRecorder({ session });
  await assert.rejects(
    recorder.step(
      { type: "type", text: "private", clearFirst: true },
      { retainNonSensitiveText: true },
      context,
    ),
    { code: "MOBILE_SENSITIVE_RECORDING" },
  );
  assert.equal(
    calls.some((item) => item.action),
    false,
  );
  assert.equal(recorder.snapshot().steps.length, 0);
});

test("Memory bounds concurrent new entries while retaining readable updates at capacity", async () =>
  temporary(async (directory) => {
    const memory = new MobileMemory({ directory });
    const appId = "com.nexum.test";
    const app = path.join(directory, appId);
    await mkdir(app);
    const entry = {
      appId,
      key: "entry",
      summary: "A verified operation.",
      verified: true,
      sensitivity: "non-sensitive",
      savedAt: 1,
    };
    await Promise.all(
      Array.from({ length: 255 }, (_, index) =>
        writeFile(
          path.join(app, `entry${index}.json`),
          JSON.stringify({ ...entry, key: `entry${index}` }),
        ),
      ),
    );
    const results = await Promise.allSettled(
      ["new1", "new2"].map((key) => memory.save({ ...entry, key }, context)),
    );
    assert.equal(
      results.filter((result) => result.status === "fulfilled").length,
      1,
    );
    assert.equal(
      results.find((result) => result.status === "rejected").reason.code,
      "MOBILE_OUTPUT_LIMIT",
    );
    assert.equal((await memory.list({ appId }, context)).length, 256);
    await memory.save(
      { ...entry, key: "entry0", summary: "Updated operation." },
      context,
    );
    assert.equal(
      (await memory.list({ appId }, context)).find(
        (item) => item.key === "entry0",
      ).summary,
      "Updated operation.",
    );
  }));

test("local-only App Cards work without bundled assets and Memory creates its authorized immediate storage directory", async () =>
  temporary(async (directory) => {
    const cards = new LocalAppCards({
      localDirectory: path.join(directory, "cards"),
    });
    assert.equal(await cards.load(sessionHarness().session, context), null);
    await mkdir(path.join(directory, "cards"));
    await writeFile(
      path.join(directory, "cards", "com.nexum.test.md"),
      "custom card",
    );
    assert.equal(
      (await cards.load(sessionHarness().session, context)).source,
      "local",
    );
    const memory = new MobileMemory({
      directory: path.join(directory, "memory"),
    });
    const grants = [];
    await memory.save(
      {
        appId: "com.nexum.test",
        key: "first",
        summary: "Use the toolbar.",
        verified: true,
        sensitivity: "non-sensitive",
      },
      { authorize: (target) => grants.push(target) },
    );
    assert.equal(
      (await memory.list({ appId: "com.nexum.test" }, context)).length,
      1,
    );
    assert.ok(
      grants.some(
        (target) =>
          target.value === path.join(directory, "memory") &&
          target.access === "write",
      ),
    );
  }));

test("recording text fails closed for secure unknown focus and unconfirmed ordinary input focus", async () => {
  const cases = [
    [
      {
        id: "secure",
        editable: true,
        enabled: true,
        visible: true,
        native: { password: true },
        text: "",
        children: [],
      },
    ],
    [
      {
        id: "ordinary",
        editable: true,
        native: { password: false },
        text: "",
        children: [],
      },
    ],
    [
      {
        id: "unknown-classification",
        editable: true,
        focused: true,
        text: "",
        children: [],
      },
    ],
    [
      {
        id: "first",
        editable: true,
        focused: true,
        native: { password: false },
        children: [],
      },
      {
        id: "second",
        editable: true,
        focused: true,
        native: { password: false },
        children: [],
      },
    ],
  ];
  for (const tree of cases) {
    const { session, calls } = sessionHarness();
    session.observe = async () => ({ ...observation(), tree });
    const recorder = new MobileRecorder({ session });
    await assert.rejects(
      recorder.step(
        { type: "type", text: "unclassified-private-value", clearFirst: true },
        { retainNonSensitiveText: true },
        context,
      ),
      { code: "MOBILE_SENSITIVE_RECORDING" },
    );
    assert.equal(
      calls.some((call) => call.action),
      false,
    );
    assert.equal(recorder.snapshot().steps.length, 0);
    assert.equal(
      JSON.stringify(recorder.snapshot()).includes(
        "unclassified-private-value",
      ),
      false,
    );
  }
});

test("Macro replay refuses a target that changed from ordinary input to password before dispatch", async () => {
  const inputObservation = (password) => ({
    ...observation(),
    tree: [
      {
        id: "same-input",
        resourceId: "same-edit",
        className: "EditText",
        editable: true,
        focused: true,
        native: { password },
        text: "",
        children: [],
      },
    ],
  });
  const original = sessionHarness();
  let typed = false;
  original.session.observe = async () => {
    const screen = inputObservation(false);
    screen.tree[0].text = typed ? "non-sensitive sample" : "";
    return screen;
  };
  original.session.act = async () => {
    typed = true;
    return { status: "completed", effect: "unknown" };
  };
  const recorder = new MobileRecorder({ session: original.session });
  await recorder.step(
    { type: "type", text: "non-sensitive sample", clearFirst: true },
    { retainNonSensitiveText: true },
    context,
  );
  const macro = recorder.stop();
  const replay = sessionHarness();
  replay.session.observe = async () => inputObservation(true);
  assert.notEqual(
    observationFingerprint(inputObservation(false)),
    observationFingerprint(inputObservation(true)),
  );
  assert.equal(
    (await replayMacro(replay.session, macro, context)).status,
    "state_mismatch",
  );
  assert.equal(
    replay.calls.some((call) => call.action),
    false,
  );
  // Forged matching state must still pass the pre-dispatch focus and password guard.
  macro.steps[0].beforeFingerprint = observationFingerprint(
    inputObservation(true),
  );
  await assert.rejects(replayMacro(replay.session, macro, context), {
    code: "MOBILE_SENSITIVE_RECORDING",
  });
  assert.equal(
    replay.calls.some((call) => call.action),
    false,
  );
});

function asynchronousStateSession({ delayMs, abortController } = {}) {
  let current = observation(0);
  let dispatches = 0;
  const sampledCounts = [];
  const timers = [];
  const driverReceipt = {
    actionId: "delayed-action",
    deviceId: "device-1",
    startedAt: Date.now(),
    status: "completed",
    effect: "unknown",
    driver: "asynchronous-snapshot-fixture",
  };
  const { session } = sessionHarness();
  session.observe = async () => {
    sampledCounts.push(current.tree[0].text);
    return structuredClone(current);
  };
  session.act = async () => {
    dispatches++;
    if (delayMs !== undefined) {
      timers.push(
        setTimeout(() => {
          current = observation(1);
        }, delayMs),
      );
    }
    if (abortController) {
      timers.push(setTimeout(() => abortController.abort(), 30));
    }
    return driverReceipt;
  };
  return {
    session,
    sampledCounts,
    driverReceipt,
    dispatches: () => dispatches,
    closeTimers: () => timers.forEach(clearTimeout),
  };
}

const oneTap = { type: "tap", x: 1, y: 2, coordinateUnit: "px" };

test("recording waits for an independently delayed UI snapshot and confirms only stable changed state", async () => {
  const fixture = asynchronousStateSession({ delayMs: 35 });
  try {
    const recorder = new MobileRecorder({ session: fixture.session });
    const recorded = await recorder.step(
      oneTap,
      {},
      { ...context, deadline: Date.now() + 2000 },
    );
    assert.deepEqual(fixture.sampledCounts.slice(0, 2), [
      "Count: 0",
      "Count: 0",
    ]);
    assert.deepEqual(fixture.sampledCounts.slice(-2), ["Count: 1", "Count: 1"]);
    assert.equal(fixture.dispatches(), 1);
    assert.notEqual(recorded.beforeFingerprint, recorded.afterFingerprint);
    assert.equal(recorded.receipt.effect, "confirmed");
    assert.equal(recorded.receipt.verification.matched, true);
    assert.equal(
      fixture.driverReceipt.effect,
      "unknown",
      "Verification must not rewrite the original driver's dispatch receipt",
    );
    assert.equal(recorder.stop().status, "stopped");
  } finally {
    fixture.closeTimers();
  }
});

test("recording with no asynchronous UI change fails unknown within the call deadline without redispatch", async () => {
  const fixture = asynchronousStateSession();
  try {
    const recorder = new MobileRecorder({ session: fixture.session });
    await assert.rejects(
      recorder.step(oneTap, {}, { ...context, deadline: Date.now() + 60 }),
      (error) => error.effect === "unknown",
    );
    const failed = recorder.snapshot();
    assert.equal(failed.status, "failed");
    assert.equal(failed.steps[0].receipt.status, "unknown");
    assert.equal(failed.steps[0].receipt.effect, "unknown");
    assert.equal(failed.steps[0].receipt.verification.matched, false);
    assert.equal(failed.steps[0].afterFingerprint, undefined);
    assert.equal(fixture.dispatches(), 1);
    await assert.rejects(recorder.step(oneTap), {
      code: "MOBILE_RECORDING_STOPPED",
    });
    assert.equal(fixture.dispatches(), 1);
  } finally {
    fixture.closeTimers();
  }
});

test("cancelling post-dispatch recording observation retains unknown effect and does not replay the action", async () => {
  const controller = new AbortController();
  const fixture = asynchronousStateSession({
    delayMs: 500,
    abortController: controller,
  });
  try {
    const recorder = new MobileRecorder({ session: fixture.session });
    await assert.rejects(
      recorder.step(oneTap, {}, { ...context, signal: controller.signal }),
      { code: "MOBILE_CANCELLED", effect: "unknown" },
    );
    const failed = recorder.snapshot();
    assert.equal(failed.status, "failed");
    assert.equal(failed.steps[0].receipt.effect, "unknown");
    assert.equal(failed.steps[0].receipt.verification.matched, false);
    assert.equal(fixture.dispatches(), 1);
  } finally {
    fixture.closeTimers();
  }
});

test("Macro replay waits for its recorded asynchronous after-state without a second dispatch", async () => {
  const original = sessionHarness();
  const recorder = new MobileRecorder({ session: original.session });
  await recorder.step(oneTap, {}, context);
  const macro = recorder.stop();
  const fixture = asynchronousStateSession({ delayMs: 35 });
  try {
    const replayed = await replayMacro(fixture.session, macro, {
      ...context,
      deadline: Date.now() + 2000,
    });
    assert.equal(replayed.status, "completed");
    assert.equal(replayed.completedSteps, 1);
    assert.equal(replayed.receipts.length, 1);
    assert.equal(replayed.receipts[0].effect, "confirmed");
    assert.equal(replayed.receipts[0].verification.matched, true);
    assert.deepEqual(fixture.sampledCounts.slice(0, 2), [
      "Count: 0",
      "Count: 0",
    ]);
    assert.deepEqual(fixture.sampledCounts.slice(-2), ["Count: 1", "Count: 1"]);
    assert.equal(fixture.dispatches(), 1);
    assert.equal(fixture.driverReceipt.effect, "unknown");
  } finally {
    fixture.closeTimers();
  }
});

test("Macro replay deadline and cancellation after dispatch preserve unknown effects without another action", async () => {
  const original = sessionHarness();
  const recorder = new MobileRecorder({ session: original.session });
  await recorder.step(oneTap, {}, context);
  const macro = recorder.stop();
  const unchanged = asynchronousStateSession();
  try {
    await assert.rejects(
      replayMacro(unchanged.session, macro, {
        ...context,
        deadline: Date.now() + 60,
      }),
      (error) => error.effect === "unknown",
    );
    assert.equal(unchanged.dispatches(), 1);
  } finally {
    unchanged.closeTimers();
  }
  const controller = new AbortController();
  const cancelled = asynchronousStateSession({
    delayMs: 500,
    abortController: controller,
  });
  try {
    await assert.rejects(
      replayMacro(cancelled.session, macro, {
        ...context,
        signal: controller.signal,
      }),
      { code: "MOBILE_CANCELLED", effect: "unknown" },
    );
    assert.equal(cancelled.dispatches(), 1);
  } finally {
    cancelled.closeTimers();
  }
});

test("post-dispatch observation errors cannot report no_effect for recording or replay", async () => {
  const { MobileError } = await import("../dist/core/errors.js");
  const original = sessionHarness();
  const recorder = new MobileRecorder({ session: original.session });
  await recorder.step(oneTap, {}, context);
  const macro = recorder.stop();
  for (const mode of ["record", "replay"]) {
    const fixture = asynchronousStateSession();
    const observe = fixture.session.observe;
    fixture.session.observe = async () => {
      if (fixture.dispatches())
        throw new MobileError(
          "MOBILE_DEVICE_OFFLINE",
          "The observation connection was lost.",
        );
      return observe();
    };
    try {
      if (mode === "record") {
        const failedRecording = new MobileRecorder({
          session: fixture.session,
        });
        await assert.rejects(failedRecording.step(oneTap, {}, context), {
          code: "MOBILE_DEVICE_OFFLINE",
          effect: "unknown",
        });
        assert.equal(failedRecording.snapshot().status, "failed");
        assert.equal(
          failedRecording.snapshot().steps[0].receipt.effect,
          "unknown",
        );
      } else {
        await assert.rejects(replayMacro(fixture.session, macro, context), {
          code: "MOBILE_DEVICE_OFFLINE",
          effect: "unknown",
        });
      }
      assert.equal(fixture.dispatches(), 1);
    } finally {
      fixture.closeTimers();
    }
  }
});

test("late matching observations cannot verify recording or replay after cancellation", async () => {
  const original = sessionHarness();
  const originalRecorder = new MobileRecorder({ session: original.session });
  await originalRecorder.step(oneTap, {}, context);
  const macro = originalRecorder.stop();
  for (const mode of ["record", "replay"]) {
    const controller = new AbortController();
    const fixture = asynchronousStateSession({ delayMs: 35 });
    const matchingReadStarted = Promise.withResolvers();
    const releaseMatchingRead = Promise.withResolvers();
    const observe = fixture.session.observe;
    let changedReads = 0;
    fixture.session.observe = async (call) => {
      const value = await observe(call);
      if (value.tree[0].text === "Count: 1" && ++changedReads === 2) {
        matchingReadStarted.resolve();
        await releaseMatchingRead.promise;
      }
      return value;
    };
    const recorder = new MobileRecorder({ session: fixture.session });
    let waitTimer;
    try {
      const pending =
        mode === "record"
          ? recorder.step(oneTap, {}, { ...context, signal: controller.signal })
          : replayMacro(fixture.session, macro, {
              ...context,
              signal: controller.signal,
            });
      await Promise.race([
        matchingReadStarted.promise,
        new Promise((_, reject) => {
          waitTimer = setTimeout(
            () => reject(new Error("A delayed matching read was not reached")),
            2000,
          );
        }),
      ]);
      controller.abort();
      releaseMatchingRead.resolve();
      await assert.rejects(pending, {
        code: "MOBILE_CANCELLED",
        effect: "unknown",
      });
      assert.equal(fixture.dispatches(), 1);
      if (mode === "record") {
        assert.equal(recorder.snapshot().status, "failed");
        assert.equal(recorder.snapshot().steps[0].receipt.effect, "unknown");
        assert.equal(
          recorder.snapshot().steps[0].receipt.verification.matched,
          false,
        );
      }
    } finally {
      clearTimeout(waitTimer);
      releaseMatchingRead.resolve();
      fixture.closeTimers();
    }
  }
});

test("clearInput verifies an asynchronously cleared ordinary input without retaining its previous value", async () => {
  const editableScreen = (value) => ({
    ...observation(),
    tree: [
      {
        id: "input",
        resourceId: "edit",
        editable: true,
        focused: true,
        visible: true,
        enabled: true,
        native: { password: false },
        text: value,
        children: [],
      },
    ],
  });
  let current = editableScreen("non-sensitive test");
  let dispatches = 0;
  let timer;
  const { session } = sessionHarness();
  session.observe = async () => structuredClone(current);
  session.act = async (action) => {
    assert.equal(action.type, "clearInput");
    dispatches++;
    timer = setTimeout(() => {
      current = editableScreen("");
    }, 35);
    return { status: "completed", effect: "unknown" };
  };
  try {
    const recorder = new MobileRecorder({ session });
    const step = await recorder.step(
      { type: "clearInput" },
      {},
      { ...context, deadline: Date.now() + 2000 },
    );
    assert.equal(step.receipt.effect, "confirmed");
    assert.equal(step.receipt.verification.matched, true);
    assert.equal(step.beforeFingerprint, step.afterFingerprint);
    assert.equal(
      JSON.stringify(recorder.snapshot()).includes("non-sensitive test"),
      false,
    );
    const macro = recorder.stop();
    current = editableScreen("non-sensitive test");
    const replay = await replayMacro(session, macro, {
      ...context,
      deadline: Date.now() + 2000,
    });
    assert.equal(replay.status, "completed");
    assert.equal(replay.receipts[0].verification.matched, true);
    assert.equal(dispatches, 2);
  } finally {
    clearTimeout(timer);
  }
});

function hintInputObservation(value, { hintMetadata = true } = {}) {
  return {
    ...observation(),
    tree: [
      {
        id: "hint-input",
        resourceId: "edit",
        editable: true,
        focused: true,
        enabled: true,
        visible: true,
        native: { password: false },
        text: value === "" ? "Enter test text" : value,
        ...(hintMetadata
          ? { hintText: "Enter test text", showingHintText: value === "" }
          : {}),
        children: [],
      },
      { id: "echo", resourceId: "echo", text: `Text: ${value}`, children: [] },
    ],
  };
}

test("recording default Type appends to the effective input value and never to a displayed hint", async () => {
  for (const initial of ["", "existing "]) {
    let value = initial;
    let current = hintInputObservation(value);
    let dispatches = 0;
    let timer;
    const { session } = sessionHarness();
    session.observe = async () => structuredClone(current);
    session.act = async (action) => {
      assert.equal(action.clearFirst, undefined);
      dispatches++;
      timer = setTimeout(() => {
        value += action.text;
        current = hintInputObservation(value);
      }, 15);
      return { status: "completed", effect: "unknown" };
    };
    try {
      const recorder = new MobileRecorder({ session });
      const step = await recorder.step(
        { type: "type", text: "中文🙂" },
        { retainNonSensitiveText: true },
        { ...context, deadline: Date.now() + 2000 },
      );
      assert.equal(value, initial + "中文🙂");
      assert.equal(step.receipt.effect, "confirmed");
      assert.equal(step.receipt.verification.matched, true);
      assert.equal(dispatches, 1);
      const macro = recorder.stop();
      value = initial;
      current = hintInputObservation(value);
      const replay = await replayMacro(session, macro, {
        ...context,
        deadline: Date.now() + 2000,
      });
      assert.equal(replay.status, "completed");
      assert.equal(replay.receipts[0].verification.matched, true);
      assert.equal(value, initial + "中文🙂");
      assert.equal(dispatches, 2);
    } finally {
      clearTimeout(timer);
    }
  }
});

test("recording Clear verifies the empty effective value when its hint becomes visible again", async () => {
  let current = hintInputObservation("non-sensitive sample");
  let dispatches = 0;
  let timer;
  const { session } = sessionHarness();
  session.observe = async () => structuredClone(current);
  session.act = async (action) => {
    assert.equal(action.type, "clearInput");
    dispatches++;
    timer = setTimeout(() => {
      current = hintInputObservation("");
    }, 15);
    return { status: "completed", effect: "unknown" };
  };
  try {
    const recorder = new MobileRecorder({ session });
    const step = await recorder.step(
      { type: "clearInput" },
      {},
      { ...context, deadline: Date.now() + 2000 },
    );
    assert.equal(current.tree[0].text, "Enter test text");
    assert.equal(current.tree[0].showingHintText, true);
    assert.equal(step.receipt.effect, "confirmed");
    assert.equal(step.receipt.verification.matched, true);
    const macro = recorder.stop();
    current = hintInputObservation("non-sensitive sample");
    const replay = await replayMacro(session, macro, {
      ...context,
      deadline: Date.now() + 2000,
    });
    assert.equal(replay.status, "completed");
    assert.equal(replay.receipts[0].verification.matched, true);
    assert.equal(dispatches, 2);
    const emptyRecorder = new MobileRecorder({ session });
    await assert.rejects(
      emptyRecorder.step(
        { type: "clearInput" },
        {},
        { ...context, deadline: Date.now() + 60 },
      ),
      (error) => error.effect === "unknown",
    );
    assert.equal(emptyRecorder.snapshot().status, "failed");
    assert.equal(dispatches, 3);
  } finally {
    clearTimeout(timer);
  }
});

test("recording does not infer an empty value from hint text when Android hint metadata is absent", async () => {
  for (const initial of ["", "existing "]) {
    let current = hintInputObservation(initial, { hintMetadata: false });
    let dispatches = 0;
    const { session } = sessionHarness();
    session.observe = async () => structuredClone(current);
    session.act = async (action) => {
      dispatches++;
      current = hintInputObservation(initial + action.text, {
        hintMetadata: false,
      });
      return { status: "completed", effect: "unknown" };
    };
    const recorder = new MobileRecorder({ session });
    const pending = recorder.step(
      { type: "type", text: "sample" },
      { retainNonSensitiveText: true },
      { ...context, deadline: Date.now() + (initial === "" ? 60 : 2000) },
    );
    if (initial === "") {
      await assert.rejects(pending, (error) => error.effect === "unknown");
      assert.equal(recorder.snapshot().status, "failed");
    } else {
      const step = await pending;
      assert.equal(step.receipt.effect, "confirmed");
      assert.equal(step.receipt.verification.matched, true);
    }
    assert.equal(dispatches, 1);
  }
});
