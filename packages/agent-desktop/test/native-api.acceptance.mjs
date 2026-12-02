import assert from "node:assert/strict";
import test from "node:test";
import createExtension from "../dist/extension/index.js";
import { createNativeSDK } from "../dist/client/native.js";

assert(process.env.AGENT_DESKTOP_HOME?.includes("nexum-desktop-test-"), "Use the isolated test-native runner");

test("real Native facade passes through the Extension and closes its Run resource", async () => {
  const controller = new AbortController();
  const resources = [];
  const register = async ({ kind, value }) => {
    resources.push({ kind, value });
    return { signal: controller.signal, value };
  };
  const extension = await createExtension({
    context: { agentId: "phase57-native-api" }, config: {}, signal: controller.signal,
    resources: { register },
  });
  try {
    const call = { signal: controller.signal, deadline: Date.now() + 10_000,
      operationId: "native-api-operation", context: { runId: "native-api-run" },
      resources: { register }, authorize() {}, log() {} };
    const sdk = createNativeSDK(input => extension.methods.command.handle(input, call));
    const version = await sdk.commands.version();
    assert.equal(version.ok, true);
    assert.equal(version.data.version, "1.4.0");
    const status = await sdk.commands.status();
    assert.equal(status.data.state_root, process.env.AGENT_DESKTOP_HOME);
    const displays = await sdk.displays.list();
    assert(Array.isArray(displays));
    for (const display of displays) {
      assert.equal(typeof display.id, "string");
      assert.equal(typeof display.scale, "number");
    }
    const scope = resources.find(resource => resource.kind === "desktop-run");
    assert(scope);
    await scope.value.dispose();
    await scope.value.closed;
  } finally {
    await extension.dispose();
    await Promise.all(resources.map(resource => resource.value.closed));
  }
});
