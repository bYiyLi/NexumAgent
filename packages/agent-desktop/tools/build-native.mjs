import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { targets, upstream, patchVersion } from "../dist/native/artifacts.js";
import bindingData from "../dist/native/abi.generated.json" with { type: "json" };
import { protectWindowsPath } from "./windows-private-path.mjs";

const packageRoot = fileURLToPath(new URL("../", import.meta.url));
const lock = JSON.parse(await readFile(new URL("../upstream/source.lock.json", import.meta.url), "utf8"));
const target = process.platform + "-" + process.arch;
const native = targets[target];
assert(native, "Build Agent Desktop on one of the four macOS or Windows native targets");
assert.deepEqual({ repository: lock.repository, tag: lock.tag, commit: lock.commit, license: lock.license }, upstream);
assert.equal(lock.patchVersion, patchVersion);
assert.equal(process.versions.node, "24.22.1");

const scratch = await mkdtemp(join(await realpath(tmpdir()), "nexum-desktop-release-"));
const source = join(scratch, "upstream");
const environment = { ...process.env, CARGO_TARGET_DIR: join(scratch, "target"),
  AGENT_DESKTOP_HOME: join(scratch, "state"), RUSTUP_AUTO_INSTALL: "0", CARGO_TERM_COLOR: "never" };
const run = (command, args, options = {}) => execFileSync(command, args, {
  cwd: source, stdio: "inherit", env: environment, ...options,
});
const capture = (command, args, options) => run(command, args, {
  stdio: ["ignore", "pipe", "inherit"], encoding: "utf8", maxBuffer: 32 * 1024 * 1024, ...options,
}).trim();
const rust = (args) => run("cargo", ["+" + lock.rust, ...args]);
const platform = { darwin: "macos", win32: "windows" }[process.platform];
const platformCrate = "agent-desktop-" + platform;
const buildDir = join(environment.CARGO_TARGET_DIR, "release-ffi");
const cli = join(buildDir, process.platform === "win32" ? "agent-desktop.exe" : "agent-desktop");

try {
  await protectWindowsPath(scratch, true);
  run("git", ["-c", "core.autocrlf=false", "clone", "--quiet", "--depth", "1", "--branch", lock.tag, lock.repository, source], { cwd: scratch });
  assert.equal(capture("git", ["rev-parse", "HEAD"]), lock.commit);
  for (const patch of lock.patches) {
    assert.match(patch, /^patches\/[a-z0-9-]+\.patch$/);
    const file = join(packageRoot, "upstream", patch);
    run("git", ["apply", "--check", file]);
    run("git", ["apply", file]);
  }
  run("git", ["diff", "--check"]);
  rust(["build", "--locked", "--profile", "release-ffi", "-p", "agent-desktop-ffi"]);
  rust(["build", "--locked", "--profile", "release-ffi", "-p", "agent-desktop", "-p", platformCrate]);
  const header = join(source, "crates", "ffi", "include", "agent_desktop.h");
  const regenerated = join(scratch, "abi.json");
  run(process.execPath, [join(packageRoot, "tools", "generate-abi.mjs"), header, regenerated]);
  assert.deepEqual(JSON.parse(await readFile(regenerated, "utf8")), bindingData);
  const schema = join(buildDir, process.platform === "win32" ? "nexum-command-schemas.exe" : "nexum-command-schemas");
  const expectedSchema = JSON.parse(await readFile(join(packageRoot, "src", "client", "commands.generated.json"), "utf8"));
  assert.deepEqual(JSON.parse(capture(schema, [])).filter(command => command.command !== "sandbox"), expectedSchema);
  const library = join(buildDir, native.library);
  assert.deepEqual((await exportedSymbols(library)).sort(), Object.keys(bindingData.functions).sort());

  await stageSkills();
  run(process.execPath, [join(packageRoot, "tools", "native-assets.mjs"), "stage", buildDir]);
  await stageLicenses();
  run(process.execPath, [join(packageRoot, "tools", "test-native.mjs")], {
    cwd: packageRoot, env: { ...environment, NEXUM_DESKTOP_TEST_CLI: cli },
  });
} finally {
  if (!process.argv.includes("--keep")) await rm(scratch, { recursive: true, force: true });
  else console.log("Native build directory: " + scratch);
}

async function stageSkills() {
  const registryPath = join(packageRoot, "src", "extension", "skills.generated.json");
  const expected = JSON.parse(await readFile(registryPath, "utf8"));
  const read = JSON.parse(capture(cli, ["skills", "list"])).data.skills;
  const available = read.map(({ current, ...skill }) => skill);
  assert.deepEqual(available.filter(skill => expected.some(item => item.name === skill.name)), expected);
  await rm(join(packageRoot, "upstream-skills"), { recursive: true, force: true });
  for (const skill of expected) {
    for (const file of ["SKILL.md", ...skill.references]) {
      assert.match(file, /^(?:references\/)?[A-Za-z0-9-]+\.md$/);
      const destination = join(packageRoot, "upstream-skills", skill.name, file);
      await mkdir(dirname(destination), { recursive: true });
      let content = await readFile(join(source, "skills", skill.name, file), "utf8");
      if (skill.name === "agent-desktop" && file === "SKILL.md") {
        content = content.replace(/^## Sandboxes\r?\n[\s\S]*?(?=^## |$(?![\s\S]))/m, "");
      }
      await writeFile(destination, content);
    }
  }
}

async function stageLicenses() {
  const cargo = JSON.parse(capture("cargo", ["+" + lock.rust, "metadata", "--locked", "--format-version", "1",
    "--filter-platform", native.triple]));
  const modules = new Map(cargo.packages.map(pkg => [pkg.id, pkg]));
  const edges = new Map(cargo.resolve.nodes.map(item => [item.id, item.deps]));
  const required = cargo.packages.filter(pkg => !pkg.source &&
    ["agent-desktop-ffi", platformCrate, ...(process.platform === "darwin" ? ["agent-desktop"] : [])].includes(pkg.name)).map(pkg => pkg.id);
  const visited = new Set();
  const notices = [];
  for (const id of required) {
    if (visited.has(id)) continue;
    visited.add(id);
    const pkg = modules.get(id);
    for (const dep of edges.get(id)) {
      if (dep.dep_kinds.some(kind => kind.kind === null)) required.push(dep.pkg);
    }
    if (!pkg.source) continue;
    assert(pkg.license, "Cargo dependency has no license: " + pkg.name);
    const directory = dirname(pkg.manifest_path);
    const files = (await readdir(directory)).filter(file => /^(?:COPYING|LICEN[CS]E|NOTICE|UNLICENSE)(?:[.-]|$)/i.test(file));
    if (pkg.license_file && !files.includes(pkg.license_file)) files.push(pkg.license_file);
    const texts = [];
    for (const file of files) {
      const body = await readFile(join(directory, file), "utf8");
      const sha256 = createHash("sha256").update(body).digest("hex");
      texts.push({ file: basename(file), sha256, body });
    }
    notices.push({ name: pkg.name, version: pkg.version, license: pkg.license, texts });
  }
  for (const file of ["LICENSE", "NOTICE"]) {
    const body = await readFile(join(source, file), "utf8").catch(error => {
      if (file === "NOTICE" && error.code === "ENOENT") return null;
      throw error;
    });
    if (body) notices.push({ name: "agent-desktop upstream " + file, version: lock.tag, license: lock.license,
      texts: [{ file, sha256: createHash("sha256").update(body).digest("hex"), body }] });
  }
  const koffi = join(packageRoot, "node_modules", "koffi");
  const body = await readFile(join(koffi, "LICENSE.txt"), "utf8");
  notices.push({ name: "koffi", version: "3.3.8", license: "MIT",
    texts: [{ file: "LICENSE", sha256: createHash("sha256").update(body).digest("hex"), body }] });
  await writeFile(join(packageRoot, "native", target, "licenses.json"), JSON.stringify(notices));
}

async function exportedSymbols(file) {
  if (process.platform === "win32") return peExports(await readFile(file));
  const args = ["-gU", file];
  return [...capture("nm", args).matchAll(/\b_?(ad_[a-z0-9_]+)$/gm)].map(match => match[1]);
}

function peExports(file) {
  const pe = file.readUInt32LE(60);
  assert.equal(file.readUInt32LE(pe), 0x4550);
  const sections = file.readUInt16LE(pe + 6);
  const opt = pe + 24;
  assert.equal(file.readUInt16LE(opt), 0x20b);
  const sectionHeaders = opt + file.readUInt16LE(pe + 20);
  const fileOffset = rva => {
    for (let index = 0; index < sections; index++) {
      const header = sectionHeaders + index * 40;
      const start = file.readUInt32LE(header + 12);
      const size = file.readUInt32LE(header + 16);
      if (rva >= start && rva < start + size) return file.readUInt32LE(header + 20) + rva - start;
    }
    throw new Error("PE export address is outside the library sections");
  };
  const directory = fileOffset(file.readUInt32LE(opt + 112));
  const names = file.readUInt32LE(directory + 24);
  assert(names <= 4096);
  const pointers = fileOffset(file.readUInt32LE(directory + 32));
  return Array.from({ length: names }, (_, index) => {
    const address = fileOffset(file.readUInt32LE(pointers + index * 4));
    const end = file.indexOf(0, address);
    assert(end >= address && end - address <= 512);
    return file.toString("ascii", address, end);
  }).filter(name => name.startsWith("ad_"));
}
