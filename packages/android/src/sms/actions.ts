import { createHash, randomUUID } from "node:crypto";
import { inspect, types } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import {
  MobileError,
  assertActive,
  callSignal,
  type MobileEffect,
} from "../core/errors.js";
import type { MobileCallContext, MobileSession } from "../core/types.js";
import {
  readSmsCapabilities,
  type SmsCapabilitySession,
} from "./capabilities.js";
import {
  readSmsSecret,
  smsCredentialRef,
  wellFormedText,
} from "./secretrefs.js";

export interface SmsSendInput {
  credentialRef: string;
  subscriptionId: number;
  deliveryReport?: boolean;
}
export interface SmsListInput {
  box?: "inbox" | "sent" | "draft" | "all";
  limit?: number;
  beforeId?: string;
}
export interface SmsGetInput {
  messageId: string;
}
export type SmsActionPayload =
  | {
      action: "send";
      recipient: string;
      message: string;
      subscriptionId: number;
      deliveryReport: boolean;
    }
  | {
      action: "list";
      box: "inbox" | "sent" | "draft" | "all";
      limit: number;
      beforeId?: string;
    }
  | { action: "get"; messageId: string };
export type SmsPrepareInput = SmsActionPayload & {
  nonce: string;
  digest: string;
  ttlMs: number;
};
export interface SmsOperationSession extends SmsCapabilitySession {
  smsPrepare(
    input: SmsPrepareInput,
    context?: MobileCallContext,
  ): Promise<Record<string, unknown>>;
  smsOperationStatus(
    input: { nonce: string },
    context?: MobileCallContext,
  ): Promise<Record<string, unknown>>;
  smsConsume(
    input: { nonce: string; digest: string },
    context?: MobileCallContext,
  ): Promise<Record<string, unknown>>;
  smsCancel(
    input: { nonce: string },
    context?: MobileCallContext,
  ): Promise<Record<string, unknown>>;
  smsStatus(
    input: { messageId: string },
    context?: MobileCallContext,
  ): Promise<Record<string, unknown>>;
}
export type SmsOperationState =
  | "prepared"
  | "authenticating"
  | "approved"
  | "dispatch_committed"
  | "sent"
  | "failed"
  | "delivery_report_received"
  | "completed"
  | "cancelled"
  | "expired"
  | "unknown";
export interface SmsSendReceipt {
  messageId: string;
  action: "send";
  state: SmsOperationState;
  dispatchCommitted: true;
  effect: "unknown";
  partCount: number;
}
export interface SmsMessageStatus {
  messageId: string;
  action: SmsActionPayload["action"];
  state: SmsOperationState;
  dispatchCommitted: boolean;
  partCount: number;
  sentPartCount: number;
  failedPartCount: number;
  deliveryReportCount: number;
  createdAt: number;
  updatedAt: number;
}
export class SmsFileResult {
  readonly mimeType = "application/json";
  readonly name = "nexum-sms-messages.json";
  readonly byteLength: number;
  readonly messageCount: number;
  readonly #bytes: Uint8Array;
  constructor(bytes: Uint8Array, count: number) {
    this.#bytes = Uint8Array.from(bytes);
    this.byteLength = bytes.byteLength;
    this.messageCount = count;
  }
  get data(): Uint8Array {
    return Uint8Array.from(this.#bytes);
  }
  toJSON() {
    return {
      mimeType: this.mimeType,
      name: this.name,
      byteLength: this.byteLength,
      messageCount: this.messageCount,
    };
  }
  [inspect.custom]() {
    return this.toJSON();
  }
}
const states = new Set<SmsOperationState>([
  "prepared",
  "authenticating",
  "approved",
  "dispatch_committed",
  "sent",
  "failed",
  "delivery_report_received",
  "completed",
  "cancelled",
  "expired",
  "unknown",
]);
const committedStates = new Set<SmsOperationState>([
  "dispatch_committed",
  "sent",
  "failed",
  "delivery_report_received",
  "completed",
  "unknown",
]);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function invalid(): never {
  throw new MobileError(
    "MOBILE_INVALID_ARGUMENT",
    "The SMS operation input is invalid.",
  );
}
function protocol(): never {
  throw new MobileError(
    "MOBILE_PROTOCOL_ERROR",
    "Nexum Link returned invalid SMS operation data.",
  );
}
function object(
  value: unknown,
  allowed?: readonly string[],
  request = false,
): Record<string, unknown> {
  const fail = request ? invalid : protocol;
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    types.isProxy(value)
  )
    return fail();
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) fail();
  const data: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || (allowed && !allowed.includes(key)))
      return fail();
    const field = Object.getOwnPropertyDescriptor(value, key)!;
    if (!("value" in field) || !field.enumerable) fail();
    data[key] = field.value;
  }
  return data;
}
function integer(
  value: unknown,
  maximum = Number.MAX_SAFE_INTEGER,
): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= maximum
  );
}
function messageId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[1-9][0-9]{0,18}$/.test(value) &&
    BigInt(value) <= 9_223_372_036_854_775_807n
  );
}
function state(value: unknown): value is SmsOperationState {
  return typeof value === "string" && states.has(value as SmsOperationState);
}
function sessionFor(value: MobileSession): SmsOperationSession {
  const candidate = value as SmsOperationSession;
  if (
    ![
      "smsCapabilities",
      "smsPrepare",
      "smsOperationStatus",
      "smsConsume",
      "smsCancel",
      "smsStatus",
    ].every(
      (name) =>
        typeof (candidate as unknown as Record<string, unknown>)[name] ===
        "function",
    )
  )
    throw new MobileError(
      "MOBILE_CAPABILITY_UNAVAILABLE",
      "Update Nexum Link and the Android driver for protected SMS operations.",
    );
  return candidate;
}
function current(
  context: MobileCallContext,
  session: MobileSession,
  access: string,
) {
  assertActive(context);
  if (!context.authorize)
    throw new MobileError(
      "MOBILE_SMS_AUTHORIZATION_REQUIRED",
      "SMS operations require a current explicit authorization function.",
    );
  try {
    context.authorize({ type: "connection", value: session.device.id, access });
  } catch {
    throw new MobileError(
      "MOBILE_PERMISSION_REQUIRED",
      "The current caller is not authorized for this SMS operation.",
    );
  }
  assertActive(context);
}
function operationContext(
  context: MobileCallContext | undefined,
): MobileCallContext {
  assertActive(context);
  if (!context?.authorize)
    throw new MobileError(
      "MOBILE_SMS_AUTHORIZATION_REQUIRED",
      "SMS operations require current explicit authorization.",
    );
  if (context.deadline !== undefined && !Number.isFinite(context.deadline))
    invalid();
  const operationId = context.operationId ?? randomUUID();
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(operationId)) invalid();
  const deadline = Math.min(context.deadline ?? Infinity, Date.now() + 120_000);
  return {
    ...context,
    operationId,
    deadline,
    signal: callSignal({ ...context, deadline }, 120_000),
  };
}
function safeError(cause: unknown, effect: MobileEffect): MobileError {
  let code: unknown;
  if (cause && typeof cause === "object" && !types.isProxy(cause)) {
    const value = Object.getOwnPropertyDescriptor(cause, "code");
    if (value && "value" in value) code = value.value;
  }
  const fixed: Record<string, string> = {
    MOBILE_INVALID_ARGUMENT: "The SMS operation input is invalid.",
    MOBILE_PROTOCOL_ERROR: "Nexum Link returned invalid SMS operation data.",
    MOBILE_CONFIGURATION_REQUIRED:
      "Configure the Android SMS source before this operation.",
    MOBILE_SMS_AUTHORIZATION_REQUIRED:
      "SMS operations require current explicit authorization.",
    MOBILE_PERMISSION_REQUIRED:
      "Current SMS authorization or Android permissions are unavailable.",
    MOBILE_CAPABILITY_UNAVAILABLE:
      "The required Android SMS capability is unavailable.",
    MOBILE_SMS_CREDENTIAL_UNAVAILABLE:
      "The approved SMS reference could not be read safely.",
    MOBILE_SMS_APPROVAL_REQUIRED:
      "Complete this exact operation's confirmation on the Android device.",
    MOBILE_SMS_APPROVAL_EXPIRED: "The Android SMS confirmation expired.",
    MOBILE_SMS_APPROVAL_CANCELLED:
      "The Android SMS confirmation was cancelled.",
    MOBILE_SMS_ALREADY_DISPATCHED:
      "The SMS operation was already dispatched. Inspect its state before another action.",
    MOBILE_SMS_CLEANUP_PENDING:
      "SMS confirmation cleanup is unconfirmed. Inspect the device before another action.",
    MOBILE_CANCELLED: "The SMS operation was cancelled.",
    MOBILE_DEADLINE_EXCEEDED: "The SMS operation deadline expired.",
    MOBILE_DEVICE_BUSY: "Another Android SMS confirmation is still active.",
    MOBILE_SESSION_CLOSED: "The Android session is closed.",
    MOBILE_SMS_PROVIDER_UNAVAILABLE:
      "The Android SMS provider could not complete the approved bounded query.",
  };
  if (typeof code !== "string" || !Object.hasOwn(fixed, code))
    code = "MOBILE_SMS_OPERATION_FAILED";
  return new MobileError(
    code as string,
    fixed[code as string] ??
      "The SMS operation did not complete. Verify its state before another attempt.",
    { effect },
  );
}

/** Exact cross-language business digest; binding nonce/session/op remain private to Native. */
export function smsActionDigest(input: SmsActionPayload): string {
  const values =
    input.action === "send"
      ? [
          input.action,
          String(input.subscriptionId),
          input.recipient,
          input.message,
          String(input.deliveryReport),
        ]
      : input.action === "list"
        ? [input.action, input.box, String(input.limit), input.beforeId ?? ""]
        : [input.action, input.messageId];
  const hash = createHash("sha256").update("nexum-sms-action/v1\0", "utf8");
  for (const value of values)
    hash
      .update(`${Buffer.byteLength(value, "utf8")}:`, "ascii")
      .update(value, "utf8");
  return hash.digest("hex");
}
export interface SmsConsentRegistration {
  (resource: SmsConsentResource): void | Promise<void>;
}
/** One invocation resource. A failed cancellation never resolves actual closure. */
export class SmsConsentResource {
  readonly nonce = randomUUID();
  readonly #closure = Promise.withResolvers<void>();
  readonly closed = this.#closure.promise;
  readonly #controller = new AbortController();
  readonly context: MobileCallContext;
  #attempted = false;
  #done = false;
  #stopping?: Promise<void>;
  #report?: (details: { state: string; action: string }) => void;
  #state = "cold";
  #detach?: () => void;
  dispatchAttempted = false;
  dispatchCommitted = false;
  constructor(
    readonly session: SmsOperationSession,
    context: MobileCallContext,
    readonly action: SmsActionPayload["action"],
  ) {
    this.context = {
      ...context,
      signal: AbortSignal.any([
        context.signal ?? new AbortController().signal,
        this.#controller.signal,
      ]),
    };
    const stop = () => {
      void this.dispose().catch(() => {});
    };
    context.signal?.addEventListener("abort", stop, { once: true });
    this.#detach = () => context.signal?.removeEventListener("abort", stop);
    if (context.signal?.aborted) stop();
    void session.closed.then(
      () => this.#confirmClosed(),
      () => {},
    );
  }
  bindReporter(report: (details: { state: string; action: string }) => void) {
    this.#report = report;
    this.report(this.#state);
  }
  report(value: string) {
    this.#state = value;
    try {
      this.#report?.({ state: value, action: this.action });
    } catch {
      /* Resource close proof stays independent of optional diagnostics. */
    }
  }
  attempted() {
    assertActive(this.context);
    this.#attempted = true;
    this.report("prepared");
  }
  #confirmClosed() {
    if (this.#done) return;
    this.#done = true;
    this.#detach?.();
    this.#controller.abort();
    this.report("closed");
    this.#closure.resolve();
  }
  dispose(): Promise<void> {
    if (this.#done) return Promise.resolve();
    this.#controller.abort();
    if (!this.#attempted) {
      this.#confirmClosed();
      return Promise.resolve();
    }
    if (this.#stopping) return this.#stopping;
    const cleanup = Promise.resolve().then(async () => {
      // This private owned-target cleanup can only fence this nonce; it cannot dispatch SMS.
      const deadline = Date.now() + 5_000;
      let response: unknown;
      for (;;) {
        try {
          response = await this.session.smsCancel(
            { nonce: this.nonce },
            { operationId: this.context.operationId, deadline },
          );
          break;
        } catch (cause) {
          const descriptor =
            cause && typeof cause === "object" && !types.isProxy(cause)
              ? Object.getOwnPropertyDescriptor(cause, "code")
              : undefined;
          if (
            !descriptor ||
            !("value" in descriptor) ||
            descriptor.value !== "MOBILE_SMS_CLEANUP_PENDING" ||
            Date.now() >= deadline
          )
            throw cause;
          // Only an explicit owned-confirmation cleanup may be retried. A consume request is never replayed.
          await delay(Math.min(50, Math.max(1, deadline - Date.now())));
        }
      }
      const result = object(response);
      if (
        result.nonce !== this.nonce ||
        !state(result.state) ||
        typeof result.dispatchCommitted !== "boolean" ||
        (!result.dispatchCommitted &&
          result.state !== "cancelled" &&
          result.state !== "expired") ||
        (result.dispatchCommitted && !committedStates.has(result.state))
      )
        protocol();
      this.dispatchCommitted ||= result.dispatchCommitted;
      this.#confirmClosed();
    });
    this.#stopping = cleanup;
    void cleanup.catch(() => {
      if (this.#stopping === cleanup) this.#stopping = undefined;
      this.report("cleanup_pending");
    });
    return cleanup;
  }
}
function parseOperation(
  value: unknown,
  resource: SmsConsentResource,
): { state: SmsOperationState; expiresInMs: number } {
  const raw = object(value);
  if (
    raw.nonce !== resource.nonce ||
    raw.action !== resource.action ||
    !state(raw.state) ||
    !integer(raw.expiresInMs, 120_000)
  )
    protocol();
  return { state: raw.state, expiresInMs: raw.expiresInMs };
}
function readFileResult(
  value: unknown,
  payload: Exclude<SmsActionPayload, { action: "send" }>,
): SmsFileResult {
  const raw = object(value);
  if (
    raw.schemaVersion !== 1 ||
    !Array.isArray(raw.messages) ||
    raw.messages.length > (payload.action === "get" ? 1 : payload.limit) ||
    !(raw.nextBeforeId === null || messageId(raw.nextBeforeId))
  )
    protocol();
  const boxes = [
    "inbox",
    "sent",
    "draft",
    "outbox",
    "failed",
    "queued",
    "unknown",
  ];
  const messages = raw.messages.map((value) => {
    const entry = object(value);
    if (
      !messageId(entry.id) ||
      typeof entry.box !== "string" ||
      !boxes.includes(entry.box) ||
      !integer(entry.date) ||
      typeof entry.read !== "boolean" ||
      !(entry.address === null || wellFormedText(entry.address, 256)) ||
      !(entry.body === null || wellFormedText(entry.body, 16_384))
    )
      protocol();
    return {
      id: entry.id,
      box: entry.box as string,
      date: entry.date,
      read: entry.read,
      address: entry.address,
      body: entry.body,
    };
  });
  if (payload.action === "get") {
    if (
      raw.nextBeforeId !== null ||
      messages.some((message) => message.id !== payload.messageId)
    )
      protocol();
  } else {
    if (
      messages.some(
        (message, index) =>
          (payload.box !== "all" && message.box !== payload.box) ||
          (payload.beforeId !== undefined &&
            BigInt(message.id) >= BigInt(payload.beforeId)) ||
          (index > 0 && BigInt(message.id) >= BigInt(messages[index - 1]!.id)),
      )
    )
      protocol();
    if (raw.nextBeforeId !== null && raw.nextBeforeId !== messages.at(-1)?.id)
      protocol();
  }
  const bytes = Buffer.from(
    JSON.stringify({
      schemaVersion: 1,
      messages,
      nextBeforeId: raw.nextBeforeId,
    }),
    "utf8",
  );
  if (bytes.byteLength > 256 * 1024)
    throw new MobileError(
      "MOBILE_PROTOCOL_ERROR",
      "The approved SMS result exceeds its byte budget.",
    );
  return new SmsFileResult(bytes, messages.length);
}

/** Android business flow shared by ordinary Client and the managed Extension. */
export class AndroidSmsService {
  readonly #resources = new Set<SmsConsentResource>();
  #disposed = false;
  constructor(readonly dataDirectory?: string) {}
  #active() {
    if (this.#disposed)
      throw new MobileError(
        "MOBILE_SESSION_CLOSED",
        "The Android SMS service is closed.",
      );
  }
  capabilities(session: MobileSession, context?: MobileCallContext) {
    this.#active();
    return readSmsCapabilities(session, context);
  }
  async send(
    session: MobileSession,
    input: SmsSendInput,
    context?: MobileCallContext,
    register?: SmsConsentRegistration,
  ): Promise<SmsSendReceipt> {
    try {
      this.#active();
      const raw = object(
        input,
        ["credentialRef", "subscriptionId", "deliveryReport"],
        true,
      );
      smsCredentialRef(raw.credentialRef);
      if (
        !integer(raw.subscriptionId, 2_147_483_647) ||
        (raw.deliveryReport !== undefined &&
          typeof raw.deliveryReport !== "boolean")
      )
        invalid();
      const fixed = {
        credentialRef: raw.credentialRef,
        subscriptionId: raw.subscriptionId,
        deliveryReport: raw.deliveryReport === true,
      };
      const call = operationContext(context),
        target = sessionFor(session);
      current(call, session, "sms.send");
      const capability = await readSmsCapabilities(target, call);
      current(call, session, "sms.send");
      if (
        capability.operations.send.status !== "available" ||
        !capability.subscriptions.items.some(
          (item) => item.id === fixed.subscriptionId,
        )
      )
        throw new MobileError(
          capability.operations.send.status === "permission_required"
            ? "MOBILE_PERMISSION_REQUIRED"
            : "MOBILE_CAPABILITY_UNAVAILABLE",
          "The selected Android SMS send operation is unavailable.",
        );
      let secret: Awaited<ReturnType<typeof readSmsSecret>> | undefined;
      try {
        secret = await readSmsSecret(
          this.dataDirectory,
          fixed.credentialRef,
          call,
        );
        current(call, session, "sms.send");
        return (await this.#perform(
          target,
          {
            action: "send",
            ...secret,
            subscriptionId: fixed.subscriptionId,
            deliveryReport: fixed.deliveryReport,
          },
          call,
          register,
        )) as SmsSendReceipt;
      } finally {
        secret = undefined;
      }
    } catch (cause) {
      throw safeError(
        cause,
        cause instanceof MobileError ? cause.effect : "no_effect",
      );
    }
  }
  async listMessages(
    session: MobileSession,
    input: SmsListInput = {},
    context?: MobileCallContext,
    register?: SmsConsentRegistration,
  ): Promise<SmsFileResult> {
    try {
      const raw = object(input, ["box", "limit", "beforeId"], true);
      const box = raw.box ?? "inbox",
        limit = raw.limit ?? 20;
      if (
        typeof box !== "string" ||
        !["inbox", "sent", "draft", "all"].includes(box) ||
        !integer(limit, 50) ||
        limit < 1 ||
        (raw.beforeId !== undefined && !messageId(raw.beforeId))
      )
        invalid();
      return await this.#read(
        session,
        {
          action: "list",
          box: box as "inbox" | "sent" | "draft" | "all",
          limit,
          ...(raw.beforeId ? { beforeId: raw.beforeId as string } : {}),
        },
        context,
        register,
      );
    } catch (cause) {
      throw safeError(
        cause,
        cause instanceof MobileError ? cause.effect : "no_effect",
      );
    }
  }
  async getMessage(
    session: MobileSession,
    input: SmsGetInput,
    context?: MobileCallContext,
    register?: SmsConsentRegistration,
  ): Promise<SmsFileResult> {
    try {
      const raw = object(input, ["messageId"], true);
      if (!messageId(raw.messageId)) invalid();
      return await this.#read(
        session,
        { action: "get", messageId: raw.messageId },
        context,
        register,
      );
    } catch (cause) {
      throw safeError(
        cause,
        cause instanceof MobileError ? cause.effect : "no_effect",
      );
    }
  }
  async #read(
    session: MobileSession,
    payload: Exclude<SmsActionPayload, { action: "send" }>,
    context?: MobileCallContext,
    register?: SmsConsentRegistration,
  ): Promise<SmsFileResult> {
    this.#active();
    const call = operationContext(context),
      target = sessionFor(session);
    current(call, session, "sms.read");
    const capability = await readSmsCapabilities(target, call);
    current(call, session, "sms.read");
    if (capability.operations.read.status !== "available")
      throw new MobileError(
        capability.operations.read.status === "permission_required"
          ? "MOBILE_PERMISSION_REQUIRED"
          : "MOBILE_CAPABILITY_UNAVAILABLE",
        "The Android SMS content read operation is unavailable.",
      );
    return (await this.#perform(
      target,
      payload,
      call,
      register,
    )) as SmsFileResult;
  }
  async #perform(
    session: SmsOperationSession,
    payload: SmsActionPayload,
    context: MobileCallContext,
    register?: SmsConsentRegistration,
  ): Promise<SmsSendReceipt | SmsFileResult> {
    if (this.#resources.size >= 16)
      throw new MobileError(
        "MOBILE_DEVICE_BUSY",
        "Too many Android SMS confirmations remain open.",
      );
    const digest = smsActionDigest(payload),
      access = payload.action === "send" ? "sms.send" : "sms.read";
    const resource = new SmsConsentResource(session, context, payload.action);
    this.#resources.add(resource);
    void resource.closed.then(() => this.#resources.delete(resource));
    const call = resource.context;
    let failure: unknown, result: SmsSendReceipt | SmsFileResult | undefined;
    try {
      await register?.(resource);
      current(call, session, access);
      resource.attempted();
      let observation = parseOperation(
        await session.smsPrepare(
          {
            ...payload,
            nonce: resource.nonce,
            digest,
            ttlMs: Math.max(
              1,
              Math.min(120_000, Math.floor(call.deadline! - Date.now())),
            ),
          },
          call,
        ),
        resource,
      );
      for (;;) {
        current(call, session, access);
        resource.report(observation.state);
        if (observation.state === "approved") break;
        if (
          observation.state === "cancelled" ||
          observation.state === "expired"
        )
          throw new MobileError(
            observation.state === "expired"
              ? "MOBILE_SMS_APPROVAL_EXPIRED"
              : "MOBILE_SMS_APPROVAL_CANCELLED",
            "The Android SMS confirmation is no longer active.",
          );
        if (committedStates.has(observation.state)) {
          resource.dispatchCommitted = true;
          throw new MobileError(
            "MOBILE_SMS_ALREADY_DISPATCHED",
            "The SMS operation was already dispatched.",
            { effect: "unknown" },
          );
        }
        if (!observation.expiresInMs)
          throw new MobileError(
            "MOBILE_SMS_APPROVAL_EXPIRED",
            "The Android SMS confirmation expired.",
          );
        await delay(
          Math.max(
            1,
            Math.min(250, observation.expiresInMs, call.deadline! - Date.now()),
          ),
          undefined,
          { signal: call.signal },
        );
        current(call, session, access);
        observation = parseOperation(
          await session.smsOperationStatus({ nonce: resource.nonce }, call),
          resource,
        );
      }
      current(call, session, access);
      resource.dispatchAttempted = true;
      const raw = object(
        await session.smsConsume({ nonce: resource.nonce, digest }, call),
      );
      current(call, session, access);
      if (
        raw.nonce !== resource.nonce ||
        raw.action !== payload.action ||
        raw.dispatchCommitted !== true ||
        !state(raw.state) ||
        !committedStates.has(raw.state)
      )
        protocol();
      resource.dispatchCommitted = true;
      resource.report("dispatch_committed");
      if (payload.action === "send") {
        if (
          raw.messageId !== resource.nonce ||
          !integer(raw.partCount, 10) ||
          raw.partCount < 1 ||
          raw.effect !== "unknown"
        )
          protocol();
        result = {
          messageId: raw.messageId,
          action: "send",
          state: raw.state,
          dispatchCommitted: true,
          effect: "unknown",
          partCount: raw.partCount,
        };
      } else {
        if (raw.state !== "completed") protocol();
        result = readFileResult(raw.result, payload);
      }
    } catch (cause) {
      let actual = cause;
      if (call.signal?.aborted)
        actual = new MobileError(
          call.deadline! <= Date.now()
            ? "MOBILE_DEADLINE_EXCEEDED"
            : "MOBILE_CANCELLED",
          "The SMS operation stopped.",
        );
      failure = safeError(
        actual,
        resource.dispatchAttempted || resource.dispatchCommitted
          ? "unknown"
          : "no_effect",
      );
    }
    try {
      await resource.dispose();
    } catch {
      throw new MobileError(
        "MOBILE_SMS_CLEANUP_PENDING",
        "SMS confirmation cleanup is unconfirmed. Inspect the device before another action.",
        {
          effect:
            resource.dispatchAttempted || resource.dispatchCommitted
              ? "unknown"
              : "no_effect",
        },
      );
    }
    if (failure)
      throw safeError(
        failure,
        resource.dispatchAttempted || resource.dispatchCommitted
          ? "unknown"
          : "no_effect",
      );
    // dispose intentionally aborts its private resource signal. Final delivery is instead
    // checked against the original, still-current Invocation supplied to this operation.
    try {
      current(context, session, access);
    } catch (cause) {
      throw safeError(
        cause,
        resource.dispatchAttempted || resource.dispatchCommitted
          ? "unknown"
          : "no_effect",
      );
    }
    return result!;
  }
  async status(
    session: MobileSession,
    input: SmsGetInput,
    context?: MobileCallContext,
  ): Promise<SmsMessageStatus> {
    try {
      this.#active();
      const rawInput = object(input, ["messageId"], true);
      if (
        typeof rawInput.messageId !== "string" ||
        !uuid.test(rawInput.messageId)
      )
        invalid();
      const call = operationContext(context);
      current(call, session, "sms.status");
      try {
        call.authorize!({
          type: "resource",
          value: `android-sms:${rawInput.messageId}`,
          access: "sms.status",
        });
      } catch {
        throw new MobileError(
          "MOBILE_PERMISSION_REQUIRED",
          "The current SMS receipt is not authorized.",
        );
      }
      const raw = object(
        await sessionFor(session).smsStatus(
          { messageId: rawInput.messageId },
          call,
        ),
      );
      current(call, session, "sms.status");
      try {
        call.authorize!({
          type: "resource",
          value: `android-sms:${rawInput.messageId}`,
          access: "sms.status",
        });
      } catch {
        throw new MobileError(
          "MOBILE_PERMISSION_REQUIRED",
          "The current SMS receipt is not authorized.",
        );
      }
      if (
        raw.messageId !== rawInput.messageId ||
        typeof raw.action !== "string" ||
        !["send", "list", "get"].includes(raw.action) ||
        !state(raw.state) ||
        typeof raw.dispatchCommitted !== "boolean" ||
        raw.dispatchCommitted !== committedStates.has(raw.state) ||
        ![
          "partCount",
          "sentPartCount",
          "failedPartCount",
          "deliveryReportCount",
        ].every((key) => integer(raw[key], 10)) ||
        !integer(raw.createdAt) ||
        !integer(raw.updatedAt) ||
        raw.updatedAt < raw.createdAt ||
        Number(raw.sentPartCount) + Number(raw.failedPartCount) >
          Number(raw.partCount) ||
        Number(raw.deliveryReportCount) > Number(raw.partCount)
      )
        protocol();
      return {
        messageId: raw.messageId as string,
        action: raw.action as SmsActionPayload["action"],
        state: raw.state,
        dispatchCommitted: raw.dispatchCommitted,
        partCount: raw.partCount as number,
        sentPartCount: raw.sentPartCount as number,
        failedPartCount: raw.failedPartCount as number,
        deliveryReportCount: raw.deliveryReportCount as number,
        createdAt: raw.createdAt,
        updatedAt: raw.updatedAt,
      };
    } catch (cause) {
      throw safeError(cause, "no_effect");
    }
  }
  async dispose(): Promise<void> {
    this.#disposed = true;
    const results = await Promise.allSettled(
      [...this.#resources].map((resource) => resource.dispose()),
    );
    if (results.some((result) => result.status === "rejected"))
      throw new MobileError(
        "MOBILE_SMS_CLEANUP_PENDING",
        "SMS confirmation cleanup is unconfirmed.",
      );
  }
}
