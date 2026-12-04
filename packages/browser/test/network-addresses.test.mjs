import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import { isIP } from "node:net";
import { browserRemoteAddresses, isPrivateRemoteAddress } from "../dist/extension/network-addresses.js";

const path = "/nexum-browser/remote/v1";
const entry = (address, internal = false) => ({ address, internal, family: isIP(address) === 4 ? "IPv4" : "IPv6" });
const sources = entries => ({ networkInterfaces: () => ({ fixture: entries.map(value => typeof value === "string" ? entry(value) : value) }), routeResolver: async () => [] });

test("Remote discovery advertises only RFC1918 IPv4 and ULA IPv6", () => {
  for (const address of ["10.0.0.1", "10.255.255.254", "172.16.0.1", "172.31.255.254", "192.168.0.1", "FC00::1", "fdff:ffff::abcd"]) assert.equal(isPrivateRemoteAddress(address), true, address);
  for (const address of ["127.0.0.1", "0.0.0.0", "169.254.1.1", "172.15.255.255", "172.32.0.1", "192.169.0.1", "100.64.0.1", "8.8.8.8", "224.0.0.1", "255.255.255.255", "::", "::1", "fe80::1", "ff02::1", "2001:db8::1", "::ffff:192.168.1.1", "fd00::1%fixture", "[fd00::1]", "10.1", "010.0.0.1", "localhost"]) assert.equal(isPrivateRemoteAddress(address), false, address);
});

test("Remote discovery canonicalizes, deduplicates and orders actual interfaces behind confirmed private routes", async () => {
  const result = await browserRemoteAddresses({ port: 29130 }, { ...sources(["fd00::0001", "10.0.0.10", "192.168.1.2", "10.0.0.2", "FD00:0:0:0:0:0:0:1", "127.0.0.1", "fe80::1", entry("10.9.9.9", true), { ...entry("fd00::99"), scopeid: 3 }]), routeResolver: async () => ["192.168.1.2", "FD00::1", "10.8.8.8", "127.0.0.1"] });
  assert.deepEqual(result.hosts, ["192.168.1.2", "fd00::1", "10.0.0.2", "10.0.0.10"]);
  assert.deepEqual(result.endpoints, [`ws://192.168.1.2:29130${path}`, `ws://[fd00::1]:29130${path}`, `ws://10.0.0.2:29130${path}`, `ws://10.0.0.10:29130${path}`]);
});

test("Configured endpoint groups preserve endpoints while retaining all private listener interfaces", async () => {
  let routeCalls = 0;
  const result = await browserRemoteAddresses({ port: 29130, configuredPublicUrls: ["wss://browser.example.test", "ws://[FD00::1]:41000/", "10.0.0.2:42000", "wss://browser.example.test/"] }, { ...sources(["10.0.0.2", "fd00::1", "192.168.1.2"]), routeResolver: async () => { routeCalls++; return []; } });
  assert.deepEqual(result, { hosts: ["10.0.0.2", "192.168.1.2", "fd00::1"], endpoints: [`wss://browser.example.test${path}`, `ws://[fd00::1]:41000${path}`, `ws://10.0.0.2:42000${path}`] });
  assert.equal(routeCalls, 0);
  assert.deepEqual(await browserRemoteAddresses({ port: 29130, configuredPublicUrls: ["wss://browser.example.test"] }, sources([])), { hosts: [], endpoints: [`wss://browser.example.test${path}`] });
});

test("Remote bootstrap rejects explicit loopback, wildcard, secret-bearing and over-limit endpoint inputs", async () => {
  for (const url of ["127.0.0.1:29130", "127.0.0.2:29130", "localhost:29130", "localhost.:29130", "fixture.localhost:29130", "[::1]:29130", "[::ffff:127.0.0.1]:29130", "[::ffff:0.0.0.0]:29130", "0.0.0.0:29130", "[::]:29130", "ws://user:secret@browser.example.test", "ws://browser.example.test?secret=fixture"]) await assert.rejects(browserRemoteAddresses({ port: 29130, configuredPublicUrls: [url] }, sources([])), { code: "INVALID_ARGUMENT" });
  await assert.rejects(browserRemoteAddresses({ port: 29130, configuredPublicUrls: Array(17).fill("wss://browser.example.test") }, sources([])), { code: "INVALID_ARGUMENT" });
  for (const port of [0, 1023, 65536, 29130.5]) await assert.rejects(browserRemoteAddresses({ port }, sources([])), { code: "INVALID_ARGUMENT" });
});

test("Automatic discovery returns at most sixteen endpoints and never invents a loopback fallback", async () => {
  const result = await browserRemoteAddresses({ port: 29130 }, sources(Array.from({ length: 25 }, (_, i) => `10.0.0.${i + 1}`)));
  assert.equal(result.hosts.length, 16);
  assert.deepEqual(result.hosts, Array.from({ length: 16 }, (_, i) => `10.0.0.${i + 1}`));
  assert.equal(result.endpoints.length, 16);
  let routeCalls = 0;
  const unavailable = await browserRemoteAddresses({ port: 29130 }, { ...sources(["127.0.0.1", "169.254.1.1", "fe80::1"]), routeResolver: async () => { routeCalls++; return []; } });
  assert.deepEqual(unavailable, { hosts: [], endpoints: [] });
  assert.equal(routeCalls, 0);
});

test("Route errors retain actual private interfaces in deterministic order", async () => {
  const result = await browserRemoteAddresses({ port: 29130 }, { ...sources(["10.0.0.20", "10.0.0.2", "fd00::2", "fd00::1"]), routeResolver: async () => { throw Error("fixture unavailable"); } });
  assert.deepEqual(result.hosts, ["10.0.0.2", "10.0.0.20", "fd00::1", "fd00::2"]);
  let socketCalls = 0;
  const unavailable = await browserRemoteAddresses({ port: 29130 }, { networkInterfaces: () => { throw Error("fixture unavailable"); }, createSocket: () => { socketCalls++; throw Error("must not probe without private interfaces"); } });
  assert.deepEqual(unavailable, { hosts: [], endpoints: [] });
  assert.equal(socketCalls, 0);
});

class FakeUdp extends EventEmitter {
  constructor(address, outcome = "connect") { super(); this.local = address; this.outcome = outcome; this.connects = []; this.closes = 0; }
  connect(port, host) { this.connects.push({ port, host }); if (this.outcome === "throw") throw Error("fixture connect failure"); if (this.outcome !== "timeout") queueMicrotask(() => this.emit(this.outcome, this.outcome === "error" ? Error("fixture route failure") : undefined)); }
  address() { return { address: this.local }; }
  close(callback) { this.closes++; queueMicrotask(callback); }
  send() { throw Error("Route discovery must never send a datagram"); }
}

test("Default route probes use at most two literal-IP UDP connects, no sends, and await both closes", async () => {
  const sockets = [];
  const result = await browserRemoteAddresses({ port: 29130 }, { networkInterfaces: sources(["10.0.0.2", "192.168.1.2", "fd00::1"]).networkInterfaces, createSocket: type => { const socket = new FakeUdp(type === "udp4" ? "192.168.1.2" : "fd00::1"); sockets.push(socket); return socket; } });
  assert.deepEqual(result.hosts, ["192.168.1.2", "fd00::1", "10.0.0.2"]);
  assert.equal(sockets.length, 2);
  for (const socket of sockets) { assert.equal(socket.connects.length, 1); assert.ok(isIP(socket.connects[0].host)); assert.equal(socket.closes, 1); assert.equal(socket.listenerCount("connect"), 0); assert.equal(socket.listenerCount("error"), 0); }
});

test("Failed, synchronous and timed-out UDP probes close their owned sockets without dropping interface addresses", async () => {
  for (const outcome of ["error", "throw", "timeout"]) {
    const sockets = [];
    const result = await browserRemoteAddresses({ port: 29130 }, { networkInterfaces: sources(["10.0.0.2"]).networkInterfaces, createSocket: () => { const socket = new FakeUdp("10.0.0.2", outcome); sockets.push(socket); return socket; } });
    assert.deepEqual(result.hosts, ["10.0.0.2"]);
    assert.equal(sockets.length, 2);
    for (const socket of sockets) { assert.equal(socket.closes, 1); assert.equal(socket.listenerCount("connect"), 0); assert.equal(socket.listenerCount("error"), 0); }
  }
});
