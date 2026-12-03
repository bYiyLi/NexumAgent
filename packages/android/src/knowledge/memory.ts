import { randomUUID } from "node:crypto";
import { mkdir, opendir, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { assertActive, MobileError } from "../core/errors.js";
import { withDeviceLock } from "../core/locks.js";
import type { MobileCallContext } from "../core/types.js";
import {
  absolutePath,
  canonicalDirectory,
  isMissing,
  plainObject,
  readBoundedText,
  requireIdentifier,
  safeJson,
} from "./storage.js";

export interface MemoryEntry {
  appId: string;
  key: string;
  summary: string;
  verified: true;
  sensitivity: "non-sensitive";
  savedAt: number;
}
export interface MemoryInput {
  appId: string;
  key: string;
  summary: string;
  verified: true;
  sensitivity: "non-sensitive";
}

/** Caller classification is required, with additional rejection of recognizable secret formats. */
export function assertNonSensitiveSummary(value: string): void {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > 4096 ||
    Buffer.byteLength(value, "utf8") > 4096 ||
    /(?:password|passwd|api[ _-]?key|access[ _-]?token|refresh[ _-]?token|secret|otp|密码|口令|验证码)\s*[:=：]|\bBearer\s+\S+|-----BEGIN [A-Z ]*PRIVATE KEY-----/i.test(
      value,
    )
  ) {
    throw new MobileError(
      "MOBILE_SENSITIVE_MEMORY",
      "Memory requires a bounded non-sensitive operation summary.",
    );
  }
}

function validateMemory(value: unknown): MemoryEntry {
  if (
    !plainObject(value) ||
    Object.keys(value).some(
      (key) =>
        ![
          "appId",
          "key",
          "summary",
          "verified",
          "sensitivity",
          "savedAt",
        ].includes(key),
    ) ||
    value.verified !== true ||
    value.sensitivity !== "non-sensitive" ||
    !Number.isSafeInteger(value.savedAt) ||
    Number(value.savedAt) < 0
  ) {
    throw new MobileError(
      "MOBILE_INVALID_KNOWLEDGE",
      "The Memory record is invalid.",
    );
  }
  requireIdentifier(value.appId as string, "App ID");
  requireIdentifier(value.key as string, "Memory key");
  assertNonSensitiveSummary(value.summary as string);
  return value as unknown as MemoryEntry;
}

/** Explicit App-scoped summaries, bounded to 256 records per App. */
export class MobileMemory {
  readonly #directory: string;
  constructor(input: { directory: string }) {
    this.#directory = absolutePath(input.directory);
  }

  async save(
    input: MemoryInput,
    context?: MobileCallContext,
  ): Promise<MemoryEntry> {
    assertActive(context);
    const entry = validateMemory({ ...input, savedAt: Date.now() });
    const directory = await this.#appDirectory(entry.appId, context, true);
    return await withDeviceLock(
      `mobile-memory:${directory}`,
      context,
      async () => {
        const file = path.join(directory, `${entry.key}.json`);
        context?.authorize?.({ type: "path", value: file, access: "write" });
        const names = await this.#entries(directory, context);
        if (!names.includes(`${entry.key}.json`) && names.length >= 256) {
          throw new MobileError(
            "MOBILE_OUTPUT_LIMIT",
            "The App Memory reached its 256-record limit.",
          );
        }
        const temporary = path.join(
          directory,
          `.nexum-memory-${randomUUID()}.tmp`,
        );
        context?.authorize?.({
          type: "path",
          value: temporary,
          access: "write",
        });
        try {
          await writeFile(temporary, JSON.stringify(entry), {
            flag: "wx",
            mode: 0o600,
            signal: context?.signal,
          });
          assertActive(context);
          await canonicalDirectory(directory);
          await rename(temporary, file);
          return { ...entry };
        } finally {
          await unlink(temporary).catch((error) => {
            if (!isMissing(error)) throw error;
          });
        }
      },
    );
  }

  async list(
    input: { appId: string },
    context?: MobileCallContext,
  ): Promise<MemoryEntry[]> {
    let directory: string;
    try {
      directory = await this.#appDirectory(input.appId, context, false);
    } catch (error) {
      if (isMissing(error)) return [];
      throw error;
    }
    return await withDeviceLock(
      `mobile-memory:${directory}`,
      context,
      async () => {
        const records: MemoryEntry[] = [];
        for (const name of await this.#entries(directory, context)) {
          const entry = validateMemory(
            safeJson(
              await readBoundedText(path.join(directory, name), 8192, context),
            ),
          );
          if (entry.appId !== input.appId || `${entry.key}.json` !== name)
            throw new MobileError(
              "MOBILE_INVALID_KNOWLEDGE",
              "The Memory record identity does not match its file.",
            );
          records.push(entry);
        }
        return records.sort((left, right) => left.key.localeCompare(right.key));
      },
    );
  }

  async remove(
    input: { appId: string; key: string },
    context?: MobileCallContext,
  ): Promise<{ removed: boolean }> {
    assertActive(context);
    requireIdentifier(input.key, "Memory key");
    let directory: string;
    try {
      directory = await this.#appDirectory(input.appId, context, false);
    } catch (error) {
      if (isMissing(error)) return { removed: false };
      throw error;
    }
    return await withDeviceLock(
      `mobile-memory:${directory}`,
      context,
      async () => {
        const file = path.join(directory, `${input.key}.json`);
        context?.authorize?.({ type: "path", value: file, access: "delete" });
        try {
          const entry = validateMemory(
            safeJson(await readBoundedText(file, 8192, context)),
          );
          if (entry.appId !== input.appId || entry.key !== input.key)
            throw new MobileError(
              "MOBILE_INVALID_KNOWLEDGE",
              "The Memory record identity does not match its file.",
            );
          assertActive(context);
          await unlink(file);
          return { removed: true };
        } catch (error) {
          if (isMissing(error)) return { removed: false };
          throw error;
        }
      },
    );
  }

  async #entries(
    directory: string,
    context?: MobileCallContext,
  ): Promise<string[]> {
    context?.authorize?.({ type: "path", value: directory, access: "read" });
    const records: string[] = [];
    const handle = await opendir(directory);
    let examined = 0;
    for await (const item of handle) {
      assertActive(context);
      if (++examined > 512)
        throw new MobileError(
          "MOBILE_OUTPUT_LIMIT",
          "The App Memory directory exceeds its entry limit.",
        );
      if (!item.name.endsWith(".json")) continue;
      if (!item.isFile())
        throw new MobileError(
          "MOBILE_UNSAFE_PATH",
          "Memory entries must be regular files.",
        );
      if (records.length >= 256)
        throw new MobileError(
          "MOBILE_OUTPUT_LIMIT",
          "The App Memory exceeds its 256-record limit.",
        );
      records.push(item.name);
    }
    return records;
  }

  async #appDirectory(
    appId: string,
    context: MobileCallContext | undefined,
    create: boolean,
  ): Promise<string> {
    assertActive(context);
    requireIdentifier(appId, "App ID");
    const directory = path.join(this.#directory, appId);
    context?.authorize?.({
      type: "path",
      value: directory,
      access: create ? "write" : "read",
    });
    try {
      await canonicalDirectory(this.#directory);
    } catch (error) {
      if (!create || !isMissing(error)) throw error;
      context?.authorize?.({
        type: "path",
        value: this.#directory,
        access: "write",
      });
      await canonicalDirectory(path.dirname(this.#directory));
      await mkdir(this.#directory, { mode: 0o700 }).catch((error) => {
        if (!(
          error instanceof Error &&
          "code" in error &&
          error.code === "EEXIST"
        ))
          throw error;
      });
      await canonicalDirectory(this.#directory);
    }
    if (create) {
      await mkdir(directory, { mode: 0o700 }).catch((error) => {
        if (!(
          error instanceof Error &&
          "code" in error &&
          error.code === "EEXIST"
        ))
          throw error;
      });
    }
    return await canonicalDirectory(directory);
  }
}
