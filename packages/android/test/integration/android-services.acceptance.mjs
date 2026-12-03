import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import path from "node:path";
import {
  AndroidAdbDriver,
  deviceSerial,
} from "../../dist/drivers/android-adb/index.js";
import { AndroidDeviceServices } from "../../dist/drivers/android-adb/services.js";

// 安装负例只派发一次真实 ADB --pkg 请求。Node 服务的实参绑定由契约测试覆盖。
// 本脚本在进程内核对平台错误，输出只保留结果，避免泄露动态设备地址和安装路径。
const companionApp = "com.nexum.mobile.companion";
const fixtureApp = "com.nexum.mobile.testapp";
const report = { checks: [], cleanup: [] };
let stage = "validate-input";
let primaryFailure;
let adb;
let serial;
let sandbox;
let canonicalSandbox;
let marker;
let owner;
let sandboxCreated = false;
let sandboxCreationAttempted = false;
const ownedFiles = [];

function failure(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}
function safeCode(error) {
  return typeof error?.code === "string" &&
    /^[A-Z][A-Z0-9_]{0,95}$/.test(error.code)
    ? error.code
    : "ACCEPTANCE_FAILED";
}
function context(name) {
  stage = name;
  return {
    deadline: Date.now() + 30_000,
    operationId: `phase56-services-${name}`,
  };
}
function hash(data) {
  return createHash("sha256").update(data).digest("hex");
}

async function installedSnapshot(appId) {
  const output = (
    await adb.runner.shell(
      serial,
      ["pm", "path", appId],
      context("read-owned-apk-paths"),
    )
  ).toString("utf8");
  const lines = output.split(/\r?\n/).filter(Boolean);
  assert.ok(
    lines.length > 0,
    "The owned Android package must already be installed",
  );
  const snapshot = [];
  for (const line of lines.sort()) {
    assert.ok(
      line.startsWith("package:/"),
      "Android must return an installed APK path",
    );
    const apkPath = line.slice(8);
    assert.ok(
      !/[\x00-\x1f\x7f]/.test(apkPath),
      "The owned APK path must be valid",
    );
    const checksum = (
      await adb.runner.shell(
        serial,
        ["sha256sum", "--", apkPath],
        context("hash-owned-installed-apk"),
      )
    )
      .toString("utf8")
      .slice(0, 64);
    assert.match(
      checksum,
      /^[a-f0-9]{64}$/,
      "Android must return the installed APK hash",
    );
    snapshot.push({ path: apkPath, sha256: checksum });
  }
  return snapshot;
}

function guardedInstall(adbPath, apkPath) {
  stage = "platform-guarded-install";
  return new Promise((resolve, reject) => {
    const child = spawn(
      adbPath,
      ["-s", serial, "install", "--pkg", companionApp, "-r", apkPath],
      {
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const stdout = [];
    const stderr = [];
    let bytes = 0;
    let pendingFailure;
    const stop = (code) => {
      pendingFailure ??= failure(
        code,
        "The guarded Android installation did not return a bounded result",
      );
      child.kill("SIGKILL");
    };
    const timer = setTimeout(() => stop("INSTALL_RECEIPT_TIMEOUT"), 30_000);
    const collect = (destination, chunk) => {
      bytes += chunk.length;
      if (bytes > 2 * 1024 * 1024) stop("INSTALL_OUTPUT_LIMIT");
      else destination.push(chunk);
    };
    child.stdout.on("data", (chunk) => collect(stdout, chunk));
    child.stderr.on("data", (chunk) => collect(stderr, chunk));
    child.once("error", () => {
      pendingFailure ??= failure(
        "ADB_INSTALL_START_FAILED",
        "The configured ADB executable could not run",
      );
    });
    child.once("close", (exitCode, signal) => {
      clearTimeout(timer);
      if (pendingFailure) reject(pendingFailure);
      else
        resolve({
          exitCode,
          signal,
          stdout: Buffer.concat(stdout).toString("utf8"),
          stderr: Buffer.concat(stderr).toString("utf8"),
        });
    });
  });
}

async function cleanupOwnSandbox() {
  if (!sandboxCreationAttempted) return;
  const cleanupContext = () => ({
    deadline: Date.now() + 10_000,
    operationId: "phase56-services-cleanup",
  });
  try {
    const currentRoot = (
      await adb.runner.shell(
        serial,
        ["realpath", "-e", sandbox],
        cleanupContext(),
      )
    )
      .toString("utf8")
      .trim();
    if (canonicalSandbox !== undefined)
      assert.equal(
        currentRoot,
        canonicalSandbox,
        "Cleanup must retain the original task-owned directory",
      );
    const currentOwner = (
      await adb.runner.shell(serial, ["cat", marker], cleanupContext())
    ).toString("utf8");
    assert.equal(
      currentOwner,
      owner,
      "Cleanup requires the task ownership marker",
    );
    canonicalSandbox = currentRoot;
  } catch (error) {
    report.cleanup.push({
      check: "sandbox-ownership",
      passed: false,
      code: safeCode(error),
    });
    return;
  }
  for (const file of ownedFiles) {
    try {
      await adb.runner.shell(
        serial,
        ["rm", "-f", "--", file],
        cleanupContext(),
        true,
      );
    } catch (error) {
      report.cleanup.push({
        check: "owned-file-removal",
        passed: false,
        code: safeCode(error),
      });
    }
  }
  try {
    const entries = (
      await adb.runner.shell(
        serial,
        [
          "find",
          canonicalSandbox,
          "-mindepth",
          "1",
          "-maxdepth",
          "1",
          "-print0",
        ],
        cleanupContext(),
      )
    )
      .toString("utf8")
      .split("\0")
      .filter(Boolean);
    assert.deepEqual(
      entries,
      [path.posix.join(canonicalSandbox, path.posix.basename(marker))],
      "Cleanup preserves unexpected entries and the ownership marker",
    );
    await adb.runner.shell(
      serial,
      ["rm", "--", marker],
      cleanupContext(),
      true,
    );
    // rmdir fails if an unexpected entry remains. It never removes unrelated content.
    await adb.runner.shell(
      serial,
      ["rmdir", "--", canonicalSandbox],
      cleanupContext(),
      true,
    );
    await adb.runner.shell(
      serial,
      [
        "sh",
        "-c",
        'test ! -e "$1" && test ! -L "$1"',
        "nexum-services-cleanup",
        sandbox,
      ],
      cleanupContext(),
    );
    report.cleanup.push({ check: "task-owned-sandbox-removed", passed: true });
  } catch (error) {
    report.cleanup.push({
      check: "task-owned-sandbox-removed",
      passed: false,
      code: safeCode(error),
    });
  }
}

try {
  const adbPath = process.env.NEXUM_ANDROID_ADB;
  const testApk = process.env.NEXUM_ANDROID_TEST_APK;
  assert.ok(
    adbPath && path.isAbsolute(adbPath),
    "Set NEXUM_ANDROID_ADB to the approved absolute ADB executable path",
  );
  assert.ok(
    testApk && path.isAbsolute(testApk),
    "Set NEXUM_ANDROID_TEST_APK to the owned test Activity APK absolute path",
  );
  assert.ok(
    (await stat(testApk)).isFile(),
    "The owned test APK must be a regular file",
  );
  assert.ok(
    testApk.endsWith(".apk"),
    "The owned test APK must have the APK extension",
  );
  adb = new AndroidAdbDriver({ adbPath });
  const devices = (await adb.discover(context("discover-device"))).filter(
    (device) => device.status === "online",
  );
  const selected = process.env.NEXUM_ANDROID_DEVICE_ID
    ? devices.find(
        (device) => device.id === process.env.NEXUM_ANDROID_DEVICE_ID,
      )
    : devices.length === 1
      ? devices[0]
      : undefined;
  assert.ok(selected, "Select one approved online Android test device");
  serial = deviceSerial(selected.id);
  const apps = new AndroidDeviceServices({ adbPath, allowedDeviceRoots: [] });
  const installed = await apps.listApps(
    { deviceId: selected.id, includeSystem: true },
    context("list-apps"),
  );
  for (const appId of [companionApp, fixtureApp]) {
    assert.ok(
      installed.some((app) => app.id === appId),
      "Both owned Android packages must be installed",
    );
    assert.equal(
      (
        await apps.appInfo(
          { deviceId: selected.id, appId },
          context("read-owned-app-info"),
        )
      ).id,
      appId,
    );
  }
  report.checks.push({ check: "owned-app-list-and-info", passed: true });

  const before = await Promise.all([
    installedSnapshot(companionApp),
    installedSnapshot(fixtureApp),
  ]);
  let installResult;
  let installFailure;
  try {
    installResult = await guardedInstall(adbPath, testApk);
  } catch (error) {
    installFailure = error;
  }
  // An unsuccessful dispatched request keeps conservative unknown-effect semantics.
  report.installEffect = "unknown";
  let after;
  try {
    after = await Promise.all([
      installedSnapshot(companionApp),
      installedSnapshot(fixtureApp),
    ]);
  } catch (error) {
    report.packageReadbackFailure = { stage, code: safeCode(error) };
    throw installFailure ?? error;
  }
  stage = "verify-platform-guard-and-installed-packages";
  assert.deepEqual(
    after,
    before,
    "The guarded install must preserve both owned package paths and APK hashes",
  );
  report.checks.push({
    check: "both-installed-package-paths-and-hashes-preserved",
    passed: true,
  });
  if (installFailure) throw installFailure;
  assert.ok(
    installResult.exitCode !== null && installResult.exitCode !== 0,
    "The platform must reject the mismatching APK identity",
  );
  assert.equal(
    installResult.signal,
    null,
    "The platform rejection must have a complete process receipt",
  );
  const platformFailure = installResult.stderr;
  assert.ok(
    /INSTALL_FAILED_INVALID_APK/.test(platformFailure),
    "The platform must report APK validation failure",
  );
  assert.ok(
    platformFailure.includes(companionApp) &&
      platformFailure.includes(fixtureApp),
    "The platform must identify the expected and actual owned package names",
  );
  assert.ok(
    /inconsistent|mismatch|does not match/i.test(platformFailure),
    "The platform must report an APK package identity mismatch",
  );
  report.checks.push({
    check: "real-platform-pkg-identity-guard-rejected",
    passed: true,
    nodeArgumentBindingEvidence: "android-services.test.mjs",
  });

  owner = randomUUID();
  sandbox = `/sdcard/Download/nexum-phase56-${owner}`;
  marker = `${sandbox}/.nexum-acceptance-owner`;
  sandboxCreationAttempted = true;
  await adb.runner.shell(
    serial,
    [
      "sh",
      "-c",
      'test ! -e "$1" && test ! -L "$1" && mkdir -- "$1" && printf %s "$3" > "$2"',
      "nexum-services-sandbox",
      sandbox,
      marker,
      owner,
    ],
    context("create-exclusive-sandbox"),
    true,
  );
  sandboxCreated = true;
  canonicalSandbox = (
    await adb.runner.shell(
      serial,
      ["realpath", "-e", sandbox],
      context("resolve-owned-sandbox"),
    )
  )
    .toString("utf8")
    .trim();
  assert.ok(
    canonicalSandbox.startsWith("/"),
    "Android must resolve the task-owned directory",
  );
  const files = new AndroidDeviceServices({
    adbPath,
    allowedDeviceRoots: [sandbox],
  });
  const directory = { deviceId: selected.id, path: sandbox };
  const initial = await files.listFiles(directory, context("list-new-sandbox"));
  assert.equal(initial.truncated, false);
  assert.deepEqual(
    initial.items.map((file) => file.name),
    [".nexum-acceptance-owner"],
  );
  const samples = [
    { name: "binary;literal.bin", data: new Uint8Array([0, 10, 13, 128, 255]) },
    {
      name: "验收 空格'与符号&.txt",
      data: new TextEncoder().encode("Nexum 自有文件验收\nUnicode ✓"),
    },
  ];
  for (const sample of samples) {
    const target = { deviceId: selected.id, path: `${sandbox}/${sample.name}` };
    ownedFiles.push(target.path);
    const upload = await files.uploadFile(
      { ...target, data: sample.data },
      context("upload-owned-sample"),
    );
    assert.equal(upload.sha256, hash(sample.data));
    const download = await files.downloadFile(
      target,
      context("download-owned-sample"),
    );
    assert.deepEqual(download.data, sample.data);
    assert.equal(download.sha256, upload.sha256);
  }
  const listing = await files.listFiles(
    directory,
    context("list-uploaded-samples"),
  );
  assert.equal(listing.truncated, false);
  assert.deepEqual(
    listing.items.map((file) => file.name).sort(),
    [".nexum-acceptance-owner", ...samples.map((sample) => sample.name)].sort(),
  );
  for (const sample of samples)
    await files.deleteFile(
      { deviceId: selected.id, path: `${sandbox}/${sample.name}` },
      context("delete-owned-sample"),
    );
  const remaining = await files.listFiles(
    directory,
    context("verify-owned-samples-removed"),
  );
  assert.deepEqual(
    remaining.items.map((file) => file.name),
    [".nexum-acceptance-owner"],
  );
  report.checks.push({
    check: "real-node-scoped-file-crud-and-sha256",
    passed: true,
    samples: samples.length,
    binaryAndUnicode: true,
  });
} catch (error) {
  primaryFailure = { stage, code: safeCode(error) };
} finally {
  await cleanupOwnSandbox();
}
if (primaryFailure) report.failure = primaryFailure;
if (sandboxCreationAttempted)
  report.exclusiveSandboxCreationConfirmed = sandboxCreated;
report.passed = !primaryFailure && report.cleanup.every((item) => item.passed);
console.log(JSON.stringify(report));
if (!report.passed) process.exitCode = 1;
