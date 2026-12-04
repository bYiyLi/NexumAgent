import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  assertNoSourceMaps,
  parseTag,
  packagesForTag,
  releasePlan,
  waitUntilIndexed,
} from "../scripts/npm-release.mjs";

test("npm release rejects source maps in any package archive", () => {
  assert.doesNotThrow(() =>
    assertNoSourceMaps("@nexum/node-host", ["dist/cli.js", "dist/cli.d.ts"]),
  );
  for (const map of ["dist/cli.js.map", "dist/main.css.map", "dist/cli.js.MAP"])
    assert.throws(
      () => assertNoSourceMaps("@nexum/node-host", ["dist/cli.js", map]),
      /source maps must not be published/,
    );
});

test("stable release versions come from the pushed vX.Y.Z tag", () => {
  assert.deepEqual(
    releasePlan({ eventName: "push", ref: "refs/tags/v1.4.2" }),
    { mode: "stable", tag: "latest", version: "1.4.2" },
  );
  for (const tag of ["v1.2", "v1.2.3-rc.1", "v01.2.3", "other-1.2.3"])
    assert.throws(() => parseTag(tag), /stable vX.Y.Z/);
});

test("stable and preview releases publish SDK before the optional Browser package", () => {
  assert.deepEqual(packagesForTag("latest").map((item) => item.key), ["sdk", "browser"]);
  assert.deepEqual(packagesForTag("next").map((item) => item.key), ["sdk", "browser"]);
  assert.throws(() => packagesForTag("beta"), /Unsupported npm dist-tag/);
});

test("Agent Desktop next selection excludes SDK and Browser publication", () => {
  assert.deepEqual(packagesForTag("next", true).map(item => item.key), ["desktop"]);
  assert.throws(() => packagesForTag("latest", true), /next dist-tag/);
  assert.deepEqual(releasePlan({
    eventName: "workflow_dispatch", ref: "refs/heads/codex/phase57-desktop", runNumber: "44",
    desktopOnly: true, desktopVersion: "0.0.1", tags: ["v1.1.3"],
  }), { mode: "preview", tag: "next", version: "0.0.1-next.44" });
  assert.throws(() => releasePlan({
    eventName: "workflow_dispatch", ref: "refs/heads/another-branch", runNumber: "44", desktopOnly: true,
  }), /main or codex\/phase57-desktop/);
});

test("Desktop preview preparation preserves the published SDK peer range and other package manifests", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "nexum-desktop-release-test-"));
  try {
    await mkdir(path.join(root, "scripts"));
    await mkdir(path.join(root, "packages/agent-desktop"), { recursive: true });
    await mkdir(path.join(root, "packages/extension-api"), { recursive: true });
    await mkdir(path.join(root, "packages/browser"), { recursive: true });
    await copyFile(new URL("../scripts/npm-release.mjs", import.meta.url), path.join(root, "scripts/npm-release.mjs"));
    await writeFile(path.join(root, "package.json"), '{"type":"module"}');
    const manifest = { name: "@nexum-hub/agent-desktop", version: "0.0.1", publishConfig: { tag: "next" },
      peerDependencies: { "@nexum-hub/sdk": ">=1.1.3 <2" } };
    await writeFile(path.join(root, "packages/agent-desktop/package.json"), JSON.stringify(manifest));
    for (const pkg of ["extension-api", "browser"]) {
      await writeFile(path.join(root, "packages", pkg, "package.json"), "preserved package manifest");
    }
    execFileSync(process.execPath, [path.join(root, "scripts/npm-release.mjs"), "prepare"], {
      env: { ...process.env, NEXUM_RELEASE_AGENT_DESKTOP: "true", GITHUB_EVENT_NAME: "workflow_dispatch",
        GITHUB_REF: "refs/heads/codex/phase57-desktop", GITHUB_RUN_NUMBER: "47", GITHUB_ENV: "" },
    });
    const actual = JSON.parse(await readFile(path.join(root, "packages/agent-desktop/package.json"), "utf8"));
    assert.equal(actual.version, "0.0.1-next.47");
    assert.equal(actual.peerDependencies["@nexum-hub/sdk"], ">=1.1.3 <2");
    for (const pkg of ["extension-api", "browser"]) {
      assert.equal(await readFile(path.join(root, "packages", pkg, "package.json"), "utf8"), "preserved package manifest");
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("manual release without tags starts from 0.0.1 and uses a unique preview", () => {
  assert.deepEqual(
    releasePlan({
      eventName: "workflow_dispatch",
      ref: "refs/heads/main",
      runNumber: "42",
    }),
    { mode: "preview", tag: "next", version: "0.0.1-next.42" },
  );
});

test("manual release after tags targets the next patch instead of a published stable version", () => {
  assert.deepEqual(
    releasePlan({
      eventName: "workflow_dispatch",
      ref: "refs/heads/main",
      runNumber: "43",
      tags: ["v0.0.1", "v0.2.9", "v0.2.10", "v0.2.10-rc.1"],
    }),
    { mode: "preview", tag: "next", version: "0.2.11-next.43" },
  );
});

test("manual publishing from tags or non-main branches is rejected", () => {
  assert.throws(
    () =>
      releasePlan({
        eventName: "workflow_dispatch",
        ref: "refs/tags/v0.0.2",
        runNumber: 44,
      }),
    /main/,
  );
  assert.throws(
    () =>
      releasePlan({
        eventName: "workflow_dispatch",
        ref: "refs/heads/feature",
        runNumber: 44,
      }),
    /main/,
  );
  assert.throws(
    () =>
      releasePlan({
        eventName: "workflow_dispatch",
        ref: "refs/heads/main",
        runNumber: 0,
      }),
    /run number/,
  );
});


test("registry verification tolerates delayed indexing but never accepts different bytes", async () => {
  const pack = {shasum:"expected-sha",integrity:"expected-integrity"};
  const indexed = {versions:{"1.0.0":{dist:pack}},"dist-tags":{next:"1.0.0"}};
  let clock = 0, checks = 0;
  const value = await waitUntilIndexed("fixture","1.0.0","next",pack,{
    now:()=>clock,pause:async(ms)=>{clock+=ms;},
    lookup:async()=>{if (++checks < 65) return null; return indexed;},
  });
  assert.equal(value,indexed);
  assert.ok(clock>300000);
  await assert.rejects(waitUntilIndexed("fixture","1.0.0","next",pack,{
    lookup:async()=>({...indexed,versions:{"1.0.0":{dist:{...pack,integrity:"other"}}}}),
  }),/different contents/);
});

test("stable preparation stamps both packages and verifies matching public plugin artifacts", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "nexum-browser-stable-release-"));
  try {
    const write = async (file, value) => {
      const target = path.join(root, file);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, typeof value === "string" ? value : JSON.stringify(value));
    };
    const read = async (file) => JSON.parse(await readFile(path.join(root, file), "utf8"));
    await write("package.json", { type: "module" });
    await mkdir(path.join(root, "scripts"));
    await copyFile(new URL("../scripts/npm-release.mjs", import.meta.url), path.join(root, "scripts/npm-release.mjs"));
    for (const [dir, name] of [["extension-api", "@nexum-hub/sdk"], ["browser", "@nexum-hub/browser"]]) {
      const manifest = {
        name, version: "0.0.1", private: false, license: "UNLICENSED",
        files: dir === "browser" ? ["dist", "browser-extension", "implementation.json"] : ["dist"],
        publishConfig: { tag: "next", access: "public" },
      };
      if (dir === "browser") manifest.peerDependencies = { "@nexum-hub/sdk": "0.0.1" };
      await write("packages/" + dir + "/package.json", manifest);
    }
    for (const file of ["extension-api/dist/index.js", "extension-api/dist/index.d.ts", "browser/dist/client/index.js", "browser/dist/extension/index.js"])
      await write("packages/" + file, "export {};\n");
    await write("packages/browser/implementation.json", { packageVersion: "0.0.1", status: "in_progress" });
    const assets = "packages/browser/browser-extension/";
    await write(assets + "release-info.json", { packageVersion: "0.0.1", extensionVersion: "0.0.1", protocolVersion: 1 });
    await write("packages/android/package.json", "preserve Android");
    await write("packages/agent-desktop/package.json", "preserve Desktop");
    const git = (...args) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
    git("init", "-b", "main");
    git("-c", "user.name=Release fixture", "-c", "user.email=fixture@example.invalid",
      "-c", "commit.gpgsign=false", "commit", "--allow-empty", "--no-verify", "-m", "fixture");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("tag", "v1.4.2");
    const env = {
      ...process.env, NEXUM_RELEASE_ANDROID: "false", NEXUM_RELEASE_AGENT_DESKTOP: "false",
      GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/tags/v1.4.2",
      GITHUB_ENV: "", RELEASE_VERSION: "1.4.2", RELEASE_TAG: "latest",
      PATH: path.dirname(process.execPath) + path.delimiter + (process.env.PATH ?? ""),
      npm_config_cache: path.join(root, "npm-cache"),
    };
    const command = (name) => execFileSync(process.execPath, [path.join(root, "scripts/npm-release.mjs"), name], {
      cwd: root, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    });
    command("prepare");
    for (const dir of ["extension-api", "browser"]) {
      const manifest = await read("packages/" + dir + "/package.json");
      assert.equal(manifest.version, "1.4.2");
      assert.equal(manifest.publishConfig.tag, "latest");
      if (dir === "browser") assert.equal(manifest.peerDependencies["@nexum-hub/sdk"], "1.4.2");
    }
    assert.deepEqual(await read("packages/browser/implementation.json"), { packageVersion: "1.4.2", status: "in_progress" });
    assert.deepEqual(await read(assets + "release-info.json"), { packageVersion: "1.4.2", extensionVersion: "1.4.2", protocolVersion: 1 });
    for (const profile of ["production", "development"]) {
      await write(assets + "dist/" + profile + "/manifest.json", { manifest_version: 3, version: "1.4.2" });
      await write(assets + "dist/" + profile + "/nexum-agent-bootstrap.json", { version: 1, kind: "unconfigured" });
    }
    const output = command("verify");
    assert.match(output, /Verified @nexum-hub\/sdk@1\.4\.2/);
    assert.match(output, /Verified @nexum-hub\/browser@1\.4\.2/);
    assert.equal(await readFile(path.join(root, "packages/android/package.json"), "utf8"), "preserve Android");
    assert.equal(await readFile(path.join(root, "packages/agent-desktop/package.json"), "utf8"), "preserve Desktop");
    await write(assets + "dist/development/manifest.json", { manifest_version: 3, version: "0.0.1" });
    assert.throws(() => command("verify"), /AssertionError/);
    await write(assets + "dist/development/manifest.json", { manifest_version: 3, version: "1.4.2" });
    await write(assets + "dist/production/nexum-agent-bootstrap.json", { version: 1, kind: "configured", token: "fixture-only" });
    assert.throws(() => command("verify"), /must not contain Agent-specific credentials/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
