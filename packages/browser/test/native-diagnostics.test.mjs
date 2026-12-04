import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { nativeStorageDiagnosticFacts } from "./helpers/native-diagnostics.mjs";

const empty = {
  hasBrowserProfileId: false, hasBrowserSessionId: false,
  connection: { mode: "unknown", hasRemoteUrl: false, hasToken: false },
  scope: { mode: "unknown", hasAgentId: false },
  owned: { count: 0, keys: 0, buttons: 0, streams: 0 },
  closedLeaseCount: 0, visualMarkerCount: 0,
};

test("native storage diagnostics retain only fixed connection and resource facts", () => {
  const facts = nativeStorageDiagnosticFacts({ nexumBrowserProfileId: "fixture-profile", nexumConnectionSettings: {
    mode: "remote", remoteUrl: "ws://127.0.0.1:29130/nexum-browser/remote/v1", token: "fixture-credential", revision: "fixture-revision",
  } }, { nexumBrowserSessionId: "fixture-session", nexumConnectionScope: { mode: "remote", agentId: "fixture-agent" },
    nexumOwnedControls: [{ keys: ["A", "B"], buttons: ["left"], streams: ["one"] }, { keys: ["C"], buttons: [], streams: ["two", "three"] }],
    nexumClosedLeases: [{}, {}], nexumVisualMarkers: [{}],
  });
  assert.deepEqual(facts, { hasBrowserProfileId: true, hasBrowserSessionId: true,
    connection: { mode: "remote", hasRemoteUrl: true, hasToken: true }, scope: { mode: "remote", hasAgentId: true },
    owned: { count: 2, keys: 3, buttons: 1, streams: 3 }, closedLeaseCount: 2, visualMarkerCount: 1 });
});

test("native storage diagnostics never serialize raw credentials, identifiers or unknown nested storage", () => {
  const token = "nxbt1." + "a".repeat(32) + "." + "B".repeat(43), verifier = "c".repeat(64), agentToken = "nx_agt_SYNTHETIC_SECRET";
  const local = { nexumBrowserProfileId: token, nexumConnectionSettings: { mode: "remote", remoteUrl: agentToken, token,
    revision: verifier, nested: { token, verifier } }, legacyToken: agentToken, arbitrary: { token, verifier } };
  const session = { nexumBrowserSessionId: token, nexumConnectionScope: { mode: "local", agentId: agentToken, endpoint: token, revision: verifier },
    nexumOwnedControls: [{ keys: [token], buttons: [verifier], streams: [agentToken], runId: token, nested: { token } }],
    nexumClosedLeases: [{ token, verifier }], nexumVisualMarkers: [{ token, verifier }], arbitrary: { token, verifier } };
  const facts = nativeStorageDiagnosticFacts(local, session), serialized = JSON.stringify(facts);
  // Compare a boolean, so a regression cannot print a leaked secret as actual.
  assert.equal([token, verifier, agentToken].some(secret => serialized.includes(secret)), false,
    "Only presence flags and bounded counts may leave the Worker.");
  assert.deepEqual(facts, { hasBrowserProfileId: true, hasBrowserSessionId: true,
    connection: { mode: "remote", hasRemoteUrl: true, hasToken: true }, scope: { mode: "local", hasAgentId: true },
    owned: { count: 1, keys: 1, buttons: 1, streams: 1 }, closedLeaseCount: 1, visualMarkerCount: 1 });
});

test("native storage diagnostics ignore getters and inherited storage or control fields", () => {
  let reads = 0;
  const throwing = { get() { reads++; throw Error("Synthetic getter must not execute."); }, enumerable: true };
  const local = Object.create({ nexumBrowserProfileId: "inherited-secret" });
  const settings = {};
  for (const name of ["mode", "token", "remoteUrl"]) Object.defineProperty(settings, name, throwing);
  Object.defineProperty(local, "nexumConnectionSettings", { value: settings });
  Object.defineProperty(local, "legacyToken", throwing);
  const control = Object.create({ keys: ["inherited-secret"], streams: ["inherited-secret"] });
  Object.defineProperty(control, "buttons", throwing);
  const controls = [control];
  Object.defineProperty(controls, "1", throwing);
  const session = Object.create({ nexumBrowserSessionId: "inherited-secret", nexumConnectionScope: { mode: "remote", agentId: "inherited-secret" } });
  Object.defineProperty(session, "nexumOwnedControls", { value: controls });
  Object.defineProperty(session, "nexumClosedLeases", throwing);
  const facts = nativeStorageDiagnosticFacts(local, session);
  assert.equal(reads, 0);
  assert.deepEqual(facts, { ...empty, owned: { count: 2, keys: 0, buttons: 0, streams: 0 } });
});

test("native storage diagnostics reject malformed facts without copying arbitrary values", () => {
  for (const malformed of [undefined, null, false, 42, "storage-secret", () => "storage-secret", []])
    assert.deepEqual(nativeStorageDiagnosticFacts(malformed, malformed), empty);
  const facts = nativeStorageDiagnosticFacts({ nexumBrowserProfileId: { token: "secret" }, nexumConnectionSettings: {
    mode: "remote-but-untrusted", remoteUrl: 42, token: { raw: "secret" },
  } }, { nexumBrowserSessionId: 42, nexumConnectionScope: { mode: "production", agentId: [] },
    nexumOwnedControls: { length: 10 }, nexumClosedLeases: new Uint8Array(2), nexumVisualMarkers: "secret" });
  assert.deepEqual(facts, empty);
});

test("native storage diagnostics bound sparse resource counts and iteration", () => {
  const huge = new Array(2 ** 31), controls = new Array(2 ** 31);
  controls[0] = { keys: huge, buttons: huge, streams: huge };
  const facts = nativeStorageDiagnosticFacts({}, { nexumOwnedControls: controls, nexumClosedLeases: huge, nexumVisualMarkers: huge });
  assert.deepEqual(facts, { ...empty, owned: { count: 1024, keys: 1024, buttons: 1024, streams: 1024 }, closedLeaseCount: 1024, visualMarkerCount: 1024 });
});

test("native storage diagnostics run as a standalone Worker expression in another realm", () => {
  const expression = `(${nativeStorageDiagnosticFacts.toString()})({nexumBrowserProfileId:'profile',nexumConnectionSettings:{mode:'local'}},{nexumBrowserSessionId:'session',nexumConnectionScope:{mode:'local'},nexumOwnedControls:[{keys:['Shift'],buttons:[],streams:[]}]})`;
  const facts = JSON.parse(JSON.stringify(vm.runInNewContext(expression, Object.freeze({}), { timeout: 1000 })));
  assert.deepEqual(facts, { ...empty, hasBrowserProfileId: true, hasBrowserSessionId: true,
    connection: { mode: "local", hasRemoteUrl: false, hasToken: false }, scope: { mode: "local", hasAgentId: false },
    owned: { count: 1, keys: 1, buttons: 0, streams: 0 } });
});
