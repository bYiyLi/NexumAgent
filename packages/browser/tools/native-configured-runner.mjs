import assert from "node:assert/strict";
import path from "node:path";
import { run } from "node:test";
import nativeCoverageReporter from "./native-coverage-reporter.mjs";
import { readNativeTestConfig } from "../test/helpers/native-config.mjs";

const [configFile, filter, ...files] = process.argv.slice(2);
readNativeTestConfig(configFile);
assert.ok(files.length && files.every(file => path.isAbsolute(file)), "Select explicit absolute native test files.");
const events = run({
  files,
  concurrency: 1,
  timeout: 300000,
  argv: ["--native-config", configFile],
  execArgv: ["--experimental-vm-modules"],
  ...(filter ? { testNamePatterns: [new RegExp(filter)] } : {}),
});
events.on("test:fail", () => { process.exitCode = 1; });
for await (const line of nativeCoverageReporter(events)) process.stdout.write(line);
