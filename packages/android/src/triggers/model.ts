import { createHash, randomUUID } from "node:crypto";
import { MobileError } from "../core/errors.js";
import { assertNonSensitiveSummary } from "../knowledge/memory.js";
import { plainObject } from "../knowledge/storage.js";

export const triggerLimits = Object.freeze({
  rules: 8,
  history: 512,
  pending: 128,
  sources: 64,
  logicalBytes: 2 * 1024 * 1024,
  coreProfileActiveSources: 16,
  coreProfileTotalSources: 64,
});
export const triggerDeviceEventTypes = Object.freeze([
  "app.entered",
  "app.exited",
  "battery.low",
  "battery.okay",
  "battery.levelChanged",
  "power.connected",
  "power.disconnected",
  "user.present",
  "network.connected",
  "network.disconnected",
  "network.typeChanged",
  "notification.posted",
  "notification.removed",
] as const);
export interface TriggerRuleInput {
  id?: string;
  name: string;
  source: "device.event";
  /** Untrusted operation notes. Never executed or included in trigger.fired. */
  promptTemplate: string;
  config: {
    eventType: (typeof triggerDeviceEventTypes)[number];
    appId?: string;
  };
}
export interface TriggerRule extends TriggerRuleInput {
  id: string;
  revision: number;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}
export interface TriggerInputEvent {
  eventId: string;
  sequence: number;
  type: string;
  occurredAt: number;
  data: Record<string, unknown>;
}
export interface TriggerFiredEvent {
  eventId: string;
  sequence: number;
  type: "trigger.fired";
  occurredAt: number;
  data: {
    ruleId: string;
    revision: number;
    runId: string;
    inputEventId: string;
    inputSequence: number;
    inputType: string;
  };
}
export interface TriggerRun {
  id: string;
  ruleId: string;
  revision: number;
  status: "pending" | "accepted" | "tested";
  createdAt: number;
  sourceId?: string;
  sequence?: number;
  inputEventId?: string;
  inputSequence?: number;
  inputType?: string;
}
export interface TriggerActivation {
  ruleId: string;
  revision: number;
  /** These IDs come from actual Core publishers, never from model parameters. */
  sourceId: string;
  inputSourceId: string;
  afterSequence: number;
  acceptedThroughSequence: number;
}

export function triggerFailure(code: string, message: string): never {
  throw new MobileError(code, message);
}
export function triggerSequence(value: unknown, positive = false): number {
  if (!Number.isSafeInteger(value) || Number(value) < (positive ? 1 : 0))
    triggerFailure(
      "MOBILE_INVALID_ARGUMENT",
      "A trigger sequence or revision is invalid.",
    );
  return Number(value);
}
export function triggerRuleId(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
      value,
    )
  )
    triggerFailure(
      "MOBILE_INVALID_ARGUMENT",
      "Trigger rule IDs must be canonical UUIDs.",
    );
  return value;
}
export function triggerSourceId(value: unknown): string {
  if (typeof value !== "string" || !/^esrc_[0-9a-f]{64}$/.test(value))
    triggerFailure(
      "MOBILE_INVALID_ARGUMENT",
      "A trigger requires an actual Core source identity.",
    );
  return value;
}
export function triggerSourceKey(
  installationId: string,
  streamId: string,
  rule: Pick<TriggerRule, "id" | "revision">,
  inputSourceId: string,
): string {
  triggerRuleId(installationId);
  triggerRuleId(streamId);
  triggerSourceId(inputSourceId);
  triggerRuleId(rule.id);
  triggerSequence(rule.revision, true);
  const key = `trigger:${installationId}:${streamId}:${rule.id}:${rule.revision}:${inputSourceId}`;
  if (Buffer.byteLength(key) > 256)
    triggerFailure(
      "MOBILE_INVALID_ARGUMENT",
      "The trigger source key is too long.",
    );
  return key;
}
function fields(input: Record<string, unknown>, allowed: readonly string[]) {
  if (Object.keys(input).some((key) => !allowed.includes(key)))
    triggerFailure(
      "MOBILE_INVALID_ARGUMENT",
      "The trigger has unsupported fields.",
    );
}
export function validateTriggerRule(
  input: TriggerRuleInput,
): TriggerRuleInput & { id: string } {
  if (!plainObject(input))
    triggerFailure(
      "MOBILE_INVALID_ARGUMENT",
      "A trigger rule must be an object.",
    );
  fields(input, ["id", "name", "source", "promptTemplate", "config"]);
  const id = input.id === undefined ? randomUUID() : triggerRuleId(input.id);
  if (input.source !== "device.event")
    triggerFailure(
      "MOBILE_CAPABILITY_UNAVAILABLE",
      "Native persistent time sources are not implemented in this revision.",
    );
  if (
    typeof input.name !== "string" ||
    !input.name.trim() ||
    Buffer.byteLength(input.name) > 128 ||
    !input.name.isWellFormed() ||
    /[\0\r\n]/.test(input.name)
  )
    triggerFailure(
      "MOBILE_INVALID_ARGUMENT",
      "A trigger needs a bounded nonempty name.",
    );
  assertNonSensitiveSummary(input.promptTemplate);
  if (!input.promptTemplate.isWellFormed() || !plainObject(input.config))
    triggerFailure(
      "MOBILE_INVALID_ARGUMENT",
      "A trigger configuration is invalid.",
    );
  fields(input.config, ["eventType", "appId"]);
  if (!triggerDeviceEventTypes.includes(input.config.eventType))
    triggerFailure(
      "MOBILE_INVALID_ARGUMENT",
      "This device event is not supported by trigger matching.",
    );
  const appId = input.config.appId;
  if (
    appId !== undefined &&
    (typeof appId !== "string" ||
      !/^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)*$/.test(appId) ||
      appId.length > 255 ||
      ![
        "app.entered",
        "app.exited",
        "notification.posted",
        "notification.removed",
      ].includes(input.config.eventType))
  )
    triggerFailure(
      "MOBILE_INVALID_ARGUMENT",
      "An App filter requires an App or notification event and a valid package name.",
    );
  return {
    id,
    name: input.name,
    source: "device.event",
    promptTemplate: input.promptTemplate,
    config: {
      eventType: input.config.eventType,
      ...(appId === undefined ? {} : { appId }),
    },
  };
}
export function validateTriggerEvent(
  event: TriggerInputEvent,
): TriggerInputEvent {
  if (
    !plainObject(event) ||
    Object.keys(event).some(
      (key) =>
        !["eventId", "sequence", "type", "occurredAt", "data"].includes(key),
    ) ||
    typeof event.eventId !== "string" ||
    !/^[A-Za-z0-9_.:-]{1,256}$/.test(event.eventId) ||
    typeof event.type !== "string" ||
    !/^[A-Za-z][A-Za-z0-9_.-]{0,127}$/.test(event.type) ||
    !plainObject(event.data)
  )
    triggerFailure(
      "MOBILE_INVALID_ARGUMENT",
      "The trigger input event is invalid.",
    );
  triggerSequence(event.sequence, true);
  triggerSequence(event.occurredAt);
  // Only the fields used for finite matching are retained. The caller's raw payload is never stored.
  const packageName = event.data.packageName;
  if (
    packageName !== undefined &&
    (typeof packageName !== "string" ||
      !packageName.isWellFormed() ||
      [...packageName].length > 1024)
  )
    triggerFailure(
      "MOBILE_INVALID_ARGUMENT",
      "The trigger event App metadata is invalid.",
    );
  return {
    eventId: event.eventId,
    sequence: event.sequence,
    type: event.type,
    occurredAt: event.occurredAt,
    data: packageName === undefined ? {} : { packageName },
  };
}
export function triggerEventDigest(event: TriggerInputEvent): string {
  return createHash("sha256")
    .update(JSON.stringify(validateTriggerEvent(event)))
    .digest("hex");
}
export function triggerMatches(
  rule: TriggerRule,
  event: TriggerInputEvent,
): boolean {
  return (
    rule.config.eventType === event.type &&
    (rule.config.appId === undefined ||
      rule.config.appId === event.data.packageName)
  );
}
export const triggerCatalog = Object.freeze({
  schemaVersion: 1,
  eventTypes: triggerDeviceEventTypes,
  triggerSources: Object.freeze(["device.event"]),
  outputEventType: "trigger.fired",
  timeSources: "not_implemented",
  limits: triggerLimits,
  activation: "explicit_current_publisher_required",
  revisionChangesRequireGoalRebinding: true,
});
