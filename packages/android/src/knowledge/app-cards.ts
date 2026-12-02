import { createHash } from "node:crypto";
import path from "node:path";
import { MobileError, assertActive } from "../core/errors.js";
import type { MobileCallContext, MobileSession } from "../core/types.js";
import {
  absolutePath,
  canonicalDirectory,
  isMissing,
  readBoundedText,
  requireIdentifier,
} from "./storage.js";

export interface AppCard {
  appId: string;
  source: "local" | "bundled";
  content: string;
  revision: string;
  untrusted: true;
}

/** Reads only the current foreground App's exact card filename. */
export class LocalAppCards {
  readonly #local?: string;
  readonly #bundled?: string;
  constructor(input: { bundledDirectory?: string; localDirectory?: string }) {
    if (!input.bundledDirectory && !input.localDirectory)
      throw new MobileError(
        "MOBILE_INVALID_ARGUMENT",
        "Configure at least one App Card directory.",
      );
    this.#bundled =
      input.bundledDirectory === undefined
        ? undefined
        : absolutePath(input.bundledDirectory);
    this.#local =
      input.localDirectory === undefined
        ? undefined
        : absolutePath(input.localDirectory);
  }

  async load(
    session: MobileSession,
    context?: MobileCallContext,
  ): Promise<AppCard | null> {
    assertActive(context);
    const observation = await session.observe(context);
    const appId = observation.foregroundApp?.id;
    if (!appId)
      throw new MobileError(
        "MOBILE_APP_UNAVAILABLE",
        "The current foreground App is unavailable.",
      );
    requireIdentifier(appId, "App ID");
    const locations: Array<{ directory: string; source: AppCard["source"] }> =
      [];
    if (this.#local)
      locations.push({ directory: this.#local, source: "local" });
    if (this.#bundled)
      locations.push({ directory: this.#bundled, source: "bundled" });
    for (const location of locations) {
      const file = path.join(location.directory, `${appId}.md`);
      try {
        context?.authorize?.({ type: "path", value: file, access: "read" });
        await canonicalDirectory(location.directory);
        const content = await readBoundedText(file, 64 * 1024, context);
        return {
          appId,
          source: location.source,
          content,
          revision: `sha256:${createHash("sha256").update(content).digest("hex")}`,
          untrusted: true,
        };
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
    }
    return null;
  }
}
