import path from "node:path";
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
        "The mobile connection is unavailable.",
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
  readonly #adbPath?: string;
  #stopped = false;

  constructor(
    host: ExtensionHost,
    drivers: ReadonlyMap<string, MobileDriver>,
    adbPath?: string,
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

  async discover(
    input: { platforms?: ("android" | "ios")[] },
    call: Invocation,
  ): Promise<DeviceInfo[]> {
    const context = this.context(call);
    call.authorize({
      type: "connection",
      value: "mobile:discovery",
      access: "read",
    });
    const ids = ["android-adb", "ios-simulator"].filter(
      (id) =>
        !input.platforms ||
        input.platforms.includes(id === "android-adb" ? "android" : "ios"),
    );
    const devices: DeviceInfo[] = [];
    for (const id of ids) {
      const driver = this.#drivers.get(id);
      if (!driver) continue;
      this.#authorizeTool(id, call);
      devices.push(...(await driver.discover(context)));
    }
    return devices;
  }

  async connect(
    input: { deviceId: string; driverId?: string },
    call: Invocation,
  ) {
    const context = this.context(call);
    const driverId =
      input.driverId ??
      (input.deviceId.startsWith("ios-simulator:")
        ? "ios-simulator"
        : "android-adb");
    const driver = this.#drivers.get(driverId);
    if (!driver)
      throw new MobileError(
        "MOBILE_DRIVER_NOT_FOUND",
        "Select an available mobile driver.",
      );
    call.authorize({
      type: "connection",
      value: input.deviceId,
      access: "connect",
    });
    this.#authorizeTool(driverId, call);
    this.#host.authorize({
      type: "connection",
      value: input.deviceId,
      access: "connect",
    });
    if (driverId.startsWith("android") && this.#adbPath)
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
        "The mobile connection is unavailable.",
      );
    call.authorize({ type: "resource", value: connectionId, access });
    call.authorize({ type: "connection", value: ref.value.deviceId, access });
    this.#authorizeTool(ref.value.driverId, call);
    return ref.value.session;
  }

  async disconnect(connectionId: string, call: Invocation) {
    this.session(connectionId, "disconnect", call);
    const ref = this.#connections.get(connectionId)!;
    await ref.value.dispose();
    await ref.value.closed;
    return { connectionId, state: "closed" as const };
  }

  async dispose(): Promise<void> {
    this.#stopped = true;
    const results = await Promise.allSettled(
      [...this.#connections.values()].map(async (ref) => {
        await ref.value.dispose();
        await ref.value.closed;
      }),
    );
    const failures = results.filter((result) => result.status === "rejected");
    if (failures.length)
      throw new MobileError(
        "MOBILE_CLOSE_FAILED",
        "Mobile resources have not all closed.",
      );
  }

  #authorizeTool(driverId: string, call: Invocation) {
    if (driverId.startsWith("android") && this.#adbPath)
      call.authorize({ type: "path", value: this.#adbPath, access: "execute" });
  }

  #assertAvailable(call: Invocation) {
    assertActive(call);
    if (this.#stopped || this.#host.signal.aborted) {
      throw new MobileError(
        "MOBILE_EXTENSION_CLOSED",
        "The mobile extension is stopping.",
      );
    }
  }
}

export function configuredMobileOptions(
  config: Readonly<Record<string, unknown>>,
): {
  adbPath?: string;
  allowedDeviceRoots: string[];
  dataDirectory?: string;
  iosSimulator?: { deviceId: string; endpoint: string };
} {
  if (
    Object.keys(config).some(
      (key) =>
        key !== "adbPath" &&
        key !== "iosSimulator" &&
        key !== "allowedDeviceRoots" &&
        key !== "dataDirectory",
    )
  )
    throw new MobileError(
      "MOBILE_CONFIGURATION_REQUIRED",
      "The mobile extension configuration has unsupported fields.",
    );
  const dataDirectory = config.dataDirectory;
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
  let adbPath: string | undefined;
  if (config.adbPath !== undefined) {
    if (typeof config.adbPath !== "string" || !path.isAbsolute(config.adbPath))
      throw new MobileError(
        "MOBILE_CONFIGURATION_REQUIRED",
        "Configure an absolute adbPath.",
      );
    adbPath = path.normalize(config.adbPath);
  }
  let iosSimulator: { deviceId: string; endpoint: string } | undefined;
  if (config.iosSimulator !== undefined) {
    const value = config.iosSimulator as Record<string, unknown>;
    if (
      !value ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      Object.keys(value).some(
        (key) => !["deviceId", "endpoint"].includes(key),
      ) ||
      typeof value.deviceId !== "string" ||
      !/^ios-simulator:[0-9A-F-]{36}$/.test(value.deviceId) ||
      typeof value.endpoint !== "string"
    ) {
      throw new MobileError(
        "MOBILE_CONFIGURATION_REQUIRED",
        "Bind an iOS Simulator identity to its dedicated local WDA endpoint.",
      );
    }
    iosSimulator = { deviceId: value.deviceId, endpoint: value.endpoint };
  }
  if (!adbPath && !iosSimulator)
    throw new MobileError(
      "MOBILE_CONFIGURATION_REQUIRED",
      "Configure Android ADB or a dedicated iOS Simulator WDA endpoint.",
    );
  return {
    adbPath,
    iosSimulator,
    allowedDeviceRoots,
    dataDirectory: dataDirectory as string | undefined,
  };
}
