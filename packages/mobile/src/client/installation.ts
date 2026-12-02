import { access, constants, open } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { MobileError } from "../core/errors.js";
import { AndroidAdbDriver } from "../drivers/android-adb/index.js";

/** Checks an explicitly selected ADB executable without starting a device session. */
export async function inspectAndroidTools(input: { adbPath: string }) {
  if (!path.isAbsolute(input.adbPath))
    throw new MobileError(
      "MOBILE_INVALID_ARGUMENT",
      "adbPath must be absolute.",
    );
  await access(
    input.adbPath,
    process.platform === "win32" ? constants.F_OK : constants.X_OK,
  );
  const devices = await new AndroidAdbDriver(input).discover();
  return { adbPath: input.adbPath, devices };
}

/** Produces the digest used to compare a separately built Companion installation asset. */
export async function inspectCompanionApk(input: { apkPath: string }) {
  if (!path.isAbsolute(input.apkPath))
    throw new MobileError(
      "MOBILE_INVALID_ARGUMENT",
      "apkPath must be absolute.",
    );
  const handle = await open(
    input.apkPath,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const selected = await handle.stat();
    const maximum = 256 * 1024 * 1024;
    if (
      !selected.isFile() ||
      !input.apkPath.endsWith(".apk") ||
      selected.size < 4 ||
      selected.size > maximum
    )
      throw new MobileError(
        "MOBILE_INVALID_ARGUMENT",
        "Select a regular APK file within the 256 MiB inspection budget.",
      );
    const hash = createHash("sha256");
    const chunk = Buffer.alloc(64 * 1024);
    let size = 0;
    while (true) {
      const { bytesRead } = await handle.read(
        chunk,
        0,
        Math.min(chunk.length, maximum + 1 - size),
        null,
      );
      if (!bytesRead) break;
      if (!size && (bytesRead < 4 || chunk.readUInt32LE(0) !== 0x04034b50))
        throw new MobileError(
          "MOBILE_INVALID_ARGUMENT",
          "The selected file has no APK ZIP archive header.",
        );
      size += bytesRead;
      if (size > maximum)
        throw new MobileError(
          "MOBILE_OUTPUT_LIMIT",
          "The APK inspection exceeded its byte budget.",
        );
      hash.update(chunk.subarray(0, bytesRead));
    }
    if (size !== selected.size)
      throw new MobileError(
        "MOBILE_FILE_CHANGED",
        "The APK changed during inspection.",
      );
    return { apkPath: input.apkPath, size, sha256: hash.digest("hex") };
  } finally {
    await handle.close();
  }
}
