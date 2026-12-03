import type {
  ExtensionFactory,
  ExtensionHost,
  Invocation,
  MethodDefinition,
} from "@nexum-hub/sdk";
import { AndroidAdbDriver } from "../drivers/android-adb/index.js";
import { AndroidCompanionDriver } from "../drivers/android-companion/index.js";
import { MobileKnowledgeService } from "../client/knowledge-service.js";
import { registerKnowledgeMethods } from "./knowledge-methods.js";
import { registerCompanionMethods } from "./companion-methods.js";
import { registerUIMethods } from "./ui-methods.js";
import { registerDeviceMethods } from "./device-methods.js";
import { registerSmsMethods } from "./sms-methods.js";
import { registerSystemMethods } from "./system-methods.js";
import { registerVideoMethods } from "./video-methods.js";
import { VideoRecordingService } from "../recording/video.js";
import { androidEventTypes } from "./event-source.js";
import { AndroidDeviceServices } from "../drivers/android-adb/services.js";
import {
  registerAndroidMethods,
  type AndroidServices,
} from "./android-methods.js";
import type { MobileAction, NodeReference } from "../core/types.js";
import { MobileError } from "../core/errors.js";
import {
  MobileService,
  configuredMobileOptions,
  type MobileDriver,
} from "./service.js";

const identifier = { type: "string", minLength: 1, maxLength: 1024 };
const coordinate = { type: "number", minimum: 0, maximum: 100000 };
const unit = { const: "px" };
const point = { x: coordinate, y: coordinate, coordinateUnit: unit };
const connection = { connectionId: identifier };
const object = (
  properties: Record<string, unknown>,
  required = Object.keys(properties),
) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

/** Dependency injection is for contract tests. The normal factory owns concrete drivers. */
export function createAndroidExtension(
  host: ExtensionHost,
  suppliedDrivers?: ReadonlyMap<string, MobileDriver>,
  suppliedServices?: AndroidServices,
) {
  const config = configuredMobileOptions(host.config);
  const drivers = new Map<string, MobileDriver>(suppliedDrivers);
  if (!suppliedDrivers) {
    drivers.set(
      "android-adb",
      new AndroidAdbDriver({ adbPath: config.adbPath }),
    );
    drivers.set(
      "android-companion",
      new AndroidCompanionDriver({ adbPath: config.adbPath }),
    );
  }
  const service = new MobileService(host, drivers, config.adbPath);
  const methods: Record<string, MethodDefinition> = {};
  const register = (
    name: string,
    description: string,
    schema: unknown,
    handle: MethodDefinition["handle"],
    permissions: readonly string[] = ["connection", "path", "resource", "url"],
  ) => {
    methods[name] = {
      description,
      callStyle: "input-object",
      path: name.split("."),
      permissions,
      inputSchema: schema,
      schemaDialect: "draft7",
      handle,
    };
  };
  register(
    "devices.discover",
    "发现本机 ADB 可达的 Android 设备及真实连接状态。",
    object({}),
    (_input, call) => service.discover(call),
  );
  register(
    "devices.connect",
    "连接明确选择的 Android 设备。Nexum Link 需要在设备端允许配对。",
    object(
      {
        deviceId: identifier,
        driverId: {
          enum: ["android-adb", "android-companion"],
        },
      },
      ["deviceId"],
    ),
    (input, call) => service.connect(input, call),
  );
  register(
    "devices.disconnect",
    "关闭指定移动会话并确认本会话资源已释放。",
    object(connection),
    (input, call) => service.disconnect(input.connectionId, call),
  );
  register(
    "devices.capabilities",
    "探测当前会话的真实能力和权限状态。",
    object(connection),
    (input, call) =>
      service
        .session(input.connectionId, "read", call)
        .capabilities(service.context(call)),
  );
  register(
    "screen.observe",
    "读取当前 UI Tree 和显示状态，返回树来源与新的观察引用。",
    object(connection),
    (input, call) =>
      service
        .session(input.connectionId, "read", call)
        .observe(service.context(call)),
  );
  register(
    "screen.screenshot",
    "读取设备截图并返回 Nexum 原生图片结果。",
    object(connection),
    async (input, call) => {
      const media = await service
        .session(input.connectionId, "read", call)
        .screenshot(service.context(call));
      return call.output.image({ data: media.data, mimeType: media.mimeType });
    },
  );
  register(
    "ui.tapNode",
    "点击当前观察中的唯一节点，过期引用会被拒绝。动作后需要重新观察验证。",
    object({ ...connection, nodeId: identifier, observationId: identifier }),
    (input, call) =>
      service
        .session(input.connectionId, "write", call)
        .tapNode(input as NodeReference, service.context(call)),
  );
  const action = (
    name: string,
    description: string,
    properties: Record<string, unknown>,
    required: string[],
    create: (input: any) => MobileAction,
  ) => {
    register(
      name,
      description,
      object({ ...connection, ...properties }, ["connectionId", ...required]),
      (input, call) =>
        service
          .session(input.connectionId, "write", call)
          .act(create(input), service.context(call)),
    );
  };
  action(
    "actions.tap",
    "按声明的屏幕坐标单位点击。动作后重新观察核对效果。",
    point,
    Object.keys(point),
    (input) => ({
      type: "tap",
      x: input.x,
      y: input.y,
      coordinateUnit: input.coordinateUnit,
    }),
  );
  action(
    "actions.swipe",
    "按声明的屏幕坐标单位滑动，支持指定持续时间。",
    {
      startX: coordinate,
      startY: coordinate,
      endX: coordinate,
      endY: coordinate,
      coordinateUnit: unit,
      durationMs: { type: "integer", minimum: 1, maximum: 60000 },
    },
    ["startX", "startY", "endX", "endY", "coordinateUnit"],
    (input) => ({
      type: "swipe",
      startX: input.startX,
      startY: input.startY,
      endX: input.endX,
      endY: input.endY,
      coordinateUnit: input.coordinateUnit,
      durationMs: input.durationMs,
    }),
  );
  action(
    "actions.longPress",
    "按指定坐标长按并在动作后重新观察。",
    { ...point, durationMs: { type: "integer", minimum: 1, maximum: 60000 } },
    [...Object.keys(point), "durationMs"],
    (input) => ({
      type: "longPress",
      x: input.x,
      y: input.y,
      coordinateUnit: input.coordinateUnit,
      durationMs: input.durationMs,
    }),
  );
  action(
    "actions.doubleTap",
    "按指定坐标双击并在动作后重新观察。",
    point,
    Object.keys(point),
    (input) => ({
      type: "doubleTap",
      x: input.x,
      y: input.y,
      coordinateUnit: input.coordinateUnit,
    }),
  );
  action(
    "actions.scroll",
    "向指定方向滚动，距离使用当前驱动的坐标单位。",
    {
      direction: { enum: ["up", "down", "left", "right"] },
      distance: { type: "number", minimum: 1, maximum: 100000 },
    },
    ["direction"],
    (input) => ({
      type: "scroll",
      direction: input.direction,
      distance: input.distance,
    }),
  );
  action(
    "actions.type",
    "向当前焦点输入文本。字符范围由当前驱动的能力决定。",
    {
      text: { type: "string", maxLength: 65536 },
      clearFirst: { type: "boolean" },
    },
    ["text"],
    (input) => ({
      type: "type",
      text: input.text,
      clearFirst: input.clearFirst,
    }),
  );
  action(
    "actions.pressKey",
    "发送当前驱动支持的键名。",
    { key: { type: "string", minLength: 1, maxLength: 64 } },
    ["key"],
    (input) => ({ type: "pressKey", key: input.key }),
  );
  action("actions.clearInput", "清空当前可编辑控件。", {}, [], () => ({
    type: "clearInput",
  }));
  action(
    "actions.global",
    "执行 Android 系统全局动作。",
    {
      action: {
        enum: [
          "home",
          "back",
          "app_switch",
          "notifications",
          "quick_settings",
          "lock",
          "power_dialog",
        ],
      },
    },
    ["action"],
    (input) => ({ type: "global", action: input.action }),
  );
  const androidServices =
    suppliedServices ??
    new AndroidDeviceServices({
      adbPath: config.adbPath,
      allowedDeviceRoots: config.allowedDeviceRoots,
    });
  registerAndroidMethods(register, service, androidServices);
  registerUIMethods(register, service);
  registerDeviceMethods(register, service, androidServices);
  registerSmsMethods(register, service);
  registerSystemMethods(register, service);
  registerCompanionMethods(register, service);
  const knowledge = new MobileKnowledgeService(
    config.dataDirectory,
    config.appCards,
  );
  registerKnowledgeMethods(register, service, knowledge, methods);
  const videos = new VideoRecordingService();
  registerVideoMethods(register, service, videos);
  return {
    methods,
    eventTypes: androidEventTypes,
    async dispose() {
      knowledge.dispose();
      const connectionCleanup = await Promise.allSettled([service.dispose()]);
      const videoCleanup = await Promise.allSettled([videos.dispose()]);
      if ([...connectionCleanup, ...videoCleanup].some(result => result.status === "rejected"))
        throw new MobileError("MOBILE_CLOSE_FAILED", "Android resources still require cleanup confirmation.", {effect: "unknown"});
    },
  };
}

const createExtension: ExtensionFactory = (host) =>
  createAndroidExtension(host);
export default createExtension;
