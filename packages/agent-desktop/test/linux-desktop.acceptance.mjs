import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { NativePool } from "../dist/native/pool.js";
import { verifyNative } from "../dist/native/artifacts.js";

assert(process.platform === "linux" && process.env.DISPLAY && process.env.DBUS_SESSION_BUS_ADDRESS);
assert(process.env.AGENT_DESKTOP_HOME?.includes("nexum-desktop-test-"), "An isolated state directory is required.");

const child = spawn("python3", [fileURLToPath(new URL("./fixtures/linux-gtk.py", import.meta.url))], { stdio: "inherit" });
let pool;
try {
  pool = await NativePool.start({ ...await verifyNative(), agentId: "phase57-test" });
  const invoke = (command, args, session = null, options = {}) => pool.execute({ command, args, options }, session, Date.now() + 10_000);
  const value = async (...args) => {
    const output = await invoke(...args);
    assert(output.kind === "envelope" && output.envelope.ok, JSON.stringify(output));
    return output.envelope.data;
  };
  const status = await value("status");
  assert.equal(status.state_root, process.env.AGENT_DESKTOP_HOME);
  const { session_id: id } = await value("session", { action: "start", no_trace: true });
  try {
    let snapshot;
    let app;
    for (let attempt = 0; attempt < 25; attempt++) {
      const { apps } = await value("list-apps", {}, id);
      app ??= apps.find(item => item.pid === child.pid)?.name;
      if (app) {
        const response = await invoke("snapshot", { app }, id);
        if (response.kind === "envelope" && response.envelope.ok) {
          snapshot = response.envelope.data;
          break;
        }
        if (attempt === 24) assert.fail(JSON.stringify(response));
      }
      assert.equal(child.exitCode, null);
      await setTimeout(180);
    }
    assert(app && snapshot, "The GTK process was not found by its PID in the accessibility registry");
    assert(snapshot.complete, JSON.stringify(snapshot));
    assert(JSON.stringify(snapshot.tree).includes("Run fixture action"));
    const matches = await value("find", { app, role: "button", name: "Run fixture action", exact: true }, id);
    const ref = JSON.stringify(matches).match(/@[^" :]+:e\d+/)?.[0];
    assert(ref, JSON.stringify(matches));
    await value("click", { ref_id: ref }, id);
    const waited = await value("wait", { app, element: ":Fixture action verified" }, id);
    assert(waited, "The accessibility wait must see the changed label");
    const verified = await value("snapshot", { app }, id);
    assert(JSON.stringify(verified.tree).includes("Fixture action verified"));
    const screenshot = await value("screenshot", { app }, id);
    const image = Buffer.from(screenshot.data, "base64");
    assert(image.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")));
    assert(screenshot.width > 0 && screenshot.height > 0);
    await value("clipboard-set", { text: "Phase 57 fixture" }, id);
    assert.equal((await value("clipboard-get", { format: "text" }, id)).text, "Phase 57 fixture");
    await value("clipboard-clear", {}, id);
    assert.equal((await value("clipboard-get", { format: "text" }, id)).found, false);
    console.log("Linux X11/AT-SPI snapshot, find, click, wait, verify, PNG and clipboard passed");
  } finally {
    await value("session", { action: "end", id }, id);
  }
} finally {
  await pool?.close();
  if (child.exitCode === null) {
    const gone = once(child, "exit");
    child.kill();
    await gone;
  }
}
