import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { assertActive, MobileError } from "../../core/errors.js";
import {
  advanceDeviceGeneration,
  deviceLockKey,
  withDeviceLock,
} from "../../core/locks.js";
import type { MobileCallContext } from "../../core/types.js";
import {
  AdbCommandRunner,
  deviceSerial,
  quoteShellArgument,
  type AdbOptions,
} from "./process.js";

export interface AndroidServicesOptions extends AdbOptions {
  allowedDeviceRoots: readonly string[];
  maxTransferBytes?: number;
}
export interface AndroidAppInfo {
  id: string;
  version?: string;
  versionCode?: string;
}
export interface AndroidFileInfo {
  path: string;
  name: string;
  kind: "file" | "directory" | "symlink" | "other";
  size: number;
}
interface DeviceTarget {
  deviceId: string;
}
interface AppTarget extends DeviceTarget {
  appId: string;
}
interface FileTarget extends DeviceTarget {
  path: string;
}

function invalid(message: string): never {
  throw new MobileError("MOBILE_INVALID_ARGUMENT", message);
}
function packageName(value: string): string {
  if (
    value !== "android" &&
    !/^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/.test(value)
  )
    invalid("A valid Android package identifier is required.");
  return value;
}
function absoluteDevicePath(value: string): string {
  if (
    typeof value !== "string" ||
    !value.startsWith("/") ||
    /[\x00-\x1f\x7f]/.test(value) ||
    value.split("/").some((part) => part === "." || part === "..")
  ) {
    invalid(
      "An absolute Android path without traversal or control characters is required.",
    );
  }
  return path.posix.normalize(value);
}
function inside(root: string, value: string): boolean {
  return value === root || value.startsWith(`${root}/`);
}
function digest(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** ADB-backed device operations. File roots are explicit connection configuration. */
export class AndroidDeviceServices {
  readonly #runner: AdbCommandRunner;
  readonly #roots: readonly string[];
  readonly #maxTransferBytes: number;

  constructor(options: AndroidServicesOptions) {
    this.#runner = new AdbCommandRunner(options);
    this.#roots = options.allowedDeviceRoots.map(absoluteDevicePath);
    if (this.#roots.some((root) => root === "/"))
      invalid(
        "The Android filesystem root cannot be an allowed file directory.",
      );
    this.#maxTransferBytes = options.maxTransferBytes ?? 16 * 1024 * 1024;
    if (
      !Number.isSafeInteger(this.#maxTransferBytes) ||
      this.#maxTransferBytes < 1 ||
      this.#maxTransferBytes > this.#runner.maxOutputBytes
    ) {
      invalid("The file transfer limit must fit the ADB output budget.");
    }
  }

  #authorize(
    deviceId: string,
    access: string,
    context?: MobileCallContext,
  ): string {
    assertActive(context);
    const serial = deviceSerial(deviceId);
    context?.authorize?.({ type: "connection", value: deviceId, access });
    return serial;
  }

  async #write<T>(
    input: DeviceTarget,
    access: string,
    context: MobileCallContext | undefined,
    task: (serial: string, changed: () => void) => Promise<T>,
  ): Promise<T> {
    const serial = this.#authorize(input.deviceId, access, context);
    const key = deviceLockKey(serial);
    return await withDeviceLock(key, context, async () => {
      this.#authorize(input.deviceId, access, context);
      let dispatched = false;
      try {
        return await task(serial, () => {
          dispatched = true;
          advanceDeviceGeneration(key);
        });
      } catch (error) {
        if (
          dispatched &&
          error instanceof MobileError &&
          error.effect === "no_effect"
        ) {
          throw new MobileError(error.code, error.message, {
            effect: "unknown",
            cause: error,
          });
        }
        throw error;
      }
    });
  }

  async listApps(
    input: DeviceTarget & { includeSystem?: boolean },
    context?: MobileCallContext,
  ): Promise<AndroidAppInfo[]> {
    const serial = this.#authorize(input.deviceId, "apps.read", context);
    const args = [
      "pm",
      "list",
      "packages",
      ...(input.includeSystem ? [] : ["-3"]),
    ];
    const output = await this.#runner.shell(serial, args, context);
    return output
      .toString("utf8")
      .split(/\r?\n/)
      .filter((line) => line.startsWith("package:"))
      .map((line) => ({ id: packageName(line.slice(8).trim()) }));
  }

  async appInfo(
    input: AppTarget,
    context?: MobileCallContext,
  ): Promise<AndroidAppInfo> {
    const serial = this.#authorize(input.deviceId, "apps.read", context);
    const id = packageName(input.appId);
    const output = (
      await this.#runner.shell(serial, ["dumpsys", "package", id], context)
    ).toString("utf8");
    if (!output.includes(`Package [${id}]`))
      throw new MobileError(
        "MOBILE_APP_NOT_FOUND",
        "The Android package is not installed.",
      );
    return {
      id,
      version: output.match(/\bversionName=([^\s]+)/)?.[1],
      versionCode: output.match(/\bversionCode=(\d+)/)?.[1],
    };
  }

  async launchApp(input: AppTarget, context?: MobileCallContext) {
    const appId = packageName(input.appId);
    return await this.#write(
      input,
      "apps.launch",
      context,
      async (serial, changed) => {
        const resolution = (
          await this.#runner.shell(
            serial,
            [
              "cmd",
              "package",
              "resolve-activity",
              "--brief",
              "-a",
              "android.intent.action.MAIN",
              "-c",
              "android.intent.category.LAUNCHER",
              "-p",
              appId,
            ],
            context,
          )
        ).toString("utf8");
        const candidates = resolution
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line.includes("/"));
        const component = candidates.length === 1 ? candidates[0] : undefined;
        const match = component?.match(
          /^([A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)*)\/(\.?[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*)$/,
        );
        if (!component || !match || match[1] !== appId) {
          throw new MobileError(
            "MOBILE_APP_LAUNCH_UNAVAILABLE",
            "Android did not resolve a unique launcher component in the requested package.",
          );
        }
        this.#authorize(input.deviceId, "apps.launch", context);
        changed();
        const output = (
          await this.#runner.shell(
            serial,
            ["am", "start", "-W", "-n", component],
            context,
            true,
          )
        ).toString("utf8");
        if (/Error:|Exception:|Status:\s*(?!ok\b)\w+/i.test(output))
          throw new MobileError(
            "MOBILE_APP_LAUNCH_FAILED",
            "Android could not confirm the launch request.",
            { effect: "unknown" },
          );
        return { appId, dispatched: true, effect: "unknown" as const };
      },
    );
  }

  async stopApp(input: AppTarget, context?: MobileCallContext) {
    const appId = packageName(input.appId);
    return await this.#write(
      input,
      "apps.stop",
      context,
      async (serial, changed) => {
        changed();
        await this.#runner.shell(
          serial,
          ["am", "force-stop", appId],
          context,
          true,
        );
        return { appId, dispatched: true, effect: "unknown" as const };
      },
    );
  }

  async installApp(
    input: DeviceTarget & {
      apkPath: string;
      packageId: string;
      replace?: boolean;
    },
    context?: MobileCallContext,
  ): Promise<AndroidAppInfo> {
    assertActive(context);
    packageName(input.packageId);
    context?.authorize?.({
      type: "path",
      value: path.resolve(input.apkPath),
      access: "read",
    });
    const apkPath = await realpath(input.apkPath);
    context?.authorize?.({ type: "path", value: apkPath, access: "read" });
    const file = await stat(apkPath);
    if (!file.isFile() || !apkPath.endsWith(".apk"))
      invalid("APK installation requires a regular .apk file.");
    return await this.#write(
      input,
      "apps.install",
      context,
      async (serial, changed) => {
        changed();
        const output = (
          await this.#runner.run(
            [
              "-s",
              serial,
              "install",
              // PackageInstaller validates this identity before committing the install.
              "--pkg",
              input.packageId,
              ...(input.replace ? ["-r"] : []),
              apkPath,
            ],
            context,
            true,
          )
        ).toString("utf8");
        if (!/^Success\s*$/m.test(output))
          throw new MobileError(
            "MOBILE_INSTALL_FAILED",
            "Android did not confirm APK installation.",
            { effect: "unknown" },
          );
        return await this.appInfo(
          { deviceId: input.deviceId, appId: input.packageId },
          context,
        );
      },
    );
  }

  async uninstallApp(input: AppTarget, context?: MobileCallContext) {
    const appId = packageName(input.appId);
    return await this.#write(
      input,
      "apps.uninstall",
      context,
      async (serial, changed) => {
        changed();
        const output = (
          await this.#runner.run(
            ["-s", serial, "uninstall", appId],
            context,
            true,
          )
        ).toString("utf8");
        if (!/^Success\s*$/m.test(output))
          throw new MobileError(
            "MOBILE_UNINSTALL_FAILED",
            "Android did not confirm package removal.",
            { effect: "unknown" },
          );
        const remaining = (
          await this.#runner.shell(
            serial,
            ["pm", "list", "packages", appId],
            context,
          )
        )
          .toString("utf8")
          .split(/\r?\n/);
        if (remaining.includes(`package:${appId}`))
          throw new MobileError(
            "MOBILE_UNINSTALL_FAILED",
            "The Android package remains installed.",
            { effect: "unknown" },
          );
        return { appId, removed: true };
      },
    );
  }

  async setPermission(
    input: AppTarget & { permission: string; granted: boolean },
    context?: MobileCallContext,
  ) {
    const appId = packageName(input.appId);
    const permission = packageName(input.permission);
    const action = input.granted ? "grant" : "revoke";
    return await this.#write(
      input,
      `apps.permission.${action}`,
      context,
      async (serial, changed) => {
        const user = (
          await this.#runner.shell(serial, ["am", "get-current-user"], context)
        )
          .toString("utf8")
          .trim();
        if (!/^\d+$/.test(user))
          throw new MobileError(
            "MOBILE_PERMISSION_STATE_INVALID",
            "Android did not report the current user.",
          );
        changed();
        await this.#runner.shell(
          serial,
          ["pm", action, "--user", user, appId, permission],
          context,
          true,
        );
        const output = (
          await this.#runner.shell(
            serial,
            ["dumpsys", "package", appId],
            context,
          )
        ).toString("utf8");
        const userHeader = new RegExp(`^    User ${user}:`, "m");
        const offset = output.search(userHeader);
        if (offset < 0)
          throw new MobileError(
            "MOBILE_PERMISSION_STATE_INVALID",
            "Android did not report package permissions for the current user.",
          );
        const block = output.slice(offset).split(/\n    User \d+:/)[0] ?? "";
        const line = block
          .split(/\r?\n/)
          .find((value) => value.trim().startsWith(`${permission}:`));
        const granted = line !== undefined && /\bgranted=true\b/.test(line);
        if (granted !== input.granted)
          throw new MobileError(
            "MOBILE_PERMISSION_CHANGE_FAILED",
            "The Android permission state did not match the requested value.",
            { effect: "unknown" },
          );
        return { appId, permission, granted: input.granted };
      },
    );
  }

  async openDeepLink(
    input: DeviceTarget & { uri: string; appId?: string },
    context?: MobileCallContext,
  ) {
    let uri: URL;
    try {
      uri = new URL(input.uri);
    } catch {
      invalid("A valid absolute deep-link URI is required.");
    }
    if (
      /[\x00-\x1f\x7f]/.test(input.uri) ||
      ["file:", "javascript:", "data:", "intent:", "shell:"].includes(
        uri.protocol,
      ) ||
      uri.username !== "" ||
      uri.password !== ""
    )
      invalid("The deep-link URI scheme is unavailable.");
    const appId =
      input.appId === undefined ? undefined : packageName(input.appId);
    const webLink = uri.protocol === "http:" || uri.protocol === "https:";
    if (!webLink && !appId)
      invalid(
        "A custom-scheme Android deep link requires an explicit target package.",
      );
    const access = `apps.deeplink.${uri.protocol.slice(0, -1)}`;
    return await this.#write(
      input,
      access,
      context,
      async (serial, changed) => {
        if (webLink)
          context?.authorize?.({
            type: "url",
            value: uri.href,
            access: "open",
          });
        if (appId)
          context?.authorize?.({
            type: "resource",
            value: `android-app:${input.deviceId}:${appId}`,
            access,
          });
        changed();
        const output = (
          await this.#runner.shell(
            serial,
            [
              "am",
              "start",
              "-W",
              "-a",
              "android.intent.action.VIEW",
              "-d",
              uri.href,
              ...(appId ? ["-p", appId] : []),
            ],
            context,
            true,
          )
        ).toString("utf8");
        if (/Error:|Exception:/i.test(output))
          throw new MobileError(
            "MOBILE_DEEP_LINK_FAILED",
            "Android could not confirm the deep-link request.",
            { effect: "unknown" },
          );
        return { dispatched: true, effect: "unknown" as const };
      },
    );
  }

  async #allowedPath(
    input: FileTarget,
    access: string,
    context: MobileCallContext | undefined,
    newFile = false,
  ): Promise<string> {
    const serial = this.#authorize(input.deviceId, `files.${access}`, context);
    const requested = absoluteDevicePath(input.path);
    const root = this.#roots
      .filter((candidate) => inside(candidate, requested))
      .sort((a, b) => b.length - a.length)[0];
    if (!root || (requested === root && access !== "list"))
      throw new MobileError(
        "MOBILE_PATH_DENIED",
        "The Android path is outside the configured file scope.",
      );
    context?.authorize?.({
      type: "resource",
      value: `android-file:${input.deviceId}:${requested}`,
      access,
    });
    const canonicalRoot = absoluteDevicePath(
      (await this.#runner.shell(serial, ["realpath", "-e", root], context))
        .toString("utf8")
        .trim(),
    );
    const checked = newFile ? path.posix.dirname(requested) : requested;
    const canonical = absoluteDevicePath(
      (await this.#runner.shell(serial, ["realpath", "-e", checked], context))
        .toString("utf8")
        .trim(),
    );
    if (!inside(canonicalRoot, canonical))
      throw new MobileError(
        "MOBILE_PATH_DENIED",
        "The Android path resolves outside the configured file scope.",
      );
    const target = newFile
      ? path.posix.join(canonical, path.posix.basename(requested))
      : canonical;
    if (target === canonicalRoot && access !== "list")
      throw new MobileError(
        "MOBILE_PATH_DENIED",
        "Operations on an allowed root directory are unavailable.",
      );
    context?.authorize?.({
      type: "resource",
      value: `android-file:${input.deviceId}:${target}`,
      access,
    });
    return target;
  }

  async #fileInfo(
    serial: string,
    target: string,
    context?: MobileCallContext,
  ): Promise<AndroidFileInfo> {
    const output = (
      await this.#runner.shell(
        serial,
        ["stat", "-c", "%F:%s", "--", target],
        context,
      )
    )
      .toString("utf8")
      .trim();
    const match = /^(.*):(\d+)$/.exec(output);
    if (!match)
      throw new MobileError(
        "MOBILE_FILE_METADATA_INVALID",
        "Android returned invalid file metadata.",
      );
    const kind =
      match[1] === "regular file" || match[1] === "regular empty file"
        ? "file"
        : match[1] === "directory"
          ? "directory"
          : match[1] === "symbolic link"
            ? "symlink"
            : "other";
    return {
      path: target,
      name: path.posix.basename(target),
      kind,
      size: Number(match[2]),
    };
  }

  async listFiles(
    input: FileTarget & { limit?: number },
    context?: MobileCallContext,
  ) {
    const limit = input.limit ?? 100;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 256)
      invalid("The file listing limit must be between 1 and 256.");
    const target = await this.#allowedPath(input, "list", context);
    const serial = deviceSerial(input.deviceId);
    if ((await this.#fileInfo(serial, target, context)).kind !== "directory")
      invalid("File listing requires a directory.");
    const output = await this.#runner.shell(
      serial,
      ["find", target, "-mindepth", "1", "-maxdepth", "1", "-print0"],
      context,
    );
    const names = output.toString("utf8").split("\0").filter(Boolean);
    const items: AndroidFileInfo[] = [];
    for (const filename of names.slice(0, limit)) {
      const item = absoluteDevicePath(filename);
      if (path.posix.dirname(item) !== target)
        throw new MobileError(
          "MOBILE_PATH_DENIED",
          "The Android file listing escaped its directory.",
        );
      items.push(await this.#fileInfo(serial, item, context));
    }
    return { items, truncated: names.length > limit };
  }

  async downloadFile(input: FileTarget, context?: MobileCallContext) {
    const target = await this.#allowedPath(input, "read", context);
    const serial = deviceSerial(input.deviceId);
    const info = await this.#fileInfo(serial, target, context);
    if (info.kind !== "file" || info.size > this.#maxTransferBytes)
      invalid("The Android file must be regular and fit the transfer budget.");
    const data = await this.#runner.run(
      [
        "-s",
        serial,
        "exec-out",
        ["cat", target].map(quoteShellArgument).join(" "),
      ],
      context,
    );
    if (
      data.byteLength > this.#maxTransferBytes ||
      data.byteLength !== info.size
    )
      throw new MobileError(
        "MOBILE_FILE_CHANGED",
        "The Android file changed during transfer or exceeded its budget.",
      );
    const remoteHash = (
      await this.#runner.shell(serial, ["sha256sum", "--", target], context)
    )
      .toString("utf8")
      .slice(0, 64);
    if (remoteHash !== digest(data))
      throw new MobileError(
        "MOBILE_FILE_CHANGED",
        "The Android file hash changed during transfer.",
      );
    return {
      data: new Uint8Array(data),
      mimeType: "application/octet-stream",
      sha256: remoteHash,
    };
  }

  async uploadFile(
    input: FileTarget & { data: Uint8Array },
    context?: MobileCallContext,
  ) {
    if (
      !(input.data instanceof Uint8Array) ||
      input.data.byteLength > this.#maxTransferBytes
    )
      invalid("Upload bytes must fit the configured file transfer budget.");
    const bytes = new Uint8Array(input.data);
    return await this.#write(
      input,
      "files.write",
      context,
      async (serial, changed) => {
        const target = await this.#allowedPath(input, "write", context, true);
        // The final rename replaces a file entry atomically and never follows a destination symlink.
        const validateTarget =
          'if [ -L "$1" ] || [ -d "$1" ]; then exit 73; fi';
        await this.#runner.shell(
          serial,
          ["sh", "-c", validateTarget, "nexum-mobile", target],
          context,
        );
        const localDirectory = await mkdtemp(
          path.join(tmpdir(), "nexum-mobile-upload-"),
        );
        const localFile = path.join(localDirectory, "payload");
        const temporary = path.posix.join(
          path.posix.dirname(target),
          `.nexum-upload-${randomUUID()}`,
        );
        let dispatched = false;
        let primaryError: unknown;
        try {
          await writeFile(localFile, bytes, { mode: 0o600 });
          changed();
          dispatched = true;
          await this.#runner.run(
            ["-s", serial, "push", localFile, temporary],
            context,
            true,
          );
          const remoteHash = (
            await this.#runner.shell(
              serial,
              ["sha256sum", "--", temporary],
              context,
            )
          )
            .toString("utf8")
            .slice(0, 64);
          if (remoteHash !== digest(bytes))
            throw new MobileError(
              "MOBILE_FILE_CHANGED",
              "The uploaded Android bytes did not match their hash.",
              { effect: "unknown" },
            );
          await this.#runner.shell(
            serial,
            ["mv", "-fT", "--", temporary, target],
            context,
            true,
          );
          const finalHash = (
            await this.#runner.shell(
              serial,
              ["sha256sum", "--", target],
              context,
            )
          )
            .toString("utf8")
            .slice(0, 64);
          if (finalHash !== remoteHash)
            throw new MobileError(
              "MOBILE_FILE_CHANGED",
              "The uploaded Android file changed before verification.",
              { effect: "unknown" },
            );
          return { path: target, size: bytes.byteLength, sha256: finalHash };
        } catch (error) {
          primaryError = error;
          throw error;
        } finally {
          await rm(localDirectory, { force: true, recursive: true });
          if (dispatched) {
            const cleanup = {
              deadline: Date.now() + 5000,
              authorize: context?.authorize,
            };
            try {
              await this.#runner.shell(
                serial,
                ["rm", "-f", "--", temporary],
                cleanup,
                true,
              );
            } catch (error) {
              throw new MobileError(
                "MOBILE_FILE_CLEANUP_FAILED",
                "The Android upload temporary file could not be confirmed removed.",
                { effect: "unknown", cause: primaryError ?? error },
              );
            }
          }
        }
      },
    );
  }

  async deleteFile(input: FileTarget, context?: MobileCallContext) {
    return await this.#write(
      input,
      "files.delete",
      context,
      async (serial, changed) => {
        const target = await this.#allowedPath(input, "delete", context);
        if ((await this.#fileInfo(serial, target, context)).kind !== "file")
          invalid("Only regular Android files can be deleted.");
        changed();
        await this.#runner.shell(serial, ["rm", "--", target], context, true);
        await this.#runner.shell(
          serial,
          [
            "sh",
            "-c",
            'test ! -e "$1" && test ! -L "$1"',
            "nexum-mobile",
            target,
          ],
          context,
        );
        return { deleted: true };
      },
    );
  }
}
