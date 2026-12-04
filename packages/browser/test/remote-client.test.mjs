import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import Ajv from "ajv";
import ts from "typescript";
import { fileURLToPath } from "node:url";
import { browserRoutes, createBrowserClient } from "../dist/client/index.js";
import { browserResultContract } from "../dist/extension/result-contracts.js";

const credentialId = "a".repeat(32);
const verifier = "b".repeat(64);
const publicUrl = "ws://203.0.113.10:29130/nexum-browser/remote/v1";
const status = {
  agent: { id: "agent-fixture", profile: "development" },
  enabled: false, publicUrl: null, publicUrls: [], activeUrls: [], portStart: 29130, portEnd: 29139, portCount: 10,
  port: null, activeUrl: null, publicPortEnd: null, listening: false,
  connectedBrowsers: 0, credentialCount: 0,
};
const credential = {
  id: credentialId, browserProfileId: "profile-fixture", label: "Muse",
  externalEnvironmentId: "bitbrowser-fixture", revision: 1,
  createdAt: "2026-12-03T00:00:00.000Z", updatedAt: "2026-12-03T00:00:00.000Z",
};
const installation = {
  id: "c".repeat(32), scope: "installation", agent: status.agent,
  revision: 2, createdAt: credential.createdAt, updatedAt: credential.updatedAt,
  endpoints: [publicUrl], portCount: 10, enabled: false, port: 29130,
  endpointMode: "automatic",
};
const remotePaths = ["remote.status", "remote.configure", "remote.credentials.register", "remote.credentials.list", "remote.credentials.revoke", "remote.installation.reset"];
function fixture(handlers = {}) {
  const calls = [], methods = Object.create(null);
  for (const route of browserRoutes) {
    const parts = route.path.split(".");
    let parent = methods;
    for (const part of parts.slice(0, -1)) parent = parent[part] ??= Object.create(null);
    parent[parts.at(-1)] = async input => {
      calls.push({ path: route.path, input });
      return handlers[route.path] ? handlers[route.path](input) : input;
    };
  }
  return { calls, client: createBrowserClient(methods) };
}

test("Remote SDK exposes frozen Agent-level facades and dispatches the six exact Node routes", async () => {
  const f = fixture({
    "remote.status": () => status,
    "remote.configure": input => ({ ...status, ...input }),
    "remote.credentials.register": () => credential,
    "remote.credentials.list": () => [credential, installation],
    "remote.installation.reset": () => installation,
    "remote.credentials.revoke": input => ({ ...input, revoked: true, closingBrowsers: 2, unconfirmedControls: true }),
  });
  assert.deepEqual(f.calls, [], "construction must remain cold");
  assert.ok(Object.isFrozen(f.client.remote));
  assert.ok(Object.isFrozen(f.client.remote.credentials));
  assert.ok(Object.isFrozen(f.client.remote.installation));
  assert.equal(await f.client.remote.status(), status);
  await f.client.remote.configure({ enabled: true, publicUrl, port: 29131, portCount: 10 });
  await f.client.remote.configure({ enabled: true, publicUrl: "203.0.113.10:29200", portCount: 3 });
  await f.client.remote.configure({ enabled: true, endpoints: [publicUrl] });
  await f.client.remote.configure({ enabled: false });
  assert.equal(await f.client.remote.credentials.register({
    id: credentialId, verifier, browserProfileId: "profile-fixture",
    label: "Muse", externalEnvironmentId: "bitbrowser-fixture",
  }), credential);
  assert.deepEqual(await f.client.remote.credentials.list(), [credential, installation]);
  assert.equal(await f.client.remote.installation.reset(), installation);
  assert.deepEqual(await f.client.remote.credentials.revoke(credentialId), {
    id: credentialId, revoked: true, closingBrowsers: 2, unconfirmedControls: true,
  });
  assert.deepEqual(await f.client.remote.credentials.revoke(installation.id), {
    id: installation.id, revoked: true, closingBrowsers: 2, unconfirmedControls: true,
  });
  assert.deepEqual(f.calls, [
    { path: "remote.status", input: {} },
    { path: "remote.configure", input: { enabled: true, publicUrl, port: 29131, portCount: 10 } },
    { path: "remote.configure", input: { enabled: true, publicUrl: "203.0.113.10:29200", portCount: 3 } },
    { path: "remote.configure", input: { enabled: true, endpoints: [publicUrl] } },
    { path: "remote.configure", input: { enabled: false } },
    { path: "remote.credentials.register", input: { id: credentialId, verifier, browserProfileId: "profile-fixture", label: "Muse", externalEnvironmentId: "bitbrowser-fixture" } },
    { path: "remote.credentials.list", input: {} },
    { path: "remote.installation.reset", input: {} },
    { path: "remote.credentials.revoke", input: { id: credentialId } },
    { path: "remote.credentials.revoke", input: { id: installation.id } },
  ]);
  assert.ok(f.calls.every(call => !Object.hasOwn(call.input, "target")), "Agent management must not be bound to a browser or tab");
});

test("Remote SDK snapshots public input without accepting raw credentials, hidden fields or accessors", async () => {
  const f = fixture();
  let getterCalls = 0;
  for (const input of [
    { enabled: true, publicUrl, token: "must-not-enter-the-route" },
    { enabled: true, publicUrls: [publicUrl] },
    { enabled: true, endpoints: [publicUrl], installation },
    { enabled: true, publicUrl, agentId: "substitution" },
    { enabled: true, publicUrl, portStart: 29130 },
    { enabled: true, publicUrl, activeUrl: publicUrl },
    Object.defineProperty({ enabled: true }, "publicUrl", { enumerable: true, get() { getterCalls++; return publicUrl; } }),
    { enabled: true, endpoints: Object.defineProperty([], "0", { enumerable: true, get() { getterCalls++; return publicUrl; } }) },
    Object.defineProperty({ enabled: true, publicUrl }, "portCount", { enumerable: true, get() { getterCalls++; return 10; } }),
  ]) await assert.rejects(f.client.remote.configure(input), { code: "INVALID_ARGUMENT" });
  for (const input of [
    { id: credentialId, verifier, browserProfileId: "profile-fixture", token: "raw" },
    Object.defineProperty({ id: credentialId, browserProfileId: "profile-fixture" }, "verifier", { enumerable: true, get() { getterCalls++; return verifier; } }),
  ]) await assert.rejects(f.client.remote.credentials.register(input), { code: "INVALID_ARGUMENT" });
  assert.equal(getterCalls, 0);
  assert.deepEqual(f.calls, []);
});

test("Remote managed schemas enforce bounded configuration and verifier registration", () => {
  const ajv = new Ajv({ strict: true });
  const validate = path => ajv.compile(browserRoutes.find(route => route.path === path).inputSchema);
  const configure = validate("remote.configure");
  assert.equal(configure({ enabled: false }), true);
  assert.equal(configure({ enabled: true, publicUrl, port: 1024 }), true);
  assert.equal(configure({ enabled: false, publicUrl, port: 65535, portCount: 1 }), true);
  for (const url of ["203.0.113.10:29130", "[2001:db8::1]:29130", "ws://203.0.113.10:29130", "ws://203.0.113.10:29130/",
    "wss://browser.example.test/nexum-browser/remote/v1"])
    assert.equal(configure({ enabled: true, publicUrl: url, portCount: 10 }), true, url);
  assert.equal(configure({ enabled: false, portCount: 1 }), true);
  assert.equal(configure({ enabled: true, endpoints: [publicUrl] }), true);
  assert.equal(configure({ enabled: false, endpoints: [publicUrl] }), true);
  assert.equal(configure({ enabled: true, endpoints: Array(16).fill(publicUrl) }), true);
  for (const invalid of [
    {}, { enabled: true }, { enabled: "false" }, { enabled: true, publicUrl: "" },
    { enabled: true, publicUrl, endpoints: [publicUrl] }, { enabled: false, publicUrl, endpoints: [publicUrl] },
    { enabled: true, endpoints: [] }, { enabled: false, endpoints: [] },
    { enabled: true, endpoints: Array(17).fill(publicUrl) },
    { enabled: true, endpoints: ["203.0.113.10:29130"] }, { enabled: true, endpoints: ["https://browser.example.test/"] },
    { enabled: true, endpoints: [null] }, { enabled: true, endpoints: ["a".repeat(2049)] },
    { enabled: true, publicUrls: [publicUrl] },
    { enabled: true, publicUrl, port: 1023 }, { enabled: true, publicUrl, port: 65536 },
    { enabled: true, publicUrl, portCount: 0 }, { enabled: true, publicUrl, portCount: 11 },
    { enabled: true, publicUrl, portCount: 1.5 }, { enabled: true, publicUrl, portCount: "10" },
    { enabled: false, token: "raw" }, { enabled: true, publicUrl: "a".repeat(2049) },
  ]) assert.equal(configure(invalid), false, JSON.stringify(invalid));
  const register = validate("remote.credentials.register");
  const valid = { id: credentialId, verifier, browserProfileId: "profile-fixture" };
  assert.equal(register(valid), true);
  for (const extra of [
    { id: "A".repeat(32) }, { id: "a".repeat(31) }, { verifier: "B".repeat(64) },
    { verifier: "b".repeat(63) }, { browserProfileId: "" }, { browserProfileId: "a".repeat(257) },
    { browserProfileId: "profile\nother" }, { label: "a".repeat(129) },
    { externalEnvironmentId: "a".repeat(257) }, { externalEnvironmentId: "id\0other" },
    { token: "raw" }, { agentId: "substitution" },
  ]) assert.equal(register({ ...valid, ...extra }), false, JSON.stringify(extra));
  assert.equal(validate("remote.credentials.revoke")({ id: credentialId }), true);
  assert.equal(validate("remote.credentials.revoke")({ id: "not-a-credential-id" }), false);
  assert.equal(validate("remote.status")({ token: "raw" }), false);
  assert.equal(validate("remote.credentials.list")({ includeVerifier: true }), false);
  assert.equal(validate("remote.installation.reset")({}), true);
  for (const invalid of [{ token: "raw" }, { id: installation.id }, { endpoints: [publicUrl] }])
    assert.equal(validate("remote.installation.reset")(invalid), false);
  assert.deepEqual(browserRoutes.filter(route => route.path.startsWith("remote.")).map(route => route.path), remotePaths);
});

test("Remote response contracts expose metadata and pending closure facts without token or verifier", () => {
  const ajv = new Ajv({ strict: true });
  const validate = path => ajv.compile(browserResultContract(path).outputSchema);
  for (const path of remotePaths) assert.ok(browserResultContract(path).description.startsWith(path + "："));
  const readStatus = validate("remote.status");
  assert.equal(readStatus(status), true);
  assert.equal(readStatus({ ...status, installation }), true);
  assert.equal(readStatus({ ...status, publicUrls: [publicUrl], activeUrls: [publicUrl] }), true);
  assert.equal(readStatus({ ...status, error: "REMOTE_CONFIGURATION_UNAVAILABLE" }), true);
  assert.equal(readStatus({ ...status, error: "REMOTE_LISTENER_UNAVAILABLE" }), true);
  assert.equal(readStatus({ ...status, enabled: true, listening: true, publicUrl,
    port: 29132, activeUrl: "ws://203.0.113.10:29132/nexum-browser/remote/v1", publicPortEnd: 29139 }), true);
  assert.equal(readStatus({ ...status, publicUrl: "wss://browser.example.test/nexum-browser/remote/v1", publicPortEnd: 452 }), true);
  for (const extra of [
    { token: "raw" }, { verifier }, { credentialCount: -1 },
    { publicUrls: ["203.0.113.10:29130"] }, { activeUrls: ["http://example.test/"] },
    { publicUrls: Array(17).fill(publicUrl) }, { activeUrls: Array(17).fill(publicUrl) },
    { installation: { ...installation, token: "raw" } }, { connectedBrowsers: -1 },
    { port: 0 }, { port: 65536 }, { portStart: 1023 }, { portEnd: 65536 }, { portCount: 0 }, { portCount: 11 },
    { activeUrl: "http://203.0.113.10:29130" }, { publicUrl: "203.0.113.10:29130" }, { publicPortEnd: 0 }, { publicPortEnd: 65536 },
    { error: "raw-native-message" }, { agent: { id: "agent-fixture", profile: "other" } },
  ]) assert.equal(readStatus({ ...status, ...extra }), false);
  for (const required of ["publicUrls", "activeUrls", "portStart", "portEnd", "portCount", "port", "activeUrl", "publicPortEnd"]) {
    const missing = { ...status };
    delete missing[required];
    assert.equal(readStatus(missing), false, required);
  }
  const readCredential = validate("remote.credentials.register");
  assert.equal(readCredential(credential), true);
  assert.equal(readCredential({ ...credential, revokedAt: credential.updatedAt, revision: 2 }), true);
  assert.equal(readCredential({ ...credential, verifier }), false);
  assert.equal(readCredential({ ...credential, token: "raw" }), false);
  assert.equal(readCredential({ ...credential, revision: 0 }), false);
  assert.equal(validate("remote.credentials.list")([credential]), true);
  assert.equal(validate("remote.credentials.list")([credential, installation]), true);
  assert.equal(readCredential(installation), false);
  const readInstallation = validate("remote.installation.reset");
  assert.equal(readInstallation(installation), true);
  assert.equal(readInstallation({ ...installation, endpointMode: "configured", revokedAt: credential.updatedAt }), true);
  for (const extra of [{ token: "raw" }, { verifier }, { credential: { id: credentialId } },
    { scope: "credential" }, { endpointMode: "other" }, { endpoints: [] },
    { endpoints: Array(17).fill(publicUrl) }, { endpoints: ["http://example.test/"] },
    { portCount: 0 }, { portCount: 11 }, { port: 1023 }, { revision: 0 },
    { agent: { ...status.agent, token: "raw" } }]) {
    assert.equal(readInstallation({ ...installation, ...extra }), false, JSON.stringify(extra));
    assert.equal(validate("remote.credentials.list")([{ ...installation, ...extra }]), false);
  }
  for (const required of Object.keys(installation)) {
    const missing = { ...installation }; delete missing[required];
    assert.equal(readInstallation(missing), false, required);
  }
  assert.equal(validate("remote.credentials.list")([{ ...credential, verifier }]), false);
  const revoked = { id: credentialId, revoked: true, closingBrowsers: 2, unconfirmedControls: true };
  assert.equal(validate("remote.credentials.revoke")(revoked), true);
  assert.equal(validate("remote.credentials.revoke")({ ...revoked, closingBrowsers: -1 }), false);
  assert.equal(validate("remote.credentials.revoke")({ ...revoked, disconnectedBrowsers: 2 }), false);
});

test("Browser metadata retains optional authenticated remote identity without exposing secrets", () => {
  const ajv = new Ajv({ strict: true });
  const validate = ajv.compile(browserResultContract("browsers.list").outputSchema);
  const browser = {
    id: "browser-fixture", name: "Muse", type: "extension", status: "online", generation: 1,
    bootId: "boot-fixture", browserSessionId: "session-fixture",
    metadata: { extensionVersion: "0.0.1", versionSource: "unknown", agentId: "agent-fixture",
      agentProfile: "development", connectionMode: "remote", credentialId, externalEnvironmentId: "bitbrowser-fixture" },
  };
  assert.equal(validate([browser]), true);
  assert.equal(validate([{ ...browser, metadata: { ...browser.metadata, token: "raw" } }]), false);
  assert.equal(validate([{ ...browser, metadata: { ...browser.metadata, verifier } }]), false);
  assert.equal(validate([{ ...browser, metadata: { ...browser.metadata, connectionMode: "fallback" } }]), false);
});

test("Remote SDK keeps the original failure and never automatically repeats a management operation", async () => {
  const failure = Object.assign(new Error("The remote setting outcome is unconfirmed."), {
    code: "UNKNOWN_RESULT", details: { dispatched: true, effect: "unknown", retryable: false },
  });
  const f = fixture({ "remote.configure": () => { throw failure; }, "remote.installation.reset": () => { throw failure; } });
  await assert.rejects(f.client.remote.configure({ enabled: true, publicUrl }), error => {
    assert.equal(error, failure);
    assert.equal(error.method, "remote.configure");
    assert.equal(error.dispatched, true);
    assert.equal(error.effect, "unknown");
    assert.equal(error.retryable, false);
    return true;
  });
  assert.equal(f.calls.length, 1);
  await assert.rejects(f.client.remote.installation.reset(), error => error === failure);
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls.at(-1).path, "remote.installation.reset");
  const old = createBrowserClient({ browsers: { list: async () => [] } });
  assert.deepEqual(await old.browsers.list(), []);
  await assert.rejects(old.remote.status(), { code: "CAPABILITY_NOT_ALLOWED" });
  await assert.rejects(old.remote.installation.reset(), { code: "CAPABILITY_NOT_ALLOWED" });
});

// Compile against the actual emitted public declarations without writing a fixture.
test("Remote public types retain legacy registration and bound installation metadata", () => {
  const filename = fileURLToPath(new URL("./.remote-sdk-types.mts", import.meta.url));
  const source = `import type { BrowserRemoteAPI, BrowserRemoteStatus, BrowserRemoteCredential, BrowserRemoteInstallation } from "../dist/client/index.js";
declare const remote: BrowserRemoteAPI;
const url = "ws://192.0.2.1:29130/nexum-browser/remote/v1";
remote.configure({enabled:true,publicUrl:"192.0.2.1:29130"});
remote.configure({enabled:true,endpoints:[url]});
remote.configure({enabled:false});
remote.configure({enabled:false,endpoints:[url]});
const reset: Promise<BrowserRemoteInstallation> = remote.installation.reset();
const list: Promise<(BrowserRemoteCredential | BrowserRemoteInstallation)[]> = remote.credentials.list();
const registered: Promise<BrowserRemoteCredential> = remote.credentials.register({id:"a",verifier:"b",browserProfileId:"c"});
declare const status: BrowserRemoteStatus;
const publicUrls: string[] = status.publicUrls;
const activeUrls: string[] = status.activeUrls;
const installation: BrowserRemoteInstallation | undefined = status.installation;
// @ts-expect-error addresses are mutually exclusive
remote.configure({enabled:true,publicUrl:url,endpoints:[url]});
// @ts-expect-error enabling requires one address input
remote.configure({enabled:true});
// @ts-expect-error publicUrls is output-only
remote.configure({enabled:true,publicUrls:[url]});
// @ts-expect-error reset has no input
remote.installation.reset({});
// @ts-expect-error installation metadata contains no Token
installation?.token;
// @ts-expect-error installation metadata contains no verifier
installation?.verifier;
// @ts-expect-error list may contain installation metadata
const legacyOnly: Promise<BrowserRemoteCredential[]> = remote.credentials.list();
`;
  const options = { strict: true, noEmit: true, skipLibCheck: true,
    target: ts.ScriptTarget.ES2024, module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    types: ["node"], typeRoots: [fileURLToPath(new URL("../node_modules/@types", import.meta.url))] };
  const host = ts.createCompilerHost(options), original = host.getSourceFile.bind(host);
  host.getSourceFile = (name, languageVersion, onError, shouldCreateNewSourceFile) =>
    path.resolve(name) === path.resolve(filename) ? ts.createSourceFile(name, source, languageVersion, true)
      : original(name, languageVersion, onError, shouldCreateNewSourceFile);
  const program = ts.createProgram([filename], options, host);
  const diagnostics = ts.getPreEmitDiagnostics(program);
  assert.equal(diagnostics.length, 0, ts.formatDiagnostics(diagnostics, {
    getCanonicalFileName: name => name, getCurrentDirectory: () => "", getNewLine: () => "\n",
  }));
});
