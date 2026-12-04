import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { compileInputSchema } from "../../../dist/contracts/validation.js";
import { scriptHeader } from "../../../dist/runtime/scripts.js";

const source = await readFile(new URL("../scripts/observe.js", import.meta.url), "utf8");
const metadata = scriptHeader(source);
assert.ok(metadata);
const validate = compileInputSchema(metadata.scriptInputSchema);
const execute = new (Object.getPrototypeOf(async function () {}).constructor)("context", "browser", source);
const ids = { browserId: "browser-a", tabId: "9" };
const target = { ...ids, bootId: "boot-a", browserSessionId: "session-a", generation: 2 };
function fixture(error) {
  const calls = [], result = { delivered: "native observation" };
  const browser = {
    browsers: { get: async input => {
      calls.push(["browsers.get", input]);
      return { id: ids.browserId, name: "Fixture", type: "extension", status: "online", ...target };
    } },
    tabs: { get: async input => {
      calls.push(["tabs.get", input]);
      return { id: ids.tabId, target };
    } },
    tab: { writeObservation: async input => {
      calls.push(["tab.writeObservation", input]);
      if (error) throw error;
      return result;
    } },
  };
  return { calls, result, async run(input) { validate(input); return execute({ input }, browser); } };
}

test("observe script forwards current observation filters and preserves native delivery", async () => {
  for (const options of [
    {},
    { interactiveOnly: true, compact: false, maxDepth: 0, maxBytes: 1, scope: "#content" },
    { screenshot: true, annotate: true, diff: true, maxBytes: 16777216 },
  ]) {
    const f = fixture();
    assert.equal(await f.run({ ...ids, ...options }), f.result);
    assert.deepEqual(f.calls.map(([name]) => name), ["browsers.get", "tabs.get", "tab.writeObservation"]);
    assert.deepEqual(f.calls[2][1], { target, screenshot: false, ...options });
  }
});

test("observe script rejects incompatible annotation and invalid budgets before browser I/O", async () => {
  for (const input of [
    {}, { browserId: ids.browserId }, { ...ids, annotate: true },
    { ...ids, annotate: true, screenshot: false }, { ...ids, maxDepth: -1 },
    { ...ids, maxDepth: 65 }, { ...ids, maxBytes: 0 }, { ...ids, maxBytes: 16777217 },
    { ...ids, scope: "" }, { ...ids, compact: "yes" }, { ...ids, fullPage: true },
  ]) {
    const f = fixture();
    await assert.rejects(f.run(input), { code: "invalid_arguments" });
    assert.deepEqual(f.calls, []);
  }
});

test("observe script preserves original failures without retrying or changing the target", async () => {
  const error = Object.assign(new Error("original observation failure"), { code: "STALE_REF" });
  const f = fixture(error);
  await assert.rejects(f.run({ ...ids, screenshot: true }), cause => cause === error);
  assert.equal(f.calls.length, 3);
  assert.equal(metadata.scriptOpenDefault, false);
  assert.equal(metadata.scriptOutputSchema, undefined);
});
