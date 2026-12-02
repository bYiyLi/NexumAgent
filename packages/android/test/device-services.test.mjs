import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { AndroidDeviceServices } from "../dist/drivers/android-adb/services.js";
import { deviceId } from "../dist/drivers/android-adb/process.js";

const device = { deviceId: deviceId("test-services-device") };
async function fixture(t, rules) {
  const root = await mkdtemp(path.join(tmpdir(), "nexum-device-services-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const executable = path.join(root, "adb.cjs");
  const log = path.join(root, "calls.jsonl");
  await writeFile(
    executable,
    `#!/usr/bin/env node\nconst fs=require('node:fs');const args=process.argv.slice(2);fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(args)+'\\n');const rule=${JSON.stringify(rules)}.find(rule=>JSON.stringify(args).includes(rule.match));if(!rule)process.exit(31);process.stdout.write(rule.stdout??'');process.exit(rule.exit??0);`,
    { mode: 0o755 },
  );
  return {
    services: new AndroidDeviceServices({
      adbPath: executable,
      allowedDeviceRoots: [],
    }),
    calls: async () =>
      (await readFile(log, "utf8").catch(() => ""))
        .split("\n")
        .filter(Boolean)
        .map((value) => JSON.parse(value)),
  };
}

test("health reports actual transport and keeps a failed probe unknown", async (t) => {
  const f = await fixture(t, [{ match: "get-state", stdout: "device\n" }]);
  const health = await f.services.health(device);
  assert.equal(health.status, "healthy");
  assert.equal(health.transportState, "online");
  const failed = await fixture(t, [{ match: "get-state", exit: 1 }]);
  const blocked = await failed.services.health(device);
  assert.equal(blocked.status, "blocked");
  assert.equal(blocked.transportState, "unknown");
  assert.equal(blocked.checks[0].code, "MOBILE_ADB_FAILED");
});

test("health preserves current authorization rejection and pre-call cancellation", async (t) => {
  const f = await fixture(t, []);
  await assert.rejects(
    f.services.health(device, {
      authorize: () => {
        throw Object.assign(new Error("Denied"), { code: "PERMISSION_DENIED" });
      },
    }),
    { code: "PERMISSION_DENIED" },
  );
  await assert.rejects(
    f.services.health(device, { signal: AbortSignal.abort() }),
    { code: "MOBILE_CANCELLED" },
  );
  assert.deepEqual(await f.calls(), []);
});

test("diagnose checks runtime, Android API and own Companion without exposing raw package paths", async (t) => {
  const f = await fixture(t, [
    { match: "get-state", stdout: "device\n" },
    { match: "'getprop' 'ro.build.version.sdk'", stdout: "33\n" },
    { match: "'pm' 'path'", stdout: "package:/data/app/own/base.apk\n" },
  ]);
  const report = await f.services.diagnose(device);
  assert.equal(report.status, "healthy");
  assert.deepEqual(
    report.checks.map((check) => check.id),
    ["adb.transport", "node.runtime", "android.api", "companion.installed"],
  );
  assert.ok(report.checks.every((check) => check.status === "pass"));
  assert.ok(!JSON.stringify(report).includes("/data/app"));
});

test("device time declares resolution and timezone requires a valid identifier", async (t) => {
  const f = await fixture(t, [
    { match: "'date' '+%s'", stdout: "1796198400\n" },
    { match: "'getprop' 'persist.sys.timezone'", stdout: "Asia/Shanghai\n" },
  ]);
  assert.deepEqual(await f.services.time(device), {
    epochMs: 1796198400000,
    resolutionMs: 1000,
    source: "android-adb",
  });
  assert.deepEqual(await f.services.timezone(device), {
    id: "Asia/Shanghai",
    source: "android-adb",
  });
  const invalid = await fixture(t, [
    { match: "'date'", stdout: "unknown\n" },
    { match: "'getprop'", stdout: "\n" },
  ]);
  await assert.rejects(invalid.services.time(device), {
    code: "MOBILE_TIME_UNAVAILABLE",
  });
  await assert.rejects(invalid.services.timezone(device), {
    code: "MOBILE_TIMEZONE_UNAVAILABLE",
  });
});

test("permissionState reads only the selected Android user", async (t) => {
  const f = await fixture(t, [
    { match: "'am' 'get-current-user'", stdout: "10\n" },
    {
      match: "'dumpsys'",
      stdout:
        "Package [com.example] (123):\n    User 0: installed=true\n      runtime permissions:\n        android.permission.POST_NOTIFICATIONS: granted=true\n    User 10: installed=true\n      runtime permissions:\n        android.permission.POST_NOTIFICATIONS: granted=false\n",
    },
  ]);
  assert.deepEqual(
    await f.services.permissionState({
      ...device,
      appId: "com.example",
      permission: "android.permission.POST_NOTIFICATIONS",
    }),
    {
      appId: "com.example",
      permission: "android.permission.POST_NOTIFICATIONS",
      userId: 10,
      granted: false,
    },
  );
});

test("custom deep-link resolution is package bound and deduplicates actual components", async (t) => {
  const f = await fixture(t, [
    {
      match: "'query-activities'",
      stdout:
        "2 activities found:\n  priority=0 isDefault=true\n  com.example/.MainActivity\n  com.example/.MainActivity\n",
    },
  ]);
  const grants = [];
  const result = await f.services.resolveDeepLink(
    { ...device, uri: "nexum-test://screen/item", appId: "com.example" },
    {
      authorize: (target) => {
        if (target.type === "url")
          throw new Error("Custom URI cannot enter the Core URL authority");
        grants.push(target);
      },
    },
  );
  assert.deepEqual(result, [
    {
      uri: "nexum-test://screen/item",
      appId: "com.example",
      activity: ".MainActivity",
      component: "com.example/.MainActivity",
    },
  ]);
  assert.ok(
    grants.some(
      (target) =>
        target.type === "resource" && target.value.endsWith(":com.example"),
    ),
  );
  assert.ok((await f.calls())[0].at(-1).endsWith("'-p' 'com.example'"));
});

test("resolution distinguishes no activities from unknown output and foreign components", async (t) => {
  const empty = await fixture(t, [
    { match: "'query-activities'", stdout: "No activities found\n" },
  ]);
  assert.deepEqual(
    await empty.services.resolveDeepLink({
      ...device,
      uri: "custom://item",
      appId: "com.example",
    }),
    [],
  );
  for (const output of [
    "Unknown command: query-activities\n",
    "com.foreign/.MainActivity\n",
    "com.example/.Main;command\n",
  ]) {
    const f = await fixture(t, [
      { match: "'query-activities'", stdout: output },
    ]);
    await assert.rejects(
      f.services.resolveDeepLink({
        ...device,
        uri: "custom://item",
        appId: "com.example",
      }),
      { code: "MOBILE_DEEP_LINK_RESOLUTION_UNKNOWN" },
    );
  }
});

test("deep-link credentials reject before ADB and are absent from error JSON", async (t) => {
  const f = await fixture(t, []);
  for (const uri of [
    "https://user:password@example.com",
    "https://example.com/?access_token=secret-value",
    "https://example.com/#access_token=secret-value",
  ]) {
    await assert.rejects(
      f.services.resolveDeepLink({ ...device, uri }),
      (error) =>
        error.code === "MOBILE_INVALID_ARGUMENT" &&
        !JSON.stringify(error).includes("secret-value"),
    );
  }
  assert.deepEqual(await f.calls(), []);
});

test("unknown deep-link dump shape remains unknown coverage without claiming an empty declaration set", async (t) => {
  const f = await fixture(t, [
    {
      match: "'dumpsys'",
      stdout: "Package [com.example] (123):\n  Android format not recognized\n",
    },
  ]);
  const result = await f.services.inspectDeepLinks({
    ...device,
    appId: "com.example",
  });
  assert.equal(result.coverage.complete, false);
  assert.ok(result.coverage.warnings[0].includes("unknown"));
  assert.deepEqual(result.schemes, []);
  assert.deepEqual(result.hosts, []);
});

test("missing runtime permission evidence remains unknown rather than becoming denied", async (t) => {
  const f = await fixture(t, [
    { match: "'am' 'get-current-user'", stdout: "0\n" },
    {
      match: "'dumpsys'",
      stdout:
        "Package [com.example] (123):\n    User 0: installed=true\n      runtime permissions:\n",
    },
  ]);
  await assert.rejects(
    f.services.permissionState({
      ...device,
      appId: "com.example",
      permission: "android.permission.POST_NOTIFICATIONS",
    }),
    { code: "MOBILE_PERMISSION_STATE_INVALID" },
  );
});

test("recognized scheme and host observations retain partial inspection coverage", async (t) => {
  const f = await fixture(t, [
    {
      match: "'dumpsys'",
      stdout:
        'Activity Resolver Table:\n  Schemes:\n    custom:\n      aabb com.example/.MainActivity filter 123\n        Action: "android.intent.action.VIEW"\n        Scheme: "custom"\n        Authority: "screen": -1\nReceiver Resolver Table:\n  Scheme: "foreign"\nPackages:\n  Package [com.example] (123):\n',
    },
  ]);
  const result = await f.services.inspectDeepLinks({
    ...device,
    appId: "com.example",
  });
  assert.deepEqual(result.schemes, ["custom"]);
  assert.deepEqual(result.hosts, ["screen"]);
  assert.equal(result.coverage.complete, false);
  assert.ok(result.coverage.warnings[0].includes("partial"));
});

test("Android 13 own-app resolver fixture exposes structured view filters and literal paths", async (t) => {
  // Captured from the own test package. Ephemeral hashes and unrelated package state are removed.
  const dump = await readFile(
    new URL("./fixtures/android13-own-deeplinks.txt", import.meta.url),
    "utf8",
  );
  const f = await fixture(t, [{ match: "'dumpsys'", stdout: dump }]);
  const result = await f.services.inspectDeepLinks({
    ...device,
    appId: "com.nexum.mobile.testapp",
  });
  assert.deepEqual(result.filters, [
    {
      component: "com.nexum.mobile.testapp/.FixtureActivity",
      actions: ["android.intent.action.VIEW"],
      categories: [
        "android.intent.category.DEFAULT",
        "android.intent.category.BROWSABLE",
      ],
      schemes: ["nexum-test"],
      authorities: [{ host: "fixture", port: null }],
      paths: [{ type: "literal", value: "/verify" }],
    },
  ]);
  assert.equal(result.coverage.complete, false);
});
