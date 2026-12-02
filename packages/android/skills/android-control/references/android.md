# Android 与 Waydroid

`android-adb` 的树来源为 `uiautomator`，用于基础发现、截图和输入。`android-companion` 的树来源为 `android-accessibility`，使用 Nexum 自有 AccessibilityService。读取设备实际能力决定动作，保留 coverage 中的不完整范围。

Companion 首次连接需要在设备端允许配对并启用自有 AccessibilityService。配对凭据经获授权的驱动通道内部处理。权限未授予时，按实际返回的 permission_required 或 degraded 状态决定后续可执行工作。

## 当前可组合方法

先查本次 Agent 登记的实际 Schema。下列方法对应当前公开 Client / Extension，设备支持由 capabilities 与调用结果确认。

- `devices.discover/connect/disconnect/capabilities`、`screen.observe/screenshot`、`ui.tapNode`。
- `actions.tap/swipe/longPress/doubleTap/scroll/type/pressKey/clearInput/global`。ADB 的文本字符集与 Companion Unicode 输入分别声明，输入前核对当前焦点。
- `apps.list/info/launch/stop/install/uninstall/grantPermission/revokePermission/openDeepLink`、`packages.list`。安装、卸载和权限变更各自使用当前授权。
- `files.list/download/upload/delete`。路径限定在扩展配置的 allowedDeviceRoots，默认空数组。上传使用有界字节数据，下载通过原生文件结果交付。
- Companion 的 `screen.phoneState`、`events.poll/ack`。先处理读到的事件，再确认对应序号，保留 truncated、droppedCount 和 droppedBeforeSequence。
- Companion 的 `clipboard.get/set`、`actions.screen.keepAwake`、`actions.overlay.show/hide`。剪贴板分别检查读写授权并受 Android 前台规则约束，浮层依赖系统权限，保活按会话生命周期释放。

实时媒体、SMS、完整 Trigger 或后台 Goal 投递等整期能力，按实际方法发现和阶段验收结果决定是否可用。动作录制和实时视频各自核对当前合同与设备状态。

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
