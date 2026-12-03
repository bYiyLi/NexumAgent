import test from "node:test";
import assert from "node:assert/strict";
import { registerTriggerMethods } from "../dist/extension/trigger-methods.js";
import { compileMethodSchema } from "../../../dist/contracts/validation.js";

const ruleId = "725bb104-f4e8-4d60-89c3-51f954c057bd";
const runId = "52dfba46-6fba-4dda-9e3e-e5bb7926acd4";
const connectionId = "current-connection";
const validRule = {
  name: "Own App",
  source: "device.event",
  promptTemplate: "核对自有测试页面状态。",
  config: { eventType: "app.entered", appId: "com.nexum.mobile.testapp" },
};
const cases = [
  ["triggers.catalog", "triggerCatalog", { connectionId }],
  ["triggers.status", "triggerStatus", { connectionId }],
  ["triggers.rules.list", "listTriggerRules", { connectionId }],
  ["triggers.rules.get", "getTriggerRule", { connectionId, ruleId }],
  ["triggers.rules.save", "saveTriggerRule", { connectionId, rule: validRule }],
  ["triggers.rules.delete", "deleteTriggerRule", { connectionId, ruleId }],
  [
    "triggers.rules.setEnabled",
    "setTriggerRuleEnabled",
    { connectionId, ruleId, enabled: true },
  ],
  ["triggers.rules.test", "testTriggerRule", { connectionId, ruleId }],
  [
    "triggers.runs.list",
    "listTriggerRuns",
    { connectionId, ruleId, limit: 20 },
  ],
  ["triggers.runs.delete", "deleteTriggerRun", { connectionId, runId }],
  ["triggers.runs.clear", "clearTriggerRuns", { connectionId }],
];

function harness() {
  const methods = {};
  const calls = [];
  let denied = false;
  const service = Object.fromEntries(
    cases.map(([, method]) => [
      method,
      function (input, call) {
        assert.equal(this, service);
        if (denied)
          throw Object.assign(new Error("Current authority denied"), {
            code: "forbidden",
          });
        calls.push({ method, input, call });
        return { delegated: method };
      },
    ]),
  );
  registerTriggerMethods(
    (name, description, inputSchema, handle, permissions) => {
      methods[name] = { description, inputSchema, handle, permissions };
    },
    service,
  );
  return {
    methods,
    calls,
    deny() {
      denied = true;
    },
  };
}

test("trigger declarations remain cold and compile through actual strict Draft 7 Core", () => {
  const h = harness();
  assert.equal(h.calls.length, 0);
  assert.equal(Object.keys(h.methods).length, 11);
  for (const [name, , input] of cases) {
    const method = h.methods[name];
    assert.deepEqual(method.permissions, ["connection", "path", "resource"]);
    const validate = compileMethodSchema(method.inputSchema, "draft7");
    validate(input);
    assert.throws(() => validate({ ...input, sourceId: "esrc_untrusted" }), {
      code: "invalid_arguments",
    });
    const { connectionId: _connectionId, ...withoutConnection } = input;
    assert.throws(() => validate(withoutConnection), {
      code: "invalid_arguments",
    });
  }
});

test("each trigger route delegates only its declared business input and this Invocation", async () => {
  const h = harness();
  for (const [name, method, input] of cases) {
    const call = { operationId: name };
    const returned = await h.methods[name].handle(
      { ...input, caller: "untrusted", sourceId: "untrusted" },
      call,
    );
    assert.deepEqual(returned, { delegated: method });
    assert.deepEqual(h.calls.at(-1), { method, input, call });
  }
  assert.equal(h.calls.length, cases.length);
});

test("trigger schemas reject unimplemented time sources, extra rule fields and arbitrary predicates", () => {
  const h = harness();
  const validate = compileMethodSchema(
    h.methods["triggers.rules.save"].inputSchema,
    "draft7",
  );
  const base = { connectionId, rule: validRule };
  for (const rule of [
    { ...validRule, source: "time.interval" },
    { ...validRule, sourceId: "esrc_untrusted" },
    { ...validRule, revision: 2 },
    { ...validRule, enabled: true },
    { ...validRule, config: { eventType: "app.entered", predicate: "true" } },
    { ...validRule, config: { eventType: "unknown.event" } },
    {
      ...validRule,
      config: { eventType: "battery.low", appId: "com.nexum.mobile.testapp" },
    },
    { ...validRule, config: { eventType: "app.entered", appId: "../foreign" } },
  ])
    assert.throws(() => validate({ ...base, rule }), {
      code: "invalid_arguments",
    });
  validate({ ...base, rule: { ...validRule, id: ruleId } });
  validate({
    ...base,
    rule: { ...validRule, config: { eventType: "battery.low" } },
  });
  validate({
    ...base,
    rule: {
      ...validRule,
      config: { eventType: "notification.posted", appId: "android" },
    },
  });
});

test("trigger identifier and history budgets are enforced without coercion", () => {
  const h = harness();
  const validate = compileMethodSchema(
    h.methods["triggers.runs.list"].inputSchema,
    "draft7",
  );
  validate({ connectionId });
  validate({ connectionId, limit: 512 });
  for (const input of [
    { connectionId, limit: 0 },
    { connectionId, limit: 513 },
    { connectionId, limit: "20" },
    { connectionId, ruleId: "not-a-uuid" },
  ])
    assert.throws(() => validate(input), { code: "invalid_arguments" });
  const enabled = compileMethodSchema(
    h.methods["triggers.rules.setEnabled"].inputSchema,
    "draft7",
  );
  enabled({ connectionId, ruleId, enabled: false });
  assert.throws(() => enabled({ connectionId, ruleId, enabled: "true" }), {
    code: "invalid_arguments",
  });
});

test("current service authorization failure is not cached or swallowed by any trigger route", async () => {
  const h = harness();
  await h.methods["triggers.catalog"].handle({ connectionId }, {});
  h.deny();
  for (const [name, , input] of cases)
    await assert.rejects(async () => h.methods[name].handle(input, {}), {
      code: "forbidden",
    });
  assert.equal(h.calls.length, 1);
});
