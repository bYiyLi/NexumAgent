import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, copyFile, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { abiMajor, koffiVersion, nodeVersion, patchVersion, targets, upstream, verifyNative } from "../dist/native/artifacts.js";
import { protectWindowsPath } from "./windows-private-path.mjs";

const pkg = fileURLToPath(new URL("../", import.meta.url));
const root = join(pkg, "native");
const from = process.platform + "-" + process.arch;

async function manifest(platforms) {
  await mkdir(root, { recursive: true });
  await writeFile(join(root, "manifest.json"), JSON.stringify({
    schemaVersion: 1, upstream, abiMajor, patchVersion, node: nodeVersion, koffi: koffiVersion, platforms,
  }, null, 2) + "\n");
}

export function verifyExecutable(bytes, target, library, label) {
  assert(bytes.length > 4096 && bytes.length < 128 * 1024 * 1024, label + " looks incomplete");
  const magic = bytes.readUInt32LE(0);
  if (target.startsWith("darwin") && magic === 0xfeedfacf) {
    assert.equal(bytes.readUInt32LE(4), target.endsWith("arm64") ? 0x0100000c : 0x01000007);
    assert.equal(bytes.readUInt32LE(12), library ? 6 : 2);
  } else if (target.startsWith("win32") && bytes.readUInt16LE(0) === 0x5a4d) {
    const offset = bytes.readUInt32LE(60);
    assert(offset <= bytes.length - 24, "Invalid PE header for " + label);
    assert.equal(bytes.readUInt32LE(offset), 0x4550);
    assert.equal(bytes.readUInt16LE(offset + 4), target.endsWith("arm64") ? 0xaa64 : 0x8664);
    assert.equal(Boolean(bytes.readUInt16LE(offset + 22) & 0x2000), library);
  } else {
    throw new Error("Unexpected executable format for " + label);
  }
}

async function asset(file, target, library = false) {
  const bytes = await readFile(file);
  verifyExecutable(bytes, target, library, basename(file));
  return { size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
}

async function stage(build) {
  const expected = targets[from];
  if (!expected) throw new Error("Unsupported native target " + from);
  const directory = join(root, from);
  await rm(directory, { recursive: true, force: true });
  await mkdir(directory, { recursive: true });
  await protectWindowsPath(directory, true);
  const put = async (name, library) => {
    const source = name === "agent-desktop.exe" ? "agent-desktop-windows-helper.exe" : basename(name);
    const destination = join(directory, name);
    await mkdir(dirname(destination), { recursive: true, mode: 0o755 });
    await copyFile(join(build, source), destination);
    await protectWindowsPath(destination);
    if (process.platform !== "win32") await chmod(destination, library ? 0o644 : 0o755);
    return { path: name, ...await asset(destination, from, library) };
  };
  const platform = {
    triple: expected.triple,
    library: await put(expected.library, true),
    helpers: await Promise.all(expected.helpers.map(name => put(name, false))),
  };
  await writeFile(join(directory, "asset.json"), JSON.stringify({ target: from, ...platform }, null, 2) + "\n");
  await manifest({ [from]: platform });
  await verifyNative(root, from);
}

async function merge(artifacts) {
  const platforms = {};
  const licenses = [];
  await rm(root, { recursive: true, force: true });
  for (const target of Object.keys(targets).sort()) {
    const source = join(artifacts, "desktop-" + target);
    const record = JSON.parse(await readFile(join(source, "asset.json"), "utf8"));
    assert.equal(record.target, target);
    const { target: _, ...platform } = record;
    const directory = join(root, target);
    await mkdir(directory, { recursive: true });
    for (const item of [platform.library, ...platform.helpers]) {
      const canonical = [targets[target].library, ...targets[target].helpers].find(path => path === item.path);
      if (!canonical) throw new Error("Unexpected asset in " + target);
      await asset(join(source, canonical), target, canonical === targets[target].library);
      const destination = join(directory, canonical);
      await mkdir(dirname(destination), { recursive: true });
      await copyFile(join(source, canonical), destination);
      if (process.platform !== "win32") await chmod(destination, canonical === targets[target].library ? 0o644 : 0o755);
    }
    platforms[target] = platform;
    licenses.push(...JSON.parse(await readFile(join(source, "licenses.json"), "utf8")));
    await copyFile(join(source, "asset.json"), join(directory, "asset.json"));
    await copyFile(join(source, "licenses.json"), join(directory, "licenses.json"));
  }
  await manifest(platforms);
  for (const target of Object.keys(platforms)) await verifyNative(root, target);
  await writeNotices(licenses);
}

async function writeNotices(entries) {
  const texts = new Map();
  const packages = new Map();
  for (const entry of entries) {
    const name = entry.name + " " + entry.version + " (" + entry.license + ")";
    const references = packages.get(name) ?? new Set();
    packages.set(name, references);
    for (const text of entry.texts) {
      assert.equal(createHash("sha256").update(text.body).digest("hex"), text.sha256);
      texts.set(text.sha256, text.body);
      references.add(text.sha256);
    }
  }
  assert(packages.size > 0 && texts.size > 0, "No third-party license evidence");
  const notice = [
    "Third-party components bundled in Nexum Agent Desktop",
    "",
    ...[...packages].sort(([a], [b]) => a.localeCompare(b)).map(([name, references]) =>
      name + (references.size ? " — texts: " + [...references].sort().join(", ") : "")),
    "",
    ...[...texts].sort(([a], [b]) => a.localeCompare(b)).flatMap(([hash, body]) =>
      ["--- SHA-256 " + hash + " ---", "", body, ""]),
  ].join("\n");
  await writeFile(join(pkg, "THIRD_PARTY_NOTICES.generated.txt"), notice);
}

async function verify() {
  const content = JSON.parse(await readFile(join(root, "manifest.json"), "utf8"));
  assert.deepEqual(Object.keys(content.platforms).sort(), Object.keys(targets).sort());
  for (const target of Object.keys(targets)) {
    const platform = content.platforms[target];
    await verifyNative(root, target);
    await asset(join(root, target, platform.library.path), target, true);
    for (const helper of platform.helpers) await asset(join(root, target, helper.path), target);
    const expected = [platform.library.path, ...platform.helpers.map(helper => helper.path), "asset.json", "licenses.json"].sort();
    assert.deepEqual((await readdir(join(root, target))).sort(), expected);
  }
  assert((await readFile(join(pkg, "THIRD_PARTY_NOTICES.generated.txt"))).length > 0);
  assert.deepEqual((await readdir(root)).filter(name => name !== "manifest.json").sort(), Object.keys(targets).sort());
}

if (process.argv[1] && await realpath(process.argv[1]) === await realpath(fileURLToPath(import.meta.url))) {
  const [command, input] = process.argv.slice(2);
  if (command === "stage" && input) await stage(resolve(input));
  else if (command === "merge" && input) await merge(resolve(input));
  else if (command === "verify") await verify();
  else throw new Error("Use native-assets.mjs stage <cargo-output>, merge <downloaded-artifacts>, or verify.");
}
