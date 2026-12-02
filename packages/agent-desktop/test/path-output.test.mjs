import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareCommandPaths } from "../dist/extension/paths.js";
import { deliver } from "../dist/extension/output.js";

test("all clipboard file references require Run read authority, including in Batch", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "nexum-desktop-path-")));
  try {
    await writeFile(join(root, "one.txt"), "one");
    await writeFile(join(root, "two.txt"), "two");
    const reads = [];
    const request = { command: "batch", args: { commands: [
      { command: "clipboard-set", args: { file_url: ["one.txt", "two.txt"] } },
    ] } };
    await prepareCommandPaths(request, { context: { pwd: root }, authorize(target) { reads.push(target); } });
    assert.deepEqual(reads, ["one.txt", "two.txt"].map(name => ({ type: "path", value: join(root, name), access: "read" })));
    assert.deepEqual(request.args.commands[0].args.file_url, [join(root, "one.txt"), join(root, "two.txt")]);
    await assert.rejects(prepareCommandPaths({ command: "clipboard-set", args: { file_url: ["one.txt"] } }, {
      context: { pwd: root }, authorize() { throw new Error("read denied"); },
    }), /read denied/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Batch file delivery includes only files from successful executed entries", async () => {
  const root = await mkdtemp(join(tmpdir(), "nexum-desktop-output-"));
  try {
    const names = ["success.png", "failed.png", "unexecuted.png"];
    for (const name of names) await writeFile(join(root, name), "fixture");
    const emitted = [];
    const call = { output: {
      image(source) { emitted.push(source.name); return source; },
      result(value) { return value; },
    } };
    await deliver({ kind: "envelope", envelope: { version: "2.7", command: "batch", ok: false,
      data: { results: [{ index: 0, ok: true }, { index: 1, ok: false }] } } }, call, {
      cleanup: async () => {},
      artifacts: names.map((name, batchIndex) => ({ path: join(root, name), name, mimeType: "image/png", batchIndex })),
    });
    assert.deepEqual(emitted, ["success.png"]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("native image Output metadata omits the native bytes field", async () => {
  const result = await deliver({ kind: "envelope", envelope: { version: "2.7", command: "native", ok: true,
    data: { value: { data: new Uint8Array([1]), format: 0, width: 1, height: 1 } } } }, {
    output: { image(value) { return value; }, result(value) { return value; } },
  }, { cleanup: async () => {} });
  assert.equal(Object.hasOwn(result.structuredContent.envelope.data.value, "data"), false);
  assert.equal(result.content.length, 1);
});
