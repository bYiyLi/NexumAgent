import { request } from "node:http";
import { callSignal, MobileError } from "../../core/errors.js";
import type { MobileCallContext } from "../../core/types.js";

export function wdaEndpoint(value: string): URL {
  let endpoint: URL;
  try {
    endpoint = new URL(value);
  } catch {
    throw new MobileError(
      "MOBILE_INVALID_ARGUMENT",
      "WDA needs an explicit loopback HTTP endpoint.",
    );
  }
  if (
    endpoint.protocol !== "http:" ||
    !["127.0.0.1", "[::1]"].includes(endpoint.hostname) ||
    endpoint.username ||
    endpoint.password ||
    endpoint.pathname !== "/" ||
    endpoint.search ||
    endpoint.hash
  ) {
    throw new MobileError(
      "MOBILE_INVALID_ARGUMENT",
      "WDA needs a loopback HTTP origin without credentials or a path.",
    );
  }
  return endpoint;
}

export interface WdaEnvelope {
  sessionId?: string | null;
  value: unknown;
}

export class WdaTransport {
  readonly endpoint: URL;
  constructor(
    endpoint: string,
    readonly timeoutMs = 15_000,
    readonly maxBytes = 24 * 1024 * 1024,
  ) {
    this.endpoint = wdaEndpoint(endpoint);
    if (
      !Number.isInteger(timeoutMs) ||
      timeoutMs < 1 ||
      timeoutMs > 120_000 ||
      !Number.isInteger(maxBytes) ||
      maxBytes < 1 ||
      maxBytes > 64 * 1024 * 1024
    ) {
      throw new MobileError(
        "MOBILE_INVALID_ARGUMENT",
        "Invalid WDA transport limits.",
      );
    }
  }

  call(
    method: "GET" | "POST" | "DELETE",
    path: string,
    context: MobileCallContext = {},
    body?: unknown,
  ): Promise<WdaEnvelope> {
    const signal = callSignal(context, this.timeoutMs);
    context.authorize?.({
      type: "url",
      value: new URL(path, this.endpoint).href,
      access: method === "GET" ? "read" : "write",
    });
    const bytes =
      body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    if (bytes && bytes.length > 1024 * 1024)
      throw new MobileError(
        "MOBILE_INVALID_ARGUMENT",
        "The WDA request exceeds its size limit.",
      );
    return new Promise((resolve, reject) => {
      let dispatched = false;
      let settled = false;
      const fail = (code: string, message: string) => {
        if (settled) return;
        settled = true;
        reject(
          new MobileError(code, message, {
            effect: method !== "GET" && dispatched ? "unknown" : "no_effect",
          }),
        );
      };
      const req = request(
        {
          hostname: this.endpoint.hostname.replace(/^\[|\]$/g, ""),
          port: this.endpoint.port || 80,
          path,
          method,
          signal,
          agent: false,
          headers: bytes
            ? {
                "Content-Type": "application/json",
                "Content-Length": bytes.length,
              }
            : {},
        },
        (response) => {
          let received = 0;
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => {
            received += chunk.length;
            if (received > this.maxBytes) {
              fail(
                "MOBILE_PROTOCOL_ERROR",
                "The WDA response exceeds its size limit.",
              );
              response.destroy();
              req.destroy();
              return;
            }
            chunks.push(chunk);
          });
          response.on("error", () =>
            fail("MOBILE_WDA_NOT_READY", "The WDA response was interrupted."),
          );
          response.on("end", () => {
            if (settled) return;
            if (
              !response.statusCode ||
              response.statusCode < 200 ||
              response.statusCode >= 300
            ) {
              fail("MOBILE_WDA_NOT_READY", "WDA rejected the request.");
              return;
            }
            try {
              const envelope = JSON.parse(
                Buffer.concat(chunks).toString("utf8"),
              );
              if (
                !envelope ||
                typeof envelope !== "object" ||
                !Object.hasOwn(envelope, "value")
              )
                throw new Error();
              if (
                envelope.value &&
                typeof envelope.value === "object" &&
                typeof envelope.value.error === "string"
              ) {
                fail(
                  "MOBILE_WDA_NOT_READY",
                  "WDA returned an operation error.",
                );
                return;
              }
              settled = true;
              resolve(envelope);
            } catch {
              fail(
                "MOBILE_PROTOCOL_ERROR",
                "WDA returned an invalid protocol response.",
              );
            }
          });
        },
      );
      req.on("error", () =>
        fail(
          signal.aborted ? "MOBILE_CANCELLED" : "MOBILE_WDA_NOT_READY",
          signal.aborted
            ? "The WDA call was cancelled or timed out."
            : "The WDA connection failed.",
        ),
      );
      req.on("socket", (socket) => {
        if (!socket.connecting) dispatched = true;
        else
          socket.once("connect", () => {
            dispatched = true;
          });
      });
      req.on("finish", () => {
        dispatched = true;
      });
      req.end(bytes);
    });
  }
}
