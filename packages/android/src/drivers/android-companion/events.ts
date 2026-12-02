import { MobileError } from "../../core/errors.js";
import type {
  AuthorizationTarget,
  MobileCallContext,
  MobileSession,
} from "../../core/types.js";

export type CompanionEventDropReason =
  "upstream_retention" | "upstream_overflow" | "upstream_unavailable";
export interface CompanionEventIdentity {
  installationId: string;
  streamId: string;
}
export interface CompanionEventPosition {
  streamId: string;
  nextSequence: number;
  ackedSequence: number;
  droppedBeforeSequence: number;
  droppedCount: number;
  droppedReason: CompanionEventDropReason;
  durable: true;
  retentionMs: number;
  capacity: number;
}
export interface CompanionEventRecord {
  eventId: string;
  sequence: number;
  type: string;
  occurredAt: number;
  payload: Record<string, unknown>;
}
export interface CompanionEventBatch extends CompanionEventPosition {
  events: readonly CompanionEventRecord[];
}
export interface CompanionEventLease extends CompanionEventPosition {
  active: true;
  leaseId: string;
  claimId: string;
  leaseTimeoutMs: number;
  remainingMs: number;
}
export interface CompanionEventClaimInput {
  streamId: string;
  claimId: string;
  lookupOnly?: boolean;
  /** Cleanup-only absent cancellation fence; inactive without this is only an observation. */
  cancelIfAbsent?: boolean;
}
export interface CompanionEventLeaseRef {
  streamId: string;
  leaseId: string;
}
export type CompanionEventLeaseLookup =
  | CompanionEventLease
  | {
      active: false;
      streamId: string;
      /** This claim is terminal, not a statement that the whole device has no other lease. */
      cancelled: boolean;
    };
export interface CompanionEventSession extends MobileSession {
  readonly eventSourceClosed: boolean;
  eventSourceIdentity(
    context?: MobileCallContext,
  ): Promise<CompanionEventIdentity>;
  eventSourceTargets(): readonly AuthorizationTarget[];
  claimEventLease(
    input: CompanionEventClaimInput,
    context?: MobileCallContext,
  ): Promise<CompanionEventLeaseLookup>;
  pollEventLease(
    input: CompanionEventLeaseRef & { sinceSequence: number },
    context?: MobileCallContext,
  ): Promise<CompanionEventBatch>;
  acknowledgeEventLease(
    input: CompanionEventLeaseRef & { sequence: number },
    context?: MobileCallContext,
  ): Promise<{ streamId: string; ackedSequence: number }>;
  renewEventLease(
    input: CompanionEventLeaseRef,
    context?: MobileCallContext,
  ): Promise<CompanionEventLease>;
  releaseEventLease(
    input: CompanionEventLeaseRef,
    context?: MobileCallContext,
  ): Promise<{ streamId: string; released: true }>;
}

const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function protocol(): never {
  throw new MobileError(
    "MOBILE_PROTOCOL_ERROR",
    "The Companion returned invalid event journal data.",
  );
}
export function eventUuid(value: unknown): asserts value is string {
  if (typeof value !== "string" || !uuidPattern.test(value))
    throw new MobileError(
      "MOBILE_INVALID_ARGUMENT",
      "Event identities must be canonical UUIDs.",
    );
}
export function eventInput(
  input: unknown,
  keys: readonly string[],
): asserts input is Record<string, unknown> {
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    Object.keys(input).some((key) => !keys.includes(key))
  )
    throw new MobileError(
      "MOBILE_INVALID_ARGUMENT",
      "The event request has unsupported fields.",
    );
}
export function safeEventSequence(value: unknown): asserts value is number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw new MobileError(
      "MOBILE_INVALID_ARGUMENT",
      "Event sequence must be a non-negative safe integer.",
    );
}
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) protocol();
  return value as Record<string, unknown>;
}
function uuid(value: unknown): string {
  if (typeof value !== "string" || !uuidPattern.test(value)) protocol();
  return value;
}
function integer(value: unknown, minimum = 0): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < minimum
  )
    protocol();
  return value;
}
export function parseEventIdentity(value: unknown): CompanionEventIdentity {
  const raw = record(value);
  if (
    !Array.isArray(raw.capabilities) ||
    !raw.capabilities.includes("events.lease")
  )
    throw new MobileError(
      "MOBILE_CAPABILITY_UNAVAILABLE",
      "This Nexum Link does not provide managed event leases.",
    );
  return {
    installationId: uuid(raw.installationId),
    streamId: uuid(raw.eventStreamId),
  };
}
export function parseEventPosition(
  value: unknown,
  expectedStream: string,
): CompanionEventPosition {
  const raw = record(value);
  const streamId = uuid(raw.streamId);
  if (streamId !== expectedStream)
    throw new MobileError(
      "MOBILE_EVENT_STREAM_MISMATCH",
      "The event journal stream changed.",
    );
  const nextSequence = integer(raw.nextSequence);
  const ackedSequence = integer(raw.ackedSequence);
  const droppedBeforeSequence = integer(raw.droppedBeforeSequence);
  const droppedCount = integer(raw.droppedCount);
  if (
    ackedSequence > nextSequence ||
    droppedBeforeSequence > nextSequence ||
    droppedCount > nextSequence ||
    raw.durable !== true ||
    raw.retentionMs !== 86_400_000 ||
    raw.capacity !== 256 ||
    typeof raw.droppedReason !== "string" ||
    ![
      "upstream_retention",
      "upstream_overflow",
      "upstream_unavailable",
    ].includes(raw.droppedReason)
  )
    protocol();
  return {
    streamId,
    nextSequence,
    ackedSequence,
    droppedBeforeSequence,
    droppedCount,
    droppedReason: raw.droppedReason as CompanionEventDropReason,
    durable: true,
    retentionMs: 86_400_000,
    capacity: 256,
  };
}
export function parseEventLease(
  value: unknown,
  expectedStream: string,
  expectedClaim?: string,
): CompanionEventLease {
  const raw = record(value);
  const position = parseEventPosition(raw, expectedStream);
  const leaseId = uuid(raw.leaseId),
    claimId = uuid(raw.claimId);
  const remainingMs = integer(raw.remainingMs);
  if (
    raw.active !== true ||
    raw.leaseTimeoutMs !== 60_000 ||
    remainingMs > 60_000 ||
    (expectedClaim !== undefined && claimId !== expectedClaim)
  )
    protocol();
  return {
    ...position,
    active: true,
    leaseId,
    claimId,
    leaseTimeoutMs: 60_000,
    remainingMs,
  };
}
export function parseEventLeaseLookup(
  value: unknown,
  input: CompanionEventClaimInput,
): CompanionEventLeaseLookup {
  const raw = record(value);
  if (raw.active === true)
    return parseEventLease(raw, input.streamId, input.claimId);
  if (
    raw.active !== false ||
    !input.lookupOnly ||
    uuid(raw.streamId) !== input.streamId ||
    typeof raw.cancelled !== "boolean"
  )
    protocol();
  if (input.cancelIfAbsent && raw.cancelled !== true) protocol();
  return { active: false, streamId: input.streamId, cancelled: raw.cancelled };
}
function jsonData(value: unknown, depth = 0): void {
  if (depth > 16) protocol();
  if (value === null || typeof value === "string" || typeof value === "boolean")
    return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) protocol();
    return;
  }
  if (Array.isArray(value)) {
    if (value.length > 256) protocol();
    for (const entry of value) jsonData(entry, depth + 1);
    return;
  }
  const obj = record(value);
  if (Object.keys(obj).length > 64) protocol();
  for (const entry of Object.values(obj)) jsonData(entry, depth + 1);
}
export function parseEventBatch(
  value: unknown,
  expectedStream: string,
  sinceSequence: number,
): CompanionEventBatch {
  const raw = record(value),
    position = parseEventPosition(raw, expectedStream);
  if (!Array.isArray(raw.events) || raw.events.length > 256) protocol();
  let previous = sinceSequence;
  const events = raw.events.map((entry): CompanionEventRecord => {
    const event = record(entry),
      sequence = integer(event.sequence, 1);
    if (
      sequence <= previous ||
      sequence > position.nextSequence ||
      typeof event.type !== "string" ||
      !/^[a-z][a-zA-Z0-9_.]{0,127}$/.test(event.type)
    )
      protocol();
    previous = sequence;
    const payload = record(event.payload);
    jsonData(payload);
    if (Buffer.byteLength(JSON.stringify(payload), "utf8") > 16 * 1024)
      protocol();
    return {
      sequence,
      eventId: uuid(event.eventId),
      type: event.type,
      occurredAt: integer(event.occurredAt),
      payload,
    };
  });
  return { ...position, events };
}
export function parseEventAck(
  value: unknown,
  expectedStream: string,
): { streamId: string; ackedSequence: number } {
  const raw = record(value);
  if (uuid(raw.streamId) !== expectedStream) protocol();
  return {
    streamId: expectedStream,
    ackedSequence: integer(raw.ackedSequence),
  };
}
export function parseEventRelease(
  value: unknown,
  expectedStream: string,
): { streamId: string; released: true } {
  const raw = record(value);
  if (uuid(raw.streamId) !== expectedStream || raw.released !== true)
    protocol();
  return { streamId: expectedStream, released: true };
}
