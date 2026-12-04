import assert from "node:assert/strict";
import test from "node:test";
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InstallationBootstrapStore } from "../dist/extension/installation-bootstrap.js";

const agentId = "installation-bootstrap-test-agent";
const profile = "development";
const remotePath = "/nexum-browser/remote/v1";
const configuration = { endpoints: [`ws://192.0.2.15:29130${remotePath}`, `ws://192.0.2.16:29130${remotePath}`], portCount: 3 };
const updatedConfiguration = { endpoints: [`ws://192.0.2.17:30130${remotePath}`], portCount: 2 };
const allow = () => {};
const signal = () => new AbortController().signal;
const pathsFor = work => ({ directory: path.join(work, ".nexum-browser"), filename: path.join(work, ".nexum-browser", "installation.json") });

// These deterministic values are public fixtures and never authenticate a running Agent.
function syntheticRecord(overrides = {}) {
  const id = "a".repeat(32), token = `nxbt1.${id}.${Buffer.alloc(32, 0x42).toString("base64url")}`;
  return { version: 1, kind: "agent-installation", agent: { id: agentId, profile }, credential: { id, token },
    endpoints: [...configuration.endpoints], portCount: configuration.portCount, revision: 1, credentialRevision: 1,
    configuration: { enabled: true, port: 29130, endpointMode: "automatic" },
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", ...overrides };
}

async function fixture(t) {
  const work = await realpath(await mkdtemp(path.join(tmpdir(), "nexum-browser-installation-bootstrap-")));
  t.after(() => rm(work, { recursive: true, force: true }));
  const store = new InstallationBootstrapStore(work, agentId, profile);
  return { work, store, ...pathsFor(work) };
}

async function writeRecord(work, record) {
  const { directory, filename } = pathsFor(work);
  await mkdir(directory, { mode: 0o700 });
  await writeFile(filename, JSON.stringify(record) + "\n", { flag: "wx", mode: 0o600 });
  return { directory, filename };
}

async function noTemporaryFiles(directory) {
  let names;
  try { names = await readdir(directory); }
  catch (cause) { if (cause.code === "ENOENT") return; throw cause; }
  assert.deepEqual(names.filter(name => name !== "installation.json"), [], "No unpublished installation files may remain");
}

function assertSafeMetadata(metadata, bootstrap, credentialRevision) {
  assert.equal(metadata.id, bootstrap.credential.id);
  assert.equal(metadata.scope, "installation");
  assert.deepEqual(metadata.agent, bootstrap.agent);
  assert.deepEqual(metadata.endpoints, bootstrap.endpoints);
  assert.equal(metadata.portCount, bootstrap.portCount);
  assert.equal(metadata.revision, credentialRevision);
  assert.equal(typeof metadata.enabled, "boolean");
  assert.ok(Number.isInteger(metadata.port) && metadata.port >= 1024 && metadata.port <= 65535);
  assert.ok(["automatic", "configured"].includes(metadata.endpointMode));
  assert.equal(new Date(metadata.createdAt).toISOString(), metadata.createdAt);
  assert.equal(new Date(metadata.updatedAt).toISOString(), metadata.updatedAt);
  assert.equal(Object.hasOwn(metadata, "browserProfileId"), false);
  const encoded = JSON.stringify(metadata);
  assert.ok(!encoded.includes(bootstrap.credential.token));
  assert.ok(!encoded.includes(bootstrap.credential.token.split(".")[2]));
  assert.ok(!/"(?:token|verifier|secret)"\s*:/.test(encoded));
}

function assertPrivateBootstrap(bootstrap) {
  assert.deepEqual(Object.keys(bootstrap).sort(), ["agent", "credential", "endpoints", "kind", "portCount", "revision", "version"]);
  assert.equal(bootstrap.version, 1);
  assert.equal(bootstrap.kind, "agent-installation");
  assert.deepEqual(bootstrap.agent, { id: agentId, profile });
  assert.match(bootstrap.credential.id, /^[0-9a-f]{32}$/);
  const match = /^nxbt1\.([0-9a-f]{32})\.([A-Za-z0-9_-]{43})$/.exec(bootstrap.credential.token);
  assert.ok(match);
  assert.equal(match[1], bootstrap.credential.id);
  assert.equal(Buffer.from(match[2], "base64url").length, 32);
  assert.equal(Buffer.from(match[2], "base64url").toString("base64url"), match[2]);
  assert.ok(Number.isSafeInteger(bootstrap.revision) && bootstrap.revision > 0);
}

async function assertUnavailable(store) {
  await assert.rejects(store.load(allow, signal()), { code: "INSTALLATION_CONFIGURATION_UNAVAILABLE" });
  assert.equal(store.unavailable, true);
  assert.equal(store.metadata(), undefined);
  assert.equal(store.privateBootstrap(), undefined);
  assert.equal(store.authenticate(syntheticRecord().credential.token, "profile-a"), undefined);
  assert.equal(store.current({ id: "a".repeat(32), revision: 1, browserProfileId: "profile-a", credentialScope: "installation" }), false);
  await assert.rejects(store.prepare(configuration, allow, signal()), { code: "INSTALLATION_CONFIGURATION_UNAVAILABLE" });
  await assert.rejects(store.reset(configuration, allow, signal()), { code: "INSTALLATION_CONFIGURATION_UNAVAILABLE" });
}

test("Installation bootstrap missing-file load never creates credentials or Agent data", async t => {
  const { work, store } = await fixture(t), authorizations = [];
  await store.load(target => authorizations.push(target), signal());
  assert.deepEqual(await readdir(work), []);
  assert.equal(store.metadata(), undefined);
  assert.equal(store.privateBootstrap(), undefined);
  assert.equal(store.authenticate(syntheticRecord().credential.token, "profile-a"), undefined);
  assert.ok(authorizations.some(target => target.type === "path" && target.access === "read" && target.value === pathsFor(work).filename));
});

test("A complete deterministic private fixture loads without generating another installation", async t => {
  const { work, store, filename } = await fixture(t), record = syntheticRecord();
  await writeRecord(work, record);
  const before = await readFile(filename);
  await store.load(allow, signal());
  const { createdAt, updatedAt, credentialRevision, configuration: storedConfiguration, ...bootstrap } = record;
  assert.deepEqual(store.privateBootstrap(), bootstrap);
  assertSafeMetadata(store.metadata(), bootstrap, credentialRevision);
  assert.equal(store.metadata().createdAt, createdAt);
  assert.equal(store.metadata().updatedAt, updatedAt);
  assert.deepEqual(store.configuration, { enabled: storedConfiguration.enabled, publicUrl: record.endpoints[0], port: storedConfiguration.port,
    portCount: record.portCount, endpoints: record.endpoints, endpointMode: storedConfiguration.endpointMode });
  assert.deepEqual(store.allowedPublicUrls, record.endpoints);
  assert.equal(store.current(store.authenticate(record.credential.token, "profile-a")), true);
  assert.deepEqual(await readFile(filename), before);
});

test("Installation bootstrap first prepare persists a private record and reuses it across Agent restart", async t => {
  const { work, store, directory, filename } = await fixture(t);
  await store.load(allow, signal());
  const metadata = await store.prepare(configuration, allow, signal()), bootstrap = store.privateBootstrap();
  assertPrivateBootstrap(bootstrap);
  assert.deepEqual(bootstrap.endpoints, configuration.endpoints);
  assert.equal(bootstrap.portCount, configuration.portCount);
  assertSafeMetadata(metadata, bootstrap, 1);
  assert.deepEqual(store.metadata(), metadata);
  const persisted = await readFile(filename), record = JSON.parse(persisted);
  assert.deepEqual(record, { ...bootstrap, credentialRevision: metadata.revision,
    configuration: { enabled: true, port: 29130, endpointMode: "automatic" }, createdAt: metadata.createdAt, updatedAt: metadata.updatedAt });
  assert.deepEqual(store.configuration, { enabled: true, publicUrl: configuration.endpoints[0], port: 29130,
    portCount: configuration.portCount, endpoints: configuration.endpoints, endpointMode: "automatic" });
  assert.deepEqual(store.allowedPublicUrls, configuration.endpoints);
  assert.equal(metadata.enabled, true);
  assert.equal(metadata.endpointMode, "automatic");
  assert.equal(metadata.port, 29130);
  if (process.platform !== "win32") {
    assert.equal((await lstat(directory)).mode & 0o777, 0o700);
    assert.equal((await lstat(filename)).mode & 0o777, 0o600);
  }
  const restored = new InstallationBootstrapStore(work, agentId, profile);
  await restored.load(allow, signal());
  assert.deepEqual(restored.privateBootstrap(), bootstrap);
  assert.deepEqual(restored.metadata(), metadata);
  const reused = await restored.prepare(configuration, target => {
    assert.notEqual(target.access, "write", "Unchanged prepare must reuse its durable installation");
  }, signal());
  assert.deepEqual(reused, metadata);
  assert.deepEqual(await readFile(filename), persisted);
  await noTemporaryFiles(directory);
});

test("Concurrent prepare on one store creates one installation credential", async t => {
  const { store, directory } = await fixture(t);
  await store.load(allow, signal());
  const results = await Promise.all(Array.from({ length: 8 }, () => store.prepare(configuration, allow, signal())));
  const bootstrap = store.privateBootstrap();
  assertPrivateBootstrap(bootstrap);
  for (const metadata of results) {
    assert.deepEqual(metadata, results[0]);
    assertSafeMetadata(metadata, bootstrap, 1);
  }
  assert.equal(new Set(results.map(value => value.id)).size, 1);
  await noTemporaryFiles(directory);
});

test("Configuration upgrades advance endpoint scope without rotating the installation credential", async t => {
  const { work, store, directory } = await fixture(t);
  await store.load(allow, signal());
  const before = await store.prepare(configuration, allow, signal()), bootstrap = store.privateBootstrap();
  const configurationRevision = store.configurationRevision;
  const oldBinding = store.authenticate(bootstrap.credential.token, "profile-a");
  const after = await store.prepare(updatedConfiguration, allow, signal()), updated = store.privateBootstrap();
  assert.equal(after.id, before.id);
  assert.equal(updated.credential.token, bootstrap.credential.token);
  assert.deepEqual(updated.endpoints, updatedConfiguration.endpoints);
  assert.equal(updated.portCount, updatedConfiguration.portCount);
  assert.equal(after.createdAt, before.createdAt);
  assert.equal(after.revision, before.revision);
  assert.equal(updated.revision, bootstrap.revision + 1);
  assert.equal(store.configurationRevision, configurationRevision + 1);
  assertSafeMetadata(after, updated, before.revision);
  assert.equal(store.current(oldBinding), true);
  const restored = new InstallationBootstrapStore(work, agentId, profile);
  await restored.load(allow, signal());
  assert.deepEqual(restored.privateBootstrap(), updated);
  await noTemporaryFiles(directory);
});

test("Selecting configured mode for the same URL preserves credential and endpoint revisions", async t => {
  const { store, filename, directory } = await fixture(t);
  await store.load(allow, signal());
  const endpoints = [configuration.endpoints[0]];
  const before = await store.prepare({ endpoints, portCount: configuration.portCount }, allow, signal());
  const bootstrap = store.privateBootstrap(), configurationRevision = store.configurationRevision;
  const binding = store.authenticate(bootstrap.credential.token, "profile-a");
  await store.configure({ enabled: true, publicUrl: endpoints[0] }, allow, signal());
  const after = store.metadata(), configured = store.privateBootstrap();
  assert.equal(after.endpointMode, "configured");
  assert.equal(after.revision, before.revision);
  assert.equal(configured.revision, bootstrap.revision + 1);
  assert.deepEqual(configured.credential, bootstrap.credential);
  assert.deepEqual(configured.endpoints, endpoints);
  assert.equal(configured.portCount, configuration.portCount);
  assert.equal(store.configurationRevision, configurationRevision);
  assert.equal(store.current(binding), true);
  const record = JSON.parse(await readFile(filename, "utf8"));
  assert.equal(record.credentialRevision, before.revision);
  assert.equal(record.revision, configured.revision);
  assertSafeMetadata(after, configured, before.revision);
  await noTemporaryFiles(directory);
});

test("Prepare uses the development and production default listener ports without mixing Agent profiles", async t => {
  for (const [agentProfile, port] of [["development", 29130], ["production", 29140]]) await t.test(agentProfile, async t => {
    const { work } = await fixture(t), store = new InstallationBootstrapStore(work, agentId, agentProfile);
    await store.load(allow, signal());
    const metadata = await store.prepare(configuration, allow, signal());
    assert.deepEqual(metadata.agent, { id: agentId, profile: agentProfile });
    assert.equal(metadata.port, port);
    assert.equal(metadata.enabled, true);
    assert.equal(metadata.endpointMode, "automatic");
    assert.deepEqual(store.configuration, { enabled: true, publicUrl: configuration.endpoints[0], port,
      portCount: configuration.portCount, endpoints: configuration.endpoints, endpointMode: "automatic" });
  });
});

test("Manual configuration persists multiple endpoints and overrides automatic discovery without rotating its Token", async t => {
  const { work, store, filename, directory } = await fixture(t);
  await store.load(allow, signal());
  const initial = await store.prepare(configuration, allow, signal()), bootstrap = store.privateBootstrap();
  const endpoints = [`ws://192.0.2.21:32130${remotePath}`, `ws://192.0.2.22:32130${remotePath}`];
  await store.configure({ enabled: true, endpoints, port: 31130, portCount: 4 }, allow, signal());
  const metadata = store.metadata(), configured = store.privateBootstrap();
  assert.equal(metadata.endpointMode, "configured");
  assert.equal(metadata.enabled, true);
  assert.equal(metadata.port, 31130);
  assert.deepEqual(metadata.endpoints, endpoints);
  assert.equal(metadata.portCount, 4);
  assert.deepEqual(configured.endpoints, endpoints);
  assert.equal(configured.portCount, 4);
  assert.deepEqual(configured.credential, bootstrap.credential);
  assert.deepEqual(store.allowedPublicUrls, endpoints);
  assert.deepEqual(store.configuration, { enabled: true, publicUrl: endpoints[0], port: 31130, portCount: 4, endpoints, endpointMode: "configured" });
  const record = JSON.parse(await readFile(filename, "utf8"));
  assert.deepEqual(record.configuration, { enabled: true, port: 31130, endpointMode: "configured" });
  const restored = new InstallationBootstrapStore(work, agentId, profile);
  await restored.load(allow, signal());
  assert.deepEqual(restored.metadata(), metadata);
  assert.deepEqual(restored.allowedPublicUrls, endpoints);
  assert.deepEqual(restored.configuration, store.configuration);
  assert.deepEqual(await restored.prepare(updatedConfiguration, allow, signal()), metadata);
  assert.deepEqual(restored.privateBootstrap(), configured);
  assertSafeMetadata(metadata, configured, initial.revision);
  await noTemporaryFiles(directory);
});

test("An automatic endpoint refresh after restart never revives an explicitly disabled listener", async t => {
  const { work, store, filename, directory } = await fixture(t);
  await store.load(allow, signal());
  await store.prepare(configuration, allow, signal());
  const bootstrap = store.privateBootstrap(), binding = store.authenticate(bootstrap.credential.token, "profile-a");
  await store.configure({ enabled: false }, allow, signal());
  const disabled = store.metadata(), persisted = await readFile(filename);
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.endpointMode, "automatic");
  assert.deepEqual(disabled.endpoints, configuration.endpoints);
  assert.deepEqual(store.configuration, { enabled: false, publicUrl: configuration.endpoints[0], port: 29130,
    portCount: configuration.portCount, endpoints: configuration.endpoints, endpointMode: "automatic" });
  assert.equal(store.authenticate(bootstrap.credential.token, "profile-a"), undefined);
  assert.equal(store.current(binding), false);
  const restored = new InstallationBootstrapStore(work, agentId, profile);
  await restored.load(allow, signal());
  const disabledDocumentRevision = restored.privateBootstrap().revision, configurationRevision = restored.configurationRevision;
  const refreshed = await restored.prepare(updatedConfiguration, allow, signal());
  assert.equal(refreshed.id, disabled.id);
  assert.equal(refreshed.enabled, false);
  assert.equal(refreshed.endpointMode, "automatic");
  assert.equal(refreshed.revision, disabled.revision);
  assert.equal(restored.privateBootstrap().revision, disabledDocumentRevision + 1);
  assert.equal(restored.configurationRevision, configurationRevision + 1);
  assert.equal(refreshed.portCount, updatedConfiguration.portCount);
  assert.deepEqual(refreshed.endpoints, updatedConfiguration.endpoints);
  assert.deepEqual(restored.privateBootstrap().credential, bootstrap.credential);
  assert.equal(restored.configuration.enabled, false);
  assert.deepEqual(restored.allowedPublicUrls, updatedConfiguration.endpoints);
  assert.notDeepEqual(await readFile(filename), persisted);
  assert.equal(restored.authenticate(bootstrap.credential.token, "profile-a"), undefined);
  await noTemporaryFiles(directory);
});

test("A manually configured disable retains its endpoint ranges through restart and automatic discovery", async t => {
  const { work, store, filename, directory } = await fixture(t);
  await store.load(allow, signal());
  await store.prepare(configuration, allow, signal());
  const endpoints = [`ws://192.0.2.25:36130${remotePath}`, `ws://192.0.2.26:36130${remotePath}`];
  await store.configure({ enabled: false, endpoints, port: 35130, portCount: 4 }, allow, signal());
  const disabled = store.metadata(), persisted = await readFile(filename);
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.endpointMode, "configured");
  const restored = new InstallationBootstrapStore(work, agentId, profile);
  await restored.load(allow, signal());
  assert.deepEqual(await restored.prepare(updatedConfiguration, allow, signal()), disabled);
  assert.deepEqual(restored.configuration, { enabled: false, publicUrl: endpoints[0], port: 35130, portCount: 4, endpoints, endpointMode: "configured" });
  assert.deepEqual(await readFile(filename), persisted);
  await noTemporaryFiles(directory);
});

test("Manual publicUrl preserves omitted configuration and cannot be combined with an endpoint list", async t => {
  const { store, filename, directory } = await fixture(t);
  await store.load(allow, signal());
  await store.prepare(configuration, allow, signal());
  const endpoint = `ws://192.0.2.23:34130${remotePath}`;
  await store.configure({ enabled: true, publicUrl: endpoint, port: 33130 }, allow, signal());
  const metadata = store.metadata(), persisted = await readFile(filename);
  assert.deepEqual(metadata.endpoints, [endpoint]);
  assert.equal(metadata.portCount, configuration.portCount);
  assert.equal(metadata.port, 33130);
  assert.equal(metadata.endpointMode, "configured");
  assert.deepEqual(store.allowedPublicUrls, [endpoint]);
  await assert.rejects(store.configure({ enabled: true, publicUrl: endpoint, endpoints: configuration.endpoints }, allow, signal()), { code: "INVALID_ARGUMENT" });
  assert.deepEqual(store.metadata(), metadata);
  assert.deepEqual(await readFile(filename), persisted);
  await noTemporaryFiles(directory);
});

test("One installation authenticates independent Profile bindings without leaking its secret", async t => {
  const { store } = await fixture(t);
  await store.load(allow, signal());
  const metadata = await store.prepare(configuration, allow, signal()), bootstrap = store.privateBootstrap();
  for (const browserProfileId of ["profile-a", "profile-b"]) {
    const binding = store.authenticate(bootstrap.credential.token, browserProfileId);
    assert.deepEqual(binding, { id: metadata.id, revision: metadata.revision, browserProfileId, credentialScope: "installation" });
    assert.equal(store.current(binding), true);
    assert.ok(!JSON.stringify(binding).includes(bootstrap.credential.token));
  }
  for (const token of [undefined, null, "", "AgentToken.fixture", bootstrap.credential.token + "\n", syntheticRecord().credential.token])
    assert.equal(store.authenticate(token, "profile-a"), undefined);
  for (const browserProfileId of [undefined, null, "", "bad\nprofile"])
    assert.equal(store.authenticate(bootstrap.credential.token, browserProfileId), undefined);
  const binding = store.authenticate(bootstrap.credential.token, "profile-a");
  for (const changed of [{ id: "f".repeat(32) }, { revision: binding.revision + 1 }, { credentialScope: "profile" }, { browserProfileId: "" }])
    assert.equal(store.current({ ...binding, ...changed }), false);
});

test("Revocation survives restart and prepare never revives the installation tombstone", async t => {
  const { work, store, filename, directory } = await fixture(t);
  await store.load(allow, signal());
  const metadata = await store.prepare(configuration, allow, signal()), bootstrap = store.privateBootstrap();
  const binding = store.authenticate(bootstrap.credential.token, "profile-a");
  assert.equal(await store.revoke(metadata.id, allow, signal()), true);
  const revoked = store.metadata(), persisted = await readFile(filename);
  assert.equal(revoked.id, metadata.id);
  assert.ok(revoked.revokedAt);
  assert.equal(revoked.revision, metadata.revision + 1);
  const tombstone = { ...bootstrap, revision: bootstrap.revision + 1, revoked: true, credential: { id: metadata.id } };
  assert.deepEqual(store.privateBootstrap(), tombstone);
  assert.equal(store.authenticate(bootstrap.credential.token, "profile-b"), undefined);
  assert.equal(store.current(binding), false);
  const restored = new InstallationBootstrapStore(work, agentId, profile);
  await restored.load(allow, signal());
  assert.deepEqual(restored.metadata(), revoked);
  assert.deepEqual(restored.privateBootstrap(), tombstone);
  assert.deepEqual(await restored.prepare(updatedConfiguration, allow, signal()), revoked);
  assert.deepEqual(await readFile(filename), persisted);
  assert.equal(await restored.revoke(metadata.id, allow, signal()), false);
  assert.equal(await restored.revoke("f".repeat(32), allow, signal()), false);
  assertSafeMetadata(revoked, bootstrap, metadata.revision + 1);
  await noTemporaryFiles(directory);
});

test("Explicit reset rotates both installation ID and Token after revocation", async t => {
  const { work, store, directory } = await fixture(t);
  await store.load(allow, signal());
  const initial = await store.prepare(configuration, allow, signal()), bootstrap = store.privateBootstrap();
  const oldBinding = store.authenticate(bootstrap.credential.token, "profile-a");
  await store.revoke(initial.id, allow, signal());
  const reset = await store.reset(updatedConfiguration, allow, signal()), replacement = store.privateBootstrap();
  assertPrivateBootstrap(replacement);
  assert.notEqual(reset.id, initial.id);
  assert.notEqual(replacement.credential.token, bootstrap.credential.token);
  assert.deepEqual(replacement.endpoints, updatedConfiguration.endpoints);
  assert.equal(replacement.portCount, updatedConfiguration.portCount);
  assert.equal(reset.revokedAt, undefined);
  assert.equal(reset.revision, initial.revision + 2);
  assert.equal(replacement.revision, bootstrap.revision + 2);
  assertSafeMetadata(reset, replacement, initial.revision + 2);
  assert.equal(store.authenticate(bootstrap.credential.token, "profile-a"), undefined);
  assert.equal(store.current(oldBinding), false);
  assert.equal(store.current(store.authenticate(replacement.credential.token, "profile-b")), true);
  const restored = new InstallationBootstrapStore(work, agentId, profile);
  await restored.load(allow, signal());
  assert.deepEqual(restored.privateBootstrap(), replacement);
  await noTemporaryFiles(directory);
});

test("Endpoint configuration normalizes and deduplicates bounded explicit WS start addresses", async t => {
  const { store } = await fixture(t);
  await store.load(allow, signal());
  const input = { endpoints: [`ws://HOST.example.test:80${remotePath}`, `ws://host.example.test${remotePath}`, `ws://[2001:db8::1]:30130${remotePath}`,
    `wss://secure.example.test:443${remotePath}`, "ws://192.0.2.18:31130/"], portCount: 2 };
  const metadata = await store.prepare(input, allow, signal());
  assert.deepEqual(metadata.endpoints, [`ws://host.example.test${remotePath}`, `ws://[2001:db8::1]:30130${remotePath}`,
    `wss://secure.example.test${remotePath}`, `ws://192.0.2.18:31130${remotePath}`]);
  assert.equal(metadata.portCount, 2);
  assertSafeMetadata(metadata, store.privateBootstrap(), 1);
});

test("The minimum and maximum port counts accept pools ending exactly at 65535", async t => {
  for (const [port, portCount] of [[65535, 1], [65526, 10]]) await t.test(String(portCount), async t => {
    const { store } = await fixture(t);
    await store.load(allow, signal());
    const endpoints = [`ws://192.0.2.15:${port}${remotePath}`];
    const metadata = await store.prepare({ endpoints, portCount }, allow, signal());
    assert.deepEqual(metadata.endpoints, endpoints);
    assert.equal(metadata.portCount, portCount);
  });
});

test("Invalid endpoint lists and overflowing port pools never persist an installation", async t => {
  const invalid = [
    { endpoints: [], portCount: 1 },
    { endpoints: Array.from({ length: 17 }, (_, index) => `ws://192.0.2.${index + 1}:29130${remotePath}`), portCount: 1 },
    ...[0, 11, 1.5, "3"].map(portCount => ({ endpoints: configuration.endpoints, portCount })),
    ...["192.0.2.15:29130", `http://192.0.2.15:29130${remotePath}`, `ws://user:fixture@192.0.2.15:29130${remotePath}`,
      `ws://192.0.2.15:29130${remotePath}?token=fixture`, `ws://192.0.2.15:29130${remotePath}#fragment`, `ws://192.0.2.15:0${remotePath}`]
      .map(endpoint => ({ endpoints: [endpoint], portCount: 1 })),
    { endpoints: [configuration.endpoints[0], `ws://192.0.2.16:65535${remotePath}`], portCount: 2 },
  ];
  for (const [index, value] of invalid.entries()) await t.test(String(index), async t => {
    const { store, work, directory } = await fixture(t);
    await store.load(allow, signal());
    await assert.rejects(store.prepare(value, allow, signal()), { code: "INVALID_ARGUMENT" });
    assert.equal(store.metadata(), undefined);
    assert.equal(store.privateBootstrap(), undefined);
    assert.deepEqual(await readdir(work), []);
    await noTemporaryFiles(directory);
  });
});

test("Persisted installation records reject a different Agent or profile without replacement", async t => {
  for (const [otherAgent, otherProfile] of [["another-agent", profile], [agentId, "production"]]) await t.test(`${otherAgent}/${otherProfile}`, async t => {
    const { work, filename } = await fixture(t), record = syntheticRecord();
    await writeRecord(work, record);
    const before = await readFile(filename), other = new InstallationBootstrapStore(work, otherAgent, otherProfile);
    await assertUnavailable(other);
    assert.deepEqual(await readFile(filename), before);
  });
});

test("Malformed or unsupported persisted installation records fail closed", async t => {
  const valid = syntheticRecord();
  const malformed = ["{", { ...valid, version: 2 }, { ...valid, kind: "other" }, { ...valid, extra: "unsupported" },
    { ...valid, revision: 0 }, { ...valid, credentialRevision: 0 }, { ...valid, credentialRevision: valid.revision + 1 },
    { ...valid, credential: { ...valid.credential, id: "b".repeat(32) } },
    { ...valid, credential: { ...valid.credential, token: "AgentToken.fixture" } },
    { ...valid, configuration: { ...valid.configuration, enabled: "true" } },
    { ...valid, configuration: { ...valid.configuration, port: 1023 } },
    { ...valid, configuration: { ...valid.configuration, endpointMode: "unknown" } },
    { ...valid, endpoints: ["ws://192.0.2.15:29130/"] },
    { ...valid, endpoints: [`ws://192.0.2.15:65535${remotePath}`], portCount: 2 }];
  for (const [index, record] of malformed.entries()) await t.test(String(index), async t => {
    const { work, store, filename } = await fixture(t);
    await writeRecord(work, record);
    if (typeof record === "string") await writeFile(filename, record, { mode: 0o600 });
    const before = await readFile(filename);
    await assertUnavailable(store);
    assert.deepEqual(await readFile(filename), before);
  });
});

test("Installation records reject redirected and multiply linked private paths", async t => {
  if (process.platform === "win32") return t.skip("Symlink creation needs separate native Windows privileges.");
  for (const redirect of ["directory", "file", "hardlink"]) await t.test(redirect, async t => {
    const { work, store, directory, filename } = await fixture(t), outside = path.join(work, "outside");
    await mkdir(outside, { mode: 0o700 });
    const external = path.join(outside, "installation.json"), body = JSON.stringify(syntheticRecord()) + "\n";
    await writeFile(external, body, { mode: 0o600 });
    if (redirect === "directory") await symlink(outside, directory);
    else {
      await mkdir(directory, { mode: 0o700 });
      if (redirect === "file") await symlink(external, filename);
      else await link(external, filename);
    }
    await assertUnavailable(store);
    assert.equal(await readFile(external, "utf8"), body);
  });
});

test("Broadly readable record files and parent directories are rejected", async t => {
  if (process.platform === "win32") return t.skip("POSIX permission modes have separate native Windows acceptance.");
  for (const target of ["file", "directory"]) await t.test(target, async t => {
    const { work, store, directory, filename } = await fixture(t);
    await writeRecord(work, syntheticRecord());
    await chmod(target === "file" ? filename : directory, target === "file" ? 0o644 : 0o755);
    const before = await readFile(filename);
    await assertUnavailable(store);
    assert.deepEqual(await readFile(filename), before);
  });
});

test("Authorization denial and cancellation preserve prior state and leave no temporary records", async t => {
  for (const existing of [false, true]) await t.test(existing ? "existing record" : "first creation", async t => {
    const { store, directory, filename } = await fixture(t);
    await store.load(allow, signal());
    if (existing) await store.prepare(configuration, allow, signal());
    const before = existing ? await readFile(filename) : undefined, metadata = structuredClone(store.metadata()), bootstrap = structuredClone(store.privateBootstrap());
    const denied = Object.assign(new Error("fixture-installation-write-denied"), { code: "PERMISSION_DENIED" });
    await assert.rejects(store.prepare(updatedConfiguration, target => { if (target.access === "write") throw denied; }, signal()), cause => cause === denied);
    const controller = new AbortController(), cancellation = new Error("fixture-installation-cancelled");
    await assert.rejects(store.prepare(updatedConfiguration, target => { if (target.access === "write") controller.abort(cancellation); }, controller.signal), cause => cause === cancellation);
    const alreadyAborted = new AbortController(); alreadyAborted.abort(cancellation);
    await assert.rejects(store.reset(updatedConfiguration, allow, alreadyAborted.signal), cause => cause === cancellation);
    assert.deepEqual(store.metadata(), metadata);
    assert.deepEqual(store.privateBootstrap(), bootstrap);
    if (existing) assert.deepEqual(await readFile(filename), before);
    else await assert.rejects(readFile(filename), { code: "ENOENT" });
    await noTemporaryFiles(directory);
  });
});
