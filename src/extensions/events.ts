import type { JsonObject } from "../contracts/types.js";
import type { SchemaDialect } from "../contracts/validation.js";
import type { AccessTarget } from "./api.js";
import { requireCondition } from "../contracts/errors.js";
import { canonicalJson, isPlainRecord } from "../contracts/json.js";
import { compileMethodSchema } from "../contracts/validation.js";

export interface EventTypeDefinition {
  description: string;
  inputSchema: unknown;
  schemaDialect?: SchemaDialect;
  schemas?: readonly unknown[];
}
export interface EventSourceRegistration {
  key: string;
  resourceId: string;
  eventTypes: readonly string[];
  backgroundTargets: readonly AccessTarget[];
}
export interface ExtensionEvent {
  eventId: string;
  sequence: number;
  type: string;
  occurredAt: number;
  data: JsonObject;
}
export interface EventReceipt {
  receiptId: string;
  status: "accepted" | "duplicate";
  acceptedThroughSequence: number;
}
export interface EventGap {
  fromSequence: number;
  toSequence: number;
  reason:
    | "upstream_retention"
    | "upstream_overflow"
    | "upstream_already_consumed"
    | "upstream_unavailable";
}
export interface EventPublisher {
  readonly sourceId: string;
  readonly acceptedThroughSequence: number;
  authorize(target: AccessTarget): void;
  publish(event: ExtensionEvent): Promise<EventReceipt>;
  reportGap(input: EventGap): Promise<EventReceipt>;
  checkpoint(input: { producedThroughSequence: number }): Promise<void>;
}
export interface EventSourceService {
  register(input: EventSourceRegistration): Promise<EventPublisher>;
}
export interface EventSourceSnapshot {
  sourceId: string;
  streamKeyDigest: string;
  extensionObjectId: string;
  catalogDigest: string;
  approvalRevision: string;
  revision: number;
  state: string;
  eventTypes: readonly string[];
  acceptedThroughSequence: number;
  producedThroughSequence: number;
  caughtUp: boolean;
  retainedFloor: number;
  lossCount: number;
}
export interface EventRecord extends ExtensionEvent {
  receiptId: string;
  sourceId: string;
  acceptedAt: number;
  digest: string;
}
export interface EventPage {
  events: readonly EventRecord[];
  gaps: readonly EventGap[];
  nextCursor?: string;
  /** Only this returned cursor may advance the caller's consumption position. */
  ackCursor?: string;
  retainedFloor: number;
  lossCount: number;
}
export interface EventConsumerService {
  readonly sources: { list(): Promise<readonly EventSourceSnapshot[]> };
  poll(input: {
    sourceId: string;
    cursor?: string;
    limit?: number;
  }): Promise<EventPage>;
  ack(input: { sourceId: string; cursor: string }): Promise<void>;
}

/** Core-only bindings. They are never passed to extension factories. */
export interface EventSourceBinding {
  readonly sourceInstanceId: string;
  readonly signal: AbortSignal;
  assertCurrent(): void;
}
export interface EventConsumerBinding extends EventSourceBinding {
  readonly runId: string;
}
export interface RegistryEventServices {
  source(binding: EventSourceBinding): EventSourceService;
  consumer(binding: EventConsumerBinding): EventConsumerService;
}

const eventName = /^[A-Za-z][A-Za-z0-9_.-]{0,127}$/;
const text = (value: unknown, bytes = 256): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  Buffer.byteLength(value) <= bytes &&
  !/[\0\r\n]/.test(value);
function frozen<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) frozen(child);
    Object.freeze(value);
  }
  return value;
}
export function eventJSON<T>(value: T, maxBytes: number): T {
  const fixed = JSON.parse(canonicalJson(value, maxBytes)) as T;
  const wellFormed = (input: unknown): void => {
    if (typeof input === "string")
      requireCondition(
        input.isWellFormed(),
        "invalid_extension_event",
        "Event JSON strings must contain valid Unicode scalar values.",
      );
    else if (input && typeof input === "object")
      for (const [key, child] of Object.entries(input)) {
        requireCondition(
          key.isWellFormed(),
          "invalid_extension_event",
          "Event JSON object keys must contain valid Unicode scalar values.",
        );
        wellFormed(child);
      }
  };
  wellFormed(fixed);
  return frozen(fixed);
}
function fields(
  value: Record<string, unknown>,
  names: readonly string[],
): void {
  requireCondition(
    Object.keys(value).every((key) => names.includes(key)),
    "invalid_extension_event",
    "Event data contains an unknown field.",
  );
}

/** Validate and freeze the declaration before either Core or a guest uses it. */
export function compileEventCatalog(value: unknown): {
  readonly definitions: Readonly<Record<string, EventTypeDefinition>>;
  validate(event: unknown): ExtensionEvent;
} {
  const input = value === undefined ? {} : value;
  requireCondition(
    isPlainRecord(input) && Object.keys(input).length <= 32,
    "invalid_event_catalog",
    "An event catalog needs at most 32 declared types.",
  );
  const definitions = eventJSON(input, 64 * 1024) as unknown as Readonly<
    Record<string, EventTypeDefinition>
  >;
  const validators = new Map<string, (value: unknown) => void>();
  for (const [name, definition] of Object.entries(definitions)) {
    requireCondition(
      eventName.test(name) &&
        isPlainRecord(definition) &&
        typeof definition.description === "string" &&
        definition.description.trim().length > 0 &&
        Buffer.byteLength(definition.description) <= 4096 &&
        !definition.description.includes("\0") &&
        Object.hasOwn(definition, "inputSchema"),
      "invalid_event_catalog",
      "Every event needs a bounded name, description and Schema.",
    );
    fields(definition as unknown as Record<string, unknown>, [
      "description",
      "inputSchema",
      "schemaDialect",
      "schemas",
    ]);
    validators.set(
      name,
      compileMethodSchema(
        definition.inputSchema,
        definition.schemaDialect,
        definition.schemas,
      ),
    );
  }
  return Object.freeze({
    definitions,
    validate(value: unknown): ExtensionEvent {
      requireCondition(
        isPlainRecord(value),
        "invalid_extension_event",
        "An event must be an explicit JSON object.",
      );
      fields(value, ["eventId", "sequence", "type", "occurredAt", "data"]);
      const fixed = eventJSON(value, 20 * 1024);
      requireCondition(
        text(fixed.eventId) &&
          typeof fixed.type === "string" &&
          validators.has(fixed.type) &&
          Number.isSafeInteger(fixed.sequence) &&
          Number(fixed.sequence) > 0 &&
          Number.isSafeInteger(fixed.occurredAt) &&
          Number(fixed.occurredAt) >= 0 &&
          isPlainRecord(fixed.data),
        "invalid_extension_event",
        "An event needs its declared type, stable identity and sequence.",
      );
      canonicalJson(fixed.data, 16 * 1024);
      validators.get(fixed.type)!(fixed.data);
      return fixed as unknown as ExtensionEvent;
    },
  });
}

export function eventRegistration(
  value: unknown,
  catalog: Readonly<Record<string, EventTypeDefinition>>,
): EventSourceRegistration {
  requireCondition(
    isPlainRecord(value),
    "invalid_event_source",
    "A source needs an explicit registration.",
  );
  fields(value, ["key", "resourceId", "eventTypes", "backgroundTargets"]);
  const fixed = eventJSON(
    value,
    16 * 1024,
  ) as unknown as EventSourceRegistration;
  requireCondition(
    text(fixed.key) &&
      typeof fixed.resourceId === "string" &&
      /^res_[0-9a-f]{32}$/.test(fixed.resourceId) &&
      Array.isArray(fixed.eventTypes) &&
      fixed.eventTypes.length > 0 &&
      fixed.eventTypes.length <= 32 &&
      new Set(fixed.eventTypes).size === fixed.eventTypes.length &&
      fixed.eventTypes.every(
        (name) => typeof name === "string" && Object.hasOwn(catalog, name),
      ) &&
      Array.isArray(fixed.backgroundTargets) &&
      fixed.backgroundTargets.length <= 8,
    "invalid_event_source",
    "A source needs its actual resource, declared types and exact I/O targets.",
  );
  for (const target of fixed.backgroundTargets) eventTarget(target);
  requireCondition(
    new Set(fixed.backgroundTargets.map((target) => canonicalJson(target)))
      .size === fixed.backgroundTargets.length,
    "invalid_event_source",
    "Duplicate background targets are not accepted.",
  );
  return fixed;
}
export function eventTarget(value: unknown): AccessTarget {
  requireCondition(
    isPlainRecord(value),
    "invalid_access_target",
    "An event I/O target must be explicit.",
  );
  fields(value, ["type", "value", "access"]);
  const fixed = eventJSON(value, 8192) as unknown as AccessTarget;
  requireCondition(
    ["path", "url", "resource", "connection"].includes(fixed.type) &&
      text(fixed.value, 4096) &&
      text(fixed.access),
    "invalid_access_target",
    "An event I/O check needs an exact path, URL, resource or connection target.",
  );
  return fixed;
}
