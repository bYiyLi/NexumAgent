import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, openSync, closeSync, readFileSync, writeFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { collectNativeCoverage } from "./collect-native-coverage.mjs";
import { nativeConfiguredEnvironment, nativeTestConfig, readNativeTestConfig } from "../test/helpers/native-config.mjs";

const packageRoot = fileURLToPath(new URL("../", import.meta.url));
const args = process.argv.slice(2);
assert.ok(args.length === 2 || args.length === 4 && args[2] === "--config", "Usage: node tools/run-native-coverage.mjs <observation|core|phase55|remote|interaction|latency|external|cancel|webmcp|system|lock> <absolute-output-directory> [--config /absolute/test.json]");
const [group, requestedDirectory] = args;
const configFile = args.length === 4 ? args[3] : undefined;
const configuration = configFile ? readNativeTestConfig(configFile) : nativeTestConfig([]);
assert.ok(path.isAbsolute(requestedDirectory));
const groups = {
  observation: ["native-semantic-observation.acceptance.mjs"],
  phase55: ["native-network.acceptance.mjs", "native-storage-diagnostics.acceptance.mjs", "native-visual-debugging.acceptance.mjs", "native-performance-audit.acceptance.mjs", "native-action-verification.acceptance.mjs"],
  remote: ["native-remote-connection.acceptance.mjs", "native-installation-connection.acceptance.mjs"],
  core: ["native.acceptance.mjs", "native-actions.acceptance.mjs", "native-capabilities.acceptance.mjs", "native-client.acceptance.mjs", "native-visual.acceptance.mjs", "native-lease-receipt.acceptance.mjs", "native-semantic-observation.acceptance.mjs", "native-shadow-locator.acceptance.mjs"],
  interaction: ["native-interaction-v2.acceptance.mjs"],
  latency: ["native-interaction-v2.acceptance.mjs"],
  external: ["native-sites.acceptance.mjs", "native-workspace.acceptance.mjs", "native-youtube.acceptance.mjs"],
  cancel: ["native-user-stop.acceptance.mjs"],
  webmcp: ["native-capabilities.acceptance.mjs", "native-webmcp.acceptance.mjs"],
  system: ["native-system-pointer.acceptance.mjs"],
  lock: ["native-screen-lock.acceptance.mjs"],
};
assert.ok(groups[group], "Select one explicit native group.");
assert.ok(path.isAbsolute(configuration.binary ?? ""), "Set the isolated browser binary explicitly.");
assert.equal(process.version, "v24.22.1", "Use the repository's exact Node runtime.");
mkdirSync(requestedDirectory, { recursive: true });
const directory = mkdtempSync(path.join(requestedDirectory, "run-"));
mkdirSync(path.join(directory, "traces"), { recursive: true });
const sourceHash = createHash("sha256");
for (const name of ["package.json", "implementation.json"]) sourceHash.update(name).update("\0").update(readFileSync(path.join(packageRoot, name))).update("\0");
for (const folder of ["browser-extension", "src", "test", "tools"]) {
  const visit = relative => {
    for (const item of readdirSync(path.join(packageRoot, relative), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const entry = path.join(relative, item.name);
      if (item.isDirectory()) visit(entry);
      else if (/\.(?:mjs|js|ts|json|swift)$/.test(item.name)) sourceHash.update(entry.split(path.sep).join("/")).update("\0").update(readFileSync(path.join(packageRoot, entry))).update("\0");
    }
  };
  visit(folder);
}
const effectiveConfiguration = { ...configuration, coverageDir: path.join(directory, "traces"), webmcpTesting: group === "webmcp" || configuration.webmcpTesting };
const filter = group === "webmcp" ? "WebMCP" : group === "latency" ? "^native V2 pointer latency records comparable foreground and background samples$" : null;
const generatedConfig = path.join(directory, "native-config.json");
if (configFile) writeFileSync(generatedConfig, JSON.stringify(effectiveConfiguration, null, 2) + "\n");
writeFileSync(path.join(directory, "source.json"), JSON.stringify({ sourceSha256: sourceHash.digest("hex"), group, filter, configuration: { mode: configFile ? "json" : "legacy-environment", ...effectiveConfiguration }, files: groups[group], platform: process.platform, arch: process.arch, node: process.version }, null, 2) + "\n");
const output = openSync(path.join(directory, "events.jsonl"), "w"), errors = openSync(path.join(directory, "stderr.log"), "w");
let result;
try {
  if (configFile) {
    // Explicit argv enters each isolated node:test process. Private Agent
    // variables remain filtered; JSON mode never creates NEXUM_* variables.
    const environment = nativeConfiguredEnvironment();
    result = spawnSync(process.execPath, [fileURLToPath(new URL("native-configured-runner.mjs", import.meta.url)), generatedConfig, filter ?? "", ...groups[group].map(file => path.join(packageRoot, "test", file))], { cwd: packageRoot, env: environment, stdio: ["ignore", output, errors] });
  } else {
    const options = ["--experimental-vm-modules", "--test", "--test-concurrency=1", "--test-timeout=300000", `--test-reporter=${fileURLToPath(new URL("native-coverage-reporter.mjs", import.meta.url))}`];
    if (filter) options.push("--test-name-pattern=" + filter);
    result = spawnSync(process.execPath, [...options, ...groups[group].map(file => "test/" + file)], { cwd: packageRoot, env: { ...process.env, NEXUM_BROWSER_NATIVE_COVERAGE_DIR: path.join(directory, "traces"), ...(group === "webmcp" ? { NEXUM_BROWSER_WEBMCP_TESTING: "1" } : {}) }, stdio: ["ignore", output, errors] });
  }
} finally {
  closeSync(output);
  closeSync(errors);
}
const report = collectNativeCoverage(directory, packageRoot);
report.source = JSON.parse(readFileSync(path.join(directory, "source.json"), "utf8"));
writeFileSync(path.join(directory, "report.json"), JSON.stringify(report, null, 2) + "\n");
const reportSha256 = createHash("sha256").update(readFileSync(path.join(directory, "report.json"))).digest("hex");
console.log(JSON.stringify({ directory, reportSha256, exitCode: result.status, groupStatus: result.status === 0 ? "passed" : "failed", statuses: report.statuses, failedCases: report.failedCases.map(({ file, name }) => ({ file, name })), memberNotObserved: report.memberNotObserved.map(({ id, target }) => ({ id, target })) }));
process.exitCode = result.status ?? 1;
