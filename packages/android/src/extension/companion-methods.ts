import type { Invocation } from "@nexum-hub/sdk";
import { MobileError } from "../core/errors.js";
import {
  publicPhoneState,
  type AndroidPhoneState,
} from "../core/phone-state.js";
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
  phoneState?(context?: MobileCallContext): Promise<AndroidPhoneState>;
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
      "This method requires a Nexum Link session.",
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
    "读取 Nexum Link 的真实前台、焦点、键盘与系统状态，未知字段保留原因。",
    schema({}),
    (input, call) =>
      companionPhoneState(session(input, "read", call), service.context(call)),
  );
  register(
    "events.subscribe",
    "显式启动 Nexum Link 受管事件源，耐久接受后确认设备队列。默认只保存在本地。",
    schema({}),
    (input, call) => service.subscribeEvents(input.connectionId, call),
  );
  register(
    "events.unsubscribe",
    "停止指定事件订阅并确认本次 Native lease 已释放。",
    schema(
      { subscriptionId: { type: "string", minLength: 1, maxLength: 1024 } },
      ["subscriptionId"],
    ),
    (input, call) => service.unsubscribeEvents(input, call),
  );
  const identifier = { type: "string", minLength: 1, maxLength: 2048 };
  // Explicit property declarations keep required/not branches valid under the Core's strict compiler.
  // The enclosing properties retain all value constraints; this helper only tests field presence.
  const present = (...names: string[]) => ({
    type: "object",
    properties: Object.fromEntries(names.map((name) => [name, true])),
    required: names,
  });
  const sourceOrConnection = [
    { ...present("sourceId"), not: present("connectionId") },
    { ...present("connectionId"), not: present("sourceId") },
  ];
  register(
    "events.status",
    "读取当前调用获准的 Core source 状态，或指定连接的事件订阅状态。",
    {
      type: "object",
      properties: { sourceId: identifier, connectionId: identifier },
      oneOf: sourceOrConnection,
      additionalProperties: false,
    },
    (input, call) => service.eventStatus(input, call),
  );
  register(
    "events.poll",
    "按 Core source cursor 读取耐久事件；未启用 pump 的连接可按 Native sequence 读取。",
    {
      type: "object",
      properties: {
        sourceId: identifier,
        connectionId: identifier,
        cursor: identifier,
        limit: { type: "integer", minimum: 1, maximum: 100 },
        sinceSequence: {
          type: "integer",
          minimum: 0,
          maximum: Number.MAX_SAFE_INTEGER,
        },
      },
      oneOf: [
        {
          ...present("sourceId"),
          not: {
            anyOf: [present("connectionId"), present("sinceSequence")],
          },
        },
        { ...present("connectionId"), not: present("sourceId") },
      ],
      not: present("cursor", "sinceSequence"),
      additionalProperties: false,
    },
    (input, call) => service.pollEvents(input, call),
  );
  register(
    "events.ack",
    "确认当前调用的 Core 消费 cursor；未启用 pump 的连接可确认 Native sequence。",
    {
      type: "object",
      properties: {
        sourceId: identifier,
        connectionId: identifier,
        cursor: identifier,
        sequence: {
          type: "integer",
          minimum: 0,
          maximum: Number.MAX_SAFE_INTEGER,
        },
      },
      oneOf: [
        {
          ...present("sourceId", "cursor"),
          not: {
            anyOf: [present("connectionId"), present("sequence")],
          },
        },
        {
          ...present("connectionId"),
          not: present("sourceId"),
          oneOf: [
            { ...present("sequence"), not: present("cursor") },
            { ...present("cursor"), not: present("sequence") },
          ],
        },
      ],
      additionalProperties: false,
    },
    (input, call) => service.acknowledgeEvents(input, call),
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
    "设置 Nexum Link 屏幕保活状态。",
    schema({ enabled: { type: "boolean" } }, ["enabled"]),
    (input, call) =>
      system(input, "screen.keepAwake", call).setKeepAwake(
        { enabled: input.enabled },
        service.context(call),
      ),
  );
  register(
    "actions.overlay.show",
    "显示 Nexum Link 辅助浮层，可指定垂直偏移。",
    schema({ offset: { type: "integer", minimum: 0, maximum: 100000 } }),
    (input, call) =>
      system(input, "overlay.write", call).setOverlay(
        { visible: true, offset: input.offset },
        service.context(call),
      ),
  );
  register(
    "actions.overlay.hide",
    "隐藏 Nexum Link 辅助浮层。",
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
      "This method requires a Nexum Link session.",
    );
  }
  return candidate as MobileSession & CompanionSystemMethods;
}

export async function companionPhoneState(
  session: MobileSession,
  context?: MobileCallContext,
): Promise<AndroidPhoneState> {
  const candidate = companionMethods(session);
  if (typeof candidate.phoneState === "function")
    return await candidate.phoneState(context);
  return publicPhoneState(await candidate.deviceStatus(context));
}
