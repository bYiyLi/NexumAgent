import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { nativeFixture, select, nativeConfig } from "./helpers/native.mjs";

test("native Chrome CDP input preserves independently sampled macOS system pointer coordinates", { timeout: 120000 }, async t => {
  assert.equal(process.platform, "darwin", "BLOCKED: this system pointer sampler requires a native macOS GUI session.");
  assert.equal(nativeConfig.headful, true);
  const available = spawnSync("/usr/bin/xcrun", ["--find", "swiftc"], { encoding: "utf8" });
  assert.equal(available.status, 0, "BLOCKED: the actual macOS Swift compiler is unavailable.");
  const sdk = spawnSync("/usr/bin/xcrun", ["--show-sdk-path"], { encoding: "utf8" });
  assert.equal(sdk.status, 0, "BLOCKED: the selected macOS SDK is unavailable.");
  const root = mkdtempSync(path.join(tmpdir(), "nexum-system-pointer-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const executable = path.join(root, "sample-pointer");
  const compiled = spawnSync(available.stdout.trim(), [fileURLToPath(new URL("fixtures/macos-system-pointer.swift", import.meta.url)), "-sdk", sdk.stdout.trim(), "-module-cache-path", path.join(root, "module-cache"), "-o", executable], { encoding: "utf8", timeout: 60000 });
  assert.equal(compiled.status, 0, "BLOCKED: the read-only system pointer sampler did not compile before Chrome startup.\n" + compiled.stderr);
  const f = await nativeFixture(t, { html: "<!doctype html><title>Independent system pointer acceptance</title><input id='field' aria-label='Field'><button id='action' onclick='this.dataset.clicked=String(event.isTrusted)'>Safe native click</button>" });
  const sampler = spawn(executable, [], { stdio: ["pipe", "pipe", "pipe"] });
  const lines = createInterface({ input: sampler.stdout });
  const closed = once(sampler, "close");
  const samples = [];
  const pending = new Map();
  let sequence = 0;
  lines.on("line", line => {
    const sample = JSON.parse(line);
    samples.push(sample);
    pending.get(sample.id)?.resolve(sample);
    pending.delete(sample.id);
  });
  const sample = async () => {
    const reply = Promise.withResolvers();
    const id = ++sequence;
    pending.set(id, reply);
    const timeout = setTimeout(() => reply.reject(Error("The independent system pointer sampler did not answer.")), 2000);
    sampler.stdin.write(`sample ${id}\n`);
    try { return await reply.promise; }
    finally { clearTimeout(timeout); pending.delete(id); }
  };
  let timer, before, after, view;
  const evidenceFile = nativeConfig.coverageDir
    ? path.join(nativeConfig.coverageDir, `native-system-pointer-${randomUUID()}.json`) : undefined;
  const numericSample = item => item ? {
    ...Object.fromEntries(["id", "x", "y", "uptime", "frontmostPid", "hidMoves", "hidDrags", "focusedWindowPid", "focusedWindowError"]
      .map(key => [key, Number.isFinite(item[key]) ? item[key] : null])),
    focusedWindowStatus: item.focusedWindowStatus === "observed" ? "observed" : "unavailable",
    focusedWindowMatchesBaseline: typeof item.focusedWindowMatchesBaseline === "boolean" ? item.focusedWindowMatchesBaseline : null,
  } : null;
  const retainSamples = phase => {
    if (!evidenceFile) return;
    const facts = { phase, runId: view?.run?.runId ?? null, runStatus: view?.run?.status ?? null,
      cleanup: { closed: view?.run?.cleanup?.closed ?? null, transferred: view?.run?.cleanup?.transferred ?? null,
        unconfirmedCount: view?.run?.cleanup?.unconfirmed?.length ?? null },
      totalSamples: samples.length, samples: samples.slice(0, 2048).map(numericSample), truncated: samples.length > 2048,
      before: numericSample(before), after: numericSample(after),
      actual: { clicked: view?.result?.data?.clicked ?? null, value: view?.result?.data?.value ?? null } };
    const content = JSON.stringify(facts, null, 2) + "\n";
    if (Buffer.byteLength(content) > 524288) throw Error("The independent numeric system-pointer evidence exceeded its bound.");
    mkdirSync(nativeConfig.coverageDir, { recursive: true });
    writeFileSync(evidenceFile, content, { mode: 0o600 });
  };
  try {
    before = await sample();
    assert.equal(before.focusedWindowStatus, "observed", "BLOCKED: the read-only AX sampler could not observe the actual focused window.");
    timer = setInterval(() => sampler.stdin.write(`sample ${++sequence}\n`), 100);
    view = await f.run(select + `await tab.cua.move({x:350,y:180});await tab.playwright.locator('#action').click();await tab.playwright.locator('#field').pressSequentially('Native CDP typing');return {clicked:await tab.playwright.locator('#action').getAttribute('data-clicked'),value:await tab.playwright.locator('#field').evaluate('element=>element.value')};`, { base: f.base });
    clearInterval(timer);
    after = await sample();
    retainSamples("after-input");
    assert.deepEqual(view.result.data, { clicked: "true", value: "Native CDP typing" });
    const changed = samples.filter(item => item.x !== before.x || item.y !== before.y);
    const hardwareMovementObserved = after.hidMoves !== before.hidMoves || after.hidDrags !== before.hidDrags;
    t.diagnostic(JSON.stringify({ independentSystemPointer: true, samples: samples.length, before: { x: before.x, y: before.y }, after: { x: after.x, y: after.y }, changedSamples: changed.length, hardwareMovementObserved, frontmostPreserved: before.frontmostPid === after.frontmostPid }));
    assert.equal(changed.length, 0, "System pointer movement was observed during the test. Its source is unclassified when concurrent hardware movement is present.");
    assert.equal(hardwareMovementObserved, false, "Concurrent hardware pointer activity makes this measurement inconclusive.");
    assert.ok(samples.every(item => item.frontmostPid === before.frontmostPid), "The foreground application changed during the sample window. Concurrent user application switching makes this measurement inconclusive.");
    assert.equal(after.frontmostPid, before.frontmostPid, "The foreground application changed during isolated background input; concurrent user switching makes this measurement inconclusive.");
    assert.ok(samples.every(item => item.focusedWindowStatus === "observed" &&
      item.focusedWindowPid === before.frontmostPid && item.focusedWindowMatchesBaseline === true),
    "The actual focused AX window changed or became unavailable during input; application PID alone cannot confirm window focus preservation.");
    assert.deepEqual(view.run.cleanup.unconfirmed, []);
  } finally {
    clearInterval(timer);
    try { retainSamples("cleanup-start"); }
    finally {
      sampler.stdin.end("stop\n");
      try { await closed; }
      finally { lines.close(); }
    }
    retainSamples("closed");
  }
});
