import path from "node:path";
import type { Invocation, MethodDefinition } from "@nexum-hub/sdk";
import { AndroidDeviceServices } from "../drivers/android-adb/services.js";
import type { MobileService } from "./service.js";

export type AndroidServices = Pick<
  AndroidDeviceServices,
  | "listApps"
  | "appInfo"
  | "launchApp"
  | "stopApp"
  | "installApp"
  | "uninstallApp"
  | "setPermission"
  | "permissionState"
  | "openDeepLink"
  | "resolveDeepLink"
  | "inspectDeepLinks"
  | "health"
  | "diagnose"
  | "time"
  | "timezone"
  | "listFiles"
  | "downloadFile"
  | "uploadFile"
  | "deleteFile"
>;
export type RegisterMethod = (
  name: string,
  description: string,
  schema: unknown,
  handle: MethodDefinition["handle"],
  permissions?: readonly string[],
) => void;

export function registerAndroidMethods(
  register: RegisterMethod,
  service: MobileService,
  android: AndroidServices,
) {
  const identifier = { type: "string", minLength: 1, maxLength: 1024 };
  const appId = {
    type: "string",
    pattern: "^(android|[A-Za-z][A-Za-z0-9_]*(\\.[A-Za-z][A-Za-z0-9_]*)+)$",
    maxLength: 255,
  };
  const devicePath = { type: "string", minLength: 1, maxLength: 4096 };
  const schema = (
    properties: Record<string, unknown>,
    required = Object.keys(properties),
  ) => ({
    type: "object",
    properties: { connectionId: identifier, ...properties },
    required: ["connectionId", ...required],
    additionalProperties: false,
  });
  const target = (
    input: { connectionId: string },
    access: string,
    call: Invocation,
  ) => {
    const session = service.session(input.connectionId, access, call);
    return { deviceId: session.device.id };
  };
  register(
    "apps.list",
    "列出 Android 已安装 App，可选择包含系统包。",
    schema({ includeSystem: { type: "boolean" } }, []),
    (input, call) =>
      android.listApps(
        {
          ...target(input, "apps.read", call),
          includeSystem: input.includeSystem,
        },
        service.context(call),
      ),
  );
  register(
    "packages.list",
    "列出 Android 全部已安装包。",
    schema({}),
    (input, call) =>
      android.listApps(
        { ...target(input, "apps.read", call), includeSystem: true },
        service.context(call),
      ),
  );
  register(
    "apps.info",
    "读取指定 Android 包的版本信息。",
    schema({ appId }),
    (input, call) =>
      android.appInfo(
        { ...target(input, "apps.read", call), appId: input.appId },
        service.context(call),
      ),
  );
  register(
    "apps.launch",
    "启动明确选择的 Android App，随后观察验证前台状态。",
    schema({ appId }),
    (input, call) =>
      android.launchApp(
        { ...target(input, "apps.launch", call), appId: input.appId },
        service.context(call),
      ),
  );
  register(
    "apps.stop",
    "停止明确选择的 Android App。",
    schema({ appId }),
    (input, call) =>
      android.stopApp(
        { ...target(input, "apps.stop", call), appId: input.appId },
        service.context(call),
      ),
  );
  register(
    "apps.install",
    "安装获准本地 APK 并回读指定包信息，需要当前安装授权。",
    schema(
      { apkPath: devicePath, packageId: appId, replace: { type: "boolean" } },
      ["apkPath", "packageId"],
    ),
    (input, call) =>
      android.installApp(
        {
          ...target(input, "apps.install", call),
          apkPath: input.apkPath,
          packageId: input.packageId,
          replace: input.replace,
        },
        service.context(call),
      ),
  );
  register(
    "apps.uninstall",
    "卸载指定 Android App 并回读确认，需要当前卸载授权。",
    schema({ appId }),
    (input, call) =>
      android.uninstallApp(
        { ...target(input, "apps.uninstall", call), appId: input.appId },
        service.context(call),
      ),
  );
  for (const [name, granted] of [
    ["apps.grantPermission", true],
    ["apps.revokePermission", false],
  ] as const) {
    register(
      name,
      "变更指定 Android App 的系统权限并回读状态，需要当前权限变更授权。",
      schema({ appId, permission: appId }),
      (input, call) =>
        android.setPermission(
          {
            ...target(
              input,
              granted ? "apps.permission.grant" : "apps.permission.revoke",
              call,
            ),
            appId: input.appId,
            permission: input.permission,
            granted,
          },
          service.context(call),
        ),
    );
  }
  register(
    "apps.permissionState",
    "读取指定 Android App 在当前用户下的真实权限状态。",
    schema({ appId, permission: appId }),
    (input, call) =>
      android.permissionState(
        {
          ...target(input, "apps.permission.read", call),
          appId: input.appId,
          permission: input.permission,
        },
        service.context(call),
      ),
  );
  register(
    "apps.resolveDeepLink",
    "只读查询获准 URI 的实际 Android Activity 匹配结果。自定义 scheme 必须绑定目标 App。",
    schema({ uri: devicePath, appId }, ["uri"]),
    (input, call) =>
      android.resolveDeepLink(
        {
          ...target(input, "apps.deeplink.resolve", call),
          uri: input.uri,
          appId: input.appId,
        },
        service.context(call),
      ),
  );
  register(
    "apps.inspectDeepLinks",
    "读取目标包可识别的 Deep Link 声明事实，并报告声明覆盖范围和未知部分。",
    schema({ appId }),
    (input, call) =>
      android.inspectDeepLinks(
        { ...target(input, "apps.deeplink.inspect", call), appId: input.appId },
        service.context(call),
      ),
  );
  register(
    "apps.openDeepLink",
    "在 Android 打开获准 URI，可限定目标 App。",
    schema({ uri: devicePath, appId }, ["uri"]),
    (input, call) =>
      android.openDeepLink(
        {
          ...target(input, "apps.deepLink", call),
          uri: input.uri,
          appId: input.appId,
        },
        service.context(call),
      ),
    ["connection", "path", "resource", "url"],
  );
  register(
    "files.list",
    "读取显式允许的 Android 目录中的文件列表。",
    schema(
      {
        path: devicePath,
        limit: { type: "integer", minimum: 1, maximum: 256 },
      },
      ["path"],
    ),
    (input, call) =>
      android.listFiles(
        {
          ...target(input, "files.list", call),
          path: input.path,
          limit: input.limit,
        },
        service.context(call),
      ),
  );
  register(
    "files.download",
    "读取允许目录内的 Android 文件，核对长度和摘要后交付原生文件结果。",
    schema({ path: devicePath }),
    async (input, call) => {
      const file = await android.downloadFile(
        { ...target(input, "files.read", call), path: input.path },
        service.context(call),
      );
      return call.output.file({
        data: file.data,
        mimeType: file.mimeType,
        name: path.posix.basename(input.path),
      });
    },
  );
  register(
    "files.upload",
    "将字节写入允许目录中的指定文件，核对摘要并原子替换。",
    schema({
      path: devicePath,
      data: {
        type: "array",
        items: { type: "integer", minimum: 0, maximum: 255 },
        maxItems: 16 * 1024 * 1024,
      },
    }),
    (input, call) =>
      android.uploadFile(
        {
          ...target(input, "files.write", call),
          path: input.path,
          data: Uint8Array.from(input.data),
        },
        service.context(call),
      ),
  );
  register(
    "files.delete",
    "删除允许目录内的普通 Android 文件并确认结果，需要当前删除授权。",
    schema({ path: devicePath }),
    (input, call) =>
      android.deleteFile(
        { ...target(input, "files.delete", call), path: input.path },
        service.context(call),
      ),
  );
}
