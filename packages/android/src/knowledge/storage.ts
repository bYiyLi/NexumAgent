import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import path from "node:path";
import { assertActive, MobileError } from "../core/errors.js";
import type { MobileCallContext } from "../core/types.js";

export function requireIdentifier(value: string, label = "identifier"): string {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/.test(value) ||
    value === "." ||
    value === ".."
  ) {
    throw new MobileError(
      "MOBILE_INVALID_ARGUMENT",
      `The ${label} is invalid.`,
    );
  }
  return value;
}

export function absolutePath(value: string): string {
  if (
    typeof value !== "string" ||
    !path.isAbsolute(value) ||
    value.includes("\0")
  ) {
    throw new MobileError(
      "MOBILE_INVALID_ARGUMENT",
      "An explicit absolute path is required.",
    );
  }
  return path.normalize(value);
}

export async function canonicalDirectory(value: string): Promise<string> {
  const selected = absolutePath(value);
  if ((await realpath(selected)) !== selected)
    throw new MobileError(
      "MOBILE_UNSAFE_PATH",
      "The selected directory must use its canonical path.",
    );
  return selected;
}

export async function readBoundedText(
  file: string,
  maximum: number,
  context?: MobileCallContext,
): Promise<string> {
  assertActive(context);
  context?.authorize?.({ type: "path", value: file, access: "read" });
  if ((await realpath(file)) !== file)
    throw new MobileError(
      "MOBILE_UNSAFE_PATH",
      "A knowledge file cannot use redirected paths.",
    );
  const handle = await open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile())
      throw new MobileError(
        "MOBILE_UNSAFE_PATH",
        "A knowledge file must be a regular file.",
      );
    if (stat.size > maximum)
      throw new MobileError(
        "MOBILE_OUTPUT_LIMIT",
        "The knowledge file exceeds its size limit.",
      );
    const bytes = Buffer.alloc(maximum + 1);
    let length = 0;
    while (length < bytes.length) {
      assertActive(context);
      const read = await handle.read(
        bytes,
        length,
        bytes.length - length,
        null,
      );
      if (!read.bytesRead) break;
      length += read.bytesRead;
    }
    if (length > maximum)
      throw new MobileError(
        "MOBILE_OUTPUT_LIMIT",
        "The knowledge file exceeds its size limit.",
      );
    return new TextDecoder("utf-8", { fatal: true }).decode(
      bytes.subarray(0, length),
    );
  } finally {
    await handle.close();
  }
}

export function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new MobileError(
      "MOBILE_INVALID_KNOWLEDGE",
      "The knowledge file is not valid JSON.",
    );
  }
}

export function plainObject(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}
