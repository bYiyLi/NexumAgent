# Nexum Android

`@nexum-hub/android` 提供 Nexum 自有 Android 设备控制客户端和可选受管扩展，运行于 Node.js 24.22.1。开发已于 2026-12-03 按用户决定搁置，现有代码保留。当前快照含未完成接线和未通过完整验收的草稿，不作为可发布版本；各项历史验证仍以对应受检提交和设备证据为准。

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

- `devices.discover/connect/disconnect/capabilities/health/diagnose`。
- `screen.observe/screenshot/time/timezone`，Companion 另提供 `screen.phoneState`。
- `ui.find/findNodes/tapNode/tapText/scrollUntil`。
- `actions.tap/swipe/longPress/doubleTap/scroll/type/pressKey/clearInput/global`。
- `apps.list/info/launch/stop/install/uninstall/permissionState/grantPermission/revokePermission/resolveDeepLink/inspectDeepLinks/openDeepLink` 与 `packages.list`。
- `appCards.load` 与 `credentials.inputField` 使用当前设备会话，`memory.list/save/remove` 使用显式获准的 `dataDirectory`。
- `recordings.start/step/list/get/stop/delete/screenshot` 与 `macros.replay` 提供有界内存动作录制和逐步状态核对。
- Companion `clipboard.get/set`、`actions.screen.keepAwake` 和 `actions.overlay.show/hide`。剪贴板受 Android 前台和系统权限约束。
- Companion `events.subscribe/unsubscribe/status/poll/ack`，受管 source 与普通 Client 的设备队列分别使用当前公开 Schema，后台 Goal 链路验收单独记录。
- `files.list/download/upload/delete`，目录由扩展配置 `allowedDeviceRoots` 明确指定，默认空数组。

ADB 输入字符范围与 Companion Unicode 输入分别由驱动能力声明。授权、系统权限和协议版本由实际调用检查。App 安装、卸载、权限变更和文件删除分别检查当前操作授权。文件下载通过原生文件结果交付，上传使用有界字节数据并验证摘要。

## 观察、定位与系统状态

Client 的设备门面通过 `device.health()/diagnose()/time()/timezone()/phoneState()` 调用对应方法，受管方法则显式传入当前 `connectionId`。`health` 返回 ADB 传输状态与检查项，`diagnose` 另检查 Node 版本、Android API 和 Nexum Link 安装情况。诊断通过仅说明这些检查通过，具体动作仍需核对当前 capabilities、授权和权限。设备时间返回 `epochMs/resolutionMs/source`，当前精度为 1000 ms；时区返回已校验的 `id/source`。

`ui.find({text?,resourceId?,exact?})` 从新观察中要求唯一可见且启用的匹配节点，`findNodes` 返回全部匹配，也可为空数组。至少提供 text 或 resourceId，text 默认精确匹配，`exact:false` 使用包含匹配。结果包含 `nodeId/observationId/node`，新观察会使旧引用失效。`tapText({text,exact?})` 在唯一文字匹配上选择最近的可点击节点或祖先，再派发一次点击；无匹配、歧义或缺少可点击目标时拒绝。

`ui.scrollUntil({text?,resourceId?,exact?,direction,maxScrolls?,timeoutMs?})` 返回节点引用和实际 `scrolls`。默认最多 10 次、15000 ms，允许 0–50 次和 1–60000 ms，另受当前调用截止时间约束。操作要求已确认的前台 App，并在滚动期间保持同一 App。目标歧义、预算耗尽、连续两次滚动无界面变化、取消或未知动作效果都会停止。滚动已派发后的失败可能带 `effect=unknown`，应先回读当前状态。

`apps.permissionState({appId,permission})` 返回当前 Android 用户的运行时权限 `userId/granted`，无法解析时返回错误。`resolveDeepLink({uri,appId?})` 只查询当前可处理 VIEW Intent 的 Activity，可返回空数组；实际打开使用 `openDeepLink`，派发后回读状态。`inspectDeepLinks({appId})` 返回 Package Manager 暴露的 schemes、hosts 和 filters，当前 `coverage.complete=false`，须保留 warnings，不能据此推断完整声明或路径覆盖。URI 会检查方案和凭据字段，Web URI 另检查当前 URL 授权。

`screen.phoneState` 公开前台 App、焦点的控件属性、键盘可见性、交互与锁屏状态，以及有界设备、权限、控制和媒体统计。`null` 或缺失表示未知，需保留 `coverage.source/complete/warnings` 与键盘 `reason`；旧协议回退为 `companion-status-only`。结果按字段白名单投影，不公开 installationId、eventStreamId、sessionToken、leaseId 或焦点文本等内部身份与敏感内容。

## 后台事件

受管 Extension 的 `events.subscribe({connectionId})` 显式启动事件 pump，返回 `subscriptionId/sourceId/state`，默认只在当前 Agent/profile 本地保存。加载扩展或连接手机不会自动订阅，也不会自行创建 Goal、Run 或发送通知。Core 不提供公共事件服务时明确返回能力不可用。

订阅返回只表示实际 producer 已运行。已有 backlog 在后台导入，`caughtUp=false` 期间不能建立新 Goal 绑定；不要把订阅成功当成历史队列已导入或业务处理完成。同 Creator scope 的重订阅保留 source ID；换 Grant/Project 会建立新 source，不能接管旧 Creator 的 outbox。

pump 将设备 journal 顺序耐久提交到公共 Core，确认 accepted/duplicate 或明确 gap/checkpoint 后才确认 Native 队列。pump 活跃时使用 `events.poll({sourceId,cursor?,limit?})` 读取当前调用方的独立 Core cursor，再用返回的 `ackCursor` 调用 `events.ack({sourceId,cursor})`。保留 `gaps/retainedFloor/lossCount`，读取成功不等于业务处理完成，其他消费者的未读记录不会因本次 ACK 被清除。

普通 Node Client 未启用 pump 时仍可按 Native sequence poll/ack；设备有真实独占 lease 时，普通 poll 可读，未持当前 lease 的 ACK 被拒绝。不要将 Core cursor 与 Native sequence 混用。`events.unsubscribe({connectionId,subscriptionId})` 等待本次 Native lease 和 pump 资源释放，停止不删除 Core 历史；未知清理保留未确认状态，不报告 closed。授权、取消或网络失败之后先读取实际状态，不盲目重订阅。

需要自动续接时，由当前获权调用通过既有 `goal.patch/replace.eventSources` 明确绑定已发现的 source 和类型；默认不回放旧事件。producer 不能选择 Goal，事件正文不能作为 Wake 控制指令。源授权撤销后旧 publisher 失效，恢复需要新的明确订阅。

## Android Companion 与用户资料

Android 工程位于 `native/android`，APK 从源码单独构建。Companion 经设备 loopback 与 ADB Forward 连接，使用 `nexum-mobile/v1` 协议和一次性配对凭据。当前 npm allowlist 交付 TypeScript 制品、Instructions 和 Android 控制 Skill。

用户资料目录由可选配置 `dataDirectory` 明确指定，并在每次调用检查实际路径授权。用户 App Card 位于 `app-cards/<appId>.md`，Memory 位于 `memory/<appId>/`。Memory 保存需要调用方明确标记 `verified: true` 和 `sensitivity: "non-sensitive"`，模块另拒绝已识别的秘密格式。当前包提供用户 App Card 接线，随包官方 Card 的编写与验证进度由阶段记录管理。

凭据输入仅传 App ID、已授权文件引用和字段名。驱动在设备端原子检查当前 App 及焦点目标，再将凭据直接送到控件。缺少 App 绑定输入能力时，按用户接管流程处理。

录制至多保留四份，单份截图预算为 8 MiB。会话关闭或 Client 停用时释放内存记录。截图和普通文本留存分别显式开启，文本录制要求唯一焦点编辑控件且密码分类明确为 `false`。公开 JSON 提供图片元数据，图片通过独立方法交付。Macro 回放遇到状态不匹配、未知效果或取消会停止。

完整阶段进度由主仓 `docs/development/56-mobile-automation/README.md` 记录。SMS、完整 Trigger、实时媒体和后台 Goal 投递等整期能力，按各自实现与真实设备验收结果更新。
