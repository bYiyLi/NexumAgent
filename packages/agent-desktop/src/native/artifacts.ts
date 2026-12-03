import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const upstream = {
  repository: "https://github.com/vercel-labs/agent-desktop.git",
  tag: "v1.4.0",
  commit: "43d839c169979447d3f2773193fc99e41ee7fcde",
  license: "Apache-2.0",
} as const;
export const abiMajor = 7;
export const patchVersion = 1;
export const nodeVersion = "24.22.1";
export const koffiVersion = "3.3.8";

export const targets = {
  "darwin-arm64": { triple: "aarch64-apple-darwin", library: "libagent_desktop_ffi.dylib", helpers: ["agent-desktop-macos-helper"] },
  "darwin-x64": { triple: "x86_64-apple-darwin", library: "libagent_desktop_ffi.dylib", helpers: ["agent-desktop-macos-helper"] },
  "win32-arm64": { triple: "aarch64-pc-windows-msvc", library: "agent_desktop_ffi.dll", helpers: ["agent-desktop.exe"] },
  "win32-x64": { triple: "x86_64-pc-windows-msvc", library: "agent_desktop_ffi.dll", helpers: ["agent-desktop.exe"] },
} as const;
export type Target = keyof typeof targets;
export interface Artifact {
  path: string;
  sha256: string;
  size: number;
}
export interface NativePlatform {
  triple: string;
  library: Artifact;
  helpers: Artifact[];
}
export interface NativeManifest {
  schemaVersion: 1;
  upstream: typeof upstream;
  abiMajor: number;
  patchVersion: number;
  node: string;
  koffi: string;
  platforms: Partial<Record<Target, NativePlatform>>;
}
export interface VerifiedNative {
  directory: string;
  library: string;
}

export async function verifyNative(root = fileURLToPath(new URL("../../native", import.meta.url)),
  target = process.platform + "-" + process.arch): Promise<VerifiedNative> {
  if (!Object.hasOwn(targets, target)) throw new Error("Unsupported desktop target " + target);
  const expected = targets[target as Target];
  const directory = await realpath(root);
  if (directory !== root) throw new Error("Desktop native assets must be inside the installed package");
  const manifestPath = join(directory, "manifest.json");
  const manifestInfo = await lstat(manifestPath);
  if (!manifestInfo.isFile() || manifestInfo.size > 64 * 1024) throw new Error("Invalid native manifest file");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as NativeManifest;
  if (manifest.schemaVersion !== 1 || manifest.abiMajor !== abiMajor || manifest.patchVersion !== patchVersion
      || manifest.node !== nodeVersion || manifest.koffi !== koffiVersion
      || Object.entries(upstream).some(([key, value]) => manifest.upstream?.[key as keyof typeof upstream] !== value)) {
    throw new Error("Agent Desktop native manifest does not match the package");
  }
  const candidate = manifest.platforms?.[target as Target];
  if (!candidate || candidate.triple !== expected.triple || !Array.isArray(candidate.helpers)
      || candidate.helpers.length !== expected.helpers.length) {
    throw new Error("Native platform assets are missing for " + target);
  }
  const targetDirectory = join(directory, target);
  if (await realpath(targetDirectory) !== targetDirectory) throw new Error("Desktop native target directory is redirected");
  const [library] = await Promise.all([
    verifyAsset(targetDirectory, candidate.library, expected.library, false),
    ...expected.helpers.map((helper, index) => verifyAsset(targetDirectory, candidate.helpers[index], helper, true)),
  ]);
  return { directory: targetDirectory, library };
}

async function verifyAsset(root: string, asset: Artifact | undefined, expectedPath: string, executable: boolean) {
  if (!asset || asset.path !== expectedPath || !/^[a-f0-9]{64}$/.test(asset.sha256)
      || !Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > 128 * 1024 * 1024) {
    throw new Error("Invalid native asset manifest entry for " + expectedPath);
  }
  const path = join(root, expectedPath);
  const original = await lstat(path);
  if (!original.isFile() || await realpath(path) !== path) throw new Error("Native asset is redirected: " + expectedPath);
  if (process.platform !== "win32" && (original.mode & 0o022 || executable && !(original.mode & 0o100))) {
    throw new Error("Native asset has unsafe permissions: " + expectedPath);
  }
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await file.stat();
    if (info.dev !== original.dev || info.ino !== original.ino || info.size !== asset.size) {
      throw new Error("Native asset identity or size differs: " + expectedPath);
    }
    const hash = createHash("sha256");
    for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk);
    const after = await lstat(path);
    if (after.ino !== info.ino || after.dev !== info.dev || after.mtimeMs !== info.mtimeMs
        || hash.digest("hex") !== asset.sha256) {
      throw new Error("Native asset failed its SHA-256 check: " + expectedPath);
    }
  } finally {
    await file.close();
  }
  return path;
}
