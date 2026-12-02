import { randomUUID } from "node:crypto";
import { assertActive, MobileError } from "../../core/errors.js";
import { withDeviceLock } from "../../core/locks.js";
import type {
  ActionReceipt,
  DeviceCapabilities,
  DeviceInfo,
  MediaResult,
  MobileAction,
  MobileCallContext,
  MobileSession,
  NodeReference,
  ScreenObservation,
  UINode,
} from "../../core/types.js";
import { parseWdaSource } from "./source.js";
import { WdaTransport } from "./transport.js";

export const wdaPackageVersion = "17.2.0";

export interface IOSWdaDriverOptions {
  endpoint: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
}

export interface IOSWdaConnectInput {
  device: DeviceInfo;
  bundleId?: string;
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new MobileError(
      "MOBILE_PROTOCOL_ERROR",
      "WDA returned an invalid object.",
    );
  return value as Record<string, unknown>;
}

export class IOSWdaDriver {
  readonly transport: WdaTransport;
  constructor(options: IOSWdaDriverOptions) {
    this.transport = new WdaTransport(
      options.endpoint,
      options.timeoutMs,
      options.maxResponseBytes,
    );
  }
  prepare(input: IOSWdaConnectInput): IOSWdaSession {
    return new IOSWdaSession(this.transport, input);
  }
  async connect(
    input: IOSWdaConnectInput,
    context?: MobileCallContext,
  ): Promise<IOSWdaSession> {
    const session = this.prepare(input);
    await session.start(context);
    return session;
  }
}

/** An explicit, dedicated WDA endpoint must already be running on the selected device. */
export class IOSWdaSession implements MobileSession {
  readonly device: DeviceInfo;
  readonly closed: Promise<void>;
  #resolveClosed: () => void;
  #generation = 0;
  #sessionId?: string;
  #started = false;
  #disposed = false;
  #creationUnknown = false;
  #observation?: ScreenObservation;
  #source?: string;
  readonly #key: string;

  constructor(
    readonly transport: WdaTransport,
    private readonly input: IOSWdaConnectInput,
  ) {
    if (
      input.device.platform !== "ios" ||
      !input.device.id ||
      (input.bundleId !== undefined &&
        !/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(input.bundleId))
    ) {
      throw new MobileError(
        "MOBILE_INVALID_ARGUMENT",
        "Select an iOS device and a valid optional bundle identifier.",
      );
    }
    this.input = { ...input, device: { ...input.device } };
    this.device = {
      ...input.device,
      driverId:
        input.device.transport === "simulator" ? "ios-simulator" : "ios-wda",
      status: "offline",
    };
    const closed = Promise.withResolvers<void>();
    this.closed = closed.promise;
    this.#resolveClosed = () => closed.resolve();
    this.#key = `wda:${transport.endpoint.origin}`;
  }

  get generation(): number {
    return this.#generation;
  }

  async start(context: MobileCallContext = {}): Promise<void> {
    await withDeviceLock(this.#key, context, async () => {
      assertActive(context);
      if (this.#disposed || this.#started || this.#creationUnknown)
        throw new MobileError(
          "MOBILE_WDA_NOT_READY",
          "The WDA session cannot be started again.",
        );
      context.authorize?.({
        type: "connection",
        value: this.device.id,
        access: "connect",
      });
      const status = await this.transport.call("GET", "/status", context);
      const value = object(status.value);
      if (value.ready !== true)
        throw new MobileError("MOBILE_WDA_NOT_READY", "WDA is not ready.");
      if (status.sessionId)
        throw new MobileError(
          "MOBILE_DEVICE_BUSY",
          "The selected WDA endpoint already owns a session.",
        );
      let created;
      try {
        created = await this.transport.call("POST", "/session", context, {
          capabilities: {
            alwaysMatch: {
              ...(this.input.bundleId ? { bundleId: this.input.bundleId } : {}),
              shouldTerminateApp: false,
            },
          },
        });
      } catch (error) {
        this.#creationUnknown =
          error instanceof MobileError && error.effect === "unknown";
        throw error;
      }
      let result: Record<string, unknown>;
      try {
        result = object(created.value);
      } catch {
        this.#creationUnknown = true;
        throw new MobileError(
          "MOBILE_PROTOCOL_ERROR",
          "WDA returned an invalid session creation result.",
          { effect: "unknown" },
        );
      }
      const sessionId =
        typeof result.sessionId === "string"
          ? result.sessionId
          : created.sessionId;
      if (!sessionId || !/^[A-Za-z0-9-]{1,128}$/.test(sessionId)) {
        this.#creationUnknown = true;
        throw new MobileError(
          "MOBILE_PROTOCOL_ERROR",
          "WDA created a session without a usable session identifier.",
          { effect: "unknown" },
        );
      }
      this.#sessionId = sessionId;
      this.#started = true;
      this.#generation++;
      this.device.status = "online";
      const os =
        value.os && typeof value.os === "object"
          ? (value.os as Record<string, unknown>)
          : undefined;
      if (typeof os?.version === "string") this.device.osVersion = os.version;
    });
  }

  #ready(context?: MobileCallContext): string {
    assertActive(context);
    if (!this.#started || this.#disposed || !this.#sessionId)
      throw new MobileError(
        "MOBILE_WDA_NOT_READY",
        "The WDA session is not active.",
      );
    return `/session/${this.#sessionId}`;
  }

  async capabilities(
    context: MobileCallContext = {},
  ): Promise<DeviceCapabilities> {
    this.#ready(context);
    context.authorize?.({
      type: "connection",
      value: this.device.id,
      access: "read",
    });
    await this.transport.call("GET", "/status", context);
    return {
      platform: "ios",
      driverId: this.device.driverId,
      driverVersion: "0.1.0",
      protocolVersion: "webdriver",
      items: [
        { id: "DEV-02", status: "available" },
        {
          id: "OBS-01",
          status: "available",
          constraints: { source: "wda-xctest" },
        },
        { id: "OBS-03", status: "available" },
        {
          id: "ACT-01",
          status: "available",
          constraints: { coordinateUnit: "pt" },
        },
        {
          id: "ACT-04",
          status: "degraded",
          reason:
            "Focused text input is supported. Clearing and arbitrary key commands require additional WDA adapters.",
        },
        {
          id: "SMS-02",
          status: "unsupported",
          reason: "XCTest does not provide a system SMS gateway.",
        },
        {
          id: "EVT-01",
          status: "unsupported",
          reason: "XCTest does not provide a system notification listener.",
        },
      ],
    };
  }

  observe(context: MobileCallContext = {}): Promise<ScreenObservation> {
    return withDeviceLock(this.#key, context, async () => {
      const prefix = this.#ready(context);
      context.authorize?.({
        type: "connection",
        value: this.device.id,
        access: "read",
      });
      this.#observation = undefined;
      this.#source = undefined;
      this.#generation++;
      const source = await this.transport.call(
        "GET",
        `${prefix}/source?format=xml`,
        context,
      );
      if (typeof source.value !== "string")
        throw new MobileError(
          "MOBILE_PROTOCOL_ERROR",
          "WDA returned a non-XML UI source.",
        );
      const size = object(
        (await this.transport.call("GET", `${prefix}/window/size`, context))
          .value,
      );
      if (
        typeof size.width !== "number" ||
        typeof size.height !== "number" ||
        !Number.isFinite(size.width) ||
        !Number.isFinite(size.height) ||
        size.width <= 0 ||
        size.height <= 0
      ) {
        throw new MobileError(
          "MOBILE_PROTOCOL_ERROR",
          "WDA returned invalid point display dimensions.",
        );
      }
      const observationId = randomUUID();
      const tree = parseWdaSource(source.value, observationId);
      const observation: ScreenObservation = {
        observationId,
        deviceId: this.device.id,
        sessionGeneration: this.#generation,
        observedAt: Date.now(),
        display: {
          width: size.width,
          height: size.height,
          coordinateUnit: "pt",
        },
        tree,
        coverage: {
          complete: false,
          warnings: [
            "XCTest exposes the active application UI snapshot, which may omit inaccessible and offscreen content.",
          ],
          source: "wda-xctest",
        },
      };
      this.#observation = observation;
      this.#source = source.value;
      return structuredClone(observation);
    });
  }

  screenshot(context: MobileCallContext = {}): Promise<MediaResult> {
    return withDeviceLock(this.#key, context, async () => {
      const prefix = this.#ready(context);
      context.authorize?.({
        type: "connection",
        value: this.device.id,
        access: "read",
      });
      const result = await this.transport.call(
        "GET",
        `${prefix}/screenshot`,
        context,
      );
      if (
        typeof result.value !== "string" ||
        !/^[A-Za-z0-9+/]*={0,2}$/.test(result.value)
      )
        throw new MobileError(
          "MOBILE_PROTOCOL_ERROR",
          "WDA returned an invalid screenshot encoding.",
        );
      const data = Buffer.from(result.value, "base64");
      if (
        data.length < 24 ||
        !data
          .subarray(0, 8)
          .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
        data.toString("ascii", 12, 16) !== "IHDR"
      ) {
        throw new MobileError(
          "MOBILE_PROTOCOL_ERROR",
          "WDA returned an invalid PNG screenshot.",
        );
      }
      const width = data.readUInt32BE(16);
      const height = data.readUInt32BE(20);
      if (!width || !height || width > 32_768 || height > 32_768)
        throw new MobileError(
          "MOBILE_PROTOCOL_ERROR",
          "WDA returned invalid screenshot dimensions.",
        );
      return { data, mimeType: "image/png", width, height };
    });
  }

  act(
    action: MobileAction,
    context: MobileCallContext = {},
  ): Promise<ActionReceipt> {
    return withDeviceLock(this.#key, context, () => this.#act(action, context));
  }

  async #act(
    action: MobileAction,
    context: MobileCallContext,
  ): Promise<ActionReceipt> {
    const prefix = this.#ready(context);
    context.authorize?.({
      type: "connection",
      value: this.device.id,
      access: "write",
    });
    let route: string;
    let input: Record<string, unknown>;
    const point = (x: number, y: number, unit: string) => {
      if (
        unit !== "pt" ||
        !Number.isFinite(x) ||
        !Number.isFinite(y) ||
        x < 0 ||
        y < 0
      )
        throw new MobileError(
          "MOBILE_INVALID_ARGUMENT",
          "iOS coordinates must be finite non-negative points.",
        );
      const display = this.#observation?.display;
      if (display && (x >= display.width || y >= display.height))
        throw new MobileError(
          "MOBILE_INVALID_ARGUMENT",
          "The point is outside the observed iOS display.",
        );
    };
    if (action.type === "tap") {
      point(action.x, action.y, action.coordinateUnit);
      route = "/wda/tap";
      input = { x: action.x, y: action.y };
    } else if (action.type === "swipe") {
      point(action.startX, action.startY, action.coordinateUnit);
      point(action.endX, action.endY, action.coordinateUnit);
      const durationMs = action.durationMs ?? 300;
      if (!Number.isFinite(durationMs) || durationMs < 1 || durationMs > 10_000)
        throw new MobileError(
          "MOBILE_INVALID_ARGUMENT",
          "Swipe duration must be between 1 and 10000 milliseconds.",
        );
      route = "/wda/dragfromtoforduration";
      input = {
        fromX: action.startX,
        fromY: action.startY,
        toX: action.endX,
        toY: action.endY,
        duration: durationMs / 1000,
      };
    } else if (action.type === "type") {
      if (typeof action.text !== "string" || action.text.length > 100_000)
        throw new MobileError(
          "MOBILE_INVALID_ARGUMENT",
          "The text exceeds the input limit.",
        );
      if (action.clearFirst)
        throw new MobileError(
          "MOBILE_CAPABILITY_UNAVAILABLE",
          "Clearing focused iOS input requires an element-specific adapter.",
        );
      route = "/wda/keys";
      input = { value: [...action.text] };
    } else {
      throw new MobileError(
        "MOBILE_CAPABILITY_UNAVAILABLE",
        "This action is not implemented by the WDA adapter.",
      );
    }
    const startedAt = Date.now();
    this.#generation++;
    this.#observation = undefined;
    this.#source = undefined;
    await this.transport.call("POST", prefix + route, context, input);
    return {
      actionId: randomUUID(),
      deviceId: this.device.id,
      startedAt,
      completedAt: Date.now(),
      status: "completed",
      effect: "unknown",
      driver: this.device.driverId,
    };
  }

  tapNode(
    reference: NodeReference,
    context: MobileCallContext = {},
  ): Promise<ActionReceipt> {
    return withDeviceLock(this.#key, context, async () => {
      this.#ready(context);
      const observation = this.#observation;
      if (!observation || observation.observationId !== reference.observationId)
        throw new MobileError(
          "MOBILE_STALE_OBSERVATION",
          "Observe the iOS device again before using this node.",
        );
      const pending: UINode[] = [...observation.tree];
      let target: UINode | undefined;
      while (pending.length) {
        const node = pending.pop()!;
        if (node.id === reference.nodeId) {
          target = node;
          break;
        }
        pending.push(...node.children);
      }
      if (
        !target?.bounds ||
        !target.enabled ||
        !target.visible ||
        target.bounds.width <= 0 ||
        target.bounds.height <= 0
      )
        throw new MobileError(
          "MOBILE_INVALID_ARGUMENT",
          "The iOS node is not currently actionable.",
        );
      context.authorize?.({
        type: "connection",
        value: this.device.id,
        access: "read",
      });
      const current = await this.transport.call(
        "GET",
        this.#ready(context) + "/source?format=xml",
        context,
      );
      if (current.value !== this.#source) {
        this.#observation = undefined;
        this.#source = undefined;
        this.#generation++;
        throw new MobileError(
          "MOBILE_STALE_OBSERVATION",
          "The iOS UI changed before the node action. Observe it again.",
        );
      }
      const b = target.bounds;
      return this.#act(
        {
          type: "tap",
          x: b.x + b.width / 2,
          y: b.y + b.height / 2,
          coordinateUnit: "pt",
        },
        context,
      );
    });
  }

  close(): Promise<void> {
    return withDeviceLock(this.#key, undefined, async () => {
      if (this.#disposed) return;
      if (this.#creationUnknown)
        throw new MobileError(
          "MOBILE_ACTION_EFFECT_UNKNOWN",
          "WDA session creation was not confirmed. Inspect the dedicated WDA endpoint before releasing its resource.",
          { effect: "unknown" },
        );
      if (this.#sessionId) {
        try {
          await this.transport.call("DELETE", `/session/${this.#sessionId}`);
        } catch (error) {
          this.device.status = "unknown";
          throw error;
        }
      }
      this.#disposed = true;
      this.#sessionId = undefined;
      this.#observation = undefined;
      this.#source = undefined;
      this.device.status = "offline";
      this.#resolveClosed();
    });
  }
  dispose(): Promise<void> {
    return this.close();
  }
}
