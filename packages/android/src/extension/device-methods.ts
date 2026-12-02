import type { RegisterMethod } from "./android-methods.js";
import type { MobileService } from "./service.js";
import type { AndroidDeviceServices } from "../drivers/android-adb/services.js";

export function registerDeviceMethods(
  register: RegisterMethod,
  service: MobileService,
  android: Pick<
    AndroidDeviceServices,
    "health" | "diagnose" | "time" | "timezone"
  >,
) {
  const schema = {
    type: "object",
    properties: {
      connectionId: { type: "string", minLength: 1, maxLength: 1024 },
    },
    required: ["connectionId"],
    additionalProperties: false,
  };
  const descriptions = {
    "devices.health":
      "读取 Android 当前连接健康状态，探测失败保留未知传输状态。",
    "devices.diagnose":
      "读取 Android 连接、Node 运行时、系统版本和自有 Companion 安装诊断。",
    "screen.time": "读取 Android 设备时间并声明读取精度。",
    "screen.timezone": "读取 Android 当前有效时区标识。",
  };
  for (const [name, method] of [
    ["devices.health", "health"],
    ["devices.diagnose", "diagnose"],
    ["screen.time", "time"],
    ["screen.timezone", "timezone"],
  ] as const) {
    register(name, descriptions[name], schema, (input, call) => {
      const session = service.session(input.connectionId, name, call);
      return android[method](
        { deviceId: session.device.id },
        service.context(call),
      );
    });
  }
}
