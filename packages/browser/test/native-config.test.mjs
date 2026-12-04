import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { nativeConfiguredEnvironment, nativeTestConfig, readNativeTestConfig } from "./helpers/native-config.mjs";

test("public fixture JSON admits only explicit bounded Google Workspace and YouTube sources", t => {
  const root = mkdtempSync(path.join(tmpdir(), "nexum-public-fixtures-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "public.json");
  const fixtures = {
    docs: { url: "https://docs.google.com/document/d/1RVbtvklXUg9QCNvMT0r-1qDwJNeQFGoTCOD1Ur9mDa4/edit", expected: "Guest View MPArch Migration" },
    sheet: { url: "https://docs.google.com/spreadsheets/d/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms/edit", expected: "Alexandra" },
    slides: { url: "https://docs.google.com/presentation/d/1gqK9F4lGAY3TZudAtdcxzMQNEE7PcuQrGu83No3l0lw/edit", expected: "Headless Chrome" },
    youtube: { url: "https://www.youtube.com/watch?v=M7lc1UVf-VE", expected: "YouTube" },
  };
  const write = publicFixtures => writeFileSync(file, JSON.stringify({ binary: process.execPath, publicFixtures }));
  write(fixtures);
  const config = nativeTestConfig(["--native-config", file], { NEXUM_BROWSER_PUBLIC_DOC_URL: "https://never-selected.invalid/", NEXUM_BROWSER_PUBLIC_DOC_TEXT: "private legacy value" });
  assert.deepEqual(config.publicFixtures, fixtures);
  assert.equal(Object.isFrozen(config.publicFixtures.docs), true);
  for (const invalid of [
    { docs: { ...fixtures.docs, url: fixtures.docs.url.replace("https:", "http:") } },
    { docs: { ...fixtures.docs, url: fixtures.docs.url.replace("docs.google.com", "docs.google.com.evil.invalid") } },
    { docs: { ...fixtures.docs, url: fixtures.docs.url.replace("docs.google.com", "docs.google.com:444") } },
    { docs: { ...fixtures.docs, url: fixtures.docs.url.replace("https://", "https://user:secret@") } },
    { docs: { ...fixtures.docs, url: fixtures.docs.url + "?token=secret" } },
    { docs: { ...fixtures.docs, url: fixtures.docs.url + "#fragment" } },
    { docs: { ...fixtures.docs, url: fixtures.docs.url.replace("/document/", "/spreadsheets/") } },
    { docs: { ...fixtures.docs, expected: "" } },
    { docs: { ...fixtures.docs, expected: "x".repeat(257) } },
    { docs: { ...fixtures.docs, environment: { SECRET: "denied" } } },
    { youtube: { ...fixtures.youtube, url: fixtures.youtube.url + "&v=M7lc1UVf-VE" } },
    { youtube: { ...fixtures.youtube, url: fixtures.youtube.url + "&token=secret" } },
    { arbitrarySite: fixtures.docs },
  ]) { write(invalid); assert.throws(() => readNativeTestConfig(file)); }
  assert.deepEqual(nativeTestConfig([], { NEXUM_BROWSER_PUBLIC_DOC_URL: fixtures.docs.url, NEXUM_BROWSER_PUBLIC_DOC_TEXT: fixtures.docs.expected }).publicFixtures.docs, fixtures.docs);
});

test("explicit native test JSON rejects unknown keys and relative or invalid paths without environment fallback", t => {
  const root = mkdtempSync(path.join(tmpdir(), "nexum-native-config-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "test.json");
  const write = value => writeFileSync(file, JSON.stringify(value));
  write({ binary: process.execPath, headful: true, coverageDir: path.join(root, "coverage"), webmcpTesting: false, keepNative: false });
  const configured = nativeTestConfig(["--native-config", file], { NEXUM_BROWSER_NATIVE_BINARY: "/never-selected", NEXUM_BROWSER_WEBMCP_TESTING: "1" });
  assert.equal(configured.binary, process.execPath);
  assert.equal(configured.headful, true);
  assert.equal(configured.webmcpTesting, false);
  assert.equal(Object.isFrozen(configured), true);
  for (const invalid of [
    { binary: process.execPath, unknown: "denied" },
    { binary: process.execPath, NEXUM_BROWSER_NATIVE_BINARY: "denied" },
    { binary: "relative/chrome" },
    { binary: process.execPath, coverageDir: "relative" },
    { binary: process.execPath, headful: "1" },
    { binary: process.execPath, coreDist: root },
  ]) { write(invalid); assert.throws(() => readNativeTestConfig(file)); }
  assert.throws(() => nativeTestConfig(["--native-config", file, "--native-config", file]), /at most one/);
  assert.throws(() => readNativeTestConfig("relative.json"), /absolute JSON path/);
  assert.deepEqual(nativeTestConfig([], { NEXUM_BROWSER_NATIVE_BINARY: "/legacy/chrome", NEXUM_BROWSER_NATIVE_HEADFUL: "1" }).headful, true);
});

test("Remote native TLS configuration permits only explicit test tool paths", t => {
  const root = mkdtempSync(path.join(tmpdir(), "nexum-native-remote-config-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "test.json");
  const write = remoteTls => writeFileSync(file, JSON.stringify({ binary: process.execPath, remoteTls }));
  write({ openssl: process.execPath, certutil: process.execPath });
  assert.deepEqual(readNativeTestConfig(file).remoteTls, { openssl: process.execPath, certutil: process.execPath });
  assert.equal(Object.isFrozen(readNativeTestConfig(file).remoteTls), true);
  for (const invalid of [null, [], {}, { openssl: process.execPath },
    { openssl: process.execPath, certutil: "relative" },
    { openssl: root, certutil: process.execPath },
    { openssl: process.execPath, certutil: process.execPath, ignoreCertificateErrors: true },
    { openssl: process.execPath, certutil: process.execPath, home: root }]) {
    write(invalid);
    assert.throws(() => readNativeTestConfig(file));
  }
});

test("native minimize UI is an explicit headful JSON option and survives filtered subprocess configuration", t => {
  const root = mkdtempSync(path.join(tmpdir(), "nexum-native-minimize-config-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "test.json");
  const write = value => writeFileSync(file, JSON.stringify({ binary: process.execPath, ...value }));
  write({ headful: true, minimizeUI: true });
  assert.equal(nativeTestConfig(["--native-config", file], nativeConfiguredEnvironment()).minimizeUI, true);
  write({ headful: true }); assert.equal(readNativeTestConfig(file).minimizeUI, false);
  write({ minimizeUI: false }); assert.equal(readNativeTestConfig(file).minimizeUI, false);
  for (const invalid of [{ minimizeUI: true }, { headful: false, minimizeUI: true }, { headful: true, minimizeUI: "1" }]) {
    write(invalid); assert.throws(() => readNativeTestConfig(file));
  }
  assert.equal(nativeTestConfig([], { NEXUM_BROWSER_NATIVE_HEADFUL: "1", NEXUM_BROWSER_MINIMIZE_UI: "1" }).minimizeUI, true);
  assert.throws(() => nativeTestConfig([], { NEXUM_BROWSER_MINIMIZE_UI: "1" }), /headful/);
});

test("configured node:test subprocesses receive explicit argv and filters without any NEXUM variables", t => {
  const root = mkdtempSync(path.join(tmpdir(), "nexum-native-config-worker-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "test.json"), fixture = path.join(root, "configured.test.mjs");
  const coreDist = path.join(root, "core");
  mkdirSync(coreDist);
  writeFileSync(path.join(coreDist, "index.js"), "export {};\n");
  writeFileSync(file, JSON.stringify({ binary: process.execPath, headful: true, minimizeUI: true, coreDist, coverageDir: path.join(root, "coverage"), publicFixtures: { docs: { url: "https://docs.google.com/document/d/public-fixture/edit", expected: "Public test evidence" } } }));
  writeFileSync(fixture, `import test from 'node:test';import assert from 'node:assert/strict';import {nativeTestConfig} from ${JSON.stringify(new URL("./helpers/native-config.mjs", import.meta.url).href)};
test('explicit config reaches isolated test',()=>{const config=nativeTestConfig();assert.equal(config.binary,process.execPath);assert.equal(config.headful,true);assert.equal(config.minimizeUI,true);assert.equal(config.coreDist,${JSON.stringify(coreDist)});assert.equal(config.publicFixtures.docs.expected,'Public test evidence');assert.ok(process.argv.includes('--native-config'));assert.equal(Object.keys(process.env).some(name=>name.startsWith('NEXUM_')),false);});
test('excluded case must not execute',()=>{throw Error('The actual name filter was ignored');});\n`);
  const environment = nativeConfiguredEnvironment({ ...process.env, NEXUM_BROWSER_NATIVE_BINARY: "/must-not-enter-child", NEXUM_PRIVATE_TEST: "must-not-enter-child" });
  // This test launches a fresh outer runner, rather than another child of the
  // current unit runner. NODE_TEST_CONTEXT belongs only to the existing child.
  delete environment.NODE_TEST_CONTEXT;
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("../tools/native-configured-runner.mjs", import.meta.url)), file, "explicit config reaches", fixture], { env: environment, encoding: "utf8", timeout: 15000 });
  assert.equal(run.status, 0, run.stderr + run.stdout);
  const events = run.stdout.trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
  assert.ok(events.some(event => event.name === "explicit config reaches isolated test" && event.status === "passed"), run.stderr + run.stdout);
  assert.ok(!events.some(event => event.status === "failed"));
});
