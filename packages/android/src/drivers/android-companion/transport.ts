import { request } from "node:http";
import { randomUUID } from "node:crypto";
import { MobileError, assertActive } from "../../core/errors.js";
import type { MobileCallContext } from "../../core/types.js";

export const companionProtocol = "nexum-mobile/v1";
const responseLimit = 24 * 1024 * 1024;

export interface CompanionReply {
  [key: string]: unknown;
}

/** A loopback-only protocol transport. Tokens remain inside the driver. */
export class CompanionTransport {
  constructor(private readonly port: number) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new MobileError(
        "MOBILE_COMPANION_NOT_READY",
        "Invalid Companion forwarding port.",
      );
    }
  }

  async call(
    endpoint: string,
    input: Record<string, unknown>,
    token: string | undefined,
    context: MobileCallContext = {},
    sideEffect = false,
    pairingToken?: string,
  ): Promise<CompanionReply> {
    assertActive(context);
    if (context.deadline !== undefined && !Number.isFinite(context.deadline))
      throw new MobileError(
        "MOBILE_INVALID_ARGUMENT",
        "The Companion deadline must be finite.",
      );
    const timeoutMs = Math.floor(
      Math.min(30_000, (context.deadline ?? Date.now() + 15_000) - Date.now()),
    );
    if (timeoutMs <= 0) {
      throw new MobileError(
        "MOBILE_OPERATION_TIMEOUT",
        "The Companion operation deadline expired.",
      );
    }
    const requestId = randomUUID();
    const body = JSON.stringify({
      protocolVersion: companionProtocol,
      requestId,
      timeoutMs,
      authorization: { operationId: context.operationId ?? requestId },
      input,
      ...(pairingToken ? { pairingToken } : {}),
    });
    if (Buffer.byteLength(body) > 1024 * 1024) {
      throw new MobileError(
        "MOBILE_INVALID_ARGUMENT",
        "The Companion request exceeds its size limit.",
      );
    }
    context.authorize?.({
      type: "url",
      value: `http://127.0.0.1:${this.port}/${companionProtocol}/${endpoint}`,
      access: sideEffect ? "write" : "read",
    });
    return new Promise((resolve, reject) => {
      let dispatched = false;
      let settled = false;
      const fail = (code: string, message: string) => {
        if (settled) return;
        settled = true;
        reject(
          new MobileError(code, message, {
            effect: sideEffect && dispatched ? "unknown" : "no_effect",
          }),
        );
      };
      const req = request(
        {
          hostname: "127.0.0.1",
          port: this.port,
          path: `/${companionProtocol}/${endpoint}`,
          method: "POST",
          agent: false,
          signal: context.signal,
          headers: {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(body),
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
        },
        (response) => {
          const chunks: Buffer[] = [];
          let received = 0;
          response.on("data", (chunk: Buffer) => {
            received += chunk.length;
            if (received > responseLimit) {
              fail(
                "MOBILE_PROTOCOL_ERROR",
                "The Companion response exceeds its size limit.",
              );
              response.destroy();
              req.destroy();
              return;
            }
            chunks.push(chunk);
          });
          response.on("error", () =>
            fail(
              "MOBILE_COMPANION_NOT_READY",
              "The Companion response was interrupted.",
            ),
          );
          response.on("end", () => {
            if (settled) return;
            let envelope: Record<string, unknown>;
            try {
              envelope = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            } catch {
              fail(
                "MOBILE_PROTOCOL_ERROR",
                "The Companion returned invalid JSON.",
              );
              return;
            }
            if (
              !envelope ||
              typeof envelope !== "object" ||
              envelope.protocolVersion !== companionProtocol ||
              envelope.requestId !== requestId
            ) {
              fail(
                "MOBILE_PROTOCOL_ERROR",
                "The Companion response did not match the protocol request.",
              );
              return;
            }
            const error = envelope.error as Record<string, unknown> | undefined;
            if (error) {
              settled = true;
              const effect =
                error.effect === "no_effect"
                  ? "no_effect"
                  : sideEffect && dispatched
                    ? "unknown"
                    : "no_effect";
              reject(
                new MobileError(
                  typeof error.code === "string" &&
                    /^MOBILE_[A-Z_]+$/.test(error.code)
                    ? error.code
                    : "MOBILE_COMPANION_NOT_READY",
                  typeof error.message === "string"
                    ? error.message.slice(0, 256)
                    : "The Companion rejected the request.",
                  { effect },
                ),
              );
              return;
            }
            if (
              response.statusCode !== 200 ||
              !envelope.result ||
              typeof envelope.result !== "object" ||
              Array.isArray(envelope.result)
            ) {
              fail(
                "MOBILE_PROTOCOL_ERROR",
                "The Companion returned an invalid result.",
              );
              return;
            }
            settled = true;
            resolve(envelope.result as CompanionReply);
          });
        },
      );
      const timer = setTimeout(() => {
        fail("MOBILE_OPERATION_TIMEOUT", "The Companion operation timed out.");
        req.destroy();
      }, timeoutMs);
      req.once("close", () => clearTimeout(timer));
      req.once("error", () =>
        fail(
          context.signal?.aborted
            ? "MOBILE_OPERATION_CANCELLED"
            : "MOBILE_COMPANION_NOT_READY",
          context.signal?.aborted
            ? "The Companion operation was cancelled."
            : "The Companion connection failed.",
        ),
      );
      dispatched = true;
      req.end(body);
    });
  }
}
