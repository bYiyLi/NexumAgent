import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { targets, verifyNative } from "../dist/native/artifacts.js";
import { verifyExecutable } from "../tools/native-assets.mjs";

test("Desktop assets require the four supported targets and reject Linux before loading", async () => {
  assert.deepEqual(Object.keys(targets).sort(), ["darwin-arm64", "darwin-x64", "win32-arm64", "win32-x64"]);
  for (const target of ["linux-x64", "linux-arm64"]) {
    await assert.rejects(verifyNative("/missing-assets", target), /Unsupported desktop target/);
  }
  assert(targets["darwin-arm64"].helpers.every(path => !path.includes("sandbox")));
});

test("merged native assets are checked against their own target architecture and image kind", () => {
  const mach = Buffer.alloc(8192);
  mach.writeUInt32LE(0xfeedfacf, 0);
  mach.writeUInt32LE(0x0100000c, 4);
  mach.writeUInt32LE(6, 12);
  assert.doesNotThrow(() => verifyExecutable(mach, "darwin-arm64", true, "library"));
  assert.throws(() => verifyExecutable(mach, "darwin-x64", true, "library"));
  assert.throws(() => verifyExecutable(mach, "darwin-arm64", false, "helper"));
  const pe = Buffer.alloc(8192);
  pe.writeUInt16LE(0x5a4d, 0);
  pe.writeUInt32LE(128, 60);
  pe.writeUInt32LE(0x4550, 128);
  pe.writeUInt16LE(0xaa64, 132);
  pe.writeUInt16LE(0x2000, 150);
  assert.doesNotThrow(() => verifyExecutable(pe, "win32-arm64", true, "library"));
  assert.throws(() => verifyExecutable(pe, "win32-x64", true, "library"));
  assert.throws(() => verifyExecutable(pe, "win32-arm64", false, "helper"));
  pe.writeUInt32LE(pe.length, 60);
  assert.throws(() => verifyExecutable(pe, "win32-arm64", true, "library"), /Invalid PE header/);
});

test("the asset CLI executes verification through temporary-directory path aliases", async () => {
  const root = await mkdtemp(join(tmpdir(), "nexum-native-cli-test-"));
  try {
    await mkdir(join(root, "tools"));
    await mkdir(join(root, "dist/native"), { recursive: true });
    await writeFile(join(root, "package.json"), '{"type":"module"}');
    for (const file of ["tools/native-assets.mjs", "tools/windows-private-path.mjs", "dist/native/artifacts.js"]) {
      await copyFile(new URL("../" + file, import.meta.url), join(root, file));
    }
    assert.throws(() => execFileSync(process.execPath, [join(root, "tools/native-assets.mjs"), "verify"], {
      stdio: "pipe",
    }), error => error.stderr.toString().includes("ENOENT"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
