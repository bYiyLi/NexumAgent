import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  assertAndroidArchive,
  packagesForTag,
  releasePlan,
} from "../scripts/npm-release.mjs";

const sourceRoot = fileURLToPath(new URL("../", import.meta.url));
const documents = [
  "README.md",
  "instructions/README.md",
  "skills/android-control/SKILL.md",
  "skills/android-control/references/android.md",
  "skills/android-control/references/recovery.md",
];
const androidFiles = [
  "package.json",
  ...documents,
  "dist/client/index.js",
  "dist/client/index.d.ts",
  "dist/client/installation.js",
  "dist/client/installation.d.ts",
  "dist/extension/index.js",
  "dist/extension/index.d.ts",
];

test("Android is explicit next-only and publishes the SDK before Android", () => {
  assert.deepEqual(
    packagesForTag("next", false, true).map((item) => item.key),
    ["sdk", "android"],
  );
  assert.throws(() => packagesForTag("latest", false, true), /next dist-tag/);
  assert.throws(() => packagesForTag("next", true, true), /mutually exclusive/);
  assert.deepEqual(
    packagesForTag("next").map((item) => item.key),
    ["sdk", "browser"],
  );
  assert.deepEqual(
    packagesForTag("latest").map((item) => item.key),
    ["sdk", "browser"],
  );
  assert.deepEqual(
    packagesForTag("next", true).map((item) => item.key),
    ["desktop"],
  );
});

test("Android shares the standard main preview version and rejects tag publication", () => {
  assert.deepEqual(
    releasePlan({
      eventName: "workflow_dispatch",
      ref: "refs/heads/main",
      runNumber: "93",
      tags: ["v1.1.7", "v1.1.8-next.1"],
      androidOnly: true,
    }),
    { mode: "preview", tag: "next", version: "1.1.8-next.android.93" },
  );
  assert.throws(
    () =>
      releasePlan({
        eventName: "push",
        ref: "refs/tags/v1.1.8",
        androidOnly: true,
      }),
    /manual next preview/,
  );
  assert.throws(
    () =>
      releasePlan({
        eventName: "workflow_dispatch",
        ref: "refs/heads/codex/phase57-desktop",
        runNumber: "93",
        androidOnly: true,
      }),
    /only on main/,
  );
  assert.throws(
    () =>
      releasePlan({
        eventName: "workflow_dispatch",
        ref: "refs/heads/main",
        runNumber: "93",
        androidOnly: true,
        desktopOnly: true,
      }),
    /mutually exclusive/,
  );
});

test("Android archive allowlist admits public compiled modules and requires all three entries", () => {
  assert.doesNotThrow(() =>
    assertAndroidArchive([
      ...androidFiles,
      "dist/core/phone-state.js",
      "dist/core/phone-state.d.ts",
    ]),
  );
  for (const removed of [
    "dist/client/installation.d.ts",
    "dist/extension/index.js",
    "skills/android-control/SKILL.md",
  ])
    assert.throws(
      () =>
        assertAndroidArchive(androidFiles.filter((file) => file !== removed)),
      /is missing/,
    );
  for (const extra of [
    "dist/core/types.js.map",
    "src/index.ts",
    "native/companion.apk",
    "node_modules/library/index.js",
    "memory/state.json",
    "credentials.json",
    "session.log",
    "skills/android-control/local-token.txt",
    "instructions/private.md",
    "dist/native.node",
    "dist/../private.js",
    "/dist/private.js",
    "dist\\private.js",
  ])
    assert.throws(
      () => assertAndroidArchive([...androidFiles, extra]),
      /allowlist|unsafe path/,
    );
});

async function gitMetadataDirectory() {
  const dotGit = path.join(sourceRoot, ".git");
  if ((await stat(dotGit)).isDirectory()) return dotGit;
  const match = /^gitdir:\s*(.+)\s*$/m.exec(await readFile(dotGit, "utf8"));
  assert.ok(
    match,
    "The checkout must expose its real Git metadata for the maintained preparation script.",
  );
  return path.resolve(sourceRoot, match[1]);
}

async function fixture() {
  const root = await mkdtemp(
    path.join(tmpdir(), "nexum-android-release-test-"),
  );
  for (const dir of [
    "scripts",
    "packages/extension-api/dist",
    "packages/android",
    "packages/browser",
    "packages/agent-desktop",
  ])
    await mkdir(path.join(root, dir), { recursive: true });
  await writeFile(path.join(root, "package.json"), '{"type":"module"}\n');
  await copyFile(
    new URL("../scripts/npm-release.mjs", import.meta.url),
    path.join(root, "scripts/npm-release.mjs"),
  );
  const sdk = {
    name: "@nexum-hub/sdk",
    version: "0.0.1",
    private: false,
    type: "module",
    license: "UNLICENSED",
    files: ["dist", "!**/*.map"],
    publishConfig: { tag: "next", access: "public" },
    exports: { ".": { types: "./dist/index.d.ts", import: "./dist/index.js" } },
  };
  await writeFile(
    path.join(root, "packages/extension-api/package.json"),
    JSON.stringify(sdk),
  );
  await writeFile(
    path.join(root, "packages/extension-api/dist/index.js"),
    "export {};\n",
  );
  await writeFile(
    path.join(root, "packages/extension-api/dist/index.d.ts"),
    "export interface ExtensionHost {}\n",
  );
  const android = JSON.parse(
    await readFile(
      path.join(sourceRoot, "packages/android/package.json"),
      "utf8",
    ),
  );
  await writeFile(
    path.join(root, "packages/android/package.json"),
    JSON.stringify(android),
  );
  for (const filename of androidFiles.filter(
    (file) => file !== "package.json",
  )) {
    const destination = path.join(root, "packages/android", filename);
    await mkdir(path.dirname(destination), { recursive: true });
    await writeFile(
      destination,
      filename.endsWith(".js") || filename.endsWith(".d.ts")
        ? "export {};\n"
        : "Release fixture.\n",
    );
  }
  for (const filename of [
    "packages/browser/package.json",
    "packages/agent-desktop/package.json",
    "packages/browser/implementation.json",
  ])
    await writeFile(
      path.join(root, filename),
      "preserved unrelated release artifact\n",
    );
  const environmentFile = path.join(root, "release.env");
  const env = {
    ...process.env,
    PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ""}`,
    GIT_DIR: await gitMetadataDirectory(),
    GIT_OPTIONAL_LOCKS: "0",
    NEXUM_RELEASE_ANDROID: "true",
    NEXUM_RELEASE_AGENT_DESKTOP: "false",
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_REF: "refs/heads/main",
    GITHUB_RUN_NUMBER: "47",
    GITHUB_RUN_ID: "938171",
    GITHUB_ENV: environmentFile,
    npm_config_cache: path.join(root, "npm-cache"),
  };
  const command = (name, overrides = {}) =>
    execFileSync(
      process.execPath,
      [path.join(root, "scripts/npm-release.mjs"), name],
      {
        cwd: root,
        env: { ...env, ...overrides },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
  return { root, command, environmentFile };
}

test("maintained Android prepare and verify stamp the pair and preserve Browser and Desktop", async () => {
  const f = await fixture();
  try {
    f.command("prepare");
    const env = Object.fromEntries(
      (await readFile(f.environmentFile, "utf8"))
        .trim()
        .split("\n")
        .map((line) => line.split("=")),
    );
    assert.equal(env.RELEASE_TAG, "next");
    assert.match(env.RELEASE_VERSION, /^\d+\.\d+\.\d+-next\.android\.938171$/);
    const sdk = JSON.parse(
      await readFile(
        path.join(f.root, "packages/extension-api/package.json"),
        "utf8",
      ),
    );
    const android = JSON.parse(
      await readFile(
        path.join(f.root, "packages/android/package.json"),
        "utf8",
      ),
    );
    assert.equal(sdk.version, env.RELEASE_VERSION);
    assert.equal(android.version, env.RELEASE_VERSION);
    assert.equal(android.private, false);
    assert.equal(
      android.peerDependencies["@nexum-hub/sdk"],
      env.RELEASE_VERSION,
    );
    assert.equal(android.peerDependenciesMeta["@nexum-hub/sdk"].optional, true);
    const output = f.command("verify", env);
    assert.ok(
      output.indexOf("Verified @nexum-hub/sdk@") <
        output.indexOf("Verified @nexum-hub/android@"),
    );
    for (const filename of [
      "packages/browser/package.json",
      "packages/agent-desktop/package.json",
      "packages/browser/implementation.json",
    ])
      assert.equal(
        await readFile(path.join(f.root, filename), "utf8"),
        "preserved unrelated release artifact\n",
      );
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("maintained Android verification rejects a real packed native asset and a mismatched SDK peer", async () => {
  const f = await fixture();
  try {
    f.command("prepare");
    const env = Object.fromEntries(
      (await readFile(f.environmentFile, "utf8"))
        .trim()
        .split("\n")
        .map((line) => line.split("=")),
    );
    const manifestFile = path.join(f.root, "packages/android/package.json");
    const manifest = JSON.parse(await readFile(manifestFile, "utf8"));
    manifest.files.push("native");
    await mkdir(path.join(f.root, "packages/android/native"));
    await writeFile(
      path.join(f.root, "packages/android/native/unreviewed.apk"),
      "fixture bytes",
    );
    await writeFile(manifestFile, JSON.stringify(manifest));
    assert.throws(
      () => f.command("verify", env),
      (error) =>
        /outside its release allowlist/.test(error.stderr?.toString() ?? ""),
    );
    manifest.files = manifest.files.filter((item) => item !== "native");
    manifest.peerDependencies["@nexum-hub/sdk"] = "0.0.1";
    await writeFile(manifestFile, JSON.stringify(manifest));
    assert.throws(
      () => f.command("verify", env),
      (error) => /AssertionError/.test(error.stderr?.toString() ?? ""),
    );
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("Android preparation uses its run ID namespace without sharing ordinary preview numbers", async () => {
  const f = await fixture();
  try {
    const versions = [];
    for (const runId of ["777000001", "777000002"]) {
      f.command("prepare", { GITHUB_RUN_NUMBER: "47", GITHUB_RUN_ID: runId });
      const sdk = JSON.parse(
        await readFile(
          path.join(f.root, "packages/extension-api/package.json"),
          "utf8",
        ),
      );
      const android = JSON.parse(
        await readFile(
          path.join(f.root, "packages/android/package.json"),
          "utf8",
        ),
      );
      assert.ok(sdk.version.endsWith(`-next.android.${runId}`));
      assert.equal(android.version, sdk.version);
      assert.equal(android.peerDependencies["@nexum-hub/sdk"], sdk.version);
      versions.push(sdk.version);
    }
    assert.notEqual(versions[0], versions[1]);
    const ordinary = releasePlan({
      eventName: "workflow_dispatch",
      ref: "refs/heads/main",
      runNumber: "47",
    });
    assert.ok(ordinary.version.endsWith("-next.47"));
    assert.ok(versions.every((version) => version !== ordinary.version));
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("Android preparation refuses to remove an explicit private package marker", async () => {
  const f = await fixture();
  try {
    const sdkFile = path.join(f.root, "packages/extension-api/package.json");
    const sdkBefore = await readFile(sdkFile, "utf8");
    const androidFile = path.join(f.root, "packages/android/package.json");
    const manifest = JSON.parse(await readFile(androidFile, "utf8"));
    for (const marker of [true, "false", null]) {
      manifest.private = marker;
      const bytes = JSON.stringify(manifest);
      await writeFile(androidFile, bytes);
      assert.throws(
        () => f.command("prepare"),
        (error) =>
          /cannot override a private or invalid package marker/.test(
            error.stderr?.toString() ?? "",
          ),
      );
      assert.equal(await readFile(androidFile, "utf8"), bytes);
      assert.equal(await readFile(sdkFile, "utf8"), sdkBefore);
    }
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});
