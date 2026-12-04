import test from "node:test";
import assert from "node:assert/strict";
import { readAgentBootstrap, bootstrapConnectionSettings, bootstrapFile } from "../browser-extension/bootstrap.js";
import { remoteEndpoints, storedConnectionSettings, publicConnectionSettings } from "../browser-extension/connection-settings.js";

const firstId = "a".repeat(32);
const firstToken = `nxbt1.${firstId}.${"A".repeat(43)}`;
const endpoint = host => `ws://${host}:29130/nexum-browser/remote/v1`;
const active = () => ({
  version: 1,
  kind: "agent-installation",
  agent: { id: "agent-fixture-a", profile: "development" },
  credential: { id: firstId, token: firstToken },
  endpoints: [endpoint("10.0.0.1"), endpoint("192.168.1.2")],
  portCount: 10,
  revision: 1,
});
const chrome = { runtime: { getURL: name => `chrome-extension://fixture/${name}` } };
const response = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, text: async () => body });
const parse = input => readAgentBootstrap({ chrome, profile: "development", fetch: async () => response(JSON.stringify(input)) });
let scopeSequence = 0;
const scopeCrypto = { randomUUID: () => `fixture-scope-${++scopeSequence}` };
const apply = (bundle, settings = { mode: "local", revision: "local-default" }) =>
  bootstrapConnectionSettings(bundle, settings, scopeCrypto);

test("only the exact public unconfigured template leaves existing connection selection unchanged", async () => {
  const reads = [];
  const value = await readAgentBootstrap({ chrome, profile: "development", fetch: async (url, options) => {
    reads.push({ url, options });
    return response('{"version":1,"kind":"unconfigured"}\n');
  } });
  assert.equal(value, undefined);
  assert.equal(reads.length, 1);
  assert.equal(reads[0].url, `chrome-extension://fixture/${bootstrapFile}`);
  assert.equal(reads[0].options.credentials, "omit");
  assert.equal(reads[0].options.cache, "no-store");
  assert.ok(reads[0].options.signal instanceof AbortSignal);
  const current = { mode: "remote", revision: "already-configured", remoteUrl: endpoint("10.0.0.4") };
  assert.equal(apply(value, current), current);
  for (const malformed of [{ kind: "unconfigured" }, { version: 2, kind: "unconfigured" },
    { version: 1, kind: "unconfigured", credential: { token: firstToken } }]) {
    await assert.rejects(parse(malformed), { code: "CONFIGURATION_FAILED" });
  }
});

test("missing, rejected, unreadable and malformed bootstrap resources fail closed without exposing input", async () => {
  for (const status of [404, 403, 500]) {
    await assert.rejects(readAgentBootstrap({ chrome, profile: "development", fetch: async () => response("", status) }), { code: "CONFIGURATION_FAILED" });
  }
  for (const fetch of [
    async () => { throw Error(`private fetch detail ${firstToken}`); },
    async () => ({ ok: true, status: 200, text: async () => { throw Error(`private read detail ${firstToken}`); } }),
    async () => response(`{"credential":{"token":"${firstToken}"},`),
    async () => response("x".repeat(65537)),
  ]) {
    await assert.rejects(readAgentBootstrap({ chrome, profile: "development", fetch }), error => {
      assert.equal(error.code, "CONFIGURATION_FAILED");
      assert.ok(!error.message.includes(firstToken));
      assert.ok(!JSON.stringify(error).includes(firstToken));
      return true;
    });
  }
});

test("active bootstrap binds matching credentials and canonical ordered LAN endpoints", async () => {
  const input = active();
  input.endpoints = ["wss://AGENT.EXAMPLE:443/nexum-browser/remote/v1", endpoint("10.0.0.1"), endpoint("10.0.0.1"), "ws://[fd00::1]:29130/nexum-browser/remote/v1"];
  const bundle = await parse(input);
  assert.deepEqual(bundle.agent, input.agent);
  assert.equal(bundle.credential.id, firstId);
  assert.ok(bundle.credential.token === firstToken);
  assert.deepEqual(bundle.endpoints, ["wss://agent.example/nexum-browser/remote/v1", endpoint("10.0.0.1"), "ws://[fd00::1]:29130/nexum-browser/remote/v1"]);
  assert.equal(bundle.revoked, false);
  assert.match(bundle.fingerprint, /^[a-f0-9]{64}$/);
  const canonical = { ...input, endpoints: bundle.endpoints, revoked: false };
  assert.equal((await parse(canonical)).fingerprint, bundle.fingerprint);
  const settings = apply(bundle);
  const saved = storedConnectionSettings(settings);
  assert.deepEqual(saved.remoteUrls, bundle.endpoints);
  assert.deepEqual(saved.pinnedAgent, input.agent);
  assert.ok(saved.token === firstToken);
  const publicState = publicConnectionSettings(saved);
  assert.equal(publicState.automaticCredential, true);
  assert.equal(publicState.hasToken, true);
  assert.ok(!JSON.stringify(publicState).includes(firstToken));
  assert.ok(!Object.hasOwn(publicState, "bootstrap"));
});

test("bootstrap rejects wrong profile, credential identity and unsupported schema fields", async () => {
  const wrongProfile = active(); wrongProfile.agent.profile = "production";
  await assert.rejects(parse(wrongProfile), { code: "PROFILE_MISMATCH" });
  const cases = [
    input => { input.credential.id = "b".repeat(32); },
    input => { input.credential.token = "not-a-browser-token"; },
    input => { delete input.credential.token; },
    input => { input.credential.extra = true; },
    input => { input.agent.extra = true; },
    input => { input.agent.id = "agent\nother"; },
    input => { input.kind = "other"; },
    input => { input.version = 2; },
    input => { input.revision = -1; },
    input => { input.revision = 1.5; },
    input => { input.revision = Number.MAX_SAFE_INTEGER + 1; },
    input => { input.extra = true; },
    input => { input.revoked = "true"; },
  ];
  for (const change of cases) {
    const input = active(); change(input);
    await assert.rejects(parse(input), { code: "CONFIGURATION_FAILED" });
  }
  const zeroRevision = active(); zeroRevision.revision = 0;
  assert.equal((await parse(zeroRevision)).revision, 0);
});

test("address pools require complete remote WS URLs and at most sixteen ten-port ranges", async () => {
  const input = active();
  input.endpoints = Array.from({ length: 16 }, (_, index) => endpoint(`10.0.1.${index + 1}`));
  const bundle = await parse(input);
  assert.equal(bundle.endpoints.length, 16);
  assert.equal(remoteEndpoints(bundle.endpoints, bundle.portCount).length, 160);
  for (const endpoints of [[], [...input.endpoints, endpoint("10.0.1.17")], ["10.0.0.1:29130"],
    ["https://agent.example/nexum-browser/remote/v1"], ["ws://agent.example/"],
    [endpoint("10.0.0.1") + "?query"], [endpoint("10.0.0.1") + "#fragment"],
    ["ws://user:password@agent.example/nexum-browser/remote/v1"],
    ["ws://10.0.0.1:65527/nexum-browser/remote/v1"], ["ws://10.0.0.1:0/nexum-browser/remote/v1"]]) {
    await assert.rejects(parse({ ...active(), endpoints }), { code: "CONFIGURATION_FAILED" });
  }
  for (const portCount of [undefined, 0, 11, "2", 2.5]) {
    await assert.rejects(parse({ ...active(), portCount }), { code: "CONFIGURATION_FAILED" });
  }
  const boundary = await parse({ ...active(), endpoints: ["ws://10.0.0.1:65526/nexum-browser/remote/v1"] });
  assert.equal(new URL(remoteEndpoints(boundary.endpoints, boundary.portCount).at(-1)).port, "65535");
});

test("same immutable bootstrap preserves deliberate addresses and the existing scope on Worker recovery", async () => {
  const bundle = await parse(active());
  const current = apply(bundle);
  current.remoteUrls = [endpoint("10.8.0.9")];
  current.remoteUrl = current.remoteUrls[0];
  current.portCount = 2;
  assert.equal(apply(bundle, current), current);
  assert.deepEqual(current.remoteUrls, [endpoint("10.8.0.9")]);
  assert.equal(current.portCount, 2);
});

test("automatic WS installation keeps LAN first and adds same-machine fallback without changing Agent material or credentials", async () => {
  const bundle = await parse(active()), current = apply(bundle);
  assert.deepEqual(current.remoteUrls, [bundle.endpoints[0], endpoint("127.0.0.1"), ...bundle.endpoints.slice(1)]);
  assert.deepEqual(current.bootstrap.defaultEndpoints, current.remoteUrls);
  assert.equal(current.remoteUrl, bundle.endpoints[0]);
  assert.equal(current.token, firstToken);
  assert.deepEqual(bundle.endpoints, active().endpoints);
  assert.equal(apply(bundle, current), current);
  const maximum = await parse({ ...active(), endpoints: Array.from({ length: 16 }, (_, index) => endpoint(`10.0.1.${index + 1}`)) });
  const defaults = apply(maximum).remoteUrls;
  assert.equal(defaults.length, 16);
  assert.equal(defaults[0], maximum.endpoints[0]);
  assert.equal(defaults[1], endpoint("127.0.0.1"));
  assert.ok(defaults.includes(endpoint("10.0.1.15")));
});

test("the loopback-default upgrade preserves deliberate overrides and rotates neither the Token nor Agent pin", async () => {
  const bundle = await parse(active()), current = apply(bundle);
  const old = { ...current, remoteUrls: bundle.endpoints, remoteUrl: bundle.endpoints[0],
    lastEndpoint: bundle.endpoints[0], bootstrap: { ...current.bootstrap, defaultEndpoints: bundle.endpoints } };
  const upgraded = apply(bundle, old);
  assert.equal(upgraded.remoteUrls[0], bundle.endpoints[0]);
  assert.equal(upgraded.remoteUrls[1], endpoint("127.0.0.1"));
  assert.equal(upgraded.lastEndpoint, old.lastEndpoint);
  assert.equal(upgraded.token, old.token);
  assert.deepEqual(upgraded.pinnedAgent, old.pinnedAgent);
  assert.notEqual(upgraded.revision, old.revision);
  const manual = { ...old, addressOverride: true, remoteUrls: [endpoint("192.168.8.9")], remoteUrl: endpoint("192.168.8.9"), portCount: 3 };
  const retained = apply(bundle, manual);
  assert.deepEqual(retained.remoteUrls, manual.remoteUrls);
  assert.equal(retained.portCount, 3);
  assert.equal(retained.token, old.token);
  assert.equal(retained.bootstrap.defaultEndpoints[1], endpoint("127.0.0.1"));
});

test("new revisions update untouched defaults but retain edited address lists and port counts", async () => {
  const first = await parse(active());
  const current = apply(first);
  current.lastEndpoint = remoteEndpoints(first.endpoints, first.portCount)[1];
  const input = active(); input.revision = 2; input.endpoints = [endpoint("192.168.7.3")]; input.portCount = 3;
  const nextBundle = await parse(input);
  const updated = apply(nextBundle, current);
  assert.deepEqual(updated.remoteUrls, [nextBundle.endpoints[0], endpoint("127.0.0.1"), ...nextBundle.endpoints.slice(1)]);
  assert.equal(updated.portCount, 3);
  assert.notEqual(updated.revision, current.revision);
  assert.equal(updated.lastEndpoint, undefined);
  const edited = { ...current, remoteUrls: [endpoint("10.9.0.2")], remoteUrl: endpoint("10.9.0.2"), portCount: 2 };
  edited.lastEndpoint = remoteEndpoints(edited.remoteUrls, edited.portCount)[1];
  const retained = apply(nextBundle, edited);
  assert.deepEqual(retained.remoteUrls, edited.remoteUrls);
  assert.equal(retained.portCount, 2);
  assert.equal(retained.lastEndpoint, edited.lastEndpoint);
  assert.deepEqual(retained.bootstrap.defaultEndpoints, [nextBundle.endpoints[0], endpoint("127.0.0.1"), ...nextBundle.endpoints.slice(1)]);
  assert.equal(retained.bootstrap.portCount, 3);
  assert.deepEqual(current.remoteUrls, [first.endpoints[0], endpoint("127.0.0.1"), ...first.endpoints.slice(1)]);
});

test("credential rotation and a different Agent installation create new bound scopes", async () => {
  const current = apply(await parse(active()));
  current.lastEndpoint = current.remoteUrl;
  const rotatedInput = active();
  rotatedInput.revision = 2;
  rotatedInput.credential = { id: "b".repeat(32), token: `nxbt1.${"b".repeat(32)}.${"B".repeat(43)}` };
  const rotated = apply(await parse(rotatedInput), current);
  assert.notEqual(rotated.revision, current.revision);
  assert.equal(rotated.bootstrap.credentialId, rotatedInput.credential.id);
  assert.ok(rotated.token === rotatedInput.credential.token);
  const otherInput = active(); otherInput.agent.id = "agent-fixture-b"; otherInput.revision = 0;
  const other = apply(await parse(otherInput), current);
  assert.equal(other.pinnedAgent.id, "agent-fixture-b");
  assert.notEqual(other.revision, current.revision);
  assert.equal(other.lastEndpoint, undefined);
});

test("rollback and same-revision changed fingerprints cannot replace the bound installation", async () => {
  const input = active(); input.revision = 4;
  const current = apply(await parse(input));
  const rollback = await parse({ ...input, revision: 3 });
  assert.throws(() => apply(rollback, current), { code: "PROFILE_CONFLICT" });
  const changed = await parse({ ...input, endpoints: [endpoint("10.4.0.1")] });
  assert.throws(() => apply(changed, current), { code: "PROFILE_CONFLICT" });
  assert.equal(current.bootstrap.revision, 4);
  assert.ok(current.token === firstToken);
});

test("revoked bootstrap contains no token and removes the saved credential while preserving its Agent pin", async () => {
  const current = apply(await parse(active()));
  const marker = { ...active(), revision: 2, revoked: true, credential: { id: firstId } };
  const revoked = await parse(marker);
  assert.equal(revoked.revoked, true);
  assert.deepEqual(Object.keys(revoked.credential), ["id"]);
  const saved = apply(revoked, current);
  assert.equal(saved.token, undefined);
  assert.equal(saved.mode, "remote");
  assert.deepEqual(saved.pinnedAgent, current.pinnedAgent);
  assert.equal(saved.bootstrap.revoked, true);
  assert.notEqual(saved.revision, current.revision);
  const restored = storedConnectionSettings(saved);
  assert.equal(restored.bootstrap.revoked, true);
  assert.equal(publicConnectionSettings(restored).hasToken, false);
  assert.equal(publicConnectionSettings(restored).automaticCredential, true);
  await assert.rejects(parse({ ...marker, credential: { id: firstId, token: firstToken } }), { code: "CONFIGURATION_FAILED" });
  await assert.rejects(parse({ ...marker, credential: {} }), { code: "CONFIGURATION_FAILED" });
});

test("unavailable installation markers contain no credential and cannot mutate saved selections or revocation state", async () => {
  const marker = {
    version: 1,
    kind: "agent-installation-unavailable",
    agent: { id: "agent-fixture-a", profile: "development" },
    revision: 3,
    code: "INSTALLATION_ADDRESS_UNAVAILABLE",
  };
  const unavailable = await parse(marker);
  assert.deepEqual(unavailable, marker);
  assert.ok(!Object.hasOwn(unavailable, "credential"));
  const current = apply(await parse(active()));
  const revoked = apply(await parse({ ...active(), revision: 2, revoked: true, credential: { id: firstId } }), current);
  for (const saved of [current, revoked]) {
    const before = JSON.stringify(saved);
    assert.throws(() => apply(unavailable, saved), { code: "INSTALLATION_ADDRESS_UNAVAILABLE" });
    assert.equal(JSON.stringify(saved), before);
  }
  for (const invalid of [
    { ...marker, credential: { id: firstId, token: firstToken } },
    { ...marker, endpoints: [] },
    { ...marker, code: "OTHER" },
    { ...marker, revision: -1 },
  ]) {
    await assert.rejects(parse(invalid), { code: "CONFIGURATION_FAILED" });
  }
  await assert.rejects(parse({ ...marker, agent: { ...marker.agent, profile: "production" } }), { code: "PROFILE_MISMATCH" });
});
