import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";
import test from "node:test";
import { verifyNative } from "../dist/native/artifacts.js";
import { koffi, loadBindings } from "../dist/native/bindings.js";
import { NativePool } from "../dist/native/pool.js";
import createExtension from "../dist/extension/index.js";

const stateRoot = process.env.AGENT_DESKTOP_HOME;
assert(stateRoot && stateRoot.includes("nexum-desktop-test-"), "Use the isolated test-native runner");
const native = await verifyNative();
const run = (pool, command, args, session = null, options = {}) => pool.execute(
  { command, args, options }, session, Date.now() + 10_000,
);
const data = result => {
  assert.equal(result.kind, "envelope");
  assert(result.envelope.ok, JSON.stringify(result.envelope.error));
  return result.envelope.data;
};

test("production Koffi library matches all ABI symbols and layouts", () => {
  const { ffi, library } = loadBindings(native.library);
  try {
    assert.equal(Object.keys(ffi).length, 94);
    assert.equal(ffi.ad_abi_version(), 7);
    assert.equal(ffi.ad_set_helper_directory(native.directory), 0);
    assert.equal(ffi.ad_set_helper_directory(native.directory), 0);
    assert.equal(ffi.ad_set_helper_directory("."), -10);
    const handle = ffi.ad_adapter_create_with_context(null, "phase57-test");
    assert(handle);
    try {
      const out = {};
      assert.equal(ffi.ad_command_execute(handle, '{"schemaVersion":1,"command":"version"}', out), 0);
      assert.equal(out.version, 1);
      assert.equal(out.size, koffi.sizeof("AdCommandOutput"));
      assert.equal(JSON.parse(koffi.decode.string(out.json)).data.version, "1.4.0");
      ffi.ad_command_output_free(out);
      const entry = { version: 2, size: 224, process_instance: Buffer.from("42:100\0"),
        entry: { process: { pid: 42 }, identity: { role: Buffer.from("button\0") },
          geometry: { has_bounds: true, bounds: { x: 4, y: 8, width: 12, height: 16 }, bounds_space: process.platform === "linux" ? 2 : 1 } } };
      for (const [symbol, extra] of [
        ["ad_resolve_element_exact", [{}]],
        ["ad_execute_ref_action_exact_with_policy", [{}, 0, {}]],
      ]) {
        assert.equal(ffi[symbol](handle, entry, ...extra), -5, symbol + ": " + ffi.ad_last_error_message());
      }
    } finally {
      ffi.ad_adapter_destroy(handle);
    }
  } finally {
    library.unload();
  }
});

test("real CLI and hosted runtime preserve version, wait, Batch and error evidence", async t => {
  const pool = await NativePool.start({ ...native, agentId: "phase57-test" });
  t.after(() => pool.close());
  const cli = process.env.NEXUM_DESKTOP_TEST_CLI;
  const excluded = await run(pool, "sandbox", { action: "list" });
  assert.equal(excluded.envelope.ok, false);
  assert.equal(excluded.envelope.error.disposition.delivery, "not_delivered");
  assert.equal(data(await run(pool, "status")).state_root, stateRoot);
  const start = data(await run(pool, "session", { action: "start", no_trace: true }));
  const id = start.session_id;
  assert(id);
  assert.equal(start.trace, "off");
  for (const [command, args, argv] of [
    ["version", {}, ["version"]],
    ["wait", { ms: 15 }, ["wait", "15"]],
    ["batch", { commands: [{ command: "version" }] }, ["batch", '[{"command":"version"}]']],
  ]) {
    const result = await run(pool, command, args, id);
    const got = data(result);
    if (cli) {
      const standalone = JSON.parse(execFileSync(cli, ["--session", id, ...argv], { env: process.env, encoding: "utf8" }));
      if (command === "version") assert.deepEqual(got, standalone.data);
      assert.equal(result.envelope.ok, standalone.ok);
    }
  }
  const error = await run(pool, "version", { unsupported: true }, id);
  assert.equal(error.envelope.error.code, "INVALID_ARGS");
  assert.equal(error.envelope.error.disposition.delivery, "not_delivered");
  assert.equal(error.diagnostic.code, -10);
  const end = data(await run(pool, "session", { action: "end" }, id));
  assert.equal(end.session_id, id);
});

test("cancellation distinguishes queued work and real native dispatch", async t => {
  const pool = await NativePool.start({ ...native, agentId: "phase57-test" });
  t.after(() => pool.close());
  const entered = new AbortController();
  const queued = new AbortController();
  const until = Date.now() + 5000;
  const first = pool.execute({ command: "wait", args: { ms: 450 } }, null, until, entered.signal);
  const second = pool.execute({ command: "wait", args: { ms: 450 } }, null, until);
  const third = pool.execute({ command: "version" }, null, until, queued.signal);
  const firstCheck = assert.rejects(first, { delivery: "unknown" });
  const thirdCheck = assert.rejects(third, { delivery: "not_delivered" });
  queued.abort();
  await setTimeout(30);
  entered.abort();
  await Promise.all([firstCheck, second, thirdCheck]);
  assert.equal(data(await run(pool, "version")).version, "1.4.0");
});

test("Extension default Session enables the presentation cursor, preserves explicit disable, and closes", async () => {
  const controller = new AbortController();
  let resource;
  const extension = await createExtension({
    context: { agentId: "phase57-test" }, config: {}, signal: controller.signal,
    resources: { async register({ value }) {
      resource = value;
      return { signal: controller.signal, value };
    } },
  });
  try {
    const call = { signal: controller.signal, deadline: Date.now() + 5000,
      operationId: "phase57-operation", context: {}, authorize() {} };
    let status = await extension.methods.command.handle({ command: "status" }, call);
    assert.equal(data(status).state_root, stateRoot);
    const sessions = data(await extension.methods.command.handle({ command: "session", args: { action: "list" } }, call)).sessions;
    const running = sessions.filter(item => item.ended_at === null);
    assert.equal(running.length, 1);
    const initialId = running[0].session_id;
    const manifest = id => readFile(stateRoot + "/sessions/" + id + "/session.json", "utf8").then(JSON.parse);
    const initial = await manifest(initialId);
    assert.equal(initial.trace, "off");
    assert.equal(initial.cursor_overlay.enabled, true);

    data(await extension.methods.command.handle({ command: "cursor-overlay", args: { action: "disable" } }, call));
    data(await extension.methods.command.handle({ command: "status" }, call));
    assert.notEqual((await manifest(initialId)).cursor_overlay?.enabled, true);

    data(await extension.methods.command.handle({ command: "session", args: { action: "end", id: initialId } }, call));
    data(await extension.methods.command.handle({ command: "status" }, call));
    const recreated = data(await extension.methods.command.handle({ command: "session", args: { action: "list" } }, call)).sessions
      .filter(item => item.ended_at === null);
    assert.equal(recreated.length, 1);
    assert.notEqual(recreated[0].session_id, initialId);
    const replacement = await manifest(recreated[0].session_id);
    assert.equal(replacement.trace, "off");
    assert.equal(replacement.cursor_overlay.enabled, true);

    await extension.dispose();
    await resource.closed;
    assert.equal(typeof (await manifest(recreated[0].session_id)).ended_at, "number");
  } finally {
    await extension.dispose();
  }
});
