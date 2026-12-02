import type { Invocation } from "@nexum-hub/sdk";
import { MobileError } from "../core/errors.js";
import type { MobileCallContext, MobileSession } from "../core/types.js";
import type { MobileService } from "./service.js";
import type { RegisterMethod } from "./android-methods.js";

export interface CompanionMethods {
  events(
    input: { sinceSequence?: number },
    context?: MobileCallContext,
  ): Promise<Record<string, unknown>>;
  acknowledgeEvents(
    input: { sequence: number },
    context?: MobileCallContext,
  ): Promise<Record<string, unknown>>;
  deviceStatus(context?: MobileCallContext): Promise<Record<string, unknown>>;
}

export function companionMethods(
  session: MobileSession,
): MobileSession & CompanionMethods {
  const candidate = session as MobileSession & Partial<CompanionMethods>;
  if (
    typeof candidate.events !== "function" ||
    typeof candidate.acknowledgeEvents !== "function" ||
    typeof candidate.deviceStatus !== "function"
  ) {
    throw new MobileError(
      "MOBILE_CAPABILITY_UNAVAILABLE",
      "This method requires a Nexum Android Companion session.",
    );
  }
  return candidate as MobileSession & CompanionMethods;
}

export function registerCompanionMethods(
  register: RegisterMethod,
  service: MobileService,
) {
  const schema = (
    properties: Record<string, unknown>,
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
  const session = (
    input: { connectionId: string },
    access: string,
    call: Invocation,
  ) => companionMethods(service.session(input.connectionId, access, call));
  register(
    "screen.phoneState",
    "读取 Nexum Companion 的设备状态与系统权限。",
    schema({}),
    (input, call) =>
      session(input, "read", call).deviceStatus(service.context(call)),
  );
  register(
    "events.poll",
    "读取 Companion 有界事件队列，返回序号与缺失范围。",
    schema({
      sinceSequence: {
        type: "integer",
        minimum: 0,
        maximum: Number.MAX_SAFE_INTEGER,
      },
    }),
    (input, call) =>
      session(input, "events.read", call).events(
        { sinceSequence: input.sinceSequence },
        service.context(call),
      ),
  );
  register(
    "events.ack",
    "确认已处理的 Companion 事件序号，释放对应队列条目。",
    schema(
      {
        sequence: {
          type: "integer",
          minimum: 0,
          maximum: Number.MAX_SAFE_INTEGER,
        },
      },
      ["sequence"],
    ),
    (input, call) =>
      session(input, "events.ack", call).acknowledgeEvents(
        { sequence: input.sequence },
        service.context(call),
      ),
  );
  const system = (
    input: { connectionId: string },
    access: string,
    call: Invocation,
  ) =>
    companionSystemMethods(service.session(input.connectionId, access, call));
  register(
    "clipboard.get",
    "读取获准 Android 剪贴板文本，设备权限不足时返回明确原因。",
    schema({}),
    (input, call) =>
      system(input, "clipboard.read", call).getClipboard(service.context(call)),
  );
  register(
    "clipboard.set",
    "写入获准 Android 剪贴板文本。",
    schema({ text: { type: "string", maxLength: 65536 } }, ["text"]),
    (input, call) =>
      system(input, "clipboard.write", call).setClipboard(
        { text: input.text },
        service.context(call),
      ),
  );
  register(
    "actions.screen.keepAwake",
    "设置 Nexum Companion 屏幕保活状态。",
    schema({ enabled: { type: "boolean" } }, ["enabled"]),
    (input, call) =>
      system(input, "screen.keepAwake", call).setKeepAwake(
        { enabled: input.enabled },
        service.context(call),
      ),
  );
  register(
    "actions.overlay.show",
    "显示 Nexum Companion 辅助浮层，可指定垂直偏移。",
    schema({ offset: { type: "integer", minimum: 0, maximum: 100000 } }),
    (input, call) =>
      system(input, "overlay.write", call).setOverlay(
        { visible: true, offset: input.offset },
        service.context(call),
      ),
  );
  register(
    "actions.overlay.hide",
    "隐藏 Nexum Companion 辅助浮层。",
    schema({}),
    (input, call) =>
      system(input, "overlay.write", call).setOverlay(
        { visible: false },
        service.context(call),
      ),
  );
}

export interface CompanionSystemMethods {
  getClipboard(context?: MobileCallContext): Promise<Record<string, unknown>>;
  setClipboard(
    input: { text: string },
    context?: MobileCallContext,
  ): Promise<Record<string, unknown>>;
  setKeepAwake(
    input: { enabled: boolean },
    context?: MobileCallContext,
  ): Promise<Record<string, unknown>>;
  setOverlay(
    input: { visible: boolean; offset?: number },
    context?: MobileCallContext,
  ): Promise<Record<string, unknown>>;
}

export function companionSystemMethods(
  session: MobileSession,
): MobileSession & CompanionSystemMethods {
  const candidate = session as MobileSession & Partial<CompanionSystemMethods>;
  if (
    typeof candidate.getClipboard !== "function" ||
    typeof candidate.setClipboard !== "function" ||
    typeof candidate.setKeepAwake !== "function" ||
    typeof candidate.setOverlay !== "function"
  ) {
    throw new MobileError(
      "MOBILE_CAPABILITY_UNAVAILABLE",
      "This method requires a Nexum Android Companion session.",
    );
  }
  return candidate as MobileSession & CompanionSystemMethods;
}
