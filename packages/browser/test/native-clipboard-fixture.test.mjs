import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = readFileSync(new URL("./native.acceptance.mjs", import.meta.url), "utf8").replaceAll("\r\n", "\n");
const start = source.indexOf("let stage='read-original'");
const end = source.indexOf("`,\n    { base: f.base, png:", start);
assert.ok(start >= 0 && end > start);
const execute = new (Object.getPrototypeOf(async function () {}).constructor)("tab", "context", source.slice(start, end));

for (const scenario of ["backup-denied", "write-denied", "restore-denied", "known-empty-backup"]) {
  test(`native clipboard fixture preserves the original failure and restores only its successful backup: ${scenario}`, async () => {
    const calls = [];
    const original = [{ entries: [{ mimeType: "text/plain", text: "private-original" }] }];
    let writes = 0;
    const tab = {
      cdp: { async send(method, params) {
        assert.equal(method, "Runtime.evaluate");
        assert.equal(params.userGesture, false);
        assert.doesNotMatch(params.expression, /requestPermission|clipboard\.(?:read|write)|\.focus\(/);
        return { result: { value: { realm: "main", hasFocus: false, visibility: "visible", secureContext: true, clipboardRead: "prompt", clipboardWrite: "granted" } } };
      } },
      clipboard: {
        async read() {
          calls.push("read");
          if (scenario === "backup-denied") throw Object.assign(new Error("primary read rejection"), { code: "PERMISSION_DENIED" });
          return scenario === "known-empty-backup" ? [] : original;
        },
        async write(items) {
          calls.push("write");
          if (++writes === 1) throw Object.assign(new Error("primary write rejection"), { code: "PERMISSION_DENIED" });
          assert.deepEqual(items, original);
          if (scenario === "restore-denied") throw Object.assign(new Error("secondary restore rejection"), { code: "INVALID_ARGUMENT" });
        },
        async writeText(value) { calls.push("writeText"); assert.equal(value, ""); },
      },
    };
    const result = await execute(tab, { input: { png: [1, 2, 3] } });
    assert.equal(result.failed.code, "PERMISSION_DENIED");
    assert.equal(result.failed.stage, scenario === "backup-denied" ? "read-original" : "write-mixed");
    assert.equal(result.clipboardSafety.backupRead, scenario !== "backup-denied");
    assert.equal(result.clipboardSafety.writeAttempted, scenario !== "backup-denied");
    assert.equal(result.clipboardSafety.restore.attempted, scenario !== "backup-denied");
    if (scenario === "backup-denied") {
      assert.deepEqual(calls, ["read"]);
      assert.equal(result.clipboardSafety.restore.succeeded, false);
    } else if (scenario === "known-empty-backup") {
      assert.deepEqual(calls, ["read", "write", "writeText"]);
      assert.equal(result.clipboardSafety.restore.succeeded, true);
    } else {
      assert.deepEqual(calls, ["read", "write", "write"]);
      assert.equal(result.clipboardSafety.restore.succeeded, scenario !== "restore-denied");
      if (scenario === "restore-denied") assert.equal(result.clipboardSafety.restore.error.message, "secondary restore rejection");
    }
    assert.equal(result.clipboardSafety.diagnostics.before.hasFocus, false);
    assert.equal(result.clipboardSafety.diagnostics.after.clipboardRead, "prompt");
    assert.doesNotMatch(JSON.stringify(result), /private-original/);
  });
}
