import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, readFileSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { createAndroidExtension } from "../../dist/extension/index.js";
import { compileMethodSchema } from "../../../../dist/contracts/validation.js";
import { compileEventCatalog } from "../../../../dist/extensions/events.js";
import { ExtensionRegistry } from "../../../../dist/extensions/registry.js";
import { ResourceManager } from "../../../../dist/extensions/resources.js";
import { FixtureStore } from "../../../../test/helpers/runtime-fixture.mjs";

// Run after Agent/SDK/Android builds. This exercises actual Schema compilation and
// Registry loading; the policy/resource fixture is a test peer, not Go authority
// or a substitute for the separately owned Native/Core/Goal device acceptance.
const manifest = JSON.parse(
  readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
);
const permissions = manifest.nexum.permissions;
function coldHost() {
  const signal = new AbortController().signal;
  return {
    signal,
    config: { adbPath: "/approved/adb" },
    authorize() {
      throw new Error("Cold construction must not authorize device I/O");
    },
    resources: {
      register() {
        throw new Error("Cold construction must not create external resources");
      },
    },
  };
}

test("all actual Android methods and metadata types compile with the real Core validators", async (t) => {
  const extension = createAndroidExtension(coldHost());
  try {
    assert.ok(Object.keys(extension.methods).length > 40);
    for (const [name, method] of Object.entries(extension.methods)) {
      assert.equal(method.schemaDialect, "draft7", name);
      compileMethodSchema(
        method.inputSchema,
        method.schemaDialect,
        method.schemas,
      );
    }
    const catalog = compileEventCatalog(extension.eventTypes);
    assert.equal(Object.keys(catalog.definitions).length, 19);
    const valid = {
      eventId: "cold-registry-event",
      sequence: 1,
      type: "app.entered",
      occurredAt: 1,
      data: { packageName: "com.nexum.mobile.testapp" },
    };
    assert.deepEqual(catalog.validate(valid), valid);
    assert.throws(
      () =>
        catalog.validate({
          ...valid,
          data: { packageName: "test.app", text: "unexpected text" },
        }),
      { code: "invalid_arguments" },
    );
    const poll = extension.methods["events.poll"];
    const validatePoll = compileMethodSchema(
      poll.inputSchema,
      poll.schemaDialect,
      poll.schemas,
    );
    validatePoll({ sourceId: "source-1", cursor: "opaque-1", limit: 20 });
    validatePoll({ connectionId: "connection-1", sinceSequence: 0 });
    assert.throws(
      () =>
        validatePoll({ sourceId: "source-1", connectionId: "connection-1" }),
      { code: "invalid_arguments" },
    );
    assert.throws(
      () => validatePoll({ sourceId: "source-1", sinceSequence: 0 }),
      { code: "invalid_arguments" },
    );
    const ack = extension.methods["events.ack"];
    const validateAck = compileMethodSchema(
      ack.inputSchema,
      ack.schemaDialect,
      ack.schemas,
    );
    validateAck({ sourceId: "source-1", cursor: "opaque-1" });
    assert.throws(() => validateAck({ sourceId: "source-1", sequence: 1 }), {
      code: "invalid_arguments",
    });
    assert.throws(
      () =>
        validateAck({ sourceId: "source-1", cursor: "opaque-1", sequence: 1 }),
      { code: "invalid_arguments" },
    );
    t.diagnostic(
      JSON.stringify({
        methodsCompiled: Object.keys(extension.methods).length,
        eventTypesCompiled: Object.keys(catalog.definitions).length,
        actualCoreValidators: true,
      }),
    );
  } finally {
    await extension.dispose();
  }
});

test("actual Android factory prepares, publishes and disables through Registry while remaining cold", async (t) => {
  const root = realpathSync(
    mkdtempSync(path.join(tmpdir(), "nexum-android-cold-registry-")),
  );
  const store = new FixtureStore(root, {
    agentId: "agent",
    profile: "development",
    cloudEnvironment: "test",
  });
  const resources = new ResourceManager(store, { cleanupTimeoutMs: 100 });
  const policies = [];
  const registry = new ExtensionRegistry(resources, {
    permissions: new Set(permissions),
    cleanupTimeoutMs: 100,
    authorize(policy) {
      policies.push(policy.action);
    },
    log() {},
    progress() {},
  });
  let handle;
  try {
    handle = await registry.prepare(
      {
        apiVersion: 1,
        origin: {
          type: "extension",
          owner: manifest.name,
          namespace: manifest.nexum.namespace,
          version: manifest.version,
          revision: "cold-registry-contract",
        },
        permissions,
        config: { adbPath: "/approved/adb" },
      },
      (host) => createAndroidExtension(host),
    );
    assert.ok(
      handle.methods.some((method) => method.name === "events.subscribe"),
    );
    for (const method of handle.methods)
      assert.deepEqual(method.path, method.name.split("."),
        `The published SDK path must expose nested android.${method.name}`);
    assert.equal(Object.keys(handle.eventTypes).length, 19);
    assert.equal(
      store.resources.size,
      0,
      "Factory preparation must not start an Android session or pump",
    );
    assert.equal(
      policies.includes("resource"),
      false,
      "Cold construction must perform no resource I/O",
    );
    registry.publish(handle);
    const loadedMethods = handle.methods.length;
    assert.equal((await registry.disable(handle)).status, "disabled");
    handle = undefined;
    assert.equal(store.resources.size, 0);
    t.diagnostic(
      JSON.stringify({
        loadedMethods,
        loadedEventTypes: 19,
        externalResourceRecords: store.resources.size,
        lifecycle: "prepared-published-disabled",
        scope: "cold-test-policy-peer",
      }),
    );
  } finally {
    if (handle) await registry.disable(handle).catch(() => {});
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
