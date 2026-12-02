import assert from "node:assert/strict";
import { Ajv } from "../../../node_modules/ajv/dist/ajv.js";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { inputSchema } from "../dist/extension/index.js";
import { createDesktopSDK } from "../dist/client/index.js";
import bindings from "../dist/native/abi.generated.json" with { type: "json" };

const matrix = JSON.parse(await readFile(new URL("../../../docs/agent-desktop/capability-matrix.json", import.meta.url)));
test("the published method schema covers the pinned command matrix", () => {
  const names = inputSchema.oneOf.map(branch => branch.properties.command.const).filter(name => name !== "native");
  assert.equal(names.length, 60);
  assert.deepEqual(new Set(names), new Set(matrix.cli.commands.filter(item => item.command !== "sandbox").map(item => item.command)));
  assert.equal(Object.keys(bindings.functions).length, 94);
  assert(!Object.hasOwn(bindings.functions, "ad_test_panic_boundary"));
  execFileSync(process.execPath, [fileURLToPath(new URL("../tools/generate-sdk.mjs", import.meta.url)), "--check"]);
});

test("convenience methods retain native names and use the one command entry", async () => {
  const desktop = createDesktopSDK(async input => input);
  assert.deepEqual(await desktop.observe.snapshot({ app: "example", interactiveOnly: true }),
    { command: "snapshot", args: { app: "example", interactive_only: true }, options: undefined });
  assert.equal(desktop.sandboxes, undefined);
  assert.deepEqual(await desktop.actions.keyDown({ combo: "shift" }, { headed: true }),
    { command: "key-down", args: { combo: "shift" }, options: { headed: true } });
  assert.deepEqual(await desktop.pointer.up({ xy: "10,20", button: "left" }),
    { command: "mouse-up", args: { xy: "10,20", button: "left" }, options: undefined });
});

test("Desktop methods compile under the Host strict schema contract", () => {
  const validate = new Ajv({ strict: true, coerceTypes: false, useDefaults: false, removeAdditional: false }).compile(inputSchema);
  assert(validate({ command: "version" }));
  assert(validate({ command: "native", native: { method: "version", args: {} } }));
  assert(!validate({ command: "native", native: { method: "mouseEvent", args: { event: { kind: 0, point: { x: 1, y: 2 } } } } }));
  assert(!validate({ command: "native", native: { method: "executeByRef", args: { ref: "@snapshot:e1", action: {} } } }));
});
