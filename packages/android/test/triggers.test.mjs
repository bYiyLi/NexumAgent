import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
  access,
  chmod,
  lstat,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import {
  AndroidTriggerStore,
  triggerCatalog,
  triggerLimits,
  triggerSourceKey,
} from "../dist/triggers/index.js";

const source = (value) =>
  `esrc_${createHash("sha256").update(value).digest("hex")}`;
const inputSourceId = source("upstream-a");
const outputSourceId = source("output-a");
function event(sequence, data = {}) {
  return {
    eventId: `event-${sequence}`,
    sequence,
    type: "app.entered",
    occurredAt: 1000 + sequence,
    data: { packageName: "com.example.app", ...data },
  };
}
function definition(input = {}) {
  return {
    name: "Own App entered",
    source: "device.event",
    promptTemplate: "读取已授权的 App 状态后再决定后续操作。",
    config: { eventType: "app.entered", appId: "com.example.app" },
    ...input,
  };
}
async function fixture(t) {
  const directory = await realpath(
    await mkdtemp(path.join(tmpdir(), "nexum-trigger-test-")),
  );
  const store = new AndroidTriggerStore({
    dataDirectory: directory,
    deviceId: "adb:controlled-test",
  });
  const contexts = [];
  const context = {
    authorize(target) {
      contexts.push(target);
    },
  };
  t.after(async () => {
    store.dispose();
    await rm(directory, { recursive: true, force: true });
  });
  return { directory, store, context, contexts };
}
async function enabled(f, options = {}) {
  const saved = await f.store.saveRule(definition(options), f.context);
  const rule = await f.store.setRuleEnabled(saved.id, true, f.context);
  await f.store.activate(
    {
      ruleId: rule.id,
      revision: rule.revision,
      sourceId: outputSourceId,
      inputSourceId,
      afterSequence: 0,
      acceptedThroughSequence: 0,
    },
    f.context,
  );
  return rule;
}
async function settle(store, sourceId, pending, context) {
  await store.accepted(
    sourceId,
    {
      sequence: pending.sequence,
      eventId: pending.eventId,
      status: "accepted",
      acceptedThroughSequence: pending.sequence,
    },
    context,
  );
}

test("trigger construction and empty reads create no database or directory", async (t) => {
  const f = await fixture(t);
  assert.equal(f.store.catalog(), triggerCatalog);
  await assert.rejects(access(path.join(f.directory, "triggers")), {
    code: "ENOENT",
  });
  assert.deepEqual(await f.store.listRules(f.context), []);
  assert.equal(
    (await f.store.status(f.context)).runtimeState,
    "explicit_activation_required",
  );
  await assert.rejects(access(path.join(f.directory, "triggers")), {
    code: "ENOENT",
  });
  assert.ok(f.contexts.every((target) => target.access !== "write"));
  const targets = f.store.backgroundTargets();
  assert.equal(targets.length, 8);
  assert.deepEqual(
    targets.find(
      (target) => target.type === "path" && target.value === f.directory,
    ),
    { type: "path", value: f.directory, access: "metadata" },
  );
  assert.ok(
    targets.every(
      (target) =>
        target.type !== "path" || target.value.startsWith(f.directory),
    ),
  );
});

test("trigger validation has finite metadata filters and rejects unimplemented time sources", async (t) => {
  const f = await fixture(t);
  for (const input of [
    definition({ source: "time.once", config: { at: Date.now() + 60_000 } }),
    definition({ config: { eventType: "arbitrary.event" } }),
    definition({
      config: { eventType: "power.connected", appId: "com.example.app" },
    }),
    definition({ config: { eventType: "app.entered", pattern: ".*" } }),
    definition({ promptTemplate: "password=must-not-persist" }),
    definition({ id: "../escape" }),
  ])
    await assert.rejects(f.store.saveRule(input, f.context));
  assert.deepEqual(await f.store.listRules(f.context), []);
});

test("new rules default disabled and current explicit activation is separate", async (t) => {
  const f = await fixture(t);
  const rule = await f.store.saveRule(definition(), f.context);
  assert.equal(rule.enabled, false);
  assert.equal(rule.revision, 1);
  await assert.rejects(
    f.store.activate(
      {
        ruleId: rule.id,
        revision: 1,
        sourceId: outputSourceId,
        inputSourceId,
        afterSequence: 0,
        acceptedThroughSequence: 0,
      },
      f.context,
    ),
    { code: "MOBILE_TRIGGER_REVISION_MISMATCH" },
  );
  await f.store.setRuleEnabled(rule.id, true, f.context);
  const fresh = new AndroidTriggerStore({
    dataDirectory: f.directory,
    deviceId: "adb:controlled-test",
  });
  t.after(() => fresh.dispose());
  assert.equal((await fresh.status(f.context)).enabledRuleCount, 1);
  assert.equal((await fresh.status(f.context)).activeCount, 0);
  await assert.rejects(fresh.pending(outputSourceId, f.context), {
    code: "MOBILE_TRIGGER_SOURCE_INACTIVE",
  });
});

test("trigger derivation retains no device body or prompt and survives process-style reopen", async (t) => {
  const f = await fixture(t),
    rule = await enabled(f);
  const marker = "fake-device-body-must-never-be-stored";
  assert.deepEqual(
    await f.store.observe(
      outputSourceId,
      event(1, { body: marker }),
      f.context,
    ),
    { duplicate: false, matched: 1, throughSequence: 1 },
  );
  const first = (await f.store.pending(outputSourceId, f.context))[0];
  assert.deepEqual(Object.keys(first.data).sort(), [
    "inputEventId",
    "inputSequence",
    "inputType",
    "revision",
    "ruleId",
    "runId",
  ]);
  assert.equal(first.data.ruleId, rule.id);
  assert.equal(first.sequence, 1);
  assert.deepEqual(await f.store.inputCheckpoint(outputSourceId, f.context), {
    throughSequence: 1,
    lostCount: 0,
  });
  assert.deepEqual(await f.store.outputCheckpoint(outputSourceId, f.context), {
    producedThroughSequence: 1,
    acceptedThroughSequence: 0,
  });
  assert.equal(JSON.stringify(first).includes(marker), false);
  assert.equal(
    (
      await readFile(path.join(f.directory, "triggers", "state.sqlite"))
    ).includes(Buffer.from(marker)),
    false,
  );
  f.store.dispose();
  const reopened = new AndroidTriggerStore({
    dataDirectory: f.directory,
    deviceId: "adb:controlled-test",
  });
  t.after(() => reopened.dispose());
  await assert.rejects(reopened.pending(outputSourceId, f.context), {
    code: "MOBILE_TRIGGER_SOURCE_INACTIVE",
  });
  await reopened.activate(
    {
      ruleId: rule.id,
      revision: 1,
      sourceId: outputSourceId,
      inputSourceId,
      afterSequence: 0,
      acceptedThroughSequence: 0,
    },
    f.context,
  );
  assert.deepEqual(await reopened.pending(outputSourceId, f.context), [first]);
  assert.equal(
    (await reopened.observe(outputSourceId, event(1), f.context)).duplicate,
    true,
  );
  await settle(reopened, outputSourceId, first, f.context);
  assert.deepEqual(await reopened.pending(outputSourceId, f.context), []);
  assert.equal((await reopened.listRuns({}, f.context))[0].status, "accepted");
  assert.deepEqual(await reopened.outputCheckpoint(outputSourceId, f.context), {
    producedThroughSequence: 1,
    acceptedThroughSequence: 1,
  });
});

test("a Core accepted checkpoint recovers a lost local settlement without rewriting identity", async (t) => {
  const f = await fixture(t),
    rule = await enabled(f);
  await f.store.observe(outputSourceId, event(1), f.context);
  const previous = (await f.store.pending(outputSourceId, f.context))[0];
  f.store.dispose();
  const reopened = new AndroidTriggerStore({
    dataDirectory: f.directory,
    deviceId: "adb:controlled-test",
  });
  t.after(() => reopened.dispose());
  await reopened.activate(
    {
      ruleId: rule.id,
      revision: 1,
      sourceId: outputSourceId,
      inputSourceId,
      afterSequence: 1,
      acceptedThroughSequence: 1,
    },
    f.context,
  );
  assert.deepEqual(await reopened.pending(outputSourceId, f.context), []);
  assert.equal(
    (await reopened.listRuns({}, f.context))[0].id,
    previous.eventId,
  );
  await reopened.observe(outputSourceId, event(2), f.context);
  assert.equal(
    (await reopened.pending(outputSourceId, f.context))[0].sequence,
    2,
  );
  await assert.rejects(
    reopened.accepted(
      outputSourceId,
      {
        sequence: 2,
        eventId: "wrong-event",
        status: "accepted",
        acceptedThroughSequence: 2,
      },
      f.context,
    ),
    { code: "MOBILE_TRIGGER_RECEIPT_INVALID" },
  );
});

test("new Creator source identities never inherit another source pending or sequence", async (t) => {
  const f = await fixture(t),
    rule = await enabled(f);
  await f.store.observe(outputSourceId, event(1), f.context);
  const a = (await f.store.pending(outputSourceId, f.context))[0];
  await f.store.deactivate(outputSourceId, f.context);
  const sourceB = source("another-Creator-output"),
    inputB = source("another-Creator-upstream");
  await f.store.activate(
    {
      ruleId: rule.id,
      revision: 1,
      sourceId: sourceB,
      inputSourceId: inputB,
      afterSequence: 25,
      acceptedThroughSequence: 0,
    },
    f.context,
  );
  assert.deepEqual(await f.store.pending(sourceB, f.context), []);
  await f.store.observe(sourceB, event(26), f.context);
  const b = (await f.store.pending(sourceB, f.context))[0];
  assert.equal(b.sequence, 1);
  assert.equal(b.data.inputSequence, 26);
  assert.notEqual(b.eventId, a.eventId);
  await assert.rejects(f.store.pending(outputSourceId, f.context), {
    code: "MOBILE_TRIGGER_SOURCE_INACTIVE",
  });
  assert.equal((await f.store.status(f.context)).pendingCount, 2);
});

test("revision edits require closed producers and settled facts, then disable the new source", async (t) => {
  const f = await fixture(t),
    first = await enabled(f);
  const changed = definition({ id: first.id, name: "Changed rule" });
  await assert.rejects(f.store.saveRule(changed, f.context), {
    code: "MOBILE_TRIGGER_RULE_ACTIVE",
  });
  await f.store.observe(outputSourceId, event(1), f.context);
  const pending = (await f.store.pending(outputSourceId, f.context))[0];
  await f.store.deactivate(outputSourceId, f.context);
  await assert.rejects(f.store.saveRule(changed, f.context), {
    code: "MOBILE_TRIGGER_PENDING",
  });
  await f.store.activate(
    {
      ruleId: first.id,
      revision: 1,
      sourceId: outputSourceId,
      inputSourceId,
      afterSequence: 1,
      acceptedThroughSequence: 0,
    },
    f.context,
  );
  await settle(f.store, outputSourceId, pending, f.context);
  await f.store.deactivate(outputSourceId, f.context);
  const second = await f.store.saveRule(changed, f.context);
  assert.equal(second.revision, 2);
  assert.equal(second.enabled, false);
  const installationId = randomUUID(),
    streamId = randomUUID();
  assert.notEqual(
    triggerSourceKey(installationId, streamId, first, inputSourceId),
    triggerSourceKey(installationId, streamId, second, inputSourceId),
  );
  assert.ok(
    Buffer.byteLength(
      triggerSourceKey(installationId, streamId, second, inputSourceId),
    ) <= 256,
  );
  await f.store.deleteRule(first.id, f.context);
  await assert.rejects(
    f.store.saveRule(definition({ id: first.id }), f.context),
    { code: "MOBILE_TRIGGER_RULE_NOT_FOUND" },
  );
  assert.notEqual(
    (await f.store.saveRule(definition(), f.context)).id,
    first.id,
  );
});

test("input gaps and conflicting prefix metadata never silently advance", async (t) => {
  const f = await fixture(t);
  await enabled(f);
  await assert.rejects(f.store.observe(outputSourceId, event(4), f.context), {
    code: "MOBILE_TRIGGER_INPUT_GAP",
  });
  assert.equal((await f.store.status(f.context)).pendingCount, 0);
  await f.store.observeGap(
    {
      sourceId: outputSourceId,
      throughSequence: 3,
      reason: "upstream_retention",
    },
    f.context,
  );
  await f.store.observe(outputSourceId, event(4), f.context);
  await assert.rejects(
    f.store.observe(
      outputSourceId,
      { ...event(4), eventId: "changed-identity" },
      f.context,
    ),
    { code: "MOBILE_TRIGGER_INPUT_CONFLICT" },
  );
  assert.equal((await f.store.status(f.context)).lostInputCount, 3);
  assert.equal(
    (await f.store.pending(outputSourceId, f.context))[0].sequence,
    1,
  );
});

test("per-publisher queue-full rollback preserves independent input checkpoints", async (t) => {
  const f = await fixture(t),
    rules = [];
  for (let index = 0; index < 8; index++) {
    const current = await f.store.saveRule(
      definition({ name: `Rule ${index}` }),
      f.context,
    );
    await f.store.setRuleEnabled(current.id, true, f.context);
    const sourceId = source(`fanout-${index}`);
    await f.store.activate(
      {
        ruleId: current.id,
        revision: 1,
        sourceId,
        inputSourceId,
        afterSequence: 0,
        acceptedThroughSequence: 0,
      },
      f.context,
    );
    rules.push({ current, sourceId });
  }
  for (let sequence = 1; sequence <= 16; sequence++)
    for (const { sourceId } of rules)
      assert.equal(
        (await f.store.observe(sourceId, event(sequence), f.context)).matched,
        1,
      );
  assert.equal((await f.store.status(f.context)).pendingCount, 128);
  const a = rules[0].sourceId,
    b = rules[1].sourceId;
  await settle(f.store, a, (await f.store.pending(a, f.context))[0], f.context);
  assert.equal((await f.store.observe(a, event(17), f.context)).matched, 1);
  const durable = (await f.store.pending(a, f.context)).find(
    (item) => item.data.inputSequence === 17,
  );
  await assert.rejects(f.store.observe(b, event(17), f.context), {
    code: "MOBILE_TRIGGER_QUEUE_FULL",
  });
  assert.deepEqual(await f.store.inputCheckpoint(a, f.context), {
    throughSequence: 17,
    lostCount: 0,
  });
  assert.deepEqual(await f.store.inputCheckpoint(b, f.context), {
    throughSequence: 16,
    lostCount: 0,
  });
  assert.equal(
    (await f.store.observe(a, event(17), f.context)).duplicate,
    true,
  );
  assert.deepEqual(
    (await f.store.pending(a, f.context)).find(
      (item) => item.data.inputSequence === 17,
    ),
    durable,
  );
  await settle(f.store, b, (await f.store.pending(b, f.context))[0], f.context);
  assert.equal((await f.store.observe(b, event(17), f.context)).matched, 1);
  assert.equal((await f.store.status(f.context)).pendingCount, 128);
});

test("history cleanup retains pending and sequence watermarks", async (t) => {
  const f = await fixture(t);
  const rule = await enabled(f);
  await f.store.observe(outputSourceId, event(1), f.context);
  const first = (await f.store.pending(outputSourceId, f.context))[0];
  await assert.rejects(f.store.deleteRun(first.eventId, f.context), {
    code: "MOBILE_TRIGGER_PENDING",
  });
  assert.deepEqual(await f.store.clearRuns(f.context), {
    deleted: 0,
    retainedPending: 1,
  });
  await settle(f.store, outputSourceId, first, f.context);
  assert.deepEqual(await f.store.clearRuns(f.context), {
    deleted: 1,
    retainedPending: 0,
  });
  await f.store.observe(outputSourceId, event(2), f.context);
  assert.equal(
    (await f.store.pending(outputSourceId, f.context))[0].sequence,
    2,
  );
  const testRun = await f.store.testRule(rule.id, f.context);
  assert.equal(testRun.status, "tested");
  assert.equal((await f.store.status(f.context)).pendingCount, 1);
});

test("512 history entries are bounded without dropping pending output", async (t) => {
  const f = await fixture(t);
  const rule = await enabled(f);
  await f.store.observe(outputSourceId, event(1), f.context);
  for (let index = 0; index < triggerLimits.history + 1; index++)
    await f.store.testRule(rule.id, f.context);
  assert.equal((await f.store.status(f.context)).runCount, 512);
  assert.equal((await f.store.status(f.context)).pendingCount, 1);
  assert.equal(
    (await f.store.pending(outputSourceId, f.context))[0].sequence,
    1,
  );
});

test("rule count, database path protection and current authorization are enforced", async (t) => {
  const f = await fixture(t);
  for (let index = 0; index < 8; index++)
    await f.store.saveRule(definition({ name: `Rule ${index}` }), f.context);
  await assert.rejects(f.store.saveRule(definition(), f.context), {
    code: "MOBILE_OUTPUT_LIMIT",
  });
  const denied = {
    authorize() {
      throw Object.assign(new Error("Current permission denied"), {
        code: "forbidden",
      });
    },
  };
  await assert.rejects(f.store.listRules(denied), { code: "forbidden" });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(f.store.listRules({ signal: controller.signal }), {
    code: "MOBILE_CANCELLED",
  });
  if (process.platform !== "win32") {
    const db = path.join(f.directory, "triggers", "state.sqlite");
    assert.equal((await lstat(db)).mode & 0o077, 0);
    await chmod(db, 0o644);
    await assert.rejects(f.store.listRules(f.context), {
      code: "MOBILE_UNSAFE_PATH",
    });
  }
});

test("symlink databases and sidecars are rejected before SQLite opens them", async (t) => {
  const f = await fixture(t);
  await f.store.saveRule(definition(), f.context);
  const foreign = path.join(f.directory, "unrelated.txt");
  await writeFile(foreign, "unchanged unrelated content", { mode: 0o600 });
  const sidecar = path.join(f.directory, "triggers", "state.sqlite-journal");
  await symlink(foreign, sidecar);
  await assert.rejects(f.store.listRules(f.context), {
    code: "MOBILE_UNSAFE_PATH",
  });
  assert.equal(await readFile(foreign, "utf8"), "unchanged unrelated content");
});

test("concurrent stores serialize SQLite derivation and do not duplicate an input", async (t) => {
  const f = await fixture(t),
    rule = await enabled(f);
  assert.equal(rule.revision, 1);
  const results = await Promise.all(
    Array.from({ length: 12 }, () =>
      f.store.observe(outputSourceId, event(1), f.context),
    ),
  );
  assert.equal(results.filter((value) => !value.duplicate).length, 1);
  assert.equal((await f.store.status(f.context)).pendingCount, 1);
  f.store.dispose();
  await assert.rejects(f.store.status(f.context), {
    code: "MOBILE_EXTENSION_CLOSED",
  });
});

test("a reopened inactive session cannot consume input or gaps before explicit activation", async (t) => {
  const f = await fixture(t),
    selected = await enabled(f);
  await f.store.observe(outputSourceId, event(1), f.context);
  const first = (await f.store.pending(outputSourceId, f.context))[0];
  await settle(f.store, outputSourceId, first, f.context);
  f.store.dispose();
  const reopened = new AndroidTriggerStore({
    dataDirectory: f.directory,
    deviceId: "adb:controlled-test",
  });
  t.after(() => reopened.dispose());
  await assert.rejects(reopened.observe(outputSourceId, event(2), f.context), {
    code: "MOBILE_TRIGGER_SOURCE_INACTIVE",
  });
  await assert.rejects(
    reopened.observeGap(
      {
        sourceId: outputSourceId,
        throughSequence: 4,
        reason: "upstream_retention",
      },
      f.context,
    ),
    { code: "MOBILE_TRIGGER_SOURCE_INACTIVE" },
  );
  await reopened.activate(
    {
      ruleId: selected.id,
      revision: 1,
      sourceId: outputSourceId,
      inputSourceId,
      afterSequence: 1,
      acceptedThroughSequence: 1,
    },
    f.context,
  );
  assert.equal(
    (await reopened.observe(outputSourceId, event(2), f.context)).matched,
    1,
  );
  await reopened.deactivate(outputSourceId, f.context);
  await assert.rejects(reopened.observe(outputSourceId, event(3), f.context), {
    code: "MOBILE_TRIGGER_SOURCE_INACTIVE",
  });
});

test("another authorized instance may retire stale configuration without upgrading its old producer", async (t) => {
  const f = await fixture(t),
    first = await enabled(f);
  const other = new AndroidTriggerStore({
    dataDirectory: f.directory,
    deviceId: "adb:controlled-test",
  });
  t.after(() => other.dispose());
  const changed = await other.saveRule(
    definition({ id: first.id, name: "Explicit changed revision" }),
    f.context,
  );
  assert.equal(changed.revision, 2);
  assert.equal(changed.enabled, false);
  await assert.rejects(
    f.store.assertActivationCurrent(outputSourceId, f.context),
    { code: "MOBILE_TRIGGER_REVISION_STALE" },
  );
  await assert.rejects(f.store.observe(outputSourceId, event(1), f.context), {
    code: "MOBILE_TRIGGER_REVISION_STALE",
  });
  await f.store.deactivate(outputSourceId, f.context);
  await other.setRuleEnabled(first.id, true, f.context);
  const nextSource = source("revision-two");
  await other.activate(
    {
      ruleId: first.id,
      revision: 2,
      sourceId: nextSource,
      inputSourceId,
      afterSequence: 0,
      acceptedThroughSequence: 0,
    },
    f.context,
  );
  assert.equal(
    (await other.observe(nextSource, event(1), f.context)).matched,
    1,
  );
  assert.equal((await other.pending(nextSource, f.context))[0].sequence, 1);
});

test("a clean reopen can disable and edit a rule despite an old diagnostic active marker", async (t) => {
  const f = await fixture(t),
    previous = await enabled(f);
  f.store.dispose();
  const reopened = new AndroidTriggerStore({
    dataDirectory: f.directory,
    deviceId: "adb:controlled-test",
  });
  t.after(() => reopened.dispose());
  assert.equal(
    (await reopened.setRuleEnabled(previous.id, false, f.context)).enabled,
    false,
  );
  assert.equal(
    (
      await reopened.saveRule(
        definition({ id: previous.id, name: "After restart" }),
        f.context,
      )
    ).revision,
    2,
  );
});

test("system package metadata follows the existing event contract and does not block the journal", async (t) => {
  const f = await fixture(t);
  await enabled(f);
  assert.equal(
    (
      await f.store.observe(
        outputSourceId,
        event(1, { packageName: "android" }),
        f.context,
      )
    ).matched,
    0,
  );
  assert.equal(
    (await f.store.observe(outputSourceId, event(2), f.context)).matched,
    1,
  );
  const system = await f.store.saveRule(
    definition({
      config: { eventType: "notification.posted", appId: "android" },
    }),
    f.context,
  );
  await f.store.setRuleEnabled(system.id, true, f.context);
  const systemSource = source("system-notification");
  await f.store.activate(
    {
      ruleId: system.id,
      revision: 1,
      sourceId: systemSource,
      inputSourceId,
      afterSequence: 2,
      acceptedThroughSequence: 0,
    },
    f.context,
  );
  const notification = {
    ...event(3, { packageName: "android" }),
    type: "notification.posted",
  };
  assert.equal(
    (await f.store.observe(systemSource, notification, f.context)).matched,
    1,
  );
  assert.equal(
    (await f.store.pending(systemSource, f.context))[0].data.inputType,
    "notification.posted",
  );
});

test("an uncertain commit reports unknown and retry recovers the identical durable fact", async (t) => {
  const f = await fixture(t);
  await enabled(f);
  const original = DatabaseSync.prototype.exec;
  let injected = false;
  DatabaseSync.prototype.exec = function (sql) {
    const value = original.call(this, sql);
    if (sql === "COMMIT" && !injected) {
      injected = true;
      throw new Error("Controlled commit response loss");
    }
    return value;
  };
  try {
    await assert.rejects(f.store.observe(outputSourceId, event(1), f.context), {
      code: "MOBILE_TRIGGER_STORAGE_FAILED",
      effect: "unknown",
    });
  } finally {
    DatabaseSync.prototype.exec = original;
  }
  assert.equal(injected, true);
  const first = (await f.store.pending(outputSourceId, f.context))[0];
  assert.equal(
    (await f.store.observe(outputSourceId, event(1), f.context)).duplicate,
    true,
  );
  assert.deepEqual(await f.store.pending(outputSourceId, f.context), [first]);
});

test("source identity retention has a hard bound distinct from the eight-rule limit", async (t) => {
  const f = await fixture(t);
  const current = await f.store.saveRule(definition(), f.context);
  await f.store.setRuleEnabled(current.id, true, f.context);
  for (let index = 0; index < 64; index++) {
    const sourceId = source(`retained-source-${index}`);
    await f.store.activate(
      {
        ruleId: current.id,
        revision: 1,
        sourceId,
        inputSourceId,
        afterSequence: 0,
        acceptedThroughSequence: 0,
      },
      f.context,
    );
    await f.store.deactivate(sourceId, f.context);
  }
  await assert.rejects(
    f.store.activate(
      {
        ruleId: current.id,
        revision: 1,
        sourceId: source("source-65"),
        inputSourceId,
        afterSequence: 0,
        acceptedThroughSequence: 0,
      },
      f.context,
    ),
    { code: "MOBILE_OUTPUT_LIMIT" },
  );
  assert.equal((await f.store.status(f.context)).sourceCount, 64);
  assert.equal((await f.store.status(f.context)).ruleCount, 1);
});

test("cross-instance disable then enable never revives the old producer", async (t) => {
  const f = await fixture(t),
    previous = await enabled(f);
  const other = new AndroidTriggerStore({
    dataDirectory: f.directory,
    deviceId: "adb:controlled-test",
  });
  t.after(() => other.dispose());
  await other.setRuleEnabled(previous.id, false, f.context);
  await other.setRuleEnabled(previous.id, true, f.context);
  await assert.rejects(
    f.store.assertActivationCurrent(outputSourceId, f.context),
    { code: "MOBILE_TRIGGER_SOURCE_INACTIVE" },
  );
  await assert.rejects(f.store.observe(outputSourceId, event(1), f.context), {
    code: "MOBILE_TRIGGER_SOURCE_INACTIVE",
  });
  await other.activate(
    {
      ruleId: previous.id,
      revision: 1,
      sourceId: outputSourceId,
      inputSourceId,
      afterSequence: 0,
      acceptedThroughSequence: 0,
    },
    f.context,
  );
  assert.equal(
    (await other.observe(outputSourceId, event(1), f.context)).matched,
    1,
  );
});

test("same-source reactivation preserves its original fence and unprocessed prefix", async (t) => {
  const f = await fixture(t),
    current = await enabled(f);
  await f.store.observe(outputSourceId, event(1), f.context);
  await settle(
    f.store,
    outputSourceId,
    (await f.store.pending(outputSourceId, f.context))[0],
    f.context,
  );
  await f.store.deactivate(outputSourceId, f.context);
  await f.store.activate(
    {
      ruleId: current.id,
      revision: 1,
      sourceId: outputSourceId,
      inputSourceId,
      afterSequence: 99,
      acceptedThroughSequence: 1,
    },
    f.context,
  );
  assert.deepEqual(await f.store.inputCheckpoint(outputSourceId, f.context), {
    throughSequence: 1,
    lostCount: 0,
  });
  assert.equal(
    (await f.store.observe(outputSourceId, event(2), f.context)).matched,
    1,
  );
  assert.equal(
    (await f.store.pending(outputSourceId, f.context))[0].sequence,
    2,
  );
});

test("late rules sharing a raw stream keep independent publisher-owned input cursors", async (t) => {
  const f = await fixture(t);
  await enabled(f);
  for (let sequence = 1; sequence <= 6; sequence++)
    await f.store.observe(outputSourceId, event(sequence), f.context);
  const other = new AndroidTriggerStore({
    dataDirectory: f.directory,
    deviceId: "adb:controlled-test",
  });
  t.after(() => other.dispose());
  const later = await other.saveRule(
    definition({ name: "Other explicit Creator rule" }),
    f.context,
  );
  await other.setRuleEnabled(later.id, true, f.context);
  const otherSource = source("late-other-publisher");
  await other.activate(
    {
      ruleId: later.id,
      revision: 1,
      sourceId: otherSource,
      inputSourceId,
      afterSequence: 5,
      acceptedThroughSequence: 0,
    },
    f.context,
  );
  assert.deepEqual(await other.inputCheckpoint(otherSource, f.context), {
    throughSequence: 5,
    lostCount: 0,
  });
  assert.equal(
    (await other.observe(otherSource, event(6), f.context)).matched,
    1,
  );
  assert.deepEqual(await f.store.inputCheckpoint(outputSourceId, f.context), {
    throughSequence: 6,
    lostCount: 0,
  });
  await assert.rejects(f.store.observe(otherSource, event(7), f.context), {
    code: "MOBILE_TRIGGER_SOURCE_INACTIVE",
  });
  await other.observeGap(
    { sourceId: otherSource, throughSequence: 8, reason: "upstream_retention" },
    f.context,
  );
  assert.deepEqual(await other.inputCheckpoint(otherSource, f.context), {
    throughSequence: 8,
    lostCount: 2,
  });
  assert.deepEqual(await f.store.inputCheckpoint(outputSourceId, f.context), {
    throughSequence: 6,
    lostCount: 0,
  });
});
