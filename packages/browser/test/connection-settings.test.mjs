import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { browserToken, remoteAddress, remoteEndpoints, generateBrowserToken, tokenRegistration,
  proposedConnectionSettings, publicConnectionSettings, storedConnectionSettings, remoteAddresses } from "../browser-extension/connection-settings.js";

test("remote settings normalize IP starting ports and optional WS or WSS paths without ambiguous URLs", () => {
  assert.equal(remoteAddress("wss://AGENT.example:443/nexum-browser/remote/v1"), "wss://agent.example/nexum-browser/remote/v1");
  assert.equal(remoteAddress("203.0.113.7:29130"), "ws://203.0.113.7:29130/nexum-browser/remote/v1");
  assert.equal(remoteAddress("ws://203.0.113.7:29130/"), "ws://203.0.113.7:29130/nexum-browser/remote/v1");
  assert.equal(remoteAddress("[2001:db8::1]:29130"), "ws://[2001:db8::1]:29130/nexum-browser/remote/v1");
  for (const value of ["https://agent.example/nexum-browser/remote/v1", "agent.example:29130",
    "wss://user:secret@agent.example/nexum-browser/remote/v1", "wss://@agent.example/nexum-browser/remote/v1",
    "wss://agent.example/nexum-browser/remote/v1?", "wss://agent.example/nexum-browser/remote/v1#",
    "wss://agent.example/nexum-browser/v1", "ws://agent.example/other/../", "ws://agent.example\\nexum-browser/remote/v1",
    "wss://ag\nent.example/nexum-browser/remote/v1"])
    assert.throws(() => remoteAddress(value), { code: "INVALID_ARGUMENT" });
});

test("Remote port discovery is bounded to one configured host and between one and ten ports", () => {
  assert.deepEqual(remoteEndpoints("203.0.113.7:29130", 3), [29130, 29131, 29132].map(port => `ws://203.0.113.7:${port}/nexum-browser/remote/v1`));
  assert.equal(remoteEndpoints("203.0.113.7:29130").length, 10);
  assert.deepEqual(remoteEndpoints("wss://agent.example", 2), ["wss://agent.example/nexum-browser/remote/v1", "wss://agent.example:444/nexum-browser/remote/v1"]);
  for (const count of [0, 11, 1.5, "2", null]) assert.throws(() => remoteEndpoints("203.0.113.7:29130", count), { code: "INVALID_ARGUMENT" });
  assert.throws(() => remoteEndpoints("203.0.113.7:65535", 2), { code: "INVALID_ARGUMENT" });
  assert.throws(() => remoteEndpoints("203.0.113.7:0", 1), { code: "INVALID_ARGUMENT" });
  assert.equal(storedConnectionSettings({ mode: "remote", revision: "known", remoteUrl: "203.0.113.7:29130" }).portCount, 10);
});

test("browser credentials use WebCrypto entropy and expose only the explicitly requested verifier registration", async () => {
  const token = generateBrowserToken(), second = generateBrowserToken();
  assert.notEqual(token, second);
  assert.match(token, /^nxbt1\.[0-9a-f]{32}\.[A-Za-z0-9_-]{43}$/);
  const registration = await tokenRegistration(token, "actual-profile");
  assert.deepEqual(Object.keys(registration), ["id", "verifier", "browserProfileId"]);
  assert.equal(registration.id, browserToken(token).id);
  assert.equal(registration.verifier, createHash("sha256").update(token, "utf8").digest("hex"));
  assert.equal(registration.browserProfileId, "actual-profile");
  const settings = { mode: "remote", revision: "scope", remoteUrl: "wss://agent.example/nexum-browser/remote/v1", token };
  assert.deepEqual(publicConnectionSettings(settings), { mode: "remote", remoteUrl: settings.remoteUrl, remoteUrls: [settings.remoteUrl], portCount: 10, hasToken: true, pinnedAgent: null, automaticCredential: false, addressOverride: false });
  assert.ok(!JSON.stringify(publicConnectionSettings(settings)).includes(token));
  for (const invalid of ["Agent Token", "nxbt1.short.secret", " " + token, token + " "])
    assert.throws(() => browserToken(invalid), { code: "INVALID_ARGUMENT" });
});

test("saving another endpoint cannot silently forward the prior Browser credential", () => {
  const token = generateBrowserToken(), current = { mode: "remote", remoteUrl: "wss://a.example/nexum-browser/remote/v1", token, revision: "scope-a" };
  assert.equal(proposedConnectionSettings({ mode: "remote", remoteUrl: current.remoteUrl, token: "" }, current).revision, "scope-a");
  assert.throws(() => proposedConnectionSettings({ mode: "remote", remoteUrl: "wss://b.example/nexum-browser/remote/v1", token: "" }, current), { code: "INVALID_ARGUMENT" });
  const explicit = proposedConnectionSettings({ mode: "remote", remoteUrl: "wss://b.example/nexum-browser/remote/v1", token: generateBrowserToken() }, current);
  assert.notEqual(explicit.revision, current.revision);
  assert.notEqual(explicit.token, token);
  const countChanged = proposedConnectionSettings({ mode: "remote", remoteUrl: current.remoteUrl, portCount: 2 }, current);
  assert.notEqual(countChanged.revision, current.revision);
  assert.equal(countChanged.token, token);
});

test("multiple Agent start addresses normalize in order and expand into at most 160 bounded candidates", () => {
  const urls = remoteAddresses(' 10.0.0.2:29130\n\nws://10.0.0.3:29130/\n10.0.0.2:29130 ');
  assert.deepEqual(urls, ['ws://10.0.0.2:29130/nexum-browser/remote/v1', 'ws://10.0.0.3:29130/nexum-browser/remote/v1']);
  assert.deepEqual(remoteEndpoints(urls, 2), [
    'ws://10.0.0.2:29130/nexum-browser/remote/v1','ws://10.0.0.2:29131/nexum-browser/remote/v1',
    'ws://10.0.0.3:29130/nexum-browser/remote/v1','ws://10.0.0.3:29131/nexum-browser/remote/v1']);
  assert.equal(remoteEndpoints(Array.from({length:16},(_,i)=>`10.0.0.${i+1}:29130`),10).length,160);
  for(const input of [[],Array.from({length:17},(_,i)=>`10.0.0.${i+1}:29130`),['10.0.0.1:29130','bad'],['10.0.0.1:65535','10.0.0.2:29130']])
    assert.throws(()=>remoteEndpoints(input,2),{code:'INVALID_ARGUMENT'});
});

test("address edits retain only pinned Agent credentials, and stale preferred endpoints are dropped", () => {
  const first='ws://10.0.0.1:29130/nexum-browser/remote/v1', second='ws://10.0.0.2:29130/nexum-browser/remote/v1';
  const current={mode:'remote',remoteUrl:first,remoteUrls:[first],portCount:2,revision:'old',token:generateBrowserToken(),lastEndpoint:first};
  assert.throws(()=>proposedConnectionSettings({mode:'remote',remoteUrls:[first,second]},current),{code:'INVALID_ARGUMENT'});
  const pinned={...current,pinnedAgent:{id:'agent-a',profile:'development'}};
  const next=proposedConnectionSettings({mode:'remote',remoteUrls:[second]},pinned);
  assert.equal(next.token,pinned.token);assert.deepEqual(next.pinnedAgent,pinned.pinnedAgent);
  assert.equal(next.lastEndpoint,undefined);assert.notEqual(next.revision,current.revision);
  const restored=storedConnectionSettings({...next,lastEndpoint:first});
  assert.equal(restored.lastEndpoint,undefined);assert.deepEqual(restored.remoteUrls,[second]);
});
