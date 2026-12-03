import { createHash, randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import type { ResourceService } from "@nexum-hub/sdk";
import { MobileError, assertActive } from "../core/errors.js";
import type { MobileCallContext, MobileSession } from "../core/types.js";

export const maximumVideoBytes = 32 * 1024 * 1024;
export interface VideoPrepareInput {
  durationMs?: number;
  audio?: boolean;
}
export interface VideoStatus {
  /** Client-scoped business identity, never the private Native capture UUID. */
  recordingId: string;
  state:
    | "awaiting_consent"
    | "consenting"
    | "recording"
    | "completed"
    | "failed"
    | "cleanup_pending"
    | "closed";
  durationLimitMs: number;
  maximumBytes: number;
  audio: boolean;
  startedAt?: number;
  completedAt?: number;
  metadata?: {
    mimeType: "video/mp4";
    durationMs: number;
    width: number;
    height: number;
    hasAudio: boolean;
    bytes: number;
  };
  errorCode?: string;
}
export interface VideoDownload {
  data: Uint8Array;
  mimeType: "video/mp4";
  bytes: number;
  sha256: string;
}
export interface VideoSession extends MobileSession {
  prepareRecording(
    input: VideoPrepareInput,
    context?: MobileCallContext,
  ): Promise<Record<string, unknown>>;
  recordingStatus(
    input: { recordingId: string },
    context?: MobileCallContext,
  ): Promise<Record<string, unknown>>;
  stopRecording(
    input: { recordingId: string },
    context?: MobileCallContext,
  ): Promise<Record<string, unknown>>;
  discardRecording(
    input: { recordingId: string },
    context?: MobileCallContext,
  ): Promise<Record<string, unknown>>;
  downloadRecording(
    input: { recordingId: string; sink: Writable },
    context?: MobileCallContext,
  ): Promise<{ mimeType: "video/mp4"; bytes: number; sha256: string }>;
}
type VideoResources = Pick<ResourceService, "register" | "handoff">;
type VideoReport = (details: Record<string, string | number | boolean>) => void;
const nativeStates = new Set([
  "awaiting_consent",
  "consenting",
  "recording",
  "completed",
  "failed",
  "cleanup_pending",
]);
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const integer = (
  value: unknown,
  minimum: number,
  maximum: number,
): value is number =>
  Number.isSafeInteger(value) &&
  Number(value) >= minimum &&
  Number(value) <= maximum;
function protocolFailure(): never {
  throw new MobileError(
    "MOBILE_PROTOCOL_ERROR",
    "Nexum Link returned invalid video recording facts.",
  );
}
function errorCode(error: unknown): string | undefined {
  if (
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string"
  )
    return error.code;
  return undefined;
}
function publicVideoError(
  error: unknown,
  effect: "no_effect" | "unknown",
): MobileError {
  const candidate = errorCode(error);
  const code =
    candidate &&
    (/^MOBILE_[A-Z_]{1,96}$/.test(candidate) ||
      [
        "forbidden",
        "resource_unavailable",
        "resource_persistence_failed",
        "run_stopping",
      ].includes(candidate))
      ? candidate
      : "MOBILE_RECORDING_OPERATION_FAILED";
  return new MobileError(
    code,
    "The video operation did not complete. Read the current recording state before another attempt.",
    { effect },
  );
}
function options(input: VideoPrepareInput): Required<VideoPrepareInput> {
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    Object.keys(input).some((key) => !["durationMs", "audio"].includes(key))
  )
    throw new MobileError(
      "MOBILE_INVALID_ARGUMENT",
      "Video prepare accepts only durationMs and audio.",
    );
  const descriptors = Object.getOwnPropertyDescriptors(input);
  if (Object.values(descriptors).some((value) => !("value" in value)))
    throw new MobileError(
      "MOBILE_INVALID_ARGUMENT",
      "Video options must be stable values.",
    );
  const durationMs =
    descriptors.durationMs?.value === undefined
      ? 10_000
      : descriptors.durationMs.value;
  const audio =
    descriptors.audio?.value === undefined ? false : descriptors.audio.value;
  if (!integer(durationMs, 1000, 30_000) || typeof audio !== "boolean")
    throw new MobileError(
      "MOBILE_INVALID_ARGUMENT",
      "Video duration must be 1000–30000 milliseconds and audio must be a boolean.",
    );
  return { durationMs, audio };
}
export function videoRecordingSession(session: MobileSession): VideoSession {
  const candidate = session as MobileSession & Partial<VideoSession>;
  if (
    [
      "prepareRecording",
      "recordingStatus",
      "stopRecording",
      "discardRecording",
      "downloadRecording",
    ].some(
      (name) => typeof candidate[name as keyof VideoSession] !== "function",
    )
  )
    throw new MobileError(
      "MOBILE_CAPABILITY_UNAVAILABLE",
      "Video recording requires a Nexum Link session.",
    );
  return candidate as VideoSession;
}

/** One physical capture, registered while cold. Only dispose uses cleanup-only authority. */
class VideoCapture {
  readonly closed: Promise<void>;
  readonly id = randomUUID();
  readonly #closure = Promise.withResolvers<void>();
  readonly #controller = new AbortController();
  readonly session: VideoSession;
  readonly input: Required<VideoPrepareInput>;
  resourceId = "";
  #report?: VideoReport;
  #nativeId?: string;
  #attempted = false;
  #noEffect = false;
  #sessionClosed = false;
  #closing = false;
  #closed = false;
  #starting?: Promise<void>;
  #stopping?: Promise<void>;
  #transfer?: Promise<VideoDownload>;
  #status: VideoStatus;

  constructor(session: VideoSession, input: Required<VideoPrepareInput>) {
    this.session = session;
    this.input = input;
    this.closed = this.#closure.promise;
    this.#status = {
      recordingId: this.id,
      state: "awaiting_consent",
      durationLimitMs: input.durationMs,
      maximumBytes: maximumVideoBytes,
      audio: input.audio,
    };
    void session.closed.then(
      () => {
        this.#sessionClosed = true;
        void this.dispose().catch(() => {});
      },
      () => {
        /* A rejected session close is not physical cleanup proof. */
      },
    );
  }
  bind(resourceId: string, report?: VideoReport): void {
    this.resourceId = resourceId;
    this.#report = report;
  }
  snapshot(): VideoStatus {
    return structuredClone(this.#status);
  }
  get prepareEffect(): "no_effect" | "unknown" {
    return !this.#attempted || this.#noEffect ? "no_effect" : "unknown";
  }
  #emit(): void {
    this.#report?.({
      state: this.#status.state,
      audio: this.input.audio,
      maximumBytes: maximumVideoBytes,
    });
  }
  context(access: string, context?: MobileCallContext): MobileCallContext {
    assertActive(context);
    const authorize = () => {
      assertActive(context);
      context?.authorize?.({
        type: "connection",
        value: this.session.device.id,
        access: `recordings.video.${access}`,
      });
      if (this.input.audio && (access === "prepare" || access === "download"))
        context?.authorize?.({
          type: "connection",
          value: this.session.device.id,
          access: "recordings.video.audio",
        });
      if (this.resourceId && !this.resourceId.startsWith("local-video:"))
        context?.authorize?.({
          type: "resource",
          value: this.resourceId,
          access: `recordings.video.${access}`,
        });
    };
    authorize();
    return {
      ...context,
      signal: context?.signal
        ? AbortSignal.any([context.signal, this.#controller.signal])
        : this.#controller.signal,
      authorize(target) {
        authorize();
        context?.authorize?.(target);
      },
    };
  }
  start(context?: MobileCallContext): Promise<void> {
    this.#starting = (async () => {
      const call = this.context("prepare", context);
      assertActive(call);
      this.#attempted = true;
      let result: Record<string, unknown>;
      try {
        result = await this.session.prepareRecording(this.input, call);
      } catch (error) {
        this.#noEffect =
          error instanceof MobileError && error.effect === "no_effect";
        throw error;
      }
      if (
        typeof result.recordingId === "string" &&
        uuid.test(result.recordingId)
      )
        this.#nativeId = result.recordingId;
      this.#accept(result);
      assertActive(call);
      this.#emit();
    })();
    return this.#starting;
  }
  #accept(value: Record<string, unknown>): void {
    if (
      !this.#nativeId ||
      value.recordingId !== this.#nativeId ||
      typeof value.state !== "string" ||
      !nativeStates.has(value.state) ||
      value.durationLimitMs !== this.input.durationMs ||
      value.audio !== this.input.audio ||
      value.maximumBytes !== maximumVideoBytes ||
      typeof value.serviceAttached !== "boolean" ||
      !integer(value.activeTransfers, 0, 64)
    )
      protocolFailure();
    const metadata = value.metadata as Record<string, unknown> | undefined;
    const status: VideoStatus = {
      recordingId: this.id,
      state: value.state as VideoStatus["state"],
      durationLimitMs: this.input.durationMs,
      maximumBytes: maximumVideoBytes,
      audio: this.input.audio,
    };
    for (const key of ["startedAt", "completedAt"] as const) {
      const time = value[key];
      if (time !== undefined && time !== null) {
        if (!integer(time, 0, Number.MAX_SAFE_INTEGER)) protocolFailure();
        status[key] = time;
      }
    }
    if (value.error !== undefined) {
      if (
        typeof value.error !== "string" ||
        !/^MOBILE_[A-Z_]{1,96}$/.test(value.error)
      )
        protocolFailure();
      status.errorCode = value.error;
    }
    if (status.state === "completed") {
      if (
        value.serviceAttached !== false ||
        !metadata ||
        metadata.mimeType !== "video/mp4" ||
        !integer(metadata.durationMs, 1, 30_000) ||
        !integer(metadata.width, 1, 16384) ||
        !integer(metadata.height, 1, 16384) ||
        !integer(metadata.bytes, 12, maximumVideoBytes) ||
        typeof metadata.hasAudio !== "boolean" ||
        this.input.audio !== metadata.hasAudio
      )
        protocolFailure();
      status.metadata = {
        mimeType: "video/mp4",
        durationMs: metadata.durationMs,
        width: metadata.width,
        height: metadata.height,
        bytes: metadata.bytes,
        hasAudio: metadata.hasAudio,
      };
    }
    this.#status = status;
  }
  #active(): void {
    if (this.#closing || this.#closed)
      throw new MobileError(
        "MOBILE_RECORDING_CLEANUP_PENDING",
        "This recording is closing; verify cleanup before another operation.",
        { effect: "unknown" },
      );
  }
  async status(context?: MobileCallContext): Promise<VideoStatus> {
    const call = this.context("status", context);
    if (this.#closing)
      return {
        ...this.snapshot(),
        state: this.#closed ? "closed" : "cleanup_pending",
      };
    this.#active();
    if (!this.#nativeId) protocolFailure();
    try {
      this.#accept(
        await this.session.recordingStatus(
          { recordingId: this.#nativeId },
          call,
        ),
      );
    } catch (error) {
      throw publicVideoError(error, "no_effect");
    }
    assertActive(call);
    this.#emit();
    return this.snapshot();
  }
  async stop(context?: MobileCallContext): Promise<VideoStatus> {
    const call = this.context("stop", context);
    this.#active();
    if (!this.#nativeId) protocolFailure();
    try {
      this.#accept(
        await this.session.stopRecording({ recordingId: this.#nativeId }, call),
      );
      // Stop may already have changed the device before cancellation or expiry
      // wins this readback boundary. Preserve that dispatched effect.
      assertActive(call);
      this.#emit();
      return this.snapshot();
    } catch (error) {
      throw publicVideoError(error, "unknown");
    }
  }
  download(context?: MobileCallContext): Promise<VideoDownload> {
    const call = this.context("download", context);
    this.#active();
    if (this.#transfer)
      throw new MobileError(
        "MOBILE_DEVICE_BUSY",
        "This recording already has an active download.",
      );
    const transfer = this.#download(call).catch((error) => {
      throw publicVideoError(error, "no_effect");
    });
    this.#transfer = transfer;
    void transfer
      .finally(() => {
        if (this.#transfer === transfer) this.#transfer = undefined;
      })
      .catch(() => {});
    return transfer;
  }
  async #download(context: MobileCallContext): Promise<VideoDownload> {
    if (!this.#nativeId) protocolFailure();
    this.#accept(
      await this.session.recordingStatus(
        { recordingId: this.#nativeId },
        context,
      ),
    );
    assertActive(context);
    if (this.#status.state !== "completed" || !this.#status.metadata)
      throw new MobileError(
        "MOBILE_RECORDING_NOT_READY",
        "A completed recording is required before download.",
      );
    const expectedBytes = this.#status.metadata.bytes;
    const digest = createHash("sha256");
    let bytes = 0;
    const data = Buffer.allocUnsafe(expectedBytes);
    const sink = new Writable({
      highWaterMark: 32 * 1024,
      write(chunk: Buffer, _encoding, done) {
        const offset = bytes;
        bytes += chunk.length;
        if (bytes > maximumVideoBytes || bytes > expectedBytes) {
          done(
            new MobileError(
              "MOBILE_OUTPUT_LIMIT",
              "The video exceeded its declared byte budget.",
            ),
          );
          return;
        }
        chunk.copy(data, offset);
        digest.update(data.subarray(offset, bytes));
        done();
      },
    });
    const sinkClosed = new Promise<void>((resolve) =>
      sink.once("close", resolve),
    );
    // Driver validates the actual HTTP stream. This boundary also verifies its exact returned receipt.
    const onError = () => {};
    sink.on("error", onError);
    let succeeded = false;
    try {
      const receipt = await this.session.downloadRecording(
        { recordingId: this.#nativeId, sink },
        context,
      );
      assertActive(context);
      const sha256 = digest.digest("hex");
      if (
        !sink.writableFinished ||
        bytes !== expectedBytes ||
        receipt.bytes !== bytes ||
        receipt.mimeType !== "video/mp4" ||
        receipt.sha256 !== sha256 ||
        data.toString("ascii", 4, 8) !== "ftyp"
      )
        throw new MobileError(
          "MOBILE_RECORDING_INVALID_MEDIA",
          "The downloaded video does not match the recording facts.",
        );
      succeeded = true;
      return { data, mimeType: "video/mp4", bytes, sha256 };
    } finally {
      sink.destroy();
      await sinkClosed;
      sink.off("error", onError);
      if (!succeeded) data.fill(0);
    }
  }
  dispose(): Promise<void> {
    if (this.#closed) return Promise.resolve();
    if (this.#stopping) return this.#stopping;
    this.#closing = true;
    this.#controller.abort();
    this.#status.state = "cleanup_pending";
    const stopping = Promise.resolve().then(() => this.#stop());
    this.#stopping = stopping;
    void stopping.catch(() => {
      if (this.#stopping === stopping) this.#stopping = undefined;
    });
    return stopping;
  }
  async #stop(): Promise<void> {
    this.#closing = true;
    this.#controller.abort();
    this.#status.state = "cleanup_pending";
    try {
      this.#emit();
    } catch {
      /* Cleanup still owns the physical capture. */
    }
    await this.#starting?.catch(() => {});
    await this.#transfer?.catch(() => {});
    try {
      if (!this.#sessionClosed && this.#nativeId) {
        // Owned cleanup only: never starts capture, reads media or retains a revoked Run authorization.
        const result = await this.session.discardRecording(
          { recordingId: this.#nativeId },
          { deadline: Date.now() + 15_000 },
        );
        if (result.discarded !== true || result.recordingId !== this.#nativeId)
          protocolFailure();
      } else if (!this.#sessionClosed && this.#attempted && !this.#noEffect) {
        throw new MobileError(
          "MOBILE_CLEANUP_FAILED",
          "The prepare outcome is unknown; disconnect the owning session to confirm cleanup.",
          { effect: "unknown" },
        );
      }
    } catch (error) {
      if (
        !this.#sessionClosed &&
        !(this.#nativeId && errorCode(error) === "MOBILE_RECORDING_NOT_FOUND")
      )
        throw new MobileError(
          "MOBILE_CLEANUP_FAILED",
          "Video capture cleanup remains unconfirmed; retry cleanup or disconnect the owning session.",
          { effect: "unknown" },
        );
    }
    this.#closed = true;
    this.#status.state = "closed";
    try {
      this.#emit();
    } catch {
      /* closed confirms physical cleanup, independently of reporting. */
    }
    this.#closure.resolve();
  }
}

/** Shared Client / Extension business. Without Core, resources belong to this local Client. */
export class VideoRecordingService {
  readonly #entries = new Map<string, VideoCapture>();
  readonly #sessions = new Map<MobileSession, string>();
  #disposed = false;
  async prepare(
    session: MobileSession,
    input: VideoPrepareInput = {},
    context?: MobileCallContext,
    resources?: VideoResources,
  ): Promise<VideoStatus> {
    assertActive(context);
    if (this.#disposed)
      throw new MobileError(
        "MOBILE_EXTENSION_CLOSED",
        "The video recording service is closed.",
      );
    const selected = options(input);
    const native = videoRecordingSession(session);
    context?.authorize?.({
      type: "connection",
      value: session.device.id,
      access: "recordings.video.prepare",
    });
    if (this.#sessions.has(session) || this.#entries.size >= 4)
      throw new MobileError(
        "MOBILE_DEVICE_BUSY",
        "Discard the previous video recording before preparing another capture.",
      );
    const capture = new VideoCapture(native, selected);
    this.#sessions.set(session, capture.id);
    this.#entries.set(capture.id, capture);
    void capture.closed.then(() => {
      this.#entries.delete(capture.id);
      if (this.#sessions.get(session) === capture.id)
        this.#sessions.delete(session);
    });
    let detach: (() => void) | undefined;
    try {
      if (resources) {
        const ref = await resources.register({
          kind: "android-video-recording",
          value: capture,
        });
        capture.bind(ref.id, (details) => ref.report(details));
        const abort = () => {
          void capture.dispose().catch(() => {});
        };
        ref.signal.addEventListener("abort", abort, { once: true });
        detach = () => ref.signal.removeEventListener("abort", abort);
        void capture.closed.then(detach);
        if (ref.signal.aborted) {
          abort();
          throw new MobileError(
            "MOBILE_CANCELLED",
            "The video resource was cancelled before capture preparation.",
          );
        }
      } else {
        // Local registration is the actual controller map above, not a fabricated Core resource identity.
        capture.bind(`local-video:${capture.id}`);
      }
      assertActive(context);
      await capture.start(context);
      assertActive(capture.context("prepare", context));
      if (resources) await resources.handoff(capture.resourceId);
      assertActive(capture.context("prepare", context));
      return capture.snapshot();
    } catch (error) {
      try {
        await capture.dispose();
      } catch {
        throw new MobileError(
          "MOBILE_CLEANUP_FAILED",
          `Video recording ${capture.id} remains cleanup_pending; disconnect its owning session to confirm release.`,
          { effect: "unknown" },
        );
      }
      throw publicVideoError(error, capture.prepareEffect);
    }
  }
  #capture(
    session: MobileSession,
    id: string,
    access: string,
    context?: MobileCallContext,
  ): VideoCapture {
    assertActive(context);
    if (this.#disposed && access !== "discard")
      throw new MobileError(
        "MOBILE_EXTENSION_CLOSED",
        "The video recording service is closed.",
      );
    const capture = this.#entries.get(id);
    if (!capture || capture.session !== session)
      throw new MobileError(
        "MOBILE_RECORDING_NOT_FOUND",
        "The video recording is unavailable for this session.",
      );
    capture.context(access, context);
    return capture;
  }
  status(session: MobileSession, id: string, context?: MobileCallContext) {
    return this.#capture(session, id, "status", context).status(context);
  }
  stop(session: MobileSession, id: string, context?: MobileCallContext) {
    return this.#capture(session, id, "stop", context).stop(context);
  }
  download(session: MobileSession, id: string, context?: MobileCallContext) {
    return this.#capture(session, id, "download", context).download(context);
  }
  async discard(
    session: MobileSession,
    id: string,
    context?: MobileCallContext,
  ) {
    const capture = this.#capture(session, id, "discard", context);
    await capture.dispose();
    await capture.closed;
    return {
      recordingId: id,
      state: "closed" as const,
      discarded: true as const,
    };
  }
  async dispose(): Promise<void> {
    this.#disposed = true;
    const results = await Promise.allSettled(
      [...this.#entries.values()].map((capture) => capture.dispose()),
    );
    if (results.some((result) => result.status === "rejected"))
      throw new MobileError(
        "MOBILE_CLEANUP_FAILED",
        "Some video recordings still require cleanup confirmation.",
        { effect: "unknown" },
      );
  }
}
