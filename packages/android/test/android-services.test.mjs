import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { AndroidDeviceServices } from "../dist/drivers/android-adb/services.js";
import {
  deviceId,
  quoteShellArgument,
} from "../dist/drivers/android-adb/process.js";
import { deviceGeneration, deviceLockKey } from "../dist/core/locks.js";

const id = deviceId("test-device:5555");
const root = "/sdcard/Nexum";
const canonicalRoot = "/storage/emulated/0/Nexum";

async function fixture(t, rules = []) {
  const directory = await mkdtemp(
    path.join(tmpdir(), "nexum-mobile-services-test-"),
  );
  t.after(() => rm(directory, { recursive: true, force: true }));
  const executable = path.join(directory, "adb.cjs");
  const log = path.join(directory, "calls.jsonl");
  await writeFile(
    executable,
    `#!/usr/bin/env node\nconst fs=require('node:fs'); const args=process.argv.slice(2); fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(args)+'\\n'); const rules=${JSON.stringify(rules)}; const rule=rules.find(rule=>JSON.stringify(args).includes(rule.match)); if(!rule)process.exit(31);if(rule.delay)setTimeout(()=>{process.stdout.write(Buffer.from(rule.stdout??'',rule.encoding??'utf8'));process.exit(rule.exit??0);},rule.delay);else{process.stdout.write(Buffer.from(rule.stdout??'',rule.encoding??'utf8'));process.exit(rule.exit??0);}`,
    { mode: 0o755 },
  );
  return {
    services: new AndroidDeviceServices({
      adbPath: executable,
      allowedDeviceRoots: [root],
    }),
    executable,
    calls: async () =>
      (await readFile(log, "utf8").catch(() => ""))
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
  };
}
function canonicalRules(
  file = "report.txt",
  resolved = `${canonicalRoot}/${file}`,
) {
  return [
    { match: `'realpath' '-e' '${root}'`, stdout: `${canonicalRoot}\n` },
    { match: `'realpath' '-e' '${root}/${file}'`, stdout: `${resolved}\n` },
  ];
}

test("Android file configuration excludes filesystem root and invalid transfer budgets", () => {
  assert.throws(
    () =>
      new AndroidDeviceServices({ adbPath: "/adb", allowedDeviceRoots: ["/"] }),
    { code: "MOBILE_INVALID_ARGUMENT" },
  );
  assert.throws(
    () =>
      new AndroidDeviceServices({
        adbPath: "/adb",
        allowedDeviceRoots: ["/sdcard/../data"],
      }),
    { code: "MOBILE_INVALID_ARGUMENT" },
  );
  assert.throws(
    () =>
      new AndroidDeviceServices({
        adbPath: "/adb",
        allowedDeviceRoots: [root],
        maxTransferBytes: 0,
      }),
    { code: "MOBILE_INVALID_ARGUMENT" },
  );
});

test("traversal, similarly named sibling roots and writes to the allowed root are rejected before ADB", async (t) => {
  const f = await fixture(t);
  for (const devicePath of [
    "/sdcard/Nexum/../private",
    "/sdcard/Nexum-other/file",
    "/data/file",
    "/sdcard/Nexum/a\nfile",
  ]) {
    await assert.rejects(
      f.services.downloadFile({ deviceId: id, path: devicePath }),
    );
  }
  await assert.rejects(f.services.deleteFile({ deviceId: id, path: root }), {
    code: "MOBILE_PATH_DENIED",
  });
  assert.deepEqual(await f.calls(), []);
});

test("resolved Android symlinks outside allowed root are rejected before read or mutation", async (t) => {
  const f = await fixture(t, canonicalRules("report.txt", "/data/private.txt"));
  await assert.rejects(
    f.services.downloadFile({ deviceId: id, path: `${root}/report.txt` }),
    { code: "MOBILE_PATH_DENIED" },
  );
  assert.equal((await f.calls()).length, 2);
});

test("binary download uses a quoted remote command and verifies exact length and sha256", async (t) => {
  const filename = "a;touch pwn.txt";
  const bytes = Buffer.from([0, 10, 13, 255, 128]);
  const hash = createHash("sha256").update(bytes).digest("hex");
  const target = `${canonicalRoot}/${filename}`;
  const f = await fixture(t, [
    ...canonicalRules(filename),
    { match: "'stat'", stdout: `regular file:${bytes.length}\n` },
    { match: "exec-out", stdout: bytes.toString("base64"), encoding: "base64" },
    { match: "'sha256sum'", stdout: `${hash}  ignored-name\n` },
  ]);
  const grants = [];
  const result = await f.services.downloadFile(
    { deviceId: id, path: `${root}/${filename}` },
    { authorize: (target) => grants.push(target) },
  );
  assert.deepEqual(Buffer.from(result.data), bytes);
  assert.equal(result.sha256, hash);
  const read = (await f.calls()).find((args) => args.includes("exec-out"));
  assert.deepEqual(read, [
    "-s",
    "test-device:5555",
    "exec-out",
    ["cat", target].map(quoteShellArgument).join(" "),
  ]);
  assert.ok(
    grants.some(
      (target) =>
        target.type === "connection" && target.access === "files.read",
    ),
  );
  assert.ok(
    grants.some(
      (target) => target.type === "resource" && target.value.endsWith(filename),
    ),
  );
});

test("changed downloaded contents fail hash verification", async (t) => {
  const f = await fixture(t, [
    ...canonicalRules(),
    { match: "'stat'", stdout: "regular file:3\n" },
    { match: "exec-out", stdout: "abc" },
    { match: "'sha256sum'", stdout: `${"0".repeat(64)}  file\n` },
  ]);
  await assert.rejects(
    f.services.downloadFile({ deviceId: id, path: `${root}/report.txt` }),
    { code: "MOBILE_FILE_CHANGED" },
  );
});

test("package and permission strings cannot inject Android shell syntax", async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    f.services.launchApp({ deviceId: id, appId: "com.example;touch /tmp/pwn" }),
    { code: "MOBILE_INVALID_ARGUMENT" },
  );
  await assert.rejects(
    f.services.setPermission({
      deviceId: id,
      appId: "com.example",
      permission: "android.permission.CAMERA;id",
      granted: true,
    }),
    { code: "MOBILE_INVALID_ARGUMENT" },
  );
  await assert.rejects(
    f.services.openDeepLink({ deviceId: id, uri: "javascript:alert(1)" }),
    { code: "MOBILE_INVALID_ARGUMENT" },
  );
  assert.deepEqual(await f.calls(), []);
});

test("permission state mismatch after dispatch preserves unknown effect and invalidates prior generation", async (t) => {
  const f = await fixture(t, [
    { match: "'am' 'get-current-user'", stdout: "0\n" },
    { match: "'pm' 'grant'", stdout: "" },
    {
      match: "'dumpsys' 'package'",
      stdout:
        "    User 0: installed=true\n      runtime permissions:\n        android.permission.CAMERA: granted=false, flags=[]\n",
    },
  ]);
  const key = deviceLockKey("test-device:5555");
  const before = deviceGeneration(key);
  await assert.rejects(
    f.services.setPermission({
      deviceId: id,
      appId: "com.example",
      permission: "android.permission.CAMERA",
      granted: true,
    }),
    { code: "MOBILE_PERMISSION_CHANGE_FAILED", effect: "unknown" },
  );
  assert.ok(deviceGeneration(key) > before);
  assert.equal((await f.calls()).length, 3);
});

test("application list supports Android system package and excludes raw dumpsys from info", async (t) => {
  const f = await fixture(t, [
    { match: "'pm' 'list'", stdout: "package:android\npackage:com.example\n" },
    {
      match: "'dumpsys'",
      stdout:
        "Package [com.example] (123):\n versionCode=12 minSdk=30\n versionName=1.2\n userData=private\n",
    },
  ]);
  assert.deepEqual(
    await f.services.listApps({ deviceId: id, includeSystem: true }),
    [{ id: "android" }, { id: "com.example" }],
  );
  assert.deepEqual(
    await f.services.appInfo({ deviceId: id, appId: "com.example" }),
    { id: "com.example", version: "1.2", versionCode: "12" },
  );
});

test("pre-dispatch cancellation does not launch ADB", async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    f.services.stopApp(
      { deviceId: id, appId: "com.example" },
      { signal: AbortSignal.abort() },
    ),
    { code: "MOBILE_CANCELLED", effect: "no_effect" },
  );
  assert.deepEqual(await f.calls(), []);
});

test("upload stages random remote file, verifies digest and atomically replaces only the requested file", async (t) => {
  const data = Buffer.from("Nexum upload");
  const sha256 = createHash("sha256").update(data).digest("hex");
  const f = await fixture(t, [
    { match: `'realpath' '-e' '${root}'`, stdout: `${canonicalRoot}\n` },
    { match: "'sh' '-c'", stdout: "" },
    { match: '"push"', stdout: "1 file pushed\n" },
    { match: "'sha256sum'", stdout: `${sha256}  file\n` },
    { match: "'mv' '-fT'", stdout: "" },
    { match: "'rm' '-f'", stdout: "" },
  ]);
  const result = await f.services.uploadFile({
    deviceId: id,
    path: `${root}/report.txt`,
    data,
  });
  assert.deepEqual(result, {
    path: `${canonicalRoot}/report.txt`,
    size: data.length,
    sha256,
  });
  const calls = await f.calls();
  const push = calls.find((args) => args.includes("push"));
  assert.match(
    push.at(-1),
    /^\/storage\/emulated\/0\/Nexum\/\.nexum-upload-[a-f0-9-]+$/,
  );
  await assert.rejects(readFile(push.at(-2)), { code: "ENOENT" });
  assert.ok(calls.some((args) => args.at(-1).startsWith("'mv' '-fT' '--'")));
  assert.ok(calls.at(-1).at(-1).includes("'rm' '-f' '--'"));
});

test("upload hash failure attempts scoped remote cleanup without final rename", async (t) => {
  const f = await fixture(t, [
    { match: `'realpath' '-e' '${root}'`, stdout: `${canonicalRoot}\n` },
    { match: "'sh' '-c'", stdout: "" },
    { match: '"push"', stdout: "" },
    { match: "'sha256sum'", stdout: `${"0".repeat(64)}  file\n` },
    { match: "'rm' '-f'", stdout: "" },
  ]);
  await assert.rejects(
    f.services.uploadFile({
      deviceId: id,
      path: `${root}/report.txt`,
      data: new Uint8Array([1, 2]),
    }),
    { code: "MOBILE_FILE_CHANGED", effect: "unknown" },
  );
  const calls = await f.calls();
  assert.ok(calls.at(-1).at(-1).includes("'rm' '-f' '--'"));
  assert.ok(!calls.some((args) => args.at(-1).includes("'mv'")));
});

test("APK identity is bound in the platform installation request even when the expected app already exists", async (t) => {
  const f = await fixture(t, [
    {
      match: '"install"',
      stdout:
        "Failure [INSTALL_FAILED_INVALID_APK: specified package com.example.a inconsistent with com.example.b]\n",
      exit: 1,
    },
    {
      match: "'dumpsys' 'package' 'com.example.a'",
      stdout: "Package [com.example.a] (123):\n versionName=existing\n",
    },
  ]);
  const apkPath = path.join(path.dirname(f.executable), "other.apk");
  await writeFile(apkPath, new Uint8Array([0x50, 0x4b, 3, 4]));
  await assert.rejects(
    f.services.installApp({
      deviceId: id,
      apkPath,
      packageId: "com.example.a",
      replace: true,
    }),
    { code: "MOBILE_ADB_FAILED", effect: "unknown" },
  );
  const calls = await f.calls();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], [
    "-s",
    "test-device:5555",
    "install",
    "--pkg",
    "com.example.a",
    "-r",
    await realpath(apkPath),
  ]);
});

test("successful APK installation retains its package guard and verifies that package", async (t) => {
  const f = await fixture(t, [
    { match: '"install"', stdout: "Success\n" },
    {
      match: "'dumpsys' 'package' 'com.example'",
      stdout:
        "Package [com.example] (123):\n versionCode=2 minSdk=30\n versionName=0.2\n",
    },
  ]);
  const apkPath = path.join(path.dirname(f.executable), "test.apk");
  await writeFile(apkPath, new Uint8Array([0x50, 0x4b, 3, 4]));
  assert.deepEqual(
    await f.services.installApp({
      deviceId: id,
      apkPath,
      packageId: "com.example",
    }),
    { id: "com.example", version: "0.2", versionCode: "2" },
  );
  assert.deepEqual((await f.calls())[0], [
    "-s",
    "test-device:5555",
    "install",
    "--pkg",
    "com.example",
    await realpath(apkPath),
  ]);
});

test("custom deep links use explicit scheme and package authority accepted by the Core URL boundary", async (t) => {
  const f = await fixture(t, [
    { match: "'am' 'start'", stdout: "Status: ok\n" },
  ]);
  const grants = [];
  const authorize = (target) => {
    if (target.type === "url") {
      assert.ok(["http:", "https:"].includes(new URL(target.value).protocol));
    }
    grants.push(target);
  };
  const result = await f.services.openDeepLink(
    {
      deviceId: id,
      uri: "nexum-test://screen/items?name=a%26b",
      appId: "com.example",
    },
    { authorize },
  );
  assert.equal(result.dispatched, true);
  assert.ok(!grants.some((target) => target.type === "url"));
  assert.ok(
    grants.some(
      (target) =>
        target.type === "connection" &&
        target.access === "apps.deeplink.nexum-test",
    ),
  );
  assert.ok(
    grants.some(
      (target) =>
        target.type === "resource" &&
        target.value === `android-app:${id}:com.example` &&
        target.access === "apps.deeplink.nexum-test",
    ),
  );
  assert.ok((await f.calls())[0].at(-1).endsWith("'-p' 'com.example'"));
});

test("unbound custom deep links and dangerous URI schemes reject before dispatch", async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    f.services.openDeepLink({ deviceId: id, uri: "custom://path" }),
    { code: "MOBILE_INVALID_ARGUMENT" },
  );
  for (const uri of [
    "intent://screen#Intent;scheme=custom;end",
    "shell://input",
    "file:///data/private",
    "javascript:alert(1)",
    "https://user:pass@example.com/",
  ]) {
    await assert.rejects(
      f.services.openDeepLink({ deviceId: id, uri, appId: "com.example" }),
      { code: "MOBILE_INVALID_ARGUMENT" },
    );
  }
  assert.deepEqual(await f.calls(), []);
});

test("HTTP deep links retain ordinary URL authorization", async (t) => {
  const f = await fixture(t, [
    { match: "'am' 'start'", stdout: "Status: ok\n" },
  ]);
  const grants = [];
  await f.services.openDeepLink(
    { deviceId: id, uri: "https://example.com/path" },
    {
      authorize: (target) => {
        if (target.type === "url")
          assert.ok(
            ["http:", "https:"].includes(new URL(target.value).protocol),
          );
        grants.push(target);
      },
    },
  );
  assert.ok(
    grants.some(
      (target) =>
        target.type === "url" && target.value === "https://example.com/path",
    ),
  );
  assert.ok(
    grants.some(
      (target) =>
        target.type === "connection" && target.access === "apps.deeplink.https",
    ),
  );
});

test("launch resolves the owned non-DEFAULT launcher and starts its explicit component", async (t) => {
  const f = await fixture(t, [
    {
      match: "'cmd' 'package' 'resolve-activity'",
      stdout:
        "priority=0 preferredOrder=0 match=0x108000 specificIndex=-1 isDefault=false\ncom.example/.TestActivity\n",
    },
    {
      match: "'am' 'start'",
      stdout:
        "Starting: Intent { cmp=com.example/.TestActivity }\nStatus: ok\n",
    },
  ]);
  const grants = [];
  const result = await f.services.launchApp(
    { deviceId: id, appId: "com.example" },
    { authorize: (target) => grants.push(target) },
  );
  assert.equal(result.dispatched, true);
  const calls = await f.calls();
  assert.equal(calls.length, 2);
  assert.ok(
    calls[0]
      .at(-1)
      .includes(
        "'resolve-activity' '--brief' '-a' 'android.intent.action.MAIN' '-c' 'android.intent.category.LAUNCHER' '-p' 'com.example'",
      ),
  );
  assert.equal(
    calls[1].at(-1),
    "'am' 'start' '-W' '-n' 'com.example/.TestActivity'",
  );
  assert.equal(
    grants.filter(
      (target) =>
        target.type === "connection" && target.access === "apps.launch",
    ).length,
    3,
  );
});

test("missing, ambiguous, foreign and malformed launcher components do not dispatch or invalidate observations", async (t) => {
  for (const resolution of [
    "No activity found\n",
    "com.example/.First\ncom.example/.Second\n",
    "com.other/.MainActivity\n",
    "com.example/.Main;touch\n",
    "com.example/.Main Activity\n",
    "com.example/../Main\n",
  ]) {
    const f = await fixture(t, [
      { match: "'resolve-activity'", stdout: resolution },
    ]);
    const generation = deviceGeneration(deviceLockKey("test-device:5555"));
    await assert.rejects(
      f.services.launchApp({ deviceId: id, appId: "com.example" }),
      { code: "MOBILE_APP_LAUNCH_UNAVAILABLE", effect: "no_effect" },
    );
    assert.equal((await f.calls()).length, 1);
    assert.equal(
      deviceGeneration(deviceLockKey("test-device:5555")),
      generation,
    );
  }
});

test("launcher rechecks current authority after resolution and before dispatch", async (t) => {
  const f = await fixture(t, [
    { match: "'resolve-activity'", stdout: "com.example/.MainActivity\n" },
  ]);
  let checks = 0;
  const generation = deviceGeneration(deviceLockKey("test-device:5555"));
  await assert.rejects(
    f.services.launchApp(
      { deviceId: id, appId: "com.example" },
      {
        authorize: (target) => {
          if (target.type === "connection" && ++checks === 3)
            throw Object.assign(new Error("Revoked"), {
              code: "PERMISSION_DENIED",
            });
        },
      },
    ),
    { code: "PERMISSION_DENIED" },
  );
  assert.equal((await f.calls()).length, 1);
  assert.equal(deviceGeneration(deviceLockKey("test-device:5555")), generation);
});
