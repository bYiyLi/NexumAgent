import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";

const keys = new Set(["binary", "headful", "minimizeUI", "coverageDir", "webmcpTesting", "coreDist", "keepNative", "publicFixtures", "remoteTls"]);
const publicKinds = { docs: "document", sheet: "spreadsheets", slides: "presentation", youtube: null };

function remoteTls(value) {
  if (value === undefined) return undefined;
  assert.ok(value && typeof value === "object" && !Array.isArray(value), "remoteTls must explicitly select the isolated Linux test tools.");
  assert.deepEqual(Object.keys(value).sort(), ["certutil", "openssl"]);
  for (const name of ["certutil", "openssl"]) {
    assert.ok(typeof value[name] === "string" && path.isAbsolute(value[name]), `remoteTls.${name} must be an explicit absolute executable path.`);
    assert.ok(statSync(value[name]).isFile(), `remoteTls.${name} must select an actual tool file.`);
  }
  return Object.freeze({ ...value });
}

function publicFixtures(value = {}) {
  assert.ok(value && typeof value === "object" && !Array.isArray(value), "publicFixtures must be an object.");
  const fixtures = {};
  for (const [kind, fixture] of Object.entries(value)) {
    assert.ok(Object.hasOwn(publicKinds, kind), `Unknown public fixture: ${kind}`);
    assert.ok(fixture && typeof fixture === "object" && !Array.isArray(fixture), "A public fixture must contain url and expected.");
    assert.deepEqual(Object.keys(fixture).sort(), ["expected", "url"]);
    assert.ok(typeof fixture.url === "string" && fixture.url.length <= 2048, "A public fixture URL must be bounded text.");
    assert.ok(typeof fixture.expected === "string" && fixture.expected.length >= 1 && fixture.expected.length <= 256 && fixture.expected.trim().length > 0, "A public fixture expected value must contain 1..256 characters.");
    const url = new URL(fixture.url);
    assert.equal(url.protocol, "https:");
    assert.equal(url.username + url.password + url.port + url.hash, "", "Public fixtures cannot contain credentials, alternate ports or fragments.");
    if (kind === "youtube") {
      assert.equal(url.hostname, "www.youtube.com");
      assert.equal(url.pathname, "/watch");
      assert.equal(url.searchParams.size, 1);
      assert.match(url.searchParams.get("v") ?? "", /^[A-Za-z0-9_-]{11}$/);
    } else {
      assert.equal(url.hostname, "docs.google.com");
      assert.match(url.pathname, new RegExp(`^/${publicKinds[kind]}/d/[A-Za-z0-9_-]+/edit$`));
      assert.equal(url.search, "");
    }
    fixtures[kind] = Object.freeze({ url: fixture.url, expected: fixture.expected });
  }
  return Object.freeze(fixtures);
}

export function nativeConfiguredEnvironment(environment = process.env) {
  return Object.fromEntries(Object.entries(environment).filter(([name]) => !name.startsWith("NEXUM_")));
}

export function readNativeTestConfig(file) {
  assert.ok(typeof file === "string" && path.isAbsolute(file), "The native test config must be an explicit absolute JSON path.");
  const input = JSON.parse(readFileSync(file, "utf8"));
  assert.ok(input && typeof input === "object" && !Array.isArray(input), "Native test configuration must be a JSON object.");
  for (const key of Object.keys(input)) assert.ok(keys.has(key), `Unknown native test configuration key: ${key}`);
  assert.ok(typeof input.binary === "string" && path.isAbsolute(input.binary), "Set an explicit absolute isolated browser binary.");
  assert.ok(statSync(input.binary).isFile(), "The selected isolated browser binary must be an actual file.");
  for (const key of ["headful", "minimizeUI", "webmcpTesting", "keepNative"]) if (input[key] !== undefined) assert.equal(typeof input[key], "boolean", `${key} must be boolean.`);
  assert.ok(input.minimizeUI !== true || input.headful === true, "minimizeUI requires an explicitly headful native browser.");
  for (const key of ["coverageDir", "coreDist"]) if (input[key] !== undefined) assert.ok(typeof input[key] === "string" && path.isAbsolute(input[key]), `${key} must be an absolute path.`);
  if (input.coreDist !== undefined) assert.ok(statSync(path.join(input.coreDist, "index.js")).isFile(), "coreDist must contain the actual built index.js.");
  return Object.freeze({ headful: false, minimizeUI: false, webmcpTesting: false, keepNative: false, ...input,
    publicFixtures: publicFixtures(input.publicFixtures), remoteTls: remoteTls(input.remoteTls) });
}

export function nativeTestConfig(argv = process.argv.slice(2), environment = process.env) {
  const flags = argv.flatMap((value, index) => value === "--native-config" ? [index] : []);
  assert.ok(flags.length <= 1, "Select at most one explicit native test config.");
  if (flags.length) return readNativeTestConfig(argv[flags[0] + 1]);
  // Legacy local CLI compatibility. JSON mode never reads or writes these keys.
  const legacyPublic = {};
  for (const [kind, suffix] of Object.entries({ docs: "DOC", sheet: "SHEET", slides: "SLIDES", youtube: "YOUTUBE" })) {
    const url = environment[`NEXUM_BROWSER_PUBLIC_${suffix}_URL`], expected = environment[`NEXUM_BROWSER_PUBLIC_${suffix}_TEXT`];
    if (url || expected) legacyPublic[kind] = { url, expected };
  }
  const headful = environment.NEXUM_BROWSER_NATIVE_HEADFUL === "1", minimizeUI = environment.NEXUM_BROWSER_MINIMIZE_UI === "1";
  assert.ok(!minimizeUI || headful, "minimizeUI requires an explicitly headful native browser.");
  return {
    binary: environment.NEXUM_BROWSER_NATIVE_BINARY,
    headful,
    minimizeUI,
    coverageDir: environment.NEXUM_BROWSER_NATIVE_COVERAGE_DIR,
    webmcpTesting: environment.NEXUM_BROWSER_WEBMCP_TESTING === "1",
    coreDist: environment.NEXUM_BROWSER_CORE_DIST,
    keepNative: environment.NEXUM_BROWSER_KEEP_NATIVE === "1",
    publicFixtures: legacyPublic,
  };
}
