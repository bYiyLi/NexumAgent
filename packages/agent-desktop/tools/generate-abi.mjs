import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const [, , headerPath, outputPath] = process.argv;
if (!headerPath || !outputPath) throw new Error("Pass the patched C header and output path.");
const header = (await readFile(headerPath, "utf8")).replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");
const relativeMatrixPath = new URL("../../../docs/agent-desktop/capability-matrix.json", import.meta.url);
const matrix = JSON.parse(await readFile(relativeMatrixPath, "utf8"));

function declaration(source) {
  const parts = source.trim().match(/^(.*?)\s*(\b[A-Za-z_]\w*)(?:\[(\d+)\])?$/);
  assert(parts?.[1], 'Invalid C declaration ' + source);
  const [, type, name, count] = parts;
  return { name, type: type.trim().replace(/^const\s+/, "").replace(/^struct\s+/, ""), ...(count ? { count: Number(count) } : {}) };
}

const structs = {};
for (const [, name, members] of header.matchAll(/typedef struct (Ad\w+)\s*\{([^}]+)\}\s*\1;/g)) {
  structs[name] = members.split(";").map(x => x.trim()).filter(Boolean).map(declaration);
}
const opaque = [...header.matchAll(/typedef struct (Ad\w+)\s+\1;/g)].map(([, name]) => name);
const enums = {};
for (const match of header.matchAll(/(?:typedef\s+)?enum (Ad\w+)\s*(?:#if[^\n]+\s*:\s*(\w+)\s*#endif[^\n]+)?\s*\{([^}]+)\}/g)) {
  const [, name, storage, body] = match;
  const values = Object.fromEntries([...body.matchAll(/\b(AD_[A-Z0-9_]+)\s*=\s*(-?\d+)\b/g)].map(([, key, value]) => [key, Number(value)]));
  enums[name] = { storage: storage ?? "int32_t", values };
}
const functions = {};
for (const [, result, name, params] of header.matchAll(/^([A-Za-z][\w \t*]*?)\s*(ad_\w+)\(([\s\S]*?)\);/gm)) {
  if (name === "ad_test_panic_boundary") continue;
  functions[name] = {
    result: result.trim().replace(/^const\s+/, "").replace(/^struct\s+/, ""),
    params: params.trim() === "void" ? [] : name === "ad_set_log_callback"
      ? [{ name: "callback", type: "AdLogCallback *" }]
      : params.split(",").map(declaration),
  };
}
assert.equal(Object.keys(functions).length, 94);
assert.equal(Object.keys(enums).length, 17);
assert.equal(opaque.length, 7);
assert.equal(Object.keys(structs).length, 54);
const expected = JSON.stringify(matrix).match(/\bad_[a-z0-9_]+\b/g).filter(x => x !== "ad_test_panic_boundary");
assert.deepEqual(Object.keys(functions).sort(), [...new Set(expected)].sort());
const sizes = Object.fromEntries([...header.matchAll(/_Static_assert\(sizeof\((Ad\w+)\) == (AD_\w+_SIZE),/g)].map(([, name, key]) => {
  const size = header.match(new RegExp("^#define " + key + " (\\d+)", "m"));
  assert(size?.[1], 'Size constant missing ' + key);
  return [name, Number(size[1])];
}));
const offsets = [...header.matchAll(/_Static_assert\(offsetof\((Ad\w+), (\w+)\) == (\d+),/g)]
  .map(([, name, field, offset]) => ({ name, field, offset: Number(offset) }));
await writeFile(resolve(outputPath), JSON.stringify({ opaque, structs, enums, functions, sizes, offsets }, null, 2) + "\n");
