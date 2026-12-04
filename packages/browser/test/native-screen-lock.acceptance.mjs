import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { nativeFixture, select, nativeConfig } from "./helpers/native.mjs";

test("native background input completes only while an independently observed manual macOS screen lock remains established", { timeout: 300000 }, async t => {
  assert.equal(process.platform, "darwin", "BLOCKED: this observer requires native macOS and a real manual screen lock.");
  assert.equal(nativeConfig.headful, true);
  const compiler = spawnSync("/usr/bin/xcrun", ["--find", "swiftc"], { encoding: "utf8" });
  assert.equal(compiler.status, 0, "BLOCKED: the native Swift compiler is unavailable.");
  const sdk = spawnSync("/usr/bin/xcrun", ["--show-sdk-path"], { encoding: "utf8" });
  assert.equal(sdk.status, 0, "BLOCKED: the selected macOS SDK is unavailable.");
  const root = mkdtempSync(path.join(tmpdir(), "nexum-screen-lock-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const binary = path.join(root, "observe-screen-lock");
  const built = spawnSync(compiler.stdout.trim(), [fileURLToPath(new URL("fixtures/macos-screen-lock.swift", import.meta.url)), "-sdk", sdk.stdout.trim(), "-module-cache-path", path.join(root, "module-cache"), "-o", binary], { encoding: "utf8", timeout: 60000 });
  assert.equal(built.status, 0, "BLOCKED: the read-only lock observer did not compile before Chrome startup.\n" + built.stderr);
  const f = await nativeFixture(t, { html: "<!doctype html><title>Manual screen lock acceptance</title><button id='action' onclick='window.clickCount=(window.clickCount||0)+1;window.trustedClick=event.isTrusted'>Safe background action</button><input id='field' aria-label='Locked field' oninput='window.inputCount=(window.inputCount||0)+1;window.trustedInput=event.isTrusted'>" });
  const sampler = spawn(binary, [], { stdio: ["pipe", "pipe", "pipe"] });
  const closed = once(sampler, "close"), lines = createInterface({ input: sampler.stdout });
  const samples = [], pending = new Map();
  let sequence = 0;
  lines.on("line", line => {
    const value = JSON.parse(line);
    samples.push(value);
    if (samples.length > 2048) samples.shift();
    pending.get(value.id)?.resolve(value);
    pending.delete(value.id);
  });
  const sample = async () => {
    const id = ++sequence, reply = Promise.withResolvers();
    pending.set(id, reply);
    const timeout = setTimeout(() => reply.reject(Error("The independent screen lock observer did not answer.")), 3000);
    sampler.stdin.write(`sample ${id}\n`);
    try { return await reply.promise; } finally { clearTimeout(timeout); pending.delete(id); }
  };
  try {
    const initial = await sample();
    assert.equal(initial.ioConsoleLocked, false, "BLOCKED: an actual readable unlocked IORegistry baseline is required; missing state is unknown.");
    process.stdout.write(JSON.stringify({ readyForNativeScreenLock: true, title: "Manual screen lock acceptance", waitMs: 180000, observer: "IOConsoleLocked plus OS notification; diagnostic keys are not a public macOS contract" }) + "\n");
    let locked;
    const until = Date.now() + 180000;
    do {
      const first = await sample();
      if (first.ioConsoleLocked === true && first.lockedEvents > initial.lockedEvents) {
        await delay(250);
        const confirmed = await sample();
        if (confirmed.ioConsoleLocked === true && confirmed.unlockedEvents === first.unlockedEvents) { locked = confirmed; break; }
      }
      await delay(100);
    } while (Date.now() < until);
    assert.ok(locked, "BLOCKED: the real manual lock did not establish both an IORegistry locked state and an OS lock notification; no browser input was dispatched.");
    const stages = [locked];
    const click = await f.run(select + `await tab.playwright.locator('#action').click();return {clicks:await tab.evaluate('window.clickCount'),trusted:await tab.evaluate('window.trustedClick')};`, { base: f.base });
    stages.push(await sample());
    assert.deepEqual(click.result.data, { clicks: 1, trusted: true });
    assert.equal(stages.at(-1).ioConsoleLocked, true, "The real lock ended during the click; the measurement is inconclusive.");
    const typing = await f.run(select + `await tab.playwright.locator('#field').pressSequentially('Locked native input');return {value:await tab.playwright.locator('#field').evaluate('element=>element.value'),trusted:await tab.evaluate('window.trustedInput'),clicks:await tab.evaluate('window.clickCount'),inputs:await tab.evaluate('window.inputCount')};`, { base: f.base });
    stages.push(await sample());
    assert.equal(typing.result.data.value, "Locked native input");
    assert.equal(typing.result.data.trusted, true);
    await delay(1000);
    const settled = await f.run(select + `return {value:await tab.playwright.locator('#field').evaluate('element=>element.value'),clicks:await tab.evaluate('window.clickCount'),inputs:await tab.evaluate('window.inputCount')};`, { base: f.base });
    stages.push(await sample());
    assert.deepEqual(settled.result.data, { value: typing.result.data.value, clicks: 1, inputs: typing.result.data.inputs });
    const during = samples.filter(value => value.uptime >= locked.uptime);
    assert.ok(during.length > 1 && during.every(value => value.ioConsoleLocked === true && value.unlockedEvents === locked.unlockedEvents), "The lock was not continuously confirmed; missing or contradictory observations are unknown.");
    for (const view of [click, typing, settled]) assert.deepEqual(view.run.cleanup.unconfirmed, []);
    assert.deepEqual((await f.cleanupFacts()).owned, []);
    t.diagnostic(JSON.stringify({ independentScreenLock: true, samples: during.length, lockNotifications: locked.lockedEvents - initial.lockedEvents, stages: stages.map(({ uptime, ioConsoleLocked, lockedEvents, unlockedEvents }) => ({ uptime, ioConsoleLocked, lockedEvents, unlockedEvents })), trustedClick: true, trustedInput: true, clickCount: 1, noLateInput: true, cleanupConfirmed: true }));
  } finally {
    sampler.stdin.end("stop\n");
    await Promise.race([closed, delay(5000).then(() => { sampler.kill("SIGTERM"); })]);
    lines.close();
  }
});
