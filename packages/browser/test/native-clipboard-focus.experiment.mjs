import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { nativeFixture, select, nativeConfig } from "./helpers/native.mjs";
import { probeClipboardDocumentFocus } from "./helpers/clipboard-focus-probe.mjs";

// Opt-in experiment only: neither *.test.mjs nor a native runner group imports it.
test("native clipboard document focus emulation is a read-only controlled experiment", { timeout: 120000 }, async t => {
  assert.equal(process.platform, "darwin", "BLOCKED: the independent OS sampler requires native macOS.");
  assert.equal(nativeConfig.headful, true);
  assert.ok(nativeConfig.coverageDir && path.isAbsolute(nativeConfig.coverageDir), "An explicit private evidence directory is required.");
  const swift = spawnSync("/usr/bin/xcrun", ["--find", "swiftc"], { encoding: "utf8" });
  const sdk = spawnSync("/usr/bin/xcrun", ["--show-sdk-path"], { encoding: "utf8" });
  assert.equal(swift.status, 0); assert.equal(sdk.status, 0);
  const temporary = mkdtempSync(path.join(tmpdir(), "nexum-clipboard-focus-sampler-"));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const executable = path.join(temporary, "sample-system-state");
  const compiled = spawnSync(swift.stdout.trim(), [fileURLToPath(new URL("fixtures/macos-system-pointer.swift", import.meta.url)), "-sdk", sdk.stdout.trim(), "-module-cache-path", path.join(temporary, "module-cache"), "-o", executable], { encoding: "utf8", timeout: 60000 });
  assert.equal(compiled.status, 0, compiled.stderr);
  const sampler = spawn(executable, [], { stdio: ["pipe", "pipe", "pipe"] });
  const lines = createInterface({ input: sampler.stdout }), closed = once(sampler, "close");
  const samples = [], pending = new Map(), phases = [];
  let serial = 0, sampling = false, timer, result, postCleanup, cleanup, before, after, evidenceSaved = false;
  lines.on("line", line => {
    const sample = JSON.parse(line);
    if (sampling && samples.length < 1000) samples.push(sample);
    pending.get(sample.id)?.resolve(sample); pending.delete(sample.id);
  });
  const sample = async () => {
    const id = ++serial, reply = Promise.withResolvers();
    pending.set(id, reply);
    const expiry = setTimeout(() => reply.reject(Error("The independent OS sampler did not answer.")), 2000);
    sampler.stdin.write(`sample ${id}\n`);
    try { return await reply.promise; }
    finally { clearTimeout(expiry); pending.delete(id); }
  };
  const saveEvidence = evidence => {
    const content = JSON.stringify(evidence, null, 2) + "\n";
    assert.ok(Buffer.byteLength(content) <= 512 * 1024);
    mkdirSync(nativeConfig.coverageDir, { recursive: true });
    const file = path.join(nativeConfig.coverageDir, `native-clipboard-focus-experiment-${randomUUID()}.json`);
    writeFileSync(file, content, { flag: "wx", mode: 0o600 });
    evidenceSaved = true;
    t.diagnostic(`Read-only clipboard focus experiment evidence: ${file}`);
  };
  try {
    const f = await nativeFixture(t, {
      html: "<!doctype html><title>Owned read-only Clipboard focus experiment</title><p>No clipboard writes or input actions.</p>",
      handleRequest(req, res) {
        const url = new URL(req.url, "http://owned.invalid");
        if (url.pathname !== "/clipboard-focus-phase") return false;
        const phase = url.searchParams.get("phase");
        if (!["baseline", "enabled-before-read", "enabled-after-read", "disabled"].includes(phase) || phases.length >= 8) {
          res.writeHead(400); res.end(); return true;
        }
        void sample().then(value => { phases.push({ phase, sample: value }); res.writeHead(204); res.end(); }, () => { res.writeHead(500); res.end(); });
        return true;
      },
    });
    sampling = true;
    before = await sample();
    timer = setInterval(() => sampler.stdin.write(`sample ${++serial}\n`), 100);
    const script = select + `return await (${probeClipboardDocumentFocus.toString()})(tab,context.input.base);`;
    result = await f.run(script, { base: f.base });
    cleanup = await f.cleanupFacts();
    postCleanup = await f.run(select + `const reply=await tab.cdp.send('Runtime.evaluate',{expression:'({hasFocus:document.hasFocus(),visibility:document.visibilityState})',returnByValue:true,userGesture:false});const frame=(await tab.cdp.send('Page.getFrameTree',{})).frameTree.frame;return {state:reply.result.value,document:{frameId:frame.id,loaderId:frame.loaderId}};`, { base: f.base });
    after = await sample();
    clearInterval(timer); sampling = false;
    const evidence = { runId: result.run.runId, probe: result.result.data, cleanup: result.run.cleanup,
      ownedAfterRun: cleanup.owned, postCleanup: postCleanup.result.data, before, after, phases, samples };
    saveEvidence(evidence);
    const data = result.result.data;
    assert.equal(data.failure, undefined); assert.equal(data.afterFailure, undefined);
    assert.equal(data.baseline.ok, false, "INCONCLUSIVE: the required original read rejection was not reproduced.");
    assert.equal(data.baseline.code, "PERMISSION_DENIED");
    assert.equal(data.enableAcknowledged, true); assert.equal(data.disableAcknowledged, true);
    assert.equal(data.disableFailure, undefined);
    assert.equal(data.emulated?.ok, true, "The actual ISOLATED clipboard read still failed under document focus emulation.");
    assert.equal(data.underEmulation.hasFocus, true);
    assert.equal(data.after.hasFocus, data.before.hasFocus);
    assert.equal(postCleanup.result.data.state.hasFocus, data.before.hasFocus);
    assert.deepEqual(data.after.document, data.before.document);
    assert.deepEqual(postCleanup.result.data.document, data.before.document);
    assert.deepEqual(phases.map(entry => entry.phase), ["baseline", "enabled-before-read", "enabled-after-read", "disabled"]);
    assert.ok(samples.every(value => value.x === before.x && value.y === before.y && value.frontmostPid === before.frontmostPid));
    assert.ok(phases.every(entry => entry.sample.x === before.x && entry.sample.y === before.y && entry.sample.frontmostPid === before.frontmostPid));
    assert.equal(after.hidMoves, before.hidMoves); assert.equal(after.hidDrags, before.hidDrags);
    assert.deepEqual(result.run.cleanup.unconfirmed, []); assert.deepEqual(cleanup.owned, []);
    assert.deepEqual(postCleanup.run.cleanup.unconfirmed, []);
  } finally {
    clearInterval(timer); sampling = false;
    try {
      if (!evidenceSaved) {
        try { saveEvidence({ experimentIncomplete: true, restoration: "unconfirmed",
          runId: result?.run.runId ?? null, probe: result?.result?.data ?? null, cleanup: result?.run.cleanup ?? null,
          ownedAfterRun: cleanup?.owned ?? null, postCleanup: postCleanup?.result?.data ?? null,
          before: before ?? null, after: after ?? null, phases, samples }); }
        catch { t.diagnostic("The incomplete experiment evidence could not be persisted; restoration remains unconfirmed."); }
      }
    } finally { sampler.stdin.end("stop\n"); await closed; lines.close(); }
  }
});
