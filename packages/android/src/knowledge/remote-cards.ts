import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { MobileError, assertActive, callSignal } from "../core/errors.js";
import type { MobileCallContext } from "../core/types.js";

export const appCardByteLimit = 64 * 1024;

/** Remote cards are opt-in exact URLs, without access-bearing URL fields. */
export function appCardUrl(value: string): string {
  if (typeof value !== "string" || value.length > 4096)
    throw new MobileError(
      "MOBILE_INVALID_ARGUMENT",
      "The App Card URL is invalid.",
    );
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new MobileError(
      "MOBILE_INVALID_ARGUMENT",
      "The App Card URL is invalid.",
    );
  }
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !(
      url.protocol === "https:" ||
      (url.protocol === "http:" &&
        ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname))
    )
  ) {
    throw new MobileError(
      "MOBILE_INVALID_ARGUMENT",
      "App Card URLs require HTTPS or loopback HTTP, without credentials, queries or fragments.",
    );
  }
  return url.href;
}

/** One bounded, non-redirecting request with no pooled socket or implicit retry. */
export async function readRemoteAppCard(
  url: string,
  context?: MobileCallContext,
): Promise<string | null> {
  assertActive(context);
  if (!context?.authorize)
    throw new MobileError(
      "MOBILE_APP_CARD_APPROVAL_REQUIRED",
      "Remote App Cards require current explicit URL authorization.",
    );
  context?.authorize?.({ type: "url", value: url, access: "read" });
  const signal = callSignal(context, 10_000);
  const request =
    new URL(url).protocol === "https:" ? httpsRequest : httpRequest;
  const req = request(url, {
    method: "GET",
    agent: false,
    signal,
    headers: { Accept: "text/markdown, text/plain" },
  });
  const closed = new Promise<void>((resolve) => req.once("close", resolve));
  let content: string | null = null;
  try {
    const response = await new Promise<import("node:http").IncomingMessage>(
      (resolve, reject) => {
        req.once("response", resolve);
        req.once("error", reject);
        req.end();
      },
    );
    if (response.statusCode === 404) return null;
    if (response.statusCode !== 200) {
      throw new MobileError(
        response.statusCode &&
          response.statusCode >= 300 &&
          response.statusCode < 400
          ? "MOBILE_APP_CARD_REDIRECT"
          : response.statusCode === 401 || response.statusCode === 403
            ? "MOBILE_APP_CARD_REMOTE_DENIED"
            : "MOBILE_APP_CARD_REMOTE_UNAVAILABLE",
        "The configured App Card source did not return a direct successful response.",
      );
    }
    const declaredLength = response.headers["content-length"];
    if (
      declaredLength !== undefined &&
      (!/^\d+$/.test(declaredLength) ||
        !Number.isSafeInteger(Number(declaredLength)) ||
        Number(declaredLength) > appCardByteLimit)
    ) {
      throw new MobileError(
        "MOBILE_OUTPUT_LIMIT",
        "The remote App Card exceeds its size limit.",
      );
    }
    const mediaType = response.headers["content-type"]
      ?.split(";", 1)[0]
      ?.trim()
      .toLowerCase();
    if (mediaType !== "text/plain" && mediaType !== "text/markdown")
      throw new MobileError(
        "MOBILE_INVALID_KNOWLEDGE",
        "The remote App Card must be UTF-8 plain text or Markdown.",
      );
    const chunks: Buffer[] = [];
    let length = 0;
    for await (const chunk of response) {
      assertActive(context);
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      length += bytes.length;
      if (length > appCardByteLimit)
        throw new MobileError(
          "MOBILE_OUTPUT_LIMIT",
          "The remote App Card exceeds its size limit.",
        );
      chunks.push(bytes);
    }
    assertActive(context);
    try {
      content = new TextDecoder("utf-8", { fatal: true }).decode(
        Buffer.concat(chunks, length),
      );
    } catch {
      throw new MobileError(
        "MOBILE_INVALID_KNOWLEDGE",
        "The remote App Card is not valid UTF-8.",
      );
    }
  } catch (error) {
    assertActive(context);
    if (signal.aborted)
      throw new MobileError(
        "MOBILE_DEADLINE_EXCEEDED",
        "The remote App Card request deadline expired.",
      );
    if (error instanceof MobileError) throw error;
    throw new MobileError(
      "MOBILE_APP_CARD_REMOTE_UNAVAILABLE",
      "The configured App Card source is unavailable.",
    );
  } finally {
    req.destroy();
    await closed;
  }
  assertActive(context);
  context?.authorize?.({ type: "url", value: url, access: "read" });
  return content;
}
