# Nexum Android Companion

当前工程交付 Stage 0 的独立 Android APK：

- `companion`：`com.nexum.mobile.companion`，Activity 为 `.MainActivity`，无障碍服务为 `.MobileAccessibilityService`。
- `testapp`：`com.nexum.mobile.testapp`，Activity 为 `.TestActivity`，提供计数、Unicode 输入和滚动验证。

构建使用 JDK 17、Gradle 8.14.3、Android Gradle Plugin 8.13.2、Kotlin 2.3.10、Android SDK 35 和 Build Tools 35。`ANDROID_HOME` 指向本机已安装的 SDK 后执行：

```sh
./gradlew :companion:assembleDebug :testapp:assembleDebug
```

生成目录为各模块的 `build/outputs/apk/debug/`。签名、SDK 路径、配对凭据和构建目录属于本地状态。

Gradle Wrapper 固定 8.14.3，分发包使用官方 SHA-256 固定，Wrapper JAR 已对照官方该版本校验值核对。

## 配对和权限

安装后打开 Companion，在 Android 系统无障碍设置中明确启用 Nexum 服务。Activity 中的“允许配对”按钮开放 120 秒窗口。已获授权的 ADB shell 可以查询 `content://com.nexum.mobile.companion.pairing/token`，凭据仅能读取一次，并且只能交换一次会话。ContentProvider 限制调用 UID 为 Android shell、root 或应用自身。

设备端 HTTP 服务只监听 `127.0.0.1:18765`。Node 管理自己创建的 ADB Forward，使用 `nexum-mobile/v1` 协议。配对后每个请求带 `Authorization: Bearer <sessionToken>`。会话上限为 4，空闲 60 秒后失效。Companion “断开全部连接”撤销当前会话和待配对凭据。无障碍服务销毁时释放已保留的 UI 节点，配对会话可继续读取设备与元数据事件，UI 操作立即报告权限缺失。

## Stage 0 协议

所有请求使用 POST 与 `application/json`，URL 前缀为 `/nexum-mobile/v1/`。共同字段为 `protocolVersion`、`requestId`、`timeoutMs`、`authorization.operationId`，业务参数位于 `input`。`timeoutMs` 为 1–30000 毫秒，正文上限为 256 KiB。

| 路径 | 输入和结果 |
|---|---|
| `pair` | 顶层 `pairingToken`，返回 `sessionToken`、`sessionId`、`generation`、`idleTimeoutMs` |
| `device` | 返回系统版本、真实服务及通知授权状态、当前能力名和会话数量 |
| `ui` / `state` | 返回观察 ID、generation、Accessibility Tree、显示尺寸、前台包和 coverage |
| `actions` | `tapNode`、`type`、`clearInput`、`inputCredential`、`tap`、`swipe`、`longPress`、`doubleTap`、`scroll`、`global` |
| `screenshot` | 返回 Accessibility screenshot 的 PNG、尺寸、来源和内部传输 Base64 |
| `events` | `sinceSequence` 之后的有界持久事件队列与丢弃信息 |
| `events/ack` | 确认 `sequence` 及之前的事件，持久化确认游标并清理已确认记录 |
| `close` | 撤销当前会话并释放该会话保留的原生节点 |

响应共同字段为 `protocolVersion`、`requestId` 和 `result`，错误使用 `error.code`、`message`、`effect`、`retryable`。截图 Base64 仅用于内部设备协议，Node 负责转换为二进制媒体结果。

`tapNode` 使用 `nodeId`、`observationId`、`sessionGeneration`，执行真实 `AccessibilityNodeInfo.ACTION_CLICK`。重新观察后旧引用失效。状态事件导致 generation 漂移时，重新核对整个活动窗口与目标节点的结构指纹，只有仍与原观察一致时才使用该引用。`type` 支持 Unicode，默认替换当前编辑控件内容，`clearFirst=false` 时追加。指定 `nodeId` 时采用同一观察校验，否则要求存在焦点编辑控件。手势坐标使用屏幕 Pixel，Swipe 时长限制为 1–5000 毫秒。Long Press 至少 400 毫秒，Double Tap 的两次触摸间隔为 50–1000 毫秒。Scroll 的方向表示内容浏览方向，实际手势朝相反方向滑动。

动作结果中的 `performed=true` 表示 Android 接受或完成了原生动作。Node 继续观察测试 Activity 的计数、回显或滚动目标以确认业务状态。请求失去结果后的动作效果保持 unknown，调用者重新观察后才能决定恢复方式。

`inputCredential` 要求 `expectedAppId`，在同一主线程操作中先核对活动窗口包名，再核对焦点编辑控件包名，全部匹配后执行 `ACTION_SET_TEXT`。App 不匹配返回 `MOBILE_CREDENTIAL_APP_MISMATCH` 和 `no_effect`。该动作仅返回状态，不返回输入文本。

事件通过 SQLite 持久保存，最多 256 项，保留期为 24 小时。溢出和过期返回丢弃数量及序号边界，确认操作会清理该设备队列中已确认的事件。该队列属于当前配对设备所有者，确认会影响同一设备上的其他配对会话。通知监听仅发布包名、通知 ID、哈希后的通知键和 ongoing 状态等元数据，授权和实际服务连接状态分别回读。系统事件覆盖电池、电源、网络和 User Present，服务事件包含 App 前台切换。SMS 等后续完整能力的开发记录需按实际设备结果更新。

## 设备控制

`system/clipboard/get` 返回显式请求的文本。`system/clipboard/set` 接受 `text`，返回写入和回读状态。文本上限为 16384 字符，当前实现要求 Companion Activity 位于前台，以符合 Android 对后台剪贴板访问的限制。设备诊断和事件队列只返回权限事实。

`system/keep-awake` 接受布尔 `enabled`，持有当前会话的屏幕 WakeLock，返回实际 `isHeld` 状态。每次启用最多持续 10 分钟，会话关闭释放自己的锁。`system/overlay` 接受 `visible` 和可选 `offset`，要求用户在 Android 设置明确授予悬浮窗权限。窗口由单个配对会话持有，关闭时移除。Offset 为屏幕 Pixel，默认 100，范围为 0 至屏幕高度减 100。`attached` 单独反映窗口当前附着状态。

## 有界屏幕录制 POC

`media.prepare/status/stop/discard` 返回 JSON。Prepare 接受录制时长和可选 `audio`，在 Companion 界面打开系统投屏授权后启动前台服务。录制时长为 1000–30000 毫秒，默认 10000，文件上限为 32 MiB，视频使用 H.264、15 FPS、长边最多 1280 Pixel。Audio 默认关闭，启用时另需用户明确授予麦克风权限，编码为 AAC。

`media.download` 使用同一鉴权请求 envelope，返回 `video/mp4` 二进制。响应通过 `X-Nexum-Request-Id`、`X-Nexum-Protocol`、`X-Content-Sha256` 和 `Content-Length` 关联请求并验证下载内容。文件位于 Companion 私有缓存，完成后保留最多 120 秒，会话关闭时停止录制并清理；进程重启时清理孤立录制文件。下载期间的关闭会保留待清理资源，供下载结束后重试。

当前媒体 POC 提供有限时长 MP4 录制。实时 WebRTC、实时音频背压和对应真实测量仍须按 Phase 验收推进。

## 主 APK 运行依赖与许可

Nexum Link 主应用的 `debugRuntimeClasspath` 当前解析为 Kotlin 标准库 `2.3.10` 和 JetBrains annotations `13.0` 两项外部运行组件。清单以实际 Gradle ResolutionResult、所选变体、运行依赖树和两份 JAR 的 SHA-256 为依据。Kotlin JVM 标准库内的 GWT、Guava、ThreeTenBP 和 Boost 来源分别保留版权与完整许可；它们记录在标准库组件的内嵌来源中。

随 APK 打包的资产位于 `companion/src/main/assets/third-party-notices/`，包含 NOTICE、COPYRIGHT、三份许可全文、来源与哈希清单，以及 CycloneDX 1.5 SBOM。该 SBOM 的根组件为 `com.nexum.mobile.companion@0.1.0`，范围限于 `:companion:debugRuntimeClasspath`；独立 `webrtc-poc` 应用有自己的依赖与许可记录。

取得本次构建的 `:companion:dependencies --configuration debugRuntimeClasspath` 完整输出，以及通过 Gradle API 导出的同配置 `components`、唯一所选 `variants` 和 `resolvedArtifacts` 后，用 Node.js 24.22.1 执行：

```sh
node tools/verify-runtime-notices.mjs \
  --resolved /path/to/android-companion-runtime-artifacts.json \
  --dependencies /path/to/android-companion-runtime-dependencies.log \
  --write-sbom

node tools/verify-runtime-notices.mjs \
  --resolved /path/to/android-companion-runtime-artifacts.json \
  --dependencies /path/to/android-companion-runtime-dependencies.log \
  --apk companion/build/outputs/apk/debug/companion-debug.apk
```

脚本直接读取解析结果列出的实际 JAR，核对固定坐标、变体、字节大小、SHA-256、精确依赖边和已审核许可文件。更新任何运行依赖或应用版本时，先重新核验官方 POM、sources JAR 和对应版本的许可，再同步清单与脚本中的审定值。`--apk` 逐字节核对 APK 内全部七份资产，并在外部报告中返回最终 APK 的大小与 SHA-256。嵌入的 SBOM 记录依赖 JAR 哈希；最终 APK 哈希在构建后单独记录。
