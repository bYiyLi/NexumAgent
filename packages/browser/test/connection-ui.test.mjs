import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mountOptions } from "../browser-extension/options.js";
import { mountPopup } from "../browser-extension/popup.js";
import { connectionView, errorMessage, registrationText, remoteAddress, remoteAddresses, remoteRange, validToken } from "../browser-extension/connection-ui.js";

const url = "wss://agent.example.test/nexum-browser/remote/v1";
const token = "nxbt1." + "a".repeat(32) + "." + "b".repeat(43);
const registration = { id: "a".repeat(32), verifier: "c".repeat(64), browserProfileId: "browser-profile-test" };
const snapshot = (extra = {}) => ({
  settings: { mode: "remote", remoteUrl: url, hasToken: true, portCount: 10 },
  connection: { phase: "offline", connected: false },
  ...extra,
});

class Element {
  textContent = ""; value = ""; checked = false; disabled = false; hidden = false;
  dataset = {}; attributes = new Map(); handlers = new Map(); focused = false; selected = false;
  set innerHTML(_value) { throw new Error("UI must not parse server text as HTML."); }
  setAttribute(key, value) { this.attributes.set(key, value); }
  addEventListener(type, handler) { (this.handlers.get(type) ?? this.handlers.set(type, []).get(type)).push(handler); }
  async emit(type) {
    const event = { preventDefault() {} };
    for (const handler of this.handlers.get(type) ?? []) await handler(event);
  }
  focus() { this.focused = true; }
  select() { this.selected = true; }
}

function documentFixture({ clipboard } = {}) {
  const names = ["connection-status", "connection-mode", "connection-agent", "connection-agent-full", "full-agent-row", "connection-profile", "connection-detail", "connection-environment", "environment-row", "connection-endpoint", "endpoint-row", "popup-feedback", "open-settings", "connection-form", "mode-local", "mode-remote", "remote-fields", "remote-url", "remote-port-count", "remote-range-summary", "remote-port-count-error", "remote-token", "remote-url-error", "remote-token-error", "options-feedback", "saved-token-status", "save-settings", "generate-credential", "copy-registration", "clear-credential", "registration-panel", "registration-material", "advanced-credentials", "restore-agent-defaults"];
  const elements = Object.fromEntries(names.map(name => [name, new Element()]));
  elements["remote-port-count"].value = "10";
  const document = { getElementById: id => {
    assert.ok(elements[id], "Unexpected element: " + id);
    return elements[id];
  } };
  if (clipboard) document.defaultView = {
    navigator: { clipboard }, setInterval: () => 1, clearInterval() {}, addEventListener() {},
  };
  return { document, elements, byId: document.getElementById };
}

function runtimeFixture(handler) {
  const messages = [];
  return {
    messages,
    async sendMessage(message) { messages.push(message); return { ok: true, value: await handler(message) }; },
    async openOptionsPage() {},
  };
}

test("connection forms normalize WS/WSS start addresses and reject unsafe endpoint forms", () => {
  assert.equal(remoteAddress("  WSS://AGENT.EXAMPLE.TEST:443/nexum-browser/remote/v1  "), url);
  assert.equal(remoteAddress("192.0.2.10:29140"), "ws://192.0.2.10:29140/nexum-browser/remote/v1");
  assert.equal(remoteAddress("ws://192.0.2.10:29140/"), "ws://192.0.2.10:29140/nexum-browser/remote/v1");
  assert.equal(remoteAddress("wss://agent.example.test"), url);
  for (const value of ["https://agent.example.test/nexum-browser/remote/v1", url + "?token=secret", url + "#secret", url + "?", url + "#", "wss://user:secret@agent.example.test/nexum-browser/remote/v1", "wss://@agent.example.test/nexum-browser/remote/v1", "wss://age\tnt.example.test/nexum-browser/remote/v1", url + "/", "not a URL"]) assert.equal(remoteAddress(value), undefined, value);
  assert.deepEqual(remoteRange("192.0.2.10:65534", 2), ["ws://192.0.2.10:65534/nexum-browser/remote/v1", "ws://192.0.2.10:65535/nexum-browser/remote/v1"]);
  assert.equal(remoteRange("192.0.2.10:65534", 3), undefined);
  assert.equal(validToken(token), true);
  assert.equal(validToken("agent-token-sensitive"), false);
  assert.equal(validToken(token + "x"), false);
  assert.equal(validToken(""), false);
  assert.equal(errorMessage({ code: "UNKNOWN", message: token }).includes(token), false);
  assert.equal(typeof errorMessage({ code: "toString" }), "string");
});

test("multiple addresses normalize each line, preserve order, and validate every port range", () => {
  const first = "ws://192.0.2.10:29140/nexum-browser/remote/v1";
  const second = "ws://[::1]:29140/nexum-browser/remote/v1";
  assert.deepEqual(remoteAddresses("\n192.0.2.10:29140\r\n[::1]:29140\n192.0.2.10:29140\n"), [first, second]);
  assert.deepEqual(remoteRange([first, second], 2), [first, second, first.replace(":29140/", ":29141/"), second.replace(":29140/", ":29141/")]);
  assert.equal(remoteAddresses("192.0.2.10:29140\nhttps://other.example.test"), undefined);
  assert.equal(remoteAddresses(Array.from({ length: 17 }, (_, index) => `192.0.2.${index + 1}:29140`)), undefined);
  assert.equal(remoteRange([first, "192.0.2.11:65535"], 2), undefined);
});

test("registration copy serializes only the three non-secret registration fields", () => {
  const text = registrationText({ ...registration, token, privateKey: "do not copy" });
  assert.deepEqual(JSON.parse(text), registration);
  assert.equal(text.includes(token), false);
  assert.equal(text.includes("privateKey"), false);
  assert.throws(() => registrationText({ ...registration, verifier: "malformed" }), { code: "PROTOCOL_MISMATCH" });
  assert.throws(() => connectionView({ settings: { mode: "remote" }, connection: {} }), { code: "PROTOCOL_MISMATCH" });
  for (const mode of ["local", "remote"]) assert.throws(() => connectionView(snapshot({
    settings: { mode, remoteUrl: url, hasToken: true },
    connection: { connected: true, phase: "connected" },
  })), { code: "PROTOCOL_MISMATCH" });
});

test("connection progress shows the actual candidate and timeout never exposes endpoint query text", () => {
  const progress = connectionView(snapshot({ connection: { connected: false, phase: "connecting",
    candidate: "ws://192.168.81.4:29133/nexum-browser/remote/v1", candidateIndex: 4, candidateCount: 10 } }));
  assert.equal(progress.label, "正在连接");
  assert.equal(progress.detail, "正在尝试 192.168.81.4:29133（4/10）");
  const timeout = connectionView(snapshot({ connection: { connected: false, phase: "offline", lastFailure: "HANDSHAKE_TIMEOUT" } }));
  assert.equal(timeout.label, "未连接");
  assert.match(timeout.detail, /超时/);
  const unsafe = connectionView(snapshot({ connection: { connected: false, phase: "connecting",
    candidate: "ws://example.test:29130/?token=private", candidateIndex: 1, candidateCount: 1 } }));
  assert.equal(unsafe.detail, "");
});

test("Options never backfills a stored token and refuses to carry it to a changed address", async () => {
  const f = documentFixture();
  const runtime = runtimeFixture(async () => snapshot({ settings: { mode: "remote", remoteUrl: url, hasToken: true, token } }));
  const view = await mountOptions(f.document, runtime);
  assert.equal(f.byId("remote-token").value, "");
  f.byId("remote-url").value = "wss://other.example.test/nexum-browser/remote/v1";
  await f.byId("connection-form").emit("submit");
  assert.equal(runtime.messages.length, 1);
  assert.match(f.byId("remote-token-error").textContent, /输入专用凭据/);
  assert.equal(f.byId("remote-token").focused, true);
  assert.equal(f.byId("remote-token").attributes.get("aria-invalid"), "true");
  assert.equal(f.byId("advanced-credentials").open, true);
  assert.match(f.byId("options-feedback").textContent, /输入专用凭据/);
  view.dispose();
});

test("Options submits one explicit token then clears it, and local saves never transmit a pasted secret", async () => {
  const f = documentFixture();
  const runtime = runtimeFixture(async message => message.type === "nexum.connection.save"
    ? snapshot({ settings: { mode: message.settings.mode, remoteUrls: message.settings.remoteUrls ?? [url], hasToken: true } }) : snapshot());
  const view = await mountOptions(f.document, runtime);
  f.byId("remote-url").value = "wss://other.example.test/nexum-browser/remote/v1";
  f.byId("remote-token").value = token;
  await f.byId("connection-form").emit("submit");
  assert.deepEqual(runtime.messages[1], { type: "nexum.connection.save", settings: { mode: "remote", remoteUrls: ["wss://other.example.test/nexum-browser/remote/v1"], portCount: 10, token } });
  assert.equal(f.byId("remote-token").value, "");
  f.byId("mode-local").checked = true;
  f.byId("mode-remote").checked = false;
  f.byId("remote-token").value = token;
  await f.byId("connection-form").emit("submit");
  assert.deepEqual(runtime.messages[2], { type: "nexum.connection.save", settings: { mode: "local", portCount: 10 } });
  assert.equal(f.byId("remote-token").value, "");
  view.dispose();
});

test("Options permits the saved credential only for the same canonical endpoint", async () => {
  const f = documentFixture();
  const runtime = runtimeFixture(async () => snapshot());
  const view = await mountOptions(f.document, runtime);
  f.byId("remote-url").value = "wss://AGENT.EXAMPLE.TEST:443/nexum-browser/remote/v1";
  await f.byId("connection-form").emit("submit");
  assert.deepEqual(runtime.messages[1], { type: "nexum.connection.save", settings: { mode: "remote", remoteUrls: [url], portCount: 10 } });
  view.dispose();
});

test("private automatic credentials save multiple addresses without exposing or replacing the token", async () => {
  const f = documentFixture();
  const pinnedAgent = { id: "agt_private", profile: "development" };
  let settings = { mode: "remote", remoteUrls: [url], remoteUrl: url, portCount: 2, hasToken: true, pinnedAgent, automaticCredential: true, token };
  const runtime = runtimeFixture(async message => {
    if (message.type === "nexum.connection.save") settings = { ...settings, ...message.settings };
    return snapshot({ settings });
  });
  const view = await mountOptions(f.document, runtime);
  assert.equal(f.byId("remote-token").value, "");
  assert.match(f.byId("saved-token-status").textContent, /自动管理/);
  assert.equal(f.byId("remote-token").disabled, true);
  assert.equal(f.byId("generate-credential").disabled, true);
  assert.equal(f.byId("clear-credential").disabled, true);
  f.byId("remote-url").value = "192.0.2.10:29140\n\n192.0.2.11:29140\n192.0.2.10:29140";
  await f.byId("remote-url").emit("input");
  assert.match(f.byId("remote-range-summary").textContent, /192\.0\.2\.10 端口 29140–29141.*192\.0\.2\.11 端口 29140–29141/);
  await f.byId("connection-form").emit("submit");
  const addresses = ["ws://192.0.2.10:29140/nexum-browser/remote/v1", "ws://192.0.2.11:29140/nexum-browser/remote/v1"];
  assert.deepEqual(runtime.messages[1], { type: "nexum.connection.save", settings: { mode: "remote", remoteUrls: addresses, portCount: 2 } });
  assert.equal(f.byId("remote-url").value, addresses.join("\n"));
  assert.equal(f.byId("remote-token").value, "");
  assert.deepEqual(runtime.messages.map(message => message.type), ["nexum.connection.get", "nexum.connection.save"]);
  assert.match(f.byId("options-feedback").textContent, /绑定的 Agent/);
  view.dispose();
});

test("private bundle credentials cannot be replaced, cleared, or leaked through manual UI actions", async () => {
  const f = documentFixture();
  const runtime = runtimeFixture(async () => snapshot({ settings: {
    mode: "remote", remoteUrls: [url], hasToken: true, automaticCredential: true,
    pinnedAgent: { id: "agt_private", profile: "development" },
  } }));
  const view = await mountOptions(f.document, runtime);
  await f.byId("generate-credential").emit("click");
  await f.byId("clear-credential").emit("click");
  assert.deepEqual(runtime.messages.map(message => message.type), ["nexum.connection.get"]);
  f.byId("remote-token").value = token;
  await f.byId("connection-form").emit("submit");
  assert.deepEqual(runtime.messages[1], { type: "nexum.connection.save", settings: { mode: "remote", remoteUrls: [url], portCount: 10 } });
  assert.equal(f.byId("remote-token").value, "");
  view.dispose();
});

test("a pinned manual credential keeps its Agent binding when saved addresses change", async () => {
  const f = documentFixture();
  const runtime = runtimeFixture(async () => snapshot({ settings: {
    mode: "remote", remoteUrls: [url], portCount: 10, hasToken: true,
    pinnedAgent: { id: "agt_pinned", profile: "production" }, automaticCredential: false,
  } }));
  const view = await mountOptions(f.document, runtime);
  f.byId("remote-url").value = "192.0.2.10:29140\n192.0.2.11:29140";
  await f.byId("connection-form").emit("submit");
  assert.deepEqual(runtime.messages[1], { type: "nexum.connection.save", settings: { mode: "remote", remoteUrls: [
    "ws://192.0.2.10:29140/nexum-browser/remote/v1", "ws://192.0.2.11:29140/nexum-browser/remote/v1",
  ], portCount: 10 } });
  assert.equal(f.byId("remote-token").value, "");
  view.dispose();
});

test("an invalid line or any overflowing range prevents a multi-address save", async () => {
  const f = documentFixture();
  const runtime = runtimeFixture(async () => snapshot({ settings: {
    mode: "remote", remoteUrls: [url], portCount: 2, hasToken: true, automaticCredential: true,
  } }));
  const view = await mountOptions(f.document, runtime);
  f.byId("remote-url").value = "192.0.2.10:29140\nhttps://invalid.example.test";
  await f.byId("connection-form").emit("submit");
  assert.equal(runtime.messages.length, 1);
  assert.equal(f.byId("remote-url").attributes.get("aria-invalid"), "true");
  f.byId("remote-url").value = "192.0.2.10:29140\n192.0.2.11:65535";
  await f.byId("connection-form").emit("submit");
  assert.equal(runtime.messages.length, 1);
  assert.match(f.byId("remote-port-count-error").textContent, /65535/);
  view.dispose();
});

test("revoked automatic credentials stay visible as revoked without generation or registration replay", async () => {
  const f = documentFixture();
  const runtime = runtimeFixture(async () => snapshot({
    settings: { mode: "remote", remoteUrls: [url], portCount: 10, hasToken: true, automaticCredential: true },
    connection: { phase: "offline", connected: false, lastFailure: "CREDENTIAL_REVOKED" },
  }));
  const view = await mountOptions(f.document, runtime);
  assert.equal(f.byId("connection-status").textContent, "凭据已撤销");
  assert.match(f.byId("connection-detail").textContent, /已被目标 Agent 撤销/);
  assert.match(f.byId("saved-token-status").textContent, /保存地址不会恢复/);
  await f.byId("connection-form").emit("submit");
  assert.match(f.byId("options-feedback").textContent, /不会自动重新生成/);
  assert.deepEqual(runtime.messages.map(message => message.type), ["nexum.connection.get", "nexum.connection.save"]);
  assert.equal(f.byId("remote-token").value, "");
  view.dispose();
});

test("a private installation without a LAN address shows its actual blocked error without generating credentials", async () => {
  const f = documentFixture();
  const messages = [];
  const runtime = { async sendMessage(message) {
    messages.push(message);
    return message.type === "nexum.connection.get" ? { ok: true, value: snapshot({
      settings: { mode: "remote", remoteUrl: "", remoteUrls: [], portCount: 10, hasToken: true,
        pinnedAgent: { id: "agt_private", profile: "development" }, automaticCredential: true },
      connection: { phase: "blocked", connected: false, connectionMode: "remote", lastFailure: "INSTALLATION_ADDRESS_UNAVAILABLE" },
    }) } : { ok: false, error: { code: "INSTALLATION_ADDRESS_UNAVAILABLE", message: token } };
  } };
  const view = await mountOptions(f.document, runtime);
  assert.equal(f.byId("connection-status").dataset.state, "error");
  assert.match(f.byId("connection-detail").textContent, /没有可用的局域网地址/);
  assert.equal(f.byId("remote-token").value, "");
  assert.equal(f.byId("generate-credential").disabled, true);
  assert.equal(f.byId("clear-credential").disabled, true);
  await f.byId("generate-credential").emit("click");
  await f.byId("clear-credential").emit("click");
  f.byId("remote-url").value = "192.0.2.10:29140";
  f.byId("remote-token").value = token;
  await f.byId("connection-form").emit("submit");
  assert.deepEqual(messages.map(message => message.type), ["nexum.connection.get", "nexum.connection.save"]);
  assert.equal(Object.hasOwn(messages[1].settings, "token"), false);
  assert.match(f.byId("options-feedback").textContent, /恢复网络后重新启动插件/);
  assert.equal(f.byId("options-feedback").textContent.includes(token), false);
  assert.equal(f.byId("remote-token").value, "");
  view.dispose();
});

test("restoring Agent defaults sends one explicit request and restores both addresses and port count", async () => {
  const f = documentFixture();
  const pinnedAgent = { id: "agt_private", profile: "development" };
  let finish;
  const runtime = runtimeFixture(async message => message.type === "nexum.connection.defaults"
    ? await new Promise(resolve => { finish = resolve; })
    : snapshot({ settings: { mode: "remote", remoteUrls: [url], portCount: 3, hasToken: true,
      automaticCredential: true, addressOverride: true, pinnedAgent } }));
  const view = await mountOptions(f.document, runtime);
  assert.equal(f.byId("restore-agent-defaults").hidden, false);
  assert.equal(f.byId("restore-agent-defaults").disabled, false);
  const first = f.byId("restore-agent-defaults").emit("click");
  await f.byId("restore-agent-defaults").emit("click");
  assert.deepEqual(runtime.messages[1], { type: "nexum.connection.defaults" });
  assert.equal(f.byId("restore-agent-defaults").disabled, true);
  const addresses = ["ws://192.0.2.10:29140/nexum-browser/remote/v1", "ws://192.0.2.11:29140/nexum-browser/remote/v1"];
  finish(snapshot({ settings: { mode: "remote", remoteUrls: addresses, portCount: 10, hasToken: true,
    automaticCredential: true, addressOverride: false, pinnedAgent } }));
  await first;
  assert.deepEqual(runtime.messages.map(message => message.type), ["nexum.connection.get", "nexum.connection.defaults"]);
  assert.equal(f.byId("remote-url").value, addresses.join("\n"));
  assert.equal(f.byId("remote-port-count").value, "10");
  assert.equal(f.byId("remote-token").value, "");
  assert.equal(f.byId("restore-agent-defaults").disabled, true);
  assert.match(f.byId("options-feedback").textContent, /默认地址和端口数量/);
  view.dispose();
});

test("a lost defaults reply keeps the actual draft without replaying or sending credentials", async () => {
  const f = documentFixture();
  const runtime = runtimeFixture(async message => {
    if (message.type === "nexum.connection.defaults") throw new Error(token);
    return snapshot({ settings: { mode: "remote", remoteUrls: [url], portCount: 3, hasToken: true,
      automaticCredential: true, addressOverride: true } });
  });
  const view = await mountOptions(f.document, runtime);
  await f.byId("restore-agent-defaults").emit("click");
  assert.deepEqual(runtime.messages, [{ type: "nexum.connection.get" }, { type: "nexum.connection.defaults" }]);
  assert.equal(f.byId("remote-url").value, url);
  assert.equal(f.byId("remote-port-count").value, "3");
  assert.equal(f.byId("options-feedback").dataset.state, "error");
  assert.equal(f.byId("options-feedback").textContent.includes(token), false);
  assert.equal(f.byId("remote-token").value, "");
  view.dispose();
});

test("defaults restoration is unavailable without automatic credentials and a saved override", async () => {
  for (const value of [
    { mode: "remote", remoteUrls: [url], hasToken: true, automaticCredential: false, addressOverride: true },
    { mode: "remote", remoteUrls: [url], hasToken: true, automaticCredential: true, addressOverride: false },
    { mode: "local", remoteUrls: [url], hasToken: true, automaticCredential: true, addressOverride: true },
  ]) {
    const f = documentFixture();
    const runtime = runtimeFixture(async () => snapshot({ settings: value }));
    const view = await mountOptions(f.document, runtime);
    assert.equal(f.byId("restore-agent-defaults").disabled, true);
    if (!value.automaticCredential) assert.equal(f.byId("restore-agent-defaults").hidden, true);
    await f.byId("restore-agent-defaults").emit("click");
    assert.deepEqual(runtime.messages.map(message => message.type), ["nexum.connection.get"]);
    view.dispose();
  }
});

test("connection status accepts legacy and multi-address snapshots but rejects malformed binding metadata", () => {
  assert.equal(connectionView(snapshot()).label, "未连接");
  assert.equal(connectionView(snapshot({ settings: { mode: "remote", remoteUrls: [url], hasToken: false, automaticCredential: true } })).label, "未连接");
  for (const settings of [
    { mode: "remote", remoteUrls: [false], hasToken: true },
    { mode: "remote", remoteUrl: url, remoteUrls: url, hasToken: true },
    { mode: "remote", remoteUrls: [url], hasToken: true, pinnedAgent: { id: "agt", profile: "unknown" } },
    { mode: "remote", remoteUrls: [url], hasToken: true, automaticCredential: "true" },
    { mode: "remote", remoteUrls: [url], hasToken: true, addressOverride: "true" },
  ]) assert.throws(() => connectionView(snapshot({ settings })), { code: "PROTOCOL_MISMATCH" });
});

test("port count changes keep the same-address token but block stale registration copy until saved", async () => {
  const f = documentFixture();
  const runtime = runtimeFixture(async message => message.type === "nexum.connection.save"
    ? snapshot({ settings: { mode: "remote", remoteUrl: url, portCount: message.settings.portCount, hasToken: true } }) : snapshot());
  const view = await mountOptions(f.document, runtime);
  assert.equal(f.byId("remote-port-count").value, "10");
  f.byId("remote-port-count").value = "3";
  await f.byId("remote-port-count").emit("input");
  assert.equal(f.byId("copy-registration").disabled, true);
  await f.byId("copy-registration").emit("click");
  assert.equal(runtime.messages.length, 1);
  assert.match(f.byId("remote-range-summary").textContent, /443–445/);
  await f.byId("connection-form").emit("submit");
  assert.deepEqual(runtime.messages[1], { type: "nexum.connection.save", settings: { mode: "remote", remoteUrls: [url], portCount: 3 } });
  assert.equal(f.byId("remote-port-count").value, "3");
  assert.equal(f.byId("remote-token").value, "");
  assert.equal(f.byId("copy-registration").disabled, false);
  view.dispose();
});

test("port counts outside integer 1–10 and overflowing end ports never submit settings", async () => {
  const f = documentFixture();
  const runtime = runtimeFixture(async () => snapshot());
  const view = await mountOptions(f.document, runtime);
  for (const count of ["", "0", "11", "1.5", "NaN"]) {
    f.byId("remote-port-count").value = count;
    await f.byId("connection-form").emit("submit");
    assert.equal(runtime.messages.length, 1);
    assert.match(f.byId("remote-port-count-error").textContent, /1–10/);
    assert.equal(f.byId("remote-port-count").attributes.get("aria-invalid"), "true");
  }
  f.byId("remote-url").value = "192.0.2.10:65534";
  f.byId("remote-port-count").value = "3";
  f.byId("remote-token").value = token;
  await f.byId("connection-form").emit("submit");
  assert.equal(runtime.messages.length, 1);
  assert.match(f.byId("remote-port-count-error").textContent, /65535/);
  view.dispose();
});

test("bare IP settings and credential generation send the normalized start address and chosen count", async () => {
  const f = documentFixture();
  const runtime = runtimeFixture(async message => message.type === "nexum.connection.generate"
    ? { ...snapshot({ settings: { mode: "remote", remoteUrls: message.remoteUrls, portCount: message.portCount, hasToken: true } }), registration }
    : message.type === "nexum.connection.save"
      ? snapshot({ settings: { mode: "remote", remoteUrls: message.settings.remoteUrls, portCount: message.settings.portCount, hasToken: true } })
      : snapshot());
  const view = await mountOptions(f.document, runtime);
  f.byId("remote-url").value = "192.0.2.10:29140";
  f.byId("remote-token").value = token;
  await f.byId("remote-url").emit("input");
  assert.match(f.byId("remote-range-summary").textContent, /29140–29149/);
  await f.byId("connection-form").emit("submit");
  assert.deepEqual(runtime.messages[1], { type: "nexum.connection.save", settings: { mode: "remote", remoteUrls: ["ws://192.0.2.10:29140/nexum-browser/remote/v1"], portCount: 10, token } });
  f.byId("remote-url").value = "192.0.2.10:65534";
  f.byId("remote-port-count").value = "2";
  await f.byId("generate-credential").emit("click");
  assert.deepEqual(runtime.messages[2], { type: "nexum.connection.generate", remoteUrls: ["ws://192.0.2.10:65534/nexum-browser/remote/v1"], portCount: 2 });
  assert.equal(f.byId("remote-port-count").value, "2");
  assert.match(f.byId("remote-range-summary").textContent, /65534–65535/);
  view.dispose();
});

test("actual connected address is distinct from the configured start and hides credential-bearing values", async () => {
  const f = documentFixture();
  let endpoint = "ws://192.0.2.10:29143/nexum-browser/remote/v1";
  const runtime = runtimeFixture(async () => snapshot({
    settings: { mode: "remote", remoteUrl: "ws://192.0.2.10:29140/nexum-browser/remote/v1", portCount: 10, hasToken: true },
    connection: { phase: "connected", connected: true, agent: { id: "agt_test", profile: "production" }, endpoint },
  }));
  const view = await mountOptions(f.document, runtime);
  assert.equal(f.byId("remote-url").value, "ws://192.0.2.10:29140/nexum-browser/remote/v1");
  assert.equal(f.byId("connection-endpoint").textContent, endpoint);
  assert.equal(f.byId("endpoint-row").hidden, false);
  endpoint = "ws://user:private-secret@192.0.2.10:29143/nexum-browser/remote/v1";
  await view.refresh();
  assert.equal(f.byId("connection-endpoint").textContent, "");
  assert.equal(f.byId("endpoint-row").hidden, true);
  view.dispose();
});

test("generation saves through the worker, displays registration material, and does not copy automatically", async () => {
  const f = documentFixture({ clipboard: { writeText() { assert.fail("Generation must not write the clipboard."); } } });
  const runtime = runtimeFixture(async message => message.type === "nexum.connection.generate"
    ? { ...snapshot(), registration: { ...registration, token } } : snapshot({ settings: { mode: "remote", remoteUrl: url, hasToken: false } }));
  const view = await mountOptions(f.document, runtime);
  await f.byId("generate-credential").emit("click");
  assert.deepEqual(runtime.messages[1], { type: "nexum.connection.generate", remoteUrls: [url], portCount: 10 });
  assert.deepEqual(JSON.parse(f.byId("registration-material").value), registration);
  assert.equal(f.byId("remote-token").value, "");
  assert.equal(f.byId("registration-panel").hidden, false);
  assert.equal(f.byId("copy-registration").disabled, false);
  assert.match(f.byId("options-feedback").textContent, /目标 Agent/);
  view.dispose();
});

test("copy failure keeps selectable registration material and never reports clipboard success", async () => {
  let copied;
  const f = documentFixture({ clipboard: { async writeText(text) { copied = text; throw new Error("Denied"); } } });
  const runtime = runtimeFixture(async message => message.type === "nexum.connection.registration" ? { ...registration, token } : snapshot());
  const view = await mountOptions(f.document, runtime);
  await f.byId("copy-registration").emit("click");
  assert.deepEqual(JSON.parse(copied), registration);
  assert.equal(copied.includes(token), false);
  assert.equal(f.byId("registration-material").selected, true);
  assert.equal(f.byId("registration-panel").hidden, false);
  assert.match(f.byId("options-feedback").textContent, /未能复制/);
  assert.equal(f.byId("options-feedback").textContent.includes("已复制"), false);
  view.dispose();
});

test("copy success needs an explicit click and transmits no raw token", async () => {
  const copies = [];
  const f = documentFixture({ clipboard: { async writeText(text) { copies.push(text); } } });
  const runtime = runtimeFixture(async message => message.type === "nexum.connection.registration" ? registration : snapshot());
  const view = await mountOptions(f.document, runtime);
  assert.deepEqual(copies, []);
  await f.byId("copy-registration").emit("click");
  assert.equal(copies.length, 1);
  assert.deepEqual(JSON.parse(copies[0]), registration);
  assert.match(f.byId("options-feedback").textContent, /已复制/);
  view.dispose();
});

test("unsaved credential changes cannot copy registration material for a different saved endpoint", async () => {
  const f = documentFixture();
  const runtime = runtimeFixture(async message => message.type === "nexum.connection.registration" ? registration : snapshot());
  const view = await mountOptions(f.document, runtime);
  await f.byId("copy-registration").emit("click");
  assert.equal(f.byId("registration-panel").hidden, false);
  f.byId("remote-url").value = "wss://other.example.test/nexum-browser/remote/v1";
  await f.byId("remote-url").emit("input");
  assert.equal(f.byId("registration-panel").hidden, true);
  assert.equal(f.byId("copy-registration").disabled, true);
  await f.byId("copy-registration").emit("click");
  assert.equal(runtime.messages.filter(message => message.type === "nexum.connection.registration").length, 1);
  assert.match(f.byId("options-feedback").textContent, /先保存/);
  f.byId("remote-url").value = url;
  f.byId("remote-token").value = token;
  await f.byId("remote-token").emit("input");
  assert.equal(f.byId("copy-registration").disabled, true);
  view.dispose();
});

test("a lost save reply clears the entered secret without replaying the mutation", async () => {
  const f = documentFixture();
  const runtime = runtimeFixture(async message => {
    if (message.type === "nexum.connection.save") throw new Error(token);
    return snapshot();
  });
  const view = await mountOptions(f.document, runtime);
  f.byId("remote-token").value = token;
  await f.byId("connection-form").emit("submit");
  assert.equal(runtime.messages.filter(message => message.type === "nexum.connection.save").length, 1);
  assert.equal(f.byId("remote-token").value, "");
  assert.equal(f.byId("options-feedback").textContent.includes(token), false);
  assert.match(f.byId("options-feedback").textContent, /确认/);
  view.dispose();
});

test("rapid generation clicks cannot submit concurrent credential replacements", async () => {
  const f = documentFixture();
  let finish;
  const runtime = runtimeFixture(async message => message.type === "nexum.connection.generate"
    ? await new Promise(resolve => { finish = resolve; }) : snapshot());
  const view = await mountOptions(f.document, runtime);
  const first = f.byId("generate-credential").emit("click");
  await f.byId("generate-credential").emit("click");
  assert.equal(runtime.messages.filter(message => message.type === "nexum.connection.generate").length, 1);
  assert.equal(f.byId("generate-credential").disabled, true);
  finish({ ...snapshot(), registration });
  await first;
  assert.equal(f.byId("generate-credential").disabled, false);
  view.dispose();
});

test("status refresh never overwrites unsaved settings or credential input", async () => {
  const f = documentFixture();
  let value = snapshot();
  const runtime = runtimeFixture(async () => value);
  const view = await mountOptions(f.document, runtime);
  f.byId("remote-url").value = "wss://draft.example.test/nexum-browser/remote/v1\n192.0.2.10:29140";
  f.byId("remote-token").value = token;
  f.byId("remote-port-count").value = "4";
  value = snapshot({ connection: { phase: "connected", connected: true, agent: { id: "agt_test", profile: "production" } } });
  await view.refresh();
  assert.equal(f.byId("remote-url").value, "wss://draft.example.test/nexum-browser/remote/v1\n192.0.2.10:29140");
  assert.equal(f.byId("remote-token").value, token);
  assert.equal(f.byId("remote-port-count").value, "4");
  assert.equal(f.byId("connection-status").textContent, "已连接");
  view.dispose();
  assert.equal(f.byId("remote-token").value, "");
});

test("Popup only reads redacted status, renders text, opens Options, and clears stale connected claims", async () => {
  const f = documentFixture();
  let failed = false, opened = 0;
  const runtime = runtimeFixture(async () => {
    if (failed) throw new Error(token);
    return snapshot({ connection: { phase: "connected", connected: true, agent: { id: "<img src=x>", profile: "production" }, endpoint: "ws://192.0.2.10:29143/nexum-browser/remote/v1", externalEnvironmentId: "Muse-profile-id", token, verifier: registration.verifier } });
  });
  runtime.openOptionsPage = async () => { opened++; };
  const view = await mountPopup(f.document, runtime);
  assert.equal(f.byId("connection-agent").textContent, "<img src=x>");
  assert.equal(f.byId("connection-agent-full").textContent, "<img src=x>");
  assert.equal(f.byId("connection-profile").textContent, "Production");
  assert.equal(f.byId("connection-mode").textContent, "Remote Agent");
  assert.equal(f.byId("connection-endpoint").textContent, "ws://192.0.2.10:29143/nexum-browser/remote/v1");
  await f.byId("open-settings").emit("click");
  assert.equal(opened, 1);
  assert.deepEqual(runtime.messages.map(message => message.type), ["nexum.connection.get"]);
  failed = true;
  await view.refresh();
  assert.equal(f.byId("connection-status").textContent, "连接状态未确认");
  assert.equal(f.byId("connection-agent").textContent, "等待确认");
  assert.equal(f.byId("connection-profile").textContent, "");
  assert.equal(f.byId("popup-feedback").textContent.includes(token), false);
  view.dispose();
});

test("packaged connection pages keep scripts and styles local with labelled write-only credentials", () => {
  for (const page of ["popup", "options"]) {
    const html = readFileSync(new URL(`../browser-extension/${page}.html`, import.meta.url), "utf8");
    assert.match(html, /lang="zh-CN"/);
    assert.match(html, /name="viewport"/);
    assert.match(html, new RegExp(`<script type="module" src="${page}\\.js"></script>`));
    assert.equal((html.match(/<script\b/g) ?? []).length, 1);
    assert.doesNotMatch(html, /\son[a-z]+=/i);
    assert.match(html, /href="connection-ui\.css"/);
    assert.doesNotMatch(html, /https:\/\/fonts|<style\b|style=/i);
    assert.match(html, /https:\/\/nexum\.y2l\.top\//);
    assert.match(html, /role="status" aria-live="polite"/);
  }
  const html = readFileSync(new URL("../browser-extension/options.html", import.meta.url), "utf8");
  assert.match(html, /<label for="remote-token">Browser Access Token<\/label>/);
  const password = html.match(/<input id="remote-token"[^>]+>/)?.[0];
  assert.match(password, /type="password"/);
  assert.doesNotMatch(password, /\svalue=/);
  assert.match(html, /id="registration-material"[^>]*readonly/);
  assert.match(html, /<textarea id="remote-url"[^>]*rows="3"/);
  assert.match(html, /<details id="advanced-credentials" class="advanced-credentials">/);
  assert.match(html, /保存并连接/);
  assert.match(html, /id="restore-agent-defaults"[^>]*type="button"[^>]*hidden disabled/);
  const popup = readFileSync(new URL("../browser-extension/popup.html", import.meta.url), "utf8");
  assert.match(popup, /id="connection-endpoint"/);
  assert.match(html, /id="remote-port-count"[^>]*type="number"[^>]*min="1"[^>]*max="10"[^>]*step="1"[^>]*value="10"/);
  assert.match(html, /WS 为明文连接/);
  const css = readFileSync(new URL("../browser-extension/connection-ui.css", import.meta.url), "utf8");
  assert.match(css, /focus-visible/);
  assert.match(css, /prefers-reduced-motion/);
  assert.match(css, /prefers-color-scheme:dark/);
});
