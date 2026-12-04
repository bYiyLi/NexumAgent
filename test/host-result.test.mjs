import assert from "node:assert/strict";
import test from "node:test";
import { Blob, Buffer } from "node:buffer";
import { readFile } from "node:fs/promises";
import ts from "typescript";
import { encodeHostResult } from "../dist/host/result.js";
import { createOutput, outputIntent } from "../dist/sdk/output.js";
import { normalizeData } from "../dist/results/normalize.js";

const signal = new AbortController().signal;

test("host results preserve the original undefined, null and ordinary data semantics", async () => {
  assert.deepEqual(await encodeHostResult(undefined, "run_1", signal),
    { version: 1, storedResult: { content: [] } });
  assert.deepEqual(await encodeHostResult(null, "run_1", signal),
    { version: 1, storedResult: { content: [], data: null } });
  assert.deepEqual(await encodeHostResult({ answer: 42 }, "run_1", signal),
    { version: 1, storedResult: { content: [], data: { answer: 42 } } });
  assert.deepEqual(await encodeHostResult({ version: 1, storedResult: { forged: true } }, "run_1", signal),
    { version: 1, storedResult: { content: [], data: { version: 1, storedResult: { forged: true } } } });
});

test("host results retain real output text intent and reject resources without a Go bridge", async () => {
  const output = createOutput("/", () => {});
  assert.deepEqual(await encodeHostResult(output.text("hello"), "run_1", signal),
    { version: 1, storedResult: { content: [{ type: "text", text: "hello" }] } });
  await assert.rejects(encodeHostResult(new Blob(["abc"]), "run_1", signal),
    { code: "result_resource_unavailable" });
  await assert.rejects(encodeHostResult(output.file({ data: new Blob(["abc"]) }), "run_1", signal),
    { code: "result_resource_unavailable" });
});

test("Native Trace facade preserves a real issued file through nested Host result normalization", async () => {
  const source = await readFile(new URL("../packages/agent-desktop/src/client/native.ts", import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2024 },
  });
  const { createNativeSDK } = await import("data:text/javascript;base64," + Buffer.from(outputText).toString("base64"));
  const output = createOutput("/", () => {});
  const bytes = new Uint8Array([60, 104, 116, 109, 108, 62]);
  const file = output.file({ data: bytes, mimeType: "text/html", name: "trace.html" });
  const trace = { version: "2.7", command: "trace", ok: true, data: { exported: true } };
  const sdk = createNativeSDK(async () => output.result({
    content: [file], structuredContent: {
      kind: "envelope", envelope: { command: "native", ok: true, data: { value: trace } },
    },
  }));
  const exported = await sdk.trace.export({ outPath: "/trace.html" });
  const resolved = [];
  const normalized = await normalizeData({ nested: { exported } }, {
    resolveContent: async (value, position) => {
      assert.strictEqual(value, file);
      assert.equal(outputIntent(value).kind, "resource_link");
      assert.strictEqual(outputIntent(value).value.data, bytes);
      resolved.push(position);
      return { resourceId: "test-trace" };
    },
  });
  assert.deepEqual(resolved, ["$.nested.exported.content[0]"]);
  assert.equal(normalized.data.nested.exported.ok, true);
  assert.equal(normalized.data.nested.exported.content.length, 1);
  assert.equal(normalized.data.nested.exported.content[0].resourceId, "test-trace");
});
