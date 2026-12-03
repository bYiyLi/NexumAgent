import type {
  EventPublisher,
  EventTypeDefinition,
  ExtensionEvent,
  ExtensionHost,
  Invocation,
  JsonObject,
  ManagedResource,
  ResourceRef,
} from "@nexum-hub/sdk";
import { assertActive, MobileError } from "../core/errors.js";
import type { MobileCallContext } from "../core/types.js";
import {
  AndroidTriggerStore,
  type TriggerActivationCleanup,
} from "../triggers/store.js";
import {
  triggerDeviceEventTypes,
  triggerSourceKey,
  type TriggerRule,
} from "../triggers/model.js";
import type {
  AndroidEventPump,
  AndroidEventSink,
  AndroidEventSinkReservation,
  AndroidEventSinkTools,
} from "./event-source.js";

const uuid = { type: "string", pattern: "^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$" };
const sequence = { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER };

/** Device input loss is reported by the resource's inputLostCount; it is not an invented output sequence gap. */
export const androidTriggerEventTypes: Readonly<Record<string, EventTypeDefinition>> = Object.freeze({
  "trigger.fired": {
    description: "已获权 Android 规则匹配的元数据；不包含提示正文或执行指令。",
    schemaDialect: "draft7",
    inputSchema: {
      type: "object",
      properties: {
        ruleId: uuid, revision: sequence, runId: uuid,
        inputEventId: { type: "string", minLength: 1, maxLength: 256, pattern: "^[A-Za-z0-9_.:-]+$" },
        inputSequence: sequence,
        inputType: { enum: [...triggerDeviceEventTypes] },
      },
      required: ["ruleId", "revision", "runId", "inputEventId", "inputSequence", "inputType"],
      additionalProperties: false,
    },
  },
});

function codeOf(error: unknown): string {
  if (error instanceof Error && "code" in error && typeof error.code === "string" && /^[A-Za-z][A-Za-z0-9_]{0,95}$/.test(error.code)) return error.code;
  return "MOBILE_TRIGGER_SOURCE_FAILED";
}
const retireCodes = new Set([
  "forbidden", "event_source_revoked", "event_source_closed", "extension_unavailable",
  "source_authority_revoked", "MOBILE_TRIGGER_SOURCE_INACTIVE", "MOBILE_TRIGGER_REVISION_STALE",
  "MOBILE_TRIGGER_CHECKPOINT_MISMATCH", "MOBILE_TRIGGER_RECEIPT_INVALID", "invalid_arguments",
  "invalid_extension_event", "invalid_event_catalog",
]);
type TriggerSourceState = "unavailable" | "active" | "paused" | "closed";

/** One rule's actual Core publisher. It never owns the shared raw Native lease. */
export class AndroidTriggerSource implements ManagedResource, AndroidEventSink {
  readonly #closure = Promise.withResolvers<void>();
  readonly closed = this.#closure.promise;
  readonly #controller = new AbortController();
  readonly rule: TriggerRule;
  #publisher?: EventPublisher;
  #reservation?: AndroidEventSinkReservation;
  #cleanup?: TriggerActivationCleanup;
  #detach?: () => void;
  #report?: (details: JsonObject) => void;
  #tail: Promise<void> = Promise.resolve();
  #stopping?: Promise<void>;
  #state: TriggerSourceState = "unavailable";
  #lastError?: string;
  #inputThrough = 0;
  #inputLost = 0;
  #produced = 0;
  #accepted = 0;
  #caughtUp = false;
  #reportedProduced?: number;

  constructor(readonly store: AndroidTriggerStore, rule: TriggerRule) {
    this.rule = structuredClone(rule);
  }
  get sourceId(): string | undefined { return this.#publisher?.sourceId; }
  status(): JsonObject {
    return {
      state: this.#state, ruleId: this.rule.id, revision: this.rule.revision,
      ...(this.sourceId ? { sourceId: this.sourceId } : {}),
      inputThroughSequence: this.#inputThrough, inputLostCount: this.#inputLost,
      producedThroughSequence: this.#produced, acceptedThroughSequence: this.#accepted,
      caughtUp: this.#caughtUp,
      ...(this.#lastError ? { lastErrorCode: this.#lastError } : {}),
    };
  }
  bind(publisher: EventPublisher, reservation: AndroidEventSinkReservation,
    signal: AbortSignal, report: (details: JsonObject) => void): void {
    if (this.#publisher || this.#controller.signal.aborted)
      throw new MobileError("MOBILE_TRIGGER_SOURCE_INACTIVE", "The trigger resource cannot be bound again.");
    if (!/^esrc_[a-f0-9]{64}$/.test(publisher.sourceId) || !Number.isSafeInteger(publisher.acceptedThroughSequence) || publisher.acceptedThroughSequence < 0)
      throw new MobileError("MOBILE_PROTOCOL_ERROR", "Core did not return a valid trigger publisher.");
    this.#publisher = publisher;
    this.#reservation = reservation;
    this.#report = report;
    const stop = () => { void this.dispose().catch(() => {}); };
    signal.addEventListener("abort", stop, { once: true });
    this.#detach = () => signal.removeEventListener("abort", stop);
    if (signal.aborted) stop();
  }
  #context(): MobileCallContext {
    const publisher = this.#publisher;
    if (!publisher) throw new MobileError("MOBILE_TRIGGER_SOURCE_INACTIVE", "The actual trigger publisher is unavailable.");
    return {
      signal: this.#controller.signal,
      deadline: Date.now() + 15000,
      authorize: (target) => {
        this.#controller.signal.throwIfAborted();
        publisher.authorize(target);
      },
    };
  }
  #stateChanged(state: TriggerSourceState, error?: unknown): void {
    this.#state = state;
    this.#lastError = error === undefined ? undefined : codeOf(error);
    try { this.#report?.(this.status()); } catch { /* Diagnostics are not lifecycle proof. */ }
  }
  #serial<T>(task: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(async () => {
      this.#controller.signal.throwIfAborted();
      return await task();
    });
    this.#tail = result.then(() => {}, () => {});
    return result;
  }
  /** Initialization is bounded; backlog recovery runs in the raw pump after handoff. */
  async start(): Promise<void> {
    await this.#serial(async () => {
      const reservation = this.#reservation, publisher = this.#publisher;
      if (!reservation || !publisher)
        throw new MobileError("MOBILE_TRIGGER_SOURCE_INACTIVE", "Register and reserve the actual producers first.");
      this.#cleanup = await this.store.activate({
        ruleId: this.rule.id, revision: this.rule.revision, sourceId: publisher.sourceId,
        inputSourceId: reservation.inputSourceId, afterSequence: reservation.observedThroughSequence,
        acceptedThroughSequence: publisher.acceptedThroughSequence,
      }, this.#context(), cleanup => { this.#cleanup = cleanup; });
      this.#controller.signal.throwIfAborted();
      await reservation.attach(this);
      this.#stateChanged("active");
    });
  }
  async #failure(error: unknown): Promise<never> {
    if (this.#controller.signal.aborted || retireCodes.has(codeOf(error))) {
      this.#stateChanged("unavailable", error);
      await this.dispose();
      throw new MobileError("MOBILE_TRIGGER_SOURCE_RETIRED", "The derived trigger source stopped; the raw device source remains independent.");
    }
    this.#caughtUp = false;
    this.#stateChanged("paused", error);
    throw new MobileError("MOBILE_TRIGGER_DERIVATION_PAUSED", "Trigger derivation remains unconfirmed; the Native prefix must not be acknowledged.", { effect: "unknown" });
  }
  async #sink<T>(task: () => Promise<T>): Promise<T> {
    try { return await this.#serial(task); } catch (error) { return await this.#failure(error); }
  }
  async #readInput(): Promise<number> {
    const input = await this.store.inputCheckpoint(this.sourceId!, this.#context());
    this.#inputThrough = input.throughSequence;
    this.#inputLost = input.lostCount;
    return input.throughSequence;
  }
  inputCheckpoint(): Promise<number> {
    return this.#sink(async () => {
      await this.store.assertActivationCurrent(this.sourceId!, this.#context());
      return await this.#readInput();
    });
  }
  async #drain(tools: AndroidEventSinkTools): Promise<void> {
    await tools.confirmLease();
    await this.store.assertActivationCurrent(this.sourceId!, this.#context());
    const pending = await this.store.pending(this.sourceId!, this.#context());
    for (const event of pending) {
      await tools.confirmLease();
      this.#controller.signal.throwIfAborted();
      const receipt = await this.#publisher!.publish(event);
      this.#controller.signal.throwIfAborted();
      await this.store.accepted(this.sourceId!, {
        sequence: event.sequence, eventId: event.eventId,
        status: receipt.status, acceptedThroughSequence: receipt.acceptedThroughSequence,
      }, this.#context());
    }
    const output = await this.store.outputCheckpoint(this.sourceId!, this.#context());
    this.#produced = output.producedThroughSequence;
    this.#accepted = output.acceptedThroughSequence;
  }
  async #checkpoint(tools: AndroidEventSinkTools): Promise<void> {
    await tools.confirmLease();
    await this.#readInput();
    this.#caughtUp = this.#inputThrough >= tools.observedThroughSequence && this.#accepted === this.#produced;
    if (this.#caughtUp && this.#reportedProduced !== this.#produced) {
      await this.#publisher!.checkpoint({ producedThroughSequence: this.#produced });
      this.#controller.signal.throwIfAborted();
      this.#reportedProduced = this.#produced;
    }
    this.#stateChanged("active");
  }
  observe(event: ExtensionEvent, tools: AndroidEventSinkTools): Promise<void> {
    return this.#sink(async () => {
      await this.#drain(tools);
      await tools.confirmLease();
      const result = await this.store.observe(this.sourceId!, event, this.#context());
      this.#inputThrough = result.throughSequence;
      await this.#drain(tools);
      await this.#checkpoint(tools);
    });
  }
  gap(through: number, reason: Parameters<AndroidEventSink["gap"]>[1], tools: AndroidEventSinkTools): Promise<void> {
    return this.#sink(async () => {
      await this.#drain(tools);
      await tools.confirmLease();
      await this.store.observeGap({ sourceId: this.sourceId!, throughSequence: through, reason }, this.#context());
      await this.#checkpoint(tools);
    });
  }
  caughtUp(through: number, tools: AndroidEventSinkTools): Promise<void> {
    return this.#sink(async () => {
      await this.#drain(tools);
      const input = await this.#readInput();
      if (input < through)
        throw new MobileError("MOBILE_TRIGGER_INPUT_GAP", "The trigger has not processed the prefix proposed for Native ACK.");
      await this.#checkpoint(tools);
    });
  }
  rawClosed(): Promise<void> { return this.dispose(); }
  dispose(): Promise<void> {
    if (this.#state === "closed") return Promise.resolve();
    if (this.#stopping) return this.#stopping;
    const stopping = this.#stop();
    this.#stopping = stopping;
    void stopping.catch(() => { if (this.#stopping === stopping) this.#stopping = undefined; });
    return stopping;
  }
  async #stop(): Promise<void> {
    this.#controller.abort();
    await this.#tail;
    await this.#reservation?.release();
    try { await this.#cleanup?.dispose(); }
    catch {
      this.#stateChanged("unavailable", { code: "MOBILE_TRIGGER_CLEANUP_UNCONFIRMED" });
      throw new MobileError("MOBILE_TRIGGER_CLEANUP_UNCONFIRMED", "The trigger activation cleanup remains unconfirmed.", { effect: "unknown" });
    }
    this.#detach?.();
    this.#stateChanged("closed");
    this.#closure.resolve();
  }
}

export interface StartAndroidTriggerSourceInput {
  host: Pick<ExtensionHost, "events" | "signal">;
  call: Pick<Invocation, "resources">;
  context: MobileCallContext;
  pump: AndroidEventPump;
  store: AndroidTriggerStore;
  rule: TriggerRule;
  report?: (details: JsonObject) => void;
}
/** Only Root's business service calls this with its actual pump, Store and current Invocation. */
export async function startAndroidTriggerSource(input: StartAndroidTriggerSourceInput): Promise<ResourceRef<AndroidTriggerSource>> {
  assertActive(input.context);
  if (!input.host.events)
    throw new MobileError("MOBILE_CAPABILITY_UNAVAILABLE", "The current Host does not provide managed trigger publishers.");
  const source = new AndroidTriggerSource(input.store, input.rule);
  const ref = await input.call.resources.register({ kind: "android-trigger-source", value: source });
  let reservation: AndroidEventSinkReservation | undefined;
  try {
    assertActive(input.context);
    reservation = await input.pump.reserveSink(input.context);
    const publisher = await input.host.events.register({
      key: triggerSourceKey(input.pump.identity.installationId, input.pump.identity.streamId, input.rule, reservation.inputSourceId),
      resourceId: ref.id, eventTypes: Object.keys(androidTriggerEventTypes),
      backgroundTargets: input.store.backgroundTargets(),
    });
    source.bind(publisher, reservation, AbortSignal.any([ref.signal, input.host.signal]),
      details => { ref.report(details); input.report?.(details); });
    await source.start();
    assertActive(input.context);
    ref.signal.throwIfAborted();
    await input.call.resources.handoff(ref.id);
    return ref;
  } catch (error) {
    await source.dispose().catch(() => {});
    await reservation?.release().catch(() => {});
    throw error;
  }
}
