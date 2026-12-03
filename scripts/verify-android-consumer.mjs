#!/usr/bin/env node
// Supply SDK and Android archives produced by the standard release prepare/verify flow.
// Example: node scripts/verify-android-consumer.mjs --sdk-tarball /cache/sdk.tgz \
//   --android-tarball /cache/android.tgz --typescript /tools/typescript/bin/tsc \
//   --node-types /tools/node_modules/@types/node
import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const usage =
  "node scripts/verify-android-consumer.mjs --sdk-tarball ABS_TGZ --android-tarball ABS_TGZ --typescript ABS_TSC_CLI --node-types ABS_INSTALLED_TYPES_NODE_DIRECTORY";
const probe = `import {
  createAndroidClient,
  createAndroidAdbClient,
  createAndroidCompanionClient,
  type AndroidClient,
} from "@nexum-hub/android";
import createExtension, { createAndroidExtension } from "@nexum-hub/android/nexum";
import type {
  ExtensionFactory,
  ExtensionHost,
  Invocation,
  EventPublisher,
  EventSourceRegistration,
  EventConsumerService,
  EventTypeDefinition,
  ExtensionEvent,
} from "@nexum-hub/sdk";

const eventType = {
  description: "External consumer metadata event",
  inputSchema: { type: "object", properties: { ready: { type: "boolean" } } },
  schemaDialect: "draft7",
} satisfies EventTypeDefinition;
const registration = {
  key: "external-consumer",
  resourceId: "res_00000000000000000000000000000000",
  eventTypes: ["consumer.ready"],
  backgroundTargets: [{ type: "connection", value: "consumer-device", access: "read" }],
} satisfies EventSourceRegistration;
const event = {
  eventId: "external-consumer-event",
  sequence: 1,
  type: "consumer.ready",
  occurredAt: 0,
  data: { ready: true },
} satisfies ExtensionEvent;
const factory: ExtensionFactory = createAndroidExtension;
const defaultFactory: ExtensionFactory = createExtension;

// This function is typechecked, never executed against a device or Agent.
export async function consume(host: ExtensionHost, invocation: Invocation) {
  const instance = createAndroidExtension(host);
  const declared: Readonly<Record<string, EventTypeDefinition>> = instance.eventTypes;
  const client: AndroidClient = createAndroidClient({});
  const devices = await client.devices.discover();
  const device = await client.devices.connect({ deviceId: devices[0]?.id ?? "consumer-device" });
  const capabilities = await device.capabilities();
  const recording = await device.recordings.start({ includeScreenshots: false });
  await device.recordings.get({ recordingId: recording.id });
  const adb = createAndroidAdbClient({ adbPath: "/explicit/unused/adb" });
  const companion = createAndroidCompanionClient({ adbPath: "/explicit/unused/adb" });
  void adb.dispose();
  void companion.dispose();
  void factory;
  void defaultFactory;
  void declared;
  void eventType;
  void capabilities;
  if (!host.events || !invocation.events) return;
  const publisher: EventPublisher = await host.events.register(registration);
  publisher.authorize(registration.backgroundTargets[0]);
  const receipt = await publisher.publish(event);
  const status: "accepted" | "duplicate" = receipt.status;
  const accepted: number = publisher.acceptedThroughSequence;
  await publisher.checkpoint({ producedThroughSequence: accepted });
  await publisher.reportGap({ fromSequence: 1, toSequence: 1, reason: "upstream_retention" });
  const consumer: EventConsumerService = invocation.events;
  const sources = await consumer.sources.list();
  const page = await consumer.poll({ sourceId: publisher.sourceId, limit: 1 });
  for (const record of page.events) {
    const sequence: number = record.sequence;
    const receiptId: string = record.receiptId;
    const published: ExtensionEvent = record;
    void sequence;
    void receiptId;
    void published;
  }
  if (page.ackCursor) await consumer.ack({ sourceId: publisher.sourceId, cursor: page.ackCursor });
  // @ts-expect-error sequence must remain numeric in the public event contract.
  void publisher.publish({ ...event, sequence: "invalid" });
  // @ts-expect-error acknowledgement cursors must remain strings.
  void consumer.ack({ sourceId: publisher.sourceId, cursor: 1 });
  void status;
  void sources;
}
`;

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const json = (filename) => JSON.parse(readFileSync(filename, "utf8"));
const inside = (root, filename) => {
  const relative = path.relative(root, filename);
  return (
    relative === "" ||
    (!relative.startsWith(`..${path.sep}`) &&
      relative !== ".." &&
      !path.isAbsolute(relative))
  );
};
let report;
let directory;

function parseArgs(args) {
  const flags = [
    "--sdk-tarball",
    "--android-tarball",
    "--typescript",
    "--node-types",
  ];
  const result = {};
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    assert.ok(
      flags.includes(flag),
      `Unknown argument ${flag}. Usage: ${usage}`,
    );
    assert.equal(result[flag], undefined, `Repeated argument ${flag}`);
    const value = args[++index];
    assert.ok(
      value && !value.startsWith("--") && path.isAbsolute(value),
      `${flag} requires an absolute path. Usage: ${usage}`,
    );
    result[flag] = value;
  }
  for (const flag of flags)
    assert.ok(result[flag], `Missing ${flag}. Usage: ${usage}`);
  return result;
}

function archive(filename, expectedName) {
  const resolved = realpathSync(filename);
  assert.ok(
    statSync(resolved).isFile() && resolved.endsWith(".tgz"),
    `${expectedName} must be an actual .tgz file`,
  );
  const bytes = readFileSync(resolved);
  const members = execFileSync("tar", ["-tzf", resolved], {
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
  })
    .trimEnd()
    .split(/\r?\n/);
  assert.equal(
    new Set(members).size,
    members.length,
    "Tarball members must be unique",
  );
  assert.ok(
    members.every(
      (member) =>
        member.startsWith("package/") &&
        !member.includes("\\") &&
        member
          .split("/")
          .every((part) => part && part !== "." && part !== ".."),
    ),
    "Tarball members must be safe package-relative paths",
  );
  assert.equal(
    members.filter((member) => member === "package/package.json").length,
    1,
    "Tarball must contain exactly one package manifest",
  );
  const entries = execFileSync("tar", ["-tvzf", resolved], {
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
  })
    .trimEnd()
    .split(/\r?\n/);
  assert.ok(
    entries.length === members.length &&
      entries.every((entry) => entry.startsWith("-")),
    "Tarball members must be regular files, never links",
  );
  const manifestBytes = execFileSync(
    "tar",
    ["-xOf", resolved, "package/package.json"],
    { maxBuffer: 1024 * 1024 },
  );
  const manifest = JSON.parse(manifestBytes);
  assert.equal(manifest.name, expectedName);
  assert.equal(manifest.type, "module");
  return {
    path: resolved,
    sha256: sha256(bytes),
    size: bytes.length,
    fileCount: members.length,
    manifest,
    manifestBytes,
  };
}

function cleanEnvironment() {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) =>
        !/^npm_config_/i.test(name) &&
        !["NODE_OPTIONS", "NODE_PATH"].includes(name),
    ),
  );
  env.PATH = `${path.dirname(process.execPath)}${path.delimiter}${env.PATH ?? ""}`;
  return env;
}

function run(name, executable, args) {
  const result = spawnSync(executable, args, {
    cwd: directory,
    env: cleanEnvironment(),
    encoding: "utf8",
    timeout: 60_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  writeFileSync(
    path.join(directory, `${name}.stdout.log`),
    result.stdout ?? "",
  );
  writeFileSync(
    path.join(directory, `${name}.stderr.log`),
    result.stderr ?? "",
  );
  const command = {
    name,
    executable,
    args,
    exitCode: result.status,
    signal: result.signal,
    ...(result.error ? { error: result.error.message } : {}),
  };
  report.commands.push(command);
  return result;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  assert.equal(
    process.versions.node,
    "24.22.1",
    "Run this consumer check with Node.js 24.22.1",
  );
  const sdk = archive(args["--sdk-tarball"], "@nexum-hub/sdk");
  const android = archive(args["--android-tarball"], "@nexum-hub/android");
  assert.equal(
    android.manifest.version,
    sdk.manifest.version,
    "The prepared SDK and Android release versions must match exactly",
  );
  assert.equal(
    android.manifest.peerDependencies?.["@nexum-hub/sdk"],
    sdk.manifest.version,
    "Android must pin its SDK peer to the actual prepared SDK version",
  );
  const typescript = realpathSync(args["--typescript"]);
  assert.ok(
    statSync(typescript).isFile(),
    "--typescript must select the installed TypeScript CLI file",
  );
  const typescriptRoot = path.dirname(path.dirname(typescript));
  const typescriptManifest = json(path.join(typescriptRoot, "package.json"));
  assert.equal(typescriptManifest.name, "typescript");
  const nodeTypes = realpathSync(args["--node-types"]);
  assert.ok(
    statSync(nodeTypes).isDirectory(),
    "--node-types must select the installed @types/node package directory",
  );
  const nodeTypesManifest = json(path.join(nodeTypes, "package.json"));
  assert.equal(nodeTypesManifest.name, "@types/node");
  const toolTypeRoots = [nodeTypes];
  if (nodeTypesManifest.dependencies?.["undici-types"]) {
    const undici = createRequire(path.join(nodeTypes, "package.json")).resolve(
      "undici-types/package.json",
    );
    toolTypeRoots.push(realpathSync(path.dirname(undici)));
  }
  const cache = path.join(homedir(), ".cache", "nexum-mobile-toolchain");
  mkdirSync(cache, { recursive: true });
  directory = mkdtempSync(path.join(cache, "android-consumer-"));
  report = {
    ok: false,
    directory,
    node: { executable: process.execPath, version: process.versions.node },
    archives: [sdk, android].map(
      ({ path, sha256, size, fileCount, manifest }) => ({
        path,
        sha256,
        size,
        fileCount,
        name: manifest.name,
        version: manifest.version,
      }),
    ),
    tools: {
      typescript: { path: typescript, version: typescriptManifest.version },
      nodeTypes: { path: nodeTypes, version: nodeTypesManifest.version },
      toolTypeRoots,
    },
    commands: [],
  };
  const manifest = {
    name: "nexum-android-strict-consumer",
    version: "0.0.0",
    private: true,
    type: "module",
    dependencies: {
      [sdk.manifest.name]: pathToFileURL(sdk.path).href,
      [android.manifest.name]: pathToFileURL(android.path).href,
    },
  };
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  writeFileSync(path.join(directory, "package.json"), manifestBytes);
  writeFileSync(path.join(directory, "empty-user.npmrc"), "");
  writeFileSync(path.join(directory, "empty-global.npmrc"), "");
  const installed = run("npm-install", "npm", [
    "install",
    "--offline",
    "--ignore-scripts",
    "--strict-peer-deps",
    "--no-audit",
    "--no-fund",
    "--package-lock=true",
    "--cache",
    path.join(directory, "npm-cache"),
    "--userconfig",
    path.join(directory, "empty-user.npmrc"),
    "--globalconfig",
    path.join(directory, "empty-global.npmrc"),
  ]);
  assert.equal(
    installed.status,
    0,
    "Installing the two actual tarballs failed; see npm-install logs",
  );
  assert.ok(
    readFileSync(path.join(directory, "package.json")).equals(manifestBytes),
    "npm changed the isolated consumer manifest",
  );
  const lock = json(path.join(directory, "package-lock.json"));
  assert.deepEqual(
    Object.keys(lock.packages).sort(),
    [
      "",
      "node_modules/@nexum-hub/android",
      "node_modules/@nexum-hub/sdk",
    ].sort(),
    "The isolated install must contain only the two actual package tarballs",
  );
  for (const input of [sdk, android]) {
    const packageDirectory = path.join(
      directory,
      "node_modules",
      input.manifest.name,
    );
    assert.equal(
      lstatSync(packageDirectory).isSymbolicLink(),
      false,
      "Consumer packages must be archive installs, not links",
    );
    assert.ok(
      inside(
        path.join(directory, "node_modules"),
        realpathSync(packageDirectory),
      ),
      "Installed packages must remain inside the isolated consumer",
    );
    assert.ok(
      readFileSync(path.join(packageDirectory, "package.json")).equals(
        input.manifestBytes,
      ),
      "An installed package manifest differs from its actual tarball",
    );
    assert.equal(
      lock.packages[`node_modules/${input.manifest.name}`].integrity,
      `sha512-${createHash("sha512").update(readFileSync(input.path)).digest("base64")}`,
      "The installed lockfile must bind the actual tarball bytes",
    );
  }
  const compilerOptions = {
    strict: true,
    skipLibCheck: false,
    noEmit: true,
    target: "ES2024",
    module: "NodeNext",
    moduleResolution: "NodeNext",
    types: ["node"],
    typeRoots: [path.dirname(nodeTypes)],
  };
  const tsconfig = { compilerOptions, files: ["consumer.mts"] };
  report.compilerOptions = compilerOptions;
  writeFileSync(
    path.join(directory, "tsconfig.json"),
    `${JSON.stringify(tsconfig, null, 2)}\n`,
  );
  writeFileSync(path.join(directory, "consumer.mts"), probe);
  const checked = run("typescript", process.execPath, [
    typescript,
    "--project",
    path.join(directory, "tsconfig.json"),
    "--pretty",
    "false",
    "--listFiles",
  ]);
  const output = checked.stdout ?? "";
  const loadedFiles = output
    .split(/\r?\n/)
    .filter((line) => path.isAbsolute(line) && /\.[cm]?ts$/.test(line))
    .map((filename) => realpathSync(filename));
  const allowed = [directory, typescriptRoot, ...toolTypeRoots];
  const unexpectedFiles = loadedFiles.filter(
    (filename) => !allowed.some((root) => inside(root, filename)),
  );
  report.declarationInputs = {
    loadedFileCount: loadedFiles.length,
    allowedRoots: allowed,
    unexpectedFiles,
  };
  report.diagnostics = output
    .split(/\r?\n/)
    .filter(
      (line) => line && !(path.isAbsolute(line) && /\.[cm]?ts$/.test(line)),
    )
    .join("\n")
    .slice(0, 16 * 1024);
  assert.ok(
    loadedFiles.includes(realpathSync(path.join(directory, "consumer.mts"))),
    "TypeScript did not check the isolated consumer probe",
  );
  assert.equal(
    unexpectedFiles.length,
    0,
    "TypeScript resolved a declaration or source outside the actual installed packages and selected tools",
  );
  assert.equal(
    checked.status,
    0,
    "Strict external TypeScript consumer failed; see diagnostics and typescript logs",
  );
  for (const input of [sdk, android])
    assert.equal(
      sha256(readFileSync(input.path)),
      input.sha256,
      "An input tarball changed during consumer verification",
    );
  report.ok = true;
}

try {
  main();
} catch (error) {
  report = { ...(report ?? { ok: false }), ok: false, error: error.message };
  process.exitCode = 1;
}
if (directory)
  writeFileSync(
    path.join(directory, "report.json"),
    `${JSON.stringify(report, null, 2)}\n`,
  );
console.log(JSON.stringify(report, null, 2));
