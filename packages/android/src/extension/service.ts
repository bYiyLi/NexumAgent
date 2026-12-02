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
} {
  if (
    Object.keys(config).some(
      (key) =>
        key !== "adbPath" &&
        key !== "allowedDeviceRoots" &&
        key !== "dataDirectory",
    )
  )
    throw new MobileError(
      "MOBILE_CONFIGURATION_REQUIRED",
      "The Android extension configuration has unsupported fields.",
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
  };
}
