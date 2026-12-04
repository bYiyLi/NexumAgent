import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import type {
  EventGap,
  EventPublisher,
  EventReceipt,
  EventTypeDefinition,
  ExtensionEvent,
  JsonObject,
  ManagedResource,
} from "@nexum-hub/sdk";
import { MobileError, assertActive, callSignal } from "../core/errors.js";
import type { MobileCallContext, MobileSession } from "../core/types.js";
import type {
  CompanionEventBatch,
  CompanionEventLease,
  CompanionEventSession,
} from "../drivers/android-companion/events.js";

const object = (
  properties: Record<string, unknown>,
  required = Object.keys(properties),
) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const empty = object({});
const packageName = { type: "string", maxLength: 1024 };
const integer = { type: "integer", minimum: -2147483648, maximum: 2147483647 };
const notification = object({
  packageName,
  notificationId: integer,
  notificationKeyHash: { type: "string", pattern: "^[a-f0-9]{64}$" },
  ongoing: { type: "boolean" },
});

/** Metadata emitted by this Companion revision; UI text and notification bodies are absent. */
export const androidEventTypes: Readonly<Record<string, EventTypeDefinition>> =
  Object.freeze({
    "accessibility.connected": {
      description: "Android 辅助功能服务已连接。",
      schemaDialect: "draft7",
      inputSchema: empty,
    },
    "accessibility.changed": {
      description: "Android 辅助功能事件元数据。",
      schemaDialect: "draft7",
      inputSchema: object({ packageName, eventType: integer }, ["eventType"]),
    },
    "accessibility.interrupted": {
      description: "Android 辅助功能服务被中断。",
      schemaDialect: "draft7",
      inputSchema: empty,
    },
    "accessibility.disconnected": {
      description: "Android 辅助功能服务已断开。",
      schemaDialect: "draft7",
      inputSchema: empty,
    },
    "app.entered": {
      description: "Android 前台 App 已进入。",
      schemaDialect: "draft7",
      inputSchema: object({ packageName }),
    },
    "app.exited": {
      description: "Android 前台 App 已离开。",
      schemaDialect: "draft7",
      inputSchema: object({ packageName }),
    },
    "battery.low": {
      description: "Android 电量低。",
      schemaDialect: "draft7",
      inputSchema: empty,
    },
    "battery.okay": {
      description: "Android 电量恢复。",
      schemaDialect: "draft7",
      inputSchema: empty,
    },
    "battery.levelChanged": {
      description: "Android 电量与充电连接元数据。",
      schemaDialect: "draft7",
      inputSchema: object({
        level: { type: "integer", minimum: -1, maximum: 100 },
        plugged: integer,
      }),
    },
    "power.connected": {
      description: "Android 电源已连接。",
      schemaDialect: "draft7",
      inputSchema: empty,
    },
    "power.disconnected": {
      description: "Android 电源已断开。",
      schemaDialect: "draft7",
      inputSchema: empty,
    },
    "user.present": {
      description: "Android 用户已解锁进入设备。",
      schemaDialect: "draft7",
      inputSchema: empty,
    },
    "network.connected": {
      description: "Android 默认网络已连接。",
      schemaDialect: "draft7",
      inputSchema: empty,
    },
    "network.disconnected": {
      description: "Android 默认网络已断开。",
      schemaDialect: "draft7",
      inputSchema: empty,
    },
    "network.typeChanged": {
      description: "Android 默认网络传输类型变化。",
      schemaDialect: "draft7",
      inputSchema: object({
        transport: { enum: ["wifi", "cellular", "ethernet", "other"] },
      }),
    },
    "notification.listenerConnected": {
      description: "Android 通知监听服务已连接。",
      schemaDialect: "draft7",
      inputSchema: empty,
    },
    "notification.listenerDisconnected": {
      description: "Android 通知监听服务已断开。",
      schemaDialect: "draft7",
      inputSchema: empty,
    },
    "notification.posted": {
      description: "Android 通知发布元数据，不含通知正文。",
      schemaDialect: "draft7",
      inputSchema: notification,
    },
    "notification.removed": {
      description: "Android 通知移除元数据，不含通知正文。",
      schemaDialect: "draft7",
      inputSchema: notification,
    },
  });

export function companionEventSession(
  session: MobileSession,
): MobileSession & CompanionEventSession {
  const candidate = session as MobileSession & Partial<CompanionEventSession>;
  for (const method of [
    "eventSourceIdentity",
    "eventSourceTargets",
    "claimEventLease",
    "pollEventLease",
    "acknowledgeEventLease",
    "renewEventLease",
    "releaseEventLease",
  ] as const) {
    if (typeof candidate[method] !== "function") {
      throw new MobileError(
        "MOBILE_CAPABILITY_UNAVAILABLE",
        "This method requires the Nexum Link event lease protocol.",
      );
    }
  }
  return candidate as MobileSession & CompanionEventSession;
}

function codeOf(error: unknown): string {
  if (error && typeof error === "object") {
    const descriptor = Object.getOwnPropertyDescriptor(error, "code");
    if (
      descriptor &&
      "value" in descriptor &&
      typeof descriptor.value === "string" &&
      /^[A-Za-z][A-Za-z0-9_]{0,95}$/.test(descriptor.value)
    )
      return descriptor.value;
  }
  return "MOBILE_EVENT_SOURCE_FAILED";
}
function protocolFailure(): never {
  throw new MobileError(
    "MOBILE_PROTOCOL_ERROR",
    "The event journal did not match its source or continuous sequence.",
  );
}

const permanentEventFailures = new Set([
  "permission_denied",
  "invalid_arguments",
  "invalid_extension_event",
  "duplicate_event_json_key",
  "run_stopping",
  "operation_aborted",
  "event_identity_conflict",
  "event_gap_conflict",
  "event_receipt_expired",
  "event_checkpoint_regressed",
  "event_catalog_changed",
  "event_resource_mismatch",
  "event_resource_unavailable",
  "event_profile_mismatch",
  "event_source_corrupt",
  "event_record_corrupt",
  "event_source_not_found",
  "event_sequence_gap",
  "event_source_conflict",
  "event_type_not_declared",
  "event_creator_run_required",
  "MOBILE_PROTOCOL_ERROR",
  "MOBILE_EVENT_STREAM_MISMATCH",
  "MOBILE_EVENT_LEASE_EXPIRED",
  "MOBILE_EVENT_SOURCE_BUSY",
  "MOBILE_COMPANION_PAIRING_REQUIRED",
  "MOBILE_SESSION_CLOSED",
]);

type Commit =
  | { kind: "event"; input: ExtensionEvent; through: number }
  | { kind: "gap"; input: EventGap; through: number };
export type AndroidEventSourceState =
  "active" | "paused" | "unavailable" | "closed";

/** Internal Android-domain observers. Each observer owns its own current publisher authority. */
export interface AndroidEventSinkTools {
  readonly observedThroughSequence: number;
  confirmLease(): Promise<void>;
}
export interface AndroidEventSink {
  inputCheckpoint(): Promise<number>;
  observe(event: ExtensionEvent, tools: AndroidEventSinkTools): Promise<void>;
  gap(
    throughSequence: number,
    reason: EventGap["reason"],
    tools: AndroidEventSinkTools,
  ): Promise<void>;
  caughtUp(
    throughSequence: number,
    tools: AndroidEventSinkTools,
  ): Promise<void>;
  rawClosed?(): Promise<void>;
}
export interface AndroidEventSinkReservation {
  readonly inputSourceId: string;
  /** Latest actual Native observation, not an atomic device-wide activation time. */
  readonly observedThroughSequence: number;
  readonly nativeAckThroughSequence: number;
  attach(sink: AndroidEventSink): Promise<void>;
  release(): Promise<void>;
}
interface SinkEntry {
  readonly id: symbol;
  active: boolean;
  sink?: AndroidEventSink;
}

/** A cold, call-owned resource until the existing Core handoff commits. */
export class AndroidEventPump implements ManagedResource {
  readonly #closure = Promise.withResolvers<void>();
  readonly closed = this.#closure.promise;
  readonly #controller = new AbortController();
  readonly #claimId = randomUUID();
  #publisher?: EventPublisher;
  #lease?: CompanionEventLease;
  #claimAttempted = false;
  #acceptedThrough = 0;
  #nativeAckThrough = 0;
  #producedThrough = 0;
  #reportedProduced?: number;
  #leaseDeadline = 0;
  #leaseRenewAt = 0;
  #pending?: Commit;
  #starting?: Promise<void>;
  #loop?: Promise<void>;
  #stopping?: Promise<void>;
  #detach?: () => void;
  #report?: (details: JsonObject) => void;
  #state: AndroidEventSourceState = "unavailable";
  #lastErrorCode?: string;
  readonly #sinks = new Map<symbol, SinkEntry>();
  #sinkRevision = 0;
  #ackBoundary: Promise<void> = Promise.resolve();

  constructor(
    readonly session: MobileSession & CompanionEventSession,
    readonly identity: { installationId: string; streamId: string },
    private readonly now: () => number = () => performance.now(),
  ) {}

  bind(
    publisher: EventPublisher,
    signal: AbortSignal,
    report: (details: JsonObject) => void,
  ): void {
    if (this.#publisher)
      throw new MobileError(
        "MOBILE_DEVICE_BUSY",
        "The event pump is already bound.",
      );
    this.#publisher = publisher;
    this.#acceptedThrough = publisher.acceptedThroughSequence;
    if (
      !Number.isSafeInteger(this.#acceptedThrough) ||
      this.#acceptedThrough < 0
    )
      protocolFailure();
    this.#report = report;
    const stop = () => {
      void this.dispose().catch(() => {});
    };
    signal.addEventListener("abort", stop, { once: true });
    this.#detach = () => signal.removeEventListener("abort", stop);
    if (signal.aborted) stop();
  }

  get sourceId(): string | undefined {
    return this.#publisher?.sourceId;
  }

  /** Reserve before creating a derived producer so an in-flight ACK cannot cross its activation. */
  async reserveSink(
    context?: MobileCallContext,
  ): Promise<AndroidEventSinkReservation> {
    return this.#atAckBoundary(() => {
      this.#controller.signal.throwIfAborted();
      const inputSourceId = this.sourceId;
      if (!inputSourceId || !this.#lease)
        throw new MobileError(
          "MOBILE_EVENT_SOURCE_UNAVAILABLE",
          "Start the actual Native event source before reserving a derived producer.",
        );
      if (this.#sinks.size >= 8)
        throw new MobileError(
          "MOBILE_OUTPUT_LIMIT",
          "The Native event source supports at most eight derived producers.",
        );
      const entry: SinkEntry = {
        id: Symbol("android-event-sink"),
        active: true,
      };
      this.#sinks.set(entry.id, entry);
      this.#sinkRevision++;
      return Object.freeze({
        inputSourceId,
        observedThroughSequence: this.#producedThrough,
        nativeAckThroughSequence: this.#nativeAckThrough,
        attach: (sink: AndroidEventSink) =>
          this.#atAckBoundary(() => {
            this.#controller.signal.throwIfAborted();
            if (
              !entry.active ||
              entry.sink ||
              !sink ||
              ["inputCheckpoint", "observe", "gap", "caughtUp"].some(
                (name) =>
                  typeof sink[name as keyof AndroidEventSink] !== "function",
              )
            )
              throw new MobileError(
                "MOBILE_EVENT_SOURCE_UNAVAILABLE",
                "The derived producer reservation is not available.",
              );
            entry.sink = sink;
            this.#sinkRevision++;
          }),
        release: () => this.#releaseSink(entry),
      });
    }, context);
  }

  /** Only the short Native ACK call and reservation mutations share this boundary. */
  async #atAckBoundary<T>(
    task: () => T | Promise<T>,
    context?: MobileCallContext,
  ): Promise<T> {
    assertActive(context);
    const previous = this.#ackBoundary;
    const turn = Promise.withResolvers<void>();
    this.#ackBoundary = previous.then(
      () => turn.promise,
      () => turn.promise,
    );
    const signal = callSignal(context);
    let onAbort: (() => void) | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        onAbort = () => {
          try {
            assertActive({ ...context, signal });
          } catch (error) {
            reject(error);
          }
        };
        signal.addEventListener("abort", onAbort, { once: true });
        void previous.then(resolve, resolve);
        if (signal.aborted) onAbort();
      });
      assertActive(context);
      return await task();
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
      turn.resolve();
    }
  }
  #releaseSink(entry: SinkEntry): Promise<void> {
    return this.#atAckBoundary(() => {
      if (!entry.active) return;
      entry.active = false;
      this.#sinks.delete(entry.id);
      this.#sinkRevision++;
    });
  }
  #sinkTools(onLeaseFailure: (error: unknown) => void): AndroidEventSinkTools {
    const pump = this;
    return Object.freeze({
      get observedThroughSequence() {
        return pump.#producedThrough;
      },
      confirmLease: async () => {
        try {
          await this.#checkpoint();
        } catch (error) {
          onLeaseFailure(error);
          throw error;
        }
      },
    });
  }
  #derivationPaused(cause?: unknown): MobileError {
    return new MobileError(
      "MOBILE_TRIGGER_DERIVATION_PAUSED",
      "A derived producer has not durably confirmed the Native prefix.",
      { effect: "unknown", cause },
    );
  }
  async #withSink<T>(
    entry: SinkEntry,
    task: (sink: AndroidEventSink, tools: AndroidEventSinkTools) => Promise<T>,
  ): Promise<{ value: T } | undefined> {
    if (!entry.active || !entry.sink) return undefined;
    // Raw source authority/lease failures keep their own semantics; a derived
    // observer must not disguise them as its temporary journal backpressure.
    await this.#checkpoint();
    const rawFailure: { failed: boolean; error?: unknown } = { failed: false };
    try {
      const value = await task(
        entry.sink,
        this.#sinkTools((error) => {
          rawFailure.failed = true;
          rawFailure.error = error;
        }),
      );
      if (rawFailure.failed) throw rawFailure.error;
      return entry.active ? { value } : undefined;
    } catch (error) {
      if (rawFailure.failed) throw rawFailure.error;
      if (codeOf(error) === "MOBILE_TRIGGER_SOURCE_RETIRED") {
        await this.#releaseSink(entry);
        return undefined;
      }
      if (this.#controller.signal.aborted) throw error;
      throw this.#derivationPaused(error);
    }
  }
  async #sinkCheckpoint(entry: SinkEntry): Promise<number | undefined> {
    const result = await this.#withSink(entry, (sink) =>
      sink.inputCheckpoint(),
    );
    if (!result) return undefined;
    if (
      !Number.isSafeInteger(result.value) ||
      result.value < 0 ||
      result.value > this.#producedThrough
    )
      throw this.#derivationPaused();
    return result.value;
  }
  async #pollSince(): Promise<number> {
    let since = this.#acceptedThrough;
    for (const entry of [...this.#sinks.values()]) {
      const checkpoint = await this.#sinkCheckpoint(entry);
      if (checkpoint !== undefined) since = Math.min(since, checkpoint);
    }
    return since;
  }
  async #reconcileSinks(
    position: CompanionEventLease | CompanionEventBatch,
  ): Promise<void> {
    for (const entry of [...this.#sinks.values()]) {
      let checkpoint = await this.#sinkCheckpoint(entry);
      if (checkpoint === undefined) continue;
      if (checkpoint < position.ackedSequence) {
        await this.#withSink(entry, (sink, tools) =>
          sink.gap(position.ackedSequence, "upstream_already_consumed", tools),
        );
        checkpoint = await this.#sinkCheckpoint(entry);
      }
      if (
        checkpoint !== undefined &&
        checkpoint < position.droppedBeforeSequence
      )
        await this.#withSink(entry, (sink, tools) =>
          sink.gap(
            position.droppedBeforeSequence,
            position.droppedReason,
            tools,
          ),
        );
    }
  }
  async #observeSinks(event: ExtensionEvent): Promise<void> {
    for (const entry of [...this.#sinks.values()]) {
      const checkpoint = await this.#sinkCheckpoint(entry);
      if (checkpoint !== undefined && event.sequence > checkpoint)
        await this.#withSink(entry, (sink, tools) =>
          sink.observe(structuredClone(event), tools),
        );
    }
  }
  async #sinksReadyForAck(): Promise<number | undefined> {
    const revision = this.#sinkRevision;
    for (const entry of [...this.#sinks.values()]) {
      if (!entry.sink) return undefined;
      const checkpoint = await this.#sinkCheckpoint(entry);
      if (checkpoint === undefined) continue;
      if (checkpoint < this.#acceptedThrough) return undefined;
      await this.#withSink(entry, (sink, tools) =>
        sink.caughtUp(this.#producedThrough, tools),
      );
      const confirmed = await this.#sinkCheckpoint(entry);
      if (confirmed !== undefined && confirmed < this.#acceptedThrough)
        return undefined;
    }
    return revision === this.#sinkRevision ? revision : undefined;
  }
  status(): JsonObject {
    return {
      state: this.#state,
      acceptedThroughSequence: this.#acceptedThrough,
      producedThroughSequence: this.#producedThrough,
      ...(this.sourceId ? { sourceId: this.sourceId } : {}),
      ...(this.#lastErrorCode ? { lastErrorCode: this.#lastErrorCode } : {}),
    };
  }

  start(): Promise<void> {
    this.#starting ??= Promise.resolve().then(() => this.#start());
    return this.#starting;
  }
  async #start(): Promise<void> {
    this.#controller.signal.throwIfAborted();
    this.#claimAttempted = true;
    const started = this.now();
    const claim = await this.session.claimEventLease(
      { streamId: this.identity.streamId, claimId: this.#claimId },
      this.#context(),
    );
    if (!claim.active) protocolFailure();
    if (
      claim.streamId !== this.identity.streamId ||
      claim.nextSequence < this.#acceptedThrough
    )
      protocolFailure();
    this.#lease = claim;
    this.#confirmLease(started, claim.remainingMs, claim);
    await this.#checkpoint();
    this.#controller.signal.throwIfAborted();
    this.#setState("active");
    // Ready means the claimed producer can run; importing its backlog is independent of the originating Run.
    this.#loop = Promise.resolve().then(() => this.#run());
  }

  #context(): MobileCallContext {
    const publisher = this.#publisher;
    if (!publisher)
      throw new MobileError(
        "MOBILE_EVENT_SOURCE_UNAVAILABLE",
        "The event publisher has not been registered.",
      );
    return {
      signal: this.#controller.signal,
      deadline: Date.now() + 15000,
      authorize: (target) => {
        this.#controller.signal.throwIfAborted();
        publisher.authorize(target);
      },
    };
  }
  #confirmLease(
    started: number,
    remainingMs: number,
    position: CompanionEventLease | CompanionEventBatch,
  ): void {
    if (
      position.streamId !== this.identity.streamId ||
      position.nextSequence < this.#producedThrough ||
      !Number.isSafeInteger(remainingMs) ||
      remainingMs < 0 ||
      remainingMs > 60000
    )
      protocolFailure();
    this.#producedThrough = position.nextSequence;
    this.#nativeAckThrough = Math.max(
      this.#nativeAckThrough,
      position.ackedSequence,
    );
    // Request start is a lower bound; response latency never gives the lease extra lifetime.
    this.#leaseDeadline = started + remainingMs;
    this.#leaseRenewAt = Math.min(started + 20000, this.#leaseDeadline - 30000);
  }
  async #renewIfNeeded(): Promise<void> {
    this.#controller.signal.throwIfAborted();
    if (this.now() < this.#leaseRenewAt) return;
    const lease = this.#lease!;
    const started = this.now();
    const renewed = await this.session.renewEventLease(
      { streamId: this.identity.streamId, leaseId: lease.leaseId },
      this.#context(),
    );
    if (renewed.leaseId !== lease.leaseId || renewed.claimId !== this.#claimId)
      protocolFailure();
    this.#lease = renewed;
    this.#confirmLease(started, renewed.remainingMs, renewed);
    await this.#publishCheckpoint();
    if (this.now() >= this.#leaseDeadline) {
      throw new MobileError(
        "MOBILE_EVENT_LEASE_EXPIRED",
        "The event lease could not be confirmed before its conservative expiry.",
      );
    }
  }
  async #checkpoint(): Promise<void> {
    await this.#renewIfNeeded();
    await this.#publishCheckpoint();
    if (this.now() >= this.#leaseDeadline) {
      throw new MobileError(
        "MOBILE_EVENT_LEASE_EXPIRED",
        "The event lease expired while reporting its upstream checkpoint.",
      );
    }
  }
  async #publishCheckpoint(): Promise<void> {
    if (this.#reportedProduced === this.#producedThrough) return;
    const through = this.#producedThrough;
    await this.#publisher!.checkpoint({
      producedThroughSequence: through,
    });
    this.#reportedProduced = through;
    this.#controller.signal.throwIfAborted();
  }
  #setState(
    state: AndroidEventSourceState,
    error?: unknown,
    cleanup = false,
  ): void {
    this.#state = state;
    this.#lastErrorCode = error === undefined ? undefined : codeOf(error);
    try {
      this.#report?.(this.status());
    } catch (cause) {
      if (!cleanup) throw cause;
    }
  }
  async #commit(commit: Commit): Promise<void> {
    this.#pending = commit;
    await this.#retryCommit();
  }
  async #retryCommit(): Promise<void> {
    const commit = this.#pending;
    if (!commit) return;
    this.#controller.signal.throwIfAborted();
    await this.#checkpoint();
    const publisher = this.#publisher!;
    const receipt: EventReceipt =
      commit.kind === "event"
        ? await publisher.publish(commit.input)
        : await publisher.reportGap(commit.input);
    if (
      (receipt.status !== "accepted" && receipt.status !== "duplicate") ||
      !Number.isSafeInteger(receipt.acceptedThroughSequence) ||
      receipt.acceptedThroughSequence < commit.through
    )
      protocolFailure();
    // The receipt may describe a higher Core checkpoint; verify this pump's observed items before advancing over them.
    this.#acceptedThrough = commit.through;
    this.#pending = undefined;
    this.#controller.signal.throwIfAborted();
  }
  async #gap(toSequence: number, reason: EventGap["reason"]): Promise<void> {
    if (toSequence <= this.#acceptedThrough) return;
    await this.#commit({
      kind: "gap",
      input: { fromSequence: this.#acceptedThrough + 1, toSequence, reason },
      through: toSequence,
    });
  }
  async #reconcile(
    position: CompanionEventLease | CompanionEventBatch,
  ): Promise<void> {
    if (
      position.streamId !== this.identity.streamId ||
      this.#acceptedThrough > position.nextSequence
    )
      protocolFailure();
    await this.#gap(position.ackedSequence, "upstream_already_consumed");
    await this.#gap(position.droppedBeforeSequence, position.droppedReason);
    if (
      this.#sinks.size === 0 &&
      position.ackedSequence < this.#acceptedThrough
    )
      await this.#ack();
  }
  async #ack(): Promise<void> {
    if (
      this.#sinks.size === 0 &&
      this.#nativeAckThrough >= this.#acceptedThrough
    )
      return;
    await this.#checkpoint();
    const sinkRevision = await this.#sinksReadyForAck();
    if (
      sinkRevision === undefined ||
      this.#nativeAckThrough >= this.#acceptedThrough
    )
      return;
    await this.#atAckBoundary(async () => {
      if (
        sinkRevision !== this.#sinkRevision ||
        [...this.#sinks.values()].some((entry) => !entry.sink)
      )
        return;
      if (this.#nativeAckThrough >= this.#acceptedThrough) return;
      this.#controller.signal.throwIfAborted();
      const lease = this.#lease!;
      const through = this.#acceptedThrough;
      const result = await this.session.acknowledgeEventLease(
        {
          streamId: this.identity.streamId,
          leaseId: lease.leaseId,
          sequence: through,
        },
        this.#context(),
      );
      if (
        result.streamId !== this.identity.streamId ||
        result.ackedSequence !== through
      )
        protocolFailure();
      this.#nativeAckThrough = result.ackedSequence;
      this.#controller.signal.throwIfAborted();
    }, this.#context());
  }
  async #read(): Promise<void> {
    // Preserve the original operation across an unknown commit; a newer Native floor must not widen its gap retry.
    await this.#retryCommit();
    await this.#renewIfNeeded();
    const sinceSequence = await this.#pollSince();
    const lease = this.#lease!;
    const started = this.now();
    const batch = await this.session.pollEventLease(
      {
        streamId: this.identity.streamId,
        leaseId: lease.leaseId,
        sinceSequence,
      },
      this.#context(),
    );
    this.#confirmLease(started, 60000, batch);
    // Publish the observed upstream high-water mark before importing its backlog.
    await this.#checkpoint();
    await this.#reconcile(batch);
    await this.#reconcileSinks(batch);
    for (const event of batch.events) {
      if (!Object.hasOwn(androidEventTypes, event.type)) protocolFailure();
      const input: ExtensionEvent = {
        eventId: event.eventId,
        sequence: event.sequence,
        type: event.type,
        occurredAt: event.occurredAt,
        data: structuredClone(event.payload) as JsonObject,
      };
      if (event.sequence > this.#acceptedThrough) {
        if (event.sequence !== this.#acceptedThrough + 1) protocolFailure();
        await this.#commit({ kind: "event", through: event.sequence, input });
      }
      await this.#observeSinks(input);
    }
    if (this.#acceptedThrough !== batch.nextSequence) protocolFailure();
    await this.#checkpoint();
    if (this.#sinks.size > 0 || this.#nativeAckThrough < this.#acceptedThrough)
      await this.#ack();
  }
  async #run(): Promise<void> {
    let waitMs = 0;
    let unknownFailures = 0;
    while (!this.#controller.signal.aborted) {
      try {
        await delay(waitMs, undefined, { signal: this.#controller.signal });
      } catch {
        return;
      }
      try {
        await this.#read();
        this.#setState("active");
        waitMs = 500;
        unknownFailures = 0;
      } catch (error) {
        if (this.#controller.signal.aborted) return;
        const code = codeOf(error);
        const temporary =
          code === "event_queue_full" ||
          code === "event_source_unavailable" ||
          code === "MOBILE_TRIGGER_DERIVATION_PAUSED";
        unknownFailures = temporary ? 0 : unknownFailures + 1;
        if (
          permanentEventFailures.has(code) ||
          code.startsWith("invalid_event_") ||
          unknownFailures >= 3
        ) {
          // Unknown commits retain their exact identity for a bounded retry; a new publisher can recover Core's durable checkpoint.
          this.#setState("unavailable", error, true);
          queueMicrotask(() => {
            void this.dispose().catch(() => {});
          });
          return;
        }
        this.#setState("paused", error, true);
        waitMs = Math.min(Math.max(waitMs * 2, 1000), 15000);
      }
    }
  }

  dispose(): Promise<void> {
    if (this.#state === "closed") return Promise.resolve();
    if (this.#stopping) return this.#stopping;
    const stopping = Promise.resolve().then(() => this.#stop());
    this.#stopping = stopping;
    void stopping.catch(() => {
      if (this.#stopping === stopping) this.#stopping = undefined;
    });
    return stopping;
  }
  async #stop(): Promise<void> {
    this.#controller.abort();
    // Each derived producer remains an independently registered Core resource.
    // Notify it before joining the current loop so its own cancellation can settle an in-flight hook.
    const sinks = [...this.#sinks.values()];
    const sinkClosures = Promise.allSettled(
      sinks.map(async (entry) => {
        await entry.sink?.rawClosed?.();
        await this.#releaseSink(entry);
      }),
    );
    const diagnostic = () =>
      this.#lastErrorCode ? { code: this.#lastErrorCode } : undefined;
    this.#setState("unavailable", diagnostic(), true);
    await this.#starting?.catch(() => {});
    await this.#loop?.catch(() => {});
    await sinkClosures;
    for (const entry of [...this.#sinks.values()])
      await this.#releaseSink(entry);
    try {
      if (this.#claimAttempted && !this.session.eventSourceClosed) {
        // Capability cleanup only: it cannot poll or ACK, and never retains a revoked business authorization.
        const cleanup = { deadline: Date.now() + 15000 };
        const claim = await this.session.claimEventLease(
          {
            streamId: this.identity.streamId,
            claimId: this.#claimId,
            lookupOnly: true,
            cancelIfAbsent: true,
          },
          cleanup,
        );
        if (claim.active) {
          await this.session.releaseEventLease(
            { streamId: this.identity.streamId, leaseId: claim.leaseId },
            cleanup,
          );
        } else if (!claim.cancelled) protocolFailure();
      }
    } catch (error) {
      if (
        codeOf(error) !== "MOBILE_COMPANION_PAIRING_REQUIRED" &&
        !this.session.eventSourceClosed
      ) {
        this.#setState("unavailable", error, true);
        throw new MobileError(
          "MOBILE_CLOSE_FAILED",
          "The Android event lease cleanup remains unconfirmed.",
          { effect: "unknown", cause: error },
        );
      }
    }
    this.#lease = undefined;
    this.#pending = undefined;
    this.#detach?.();
    this.#setState("closed", diagnostic(), true);
    this.#closure.resolve();
  }
}
