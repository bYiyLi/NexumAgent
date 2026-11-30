import assert from "node:assert/strict";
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
