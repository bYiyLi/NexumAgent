import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { callSignal, MobileError } from "../../core/errors.js";
import type { DeviceInfo, MobileCallContext } from "../../core/types.js";
import { IOSWdaSession } from "../ios-wda/index.js";
import { WdaTransport } from "../ios-wda/transport.js";

const execute = promisify(execFile);
const simulatorId =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface IOSDiagnostic {
  status: "healthy" | "blocked";
  checks: { id: string; status: "pass" | "fail"; message: string }[];
}

/** Parse the native simctl JSON result, preserving availability and boot state. */
export function parseSimulatorDevices(source: string): DeviceInfo[] {
  let data: unknown;
  try {
    data = JSON.parse(source);
  } catch {
    throw new MobileError(
      "MOBILE_PROTOCOL_ERROR",
      "simctl returned invalid JSON.",
    );
  }
  if (
    !data ||
    typeof data !== "object" ||
    !("devices" in data) ||
    !data.devices ||
    typeof data.devices !== "object"
  )
    throw new MobileError(
      "MOBILE_PROTOCOL_ERROR",
      "simctl returned an invalid device inventory.",
    );
  const result: DeviceInfo[] = [];
  for (const [runtime, entries] of Object.entries(data.devices)) {
    if (
      !runtime.startsWith("com.apple.CoreSimulator.SimRuntime.iOS-") ||
      !Array.isArray(entries)
    )
      continue;
    for (const device of entries) {
      if (
        !device ||
        typeof device !== "object" ||
        typeof device.udid !== "string" ||
        !simulatorId.test(device.udid) ||
        typeof device.name !== "string" ||
        typeof device.state !== "string"
      ) {
        throw new MobileError(
          "MOBILE_PROTOCOL_ERROR",
          "simctl returned an invalid iOS device entry.",
        );
      }
      result.push({
        id: `ios-simulator:${device.udid.toUpperCase()}`,
        name: device.name,
        platform: "ios",
        formFactor: "simulator",
        osVersion: runtime
          .slice("com.apple.CoreSimulator.SimRuntime.iOS-".length)
          .replaceAll("-", "."),
        transport: "simulator",
        driverId: "ios-simulator",
        status:
          device.isAvailable === true && device.state === "Booted"
            ? "online"
            : "offline",
      });
    }
  }
  return result;
}

export class IOSSimulatorDriver {
  async discover(context: MobileCallContext = {}): Promise<DeviceInfo[]> {
    if (process.platform !== "darwin")
      throw new MobileError(
        "MOBILE_CAPABILITY_UNAVAILABLE",
        "iOS Simulator discovery requires native macOS with Xcode.",
      );
    context.authorize?.({
      type: "connection",
      value: "ios-simulator:discovery",
      access: "read",
    });
    context.authorize?.({
      type: "path",
      value: "/usr/bin/xcrun",
      access: "execute",
    });
    try {
      const { stdout } = await execute(
        "/usr/bin/xcrun",
        ["simctl", "list", "devices", "--json"],
        {
          encoding: "utf8",
          signal: callSignal(context, 15_000),
          maxBuffer: 4 * 1024 * 1024,
          env: { ...process.env, LC_ALL: "C" },
        },
      );
      return parseSimulatorDevices(stdout);
    } catch (error) {
      if (error instanceof MobileError) throw error;
      if (context.signal?.aborted)
        throw new MobileError(
          "MOBILE_CANCELLED",
          "iOS Simulator discovery was cancelled.",
        );
      throw new MobileError(
        "MOBILE_WDA_NOT_READY",
        "iOS Simulator discovery needs an active Xcode installation with simctl and an installed iOS runtime.",
      );
    }
  }

  async diagnose(context: MobileCallContext = {}): Promise<IOSDiagnostic> {
    try {
      const devices = await this.discover(context);
      return {
        status: devices.length ? "healthy" : "blocked",
        checks: [
          {
            id: "simctl",
            status: "pass",
            message: "The selected Xcode provides simctl.",
          },
          {
            id: "ios-runtime",
            status: devices.length ? "pass" : "fail",
            message: devices.length
              ? "iOS Simulator devices were discovered. A booted device and dedicated WDA endpoint are required for control."
              : "No iOS Simulator devices were discovered.",
          },
        ],
      };
    } catch (error) {
      if (
        !(error instanceof MobileError) ||
        error.code === "MOBILE_CANCELLED" ||
        error.code === "MOBILE_DEADLINE_EXCEEDED"
      )
        throw error;
      return {
        status: "blocked",
        checks: [{ id: "simctl", status: "fail", message: error.message }],
      };
    }
  }

  prepare(input: {
    deviceId: string;
    endpoint: string;
    bundleId?: string;
  }): IOSWdaSession {
    const udid = input.deviceId.slice("ios-simulator:".length);
    if (!input.deviceId.startsWith("ios-simulator:") || !simulatorId.test(udid))
      throw new MobileError(
        "MOBILE_INVALID_ARGUMENT",
        "Select a discovered iOS Simulator identifier.",
      );
    return new IOSSimulatorSession(this, {
      ...input,
      deviceId: "ios-simulator:" + udid.toUpperCase(),
    });
  }

  async connect(
    input: { deviceId: string; endpoint: string; bundleId?: string },
    context: MobileCallContext = {},
  ): Promise<IOSWdaSession> {
    const session = this.prepare(input);
    await session.start(context);
    return session;
  }
}

class IOSSimulatorSession extends IOSWdaSession {
  constructor(
    private readonly driver: IOSSimulatorDriver,
    private readonly selected: {
      deviceId: string;
      endpoint: string;
      bundleId?: string;
    },
  ) {
    super(new WdaTransport(selected.endpoint), {
      device: {
        id: selected.deviceId,
        name: "iOS Simulator",
        platform: "ios",
        formFactor: "simulator",
        transport: "simulator",
        driverId: "ios-simulator",
        status: "offline",
      },
      bundleId: selected.bundleId,
    });
  }

  override async start(context: MobileCallContext = {}): Promise<void> {
    const device = (await this.driver.discover(context)).find(
      (item) => item.id === this.selected.deviceId,
    );
    if (!device)
      throw new MobileError(
        "MOBILE_DEVICE_NOT_FOUND",
        "The selected iOS Simulator was not discovered.",
      );
    if (device.status !== "online")
      throw new MobileError(
        "MOBILE_DEVICE_OFFLINE",
        "Boot the selected iOS Simulator before connecting its WDA endpoint.",
      );
    Object.assign(this.device, device, { status: "offline" });
    await super.start(context);
  }
}
