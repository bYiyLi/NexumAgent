import {
  scrollUntil as searchByScrolling,
  type ScrollUntilInput,
  type ScrollUntilResult,
} from "../../core/ui.js";
import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import type { Writable } from "node:stream";
import { MobileError, assertActive } from "../../core/errors.js";
import {
  publicPhoneState,
  type AndroidPhoneState,
} from "../../core/phone-state.js";
import {
  advanceDeviceGeneration,
  deviceGeneration,
  deviceLockKey,
  withDeviceLock,
} from "../../core/locks.js";
import type {
  ActionReceipt,
  AuthorizationTarget,
  DeviceCapabilities,
  DeviceInfo,
  MediaResult,
  MobileAction,
  MobileCallContext,
  MobileSession,
  NodeReference,
  ScreenObservation,
} from "../../core/types.js";
import { AndroidAdbDriver, pngMetrics } from "../android-adb/index.js";
import {
  AdbCommandRunner,
  deviceSerial,
  type AdbOptions,
} from "../android-adb/process.js";
import { companionProtocol, CompanionTransport } from "./transport.js";
import { receiveCompanionRecording } from "./media.js";
import { AndroidSystemControls, type SystemProxyInput } from "../../system/index.js";
import {
  eventInput,
  eventUuid,
  safeEventSequence,
  parseEventIdentity,
  parseEventBatch,
  parseEventLease,
  parseEventLeaseLookup,
  parseEventAck,
  parseEventRelease,
  type CompanionEventIdentity,
  type CompanionEventBatch,
  type CompanionEventLease,
  type CompanionEventLeaseLookup,
  type CompanionEventClaimInput,
  type CompanionEventLeaseRef,
} from "./events.js";

export interface CompanionConnectInput {
  deviceId: string;
}

async function allocateForwardPort(): Promise<number> {
  const reservation = createServer();
  await new Promise<void>((resolve, reject) => {
    reservation.once("error", reject);
    reservation.listen(0, "127.0.0.1", resolve);
  });
  const address = reservation.address();
  await new Promise<void>((resolve, reject) =>
    reservation.close((error) => (error ? reject(error) : resolve())),
  );
  if (!address || typeof address === "string")
    throw new MobileError(
      "MOBILE_COMPANION_NOT_READY",
      "A local forwarding port could not be reserved.",
    );
  return address.port;
}

function eventSequence(value: number | undefined): void {
  if (value !== undefined && (!Number.isSafeInteger(value) || value < 0))
    throw new MobileError(
      "MOBILE_INVALID_ARGUMENT",
      "Event sequence must be a non-negative safe integer.",
    );
}

function validateAction(action: MobileAction): void {
  const pointAction =
    action.type === "tap" ||
    action.type === "longPress" ||
    action.type === "doubleTap";
  if (pointAction || action.type === "swipe") {
    if (action.coordinateUnit !== "px")
      throw new MobileError(
        "MOBILE_INVALID_ARGUMENT",
        "Android actions require pixel coordinates.",
      );
    const coordinates = pointAction
      ? [action.x, action.y]
      : [action.startX, action.startY, action.endX, action.endY];
    if (coordinates.some((value) => !Number.isFinite(value) || value < 0))
      throw new MobileError(
        "MOBILE_INVALID_ARGUMENT",
        "Gesture coordinates must be finite non-negative numbers.",
      );
  }
  if (action.type === "longPress" || action.type === "swipe") {
    const duration = action.durationMs;
    if (
      duration !== undefined &&
      (!Number.isSafeInteger(duration) ||
        duration < (action.type === "longPress" ? 400 : 1) ||
        duration > 5000)
    )
      throw new MobileError(
        "MOBILE_INVALID_ARGUMENT",
        "Gesture duration is outside the supported range.",
      );
  }
  if (action.type === "scroll") {
    if (
      !["up", "down", "left", "right"].includes(action.direction) ||
      (action.distance !== undefined &&
        (!Number.isFinite(action.distance) || action.distance <= 0))
    )
      throw new MobileError(
        "MOBILE_INVALID_ARGUMENT",
        "Scroll direction or distance is invalid.",
      );
  }
  if (
    action.type === "type" &&
    (typeof action.text !== "string" || action.text.length > 16_384)
  )
    throw new MobileError(
      "MOBILE_INVALID_ARGUMENT",
      "Input text exceeds its supported limit.",
    );
  if (
    action.type === "global" &&
    !["home", "back", "app_switch", "notifications", "quick_settings"].includes(
      action.action,
    )
  )
    throw new MobileError(
      "MOBILE_CAPABILITY_UNAVAILABLE",
      "The global action is unavailable on this Companion.",
    );
}

export class AndroidCompanionDriver {
  readonly id = "android-companion";
  readonly #runner: AdbCommandRunner;
  readonly #adb: AndroidAdbDriver;
  constructor(options: AdbOptions) {
    this.#runner = new AdbCommandRunner(options);
    this.#adb = new AndroidAdbDriver(options);
  }
  async discover(context?: MobileCallContext): Promise<DeviceInfo[]> {
    return (await this.#adb.discover(context)).map((device) => ({
      ...device,
      driverId: this.id,
    }));
  }
  prepare(input: CompanionConnectInput): AndroidCompanionSession {
    return new AndroidCompanionSession(this.#runner, input.deviceId);
  }
  async connect(
    input: CompanionConnectInput,
    context?: MobileCallContext,
  ): Promise<AndroidCompanionSession> {
    const session = this.prepare(input);
    await session.start(context);
    return session;
  }
}

export class AndroidCompanionSession implements MobileSession {
  readonly closed: Promise<void>;
  #resolveClosed: () => void;
  #transport?: CompanionTransport;
  #port?: number;
  #forwardOwned = false;
  #forwardAllocationAttempted = false;
  #sessionToken?: string;
  #controller = new AbortController();
  #pending = new Set<Promise<unknown>>();
  #observation?: ScreenObservation;
  #observationNativeGeneration?: number;
  #state: "cold" | "connecting" | "ready" | "closing" | "closed" | "error" =
    "cold";
  #closePromise?: Promise<void>;
  #pairMayExist = false;
  #device: DeviceInfo;
  readonly #serial: string;
  readonly #lockKey: string;

  constructor(
    readonly runner: AdbCommandRunner,
    id: string,
  ) {
    this.#serial = deviceSerial(id);
    this.#lockKey = deviceLockKey(this.#serial);
    this.#device = {
      id,
      name: "Android",
      platform: "android",
      formFactor: "unknown",
      transport: this.#serial.includes(":") ? "tcpip" : "usb",
      driverId: "android-companion",
      status: "offline",
    };
    const close = Promise.withResolvers<void>();
    this.closed = close.promise;
    this.#resolveClosed = close.resolve;
  }
  get device(): DeviceInfo {
    return { ...this.#device };
  }
  get generation(): number {
    return deviceGeneration(this.#lockKey);
  }
  /** Closure proof is the same physical session/Forward confirmation as closed. */
  get eventSourceClosed(): boolean {
    return this.#state === "closed";
  }

  async start(context?: MobileCallContext): Promise<void> {
    context = this.#context(context);
    await withDeviceLock(this.#lockKey, context, async () => {
      if (this.#state !== "cold")
        throw new MobileError(
          "MOBILE_COMPANION_NOT_READY",
          "This Companion session has already started.",
        );
      this.#authorize(context, "connect");
      this.#state = "connecting";
      try {
        this.#port = await allocateForwardPort();
        const local = `tcp:${this.#port}`;
        const baseline = await this.#forwardEntries(context);
        if (baseline.some(([, from]) => from === local)) {
          this.#port = undefined;
          throw new MobileError(
            "MOBILE_COMPANION_NOT_READY",
            "The candidate forwarding port is already allocated.",
          );
        }
        this.#forwardAllocationAttempted = true;
        try {
          await this.runner.run(
            ["-s", this.#serial, "forward", "--no-rebind", local, "tcp:18765"],
            context,
            true,
          );
        } catch (error) {
          if (error instanceof MobileError && error.effect === "no_effect")
            this.#forwardAllocationAttempted = false;
          throw error;
        }
        this.#forwardOwned = true;
        this.#transport = new CompanionTransport(this.#port);
        const pairing = (
          await this.runner.shell(
            this.#serial,
            [
              "content",
              "query",
              "--uri",
              "content://com.nexum.mobile.companion.pairing/token",
            ],
            context,
          )
        ).toString();
        const token = pairing.match(
          /\btoken=([A-Za-z0-9_-]{32,256})(?:\s|$)/,
        )?.[1];
        if (!token)
          throw new MobileError(
            "MOBILE_COMPANION_PAIRING_REQUIRED",
            "Open Nexum Link and allow pairing on the Android device.",
          );
        this.#pairMayExist = true;
        let paired;
        try {
          paired = await this.#transport.call(
            "pair",
            {},
            undefined,
            context,
            true,
            token,
          );
        } catch (error) {
          if (error instanceof MobileError && error.effect === "no_effect")
            this.#pairMayExist = false;
          throw error;
        }
        if (
          typeof paired.sessionToken !== "string" ||
          !/^[A-Za-z0-9_-]{32,256}$/.test(paired.sessionToken)
        )
          throw new MobileError(
            "MOBILE_PROTOCOL_ERROR",
            "Companion pairing returned an invalid session.",
          );
        this.#sessionToken = paired.sessionToken;
        const device = await this.#transport.call(
          "device",
          {},
          this.#sessionToken,
          context,
        );
        this.#device = {
          ...this.#device,
          name: String(device.name ?? "Android"),
          model: String(device.model ?? "Android"),
          osVersion: String(device.osVersion ?? ""),
          apiLevel: Number(device.apiLevel),
          status: "online",
        };
        this.#state = "ready";
        advanceDeviceGeneration(this.#lockKey);
      } catch (error) {
        this.#state = "error";
        try {
          await this.#closeResources();
        } catch {
          /* Keep the original failure; closed remains pending if native closure is unknown. */
        }
        throw error;
      }
    });
  }

  async capabilities(context?: MobileCallContext): Promise<DeviceCapabilities> {
    const result = await this.deviceStatus(context);
    const available = new Set(
      Array.isArray(result.capabilities)
        ? result.capabilities.filter((v) => typeof v === "string")
        : [],
    );
    const accessibility = result.accessibilityEnabled === true;
    return {
      platform: "android",
      driverId: "android-companion",
      driverVersion: "0.1.0",
      protocolVersion: companionProtocol,
      items: [
        { id: "DEV-02", status: "available" },
        {
          id: "DEV-03",
          status: "available",
          constraints: { methods: ["health", "diagnose"], source: "adb" },
        },
        { id: "DEV-04", status: "available" },
        {
          id: "OBS-04",
          status: "available",
          constraints: { clockResolutionMs: 1000, source: "adb" },
        },
        ...["OBS-01", "OBS-03", "OBS-05", "ACT-01", "ACT-05"].map((id) => ({
          id,
          status: accessibility
            ? ("available" as const)
            : ("permission_required" as const),
          ...(accessibility
            ? {}
            : { requiredPermissions: ["android.accessibility"] }),
        })),
        {
          id: "OBS-02",
          status: accessibility
            ? available.has("screen.phoneState")
              ? "available"
              : "degraded"
            : "permission_required",
          reason: available.has("screen.phoneState")
            ? "Foreground, focus and keyboard facts require Accessibility; system lock and interactive facts remain available in headless mode."
            : "Update Nexum Link for native foreground, focus and keyboard state.",
          constraints: { nativePhoneState: available.has("screen.phoneState") },
        },
        {
          id: "ACT-04",
          status: accessibility ? "degraded" : "permission_required",
          reason:
            "Unicode setText and clearInput are exposed; key events are pending.",
          constraints: { defaultClearFirst: false, passwordAppend: false },
        },
        {
          id: "ACT-02",
          status:
            available.has("actions.longPress") &&
            available.has("actions.doubleTap")
              ? "available"
              : accessibility
                ? "unsupported"
                : "permission_required",
        },
        {
          id: "ACT-03",
          status: available.has("actions.scroll")
            ? "available"
            : accessibility
              ? "unsupported"
              : "permission_required",
          constraints: { maxScrolls: 50, timeoutMs: 60000 },
        },
        {
          id: "EVT-01",
          status: available.has("events.notifications")
            ? "available"
            : (result.permissions as Record<string, unknown> | undefined)
                  ?.notificationAccess === true
              ? "degraded"
              : "permission_required",
          reason: "Notification events contain metadata only.",
          requiredPermissions: ["android.notificationAccess"],
        },
        {
          id: "EVT-03",
          status: available.has("events.system") ? "available" : "unsupported",
        },
        {
          id: "EVT-04",
          status: available.has("events.system") ? "available" : "unsupported",
        },
        {
          id: "EVT-06",
          status:
            available.has("events.poll") && available.has("events.ack")
              ? "available"
              : available.has("events.poll")
                ? "degraded"
                : "unsupported",
          constraints: {
            operations: ["poll", "ack"],
            acknowledgementScope: "paired-device-owner",
            managedEventLease: available.has("events.lease"),
          },
        },
        {
          id: "SYS-01",
          status:
            available.has("clipboard.get") && available.has("clipboard.set")
              ? "available"
              : (result.controls as Record<string, unknown> | undefined)
                    ?.clipboardRequiresCompanionForeground === true
                ? "configuration_required"
                : "unsupported",
          reason:
            "Android clipboard access requires the Nexum Link Activity in the foreground.",
          constraints: { maximumTextLength: 16_384 },
        },
        {
          id: "ACT-06",
          status:
            available.has("actions.screen.keepAwake") &&
            available.has("actions.overlay")
              ? "available"
              : available.has("actions.screen.keepAwake")
                ? "degraded"
                : "unsupported",
          reason:
            "Overlay access follows the Android display-over-other-apps permission.",
          constraints: {
            keepAwake: available.has("actions.screen.keepAwake"),
            overlay: available.has("actions.overlay"),
            keepAwakeMaximumMs: 600_000,
          },
        },
      ],
    };
  }

  async observe(context?: MobileCallContext): Promise<ScreenObservation> {
    const call = this.#context(context);
    return await withDeviceLock(this.#lockKey, call, () =>
      this.#observeLocked(call),
    );
  }

  async #observeLocked(
    context?: MobileCallContext,
  ): Promise<ScreenObservation> {
    this.#authorize(context, "read");
    const result = await this.#call("ui", {}, context);
    if (
      typeof result.observationId !== "string" ||
      !Array.isArray(result.tree) ||
      !result.display ||
      typeof result.display !== "object" ||
      !result.coverage ||
      typeof result.coverage !== "object"
    )
      throw new MobileError(
        "MOBILE_PROTOCOL_ERROR",
        "Companion returned an invalid observation.",
      );
    this.#observationNativeGeneration = Number(result.sessionGeneration);
    const observation = {
      ...result,
      deviceId: this.#device.id,
      sessionGeneration: advanceDeviceGeneration(this.#lockKey),
      ...(result.foregroundApp
        ? {
            foregroundApp: {
              ...(result.foregroundApp as object),
              platform: "android",
            },
          }
        : {}),
    } as unknown as ScreenObservation;
    if (observation.coverage.source !== "android-accessibility")
      throw new MobileError(
        "MOBILE_PROTOCOL_ERROR",
        "Companion observation has an unexpected source.",
      );
    this.#observation = observation;
    return structuredClone(observation);
  }

  async scrollUntil(
    input: ScrollUntilInput,
    context?: MobileCallContext,
  ): Promise<ScrollUntilResult> {
    const call = this.#context(context);
    return await withDeviceLock(this.#lockKey, call, () =>
      searchByScrolling(
        {
          observe: (active) => this.#observeLocked(active ?? call),
          scroll: (direction, active) =>
            this.#dispatch({ type: "scroll", direction }, active ?? call),
        },
        input,
        call,
      ),
    );
  }

  async screenshot(context?: MobileCallContext): Promise<MediaResult> {
    this.#authorize(context, "read");
    const result = await this.#call("screenshot", {}, context);
    if (
      result.mimeType !== "image/png" ||
      typeof result.dataBase64 !== "string" ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(result.dataBase64)
    )
      throw new MobileError(
        "MOBILE_PROTOCOL_ERROR",
        "Companion returned an invalid screenshot.",
      );
    const data = Buffer.from(result.dataBase64, "base64");
    return { data, mimeType: "image/png", ...pngMetrics(data) };
  }

  async act(
    action: MobileAction,
    context?: MobileCallContext,
  ): Promise<ActionReceipt> {
    if (
      ![
        "tap",
        "swipe",
        "longPress",
        "doubleTap",
        "scroll",
        "type",
        "clearInput",
        "global",
      ].includes(action.type)
    )
      throw new MobileError(
        "MOBILE_CAPABILITY_UNAVAILABLE",
        "This Companion action is not implemented in the current native protocol.",
      );
    validateAction(action);
    return await withDeviceLock(
      this.#lockKey,
      context,
      async () => await this.#dispatch({ ...action }, context),
    );
  }

  async tapNode(
    reference: NodeReference,
    context?: MobileCallContext,
  ): Promise<ActionReceipt> {
    return await withDeviceLock(this.#lockKey, context, async () => {
      this.#authorize(context, "write");
      const observation = this.#observation;
      if (
        !observation ||
        observation.observationId !== reference.observationId ||
        observation.sessionGeneration !== this.generation
      )
        throw new MobileError(
          "MOBILE_STALE_OBSERVATION",
          "Observe the current UI before using this node reference.",
        );
      return await this.#dispatch(
        {
          type: "tapNode",
          nodeId: reference.nodeId,
          observationId: reference.observationId,
          sessionGeneration: this.#observationNativeGeneration,
        },
        context,
      );
    });
  }

  async phoneState(context?: MobileCallContext): Promise<AndroidPhoneState> {
    const call = this.#context(context);
    return await withDeviceLock(this.#lockKey, call, async () => {
      const status = await this.deviceStatus(call);
      const native =
        Array.isArray(status.capabilities) &&
        status.capabilities.includes("screen.phoneState")
          ? await this.#call("state/phone", {}, call)
          : undefined;
      assertActive(call);
      return publicPhoneState(status, native);
    });
  }

  async deviceStatus(
    context?: MobileCallContext,
  ): Promise<Record<string, unknown>> {
    this.#authorize(context, "read");
    return await this.#call("device", {}, context);
  }

  async smsCapabilities(context?: MobileCallContext): Promise<Record<string, unknown>> {
    return await this.#call("sms/capabilities", {}, context);
  }

  #systemControls() {
    return new AndroidSystemControls(this.#device.id, (endpoint, input, context, sideEffect) =>
      this.#call(endpoint, input, this.#context(context), sideEffect));
  }
  systemStatus(context?: MobileCallContext) { return this.#systemControls().status(this.#context(context)); }
  setSystemTimezone(input: { id: string }, context?: MobileCallContext) { return this.#systemControls().setTimezone(input, this.#context(context)); }
  connectSystemProxy(input: SystemProxyInput, context?: MobileCallContext) { return this.#systemControls().connectProxy(input, this.#context(context)); }
  disconnectSystemProxy(context?: MobileCallContext) { return this.#systemControls().disconnectProxy(this.#context(context)); }
  enableSystemKiosk(context?: MobileCallContext) { return this.#systemControls().enableKiosk(this.#context(context)); }
  disableSystemKiosk(context?: MobileCallContext) { return this.#systemControls().disableKiosk(this.#context(context)); }

  async eventSourceIdentity(
    context?: MobileCallContext,
  ): Promise<CompanionEventIdentity> {
    const status = await this.deviceStatus(context);
    if (
      !Array.isArray(status.capabilities) ||
      !status.capabilities.includes("events.lease")
    ) {
      throw new MobileError(
        "MOBILE_CAPABILITY_UNAVAILABLE",
        "Update Nexum Link to a version supporting managed event leases.",
      );
    }
    return parseEventIdentity(status);
  }

  /** Exact current I/O targets; neither a token nor the dynamic port enters the stable source key. */
  eventSourceTargets(): readonly AuthorizationTarget[] {
    if (this.#state !== "ready" || !this.#port)
      throw new MobileError(
        "MOBILE_COMPANION_NOT_READY",
        "The Companion session is not ready.",
      );
    const url = (endpoint: string, access: string): AuthorizationTarget => ({
      type: "url",
      value: `http://127.0.0.1:${this.#port}/${companionProtocol}/${endpoint}`,
      access,
    });
    return [
      { type: "connection", value: this.#device.id, access: "read" },
      { type: "connection", value: this.#device.id, access: "write" },
      url("events", "read"),
      url("events/ack", "write"),
      url("events/lease/claim", "write"),
      url("events/lease/claim", "read"),
      url("events/lease/renew", "write"),
      url("events/lease/release", "write"),
    ];
  }

  async claimEventLease(
    input: CompanionEventClaimInput,
    context?: MobileCallContext,
  ): Promise<CompanionEventLeaseLookup> {
    eventInput(input, ["streamId", "claimId", "lookupOnly", "cancelIfAbsent"]);
    eventUuid(input.streamId);
    eventUuid(input.claimId);
    if (
      (input.lookupOnly !== undefined &&
        typeof input.lookupOnly !== "boolean") ||
      (input.cancelIfAbsent !== undefined &&
        typeof input.cancelIfAbsent !== "boolean") ||
      (input.cancelIfAbsent === true && input.lookupOnly !== true)
    )
      throw new MobileError(
        "MOBILE_INVALID_ARGUMENT",
        "Event claim flags must be explicit booleans.",
      );
    const write = input.lookupOnly !== true || input.cancelIfAbsent === true;
    this.#authorize(context, write ? "write" : "read");
    return parseEventLeaseLookup(
      await this.#call("events/lease/claim", { ...input }, context, write),
      input,
    );
  }

  async pollEventLease(
    input: CompanionEventLeaseRef & { sinceSequence: number },
    context?: MobileCallContext,
  ): Promise<CompanionEventBatch> {
    eventInput(input, ["streamId", "leaseId", "sinceSequence"]);
    eventUuid(input.streamId);
    eventUuid(input.leaseId);
    safeEventSequence(input.sinceSequence);
    this.#authorize(context, "read");
    return parseEventBatch(
      await this.#call("events", { ...input }, context),
      input.streamId,
      input.sinceSequence,
    );
  }

  async acknowledgeEventLease(
    input: CompanionEventLeaseRef & { sequence: number },
    context?: MobileCallContext,
  ): Promise<{ streamId: string; ackedSequence: number }> {
    eventInput(input, ["streamId", "leaseId", "sequence"]);
    eventUuid(input.streamId);
    eventUuid(input.leaseId);
    safeEventSequence(input.sequence);
    this.#authorize(context, "write");
    const result = parseEventAck(
      await this.#call("events/ack", { ...input }, context, true),
      input.streamId,
    );
    if (result.ackedSequence < input.sequence)
      throw new MobileError(
        "MOBILE_PROTOCOL_ERROR",
        "The event acknowledgement did not reach the requested prefix.",
      );
    return result;
  }

  async renewEventLease(
    input: CompanionEventLeaseRef,
    context?: MobileCallContext,
  ): Promise<CompanionEventLease> {
    eventInput(input, ["streamId", "leaseId"]);
    eventUuid(input.streamId);
    eventUuid(input.leaseId);
    this.#authorize(context, "write");
    const lease = parseEventLease(
      await this.#call("events/lease/renew", { ...input }, context, true),
      input.streamId,
    );
    if (lease.leaseId !== input.leaseId)
      throw new MobileError(
        "MOBILE_PROTOCOL_ERROR",
        "The Companion returned another event lease.",
      );
    return lease;
  }

  async releaseEventLease(
    input: CompanionEventLeaseRef,
    context?: MobileCallContext,
  ): Promise<{ streamId: string; released: true }> {
    eventInput(input, ["streamId", "leaseId"]);
    eventUuid(input.streamId);
    eventUuid(input.leaseId);
    this.#authorize(context, "write");
    return parseEventRelease(
      await this.#call("events/lease/release", { ...input }, context, true),
      input.streamId,
    );
  }

  async events(
    input: { sinceSequence?: number } = {},
    context?: MobileCallContext,
  ): Promise<Record<string, unknown>> {
    eventSequence(input.sinceSequence);
    this.#authorize(context, "read");
    return await this.#call("events", input, context);
  }

  async acknowledgeEvents(
    input: { sequence: number },
    context?: MobileCallContext,
  ): Promise<Record<string, unknown>> {
    eventSequence(input.sequence);
    if (input.sequence === undefined)
      throw new MobileError(
        "MOBILE_INVALID_ARGUMENT",
        "An acknowledgement sequence is required.",
      );
    this.#authorize(context, "write");
    return await this.#call("events/ack", input, context, true);
  }

  async inputCredential(
    input: { expectedAppId: string; text: string },
    context?: MobileCallContext,
  ): Promise<ActionReceipt> {
    if (
      !/^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/.test(
        input.expectedAppId,
      ) ||
      typeof input.text !== "string" ||
      !input.text ||
      input.text.length > 4096 ||
      input.text.includes("\0")
    )
      throw new MobileError(
        "MOBILE_INVALID_ARGUMENT",
        "The App-bound credential input is invalid.",
      );
    return await withDeviceLock(
      this.#lockKey,
      context,
      async () =>
        await this.#dispatch(
          {
            type: "inputCredential",
            expectedAppId: input.expectedAppId,
            text: input.text,
          },
          context,
        ),
    );
  }

  async getClipboard(context?: MobileCallContext): Promise<{ text: string }> {
    this.#authorize(context, "clipboard.read");
    const result = await this.#call("system/clipboard/get", {}, context);
    if (typeof result.text !== "string" || result.text.length > 16_384)
      throw new MobileError(
        "MOBILE_PROTOCOL_ERROR",
        "The Companion clipboard result is invalid.",
      );
    return { text: result.text };
  }

  async setClipboard(
    input: { text: string },
    context?: MobileCallContext,
  ): Promise<Record<string, unknown>> {
    if (
      typeof input.text !== "string" ||
      input.text.length > 16_384 ||
      input.text.includes("\0")
    )
      throw new MobileError(
        "MOBILE_INVALID_ARGUMENT",
        "Clipboard text is outside its supported limit.",
      );
    const result = await this.#writeControl(
      "system/clipboard/set",
      input,
      context,
      "clipboard.write",
    );
    if (
      typeof result.written !== "boolean" ||
      typeof result.verified !== "boolean"
    )
      throw new MobileError(
        "MOBILE_PROTOCOL_ERROR",
        "The Companion clipboard write result is invalid.",
        { effect: "unknown" },
      );
    return { written: result.written, verified: result.verified };
  }

  async setKeepAwake(
    input: { enabled: boolean },
    context?: MobileCallContext,
  ): Promise<Record<string, unknown>> {
    if (typeof input.enabled !== "boolean")
      throw new MobileError(
        "MOBILE_INVALID_ARGUMENT",
        "Keep-awake state must be boolean.",
      );
    return await this.#writeControl("system/keep-awake", input, context);
  }

  async setOverlay(
    input: { visible: boolean; offset?: number },
    context?: MobileCallContext,
  ): Promise<Record<string, unknown>> {
    if (
      typeof input.visible !== "boolean" ||
      (input.offset !== undefined &&
        (!Number.isSafeInteger(input.offset) || input.offset < 0))
    )
      throw new MobileError(
        "MOBILE_INVALID_ARGUMENT",
        "Overlay visibility or offset is invalid.",
      );
    return await this.#writeControl("system/overlay", input, context);
  }

  async prepareRecording(
    input: { durationMs?: number; audio?: boolean } = {},
    context?: MobileCallContext,
  ): Promise<Record<string, unknown>> {
    return await this.#writeControl("media/prepare", input, context);
  }

  async recordingStatus(
    input: { recordingId: string },
    context?: MobileCallContext,
  ): Promise<Record<string, unknown>> {
    this.#authorize(context, "read");
    return await this.#call("media/status", input, context);
  }

  async stopRecording(
    input: { recordingId: string },
    context?: MobileCallContext,
  ): Promise<Record<string, unknown>> {
    return await this.#writeControl("media/stop", input, context);
  }

  async discardRecording(
    input: { recordingId: string },
    context?: MobileCallContext,
  ): Promise<Record<string, unknown>> {
    return await this.#writeControl("media/discard", input, context);
  }

  async downloadRecording(
    input: { recordingId: string; sink: Writable },
    context?: MobileCallContext,
  ) {
    this.#authorize(context, "read");
    if (this.#state !== "ready" || !this.#port || !this.#sessionToken)
      throw new MobileError(
        "MOBILE_COMPANION_NOT_READY",
        "The Companion session is not ready.",
      );
    const pending = receiveCompanionRecording(
      {
        port: this.#port,
        token: this.#sessionToken,
        recordingId: input.recordingId,
        sink: input.sink,
      },
      this.#context(context),
    );
    this.#pending.add(pending);
    try {
      return await pending;
    } finally {
      this.#pending.delete(pending);
    }
  }

  async #dispatch(
    input: Record<string, unknown>,
    context?: MobileCallContext,
  ): Promise<ActionReceipt> {
    this.#authorize(context, "write");
    const startedAt = Date.now();
    try {
      const result = await this.#call("actions", input, context, true);
      return {
        actionId: randomUUID(),
        deviceId: this.#device.id,
        startedAt,
        completedAt: Date.now(),
        status: result.performed === true ? "completed" : "failed",
        effect: result.effect === "no_effect" ? "no_effect" : "unknown",
        driver: "android-companion",
      };
    } finally {
      advanceDeviceGeneration(this.#lockKey);
      this.#observation = undefined;
    }
  }

  async #writeControl(
    endpoint: string,
    input: Record<string, unknown>,
    context?: MobileCallContext,
    access = "write",
  ): Promise<Record<string, unknown>> {
    return await withDeviceLock(this.#lockKey, context, async () => {
      this.#authorize(context, access);
      try {
        return await this.#call(endpoint, input, context, true);
      } finally {
        advanceDeviceGeneration(this.#lockKey);
        this.#observation = undefined;
      }
    });
  }

  #authorize(context: MobileCallContext | undefined, access: string): void {
    assertActive(context);
    if (this.#state === "closed")
      throw new MobileError(
        "MOBILE_SESSION_CLOSED",
        "The Companion session is closed.",
      );
    context?.authorize?.({
      type: "connection",
      value: this.#device.id,
      access,
    });
  }
  async #call(
    endpoint: string,
    input: Record<string, unknown>,
    context?: MobileCallContext,
    sideEffect = false,
  ): Promise<Record<string, unknown>> {
    if (this.#state === "closed")
      throw new MobileError(
        "MOBILE_SESSION_CLOSED",
        "The Companion session is closed.",
      );
    if (this.#state !== "ready" || !this.#transport || !this.#sessionToken)
      throw new MobileError(
        "MOBILE_COMPANION_NOT_READY",
        "The Companion session is not ready.",
      );
    const promise = this.#transport.call(
      endpoint,
      input,
      this.#sessionToken,
      this.#context(context),
      sideEffect,
    );
    this.#pending.add(promise);
    try {
      return await promise;
    } finally {
      this.#pending.delete(promise);
    }
  }

  #context(context?: MobileCallContext): MobileCallContext {
    assertActive(context);
    if (this.#state === "closed")
      throw new MobileError(
        "MOBILE_SESSION_CLOSED",
        "The Companion session is closed.",
      );
    return {
      ...context,
      signal: context?.signal
        ? AbortSignal.any([context.signal, this.#controller.signal])
        : this.#controller.signal,
    };
  }

  async close(): Promise<void> {
    this.#controller.abort();
    this.#closePromise ??= withDeviceLock(
      this.#lockKey,
      undefined,
      async () => {
        if (this.#state === "closed") return;
        this.#state = "closing";
        await Promise.allSettled([...this.#pending]);
        try {
          await this.#closeResources();
        } catch (error) {
          this.#state = "error";
          throw error;
        }
      },
    );
    try {
      await this.#closePromise;
    } catch (error) {
      this.#closePromise = undefined;
      throw error;
    }
  }
  async dispose(): Promise<void> {
    await this.close();
  }

  async #closeResources(): Promise<void> {
    let nativeClosed = !this.#pairMayExist;
    let closeError: unknown;
    if (this.#transport && this.#sessionToken) {
      try {
        const result = await this.#transport.call(
          "close",
          {},
          this.#sessionToken,
          { deadline: Date.now() + 5000 },
        );
        nativeClosed = result.closed === true;
        if (!nativeClosed)
          closeError = new MobileError(
            "MOBILE_COMPANION_NOT_READY",
            "The Companion session has not confirmed closure.",
          );
      } catch (error) {
        closeError = error;
      }
    }
    if (!nativeClosed && this.#sessionToken)
      throw (
        closeError ??
        new MobileError(
          "MOBILE_COMPANION_NOT_READY",
          "The native session has not confirmed closure.",
        )
      );
    if (this.#port !== undefined) {
      const local = `tcp:${this.#port}`;
      const entries = await this.#forwardEntries({
        deadline: Date.now() + 5000,
      });
      const mapped = entries.some(
        ([serial, from, to]) =>
          serial === this.#serial && from === local && to === "tcp:18765",
      );
      if (mapped && !this.#forwardOwned && this.#forwardAllocationAttempted)
        throw new MobileError(
          "MOBILE_CLEANUP_FAILED",
          "Forward allocation has an uncertain outcome. Its candidate mapping remains tracked for reconciliation.",
          { effect: "unknown" },
        );
      if (mapped && this.#forwardOwned)
        await this.runner.run(
          ["-s", this.#serial, "forward", "--remove", local],
          { deadline: Date.now() + 5000 },
          true,
        );
      this.#port = undefined;
      this.#forwardOwned = false;
    }
    if (!nativeClosed)
      throw (
        closeError ??
        new MobileError(
          "MOBILE_COMPANION_NOT_READY",
          "Companion pairing outcome is unknown; native session expiry must be verified.",
        )
      );
    this.#sessionToken = undefined;
    this.#transport = undefined;
    this.#state = "closed";
    this.#device = { ...this.#device, status: "offline" };
    this.#observation = undefined;
    advanceDeviceGeneration(this.#lockKey);
    this.#resolveClosed();
  }

  async #forwardEntries(context?: MobileCallContext): Promise<string[][]> {
    return (await this.runner.run(["forward", "--list"], context))
      .toString()
      .split(/\r?\n/)
      .map((line) => line.trim().split(/\s+/));
  }
}
