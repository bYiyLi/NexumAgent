import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  cp,
  rm,
  readdir,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { isolatedExtensionFactory } from "../dist/extensions/worker-bridge.js";
import {
  buildExtensionApi,
  agentRoot,
} from "../scripts/build-extension-api.mjs";

const npmCli = path.join(
  process.platform === "win32"
    ? path.dirname(process.execPath)
    : path.dirname(path.dirname(process.execPath)),
  process.platform === "win32"
    ? "node_modules/npm/bin/npm-cli.js"
    : "lib/node_modules/npm/bin/npm-cli.js",
);
const command = (args, cwd) => {
  const result = spawnSync(process.execPath, args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, NODE_OPTIONS: "", NODE_PATH: "" },
    maxBuffer: 8 * 1024 * 1024,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout;
};
test("public extension tarball is generated from source, standalone, type-only and contains no private runtime", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "nexum-public-types-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const pkg = path.join(root, "package");
  await mkdir(pkg);
  const { declarations } = await buildExtensionApi({
    outDir: path.join(pkg, "dist"),
  });
  assert.match(declarations, /ExtensionFactory/);
  assert.match(declarations, /MaintenanceService/);
  assert.match(declarations, /TransferService/);
  assert.doesNotMatch(
    declarations,
    /class\s|SqliteStore|ResourceManager|RunEngine|ArtifactStore|loadProfileConfig|from ["']\.\.?\//,
  );
  await cp(
    path.join(agentRoot, "packages/extension-api/package.json"),
    path.join(pkg, "package.json"),
  );
  await cp(
    path.join(agentRoot, "packages/extension-api/README.md"),
    path.join(pkg, "README.md"),
  );
  const pack = JSON.parse(
    command(
      [
        npmCli,
        "pack",
        "--ignore-scripts",
        "--json",
        "--pack-destination",
        root,
      ],
      pkg,
    ),
  )[0];
  assert.deepEqual(pack.files.map((f) => f.path).sort(), [
    "README.md",
    "dist/index.d.ts",
    "dist/index.js",
    "package.json",
  ]);
  const consumer = path.join(root, "consumer");
  await mkdir(consumer);
  await writeFile(
    path.join(consumer, "package.json"),
    JSON.stringify({ private: true, type: "module" }),
  );
  command(
    [
      npmCli,
      "install",
      "--ignore-scripts",
      "--no-audit",
      "--offline",
      "--package-lock=false",
      path.join(root, pack.filename),
    ],
    consumer,
  );
  await writeFile(
    path.join(consumer, "consumer.ts"),
    `import type {ExtensionFactory, Invocation, TransferService, HostRequestServices} from '@nexum-hub/sdk';\nconst factory: ExtensionFactory = host => ({methods:{hello:{description:'hello',permissions:[],schemaDialect:'2020-12',inputSchema:{type:'object'},handle:(_input,call:Invocation)=>{const transfer:TransferService=call.transfer;return {ready:!!transfer,context:host.context};}}}});\nexport default factory;\n`,
  );
  const installed = path.join(consumer, "node_modules/@nexum-hub/sdk");
  const readme = await readFile(path.join(installed, "README.md"), "utf8");
  const example = readme.match(/^```ts\r?\n([\s\S]*?)^```\s*$/m);
  assert.ok(example, "The installed SDK README must contain the TypeScript extension example.");
  await writeFile(path.join(consumer, "example.ts"), example[1]);
  command(
    [
      path.join(agentRoot, "node_modules/typescript/bin/tsc"),
      "--ignoreConfig",
      "--strict",
      "--skipLibCheck",
      "--target",
      "ES2024",
      "--module",
      "NodeNext",
      "--moduleResolution",
      "NodeNext",
      "--typeRoots",
      path.join(agentRoot, "node_modules/@types"),
      path.join(consumer, "consumer.ts"),
      path.join(consumer, "example.ts"),
    ],
    consumer,
  );
  const signal = new AbortController().signal;
  const host = { signal, config: {}, context: { agentId: "fixture" } };
  const load = isolatedExtensionFactory(pathToFileURL(path.join(consumer, "example.js")).href);
  const instance = await load(host);
  try {
    const result = await instance.methods.hello.handle({ __nexumWorkerArgs: [] }, {
      signal, context: { runId: "sdk_example" }, operationId: "hello", deadline: Date.now() + 10000,
    });
    assert.equal(result, "hello");
  } finally {
    await instance.dispose();
  }
  const namedEntry = path.join(consumer, "named-only.js");
  await writeFile(namedEntry, 'export { default as createExtension } from "./example.js";\n');
  await assert.rejects(isolatedExtensionFactory(pathToFileURL(namedEntry).href)(host), {
    code: "extension_worker_factory_missing",
  });

  const before = (await readdir(consumer)).sort();
  assert.equal(
    command(
      [
        "--input-type=module",
        "-e",
        `await import(${JSON.stringify(pathToFileURL(path.join(installed, "dist/index.js")).href)}); console.log('ready')`,
      ],
      consumer,
    ).trim(),
    "ready",
  );
  assert.deepEqual((await readdir(consumer)).sort(), before);
  assert.equal(
    (await readFile(path.join(installed, "dist/index.js"), "utf8"))
      .trim()
      .endsWith("export {};"),
    true,
  );
});
