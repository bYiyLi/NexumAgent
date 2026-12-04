import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(
  fileURLToPath(new URL("../package.json", import.meta.url)),
);
const packages = [
  { key: "sdk", name: "@nexum-hub/sdk", dir: "packages/extension-api" },
  { key: "browser", name: "@nexum-hub/browser", dir: "packages/browser" },
];
const desktopPackage = { key: "desktop", name: "@nexum-hub/agent-desktop", dir: "packages/agent-desktop" };
const androidPackage = { key: "android", name: "@nexum-hub/android", dir: "packages/android" };
const defaultVersion = "0.0.1";
const stableTag = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export function packagesForTag(tag, desktopOnly = false, androidOnly = false) {
  if (desktopOnly && androidOnly)
    throw new Error("Agent Desktop and Android release modes are mutually exclusive.");
  if (desktopOnly) {
    if (tag !== "next") throw new Error("Agent Desktop publishing requires the next dist-tag.");
    return [desktopPackage];
  }
  if (androidOnly) {
    if (tag !== "next")
      throw new Error("Android publishing requires the next dist-tag.");
    return [packages[0], androidPackage];
  }
  if (tag === "latest" || tag === "next") return [...packages];
  throw new Error(`Unsupported npm dist-tag: ${tag}`);
}

export function parseTag(tag) {
  const match = stableTag.exec(tag);
  if (!match) throw new Error(`Only stable vX.Y.Z tags are accepted: ${tag}`);
  const values = match.slice(1).map(Number);
  if (!values.every(Number.isSafeInteger))
    throw new Error("Tag version exceeds the supported integer range.");
  return values;
}

function compareParts(a, b) {
  for (let index = 0; index < 3; index++) {
    if (a[index] !== b[index]) return a[index] - b[index];
  }
  return 0;
}

export function releasePlan({ eventName, ref, runNumber, tags = [], desktopOnly = false, desktopVersion = defaultVersion, androidOnly = false }) {
  if (desktopOnly && androidOnly)
    throw new Error("Agent Desktop and Android release modes are mutually exclusive.");
  if (androidOnly && eventName !== "workflow_dispatch")
    throw new Error("Android publishing requires a manual next preview on main.");
  if (desktopOnly) {
    if (eventName !== "workflow_dispatch" || !["refs/heads/main", "refs/heads/codex/phase57-desktop"].includes(ref))
      throw new Error("Agent Desktop preview publishing requires main or codex/phase57-desktop.");
    if (!/^[1-9]\d*$/.test(String(runNumber)))
      throw new Error("A unique GitHub run number is required for previews.");
    const base = desktopVersion.split("-")[0];
    parseTag("v" + base);
    return { mode: "preview", tag: "next", version: `${base}-next.${runNumber}` };
  }
  if (eventName === "push") {
    const prefix = "refs/tags/";
    if (!ref.startsWith(prefix))
      throw new Error("A release push must be a tag.");
    const parts = parseTag(ref.slice(prefix.length));
    return { mode: "stable", tag: "latest", version: parts.join(".") };
  }
  if (eventName !== "workflow_dispatch" || ref !== "refs/heads/main")
    throw new Error("Manual preview publishing is allowed only on main.");
  if (!/^[1-9]\d*$/.test(String(runNumber)))
    throw new Error(androidOnly
      ? "A unique GitHub run ID is required for Android previews."
      : "A unique GitHub run number is required for previews.");
  const known = tags.filter((name) => stableTag.test(name)).map(parseTag);
  const latest = known.sort(compareParts).at(-1);
  const parts = latest ? [...latest] : parseTag(`v${defaultVersion}`);
  if (latest) {
    if (!Number.isSafeInteger(parts[2] + 1))
      throw new Error("Patch number overflow.");
    parts[2]++;
  }
  return {
    mode: "preview",
    tag: "next",
    version: `${parts.join(".")}-next.${androidOnly ? `android.${runNumber}` : runNumber}`,
  };
}

export function assertNoSourceMaps(packageName, paths) {
  for (const filename of paths)
    assert.doesNotMatch(
      filename,
      /\.map$/i,
      `${packageName}: source maps must not be published: ${filename}`,
    );
}

const androidDocuments = new Set([
  "README.md",
  "instructions/README.md",
  "skills/android-control/SKILL.md",
  "skills/android-control/references/android.md",
  "skills/android-control/references/recovery.md",
]);

export function assertAndroidArchive(paths) {
  const names = new Set(paths);
  const required = [
    "package.json",
    ...androidDocuments,
    "dist/client/index.js",
    "dist/client/index.d.ts",
    "dist/client/installation.js",
    "dist/client/installation.d.ts",
    "dist/extension/index.js",
    "dist/extension/index.d.ts",
  ];
  for (const filename of required)
    assert.ok(names.has(filename), `@nexum-hub/android is missing ${filename}`);
  for (const filename of names) {
    assert.ok(
      typeof filename === "string" &&
        !filename.startsWith("/") &&
        !filename.includes("\\") &&
        !filename.includes("\0") &&
        !filename.split("/").some((part) => part === ".." || part === ""),
      `Android archive has an unsafe path: ${filename}`,
    );
    assert.ok(
      filename === "package.json" ||
        androidDocuments.has(filename) ||
        /^dist\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.(?:js|d\.ts)$/.test(filename),
      `Android archive file is outside its release allowlist: ${filename}`,
    );
  }
}

function json(relative) {
  return JSON.parse(readFileSync(path.join(root, relative), "utf8"));
}

function save(relative, value) {
  writeFileSync(
    path.join(root, relative),
    `${JSON.stringify(value, null, 2)}\n`,
  );
}

function writeEnv(name, value) {
  if (process.env.GITHUB_ENV)
    appendFileSync(process.env.GITHUB_ENV, `${name}=${value}\n`);
}

const includeDesktop = () => process.env.NEXUM_RELEASE_AGENT_DESKTOP === "true";
const includeAndroid = () => process.env.NEXUM_RELEASE_ANDROID === "true";

function prepare() {
  const eventName = process.env.GITHUB_EVENT_NAME;
  const ref = process.env.GITHUB_REF ?? "";
  let tags = [];
  if (eventName === "workflow_dispatch" && !includeDesktop()) {
    tags = execFileSync("git", ["tag", "--merged", "HEAD", "--list", "v*"], {
      cwd: root,
      encoding: "utf8",
    })
      .trim()
      .split("\n")
      .filter(Boolean);
  }
  const plan = releasePlan({
    eventName,
    ref,
    runNumber: includeAndroid() ? process.env.GITHUB_RUN_ID : process.env.GITHUB_RUN_NUMBER,
    tags,
    desktopOnly: includeDesktop(),
    desktopVersion: includeDesktop() ? json(path.join(desktopPackage.dir, "package.json")).version : undefined,
    androidOnly: includeAndroid(),
  });
  if (plan.mode === "stable") {
    const tagged = execFileSync(
      "git",
      ["rev-parse", "--verify", `${ref}^{commit}`],
      { cwd: root, encoding: "utf8" },
    ).trim();
    const checkedOut = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: root,
      encoding: "utf8",
    }).trim();
    if (tagged !== checkedOut)
      throw new Error(
        "Official release tags must match the checked-out commit.",
      );
    const result = spawnSync(
      "git",
      ["merge-base", "--is-ancestor", "HEAD", "origin/main"],
      { cwd: root },
    );
    if (result.status !== 0)
      throw new Error("Official release tags must point to a commit on main.");
  }
  if (includeAndroid()) {
    const privateValue = json(path.join(androidPackage.dir, "package.json")).private;
    assert.ok(privateValue === undefined || privateValue === false,
      "Android release preparation cannot override a private or invalid package marker.");
  }
  const selectedPackages = packagesForTag(plan.tag, includeDesktop(), includeAndroid());
  for (const item of selectedPackages) {
    const relative = path.join(item.dir, "package.json");
    const manifest = json(relative);
    assert.equal(manifest.name, item.name);
    manifest.version = plan.version;
    manifest.publishConfig.tag = plan.tag;
    if (item.key === "browser" || item.key === "android")
      manifest.peerDependencies["@nexum-hub/sdk"] = plan.version;
    if (item.key === "android") manifest.private = false;
    save(relative, manifest);
  }
  if (selectedPackages.some((item) => item.key === "browser")) {
    const ledger = json("packages/browser/implementation.json");
    ledger.packageVersion = plan.version;
    save("packages/browser/implementation.json", ledger);
    const extension = json(
      "packages/browser/browser-extension/release-info.json",
    );
    extension.packageVersion = plan.version;
    // Chrome MV3 manifest versions must contain only numeric components.
    extension.extensionVersion = plan.version.split("-")[0];
    save("packages/browser/browser-extension/release-info.json", extension);
  }
  writeEnv("RELEASE_VERSION", plan.version);
  writeEnv("RELEASE_TAG", plan.tag);
  console.log(
    `npm ${plan.mode}: ${plan.version} (${plan.tag})`,
  );
}

function inspectRelease() {
  const version = process.env.RELEASE_VERSION;
  const tag = process.env.RELEASE_TAG;
  if (!version || !["next", "latest"].includes(tag))
    throw new Error("Run the release preparation step first.");
  const packageEntries = [];
  const selectedPackages = packagesForTag(tag, includeDesktop(), includeAndroid());
  for (const item of selectedPackages) {
    const dir = path.join(root, item.dir);
    const manifest = json(path.join(item.dir, "package.json"));
    assert.equal(manifest.name, item.name);
    assert.equal(manifest.version, version);
    assert.equal(manifest.private, false);
    assert.equal(manifest.publishConfig.access, "public");
    assert.equal(manifest.publishConfig.tag, tag);
    assert.equal(manifest.license, "UNLICENSED");
    const pack = inspectArchive(dir);
    assert.equal(pack.name, item.name);
    assert.equal(pack.version, version);
    assert.match(pack.shasum, /^[a-f0-9]{40}$/);
    assert.match(pack.integrity, /^sha512-[A-Za-z0-9+/]+=*$/);
    const names = new Set(pack.files.map(({ path: filename }) => filename));
    assertNoSourceMaps(item.name, names);
    for (const required of {
      sdk: ["dist/index.js", "dist/index.d.ts"],
      android: [
        "dist/client/index.js",
        "dist/client/index.d.ts",
        "dist/client/installation.js",
        "dist/client/installation.d.ts",
        "dist/extension/index.js",
        "dist/extension/index.d.ts",
      ],
      desktop: [
        "dist/client/index.js",
        "dist/extension/index.js",
        "native/manifest.json",
        "LICENSE-AGENT-DESKTOP",
        "THIRD_PARTY_NOTICES.generated.txt",
        "skills/desktop-control/SKILL.md",
        "upstream-skills/agent-desktop/SKILL.md",
      ],
      browser: [
        "dist/client/index.js",
        "dist/extension/index.js",
        "browser-extension/dist/development/manifest.json",
        "browser-extension/dist/production/manifest.json",
        "implementation.json",
      ],
    }[item.key])
      assert.ok(names.has(required), `${item.name} is missing ${required}`);
    for (const filename of names)
      assert.doesNotMatch(
        filename,
        /(^|\/)(node_modules|test|archive|\.git|\.nexum|src)(\/|$)|(^|\/)(\.env[^/]*|.*\.pem)$/,
      );
    if (item.key === "desktop") {
      execFileSync(process.execPath, ["tools/native-assets.mjs", "verify"], { cwd: dir, stdio: "inherit" });
      const native = json(path.join(item.dir, "native", "manifest.json"));
      const expected = new Set(["native/manifest.json"]);
      for (const [target, platform] of Object.entries(native.platforms)) {
        for (const asset of [platform.library, ...platform.helpers]) {
          expected.add(path.posix.join("native", target, asset.path));
        }
      }
      assert.deepEqual(new Set([...names].filter(name => name.startsWith("native/"))), expected);
    }
    if (item.key === "android") {
      assertAndroidArchive(names);
      assert.match(version, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-next\.android\.[1-9]\d*$/);
      assert.equal(manifest.engines.node, "24.22.1");
      assert.equal(manifest.nexum.apiVersion, 1);
      assert.equal(manifest.nexum.namespace, "android");
      assert.equal(manifest.nexum.instructions, "./instructions/README.md");
      assert.equal(manifest.nexum.skills, "./skills");
      assert.deepEqual(Object.keys(manifest.exports).sort(), [".", "./installation", "./nexum"]);
      for (const [entry, target] of Object.entries({
        ".": "client/index",
        "./installation": "client/installation",
        "./nexum": "extension/index",
      })) {
        assert.equal(manifest.exports[entry].import, `./dist/${target}.js`);
        assert.equal(manifest.exports[entry].types, `./dist/${target}.d.ts`);
      }
      assert.equal(manifest.peerDependencies["@nexum-hub/sdk"], version);
      assert.equal(manifest.peerDependenciesMeta["@nexum-hub/sdk"].optional, true);
      assert.ok(!manifest.dependencies?.["@nexum-hub/sdk"]);
      assert.ok(!manifest.optionalDependencies?.["@nexum-hub/sdk"]);
      assert.equal(manifest.bundledDependencies, undefined);
      assert.equal(manifest.bundleDependencies, undefined);
      for (const dependencies of [manifest.dependencies, manifest.optionalDependencies])
        for (const [name, specifier] of Object.entries(dependencies ?? {})) {
          assert.doesNotMatch(name, /python|pyodide|brython/i);
          assert.doesNotMatch(specifier, /^(?:file:|link:|workspace:)/);
        }
    }
    packageEntries.push({ ...item, dir, manifest, pack });
    console.log(`Verified ${item.name}@${version}: ${pack.files.length} files`);
  }
  if (selectedPackages.some((item) => item.key === "browser")) {
    const browser = json("packages/browser/package.json");
    const ledger = json("packages/browser/implementation.json");
    const extension = json(
      "packages/browser/browser-extension/release-info.json",
    );
    assert.equal(browser.peerDependencies["@nexum-hub/sdk"], version);
    assert.equal(ledger.packageVersion, version);
    assert.equal(extension.packageVersion, version);
    assert.equal(extension.extensionVersion, version.split("-")[0]);
    for (const profile of ["production", "development"]) {
      const directory = "packages/browser/browser-extension/dist/" + profile;
      const manifest = json(directory + "/manifest.json");
      assert.equal(manifest.manifest_version, 3);
      assert.equal(manifest.version, extension.extensionVersion);
      assert.deepEqual(json(directory + "/nexum-agent-bootstrap.json"), {
        version: 1, kind: "unconfigured",
      }, "Public Browser archives must not contain Agent-specific credentials.");
    }
  }
  return packageEntries;
}

function execNpm(args, options) {
  if (process.platform === "win32") {
    const cli = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
    return execFileSync(process.execPath, [cli, ...args], options);
  }
  return execFileSync("npm", args, options);
}

function inspectArchive(dir) {
  const scratch = mkdtempSync(path.join(tmpdir(), "nexum-npm-release-"));
  try {
    const [pack] = JSON.parse(execNpm(["pack", "--ignore-scripts", "--json", "--pack-destination", scratch], {
      cwd: dir, encoding: "utf8",
    }));
    const archive = path.join(scratch, pack.filename);
    const bytes = readFileSync(archive);
    assert.equal(createHash("sha1").update(bytes).digest("hex"), pack.shasum);
    assert.equal("sha512-" + createHash("sha512").update(bytes).digest("base64"), pack.integrity);
    const paths = execFileSync("tar", ["-tzf", archive], { encoding: "utf8" }).trim().split(/\r?\n/);
    assert.deepEqual(new Set(paths), new Set(pack.files.map(file => "package/" + file.path)));
    return pack;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function registryPackage(name) {
  const url = `https://registry.npmjs.org/${encodeURIComponent(name)}`;
  const response = await fetch(url, {
    headers: { "Cache-Control": "no-cache", Accept: "application/json" },
    signal: AbortSignal.timeout(15000),
  });
  if (response.status === 404) return null;
  if (!response.ok)
    throw new Error(`${name} registry lookup failed: HTTP ${response.status}`);
  return response.json();
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Only read the registry here. A slow index must never trigger another publish.
export async function waitUntilIndexed(name, version, tag, pack, {
  lookup = registryPackage, pause = sleep, now = Date.now, timeoutMs = 600000,
} = {}) {
  const deadline = now() + timeoutMs;
  let attempt = 0;
  do {
    let result;
    try {
      result = await lookup(name);
    } catch (error) {
      // Registry/network errors are observation failures, not publish failures.
      console.warn(`Registry observation failed for ${name}@${version}: ${error?.name ?? "Error"}`);
    }
    const indexed = result?.versions?.[version];
    if (indexed) {
      if (indexed.dist?.shasum !== pack.shasum || indexed.dist?.integrity !== pack.integrity)
        throw new Error(`${name}@${version} is indexed with different contents.`);
      if (result["dist-tags"]?.[tag] === version) return result;
    }
    if (attempt++ % 12 === 0)
      console.log(`Waiting for npm Registry: ${name}@${version} (${tag})`);
    if (now() >= deadline) break;
    await pause(Math.min(5000, deadline - now()));
  } while (now() < deadline);
  throw new Error(
    `${name}@${version} was accepted or updated but is not indexed with ${tag}; verify-index checks the prepared release without publishing.`,
  );
}

async function verifyIndex() {
  const { RELEASE_VERSION: version, RELEASE_TAG: tag } = process.env;
  for (const item of inspectRelease()) {
    await waitUntilIndexed(item.name, version, tag, item.pack);
    console.log(`Registry confirmed ${item.name}@${version} (${tag})`);
  }
}

async function publish() {
  const entries = inspectRelease();
  const { RELEASE_VERSION: version, RELEASE_TAG: tag } = process.env;
  const existing = [];
  // Fail before publishing any member if this version already exists with different bytes.
  for (const item of entries) {
    const registry = await registryPackage(item.name);
    const found = registry?.versions?.[version];
    const latest = registry?.["dist-tags"]?.[tag];
    if (
      tag === "latest" &&
      latest &&
      stableTag.test(`v${latest}`) &&
      compareParts(parseTag(`v${latest}`), parseTag(`v${version}`)) > 0
    )
      throw new Error(
        `${item.name}: refusing to downgrade ${tag} from ${latest} to ${version}.`,
      );
    if (found && (found.dist?.shasum !== item.pack.shasum || found.dist?.integrity !== item.pack.integrity))
      throw new Error(
        `${item.name}@${version} already exists with different contents; publish a new version instead.`,
      );
    existing.push({ item, registry, found });
  }
  for (const { item, registry, found } of existing) {
    if (found) {
      if (registry["dist-tags"]?.[tag] !== version) {
        execNpm(
          ["dist-tag", "add", `${item.name}@${version}`, tag],
          { cwd: item.dir, stdio: "inherit" },
        );
      }
      console.log(`Reused immutable ${item.name}@${version}`);
    } else {
      // No blind retry: a successful upload can take time to become visible.
      execNpm(
        [
          "publish",
          "--access",
          "public",
          "--tag",
          tag,
          "--provenance",
          "--ignore-scripts",
        ],
        {
          cwd: item.dir,
          stdio: "inherit",
        },
      );
    }
    await waitUntilIndexed(item.name, version, tag, item.pack);
    console.log(`Registry confirmed ${item.name}@${version} (${tag})`);
  }
}

const command = process.argv[2];
if (command === "prepare") prepare();
else if (command === "verify") inspectRelease();
else if (command === "publish") await publish();
else if (command === "verify-index") await verifyIndex();
else if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  throw new Error("Usage: node scripts/npm-release.mjs prepare|verify|publish|verify-index");
