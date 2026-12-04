import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { RemoteAccess, remotePublicUrl, remoteSocketPath, remoteActiveUrl } from "../dist/extension/remote-access.js";
import { InstallationBootstrapStore } from "../dist/extension/installation-bootstrap.js";

const publicUrl = "wss://browser.example.test/nexum-browser/remote/v1";
const agentId = "remote-access-test-agent";
const browserProfileId = "remote-access-test-browser-profile";
const credentialId = "a".repeat(32);
const signal = () => new AbortController().signal;
const allow = () => {};
const sha256 = value => createHash("sha256").update(value, "utf8").digest("hex");
// Public deterministic fixture values, never credentials for a running Agent.
function tokenFixture(id = credentialId, byte = 0x42) {
  const secret = Buffer.alloc(32, byte).toString("base64url");
  const token = `nxbt1.${id}.${secret}`;
  return { token, secret, registration: { id, verifier: sha256(token), browserProfileId } };
}
async function fixture(t, profile = "development") {
  const temporary = await mkdtemp(path.join(tmpdir(), "nexum-browser-remote-access-"));
  const work = await realpath(temporary);
  t.after(() => rm(work, { recursive: true, force: true }));
  return { work, access: new RemoteAccess(work, agentId, profile) };
}
async function enabled(access) {
  await access.configure(access.configurationFor({ enabled: true, publicUrl }), allow, signal());
}
function noSecrets(value, fixtures) {
  const encoded = JSON.stringify(value);
  assert.ok(!encoded.includes("verifier"));
  assert.ok(!encoded.includes("token"));
  for (const fixture of fixtures) {
    assert.ok(!encoded.includes(fixture.token));
    assert.ok(!encoded.includes(fixture.registration.verifier));
  }
}
async function noTemporaryFiles(access) {
  assert.deepEqual((await readdir(access.directory)).filter(name => name.endsWith(".tmp")), []);
}

test("RemoteAccess factory and missing-file load stay disabled without creating Agent data", async t => {
  const { access, work } = await fixture(t);
  assert.deepEqual(await readdir(work), []);
  const authorizations = [];
  await access.load(target => authorizations.push(target), signal());
  assert.deepEqual(authorizations, [{ type: "path", value: access.filename, access: "read" }]);
  assert.deepEqual(await readdir(work), []);
  assert.equal(access.unavailable, false);
  assert.deepEqual(access.configuration, { enabled: false, publicUrl: null, port: 29130, portCount: 10 });
  assert.deepEqual(access.list(), []);
  assert.equal(access.credentialCount, 0);
  const detached = access.configuration;
  detached.enabled = true;
  assert.equal(access.configuration.enabled, false);
  const production = new RemoteAccess(work, agentId, "production");
  assert.deepEqual(production.configuration, { enabled: false, publicUrl: null, port: 29140, portCount: 10 });
});

test("RemoteAccess normalizes explicit IP or WebSocket addresses and bounds both dynamic port ranges", async t => {
  const { access } = await fixture(t);
  assert.equal(remoteSocketPath, "/nexum-browser/remote/v1");
  assert.equal(remotePublicUrl(publicUrl), publicUrl);
  for (const [input, normalized] of [["192.0.2.15:42000", `ws://192.0.2.15:42000${remoteSocketPath}`],
    ["ws://192.0.2.15:42000/", `ws://192.0.2.15:42000${remoteSocketPath}`],
    ["[2001:db8::1]:42000", `ws://[2001:db8::1]:42000${remoteSocketPath}`],
    ["wss://browser.example.test", publicUrl], ["ws://host.example.test:80", `ws://host.example.test${remoteSocketPath}`]])
    assert.equal(remotePublicUrl(input), normalized);
  for (const value of [
    null, "", "ws://", "ws://browser.example.test:0",
    "https://browser.example.test" + remoteSocketPath,
    "wss://user@browser.example.test" + remoteSocketPath,
    "wss://user:secret@browser.example.test" + remoteSocketPath,
    publicUrl + "?token=fixture", publicUrl + "#fragment", publicUrl + "/", publicUrl.replace("/remote/v1", "/v1"),
    publicUrl + "?", publicUrl + "#", "ws://host.example.test\n", "ws://host.example.test\\nexum-browser/remote/v1",
    "wss://" + "a".repeat(2048),
  ]) assert.throws(() => remotePublicUrl(value), { code: "INVALID_ARGUMENT" });
  for (const value of [{}, { enabled: true }, { enabled: "false" }, { enabled: false, port: 1023 },
    { enabled: false, port: 65536 }, { enabled: false, port: 29130.5 }, { enabled: false, token: "raw" },
    { enabled: false, portCount: 0 }, { enabled: false, portCount: 11 }, { enabled: false, portCount: 1.5 },
    { enabled: false, port: 65535 }, { enabled: true, publicUrl: "192.0.2.15:65535", portCount: 2 }])
    assert.throws(() => access.configurationFor(value), { code: "INVALID_ARGUMENT" });
  await enabled(access);
  assert.deepEqual(access.configurationFor({ enabled: false }), { enabled: false, publicUrl, port: 29130, portCount: 10 });
  await access.configure(access.configurationFor({ enabled: false }), allow, signal());
  assert.deepEqual(access.configuration, { enabled: false, publicUrl, port: 29130, portCount: 10 });
  const mapped = access.configurationFor({ enabled: true, publicUrl: "192.0.2.15:42000", port: 30000, portCount: 3 });
  assert.equal(remoteActiveUrl(mapped, 30002), `ws://192.0.2.15:42002${remoteSocketPath}`);
  assert.equal(remoteActiveUrl({ ...mapped, publicUrl: `ws://host.example.test${remoteSocketPath}` }, 30000), `ws://host.example.test${remoteSocketPath}`);
});

test("RemoteAccess authenticates only a canonical 256-bit Browser token hashed as the complete UTF-8 token", async t => {
  const { access } = await fixture(t), f = tokenFixture();
  const { credential } = await access.register({ ...f.registration, externalEnvironmentId: "external-fixture" }, allow, signal());
  assert.equal(Buffer.from(f.secret, "base64url").length, 32);
  assert.equal(access.authenticate(f.token, browserProfileId), undefined, "Remote must be explicitly enabled");
  await enabled(access);
  const binding = access.authenticate(f.token, browserProfileId);
  const { configurationRevision, ...identity } = binding;
  assert.ok(Number.isSafeInteger(configurationRevision) && configurationRevision > 0);
  assert.deepEqual(identity, { id: credentialId, revision: credential.revision, browserProfileId,
    externalEnvironmentId: "external-fixture", publicUrl, port: 29130, portCount: 10 });
  assert.equal(access.current(binding), true);
  assert.equal(access.authenticate(f.token, "other-browser-profile"), undefined);
  assert.equal(access.authenticate(f.token, ""), undefined);
  const second = tokenFixture("b".repeat(32), 0x31);
  await access.register({ ...second.registration, verifier: sha256(second.secret) }, allow, signal());
  assert.equal(access.authenticate(second.token, browserProfileId), undefined, "Hashing only the secret is not the token contract");
  const third = tokenFixture("c".repeat(32), 0x32);
  await access.register({ ...third.registration, verifier: "f".repeat(64) }, allow, signal());
  assert.equal(access.authenticate(third.token, browserProfileId), undefined);
  noSecrets(credential, [f]);
  noSecrets(binding, [f]);
});

test("RemoteAccess rejects missing, malformed, Agent-format and noncanonical Browser tokens", async t => {
  const { access } = await fixture(t), f = tokenFixture();
  await access.register(f.registration, allow, signal());
  await enabled(access);
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const last = f.secret.at(-1), altered = alphabet[(alphabet.indexOf(last) + 1) % 64];
  const noncanonical = f.secret.slice(0, -1) + altered;
  assert.deepEqual(Buffer.from(noncanonical, "base64url"), Buffer.from(f.secret, "base64url"));
  const noncanonicalToken = `nxbt1.${credentialId}.${noncanonical}`;
  await access.register({ ...f.registration, verifier: sha256(noncanonicalToken) }, allow, signal());
  for (const token of [
    undefined, null, {}, Buffer.from(f.token), "", "Bearer " + f.token, f.token + "\n",
    "nx_agt_" + f.secret, "nexum-agent.fixture-token", "nxat1." + credentialId + "." + f.secret,
    f.token.replace("nxbt1.", "nxbt2."), f.token.replace(credentialId, "A".repeat(32)),
    `nxbt1.${credentialId}.${Buffer.alloc(31).toString("base64url")}`,
    `nxbt1.${credentialId}.${Buffer.alloc(33).toString("base64url")}`,
    `nxbt1.${credentialId}.${f.secret}=`, noncanonicalToken,
  ]) assert.equal(access.authenticate(token, browserProfileId), undefined);
});

test("RemoteAccess registration is idempotent and rotations or revocation invalidate old bindings without exposing secrets", async t => {
  const { access } = await fixture(t), first = tokenFixture(), rotated = tokenFixture(credentialId, 0x63);
  await enabled(access);
  const initial = await access.register({ ...first.registration, label: "First" }, allow, signal());
  const bytesBefore = await readFile(access.filename);
  const originalBinding = access.authenticate(first.token, browserProfileId);
  const same = await access.register({ ...first.registration, label: "First" }, () => assert.fail("Idempotent registration must not write"), signal());
  assert.deepEqual(same, { credential: initial.credential, changed: false });
  assert.deepEqual(await readFile(access.filename), bytesBefore);
  const update = await access.register({ ...rotated.registration, label: "Rotated" }, allow, signal());
  assert.equal(update.changed, true);
  assert.equal(update.credential.revision, initial.credential.revision + 1);
  assert.equal(update.credential.createdAt, initial.credential.createdAt);
  assert.equal(access.current(originalBinding), false);
  assert.equal(access.authenticate(first.token, browserProfileId), undefined);
  const currentBinding = access.authenticate(rotated.token, browserProfileId);
  assert.equal(access.current(currentBinding), true);
  assert.equal(access.credentialCount, 1);
  assert.equal(await access.revoke(credentialId, allow, signal()), true);
  assert.equal(access.credentialCount, 0);
  assert.equal(access.current(currentBinding), false);
  assert.equal(access.authenticate(rotated.token, browserProfileId), undefined);
  assert.equal(await access.revoke(credentialId, () => assert.fail("Repeated revocation must not write"), signal()), false);
  assert.equal(await access.revoke("d".repeat(32), () => assert.fail("Unknown credential must not write"), signal()), false);
  const metadata = access.list();
  assert.equal(metadata[0].revision, update.credential.revision + 1);
  assert.ok(metadata[0].revokedAt);
  for (const value of [initial, same, update, metadata]) noSecrets(value, [first, rotated]);
});

test("RemoteAccess installation scope accepts independent Profiles without sharing external environment metadata", async t => {
  const { work } = await fixture(t);
  const installation = new InstallationBootstrapStore(work, agentId, "development");
  await installation.prepare({ endpoints: [publicUrl], portCount: 3 }, allow, signal());
  const bootstrap = installation.privateBootstrap(), access = new RemoteAccess(work, agentId, "development", installation);
  await enabled(access);
  assert.equal(access.credentialCount, 1);
  assert.deepEqual(access.list(), [], "The existing per-Profile list retains its contract");
  const first = access.authenticate(bootstrap.credential.token, "installation-profile-a");
  const second = access.authenticate(bootstrap.credential.token, "installation-profile-b");
  assert.equal(first.credentialScope, "installation");
  assert.equal(second.credentialScope, "installation");
  assert.equal(first.browserProfileId, "installation-profile-a");
  assert.equal(second.browserProfileId, "installation-profile-b");
  assert.equal(first.id, second.id);
  assert.equal(access.current(first), true);
  assert.equal(access.current(second), true);
  assert.equal(Object.hasOwn(first, "externalEnvironmentId"), false);
  assert.equal(Object.hasOwn(second, "externalEnvironmentId"), false);
  assert.equal(access.current({ ...first, credentialScope: undefined }), false, "Installation cannot fall through to a per-Profile binding");
  const legacy = tokenFixture();
  await access.register({ ...legacy.registration, externalEnvironmentId: "only-the-legacy-profile" }, allow, signal());
  assert.equal(access.credentialCount, 2);
  const legacyBinding = access.authenticate(legacy.token, browserProfileId);
  assert.equal(legacyBinding.externalEnvironmentId, "only-the-legacy-profile");
  assert.equal(Object.hasOwn(legacyBinding, "credentialScope"), false);
  assert.equal(access.authenticate(legacy.token, "installation-profile-b"), undefined);
  assert.equal(access.current(legacyBinding), true);
  const before = await readFile(access.filename);
  await assert.rejects(access.register({ id: bootstrap.credential.id, verifier: sha256(bootstrap.credential.token), browserProfileId }, allow, signal()), { code: "INVALID_ARGUMENT" });
  await assert.rejects(access.revoke(bootstrap.credential.id, allow, signal()), { code: "INVALID_ARGUMENT" });
  assert.deepEqual(await readFile(access.filename), before, "The per-Profile API cannot replace the installation authority");
  const safe = JSON.stringify({ metadata: access.installationMetadata(), list: access.list(), first, second });
  assert.ok(!safe.includes(bootstrap.credential.token));
  assert.ok(!safe.includes('"token"'));
  assert.ok(!safe.includes('"verifier"'));
  await installation.revoke(bootstrap.credential.id, allow, signal());
  assert.equal(access.credentialCount, 1);
  assert.equal(access.authenticate(bootstrap.credential.token, "installation-profile-a"), undefined);
  assert.equal(access.current(first), false);
  assert.equal(access.current(second), false);
  assert.equal(access.current(legacyBinding), true);
});

test("RemoteAccess binds an installation authority to the real Agent/profile and endpoint revision", async t => {
  const { work } = await fixture(t);
  const installation = new InstallationBootstrapStore(work, agentId, "development");
  await installation.prepare({ endpoints: [publicUrl], portCount: 3 }, allow, signal());
  assert.throws(() => new RemoteAccess(work, "other-agent", "development", installation), { code: "PROFILE_MISMATCH" });
  assert.throws(() => new RemoteAccess(work, agentId, "production", installation), { code: "PROFILE_MISMATCH" });
  const access = new RemoteAccess(work, agentId, "development", installation), token = installation.privateBootstrap().credential.token;
  await access.configure(access.configurationFor({ enabled: false }), allow, signal());
  assert.equal(access.authenticate(token, browserProfileId), undefined);
  await enabled(access);
  const first = access.authenticate(token, browserProfileId);
  await access.configure(access.configurationFor({ enabled: false }), allow, signal());
  assert.equal(access.current(first), false);
  await enabled(access);
  assert.equal(access.current(first), false, "Re-enabling cannot revive an old installation connection");
  const second = access.authenticate(token, browserProfileId);
  assert.equal(access.current(second), true);
  await installation.configure({ enabled: true, endpoints: [publicUrl, "ws://192.0.2.31:29130/nexum-browser/remote/v1"], portCount: 3 }, allow, signal());
  assert.equal(installation.privateBootstrap().credential.token, token);
  assert.equal(access.current(second), false, "Changed installation configuration fences old authenticated bindings");
  assert.equal(access.current(access.authenticate(token, browserProfileId)), true);
});

test("RemoteAccess uses installation configuration without writing the legacy verifier registry", async t => {
  const { work } = await fixture(t);
  const installation = new InstallationBootstrapStore(work, agentId, "development");
  const endpoints = [publicUrl, "ws://192.0.2.31:29130/nexum-browser/remote/v1"];
  await installation.prepare({ endpoints, portCount: 3 }, allow, signal());
  const access = new RemoteAccess(work, agentId, "development", installation);
  await access.load(allow, signal());
  assert.equal(access.configuration.enabled, true);
  assert.deepEqual(access.allowedPublicUrls, endpoints);
  const first = access.endpointScope;
  await access.configure(access.configurationFor({ enabled: false }), allow, signal());
  assert.equal(access.configuration.enabled, false);
  assert.equal(access.configuration.endpointMode, "automatic");
  assert.equal(access.currentEndpoint(first), false);
  assert.deepEqual(await readdir(work), [".nexum-browser"], "No hidden factory write to data/browser/remote-access.json");
  const next = access.configurationFor({ enabled: true, publicUrl: "192.0.2.40:30130", port: 30100 });
  await access.configure(next, allow, signal());
  assert.deepEqual(access.allowedPublicUrls, ["ws://192.0.2.40:30130/nexum-browser/remote/v1"]);
  assert.equal(access.configuration.endpointMode, "configured");
  assert.equal(access.configuration.portCount, 3);
  assert.deepEqual(await readdir(work), [".nexum-browser"]);
  const restored = new InstallationBootstrapStore(work, agentId, "development");
  await restored.load(allow, signal());
  assert.deepEqual(restored.configuration, access.configuration);
});

test("RemoteAccess keeps live authentication when an identical endpoint only becomes manually configured", async t => {
  const { work } = await fixture(t);
  const installation = new InstallationBootstrapStore(work, agentId, "development");
  await installation.prepare({ endpoints: [publicUrl], portCount: 3 }, allow, signal());
  const access = new RemoteAccess(work, agentId, "development", installation);
  const bootstrap = installation.privateBootstrap(), binding = access.authenticate(bootstrap.credential.token, browserProfileId);
  const endpointRevision = installation.configurationRevision;
  await access.configure(access.configurationFor({ enabled: true, publicUrl }), allow, signal());
  assert.equal(installation.metadata().endpointMode, "configured");
  assert.equal(installation.privateBootstrap().revision, bootstrap.revision + 1);
  assert.equal(installation.metadata().revision, binding.revision, "Configuration does not rotate the credential revision");
  assert.equal(installation.configurationRevision, endpointRevision);
  assert.equal(access.current(binding), true, "An unchanged endpoint cannot leave a Ready peer with invalid authentication");
});

test("RemoteAccess can disable an unprepared no-LAN installation without creating a Token or files", async t => {
  const { work } = await fixture(t);
  const installation = new InstallationBootstrapStore(work, agentId, "development");
  await installation.load(allow, signal());
  const access = new RemoteAccess(work, agentId, "development", installation);
  const writes = target => assert.notEqual(target.access, "write", "A disabled no-op cannot create installation material");
  const next = access.configurationFor({ enabled: false });
  assert.equal(next.enabled, false);
  assert.equal(next.publicUrl, null);
  assert.deepEqual(next.endpoints, []);
  await access.configure(next, writes, signal());
  assert.equal(await installation.configure({ enabled: false }, writes, signal()), undefined);
  assert.equal(installation.metadata(), undefined);
  assert.equal(installation.privateBootstrap(), undefined);
  assert.equal(access.credentialCount, 0);
  assert.deepEqual(access.allowedPublicUrls, []);
  assert.deepEqual(await readdir(work), []);
  assert.throws(() => access.configurationFor({ enabled: true }), { code: "INVALID_ARGUMENT" });
});

test("RemoteAccess reload preserves a real Agent binding and isolates other Agent identities and profiles", async t => {
  const { access, work } = await fixture(t), f = tokenFixture();
  await enabled(access);
  await access.register(f.registration, allow, signal());
  const restored = new RemoteAccess(work, agentId, "development");
  await restored.load(allow, signal());
  assert.equal(restored.unavailable, false);
  assert.deepEqual(restored.list(), access.list());
  const binding = restored.authenticate(f.token, browserProfileId);
  const { configurationRevision: _initialRevision, ...initialIdentity } = access.authenticate(f.token, browserProfileId);
  const { configurationRevision: _restoredRevision, ...restoredIdentity } = binding;
  assert.deepEqual(restoredIdentity, initialIdentity);
  assert.equal(restored.current(binding), true);
  for (const other of [new RemoteAccess(work, "different-agent", "development"), new RemoteAccess(work, agentId, "production")]) {
    await other.load(allow, signal());
    assert.equal(other.unavailable, true);
    assert.equal(other.configuration.enabled, false);
    assert.equal(other.authenticate(f.token, browserProfileId), undefined);
    assert.throws(() => other.list(), { code: "REMOTE_CONFIGURATION_UNAVAILABLE" });
  }
});

test("RemoteAccess prevents an authenticated binding from reviving after a same-port URL change and return", async t => {
  const { access } = await fixture(t), f = tokenFixture();
  await enabled(access);
  await access.register(f.registration, allow, signal());
  const original = access.authenticate(f.token, browserProfileId);
  assert.equal(access.current(original), true);
  await access.configure(access.configurationFor({ enabled: true, publicUrl }), allow, signal());
  assert.equal(access.current(original), true, "Saving identical configuration must retain current connections");
  await access.register(tokenFixture("b".repeat(32), 0x24).registration, allow, signal());
  assert.equal(access.current(original), true, "An unrelated credential must not invalidate this binding");
  const otherUrl = "wss://other.example.test/nexum-browser/remote/v1";
  await access.configure(access.configurationFor({ enabled: true, publicUrl: otherUrl }), allow, signal());
  assert.equal(access.configuration.port, original.port);
  assert.equal(access.current(original), false);
  await access.configure(access.configurationFor({ enabled: true, publicUrl }), allow, signal());
  assert.equal(access.current(original), false, "Returning to the same URL must not revive an old authenticated hello");
  const fresh = access.authenticate(f.token, browserProfileId);
  assert.equal(access.current(fresh), true);
  assert.ok(fresh.configurationRevision > original.configurationRevision);
  await access.configure(access.configurationFor({ enabled: true, publicUrl, portCount: 3 }), allow, signal());
  assert.equal(access.current(fresh), false, "A changed discovery range must invalidate the old authenticated scope");
  await access.configure(access.configurationFor({ enabled: true, publicUrl, portCount: 10 }), allow, signal());
  assert.equal(access.current(fresh), false, "Restoring the old range must not revive its scope");
  assert.equal(access.current(access.authenticate(f.token, browserProfileId)), true);
});

test("RemoteAccess damaged data fails closed with a fixed unavailable state and no credential operations", async t => {
  const { access, work } = await fixture(t), f = tokenFixture();
  await enabled(access);
  await access.register(f.registration, allow, signal());
  const valid = JSON.parse(await readFile(access.filename, "utf8"));
  for (const malformed of ["{", JSON.stringify({ ...valid, version: 2 }),
    JSON.stringify({ ...valid, token: f.token }),
    JSON.stringify({ ...valid, credentials: [...valid.credentials, valid.credentials[0]] }),
    JSON.stringify({ ...valid, configuration: { ...valid.configuration, publicUrl: "https://invalid.example.test" + remoteSocketPath } }),
    JSON.stringify({ ...valid, configuration: { ...valid.configuration, port: 65535 } }),
  ]) {
    await writeFile(access.filename, malformed, { mode: 0o600 });
    const damaged = new RemoteAccess(work, agentId, "development");
    await damaged.load(allow, signal());
    assert.equal(damaged.unavailable, true);
    assert.equal(damaged.configuration.enabled, false);
    assert.equal(damaged.authenticate(f.token, browserProfileId), undefined);
    assert.equal(damaged.current({ id: credentialId, revision: 1, browserProfileId }), false);
    assert.throws(() => damaged.list(), { code: "REMOTE_CONFIGURATION_UNAVAILABLE" });
    assert.throws(() => damaged.configurationFor({ enabled: false }), { code: "REMOTE_CONFIGURATION_UNAVAILABLE" });
    await assert.rejects(damaged.register(f.registration, allow, signal()), { code: "REMOTE_CONFIGURATION_UNAVAILABLE" });
    await assert.rejects(damaged.revoke(credentialId, allow, signal()), { code: "REMOTE_CONFIGURATION_UNAVAILABLE" });
  }
});

test("RemoteAccess refuses symlinked data directories or credential files and hard-linked files", async t => {
  if (process.platform === "win32") return t.skip("Symlink creation requires platform-specific privileges; native Windows acceptance is separate.");
  for (const redirected of ["data", "browser", "file", "hardlink"]) await t.test(redirected, async t => {
    const { access, work } = await fixture(t);
    const outside = path.join(work, "outside");
    await mkdir(outside, { mode: 0o700 });
    const marker = path.join(outside, "marker");
    await writeFile(marker, "unchanged", { mode: 0o600 });
    if (redirected === "data") await symlink(outside, path.join(work, "data"));
    else {
      await mkdir(path.join(work, "data"), { mode: 0o700 });
      if (redirected === "browser") await symlink(outside, access.directory);
      else {
        await mkdir(access.directory, { mode: 0o700 });
        if (redirected === "file") await symlink(marker, access.filename);
        else await link(marker, access.filename);
      }
    }
    await access.load(allow, signal());
    assert.equal(access.unavailable, true);
    await assert.rejects(access.register(tokenFixture().registration, allow, signal()), { code: "REMOTE_CONFIGURATION_UNAVAILABLE" });
    assert.equal(await readFile(marker, "utf8"), "unchanged");
  });
});

test("RemoteAccess persists private verifier-only files and rejects a broadly readable credential file", async t => {
  const { access, work } = await fixture(t), f = tokenFixture();
  await access.register(f.registration, allow, signal());
  const body = await readFile(access.filename, "utf8");
  assert.equal(JSON.parse(body).credentials[0].verifier, sha256(f.token));
  assert.ok(!body.includes(f.token));
  assert.ok(!body.includes(f.secret));
  assert.ok(!body.includes('"token"'));
  await noTemporaryFiles(access);
  if (process.platform !== "win32") {
    assert.equal((await lstat(access.directory)).mode & 0o777, 0o700);
    assert.equal((await lstat(access.filename)).mode & 0o777, 0o600);
    await chmod(access.filename, 0o644);
    const insecure = new RemoteAccess(work, agentId, "development");
    await insecure.load(allow, signal());
    assert.equal(insecure.unavailable, true);
    assert.equal(insecure.authenticate(f.token, browserProfileId), undefined);
  }
});

test("RemoteAccess cancels before publication and leaves the prior atomic file and in-memory metadata intact", async t => {
  const { access } = await fixture(t), first = tokenFixture(), next = tokenFixture("b".repeat(32), 0x51);
  await access.register(first.registration, allow, signal());
  const prior = await readFile(access.filename), metadata = access.list();
  const cancellation = new Error("fixture-cancelled-before-publication");
  const controller = new AbortController();
  await assert.rejects(access.register(next.registration, target => {
    if (target.access === "write" && target.value === access.directory) controller.abort(cancellation);
  }, controller.signal), cause => cause === cancellation);
  assert.deepEqual(await readFile(access.filename), prior);
  assert.deepEqual(access.list(), metadata);
  await noTemporaryFiles(access);
  const rejected = Object.assign(new Error("fixture-write-authorization-rejected"), { code: "PERMISSION_DENIED" });
  let filenameWrites = 0;
  await assert.rejects(access.register(next.registration, target => {
    if (target.access === "write" && target.value === access.filename && ++filenameWrites === 2) throw rejected;
  }, signal()), cause => cause === rejected);
  assert.equal(filenameWrites, 2);
  assert.deepEqual(await readFile(access.filename), prior);
  assert.deepEqual(access.list(), metadata);
  await noTemporaryFiles(access);
});

test("RemoteAccess rechecks cancellation after final authorization before the atomic rename", async t => {
  const { access } = await fixture(t);
  await access.configure(access.configurationFor({ enabled: false, port: 29130 }), allow, signal());
  const prior = await readFile(access.filename);
  const controller = new AbortController(), cancellation = new Error("fixture-final-authorization-cancelled");
  let filenameWrites = 0;
  await assert.rejects(access.configure(access.configurationFor({ enabled: false, port: 29131 }), target => {
    if (target.access === "write" && target.value === access.filename && ++filenameWrites === 2) controller.abort(cancellation);
  }, controller.signal), cause => cause === cancellation);
  assert.equal(filenameWrites, 2);
  assert.equal(access.configuration.port, 29130);
  assert.deepEqual(await readFile(access.filename), prior);
  await noTemporaryFiles(access);
});
