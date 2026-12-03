# Android 与 Waydroid

`android-adb` 的树来源为 `uiautomator`，用于基础发现、截图和输入。`android-companion` 的树来源为 `android-accessibility`，使用 Nexum 自有 AccessibilityService。读取设备实际能力决定动作，保留 coverage 中的不完整范围。

Companion 首次连接需要在设备端允许配对并启用自有 AccessibilityService。配对凭据经获授权的驱动通道内部处理。权限未授予时，按实际返回的 permission_required 或 degraded 状态决定后续可执行工作。

## 当前可组合方法

先查本次 Agent 登记的实际 Schema。下列方法对应当前公开 Client / Extension，设备支持由 capabilities 与调用结果确认。

- `devices.discover/connect/disconnect/capabilities/health/diagnose`、`screen.observe/screenshot/time/timezone`、`ui.find/findNodes/tapNode/tapText/scrollUntil`。
- `actions.tap/swipe/longPress/doubleTap/scroll/type/pressKey/clearInput/global`。ADB 的文本字符集与 Companion Unicode 输入分别声明，输入前核对当前焦点。
- `apps.list/info/launch/stop/install/uninstall/permissionState/grantPermission/revokePermission/resolveDeepLink/inspectDeepLinks/openDeepLink`、`packages.list`。安装、卸载和权限变更各自使用当前授权。
- `files.list/download/upload/delete`。路径限定在扩展配置的 allowedDeviceRoots，默认空数组。上传使用有界字节数据，下载通过原生文件结果交付。
- Companion 的 `screen.phoneState`、`events.subscribe/unsubscribe/status/poll/ack`。受管 pump 使用 Core `sourceId/cursor/ackCursor`；普通 Client 未启用 pump 时使用 Native sequence，保留 truncated、droppedCount 和 droppedBeforeSequence。
- Companion 的 `clipboard.get/set`、`actions.screen.keepAwake`、`actions.overlay.show/hide`。剪贴板分别检查读写授权并受 Android 前台规则约束，浮层依赖系统权限，保活按会话生命周期释放。

Client 已连接设备使用 `device.health()/diagnose()/time()/timezone()/phoneState()`，受管方法显式传当前 `connectionId`。health 核对 ADB 传输，diagnose 加查 Node、Android API 与 Nexum Link 安装；具体操作仍查 capabilities。time 返回 `epochMs/resolutionMs/source`，当前为 1000 ms 精度，timezone 返回有效 `id/source`。

定位至少提供 `text` 或 `resourceId`，text 默认精确匹配，`exact:false` 为包含匹配。`ui.find` 要求唯一可见且启用的节点，`findNodes` 可返回空数组或多个节点；结果绑定本次 `observationId`。`tapText({text,exact?})` 对唯一文字匹配选择最近可点击节点或祖先，歧义时先细化目标。`scrollUntil` 另传 `direction`，默认 `maxScrolls=10/timeoutMs=15000`，上限为 50 次、60000 ms，也受当前调用期限约束。它要求已知前台 App 并保持同一 App，歧义、预算耗尽、连续两次滚动无变化、取消或未知效果时停止。已派发后的 `effect=unknown` 先回读，不自动重放。

权限变更前后用 `apps.permissionState({appId,permission})` 核对当前 Android 用户的 `userId/granted`，解析失败不能当成未授予。`resolveDeepLink({uri,appId?})` 查询可处理 VIEW Intent 的 Activity，不会打开页面；打开用 `openDeepLink` 后回读。`inspectDeepLinks({appId})` 仅提供系统可见的部分 schemes、hosts 与 filters，保留 `coverage.complete=false` 及 warnings，不推断完整路径覆盖。URI 按当前方案、凭据字段和 URL 授权限制执行。

读取 `screen.phoneState` 时保留 `coverage` 和键盘 `reason`，`null` 或缺失表示未知；`companion-status-only` 表示旧协议降级。前台 App、焦点属性、键盘、交互与锁屏等字段仅按公开白名单投影，返回值不含 installationId、eventStreamId、sessionToken、leaseId 或焦点文本。根据真实状态决定下一步，不能用未知值推断可输入或已解锁。

实时媒体、SMS、完整 Trigger 或后台 Goal 投递等整期能力，按实际方法发现和阶段验收结果决定是否可用。动作录制和实时视频各自核对当前合同与设备状态。

后台订阅必须明确调用 `events.subscribe({connectionId})`，取得 `subscriptionId/sourceId/state` 后先核对当前状态。默认 local-only，不自动创建 Goal/Run。用 `sourceId` poll 返回当前 caller 的 Core cursor；处理事件后只确认其 `ackCursor`，保留 `gaps/retainedFloor/lossCount`。停止通过 `events.unsubscribe({connectionId,subscriptionId})` 确认本次资源释放，不删除 Core 历史；未知结果不当成 closed，也不盲目重订阅。需要 Goal 续接时另经当前 Goal 身份和 revision 明确设置 `eventSources`，producer 不能自行绑定。Native lease 活跃时普通 Client 的 poll 仍可读，未持 lease 的 ACK 不可用。

## 自有测试 Activity 的 Companion 示例

仅在用户请求测试且 `com.nexum.mobile.testapp` 已安装时使用。设备从本次发现结果明确选择，示例验证一次按钮点击的计数变化。

```ts
import { createAndroidClient } from "@nexum-hub/android";

const client = createAndroidClient(android);
const device = await client.devices.connect({
  deviceId: selectedDeviceId,
  driverId: "android-companion",
});
try {
  await device.apps.launch({ appId: "com.nexum.mobile.testapp" });
  const counterId = "com.nexum.mobile.testapp:id/counter";
  const before = await device.ui.find({ resourceId: counterId });
  const match = /^Count: (\d+)$/.exec(before.node.text ?? "");
  if (!match) throw new Error("未观察到测试计数器");
  const increment = await device.ui.find({
    resourceId: "com.nexum.mobile.testapp:id/increment",
  });
  const receipt = await device.actions.tapNode(increment);
  const after = await device.ui.find({ resourceId: counterId });
  return {
    receipt,
    expected: `Count: ${Number(match[1]) + 1}`,
    actual: after.node.text,
  };
} finally {
  await device.disconnect();
}
```

`selectedDeviceId` 必须来自当前 `client.devices.discover()` 中的获准设备。若页面更新尚未出现，在本次操作截止时间内重复读取状态，点击只派发一次。用户指定真实业务 App 时，按该 App 的实际界面与授权执行。
