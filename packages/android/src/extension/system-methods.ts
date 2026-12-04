import { MobileError } from "../core/errors.js";
import type { MobileCallContext, MobileSession } from "../core/types.js";
import {
  projectSystemStatus,
  type SystemReadResults,
  type AndroidSystemStatus,
  type SystemActionResult,
  type SystemProxyInput,
} from "../system/index.js";
import type { RegisterMethod } from "./android-methods.js";
import type { MobileService } from "./service.js";

/** Implemented by the paired Android Companion driver; private transport stays in that driver. */
export interface AndroidSystemMethods {
  systemStatus(context?: MobileCallContext): Promise<AndroidSystemStatus>;
  setSystemTimezone(
    input: { id: string },
    context?: MobileCallContext,
  ): Promise<SystemActionResult>;
  connectSystemProxy(
    input: SystemProxyInput,
    context?: MobileCallContext,
  ): Promise<SystemActionResult>;
  disconnectSystemProxy(
    context?: MobileCallContext,
  ): Promise<SystemActionResult>;
  enableSystemKiosk(context?: MobileCallContext): Promise<SystemActionResult>;
  disableSystemKiosk(context?: MobileCallContext): Promise<SystemActionResult>;
}
export function systemMethods(
  session: MobileSession,
): MobileSession & AndroidSystemMethods {
  const candidate = session as MobileSession & Partial<AndroidSystemMethods>;
  if (
    [
      "systemStatus",
      "setSystemTimezone",
      "connectSystemProxy",
      "disconnectSystemProxy",
      "enableSystemKiosk",
      "disableSystemKiosk",
    ].some(
      (name) =>
        typeof candidate[name as keyof AndroidSystemMethods] !== "function",
    )
  )
    throw new MobileError(
      "MOBILE_CAPABILITY_UNAVAILABLE",
      "System controls require a paired Nexum Link session.",
    );
  return candidate as MobileSession & AndroidSystemMethods;
}

export function registerSystemMethods(
  register: RegisterMethod,
  service: MobileService,
) {
  const schema = (
    properties: Record<string, unknown> = {},
    required: string[] = [],
  ) => ({
    type: "object",
    properties: {
      connectionId: { type: "string", minLength: 1, maxLength: 1024 },
      ...properties,
    },
    required: ["connectionId", ...required],
    additionalProperties: false,
  });
  const reads: Array<{
    name: keyof SystemReadResults;
    description: string;
  }> = [
    {
      name: "device.system.status",
      description:
        "探测 Android 系统状态、当前角色和权限；读取成功不代表写操作已获权限。",
    },
    {
      name: "device.language.get",
      description: "读取系统语言列表；不把本 App 语言冒充全局语言。",
    },
    {
      name: "device.timezone.get",
      description: "读取系统时区、自动时区状态与当前真实写权限。",
    },
    {
      name: "device.proxy.status",
      description:
        "读取当前默认 HTTP 代理配置；不返回 PAC URL 或凭据，也不承诺所有流量遵从。",
    },
    {
      name: "device.kiosk.status",
      description:
        "读取当前 lock task 模式、自有 Activity 前台与 allowlist 状态。",
    },
    {
      name: "device.location.status",
      description: "读取位置硬件、开关和权限状态；不读取坐标。",
    },
    {
      name: "device.esim.status",
      description:
        "探测 eUICC 硬件、enabled 和本 App 权限；不读取订阅身份或 activation code。",
    },
    {
      name: "device.apn.status",
      description:
        "探测蜂窝硬件和 APN 权限 gate；不查询 APN 数据库或返回用户名、密码。",
    },
  ];
  for (const entry of reads)
    register(entry.name, entry.description, schema(), async (input, call) => {
      const session = systemMethods(
        service.session(input.connectionId, "system.status.read", call),
      );
      return projectSystemStatus(
        entry.name,
        await session.systemStatus(service.context(call)),
      );
    });
  register(
    "device.timezone.set",
    "仅在现有系统授权允许且自动时区关闭时设置时区，随后回读。",
    schema(
      {
        id: { type: "string", minLength: 1, maxLength: 128 },
      },
      ["id"],
    ),
    (input, call) => {
      const session = systemMethods(
        service.session(input.connectionId, "system.timezone.write", call),
      );
      if (typeof session.setSystemTimezone !== "function")
        throw new MobileError(
          "MOBILE_CAPABILITY_UNAVAILABLE",
          "The current driver does not implement timezone writes.",
        );
      return session.setSystemTimezone({ id: input.id }, service.context(call));
    },
  );
  register(
    "device.proxy.connect",
    "仅现成 Device Owner 设置无凭据的 recommended HTTP proxy，并回读有效默认配置。",
    schema(
      {
        host: { type: "string", minLength: 1, maxLength: 253 },
        port: { type: "integer", minimum: 1, maximum: 65535 },
        exclusions: {
          type: "array",
          maxItems: 64,
          items: { type: "string", minLength: 1, maxLength: 255 },
        },
      },
      ["host", "port"],
    ),
    (input, call) => {
      const session = systemMethods(
        service.session(input.connectionId, "system.proxy.write", call),
      );
      if (typeof session.connectSystemProxy !== "function")
        throw new MobileError(
          "MOBILE_CAPABILITY_UNAVAILABLE",
          "The current driver does not implement proxy writes.",
        );
      return session.connectSystemProxy(
        {
          host: input.host,
          port: input.port,
          ...(input.exclusions === undefined
            ? {}
            : { exclusions: input.exclusions }),
        },
        service.context(call),
      );
    },
  );
  for (const [name, method, domain, description] of [
    [
      "device.proxy.disconnect",
      "disconnectSystemProxy",
      "proxy",
      "仅现成 Device Owner 清除 recommended global proxy；网络自身代理可能继续存在。",
    ],
    [
      "device.kiosk.enable",
      "enableSystemKiosk",
      "kiosk",
      "仅锁定本次前台自有 Companion Activity，要求 Android 已允许 lock task。",
    ],
    [
      "device.kiosk.disable",
      "disableSystemKiosk",
      "kiosk",
      "仅退出由当前配对会话启动的自有 lock task，不停止外来锁定。",
    ],
  ] as const)
    register(name, description, schema(), (input, call) => {
      const session = systemMethods(
        service.session(
          input.connectionId,
          "system." + domain + ".write",
          call,
        ),
      );
      if (typeof session[method] !== "function")
        throw new MobileError(
          "MOBILE_CAPABILITY_UNAVAILABLE",
          "The current driver does not implement this system operation.",
        );
      return session[method](service.context(call));
    });
}
