import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout } from "node:timers/promises";

const reportFlag = process.argv.indexOf("--report");
const reportPath = reportFlag < 0 ? undefined : resolve(process.argv[reportFlag + 1]);
const overlayImageFlag = process.argv.indexOf("--overlay-image");
const overlayImagePath = overlayImageFlag < 0 ? undefined : resolve(process.argv[overlayImageFlag + 1]);
const target = process.platform + "-" + process.arch;
const headed = process.argv.includes("--headed");
const nativeOnly = process.argv.includes("--native-only");
const overlayOnly = process.argv.includes("--overlay-only");
const supported = ["darwin-arm64", "darwin-x64", "win32-arm64", "win32-x64"];
assert(supported.includes(target), "Desktop acceptance requires native macOS or Windows.");

// A fresh OS process is required because native getenv must inherit the state
// directory before the Worker and Rust library start.
if (!process.env.NEXUM_DESKTOP_ACCEPTANCE_ROOT) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "nexum-desktop-test-"));
  await mkdir(join(root, "state"), { mode: 0o700 });
  try {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), ...process.argv.slice(2)], {
      stdio: "inherit",
      env: { ...process.env, NEXUM_DESKTOP_ACCEPTANCE_ROOT: root,
        AGENT_DESKTOP_HOME: join(root, "state", "desktop") },
    });
    const [code] = await once(child, "exit");
    process.exitCode = code ?? 1;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
} else {
  await acceptance();
}

async function acceptance() {
  const root = process.env.NEXUM_DESKTOP_ACCEPTANCE_ROOT;
  assert(root.includes("nexum-desktop-test-") && await realpath(root) === root);
  assert.equal(process.env.AGENT_DESKTOP_HOME, join(root, "state", "desktop"));
  const { NativePool } = await import("../dist/native/pool.js");
  const { verifyNative } = await import("../dist/native/artifacts.js");
  const { loadBindings, lastError } = await import("../dist/native/bindings.js");
  const { readSkill } = await import("../dist/extension/skills.js");
  const { nativeArgumentSchemas } = await import("../dist/native/types.js");
  const definitions = JSON.parse(await readFile(new URL("../src/client/commands.generated.json", import.meta.url)));
  const commands = definitions.map(item => item.command).filter(name => name !== "sandbox");
  const report = { schemaVersion: 1, target, mode: headed ? "headed" : "headless", node: process.version, startedAt: new Date().toISOString(),
    upstreamCommit: "43d839c169979447d3f2773193fc99e41ee7fcde", cases: [], coverage: [] };
  let pool;
  let fixture;
  let session;
  let fixtureApp;
  let fixtureWindow;
  let clipboardSaved = false;
  let managed;
  const runResources = [];
  const lifetime = new AbortController();
  const runController = new AbortController();
  const runId = "phase57_acceptance_run";
  const call = {
    context: { runId, pwd: root }, operationId: "phase57_acceptance_operation",
    signal: runController.signal, deadline: Date.now() + 300_000,
    log() {}, authorize() {},
    resources: { async register({ value }) {
      runResources.push(value);
      return { signal: runController.signal, value };
    } },
  };
  async function managedRuntime() {
    if (managed) return managed;
    const { DesktopRuntime } = await import("../dist/extension/runtime.js");
    managed = new DesktopRuntime();
    await managed.start({ context: { agentId: "phase57-acceptance" }, signal: lifetime.signal });
    return managed;
  }
  async function managedCommand(command, args, options) {
    const runtime = await managedRuntime();
    const value = await runtime.execute({ command, args, options }, call);
    assert(value.kind === "envelope" && value.envelope.ok, JSON.stringify(value));
    return value.envelope.data;
  }
  const statePath = join(root, "fixture-state.json");
  const commandPath = join(root, "fixture-command.json");
  const cli = process.env.NEXUM_DESKTOP_TEST_CLI;

  async function invoke(command, args = {}, options = {}, sessionId = session) {
    const request = { command, args, options };
    const result = command === "skills" ? await readSkill(args)
      : await pool.execute(request, sessionId ?? null, Date.now() + 12_000);
    assert.equal(result.kind, "envelope", command + " must return an envelope");
    assert.equal(result.envelope.ok, true, command + " " + JSON.stringify(result.envelope.error));
    return result.envelope.data;
  }
  async function state() { return JSON.parse(await readFile(statePath, "utf8")); }
  async function until(predicate, message, timeout = 5000) {
    const deadline = Date.now() + timeout;
    let last;
    do {
      try { last = await predicate(); if (last) return last; } catch (error) { last = error.message; }
      await setTimeout(80);
    } while (Date.now() < deadline);
    assert.fail(message + (typeof last === "string" ? ": " + last : ""));
  }
  async function setup(action, extra = {}) {
    const id = crypto.randomUUID();
    await writeFile(commandPath, JSON.stringify({ id, action, ...extra }));
    return await until(async () => {
      const current = await state();
      if (current.lastCommandId !== id) return false;
      assert(!current.error && !current.commandError, current.error ?? current.commandError);
      return current;
    }, "Fixture setup did not acknowledge " + action);
  }
  async function record(id, command, run) {
    if (nativeOnly && !/^(native\.|system\.(version|status|permissions)|session\.|apps\.(inventory|close)|windows\.inventory|cli\.)/.test(id)) return;
    if (overlayOnly && !/^(overlay\.|system\.(version|status|permissions)|session\.|apps\.(inventory|close)|windows\.inventory|cli\.)/.test(id)) return;
    try {
      const evidence = await run();
      report.cases.push({ id, command, status: "passed", ...(evidence && typeof evidence === "object" ? { evidence } : {}) });
      console.log("PASS " + id);
    } catch (error) {
      report.cases.push({ id, command, status: error.blocked ? "blocked" : "failed", message: error.message });
      console.log((error.blocked ? "BLOCKED " : "FAIL ") + id + " " + error.message);
    }
  }
  async function recordHeaded(id, command, run) {
    await record(id, command, async () => {
      if (!headed) blocked("Requires --headed with the user desktop available for physical input or foreground changes");
      await run();
    });
  }
  function blocked(message) { const error = new Error(message); error.blocked = true; throw error; }
  function nodes(value) {
    if (!value || typeof value !== "object") return [];
    return [value, ...Object.values(value).flatMap(item => Array.isArray(item) ? item.flatMap(nodes) : nodes(item))];
  }
  async function snapshot(args = {}) {
    return await invoke("snapshot", { app: fixtureApp, window_id: fixtureWindow, include_bounds: true, ...args });
  }
  async function element(identifier, fallback) {
    const data = await snapshot();
    const node = nodes(data.tree).find(item => item.native_id?.value === identifier || item.name === fallback);
    assert(node, "Fixture accessibility element missing " + identifier);
    return node;
  }
  async function ref(identifier, fallback) {
    const node = await element(identifier, fallback);
    assert(node.ref_id, "Fixture element has no actionable snapshot reference " + identifier);
    return node.ref_id;
  }
  async function expectState(predicate, message) {
    return await until(async () => predicate(await state()), message);
  }
  async function assertRefCommand(command, identifier, fallback, args, predicate, options = {}) {
    await invoke(command, { ref_id: await ref(identifier, fallback), ...args }, options);
    await expectState(predicate, command + " did not change the native fixture state");
  }
  async function scope() { return { app: fixtureApp, window_id: fixtureWindow }; }

  try {
    const native = await verifyNative(process.env.NEXUM_DESKTOP_TEST_NATIVE_ROOT);
    // Read-only preflight. Never request or change OS permissions from a test.
    const { ffi, library } = loadBindings(native.library);
    let adapter;
    try {
      assert.equal(ffi.ad_set_helper_directory(native.directory), 0);
      adapter = ffi.ad_adapter_create_with_context(null, "phase57-acceptance");
      assert(adapter, "Native adapter could not be created");
      const code = ffi.ad_check_permissions(adapter);
      if (code !== 0) blocked("Accessibility permission unavailable: " + JSON.stringify(lastError(ffi)));
    } finally {
      if (adapter) ffi.ad_adapter_destroy(adapter);
      library.unload();
    }
    pool = await NativePool.start({ ...native, agentId: "phase57-acceptance" });
    await record("system.version", "version", async () => assert.equal((await invoke("version")).version, "1.4.0"));
    await record("system.status.profile", "status", async () => assert.equal((await invoke("status")).state_root, process.env.AGENT_DESKTOP_HOME));
    await record("system.permissions.readonly", "permissions", async () => {
      const permissions = await invoke("permissions");
      assert(permissions);
      return permissions;
    });
    await record("session.start.trace", "session", async () => {
      session = (await invoke("session", { action: "start", name: "Phase57 acceptance", no_trace: false }, {}, null)).session_id;
      assert.equal(typeof session, "string");
    });
    assert(session, "Could not start test Session");
    fixture = await startFixture(root, statePath, commandPath);
    await until(async () => (await state()).ready, "Native fixture did not start");
    const processId = (await state()).pid;
    await record("apps.inventory.fixture", "list-apps", async () => {
      const apps = (await invoke("list-apps")).apps;
      const found = apps.find(item => item.pid === processId);
      assert(found, "Native fixture PID is absent from the application inventory");
      fixtureApp = found.name;
    });
    assert(fixtureApp, "Fixture application identity could not be established");
    await record("windows.inventory.fixture", "list-windows", async () => {
      const windows = (await invoke("list-windows", { app: fixtureApp }));
      const found = windows.find(item => item.title === "Nexum Desktop Fixture");
      assert(found, "Fixture window is absent from the window inventory");
      fixtureWindow = found.id;
    });
    await record("observe.snapshot.options", "snapshot", async () => {
      const data = await snapshot({ compact: true, interactive_only: true, max_depth: 10 });
      assert(data.complete && data.ref_count > 0);
      assert(nodes(data.tree).some(item => item.name === "Run fixture action"));
      const skeleton = await snapshot({ skeleton: true, max_depth: 2 });
      assert(skeleton.tree);
    });
    await record("observe.find.identity", "find", async () => {
      const data = await invoke("find", { ...await scope(), role: "button", name: "Run fixture action", exact: true });
      assert(nodes(data).some(item => item.ref_id));
      const count = await invoke("find", { ...await scope(), name: "Run fixture action", count: true, exact: true });
      assert(JSON.stringify(count).includes("1"));
    });
    await record("observe.get.value", "get", async () => {
      const data = await invoke("get", { ref_id: await ref("fixture-text", "Fixture text"), property: "value" });
      assert(JSON.stringify(data).includes("Fixture initial text"));
    });
    await record("observe.is.enabled", "is", async () => {
      const data = await invoke("is", { ref_id: await ref("fixture-button", "Run fixture action"), property: "enabled" });
      assert(Object.values(data).includes(true), JSON.stringify(data));
    });
    await record("actions.click.headless", "click", async () => {
      const before = (await state()).clickCount;
      await assertRefCommand("click", "fixture-button", "Run fixture action", {}, value => value.clickCount > before);
    });
    for (const command of ["double-click", "triple-click"]) {
      await recordHeaded("actions." + command + ".headed", command, async () => {
        const before = (await state()).clickCount;
        await assertRefCommand(command, "fixture-button", "Run fixture action", {}, value => value.clickCount > before, { headed: true });
      });
    }
    await record("actions.focus", "focus", async () => {
      const field = await ref("fixture-text", "Fixture text");
      await invoke("focus", { ref_id: field });
      const value = await invoke("is", { ref_id: field, property: "focused" });
      assert(Object.values(value).includes(true), JSON.stringify(value));
    });
    await record("actions.type.headless", "type", async () => {
      await assertRefCommand("type", "fixture-text", "Fixture text", { text: "Typed fixture" }, value => value.text.includes("Typed fixture"));
    });
    await record("actions.type.interval", "type", async () => {
      await assertRefCommand("type", "fixture-text", "Fixture text", { text: "slow", interval_ms: 15 }, value => value.text.includes("slow"));
    });
    await record("actions.set-value", "set-value", async () => {
      await assertRefCommand("set-value", "fixture-text", "Fixture text", { value: "Set fixture" }, value => value.text === "Set fixture");
    });
    await record("actions.clear", "clear", async () => {
      await assertRefCommand("clear", "fixture-text", "Fixture text", {}, value => value.text === "");
    });
    for (const [command, expected] of [["check", true], ["uncheck", false], ["toggle", true]]) {
      await record("actions." + command, command, async () => {
        await assertRefCommand(command, "fixture-check", "Fixture checkbox", {}, value => value.checked === expected);
      });
    }
    await recordHeaded("actions.select", "select", async () => {
      await assertRefCommand("select", "fixture-choice", "Fixture choice", { value: "Beta" }, value => value.selected === "Beta", { headed: true });
    });
    for (const [command, expected] of [["expand", true], ["collapse", false]]) {
      await record("actions." + command, command, async () => {
        const tree = await snapshot();
        const row = nodes(tree.tree).find(item => item.role === "treeitem" && item.ref_id);
        assert(row, "Fixture expandable tree item is unavailable");
        await invoke(command, { ref_id: row.ref_id });
        await expectState(value => value.expanded === expected, command + " did not update native outline state");
      });
    }
    await record("actions.scroll", "scroll", async () => {
      const area = await ref("fixture-scroll", "Fixture scroll list");
      await invoke("scroll", { ref_id: area, direction: "down", amount: 3 });
      const fresh = await snapshot();
      const scrollbar = nodes(fresh.tree).find(item => item.role === "scrollbar" && Number(item.value) > 0);
      assert(scrollbar || (await state()).topIndex > 0, "No native scroll offset changed");
    });
    await record("actions.scroll-to", "scroll-to", async () => {
      await invoke("scroll-to", { ref_id: await ref("fixture-text", "Fixture text") });
      assert((await snapshot()).complete);
    });
    await recordHeaded("actions.press.targeted", "press", async () => {
      await invoke("focus", { ref_id: await ref("fixture-text", "Fixture text") });
      await invoke("press", { ...await scope(), combo: "shift+a" });
      await expectState(value => value.text.includes("A"), "Targeted key did not reach fixture field");
    });
    await recordHeaded("actions.right-click", "right-click", async () => {
      await invoke("right-click", { ref_id: await ref("fixture-text", "Fixture text") }, { headed: true });
      const data = await invoke("snapshot", { app: fixtureApp, surface: "menu" });
      assert(data.tree, "Right click did not expose a menu surface");
      await invoke("press", { app: fixtureApp, combo: "escape" }, { headed: true });
    });
    const pointer = await element("fixture-pointer", "Fixture pointer area");
    assert(pointer.bounds, "Fixture pointer bounds missing");
    const point = { x: Math.round(pointer.bounds.x + pointer.bounds.width / 2), y: Math.round(pointer.bounds.y + pointer.bounds.height / 2) };
    const xy = point.x + "," + point.y;
    await recordHeaded("pointer.move", "mouse-move", async () => {
      await invoke("mouse-move", { xy }, { headed: true });
      assert((await snapshot()).complete);
    });
    await recordHeaded("pointer.hover", "hover", async () => {
      await invoke("hover", { xy }, { headed: true });
      assert((await snapshot()).complete);
    });
    await recordHeaded("pointer.click", "mouse-click", async () => {
      await invoke("focus-window", await scope(), { headed: true });
      const before = (await state()).mouseEvents.length;
      await invoke("mouse-click", { xy, button: "left", count: 1 }, { headed: true });
      await expectState(value => value.mouseEvents.length > before, "Pointer click did not reach native fixture");
    });
    await recordHeaded("pointer.drag", "drag", async () => {
      await invoke("focus-window", await scope(), { headed: true });
      const before = (await state()).mouseEvents.length;
      await invoke("drag", { from_xy: xy, to_xy: point.x + 80 + "," + point.y, duration: 150, drop_delay: 10 }, { headed: true });
      await expectState(value => value.mouseEvents.slice(before).some(item => /drag/i.test(item.type)), "Drag did not produce native drag events");
    });
    await recordHeaded("pointer.wheel", "mouse-wheel", async () => {
      await invoke("focus-window", await scope(), { headed: true });
      const before = (await state()).mouseEvents.length;
      await invoke("mouse-wheel", { ...point, dy: -2 }, { headed: true });
      await expectState(value => value.mouseEvents.slice(before).some(item => /wheel/i.test(item.type)), "Wheel did not produce native wheel events");
    });
    await recordHeaded("held-input.key-down-up", "key-down", async () => {
      if ((await state()).shiftHeld) blocked("Shift is already physically held before the fixture test");
      await managedCommand("key-down", { combo: "shift" }, { headed: true });
      try { await expectState(value => value.shiftHeld === true, "Physical Shift did not become held"); }
      finally { await managedCommand("key-up", { combo: "shift" }, { headed: true }); }
      await expectState(value => value.shiftHeld === false, "Physical Shift stayed held");
    });
    await recordHeaded("held-input.key-up", "key-up", async () => {
      assert(report.cases.some(item => item.id === "held-input.key-down-up" && item.status === "passed"), "Key release pair did not pass");
    });
    await recordHeaded("held-input.mouse-down-up", "mouse-down", async () => {
      await invoke("focus-window", await scope(), { headed: true });
      if ((await state()).leftMouseHeld) blocked("Mouse button is already physically held before the fixture test");
      await managedCommand("mouse-down", { xy, button: "left" }, { headed: true });
      try { await expectState(value => value.leftMouseHeld === true, "Physical left mouse button did not become held"); }
      finally { await managedCommand("mouse-up", { xy, button: "left" }, { headed: true }); }
      await expectState(value => value.leftMouseHeld === false, "Physical left mouse button stayed held");
    });
    await recordHeaded("held-input.mouse-up", "mouse-up", async () => {
      assert(report.cases.some(item => item.id === "held-input.mouse-down-up" && item.status === "passed"), "Mouse release pair did not pass");
    });
    await recordHeaded("held-input.run-dispose", "key-up", async () => {
      await managedCommand("key-down", { combo: "shift" }, { headed: true });
      try { await expectState(value => value.shiftHeld === true, "Shift was not held before cleanup"); }
      finally { for (const resource of runResources.splice(0)) { await resource.dispose(); await resource.closed; } }
      await expectState(value => value.shiftHeld === false, "Run cleanup did not release Shift");
    });
    await recordHeaded("windows.focus", "focus-window", async () => {
      await invoke("focus-window", await scope(), { headed: true });
      assert((await snapshot()).complete);
    });
    await record("windows.resize", "resize-window", async () => {
      const before = await state();
      await invoke("resize-window", { ...await scope(), width: before.width + 30, height: before.height + 20 });
      await expectState(value => Math.abs(value.width - before.width) > 10, "Native window size did not change");
    });
    await record("windows.move", "move-window", async () => {
      const before = await state();
      await invoke("move-window", { ...await scope(), x: before.x + 20, y: 200 });
      await expectState(value => Math.abs(value.x - before.x) > 5, "Native window position did not change");
    });
    await recordHeaded("windows.minimize", "minimize", async () => {
      await invoke("minimize", await scope(), { headed: true });
      await expectState(value => value.windowState === "minimized", "Native window was not minimized");
    });
    await recordHeaded("windows.restore", "restore", async () => {
      await invoke("restore", await scope(), { headed: true });
      await expectState(value => value.windowState !== "minimized", "Native window stayed minimized");
    });
    await recordHeaded("windows.maximize", "maximize", async () => {
      const before = await state();
      await invoke("maximize", await scope(), { headed: true });
      await expectState(value => value.windowState === "maximized" || value.width > before.width, "Native window did not maximize");
      await invoke("restore", await scope(), { headed: true });
    });
    await record("system.displays", "list-displays", async () => assert((await invoke("list-displays")).length > 0));
    await record("system.surfaces", "list-surfaces", async () => {
      const data = await invoke("list-surfaces", { app: fixtureApp });
      assert(data && typeof data === "object");
    });
    await record("system.open-surface", "open-system-surface", async () => {
      blocked("Requires an isolated shell desktop and restoration oracle for " + process.platform + " system surfaces");
    });
    await record("observe.screenshot.pixels", "screenshot", async () => {
      const image = await invoke("screenshot", await scope());
      const png = Buffer.from(image.data, "base64");
      assert(png.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")));
      assert(image.width > 0 && image.height > 0 && png.length > 1000);
      assert.equal(png.readUInt32BE(16), image.width);
      assert.equal(png.readUInt32BE(20), image.height);
    });
    await recordHeaded("clipboard.backup", "clipboard-set", async () => {
      const value = await setup("clipboardBackup");
      assert(value.clipboardSaved || value.clipboardBackupComplete, "Could not preserve every native clipboard format");
      clipboardSaved = true;
    });
    for (const command of ["clipboard-set", "clipboard-get", "clipboard-clear"]) {
      await recordHeaded("clipboard.text." + command, command, async () => {
        if (!clipboardSaved) blocked("Clipboard mutation blocked because a complete backup is unavailable");
        if (command === "clipboard-set") await invoke(command, { text: "Nexum Phase57 fixture" }, { headed: true });
        if (command === "clipboard-get") assert.equal((await invoke(command, { format: "text" })).text, "Nexum Phase57 fixture");
        if (command === "clipboard-clear") {
          await invoke(command, {}, { headed: true });
          assert.equal((await invoke("clipboard-get", { format: "text" })).found, false);
        }
      });
    }
    await record("wait.fixture-text", "wait", async () => {
      await invoke("wait", { app: fixtureApp, text: "Fixture action verified", timeout: 1000 });
      const start = Date.now(); await invoke("wait", { ms: 30 }); assert(Date.now() - start >= 20);
    });
    await record("batch.sequential", "batch", async () => {
      const data = await invoke("batch", { commands: [{ command: "version" }, { command: "status" }], stop_on_error: true });
      assert.equal(data.results.length, 2);
      assert(data.results.every(item => item.ok));
    });
    await record("trace.show", "trace", async () => {
      const data = await invoke("trace", { action: "show", limit: 10 });
      assert(data && typeof data === "object");
    });
    await record("trace.export", "trace", async () => {
      const output = join(root, "trace.html");
      await invoke("trace", { action: "export", out: output });
      assert((await readFile(output, "utf8")).includes("html"));
    });
    await record("overlay.fixture-action", "cursor-overlay", async () => {
      const helpers = () => process.platform === "darwin" ? execFileSync("ps", ["-axo", "pid=,ppid=,comm="], { encoding: "utf8" })
        .split("\n").flatMap(line => {
          const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
          return match && Number(match[2]) === process.pid && match[3].endsWith("agent-desktop-macos-helper") ? [Number(match[1])] : [];
        }) : [];
      const originalHelpers = new Set(helpers());
      let overlayHelpers = [];
      let capturePool;
      let capturedImage;
      let baselineImage;
      const overlaySession = (await invoke("session", { action: "start", cursor: true, no_trace: true }, {}, null)).session_id;
      try {
        await invoke("cursor-overlay", { action: "enable", label: "Phase57 test", no_ripple: true, accent: "#01FEA7", fill: "#01FEA7", rim: "#D20BFA", dwell_ms: 300, travel_ms: "100,100" }, {}, overlaySession);
        const fresh = await invoke("snapshot", { app: fixtureApp, include_bounds: true }, {}, overlaySession);
        const button = nodes(fresh.tree).find(item => item.name === "Run fixture action");
        assert(button?.ref_id);
        capturePool = await NativePool.start({ ...native, agentId: "phase57-overlay-capture" });
        const capture = () => capturePool.executeNative({ method: "screenshot", args: { target: { kind: 0, screen_index: 0 } } },
          overlaySession, "phase57_overlay_capture", Date.now() + 10_000);
        // Agent-scoped enable saves the profile. Warm the Helper before the
        // timed observation so process startup cannot consume the dwell window.
        await invoke("click", { ref_id: button.ref_id }, {}, overlaySession);
        await setTimeout(7000);
        baselineImage = await capture();
        const before = await state();
        const actionStarted = Date.now();
        const clicking = invoke("click", { ref_id: button.ref_id }, {}, overlaySession);
        // Capture during the configured dwell, before upstream's rest animation
        // fades the presentation cursor after the action.
        await setTimeout(150);
        const captureStarted = Date.now();
        capturedImage = await capture();
        if (overlayImagePath && capturedImage.kind === "envelope" && capturedImage.envelope.ok) {
          await writeFile(overlayImagePath, capturedImage.envelope.data.value.data, { mode: 0o600 });
        }
        const captureFinished = Date.now();
        await clicking;
        report.overlayTiming = { captureStartedMs: captureStarted - actionStarted,
          captureFinishedMs: captureFinished - actionStarted, actionFinishedMs: Date.now() - actionStarted };
        await expectState(value => value.clickCount > before.clickCount, "Overlay headless click did not reach fixture");
        overlayHelpers = helpers().filter(pid => !originalHelpers.has(pid));
        const after = await state();
        await record("overlay.headless-no-interference", "cursor-overlay", async () => {
          if (after.frontmostPid !== before.frontmostPid || JSON.stringify(after.physicalPointer) !== JSON.stringify(before.physicalPointer)) {
            blocked("Foreground or physical pointer changed during observation; concurrent user input prevents attributing the change to this action");
          }
          assert.equal(after.frontmostPid, before.frontmostPid);
          assert.deepEqual(after.physicalPointer, before.physicalPointer);
        });
        await record("overlay.fixture-screenshot", "screenshot", async () => {
          const image = await invoke("screenshot", { app: fixtureApp }, {}, overlaySession);
          assert(image.width > 0 && image.height > 0, "Overlay fixture screenshot is empty");
        });
        await record("overlay.native-display-png", "screenshot", async () => {
          const image = capturedImage;
          assert(image.kind === "envelope" && image.envelope.ok, JSON.stringify(image.envelope.error));
          const png = image.envelope.data.value;
          assert(png.data instanceof Uint8Array && png.width > 0 && png.height > 0);
          await record("overlay.rendered-pixels", "cursor-overlay", async () => {
            if (process.platform !== "darwin") blocked("Windows pixel oracle requires native fixture implementation");
            const listed = await pool.executeNative({ method: "listDisplays", args: {} }, overlaySession,
              "phase57_overlay_capture", Date.now() + 10_000);
            assert(listed.kind === "envelope" && listed.envelope.ok);
            const display = listed.envelope.data.value[0];
            assert(display?.bounds && button.bounds);
            const scaleX = png.width / display.bounds.width;
            const scaleY = png.height / display.bounds.height;
            const imagePath = join(root, "overlay-display.png");
            await writeFile(imagePath, png.data, { mode: 0o600 });
            try {
              const center = { x: button.bounds.x + button.bounds.width / 2, y: button.bounds.y + button.bounds.height / 2 };
              const region = { x: Math.round((center.x - display.bounds.x - 60) * scaleX),
                y: Math.round((center.y - display.bounds.y - 60) * scaleY),
                width: Math.round(160 * scaleX), height: Math.round(160 * scaleY) };
              assert(baselineImage?.kind === "envelope" && baselineImage.envelope.ok);
              const baselinePath = join(root, "overlay-baseline.png");
              await writeFile(baselinePath, baselineImage.envelope.data.value.data, { mode: 0o600 });
              let baseline;
              try { baseline = await setup("inspectImage", { path: baselinePath, rgb: [1, 254, 167], tolerance: 20, region }); }
              finally { await rm(baselinePath, { force: true }); }
              const evidence = await setup("inspectImage", { path: imagePath, rgb: [1, 254, 167], tolerance: 20, region });
              report.overlayPixelEvidence = { region, displayBounds: display.bounds, targetBounds: button.bounds,
                baseline: baseline.imageEvidence, captured: evidence.imageEvidence };
              if (evidence.imageEvidence.matchingPixels < 3) {
                const full = await setup("inspectImage", { path: imagePath, rgb: [1, 254, 167], tolerance: 20, step: 8,
                  region: { x: 0, y: 0, width: png.width, height: png.height } });
                const mirrored = await setup("inspectImage", { path: imagePath, rgb: [1, 254, 167], tolerance: 20,
                  region: { ...region, y: png.height - region.y - region.height } });
                report.overlayPixelEvidence.fullCaptured = full.imageEvidence;
                report.overlayPixelEvidence.mirroredCaptured = mirrored.imageEvidence;
              }
              assert(evidence.imageEvidence.matchingPixels >= baseline.imageEvidence.matchingPixels + 3,
                "Virtual cursor pixels during=" + evidence.imageEvidence.matchingPixels + ", baseline=" + baseline.imageEvidence.matchingPixels
                  + ", region=" + JSON.stringify(region) + ", display=" + JSON.stringify(display.bounds));
              return { baselinePixels: baseline.imageEvidence.matchingPixels, renderedPixels: evidence.imageEvidence.matchingPixels, region };
            } finally { await rm(imagePath, { force: true }); }
          });
        });
      } finally {
        await capturePool?.close();
        await invoke("cursor-overlay", { action: "disable" }, {}, overlaySession);
        await invoke("session", { action: "end", id: overlaySession }, {}, overlaySession);
        await record("overlay.helper-launch-exit", "cursor-overlay", async () => {
          if (process.platform !== "darwin") blocked("Windows Helper process observation is pending native execution");
          assert(overlayHelpers.length > 0, "No actual overlay Helper was observed after the desktop action");
          await until(() => overlayHelpers.every(pid => !helpers().includes(pid)), "Overlay Helper did not exit after disable/session end");
        });
      }
    });
    for (const command of ["list-notifications", "dismiss-notification", "dismiss-all-notifications", "notification-action"]) {
      await record("notifications." + command, command, async () => {
        blocked("Requires fixture-owned OS notification with a verified action and dismissal oracle");
      });
    }
    await record("skills.list-get-path", "skills", async () => {
      assert((await invoke("skills", { action: "list" })).skills.length > 0);
      assert((await invoke("skills", { action: "get", name: "desktop" })).content.length > 0);
      assert.equal((await invoke("skills", { action: "path" })).location, "package");
    });
    await recordHeaded("apps.launch-existing", "launch", async () => {
      if (!fixture.launchIdentity) blocked("Windows fixture launch requires a distinct app executable identity");
      const data = await invoke("launch", { app: fixture.launchIdentity, activate: true }, { headed: true });
      assert(data && typeof data === "object");
      assert((await snapshot()).complete);
    });
    await record("session.list", "session", async () => {
      assert((await invoke("session", { action: "list" })).sessions.some(item => item.session_id === session));
    });
    await record("cancellation.queued-and-dispatched", "wait", async () => {
      const entered = new AbortController();
      const queued = new AbortController();
      const until = Date.now() + 5000;
      const one = pool.execute({ command: "wait", args: { ms: 250 } }, session, until, entered.signal);
      const two = pool.execute({ command: "wait", args: { ms: 250 } }, session, until);
      const three = pool.execute({ command: "version" }, session, until, queued.signal);
      const checks = [assert.rejects(one, { delivery: "unknown" }), assert.rejects(three, { delivery: "not_delivered" })];
      queued.abort(); await setTimeout(20); entered.abort();
      await Promise.all([...checks, two]);
      assert.equal((await invoke("version")).version, "1.4.0");
    });
    await record("native.fixture-lifecycle", "native", async () => {
      const { createNativeSDK } = await import("../dist/client/native.js");
      const runtime = await managedRuntime();
      const nativeCall = { ...call, context: { ...call.context, runId: "phase57_native_run" } };
      const sdk = createNativeSDK(input => runtime.execute(input, nativeCall));
      await sdk.adapter.checkPermissions();
      assert(JSON.stringify(await sdk.commands.version()).includes("1.4.0"));
      assert(JSON.stringify(await sdk.commands.status()).includes(process.env.AGENT_DESKTOP_HOME));
      const apps = await sdk.apps.list();
      assert(apps.some(item => item.pid === processId));
      const windows = await sdk.windows.list({ appFilter: fixtureApp });
      const window = windows.find(item => item.window.title === "Nexum Desktop Fixture");
      assert(window, "Native exact fixture window is missing");
      if (headed) await sdk.windows.focus({ window });
      const query = { control: { selection: { kind: 0 }, timeout_ms: 1000 },
        filter: { identity: { role: "button", name: "Run fixture action" }, exact: true } };
      const handle = await sdk.observation.findExact({ window, query });
      assert((await sdk.observation.get({ handle, property: "bounds" })).includes("width"));
      assert.equal(await sdk.observation.isExact({ window, query, property: "enabled" }), true);
      const before = (await state()).clickCount;
      await sdk.actions.executeAction({ handle, action: { kind: 0 } });
      await expectState(value => value.clickCount > before, "Native action did not change fixture count");
      await sdk.actions.executeActionWithPolicy({ handle, action: { kind: 0 }, policy: 0 });
      await expectState(value => value.clickCount > before + 1, "Native policy action did not change fixture count");
      await sdk.actions.freeHandle(handle);
      assert.throws(() => sdk.observation.get({ handle, property: "bounds" }), /closed|another/);
      for (const method of ["checkPermissions", "version", "status", "listApps", "listWindowsExact", "findExact", "get", "isExact", "executeAction", "executeActionWithPolicy", "freeHandle"]) {
        report.cases.push({ id: "native." + method, command: "native", status: "passed" });
      }
      const nativeSnapshot = await sdk.commands.snapshot({ app: fixtureApp, maxDepth: 10 });
      assert(nativeSnapshot.ok && nativeSnapshot.data.tree);
      report.cases.push({ id: "native.snapshot", command: "native", status: "passed" });
      const button = nodes(nativeSnapshot.data.tree).find(item => item.name === "Run fixture action");
      assert(button?.ref_id);
      await sdk.commands.executeByRef({ ref: button.ref_id, action: { kind: 0 }, policy: 0 });
      report.cases.push({ id: "native.executeByRef", command: "native", status: "passed" });
      await sdk.commands.executeByRefTimeout({ ref: button.ref_id, action: { kind: 0 }, policy: 0, timeoutMs: 1000 });
      report.cases.push({ id: "native.executeByRefTimeout", command: "native", status: "passed" });
      assert((await sdk.observation.getTreeExact({ window, options: { max_depth: 10, include_bounds: true } })).length > 0);
      report.cases.push({ id: "native.getTreeExact", command: "native", status: "passed" });
      await record("native.listDisplays", "native", async () => assert((await sdk.displays.list()).length > 0));
      await record("native.listSurfacesExact", "native", async () => assert(Array.isArray(await sdk.surfaces.list({ pid: processId }))));
      await record("native.wait", "native", async () => {
        await sdk.commands.wait({ args: { mode: { pause: { present: true, value: 20 } } } });
      });
      await record("native.screenshot-window", "native", async () => {
        const image = await sdk.screenshots.window({ window });
        assert(image.data instanceof Uint8Array && image.width > 0 && image.height > 0);
        assert(Buffer.from(image.data).subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")));
      });
      await record("native.screenshot-display", "native", async () => {
        const displays = await sdk.screenshots.capture({ target: { kind: 0, screen_index: 0 } });
        assert(displays.data instanceof Uint8Array && displays.width > 0);
      });
      if (headed) {
        if (!clipboardSaved) {
          const saved = await setup("clipboardBackup");
          assert(saved.clipboardSaved || saved.clipboardBackupComplete); clipboardSaved = true;
        }
        await sdk.clipboard.set({ text: "Nexum native fixture" });
        assert.equal(await sdk.clipboard.get(), "Nexum native fixture");
        await sdk.clipboard.clear();
      }
      const geometry = await state();
      await sdk.windows.operation({ window, operation: { kind: 0, width: geometry.width + 10, height: geometry.height } });
      await expectState(value => value.width > geometry.width, "Native window resize did not change geometry");
      await sdk.windows.operation({ window, operation: { kind: 1, x: geometry.x + 10, y: 200 } });
      await expectState(value => value.x > geometry.x, "Native window move did not change geometry");
      report.cases.push({ id: "native.windowOpExact.resize-move", command: "native", status: "passed" });
      if (headed) {
      await sdk.pointer.mouseEvent({ headed: true, event: { kind: 0, point } });
      await sdk.pointer.mouseEvent({ headed: true, event: { kind: 3, point, button: 0, click_count: 1 } });
      await sdk.pointer.mouseEventWithModifiers({ headed: true, event: { kind: 3, point, button: 0, click_count: 1 }, modifiers: [] });
      await sdk.pointer.wheel({ headed: true, point, deltaX: 0, deltaY: -1 });
      await sdk.pointer.drag({ headed: true, params: { from: point, to: { x: point.x + 20, y: point.y }, duration_ms: 100, drop_delay_ms: 10 } });
      }
      // Advanced notification and trace paths have separate explicit prerequisites.
      await record("native.notification-inventory", "native", async () => {
        try { assert(Array.isArray(await sdk.notifications.list({ filter: { app: fixtureApp } }))); }
        catch (error) {
          if (process.platform !== "darwin" || error.message !== "Notification Center is closed and observation cannot open it in headless mode") throw error;
          report.cases.push({ id: "native.notification-headless-refusal", command: "native", status: "passed" });
          blocked("Upstream requires Notification Center to be already open for headless observation; positive notification inventory remains pending");
        }
      });
      if (headed) await sdk.apps.launch({ id: fixtureApp, timeoutMs: 3000 });
    });
    if (clipboardSaved) { await setup("clipboardRestore"); clipboardSaved = false; }
    await record("apps.close-fixture", "close-app", async () => {
      await invoke("close-app", { app: fixtureApp });
      await until(async () => !(await invoke("list-apps", { app: fixtureApp })).apps.some(item => item.pid === processId), "Fixture process did not close");
    });
    await record("session.end", "session", async () => {
      await invoke("session", { action: "end", id: session }); session = undefined;
    });
    await record("session.gc", "session", async () => assert(await invoke("session", { action: "gc", ended: true, older_than: 0 }, {}, null)));
    await record("cli.parity.version", "version", async () => {
      if (!cli) blocked("NEXUM_DESKTOP_TEST_CLI must identify the matching built CLI for parity verification");
      const upstream = JSON.parse(execFileSync(cli, ["version"], { encoding: "utf8", env: process.env }));
      assert.deepEqual(await invoke("version"), upstream.data);
    });
  } catch (error) {
    report.cases.push({ id: "prerequisite", command: null, status: error.blocked ? "blocked" : "failed", message: error.message });
  } finally {
    if (clipboardSaved) await setup("clipboardRestore").catch(error => {
      report.cases.push({ id: "cleanup.clipboard", status: "failed", message: error.message });
    });
    if (session && pool) await invoke("session", { action: "end", id: session }).catch(error => {
      report.cases.push({ id: "cleanup.session", status: "failed", message: error.message });
    });
    for (const resource of runResources.splice(0)) await resource.dispose().catch(() => {});
    await managed?.dispose().catch(error => report.cases.push({ id: "cleanup.managed", status: "failed", message: error.message }));
    await pool?.close().catch(error => report.cases.push({ id: "cleanup.pool", status: "failed", message: error.message }));
    if (fixture?.child.exitCode === null) {
      const exited = once(fixture.child, "exit");
      await writeFile(commandPath, JSON.stringify({ id: crypto.randomUUID(), action: "close" })).catch(() => {});
      const stopped = await Promise.race([exited.then(() => true), setTimeout(3000, false)]);
      if (!stopped) { fixture.child.kill(); await Promise.race([exited, setTimeout(3000)]); }
    }
    for (const command of commands) {
      const cases = report.cases.filter(item => item.command === command);
      const status = !cases.length ? "not_run" : cases.some(item => item.status === "failed") ? "failed"
        : cases.some(item => item.status === "blocked") ? "blocked" : "passed";
      report.coverage.push({ command, status, cases: cases.map(item => item.id) });
    }
    const nativeAliases = { screenshotWindowExact: "native.screenshot-window", screenshot: "native.screenshot-display",
      listNotifications: "native.notification-inventory", windowOpExact: "native.windowOpExact.resize-move" };
    report.nativeCoverage = Object.keys(nativeArgumentSchemas).map(method => {
      const id = nativeAliases[method] ?? "native." + method;
      const test = report.cases.find(item => item.id === id);
      return { method, status: test?.status ?? "not_run", cases: test ? [id] : [] };
    });
    report.finishedAt = new Date().toISOString();
    report.passed = report.coverage.every(item => item.status === "passed") && report.cases.every(item => item.status === "passed");
    if (reportPath) { await mkdir(dirname(reportPath), { recursive: true }); await writeFile(reportPath, JSON.stringify(report, null, 2) + "\n"); }
    const totals = Object.fromEntries(["passed", "failed", "blocked", "not_run"].map(status => [status, report.coverage.filter(item => item.status === status).length]));
    const caseCounts = Object.fromEntries(["passed", "failed", "blocked"].map(status => [status, report.cases.filter(item => item.status === status).length]));
    console.log(JSON.stringify({ target, commands: { total: commands.length, ...totals }, cases: caseCounts, report: reportPath ?? null }));
    if (!report.passed) process.exitCode = 1;
  }
}

async function startFixture(root, statePath, commandPath) {
  const fixtures = fileURLToPath(new URL("./fixtures/", import.meta.url));
  if (process.platform === "darwin") {
    const bundle = join(root, "NexumDesktopFixture.app");
    const contents = join(bundle, "Contents");
    const executable = join(contents, "MacOS", "NexumDesktopFixture");
    await mkdir(dirname(executable), { recursive: true });
    await writeFile(join(contents, "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>CFBundleExecutable</key><string>NexumDesktopFixture</string>
<key>CFBundleIdentifier</key><string>com.nexum.desktop.fixture</string>
<key>CFBundleName</key><string>NexumDesktopFixture</string>
<key>CFBundlePackageType</key><string>APPL</string></dict></plist>`);
    execFileSync("swiftc", [join(fixtures, "macos-desktop.swift"), "-o", executable], { stdio: "inherit" });
    const child = spawn(executable, [statePath, commandPath, ...(headed ? ["--headed"] : [])], { stdio: ["ignore", "ignore", "inherit"] });
    return { child, launchIdentity: "NexumDesktopFixture" };
  }
  const child = spawn("powershell.exe", ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File",
    join(fixtures, "windows-desktop.ps1"), "-StatePath", statePath, "-CommandPath", commandPath, ...(headed ? ["-Headed"] : [])], { stdio: ["ignore", "ignore", "inherit"] });
  // The existing process is targeted by its registered executable identity.
  return { child, launchIdentity: null };
}
