import { spawn } from "node:child_process";
import { assertActive, callSignal, MobileError } from "../../core/errors.js";
import type { MobileCallContext } from "../../core/types.js";

export interface AdbOptions {
  adbPath: string;
  maxOutputBytes?: number;
  commandTimeoutMs?: number;
}

export function deviceId(serial: string): string {
  return `adb:${Buffer.from(serial).toString("base64url")}`;
}

export function deviceSerial(id: string): string {
  const encoded = id.startsWith("adb:") ? id.slice(4) : "";
  const serial = Buffer.from(encoded, "base64url").toString();
  if (!serial || /[\s\x00-\x1f\x7f]/.test(serial) || deviceId(serial) !== id) {
    throw new MobileError(
      "MOBILE_DEVICE_NOT_FOUND",
      "The Android device identifier is invalid.",
    );
  }
  return serial;
}

export function quoteShellArgument(value: string): string {
  if (value.includes("\0"))
    throw new MobileError(
      "MOBILE_INVALID_ARGUMENT",
      "An Android argument contains a null byte.",
    );
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

export class AdbCommandRunner {
  readonly adbPath: string;
  readonly maxOutputBytes: number;
  readonly commandTimeoutMs: number;

  constructor(options: AdbOptions) {
    if (!options.adbPath || options.adbPath.includes("\0"))
      throw new MobileError(
        "MOBILE_INVALID_ARGUMENT",
        "A fixed ADB executable path is required.",
      );
    this.adbPath = options.adbPath;
    this.maxOutputBytes = options.maxOutputBytes ?? 32 * 1024 * 1024;
    this.commandTimeoutMs = options.commandTimeoutMs ?? 20_000;
    if (
      !Number.isSafeInteger(this.maxOutputBytes) ||
      this.maxOutputBytes < 1 ||
      !Number.isSafeInteger(this.commandTimeoutMs) ||
      this.commandTimeoutMs < 1
    ) {
      throw new MobileError(
        "MOBILE_INVALID_ARGUMENT",
        "ADB limits must be positive integers.",
      );
    }
  }

  async run(
    args: readonly string[],
    context?: MobileCallContext,
    sideEffect = false,
  ): Promise<Buffer> {
    assertActive(context);
    context?.authorize?.({
      type: "path",
      value: this.adbPath,
      access: "execute",
    });
    const signal = callSignal(context, this.commandTimeoutMs);
    return await new Promise<Buffer>((resolve, reject) => {
      let spawned = false;
      let failure: MobileError | undefined;
      let totalBytes = 0;
      const output: Buffer[] = [];
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const child = spawn(this.adbPath, [...args], {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        shell: false,
      });
      const effect = () => (sideEffect && spawned ? "unknown" : "no_effect");
      const stop = (error: MobileError) => {
        failure ??= error;
        child.kill("SIGTERM");
        killTimer ??= setTimeout(() => child.kill("SIGKILL"), 1000);
        killTimer.unref();
      };
      const abort = () =>
        stop(
          new MobileError(
            "MOBILE_CANCELLED",
            "The ADB call was cancelled or timed out.",
            { effect: effect() },
          ),
        );
      const accept = (chunk: Buffer, keep: boolean) => {
        totalBytes += chunk.byteLength;
        if (totalBytes > this.maxOutputBytes)
          stop(
            new MobileError(
              "MOBILE_OUTPUT_LIMIT",
              "The ADB response exceeded its output budget.",
              { effect: effect() },
            ),
          );
        else if (keep) output.push(chunk);
      };
      signal.addEventListener("abort", abort, { once: true });
      child.once("spawn", () => {
        spawned = true;
        if (signal.aborted) abort();
      });
      child.stdout.on("data", (chunk: Buffer) => accept(chunk, true));
      child.stderr.on("data", (chunk: Buffer) => accept(chunk, false));
      child.once("error", () => {
        failure ??= new MobileError(
          "MOBILE_ADB_UNAVAILABLE",
          "The configured ADB executable could not run.",
          { effect: effect() },
        );
      });
      child.once("close", (code) => {
        signal.removeEventListener("abort", abort);
        if (killTimer) clearTimeout(killTimer);
        if (failure) reject(failure);
        else if (code !== 0)
          reject(
            new MobileError(
              "MOBILE_ADB_FAILED",
              "The ADB command failed. Recheck device connectivity and permissions.",
              { effect: effect() },
            ),
          );
        else resolve(Buffer.concat(output));
      });
      if (signal.aborted) abort();
    });
  }

  async shell(
    serial: string,
    args: readonly string[],
    context?: MobileCallContext,
    sideEffect = false,
  ): Promise<Buffer> {
    // adb joins remote arguments before Android's shell parses them.
    return await this.run(
      ["-s", serial, "shell", args.map(quoteShellArgument).join(" ")],
      context,
      sideEffect,
    );
  }
}
