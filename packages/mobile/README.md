# Nexum Mobile

`@nexum-hub/mobile` 提供 Nexum 自有移动设备控制客户端和可选受管扩展，运行于 Node.js 24.22.1。当前工程正在 Phase 56 Stage 0 开发，已提供的接口以源码、包测试和该阶段的设备验收记录为准。

控制链路使用 TypeScript ADB Driver 和自有 Kotlin Android Companion。ADB Direct 返回 UIAutomator Tree，Companion 返回自身 AccessibilityService Tree，观察结果通过 `coverage.source` 标明来源。每次动作后应重新观察并验证业务状态。

## 安装与验证

包独立于 Agent 默认依赖。工程命令在本目录执行，使用 pnpm 10.34.5。

```sh
pnpm install --ignore-workspace --frozen-lockfile
pnpm check
```

Android 扩展配置需要明确的绝对 `adbPath`。设备标识来自本次 `devices.discover` 返回值。Companion 连接需要先在设备端允许配对并启用其 AccessibilityService。

```ts
import { createMobileClient } from "@nexum-hub/mobile";

const client = createMobileClient(mobile);
const devices = await client.devices.discover();
// 在当前发现结果中明确选择目标，随后传入其 id。
const device = await client.devices.connect({
  deviceId: selectedDeviceId,
  driverId: "android-companion",
});
const before = await device.observe();
const target = await device.ui.find({ resourceId: selectedResourceId });
const receipt = await device.actions.tapNode(target);
const after = await device.observe();
return { before, receipt, after };
```

`createMobileClient` 包装当前 Nexum `mobile` 方法容器，公开门面只返回业务描述。截图返回 Nexum 原生图片结果。`device.disconnect()` 等待资源关闭，单次 Run 取消保持共享设备会话的独立生命周期。动作回执中的 `effect=unknown` 需要读取当前状态核实，调用者应保留原回执。

普通 Node 程序可使用 `createAndroidAdbClient({ adbPath })` 或 `createAndroidCompanionClient({ adbPath })` 创建同形态 Client，结束后调用 `client.dispose()`。普通 Client 的 `device.screenshot()` 返回 PNG 字节与尺寸，Nexum Client 通过当前运行的原生图片结果交付。

iOS Simulator 接线使用可选扩展配置 `iosSimulator: { deviceId, endpoint }`，将本次发现的 Simulator ID 绑定到已运行的专属 loopback WDA 端点。该接线执行设备发现、Session 和当前 WDA 支持的观察与动作，Xcode 安装、WDA 构建签名及真实设备验收进度由 Phase 56 记录。

## 当前方法

- `devices.discover/connect/disconnect/capabilities`。
- `screen.observe/screenshot`，Companion 另提供 `screen.phoneState`。
- `ui.tapNode`。
- `actions.tap/swipe/longPress/doubleTap/scroll/type/pressKey/clearInput/global`。
- Android `apps.list/info/launch/stop/install/uninstall/grantPermission/revokePermission/openDeepLink` 与 `packages.list`。
- `appCards.load` 与 `credentials.inputField` 使用当前设备会话，`memory.list/save/remove` 使用显式获准的 `dataDirectory`。
- `recordings.start/step/list/get/stop/delete/screenshot` 与 `macros.replay` 提供有界内存动作录制和逐步状态核对。
- Companion `clipboard.get/set`、`actions.screen.keepAwake` 和 `actions.overlay.show/hide`。剪贴板受 Android 前台和系统权限约束。
- Companion `events.poll/ack`，队列持久化与缺失范围由设备返回，后台主动投递的阶段验收单独记录。
- Android `files.list/download/upload/delete`，目录由扩展配置 `allowedDeviceRoots` 明确指定，默认空数组。

ADB 输入字符范围与 Companion Unicode 输入分别由驱动能力声明。授权、系统权限和协议版本由实际调用检查。App 安装、卸载、权限变更和文件删除分别检查当前操作授权。文件下载通过原生文件结果交付，上传使用有界字节数据并验证摘要。

Android 工程位于 `native/android`，APK 从源码单独构建，当前 npm allowlist 交付 TypeScript 制品与使用说明。

用户资料目录由可选配置 `dataDirectory` 明确指定，并在每次调用检查实际路径授权。用户 App Card 位于 `app-cards/<appId>.md`，Memory 位于 `memory/<appId>/`。Memory 保存需要调用方明确标记 `verified: true` 和 `sensitivity: "non-sensitive"`，模块另拒绝已识别的秘密格式。当前包提供用户 App Card 接线，随包官方 Card 的验证进度由阶段记录管理。

录制至多保留四份，单份截图预算为 8 MiB。会话关闭或 Client 停用时释放内存记录。包含截图需显式选择，公开 JSON 仅提供图片元数据，图片通过独立方法交付。Macro 回放遇到状态不匹配、未知效果或取消会停止。

完整阶段进度由主仓 `docs/development/56-mobile-automation/README.md` 记录。iOS、媒体、事件、录制以及其余能力的支持状态随对应实测记录更新。
