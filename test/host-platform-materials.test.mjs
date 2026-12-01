import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { FixtureStore } from "./helpers/runtime-fixture.mjs";
import { ResourceManager } from "../dist/extensions/resources.js";
import { ExtensionRegistry } from "../dist/extensions/registry.js";
import { shExtension } from "../dist/sdk/sh.js";
import { preparePlatformMaterials } from "../dist/host/platform-materials.js";

test("platform Skill uses the actual Registry methods and replaces a single stable directory", async (t) => {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "nexum-platform-materials-")));
  const work = root;
  mkdirSync(work, { recursive: true });
  const store = new FixtureStore(root, { agentId: "agent", profile: "development", cloudEnvironment: "test" });
  const reserve = async () => ({ release() {} });
  const permissions = ["path", "resource", "sh.execute", "sh.read", "sh.control", "storage.reserve"];
  const registry = new ExtensionRegistry(new ResourceManager(store), {
    permissions: new Set(permissions), authorize() {}, log() {}, progress() {},
  });
  const origin = { type: "platform", owner: "nexum", namespace: "sh", version: "1", revision: "1" };
  const handle = await registry.prepare({ apiVersion: 1, origin, permissions }, shExtension);
  t.after(async () => {
    await registry.disable(handle);
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const pending = await preparePlatformMaterials(work, "sh", handle, reserve);
  assert.equal(pending.material.path, path.join(work, "cache", "materials", "platform", "sh"));
  assert.equal(pending.material.skillId, "nexum/managed-processes");
  assert.equal(pending.material.origin, handle.origin);
  assert.match(readFileSync(pending.material.skillFile, "utf8"), /sh\["exec"\]/);
  const reference = readFileSync(path.join(pending.material.path, "references", "exec.md"), "utf8");
  assert.match(reference, /inputSchema/);
  assert.equal(pending.authored.skillId, "nexum/script-authoring");
  assert.match(readFileSync(pending.authored.skillFile, "utf8"), /name: script-authoring/);
  assert.ok(readFileSync(path.join(pending.authored.path, "references", "authoring.md"), "utf8").length > 0);
  pending.confirmPublished();
  assert.throws(() => pending.discard(), { code: "invalid_platform_source" });
  const abandoned = await preparePlatformMaterials(work, "sh", handle, reserve);
  abandoned.discard();
  assert.throws(() => abandoned.confirmPublished(), { code: "invalid_platform_source" });
  await assert.rejects(preparePlatformMaterials(work, "runtime", handle, reserve),
    { code: "invalid_platform_source" });
});

for (const count of [32, 33, 250]) {
  test(`${count} registered methods resolve from their visible routes to the exact contract`, async (t) => {
    const { methodSkill, writeMethodSkill } = await import("../dist/work/method-skills.js");
    const methods = Array.from({ length: count }, (_, i) => {
      let parts = [i === 0 ? "operations-index" : `method${i}`];
      if (count === 250 && i > 0) {
        if (i === 1) parts = ["single", "operation"];
        else if (i % 3 === 0) parts = ["tabs", ...parts];
        else if (i % 3 === 1) parts = ["frames", ...parts];
      }
      return {
        path: parts,
        description: `Observed operation ${i}`,
        callStyle: "input-object",
        normalizes: true,
        inputSchema: { type: "object" },
        outputSchema: { type: "string" },
      };
    });
    const { files } = methodSkill({
      name: "browser-operations", description: "Browser operations",
      origin: { type: "extension", owner: "browser", namespace: "browser", version: "1", revision: "1" },
      bindingPath: ["browser"], methods,
    });
    const work = realpathSync.native(mkdtempSync(path.join(tmpdir(), "nexum-sdk-routes-")));
    t.after(() => rmSync(work, { recursive: true, force: true }));
    const directory = path.join(work, "browser-operations");
    await writeMethodSkill(work, directory, files);
    const entry = path.join(directory, "SKILL.md");
    const read = (file) => readFileSync(file, "utf8");
    let indexFile = entry;
    if (count > 32) {
      assert.doesNotMatch(read(entry), /Observed operation/);
      const link = read(entry).match(/\[操作索引\]\(([^)]+)\)/)[1];
      indexFile = path.resolve(path.dirname(entry), link);
    }
    const index = read(indexFile);
    const sections = [...index.matchAll(/^## "(.+)"$/gm)].map((match) => match[1]);
    assert.deepEqual(sections, count === 250 ? ["frames", "tabs"] : []);
    const routes = [...index.matchAll(/^- \[(.+)\]\(([^)]+)\) — (.+)$/gm)];
    assert.equal(routes.length, count);
    const registered = new Map(methods.map((method) => [method.description, method]));
    for (const [, call, target, quotedPurpose] of routes) {
      const purpose = JSON.parse(quotedPurpose);
      const expected = registered.get(purpose);
      assert.ok(expected, purpose);
      assert.equal(call, "browser" + expected.path.map((part) => `[${JSON.stringify(part)}]`).join(""));
      const methodFile = path.resolve(path.dirname(indexFile), target);
      assert.ok(methodFile.startsWith(directory + path.sep));
      const content = read(methodFile);
      assert.match(content, /显式命名字段对象/);
      assert.deepEqual(JSON.parse(content.match(/```json\n([\s\S]*?)\n```/)[1]), expected);
      const errors = content.match(/\[调用边界\]\(([^)]+)\)/)[1];
      assert.match(read(path.resolve(path.dirname(methodFile), errors)), /调用边界与错误/);
      registered.delete(purpose);
    }
    assert.equal(registered.size, 0);
    assert.equal(files.size, count + (count > 32 ? 3 : 2));
  });
}
