import {
  scrollUntil as searchByScrolling,
  type ScrollUntilInput,
  type ScrollUntilResult,
} from "../../core/ui.js";
import { randomUUID } from "node:crypto";
import { assertActive, MobileError } from "../../core/errors.js";
import {
  advanceDeviceGeneration,
  deviceGeneration,
  deviceLockKey,
  withDeviceLock,
} from "../../core/locks.js";
import type {
  ActionReceipt,
  DeviceCapabilities,
  DeviceInfo,
  DisplayMetrics,
  MediaResult,
  MobileAction,
  MobileCallContext,
  MobileSession,
  NodeReference,
  ScreenObservation,
  UINode,
} from "../../core/types.js";
import {
  AdbCommandRunner,
  deviceId,
  deviceSerial,
  type AdbOptions,
} from "./process.js";
import { parseUiAutomator } from "./xml.js";

export {
  AdbCommandRunner,
  deviceId,
  deviceSerial,
  quoteShellArgument,
} from "./process.js";
export type { AdbOptions } from "./process.js";

function identity(serial: string, state: string, model?: string): DeviceInfo {
  return {
    id: deviceId(serial),
    platform: "android",
    formFactor: serial.startsWith("emulator-") ? "emulator" : "unknown",
    name: model?.replaceAll("_", " ") || "Android device",
    model,
    transport: serial.startsWith("emulator-")
      ? "emulator"
      : serial.includes(":")
        ? "tcpip"
        : "usb",
    driverId: "android-adb",
    status:
      state === "device"
        ? "online"
        : state === "offline"
          ? "offline"
          : state === "unauthorized"
            ? "unauthorized"
            : "unknown",
  };
}

export function parseAdbDevices(output: string): DeviceInfo[] {
  return output
    .split(/\r?\n/)
    .filter(
      (line) =>
        line.trim() &&
        !line.startsWith("List of devices") &&
        !line.startsWith("*"),
    )
    .map((line) => {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 2)
        throw new MobileError(
          "MOBILE_INVALID_DEVICE_LIST",
          "ADB returned a malformed device list.",
        );
      return identity(
        parts[0]!,
        parts[1]!,
        parts.find((part) => part.startsWith("model:"))?.slice(6),
      );
    });
}

export function pngMetrics(data: Uint8Array): {
  width: number;
  height: number;
} {
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (
    bytes.length < 33 ||
    !bytes
      .subarray(0, 8)
      .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
    bytes.toString("ascii", 12, 16) !== "IHDR"
  ) {
    throw new MobileError(
      "MOBILE_INVALID_SCREENSHOT",
      "The device did not return a PNG screenshot.",
    );
  }
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  if (!width || !height || width > 32768 || height > 32768)
    throw new MobileError(
      "MOBILE_INVALID_SCREENSHOT",
      "Screenshot dimensions are invalid.",
    );
  return { width, height };
}

function displayMetrics(text: string, rotation = 0): DisplayMetrics {
  const sizes = [
    ...text.matchAll(/(?:Physical|Override) size:\s*(\d+)x(\d+)/g),
  ];
  const match = sizes.at(-1);
  if (!match)
    throw new MobileError(
      "MOBILE_DISPLAY_UNAVAILABLE",
      "Android display dimensions are unavailable.",
    );
  const width = Number(match[rotation % 2 ? 2 : 1]);
  const height = Number(match[rotation % 2 ? 1 : 2]);
  if (!width || !height || width > 32768 || height > 32768)
    throw new MobileError(
      "MOBILE_DISPLAY_UNAVAILABLE",
      "Android display dimensions are invalid.",
    );
  return {
    width,
    height,
    coordinateUnit: "px",
    orientation: width > height ? "landscape" : "portrait",
  };
}

function findNode(tree: UINode[], id: string): UINode | undefined {
  for (const node of tree) {
    if (node.id === id) return node;
    const found = findNode(node.children, id);
    if (found) return found;
  }
  return undefined;
}

export class AndroidAdbDriver {
  readonly runner: AdbCommandRunner;
  constructor(options: AdbOptions) {
    this.runner = new AdbCommandRunner(options);
  }

  async discover(context?: MobileCallContext): Promise<DeviceInfo[]> {
    context?.authorize?.({
      type: "connection",
      value: "android-adb",
      access: "discover",
    });
    const devices = parseAdbDevices(
      (await this.runner.run(["devices", "-l"], context)).toString("utf8"),
    );
    return devices.filter((device) => {
      context?.authorize?.({
        type: "connection",
        value: device.id,
        access: "read",
      });
      return true;
    });
  }

  prepare(input: { deviceId: string }): AndroidAdbSession {
    return new AndroidAdbSession(this.runner, input.deviceId);
  }

  async connect(
    input: { deviceId: string },
    context?: MobileCallContext,
  ): Promise<AndroidAdbSession> {
    const session = this.prepare(input);
    try {
      await session.start(context);
      return session;
    } catch (error) {
      await session.close();
      throw error;
    }
  }
}

export class AndroidAdbSession implements MobileSession {
  readonly runner: AdbCommandRunner;
  readonly serial: string;
  readonly closed: Promise<void>;
  #device: DeviceInfo;
  #ready = false;
  #closing = false;
  #controller = new AbortController();
  #pending = new Set<Promise<unknown>>();
  #closure = Promise.withResolvers<void>();
  #lastObservation?: ScreenObservation;
  #display?: DisplayMetrics;
  #start?: Promise<void>;

  constructor(runner: AdbCommandRunner, id: string) {
    this.runner = runner;
    this.serial = deviceSerial(id);
    this.#device = identity(this.serial, "unknown");
    this.closed = this.#closure.promise;
  }

  get device(): DeviceInfo {
    return { ...this.#device };
  }
  get generation(): number {
    return deviceGeneration(this.#lockKey());
  }

  async start(context?: MobileCallContext): Promise<void> {
    if (this.#start) return await this.#start;
    this.#start = this.#track(context, false, async (call) => {
      call.authorize?.({
        type: "connection",
        value: this.#device.id,
        access: "connect",
      });
      const state = (
        await this.runner.run(["-s", this.serial, "get-state"], call)
      )
        .toString()
        .trim();
      if (state !== "device")
        throw new MobileError(
          state === "unauthorized"
            ? "MOBILE_DEVICE_UNAUTHORIZED"
            : "MOBILE_DEVICE_OFFLINE",
          "The Android device is not ready.",
        );
      const props = (
        await this.runner.shell(this.serial, ["getprop"], call)
      ).toString();
      const property = (name: string) =>
        props
          .split(/\r?\n/)
          .find((line) => line.startsWith(`[${name}]: [`))
          ?.slice(name.length + 5, -1);
      this.#device = {
        ...identity(this.serial, state, property("ro.product.model")),
        osVersion: property("ro.build.version.release"),
        apiLevel: Number(property("ro.build.version.sdk")) || undefined,
        abi: property("ro.product.cpu.abi"),
      };
      this.#display = displayMetrics(
        (await this.runner.shell(this.serial, ["wm", "size"], call)).toString(),
      );
      advanceDeviceGeneration(this.#lockKey());
      this.#ready = true;
    });
    return await this.#start;
  }

  async capabilities(context?: MobileCallContext): Promise<DeviceCapabilities> {
    return await this.#track(context, true, async (call) => {
      call.authorize?.({
        type: "connection",
        value: this.#device.id,
        access: "read",
      });
      const state = (
        await this.runner.run(["-s", this.serial, "get-state"], call)
      )
        .toString()
        .trim();
      if (state !== "device")
        throw new MobileError(
          "MOBILE_DEVICE_OFFLINE",
          "The Android device is offline.",
        );
      return {
        platform: "android",
        driverId: "android-adb",
        driverVersion: "0.1.0",
        protocolVersion: "adb",
        items: [
          { id: "DEV-02", status: "available" },
          {
            id: "DEV-03",
            status: "available",
            constraints: { methods: ["health", "diagnose"] },
          },
          {
            id: "OBS-04",
            status: "available",
            constraints: { clockResolutionMs: 1000 },
          },
          { id: "OBS-05", status: "available" },
          {
            id: "ACT-03",
            status: "available",
            constraints: { maxScrolls: 50, timeoutMs: 60000 },
          },
          {
            id: "OBS-01",
            status: "unsupported",
            reason:
              "ADB exposes UIAutomator XML. AccessibilityService trees require Nexum Link.",
          },
          { id: "OBS-03", status: "available", constraints: { format: "png" } },
          {
            id: "ACT-01",
            status: "available",
            constraints: { coordinateUnit: "px" },
          },
          { id: "ACT-02", status: "available" },
          {
            id: "ACT-04",
            status: "degraded",
            reason:
              "ADB text input supports printable ASCII with an existing input focus. Unicode and clearInput require Nexum Link.",
            constraints: { defaultClearFirst: false, clearInput: false },
          },
          { id: "DRV-01", status: "available" },
        ],
      };
    });
  }

  async observe(context?: MobileCallContext): Promise<ScreenObservation> {
    return await this.#track(context, true, (call) =>
      withDeviceLock(this.#lockKey(), call, () => this.#observeLocked(call)),
    );
  }

  async #observeLocked(call: MobileCallContext): Promise<ScreenObservation> {
    call.authorize?.({
      type: "connection",
      value: this.#device.id,
      access: "read",
    });
    const generation = deviceGeneration(this.#lockKey()) + 1;
    const { tree, display } = await this.#readTree(call, generation);
    this.#display = display;
    advanceDeviceGeneration(this.#lockKey());
    const observation: ScreenObservation = {
      observationId: randomUUID(),
      deviceId: this.#device.id,
      sessionGeneration: generation,
      observedAt: Date.now(),
      display,
      tree,
      coverage: {
        complete: false,
        warnings: [
          "UIAutomator XML is a visible hierarchy snapshot, with no AccessibilityService node handles.",
        ],
        source: "uiautomator",
      },
    };
    const packageName = tree[0]?.native?.packageName;
    if (typeof packageName === "string" && packageName)
      observation.foregroundApp = { id: packageName, platform: "android" };
    this.#lastObservation = observation;
    return observation;
  }

  async scrollUntil(
    input: ScrollUntilInput,
    context?: MobileCallContext,
  ): Promise<ScrollUntilResult> {
    return await this.#track(context, true, (call) =>
      withDeviceLock(this.#lockKey(), call, () =>
        searchByScrolling(
          {
            observe: (active) => this.#observeLocked(active ?? call),
            scroll: (direction, active) =>
              this.#perform({ type: "scroll", direction }, active ?? call),
          },
          input,
          call,
        ),
      ),
    );
  }

  async #readTree(
    call: MobileCallContext,
    generation: number,
  ): Promise<{ tree: UINode[]; display: DisplayMetrics }> {
    call.authorize?.({
      type: "connection",
      value: this.#device.id,
      access: "read",
    });
    const remote = `/data/local/tmp/nexum-mobile-${randomUUID()}.xml`;
    let failure: unknown;
    try {
      await this.runner.shell(
        this.serial,
        ["uiautomator", "dump", remote],
        call,
      );
      const xml = (
        await this.runner.shell(this.serial, ["cat", remote], call)
      ).toString("utf8");
      const tree = parseUiAutomator(xml, generation);
      const rotation = Number(
        /<hierarchy\b[^>]*\brotation=["']([0-3])["']/.exec(xml)?.[1] ?? "0",
      );
      const display = displayMetrics(
        (await this.runner.shell(this.serial, ["wm", "size"], call)).toString(),
        rotation,
      );
      return { tree, display };
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      try {
        // Cleanup is bounded independently of the cancelled read request.
        await this.runner.shell(this.serial, ["rm", "-f", remote], {
          deadline: Date.now() + 3000,
          authorize: call.authorize,
        });
      } catch (cleanupError) {
        throw new MobileError(
          "MOBILE_CLEANUP_FAILED",
          "The temporary device hierarchy could not be removed. Device cleanup remains unconfirmed.",
          { cause: failure ?? cleanupError },
        );
      }
    }
  }

  async screenshot(context?: MobileCallContext): Promise<MediaResult> {
    return await this.#track(context, true, async (call) => {
      call.authorize?.({
        type: "connection",
        value: this.#device.id,
        access: "read",
      });
      const data = await this.runner.run(
        ["-s", this.serial, "exec-out", "screencap", "-p"],
        call,
      );
      return { data, mimeType: "image/png", ...pngMetrics(data) };
    });
  }

  async act(
    action: MobileAction,
    context?: MobileCallContext,
  ): Promise<ActionReceipt> {
    return await this.#track(context, true, (call) =>
      withDeviceLock(this.#lockKey(), call, () => this.#perform(action, call)),
    );
  }

  async tapNode(
    reference: NodeReference,
    context?: MobileCallContext,
  ): Promise<ActionReceipt> {
    return await this.#track(context, true, (call) =>
      withDeviceLock(this.#lockKey(), call, async () => {
        const observation = this.#lastObservation;
        if (
          !observation ||
          observation.observationId !== reference.observationId ||
          observation.sessionGeneration !== this.generation
        ) {
          throw new MobileError(
            "MOBILE_STALE_OBSERVATION",
            "Observe the device again before using this node.",
          );
        }
        const node = findNode(observation.tree, reference.nodeId);
        if (!node?.bounds || !node.enabled || !node.visible || !node.clickable)
          throw new MobileError(
            "MOBILE_INVALID_TARGET",
            "The observed node is not a visible enabled clickable target.",
          );
        const current = await this.#readTree(
          call,
          observation.sessionGeneration,
        );
        if (
          JSON.stringify(current.tree) !== JSON.stringify(observation.tree) ||
          JSON.stringify(current.display) !==
            JSON.stringify(observation.display)
        ) {
          advanceDeviceGeneration(this.#lockKey());
          this.#lastObservation = undefined;
          throw new MobileError(
            "MOBILE_STALE_OBSERVATION",
            "The Android interface changed. Observe again before selecting a node.",
          );
        }
        const { x, y, width, height } = node.bounds;
        if (!width || !height)
          throw new MobileError(
            "MOBILE_INVALID_TARGET",
            "The observed node has empty bounds.",
          );
        return await this.#perform(
          {
            type: "tap",
            x: Math.floor(x + width / 2),
            y: Math.floor(y + height / 2),
            coordinateUnit: "px",
          },
          call,
        );
      }),
    );
  }

  async #perform(
    action: MobileAction,
    call: MobileCallContext,
  ): Promise<ActionReceipt> {
    call.authorize?.({
      type: "connection",
      value: this.#device.id,
      access: "write",
    });
    assertActive(call);
    const commands = this.#commands(action);
    const receipt: ActionReceipt = {
      actionId: randomUUID(),
      deviceId: this.#device.id,
      startedAt: Date.now(),
      status: "completed",
      effect: "unknown",
      driver: "android-adb",
    };
    let dispatched = false;
    try {
      for (const args of commands) {
        await this.runner.shell(this.serial, args, call, true);
        dispatched = true;
      }
    } catch (error) {
      const mobile =
        error instanceof MobileError
          ? error
          : new MobileError("MOBILE_ADB_FAILED", "The Android action failed.", {
              effect: "unknown",
            });
      receipt.status =
        mobile.effect === "unknown" || dispatched
          ? "unknown"
          : mobile.code === "MOBILE_CANCELLED"
            ? "cancelled"
            : "failed";
      receipt.effect = dispatched ? "unknown" : mobile.effect;
      receipt.error = { ...mobile.toJSON(), effect: receipt.effect };
    } finally {
      advanceDeviceGeneration(this.#lockKey());
      this.#lastObservation = undefined;
    }
    receipt.completedAt = Date.now();
    return receipt;
  }

  #commands(action: MobileAction): string[][] {
    const point = (x: number, y: number, unit: string) => {
      if (
        unit !== "px" ||
        !Number.isSafeInteger(x) ||
        !Number.isSafeInteger(y) ||
        x < 0 ||
        y < 0 ||
        x >= this.#display!.width ||
        y >= this.#display!.height
      ) {
        throw new MobileError(
          "MOBILE_INVALID_ARGUMENT",
          "Android coordinates must be integer pixels inside the observed display.",
        );
      }
    };
    const duration = (value: number) => {
      if (!Number.isSafeInteger(value) || value < 1 || value > 60_000)
        throw new MobileError(
          "MOBILE_INVALID_ARGUMENT",
          "Gesture duration must be between 1 and 60000 milliseconds.",
        );
      return String(value);
    };
    switch (action.type) {
      case "tap":
      case "doubleTap": {
        point(action.x, action.y, action.coordinateUnit);
        const command = ["input", "tap", String(action.x), String(action.y)];
        return action.type === "doubleTap" ? [command, command] : [command];
      }
      case "longPress":
        point(action.x, action.y, action.coordinateUnit);
        return [
          [
            "input",
            "swipe",
            String(action.x),
            String(action.y),
            String(action.x),
            String(action.y),
            duration(action.durationMs),
          ],
        ];
      case "swipe":
        point(action.startX, action.startY, action.coordinateUnit);
        point(action.endX, action.endY, action.coordinateUnit);
        return [
          [
            "input",
            "swipe",
            String(action.startX),
            String(action.startY),
            String(action.endX),
            String(action.endY),
            duration(action.durationMs ?? 300),
          ],
        ];
      case "scroll": {
        if (
          !["up", "down", "left", "right"].includes(action.direction) ||
          (action.distance !== undefined &&
            (!Number.isFinite(action.distance) ||
              action.distance <= 0 ||
              action.distance > 100000))
        ) {
          throw new MobileError(
            "MOBILE_INVALID_ARGUMENT",
            "Scroll requires a direction and a bounded positive distance.",
          );
        }
        const display = this.#display!;
        const horizontal =
          action.direction === "left" || action.direction === "right";
        const extent = horizontal ? display.width : display.height;
        const distance = Math.min(
          action.distance ?? extent * 0.6,
          extent * 0.6,
        );
        const lower = Math.max(0, Math.floor(extent / 2 - distance / 2));
        const upper = Math.min(
          extent - 1,
          Math.floor(extent / 2 + distance / 2),
        );
        const forward =
          action.direction === "down" || action.direction === "right";
        const start = forward ? upper : lower;
        const end = forward ? lower : upper;
        const x = Math.floor(display.width / 2);
        const y = Math.floor(display.height / 2);
        return this.#commands({
          type: "swipe",
          startX: horizontal ? start : x,
          startY: horizontal ? y : start,
          endX: horizontal ? end : x,
          endY: horizontal ? y : end,
          coordinateUnit: "px",
          durationMs: 300,
        });
      }
      case "type": {
        if (
          !action.text ||
          action.text.length > 4096 ||
          /[^\x20-\x7e]/.test(action.text)
        )
          throw new MobileError(
            "MOBILE_INVALID_ARGUMENT",
            "ADB typing requires 1–4096 printable ASCII characters. Use Nexum Link for Unicode.",
          );
        if (action.clearFirst)
          throw new MobileError(
            "MOBILE_CAPABILITY_UNAVAILABLE",
            "ADB cannot reliably clear the focused field. Use Nexum Link.",
          );
        // Android input replaces %s with a space, so split literal %s sequences.
        const chunks = action.text.split(/(?<=%)(?=s)/);
        return chunks.map((text) => [
          "input",
          "text",
          text.replaceAll(" ", "%s"),
        ]);
      }
      case "pressKey": {
        const keys: Record<string, string> = {
          enter: "KEYCODE_ENTER",
          back: "KEYCODE_BACK",
          home: "KEYCODE_HOME",
          tab: "KEYCODE_TAB",
          backspace: "KEYCODE_DEL",
          escape: "KEYCODE_ESCAPE",
          app_switch: "KEYCODE_APP_SWITCH",
        };
        const key = keys[action.key.toLowerCase()];
        if (!key)
          throw new MobileError(
            "MOBILE_INVALID_ARGUMENT",
            "The requested Android key is unavailable.",
          );
        return [["input", "keyevent", key]];
      }
      case "global": {
        const keys: Record<string, string> = {
          back: "KEYCODE_BACK",
          home: "KEYCODE_HOME",
          app_switch: "KEYCODE_APP_SWITCH",
        };
        const key = keys[action.action];
        if (key) return [["input", "keyevent", key]];
        throw new MobileError(
          "MOBILE_CAPABILITY_UNAVAILABLE",
          "This Android global action requires Nexum Link.",
        );
      }
      default:
        throw new MobileError(
          "MOBILE_CAPABILITY_UNAVAILABLE",
          "This action requires Nexum Link.",
        );
    }
  }

  #lockKey(): string {
    return deviceLockKey(this.serial);
  }

  async #track<T>(
    context: MobileCallContext | undefined,
    requireReady: boolean,
    task: (call: MobileCallContext) => Promise<T>,
  ): Promise<T> {
    if (this.#closing || (requireReady && !this.#ready))
      throw new MobileError(
        "MOBILE_SESSION_CLOSED",
        "The Android session is not ready.",
      );
    const signal = context?.signal
      ? AbortSignal.any([context.signal, this.#controller.signal])
      : this.#controller.signal;
    const call = { ...context, signal };
    assertActive(call);
    const pending = task(call);
    this.#pending.add(pending);
    try {
      return await pending;
    } finally {
      this.#pending.delete(pending);
    }
  }

  async close(): Promise<void> {
    if (this.#closing) return await this.closed;
    this.#closing = true;
    this.#controller.abort();
    await Promise.allSettled([...this.#pending]);
    this.#ready = false;
    this.#lastObservation = undefined;
    advanceDeviceGeneration(this.#lockKey());
    this.#closure.resolve();
  }

  async dispose(): Promise<void> {
    await this.close();
  }
}
