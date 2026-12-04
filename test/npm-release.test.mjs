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

test("stable latest releases publish only the SDK while next keeps the optional Browser package", () => {
  assert.deepEqual(packagesForTag("latest").map((item) => item.key), ["sdk"]);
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
