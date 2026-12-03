import { request, type ClientRequest } from "node:http";
import { randomUUID, createHash } from "node:crypto";
import { Transform, type Writable } from "node:stream";
import { finished, pipeline } from "node:stream/promises";
import { MobileError, assertActive, callSignal } from "../../core/errors.js";
import type { MobileCallContext } from "../../core/types.js";
import { companionProtocol } from "./transport.js";

export interface RecordingDownload {
  port: number;
  token: string;
  recordingId: string;
  sink: Writable;
  maximumBytes?: number;
}

/** Driver-internal transfer. Uses bounded stream buffers and a caller-owned sink. */
export async function receiveCompanionRecording(
  input: RecordingDownload,
  context?: MobileCallContext,
) {
  let req: ClientRequest | undefined;
  let requestClosed: Promise<void> | undefined;
  let bodyFinished: Promise<void> | undefined;
  // A file sink can fail to open before admission or HTTP response processing.
  // Keep an error listener through teardown, including after finished() rejects.
  const onSinkError = () => {};
  input.sink.on("error", onSinkError);
  const sinkFinished = finished(input.sink, { cleanup: true });
  try {
    assertActive(context);
    if (context?.deadline !== undefined && !Number.isFinite(context.deadline)) {
      throw new MobileError(
        "MOBILE_INVALID_ARGUMENT",
        "The recording deadline must be finite.",
      );
    }
    const maximumBytes = input.maximumBytes ?? 32 * 1024 * 1024;
    if (
      !Number.isInteger(input.port) ||
      input.port < 1 ||
      input.port > 65535 ||
      !/^[A-Za-z0-9_-]{32,256}$/.test(input.token) ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(input.recordingId) ||
      !Number.isSafeInteger(maximumBytes) ||
      maximumBytes < 1 ||
      maximumBytes > 32 * 1024 * 1024
    ) {
      throw new MobileError(
        "MOBILE_INVALID_ARGUMENT",
        "The recording transfer target or budget is invalid.",
      );
    }
    const signal = callSignal(context, 30_000);
    const requestId = randomUUID();
    const timeoutMs = Math.max(
      1,
      Math.floor(
        Math.min(
          30_000,
          (context?.deadline ?? Date.now() + 30_000) - Date.now(),
        ),
      ),
    );
    const body = JSON.stringify({
      protocolVersion: companionProtocol,
      requestId,
      timeoutMs,
      authorization: { operationId: context?.operationId ?? requestId },
      input: { recordingId: input.recordingId },
    });
    context?.authorize?.({
      type: "url",
      value: `http://127.0.0.1:${input.port}/${companionProtocol}/media/download`,
      access: "read",
    });
    return await new Promise<{
      mimeType: "video/mp4";
      bytes: number;
      sha256: string;
    }>((resolve, reject) => {
      let responseStarted = false;
      const rejectEarlySink = () => {
        if (!responseStarted)
          reject(
            new MobileError(
              "MOBILE_RECORDING_TRANSFER_FAILED",
              "The recording destination closed before the response arrived.",
            ),
          );
      };
      void sinkFinished.then(rejectEarlySink, rejectEarlySink);
      if (input.sink.destroyed || input.sink.writableEnded) {
        rejectEarlySink();
        return;
      }
      req = request(
        {
          hostname: "127.0.0.1",
          port: input.port,
          path: `/${companionProtocol}/media/download`,
          method: "POST",
          agent: false,
          signal,
          headers: {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(body),
            Authorization: `Bearer ${input.token}`,
          },
        },
        (response) => {
          responseStarted = true;
          const length = Number(response.headers["content-length"]);
          const expectedHash = response.headers["x-content-sha256"];
          if (
            response.statusCode !== 200 ||
            response.headers["content-type"] !== "video/mp4" ||
            response.headers["x-nexum-request-id"] !== requestId ||
            response.headers["x-nexum-protocol"] !== companionProtocol ||
            !Number.isSafeInteger(length) ||
            length < 12 ||
            length > maximumBytes ||
            typeof expectedHash !== "string" ||
            !/^[a-f0-9]{64}$/.test(expectedHash)
          ) {
            response.destroy();
            req!.destroy();
            input.sink.destroy();
            reject(
              new MobileError(
                "MOBILE_PROTOCOL_ERROR",
                "The recording response metadata is invalid or exceeds the transfer budget.",
              ),
            );
            return;
          }
          const digest = createHash("sha256");
          let received = 0;
          let prefix = Buffer.alloc(0);
          const verifier = new Transform({
            highWaterMark: 32 * 1024,
            transform(chunk: Buffer, _encoding, callback) {
              received += chunk.length;
              if (received > maximumBytes || received > length) {
                callback(
                  new MobileError(
                    "MOBILE_OUTPUT_LIMIT",
                    "The recording exceeded its declared byte budget.",
                  ),
                );
                return;
              }
              if (prefix.length < 12)
                prefix = Buffer.concat([
                  prefix,
                  chunk.subarray(0, 12 - prefix.length),
                ]);
              digest.update(chunk);
              callback(null, chunk);
            },
            flush(callback) {
              if (
                received !== length ||
                prefix.toString("ascii", 4, 8) !== "ftyp" ||
                digest.digest("hex") !== expectedHash
              ) {
                callback(
                  new MobileError(
                    "MOBILE_RECORDING_INVALID_MEDIA",
                    "The recording length, MP4 header or SHA-256 did not match.",
                  ),
                );
              } else callback();
            },
          });
          bodyFinished = pipeline(response, verifier, input.sink, { signal });
          void bodyFinished.then(
            () =>
              resolve({
                mimeType: "video/mp4",
                bytes: received,
                sha256: expectedHash,
              }),
            (error) =>
              reject(
                error instanceof MobileError
                  ? error
                  : new MobileError(
                      signal.aborted
                        ? "MOBILE_CANCELLED"
                        : "MOBILE_RECORDING_TRANSFER_FAILED",
                      signal.aborted
                        ? "The recording transfer was cancelled."
                        : "The recording transfer was interrupted.",
                    ),
              ),
          );
        },
      );
      requestClosed = new Promise((resolveClosed) =>
        req!.once("close", resolveClosed),
      );
      req.once("error", () => {
        input.sink.destroy();
        reject(
          new MobileError(
            signal.aborted ? "MOBILE_CANCELLED" : "MOBILE_COMPANION_NOT_READY",
            signal.aborted
              ? "The recording transfer was cancelled."
              : "The recording connection failed.",
          ),
        );
      });
      req.end(body);
    });
  } finally {
    req?.destroy();
    input.sink.destroy();
    await Promise.allSettled([sinkFinished, requestClosed, bodyFinished]);
    input.sink.off("error", onSinkError);
  }
}
