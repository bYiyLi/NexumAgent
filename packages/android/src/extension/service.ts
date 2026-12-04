import path from "node:path";
import {
  AndroidAppCards,
  type AppCardProviderOptions,
} from "../knowledge/app-cards.js";
import type {
  ExtensionHost,
  Invocation,
  ManagedResource,
  ResourceRef,
} from "@nexum-hub/sdk";
import { MobileError, assertActive } from "../core/errors.js";
import type {
  DeviceInfo,
  MobileCallContext,
  MobileSession,
} from "../core/types.js";
import { companionMethods } from "./companion-methods.js";
import {
  AndroidEventPump,
  androidEventTypes,
  companionEventSession,
} from "./event-source.js";

export interface EventPollInput {
  sourceId?: string;
  connectionId?: string;
  sinceSequence?: number;
  cursor?: string;
  limit?: number;
}
export interface EventAckInput {
  sourceId?: string;
  connectionId?: string;
  sequence?: number;
  cursor?: string;
}

export interface MobileDriver {
  discover(context?: MobileCallContext): Promise<DeviceInfo[]>;
  prepare(input: {
    deviceId: string;
  }): MobileSession & { start(context?: MobileCallContext): Promise<void> };
}

/** Registered while cold, before the driver creates external resources. */
class MobileConnection implements ManagedResource {
  readonly #close = Promise.withResolvers<void>();
  readonly #controller = new AbortController();
  readonly closed = this.#close.promise;
  readonly deviceId: string;
  readonly driverId: string;
  readonly #session: MobileSession & {
    start(context?: MobileCallContext): Promise<void>;
  };
  #starting?: Promise<void>;
  #stopping?: Promise<void>;

  constructor(
    deviceId: string,
    driverId: string,
    session: MobileSession & {
      start(context?: MobileCallContext): Promise<void>;
    },
  ) {
    this.deviceId = deviceId;
    this.driverId = driverId;
    this.#session = session;
    void session.closed.then(() => {
      this.#controller.abort();
      this.#close.resolve();
    });
  }

  start(context: MobileCallContext): Promise<void> {
    this.#starting = (async () => {
      this.#controller.signal.throwIfAborted();
      const signals = [this.#controller.signal];
      if (context.signal) signals.push(context.signal);
      await this.#session.start({
        ...context,
        signal: AbortSignal.any(signals),
      });
      this.#controller.signal.throwIfAborted();
    })();
    return this.#starting;
  }

  get session(): MobileSession {
    if (this.#controller.signal.aborted || !this.#session) {
      throw new MobileError(
        "MOBILE_CONNECTION_CLOSED",
        "The Android connection is unavailable.",
      );
    }
    return this.#session;
  }

  dispose(): Promise<void> {
    if (this.#stopping) return this.#stopping;
    const stopping = (async () => {
      this.#controller.abort();
      await this.#starting?.catch(() => {});
      await this.#session.close();
      await this.#session.closed;
      this.#close.resolve();
    })();
    this.#stopping = stopping;
    void stopping.catch(() => {
      if (this.#stopping === stopping) this.#stopping = undefined;
    });
    return stopping;
  }
}

export class MobileService {
  readonly #host: ExtensionHost;
  readonly #drivers: ReadonlyMap<string, MobileDriver>;
  readonly #connections = new Map<string, ResourceRef<MobileConnection>>();
  readonly #eventPumps = new Map<string, ResourceRef<AndroidEventPump>>();
  readonly #adbPath: string;
  #stopped = false;

  constructor(
    host: ExtensionHost,
    drivers: ReadonlyMap<string, MobileDriver>,
    adbPath: string,
  ) {
    this.#host = host;
    this.#drivers = drivers;
    this.#adbPath = adbPath;
  }

  context(call: Invocation): MobileCallContext {
    this.#assertAvailable(call);
    return {
      signal: AbortSignal.any([call.signal, this.#host.signal]),
      deadline: call.deadline,
      operationId: call.operationId,
      authorize: (target) => call.authorize(target),
    };
  }

  async discover(call: Invocation): Promise<DeviceInfo[]> {
    const context = this.context(call);
    call.authorize({
      type: "connection",
      value: "android:discovery",
      access: "read",
    });
    this.#authorizeTool(call);
    const driver = this.#drivers.get("android-adb");
    if (!driver)
      throw new MobileError(
        "MOBILE_DRIVER_NOT_FOUND",
        "The Android ADB driver is unavailable.",
      );
    return driver.discover(context);
  }

  async connect(
    input: { deviceId: string; driverId?: string },
    call: Invocation,
  ) {
    const context = this.context(call);
    const driverId = input.driverId ?? "android-adb";
    const driver = this.#drivers.get(driverId);
    if (!driver)
      throw new MobileError(
        "MOBILE_DRIVER_NOT_FOUND",
        "Select an available Android driver.",
      );
    call.authorize({
      type: "connection",
      value: input.deviceId,
      access: "connect",
    });
    this.#authorizeTool(call);
    this.#host.authorize({
      type: "connection",
      value: input.deviceId,
      access: "connect",
    });
    this.#host.authorize({
      type: "path",
      value: this.#adbPath,
      access: "execute",
    });
    const connection = new MobileConnection(
      input.deviceId,
      driverId,
      driver.prepare({ deviceId: input.deviceId }),
    );
    const ref = await this.#host.resources.register({
      kind: "mobile-session",
      value: connection,
    });
    this.#connections.set(ref.id, ref);
    const abort = () => {
      void connection.dispose().catch(() => {
        ref.report({ state: "error", error: "mobile_close_failed" });
      });
    };
    ref.signal.addEventListener("abort", abort, { once: true });
    void connection.closed.then(() => {
      ref.signal.removeEventListener("abort", abort);
      this.#connections.delete(ref.id);
    });
    try {
      this.#assertAvailable(call);
      ref.signal.throwIfAborted();
      await connection.start({
        ...context,
        signal: AbortSignal.any([call.signal, this.#host.signal, ref.signal]),
      });
      this.#assertAvailable(call);
      ref.report({ state: "ready", deviceId: input.deviceId, driverId });
      return {
        connectionId: ref.id,
        deviceId: input.deviceId,
        driverId,
        generation: connection.session.generation,
        state: "ready" as const,
      };
    } catch (error) {
      await connection.dispose().catch(() => {
        ref.report({ state: "error", error: "mobile_close_failed" });
      });
      throw error;
    }
  }

  session(
    connectionId: string,
    access: string,
    call: Invocation,
  ): MobileSession {
    this.#assertAvailable(call);
    const ref = this.#connections.get(connectionId);
    if (!ref)
      throw new MobileError(
        "MOBILE_CONNECTION_CLOSED",
        "The Android connection is unavailable.",
      );
    call.authorize({ type: "resource", value: connectionId, access });
    call.authorize({ type: "connection", value: ref.value.deviceId, access });
    this.#authorizeTool(call);
    return ref.value.session;
  }

  async disconnect(connectionId: string, call: Invocation) {
    this.session(connectionId, "disconnect", call);
    const ref = this.#connections.get(connectionId)!;
    const pump = this.#eventPumps.get(connectionId);
    // Closing the owning session is also a real release proof if a lease response was lost.
    await pump?.value.dispose().catch(() => {});
    await ref.value.dispose();
    await ref.value.closed;
    await pump?.value.dispose();
    return { connectionId, state: "closed" as const };
  }

  async subscribeEvents(connectionId: string, call: Invocation) {
    const context = this.context(call);
    const events = this.#host.events;
    if (!events || !call.events) {
      throw new MobileError(
        "MOBILE_CAPABILITY_UNAVAILABLE",
        "The current Host does not provide managed Extension events.",
      );
    }
    const session = companionEventSession(
      this.session(connectionId, "events.subscribe", call),
    );
    if (this.#eventPumps.has(connectionId)) {
      throw new MobileError(
        "MOBILE_EVENT_SOURCE_BUSY",
        "This connection already has an event subscription.",
      );
    }
    const identity = await session.eventSourceIdentity(context);
    this.#assertAvailable(call);
    const pump = new AndroidEventPump(session, identity);
    const ref = await call.resources.register({
      kind: "android-event-source",
      value: pump,
    });
    let handedOff = false;
    try {
      this.#assertAvailable(call);
      if (this.#eventPumps.has(connectionId)) {
        throw new MobileError(
          "MOBILE_EVENT_SOURCE_BUSY",
          "This connection already has an event subscription.",
        );
      }
      this.#eventPumps.set(connectionId, ref);
      void pump.closed.then(() => {
        if (this.#eventPumps.get(connectionId) === ref)
          this.#eventPumps.delete(connectionId);
      });
      void session.closed.then(() => {
        void pump.dispose().catch(() => {});
      });
      const publisher = await events.register({
        key: `companion:${identity.installationId}:${identity.streamId}`,
        resourceId: ref.id,
        eventTypes: Object.keys(androidEventTypes),
        backgroundTargets: session.eventSourceTargets(),
      });
      pump.bind(
        publisher,
        AbortSignal.any([ref.signal, this.#host.signal]),
        (details) => ref.report({ ...details, connectionId }),
      );
      await pump.start();
      this.#assertAvailable(call);
      ref.signal.throwIfAborted();
      await call.resources.handoff(ref.id);
      handedOff = true;
      return {
        subscriptionId: ref.id,
        sourceId: publisher.sourceId,
        state: "active" as const,
      };
    } catch (error) {
      if (!handedOff)
        await pump.dispose().catch(() => {
          ref.report({
            state: "unavailable",
            lastErrorCode: "MOBILE_EVENT_CLEANUP_UNCONFIRMED",
          });
        });
      throw error;
    }
  }

  async unsubscribeEvents(
    input: { connectionId: string; subscriptionId: string },
    call: Invocation,
  ) {
    this.#assertAvailable(call);
    const ref = this.#eventPumps.get(input.connectionId);
    if (!ref || ref.id !== input.subscriptionId) {
      const retained = await call.resources.describe(input.subscriptionId);
      if (
        retained.kind !== "android-event-source" ||
        retained.closedAt === null ||
        retained.details.connectionId !== input.connectionId
      ) {
        throw new MobileError(
          "MOBILE_EVENT_SOURCE_UNAVAILABLE",
          "The event subscription is not a closed resource or the current subscription.",
        );
      }
      return {
        subscriptionId: input.subscriptionId,
        ...(typeof retained.details.sourceId === "string"
          ? { sourceId: retained.details.sourceId }
          : {}),
        state: "closed" as const,
      };
    }
    this.session(input.connectionId, "events.unsubscribe", call);
    call.authorize({
      type: "resource",
      value: ref.id,
      access: "events.unsubscribe",
    });
    await ref.value.dispose();
    await ref.value.closed;
    return {
      subscriptionId: ref.id,
      ...(ref.value.sourceId ? { sourceId: ref.value.sourceId } : {}),
      state: "closed" as const,
    };
  }

  async eventStatus(
    input: { connectionId?: string; sourceId?: string },
    call: Invocation,
  ) {
    this.#assertAvailable(call);
    if (input.sourceId !== undefined) {
      if (input.connectionId !== undefined) this.#invalidEventMode();
      const sources = await this.#events(call).sources.list();
      const source = sources.find((item) => item.sourceId === input.sourceId);
      if (!source)
        throw new MobileError(
          "MOBILE_EVENT_SOURCE_UNAVAILABLE",
          "The event source is unavailable to the current caller.",
        );
      return source;
    }
    if (!input.connectionId) this.#invalidEventMode();
    this.session(input.connectionId, "events.read", call);
    const ref = this.#eventPumps.get(input.connectionId);
    return ref
      ? { subscriptionId: ref.id, ...ref.value.status() }
      : { state: "inactive" as const };
  }

  async pollEvents(input: EventPollInput, call: Invocation) {
    this.#assertAvailable(call);
    const sourceId = this.#eventSource(input, "events.read", call);
    if (sourceId) {
      if (input.sinceSequence !== undefined) this.#invalidEventMode();
      const page = await this.#events(call).poll({
        sourceId,
        ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
        ...(input.limit === undefined ? {} : { limit: input.limit }),
      });
      return { ...page, sourceId };
    }
    if (input.cursor !== undefined || input.limit !== undefined)
      this.#invalidEventMode();
    return companionMethods(
      this.session(input.connectionId!, "events.read", call),
    ).events({ sinceSequence: input.sinceSequence }, this.context(call));
  }

  async acknowledgeEvents(input: EventAckInput, call: Invocation) {
    this.#assertAvailable(call);
    const sourceId = this.#eventSource(input, "events.ack", call);
    if (sourceId) {
      if (
        input.sequence !== undefined ||
        typeof input.cursor !== "string" ||
        !input.cursor
      )
        this.#invalidEventMode();
      await this.#events(call).ack({ sourceId, cursor: input.cursor });
      return { sourceId, acknowledged: true as const };
    }
    if (input.cursor !== undefined || input.sequence === undefined)
      this.#invalidEventMode();
    return companionMethods(
      this.session(input.connectionId!, "events.ack", call),
    ).acknowledgeEvents({ sequence: input.sequence }, this.context(call));
  }

  #eventSource(
    input: { sourceId?: string; connectionId?: string },
    access: string,
    call: Invocation,
  ): string | undefined {
    if (input.sourceId !== undefined) {
      if (input.connectionId !== undefined || !input.sourceId)
        this.#invalidEventMode();
      return input.sourceId;
    }
    if (!input.connectionId) this.#invalidEventMode();
    this.session(input.connectionId, access, call);
    const ref = this.#eventPumps.get(input.connectionId);
    if (ref && !ref.value.sourceId) {
      throw new MobileError(
        "MOBILE_EVENT_SOURCE_BUSY",
        "The event subscription is still starting.",
      );
    }
    return ref?.value.sourceId;
  }
  #events(call: Invocation) {
    const events = call.events;
    if (!events)
      throw new MobileError(
        "MOBILE_CAPABILITY_UNAVAILABLE",
        "The current Host does not provide event consumers.",
      );
    return events;
  }
  #invalidEventMode(): never {
    throw new MobileError(
      "MOBILE_INVALID_ARGUMENT",
      "Use either a Core source cursor or a connection's Native sequence, without mixing the two modes.",
    );
  }

  async dispose(): Promise<void> {
    this.#stopped = true;
    const pumps = [...this.#eventPumps.values()];
    await Promise.allSettled(pumps.map((ref) => ref.value.dispose()));
    const results = await Promise.allSettled(
      [...this.#connections.values()].map(async (ref) => {
        await ref.value.dispose();
        await ref.value.closed;
      }),
    );
    const pumpResults = await Promise.allSettled(
      pumps.map((ref) => ref.value.dispose()),
    );
    const failures = [...results, ...pumpResults].filter(
      (result) => result.status === "rejected",
    );
    if (failures.length)
      throw new MobileError(
        "MOBILE_CLOSE_FAILED",
        "Mobile resources have not all closed.",
      );
  }

  #authorizeTool(call: Invocation) {
    call.authorize({ type: "path", value: this.#adbPath, access: "execute" });
  }

  #assertAvailable(call: Invocation) {
    assertActive(call);
    if (this.#stopped || this.#host.signal.aborted) {
      throw new MobileError(
        "MOBILE_EXTENSION_CLOSED",
        "The Android extension is stopping.",
      );
    }
  }
}

export function configuredMobileOptions(
  config: Readonly<Record<string, unknown>>,
): {
  adbPath: string;
  allowedDeviceRoots: string[];
  dataDirectory?: string;
  appCards?: AppCardProviderOptions;
} {
  if (
    Object.keys(config).some(
      (key) =>
        key !== "adbPath" &&
        key !== "allowedDeviceRoots" &&
        key !== "dataDirectory" &&
        key !== "appCards",
    )
  )
    throw new MobileError(
      "MOBILE_CONFIGURATION_REQUIRED",
      "The Android extension configuration has unsupported fields.",
    );
  const dataDirectory = config.dataDirectory;
  const appCards = config.appCards;
  if (
    appCards !== undefined &&
    (!appCards ||
      typeof appCards !== "object" ||
      Array.isArray(appCards) ||
      Object.keys(appCards).some(
        (key) => !["remoteCards", "includeBundled"].includes(key),
      ))
  )
    throw new MobileError(
      "MOBILE_CONFIGURATION_REQUIRED",
      "appCards accepts only remoteCards and includeBundled.",
    );
  // Validate the cold configuration without contacting a device, URL or filesystem.
  if (appCards !== undefined)
    new AndroidAppCards(appCards as AppCardProviderOptions);
  if (
    dataDirectory !== undefined &&
    (typeof dataDirectory !== "string" ||
      !path.isAbsolute(dataDirectory) ||
      dataDirectory.includes("\0"))
  )
    throw new MobileError(
      "MOBILE_CONFIGURATION_REQUIRED",
      "dataDirectory must be an explicitly approved absolute directory.",
    );
  const roots = config.allowedDeviceRoots ?? [];
  if (
    !Array.isArray(roots) ||
    roots.length > 32 ||
    roots.some(
      (value) =>
        typeof value !== "string" ||
        !value.startsWith("/") ||
        value.length > 4096,
    )
  )
    throw new MobileError(
      "MOBILE_CONFIGURATION_REQUIRED",
      "allowedDeviceRoots must be explicit absolute Android directories.",
    );
  const allowedDeviceRoots = roots as string[];
  if (
    typeof config.adbPath !== "string" ||
    !path.isAbsolute(config.adbPath) ||
    config.adbPath.includes("\0")
  )
    throw new MobileError(
      "MOBILE_CONFIGURATION_REQUIRED",
      "Configure an absolute Android adbPath.",
    );
  const adbPath = path.normalize(config.adbPath);

  return {
    adbPath,
    allowedDeviceRoots,
    dataDirectory: dataDirectory as string | undefined,
    appCards: appCards as AppCardProviderOptions | undefined,
  };
}
