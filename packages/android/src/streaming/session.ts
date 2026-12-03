import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { RTCPeerConnection, usePCMU, useVP8 } from "werift";
import type {
  EventConsumerService, EventPublisher, EventSourceService, EventTypeDefinition,
  ExtensionEvent, ManagedResource, ResourceService,
} from "@nexum-hub/sdk";
import { MobileError, assertActive } from "../core/errors.js";
import type { AuthorizationTarget, MobileCallContext, MobileSession } from "../core/types.js";
import {
  StreamingVp8Sink, StreamingPcmuSink, createBoundedStreamingMemorySink,
  createBoundedStreamingAudioMemorySink,
  type BoundedStreamingMemorySink, type BoundedStreamingAudioMemorySink,
} from "./media.js";

export interface StreamingStartInput {
  video: true;
  audio?: boolean;
  durationMs?: number;
  maxFrameRate?: number;
  retainVideo?: boolean;
  retainAudio?: boolean;
}
export interface StreamingSinks {
  /** IVF/VP8 bytes. The capture owns closing this sink. */
  videoSink?: Writable;
  /** PCM signed little endian, 8000 Hz mono. The capture owns closing this sink. */
  audioSink?: Writable;
}
export type StreamingState = "awaiting_consent" | "connecting" | "streaming" | "completed" | "failed" | "stopping" | "cleanup_pending" | "closed";
export interface StreamingStatus {
  streamId: string;
  state: StreamingState;
  closed: boolean;
  durationLimitMs: number;
  maxFrameRate: number;
  source: "media-projection";
  audioNegotiated: boolean;
  audioEnabled: boolean;
  capturedFrames: number;
  peerState: string;
  iceState: string;
  video: ReturnType<StreamingVp8Sink["snapshot"]> | null;
  audio: ReturnType<StreamingPcmuSink["snapshot"]> | null;
  retainedVideo: boolean;
  retainedAudio: boolean;
  eventDelivery: "not_managed" | "accepted" | "pending";
  lastErrorCode?: string;
}
export interface StreamingFile {
  data: Uint8Array;
  mimeType: "video/x-ivf" | "audio/wav";
  bytes: number;
}
/** Only the concrete paired driver supplies this private transport. */
export interface StreamingSession extends MobileSession {
  streamingControl(input: Record<string, unknown>, context?: MobileCallContext, sideEffect?: boolean): Promise<Record<string, unknown>>;
  streamingSourceTargets(audio: boolean): readonly AuthorizationTarget[];
  eventSourceIdentity(context?: MobileCallContext): Promise<{ installationId: string; streamId: string }>;
}
type PreparedOptions = Required<StreamingStartInput>;
type NativeStatus = {
  streamId: string; state: StreamingState; closed: boolean; durationLimitMs: number;
  maxFrameRate: number; audioNegotiated: boolean; audioEnabled: boolean;
  capturedFrames: number; serviceAttached: boolean; peerState: string; iceState: string;
  errorCode?: string;
};
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const states: StreamingState[] = ["awaiting_consent", "connecting", "streaming", "completed", "failed", "stopping", "cleanup_pending", "closed"];
const names = ["new", "ready", "checking", "connecting", "connected", "completed", "disconnected", "failed", "closed", "cleanup_pending", "unknown"];
const validInteger = (value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): value is number => Number.isSafeInteger(value) && Number(value) >= min && Number(value) <= max;
function fail(code = "MOBILE_INVALID_ARGUMENT", effect: "no_effect" | "unknown" = "no_effect"): never {
  throw new MobileError(code, code === "MOBILE_INVALID_ARGUMENT" ? "The streaming input is invalid." : "The streaming operation could not be confirmed. Read its current status before another attempt.", { effect });
}
function codeOf(error: unknown): string {
  const descriptor = error && typeof error === "object" ? Object.getOwnPropertyDescriptor(error, "code") : undefined;
  const code = descriptor && "value" in descriptor ? descriptor.value : undefined;
  return typeof code === "string" && (/^MOBILE_[A-Z_]{1,96}$/.test(code) || code === "forbidden") ? code : "MOBILE_STREAM_FAILED";
}
function fixedOptions(input: StreamingStartInput, sinks: StreamingSinks): PreparedOptions {
  if ([sinks.videoSink, sinks.audioSink].some(sink => sink !== undefined && (!(sink instanceof Writable) || sink.destroyed || sink.writableEnded))) fail();
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(key => !["video", "audio", "durationMs", "maxFrameRate", "retainVideo", "retainAudio"].includes(key))) fail();
  const d = Object.getOwnPropertyDescriptors(input);
  if (Object.values(d).some(value => !("value" in value))) fail();
  const value = {
    video: d.video?.value, audio: d.audio?.value ?? false, durationMs: d.durationMs?.value ?? 10_000,
    maxFrameRate: d.maxFrameRate?.value ?? 15, retainVideo: d.retainVideo?.value ?? false, retainAudio: d.retainAudio?.value ?? false,
  };
  if (value.video !== true || !validInteger(value.durationMs, 1000, 30_000) || !validInteger(value.maxFrameRate, 1, 30) ||
      [value.audio, value.retainVideo, value.retainAudio].some(flag => typeof flag !== "boolean") ||
      (!value.audio && (value.retainAudio || sinks.audioSink)) || (value.retainVideo && sinks.videoSink) || (value.retainAudio && sinks.audioSink)) fail();
  return Object.freeze(value) as PreparedOptions;
}
export function streamingSession(session: MobileSession): StreamingSession {
  const candidate = session as MobileSession & Partial<StreamingSession>;
  if (["streamingControl", "streamingSourceTargets", "eventSourceIdentity"].some(name => typeof candidate[name as keyof StreamingSession] !== "function"))
    throw new MobileError("MOBILE_CAPABILITY_UNAVAILABLE", "Streaming requires a paired Nexum Link revision with the stream control protocol.");
  return candidate as StreamingSession;
}
function nativeStatus(raw: Record<string, unknown>, id: string): NativeStatus {
  if (raw.streamId !== id || !states.includes(raw.state as StreamingState) || typeof raw.closed !== "boolean" ||
      !validInteger(raw.durationLimitMs, 1000, 30_000) || !validInteger(raw.maxFrameRate, 1, 30) ||
      typeof raw.audioNegotiated !== "boolean" || typeof raw.audioEnabled !== "boolean" ||
      !validInteger(raw.capturedFrames, 0) || typeof raw.serviceAttached !== "boolean" || raw.source !== "media-projection" ||
      !names.includes(String(raw.peerState)) || !names.includes(String(raw.iceState)) ||
      (raw.errorCode !== undefined && (typeof raw.errorCode !== "string" || !/^MOBILE_[A-Z_]{1,96}$/.test(raw.errorCode))) ||
      (raw.closed && (raw.serviceAttached || !["closed", "failed", "completed"].includes(String(raw.state))))) fail("MOBILE_PROTOCOL_ERROR", "unknown");
  return {
    streamId: id, state: raw.state as StreamingState, closed: raw.closed, durationLimitMs: raw.durationLimitMs,
    maxFrameRate: raw.maxFrameRate, audioNegotiated: raw.audioNegotiated, audioEnabled: raw.audioEnabled,
    capturedFrames: raw.capturedFrames, serviceAttached: raw.serviceAttached, peerState: String(raw.peerState), iceState: String(raw.iceState),
    ...(raw.errorCode ? { errorCode: String(raw.errorCode) } : {}),
  };
}
export const androidStreamingEventTypes: Readonly<Record<string, EventTypeDefinition>> = Object.freeze({
  "streaming.stateChanged": {
    description: "Nexum Link 屏幕流状态事实，不含帧、SDP、Token 或音频正文。", schemaDialect: "draft7",
    inputSchema: { type: "object", properties: {
      streamId: { type: "string", pattern: uuid.source }, state: { enum: states }, closed: { type: "boolean" },
      audioEnabled: { type: "boolean" },
    }, required: ["streamId", "state", "closed", "audioEnabled"], additionalProperties: false },
  },
});

/** One physical peer/capture; constructed cold before a real managed resource is registered. */
export class AndroidStreamingCapture implements ManagedResource {
  readonly id = randomUUID();
  readonly #nativeId = randomUUID();
  readonly #closure = Promise.withResolvers<void>();
  readonly closed = this.#closure.promise;
  readonly #controller = new AbortController();
  readonly options: PreparedOptions;
  readonly #session: StreamingSession;
  readonly #sinks: StreamingSinks;
  readonly #localContext?: MobileCallContext;
  #publisher?: EventPublisher;
  #signal?: AbortSignal;
  #report?: (status: StreamingStatus) => void;
  #sourceId?: string;
  #sequence = 0;
  #pendingEvent?: ExtensionEvent;
  #lastFact?: string;
  #native?: NativeStatus;
  #attempted = false;
  #nativeClosed = false;
  #sessionClosed = false;
  #physicalClosed = false;
  #state: StreamingState = "awaiting_consent";
  #lastError?: string;
  #peer?: RTCPeerConnection;
  #subscriptions: { unSubscribe(): void }[] = [];
  #video?: StreamingVp8Sink;
  #audio?: StreamingPcmuSink;
  #videoSnapshot?: ReturnType<StreamingVp8Sink["snapshot"]>;
  #audioSnapshot?: ReturnType<StreamingPcmuSink["snapshot"]>;
  #videoMemory?: BoundedStreamingMemorySink;
  #audioMemory?: BoundedStreamingAudioMemorySink;
  #loop?: Promise<void>;
  #preparing?: Promise<void>;
  #closing?: Promise<void>;
  #commands: Promise<unknown> = Promise.resolve();
  #consentDeadline = 0;

  constructor(session: MobileSession, input: StreamingStartInput, sinks: StreamingSinks = {}, localContext?: MobileCallContext) {
    this.options = fixedOptions(input, sinks);
    this.#session = streamingSession(session);
    this.#sinks = { videoSink: sinks.videoSink, audioSink: sinks.audioSink };
    // A caller-provided sink is already an external resource, even before consent.
    if (sinks.videoSink) this.#video = new StreamingVp8Sink(sinks.videoSink, { requestKeyframe: ssrc => this.#requestKeyframe(ssrc) });
    if (sinks.audioSink) this.#audio = new StreamingPcmuSink(sinks.audioSink);
    this.#localContext = localContext;
    void session.closed.then(() => { this.#sessionClosed = true; void this.dispose().catch(() => {}); });
  }
  get sourceId(): string | undefined { return this.#sourceId; }
  bind(publisher: EventPublisher, signal: AbortSignal, report: (status: StreamingStatus) => void): void {
    if (this.#publisher || this.#attempted) fail();
    this.#publisher = publisher; this.#sourceId = publisher.sourceId; this.#sequence = publisher.acceptedThroughSequence;
    this.#signal = signal; this.#report = report;
    signal.addEventListener("abort", () => { void this.dispose().catch(() => {}); }, { once: true });
  }
  async recover(consumer: EventConsumerService): Promise<void> {
    if (!this.#publisher) fail();
    const source = (await consumer.sources.list()).find(item => item.sourceId === this.#publisher!.sourceId);
    if (!source || source.acceptedThroughSequence !== this.#sequence || !validInteger(source.producedThroughSequence, this.#sequence)) fail("MOBILE_PROTOCOL_ERROR");
    if (source.producedThroughSequence > this.#sequence) {
      const receipt = await this.#publisher.reportGap({ fromSequence: this.#sequence + 1, toSequence: source.producedThroughSequence, reason: "upstream_unavailable" });
      if (receipt.acceptedThroughSequence !== source.producedThroughSequence) fail("MOBILE_PROTOCOL_ERROR");
      this.#sequence = receipt.acceptedThroughSequence;
    }
  }
  #context(context?: MobileCallContext): MobileCallContext {
    const current = context ?? this.#localContext;
    const source: MobileCallContext | undefined = this.#publisher ? {
      ...current,
      authorize: (target: AuthorizationTarget) => {
        assertActive(current);
        current?.authorize?.(target);
        this.#publisher!.authorize(target);
      },
    } : current;
    const signals = [this.#controller.signal, ...(this.#signal ? [this.#signal] : []), ...(source?.signal ? [source.signal] : [])];
    return { ...source, signal: AbortSignal.any(signals), deadline: Math.min(source?.deadline ?? Infinity, Date.now() + 15_000) };
  }
  #authorize(context: MobileCallContext, access: string): void {
    assertActive(context);
    context.authorize?.({ type: "connection", value: this.#session.device.id, access });
  }
  #control(command: Record<string, unknown>, context?: MobileCallContext, sideEffect = false): Promise<Record<string, unknown>> {
    const call = this.#context(context);
    this.#authorize(call, sideEffect ? "streaming.write" : "streaming.read");
    return this.#session.streamingControl({ ...command, streamId: this.#nativeId }, call, sideEffect);
  }
  #serial<T>(work: () => Promise<T>): Promise<T> {
    const task = this.#commands.then(work, work); this.#commands = task.catch(() => {}); return task;
  }
  async #fact(): Promise<void> {
    if (!this.#publisher) return;
    if (!this.#pendingEvent) {
      const data = { streamId: this.id, state: this.#state, closed: this.#physicalClosed, audioEnabled: this.#physicalClosed ? false : this.#native?.audioEnabled ?? false };
      const key = JSON.stringify(data); if (key === this.#lastFact) return;
      this.#pendingEvent = { eventId: randomUUID(), sequence: this.#sequence + 1, type: "streaming.stateChanged", occurredAt: Date.now(), data };
    }
    const event = this.#pendingEvent;
    await this.#publisher.checkpoint({ producedThroughSequence: event.sequence });
    const receipt = await this.#publisher.publish(event);
    if (!["accepted", "duplicate"].includes(receipt.status) || receipt.acceptedThroughSequence !== event.sequence) fail("MOBILE_PROTOCOL_ERROR", "unknown");
    this.#sequence = event.sequence; this.#lastFact = JSON.stringify(event.data); this.#pendingEvent = undefined;
    const current = JSON.stringify({ streamId: this.id, state: this.#state, closed: this.#physicalClosed, audioEnabled: this.#physicalClosed ? false : this.#native?.audioEnabled ?? false });
    if (this.#lastFact !== current) await this.#fact();
  }
  prepare(context?: MobileCallContext): Promise<void> {
    if (this.#preparing) return this.#preparing;
    const task = this.#serial(async () => {
      assertActive(this.#context(context));
      this.#attempted = true;
      const native = nativeStatus(await this.#control({ command: "prepare", durationMs: this.options.durationMs, maxFrameRate: this.options.maxFrameRate, audio: this.options.audio }, context, true), this.#nativeId);
      if (native.closed || native.durationLimitMs !== this.options.durationMs || native.maxFrameRate !== this.options.maxFrameRate || native.audioNegotiated !== this.options.audio) fail("MOBILE_PROTOCOL_ERROR", "unknown");
      this.#native = native; this.#state = native.state; this.#consentDeadline = performance.now() + 120_000;
      await this.#fact(); this.#emit();
    });
    this.#preparing = task; return task;
  }
  run(): void {
    if (this.#loop || !this.#attempted || this.#closing) fail();
    this.#loop = this.#run();
    void this.#loop.catch(error => {
      if (this.#controller.signal.aborted) return;
      this.#lastError = codeOf(error); this.#state = "failed"; void this.dispose().catch(() => {});
    });
  }
  async #run(): Promise<void> {
    while (!this.#controller.signal.aborted) {
      await this.#serial(async () => {
        await this.#fact();
        const current = nativeStatus(await this.#control({ command: "status" }), this.#nativeId);
        this.#native = current; this.#state = current.state;
        if (current.errorCode) this.#lastError = current.errorCode;
        if (current.closed) { this.#nativeClosed = true; return; }
        if (performance.now() > this.#consentDeadline && current.state === "awaiting_consent") fail("MOBILE_STREAM_CONSENT_EXPIRED");
        if (!this.#peer && current.state === "connecting") await this.#negotiate();
        await this.#fact(); this.#emit();
      });
      if (this.#nativeClosed) { await this.#closePhysical(); return; }
      await delay(250, undefined, { signal: this.#controller.signal });
    }
  }
  async #negotiate(): Promise<void> {
    const offer = await this.#control({ command: "offer" });
    if (offer.streamId !== this.#nativeId || offer.type !== "offer" || typeof offer.sdp !== "string" || Buffer.byteLength(offer.sdp) > 196608) fail("MOBILE_PROTOCOL_ERROR", "unknown");
    const peer = new RTCPeerConnection({ codecs: { video: [useVP8()], audio: [usePCMU()] }, iceServers: [], iceUseDefaultStunServer: false, iceUseIpv6: false });
    this.#peer = peer;
    this.#videoMemory = this.options.retainVideo ? createBoundedStreamingMemorySink(32 * 1024 * 1024) : undefined;
    this.#audioMemory = this.options.retainAudio ? createBoundedStreamingAudioMemorySink(1024 * 1024) : undefined;
    const discard = () => new Writable({ write(_chunk, _encoding, done) { done(); } });
    this.#video ??= new StreamingVp8Sink(this.#videoMemory?.sink ?? discard(), { requestKeyframe: ssrc => this.#requestKeyframe(ssrc) });
    if (this.options.audio) this.#audio ??= new StreamingPcmuSink(this.#audioMemory?.sink ?? discard());
    this.#subscriptions.push(peer.onTrack.subscribe(track => {
      this.#subscriptions.push(track.onReceiveRtp.subscribe(packet => {
        try { if (track.kind === "video") this.#video?.accept(packet); else if (track.kind === "audio") this.#audio?.accept(packet); }
        catch (error) { this.#lastError = codeOf(error); void this.dispose().catch(() => {}); }
      }));
    }));
    await peer.setRemoteDescription({ type: "offer", sdp: offer.sdp });
    const transceivers = peer.getTransceivers();
    if (!transceivers.some(track => track.kind === "video") || this.options.audio !== transceivers.some(track => track.kind === "audio")) fail("MOBILE_PROTOCOL_ERROR", "unknown");
    for (const transceiver of transceivers) transceiver.setDirection("recvonly");
    await peer.setLocalDescription(await peer.createAnswer());
    const answer = peer.localDescription;
    if (!answer || Buffer.byteLength(answer.sdp) > 196608) fail("MOBILE_PROTOCOL_ERROR", "unknown");
    const accepted = await this.#control({ command: "answer", type: "answer", sdp: answer.sdp }, undefined, true);
    if (accepted.streamId !== this.#nativeId || accepted.accepted !== true) fail("MOBILE_PROTOCOL_ERROR", "unknown");
  }
  #requestKeyframe(ssrc: number): void {
    for (const receiver of this.#peer?.getReceivers().filter(item => item.kind === "video") ?? []) void receiver.sendRtcpPLI(ssrc).catch(() => {});
  }
  status(context?: MobileCallContext): Promise<StreamingStatus> {
    return this.#serial(async () => {
      if (this.#physicalClosed) {
        assertActive(context);
        context?.authorize?.({ type: "connection", value: this.#session.device.id, access: "streaming.read" });
        return this.snapshot();
      }
      const call = this.#context(context); this.#authorize(call, "streaming.read");
      if (!this.#physicalClosed) {
        this.#native = nativeStatus(await this.#control({ command: "status" }, context), this.#nativeId);
        this.#nativeClosed = this.#native.closed; this.#state = this.#native.state;
        if (this.#nativeClosed) await this.#closePhysical();
      }
      return this.snapshot();
    });
  }
  audio(enabled: boolean, context?: MobileCallContext): Promise<StreamingStatus> {
    return this.#serial(async () => {
      if (typeof enabled !== "boolean" || (enabled && !this.options.audio)) fail();
      if (this.#physicalClosed || this.#closing) fail("MOBILE_STREAM_CLOSED");
      const call = this.#context(context); this.#authorize(call, "streaming.audio");
      const status = nativeStatus(await this.#control({ command: "audio", enabled }, context, true), this.#nativeId);
      if (status.audioEnabled !== enabled) fail("MOBILE_PROTOCOL_ERROR", "unknown");
      this.#native = status; this.#audio?.setEnabled(enabled); this.#state = status.state;
      await this.#fact(); this.#emit(); return this.snapshot();
    });
  }
  snapshot(): StreamingStatus {
    return {
      streamId: this.id, state: this.#state, closed: this.#physicalClosed, durationLimitMs: this.options.durationMs, maxFrameRate: this.options.maxFrameRate,
      source: "media-projection", audioNegotiated: this.options.audio, audioEnabled: this.#physicalClosed ? false : this.#native?.audioEnabled ?? false,
      capturedFrames: this.#native?.capturedFrames ?? 0, peerState: this.#peer?.connectionState ?? (this.#physicalClosed ? "closed" : "new"),
      iceState: this.#peer?.iceConnectionState ?? (this.#physicalClosed ? "closed" : "new"),
      video: this.#video?.snapshot() ?? this.#videoSnapshot ?? null, audio: this.#audio?.snapshot() ?? this.#audioSnapshot ?? null,
      retainedVideo: Boolean(this.#videoMemory?.byteLength()), retainedAudio: Boolean(this.#audioMemory?.byteLength()),
      eventDelivery: this.#publisher ? this.#pendingEvent ? "pending" : "accepted" : "not_managed",
      ...(this.#lastError ? { lastErrorCode: this.#lastError } : {}),
    };
  }
  #emit(): void { this.#report?.(this.snapshot()); }
  file(kind: "video" | "audio"): StreamingFile {
    if (!this.#physicalClosed) fail("MOBILE_STREAM_NOT_CLOSED");
    if (kind === "video" && this.#videoMemory?.byteLength()) {
      if (this.#videoSnapshot?.sinkFailed) fail("MOBILE_STREAM_SINK_FAILED");
      const data = this.#videoMemory.data(); this.#videoMemory = undefined;
      return { data, bytes: data.byteLength, mimeType: "video/x-ivf" };
    }
    if (kind === "audio" && this.#audioMemory?.byteLength()) {
      if (this.#audioSnapshot?.sinkFailed) fail("MOBILE_STREAM_SINK_FAILED");
      const data = this.#audioMemory.wavData(); this.#audioMemory = undefined;
      return { data, bytes: data.byteLength, mimeType: "audio/wav" };
    }
    fail("MOBILE_STREAM_MEDIA_UNAVAILABLE");
  }
  discardData(): void { this.#videoMemory?.clear(); this.#videoMemory = undefined; this.#audioMemory?.clear(); this.#audioMemory = undefined; }
  dispose(): Promise<void> {
    if (this.#physicalClosed) return Promise.resolve();
    if (this.#closing) return this.#closing;
    this.#controller.abort();
    if (!["failed", "completed"].includes(this.#state)) this.#state = "stopping";
    const close = (async () => {
      await this.#preparing?.catch(() => {});
      await this.#commands.catch(() => {});
      if (this.#attempted && !this.#sessionClosed && !this.#nativeClosed) {
        const raw = await this.#session.streamingControl({ command: "stop", streamId: this.#nativeId }, { deadline: Date.now() + 15_000 }, true);
        const status = nativeStatus(raw, this.#nativeId);
        if (!status.closed) fail("MOBILE_STREAM_CLEANUP_PENDING", "unknown");
        this.#native = status; this.#nativeClosed = true;
      }
      await this.#closePhysical();
    })();
    this.#closing = close;
    void close.catch(error => { this.#state = "cleanup_pending"; this.#lastError = codeOf(error); this.#closing = undefined; this.#emit(); });
    return close;
  }
  async #closePhysical(): Promise<void> {
    if (this.#physicalClosed) return;
    for (const subscription of this.#subscriptions.splice(0)) subscription.unSubscribe();
    if (this.#peer) { await this.#peer.close(); if (this.#peer.connectionState !== "closed") fail("MOBILE_STREAM_CLEANUP_PENDING", "unknown"); }
    const results = await Promise.allSettled([this.#video?.close(), this.#audio?.close()]);
    if (results.some(result => result.status === "rejected")) fail("MOBILE_STREAM_CLEANUP_PENDING", "unknown");
    if (!this.#sessionClosed && this.#attempted && !this.#nativeClosed) fail("MOBILE_STREAM_CLEANUP_PENDING", "unknown");
    this.#physicalClosed = true;
    if (!["failed", "completed"].includes(this.#state)) this.#state = "closed";
    this.#videoSnapshot = this.#video?.snapshot() ?? this.#videoSnapshot;
    this.#audioSnapshot = this.#audio?.snapshot() ?? this.#audioSnapshot;
    if (this.#videoSnapshot?.sinkFailed || this.#audioSnapshot?.sinkFailed) {
      this.#state = "failed"; this.#lastError = "MOBILE_STREAM_SINK_FAILED";
    }
    // Completed history keeps only counters; sinks may close over an entire retained buffer.
    this.#video = undefined; this.#audio = undefined; this.#peer = undefined;
    this.#sinks.videoSink = undefined; this.#sinks.audioSink = undefined;
    try { await this.#fact(); } catch (error) { this.#lastError = codeOf(error); }
    this.#emit(); this.#closure.resolve();
  }
}

export interface ManagedStreamingStart {
  resources: Pick<ResourceService, "register" | "handoff">;
  consumer: EventConsumerService;
}
export class AndroidStreamingService {
  readonly #captures = new Map<string, { session: MobileSession; capture: AndroidStreamingCapture }>();
  #disposed = false;
  constructor(readonly options: { events?: EventSourceService; signal?: AbortSignal; sinks?: () => StreamingSinks } = {}) {}
  async start(session: MobileSession, input: StreamingStartInput, context?: MobileCallContext, managed?: ManagedStreamingStart): Promise<StreamingStatus & { sourceId?: string }> {
    assertActive(context); if (this.#disposed) fail("MOBILE_STREAM_CLOSED");
    context?.authorize?.({ type: "connection", value: session.device.id, access: "streaming.write" });
    for (const entry of this.#captures.values()) if (entry.session === session && !entry.capture.snapshot().closed) fail("MOBILE_STREAM_BUSY");
    const retention = [...this.#captures.values()].filter(entry => entry.capture.options.retainVideo || entry.capture.options.retainAudio);
    if (retention.filter(entry => entry.capture.snapshot().retainedVideo || entry.capture.snapshot().retainedAudio || !entry.capture.snapshot().closed).length >= 2) fail("MOBILE_OUTPUT_LIMIT");
    while (this.#captures.size >= 64) {
      const reusable = [...this.#captures.entries()].find(([, entry]) => entry.capture.snapshot().closed && !entry.capture.snapshot().retainedVideo && !entry.capture.snapshot().retainedAudio);
      if (!reusable) fail("MOBILE_OUTPUT_LIMIT"); this.#captures.delete(reusable[0]);
    }
    if (managed && !this.options.events) fail("MOBILE_CAPABILITY_UNAVAILABLE");
    const capture = new AndroidStreamingCapture(session, input, this.options.sinks?.() ?? {}, managed ? undefined : context);
    this.#captures.set(capture.id, { session, capture });
    try {
      if (managed) {
        const actual = streamingSession(session), identity = await actual.eventSourceIdentity(context);
        if (!uuid.test(identity.installationId) || !uuid.test(identity.streamId)) fail("MOBILE_PROTOCOL_ERROR");
        const ref = await managed.resources.register({ kind: "android-streaming", value: capture });
        ref.report({ state: "preparing", streamId: capture.id });
        const publisher = await this.options.events!.register({ key: `streaming:${identity.installationId}:${identity.streamId}`, resourceId: ref.id,
          eventTypes: Object.keys(androidStreamingEventTypes), backgroundTargets: actual.streamingSourceTargets(capture.options.audio) });
        capture.bind(publisher, this.options.signal ? AbortSignal.any([ref.signal, this.options.signal]) : ref.signal,
          status => ref.report({ state: status.state, connectionId: session.device.id, streamId: capture.id, sourceId: publisher.sourceId,
            closed: status.closed, lastErrorCode: status.lastErrorCode ?? "" }));
        await capture.recover(managed.consumer); await capture.prepare(context);
        assertActive(context); ref.signal.throwIfAborted(); await managed.resources.handoff(ref.id);
      } else await capture.prepare(context);
      capture.run(); return { ...capture.snapshot(), ...(capture.sourceId ? { sourceId: capture.sourceId } : {}) };
    } catch (error) {
      await capture.dispose().catch(() => {});
      throw new MobileError(codeOf(error), "The streaming session did not start. Check its status before another attempt.", { effect: capture.snapshot().closed ? "no_effect" : "unknown" });
    }
  }
  #capture(session: MobileSession, id: string, context?: MobileCallContext): AndroidStreamingCapture {
    assertActive(context); if (!uuid.test(id)) fail();
    const entry = this.#captures.get(id); if (!entry || entry.session !== session) fail("MOBILE_STREAM_NOT_FOUND");
    context?.authorize?.({ type: "connection", value: session.device.id, access: "streaming.read" });
    context?.authorize?.({ type: "resource", value: `android-stream:${id}`, access: "streaming.read" });
    return entry.capture;
  }
  status(session: MobileSession, id: string, context?: MobileCallContext) { return this.#capture(session, id, context).status(context); }
  async stop(session: MobileSession, id: string, input: { discardData?: boolean } = {}, context?: MobileCallContext) {
    const capture = this.#capture(session, id, context);
    context?.authorize?.({ type: "connection", value: session.device.id, access: "streaming.write" });
    await capture.dispose(); if (input.discardData) capture.discardData(); return capture.snapshot();
  }
  audio(session: MobileSession, id: string, enabled: boolean, context?: MobileCallContext) {
    const capture = this.#capture(session, id, context);
    context?.authorize?.({ type: "connection", value: session.device.id, access: "streaming.audio" });
    context?.authorize?.({ type: "connection", value: session.device.id, access: "streaming.write" });
    return capture.audio(enabled, context);
  }
  file(session: MobileSession, id: string, kind: "video" | "audio", context?: MobileCallContext): StreamingFile {
    const capture = this.#capture(session, id, context);
    context?.authorize?.({ type: "connection", value: session.device.id, access: kind === "audio" ? "streaming.audio" : "streaming.read" });
    return capture.file(kind);
  }
  async dispose(): Promise<void> {
    this.#disposed = true;
    const results = await Promise.allSettled([...this.#captures.values()].map(entry => entry.capture.dispose()));
    if (results.some(result => result.status === "rejected")) fail("MOBILE_STREAM_CLEANUP_PENDING", "unknown");
    for (const entry of this.#captures.values()) entry.capture.discardData();
  }
}
