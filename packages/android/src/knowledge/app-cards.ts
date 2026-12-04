import { createHash } from "node:crypto";
import path from "node:path";
import { MobileError, assertActive } from "../core/errors.js";
import type { MobileCallContext, MobileSession } from "../core/types.js";
import { bundledAppCards } from "./bundled-cards.js";
import { appCardUrl, readRemoteAppCard } from "./remote-cards.js";
import {
  absolutePath,
  canonicalDirectory,
  isMissing,
  plainObject,
  readBoundedText,
  requireIdentifier,
} from "./storage.js";

export interface AppCard {
  appId: string;
  source: "local" | "bundled" | "remote";
  content: string;
  revision: string;
  untrusted: true;
  sourceUrl?: string;
  warnings?: string[];
}

export interface AppCardProviderOptions {
  /** Explicit App ID -> exact URL mapping. No remote request occurs by default. */
  remoteCards?: Readonly<Record<string, string>>;
  includeBundled?: boolean;
}

type CardLocation = { directory: string; source: "local" | "bundled" };

function card(
  appId: string,
  source: AppCard["source"],
  content: string,
): AppCard {
  return {
    appId,
    source,
    content,
    revision: `sha256:${createHash("sha256").update(content).digest("hex")}`,
    untrusted: true,
  };
}

async function loadCurrentApp(
  session: MobileSession,
  read: (appId: string) => Promise<AppCard | null>,
  context?: MobileCallContext,
): Promise<AppCard | null> {
  assertActive(context);
  const appId = (await session.observe(context)).foregroundApp?.id;
  if (!appId)
    throw new MobileError(
      "MOBILE_APP_UNAVAILABLE",
      "The current foreground App is unavailable.",
    );
  requireIdentifier(appId, "App ID");
  const result = await read(appId);
  assertActive(context);
  if (result && (await session.observe(context)).foregroundApp?.id !== appId)
    throw new MobileError(
      "MOBILE_APP_UNAVAILABLE",
      "The foreground App changed while loading its App Card.",
    );
  assertActive(context);
  return result;
}

async function readLocations(
  appId: string,
  locations: CardLocation[],
  context?: MobileCallContext,
): Promise<AppCard | null> {
  for (const location of locations) {
    const file = path.join(location.directory, `${appId}.md`);
    try {
      context?.authorize?.({ type: "path", value: file, access: "read" });
      await canonicalDirectory(location.directory);
      const content = await readBoundedText(file, 64 * 1024, context);
      return card(appId, location.source, content);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }
  return null;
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
    const locations: CardLocation[] = [];
    if (this.#local)
      locations.push({ directory: this.#local, source: "local" });
    if (this.#bundled)
      locations.push({ directory: this.#bundled, source: "bundled" });
    return loadCurrentApp(
      session,
      (appId) => readLocations(appId, locations, context),
      context,
    );
  }
}

/** Current App only: user override, explicit remote source, then bundled guide. */
export class AndroidAppCards {
  readonly #local?: string;
  readonly #remote: Readonly<Record<string, string>>;
  readonly #bundled: boolean;
  constructor(
    input: AppCardProviderOptions & { localDirectory?: string } = {},
  ) {
    this.#local =
      input.localDirectory === undefined
        ? undefined
        : absolutePath(input.localDirectory);
    if (
      input.includeBundled !== undefined &&
      typeof input.includeBundled !== "boolean"
    )
      throw new MobileError(
        "MOBILE_INVALID_ARGUMENT",
        "includeBundled must be a boolean.",
      );
    this.#bundled = input.includeBundled !== false;
    const remote: Record<string, string> = Object.create(null);
    if (input.remoteCards !== undefined) {
      if (
        !plainObject(input.remoteCards) ||
        Object.keys(input.remoteCards).length > 64
      )
        throw new MobileError(
          "MOBILE_INVALID_ARGUMENT",
          "Configure at most 64 exact App Card URLs.",
        );
      for (const [appId, descriptor] of Object.entries(
        Object.getOwnPropertyDescriptors(input.remoteCards),
      )) {
        requireIdentifier(appId, "App ID");
        if (!("value" in descriptor) || typeof descriptor.value !== "string")
          throw new MobileError(
            "MOBILE_INVALID_ARGUMENT",
            "App Card URLs must be stable string values.",
          );
        remote[appId] = appCardUrl(descriptor.value);
      }
    }
    this.#remote = Object.freeze(remote);
  }

  load(
    session: MobileSession,
    context?: MobileCallContext,
  ): Promise<AppCard | null> {
    return loadCurrentApp(
      session,
      (appId) => this.#read(appId, context),
      context,
    );
  }

  async #read(
    appId: string,
    context?: MobileCallContext,
  ): Promise<AppCard | null> {
    if (this.#local) {
      const local = await readLocations(
        appId,
        [{ directory: this.#local, source: "local" }],
        context,
      );
      if (local) return local;
    }
    let unavailable = false;
    const url = this.#remote[appId];
    if (url) {
      try {
        const content = await readRemoteAppCard(url, context);
        if (content !== null)
          return { ...card(appId, "remote", content), sourceUrl: url };
        unavailable = true;
      } catch (error) {
        if (
          !(error instanceof MobileError) ||
          error.code !== "MOBILE_APP_CARD_REMOTE_UNAVAILABLE"
        )
          throw error;
        unavailable = true;
      }
    }
    const content = this.#bundled ? bundledAppCards[appId] : undefined;
    if (content !== undefined)
      return {
        ...card(appId, "bundled", content),
        ...(unavailable
          ? {
              warnings: [
                "The configured remote App Card is unavailable; the bundled guide was selected.",
              ],
            }
          : {}),
      };
    if (unavailable)
      throw new MobileError(
        "MOBILE_APP_CARD_REMOTE_UNAVAILABLE",
        "The configured App Card source is unavailable and no bundled guide exists.",
      );
    return null;
  }
}
