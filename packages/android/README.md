# Nexum Android

`@nexum-hub/android` 提供 Nexum 自有 Android 设备控制客户端和可选受管扩展，运行于 Node.js 24.22.1。Phase 56 仍在开发中，各项支持状态由当前方法目录、设备 capabilities 和对应验收记录共同确认。

控制层使用 TypeScript ADB Driver 和自有 Android 应用 **Nexum Link**（Kotlin Companion）。ADB Direct 返回 UIAutomator Tree，Nexum Link 返回自身 AccessibilityService Tree，观察结果通过 `coverage.source` 标明来源。动作执行遵循 Observe → Act → Verify，按新的观察结果核对业务状态。

## 安装与验证

包独立于 Agent 默认依赖。工程命令在本目录执行，使用 pnpm 10.34.5。

```sh
pnpm install --ignore-workspace --frozen-lockfile
pnpm check
```

扩展入口为 `@nexum-hub/android/nexum`，公开工厂为 `createAndroidExtension`，SDK namespace 为 `android`。扩展配置需要明确的绝对 `adbPath`。设备标识来自本次 `devices.discover` 返回值。Companion 首次连接需要先在设备端允许配对并启用其 AccessibilityService。

```ts
import { createAndroidClient } from "@nexum-hub/android";

const client = createAndroidClient(android);
const devices = await client.devices.discover();
// selectedDeviceId 由调用者从本次 devices 中明确选择。
const device = await client.devices.connect({
  deviceId: selectedDeviceId,
  driverId: "android-companion",
});
try {
  const target = await device.ui.find({ resourceId: selectedResourceId });
  const receipt = await device.actions.tapNode(target);
  const after = await device.observe();
  return { receipt, after };
} finally {
  await device.disconnect();
}
```

`createAndroidClient` 包装当前 Nexum `android` 方法容器，公开门面返回业务描述。截图通过当前运行的原生图片结果交付。`device.disconnect()` 等待资源关闭，单次 Run 取消与共享设备会话各自遵循对应生命周期。动作回执中的 `effect=unknown` 需要读取当前状态核实，调用者应保留原回执。

普通 Node 程序可使用 `createAndroidAdbClient({ adbPath })` 或 `createAndroidCompanionClient({ adbPath })` 创建同形态 Client，结束后调用 `client.dispose()`。普通 Client 的 `device.screenshot()` 返回 PNG 字节与尺寸。

## 当前方法

- `devices.discover/connect/disconnect/capabilities`。
- `screen.observe/screenshot`，Companion 另提供 `screen.phoneState`。
- `ui.tapNode`。
- `actions.tap/swipe/longPress/doubleTap/scroll/type/pressKey/clearInput/global`。
- `apps.list/info/launch/stop/install/uninstall/grantPermission/revokePermission/openDeepLink` 与 `packages.list`。
- `appCards.load` 与 `credentials.inputField` 使用当前设备会话，`memory.list/save/remove` 使用显式获准的 `dataDirectory`。
- `recordings.start/step/list/get/stop/delete/screenshot` 与 `macros.replay` 提供有界内存动作录制和逐步状态核对。
- Companion `clipboard.get/set`、`actions.screen.keepAwake` 和 `actions.overlay.show/hide`。剪贴板受 Android 前台和系统权限约束。
- Companion `events.poll/ack`，队列持久化与缺失范围由设备返回，后台主动投递的验收单独记录。
- `files.list/download/upload/delete`，目录由扩展配置 `allowedDeviceRoots` 明确指定，默认空数组。

ADB 输入字符范围与 Companion Unicode 输入分别由驱动能力声明。授权、系统权限和协议版本由实际调用检查。App 安装、卸载、权限变更和文件删除分别检查当前操作授权。文件下载通过原生文件结果交付，上传使用有界字节数据并验证摘要。

## Android Companion 与用户资料

Android 工程位于 `native/android`，APK 从源码单独构建。Companion 经设备 loopback 与 ADB Forward 连接，使用 `nexum-mobile/v1` 协议和一次性配对凭据。当前 npm allowlist 交付 TypeScript 制品、Instructions 和 Android 控制 Skill。

用户资料目录由可选配置 `dataDirectory` 明确指定，并在每次调用检查实际路径授权。用户 App Card 位于 `app-cards/<appId>.md`，Memory 位于 `memory/<appId>/`。Memory 保存需要调用方明确标记 `verified: true` 和 `sensitivity: "non-sensitive"`，模块另拒绝已识别的秘密格式。当前包提供用户 App Card 接线，随包官方 Card 的编写与验证进度由阶段记录管理。

凭据输入仅传 App ID、已授权文件引用和字段名。驱动在设备端原子检查当前 App 及焦点目标，再将凭据直接送到控件。缺少 App 绑定输入能力时，按用户接管流程处理。

录制至多保留四份，单份截图预算为 8 MiB。会话关闭或 Client 停用时释放内存记录。截图和普通文本留存分别显式开启，文本录制要求唯一焦点编辑控件且密码分类明确为 `false`。公开 JSON 提供图片元数据，图片通过独立方法交付。Macro 回放遇到状态不匹配、未知效果或取消会停止。

完整阶段进度由主仓 `docs/development/56-mobile-automation/README.md` 记录。SMS、完整 Trigger、实时媒体和后台 Goal 投递等整期能力，按各自实现与真实设备验收结果更新。
