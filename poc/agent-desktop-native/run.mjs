import { spawnSync } from "node:child_process";
import { Worker } from "node:worker_threads";
import { createRequire } from "node:module";
import { mkdtemp, mkdir, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const agentRoot = path.resolve(here, "../..");
const packageJson = path.join(agentRoot, "package.json");
const require = createRequire(packageJson);
const koffiEntry = require.resolve("koffi");
const koffiPackage = JSON.parse(await readFile(path.join(path.dirname(koffiEntry), "package.json"), "utf8"));
const expectedCommit = "43d839c169979447d3f2773193fc99e41ee7fcde";
const expectedTag = "v1.4.0";
const repoUrl = "https://github.com/vercel-labs/agent-desktop.git";
const keep = process.argv.includes("--keep");
const report = { environment: {}, builds: {}, tests: {}, abi: {}, ffi: {}, helper: {}, commandRuntime: {}, limitations: [] };
let tempRoot;
let success = false;

function assert(condition, message) {
  if (!condition) throw new Error(message);
}
function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    timeout: options.timeout ?? 900000,
    cwd: options.cwd,
    env: options.env ?? process.env,
  });
  if (result.error) throw result.error;
  return { code: result.status ?? 0, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}
function shellQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}
function runShell(command, cwd, env = {}) {
  const prefix = Object.entries(env).map(([key, value]) => key + "=" + shellQuote(value)).join(" ");
  const full = (prefix ? prefix + " " : "") + "RUSTUP_AUTO_INSTALL=0 CARGO_TERM_COLOR=never " + command;
  const result = run("bash", ["-lc", full], { cwd, timeout: 900000 });
  if (result.code !== 0) {
    throw new Error(command + " failed (" + result.code + ")\n" + result.stdout.slice(-12000) + "\n" + result.stderr.slice(-12000));
  }
  return result;
}
function testSummary(result) {
  const text = result.stdout + "\n" + result.stderr;
  const matches = [...text.matchAll(/test result: ok\. (\d+) passed; (\d+) failed; (\d+) ignored;/g)];
  return matches.reduce((total, match) => ({
    passed: total.passed + Number(match[1]),
    failed: total.failed + Number(match[2]),
    ignored: total.ignored + Number(match[3]),
    targets: total.targets + 1,
  }), { passed: 0, failed: 0, ignored: 0, targets: 0 });
}
async function runWorkers(libPath, stateRoot) {
  const shared = new SharedArrayBuffer(4);
  const workerUrl = new URL("./worker.mjs", import.meta.url);
  function start(role, workerEnv) {
    return new Promise((resolve, reject) => {
      const worker = new Worker(workerUrl, {
        workerData: { role, shared, workerEnv, libPath, packageJson },
      });
      worker.once("message", resolve);
      worker.once("error", reject);
      worker.once("exit", code => {
        if (code !== 0) reject(new Error("Native Worker exited with code " + code));
      });
    });
  }
  const [writer, reader] = await Promise.all([
    start("writer", "/worker-js-only"),
    start("reader", null),
  ]);
  return { writer, reader };
}
function runHelper(helperPath, extraEnv = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(AGENT_DESKTOP_(PERMISSION|CURSOR|MACOS_HELPER)|NEXUM_.*HELPER)/.test(key)) delete env[key];
  }
  Object.assign(env, extraEnv, { AGENT_DESKTOP_MACOS_HELPER_PATH: helperPath });
  const result = run(helperPath, [], { cwd: path.dirname(helperPath), timeout: 15000, env });
  return { code: result.code, stdout: result.stdout, stderr: result.stderr };
}
async function sourceEnvNames(root, relativePath) {
  const source = await readFile(path.join(root, relativePath), "utf8");
  return [...new Set([...source.matchAll(/"((?:AGENT_DESKTOP|NEXUM|AD)_[A-Z0-9_]+)"/g)].map(match => match[1]))];
}

try {
  assert(process.platform === "darwin" && process.arch === "arm64", "P0-0 harness currently validates macOS arm64 only.");
  assert(process.version === "v24.22.1", "Run this POC with Nexum Node Host 24.22.1; current Node is " + process.version);
  assert(koffiPackage.version === "3.3.8", "Expected Koffi 3.3.8, found " + koffiPackage.version);
  report.environment.node = process.version;
  report.environment.nodeExecutable = process.execPath;
  report.environment.koffi = koffiPackage.version;
  report.environment.platform = process.platform + "-" + process.arch;

  tempRoot = await mkdtemp(path.join(os.tmpdir(), "nexum-agent-desktop-p0-0-"));
  const upstreamRoot = path.join(tempRoot, "agent-desktop");
  const clone = run("git", ["clone", "--depth", "1", "--branch", expectedTag, repoUrl, upstreamRoot], { cwd: tempRoot, timeout: 300000 });
  assert(clone.code === 0, "Could not clone pinned upstream: " + clone.stderr);
  const commit = run("git", ["rev-parse", "HEAD"], { cwd: upstreamRoot });
  assert(commit.code === 0 && commit.stdout.trim() === expectedCommit, "Upstream commit mismatch: " + commit.stdout.trim());
  report.environment.upstream = { repository: repoUrl, tag: expectedTag, commit: commit.stdout.trim() };

  const toolchain = runShell("rustc --version && cargo --version && rustup show active-toolchain && xcrun --show-sdk-path --sdk macosx", upstreamRoot);
  report.environment.toolchain = toolchain.stdout.trim().split("\n");
  const patchPath = path.join(here, "patches/p0-0-upstream-spike.patch");
  const checkPatch = run("git", ["apply", "--check", patchPath], { cwd: upstreamRoot });
  assert(checkPatch.code === 0, "POC spike patch does not apply cleanly: " + checkPatch.stderr);
  const applyPatch = run("git", ["apply", patchPath], { cwd: upstreamRoot });
  assert(applyPatch.code === 0, "Could not apply POC spike patch: " + applyPatch.stderr);

  const buildFfi = runShell("cargo build --profile release-ffi -p agent-desktop-ffi", upstreamRoot);
  const buildHelper = runShell("cargo build --profile release-ffi -p agent-desktop-macos --bin agent-desktop-macos-helper", upstreamRoot);
  const libPath = path.join(upstreamRoot, "target/release-ffi/libagent_desktop_ffi.dylib");
  const helperPath = path.join(upstreamRoot, "target/release-ffi/agent-desktop-macos-helper");
  await stat(libPath);
  await stat(helperPath);
  report.builds.ffi = { success: true, artifact: libPath, tail: (buildFfi.stdout + buildFfi.stderr).slice(-3000) };
  report.builds.helper = { success: true, artifact: helperPath, tail: (buildHelper.stdout + buildHelper.stderr).slice(-3000) };

  const ffiTests = runShell("cargo test --profile release-ffi -p agent-desktop-ffi --features stub-adapter", upstreamRoot);
  const cliTests = runShell("cargo test --profile release-ffi -p agent-desktop --bin agent-desktop", upstreamRoot);
  const macosTests = runShell(
    "cargo test --profile release-ffi -p agent-desktop-macos --lib -- --test-threads=1 --skip a_token_whose_element_has_no_open_window_is_stale",
    upstreamRoot,
    { NEXUM_POC_HELPER_PATH: helperPath },
  );
  report.tests.ffi = testSummary(ffiTests);
  report.tests.cli = testSummary(cliTests);
  report.tests.macos = testSummary(macosTests);
  const ffiTestOutput = ffiTests.stdout + "\n" + ffiTests.stderr;
  const cliTestOutput = cliTests.stdout + "\n" + cliTests.stderr;
  const macosTestOutput = macosTests.stdout + "\n" + macosTests.stderr;
  report.commandRuntime = {
    libraryLinkNoCycle: ffiTestOutput.includes("ffi_can_link_cli_package_as_shared_runtime_library_without_cycle"),
    jsonArgsParserCoversCliCommands: cliTestOutput.includes("every_cli_subcommand_is_known_to_batch_parser"),
  };
  report.helper.identityAndSpawnTestPassed = macosTestOutput.includes("nexum_poc_shared_resolver_spawns_helper_not_node_host");
  assert(report.commandRuntime.libraryLinkNoCycle, "FFI-to-CLI library link POC did not run.");
  assert(report.commandRuntime.jsonArgsParserCoversCliCommands, "CLI JSON Args parser coverage test did not run.");
  assert(report.helper.identityAndSpawnTestPassed, "Shared Helper Identity/Spawn test did not run.");
  assert(report.tests.ffi.failed === 0 && report.tests.ffi.passed > 0, "FFI test suite failed.");
  assert(report.tests.cli.failed === 0 && report.tests.cli.passed > 0, "CLI test suite failed.");
  assert(report.tests.macos.failed === 0 && report.tests.macos.passed > 0, "macOS test suite failed.");

  const header = await readFile(path.join(upstreamRoot, "crates/ffi/include/agent_desktop.h"), "utf8");
  const declared = [...new Set([...header.matchAll(/\b(ad_[A-Za-z0-9_]+)\s*\(/g)].map(match => match[1]))];
  const nm = run("nm", ["-gU", path.join(upstreamRoot, "target/release-ffi/libagent_desktop_ffi.dylib")], { cwd: upstreamRoot });
  assert(nm.code === 0, "nm could not inspect Native Library: " + nm.stderr);
  const exported = [...new Set([...nm.stdout.matchAll(/\b_?(ad_[A-Za-z0-9_]+)$/gm)].map(match => match[1]))];
  const missing = declared.filter(symbol => !exported.includes(symbol));
  const unexpected = exported.filter(symbol => !declared.includes(symbol));
  report.abi = {
    headerFunctions: declared.length,
    exportedFunctions: exported.length,
    missing,
    unexpected,
    panicTestSymbolExported: exported.includes("ad_test_panic_boundary"),
  };
  assert(declared.length === 90, "Unexpected C Header declaration count: " + declared.length);
  assert(exported.length === 89, "Expected 89 production exports, found " + exported.length);
  assert(JSON.stringify(missing) === JSON.stringify(["ad_test_panic_boundary"]), "Unexpected missing C ABI symbols: " + missing.join(", "));
  assert(unexpected.length === 0, "Unexpected extra ad_* exports: " + unexpected.join(", "));

  const fileLibrary = run("file", [path.join(upstreamRoot, "target/release-ffi/libagent_desktop_ffi.dylib")], { cwd: upstreamRoot });
  const fileHelper = run("file", [helperPath], { cwd: upstreamRoot });
  const dependencies = run("otool", ["-L", path.join(upstreamRoot, "target/release-ffi/libagent_desktop_ffi.dylib")], { cwd: upstreamRoot });
  report.builds.nativeFormat = { library: fileLibrary.stdout.trim(), helper: fileHelper.stdout.trim(), dependencies: dependencies.stdout.trim() };
  assert(fileLibrary.stdout.includes("arm64"), "Native Library is not arm64.");
  assert(fileHelper.stdout.includes("arm64"), "Helper binary is not arm64.");

  const helperProbe = runHelper(helperPath, { NEXUM_POC_HELPER_PROBE: "1" });
  const permissionMarkers = await sourceEnvNames(upstreamRoot, "crates/macos/src/system/permissions/permission_helper.rs");
  const cursorMarkers = await sourceEnvNames(upstreamRoot, "crates/macos/src/system/cursor_overlay/child.rs");
  const clipboardMarkers = await sourceEnvNames(upstreamRoot, "crates/macos/src/input/clipboard/clipboard_helper_entry.rs");
  const invalidEnvironment = markers => Object.fromEntries(markers.map(name => [name, "invalid"]));
  const permissionInvalid = runHelper(helperPath, invalidEnvironment(permissionMarkers));
  const cursorInvalid = runHelper(helperPath, invalidEnvironment(cursorMarkers));
  const clipboardInvalid = runHelper(helperPath, invalidEnvironment(clipboardMarkers));
  report.helper = {
    path: helperPath,
    probe: helperProbe,
    permissionInvalid,
    cursorInvalid,
    clipboardInvalid,
    protocolMarkerNames: { permission: permissionMarkers, cursorOverlay: cursorMarkers, clipboard: clipboardMarkers },
    identityAndSpawnTestPassed: true,
  };
  assert(helperProbe.code === 0 && helperProbe.stdout.trim() === helperPath, "Helper probe did not execute the Helper image.");
  assert(permissionInvalid.code === 2 && permissionInvalid.stdout.trim().length > 0, "Permission Helper invalid request did not fail closed.");
  assert(cursorInvalid.code === 1, "Cursor Overlay Helper invalid marker did not fail closed.");
  assert(clipboardInvalid.code === 2, "Clipboard Helper invalid mode did not fail closed.");

  const stateRoot = path.join(tempRoot, "state/agent-desktop");
  await mkdir(stateRoot, { recursive: true, mode: 0o700 });
  const previousStateRoot = process.env.AGENT_DESKTOP_HOME;
  process.env.AGENT_DESKTOP_HOME = stateRoot;
  const workerResult = await runWorkers(libPath, stateRoot);
  if (previousStateRoot === undefined) delete process.env.AGENT_DESKTOP_HOME;
  else process.env.AGENT_DESKTOP_HOME = previousStateRoot;
  report.ffi = workerResult;
  const writer = workerResult.writer;
  const reader = workerResult.reader;
  const checks = {
    abi7: writer.abi === 7 && reader.abi === 7,
    init: writer.initOk === 0 && reader.initOk === 0,
    tlsWriter: writer.writerErrorCode === -10 && writer.writerErrorAfterSuccess === -10,
    tlsReaderIsolation: reader.readerInitialErrorCode === 0 && reader.readerErrorAfterInit === 0,
    memoryFree: writer.versionFreeLoops === 1000,
    structLayout: writer.dragSizeReported === String(writer.dragSizeKoffi),
    workerEnvironment: writer.jsEnvAfter === "/worker-js-only" && writer.cGetenvAfterWorkerMutation === stateRoot,
    rustEnvironment: writer.rustStateRoot === stateRoot && writer.statusOk === true,
    adapterLifecycle: writer.adapterCreated === true && writer.adapterDestroyed === true,
    nullAdapterError: writer.nullAdapterStatus === -10 && writer.nullAdapterErrorCode === -10,
  };
  report.ffi.checks = checks;
  report.ffi.permissionState = writer.permissionResult;
  assert(Object.values(checks).every(Boolean), "One or more Native Worker/Koffi checks failed.");

  report.limitations.push("Accessibility and Screen Recording actions were not invoked; current macOS permissions are reported by ad_check_permissions and no permission prompt was opened.");
  report.limitations.push("One upstream macOS test requiring a real Accessibility-authorized target process was filtered out: a_token_whose_element_has_no_open_window_is_stale.");
  report.limitations.push("This POC validates macOS arm64 only; Windows/Linux native builds and real desktop sessions remain later phase work.");
  report.limitations.push("The Command Runtime POC proves acyclic FFI-to-CLI library linkage and existing JSON Args parsing; it does not implement the production shared dispatcher.");
  report.limitations.push("The Helper path spike uses the existing AGENT_DESKTOP_MACOS_HELPER_PATH contract; production ad_set_helper_directory remains P0-1 implementation work.");

  success = true;
  console.log(JSON.stringify({ success: true, report, retainedTempSource: keep ? tempRoot : null }, null, 2));
} catch (error) {
  console.error(JSON.stringify({ success: false, error: String(error), retainedTempSource: tempRoot }, null, 2));
  process.exitCode = 1;
} finally {
  if (tempRoot && success && !keep) await rm(tempRoot, { recursive: true, force: true });
}
