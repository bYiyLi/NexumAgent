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
export interface AndroidDiagnosticCheck {
  id: string;
  status: "pass" | "warning" | "fail";
  code?: string;
}
export interface AndroidHealth {
  status: "healthy" | "degraded" | "blocked";
  observedAt: number;
  transportState: "online" | "offline" | "unauthorized" | "unknown";
  checks: AndroidDiagnosticCheck[];
}
export interface AndroidPermissionState {
  appId: string;
  permission: string;
  userId: number;
  granted: boolean;
}
export interface AndroidDeepLinkMatch {
  uri: string;
  appId: string;
  activity: string;
  component: string;
}
export interface AndroidDeepLinkInspection {
  appId: string;
  source: "android-package-manager";
  schemes: string[];
  hosts: string[];
  filters: AndroidDeepLinkFilter[];
  coverage: { complete: boolean; warnings: string[] };
}
export interface AndroidDeepLinkFilter {
  component: string;
  actions: string[];
  categories: string[];
  schemes: string[];
  authorities: Array<{ host: string; port: number | null }>;
  paths: Array<{
    type: "literal" | "prefix" | "simple_glob" | "advanced_glob" | "suffix";
    value: string;
  }>;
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

function parsedDeepLink(input: { uri: string; appId?: string }) {
  let uri: URL;
  try {
    uri = new URL(input.uri);
  } catch {
    invalid("A valid absolute deep-link URI is required.");
  }
  const sensitiveKeys =
    /^(?:password|passwd|token|access_token|refresh_token|api_key|apikey|secret|client_secret|authorization|authorization_code|otp)$/i;
  if (
    /[\x00-\x1f\x7f]/.test(input.uri) ||
    ["file:", "javascript:", "data:", "intent:", "shell:"].includes(
      uri.protocol,
    ) ||
    uri.username !== "" ||
    uri.password !== "" ||
    [
      ...uri.searchParams.keys(),
      ...new URLSearchParams(uri.hash.slice(1)).keys(),
    ].some((key) => sensitiveKeys.test(key))
  ) {
    invalid(
      "The deep-link URI contains an unavailable scheme or credential field.",
    );
  }
  const appId =
    input.appId === undefined ? undefined : packageName(input.appId);
  const webLink = uri.protocol === "http:" || uri.protocol === "https:";
  if (!webLink && !appId)
    invalid(
      "A custom-scheme Android deep link requires an explicit target package.",
    );
  return { uri, appId, webLink };
}

function parsedComponent(
  value: string,
): { appId: string; activity: string; component: string } | undefined {
  const match = value.match(
    /^([A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)*)\/(\.?[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*)$/,
  );
  if (!match) return undefined;
  return { appId: match[1]!, activity: match[2]!, component: value };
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

  async health(
    input: DeviceTarget,
    context?: MobileCallContext,
  ): Promise<AndroidHealth> {
    const serial = this.#authorize(input.deviceId, "devices.health", context);
    try {
      const value = (
        await this.#runner.run(["-s", serial, "get-state"], context)
      )
        .toString("utf8")
        .trim();
      assertActive(context);
      const transportState =
        value === "device"
          ? "online"
          : value === "offline"
            ? "offline"
            : value === "unauthorized"
              ? "unauthorized"
              : "unknown";
      return {
        status: transportState === "online" ? "healthy" : "blocked",
        observedAt: Date.now(),
        transportState,
        checks: [
          {
            id: "adb.transport",
            status: transportState === "online" ? "pass" : "fail",
          },
        ],
      };
    } catch (error) {
      if (
        !(error instanceof MobileError) ||
        ![
          "MOBILE_ADB_FAILED",
          "MOBILE_ADB_UNAVAILABLE",
          "MOBILE_OUTPUT_LIMIT",
        ].includes(error.code)
      )
        throw error;
      return {
        status: "blocked",
        observedAt: Date.now(),
        transportState: "unknown",
        checks: [{ id: "adb.transport", status: "fail", code: error.code }],
      };
    }
  }

  async diagnose(
    input: DeviceTarget,
    context?: MobileCallContext,
  ): Promise<AndroidHealth> {
    this.#authorize(input.deviceId, "devices.diagnose", context);
    const result = await this.health(input, context);
    result.checks.push({
      id: "node.runtime",
      status: process.version === "v24.22.1" ? "pass" : "warning",
    });
    if (result.transportState !== "online") return result;
    const serial = deviceSerial(input.deviceId);
    const api = (
      await this.#runner.shell(
        serial,
        ["getprop", "ro.build.version.sdk"],
        context,
      )
    )
      .toString("utf8")
      .trim();
    result.checks.push({
      id: "android.api",
      status: /^\d+$/.test(api) && Number(api) >= 30 ? "pass" : "warning",
    });
    const companion = (
      await this.#runner.shell(
        serial,
        ["pm", "path", "com.nexum.mobile.companion"],
        context,
      )
    )
      .toString("utf8")
      .trim();
    result.checks.push({
      id: "companion.installed",
      status: companion.startsWith("package:/") ? "pass" : "warning",
    });
    if (result.checks.some((check) => check.status === "warning"))
      result.status = "degraded";
    result.observedAt = Date.now();
    assertActive(context);
    return result;
  }

  async time(input: DeviceTarget, context?: MobileCallContext) {
    const serial = this.#authorize(input.deviceId, "screen.time", context);
    const raw = (await this.#runner.shell(serial, ["date", "+%s"], context))
      .toString("utf8")
      .trim();
    const epochMs = Number(raw) * 1000;
    assertActive(context);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(epochMs))
      throw new MobileError(
        "MOBILE_TIME_UNAVAILABLE",
        "Android did not return a valid device clock.",
      );
    return { epochMs, resolutionMs: 1000, source: "android-adb" as const };
  }

  async timezone(input: DeviceTarget, context?: MobileCallContext) {
    const serial = this.#authorize(input.deviceId, "screen.timezone", context);
    const id = (
      await this.#runner.shell(
        serial,
        ["getprop", "persist.sys.timezone"],
        context,
      )
    )
      .toString("utf8")
      .trim();
    assertActive(context);
    try {
      if (!id || id.length > 128 || /[\x00-\x1f\x7f]/.test(id))
        throw new Error();
      new Intl.DateTimeFormat("en", { timeZone: id }).format(0);
    } catch {
      throw new MobileError(
        "MOBILE_TIMEZONE_UNAVAILABLE",
        "Android did not return a recognized timezone identifier.",
      );
    }
    return { id, source: "android-adb" as const };
  }

  async #currentUser(
    serial: string,
    context?: MobileCallContext,
  ): Promise<string> {
    const user = (
      await this.#runner.shell(serial, ["am", "get-current-user"], context)
    )
      .toString("utf8")
      .trim();
    if (!/^\d+$/.test(user) || !Number.isSafeInteger(Number(user)))
      throw new MobileError(
        "MOBILE_PERMISSION_STATE_INVALID",
        "Android did not report the current user.",
      );
    return user;
  }

  async #permissionState(
    serial: string,
    appId: string,
    permission: string,
    user: string,
    context?: MobileCallContext,
  ): Promise<AndroidPermissionState> {
    const output = (
      await this.#runner.shell(serial, ["dumpsys", "package", appId], context)
    ).toString("utf8");
    const offset = output.search(new RegExp(`^    User ${user}:`, "m"));
    if (offset < 0)
      throw new MobileError(
        "MOBILE_PERMISSION_STATE_INVALID",
        "Android did not report package permissions for the current user.",
      );
    const block = output.slice(offset).split(/\n    User \d+:/)[0] ?? "";
    const line = block
      .split(/\r?\n/)
      .find((value) => value.trim().startsWith(`${permission}:`));
    const granted = line?.match(/\bgranted=(true|false)\b/)?.[1];
    if (granted === undefined)
      throw new MobileError(
        "MOBILE_PERMISSION_STATE_INVALID",
        "Android did not report the requested runtime permission state.",
      );
    assertActive(context);
    return {
      appId,
      permission,
      userId: Number(user),
      granted: granted === "true",
    };
  }

  async permissionState(
    input: AppTarget & { permission: string },
    context?: MobileCallContext,
  ): Promise<AndroidPermissionState> {
    const serial = this.#authorize(
      input.deviceId,
      "apps.permission.read",
      context,
    );
    const appId = packageName(input.appId);
    const permission = packageName(input.permission);
    return await this.#permissionState(
      serial,
      appId,
      permission,
      await this.#currentUser(serial, context),
      context,
    );
  }

  async resolveDeepLink(
    input: DeviceTarget & { uri: string; appId?: string },
    context?: MobileCallContext,
  ): Promise<AndroidDeepLinkMatch[]> {
    const { uri, appId, webLink } = parsedDeepLink(input);
    const access = `apps.deeplink.resolve.${uri.protocol.slice(0, -1)}`;
    const serial = this.#authorize(input.deviceId, access, context);
    if (webLink)
      context?.authorize?.({ type: "url", value: uri.href, access: "read" });
    if (appId)
      context?.authorize?.({
        type: "resource",
        value: `android-app:${input.deviceId}:${appId}`,
        access,
      });
    const output = (
      await this.#runner.shell(
        serial,
        [
          "cmd",
          "package",
          "query-activities",
          "--brief",
          "-a",
          "android.intent.action.VIEW",
          "-c",
          "android.intent.category.DEFAULT",
          "-d",
          uri.href,
          ...(appId ? ["-p", appId] : []),
        ],
        context,
      )
    ).toString("utf8");
    assertActive(context);
    if (/^No activities found\.?\s*$/i.test(output.trim())) return [];
    const lines = output
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.includes("/"));
    if (!lines.length)
      throw new MobileError(
        "MOBILE_DEEP_LINK_RESOLUTION_UNKNOWN",
        "Android returned an unrecognized activity resolver response.",
      );
    const matches = new Map<string, AndroidDeepLinkMatch>();
    for (const line of lines) {
      const component = parsedComponent(line);
      if (!component || (appId !== undefined && component.appId !== appId))
        throw new MobileError(
          "MOBILE_DEEP_LINK_RESOLUTION_UNKNOWN",
          "Android returned an invalid or unexpected deep-link component.",
        );
      matches.set(component.component, { uri: uri.href, ...component });
    }
    return [...matches.values()];
  }

  async inspectDeepLinks(
    input: AppTarget,
    context?: MobileCallContext,
  ): Promise<AndroidDeepLinkInspection> {
    const serial = this.#authorize(
      input.deviceId,
      "apps.deeplink.inspect",
      context,
    );
    const appId = packageName(input.appId);
    const output = (
      await this.#runner.shell(serial, ["dumpsys", "package", appId], context)
    ).toString("utf8");
    assertActive(context);
    if (!output.includes(`Package [${appId}]`))
      throw new MobileError(
        "MOBILE_APP_NOT_FOUND",
        "The Android package is not installed.",
      );
    const section = output.match(
      /^Activity Resolver Table:\r?\n([\s\S]*?)(?=^[A-Z][^\r\n]*:\r?$|(?![\s\S]))/m,
    )?.[1];
    const filters: AndroidDeepLinkFilter[] = [];
    let current: AndroidDeepLinkFilter | undefined;
    for (const line of section?.split(/\r?\n/) ?? []) {
      const header = line.match(
        /^\s+[a-f0-9]+\s+(\S+\/\S+)\s+filter\s+\S+\s*$/i,
      );
      if (header) {
        const component = parsedComponent(header[1]!);
        current =
          component?.appId === appId
            ? {
                component: component.component,
                actions: [],
                categories: [],
                schemes: [],
                authorities: [],
                paths: [],
              }
            : undefined;
        if (current) filters.push(current);
        continue;
      }
      if (!current) continue;
      const declaration = line.trim();
      const action = declaration.match(
        /^Action: "([A-Za-z][A-Za-z0-9_.]{0,255})"$/,
      )?.[1];
      const category = declaration.match(
        /^Category: "([A-Za-z][A-Za-z0-9_.]{0,255})"$/,
      )?.[1];
      const scheme = declaration.match(
        /^Scheme: "([A-Za-z][A-Za-z0-9+.-]*)"$/,
      )?.[1];
      const authority = declaration.match(/^Authority: "([^"\s/]+)": (-?\d+)$/);
      const pathRule = declaration.match(
        /^Path: "PatternMatcher\{([A-Z_]+): ([^\r\n]*)\}"$/,
      );
      if (action) current.actions.push(action);
      if (category) current.categories.push(category);
      if (scheme) current.schemes.push(scheme);
      if (
        authority &&
        Number(authority[2]) >= -1 &&
        Number(authority[2]) <= 65535
      )
        current.authorities.push({
          host: authority[1]!,
          port: authority[2] === "-1" ? null : Number(authority[2]),
        });
      const pathTypes = {
        LITERAL: "literal",
        PREFIX: "prefix",
        GLOB: "simple_glob",
        ADVANCED_GLOB: "advanced_glob",
        SUFFIX: "suffix",
      } as const;
      if (pathRule && pathRule[1]! in pathTypes && pathRule[2]!.length <= 4096)
        current.paths.push({
          type: pathTypes[pathRule[1] as keyof typeof pathTypes],
          value: pathRule[2]!,
        });
    }
    const deepLinks = filters.filter((filter) =>
      filter.actions.includes("android.intent.action.VIEW"),
    );
    return {
      appId,
      source: "android-package-manager",
      schemes: [
        ...new Set(deepLinks.flatMap((filter) => filter.schemes)),
      ].sort(),
      hosts: [
        ...new Set(
          deepLinks.flatMap((filter) =>
            filter.authorities.map((authority) => authority.host),
          ),
        ),
      ].sort(),
      filters: deepLinks,
      coverage: {
        complete: false,
        warnings: [
          section === undefined
            ? "Android did not expose a recognized activity resolver section; deep-link declarations are unknown."
            : "This package-manager dump exposes partial scheme and host facts; complete intent-filter and path coverage is unverified.",
        ],
      },
    };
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
        const user = await this.#currentUser(serial, context);
        changed();
        await this.#runner.shell(
          serial,
          ["pm", action, "--user", user, appId, permission],
          context,
          true,
        );
        const { granted } = await this.#permissionState(
          serial,
          appId,
          permission,
          user,
          context,
        );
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
    const { uri, appId, webLink } = parsedDeepLink(input);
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
